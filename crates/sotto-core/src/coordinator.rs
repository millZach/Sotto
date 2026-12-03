use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::sync::{broadcast, mpsc, oneshot};
use uuid::Uuid;

use crate::checkout_mutations::{ChangeRefused, CheckoutHolder};
use crate::answered_requests::{answer_decision_id, request_questions_digest, AnswerTarget, AnsweredRequest, AnsweredRequests, SAVED_KEY as ANSWERED_REQUESTS_KEY};
use crate::failures_seen::{FailuresSeen, ThreadsView, SAVED_KEY as FAILURES_SEEN_KEY};
use crate::followup_queue::{FollowupEdit, FollowupPrompt, FollowupSettle, UNKNOWN_TURN};
use crate::ops::ThreadWorkspace;
use crate::protocol::HostErrorCode;
use crate::provider::{
    AnswerRequestInput, HeldProviderAdapter, ProviderAdapter, ProviderEvent, SendMessageAck,
    SendMessageRequest, SessionMode, ThreadForkRequest, ThreadForkResult, ThreadRecordSeed, ThreadRequestsRead,
};
use crate::attachment_files::SentAttachment;
use crate::attachment_store::AGENT_MAX_ATTACHMENTS;
use crate::attachment_previews::{AttachmentPreviews, Wanted};
use crate::attachment_store::AttachmentError;
use crate::file_uploads::Received;
use crate::remote_commands::validate_remote_command;
use crate::thread_clearing::{clear_hold, deletion_hold, own_worktree, unlink_from, ClearFacts, KeptReason};
use crate::thread_drafts::{DraftFacts, DraftSave, DraftSaved, SeenRevision, ThreadDrafts};
use crate::thread_lifecycle::{has_time, is_closed, SettledIn};
use crate::thread_snoozes::{SnoozeUntil, ThreadSnoozes, SAVED_KEY as THREAD_SNOOZES_KEY};
use crate::watcher::{FollowupStore, QueuedFollowup};
use crate::watcher_host::{queue_hold, refuse, refuse_retryable, WatcherPermission, WatcherRefusal, RUNNING_TURN_HOLD};
use crate::stores::{
    StoredMessage, StoredThreadEvent, SubagentStore, ThreadEvent, ThreadEventAttribution, ThreadStore,
    MAX_AGENT_ACTIVITIES,
};
use crate::workspace::{
    now_iso, parse_public_provider_entity_id, provider_label, public_provider_entity_id, summarize_thread, write_atomic_json,
    AgentCapabilities, AgentConfiguration, AgentDelivery, AgentModel, AgentProject,
    AgentProviderStatus, AgentThread, AgentThreadDetail, AgentThreadWorktree, AgentTurnRecord,
    ClientUpdateRow, StagedAttachmentEntry, StagedAttachmentHandle,
    StagedAttachments, ACTIVE_PROVIDERS, ALL_PROVIDER_IDS,
};

const PUBLISH_COALESCE_MS: u64 = 50;
const HOST_VERSION: &str = match option_env!("SOTTO_HOST_VERSION") {
    Some(v) if !v.is_empty() => v,
    _ => env!("CARGO_PKG_VERSION"),
};

#[derive(Debug, Clone)]
pub struct ClientContext {
    pub client_id: String,
    pub user: String,
    pub may_answer: bool,
}

#[derive(Debug, Clone)]
pub struct PullRequestOpError {
    pub code: HostErrorCode,
    pub message: String,
    pub reason: Option<String>,
}

impl PullRequestOpError {
    pub fn unavailable(reason: crate::pull_requests::GitPullRequestReadFailure) -> Self {
        Self {
            code: HostErrorCode::Unavailable,
            message: HostErrorCode::Unavailable.default_message().to_string(),
            reason: Some(reason.as_str().to_string()),
        }
    }
}

#[derive(Debug, Clone)]
pub struct CoordinatorError {
    pub code: HostErrorCode,
    pub message: String,
}

impl CoordinatorError {
    pub fn invalid(msg: impl Into<String>) -> Self {
        Self {
            code: HostErrorCode::InvalidRequest,
            message: msg.into(),
        }
    }

    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self {
            code: HostErrorCode::Forbidden,
            message: msg.into(),
        }
    }

    pub fn stale(msg: impl Into<String>) -> Self {
        Self {
            code: HostErrorCode::StaleRequest,
            message: msg.into(),
        }
    }

    pub fn unavailable(msg: impl Into<String>) -> Self {
        Self {
            code: HostErrorCode::Unavailable,
            message: msg.into(),
        }
    }
}

/// What a client is told when it may not do something here, as Node's `REMOTE_PERMISSION_DENIED`.
const REMOTE_PERMISSION_DENIED: &str = "This action is not allowed from this device. Check its permission policy or complete the action on the host.";
/// What an answer check's refusal adds when the client's saved answer stays, as Node's `requestAnswerCheckRefusals` say.
const ANSWER_KEPT: &str = " Your saved answer is kept.";

#[derive(Debug, Clone)]
pub enum CoordinatorBroadcast {
    Shell(Value),
    Detail(AgentThreadDetail),
}

#[derive(Debug, Clone)]
pub struct WatcherThreadRead {
    pub availability: String,
    pub history_epoch: String,
    pub messages: Vec<(StoredMessage, i64)>,
    pub earlier_available: bool,
    pub has_more: bool,
    pub activities: Vec<Value>,
}

/// A command's reply waiting on a steered follow-up's settle, with the client it answers.
struct FollowupAnswer {
    client: ClientContext,
    reply: oneshot::Sender<Result<Value, CoordinatorError>>,
}

/// What kind of prompt a client sent, as Node's command path routes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PromptKind {
    Send,
    Steer,
}

/// Who queued a follow-up while this host ran, so its send goes as theirs: the client, and the message ID Watcher named
/// for it. A follow-up read from `followups.json` has none and goes as the host's own.
#[derive(Debug, Clone)]
struct FollowupOrigin {
    client: ClientContext,
    message_id: Option<String>,
}

/// The client a follow-up queued before this host started goes as.
fn host_client() -> ClientContext {
    ClientContext { client_id: String::new(), user: "Sotto".into(), may_answer: true }
}

/// The threads that are Watchers, whose queued words a store kept without history leaves off disk.
fn watcher_thread_ids(threads: &[AgentThread]) -> HashSet<String> {
    threads.iter().filter(|t| t.kind.as_deref() == Some("watcher")).map(|t| t.id.clone()).collect()
}

/// Whether a thread's turn is still running, as Node's `isThreadTurnRunning`.
fn turn_running(thread: &AgentThread) -> bool {
    thread.status == "running" || thread.last_turn.as_ref().is_some_and(|turn| turn.status == "running")
}

/// Node's words for a command about a thread this host does not hold (`thread` in `control.ts`).
pub(crate) const NO_THREAD: &str = "Select an available thread first.";
/// The longest prompt Node's command schema reads (`AGENT_TEXT_MAX`), in UTF-16 code units as zod counts.
const AGENT_TEXT_MAX: usize = 100_000;
/// The most skills or file mentions one prompt may carry, as Node's reference schemas allow.
const PROMPT_REFERENCES_MAX: usize = 32;
/// Node's words for a thread whose provider is not connected (`assertCanAct`).
const RECONNECT_PROVIDER: &str = "Reconnect this thread provider before sending.";
/// Node's words for a host with no provider connected (`noProviderRefusal` on a host).
const NO_PROVIDER_ON_HOST: &str = "No provider is connected on this host. Connect one in Settings > Hosts & phones.";
/// What Node adds to a refusal that leaves the user's draft where it was (`DRAFT_KEPT`).
const DRAFT_KEPT: &str = " Your draft is saved.";
/// Node's words for a steer while the thread asks something.
const ANSWER_BEFORE_STEERING: &str = "Answer the pending question or permission explicitly before steering.";
/// Why a queue waits after the user stopped its thread's turn, in Node's words (`interruptThread`).
const QUEUE_INTERRUPTED: &str = "The turn was interrupted. Review the thread and resume its queue when ready.";

/// A prompt's parts, read and checked as Node's command schema reads them (`prompt_parts`).
struct PromptParts {
    text: String,
    attachments: Option<Vec<Value>>,
    skills: Option<Vec<Value>>,
    files: Option<Vec<Value>>,
}

/// A UUID field, refused as Node's `z.uuid()` refuses one that is missing or malformed.
fn required_uuid(command: &Map<String, Value>, key: &str) -> Result<String, CoordinatorError> {
    command
        .get(key)
        .and_then(Value::as_str)
        .filter(|id| Uuid::parse_str(id).is_ok() && id.len() == 36)
        .map(ToString::to_string)
        .ok_or_else(|| CoordinatorError::invalid(format!("{key} must be an ID.")))
}

/// A prompt's skills as Node's `agentSkillReferencesSchema` reads them: each its name and path alone, each once.
fn skill_references(command: &Map<String, Value>) -> Result<Option<Vec<Value>>, CoordinatorError> {
    let Some(list) = command.get("skills") else {
        return Ok(None);
    };
    let refused = || CoordinatorError::invalid("skills must each name a skill once.");
    let list = list.as_array().filter(|list| list.len() <= PROMPT_REFERENCES_MAX).ok_or_else(refused)?;
    let mut seen = HashSet::new();
    for skill in list {
        let fields = skill.as_object().filter(|fields| fields.len() == 2).ok_or_else(refused)?;
        let part = |key: &str, max: usize| fields.get(key).and_then(Value::as_str).filter(|v| !v.is_empty() && v.encode_utf16().count() <= max);
        let (Some(name), Some(path)) = (part("name", 512), part("path", 4_096)) else {
            return Err(refused());
        };
        if !seen.insert((name, path)) {
            return Err(refused());
        }
    }
    Ok(Some(list.clone()))
}

/// A prompt's file mentions as Node's `agentFileReferencesSchema` reads them: each a relative path in the working copy
/// with no space in it, each once.
fn file_references(command: &Map<String, Value>) -> Result<Option<Vec<Value>>, CoordinatorError> {
    let Some(list) = command.get("files") else {
        return Ok(None);
    };
    let refused = || CoordinatorError::invalid("files must each mention a file in the working copy once.");
    let list = list.as_array().filter(|list| list.len() <= PROMPT_REFERENCES_MAX).ok_or_else(refused)?;
    let mut seen = HashSet::new();
    for file in list {
        let path = file
            .as_object()
            .filter(|fields| fields.len() == 1)
            .and_then(|fields| fields.get("path"))
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty() && !path.chars().any(char::is_whitespace) && crate::ops::is_valid_relative_path(path))
            .ok_or_else(refused)?;
        if !seen.insert(path) {
            return Err(refused());
        }
    }
    Ok(Some(list.clone()))
}

/// Whether a project's name can be a folder's on this host, as Node asks it: Windows refuses more than Linux or macOS.
fn usable_folder_name(title: &str) -> bool {
    if cfg!(windows) {
        !title.chars().any(|c| "<>:\"/\\|?*".contains(c)) && !title.ends_with('.') && !title.ends_with(' ') && !reserved_device_name(title)
    } else {
        !title.contains('/') && title != "." && title != ".."
    }
}

/// A Windows device name, as Node's `/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/iu` finds one: the name before
/// any extension, its trailing spaces aside.
fn reserved_device_name(title: &str) -> bool {
    let lower = title.to_lowercase();
    let stem = lower.split('.').next().unwrap_or_default().trim_end_matches(' ');
    if matches!(stem, "con" | "prn" | "aux" | "nul") {
        return true;
    }
    let numbered = stem.strip_prefix("com").or_else(|| stem.strip_prefix("lpt"));
    numbered.is_some_and(|rest| {
        let mut chars = rest.chars();
        matches!((chars.next(), chars.next()), (Some(c), None) if c.is_ascii_digit() || "¹²³".contains(c))
    })
}

/// A thread's settings change as Node's schema reads it: the thread's ID, each setting in its own shape, and at least
/// one setting named.
fn configure_shape(command: &Map<String, Value>) -> Result<(), CoordinatorError> {
    required_id(command, "threadId", THREAD_ID_MAX)?;
    let text = |key: &str, max: usize| command.get(key).is_none_or(|v| v.as_str().is_some_and(|v| !v.is_empty() && v.encode_utf16().count() <= max));
    let read = text("modelId", PROVIDER_ENTITY_ID_MAX)
        && text("reasoningEffort", 64)
        && text("runtimeMode", 64)
        && text("providerMode", PROVIDER_ENTITY_ID_MAX)
        && command.get("fastMode").is_none_or(Value::is_boolean)
        && command.get("speed").is_none_or(|v| v.is_null() || matches!(v.as_str(), Some("fast" | "ultrafast")));
    if !read {
        return Err(CoordinatorError::invalid("Choose valid thread settings."));
    }
    if ["modelId", "reasoningEffort", "runtimeMode", "providerMode", "fastMode", "speed"].iter().all(|key| !command.contains_key(*key)) {
        return Err(CoordinatorError::invalid("Choose a thread setting to change."));
    }
    Ok(())
}

/// The runtime mode a provider's own permission setting means, by the allowance the model's `providerModes` entry carries
/// (Node's `RUNTIME_OF_ALLOWANCE`, which Devin's adapter projects onto its threads), so every surface that reads a thread's
/// runtime mode still reads the truth.
fn runtime_of_provider_mode(model: Option<&AgentModel>, provider_mode: &str) -> Option<String> {
    let modes = model?.provider_modes.as_ref()?;
    let entry = modes.iter().find(|mode| mode.get("id").and_then(Value::as_str) == Some(provider_mode))?;
    crate::providers::devin::runtime_of_allowance(entry.get("allows")?.as_str()?).map(ToString::to_string)
}

/// The runtime mode a new thread shows. A Devin thread shows the one its own setting allows, which is the setting its
/// sends run in: Ask first where it names none or one Sotto does not offer, which its first send then refuses. So a runtime
/// mode named beside the setting never shows less than the thread runs in, whether or not Devin's catalog is loaded yet.
/// Another provider's own setting shows what its catalog entry allows, and a thread without one the mode it was given.
/// The thread is Devin's by the provider it was made on, which a command that names no model takes from its project.
fn created_runtime_mode(models: &[AgentModel], provider_id: &str, model_id: &str, provider_mode: Option<&str>, runtime_mode: Option<String>) -> Option<String> {
    let model = resolve_model(models, model_id);
    if provider_id == "devin" || model.is_some_and(|model| model.provider_id == "devin") {
        let mode = crate::providers::devin::mode_of(provider_mode);
        return crate::providers::devin::runtime_of_allowance(mode.allows.id()).map(ToString::to_string);
    }
    provider_mode.and_then(|mode| runtime_of_provider_mode(model, mode)).or(runtime_mode)
}

/// What a settings change says when the provider took it but the host could not save it.
const SETTINGS_NOT_SAVED: &str = "Sotto could not save this thread\u{2019}s settings. After the host restarts, the thread may come back with its earlier ones. Check access to Sotto\u{2019}s data folder, then choose the settings you wanted again.";

/// The catalog's model for an ID, as Node's `resolveModel` finds it: the ID itself, or for a Claude long-context
/// variant (`…[1m]`) the base model it is offered on.
pub(crate) fn resolve_model<'a>(models: &'a [AgentModel], model_id: &str) -> Option<&'a AgentModel> {
    if let Some(exact) = models.iter().find(|m| m.id == model_id) {
        return Some(exact);
    }
    let parsed = parse_public_provider_entity_id(model_id);
    if let Some((provider, kind, ref value)) = parsed {
        // Legacy saved threads with unencoded public IDs (e.g. `native:opencode:model:opencode/x` before
        // `public_provider_entity_id` percent-encoded the native ID) still resolve to the catalog's encoded entry.
        let canonical = public_provider_entity_id(provider, kind, value);
        if canonical != model_id {
            if let Some(found) = models.iter().find(|m| m.id == canonical) {
                return Some(found);
            }
        }
    }
    if parsed.as_ref().is_some_and(|(provider, kind, _)| *provider != "claude" || *kind != "model") || parsed.is_none() && model_id.starts_with("native:") {
        return None;
    }
    let value = parsed.as_ref().map_or(model_id, |(_, _, value)| value.as_ref());
    let cut = value.len().checked_sub("[1m]".len()).filter(|&at| at > 0 && value.is_char_boundary(at))?;
    if !value[cut..].eq_ignore_ascii_case("[1m]") {
        return None;
    }
    let base = if parsed.is_some() { public_provider_entity_id("claude", "model", &value[..cut]) } else { value[..cut].to_string() };
    models.iter().find(|m| m.id == base)
}

/// Whether a thread's provider session has started, as Node reads `nativeSessionStarted !== false`: a record that does
/// not say, from a build that did not write it, has started, and so does one with a turn.
fn session_started(thread: &AgentThread) -> bool {
    thread.native_session_started || thread.last_turn.is_some()
}

/// A folder path made absolute with `.` and `..` taken out, as Node's `resolve` makes it.
fn resolved_path(path: &Path) -> PathBuf {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let mut out = PathBuf::new();
    for part in absolute.components() {
        match part {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// Makes a folder with any parents it needs, as Node's `mkdir(…, { recursive: true })`, and answers the first folder it
/// made, or `None` when the folder was there after all.
fn make_folder(dir: &Path) -> std::io::Result<Option<PathBuf>> {
    let mut first = None;
    let mut probe = Some(dir);
    while let Some(folder) = probe.filter(|folder| !folder.exists()) {
        first = Some(folder.to_path_buf());
        probe = folder.parent();
    }
    std::fs::create_dir_all(dir)?;
    Ok(first)
}

/// Takes back a folder Sotto made for a project whose Git did not start, as Node's `undo`: its `.git` when that is all
/// it holds, then each empty folder up to the first one made. Anything put there meanwhile keeps it. Answers whether
/// anything was removed.
fn take_back_folder(dir: &Path, first: &Path) -> bool {
    let entries: Vec<_> = std::fs::read_dir(dir).map(|e| e.flatten().map(|e| e.file_name()).collect()).unwrap_or_default();
    if entries.len() == 1 && entries[0] == ".git" {
        let _ = std::fs::remove_dir_all(dir.join(".git"));
    }
    let mut removed = false;
    let mut folder = Some(dir);
    while let Some(current) = folder {
        if std::fs::remove_dir(current).is_err() {
            break;
        }
        removed = true;
        if current == first {
            break;
        }
        folder = current.parent();
    }
    removed
}

/// A folder's path as two names for it compare: Windows folders match whatever their case.
fn folder_key(path: &str) -> String {
    let resolved = resolved_path(Path::new(path)).to_string_lossy().into_owned();
    if cfg!(windows) { resolved.to_lowercase() } else { resolved }
}

/// Node's words for a draft saved without an image the host no longer keeps (`DRAFT_IMAGE_NOT_SAVED`).
const DRAFT_IMAGE_NOT_SAVED: &str = "An image in this draft is no longer kept, so the draft was saved without it. Your text was saved. Remove the image and attach it again.";

/// Node's words for a follow-up with neither text nor an image.
const NO_PROMPT: &str = "There is no prompt to queue.";
/// The most follow-ups one order may name, as Node's `reorder-followups` schema allows.
const FOLLOWUP_ORDER_MAX: usize = 100;
/// Why a queue waits after a turn that did not finish, in Node's words (`pumpFollowups`).
const QUEUE_UNREVIEWED: &str = "The last turn did not confirm completion. Review the thread and resume its queue when ready.";

/// An order's item IDs, refused as Node's schema refuses one that is not a list of at most a hundred IDs.
fn order_ids(command: &Map<String, Value>) -> Result<Vec<String>, CoordinatorError> {
    let refused = || CoordinatorError::invalid("itemIds must be a list of follow-up IDs.");
    let list = command.get("itemIds").and_then(Value::as_array).filter(|ids| ids.len() <= FOLLOWUP_ORDER_MAX).ok_or_else(refused)?;
    list.iter()
        .map(|id| id.as_str().filter(|id| Uuid::parse_str(id).is_ok()).map(ToString::to_string).ok_or_else(refused))
        .collect()
}

/// Who observes threads, so the host can tell which threads each client shows (ADR-0092).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Observer {
    /// One socket connection, for as long as it lasts.
    Connection(String),
    /// A client's own `observe-threads` command, under its client ID.
    Client(String),
    /// The desktop window this engine runs for.
    DesktopWindow,
}

impl Default for Observer {
    /// A connection of its own, so no two connections ever share what they show.
    fn default() -> Self {
        Self::Connection(Uuid::new_v4().to_string())
    }
}

/// The most threads one `observe-threads` may name, as Node's schema allows.
const OBSERVED_THREADS_MAX: usize = 100;
/// The most failures one Dismiss all may name, as Node's `AGENT_DISMISS_FAILURES_MAX`.
const DISMISS_FAILURES_MAX: usize = 500;

/// Whether a thread's provider is connected and the host with it, as Node's `isThreadProviderConnected` asks of a
/// connected host.
fn thread_provider_connected(statuses: &BTreeMap<String, AgentProviderStatus>, thread: &AgentThread) -> bool {
    let host_connected = statuses.values().any(|status| status.connection == "connected");
    if !host_connected {
        return false;
    }
    if let Some(connected) = thread.extra.get("clientConnected").and_then(Value::as_bool) {
        return connected;
    }
    if thread.provider_id.is_empty() {
        return true;
    }
    statuses.get(&thread.provider_id).is_some_and(|status| status.connection == "connected")
}

/// The longest thread ID Node's command schema reads (`id` in `src/shared/agents.ts`), in UTF-16 code units as zod counts.
const THREAD_ID_MAX: usize = 512;
/// The longest project or other provider entity ID Node's command schema reads (`providerEntityId`).
const PROVIDER_ENTITY_ID_MAX: usize = 6_144;

/// A command's ID field, refused as Node's schema refuses it when it is missing, empty or longer than `max`.
fn required_id<'a>(command: &'a Map<String, Value>, key: &str, max: usize) -> Result<&'a str, CoordinatorError> {
    match command.get(key).and_then(Value::as_str) {
        Some(id) if !id.is_empty() && id.encode_utf16().count() <= max => Ok(id),
        _ => Err(CoordinatorError::invalid(format!("{key} must be an ID."))),
    }
}

/// A Retry, Refresh or Restore branch command in Node's strict command schema's shape
/// (`worktree_reclaim::working_copy_command_shape`), or `invalid_request`.
fn working_copy_command_shape(command: &Map<String, Value>) -> Result<(), CoordinatorError> {
    if crate::worktree_reclaim::working_copy_command_shape(command) {
        Ok(())
    } else {
        Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message()))
    }
}

/// The threads on this host Watcher watches, asked as a thread is checked for deleting (ADR-0140 decision 3), as Node's
/// coordinator asks its Watcher hooks' `watchedThreadIds`.
pub type WatchedThreads = Arc<dyn Fn() -> Vec<String> + Send + Sync>;

/// What a failed erase adds about folders, as Node's `DELETION_FOLDERS_WORDS` (`src/main/agents/workspace.ts`).
const DELETION_FOLDERS_WORDS: &str = "Worktree folders it already removed stay removed; their branches and commits stay.";
/// What Remove worktree says once a thread's own folder is gone, as Node's coordinator says it.
const RECLAIMED_NOTICE: &str = "Worktree removed. The branch is kept.";
/// What Remove worktree says when the host stopped before the folder was held, so nothing was touched.
const RECLAIM_STOPPED: &str = "The host stopped before it could remove this folder. Nothing was removed. Try again.";
/// What Restore branch says once the checkout is back on the branch of the thread's last send, as Node's coordinator says it.
const BRANCH_RESTORED_NOTICE: &str = "Branch restored.";
/// A send whose check of its folder stopped before it finished: this host's own failure, so nothing went and it may go again.
const SEND_FOLDER_UNCHECKED: &str = "Sotto could not check this thread’s working folder, so nothing was sent and nothing in the folder changed. Send it again.";
/// What a prompt meets while its thread takes a new permission mode or another prompt is on its way there, and a settings
/// change while one is, in Node's words (`dispatchPending`).
const EARLIER_ACTION_UNKNOWN: &str = "An earlier action has an unknown result. Reconnect and inspect the provider before retrying; Sotto will not send it twice.";
/// What a steer meets while a prompt is on its way to its thread, in Node's words (`steer`).
const EARLIER_STEER_UNKNOWN: &str = "An earlier action is uncertain. Refresh to reconcile it; it will not be replayed.";
/// A Git command for a thread with no folder to work in, in Node's words (`threadRepositoryFolder`).
const NO_GIT_FOLDER: &str = "This thread has no working folder to read Git from.";
/// A command for a thread the coordinator does not show, in Node's words (`thread` in `src/main/agents/control.ts`).
const SELECT_AVAILABLE_THREAD: &str = "Select an available thread first.";
/// A thread this host does not hold, in Node's words (`thread` in `src/main/agents/workspace.ts`).
const UNKNOWN_THREAD: &str = "This thread is not known to Sotto. Refresh and select it again.";
/// A change to the working folder of Watcher's own thread, as Node's `configureThreadWorkingCopy` refuses it.
const WATCHER_FOLDER_FIXED: &str = "Watcher’s working folder cannot be changed.";
/// A command to an earlier Watcher conversation, as Node's `WatcherHistoryRefusal` says it.
const WATCHER_HISTORY_REFUSED: &str = "This earlier Watcher conversation is read only history. Open Watcher to continue.";
/// What a preview of Remove worktree says when the folder could not be read, as Node's coordinator says it.
const RECLAIM_PREVIEW_FAILED: &str = "The folder could not be checked. Nothing was removed. Check the host connection and try again.";

/// Delete thread…'s removal of a thread's own worktree folder, off the coordinator's thread, as Node's `deleteThreads`
/// does it: why the folder keeps the thread, then, with the folder held, whether anything that began meanwhile keeps it,
/// and then the removal with the user's confirmations. A removal that fails keeps the thread, with Node's words for why.
/// The folder comes back with the result while this removal still holds it.
fn remove_folder_for_delete(
    data_directory: &Path,
    thread_id: &str,
    worktree: &AgentThreadWorktree,
    others: &[Option<String>],
    options: &crate::worktree_reclaim::ReclaimOptions,
    self_tx: &mpsc::UnboundedSender<ActorMessage>,
) -> (Option<String>, DeleteRemoval) {
    let folder = worktree.path.clone().unwrap_or_default();
    let (reason, _) = crate::worktree_reclaim::worktree_deletion_hold(worktree, crate::worktree_reclaim::owns_checkout_alone(&folder, others));
    if let Some(reason) = reason {
        return (None, Err((Some(reason), None)));
    }
    // A change or a choice of working copy holding the folder's checkout refuses the removal with no reason the thread is
    // kept for, as Node's `acquire` throws out of `deleteThreads`.
    if let Err(words) = hold_checkout_removal(self_tx, thread_id, &folder) {
        return (None, Err((None, Some(words))));
    }
    match hold_folder(self_tx, thread_id, &folder, true) {
        Some(None) => {}
        Some(Some(late)) => return (None, Err((Some(late), None))),
        None => return (None, Err((Some(KeptReason::WorktreeError), None))),
    }
    let result = crate::worktree_reclaim::reclaim(data_directory, worktree, options).map_err(|words| (Some(KeptReason::WorktreeError), Some(words)));
    (Some(folder), result)
}

/// Delete thread…'s removal of a thread's own worktree folder: the record it left, or why the thread is kept, with Node's
/// words for a removal that failed; no reason when a hold on the folder's checkout refused the removal.
type DeleteRemoval = Result<AgentThreadWorktree, (Option<KeptReason>, Option<String>)>;

/// A removal waiting for its folder to be held, as `ActorMessage::HoldFolder` answers it; `None` when the coordinator
/// has stopped.
fn hold_folder(self_tx: &mpsc::UnboundedSender<ActorMessage>, thread_id: &str, folder: &str, recheck: bool) -> Option<Option<KeptReason>> {
    let (reply, answer) = oneshot::channel();
    self_tx.send(ActorMessage::HoldFolder { thread_id: thread_id.to_string(), folder: folder.to_string(), recheck, reply }).ok()?;
    answer.blocking_recv().ok()
}

/// Lightweight inputs captured on the actor loop so `compute_start_handover_blocking`
/// can read SQLite (`threads.sqlite` / `subagents.sqlite`) inside `spawn_blocking`.
struct StartHandoverContext {
    data_directory: PathBuf,
    started_from: Value,
    source_id: String,
    source_title: String,
    source_provider: String,
    fallback_messages: Vec<StoredMessage>,
    fallback_activities_len: usize,
}

fn compute_start_handover_blocking(ctx: StartHandoverContext) -> Option<crate::thread_starts::BuiltHandover> {
    match ctx.started_from.get("from").and_then(Value::as_str)? {
        "turn" => {
            let message_id = ctx.started_from.get("messageId").and_then(Value::as_str)?;
            let store = ThreadStore::open_read_only(&ctx.data_directory.join("threads.sqlite")).ok();
            let messages = store
                .as_ref()
                .and_then(|s| s.read_messages(&ctx.source_id).ok())
                .filter(|m| !m.is_empty())
                .unwrap_or(ctx.fallback_messages);
            let wake_ups = store
                .as_ref()
                .and_then(|s| s.read_wake_ups(&ctx.source_id).ok())
                .unwrap_or_default();
            let tool_records = store
                .as_ref()
                .and_then(|s| s.activity_count(&ctx.source_id).ok())
                .unwrap_or(ctx.fallback_activities_len);
            crate::thread_starts::build_reply_handover(
                &ctx.source_id,
                Some(&ctx.source_title),
                &ctx.source_provider,
                &messages,
                message_id,
                &wake_ups,
                tool_records,
                true,
            )
        }
        "agent" => {
            let agent_id = ctx.started_from.get("agentId").and_then(Value::as_str)?;
            let assignment_id = ctx.started_from.get("assignmentId").and_then(Value::as_str).unwrap_or("");
            let store = SubagentStore::open_read_only(&ctx.data_directory.join("subagents.sqlite")).ok()?;
            let row = store.row(&ctx.source_id, agent_id).ok().flatten()?;
            let assignment = store.assignment(&ctx.source_id, agent_id, assignment_id).ok().flatten();
            let prompt = assignment.as_ref().and_then(|a| a.get("prompt")).and_then(Value::as_str);
            let result = assignment.as_ref().and_then(|a| a.get("result")).and_then(Value::as_str);
            crate::thread_starts::build_agent_handover(
                &ctx.source_id,
                Some(&ctx.source_title),
                &ctx.source_provider,
                row.get("title").and_then(Value::as_str),
                row.get("model").and_then(Value::as_str),
                prompt,
                result,
                true,
            )
        }
        _ => None,
    }
}

fn shared_worktree(project_path: &str) -> AgentThreadWorktree {
    AgentThreadWorktree {
        extra: Map::new(),
        mode: "shared".into(),
        status: "ready".into(),
        path: Some(project_path.to_string()),
        repository_root: None,
        branch: None,
        base_branch: None,
        start_from_origin: None,
        existing_worktree_path: None,
        reused: None,
        temporary_branch: None,
        error: None,
        git: None,
    }
}

type NativeForkTarget = (Arc<dyn ProviderAdapter>, Option<String>, Option<String>);

/// Runs the off-actor working-copy preparation and optional native provider fork for
/// `continue-agent` and `fork-thread`, keeping all Git and filesystem I/O in `spawn_blocking`
/// and reclaiming any freshly allocated worktree if the native fork fails.
#[allow(clippy::too_many_arguments)]
async fn run_thread_start_task(
    self_tx: mpsc::UnboundedSender<ActorMessage>,
    lane: Option<String>,
    client: ClientContext,
    selection_revision: u64,
    data_dir: PathBuf,
    project: AgentProject,
    source: AgentThread,
    new_thread_id: String,
    title: String,
    model: AgentModel,
    reasoning_effort: Option<String>,
    runtime_mode: Option<String>,
    provider_mode: Option<String>,
    wants_fresh_independent: bool,
    source_own_worktree: Option<String>,
    trimmed_base: Option<String>,
    start_from_origin: Option<bool>,
    started_from: Value,
    native_fork: Option<NativeForkTarget>,
    reply: oneshot::Sender<Result<Value, CoordinatorError>>,
) {
    let is_native = native_fork.is_some();
    let prep = tokio::task::spawn_blocking({
        let data_dir = data_dir.clone();
        let project_path = project.path.clone();
        move || -> Result<(AgentThreadWorktree, Option<String>, bool), String> {
            if wants_fresh_independent {
                if is_native {
                    let wt = allocate_independent_worktree_with_checkout(
                        &data_dir,
                        &project_path,
                        trimmed_base.as_deref(),
                        None,
                    )?;
                    let wd = wt.path.clone();
                    Ok((wt, wd, true))
                } else {
                    Ok((
                        AgentThreadWorktree {
                            extra: Map::new(),
                            mode: "independent".into(),
                            status: "pending".into(),
                            path: None,
                            repository_root: None,
                            branch: None,
                            base_branch: trimmed_base,
                            start_from_origin,
                            existing_worktree_path: None,
                            reused: None,
                            temporary_branch: None,
                            error: None,
                            git: None,
                        },
                        None,
                        false,
                    ))
                }
            } else if let Some(existing) = source_own_worktree {
                if is_native {
                    let wt = crate::worktree_reclaim::existing_worktree(&project_path, &existing)?;
                    let wd = crate::worktree_reclaim::project_working_directory(&wt)?;
                    Ok((wt, Some(wd), false))
                } else {
                    let selection = crate::worktree_reclaim::WorkingCopySelection {
                        shared: false,
                        base_branch: None,
                        start_from_origin: None,
                        existing_worktree_path: Some(existing),
                    };
                    let wt = crate::worktree_reclaim::selected_working_copy(&data_dir, &project_path, &selection)?;
                    Ok((wt, None, false))
                }
            } else {
                let selection = crate::worktree_reclaim::WorkingCopySelection {
                    shared: true,
                    base_branch: None,
                    start_from_origin: None,
                    existing_worktree_path: None,
                };
                let wt = crate::worktree_reclaim::selected_working_copy(&data_dir, &project_path, &selection)?;
                let wd = wt.path.clone().or(Some(project_path));
                Ok((wt, wd, false))
            }
        }
    })
    .await
    .map_err(|_| "Could not prepare working copy.".to_string())
    .and_then(|r| r);

    let (worktree, working_directory, fresh_allocated) = match prep {
        Ok(tuple) => tuple,
        Err(err) => {
            let _ = self_tx.send(ActorMessage::AsyncCommandDone {
                lane,
                client,
                outcome: Box::new(AsyncCommandOutcome::ThreadStarted {
                    new_thread_id,
                    project_id: project.id,
                    provider_id: model.provider_id,
                    title,
                    model_id: model.id,
                    reasoning_effort,
                    runtime_mode,
                    provider_mode,
                    native_session_started: false,
                    selection_revision,
                    started_from,
                    worktree: Box::new(shared_worktree(&project.path)),
                    working_directory: None,
                    held_folder: None,
                    result: Err((err, None)),
                }),
                reply,
            });
            return;
        }
    };

    let Some((adapter, agent_id, message_id)) = native_fork else {
        let _ = self_tx.send(ActorMessage::AsyncCommandDone {
            lane,
            client,
            outcome: Box::new(AsyncCommandOutcome::ThreadStarted {
                new_thread_id,
                project_id: project.id,
                provider_id: model.provider_id,
                title,
                model_id: model.id,
                reasoning_effort,
                runtime_mode,
                provider_mode,
                native_session_started: false,
                selection_revision,
                started_from,
                worktree: Box::new(worktree),
                working_directory,
                held_folder: None,
                result: Ok(ThreadForkResult {
                    accepted: true,
                    history_messages: Vec::new(),
                    history_error: None,
                }),
            }),
            reply,
        });
        return;
    };

    let source_provider_id = source.provider_id.clone();
    let source_title = source.title.clone();
    let cwd = working_directory
        .clone()
        .or_else(|| worktree.path.clone())
        .unwrap_or_else(|| project.path.clone());
    let fork_res = adapter
        .fork_thread(ThreadForkRequest {
            thread_id: new_thread_id.clone(),
            source_thread_id: source.id,
            record_seed: ThreadRecordSeed {
                project_id: project.id.clone(),
                title: title.clone(),
                created_at: now_iso(),
            },
            cwd,
            model_id: model.id.clone(),
            reasoning_effort: reasoning_effort.clone(),
            runtime_mode: runtime_mode.clone(),
            agent_id,
            message_id,
        })
        .await;

    let succeeded = matches!(&fork_res, Ok(r) if r.accepted);
    let mut held_folder: Option<String> = None;
    let mut leftover_worktree: Option<Box<AgentThreadWorktree>> = None;

    if !succeeded && fresh_allocated {
        let wt_for_reclaim = worktree.clone();
        let folder = wt_for_reclaim.path.clone();
        let tx = self_tx.clone();
        let tid = new_thread_id.clone();
        let data = data_dir.clone();
        let reclaimed = tokio::task::spawn_blocking(move || {
            let held = folder.filter(|f| hold_folder(&tx, &tid, f, false).is_some());
            let opts = crate::worktree_reclaim::ReclaimOptions {
                with_uncommitted_changes: false,
                confirmed_ignored: None,
                confirmed_items: None,
                confirmed_repositories: None,
            };
            let res = crate::worktree_reclaim::reclaim(&data, &wt_for_reclaim, &opts);
            (held, res)
        })
        .await
        .unwrap_or_else(|_| (None, Err("Could not reclaim worktree.".to_string())));
        held_folder = reclaimed.0;
        if reclaimed.1.is_err() {
            leftover_worktree = Some(Box::new(worktree.clone()));
        }
    }

    let result = match fork_res {
        Ok(res) if res.accepted => Ok(res),
        Ok(res) => Err((
            res.history_error.unwrap_or_else(|| {
                format!(
                    "{} did not confirm the copy, so Sotto made no thread for it. It may have kept one, which Sotto leaves alone. Nothing in “{}” changed. Try again.",
                    provider_label(&source_provider_id),
                    source_title
                )
            }),
            leftover_worktree,
        )),
        Err(err) => Err((err.to_string(), leftover_worktree)),
    };

    let _ = self_tx.send(ActorMessage::AsyncCommandDone {
        lane,
        client,
        outcome: Box::new(AsyncCommandOutcome::ThreadStarted {
            new_thread_id,
            project_id: project.id,
            provider_id: model.provider_id,
            title,
            model_id: model.id,
            reasoning_effort,
            runtime_mode,
            provider_mode,
            native_session_started: succeeded,
            selection_revision,
            started_from,
            worktree: Box::new(worktree),
            working_directory,
            held_folder,
            result,
        }),
        reply,
    });
}

/// The worktree folders or threads held, each with how many holds it has, as Node's `gitStatus.hold` and `busyThreads`
/// count them: one that two commands hold at once stays held until the last of them lets it go.
#[derive(Default)]
struct Holds(HashMap<String, usize>);

impl Holds {
    fn hold(&mut self, key: &str) {
        *self.0.entry(key.to_string()).or_default() += 1;
    }

    fn release(&mut self, key: &str) {
        if let Some(holds) = self.0.get_mut(key) {
            *holds -= 1;
            if *holds == 0 {
                self.0.remove(key);
            }
        }
    }

    fn contains(&self, key: &str) -> bool {
        self.0.contains_key(key)
    }
}

/// A checkout a change holds: its folder and every thread that works in it, none of which a send goes to meanwhile.
struct CheckoutHold {
    folder: String,
    /// The checkout's identity, as Node's `checkoutIdentity` keys its guard, which a read of the checkout is held by.
    key: String,
    threads: HashSet<String>,
}

/// A choice of a thread's working copy reading a checkout (`configure-thread-working-copy`), as Node's
/// `reserveWorkingCopySelection` holds it: by the checkout's identity, and with the thread's title for a change it holds back.
struct CheckoutRead {
    key: String,
    title: String,
}

/// What the changing thread itself holds its checkout with, which refuses a change before its checkout is read, as Node's
/// `acquireCheckoutMutationInFolder` checks it first: a question for the user, then a turn.
fn own_checkout_holder(thread: &AgentThread) -> Option<CheckoutHolder> {
    if !thread.requests.is_empty() {
        Some(CheckoutHolder::WaitingAnswer(thread.title.clone()))
    } else if thread.status == "running" {
        Some(CheckoutHolder::Turn(thread.title.clone()))
    } else {
        None
    }
}

/// A change waiting to hold its thread's checkout, as `ActorMessage::HoldCheckout` answers it: why not, in Node's words,
/// with the thread that holds it.
fn hold_checkout(self_tx: &mpsc::UnboundedSender<ActorMessage>, thread_id: &str, folder: &str, key: String, sharing: Vec<String>) -> Result<(), ChangeRefused> {
    let stopped = || ChangeRefused::from("Sotto is closing. Nothing was changed.".to_string());
    let (reply, answer) = oneshot::channel();
    let message = ActorMessage::HoldCheckout { thread_id: thread_id.to_string(), folder: folder.to_string(), key, sharing, reply };
    self_tx.send(message).map_err(|_| stopped())?;
    answer.blocking_recv().map_err(|_| stopped())?
}

fn hold_target_checkout(
    self_tx: &mpsc::UnboundedSender<ActorMessage>,
    hold_key: String,
    folder: &str,
    key: String,
    threads: Vec<String>,
) -> Result<(), ChangeRefused> {
    let stopped = || ChangeRefused::from("Sotto is closing. Nothing was brought back.".to_string());
    let (reply, answer) = oneshot::channel();
    let message = ActorMessage::HoldTargetCheckout {
        hold_key,
        folder: folder.to_string(),
        key,
        threads,
        reply,
    };
    self_tx.send(message).map_err(|_| stopped())?;
    answer.blocking_recv().map_err(|_| stopped())?
}

/// A choice of a thread's working copy waiting to read the checkout keyed `key`, as `ActorMessage::HoldCheckoutRead`
/// answers it: why not, in Node's words.
fn hold_checkout_read(self_tx: &mpsc::UnboundedSender<ActorMessage>, thread_id: &str, key: String) -> Result<(), String> {
    let stopped = || "Sotto is closing. Nothing was changed.".to_string();
    let (reply, answer) = oneshot::channel();
    self_tx.send(ActorMessage::HoldCheckoutRead { thread_id: thread_id.to_string(), key, reply }).map_err(|_| stopped())?;
    answer.blocking_recv().map_err(|_| stopped())?
}

/// A removal of a thread's own worktree folder waiting to hold the checkout `folder` is in as a change, as
/// `ActorMessage::HoldCheckoutRemoval` answers it: why not, in Node's words.
fn hold_checkout_removal(self_tx: &mpsc::UnboundedSender<ActorMessage>, thread_id: &str, folder: &str) -> Result<(), String> {
    let key = crate::worktree_reclaim::checkout_key(folder)?;
    let stopped = || RECLAIM_STOPPED.to_string();
    let (reply, answer) = oneshot::channel();
    self_tx.send(ActorMessage::HoldCheckoutRemoval { thread_id: thread_id.to_string(), key, reply }).map_err(|_| stopped())?;
    answer.blocking_recv().map_err(|_| stopped())?
}

/// A removal waiting for its held folder's Git status reads to finish.
struct FolderWaiter {
    thread_id: String,
    recheck: bool,
    reply: oneshot::Sender<Option<KeptReason>>,
}
/// A thread's title as Node's clearing names it, cut at 512 UTF-16 code units as `title.slice(0, 512)` cuts it.
fn clear_title(title: &str) -> String {
    let mut units = 0;
    title
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 512
        })
        .collect()
}

/// The thread a provider event is about, if it is about one.
fn event_thread_id(event: &ProviderEvent) -> Option<&str> {
    match event {
        ProviderEvent::StatusChanged { .. } => None,
        ProviderEvent::TurnStarted { thread_id, .. }
        | ProviderEvent::MessageAdded { thread_id, .. }
        | ProviderEvent::MessageTextAppended { thread_id, .. }
        | ProviderEvent::MessageReplaced { thread_id, .. }
        | ProviderEvent::ActivityUpserted { thread_id, .. }
        | ProviderEvent::RequestOpened { thread_id, .. }
        | ProviderEvent::RequestCleared { thread_id, .. }
        | ProviderEvent::TurnCompleted { thread_id, .. } => Some(thread_id),
    }
}

/// Whether a `configure-thread` sets a permission mode or a provider mode, which holds the thread's prompts until its result
/// is known. One of only a model, an effort or speed holds none, as Node's `holdsNothingBack` has it (#1192).
fn changes_permission(command: &Map<String, Value>) -> bool {
    ["runtimeMode", "providerMode"].iter().any(|key| command.get(*key).and_then(Value::as_str).is_some())
}

/// What Settle and Restore act on, as Node's `setWorkspaceSettled` names it.
#[derive(Debug, Clone, Copy)]
enum SettledTarget {
    Project,
    Thread,
}

/// Snapshot of projects, models and threads read for thread-move eligibility and creation (`watcherSnapshot`).
#[derive(Debug, Clone)]
pub struct MoveSnapshot {
    pub projects: Vec<AgentProject>,
    pub models: Vec<AgentModel>,
    pub threads: Vec<AgentThread>,
}

/// Outcome of an atomic move-source hold check and fence inside the coordinator actor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HoldThreadOutcome {
    /// Eligible and fenced (and persisted in `agents.json`).
    Fenced,
    /// Definitely not movable now, with plain-English refusal words.
    Refused(String),
    /// Coordinator failed to persist the fence.
    Error(String),
}

/// Dispatch-time guard evaluated right when a move command leaves its lane (ADR-0004).
pub type MoveGuard = Box<dyn FnOnce() -> Result<(), String> + Send>;

const MOVE_FENCES_KEY: &str = "moveFences";
const MOVE_FENCES_MAX: usize = 10_000;
const THREAD_CONTINUED_IN_MAX: usize = 100;
const MOVED_WORKTREE_NOT_MOVED: &str = "That is not a branch Sotto moved here. Nothing was made.";
const MOVED_WORKTREE_NOT_IN_PROJECT: &str =
    "The branch this worker starts from is not in this project. Start the worker again. Nothing was made.";
const MOVED_WORKTREE_GONE: &str =
    "The branch this worker starts from is no longer here. Start the worker again. Nothing was made.";
const MOVED_WORKTREE_NO_SUBDIRECTORY: &str =
    "The project subdirectory is not on the branch this worker starts from. Nothing was made.";

fn is_move_fenced_command(cmd_type: &str) -> bool {
    matches!(
        cmd_type,
        "send"
            | "manual-send"
            | "steer"
            | "steer-followup"
            | "queue-followup"
            | "answer"
            | "compact-thread"
            | "start-thread-session"
    )
}

struct PendingCommand {
    client: ClientContext,
    command: Map<String, Value>,
    /// The decision ID an answer is given under: a socket client's own, or a new one.
    decision_id: Option<String>,
    /// Verified head commit from a paired client's confirmation receipt (`git-pull-request-action`, #1691).
    match_head_commit: Option<String>,
    /// The socket peer's selected thread (`peer.selectedThreadId` in `src/host/socketServer.ts`).
    selected_thread_id: Option<String>,
    /// Internal move origin (`commandFromMove`, #1178): evaluated at lane dispatch right before running.
    move_guard: Option<MoveGuard>,
    reply: oneshot::Sender<Result<Value, CoordinatorError>>,
}

/// A prompt of Watcher's for a thread, with what its own check admitted it on that may have changed since.
pub(crate) struct WatcherPrompt {
    pub thread_id: String,
    pub text: String,
    pub draft_id: String,
    pub message_id: String,
    pub delivery: String,
    /// For the first prompt of a thread it started, the permission that start was admitted with (ADR-0073).
    pub admitted: Option<WatcherPermission>,
    pub expected_turn_id: Option<String>,
    pub expected_last_user_message_id: Option<String>,
}

struct InFlightSend {
    message_id: String,
    command_id: String,
    text: String,
    attachments: Vec<StagedAttachmentEntry>,
    created_at: String,
    flushed: bool,
    turn_already_completed: Option<String>,
}

enum AsyncCommandOutcome {
    Connect {
        explicit: bool,
        outcomes: Vec<(String, Result<(), String>)>,
        suppress_notice: bool,
    },
    Disconnect {
        explicit_provider: Option<String>,
        provider_ids: Vec<String>,
    },
    Configure {
        provider_ids: Vec<String>,
    },
    ConfigureThread {
        thread_id: String,
        model_id: Option<String>,
        reasoning_effort: Option<String>,
        runtime_mode: Option<String>,
        provider_mode: Option<String>,
        result: Result<(), String>,
    },
    ManualSend {
        thread_id: String,
        command_id: String,
        draft_id: String,
        content_digest: String,
        text: String,
        attachments: Vec<StagedAttachmentEntry>,
        elapsed_ms: u64,
        allocated_worktree: Option<Box<AgentThreadWorktree>>,
        /// The project's place in an existing worktree the send took, which is the thread's folder.
        allocated_folder: Option<String>,
        /// The thread's folder, held while the send put it back or read it with Git.
        held_folder: Option<String>,
        /// True when this send stamped `startedFrom.handover.sent` before dispatch (`control.ts:5448`).
        start_handover_sent: bool,
        result: Result<SendMessageAck, String>,
    },
    /// A send turned down before its prompt went out, because its folder could not be put back or read (ADR-0014),
    /// or because its start handover could no longer be read (#1028).
    SendRefused {
        thread_id: String,
        command_id: String,
        draft_id: String,
        words: String,
        held_folder: Option<String>,
        start_handover_sent: bool,
        drop_start_handover: bool,
    },
    Answer {
        thread_id: String,
        request_id: String,
        provider_id: String,
        questions_digest: Option<String>,
        decision_id: String,
        /// Draft revision answered via `send`, recorded in `deliveredDrafts` only after the provider accepts it.
        draft_id: Option<String>,
        content_digest: Option<String>,
        title: String,
        approved: Option<bool>,
        permission_choice: Option<String>,
        client: ClientContext,
        result: Result<(), String>,
    },
    Interrupt {
        thread_id: String,
        result: Result<(), String>,
        /// A user's Stop, with whether its queue pause failed to save: it is turned down in the host's state, as Node's
        /// command path turns it down. Watcher's own Stop, `None`, hears its failure.
        user: Option<bool>,
    },
    Compact {
        result: Result<(), String>,
    },
    /// What Remove worktree would take, read from the folder (ADR-0041), or none when it could not be read.
    ReclaimPreview {
        facts: Option<Value>,
    },
    /// A thread's own worktree folder removed, or why it stayed, in Node's words, with the folder while the removal held it.
    Reclaim {
        folder: Option<String>,
        thread_id: String,
        result: Result<AgentThreadWorktree, String>,
    },
    /// A thread's working copy as Refresh or Retry read it, with its own worktree folder held while it was read.
    WorktreeRead {
        folder: Option<String>,
        thread_id: String,
        record: AgentThreadWorktree,
    },
    /// A thread's project checkout back on the branch of its last send, or why not, with any record read on the way.
    BranchRestore {
        folder: Option<String>,
        /// Whether the thread's checkout was held for the switch.
        checkout_held: bool,
        thread_id: String,
        result: Result<AgentThreadWorktree, (String, Option<Box<AgentThreadWorktree>>)>,
    },
    /// Pull, Switch branch or Initialize Git done, with its notice, or why not, with the thread's working copy as it was
    /// read on the way, the folder it held, and whether its checkout was held.
    LocalGit {
        folder: Option<String>,
        checkout_held: bool,
        thread_id: String,
        record: Option<AgentThreadWorktree>,
        result: Result<String, ChangeRefused>,
    },
    /// `bring-changes-back` (#1030) finished running Git or was refused at admission.
    BringBack {
        folder: Option<String>,
        checkout_held: bool,
        thread_id: String,
        parent_id: String,
        question_key: String,
        is_away: bool,
        worktree_record: Option<AgentThreadWorktree>,
        result: Result<Box<crate::bring_back::BringBackRunResult>, ChangeRefused>,
    },
    /// Stacked `git-action` finished (commit, push, create PR, or any prefix), or refused before starting.
    GitAction {
        folder: Option<String>,
        checkout_held: bool,
        thread_id: String,
        record: Option<AgentThreadWorktree>,
        started: bool,
        progress: Option<Box<crate::git_action::GitActionProgress>>,
        result: Result<Box<crate::git_action::GitActionResult>, ChangeRefused>,
    },
    /// `git-link-pull-request` finished reading the PR via `gh`.
    PullRequestLinked {
        thread_id: String,
        result: Result<Box<crate::pull_requests::PullRequestView>, String>,
    },
    /// `git-pull-request-action` finished running `gh pr <action>` and re-reading the PR.
    PullRequestActed {
        action: crate::pull_requests::GitPullRequestAction,
        result: Result<Option<Box<crate::pull_requests::PullRequestView>>, String>,
    },
    /// `git-checkout-pull-request` finished (`local` or `worktree`).
    PullRequestCheckedOut {
        folder: Option<String>,
        checkout_held: bool,
        thread_id: String,
        view: Option<Box<crate::pull_requests::PullRequestView>>,
        worktree: Option<AgentThreadWorktree>,
        working_directory: Option<Option<String>>,
        result: Result<String, ChangeRefused>,
    },
    /// A thread's working copy as the user chose it before its first send, or why not, with whether a checkout read was
    /// held while it was chosen.
    WorkingCopyChosen {
        thread_id: String,
        read_held: bool,
        result: Result<AgentThreadWorktree, String>,
    },
    /// What deleting a thread with its own worktree folder would do: why it is kept, and the folder's facts.
    DeletePreview {
        thread_id: String,
        kept: Option<KeptReason>,
        worktree: Option<Value>,
    },
    /// A thread's own worktree folder removed for Delete thread…, or why the thread is kept, with Node's words for a
    /// removal that failed, and the folder while the removal held it.
    DeleteThread {
        folder: Option<String>,
        thread_id: String,
        title: String,
        result: DeleteRemoval,
    },
    /// Early-start of a thread's provider session (`start-thread-session`): errors are swallowed silently,
    /// leaving `self.error` untouched (`control.ts:2969-2980`).
    StartThreadSession,
    /// Thread started from another (`continue-agent` or `fork-thread`, handover or native fork, #1028).
    ThreadStarted {
        new_thread_id: String,
        project_id: String,
        provider_id: String,
        title: String,
        model_id: String,
        reasoning_effort: Option<String>,
        runtime_mode: Option<String>,
        provider_mode: Option<String>,
        native_session_started: bool,
        selection_revision: u64,
        started_from: Value,
        worktree: Box<AgentThreadWorktree>,
        working_directory: Option<String>,
        held_folder: Option<String>,
        result: Result<crate::provider::ThreadForkResult, (String, Option<Box<AgentThreadWorktree>>)>,
    },
}

/// What Sotto's tool servers ask of a thread before giving it one, as Node's `admitsTellWatcher` and its kin read the
/// thread: its provider, its kind (`watcher` and `watcher-history` are Watcher's own) and whether it is an owlet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadToolFacts {
    pub provider_id: String,
    pub kind: Option<String>,
    pub owlet: bool,
}

/// The facts a native fork's thread will carry once made, as its `ThreadStarted` record writes them: the chosen model's
/// provider, an ordinary project thread, never an owlet.
fn fork_tool_facts(model: &AgentModel) -> ThreadToolFacts {
    ThreadToolFacts { provider_id: model.provider_id.clone(), kind: Some("project".into()), owlet: false }
}

struct PullRequestReadPlan {
    folder: String,
    reference: String,
    service: Arc<crate::pull_requests::GitPullRequests>,
}

enum ActorMessage {
    GetShell {
        may_answer: bool,
        reply: oneshot::Sender<Value>,
    },
    GetDetail {
        thread_id: String,
        reply: oneshot::Sender<Option<AgentThreadDetail>>,
    },
    GetThreadWorkspace {
        thread_id: String,
        reply: oneshot::Sender<Option<ThreadWorkspace>>,
    },
    GetThreadActivity {
        thread_id: String,
        activity_id: String,
        reply: oneshot::Sender<Option<Value>>,
    },
    GetThreadProvider {
        thread_id: String,
        reply: oneshot::Sender<Option<String>>,
    },
    GetThreadIsOwlet {
        thread_id: String,
        reply: oneshot::Sender<bool>,
    },
    /// What a thread's Sotto tool servers ask of it before giving it one (`ThreadToolFacts`).
    GetThreadToolFacts {
        thread_id: String,
        reply: oneshot::Sender<Option<ThreadToolFacts>>,
    },
    /// The thread's newest message, when it is the user's own: its ID and words, for `tell_watcher`.
    GetToldUserMessage {
        thread_id: String,
        reply: oneshot::Sender<Option<(String, String)>>,
    },
    /// Links the pull request a thread's READY TO MERGE named, once GitHub has said what it is (#2430).
    LinkReadyPullRequest {
        thread_id: String,
        view: Box<crate::pull_requests::PullRequestView>,
        reply: oneshot::Sender<()>,
    },
    GetStartHandover {
        thread_id: String,
        reply: oneshot::Sender<Option<String>>,
    },
    RecordStartHandover {
        thread_id: String,
        sent: Value,
        full_text: String,
        reply: oneshot::Sender<()>,
    },
    ClientUpdatesCheckDone {
        fresh: bool,
        only_providers: Option<HashSet<String>>,
        moves_before: HashMap<String, u64>,
        previous_snapshot: Vec<ClientUpdateRow>,
        readings: Vec<ClientUpdateRow>,
        reply: Option<(ClientContext, oneshot::Sender<Result<Value, CoordinatorError>>)>,
    },
    ClientUpdateStep {
        provider: String,
        step: u32,
    },
    ClientUpdateFinished {
        provider: String,
        outcome: Box<crate::client_updates::ClientUpdateFinishOutcome>,
        notice: Option<String>,
        provider_status: Option<(AgentProviderStatus, Vec<AgentModel>)>,
    },
    GetRunningThreadsCount {
        reply: oneshot::Sender<usize>,
    },
    GetConnectedProviders {
        reply: oneshot::Sender<Vec<String>>,
    },
    GetAttachmentContent {
        digest: String,
        reply: oneshot::Sender<Option<(String, Vec<u8>)>>,
    },
    ReadEvents {
        thread_id: Option<String>,
        after_seq: i64,
        limit: usize,
        reply: oneshot::Sender<(Vec<StoredThreadEvent>, bool, i64)>,
    },
    ObserveThreads {
        observer: Observer,
        thread_ids: Vec<String>,
        shown: bool,
        reply: oneshot::Sender<Vec<(String, Option<AgentThreadDetail>)>>,
    },
    ForgetObserver {
        observer: Observer,
    },
    SetWatchedThreads {
        source: WatchedThreads,
    },
    StageImage {
        name: String,
        mime_type: String,
        data_b64: String,
        dimensions: Option<Value>,
        reply: oneshot::Sender<Result<StagedAttachmentHandle, CoordinatorError>>,
    },
    StageReceived {
        received: Received,
        reply: oneshot::Sender<Result<StagedAttachmentHandle, AttachmentError>>,
    },
    ForgetUnreadable {
        digest: String,
    },
    GetSentAttachment {
        thread_id: String,
        message_id: String,
        attachment_id: String,
        wanted: Wanted,
        reply: oneshot::Sender<Option<(SentAttachment, Option<PathBuf>)>>,
    },
    RunCommand {
        client: ClientContext,
        command: Map<String, Value>,
        decision_id: Option<String>,
        match_head_commit: Option<String>,
        selected_thread_id: Option<String>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    },
    /// Looks up a thread's project ID for socket `select-thread` validation.
    GetThreadProject {
        thread_id: String,
        reply: oneshot::Sender<Option<String>>,
    },
    /// Resolves the active question `requestId` for a thread's draft (`socketServer.ts:1678-1685`).
    GetDraftRequestId {
        thread_id: String,
        reply: oneshot::Sender<Option<String>>,
    },
    /// Unlaned async completion for `refresh-thread-skills` (`control.ts:3222-3239`).
    SkillsRefreshed {
        thread_id: String,
        revision: u64,
        catalog: Value,
        client: ClientContext,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    },
    /// Unlaned async completion for `regenerate-thread-title` (`control.ts:3536-3541`).
    TitleRegenerated {
        thread_id: String,
        title: Option<String>,
        client: ClientContext,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    },
    /// Prepares a `git-pull-request` op read: resolves the repository folder, target reference, existing links and branch PR URL.
    PreparePullRequestRead {
        thread_id: String,
        reference: Option<String>,
        reply: oneshot::Sender<Result<Option<PullRequestReadPlan>, PullRequestOpError>>,
    },
    /// Prepares a `git-pull-request-list` op read: resolves the repository folder and shared `GitPullRequests` service.
    PreparePullRequestList {
        thread_id: String,
        reply: oneshot::Sender<Result<(String, Arc<crate::pull_requests::GitPullRequests>), PullRequestOpError>>,
    },
    /// Observes a fresh `git-pull-request` read across workspace links/worktree PR state and returns the
    /// thread's live `(linked_source, is_branch_pr)` after the read completes.
    SyncPullRequestLink {
        thread_id: String,
        view: Box<crate::pull_requests::PullRequestView>,
        reply: oneshot::Sender<(Option<String>, bool)>,
    },
    CheckRequestAnswer {
        client: ClientContext,
        target: AnswerTarget,
        reply: oneshot::Sender<Result<(), CoordinatorError>>,
    },
    /// The provider's read for an answer check came back.
    RequestAnswerRead {
        client: ClientContext,
        target: AnswerTarget,
        revision: u64,
        read: ThreadRequestsRead,
        reply: oneshot::Sender<Result<(), CoordinatorError>>,
    },
    AcceptedAnswers {
        client_id: String,
        watched: Vec<(String, AnswerTarget)>,
        reply: oneshot::Sender<Vec<String>>,
    },
    RequestWaiting {
        thread_id: String,
        request_id: String,
        reply: oneshot::Sender<bool>,
    },
    AsyncCommandDone {
        lane: Option<String>,
        client: ClientContext,
        outcome: Box<AsyncCommandOutcome>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    },
    /// Live progress update for a running stacked `git-action` on `thread_id`.
    GitActionProgress {
        thread_id: String,
        progress: Box<crate::git_action::GitActionProgress>,
    },
    /// A change to a thread's checkout holds it, as Node's `acquireCheckoutMutationInFolder` reserves one: refused, in
    /// Node's words, while another change holds it, a send in it is on its way, or a thread in it works, waits on an answer
    /// or holds work; otherwise held until the change finishes, and a send to any thread in it waits. `sharing` is the other
    /// threads whose folder is in the same checkout.
    HoldCheckout {
        thread_id: String,
        folder: String,
        key: String,
        sharing: Vec<String>,
        reply: oneshot::Sender<Result<(), ChangeRefused>>,
    },
    /// Holds a target checkout folder during `bring-changes-back` under a distinct hold key so both the
    /// child's worktree and the target's checkout remain protected until the operation finishes.
    HoldTargetCheckout {
        hold_key: String,
        folder: String,
        key: String,
        threads: Vec<String>,
        reply: oneshot::Sender<Result<(), ChangeRefused>>,
    },
    /// Releases a checkout hold acquired via `HoldTargetCheckout`.
    ReleaseCheckoutHold {
        hold_key: String,
    },
    /// A choice of a thread's working copy reads the checkout keyed `key`, as Node's `reserveWorkingCopySelection` takes
    /// a read of it: refused, in Node's words, while a change holds it; otherwise held until the choice is made, and a
    /// change to it waits. A send does not.
    HoldCheckoutRead {
        thread_id: String,
        key: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// A removal of a thread's own worktree folder holds its checkout keyed `key` as a change, as Node's removals take
    /// `acquire(folder, 'mutation', { kind: 'remove-folder' })`: refused, in Node's words, while another change holds it
    /// or a choice of working copy reads it; otherwise held until the removal finishes, and a choice of it or another
    /// change to it waits.
    HoldCheckoutRemoval {
        thread_id: String,
        key: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// A removal of a thread's own worktree folder holds it (ADR-0041): no Git status read starts in it from now, and the
    /// answer waits until one already running has finished, as Node's `gitStatus.hold` and `idle`. Delete thread… also
    /// asks (`recheck`) whether a turn or a request that began meanwhile keeps the thread, as Node's `deleteThreads` asks
    /// once more with the folder held; a thread kept lets the folder go. `None` is the folder held.
    HoldFolder {
        thread_id: String,
        folder: String,
        recheck: bool,
        reply: oneshot::Sender<Option<KeptReason>>,
    },
    GitStatusReady {
        thread_id: String,
        folder: String,
        git: Value,
    },
    WatcherReadThread {
        thread_id: String,
        after_position: Option<i64>,
        limit: usize,
        reply: oneshot::Sender<Option<WatcherThreadRead>>,
    },
    WatcherReadMessage {
        thread_id: String,
        message_id: String,
        reply: oneshot::Sender<Option<StoredMessage>>,
    },
    WatcherCreateThread {
        command: Map<String, Value>,
        reply: oneshot::Sender<Result<(), CoordinatorError>>,
    },
    WatcherSendMessage {
        prompt: WatcherPrompt,
        client: ClientContext,
        reply: oneshot::Sender<Result<(String, Option<String>), WatcherRefusal>>,
    },
    WatcherCancelQueuedFollowups {
        draft_ids: HashSet<String>,
        reply: oneshot::Sender<usize>,
    },
    /// A queued follow-up's send answered (`send_followup`).
    FollowupSent {
        item_id: String,
        draft_id: String,
        outcome: Result<Value, CoordinatorError>,
    },
    WatcherInterrupt {
        thread_id: String,
        client: ClientContext,
        reply: oneshot::Sender<Result<(), CoordinatorError>>,
    },
    WatcherSettleThread {
        thread_id: String,
        settle: bool,
        reply: oneshot::Sender<Result<(), CoordinatorError>>,
    },
    GetProjectsForOrigins {
        reply: oneshot::Sender<Vec<(String, String, Option<String>)>>,
    },
    GetProjectFolder {
        project_id: String,
        reply: oneshot::Sender<Option<PathBuf>>,
    },
    GetThreadFolder {
        thread_id: String,
        reply: oneshot::Sender<Option<PathBuf>>,
    },
    GetProjectSetupContext {
        reply: oneshot::Sender<(String, Vec<String>, PathBuf)>,
    },
    AddProjectForSetup {
        title: String,
        path: String,
        reply: oneshot::Sender<Result<String, String>>,
    },
    SetThreadDelegatedBy {
        thread_id: String,
        delegating_thread_id: String,
        reply: oneshot::Sender<Result<(), CoordinatorError>>,
    },
    MoveSnapshot {
        reply: oneshot::Sender<MoveSnapshot>,
    },
    RunMoveCommand {
        command: Map<String, Value>,
        guard: MoveGuard,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    },
    SetContinuedFrom {
        thread_id: String,
        from: Value,
        reply: oneshot::Sender<Result<(), String>>,
    },
    AddContinuedIn {
        thread_id: String,
        link: Value,
        reply: oneshot::Sender<Result<(), String>>,
    },
    ThreadHandover {
        thread_id: String,
        reply: oneshot::Sender<Option<crate::thread_starts::BuiltHandover>>,
    },
    MoveHoldReason {
        thread_id: String,
        reply: oneshot::Sender<bool>,
    },
    FenceForMove {
        thread_id: String,
        words: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    LiftMoveFence {
        thread_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    MoveFenceOf {
        thread_id: String,
        reply: oneshot::Sender<Option<String>>,
    },
    FencedForMove {
        reply: oneshot::Sender<Vec<String>>,
    },
    HoldThreadForMove {
        thread_id: String,
        machine: String,
        moving_to: Option<String>,
        delegated_open: bool,
        full: bool,
        reply: oneshot::Sender<HoldThreadOutcome>,
    },
    Shutdown {
        reply: oneshot::Sender<()>,
    },
}

/// Cloneable handle to the single-owner Coordinator actor.
#[derive(Clone)]
pub struct CoordinatorHandle {
    tx: mpsc::UnboundedSender<ActorMessage>,
    broadcast_tx: broadcast::Sender<CoordinatorBroadcast>,
}

impl CoordinatorHandle {
    pub fn spawn(
        data_directory: PathBuf,
        host_id: String,
        credentials_secure: bool,
        providers: BTreeMap<String, Arc<dyn ProviderAdapter>>,
    ) -> Result<Self, String> {
        let provider_clients = Arc::new(
            crate::provider_clients::ProviderClients::system_for_data_dir(data_directory.clone()),
        );
        Self::spawn_with_provider_clients(
            data_directory,
            host_id,
            credentials_secure,
            providers,
            provider_clients,
        )
    }

    pub fn spawn_with_provider_clients(
        data_directory: PathBuf,
        host_id: String,
        credentials_secure: bool,
        providers: BTreeMap<String, Arc<dyn ProviderAdapter>>,
        provider_clients: Arc<crate::provider_clients::ProviderClients>,
    ) -> Result<Self, String> {
        let threads_store = ThreadStore::open(&data_directory.join("threads.sqlite"))
            .map_err(|e| format!("Could not open threads.sqlite: {e}"))?;
        let persisted = load_persisted_workspace(&data_directory)?;
        let thread_bindings = load_thread_bindings(&data_directory);
        let (tx, rx) = mpsc::unbounded_channel();
        let (provider_tx, provider_rx) = mpsc::unbounded_channel();
        let (broadcast_tx, _) = broadcast::channel(512);

        let mut full_providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        for &id in ACTIVE_PROVIDERS {
            if let Some(p) = providers.get(id) {
                full_providers.insert(id.to_string(), Arc::clone(p));
            } else {
                full_providers.insert(id.to_string(), Arc::new(HeldProviderAdapter::new(id)));
            }
        }

        let actor = CoordinatorActor::new(
            data_directory,
            host_id,
            credentials_secure,
            threads_store,
            persisted,
            thread_bindings,
            full_providers,
            provider_clients,
            provider_tx,
            tx.clone(),
            broadcast_tx.clone(),
        );

        tokio::spawn(actor.run(rx, provider_rx));
        Ok(Self { tx, broadcast_tx })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<CoordinatorBroadcast> {
        self.broadcast_tx.subscribe()
    }

    pub async fn shell(&self, may_answer: bool) -> Result<Value, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetShell {
                may_answer,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn detail(&self, thread_id: String) -> Result<Option<AgentThreadDetail>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetDetail {
                thread_id,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    /// One activity record of a thread this host holds, as Node's `AgentControl.threadActivity` reads it: none for a
    /// thread the coordinator does not hold, whatever rows `threads.sqlite` still keeps for it.
    pub async fn thread_activity(&self, thread_id: String, activity_id: String) -> Result<Option<Value>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetThreadActivity { thread_id, activity_id, reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn thread_workspace(
        &self,
        thread_id: String,
    ) -> Result<Option<ThreadWorkspace>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetThreadWorkspace {
                thread_id,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    /// The provider of a thread this host holds, or `None` when it holds no such thread.
    pub async fn thread_provider(&self, thread_id: String) -> Result<Option<String>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetThreadProvider { thread_id, reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    /// Whether a thread this host holds is an owlet (ADR-0213).
    pub async fn thread_is_owlet(&self, thread_id: String) -> Result<bool, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetThreadIsOwlet { thread_id, reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    /// What Sotto's tool servers ask of a thread this host holds before giving it one: its provider, its kind and whether
    /// it is an owlet. `None` when the host holds no such thread and is not making it as a native fork.
    pub async fn thread_tool_facts(&self, thread_id: String) -> Result<Option<ThreadToolFacts>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetThreadToolFacts { thread_id, reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    /// The user's own newest message in a thread this host holds, as its ID and words, for a message the thread sends
    /// Watcher, as Node's `toldUserMessage` reads it from Sotto's record and never from the worker: only the thread's
    /// newest message counts, and only if it is the user's, not a wake-up or a handover from another thread. Whether
    /// Watcher sent it is the Watcher record's to say.
    pub async fn told_user_message(&self, thread_id: String) -> Result<Option<(String, String)>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetToldUserMessage { thread_id, reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    /// The pull request a thread's READY TO MERGE names (`ready_to_merge`, #2430), linked to it once GitHub says it is
    /// open, as Node's `linkReadyPullRequest`: one already linked is brought up to what GitHub says and keeps how it was
    /// first made; one not linked is added as `linked`. Never fails: when GitHub cannot be asked, nothing is linked.
    pub async fn link_ready_pull_request(&self, thread_id: String, url: String) {
        let (plan_tx, plan_rx) = oneshot::channel();
        let asked = ActorMessage::PreparePullRequestRead { thread_id: thread_id.clone(), reference: Some(url), reply: plan_tx };
        if self.tx.send(asked).is_err() {
            return;
        }
        let Ok(Ok(Some(PullRequestReadPlan { folder, reference, service }))) = plan_rx.await else { return };
        let Ok(Ok(view)) = tokio::task::spawn_blocking(move || service.view(&folder, &reference)).await else { return };
        let (linked_tx, linked_rx) = oneshot::channel();
        if self.tx.send(ActorMessage::LinkReadyPullRequest { thread_id, view: Box::new(view), reply: linked_tx }).is_ok() {
            let _ = linked_rx.await;
        }
    }

    /// The handover text a started thread will carry on its first message (`start-handover`, #1028),
    /// or `None` once sent, put away, or unreadable.
    pub async fn start_handover(&self, thread_id: String) -> Result<Option<String>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetStartHandover { thread_id, reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn running_threads_count(&self) -> Result<usize, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetRunningThreadsCount { reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn connected_providers(&self) -> Result<Vec<String>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetConnectedProviders { reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn attachment_content(
        &self,
        digest: String,
    ) -> Result<Option<(String, Vec<u8>)>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetAttachmentContent {
                digest,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn events(
        &self,
        thread_id: Option<String>,
        after_seq: i64,
        limit: usize,
    ) -> Result<(Vec<StoredThreadEvent>, bool, i64), CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::ReadEvents {
                thread_id,
                after_seq,
                limit,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    /// One client's observed threads, which replace those it observed before. `shown` is false for a desktop whose
    /// window is behind another app: its threads stay observed but none is shown, which sees a failure (ADR-0092).
    pub async fn observe(
        &self,
        observer: Observer,
        thread_ids: Vec<String>,
        shown: bool,
    ) -> Result<Vec<(String, Option<AgentThreadDetail>)>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::ObserveThreads {
                observer,
                thread_ids,
                shown,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn stage_image(
        &self,
        name: String,
        mime_type: String,
        data_b64: String,
        dimensions: Option<Value>,
    ) -> Result<StagedAttachmentHandle, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::StageImage {
                name,
                mime_type,
                data_b64,
                dimensions,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?
    }

    /// Keeps a file whose every part reached the host and checked out (`stage-file-part`), as Node's host hands it to
    /// `stageAttachment` or, for a video on disk, `stageAttachmentFile`. A video's upload file is moved in, or goes.
    pub async fn stage_received(&self, received: Received) -> Result<StagedAttachmentHandle, AttachmentError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx.send(ActorMessage::StageReceived { received, reply: reply_tx }).map_err(|_| AttachmentError::Failed)?;
        reply_rx.await.map_err(|_| AttachmentError::Failed)?
    }

    /// A reader of a sent file found the content the store keeps for `digest` gone or changed: the store lets it go
    /// unless it reads as its digest again now, in turn with staging.
    pub fn forget_unreadable(&self, digest: String) {
        let _ = self.tx.send(ActorMessage::ForgetUnreadable { digest });
    }

    /// The picture or file `attachment_id` names among the attachments user message `message_id` was sent with, in a
    /// thread this host holds, as the preview store's entry for that message names it (`AttachmentPreviews::sent`), with
    /// where the attachment store keeps its content, if it does.
    pub async fn sent_attachment(
        &self,
        thread_id: String,
        message_id: String,
        attachment_id: String,
        wanted: Wanted,
    ) -> Result<Option<(SentAttachment, Option<PathBuf>)>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetSentAttachment { thread_id, message_id, attachment_id, wanted, reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    /// Enqueues a command synchronously on the coordinator actor in arrival order and returns the
    /// reply channel so callers can preserve strict submission order without blocking their loop.
    pub fn enqueue_command(
        &self,
        client: ClientContext,
        command: Map<String, Value>,
    ) -> Result<oneshot::Receiver<Result<Value, CoordinatorError>>, CoordinatorError> {
        self.enqueue_command_deciding(client, command, None)
    }

    /// Queues a command whose answer, if it is one, is given under `decision_id`, as Node's socket server gives a
    /// client's answer under `answerDecisionId`, so the client can later ask whether that exact answer was taken.
    pub fn enqueue_command_deciding(
        &self,
        client: ClientContext,
        command: Map<String, Value>,
        decision_id: Option<String>,
    ) -> Result<oneshot::Receiver<Result<Value, CoordinatorError>>, CoordinatorError> {
        self.enqueue_command_with_meta(client, command, decision_id, None)
    }

    /// Queues a command with optional server-verified metadata (`decision_id` for `answer`, `match_head_commit` from a
    /// redeemed confirmation receipt for `git-pull-request-action`).
    pub fn enqueue_command_with_meta(
        &self,
        client: ClientContext,
        command: Map<String, Value>,
        decision_id: Option<String>,
        match_head_commit: Option<String>,
    ) -> Result<oneshot::Receiver<Result<Value, CoordinatorError>>, CoordinatorError> {
        self.enqueue_command_with_context(client, command, decision_id, match_head_commit, None)
    }

    /// Queues a command with server-verified metadata and the socket peer's selected thread ID.
    pub fn enqueue_command_with_context(
        &self,
        client: ClientContext,
        command: Map<String, Value>,
        decision_id: Option<String>,
        match_head_commit: Option<String>,
        selected_thread_id: Option<String>,
    ) -> Result<oneshot::Receiver<Result<Value, CoordinatorError>>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::RunCommand {
                client,
                command,
                decision_id,
                match_head_commit,
                selected_thread_id,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        Ok(reply_rx)
    }

    /// Returns the project ID owning `thread_id`, or `None` if `thread_id` is unknown.
    pub async fn thread_project_id(&self, thread_id: String) -> Result<Option<String>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetThreadProject { thread_id, reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    /// Returns the active question `requestId` for `thread_id`'s draft (`socketServer.ts:1678-1685`).
    pub async fn draft_request_id(&self, thread_id: String) -> Result<Option<String>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetDraftRequestId { thread_id, reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    /// Reads one pull request for a thread (`git-pull-request` op), matching `readThreadPullRequest` (`workspace.ts`).
    pub async fn git_pull_request(
        &self,
        request: crate::pull_requests::GitPullRequestRequest,
    ) -> Result<Value, PullRequestOpError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::PreparePullRequestRead {
                thread_id: request.thread_id.clone(),
                reference: request.reference,
                reply: reply_tx,
            })
            .map_err(|_| PullRequestOpError::unavailable(crate::pull_requests::GitPullRequestReadFailure::Unreadable))?;
        let plan = reply_rx
            .await
            .map_err(|_| PullRequestOpError::unavailable(crate::pull_requests::GitPullRequestReadFailure::Unreadable))??;
        let Some(plan) = plan else {
            return Ok(Value::Null);
        };
        let folder = plan.folder;
        let reference = plan.reference;
        let service = plan.service;
        let read = tokio::task::spawn_blocking(move || service.view(&folder, &reference))
            .await
            .map_err(|_| PullRequestOpError::unavailable(crate::pull_requests::GitPullRequestReadFailure::Unreadable))?;
        let view = match read {
            Ok(view) => view,
            Err(crate::pull_requests::GitPullRequestError::Limited { retry_at_ms, .. }) => {
                return Ok(json!({ "limited": { "retryAt": crate::workspace::format_iso_ms(retry_at_ms) } }));
            }
            Err(err) => return Err(PullRequestOpError::unavailable(err.read_failure())),
        };
        let (sync_tx, sync_rx) = oneshot::channel();
        let _ = self.tx.send(ActorMessage::SyncPullRequestLink {
            thread_id: request.thread_id,
            view: Box::new(view.clone()),
            reply: sync_tx,
        });
        let (linked, branch) = sync_rx.await.unwrap_or((None, false));
        let detail = view.to_detail_json(linked.as_deref(), branch);
        Ok(detail)
    }

    /// Lists open pull requests of a thread's GitHub repository (`git-pull-request-list` op).
    pub async fn git_pull_request_list(
        &self,
        request: crate::pull_requests::GitPullRequestListRequest,
    ) -> Result<Value, PullRequestOpError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::PreparePullRequestList {
                thread_id: request.thread_id,
                reply: reply_tx,
            })
            .map_err(|_| PullRequestOpError::unavailable(crate::pull_requests::GitPullRequestReadFailure::Unreadable))?;
        let (folder, service) = reply_rx
            .await
            .map_err(|_| PullRequestOpError::unavailable(crate::pull_requests::GitPullRequestReadFailure::Unreadable))??;
        let read = tokio::task::spawn_blocking(move || service.list(&folder))
            .await
            .map_err(|_| PullRequestOpError::unavailable(crate::pull_requests::GitPullRequestReadFailure::Unreadable))?;
        match read {
            Ok(Some(list)) => Ok(list),
            Ok(None) => Ok(Value::Null),
            Err(crate::pull_requests::GitPullRequestError::Limited { retry_at_ms, .. }) => {
                Ok(json!({ "limited": { "retryAt": crate::workspace::format_iso_ms(retry_at_ms) } }))
            }
            Err(err) => Err(PullRequestOpError::unavailable(err.read_failure())),
        }
    }

    /// Checks that a question a client holds an answer for is still waiting as it was asked, as Node's
    /// `checkRequestAnswer`: refused with Node's words when the client may not answer, when the question changed or
    /// went, while an answer to the thread is on its way, or while its provider is not connected.
    pub async fn check_request_answer(&self, client: ClientContext, target: AnswerTarget) -> Result<(), CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::CheckRequestAnswer { client, target, reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?
    }

    /// Whether a thread still waits on a request, as Node's socket server asks before it keeps an answer's receipt: an
    /// answer to a request that is not waiting is refused stale and keeps none.
    pub async fn request_waiting(&self, thread_id: String, request_id: String) -> Result<bool, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::RequestWaiting { thread_id, request_id, reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    /// The command IDs, of those a client watches, whose exact answers a provider took under that client's decision IDs.
    pub async fn accepted_answers(&self, client_id: String, watched: Vec<(String, AnswerTarget)>) -> Result<Vec<String>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::AcceptedAnswers { client_id, watched, reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn run_command(
        &self,
        client: ClientContext,
        command: Map<String, Value>,
    ) -> Result<Value, CoordinatorError> {
        let reply_rx = self.enqueue_command(client, command)?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?
    }

    pub async fn watcher_read_thread(
        &self,
        thread_id: String,
        after_position: Option<i64>,
        limit: usize,
    ) -> Result<Option<WatcherThreadRead>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::WatcherReadThread {
                thread_id,
                after_position,
                limit,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn watcher_read_message(
        &self,
        thread_id: String,
        message_id: String,
    ) -> Result<Option<StoredMessage>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::WatcherReadMessage {
                thread_id,
                message_id,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn watcher_create_thread(
        &self,
        command: Map<String, Value>,
    ) -> Result<(), CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::WatcherCreateThread {
                command,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?
    }

    /// Where Watcher's prompt got to, or why the coordinator turned it down with nothing sent or kept.
    pub(crate) async fn watcher_send_message(&self, prompt: WatcherPrompt, client: ClientContext) -> Result<(String, Option<String>), WatcherRefusal> {
        let stopped = || refuse("PROVIDER_UNAVAILABLE", "Host coordinator stopped.");
        let (reply, answer) = oneshot::channel();
        self.tx.send(ActorMessage::WatcherSendMessage { prompt, client, reply }).map_err(|_| stopped())?;
        answer.await.map_err(|_| stopped())?
    }

    pub async fn watcher_cancel_queued_followups(
        &self,
        draft_ids: HashSet<String>,
    ) -> Result<usize, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::WatcherCancelQueuedFollowups {
                draft_ids,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn watcher_interrupt(
        &self,
        thread_id: String,
        client: ClientContext,
    ) -> Result<(), CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::WatcherInterrupt {
                thread_id,
                client,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?
    }

    pub async fn watcher_settle_thread(
        &self,
        thread_id: String,
        settle: bool,
    ) -> Result<(), CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::WatcherSettleThread {
                thread_id,
                settle,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?
    }

    pub async fn projects_for_origins(
        &self,
    ) -> Result<Vec<(String, String, Option<String>)>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetProjectsForOrigins { reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn project_folder(&self, project_id: String) -> Option<PathBuf> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetProjectFolder {
                project_id,
                reply: reply_tx,
            })
            .ok()?;
        reply_rx.await.ok().flatten()
    }

    pub async fn thread_folder(&self, thread_id: String) -> Option<PathBuf> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetThreadFolder {
                thread_id,
                reply: reply_tx,
            })
            .ok()?;
        reply_rx.await.ok().flatten()
    }

    pub async fn project_setup_context(
        &self,
    ) -> Result<(String, Vec<String>, PathBuf), CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::GetProjectSetupContext { reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn add_project_for_setup(
        &self,
        title: String,
        path: String,
    ) -> Result<String, String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::AddProjectForSetup { title, path, reply: reply_tx })
            .map_err(|_| "Host coordinator stopped.".to_string())?;
        reply_rx
            .await
            .map_err(|_| "Host coordinator stopped.".to_string())?
    }

    pub async fn set_thread_delegated_by(
        &self,
        thread_id: String,
        delegating_thread_id: String,
    ) -> Result<(), CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::SetThreadDelegatedBy {
                thread_id,
                delegating_thread_id,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?
    }

    pub async fn move_snapshot(&self) -> Result<MoveSnapshot, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::MoveSnapshot { reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn move_command(
        &self,
        command: Map<String, Value>,
        guard: MoveGuard,
    ) -> Result<Value, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::RunMoveCommand {
                command,
                guard,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?
    }

    pub async fn set_continued_from(&self, thread_id: String, from: Value) -> Result<(), String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::SetContinuedFrom {
                thread_id,
                from,
                reply: reply_tx,
            })
            .map_err(|_| "Host coordinator stopped.".to_string())?;
        reply_rx
            .await
            .map_err(|_| "Host coordinator stopped.".to_string())?
    }

    pub async fn add_continued_in(&self, thread_id: String, link: Value) -> Result<(), String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::AddContinuedIn {
                thread_id,
                link,
                reply: reply_tx,
            })
            .map_err(|_| "Host coordinator stopped.".to_string())?;
        reply_rx
            .await
            .map_err(|_| "Host coordinator stopped.".to_string())?
    }

    pub async fn thread_handover(
        &self,
        thread_id: String,
    ) -> Result<Option<crate::thread_starts::BuiltHandover>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::ThreadHandover {
                thread_id,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn move_hold_reason(&self, thread_id: String) -> Result<bool, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::MoveHoldReason {
                thread_id,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn fence_for_move(&self, thread_id: String, words: String) -> Result<(), String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::FenceForMove {
                thread_id,
                words,
                reply: reply_tx,
            })
            .map_err(|_| "Host coordinator stopped.".to_string())?;
        reply_rx
            .await
            .map_err(|_| "Host coordinator stopped.".to_string())?
    }

    pub async fn lift_move_fence(&self, thread_id: String) -> Result<(), String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::LiftMoveFence {
                thread_id,
                reply: reply_tx,
            })
            .map_err(|_| "Host coordinator stopped.".to_string())?;
        reply_rx
            .await
            .map_err(|_| "Host coordinator stopped.".to_string())?
    }

    pub async fn move_fence_of(&self, thread_id: String) -> Result<Option<String>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::MoveFenceOf {
                thread_id,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    pub async fn fenced_for_move(&self) -> Result<Vec<String>, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::FencedForMove { reply: reply_tx })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    /// Atomically checks move eligibility (including pending work, follow-ups, fences, and
    /// delegated children) and fences `thread_id` in one coordinator actor turn (#1178). `full`
    /// (the source's held records at their cap) refuses only once the thread itself could move,
    /// as Node's `hold` checks eligibility before the cap.
    pub async fn hold_thread_for_move(
        &self,
        thread_id: String,
        machine: String,
        moving_to: Option<String>,
        delegated_open: bool,
        full: bool,
    ) -> Result<HoldThreadOutcome, CoordinatorError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorMessage::HoldThreadForMove {
                thread_id,
                machine,
                moving_to,
                delegated_open,
                full,
                reply: reply_tx,
            })
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))?;
        reply_rx
            .await
            .map_err(|_| CoordinatorError::unavailable("Host coordinator stopped."))
    }

    /// A client that went: it shows nothing now.
    pub fn forget_observer(&self, observer: Observer) {
        let _ = self.tx.send(ActorMessage::ForgetObserver { observer });
    }

    /// Where the coordinator asks which of this host's threads Watcher watches, as Node's coordinator is given its
    /// Watcher hooks: a watched thread is kept back from deleting (ADR-0140 decision 3).
    pub fn set_watched_threads(&self, source: WatchedThreads) {
        let _ = self.tx.send(ActorMessage::SetWatchedThreads { source });
    }

    pub async fn shutdown(&self) {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self.tx.send(ActorMessage::Shutdown { reply: reply_tx }).is_ok() {
            let _ = reply_rx.await;
        }
    }
}

/// Preserved TypeScript `workspace.json` + `agents.json` state matching `workspaceSchema`
/// (`src/main/agents/workspace.ts`) and `savedSchema` (`src/main/agents/control.ts`).
#[derive(Debug, Default)]
struct LoadedWorkspace {
    projects: Vec<AgentProject>,
    threads: Vec<AgentThread>,
    project_aliases: Vec<Value>,
    creations: Vec<Value>,
    cleared_thread_ids: Vec<String>,
    snapshot_extra: Map<String, Value>,
    file_extra: Map<String, Value>,
    agents_json_extra: Map<String, Value>,
    agents_config_extra: Map<String, Value>,
    had_saved_configuration: bool,
    configuration: AgentConfiguration,
}

/// TypeScript `ThreadRegistry` binding format (`threads.json` in `src/main/agents/threads.ts`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadBindingRecord {
    thread_id: String,
    provider: String,
    session_id: String,
    project_id: String,
    created_at: String,
}

struct CoordinatorActor {
    data_directory: PathBuf,
    host_id: String,
    credentials_secure: bool,
    thread_store: ThreadStore,
    providers: BTreeMap<String, Arc<dyn ProviderAdapter>>,
    /// Process-wide GitHub host and SSH-alias cache shared across `git-action` runs (10-minute TTL, matching Node).
    github_hosts: Arc<crate::github_pr::GitHubHosts>,
    pull_requests: Arc<crate::pull_requests::GitPullRequests>,
    provider_events_tx: mpsc::UnboundedSender<ProviderEvent>,
    self_tx: mpsc::UnboundedSender<ActorMessage>,
    broadcast_tx: broadcast::Sender<CoordinatorBroadcast>,

    configuration: AgentConfiguration,
    active_project_id: Option<String>,
    active_thread_id: Option<String>,
    selection_revision: u64,
    projects: Vec<AgentProject>,
    threads: Vec<AgentThread>,
    project_aliases: Vec<Value>,
    creations: Vec<Value>,
    /// The cleared threads' IDs in the order `workspace.json` keeps them (ADR-0140 decision 6).
    cleared_thread_ids: Vec<String>,
    /// The same IDs as a set, as Node's `clearedIds`: every provider event asks it, so asking costs the same however
    /// many threads were cleared.
    cleared: HashSet<String>,
    snapshot_extra: Map<String, Value>,
    file_extra: Map<String, Value>,
    agents_json_extra: Map<String, Value>,
    agents_config_extra: Map<String, Value>,
    thread_bindings: HashMap<String, ThreadBindingRecord>,
    details: HashMap<String, AgentThreadDetail>,
    deliveries: Vec<AgentDelivery>,
    /// Each thread's draft revision and the revisions delivered as prompts, kept in `agents.json` as Node keeps them.
    thread_drafts: ThreadDrafts,
    /// Legacy composer state mirrored in shell (`composing`, `draft`, `draftAttachments`, `draftThreadId`, `draftRequestId`).
    composing: bool,
    draft: String,
    draft_attachments: Vec<Value>,
    draft_thread_id: Option<String>,
    draft_request_id: Option<String>,
    manual_draft_id: Option<String>,
    /// Native skill catalogs per thread (`skillCatalogs`, populated by `refresh-thread-skills`).
    skill_catalogs: Vec<Value>,
    /// Monotonic read revision per thread so stale async skill refreshes never overwrite newer ones.
    skill_read_revisions: HashMap<String, u64>,
    /// Threads with a scheduled limit restart that `cancel-restart` can cancel (ADR-0144).
    scheduled_restarts: HashSet<String>,
    provider_statuses: BTreeMap<String, AgentProviderStatus>,
    models: Vec<AgentModel>,
    models_revision: u64,
    client_updates: Vec<ClientUpdateRow>,
    client_updates_mgr: crate::client_updates::ClientUpdatesManager,
    client_checks_in_flight: usize,
    client_retry_deadline: Option<tokio::time::Instant>,
    provider_clients: Arc<crate::provider_clients::ProviderClients>,
    notice: String,
    error: Option<String>,
    global_lane_busy: bool,
    global_queue: VecDeque<PendingCommand>,
    /// The threads with commands of their own running, each with how many: one that did not wait on the thread's lane, as
    /// Watcher's Stop, never ends the hold of the one that did.
    busy_thread_ids: Holds,
    thread_queues: HashMap<String, VecDeque<PendingCommand>>,
    /// The send on its way to each thread, one at a time: `spawn_cmd_manual_send` starts no second, so the thread's events
    /// are its own and only its command ends it.
    in_flight_sends: HashMap<String, InFlightSend>,
    /// The threads whose provider is taking a new permission mode. A send names the mode its thread had when it left, so
    /// none leaves meanwhile (`permission_changing`), and no settings change starts while one is in `in_flight_sends`.
    permission_changes: Holds,
    /// The threads a native fork is making, by their new ID, with the facts their record will carry: Node makes the
    /// record before it asks the provider for the copy, so the copy's launch is given the thread's tool servers. Each goes
    /// when its fork's outcome comes back.
    fork_facts_pending: HashMap<String, ThreadToolFacts>,
    /// The worktree folders being removed (ADR-0041): no Git status read starts in one, as Node's `gitStatus.hold` keeps
    /// one from starting.
    held_worktree_folders: Holds,
    /// The Git status reads running, by folder, and the removals waiting for a held folder's reads to finish.
    git_probes_running: HashMap<String, usize>,
    folder_idle_waiters: HashMap<String, Vec<FolderWaiter>>,
    /// The checkouts a change holds, by the thread that made the change, as Node's `CheckoutMutations` holds them.
    checkout_holds: HashMap<String, CheckoutHold>,
    /// Merge-commit questions held in memory for `bring-changes-back` (#1030), never saved to disk.
    bring_back_questions: HashMap<String, crate::bring_back::BringBackQuestion>,
    /// The checkouts a choice of working copy reads, by the thread whose working copy it is.
    checkout_reads: HashMap<String, CheckoutRead>,
    /// The checkouts a removal of a thread's own worktree folder holds, by the thread, each by its checkout's identity.
    checkout_removals: HashMap<String, String>,
    /// The follow-up queue, kept in `followups.json` as Node keeps it.
    followups: FollowupStore,
    /// Who queued each follow-up while this host ran, by item ID.
    followup_origins: HashMap<String, FollowupOrigin>,
    /// The reply of each steered follow-up's command, answered once its steer is settled, by item ID.
    followup_answers: HashMap<String, FollowupAnswer>,
    thread_snoozes: ThreadSnoozes,
    failures_seen: FailuresSeen,
    /// The answers providers took, kept in `agents.json` as Node keeps them (`answeredRequests`).
    answered_requests: AnsweredRequests,
    /// Threads fenced while moving to another machine (`moveFences` in `agents.json`, #1178).
    move_fences: BTreeMap<String, String>,
    /// How many answers each thread has on their way to its provider, as Node's `answerActivities` counts them.
    answers_in_flight: HashMap<String, usize>,
    /// How many answers each thread has ever started, as Node's `answerActivities` revision counts them, so a check can
    /// tell that another answer started while the provider read the thread.
    answer_revisions: HashMap<String, u64>,
    /// Each client's shown threads, by the name it observes under.
    observations: HashMap<Observer, Vec<String>>,
    staged: StagedAttachments,
    previews: AttachmentPreviews,

    shell_dirty: bool,
    dirty_details: HashSet<String>,
    /// Which of this host's threads Watcher watches, once the host has said where to ask.
    watched_threads: Option<WatchedThreads>,
}

impl CoordinatorActor {
    #[allow(clippy::too_many_arguments)]
    fn new(
        data_directory: PathBuf,
        host_id: String,
        credentials_secure: bool,
        thread_store: ThreadStore,
        persisted: LoadedWorkspace,
        thread_bindings: HashMap<String, ThreadBindingRecord>,
        providers: BTreeMap<String, Arc<dyn ProviderAdapter>>,
        provider_clients: Arc<crate::provider_clients::ProviderClients>,
        provider_events_tx: mpsc::UnboundedSender<ProviderEvent>,
        self_tx: mpsc::UnboundedSender<ActorMessage>,
        broadcast_tx: broadcast::Sender<CoordinatorBroadcast>,
    ) -> Self {
        let mut provider_statuses = BTreeMap::new();
        let mut models = Vec::new();
        for (id, adapter) in &providers {
            provider_statuses.insert(id.clone(), adapter.status());
            models.extend(adapter.models());
        }

        // Read as Node reads it: a queue this build cannot read is set aside, and an item a stop interrupted mid-send is
        // left for the user rather than sent again.
        let mut followups = FollowupStore::new(&data_directory, true);
        if followups.load(&watcher_thread_ids(&persisted.threads)).is_err() {
            eprintln!("[Sotto] followups-unreadable");
        }

        // What each sent message carried, in Node's `attachment-previews.json`, as Keep local history in the host's own
        // settings lets it reach disk.
        let previews = AttachmentPreviews::new(
            &data_directory,
            crate::attachment_previews::history_enabled(&data_directory),
            crate::workspace::now_ms() as f64,
        );
        let mut details = HashMap::new();
        for thread in &persisted.threads {
            let messages = thread_store.read_messages(&thread.id).unwrap_or_default();
            let activities = thread_store
                .read_activities(&thread.id)
                .unwrap_or_default()
                .into_iter()
                .map(|a| a.payload)
                .collect();
            details.insert(
                thread.id.clone(),
                AgentThreadDetail {
                    thread_id: thread.id.clone(),
                    revision: 1,
                    messages,
                    activities,
                    earlier_available: None, earlier_steps: None,
                },
            );
        }

        let available_providers: Vec<String> = ACTIVE_PROVIDERS
            .iter()
            .filter(|&&id| providers.get(id).is_some_and(|adapter| !adapter.is_held()))
            .map(|&id| id.to_string())
            .collect();
        let mut configuration = persisted.configuration;
        // Mirror Node headless host startup (ADR-0036, `src/main/agents/control.ts`):
        // a legacy store saved before `disconnectedProviders` existed wrote an empty
        // `enabledProviders` array only when the user turned every provider off.
        // Record Node's full `ALL_PROVIDER_IDS` set so unadapted Node providers (`deepseek`,
        // `hermes`, `pi`) also stay turned off when switching back to Node.
        if persisted.had_saved_configuration
            && configuration.disconnected_providers.is_none()
            && configuration.enabled_providers.is_empty()
        {
            let all_off: HashSet<&str> = ALL_PROVIDER_IDS.iter().copied().collect();
            configuration.set_disconnected_providers(&all_off, &available_providers);
        } else {
            let off_owned: Vec<String> = configuration.disconnected_providers.clone().unwrap_or_default();
            let off: HashSet<&str> = off_owned.iter().map(String::as_str).collect();
            configuration.set_disconnected_providers(&off, &available_providers);
        }

        let staged = StagedAttachments::new(&data_directory);
        let mut agents_json_extra = persisted.agents_json_extra;
        let thread_snoozes = ThreadSnoozes::take_saved(&mut agents_json_extra);
        let failures_seen = FailuresSeen::take_saved(&mut agents_json_extra);
        let answered_requests = AnsweredRequests::take_saved(&mut agents_json_extra);
        let mut move_fences: BTreeMap<String, String> = BTreeMap::new();
        if let Some(Value::Array(items)) = agents_json_extra.remove(MOVE_FENCES_KEY) {
            for item in items.into_iter().take(MOVE_FENCES_MAX) {
                let Some(obj) = item.as_object() else { continue };
                let Some(tid) = obj.get("threadId").and_then(Value::as_str) else { continue };
                let Some(words) = obj.get("words").and_then(Value::as_str) else { continue };
                if !tid.is_empty()
                    && tid.encode_utf16().count() <= 512
                    && !words.is_empty()
                    && words.encode_utf16().count() <= 600
                {
                    move_fences.insert(tid.to_string(), words.to_string());
                }
            }
        }
        let mut thread_drafts = ThreadDrafts::take_saved(&mut agents_json_extra);
        // A crash between `agents.json` and the queue leaves both copies; the queue's ownership wins (`syncFollowups`).
        thread_drafts.forget_sent(|thread, draft| {
            followups.receipts().iter().any(|r| r.thread_id == thread && r.draft_id == draft)
                || followups.items().iter().any(|i| i.thread_id == thread && i.draft_id == draft)
        });
        let mut threads = with_real_worktree_folders(&data_directory, persisted.threads);
        // Mirror Node workspace startup (`workspace.ts`): a `gitAction` left `running` in `workspace.json` when the
        // host stopped is transitioned to `failed` so the thread does not stay permanently stuck or undeletable.
        let mut recovered_git_action = false;
        let recovered_at = now_iso();
        for thread in &mut threads {
            if let Some(action) = thread.extra.get_mut("gitAction").and_then(Value::as_object_mut) {
                if action.get("status").and_then(Value::as_str) == Some("running") {
                    action.insert("status".into(), Value::String("failed".into()));
                    action.insert("phase".into(), Value::Null);
                    action.insert("stage".into(), Value::Null);
                    action.insert("hook".into(), Value::Null);
                    action.insert("finishedAt".into(), Value::String(recovered_at.clone()));
                    action.insert(
                        "error".into(),
                        Value::String("Sotto stopped while this action ran. Check the folder before running it again.".into()),
                    );
                    recovered_git_action = true;
                }
            }
        }
        let github_hosts = Arc::new(crate::github_pr::GitHubHosts::new(Arc::new(crate::github_pr::SystemGh)));
        let pull_requests = Arc::new(crate::pull_requests::GitPullRequests::new(Arc::clone(&github_hosts)));
        let actor = Self {
            data_directory,
            host_id,
            credentials_secure,
            thread_store,
            providers,
            github_hosts,
            pull_requests,
            provider_events_tx,
            self_tx,
            broadcast_tx,
            configuration,
            active_project_id: None,
            active_thread_id: None,
            selection_revision: 0,
            projects: persisted.projects,
            threads,
            project_aliases: persisted.project_aliases,
            creations: persisted.creations,
            cleared: persisted.cleared_thread_ids.iter().cloned().collect(),
            cleared_thread_ids: persisted.cleared_thread_ids,
            snapshot_extra: persisted.snapshot_extra,
            file_extra: persisted.file_extra,
            agents_json_extra,
            agents_config_extra: persisted.agents_config_extra,
            thread_bindings,
            details,
            deliveries: Vec::new(),
            thread_drafts,
            composing: false,
            draft: String::new(),
            draft_attachments: Vec::new(),
            draft_thread_id: None,
            draft_request_id: None,
            manual_draft_id: None,
            skill_catalogs: Vec::new(),
            skill_read_revisions: HashMap::new(),
            scheduled_restarts: HashSet::new(),
            provider_statuses,
            models,
            models_revision: 1,
            client_updates: Vec::new(),
            client_updates_mgr: crate::client_updates::ClientUpdatesManager::default(),
            client_checks_in_flight: 0,
            client_retry_deadline: None,
            provider_clients,
            notice: String::new(),
            error: None,
            global_lane_busy: false,
            global_queue: VecDeque::new(),
            busy_thread_ids: Holds::default(),
            thread_queues: HashMap::new(),
            in_flight_sends: HashMap::new(),
            permission_changes: Holds::default(),
            fork_facts_pending: HashMap::new(),
            held_worktree_folders: Holds::default(),
            git_probes_running: HashMap::new(),
            folder_idle_waiters: HashMap::new(),
            checkout_holds: HashMap::new(),
            bring_back_questions: HashMap::new(),
            checkout_reads: HashMap::new(),
            checkout_removals: HashMap::new(),
            followups,
            followup_origins: HashMap::new(),
            followup_answers: HashMap::new(),
            thread_snoozes,
            failures_seen,
            answered_requests,
            move_fences,
            answers_in_flight: HashMap::new(),
            answer_revisions: HashMap::new(),
            observations: HashMap::new(),
            staged,
            previews,
            shell_dirty: false,
            dirty_details: HashSet::new(),
            watched_threads: None,
        };
        if recovered_git_action {
            actor.save_workspace();
        }
        actor
    }

    fn available_providers(&self) -> Vec<String> {
        ACTIVE_PROVIDERS
            .iter()
            .filter(|&&id| self.providers.get(id).is_some_and(|adapter| !adapter.is_held()))
            .map(|&id| id.to_string())
            .collect()
    }

    async fn run(
        mut self,
        mut rx: mpsc::UnboundedReceiver<ActorMessage>,
        mut provider_rx: mpsc::UnboundedReceiver<ProviderEvent>,
    ) {
        // A turn this host was running when it stopped is over: no provider in this process holds it. It is recorded as
        // interrupted, as the provider's own read of the thread says, so the thread takes prompts again and its queue waits
        // for the user's review rather than behind a turn that will never end.
        let stopped: Vec<String> = self.threads.iter().filter(|t| turn_running(t)).map(|t| t.id.clone()).collect();
        for thread_id in &stopped {
            // What it asked went with it: no provider here holds the question or the permission any more.
            if let Some(thread) = self.threads.iter_mut().find(|t| &t.id == thread_id) {
                thread.requests.clear();
            }
            self.finish_turn(thread_id, "interrupted");
        }

        // Connect every non-held provider concurrently at startup except the ones the user
        // turned off in `agents.json` (ADR-0036), while still honouring Shutdown immediately
        // so slow provider startup can never block exit.
        let disconnected: HashSet<String> = self
            .configuration
            .disconnected_providers
            .clone()
            .unwrap_or_default()
            .into_iter()
            .collect();
        let mut startup_connects: tokio::task::JoinSet<(String, Result<(), String>)> =
            tokio::task::JoinSet::new();
        for (id, adapter) in &self.providers {
            if !adapter.is_held() && !disconnected.contains(id) {
                let provider_id = id.clone();
                let adapter = Arc::clone(adapter);
                let tx = self.provider_events_tx.clone();
                startup_connects.spawn(async move {
                    let result = adapter.connect(tx).await;
                    (provider_id, result)
                });
            }
        }
        let mut startup_errors: HashMap<String, String> = HashMap::new();
        let mut deferred_messages: VecDeque<ActorMessage> = VecDeque::new();
        while !startup_connects.is_empty() {
            tokio::select! {
                Some(joined) = startup_connects.join_next() => {
                    if let Ok((provider_id, outcome)) = joined {
                        match outcome {
                            Ok(()) => {
                                eprintln!("[Sotto] provider-connected provider={provider_id}");
                            }
                            Err(err) => {
                                eprintln!("[Sotto] provider-connect-failed provider={provider_id}");
                                startup_errors.insert(provider_id, err);
                            }
                        }
                    }
                }
                Some(msg) = rx.recv() => {
                    match msg {
                        ActorMessage::Shutdown { reply } => {
                            startup_connects.abort_all();
                            while startup_connects.join_next().await.is_some() {}
                            for adapter in self.providers.values() {
                                let _ = adapter.disconnect().await;
                            }
                            self.save_workspace();
                            let _ = reply.send(());
                            return;
                        }
                        other => deferred_messages.push_back(other),
                    }
                }
            }
        }
        for (id, adapter) in &self.providers {
            let mut status = adapter.status();
            if let Some(err) = startup_errors.get(id) {
                if status.connection != "connected" {
                    status.connection = "error".into();
                    if status.error.is_none() {
                        status.error = Some(err.clone());
                    }
                }
            }
            self.provider_statuses.insert(id.clone(), status);
        }
        while let Ok(ev) = provider_rx.try_recv() {
            self.handle_provider_event(ev);
        }
        for (id, err) in startup_errors {
            if let Some(status) = self.provider_statuses.get_mut(&id) {
                if status.connection != "connected" {
                    status.connection = "error".into();
                    if status.error.is_none() {
                        status.error = Some(err);
                    }
                }
            }
        }
        self.rebuild_catalog();
        // The saved marks and snoozes are read against the threads before any client is answered, as Node reads its
        // first snapshot: a failed thread is named, and a mark or snooze that no longer holds goes.
        if self.track_marks() {
            self.save_workspace();
        }
        for msg in deferred_messages {
            self.handle_actor_message(msg);
        }
        if self.configuration.check_client_updates {
            self.spawn_client_updates_check(false, None, None);
        }

        let mut flush_tick = tokio::time::interval(Duration::from_millis(PUBLISH_COALESCE_MS));
        flush_tick.tick().await;
        // Hourly background client update check (`CLIENT_CHECK_INTERVAL_MS`, ADR-0042).
        let mut client_check_tick = tokio::time::interval(Duration::from_secs(60 * 60));
        client_check_tick.tick().await;

        loop {
            let retry_fut = async {
                match self.client_retry_deadline {
                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                    None => std::future::pending::<()>().await,
                }
            };
            tokio::select! {
                Some(msg) = rx.recv() => {
                    match msg {
                        ActorMessage::Shutdown { reply } => {
                            for adapter in self.providers.values() {
                                let _ = adapter.disconnect().await;
                            }
                            self.save_workspace();
                            let _ = reply.send(());
                            break;
                        }
                        other => {
                            self.handle_actor_message(other);
                        }
                    }
                }
                Some(ev) = provider_rx.recv() => {
                    self.handle_provider_event(ev);
                }
                _ = flush_tick.tick() => {
                    if self.thread_snoozes.expire(chrono::Utc::now()) {
                        self.shell_dirty = true;
                        self.save_workspace();
                    }
                    self.flush_dirty();
                }
                _ = client_check_tick.tick() => {
                    if self.configuration.check_client_updates
                        && self.client_checks_in_flight == 0
                        && !self.client_updates_mgr.is_updating()
                    {
                        self.spawn_client_updates_check(false, None, None);
                    }
                }
                _ = retry_fut => {
                    self.client_retry_deadline = None;
                    if !self.configuration.check_client_updates || self.client_checks_in_flight > 0 {
                        continue;
                    }
                    if self.client_updates_mgr.is_updating() {
                        if let Some(delay) = self.client_updates_mgr.next_unanswered_retry_delay() {
                            self.client_retry_deadline = Some(tokio::time::Instant::now() + delay);
                        }
                        continue;
                    }
                    let due: HashSet<String> = self.client_updates_mgr.take_due_unanswered().into_iter().collect();
                    if !due.is_empty() {
                        self.spawn_client_updates_check(false, Some(due), None);
                    }
                }
            }
        }
    }

    fn handle_actor_message(&mut self, msg: ActorMessage) {
        match msg {
            ActorMessage::GetShell { may_answer, reply } => {
                let _ = reply.send(self.build_shell(may_answer));
            }
            ActorMessage::GetDetail { thread_id, reply } => {
                let detail = self.details.get(&thread_id).cloned().or_else(|| {
                    let messages = self.thread_store.read_messages(&thread_id).unwrap_or_default();
                    let activities: Vec<Value> = self
                        .thread_store
                        .read_activities(&thread_id)
                        .unwrap_or_default()
                        .into_iter()
                        .map(|a| a.payload)
                        .collect();
                    if messages.is_empty() && activities.is_empty() {
                        None
                    } else {
                        Some(AgentThreadDetail {
                            thread_id: thread_id.clone(),
                            revision: 1,
                            messages,
                            activities,
                            earlier_available: None, earlier_steps: None,
                        })
                    }
                }).map(|detail| self.outbound(detail));
                let _ = reply.send(detail);
            }
            ActorMessage::GetThreadWorkspace { thread_id, reply } => {
                let ws = self.resolve_thread_workspace(&thread_id);
                let _ = reply.send(ws);
            }
            ActorMessage::GetThreadActivity { thread_id, activity_id, reply } => {
                let named = |record: &Value| record.get("id").and_then(Value::as_str) == Some(activity_id.as_str());
                let record = if !self.threads.iter().any(|thread| thread.id == thread_id) {
                    None
                } else if let Some(detail) = self.details.get(&thread_id) {
                    detail.activities.iter().find(|record| named(record)).cloned()
                } else {
                    self.thread_store
                        .read_activities(&thread_id)
                        .unwrap_or_default()
                        .into_iter()
                        .map(|stored| stored.payload)
                        .find(|record| named(record))
                };
                let _ = reply.send(record);
            }
            ActorMessage::GetThreadProvider { thread_id, reply } => {
                let provider = self.threads.iter().find(|t| t.id == thread_id).map(|t| t.provider_id.clone());
                let _ = reply.send(provider);
            }
            ActorMessage::GetThreadIsOwlet { thread_id, reply } => {
                let is_owlet = self
                    .threads
                    .iter()
                    .find(|t| t.id == thread_id)
                    .is_some_and(|t| crate::owlets::is_owlet_thread(&t.extra));
                let _ = reply.send(is_owlet);
            }
            ActorMessage::GetThreadToolFacts { thread_id, reply } => {
                let facts = self
                    .threads
                    .iter()
                    .find(|t| t.id == thread_id)
                    .map(|thread| ThreadToolFacts {
                        provider_id: thread.provider_id.clone(),
                        kind: thread.kind.clone(),
                        owlet: crate::owlets::is_owlet_thread(&thread.extra),
                    })
                    .or_else(|| self.fork_facts_pending.get(&thread_id).cloned());
                let _ = reply.send(facts);
            }
            ActorMessage::GetToldUserMessage { thread_id, reply } => {
                let _ = reply.send(self.told_user_candidate(&thread_id));
            }
            ActorMessage::LinkReadyPullRequest { thread_id, view, reply } => {
                self.link_ready_pull_request(&thread_id, &view);
                let _ = reply.send(());
            }
            ActorMessage::GetStartHandover { thread_id, reply } => {
                let Some(ctx) = self.start_handover_context(&thread_id) else {
                    let _ = reply.send(None);
                    return;
                };
                tokio::spawn(async move {
                    let built = tokio::task::spawn_blocking(move || compute_start_handover_blocking(ctx))
                        .await
                        .ok()
                        .flatten();
                    let text = built
                        .map(|b| crate::thread_starts::start_handover_prefix(&b.text).trim_end().to_string());
                    let _ = reply.send(text);
                });
            }
            ActorMessage::RecordStartHandover { thread_id, sent, full_text, reply } => {
                self.mark_start_handover_sent(&thread_id, Some(sent));
                if let Some(in_flight) = self.in_flight_sends.get_mut(&thread_id) {
                    in_flight.text = full_text;
                }
                let _ = reply.send(());
            }
            ActorMessage::ClientUpdatesCheckDone {
                fresh,
                only_providers,
                moves_before,
                previous_snapshot,
                readings,
                reply,
            } => {
                self.client_checks_in_flight = self.client_checks_in_flight.saturating_sub(1);
                let before_updates = self.client_updates.clone();
                let before_dismissed = self.client_updates_mgr.client_updates_dismissed_at.clone();
                if self.configuration.check_client_updates {
                    let present_ids: HashSet<String> = self
                        .provider_statuses
                        .values()
                        .filter(|p| p.connection == "connected")
                        .filter(|p| crate::provider_clients::extract_client_version(&p.version).is_some())
                        .map(|p| p.id.clone())
                        .collect();
                    let next_delay = self
                        .client_updates_mgr
                        .record_check_answers(&readings, &present_ids);
                    if self.client_retry_deadline.is_none() {
                        if let Some(delay) = next_delay {
                            self.client_retry_deadline = Some(tokio::time::Instant::now() + delay);
                        }
                    }
                    let merged_readings = if let Some(ref only) = only_providers {
                        let mut combined: Vec<ClientUpdateRow> = self
                            .client_updates
                            .iter()
                            .filter(|r| !only.contains(&r.id))
                            .cloned()
                            .collect();
                        combined.extend(readings);
                        combined
                    } else {
                        readings
                    };
                    self.client_updates_mgr.apply_checked_readings(
                        &mut self.client_updates,
                        merged_readings,
                        &moves_before,
                        &previous_snapshot,
                        fresh,
                    );
                } else {
                    self.client_updates.clear();
                    self.client_retry_deadline = None;
                }
                if let Some((client, tx)) = reply {
                    self.error = None;
                    self.shell_dirty = true;
                    self.flush_dirty();
                    let _ = tx.send(Ok(self.build_shell(client.may_answer)));
                } else if before_dismissed != self.client_updates_mgr.client_updates_dismissed_at
                    || !crate::client_updates::same_client_readings(&before_updates, &self.client_updates)
                {
                    // Mirror Node `readClientsAfresh` (`clientUpdates.ts:255`): only publish background
                    // checks when a reading or dismissal actually moved, not on `checkedAt` alone.
                    self.shell_dirty = true;
                    self.flush_dirty();
                }
            }
            ActorMessage::ClientUpdateStep { provider, step } => {
                self.client_updates_mgr
                    .set_step(&provider, &mut self.client_updates, step);
                self.shell_dirty = true;
                self.flush_dirty();
            }
            ActorMessage::ClientUpdateFinished {
                provider,
                outcome,
                notice,
                provider_status,
            } => {
                if let Some((status, models)) = provider_status {
                    // Never overwrite a provider that disconnected while the post-install check ran.
                    let currently_connected = self
                        .provider_statuses
                        .get(&provider)
                        .is_some_and(|s| s.connection == "connected");
                    if currently_connected || status.connection != "connected" {
                        self.provider_statuses.insert(provider.clone(), status);
                        let mut next_models: Vec<AgentModel> = self
                            .models
                            .iter()
                            .filter(|m| m.provider_id != provider)
                            .cloned()
                            .collect();
                        next_models.extend(models);
                        if next_models != self.models {
                            self.models = next_models;
                            self.models_revision += 1;
                        }
                    }
                }
                self.client_updates_mgr.finish_one(
                    &provider,
                    &mut self.client_updates,
                    *outcome,
                    now_iso(),
                );
                if let Some(msg) = notice {
                    self.notice = msg;
                }
                self.shell_dirty = true;
                self.pump_client_updates();
                self.flush_dirty();
            }
            ActorMessage::GetRunningThreadsCount { reply } => {
                let count = self.threads.iter().filter(|t| t.status == "running").count();
                let _ = reply.send(count);
            }
            ActorMessage::GetConnectedProviders { reply } => {
                let connected = self
                    .provider_statuses
                    .iter()
                    .filter(|(_, status)| status.connection == "connected")
                    .map(|(id, _)| id.clone())
                    .collect();
                let _ = reply.send(connected);
            }
            ActorMessage::GetAttachmentContent { digest, reply } => {
                // An image the store keeps, staged in this run or before it, and never a file, which draws no chip.
                let _ = reply.send(self.staged.read_image(&digest));
            }
            ActorMessage::ForgetUnreadable { digest } => self.staged.forget_unreadable(&digest),
            ActorMessage::ReadEvents {
                thread_id,
                after_seq,
                limit,
                reply,
            } => {
                let latest = self.thread_store.latest_seq().unwrap_or(0);
                let (mut events, has_more) = self
                    .thread_store
                    .read_events(thread_id.as_deref(), after_seq, limit)
                    .unwrap_or_default();
                let now = crate::workspace::now_ms() as f64;
                for event in &mut events {
                    self.previews.decorate_event(&event.thread_id, &mut event.event, now);
                }
                let _ = reply.send((events, has_more, latest));
            }
            ActorMessage::ForgetObserver { observer } => {
                if self.observations.remove(&observer).is_some() {
                    self.show_threads();
                }
            }
            ActorMessage::SetWatchedThreads { source } => self.watched_threads = Some(source),
            ActorMessage::ObserveThreads { observer, thread_ids, shown, reply } => {
                self.set_observation(observer, &thread_ids, shown.then(|| thread_ids.clone()));
                let mut out = Vec::with_capacity(thread_ids.len());
                for tid in &thread_ids {
                    if self.threads.iter().any(|t| t.id == *tid && t.worktree.as_ref().is_some_and(|wt| wt.git.is_none())) {
                        self.read_git_status(tid);
                    }
                    out.push((tid.clone(), self.details.get(tid).cloned().map(|detail| self.outbound(detail))));
                }
                let _ = reply.send(out);
            }
            ActorMessage::StageImage {
                name,
                mime_type,
                data_b64,
                dimensions,
                reply,
            } => {
                let res = self
                    .staged
                    .stage_image(&name, &mime_type, &data_b64, dimensions)
                    .map_err(attachment_refusal);
                let _ = reply.send(res);
            }
            ActorMessage::StageReceived { received, reply } => {
                let res = match received {
                    Received::File { name, mime_type, bytes } => self.staged.stage_received_bytes(&name, &mime_type, &bytes),
                    Received::Video { name, mime_type, path, digest } => {
                        let res = self.staged.stage_received_file(&name, &mime_type, &path, &digest);
                        // Moved in, or not kept: either way the upload's file is no longer the host's to hold.
                        let _ = std::fs::remove_file(&path);
                        res
                    }
                };
                let _ = reply.send(res);
            }
            ActorMessage::GetSentAttachment { thread_id, message_id, attachment_id, wanted, reply } => {
                // Of a thread this host holds, as Node finds a message in the state it publishes.
                let message = if !self.threads.iter().any(|thread| thread.id == thread_id) {
                    None
                } else if let Some(found) = self
                    .details
                    .get(&thread_id)
                    .and_then(|detail| detail.messages.iter().find(|message| message.id == message_id))
                {
                    Some(found.clone())
                } else {
                    self.thread_store.read_message_by_id(&thread_id, &message_id).ok().flatten()
                };
                let now = crate::workspace::now_ms() as f64;
                let found = message
                    .and_then(|message| self.previews.sent(&thread_id, &message, &attachment_id, wanted, now))
                    .map(|file| {
                        let path = self.staged.content_path(&file.digest);
                        (file, path)
                    });
                let _ = reply.send(found);
            }
            ActorMessage::GitStatusReady { thread_id, folder, git } => {
                let left = self.git_probes_running.get_mut(&folder).map_or(0, |running| {
                    *running = running.saturating_sub(1);
                    *running
                });
                if left == 0 {
                    self.git_probes_running.remove(&folder);
                    for waiter in self.folder_idle_waiters.remove(&folder).unwrap_or_default() {
                        self.answer_folder_hold(&folder, waiter);
                    }
                }
                // A status read that finished as its folder was removed, or after, says nothing of the folder now.
                let held = self.held_worktree_folders.contains(&folder);
                if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                    if let Some(wt) = thread.worktree.as_mut().filter(|wt| !held && !wt.reclaimed()) {
                        wt.git = Some(git);
                        self.shell_dirty = true;
                        self.flush_dirty();
                    }
                }
            }
            ActorMessage::WatcherReadThread {
                thread_id,
                after_position,
                limit,
                reply,
            } => {
                let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
                    let _ = reply.send(None);
                    return;
                };
                let provider_connected = self
                    .provider_statuses
                    .get(&thread.provider_id)
                    .is_some_and(|s| s.connection == "connected");
                let availability = if provider_connected {
                    "available"
                } else {
                    "unavailable"
                }
                .to_string();
                let history_epoch = match self.thread_store.read_message_epoch(&thread_id) {
                    Ok(Some((Some(epoch), _))) if !epoch.is_empty() => epoch,
                    Ok(Some((None, seq))) => format!("seq:{seq}"),
                    _ => "0".into(),
                };
                let page = self
                    .thread_store
                    .read_forward_messages(&thread_id, after_position, limit)
                    .ok();
                let (mut messages, earlier_available, has_more) = match page {
                    Some(p) if !p.messages.is_empty() || after_position.is_some() => {
                        (p.messages, p.earlier_available, p.has_more)
                    }
                    _ => {
                        // Fall back to in-memory detail when messages have not yet hit SQLite.
                        let mem = self
                            .details
                            .get(&thread_id)
                            .map(|d| d.messages.clone())
                            .unwrap_or_default();
                        let total = mem.len();
                        let start = total.saturating_sub(limit);
                        let slice: Vec<(StoredMessage, i64)> = mem
                            .into_iter()
                            .enumerate()
                            .skip(start)
                            .map(|(i, m)| (m, i as i64))
                            .collect();
                        (slice, start > 0, false)
                    }
                };
                self.previews.decorate(&thread_id, messages.iter_mut().map(|(message, _)| message), crate::workspace::now_ms() as f64);
                let activities = self
                    .details
                    .get(&thread_id)
                    .map(|d| d.activities.clone())
                    .unwrap_or_else(|| {
                        self.thread_store
                            .read_activities(&thread_id)
                            .unwrap_or_default()
                            .into_iter()
                            .map(|a| a.payload)
                            .collect()
                    });
                let _ = reply.send(Some(WatcherThreadRead {
                    availability,
                    history_epoch,
                    messages,
                    earlier_available,
                    has_more,
                    activities,
                }));
            }
            ActorMessage::WatcherReadMessage {
                thread_id,
                message_id,
                reply,
            } => {
                let found = self
                    .details
                    .get(&thread_id)
                    .and_then(|d| d.messages.iter().find(|m| m.id == message_id).cloned())
                    .or_else(|| {
                        self.thread_store
                            .read_message_by_id(&thread_id, &message_id)
                            .ok()
                            .flatten()
                    });
                let _ = reply.send(found);
            }
            ActorMessage::WatcherCreateThread { command, reply } => {
                let res = self.cmd_create_thread(&command, true, false);
                if res.is_ok() {
                    self.shell_dirty = true;
                    self.flush_dirty();
                }
                let _ = reply.send(res);
            }
            ActorMessage::WatcherSendMessage {
                prompt,
                client,
                reply,
            } => {
                let queues = match self.watcher_prompt_queues(&prompt) {
                    Ok(queues) => queues,
                    Err(refused) => {
                        let _ = reply.send(Err(refused));
                        return;
                    }
                };
                let WatcherPrompt { thread_id, text, draft_id, message_id, .. } = prompt;
                if queues {
                    let prompt = FollowupPrompt { thread_id, draft_id, text, ..FollowupPrompt::default() };
                    let answer = match self.followups.enqueue_prompt(prompt, &watcher_thread_ids(&self.threads)) {
                        Ok(Some(item_id)) => {
                            self.followup_origins.insert(item_id.clone(), FollowupOrigin { client, message_id: Some(message_id) });
                            Ok(("queued".into(), Some(item_id)))
                        }
                        Ok(None) => Ok(("accepted".into(), None)),
                        Err(words) => Err(refuse("PROVIDER_UNAVAILABLE", words)),
                    };
                    self.shell_dirty = true;
                    self.flush_dirty();
                    let _ = reply.send(answer);
                    return;
                }
                let mut cmd = Map::new();
                cmd.insert("type".into(), Value::String("manual-send".into()));
                cmd.insert("threadId".into(), Value::String(thread_id.clone()));
                cmd.insert("text".into(), Value::String(text));
                cmd.insert("draftId".into(), Value::String(draft_id.clone()));
                let (inner_tx, inner_rx) = oneshot::channel();
                self.busy_thread_ids.hold(&thread_id);
                self.spawn_cmd_manual_send(
                    Some(thread_id),
                    client,
                    &cmd,
                    Some(message_id),
                    false,
                    inner_tx,
                );
                tokio::spawn(async move {
                    let mapped = match inner_rx.await {
                        Ok(Ok(shell)) => {
                            let status = shell
                                .get("deliveries")
                                .and_then(Value::as_array)
                                .and_then(|arr| {
                                    arr.iter().rev().find(|d| {
                                        d.get("draftId").and_then(Value::as_str)
                                            == Some(draft_id.as_str())
                                    })
                                })
                                .and_then(|d| d.get("status").and_then(Value::as_str))
                                .unwrap_or("accepted")
                                .to_string();
                            Ok((status, None))
                        }
                        // What the send met on its way is a failed delivery.
                        _ => Ok(("failed".into(), None)),
                    };
                    let _ = reply.send(mapped);
                });
            }
            ActorMessage::WatcherCancelQueuedFollowups { draft_ids, reply } => {
                let removed = self.followups.cancel_drafts(&draft_ids, &watcher_thread_ids(&self.threads)).unwrap_or(0);
                if removed > 0 {
                    self.shell_dirty = true;
                    self.flush_dirty();
                }
                let _ = reply.send(removed);
            }
            ActorMessage::WatcherInterrupt {
                thread_id,
                client,
                reply,
            } => {
                let mut cmd = Map::new();
                cmd.insert("type".into(), Value::String("interrupt".into()));
                cmd.insert("threadId".into(), Value::String(thread_id.clone()));
                let (inner_tx, inner_rx) = oneshot::channel();
                self.busy_thread_ids.hold(&thread_id);
                self.spawn_cmd_interrupt(Some(thread_id), client, &cmd, None, inner_tx);
                tokio::spawn(async move {
                    let mapped = match inner_rx.await {
                        Ok(Ok(_)) => Ok(()),
                        Ok(Err(err)) => Err(err),
                        Err(_) => Err(CoordinatorError::unavailable("Host coordinator stopped.")),
                    };
                    let _ = reply.send(mapped);
                });
            }
            ActorMessage::WatcherSettleThread {
                thread_id,
                settle,
                reply,
            } => {
                let res = self
                    .set_workspace_settled(SettledTarget::Thread, &thread_id, settle)
                    .map_err(CoordinatorError::invalid);
                if res.is_ok() {
                    self.shell_dirty = true;
                    self.flush_dirty();
                }
                let _ = reply.send(res);
            }
            ActorMessage::GetProjectsForOrigins { reply } => {
                let out = self
                    .projects
                    .iter()
                    .map(|p| (p.id.clone(), p.path.clone(), p.provider_id.clone()))
                    .collect();
                let _ = reply.send(out);
            }
            ActorMessage::GetProjectFolder { project_id, reply } => {
                let folder = self
                    .projects
                    .iter()
                    .find(|p| p.id == project_id)
                    .filter(|p| !p.path.is_empty())
                    .map(|p| PathBuf::from(&p.path));
                let _ = reply.send(folder);
            }
            ActorMessage::GetThreadFolder { thread_id, reply } => {
                let folder = self.threads.iter().find(|t| t.id == thread_id).and_then(|t| {
                    t.working_directory
                        .as_deref()
                        .filter(|s| !s.is_empty())
                        .map(PathBuf::from)
                        .or_else(|| {
                            self.projects
                                .iter()
                                .find(|p| p.id == t.project_id)
                                .filter(|p| !p.path.is_empty())
                                .map(|p| PathBuf::from(&p.path))
                        })
                });
                let _ = reply.send(folder);
            }
            ActorMessage::GetProjectSetupContext { reply } => {
                let paths = self.projects.iter().map(|p| p.path.clone()).collect();
                let _ = reply.send((
                    self.configuration.projects_directory.clone(),
                    paths,
                    self.data_directory.clone(),
                ));
            }
            ActorMessage::AddProjectForSetup { title, path, reply } => {
                let res = self.add_project_for_setup(&title, &path);
                let _ = reply.send(res);
            }
            ActorMessage::SetThreadDelegatedBy {
                thread_id,
                delegating_thread_id,
                reply,
            } => {
                if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                    thread.delegated_by = Some(delegating_thread_id);
                    thread.updated_at = now_iso();
                    self.save_workspace();
                    self.shell_dirty = true;
                    self.flush_dirty();
                    let _ = reply.send(Ok(()));
                } else {
                    let _ = reply.send(Err(CoordinatorError::invalid("Unknown thread.")));
                }
            }
            ActorMessage::MoveSnapshot { reply } => {
                let _ = reply.send(MoveSnapshot {
                    projects: self.projects.clone(),
                    models: self.models.clone(),
                    threads: self.threads.clone(),
                });
            }
            ActorMessage::RunMoveCommand {
                command,
                guard,
                reply,
            } => {
                self.enqueue_or_dispatch(PendingCommand {
                    client: ClientContext {
                        client_id: String::new(),
                        user: String::new(),
                        may_answer: true,
                    },
                    command,
                    decision_id: None,
                    match_head_commit: None,
                    selected_thread_id: None,
                    move_guard: Some(guard),
                    reply,
                });
            }
            ActorMessage::SetContinuedFrom {
                thread_id,
                from,
                reply,
            } => {
                let res = self.set_continued_from_inner(&thread_id, from);
                let _ = reply.send(res);
            }
            ActorMessage::AddContinuedIn {
                thread_id,
                link,
                reply,
            } => {
                let res = self.add_continued_in_inner(&thread_id, link);
                let _ = reply.send(res);
            }
            ActorMessage::ThreadHandover { thread_id, reply } => {
                let handover = self.build_thread_handover_inner(&thread_id);
                let _ = reply.send(handover);
            }
            ActorMessage::MoveHoldReason { thread_id, reply } => {
                let held = self.pending_thread_work(&thread_id)
                    || self
                        .followups
                        .items()
                        .iter()
                        .any(|item| item.thread_id == thread_id);
                let _ = reply.send(held);
            }
            ActorMessage::FenceForMove {
                thread_id,
                words,
                reply,
            } => {
                let prev = self.move_fences.insert(thread_id.clone(), words);
                let res = self.save_agents_file();
                if res.is_err() {
                    match prev {
                        Some(old) => {
                            self.move_fences.insert(thread_id, old);
                        }
                        None => {
                            self.move_fences.remove(&thread_id);
                        }
                    }
                }
                let _ = reply.send(res);
            }
            ActorMessage::LiftMoveFence { thread_id, reply } => {
                let prev = self.move_fences.remove(&thread_id);
                if prev.is_none() {
                    let _ = reply.send(Ok(()));
                } else {
                    let res = self.save_agents_file();
                    if res.is_err() {
                        if let Some(old) = prev {
                            self.move_fences.insert(thread_id, old);
                        }
                    } else {
                        self.pump_followups();
                    }
                    let _ = reply.send(res);
                }
            }
            ActorMessage::MoveFenceOf { thread_id, reply } => {
                let _ = reply.send(self.move_fences.get(&thread_id).cloned());
            }
            ActorMessage::FencedForMove { reply } => {
                let _ = reply.send(self.move_fences.keys().cloned().collect());
            }
            ActorMessage::HoldThreadForMove {
                thread_id,
                machine,
                moving_to,
                delegated_open,
                full,
                reply,
            } => {
                let outcome = self.hold_thread_for_move_inner(
                    &thread_id,
                    &machine,
                    moving_to.as_deref(),
                    delegated_open,
                    full,
                );
                let _ = reply.send(outcome);
            }
            ActorMessage::RunCommand {
                client,
                command,
                decision_id,
                match_head_commit,
                selected_thread_id,
                reply,
            } => {
                self.enqueue_or_dispatch(PendingCommand {
                    client,
                    command,
                    decision_id,
                    match_head_commit,
                    selected_thread_id,
                    move_guard: None,
                    reply,
                });
            }
            ActorMessage::GetThreadProject { thread_id, reply } => {
                let project_id = self
                    .threads
                    .iter()
                    .find(|t| t.id == thread_id)
                    .map(|t| t.project_id.clone());
                let _ = reply.send(project_id);
            }
            ActorMessage::GetDraftRequestId { thread_id, reply } => {
                let req_id = self.draft_request_id_for(&thread_id);
                let _ = reply.send(req_id);
            }
            ActorMessage::SkillsRefreshed { thread_id, revision, catalog, client, reply } => {
                if self.skill_read_revisions.get(&thread_id).copied() == Some(revision) {
                    self.skill_catalogs.retain(|item| {
                        item.get("threadId").and_then(Value::as_str) != Some(thread_id.as_str())
                    });
                    self.skill_catalogs.push(catalog);
                    self.shell_dirty = true;
                }
                let _ = reply.send(Ok(self.build_shell(client.may_answer)));
                self.flush_dirty();
            }
            ActorMessage::TitleRegenerated { thread_id, title, client, reply } => {
                if let Some(new_title) = title {
                    if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                        let archived = has_time(thread.extra.get("archivedAt").and_then(Value::as_str));
                        if thread.title_source.as_deref() != Some("user")
                            && !archived
                            && thread.title != new_title
                        {
                            thread.title = new_title;
                            thread.title_source = Some("generated".into());
                            self.save_workspace();
                            self.shell_dirty = true;
                        }
                    }
                }
                let _ = reply.send(Ok(self.build_shell(client.may_answer)));
                self.flush_dirty();
            }
            ActorMessage::PreparePullRequestRead { thread_id, reference, reply } => {
                let res = self.prepare_pull_request_read(&thread_id, reference);
                let _ = reply.send(res);
            }
            ActorMessage::PreparePullRequestList { thread_id, reply } => {
                let res = self.prepare_pull_request_list(&thread_id);
                let _ = reply.send(res);
            }
            ActorMessage::SyncPullRequestLink { thread_id, view, reply } => {
                if self.observe_pull_request(&view) {
                    self.save_workspace();
                    self.shell_dirty = true;
                }
                let key = crate::pull_requests::pull_request_key(&view.url);
                let answer = self.threads.iter().find(|t| t.id == thread_id).map_or((None, false), |thread| {
                    let linked = key.as_deref().and_then(|k| {
                        thread
                            .extra
                            .get("pullRequests")
                            .and_then(Value::as_array)
                            .and_then(|arr| {
                                arr.iter().find(|item| {
                                    item.get("url")
                                        .and_then(Value::as_str)
                                        .and_then(crate::pull_requests::pull_request_key)
                                        .as_deref()
                                        == Some(k)
                                })
                            })
                            .map(|item| item.get("source").and_then(Value::as_str).unwrap_or("linked").to_string())
                    });
                    let branch = key.is_some()
                        && branch_pull_request_url(thread)
                            .as_deref()
                            .and_then(crate::pull_requests::pull_request_key)
                            == key;
                    (linked, branch)
                });
                let _ = reply.send(answer);
            }
            ActorMessage::CheckRequestAnswer { client, target, reply } => self.start_request_answer_check(client, target, reply),
            ActorMessage::RequestAnswerRead { client, target, revision, read, reply } => {
                let _ = reply.send(self.finish_request_answer_check(&client, &target, revision, read));
            }
            ActorMessage::AcceptedAnswers { client_id, watched, reply } => {
                let accepted = watched
                    .into_iter()
                    .filter(|(command_id, target)| self.answered_requests.accepted(target, &answer_decision_id(&client_id, command_id)))
                    .map(|(command_id, _)| command_id)
                    .collect();
                let _ = reply.send(accepted);
            }
            ActorMessage::RequestWaiting { thread_id, request_id, reply } => {
                let waiting = self.threads.iter().find(|thread| thread.id == thread_id).is_some_and(|thread| {
                    thread.requests.iter().any(|request| request.get("id").and_then(Value::as_str) == Some(request_id.as_str()))
                });
                let _ = reply.send(waiting);
            }
            ActorMessage::FollowupSent { item_id, draft_id, outcome } => self.followup_sent(&item_id, &draft_id, outcome),
            ActorMessage::GitActionProgress { thread_id, progress } => {
                if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                    // Never overwrite a completed/failed record for the same actionId with a late in-flight event.
                    let already_finished = thread.extra.get("gitAction").and_then(Value::as_object).is_some_and(|cur| {
                        cur.get("actionId").and_then(Value::as_str) == Some(progress.action_id.as_str())
                            && cur.get("status").and_then(Value::as_str) != Some("running")
                    });
                    if !already_finished {
                        if let Ok(value) = serde_json::to_value(&progress) {
                            thread.extra.insert("gitAction".into(), value);
                        }
                        // Coalesced by the 50 ms publish ticker (matching Node's `publishSoon()`).
                        self.shell_dirty = true;
                    }
                }
            }
            ActorMessage::AsyncCommandDone {
                lane,
                client,
                outcome,
                reply,
            } => {
                let quiet = matches!(*outcome, AsyncCommandOutcome::StartThreadSession);
                let res = self.commit_async_command(&client, *outcome);
                self.release_lane(&lane);
                if !quiet {
                    self.shell_dirty = true;
                }
                let _ = reply.send(res);
                if !quiet {
                    self.flush_dirty();
                }
                self.drain_lane(lane);
                self.pump_followups();
            }
            ActorMessage::HoldCheckout { thread_id, folder, key, sharing, reply } => {
                let held = self.hold_checkout_now(&thread_id, folder, key, sharing);
                let _ = reply.send(held);
            }
            ActorMessage::HoldTargetCheckout { hold_key, folder, key, threads, reply } => {
                let held = self.hold_target_checkout_now(&hold_key, folder, key, threads);
                let _ = reply.send(held);
            }
            ActorMessage::ReleaseCheckoutHold { hold_key } => {
                self.checkout_holds.remove(&hold_key);
            }
            ActorMessage::HoldCheckoutRead { thread_id, key, reply } => {
                let held = self.hold_checkout_read_now(&thread_id, key);
                let _ = reply.send(held);
            }
            ActorMessage::HoldCheckoutRemoval { thread_id, key, reply } => {
                let held = self.hold_checkout_removal_now(&thread_id, key);
                let _ = reply.send(held);
            }
            ActorMessage::HoldFolder { thread_id, folder, recheck, reply } => {
                self.held_worktree_folders.hold(&folder);
                let waiter = FolderWaiter { thread_id, recheck, reply };
                if self.git_probes_running.get(&folder).is_some_and(|running| *running > 0) {
                    self.folder_idle_waiters.entry(folder).or_default().push(waiter);
                } else {
                    self.answer_folder_hold(&folder, waiter);
                }
            }
            ActorMessage::Shutdown { .. } => unreachable!(),
        }
    }

    fn resolve_thread_workspace(&self, thread_id: &str) -> Option<ThreadWorkspace> {
        let thread = self.threads.iter().find(|t| t.id == thread_id)?;
        let working_dir = thread
            .worktree
            .as_ref()
            .and_then(|w| w.path.as_deref())
            .or(thread.working_directory.as_deref())
            .or_else(|| {
                self.projects
                    .iter()
                    .find(|p| p.id == thread.project_id)
                    .map(|p| p.path.as_str())
            })?;
        Some(ThreadWorkspace::build(&thread.id, &thread.project_id, working_dir))
    }

    fn enqueue_or_dispatch(&mut self, pending: PendingCommand) {
        // Node answers these before any lane (`control.ts`): each is Sotto's own record of what the user has seen or put
        // aside, so none waits behind a thread's send or another client's action.
        // The follow-up queue is Sotto's own record too, so changing it waits on no send (`followupCommand`); the queue
        // sends on its own once the thread is ready. Steering one into a running turn waits on the thread's lane.
        let unlaned = pending.command.get("type").and_then(Value::as_str);
        if matches!(
            unlaned,
            Some("snooze-thread" | "dismiss-failures" | "observe-threads" | "queue-followup" | "edit-followup" | "remove-followup"
                | "reorder-followups" | "resume-followups" | "save-thread-draft"
                | "babysit-pull-request" | "stop-babysitting" | "cancel-restart"
                | "stop-detached-run" | "refresh-thread-skills" | "regenerate-thread-title"
                | "check-client-updates" | "dismiss-client-updates" | "queue-client-updates" | "cancel-client-updates")
        ) {
            let PendingCommand { client, command, reply, .. } = pending;
            let outcome = match validate_remote_command(&command, client.may_answer) {
                Ok("snooze-thread") => self.cmd_snooze_thread(&command),
                Ok("dismiss-failures") => self.cmd_dismiss_failures(&command),
                Ok("observe-threads") => self.cmd_observe_threads(&client, &command),
                Ok("queue-followup") => {
                    if let Some(tid) = command.get("threadId").and_then(Value::as_str) {
                        if let Some(words) = self.move_fences.get(tid).cloned() {
                            self.command_refused(words);
                            self.answer_with_shell(&client, Ok(None), reply);
                            return;
                        }
                    }
                    self.cmd_queue_followup(&client, &command).map(|()| None)
                }
                Ok("save-thread-draft") => {
                    // A socket client's save hears its own outcome alone, null when it went (`saveThreadDraft`).
                    let outcome = self.cmd_save_thread_draft(&command);
                    return self.answer_privately(&client, outcome, reply);
                }
                Ok("babysit-pull-request" | "stop-babysitting") => {
                    let res = self.cmd_babysit_command(&command);
                    return self.answer_with_shell(&client, res.map(|()| None), reply);
                }
                Ok("cancel-restart") => {
                    let res = self.cmd_cancel_restart(&command);
                    return self.answer_with_shell(&client, res.map(|()| None), reply);
                }
                Ok("stop-detached-run") => {
                    let res = self.cmd_stop_detached_run(&command);
                    return self.answer_with_shell(&client, res.map(|()| None), reply);
                }
                Ok("refresh-thread-skills") => {
                    self.cmd_refresh_thread_skills(client, &command, reply);
                    return;
                }
                Ok("regenerate-thread-title") => {
                    self.cmd_regenerate_thread_title(client, &command, reply);
                    return;
                }
                Ok("check-client-updates") => {
                    self.cmd_check_client_updates(client, &command, reply);
                    return;
                }
                Ok("dismiss-client-updates") => {
                    self.cmd_dismiss_client_updates(client, &command, reply);
                    return;
                }
                Ok("queue-client-updates") => {
                    self.cmd_queue_client_updates(client, &command, reply);
                    return;
                }
                Ok("cancel-client-updates") => {
                    self.cmd_cancel_client_updates(client, &command, reply);
                    return;
                }
                Ok(kind) => self.cmd_change_followups(kind, &command).map(|()| None),
                Err(refusal) => Err(CoordinatorError {
                    code: refusal.code,
                    message: refusal.message.unwrap_or_else(|| refusal.code.default_message().to_string()),
                }),
            };
            self.answer_with_shell(&client, outcome, reply);
            self.pump_followups();
            return;
        }
        // Node checks what keeps a thread back before it waits on the thread's lane, and answers a preview at once when
        // something does (`clearCommand`); only one that could go is checked again in its lane.
        if unlaned == Some("preview-delete-thread") {
            let checked = validate_remote_command(&pending.command, pending.client.may_answer)
                .map_err(|refusal| CoordinatorError {
                    code: refusal.code,
                    message: refusal.message.unwrap_or_else(|| refusal.code.default_message().to_string()),
                })
                .and_then(|_| required_id(&pending.command, "threadId", THREAD_ID_MAX).map(ToString::to_string));
            match checked {
                Err(err) => {
                    let _ = pending.reply.send(Err(err));
                    return;
                }
                Ok(thread_id) => {
                    if let Some(kept) = self.clear_hold(&thread_id) {
                        let PendingCommand { client, reply, .. } = pending;
                        return self.answer_delete_preview(&client, &thread_id, Some(kept), reply);
                    }
                }
            }
        }
        // `compose`, `send`, `cancel-draft`, `create-owlet`, `continue-agent`, and `fork-thread`
        // serialize on the global lane (matching Node's `THREAD_SCOPED_COMMAND_TYPES` in
        // `src/shared/threadLanes.ts`) so Stop and approvals on a running source thread are never
        // blocked behind a start or fork.
        let lane = if matches!(
            unlaned,
            Some("compose" | "send" | "cancel-draft" | "create-owlet" | "continue-agent" | "fork-thread")
        ) {
            None
        } else {
            pending
                .command
                .get("threadId")
                .and_then(Value::as_str)
                .map(ToString::to_string)
        };
        if let Some(ref tid) = lane {
            if self.busy_thread_ids.contains(tid) {
                self.thread_queues
                    .entry(tid.clone())
                    .or_default()
                    .push_back(pending);
                return;
            }
        } else if self.global_lane_busy {
            self.global_queue.push_back(pending);
            return;
        }
        self.dispatch_command(lane, pending);
    }

    fn drain_lane(&mut self, lane: Option<String>) {
        if let Some(tid) = lane {
            // The last of the thread's running commands to end drains it.
            if self.busy_thread_ids.contains(&tid) {
                return;
            }
            if let Some(queue) = self.thread_queues.get_mut(&tid) {
                if let Some(next) = queue.pop_front() {
                    if queue.is_empty() {
                        self.thread_queues.remove(&tid);
                    }
                    self.dispatch_command(Some(tid), next);
                }
            }
        } else if let Some(next) = self.global_queue.pop_front() {
            self.dispatch_command(None, next);
        }
    }

    fn dispatch_command(&mut self, lane: Option<String>, pending: PendingCommand) {
        let PendingCommand {
            client,
            command,
            decision_id,
            match_head_commit,
            selected_thread_id,
            move_guard,
            reply,
        } = pending;

        let from_move = move_guard.is_some();
        if let Some(guard) = move_guard {
            if let Err(words) = guard() {
                let _ = reply.send(Err(CoordinatorError::invalid(words)));
                self.drain_lane(lane);
                return;
            }
        }

        let cmd_type = if from_move {
            match command.get("type").and_then(Value::as_str) {
                Some(t @ ("create-thread" | "manual-send" | "interrupt" | "settle-thread")) => t,
                _ => {
                    let _ = reply.send(Err(CoordinatorError::invalid(
                        HostErrorCode::InvalidRequest.default_message(),
                    )));
                    self.drain_lane(lane);
                    return;
                }
            }
        } else {
            match validate_remote_command(&command, client.may_answer) {
                Ok(t) => t,
                Err(refusal) => {
                    let _ = reply.send(Err(CoordinatorError {
                        code: refusal.code,
                        message: refusal
                            .message
                            .unwrap_or_else(|| refusal.code.default_message().to_string()),
                    }));
                    self.drain_lane(lane);
                    return;
                }
            }
        };

        // Mark lane busy before async or sync dispatch.
        if let Some(ref tid) = lane {
            self.busy_thread_ids.hold(tid);
        } else {
            self.global_lane_busy = true;
        }

        // Refuse any command that would start or steer a turn on a thread fenced for a move (#1178).
        if is_move_fenced_command(cmd_type) && !self.move_fences.is_empty() {
            let target_tid = self.fenced_command_thread_id(
                cmd_type,
                &command,
                &client,
                selected_thread_id.as_deref(),
            );
            if let Some(words) = target_tid
                .as_deref()
                .and_then(|tid| self.move_fences.get(tid))
                .cloned()
            {
                if cmd_type == "send" && !client.client_id.is_empty() {
                    self.release_lane(&lane);
                    self.answer_privately(&client, Ok(Some(words)), reply);
                    self.drain_lane(lane);
                } else {
                    self.refuse_sync_command(lane, &client, words, reply);
                }
                return;
            }
        }

        match cmd_type {
            // Fast, purely local commands execute synchronously and release the lane immediately.
            "refresh" => {
                let res = self.cmd_refresh(&command);
                self.finish_sync_command(lane, &client, res, reply);
            }
            "create-project" => {
                let res = self.cmd_create_project(&command);
                self.finish_sync_command(lane, &client, res, reply);
            }
            "select-project" => {
                self.active_project_id = command
                    .get("projectId")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                self.finish_sync_command(lane, &client, Ok(()), reply);
            }
            "create-thread" => {
                // A command in a lane starts with no error of its own, as Node's command path clears it.
                self.error = None;
                let res = self.cmd_create_thread(&command, from_move, from_move);
                self.finish_sync_command(lane, &client, res, reply);
            }
            "select-thread" => {
                self.active_thread_id = command
                    .get("threadId")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                self.selection_revision = self.selection_revision.wrapping_add(1);
                self.finish_sync_command(lane, &client, Ok(()), reply);
            }
            "rename-thread" => {
                let res = self.cmd_rename_thread(&command);
                self.finish_sync_command(lane, &client, res, reply);
            }
            "load-earlier-messages" => {
                let res = self.cmd_load_earlier_messages(&command);
                self.finish_sync_command(lane, &client, res, reply);
            }
            "settle-thread" | "restore-thread" | "settle-project" | "restore-project" => {
                let target = if cmd_type.ends_with("-project") { SettledTarget::Project } else { SettledTarget::Thread };
                let res = self.cmd_set_workspace_settled(&command, target, cmd_type.starts_with("settle-"));
                self.finish_sync_command(lane, &client, res, reply);
            }
            // Deleting a settled thread (ADR-0140) is checked again in the thread's own lane, as Node's workspace checks
            // it, and goes there: nothing of it waits on a provider.
            "preview-delete-thread" => self.cmd_preview_delete_thread(lane, client, &command, reply),
            "delete-thread" => self.cmd_delete_thread(lane, client, &command, reply),
            // Removing a thread's own worktree folder (ADR-0041) waits on Git and the disk in the thread's lane, off the
            // coordinator's own thread.
            "preview-reclaim-thread-worktree" => self.cmd_preview_reclaim(lane, client, &command, reply),
            "reclaim-thread-worktree" => self.cmd_reclaim_thread_worktree(lane, client, &command, reply),
            // Reading a thread's working copy again, putting its folder back and switching its checkout's branch wait on
            // Git and the disk in the thread's lane too.
            "retry-thread-worktree" | "refresh-thread-worktree" => self.cmd_update_thread_worktree(lane, client, &command, reply),
            "restore-thread-branch" => self.cmd_restore_thread_branch(lane, client, &command, reply),
            // Pull, Switch branch and Initialize Git wait on Git in the thread's lane, with its checkout held.
            "git-pull" | "git-switch-branch" | "git-init" | "git-publish" => self.cmd_local_git(lane, client, &command, reply),
            // Bringing a thread's commits back to its parent's branch (#1030).
            "bring-changes-back" => self.cmd_bring_changes_back(lane, client, &command, reply),
            // Stacked commit / push / pull request runs in the thread's lane with its checkout held.
            "git-action" => self.cmd_git_action(lane, client, &command, reply),
            // GitHub pull request link, unlink, action, and checkout (ADR-0027, #1691).
            "git-link-pull-request" => self.cmd_git_link_pull_request(lane, client, &command, reply),
            "git-unlink-pull-request" => self.cmd_git_unlink_pull_request(lane, client, &command, reply),
            "git-pull-request-action" => self.cmd_git_pull_request_action(lane, client, &command, match_head_commit, reply),
            "git-checkout-pull-request" => self.cmd_git_checkout_pull_request(lane, client, &command, reply),
            // Choosing a thread's working copy before its first send reads its folder with Git in the thread's lane.
            "configure-thread-working-copy" => self.cmd_configure_thread_working_copy(lane, client, &command, reply),

            // Slow provider / git-worktree commands run outside the owner loop while holding only their lane.
            "configure" => self.spawn_cmd_configure(lane, client, &command, reply),
            "connect" => self.spawn_cmd_connect(lane, client, &command, reply),
            "disconnect" => self.spawn_cmd_disconnect(lane, client, &command, reply),
            "configure-thread" => {
                if let Err(err) = configure_shape(&command) {
                    return self.finish_sync_command(lane, &client, Err(err), reply);
                }
                self.error = None;
                match self.configure_refusal(&client, &command) {
                    Ok(()) => self.spawn_cmd_configure_thread(lane, client, &command, reply),
                    Err(words) => self.refuse_sync_command(lane, &client, words, reply),
                }
            }
            "manual-send" => self.route_prompt(lane, client, PromptKind::Send, &command, reply),
            "steer" => self.route_prompt(lane, client, PromptKind::Steer, &command, reply),
            "steer-followup" => self.cmd_steer_followup(lane, client, &command, reply),
            "compose" => self.cmd_compose(lane, client, &command, selected_thread_id, reply),
            "cancel-draft" => self.cmd_cancel_draft(lane, client, &command, selected_thread_id, reply),
            "send" => self.cmd_send(lane, client, &command, decision_id, selected_thread_id, reply),
            "start-thread-session" => self.cmd_start_thread_session(lane, client, &command, reply),
            "create-owlet" => self.cmd_create_owlet(lane, client, &command, reply),
            "set-owlet" => self.cmd_set_owlet(lane, client, &command, reply),
            "continue-agent" => self.cmd_continue_agent(lane, client, &command, reply),
            "fork-thread" => self.cmd_fork_thread(lane, client, &command, reply),
            // A recovered draft is what a provider upgrade left unbound (`providerUpgrade`); this host makes none, so
            // there is never one to use, as Node answers with none.
            "recover-draft" => {
                if let Err(err) = required_id(&command, "threadId", THREAD_ID_MAX) {
                    return self.finish_sync_command(lane, &client, Err(err), reply);
                }
                self.error = None;
                let words = if self.host_connected() { "There is no unbound recovered draft to use.".to_string() } else { format!("{NO_PROVIDER_ON_HOST}{DRAFT_KEPT}") };
                self.refuse_sync_command(lane, &client, words, reply);
            }
            "answer" => self.spawn_cmd_answer(lane, client, &command, decision_id, None, None, reply),
            "interrupt" => self.cmd_interrupt(lane, client, &command, reply),
            "compact-thread" => {
                self.error = None;
                match self.compact_refusal(command.get("threadId").and_then(Value::as_str).unwrap_or_default()) {
                    Ok(()) => self.spawn_cmd_compact(lane, client, &command, reply),
                    Err(words) => self.refuse_sync_command(lane, &client, words, reply),
                }
            }
            _ => {
                self.finish_sync_command(
                    lane,
                    &client,
                    Err(CoordinatorError::invalid(
                        HostErrorCode::InvalidRequest.default_message(),
                    )),
                    reply,
                );
            }
        }
    }

    fn finish_sync_command(
        &mut self,
        lane: Option<String>,
        client: &ClientContext,
        outcome: Result<(), CoordinatorError>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        self.finish_sync_with_refusal(lane, client, outcome.map(|()| None), reply);
    }

    /// Ends a Git command turned down in the host's state, as Node's `gitCommand` turns one down (`setCommandError`): its
    /// words are the host's error, and the notice stays as it was, since Node's Git commands bypass the command path that
    /// says a refusal. A refusal because something holds the checkout names the thread holding it, where one does, on this
    /// reply alone (`checkoutHold`).
    fn refuse_git_command(&mut self, lane: Option<String>, client: &ClientContext, refused: ChangeRefused, reply: oneshot::Sender<Result<Value, CoordinatorError>>) {
        let hold = refused.checkout_hold();
        self.error = Some(refused.words);
        self.release_lane(&lane);
        if self.track_marks() {
            self.save_workspace();
        }
        self.shell_dirty = true;
        let shell = match hold {
            Some(hold) => self.shell_with_checkout_hold(client, hold),
            None => self.build_shell(client.may_answer),
        };
        let _ = reply.send(Ok(shell));
        self.flush_dirty();
        self.drain_lane(lane);
    }

    /// The host's state with what holds the checkout that refused a Git command, on this reply alone (`checkoutHold`).
    fn shell_with_checkout_hold(&self, client: &ClientContext, hold: Value) -> Value {
        let mut shell = self.build_shell(client.may_answer);
        if let Some(obj) = shell.as_object_mut() {
            obj.insert("checkoutHold".into(), hold);
        }
        shell
    }

    /// Ends a command turned down in the host's state, as Node's command path turns one down.
    fn refuse_sync_command(&mut self, lane: Option<String>, client: &ClientContext, words: String, reply: oneshot::Sender<Result<Value, CoordinatorError>>) {
        self.command_refused(words);
        self.finish_sync_command(lane, client, Ok(()), reply);
    }

    /// Ends a command whose answer may turn it down in the state it sends back, as Node answers some commands:
    /// `Ok(Some(words))` is a refusal, its words that answer's `error` alone, and the host's own error stays as it was;
    /// `Ok(None)` is done.
    fn finish_sync_with_refusal(
        &mut self,
        lane: Option<String>,
        client: &ClientContext,
        outcome: Result<Option<String>, CoordinatorError>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        self.release_lane(&lane);
        self.answer_with_shell(client, outcome, reply);
        self.drain_lane(lane);
    }

    /// Answers a command with the host's state and this command's own outcome as its `error`, null when it went, as
    /// Node answers a socket client's draft save, and tells every client.
    fn answer_privately(
        &mut self,
        client: &ClientContext,
        outcome: Result<Option<String>, CoordinatorError>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        self.shell_dirty = true;
        let res = outcome.map(|refusal| {
            let mut shell = self.build_shell(client.may_answer);
            if let Some(obj) = shell.as_object_mut() {
                obj.insert("error".into(), refusal.map_or(Value::Null, Value::String));
            }
            shell
        });
        let _ = reply.send(res);
        self.flush_dirty();
    }

    /// Answers a command with the host's state as the command left it, and tells every client. A thread the command
    /// left needing the user has its snooze ended first, as Node's `acceptSnapshot` does before it answers.
    fn answer_with_shell(
        &mut self,
        client: &ClientContext,
        outcome: Result<Option<String>, CoordinatorError>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        if self.track_marks() {
            self.save_workspace();
        }
        self.shell_dirty = true;
        let res = outcome.map(|refusal| {
            let mut shell = self.build_shell(client.may_answer);
            if let (Some(words), Some(obj)) = (refusal, shell.as_object_mut()) {
                obj.insert("error".into(), Value::String(words));
            }
            shell
        });
        let _ = reply.send(res);
        self.flush_dirty();
    }

    fn spawn_cmd_connect(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let explicit_provider = command.get("provider").and_then(Value::as_str).map(ToString::to_string);
        let suppress_notice = command.get("notice") == Some(&Value::Bool(false));
        let available = self.available_providers();
        let (explicit, targets) = match explicit_provider {
            Some(provider_id) => {
                let Some(adapter) = self.providers.get(&provider_id).cloned() else {
                    self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid("Unknown provider.")), reply);
                    return;
                };
                self.configuration
                    .mark_providers_turned_off(&[], &[provider_id.as_str()], &available);
                self.save_workspace();
                (true, vec![(provider_id, adapter)])
            }
            None => {
                // Plain `{ type: 'connect' }` without a provider never mutates `disconnectedProviders`
                // (ADR-0036, `src/main/agents/control.ts`): connect only available providers not turned off.
                let off: HashSet<&str> = self
                    .configuration
                    .disconnected_providers
                    .as_deref()
                    .unwrap_or(&[])
                    .iter()
                    .map(String::as_str)
                    .collect();
                let list = available
                    .iter()
                    .filter(|id| !off.contains(id.as_str()))
                    .filter_map(|id| self.providers.get(id).cloned().map(|a| (id.clone(), a)))
                    .collect();
                (false, list)
            }
        };
        let events_tx = self.provider_events_tx.clone();
        let self_tx = self.self_tx.clone();
        tokio::spawn(async move {
            let mut join_set = tokio::task::JoinSet::new();
            for (provider_id, adapter) in targets {
                let tx = events_tx.clone();
                join_set.spawn(async move {
                    let result = adapter.connect(tx).await;
                    (provider_id, result)
                });
            }
            let mut outcomes = Vec::new();
            while let Some(joined) = join_set.join_next().await {
                if let Ok(item) = joined {
                    outcomes.push(item);
                }
            }
            let _ = self_tx.send(ActorMessage::AsyncCommandDone {
                lane,
                client,
                outcome: Box::new(AsyncCommandOutcome::Connect {
                    explicit,
                    outcomes,
                    suppress_notice,
                }),
                reply,
            });
        });
    }

    fn spawn_cmd_disconnect(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let explicit_provider = command.get("provider").and_then(Value::as_str).map(ToString::to_string);
        let available = self.available_providers();
        let targets: Vec<(String, Arc<dyn ProviderAdapter>)> = match &explicit_provider {
            Some(provider_id) => match self.providers.get(provider_id).cloned() {
                Some(adapter) => {
                    self.configuration
                        .mark_providers_turned_off(&[provider_id.as_str()], &[], &available);
                    vec![(provider_id.clone(), adapter)]
                }
                None => {
                    if ALL_PROVIDER_IDS.contains(&provider_id.as_str()) {
                        self.configuration
                            .mark_providers_turned_off(&[provider_id.as_str()], &[], &available);
                        self.notice = format!("{} disconnected.", provider_label(provider_id));
                        self.save_workspace();
                    }
                    self.finish_sync_command(lane, &client, Ok(()), reply);
                    return;
                }
            },
            None => {
                // Mirror `src/main/agents/control.ts:4801-4806` (concurrentProviders headless host):
                // clear `enabledProviders`, keep `enabled` unchanged, record every Node provider ID
                // (`ALL_PROVIDER_IDS`, including `deepseek`, `hermes`, `pi`) plus any unknown future
                // off IDs so switching back to Node never reconnects them, and disconnect all active
                // adapters concurrently.
                let existing: Vec<String> = self
                    .configuration
                    .disconnected_providers
                    .clone()
                    .unwrap_or_default();
                let mut all_off: HashSet<&str> = ALL_PROVIDER_IDS.iter().copied().collect();
                for id in &existing {
                    all_off.insert(id.as_str());
                }
                self.configuration
                    .set_disconnected_providers(&all_off, &available);
                self.configuration.enabled_providers.clear();
                available
                    .iter()
                    .filter_map(|id| self.providers.get(id).cloned().map(|a| (id.clone(), a)))
                    .collect()
            }
        };
        self.save_workspace();
        let self_tx = self.self_tx.clone();
        tokio::spawn(async move {
            let mut join_set = tokio::task::JoinSet::new();
            for (provider_id, adapter) in targets {
                join_set.spawn(async move {
                    let _ = adapter.disconnect().await;
                    provider_id
                });
            }
            let mut provider_ids = Vec::new();
            while let Some(joined) = join_set.join_next().await {
                if let Ok(provider_id) = joined {
                    provider_ids.push(provider_id);
                }
            }
            let _ = self_tx.send(ActorMessage::AsyncCommandDone {
                lane,
                client,
                outcome: Box::new(AsyncCommandOutcome::Disconnect {
                    explicit_provider,
                    provider_ids,
                }),
                reply,
            });
        });
    }

    fn spawn_cmd_configure_thread(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let Some(tid) = command.get("threadId").and_then(Value::as_str).map(ToString::to_string) else {
            self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid("threadId is required.")), reply);
            return;
        };
        let Some(thread) = self.threads.iter().find(|t| t.id == tid).cloned() else {
            self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid("Unknown thread.")), reply);
            return;
        };
        let model_id = command.get("modelId").and_then(Value::as_str).map(ToString::to_string);
        let reasoning_effort = command.get("reasoningEffort").and_then(Value::as_str).map(ToString::to_string);
        let runtime_mode = command.get("runtimeMode").and_then(Value::as_str).map(ToString::to_string);
        let provider_mode = command.get("providerMode").and_then(Value::as_str).map(ToString::to_string);
        let adapter = self.providers.get(&thread.provider_id).cloned();
        let self_tx = self.self_tx.clone();
        if changes_permission(command) {
            self.permission_changes.hold(&tid);
        }

        tokio::spawn(async move {
            let result = match adapter {
                Some(a) if !a.is_held() => {
                    a.configure_thread(
                        tid.clone(),
                        model_id.clone(),
                        runtime_mode.clone(),
                        provider_mode.clone(),
                        reasoning_effort.clone(),
                    )
                    .await
                }
                _ => Ok(()),
            };
            let _ = self_tx.send(ActorMessage::AsyncCommandDone {
                lane,
                client,
                outcome: Box::new(AsyncCommandOutcome::ConfigureThread {
                    thread_id: tid,
                    model_id,
                    reasoning_effort,
                    runtime_mode,
                    provider_mode,
                    result,
                }),
                reply,
            });
        });
    }

    fn spawn_cmd_manual_send(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        explicit_message_id: Option<String>,
        is_wake_up: bool,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let Some(tid) = command.get("threadId").and_then(Value::as_str).map(ToString::to_string) else {
            self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid("threadId is required.")), reply);
            return;
        };
        let text = command
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let draft_id = command
            .get("draftId")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let command_id = Uuid::new_v4().to_string();

        let Some(thread) = self.threads.iter().find(|t| t.id == tid).cloned() else {
            self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid("Unknown thread.")), reply);
            return;
        };
        if self.in_flight_sends.contains_key(&tid) {
            return self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid(EARLIER_ACTION_UNKNOWN)), reply);
        }
        let project_path = self
            .projects
            .iter()
            .find(|p| p.id == thread.project_id)
            .map(|p| p.path.clone())
            .unwrap_or_else(|| self.data_directory.to_string_lossy().into_owned());

        let mut attachments = Vec::new();
        if let Some(arr) = command.get("attachments").and_then(Value::as_array) {
            for item in arr {
                if let Some(id) = item.get("id").and_then(Value::as_str) {
                    if let Some(entry) = self.staged.get(id) {
                        attachments.push(entry.clone());
                    }
                }
            }
        }

        // Reject image attachments if the thread's model explicitly declares `supportsImages: false`.
        let has_image = attachments.iter().any(|a| a.handle.is_image());
        if has_image {
            let supports_images = if thread.model_id.is_empty() {
                true
            } else {
                self.models
                    .iter()
                    .find(|m| m.id == thread.model_id)
                    .and_then(|m| m.supports_images)
                    .unwrap_or(true)
            };
            if !supports_images {
                let now = now_iso();
                self.deliveries.push(AgentDelivery {
                    command_id,
                    draft_id,
                    thread_id: tid,
                    message_id: None,
                    status: "failed".into(),
                    error: Some("The selected model does not read images. Nothing was sent.".into()),
                    created_at: now.clone(),
                    updated_at: now,
                    local_feedback_ms: Some(0),
                    provider_latency_ms: None,
                });
                self.error = Some("The selected model does not read images. Nothing was sent.".into());
                self.finish_sync_command(lane, &client, Ok(()), reply);
                return;
            }
        }

        let Some(adapter) = self.providers.get(&thread.provider_id).cloned() else {
            self.finish_sync_command(lane, &client, Err(CoordinatorError::unavailable("Provider is not available.")), reply);
            return;
        };

        // A change holding the thread's checkout, such as Restore branch switching it, turns the prompt down before it goes,
        // in Node's words for a prompt or, for a follow-up the queue sent, for that.
        if let Some(holder) = self.send_checkout_holder(&thread) {
            let queued = self.followups.items().iter().any(|i| i.thread_id == tid && i.draft_id == draft_id);
            let words = if queued { holder.queued_refused() } else { holder.draft_refused() };
            let now = now_iso();
            self.deliveries.push(AgentDelivery {
                command_id,
                draft_id,
                thread_id: tid,
                message_id: None,
                status: "failed".into(),
                error: Some(words.clone()),
                created_at: now.clone(),
                updated_at: now,
                local_feedback_ms: Some(0),
                provider_latency_ms: None,
            });
            self.error = Some(words);
            self.finish_sync_command(lane, &client, Ok(()), reply);
            return;
        }

        let needs_worktree = thread
            .worktree
            .as_ref()
            .is_some_and(|w| w.mode == "independent" && (w.status == "pending" || w.path.is_none()));
        let base_branch = thread
            .worktree
            .as_ref()
            .and_then(|w| w.base_branch.clone());
        let existing_worktree = thread.worktree.as_ref().and_then(|w| w.existing_worktree_path.clone());
        let checkout_branch = thread.worktree.as_ref().and_then(|w| {
            w.extra
                .get("checkoutBranch")
                .and_then(Value::as_bool)
                .filter(|&b| b)
                .and_then(|_| w.branch.clone())
        });
        let incoming_ref = thread.worktree.as_ref().and_then(|w| {
            w.extra
                .get("incomingRef")
                .and_then(Value::as_str)
                .map(ToString::to_string)
        });
        // The thread's own working folder first, as Node's `resolveThreadWorkingDirectory` reads it: for an existing
        // worktree it is the project's place in it, which the worktree's root is not when the project is a subfolder of
        // its repository; without one, the worktree with the project's place in it, then the project.
        let existing_cwd = thread
            .working_directory
            .clone()
            .or_else(|| thread.worktree.as_ref().and_then(AgentThreadWorktree::project_folder))
            .unwrap_or_else(|| project_path.clone());
        // A worktree already made, which the send puts back and checks before its prompt goes out.
        let recorded = thread.worktree.clone().filter(|_| !needs_worktree);
        let data_dir = self.data_directory.clone();
        let self_tx = self.self_tx.clone();
        let model_opt = (!thread.model_id.is_empty()).then_some(thread.model_id.clone());

        let attachment_handles: Vec<Value> = attachments
            .iter()
            .filter_map(|entry| serde_json::to_value(&entry.handle).ok())
            .collect();
        let skills_slice = command.get("skills").and_then(Value::as_array).map(Vec::as_slice);
        let files_slice = command.get("files").and_then(Value::as_array).map(Vec::as_slice);
        let content_digest = crate::watcher::followup_digest(&text, &attachment_handles, skills_slice, files_slice);

        let message_id = explicit_message_id.unwrap_or_else(|| Uuid::new_v4().to_string());
        let pending_start_handover = self
            .start_handover_due(&thread, &message_id, is_wake_up)
            .then(|| self.start_handover_context(&tid));
        self.in_flight_sends.insert(
            tid.clone(),
            InFlightSend {
                message_id: message_id.clone(),
                command_id: command_id.clone(),
                text: text.clone(),
                attachments: attachments.clone(),
                created_at: now_iso(),
                flushed: false,
                turn_already_completed: None,
            },
        );

        tokio::spawn(async move {
            let started = Instant::now();
            let mut text = text;
            let mut start_handover_sent = false;
            if let Some(maybe_ctx) = pending_start_handover {
                let built = match maybe_ctx {
                    Some(ctx) => tokio::task::spawn_blocking(move || compute_start_handover_blocking(ctx))
                        .await
                        .ok()
                        .flatten(),
                    None => None,
                };
                match built {
                    Some(built) => {
                        let (prefix, sent_proof) =
                            crate::thread_starts::start_handover_send(&built.text, &message_id);
                        text = format!("{prefix}{text}");
                        let (ack_tx, ack_rx) = oneshot::channel();
                        let _ = self_tx.send(ActorMessage::RecordStartHandover {
                            thread_id: tid.clone(),
                            sent: sent_proof,
                            full_text: text.clone(),
                            reply: ack_tx,
                        });
                        let _ = ack_rx.await;
                        start_handover_sent = true;
                    }
                    None => {
                        let outcome = AsyncCommandOutcome::SendRefused {
                            thread_id: tid,
                            command_id,
                            draft_id,
                            words: crate::thread_starts::START_HANDOVER_UNREADABLE.to_string(),
                            held_folder: None,
                            start_handover_sent: false,
                            drop_start_handover: true,
                        };
                        let _ = self_tx.send(ActorMessage::AsyncCommandDone {
                            lane,
                            client,
                            outcome: Box::new(outcome),
                            reply,
                        });
                        return;
                    }
                }
            }
            let mut allocated_worktree = None;
            let mut allocated_folder = None;
            let mut held_folder = None;
            let cwd = if needs_worktree {
                // An existing worktree the user chose is taken as it is, as Node's `allocate` takes one; otherwise a new
                // one is made.
                // Its folder is the project's place in it, as Node's `workingDirectory` reads it.
                let alloc = tokio::task::spawn_blocking(move || match existing_worktree {
                    Some(existing) => crate::worktree_reclaim::existing_worktree(&project_path, &existing)
                        .and_then(|wt| crate::worktree_reclaim::project_working_directory(&wt).map(|folder| (wt, Some(folder)))),
                    None => match incoming_ref.as_deref() {
                        Some(ref_name) => allocate_moved_worktree(&data_dir, &project_path, ref_name)
                            .and_then(|wt| {
                                crate::worktree_reclaim::project_working_directory(&wt)
                                    .map(|folder| (wt, Some(folder)))
                            }),
                        None => allocate_independent_worktree_with_checkout(
                            &data_dir,
                            &project_path,
                            base_branch.as_deref(),
                            checkout_branch.as_deref(),
                        )
                        .map(|wt| (wt, None)),
                    },
                })
                .await
                .map_err(|_| "Could not create worktree.".to_string())
                .and_then(|r| r);
                match alloc {
                    Ok((wt, folder)) => {
                        let path = folder.clone().or_else(|| wt.path.clone()).unwrap_or_default();
                        allocated_worktree = Some(Box::new(wt));
                        allocated_folder = folder;
                        path
                    }
                    Err(err) => {
                        let _ = self_tx.send(ActorMessage::AsyncCommandDone {
                            lane,
                            client,
                            outcome: Box::new(AsyncCommandOutcome::SendRefused {
                                thread_id: tid,
                                command_id,
                                draft_id,
                                words: err,
                                held_folder: None,
                                start_handover_sent,
                                drop_start_handover: false,
                            }),
                            reply,
                        });
                        return;
                    }
                }
            } else {
                // A folder that was deleted or that Sotto removed is put back on its recorded branch, and the branch the
                // folder has is adopted and recorded as this send's, before the prompt goes out (ADR-0014), as Node's
                // `sendWorkingDirectory` does. A thread's own worktree folder is held while Git is asked.
                if let Some(recorded) = recorded {
                    let (tx, thread_id, data, project) = (self_tx.clone(), tid.clone(), data_dir.clone(), project_path.clone());
                    let checked = tokio::task::spawn_blocking(move || {
                        let filled = crate::worktree_reclaim::with_repository(&recorded, &project);
                        let folder = filled.path.clone().filter(|_| filled.mode == "independent");
                        let mut held = None;
                        let read = crate::worktree_reclaim::send_working_copy(&data, &filled, || {
                            held = folder.filter(|folder| hold_folder(&tx, &thread_id, folder, false).is_some());
                        });
                        (read.map(|read| read.or_else(|| (filled != recorded).then_some(filled))), held)
                    })
                    .await
                    .unwrap_or_else(|_| (Err(SEND_FOLDER_UNCHECKED.into()), None));
                    held_folder = checked.1;
                    match checked.0 {
                        Ok(record) => allocated_worktree = record.map(Box::new),
                        Err(words) => {
                            let outcome = AsyncCommandOutcome::SendRefused { thread_id: tid, command_id, draft_id, words, held_folder, start_handover_sent, drop_start_handover: false };
                            let _ = self_tx.send(ActorMessage::AsyncCommandDone { lane, client, outcome: Box::new(outcome), reply });
                            return;
                        }
                    }
                }
                existing_cwd
            };

            let owlet_instructions = crate::owlets::AgentOwlet::from_thread_extra(&thread.extra)
                .map(|o| crate::owlets::owlet_instructions(&o));
            let result = adapter
                .send_message(SendMessageRequest {
                    thread_id: tid.clone(),
                    record_seed: ThreadRecordSeed {
                        project_id: thread.project_id.clone(),
                        title: thread.title.clone(),
                        created_at: thread.created_at.clone(),
                    },
                    message_id,
                    cwd,
                    model_id: model_opt,
                    reasoning_effort: thread.reasoning_effort.clone(),
                    runtime_mode: thread.runtime_mode.clone(),
                    provider_mode: thread.provider_mode.clone(),
                    text: text.clone(),
                    command_id: command_id.clone(),
                    draft_id: draft_id.clone(),
                    attachments: attachments.clone(),
                    owlet_instructions,
                })
                .await;

            let _ = self_tx.send(ActorMessage::AsyncCommandDone {
                lane,
                client,
                outcome: Box::new(AsyncCommandOutcome::ManualSend {
                    thread_id: tid,
                    command_id,
                    draft_id,
                    content_digest,
                    text,
                    attachments,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    allocated_worktree,
                    allocated_folder,
                    held_folder,
                    start_handover_sent,
                    result,
                }),
                reply,
            });
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_cmd_answer(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        decision_id: Option<String>,
        draft_id: Option<String>,
        content_digest: Option<String>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let Some(tid) = command.get("threadId").and_then(Value::as_str).map(ToString::to_string) else {
            self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid("threadId is required.")), reply);
            return;
        };
        let Some(request_id) = command.get("requestId").and_then(Value::as_str).map(ToString::to_string) else {
            self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid("requestId is required.")), reply);
            return;
        };
        let answer = command
            .get("answer")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let approved = command.get("approved").and_then(Value::as_bool);
        let permission_choice = command
            .get("permissionChoice")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let question_answers = command.get("questionAnswers").cloned();
        let skipped = command.get("skipped").and_then(Value::as_bool);

        let (provider_id, title, questions_digest) = {
            let Some(thread) = self.threads.iter().find(|t| t.id == tid) else {
                self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid("Unknown thread.")), reply);
                return;
            };
            let request = thread
                .requests
                .iter()
                .find(|r| r.get("id").and_then(Value::as_str) == Some(request_id.as_str()));
            let Some(request) = request else {
                self.finish_sync_command(
                    lane,
                    &client,
                    Err(CoordinatorError::stale(HostErrorCode::StaleRequest.default_message())),
                    reply,
                );
                return;
            };
            // The questions this answer is for, as Node's answer intent keeps them (`questionsDigest`), so the record
            // of what was answered names them and never their words.
            (thread.provider_id.clone(), thread.title.clone(), request_questions_digest(request))
        };

        let Some(adapter) = self.providers.get(&provider_id).cloned() else {
            self.finish_sync_command(lane, &client, Err(CoordinatorError::unavailable("Provider is not available.")), reply);
            return;
        };

        let decision_id = decision_id.unwrap_or_else(|| Uuid::new_v4().to_string());
        *self.answers_in_flight.entry(tid.clone()).or_default() += 1;
        *self.answer_revisions.entry(tid.clone()).or_default() += 1;
        let self_tx = self.self_tx.clone();
        let answer_client = client.clone();
        tokio::spawn(async move {
            let result = adapter
                .answer_request(AnswerRequestInput {
                    thread_id: tid.clone(),
                    request_id: request_id.clone(),
                    answer,
                    approved,
                    permission_choice: permission_choice.clone(),
                    question_answers,
                    skipped,
                })
                .await;
            let _ = self_tx.send(ActorMessage::AsyncCommandDone {
                lane,
                client: answer_client.clone(),
                outcome: Box::new(AsyncCommandOutcome::Answer {
                    thread_id: tid,
                    request_id,
                    provider_id,
                    questions_digest,
                    decision_id,
                    draft_id,
                    content_digest,
                    title,
                    approved,
                    permission_choice,
                    client: answer_client,
                    result,
                }),
                reply,
            });
        });
    }

    fn spawn_cmd_interrupt(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        user: Option<bool>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let Some(tid) = command.get("threadId").and_then(Value::as_str).map(ToString::to_string) else {
            self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid("threadId is required.")), reply);
            return;
        };
        let Some(provider_id) = self
            .threads
            .iter()
            .find(|t| t.id == tid)
            .map(|t| t.provider_id.clone())
        else {
            self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid("Unknown thread.")), reply);
            return;
        };
        let adapter = self.providers.get(&provider_id).cloned();
        let self_tx = self.self_tx.clone();
        tokio::spawn(async move {
            let result = match adapter {
                Some(a) => a.interrupt(tid.clone()).await,
                None => Ok(()),
            };
            let _ = self_tx.send(ActorMessage::AsyncCommandDone {
                lane,
                client,
                outcome: Box::new(AsyncCommandOutcome::Interrupt {
                    thread_id: tid,
                    result,
                    user,
                }),
                reply,
            });
        });
    }

    fn spawn_cmd_compact(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let Some(tid) = command.get("threadId").and_then(Value::as_str).map(ToString::to_string) else {
            self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid("threadId is required.")), reply);
            return;
        };
        let Some(provider_id) = self
            .threads
            .iter()
            .find(|t| t.id == tid)
            .map(|t| t.provider_id.clone())
        else {
            self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid("Unknown thread.")), reply);
            return;
        };
        let adapter = self.providers.get(&provider_id).cloned();
        let self_tx = self.self_tx.clone();
        tokio::spawn(async move {
            let result = match adapter {
                Some(a) => a.compact(tid).await,
                None => Ok(()),
            };
            let _ = self_tx.send(ActorMessage::AsyncCommandDone {
                lane,
                client,
                outcome: Box::new(AsyncCommandOutcome::Compact { result }),
                reply,
            });
        });
    }

    fn commit_async_command(
        &mut self,
        client: &ClientContext,
        outcome: AsyncCommandOutcome,
    ) -> Result<Value, CoordinatorError> {
        match outcome {
            AsyncCommandOutcome::Connect {
                explicit,
                outcomes,
                suppress_notice,
            } => {
                let mut first_error: Option<String> = None;
                let mut connected_name: Option<String> = None;
                for (provider_id, result) in outcomes {
                    if let Some(adapter) = self.providers.get(&provider_id).cloned() {
                        let mut status = adapter.status();
                        match result {
                            Ok(()) => {
                                connected_name = Some(adapter.name().to_string());
                            }
                            Err(err) => {
                                if status.connection != "connected" {
                                    status.connection = "error".into();
                                    if status.error.is_none() {
                                        status.error = Some(err.clone());
                                    }
                                }
                                if first_error.is_none() {
                                    first_error = Some(err);
                                }
                            }
                        }
                        self.provider_statuses.insert(provider_id.clone(), status);
                    }
                }
                self.rebuild_catalog();
                if connected_name.is_some()
                    && self.configuration.check_client_updates
                    && !self.client_updates_mgr.is_updating()
                {
                    self.spawn_client_updates_check(false, None, None);
                }
                if explicit {
                    if let Some(err) = first_error {
                        self.error = Some(err.clone());
                        return Err(CoordinatorError::unavailable(err));
                    }
                    if !suppress_notice {
                        if let Some(name) = connected_name {
                            self.notice = format!("{name} connected");
                        }
                    }
                    self.error = None;
                } else {
                    self.error = None;
                }
            }
            AsyncCommandOutcome::Disconnect {
                explicit_provider,
                provider_ids,
            } => {
                for provider_id in provider_ids {
                    if let Some(adapter) = self.providers.get(&provider_id).cloned() {
                        self.provider_statuses.insert(provider_id, adapter.status());
                    }
                }
                self.rebuild_catalog();
                match explicit_provider {
                    Some(provider_id) => {
                        self.notice = format!("{} disconnected.", provider_label(&provider_id));
                    }
                    None => {
                        self.notice = "Sotto disconnected.".into();
                        self.error = None;
                    }
                }
            }
            AsyncCommandOutcome::Configure { provider_ids } => {
                for provider_id in provider_ids {
                    if let Some(adapter) = self.providers.get(&provider_id).cloned() {
                        self.provider_statuses.insert(provider_id, adapter.status());
                    }
                }
                self.rebuild_catalog();
                self.save_workspace();
            }
            AsyncCommandOutcome::ConfigureThread {
                thread_id,
                model_id,
                reasoning_effort,
                runtime_mode,
                provider_mode,
                result,
            } => {
                if runtime_mode.is_some() || provider_mode.is_some() {
                    self.permission_changes.release(&thread_id);
                }
                // What the provider turns down is turned down in the host's state, as Node's dispatch turns it down.
                if let Err(words) = result {
                    self.command_refused(words);
                    return Ok(self.build_shell(client.may_answer));
                }
                // A new model with no effort named takes that model's default, or none (`effortAfterChange`), and a thread
                // with no session yet goes to the new model's provider.
                let chosen = model_id.as_deref().and_then(|id| resolve_model(&self.models, id)).map(|m| (m.default_reasoning_effort.clone(), m.provider_id.clone()));
                // A provider's own setting carries what it allows, and the thread's runtime mode says the same, as Node's
                // Devin adapter projects it.
                let current_model = self.threads.iter().find(|t| t.id == thread_id).map(|t| t.model_id.as_str()).unwrap_or_default();
                let model = resolve_model(&self.models, model_id.as_deref().unwrap_or(current_model));
                let runtime_mode = provider_mode.as_deref().and_then(|mode| runtime_of_provider_mode(model, mode)).or(runtime_mode);
                if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                    let started = session_started(thread);
                    if let Some(m) = model_id {
                        thread.model_id = m;
                        if let Some((default_effort, provider_id)) = chosen {
                            if reasoning_effort.is_none() {
                                thread.reasoning_effort = default_effort;
                            }
                            if !started && !provider_id.is_empty() {
                                thread.provider_id = provider_id;
                            }
                        }
                    }
                    if let Some(e) = reasoning_effort {
                        thread.reasoning_effort = Some(e);
                    }
                    if let Some(r) = runtime_mode {
                        thread.runtime_mode = Some(r);
                    }
                    if let Some(p) = provider_mode {
                        thread.provider_mode = Some(p);
                    }
                    thread.updated_at = now_iso();
                    // The provider has the change; one the host could not save is not reported saved.
                    if self.save_workspace_reporting().is_err() {
                        self.command_refused(SETTINGS_NOT_SAVED.into());
                        return Ok(self.build_shell(client.may_answer));
                    }
                }
                self.notice = "Thread settings saved.".into();
            }
            AsyncCommandOutcome::ManualSend {
                thread_id,
                command_id,
                draft_id,
                content_digest,
                text,
                attachments,
                elapsed_ms,
                allocated_worktree,
                allocated_folder,
                held_folder,
                start_handover_sent,
                result,
            } => {
                let in_flight = self.in_flight_sends.remove(&thread_id);
                if let Some(folder) = held_folder {
                    self.held_worktree_folders.release(&folder);
                }
                if let Some(wt) = allocated_worktree {
                    if let Some(t) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                        // A folder the thread already works in stays its own, as Node's `workingDirectory ??=` keeps it.
                        if t.working_directory.is_none() {
                            t.working_directory = allocated_folder.or_else(|| wt.path.clone());
                        }
                        t.worktree = Some(*wt);
                        self.save_workspace();
                    }
                }
                let ack = match result {
                    Ok(ack) => ack,
                    Err(err) => {
                        if start_handover_sent {
                            self.mark_start_handover_sent(&thread_id, None);
                        }
                        return Err(CoordinatorError::unavailable(err));
                    }
                };
                let now = now_iso();
                let message_id = if let Some(flushed_id) =
                    in_flight.as_ref().filter(|f| f.flushed).map(|f| f.message_id.clone())
                {
                    flushed_id
                } else {
                    let stored_attachments = encode_stored_attachments(&attachments);
                    let user_message = StoredMessage {
                        id: ack.message_id.clone(),
                        role: "user".into(),
                        text,
                        created_at: now.clone(),
                        command_id: Some(command_id.clone()),
                        turn_message_id: None,
                        attachments: stored_attachments,
                        watcher_own_change: None,
                        watcher_observed_changes: None,
                        provider_error: None,
                        handover: None,
                    };
                    self.record_sent(&thread_id, &user_message, &attachments);

                    let _ = self.thread_store.append_event(
                        &thread_id,
                        &ThreadEvent::MessageAdded {
                            at: now.clone(),
                            message: user_message.clone(),
                            redacted: None,
                        },
                    );
                    self.push_message_to_detail(&thread_id, user_message);
                    ack.message_id.clone()
                };

                let is_accepted = ack.status == "accepted";
                let turn_already_completed =
                    in_flight.and_then(|f| f.turn_already_completed);
                if let Some(t) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                    if is_accepted {
                        if let Some(done_status) = turn_already_completed {
                            if t.last_turn.is_none() {
                                t.last_turn = Some(AgentTurnRecord {
                                    extra: Map::new(),
                                    id: ack.turn_id.clone(),
                                    status: done_status,
                                    message_id: Some(message_id.clone()),
                                });
                            }
                        } else {
                            t.status = "running".into();
                            t.last_turn = Some(AgentTurnRecord {
                                extra: Map::new(),
                                id: ack.turn_id.clone(),
                                status: "running".into(),
                                message_id: Some(message_id.clone()),
                            });
                        }
                    }
                    t.native_session_started = true;
                    t.last_user_message_id = Some(message_id.clone());
                    t.updated_at = now.clone();
                }
                self.refresh_thread_summary(&thread_id);

                self.deliveries.push(AgentDelivery {
                    command_id,
                    draft_id: draft_id.clone(),
                    thread_id: thread_id.clone(),
                    message_id: Some(message_id),
                    status: ack.status,
                    error: None,
                    created_at: now.clone(),
                    updated_at: now,
                    local_feedback_ms: Some(elapsed_ms),
                    provider_latency_ms: is_accepted.then_some(ack.provider_latency_ms),
                });
                self.thread_drafts.clear_empty_binding(&thread_id, Some(&draft_id));
                self.thread_drafts.deliver(&thread_id, &draft_id);
                self.thread_drafts.record_delivered_digest(&thread_id, &draft_id, content_digest);
                if self.draft_thread_id.as_deref() == Some(thread_id.as_str())
                    && self.manual_draft_id.as_deref() == Some(draft_id.as_str())
                {
                    self.clear_legacy_draft();
                }
                self.error = None;
                self.save_workspace();
            }
            AsyncCommandOutcome::Answer {
                thread_id,
                request_id,
                provider_id,
                questions_digest,
                decision_id,
                draft_id,
                content_digest,
                title,
                approved,
                permission_choice,
                client: answer_client,
                result,
            } => {
                self.answer_ended(&thread_id);
                result.map_err(CoordinatorError::unavailable)?;
                // The provider took this answer to these questions: kept, as Node's `recordAnsweredRequest` keeps it,
                // before any client is told, so a client asking for its receipt hears it was given.
                let mut should_save = false;
                if let Some(questions_digest) = questions_digest {
                    self.answered_requests.record(AnsweredRequest {
                        thread_id: thread_id.clone(),
                        provider: provider_id,
                        request_id: request_id.clone(),
                        questions_digest,
                        decision_id: Some(decision_id),
                    });
                    should_save = true;
                }
                if let Some(did) = draft_id {
                    self.thread_drafts.clear_empty_binding(&thread_id, Some(&did));
                    self.thread_drafts.deliver(&thread_id, &did);
                    if let Some(digest) = content_digest {
                        self.thread_drafts.record_delivered_digest(&thread_id, &did, digest);
                    }
                    if self.draft_thread_id.as_deref() == Some(thread_id.as_str())
                        && self.manual_draft_id.as_deref() == Some(did.as_str())
                    {
                        self.clear_legacy_draft();
                    }
                    should_save = true;
                }
                if should_save {
                    self.save_workspace();
                }
                let _ = self.thread_store.append_event(
                    &thread_id,
                    &ThreadEvent::AnswerGiven {
                        at: now_iso(),
                        request_id: request_id.clone(),
                        answer: None,
                        approved,
                        permission_choice,
                        question_option_ids: None,
                        attribution: ThreadEventAttribution {
                            client_id: answer_client.client_id,
                            user: Some(answer_client.user),
                            transport: "socket".into(),
                        },
                    },
                );
                if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                    thread
                        .requests
                        .retain(|r| r.get("id").and_then(Value::as_str) != Some(request_id.as_str()));
                    thread.updated_at = now_iso();
                }
                self.error = None;
                self.notice = format!("Answered {title}.");
            }
            AsyncCommandOutcome::Interrupt { thread_id, result, user } => match (result, user) {
                (Ok(()), pause_failed) => {
                    self.finish_turn(&thread_id, "interrupted");
                    // Said once the Stop has gone, as Node says it.
                    if pause_failed == Some(true) {
                        self.command_refused("Stop was sent, but the queue pause could not be saved. Your queued messages are still saved. Check them before sending another message.".into());
                    }
                }
                (Err(words), Some(_)) => self.command_refused(words),
                (Err(words), None) => return Err(CoordinatorError::unavailable(words)),
            },
            // What the provider turns down is turned down in the host's state, as Node's dispatch turns it down.
            AsyncCommandOutcome::Compact { result } => {
                if let Err(words) = result {
                    self.command_refused(words);
                }
            }
            // A preview is answered with its own outcome, and the host's error stays as it was, as Node's coordinator
            // answers `preview-reclaim-thread-worktree`.
            AsyncCommandOutcome::ReclaimPreview { facts } => {
                let mut shell = self.build_shell(client.may_answer);
                if let Some(obj) = shell.as_object_mut() {
                    match facts {
                        Some(facts) => {
                            obj.insert("error".into(), Value::Null);
                            obj.insert("worktreeReclaimPreview".into(), facts);
                        }
                        None => {
                            obj.insert("error".into(), Value::String(RECLAIM_PREVIEW_FAILED.into()));
                        }
                    }
                }
                return Ok(shell);
            }
            AsyncCommandOutcome::Reclaim { folder, thread_id, result } => {
                if let Some(folder) = folder {
                    self.held_worktree_folders.release(&folder);
                }
                self.checkout_removals.remove(&thread_id);
                match result {
                    Ok(record) => {
                        self.keep_worktree_record(&thread_id, record);
                        self.notice = RECLAIMED_NOTICE.into();
                    }
                    Err(words) => self.command_refused(words),
                }
            }
            // The record Refresh read is kept, and the folder's status is read again, as Node's refresh reads it once the
            // record is read.
            AsyncCommandOutcome::WorktreeRead { folder, thread_id, record } => {
                if let Some(folder) = folder {
                    self.held_worktree_folders.release(&folder);
                }
                let readable = record.status == "ready" && !record.reclaimed();
                self.keep_worktree_record(&thread_id, record);
                if readable {
                    self.read_git_status(&thread_id);
                }
            }
            AsyncCommandOutcome::BranchRestore { folder, checkout_held, thread_id, result } => {
                if let Some(folder) = folder {
                    self.held_worktree_folders.release(&folder);
                }
                if checkout_held {
                    self.checkout_holds.remove(&thread_id);
                }
                match result {
                    Ok(record) => {
                        self.keep_worktree_record(&thread_id, record);
                        self.notice = BRANCH_RESTORED_NOTICE.into();
                        // The branch moved under any status read begun before now, so this read is one of its own.
                        self.read_git_status(&thread_id);
                    }
                    Err((words, record)) => {
                        if let Some(record) = record {
                            self.keep_worktree_record(&thread_id, *record);
                        }
                        self.command_refused(words);
                    }
                }
            }
            // The record follows what Git did, with the folder's status read again before the reply, as Node's
            // `followGitChange` reads it; a refusal is the error alone, as Node's `gitCommand` sets it, keeps the record read
            // on the way, and names what holds the checkout when that refused it.
            AsyncCommandOutcome::LocalGit { folder, checkout_held, thread_id, record, result } => {
                if let Some(folder) = folder {
                    self.held_worktree_folders.release(&folder);
                }
                if checkout_held {
                    self.checkout_holds.remove(&thread_id);
                }
                if let Some(record) = record {
                    self.keep_worktree_record(&thread_id, record);
                }
                match result {
                    Ok(notice) => self.notice = notice,
                    Err(refused) => {
                        let hold = refused.checkout_hold();
                        self.error = Some(refused.words);
                        if let Some(hold) = hold {
                            return Ok(self.shell_with_checkout_hold(client, hold));
                        }
                    }
                }
            }
            AsyncCommandOutcome::BringBack {
                folder,
                checkout_held,
                thread_id,
                parent_id,
                question_key,
                is_away,
                worktree_record,
                result,
            } => {
                if let Some(folder) = folder {
                    self.held_worktree_folders.release(&folder);
                }
                if checkout_held {
                    self.checkout_holds.remove(&thread_id);
                }
                if let Some(record) = worktree_record {
                    self.keep_worktree_record(&thread_id, record);
                }
                match result {
                    Ok(run) => {
                        if let Some(question) = run.question {
                            self.bring_back_questions.insert(question_key, question);
                        } else {
                            self.bring_back_questions.remove(&question_key);
                        }
                        if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                            let field = if is_away { "broughtBack" } else { "bringBack" };
                            if let Ok(val) = serde_json::to_value(&run.record) {
                                thread.extra.insert(field.into(), val);
                            }
                        }
                        self.error = None;
                        self.shell_dirty = true;
                        if run.record.status == "done" && run.record.how.as_deref() != Some("nothing") {
                            let projects_by_id: HashMap<&str, &str> = self
                                .projects
                                .iter()
                                .map(|p| (p.id.as_str(), p.path.as_str()))
                                .collect();
                            let mut to_refresh: Vec<String> = Vec::new();
                            for t in &self.threads {
                                if t.id == parent_id {
                                    to_refresh.push(t.id.clone());
                                    continue;
                                }
                                if let Some(ref checkout) = run.target_checkout {
                                    let tf = match t.worktree.as_ref() {
                                        Some(wt) if wt.status == "ready" && !wt.reclaimed() => wt
                                            .project_folder()
                                            .or_else(|| t.working_directory.clone())
                                            .unwrap_or_else(|| {
                                                projects_by_id
                                                    .get(t.project_id.as_str())
                                                    .copied()
                                                    .unwrap_or_default()
                                                    .to_string()
                                            }),
                                        Some(wt) if wt.path.is_none() && wt.existing_worktree_path.is_some() => {
                                            wt.existing_worktree_path.clone().unwrap_or_default()
                                        }
                                        _ => t.working_directory.clone().unwrap_or_else(|| {
                                            projects_by_id
                                                .get(t.project_id.as_str())
                                                .copied()
                                                .unwrap_or_default()
                                                .to_string()
                                        }),
                                    };
                                    if !tf.is_empty() && crate::bring_back::same_folder(&tf, checkout) {
                                        to_refresh.push(t.id.clone());
                                    }
                                }
                            }
                            for tid in to_refresh {
                                self.read_git_status(&tid);
                            }
                        }
                    }
                    Err(refused) => {
                        let hold = refused.checkout_hold();
                        self.error = Some(refused.words);
                        if let Some(hold) = hold {
                            return Ok(self.shell_with_checkout_hold(client, hold));
                        }
                    }
                }
            }
            // Stacked `git-action` outcome, matching `runGitAction` (`workspace.ts`) and `gitCommand` (`control.ts`):
            // admission refusals before start keep the previous `gitAction` record and name any checkout holder; once
            // started, the final progress (done or failed) is saved on the thread, created/opened PRs are linked, and
            // `error` mirrors a failed action's error.
            AsyncCommandOutcome::GitAction { folder, checkout_held, thread_id, record, started, progress, result } => {
                if let Some(folder) = folder {
                    self.held_worktree_folders.release(&folder);
                }
                if checkout_held {
                    self.checkout_holds.remove(&thread_id);
                }
                if started {
                    let mut failed_error: Option<String> = None;
                    let mut dirty = false;
                    if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                        if let Some(record) = record {
                            thread.worktree = Some(record);
                            dirty = true;
                        }
                        if let Some(progress) = progress {
                            if progress.status == "failed" {
                                failed_error = Some(progress.error.clone().unwrap_or_else(|| "The Git action failed.".into()));
                            }
                            if let Ok(value) = serde_json::to_value(&progress) {
                                thread.extra.insert("gitAction".into(), value);
                            }
                            if let Ok(ref action_result) = result {
                                if matches!(action_result.pr.status, "created" | "opened_existing") {
                                    if let (Some(url), Some(number)) = (action_result.pr.url.as_deref(), action_result.pr.number) {
                                        let title = action_result
                                            .pr
                                            .title
                                            .clone()
                                            .unwrap_or_else(|| format!("Pull request #{number}"));
                                        link_pull_request_record(thread, number, url, &title, "created");
                                    }
                                }
                            }
                            dirty = true;
                        }
                    } else if let Some(progress) = progress {
                        if progress.status == "failed" {
                            failed_error = Some(progress.error.clone().unwrap_or_else(|| "The Git action failed.".into()));
                        }
                    }
                    if dirty {
                        self.save_workspace();
                        self.shell_dirty = true;
                    }
                    self.error = failed_error;
                } else {
                    if let Some(record) = record {
                        self.keep_worktree_record(&thread_id, record);
                    }
                    if let Err(refused) = result {
                        let hold = refused.checkout_hold();
                        self.error = Some(refused.words);
                        if let Some(hold) = hold {
                            return Ok(self.shell_with_checkout_hold(client, hold));
                        }
                    }
                }
            }
            AsyncCommandOutcome::PullRequestLinked { thread_id, result } => match result {
                Ok(view) => {
                    clear_unlinked_pull_request(&mut self.file_extra, &thread_id, &view.url);
                    if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                        link_pull_request_record_with_state(
                            thread,
                            view.number,
                            &view.url,
                            &view.title,
                            &view.state,
                            view.draft,
                            "linked",
                        );
                        self.save_workspace();
                        self.shell_dirty = true;
                        self.notice = format!("Linked PR #{}.", view.number);
                        self.error = None;
                    } else {
                        self.error = Some(SELECT_AVAILABLE_THREAD.to_string());
                    }
                }
                Err(msg) => {
                    self.error = Some(msg);
                }
            },
            AsyncCommandOutcome::PullRequestActed { action, result } => match result {
                Ok(after) => {
                    if let Some(view) = after {
                        if self.observe_pull_request(&view) {
                            self.save_workspace();
                            self.shell_dirty = true;
                        }
                    }
                    self.notice = action.done_notice().to_string();
                    self.error = None;
                }
                Err(msg) => {
                    self.error = Some(msg);
                }
            },
            AsyncCommandOutcome::PullRequestCheckedOut {
                folder,
                checkout_held,
                thread_id,
                view,
                worktree,
                working_directory,
                result,
            } => {
                if let Some(folder) = folder {
                    self.held_worktree_folders.release(&folder);
                }
                if checkout_held {
                    self.checkout_holds.remove(&thread_id);
                }
                let mut dirty = false;
                if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                    if let Some(wt) = worktree {
                        thread.worktree = Some(wt);
                        dirty = true;
                    }
                    if let Some(wd) = working_directory {
                        thread.working_directory = wd;
                        dirty = true;
                    }
                    if let Some(ref view) = view {
                        link_pull_request_record_with_state(
                            thread,
                            view.number,
                            &view.url,
                            &view.title,
                            &view.state,
                            view.draft,
                            "checkout",
                        );
                        dirty = true;
                    }
                }
                if let Some(ref view) = view {
                    clear_unlinked_pull_request(&mut self.file_extra, &thread_id, &view.url);
                }
                if dirty {
                    self.save_workspace();
                    self.shell_dirty = true;
                }
                match result {
                    Ok(notice) => {
                        self.notice = notice;
                        self.error = None;
                    }
                    Err(refused) => {
                        let hold = refused.checkout_hold();
                        self.error = Some(refused.words);
                        if let Some(hold) = hold {
                            return Ok(self.shell_with_checkout_hold(client, hold));
                        }
                    }
                }
            }
            // The chosen working copy is the thread's record, the shared folder its working folder, and its status is read
            // now, so the toolbar knows it is a repository without waiting, as Node's `configureThreadWorkingCopy`.
            AsyncCommandOutcome::WorkingCopyChosen { thread_id, read_held, result } => {
                if read_held {
                    self.checkout_reads.remove(&thread_id);
                }
                match result {
                    Ok(record) => {
                        if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                            thread.working_directory = record.path.clone().filter(|_| record.mode == "shared");
                            thread.worktree = Some(record);
                            self.save_workspace();
                            self.shell_dirty = true;
                            self.read_git_status(&thread_id);
                        }
                    }
                    Err(words) => self.command_refused(words),
                }
            }
            // As Node's send fails before its prompt goes out: the delivery failed, with the words for why, and the host's
            // error says so.
            AsyncCommandOutcome::SendRefused { thread_id, command_id, draft_id, words, held_folder, start_handover_sent, drop_start_handover } => {
                if let Some(folder) = held_folder {
                    self.held_worktree_folders.release(&folder);
                }
                self.in_flight_sends.remove(&thread_id);
                if drop_start_handover {
                    self.drop_start_handover(&thread_id);
                } else if start_handover_sent {
                    self.mark_start_handover_sent(&thread_id, None);
                }
                let now = now_iso();
                self.deliveries.push(AgentDelivery {
                    command_id,
                    draft_id,
                    thread_id,
                    message_id: None,
                    status: "failed".into(),
                    error: Some(words.clone()),
                    created_at: now.clone(),
                    updated_at: now,
                    local_feedback_ms: Some(0),
                    provider_latency_ms: None,
                });
                self.error = Some(words);
            }
            AsyncCommandOutcome::DeletePreview { thread_id, kept, worktree } => return Ok(self.delete_preview_shell(client, &thread_id, kept, worktree)),
            AsyncCommandOutcome::DeleteThread { folder, thread_id, title, result } => {
                if let Some(folder) = folder {
                    self.held_worktree_folders.release(&folder);
                }
                self.checkout_removals.remove(&thread_id);
                match result {
                    // Node's words for a kept thread are its coordinator's own answer alone, which a paired client is not sent.
                    Err((Some(reason), _error)) => eprintln!("[Sotto] thread-clear-kept {}", reason.code()),
                    Err((None, _error)) => {}
                    Ok(record) => {
                        self.keep_worktree_record(&thread_id, record);
                        self.finish_delete(&thread_id, &title);
                    }
                }
            }
            AsyncCommandOutcome::StartThreadSession => {
                // Early session start publishes nothing and reports no error (`control.ts:2969-2980`).
            }
            AsyncCommandOutcome::ThreadStarted {
                new_thread_id,
                project_id,
                provider_id,
                title,
                model_id,
                reasoning_effort,
                runtime_mode,
                provider_mode,
                native_session_started,
                selection_revision,
                started_from,
                worktree,
                working_directory,
                held_folder,
                result,
            } => {
                self.fork_facts_pending.remove(&new_thread_id);
                if let Some(folder) = held_folder {
                    self.held_worktree_folders.release(&folder);
                }
                match result {
                    Ok(fork_res) => {
                        let now = now_iso();
                        let mut extra = Map::new();
                        extra.insert("startedFrom".into(), started_from);
                        if let Some(hist_err) = fork_res.history_error {
                            extra.insert("historyStatus".into(), Value::String("error".into()));
                            extra.insert("historyError".into(), Value::String(hist_err));
                        }
                        let messages = fork_res.history_messages;
                        if !messages.is_empty() {
                            let events: Vec<ThreadEvent> = messages
                                .iter()
                                .map(|m| ThreadEvent::MessageAdded {
                                    at: m.created_at.clone(),
                                    message: m.clone(),
                                    redacted: None,
                                })
                                .collect();
                            let _ = self.thread_store.append_events(&new_thread_id, &events);
                        }
                        let summary = summarize_thread(&messages, &[], "idle");
                        let last_user_message_id = messages
                            .iter()
                            .rev()
                            .find(|m| m.role == "user")
                            .map(|m| m.id.clone());
                        let thread = AgentThread {
                            id: new_thread_id.clone(),
                            project_id: project_id.clone(),
                            provider_id: provider_id.clone(),
                            title: title.clone(),
                            title_source: Some("user".into()),
                            kind: Some("project".into()),
                            status: "idle".into(),
                            model_id,
                            reasoning_effort,
                            speed: None,
                            runtime_mode,
                            provider_mode,
                            native_session_started,
                            created_at: now.clone(),
                            updated_at: now.clone(),
                            settled_at: None,
                            workspace_settled_at: None,
                            delegated_by: None,
                            working_directory,
                            last_user_message_id,
                            last_turn: None,
                            messages: Vec::new(),
                            requests: Vec::new(),
                            activities: Vec::new(),
                            summary,
                            worktree: Some(*worktree),
                            extra,
                        };
                        self.thread_bindings
                            .entry(new_thread_id.clone())
                            .or_insert_with(|| ThreadBindingRecord {
                                thread_id: new_thread_id.clone(),
                                provider: provider_id,
                                session_id: new_thread_id.clone(),
                                project_id: project_id.clone(),
                                created_at: now,
                            });
                        self.details.insert(
                            new_thread_id.clone(),
                            AgentThreadDetail {
                                thread_id: new_thread_id.clone(),
                                revision: 1,
                                messages,
                                activities: Vec::new(),
                                earlier_available: None, earlier_steps: None,
                            },
                        );
                        self.threads.push(thread);
                        // Guard async selection update with `selection_revision` (`control.ts:4985`)
                        // so a slow fork never jumps away from a thread the user selected meanwhile.
                        if selection_revision == self.selection_revision {
                            self.active_thread_id = Some(new_thread_id.clone());
                            self.active_project_id = Some(project_id);
                            self.selection_revision = self.selection_revision.wrapping_add(1);
                        }
                        self.save_workspace();
                        self.dirty_details.insert(new_thread_id);
                        self.notice = format!("Opened {title}.");
                        let mut shell = self.build_shell(client.may_answer);
                        if let Some(obj) = shell.as_object_mut() {
                            obj.insert("error".into(), Value::Null);
                        }
                        return Ok(shell);
                    }
                    Err((err, leftover_worktree)) => {
                        let refusal_words = if let Some(wt) = leftover_worktree {
                            let now = now_iso();
                            let wd = wt.path.clone();
                            let thread = AgentThread {
                                id: new_thread_id.clone(),
                                project_id: project_id.clone(),
                                provider_id: provider_id.clone(),
                                title: title.clone(),
                                title_source: Some("user".into()),
                                kind: Some("project".into()),
                                status: "idle".into(),
                                model_id,
                                reasoning_effort,
                                speed: None,
                                runtime_mode,
                                provider_mode,
                                native_session_started: false,
                                created_at: now.clone(),
                                updated_at: now.clone(),
                                settled_at: None,
                                workspace_settled_at: None,
                                delegated_by: None,
                                working_directory: wd,
                                last_user_message_id: None,
                                last_turn: None,
                                messages: Vec::new(),
                                requests: Vec::new(),
                                activities: Vec::new(),
                                summary: summarize_thread(&[], &[], "idle"),
                                worktree: Some(*wt),
                                extra: Map::new(),
                            };
                            self.thread_bindings
                                .entry(new_thread_id.clone())
                                .or_insert_with(|| ThreadBindingRecord {
                                    thread_id: new_thread_id.clone(),
                                    provider: provider_id,
                                    session_id: new_thread_id.clone(),
                                    project_id,
                                    created_at: now,
                                });
                            self.details.insert(
                                new_thread_id.clone(),
                                AgentThreadDetail {
                                    thread_id: new_thread_id.clone(),
                                    revision: 1,
                                    messages: Vec::new(),
                                    activities: Vec::new(),
                                    earlier_available: None, earlier_steps: None,
                                },
                            );
                            self.threads.push(thread);
                            self.save_workspace();
                            format!(
                                "{err} Its new worktree couldn’t be removed, so it stays with an empty thread, “{title}”. Remove the thread’s folder or use the thread."
                            )
                        } else {
                            err
                        };
                        // Start refusals answer in place on this reply alone (`control.ts:3925` `answersInPlace`),
                        // never mutating shared `self.error` / `self.notice` for other clients.
                        let mut shell = self.build_shell(client.may_answer);
                        if let Some(obj) = shell.as_object_mut() {
                            obj.insert("error".into(), Value::String(refusal_words));
                        }
                        return Ok(shell);
                    }
                }
            }
        }
        Ok(self.build_shell(client.may_answer))
    }

    fn spawn_cmd_configure(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let Some(patch) = command.get("patch").and_then(Value::as_object) else {
            self.finish_sync_command(
                lane,
                &client,
                Err(CoordinatorError::invalid("Configure needs a patch object.")),
                reply,
            );
            return;
        };
        let before_enabled = self.configuration.enabled_providers.clone();
        if let Err(err) = self.configuration.apply_patch(patch) {
            self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid(err)), reply);
            return;
        }
        let available = self.available_providers();
        let mut to_disconnect: Vec<String> = Vec::new();
        if patch.contains_key("disconnectedProviders") {
            let off_owned = self
                .configuration
                .disconnected_providers
                .clone()
                .unwrap_or_default();
            let off: HashSet<&str> = off_owned.iter().map(String::as_str).collect();
            self.configuration
                .set_disconnected_providers(&off, &available);
            for id in &before_enabled {
                if off.contains(id.as_str()) {
                    to_disconnect.push(id.clone());
                }
            }
        } else if patch.contains_key("enabledProviders") {
            let next_enabled = self.configuration.enabled_providers.clone();
            let removed: Vec<String> = before_enabled
                .iter()
                .filter(|p| !next_enabled.contains(p))
                .cloned()
                .collect();
            let removed_refs: Vec<&str> = removed.iter().map(String::as_str).collect();
            let next_refs: Vec<&str> = next_enabled.iter().map(String::as_str).collect();
            self.configuration
                .mark_providers_turned_off(&removed_refs, &next_refs, &available);
            to_disconnect = removed;
        }

        // Mirror `scheduleProviderReconnects()` in `src/main/agents/control.ts`: when a user
        // newly re-enables a provider in Settings, reconnect it off the global lane so slow or
        // failing connects never stall `configure` or queued global commands, and surface errors.
        let mut to_connect: Vec<String> = Vec::new();
        if patch.contains_key("disconnectedProviders") || patch.contains_key("enabledProviders") {
            for id in &self.configuration.enabled_providers {
                if before_enabled.contains(id) || to_disconnect.contains(id) {
                    continue;
                }
                let is_disconnected = self
                    .provider_statuses
                    .get(id)
                    .is_some_and(|s| s.connection == "disconnected");
                let is_live_adapter = self.providers.get(id).is_some_and(|a| !a.is_held());
                if is_disconnected && is_live_adapter {
                    to_connect.push(id.clone());
                }
            }
        }

        let disconnect_targets: Vec<(String, Arc<dyn ProviderAdapter>)> = to_disconnect
            .into_iter()
            .filter_map(|id| self.providers.get(&id).cloned().map(|a| (id, a)))
            .collect();
        let connect_targets: Vec<(String, Arc<dyn ProviderAdapter>)> = to_connect
            .into_iter()
            .filter_map(|id| self.providers.get(&id).cloned().map(|a| (id, a)))
            .collect();

        self.save_workspace();
        let spawn_detached_connects = |targets: Vec<(String, Arc<dyn ProviderAdapter>)>,
                                       events_tx: mpsc::UnboundedSender<ProviderEvent>| {
            for (provider_id, adapter) in targets {
                let tx = events_tx.clone();
                tokio::spawn(async move {
                    let status = match adapter.connect(tx.clone()).await {
                        Ok(()) => adapter.status(),
                        Err(err) => {
                            let mut st = adapter.status();
                            st.connection = "error".into();
                            st.error = Some(err);
                            st
                        }
                    };
                    let _ = tx.send(ProviderEvent::StatusChanged {
                        provider_id,
                        status,
                        models: adapter.models(),
                        client_update: adapter.client_update(),
                    });
                });
            }
        };

        if disconnect_targets.is_empty() {
            if !connect_targets.is_empty() {
                spawn_detached_connects(connect_targets, self.provider_events_tx.clone());
            }
            self.rebuild_catalog();
            self.finish_sync_command(lane, &client, Ok(()), reply);
            return;
        }

        let events_tx = self.provider_events_tx.clone();
        let self_tx = self.self_tx.clone();
        tokio::spawn(async move {
            let mut provider_ids = Vec::with_capacity(disconnect_targets.len());
            let mut disc_set = tokio::task::JoinSet::new();
            for (provider_id, adapter) in disconnect_targets {
                disc_set.spawn(async move {
                    let _ = adapter.disconnect().await;
                    provider_id
                });
            }
            while let Some(joined) = disc_set.join_next().await {
                if let Ok(provider_id) = joined {
                    provider_ids.push(provider_id);
                }
            }
            if !connect_targets.is_empty() {
                spawn_detached_connects(connect_targets, events_tx);
            }
            let _ = self_tx.send(ActorMessage::AsyncCommandDone {
                lane,
                client,
                outcome: Box::new(AsyncCommandOutcome::Configure { provider_ids }),
                reply,
            });
        });
    }

    fn cmd_refresh(&mut self, command: &Map<String, Value>) -> Result<(), CoordinatorError> {
        let provider_id = command
            .get("provider")
            .and_then(Value::as_str)
            .unwrap_or(&self.configuration.provider)
            .to_string();
        if let Some(adapter) = self.providers.get(&provider_id).cloned() {
            self.provider_statuses.insert(provider_id, adapter.status());
            self.rebuild_catalog();
        }
        Ok(())
    }

    /// Makes or opens a project, as Node's `create-project`: checked in Node's order and words, then a folder Sotto
    /// makes, or one already there when the command says to use it. A project already open on that folder is selected.
    /// What Node turns down is turned down in the host's state.
    fn cmd_create_project(&mut self, command: &Map<String, Value>) -> Result<(), CoordinatorError> {
        let title = required_id(command, "title", THREAD_ID_MAX)?.to_string();
        // Node's schema: a provider it knows, a folder path within its limit, Git asked for only as `true`.
        let provider_known = command.get("provider").is_none_or(|p| p.as_str().is_some_and(|p| ACTIVE_PROVIDERS.contains(&p) || p == "pi"));
        let path_read = command.get("path").is_none_or(|p| p.as_str().is_some_and(|p| p.encode_utf16().count() <= 4_096));
        let flags_read = command.get("useExisting").is_none_or(Value::is_boolean) && command.get("gitInit").is_none_or(|g| g == &Value::Bool(true));
        if !(provider_known && path_read && flags_read) {
            return Err(CoordinatorError::invalid("Choose a known provider, a folder path and valid project options."));
        }
        self.error = None;
        if let Err(words) = self.create_project(&title, command) {
            self.command_refused(words);
        }
        Ok(())
    }

    fn create_project(&mut self, title: &str, command: &Map<String, Value>) -> Result<(), String> {
        let provider = command.get("provider").and_then(Value::as_str).unwrap_or(&self.configuration.provider).to_string();
        if !self.host_connected() {
            return Err(NO_PROVIDER_ON_HOST.into());
        }
        let status = self.provider_statuses.get(&provider);
        if status.is_some_and(|status| status.connection != "connected") {
            return Err(format!("Connect {} before creating a project.", provider_label(&provider)));
        }
        let host_projects = || self.provider_statuses.values().any(|s| s.connection == "connected" && s.capabilities.projects);
        if !status.map_or_else(host_projects, |status| status.capabilities.projects) {
            return Err("This provider does not support creating projects.".into());
        }
        if !usable_folder_name(title) {
            return Err("Choose a project name that can be used as a folder name.".into());
        }
        let use_existing = command.get("useExisting").and_then(Value::as_bool).unwrap_or(false);
        let git_init = command.get("gitInit").and_then(Value::as_bool).unwrap_or(false);
        if git_init && use_existing {
            return Err("Sotto sets up Git only in a folder it makes. Nothing was added. Add the folder as it is, and ask a thread to set up Git there.".into());
        }
        let target = match command.get("path").and_then(Value::as_str).filter(|path| !path.is_empty()) {
            Some(path) => PathBuf::from(path),
            None if !self.configuration.projects_directory.is_empty() => Path::new(&self.configuration.projects_directory).join(title),
            None => PathBuf::new(),
        };
        if !target.is_absolute() {
            return Err("Choose an absolute project folder or configure a default projects directory.".into());
        }
        let dir = resolved_path(&target);
        let path = dir.to_string_lossy().into_owned();
        let existing = match std::fs::metadata(&dir) {
            Ok(meta) => Some(meta),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => return Err(err.to_string()),
        };
        if existing.as_ref().is_some_and(|meta| !meta.is_dir()) {
            return Err("A file with that name is already there. Nothing was added. Choose another name.".into());
        }
        if existing.is_some() && !use_existing {
            return Err("That folder already exists. Nothing was added. Choose another folder, or add this one with Add project to use it as it is.".into());
        }
        if use_existing && existing.is_none() {
            return Err("That folder no longer exists. Nothing was added. Choose another folder.".into());
        }
        if use_existing {
            let key = folder_key(&path);
            let known = self.projects.iter().find(|p| folder_key(&p.path) == key && p.provider_id.as_deref().is_none_or(|id| id == provider));
            if let Some(known) = known.map(|p| (p.id.clone(), p.title.clone())) {
                self.active_project_id = Some(known.0);
                self.active_thread_id = None;
                self.notice = format!("Opened {}.", known.1);
                return Ok(());
            }
        }
        let dir = dir.as_path();
        let first_made = if existing.is_none() { make_folder(dir).map_err(|err| err.to_string())? } else { None };
        // A folder that appeared after the look above is not Sotto's, so Git is never set up in it.
        if git_init && first_made.is_none() {
            return Err("That folder already exists. Nothing was added. Choose another folder, or add this one with Add project to use it as it is.".into());
        }
        if git_init {
            let opts = crate::cli_lookup::CliLookupOptions::from_process_env();
            let mut cmd = match crate::cli_lookup::resolve_tool_cli("git", &opts) {
                Some(res) => {
                    let mut c = Command::new(&res.executable);
                    res.apply_std(&mut c);
                    c
                }
                None => Command::new("git"),
            };
            let status = cmd.args(["init"]).current_dir(dir).output();
            let ok = status.is_ok_and(|o| o.status.success());
            if !ok {
                return Err(if first_made.as_deref().is_some_and(|first| take_back_folder(dir, first)) {
                    "Git could not be set up in the new folder. Nothing was added, and the folder was removed. Try again, or make the project without Git."
                } else {
                    "Git could not be set up in the new folder. Nothing was added, and the folder was kept because something else is in it. Add it as it is, or choose another folder."
                }
                .into());
            }
        }
        let id = Uuid::new_v4().to_string();
        let project = AgentProject {
            id: id.clone(),
            title: title.to_string(),
            path: path.clone(),
            host_id: Some(self.host_id.clone()),
            provider_id: Some(provider),
            workspace_settled_at: None,
            extra: Map::new(),
        };
        self.projects.push(project);
        self.active_project_id = Some(id);
        self.active_thread_id = None;
        self.notice = format!("Created {title} in {path}.");
        self.save_workspace();
        Ok(())
    }

    /// Adds an existing folder as a project (reusing an existing project at the same path) for `project-setup` (#1690),
    /// matching Node's `addProjectForPlacement` / `create-project` (`control.ts:724-750, 4777-4828`).
    fn add_project_for_setup(&mut self, title: &str, path: &str) -> Result<String, String> {
        let provider = self.configuration.provider.clone();
        if !self.host_connected() {
            return Err(NO_PROVIDER_ON_HOST.into());
        }
        let status = self.provider_statuses.get(&provider);
        if status.is_some_and(|status| status.connection != "connected") {
            return Err(format!("Connect {} before creating a project.", provider_label(&provider)));
        }
        let host_projects = || self.provider_statuses.values().any(|s| s.connection == "connected" && s.capabilities.projects);
        if !status.map_or_else(host_projects, |status| status.capabilities.projects) {
            return Err("This provider does not support creating projects.".into());
        }
        if title.trim().is_empty() || !usable_folder_name(title) {
            return Err("Choose a project name that can be used as a folder name.".into());
        }
        let target = PathBuf::from(path);
        if !target.is_absolute() {
            return Err("Choose an absolute project folder or configure a default projects directory.".into());
        }
        let dir = resolved_path(&target);
        let resolved = dir.to_string_lossy().into_owned();
        match std::fs::metadata(&dir) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return Err("A file with that name is already there. Nothing was added. Choose another name.".into()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Err("That folder no longer exists. Nothing was added. Choose another folder.".into());
            }
            Err(err) => return Err(err.to_string()),
        }
        let key = folder_key(&resolved);
        if let Some(existing) = self
            .projects
            .iter()
            .find(|p| folder_key(&p.path) == key && p.provider_id.as_deref().is_none_or(|id| id == provider))
        {
            return Ok(existing.id.clone());
        }
        let id = Uuid::new_v4().to_string();
        let project = AgentProject {
            id: id.clone(),
            title: title.to_string(),
            path: resolved,
            host_id: Some(self.host_id.clone()),
            provider_id: Some(provider),
            workspace_settled_at: None,
            extra: Map::new(),
        };
        self.projects.push(project);
        self.save_workspace();
        self.shell_dirty = true;
        self.flush_dirty();
        Ok(id)
    }

    /// Why a thread's settings may not change, in Node's words and order (`configure-thread` and `validateThreadOptions`).
    /// This host's catalog offers no speed but standard, so any other speed is refused as a model without it refuses it.
    fn configure_refusal(&self, client: &ClientContext, command: &Map<String, Value>) -> Result<(), String> {
        if !self.host_connected() {
            return Err(NO_PROVIDER_ON_HOST.into());
        }
        let given = |key: &str| command.get(key).filter(|value| !value.is_null());
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default();
        let thread = self.threads.iter().find(|t| t.id == thread_id).ok_or(NO_THREAD)?;
        let started = session_started(thread);
        if started && !self.provider_offers(thread, |c| c.configure_thread == Some(true)) {
            return Err("This provider does not support changing thread settings.".into());
        }
        if thread.status == "running" || !thread.requests.is_empty() {
            return Err("Wait for this thread to finish and answer its pending requests before changing settings.".into());
        }
        let model_id = given("modelId").and_then(Value::as_str);
        let model = resolve_model(&self.models, model_id.unwrap_or(&thread.model_id));
        // A session Sotto never saw start, as a first send that failed leaves, cannot move either.
        let has_session = started || self.providers.get(&thread.provider_id).is_some_and(|a| a.session_mode(thread_id, false, None) != SessionMode::NoSession);
        if has_session && model_id.is_some() && !thread.provider_id.is_empty() && model.is_none_or(|m| m.provider_id != thread.provider_id) {
            return Err("Choose a model from this thread provider. Existing sessions cannot move between providers.".into());
        }
        let Some(model) = model.filter(|m| m.ready) else {
            return Err("That model or account is unavailable. Choose a ready model; Sotto will not switch your account.".into());
        };
        if crate::owlets::is_owlet_thread(&thread.extra)
            && !crate::owlets::owlet_provider_allowed(Some(&model.provider_id))
        {
            return Err(crate::owlets::OWLET_REFUSAL_PROVIDER.into());
        }
        let offers = |list: &Option<Vec<String>>, wanted: &str| list.as_ref().is_some_and(|list| list.iter().any(|item| item == wanted));
        if let Some(effort) = given("reasoningEffort").and_then(Value::as_str) {
            if !offers(&model.reasoning_efforts, effort) {
                return Err("That reasoning level is not supported by this model.".into());
            }
        }
        let runtime_mode = given("runtimeMode").and_then(Value::as_str);
        let provider_mode = given("providerMode").and_then(Value::as_str);
        let mode_of = |id: &str| model.provider_modes.as_ref().and_then(|modes| modes.iter().find(|mode| mode.get("id").and_then(Value::as_str) == Some(id)));
        if runtime_mode.is_some_and(|mode| !offers(&model.runtime_modes, mode)) || provider_mode.is_some_and(|mode| mode_of(mode).is_none()) {
            return Err("That permission mode is not supported by this provider.".into());
        }
        let speed = match command.get("speed") {
            Some(speed) => speed.as_str(),
            None => (command.get("fastMode") == Some(&Value::Bool(true))).then_some("fast"),
        };
        if let Some(speed) = speed.filter(|_| command.contains_key("speed") || model_id.is_none()) {
            return Err(if speed == "fast" { "This model does not offer fast mode." } else { "This model does not offer ultrafast speed." }.into());
        }
        // A mode that lets the agent act without asking is a grant only a client that may answer can give (ADR-0004). The
        // remote command check refuses a remote client's first, as Node's socket server does; this is Node's own
        // `guardThreadPermission`, kept for every other way a command reaches the coordinator.
        let grants = runtime_mode.is_some_and(|mode| mode != "approval-required")
            || provider_mode.is_some_and(|mode| mode_of(mode).and_then(|m| m.get("allows")).and_then(Value::as_str) != Some("nothing"));
        if grants && !client.may_answer {
            return Err(REMOTE_PERMISSION_DENIED.into());
        }
        // A change of mode its session would not follow is refused whole, whatever else the command changes (#2973). The
        // session is the chosen model's provider's: the thread's own has none by here where the two differ.
        // Where its adapter knows the mode it runs in, that one alone may be chosen, which puts right a thread that shows another.
        let changes = |wanted: Option<&str>, has: Option<&str>| wanted.is_some_and(|mode| has != Some(mode));
        let saved = thread.runtime_mode.as_deref();
        let session = self.providers.get(&model.provider_id).map(|a| (a.name(), a.session_mode(thread_id, started, saved)));
        if let Some((provider, SessionMode::Keeps { runs_in, instead })) = session {
            if changes(runtime_mode, runs_in.as_deref().or(saved)) || changes(provider_mode, thread.provider_mode.as_deref()) {
                return Err(format!("{provider}’s permission mode can’t change on this host once a thread has started. Nothing was changed. {instead}"));
            }
        }
        // The composer's send is on another lane and names the settings the thread had when it left, so none change under
        // it. Node's dispatch asks this last, of any settings.
        if self.in_flight_sends.contains_key(thread_id) {
            return Err(EARLIER_ACTION_UNKNOWN.into());
        }
        Ok(())
    }

    fn cmd_create_thread(
        &mut self,
        command: &Map<String, Value>,
        preserve_selection: bool,
        from_move: bool,
    ) -> Result<(), CoordinatorError> {
        let Some(project_id) = command.get("projectId").and_then(Value::as_str) else {
            return Err(CoordinatorError::invalid("Thread projectId is required."));
        };
        let Some(project) = self.projects.iter().find(|p| p.id == project_id).cloned() else {
            return Err(CoordinatorError::invalid("Unknown project."));
        };
        let model_id = command
            .get("modelId")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .unwrap_or_default();
        let provider_id = parse_public_provider_entity_id(&model_id)
            .map(|(prov, _, _)| prov.to_string())
            .or_else(|| project.provider_id.clone())
            .unwrap_or_else(|| self.configuration.provider.clone());
        let explicit_thread_id = command.get("threadId").and_then(Value::as_str);
        if let Some(tid) = explicit_thread_id {
            if self.threads.iter().any(|t| t.id == tid) {
                return Err(CoordinatorError::invalid(
                    "This thread already exists. Select it instead of creating it again.",
                ));
            }
        }
        let thread_id = explicit_thread_id
            .map(ToString::to_string)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let title = command
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("New thread")
            .to_string();
        let title_source = command
            .get("titleSource")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let runtime_mode = command
            .get("runtimeMode")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let reasoning_effort = command
            .get("reasoningEffort")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let speed = command
            .get("speed")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let provider_mode = command
            .get("providerMode")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let working_copy = command
            .get("workingCopy")
            .and_then(Value::as_str)
            .unwrap_or("shared")
            .to_string();
        let base_branch = command
            .get("baseBranch")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(ref base) = base_branch {
            if !crate::ops::is_valid_git_base_ref(base) {
                return Err(CoordinatorError::invalid("Invalid base branch name."));
            }
        }
        let start_from_origin = command
            .get("startFromOrigin")
            .and_then(Value::as_bool);
        let existing_worktree_path = command
            .get("existingWorktreePath")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let start_from_move = command
            .get("startFromMove")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let has_made_from = command.get("madeFrom").is_some_and(|v| !v.is_null());
        if start_from_move.is_some()
            && (!from_move
                || working_copy == "shared"
                || existing_worktree_path.is_some()
                || base_branch.is_some())
            || (has_made_from && start_from_move.is_none())
        {
            return Err(CoordinatorError::invalid(
                "A thread starts from a moved branch only in a new worktree that Watcher or a delegation makes. Nothing was made.",
            ));
        }
        if from_move {
            let Some(resolved) = crate::thread_moves::resolve_model(&self.models, &model_id) else {
                return Err(CoordinatorError::invalid(
                    crate::thread_moves::WORD_MODEL_UNAVAILABLE,
                ));
            };
            if !resolved.ready {
                return Err(CoordinatorError::invalid(
                    crate::thread_moves::WORD_MODEL_UNAVAILABLE,
                ));
            }
            if let Some(ref effort) = reasoning_effort {
                let supported = resolved
                    .reasoning_efforts
                    .as_ref()
                    .is_some_and(|efforts| efforts.iter().any(|e| e == effort));
                if !supported {
                    return Err(CoordinatorError::invalid(
                        "That reasoning effort is not offered by the selected model.",
                    ));
                }
            }
            if let Some(ref rm) = runtime_mode {
                let supported = resolved
                    .runtime_modes
                    .as_ref()
                    .is_some_and(|modes| modes.iter().any(|m| m == rm));
                if !supported {
                    return Err(CoordinatorError::invalid(
                        "That permission mode is not offered by the selected model.",
                    ));
                }
            }
            if let Some(ref pm) = provider_mode {
                let supported = resolved.provider_modes.as_ref().is_some_and(|modes| {
                    modes
                        .iter()
                        .any(|m| m.get("id").and_then(Value::as_str) == Some(pm.as_str()))
                });
                if !supported {
                    return Err(CoordinatorError::invalid(
                        "That provider permission mode is not offered by the selected model.",
                    ));
                }
            }
        }
        // A thread made in a provider's own setting shows the runtime mode that setting allows, whatever runtime mode the
        // command also named, as Node's Devin adapter projects it: a thread never shows narrower than it runs.
        let runtime_mode = created_runtime_mode(&self.models, &provider_id, &model_id, provider_mode.as_deref(), runtime_mode);

        let (worktree, working_directory) = if let Some(move_id) = start_from_move {
            if !crate::branch_moves::is_valid_lowercase_uuid(&move_id) {
                return Err(CoordinatorError::invalid(MOVED_WORKTREE_NOT_MOVED));
            }
            let Some(incoming_ref) = crate::bring_back::moved_branch_ref(&project.path, &move_id)
            else {
                return Err(CoordinatorError::invalid(MOVED_WORKTREE_NOT_IN_PROJECT));
            };
            let mut extra = Map::new();
            extra.insert("incomingRef".into(), Value::String(incoming_ref));
            (
                AgentThreadWorktree {
                    extra,
                    mode: "independent".into(),
                    status: "pending".into(),
                    path: None,
                    repository_root: None,
                    branch: None,
                    base_branch: None,
                    start_from_origin: None,
                    existing_worktree_path: None,
                    reused: None,
                    temporary_branch: None,
                    error: None,
                    git: None,
                },
                None,
            )
        } else if working_copy == "independent" {
            if let Some(existing) = existing_worktree_path {
                // A draft pointed at a worktree that exists waits for its first send to take it, with that worktree's
                // branch when the project offers it, so the toolbar can name it, as Node's `selectedWorkingCopy` records it.
                // Until then it has no folder of its own, so its working copy may still be chosen again.
                let selection = crate::worktree_reclaim::WorkingCopySelection {
                    shared: false,
                    base_branch,
                    start_from_origin,
                    existing_worktree_path: Some(existing),
                };
                let record = crate::worktree_reclaim::selected_working_copy(&self.data_directory, &project.path, &selection).map_err(CoordinatorError::invalid)?;
                (record, None)
            } else {
                // Separate worktree is allocated on first send (AGENTS.md / ADR-0014),
                // never silently reusing the shared checkout.
                (
                    AgentThreadWorktree {
                        extra: Map::new(),
                        mode: "independent".into(),
                        status: "pending".into(),
                        path: None,
                        repository_root: None,
                        branch: None,
                        base_branch,
                        start_from_origin,
                        existing_worktree_path: None,
                        reused: None,
                        temporary_branch: None,
                        error: None,
                        git: None,
                    },
                    None,
                )
            }
        } else {
            (
                AgentThreadWorktree {
                    extra: Map::new(),
                    mode: "shared".into(),
                    status: "ready".into(),
                    path: Some(project.path.clone()),
                    repository_root: None,
                    branch: None,
                    base_branch: None,
                    start_from_origin: None,
                    existing_worktree_path: None,
                    reused: None,
                    temporary_branch: None,
                    error: None,
                    git: None,
                },
                Some(project.path.clone()),
            )
        };

        let now = now_iso();
        let thread = AgentThread {
            id: thread_id.clone(),
            project_id: project.id.clone(),
            provider_id: provider_id.clone(),
            title,
            title_source,
            kind: Some("project".into()),
            status: "idle".into(),
            model_id,
            reasoning_effort,
            speed,
            runtime_mode,
            provider_mode,
            native_session_started: false,
            created_at: now.clone(),
            updated_at: now.clone(),
            settled_at: None,
            workspace_settled_at: None,
            delegated_by: None,
            working_directory,
            last_user_message_id: None,
            last_turn: None,
            messages: Vec::new(),
            requests: Vec::new(),
            activities: Vec::new(),
            summary: summarize_thread(&[], &[], "idle"),
            worktree: Some(worktree),
            extra: Map::new(),
        };
        self.thread_bindings
            .entry(thread_id.clone())
            .or_insert_with(|| ThreadBindingRecord {
                thread_id: thread_id.clone(),
                provider: provider_id,
                session_id: thread_id.clone(),
                project_id: project.id,
                created_at: now,
            });
        self.threads.push(thread);
        let detail = AgentThreadDetail {
            thread_id: thread_id.clone(),
            revision: 1,
            messages: Vec::new(),
            activities: Vec::new(),
            earlier_available: None, earlier_steps: None,
        };
        self.details.insert(thread_id.clone(), detail);
        if !preserve_selection {
            self.active_thread_id = Some(thread_id);
        }
        self.save_workspace();
        Ok(())
    }

    fn cmd_rename_thread(&mut self, command: &Map<String, Value>) -> Result<(), CoordinatorError> {
        let Some(tid) = command.get("threadId").and_then(Value::as_str) else {
            return Err(CoordinatorError::invalid("threadId is required."));
        };
        let Some(title) = command.get("title").and_then(Value::as_str) else {
            return Err(CoordinatorError::invalid("title is required."));
        };
        let Some(thread) = self.threads.iter_mut().find(|t| t.id == tid) else {
            return Err(CoordinatorError::invalid("Unknown thread."));
        };
        thread.title = title.to_string();
        thread.title_source = Some("user".into());
        thread.updated_at = now_iso();
        self.save_workspace();
        Ok(())
    }

    /// Whether something is queued or on its way for a thread, or an action of its has an unknown result, as Node's
    /// clearing asks `hasPendingThreadWork` and its outbox: a prompt in its queue other than a wake-up still waiting, a
    /// delivery not yet confirmed, or a send on its way. After a switch from Node, its own outbox and deliveries are in
    /// the agents.json records this host carries as they were, and count as Node counts them: any outbox item of the
    /// thread's, and any delivery the user has not released (`setAside` with `updatesResumed`) that is unconfirmed,
    /// queued or submitting, or set aside with its updates still held.
    fn pending_thread_work(&self, thread_id: &str) -> bool {
        let named = |item: &Value| item.get("threadId").and_then(Value::as_str) == Some(thread_id);
        let flag = |item: &Value, key: &str| item.get(key) == Some(&Value::Bool(true));
        let node_list = |key: &str| self.agents_json_extra.get(key).and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
        let node_delivery_pending = |item: &Value| {
            let released = flag(item, "setAside") && flag(item, "updatesResumed");
            let held = flag(item, "setAside") && !flag(item, "updatesResumed");
            !released && (matches!(item.get("status").and_then(Value::as_str), Some("uncertain" | "queued" | "submitting")) || held)
        };
        self.followups.holds_prompts(thread_id)
            || self.deliveries.iter().any(|d| d.thread_id == thread_id && matches!(d.status.as_str(), "uncertain" | "queued" | "submitting"))
            || self.in_flight_sends.contains_key(thread_id)
            || node_list("outbox").iter().any(named)
            || node_list("deliveries").iter().any(|item| named(item) && node_delivery_pending(item))
    }

    /// Why the coordinator keeps this thread back from deleting now, or `None` (ADR-0140 decision 3), as Node's
    /// `clearHold`: what Watcher watches is asked once for the check.
    fn clear_hold(&self, thread_id: &str) -> Option<KeptReason> {
        let watched: HashSet<String> = self.watched_threads.as_ref().map(|source| source().into_iter().collect()).unwrap_or_default();
        let pending = |id: &str| self.pending_thread_work(id);
        let facts = ClearFacts { threads: &self.threads, projects: &self.projects, pending: &pending, watched: &watched };
        clear_hold(self.threads.iter().find(|t| t.id == thread_id), &facts)
    }

    /// Every other thread's folder, as Node's `checkoutIsUnreferenced` names it to ask whether it works in a checkout: its
    /// working folder, its worktree's, the one it reused, or its project's, and `None` for one with no folder at all. A
    /// thread whose folder Sotto removed works nowhere. Node also passes over a thread whose own worktree is not made yet
    /// when its record says its session never started; this host passes over none of them, which can only keep a folder
    /// that Node would remove.
    fn other_thread_folders(&self, thread_id: &str) -> Vec<Option<String>> {
        self.threads
            .iter()
            .filter(|other| other.id != thread_id)
            .filter(|other| !other.worktree.as_ref().is_some_and(AgentThreadWorktree::reclaimed))
            .map(|other| {
                other
                    .working_directory
                    .clone()
                    .or_else(|| other.worktree.as_ref().and_then(|w| w.path.clone().or_else(|| w.existing_worktree_path.clone())))
                    .or_else(|| self.projects.iter().find(|p| p.id == other.project_id).map(|p| p.path.clone()))
            })
            .collect()
    }

    /// Answers `preview-delete-thread` with the host's state, `error: null` and what deleting would do, as Node's
    /// `clearCommand` answers it: why the thread is kept, or null, and its own worktree folder's facts when it has one to
    /// remove.
    fn answer_delete_preview(&mut self, client: &ClientContext, thread_id: &str, kept: Option<KeptReason>, reply: oneshot::Sender<Result<Value, CoordinatorError>>) {
        let _ = reply.send(Ok(self.delete_preview_shell(client, thread_id, kept, None)));
    }

    fn delete_preview_shell(&self, client: &ClientContext, thread_id: &str, kept: Option<KeptReason>, worktree: Option<Value>) -> Value {
        let mut shell = self.build_shell(client.may_answer);
        if let Some(obj) = shell.as_object_mut() {
            obj.insert("error".into(), Value::Null);
            obj.insert("threadDeletePreview".into(), json!({ "threadId": thread_id, "kept": kept.map(KeptReason::code), "worktree": worktree.unwrap_or(Value::Null) }));
        }
        shell
    }

    /// What deleting a thread would do, checked in its lane, as Node's `previewThreadDeletion`: a thread the host does not
    /// hold is hidden; otherwise what the workspace keeps it for, and, for a thread with its own worktree folder, what the
    /// folder keeps it for and the folder's facts, read off the coordinator's thread.
    fn cmd_preview_delete_thread(&mut self, lane: Option<String>, client: ClientContext, command: &Map<String, Value>, reply: oneshot::Sender<Result<Value, CoordinatorError>>) {
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default().to_string();
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            self.release_lane(&lane);
            self.answer_delete_preview(&client, &thread_id, Some(KeptReason::Hidden), reply);
            return self.drain_lane(lane);
        };
        let held = deletion_hold(thread);
        let Some(worktree) = own_worktree(thread).and(thread.worktree.clone()) else {
            self.release_lane(&lane);
            self.answer_delete_preview(&client, &thread_id, held, reply);
            return self.drain_lane(lane);
        };
        let others = self.other_thread_folders(&thread_id);
        let self_tx = self.self_tx.clone();
        tokio::task::spawn_blocking(move || {
            let folder = worktree.path.clone().unwrap_or_default();
            let (reason, facts) = crate::worktree_reclaim::worktree_deletion_hold(&worktree, crate::worktree_reclaim::owns_checkout_alone(&folder, &others));
            let outcome = AsyncCommandOutcome::DeletePreview { thread_id, kept: held.or(reason), worktree: facts.map(|facts| facts.to_json()) };
            let _ = self_tx.send(ActorMessage::AsyncCommandDone { lane, client, outcome: Box::new(outcome), reply });
        });
    }

    /// Whether the user's last choice of this thread's permission mode has no result yet: its provider is taking it, or it
    /// waits in the thread's lane. A prompt in the lane goes in its turn; the composer's, on the global lane, asks this.
    fn permission_changing(&self, thread_id: &str) -> bool {
        let waits = |pending: &PendingCommand| {
            pending.command.get("type").and_then(Value::as_str) == Some("configure-thread") && changes_permission(&pending.command)
        };
        self.permission_changes.contains(thread_id) || self.thread_queues.get(thread_id).is_some_and(|queue| queue.iter().any(waits))
    }

    /// Ends a command's own hold on its lane; another command's on the same thread stays.
    fn release_lane(&mut self, lane: &Option<String>) {
        if let Some(tid) = lane {
            self.busy_thread_ids.release(tid);
        } else {
            self.global_lane_busy = false;
        }
    }

    /// Deletes one settled thread from Delete thread…, as Node's `clearCommand` and workspace `deleteThreads` do. A thread
    /// with its own worktree folder has the folder removed first, under ADR-0041's guards and with the user's confirmations,
    /// off the coordinator's thread and in the thread's lane; then it is checked once more and erased. Its outcome is told
    /// as Node tells it: the notice on a deletion, and otherwise words on the coordinator's own answer alone, which Node's
    /// socket server does not send a paired client, so the host's error stays as it was.
    fn cmd_delete_thread(&mut self, lane: Option<String>, client: ClientContext, command: &Map<String, Value>, reply: oneshot::Sender<Result<Value, CoordinatorError>>) {
        let thread_id = match required_id(command, "threadId", THREAD_ID_MAX) {
            Ok(id) => id.to_string(),
            Err(err) => return self.finish_sync_command(lane, &client, Err(err), reply),
        };
        if !crate::thread_clearing::delete_command_shape(command) {
            let err = CoordinatorError::invalid("The confirmed worktree items must be what the folder's check listed.");
            return self.finish_sync_command(lane, &client, Err(err), reply);
        }
        let title = self.threads.iter().find(|t| t.id == thread_id).map(|t| clear_title(&t.title)).unwrap_or_default();
        self.shell_dirty = true;
        match self.delete_hold(&thread_id, &title) {
            Ok(None) => {
                self.finish_delete(&thread_id, &title);
                self.finish_sync_command(lane, &client, Ok(()), reply);
            }
            Ok(Some(worktree)) => {
                let others = self.other_thread_folders(&thread_id);
                let options = crate::worktree_reclaim::ReclaimOptions::from_command(command);
                let (self_tx, data_directory) = (self.self_tx.clone(), self.data_directory.clone());
                tokio::task::spawn_blocking(move || {
                    let (folder, result) = remove_folder_for_delete(&data_directory, &thread_id, &worktree, &others, &options, &self_tx);
                    let outcome = AsyncCommandOutcome::DeleteThread { folder, thread_id, title, result };
                    let _ = self_tx.send(ActorMessage::AsyncCommandDone { lane, client, outcome: Box::new(outcome), reply });
                });
            }
            Err(_) => self.finish_sync_command(lane, &client, Ok(()), reply),
        }
    }

    /// Erases a thread that passed every check and tells it, as Node's `clearCommand` tells a deletion.
    fn finish_delete(&mut self, thread_id: &str, title: &str) {
        if self.erase_thread(thread_id).is_ok() {
            eprintln!("[Sotto] threads-cleared 1");
            self.notice = format!("Deleted “{title}”.");
        }
    }

    /// Answers `preview-reclaim-thread-worktree` with what removing the thread's own worktree folder would take, read off
    /// the coordinator's thread in the thread's lane, as Node's `previewThreadWorktreeReclaim`. Any failure, a thread with
    /// no folder of its own included, is Node's one sentence, on this answer alone.
    fn cmd_preview_reclaim(&mut self, lane: Option<String>, client: ClientContext, command: &Map<String, Value>, reply: oneshot::Sender<Result<Value, CoordinatorError>>) {
        if !crate::worktree_reclaim::reclaim_command_shape(command) {
            return self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())), reply);
        }
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default();
        let worktree = self
            .threads
            .iter()
            .find(|t| t.id == thread_id)
            .and_then(|t| t.worktree.clone())
            .filter(|w| w.mode == "independent" && w.reused != Some(true));
        let self_tx = self.self_tx.clone();
        tokio::task::spawn_blocking(move || {
            let facts = worktree.and_then(|worktree| crate::worktree_reclaim::reclaim_facts(&worktree).ok()).map(|facts| facts.to_json());
            let outcome = AsyncCommandOutcome::ReclaimPreview { facts };
            let _ = self_tx.send(ActorMessage::AsyncCommandDone { lane, client, outcome: Box::new(outcome), reply });
        });
    }

    /// Removes a thread's own worktree folder because the user asked (ADR-0041), as Node's `reclaimThreadWorktree` and its
    /// coordinator: refused for a thread with no folder of its own, one still working or waiting on an answer, and one
    /// whose folder another thread works in; then removed under every guard of `worktree_reclaim::reclaim`, off the
    /// coordinator's thread in the thread's lane, with no Git status read starting in the folder meanwhile. The thread
    /// keeps its record and its branch keeps its commits. Settle's own request (`afterSettle`) is the host's cleanup rule's
    /// to answer, which this host does not have, so it removes nothing, as Node's rule removes nothing while it is off.
    fn cmd_reclaim_thread_worktree(&mut self, lane: Option<String>, client: ClientContext, command: &Map<String, Value>, reply: oneshot::Sender<Result<Value, CoordinatorError>>) {
        if !crate::worktree_reclaim::reclaim_command_shape(command) {
            return self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())), reply);
        }
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default().to_string();
        // As Node's command path: the error clears as the command starts, and a failure is both the error and the notice.
        self.error = None;
        if command.get("afterSettle") == Some(&Value::Bool(true)) {
            return self.finish_sync_command(lane, &client, Ok(()), reply);
        }
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            return self.refuse_sync_command(lane, &client, "This thread is not known to Sotto. Refresh and select it again.".into(), reply);
        };
        let Some(worktree) = thread.worktree.clone().filter(|w| w.mode == "independent" && w.path.is_some() && w.reused != Some(true)) else {
            return self.refuse_sync_command(lane, &client, "This thread has no worktree of its own to remove.".into(), reply);
        };
        if worktree.reclaimed() {
            self.notice = RECLAIMED_NOTICE.into();
            return self.finish_sync_command(lane, &client, Ok(()), reply);
        }
        if thread.status == "running" || !thread.requests.is_empty() || self.in_flight_sends.contains_key(&thread_id) {
            let words = "This thread is still working. Wait for it to finish and answer its requests before removing its folder.";
            return self.refuse_sync_command(lane, &client, words.into(), reply);
        }
        let others = self.other_thread_folders(&thread_id);
        let folder = worktree.path.clone().unwrap_or_default();
        let options = crate::worktree_reclaim::ReclaimOptions::from_command(command);
        let (self_tx, data_directory) = (self.self_tx.clone(), self.data_directory.clone());
        tokio::task::spawn_blocking(move || {
            let mut held = None;
            let result = if !crate::worktree_reclaim::owns_checkout_alone(&folder, &others) {
                Err("Another thread works in this folder too, so it stays.".to_string())
            } else if let Err(words) = hold_checkout_removal(&self_tx, &thread_id, &folder) {
                Err(words)
            } else if hold_folder(&self_tx, &thread_id, &folder, false).is_none() {
                Err(RECLAIM_STOPPED.to_string())
            } else {
                held = Some(folder);
                crate::worktree_reclaim::reclaim(&data_directory, &worktree, &options)
            };
            let outcome = AsyncCommandOutcome::Reclaim { folder: held, thread_id, result };
            let _ = self_tx.send(ActorMessage::AsyncCommandDone { lane, client, outcome: Box::new(outcome), reply });
        });
    }

    /// Refresh and Retry of a thread's working copy, as Node's `updateThreadWorktree` and its coordinator: off the
    /// coordinator's thread in the thread's lane, with no Git status read starting in a thread's own worktree folder
    /// meanwhile, a deleted folder is put back on its recorded branch, a removal Sotto started is finished, and the record is
    /// read again with Git; then the folder's status is read. A thread whose worktree is not made yet has nothing to read.
    /// Retry of a worktree whose setup failed before the thread's first send sets it up again: this host makes a thread's
    /// worktree at its first send, so the record goes back to waiting for that. The window's own refresh (`background`) differs from the user's only
    /// in how it asks GitHub, which this host's refresh does not.
    fn cmd_update_thread_worktree(&mut self, lane: Option<String>, client: ClientContext, command: &Map<String, Value>, reply: oneshot::Sender<Result<Value, CoordinatorError>>) {
        if let Err(err) = working_copy_command_shape(command) {
            return self.finish_sync_command(lane, &client, Err(err), reply);
        }
        self.error = None;
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default().to_string();
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            return self.refuse_sync_command(lane, &client, UNKNOWN_THREAD.into(), reply);
        };
        let Some(worktree) = thread.worktree.clone() else {
            return self.finish_sync_command(lane, &client, Ok(()), reply);
        };
        let retry = command.get("type").and_then(Value::as_str) == Some("retry-thread-worktree");
        if retry && !thread.native_session_started && worktree.status == "error" && worktree.path.is_none() {
            if let Some(record) = self.threads.iter_mut().find(|t| t.id == thread_id).and_then(|t| t.worktree.as_mut()) {
                record.status = "pending".into();
                record.error = None;
            }
            self.save_workspace();
            self.shell_dirty = true;
            return self.finish_sync_command(lane, &client, Ok(()), reply);
        }
        let Some(folder) = worktree.path.clone() else {
            return self.finish_sync_command(lane, &client, Ok(()), reply);
        };
        let project = self.projects.iter().find(|p| p.id == thread.project_id).map(|p| p.path.clone()).unwrap_or_default();
        let (self_tx, data_directory) = (self.self_tx.clone(), self.data_directory.clone());
        // A project checkout other threads share is only read here, so it is not held from them.
        let own = worktree.mode == "independent";
        tokio::task::spawn_blocking(move || {
            let folder = Some(folder).filter(|folder| own && hold_folder(&self_tx, &thread_id, folder, false).is_some());
            let record = crate::worktree_reclaim::read_working_copy(&data_directory, &crate::worktree_reclaim::with_repository(&worktree, &project));
            let outcome = AsyncCommandOutcome::WorktreeRead { folder, thread_id, record };
            let _ = self_tx.send(ActorMessage::AsyncCommandDone { lane, client, outcome: Box::new(outcome), reply });
        });
    }

    /// Restore branch, as Node's `restoreThreadBranch` and its coordinator, in the thread's lane: refused while the thread
    /// waits on an answer or works, then, off the coordinator's thread, while anything holds its checkout or any thread
    /// that works in it is busy, in Node's words and order (`acquireCheckoutMutationInFolder`). With the checkout held, so
    /// no send goes to a thread in it, and its folder held, the checkout goes back to the branch of the thread's last send.
    /// Uncommitted work on another branch moves only with the user's answer (`withUncommittedChanges`).
    fn cmd_restore_thread_branch(&mut self, lane: Option<String>, client: ClientContext, command: &Map<String, Value>, reply: oneshot::Sender<Result<Value, CoordinatorError>>) {
        if let Err(err) = working_copy_command_shape(command) {
            return self.finish_sync_command(lane, &client, Err(err), reply);
        }
        self.error = None;
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default().to_string();
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            return self.refuse_sync_command(lane, &client, UNKNOWN_THREAD.into(), reply);
        };
        if let Some(holder) = own_checkout_holder(thread) {
            return self.refuse_sync_command(lane, &client, holder.change_refused(), reply);
        }
        let checkout = self.checkout_folder(thread);
        let candidates = self.checkout_candidates(&thread_id);
        let worktree = thread.worktree.clone();
        let with_uncommitted_changes = command.get("withUncommittedChanges") == Some(&Value::Bool(true));
        let project = self.projects.iter().find(|p| p.id == thread.project_id).map(|p| p.path.clone()).unwrap_or_default();
        let (self_tx, data_directory) = (self.self_tx.clone(), self.data_directory.clone());
        tokio::task::spawn_blocking(move || {
            let held = crate::worktree_reclaim::threads_in_checkout(&checkout, &candidates)
                .and_then(|(key, sharing)| hold_checkout(&self_tx, &thread_id, &checkout, key, sharing).map_err(|refused| refused.words));
            let checkout_held = held.is_ok();
            let (folder, result) = match (held, worktree) {
                (Err(words), _) => (None, Err((words, None))),
                (Ok(()), None) => (None, Err((crate::worktree_reclaim::NO_CHECKOUT_TO_SWITCH.to_string(), None))),
                (Ok(()), Some(worktree)) => {
                    let folder = worktree.path.clone().filter(|folder| hold_folder(&self_tx, &thread_id, folder, false).is_some());
                    let filled = crate::worktree_reclaim::with_repository(&worktree, &project);
                    (folder, crate::worktree_reclaim::restore_thread_branch(&data_directory, &filled, with_uncommitted_changes))
                }
            };
            let outcome = AsyncCommandOutcome::BranchRestore { folder, checkout_held, thread_id, result };
            let _ = self_tx.send(ActorMessage::AsyncCommandDone { lane, client, outcome: Box::new(outcome), reply });
        });
    }

    /// Pull, Switch branch and Initialize Git, as Node's `gitCommand` and its workspace's `pullThreadBranch`,
    /// `switchThreadBranch` and `initThreadRepository`, in the thread's lane: refused for a thread Sotto does not show, then,
    /// as Node's `acquireCheckoutMutation`, while the thread waits on an answer or works. Then, off the coordinator's thread,
    /// while anything holds its checkout or any thread that works in it is busy, in Node's words and order. With the
    /// checkout held, so no send goes to a thread in it, and its folder held, the folder is put back and read as Node's
    /// `threadWorkingDirectory` reads it, and Git runs there (`crate::git_local`). A refusal because something holds the
    /// checkout names the thread that holds it on this reply alone (`checkoutHold`, #1823).
    fn cmd_local_git(&mut self, lane: Option<String>, client: ClientContext, command: &Map<String, Value>, reply: oneshot::Sender<Result<Value, CoordinatorError>>) {
        let Some(git) = crate::git_local::LocalGitCommand::from_command(command) else {
            return self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())), reply);
        };
        self.error = None;
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default().to_string();
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            return self.refuse_git_command(lane, &client, SELECT_AVAILABLE_THREAD.to_string().into(), reply);
        };
        // The checkout a change holds, as Node's `threadCheckoutFolder` names it: a thread's own worktree's recorded folder,
        // even one Sotto removed, which a Git command puts back; otherwise its repository's folder. Read before the
        // thread's own holders, as Node reads it first.
        let checkout = match thread.worktree.as_ref() {
            Some(wt) if wt.mode == "independent" && wt.path.is_some() => wt.path.clone().unwrap_or_default(),
            _ => self.checkout_folder(thread),
        };
        if checkout.is_empty() {
            return self.refuse_git_command(lane, &client, NO_GIT_FOLDER.to_string().into(), reply);
        }
        if let Some(holder) = own_checkout_holder(thread) {
            return self.refuse_git_command(lane, &client, holder.refused(Some(&thread_id)), reply);
        }
        let candidates = self.checkout_candidates(&thread_id);
        let project_path = self.projects.iter().find(|p| p.id == thread.project_id).map(|p| p.path.clone()).unwrap_or_default();
        let working = crate::git_local::ThreadFolder {
            worktree: thread.worktree.clone(),
            working_directory: thread.working_directory.clone(),
            project_path,
            started: session_started(thread),
        };
        let (self_tx, data_directory) = (self.self_tx.clone(), self.data_directory.clone());
        tokio::task::spawn_blocking(move || {
            struct LocalGitGuard {
                self_tx: mpsc::UnboundedSender<ActorMessage>,
                lane: Option<String>,
                client: Option<ClientContext>,
                reply: Option<oneshot::Sender<Result<Value, CoordinatorError>>>,
                thread_id: String,
                folder: Option<String>,
                checkout_held: bool,
            }
            impl Drop for LocalGitGuard {
                fn drop(&mut self) {
                    if let (Some(client), Some(reply)) = (self.client.take(), self.reply.take()) {
                        let outcome = AsyncCommandOutcome::LocalGit {
                            folder: self.folder.take(),
                            checkout_held: self.checkout_held,
                            thread_id: self.thread_id.clone(),
                            record: None,
                            result: Err(ChangeRefused::from("The Git command stopped unexpectedly.".to_string())),
                        };
                        let _ = self.self_tx.send(ActorMessage::AsyncCommandDone {
                            lane: self.lane.take(),
                            client,
                            outcome: Box::new(outcome),
                            reply,
                        });
                    }
                }
            }
            let mut guard = LocalGitGuard {
                self_tx: self_tx.clone(),
                lane,
                client: Some(client),
                reply: Some(reply),
                thread_id: thread_id.clone(),
                folder: None,
                checkout_held: false,
            };
            let held = crate::worktree_reclaim::threads_in_checkout(&checkout, &candidates)
                .map_err(ChangeRefused::from)
                .and_then(|(key, sharing)| hold_checkout(&self_tx, &thread_id, &checkout, key, sharing));
            guard.checkout_held = held.is_ok();
            let (record, result) = match held {
                Err(refused) => (None, Err(refused)),
                Ok(()) => {
                    guard.folder = working.worktree.as_ref().and_then(|wt| wt.path.clone()).filter(|folder| hold_folder(&self_tx, &thread_id, folder, false).is_some());
                    let (mut record, result) = crate::git_local::run(&data_directory, &working, &git);
                    // The folder's status as Git left it, read before the reply, as Node's `followGitChange` awaits it.
                    if result.is_ok() {
                        crate::ops::invalidate_refs_cache(&checkout);
                        let read = record.clone().or_else(|| working.worktree.clone()).filter(|wt| wt.status == "ready" && !wt.reclaimed());
                        if let Some(mut wt) = read {
                            if let Some(path) = wt.path.clone() {
                                wt.git = Some(probe_git_worktree(&path));
                                record = Some(wt);
                            }
                        }
                    }
                    (record, result.map_err(ChangeRefused::from))
                }
            };
            if let (Some(client), Some(reply)) = (guard.client.take(), guard.reply.take()) {
                let outcome = AsyncCommandOutcome::LocalGit {
                    folder: guard.folder.take(),
                    checkout_held: guard.checkout_held,
                    thread_id,
                    record,
                    result,
                };
                let _ = guard.self_tx.send(ActorMessage::AsyncCommandDone {
                    lane: guard.lane.take(),
                    client,
                    outcome: Box::new(outcome),
                    reply,
                });
            }
        });
    }

    /// Runs `bring-changes-back` (#1030, ADR-0027) in the thread's lane with both the thread's checkout and
    /// (for local bring-back) the target branch's checkout held, storing the transient outcome or merge-commit
    /// question on the thread's `bringBack` (or `broughtBack` for `away`) without saving it to `workspace.json`.
    fn cmd_bring_changes_back(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let Some(cmd) = crate::bring_back::BringBackCommand::from_command(command) else {
            return self.finish_sync_command(
                lane,
                &client,
                Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())),
                reply,
            );
        };
        self.error = None;
        let thread_id = cmd.thread_id.clone();
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            return self.refuse_git_command(lane, &client, SELECT_AVAILABLE_THREAD.to_string().into(), reply);
        };
        let checkout = match thread.worktree.as_ref() {
            Some(wt) if wt.mode == "independent" && wt.path.is_some() => wt.path.clone().unwrap_or_default(),
            _ => self.checkout_folder(thread),
        };
        let project_path = self
            .projects
            .iter()
            .find(|p| p.id == thread.project_id)
            .map(|p| p.path.clone())
            .unwrap_or_default();
        let is_away = cmd.away.is_some();
        let question_key = match cmd.away.as_ref() {
            Some(away) => format!("{thread_id}\0{}", away.from),
            None => thread_id.clone(),
        };
        let existing_question = self.bring_back_questions.get(&question_key).cloned();
        let question_ok = match cmd.merge_commit.as_ref() {
            None => true,
            Some(mc) => existing_question.as_ref().is_some_and(|q| q.action_id == *mc),
        };
        let expected_tips = if cmd.merge_commit.is_some() && question_ok {
            existing_question.map(|q| (q.target_head, q.branch_head))
        } else {
            None
        };

        let (target_branch, fallback_branch, parent_id, parent_folder, target_candidates, away_spec, local_admission_err) =
            if let Some(away) = cmd.away.clone() {
                (
                    away.target.clone(),
                    String::new(),
                    thread_id.clone(),
                    checkout.clone(),
                    Vec::new(),
                    Some(away),
                    None,
                )
            } else {
                let admission_err = if crate::bring_back::has_remote_parent(thread) {
                    Some(ChangeRefused::from(
                        crate::bring_back::BRING_BACK_FROM_DESKTOP.to_string(),
                    ))
                } else {
                    None
                };
                if let Some(err) = admission_err {
                    (
                        String::new(),
                        String::new(),
                        thread_id.clone(),
                        String::new(),
                        Vec::new(),
                        None,
                        Some(err),
                    )
                } else if let Some(found) = crate::bring_back::bring_back_target(thread, &self.threads) {
                    if !question_ok {
                        (
                            found.target,
                            found.branch,
                            found.parent_id,
                            String::new(),
                            Vec::new(),
                            None,
                            Some(ChangeRefused::from(
                                crate::bring_back::BRING_BACK_QUESTION_GONE.to_string(),
                            )),
                        )
                    } else if let Some(parent) = self.threads.iter().find(|t| t.id == found.parent_id) {
                        // Resolve parent working directory matching `resolveThreadWorkingDirectory`:
                        // refuse if parent worktree is not ready, and never fall back to project_path for a reclaimed independent worktree.
                        let parent_project_path = self
                            .projects
                            .iter()
                            .find(|p| p.id == parent.project_id)
                            .map(|p| p.path.clone())
                            .unwrap_or_default();
                        let (parent_folder, parent_err) = match parent.worktree.as_ref() {
                            Some(wt) if wt.status != "ready" => (
                                String::new(),
                                Some(ChangeRefused::from(
                                    wt.error.clone().unwrap_or_else(|| {
                                        "This thread’s working folder is not ready. Retry working-copy setup.".into()
                                    }),
                                )),
                            ),
                            Some(wt) if wt.mode == "independent" && wt.reclaimed() => (String::new(), None),
                            Some(wt) => (
                                wt.project_folder()
                                    .or_else(|| parent.working_directory.clone())
                                    .unwrap_or(parent_project_path),
                                None,
                            ),
                            None => (
                                parent.working_directory.clone().unwrap_or(parent_project_path),
                                None,
                            ),
                        };
                        let mut target_candidates: Vec<(String, String)> = Vec::new();
                        let parent_active_in_checkout = !has_time(parent.extra.get("archivedAt").and_then(Value::as_str))
                            && !parent.worktree.as_ref().is_some_and(|wt| {
                                wt.mode == "independent"
                                    && (wt.path.is_none() && wt.existing_worktree_path.is_none() || wt.reclaimed())
                            });
                        if parent_active_in_checkout && !parent_folder.is_empty() {
                            target_candidates.push((parent.id.clone(), parent_folder.clone()));
                        }
                        for (id, folder) in self.checkout_candidates(&thread_id) {
                            if id != found.parent_id {
                                target_candidates.push((id, folder));
                            }
                        }
                        (
                            found.target,
                            found.branch,
                            found.parent_id,
                            parent_folder,
                            target_candidates,
                            None,
                            parent_err,
                        )
                    } else {
                        (
                            found.target,
                            found.branch,
                            found.parent_id,
                            String::new(),
                            Vec::new(),
                            None,
                            Some(ChangeRefused::from(
                                crate::bring_back::BRING_BACK_NO_TARGET.to_string(),
                            )),
                        )
                    }
                } else {
                    (
                        String::new(),
                        String::new(),
                        thread_id.clone(),
                        String::new(),
                        Vec::new(),
                        None,
                        Some(ChangeRefused::from(
                            crate::bring_back::BRING_BACK_NO_TARGET.to_string(),
                        )),
                    )
                }
            };

        let own_hold_refusal = if checkout.is_empty() {
            Some(ChangeRefused::from(NO_GIT_FOLDER.to_string()))
        } else {
            own_checkout_holder(thread).map(|holder| {
                holder
                    .refused(Some(&thread_id))
                    .with_outcome(crate::bring_back::NOTHING_BROUGHT_BACK)
            })
        };
        if !is_away {
            if let Some(refused) = own_hold_refusal {
                return self.refuse_git_command(lane, &client, refused, reply);
            }
        }

        let candidates = self.checkout_candidates(&thread_id);
        let working = crate::git_local::ThreadFolder {
            worktree: thread.worktree.clone(),
            working_directory: thread.working_directory.clone(),
            project_path: project_path.clone(),
            started: session_started(thread),
        };
        let (self_tx, data_directory) = (self.self_tx.clone(), self.data_directory.clone());
        let action_id = cmd.action_id;

        tokio::task::spawn_blocking(move || {
            struct IncomingRefGuard {
                repository: String,
                reference: Option<String>,
            }
            impl Drop for IncomingRefGuard {
                fn drop(&mut self) {
                    if let Some(ref reference) = self.reference {
                        crate::bring_back::delete_incoming_ref(&self.repository, reference);
                    }
                }
            }
            struct BringBackGuard {
                self_tx: mpsc::UnboundedSender<ActorMessage>,
                lane: Option<String>,
                client: Option<ClientContext>,
                reply: Option<oneshot::Sender<Result<Value, CoordinatorError>>>,
                thread_id: String,
                parent_id: String,
                question_key: String,
                is_away: bool,
                folder: Option<String>,
                checkout_held: bool,
            }
            impl Drop for BringBackGuard {
                fn drop(&mut self) {
                    if let (Some(client), Some(reply)) = (self.client.take(), self.reply.take()) {
                        let outcome = AsyncCommandOutcome::BringBack {
                            folder: self.folder.take(),
                            checkout_held: self.checkout_held,
                            thread_id: self.thread_id.clone(),
                            parent_id: self.parent_id.clone(),
                            question_key: self.question_key.clone(),
                            is_away: self.is_away,
                            worktree_record: None,
                            result: Err(ChangeRefused::from(
                                "Bringing changes back stopped unexpectedly.".to_string(),
                            )),
                        };
                        let _ = self.self_tx.send(ActorMessage::AsyncCommandDone {
                            lane: self.lane.take(),
                            client,
                            outcome: Box::new(outcome),
                            reply,
                        });
                    }
                }
            }

            // Declare `guard` BEFORE `_incoming_guard` so panic unwind deletes the incoming ref
            // before sending `AsyncCommandDone`, and explicitly drop `_incoming_guard` before replying.
            let mut guard = BringBackGuard {
                self_tx: self_tx.clone(),
                lane,
                client: Some(client),
                reply: Some(reply),
                thread_id: thread_id.clone(),
                parent_id: parent_id.clone(),
                question_key: question_key.clone(),
                is_away,
                folder: None,
                checkout_held: false,
            };

            let arrived_ref = away_spec
                .as_ref()
                .filter(|_| !project_path.is_empty())
                .and_then(|away| crate::bring_back::moved_branch_ref(&project_path, &away.move_id));
            let incoming_guard = IncomingRefGuard {
                repository: project_path.clone(),
                reference: arrived_ref.clone(),
            };

            let (worktree_record, result) = if let Some(refused) = own_hold_refusal {
                (None, Err(refused))
            } else {
                // Hold this thread's own checkout first (matching `onBringBackLane` in `workspace.ts:1865, 1936`).
                let held = crate::worktree_reclaim::threads_in_checkout(&checkout, &candidates)
                    .map_err(ChangeRefused::from)
                    .and_then(|(key, sharing)| {
                        hold_checkout(&self_tx, &thread_id, &checkout, key, sharing).map_err(|r| {
                            if r.held_thread_id().is_some() {
                                r.with_outcome(crate::bring_back::NOTHING_BROUGHT_BACK)
                            } else {
                                r
                            }
                        })
                    });
                guard.checkout_held = held.is_ok();
                match held {
                    Err(refused) => (None, Err(refused)),
                    Ok(()) => {
                        let admission_refusal = if away_spec.is_some() {
                            if project_path.is_empty() {
                                Some(ChangeRefused::from(
                                    crate::bring_back::BRING_BACK_NO_TARGET.to_string(),
                                ))
                            } else if arrived_ref.is_none()
                                || crate::bring_back::incoming_ref_branch(arrived_ref.as_deref()).is_none()
                            {
                                Some(ChangeRefused::from(
                                    crate::bring_back::BRING_BACK_NOT_ARRIVED.to_string(),
                                ))
                            } else if !question_ok {
                                Some(ChangeRefused::from(
                                    crate::bring_back::BRING_BACK_QUESTION_GONE.to_string(),
                                ))
                            } else {
                                None
                            }
                        } else {
                            local_admission_err
                        };
                        if let Some(refused) = admission_refusal {
                            (None, Err(refused))
                        } else {
                            guard.folder = working
                                .worktree
                                .as_ref()
                                .and_then(|wt| wt.path.clone())
                                .filter(|folder| hold_folder(&self_tx, &thread_id, folder, false).is_some());
                            let (mut prepared_wt, cwd_res) =
                                crate::git_local::prepare_folder(&data_directory, &working);
                            match cwd_res {
                                Err(words) => (
                                    prepared_wt.filter(|r| Some(r) != working.worktree.as_ref()),
                                    Err(ChangeRefused::from(words)),
                                ),
                                Ok(cwd) => {
                                    let arrived_pair = away_spec.as_ref().and_then(|away| {
                                        let reference = arrived_ref.as_deref()?;
                                        let branch = crate::bring_back::incoming_ref_branch(Some(reference))?;
                                        Some((reference, branch, away.from.as_str()))
                                    });

                                    let hold_target: Option<crate::bring_back::HoldTargetCheckout> = if is_away {
                                        None
                                    } else {
                                        let tx_hold = self_tx.clone();
                                        let tid_hold = thread_id.clone();
                                        let t_cands = target_candidates.clone();
                                        Some(Box::new(move |target_checkout: &str| {
                                            let (tkey, sharing) =
                                                crate::worktree_reclaim::threads_in_checkout(
                                                    target_checkout,
                                                    &t_cands,
                                                )
                                                .map_err(ChangeRefused::from)?;
                                            let hold_key = format!("bring-back-target:{tid_hold}");
                                            hold_target_checkout(
                                                &tx_hold,
                                                hold_key.clone(),
                                                target_checkout,
                                                tkey,
                                                sharing,
                                            )?;
                                            let tx_rel = tx_hold.clone();
                                            Ok(Box::new(move || {
                                                let _ = tx_rel.send(ActorMessage::ReleaseCheckoutHold {
                                                    hold_key,
                                                });
                                            })
                                                as crate::bring_back::ReleaseCheckout)
                                        }))
                                    };

                                    let effective_parent_folder = if is_away {
                                        cwd.as_str()
                                    } else {
                                        parent_folder.as_str()
                                    };
                                    let effective_fallback = arrived_pair
                                        .map(|(_, b, _)| b)
                                        .unwrap_or(fallback_branch.as_str());
                                    let run = crate::bring_back::run_bring_back(
                                        crate::bring_back::BringBackRunInput {
                                            action_id: &action_id,
                                            cwd: &cwd,
                                            target: &target_branch,
                                            fallback_branch: effective_fallback,
                                            arrived: arrived_pair.map(|(r, b, _)| (r, b)),
                                            from: arrived_pair.map(|(_, _, f)| f),
                                            merge_commit: expected_tips
                                                .as_ref()
                                                .map(|(t, b)| (t.as_str(), b.as_str())),
                                            parent_folder: effective_parent_folder,
                                            project_path: (!project_path.is_empty())
                                                .then_some(project_path.as_str()),
                                            at: now_iso(),
                                            hold_target_checkout: hold_target,
                                        },
                                    );
                                    // Refresh this thread's own Git status before answering (`followGitChange`).
                                    crate::ops::invalidate_refs_cache(&cwd);
                                    if let Some(ref tc) = run.target_checkout {
                                        if !crate::bring_back::same_folder(tc, &cwd) {
                                            crate::ops::invalidate_refs_cache(tc);
                                        }
                                    }
                                    prepared_wt =
                                        crate::git_local::inspect_after_change(prepared_wt, false);
                                    let read = prepared_wt
                                        .clone()
                                        .or_else(|| working.worktree.clone())
                                        .filter(|wt| wt.status == "ready" && !wt.reclaimed());
                                    if let Some(mut wt) = read {
                                        if let Some(path) = wt.path.clone() {
                                            wt.git = Some(probe_git_worktree(&path));
                                            prepared_wt = Some(wt);
                                        }
                                    }
                                    (prepared_wt, Ok(Box::new(run)))
                                }
                            }
                        }
                    }
                }
            };

            // Delete any arrived incoming ref BEFORE releasing locks and sending the reply (`workspace.ts:1971-1975`).
            drop(incoming_guard);

            if let (Some(client), Some(reply)) = (guard.client.take(), guard.reply.take()) {
                let outcome = AsyncCommandOutcome::BringBack {
                    folder: guard.folder.take(),
                    checkout_held: guard.checkout_held,
                    thread_id,
                    parent_id,
                    question_key,
                    is_away,
                    worktree_record,
                    result,
                };
                let _ = guard.self_tx.send(ActorMessage::AsyncCommandDone {
                    lane: guard.lane.take(),
                    client,
                    outcome: Box::new(outcome),
                    reply,
                });
            }
        });
    }

    /// Runs T3's stacked `git-action` (commit, push, pull request, or any prefix) in the thread's lane with its
    /// checkout held, wiring commit-message and pull-request drafting to the thread's own provider (ADR-0026, ADR-0027).
    fn cmd_git_action(&mut self, lane: Option<String>, client: ClientContext, command: &Map<String, Value>, reply: oneshot::Sender<Result<Value, CoordinatorError>>) {
        let Some(git_cmd) = crate::git_action::GitActionCommand::from_command(command) else {
            return self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())), reply);
        };
        self.error = None;
        let thread_id = git_cmd.thread_id.clone();
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            return self.refuse_git_command(lane, &client, SELECT_AVAILABLE_THREAD.to_string().into(), reply);
        };
        let checkout = match thread.worktree.as_ref() {
            Some(wt) if wt.mode == "independent" && wt.path.is_some() => wt.path.clone().unwrap_or_default(),
            _ => self.checkout_folder(thread),
        };
        if checkout.is_empty() {
            return self.refuse_git_command(lane, &client, NO_GIT_FOLDER.to_string().into(), reply);
        }
        if let Some(holder) = own_checkout_holder(thread) {
            return self.refuse_git_command(lane, &client, holder.refused(Some(&thread_id)), reply);
        }
        let candidates = self.checkout_candidates(&thread_id);
        let project_path = self.projects.iter().find(|p| p.id == thread.project_id).map(|p| p.path.clone()).unwrap_or_default();
        let working = crate::git_local::ThreadFolder {
            worktree: thread.worktree.clone(),
            working_directory: thread.working_directory.clone(),
            project_path,
            started: session_started(thread),
        };
        // Side-writing eligibility matches Node's `workspace.writeShortText`: visible (not an owlet), not a council
        // judge, session started, and provider adapter present; Watcher's thread carries `watcher: true`.
        let visible = thread.extra.get("owlet").is_none();
        let council_judge = thread.extra.get("councilJudge") == Some(&Value::Bool(true));
        let provider_id = if !thread.provider_id.is_empty() {
            thread.provider_id.clone()
        } else {
            parse_public_provider_entity_id(&thread.model_id)
                .map(|(p, _, _)| p.to_string())
                .unwrap_or_default()
        };
        let side_thread = if visible && !council_judge && session_started(thread) {
            self.providers.get(&provider_id).cloned().map(|provider| crate::side_writing::SideWritingThread {
                provider,
                watcher: matches!(thread.kind.as_deref(), Some("watcher" | "watcher-history")),
            })
        } else {
            None
        };
        let expected_id = thread_id.clone();
        let side_threads: crate::side_writing::SideWritingThreads = Arc::new(move |id: String| {
            let entry = (id == expected_id).then(|| side_thread.clone()).flatten();
            Box::pin(async move { entry })
        });
        let (self_tx, data_directory, github_hosts, runtime) = (
            self.self_tx.clone(),
            self.data_directory.clone(),
            Arc::clone(&self.github_hosts),
            tokio::runtime::Handle::current(),
        );
        tokio::task::spawn_blocking(move || {
            // Releases holds and the thread's command lane even if the blocking task unwinds on panic.
            struct GitActionGuard {
                self_tx: mpsc::UnboundedSender<ActorMessage>,
                lane: Option<String>,
                client: Option<ClientContext>,
                reply: Option<oneshot::Sender<Result<Value, CoordinatorError>>>,
                thread_id: String,
                action_id: String,
                action: crate::git_action::GitStackedAction,
                folder: Option<String>,
                checkout_held: bool,
                started: bool,
                progress_state: Option<Arc<std::sync::Mutex<crate::git_action::GitActionProgress>>>,
            }
            impl Drop for GitActionGuard {
                fn drop(&mut self) {
                    let (Some(client), Some(reply)) = (self.client.take(), self.reply.take()) else {
                        return;
                    };
                    let err_msg = "The Git action stopped unexpectedly.".to_string();
                    let progress = if self.started {
                        Some(Box::new(match self.progress_state.as_ref() {
                            Some(state) => {
                                let mut guard = state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                                if guard.finished_at.is_none() {
                                    guard.finish(Err(err_msg.clone()), now_iso());
                                }
                                guard.clone()
                            }
                            None => {
                                let mut p = crate::git_action::GitActionProgress::running(&self.action_id, self.action, now_iso());
                                p.finish(Err(err_msg.clone()), now_iso());
                                p
                            }
                        }))
                    } else {
                        None
                    };
                    let outcome = AsyncCommandOutcome::GitAction {
                        folder: self.folder.take(),
                        checkout_held: self.checkout_held,
                        thread_id: self.thread_id.clone(),
                        record: None,
                        started: self.started,
                        progress,
                        result: Err(ChangeRefused::from(err_msg)),
                    };
                    let _ = self.self_tx.send(ActorMessage::AsyncCommandDone {
                        lane: self.lane.take(),
                        client,
                        outcome: Box::new(outcome),
                        reply,
                    });
                }
            }

            let mut guard = GitActionGuard {
                self_tx: self_tx.clone(),
                lane,
                client: Some(client),
                reply: Some(reply),
                thread_id: thread_id.clone(),
                action_id: git_cmd.action_id.clone(),
                action: git_cmd.action,
                folder: None,
                checkout_held: false,
                started: false,
                progress_state: None,
            };

            let kept = |current: Option<AgentThreadWorktree>| current.filter(|record| Some(record) != working.worktree.as_ref());
            let held = crate::worktree_reclaim::threads_in_checkout(&checkout, &candidates)
                .map_err(ChangeRefused::from)
                .and_then(|(key, sharing)| hold_checkout(&self_tx, &thread_id, &checkout, key, sharing));
            guard.checkout_held = held.is_ok();
            let (record, progress, result) = match held {
                Err(refused) => (None, None, Err(refused)),
                Ok(()) => {
                    guard.folder = working
                        .worktree
                        .as_ref()
                        .and_then(|wt| wt.path.clone())
                        .filter(|folder| hold_folder(&self_tx, &thread_id, folder, false).is_some());
                    let (mut current, cwd_res) = crate::git_local::prepare_folder(&data_directory, &working);
                    match cwd_res {
                        Err(words) => (kept(current), None, Err(ChangeRefused::from(words))),
                        Ok(cwd) => {
                            let initial = crate::git_action::GitActionProgress::running(&git_cmd.action_id, git_cmd.action, now_iso());
                            let state = Arc::new(std::sync::Mutex::new(initial.clone()));
                            guard.started = true;
                            guard.progress_state = Some(Arc::clone(&state));
                            {
                                let _lock = state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                                let _ = self_tx.send(ActorMessage::GitActionProgress { thread_id: thread_id.clone(), progress: Box::new(initial) });
                            }
                            let progress_state = Arc::clone(&state);
                            let progress_tx = self_tx.clone();
                            let progress_tid = thread_id.clone();
                            let progress_cb: crate::git_action::Progress = Arc::new(move |event| {
                                // Hold `progress_state` across `send` so concurrent hook/reader threads deliver
                                // snapshots in strict monotonic order and never emit after `finish`.
                                let mut lock = progress_state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                                if lock.finished_at.is_some() {
                                    return;
                                }
                                lock.apply(&event);
                                let _ = progress_tx.send(ActorMessage::GitActionProgress {
                                    thread_id: progress_tid.clone(),
                                    progress: Box::new(lock.clone()),
                                });
                            });
                            let services = crate::github_pr::HostGitActionServices::with_shared_hosts(
                                data_directory.clone(),
                                runtime,
                                side_threads,
                                Arc::new(crate::github_pr::SystemGh),
                                github_hosts,
                            );
                            let input = crate::git_action::GitActionInput::new(&git_cmd, cwd.clone());
                            let action_res = crate::git_action::run_stacked_action(&input, true, &services, &progress_cb);
                            let final_progress = {
                                let mut lock = state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                                lock.finish(action_res.clone(), now_iso());
                                lock.clone()
                            };
                            crate::ops::invalidate_refs_cache(&cwd);
                            current = crate::git_local::inspect_after_change(current, false);
                            let mut record = kept(current.clone());
                            let read = record.clone().or_else(|| current.clone()).or_else(|| working.worktree.clone()).filter(|wt| wt.status == "ready" && !wt.reclaimed());
                            if let Some(mut wt) = read {
                                if let Some(path) = wt.path.clone() {
                                    wt.git = Some(probe_git_worktree(&path));
                                    record = Some(wt);
                                }
                            }
                            (record, Some(Box::new(final_progress)), action_res.map(Box::new).map_err(ChangeRefused::from))
                        }
                    }
                }
            };
            let outcome = AsyncCommandOutcome::GitAction {
                folder: guard.folder.take(),
                checkout_held: guard.checkout_held,
                thread_id,
                record,
                started: guard.started,
                progress,
                result,
            };
            if let (Some(client), Some(reply)) = (guard.client.take(), guard.reply.take()) {
                let _ = self_tx.send(ActorMessage::AsyncCommandDone {
                    lane: guard.lane.take(),
                    client,
                    outcome: Box::new(outcome),
                    reply,
                });
            }
        });
    }

    /// Resolves the folder a thread's repository reads come from, matching `threadRepositoryFolder` (`workspace.ts`).
    fn thread_repository_folder(&self, thread: &AgentThread, what: &str) -> Result<String, String> {
        let project = self.projects.iter().find(|p| p.id == thread.project_id);
        if let Some(wt) = thread.worktree.as_ref() {
            if wt.status == "ready" && !wt.reclaimed() {
                if let Some(ref p) = wt.path {
                    return Ok(p.clone());
                }
                if let Some(ref wd) = thread.working_directory {
                    return Ok(wd.clone());
                }
                if let Some(proj) = project {
                    if !proj.path.is_empty() {
                        return Ok(proj.path.clone());
                    }
                }
            }
            if wt.path.is_none() {
                if let Some(ref existing) = wt.existing_worktree_path {
                    return Ok(existing.clone());
                }
            }
            if wt.reclaimed() {
                if let Some(proj) = project {
                    if !proj.path.is_empty() {
                        return Ok(proj.path.clone());
                    }
                }
            }
        }
        if let Some(ref wd) = thread.working_directory {
            if !wd.is_empty() {
                return Ok(wd.clone());
            }
        }
        if let Some(proj) = project {
            if !proj.path.is_empty() {
                return Ok(proj.path.clone());
            }
        }
        Err(format!("This thread has no working folder to read {what} from."))
    }

    fn observe_pull_request(&mut self, view: &crate::pull_requests::PullRequestView) -> bool {
        let Some(key) = crate::pull_requests::pull_request_key(&view.url) else {
            return false;
        };
        let mut dirty = false;
        let clipped_title = crate::workspace::clip_utf16(&view.title, 500);
        for thread in &mut self.threads {
            let existing_source = thread
                .extra
                .get("pullRequests")
                .and_then(Value::as_array)
                .and_then(|arr| {
                    arr.iter().find(|item| {
                        item.get("url")
                            .and_then(Value::as_str)
                            .and_then(crate::pull_requests::pull_request_key)
                            .as_deref()
                            == Some(key.as_str())
                    })
                })
                .and_then(|item| {
                    // Merged is final: a racing stale read returning `open` or `closed` must never revert a merged link
                    // (matching `followPullRequestState` / `notePullRequestState` in `workspace.ts:2096-2124`).
                    if item.get("state").and_then(Value::as_str) == Some("merged") {
                        return None;
                    }
                    let changed = item.get("title").and_then(Value::as_str) != Some(clipped_title)
                        || item.get("state").and_then(Value::as_str) != Some(view.state.as_str())
                        || item.get("draft").and_then(Value::as_bool) != Some(view.draft);
                    changed.then(|| item.get("source").and_then(Value::as_str).unwrap_or("linked").to_string())
                });
            if let Some(source) = existing_source {
                link_pull_request_record_with_state(
                    thread,
                    view.number,
                    &view.url,
                    &view.title,
                    &view.state,
                    view.draft,
                    &source,
                );
                dirty = true;
            }
            if matches!(view.state.as_str(), "merged" | "closed") {
                if let Some(pr_obj) = thread
                    .worktree
                    .as_mut()
                    .and_then(|wt| wt.git.as_mut())
                    .and_then(Value::as_object_mut)
                    .and_then(|git| git.get_mut("pullRequest"))
                    .and_then(Value::as_object_mut)
                {
                    let matches_branch_pr = pr_obj
                        .get("url")
                        .and_then(Value::as_str)
                        .and_then(crate::pull_requests::pull_request_key)
                        .as_deref()
                        == Some(key.as_str());
                    let current_state = pr_obj.get("state").and_then(Value::as_str);
                    if matches_branch_pr
                        && current_state != Some("merged")
                        && current_state != Some(view.state.as_str())
                    {
                        pr_obj.insert("state".into(), Value::String(view.state.clone()));
                        dirty = true;
                    }
                }
            }
        }
        dirty
    }

    /// The thread's newest user message, by Node's `toldUserMessage` rules: the newest in the thread's window, or read
    /// from the store; none when the adapter's native head names another message, or when it is a wake-up or the
    /// handover a started thread sent.
    fn told_user_candidate(&self, thread_id: &str) -> Option<(String, String)> {
        let thread = self.threads.iter().find(|t| t.id == thread_id)?;
        let head = thread.last_user_message_id.clone().or_else(|| thread.summary.last_user.as_ref().map(|user| user.id.clone()));
        let newest_shown = self
            .details
            .get(thread_id)
            .and_then(|detail| detail.messages.iter().rev().find(|message| message.role == "user").cloned());
        let message = match (head.as_deref(), newest_shown) {
            (Some(head), Some(message)) => (message.id == head).then_some(message)?,
            (Some(head), None) => self.thread_store.read_message_by_id(thread_id, head).ok().flatten().filter(|message| message.role == "user")?,
            (None, Some(message)) => message,
            (None, None) => self.thread_store.read_messages(thread_id).ok()?.into_iter().rev().find(|message| message.role == "user")?,
        };
        let listed_wake_up = thread
            .extra
            .get("wakeUpMessageIds")
            .and_then(Value::as_array)
            .is_some_and(|ids| ids.iter().any(|id| id.as_str() == Some(message.id.as_str())));
        let handover = thread
            .extra
            .get("startedFrom")
            .and_then(|started| started.get("handover"))
            .and_then(|handover| handover.get("sent"))
            .and_then(|sent| sent.get("messageId"))
            .and_then(Value::as_str);
        if listed_wake_up
            || handover == Some(message.id.as_str())
            || self.thread_store.read_wake_ups(thread_id).is_ok_and(|wake_ups| wake_ups.contains(&message.id))
        {
            return None;
        }
        Some((message.id, message.text))
    }

    /// Links a READY TO MERGE's pull request to its thread, as Node's `linkReadyPullRequest` does once GitHub answered:
    /// one not linked yet only while it is open, and every thread's link to it brought up to date either way.
    /// Notes the facts a native fork's thread will carry until its `ThreadStarted` comes back, so the copy's launch is
    /// admitted to the thread's tool servers as Node's, made from a record that already exists.
    fn note_fork_facts(&mut self, new_thread_id: &str, model: &AgentModel) {
        self.fork_facts_pending.insert(new_thread_id.to_string(), fork_tool_facts(model));
    }

    fn link_ready_pull_request(&mut self, thread_id: &str, view: &crate::pull_requests::PullRequestView) {
        let key = crate::pull_requests::pull_request_key(&view.url);
        let mut linked = false;
        if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
            let source = key.as_deref().and_then(|key| {
                thread
                    .extra
                    .get("pullRequests")
                    .and_then(Value::as_array)?
                    .iter()
                    .find(|item| item.get("url").and_then(Value::as_str).and_then(crate::pull_requests::pull_request_key).as_deref() == Some(key))
                    .map(|item| item.get("source").and_then(Value::as_str).unwrap_or("linked").to_string())
            });
            if source.is_some() || view.state == "open" {
                link_pull_request_record_with_state(thread, view.number, &view.url, &view.title, &view.state, view.draft, source.as_deref().unwrap_or("linked"));
                linked = true;
            }
        }
        if linked {
            clear_unlinked_pull_request(&mut self.file_extra, thread_id, &view.url);
        }
        if self.observe_pull_request(view) || linked {
            self.save_workspace();
            self.shell_dirty = true;
        }
    }

    fn prepare_pull_request_read(
        &self,
        thread_id: &str,
        reference: Option<String>,
    ) -> Result<Option<PullRequestReadPlan>, PullRequestOpError> {
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            return Err(PullRequestOpError::unavailable(crate::pull_requests::GitPullRequestReadFailure::Unreadable));
        };
        let branch_url = branch_pull_request_url(thread);
        let last_linked = thread
            .extra
            .get("pullRequests")
            .and_then(Value::as_array)
            .and_then(|arr| arr.last())
            .and_then(|item| item.get("url"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let Some(chosen) = reference.or(branch_url).or(last_linked) else {
            return Ok(None);
        };
        let folder = self
            .thread_repository_folder(thread, "pull requests")
            .map_err(|_| PullRequestOpError::unavailable(crate::pull_requests::GitPullRequestReadFailure::Unreadable))?;
        Ok(Some(PullRequestReadPlan {
            folder,
            reference: chosen,
            service: Arc::clone(&self.pull_requests),
        }))
    }

    fn prepare_pull_request_list(
        &self,
        thread_id: &str,
    ) -> Result<(String, Arc<crate::pull_requests::GitPullRequests>), PullRequestOpError> {
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            return Err(PullRequestOpError::unavailable(crate::pull_requests::GitPullRequestReadFailure::Unreadable));
        };
        let folder = self
            .thread_repository_folder(thread, "pull requests")
            .map_err(|_| PullRequestOpError::unavailable(crate::pull_requests::GitPullRequestReadFailure::Unreadable))?;
        Ok((folder, Arc::clone(&self.pull_requests)))
    }

    fn cmd_git_link_pull_request(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let Some(cmd) = crate::pull_requests::GitLinkPullRequestCommand::parse(command) else {
            return self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())), reply);
        };
        self.error = None;
        let Some(thread) = self.threads.iter().find(|t| t.id == cmd.thread_id) else {
            return self.refuse_sync_command(lane, &client, SELECT_AVAILABLE_THREAD.into(), reply);
        };
        if crate::pull_requests::parse_pull_request_reference(&cmd.reference).is_none() {
            return self.refuse_sync_command(lane, &client, "Use a pull request URL, 123, or #123.".into(), reply);
        }
        let folder = match self.thread_repository_folder(thread, "pull requests") {
            Ok(f) => f,
            Err(words) => return self.refuse_sync_command(lane, &client, words, reply),
        };
        let self_tx = self.self_tx.clone();
        let service = Arc::clone(&self.pull_requests);
        let thread_id = cmd.thread_id;
        let reference = cmd.reference;
        tokio::task::spawn_blocking(move || {
            struct Guard {
                self_tx: mpsc::UnboundedSender<ActorMessage>,
                lane: Option<String>,
                client: Option<ClientContext>,
                reply: Option<oneshot::Sender<Result<Value, CoordinatorError>>>,
                thread_id: String,
            }
            impl Drop for Guard {
                fn drop(&mut self) {
                    if let (Some(client), Some(reply)) = (self.client.take(), self.reply.take()) {
                        let _ = self.self_tx.send(ActorMessage::AsyncCommandDone {
                            lane: self.lane.take(),
                            client,
                            outcome: Box::new(AsyncCommandOutcome::PullRequestLinked {
                                thread_id: self.thread_id.clone(),
                                result: Err("Could not read the pull request.".into()),
                            }),
                            reply,
                        });
                    }
                }
            }
            let mut guard = Guard {
                self_tx: self_tx.clone(),
                lane,
                client: Some(client),
                reply: Some(reply),
                thread_id: thread_id.clone(),
            };
            let result = service
                .view(&folder, &reference)
                .map(Box::new)
                .map_err(|err| err.message().to_string());
            if let (Some(client), Some(reply)) = (guard.client.take(), guard.reply.take()) {
                let _ = guard.self_tx.send(ActorMessage::AsyncCommandDone {
                    lane: guard.lane.take(),
                    client,
                    outcome: Box::new(AsyncCommandOutcome::PullRequestLinked { thread_id, result }),
                    reply,
                });
            }
        });
    }

    fn cmd_git_unlink_pull_request(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let Some(cmd) = crate::pull_requests::GitUnlinkPullRequestCommand::parse(command) else {
            return self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())), reply);
        };
        self.error = None;
        let Some(idx) = self.threads.iter().position(|t| t.id == cmd.thread_id) else {
            return self.refuse_sync_command(lane, &client, SELECT_AVAILABLE_THREAD.into(), reply);
        };
        let mut dirty = remember_unlinked_pull_request(&mut self.file_extra, &cmd.thread_id, &cmd.url);
        if let Some(key) = crate::pull_requests::pull_request_key(&cmd.url) {
            let thread = &mut self.threads[idx];
            if let Some(Value::Array(mut links)) = thread.extra.get("pullRequests").cloned() {
                let before = links.len();
                links.retain(|item| {
                    item.get("url")
                        .and_then(Value::as_str)
                        .and_then(crate::pull_requests::pull_request_key)
                        .as_deref()
                        != Some(key.as_str())
                });
                if links.len() != before {
                    if links.is_empty() {
                        thread.extra.remove("pullRequests");
                    } else {
                        thread.extra.insert("pullRequests".into(), Value::Array(links));
                    }
                    dirty = true;
                }
            }
        }
        if dirty {
            self.save_workspace();
            self.shell_dirty = true;
        }
        self.notice = "Unlinked the pull request from this thread.".into();
        self.error = None;
        self.finish_sync_command(lane, &client, Ok(()), reply);
    }

    fn cmd_git_pull_request_action(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        match_head_commit: Option<String>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let Some(cmd) = crate::pull_requests::GitPullRequestActionCommand::parse(command) else {
            return self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())), reply);
        };
        self.error = None;
        let Some(thread) = self.threads.iter().find(|t| t.id == cmd.thread_id) else {
            return self.refuse_sync_command(lane, &client, SELECT_AVAILABLE_THREAD.into(), reply);
        };
        if !knows_pull_request(thread, &cmd.url) {
            return self.refuse_sync_command(lane, &client, "Link this pull request to the thread before acting on it.".into(), reply);
        }
        let folder = match self.thread_repository_folder(thread, "pull requests") {
            Ok(f) => f,
            Err(words) => return self.refuse_sync_command(lane, &client, words, reply),
        };
        let self_tx = self.self_tx.clone();
        let service = Arc::clone(&self.pull_requests);
        let action = cmd.action;
        let press = crate::pull_requests::GitPullRequestPress {
            url: cmd.url,
            action: cmd.action,
            method: cmd.method,
            match_head_commit,
        };
        tokio::task::spawn_blocking(move || {
            struct Guard {
                self_tx: mpsc::UnboundedSender<ActorMessage>,
                lane: Option<String>,
                client: Option<ClientContext>,
                reply: Option<oneshot::Sender<Result<Value, CoordinatorError>>>,
                action: crate::pull_requests::GitPullRequestAction,
            }
            impl Drop for Guard {
                fn drop(&mut self) {
                    if let (Some(client), Some(reply)) = (self.client.take(), self.reply.take()) {
                        let _ = self.self_tx.send(ActorMessage::AsyncCommandDone {
                            lane: self.lane.take(),
                            client,
                            outcome: Box::new(AsyncCommandOutcome::PullRequestActed {
                                action: self.action,
                                result: Err("Pull request action stopped unexpectedly.".into()),
                            }),
                            reply,
                        });
                    }
                }
            }
            let mut guard = Guard {
                self_tx: self_tx.clone(),
                lane,
                client: Some(client),
                reply: Some(reply),
                action,
            };
            let result = service
                .act(&folder, &press)
                .map(|v| v.map(Box::new))
                .map_err(|err| err.message().to_string());
            crate::ops::invalidate_refs_cache(&folder);
            if let (Some(client), Some(reply)) = (guard.client.take(), guard.reply.take()) {
                let _ = guard.self_tx.send(ActorMessage::AsyncCommandDone {
                    lane: guard.lane.take(),
                    client,
                    outcome: Box::new(AsyncCommandOutcome::PullRequestActed { action, result }),
                    reply,
                });
            }
        });
    }

    fn cmd_git_checkout_pull_request(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let Some(cmd) = crate::pull_requests::GitCheckoutPullRequestCommand::parse(command) else {
            return self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())), reply);
        };
        self.error = None;
        let Some(thread) = self.threads.iter().find(|t| t.id == cmd.thread_id) else {
            return self.refuse_git_command(lane, &client, SELECT_AVAILABLE_THREAD.to_string().into(), reply);
        };
        if crate::pull_requests::parse_pull_request_reference(&cmd.reference).is_none() {
            return self.refuse_git_command(lane, &client, "Use a pull request URL, 123, or #123.".to_string().into(), reply);
        }
        let creation = self.creations.iter().find(|c| c.get("threadId").and_then(Value::as_str) == Some(cmd.thread_id.as_str()));
        let unstarted = creation.is_none_or(|c| c.get("phase").and_then(Value::as_str) == Some("unstarted"));
        let own_folder = thread.worktree.as_ref().is_some_and(|wt| wt.mode == "independent" && wt.path.is_some());
        let started = session_started(thread) || thread.last_user_message_id.is_some();
        let draft = !started && unstarted && !own_folder;
        if cmd.mode == crate::pull_requests::PullRequestCheckoutMode::Worktree && !draft {
            return self.refuse_git_command(
                lane,
                &client,
                "This thread already has a working folder. Use Local, or start a new thread to check the pull request out in a worktree of its own.".to_string().into(),
                reply,
            );
        }
        let repo_folder = match self.thread_repository_folder(thread, "pull requests") {
            Ok(f) => f,
            Err(words) => return self.refuse_git_command(lane, &client, words.into(), reply),
        };
        let project_path = self.projects.iter().find(|p| p.id == thread.project_id).map(|p| p.path.clone()).unwrap_or_default();
        let checkout = match thread.worktree.as_ref() {
            Some(wt) if wt.mode == "independent" && wt.path.is_some() => wt.path.clone().unwrap_or_default(),
            _ => self.checkout_folder(thread),
        };
        if cmd.mode == crate::pull_requests::PullRequestCheckoutMode::Local {
            if let Some(holder) = own_checkout_holder(thread) {
                return self.refuse_git_command(lane, &client, holder.refused(Some(&cmd.thread_id)), reply);
            }
        }
        let candidates = self.checkout_candidates(&cmd.thread_id);
        let working = crate::git_local::ThreadFolder {
            worktree: thread.worktree.clone(),
            working_directory: thread.working_directory.clone(),
            project_path: project_path.clone(),
            started: session_started(thread),
        };
        let (self_tx, data_directory, service) = (
            self.self_tx.clone(),
            self.data_directory.clone(),
            Arc::clone(&self.pull_requests),
        );
        let thread_id = cmd.thread_id;
        let reference = cmd.reference;
        let mode = cmd.mode;
        tokio::task::spawn_blocking(move || {
            struct PullRequestCheckoutGuard {
                self_tx: mpsc::UnboundedSender<ActorMessage>,
                lane: Option<String>,
                client: Option<ClientContext>,
                reply: Option<oneshot::Sender<Result<Value, CoordinatorError>>>,
                thread_id: String,
                folder: Option<String>,
                checkout_held: bool,
            }
            impl Drop for PullRequestCheckoutGuard {
                fn drop(&mut self) {
                    let (Some(client), Some(reply)) = (self.client.take(), self.reply.take()) else {
                        return;
                    };
                    let _ = self.self_tx.send(ActorMessage::AsyncCommandDone {
                        lane: self.lane.take(),
                        client,
                        outcome: Box::new(AsyncCommandOutcome::PullRequestCheckedOut {
                            folder: self.folder.take(),
                            checkout_held: self.checkout_held,
                            thread_id: self.thread_id.clone(),
                            view: None,
                            worktree: None,
                            working_directory: None,
                            result: Err(ChangeRefused::from("Pull request checkout stopped unexpectedly.".to_string())),
                        }),
                        reply,
                    });
                }
            }

            let mut guard = PullRequestCheckoutGuard {
                self_tx: self_tx.clone(),
                lane,
                client: Some(client),
                reply: Some(reply),
                thread_id: thread_id.clone(),
                folder: None,
                checkout_held: false,
            };

            let send_outcome = |guard: &mut PullRequestCheckoutGuard,
                                view: Option<Box<crate::pull_requests::PullRequestView>>,
                                worktree: Option<AgentThreadWorktree>,
                                working_directory: Option<Option<String>>,
                                result: Result<String, ChangeRefused>| {
                if let (Some(client), Some(reply)) = (guard.client.take(), guard.reply.take()) {
                    let _ = guard.self_tx.send(ActorMessage::AsyncCommandDone {
                        lane: guard.lane.take(),
                        client,
                        outcome: Box::new(AsyncCommandOutcome::PullRequestCheckedOut {
                            folder: guard.folder.take(),
                            checkout_held: guard.checkout_held,
                            thread_id: guard.thread_id.clone(),
                            view,
                            worktree,
                            working_directory,
                            result,
                        }),
                        reply,
                    });
                }
            };

            let view = match service.view(&repo_folder, &reference) {
                Ok(v) => v,
                Err(err) => {
                    send_outcome(&mut guard, None, None, None, Err(ChangeRefused::from(err.message().to_string())));
                    return;
                }
            };
            if mode == crate::pull_requests::PullRequestCheckoutMode::Worktree {
                match service.prepare_worktree_branch(&repo_folder, view.number, &view.url, &view.head_branch, view.cross_repository) {
                    Ok(prepared) => {
                        let (wt, notice) = if let Some(ref existing_path) = prepared.worktree_path {
                            let selection = crate::worktree_reclaim::WorkingCopySelection {
                                shared: false,
                                base_branch: None,
                                start_from_origin: None,
                                existing_worktree_path: Some(existing_path.clone()),
                            };
                            match crate::worktree_reclaim::selected_working_copy(&data_directory, &project_path, &selection) {
                                Ok(chosen) => (
                                    chosen,
                                    format!("PR #{} is checked out in another worktree already. This thread will work there.", view.number),
                                ),
                                Err(err) => {
                                    send_outcome(&mut guard, None, None, None, Err(ChangeRefused::from(err)));
                                    return;
                                }
                            }
                        } else {
                            let mut extra = Map::new();
                            extra.insert("checkoutBranch".into(), Value::Bool(true));
                            (
                                AgentThreadWorktree {
                                    mode: "independent".into(),
                                    status: "pending".into(),
                                    path: None,
                                    repository_root: None,
                                    branch: Some(prepared.branch.clone()),
                                    base_branch: None,
                                    start_from_origin: None,
                                    existing_worktree_path: None,
                                    reused: None,
                                    temporary_branch: None,
                                    error: None,
                                    git: None,
                                    extra,
                                },
                                format!("PR #{} will be checked out on {} in a new worktree when you send.", view.number, prepared.branch),
                            )
                        };
                        send_outcome(&mut guard, Some(Box::new(view)), Some(wt), Some(None), Ok(notice));
                    }
                    Err(err) => {
                        send_outcome(&mut guard, None, None, None, Err(ChangeRefused::from(err.message().to_string())));
                    }
                }
                return;
            }

            // Local mode: hold checkout, optionally switch draft to shared, run `gh pr checkout`, refresh Git status.
            let switch_draft_to_shared = draft && !matches!(working.worktree.as_ref(), Some(wt) if wt.mode == "shared");
            let target_checkout = if switch_draft_to_shared && !project_path.is_empty() {
                project_path.clone()
            } else {
                checkout
            };
            let held = crate::worktree_reclaim::threads_in_checkout(&target_checkout, &candidates)
                .map_err(ChangeRefused::from)
                .and_then(|(key, sharing)| hold_checkout(&self_tx, &thread_id, &target_checkout, key, sharing));
            if let Err(refused) = held {
                send_outcome(&mut guard, None, None, None, Err(refused));
                return;
            }
            guard.checkout_held = true;
            guard.folder = working
                .worktree
                .as_ref()
                .and_then(|wt| wt.path.clone())
                .filter(|f| hold_folder(&self_tx, &thread_id, f, false).is_some());
            let (mut current, cwd_res) = if switch_draft_to_shared {
                let selection = crate::worktree_reclaim::WorkingCopySelection {
                    shared: true,
                    base_branch: None,
                    start_from_origin: None,
                    existing_worktree_path: None,
                };
                match crate::worktree_reclaim::selected_working_copy(&data_directory, &project_path, &selection) {
                    Ok(shared) => {
                        let path = shared.path.clone().unwrap_or_else(|| project_path.clone());
                        (Some(shared), Ok(path))
                    }
                    Err(e) => (None, Err(e)),
                }
            } else {
                crate::git_local::prepare_folder(&data_directory, &working)
            };
            let (out_view, out_wt, out_wd, res) = match cwd_res {
                Err(words) => (None, current, None, Err(ChangeRefused::from(words))),
                Ok(cwd) => match service.checkout_local(&cwd, &view.url) {
                    Err(err) => {
                        // Keep `worktree` and `workingDirectory` in sync if a draft was switched to shared (workspace.ts:2271-2282).
                        let wd = switch_draft_to_shared.then_some(Some(cwd));
                        (None, current, wd, Err(ChangeRefused::from(err.message().to_string())))
                    }
                    Ok(()) => {
                        crate::ops::invalidate_refs_cache(&cwd);
                        current = crate::git_local::inspect_after_change(current, true);
                        let mut wt_out = current.or_else(|| working.worktree.clone());
                        let mut branch_name: Option<String> = None;
                        if let Some(ref mut wt) = wt_out {
                            let git_val = probe_git_worktree(&cwd);
                            branch_name = git_val
                                .get("branch")
                                .and_then(Value::as_str)
                                .map(ToString::to_string)
                                .or_else(|| wt.branch.clone());
                            wt.git = Some(git_val);
                        }
                        let notice = match branch_name.as_deref().filter(|b| !b.is_empty()) {
                            Some(b) => format!("Checked out PR #{} on {b}.", view.number),
                            None => format!("Checked out PR #{}.", view.number),
                        };
                        let wd: Option<Option<String>> = draft.then_some(Some(cwd));
                        (Some(Box::new(view)), wt_out, wd, Ok(notice))
                    }
                },
            };
            send_outcome(&mut guard, out_view, out_wt, out_wd, res);
        });
    }

    /// Chooses a thread's working copy before its first send (`configure-thread-working-copy`),
    /// refused for Watcher's own threads, a thread Sotto does not know, and one that has started or already has a folder of
    /// its own, in Node's words and order. Then, off the coordinator's thread, with a read of the chosen folder's checkout
    /// held so no change to it starts meanwhile, the shared project folder is read with Git, or the worktree to make or
    /// take at the first send is recorded. No folder is made, changed or removed.
    fn cmd_configure_thread_working_copy(&mut self, lane: Option<String>, client: ClientContext, command: &Map<String, Value>, reply: oneshot::Sender<Result<Value, CoordinatorError>>) {
        let Some(selection) = crate::worktree_reclaim::WorkingCopySelection::from_command(command) else {
            return self.finish_sync_command(lane, &client, Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())), reply);
        };
        self.error = None;
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default().to_string();
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            return self.refuse_sync_command(lane, &client, UNKNOWN_THREAD.into(), reply);
        };
        let watcher = match thread.kind.as_deref() {
            Some("watcher-history") => Some(WATCHER_HISTORY_REFUSED),
            Some("watcher") => Some(WATCHER_FOLDER_FIXED),
            _ => None,
        };
        if let Some(words) = watcher {
            return self.refuse_sync_command(lane, &client, words.into(), reply);
        }
        // This host keeps no creation of its own threads, so one with none has not started, as Node's `unstarted` one.
        let creation = self.creations.iter().find(|c| c.get("threadId").and_then(Value::as_str) == Some(thread_id.as_str()));
        let unstarted = creation.is_none_or(|c| c.get("phase").and_then(Value::as_str) == Some("unstarted"));
        let own_folder = thread.worktree.as_ref().is_some_and(|wt| wt.mode == "independent" && wt.path.is_some());
        // A turn or a sent message says a thread has started whatever its record says.
        let started = session_started(thread) || thread.last_user_message_id.is_some();
        if started || !unstarted || own_folder {
            return self.refuse_sync_command(lane, &client, "This thread already has a working folder. Start a new thread to choose another one.".into(), reply);
        }
        let Some(project) = self.projects.iter().find(|p| p.id == thread.project_id).map(|p| p.path.clone()) else {
            return self.refuse_sync_command(lane, &client, "Choose an available project.".into(), reply);
        };
        let folder = selection.read_folder(&project).map(ToString::to_string);
        let (self_tx, data_directory) = (self.self_tx.clone(), self.data_directory.clone());
        tokio::task::spawn_blocking(move || {
            let held = match &folder {
                Some(folder) => crate::worktree_reclaim::checkout_key(folder).and_then(|key| hold_checkout_read(&self_tx, &thread_id, key)).map(|()| true),
                None => Ok(false),
            };
            let read_held = held == Ok(true);
            let result = held.and_then(|_| crate::worktree_reclaim::selected_working_copy(&data_directory, &project, &selection));
            let outcome = AsyncCommandOutcome::WorkingCopyChosen { thread_id, read_held, result };
            let _ = self_tx.send(ActorMessage::AsyncCommandDone { lane, client, outcome: Box::new(outcome), reply });
        });
    }

    /// The folder whose checkout a thread works in, as Node's `threadCheckoutFolder`: its own worktree's recorded folder,
    /// which is its identity even while it is missing; for a worktree Sotto removed, its project's; otherwise its working
    /// folder, or its project's.
    fn checkout_folder(&self, thread: &AgentThread) -> String {
        let project = || self.projects.iter().find(|p| p.id == thread.project_id).map(|p| p.path.clone()).unwrap_or_default();
        match thread.worktree.as_ref() {
            Some(wt) if wt.mode == "independent" && wt.reclaimed() => project(),
            Some(wt) if wt.mode == "independent" && wt.path.is_some() => wt.path.clone().unwrap_or_default(),
            // A draft pointed at an existing worktree is in that worktree's checkout, as Node's `threadRepositoryFolder`.
            Some(wt) if wt.path.is_none() && wt.existing_worktree_path.is_some() => wt.existing_worktree_path.clone().unwrap_or_default(),
            _ => thread.working_directory.clone().unwrap_or_else(project),
        }
    }

    /// Every other thread that may work in a checkout, with its checkout folder, as Node's `threadsInCheckout` takes them:
    /// not an archived thread, nor one whose own worktree is not made yet or was removed.
    fn checkout_candidates(&self, thread_id: &str) -> Vec<(String, String)> {
        self.threads
            .iter()
            .filter(|t| t.id != thread_id && !has_time(t.extra.get("archivedAt").and_then(Value::as_str)))
            .filter(|t| {
                !t.worktree.as_ref().is_some_and(|wt| wt.mode == "independent" && (wt.path.is_none() && wt.existing_worktree_path.is_none() || wt.reclaimed()))
            })
            .map(|t| (t.id.clone(), self.checkout_folder(t)))
            .collect()
    }

    /// Holds a thread's checkout for a change, or says in Node's words what holds it, as Node's
    /// `acquireCheckoutMutationInFolder` reserves it: another change holding it, then a send on its way in it, then each
    /// thread in it, the changing thread first, that waits on an answer, works, loads its history or holds work. A
    /// refusal names the thread that holds the checkout where one does, as Node's `CheckoutHeldRefusal`.
    fn hold_checkout_now(&mut self, thread_id: &str, folder: String, key: String, sharing: Vec<String>) -> Result<(), ChangeRefused> {
        let mut threads = vec![thread_id.to_string()];
        threads.extend(sharing.into_iter().filter(|id| id != thread_id));
        let title = |id: &str| self.threads.iter().find(|t| t.id == id).map(|t| t.title.clone()).unwrap_or_default();
        if self.checkout_holds.values().any(|hold| hold.folder == folder || hold.key == key || threads.iter().any(|id| hold.threads.contains(id))) {
            return Err(CheckoutHolder::GitAction.refused(None));
        }
        if self.checkout_removals.values().any(|held| held == &key) {
            return Err(CheckoutHolder::RemoveFolder.refused(None));
        }
        // A working copy being chosen reads this checkout, and Node's guard refuses a change while anything reads it.
        if let Some((reading, read)) = self.checkout_reads.iter().find(|(_, read)| read.key == key) {
            return Err(CheckoutHolder::Preparation(read.title.clone()).refused(Some(reading)));
        }
        if let Some(sending) = threads.iter().find(|id| self.in_flight_sends.contains_key(id.as_str())) {
            return Err(CheckoutHolder::Send(title(sending)).refused(Some(sending)));
        }
        for id in &threads {
            if let Some(holder) = self.threads.iter().find(|t| &t.id == id).and_then(|t| self.checkout_work_holder(t)) {
                return Err(holder.refused(Some(id)));
            }
        }
        let threads = threads.into_iter().collect();
        self.checkout_holds.insert(thread_id.to_string(), CheckoutHold { folder, key, threads });
        Ok(())
    }

    /// Holds a target checkout folder for `bring-changes-back` under `hold_key`, checking `threads` in order
    /// (the parent thread first) without inserting `hold_key` itself as a thread ID.
    fn hold_target_checkout_now(
        &mut self,
        hold_key: &str,
        folder: String,
        key: String,
        threads: Vec<String>,
    ) -> Result<(), ChangeRefused> {
        let title = |id: &str| {
            self.threads
                .iter()
                .find(|t| t.id == id)
                .map(|t| t.title.clone())
                .unwrap_or_default()
        };
        if self
            .checkout_holds
            .values()
            .any(|hold| hold.folder == folder || hold.key == key || threads.iter().any(|id| hold.threads.contains(id)))
        {
            return Err(CheckoutHolder::GitAction.refused(None));
        }
        if self.checkout_removals.values().any(|held| held == &key) {
            return Err(CheckoutHolder::RemoveFolder.refused(None));
        }
        if let Some((reading, read)) = self.checkout_reads.iter().find(|(_, read)| read.key == key) {
            return Err(CheckoutHolder::Preparation(read.title.clone()).refused(Some(reading)));
        }
        if let Some(sending) = threads.iter().find(|id| self.in_flight_sends.contains_key(id.as_str())) {
            return Err(CheckoutHolder::Send(title(sending)).refused(Some(sending)));
        }
        for id in &threads {
            if let Some(holder) = self
                .threads
                .iter()
                .find(|t| &t.id == id)
                .and_then(|t| self.checkout_work_holder(t))
            {
                return Err(holder.refused(Some(id)));
            }
        }
        let threads = threads.into_iter().collect();
        self.checkout_holds
            .insert(hold_key.to_string(), CheckoutHold { folder, key, threads });
        Ok(())
    }

    /// Holds a read of the checkout keyed `key` while a thread's working copy is chosen, or says in Node's words what
    /// change holds it, as Node's `acquireIdentity(key, 'read')`: only a change refuses a read, and a read never holds a send.
    fn hold_checkout_read_now(&mut self, thread_id: &str, key: String) -> Result<(), String> {
        if self.checkout_holds.values().any(|hold| hold.key == key) {
            return Err(CheckoutHolder::GitAction.change_refused());
        }
        if self.checkout_removals.values().any(|held| held == &key) {
            return Err(CheckoutHolder::RemoveFolder.change_refused());
        }
        let title = self.threads.iter().find(|t| t.id == thread_id).map(|t| t.title.clone()).unwrap_or_default();
        self.checkout_reads.insert(thread_id.to_string(), CheckoutRead { key, title });
        Ok(())
    }

    /// Holds the checkout keyed `key` for a removal of a thread's own worktree folder, or says in Node's words what holds
    /// it, as Node's `acquireIdentity(key, 'mutation')` checks: another change holding it first, then a choice of working
    /// copy reading it.
    fn hold_checkout_removal_now(&mut self, thread_id: &str, key: String) -> Result<(), String> {
        if self.checkout_holds.values().any(|hold| hold.key == key) {
            return Err(CheckoutHolder::GitAction.change_refused());
        }
        if self.checkout_removals.values().any(|held| held == &key) {
            return Err(CheckoutHolder::RemoveFolder.change_refused());
        }
        if let Some(read) = self.checkout_reads.values().find(|read| read.key == key) {
            return Err(CheckoutHolder::Preparation(read.title.clone()).change_refused());
        }
        self.checkout_removals.insert(thread_id.to_string(), key);
        Ok(())
    }

    /// What a thread holds its checkout with, as Node's `checkoutWorkHolder`: a question for the user, a turn, its history
    /// loading or not loaded, or work of its own that has not gone.
    fn checkout_work_holder(&self, thread: &AgentThread) -> Option<CheckoutHolder> {
        let title = thread.title.clone();
        let history = thread.extra.get("historyStatus").and_then(Value::as_str);
        if !thread.requests.is_empty() {
            Some(CheckoutHolder::WaitingAnswer(title))
        } else if thread.status == "running" {
            Some(CheckoutHolder::Turn(title))
        } else if history == Some("loading") {
            Some(CheckoutHolder::HistoryLoading(title))
        } else if history == Some("error") {
            Some(CheckoutHolder::HistoryError(title))
        } else {
            self.pending_work_holder(&thread.id, title)
        }
    }

    /// Why a thread's own work holds its checkout, as Node's `pendingThreadWorkReason`: a send whose delivery is not
    /// confirmed, follow-ups that failed or are paused, or any other work `pending_thread_work` counts.
    fn pending_work_holder(&self, thread_id: &str, title: String) -> Option<CheckoutHolder> {
        if !self.pending_thread_work(thread_id) {
            return None;
        }
        let items: Vec<_> = self.followups.items().iter().filter(|i| i.thread_id == thread_id && !crate::watcher::is_waiting_wake_up(i)).collect();
        let node_uncertain = self.agents_json_extra.get("deliveries").and_then(Value::as_array).is_some_and(|deliveries| {
            deliveries.iter().any(|d| {
                let flag = |key: &str| d.get(key) == Some(&Value::Bool(true));
                d.get("threadId").and_then(Value::as_str) == Some(thread_id) && d.get("status").and_then(Value::as_str) == Some("uncertain") && !(flag("setAside") && flag("updatesResumed"))
            })
        });
        Some(if items.iter().any(|i| i.status == "uncertain") || self.deliveries.iter().any(|d| d.thread_id == thread_id && d.status == "uncertain") || node_uncertain {
            CheckoutHolder::UncertainSend(title)
        } else if items.iter().any(|i| i.status == "failed") {
            CheckoutHolder::FailedFollowups(title)
        } else if items.iter().any(|i| i.status == "paused") {
            CheckoutHolder::PausedFollowups(title)
        } else {
            CheckoutHolder::PendingWork(title)
        })
    }

    /// What holds a send's checkout, as Node's send reserves it (`executeGuarded`): a change to a checkout any thread in
    /// it is sent to waits for, by the thread or by the checkout's folder. A thread whose own worktree is not made yet, or
    /// was removed, has none to hold.
    fn send_checkout_holder(&self, thread: &AgentThread) -> Option<CheckoutHolder> {
        if self.checkout_holds.is_empty() || thread.worktree.as_ref().is_some_and(|wt| wt.mode == "independent" && (wt.path.is_none() && wt.existing_worktree_path.is_none() || wt.reclaimed())) {
            return None;
        }
        let folder = self.checkout_folder(thread);
        self.checkout_holds.values().any(|hold| hold.threads.contains(&thread.id) || hold.folder == folder).then_some(CheckoutHolder::GitAction)
    }

    /// Reads the Git status of a thread's folder off the coordinator's thread, as the window's own read of a thread starts
    /// one. A folder being removed, one Sotto removed, and one held while its branch or record changes have no status to
    /// read (`gitStatusFolder`).
    fn read_git_status(&mut self, thread_id: &str) {
        let Some(path) = self
            .threads
            .iter()
            .find(|t| t.id == thread_id)
            .and_then(|t| t.worktree.as_ref())
            .filter(|wt| !wt.reclaimed())
            .and_then(|wt| wt.path.clone())
            .filter(|path| !self.held_worktree_folders.contains(path))
        else {
            return;
        };
        *self.git_probes_running.entry(path.clone()).or_default() += 1;
        let (thread_id, tx) = (thread_id.to_string(), self.self_tx.clone());
        tokio::task::spawn_blocking(move || {
            let git = probe_git_worktree(&path);
            let _ = tx.send(ActorMessage::GitStatusReady { thread_id, folder: path, git });
        });
    }

    /// Answers a removal's hold on its folder: for Delete thread…, whether anything that began meanwhile keeps the
    /// thread, which lets the folder go again.
    fn answer_folder_hold(&mut self, folder: &str, waiter: FolderWaiter) {
        let late = if waiter.recheck {
            self.clear_hold(&waiter.thread_id).or_else(|| self.threads.iter().find(|t| t.id == waiter.thread_id).map_or(Some(KeptReason::Hidden), deletion_hold))
        } else {
            None
        };
        // A thread kept lets the folder go, as does a removal that stopped waiting; either way, its one hold ends once.
        let kept = late.is_some();
        if waiter.reply.send(late).is_err() || kept {
            self.held_worktree_folders.release(folder);
        }
    }

    /// A thread's worktree record as its folder's removal, a refresh or a branch switch left it, kept in `workspace.json`.
    fn keep_worktree_record(&mut self, thread_id: &str, record: AgentThreadWorktree) {
        if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
            thread.worktree = Some(record);
            self.save_workspace();
            self.shell_dirty = true;
        }
    }

    /// Why a thread is not deleted now, in Node's words, or the thread's own worktree folder that goes first: what the
    /// coordinator keeps it for (`clearHold`), then what the workspace keeps it for (`deletionHold`). A store that did not
    /// open cannot erase a word, so nothing is deleted, not even a folder (ADR-0140 decision 4).
    fn delete_hold(&self, thread_id: &str, title: &str) -> Result<Option<AgentThreadWorktree>, String> {
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id).filter(|_| !self.cleared.contains(thread_id)) else {
            return Err(format!("Sotto could not find “{title}”. Nothing was deleted."));
        };
        if let Some(kept) = self.clear_hold(thread_id).or_else(|| deletion_hold(thread)) {
            eprintln!("[Sotto] thread-clear-kept {}", kept.code());
            return Err(format!("“{title}” was not deleted: {}. Nothing was deleted.", kept.words()));
        }
        if SubagentStore::open(&self.data_directory.join("subagents.sqlite")).is_err() {
            return Err("Sotto could not open its thread history, so it deleted nothing. Restart Sotto and try again.".into());
        }
        Ok(own_worktree(thread).and(thread.worktree.clone()))
    }

    /// Deletes a thread, finally (ADR-0140 decision 4), as Node's workspace `deleteThreads` and coordinator
    /// `forgetDeletedThreads` do for one: checked once more, its sub-agent rosters and then its history erased, its record,
    /// creation record and alias gone, other threads' links to it gone, its ID on the cleared list, and what the coordinator
    /// kept of it let go. Its branch and the provider's own transcript are kept. `Err` holds Node's words for why not.
    fn erase_thread(&mut self, thread_id: &str) -> Result<(), String> {
        // Whatever began in the moment between the thread's checks and this removal keeps it.
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            return Err("Sotto could not find this thread. Nothing was deleted.".into());
        };
        if let Some(kept) = self.clear_hold(thread_id).or_else(|| deletion_hold(thread)) {
            eprintln!("[Sotto] thread-clear-kept {}", kept.code());
            return Err(kept.words().into());
        }
        let ids = vec![thread_id.to_string()];
        // A store that did not open cannot erase a word, so nothing is deleted (ADR-0140 decision 4).
        let subagents = SubagentStore::open(&self.data_directory.join("subagents.sqlite"))
            .map_err(|_| "Sotto could not open its thread history, so it deleted nothing. Restart Sotto and try again.".to_string())?;
        // Each store erases in one transaction, the sub-agent lists first, so a failure loses at most those lists.
        subagents
            .forget_many(&ids)
            .map_err(|_| format!("Sotto could not erase these threads' history, so it kept them. {DELETION_FOLDERS_WORDS} Restore access to local storage and try again."))?;
        drop(subagents);
        self.thread_store.forget_many(&ids).map_err(|_| {
            format!("Sotto could not erase these threads' history, so it kept them, but their sub-agent lists are gone. {DELETION_FOLDERS_WORDS} Restore access to local storage and try again.")
        })?;
        let gone: HashSet<String> = ids.iter().cloned().collect();
        self.threads.retain(|t| !gone.contains(&t.id));
        for other in &mut self.threads {
            unlink_from(other, &gone);
        }
        self.creations.retain(|item| item.get("threadId").and_then(Value::as_str).is_none_or(|id| !gone.contains(id)));
        // The thread's own provider forgets its alias record, as Node's `ThreadRegistry.forgetThread` asks the adapter its
        // binding names, while threads.json still binds the thread to the key its record has on disk.
        for id in &ids {
            if let Some(adapter) = self.thread_bindings.get(id).and_then(|binding| self.providers.get(&binding.provider)) {
                adapter.forget_thread(id);
            }
        }
        self.cleared_thread_ids.extend(ids.iter().cloned());
        self.cleared.extend(ids.iter().cloned());
        forget_unlinked_pull_requests(&mut self.file_extra, |id| gone.contains(id));
        // The adapter's alias record goes with it; Node also has each adapter forget what it holds in memory.
        self.thread_bindings.retain(|id, _| !gone.contains(id));
        self.details.retain(|id, _| !gone.contains(id));
        self.dirty_details.retain(|id| !gone.contains(id));
        self.answers_in_flight.retain(|id, _| !gone.contains(id));
        self.answer_revisions.retain(|id, _| !gone.contains(id));
        // What the coordinator kept of it: its drafts, delivery receipts, queued prompts and their receipts, attachment
        // previews, and being the active or a shown thread.
        self.thread_drafts.forget_threads(&gone);
        if self.draft_thread_id.as_ref().is_some_and(|id| gone.contains(id)) {
            self.clear_legacy_draft();
        }
        self.skill_catalogs.retain(|item| {
            item.get("threadId")
                .and_then(Value::as_str)
                .is_none_or(|id| !gone.contains(id))
        });
        self.skill_read_revisions.retain(|id, _| !gone.contains(id));
        self.scheduled_restarts.retain(|id| !gone.contains(id));
        self.bring_back_questions
            .retain(|k, _| !gone.contains(k.split('\0').next().unwrap_or(k.as_str())));
        self.deliveries.retain(|d| !gone.contains(&d.thread_id));
        self.forget_saved_agents_records(&gone);
        let watchers = watcher_thread_ids(&self.threads);
        let _ = self.followups.forget_threads(&gone, &watchers);
        self.previews.forget_threads(&gone);
        if self.active_thread_id.as_ref().is_some_and(|id| gone.contains(id)) {
            self.active_thread_id = None;
        }
        for shown in self.observations.values_mut() {
            shown.retain(|id| !gone.contains(id));
        }
        self.save_workspace();
        self.shell_dirty = true;
        Ok(())
    }

    /// What deleted threads left in the records of Node's `agents.json` this host carries as they were, cleared as Node's
    /// `forgetDeletedThreads` clears them: their deliveries and delivered prompt digests, the composer's draft, its
    /// words, images and binding, when it was theirs (`clearDraft`), and the active thread when it was one of them.
    fn forget_saved_agents_records(&mut self, gone: &HashSet<String>) {
        let extra = &mut self.agents_json_extra;
        let theirs = |value: Option<&Value>| value.and_then(Value::as_str).is_some_and(|id| gone.contains(id));
        for key in ["deliveries", "deliveredPromptDigests"] {
            if let Some(Value::Array(items)) = extra.get_mut(key) {
                items.retain(|item| !theirs(item.get("threadId")));
            }
        }
        if theirs(extra.get("draftThreadId")) {
            extra.insert("draft".into(), Value::String(String::new()));
            extra.insert("draftAttachments".into(), Value::Array(Vec::new()));
            extra.insert("draftThreadId".into(), Value::Null);
            extra.insert("draftRequestId".into(), Value::Null);
            extra.insert("manualDraftId".into(), Value::Null);
            extra.insert("composing".into(), Value::Bool(false));
        }
        if theirs(extra.get("activeThreadId")) {
            extra.insert("activeThreadId".into(), Value::Null);
        }
    }

    /// Settles or restores a thread or a project from a command. One that is not there is turned down in the host's
    /// state, as Node's command path turns down every failure, and the next command clears it.
    fn cmd_set_workspace_settled(&mut self, command: &Map<String, Value>, target: SettledTarget, settle: bool) -> Result<(), CoordinatorError> {
        let id = match target {
            SettledTarget::Project => required_id(command, "projectId", PROVIDER_ENTITY_ID_MAX)?,
            SettledTarget::Thread => required_id(command, "threadId", THREAD_ID_MAX)?,
        };
        // As Node's command path: the error clears as the command starts, and a failure is both the error and the notice.
        match self.set_workspace_settled(target, id, settle) {
            Ok(()) => {
                self.error = None;
                self.notice = if settle { "Moved to Settled." } else { "Restored." }.into();
            }
            Err(words) => self.command_refused(words),
        }
        Ok(())
    }

    /// Widens a thread's window back for a pane that asked for earlier messages, as Node's `load-earlier-messages`. This
    /// host sends every client a thread's whole history, so there is nothing earlier to load, and the answer is the host's
    /// state as it stands. A thread the host does not hold is turned down in the host's state, as Node's command path
    /// turns down every failure.
    fn cmd_load_earlier_messages(&mut self, command: &Map<String, Value>) -> Result<(), CoordinatorError> {
        let thread_id = required_id(command, "threadId", THREAD_ID_MAX)?;
        if command.get("throughMessageId").is_some() {
            required_id(command, "throughMessageId", THREAD_ID_MAX)?;
        }
        if self.threads.iter().any(|t| t.id == thread_id) {
            self.error = None;
        } else {
            self.command_refused("This thread is not known to Sotto. Refresh and select it again.".into());
        }
        Ok(())
    }

    /// Saves a thread's draft, as Node's `saveThreadDraft` saves a socket client's: checked as `stageThreadDraft` checks
    /// it, kept in `agents.json`, and what is turned down is said in this answer alone. An image the host no longer
    /// keeps is left out and the text saved, so typing is never lost, and the answer says so.
    fn cmd_save_thread_draft(&mut self, command: &Map<String, Value>) -> Result<Option<String>, CoordinatorError> {
        let thread_id = required_id(command, "threadId", THREAD_ID_MAX)?.to_string();
        let draft_id = required_uuid(command, "draftId")?;
        let seen = match command.get("expectedDraftId") {
            None => SeenRevision::Unsaid,
            Some(Value::Null) => SeenRevision::NoDraft,
            Some(_) => SeenRevision::Revision(required_uuid(command, "expectedDraftId")?),
        };
        let request_id = match command.get("requestId") {
            None | Some(Value::Null) => None,
            Some(_) => Some(required_id(command, "requestId", THREAD_ID_MAX)?.to_string()),
        };
        // Node's schema: a form digest only with the question it was made for, and only the manual composer.
        let digest_read = command.get("questionsDigest").is_none_or(|d| {
            d.as_str().is_some_and(|d| d.len() == 64 && d.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())) && request_id.is_some()
        });
        if !digest_read || command.get("composer").is_some_and(|c| c != "manual") {
            return Err(CoordinatorError::invalid("Use the original question ID with its form digest."));
        }
        let text = command
            .get("text")
            .and_then(Value::as_str)
            .filter(|text| text.encode_utf16().count() <= AGENT_TEXT_MAX)
            .ok_or_else(|| CoordinatorError::invalid("text must be the draft's words."))?
            .to_string();
        let listed = command.get("attachments").map_or(Some(Vec::new()), |list| list.as_array().filter(|l| l.len() <= AGENT_MAX_ATTACHMENTS).cloned());
        let listed = listed.ok_or_else(|| CoordinatorError::invalid("attachments must be files staged on this host."))?;
        let mut attachments = Vec::new();
        let mut lost_image = false;
        for item in &listed {
            let id = item.get("id").and_then(Value::as_str).ok_or_else(|| CoordinatorError::invalid("attachments must be files staged on this host."))?;
            match self.staged.get(id).and_then(|entry| serde_json::to_value(&entry.handle).ok()) {
                Some(handle) if !attachments.contains(&handle) => attachments.push(handle),
                Some(_) => {}
                None => lost_image = true,
            }
        }
        let save = DraftSave { thread_id, draft_id, seen, text, attachments, skills: skill_references(command)?, files: file_references(command)?, request_id };
        let same = |t: &str, d: &str| t == save.thread_id && d == save.draft_id;
        let facts = DraftFacts {
            thread_known: self.threads.iter().any(|t| t.id == save.thread_id),
            queued: self.followups.receipts().iter().any(|r| same(&r.thread_id, &r.draft_id)),
            submitted: self.deliveries.iter().any(|d| same(&d.thread_id, &d.draft_id) && d.status != "failed"),
            queued_elsewhere: self.followups.receipts().iter().any(|r| r.draft_id == save.draft_id && r.thread_id != save.thread_id),
        };
        match self.thread_drafts.save(save, facts, now_iso()) {
            Ok(DraftSaved::Kept) => {
                self.save_workspace();
                self.shell_dirty = true;
                Ok(lost_image.then(|| DRAFT_IMAGE_NOT_SAVED.to_string()))
            }
            Ok(DraftSaved::AlreadySent) => Ok(None),
            Err(words) => Ok(Some(words)),
        }
    }

    /// Resolves the active question `requestId` for `thread_id` (`socketServer.ts:1678-1685`).
    fn draft_request_id_for(&self, thread_id: &str) -> Option<String> {
        if let Some(q_id) = self
            .threads
            .iter()
            .find(|t| t.id == thread_id)
            .and_then(|t| {
                t.requests
                    .iter()
                    .find(|r| r.get("kind").and_then(Value::as_str) == Some("question"))
                    .and_then(|r| r.get("id").and_then(Value::as_str))
            })
        {
            return Some(q_id.to_string());
        }
        if self.composing && self.draft_thread_id.as_deref() == Some(thread_id) {
            return self.draft_request_id.clone();
        }
        self.thread_drafts
            .get(thread_id)
            .and_then(|d| d.request_id.clone())
    }

    fn clear_legacy_draft(&mut self) {
        self.composing = false;
        self.draft.clear();
        self.draft_attachments.clear();
        self.draft_thread_id = None;
        self.draft_request_id = None;
        self.manual_draft_id = None;
    }

    fn verify_staged_attachments(&self, list: &[Value]) -> Result<Vec<Value>, String> {
        const MISSING_REMOTE_ATTACHMENT: &str =
            "An image in this message is no longer kept on its host. Remove it and attach it again. Nothing else was changed.";
        let mut verified = Vec::with_capacity(list.len());
        for item in list {
            let Some(id) = item.get("id").and_then(Value::as_str) else {
                return Err(MISSING_REMOTE_ATTACHMENT.into());
            };
            let Some(entry) = self.staged.get(id) else {
                return Err(MISSING_REMOTE_ATTACHMENT.into());
            };
            if let Some(digest) = item.get("digest").and_then(Value::as_str) {
                if digest != entry.handle.digest {
                    return Err(MISSING_REMOTE_ATTACHMENT.into());
                }
            }
            if let Some(size) = item.get("sizeBytes").and_then(Value::as_u64) {
                if size != entry.handle.size_bytes as u64 {
                    return Err(MISSING_REMOTE_ATTACHMENT.into());
                }
            }
            if let Ok(handle) = serde_json::to_value(&entry.handle) {
                if !verified.contains(&handle) {
                    verified.push(handle);
                }
            }
        }
        Ok(verified)
    }

    /// `babysit-pull-request` / `stop-babysitting` (`control.ts:3463-3481`): retired when
    /// `restart-stopped-threads` is active (ADR-0144, `src/host/index.ts:296-298`).
    fn cmd_babysit_command(&mut self, command: &Map<String, Value>) -> Result<(), CoordinatorError> {
        if !crate::remote_commands::valid_babysit_shape(command) {
            return Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message()));
        }
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default();
        if !self.threads.iter().any(|t| t.id == thread_id) {
            self.error = Some(NO_THREAD.into());
            self.shell_dirty = true;
            return Ok(());
        }
        self.error = Some(crate::thread_lifecycle::BABYSITTING_RETIRED.into());
        self.shell_dirty = true;
        Ok(())
    }

    /// `cancel-restart` (`control.ts:3401-3410`): cancels a scheduled limit restart if present.
    /// Owl headless hosts enable limit-restart tracking (`src/host/index.ts:184`), so when no restart
    /// is scheduled for the thread this returns `ok` with `CANCEL_RESTART_NONE` matching Node parity.
    fn cmd_cancel_restart(&mut self, command: &Map<String, Value>) -> Result<(), CoordinatorError> {
        if !crate::remote_commands::valid_thread_id_only_shape(command, "cancel-restart") {
            return Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message()));
        }
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default();
        if !self.threads.iter().any(|t| t.id == thread_id) {
            self.error = Some(NO_THREAD.into());
            self.shell_dirty = true;
            return Ok(());
        }
        self.notice = if self.scheduled_restarts.remove(thread_id) {
            crate::thread_lifecycle::CANCEL_RESTART_DONE.into()
        } else {
            crate::thread_lifecycle::CANCEL_RESTART_NONE.into()
        };
        self.error = None;
        self.shell_dirty = true;
        Ok(())
    }

    /// `stop-detached-run` (`control.ts:3390-3400`, `workspace.ts:1668-1672`).
    fn cmd_stop_detached_run(&mut self, command: &Map<String, Value>) -> Result<(), CoordinatorError> {
        if !crate::remote_commands::valid_stop_detached_run_shape(command) {
            return Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message()));
        }
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default();
        if !self.threads.iter().any(|t| t.id == thread_id) {
            self.error = Some(NO_THREAD.into());
            self.shell_dirty = true;
            return Ok(());
        }
        self.error = Some(crate::thread_lifecycle::DETACHED_RUN_ENDED.into());
        self.shell_dirty = true;
        Ok(())
    }

    /// `refresh-thread-skills` (`control.ts:3222-3239`): lists native skills asynchronously and updates `skillCatalogs`
    /// (recording an error catalog entry on failure without setting `self.error`).
    fn cmd_refresh_thread_skills(
        &mut self,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        if !crate::remote_commands::valid_refresh_skills_shape(command) {
            let _ = reply.send(Err(CoordinatorError::invalid(
                HostErrorCode::InvalidRequest.default_message(),
            )));
            return;
        }
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default().to_string();
        let force_reload = command.get("forceReload").and_then(Value::as_bool).unwrap_or(false);
        let rev = {
            let entry = self.skill_read_revisions.entry(thread_id.clone()).or_insert(0);
            *entry += 1;
            *entry
        };
        let error_catalog = |provider_id: &str, msg: &str| {
            json!({
                "threadId": thread_id,
                "providerId": provider_id,
                "cwd": "",
                "status": "error",
                "skills": [],
                "errors": [],
                "error": msg,
            })
        };
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            let catalog = error_catalog("codex", NO_THREAD);
            let _ = self.self_tx.send(ActorMessage::SkillsRefreshed {
                thread_id,
                revision: rev,
                catalog,
                client,
                reply,
            });
            return;
        };
        let provider_id = thread.provider_id.clone();
        let connected = thread_provider_connected(&self.provider_statuses, thread);
        let supports_skills = self.provider_offers(thread, |c| c.skills == Some(true));
        let cwd = self
            .resolve_thread_workspace(&thread_id)
            .map(|w| w.working_directory)
            .unwrap_or_default();
        let adapter = self.providers.get(&provider_id).cloned();
        if !connected || !supports_skills || adapter.is_none() {
            let catalog = error_catalog(&provider_id, "Reconnect this thread provider to browse its native skills.");
            let _ = self.self_tx.send(ActorMessage::SkillsRefreshed {
                thread_id,
                revision: rev,
                catalog,
                client,
                reply,
            });
            return;
        }
        let adapter = adapter.unwrap();
        let self_tx = self.self_tx.clone();
        tokio::spawn(async move {
            let catalog = match adapter.list_thread_skills(thread_id.clone(), cwd, force_reload).await {
                Ok(cat) => cat,
                Err(msg) => json!({
                    "threadId": thread_id,
                    "providerId": provider_id,
                    "cwd": "",
                    "status": "error",
                    "skills": [],
                    "errors": [],
                    "error": msg,
                }),
            };
            let _ = self_tx.send(ActorMessage::SkillsRefreshed {
                thread_id,
                revision: rev,
                catalog,
                client,
                reply,
            });
        });
    }

    /// `regenerate-thread-title` (`control.ts:3536-3541`, `threadTitles.ts:221-231`): asks the thread's own provider
    /// for a new title from its first exchange, never raising an error banner on failure.
    /// Respects both `historyEnabled` (`threadTitles.ts:224`) and `threadTitles` (`threadTitle.ts:61`) in `settings.json`,
    /// failing closed when `settings.json` exists and cannot be read.
    fn cmd_regenerate_thread_title(
        &mut self,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        if !crate::remote_commands::valid_thread_id_only_shape(command, "regenerate-thread-title") {
            let _ = reply.send(Err(CoordinatorError::invalid(
                HostErrorCode::InvalidRequest.default_message(),
            )));
            return;
        }
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default().to_string();
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            let _ = reply.send(Ok(self.build_shell(client.may_answer)));
            return;
        };
        let archived = has_time(thread.extra.get("archivedAt").and_then(Value::as_str));
        if thread.title_source.as_deref() == Some("user")
            || archived
            || !title_writing_allowed(&self.data_directory)
        {
            let _ = reply.send(Ok(self.build_shell(client.may_answer)));
            return;
        }
        // Match `control.ts:3551-3554`: read from the store when in-memory messages are empty or windowed.
        let stored_messages;
        let messages = match self.details.get(&thread_id) {
            Some(d) if !d.messages.is_empty() && d.earlier_available != Some(true) => d.messages.as_slice(),
            _ => {
                stored_messages = self.thread_store.read_messages(&thread_id).unwrap_or_default();
                stored_messages.as_slice()
            }
        };
        let Some(exchange) = crate::thread_lifecycle::first_exchange(messages) else {
            let _ = reply.send(Ok(self.build_shell(client.may_answer)));
            return;
        };
        let Some(provider) = self.providers.get(&thread.provider_id).cloned() else {
            let _ = reply.send(Ok(self.build_shell(client.may_answer)));
            return;
        };
        let is_watcher = matches!(thread.kind.as_deref(), Some("watcher" | "watcher-history"));
        let request = crate::thread_lifecycle::thread_title_request(&exchange);
        let self_tx = self.self_tx.clone();
        let tid_lookup = thread_id.clone();
        let threads_fn: crate::side_writing::SideWritingThreads = Arc::new(move |id| {
            let provider = Arc::clone(&provider);
            let tid_lookup = tid_lookup.clone();
            Box::pin(async move {
                if id == tid_lookup {
                    Some(crate::side_writing::SideWritingThread {
                        provider,
                        watcher: is_watcher,
                    })
                } else {
                    None
                }
            })
        });
        tokio::spawn(async move {
            let title = crate::side_writing::write_short_text(&threads_fn, &thread_id, &request).await;
            let _ = self_tx.send(ActorMessage::TitleRegenerated {
                thread_id,
                title,
                client,
                reply,
            });
        });
    }

    /// `start-thread-session` (`control.ts:2969-2980`): early-starts the provider session in the thread's lane;
    /// swallows errors silently, leaves `self.error` untouched, and does not broadcast when nothing changed.
    fn cmd_start_thread_session(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        if !crate::remote_commands::valid_thread_id_only_shape(command, "start-thread-session") {
            return self.finish_sync_command(
                lane,
                &client,
                Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())),
                reply,
            );
        }
        let finish_quiet = |this: &mut Self, lane: Option<String>, reply: oneshot::Sender<Result<Value, CoordinatorError>>| {
            this.release_lane(&lane);
            let _ = reply.send(Ok(this.build_shell(client.may_answer)));
            this.drain_lane(lane);
        };
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default().to_string();
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            return finish_quiet(self, lane, reply);
        };
        let archived = has_time(thread.extra.get("archivedAt").and_then(Value::as_str));
        let session_open = thread.extra.get("providerSessionOpen").and_then(Value::as_bool) == Some(true);
        if archived || session_open || !thread_provider_connected(&self.provider_statuses, thread) {
            return finish_quiet(self, lane, reply);
        }
        let Some(adapter) = self.providers.get(&thread.provider_id).cloned() else {
            return finish_quiet(self, lane, reply);
        };
        let cwd = self
            .resolve_thread_workspace(&thread_id)
            .map(|w| w.working_directory)
            .unwrap_or_default();
        struct SessionStartGuard {
            self_tx: mpsc::UnboundedSender<ActorMessage>,
            lane: Option<String>,
            client: Option<ClientContext>,
            reply: Option<oneshot::Sender<Result<Value, CoordinatorError>>>,
        }
        impl Drop for SessionStartGuard {
            fn drop(&mut self) {
                if let (Some(client), Some(reply)) = (self.client.take(), self.reply.take()) {
                    let _ = self.self_tx.send(ActorMessage::AsyncCommandDone {
                        lane: self.lane.take(),
                        client,
                        outcome: Box::new(AsyncCommandOutcome::StartThreadSession),
                        reply,
                    });
                }
            }
        }
        let guard = SessionStartGuard {
            self_tx: self.self_tx.clone(),
            lane,
            client: Some(client),
            reply: Some(reply),
        };
        tokio::spawn(async move {
            let _guard = guard;
            let _ = adapter.start_thread_session(thread_id, cwd).await;
        });
    }

    /// Spawns a non-blocking, unlaned check of connected provider clients in parallel.
    fn spawn_client_updates_check(
        &mut self,
        fresh: bool,
        only_providers: Option<HashSet<String>>,
        reply: Option<(ClientContext, oneshot::Sender<Result<Value, CoordinatorError>>)>,
    ) {
        let targets: Vec<(String, String)> = self
            .provider_statuses
            .values()
            .filter(|p| p.connection == "connected")
            .filter(|p| only_providers.as_ref().is_none_or(|only| only.contains(&p.id)))
            .filter_map(|p| {
                crate::provider_clients::extract_client_version(&p.version)
                    .map(|installed| (p.id.clone(), installed))
            })
            .collect();
        let moves_before = self.client_updates_mgr.snapshot_line_moves();
        let previous_snapshot = self.client_updates.clone();
        let provider_clients = Arc::clone(&self.provider_clients);
        let self_tx = self.self_tx.clone();
        let afresh = fresh || only_providers.is_some();
        self.client_checks_in_flight += 1;
        tokio::spawn(async move {
            let mut set = tokio::task::JoinSet::new();
            for (idx, (provider_id, installed)) in targets.into_iter().enumerate() {
                let pc = Arc::clone(&provider_clients);
                set.spawn(async move {
                    let row = pc.check(&provider_id, &installed, afresh).await;
                    (idx, row)
                });
            }
            let mut ordered: Vec<(usize, ClientUpdateRow)> = Vec::new();
            while let Some(joined) = set.join_next().await {
                if let Ok(item) = joined {
                    ordered.push(item);
                }
            }
            ordered.sort_by_key(|(idx, _)| *idx);
            let readings = ordered.into_iter().map(|(_, row)| row).collect();
            let _ = self_tx.send(ActorMessage::ClientUpdatesCheckDone {
                fresh,
                only_providers,
                moves_before,
                previous_snapshot,
                readings,
                reply,
            });
        });
    }

    /// `check-client-updates` (`control.ts:4763`, `clientUpdates.ts:162-230`).
    fn cmd_check_client_updates(
        &mut self,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        if !crate::remote_commands::valid_no_arg_command_shape(command, "check-client-updates") {
            let _ = reply.send(Err(CoordinatorError::invalid(
                HostErrorCode::InvalidRequest.default_message(),
            )));
            return;
        }
        if !self.configuration.check_client_updates {
            self.client_updates.clear();
            self.client_retry_deadline = None;
            self.error = None;
            self.shell_dirty = true;
            self.flush_dirty();
            let _ = reply.send(Ok(self.build_shell(client.may_answer)));
            return;
        }
        self.spawn_client_updates_check(true, None, Some((client, reply)));
    }

    /// `dismiss-client-updates` (`control.ts:4768`, `clientUpdates.ts:147-150`).
    fn cmd_dismiss_client_updates(
        &mut self,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        if !crate::remote_commands::valid_no_arg_command_shape(command, "dismiss-client-updates") {
            let _ = reply.send(Err(CoordinatorError::invalid(
                HostErrorCode::InvalidRequest.default_message(),
            )));
            return;
        }
        self.client_updates_mgr.dismiss(&self.client_updates, now_iso());
        self.error = None;
        self.shell_dirty = true;
        self.flush_dirty();
        let _ = reply.send(Ok(self.build_shell(client.may_answer)));
    }

    /// `queue-client-updates` (`control.ts:4766`, `clientUpdates.ts:290-307`).
    fn cmd_queue_client_updates(
        &mut self,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        if !crate::remote_commands::valid_client_updates_providers_shape(command, "queue-client-updates") {
            let _ = reply.send(Err(CoordinatorError::invalid(
                HostErrorCode::InvalidRequest.default_message(),
            )));
            return;
        }
        let providers: Vec<String> = command
            .get("providers")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(|v| v.as_str().map(ToString::to_string)).collect())
            .unwrap_or_default();
        self.error = None;
        match self.client_updates_mgr.queue(&providers, &mut self.client_updates) {
            Ok(_) => {
                self.shell_dirty = true;
                self.pump_client_updates();
            }
            Err(words) => {
                self.error = Some(words);
                self.shell_dirty = true;
            }
        }
        self.flush_dirty();
        let _ = reply.send(Ok(self.build_shell(client.may_answer)));
    }

    /// `cancel-client-updates` (`control.ts:4767`, `clientUpdates.ts:309-331`).
    fn cmd_cancel_client_updates(
        &mut self,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        if !crate::remote_commands::valid_client_updates_providers_shape(command, "cancel-client-updates") {
            let _ = reply.send(Err(CoordinatorError::invalid(
                HostErrorCode::InvalidRequest.default_message(),
            )));
            return;
        }
        let providers: Vec<String> = command
            .get("providers")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(|v| v.as_str().map(ToString::to_string)).collect())
            .unwrap_or_default();
        self.error = None;
        match self.client_updates_mgr.cancel(&providers, &mut self.client_updates) {
            Ok(()) => {
                self.shell_dirty = true;
            }
            Err(words) => {
                self.error = Some(words);
                self.shell_dirty = true;
            }
        }
        self.flush_dirty();
        let _ = reply.send(Ok(self.build_shell(client.may_answer)));
    }

    /// Drains queued client updates one at a time via `ProviderClients::install` (`runClientLine` /
    /// `updateOneClient`, `clientUpdates.ts:337-431`).
    fn pump_client_updates(&mut self) {
        let Some(provider) = self.client_updates_mgr.take_next_queued(&mut self.client_updates) else {
            return;
        };
        self.shell_dirty = true;
        let record = self
            .client_updates
            .iter()
            .find(|r| r.id == provider)
            .cloned();
        let before_installed = record
            .as_ref()
            .map(|r| r.installed.clone())
            .unwrap_or_default();
        let target_version = record
            .as_ref()
            .filter(|r| r.behind)
            .and_then(|r| r.published.clone());
        let total_steps = record.as_ref().and_then(|r| r.steps).unwrap_or(1);
        let provider_clients = Arc::clone(&self.provider_clients);
        let adapter = self.providers.get(&provider).cloned();
        let self_tx = self.self_tx.clone();
        let label = provider_label(&provider).to_string();
        tokio::spawn(async move {
            // Drop guard ensures `ClientUpdateFinished` is always delivered even if the install task
            // panics or is cancelled, so `updating_client` and the update line can never wedge (N2).
            struct FinishGuard {
                tx: Option<mpsc::UnboundedSender<ActorMessage>>,
                provider: String,
            }
            impl FinishGuard {
                fn disarm(&mut self) {
                    self.tx = None;
                }
            }
            impl Drop for FinishGuard {
                fn drop(&mut self) {
                    if let Some(tx) = self.tx.take() {
                        let _ = tx.send(ActorMessage::ClientUpdateFinished {
                            provider: std::mem::take(&mut self.provider),
                            outcome: Box::new(crate::client_updates::ClientUpdateFinishOutcome {
                                state: "failed".into(),
                                error: Some(
                                    "The update stopped unexpectedly. Your installed version is unchanged, and your threads kept working.".into(),
                                ),
                                step: None,
                                failure: Some("installer".into()),
                                printed: None,
                                refreshed_reading: None,
                            }),
                            notice: None,
                            provider_status: None,
                        });
                    }
                }
            }
            let mut guard = FinishGuard {
                tx: Some(self_tx.clone()),
                provider: provider.clone(),
            };
            let step_tx = self_tx.clone();
            let step_provider = provider.clone();
            let result = provider_clients
                .install(&provider, target_version.as_deref(), |step| {
                    if step > 1 {
                        let _ = step_tx.send(ActorMessage::ClientUpdateStep {
                            provider: step_provider.clone(),
                            step,
                        });
                    }
                })
                .await;
            if !result.ok {
                guard.disarm();
                let _ = self_tx.send(ActorMessage::ClientUpdateFinished {
                    provider,
                    outcome: Box::new(crate::client_updates::ClientUpdateFinishOutcome {
                        state: "failed".into(),
                        error: result.detail,
                        step: result.step.filter(|_| total_steps > 1),
                        failure: result.failure,
                        printed: result.printed,
                        refreshed_reading: None,
                    }),
                    notice: None,
                    provider_status: None,
                });
                return;
            }
            let handoff = if let Some(ref ad) = adapter {
                match ad.client_updated().await {
                    Ok(()) => None,
                    Err(msg) => Some(if msg.trim().is_empty() {
                        format!(
                            "{label} was updated, but Sotto could not move to the new version. Threads that are working carry on and nothing was lost. Connect {label} again to try the new version."
                        )
                    } else {
                        msg
                    }),
                }
            } else {
                None
            };
            let provider_status = adapter.as_ref().map(|ad| (ad.status(), ad.models()));
            let connected = provider_status
                .as_ref()
                .is_some_and(|(s, _)| s.connection == "connected");
            if !connected {
                guard.disarm();
                let _ = self_tx.send(ActorMessage::ClientUpdateFinished {
                    provider,
                    outcome: Box::new(crate::client_updates::ClientUpdateFinishOutcome {
                        state: "idle".into(),
                        error: None,
                        step: None,
                        failure: None,
                        printed: None,
                        refreshed_reading: None,
                    }),
                    notice: Some(format!(
                        "The installer finished. Connect {label} to see the version it runs now."
                    )),
                    provider_status,
                });
                return;
            }
            let running = provider_status
                .as_ref()
                .and_then(|(s, _)| crate::provider_clients::extract_client_version(&s.version));
            let refreshed_reading = if let Some(ref ver) = running {
                Some(provider_clients.check(&provider, ver, false).await)
            } else {
                None
            };
            // Re-read status right before reporting so a disconnect during `check()` is never overwritten.
            let latest_provider_status = adapter.as_ref().map(|ad| (ad.status(), ad.models()));
            let moved = running
                .as_deref()
                .is_some_and(|ver| !before_installed.is_empty() && ver != before_installed);
            let state = if moved { "updated" } else { "unchanged" };
            let notice = if moved && handoff.is_none() {
                Some(format!("{label} updated."))
            } else {
                None
            };
            guard.disarm();
            let _ = self_tx.send(ActorMessage::ClientUpdateFinished {
                provider,
                outcome: Box::new(crate::client_updates::ClientUpdateFinishOutcome {
                    state: state.into(),
                    error: handoff,
                    step: None,
                    failure: None,
                    printed: None,
                    refreshed_reading,
                }),
                notice,
                provider_status: latest_provider_status,
            });
        });
    }

    fn start_handover_due(&self, thread: &AgentThread, message_id: &str, is_wake_up: bool) -> bool {
        if is_wake_up {
            return false;
        }
        let Some(start) = thread.extra.get("startedFrom") else {
            return false;
        };
        if start.get("route").and_then(Value::as_str) != Some("handover") {
            return false;
        }
        let Some(handover) = start.get("handover").and_then(Value::as_object) else {
            return false;
        };
        if handover.contains_key("sent") {
            return false;
        }
        if thread
            .last_user_message_id
            .as_deref()
            .is_some_and(|id| id != message_id)
        {
            return false;
        }
        let has_prior_user = self
            .details
            .get(&thread.id)
            .is_some_and(|d| d.messages.iter().any(|m| m.role == "user" && m.id != message_id));
        !has_prior_user
    }

    fn mark_start_handover_sent(&mut self, thread_id: &str, sent: Option<Value>) {
        if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
            if let Some(handover) = thread
                .extra
                .get_mut("startedFrom")
                .and_then(Value::as_object_mut)
                .and_then(|s| s.get_mut("handover"))
                .and_then(Value::as_object_mut)
            {
                match sent {
                    Some(proof) => {
                        handover.insert("sent".into(), proof);
                    }
                    None => {
                        handover.remove("sent");
                    }
                }
                thread.updated_at = now_iso();
                self.save_workspace();
            }
        }
    }

    fn drop_start_handover(&mut self, thread_id: &str) {
        if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
            if let Some(start) = thread.extra.get_mut("startedFrom").and_then(Value::as_object_mut) {
                start.remove("handover");
                thread.updated_at = now_iso();
                self.save_workspace();
            }
        }
    }

    /// Captures lightweight inputs on the actor loop so `compute_start_handover_blocking`
    /// can perform SQLite reads inside `spawn_blocking` without stalling the coordinator.
    fn start_handover_context(&self, thread_id: &str) -> Option<StartHandoverContext> {
        let thread = self.threads.iter().find(|t| t.id == thread_id)?;
        let start = thread.extra.get("startedFrom")?;
        if start.get("route").and_then(Value::as_str) != Some("handover") {
            return None;
        }
        let handover = start.get("handover")?;
        if handover.get("sent").is_some() {
            return None;
        }
        let source_id = start.get("threadId").and_then(Value::as_str)?;
        let source = self.threads.iter().find(|t| t.id == source_id)?;
        if source.provider_id.is_empty() {
            return None;
        }
        let detail = self.details.get(&source.id);
        Some(StartHandoverContext {
            data_directory: self.data_directory.clone(),
            started_from: start.clone(),
            source_id: source.id.clone(),
            source_title: source.title.clone(),
            source_provider: source.provider_id.clone(),
            fallback_messages: detail.map(|d| d.messages.clone()).unwrap_or_default(),
            fallback_activities_len: detail.map_or(0, |d| d.activities.len()),
        })
    }

    /// Resolves new-thread defaults matching `resolveNewThreadPermission` / `nearestRuntimeMode` /
    /// `nearestReasoningEffort` (`src/shared/newThreadDefaults.ts:18-87` & `control.ts:3099-3116`),
    /// returning `(reasoning_effort, runtime_mode, provider_mode, needs_remote_grant)`.
    fn new_thread_defaults_for(&self, model: &AgentModel) -> (Option<String>, Option<String>, Option<String>, bool) {
        let configured_effort = self.configuration.new_thread_reasoning_effort.trim();
        let reasoning_effort = if configured_effort.is_empty() {
            None
        } else {
            let offered_all = model.reasoning_efforts.as_deref().unwrap_or(&[]);
            if offered_all.is_empty() {
                None
            } else if offered_all.iter().any(|e| e == configured_effort) {
                Some(configured_effort.to_string())
            } else {
                let reference_all = self
                    .configuration
                    .new_thread_model_id
                    .trim()
                    .strip_prefix("")
                    .filter(|s| !s.is_empty())
                    .and_then(|id| resolve_model(&self.models, id))
                    .and_then(|m| m.reasoning_efforts.as_deref())
                    .unwrap_or(offered_all);
                // Ultracode is only chosen by name (ADR-0148): exclude from both lists unless desired is "ultracode".
                let is_ultra = configured_effort == "ultracode";
                let reference: Vec<&str> = reference_all
                    .iter()
                    .map(String::as_str)
                    .filter(|&e| is_ultra || e != "ultracode")
                    .collect();
                let offered: Vec<&str> = offered_all
                    .iter()
                    .map(String::as_str)
                    .filter(|&e| is_ultra || e != "ultracode")
                    .collect();
                if offered.is_empty() || reference.len() < 2 {
                    None
                } else {
                    reference.iter().position(|&e| e == configured_effort).map(|at| {
                        let ratio = at as f64 / (reference.len() - 1) as f64;
                        let idx = (ratio * (offered.len() - 1) as f64).round() as usize;
                        offered[idx.min(offered.len() - 1)].to_string()
                    })
                }
            }
        };

        let mut runtime_mode: Option<String> = None;
        let mut provider_mode: Option<String> = None;
        let mut needs_grant = false;

        if let Some(pmodes) = model.provider_modes.as_deref().filter(|l| !l.is_empty()) {
            if let Some(entry) = pmodes.first() {
                if let Some(id) = entry.get("id").and_then(Value::as_str) {
                    provider_mode = Some(id.to_string());
                    if entry.get("allows").and_then(Value::as_str) != Some("nothing") {
                        needs_grant = true;
                    }
                }
            }
        } else if let Some(desired) = self.configuration.new_thread_runtime_mode.as_deref().filter(|s| !s.is_empty()) {
            if let Some(modes) = model.runtime_modes.as_deref().filter(|l| !l.is_empty()) {
                const MODE_ORDER: &[&str] = &["approval-required", "auto-accept-edits", "auto", "full-access"];
                let resolved = if modes.iter().any(|m| m == desired) {
                    Some(desired.to_string())
                } else if let Some(desired_idx) = MODE_ORDER.iter().position(|&m| m == desired) {
                    // Nearest mode at or below desired (safer), or else the least risky offered mode.
                    let safer = MODE_ORDER[..=desired_idx]
                        .iter()
                        .rev()
                        .find(|&&cand| modes.iter().any(|m| m == cand))
                        .map(|&m| m.to_string());
                    safer.or_else(|| {
                        modes
                            .iter()
                            .min_by_key(|m| MODE_ORDER.iter().position(|&o| o == m.as_str()).unwrap_or(usize::MAX))
                            .cloned()
                    })
                } else {
                    modes
                        .iter()
                        .min_by_key(|m| MODE_ORDER.iter().position(|&o| o == m.as_str()).unwrap_or(usize::MAX))
                        .cloned()
                };
                if let Some(ref m) = resolved {
                    if m != "approval-required" {
                        needs_grant = true;
                    }
                }
                runtime_mode = resolved;
            }
        }
        (reasoning_effort, runtime_mode, provider_mode, needs_grant)
    }

    /// `continue-agent` (`control.ts:4959-4988`, `workspace.ts:700-717`, #1028): continues one of a thread's
    /// agents as its own thread, either via a native Codex fork or a thin handover of its task and result.
    /// All SQLite and Git I/O runs off the coordinator actor loop via `spawn_blocking`.
    fn cmd_continue_agent(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let Some(parsed) = crate::thread_starts::ContinueAgentCommand::parse(command) else {
            return self.finish_sync_command(
                lane,
                &client,
                Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())),
                reply,
            );
        };
        let Some(source) = self.threads.iter().find(|t| t.id == parsed.thread_id).cloned() else {
            return self.finish_sync_with_refusal(
                lane,
                &client,
                Ok(Some("Select an available thread first.".into())),
                reply,
            );
        };
        if !self.host_connected() {
            return self.finish_sync_with_refusal(lane, &client, Ok(Some(NO_PROVIDER_ON_HOST.into())), reply);
        }
        let chosen_model_id = parsed.model_id.as_deref().unwrap_or(&source.model_id);
        let Some(model) = resolve_model(&self.models, chosen_model_id).cloned() else {
            return self.finish_sync_with_refusal(
                lane,
                &client,
                Ok(Some("That model or account is unavailable. Choose a ready model; Sotto will not switch your account. Nothing was made.".into())),
                reply,
            );
        };
        let provider_connected = self
            .provider_statuses
            .get(&model.provider_id)
            .is_some_and(|s| s.connection == "connected");
        if !provider_connected || !model.ready {
            return self.finish_sync_with_refusal(
                lane,
                &client,
                Ok(Some("That model or account is unavailable. Choose a ready model; Sotto will not switch your account. Nothing was made.".into())),
                reply,
            );
        }
        if self.threads.iter().any(|t| t.id == parsed.new_thread_id) {
            return self.finish_sync_with_refusal(
                lane,
                &client,
                Ok(Some("This thread already exists. Select it instead of creating it again.".into())),
                reply,
            );
        }
        let (reasoning_effort, runtime_mode, provider_mode, needs_grant) = self.new_thread_defaults_for(&model);
        if !client.may_answer && needs_grant {
            return self.finish_sync_with_refusal(lane, &client, Ok(Some(REMOTE_PERMISSION_DENIED.into())), reply);
        }
        if matches!(source.kind.as_deref(), Some("watcher" | "watcher-history" | "personal"))
            || source.extra.get("councilJudge") == Some(&Value::Bool(true))
            || source.provider_id.is_empty()
        {
            return self.finish_sync_with_refusal(
                lane,
                &client,
                Ok(Some("This thread’s agents can’t be continued as threads. Nothing was made.".into())),
                reply,
            );
        }
        let Some(project) = self.projects.iter().find(|p| p.id == source.project_id).cloned() else {
            return self.finish_sync_with_refusal(lane, &client, Ok(Some("Unknown project.".into())), reply);
        };
        let trimmed_base = parsed
            .base_branch
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(ref base) = trimmed_base {
            if !crate::ops::is_valid_git_base_ref(base) {
                return self.finish_sync_with_refusal(lane, &client, Ok(Some("Invalid base branch name.".into())), reply);
            }
        }
        // Matching `workspace.ts:710`: Codex source without `handover: true` routes to Codex native fork
        // regardless of `model.provider_id` (so Codex refuses a non-Codex model rather than silently falling back).
        let native_fork = !parsed.handover && source.provider_id == "codex";
        let adapter = native_fork.then(|| self.providers.get(&source.provider_id).cloned()).flatten();
        if native_fork && adapter.is_none() {
            return self.finish_sync_with_refusal(
                lane,
                &client,
                Ok(Some(format!("{} has no fork of its own, so nothing was made.", provider_label(&source.provider_id)))),
                reply,
            );
        }
        let data_dir = self.data_directory.clone();
        let self_tx = self.self_tx.clone();
        let selection_revision = self.selection_revision;
        let source_own_worktree = source
            .worktree
            .as_ref()
            .filter(|w| w.mode == "independent")
            .and_then(|w| w.path.clone().or_else(|| w.existing_worktree_path.clone()));
        let wants_fresh_independent = parsed.working_copy.as_deref() == Some("independent");
        let start_from_origin = parsed.start_from_origin;
        let new_thread_id = parsed.new_thread_id;
        let agent_id = parsed.agent_id;
        if adapter.is_some() {
            self.note_fork_facts(&new_thread_id, &model);
        }

        tokio::spawn(async move {
            let prep = tokio::task::spawn_blocking({
                let data_dir = data_dir.clone();
                let source_id = source.id.clone();
                let source_title = source.title.clone();
                let source_provider = source.provider_id.clone();
                let agent_id = agent_id.clone();
                move || -> Result<(String, Value), String> {
                    let db_path = data_dir.join("subagents.sqlite");
                    if !db_path.exists() {
                        return Err("Sotto no longer lists this agent, so nothing was made. Open Agents again and choose it.".into());
                    }
                    let store = SubagentStore::open_read_only(&db_path)
                        .map_err(|_| "Agent history is unavailable. Restore access to local storage and restart Sotto.".to_string())?;
                    let row = store
                        .row(&source_id, &agent_id)
                        .ok()
                        .flatten()
                        .ok_or_else(|| "Sotto no longer lists this agent, so nothing was made. Open Agents again and choose it.".to_string())?;
                    if row.get("kind").and_then(Value::as_str) == Some("workflow") {
                        return Err("Sotto no longer lists this agent, so nothing was made. Open Agents again and choose it.".into());
                    }
                    match row.get("status").and_then(Value::as_str) {
                        Some("running") => return Err(crate::thread_starts::AGENT_STILL_WORKING.into()),
                        Some("unknown") => return Err(crate::thread_starts::AGENT_NOT_SEEN_FINISHING.into()),
                        _ => {}
                    }
                    let assignment_id = row
                        .get("assignmentId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let handover = if native_fork {
                        None
                    } else {
                        let assignment = store.assignment(&source_id, &agent_id, &assignment_id).ok().flatten();
                        let prompt = assignment.as_ref().and_then(|a| a.get("prompt")).and_then(Value::as_str);
                        let result = assignment.as_ref().and_then(|a| a.get("result")).and_then(Value::as_str);
                        let built = crate::thread_starts::build_agent_handover(
                            &source_id,
                            Some(&source_title),
                            &source_provider,
                            row.get("title").and_then(Value::as_str),
                            row.get("model").and_then(Value::as_str),
                            prompt,
                            result,
                            true,
                        )
                        .ok_or_else(|| crate::thread_starts::AGENT_HANDOVER_UNAVAILABLE.to_string())?;
                        Some(built)
                    };
                    let raw_title = row.get("title").and_then(Value::as_str).unwrap_or("").trim();
                    let title = if raw_title.is_empty() {
                        "Agent task".to_string()
                    } else {
                        crate::thread_starts::take_utf16(raw_title, 240)
                    };
                    let mut started_from = Map::new();
                    started_from.insert("threadId".into(), json!(source_id));
                    started_from.insert("from".into(), json!("agent"));
                    started_from.insert("route".into(), json!(if native_fork { "fork" } else { "handover" }));
                    started_from.insert("at".into(), json!(now_iso()));
                    started_from.insert("agentTitle".into(), json!(title));
                    if let Some(ref built) = handover {
                        started_from.insert("agentId".into(), json!(agent_id));
                        started_from.insert("assignmentId".into(), json!(assignment_id));
                        started_from.insert("handover".into(), json!({ "thin": true, "counts": built.counts }));
                    }
                    Ok((title, Value::Object(started_from)))
                }
            })
            .await
            .map_err(|_| "Agent history is unavailable. Restore access to local storage and restart Sotto.".to_string())
            .and_then(|r| r);

            let (title, started_from) = match prep {
                Ok(pair) => pair,
                Err(err) => {
                    let _ = self_tx.send(ActorMessage::AsyncCommandDone {
                        lane,
                        client,
                        outcome: Box::new(AsyncCommandOutcome::ThreadStarted {
                            new_thread_id,
                            project_id: project.id,
                            provider_id: model.provider_id,
                            title: String::new(),
                            model_id: model.id,
                            reasoning_effort,
                            runtime_mode,
                            provider_mode,
                            native_session_started: false,
                            selection_revision,
                            started_from: Value::Null,
                            worktree: Box::new(shared_worktree(&project.path)),
                            working_directory: None,
                            held_folder: None,
                            result: Err((err, None)),
                        }),
                        reply,
                    });
                    return;
                }
            };

            run_thread_start_task(
                self_tx,
                lane,
                client,
                selection_revision,
                data_dir,
                project,
                source,
                new_thread_id,
                title,
                model,
                reasoning_effort,
                runtime_mode,
                provider_mode,
                wants_fresh_independent,
                source_own_worktree,
                trimmed_base,
                start_from_origin,
                started_from,
                adapter.map(|a| (a, Some(agent_id), None)),
                reply,
            )
            .await;
        });
    }

    /// `fork-thread` (`control.ts:4959-4988`, `workspace.ts:723-738`, #1028): forks a thread at one of its
    /// assistant replies, natively on Codex/Claude Code or via a full reply handover on other providers.
    /// All SQLite and Git I/O runs off the coordinator actor loop via `spawn_blocking`.
    fn cmd_fork_thread(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let Some(parsed) = crate::thread_starts::ForkThreadCommand::parse(command) else {
            return self.finish_sync_command(
                lane,
                &client,
                Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())),
                reply,
            );
        };
        let Some(source) = self.threads.iter().find(|t| t.id == parsed.thread_id).cloned() else {
            return self.finish_sync_with_refusal(
                lane,
                &client,
                Ok(Some("Select an available thread first.".into())),
                reply,
            );
        };
        if !self.host_connected() {
            return self.finish_sync_with_refusal(lane, &client, Ok(Some(NO_PROVIDER_ON_HOST.into())), reply);
        }
        let native_fork = crate::thread_starts::is_native_fork_provider(&source.provider_id);
        let chosen_model_id = if native_fork {
            parsed.model_id.as_deref().unwrap_or(&source.model_id)
        } else {
            &source.model_id
        };
        let Some(model) = resolve_model(&self.models, chosen_model_id).cloned() else {
            return self.finish_sync_with_refusal(
                lane,
                &client,
                Ok(Some("That model or account is unavailable. Choose a ready model; Sotto will not switch your account. Nothing was made.".into())),
                reply,
            );
        };
        let provider_connected = self
            .provider_statuses
            .get(&model.provider_id)
            .is_some_and(|s| s.connection == "connected");
        if !provider_connected || !model.ready || model.provider_id != source.provider_id {
            return self.finish_sync_with_refusal(
                lane,
                &client,
                Ok(Some("That model or account is unavailable. Choose a ready model; Sotto will not switch your account. Nothing was made.".into())),
                reply,
            );
        }
        if self.threads.iter().any(|t| t.id == parsed.new_thread_id) {
            return self.finish_sync_with_refusal(
                lane,
                &client,
                Ok(Some("This thread already exists. Select it instead of creating it again.".into())),
                reply,
            );
        }
        let (reasoning_effort, runtime_mode, provider_mode, needs_grant) = self.new_thread_defaults_for(&model);
        if !client.may_answer && needs_grant {
            return self.finish_sync_with_refusal(lane, &client, Ok(Some(REMOTE_PERMISSION_DENIED.into())), reply);
        }
        if matches!(source.kind.as_deref(), Some("watcher" | "watcher-history" | "personal"))
            || source.extra.get("councilJudge") == Some(&Value::Bool(true))
            || source.provider_id.is_empty()
        {
            return self.finish_sync_with_refusal(
                lane,
                &client,
                Ok(Some("This thread can’t be forked. Nothing was made.".into())),
                reply,
            );
        }
        if source.status == "running" {
            return self.finish_sync_with_refusal(lane, &client, Ok(Some(crate::thread_starts::FORK_TURN_RUNNING.into())), reply);
        }
        if native_fork && source.provider_id == "claude" && parsed.working_copy.as_deref() == Some("independent") {
            return self.finish_sync_with_refusal(
                lane,
                &client,
                Ok(Some("A Claude Code fork starts in its thread’s own folder, so it can’t start in another, and nothing was made. Fork into the same folder.".into())),
                reply,
            );
        }
        let Some(project) = self.projects.iter().find(|p| p.id == source.project_id).cloned() else {
            return self.finish_sync_with_refusal(lane, &client, Ok(Some("Unknown project.".into())), reply);
        };
        let trimmed_base = parsed
            .base_branch
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(ref base) = trimmed_base {
            if !crate::ops::is_valid_git_base_ref(base) {
                return self.finish_sync_with_refusal(lane, &client, Ok(Some("Invalid base branch name.".into())), reply);
            }
        }
        let adapter = native_fork.then(|| self.providers.get(&source.provider_id).cloned()).flatten();
        if native_fork && adapter.is_none() {
            return self.finish_sync_with_refusal(
                lane,
                &client,
                Ok(Some(format!("{} has no fork of its own, so nothing was made.", provider_label(&source.provider_id)))),
                reply,
            );
        }
        let data_dir = self.data_directory.clone();
        let self_tx = self.self_tx.clone();
        let selection_revision = self.selection_revision;
        let detail = self.details.get(&source.id);
        let fallback_messages = detail.map(|d| d.messages.clone()).unwrap_or_default();
        let fallback_activities_len = detail.map_or(0, |d| d.activities.len());
        let source_own_worktree = source
            .worktree
            .as_ref()
            .filter(|w| w.mode == "independent")
            .and_then(|w| w.path.clone().or_else(|| w.existing_worktree_path.clone()));
        let wants_fresh_independent = parsed.working_copy.as_deref() == Some("independent");
        let start_from_origin = parsed.start_from_origin;
        let new_thread_id = parsed.new_thread_id;
        let message_id = parsed.message_id;
        let title = crate::thread_starts::take_utf16(&format!("Fork of {}", source.title), 240);
        if adapter.is_some() {
            self.note_fork_facts(&new_thread_id, &model);
        }

        tokio::spawn(async move {
            let prep = tokio::task::spawn_blocking({
                let data_dir = data_dir.clone();
                let source_id = source.id.clone();
                let source_title = source.title.clone();
                let source_provider = source.provider_id.clone();
                let message_id = message_id.clone();
                move || -> Result<Value, String> {
                    let store = ThreadStore::open_read_only(&data_dir.join("threads.sqlite")).ok();
                    let target_msg = store
                        .as_ref()
                        .and_then(|s| s.read_message_by_id(&source_id, &message_id).ok().flatten())
                        .or_else(|| fallback_messages.iter().find(|m| m.id == message_id).cloned());
                    if target_msg.as_ref().map(|m| m.role.as_str()) != Some("assistant") {
                        return Err(crate::thread_starts::FORK_REPLY_GONE.into());
                    }
                    let at = now_iso();
                    if native_fork {
                        return Ok(json!({
                            "threadId": source_id,
                            "from": "turn",
                            "route": "fork",
                            "at": at,
                            "messageId": message_id,
                        }));
                    }
                    let messages = store
                        .as_ref()
                        .and_then(|s| s.read_messages(&source_id).ok())
                        .filter(|m| !m.is_empty())
                        .unwrap_or(fallback_messages);
                    let wake_ups = store
                        .as_ref()
                        .and_then(|s| s.read_wake_ups(&source_id).ok())
                        .unwrap_or_default();
                    let tool_records = store
                        .as_ref()
                        .and_then(|s| s.activity_count(&source_id).ok())
                        .unwrap_or(fallback_activities_len);
                    let built = crate::thread_starts::build_reply_handover(
                        &source_id,
                        Some(&source_title),
                        &source_provider,
                        &messages,
                        &message_id,
                        &wake_ups,
                        tool_records,
                        true,
                    )
                    .ok_or_else(|| crate::thread_starts::FORK_REPLY_GONE.to_string())?;
                    Ok(json!({
                        "threadId": source_id,
                        "from": "turn",
                        "route": "handover",
                        "at": at,
                        "messageId": message_id,
                        "handover": {
                            "thin": false,
                            "counts": built.counts,
                        },
                    }))
                }
            })
            .await
            .map_err(|_| crate::thread_starts::FORK_REPLY_GONE.to_string())
            .and_then(|r| r);

            let started_from = match prep {
                Ok(v) => v,
                Err(err) => {
                    let _ = self_tx.send(ActorMessage::AsyncCommandDone {
                        lane,
                        client,
                        outcome: Box::new(AsyncCommandOutcome::ThreadStarted {
                            new_thread_id,
                            project_id: project.id,
                            provider_id: model.provider_id,
                            title,
                            model_id: model.id,
                            reasoning_effort,
                            runtime_mode,
                            provider_mode,
                            native_session_started: false,
                            selection_revision,
                            started_from: Value::Null,
                            worktree: Box::new(shared_worktree(&project.path)),
                            working_directory: None,
                            held_folder: None,
                            result: Err((err, None)),
                        }),
                        reply,
                    });
                    return;
                }
            };

            run_thread_start_task(
                self_tx,
                lane,
                client,
                selection_revision,
                data_dir,
                project,
                source,
                new_thread_id,
                title,
                model,
                reasoning_effort,
                runtime_mode,
                provider_mode,
                wants_fresh_independent,
                source_own_worktree,
                trimmed_base,
                start_from_origin,
                started_from,
                adapter.map(|a| (a, None, Some(message_id))),
                reply,
            )
            .await;
        });
    }

    /// `create-owlet` (`control.ts:3509-3517`, `owlets.ts:56-123`, ADR-0213): creates an owlet's folder,
    /// project, and thread quietly, returning any refusal privately on this reply alone.
    fn cmd_create_owlet(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        if !crate::remote_commands::valid_create_owlet_shape(command) {
            return self.finish_sync_command(
                lane,
                &client,
                Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())),
                reply,
            );
        }
        let finish_private = |this: &mut Self, lane: Option<String>, err: Option<String>, reply| {
            this.release_lane(&lane);
            this.answer_privately(&client, Ok(err), reply);
            this.drain_lane(lane);
        };
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default().to_string();
        let raw_name = command.get("name").and_then(Value::as_str).unwrap_or_default();
        let raw_role = command.get("role").and_then(Value::as_str).unwrap_or_default();
        let model_id = command.get("modelId").and_then(Value::as_str).unwrap_or_default().to_string();
        let explicit_effort = command.get("reasoningEffort").and_then(Value::as_str).map(ToString::to_string);
        let explicit_runtime_mode = command.get("runtimeMode").and_then(Value::as_str).map(ToString::to_string);
        let provider_mode = command.get("providerMode").and_then(Value::as_str).map(ToString::to_string);

        let owlet = match crate::owlets::validate_owlet(raw_name, raw_role) {
            Ok(v) => v,
            Err(words) => return finish_private(self, lane, Some(words.into()), reply),
        };
        if self.threads.iter().any(|t| t.id == thread_id) {
            return finish_private(self, lane, Some(crate::owlets::OWLET_REFUSAL_EXISTS.into()), reply);
        }
        let name_taken = self.threads.iter().any(|t| {
            let Some(existing) = crate::owlets::AgentOwlet::from_thread_extra(&t.extra) else {
                return false;
            };
            if crate::owlets::same_owlet_name(&existing.name, &owlet.name) {
                return true;
            }
            self.projects
                .iter()
                .find(|p| p.id == t.project_id)
                .is_some_and(|p| crate::owlets::same_owlet_name(&p.title, &owlet.name))
        });
        if name_taken {
            return finish_private(self, lane, Some(crate::owlets::OWLET_REFUSAL_TAKEN.into()), reply);
        }
        let Some(model) = resolve_model(&self.models, &model_id).cloned() else {
            return finish_private(self, lane, Some(crate::owlets::OWLET_REFUSAL_PROVIDER.into()), reply);
        };
        if !crate::owlets::owlet_provider_allowed(Some(&model.provider_id)) {
            return finish_private(self, lane, Some(crate::owlets::OWLET_REFUSAL_PROVIDER.into()), reply);
        }
        let effort_ok = explicit_effort.as_deref().is_none_or(|e| {
            model
                .reasoning_efforts
                .as_ref()
                .is_some_and(|list| list.iter().any(|x| x == e))
        });
        let mode_ok = explicit_runtime_mode.as_deref().is_none_or(|m| {
            model
                .runtime_modes
                .as_ref()
                .is_none_or(|list| list.iter().any(|x| x == m))
        });
        if !model.ready || !effort_ok || !mode_ok {
            return finish_private(self, lane, Some(crate::owlets::OWLET_REFUSAL_MODEL.into()), reply);
        }
        let chosen_provider_mode_entry = if let Some(ref pm) = provider_mode {
            let Some(entry) = model.provider_modes.as_ref().and_then(|list| {
                list.iter()
                    .find(|item| item.get("id").and_then(Value::as_str) == Some(pm.as_str()))
            }) else {
                return finish_private(
                    self,
                    lane,
                    Some("That permission mode is not supported by this provider.".into()),
                    reply,
                );
            };
            Some(entry)
        } else {
            None
        };
        // Apply new-thread defaults when options are omitted (`newThreadOptionDefaults`, `control.ts:4917-4918`).
        // Permission guard checks the mode named in this command (`guardThreadPermission`, `control.ts:3511, 5301-5306`),
        // not an inherited host default.
        let explicit_mode_needs_grant = explicit_runtime_mode
            .as_deref()
            .is_some_and(|m| m != "approval-required");
        let reasoning_effort = explicit_effort.or_else(|| {
            let configured = self.configuration.new_thread_reasoning_effort.trim();
            if !configured.is_empty()
                && model
                    .reasoning_efforts
                    .as_ref()
                    .is_some_and(|list| list.iter().any(|x| x == configured))
            {
                Some(configured.to_string())
            } else {
                model.default_reasoning_effort.clone()
            }
        });
        let runtime_mode = explicit_runtime_mode.or_else(|| {
            self.configuration
                .new_thread_runtime_mode
                .as_deref()
                .filter(|m| {
                    model
                        .runtime_modes
                        .as_ref()
                        .is_none_or(|list| list.iter().any(|x| x == m))
                })
                .map(ToString::to_string)
        });
        let provider_mode_needs_grant = chosen_provider_mode_entry
            .is_some_and(|entry| entry.get("allows").and_then(Value::as_str) != Some("nothing"));
        if !client.may_answer && (explicit_mode_needs_grant || provider_mode_needs_grant) {
            return finish_private(self, lane, Some(REMOTE_PERMISSION_DENIED.into()), reply);
        }

        let folder = crate::owlets::owlet_folder(&self.data_directory, &owlet.name);
        if std::fs::create_dir_all(&folder).is_err() {
            return finish_private(
                self,
                lane,
                Some("Could not create the owlet's folder. Check permissions and try again. Nothing was made.".into()),
                reply,
            );
        }
        let folder_str = folder.to_string_lossy().into_owned();
        let target_key = folder_key(&folder_str);
        let project_id = if let Some(existing) = self.projects.iter_mut().find(|p| {
            folder_key(&p.path) == target_key
                && p.provider_id
                    .as_deref()
                    .is_none_or(|pid| pid.is_empty() || pid == model.provider_id)
        }) {
            existing.workspace_settled_at = None;
            existing.id.clone()
        } else {
            let pid = Uuid::new_v4().to_string();
            self.projects.push(AgentProject {
                id: pid.clone(),
                host_id: Some(self.host_id.clone()),
                provider_id: Some(model.provider_id.clone()),
                title: owlet.name.clone(),
                path: folder_str.clone(),
                workspace_settled_at: None,
                extra: Map::new(),
            });
            pid
        };

        let now = now_iso();
        let mut extra = Map::new();
        extra.insert("owlet".into(), owlet.to_value());
        self.thread_bindings
            .entry(thread_id.clone())
            .or_insert_with(|| ThreadBindingRecord {
                thread_id: thread_id.clone(),
                provider: model.provider_id.clone(),
                session_id: thread_id.clone(),
                project_id: project_id.clone(),
                created_at: now.clone(),
            });
        self.threads.push(AgentThread {
            id: thread_id.clone(),
            project_id,
            provider_id: model.provider_id.clone(),
            title: owlet.name.clone(),
            title_source: Some("user".into()),
            kind: Some("project".into()),
            status: "idle".into(),
            model_id: model.id.clone(),
            reasoning_effort,
            speed: None,
            runtime_mode,
            provider_mode,
            native_session_started: false,
            created_at: now.clone(),
            updated_at: now,
            settled_at: None,
            workspace_settled_at: None,
            delegated_by: None,
            working_directory: Some(folder_str.clone()),
            last_user_message_id: None,
            last_turn: None,
            messages: Vec::new(),
            requests: Vec::new(),
            activities: Vec::new(),
            summary: summarize_thread(&[], &[], "idle"),
            worktree: Some(AgentThreadWorktree {
                extra: Map::new(),
                mode: "shared".into(),
                status: "ready".into(),
                path: Some(folder_str),
                repository_root: None,
                branch: None,
                base_branch: None,
                start_from_origin: None,
                existing_worktree_path: None,
                reused: None,
                temporary_branch: None,
                error: None,
                git: None,
            }),
            extra,
        });
        self.details.insert(
            thread_id.clone(),
            AgentThreadDetail {
                thread_id,
                revision: 1,
                messages: Vec::new(),
                activities: Vec::new(),
                earlier_available: None, earlier_steps: None,
            },
        );
        self.save_workspace();
        self.shell_dirty = true;
        finish_private(self, lane, None, reply);
    }

    /// `set-owlet` (`control.ts:3519-3521`, `owlets.ts:69-74, 126-137`, ADR-0213): updates an owlet's
    /// name and role on its thread's lane, returning any refusal privately on this reply alone.
    fn cmd_set_owlet(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        if !crate::remote_commands::valid_set_owlet_shape(command) {
            return self.finish_sync_command(
                lane,
                &client,
                Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())),
                reply,
            );
        }
        let finish_private = |this: &mut Self, lane: Option<String>, err: Option<String>, reply| {
            this.release_lane(&lane);
            this.answer_privately(&client, Ok(err), reply);
            this.drain_lane(lane);
        };
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default();
        let Some(idx) = self.threads.iter().position(|t| t.id == thread_id) else {
            return finish_private(self, lane, Some(crate::owlets::OWLET_REFUSAL_NOT_OWLET.into()), reply);
        };
        let Some(current) = crate::owlets::AgentOwlet::from_thread_extra(&self.threads[idx].extra) else {
            return finish_private(self, lane, Some(crate::owlets::OWLET_REFUSAL_NOT_OWLET.into()), reply);
        };
        let raw_name = command.get("name").and_then(Value::as_str).unwrap_or(&current.name);
        let raw_role = command.get("role").and_then(Value::as_str).unwrap_or(&current.role);
        let owlet = match crate::owlets::validate_owlet(raw_name, raw_role) {
            Ok(v) => v,
            Err(words) => return finish_private(self, lane, Some(words.into()), reply),
        };
        let name_taken = self.threads.iter().any(|t| {
            t.id != thread_id
                && crate::owlets::AgentOwlet::from_thread_extra(&t.extra)
                    .is_some_and(|other| crate::owlets::same_owlet_name(&other.name, &owlet.name))
        });
        if name_taken {
            return finish_private(self, lane, Some(crate::owlets::OWLET_REFUSAL_TAKEN.into()), reply);
        }
        let thread = &mut self.threads[idx];
        let instructions_changed = current != owlet;
        if instructions_changed || thread.title != owlet.name {
            let provider_id = thread.provider_id.clone();
            let tid_owned = thread.id.clone();
            thread.extra.insert("owlet".into(), owlet.to_value());
            thread.title = owlet.name;
            thread.title_source = Some("user".into());
            thread.extra.remove("titledFromFirstMessage");
            thread.updated_at = now_iso();
            self.save_workspace();
            self.shell_dirty = true;
            if instructions_changed {
                if let Some(adapter) = self.providers.get(&provider_id).cloned() {
                    tokio::spawn(async move {
                        adapter.thread_instructions_changed(tid_owned).await;
                    });
                }
            }
        }
        finish_private(self, lane, None, reply);
    }

    /// `compose` (`control.ts:4617-4644, 4750-4761`): saves a thread's draft for the socket's selected thread
    /// (or explicit `threadId`), preserving any existing saved draft's question binding rather than silently rebinding
    /// a prompt draft to a newly arrived question (ADR-0004).
    fn cmd_compose(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        selected_thread_id: Option<String>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        if !crate::remote_commands::valid_compose_shape(command) {
            return self.finish_sync_command(
                lane,
                &client,
                Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())),
                reply,
            );
        }
        let is_socket = !client.client_id.is_empty();
        let explicit_thread_id = command.get("threadId").and_then(Value::as_str).map(ToString::to_string);
        let private_reply = is_socket && explicit_thread_id.is_some();
        let finish_refusal = |this: &mut Self, lane: Option<String>, words: String, reply| {
            if private_reply {
                this.release_lane(&lane);
                this.answer_privately(&client, Ok(Some(words)), reply);
                this.drain_lane(lane);
            } else {
                this.refuse_sync_command(lane, &client, words, reply);
            }
        };
        let target_thread_id = explicit_thread_id.clone().or_else(|| {
            if is_socket {
                selected_thread_id.clone()
            } else {
                self.draft_thread_id.clone().or_else(|| self.active_thread_id.clone())
            }
        });
        let Some(thread_id) = target_thread_id else {
            return finish_refusal(self, lane, NO_THREAD.into(), reply);
        };
        if is_socket && explicit_thread_id.is_some() && selected_thread_id.as_deref() != Some(thread_id.as_str()) {
            return finish_refusal(
                self,
                lane,
                "The draft now belongs to a different thread. Review it and send again. Your draft is kept.".into(),
                reply,
            );
        }
        let Some(thread_idx) = self.threads.iter().position(|t| t.id == thread_id) else {
            return finish_refusal(self, lane, NO_THREAD.into(), reply);
        };
        let text = command.get("text").and_then(Value::as_str).unwrap_or_default().to_string();
        let existing = self.thread_drafts.get(&thread_id).cloned();
        let attachments = match command.get("attachments").and_then(Value::as_array) {
            Some(list) => match self.verify_staged_attachments(list) {
                Ok(v) => v,
                Err(words) => return finish_refusal(self, lane, words, reply),
            },
            None => existing.as_ref().map(|d| d.attachments.clone()).unwrap_or_default(),
        };
        // Match `control.ts:4624, 5883`: keep an existing saved draft's binding rather than silently rebinding
        // an in-progress prompt draft when a new question arrives on the thread.
        let request_id = if let Some(ref saved) = existing {
            saved.request_id.clone()
        } else if !is_socket && self.composing && self.draft_thread_id.as_deref() == Some(thread_id.as_str()) {
            self.draft_request_id.clone()
        } else {
            self.threads[thread_idx]
                .requests
                .iter()
                .find(|r| r.get("kind").and_then(Value::as_str) == Some("question"))
                .and_then(|r| r.get("id").and_then(Value::as_str))
                .map(ToString::to_string)
        };
        if request_id.is_some() && !client.may_answer {
            return finish_refusal(self, lane, REMOTE_PERMISSION_DENIED.into(), reply);
        }
        let explicit_draft_id = command.get("draftId").and_then(Value::as_str).map(ToString::to_string);
        if let Some(ref did) = explicit_draft_id {
            let elsewhere = self.thread_drafts.owns_elsewhere(&thread_id, did)
                || self.followups.receipts().iter().any(|r| r.draft_id == *did && r.thread_id != thread_id)
                || self.deliveries.iter().any(|d| d.draft_id == *did && d.thread_id != thread_id);
            if elsewhere {
                return finish_refusal(
                    self,
                    lane,
                    "This revision already belongs to different draft content. Use a new draft revision for your edit.".into(),
                    reply,
                );
            }
        }
        let draft_id = explicit_draft_id.unwrap_or_else(|| Uuid::new_v4().to_string());
        let same_binding = existing.as_ref().is_some_and(|d| d.request_id == request_id);
        let save = DraftSave {
            thread_id: thread_id.clone(),
            draft_id: draft_id.clone(),
            seen: SeenRevision::Unsaid,
            text: text.clone(),
            attachments: attachments.clone(),
            skills: if same_binding { existing.as_ref().and_then(|d| d.skills.clone()) } else { None },
            files: if same_binding { existing.as_ref().and_then(|d| d.files.clone()) } else { None },
            request_id: request_id.clone(),
        };
        let same = |t: &str, d: &str| t == save.thread_id && d == save.draft_id;
        let facts = DraftFacts {
            thread_known: true,
            queued: self.followups.receipts().iter().any(|r| same(&r.thread_id, &r.draft_id)),
            submitted: self.deliveries.iter().any(|d| same(&d.thread_id, &d.draft_id) && d.status != "failed"),
            queued_elsewhere: self.followups.receipts().iter().any(|r| r.draft_id == save.draft_id && r.thread_id != save.thread_id),
        };
        match self.thread_drafts.save(save, facts, now_iso()) {
            Ok(saved_kind) => {
                if saved_kind == DraftSaved::Kept {
                    if !is_socket {
                        self.composing = true;
                        self.draft = text;
                        self.draft_attachments = attachments;
                        self.draft_thread_id = Some(thread_id);
                        self.draft_request_id = request_id;
                        self.manual_draft_id = Some(draft_id);
                    }
                    self.save_workspace();
                    self.shell_dirty = true;
                }
                if private_reply {
                    self.release_lane(&lane);
                    self.answer_privately(&client, Ok(None), reply);
                    self.drain_lane(lane);
                } else {
                    self.error = None;
                    self.finish_sync_command(lane, &client, Ok(()), reply);
                }
            }
            Err(words) => finish_refusal(self, lane, words, reply),
        }
    }

    /// `cancel-draft` (`control.ts:4638-4642, 4762`): discards the draft for the peer's selected thread (or clears the
    /// local composer draft).
    fn cmd_cancel_draft(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        selected_thread_id: Option<String>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        if !crate::remote_commands::valid_cancel_draft_shape(command) {
            return self.finish_sync_command(
                lane,
                &client,
                Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())),
                reply,
            );
        }
        let is_socket = !client.client_id.is_empty();
        if is_socket {
            let Some(thread_id) = selected_thread_id.filter(|tid| self.threads.iter().any(|t| t.id == *tid)) else {
                return self.refuse_sync_command(lane, &client, NO_THREAD.into(), reply);
            };
            self.thread_drafts.discard(&thread_id);
            if self.draft_thread_id.as_deref() == Some(thread_id.as_str()) {
                self.clear_legacy_draft();
            }
        } else {
            if let Some(tid) = self.draft_thread_id.clone() {
                self.thread_drafts.discard(&tid);
            }
            self.clear_legacy_draft();
            self.notice = "Draft cleared.".into();
        }
        self.error = None;
        self.save_workspace();
        self.shell_dirty = true;
        self.finish_sync_command(lane, &client, Ok(()), reply);
    }

    /// `send` (`control.ts:3578-3632, 3664-3694, 4612, 4636-4637, 5816-5879`): stages any atomic `draft` payload so
    /// refusals never lose typed words, enforces revision idempotency and question binding, and clears/delivers the
    /// draft only once the provider accepts the prompt or answer.
    fn cmd_send(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        decision_id: Option<String>,
        selected_thread_id: Option<String>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        if !crate::remote_commands::valid_send_shape(command) {
            return self.finish_sync_command(
                lane,
                &client,
                Err(CoordinatorError::invalid(HostErrorCode::InvalidRequest.default_message())),
                reply,
            );
        }
        let is_socket = !client.client_id.is_empty();
        if !is_socket {
            self.error = None;
        }
        let finish_refusal = |this: &mut Self, lane: Option<String>, words: String, reply| {
            if is_socket {
                this.release_lane(&lane);
                this.answer_privately(&client, Ok(Some(words)), reply);
                this.drain_lane(lane);
            } else {
                this.refuse_sync_command(lane, &client, words, reply);
            }
        };
        let atomic_draft = command.get("draft").and_then(Value::as_object);
        let thread_id = if let Some(draft) = atomic_draft {
            let tid = draft.get("threadId").and_then(Value::as_str).unwrap_or_default().to_string();
            if is_socket && selected_thread_id.as_deref() != Some(tid.as_str()) {
                return finish_refusal(
                    self,
                    lane,
                    "The draft now belongs to a different thread. Review it and send again. Your draft is kept.".into(),
                    reply,
                );
            }
            tid
        } else {
            let target = if is_socket {
                selected_thread_id.clone()
            } else {
                self.draft_thread_id.clone().or_else(|| self.active_thread_id.clone())
            };
            let Some(tid) = target else {
                return finish_refusal(self, lane, NO_THREAD.into(), reply);
            };
            tid
        };

        let Some(thread_idx) = self.threads.iter().position(|t| t.id == thread_id) else {
            return finish_refusal(self, lane, NO_THREAD.into(), reply);
        };

        let saved_draft = self.thread_drafts.get(&thread_id).cloned();
        let (draft_id, text, attachments, skills, files, request_id, explicit_atomic_id) = if let Some(draft) = atomic_draft {
            let explicit_id = draft.get("draftId").and_then(Value::as_str).map(ToString::to_string);
            let did = explicit_id.clone().unwrap_or_else(|| Uuid::new_v4().to_string());
            if let Some(ref check_id) = explicit_id {
                let elsewhere = self.thread_drafts.owns_elsewhere(&thread_id, check_id)
                    || self.followups.receipts().iter().any(|r| r.draft_id == *check_id && r.thread_id != thread_id)
                    || self.deliveries.iter().any(|d| d.draft_id == *check_id && d.thread_id != thread_id);
                if elsewhere {
                    return finish_refusal(
                        self,
                        lane,
                        "This revision already belongs to a submitted prompt. Use a new draft revision for different content.".into(),
                        reply,
                    );
                }
            }
            let expected_req_id = saved_draft
                .as_ref()
                .map(|d| d.request_id.clone())
                .unwrap_or_else(|| {
                    self.threads[thread_idx]
                        .requests
                        .iter()
                        .find(|r| r.get("kind").and_then(Value::as_str) == Some("question"))
                        .and_then(|r| r.get("id").and_then(Value::as_str))
                        .map(ToString::to_string)
                });
            if let Some(binding) = draft.get("binding").and_then(Value::as_object) {
                let bound_req = binding.get("requestId").and_then(Value::as_str).map(ToString::to_string);
                let bound_digest = binding.get("questionsDigest").and_then(Value::as_str).map(ToString::to_string);
                let expected_digest = expected_req_id.as_deref().and_then(|rid| {
                    self.threads[thread_idx]
                        .requests
                        .iter()
                        .find(|r| {
                            r.get("kind").and_then(Value::as_str) == Some("question")
                                && r.get("id").and_then(Value::as_str) == Some(rid)
                        })
                        .and_then(request_questions_digest)
                });
                if bound_req != expected_req_id || bound_digest != expected_digest {
                    return finish_refusal(
                        self,
                        lane,
                        "This draft or question changed before Send arrived. Nothing was sent. Your draft is kept. Review it and send again.".into(),
                        reply,
                    );
                }
            }
            let raw_attachments = draft
                .get("attachments")
                .and_then(Value::as_array)
                .cloned()
                .or_else(|| saved_draft.as_ref().map(|d| d.attachments.clone()))
                .unwrap_or_default();
            let attachments = match self.verify_staged_attachments(&raw_attachments) {
                Ok(v) => v,
                Err(words) => return finish_refusal(self, lane, words, reply),
            };
            let text = draft.get("text").and_then(Value::as_str).unwrap_or_default().to_string();
            let skills = saved_draft.as_ref().and_then(|d| d.skills.clone());
            let files = saved_draft.as_ref().and_then(|d| d.files.clone());
            (did, text, attachments, skills, files, expected_req_id, explicit_id)
        } else if let Some(saved) = saved_draft {
            let attachments = match self.verify_staged_attachments(&saved.attachments) {
                Ok(v) => v,
                Err(words) => return finish_refusal(self, lane, words, reply),
            };
            (saved.draft_id, saved.text, attachments, saved.skills, saved.files, saved.request_id, None)
        } else if !is_socket && self.draft_thread_id.as_deref() == Some(thread_id.as_str()) {
            let attachments = match self.verify_staged_attachments(&self.draft_attachments) {
                Ok(v) => v,
                Err(words) => return finish_refusal(self, lane, words, reply),
            };
            (
                self.manual_draft_id.clone().unwrap_or_else(|| Uuid::new_v4().to_string()),
                self.draft.clone(),
                attachments,
                None,
                None,
                self.draft_request_id.clone(),
                None,
            )
        } else {
            (Uuid::new_v4().to_string(), String::new(), Vec::new(), None, None, None, None)
        };

        let content_digest = crate::watcher::followup_digest(&text, &attachments, skills.as_deref(), files.as_deref());
        if self.thread_drafts.was_delivered(&thread_id, &draft_id) {
            let matches_content = self
                .thread_drafts
                .delivered_digest(&thread_id, &draft_id)
                .is_some_and(|prev| prev == content_digest);
            if !matches_content {
                return finish_refusal(
                    self,
                    lane,
                    "This revision already belongs to a submitted prompt. Use a new draft revision for different content.".into(),
                    reply,
                );
            }
            if is_socket {
                self.release_lane(&lane);
                self.answer_privately(&client, Ok(None), reply);
                self.drain_lane(lane);
            } else {
                self.error = None;
                self.finish_sync_command(lane, &client, Ok(()), reply);
            }
            return;
        }
        if self.thread_drafts.is_obsolete(&thread_id, &draft_id) {
            return finish_refusal(
                self,
                lane,
                "This draft revision was set aside or replaced. Use a new draft revision to send a new message.".into(),
                reply,
            );
        }

        // Stage the atomic draft into `thread_drafts` before validating or dispatching (`control.ts:4612`) so
        // any downstream refusal ("Your draft is saved") keeps it and supersedes any older saved draft.
        if atomic_draft.is_some() {
            let save = DraftSave {
                thread_id: thread_id.clone(),
                draft_id: draft_id.clone(),
                seen: SeenRevision::Unsaid,
                text: text.clone(),
                attachments: attachments.clone(),
                skills: skills.clone(),
                files: files.clone(),
                request_id: request_id.clone(),
            };
            let same = |t: &str, d: &str| t == save.thread_id && d == save.draft_id;
            let facts = DraftFacts {
                thread_known: true,
                queued: self.followups.receipts().iter().any(|r| same(&r.thread_id, &r.draft_id)),
                submitted: self.deliveries.iter().any(|d| same(&d.thread_id, &d.draft_id) && d.status != "failed"),
                queued_elsewhere: explicit_atomic_id.is_some()
                    && self.followups.receipts().iter().any(|r| r.draft_id == save.draft_id && r.thread_id != save.thread_id),
            };
            if let Err(words) = self.thread_drafts.save(save, facts, now_iso()) {
                return finish_refusal(self, lane, words, reply);
            }
            self.save_workspace();
            self.shell_dirty = true;
        }

        if let Err(words) = self.can_act(&thread_id, true) {
            return finish_refusal(self, lane, words, reply);
        }

        if text.trim().is_empty() && attachments.is_empty() {
            return finish_refusal(self, lane, "There is no prompt to send.".into(), reply);
        }

        if let Some(req_id) = request_id {
            if !client.may_answer {
                return finish_refusal(self, lane, REMOTE_PERMISSION_DENIED.into(), reply);
            }
            if !attachments.is_empty() {
                return finish_refusal(
                    self,
                    lane,
                    "Images cannot answer a pending question. Remove the images and answer it explicitly.".into(),
                    reply,
                );
            }
            let still_pending = self.threads[thread_idx].requests.iter().any(|r| {
                r.get("kind").and_then(Value::as_str) == Some("question")
                    && r.get("id").and_then(Value::as_str) == Some(req_id.as_str())
            });
            if !still_pending {
                return finish_refusal(
                    self,
                    lane,
                    "This question is no longer pending. Your answer is saved; review it before starting a new prompt.".into(),
                    reply,
                );
            }
            let mut answer_cmd = Map::new();
            answer_cmd.insert("type".into(), json!("answer"));
            answer_cmd.insert("threadId".into(), json!(thread_id));
            answer_cmd.insert("requestId".into(), json!(req_id));
            answer_cmd.insert("answer".into(), json!(text.trim()));
            self.spawn_cmd_answer(lane, client, &answer_cmd, decision_id, Some(draft_id), Some(content_digest), reply);
            return;
        }

        if !self.threads[thread_idx].requests.is_empty() {
            return finish_refusal(
                self,
                lane,
                "Answer the pending question or permission explicitly before sending a new prompt.".into(),
                reply,
            );
        }
        if self.threads[thread_idx].status == "running" || self.in_flight_sends.contains_key(&thread_id) {
            return finish_refusal(
                self,
                lane,
                "This thread is still working. Your draft is saved; wait for it to finish or explicitly stop the agent.".into(),
                reply,
            );
        }

        // The composer's send is on the global lane, not the thread's, so it would leave with the mode the user is changing.
        if self.permission_changing(&thread_id) {
            return finish_refusal(self, lane, EARLIER_ACTION_UNKNOWN.into(), reply);
        }

        let mut send_cmd = Map::new();
        send_cmd.insert("type".into(), json!("manual-send"));
        send_cmd.insert("threadId".into(), json!(thread_id));
        send_cmd.insert("text".into(), json!(text.trim()));
        send_cmd.insert("draftId".into(), json!(draft_id));
        if !attachments.is_empty() {
            send_cmd.insert("attachments".into(), Value::Array(attachments));
        }
        if let Some(s) = skills {
            send_cmd.insert("skills".into(), Value::Array(s));
        }
        if let Some(f) = files {
            send_cmd.insert("files".into(), Value::Array(f));
        }
        self.spawn_cmd_manual_send(lane, client, &send_cmd, None, false, reply);
    }

    /// Queues a prompt, as Node's `followupCommand` queues one: the queue sends it once the thread is ready, at once when
    /// it already is. A prompt the queue turns down is turned down in the host's state.
    fn cmd_queue_followup(&mut self, client: &ClientContext, command: &Map<String, Value>) -> Result<(), CoordinatorError> {
        let thread_id = required_id(command, "threadId", THREAD_ID_MAX)?.to_string();
        let draft_id = required_uuid(command, "draftId")?;
        let parts = self.prompt_parts(command)?;
        let prompt = FollowupPrompt {
            thread_id,
            draft_id,
            text: parts.text,
            attachments: parts.attachments.unwrap_or_default(),
            skills: parts.skills,
            files: parts.files,
            ..FollowupPrompt::default()
        };
        self.error = None;
        match self.queue_followup(prompt) {
            Ok(Some(item_id)) => {
                self.followup_origins.insert(item_id, FollowupOrigin { client: client.clone(), message_id: None });
            }
            Ok(None) => {}
            Err(words) => self.command_refused(words),
        }
        Ok(())
    }

    fn queue_followup(&mut self, mut prompt: FollowupPrompt) -> Result<Option<String>, String> {
        let thread = self.threads.iter().find(|t| t.id == prompt.thread_id).ok_or(NO_THREAD)?;
        if prompt.text.trim().is_empty() && prompt.attachments.is_empty() {
            return Err(NO_PROMPT.into());
        }
        if has_time(thread.extra.get("archivedAt").and_then(Value::as_str)) {
            return Err("This thread is archived. Reopen it before queuing a prompt.".into());
        }
        if self.thread_drafts.answers(&prompt.thread_id) {
            return Err("Send or clear the existing answer before queuing a prompt.".into());
        }
        // A prompt queued while its thread rests follows the turn it rests on, so it goes without a review.
        if thread.status == "idle" && thread.requests.is_empty() {
            prompt.resume_after_turn_id = Some(thread.last_turn.as_ref().map_or(UNKNOWN_TURN, |turn| turn.id.as_str()).to_string());
        }
        let (thread_id, draft_id) = (prompt.thread_id.clone(), prompt.draft_id.clone());
        let queued = self.followups.enqueue_prompt(prompt, &watcher_thread_ids(&self.threads))?;
        // The revision is queued as a prompt, so it is no longer the thread's draft.
        if self.thread_drafts.sent(&thread_id, &draft_id) {
            self.save_workspace();
        }
        self.shell_dirty = true;
        Ok(queued)
    }

    /// Edits, removes, orders, resumes or steers a thread's queued follow-ups, as Node's `followupCommand` and
    /// `steerFollowup`. What the queue turns down is turned down in the host's state, as Node's command path turns down
    /// every failure.
    fn cmd_change_followups(&mut self, kind: &str, command: &Map<String, Value>) -> Result<(), CoordinatorError> {
        let thread_id = required_id(command, "threadId", THREAD_ID_MAX)?;
        let item_id = || required_uuid(command, "itemId");
        let watchers = watcher_thread_ids(&self.threads);
        let outcome = match kind {
            "reorder-followups" => {
                let order = order_ids(command)?;
                self.threads_has(thread_id).and_then(|()| self.followups.reorder(thread_id, &order, &watchers))
            }
            "resume-followups" => self.resume_followups(thread_id),
            "edit-followup" => {
                let item_id = item_id()?;
                let parts = self.prompt_parts(command)?;
                self.edit_followup(thread_id, &item_id, parts)
            }
            _ => {
                let item_id = item_id()?;
                self.threads_has(thread_id).and_then(|()| self.followups.remove_item(thread_id, &item_id, &watchers))
            }
        };
        // Each change clears the host's error first, as Node's command path does; none of them sets it.
        self.error = None;
        if let Err(words) = outcome {
            self.command_refused(words);
        }
        self.shell_dirty = true;
        Ok(())
    }

    fn threads_has(&self, thread_id: &str) -> Result<(), String> {
        self.threads.iter().any(|t| t.id == thread_id).then_some(()).ok_or_else(|| NO_THREAD.into())
    }

    /// Edits a queued prompt with what the command gives, keeping what it leaves out, as Node's `edit-followup`.
    fn edit_followup(&mut self, thread_id: &str, item_id: &str, parts: PromptParts) -> Result<(), String> {
        self.threads_has(thread_id)?;
        let existing = self.followups.items().iter().find(|i| i.thread_id == thread_id && i.id == item_id);
        let attachments = parts.attachments.or_else(|| existing.map(|i| i.attachments.clone())).unwrap_or_default();
        if parts.text.trim().is_empty() && attachments.is_empty() {
            return Err(NO_PROMPT.into());
        }
        let update = FollowupEdit {
            text: parts.text,
            attachments,
            skills: parts.skills.or_else(|| existing.and_then(|i| i.skills.clone())),
            files: parts.files.or_else(|| existing.and_then(|i| i.files.clone())),
        };
        self.followups.edit_item(thread_id, item_id, update, &watcher_thread_ids(&self.threads))
    }

    /// A prompt's parts as Node's command schema reads them, refused as it refuses them: its text, the images and files
    /// it attaches, its skills and its file mentions. Each attachment must be one this host staged, and is kept as the
    /// host's own record of it, so `followups.json` holds only what Node's schema reads back.
    fn prompt_parts(&self, command: &Map<String, Value>) -> Result<PromptParts, CoordinatorError> {
        let text = command
            .get("text")
            .and_then(Value::as_str)
            .filter(|text| text.encode_utf16().count() <= AGENT_TEXT_MAX)
            .ok_or_else(|| CoordinatorError::invalid("text must be the prompt's words."))?
            .to_string();
        let attachments = match command.get("attachments") {
            None => None,
            Some(list) => {
                let refused = || CoordinatorError::invalid("attachments must be files staged on this host.");
                let list = list.as_array().filter(|list| list.len() <= AGENT_MAX_ATTACHMENTS).ok_or_else(refused)?;
                let mut handles = Vec::with_capacity(list.len());
                for item in list {
                    let id = item.get("id").and_then(Value::as_str).ok_or_else(refused)?;
                    let entry = self.staged.get(id).ok_or_else(refused)?;
                    let handle = serde_json::to_value(&entry.handle).map_err(|_| refused())?;
                    if handles.contains(&handle) {
                        return Err(refused());
                    }
                    handles.push(handle);
                }
                Some(handles)
            }
        };
        Ok(PromptParts { text, attachments, skills: skill_references(command)?, files: file_references(command)? })
    }

    /// Sends a thread's paused and failed follow-ups again, as the user's review of the turn the thread rests on.
    fn resume_followups(&mut self, thread_id: &str) -> Result<(), String> {
        let thread = self.threads.iter().find(|t| t.id == thread_id).ok_or(NO_THREAD)?;
        if is_closed(thread) || SettledIn::new(&self.projects).settled(thread) {
            return Err("Restore this thread and project before resuming queued follow-ups.".into());
        }
        self.can_act(thread_id, true)?;
        // A turn still running is no turn to review yet: the queue then follows none.
        let turn = thread.last_turn.as_ref().filter(|_| !turn_running(thread)).map_or(UNKNOWN_TURN, |turn| turn.id.as_str()).to_string();
        self.followups.resume(thread_id, Some(&turn), &watcher_thread_ids(&self.threads))
    }

    /// Steers a queued follow-up into its thread's running turn, as Node's `steerFollowup`: the item is taken, sent as a
    /// steer of the turn, and settled once the provider answers, and the command answers then. One already sent or
    /// removed is nothing to do, so a repeated press never makes another prompt.
    fn cmd_steer_followup(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let ids = required_id(command, "threadId", THREAD_ID_MAX).map(ToString::to_string).and_then(|thread| Ok((thread, required_uuid(command, "itemId")?)));
        let (thread_id, item_id) = match ids {
            Ok(ids) => ids,
            Err(err) => return self.finish_sync_command(lane, &client, Err(err), reply),
        };
        self.error = None;
        match self.steer_followup(&thread_id, &item_id) {
            Ok(Some(item)) => {
                self.shell_dirty = true;
                self.send_followup(item, Some(FollowupAnswer { client, reply }));
            }
            Ok(None) => self.finish_sync_command(lane, &client, Ok(()), reply),
            Err(words) => self.refuse_sync_command(lane, &client, words, reply),
        }
    }

    fn steer_followup(&mut self, thread_id: &str, item_id: &str) -> Result<Option<QueuedFollowup>, String> {
        let Some(item) = self.followups.items().iter().find(|i| i.thread_id == thread_id && i.id == item_id) else {
            return Ok(None);
        };
        // A steer of it already on its way is the press this one repeats.
        if item.status == "dispatching" && self.followup_answers.contains_key(item_id) {
            return Ok(None);
        }
        if item.wake_up == Some(true) {
            return Err("A wake-up goes when the thread is ready for it, never into a running turn. It is still queued.".into());
        }
        let thread = self.can_act(thread_id, true)?;
        if !self.provider_offers(thread, |c| c.steer == Some(true)) {
            return Err("This provider does not support native steering. Leave the message queued instead.".into());
        }
        if thread.status != "running" {
            return Err("There is no running turn to steer. The message is still queued.".into());
        }
        if !thread.requests.is_empty() {
            return Err(ANSWER_BEFORE_STEERING.into());
        }
        if is_closed(thread) || SettledIn::new(&self.projects).settled(thread) {
            return Err("Restore this thread and project before steering.".into());
        }
        if self.in_flight_sends.contains_key(thread_id) {
            return Err("Wait for the pending delivery before steering this message.".into());
        }
        self.followups.claim_to_steer(item_id, &watcher_thread_ids(&self.threads)).map(Some)
    }

    /// Sends a prompt as Node's command path routes one: a Send to a thread that is busy, asks something, or already
    /// holds the user's follow-ups joins its queue, as does a steer while a question waits; a steer is checked as Node
    /// checks one, and this host's adapter steers the running turn with it.
    fn route_prompt(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        kind: PromptKind,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default().to_string();
        // A draft already delivered is not sent again, whichever way its retry would go (`deliveredDrafts`).
        let draft_id = command.get("draftId").and_then(Value::as_str);
        self.error = None;
        if draft_id.is_some_and(|draft| self.thread_drafts.was_delivered(&thread_id, draft)) {
            return self.finish_sync_command(lane, &client, Ok(()), reply);
        }
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            return self.refuse_sync_command(lane, &client, NO_THREAD.into(), reply);
        };
        {
            let asks = !thread.requests.is_empty();
            let queues = asks
                || kind == PromptKind::Send
                    && (thread.status == "running" || self.in_flight_sends.contains_key(&thread_id) || self.followups.holds_prompts(&thread_id));
            if queues {
                let mut queued = command.clone();
                queued.insert("type".into(), json!("queue-followup"));
                queued.entry("draftId").or_insert_with(|| json!(Uuid::new_v4().to_string()));
                let res = self.cmd_queue_followup(&client, &queued);
                self.finish_sync_command(lane, &client, res, reply);
                self.pump_followups();
                return;
            }
            if kind == PromptKind::Steer {
                if let Err(words) = self.steer_refusal(&thread_id, command) {
                    return self.refuse_sync_command(lane, &client, words, reply);
                }
            }
        }
        self.spawn_cmd_manual_send(lane, client, command, None, false, reply);
    }

    /// Whether Watcher's prompt joins the thread's queue, or goes now and holds the thread's lane as a client's does. One that
    /// can do neither is turned down with nothing sent or kept: it never waits in a lane. What may have changed since Watcher's
    /// own check is asked again here, with the codes of Node's `checkOperation`.
    fn watcher_prompt_queues(&self, prompt: &WatcherPrompt) -> Result<bool, WatcherRefusal> {
        let (thread_id, delivery) = (&prompt.thread_id, prompt.delivery.as_str());
        if let Some(words) = self.move_fences.get(thread_id) {
            return Err(refuse("PROVIDER_UNAVAILABLE", words.clone()));
        }
        let thread = self.threads.iter().find(|t| t.id == *thread_id).ok_or_else(|| refuse("UNKNOWN_TARGET", "That thread is unavailable. Read the thread list again."))?;
        // A command waits in a lane only while another holds it; the composer's send, on the global lane, is in flight.
        let busy = self.busy_thread_ids.contains(thread_id) || self.in_flight_sends.contains_key(thread_id);
        if busy && delivery != "queue" {
            return Err(refuse_retryable("THREAD_BUSY", "This thread is busy with another change. Nothing was sent. Try again shortly."));
        }
        if !thread.requests.is_empty() {
            return Err(refuse("PENDING_USER_REQUEST", "This thread is waiting for a user answer. Nothing was sent."));
        }
        let as_admitted = match &prompt.admitted {
            Some(WatcherPermission::Runtime { mode }) => thread.runtime_mode.as_ref() == Some(mode) && thread.provider_mode.is_none(),
            Some(WatcherPermission::Provider { choice_id }) => thread.provider_mode.as_ref() == Some(choice_id),
            None => true,
        };
        if !as_admitted {
            return Err(refuse("TARGET_CHANGED", "This thread’s permission is no longer the one Watcher started it with. Nothing was sent."));
        }
        let head = thread.last_user_message_id.as_ref().or(thread.summary.last_user.as_ref().map(|user| &user.id));
        if prompt.expected_last_user_message_id.is_some() && prompt.expected_last_user_message_id.as_ref() != head {
            return Err(refuse("TARGET_CHANGED", "This thread received another instruction. Read it before sending. Nothing was sent."));
        }
        // The user's queued prompts go first, one queued since Watcher's check too.
        let queued = self.followups.items().iter().filter(|i| i.thread_id == *thread_id && i.wake_up != Some(true));
        match delivery {
            "queue" => return Ok(busy || thread.status == "running" || self.followups.holds_prompts(thread_id)),
            "steer" if thread.status != "running" || prompt.expected_turn_id.is_some() && prompt.expected_turn_id.as_ref() != thread.last_turn.as_ref().map(|turn| &turn.id) => {
                return Err(refuse("TURN_CHANGED", "The running turn changed. Nothing was steered."));
            }
            "steer" => {}
            _ if turn_running(thread) => return Err(refuse_retryable("THREAD_BUSY", RUNNING_TURN_HOLD)),
            _ => queue_hold(queued.map(|i| i.status.as_str())).map_or(Ok(()), Err)?,
        }
        Ok(false)
    }

    /// Why a steer may not go, in Node's words and order (`steer` in `control.ts`).
    fn steer_refusal(&self, thread_id: &str, command: &Map<String, Value>) -> Result<(), String> {
        if self.in_flight_sends.contains_key(thread_id) {
            return Err(EARLIER_STEER_UNKNOWN.into());
        }
        let thread = self.can_act(thread_id, true)?;
        if !self.provider_offers(thread, |c| c.steer == Some(true)) {
            return Err("This provider does not support native steering. Queue a follow-up instead.".into());
        }
        if thread.status != "running" {
            return Err("There is no running turn to steer. Send or queue this prompt instead.".into());
        }
        if has_time(thread.extra.get("archivedAt").and_then(Value::as_str)) {
            return Err("This thread is archived. Reopen it before steering.".into());
        }
        let text = command.get("text").and_then(Value::as_str).unwrap_or_default();
        if text.trim().is_empty() && command.get("attachments").and_then(Value::as_array).is_none_or(Vec::is_empty) {
            return Err("There is no prompt to steer with.".into());
        }
        Ok(())
    }

    /// Stops a thread's turn, as Node's `interruptThread`: checked first, the thread's queue paused for the user's review,
    /// then the provider asked. What either turns down is turned down in the host's state.
    fn cmd_interrupt(
        &mut self,
        lane: Option<String>,
        client: ClientContext,
        command: &Map<String, Value>,
        reply: oneshot::Sender<Result<Value, CoordinatorError>>,
    ) {
        self.error = None;
        let thread_id = command.get("threadId").and_then(Value::as_str).unwrap_or_default().to_string();
        if let Err(words) = self.interrupt_refusal(&thread_id) {
            return self.refuse_sync_command(lane, &client, words, reply);
        }
        let pause_failed = self.followups.pause(&thread_id, QUEUE_INTERRUPTED, &watcher_thread_ids(&self.threads)).is_err();
        self.shell_dirty = true;
        self.spawn_cmd_interrupt(lane, client, command, Some(pause_failed), reply);
    }

    /// Why a Stop may not go, in Node's words and order (`validateInterrupt`).
    fn interrupt_refusal(&self, thread_id: &str) -> Result<(), String> {
        if !self.host_connected() {
            return Err(NO_PROVIDER_ON_HOST.into());
        }
        let thread = self.threads.iter().find(|t| t.id == thread_id).ok_or(NO_THREAD)?;
        if !self.provider_offers(thread, |c| c.interrupt) {
            return Err("This connection cannot stop agent work.".into());
        }
        if is_closed(thread) {
            return Err("This thread is settled or archived. There is no open work to stop.".into());
        }
        // Node's dispatch asks again for the thread's own provider before it sends the Stop (`assertCanAct`).
        if !thread_provider_connected(&self.provider_statuses, thread) {
            return Err(RECONNECT_PROVIDER.into());
        }
        Ok(())
    }

    /// Why a compaction may not go, in Node's words and order (`compact-thread` in `control.ts`).
    fn compact_refusal(&self, thread_id: &str) -> Result<(), String> {
        let thread = self.can_act(thread_id, false)?;
        let offered = self.provider_offers(thread, |c| c.compact == Some(true));
        if !offered || thread.extra.get("manualCompactionSupported") == Some(&Value::Bool(false)) {
            return Err("Native manual compaction is unavailable for this thread.".into());
        }
        if is_closed(thread) || !session_started(thread) || thread.status == "running" || !thread.requests.is_empty() {
            return Err("Wait for this thread to finish and answer its requests before compacting.".into());
        }
        Ok(())
    }

    /// Whether the thread's provider offers what `offers` asks of its capabilities, as Node's `capabilitiesForThread`.
    fn provider_offers(&self, thread: &AgentThread, offers: impl Fn(&AgentCapabilities) -> bool) -> bool {
        self.provider_statuses.get(&thread.provider_id).is_some_and(|status| offers(&status.capabilities))
    }

    fn host_connected(&self) -> bool {
        self.provider_statuses.values().any(|status| status.connection == "connected")
    }

    fn answer_ended(&mut self, thread_id: &str) {
        if let Some(count) = self.answers_in_flight.get_mut(thread_id) {
            *count -= 1;
            if *count == 0 {
                self.answers_in_flight.remove(thread_id);
            }
        }
    }

    /// Node's `checkRequestAnswer` up to the provider's read, in its order: the question is checked, the thread's answer
    /// revision is noted, an answer on its way or a provider not connected is refused, and then the provider reads the
    /// thread again. The read runs outside the actor and holds no lane, as Node's "A native read owns no command lane":
    /// one provider never holds other threads.
    fn start_request_answer_check(&mut self, client: ClientContext, target: AnswerTarget, reply: oneshot::Sender<Result<(), CoordinatorError>>) {
        if let Err(err) = self.validate_request_answer(&client, &target) {
            let _ = reply.send(Err(err));
            return;
        }
        let revision = self.answer_revisions.get(&target.thread_id).copied().unwrap_or(0);
        if let Err(err) = self.answer_unchanged(&target.thread_id, revision) {
            let _ = reply.send(Err(err));
            return;
        }
        let adapter = self
            .threads
            .iter()
            .find(|thread| thread.id == target.thread_id)
            .filter(|thread| thread_provider_connected(&self.provider_statuses, thread))
            .and_then(|thread| self.providers.get(&thread.provider_id).cloned());
        let Some(adapter) = adapter else {
            let _ = reply.send(Err(CoordinatorError::unavailable("Reconnect the original provider before checking this answer.")));
            return;
        };
        let self_tx = self.self_tx.clone();
        tokio::spawn(async move {
            let read = adapter.read_thread_requests(target.thread_id.clone()).await;
            let _ = self_tx.send(ActorMessage::RequestAnswerRead { client, target, revision, read, reply });
        });
    }

    /// The rest of Node's `checkRequestAnswer` once the provider has read the thread: a failed read is the host's failure
    /// to check, in the host's words and never the adapter's; another answer started meanwhile is refused; then what the
    /// provider read stands for the thread's waiting questions, the question is checked again, and the host saves and
    /// publishes. Node then lets Claude and Grok answers marked ready to retry go from its outbox; this host keeps no
    /// outbox of uncertain answers, so there is nothing to let go.
    fn finish_request_answer_check(&mut self, client: &ClientContext, target: &AnswerTarget, revision: u64, read: ThreadRequestsRead) -> Result<(), CoordinatorError> {
        let Ok(requests) = read else {
            return Err(CoordinatorError::unavailable(HostErrorCode::Unavailable.default_message()));
        };
        self.answer_unchanged(&target.thread_id, revision)?;
        if let Some(requests) = requests {
            if let Some(thread) = self.threads.iter_mut().find(|thread| thread.id == target.thread_id) {
                thread.requests = requests;
                thread.updated_at = now_iso();
            }
        }
        self.validate_request_answer(client, target)?;
        self.save_workspace();
        self.shell_dirty = true;
        self.flush_dirty();
        Ok(())
    }

    /// Node's `validate` in `checkRequestAnswer`: the client may answer, and the question is still waiting as the client
    /// holds it, on the thread and provider it names.
    fn validate_request_answer(&self, client: &ClientContext, target: &AnswerTarget) -> Result<(), CoordinatorError> {
        if !client.may_answer {
            return Err(CoordinatorError::forbidden(format!("{REMOTE_PERMISSION_DENIED}{ANSWER_KEPT}")));
        }
        let thread = self
            .threads
            .iter()
            .find(|thread| thread.id == target.thread_id)
            .filter(|thread| !is_closed(thread) && thread.provider_id == target.provider_id);
        let waiting = thread.and_then(|thread| {
            thread.requests.iter().find(|request| request.get("id").and_then(Value::as_str) == Some(target.request_id.as_str()))
        });
        if waiting.and_then(request_questions_digest).as_deref() != Some(target.questions_digest.as_str()) {
            return Err(CoordinatorError::stale(format!("The original question changed or is no longer pending.{ANSWER_KEPT}")));
        }
        Ok(())
    }

    /// Node's `unchanged` in `readRequestDraft`: no answer to the thread is on its way, and none started since `revision`.
    fn answer_unchanged(&self, thread_id: &str, revision: u64) -> Result<(), CoordinatorError> {
        if self.answers_in_flight.contains_key(thread_id) {
            return Err(CoordinatorError {
                code: HostErrorCode::Busy,
                message: format!("This answer is still being sent. Wait for it to finish before checking it again.{ANSWER_KEPT}"),
            });
        }
        if self.answer_revisions.get(thread_id).copied().unwrap_or(0) != revision {
            return Err(CoordinatorError::stale(format!("Another answer started during this check. Check again.{ANSWER_KEPT}")));
        }
        Ok(())
    }

    /// Whether the host may act on a thread now, as Node's `assertCanAct` asks: a provider connected on the host, the
    /// thread there, and its own provider connected. `draft_kept` adds Node's words that the draft is saved.
    fn can_act(&self, thread_id: &str, draft_kept: bool) -> Result<&AgentThread, String> {
        let kept = if draft_kept { DRAFT_KEPT } else { "" };
        if !self.host_connected() {
            return Err(format!("{NO_PROVIDER_ON_HOST}{kept}"));
        }
        let thread = self.threads.iter().find(|t| t.id == thread_id).ok_or(NO_THREAD)?;
        if !thread_provider_connected(&self.provider_statuses, thread) {
            return Err(format!("{RECONNECT_PROVIDER}{kept}"));
        }
        Ok(thread)
    }

    /// Sends each thread's next queued follow-up once the thread is ready for it, as Node's `pumpFollowups` sends the
    /// user's prompts and Watcher's: one at a time, each after the turn before it. A queue whose last turn did not finish
    /// is paused for the user's review. Sotto's wake-ups wait whole, since this host sends none of them yet.
    fn pump_followups(&mut self) {
        if self.followups.items().is_empty() {
            return;
        }
        let watchers = watcher_thread_ids(&self.threads);
        let mut thread_ids: Vec<String> = Vec::new();
        for item in self.followups.items() {
            if !thread_ids.contains(&item.thread_id) {
                thread_ids.push(item.thread_id.clone());
            }
        }
        for thread_id in thread_ids {
            if self.busy_thread_ids.contains(&thread_id)
                || self.in_flight_sends.contains_key(&thread_id)
                || self.move_fences.contains_key(&thread_id)
            {
                continue;
            }
            let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
                continue;
            };
            let Some(head) = self.followups.items().iter().find(|i| i.thread_id == thread_id && i.wake_up != Some(true)) else {
                continue;
            };
            if head.status != "queued" || turn_running(thread) || !thread.requests.is_empty() {
                continue;
            }
            let rests_on = thread.last_turn.as_ref().map_or(UNKNOWN_TURN, |turn| turn.id.as_str());
            let reviewed = head.resume_after_turn_id.as_deref() == Some(rests_on);
            // A compaction that failed is a turn that did not finish, though the thread rests on the turn before it.
            let compaction_failed = thread.status == "error"
                && thread.extra.get("compaction").and_then(|c| c.get("status")).and_then(Value::as_str) == Some("failed");
            let finished = thread.last_turn.as_ref().is_some_and(|turn| turn.status == "completed") && !compaction_failed;
            // Node's review: the turn the thread rests on finished, or the user resumed the queue after it.
            if !finished && !reviewed {
                if self.followups.pause(&thread_id, QUEUE_UNREVIEWED, &watchers).is_err() {
                    self.error = Some("Could not pause the follow-up queue.".into());
                }
                self.shell_dirty = true;
                continue;
            }
            let ready = thread_provider_connected(&self.provider_statuses, thread)
                && (thread.status == "idle" || thread.status == "error" && reviewed)
                && (!thread.native_session_started || finished || reviewed)
                && thread.extra.get("historyStatus").and_then(Value::as_str).is_none_or(|status| status == "ready")
                && !is_closed(thread)
                && !SettledIn::new(&self.projects).settled(thread);
            if !ready {
                continue;
            }
            let head_id = head.id.clone();
            if let Ok(item) = self.followups.claim(&head_id, |i| i.wake_up == Some(true), &watchers) {
                self.shell_dirty = true;
                self.busy_thread_ids.hold(&thread_id);
                self.send_followup(item, None);
            }
        }
        self.flush_dirty();
    }

    /// Sends a follow-up the queue took, as the client that queued it, and settles it once the send is answered. A
    /// steered one carries its command's reply, answered once it is settled. The caller holds the thread for the send.
    fn send_followup(&mut self, item: QueuedFollowup, answer: Option<FollowupAnswer>) {
        if let Some(answer) = answer {
            self.followup_answers.insert(item.id.clone(), answer);
        }
        let origin = self.followup_origins.get(&item.id).cloned();
        let client = origin.as_ref().map_or_else(host_client, |origin| origin.client.clone());
        let message_id = origin.and_then(|origin| origin.message_id).or(item.message_id);
        let mut command = Map::new();
        command.insert("type".into(), json!("manual-send"));
        command.insert("threadId".into(), json!(item.thread_id));
        command.insert("text".into(), json!(item.text.trim()));
        command.insert("draftId".into(), json!(item.draft_id));
        command.insert("attachments".into(), Value::Array(item.attachments));
        for (key, list) in [("skills", item.skills), ("files", item.files)] {
            if let Some(list) = list {
                command.insert(key.into(), Value::Array(list));
            }
        }
        let (reply, answered) = oneshot::channel();
        let self_tx = self.self_tx.clone();
        let (item_id, draft_id) = (item.id, item.draft_id);
        tokio::spawn(async move {
            let outcome = answered.await.unwrap_or_else(|_| Err(CoordinatorError::unavailable("Host coordinator stopped.")));
            let _ = self_tx.send(ActorMessage::FollowupSent { item_id, draft_id, outcome });
        });
        let is_wake_up = item.wake_up == Some(true);
        self.spawn_cmd_manual_send(Some(item.thread_id), client, &command, message_id, is_wake_up, reply);
    }

    /// Settles a queued follow-up once its send is answered, as Node settles one: sent, it leaves the queue; not sent,
    /// it stays at the head, failed and saying why, until the user resumes or removes it.
    fn followup_sent(&mut self, item_id: &str, draft_id: &str, outcome: Result<Value, CoordinatorError>) {
        let delivery = self.deliveries.iter().rev().find(|d| d.draft_id == draft_id);
        let (settle, error) = match (&outcome, delivery) {
            (Ok(_), Some(d)) if d.status == "accepted" => (FollowupSettle::Accepted, None),
            (Ok(_), Some(d)) if d.status == "uncertain" => (FollowupSettle::Uncertain, d.error.clone()),
            (Ok(shell), d) => (
                FollowupSettle::Failed,
                d.and_then(|d| d.error.clone()).or_else(|| shell.get("error").and_then(Value::as_str).map(ToString::to_string)),
            ),
            (Err(err), _) => (FollowupSettle::Failed, Some(err.message.clone())),
        };
        let error = error.or_else(|| (settle != FollowupSettle::Accepted).then(|| "Could not send this follow-up.".to_string()));
        if self.followups.settle(item_id, settle, error, &watcher_thread_ids(&self.threads)).is_err() {
            self.error = Some("Could not save the follow-up queue.".into());
        }
        if settle == FollowupSettle::Accepted {
            self.followup_origins.remove(item_id);
        }
        if let Some(FollowupAnswer { client, reply }) = self.followup_answers.remove(item_id) {
            // A steer that did not go is turned down in the host's state, as Node's command path turns it down.
            if let Some(words) = self.followups.error_of(item_id) {
                self.command_refused(words);
            }
            let _ = reply.send(Ok(self.build_shell(client.may_answer)));
        }
        self.shell_dirty = true;
        self.pump_followups();
    }

    /// A command turned down as Node's command path turns one down: its words are both the host's error and its notice.
    fn command_refused(&mut self, words: String) {
        self.notice = words.clone();
        self.error = Some(words);
    }

    /// Settles or restores a thread or a project in Sotto's workspace, as Node's `setWorkspaceSettled`
    /// (`src/main/agents/workspace.ts`). Only the workspace's own mark moves: a thread's `settledAt` is its provider's.
    /// Settling one already settled keeps the time it was settled. `Err` holds Node's words for one that is not there.
    fn set_workspace_settled(&mut self, target: SettledTarget, id: &str, settle: bool) -> Result<(), String> {
        let (mark, missing) = match target {
            SettledTarget::Project => (
                self.projects.iter_mut().find(|p| p.id == id).map(|p| &mut p.workspace_settled_at),
                "That project is unavailable.",
            ),
            SettledTarget::Thread => (
                self.threads.iter_mut().find(|t| t.id == id).map(|t| &mut t.workspace_settled_at),
                "That thread is unavailable.",
            ),
        };
        let Some(mark) = mark else {
            return Err(missing.into());
        };
        *mark = if settle { Some(mark.take().unwrap_or_else(now_iso)) } else { None };
        self.save_workspace();
        Ok(())
    }

    /// Reads every thread against the record of failures seen, then ends the snoozes of threads that now need the
    /// user, as Node's `acceptSnapshot` does; true when a saved mark or snooze moved.
    fn track_marks(&mut self) -> bool {
        let failures = self.with_failures_seen(|record, view| record.track(view));
        let seen = &self.failures_seen;
        let snoozes = self.thread_snoozes.track(&self.threads, &self.projects, |id| seen.has(id));
        failures || snoozes
    }

    /// Runs `act` on the record of failures seen, with the threads as the host holds them now.
    fn with_failures_seen<T>(&mut self, act: impl FnOnce(&mut FailuresSeen, &ThreadsView<'_>) -> T) -> T {
        let statuses = &self.provider_statuses;
        let connected = |thread: &AgentThread| thread_provider_connected(statuses, thread);
        let view = ThreadsView { threads: &self.threads, projects: &self.projects, details: &self.details, connected: &connected };
        act(&mut self.failures_seen, &view)
    }

    /// What one client shows now, by the name it observes under; nothing once it observes nothing.
    fn set_observation(&mut self, observer: Observer, thread_ids: &[String], shown: Option<Vec<String>>) {
        if thread_ids.is_empty() {
            self.observations.remove(&observer);
        } else {
            self.observations.insert(observer, shown.unwrap_or_default());
        }
        self.show_threads();
    }

    /// Shows the threads every client shows, which sees each that has failed (ADR-0092), and tells every client when
    /// that moved a mark, as Node's `showThreads`.
    fn show_threads(&mut self) {
        let shown: HashSet<String> = self.observations.values().flatten().cloned().collect();
        if self.with_failures_seen(|record, view| record.show(shown, view)) {
            self.save_workspace();
            self.shell_dirty = true;
            self.flush_dirty();
        }
    }

    /// A client's own `observe-threads`, as Node's host service takes it: its threads replace those it observed under
    /// its ID, and it shows them all. Only the socket server may say a client shows fewer, which no remote command can.
    fn cmd_observe_threads(&mut self, client: &ClientContext, command: &Map<String, Value>) -> Result<Option<String>, CoordinatorError> {
        let refused = || CoordinatorError::invalid("threadIds must be thread IDs.");
        let Some(Value::Array(items)) = command.get("threadIds") else {
            return Err(refused());
        };
        if items.len() > OBSERVED_THREADS_MAX {
            return Err(refused());
        }
        let thread_ids = items
            .iter()
            .map(|item| match item.as_str() {
                Some(id) if !id.is_empty() && id.chars().count() <= THREAD_ID_MAX => Ok(id.to_string()),
                _ => Err(refused()),
            })
            .collect::<Result<Vec<_>, _>>()?;
        self.set_observation(Observer::Client(client.client_id.clone()), &thread_ids, Some(thread_ids.clone()));
        Ok(None)
    }

    /// Dismiss all (ADR-0092), as Node's `dismiss-failures`: each named thread that still stands in the failure its row
    /// showed reads as seen on every client, as if one had shown it, and the record is saved. It waits on no lane.
    fn cmd_dismiss_failures(&mut self, command: &Map<String, Value>) -> Result<Option<String>, CoordinatorError> {
        let refused = || CoordinatorError::invalid("failures must name threads and their failures.");
        let Some(Value::Array(items)) = command.get("failures") else {
            return Err(refused());
        };
        if items.is_empty() || items.len() > DISMISS_FAILURES_MAX {
            return Err(refused());
        }
        let mut named = HashMap::new();
        for item in items {
            let Some(item) = item.as_object().filter(|item| item.keys().all(|key| key == "threadId" || key == "failure")) else {
                return Err(refused());
            };
            let thread_id = required_id(item, "threadId", THREAD_ID_MAX).map_err(|_| refused())?;
            let Some(failure) = item.get("failure").and_then(Value::as_str).filter(|failure| failure.chars().count() <= 64) else {
                return Err(refused());
            };
            if self.threads.iter().any(|t| t.id == thread_id) {
                named.insert(thread_id.to_string(), failure.to_string());
            }
        }
        if self.with_failures_seen(|record, view| record.dismiss(&named, view)) {
            self.save_workspace();
        }
        Ok(None)
    }

    /// Snoozes a thread until a time or ends its snooze, as Node's `snooze-thread` (ADR-0175). A thread that is not
    /// there is turned down in this answer alone, as Node does.
    fn cmd_snooze_thread(&mut self, command: &Map<String, Value>) -> Result<Option<String>, CoordinatorError> {
        let tid = required_id(command, "threadId", THREAD_ID_MAX)?;
        let until = match command.get("until") {
            Some(Value::Null) => None,
            Some(Value::String(time)) => match SnoozeUntil::parse(time) {
                Some(time) => Some(time),
                None => return Err(CoordinatorError::invalid("until must be a time or null.")),
            },
            _ => return Err(CoordinatorError::invalid("until must be a time or null.")),
        };
        if !self.threads.iter().any(|t| t.id == tid) {
            return Ok(Some("That thread is unavailable. Nothing changed.".into()));
        }
        self.thread_snoozes.set(tid, until);
        self.track_marks();
        self.save_workspace();
        Ok(None)
    }

    fn handle_provider_event(&mut self, event: ProviderEvent) {
        // A cleared thread stays cleared (ADR-0140 decision 6): nothing a provider still reports of one brings it back.
        if event_thread_id(&event).is_some_and(|id| self.cleared.contains(id)) {
            return;
        }
        match event {
            ProviderEvent::StatusChanged {
                provider_id,
                status,
                models,
                client_update: _,
            } => {
                self.provider_statuses.insert(provider_id.clone(), status);
                self.models.retain(|m| m.provider_id != provider_id);
                self.models.extend(models);
                self.models_revision += 1;
                self.shell_dirty = true;
                // A queue waiting on its thread's provider goes once the provider connects.
                self.pump_followups();
            }
            ProviderEvent::TurnStarted {
                thread_id,
                turn_id,
                after_message_id,
                activity,
            } => {
                let flushed_id = self.flush_in_flight_user_message(&thread_id);
                self.upsert_activity_in_detail(&thread_id, activity);
                if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                    thread.status = "running".into();
                    thread.last_turn = Some(AgentTurnRecord {
                        extra: Map::new(),
                        id: turn_id,
                        status: "running".into(),
                        message_id: after_message_id.or(flushed_id),
                    });
                }
                self.refresh_thread_summary(&thread_id);
                self.shell_dirty = true;
            }
            ProviderEvent::MessageAdded { thread_id, message } => {
                self.flush_in_flight_user_message(&thread_id);
                let _ = self.thread_store.append_event(
                    &thread_id,
                    &ThreadEvent::MessageAdded {
                        at: message.created_at.clone(),
                        message: message.clone(),
                        redacted: None,
                    },
                );
                self.push_message_to_detail(&thread_id, message);
                self.refresh_thread_summary(&thread_id);
                self.shell_dirty = true;
            }
            ProviderEvent::MessageTextAppended {
                thread_id,
                message_id,
                append_text,
            } => {
                let _ = self.thread_store.append_event(
                    &thread_id,
                    &ThreadEvent::MessageTextAppended {
                        at: now_iso(),
                        message_id: message_id.clone(),
                        append_text: append_text.clone(),
                        redacted: None,
                    },
                );
                if let Some(detail) = self.details.get_mut(&thread_id) {
                    if let Some(msg) = detail.messages.iter_mut().find(|m| m.id == message_id) {
                        msg.text.push_str(&append_text);
                        detail.revision += 1;
                        self.dirty_details.insert(thread_id.clone());
                    }
                }
                self.refresh_thread_summary(&thread_id);
                self.shell_dirty = true;
            }
            ProviderEvent::MessageReplaced { thread_id, message } => {
                self.flush_in_flight_user_message(&thread_id);
                let _ = self.thread_store.append_event(
                    &thread_id,
                    &ThreadEvent::MessageReplaced {
                        at: message.created_at.clone(),
                        message: message.clone(),
                        redacted: None,
                    },
                );
                if let Some(detail) = self.details.get_mut(&thread_id) {
                    if let Some(msg) = detail.messages.iter_mut().find(|m| m.id == message.id) {
                        *msg = message;
                    } else {
                        detail.messages.push(message);
                    }
                    detail.revision += 1;
                    self.dirty_details.insert(thread_id.clone());
                }
                self.refresh_thread_summary(&thread_id);
                self.shell_dirty = true;
            }
            ProviderEvent::ActivityUpserted {
                thread_id,
                activity,
            } => {
                self.flush_in_flight_user_message(&thread_id);
                self.upsert_activity_in_detail(&thread_id, activity);
                self.refresh_thread_summary(&thread_id);
                self.shell_dirty = true;
            }
            ProviderEvent::RequestOpened { thread_id, request } => {
                self.flush_in_flight_user_message(&thread_id);
                if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                    if let Some(rid) = request.get("id").and_then(Value::as_str) {
                        thread
                            .requests
                            .retain(|r| r.get("id").and_then(Value::as_str) != Some(rid));
                    }
                    thread.requests.push(request);
                    thread.updated_at = now_iso();
                    self.shell_dirty = true;
                }
            }
            ProviderEvent::RequestCleared {
                thread_id,
                request_id,
            } => {
                if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
                    thread
                        .requests
                        .retain(|r| r.get("id").and_then(Value::as_str) != Some(request_id.as_str()));
                    thread.updated_at = now_iso();
                    self.shell_dirty = true;
                }
                // A queue waiting on the thread's question goes once it is answered.
                self.pump_followups();
            }
            ProviderEvent::TurnCompleted {
                thread_id,
                turn_id: _,
                status,
            } => {
                self.flush_in_flight_user_message(&thread_id);
                if let Some(in_flight) = self.in_flight_sends.get_mut(&thread_id) {
                    in_flight.turn_already_completed = Some(status.clone());
                }
                self.finish_turn(&thread_id, &status);
            }
        }
    }

    /// Records what a user message was sent with in Node's preview store, so its pictures show and its files open on
    /// either host program. A failed write costs only the markers: the message was already sent. The message itself is
    /// stored as it was sent; markers are placed only on its way to a client (`outbound`).
    fn record_sent(&mut self, thread_id: &str, message: &StoredMessage, attachments: &[StagedAttachmentEntry]) {
        if attachments.is_empty() {
            return;
        }
        let handles: Vec<StagedAttachmentHandle> = attachments.iter().map(|attachment| attachment.handle.clone()).collect();
        let command = message.command_id.clone().unwrap_or_default();
        let now = crate::workspace::now_ms() as f64;
        let _ = self.previews.remember(thread_id, &message.id, &command, &handles, now);
    }

    /// A copy of a thread's detail as a client is sent it, with the preview store's markers placed as Node's `decorate`
    /// places them on its outbound copy: any `preview` a stored or provider message carries comes off, and a sent message
    /// a live entry permits is marked.
    fn outbound(&self, mut detail: AgentThreadDetail) -> AgentThreadDetail {
        self.previews.decorate(&detail.thread_id, detail.messages.iter_mut(), crate::workspace::now_ms() as f64);
        if let Some(thread) = self.threads.iter().find(|t| t.id == detail.thread_id) {
            if let Some(started_from) = thread.extra.get("startedFrom") {
                if started_from.get("handover").and_then(|h| h.get("sent")).is_some() {
                    let from_provider = started_from
                        .get("threadId")
                        .and_then(Value::as_str)
                        .and_then(|src_id| self.threads.iter().find(|t| t.id == src_id))
                        .map(|t| t.provider_id.as_str())
                        .filter(|p| !p.is_empty())
                        .unwrap_or(thread.provider_id.as_str());
                    for msg in &mut detail.messages {
                        crate::thread_starts::apply_start_handover_split(msg, started_from, from_provider);
                    }
                }
            }
            if let Some(continued_from) = thread.extra.get("continuedFrom") {
                if continued_from.get("handover").is_some() {
                    for msg in &mut detail.messages {
                        crate::thread_starts::apply_continued_handover_split(msg, continued_from);
                    }
                }
            }
        }
        detail
    }

    fn flush_in_flight_user_message(&mut self, thread_id: &str) -> Option<String> {
        let (user_message, attachments) = {
            let in_flight = self.in_flight_sends.get_mut(thread_id)?;
            if in_flight.flushed {
                return Some(in_flight.message_id.clone());
            }
            in_flight.flushed = true;
            let message = StoredMessage {
                id: in_flight.message_id.clone(),
                role: "user".into(),
                text: in_flight.text.clone(),
                created_at: in_flight.created_at.clone(),
                command_id: Some(in_flight.command_id.clone()),
                turn_message_id: None,
                attachments: encode_stored_attachments(&in_flight.attachments),
                watcher_own_change: None,
                watcher_observed_changes: None,
                provider_error: None,
                handover: None,
            };
            (message, in_flight.attachments.clone())
        };
        self.record_sent(thread_id, &user_message, &attachments);
        let message_id = user_message.id.clone();
        let _ = self.thread_store.append_event(
            thread_id,
            &ThreadEvent::MessageAdded {
                at: user_message.created_at.clone(),
                message: user_message.clone(),
                redacted: None,
            },
        );
        self.push_message_to_detail(thread_id, user_message);
        if let Some(t) = self.threads.iter_mut().find(|t| t.id == thread_id) {
            t.native_session_started = true;
            t.last_user_message_id = Some(message_id.clone());
        }
        Some(message_id)
    }

    fn finish_turn(&mut self, thread_id: &str, status: &str) {
        let now = now_iso();
        if let Some(detail) = self.details.get_mut(thread_id) {
            let mut changed = false;
            for act in detail.activities.iter_mut() {
                if act.get("kind").and_then(Value::as_str) == Some("turn")
                    && act.get("status").and_then(Value::as_str) == Some("running")
                {
                    if let Some(obj) = act.as_object_mut() {
                        obj.insert("status".into(), Value::String(status.to_string()));
                        obj.insert("completedAt".into(), Value::String(now.clone()));
                        let title = match status {
                            "interrupted" => "Turn interrupted",
                            "failed" => "Turn failed",
                            _ => "Turn completed",
                        };
                        obj.insert("title".into(), Value::String(title.into()));
                        changed = true;
                    }
                    let _ = self.thread_store.upsert_activity(thread_id, act);
                }
            }
            if changed {
                detail.revision += 1;
                self.dirty_details.insert(thread_id.to_string());
            }
        }
        if let Some(thread) = self.threads.iter_mut().find(|t| t.id == thread_id) {
            thread.status = if status == "failed" { "error" } else { "idle" }.into();
            if let Some(ref mut turn) = thread.last_turn {
                turn.status = status.to_string();
            }
            thread.updated_at = now;
        }
        self.refresh_thread_summary(thread_id);
        self.shell_dirty = true;
        // Saved as it ends, so a host stopped before its next save does not start again with the turn still running.
        self.save_workspace();
        // The thread's next follow-up goes after a turn that finished; after one that did not, its queue is paused.
        self.pump_followups();
    }

    fn push_message_to_detail(&mut self, thread_id: &str, message: StoredMessage) {
        let detail = self
            .details
            .entry(thread_id.to_string())
            .or_insert_with(|| AgentThreadDetail {
                thread_id: thread_id.to_string(),
                revision: 0,
                messages: Vec::new(),
                activities: Vec::new(),
                earlier_available: None, earlier_steps: None,
            });
        detail.messages.push(message);
        detail.revision += 1;
        self.dirty_details.insert(thread_id.to_string());
    }

    fn upsert_activity_in_detail(&mut self, thread_id: &str, activity: Value) {
        let detail = self
            .details
            .entry(thread_id.to_string())
            .or_insert_with(|| AgentThreadDetail {
                thread_id: thread_id.to_string(),
                revision: 0,
                messages: Vec::new(),
                activities: Vec::new(),
                earlier_available: None, earlier_steps: None,
            });
        let position = if let Some(id) = activity.get("id").and_then(Value::as_str) {
            if let Some((idx, existing)) = detail
                .activities
                .iter_mut()
                .enumerate()
                .find(|(_, a)| a.get("id").and_then(Value::as_str) == Some(id))
            {
                *existing = activity;
                idx
            } else {
                detail.activities.push(activity);
                detail.activities.len() - 1
            }
        } else {
            detail.activities.push(activity);
            detail.activities.len() - 1
        };
        detail.revision += 1;
        // O(1) incremental upsert: never rewrite all past activity rows on every update. The store keeps the newest
        // MAX_AGENT_ACTIVITIES and so does the detail, which Node's protocol schemas refuse past that many.
        let _ = self
            .thread_store
            .upsert_activity(thread_id, &detail.activities[position]);
        if detail.activities.len() > MAX_AGENT_ACTIVITIES {
            let excess = detail.activities.len() - MAX_AGENT_ACTIVITIES;
            detail.activities.drain(..excess);
        }
        self.dirty_details.insert(thread_id.to_string());
    }

    fn refresh_thread_summary(&mut self, thread_id: &str) {
        let from_provider = self
            .threads
            .iter()
            .find(|t| t.id == thread_id)
            .and_then(|t| {
                let start = t.extra.get("startedFrom")?;
                start.get("handover")?.get("sent")?;
                let prov = start
                    .get("threadId")
                    .and_then(Value::as_str)
                    .and_then(|src| self.threads.iter().find(|s| s.id == src))
                    .map(|s| s.provider_id.clone())
                    .filter(|p| !p.is_empty())
                    .unwrap_or_else(|| t.provider_id.clone());
                Some((start.clone(), prov))
            });
        let continued_from = self
            .threads
            .iter()
            .find(|t| t.id == thread_id)
            .and_then(|t| t.extra.get("continuedFrom").filter(|v| v.get("handover").is_some()).cloned());
        if let (Some(thread), Some(detail)) = (
            self.threads.iter_mut().find(|t| t.id == thread_id),
            self.details.get(thread_id),
        ) {
            if from_provider.is_some() || continued_from.is_some() {
                let mut shown = detail.messages.clone();
                if let Some((ref started_from, ref prov)) = from_provider {
                    for msg in &mut shown {
                        crate::thread_starts::apply_start_handover_split(msg, started_from, prov);
                    }
                }
                if let Some(ref continued) = continued_from {
                    for msg in &mut shown {
                        crate::thread_starts::apply_continued_handover_split(msg, continued);
                    }
                }
                thread.summary = summarize_thread(&shown, &detail.activities, &thread.status);
            } else {
                thread.summary = summarize_thread(&detail.messages, &detail.activities, &thread.status);
            }
        }
    }

    fn rebuild_catalog(&mut self) {
        self.models.clear();
        for adapter in self.providers.values() {
            if !adapter.is_held() {
                self.models.extend(adapter.models());
            }
        }
        // Keep checked rows for connected providers and any non-idle outcome for disconnected providers.
        self.client_updates.retain(|u| {
            u.state != "idle"
                || self
                    .provider_statuses
                    .get(&u.id)
                    .is_some_and(|s| s.connection == "connected")
        });
        self.models_revision += 1;
    }

    fn flush_dirty(&mut self) {
        let dirty: Vec<String> = self.dirty_details.drain().collect();
        for tid in dirty {
            if let Some(detail) = self.details.get(&tid) {
                let _ = self
                    .broadcast_tx
                    .send(CoordinatorBroadcast::Detail(self.outbound(detail.clone())));
            }
        }
        if self.shell_dirty {
            self.shell_dirty = false;
            // A thread that changed may have failed, or may now need the user, which ends its snooze, before any client
            // is shown it.
            if self.track_marks() {
                self.save_workspace();
            }
            let shell = self.build_shell(false);
            let _ = self.broadcast_tx.send(CoordinatorBroadcast::Shell(shell));
        }
    }

    fn build_shell(&self, may_answer: bool) -> Value {
        let providers: Vec<&AgentProviderStatus> = ACTIVE_PROVIDERS
            .iter()
            .filter_map(|id| self.provider_statuses.get(*id))
            .collect();
        let connected_providers: Vec<&AgentProviderStatus> = providers
            .iter()
            .copied()
            .filter(|p| p.connection == "connected")
            .collect();
        let connected = !connected_providers.is_empty();
        let mut capabilities = AgentCapabilities::none();
        for p in &connected_providers {
            let c = &p.capabilities;
            if c.compact == Some(true) {
                capabilities.compact = Some(true);
            }
            if c.configure_thread == Some(true) {
                capabilities.configure_thread = Some(true);
            }
            capabilities.interrupt |= c.interrupt;
            capabilities.message_origin |= c.message_origin;
            capabilities.observe |= c.observe;
            capabilities.permissions |= c.permissions;
            capabilities.projects |= c.projects;
            capabilities.questions |= c.questions;
            capabilities.reconcile |= c.reconcile;
            if c.skills == Some(true) {
                capabilities.skills = Some(true);
            }
            if c.steer == Some(true) {
                capabilities.steer = Some(true);
            }
            capabilities.submit |= c.submit;
            capabilities.threads |= c.threads;
        }
        let active_provider = self
            .provider_statuses
            .get(&self.configuration.provider)
            .filter(|p| p.connection == "connected")
            .or_else(|| connected_providers.first().copied())
            .or_else(|| self.provider_statuses.get(&self.configuration.provider));
        let host_name = if connected_providers.len() == 1 {
            connected_providers[0].name.as_str()
        } else if connected_providers.len() > 1 {
            "Native providers"
        } else {
            provider_label(&self.configuration.provider)
        };
        let host_version = active_provider
            .map(|p| p.version.as_str())
            .filter(|v| !v.is_empty())
            .unwrap_or(HOST_VERSION);

        let busy_ids: Vec<&String> = self.busy_thread_ids.0.keys().collect();
        let owlets_root = crate::owlets::owlets_root(&self.data_directory);
        let owlet_projects: HashSet<String> = self
            .threads
            .iter()
            .filter(|t| crate::owlets::is_owlet_thread(&t.extra))
            .map(|t| t.project_id.clone())
            .collect();
        let visible_projects: Vec<&AgentProject> = self
            .projects
            .iter()
            .filter(|p| !crate::owlets::stray_owlet_folder(&owlets_root, &p.path, &p.id, &owlet_projects))
            .collect();
        // Each thread is published with its snooze, null when it has none, which tells a client this host keeps them.
        let threads: Vec<Value> = self
            .threads
            .iter()
            .map(|t| {
                let mut val = serde_json::to_value(t).unwrap_or_else(|_| json!({}));
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("snoozedUntil".into(), self.thread_snoozes.published(&t.id));
                    self.failures_seen.publish(&t.id, obj);
                }
                val
            })
            .collect();

        let mut shell = json!({
            "activeProjectId": self.active_project_id,
            "activeThreadId": self.active_thread_id,
            "assignments": [],
            "busyThreadIds": busy_ids,
            "clientCapabilities": { "mayAnswer": may_answer },
            "clientUpdates": self.client_updates,
            "composing": self.composing,
            "configuration": self.configuration,
            "connection": if connected { "connected" } else { "disconnected" },
            "credentials": {
                "antigravity": false,
                "grokSpeech": false,
                "reasoning": false,
                "secure": self.credentials_secure,
            },
            "deliveredDrafts": self.thread_drafts.delivered(),
            "obsoleteDrafts": self.thread_drafts.published_obsolete(),
            "threadDrafts": self.thread_drafts.published(),
            "threadDraftPersistence": self.thread_drafts.persistence(),
            "deliveries": self.deliveries,
            "draft": self.draft,
            "draftAttachments": self.draft_attachments,
            "draftRequestId": self.draft_request_id,
            "draftThreadId": self.draft_thread_id,
            "error": self.error,
            "followupReceipts": self.followups.published_receipts(),
            "followups": self.followups.published(),
            "globalLaneBusy": self.global_lane_busy,
            "historyEnabled": true,
            "hostId": self.host_id,
            "host": {
                "capabilities": capabilities,
                "connected": connected,
                "hostId": self.host_id,
                "models": self.models,
                "modelsRevision": self.models_revision,
                "name": host_name,
                "projects": visible_projects,
                "providers": providers,
                "threads": threads,
                "version": host_version,
            },
            "membership": { "status": "beta", "label": "", "expiresAt": null },
            "notice": self.notice,
            "pendingRequest": "",
            "queue": [],
            "reasoningAccounts": [],
            "skillCatalogs": self.skill_catalogs,
            "speech": { "id": 0, "text": "" },
            "voice": { "action": "none", "error": null, "revision": 0, "status": "off" },
        });
        if let Some(obj) = shell.as_object_mut() {
            if let Some(ref run) = self.client_updates_mgr.client_update_run {
                if let Ok(val) = serde_json::to_value(run) {
                    obj.insert("clientUpdateRun".into(), val);
                }
            }
            if let Some(ref dismissed_at) = self.client_updates_mgr.client_updates_dismissed_at {
                obj.insert(
                    "clientUpdatesDismissedAt".into(),
                    Value::String(dismissed_at.clone()),
                );
            }
        }
        shell
    }

    fn save_workspace(&self) {
        let _ = self.save_workspace_reporting();
    }

    /// `save_workspace`, saying whether `workspace.json`, which holds each thread's settings, was written.
    fn save_workspace_reporting(&self) -> Result<(), String> {
        let saved = self.save_workspace_file();

        // Persist `threads.json` in TypeScript `ThreadRegistry` format (`{ bindings: [{ threadId, provider, sessionId, projectId, createdAt }] }`),
        // preserving all existing bindings (including bindings for other/unloaded providers).
        let mut merged = self.thread_bindings.clone();
        for t in &self.threads {
            merged.entry(t.id.clone()).or_insert_with(|| ThreadBindingRecord {
                thread_id: t.id.clone(),
                provider: t.provider_id.clone(),
                session_id: t.id.clone(),
                project_id: t.project_id.clone(),
                created_at: if t.created_at.is_empty() {
                    now_iso()
                } else {
                    t.created_at.clone()
                },
            });
        }
        let mut registry_bindings: Vec<ThreadBindingRecord> = merged.into_values().collect();
        registry_bindings
            .sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.thread_id.cmp(&b.thread_id)));
        let registry = json!({ "bindings": registry_bindings });
        let _ = write_atomic_json(&self.data_directory.join("threads.json"), &registry);

        let _ = self.save_agents_file();
        saved
    }

    fn save_workspace_file(&self) -> Result<(), String> {
        // Persist `workspace.json` in TypeScript's exact `workspaceSchema` format:
        // `{ snapshot, projectAliases, creations, clearedThreadIds }`, preserving extra fields.
        let mut snapshot = self.snapshot_extra.clone();
        snapshot.insert("hostId".into(), Value::String(self.host_id.clone()));
        snapshot.insert("connected".into(), Value::Bool(false));
        snapshot.insert(
            "name".into(),
            Value::String(provider_label(&self.configuration.provider).to_string()),
        );
        snapshot.insert("version".into(), Value::String(HOST_VERSION.into()));
        snapshot.insert(
            "capabilities".into(),
            serde_json::to_value(AgentCapabilities::none()).unwrap_or_else(|_| json!({})),
        );
        snapshot.insert(
            "models".into(),
            serde_json::to_value(&self.models).unwrap_or_else(|_| json!([])),
        );
        snapshot.insert(
            "projects".into(),
            serde_json::to_value(&self.projects).unwrap_or_else(|_| json!([])),
        );
        let stored_threads: Vec<Value> = self
            .threads
            .iter()
            .map(|t| {
                let mut val = serde_json::to_value(t).unwrap_or_else(|_| json!({}));
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("messages".into(), Value::Array(Vec::new()));
                    obj.remove("summary");
                    obj.remove("bringBack");
                    obj.remove("broughtBack");
                    for key in ["activities", "createdAt", "updatedAt"] {
                        let empty = obj.get(key).is_some_and(|v| {
                            v.as_array().is_some_and(Vec::is_empty) || v.as_str() == Some("")
                        });
                        if empty {
                            obj.remove(key);
                        }
                    }
                }
                val
            })
            .collect();
        snapshot.insert("threads".into(), Value::Array(stored_threads));

        let mut file_obj = self.file_extra.clone();
        file_obj.insert("snapshot".into(), Value::Object(snapshot));
        file_obj.insert("projectAliases".into(), Value::Array(self.project_aliases.clone()));
        file_obj.insert("creations".into(), Value::Array(self.creations.clone()));
        file_obj.insert(
            "clearedThreadIds".into(),
            serde_json::to_value(&self.cleared_thread_ids).unwrap_or_else(|_| json!([])),
        );
        file_obj.insert(
            "configuration".into(),
            serde_json::to_value(&self.configuration).unwrap_or_else(|_| json!({})),
        );
        write_atomic_json(&self.data_directory.join("workspace.json"), &Value::Object(file_obj))
            .map_err(|e| format!("Could not save workspace.json: {e}"))
    }

    fn save_agents_file(&self) -> Result<(), String> {
        // Persist `agents.json` preserving every existing Node field so switching between
        // Node and Rust hosts never loses provider choices (`disconnectedProviders`) or
        // Node-only coordinator records (`savedSchema` in `src/main/agents/control.ts`).
        let mut agents_obj = self.agents_json_extra.clone();
        agents_obj.insert(
            "configuration".into(),
            self.configuration
                .to_node_agents_json(&self.agents_config_extra),
        );
        agents_obj
            .entry("activeThreadId".to_string())
            .or_insert(Value::Null);
        agents_obj
            .entry("activeProjectId".to_string())
            .or_insert(Value::Null);
        agents_obj
            .entry("draft".to_string())
            .or_insert_with(|| Value::String(String::new()));
        agents_obj
            .entry("draftThreadId".to_string())
            .or_insert(Value::Null);
        agents_obj
            .entry("composing".to_string())
            .or_insert(Value::Bool(false));
        agents_obj
            .entry("outbox".to_string())
            .or_insert_with(|| Value::Array(Vec::new()));
        agents_obj.insert(THREAD_SNOOZES_KEY.into(), self.thread_snoozes.saved());
        agents_obj.insert(FAILURES_SEEN_KEY.into(), self.failures_seen.saved());
        agents_obj.insert(ANSWERED_REQUESTS_KEY.into(), self.answered_requests.saved());
        if self.move_fences.is_empty() {
            agents_obj.remove(MOVE_FENCES_KEY);
        } else {
            let fences: Vec<Value> = self
                .move_fences
                .iter()
                .map(|(thread_id, words)| json!({ "threadId": thread_id, "words": words }))
                .collect();
            agents_obj.insert(MOVE_FENCES_KEY.into(), Value::Array(fences));
        }
        self.thread_drafts.save_into(&mut agents_obj);
        write_atomic_json(&self.data_directory.join("agents.json"), &Value::Object(agents_obj))
            .map_err(|e| format!("Could not save agents.json: {e}"))
    }

    fn fenced_command_thread_id(
        &self,
        cmd_type: &str,
        command: &Map<String, Value>,
        client: &ClientContext,
        selected_thread_id: Option<&str>,
    ) -> Option<String> {
        if cmd_type == "send" {
            if let Some(tid) = command
                .get("draft")
                .and_then(|d| d.get("threadId"))
                .and_then(Value::as_str)
            {
                return Some(tid.to_string());
            }
            if !client.client_id.is_empty() {
                return selected_thread_id.map(ToString::to_string);
            }
            return self
                .draft_thread_id
                .clone()
                .or_else(|| self.active_thread_id.clone());
        }
        if cmd_type == "steer-followup" {
            if let Some(tid) = command.get("threadId").and_then(Value::as_str) {
                return Some(tid.to_string());
            }
            if let Some(item_id) = command.get("itemId").and_then(Value::as_str) {
                return self
                    .followups
                    .items()
                    .iter()
                    .find(|i| i.id == item_id)
                    .map(|i| i.thread_id.clone());
            }
            return None;
        }
        command
            .get("threadId")
            .and_then(Value::as_str)
            .map(ToString::to_string)
    }

    /// Records the thread this one continues on another machine/provider (`workspace.ts:885-894`).
    fn set_continued_from_inner(&mut self, thread_id: &str, from: Value) -> Result<(), String> {
        let Some(idx) = self.threads.iter().position(|t| t.id == thread_id) else {
            return Err("Unknown thread.".into());
        };
        let incoming_tid = from.get("threadId").and_then(Value::as_str);
        if let Some(existing) = self.threads[idx].extra.get("continuedFrom") {
            if existing.get("threadId").and_then(Value::as_str) != incoming_tid {
                return Err("This thread continues another thread.".into());
            }
        }
        let prev_from = self.threads[idx].extra.get("continuedFrom").cloned();
        let prev_title_source = self.threads[idx].title_source.clone();
        let prev_titled = self.threads[idx].extra.get("titledFromFirstMessage").cloned();
        let prev_updated_at = self.threads[idx].updated_at.clone();

        self.threads[idx].extra.insert("continuedFrom".into(), from);
        if self.threads[idx].title_source.as_deref() != Some("user") {
            self.threads[idx].title_source = Some("generated".into());
            self.threads[idx].extra.remove("titledFromFirstMessage");
        }
        self.threads[idx].updated_at = now_iso();

        if let Err(err) = self.save_workspace_file() {
            match prev_from {
                Some(v) => {
                    self.threads[idx].extra.insert("continuedFrom".into(), v);
                }
                None => {
                    self.threads[idx].extra.remove("continuedFrom");
                }
            }
            self.threads[idx].title_source = prev_title_source;
            match prev_titled {
                Some(v) => {
                    self.threads[idx]
                        .extra
                        .insert("titledFromFirstMessage".into(), v);
                }
                None => {
                    self.threads[idx].extra.remove("titledFromFirstMessage");
                }
            }
            self.threads[idx].updated_at = prev_updated_at;
            return Err(err);
        }
        self.refresh_thread_summary(thread_id);
        self.shell_dirty = true;
        self.flush_dirty();
        Ok(())
    }

    /// Records a thread that continues this one, newest last (`workspace.ts:907-914`).
    fn add_continued_in_inner(&mut self, thread_id: &str, link: Value) -> Result<(), String> {
        let Some(idx) = self.threads.iter().position(|t| t.id == thread_id) else {
            return Err("Unknown thread.".into());
        };
        let link_tid = link.get("threadId").and_then(Value::as_str).map(ToString::to_string);
        let prev_in = self.threads[idx].extra.get("continuedIn").cloned();
        let prev_updated_at = self.threads[idx].updated_at.clone();

        let mut list: Vec<Value> = prev_in
            .as_ref()
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|item| {
                link_tid.as_deref().is_none_or(|tid| {
                    item.get("threadId").and_then(Value::as_str) != Some(tid)
                })
            })
            .collect();
        list.push(link);
        if list.len() > THREAD_CONTINUED_IN_MAX {
            let drain_count = list.len() - THREAD_CONTINUED_IN_MAX;
            list.drain(..drain_count);
        }
        self.threads[idx]
            .extra
            .insert("continuedIn".into(), Value::Array(list));
        self.threads[idx].updated_at = now_iso();

        if let Err(err) = self.save_workspace_file() {
            match prev_in {
                Some(v) => {
                    self.threads[idx].extra.insert("continuedIn".into(), v);
                }
                None => {
                    self.threads[idx].extra.remove("continuedIn");
                }
            }
            self.threads[idx].updated_at = prev_updated_at;
            return Err(err);
        }
        self.shell_dirty = true;
        self.flush_dirty();
        Ok(())
    }

    /// Atomically evaluates move eligibility and persists the move fence in one actor turn (#1178).
    fn hold_thread_for_move_inner(
        &mut self,
        thread_id: &str,
        machine: &str,
        moving_to: Option<&str>,
        delegated_open: bool,
        full: bool,
    ) -> HoldThreadOutcome {
        let Some(thread) = self.threads.iter().find(|t| t.id == thread_id) else {
            return HoldThreadOutcome::Refused(crate::thread_moves::WORD_GONE.into());
        };
        let unresolved = self.pending_thread_work(thread_id)
            || self
                .followups
                .items()
                .iter()
                .any(|item| item.thread_id == thread_id);
        let fenced = moving_to.is_none() && self.move_fences.contains_key(thread_id);
        let delegated_working = delegated_open
            || crate::thread_moves::delegated_threads_below(&self.threads, thread_id)
                .iter()
                .any(|child| {
                    self.threads
                        .iter()
                        .find(|t| t.id == *child)
                        .is_some_and(crate::thread_moves::is_thread_turn_running)
                });
        let elig = crate::thread_moves::MoveEligibility {
            delegated_working,
            background_work: crate::thread_moves::watcher_background_work_count(thread),
            unresolved,
            moving_to,
            fenced,
        };
        if let Some(refusal) = crate::thread_moves::thread_move_refusal(thread, &elig) {
            return HoldThreadOutcome::Refused(refusal);
        }
        if full {
            return HoldThreadOutcome::Refused(crate::thread_moves::WORD_FULL.into());
        }
        let words = crate::thread_moves::fence_words(machine);
        let prev = self.move_fences.insert(thread_id.to_string(), words);
        if let Err(err) = self.save_agents_file() {
            match prev {
                Some(old) => {
                    self.move_fences.insert(thread_id.to_string(), old);
                }
                None => {
                    self.move_fences.remove(thread_id);
                }
            }
            return HoldThreadOutcome::Error(err);
        }
        HoldThreadOutcome::Fenced
    }

    /// Builds a handover of an ordinary thread (`workspace.ts:661-674`), stripping any prior
    /// `continuedFrom` handover prefix so a thread moved twice carries only its own words.
    fn build_thread_handover_inner(
        &self,
        thread_id: &str,
    ) -> Option<crate::thread_starts::BuiltHandover> {
        let thread = self.threads.iter().find(|t| t.id == thread_id)?;
        if matches!(thread.kind.as_deref(), Some("watcher" | "watcher-history"))
            || thread.provider_id.is_empty()
        {
            return None;
        }
        let history_kept = crate::attachment_previews::history_enabled(&self.data_directory);
        let store_messages = match self.thread_store.read_messages(thread_id) {
            Ok(msgs) => Some(msgs),
            // Fail closed when local history is enabled and SQLite cannot be read (`workspace.ts:668`).
            Err(_) if history_kept => return None,
            Err(_) => None,
        };
        let raw_messages = match store_messages {
            Some(ref msgs) if !msgs.is_empty() => msgs.as_slice(),
            _ => self
                .details
                .get(thread_id)
                .map(|d| d.messages.as_slice())
                .unwrap_or(&[]),
        };
        let wake_ups = self.thread_store.read_wake_ups(thread_id).unwrap_or_default();
        let tool_records = self
            .thread_store
            .activity_count(thread_id)
            .ok()
            .filter(|&n| n > 0)
            .unwrap_or_else(|| self.details.get(thread_id).map_or(0, |d| d.activities.len()));
        let continued_from = thread.extra.get("continuedFrom");
        let shown: Vec<StoredMessage> = raw_messages
            .iter()
            .map(|msg| crate::thread_starts::continued_words_only(msg, continued_from))
            .collect();
        Some(crate::thread_starts::build_thread_handover(
            &thread.id,
            Some(&thread.title),
            &thread.provider_id,
            &shown,
            &wake_ups,
            tool_records,
            history_kept,
        ))
    }
}

struct LoadedAgentsJson {
    extra: Map<String, Value>,
    config_extra: Map<String, Value>,
    configuration: Option<AgentConfiguration>,
}

const KNOWN_NODE_CONFIG_KEYS: &[&str] = &[
    "provider",
    "enabledProviders",
    "disconnectedProviders",
    "enabled",
    "projectsDirectory",
    "defaultModelId",
    "reasoning",
    "reasoningModel",
    "reasoningEffort",
    "checkClientUpdates",
    "museDisableSandbox",
    "claudeUltracodeEffort",
    "antigravitySignInMethod",
    "antigravityProject",
    "antigravityLocation",
    "antigravityBinaryPath",
    "newThreadModelId",
    "newThreadReasoningEffort",
    "newThreadSpeed",
    "newThreadRuntimeMode",
];

/// Loads `agents.json` (Node's `savedSchema`) when present, returning its preserved non-configuration
/// fields alongside its `AgentConfiguration` (and any unknown configuration fields preserved only
/// for `agents.json`, never leaked into shell snapshots). Fails closed on unreadable or malformed
/// existing files so a broken file never silently reconnects providers the user disconnected.
fn load_agents_json(dir: &Path) -> Result<Option<LoadedAgentsJson>, String> {
    let path = dir.join("agents.json");
    let raw = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("Could not read saved agents.json: {err}")),
    };
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|err| format!("Saved agents.json is not valid JSON: {err}"))?;
    let Some(mut root) = parsed.as_object().cloned() else {
        return Err("Saved agents.json must be a JSON object.".into());
    };
    let mut config_extra = Map::new();
    let configuration = match root.remove("configuration") {
        Some(v) => {
            if let Some(obj) = v.as_object() {
                for (k, val) in obj {
                    if !KNOWN_NODE_CONFIG_KEYS.contains(&k.as_str()) {
                        config_extra.insert(k.clone(), val.clone());
                    }
                }
            }
            Some(
                serde_json::from_value::<AgentConfiguration>(v)
                    .map_err(|err| format!("Saved agents.json has invalid configuration: {err}"))?,
            )
        }
        None => None,
    };
    Ok(Some(LoadedAgentsJson {
        extra: root,
        config_extra,
        configuration,
    }))
}

/// Loads `workspace.json` in TypeScript's `workspaceSchema` format (`{ snapshot, projectAliases, creations, clearedThreadIds }`)
/// together with provider configuration from `agents.json`.
/// Refuses corrupt or unreadable existing files instead of replacing saved state with defaults.
fn load_persisted_workspace(dir: &Path) -> Result<LoadedWorkspace, String> {
    let (agents_json_extra, agents_config_extra, agents_configuration) =
        match load_agents_json(dir)? {
            Some(loaded) => (loaded.extra, loaded.config_extra, loaded.configuration),
            None => (Map::new(), Map::new(), None),
        };

    let path = dir.join("workspace.json");
    let raw = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let had_saved_configuration = agents_configuration.is_some();
            return Ok(LoadedWorkspace {
                agents_json_extra,
                agents_config_extra,
                had_saved_configuration,
                configuration: agents_configuration.unwrap_or_default(),
                ..LoadedWorkspace::default()
            });
        }
        Err(err) => {
            return Err(format!("Could not read saved workspace.json: {err}"));
        }
    };
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|err| format!("Saved workspace.json is not valid JSON: {err}"))?;
    let Some(mut root) = parsed.as_object().cloned() else {
        return Err("Saved workspace.json must be a JSON object.".into());
    };

    let Some(snapshot_val) = root.remove("snapshot") else {
        return Err("Saved workspace.json is missing required snapshot object.".into());
    };
    let Some(mut snapshot) = snapshot_val.as_object().cloned() else {
        return Err("Saved workspace.json snapshot must be a JSON object.".into());
    };

    let projects: Vec<AgentProject> = match snapshot.remove("projects") {
        Some(v) => serde_json::from_value(v)
            .map_err(|err| format!("Saved workspace.json has invalid projects: {err}"))?,
        None => Vec::new(),
    };
    let mut threads: Vec<AgentThread> = match snapshot.remove("threads") {
        Some(v) => serde_json::from_value(v)
            .map_err(|err| format!("Saved workspace.json has invalid threads: {err}"))?,
        None => Vec::new(),
    };
    let project_aliases = root
        .remove("projectAliases")
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    let creations = root
        .remove("creations")
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    let cleared_thread_ids = root
        .remove("clearedThreadIds")
        .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok())
        .unwrap_or_default();
    // A cleared thread stays cleared (ADR-0140 decision 6): Node's workspace drops one its saved snapshot still holds as
    // it loads, and the pull requests it kept unlinked (`initialize`). It leaves the creations as they are, and so does
    // this host.
    if !cleared_thread_ids.is_empty() {
        let cleared: HashSet<&str> = cleared_thread_ids.iter().map(String::as_str).collect();
        threads.retain(|thread| !cleared.contains(thread.id.as_str()));
        forget_unlinked_pull_requests(&mut root, |id| cleared.contains(id));
    }
    let workspace_configuration = root
        .remove("configuration")
        .and_then(|v| serde_json::from_value::<AgentConfiguration>(v).ok());
    let had_saved_configuration = agents_configuration.is_some() || workspace_configuration.is_some();
    let configuration = agents_configuration
        .or(workspace_configuration)
        .unwrap_or_default();

    Ok(LoadedWorkspace {
        projects,
        threads,
        project_aliases,
        creations,
        cleared_thread_ids,
        snapshot_extra: snapshot,
        file_extra: root,
        agents_json_extra,
        agents_config_extra,
        had_saved_configuration,
        configuration,
    })
}

/// Takes threads' entries out of the pull requests Node's workspace keeps unlinked (`unlinkedPullRequests` in
/// `workspace.json`), which this host carries as they were, as Node's workspace lets a deleted or cleared thread's go:
/// a list left empty goes too, as Node's `syncUnlinkedPullRequestsState` deletes one.
const GIT_PULL_REQUEST_LINKS_MAX: usize = 50;

/// Returns the URL of the pull request on the branch a thread's folder is on (`branchPullRequestUrl`).
fn branch_pull_request_url(thread: &AgentThread) -> Option<String> {
    thread
        .worktree
        .as_ref()?
        .git
        .as_ref()?
        .get("pullRequest")?
        .get("url")?
        .as_str()
        .map(ToString::to_string)
}

/// Whether `thread` knows `url` (its branch's own PR or one in its `pullRequests` list).
fn knows_pull_request(thread: &AgentThread, url: &str) -> bool {
    let Some(key) = crate::pull_requests::pull_request_key(url) else {
        return false;
    };
    if branch_pull_request_url(thread)
        .as_deref()
        .and_then(crate::pull_requests::pull_request_key)
        .as_deref()
        == Some(key.as_str())
    {
        return true;
    }
    thread
        .extra
        .get("pullRequests")
        .and_then(Value::as_array)
        .is_some_and(|links| {
            links.iter().any(|item| {
                item.get("url")
                    .and_then(Value::as_str)
                    .and_then(crate::pull_requests::pull_request_key)
                    .as_deref()
                    == Some(key.as_str())
            })
        })
}

/// Mirrors `linkPullRequestRecord` (`src/main/agents/workspace.ts`): deduplicates by `pull_request_key`,
/// preserves `source` and `linkedAt` on update, and evicts settled links before open ones when at the 50-link limit.
fn link_pull_request_record(thread: &mut AgentThread, number: u64, url: &str, title: &str, source: &str) {
    link_pull_request_record_with_state(thread, number, url, title, "open", false, source);
}

fn link_pull_request_record_with_state(
    thread: &mut AgentThread,
    number: u64,
    url: &str,
    title: &str,
    state: &str,
    draft: bool,
    source: &str,
) {
    let url = url.trim();
    let Some(key) = crate::pull_requests::pull_request_key(url) else {
        return;
    };
    let mut links = thread
        .extra
        .get("pullRequests")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let clipped_title = crate::workspace::clip_utf16(title, 500).to_string();
    let existing_idx = links.iter().position(|item| {
        item.get("url")
            .and_then(Value::as_str)
            .and_then(crate::pull_requests::pull_request_key)
            .as_deref()
            == Some(key.as_str())
    });
    if let Some(idx) = existing_idx {
        if let Some(obj) = links[idx].as_object_mut() {
            obj.insert("number".into(), json!(number));
            obj.insert("url".into(), Value::String(url.to_string()));
            obj.insert("title".into(), Value::String(clipped_title));
            obj.insert("state".into(), Value::String(state.to_string()));
            obj.insert("draft".into(), Value::Bool(draft));
        }
    } else {
        while links.len() >= GIT_PULL_REQUEST_LINKS_MAX {
            let settled_idx = links
                .iter()
                .position(|item| item.get("state").and_then(Value::as_str) != Some("open"));
            links.remove(settled_idx.unwrap_or(0));
        }
        links.push(json!({
            "number": number,
            "url": url,
            "title": clipped_title,
            "state": state,
            "draft": draft,
            "source": source,
            "linkedAt": now_iso(),
        }));
    }
    thread.extra.insert("pullRequests".into(), Value::Array(links));
}

fn remember_unlinked_pull_request(workspace: &mut Map<String, Value>, thread_id: &str, url: &str) -> bool {
    let Some(key) = crate::pull_requests::pull_request_key(url) else {
        return false;
    };
    let mut entries = workspace
        .get("unlinkedPullRequests")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut had = false;
    if let Some(entry) = entries.iter_mut().find(|e| e.get("threadId").and_then(Value::as_str) == Some(thread_id)) {
        let mut keys: Vec<String> = entry
            .get("keys")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
            .unwrap_or_default();
        if let Some(pos) = keys.iter().position(|k| k == &key) {
            had = true;
            keys.remove(pos);
        }
        keys.push(key);
        if keys.len() > GIT_PULL_REQUEST_LINKS_MAX {
            let drain = keys.len() - GIT_PULL_REQUEST_LINKS_MAX;
            keys.drain(..drain);
        }
        if let Some(obj) = entry.as_object_mut() {
            obj.insert("keys".into(), Value::Array(keys.into_iter().map(Value::String).collect()));
        }
    } else {
        entries.push(json!({ "threadId": thread_id, "keys": [key] }));
        if entries.len() > 10_000 {
            let drain = entries.len() - 10_000;
            entries.drain(..drain);
        }
    }
    workspace.insert("unlinkedPullRequests".into(), Value::Array(entries));
    !had
}

fn clear_unlinked_pull_request(workspace: &mut Map<String, Value>, thread_id: &str, url: &str) -> bool {
    let Some(key) = crate::pull_requests::pull_request_key(url) else {
        return false;
    };
    let Some(Value::Array(entries)) = workspace.get_mut("unlinkedPullRequests") else {
        return false;
    };
    let mut removed = false;
    entries.retain_mut(|entry| {
        if entry.get("threadId").and_then(Value::as_str) != Some(thread_id) {
            return true;
        }
        let Some(Value::Array(keys)) = entry.get_mut("keys") else {
            return false;
        };
        let before = keys.len();
        keys.retain(|k| k.as_str() != Some(key.as_str()));
        if keys.len() != before {
            removed = true;
        }
        !keys.is_empty()
    });
    if entries.is_empty() {
        workspace.remove("unlinkedPullRequests");
    }
    removed
}

fn forget_unlinked_pull_requests(workspace: &mut Map<String, Value>, gone: impl Fn(&str) -> bool) {
    let Some(Value::Array(entries)) = workspace.get_mut("unlinkedPullRequests") else { return };
    let before = entries.len();
    entries.retain(|entry| entry.get("threadId").and_then(Value::as_str).is_none_or(|id| !gone(id)));
    if entries.is_empty() && before > 0 {
        workspace.remove("unlinkedPullRequests");
    }
}

/// Reads `threads.json`. One that is there and does not read is moved aside as `.corrupt-<millis>`, as Node's registry
/// moves it, rather than written over at the next save: its bindings name the key each provider store holds a Node
/// thread's record under (ADR-0214).
fn load_thread_bindings(dir: &Path) -> HashMap<String, ThreadBindingRecord> {
    let path = dir.join("threads.json");
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return HashMap::new();
    };
    let val = match serde_json::from_str::<Value>(&raw) {
        Ok(val) if val.get("bindings").is_some_and(Value::is_array) => val,
        _ => {
            let _ = std::fs::rename(&path, crate::workspace::corrupt_copy_path(&path));
            return HashMap::new();
        }
    };
    let mut map = HashMap::new();
    if let Some(arr) = val.get("bindings").and_then(Value::as_array) {
        for item in arr {
            if let Ok(rec) = serde_json::from_value::<ThreadBindingRecord>(item.clone()) {
                map.entry(rec.thread_id.clone()).or_insert(rec);
            }
        }
    }
    map
}

/// The threads as they were saved, with each worktree this host made under the data folder as it was named, before it
/// recorded where a link in that name leads as Node does, named again where it leads: the same folder, so its own
/// checks read it as the thread's. Only a record named directly in the data folder's reserved place moves, and only
/// its name; a folder that is itself a link still reads as redirected.
fn with_real_worktree_folders(data_directory: &Path, mut threads: Vec<AgentThread>) -> Vec<AgentThread> {
    let Ok(real) = crate::worktree_reclaim::realpath(data_directory) else {
        return threads;
    };
    let named = data_directory.join(crate::worktree_reclaim::THREAD_WORKTREE_FOLDER);
    let real = real.join(crate::worktree_reclaim::THREAD_WORKTREE_FOLDER);
    if named == real {
        return threads;
    }
    for thread in &mut threads {
        let Some(worktree) = thread.worktree.as_mut().filter(|w| w.mode == "independent" && w.reused != Some(true)) else {
            continue;
        };
        let Some((old, name)) = worktree.path.clone().and_then(|path| {
            let folder = Path::new(&path);
            let name = folder.file_name().filter(|_| folder.parent() == Some(named.as_path()))?.to_owned();
            Some((path, name))
        }) else {
            continue;
        };
        let new = real.join(name).to_string_lossy().into_owned();
        if thread.working_directory.as_deref() == Some(old.as_str()) {
            thread.working_directory = Some(new.clone());
        }
        worktree.path = Some(new);
    }
    threads
}

/// Whether `settings.json` allows writing thread titles (`threadTitles.ts:224`, `threadTitle.ts:61`):
/// requires both `historyEnabled` (default `true`) and `threadTitles` (default `true`), failing closed
/// when `settings.json` exists and cannot be read.
fn title_writing_allowed(data_directory: &Path) -> bool {
    let saved = match std::fs::read(data_directory.join("settings.json")) {
        Ok(bytes) => serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes))
            .ok()
            .filter(Value::is_object)
            .unwrap_or(Value::Null),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Value::Null,
        Err(_) => return false,
    };
    saved.get("historyEnabled").and_then(Value::as_bool).unwrap_or(true)
        && saved.get("threadTitles").and_then(Value::as_bool).unwrap_or(true)
}

#[cfg(test)]
fn allocate_independent_worktree(
    data_dir: &Path,
    project_path: &str,
    base_branch: Option<&str>,
) -> Result<AgentThreadWorktree, String> {
    allocate_independent_worktree_with_checkout(data_dir, project_path, base_branch, None)
}

fn allocate_independent_worktree_with_checkout(
    data_dir: &Path,
    project_path: &str,
    base_branch: Option<&str>,
    checkout_branch: Option<&str>,
) -> Result<AgentThreadWorktree, String> {
    let repo_root = run_git_sync(project_path, &["rev-parse", "--show-toplevel"])
        .map(|s| s.trim().to_string())
        .map_err(|_| "Separate worktrees require a Git repository.".to_string())?;
    // Both are recorded where any link in them leads, as Node's `allocate` records them with `realpath`: a worktree's own
    // checks compare its folder with the real data folder, so one named through a link would never read as the thread's.
    let repo_root = crate::worktree_reclaim::realpath(Path::new(&repo_root))
        .map(|real| real.to_string_lossy().into_owned())
        .map_err(|_| "Separate worktrees require a Git repository.".to_string())?;
    let data_dir = crate::worktree_reclaim::realpath(data_dir).map_err(|e| format!("Could not create thread-worktrees folder: {e}"))?;
    let worktrees_root = data_dir.join(crate::worktree_reclaim::THREAD_WORKTREE_FOLDER);
    std::fs::create_dir_all(&worktrees_root)
        .map_err(|e| format!("Could not create thread-worktrees folder: {e}"))?;
    // Node names the folder with a whole UUID (`allocate`), which is how its reclaim knows the folder is Sotto's own.
    let wt_path = worktrees_root.join(Uuid::new_v4().to_string());
    let wt_str = wt_path.to_string_lossy().into_owned();

    if let Some(existing_branch) = checkout_branch.map(str::trim).filter(|b| !b.is_empty()) {
        run_git_sync(&repo_root, &["check-ref-format", "--branch", existing_branch])
            .map_err(|_| "Invalid branch name.".to_string())?;
        let commit_ref = format!("refs/heads/{existing_branch}^{{commit}}");
        let base_commit = run_git_sync(&repo_root, &["rev-parse", "--verify", &commit_ref])
            .map(|s| s.trim().to_string())
            .map_err(|_| format!("The branch {existing_branch} is gone. Check the pull request out again from the branch picker."))?;
        run_git_sync(&repo_root, &["worktree", "add", "--", &wt_str, existing_branch])
            .map_err(|e| format!("Could not create separate Git worktree: {e}"))?;
        let mut extra = Map::new();
        extra.insert("checkoutBranch".into(), Value::Bool(true));
        if !base_commit.is_empty() {
            extra.insert("baseCommit".into(), Value::String(base_commit));
        }
        return Ok(AgentThreadWorktree {
            extra,
            mode: "independent".into(),
            status: "ready".into(),
            path: Some(wt_str),
            repository_root: Some(repo_root),
            branch: Some(existing_branch.to_string()),
            base_branch: None,
            start_from_origin: None,
            existing_worktree_path: None,
            reused: Some(false),
            temporary_branch: Some(false),
            error: None,
            git: None,
        });
    }

    let token = &Uuid::new_v4().simple().to_string()[..8];
    let branch = format!("sotto/{token}");

    let mut args = vec!["worktree", "add", "-b", &branch, &wt_str];
    if let Some(base) = base_branch.map(str::trim).filter(|b| !b.is_empty()) {
        if !crate::ops::is_valid_git_base_ref(base) {
            return Err("Invalid base branch name.".to_string());
        }
        args.push(base);
    }
    run_git_sync(&repo_root, &args)
        .map_err(|e| format!("Could not create separate Git worktree: {e}"))?;

    Ok(AgentThreadWorktree {
        extra: Map::new(),
        mode: "independent".into(),
        status: "ready".into(),
        path: Some(wt_str),
        repository_root: Some(repo_root),
        branch: Some(branch),
        base_branch: base_branch.map(ToString::to_string),
        start_from_origin: None,
        existing_worktree_path: None,
        reused: Some(false),
        temporary_branch: Some(true),
        error: None,
        git: None,
    })
}

/// Allocates a new independent worktree from a branch move's incoming ref (`allocateFromMove` +
/// `addMovedWorktree` in `src/main/agents/threadWorktrees.ts:877-920`).
fn allocate_moved_worktree(
    data_dir: &Path,
    project_path: &str,
    incoming_ref: &str,
) -> Result<AgentThreadWorktree, String> {
    // A moved name that `branchNameSchema` would refuse (a leading `-` reads as a `git worktree add`
    // option) is refused here too, whichever way its incoming ref was planted.
    let Some(moved_name) = crate::bring_back::incoming_ref_branch(Some(incoming_ref))
        .filter(|name| crate::branch_moves::is_valid_branch_name(name))
    else {
        return Err(MOVED_WORKTREE_NOT_MOVED.into());
    };
    let cwd = crate::worktree_reclaim::existing_folder(project_path)?;
    let repo_root = run_git_sync(&cwd, &["rev-parse", "--show-toplevel"])
        .map(|s| s.trim().to_string())
        .map_err(|_| "Separate worktrees require a Git repository.".to_string())?;
    let repo_root_path = crate::worktree_reclaim::realpath(Path::new(&repo_root))
        .map_err(|_| "Separate worktrees require a Git repository.".to_string())?;
    let repo_root_str = repo_root_path.to_string_lossy().into_owned();
    run_git_sync(&repo_root_str, &["check-ref-format", incoming_ref])
        .map_err(|_| MOVED_WORKTREE_NOT_MOVED.to_string())?;
    let commit_spec = format!("{incoming_ref}^{{commit}}");
    let base_commit = run_git_sync(&repo_root_str, &["rev-parse", "--verify", &commit_spec])
        .map(|s| s.trim().to_string())
        .map_err(|_| MOVED_WORKTREE_GONE.to_string())?;
    let project_rel = crate::worktree_reclaim::relative_inside(&repo_root_path, Path::new(&cwd))
        .ok_or_else(|| MOVED_WORKTREE_NO_SUBDIRECTORY.to_string())?;
    if !project_rel.is_empty() {
        let tree_spec = format!("{base_commit}:{project_rel}");
        let kind = run_git_sync(&repo_root_str, &["cat-file", "-t", &tree_spec])
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if kind != "tree" {
            return Err(MOVED_WORKTREE_NO_SUBDIRECTORY.into());
        }
    }
    let real_data = crate::worktree_reclaim::realpath(data_dir)
        .map_err(|_| "Could not create thread-worktrees folder.".to_string())?;
    let worktrees_root = real_data.join(crate::worktree_reclaim::THREAD_WORKTREE_FOLDER);
    std::fs::create_dir_all(&worktrees_root)
        .map_err(|_| "Could not create thread-worktrees folder.".to_string())?;
    let token = Uuid::new_v4().to_string();
    let wt_path = worktrees_root.join(&token);
    let wt_str = wt_path.to_string_lossy().into_owned();

    // Serialize moved-branch picks per repository (`addMovedWorktree` in `threadWorktrees.ts:910`)
    // so concurrent moved starts in the same repository take distinct `<name>-<n>` branches.
    static MOVED_BRANCH_LOCKS: std::sync::LazyLock<
        std::sync::Mutex<HashMap<String, Arc<std::sync::Mutex<()>>>>,
    > = std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));
    let repo_key = if cfg!(windows) {
        repo_root_str.to_lowercase()
    } else {
        repo_root_str.clone()
    };
    let repo_lock = {
        let mut map = MOVED_BRANCH_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(
            map.entry(repo_key)
                .or_insert_with(|| Arc::new(std::sync::Mutex::new(()))),
        )
    };
    let _repo_guard = repo_lock.lock().unwrap_or_else(|e| e.into_inner());

    let pick_free_branch = |repo: &str, name: &str, tok: &str| -> String {
        for n in 1..=99usize {
            let candidate = if n == 1 {
                name.to_string()
            } else {
                format!("{name}-{n}")
            };
            let ref_check = format!("refs/heads/{candidate}");
            if run_git_sync(repo, &["rev-parse", "--verify", "--quiet", &ref_check]).is_err() {
                return candidate;
            }
        }
        format!("sotto/{}", &tok[..8])
    };

    let mut chosen_branch = String::new();
    for attempt in 1..=3usize {
        let candidate = pick_free_branch(&repo_root_str, moved_name, &token);
        match run_git_sync(
            &repo_root_str,
            &["worktree", "add", "-b", &candidate, "--", &wt_str, &base_commit],
        ) {
            Ok(_) => {
                chosen_branch = candidate;
                break;
            }
            Err(err) => {
                let ref_check = format!("refs/heads/{candidate}");
                let taken = err.contains("already exists")
                    && run_git_sync(&repo_root_str, &["rev-parse", "--verify", "--quiet", &ref_check]).is_ok();
                if !taken || attempt >= 3 {
                    return Err("Could not create separate Git worktree.".into());
                }
            }
        }
    }

    let mut extra = Map::new();
    extra.insert("incomingRef".into(), Value::String(incoming_ref.to_string()));
    extra.insert("baseCommit".into(), Value::String(base_commit));
    extra.insert("projectRelativePath".into(), Value::String(project_rel));
    Ok(AgentThreadWorktree {
        extra,
        mode: "independent".into(),
        status: "ready".into(),
        path: Some(wt_str),
        repository_root: Some(repo_root_str),
        branch: Some(chosen_branch),
        base_branch: None,
        start_from_origin: None,
        existing_worktree_path: None,
        reused: Some(false),
        temporary_branch: Some(false),
        error: None,
        git: None,
    })
}

fn run_git_sync(folder: &str, args: &[&str]) -> Result<String, String> {
    let opts = crate::cli_lookup::CliLookupOptions::from_process_env();
    let mut cmd = match crate::cli_lookup::resolve_tool_cli("git", &opts) {
        Some(res) => {
            let mut c = Command::new(&res.executable);
            res.apply_std(&mut c);
            c
        }
        None => Command::new("git"),
    };
    cmd.args(args)
        .current_dir(folder)
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn probe_git_worktree(folder: &str) -> Value {
    let branch = run_git_sync(folder, &["--no-optional-locks", "rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .map(|s| s.trim().to_string());
    match branch {
        Some(b) if !b.is_empty() => {
            let dirty = run_git_sync(folder, &["--no-optional-locks", "status", "--porcelain"])
                .map(|s| !s.is_empty())
                .unwrap_or(false);
            json!({
                "isRepository": true,
                "branch": b,
                "dirty": dirty,
            })
        }
        _ => json!({ "isRepository": false }),
    }
}

/// Content refused for what it is, in the words the client is shown, or not kept for the host's own failure, in Node's
/// words for that (`unavailable` in `src/host/socketServer.ts`): nothing was attached, and the client can try again.
fn attachment_refusal(err: AttachmentError) -> CoordinatorError {
    match err {
        AttachmentError::Refused(words) => CoordinatorError::invalid(words),
        AttachmentError::Failed => CoordinatorError::unavailable(HostErrorCode::Unavailable.default_message()),
    }
}

fn encode_stored_attachments(attachments: &[StagedAttachmentEntry]) -> Option<Value> {
    if attachments.is_empty() {
        None
    } else {
        Some(Value::Array(
            attachments
                .iter()
                .map(|a| serde_json::to_value(&a.handle).unwrap_or(Value::Null))
                .collect(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{
        AnswerRequestInput, BoxFuture, MockProviderAdapter, ProviderAdapter, SendMessageAck,
        SendMessageRequest,
    };
    use std::sync::Mutex;
    use tempfile::tempdir;

    /// A file staged here and sent with a message is what that message names and nothing else: the send is recorded in
    /// Node's preview store, the message carries Node's markers, its part and its picture read back, and another
    /// attachment ID, another message, a thread the host does not hold, or a picture asked for as a file name nothing.
    #[tokio::test]
    async fn a_sent_file_is_found_by_the_message_that_carried_it() {
        let dir = tempdir().unwrap();
        let mock = Arc::new(MockProviderAdapter::new("codex"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), mock.clone());
        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, providers).unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| {
            let coord = coord.clone();
            let client = client.clone();
            async move { coord.run_command(client, command.as_object().unwrap().clone()).await.unwrap() }
        };
        let shell = run(json!({ "type": "create-project", "provider": "codex", "title": "Files", "path": dir.path().to_string_lossy(), "useExisting": true })).await;
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let thread_id = "00000000-0000-4000-8000-00000000000b";
        run(json!({ "type": "create-thread", "threadId": thread_id, "projectId": project_id, "title": "Files", "titleSource": "user",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "shared", "managed": false })).await;

        let notes = b"the notes the phone opens".to_vec();
        let file = coord.stage_received(Received::File { name: "notes.txt".into(), mime_type: "text/plain".into(), bytes: notes.clone() }).await.unwrap();
        let image = coord.stage_image("dot.png".into(), "image/png".into(),
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==".into(), None).await.unwrap();
        run(json!({ "type": "manual-send", "threadId": thread_id, "text": "Here are the notes",
            "attachments": [serde_json::to_value(&file).unwrap(), serde_json::to_value(&image).unwrap()] })).await;
        let detail = coord.detail(thread_id.into()).await.unwrap().unwrap();
        let message = detail.messages.iter().find(|message| message.role == "user").unwrap();
        let sent = message.id.clone();
        assert_eq!(message.attachments, Some(json!([
            { "id": file.id, "name": "notes.txt", "mimeType": "text/plain", "sizeBytes": notes.len() },
            { "id": image.id, "name": "dot.png", "mimeType": "image/png", "sizeBytes": image.size_bytes, "preview": { "available": true } },
        ])));
        // Markers go only on what a client is sent: the thread store keeps the message as it was sent.
        let stored = crate::stores::ThreadStore::open(&dir.path().join("threads.sqlite")).unwrap().read_messages(thread_id).unwrap();
        let kept = stored.iter().find(|message| message.id == sent).unwrap();
        assert!(!serde_json::to_string(&kept.attachments).unwrap().contains("preview"), "no marker reaches threads.sqlite");
        assert_eq!(kept.attachments.as_ref().and_then(Value::as_array).map(Vec::len), Some(2));
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("attachment-previews.json")).unwrap()).unwrap();
        assert_eq!((saved["entries"][0]["threadId"].as_str(), saved["entries"][0]["messageId"].as_str()), (Some(thread_id), Some(sent.as_str())));

        let (found, path) = coord.sent_attachment(thread_id.into(), sent.clone(), file.id.clone(), Wanted::File).await.unwrap().unwrap();
        assert_eq!((found.name.as_str(), found.digest.as_str()), ("notes.txt", file.digest.as_str()));
        let crate::attachment_files::SentRead::Answer(answer) = crate::attachment_files::read_part(path.as_deref(), &found, 0).unwrap() else {
            panic!("the sent file's part reads");
        };
        use base64::Engine;
        assert_eq!(base64::engine::general_purpose::STANDARD.decode(answer["data"].as_str().unwrap()).unwrap(), notes);
        let (picture, path) = coord.sent_attachment(thread_id.into(), sent.clone(), image.id.clone(), Wanted::Picture).await.unwrap().unwrap();
        let read = crate::attachment_previews::read_preview(path.as_deref(), &picture).unwrap();
        assert!(matches!(read, crate::attachment_files::SentRead::Answer(answer) if answer["dataUrl"].as_str().unwrap().starts_with("data:image/png;base64,")));
        assert!(coord.sent_attachment(thread_id.into(), sent.clone(), image.id.clone(), Wanted::File).await.unwrap().is_none(), "an image is preview's");
        assert!(coord.sent_attachment(thread_id.into(), sent.clone(), "another".into(), Wanted::File).await.unwrap().is_none());
        assert!(coord.sent_attachment(thread_id.into(), "another".into(), file.id.clone(), Wanted::File).await.unwrap().is_none());
        assert!(coord.sent_attachment("00000000-0000-4000-8000-00000000000c".into(), sent, file.id, Wanted::File).await.unwrap().is_none());
    }

    const CHECKED_THREAD: &str = "00000000-0000-4000-8000-00000000000a";

    fn checked_question(text: &str) -> Value {
        json!({ "id": "req-1", "kind": "question", "text": text, "options": [{ "id": "blue", "label": "Blue" }] })
    }

    fn answer_target_for(question: &Value) -> AnswerTarget {
        let questions_digest = request_questions_digest(question).unwrap();
        AnswerTarget { thread_id: CHECKED_THREAD.into(), provider_id: "codex".into(), request_id: "req-1".into(), questions_digest }
    }

    /// A Codex thread on a mock provider, sent a prompt, whose provider then asks `question`, once the host has published it.
    async fn thread_asking(dir: &Path, question: &Value) -> (CoordinatorHandle, Arc<MockProviderAdapter>, ClientContext) {
        let mock = Arc::new(MockProviderAdapter::new("codex"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), mock.clone());
        let coord = CoordinatorHandle::spawn(dir.to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, providers).unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let shell = run(json!({ "type": "create-project", "provider": "codex", "title": "P", "path": dir.to_string_lossy(), "useExisting": true })).await.unwrap();
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        run(json!({ "type": "create-thread", "threadId": CHECKED_THREAD, "projectId": project_id, "title": "T", "titleSource": "user",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "shared", "managed": false })).await.unwrap();
        run(json!({ "type": "manual-send", "threadId": CHECKED_THREAD, "text": "Go" })).await.unwrap();
        let mut published = coord.subscribe();
        mock.emit_request(CHECKED_THREAD, question.clone());
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Ok(CoordinatorBroadcast::Shell(shell)) = published.recv().await {
                    let asks = shell["host"]["threads"].as_array().into_iter().flatten().any(|thread| {
                        thread["id"] == CHECKED_THREAD && thread["requests"].as_array().is_some_and(|requests| requests.contains(question))
                    });
                    if asks {
                        return;
                    }
                }
            }
        }).await.expect("the question was never published");
        (coord, mock, client)
    }

    /// A held answer's question is checked as Node's `checkRequestAnswer` checks it, and an answer the provider took is
    /// kept under its decision ID in `agents.json`, as Node keeps `answeredRequests`, so a restart still knows it.
    #[tokio::test]
    async fn checks_a_held_answer_and_keeps_the_answers_given() {
        let dir = tempdir().unwrap();
        let question = checked_question("Which colour?");
        let (coord, _mock, client) = thread_asking(dir.path(), &question).await;
        let start = || {
            let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
            providers.insert("codex".into(), Arc::new(MockProviderAdapter::new("codex")));
            CoordinatorHandle::spawn(dir.path().to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, providers).unwrap()
        };
        let thread_id = CHECKED_THREAD;
        let target = answer_target_for(&question);
        let digest = target.questions_digest.clone();

        coord.check_request_answer(client.clone(), target.clone()).await.expect("still waiting as it was asked");
        let refused = |result: Result<(), CoordinatorError>| result.unwrap_err();
        let not_allowed = refused(coord.check_request_answer(ClientContext { may_answer: false, ..client.clone() }, target.clone()).await);
        assert_eq!(not_allowed.code, HostErrorCode::Forbidden);
        assert_eq!(not_allowed.message, format!("{REMOTE_PERMISSION_DENIED} Your saved answer is kept."));
        for (wrong, what) in [
            (AnswerTarget { questions_digest: "f".repeat(64), ..target.clone() }, "a changed questions digest"),
            (AnswerTarget { request_id: "req-9".into(), ..target.clone() }, "an unknown request"),
            (AnswerTarget { provider_id: "claude".into(), ..target.clone() }, "another provider"),
            (AnswerTarget { thread_id: "00000000-0000-4000-8000-00000000000b".into(), ..target.clone() }, "an unknown thread"),
        ] {
            let stale = refused(coord.check_request_answer(client.clone(), wrong).await);
            assert_eq!(stale.code, HostErrorCode::StaleRequest, "{what}");
            assert_eq!(stale.message, "The original question changed or is no longer pending. Your saved answer is kept.");
        }

        let decision = answer_decision_id("c1", "command-1");
        let watched = vec![("command-1".to_string(), target.clone())];
        assert!(coord.accepted_answers("c1".into(), watched.clone()).await.unwrap().is_empty(), "not given yet");
        let answer = json!({ "type": "answer", "threadId": thread_id, "requestId": "req-1", "answer": "Blue" });
        coord.enqueue_command_deciding(client.clone(), answer.as_object().unwrap().clone(), Some(decision.clone())).unwrap().await.unwrap().unwrap();
        assert_eq!(coord.accepted_answers("c1".into(), watched.clone()).await.unwrap(), ["command-1"]);
        assert!(coord.accepted_answers("c2".into(), watched.clone()).await.unwrap().is_empty(), "another client's command is not this one");
        let given = refused(coord.check_request_answer(client.clone(), target.clone()).await);
        assert_eq!(given.code, HostErrorCode::StaleRequest, "an answered question is no longer waiting");
        coord.shutdown().await;

        let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("agents.json")).unwrap()).unwrap();
        assert_eq!(saved[ANSWERED_REQUESTS_KEY], json!([{ "threadId": thread_id, "provider": "codex", "requestId": "req-1", "questionsDigest": digest, "decisionId": decision }]));
        assert!(!serde_json::to_string(&saved).unwrap().contains("Blue"), "no answer text in agents.json");
        let coord = start();
        assert_eq!(coord.accepted_answers("c1".into(), watched).await.unwrap(), ["command-1"], "a restart still knows the answer was given");
        coord.shutdown().await;
    }

    /// An answer check reads the thread from its provider again, as Node's `readRequestDraft` does, and holds no lane while
    /// it reads: what the provider read stands for the thread's questions, a failed read says only the host's words, and
    /// an answer that started during the read is refused as Node's `answer-changed`.
    #[tokio::test]
    async fn an_answer_check_reads_the_thread_from_its_provider_and_holds_no_lane() {
        let dir = tempdir().unwrap();
        let question = checked_question("Which colour?");
        let (coord, mock, client) = thread_asking(dir.path(), &question).await;
        let coord = Arc::new(coord);
        let check = |target: AnswerTarget| {
            let (coord, client) = (Arc::clone(&coord), client.clone());
            tokio::spawn(async move { coord.check_request_answer(client, target).await })
        };
        let requests = |shell: Value| shell["host"]["threads"][0]["requests"].clone();

        // The read holds no lane: the thread takes another command while its provider reads it.
        let read = mock.hold_next_thread_read();
        let checking = check(answer_target_for(&question));
        read.started.await.unwrap();
        let rename = json!({ "type": "rename-thread", "threadId": CHECKED_THREAD, "title": "Renamed" });
        let renamed = coord.run_command(client.clone(), rename.as_object().unwrap().clone()).await.unwrap();
        assert_eq!(renamed["host"]["threads"][0]["title"], "Renamed", "the thread was not held while its provider read it");
        assert!(!checking.is_finished(), "the check waits for the provider's read");
        read.finish.send(Ok(Some(vec![question.clone()]))).unwrap();
        checking.await.unwrap().expect("the provider still asks it");

        // What the provider read is what the thread asks now.
        let changed = checked_question("Which shade?");
        let read = mock.hold_next_thread_read();
        let checking = check(answer_target_for(&question));
        read.started.await.unwrap();
        read.finish.send(Ok(Some(vec![changed.clone()]))).unwrap();
        let stale = checking.await.unwrap().unwrap_err();
        assert_eq!((stale.code, stale.message.as_str()), (HostErrorCode::StaleRequest, "The original question changed or is no longer pending. Your saved answer is kept."));
        assert_eq!(requests(coord.shell(true).await.unwrap()), json!([changed]), "the provider's read was accepted");

        // A read that failed is the host's failure to check, never the adapter's words.
        let read = mock.hold_next_thread_read();
        let checking = check(answer_target_for(&changed));
        read.started.await.unwrap();
        read.finish.send(Err("codex said something private".into())).unwrap();
        let failed = checking.await.unwrap().unwrap_err();
        assert_eq!((failed.code, failed.message.as_str()), (HostErrorCode::Unavailable, HostErrorCode::Unavailable.default_message()));

        // Another answer that starts while the provider reads is Node's `answer-changed`.
        let read = mock.hold_next_thread_read();
        let checking = check(answer_target_for(&changed));
        read.started.await.unwrap();
        let answer = json!({ "type": "answer", "threadId": CHECKED_THREAD, "requestId": "req-1", "answer": "Blue" });
        coord.run_command(client.clone(), answer.as_object().unwrap().clone()).await.unwrap();
        read.finish.send(Ok(None)).unwrap();
        let moved = checking.await.unwrap().unwrap_err();
        assert_eq!((moved.code, moved.message.as_str()), (HostErrorCode::StaleRequest, "Another answer started during this check. Check again. Your saved answer is kept."));
        Arc::try_unwrap(coord).ok().unwrap().shutdown().await;
    }

    #[tokio::test]
    async fn runs_full_project_thread_send_question_answer_and_interrupt_flow() {
        let dir = tempdir().unwrap();
        let mock = Arc::new(MockProviderAdapter::new("codex"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), mock.clone());

        let coord = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000001".into(),
            false,
            providers,
        )
        .unwrap();

        let client = ClientContext {
            client_id: "c1".into(),
            user: "Test Desktop".into(),
            may_answer: true,
        };

        // Create project
        let shell = coord
            .run_command(
                client.clone(),
                json!({
                    "type": "create-project",
                    "provider": "codex",
                    "title": "Referee project",
                    "path": dir.path().to_string_lossy(),
                    "useExisting": true
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap();
        assert!(shell["host"]["version"].is_string());
        assert!(shell["notice"].is_string());
        let project_id = shell["host"]["projects"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();

        // Create thread
        let thread_id = "00000000-0000-4000-8000-00000000000a";
        let _ = coord
            .run_command(
                client.clone(),
                json!({
                    "type": "create-thread",
                    "threadId": thread_id,
                    "projectId": project_id,
                    "title": "Referee thread",
                    "titleSource": "user",
                    "modelId": "native:codex:model:fixture-model",
                    "workingCopy": "shared",
                    "managed": false
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap();

        // Send message
        let shell = coord
            .run_command(
                client.clone(),
                json!({
                    "type": "manual-send",
                    "threadId": thread_id,
                    "text": "Referee prompt one"
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap();
        assert_eq!(shell["host"]["threads"][0]["status"], "running");
        assert_eq!(shell["host"]["threads"][0]["worktree"]["status"], "ready");

        // Emit a question and answer it
        mock.emit_request(
            thread_id,
            json!({ "id": "req-1", "kind": "question", "text": "Which colour?" }),
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
        let answered = coord
            .run_command(
                client.clone(),
                json!({
                    "type": "answer",
                    "threadId": thread_id,
                    "requestId": "req-1",
                    "answer": "Blue"
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap();
        assert_eq!(answered["notice"], "Answered Referee thread.");

        // Complete the turn
        mock.complete_turn(thread_id, "Referee reply one");
        tokio::time::sleep(Duration::from_millis(80)).await;

        let detail = coord.detail(thread_id.into()).await.unwrap().unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.messages[0].text, "Referee prompt one");
        assert_eq!(detail.messages[1].text, "Referee reply one");

        let (events, _, _) = coord.events(Some(thread_id.into()), 0, 50).await.unwrap();
        assert_eq!(events.len(), 3); // message-added, answer-given, message-added

        coord.shutdown().await;

        // Verify TS-compatible `workspace.json` and `threads.json` on disk.
        let ws_raw: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.path().join("workspace.json")).unwrap(),
        )
        .unwrap();
        assert!(ws_raw["snapshot"]["threads"].is_array());
        assert!(ws_raw["projectAliases"].is_array());
        assert!(ws_raw["creations"].is_array());
        assert!(ws_raw["clearedThreadIds"].is_array());

        let tb_raw: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.path().join("threads.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(tb_raw["bindings"][0]["provider"], "codex");
        assert!(tb_raw["bindings"][0]["createdAt"].is_string());
    }

    /// The coordinator's stores as Node writes them, which `tests/integration/rustHostWorkspaceStoreRollback.test.ts`
    /// reads with Node's own parsers before and after this host's load and save (ADR-0214).
    const NODE_HOST_STORES: [(&str, &str); 3] = [
        ("workspace.json", include_str!("../../../tests/fixtures/nodeHostStores/workspace.json")),
        ("threads.json", include_str!("../../../tests/fixtures/nodeHostStores/threads.json")),
        ("agents.json", include_str!("../../../tests/fixtures/nodeHostStores/agents.json")),
    ];

    fn mock_providers() -> BTreeMap<String, Arc<dyn ProviderAdapter>> {
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        for id in ["codex", "claude"] {
            providers.insert(id.into(), Arc::new(MockProviderAdapter::new(id)));
        }
        providers
    }

    /// Node -> Rust -> Node for `workspace.json`, `threads.json` and `agents.json`: a Rust host's start and stop keeps
    /// every field of every record Node wrote, so a rollback to Node finds them whole. With `SOTTO_SHARED_STORES_DIR`
    /// set, the stores in that folder are the ones Node wrote.
    #[tokio::test]
    async fn node_host_stores_survive_a_rust_load_and_save() {
        let own = tempdir().unwrap();
        let shared = crate::store_trip::shared_dir();
        let dir = shared.clone().unwrap_or_else(|| own.path().to_path_buf());
        let mut before = Vec::new();
        for (file, node) in NODE_HOST_STORES {
            if shared.is_none() {
                std::fs::write(dir.join(file), node).unwrap();
            }
            let mut node: Value = serde_json::from_str(&std::fs::read_to_string(dir.join(file)).unwrap()).unwrap();
            // What the running host is, which each host program writes afresh at every save, Node as much as this one.
            if let Some(snapshot) = node.get_mut("snapshot").and_then(Value::as_object_mut) {
                for live in ["connected", "name", "version", "capabilities", "models"] {
                    snapshot.remove(live);
                }
            }
            before.push((file, node));
        }
        let coord = CoordinatorHandle::spawn(dir.clone(), "00000000-0000-4000-8000-000000000001".into(), false, mock_providers()).unwrap();
        coord.shutdown().await;
        for (file, before) in before {
            let after: Value = serde_json::from_str(&std::fs::read_to_string(dir.join(file)).unwrap()).unwrap();
            let lost = crate::store_trip::missing(&after, &before, "");
            assert!(lost.is_empty(), "{file} lost something Node wrote:\n{}", lost.join("\n"));
        }
    }

    /// A project, a thread and a send made on a Rust host, written where `rustHostWorkspaceStoreRollback.test.ts` reads
    /// them with Node's parsers: a thread Rust made must read in Node after a rollback (ADR-0214).
    #[tokio::test]
    async fn a_thread_made_here_is_written_the_way_node_reads_it() {
        let own = tempdir().unwrap();
        let dir = crate::store_trip::shared_dir().unwrap_or_else(|| own.path().to_path_buf());
        let project_dir = dir.join("project");
        std::fs::create_dir_all(&project_dir).unwrap();
        let coord = CoordinatorHandle::spawn(dir.clone(), "00000000-0000-4000-8000-000000000001".into(), false, mock_providers()).unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let shell = run(json!({ "type": "create-project", "provider": "codex", "title": "Made on Rust", "path": project_dir.to_string_lossy(), "useExisting": true })).await.unwrap();
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        run(json!({ "type": "create-thread", "threadId": "00000000-0000-4000-8000-00000000000a", "projectId": project_id, "title": "Made on Rust",
            "titleSource": "user", "modelId": "native:codex:model:fixture-model", "workingCopy": "shared", "managed": false })).await.unwrap();
        run(json!({ "type": "manual-send", "threadId": "00000000-0000-4000-8000-00000000000a", "text": "Hello" })).await.unwrap();
        // A draft saved here, which Node's `savedSchema` reads back after a rollback.
        let saved = run(json!({ "type": "save-thread-draft", "threadId": "00000000-0000-4000-8000-00000000000a",
            "draftId": "00000000-0000-4000-8000-0000000000d1", "text": "Drafted on Rust" })).await.unwrap();
        assert_eq!(saved["error"], Value::Null);
        coord.shutdown().await;
        let workspace: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("workspace.json")).unwrap()).unwrap();
        assert_eq!(workspace["snapshot"]["threads"][0]["title"], "Made on Rust");
    }

    /// A project and a thread made on a Rust host, for the commands that organize them.
    struct OfflineClientUpdatesBackend;

    impl crate::provider_clients::ClientUpdatesBackend for OfflineClientUpdatesBackend {
        fn fetch_text(&self, _url: &str, _accept: &str, _max_bytes: usize) -> crate::provider::BoxFuture<'_, Option<String>> {
            Box::pin(async { None })
        }
        fn run_process(
            &self,
            _req: crate::provider_clients::ProcessRunRequest,
        ) -> crate::provider::BoxFuture<'_, crate::provider_clients::ProcessRunResult> {
            Box::pin(async {
                crate::provider_clients::ProcessRunResult {
                    ok: false,
                    detail: Some("offline test backend".into()),
                    printed: None,
                    stdout: None,
                    timed_out: false,
                }
            })
        }
        fn locate_client(&self, _provider: &str) -> crate::provider::BoxFuture<'_, Option<PathBuf>> {
            Box::pin(async { None })
        }
        fn locate_node(&self) -> crate::provider::BoxFuture<'_, Option<PathBuf>> {
            Box::pin(async { None })
        }
        fn locate_npm_cli(&self) -> crate::provider::BoxFuture<'_, Option<PathBuf>> {
            Box::pin(async { None })
        }
        fn locate_mise_binary(&self) -> crate::provider::BoxFuture<'_, Option<PathBuf>> {
            Box::pin(async { None })
        }
        fn mise_supports_release_age(&self, _mise: &Path) -> crate::provider::BoxFuture<'_, bool> {
            Box::pin(async { false })
        }
    }

    async fn organized_workspace(dir: &Path) -> (CoordinatorHandle, ClientContext, String, String) {
        let project_dir = dir.join("project");
        std::fs::create_dir_all(&project_dir).unwrap();
        let clients = Arc::new(crate::provider_clients::ProviderClients::with_backend(
            Arc::new(OfflineClientUpdatesBackend),
            HashMap::new(),
            None,
            false,
            dir.join("managed"),
        ));
        let coord = CoordinatorHandle::spawn_with_provider_clients(
            dir.to_path_buf(),
            "00000000-0000-4000-8000-000000000001".into(),
            false,
            mock_providers(),
            clients,
        )
        .unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let shell = coord.run_command(client.clone(), json!({ "type": "create-project", "provider": "codex", "title": "Organized",
            "path": project_dir.to_string_lossy(), "useExisting": true }).as_object().unwrap().clone()).await.unwrap();
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let thread_id = "00000000-0000-4000-8000-00000000000b".to_string();
        coord.run_command(client.clone(), json!({ "type": "create-thread", "threadId": thread_id, "projectId": project_id, "title": "Organized",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "shared" }).as_object().unwrap().clone()).await.unwrap();
        (coord, client, project_id, thread_id)
    }

    /// Settle and Restore move only the workspace's mark, as Node's `setWorkspaceSettled`: a project or thread settled
    /// again keeps the time it was first settled, a thread's provider `settledAt` is left alone, and one that is not
    /// there is turned down in the answer's state.
    #[tokio::test]
    async fn settles_and_restores_projects_and_threads_as_node_does() {
        let dir = tempdir().unwrap();
        let (coord, client, project_id, thread_id) = organized_workspace(dir.path()).await;
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());

        let shell = run(json!({ "type": "settle-project", "projectId": project_id })).await.unwrap();
        let settled_at = shell["host"]["projects"][0]["workspaceSettledAt"].as_str().unwrap().to_string();
        assert_eq!(shell["notice"], "Moved to Settled.");
        assert_eq!(shell["error"], Value::Null);
        tokio::time::sleep(Duration::from_millis(5)).await;
        let shell = run(json!({ "type": "settle-project", "projectId": project_id })).await.unwrap();
        assert_eq!(shell["host"]["projects"][0]["workspaceSettledAt"], settled_at.as_str());
        let shell = run(json!({ "type": "restore-project", "projectId": project_id })).await.unwrap();
        assert!(shell["host"]["projects"][0].get("workspaceSettledAt").is_none());
        assert_eq!(shell["notice"], "Restored.");

        let shell = run(json!({ "type": "settle-thread", "threadId": thread_id })).await.unwrap();
        let thread = &shell["host"]["threads"][0];
        assert!(thread["workspaceSettledAt"].is_string());
        assert!(thread.get("settledAt").is_none(), "settling in the workspace leaves the provider's settledAt alone");

        let shell = run(json!({ "type": "settle-project", "projectId": "00000000-0000-4000-8000-0000000000ff" })).await.unwrap();
        assert_eq!(shell["error"], "That project is unavailable.");
        assert_eq!(shell["notice"], "That project is unavailable.", "a failure is the notice too, as on Node");
        for empty in [json!({ "type": "settle-project", "projectId": "" }), json!({ "type": "snooze-thread", "threadId": "", "until": null })] {
            assert_eq!(run(empty).await.unwrap_err().code, HostErrorCode::InvalidRequest, "an empty ID is refused as Node's schema refuses it");
        }
        let shell = run(json!({ "type": "restore-thread", "threadId": "00000000-0000-4000-8000-0000000000ff" })).await.unwrap();
        assert_eq!(shell["error"], "That thread is unavailable.");
        // The next command that goes through clears it, as Node's command path does.
        let shell = run(json!({ "type": "restore-thread", "threadId": thread_id })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        assert!(shell["host"]["threads"][0].get("workspaceSettledAt").is_none());

        coord.shutdown().await;
        let workspace: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("workspace.json")).unwrap()).unwrap();
        assert!(workspace["snapshot"]["projects"][0].get("workspaceSettledAt").is_none());
    }

    const OWN_BRANCH: &str = "sotto/own-folder";

    fn fixture_git(cwd: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(["-c", "user.name=Sotto Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "init.defaultBranch=main"])
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// The organized workspace with its project a Git repository and its thread on a worktree of its own in the data
    /// folder's reserved place, as Node's host records one, and the coordinator started again on it.
    async fn workspace_with_own_worktree(dir: &Path) -> (CoordinatorHandle, ClientContext, String, PathBuf) {
        let (coord, client, _project_id, thread_id) = organized_workspace(dir).await;
        coord.shutdown().await;
        let base = std::fs::canonicalize(dir).map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap();
        let project = base.join("project");
        fixture_git(&project, &["init", "-q"]);
        std::fs::write(project.join("README.md"), "hello\n").unwrap();
        std::fs::write(project.join(".gitignore"), "build/\n").unwrap();
        fixture_git(&project, &["add", "."]);
        fixture_git(&project, &["commit", "-q", "-m", "First"]);
        let folder = base.join("thread-worktrees").join("5d2c9a7e-1b3f-4e6a-8c0d-2f4b6a8e0c13");
        std::fs::create_dir_all(folder.parent().unwrap()).unwrap();
        fixture_git(&project, &["worktree", "add", "-q", "-b", OWN_BRANCH, &folder.to_string_lossy()]);
        let path = dir.join("workspace.json");
        let mut workspace: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let thread = workspace["snapshot"]["threads"].as_array_mut().unwrap().iter_mut().find(|t| t["id"] == thread_id.as_str()).unwrap();
        thread["worktree"] = json!({ "mode": "independent", "status": "ready", "path": folder.to_string_lossy(), "repositoryRoot": project.to_string_lossy(),
            "branch": OWN_BRANCH, "temporaryBranch": true, "reused": false });
        std::fs::write(&path, serde_json::to_string(&workspace).unwrap()).unwrap();
        let coord = CoordinatorHandle::spawn(dir.to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, mock_providers()).unwrap();
        (coord, client, thread_id, folder)
    }

    /// A worktree this host makes for a thread is named as Node names one, with a whole UUID, so its own removal knows the
    /// folder for Sotto's (ADR-0041) and takes it.
    #[test]
    fn makes_a_worktree_its_own_removal_takes() {
        let dir = tempdir().unwrap();
        let base = PathBuf::from(std::fs::canonicalize(dir.path()).unwrap().to_string_lossy().trim_start_matches(r"\\?\"));
        let (data, project) = (base.join("data"), base.join("project"));
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        fixture_git(&project, &["init", "-q"]);
        std::fs::write(project.join("README.md"), "hello\n").unwrap();
        fixture_git(&project, &["add", "."]);
        fixture_git(&project, &["commit", "-q", "-m", "First"]);
        let worktree = allocate_independent_worktree(&data, &project.to_string_lossy(), None).unwrap();
        let folder = PathBuf::from(worktree.path.clone().unwrap());
        assert!(Uuid::parse_str(&folder.file_name().unwrap().to_string_lossy()).is_ok(), "{}", folder.display());
        let reclaimed = crate::worktree_reclaim::reclaim(&data, &worktree, &Default::default()).unwrap();
        assert!(reclaimed.reclaimed());
        assert!(!folder.exists());
        assert!(Command::new("git").args(["rev-parse", "--verify", "--quiet", &format!("refs/heads/{}", worktree.branch.unwrap())]).current_dir(&project).status().unwrap().success());
    }

    fn branch_kept(project: &Path) -> bool {
        Command::new("git").args(["rev-parse", "--verify", "--quiet", &format!("refs/heads/{OWN_BRANCH}")]).current_dir(project).status().unwrap().success()
    }

    /// Remove worktree as Node's host does it (ADR-0041): a preview lists what the folder holds on its own answer, with no
    /// word of the host's own; uncommitted work stays until the user confirms it, in Node's words as the host's error and
    /// notice; then the folder goes, the branch stays, and the record says so and is saved. Refresh leaves it removed, and
    /// the next send puts it back on its branch before its prompt goes out, as Node's `restore` does. Settle's own request
    /// removes nothing on this host.
    #[tokio::test]
    async fn removes_a_threads_own_worktree_as_node_does() {
        let dir = tempdir().unwrap();
        let (coord, client, thread_id, folder) = workspace_with_own_worktree(dir.path()).await;
        let project = folder.parent().unwrap().parent().unwrap().join("project");
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());

        let shell = run(json!({ "type": "preview-reclaim-thread-worktree", "threadId": thread_id })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        assert_eq!(shell["worktreeReclaimPreview"], json!({ "path": folder.to_string_lossy(), "branch": OWN_BRANCH, "dirty": false, "ignored": [], "items": [],
            "repositories": [], "untracked": [] }));
        let shell = run(json!({ "type": "preview-reclaim-thread-worktree", "threadId": "00000000-0000-4000-8000-0000000000ff" })).await.unwrap();
        assert_eq!(shell["error"], RECLAIM_PREVIEW_FAILED, "a thread with no folder of its own");
        assert!(shell.get("worktreeReclaimPreview").is_none());

        let shell = run(json!({ "type": "reclaim-thread-worktree", "threadId": thread_id, "afterSettle": true })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        assert!(folder.join("README.md").exists(), "Settle's request is the cleanup rule's, which this host does not have");

        std::fs::write(folder.join("README.md"), "changed\n").unwrap();
        let shell = run(json!({ "type": "reclaim-thread-worktree", "threadId": thread_id })).await.unwrap();
        assert_eq!(shell["error"], crate::worktree_reclaim::RECLAIM_WORKTREE_NEEDS_CONFIRMATION);
        assert_eq!(shell["notice"], crate::worktree_reclaim::RECLAIM_WORKTREE_NEEDS_CONFIRMATION);
        assert_eq!(std::fs::read_to_string(folder.join("README.md")).unwrap(), "changed\n");

        let shell = run(json!({ "type": "reclaim-thread-worktree", "threadId": thread_id, "withUncommittedChanges": true })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        assert_eq!(shell["notice"], RECLAIMED_NOTICE);
        assert!(!folder.exists(), "the folder is gone");
        assert!(branch_kept(&project), "the branch keeps its commits");
        let record = shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == thread_id.as_str()).unwrap()["worktree"].clone();
        assert!(record["reclaimedAt"].is_string());
        assert_eq!(record["branch"], OWN_BRANCH);
        let shell = run(json!({ "type": "reclaim-thread-worktree", "threadId": thread_id })).await.unwrap();
        assert_eq!((&shell["error"], &shell["notice"]), (&Value::Null, &json!(RECLAIMED_NOTICE)), "one already removed is done");

        let shell = run(json!({ "type": "refresh-thread-worktree", "threadId": thread_id, "background": true })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        assert!(!folder.exists(), "only a send puts a removed folder back");
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("workspace.json")).unwrap()).unwrap();
        assert!(saved["snapshot"]["threads"][0]["worktree"]["reclaimedAt"].is_string(), "the record is saved");

        let shell = run(json!({ "type": "manual-send", "threadId": thread_id, "text": "Carry on" })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        assert!(folder.join("README.md").exists(), "the folder is back");
        let checked_out = Command::new("git").args(["branch", "--show-current"]).current_dir(&folder).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&checked_out.stdout).trim(), OWN_BRANCH);
        let record = shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == thread_id.as_str()).unwrap()["worktree"].clone();
        assert!(record.get("reclaimedAt").is_none(), "{record}");
        assert_eq!((&record["status"], &record["sentBranch"]), (&json!("ready"), &json!(OWN_BRANCH)));
        coord.shutdown().await;
    }

    /// Refresh, Retry and Restore branch through the coordinator, as Node's: a command Node's schema would not read is
    /// refused whole; one for a thread the host does not hold is turned down in Node's words; a thread whose worktree is
    /// not made yet has nothing to read; and Restore branch needs a send to have recorded a branch.
    #[tokio::test]
    async fn refreshes_and_restores_a_threads_working_copy_as_node_does() {
        let dir = tempdir().unwrap();
        let (coord, client, thread_id, folder) = workspace_with_own_worktree(dir.path()).await;
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        for command in [
            json!({ "type": "refresh-thread-worktree", "threadId": thread_id, "background": "yes" }),
            json!({ "type": "retry-thread-worktree", "threadId": thread_id, "background": true }),
            json!({ "type": "restore-thread-branch", "threadId": thread_id, "withUncommittedChanges": 1 }),
            json!({ "type": "restore-thread-branch", "threadId": "" }),
        ] {
            let refused = run(command.clone()).await.unwrap_err();
            assert_eq!(refused.code, HostErrorCode::InvalidRequest, "{command}");
        }
        let unknown = "00000000-0000-4000-8000-0000000000ff";
        for kind in ["refresh-thread-worktree", "retry-thread-worktree", "restore-thread-branch"] {
            let shell = run(json!({ "type": kind, "threadId": unknown })).await.unwrap();
            assert_eq!(shell["error"], UNKNOWN_THREAD, "{kind}");
        }
        std::fs::remove_dir_all(&folder).unwrap();
        let shell = run(json!({ "type": "retry-thread-worktree", "threadId": thread_id })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        assert!(folder.join("README.md").exists(), "Retry put the deleted folder back");
        let shell = run(json!({ "type": "restore-thread-branch", "threadId": thread_id })).await.unwrap();
        assert_eq!(shell["error"], "This thread has no project checkout to switch.");
        coord.shutdown().await;
    }

    /// Two holds on one folder, as two threads that share it refreshing at once take: the folder stays held until the
    /// last of them lets it go, so no status read lands in it while the second still works there.
    #[tokio::test]
    async fn a_folder_held_twice_stays_held_until_both_let_it_go() {
        let dir = tempdir().unwrap();
        let (coord, client, thread_id, folder) = workspace_with_own_worktree(dir.path()).await;
        let folder = folder.to_string_lossy().into_owned();
        let record: AgentThreadWorktree = {
            let shell = coord.shell(true).await.unwrap();
            let thread = shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == thread_id.as_str()).unwrap().clone();
            let mut record: AgentThreadWorktree = serde_json::from_value(thread["worktree"].clone()).unwrap();
            // A record that starts no status read of its own as it is kept, so the only read that lands is the test's.
            record.status = "error".into();
            record
        };
        for _ in 0..2 {
            let (reply, held) = oneshot::channel();
            coord.tx.send(ActorMessage::HoldFolder { thread_id: thread_id.clone(), folder: folder.clone(), recheck: false, reply }).unwrap();
            assert_eq!(held.await.unwrap(), None);
        }
        // One hold ends, as a refresh's read of the folder finishes; then a status read lands, as one begun earlier would.
        let let_go = |marker: &str| {
            let (reply, done) = oneshot::channel();
            let outcome = AsyncCommandOutcome::WorktreeRead { folder: Some(folder.clone()), thread_id: thread_id.clone(), record: record.clone() };
            coord.tx.send(ActorMessage::AsyncCommandDone { lane: None, client: client.clone(), outcome: Box::new(outcome), reply }).unwrap();
            coord.tx.send(ActorMessage::GitStatusReady { thread_id: thread_id.clone(), folder: folder.clone(), git: json!({ "marker": marker }) }).unwrap();
            done
        };
        let git = |shell: &Value| shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == thread_id.as_str()).unwrap()["worktree"]["git"].clone();
        let_go("first").await.unwrap().unwrap();
        assert_ne!(git(&coord.shell(true).await.unwrap()), json!({ "marker": "first" }), "the second hold still keeps the folder");
        let_go("second").await.unwrap().unwrap();
        assert_eq!(git(&coord.shell(true).await.unwrap()), json!({ "marker": "second" }), "the last hold let the folder go");
        coord.shutdown().await;
    }

    /// Waits until the host shows `thread_id` idle.
    async fn wait_until_idle(coord: &CoordinatorHandle, thread_id: &str) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while coord.shell(true).await.unwrap()["host"]["threads"].as_array().unwrap().iter().any(|t| t["id"] == thread_id && t["status"] != "idle") {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the turn never finished");
    }

    /// Switch branch, Pull and Initialize Git in a project checkout two threads share, as Node's `gitCommand` and
    /// `acquireCheckoutMutationInFolder` answer them: refused in Node's words while the other thread works there, naming it
    /// on the reply alone (`checkoutHold`) and leaving the checkout as it was; refused for the thread's own turn, naming it;
    /// done once the other thread is idle, with Node's notice, and the branch of the last send following the switch.
    #[tokio::test]
    async fn local_git_commands_wait_for_every_thread_in_their_checkout() {
        let dir = tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap();
        let (origin, project) = (base.join("origin.git"), base.join("project"));
        std::fs::create_dir_all(&project).unwrap();
        fixture_git(&base, &["init", "-q", "--bare", &origin.to_string_lossy()]);
        fixture_git(&project, &["init", "-q"]);
        std::fs::write(project.join("README.md"), "hello\n").unwrap();
        fixture_git(&project, &["add", "."]);
        fixture_git(&project, &["commit", "-q", "-m", "First"]);
        fixture_git(&project, &["remote", "add", "origin", &origin.to_string_lossy()]);
        fixture_git(&project, &["push", "-q", "-u", "origin", "main"]);
        let mock = Arc::new(MockProviderAdapter::new("codex"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), mock.clone());
        let coord = CoordinatorHandle::spawn(base.clone(), "00000000-0000-4000-8000-000000000001".into(), false, providers).unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let shell = run(json!({ "type": "create-project", "provider": "codex", "title": "Shared", "path": project.to_string_lossy(), "useExisting": true })).await.unwrap();
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let (switching, busy) = ("00000000-0000-4000-8000-0000000000c1", "00000000-0000-4000-8000-0000000000c2");
        for (id, title) in [(switching, "Switching"), (busy, "Busy")] {
            run(json!({ "type": "create-thread", "threadId": id, "projectId": project_id, "title": title, "titleSource": "user",
                "modelId": "native:codex:model:fixture-model", "workingCopy": "shared" })).await.unwrap();
        }
        let branch = || String::from_utf8_lossy(&Command::new("git").args(["branch", "--show-current"]).current_dir(&project).output().unwrap().stdout).trim().to_string();

        let shell = run(json!({ "type": "git-pull", "threadId": "00000000-0000-4000-8000-0000000000c9" })).await.unwrap();
        assert_eq!(shell["error"], SELECT_AVAILABLE_THREAD);
        assert!(shell.get("checkoutHold").is_none());

        // The switching thread's work went to main; the other thread now works in the same checkout.
        run(json!({ "type": "manual-send", "threadId": switching, "text": "On main" })).await.unwrap();
        let shell = run(json!({ "type": "git-switch-branch", "threadId": switching, "ref": "feature", "create": true })).await.unwrap();
        let words = "Thread \"Switching\" is working in this folder. Nothing was changed. Wait for it to finish before changing this folder.";
        assert_eq!((&shell["error"], &shell["checkoutHold"]), (&json!(words), &json!({ "threadId": switching })));
        mock.complete_turn(switching, "Done");
        wait_until_idle(&coord, switching).await;
        let notice = run(json!({ "type": "manual-send", "threadId": busy, "text": "Busy here" })).await.unwrap()["notice"].clone();
        for command in [
            json!({ "type": "git-switch-branch", "threadId": switching, "ref": "feature", "create": true }),
            json!({ "type": "git-pull", "threadId": switching }),
            json!({ "type": "git-init", "threadId": switching }),
        ] {
            let shell = run(command.clone()).await.unwrap();
            let words = "Thread \"Busy\" is working in this folder. Nothing was changed. Wait for it to finish before changing this folder.";
            assert_eq!((&shell["error"], &shell["notice"]), (&json!(words), &notice), "{command}: a Git refusal is the error alone");
            assert_eq!(shell["checkoutHold"], json!({ "threadId": busy }), "{command}");
        }
        assert_eq!(branch(), "main", "the checkout stays where the working thread has it");

        mock.complete_turn(busy, "Done");
        wait_until_idle(&coord, busy).await;
        let shell = run(json!({ "type": "git-pull", "threadId": switching })).await.unwrap();
        assert_eq!((&shell["error"], &shell["notice"]), (&Value::Null, &json!("Already up to date. main matches origin/main.")));
        let shell = run(json!({ "type": "git-init", "threadId": switching })).await.unwrap();
        assert_eq!(shell["error"], "This folder is already a Git repository.");
        assert!(shell.get("checkoutHold").is_none(), "only a hold names a thread");
        let shell = run(json!({ "type": "git-switch-branch", "threadId": switching, "ref": "feature", "create": true })).await.unwrap();
        assert_eq!((&shell["error"], &shell["notice"]), (&Value::Null, &json!("Created and switched to feature.")));
        assert!(shell.get("checkoutHold").is_none());
        assert_eq!(branch(), "feature");
        let thread = shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == switching).unwrap().clone();
        assert_eq!((&thread["worktree"]["branch"], &thread["worktree"]["sentBranch"]), (&json!("feature"), &json!("feature")), "a switch made here is the user's own");
        assert_eq!(thread["worktree"]["git"]["branch"], "feature", "the reply carries the status Git left");
        let shell = run(json!({ "type": "git-switch-branch", "threadId": busy, "ref": "main" })).await.unwrap();
        assert_eq!((&shell["error"], &shell["notice"]), (&Value::Null, &json!("Switched to main.")));
        assert_eq!(branch(), "main");
        coord.shutdown().await;
    }

    #[tokio::test]
    async fn git_action_commits_records_progress_and_refuses_while_checkout_is_held() {
        let dir = tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap();
        let project = base.join("project");
        std::fs::create_dir_all(&project).unwrap();
        fixture_git(&project, &["init", "-q", "-b", "main"]);
        fixture_git(&project, &["config", "user.name", "Test"]);
        fixture_git(&project, &["config", "user.email", "test@example.com"]);
        std::fs::write(project.join("README.md"), "hello\n").unwrap();
        fixture_git(&project, &["add", "."]);
        fixture_git(&project, &["commit", "-q", "-m", "First"]);

        let mock = Arc::new(MockProviderAdapter::new("codex"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), mock.clone());
        let coord = CoordinatorHandle::spawn(base.join("data"), "h1".into(), true, providers).unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| {
            let (coord, client) = (coord.clone(), client.clone());
            async move { coord.run_command(client, command.as_object().unwrap().clone()).await }
        };
        run(json!({ "type": "connect", "provider": "codex" })).await.unwrap();
        let shell = run(json!({ "type": "create-project", "provider": "codex", "title": "Demo", "path": project.to_string_lossy(), "useExisting": true })).await.unwrap();
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let (tid, busy) = ("00000000-0000-4000-8000-0000000000d1", "00000000-0000-4000-8000-0000000000d2");
        for (id, title) in [(tid, "Action"), (busy, "Busy")] {
            run(json!({ "type": "create-thread", "threadId": id, "projectId": project_id, "title": title, "titleSource": "user",
                "modelId": "native:codex:model:fixture-model", "workingCopy": "shared" })).await.unwrap();
        }

        // Invalid shape -> invalid_request; missing thread -> refused in host state (not invalid_request).
        let bad = run(json!({ "type": "git-action", "threadId": tid, "actionId": "not-a-uuid", "action": "commit" })).await;
        assert!(bad.is_err());
        let missing = run(json!({ "type": "git-action", "threadId": "00000000-0000-4000-8000-0000000000d9", "actionId": "123e4567-e89b-42d3-a456-426614174000", "action": "commit", "commitMessage": "Hi" })).await.unwrap();
        assert_eq!(missing["error"], SELECT_AVAILABLE_THREAD);

        // Commit via git-action succeeds, writes gitAction progress + result onto the thread, and persists it.
        std::fs::write(project.join("README.md"), "updated\n").unwrap();
        let action_id = "123e4567-e89b-42d3-a456-426614174001";
        let shell = run(json!({ "type": "git-action", "threadId": tid, "actionId": action_id, "action": "commit", "commitMessage": "Update README" })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        let thread = shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == tid).unwrap();
        assert_eq!(thread["gitAction"]["actionId"], action_id);
        assert_eq!(thread["gitAction"]["status"], "done");
        assert_eq!(thread["gitAction"]["result"]["commit"]["status"], "created");
        assert_eq!(thread["gitAction"]["result"]["commit"]["subject"], "Update README");
        let last_subject = String::from_utf8_lossy(&Command::new("git").args(["log", "-1", "--format=%s"]).current_dir(&project).output().unwrap().stdout).trim().to_string();
        assert_eq!(last_subject, "Update README");

        // Admission refusal while another thread works in the same checkout preserves the previous gitAction and sets checkoutHold.
        run(json!({ "type": "manual-send", "threadId": busy, "text": "Working" })).await.unwrap();
        let refused = run(json!({ "type": "git-action", "threadId": tid, "actionId": "123e4567-e89b-42d3-a456-426614174002", "action": "commit", "commitMessage": "Blocked" })).await.unwrap();
        assert_eq!(refused["checkoutHold"], json!({ "threadId": busy }));
        let thread_after_refusal = refused["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == tid).unwrap();
        assert_eq!(thread_after_refusal["gitAction"]["actionId"], action_id, "admission refusal must preserve previous gitAction");
        mock.complete_turn(busy, "Done");
        wait_until_idle(&coord, busy).await;

        // Post-start refusal (create_pr on a dirty tree) records failed gitAction and sets shell.error.
        std::fs::write(project.join("README.md"), "dirty\n").unwrap();
        let failed = run(json!({ "type": "git-action", "threadId": tid, "actionId": "123e4567-e89b-42d3-a456-426614174003", "action": "create_pr" })).await.unwrap();
        assert_eq!(failed["error"], "Commit local changes before creating a PR.");
        let thread_failed = failed["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == tid).unwrap();
        assert_eq!(thread_failed["gitAction"]["actionId"], "123e4567-e89b-42d3-a456-426614174003");
        assert_eq!(thread_failed["gitAction"]["status"], "failed");
        assert_eq!(thread_failed["gitAction"]["error"], "Commit local changes before creating a PR.");
        coord.shutdown().await;
    }

    #[test]
    fn link_pull_request_record_deduplicates_and_evicts_settled_first() {
        let mut thread = AgentThread {
            id: "t".into(), project_id: "p".into(), provider_id: "codex".into(), title: "T".into(),
            title_source: None, kind: None, status: "idle".into(), model_id: "native:codex:model:x".into(),
            reasoning_effort: None, runtime_mode: None, provider_mode: None, native_session_started: true,
            created_at: String::new(), updated_at: String::new(), settled_at: None, workspace_settled_at: None,
            delegated_by: None, speed: None, working_directory: None, last_user_message_id: None, last_turn: None,
            messages: Vec::new(), requests: Vec::new(), activities: Vec::new(), summary: crate::AgentThreadSummary::default(),
            worktree: None, extra: Map::new(),
        };
        link_pull_request_record(&mut thread, 12, "  https://github.com/Org/Repo/pull/0012  ", "First title", "linked");
        let original_at = thread.extra["pullRequests"][0]["linkedAt"].as_str().unwrap().to_string();
        assert_eq!(thread.extra["pullRequests"][0]["url"], "https://github.com/Org/Repo/pull/0012");
        // Same PR with different casing and unpadded number updates title while preserving source and linkedAt.
        link_pull_request_record(&mut thread, 12, "https://github.com/org/repo/pull/12/files", "Updated title", "created");
        assert_eq!(thread.extra["pullRequests"].as_array().unwrap().len(), 1);
        assert_eq!(thread.extra["pullRequests"][0]["title"], "Updated title");
        assert_eq!(thread.extra["pullRequests"][0]["source"], "linked");
        assert_eq!(thread.extra["pullRequests"][0]["linkedAt"], original_at);

        // Non-GitHub URLs are ignored.
        link_pull_request_record(&mut thread, 99, "https://gitlab.com/org/repo/pull/99", "Ignored", "created");
        assert_eq!(thread.extra["pullRequests"].as_array().unwrap().len(), 1);

        // At max 50 links, settled links are evicted before open ones.
        thread.extra["pullRequests"][0]["state"] = json!("merged");
        for n in 13..=(12 + GIT_PULL_REQUEST_LINKS_MAX as u64) {
            link_pull_request_record(&mut thread, n, &format!("https://github.com/org/repo/pull/{n}"), "Open", "created");
        }
        let links = thread.extra["pullRequests"].as_array().unwrap();
        assert_eq!(links.len(), GIT_PULL_REQUEST_LINKS_MAX);
        assert!(!links.iter().any(|l| l["number"] == 12), "merged PR #12 should have been evicted first");
    }

    #[tokio::test]
    async fn startup_recovers_persisted_running_git_action_to_failed() {
        let dir = tempdir().unwrap();
        let data = dir.path().join("data");
        std::fs::create_dir_all(&data).unwrap();
        let workspace = json!({
            "version": 1,
            "snapshot": {
                "projects": [],
                "threads": [{
                    "id": "00000000-0000-4000-8000-0000000000e1",
                    "projectId": "p1",
                    "providerId": "codex",
                    "title": "Interrupted",
                    "status": "idle",
                    "modelId": "native:codex:model:fixture-model",
                    "gitAction": {
                        "actionId": "123e4567-e89b-42d3-a456-426614174010",
                        "action": "commit_push",
                        "status": "running",
                        "phases": ["commit", "push"],
                        "phase": "commit",
                        "stage": "Committing...",
                        "hook": { "name": "pre-commit", "output": "running..." },
                        "startedAt": "2026-11-27T00:00:00.000Z",
                        "finishedAt": null,
                        "result": null,
                        "error": null
                    }
                }]
            }
        });
        std::fs::write(data.join("workspace.json"), workspace.to_string()).unwrap();

        let coord = CoordinatorHandle::spawn(data.clone(), "h1".into(), true, mock_providers()).unwrap();
        let shell = coord.shell(true).await.unwrap();
        let action = &shell["host"]["threads"][0]["gitAction"];
        assert_eq!(action["status"], "failed");
        assert_eq!(action["phase"], Value::Null);
        assert_eq!(action["stage"], Value::Null);
        assert_eq!(action["hook"], Value::Null);
        assert!(action["finishedAt"].as_str().is_some());
        assert_eq!(action["error"], "Sotto stopped while this action ran. Check the folder before running it again.");
        coord.shutdown().await;

        let persisted: Value = serde_json::from_str(&std::fs::read_to_string(data.join("workspace.json")).unwrap()).unwrap();
        assert_eq!(persisted["snapshot"]["threads"][0]["gitAction"]["status"], "failed");
    }

    #[tokio::test]
    async fn git_action_drafts_commit_message_via_provider_when_none_given() {
        struct DraftingMock(MockProviderAdapter);
        impl ProviderAdapter for DraftingMock {
            fn id(&self) -> &str { self.0.id() }
            fn name(&self) -> &str { self.0.name() }
            fn status(&self) -> AgentProviderStatus { self.0.status() }
            fn models(&self) -> Vec<AgentModel> { self.0.models() }
            fn connect(&self, events: mpsc::UnboundedSender<ProviderEvent>) -> crate::provider::BoxFuture<'_, Result<(), String>> { self.0.connect(events) }
            fn disconnect(&self) -> crate::provider::BoxFuture<'_, Result<(), String>> { self.0.disconnect() }
            fn create_thread(&self, a: String, b: String, c: Option<String>, d: Option<String>, e: Option<String>) -> crate::provider::BoxFuture<'_, Result<(), String>> { self.0.create_thread(a, b, c, d, e) }
            fn send_message(&self, r: crate::provider::SendMessageRequest) -> crate::provider::BoxFuture<'_, Result<crate::provider::SendMessageAck, String>> { self.0.send_message(r) }
            fn answer_request(&self, r: crate::provider::AnswerRequestInput) -> crate::provider::BoxFuture<'_, Result<(), String>> { self.0.answer_request(r) }
            fn interrupt(&self, t: String) -> crate::provider::BoxFuture<'_, Result<(), String>> { self.0.interrupt(t) }
            fn compact(&self, t: String) -> crate::provider::BoxFuture<'_, Result<(), String>> { self.0.compact(t) }
            fn write_short_text(&self, _: String, prompt: crate::side_writing::ShortTextPrompt) -> crate::provider::BoxFuture<'_, Result<Option<String>, String>> {
                assert_eq!(prompt.purpose, crate::side_writing::ShortTextPurpose::CommitMessage);
                Box::pin(async { Ok(Some("Drafted by thread provider".into())) })
            }
        }

        let dir = tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap();
        let project = base.join("project");
        std::fs::create_dir_all(&project).unwrap();
        fixture_git(&project, &["init", "-q", "-b", "main"]);
        fixture_git(&project, &["config", "user.name", "Test"]);
        fixture_git(&project, &["config", "user.email", "test@example.com"]);
        std::fs::write(project.join("README.md"), "hello\n").unwrap();
        fixture_git(&project, &["add", "."]);
        fixture_git(&project, &["commit", "-q", "-m", "First"]);

        let provider = Arc::new(DraftingMock(MockProviderAdapter::new("codex")));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), provider.clone());
        let coord = CoordinatorHandle::spawn(base.join("data"), "h1".into(), true, providers).unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| {
            let (coord, client) = (coord.clone(), client.clone());
            async move { coord.run_command(client, command.as_object().unwrap().clone()).await }
        };
        run(json!({ "type": "connect", "provider": "codex" })).await.unwrap();
        let shell = run(json!({ "type": "create-project", "provider": "codex", "title": "Draft", "path": project.to_string_lossy(), "useExisting": true })).await.unwrap();
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let tid = "00000000-0000-4000-8000-0000000000e2";
        run(json!({ "type": "create-thread", "threadId": tid, "projectId": project_id, "title": "Drafting", "titleSource": "user",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "shared" })).await.unwrap();

        // Start the thread's session first so it is eligible for provider commit drafting.
        run(json!({ "type": "manual-send", "threadId": tid, "text": "Hello" })).await.unwrap();
        provider.0.complete_turn(tid, "Hi");
        wait_until_idle(&coord, tid).await;

        std::fs::write(project.join("README.md"), "changed\n").unwrap();
        let shell = run(json!({ "type": "git-action", "threadId": tid, "actionId": "123e4567-e89b-42d3-a456-426614174020", "action": "commit" })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        let thread = shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == tid).unwrap();
        assert_eq!(thread["gitAction"]["result"]["commit"]["subject"], "Drafted by thread provider");
        coord.shutdown().await;
    }

    /// Restore branch in a project checkout two threads share, as Node's `acquireCheckoutMutationInFolder` admits it:
    /// refused in Node's words while the other thread works there, leaving the checkout on its branch; switched once that
    /// thread is done; and while a change holds the checkout, a send to the other thread waits for it, in Node's words.
    #[tokio::test]
    async fn restore_branch_waits_for_every_thread_in_its_checkout() {
        let dir = tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap();
        let project = base.join("project");
        std::fs::create_dir_all(&project).unwrap();
        fixture_git(&project, &["init", "-q"]);
        std::fs::write(project.join("README.md"), "hello\n").unwrap();
        fixture_git(&project, &["add", "."]);
        fixture_git(&project, &["commit", "-q", "-m", "First"]);
        fixture_git(&project, &["branch", "feature"]);
        let mock = Arc::new(MockProviderAdapter::new("codex"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), mock.clone());
        let coord = CoordinatorHandle::spawn(base.clone(), "00000000-0000-4000-8000-000000000001".into(), false, providers).unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let shell = run(json!({ "type": "create-project", "provider": "codex", "title": "Shared", "path": project.to_string_lossy(), "useExisting": true })).await.unwrap();
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let (restoring, busy) = ("00000000-0000-4000-8000-0000000000a1", "00000000-0000-4000-8000-0000000000a2");
        for (id, title) in [(restoring, "Restoring"), (busy, "Busy")] {
            run(json!({ "type": "create-thread", "threadId": id, "projectId": project_id, "title": title, "titleSource": "user",
                "modelId": "native:codex:model:fixture-model", "workingCopy": "shared" })).await.unwrap();
        }
        let branch = || String::from_utf8_lossy(&Command::new("git").args(["branch", "--show-current"]).current_dir(&project).output().unwrap().stdout).trim().to_string();

        // The restoring thread's work went to main; then the checkout moved to feature, and the other thread works on it.
        run(json!({ "type": "manual-send", "threadId": restoring, "text": "On main" })).await.unwrap();
        mock.complete_turn(restoring, "Done");
        wait_until_idle(&coord, restoring).await;
        fixture_git(&project, &["switch", "-q", "feature"]);
        run(json!({ "type": "manual-send", "threadId": busy, "text": "On feature" })).await.unwrap();

        let shell = run(json!({ "type": "restore-thread-branch", "threadId": restoring })).await.unwrap();
        let words = "Thread \"Busy\" is working in this folder. Nothing was changed. Wait for it to finish before changing this folder.";
        assert_eq!((&shell["error"], &shell["notice"]), (&json!(words), &json!(words)));
        assert_eq!(branch(), "feature", "the checkout stays where the working thread has it");

        mock.complete_turn(busy, "Done");
        wait_until_idle(&coord, busy).await;
        let shell = run(json!({ "type": "restore-thread-branch", "threadId": restoring })).await.unwrap();
        assert_eq!((&shell["error"], &shell["notice"]), (&Value::Null, &json!(BRANCH_RESTORED_NOTICE)));
        assert_eq!(branch(), "main");

        // A change holding the checkout, as Restore branch holds it while it switches: the other thread's send waits.
        let (reply, held) = oneshot::channel();
        let key = crate::worktree_reclaim::checkout_key(&project.to_string_lossy()).unwrap();
        coord.tx.send(ActorMessage::HoldCheckout { thread_id: restoring.into(), folder: project.to_string_lossy().into_owned(), key, sharing: vec![busy.into()], reply }).unwrap();
        assert_eq!(held.await.unwrap(), Ok(()));
        let shell = run(json!({ "type": "manual-send", "threadId": busy, "text": "Mid-switch" })).await.unwrap();
        let words = "A Git action is running in this folder. Your message was not sent. Your text is kept. Send it again when the action finishes.";
        assert_eq!(shell["error"], words);
        let busy_now = shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == busy).unwrap().clone();
        assert_eq!(busy_now["status"], "idle", "nothing went to the provider");
        coord.shutdown().await;
    }

    /// A project in a fresh repository with one commit, and a worktree of it the user made on `user-work` holding work of
    /// their own, and a coordinator with the mock provider on a data folder beside them.
    async fn working_copy_workspace(base: &Path) -> (CoordinatorHandle, Arc<MockProviderAdapter>, ClientContext, String, PathBuf, PathBuf) {
        let (project, user) = (base.join("project"), base.join("user-worktree"));
        std::fs::create_dir_all(&project).unwrap();
        fixture_git(&project, &["init", "-q"]);
        std::fs::write(project.join("README.md"), "hello\n").unwrap();
        fixture_git(&project, &["add", "."]);
        fixture_git(&project, &["commit", "-q", "-m", "First"]);
        fixture_git(&project, &["worktree", "add", "-q", "-b", "user-work", &user.to_string_lossy()]);
        std::fs::write(user.join("draft.txt"), "the user's own work\n").unwrap();
        let mock = Arc::new(MockProviderAdapter::new("codex"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), mock.clone());
        let coord = CoordinatorHandle::spawn(base.join("data"), "00000000-0000-4000-8000-000000000001".into(), false, providers).unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let shell = coord.run_command(client.clone(), json!({ "type": "create-project", "provider": "codex", "title": "Chosen", "path": project.to_string_lossy(), "useExisting": true }).as_object().unwrap().clone()).await.unwrap();
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        (coord, mock, client, project_id, project, user)
    }

    /// Choosing a thread's working copy before its first send, as Node's `configureThreadWorkingCopy`: the shared project
    /// folder is recorded where it is and read now, with its folder the thread's; a new worktree, and an existing one with
    /// its branch, are recorded for the first send, which takes the existing one as the user's own and makes nothing. Once
    /// the thread has started, or for a thread Sotto does not know, Node's words refuse it; a command in any other shape
    /// is `invalid_request`. The user's work is never touched.
    #[tokio::test]
    async fn chooses_a_threads_working_copy_before_its_first_send_as_node_does() {
        let dir = tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap();
        let (coord, mock, client, project_id, project, user) = working_copy_workspace(&base).await;
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let thread_id = "00000000-0000-4000-8000-0000000000c1";
        run(json!({ "type": "create-thread", "threadId": thread_id, "projectId": project_id, "title": "Choosing", "titleSource": "user",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "independent" })).await.unwrap();
        let shown = |shell: &Value| shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == thread_id).unwrap().clone();

        let shell = run(json!({ "type": "configure-thread-working-copy", "threadId": thread_id, "workingCopy": "shared" })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        let thread = shown(&shell);
        assert_eq!((&thread["worktree"]["mode"], &thread["worktree"]["status"], &thread["worktree"]["branch"]), (&json!("shared"), &json!("ready"), &json!("main")));
        assert_eq!((&thread["worktree"]["path"], &thread["workingDirectory"]), (&json!(project.to_string_lossy()), &json!(project.to_string_lossy())));

        let shell = run(json!({ "type": "configure-thread-working-copy", "threadId": thread_id, "workingCopy": "independent", "baseBranch": "main", "startFromOrigin": false })).await.unwrap();
        let thread = shown(&shell);
        assert_eq!(thread["worktree"], json!({ "mode": "independent", "status": "pending", "baseBranch": "main", "startFromOrigin": false }));
        assert_eq!(thread.get("workingDirectory"), None, "a worktree still to make has no folder yet");

        let shell = run(json!({ "type": "configure-thread-working-copy", "threadId": thread_id, "workingCopy": "independent", "existingWorktreePath": user.to_string_lossy() })).await.unwrap();
        let thread = shown(&shell);
        assert_eq!(thread["worktree"], json!({ "mode": "independent", "status": "pending", "existingWorktreePath": user.to_string_lossy(), "branch": "user-work" }));

        // The first send works in the existing worktree as the user's own, and makes no worktree of its own.
        run(json!({ "type": "manual-send", "threadId": thread_id, "text": "Work there" })).await.unwrap();
        mock.complete_turn(thread_id, "Done");
        wait_until_idle(&coord, thread_id).await;
        let shell = run(json!({ "type": "refresh" })).await.unwrap();
        let thread = shown(&shell);
        assert_eq!((&thread["worktree"]["status"], &thread["worktree"]["reused"], &thread["worktree"]["branch"]), (&json!("ready"), &json!(true), &json!("user-work")));
        assert_eq!((&thread["worktree"]["path"], &thread["workingDirectory"]), (&json!(user.to_string_lossy()), &json!(user.to_string_lossy())));
        assert!(!base.join("data").join(crate::worktree_reclaim::THREAD_WORKTREE_FOLDER).exists(), "no worktree of Sotto's own was made");
        assert_eq!(std::fs::read_to_string(user.join("draft.txt")).unwrap(), "the user's own work\n");

        let already = "This thread already has a working folder. Start a new thread to choose another one.";
        let shell = run(json!({ "type": "configure-thread-working-copy", "threadId": thread_id, "workingCopy": "shared" })).await.unwrap();
        assert_eq!((&shell["error"], &shell["notice"]), (&json!(already), &json!(already)));
        assert_eq!(shown(&shell)["worktree"]["path"], json!(user.to_string_lossy()), "the record stays as it was");

        let shell = run(json!({ "type": "configure-thread-working-copy", "threadId": "00000000-0000-4000-8000-0000000000ff", "workingCopy": "shared" })).await.unwrap();
        assert_eq!(shell["error"], UNKNOWN_THREAD);
        for bad in [
            json!({ "type": "configure-thread-working-copy", "threadId": thread_id }),
            json!({ "type": "configure-thread-working-copy", "threadId": thread_id, "workingCopy": "shared", "baseBranch": "" }),
            json!({ "type": "configure-thread-working-copy", "threadId": thread_id, "workingCopy": "independent", "startFromOrigin": "yes" }),
        ] {
            let err = run(bad.clone()).await.unwrap_err();
            assert_eq!(err.code, HostErrorCode::InvalidRequest, "{bad}");
        }

        // A thread whose first send made its own worktree has a folder of its own, so it keeps it.
        let made = "00000000-0000-4000-8000-0000000000c2";
        run(json!({ "type": "create-thread", "threadId": made, "projectId": project_id, "title": "Made", "titleSource": "user",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "independent" })).await.unwrap();
        run(json!({ "type": "manual-send", "threadId": made, "text": "Make one" })).await.unwrap();
        mock.complete_turn(made, "Done");
        wait_until_idle(&coord, made).await;
        let shell = run(json!({ "type": "configure-thread-working-copy", "threadId": made, "workingCopy": "shared" })).await.unwrap();
        assert_eq!(shell["error"], already);
        coord.shutdown().await;
    }

    /// While a working copy is chosen, a read of the chosen checkout is held, as Node's `reserveWorkingCopySelection`
    /// holds one: a change to it, Restore branch here, waits with Node's words, and a choice waits for a change that holds
    /// it. A choice lets its read go once made, so the next change reaches its own checks.
    #[tokio::test]
    async fn choosing_a_working_copy_holds_its_checkout_from_changes() {
        let dir = tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap();
        let (coord, _mock, client, project_id, project, _user) = working_copy_workspace(&base).await;
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let (choosing, restoring) = ("00000000-0000-4000-8000-0000000000d1", "00000000-0000-4000-8000-0000000000d2");
        for (id, title, copy) in [(choosing, "Choosing", "independent"), (restoring, "Restoring", "shared")] {
            run(json!({ "type": "create-thread", "threadId": id, "projectId": project_id, "title": title, "titleSource": "user",
                "modelId": "native:codex:model:fixture-model", "workingCopy": copy })).await.unwrap();
        }

        // A choice made lets its read go: Restore branch gets past the guard to its own word for a thread with no send.
        let shell = run(json!({ "type": "configure-thread-working-copy", "threadId": choosing, "workingCopy": "shared" })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        let shell = run(json!({ "type": "restore-thread-branch", "threadId": restoring })).await.unwrap();
        assert_eq!(shell["error"], "Sotto has not sent to this thread yet, so there is no earlier branch to restore.");

        // A choice reading the checkout holds Restore branch back.
        let key = crate::worktree_reclaim::checkout_key(&project.to_string_lossy()).unwrap();
        let (reply, held) = oneshot::channel();
        coord.tx.send(ActorMessage::HoldCheckoutRead { thread_id: choosing.into(), key: key.clone(), reply }).unwrap();
        assert_eq!(held.await.unwrap(), Ok(()));
        let shell = run(json!({ "type": "restore-thread-branch", "threadId": restoring })).await.unwrap();
        let words = "Sotto is setting up the working copy for thread \"Choosing\". Nothing was changed. Try again in a moment.";
        assert_eq!((&shell["error"], &shell["notice"]), (&json!(words), &json!(words)));

        // The thread's next read is of another checkout, which lets this one go; then a change holding this checkout holds
        // a choice of it back, and the record stays as it was.
        let (reply, held) = oneshot::channel();
        coord.tx.send(ActorMessage::HoldCheckoutRead { thread_id: choosing.into(), key: "another checkout".into(), reply }).unwrap();
        assert_eq!(held.await.unwrap(), Ok(()));
        let (reply, held) = oneshot::channel();
        coord.tx.send(ActorMessage::HoldCheckout { thread_id: restoring.into(), folder: project.to_string_lossy().into_owned(), key, sharing: vec![], reply }).unwrap();
        assert_eq!(held.await.unwrap(), Ok(()));
        let other = "00000000-0000-4000-8000-0000000000d3";
        run(json!({ "type": "create-thread", "threadId": other, "projectId": project_id, "title": "Other", "titleSource": "user",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "independent" })).await.unwrap();
        let shell = run(json!({ "type": "configure-thread-working-copy", "threadId": other, "workingCopy": "shared" })).await.unwrap();
        let words = "A Git action is running in this folder. Nothing was changed. Wait for it to finish before changing this folder.";
        assert_eq!((&shell["error"], &shell["notice"]), (&json!(words), &json!(words)));
        let thread = shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == other).unwrap().clone();
        assert_eq!(thread["worktree"], json!({ "mode": "independent", "status": "pending" }));
        coord.shutdown().await;
    }

    /// A thread waiting to take an existing worktree is in that worktree's checkout, as Node's `threadRepositoryFolder`
    /// names it: a change holding the worktree holds its first send back. A thread
    /// whose saved record has a sent message but no `nativeSessionStarted`, which Node reads as started, keeps its folder.
    #[tokio::test]
    async fn a_thread_choosing_an_existing_worktree_is_in_its_checkout() {
        let dir = tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap();
        let (coord, _mock, client, project_id, _project, user) = working_copy_workspace(&base).await;
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let (choosing, holding) = ("00000000-0000-4000-8000-0000000000e1", "00000000-0000-4000-8000-0000000000e2");
        for (id, title) in [(choosing, "Choosing"), (holding, "Holding")] {
            run(json!({ "type": "create-thread", "threadId": id, "projectId": project_id, "title": title, "titleSource": "user",
                "modelId": "native:codex:model:fixture-model", "workingCopy": "independent" })).await.unwrap();
        }
        run(json!({ "type": "configure-thread-working-copy", "threadId": choosing, "workingCopy": "independent", "existingWorktreePath": user.to_string_lossy() })).await.unwrap();

        // A change holding the existing worktree holds the send back.
        let blocked = "A Git action is running in this folder. Your message was not sent. Your text is kept. Send it again when the action finishes.";
        let (reply, held) = oneshot::channel();
        let key = crate::worktree_reclaim::checkout_key(&user.to_string_lossy()).unwrap();
        coord.tx.send(ActorMessage::HoldCheckout { thread_id: "00000000-0000-4000-8000-0000000000e9".into(), folder: user.to_string_lossy().into_owned(), key, sharing: vec![], reply }).unwrap();
        assert_eq!(held.await.unwrap(), Ok(()));
        let shell = run(json!({ "type": "manual-send", "threadId": choosing, "text": "Mid-change" })).await.unwrap();
        assert_eq!(shell["error"], blocked);
        coord.shutdown().await;

        // Saved by Node with a sent message and no `nativeSessionStarted`: started, so its folder stays.
        let path = base.join("data").join("workspace.json");
        let mut workspace: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let thread = workspace["snapshot"]["threads"].as_array_mut().unwrap().iter_mut().find(|t| t["id"] == holding).unwrap();
        thread.as_object_mut().unwrap().remove("nativeSessionStarted");
        thread["lastUserMessageId"] = json!("00000000-0000-4000-8000-0000000000f1");
        std::fs::write(&path, serde_json::to_string(&workspace).unwrap()).unwrap();
        let coord = CoordinatorHandle::spawn(base.join("data"), "00000000-0000-4000-8000-000000000001".into(), false, mock_providers()).unwrap();
        let shell = coord.run_command(client.clone(), json!({ "type": "configure-thread-working-copy", "threadId": holding, "workingCopy": "shared" }).as_object().unwrap().clone()).await.unwrap();
        assert_eq!(shell["error"], "This thread already has a working folder. Start a new thread to choose another one.");
        coord.shutdown().await;
    }

    /// A project in a subfolder of its repository works in the project's place in an existing worktree at every send, as
    /// Node's `resolveThreadWorkingDirectory` reads the thread's working folder, not only at the first.
    #[tokio::test]
    async fn every_send_into_an_existing_worktree_works_in_the_projects_place_in_it() {
        let dir = tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap();
        let (repo, user) = (base.join("repo"), base.join("user-worktree"));
        std::fs::create_dir_all(repo.join("app")).unwrap();
        fixture_git(&repo, &["init", "-q"]);
        std::fs::write(repo.join("app").join("README.md"), "hello\n").unwrap();
        fixture_git(&repo, &["add", "."]);
        fixture_git(&repo, &["commit", "-q", "-m", "First"]);
        fixture_git(&repo, &["worktree", "add", "-q", "-b", "user-work", &user.to_string_lossy()]);
        let mock = Arc::new(MockProviderAdapter::new("codex"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), mock.clone());
        let coord = CoordinatorHandle::spawn(base.join("data"), "00000000-0000-4000-8000-000000000001".into(), false, providers).unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let shell = run(json!({ "type": "create-project", "provider": "codex", "title": "App", "path": repo.join("app").to_string_lossy(), "useExisting": true })).await.unwrap();
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let thread_id = "00000000-0000-4000-8000-0000000000a1";
        run(json!({ "type": "create-thread", "threadId": thread_id, "projectId": project_id, "title": "Subfolder", "titleSource": "user",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "independent" })).await.unwrap();
        run(json!({ "type": "configure-thread-working-copy", "threadId": thread_id, "workingCopy": "independent", "existingWorktreePath": user.to_string_lossy() })).await.unwrap();
        for text in ["First", "Second"] {
            let shell = run(json!({ "type": "manual-send", "threadId": thread_id, "text": text })).await.unwrap();
            assert_eq!(shell["error"], Value::Null);
            mock.complete_turn(thread_id, "Done");
            wait_until_idle(&coord, thread_id).await;
        }
        let place = user.join("app").to_string_lossy().into_owned();
        assert_eq!(mock.sent_folders(), vec![place.clone(), place]);
        coord.shutdown().await;
    }

    /// A draft made on an existing worktree is recorded as Node's create-thread records it, waiting for its first send to
    /// take the worktree, with its branch and no folder yet, so its working copy may still be chosen again before then.
    #[tokio::test]
    async fn a_draft_made_on_an_existing_worktree_may_choose_again_before_its_first_send() {
        let dir = tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap();
        let (coord, _mock, client, project_id, project, user) = working_copy_workspace(&base).await;
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let thread_id = "00000000-0000-4000-8000-0000000000a2";
        let shell = run(json!({ "type": "create-thread", "threadId": thread_id, "projectId": project_id, "title": "Draft", "titleSource": "user",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "independent", "existingWorktreePath": user.to_string_lossy() })).await.unwrap();
        let shown = |shell: &Value| shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == thread_id).unwrap().clone();
        let thread = shown(&shell);
        assert_eq!(thread["worktree"], json!({ "mode": "independent", "status": "pending", "existingWorktreePath": user.to_string_lossy(), "branch": "user-work" }));
        assert_eq!(thread.get("workingDirectory"), None, "no folder until the first send takes the worktree");

        let shell = run(json!({ "type": "configure-thread-working-copy", "threadId": thread_id, "workingCopy": "shared" })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        assert_eq!(shown(&shell)["workingDirectory"], json!(project.to_string_lossy()));
        coord.shutdown().await;
    }

    /// Removing a thread's own worktree folder holds its checkout as a change, as Node's removals take a `remove-folder`
    /// mutation of it: Remove worktree and Delete thread… are refused, in Node's words, while another thread's choice of
    /// working copy reads the checkout, and the folder stays; while a removal holds it, a choice of it and another change
    /// to it are refused, and the choosing thread's record stays as it was.
    #[tokio::test]
    async fn removing_a_worktree_and_choosing_it_wait_for_each_other() {
        let dir = tempdir().unwrap();
        let (coord, client, thread_id, folder) = workspace_with_own_worktree(dir.path()).await;
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let shell = run(json!({ "type": "refresh" })).await.unwrap();
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let choosing = "00000000-0000-4000-8000-0000000000b1";
        run(json!({ "type": "create-thread", "threadId": choosing, "projectId": project_id, "title": "Choosing", "titleSource": "user",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "independent" })).await.unwrap();
        let held = |shell: &Value| shell["host"]["threads"].as_array().unwrap().iter().any(|t| t["id"] == thread_id.as_str());

        // A choice reading the worktree's checkout holds both removals back.
        let key = crate::worktree_reclaim::checkout_key(&folder.to_string_lossy()).unwrap();
        let (reply, answer) = oneshot::channel();
        coord.tx.send(ActorMessage::HoldCheckoutRead { thread_id: choosing.into(), key: key.clone(), reply }).unwrap();
        assert_eq!(answer.await.unwrap(), Ok(()));
        let words = "Sotto is setting up the working copy for thread \"Choosing\". Nothing was changed. Try again in a moment.";
        let shell = run(json!({ "type": "reclaim-thread-worktree", "threadId": thread_id })).await.unwrap();
        assert_eq!((&shell["error"], &shell["notice"]), (&json!(words), &json!(words)));
        assert!(folder.join("README.md").exists(), "the folder stays");
        run(json!({ "type": "settle-thread", "threadId": thread_id })).await.unwrap();
        let shell = run(json!({ "type": "delete-thread", "threadId": thread_id })).await.unwrap();
        assert!(held(&shell), "the thread is kept");
        assert_eq!(shell["error"], Value::Null, "Node's refusal words stay on the coordinator's own answer");
        assert!(folder.join("README.md").exists(), "the folder stays");

        // The choice's next read is of another checkout, which lets this one go; then a removal holding it holds back a
        // choice of it and another change to it.
        let (reply, answer) = oneshot::channel();
        coord.tx.send(ActorMessage::HoldCheckoutRead { thread_id: choosing.into(), key: "another checkout".into(), reply }).unwrap();
        assert_eq!(answer.await.unwrap(), Ok(()));
        let (reply, answer) = oneshot::channel();
        coord.tx.send(ActorMessage::HoldCheckoutRemoval { thread_id: "00000000-0000-4000-8000-0000000000b9".into(), key: key.clone(), reply }).unwrap();
        assert_eq!(answer.await.unwrap(), Ok(()));
        let words = "Sotto is removing this folder. Nothing was changed. Wait for it to finish before changing this folder.";
        let shell = run(json!({ "type": "configure-thread-working-copy", "threadId": choosing, "workingCopy": "independent", "existingWorktreePath": folder.to_string_lossy() })).await.unwrap();
        assert_eq!((&shell["error"], &shell["notice"]), (&json!(words), &json!(words)));
        let thread = shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == choosing).unwrap().clone();
        assert_eq!(thread["worktree"], json!({ "mode": "independent", "status": "pending" }));
        let (reply, answer) = oneshot::channel();
        coord.tx.send(ActorMessage::HoldCheckout { thread_id: choosing.into(), folder: folder.to_string_lossy().into_owned(), key, sharing: vec![], reply }).unwrap();
        assert_eq!(answer.await.unwrap().map_err(|refused| refused.words), Err(words.to_string()));
        coord.shutdown().await;
    }

    /// A thread saved without `nativeSessionStarted`, by a build that did not write it, has started, as Node reads it,
    /// even with no message or turn: its working copy is not chosen again.
    #[tokio::test]
    async fn a_thread_saved_without_saying_it_started_keeps_its_folder() {
        let dir = tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap();
        let (coord, _mock, client, project_id, _project, _user) = working_copy_workspace(&base).await;
        let thread_id = "00000000-0000-4000-8000-0000000000a3";
        coord.run_command(client.clone(), json!({ "type": "create-thread", "threadId": thread_id, "projectId": project_id, "title": "Earlier", "titleSource": "user",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "independent" }).as_object().unwrap().clone()).await.unwrap();
        coord.shutdown().await;

        let path = base.join("data").join("workspace.json");
        let mut workspace: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let thread = workspace["snapshot"]["threads"].as_array_mut().unwrap().iter_mut().find(|t| t["id"] == thread_id).unwrap();
        thread.as_object_mut().unwrap().remove("nativeSessionStarted");
        std::fs::write(&path, serde_json::to_string(&workspace).unwrap()).unwrap();
        let coord = CoordinatorHandle::spawn(base.join("data"), "00000000-0000-4000-8000-000000000001".into(), false, mock_providers()).unwrap();
        let shell = coord.run_command(client.clone(), json!({ "type": "configure-thread-working-copy", "threadId": thread_id, "workingCopy": "shared" }).as_object().unwrap().clone()).await.unwrap();
        assert_eq!(shell["error"], "This thread already has a working folder. Start a new thread to choose another one.");
        coord.shutdown().await;
    }

    /// A link at `link` to the folder `target`: a symbolic link, or on Windows a junction, which needs no privilege.
    fn link_folder(target: &Path, link: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        #[cfg(windows)]
        {
            if std::os::windows::fs::symlink_dir(target, link).is_err() {
                let made = Command::new("cmd").args(["/C", "mklink", "/J", &link.to_string_lossy(), &target.to_string_lossy()]).output().unwrap();
                assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stdout));
            }
        }
    }

    /// A data folder reached through a link, as macOS reaches `/var` through `/private/var`: the worktree a thread's first
    /// send makes is recorded under the folder the link leads to, as Node records it with `realpath`, so Refresh reads it
    /// as the thread's own and the next send goes out into it.
    #[tokio::test]
    async fn a_data_folder_reached_through_a_link_keeps_its_threads_own_worktree() {
        let dir = tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap();
        let (real, data, project) = (base.join("real"), base.join("data"), base.join("project"));
        std::fs::create_dir_all(&real).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        link_folder(&real, &data);
        fixture_git(&project, &["init", "-q"]);
        std::fs::write(project.join("README.md"), "hello\n").unwrap();
        fixture_git(&project, &["add", "."]);
        fixture_git(&project, &["commit", "-q", "-m", "First"]);
        let mock = Arc::new(MockProviderAdapter::new("codex"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), mock.clone());
        let coord = CoordinatorHandle::spawn(data.clone(), "00000000-0000-4000-8000-000000000001".into(), false, providers).unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let shell = run(json!({ "type": "create-project", "provider": "codex", "title": "Linked", "path": project.to_string_lossy(), "useExisting": true })).await.unwrap();
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let thread_id = "00000000-0000-4000-8000-00000000000e";
        run(json!({ "type": "create-thread", "threadId": thread_id, "projectId": project_id, "title": "Linked", "titleSource": "user",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "independent" })).await.unwrap();
        let worktree = |shell: &Value| shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == thread_id).unwrap()["worktree"].clone();

        let shell = run(json!({ "type": "manual-send", "threadId": thread_id, "text": "Hello" })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        let path = PathBuf::from(worktree(&shell)["path"].as_str().unwrap());
        assert_eq!(path.parent().unwrap(), real.join("thread-worktrees"), "recorded where the link leads");

        let shell = run(json!({ "type": "refresh-thread-worktree", "threadId": thread_id })).await.unwrap();
        assert_eq!((&shell["error"], &worktree(&shell)["status"]), (&Value::Null, &json!("ready")), "{}", worktree(&shell));

        mock.complete_turn(thread_id, "Done");
        tokio::time::timeout(Duration::from_secs(10), async {
            while coord.shell(true).await.unwrap()["host"]["threads"].as_array().unwrap().iter().any(|t| t["id"] == thread_id && t["status"] != "idle") {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("the turn never finished");
        let shell = run(json!({ "type": "manual-send", "threadId": thread_id, "text": "Carry on" })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        let sent = shell["deliveries"].as_array().unwrap().iter().rev().find(|d| d["threadId"] == thread_id).cloned().unwrap_or_default();
        assert_ne!(sent["status"], "failed", "{sent}");
        coord.shutdown().await;

        // A record saved before, named through the link, is read where the link leads as the host starts.
        let saved = data.join("workspace.json");
        let mut workspace: Value = serde_json::from_str(&std::fs::read_to_string(&saved).unwrap()).unwrap();
        let named = data.join("thread-worktrees").join(path.file_name().unwrap()).to_string_lossy().into_owned();
        let thread = workspace["snapshot"]["threads"].as_array_mut().unwrap().iter_mut().find(|t| t["id"] == thread_id).unwrap();
        thread["worktree"]["path"] = json!(named);
        std::fs::write(&saved, serde_json::to_string(&workspace).unwrap()).unwrap();
        let coord = CoordinatorHandle::spawn(data.clone(), "00000000-0000-4000-8000-000000000001".into(), false, mock_providers()).unwrap();
        let shell = coord.run_command(client.clone(), json!({ "type": "refresh-thread-worktree", "threadId": thread_id }).as_object().unwrap().clone()).await.unwrap();
        assert_eq!((&worktree(&shell)["status"], &worktree(&shell)["path"]), (&json!("ready"), &json!(path.to_string_lossy())), "{}", worktree(&shell));
        coord.shutdown().await;
    }

    /// Delete thread… for a thread with its own worktree folder, as Node's `previewThreadDeletion` and `deleteThreads` do
    /// it: the preview carries the folder's facts; uncommitted work keeps the thread whole; ignored files go only with the
    /// user's confirmations from the preview; and then the folder goes before the thread, and its branch stays.
    #[tokio::test]
    async fn deletes_a_thread_with_its_own_worktree_as_node_does() {
        let dir = tempdir().unwrap();
        let (coord, client, thread_id, folder) = workspace_with_own_worktree(dir.path()).await;
        let project = folder.parent().unwrap().parent().unwrap().join("project");
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let held = |shell: &Value| shell["host"]["threads"].as_array().unwrap().iter().any(|t| t["id"] == thread_id.as_str());
        run(json!({ "type": "settle-thread", "threadId": thread_id })).await.unwrap();

        let preview = run(json!({ "type": "preview-delete-thread", "threadId": thread_id })).await.unwrap()["threadDeletePreview"].clone();
        assert_eq!(preview["kept"], Value::Null);
        assert_eq!(preview["worktree"]["branch"], OWN_BRANCH);

        std::fs::write(folder.join("new.txt"), "unsaved").unwrap();
        let preview = run(json!({ "type": "preview-delete-thread", "threadId": thread_id })).await.unwrap()["threadDeletePreview"].clone();
        assert_eq!(preview["kept"], "uncommitted");
        assert_eq!(preview["worktree"]["dirty"], true);
        let shell = run(json!({ "type": "delete-thread", "threadId": thread_id })).await.unwrap();
        assert!(held(&shell), "uncommitted work keeps the thread");
        assert!(folder.join("new.txt").exists());
        std::fs::remove_file(folder.join("new.txt")).unwrap();

        std::fs::create_dir_all(folder.join("build")).unwrap();
        std::fs::write(folder.join("build").join("out.txt"), "12345").unwrap();
        let preview = run(json!({ "type": "preview-delete-thread", "threadId": thread_id })).await.unwrap()["threadDeletePreview"].clone();
        assert_eq!(preview["kept"], Value::Null, "Delete thread… lists ignored files for the user to tick");
        assert_eq!(preview["worktree"]["ignored"], json!(["build/"]));
        assert_eq!(preview["worktree"]["items"], json!([{ "path": "build/", "bytes": 5, "fileCount": 1 }]));
        let shell = run(json!({ "type": "delete-thread", "threadId": thread_id })).await.unwrap();
        assert!(held(&shell), "ignored files the user did not confirm keep the thread");
        assert_eq!(shell["error"], Value::Null, "Node's refusal words stay on the coordinator's own answer");
        assert!(folder.join("build").join("out.txt").exists());

        let shell = run(json!({ "type": "delete-thread", "threadId": thread_id, "confirmedIgnored": preview["worktree"]["ignored"],
            "confirmedItems": [{ "path": "build/", "fileCount": 1 }] })).await.unwrap();
        assert_eq!(shell["notice"], "Deleted “Organized”.");
        assert!(!held(&shell));
        assert!(!folder.exists(), "the folder went with the thread");
        assert!(branch_kept(&project), "the branch keeps its commits");
        coord.shutdown().await;
    }

    /// Delete thread… as Node's `clearCommand` and workspace `deleteThreads` do it (ADR-0140). A preview says why a thread
    /// is kept; a thread kept back stays whole, and the answer is the host's state with its error as it was, since Node's
    /// socket server sends a paired client none of the coordinator's own words. A settled thread goes with its history's
    /// words, its sub-agent rosters, its record, its alias and its draft; its ID joins the cleared list, a thread it
    /// delegated to loses only the link, and what a provider still reports of it brings nothing back.
    #[tokio::test]
    async fn deletes_a_settled_thread_as_node_does() {
        let dir = tempdir().unwrap();
        let (coord, client, project_id, thread_id) = organized_workspace(dir.path()).await;
        let child = "00000000-0000-4000-8000-00000000000c";
        coord.run_command(client.clone(), json!({ "type": "create-thread", "threadId": child, "projectId": project_id, "title": "Delegated",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "shared" }).as_object().unwrap().clone()).await.unwrap();
        coord.set_thread_delegated_by(child.into(), thread_id.clone()).await.unwrap();
        let saved = coord.run_command(client.clone(), json!({ "type": "save-thread-draft", "threadId": thread_id,
            "draftId": "00000000-0000-4000-8000-0000000000d1", "text": "Drafted" }).as_object().unwrap().clone()).await.unwrap();
        assert_eq!(saved["error"], Value::Null);
        coord.shutdown().await;
        // Its history and its sub-agents' rosters, as the stores hold them.
        {
            let store = ThreadStore::open(&dir.path().join("threads.sqlite")).unwrap();
            let message = StoredMessage { id: "m1".into(), role: "user".into(), text: "Secret words".into(), created_at: "2026-11-26T10:00:00.000Z".into(),
                command_id: None, turn_message_id: None, attachments: None, watcher_own_change: None, watcher_observed_changes: None, provider_error: None, handover: None };
            store.append_event(&thread_id, &ThreadEvent::MessageAdded { at: message.created_at.clone(), message, redacted: None }).unwrap();
            store.upsert_activity(&thread_id, &json!({ "id": "a1", "kind": "tool", "summary": "Secret tool" })).unwrap();
            drop(SubagentStore::open(&dir.path().join("subagents.sqlite")).unwrap());
            let subagents = rusqlite::Connection::open(dir.path().join("subagents.sqlite")).unwrap();
            subagents.execute("INSERT INTO subagent_rows (thread_id, agent_id, sequence, status, value) VALUES (?1, 'agent-1', 1, 'done', '{}')", [&thread_id]).unwrap();
            subagents.execute("INSERT INTO subagent_assignments (thread_id, agent_id, assignment_id, sequence, value, fingerprint, observed_at) VALUES (?1, 'agent-1', 'task-1', 1, '{}', 'f', 'o')", [&thread_id]).unwrap();
        }
        // What Node's coordinator left in agents.json for it, which this host carries as it was: the composer's draft,
        // the active thread, a delivery receipt and a delivered prompt's digest, beside the delegated thread's own receipt.
        {
            let path = dir.path().join("agents.json");
            let mut agents: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            let delivery = |thread: &str, draft: &str| json!({ "commandId": format!("command-{draft}"), "draftId": draft, "threadId": thread,
                "status": "delivered", "createdAt": "2026-11-26T10:00:00.000Z", "updatedAt": "2026-11-26T10:00:01.000Z" });
            let fields = agents.as_object_mut().unwrap();
            fields.insert("draft".into(), json!("Secret composer words"));
            fields.insert("draftThreadId".into(), json!(thread_id));
            fields.insert("draftRequestId".into(), json!("request-1"));
            fields.insert("composing".into(), json!(true));
            fields.insert("activeThreadId".into(), json!(thread_id));
            fields.insert("deliveries".into(), json!([delivery(&thread_id, "00000000-0000-4000-8000-0000000000e1"), delivery(child, "00000000-0000-4000-8000-0000000000e2")]));
            fields.insert("deliveredPromptDigests".into(), json!([{ "threadId": thread_id, "draftId": "00000000-0000-4000-8000-0000000000e1", "digest": "Secret digest" }]));
            std::fs::write(&path, serde_json::to_string(&agents).unwrap()).unwrap();
        }
        let codex = Arc::new(MockProviderAdapter::new("codex"));
        let mut providers = mock_providers();
        providers.insert("codex".into(), codex.clone());
        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, providers).unwrap();
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let preview = |id: &str| run(json!({ "type": "preview-delete-thread", "threadId": id }));

        let shell = preview(&thread_id).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        assert_eq!(shell["threadDeletePreview"], json!({ "threadId": thread_id, "kept": "not-settled", "worktree": null }));
        let shell = preview("00000000-0000-4000-8000-0000000000ff").await.unwrap();
        assert_eq!(shell["threadDeletePreview"]["kept"], "hidden", "a thread the host does not hold");
        let shell = run(json!({ "type": "delete-thread", "threadId": thread_id })).await.unwrap();
        assert_eq!(shell["error"], Value::Null, "Node's refusal words stay on the coordinator's own answer");
        assert!(shell["host"]["threads"].as_array().unwrap().iter().any(|t| t["id"] == thread_id.as_str()), "a thread not settled is kept");
        let refused = run(json!({ "type": "delete-thread", "threadId": thread_id, "confirmedItems": [{ "path": "a", "fileCount": -1 }] })).await.unwrap_err();
        assert_eq!(refused.code, HostErrorCode::InvalidRequest, "confirmations are read as Node's schema reads them");

        run(json!({ "type": "settle-thread", "threadId": thread_id })).await.unwrap();
        assert_eq!(preview(&thread_id).await.unwrap()["threadDeletePreview"]["kept"], Value::Null);
        // A thread Watcher watches is kept, as Node asks its Watcher hooks.
        let watched = thread_id.clone();
        coord.set_watched_threads(Arc::new(move || vec![watched.clone()]));
        assert_eq!(preview(&thread_id).await.unwrap()["threadDeletePreview"]["kept"], "watched");
        run(json!({ "type": "delete-thread", "threadId": thread_id })).await.unwrap();
        coord.set_watched_threads(Arc::new(Vec::new));

        let shell = run(json!({ "type": "delete-thread", "threadId": thread_id })).await.unwrap();
        assert_eq!(shell["notice"], "Deleted “Organized”.");
        assert_eq!(shell["error"], Value::Null);
        let threads = shell["host"]["threads"].as_array().unwrap();
        assert!(!threads.iter().any(|t| t["id"] == thread_id.as_str()));
        let delegated = threads.iter().find(|t| t["id"] == child).unwrap();
        assert!(delegated.get("delegatedBy").is_none(), "the thread it delegated to loses only the link");
        assert!(!shell["threadDrafts"].as_array().unwrap().iter().any(|d| d["threadId"] == thread_id.as_str()));
        assert_eq!(codex.forgotten(), std::slice::from_ref(&thread_id), "the thread's own provider forgets its alias");
        let shell = run(json!({ "type": "delete-thread", "threadId": thread_id })).await.unwrap();
        assert_eq!(shell["notice"], "Deleted “Organized”.", "one already gone changes nothing");
        assert_eq!(codex.forgotten().len(), 1);
        coord.shutdown().await;

        let workspace: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("workspace.json")).unwrap()).unwrap();
        assert_eq!(workspace["clearedThreadIds"], json!([thread_id]));
        let registry = std::fs::read_to_string(dir.path().join("threads.json")).unwrap();
        assert!(!registry.contains(&thread_id), "its alias record goes");
        let agents = std::fs::read_to_string(dir.path().join("agents.json")).unwrap();
        assert!(!agents.contains("Drafted"), "its draft goes");
        assert!(!agents.contains("Secret") && !agents.contains(&thread_id), "nothing of it stays in agents.json: {agents}");
        let agents: Value = serde_json::from_str(&agents).unwrap();
        assert_eq!((&agents["draft"], &agents["draftThreadId"], &agents["draftRequestId"], &agents["composing"]), (&json!(""), &Value::Null, &Value::Null, &json!(false)));
        assert_eq!(agents["activeThreadId"], Value::Null);
        assert_eq!(agents["deliveries"].as_array().unwrap().len(), 1, "the delegated thread keeps its own receipt");
        let store = ThreadStore::open(&dir.path().join("threads.sqlite")).unwrap();
        assert!(store.read_messages(&thread_id).unwrap().is_empty());
        assert!(store.read_activities(&thread_id).unwrap().is_empty());
        let threads_db = rusqlite::Connection::open(dir.path().join("threads.sqlite")).unwrap();
        let payload: String = threads_db.query_row("SELECT payload FROM events WHERE thread_id = ?1", [&thread_id], |row| row.get(0)).unwrap();
        assert!(!payload.contains("Secret") && payload.contains("\"redacted\":true"), "the event keeps only that it happened: {payload}");
        let hash: String = threads_db.query_row("SELECT identity_hash FROM activity_redactions", [], |row| row.get(0)).unwrap();
        assert_eq!(hash, crate::thread_clearing::activity_identity_hash(&thread_id, "a1"));
        let subagents = rusqlite::Connection::open(dir.path().join("subagents.sqlite")).unwrap();
        let rows: i64 = subagents.query_row("SELECT (SELECT COUNT(*) FROM subagent_rows) + (SELECT COUNT(*) FROM subagent_assignments)", [], |row| row.get(0)).unwrap();
        assert_eq!(rows, 0);
        let erased: i64 = subagents.query_row("SELECT COUNT(*) FROM subagent_redactions", [], |row| row.get(0)).unwrap();
        assert_eq!(erased, 2, "the agent and its assignment are remembered as erased");
        drop((store, threads_db, subagents));

        // A provider that still reports it brings nothing back (ADR-0140 decision 6). Its events and then the delegated
        // thread's go down one channel in order, so once the delegated thread's reply is published, the deleted one's
        // report was read before it.
        let mock = Arc::new(MockProviderAdapter::new("codex"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), mock.clone());
        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, providers).unwrap();
        coord.run_command(client.clone(), json!({ "type": "connect", "provider": "codex" }).as_object().unwrap().clone()).await.unwrap();
        let mut published = coord.subscribe();
        mock.complete_turn(&thread_id, "Back from the cleared list");
        mock.complete_turn(child, "Still here");
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Ok(CoordinatorBroadcast::Detail(detail)) = published.recv().await {
                    if detail.thread_id == child && detail.messages.iter().any(|m| m.text == "Still here") {
                        return;
                    }
                }
            }
        }).await.expect("the delegated thread's reply was never published");
        assert!(coord.detail(thread_id.clone()).await.unwrap().is_none());
        let shell = coord.shell(true).await.unwrap();
        assert!(!shell["host"]["threads"].as_array().unwrap().iter().any(|t| t["id"] == thread_id.as_str()));
        coord.shutdown().await;
        let store = ThreadStore::open(&dir.path().join("threads.sqlite")).unwrap();
        assert!(store.read_messages(&thread_id).unwrap().is_empty(), "nothing it reported reached the store");
    }

    /// What Node's outbox and deliveries still hold for a thread keeps it back from deleting after a switch from Node, as
    /// Node's clearing counts them (`clearFacts`, `pendingThreadWorkReason`): an outbox item, an unconfirmed delivery, and
    /// one set aside with its updates held. A delivery the user released and a delivered one hold nothing.
    #[tokio::test]
    async fn nodes_outbox_and_deliveries_keep_a_thread_back() {
        let dir = tempdir().unwrap();
        let (coord, client, project_id, outboxed) = organized_workspace(dir.path()).await;
        let ids = ["00000000-0000-4000-8000-0000000000c1", "00000000-0000-4000-8000-0000000000c2", "00000000-0000-4000-8000-0000000000c3", "00000000-0000-4000-8000-0000000000c4"];
        for id in ids {
            coord.run_command(client.clone(), json!({ "type": "create-thread", "threadId": id, "projectId": project_id, "title": "Held",
                "modelId": "native:codex:model:fixture-model", "workingCopy": "shared" }).as_object().unwrap().clone()).await.unwrap();
        }
        coord.run_command(client.clone(), json!({ "type": "settle-project", "projectId": project_id }).as_object().unwrap().clone()).await.unwrap();
        coord.shutdown().await;
        let [uncertain, set_aside, released, delivered] = ids;
        let path = dir.path().join("agents.json");
        let mut agents: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let delivery = |thread: &str, status: &str, extra: Value| {
            let mut item = json!({ "commandId": format!("command-{thread}"), "draftId": "00000000-0000-4000-8000-0000000000e1", "threadId": thread,
                "status": status, "createdAt": "2026-11-26T10:00:00.000Z", "updatedAt": "2026-11-26T10:00:01.000Z" });
            item.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            item
        };
        let fields = agents.as_object_mut().unwrap();
        fields.insert("outbox".into(), json!([{ "id": "o1", "type": "send", "threadId": outboxed }]));
        fields.insert("deliveries".into(), json!([
            delivery(uncertain, "uncertain", json!({})),
            delivery(set_aside, "delivered", json!({ "setAside": true })),
            delivery(released, "uncertain", json!({ "setAside": true, "updatesResumed": true })),
            delivery(delivered, "delivered", json!({})),
        ]));
        std::fs::write(&path, serde_json::to_string(&agents).unwrap()).unwrap();

        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, mock_providers()).unwrap();
        let kept = |id: String| {
            let coord = &coord;
            let client = client.clone();
            async move {
                coord.run_command(client, json!({ "type": "preview-delete-thread", "threadId": id }).as_object().unwrap().clone()).await.unwrap()["threadDeletePreview"]["kept"].clone()
            }
        };
        assert_eq!(kept(outboxed.clone()).await, "queued", "an outbox item");
        assert_eq!(kept(uncertain.into()).await, "queued", "an unconfirmed delivery");
        assert_eq!(kept(set_aside.into()).await, "queued", "set aside with its updates held");
        assert_eq!(kept(released.into()).await, Value::Null, "released by the user");
        assert_eq!(kept(delivered.into()).await, Value::Null, "delivered");
        coord.shutdown().await;
    }

    /// A workspace.json that still holds a cleared thread, as one saved mid-delete or by an older build can, is read as
    /// Node's workspace reads it: the thread and the pull requests it kept unlinked are dropped as it loads, and its
    /// creation record stays, as Node leaves the creations alone.
    #[tokio::test]
    async fn a_cleared_thread_is_dropped_as_the_workspace_loads() {
        let dir = tempdir().unwrap();
        let (coord, _client, project_id, thread_id) = organized_workspace(dir.path()).await;
        coord.shutdown().await;
        let path = dir.path().join("workspace.json");
        let mut workspace: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let other = "00000000-0000-4000-8000-0000000000aa";
        let fields = workspace.as_object_mut().unwrap();
        fields.insert("clearedThreadIds".into(), json!([thread_id]));
        fields.insert("creations".into(), json!([{ "threadId": thread_id, "projectId": project_id, "commandId": "c1", "phase": "started" }]));
        fields.insert("unlinkedPullRequests".into(), json!([{ "threadId": thread_id, "keys": ["github.com/o/r/1"] }, { "threadId": other, "keys": ["github.com/o/r/2"] }]));
        std::fs::write(&path, serde_json::to_string(&workspace).unwrap()).unwrap();

        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, mock_providers()).unwrap();
        let shell = coord.shell(true).await.unwrap();
        assert!(!shell["host"]["threads"].as_array().unwrap().iter().any(|t| t["id"] == thread_id.as_str()), "a cleared thread is not read back");
        assert!(coord.detail(thread_id.clone()).await.unwrap().is_none());
        // A save writes what was read.
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        coord.run_command(client, json!({ "type": "settle-project", "projectId": project_id }).as_object().unwrap().clone()).await.unwrap();
        coord.shutdown().await;
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(saved["snapshot"]["threads"].as_array().unwrap().is_empty());
        assert_eq!(saved["clearedThreadIds"], json!([thread_id]));
        assert_eq!(saved["unlinkedPullRequests"], json!([{ "threadId": other, "keys": ["github.com/o/r/2"] }]));
        assert_eq!(saved["creations"].as_array().unwrap().len(), 1, "Node leaves the creations as they are");
    }

    /// `load-earlier-messages` as Node answers it: this host sends a thread's whole history, so a thread it holds has
    /// nothing earlier to load and the answer is its state; one it does not hold is turned down in that state, and an ID
    /// Node's schema would refuse is refused.
    #[tokio::test]
    async fn loads_earlier_messages_as_node_does() {
        let dir = tempdir().unwrap();
        let (coord, client, _project_id, thread_id) = organized_workspace(dir.path()).await;
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let shell = run(json!({ "type": "load-earlier-messages", "threadId": "00000000-0000-4000-8000-0000000000ff" })).await.unwrap();
        assert_eq!(shell["error"], "This thread is not known to Sotto. Refresh and select it again.");
        assert_eq!(shell["notice"], shell["error"]);
        let shell = run(json!({ "type": "load-earlier-messages", "threadId": thread_id, "throughMessageId": "m1" })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        let refused = run(json!({ "type": "load-earlier-messages", "threadId": thread_id, "throughMessageId": "" })).await.unwrap_err();
        assert_eq!(refused.code, HostErrorCode::InvalidRequest);
        coord.shutdown().await;
    }

    /// Snooze as Node's `snooze-thread` (ADR-0175): every thread is published with `snoozedUntil`, the record is
    /// `agents.json`'s `threadSnoozes` and survives a restart, a time Node would not read is refused, and a thread that
    /// is not there is turned down in that answer alone.
    #[tokio::test]
    async fn snoozes_a_thread_as_node_does() {
        let dir = tempdir().unwrap();
        let (coord, client, _project_id, thread_id) = organized_workspace(dir.path()).await;
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());

        let shell = run(json!({ "type": "snooze-thread", "threadId": thread_id, "until": null })).await.unwrap();
        assert_eq!(shell["host"]["threads"][0]["snoozedUntil"], Value::Null);
        let later = "2099-01-01T09:00:00.000Z";
        let shell = run(json!({ "type": "snooze-thread", "threadId": thread_id, "until": later })).await.unwrap();
        assert_eq!(shell["host"]["threads"][0]["snoozedUntil"], later);
        assert_eq!(shell["error"], Value::Null);

        let refused = run(json!({ "type": "snooze-thread", "threadId": thread_id, "until": "2099-01-01T09:00:00+01:00" })).await.unwrap_err();
        assert_eq!(refused.code, HostErrorCode::InvalidRequest);
        let gone = run(json!({ "type": "snooze-thread", "threadId": "00000000-0000-4000-8000-0000000000ff", "until": later })).await.unwrap();
        assert_eq!(gone["error"], "That thread is unavailable. Nothing changed.");
        assert_eq!(coord.shell(true).await.unwrap()["error"], Value::Null, "the refusal is that answer's alone");
        coord.shutdown().await;

        let agents: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("agents.json")).unwrap()).unwrap();
        assert_eq!(agents["threadSnoozes"], json!({ thread_id.as_str(): later }));
        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, mock_providers()).unwrap();
        assert_eq!(coord.shell(true).await.unwrap()["host"]["threads"][0]["snoozedUntil"], later);
        let shell = coord.run_command(client.clone(), json!({ "type": "snooze-thread", "threadId": thread_id, "until": null }).as_object().unwrap().clone()).await.unwrap();
        assert_eq!(shell["host"]["threads"][0]["snoozedUntil"], Value::Null);
        coord.shutdown().await;
        let agents: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("agents.json")).unwrap()).unwrap();
        assert_eq!(agents["threadSnoozes"], json!({}));
    }

    /// A project and a thread on a mock provider the test can fail turns of.
    async fn failing_workspace(dir: &Path) -> (CoordinatorHandle, Arc<MockProviderAdapter>, ClientContext, String) {
        let project_dir = dir.join("project");
        std::fs::create_dir_all(&project_dir).unwrap();
        let mock = Arc::new(MockProviderAdapter::new("codex"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), mock.clone());
        let coord = CoordinatorHandle::spawn(dir.to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, providers).unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let shell = coord.run_command(client.clone(), json!({ "type": "create-project", "provider": "codex", "title": "Failing",
            "path": project_dir.to_string_lossy(), "useExisting": true }).as_object().unwrap().clone()).await.unwrap();
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let thread_id = "00000000-0000-4000-8000-00000000000d".to_string();
        coord.run_command(client.clone(), json!({ "type": "create-thread", "threadId": thread_id, "projectId": project_id, "title": "Failing",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "shared" }).as_object().unwrap().clone()).await.unwrap();
        (coord, mock, client, thread_id)
    }

    /// Sends a prompt and fails its turn, then waits until the host publishes the failure.
    async fn fail_a_turn(coord: &CoordinatorHandle, mock: &MockProviderAdapter, client: &ClientContext, thread_id: &str) -> Value {
        coord.run_command(client.clone(), json!({ "type": "manual-send", "threadId": thread_id, "text": "Hello" }).as_object().unwrap().clone()).await.unwrap();
        mock.fail_turn(thread_id);
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let thread = coord.shell(true).await.unwrap()["host"]["threads"][0].clone();
                if thread["status"] == "error" && thread["failureId"].is_string() {
                    return thread;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("the failure was never published")
    }

    async fn queued_followups(coord: &CoordinatorHandle) -> Vec<Value> {
        coord.shell(true).await.unwrap()["followups"].as_array().cloned().unwrap_or_default()
    }

    /// Waits until the host's queue and thread stand as `ready` says.
    async fn wait_for_queue(coord: &CoordinatorHandle, what: &str, ready: impl Fn(&[Value], &Value) -> bool) {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let shell = coord.shell(true).await.unwrap();
                let queue = shell["followups"].as_array().cloned().unwrap_or_default();
                if ready(&queue, &shell["host"]["threads"][0]) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.unwrap_or_else(|_| panic!("{what}"));
    }

    /// The follow-up queue as Node's (`followups.ts`, `pumpFollowups`): a prompt queued while a turn runs goes once the
    /// turn finishes, the head first; after a turn that failed the queue waits until Resume queue; an edit and an order
    /// are kept; what the queue turns down is turned down in the host's state; `followups.json` holds what was sent.
    #[tokio::test]
    async fn a_queued_follow_up_goes_after_its_turn_as_node_sends_it() {
        let dir = tempdir().unwrap();
        let (coord, mock, client, thread_id) = failing_workspace(dir.path()).await;
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        run(json!({ "type": "manual-send", "threadId": thread_id, "text": "First" })).await.unwrap();
        for text in ["Second", "Third"] {
            let shell = run(json!({ "type": "queue-followup", "threadId": thread_id, "draftId": Uuid::new_v4().to_string(), "text": text })).await.unwrap();
            assert_eq!(shell["error"], Value::Null);
        }
        let queue = queued_followups(&coord).await;
        let (second, third) = (queue[0]["id"].as_str().unwrap().to_string(), queue[1]["id"].as_str().unwrap().to_string());
        run(json!({ "type": "reorder-followups", "threadId": thread_id, "itemIds": [third, second] })).await.unwrap();
        run(json!({ "type": "edit-followup", "threadId": thread_id, "itemId": second, "text": "Second, edited" })).await.unwrap();
        let texts: Vec<Value> = queued_followups(&coord).await.iter().map(|item| item["text"].clone()).collect();
        assert_eq!(texts, [json!("Third"), json!("Second, edited")]);
        let refused = run(json!({ "type": "remove-followup", "threadId": thread_id, "itemId": Uuid::new_v4().to_string() })).await.unwrap();
        assert_eq!(refused["error"], "That follow-up is no longer queued.");
        let refused = run(json!({ "type": "queue-followup", "threadId": thread_id, "draftId": Uuid::new_v4().to_string(), "text": " " })).await.unwrap();
        assert_eq!(refused["error"], "There is no prompt to queue.");
        // What Node's schema refuses is refused, so followups.json holds only what Node reads back.
        let draft = || Uuid::new_v4().to_string();
        for unread in [json!({ "draftId": "not-a-draft" }), json!({ "draftId": draft(), "attachments": [{ "id": "never-staged" }] }),
            json!({ "draftId": draft(), "files": [{ "path": "/outside" }] }), json!({ "draftId": draft(), "files": [{ "path": "a b.txt" }] }),
            json!({ "draftId": draft(), "skills": [{ "name": "Only a name" }] }), json!({ "draftId": draft(), "text": "x".repeat(100_001) })] {
            let mut command = json!({ "type": "queue-followup", "threadId": thread_id, "text": "Refused" });
            command.as_object_mut().unwrap().extend(unread.as_object().unwrap().clone());
            assert_eq!(run(command.clone()).await.unwrap_err().code, HostErrorCode::InvalidRequest, "{command}");
        }
        assert_eq!(queued_followups(&coord).await.len(), 2);

        mock.complete_turn(&thread_id, "Done");
        wait_for_queue(&coord, "the head never went", |queue, thread| queue.len() == 1 && thread["status"] == "running").await;
        assert_eq!(queued_followups(&coord).await[0]["text"], "Second, edited");
        mock.fail_turn(&thread_id);
        wait_for_queue(&coord, "the queue never paused", |queue, _| queue.first().is_some_and(|item| item["status"] == "paused")).await;
        assert_eq!(queued_followups(&coord).await[0]["error"], QUEUE_UNREVIEWED);
        run(json!({ "type": "resume-followups", "threadId": thread_id })).await.unwrap();
        wait_for_queue(&coord, "the resumed prompt never went", |queue, thread| queue.is_empty() && thread["status"] == "running").await;
        coord.shutdown().await;

        let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("followups.json")).unwrap()).unwrap();
        assert_eq!(saved["items"], json!([]));
        assert_eq!(saved["receipts"].as_array().unwrap().len(), 2);
    }

    /// Sending, steering, stopping and compacting as Node routes and refuses them (`control.ts`): a Send to a running
    /// thread joins its queue, a queued follow-up steers into the running turn, a Stop pauses the queue for the user's
    /// review, and a steer with no turn to steer, or a compaction of a thread with no session, is turned down in the
    /// host's state.
    #[tokio::test]
    async fn prompts_steers_and_stops_go_as_node_routes_them() {
        let dir = tempdir().unwrap();
        let (coord, _mock, client, thread_id) = failing_workspace(dir.path()).await;
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let refused = run(json!({ "type": "compact-thread", "threadId": thread_id })).await.unwrap();
        assert_eq!(refused["error"], "Wait for this thread to finish and answer its requests before compacting.");
        let refused = run(json!({ "type": "steer", "threadId": thread_id, "draftId": Uuid::new_v4().to_string(), "text": "Steer" })).await.unwrap();
        assert_eq!(refused["error"], "There is no running turn to steer. Send or queue this prompt instead.");

        let refused = run(json!({ "type": "steer", "threadId": "00000000-0000-4000-8000-0000000000ff", "draftId": Uuid::new_v4().to_string(), "text": "Steer" })).await.unwrap();
        assert_eq!(refused["error"], NO_THREAD);

        let first = Uuid::new_v4().to_string();
        run(json!({ "type": "manual-send", "threadId": thread_id, "draftId": first, "text": "First" })).await.unwrap();
        // The same draft again, as a client retrying it, is not sent or queued a second time.
        let retried = run(json!({ "type": "manual-send", "threadId": thread_id, "draftId": first, "text": "First" })).await.unwrap();
        assert_eq!((retried["error"].clone(), retried["followups"].clone()), (Value::Null, json!([])));
        for text in ["Sent while it ran", "Steer me"] {
            let shell = run(json!({ "type": "manual-send", "threadId": thread_id, "draftId": Uuid::new_v4().to_string(), "text": text })).await.unwrap();
            assert_eq!(shell["error"], Value::Null);
        }
        let queue = queued_followups(&coord).await;
        assert_eq!(queue.iter().map(|item| item["text"].clone()).collect::<Vec<_>>(), [json!("Sent while it ran"), json!("Steer me")]);
        let steered = queue[1]["id"].as_str().unwrap().to_string();
        let shell = run(json!({ "type": "steer-followup", "threadId": thread_id, "itemId": steered })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        let queue = queued_followups(&coord).await;
        assert_eq!(queue.iter().map(|item| item["text"].clone()).collect::<Vec<_>>(), [json!("Sent while it ran")], "the steered one went");
        let again = run(json!({ "type": "steer-followup", "threadId": thread_id, "itemId": steered })).await.unwrap();
        assert_eq!(again["error"], Value::Null, "a repeated press is nothing to do");

        let shell = run(json!({ "type": "interrupt", "threadId": thread_id })).await.unwrap();
        assert_eq!(shell["error"], Value::Null);
        let queue = queued_followups(&coord).await;
        assert_eq!((queue[0]["status"].clone(), queue[0]["error"].clone()), (json!("paused"), json!(QUEUE_INTERRUPTED)));
        coord.shutdown().await;
    }

    /// Making a project and changing a thread's settings as Node checks them (`create-project`, `configure-thread`): a
    /// folder already there is refused unless the command says to use it, one gone or a relative path is refused, the
    /// folder of a project already open opens that project, and a new folder is made; a change with nothing in it, an
    /// effort or speed the model does not offer, or a mode a client may not grant is refused in the host's state.
    /// A Claude long-context variant resolves to its base model, as Node's `resolveModel` resolves it; other providers'
    /// and unknown IDs resolve to nothing.
    #[test]
    fn a_long_context_variant_resolves_to_its_base_model() {
        let model = |id: &str| AgentModel { id: id.into(), name: id.into(), provider: "Claude Code".into(), provider_id: "claude".into(), ready: true,
            default_reasoning_effort: None, reasoning_efforts: None, runtime_modes: None, provider_modes: None, supports_images: None };
        let models = vec![model("native:claude:model:opus"), model("native:codex:model:gpt")];
        assert_eq!(resolve_model(&models, "native:claude:model:opus[1m]").map(|m| m.id.as_str()), Some("native:claude:model:opus"));
        assert_eq!(resolve_model(&models, "native:claude:model:opus[1M]").map(|m| m.id.as_str()), Some("native:claude:model:opus"));
        assert!(resolve_model(&models, "native:codex:model:gpt[1m]").is_none());
        assert!(resolve_model(&models, "native:claude:model:[1m]").is_none());
        assert!(resolve_model(&models, "native:claude:model:sonnet").is_none());

        // Legacy unencoded public model IDs still match percent-encoded catalog entries (and side_writing_effort).
        let encoded_models = vec![
            AgentModel {
                id: public_provider_entity_id("opencode", "model", "opencode/big-pickle"),
                reasoning_efforts: Some(vec!["low".into(), "high".into()]),
                ..model("opencode")
            },
            AgentModel {
                id: public_provider_entity_id("cursor", "model", "gpt-5[reasoning=high]"),
                ..model("cursor")
            },
        ];
        assert_eq!(
            resolve_model(&encoded_models, "native:opencode:model:opencode/big-pickle").map(|m| m.id.as_str()),
            Some("native:opencode:model:opencode%2Fbig-pickle")
        );
        assert_eq!(
            crate::side_writing::side_writing_effort(&encoded_models, "native:opencode:model:opencode/big-pickle").as_deref(),
            Some("low")
        );
        assert_eq!(
            resolve_model(&encoded_models, "native:cursor:model:gpt-5[reasoning=high]").map(|m| m.id.as_str()),
            Some("native:cursor:model:gpt-5%5Breasoning%3Dhigh%5D")
        );
    }

    /// A folder made for a project whose Git did not start is taken back as far as it was made, and kept when something
    /// else is in it, as Node's `undo` does.
    #[test]
    fn a_made_folder_is_taken_back_only_as_far_as_it_was_made() {
        let dir = tempdir().unwrap();
        let deep = dir.path().join("a").join("b");
        let first = make_folder(&deep).unwrap().expect("both folders were made");
        assert_eq!(first, dir.path().join("a"));
        std::fs::create_dir_all(deep.join(".git")).unwrap();
        assert!(take_back_folder(&deep, &first));
        assert!(!dir.path().join("a").exists() && dir.path().exists());
        let kept = dir.path().join("kept");
        let first = make_folder(&kept).unwrap().unwrap();
        std::fs::write(kept.join("user.txt"), "theirs").unwrap();
        assert!(!take_back_folder(&kept, &first));
        assert!(kept.join("user.txt").exists());
        assert_eq!(make_folder(&kept).unwrap(), None, "a folder already there was not made");
        assert_eq!(resolved_path(&dir.path().join("x").join("..").join("kept")), resolved_path(&kept));
    }

    /// Windows device names, as Node's pattern reads them.
    #[test]
    fn device_names_are_found_as_node_finds_them() {
        for name in ["con", "CON", "con .txt", "nul.md", "com1", "LPT9", "com¹", "lpt³.log"] {
            assert!(reserved_device_name(name), "{name}");
        }
        for name in ["console", "com10", "comx", "lpt", "con x", "aux-notes"] {
            assert!(!reserved_device_name(name), "{name}");
        }
    }

    #[tokio::test]
    async fn projects_and_thread_settings_are_checked_as_node_checks_them() {
        let dir = tempdir().unwrap();
        let (coord, _mock, client, thread_id) = failing_workspace(dir.path()).await;
        let run = |client: ClientContext, command: Value| coord.run_command(client, command.as_object().unwrap().clone());
        let project = |path: &Path, use_existing: Option<bool>| {
            let mut command = json!({ "type": "create-project", "provider": "codex", "title": "Probe", "path": path.to_string_lossy() });
            if let Some(use_existing) = use_existing {
                command["useExisting"] = json!(use_existing);
            }
            command
        };
        let existing = dir.path().join("project");
        let refused = run(client.clone(), project(&existing, None)).await.unwrap();
        assert!(refused["error"].as_str().unwrap().starts_with("That folder already exists. Nothing was added."));
        let refused = run(client.clone(), project(Path::new("relative"), Some(true))).await.unwrap();
        assert_eq!(refused["error"], "Choose an absolute project folder or configure a default projects directory.");
        let refused = run(client.clone(), project(&dir.path().join("gone"), Some(true))).await.unwrap();
        assert_eq!(refused["error"], "That folder no longer exists. Nothing was added. Choose another folder.");
        let opened = run(client.clone(), project(&existing, Some(true))).await.unwrap();
        assert_eq!((opened["error"].clone(), opened["host"]["projects"].as_array().unwrap().len()), (Value::Null, 1));
        assert_eq!(opened["notice"], "Opened Failing.");
        let fresh = dir.path().join("fresh");
        let made = run(client.clone(), project(&fresh, None)).await.unwrap();
        assert_eq!((made["error"].clone(), made["host"]["projects"].as_array().unwrap().len()), (Value::Null, 2));
        assert!(fresh.is_dir(), "the new project's folder was made");

        let configure = |extra: Value| {
            let mut command = json!({ "type": "configure-thread", "threadId": thread_id });
            command.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            command
        };
        // A change naming nothing, or a setting of another shape, is refused as Node's schema refuses it.
        for extra in [json!({}), json!({ "modelId": null }), json!({ "speed": "warp" })] {
            assert_eq!(run(client.clone(), configure(extra)).await.unwrap_err().code, HostErrorCode::InvalidRequest);
        }
        for (extra, words) in [
            (json!({ "reasoningEffort": "medium" }), "That reasoning level is not supported by this model."),
            (json!({ "speed": "fast" }), "This model does not offer fast mode."),
            (json!({ "runtimeMode": "no-such-mode" }), "That permission mode is not supported by this provider."),
        ] {
            assert_eq!(run(client.clone(), configure(extra)).await.unwrap()["error"], words);
        }
        let phone = ClientContext { client_id: "phone".into(), user: "Phone".into(), may_answer: false };
        // A grant from a client that may not answer is refused before the coordinator reads it, as Node's socket server refuses it.
        let refused = run(phone, configure(json!({ "runtimeMode": "full-access" }))).await.unwrap_err();
        assert_eq!(refused.code, HostErrorCode::Forbidden);
        let changed = run(client.clone(), configure(json!({ "reasoningEffort": "high" }))).await.unwrap();
        assert_eq!((changed["error"].clone(), changed["host"]["threads"][0]["reasoningEffort"].clone()), (Value::Null, json!("high")));
        assert_eq!(changed["notice"], "Thread settings saved.");
        let unknown = run(client.clone(), json!({ "type": "create-project", "provider": "nobody", "title": "Probe", "path": fresh.to_string_lossy() })).await.unwrap_err();
        assert_eq!(unknown.code, HostErrorCode::InvalidRequest);
        coord.shutdown().await;
    }

    /// A Watcher whose own thread is this one.
    fn watcher_on(dir: &Path, thread_id: &str) -> crate::watcher::WatcherMaster {
        let host_id = "00000000-0000-4000-8000-000000000001";
        let mut watcher = crate::watcher::WatcherMaster::new(dir, host_id, false);
        watcher.records.update(|record| {
            record.current = Some(crate::watcher::WatcherIdentity {
                target: crate::watcher::WatcherThreadTarget::new(host_id, thread_id),
                project_id: "watcher".into(), provider: "codex".into(), creation_operation_id: Uuid::new_v4().to_string(), created_at: now_iso(),
            });
            Ok(())
        }).unwrap();
        watcher
    }

    /// A permission mode the session would not follow is refused whole (#2973): the thread keeps its mode and everything else
    /// the command named, and Watcher's own thread is not reported changed either. A thread with no session takes any.
    #[tokio::test]
    async fn a_mode_the_session_would_not_follow_is_refused_whole() {
        let dir = tempdir().unwrap();
        let (coord, mock, client, thread_id) = failing_workspace(dir.path()).await;
        let configure = |extra: Value| {
            let mut command = json!({ "type": "configure-thread", "threadId": thread_id });
            command.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            coord.run_command(client.clone(), command.as_object().unwrap().clone())
        };
        let widened = configure(json!({ "runtimeMode": "full-access" })).await.unwrap();
        assert_eq!((&widened["error"], &widened["host"]["threads"][0]["runtimeMode"]), (&Value::Null, &json!("full-access")));
        fail_a_turn(&coord, &mock, &client, &thread_id).await;

        let effort = coord.shell(true).await.unwrap()["host"]["threads"][0]["reasoningEffort"].clone();
        let refused = configure(json!({ "runtimeMode": "approval-required", "reasoningEffort": "high" })).await.unwrap();
        assert_eq!(refused["error"], "Codex’s permission mode can’t change on this host once a thread has started. Nothing was changed. A host set to Node follows the modes it offers.");
        let thread = &refused["host"]["threads"][0];
        assert_eq!((&thread["runtimeMode"], &thread["reasoningEffort"]), (&json!("full-access"), &effort));
        assert_ne!(effort, "high");

        let mut watcher = watcher_on(dir.path(), &thread_id);
        let told = watcher.set_permission(&json!({ "runtimeMode": "approval-required" }), &coord, None).await;
        assert_eq!((&told["code"], &watcher.records.view().last_runtime_mode), (&json!("PROVIDER_UNAVAILABLE"), &None));

        // The mode it has, named beside an effort, is no change of mode.
        let changed = configure(json!({ "runtimeMode": "full-access", "reasoningEffort": "high" })).await.unwrap();
        assert_eq!((&changed["error"], &changed["host"]["threads"][0]["reasoningEffort"]), (&Value::Null, &json!("high")));
        coord.shutdown().await;
    }

    /// A change of mode is measured from what the thread runs in, which where it has no saved mode is its session's own.
    #[tokio::test]
    async fn choosing_the_mode_a_session_already_runs_in_is_no_change() {
        let dir = tempdir().unwrap();
        let (coord, mock, client, thread_id) = failing_workspace(dir.path()).await;
        mock.answer_session_mode(SessionMode::Keeps { runs_in: Some("approval-required".into()), instead: crate::provider::MODE_IN_A_NEW_THREAD });
        let choose = |mode: &str| coord.run_command(client.clone(), json!({ "type": "configure-thread", "threadId": thread_id, "runtimeMode": mode }).as_object().unwrap().clone());

        let refused = choose("full-access").await.unwrap();
        assert_eq!(refused["error"], "Codex’s permission mode can’t change on this host once a thread has started. Nothing was changed. Start a new thread in the mode you want.");
        assert_eq!(refused["host"]["threads"][0]["runtimeMode"], Value::Null);
        let chosen = choose("approval-required").await.unwrap();
        assert_eq!((&chosen["error"], &chosen["host"]["threads"][0]["runtimeMode"]), (&Value::Null, &json!("approval-required")));
        coord.shutdown().await;
    }

    /// A Devin thread shows the runtime mode its own setting allows, whatever else a command names, and its sends carry the
    /// setting it shows to the adapter, which sets that mode on Devin's session before the prompt (#2973, ADR-0022).
    #[tokio::test]
    async fn a_devin_thread_shows_and_sends_the_setting_it_was_given() {
        use crate::providers::acp::{AcpAdapter, AcpAdapterConfig, AcpFlavor};
        let dir = tempdir().unwrap();
        let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeDevinAgent.mjs");
        let mut config = AcpAdapterConfig::fake(AcpFlavor::Devin, dir.path().to_path_buf(), fake.into());
        config.request_timeout_ms = 30_000;
        let devin = Arc::new(AcpAdapter::new(config));
        let providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = [("devin".to_string(), devin as Arc<dyn ProviderAdapter>)].into();
        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), true, providers).unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        run(json!({ "type": "connect", "provider": "devin" })).await.unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let shell = run(json!({ "type": "create-project", "provider": "devin", "title": "Repo", "path": project.to_string_lossy(), "useExisting": true })).await.unwrap();
        let thread_id = "00000000-0000-4000-8000-000000000020";
        let shown = |shell: &Value| {
            let thread = shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == thread_id).cloned().unwrap_or_else(|| panic!("{}", shell["error"]));
            (thread["providerMode"].clone(), thread["runtimeMode"].clone())
        };
        let made = run(json!({ "type": "create-thread", "threadId": thread_id, "projectId": shell["host"]["projects"][0]["id"], "title": "Devin",
            "modelId": public_provider_entity_id("devin", "model", "fixture-model"), "workingCopy": "shared",
            "runtimeMode": "approval-required", "providerMode": "bypass" })).await.unwrap();
        assert_eq!(shown(&made), (json!("bypass"), json!("full-access")), "a thread that runs in Bypass permissions showed less");

        let configure = |mode: &str| run(json!({ "type": "configure-thread", "threadId": thread_id, "providerMode": mode }));
        let narrowed = configure("plan").await.unwrap();
        assert_eq!((&narrowed["error"], shown(&narrowed)), (&Value::Null, (json!("plan"), json!("approval-required"))));
        let widened = configure("bypass").await.unwrap();
        assert_eq!((&widened["error"], shown(&widened)), (&Value::Null, (json!("bypass"), json!("full-access"))));
        let sent = run(json!({ "type": "manual-send", "threadId": thread_id, "text": "Hello" })).await.unwrap();
        assert_eq!(sent["error"], Value::Null);
        let modes = || {
            std::fs::read_to_string(dir.path().join("requests.jsonl")).unwrap_or_default().lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .filter(|frame| frame["method"] == "session/set_config_option" && frame["params"]["configId"] == "mode")
                .map(|frame| frame["params"]["value"].clone())
                .collect::<Vec<_>>()
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            while modes().is_empty() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await.expect("no mode was set on Devin's session");
        assert_eq!(modes(), [json!("bypass")], "the send did not carry the setting the thread shows");
        coord.shutdown().await;
    }

    /// A host on the fake Devin, whose data folder is the host's own, not yet connected.
    fn devin_host(dir: &Path) -> CoordinatorHandle {
        use crate::providers::acp::{AcpAdapter, AcpAdapterConfig, AcpFlavor};
        let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeDevinAgent.mjs");
        let mut config = AcpAdapterConfig::fake(AcpFlavor::Devin, dir.to_path_buf(), fake.into());
        config.request_timeout_ms = 30_000;
        let devin = Arc::new(AcpAdapter::new(config));
        let providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = [("devin".to_string(), devin as Arc<dyn ProviderAdapter>)].into();
        CoordinatorHandle::spawn(dir.to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), true, providers).unwrap()
    }

    /// A Devin thread shows the runtime mode of the setting it runs in, before Devin's catalog is loaded too: the setting's
    /// own where it names one, whatever runtime mode the command also named, and Ask first's where it names none. A thread
    /// made with no model is Devin's by its project, and shows the same.
    #[tokio::test]
    async fn a_devin_thread_shows_the_setting_it_runs_in_before_devin_connects() {
        let dir = tempdir().unwrap();
        let coord = devin_host(dir.path());
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let project = dir.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let shell = run(json!({ "type": "create-project", "provider": "devin", "title": "Repo", "path": project.to_string_lossy(), "useExisting": true })).await.unwrap();
        let project_id = shell["host"]["projects"][0]["id"].clone();
        assert!(project_id.is_string(), "{}", shell["error"]);
        let model = public_provider_entity_id("devin", "model", "fixture-model");
        for (thread_id, given, shown) in [
            ("00000000-0000-4000-8000-000000000021", json!({ "modelId": model, "runtimeMode": "approval-required", "providerMode": "bypass" }), json!("full-access")),
            ("00000000-0000-4000-8000-000000000022", json!({ "modelId": model, "runtimeMode": "full-access" }), json!("approval-required")),
            ("00000000-0000-4000-8000-000000000024", json!({ "runtimeMode": "approval-required", "providerMode": "bypass" }), json!("full-access")),
            ("00000000-0000-4000-8000-000000000025", json!({ "runtimeMode": "full-access" }), json!("approval-required")),
        ] {
            let mut command = json!({ "type": "create-thread", "threadId": thread_id, "projectId": project_id, "title": "Devin", "workingCopy": "shared" });
            command.as_object_mut().unwrap().extend(given.as_object().unwrap().clone());
            let made = run(command).await.unwrap();
            let thread = made["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == thread_id).cloned().unwrap_or_else(|| panic!("{}", made["error"]));
            assert_eq!(thread["runtimeMode"], shown, "{given}");
        }
        coord.shutdown().await;
    }

    /// A settings change the provider took but the host could not save is not reported saved.
    #[tokio::test]
    async fn a_settings_change_the_host_cannot_save_is_not_reported_saved() {
        let dir = tempdir().unwrap();
        let coord = devin_host(dir.path());
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        run(json!({ "type": "connect", "provider": "devin" })).await.unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let shell = run(json!({ "type": "create-project", "provider": "devin", "title": "Repo", "path": project.to_string_lossy(), "useExisting": true })).await.unwrap();
        let thread_id = "00000000-0000-4000-8000-000000000023";
        run(json!({ "type": "create-thread", "threadId": thread_id, "projectId": shell["host"]["projects"][0]["id"], "title": "Devin",
            "modelId": public_provider_entity_id("devin", "model", "fixture-model"), "workingCopy": "shared", "providerMode": "bypass" })).await.unwrap();
        let workspace = dir.path().join("workspace.json");
        std::fs::remove_file(&workspace).unwrap();
        std::fs::create_dir(&workspace).unwrap();
        let changed = run(json!({ "type": "configure-thread", "threadId": thread_id, "providerMode": "plan" })).await.unwrap();
        assert_eq!(changed["error"], SETTINGS_NOT_SAVED);
        assert_ne!(changed["notice"], "Thread settings saved.");
        std::fs::remove_dir(&workspace).unwrap();
        coord.shutdown().await;
    }

    const CODEX_THREAD: &str = "00000000-0000-4000-8000-000000000010";

    /// A host on the fake Codex, whose data folder is the host's own.
    fn codex_host(dir: &Path) -> CoordinatorHandle {
        use crate::providers::codex::{CodexAdapter, CodexAdapterConfig};
        std::fs::write(dir.join("script.json"), json!({ "reply": "Done" }).to_string()).unwrap();
        let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeCodexAppServer.mjs");
        let codex = Arc::new(CodexAdapter::new(CodexAdapterConfig::fake(dir.to_path_buf(), fake.into())));
        let providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = [("codex".to_string(), codex as Arc<dyn ProviderAdapter>)].into();
        CoordinatorHandle::spawn(dir.to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), true, providers).unwrap()
    }

    async fn codex_command(coord: &CoordinatorHandle, may_answer: bool, command: Value) -> Value {
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer };
        coord.run_command(client, command.as_object().unwrap().clone()).await.unwrap()
    }

    /// Connects the host's Codex, and gives a thread in full access there, once it has had its first turn.
    async fn full_access_codex_thread(dir: &Path) -> CoordinatorHandle {
        let coord = codex_host(dir);
        codex_command(&coord, true, json!({ "type": "connect", "provider": "codex" })).await;
        let shell = codex_command(&coord, true, json!({ "type": "create-project", "title": "Repo", "path": dir.to_string_lossy(), "useExisting": true })).await;
        codex_command(&coord, true, json!({ "type": "create-thread", "threadId": CODEX_THREAD, "projectId": shell["host"]["projects"][0]["id"], "title": "Source",
            "modelId": shell["host"]["models"][0]["id"], "workingCopy": "shared", "runtimeMode": "full-access" })).await;
        codex_turn(&coord).await;
        coord
    }

    async fn codex_turn(coord: &CoordinatorHandle) {
        let sent = codex_command(coord, true, json!({ "type": "manual-send", "threadId": CODEX_THREAD, "text": "Hello" })).await;
        assert_eq!(sent["error"], Value::Null);
        tokio::time::timeout(Duration::from_secs(30), async {
            while coord.shell(true).await.unwrap()["host"]["threads"][0]["status"] != "idle" {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("the turn never ended");
    }

    /// The approval policy and sandbox Codex was last told by this method.
    fn codex_told(dir: &Path, method: &str) -> Value {
        let requests = std::fs::read_to_string(dir.join("requests.jsonl")).unwrap();
        let last = requests.lines().rev().map(|line| serde_json::from_str::<Value>(line).unwrap()).find(|request| request["method"] == method).unwrap();
        json!([last["params"]["approvalPolicy"], last["params"]["sandbox"]])
    }

    /// A fork runs in its own choice, which is the one its client was allowed: one that names none, from a client that may
    /// not answer, asks for approval though its source runs in full access.
    #[tokio::test]
    async fn a_fork_that_names_no_mode_asks_for_approval_whatever_its_source_runs_in() {
        let dir = tempdir().unwrap();
        let coord = full_access_codex_thread(dir.path()).await;
        assert_eq!(codex_told(dir.path(), "thread/start"), json!(["never", "danger-full-access"]));
        let reply = coord.detail(CODEX_THREAD.into()).await.unwrap().unwrap().messages.last().unwrap().id.clone();
        let fork = "00000000-0000-4000-8000-000000000011";
        let shell = codex_command(&coord, false, json!({ "type": "fork-thread", "threadId": CODEX_THREAD, "messageId": reply, "newThreadId": fork })).await;
        let forked = shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == fork).unwrap_or_else(|| panic!("{}", shell["error"]));
        assert_eq!((&forked["startedFrom"]["route"], &forked["runtimeMode"]), (&json!("fork"), &Value::Null));
        assert_eq!(codex_told(dir.path(), "thread/fork"), json!(["untrusted", "read-only"]));
        coord.shutdown().await;
    }

    /// A started Codex thread takes another mode once Codex confirms it, whatever its record and its thread show, and its next
    /// turn runs in it. One Codex does not confirm is refused, and the thread goes on showing the mode it had.
    #[tokio::test]
    async fn a_started_codex_thread_takes_another_mode_once_codex_confirms_it() {
        let dir = tempdir().unwrap();
        let mut coord = full_access_codex_thread(dir.path()).await;
        let choose = async |coord: &CoordinatorHandle, mode: &str| {
            let shell = codex_command(coord, true, json!({ "type": "configure-thread", "threadId": CODEX_THREAD, "runtimeMode": mode, "reasoningEffort": "high" })).await;
            (shell["error"].clone(), shell["host"]["threads"][0]["runtimeMode"].clone())
        };
        assert_eq!(choose(&coord, "approval-required").await, (Value::Null, json!("approval-required")));
        assert_eq!(codex_told(dir.path(), "thread/resume"), json!(["untrusted", "read-only"]));
        codex_turn(&coord).await;
        assert_eq!(codex_told(dir.path(), "turn/start"), json!(["untrusted", null]));

        std::fs::write(dir.path().join("script.json"), json!({ "reply": "Done", "threadResumeSettings": { "sandbox": { "type": "dangerFullAccess" } } }).to_string()).unwrap();
        let unconfirmed = json!("Codex did not confirm this change, so this thread keeps the settings it shows. Its conversation is kept, but a command it left running may have stopped. Choose the settings again to retry.");
        assert_eq!(choose(&coord, "auto-accept-edits").await, (unconfirmed, json!("approval-required")));

        for record in ["approval-required", "full-access"] {
            coord.shutdown().await;
            let path = dir.path().join("codex-threads.json");
            let mut records: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            records.as_object_mut().unwrap().values_mut().for_each(|thread| thread["runtimeMode"] = json!(record));
            std::fs::write(&path, records.to_string()).unwrap();
            coord = codex_host(dir.path());
            codex_command(&coord, true, json!({ "type": "connect", "provider": "codex" })).await;
            assert_eq!(choose(&coord, "full-access").await, (Value::Null, json!("full-access")), "{record}");
            codex_turn(&coord).await;
            assert_eq!(codex_told(dir.path(), "thread/resume"), json!(["never", "danger-full-access"]), "{record}");
            assert_eq!(codex_told(dir.path(), "turn/start"), json!(["never", null]), "{record}");
            assert_eq!(choose(&coord, "approval-required").await, (Value::Null, json!("approval-required")), "{record}");
        }
        coord.shutdown().await;
    }

    /// A thread's session is its current provider's, whichever provider's model a change names, so a thread Sotto never saw
    /// start still cannot leave the provider that made it one. The provider it goes to is asked of its own.
    #[tokio::test]
    async fn a_thread_cannot_leave_a_provider_that_made_it_a_session() {
        let dir = tempdir().unwrap();
        let (codex, grok) = (Arc::new(MockProviderAdapter::new("codex")), Arc::new(MockProviderAdapter::new("grok")));
        let providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = [("codex".to_string(), codex.clone() as Arc<dyn ProviderAdapter>), ("grok".into(), grok.clone())].into();
        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, providers).unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let shell = run(json!({ "type": "create-project", "provider": "codex", "title": "Moving", "path": dir.path().to_string_lossy(), "useExisting": true })).await.unwrap();
        let thread_id = "00000000-0000-4000-8000-00000000000e";
        run(json!({ "type": "create-thread", "threadId": thread_id, "projectId": shell["host"]["projects"][0]["id"], "title": "Moving",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "shared", "runtimeMode": "approval-required" })).await.unwrap();

        let kept = || SessionMode::Keeps { runs_in: None, instead: crate::provider::MODE_IN_A_NEW_THREAD };
        for (codexs, groks, error, provider, mode) in [
            (kept(), SessionMode::NoSession, json!("Choose a model from this thread provider. Existing sessions cannot move between providers."), "codex", "approval-required"),
            (SessionMode::Follows, SessionMode::NoSession, json!("Choose a model from this thread provider. Existing sessions cannot move between providers."), "codex", "approval-required"),
            (SessionMode::NoSession, kept(), json!("Grok Build’s permission mode can’t change on this host once a thread has started. Nothing was changed. Start a new thread in the mode you want."), "codex", "approval-required"),
            (SessionMode::NoSession, SessionMode::NoSession, Value::Null, "grok", "full-access"),
        ] {
            codex.answer_session_mode(codexs);
            grok.answer_session_mode(groks);
            let shell = run(json!({ "type": "configure-thread", "threadId": thread_id, "modelId": "native:grok:model:fixture-model", "runtimeMode": "full-access" })).await.unwrap();
            let thread = &shell["host"]["threads"][0];
            assert_eq!((&shell["error"], &thread["providerId"], &thread["runtimeMode"]), (&error, &json!(provider), &json!(mode)));
        }
        coord.shutdown().await;
    }

    /// Thread drafts as Node keeps them: a socket client's save is kept in `agents.json` and shown to every client, a
    /// save refused is said in its own answer alone, a draft survives a restart, the draft goes once its revision is
    /// queued as a prompt, and there is never a recovered draft to use.
    #[tokio::test]
    async fn a_thread_draft_is_kept_until_it_goes_as_a_prompt() {
        let dir = tempdir().unwrap();
        let (coord, _mock, client, thread_id) = failing_workspace(dir.path()).await;
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let (first, second) = (Uuid::new_v4().to_string(), Uuid::new_v4().to_string());
        let shell = run(json!({ "type": "save-thread-draft", "threadId": thread_id, "draftId": first, "text": "Half a thought" })).await.unwrap();
        assert_eq!((shell["error"].clone(), shell["threadDrafts"][0]["text"].clone()), (Value::Null, json!("Half a thought")));
        let shell = run(json!({ "type": "save-thread-draft", "threadId": thread_id, "draftId": second, "text": "A whole thought" })).await.unwrap();
        assert_eq!(shell["obsoleteDrafts"][0]["draftId"], first.as_str());
        let late = run(json!({ "type": "save-thread-draft", "threadId": thread_id, "draftId": first, "text": "Half a thought" })).await.unwrap();
        assert_eq!(late["error"], "This draft revision was cleared or replaced. Your newer draft was kept.");
        let lost = run(json!({ "type": "save-thread-draft", "threadId": thread_id, "draftId": second, "text": "A whole thought",
            "attachments": [{ "id": "never-staged" }] })).await.unwrap();
        assert!(lost["error"].as_str().unwrap().starts_with("An image in this draft is no longer kept"));
        assert_eq!(coord.shell(true).await.unwrap()["error"], Value::Null, "a draft's refusal is its own answer's alone");
        coord.shutdown().await;

        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, mock_providers()).unwrap();
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        assert_eq!(coord.shell(true).await.unwrap()["threadDrafts"][0]["draftId"], second.as_str(), "the draft survived the restart");
        let refused = run(json!({ "type": "recover-draft", "threadId": thread_id })).await.unwrap();
        assert_eq!(refused["error"], "There is no unbound recovered draft to use.");
        run(json!({ "type": "queue-followup", "threadId": thread_id, "draftId": second, "text": "A whole thought" })).await.unwrap();
        assert_eq!(coord.shell(true).await.unwrap()["threadDrafts"], json!([]), "queued, the revision is no draft");
        coord.shutdown().await;
    }

    /// A turn running when the host stopped is over once it starts again: the thread takes a Send as a new turn rather
    /// than queuing it behind a turn no provider holds.
    #[tokio::test]
    async fn a_turn_left_running_by_a_stop_is_interrupted_at_start() {
        let dir = tempdir().unwrap();
        let (coord, _mock, client, thread_id) = failing_workspace(dir.path()).await;
        coord.run_command(client.clone(), json!({ "type": "manual-send", "threadId": thread_id, "text": "Cut off" }).as_object().unwrap().clone()).await.unwrap();
        assert_eq!(coord.shell(true).await.unwrap()["host"]["threads"][0]["status"], "running");
        coord.shutdown().await;

        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, mock_providers()).unwrap();
        let thread = coord.shell(true).await.unwrap()["host"]["threads"][0].clone();
        assert_eq!((thread["status"].clone(), thread["lastTurn"]["status"].clone()), (json!("idle"), json!("interrupted")));
        let shell = coord.run_command(client.clone(), json!({ "type": "manual-send", "threadId": thread_id, "text": "Again" }).as_object().unwrap().clone()).await.unwrap();
        assert_eq!(shell["followups"], json!([]), "the Send went as a turn of its own");
        coord.shutdown().await;
    }

    /// Failures seen as Node's `FailuresSeen` (ADR-0092): a failed thread is named and unseen until a client that
    /// shows it observes it; a desktop behind another app observes without showing; the mark is `agents.json`'s
    /// `failuresSeen` and survives a restart; a seen failure no longer wakes a snooze.
    #[tokio::test]
    async fn a_failure_is_seen_once_a_client_shows_its_thread() {
        let dir = tempdir().unwrap();
        let (coord, mock, client, thread_id) = failing_workspace(dir.path()).await;
        let later = "2099-01-01T09:00:00.000Z";
        let thread = fail_a_turn(&coord, &mock, &client, &thread_id).await;
        assert!(thread.get("failureSeen").is_none());
        let failure = thread["failureId"].clone();

        coord.observe(Observer::Connection("behind".into()), vec![thread_id.clone()], false).await.unwrap();
        assert!(coord.shell(true).await.unwrap()["host"]["threads"][0].get("failureSeen").is_none(), "a window behind another app shows nothing");
        coord.observe(Observer::Connection("front".into()), vec![thread_id.clone()], true).await.unwrap();
        let thread = coord.shell(true).await.unwrap()["host"]["threads"][0].clone();
        assert_eq!(thread["failureSeen"], true);
        assert_eq!(thread["failureId"], failure);

        // Seen, the failure no longer needs the user, so a snooze holds.
        let shell = coord.run_command(client.clone(), json!({ "type": "snooze-thread", "threadId": thread_id, "until": later }).as_object().unwrap().clone()).await.unwrap();
        assert_eq!(shell["host"]["threads"][0]["snoozedUntil"], later);
        coord.forget_observer(Observer::Connection("front".into()));
        coord.shutdown().await;

        let agents: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("agents.json")).unwrap()).unwrap();
        assert_eq!(agents["failuresSeen"][0]["threadId"], thread_id.as_str());
        assert_eq!(agents["failuresSeen"][0]["failure"], failure);
        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, mock_providers()).unwrap();
        let thread = coord.shell(true).await.unwrap()["host"]["threads"][0].clone();
        assert_eq!((thread["failureSeen"].clone(), thread["failureId"].clone()), (json!(true), failure));
        coord.shutdown().await;
    }

    /// Dismiss all, as Node's `dismiss-failures`: a thread is seen only while it stands in the failure its row showed,
    /// and a list Node's schema would refuse is refused.
    #[tokio::test]
    async fn dismiss_all_sees_the_failures_its_rows_showed() {
        let dir = tempdir().unwrap();
        let (coord, mock, client, thread_id) = failing_workspace(dir.path()).await;
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let thread = fail_a_turn(&coord, &mock, &client, &thread_id).await;

        let shell = run(json!({ "type": "dismiss-failures", "failures": [{ "threadId": thread_id, "failure": "an-older-one" }] })).await.unwrap();
        assert!(shell["host"]["threads"][0].get("failureSeen").is_none(), "a failure the row did not show stays news");
        let shell = run(json!({ "type": "dismiss-failures", "failures": [{ "threadId": thread_id, "failure": thread["failureId"] },
            { "threadId": "00000000-0000-4000-8000-0000000000ff", "failure": "" }] })).await.unwrap();
        assert_eq!(shell["host"]["threads"][0]["failureSeen"], true);

        for refused in [json!([]), json!([{ "threadId": thread_id, "failure": "x", "extra": 1 }]), json!([{ "threadId": "", "failure": "x" }]),
            json!([{ "threadId": thread_id, "failure": "x".repeat(65) }])] {
            assert_eq!(run(json!({ "type": "dismiss-failures", "failures": refused })).await.unwrap_err().code, HostErrorCode::InvalidRequest);
        }
        coord.shutdown().await;
    }

    /// A snooze and a queued follow-up are answered before any lane, as Node answers them, so neither waits behind a
    /// send on its thread.
    #[tokio::test]
    async fn a_snooze_or_a_follow_up_does_not_wait_behind_a_send() {
        use crate::provider::BoxFuture;

        struct HeldSendAdapter {
            inner: MockProviderAdapter,
            release: Arc<tokio::sync::Notify>,
        }

        impl ProviderAdapter for HeldSendAdapter {
            fn id(&self) -> &str { self.inner.id() }
            fn name(&self) -> &str { self.inner.name() }
            fn status(&self) -> AgentProviderStatus { self.inner.status() }
            fn models(&self) -> Vec<AgentModel> { self.inner.models() }
            fn connect(&self, tx: mpsc::UnboundedSender<ProviderEvent>) -> BoxFuture<'_, Result<(), String>> {
                self.inner.connect(tx)
            }
            fn disconnect(&self) -> BoxFuture<'_, Result<(), String>> { self.inner.disconnect() }
            fn create_thread(
                &self,
                thread_id: String,
                cwd: String,
                model_id: Option<String>,
                runtime_mode: Option<String>,
                reasoning_effort: Option<String>,
            ) -> BoxFuture<'_, Result<(), String>> {
                self.inner.create_thread(thread_id, cwd, model_id, runtime_mode, reasoning_effort)
            }
            fn send_message(&self, req: SendMessageRequest) -> BoxFuture<'_, Result<SendMessageAck, String>> {
                let release = Arc::clone(&self.release);
                Box::pin(async move {
                    release.notified().await;
                    self.inner.send_message(req).await
                })
            }
            fn answer_request(&self, input: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> {
                self.inner.answer_request(input)
            }
            fn interrupt(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>> { self.inner.interrupt(thread_id) }
            fn compact(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>> { self.inner.compact(thread_id) }
        }

        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("project");
        std::fs::create_dir_all(&project_dir).unwrap();
        let release = Arc::new(tokio::sync::Notify::new());
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), Arc::new(HeldSendAdapter { inner: MockProviderAdapter::new("codex"), release: Arc::clone(&release) }));
        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, providers).unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| coord.run_command(client.clone(), command.as_object().unwrap().clone());
        let shell = run(json!({ "type": "create-project", "provider": "codex", "title": "Held", "path": project_dir.to_string_lossy(), "useExisting": true })).await.unwrap();
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let thread_id = "00000000-0000-4000-8000-00000000000c";
        run(json!({ "type": "create-thread", "threadId": thread_id, "projectId": project_id, "title": "Held",
            "modelId": "native:codex:model:fixture-model", "workingCopy": "shared" })).await.unwrap();

        let send = run(json!({ "type": "manual-send", "threadId": thread_id, "text": "Hello" }));
        let snooze = async {
            // The send holds the thread's lane while its provider has not answered.
            while !coord.shell(true).await.unwrap()["busyThreadIds"].as_array().unwrap().iter().any(|id| id == thread_id) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let shell = tokio::time::timeout(Duration::from_secs(5),
                run(json!({ "type": "snooze-thread", "threadId": thread_id, "until": "2099-01-01T09:00:00.000Z" }))).await
                .expect("the snooze waited behind the send").unwrap();
            assert_eq!(shell["host"]["threads"][0]["snoozedUntil"], "2099-01-01T09:00:00.000Z");
            let shell = tokio::time::timeout(Duration::from_secs(5),
                run(json!({ "type": "queue-followup", "threadId": thread_id, "draftId": Uuid::new_v4().to_string(), "text": "Next" }))).await
                .expect("the follow-up waited behind the send").unwrap();
            assert_eq!(shell["followups"][0]["text"], "Next");
            release.notify_one();
        };
        let (sent, ()) = tokio::join!(send, snooze);
        sent.unwrap();
        coord.shutdown().await;
    }

    /// What a test has a held call end with.
    enum Go {
        Through,
        Refused,
    }

    /// Hands a test each send and settings change as it reaches the provider, held until the test says how it ends.
    struct HeldAdapter {
        inner: MockProviderAdapter,
        calls: mpsc::UnboundedSender<(String, oneshot::Sender<Go>)>,
    }

    impl HeldAdapter {
        /// Waits until the test says how this call ends.
        async fn held(&self, what: String) -> Result<(), String> {
            let (go, told) = oneshot::channel();
            self.calls.send((what, go)).unwrap();
            match told.await.unwrap_or(Go::Through) {
                Go::Through => Ok(()),
                Go::Refused => Err("The provider said no.".into()),
            }
        }
    }

    impl ProviderAdapter for HeldAdapter {
        fn id(&self) -> &str { self.inner.id() }
        fn name(&self) -> &str { self.inner.name() }
        fn status(&self) -> AgentProviderStatus { self.inner.status() }
        fn models(&self) -> Vec<AgentModel> { self.inner.models() }
        fn connect(&self, tx: mpsc::UnboundedSender<ProviderEvent>) -> BoxFuture<'_, Result<(), String>> { self.inner.connect(tx) }
        fn disconnect(&self) -> BoxFuture<'_, Result<(), String>> { self.inner.disconnect() }
        fn create_thread(&self, thread_id: String, cwd: String, model_id: Option<String>, runtime_mode: Option<String>, reasoning_effort: Option<String>) -> BoxFuture<'_, Result<(), String>> {
            self.inner.create_thread(thread_id, cwd, model_id, runtime_mode, reasoning_effort)
        }
        fn send_message(&self, req: SendMessageRequest) -> BoxFuture<'_, Result<SendMessageAck, String>> {
            Box::pin(async move {
                self.held(format!("send {} in {}", req.text, req.runtime_mode.as_deref().unwrap_or("none"))).await?;
                self.inner.send_message(req).await
            })
        }
        fn configure_thread(&self, _thread_id: String, _model_id: Option<String>, runtime_mode: Option<String>, _provider_mode: Option<String>, reasoning_effort: Option<String>) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(self.held(format!("set {}", runtime_mode.or(reasoning_effort).unwrap_or_default())))
        }
        fn answer_request(&self, input: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> { self.inner.answer_request(input) }
        fn interrupt(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>> { self.inner.interrupt(thread_id) }
        fn compact(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>> { self.inner.compact(thread_id) }
    }

    /// A host whose one thread, in full access, is on a `HeldAdapter`.
    struct HeldHost {
        coord: CoordinatorHandle,
        calls: mpsc::UnboundedReceiver<(String, oneshot::Sender<Go>)>,
        client: ClientContext,
    }

    impl HeldHost {
        const THREAD: &'static str = "00000000-0000-4000-8000-00000000000c";

        async fn start(dir: &Path) -> Self {
            let project_dir = dir.join("project");
            std::fs::create_dir_all(&project_dir).unwrap();
            let (tx, calls) = mpsc::unbounded_channel();
            let adapter = Arc::new(HeldAdapter { inner: MockProviderAdapter::new("codex"), calls: tx });
            let providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = [("codex".to_string(), adapter as Arc<dyn ProviderAdapter>)].into();
            let coord = CoordinatorHandle::spawn(dir.to_path_buf(), "00000000-0000-4000-8000-000000000001".into(), false, providers).unwrap();
            let host = Self { coord, calls, client: ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true } };
            let shell = host.run(json!({ "type": "create-project", "provider": "codex", "title": "Held", "path": project_dir.to_string_lossy(), "useExisting": true })).await.unwrap();
            host.run(json!({ "type": "create-thread", "threadId": Self::THREAD, "projectId": shell["host"]["projects"][0]["id"], "title": "Held",
                "modelId": "native:codex:model:fixture-model", "workingCopy": "shared", "runtimeMode": "full-access" })).await.unwrap();
            host
        }

        /// Gives the host a command now, in this order with the others, and answers its reply.
        fn start_command(&self, command: Value) -> impl std::future::Future<Output = Result<Value, CoordinatorError>> {
            let answered = self.coord.enqueue_command_with_context(self.client.clone(), command.as_object().unwrap().clone(), None, None, Some(Self::THREAD.into())).unwrap();
            async move { tokio::time::timeout(Duration::from_secs(10), answered).await.expect("the command was answered").expect("the host kept the command's reply") }
        }

        async fn run(&self, command: Value) -> Result<Value, CoordinatorError> {
            self.start_command(command).await
        }

        fn set(&self, key: &str, value: &str) -> impl std::future::Future<Output = Result<Value, CoordinatorError>> {
            self.start_command(json!({ "type": "configure-thread", "threadId": Self::THREAD, key: value }))
        }

        /// The composer's Send, which goes on the global lane.
        fn send(&self, text: &str) -> impl std::future::Future<Output = Result<Value, CoordinatorError>> {
            self.start_command(json!({ "type": "send", "draft": { "threadId": Self::THREAD, "draftId": Uuid::new_v4().to_string(), "text": text } }))
        }

        fn prompt(&self, delivery: &str, text: &str) -> WatcherPrompt {
            let id = || Uuid::new_v4().to_string();
            WatcherPrompt { thread_id: Self::THREAD.into(), text: text.into(), draft_id: id(), message_id: id(), delivery: delivery.into(), admitted: None,
                expected_turn_id: None, expected_last_user_message_id: None }
        }

        /// Gives the host a prompt of Watcher's now, in this order with the commands. Answers its delivery or its refusal's code.
        fn watcher(&self, prompt: WatcherPrompt) -> tokio::task::JoinHandle<Result<String, &'static str>> {
            let (coord, client) = (self.coord.clone(), self.client.clone());
            tokio::spawn(async move {
                let sent = coord.watcher_send_message(prompt, client);
                tokio::time::timeout(Duration::from_secs(10), sent).await.expect("Watcher was answered").map(|told| told.0).map_err(|refused| refused.code)
            })
        }

        /// The next send or settings change to reach the provider, and how to end it.
        async fn reached(&mut self, what: &str) -> oneshot::Sender<Go> {
            let (reached, go) = tokio::time::timeout(Duration::from_secs(10), self.calls.recv()).await.unwrap_or_else(|_| panic!("“{what}” never reached the provider")).unwrap();
            assert_eq!(reached, what);
            go
        }

        async fn shell(&self) -> Value {
            self.coord.shell(true).await.unwrap()
        }
    }

    /// Watcher's Stop goes beside the thread's lane. Its end lets go of its own hold alone: what waits in the lane and in the
    /// queue goes on waiting for the settings change that holds the thread.
    #[tokio::test]
    async fn a_stop_beside_a_thread_lane_never_ends_the_lanes_own_hold() {
        let dir = tempdir().unwrap();
        let mut host = HeldHost::start(dir.path()).await;
        let setting = host.set("reasoningEffort", "high");
        let set = host.reached("set high").await;
        let renaming = host.start_command(json!({ "type": "rename-thread", "threadId": HeldHost::THREAD, "title": "Renamed" }));
        host.run(json!({ "type": "queue-followup", "threadId": HeldHost::THREAD, "draftId": Uuid::new_v4().to_string(), "text": "Next" })).await.unwrap();

        host.coord.watcher_interrupt(HeldHost::THREAD.into(), host.client.clone()).await.unwrap();
        let shell = host.shell().await;
        assert_eq!((&shell["host"]["threads"][0]["title"], &shell["followups"][0]["status"]), (&json!("Held"), &json!("queued")));
        assert_eq!(shell["busyThreadIds"], json!([HeldHost::THREAD]));

        let _ = set.send(Go::Through);
        setting.await.unwrap();
        assert_eq!(renaming.await.unwrap()["host"]["threads"][0]["title"], "Renamed");
        host.coord.shutdown().await;
    }

    /// One send at a time is on its way to a thread, so what its provider says is about that one. While the composer's is,
    /// Watcher's is turned down either way it goes, another waits in the queue, and the history gets the composer's alone.
    #[tokio::test]
    async fn a_thread_has_one_send_on_its_way() {
        let dir = tempdir().unwrap();
        let mut host = HeldHost::start(dir.path()).await;
        let sending = host.send("Composed");
        let composed = host.reached("send Composed in full-access").await;
        for delivery in ["now", "steer"] {
            assert_eq!(host.watcher(host.prompt(delivery, "Beside")).await.unwrap(), Err("THREAD_BUSY"), "{delivery}");
        }
        assert_eq!(host.run(json!({ "type": "steer", "threadId": HeldHost::THREAD, "text": "Beside" })).await.unwrap()["error"], EARLIER_STEER_UNKNOWN);
        assert_eq!(host.watcher(host.prompt("queue", "Queued")).await.unwrap(), Ok("queued".into()));
        let shell = host.run(json!({ "type": "manual-send", "threadId": HeldHost::THREAD, "text": "Third" })).await.unwrap();
        assert_eq!((&shell["followups"][0]["text"], &shell["followups"][1]["text"]), (&json!("Queued"), &json!("Third")));

        let _ = composed.send(Go::Through);
        assert_eq!(sending.await.unwrap()["error"], Value::Null);
        let detail = host.coord.detail(HeldHost::THREAD.into()).await.unwrap().unwrap();
        assert_eq!(detail.messages.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), ["Composed"]);
        host.coord.shutdown().await;
    }

    /// While the provider takes a permission mode, no prompt leaves with the one before it: the composer's send is turned
    /// down with its words kept, and Watcher's with nothing kept. One of Watcher's after the change goes in the user's mode.
    #[tokio::test]
    async fn no_prompt_leaves_while_its_threads_permission_mode_changes() {
        let dir = tempdir().unwrap();
        let mut host = HeldHost::start(dir.path()).await;
        let setting = host.set("runtimeMode", "approval-required");
        let set = host.reached("set approval-required").await;
        let refused = host.send("Composed").await.unwrap();
        assert_eq!((&refused["error"], &refused["threadDrafts"][0]["text"]), (&json!(EARLIER_ACTION_UNKNOWN), &json!("Composed")));
        for delivery in ["now", "steer"] {
            assert_eq!(host.watcher(host.prompt(delivery, "Beside")).await.unwrap(), Err("THREAD_BUSY"), "{delivery}");
        }
        let shell = host.shell().await;
        assert_eq!((&shell["followups"], shell["threadDrafts"].as_array().unwrap().len()), (&json!([]), 1));

        let _ = set.send(Go::Through);
        assert_eq!(setting.await.unwrap()["error"], Value::Null);
        let after = host.watcher(host.prompt("now", "After"));
        let _ = host.reached("send After in approval-required").await.send(Go::Through);
        assert_eq!(after.await.unwrap(), Ok("accepted".into()));
        let detail = host.coord.detail(HeldHost::THREAD.into()).await.unwrap().unwrap();
        assert_eq!(detail.messages.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), ["After"]);
        host.coord.shutdown().await;
    }

    /// A permission mode that waits its turn in the thread's lane is already the user's last choice, so the composer's send
    /// waits for it too, and the prompts behind it in the lane go in their order once it is taken.
    #[tokio::test]
    async fn no_prompt_passes_a_permission_mode_that_waits_in_the_lane() {
        let dir = tempdir().unwrap();
        let mut host = HeldHost::start(dir.path()).await;
        let effort = host.set("reasoningEffort", "high");
        let first = host.reached("set high").await;
        let mode = host.set("runtimeMode", "approval-required");
        let after = host.start_command(json!({ "type": "manual-send", "threadId": HeldHost::THREAD, "text": "After" }));
        assert_eq!(host.send("Composed").await.unwrap()["error"], EARLIER_ACTION_UNKNOWN);

        let _ = first.send(Go::Through);
        effort.await.unwrap();
        let _ = host.reached("set approval-required").await.send(Go::Through);
        mode.await.unwrap();
        let _ = host.reached("send After in approval-required").await.send(Go::Through);
        assert_eq!(after.await.unwrap()["error"], Value::Null);
        host.coord.shutdown().await;
    }

    /// What may have changed since Watcher's own check is asked again as its prompt goes: the permission its start was admitted
    /// with, the message and turn it names, and the thread's queue, whose prompts go first.
    #[tokio::test]
    async fn a_prompt_of_watchers_is_checked_again_as_it_goes() {
        let dir = tempdir().unwrap();
        let mut host = HeldHost::start(dir.path()).await;
        let prompt = host.prompt("now", "Started");
        let narrower = Some(WatcherPermission::Runtime { mode: "approval-required".into() });
        assert_eq!(host.watcher(WatcherPrompt { admitted: narrower, ..prompt }).await.unwrap(), Err("TARGET_CHANGED"));
        let admitted = Some(WatcherPermission::Runtime { mode: "full-access".into() });
        let started = host.watcher(WatcherPrompt { admitted, ..host.prompt("now", "Started") });
        let _ = host.reached("send Started in full-access").await.send(Go::Through);
        assert_eq!(started.await.unwrap(), Ok("accepted".into()));

        let thread = host.shell().await["host"]["threads"][0].clone();
        let (turn, head) = (thread["lastTurn"]["id"].as_str().map(String::from), thread["lastUserMessageId"].as_str().map(String::from));
        let steer = |turn: &Option<String>, head: &Option<String>| WatcherPrompt { expected_turn_id: turn.clone(), expected_last_user_message_id: head.clone(), ..host.prompt("steer", "Steered") };
        assert_eq!(host.watcher(steer(&Some("gone".into()), &head)).await.unwrap(), Err("TURN_CHANGED"));
        assert_eq!(host.watcher(steer(&turn, &Some("older".into()))).await.unwrap(), Err("TARGET_CHANGED"));
        assert_eq!(host.watcher(host.prompt("now", "Beside")).await.unwrap(), Err("THREAD_BUSY"));
        let steered = host.watcher(steer(&turn, &head));
        let _ = host.reached("send Steered in full-access").await.send(Go::Through);
        assert_eq!(steered.await.unwrap(), Ok("accepted".into()));
        host.coord.shutdown().await;

        let dir = tempdir().unwrap();
        let mut host = HeldHost::start(dir.path()).await;
        host.run(json!({ "type": "queue-followup", "threadId": HeldHost::THREAD, "draftId": Uuid::new_v4().to_string(), "text": "First" })).await.unwrap();
        let _ = host.reached("send First in full-access").await.send(Go::Refused);
        tokio::time::timeout(Duration::from_secs(10), async { while host.shell().await["followups"][0]["status"] != "failed" {} }).await.expect("the queued prompt failed");
        assert_eq!(host.watcher(host.prompt("now", "Passing")).await.unwrap(), Err("THREAD_BUSY"));
        assert_eq!(host.watcher(host.prompt("queue", "Behind")).await.unwrap(), Ok("queued".into()));
        host.coord.shutdown().await;
    }

    /// The call whose prompt the coordinator turns down is told so in the refusal's own code and words, with its operation
    /// ended and its prompt given back. A thread Watcher started is there all the same, and the answer says so.
    #[tokio::test]
    async fn watcher_is_told_the_coordinators_own_refusal() {
        use crate::watcher_host::{WatcherControlCall, WatcherHostService};
        let dir = tempdir().unwrap();
        let mut host = HeldHost::start(dir.path()).await;
        let host_id = "00000000-0000-4000-8000-000000000001";
        let watcher = WatcherHostService::open(dir.path().into(), host_id.into(), host.coord.clone()).unwrap();
        let first = host.shell().await;
        watcher.observe_shell(&first);
        let id = || Uuid::new_v4().to_string();
        let (master, root, request_id, created_at) = (crate::watcher::WatcherThreadTarget::new(id(), id()), id(), id(), now_iso());
        let identity = json!({ "target": master, "projectId": "watcher", "provider": "codex", "creationOperationId": id(), "createdAt": created_at });
        let admit = |action: &str, thread_id: &str, mut input: Value| {
            let target = json!({ "hostId": host_id, "threadId": thread_id });
            input.as_object_mut().unwrap().extend([("requestId".into(), json!(request_id)), ("retryKey".into(), json!(id()))]);
            let named = json!({ "name": if action == "start" { "start_thread" } else { "send_to_thread" }, "input": input });
            let call: WatcherControlCall = serde_json::from_value(named.clone()).unwrap();
            let mut operation = json!({ "id": id(), "requestId": request_id, "retryKey": input["retryKey"], "digest": call.digest(), "action": action, "target": target, "generation": 0,
                "delivery": "now", "draftId": id(), "messageId": id(), "deliveryState": "queued", "createdAt": created_at, "updatedAt": created_at, "receiptId": id(), "cardId": id(), "anchorMessageId": root });
            if action == "start" {
                operation.as_object_mut().unwrap().extend([("creationReceiptId".into(), json!(id())), ("firstPromptReceiptId".into(), json!(id()))]);
            }
            let packet = json!({ "master": identity, "request": { "id": request_id, "watcher": master, "rootUserMessageId": root, "createdAt": created_at },
                "ceiling": "full-access", "operation": operation, "call": named });
            tokio::time::timeout(Duration::from_secs(10), watcher.admit_remote(packet, "c1", "Test Desktop", true))
        };

        let setting = host.set("runtimeMode", "approval-required");
        let set = host.reached("set approval-required").await;
        let sent = json!({ "target": { "hostId": host_id, "threadId": HeldHost::THREAD }, "text": "Beside", "delivery": "now" });
        let refused = admit("send", HeldHost::THREAD, sent).await.unwrap();
        assert_eq!((&refused["code"], &refused["message"], &refused["retryable"], &refused["receipt"]["deliveryState"]),
            (&json!("THREAD_BUSY"), &json!("This thread is busy with another change. Nothing was sent. Try again shortly."), &json!(true), &json!("failed")));
        let record = watcher.record_snapshot();
        assert_eq!((record.operations[0].refusal_code.as_deref(), record.requests[0].participants[0].prompt_count), (Some("THREAD_BUSY"), 0));
        let _ = set.send(Go::Through);
        setting.await.unwrap();

        // The start stands still once its thread is made, while the user narrows that thread's permission.
        let started = id();
        let start = json!({ "project": { "hostId": host_id, "projectId": first["host"]["projects"][0]["id"] }, "modelId": "native:codex:model:fixture-model", "title": "Worker", "firstPrompt": "Begin",
            "permission": { "kind": "runtime", "mode": "full-access" }, "workingCopy": { "kind": "shared" } });
        let mut starting = std::pin::pin!(admit("start", &started, start));
        while !host.shell().await["host"]["threads"].as_array().unwrap().iter().any(|t| t["id"] == started.as_str()) {
            tokio::select! { biased; told = &mut starting => panic!("{told:?}"), () = std::future::ready(()) => {} }
        }
        let narrowed = host.start_command(json!({ "type": "configure-thread", "threadId": started, "runtimeMode": "approval-required" }));
        let _ = host.reached("set approval-required").await.send(Go::Through);
        narrowed.await.unwrap();
        let refused = starting.await.unwrap();
        assert_eq!((&refused["code"], &refused["message"], &refused["receipt"]["target"]["threadId"]), (&json!("TARGET_CHANGED"),
            &json!("The thread was started, but its first prompt was not sent. Send it to that thread rather than start another. This thread’s permission is no longer the one Watcher started it with. Nothing was sent."), &json!(started)));
        assert!(host.coord.detail(started).await.unwrap().unwrap().messages.is_empty());
        host.coord.shutdown().await;
    }

    /// Watcher's permission change is told by what its own thread came to, not by the host's error, which another thread's
    /// command set while the provider took the change.
    #[tokio::test]
    async fn watchers_permission_change_is_told_by_its_own_outcome() {
        let dir = tempdir().unwrap();
        let mut host = HeldHost::start(dir.path()).await;
        let mut watcher = watcher_on(dir.path(), HeldHost::THREAD);
        let (coord, asked) = (host.coord.clone(), json!({ "runtimeMode": "approval-required" }));
        let changing = tokio::spawn(async move { (watcher.set_permission(&asked, &coord, None).await, watcher.records.view().last_runtime_mode.clone()) });
        let set = host.reached("set approval-required").await;
        let refused = host.run(json!({ "type": "configure-thread", "threadId": "another", "reasoningEffort": "high" })).await.unwrap();
        assert_eq!(refused["error"], NO_THREAD);
        let _ = set.send(Go::Through);
        let (told, kept) = changing.await.unwrap();
        assert_eq!((&told["status"], kept.as_deref()), (&json!("ok"), Some("approval-required")), "{told}");
        host.coord.shutdown().await;
    }

    /// No setting changes under a send on its way, which names the ones it left with. A change of only the effort holds
    /// back no send, as Node's `holdsNothingBack` has it.
    #[tokio::test]
    async fn no_setting_changes_under_a_send_and_an_effort_holds_none_back() {
        let dir = tempdir().unwrap();
        let mut host = HeldHost::start(dir.path()).await;
        let effort = host.set("reasoningEffort", "high");
        let set = host.reached("set high").await;
        let sending = host.send("Composed");
        let sent = host.reached("send Composed in full-access").await;
        let _ = set.send(Go::Through);
        effort.await.unwrap();
        for (key, value) in [("runtimeMode", "approval-required"), ("reasoningEffort", "low")] {
            assert_eq!(host.set(key, value).await.unwrap()["error"], EARLIER_ACTION_UNKNOWN, "{key}");
        }
        let _ = sent.send(Go::Through);
        let thread = &sending.await.unwrap()["host"]["threads"][0];
        assert_eq!((&thread["runtimeMode"], &thread["reasoningEffort"]), (&json!("full-access"), &json!("high")));
        host.coord.shutdown().await;
    }

    /// However a permission change ends, its hold ends with it: refused, or with the client that asked for it gone.
    #[tokio::test]
    async fn a_permission_change_that_ends_lets_prompts_go() {
        let dir = tempdir().unwrap();
        let mut host = HeldHost::start(dir.path()).await;
        let setting = host.set("runtimeMode", "approval-required");
        let _ = host.reached("set approval-required").await.send(Go::Refused);
        assert_eq!(setting.await.unwrap()["error"], "The provider said no.");
        let sending = host.send("Composed");
        let _ = host.reached("send Composed in full-access").await.send(Go::Refused);
        sending.await.unwrap_err();
        drop(host.set("runtimeMode", "approval-required"));
        let _ = host.reached("set approval-required").await.send(Go::Through);
        let renamed = host.run(json!({ "type": "rename-thread", "threadId": HeldHost::THREAD, "title": "Renamed" })).await.unwrap();
        assert_eq!(renamed["host"]["threads"][0]["runtimeMode"], "approval-required");
        let sending = host.send("Composed");
        let _ = host.reached("send Composed in approval-required").await.send(Go::Through);
        assert_eq!(sending.await.unwrap()["error"], Value::Null);
        host.coord.shutdown().await;
    }

    /// A snooze whose time has come ends without a command, and every client is told.
    #[tokio::test]
    async fn a_snooze_ends_at_its_time() {
        let dir = tempdir().unwrap();
        let (coord, client, _project_id, thread_id) = organized_workspace(dir.path()).await;
        let mut shells = coord.subscribe();
        let soon = (chrono::Utc::now() + chrono::Duration::milliseconds(200)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        coord.run_command(client.clone(), json!({ "type": "snooze-thread", "threadId": thread_id, "until": soon }).as_object().unwrap().clone()).await.unwrap();
        let woke = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Ok(CoordinatorBroadcast::Shell(shell)) = shells.recv().await {
                    if shell["host"]["threads"][0]["snoozedUntil"] == Value::Null && shell["host"]["threads"][0]["id"] == thread_id.as_str() {
                        return;
                    }
                }
            }
        }).await;
        assert!(woke.is_ok(), "the snooze never ended");
        coord.shutdown().await;
        let agents: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("agents.json")).unwrap()).unwrap();
        assert_eq!(agents["threadSnoozes"], json!({}));
    }

    #[test]
    fn an_unreadable_threads_json_is_set_aside_rather_than_written_over() {
        let dir = tempdir().unwrap();
        std::fs::write(dir.path().join("threads.json"), "{ not json").unwrap();
        assert!(load_thread_bindings(dir.path()).is_empty());
        let names: Vec<String> = std::fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        assert_eq!(names.len(), 1);
        assert!(names[0].starts_with("threads.json.corrupt-"), "{names:?}");
    }

    #[test]
    fn refuses_corrupt_workspace_json_instead_of_overwriting() {
        let dir = tempdir().unwrap();
        std::fs::write(dir.path().join("workspace.json"), "{ not valid json").unwrap();
        assert!(load_persisted_workspace(dir.path()).is_err());
    }

    struct FastStreamingProvider {
        events_tx: Mutex<Option<mpsc::UnboundedSender<ProviderEvent>>>,
    }

    impl FastStreamingProvider {
        fn new() -> Self {
            Self {
                events_tx: Mutex::new(None),
            }
        }
    }

    impl ProviderAdapter for FastStreamingProvider {
        fn id(&self) -> &str {
            "claude"
        }
        fn name(&self) -> &str {
            "Claude Code"
        }
        fn status(&self) -> AgentProviderStatus {
            AgentProviderStatus {
                id: "claude".into(),
                name: "Claude Code".into(),
                connection: "connected".into(),
                version: "fixture".into(),
                // It makes projects, as the late-ack test needs one; nothing else of it is offered.
                capabilities: AgentCapabilities { projects: true, ..AgentCapabilities::none() },
                error: None,
            }
        }
        fn models(&self) -> Vec<AgentModel> {
            vec![AgentModel {
                id: "native:claude:model:sonnet".into(),
                provider_id: "claude".into(),
                provider: "Claude Code".into(),
                name: "Sonnet".into(),
                ready: true,
                reasoning_efforts: None,
                default_reasoning_effort: None,
                runtime_modes: None,
                provider_modes: None,
                supports_images: Some(false),
            }]
        }
        fn connect(
            &self,
            events: mpsc::UnboundedSender<ProviderEvent>,
        ) -> BoxFuture<'_, Result<(), String>> {
            *self.events_tx.lock().unwrap() = Some(events);
            Box::pin(async { Ok(()) })
        }
        fn disconnect(&self) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn create_thread(
            &self,
            _thread_id: String,
            _cwd: String,
            _model_id: Option<String>,
            _runtime_mode: Option<String>,
            _reasoning_effort: Option<String>,
        ) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn send_message(&self, req: SendMessageRequest) -> BoxFuture<'_, Result<SendMessageAck, String>> {
            // Emit TurnStarted, assistant output, and TurnCompleted BEFORE returning SendMessageAck,
            // simulating synchronous or fast-streaming providers like Claude/ACP/Devin.
            let msg_id = req.message_id;
            if let Some(tx) = self.events_tx.lock().unwrap().as_ref() {
                let _ = tx.send(ProviderEvent::TurnStarted {
                    thread_id: req.thread_id.clone(),
                    turn_id: "turn-fast".into(),
                    after_message_id: Some(msg_id.clone()),
                    activity: json!({
                        "id": "act-fast",
                        "kind": "turn",
                        "sequence": 0,
                        "startedAt": now_iso(),
                        "status": "running",
                        "timingSource": "provider",
                        "title": "Working",
                        "turnId": "turn-fast",
                        "afterMessageId": msg_id,
                    }),
                });
                let _ = tx.send(ProviderEvent::MessageAdded {
                    thread_id: req.thread_id.clone(),
                    message: StoredMessage {
                        id: "assistant-1".into(),
                        role: "assistant".into(),
                        text: "Fast reply before ack".into(),
                        created_at: now_iso(),
                        command_id: None,
                        turn_message_id: Some(msg_id.clone()),
                        attachments: None,
                        watcher_own_change: None,
                        watcher_observed_changes: None,
                        provider_error: None,
                        handover: None,
                    },
                });
                let _ = tx.send(ProviderEvent::TurnCompleted {
                    thread_id: req.thread_id,
                    turn_id: "turn-fast".into(),
                    status: "completed".into(),
                });
            }
            Box::pin(async move {
                tokio::time::sleep(Duration::from_millis(30)).await;
                Ok(SendMessageAck {
                    message_id: msg_id,
                    turn_id: "turn-fast".into(),
                    status: "accepted".into(),
                    provider_latency_ms: 30,
                })
            })
        }
        fn interrupt(&self, _thread_id: String) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn answer_request(&self, _input: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn compact(&self, _thread_id: String) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
    }

    #[tokio::test]
    async fn late_manual_send_ack_does_not_overwrite_finished_turn_or_reorder_messages() {
        let dir = tempdir().unwrap();
        let fast = Arc::new(FastStreamingProvider::new());
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("claude".into(), fast);

        let coord = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000002".into(),
            false,
            providers,
        )
        .unwrap();
        let client = ClientContext {
            client_id: "c1".into(),
            user: "Test".into(),
            may_answer: true,
        };

        let shell = coord
            .run_command(
                client.clone(),
                json!({
                    "type": "create-project",
                    "provider": "claude",
                    "title": "Fast project",
                    "path": dir.path().to_string_lossy(),
                    "useExisting": true
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap();
        let project_id = shell["host"]["projects"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let thread_id = "00000000-0000-4000-8000-00000000000b";
        coord
            .run_command(
                client.clone(),
                json!({
                    "type": "create-thread",
                    "threadId": thread_id,
                    "projectId": project_id,
                    "title": "Fast thread",
                    "modelId": "native:claude:model:sonnet",
                    "workingCopy": "shared"
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap();

        let shell = coord
            .run_command(
                client,
                json!({
                    "type": "manual-send",
                    "threadId": thread_id,
                    "text": "User prompt first"
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap();
        assert_eq!(shell["host"]["threads"][0]["status"], "idle");
        assert_eq!(shell["host"]["threads"][0]["lastTurn"]["status"], "completed");

        let detail = coord.detail(thread_id.into()).await.unwrap().unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.messages[0].role, "user");
        assert_eq!(detail.messages[0].text, "User prompt first");
        assert_eq!(detail.messages[1].role, "assistant");
        assert_eq!(detail.messages[1].text, "Fast reply before ack");
        assert_eq!(
            detail.messages[1].turn_message_id.as_deref(),
            Some(detail.messages[0].id.as_str())
        );
        assert_eq!(
            detail.activities[0]["afterMessageId"].as_str(),
            Some(detail.messages[0].id.as_str())
        );
        let activity_id = detail.activities[0]["id"].as_str().unwrap().to_string();
        assert_eq!(
            coord.thread_activity(thread_id.into(), activity_id.clone()).await.unwrap().as_ref(),
            Some(&detail.activities[0])
        );
        assert_eq!(coord.thread_activity(thread_id.into(), "not-a-record".into()).await.unwrap(), None);
        assert_eq!(
            shell["host"]["threads"][0]["lastTurn"]["messageId"].as_str(),
            Some(detail.messages[0].id.as_str())
        );

        coord.shutdown().await;
    }

    /// Rows `threads.sqlite` keeps for a thread the coordinator does not hold read as no record, as Node's
    /// `threadActivity` answers for a thread it does not hold, though `detail` still reads them.
    #[tokio::test]
    async fn a_thread_the_host_does_not_hold_has_no_activity_record() {
        let dir = tempdir().unwrap();
        let orphan = "00000000-0000-4000-8000-0000000000ff";
        let record = json!({ "id": "activity-orphan", "kind": "tool", "title": "Kept", "status": "completed" });
        {
            let store = ThreadStore::open(&dir.path().join("threads.sqlite")).unwrap();
            store.save_activities(orphan, None, None, std::slice::from_ref(&record)).unwrap();
        }
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), Arc::new(MockProviderAdapter::new("codex")));
        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "00000000-0000-4000-8000-000000000004".into(), false, providers).unwrap();

        assert_eq!(coord.thread_provider(orphan.into()).await.unwrap(), None);
        assert!(coord.detail(orphan.into()).await.unwrap().is_some(), "the orphaned rows are still there");
        assert_eq!(coord.thread_activity(orphan.into(), "activity-orphan".into()).await.unwrap(), None);
        coord.shutdown().await;
    }

    #[tokio::test]
    async fn persists_configuration_changes_and_rejects_invalid_base_branch() {
        let dir = tempdir().unwrap();
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), Arc::new(MockProviderAdapter::new("codex")));

        let coord = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000003".into(),
            false,
            providers,
        )
        .unwrap();
        let client = ClientContext {
            client_id: "c1".into(),
            user: "Test".into(),
            may_answer: true,
        };

        coord
            .run_command(
                client.clone(),
                json!({
                    "type": "configure",
                    "patch": {
                        "provider": "claude",
                        "newThreadRuntimeMode": "full-access"
                    }
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap();

        let shell = coord
            .run_command(
                client.clone(),
                json!({
                    "type": "create-project",
                    "provider": "codex",
                    "title": "Base ref project",
                    "path": dir.path().to_string_lossy(),
                    "useExisting": true
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap();
        let project_id = shell["host"]["projects"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();

        let bad_branch = coord
            .run_command(
                client,
                json!({
                    "type": "create-thread",
                    "projectId": project_id,
                    "title": "Bad branch",
                    "workingCopy": "independent",
                    "baseBranch": "--detach"
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await;
        assert!(bad_branch.is_err());

        coord.shutdown().await;

        let mut providers2: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers2.insert("codex".into(), Arc::new(MockProviderAdapter::new("codex")));
        let coord2 = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000003".into(),
            false,
            providers2,
        )
        .unwrap();
        let restored = coord2.shell(true).await.unwrap();
        assert_eq!(restored["configuration"]["provider"], "claude");
        assert_eq!(
            restored["configuration"]["newThreadRuntimeMode"],
            "full-access"
        );
        coord2.shutdown().await;
    }

    #[tokio::test]
    async fn respects_disconnected_providers_from_agents_json_at_startup_and_persists_changes() {
        let dir = tempdir().unwrap();
        // Seed a Node-style `agents.json` where the user disconnected `claude` and has extra Node keys.
        std::fs::write(
            dir.path().join("agents.json"),
            serde_json::to_string_pretty(&json!({
                "configuration": {
                    "provider": "codex",
                    "disconnectedProviders": ["claude"],
                    "enabledProviders": ["codex"],
                    "customNodeField": "preserved"
                },
                "activeThreadId": null,
                "activeProjectId": null,
                "draft": "keep me",
                "draftThreadId": null,
                "composing": false,
                "outbox": []
            }))
            .unwrap(),
        )
        .unwrap();

        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), Arc::new(MockProviderAdapter::new("codex")));
        providers.insert("claude".into(), Arc::new(MockProviderAdapter::new("claude")));

        let coord = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000004".into(),
            false,
            providers,
        )
        .unwrap();

        let shell = coord.shell(true).await.unwrap();
        let providers_arr = shell["host"]["providers"].as_array().unwrap();
        let codex = providers_arr.iter().find(|p| p["id"] == "codex").unwrap();
        let claude = providers_arr.iter().find(|p| p["id"] == "claude").unwrap();
        assert_eq!(codex["connection"], "connected");
        assert_eq!(claude["connection"], "disconnected");
        assert_eq!(shell["configuration"]["disconnectedProviders"], json!(["claude"]));

        // Disconnecting codex persists both providers in `disconnectedProviders` and keeps Node's `draft`.
        let client = ClientContext {
            client_id: "c1".into(),
            user: "Test".into(),
            may_answer: true,
        };
        let after_disconnect = coord
            .run_command(
                client.clone(),
                json!({ "type": "disconnect", "provider": "codex" })
                    .as_object()
                    .unwrap()
                    .clone(),
            )
            .await
            .unwrap();
        assert_eq!(
            after_disconnect["configuration"]["disconnectedProviders"],
            json!(["codex", "claude"])
        );

        let saved_agents: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.path().join("agents.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(saved_agents["draft"], "keep me");
        assert_eq!(saved_agents["configuration"]["customNodeField"], "preserved");
        assert_eq!(
            saved_agents["configuration"]["disconnectedProviders"],
            json!(["codex", "claude"])
        );
        let cfg_obj = saved_agents["configuration"].as_object().unwrap();
        for forbidden in [
            "followupLimit",
            "grokSpeechVoice",
            "membershipEndpoint",
            "orbColor",
            "speak",
            "speechProvider",
            "speechVoice",
            "wakeModelDirectory",
            "wakeRuntimeDirectory",
        ] {
            assert!(
                !cfg_obj.contains_key(forbidden),
                "agents.json configuration must not include legacy key {forbidden}"
            );
        }

        // Reconnecting claude removes only claude from `disconnectedProviders`.
        let after_connect = coord
            .run_command(
                client,
                json!({ "type": "connect", "provider": "claude" })
                    .as_object()
                    .unwrap()
                    .clone(),
            )
            .await
            .unwrap();
        assert_eq!(
            after_connect["configuration"]["disconnectedProviders"],
            json!(["codex"])
        );
        coord.shutdown().await;
    }

    #[tokio::test]
    async fn respects_legacy_empty_enabled_providers_from_agents_json() {
        let dir = tempdir().unwrap();
        std::fs::write(
            dir.path().join("agents.json"),
            serde_json::to_string_pretty(&json!({
                "configuration": {
                    "provider": "codex",
                    "enabledProviders": []
                },
                "activeThreadId": null,
                "activeProjectId": null,
                "draft": "",
                "draftThreadId": null,
                "composing": false,
                "outbox": []
            }))
            .unwrap(),
        )
        .unwrap();

        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), Arc::new(MockProviderAdapter::new("codex")));
        providers.insert("claude".into(), Arc::new(MockProviderAdapter::new("claude")));

        let coord = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000005".into(),
            false,
            providers,
        )
        .unwrap();

        let shell = coord.shell(true).await.unwrap();
        let providers_arr = shell["host"]["providers"].as_array().unwrap();
        assert_eq!(
            providers_arr.iter().find(|p| p["id"] == "codex").unwrap()["connection"],
            "disconnected"
        );
        assert_eq!(
            providers_arr.iter().find(|p| p["id"] == "claude").unwrap()["connection"],
            "disconnected"
        );
        assert_eq!(
            shell["configuration"]["disconnectedProviders"],
            json!(ALL_PROVIDER_IDS)
        );
        coord.shutdown().await;
    }

    #[tokio::test]
    async fn plain_connect_does_not_reenable_turned_off_default_and_disconnect_all_covers_all_node_providers() {
        let dir = tempdir().unwrap();
        std::fs::write(
            dir.path().join("agents.json"),
            serde_json::to_string_pretty(&json!({
                "configuration": {
                    "provider": "codex",
                    "disconnectedProviders": ["codex", "future-provider"],
                    "enabledProviders": ["claude"],
                    "unknownConfigKey": "keep-in-file-only"
                },
                "activeThreadId": null,
                "activeProjectId": null,
                "draft": "",
                "draftThreadId": null,
                "composing": false,
                "outbox": []
            }))
            .unwrap(),
        )
        .unwrap();

        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), Arc::new(MockProviderAdapter::new("codex")));
        providers.insert("claude".into(), Arc::new(MockProviderAdapter::new("claude")));

        let coord = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000006".into(),
            false,
            providers,
        )
        .unwrap();

        let client = ClientContext {
            client_id: "c1".into(),
            user: "Test".into(),
            may_answer: true,
        };
        // N1: unknown configuration keys stay in agents.json and never leak into shell snapshots.
        let initial_shell = coord.shell(true).await.unwrap();
        assert!(initial_shell["configuration"].get("unknownConfigKey").is_none());

        // L3: plain `{ type: "connect" }` without a provider must NOT re-enable turned-off `codex`.
        let after_plain_connect = coord
            .run_command(
                client.clone(),
                json!({ "type": "connect" }).as_object().unwrap().clone(),
            )
            .await
            .unwrap();
        let providers_arr = after_plain_connect["host"]["providers"].as_array().unwrap();
        assert_eq!(
            providers_arr.iter().find(|p| p["id"] == "codex").unwrap()["connection"],
            "disconnected"
        );
        assert_eq!(
            providers_arr.iter().find(|p| p["id"] == "claude").unwrap()["connection"],
            "connected"
        );
        assert_eq!(
            after_plain_connect["configuration"]["disconnectedProviders"],
            json!(["codex", "future-provider"])
        );

        // L2: disconnect-all turns off ALL_PROVIDER_IDS (including deepseek, hermes, pi) and preserves unknown off IDs.
        let after_disconnect_all = coord
            .run_command(
                client.clone(),
                json!({ "type": "disconnect" }).as_object().unwrap().clone(),
            )
            .await
            .unwrap();
        let mut expected_all: Vec<&str> = ALL_PROVIDER_IDS.to_vec();
        expected_all.push("future-provider");
        assert_eq!(
            after_disconnect_all["configuration"]["disconnectedProviders"],
            json!(expected_all)
        );

        // L4: invalid configure values are refused and never written to agents.json.
        for bad_patch in [
            json!({ "provider": "bogus" }),
            json!({ "newThreadSpeed": "slow" }),
            json!({ "reasoning": "x" }),
            json!({ "newThreadRuntimeMode": "yolo" }),
            json!({ "reasoningModel": "a".repeat(513) }),
        ] {
            let err = coord
                .run_command(
                    client.clone(),
                    json!({ "type": "configure", "patch": bad_patch })
                        .as_object()
                        .unwrap()
                        .clone(),
                )
                .await;
            assert!(err.is_err(), "expected configure to reject {bad_patch}");
        }
        let saved_agents: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.path().join("agents.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(saved_agents["configuration"]["provider"], "codex");
        assert_eq!(
            saved_agents["configuration"]["unknownConfigKey"],
            "keep-in-file-only"
        );
        coord.shutdown().await;
    }

    #[tokio::test]
    async fn zero_provider_run_does_not_trigger_legacy_all_off_on_next_start() {
        let dir = tempdir().unwrap();
        // L5: first run with no providers loaded (e.g., smoke run without SOTTO_HOST_ENABLE_PROVIDERS=1).
        let coord1 = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000007".into(),
            false,
            BTreeMap::new(),
        )
        .unwrap();
        coord1.shutdown().await;

        // Second run with providers enabled must connect normally, not treat the saved state as legacy all-off.
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), Arc::new(MockProviderAdapter::new("codex")));
        let coord2 = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000007".into(),
            false,
            providers,
        )
        .unwrap();
        let shell = coord2.shell(true).await.unwrap();
        let providers_arr = shell["host"]["providers"].as_array().unwrap();
        assert_eq!(
            providers_arr.iter().find(|p| p["id"] == "codex").unwrap()["connection"],
            "connected"
        );
        assert!(shell["configuration"].get("disconnectedProviders").is_none());
        coord2.shutdown().await;
    }

    #[tokio::test]
    async fn configure_awaits_disconnect_in_lane_and_reconnects_reenabled_provider() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use crate::provider::BoxFuture;

        struct DelayedDisconnectAdapter {
            inner: MockProviderAdapter,
            disconnect_finished: Arc<AtomicBool>,
        }

        impl ProviderAdapter for DelayedDisconnectAdapter {
            fn id(&self) -> &str { self.inner.id() }
            fn name(&self) -> &str { self.inner.name() }
            fn status(&self) -> AgentProviderStatus { self.inner.status() }
            fn models(&self) -> Vec<AgentModel> { self.inner.models() }
            fn connect(&self, tx: mpsc::UnboundedSender<ProviderEvent>) -> BoxFuture<'_, Result<(), String>> {
                self.inner.connect(tx)
            }
            fn disconnect(&self) -> BoxFuture<'_, Result<(), String>> {
                let flag = Arc::clone(&self.disconnect_finished);
                Box::pin(async move {
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    let res = self.inner.disconnect().await;
                    flag.store(true, Ordering::SeqCst);
                    res
                })
            }
            fn create_thread(
                &self,
                thread_id: String,
                cwd: String,
                model_id: Option<String>,
                runtime_mode: Option<String>,
                reasoning_effort: Option<String>,
            ) -> BoxFuture<'_, Result<(), String>> {
                self.inner.create_thread(thread_id, cwd, model_id, runtime_mode, reasoning_effort)
            }
            fn send_message(&self, req: SendMessageRequest) -> BoxFuture<'_, Result<SendMessageAck, String>> {
                self.inner.send_message(req)
            }
            fn answer_request(&self, input: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> {
                self.inner.answer_request(input)
            }
            fn interrupt(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>> {
                self.inner.interrupt(thread_id)
            }
            fn compact(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>> {
                self.inner.compact(thread_id)
            }
        }

        let dir = tempdir().unwrap();
        let disconnect_finished = Arc::new(AtomicBool::new(false));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), Arc::new(MockProviderAdapter::new("codex")));
        providers.insert(
            "claude".into(),
            Arc::new(DelayedDisconnectAdapter {
                inner: MockProviderAdapter::new("claude"),
                disconnect_finished: Arc::clone(&disconnect_finished),
            }),
        );

        let coord = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000008".into(),
            false,
            providers,
        )
        .unwrap();
        let client = ClientContext {
            client_id: "c1".into(),
            user: "Test".into(),
            may_answer: true,
        };

        // Turning claude off via `configure` MUST await its disconnect before replying.
        let after_disable = coord
            .run_command(
                client.clone(),
                json!({ "type": "configure", "patch": { "enabledProviders": ["codex"] } })
                    .as_object()
                    .unwrap()
                    .clone(),
            )
            .await
            .unwrap();
        assert!(disconnect_finished.load(Ordering::SeqCst));
        let claude_after_off = after_disable["host"]["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == "claude")
            .unwrap();
        assert_eq!(claude_after_off["connection"], "disconnected");

        // Re-enabling claude via `configure` answers without blocking the global lane and
        // reconnects the adapter in the background without requiring a restart.
        let _ = coord
            .run_command(
                client.clone(),
                json!({ "type": "configure", "patch": { "enabledProviders": ["codex", "claude"] } })
                    .as_object()
                    .unwrap()
                    .clone(),
            )
            .await
            .unwrap();
        let mut reconnected = false;
        for _ in 0..40 {
            let shell = coord.shell(true).await.unwrap();
            let claude_status = shell["host"]["providers"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["id"] == "claude")
                .unwrap();
            if claude_status["connection"] == "connected" {
                reconnected = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(reconnected);

        // Disconnect single provider & disconnect-all emit exact Node notice wording.
        let after_single = coord
            .run_command(
                client.clone(),
                json!({ "type": "disconnect", "provider": "claude" })
                    .as_object()
                    .unwrap()
                    .clone(),
            )
            .await
            .unwrap();
        assert_eq!(after_single["notice"], "Claude Code disconnected.");

        let enabled_before = after_single["configuration"]["enabled"].clone();
        let after_all = coord
            .run_command(
                client,
                json!({ "type": "disconnect" }).as_object().unwrap().clone(),
            )
            .await
            .unwrap();
        assert_eq!(after_all["notice"], "Sotto disconnected.");
        assert_eq!(after_all["configuration"]["enabled"], enabled_before);
        assert_eq!(after_all["configuration"]["enabledProviders"], json!([]));

        coord.shutdown().await;
    }

    #[tokio::test]
    async fn startup_connect_error_is_recorded_and_other_connected_provider_keeps_host_connected() {
        struct FailingConnectAdapter;

        impl ProviderAdapter for FailingConnectAdapter {
            fn id(&self) -> &str {
                "codex"
            }
            fn name(&self) -> &str {
                "Codex"
            }
            fn status(&self) -> AgentProviderStatus {
                AgentProviderStatus {
                    id: "codex".into(),
                    name: "Codex".into(),
                    connection: "disconnected".into(),
                    version: String::new(),
                    capabilities: AgentCapabilities::none(),
                    error: None,
                }
            }
            fn models(&self) -> Vec<AgentModel> {
                Vec::new()
            }
            fn connect(
                &self,
                _events: mpsc::UnboundedSender<ProviderEvent>,
            ) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async {
                    Err("Install Codex and sign in before connecting this provider.".into())
                })
            }
            fn disconnect(&self) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn create_thread(
                &self,
                _thread_id: String,
                _cwd: String,
                _model_id: Option<String>,
                _runtime_mode: Option<String>,
                _reasoning_effort: Option<String>,
            ) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn send_message(
                &self,
                _req: SendMessageRequest,
            ) -> BoxFuture<'_, Result<SendMessageAck, String>> {
                Box::pin(async { Err("Not connected".into()) })
            }
            fn interrupt(&self, _thread_id: String) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn answer_request(&self, _input: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn compact(&self, _thread_id: String) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
        }

        let dir = tempdir().unwrap();
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), Arc::new(FailingConnectAdapter));
        providers.insert("claude".into(), Arc::new(MockProviderAdapter::new("claude")));

        let coord = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000009".into(),
            false,
            providers,
        )
        .unwrap();

        let shell = coord.shell(true).await.unwrap();
        // Default provider is "codex" (which failed), but "claude" connected: host must be connected.
        assert_eq!(shell["connection"], "connected");
        assert_eq!(shell["host"]["connected"], true);

        let providers_arr = shell["host"]["providers"].as_array().unwrap();
        let codex = providers_arr.iter().find(|p| p["id"] == "codex").unwrap();
        assert_eq!(codex["connection"], "error");
        assert_eq!(
            codex["error"].as_str(),
            Some("Install Codex and sign in before connecting this provider.")
        );

        let claude = providers_arr.iter().find(|p| p["id"] == "claude").unwrap();
        assert_eq!(claude["connection"], "connected");
        assert!(shell["host"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["providerId"] == "claude"));

        coord.shutdown().await;
    }

    #[tokio::test]
    async fn pull_request_ops_and_commands_enforce_links_unlinks_and_draft_checkouts() {
        let dir = tempdir().unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        fixture_git(&project, &["init", "-q", "-b", "main"]);
        fixture_git(&project, &["config", "user.name", "Test"]);
        fixture_git(&project, &["config", "user.email", "test@example.com"]);
        std::fs::write(project.join("README.md"), "hello\n").unwrap();
        fixture_git(&project, &["add", "."]);
        fixture_git(&project, &["commit", "-q", "-m", "Initial"]);

        let (coord, client, _project_id, thread_id) = organized_workspace(dir.path()).await;
        let obj = |v: Value| v.as_object().unwrap().clone();

        // Reading PR on a thread with no PR returns null, and listing on a repo without a GitHub remote returns null.
        assert_eq!(
            coord
                .git_pull_request(crate::pull_requests::GitPullRequestRequest {
                    thread_id: thread_id.clone(),
                    reference: None,
                })
                .await
                .unwrap(),
            Value::Null
        );
        assert_eq!(
            coord
                .git_pull_request_list(crate::pull_requests::GitPullRequestListRequest {
                    thread_id: thread_id.clone(),
                })
                .await
                .unwrap(),
            Value::Null
        );

        // Acting on an unlinked PR is refused cleanly.
        let acted = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "git-pull-request-action",
                    "threadId": thread_id,
                    "url": "https://github.com/org/repo/pull/42",
                    "action": "ready"
                })),
            )
            .await
            .unwrap();
        assert_eq!(
            acted["error"].as_str(),
            Some("Link this pull request to the thread before acting on it.")
        );

        // Unlinking records the PR in workspace.json unlinkedPullRequests and clears any link.
        let unlinked = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "git-unlink-pull-request",
                    "threadId": thread_id,
                    "url": "https://github.com/org/repo/pull/42"
                })),
            )
            .await
            .unwrap();
        assert_eq!(unlinked["error"], Value::Null);
        assert_eq!(
            unlinked["notice"].as_str(),
            Some("Unlinked the pull request from this thread.")
        );
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("workspace.json")).unwrap()).unwrap();
        assert_eq!(saved["unlinkedPullRequests"][0]["threadId"], thread_id);
        assert_eq!(saved["unlinkedPullRequests"][0]["keys"][0], "org/repo#42");

        // Invalid PR checkout reference is refused cleanly.
        let bad_ref = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "git-checkout-pull-request",
                    "threadId": thread_id,
                    "reference": "not-a-pr",
                    "mode": "worktree"
                })),
            )
            .await
            .unwrap();
        assert_eq!(bad_ref["error"].as_str(), Some("Use a pull request URL, 123, or #123."));

        // Worktree checkout allocation honors `checkoutBranch: true` on an existing branch.
        fixture_git(&project, &["branch", "pr-head"]);
        let wt = allocate_independent_worktree_with_checkout(
            dir.path(),
            &project.to_string_lossy(),
            None,
            Some("pr-head"),
        )
        .unwrap();
        assert_eq!(wt.branch.as_deref(), Some("pr-head"));
        assert_eq!(wt.temporary_branch, Some(false));
        assert_eq!(wt.extra.get("checkoutBranch").and_then(Value::as_bool), Some(true));

        coord.shutdown().await;
    }

    #[tokio::test]
    async fn observe_pull_request_keeps_merged_links_and_branch_prs_final() {
        let dir = tempdir().unwrap();
        let (coord, _client, _project_id, thread_id) = organized_workspace(dir.path()).await;
        coord.shutdown().await;

        let url = "https://github.com/org/repo/pull/77";
        let path = dir.path().join("workspace.json");
        let mut workspace: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let thread = workspace["snapshot"]["threads"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|t| t["id"] == thread_id.as_str())
            .unwrap();
        thread["pullRequests"] = json!([{
            "number": 77,
            "url": url,
            "title": "Merged PR",
            "state": "merged",
            "draft": false,
            "source": "linked",
            "linkedAt": "2026-11-28T00:00:00Z"
        }]);
        thread["worktree"] = json!({
            "mode": "shared",
            "status": "ready",
            "path": dir.path().join("project").to_string_lossy(),
            "git": {
                "pullRequest": {
                    "number": 77,
                    "url": url,
                    "state": "merged"
                }
            }
        });
        std::fs::write(&path, serde_json::to_string(&workspace).unwrap()).unwrap();

        let coord = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000001".into(),
            false,
            mock_providers(),
        )
        .unwrap();

        let make_view = |state: &str, title: &str| crate::pull_requests::PullRequestView {
            number: 77,
            url: url.into(),
            title: title.into(),
            body: String::new(),
            state: state.into(),
            draft: false,
            base_branch: "main".into(),
            head_branch: "feat".into(),
            cross_repository: false,
            review_decision: None,
            reviews: Vec::new(),
            mergeable: "unknown".into(),
            checks: Vec::new(),
            checks_unknown: false,
            merge_methods: Vec::new(),
            auto_merge_allowed: false,
            auto_merge: None,
            merged_at: None,
            behind_by: None,
            can_update_branch: false,
            files: None,
            changed_files: None,
            additions: None,
            deletions: None,
            author: None,
            head_id: None,
            created_at: None,
            observed_at: "2026-11-28T01:00:00Z".into(),
        };

        // Stale OPEN read and stale CLOSED read must never revert a merged link or merged branch PR.
        for (stale_state, stale_title) in [("open", "Old title"), ("closed", "Closed title")] {
            let (reply_tx, reply_rx) = oneshot::channel();
            coord
                .tx
                .send(ActorMessage::SyncPullRequestLink {
                    thread_id: thread_id.clone(),
                    view: Box::new(make_view(stale_state, stale_title)),
                    reply: reply_tx,
                })
                .unwrap();
            let (linked, branch) = reply_rx.await.unwrap();
            assert_eq!(linked.as_deref(), Some("linked"));
            assert!(branch);
        }

        let shell = coord.shell(true).await.unwrap();
        let t = shell["host"]["threads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == thread_id.as_str())
            .unwrap();
        assert_eq!(t["pullRequests"][0]["state"], "merged");
        assert_eq!(t["pullRequests"][0]["title"], "Merged PR");
        assert_eq!(t["worktree"]["git"]["pullRequest"]["state"], "merged");

        coord.shutdown().await;
    }

    #[tokio::test]
    async fn git_publish_and_project_setup_coordinator_wiring_work() {
        let dir = tempdir().unwrap();
        let (coord, client, _project_id, thread_id) = organized_workspace(dir.path()).await;
        let obj = |v: Value| v.as_object().unwrap().clone();

        // git-publish refuses invalid owner/name before touching Git.
        let bad = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "git-publish",
                    "threadId": thread_id,
                    "repository": "-bad/name",
                    "visibility": "private"
                })),
            )
            .await
            .unwrap();
        assert_eq!(bad["error"].as_str(), Some("Name the repository as owner/name."));

        // git-publish refuses a non-Git project folder cleanly.
        let no_git = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "git-publish",
                    "threadId": thread_id,
                    "repository": "org/app",
                    "visibility": "private"
                })),
            )
            .await
            .unwrap();
        assert_eq!(no_git["error"].as_str(), Some("Initialize Git before publishing."));

        // add_project_for_setup adds a new folder once and reuses the same ID on repeat calls.
        let new_folder = dir.path().join("cloned-app");
        std::fs::create_dir_all(&new_folder).unwrap();
        let id1 = coord
            .add_project_for_setup("Cloned App".into(), new_folder.to_string_lossy().into_owned())
            .await
            .unwrap();
        let id2 = coord
            .add_project_for_setup("Cloned App".into(), new_folder.to_string_lossy().into_owned())
            .await
            .unwrap();
        assert_eq!(id1, id2);

        let (_projects_dir, paths, own_folder) = coord.project_setup_context().await.unwrap();
        assert!(paths.iter().any(|p| p.ends_with("cloned-app")));
        assert_eq!(own_folder, dir.path());

        coord.shutdown().await;
    }

    #[tokio::test]
    async fn thread_drafts_and_lifecycle_commands_match_node_behaviour() {
        let dir = tempdir().unwrap();
        let (coord, client, _project_id, thread_id) = organized_workspace(dir.path()).await;
        let obj = |v: Value| v.as_object().unwrap().clone();
        let run_selected = |sel: Option<&str>, cmd: Value| {
            let coord = coord.clone();
            let client = client.clone();
            let sel = sel.map(ToString::to_string);
            async move {
                coord
                    .enqueue_command_with_context(client, obj(cmd), None, None, sel)
                    .unwrap()
                    .await
                    .unwrap()
            }
        };

        // 1. babysit-pull-request & stop-babysitting: retired refusal on known thread, NO_THREAD on unknown.
        let pr_url = "https://github.com/acme/repo/pull/42";
        for cmd_type in ["babysit-pull-request", "stop-babysitting"] {
            let shell = coord
                .run_command(client.clone(), obj(json!({ "type": cmd_type, "threadId": thread_id, "url": pr_url })))
                .await
                .unwrap();
            assert_eq!(shell["error"].as_str(), Some(crate::thread_lifecycle::BABYSITTING_RETIRED));
        }

        // 2. cancel-restart: ok with exact Node notice when none scheduled, refuses unknown thread.
        let cr = coord
            .run_command(client.clone(), obj(json!({ "type": "cancel-restart", "threadId": thread_id })))
            .await
            .unwrap();
        assert_eq!(cr["error"], Value::Null);
        assert_eq!(cr["notice"].as_str(), Some(crate::thread_lifecycle::CANCEL_RESTART_NONE));

        // 3. stop-detached-run: refuses with DETACHED_RUN_ENDED when run is not active.
        let sdr = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "stop-detached-run",
                    "threadId": thread_id,
                    "runId": "00000000-0000-4000-8000-000000000099"
                })),
            )
            .await
            .unwrap();
        assert_eq!(sdr["error"].as_str(), Some(crate::thread_lifecycle::DETACHED_RUN_ENDED));

        // 4. refresh-thread-skills: updates skillCatalogs with error entry without setting top-level error.
        let skills = coord
            .run_command(
                client.clone(),
                obj(json!({ "type": "refresh-thread-skills", "threadId": thread_id, "forceReload": true })),
            )
            .await
            .unwrap();
        let cats = skills["skillCatalogs"].as_array().expect("skillCatalogs array");
        assert_eq!(cats.len(), 1);
        assert_eq!(cats[0]["threadId"], thread_id);
        assert_eq!(cats[0]["status"], "error");

        // 5. start-thread-session: succeeds cleanly without error.
        let started = coord
            .run_command(client.clone(), obj(json!({ "type": "start-thread-session", "threadId": thread_id })))
            .await
            .unwrap();
        assert!(started["host"]["threads"].is_array());

        // 6. regenerate-thread-title: no-op ok on empty thread.
        let regen = coord
            .run_command(client.clone(), obj(json!({ "type": "regenerate-thread-title", "threadId": thread_id })))
            .await
            .unwrap();
        assert!(regen["host"]["threads"].is_array());

        // 7. compose + send (plain & atomic) + cancel-draft on selected socket thread.
        let compose_ok = run_selected(
            Some(&thread_id),
            json!({ "type": "compose", "text": "Saved prompt words" }),
        )
        .await
        .unwrap();
        assert_eq!(compose_ok["error"], Value::Null);
        assert_eq!(compose_ok["threadDrafts"].as_array().unwrap().len(), 1);

        // cancel-draft discards the draft without setting local-only notice for socket clients.
        let canceled = run_selected(Some(&thread_id), json!({ "type": "cancel-draft" }))
            .await
            .unwrap();
        assert_eq!(canceled["error"], Value::Null);
        assert!(canceled["threadDrafts"].as_array().unwrap().is_empty());

        // Sending empty draft refuses with exact Node words.
        let empty_send = run_selected(Some(&thread_id), json!({ "type": "send" }))
            .await
            .unwrap();
        assert_eq!(empty_send["error"], "There is no prompt to send.");

        // Atomic send with mismatched binding refuses without sending.
        let bad_binding = run_selected(
            Some(&thread_id),
            json!({
                "type": "send",
                "draft": {
                    "threadId": thread_id,
                    "text": "Hello",
                    "binding": { "requestId": "req-missing", "questionsDigest": "a".repeat(64) }
                }
            }),
        )
        .await
        .unwrap();
        assert!(bad_binding["error"].as_str().unwrap().contains("changed before Send arrived"));

        // Atomic send with valid text dispatches the prompt cleanly and records delivery.
        let draft_id = "00000000-0000-4000-8000-000000000123";
        let sent = run_selected(
            Some(&thread_id),
            json!({
                "type": "send",
                "draft": {
                    "threadId": thread_id,
                    "draftId": draft_id,
                    "text": "Atomic hello"
                }
            }),
        )
        .await
        .unwrap();
        assert_eq!(sent["error"], Value::Null, "{sent}");

        // Repeating the same atomic draftId with identical content is idempotent.
        let repeat = run_selected(
            Some(&thread_id),
            json!({
                "type": "send",
                "draft": {
                    "threadId": thread_id,
                    "draftId": draft_id,
                    "text": "Atomic hello"
                }
            }),
        )
        .await
        .unwrap();
        assert_eq!(repeat["error"], Value::Null, "{repeat}");

        // Reusing a delivered draftId with different content is refused.
        let conflict = run_selected(
            Some(&thread_id),
            json!({
                "type": "send",
                "draft": {
                    "threadId": thread_id,
                    "draftId": draft_id,
                    "text": "Different words"
                }
            }),
        )
        .await
        .unwrap();
        assert_eq!(
            conflict["error"].as_str(),
            Some("This revision already belongs to a submitted prompt. Use a new draft revision for different content.")
        );

        coord.shutdown().await;
    }

    /// L1 regression (`2936-L1-send-drops-empty-revision`): sending a revision preserves an already-saved
    /// newer empty revision so the client's next save carrying `expectedDraftId: E` succeeds cleanly.
    #[tokio::test]
    async fn send_keeps_empty_draft_revision_so_next_save_succeeds() {
        let dir = tempdir().unwrap();
        let (coord, client, _project_id, thread_id) = organized_workspace(dir.path()).await;
        let obj = |v: Value| v.as_object().unwrap().clone();
        let d_id = "00000000-0000-4000-8000-000000000201";
        let e_id = "00000000-0000-4000-8000-000000000202";
        let f_id = "00000000-0000-4000-8000-000000000203";

        let s1 = coord
            .run_command(client.clone(), obj(json!({ "type": "save-thread-draft", "threadId": thread_id, "draftId": d_id, "text": "Hello" })))
            .await
            .unwrap();
        assert_eq!(s1["error"], Value::Null, "{s1}");

        // Client saves empty revision E replacing D.
        let s2 = coord
            .run_command(
                client.clone(),
                obj(json!({ "type": "save-thread-draft", "threadId": thread_id, "draftId": e_id, "expectedDraftId": d_id, "text": "" })),
            )
            .await
            .unwrap();
        assert_eq!(s2["error"], Value::Null, "{s2}");

        // Accepted send of D clears only D's binding, preserving empty revision E.
        let sent = coord
            .run_command(client.clone(), obj(json!({ "type": "manual-send", "threadId": thread_id, "draftId": d_id, "text": "Hello" })))
            .await
            .unwrap();
        assert_eq!(sent["error"], Value::Null, "{sent}");

        // Next save expecting E succeeds cleanly instead of failing with a conflict.
        let s3 = coord
            .run_command(
                client.clone(),
                obj(json!({ "type": "save-thread-draft", "threadId": thread_id, "draftId": f_id, "expectedDraftId": e_id, "text": "Next" })),
            )
            .await
            .unwrap();
        assert_eq!(s3["error"], Value::Null, "{s3}");
        assert_eq!(s3["threadDrafts"][0]["draftId"], f_id);

        coord.shutdown().await;
    }

    /// L2 regression (`2936-L2-missing-digest-matches`): delivered prompt digests are recorded for
    /// `manual-send` and persisted across coordinator restarts so reusing a delivered `draftId` with
    /// different text is always refused while identical content stays idempotent.
    #[tokio::test]
    async fn delivered_digest_blocks_reuse_after_manual_send_and_across_restart() {
        let dir = tempdir().unwrap();
        let (coord, client, _project_id, thread_id) = organized_workspace(dir.path()).await;
        let obj = |v: Value| v.as_object().unwrap().clone();
        let d1 = "00000000-0000-4000-8000-000000000301";
        let d2 = "00000000-0000-4000-8000-000000000302";

        // 1. manual-send records deliveredPromptDigests so atomic send with different words is refused.
        let ms = coord
            .run_command(client.clone(), obj(json!({ "type": "manual-send", "threadId": thread_id, "draftId": d1, "text": "First words" })))
            .await
            .unwrap();
        assert_eq!(ms["error"], Value::Null, "{ms}");

        let different = coord
            .enqueue_command_with_context(
                client.clone(),
                obj(json!({ "type": "send", "draft": { "threadId": thread_id, "draftId": d1, "text": "Different words" } })),
                None,
                None,
                Some(thread_id.clone()),
            )
            .unwrap()
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            different["error"].as_str(),
            Some("This revision already belongs to a submitted prompt. Use a new draft revision for different content.")
        );

        let same = coord
            .enqueue_command_with_context(
                client.clone(),
                obj(json!({ "type": "send", "draft": { "threadId": thread_id, "draftId": d1, "text": "First words" } })),
                None,
                None,
                Some(thread_id.clone()),
            )
            .unwrap()
            .await
            .unwrap()
            .unwrap();
        assert_eq!(same["error"], Value::Null, "{same}");

        // 2. Interrupt the mock turn, then atomic send persists its digest across a coordinator restart.
        coord
            .run_command(client.clone(), obj(json!({ "type": "interrupt", "threadId": thread_id })))
            .await
            .unwrap();
        let s2 = coord
            .enqueue_command_with_context(
                client.clone(),
                obj(json!({ "type": "send", "draft": { "threadId": thread_id, "draftId": d2, "text": "Persisted words" } })),
                None,
                None,
                Some(thread_id.clone()),
            )
            .unwrap()
            .await
            .unwrap()
            .unwrap();
        assert_eq!(s2["error"], Value::Null, "{s2}");
        coord.shutdown().await;

        let coord2 = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000001".into(),
            false,
            mock_providers(),
        )
        .unwrap();

        let replay_same = coord2
            .enqueue_command_with_context(
                client.clone(),
                obj(json!({ "type": "send", "draft": { "threadId": thread_id, "draftId": d2, "text": "Persisted words" } })),
                None,
                None,
                Some(thread_id.clone()),
            )
            .unwrap()
            .await
            .unwrap()
            .unwrap();
        assert_eq!(replay_same["error"], Value::Null, "{replay_same}");

        let replay_diff = coord2
            .enqueue_command_with_context(
                client.clone(),
                obj(json!({ "type": "send", "draft": { "threadId": thread_id, "draftId": d2, "text": "Tampered words" } })),
                None,
                None,
                Some(thread_id.clone()),
            )
            .unwrap()
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            replay_diff["error"].as_str(),
            Some("This revision already belongs to a submitted prompt. Use a new draft revision for different content.")
        );

        coord2.shutdown().await;
    }

    /// L3 regression (`2936-L3-title-ignores-history-setting`): `regenerate-thread-title` does not invoke
    /// `write_short_text` when `historyEnabled: false` or `threadTitles: false` in `settings.json`, and
    /// regenerates the title when both are enabled.
    #[tokio::test]
    async fn regenerate_thread_title_respects_history_and_thread_titles_settings() {
        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("project");
        std::fs::create_dir_all(&project_dir).unwrap();
        let codex = Arc::new(MockProviderAdapter::new("codex"));
        codex.answer_side_call(Ok(Some("Renamed Title".into())));
        let mut providers = mock_providers();
        providers.insert("codex".into(), codex.clone());

        let coord = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000001".into(),
            false,
            providers,
        )
        .unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test".into(), may_answer: true };
        let obj = |v: Value| v.as_object().unwrap().clone();
        let project_shell = coord
            .run_command(
                client.clone(),
                obj(json!({ "type": "create-project", "provider": "codex", "title": "P", "path": project_dir.to_string_lossy(), "useExisting": true })),
            )
            .await
            .unwrap();
        let project_id = project_shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let thread_id = "00000000-0000-4000-8000-000000000401";
        coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "create-thread",
                    "threadId": thread_id,
                    "projectId": project_id,
                    "title": "New thread",
                    "titleSource": "default",
                    "modelId": "native:codex:model:fixture-model",
                    "workingCopy": "shared",
                    "managed": false
                })),
            )
            .await
            .unwrap();
        // Seed a completed first exchange in the thread store.
        let store = ThreadStore::open(&dir.path().join("threads.sqlite")).unwrap();
        for (id, role, text) in [("m1", "user", "Fix the widget"), ("m2", "assistant", "Done.")] {
            let msg = StoredMessage {
                id: id.into(),
                role: role.into(),
                text: text.into(),
                created_at: "2026-11-28T00:00:00.000Z".into(),
                command_id: None,
                turn_message_id: None,
                attachments: None,
                watcher_own_change: None,
                watcher_observed_changes: None,
                provider_error: None,
                handover: None,
            };
            store.append_event(thread_id, &ThreadEvent::MessageAdded { at: msg.created_at.clone(), message: msg, redacted: None }).unwrap();
        }
        drop(store);

        let settings_path = dir.path().join("settings.json");

        // historyEnabled: false -> no side call, title unchanged.
        std::fs::write(&settings_path, r#"{"historyEnabled": false, "threadTitles": true}"#).unwrap();
        let s_no_hist = coord
            .run_command(client.clone(), obj(json!({ "type": "regenerate-thread-title", "threadId": thread_id })))
            .await
            .unwrap();
        assert!(codex.side_calls().is_empty(), "must not call provider when historyEnabled is false");
        assert_eq!(s_no_hist["host"]["threads"][0]["title"], "New thread");

        // threadTitles: false -> no side call, title unchanged.
        std::fs::write(&settings_path, r#"{"historyEnabled": true, "threadTitles": false}"#).unwrap();
        let s_no_titles = coord
            .run_command(client.clone(), obj(json!({ "type": "regenerate-thread-title", "threadId": thread_id })))
            .await
            .unwrap();
        assert!(codex.side_calls().is_empty(), "must not call provider when threadTitles is false");
        assert_eq!(s_no_titles["host"]["threads"][0]["title"], "New thread");

        // Both enabled -> calls provider and renames thread.
        std::fs::write(&settings_path, r#"{"historyEnabled": true, "threadTitles": true}"#).unwrap();
        let s_ok = coord
            .run_command(client.clone(), obj(json!({ "type": "regenerate-thread-title", "threadId": thread_id })))
            .await
            .unwrap();
        assert_eq!(codex.side_calls().len(), 1);
        assert_eq!(s_ok["host"]["threads"][0]["title"], "Renamed Title");

        coord.shutdown().await;
    }

    #[tokio::test]
    async fn owlets_and_client_updates_commands_match_node_behaviour() {
        let dir = tempdir().unwrap();
        let (coord, client, _project_id, thread_id) = organized_workspace(dir.path()).await;
        let obj = |v: Value| v.as_object().unwrap().clone();

        // 1. check-client-updates & dismiss-client-updates.
        let dismissed = coord
            .run_command(client.clone(), obj(json!({ "type": "dismiss-client-updates" })))
            .await
            .unwrap();
        assert_eq!(dismissed["error"], Value::Null);
        assert!(dismissed["clientUpdatesDismissedAt"].is_string());

        let checked = coord
            .run_command(client.clone(), obj(json!({ "type": "check-client-updates" })))
            .await
            .unwrap();
        assert_eq!(checked["error"], Value::Null);
        assert!(checked.get("clientUpdatesDismissedAt").is_none());

        // 2. queue-client-updates & cancel-client-updates refusals match Node wording.
        let q_grok = coord
            .run_command(client.clone(), obj(json!({ "type": "queue-client-updates", "providers": ["grok"] })))
            .await
            .unwrap();
        assert_eq!(
            q_grok["error"].as_str(),
            Some("Sotto has not checked Grok Build yet. Check again, then update it.")
        );
        let q_codex = coord
            .run_command(client.clone(), obj(json!({ "type": "queue-client-updates", "providers": ["codex"] })))
            .await
            .unwrap();
        assert_eq!(
            q_codex["error"].as_str(),
            Some("Codex is already at the published version.")
        );
        let c_grok = coord
            .run_command(client.clone(), obj(json!({ "type": "cancel-client-updates", "providers": ["grok"] })))
            .await
            .unwrap();
        assert_eq!(
            c_grok["error"].as_str(),
            Some("That update is not waiting any more. Nothing was changed.")
        );

        // 3. set-owlet on a non-owlet thread refuses privately without touching global error.
        let not_owlet = coord
            .run_command(client.clone(), obj(json!({ "type": "set-owlet", "threadId": thread_id, "name": "Renamed" })))
            .await
            .unwrap();
        assert_eq!(not_owlet["error"].as_str(), Some(crate::owlets::OWLET_REFUSAL_NOT_OWLET));

        // 4. create-owlet creates folder, project, and owlet thread quietly.
        let owlet_tid = "00000000-0000-4000-8000-000000000901";
        let created = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "create-owlet",
                    "threadId": owlet_tid,
                    "name": "Probe owlet",
                    "role": "Answers probes",
                    "modelId": "native:codex:model:fixture-model"
                })),
            )
            .await
            .unwrap();
        assert_eq!(created["error"], Value::Null, "{created}");
        assert!(dir.path().join("owlets").join("Probe owlet").is_dir());
        let owlet_thread = created["host"]["threads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == owlet_tid)
            .expect("owlet thread should exist");
        assert_eq!(owlet_thread["title"], "Probe owlet");
        assert_eq!(owlet_thread["owlet"], json!({ "name": "Probe owlet", "role": "Answers probes" }));

        // Duplicate name and duplicate threadId are refused privately.
        let dup_name = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "create-owlet",
                    "threadId": "00000000-0000-4000-8000-000000000902",
                    "name": "probe owlet",
                    "role": "Other",
                    "modelId": "native:codex:model:fixture-model"
                })),
            )
            .await
            .unwrap();
        assert_eq!(dup_name["error"].as_str(), Some(crate::owlets::OWLET_REFUSAL_TAKEN));

        let dup_id = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "create-owlet",
                    "threadId": owlet_tid,
                    "name": "Second owlet",
                    "role": "Other",
                    "modelId": "native:codex:model:fixture-model"
                })),
            )
            .await
            .unwrap();
        assert_eq!(dup_id["error"].as_str(), Some(crate::owlets::OWLET_REFUSAL_EXISTS));

        // 5. set-owlet updates name, role, and title on the owlet thread.
        let updated = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "set-owlet",
                    "threadId": owlet_tid,
                    "name": "Renamed owlet",
                    "role": "Updated role"
                })),
            )
            .await
            .unwrap();
        assert_eq!(updated["error"], Value::Null, "{updated}");
        let owlet_thread = updated["host"]["threads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == owlet_tid)
            .unwrap();
        assert_eq!(owlet_thread["title"], "Renamed owlet");
        assert_eq!(owlet_thread["owlet"], json!({ "name": "Renamed owlet", "role": "Updated role" }));

        // Original folder name ("Probe owlet") is still reserved against a new owlet!
        let folder_clash = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "create-owlet",
                    "threadId": "00000000-0000-4000-8000-000000000903",
                    "name": "Probe owlet",
                    "role": "Folder clash",
                    "modelId": "native:codex:model:fixture-model"
                })),
            )
            .await
            .unwrap();
        assert_eq!(folder_clash["error"].as_str(), Some(crate::owlets::OWLET_REFUSAL_TAKEN));

        coord.shutdown().await;
    }

    #[tokio::test]
    async fn owlet_sends_pass_instructions_and_inherited_default_mode_is_allowed_without_may_answer() {
        let dir = tempdir().unwrap();
        let mock = Arc::new(MockProviderAdapter::new("codex"));
        let mut providers = mock_providers();
        providers.insert("codex".into(), mock.clone());
        let coord = CoordinatorHandle::spawn(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000001".into(),
            false,
            providers,
        )
        .unwrap();
        let obj = |v: Value| v.as_object().unwrap().clone();
        let owner = ClientContext { client_id: "owner".into(), user: "owner".into(), may_answer: true };
        let readonly_peer = ClientContext { client_id: "peer".into(), user: "peer".into(), may_answer: false };

        // Set host new-thread default runtime mode to `full-access`.
        let cfg = coord
            .run_command(
                owner.clone(),
                obj(json!({ "type": "configure", "patch": { "newThreadRuntimeMode": "full-access" } })),
            )
            .await
            .unwrap();
        assert_eq!(cfg["error"], Value::Null, "{cfg}");

        // A peer without `may_answer` omitting `runtimeMode` inherits the host default without refusal (N2).
        let owlet_tid = "00000000-0000-4000-8000-000000000951";
        let created = coord
            .run_command(
                readonly_peer.clone(),
                obj(json!({
                    "type": "create-owlet",
                    "threadId": owlet_tid,
                    "name": "Helper",
                    "role": "Checks builds",
                    "modelId": "native:codex:model:fixture-model"
                })),
            )
            .await
            .unwrap();
        assert_eq!(created["error"], Value::Null, "{created}");

        // Naming a non-approval-required `runtimeMode` explicitly when `may_answer == false` IS refused.
        let refused = coord
            .run_command(
                readonly_peer.clone(),
                obj(json!({
                    "type": "create-owlet",
                    "threadId": "00000000-0000-4000-8000-000000000952",
                    "name": "Explicit",
                    "role": "Checks builds",
                    "modelId": "native:codex:model:fixture-model",
                    "runtimeMode": "full-access"
                })),
            )
            .await
            .unwrap();
        assert_eq!(refused["error"].as_str(), Some(REMOTE_PERMISSION_DENIED));

        // Sending on the owlet thread passes `owlet_instructions` to the provider adapter (L2).
        let sent = coord
            .run_command(
                owner.clone(),
                obj(json!({
                    "type": "manual-send",
                    "threadId": owlet_tid,
                    "text": "Hello owlet"
                })),
            )
            .await
            .unwrap();
        assert_eq!(sent["error"], Value::Null, "{sent}");
        let instructions = mock.sent_owlet_instructions();
        assert_eq!(instructions.len(), 1);
        assert_eq!(instructions[0].0, owlet_tid);
        let expected_instr = crate::owlets::owlet_instructions(&crate::owlets::AgentOwlet {
            name: "Helper".into(),
            role: "Checks builds".into(),
        });
        assert_eq!(instructions[0].1.as_deref(), Some(expected_instr.as_str()));

        // Updating the owlet via `set-owlet` notifies the provider that thread instructions changed.
        let _ = coord
            .run_command(
                owner.clone(),
                obj(json!({
                    "type": "set-owlet",
                    "threadId": owlet_tid,
                    "name": "Helper Two",
                    "role": "Reviews diffs"
                })),
            )
            .await
            .unwrap();
        tokio::task::yield_now().await;
        assert!(mock.instruction_resets().iter().any(|id| id == owlet_tid));

        coord.shutdown().await;
    }

    #[tokio::test]
    async fn bring_changes_back_fast_forwards_merges_handles_away_and_strips_on_save() {
        let dir = tempdir().unwrap();
        let base = PathBuf::from(
            crate::worktree_reclaim::existing_folder(dir.path().to_str().unwrap()).unwrap(),
        );
        let repo = base.join("repo");
        let child_wt = base.join("child-wt");
        std::fs::create_dir_all(&repo).unwrap();
        let git_cmd = |cwd: &Path, args: &[&str]| {
            let out = Command::new("git")
                .args(args)
                .current_dir(cwd)
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .output()
                .unwrap();
            assert!(out.status.success(), "git {:?} failed: {}", args, String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        git_cmd(&repo, &["init", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "init\n").unwrap();
        git_cmd(&repo, &["add", "a.txt"]);
        git_cmd(&repo, &["commit", "-m", "Init"]);
        git_cmd(&repo, &["worktree", "add", "-b", "sotto/child", child_wt.to_str().unwrap(), "main"]);
        std::fs::write(child_wt.join("b.txt"), "from-child\n").unwrap();
        git_cmd(&child_wt, &["add", "b.txt"]);
        git_cmd(&child_wt, &["commit", "-m", "Child change"]);

        let parent_tid = "00000000-0000-4000-8000-000000000a01";
        let child_tid = "00000000-0000-4000-8000-000000000a02";
        let workspace = json!({
            "snapshot": {
                "hostId": "00000000-0000-4000-8000-000000000001",
                "connected": false,
                "name": "Codex",
                "version": "1",
                "capabilities": {},
                "models": [],
                "projects": [{
                    "id": "p-1",
                    "title": "Repo",
                    "path": repo.to_string_lossy()
                }],
                "threads": [
                    {
                        "id": parent_tid,
                        "projectId": "p-1",
                        "providerId": "codex",
                        "title": "Parent",
                        "status": "idle",
                        "modelId": "native:codex:model:fixture-model",
                        "workingDirectory": repo.to_string_lossy(),
                        "worktree": {
                            "mode": "shared",
                            "status": "ready",
                            "path": repo.to_string_lossy(),
                            "repositoryRoot": repo.to_string_lossy(),
                            "branch": "main"
                        }
                    },
                    {
                        "id": child_tid,
                        "projectId": "p-1",
                        "providerId": "codex",
                        "title": "Child",
                        "status": "idle",
                        "modelId": "native:codex:model:fixture-model",
                        "delegatedBy": parent_tid,
                        "workingDirectory": child_wt.to_string_lossy(),
                        "worktree": {
                            "mode": "independent",
                            "status": "ready",
                            "path": child_wt.to_string_lossy(),
                            "repositoryRoot": repo.to_string_lossy(),
                            "branch": "sotto/child",
                            "baseBranch": "main"
                        }
                    }
                ]
            },
            "projectAliases": [],
            "creations": [],
            "clearedThreadIds": []
        });
        std::fs::write(base.join("workspace.json"), workspace.to_string()).unwrap();

        let coord = CoordinatorHandle::spawn(
            base.clone(),
            "00000000-0000-4000-8000-000000000001".into(),
            false,
            mock_providers(),
        )
        .unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test".into(), may_answer: false };
        let obj = |v: Value| v.as_object().unwrap().clone();

        // 1. Fast-forward bring-changes-back puts b.txt onto main and records `bringBack` on child.
        let action1 = "7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a71";
        let ff = coord
            .run_command(
                client.clone(),
                obj(json!({ "type": "bring-changes-back", "threadId": child_tid, "actionId": action1 })),
            )
            .await
            .unwrap();
        assert_eq!(ff["error"], Value::Null, "{ff}");
        let child_rec = ff["host"]["threads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == child_tid)
            .unwrap();
        assert_eq!(child_rec["bringBack"]["status"], "done");
        assert_eq!(child_rec["bringBack"]["how"], "fast-forward");
        assert!(repo.join("b.txt").is_file());

        // 2. Diverge cleanly -> first press asks, stale mergeCommit refuses, valid mergeCommit merges.
        std::fs::write(repo.join("m.txt"), "main\n").unwrap();
        git_cmd(&repo, &["add", "m.txt"]);
        git_cmd(&repo, &["commit", "-m", "Main work"]);
        std::fs::write(child_wt.join("c.txt"), "child\n").unwrap();
        git_cmd(&child_wt, &["add", "c.txt"]);
        git_cmd(&child_wt, &["commit", "-m", "Child work"]);

        let action2 = "7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a72";
        let asks = coord
            .run_command(
                client.clone(),
                obj(json!({ "type": "bring-changes-back", "threadId": child_tid, "actionId": action2 })),
            )
            .await
            .unwrap();
        assert_eq!(asks["error"], Value::Null, "{asks}");
        let child_asks = asks["host"]["threads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == child_tid)
            .unwrap();
        assert_eq!(child_asks["bringBack"]["status"], "asks");

        // Wrong mergeCommit ID refuses privately/admission-level with BRING_BACK_QUESTION_GONE.
        let stale = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "bring-changes-back",
                    "threadId": child_tid,
                    "actionId": "7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a79",
                    "mergeCommit": "7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a99"
                })),
            )
            .await
            .unwrap();
        assert_eq!(stale["error"].as_str(), Some(crate::bring_back::BRING_BACK_QUESTION_GONE));

        // Matching mergeCommit completes the merge commit.
        let merged = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "bring-changes-back",
                    "threadId": child_tid,
                    "actionId": "7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a73",
                    "mergeCommit": action2
                })),
            )
            .await
            .unwrap();
        assert_eq!(merged["error"], Value::Null, "{merged}");
        let child_merged = merged["host"]["threads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == child_tid)
            .unwrap();
        assert_eq!(child_merged["bringBack"]["status"], "done");
        assert_eq!(child_merged["bringBack"]["how"], "merge-commit");
        assert!(repo.join("c.txt").is_file());

        // 3. `away` mode brings an incoming ref into parent and deletes the incoming ref afterwards.
        let move_id = "4b5c6d7e-8f90-4a1b-8c2d-3e4f5a6b7c8d";
        let away_wt = base.join("away-wt");
        git_cmd(&repo, &["worktree", "add", "-b", "away/feat", away_wt.to_str().unwrap(), "main"]);
        std::fs::write(away_wt.join("remote.txt"), "remote\n").unwrap();
        git_cmd(&away_wt, &["add", "remote.txt"]);
        git_cmd(&away_wt, &["commit", "-m", "Remote commit"]);
        let away_sha = git_cmd(&away_wt, &["rev-parse", "HEAD"]).trim().to_string();
        let incoming_ref = format!("refs/sotto/incoming/{move_id}/away/feat");
        git_cmd(&repo, &["update-ref", &incoming_ref, &away_sha]);

        let arrived = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "bring-changes-back",
                    "threadId": parent_tid,
                    "actionId": "7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a74",
                    "away": { "moveId": move_id, "from": "Forge / Remote", "target": "main" }
                })),
            )
            .await
            .unwrap();
        assert_eq!(arrived["error"], Value::Null, "{arrived}");
        let parent_rec = arrived["host"]["threads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == parent_tid)
            .unwrap();
        assert_eq!(parent_rec["broughtBack"]["status"], "done");
        assert_eq!(parent_rec["broughtBack"]["how"], "fast-forward");
        assert_eq!(parent_rec["broughtBack"]["from"], "Forge / Remote");
        assert!(repo.join("remote.txt").is_file());
        // Incoming ref was deleted after bringing back.
        let remaining_refs = git_cmd(&repo, &["for-each-ref", &incoming_ref]);
        assert!(remaining_refs.trim().is_empty(), "incoming ref must be deleted: {remaining_refs}");

        // 4. Persisting workspace.json never writes `bringBack` or `broughtBack`.
        let _ = coord
            .run_command(client, obj(json!({ "type": "rename-thread", "threadId": child_tid, "title": "Child Renamed" })))
            .await
            .unwrap();
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(base.join("workspace.json")).unwrap()).unwrap();
        for t in saved["snapshot"]["threads"].as_array().unwrap() {
            assert!(t.get("bringBack").is_none(), "bringBack must never be saved: {t}");
            assert!(t.get("broughtBack").is_none(), "broughtBack must never be saved: {t}");
        }

        coord.shutdown().await;
    }

    #[tokio::test]
    async fn continue_agent_and_fork_thread_handover_lifecycle_and_splitting() {
        struct RecordingAdapter {
            id: &'static str,
            name: &'static str,
            model_id: String,
            sent_texts: Arc<std::sync::Mutex<Vec<String>>>,
            events_tx: Arc<std::sync::Mutex<Option<mpsc::UnboundedSender<ProviderEvent>>>>,
        }
        impl ProviderAdapter for RecordingAdapter {
            fn id(&self) -> &str { self.id }
            fn name(&self) -> &str { self.name }
            fn status(&self) -> AgentProviderStatus {
                AgentProviderStatus {
                    id: self.id.into(),
                    name: self.name.into(),
                    connection: "connected".into(),
                    version: "1.0.0".into(),
                    capabilities: AgentCapabilities {
                        projects: true,
                        threads: true,
                        submit: true,
                        reconcile: true,
                        observe: true,
                        interrupt: true,
                        message_origin: true,
                        permissions: true,
                        questions: true,
                        ..Default::default()
                    },
                    error: None,
                }
            }
            fn models(&self) -> Vec<AgentModel> {
                vec![AgentModel {
                    id: self.model_id.clone(),
                    name: "Fixture".into(),
                    provider: self.name.into(),
                    provider_id: self.id.into(),
                    ready: true,
                    default_reasoning_effort: Some("medium".into()),
                    reasoning_efforts: Some(vec!["low".into(), "medium".into()]),
                    runtime_modes: Some(vec!["approval-required".into(), "auto-accept-edits".into()]),
                    provider_modes: None,
                    supports_images: Some(true),
                }]
            }
            fn connect(&self, events: mpsc::UnboundedSender<ProviderEvent>) -> BoxFuture<'_, Result<(), String>> {
                *self.events_tx.lock().unwrap() = Some(events);
                Box::pin(async { Ok(()) })
            }
            fn disconnect(&self) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
            fn create_thread(&self, _: String, _: String, _: Option<String>, _: Option<String>, _: Option<String>) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn send_message(&self, req: SendMessageRequest) -> BoxFuture<'_, Result<SendMessageAck, String>> {
                self.sent_texts.lock().unwrap().push(req.text);
                Box::pin(async move {
                    Ok(SendMessageAck {
                        message_id: req.message_id,
                        turn_id: "turn-1".into(),
                        status: "accepted".into(),
                        provider_latency_ms: 1,
                    })
                })
            }
            fn answer_request(&self, _: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
            fn interrupt(&self, _: String) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
            fn compact(&self, _: String) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
        }

        let dir = tempfile::tempdir().unwrap();
        let proj_dir = dir.path().join("proj");
        std::fs::create_dir_all(&proj_dir).unwrap();

        let claude_model = public_provider_entity_id("claude", "model", "sonnet");
        let grok_model = public_provider_entity_id("grok", "model", "grok-4");
        let claude_sent = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let grok_sent = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let claude_events = Arc::new(std::sync::Mutex::new(None));
        let grok_events = Arc::new(std::sync::Mutex::new(None));

        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert(
            "claude".into(),
            Arc::new(RecordingAdapter { id: "claude", name: "Claude Code", model_id: claude_model.clone(), sent_texts: Arc::clone(&claude_sent), events_tx: Arc::clone(&claude_events) }),
        );
        providers.insert(
            "grok".into(),
            Arc::new(RecordingAdapter { id: "grok", name: "Grok Build", model_id: grok_model.clone(), sent_texts: Arc::clone(&grok_sent), events_tx: Arc::clone(&grok_events) }),
        );

        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "host-ts".into(), true, providers).unwrap();
        let client = ClientContext { client_id: "desktop-1".into(), user: "Zach".into(), may_answer: true };
        let obj = |v: Value| v.as_object().unwrap().clone();

        let _ = coord.run_command(client.clone(), obj(json!({ "type": "connect", "provider": "claude" }))).await.unwrap();
        let _ = coord.run_command(client.clone(), obj(json!({ "type": "connect", "provider": "grok" }))).await.unwrap();

        let p_shell = coord
            .run_command(client.clone(), obj(json!({ "type": "create-project", "provider": "claude", "title": "App", "path": proj_dir.to_string_lossy(), "useExisting": true })))
            .await
            .unwrap();
        let project_id = p_shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();

        // 1. Seed a Claude source thread + subagents.sqlite rows (done, running, unknown).
        let src_claude = "11111111-1111-4111-8111-111111111101";
        let _ = coord
            .run_command(client.clone(), obj(json!({
                "type": "create-thread", "projectId": project_id, "title": "Parent Claude", "modelId": claude_model, "threadId": src_claude
            })))
            .await
            .unwrap();
        {
            drop(SubagentStore::open(&dir.path().join("subagents.sqlite")).unwrap());
            let conn = rusqlite::Connection::open(dir.path().join("subagents.sqlite")).unwrap();
            let row_done = json!({ "id": "ag-done", "kind": "agent", "title": "Code Reviewer", "model": "claude-opus-4-6", "status": "completed", "assignmentId": "asg-1" }).to_string();
            let row_run = json!({ "id": "ag-run", "kind": "agent", "title": "Worker", "status": "running", "assignmentId": "asg-2" }).to_string();
            let row_unk = json!({ "id": "ag-unk", "kind": "agent", "title": "Ghost", "status": "unknown", "assignmentId": "asg-3" }).to_string();
            let asg_done = json!({ "id": "asg-1", "prompt": "Check the auth diff", "result": "Auth diff looks clean" }).to_string();
            conn.execute("INSERT INTO subagent_rows (thread_id, agent_id, sequence, status, value) VALUES (?1, 'ag-done', 1, 'completed', ?2)", rusqlite::params![src_claude, row_done]).unwrap();
            conn.execute("INSERT INTO subagent_rows (thread_id, agent_id, sequence, status, value) VALUES (?1, 'ag-run', 2, 'running', ?2)", rusqlite::params![src_claude, row_run]).unwrap();
            conn.execute("INSERT INTO subagent_rows (thread_id, agent_id, sequence, status, value) VALUES (?1, 'ag-unk', 3, 'unknown', ?2)", rusqlite::params![src_claude, row_unk]).unwrap();
            conn.execute("INSERT INTO subagent_assignments (thread_id, agent_id, assignment_id, sequence, value, fingerprint, observed_at) VALUES (?1, 'ag-done', 'asg-1', 1, ?2, 'f1', '2026-11-28T00:00:00Z')", rusqlite::params![src_claude, asg_done]).unwrap();
        }

        // Running & unknown agents refuse in place (L7: shared shell error stays null for other clients).
        let r_run = coord
            .run_command(client.clone(), obj(json!({ "type": "continue-agent", "threadId": src_claude, "agentId": "ag-run", "newThreadId": "22222222-2222-4222-8222-222222222201" })))
            .await
            .unwrap();
        assert_eq!(r_run["error"].as_str(), Some(crate::thread_starts::AGENT_STILL_WORKING));
        let other_shell = coord.shell(true).await.unwrap();
        assert_eq!(other_shell["error"], Value::Null, "refused continue-agent must not pollute global error banner");

        let r_unk = coord
            .run_command(client.clone(), obj(json!({ "type": "continue-agent", "threadId": src_claude, "agentId": "ag-unk", "newThreadId": "22222222-2222-4222-8222-222222222202" })))
            .await
            .unwrap();
        assert_eq!(r_unk["error"].as_str(), Some(crate::thread_starts::AGENT_NOT_SEEN_FINISHING));
        assert_eq!(coord.shell(true).await.unwrap()["error"], Value::Null);

        // Completed Claude agent starts via thin handover.
        let cont_tid = "22222222-2222-4222-8222-222222222203";
        let cont_shell = coord
            .run_command(client.clone(), obj(json!({ "type": "continue-agent", "threadId": src_claude, "agentId": "ag-done", "newThreadId": cont_tid })))
            .await
            .unwrap();
        assert_eq!(cont_shell["error"], Value::Null, "{cont_shell}");
        let cont_thread = cont_shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == cont_tid).unwrap();
        assert_eq!(cont_thread["title"], "Code Reviewer");
        assert_eq!(cont_thread["startedFrom"]["from"], "agent");
        assert_eq!(cont_thread["startedFrom"]["route"], "handover");
        assert_eq!(cont_thread["startedFrom"]["handover"]["thin"], true);
        assert!(cont_thread["startedFrom"]["handover"].get("sent").is_none());

        // `start_handover` returns the handover text with closing marker before first send.
        let preview = coord.start_handover(cont_tid.into()).await.unwrap().expect("handover preview");
        assert!(preview.contains("Check the auth diff"), "{preview}");
        assert!(preview.contains("Auth diff looks clean"), "{preview}");
        assert!(preview.ends_with(crate::thread_starts::START_HANDOVER_CLOSE), "{preview}");

        // First send prepends the handover prefix to the adapter, records `sent`, clears `start_handover`, and splits on outbound `detail`.
        let send_shell = coord
            .run_command(client.clone(), obj(json!({ "type": "manual-send", "threadId": cont_tid, "text": "Please double-check tokens", "draftId": "33333333-3333-4333-8333-333333333301" })))
            .await
            .unwrap();
        assert_eq!(send_shell["error"], Value::Null, "{send_shell}");
        {
            let texts = claude_sent.lock().unwrap();
            assert_eq!(texts.len(), 1);
            assert!(texts[0].contains("Auth diff looks clean"));
            assert!(texts[0].ends_with("Please double-check tokens"));
        }
        assert!(coord.start_handover(cont_tid.into()).await.unwrap().is_none(), "start_handover is null once sent");
        let detail = coord.detail(cont_tid.into()).await.unwrap().expect("detail");
        assert_eq!(detail.messages.len(), 1);
        assert_eq!(detail.messages[0].text, "Please double-check tokens");
        let split_ho = detail.messages[0].handover.as_ref().expect("split handover on outbound detail");
        assert_eq!(split_ho["provider"], "claude");
        assert!(split_ho["text"].as_str().unwrap().contains("Auth diff looks clean"));

        // L1: TurnStarted and TurnCompleted must preserve the handover-split summary (`lastUser` stays user's words).
        {
            let tx = claude_events.lock().unwrap().clone().expect("claude events tx");
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: cont_tid.into(),
                turn_id: "turn-1".into(),
                after_message_id: None,
                activity: json!({ "id": "turn-1", "kind": "turn", "status": "running", "title": "Turn" }),
            });
            let _ = tx.send(ProviderEvent::TurnCompleted {
                thread_id: cont_tid.into(),
                turn_id: "turn-1".into(),
                status: "completed".into(),
            });
        }
        // Round-trip a shell read so the actor drains both ProviderEvents before checking summary.
        let after_turn_shell = coord.shell(true).await.unwrap();
        let after_thread = after_turn_shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == cont_tid).unwrap();
        assert_eq!(after_thread["summary"]["lastUser"]["text"].as_str(), Some("Please double-check tokens"));

        // 2. Non-native provider (`grok`) `fork-thread` uses reply handover up to the chosen assistant reply.
        let src_grok = "11111111-1111-4111-8111-111111111102";
        let _ = coord
            .run_command(client.clone(), obj(json!({
                "type": "create-thread", "projectId": project_id, "title": "Grok Thread", "modelId": grok_model, "threadId": src_grok
            })))
            .await
            .unwrap();
        {
            let store = ThreadStore::open(&dir.path().join("threads.sqlite")).unwrap();
            for (id, role, text) in [
                ("g-u1", "user", "Step one"),
                ("g-a1", "assistant", "Done step one"),
                ("g-u2", "user", "Step two"),
                ("g-a2", "assistant", "Done step two"),
            ] {
                let m = StoredMessage {
                    id: id.into(),
                    role: role.into(),
                    text: text.into(),
                    created_at: "2026-11-28T10:00:00Z".into(),
                    command_id: None,
                    turn_message_id: None,
                    attachments: None,
                    watcher_own_change: None,
                    watcher_observed_changes: None,
                    provider_error: None,
                    handover: None,
                };
                store.append_event(src_grok, &ThreadEvent::MessageAdded { at: m.created_at.clone(), message: m, redacted: None }).unwrap();
            }
        }
        // Forking a user message refuses with FORK_REPLY_GONE.
        let bad_fork = coord
            .run_command(client.clone(), obj(json!({ "type": "fork-thread", "threadId": src_grok, "messageId": "g-u1", "newThreadId": "22222222-2222-4222-8222-222222222204" })))
            .await
            .unwrap();
        assert_eq!(bad_fork["error"].as_str(), Some(crate::thread_starts::FORK_REPLY_GONE));

        let fork_tid = "22222222-2222-4222-8222-222222222205";
        let fork_shell = coord
            .run_command(client.clone(), obj(json!({ "type": "fork-thread", "threadId": src_grok, "messageId": "g-a1", "newThreadId": fork_tid })))
            .await
            .unwrap();
        assert_eq!(fork_shell["error"], Value::Null, "{fork_shell}");
        let fork_ho = coord.start_handover(fork_tid.into()).await.unwrap().expect("reply handover");
        assert!(fork_ho.contains("Step one") && fork_ho.contains("Done step one"), "{fork_ho}");
        assert!(!fork_ho.contains("Step two"), "messages after target reply must be excluded: {fork_ho}");

        // If source messages disappear before first send, send refuses with START_HANDOVER_UNREADABLE and drops handover so retry sends cleanly.
        {
            let store = ThreadStore::open(&dir.path().join("threads.sqlite")).unwrap();
            store.forget_many(&[src_grok.to_string()]).unwrap();
        }
        let unreadable = coord
            .run_command(client.clone(), obj(json!({ "type": "manual-send", "threadId": fork_tid, "text": "Retry prompt", "draftId": "33333333-3333-4333-8333-333333333302" })))
            .await
            .unwrap();
        assert_eq!(unreadable["error"].as_str(), Some(crate::thread_starts::START_HANDOVER_UNREADABLE));
        assert!(grok_sent.lock().unwrap().is_empty());

        let retry = coord
            .run_command(client.clone(), obj(json!({ "type": "manual-send", "threadId": fork_tid, "text": "Retry prompt", "draftId": "33333333-3333-4333-8333-333333333303" })))
            .await
            .unwrap();
        assert_eq!(retry["error"], Value::Null, "{retry}");
        assert_eq!(grok_sent.lock().unwrap().as_slice(), &["Retry prompt"]);

        coord.shutdown().await;
    }

    #[tokio::test]
    async fn fork_thread_native_provider_populates_history_and_rolls_back_on_refusal() {
        /// What each fork saw: its own thread's facts, then an unknown thread's.
        type FactsSeen = Arc<std::sync::Mutex<Vec<(Option<ThreadToolFacts>, Option<ThreadToolFacts>)>>>;
        struct ForkingCodexAdapter {
            model_id: String,
            should_fail: Arc<std::sync::atomic::AtomicBool>,
            /// The coordinator, so the fork can ask what Sotto's tool servers would ask of the thread it is making.
            coord: Arc<std::sync::OnceLock<CoordinatorHandle>>,
            facts_seen: FactsSeen,
        }
        impl ProviderAdapter for ForkingCodexAdapter {
            fn id(&self) -> &str { "codex" }
            fn name(&self) -> &str { "Codex" }
            fn status(&self) -> AgentProviderStatus {
                AgentProviderStatus {
                    id: "codex".into(),
                    name: "Codex".into(),
                    connection: "connected".into(),
                    version: "0.162.1".into(),
                    capabilities: AgentCapabilities {
                        projects: true,
                        threads: true,
                        submit: true,
                        reconcile: true,
                        observe: true,
                        interrupt: true,
                        message_origin: true,
                        permissions: true,
                        questions: true,
                        ..Default::default()
                    },
                    error: None,
                }
            }
            fn models(&self) -> Vec<AgentModel> {
                vec![AgentModel {
                    id: self.model_id.clone(),
                    name: "Codex".into(),
                    provider: "Codex".into(),
                    provider_id: "codex".into(),
                    ready: true,
                    default_reasoning_effort: Some("medium".into()),
                    reasoning_efforts: Some(vec!["medium".into()]),
                    runtime_modes: Some(vec!["approval-required".into()]),
                    provider_modes: None,
                    supports_images: Some(true),
                }]
            }
            fn connect(&self, _: mpsc::UnboundedSender<ProviderEvent>) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
            fn disconnect(&self) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
            fn create_thread(&self, _: String, _: String, _: Option<String>, _: Option<String>, _: Option<String>) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
            fn send_message(&self, req: SendMessageRequest) -> BoxFuture<'_, Result<SendMessageAck, String>> {
                Box::pin(async move { Ok(SendMessageAck { message_id: req.message_id, turn_id: "t".into(), status: "accepted".into(), provider_latency_ms: 1 }) })
            }
            fn answer_request(&self, _: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
            fn interrupt(&self, _: String) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
            fn compact(&self, _: String) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
            fn fork_thread(&self, req: crate::provider::ThreadForkRequest) -> BoxFuture<'_, Result<crate::provider::ThreadForkResult, String>> {
                let fail = self.should_fail.load(std::sync::atomic::Ordering::SeqCst);
                Box::pin(async move {
                    let coord = self.coord.get().expect("coordinator handle").clone();
                    let own = coord.thread_tool_facts(req.thread_id.clone()).await.unwrap();
                    let unknown = coord.thread_tool_facts("33333333-3333-4333-8333-333333333333".into()).await.unwrap();
                    self.facts_seen.lock().unwrap().push((own, unknown));
                    if fail {
                        return Err(crate::thread_starts::FORK_SOURCE_MISSING.into());
                    }
                    Ok(crate::provider::ThreadForkResult {
                        accepted: true,
                        history_messages: vec![
                            StoredMessage {
                                id: "c-u1".into(),
                                role: "user".into(),
                                text: "Hello Codex".into(),
                                created_at: "2026-11-28T10:00:00Z".into(),
                                command_id: None,
                                turn_message_id: None,
                                attachments: None,
                                watcher_own_change: None,
                                watcher_observed_changes: None,
                                provider_error: None,
                                handover: None,
                            },
                            StoredMessage {
                                id: "c-a1".into(),
                                role: "assistant".into(),
                                text: "Copied reply".into(),
                                created_at: "2026-11-28T10:01:00Z".into(),
                                command_id: None,
                                turn_message_id: None,
                                attachments: None,
                                watcher_own_change: None,
                                watcher_observed_changes: None,
                                provider_error: None,
                                handover: None,
                            },
                        ],
                        history_error: None,
                    })
                })
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let proj_dir = dir.path().join("proj");
        std::fs::create_dir_all(&proj_dir).unwrap();
        let model_id = public_provider_entity_id("codex", "model", "gpt-5-codex");
        let should_fail = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let coord_cell = Arc::new(std::sync::OnceLock::new());
        let facts_seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert(
            "codex".into(),
            Arc::new(ForkingCodexAdapter {
                model_id: model_id.clone(),
                should_fail: Arc::clone(&should_fail),
                coord: Arc::clone(&coord_cell),
                facts_seen: Arc::clone(&facts_seen),
            }),
        );

        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "host-fork".into(), true, providers).unwrap();
        let _ = coord_cell.set(coord.clone());
        let client = ClientContext { client_id: "desktop-1".into(), user: "Zach".into(), may_answer: true };
        let obj = |v: Value| v.as_object().unwrap().clone();

        let _ = coord.run_command(client.clone(), obj(json!({ "type": "connect", "provider": "codex" }))).await.unwrap();
        let p_shell = coord
            .run_command(client.clone(), obj(json!({ "type": "create-project", "title": "Repo", "path": proj_dir.to_string_lossy(), "useExisting": true })))
            .await
            .unwrap();
        let project_id = p_shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let src_tid = "11111111-1111-4111-8111-111111111110";
        let _ = coord
            .run_command(client.clone(), obj(json!({ "type": "create-thread", "projectId": project_id, "title": "Origin", "modelId": model_id, "threadId": src_tid })))
            .await
            .unwrap();
        {
            let store = ThreadStore::open(&dir.path().join("threads.sqlite")).unwrap();
            let reply = StoredMessage {
                id: "c-a1".into(),
                role: "assistant".into(),
                text: "Copied reply".into(),
                created_at: "2026-11-28T10:01:00Z".into(),
                command_id: None,
                turn_message_id: None,
                attachments: None,
                watcher_own_change: None,
                watcher_observed_changes: None,
                provider_error: None,
                handover: None,
            };
            store.append_event(src_tid, &ThreadEvent::MessageAdded { at: reply.created_at.clone(), message: reply, redacted: None }).unwrap();
        }

        // Accepted native fork creates thread with `route: "fork"`, `nativeSessionStarted: true`, and persisted history.
        let ok_tid = "22222222-2222-4222-8222-222222222210";
        let ok_shell = coord
            .run_command(client.clone(), obj(json!({ "type": "fork-thread", "threadId": src_tid, "messageId": "c-a1", "newThreadId": ok_tid })))
            .await
            .unwrap();
        assert_eq!(ok_shell["error"], Value::Null, "{ok_shell}");
        let forked = ok_shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == ok_tid).unwrap();
        assert_eq!(forked["title"], "Fork of Origin");
        assert_eq!(forked["nativeSessionStarted"], true);
        assert_eq!(forked["startedFrom"]["route"], "fork");
        let detail = coord.detail(ok_tid.into()).await.unwrap().expect("forked detail");
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.messages[1].text, "Copied reply");
        // While the provider made the copy, its thread already had the facts its record now carries, as Node's record
        // exists before its fork, so its launch is given Sotto's tool servers; a thread nobody is making still had none.
        let made = ThreadToolFacts { provider_id: "codex".into(), kind: Some("project".into()), owlet: false };
        assert_eq!(facts_seen.lock().unwrap().as_slice(), &[(Some(made.clone()), None)]);
        assert_eq!(coord.thread_tool_facts(ok_tid.into()).await.unwrap(), Some(made.clone()));

        // Refused native fork leaves zero trace of `newThreadId`.
        should_fail.store(true, std::sync::atomic::Ordering::SeqCst);
        let fail_tid = "22222222-2222-4222-8222-222222222211";
        let fail_shell = coord
            .run_command(client.clone(), obj(json!({ "type": "fork-thread", "threadId": src_tid, "messageId": "c-a1", "newThreadId": fail_tid })))
            .await
            .unwrap();
        assert_eq!(fail_shell["error"].as_str(), Some(crate::thread_starts::FORK_SOURCE_MISSING));
        assert!(fail_shell["host"]["threads"].as_array().unwrap().iter().all(|t| t["id"] != fail_tid));
        // The refused fork's thread had its facts while it was being made, and has none once refused.
        assert_eq!(facts_seen.lock().unwrap()[1], (Some(made), None));
        assert_eq!(coord.thread_tool_facts(fail_tid.into()).await.unwrap(), None);
        // L7: refused async fork keeps global shell error clean for other clients.
        assert_eq!(coord.shell(true).await.unwrap()["error"], Value::Null);

        coord.shutdown().await;
    }

    #[tokio::test]
    async fn thread_starts_global_lane_selection_guard_unconfirmed_wording_and_defaults() {
        use tokio::sync::Notify;

        struct GatedCodexAdapter {
            default_model: String,
            target_model: String,
            fork_entered: Arc<Notify>,
            release_fork: Arc<Notify>,
            return_unconfirmed: Arc<std::sync::atomic::AtomicBool>,
            interrupted: Arc<std::sync::atomic::AtomicBool>,
        }
        impl ProviderAdapter for GatedCodexAdapter {
            fn id(&self) -> &str { "codex" }
            fn name(&self) -> &str { "Codex" }
            fn status(&self) -> AgentProviderStatus {
                AgentProviderStatus {
                    id: "codex".into(),
                    name: "Codex".into(),
                    connection: "connected".into(),
                    version: "0.162.1".into(),
                    capabilities: AgentCapabilities {
                        projects: true,
                        threads: true,
                        submit: true,
                        reconcile: true,
                        observe: true,
                        interrupt: true,
                        message_origin: true,
                        permissions: true,
                        questions: true,
                        ..Default::default()
                    },
                    error: None,
                }
            }
            fn models(&self) -> Vec<AgentModel> {
                vec![
                    AgentModel {
                        id: self.default_model.clone(),
                        name: "Default".into(),
                        provider: "Codex".into(),
                        provider_id: "codex".into(),
                        ready: true,
                        default_reasoning_effort: Some("medium".into()),
                        reasoning_efforts: Some(vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()]),
                        runtime_modes: Some(vec!["approval-required".into(), "full-access".into()]),
                        provider_modes: None,
                        supports_images: Some(true),
                    },
                    AgentModel {
                        id: self.target_model.clone(),
                        name: "Target".into(),
                        provider: "Codex".into(),
                        provider_id: "codex".into(),
                        ready: true,
                        default_reasoning_effort: Some("light".into()),
                        reasoning_efforts: Some(vec!["light".into(), "deep".into(), "ultracode".into()]),
                        runtime_modes: Some(vec!["approval-required".into(), "auto-accept-edits".into()]),
                        provider_modes: None,
                        supports_images: Some(true),
                    },
                ]
            }
            fn connect(&self, _: mpsc::UnboundedSender<ProviderEvent>) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
            fn disconnect(&self) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
            fn create_thread(&self, _: String, _: String, _: Option<String>, _: Option<String>, _: Option<String>) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
            fn send_message(&self, req: SendMessageRequest) -> BoxFuture<'_, Result<SendMessageAck, String>> {
                Box::pin(async move {
                    Ok(SendMessageAck { message_id: req.message_id, turn_id: "t-1".into(), status: "accepted".into(), provider_latency_ms: 1 })
                })
            }
            fn answer_request(&self, _: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
            fn interrupt(&self, _: String) -> BoxFuture<'_, Result<(), String>> {
                self.interrupted.store(true, std::sync::atomic::Ordering::SeqCst);
                Box::pin(async { Ok(()) })
            }
            fn compact(&self, _: String) -> BoxFuture<'_, Result<(), String>> { Box::pin(async { Ok(()) }) }
            fn fork_thread(&self, _req: ThreadForkRequest) -> BoxFuture<'_, Result<ThreadForkResult, String>> {
                let entered = Arc::clone(&self.fork_entered);
                let release = Arc::clone(&self.release_fork);
                let unconfirmed = self.return_unconfirmed.load(std::sync::atomic::Ordering::SeqCst);
                Box::pin(async move {
                    entered.notify_one();
                    release.notified().await;
                    Ok(ThreadForkResult {
                        accepted: !unconfirmed,
                        history_messages: Vec::new(),
                        history_error: None,
                    })
                })
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let proj_dir = dir.path().join("proj");
        std::fs::create_dir_all(&proj_dir).unwrap();
        let default_model = public_provider_entity_id("codex", "model", "gpt-default");
        let target_model = public_provider_entity_id("codex", "model", "gpt-target");
        let fork_entered = Arc::new(Notify::new());
        let release_fork = Arc::new(Notify::new());
        let return_unconfirmed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let interrupted = Arc::new(std::sync::atomic::AtomicBool::new(false));

        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert(
            "codex".into(),
            Arc::new(GatedCodexAdapter {
                default_model: default_model.clone(),
                target_model: target_model.clone(),
                fork_entered: Arc::clone(&fork_entered),
                release_fork: Arc::clone(&release_fork),
                return_unconfirmed: Arc::clone(&return_unconfirmed),
                interrupted: Arc::clone(&interrupted),
            }),
        );

        let coord = CoordinatorHandle::spawn(dir.path().to_path_buf(), "host-gates".into(), true, providers).unwrap();
        let client = ClientContext { client_id: "desktop-1".into(), user: "Zach".into(), may_answer: true };
        let obj = |v: Value| v.as_object().unwrap().clone();

        let _ = coord.run_command(client.clone(), obj(json!({ "type": "connect", "provider": "codex" }))).await.unwrap();
        // N4: configure default model & positional effort ("high" = index 2/3 -> maps onto ["light", "deep"] => "deep", skipping "ultracode").
        let _ = coord
            .run_command(
                client.clone(),
                obj(json!({
                    "type": "configure",
                    "patch": {
                        "newThreadModelId": default_model,
                        "newThreadReasoningEffort": "high"
                    }
                })),
            )
            .await
            .unwrap();

        let p_shell = coord
            .run_command(client.clone(), obj(json!({ "type": "create-project", "title": "Repo", "path": proj_dir.to_string_lossy(), "useExisting": true })))
            .await
            .unwrap();
        let project_id = p_shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let src_tid = "11111111-1111-4111-8111-111111111401";
        let other_tid = "11111111-1111-4111-8111-111111111402";
        let _ = coord
            .run_command(client.clone(), obj(json!({ "type": "create-thread", "projectId": project_id, "title": "Origin", "modelId": default_model, "threadId": src_tid })))
            .await
            .unwrap();
        let _ = coord
            .run_command(client.clone(), obj(json!({ "type": "create-thread", "projectId": project_id, "title": "Other", "modelId": default_model, "threadId": other_tid })))
            .await
            .unwrap();
        {
            let store = ThreadStore::open(&dir.path().join("threads.sqlite")).unwrap();
            let reply = StoredMessage {
                id: "r-1".into(),
                role: "assistant".into(),
                text: "Done".into(),
                created_at: "2026-11-28T10:00:00Z".into(),
                command_id: None,
                turn_message_id: None,
                attachments: None,
                watcher_own_change: None,
                watcher_observed_changes: None,
                provider_error: None,
                handover: None,
            };
            store.append_event(src_tid, &ThreadEvent::MessageAdded { at: reply.created_at.clone(), message: reply, redacted: None }).unwrap();
        }

        // L2 + N1 + N4: Start an async fork in the background; while it's held in flight:
        //  - L2: `interrupt` on `src_tid` runs immediately on `src_tid`'s lane (not blocked by global lane).
        //  - N1: `select-thread` to `other_tid` bumps `selection_revision`, so when fork finishes `activeThreadId` stays `other_tid`.
        //  - N4: forked thread on `target_model` resolves effort `"deep"` (positional mapping) and leaves `runtimeMode` unset.
        let fork_tid = "22222222-2222-4222-8222-222222222401";
        let fork_fut = {
            let coord = coord.clone();
            let client = client.clone();
            let target_model = target_model.clone();
            tokio::spawn(async move {
                coord
                    .run_command(
                        client,
                        json!({ "type": "fork-thread", "threadId": src_tid, "messageId": "r-1", "newThreadId": fork_tid, "modelId": target_model })
                            .as_object()
                            .unwrap()
                            .clone(),
                    )
                    .await
                    .unwrap()
            })
        };
        fork_entered.notified().await;

        let int_shell = tokio::time::timeout(
            Duration::from_secs(2),
            coord.run_command(client.clone(), obj(json!({ "type": "interrupt", "threadId": src_tid }))),
        )
        .await
        .expect("L2: interrupt on source thread must not block behind fork-thread")
        .unwrap();
        assert_eq!(int_shell["error"], Value::Null);
        assert!(interrupted.load(std::sync::atomic::Ordering::SeqCst));

        // N1: select `other_tid` while fork is in flight.
        let _ = coord
            .run_command(client.clone(), obj(json!({ "type": "select-thread", "threadId": other_tid })))
            .await
            .unwrap();
        release_fork.notify_one();

        let fork_shell = fork_fut.await.unwrap();
        assert_eq!(fork_shell["error"], Value::Null, "{fork_shell}");
        assert_eq!(fork_shell["activeThreadId"].as_str(), Some(other_tid), "N1: must not hijack selection after user switched threads");
        let forked = fork_shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == fork_tid).unwrap();
        assert_eq!(forked["reasoningEffort"].as_str(), Some("deep"), "N4: positional mapping should land on 'deep', not 'ultracode'");
        assert!(forked.get("runtimeMode").is_none() || forked["runtimeMode"].is_null(), "N4: unconfigured runtimeMode stays unset");

        // N3 + L7: unconfirmed fork returns exact Node wording privately without polluting shared shell error.
        return_unconfirmed.store(true, std::sync::atomic::Ordering::SeqCst);
        release_fork.notify_one();
        let unconfirmed_shell = coord
            .run_command(
                client.clone(),
                obj(json!({ "type": "fork-thread", "threadId": src_tid, "messageId": "r-1", "newThreadId": "22222222-2222-4222-8222-222222222402" })),
            )
            .await
            .unwrap();
        assert_eq!(
            unconfirmed_shell["error"].as_str(),
            Some("Codex did not confirm the copy, so Sotto made no thread for it. It may have kept one, which Sotto leaves alone. Nothing in “Origin” changed. Try again.")
        );
        assert_eq!(coord.shell(true).await.unwrap()["error"], Value::Null, "L7: unconfirmed fork refusal must stay private");

        coord.shutdown().await;
    }

    #[tokio::test]
    async fn client_updates_end_to_end_check_queue_cancel_and_outcomes() {
        use crate::provider_clients::{
            ClientUpdatesBackend, ProcessRunRequest, ProcessRunResult, ProviderClients,
        };
        use tokio::sync::Notify;

        struct VersionedAdapter {
            inner: MockProviderAdapter,
            version: std::sync::Mutex<String>,
            next_version: std::sync::Mutex<Option<String>>,
        }

        impl VersionedAdapter {
            fn new(id: &str, version: &str) -> Self {
                Self {
                    inner: MockProviderAdapter::new(id),
                    version: std::sync::Mutex::new(version.into()),
                    next_version: std::sync::Mutex::new(None),
                }
            }
            fn set_next_version(&self, v: Option<&str>) {
                *self.next_version.lock().unwrap() = v.map(ToString::to_string);
            }
        }

        impl ProviderAdapter for VersionedAdapter {
            fn id(&self) -> &str { self.inner.id() }
            fn name(&self) -> &str { self.inner.name() }
            fn status(&self) -> AgentProviderStatus {
                let mut s = self.inner.status();
                s.version = self.version.lock().unwrap().clone();
                s
            }
            fn models(&self) -> Vec<AgentModel> { self.inner.models() }
            fn connect(&self, events: mpsc::UnboundedSender<ProviderEvent>) -> crate::provider::BoxFuture<'_, Result<(), String>> {
                let id = self.inner.id().to_string();
                let models = self.inner.models();
                let (inner_tx, _inner_rx) = mpsc::unbounded_channel();
                Box::pin(async move {
                    self.inner.connect(inner_tx).await?;
                    let status = self.status();
                    let _ = events.send(ProviderEvent::StatusChanged {
                        provider_id: id,
                        status,
                        models,
                        client_update: None,
                    });
                    Ok(())
                })
            }
            fn disconnect(&self) -> crate::provider::BoxFuture<'_, Result<(), String>> {
                self.inner.disconnect()
            }
            fn client_updated(&self) -> crate::provider::BoxFuture<'_, Result<(), String>> {
                Box::pin(async move {
                    if let Some(next) = self.next_version.lock().unwrap().take() {
                        *self.version.lock().unwrap() = next;
                    }
                    Ok(())
                })
            }
            fn create_thread(
                &self,
                thread_id: String,
                cwd: String,
                model_id: Option<String>,
                runtime_mode: Option<String>,
                reasoning_effort: Option<String>,
            ) -> crate::provider::BoxFuture<'_, Result<(), String>> {
                self.inner.create_thread(thread_id, cwd, model_id, runtime_mode, reasoning_effort)
            }
            fn send_message(&self, req: crate::provider::SendMessageRequest) -> crate::provider::BoxFuture<'_, Result<crate::provider::SendMessageAck, String>> {
                self.inner.send_message(req)
            }
            fn interrupt(&self, thread_id: String) -> crate::provider::BoxFuture<'_, Result<(), String>> {
                self.inner.interrupt(thread_id)
            }
            fn answer_request(&self, input: crate::provider::AnswerRequestInput) -> crate::provider::BoxFuture<'_, Result<(), String>> {
                self.inner.answer_request(input)
            }
            fn compact(&self, thread_id: String) -> crate::provider::BoxFuture<'_, Result<(), String>> {
                self.inner.compact(thread_id)
            }
        }

        struct ScriptedBackend {
            grok_bin: PathBuf,
            claude_bin: PathBuf,
            codex_bin: PathBuf,
            mise_bin: PathBuf,
            node_bin: PathBuf,
            npm_cli: PathBuf,
            grok_pkg_root: PathBuf,
            step1_entered: Arc<Notify>,
            release_step1: Arc<Notify>,
            codex_other_build: std::sync::atomic::AtomicBool,
        }

        impl ClientUpdatesBackend for ScriptedBackend {
            fn fetch_text(&self, url: &str, _accept: &str, _max_bytes: usize) -> crate::provider::BoxFuture<'_, Option<String>> {
                let url = url.to_string();
                Box::pin(async move {
                    if url.contains("xai-official") {
                        Some(r#"{"version":"1.2.0"}"#.into())
                    } else if url.contains("claude-code") {
                        Some(r#"{"version":"2.5.0"}"#.into())
                    } else if url.contains("openai") {
                        Some(r#"{"version":"0.160.0"}"#.into())
                    } else {
                        None
                    }
                })
            }
            fn run_process(&self, req: ProcessRunRequest) -> crate::provider::BoxFuture<'_, ProcessRunResult> {
                let grok_root = self.grok_pkg_root.clone();
                let step1_entered = Arc::clone(&self.step1_entered);
                let release_step1 = Arc::clone(&self.release_step1);
                let codex_other_build = self.codex_other_build.load(std::sync::atomic::Ordering::SeqCst);
                Box::pin(async move {
                    if req.args.first().map(String::as_str) == Some("ls-remote") {
                        if req.args.get(1).map(String::as_str) == Some("codex") && codex_other_build {
                            return ProcessRunResult {
                                ok: true,
                                detail: None,
                                printed: None,
                                stdout: Some("0.160.0-alpha.1\n".into()),
                                timed_out: false,
                            };
                        }
                        let ver = req.args.get(2).cloned().unwrap_or_default();
                        return ProcessRunResult {
                            ok: true,
                            detail: None,
                            printed: None,
                            stdout: Some(format!("{ver}\n")),
                            timed_out: false,
                        };
                    }
                    if req.args.first().map(String::as_str) == Some("install")
                        && req.args.get(1).is_some_and(|a| a.contains("grok"))
                    {
                        step1_entered.notify_one();
                        release_step1.notified().await;
                        return ProcessRunResult { ok: true, detail: None, printed: None, stdout: Some(String::new()), timed_out: false };
                    }
                    if req.args.first().map(String::as_str) == Some("where") {
                        return ProcessRunResult {
                            ok: true,
                            detail: None,
                            printed: None,
                            stdout: Some(format!("{}\n", grok_root.display())),
                            timed_out: false,
                        };
                    }
                    ProcessRunResult { ok: true, detail: None, printed: None, stdout: Some(String::new()), timed_out: false }
                })
            }
            fn locate_client(&self, provider: &str) -> crate::provider::BoxFuture<'_, Option<PathBuf>> {
                let p = match provider {
                    "grok" => Some(self.grok_bin.clone()),
                    "claude" => Some(self.claude_bin.clone()),
                    "codex" => Some(self.codex_bin.clone()),
                    _ => None,
                };
                Box::pin(async move { p })
            }
            fn locate_node(&self) -> crate::provider::BoxFuture<'_, Option<PathBuf>> {
                let p = self.node_bin.clone();
                Box::pin(async move { Some(p) })
            }
            fn locate_npm_cli(&self) -> crate::provider::BoxFuture<'_, Option<PathBuf>> {
                let p = self.npm_cli.clone();
                Box::pin(async move { Some(p) })
            }
            fn locate_mise_binary(&self) -> crate::provider::BoxFuture<'_, Option<PathBuf>> {
                let p = self.mise_bin.clone();
                Box::pin(async move { Some(p) })
            }
            fn mise_supports_release_age(&self, _mise: &Path) -> crate::provider::BoxFuture<'_, bool> {
                Box::pin(async { true })
            }
        }

        let dir = tempdir().unwrap();
        let home = dir.path().join("home");
        let mise_inst = home.join(".local/share/mise/installs");
        let grok_bin = mise_inst.join("npm-xai-official-grok/1.0.0/bin/grok");
        let grok_pkg_root = mise_inst.join("npm-xai-official-grok/1.2.0");
        let grok_post = grok_pkg_root.join("node_modules/@xai-official/grok/bin/postinstall.js");
        let codex_bin = mise_inst.join("codex/0.155.0/bin/codex");
        let npm_prefix = home.join(".npm-global");
        let claude_pkg = npm_prefix.join("lib/node_modules/@anthropic-ai/claude-code");
        let claude_bin = claude_pkg.join("cli.js");
        for p in [&grok_bin, &grok_post, &codex_bin, &claude_bin, &claude_pkg.join("package.json")] {
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "stub").unwrap();
        }
        let step1_entered = Arc::new(Notify::new());
        let release_step1 = Arc::new(Notify::new());
        let backend = Arc::new(ScriptedBackend {
            grok_bin,
            claude_bin,
            codex_bin,
            mise_bin: PathBuf::from("/usr/bin/mise"),
            node_bin: PathBuf::from("/usr/bin/node"),
            npm_cli: PathBuf::from("/usr/lib/node_modules/npm/bin/npm-cli.js"),
            grok_pkg_root,
            step1_entered: Arc::clone(&step1_entered),
            release_step1: Arc::clone(&release_step1),
            codex_other_build: std::sync::atomic::AtomicBool::new(true),
        });
        let provider_clients = Arc::new(ProviderClients::with_backend(
            backend,
            HashMap::new(),
            Some(home.clone()),
            false,
            dir.path().join("managed"),
        ));

        let grok_ad = Arc::new(VersionedAdapter::new("grok", "1.0.0"));
        let claude_ad = Arc::new(VersionedAdapter::new("claude", "2.0.0"));
        let codex_ad = Arc::new(VersionedAdapter::new("codex", "codex/0.155.0"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("grok".into(), grok_ad.clone());
        providers.insert("claude".into(), claude_ad.clone());
        providers.insert("codex".into(), codex_ad.clone());

        let coord = CoordinatorHandle::spawn_with_provider_clients(
            dir.path().to_path_buf(),
            "00000000-0000-4000-8000-000000000001".into(),
            false,
            providers,
            provider_clients,
        )
        .unwrap();
        let client = ClientContext { client_id: "c1".into(), user: "Test Desktop".into(), may_answer: true };
        let obj = |v: Value| v.as_object().unwrap().clone();

        // Connect all 3 providers.
        let _ = coord
            .run_command(client.clone(), obj(json!({ "type": "connect" })))
            .await
            .unwrap();

        // 1. check-client-updates runs real detection + published checks.
        let checked = coord
            .run_command(client.clone(), obj(json!({ "type": "check-client-updates" })))
            .await
            .unwrap();
        assert_eq!(checked["error"], Value::Null);
        let rows = checked["clientUpdates"].as_array().unwrap();
        let grok_row = rows.iter().find(|r| r["id"] == "grok").unwrap();
        assert_eq!(grok_row["channel"], "mise");
        assert_eq!(grok_row["behind"], true);
        assert_eq!(grok_row["canInstall"], true);
        assert_eq!(grok_row["steps"], 2);
        assert!(grok_row["byHand"].as_array().is_some_and(|a| a.len() == 4));

        let claude_row = rows.iter().find(|r| r["id"] == "claude").unwrap();
        assert_eq!(claude_row["channel"], "npm");
        assert_eq!(claude_row["behind"], true);
        assert_eq!(claude_row["canInstall"], true);

        // 2. Queue grok + claude; cancel waiting claude while grok is running step 1; grok completes as "updated".
        grok_ad.set_next_version(Some("1.2.0"));
        let queued = coord
            .run_command(
                client.clone(),
                obj(json!({ "type": "queue-client-updates", "providers": ["grok", "claude"] })),
            )
            .await
            .unwrap();
        assert_eq!(queued["error"], Value::Null);
        assert_eq!(queued["clientUpdateRun"]["total"], 2);
        assert_eq!(queued["clientUpdateRun"]["line"], json!(["claude"]));

        step1_entered.notified().await;
        // Cancelling running grok is refused; cancelling waiting claude succeeds.
        let cancel_running = coord
            .run_command(
                client.clone(),
                obj(json!({ "type": "cancel-client-updates", "providers": ["grok"] })),
            )
            .await
            .unwrap();
        assert_eq!(
            cancel_running["error"].as_str(),
            Some("Grok Build is already updating, so it cannot be cancelled. Your threads keep working.")
        );
        let cancel_waiting = coord
            .run_command(
                client.clone(),
                obj(json!({ "type": "cancel-client-updates", "providers": ["claude"] })),
            )
            .await
            .unwrap();
        assert_eq!(cancel_waiting["error"], Value::Null);

        let mut rx = coord.subscribe();
        release_step1.notify_one();
        // Wait for grok update to finish and clear clientUpdateRun.
        let final_shell = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let s = coord.shell(true).await.unwrap();
                if s.get("clientUpdateRun").is_none()
                    && s["clientUpdates"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|r| r["id"] == "grok" && r["state"] == "updated")
                {
                    return s;
                }
                let _ = rx.recv().await;
            }
        })
        .await
        .expect("grok update settles to updated");
        let grok_done = final_shell["clientUpdates"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == "grok")
            .unwrap();
        assert_eq!(grok_done["installed"], "1.2.0");
        assert_eq!(grok_done["behind"], false);
        assert_eq!(final_shell["notice"], "Grok Build updated.");

        // 3. Queue claude without bumping its version -> settles to "unchanged".
        let q_claude = coord
            .run_command(
                client.clone(),
                obj(json!({ "type": "queue-client-updates", "providers": ["claude"] })),
            )
            .await
            .unwrap();
        assert_eq!(q_claude["error"], Value::Null);
        let unchanged_shell = match tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let s = coord.shell(true).await.unwrap();
                if s.get("clientUpdateRun").is_none()
                    && s["clientUpdates"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|r| r["id"] == "claude" && r["state"] == "unchanged")
                {
                    return s;
                }
                let _ = rx.recv().await;
            }
        })
        .await
        {
            Ok(s) => s,
            Err(_) => {
                let latest = coord.shell(true).await.unwrap();
                panic!("claude update did not settle to unchanged; shell={latest}");
            }
        };
        assert_eq!(
            unchanged_shell["clientUpdates"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["id"] == "claude")
                .unwrap()["installed"],
            "2.0.0"
        );

        // 4. Queue codex when mise ls-remote only lists another build -> settles to "failed" with failure="not-listed".
        let q_codex = coord
            .run_command(
                client.clone(),
                obj(json!({ "type": "queue-client-updates", "providers": ["codex"] })),
            )
            .await
            .unwrap();
        assert_eq!(q_codex["error"], Value::Null);
        let not_listed_shell = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let s = coord.shell(true).await.unwrap();
                if s.get("clientUpdateRun").is_none()
                    && s["clientUpdates"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|r| r["id"] == "codex" && r["state"] == "failed")
                {
                    return s;
                }
                let _ = rx.recv().await;
            }
        })
        .await
        .expect("codex update settles to not-listed failure");
        let codex_done = not_listed_shell["clientUpdates"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == "codex")
            .unwrap();
        assert_eq!(codex_done["failure"], "not-listed");

        coord.shutdown().await;
    }

    #[test]
    fn moved_worktree_refuses_a_moved_name_git_would_read_as_an_option() {
        let data = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let incoming = "refs/sotto/incoming/00000000-0000-4000-8000-000000000000/-M";
        let err = super::allocate_moved_worktree(
            data.path(),
            &project.path().to_string_lossy(),
            incoming,
        )
        .unwrap_err();
        assert_eq!(err, super::MOVED_WORKTREE_NOT_MOVED);
    }
}
