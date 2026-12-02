use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc, watch, Semaphore};

use sotto_core::attachment_files::AttachmentFileRequest;
use sotto_core::attachment_files::{SentAttachment, SentRead};
use sotto_core::attachment_previews::{PreviewRequest, Wanted};
use sotto_core::attachment_store::AttachmentError;
use sotto_core::file_uploads::{FilePart, FileUploads, PartTaken, Received, HOST_CANNOT_STAGE_VIDEOS};
use sotto_core::workspace::now_ms;
use sotto_core::linked_files::LinkRequest;
use sotto_core::pairing::constant_time_eq;
use sotto_core::answered_requests::{answer_decision_id, AnswerTarget};
use sotto_core::command_receipts::{ended_receipt, keeps_receipt, unknown_receipt, CommandReceipts, Receipt};
use sotto_core::pull_requests::{
    valid_pull_request_command_shape, ConfirmedPullRequestAction, GitPullRequestActionCommand,
    GitPullRequestListRequest, GitPullRequestRequest, PullRequestConfirmationRequest,
    PullRequestConfirmations,
};
use sotto_core::remote_commands::validate_remote_command;
use sotto_core::protocol_fields::protocol_id;
use sotto_core::workspace::sha256_hex;
use sotto_core::thread_media::MediaRequest;
use sotto_core::tell_watcher::{HostTellWatcher, HostTellWatcherRelay, TellWatcherDesktop, TellWatcherToolServer};
use sotto_core::thread_tools::{ScopedThreadTools, ThreadTools};
use sotto_core::{
    parse_watcher_host_read, watcher_progress_change, watcher_record_digest, BoxFuture,
    ClientContext, CoordinatorBroadcast, CoordinatorHandle, DesktopClients, HostCredentials,
    HostDescriptor, HostErrorCode, HostRequestEnvelope, HostResponseEnvelope, MemoryStore,
    PairedClients, PairingError, PhoneAccessListener, PhoneAccessListenerSpawn, ProviderAdapter,
    SubagentStore, TailscaleBackend, WatcherHostProgress, WatcherHostProjection,
    WatcherHostService, WatcherIdentity, WatcherProgressEntry, HOST_PROTOCOL_VERSION,
};

use crate::phones::{phones_off_message, HostAdminPhonesCommand, HostPhoneAccess};
use crate::wire_codec::ClientWireState;
use crate::ws::{
    deflate_offered, is_valid_websocket_key, read_ws_message, websocket_accept, write_ws_close,
    write_ws_pong, write_ws_text, WsMessage, WsReaderState, DEFLATE_RESPONSE,
};

const MAX_HTTP_BODY_BYTES: usize = 256 * 1024;
const MAX_HTTP_HEADER_BYTES: usize = 16 * 1024;
const HTTP_READ_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CONCURRENT_CONNECTIONS: usize = 64;
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(50);
const REMOTE_ANSWER_GRANT_NOTE: &str =
    "The user allowed this paired device to answer permission requests on the host.";

pub const DEFAULT_SOTTO_VERSION: &str = match option_env!("SOTTO_HOST_VERSION") {
    Some(v) if !v.is_empty() => v,
    _ => env!("CARGO_PKG_VERSION"),
};

/// Protocol v1 features truthfully implemented by this host build.
/// Never advertise a feature whose protocol ops or wire semantics are stubbed or missing.
pub fn advertised_features() -> Vec<String> {
    vec![
        "client-liveness".into(),
        "message-aliases".into(),
        "detail-delta".into(),
        "attachment-staging".into(),
        "file-staging".into(),
        // With file staging, as Node lists them: videos up to 500 MiB staged in parts on disk (ADR-0131, November 9
        // amendment), and a sent file's bytes for the iPhone's Quick Look (October 25 amendment).
        "video-staging".into(),
        "attachment-files".into(),
        "activity-summaries".into(),
        "model-catalog-revision".into(),
        "usable-models".into(),
        "provider-mode-lists".into(),
        "settled-threads-on-request".into(),
        "step-window".into(),
        "changed-thread-records".into(),
        "reply-thread-records".into(),
        "command-changed-thread-records".into(),
        "kept-parts".into(),
        "atomic-send".into(),
        "draft-revisions".into(),
        "owlets".into(),
        "provider-sign-in".into(),
        "client-updates".into(),
        "client-update-outcomes".into(),
        "client-update-not-listed".into(),
        "bring-changes-back".into(),
        "thread-starts".into(),
        // `refresh-thread-worktree` takes `background`, the window's own refresh, as Node offers it to every client.
        "background-refresh".into(),
        "detail-read-held".into(),
        "provider-opencode".into(),
        "provider-cursor".into(),
        "provider-deepseek".into(),
        "provider-hermes".into(),
        "provider-antigravity".into(),
        "git-refs".into(),
        "git-changed-files".into(),
        "git-pull-request".into(),
        "git-pull-request-list".into(),
        "pull-request-confirmation".into(),
        "pull-request-view".into(),
        "host-folders".into(),
        "thread-files".into(),
        "thread-file-links".into(),
        "thread-linked-files".into(),
        "thread-media".into(),
        "thread-media-video".into(),
        "thread-changes".into(),
        "thread-snooze".into(),
        "failure-seen".into(),
        "host-facts".into(),
        "project-origins".into(),
        "project-setup".into(),
        "project-git-init".into(),
        "branch-moves".into(),
        "thread-move".into(),
        "thread-move-keep".into(),
        "thread-move-source".into(),
        // Host plugin copy and GitHub sign-in features (`plugin-account-copies`, `plugin-mail-copies`,
        // `plugin-meshy-copies`, `plugin-elevenlabs-copies`, `plugin-github-sign-in`) stay unadvertised
        // until Rust threads run the `sotto_plugins` MCP server, so desktops never ship secrets the host
        // cannot use (ADR-0205). Spending and view/phone features stay advertised so existing Node-created
        // models, sounds, and monthly spend remain visible and counted across an engine switch.
        "plugin-meshy-spending".into(),
        "plugin-elevenlabs-spending".into(),
        "plugin-meshy-models".into(),
        "plugin-elevenlabs-sounds".into(),
        "plugin-meshy-phone".into(),
        "thread-words".into(),
        "thread-prompts".into(),
        "activity-bodies".into(),
        "subagents".into(),
        "usage-dashboard".into(),
        "usage-history".into(),
        "usage-muse-opencode".into(),
        "usage-antigravity".into(),
        "usage-antigravity-no-limits".into(),
        "usage-background-refresh".into(),
        "watcher-control".into(),
        "watcher-reads".into(),
        "watcher-progress".into(),
        "watcher-standing-watch".into(),
        "watcher-work-settled".into(),
        "watcher-outcomes".into(),
        "watcher-new-owner".into(),
        "watcher-check-queue".into(),
        "watcher-check-stop".into(),
        "watcher-muse".into(),
        "watcher-cursor".into(),
        "watcher-antigravity".into(),
        // A thread here sends the desktop's Watcher a message, and its READY TO MERGE (#2229), through the desktop that
        // runs Watcher (`sotto_watcher`), as Node's host offers them wherever it keeps a Watcher, which this host always does.
        "watcher-tell".into(),
        "watcher-ready".into(),
        // A command's receipt, with whether its answer was taken, and a held answer's question checked again, as Node
        // offers them to every client.
        "answer-receipts".into(),
        "answer-check".into(),
        // Deleting a settled thread (ADR-0140), where Node's host offers it: its Owl answer `clear-threads` has gone to
        // stable, so it is on in every build, and both of this host's listeners serve desktops. It is not one of
        // `HOST_DESKTOP_FEATURES`, so every client on them is offered it, as Node offers it.
        "thread-delete".into(),
    ]
}


/// The sentence an answer too large to send is refused with, by what was asked, as Node's `TOO_LARGE`
/// (`src/host/socketServer.ts`).
fn too_large_words(op: &str) -> &'static str {
    match op {
        "detail" => HostErrorCode::TooLarge.default_message(),
        "activity-body" => "This activity is too large to send to this device. Nothing on the host was lost, and the row keeps the part it was sent.",
        "preview" | "thread-media" | "thread-media-part" | "plugin-meshy-model-bytes" | "plugin-elevenlabs-sound-bytes" | "attachment-content" | "attachment-file" => {
            "This attachment is too large to preview on this device. Nothing on the host was lost, and the attachment is unchanged there."
        }
        "thread-files" | "thread-file-preview" | "thread-file-link" | "thread-linked-file" | "thread-changes" | "thread-changes-review" | "subagent-page" | "subagent-assignments" => {
            "This file or comparison is too large to send to this device. Nothing on the host was lost or changed. Open it on the host machine."
        }
        _ => "The thread list on this host is too large to send to this device. Nothing on the host was lost, and this device keeps the last list it received.",
    }
}

/// A thread read's `threadId` and its one other ID field, `other`, as Node's strict schema takes them: both IDs, and no
/// other field.
fn thread_read_ids(fields: &serde_json::Map<String, Value>, other: &str) -> Option<(String, String)> {
    if fields.keys().any(|key| key != "threadId" && key != other) {
        return None;
    }
    Some((protocol_id(fields.get("threadId"))?, protocol_id(fields.get(other))?))
}

/// A read of one thread's files or media that Node's socket server checks before it reads anything: the thread it names,
/// the feature the host offers for it, if it has one, and whether it is refused even where that feature is offered.
trait ThreadRead {
    fn thread_id(&self) -> &str;
    /// The feature this read needs, or none for one every host answers, as `preview`.
    fn feature(&self) -> Option<&'static str>;
    /// Refused once offered: a picture at a longest edge. This host offers no picture edges, since it has no picture
    /// maker (ADR-0203), so no client of it accepted `thread-media-edge`, and Node refuses an edge from such a client.
    fn refused_when_offered(&self) -> bool {
        false
    }
}

impl ThreadRead for LinkRequest {
    fn thread_id(&self) -> &str {
        &self.thread_id
    }
    fn feature(&self) -> Option<&'static str> {
        Some(self.read.feature())
    }
}

impl ThreadRead for MediaRequest {
    fn thread_id(&self) -> &str {
        &self.thread_id
    }
    fn feature(&self) -> Option<&'static str> {
        Some(MediaRequest::feature(self))
    }
    fn refused_when_offered(&self) -> bool {
        self.edge
    }
}

impl ThreadRead for AttachmentFileRequest {
    fn thread_id(&self) -> &str {
        &self.thread_id
    }
    fn feature(&self) -> Option<&'static str> {
        Some(AttachmentFileRequest::feature(self))
    }
}

impl ThreadRead for PreviewRequest {
    fn thread_id(&self) -> &str {
        &self.thread_id
    }
    fn feature(&self) -> Option<&'static str> {
        None
    }
    fn refused_when_offered(&self) -> bool {
        self.edge
    }
}

/// A read of a sent attachment (`preview` or `attachment-file`) once its request is checked: the attachment the
/// message's preview entry names as `wanted`, null when it names none, then `read` on a blocking task from where the
/// store keeps its content, answering the picture or the part, or null. Content found gone or no longer its digest is
/// let go, as Node's read lets it go, and answers null; a failure to read content the store keeps is the host's.
async fn read_sent_attachment(
    state: &HostState,
    id: String,
    (thread_id, message_id, attachment_id): (String, String, String),
    wanted: Wanted,
    read: impl FnOnce(Option<&Path>, &SentAttachment) -> Result<SentRead, sotto_core::attachment_store::ReadFailed> + Send + 'static,
) -> HostResponseEnvelope {
    let found = match state.coordinator.sent_attachment(thread_id, message_id, attachment_id, wanted).await {
        Ok(found) => found,
        Err(err) => return HostResponseEnvelope::err(id, err.code, err.message),
    };
    let Some((attachment, path)) = found else {
        return HostResponseEnvelope::ok(id, Value::Null);
    };
    let digest = attachment.digest.clone();
    match tokio::task::spawn_blocking(move || read(path.as_deref(), &attachment)).await {
        Ok(Ok(SentRead::Answer(answer))) => HostResponseEnvelope::ok(id, answer),
        Ok(Ok(SentRead::Nothing)) => HostResponseEnvelope::ok(id, Value::Null),
        Ok(Ok(SentRead::Gone)) => {
            state.coordinator.forget_unreadable(digest);
            HostResponseEnvelope::ok(id, Value::Null)
        }
        _ => HostResponseEnvelope::err(id, HostErrorCode::Unavailable, HostErrorCode::Unavailable.default_message()),
    }
}

/// A `receipt` request as Node's strict schema reads it: the command ID it asks about and the answer it names, if any.
fn receipt_request(fields: &serde_json::Map<String, Value>) -> Option<(String, Option<AnswerTarget>)> {
    if fields.keys().any(|key| key != "commandId" && key != "answer") {
        return None;
    }
    let answer = match fields.get("answer") {
        None => None,
        Some(answer) => Some(AnswerTarget::parse(answer)?),
    };
    Some((protocol_id(fields.get("commandId"))?, answer))
}

/// A `check-answer` request after the checks Node's socket server makes before the coordinator's own, in its order: the
/// request's shape, then whether this client is offered `answer-check`, then whether it may answer.
fn checked_answer_check(fields: &serde_json::Map<String, Value>, offered: impl Fn(&str) -> bool, may_answer: bool) -> Result<AnswerTarget, HostErrorCode> {
    let target = fields.keys().all(|key| key == "answer").then(|| fields.get("answer").and_then(AnswerTarget::parse)).flatten();
    let target = target.ok_or(HostErrorCode::InvalidRequest)?;
    if !offered("answer-check") {
        return Err(HostErrorCode::InvalidRequest);
    }
    if !may_answer {
        return Err(HostErrorCode::Forbidden);
    }
    Ok(target)
}

/// The features this host offers a client on this listener, as Node's `offers` reads them.
fn offered_features(state: &HostState, mode: &ListenerMode, client_id: &str) -> Vec<String> {
    let recorded = state.desktops.lock().unwrap().has(client_id);
    features_for_client(&state.features, recorded, desktop_on_listener(mode, recorded))
}

/// A `stage-file-part` request after the checks Node's socket server makes before it takes the part, in its order: the
/// part's shape as Node's schema reads it, then whether the host offers this client `file-staging`, then a video larger
/// than a file from a client the host does not offer `video-staging`, which is told why.
fn checked_file_part(fields: &serde_json::Map<String, Value>, offered: impl Fn(&str) -> bool) -> Result<FilePart, (HostErrorCode, &'static str)> {
    let invalid = (HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
    let part = if fields.keys().any(|key| key != "part") { None } else { sotto_core::file_uploads::file_part(fields.get("part")) };
    let part = part.ok_or(invalid)?;
    if !offered("file-staging") {
        return Err(invalid);
    }
    if part.is_large_video() && !offered("video-staging") {
        return Err((HostErrorCode::InvalidRequest, HOST_CANNOT_STAGE_VIDEOS));
    }
    Ok(part)
}

/// A `file-upload-progress` request's upload after Node's checks, in its order: its shape, then `video-staging` offered.
fn checked_upload_progress(fields: &serde_json::Map<String, Value>, offered: impl Fn(&str) -> bool) -> Result<String, HostErrorCode> {
    let upload_id = sotto_core::file_uploads::progress_request(fields).ok_or(HostErrorCode::InvalidRequest)?;
    if !offered("video-staging") {
        return Err(HostErrorCode::InvalidRequest);
    }
    Ok(upload_id)
}

/// One paired client's read of a sent file's part, held while it runs so the client has one at a time across its
/// sockets, as Node's `fileReads`.
struct FileRead<'a> {
    state: &'a HostState,
    client_id: String,
}

impl<'a> FileRead<'a> {
    fn start(state: &'a HostState, client_id: &str) -> Option<Self> {
        state.file_reads.lock().unwrap().insert(client_id.to_string()).then(|| Self { state, client_id: client_id.to_string() })
    }
}

impl Drop for FileRead<'_> {
    fn drop(&mut self) {
        self.state.file_reads.lock().unwrap().remove(&self.client_id);
    }
}

/// One open socket of a paired client. When its client's last socket closes, the client's file upload goes, and a
/// video's stays for its own wait, as Node's `leave` (ADR-0131).
struct ClientSocket {
    state: Arc<HostState>,
    client_id: String,
}

impl ClientSocket {
    fn open(state: Arc<HostState>, client_id: &str) -> Self {
        *state.client_sockets.lock().unwrap().entry(client_id.to_string()).or_insert(0) += 1;
        Self { state, client_id: client_id.to_string() }
    }
}

impl Drop for ClientSocket {
    fn drop(&mut self) {
        let last = {
            let mut sockets = self.state.client_sockets.lock().unwrap();
            let count = sockets.get_mut(&self.client_id).map(|count| {
                *count = count.saturating_sub(1);
                *count
            });
            if count == Some(0) {
                sockets.remove(&self.client_id);
            }
            count == Some(0)
        };
        if !last {
            return;
        }
        let state = Arc::clone(&self.state);
        let client_id = std::mem::take(&mut self.client_id);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let mut uploads = state.uploads.lock().await;
                // A socket the client opened again meanwhile keeps its upload.
                if !state.client_sockets.lock().unwrap().contains_key(&client_id) {
                    uploads.leave(&client_id);
                }
            });
        }
    }
}

/// A thread read's request (`thread-file-link`, `thread-linked-file`, `thread-media` or `thread-media-part`) after the
/// checks Node's socket server makes before it reads anything, in its order: the request's shape as Node's schema
/// reads it (`parse`), then a thread the client may not see (`hidden`), then whether the host offers this client the
/// read (`offered`, as Node's `offers`: offered, whether or not the client accepted it) and whether it is refused there.
async fn checked_thread_read<Request: ThreadRead, Hidden: std::future::Future<Output = bool>>(
    fields: &serde_json::Map<String, Value>,
    parse: impl FnOnce(Option<&Value>) -> Option<Request>,
    hidden: impl FnOnce(String) -> Hidden,
    offered: impl FnOnce(&str) -> bool,
) -> Result<Request, HostErrorCode> {
    let request = if fields.keys().any(|key| key != "request") { None } else { parse(fields.get("request")) };
    let request = request.ok_or(HostErrorCode::InvalidRequest)?;
    if hidden(request.thread_id().to_string()).await {
        return Err(HostErrorCode::Forbidden);
    }
    if request.feature().is_some_and(|feature| !offered(feature)) || request.refused_when_offered() {
        return Err(HostErrorCode::InvalidRequest);
    }
    Ok(request)
}

/// `checked_thread_read` for this client: what the host offers it on this listener, and the providers it knows.
async fn offered_thread_read<Request: ThreadRead>(
    state: &HostState,
    mode: &ListenerMode,
    client_id: &str,
    wire: &ClientWireState,
    fields: &serde_json::Map<String, Value>,
    parse: impl FnOnce(Option<&Value>) -> Option<Request>,
) -> Result<Request, HostErrorCode> {
    let offered = offered_features(state, mode, client_id);
    checked_thread_read(
        fields,
        parse,
        |thread_id| async move { hides_thread(state, wire, &thread_id).await },
        |feature| offered.iter().any(|name| name == feature),
    )
    .await
}

/// Whether a thread is of a provider this client does not know, or an owlet hidden from a phone
/// that did not accept `owlets` (ADR-0213), so it is not this client's to read or act on.
async fn hides_thread(state: &HostState, wire: &ClientWireState, thread_id: &str) -> bool {
    if matches!(state.coordinator.thread_provider(thread_id.to_string()).await, Ok(Some(provider)) if wire.hides_provider(&provider)) {
        return true;
    }
    wire.is_phone_peer
        && !wire.has("owlets")
        && matches!(state.coordinator.thread_is_owlet(thread_id.to_string()).await, Ok(true))
}

/// The features a tailnet listener offers only to a client the launch script recorded as a desktop, as Node's
/// `HOST_DESKTOP_FEATURES` (`src/shared/hostProtocol.ts`, ADR-0053). The loopback listener offers them to every client.
const HOST_DESKTOP_FEATURES: &[&str] = &[
    "detached-runs-elsewhere", "thread-file-links", "thread-linked-files", "provider-sign-in", "client-updates",
    "client-update-outcomes", "client-update-not-listed", "watcher-control", "watcher-reads", "watcher-standing-watch",
    "watcher-work-settled", "watcher-outcomes", "host-facts", "watcher-muse", "watcher-cursor", "watcher-antigravity",
    "host-update", "opencode-sign-in", "activity-bodies", "thread-prompts", "project-origins", "host-delegation",
    "delegation-views", "branch-moves", "delegation-relay", "check-queue-views", "project-setup", "delegation-relay-send",
    "delegation-remote", "delegation-branch-starts", "watcher-new-owner", "thread-move", "worker-swarms",
    "every-agent-picture", "thread-move-source", "thread-move-keep", "next-prompts", "watcher-tell", "watcher-ready",
    "browser", "plugin-account-copies", "plugin-github-sign-in", "plugin-mail-copies", "plugin-meshy-copies",
    "watcher-progress", "plugin-meshy-spending", "plugin-meshy-models", "plugin-elevenlabs-copies",
    "plugin-elevenlabs-spending", "plugin-elevenlabs-sounds", "detail-read-held", "thread-coordination-views",
    "thread-coordination-relay",
];

/// Whether this listener counts a client as a desktop, as Node's socket server does: every client on the loopback
/// listener, and on a tailnet listener only one the launch script recorded.
fn desktop_on_listener(mode: &ListenerMode, recorded: bool) -> bool {
    matches!(mode, ListenerMode::Admin) || recorded
}

/// The threads an `observe-threads` command names, as Node's schema reads them: at most 100 thread IDs and nothing else.
fn observed_thread_ids(command: &serde_json::Map<String, Value>) -> Option<Vec<String>> {
    if command.keys().any(|key| key != "type" && key != "threadIds") {
        return None;
    }
    let items = command.get("threadIds")?.as_array()?;
    if items.len() > 100 {
        return None;
    }
    items
        .iter()
        .map(|item| protocol_id(Some(item)))
        .collect()
}

/// Filters host-advertised features per authenticated client: `HOST_DESKTOP_FEATURES` (including
/// `project-origins` and `project-setup`) require `desktop_on_listener` (every client on the loopback
/// listener, and recorded desktops on a tailnet listener), while `watcher-*` (non-phone) and
/// `branch-moves` are offered ONLY to authenticated paired desktops recorded in `desktop-clients.json`
/// (ADR-0053, ADR-0073, ADR-0082, ADR-0105).
fn features_for_client(features: &[String], is_desktop: bool, desktop_on_listener: bool) -> Vec<String> {
    let features: Vec<String> = features
        .iter()
        .filter(|feat| desktop_on_listener || !HOST_DESKTOP_FEATURES.contains(&feat.as_str()))
        .cloned()
        .collect();
    if is_desktop {
        return features;
    }
    features
        .iter()
        .filter(|feat| {
            let s = feat.as_str();
            let is_desktop_watcher = s.starts_with("watcher-") && !s.starts_with("watcher-phone");
            let is_recorded_desktop_only = matches!(
                s,
                "branch-moves"
                    | "thread-move"
                    | "thread-move-keep"
                    | "thread-move-source"
                    | "plugin-account-copies"
                    | "plugin-mail-copies"
                    | "plugin-meshy-copies"
                    | "plugin-elevenlabs-copies"
                    | "plugin-meshy-spending"
                    | "plugin-elevenlabs-spending"
                    | "plugin-meshy-models"
                    | "plugin-elevenlabs-sounds"
                    | "plugin-github-sign-in"
            );
            !is_desktop_watcher && !is_recorded_desktop_only
        })
        .cloned()
        .collect()
}

pub struct HostState {
    pub data_directory: PathBuf,
    pub host_id: String,
    pub port: u16,
    pub sotto_version: String,
    pub features: Vec<String>,
    pub admin_token: String,
    pub started_by: Option<String>,
    pub pairing: Arc<Mutex<PairedClients>>,
    pub desktops: Arc<Mutex<DesktopClients>>,
    pub memory: Arc<Mutex<MemoryStore>>,
    pub subagents: Mutex<SubagentStore>,
    pub credentials: Arc<Mutex<HostCredentials>>,
    pub coordinator: CoordinatorHandle,
    pub phones: Arc<HostPhoneAccess>,
    pub watcher: Arc<WatcherHostService>,
    pub revoked_tx: broadcast::Sender<String>,
    pub capabilities_tx: broadcast::Sender<String>,
    /// Each paired client's file on its way here, by its client ID, however many sockets it opens (ADR-0131).
    pub uploads: Arc<tokio::sync::Mutex<FileUploads>>,
    /// The paired clients with a sent file's part being read for them, so each has one such read at a time.
    pub file_reads: Mutex<HashSet<String>>,
    /// How many sockets each paired client has open here, so its file upload goes when the last one closes.
    pub client_sockets: Mutex<HashMap<String, usize>>,
    /// Each paired client's commands by its request ID, shared by both listeners, as Node's `CommandReceipts`.
    pub receipts: Arc<Mutex<CommandReceipts>>,
    /// Paired-client pull request confirmation receipts and reading IDs, shared by both listeners (#1691).
    pub pull_request_confirmations: Arc<Mutex<PullRequestConfirmations>>,
    /// Single-flight project copy setups (`project-setup`, #1690), shared by both listeners.
    pub project_copies: sotto_core::project_setup::ProjectCopies,
    /// Provider CLI sign-in sessions (`provider-sign-in`, ADR-0037), shared by both listeners.
    pub sign_ins: Arc<sotto_core::provider_sign_in::ProviderSignIns>,
    /// Branch bundle transfers (`branch-moves`, ADR-0105 decision 8), shared by both listeners.
    pub branch_moves: Arc<sotto_core::branch_moves::HostBranchMoves>,
    /// Thread moves (`thread-move`, `thread-move-keep`, `thread-move-source`, ADR-0105 decision 7),
    /// shared by both listeners.
    pub thread_moves: Arc<sotto_core::thread_moves::HostThreadMoves>,
    /// Host plugins: account copies, shared spending, 3D model/sound views, and GitHub sign-in (ADR-0205).
    pub plugins: Arc<sotto_core::host_plugins::HostPlugins>,
    /// The scoped thread tool servers every provider hands its threads (`sotto_watcher`), as Node's `toolServers`.
    pub thread_tools: ThreadTools,
    /// `sotto_watcher`: a thread's message for Watcher, and its READY TO MERGE (`watcher-tell`, `watcher-ready`).
    pub tell_watcher: Arc<TellWatcherToolServer>,
    /// The desktops that take this host's threads' messages for their Watcher, newest first (`watcher-tell`).
    pub tell_watcher_relay: Arc<HostTellWatcherRelay>,
}

impl HostState {
    pub fn descriptor(&self) -> HostDescriptor {
        self.descriptor_for_port(self.port)
    }

    pub fn descriptor_for_port(&self, port: u16) -> HostDescriptor {
        HostDescriptor {
            v: HOST_PROTOCOL_VERSION,
            host_id: self.host_id.clone(),
            port,
            pid: std::process::id(),
            sotto_version: self.sotto_version.clone(),
            features: self.features.clone(),
            admin_token: Some(self.admin_token.clone()),
            started_by: self.started_by.clone(),
            tailnet_address: self.phones.address(),
        }
    }
}

pub struct TailnetListenerControl {
    serving: AtomicBool,
    allow_phones: AtomicBool,
    computer_name: Mutex<String>,
    connected: Arc<Mutex<HashMap<String, usize>>>,
    drop_tx: broadcast::Sender<()>,
    on_paired: Arc<dyn Fn(String) + Send + Sync>,
    on_peers_changed: Arc<dyn Fn() + Send + Sync>,
}

impl TailnetListenerControl {
    fn computer_name(&self) -> String {
        self.computer_name
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}

#[derive(Clone)]
pub enum ListenerMode {
    Admin,
    Tailnet(Arc<TailnetListenerControl>),
}

struct ConnectedPeerGuard {
    ctrl: Arc<TailnetListenerControl>,
    client_id: String,
}

impl ConnectedPeerGuard {
    fn new(ctrl: Arc<TailnetListenerControl>, client_id: String) -> Self {
        if let Ok(mut map) = ctrl.connected.lock() {
            *map.entry(client_id.clone()).or_insert(0) += 1;
        }
        (ctrl.on_peers_changed)();
        Self { ctrl, client_id }
    }
}

impl Drop for ConnectedPeerGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.ctrl.connected.lock() {
            if let Some(count) = map.get_mut(&self.client_id) {
                if *count <= 1 {
                    map.remove(&self.client_id);
                } else {
                    *count -= 1;
                }
            }
        }
        (self.ctrl.on_peers_changed)();
    }
}

struct HostTailnetListener {
    port: u16,
    ctrl: Arc<TailnetListenerControl>,
    shutdown_tx: watch::Sender<bool>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl PhoneAccessListener for HostTailnetListener {
    fn port(&self) -> u16 {
        self.port
    }

    fn set_computer_name(&self, name: String) {
        if let Ok(mut g) = self.ctrl.computer_name.lock() {
            *g = name;
        }
    }

    fn set_allow_pairing(&self, allow: bool) {
        self.ctrl.allow_phones.store(allow, Ordering::SeqCst);
    }

    fn stop_serving(&self) {
        self.ctrl.serving.store(false, Ordering::SeqCst);
        let _ = self.ctrl.drop_tx.send(());
    }

    fn is_serving(&self) -> bool {
        self.ctrl.serving.load(Ordering::SeqCst)
    }

    fn connected_clients(&self) -> Vec<String> {
        self.ctrl
            .connected
            .lock()
            .map(|map| {
                map.iter()
                    .filter(|&(_, &v)| v > 0)
                    .map(|(k, _)| k.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn drop_revoked(&self) {
        let _ = self.ctrl.drop_tx.send(());
    }

    fn close(&mut self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            self.stop_serving();
            let _ = self.shutdown_tx.send(true);
            if let Some(task) = self.task.take() {
                let _ = task.await;
            }
        })
    }
}

impl Drop for HostTailnetListener {
    fn drop(&mut self) {
        self.stop_serving();
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

/// Starts the full protocol v1 HTTP+WebSocket tailnet loopback listener (`admin: false`, ADR-0053)
/// that Tailscale Serve proxies `:8443` / `:10000` to.
pub async fn start_tailnet_listener(
    spawn_cfg: PhoneAccessListenerSpawn,
    state: Arc<HostState>,
    connected: Arc<Mutex<HashMap<String, usize>>>,
    mut host_shutdown_rx: watch::Receiver<bool>,
) -> std::io::Result<Box<dyn PhoneAccessListener>> {
    let listener = match spawn_cfg.preferred_port {
        Some(p) if p > 0 => match TcpListener::bind(("127.0.0.1", p)).await {
            Ok(l) => l,
            Err(_) => TcpListener::bind(("127.0.0.1", 0)).await?,
        },
        _ => TcpListener::bind(("127.0.0.1", 0)).await?,
    };
    let bound_port = listener.local_addr()?.port();
    let (drop_tx, _) = broadcast::channel(32);
    let ctrl = Arc::new(TailnetListenerControl {
        serving: AtomicBool::new(true),
        allow_phones: AtomicBool::new(spawn_cfg.allow_pairing),
        computer_name: Mutex::new(spawn_cfg.computer_name),
        connected,
        drop_tx,
        on_paired: spawn_cfg.on_paired,
        on_peers_changed: spawn_cfg.on_peers_changed,
    });
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let task_ctrl = Arc::clone(&ctrl);
    let conn_limit = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNECTIONS));
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = host_shutdown_rx.changed() => {
                    if *host_shutdown_rx.borrow() {
                        break;
                    }
                }
                accepted = listener.accept() => {
                    match accepted {
                        Ok((stream, _addr)) => {
                            if !task_ctrl.serving.load(Ordering::SeqCst) {
                                drop(stream);
                                continue;
                            }
                            let Ok(permit) = Arc::clone(&conn_limit).try_acquire_owned() else {
                                drop(stream);
                                continue;
                            };
                            let peer_state = Arc::clone(&state);
                            let peer_mode = ListenerMode::Tailnet(Arc::clone(&task_ctrl));
                            let peer_shutdown = shutdown_rx.clone();
                            tokio::spawn(async move {
                                let _permit = permit;
                                let _ = handle_connection(
                                    stream,
                                    bound_port,
                                    peer_state,
                                    peer_mode,
                                    peer_shutdown,
                                )
                                .await;
                            });
                        }
                        Err(_) => {
                            tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await;
                        }
                    }
                }
            }
        }
    });

    Ok(Box::new(HostTailnetListener {
        port: bound_port,
        ctrl,
        shutdown_tx,
        task: Some(task),
    }))
}

pub fn generate_admin_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn write_descriptor(directory: &Path, descriptor: &HostDescriptor) -> std::io::Result<PathBuf> {
    let path = directory.join("host-listener.json");
    let temp = directory.join(format!("host-listener.json.tmp-{}", uuid::Uuid::new_v4()));
    let body = serde_json::to_string_pretty(descriptor).map_err(std::io::Error::other)?;
    let write_res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&temp)?;
        file.write_all(body.as_bytes())?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, &path)
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&temp);
    }
    write_res?;
    Ok(path)
}

pub fn cleanup_descriptor(directory: &Path, admin_token: &str) {
    let path = directory.join("host-listener.json");
    if let Ok(text) = fs::read_to_string(&path) {
        if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
            if parsed.get("adminToken").and_then(Value::as_str) == Some(admin_token) {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

pub struct ServerConfig {
    pub data_directory: PathBuf,
    pub host_id: String,
    pub port: u16,
    pub sotto_version: String,
    pub started_by: Option<String>,
    pub credentials: HostCredentials,
    pub providers: BTreeMap<String, Arc<dyn ProviderAdapter>>,
    pub tailscale: Option<Arc<dyn TailscaleBackend>>,
    pub phone_retry_interval: Option<Duration>,
}

/// Returns whether `provider`'s row in a coordinator shell reports `connection == "connected"`.
fn provider_is_connected(shell: &Value, provider: &str) -> bool {
    shell
        .get("host")
        .and_then(|h| h.get("providers"))
        .and_then(Value::as_array)
        .is_some_and(|providers| {
            providers.iter().any(|row| {
                row.get("id").and_then(Value::as_str) == Some(provider)
                    && row.get("connection").and_then(Value::as_str) == Some("connected")
            })
        })
}

/// After a sign-in's connect: `None` when `provider`'s row is `connected`, else the row's error,
/// the command's top-level error, or Node's fallback sentence (`whyNotConnected`, `runtime.ts:349-352`).
fn why_not_connected(shell: &Value, provider: &str) -> Option<String> {
    let row = shell
        .get("host")
        .and_then(|h| h.get("providers"))
        .and_then(Value::as_array)
        .and_then(|providers| {
            providers
                .iter()
                .find(|item| item.get("id").and_then(Value::as_str) == Some(provider))
        });
    if row.and_then(|r| r.get("connection")).and_then(Value::as_str) == Some("connected") {
        return None;
    }
    if let Some(err) = row
        .and_then(|r| r.get("error"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return Some(err.to_string());
    }
    if let Some(err) = shell
        .get("error")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return Some(err.to_string());
    }
    Some("It did not confirm the connection.".into())
}

/// Whether Hermes's catalog in `shell` carries at least one ChatGPT model (`openai-codex/...`),
/// matching Node's `isHermesChatGptModel` (`src/main/agents/hermesModels.ts:12`) and
/// `connectedHermes()?.hasChatGptModels()` (`src/host/index.ts:362`).
fn has_hermes_chatgpt_models(shell: &Value) -> bool {
    shell
        .get("host")
        .and_then(|h| h.get("models"))
        .and_then(Value::as_array)
        .is_some_and(|models| {
            models.iter().any(|m| {
                m.get("providerId").and_then(Value::as_str) == Some("hermes")
                    && m.get("id")
                        .and_then(Value::as_str)
                        .is_some_and(|id| id.starts_with("openai-codex/"))
            })
        })
}

/// Post-sign-in provider connection matching Node (`src/host/index.ts:355-363`):
/// refreshes Hermes models in place when already connected, verifies the provider row reached
/// `connected`, and verifies Hermes returned ChatGPT models.
async fn connect_provider_after_sign_in(
    coord: &CoordinatorHandle,
    provider: &str,
    client_id: String,
) -> Option<String> {
    let ctx = ClientContext {
        client_id,
        user: String::new(),
        may_answer: false,
    };
    if provider == "hermes" {
        if let Ok(current) = coord.shell(false).await {
            if provider_is_connected(&current, "hermes") {
                let refresh_map = json!({ "type": "refresh", "provider": "hermes" })
                    .as_object()
                    .cloned()
                    .unwrap_or_default();
                return match coord.run_command(ctx, refresh_map).await {
                    Ok(shell) => {
                        if has_hermes_chatgpt_models(&shell) {
                            None
                        } else {
                            Some("Hermes did not return any ChatGPT models.".into())
                        }
                    }
                    Err(err) => Some(err.message),
                };
            }
        }
    }
    let cmd_map = json!({ "type": "connect", "provider": provider })
        .as_object()
        .cloned()
        .unwrap_or_default();
    match coord.run_command(ctx, cmd_map).await {
        Ok(shell) => {
            if let Some(err) = why_not_connected(&shell, provider) {
                return Some(err);
            }
            if provider == "hermes" && !has_hermes_chatgpt_models(&shell) {
                return Some("Hermes did not return any ChatGPT models.".into());
            }
            None
        }
        Err(err) => Some(err.message),
    }
}

/// Post-Hermes-sign-out refresh matching Node (`runtime.ts:1056` `hermesAccountChanged`):
/// refreshes Hermes models when connected without disconnecting Hermes, persisting it off,
/// or stopping running Hermes threads.
async fn refresh_hermes_after_sign_out(coord: &CoordinatorHandle) {
    let Ok(current) = coord.shell(false).await else {
        return;
    };
    if !provider_is_connected(&current, "hermes") {
        return;
    }
    let ctx = ClientContext {
        client_id: "host".into(),
        user: String::new(),
        may_answer: false,
    };
    let cmd_map = json!({ "type": "refresh", "provider": "hermes" })
        .as_object()
        .cloned()
        .unwrap_or_default();
    let _ = coord.run_command(ctx, cmd_map).await;
}

pub struct RunningServer {
    pub state: Arc<HostState>,
    descriptor_stop_tx: watch::Sender<bool>,
    descriptor_task: tokio::task::JoinHandle<()>,
    shutdown_tx: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

impl RunningServer {
    pub async fn start(config: ServerConfig) -> std::io::Result<Self> {
        Self::start_inner(config, None).await
    }

    #[cfg(test)]
    async fn start_with_sign_ins(
        config: ServerConfig,
        sign_ins: Arc<sotto_core::provider_sign_in::ProviderSignIns>,
    ) -> std::io::Result<Self> {
        Self::start_inner(config, Some(sign_ins)).await
    }

    async fn start_inner(
        config: ServerConfig,
        sign_ins_override: Option<Arc<sotto_core::provider_sign_in::ProviderSignIns>>,
    ) -> std::io::Result<Self> {
        let pairing = Arc::new(Mutex::new(
            PairedClients::load(&config.data_directory)
                .map_err(|err| std::io::Error::other(err.to_string()))?,
        ));
        let mut desktops_inner = DesktopClients::new(&config.data_directory);
        desktops_inner.refresh();
        let desktops = Arc::new(Mutex::new(desktops_inner));
        let memory = MemoryStore::open(&config.data_directory.join("memory.sqlite"))
            .map_err(|err| std::io::Error::other(err.to_string()))?;
        let subagents = SubagentStore::open(&config.data_directory.join("subagents.sqlite"))
            .map_err(|err| std::io::Error::other(err.to_string()))?;
        let credentials_secure = config.credentials.is_secure();
        // Every provider holds the host's tool server list from the start; it is filled once the servers exist, below.
        let thread_tools = ThreadTools::default();
        for provider in config.providers.values() {
            provider.use_thread_tools(thread_tools.clone());
        }
        let coordinator = CoordinatorHandle::spawn(
            config.data_directory.clone(),
            config.host_id.clone(),
            credentials_secure,
            config.providers,
        )
        .map_err(std::io::Error::other)?;
        let watcher = Arc::new(
            WatcherHostService::open(
                config.data_directory.clone(),
                config.host_id.clone(),
                coordinator.clone(),
            )
            .map_err(std::io::Error::other)?
            .with_desktops(Arc::clone(&desktops)),
        );
        if let Ok(initial_shell) = coordinator.shell(false).await {
            let _ = watcher.observe_shell(&initial_shell);
        }
        // A thread Watcher watches is kept back from deleting (ADR-0140 decision 3), as Node's coordinator asks its
        // Watcher hooks. The coordinator holds the service weakly, so neither keeps the other alive.
        let watching = Arc::downgrade(&watcher);
        coordinator.set_watched_threads(Arc::new(move || watching.upgrade().map(|watcher| watcher.watched_local_thread_ids()).unwrap_or_default()));
        // A thread here reaches the Watcher on a connected desktop (`watcher-tell`), as Node's host gives its threads
        // `tellWatcherTools` beside a `HostTellWatcherRelay`.
        let tell_watcher_relay = Arc::new(HostTellWatcherRelay::default());
        let tell_watcher = Arc::new(TellWatcherToolServer::new(Arc::new(HostTellWatcher::new(
            coordinator.clone(),
            Arc::clone(&watcher),
            Arc::clone(&tell_watcher_relay),
        ))));
        thread_tools.set(vec![Arc::clone(&tell_watcher) as Arc<dyn ScopedThreadTools>]);

        let listener = TcpListener::bind(("127.0.0.1", config.port)).await?;
        let bound_port = listener.local_addr()?.port();
        let admin_token = generate_admin_token();
        let (revoked_tx, _) = broadcast::channel(64);
        let (capabilities_tx, _) = broadcast::channel(64);
        let phones = HostPhoneAccess::new(
            config.data_directory.clone(),
            config.host_id.clone(),
            Arc::clone(&pairing),
            Arc::clone(&desktops),
            coordinator.clone(),
            revoked_tx.clone(),
            config.tailscale,
            config.phone_retry_interval,
        );

        let sign_in_coord_connect = coordinator.clone();
        let sign_in_coord_hermes = coordinator.clone();
        let sign_ins = sign_ins_override.unwrap_or_else(|| {
            Arc::new(sotto_core::provider_sign_in::ProviderSignIns::new(Arc::new(
                sotto_core::provider_sign_in::SystemSignInBackend::new(
                    config.data_directory.clone(),
                    Arc::new(move |provider, client_id| {
                        let coord = sign_in_coord_connect.clone();
                        Box::pin(async move {
                            connect_provider_after_sign_in(&coord, &provider, client_id).await
                        })
                    }),
                    Arc::new(move || {
                        let coord = sign_in_coord_hermes.clone();
                        Box::pin(async move {
                            refresh_hermes_after_sign_out(&coord).await;
                        })
                    }),
                ),
            )))
        });

        let abs_data_directory = if config.data_directory.is_absolute() {
            config.data_directory.clone()
        } else {
            std::env::current_dir()
                .map(|cwd| cwd.join(&config.data_directory))
                .unwrap_or_else(|_| config.data_directory.clone())
        };
        let branch_moves = Arc::new(sotto_core::branch_moves::HostBranchMoves::new(Arc::new(
            sotto_core::branch_moves::BranchBundles::new(
                abs_data_directory.join("branch-moves"),
                abs_data_directory.join("branch-moves.json"),
            ),
        )));
        let _ = branch_moves.start().await;

        let credentials = Arc::new(Mutex::new(config.credentials));
        let plugins = Arc::new(sotto_core::host_plugins::HostPlugins::new(
            &abs_data_directory,
            Arc::clone(&credentials),
        ));
        {
            let plugins_start = Arc::clone(&plugins);
            let pairing_start = Arc::clone(&pairing);
            let _ = tokio::task::spawn_blocking(move || {
                plugins_start.start(|cid| {
                    pairing_start
                        .lock()
                        .ok()
                        .is_some_and(|p| p.list().iter().any(|c| c.client_id == cid))
                });
            })
            .await;
        }

        let memory = Arc::new(Mutex::new(memory));
        let thread_move_sources = Arc::new(sotto_core::thread_moves::HostThreadMoveSources::new(
            &abs_data_directory,
            coordinator.clone(),
            // No open-delegations check until this host owns delegations (`host-delegation` is
            // still a parity gap). The delegation slice passes `delegations.hasOpen` here, as
            // `threadMovesHost.ts` does, so a parent with open but idle workers is never moved.
            None,
        ));
        let may_answer_memory = Arc::clone(&memory);
        let thread_moves = Arc::new(sotto_core::thread_moves::HostThreadMoves::new(
            &abs_data_directory,
            coordinator.clone(),
            Arc::new(move |cid| {
                may_answer_memory
                    .lock()
                    .ok()
                    .and_then(|m| m.may_grant_remote(cid).ok())
                    .unwrap_or(false)
            }),
            Some(thread_move_sources),
        ));
        thread_moves.start().await;

        let state = Arc::new(HostState {
            data_directory: config.data_directory.clone(),
            host_id: config.host_id,
            port: bound_port,
            sotto_version: config.sotto_version,
            features: advertised_features(),
            admin_token,
            started_by: config.started_by,
            pairing,
            desktops,
            memory,
            subagents: Mutex::new(subagents),
            credentials,
            coordinator,
            phones: Arc::clone(&phones),
            watcher,
            revoked_tx,
            capabilities_tx,
            // A video's parts go to the attachment store's own `uploads` folder, as Node's host writes them.
            uploads: Arc::new(tokio::sync::Mutex::new(FileUploads::new(Some(
                sotto_core::attachment_store::upload_folder(&config.data_directory),
            )))),
            file_reads: Mutex::new(HashSet::new()),
            client_sockets: Mutex::new(HashMap::new()),
            receipts: Arc::new(Mutex::new(CommandReceipts::default())),
            pull_request_confirmations: Arc::new(Mutex::new(PullRequestConfirmations::new())),
            project_copies: sotto_core::project_setup::ProjectCopies::new(),
            sign_ins,
            branch_moves,
            thread_moves,
            plugins,
            thread_tools,
            tell_watcher,
            tell_watcher_relay,
        });

        let initial_descriptor = state.descriptor();
        let mut last_recorded_address = initial_descriptor.tailnet_address.clone();
        write_descriptor(&config.data_directory, &initial_descriptor)?;

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let (descriptor_stop_tx, mut descriptor_stop_rx) = watch::channel(false);
        let mut phones_rx = state.phones.subscribe();
        let desc_state = Arc::clone(&state);
        let descriptor_task = tokio::spawn(async move {
            let mut plugin_tick = tokio::time::interval(Duration::from_secs(30));
            plugin_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            plugin_tick.tick().await;
            loop {
                tokio::select! {
                    _ = descriptor_stop_rx.changed() => {
                        if *descriptor_stop_rx.borrow() {
                            break;
                        }
                    }
                    _ = plugin_tick.tick() => {
                        desc_state.plugins.tick_maintenance();
                    }
                    changed = phones_rx.changed() => {
                        if changed.is_err() || *descriptor_stop_rx.borrow() {
                            break;
                        }
                        let next_addr = desc_state.phones.address();
                        if next_addr != last_recorded_address {
                            let descriptor = desc_state.descriptor();
                            if write_descriptor(&desc_state.data_directory, &descriptor).is_ok() {
                                last_recorded_address = descriptor.tailnet_address;
                            }
                        }
                    }
                }
            }
        });

        // Start Tailscale Serve / phone access alongside the main listener so slow Tailscale
        // checks never hold up startup readiness (matching `src/host/index.ts:432-464`).
        state
            .phones
            .start_background(Arc::downgrade(&state), shutdown_rx.clone());

        // Background observer feeding coordinator shell broadcasts into WatcherHostService so
        // outcomes, standing watches, native takeovers, evidence, and queued checks stay live.
        {
            let observer_watcher = Arc::clone(&state.watcher);
            let observer_coord = state.coordinator.clone();
            let mut observer_rx = observer_coord.subscribe();
            let mut observer_shutdown = shutdown_rx.clone();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = observer_shutdown.changed() => {
                            if *observer_shutdown.borrow() {
                                break;
                            }
                        }
                        bcast = observer_rx.recv() => {
                            match bcast {
                                Ok(CoordinatorBroadcast::Shell(shell)) => {
                                    let to_launch = observer_watcher.observe_shell(&shell);
                                    for (op_id, payload) in to_launch {
                                        let w = Arc::clone(&observer_watcher);
                                        tokio::spawn(async move {
                                            w.launch_queued_check(op_id, payload).await;
                                        });
                                    }
                                }
                                Ok(CoordinatorBroadcast::Detail(_)) => {}
                                Err(broadcast::error::RecvError::Lagged(_)) => {
                                    if let Ok(shell) = observer_coord.shell(false).await {
                                        let to_launch = observer_watcher.observe_shell(&shell);
                                        for (op_id, payload) in to_launch {
                                            let w = Arc::clone(&observer_watcher);
                                            tokio::spawn(async move {
                                                w.launch_queued_check(op_id, payload).await;
                                            });
                                        }
                                    }
                                }
                                Err(broadcast::error::RecvError::Closed) => break,
                            }
                        }
                    }
                }
            });
        }
        let server_state = Arc::clone(&state);
        let conn_limit = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNECTIONS));
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _addr)) => {
                                let Ok(permit) = Arc::clone(&conn_limit).try_acquire_owned() else {
                                    drop(stream);
                                    continue;
                                };
                                let peer_state = Arc::clone(&server_state);
                                let peer_shutdown = shutdown_rx.clone();
                                tokio::spawn(async move {
                                    let _permit = permit;
                                    let _ = handle_connection(
                                        stream,
                                        bound_port,
                                        peer_state,
                                        ListenerMode::Admin,
                                        peer_shutdown,
                                    )
                                    .await;
                                });
                            }
                            Err(_) => {
                                tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await;
                            }
                        }
                    }
                }
            }
        });

        Ok(Self {
            state,
            descriptor_stop_tx,
            descriptor_task,
            shutdown_tx,
            task,
        })
    }

    pub async fn close(self) {
        // Close phone access first so Tailscale Serve removes its mapping before the host stops
        // and no descriptor rewrite races with `cleanup_descriptor` (matching `src/host/index.ts:488-503`).
        self.state.phones.close().await;
        // Stop any in-flight `project-setup` clones/fetches and refuse new ones before releasing the host lock.
        self.state.project_copies.close().await;
        // Stop any active provider CLI sign-ins on shutdown (ADR-0037).
        self.state.sign_ins.close();
        // Stop accepting new thread-move steps on shutdown (ADR-0105 decision 7).
        self.state.thread_moves.close();
        // Drop any staged branch move transfers on shutdown (ADR-0105 decision 8).
        self.state.branch_moves.close().await;
        let _ = self.descriptor_stop_tx.send(true);
        let _ = self.descriptor_task.await;
        let _ = self.shutdown_tx.send(true);
        let _ = self.task.await;
        // No thread reaches Watcher once the host stops: its tool server's listener closes and every waiting ask ends.
        // Emptying the list lets go of the server the providers hold.
        self.state.tell_watcher.close();
        self.state.tell_watcher_relay.close();
        self.state.thread_tools.set(Vec::new());
        self.state.coordinator.shutdown().await;
        cleanup_descriptor(&self.state.data_directory, &self.state.admin_token);
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PairBody {
    v: u8,
    code: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ClientIdBody {
    #[serde(rename = "clientId")]
    client_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyBody {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PhonesCommandBody {
    command: HostAdminPhonesCommand,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TailnetBody {
    #[serde(default)]
    enabled: Option<bool>,
}

enum HeaderReadError {
    TooLarge,
    Io(std::io::Error),
}

async fn read_bounded_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    remaining: &mut usize,
) -> Result<Option<String>, HeaderReadError> {
    let mut line = Vec::new();
    loop {
        let buf = reader.fill_buf().await.map_err(HeaderReadError::Io)?;
        if buf.is_empty() {
            return if line.is_empty() {
                Ok(None)
            } else {
                Ok(Some(String::from_utf8_lossy(&line).into_owned()))
            };
        }
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if take > *remaining {
                return Err(HeaderReadError::TooLarge);
            }
            line.extend_from_slice(&buf[..take]);
            reader.consume(take);
            *remaining -= take;
            return Ok(Some(String::from_utf8_lossy(&line).into_owned()));
        }
        let len = buf.len();
        if len > *remaining {
            return Err(HeaderReadError::TooLarge);
        }
        line.extend_from_slice(buf);
        reader.consume(len);
        *remaining -= len;
    }
}

async fn handle_connection(
    stream: TcpStream,
    listener_port: u16,
    state: Arc<HostState>,
    mode: ListenerMode,
    shutdown: watch::Receiver<bool>,
) -> std::io::Result<()> {
    if let ListenerMode::Tailnet(ref ctrl) = mode {
        if !ctrl.serving.load(Ordering::SeqCst) {
            return Ok(());
        }
    }
    let _ = stream.set_nodelay(true);
    let mut reader = BufReader::new(stream);
    let mut remaining_header_bytes = MAX_HTTP_HEADER_BYTES;

    let read_head = tokio::time::timeout(HTTP_READ_TIMEOUT, async {
        let Some(request_line) =
            read_bounded_line(&mut reader, &mut remaining_header_bytes).await?
        else {
            return Ok::<_, HeaderReadError>(None);
        };
        let mut parts = request_line.split_whitespace();
        let method = parts.next().unwrap_or("").to_string();
        let path = parts.next().unwrap_or("").to_string();

        let mut headers: HashMap<String, String> = HashMap::new();
        loop {
            let Some(line) = read_bounded_line(&mut reader, &mut remaining_header_bytes).await?
            else {
                break;
            };
            if line == "\r\n" || line == "\n" {
                break;
            }
            if let Some((name, value)) = line.split_once(':') {
                headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
            }
            if headers.len() > 64 {
                return Err(HeaderReadError::TooLarge);
            }
        }
        Ok(Some((method, path, headers)))
    })
    .await;

    let (method, path, headers) = match read_head {
        Ok(Ok(Some(head))) => head,
        Ok(Ok(None)) | Err(_) => return Ok(()),
        Ok(Err(HeaderReadError::TooLarge)) => {
            let mut stream = reader.into_inner();
            let _ = send_http_error(&mut stream, HostErrorCode::TooLarge, None).await;
            return Ok(());
        }
        Ok(Err(HeaderReadError::Io(err))) => return Err(err),
    };

    if !is_allowed_origin(headers.get("origin").map(String::as_str)) {
        let mut stream = reader.into_inner();
        send_http_error(&mut stream, HostErrorCode::Forbidden, None).await?;
        return Ok(());
    }

    if method == "GET"
        && path == "/v1/socket"
        && headers
            .get("upgrade")
            .map(|v| v.eq_ignore_ascii_case("websocket"))
            .unwrap_or(false)
    {
        return handle_websocket_upgrade(reader.into_inner(), &headers, state, mode, shutdown)
            .await;
    }

    let content_length = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    if content_length > MAX_HTTP_BODY_BYTES {
        let mut stream = reader.into_inner();
        send_http_error(&mut stream, HostErrorCode::TooLarge, None).await?;
        return Ok(());
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        match tokio::time::timeout(HTTP_READ_TIMEOUT, reader.read_exact(&mut body)).await {
            Ok(Ok(_)) => {}
            Ok(Err(err)) => return Err(err),
            Err(_) => return Ok(()),
        }
    }

    let mut stream = reader.into_inner();
    let bearer = extract_bearer(&headers);

    if method == "GET" && path == "/v1/health" {
        let mut payload = state.descriptor_for_port(listener_port).public_health();
        if let ListenerMode::Tailnet(ref ctrl) = mode {
            let name = ctrl.computer_name();
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("name".into(), Value::String(trimmed.to_string()));
                }
            }
        }
        send_http_json(&mut stream, 200, &payload).await?;
        return Ok(());
    }

    if method != "POST" {
        send_http_error(&mut stream, HostErrorCode::InvalidRequest, None).await?;
        return Ok(());
    }

    if path.starts_with("/v1/admin/") {
        if matches!(mode, ListenerMode::Tailnet(_)) {
            send_http_error(&mut stream, HostErrorCode::InvalidRequest, None).await?;
            return Ok(());
        }
        if !constant_time_eq(bearer.as_bytes(), state.admin_token.as_bytes()) {
            send_http_error(&mut stream, HostErrorCode::Unauthenticated, None).await?;
            return Ok(());
        }
        if path == "/v1/admin/pairing-code" {
            let issued = state.pairing.lock().unwrap().issue_pairing_code();
            let payload = json!({
                "v": HOST_PROTOCOL_VERSION,
                "hostId": state.host_id,
                "code": issued.code,
                "expiresAt": issued.expires_at,
            });
            send_http_json(&mut stream, 200, &payload).await?;
            return Ok(());
        }
        if path == "/v1/admin/phones" {
            let parsed = if body.is_empty() {
                Ok(EmptyBody {})
            } else {
                serde_json::from_slice::<EmptyBody>(&body)
            };
            if parsed.is_err() {
                send_http_error(&mut stream, HostErrorCode::InvalidRequest, None).await?;
                return Ok(());
            }
            let phones_state = state.phones.get_state();
            send_http_json(
                &mut stream,
                200,
                &json!({
                    "v": HOST_PROTOCOL_VERSION,
                    "hostId": state.host_id,
                    "state": phones_state,
                }),
            )
            .await?;
            return Ok(());
        }
        if path == "/v1/admin/phones-command" {
            let parsed: PhonesCommandBody = match serde_json::from_slice::<PhonesCommandBody>(&body) {
                Ok(v) if v.command.validate() => v,
                _ => {
                    send_http_error(&mut stream, HostErrorCode::InvalidRequest, None).await?;
                    return Ok(());
                }
            };
            let answer = state.phones.command(parsed.command).await;
            let mut payload = json!({
                "v": HOST_PROTOCOL_VERSION,
                "hostId": state.host_id,
                "state": answer.state,
            });
            if let Some(obj) = payload.as_object_mut() {
                if let Some(url) = answer.url {
                    obj.insert("url".into(), Value::String(url));
                }
                if let Some(error) = answer.error {
                    obj.insert("error".into(), Value::String(error));
                }
            }
            send_http_json(&mut stream, 200, &payload).await?;
            return Ok(());
        }
        if path == "/v1/admin/tailnet" {
            let parsed: TailnetBody = if body.is_empty() {
                TailnetBody { enabled: None }
            } else {
                match serde_json::from_slice(&body) {
                    Ok(v) => v,
                    Err(_) => {
                        send_http_error(&mut stream, HostErrorCode::InvalidRequest, None).await?;
                        return Ok(());
                    }
                }
            };
            let answer = state.phones.tailnet(parsed.enabled).await;
            let mut payload = json!({
                "v": HOST_PROTOCOL_VERSION,
                "hostId": state.host_id,
                "enabled": answer.enabled,
                "state": answer.state,
            });
            if let Some(obj) = payload.as_object_mut() {
                if let Some(error) = answer.error {
                    obj.insert("error".into(), Value::String(error));
                }
            }
            send_http_json(&mut stream, 200, &payload).await?;
            return Ok(());
        }
        if path == "/v1/admin/revoke-client" {
            let parsed: ClientIdBody = match serde_json::from_slice(&body) {
                Ok(v) => v,
                Err(_) => {
                    send_http_error(&mut stream, HostErrorCode::InvalidRequest, None).await?;
                    return Ok(());
                }
            };
            let revoke_result = state.pairing.lock().unwrap().revoke(&parsed.client_id);
            match revoke_result {
                Ok(revoked) => {
                    let revoked_cid = parsed.client_id.clone();
                    state.phones.handle_client_revoked(parsed.client_id);
                    let plugins = Arc::clone(&state.plugins);
                    tokio::task::spawn_blocking(move || plugins.forget_desktop(&revoked_cid));
                    send_http_json(
                        &mut stream,
                        200,
                        &json!({ "v": HOST_PROTOCOL_VERSION, "hostId": state.host_id, "revoked": revoked }),
                    )
                    .await?;
                }
                Err(_) => {
                    send_http_error(&mut stream, HostErrorCode::Unavailable, None).await?;
                }
            }
            return Ok(());
        }
        if path == "/v1/admin/allow-answers" || path == "/v1/admin/deny-answers" {
            let parsed: ClientIdBody = match serde_json::from_slice(&body) {
                Ok(v) => v,
                Err(_) => {
                    send_http_error(&mut stream, HostErrorCode::InvalidRequest, None).await?;
                    return Ok(());
                }
            };
            let is_paired = state.pairing.lock().unwrap().is_paired(&parsed.client_id);
            if !is_paired {
                send_http_error(&mut stream, HostErrorCode::InvalidRequest, None).await?;
                return Ok(());
            }
            let allowed = path.ends_with("/allow-answers");
            if !allowed && state.phones.is_phone(&parsed.client_id) {
                send_http_error(
                    &mut stream,
                    HostErrorCode::InvalidRequest,
                    Some("Remove a phone to stop it answering."),
                )
                .await?;
                return Ok(());
            }
            let write_res = state.memory.lock().unwrap().set_remote_answers(
                &parsed.client_id,
                allowed,
                REMOTE_ANSWER_GRANT_NOTE,
            );
            match write_res {
                Ok(()) => {
                    let _ = state.capabilities_tx.send(parsed.client_id);
                    send_http_json(
                        &mut stream,
                        200,
                        &json!({ "v": HOST_PROTOCOL_VERSION, "hostId": state.host_id, "ok": true }),
                    )
                    .await?;
                }
                Err(_) => {
                    send_http_error(&mut stream, HostErrorCode::Unavailable, None).await?;
                }
            }
            return Ok(());
        }
        send_http_error(&mut stream, HostErrorCode::InvalidRequest, None).await?;
        return Ok(());
    }

    if path == "/v1/pair" {
        if let ListenerMode::Tailnet(ref ctrl) = mode {
            if !ctrl.allow_phones.load(Ordering::SeqCst) {
                let msg = phones_off_message(Some(&ctrl.computer_name()));
                send_http_error(&mut stream, HostErrorCode::Forbidden, Some(&msg)).await?;
                return Ok(());
            }
        }
        let parsed: PairBody = match serde_json::from_slice::<PairBody>(&body) {
            Ok(v) if v.v == HOST_PROTOCOL_VERSION => v,
            _ => {
                send_http_error(&mut stream, HostErrorCode::InvalidRequest, None).await?;
                return Ok(());
            }
        };
        let result = state
            .pairing
            .lock()
            .unwrap()
            .redeem_pairing_code(&parsed.code, &parsed.name);
        match result {
            Ok(paired) => {
                if let ListenerMode::Tailnet(ref ctrl) = mode {
                    (ctrl.on_paired)(paired.client_id.clone());
                }
                send_http_json(
                    &mut stream,
                    200,
                    &json!({
                        "v": HOST_PROTOCOL_VERSION,
                        "hostId": state.host_id,
                        "clientId": paired.client_id,
                        "token": paired.token,
                    }),
                )
                .await?;
            }
            Err(PairingError::CodeRejected) => {
                send_http_error(
                    &mut stream,
                    HostErrorCode::Unauthenticated,
                    Some(sotto_core::PAIRING_CODE_REJECTED),
                )
                .await?;
            }
            Err(_) => {
                send_http_error(&mut stream, HostErrorCode::Unavailable, None).await?;
            }
        }
        return Ok(());
    }

    if path == "/v1/session" {
        let client_id = state.pairing.lock().unwrap().verify_token(bearer);
        let Some(client_id) = client_id else {
            send_http_error(&mut stream, HostErrorCode::Unauthenticated, None).await?;
            return Ok(());
        };
        if let ListenerMode::Tailnet(ref ctrl) = mode {
            if !ctrl.allow_phones.load(Ordering::SeqCst) {
                let is_desktop = {
                    let mut desktops = state.desktops.lock().unwrap();
                    desktops.refresh();
                    desktops.has(&client_id)
                };
                if !is_desktop {
                    let msg = phones_off_message(Some(&ctrl.computer_name()));
                    send_http_error(&mut stream, HostErrorCode::Forbidden, Some(&msg)).await?;
                    return Ok(());
                }
            }
        }
        let issued = state.pairing.lock().unwrap().issue_session(&client_id);
        let Some(session) = issued else {
            send_http_error(&mut stream, HostErrorCode::Unauthenticated, None).await?;
            return Ok(());
        };
        send_http_json(
            &mut stream,
            200,
            &json!({
                "v": HOST_PROTOCOL_VERSION,
                "hostId": state.host_id,
                "clientId": client_id,
                "session": session.session,
                "expiresAt": session.expires_at,
            }),
        )
        .await?;
        return Ok(());
    }

    if path == "/v1/revoke" {
        let client_id = state.pairing.lock().unwrap().verify_token(bearer);
        let Some(client_id) = client_id else {
            send_http_error(&mut stream, HostErrorCode::Unauthenticated, None).await?;
            return Ok(());
        };
        let revoke_result = state.pairing.lock().unwrap().revoke(&client_id);
        match revoke_result {
            Ok(revoked) => {
                let revoked_cid = client_id.clone();
                state.phones.handle_client_revoked(client_id);
                let plugins = Arc::clone(&state.plugins);
                tokio::task::spawn_blocking(move || plugins.forget_desktop(&revoked_cid));
                if let ListenerMode::Tailnet(ref ctrl) = mode {
                    (ctrl.on_peers_changed)();
                }
                send_http_json(
                    &mut stream,
                    200,
                    &json!({ "v": HOST_PROTOCOL_VERSION, "hostId": state.host_id, "revoked": revoked }),
                )
                .await?;
            }
            Err(_) => {
                send_http_error(&mut stream, HostErrorCode::Unavailable, None).await?;
            }
        }
        return Ok(());
    }

    send_http_error(&mut stream, HostErrorCode::InvalidRequest, None).await?;
    Ok(())
}

enum OutboundFrame {
    Text(String),
    Pong(Vec<u8>),
    Close,
}

#[derive(Debug, Clone)]
struct WatcherWritten {
    revision: String,
    record: String,
    progress: Vec<WatcherProgressEntry>,
}

#[derive(Default)]
struct WatcherPeerState {
    scope: Option<WatcherIdentity>,
    last_revision: Option<String>,
    written: Option<WatcherWritten>,
}

impl WatcherPeerState {
    fn reset(&mut self) {
        self.scope = None;
        self.last_revision = None;
        self.written = None;
    }

    fn record_written(&mut self, projection: &WatcherHostProjection, track_progress: bool) {
        self.last_revision = Some(projection.revision.clone());
        if track_progress {
            self.written = Some(WatcherWritten {
                revision: projection.revision.clone(),
                record: watcher_record_digest(projection),
                progress: projection.progress.clone().unwrap_or_default(),
            });
        } else {
            self.written = None;
        }
    }
}

fn push_watcher_projection(
    state: &HostState,
    client_id: &str,
    wire: &ClientWireState,
    watcher_peer: &mut WatcherPeerState,
    out_tx: &mpsc::UnboundedSender<OutboundFrame>,
) -> bool {
    if !wire.hello_done || !wire.has("watcher-reads") {
        return true;
    }
    let Some(master) = watcher_peer.scope.clone() else {
        return true;
    };
    let is_desktop = {
        let mut desktops = state.desktops.lock().unwrap();
        desktops.refresh();
        desktops.has(client_id)
    };
    if !is_desktop {
        return true;
    }
    let projection = state.watcher.remote_projection(&master, client_id);
    if watcher_peer.last_revision.as_deref() == Some(projection.revision.as_str()) {
        return true;
    }
    let track_progress = wire.has("watcher-progress");
    if track_progress {
        let record_digest = watcher_record_digest(&projection);
        if let Some(ref written) = watcher_peer.written {
            if written.record == record_digest
                && watcher_peer.last_revision.as_deref() == Some(written.revision.as_str())
            {
                let change = watcher_progress_change(
                    &written.progress,
                    projection.progress.as_deref().unwrap_or(&[]),
                );
                let progress = WatcherHostProgress {
                    base_revision: written.revision.clone(),
                    revision: projection.revision.clone(),
                    observed_at: projection.observed_at.clone(),
                    changed: change.changed,
                    removed: change.removed,
                    whole: change.whole,
                };
                let frame = json!({
                    "v": HOST_PROTOCOL_VERSION,
                    "event": "watcher-progress",
                    "progress": progress,
                });
                if let Ok(encoded) = serde_json::to_string(&frame) {
                    if out_tx.send(OutboundFrame::Text(encoded)).is_err() {
                        return false;
                    }
                    watcher_peer.record_written(&projection, true);
                }
                return true;
            }
        }
    }
    let frame = json!({
        "v": HOST_PROTOCOL_VERSION,
        "event": "watcher-state",
        "projection": projection,
    });
    if let Ok(encoded) = serde_json::to_string(&frame) {
        if out_tx.send(OutboundFrame::Text(encoded)).is_err() {
            return false;
        }
        watcher_peer.record_written(&projection, track_progress);
    }
    true
}

async fn handle_websocket_upgrade(
    mut stream: TcpStream,
    headers: &HashMap<String, String>,
    state: Arc<HostState>,
    mode: ListenerMode,
    mut shutdown: watch::Receiver<bool>,
) -> std::io::Result<()> {
    let session = extract_bearer(headers).to_string();
    let auth = {
        let mut pairing = state.pairing.lock().unwrap();
        pairing
            .verify_session_with_expiry(&session)
            .map(|(cid, expiry_ms)| {
                let name = pairing
                    .list()
                    .iter()
                    .find(|c| c.client_id == cid)
                    .map(|c| c.name.clone())
                    .unwrap_or_else(|| "Paired client".into());
                (cid, name, expiry_ms)
            })
    };
    let Some((client_id, client_name, expiry_ms)) = auth else {
        stream
            .write_all(
                b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            )
            .await?;
        return Ok(());
    };
    if let ListenerMode::Tailnet(ref ctrl) = mode {
        if !ctrl.serving.load(Ordering::SeqCst) {
            return Ok(());
        }
        let admitted = ctrl.allow_phones.load(Ordering::SeqCst)
            || state.desktops.lock().unwrap().has(&client_id)
            || {
                let mut desktops = state.desktops.lock().unwrap();
                desktops.refresh();
                desktops.has(&client_id)
            };
        if !admitted {
            stream
                .write_all(
                    b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                )
                .await?;
            return Ok(());
        }
    }
    let key = headers.get("sec-websocket-key").map(String::as_str);
    let version = headers.get("sec-websocket-version").map(String::as_str);

    let Some(key) = key else {
        stream
            .write_all(b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
            .await?;
        return Ok(());
    };
    if version != Some("13") || !is_valid_websocket_key(key) {
        stream
            .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
            .await?;
        return Ok(());
    }

    let deflate = deflate_offered(headers.get("sec-websocket-extensions").map(String::as_str));
    let accept = websocket_accept(key);
    let mut response = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n"
    );
    if deflate {
        response.push_str(&format!("Sec-WebSocket-Extensions: {DEFLATE_RESPONSE}\r\n"));
    }
    response.push_str("\r\n");
    stream.write_all(response.as_bytes()).await?;
    stream.flush().await?;

    let _connected_guard = match mode {
        ListenerMode::Tailnet(ref ctrl) => {
            Some(ConnectedPeerGuard::new(Arc::clone(ctrl), client_id.clone()))
        }
        ListenerMode::Admin => None,
    };
    let _client_socket = ClientSocket::open(Arc::clone(&state), &client_id);

    let (mut read_half, mut write_half) = tokio::io::split(stream);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutboundFrame>();
    let (in_tx, mut in_rx) = mpsc::channel(64);

    // Dedicated cancel-safe reader task: `read_ws_message` is never cancelled mid-frame by
    // coordinator broadcasts, revocations, or timers, and WebSocket Pings are answered right
    // away so slow operations never starve the peer's heartbeat.
    let ping_out_tx = out_tx.clone();
    let reader_task = tokio::spawn(async move {
        let mut reader_state = WsReaderState::default();
        loop {
            let res = read_ws_message(&mut read_half, deflate, &mut reader_state).await;
            if let Ok(WsMessage::Ping(payload)) = res {
                if ping_out_tx.send(OutboundFrame::Pong(payload)).is_err() {
                    break;
                }
                continue;
            }
            let done = matches!(&res, Ok(WsMessage::Close) | Err(_));
            if in_tx.send(res).await.is_err() || done {
                break;
            }
        }
    });

    let writer_task = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            let res = match frame {
                OutboundFrame::Text(text) => write_ws_text(&mut write_half, &text, deflate).await,
                OutboundFrame::Pong(payload) => write_ws_pong(&mut write_half, &payload).await,
                OutboundFrame::Close => {
                    let _ = write_ws_close(&mut write_half).await;
                    break;
                }
            };
            if res.is_err() {
                break;
            }
        }
    });

    let mut wire = ClientWireState::default();
    wire.host_id = state.host_id.clone();
    let initial_desktop = {
        let mut desktops = state.desktops.lock().unwrap();
        desktops.refresh();
        desktops.has(&client_id)
    };
    wire.is_phone_peer = !desktop_on_listener(&mode, initial_desktop);
    let mut watcher_peer = WatcherPeerState::default();
    let mut revoked_rx = state.revoked_tx.subscribe();
    let mut drop_rx = match mode {
        ListenerMode::Tailnet(ref ctrl) => Some(ctrl.drop_tx.subscribe()),
        ListenerMode::Admin => None,
    };
    let mut capabilities_rx = state.capabilities_tx.subscribe();
    let mut coord_rx = state.coordinator.subscribe();
    let mut watcher_rx = state.watcher.subscribe();
    let mut plugins_rx = state.plugins.subscribe();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let remaining_ms = (expiry_ms - now_ms).max(0) as u64;
    let expiry_sleep = tokio::time::sleep(Duration::from_millis(remaining_ms));
    tokio::pin!(expiry_sleep);

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                let _ = out_tx.send(OutboundFrame::Close);
                break;
            }
            revoked_id = revoked_rx.recv() => {
                if matches!(revoked_id, Ok(ref id) if id == &client_id)
                    || state.pairing.lock().unwrap().verify_session(&session).as_deref() != Some(client_id.as_str())
                {
                    let _ = out_tx.send(OutboundFrame::Close);
                    break;
                }
            }
            _ = async {
                match drop_rx.as_mut() {
                    Some(rx) => {
                        let _ = rx.recv().await;
                    }
                    None => std::future::pending::<()>().await,
                }
            } => {
                let keep = if let ListenerMode::Tailnet(ref ctrl) = mode {
                    ctrl.serving.load(Ordering::SeqCst)
                        && state.pairing.lock().unwrap().verify_session(&session).as_deref()
                            == Some(client_id.as_str())
                        && (ctrl.allow_phones.load(Ordering::SeqCst)
                            || state.desktops.lock().unwrap().has(&client_id))
                } else {
                    true
                };
                if !keep {
                    let _ = out_tx.send(OutboundFrame::Close);
                    break;
                }
            }
            cap_id = capabilities_rx.recv() => {
                if wire.hello_done && matches!(cap_id, Ok(ref id) if id == &client_id) {
                    let may_answer = state
                        .memory
                        .lock()
                        .unwrap()
                        .may_grant_remote(&client_id)
                        .unwrap_or(false);
                    if let Ok(shell) = state.coordinator.shell(may_answer).await {
                        let frame = wire.encode_shell_push(shell);
                        if let Ok(encoded) = serde_json::to_string(&frame) {
                            if out_tx.send(OutboundFrame::Text(encoded)).is_err() {
                                break;
                            }
                        }
                    }
                }
            }
            _ = &mut expiry_sleep => {
                let _ = out_tx.send(OutboundFrame::Close);
                break;
            }
            bcast = coord_rx.recv() => {
                if !wire.hello_done {
                    continue;
                }
                if !forward_coordinator_broadcast(&state, &client_id, &mut wire, &out_tx, bcast).await {
                    break;
                }
            }
            watcher_ev = watcher_rx.recv() => {
                match watcher_ev {
                    Ok(()) | Err(broadcast::error::RecvError::Lagged(_)) => {
                        if !push_watcher_projection(&state, &client_id, &wire, &mut watcher_peer, &out_tx) {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => {}
                }
            }
            plugin_ev = plugins_rx.recv() => {
                if !wire.hello_done {
                    continue;
                }
                match plugin_ev {
                    Ok(ev) => match ev {
                        sotto_core::host_plugins::HostPluginEvent::MeshyModelsNews(news) => {
                            let wants_desktop = wire.meshy_models
                                && offered_features(&state, &mode, &client_id)
                                    .iter()
                                    .any(|f| f == "plugin-meshy-models");
                            let wants_phone = wire.meshy_phone;
                            if wants_desktop {
                                let frame = json!({
                                    "v": HOST_PROTOCOL_VERSION,
                                    "event": "plugin-meshy-models",
                                    "news": news,
                                });
                                if let Ok(encoded) = serde_json::to_string(&frame) {
                                    if out_tx.send(OutboundFrame::Text(encoded)).is_err() {
                                        break;
                                    }
                                }
                            } else if wants_phone {
                                let mut filtered = serde_json::Map::new();
                                if let Some(changed) = news.get("changed") {
                                    let tid = changed
                                        .get("threadId")
                                        .and_then(Value::as_str)
                                        .unwrap_or("");
                                    if !tid.is_empty() && !hides_thread(&state, &wire, tid).await {
                                        filtered.insert("changed".into(), changed.clone());
                                    }
                                }
                                if let Some(removed) = news.get("removed") {
                                    filtered.insert("removed".into(), removed.clone());
                                }
                                if !filtered.is_empty() {
                                    let frame = json!({
                                        "v": HOST_PROTOCOL_VERSION,
                                        "event": "plugin-meshy-models",
                                        "news": Value::Object(filtered),
                                    });
                                    if let Ok(encoded) = serde_json::to_string(&frame) {
                                        if out_tx.send(OutboundFrame::Text(encoded)).is_err() {
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                        sotto_core::host_plugins::HostPluginEvent::ElevenLabsSoundsNews(news) => {
                            if wire.elevenlabs_sounds
                                && offered_features(&state, &mode, &client_id)
                                    .iter()
                                    .any(|f| f == "plugin-elevenlabs-sounds")
                            {
                                let frame = json!({
                                    "v": HOST_PROTOCOL_VERSION,
                                    "event": "plugin-elevenlabs-sounds",
                                    "news": news,
                                });
                                if let Ok(encoded) = serde_json::to_string(&frame) {
                                    if out_tx.send(OutboundFrame::Text(encoded)).is_err() {
                                        break;
                                    }
                                }
                            }
                        }
                        sotto_core::host_plugins::HostPluginEvent::MeshySpendingChanged => {
                            if wire.meshy_spending
                                && offered_features(&state, &mode, &client_id)
                                    .iter()
                                    .any(|f| f == "plugin-meshy-spending")
                            {
                                let plugins = Arc::clone(&state.plugins);
                                let cid = client_id.clone();
                                if let Ok(Ok(reports)) =
                                    tokio::task::spawn_blocking(move || plugins.own_meshy_spending(&cid)).await
                                {
                                    let frame = json!({
                                        "v": HOST_PROTOCOL_VERSION,
                                        "event": "plugin-meshy-spending",
                                        "reports": reports,
                                    });
                                    if let Ok(encoded) = serde_json::to_string(&frame) {
                                        if out_tx.send(OutboundFrame::Text(encoded)).is_err() {
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                        sotto_core::host_plugins::HostPluginEvent::ElevenLabsSpendingChanged => {
                            if wire.elevenlabs_spending
                                && offered_features(&state, &mode, &client_id)
                                    .iter()
                                    .any(|f| f == "plugin-elevenlabs-spending")
                            {
                                let plugins = Arc::clone(&state.plugins);
                                let cid = client_id.clone();
                                if let Ok(Ok(reports)) =
                                    tokio::task::spawn_blocking(move || plugins.own_elevenlabs_spending(&cid)).await
                                {
                                    let frame = json!({
                                        "v": HOST_PROTOCOL_VERSION,
                                        "event": "plugin-elevenlabs-spending",
                                        "reports": reports,
                                    });
                                    if let Ok(encoded) = serde_json::to_string(&frame) {
                                        if out_tx.send(OutboundFrame::Text(encoded)).is_err() {
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    },
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let offered = offered_features(&state, &mode, &client_id);
                        if wire.meshy_spending && offered.iter().any(|f| f == "plugin-meshy-spending") {
                            let plugins = Arc::clone(&state.plugins);
                            let cid = client_id.clone();
                            if let Ok(Ok(reports)) =
                                tokio::task::spawn_blocking(move || plugins.own_meshy_spending(&cid)).await
                            {
                                let frame = json!({
                                    "v": HOST_PROTOCOL_VERSION,
                                    "event": "plugin-meshy-spending",
                                    "reports": reports,
                                });
                                if let Ok(encoded) = serde_json::to_string(&frame) {
                                    if out_tx.send(OutboundFrame::Text(encoded)).is_err() {
                                        break;
                                    }
                                }
                            }
                        }
                        if wire.elevenlabs_spending
                            && offered.iter().any(|f| f == "plugin-elevenlabs-spending")
                        {
                            let plugins = Arc::clone(&state.plugins);
                            let cid = client_id.clone();
                            if let Ok(Ok(reports)) =
                                tokio::task::spawn_blocking(move || plugins.own_elevenlabs_spending(&cid)).await
                            {
                                let frame = json!({
                                    "v": HOST_PROTOCOL_VERSION,
                                    "event": "plugin-elevenlabs-spending",
                                    "reports": reports,
                                });
                                if let Ok(encoded) = serde_json::to_string(&frame) {
                                    if out_tx.send(OutboundFrame::Text(encoded)).is_err() {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => {}
                }
            }
            maybe_msg = in_rx.recv() => {
                let Some(msg) = maybe_msg else {
                    let _ = out_tx.send(OutboundFrame::Close);
                    break;
                };
                match msg {
                    Ok(WsMessage::Text(text)) => {
                        if state.pairing.lock().unwrap().verify_session(&session).as_deref()
                            != Some(client_id.as_str())
                        {
                            let _ = out_tx.send(OutboundFrame::Close);
                            break;
                        }
                        if let Some(reply) = dispatch_ws_request(
                            &state,
                            &mode,
                            &client_id,
                            &client_name,
                            &session,
                            &mut wire,
                            &mut watcher_peer,
                            &out_tx,
                            &text,
                        )
                        .await
                        {
                            let op = serde_json::from_str::<Value>(&text)
                                .ok()
                                .and_then(|req| req.get("op").and_then(Value::as_str).map(ToString::to_string));
                            let Ok(encoded) = encode_ws_reply(&reply, op.as_deref().unwrap_or("")) else {
                                break;
                            };
                            if out_tx.send(OutboundFrame::Text(encoded)).is_err() {
                                break;
                            }
                        }
                    }
                    Ok(WsMessage::Ping(payload)) => {
                        if out_tx.send(OutboundFrame::Pong(payload)).is_err() {
                            break;
                        }
                    }
                    Ok(WsMessage::Pong(_)) => {}
                    Ok(WsMessage::Close) | Err(_) => {
                        let _ = out_tx.send(OutboundFrame::Close);
                        break;
                    }
                }
            }
        }
    }

    // Mark the connection gone immediately so in-flight transfers abort before writer drain.
    wire.conn_gone.store(true, Ordering::SeqCst);
    // An ask still waiting on this desktop has no answer now, and may have been taken.
    if let Some(desktop) = wire.tell_watcher.take() {
        state.tell_watcher_relay.desktop_gone(&desktop);
    }
    reader_task.abort();
    drop(out_tx);
    let _ = writer_task.await;
    // A client that went shows nothing now (ADR-0092).
    state.coordinator.forget_observer(wire.observer.clone());
    // Discard any branch move transfers staged by this connection (ADR-0105 decision 8).
    state.branch_moves.drop_connection(wire.conn_id).await;
    Ok(())
}

/// This connection as a desktop the relay pushes a thread's message for Watcher to, as Node's `peer.tellWatcher`: only
/// while its session still stands and its socket is open. It holds the socket weakly, so it never keeps it open.
fn tell_watcher_desktop(
    state: &HostState,
    client_id: &str,
    session: &str,
    out_tx: &mpsc::UnboundedSender<OutboundFrame>,
) -> Arc<TellWatcherDesktop> {
    let socket = out_tx.downgrade();
    let pairing = Arc::clone(&state.pairing);
    let (session, owner) = (session.to_string(), client_id.to_string());
    TellWatcherDesktop::new(client_id, move |ask_id: &str, ask: &Value| {
        let authenticated = pairing.lock().ok().and_then(|mut pairing| pairing.verify_session(&session)).as_deref() == Some(owner.as_str());
        let Some(socket) = socket.upgrade().filter(|_| authenticated) else { return false };
        let frame = json!({ "v": HOST_PROTOCOL_VERSION, "event": "watcher-tell-ask", "askId": ask_id, "ask": ask });
        serde_json::to_string(&frame).is_ok_and(|text| socket.send(OutboundFrame::Text(text)).is_ok())
    })
}

/// Sends one connection what the coordinator published: its shell, a thread's update, or the whole shell again after
/// this connection fell behind. Each shell, and a lag that may have skipped one, first tells it of each answer it watches
/// that a provider took, as Node checks `answerWatches` on every publication. False when the socket is gone.
async fn forward_coordinator_broadcast(
    state: &HostState,
    client_id: &str,
    wire: &mut ClientWireState,
    out_tx: &mpsc::UnboundedSender<OutboundFrame>,
    bcast: Result<CoordinatorBroadcast, broadcast::error::RecvError>,
) -> bool {
    match bcast {
        Ok(CoordinatorBroadcast::Shell(mut shell)) => {
            if !push_answer_receipts(state, client_id, wire, out_tx).await {
                return false;
            }
            let may_answer = state.memory.lock().unwrap().may_grant_remote(client_id).unwrap_or(false);
            if let Some(obj) = shell.as_object_mut() {
                obj.insert("clientCapabilities".into(), json!({ "mayAnswer": may_answer }));
            }
            let frame = wire.encode_shell_push(shell);
            if let Ok(encoded) = serde_json::to_string(&frame) {
                if out_tx.send(OutboundFrame::Text(encoded)).is_err() {
                    return false;
                }
            }
        }
        Ok(CoordinatorBroadcast::Detail(detail)) => {
            if let Some(frame) = wire.encode_detail_update_push(&detail) {
                if let Ok(encoded) = serde_json::to_string(&frame) {
                    if out_tx.send(OutboundFrame::Text(encoded)).is_err() {
                        return false;
                    }
                }
            }
        }
        Err(broadcast::error::RecvError::Lagged(_)) => {
            if !push_answer_receipts(state, client_id, wire, out_tx).await {
                return false;
            }
            // On lag, resend whole shell cleanly so the client stays in sync.
            let may_answer = state.memory.lock().unwrap().may_grant_remote(client_id).unwrap_or(false);
            if let Ok(shell) = state.coordinator.shell(may_answer).await {
                let frame = wire.encode_shell_push(shell);
                if let Ok(encoded) = serde_json::to_string(&frame) {
                    let _ = out_tx.send(OutboundFrame::Text(encoded));
                }
            }
        }
        Err(broadcast::error::RecvError::Closed) => return false,
    }
    true
}

/// One paired client's command under its own request ID, as Node's socket server keeps its receipt (`CommandReceipts`):
/// a command sent again under that ID is answered from its first run, and one that passed every check is kept while it
/// runs and once it ended. The digest is of the command alone, kept in memory only.
struct CommandReceipt<'a> {
    state: &'a HostState,
    client_id: &'a str,
    request_id: String,
    digest: String,
}

struct PullRequestConfirmRedeem {
    thread_id: String,
    url: String,
    action: ConfirmedPullRequestAction,
    method: Option<sotto_core::pull_requests::GitPullRequestMergeMethod>,
    confirmation: Option<String>,
}

impl<'a> CommandReceipt<'a> {
    fn new(state: &'a HostState, client_id: &'a str, request_id: &str, command: &serde_json::Map<String, Value>) -> Self {
        let digest = sha256_hex(serde_json::to_string(command).unwrap_or_default().as_bytes());
        Self { state, client_id, request_id: request_id.to_string(), digest }
    }

    /// The answer to a command this client already sent under this request ID, before any other check, as Node answers
    /// it: refused if it says something else, waited on while it runs, and then answered as it ended, a failure in its
    /// code's own words. None when this client sent no command under the ID, or none the host still keeps.
    async fn replay(&self, wire: &mut ClientWireState, may_answer: bool) -> Option<HostResponseEnvelope> {
        let previous = self.state.receipts.lock().unwrap().get(self.client_id, &self.request_id)?;
        let id = self.request_id.clone();
        if previous.digest != self.digest {
            return Some(HostResponseEnvelope::err(id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message()));
        }
        Some(match previous.settled().await {
            None => HostResponseEnvelope::err(id, HostErrorCode::Unavailable, HostErrorCode::Unavailable.default_message()),
            Some(Receipt { error: Some(code), .. }) => HostResponseEnvelope::err(id, code, code.default_message()),
            Some(_) => match self.state.coordinator.shell(may_answer).await {
                Ok(raw_shell) => HostResponseEnvelope::ok(id, wire.encode_command_shell(raw_shell)),
                Err(err) => HostResponseEnvelope::err(id, err.code, err.message),
            },
        })
    }

    /// Runs a command that passed every check, its receipt kept first, as Node keeps one only after every refusal: busy
    /// when the store is full of pending work. The command runs to its end and settles its receipt whether or not the
    /// socket stays to hear it.
    async fn run(
        self,
        client: ClientContext,
        command: serde_json::Map<String, Value>,
        confirm_redeem: Option<PullRequestConfirmRedeem>,
        answering_draft: bool,
        wire: &mut ClientWireState,
    ) -> HostResponseEnvelope {
        let CommandReceipt { state, client_id, request_id, digest } = self;
        let match_head_commit: Option<String>;
        {
            // Only pending work is busy: settled receipts make room. Check room BEFORE redeeming any single-use
            // pull request confirmation receipt so a `busy` refusal never burns the client's receipt (Node socketServer.ts:1703).
            let mut receipts = state.receipts.lock().unwrap();
            if !receipts.make_room() {
                return HostResponseEnvelope::err(request_id, HostErrorCode::Busy, HostErrorCode::Busy.default_message());
            }
            match_head_commit = if let Some(redeem) = confirm_redeem {
                let redeemed = state
                    .pull_request_confirmations
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .redeem(client_id, redeem.confirmation.as_deref(), &redeem.thread_id, &redeem.url, redeem.action, redeem.method);
                match redeemed {
                    Ok(head) => head,
                    Err(message) => return HostResponseEnvelope::err(request_id, HostErrorCode::Forbidden, message),
                }
            } else {
                None
            };
            receipts.record(client_id, &request_id, digest);
        }
        let cmd_kind = command.get("type").and_then(Value::as_str).unwrap_or_default().to_string();
        let deleted_thread_id = (cmd_kind == "delete-thread")
            .then(|| {
                command
                    .get("threadId")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
            })
            .flatten();
        let is_answer = cmd_kind == "answer" || (cmd_kind == "send" && answering_draft);
        // Always supply the deterministic decision ID for both `answer` and `send` so a question arriving between the
        // socket pre-check and coordinator execution still records the client's exact decision ID (no TOCTOU).
        let decision_id = matches!(cmd_kind.as_str(), "answer" | "send")
            .then(|| answer_decision_id(client_id, &request_id));
        let selected_thread_id = wire.selected_thread_id.clone();
        // Set `editing_thread_id` BEFORE awaiting a queued `compose` and revert on error so pushes during a
        // queued `compose` reflect the active composer (matching `src/host/socketServer.ts:1737-1748`).
        let previous_editor = wire.editing_thread_id.clone();
        if cmd_kind == "compose" {
            wire.editing_thread_id = wire.selected_thread_id.clone();
        }
        let queued = state.coordinator.enqueue_command_with_context(
            client,
            command,
            decision_id,
            match_head_commit,
            selected_thread_id,
        );
        let receipts = Arc::clone(&state.receipts);
        let cleanup_on_delete = deleted_thread_id.map(|tid| {
            (
                Arc::clone(&state.plugins),
                Arc::clone(&state.thread_moves),
                tid,
            )
        });
        let (client_key, request_key) = (client_id.to_string(), request_id.clone());
        let (ended_tx, ended_rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let outcome = match queued {
                Ok(reply) => reply.await.unwrap_or_else(|_| Err(sotto_core::CoordinatorError::unavailable("Host coordinator stopped."))),
                Err(err) => Err(err),
            };
            receipts.lock().unwrap().settle(&client_key, &request_key, ended_receipt(is_answer, &outcome));
            if let (Some((plugins, thread_moves, tid)), Ok(raw_shell)) = (cleanup_on_delete, &outcome) {
                // `delete-thread` does not clear a stale `coordinator.error` left by an earlier refused
                // command, so forget plugin and thread-move records whenever the thread is no longer present
                // in the shell (matching Node's `onThreadsDeleted` in `src/host/index.ts:350`).
                let still_present = raw_shell
                    .get("host")
                    .and_then(|h| h.get("threads"))
                    .and_then(Value::as_array)
                    .is_some_and(|threads| {
                        threads
                            .iter()
                            .any(|t| t.get("id").and_then(Value::as_str) == Some(tid.as_str()))
                    });
                if !still_present {
                    let tid_for_moves = tid.clone();
                    thread_moves.forget_threads(&[tid_for_moves]).await;
                    tokio::task::spawn_blocking(move || {
                        plugins.forget_threads(&[tid]);
                    });
                }
            }
            let _ = ended_tx.send(outcome);
        });
        match ended_rx.await {
            Ok(Ok(raw_shell)) => {
                let has_err = raw_shell
                    .get("error")
                    .and_then(Value::as_str)
                    .is_some_and(|e| !e.is_empty());
                if cmd_kind == "compose" && has_err {
                    wire.editing_thread_id = previous_editor;
                } else if !has_err && matches!(cmd_kind.as_str(), "cancel-draft" | "send") {
                    wire.editing_thread_id = None;
                }
                HostResponseEnvelope::ok(request_id, wire.encode_command_shell(raw_shell))
            }
            Ok(Err(err)) => {
                if cmd_kind == "compose" {
                    wire.editing_thread_id = previous_editor;
                }
                HostResponseEnvelope::err(request_id, err.code, err.message)
            }
            Err(_) => {
                if cmd_kind == "compose" {
                    wire.editing_thread_id = previous_editor;
                }
                HostResponseEnvelope::err(request_id, HostErrorCode::Unavailable, HostErrorCode::Unavailable.default_message())
            }
        }
    }
}

/// Tells a client that takes `answer-receipts` of each answer it watches that a provider has now taken, as Node's
/// socket server does on each of the host's publications, and stops watching each one it was told of. False when the
/// socket is gone.
async fn push_answer_receipts(
    state: &HostState,
    client_id: &str,
    wire: &mut ClientWireState,
    out_tx: &mpsc::UnboundedSender<OutboundFrame>,
) -> bool {
    if !wire.has("answer-receipts") || wire.answer_watches.is_empty() {
        return true;
    }
    let watched = wire.answer_watches.watched().to_vec();
    let accepted = state.coordinator.accepted_answers(client_id.to_string(), watched.clone()).await.unwrap_or_default();
    for (command_id, target) in watched.iter().filter(|(command_id, _)| accepted.contains(command_id)) {
        let frame = json!({ "v": HOST_PROTOCOL_VERSION, "event": "answer-receipt", "acceptedAnswer": target.accepted(command_id) });
        let Ok(encoded) = serde_json::to_string(&frame) else {
            continue;
        };
        if out_tx.send(OutboundFrame::Text(encoded)).is_err() {
            return false;
        }
        wire.answer_watches.forget(command_id);
    }
    true
}

fn encode_ws_reply(reply: &HostResponseEnvelope, op: &str) -> std::io::Result<String> {
    let encoded = serde_json::to_string(reply).map_err(std::io::Error::other)?;
    // An answer too large for one frame is refused in its place, as Node's socket server refuses it,
    // rather than closing the socket, which would only have the client ask again.
    if encoded.len() > sotto_core::HOST_MAX_FRAME_BYTES {
        let refused = HostResponseEnvelope::err(reply.id.clone(), HostErrorCode::TooLarge, too_large_words(op));
        return serde_json::to_string(&refused).map_err(std::io::Error::other);
    }
    Ok(encoded)
}

/// Resolves the current user's home directory matching Node's `os.homedir()` fallback order,
/// returning `None` when no absolute path is configured (never falling back to Sotto's own data directory).
fn resolve_user_home_from<F>(windows: bool, mut get_var: F) -> Option<PathBuf>
where
    F: FnMut(&str) -> Option<std::ffi::OsString>,
{
    let absolute_non_empty = |val: std::ffi::OsString| -> Option<PathBuf> {
        if val.is_empty() {
            return None;
        }
        let path = PathBuf::from(val);
        path.is_absolute().then_some(path)
    };
    if windows {
        if let Some(p) = get_var("USERPROFILE").and_then(absolute_non_empty) {
            return Some(p);
        }
        if let (Some(drive), Some(path)) = (get_var("HOMEDRIVE"), get_var("HOMEPATH")) {
            if !drive.is_empty() && !path.is_empty() {
                let mut combined = drive;
                combined.push(path);
                if let Some(p) = absolute_non_empty(combined) {
                    return Some(p);
                }
            }
        }
        get_var("HOME").and_then(absolute_non_empty)
    } else {
        get_var("HOME")
            .and_then(absolute_non_empty)
            .or_else(|| get_var("USERPROFILE").and_then(absolute_non_empty))
    }
}

fn resolve_user_home() -> Option<PathBuf> {
    resolve_user_home_from(cfg!(windows), |key| std::env::var_os(key))
}

#[allow(clippy::result_large_err)]
fn parse_and_auth_ws_request(
    state: &HostState,
    client_id: &str,
    upgrade_session: &str,
    raw: &str,
) -> Result<HostRequestEnvelope, HostResponseEnvelope> {
    let req: HostRequestEnvelope = match serde_json::from_str(raw) {
        Ok(r) => r,
        Err(_) => {
            return Err(HostResponseEnvelope::err(
                String::new(),
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
    };
    if req.v != HOST_PROTOCOL_VERSION {
        return Err(HostResponseEnvelope::err(
            req.id,
            HostErrorCode::InvalidRequest,
            HostErrorCode::InvalidRequest.default_message(),
        ));
    }
    if let Some(ref msg_session) = req.session {
        if !constant_time_eq(msg_session.as_bytes(), upgrade_session.as_bytes())
            && state
                .pairing
                .lock()
                .unwrap()
                .verify_session(msg_session)
                .as_deref()
                != Some(client_id)
        {
            return Err(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::Unauthenticated,
                HostErrorCode::Unauthenticated.default_message(),
            ));
        }
    }
    Ok(req)
}

struct CoordinatorBranchMoveFolders {
    coordinator: CoordinatorHandle,
}

impl sotto_core::branch_moves::BranchMoveFolders for CoordinatorBranchMoveFolders {
    fn project_folder<'a>(
        &'a self,
        project_id: &'a str,
    ) -> sotto_core::BoxFuture<'a, Option<PathBuf>> {
        let id = project_id.to_string();
        Box::pin(async move { self.coordinator.project_folder(id).await })
    }

    fn thread_folder<'a>(
        &'a self,
        thread_id: &'a str,
    ) -> sotto_core::BoxFuture<'a, Option<PathBuf>> {
        let id = thread_id.to_string();
        Box::pin(async move { self.coordinator.thread_folder(id).await })
    }
}

/// Dispatches one WebSocket request, returning `Some(reply)` when answered inline or `None` when
/// handed off to a background task (such as long-running `project-setup` clones/fetches,
/// `branch-move` bundle operations, or provider CLI sign-ins) that will write its own response
/// frame to `out_tx` without blocking the socket loop.
#[allow(clippy::too_many_arguments)]
async fn dispatch_ws_request(
    state: &Arc<HostState>,
    mode: &ListenerMode,
    client_id: &str,
    client_name: &str,
    upgrade_session: &str,
    wire: &mut ClientWireState,
    watcher_peer: &mut WatcherPeerState,
    out_tx: &mpsc::UnboundedSender<OutboundFrame>,
    raw: &str,
) -> Option<HostResponseEnvelope> {
    let req = match parse_and_auth_ws_request(state, client_id, upgrade_session, raw) {
        Ok(r) => r,
        Err(reply) => return Some(reply),
    };
    if req.op == "branch-move" {
        let parsed = req
            .fields
            .keys()
            .all(|k| k == "request")
            .then(|| sotto_core::branch_moves::HostBranchMoveRequest::parse(req.fields.get("request")))
            .flatten();
        let Some(parsed) = parsed else {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        };
        // Node checks hidden-thread authorization before feature checks (`socketServer.ts:1996`).
        if let Some(thread_id) = parsed.thread_id() {
            if hides_thread(state, wire, thread_id).await {
                return Some(HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Forbidden,
                    HostErrorCode::Forbidden.default_message(),
                ));
            }
        }
        // Match Node `socketServer.ts:2582`: refresh recorded desktops on every `branch-move`.
        {
            let mut desktops = state.desktops.lock().unwrap();
            desktops.refresh();
        }
        if !wire.hello_done
            || !offered_features(state, mode, client_id)
                .iter()
                .any(|f| f == "branch-moves")
        {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        let task_state = Arc::clone(state);
        let task_out_tx = out_tx.clone();
        let req_id = req.id;
        let conn_id = wire.conn_id;
        let conn_gone = Arc::clone(&wire.conn_gone);
        tokio::spawn(async move {
            let folders = CoordinatorBranchMoveFolders {
                coordinator: task_state.coordinator.clone(),
            };
            let reply = match task_state
                .branch_moves
                .handle(parsed, conn_id, &conn_gone, &folders)
                .await
            {
                Ok(result) => HostResponseEnvelope::ok(req_id, result),
                Err(_) => HostResponseEnvelope::err(
                    req_id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            };
            if let Ok(encoded) = encode_ws_reply(&reply, "branch-move") {
                let _ = task_out_tx.send(OutboundFrame::Text(encoded));
            }
        });
        return None;
    }
    if req.op == "thread-move" {
        let parsed = req
            .fields
            .keys()
            .all(|k| k == "request")
            .then(|| sotto_core::thread_moves::HostThreadMoveRequest::parse(req.fields.get("request")))
            .flatten();
        let Some(parsed) = parsed else {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        };
        // Node checks hidden-thread authorization before feature checks (`socketServer.ts:1996`).
        if let Some(thread_id) = parsed.thread_id() {
            if hides_thread(state, wire, thread_id).await {
                return Some(HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Forbidden,
                    HostErrorCode::Forbidden.default_message(),
                ));
            }
        }
        // Match Node `socketServer.ts:2590`: refresh recorded desktops on every `thread-move`.
        {
            let mut desktops = state.desktops.lock().unwrap();
            desktops.refresh();
        }
        let offered = offered_features(state, mode, client_id);
        let offers = |feat: &str| offered.iter().any(|f| f == feat);
        let feature_ok = wire.hello_done
            && offers("thread-move")
            && match parsed.action() {
                "start" => true,
                "keep" => offers("thread-move-keep"),
                _ => state.thread_moves.holds_sources() && offers("thread-move-source"),
            };
        if !feature_ok {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        let task_state = Arc::clone(state);
        let task_out_tx = out_tx.clone();
        let req_id = req.id;
        let cid = client_id.to_string();
        tokio::spawn(async move {
            let reply = match task_state.thread_moves.handle(parsed, &cid).await {
                Ok(result) => HostResponseEnvelope::ok(req_id, result),
                Err(_) => HostResponseEnvelope::err(
                    req_id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            };
            if let Ok(encoded) = encode_ws_reply(&reply, "thread-move") {
                let _ = task_out_tx.send(OutboundFrame::Text(encoded));
            }
        });
        return None;
    }
    if req.op == "plugin-account-copy" {
        let Some(parsed) = sotto_core::host_plugins::parse_plugin_account_copy(&req.fields) else {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        };
        {
            let mut desktops = state.desktops.lock().unwrap();
            desktops.refresh();
        }
        let offered = offered_features(state, mode, client_id);
        let plugin = parsed.account.plugin.as_str();
        let allowed = wire.hello_done
            && offered.iter().any(|f| f == "plugin-account-copies")
            && !sotto_core::is_bridge_plugin(plugin)
            && (!sotto_core::is_mail_plugin(plugin)
                || offered.iter().any(|f| f == "plugin-mail-copies"))
            && (plugin != "meshy" || offered.iter().any(|f| f == "plugin-meshy-copies"))
            && (plugin != "elevenlabs" || offered.iter().any(|f| f == "plugin-elevenlabs-copies"));
        if !allowed {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        let plugins = Arc::clone(&state.plugins);
        let pairing = Arc::clone(&state.pairing);
        let cid = client_id.to_string();
        let task_out_tx = out_tx.clone();
        let req_id = req.id;
        tokio::spawn(async move {
            let reply = match tokio::task::spawn_blocking(move || {
                plugins.keep_account_copy(parsed, &cid, |client| {
                    pairing
                        .lock()
                        .ok()
                        .is_some_and(|p| p.list().iter().any(|c| c.client_id == client))
                })
            })
            .await
            {
                Ok(receipt) => HostResponseEnvelope::ok(req_id, receipt),
                Err(_) => HostResponseEnvelope::err(
                    req_id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            };
            if let Ok(encoded) = encode_ws_reply(&reply, "plugin-account-copy") {
                let _ = task_out_tx.send(OutboundFrame::Text(encoded));
            }
        });
        return None;
    }
    if req.op == "plugin-account-copy-remove" {
        let Some(account_id) =
            sotto_core::host_plugins::parse_plugin_account_copy_remove(&req.fields)
        else {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        };
        {
            let mut desktops = state.desktops.lock().unwrap();
            desktops.refresh();
        }
        if !wire.hello_done
            || !offered_features(state, mode, client_id)
                .iter()
                .any(|f| f == "plugin-account-copies")
        {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        let plugins = Arc::clone(&state.plugins);
        let cid = client_id.to_string();
        let task_out_tx = out_tx.clone();
        let req_id = req.id;
        tokio::spawn(async move {
            let reply = match tokio::task::spawn_blocking(move || {
                plugins.remove_account_copy(&account_id, &cid)
            })
            .await
            {
                Ok(Ok(res)) => HostResponseEnvelope::ok(req_id, res),
                _ => HostResponseEnvelope::err(
                    req_id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            };
            if let Ok(encoded) = encode_ws_reply(&reply, "plugin-account-copy-remove") {
                let _ = task_out_tx.send(OutboundFrame::Text(encoded));
            }
        });
        return None;
    }
    if req.op == "plugin-account-copies" {
        if !req.fields.is_empty() {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        {
            let mut desktops = state.desktops.lock().unwrap();
            desktops.refresh();
        }
        if !wire.hello_done
            || !offered_features(state, mode, client_id)
                .iter()
                .any(|f| f == "plugin-account-copies")
        {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        let plugins = Arc::clone(&state.plugins);
        let cid = client_id.to_string();
        let task_out_tx = out_tx.clone();
        let req_id = req.id;
        tokio::spawn(async move {
            let reply =
                match tokio::task::spawn_blocking(move || plugins.list_account_copies(&cid)).await {
                    Ok(Ok(list)) => HostResponseEnvelope::ok(req_id, list),
                    _ => HostResponseEnvelope::err(
                        req_id,
                        HostErrorCode::Unavailable,
                        HostErrorCode::Unavailable.default_message(),
                    ),
                };
            if let Ok(encoded) = encode_ws_reply(&reply, "plugin-account-copies") {
                let _ = task_out_tx.send(OutboundFrame::Text(encoded));
            }
        });
        return None;
    }
    if req.op == "plugin-meshy-spending" || req.op == "plugin-elevenlabs-spending" {
        let Some(reports) = sotto_core::host_plugins::parse_spending_reports(&req.fields) else {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        };
        {
            let mut desktops = state.desktops.lock().unwrap();
            desktops.refresh();
        }
        let is_meshy = req.op == "plugin-meshy-spending";
        let feature = if is_meshy {
            "plugin-meshy-spending"
        } else {
            "plugin-elevenlabs-spending"
        };
        if !wire.hello_done
            || !offered_features(state, mode, client_id)
                .iter()
                .any(|f| f == feature)
        {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        if is_meshy {
            if wire.meshy_spending_asked {
                wire.meshy_spending = true;
            }
        } else if wire.elevenlabs_spending_asked {
            wire.elevenlabs_spending = true;
        }
        let plugins = Arc::clone(&state.plugins);
        let pairing = Arc::clone(&state.pairing);
        let cid = client_id.to_string();
        let task_out_tx = out_tx.clone();
        let req_id = req.id;
        let op_name = req.op;
        tokio::spawn(async move {
            let reply = match tokio::task::spawn_blocking(move || {
                let is_paired = |client: &str| {
                    pairing
                        .lock()
                        .ok()
                        .is_some_and(|p| p.list().iter().any(|c| c.client_id == client))
                };
                if is_meshy {
                    plugins.share_meshy_spending(&reports, &cid, is_paired)
                } else {
                    plugins.share_elevenlabs_spending(&reports, &cid, is_paired)
                }
            })
            .await
            {
                Ok(Ok(out)) => HostResponseEnvelope::ok(req_id, out),
                _ => HostResponseEnvelope::err(
                    req_id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            };
            if let Ok(encoded) = encode_ws_reply(&reply, &op_name) {
                let _ = task_out_tx.send(OutboundFrame::Text(encoded));
            }
        });
        return None;
    }
    if req.op == "plugin-meshy-models"
        || req.op == "plugin-meshy-model"
        || req.op == "plugin-meshy-model-remove"
    {
        if req.op == "plugin-meshy-models" {
            let Some(thread_id) =
                sotto_core::host_plugins::parse_model3d_list_request(&req.fields)
            else {
                return Some(HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                ));
            };
            {
                let mut desktops = state.desktops.lock().unwrap();
                desktops.refresh();
            }
            if wire.meshy_phone {
                let Some(tid) = thread_id else {
                    return Some(HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::InvalidRequest,
                        HostErrorCode::InvalidRequest.default_message(),
                    ));
                };
                if hides_thread(state, wire, &tid).await {
                    return Some(HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::Forbidden,
                        HostErrorCode::Forbidden.default_message(),
                    ));
                }
                let plugins = Arc::clone(&state.plugins);
                let task_out_tx = out_tx.clone();
                let req_id = req.id;
                tokio::spawn(async move {
                    let reply = match tokio::task::spawn_blocking(move || {
                        plugins.list_models(Some(&tid))
                    })
                    .await
                    {
                        Ok(Ok(out)) => HostResponseEnvelope::ok(req_id, out),
                        _ => HostResponseEnvelope::err(
                            req_id,
                            HostErrorCode::Unavailable,
                            HostErrorCode::Unavailable.default_message(),
                        ),
                    };
                    if let Ok(encoded) = encode_ws_reply(&reply, "plugin-meshy-models") {
                        let _ = task_out_tx.send(OutboundFrame::Text(encoded));
                    }
                });
                return None;
            }
            if !wire.hello_done
                || !offered_features(state, mode, client_id)
                    .iter()
                    .any(|f| f == "plugin-meshy-models")
            {
                return Some(HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                ));
            }
            if wire.meshy_models_asked && !wire.meshy_models {
                wire.meshy_models = true;
                for tid in wire.observed_held_thread_ids() {
                    if let Ok(detail) = state.coordinator.detail(tid.clone()).await {
                        let frame = wire.encode_whole_detail_push(&tid, detail.as_ref());
                        if let Ok(encoded) = serde_json::to_string(&frame) {
                            let _ = out_tx.send(OutboundFrame::Text(encoded));
                        }
                    }
                }
            }
            let plugins = Arc::clone(&state.plugins);
            let task_out_tx = out_tx.clone();
            let req_id = req.id;
            tokio::spawn(async move {
                let reply = match tokio::task::spawn_blocking(move || {
                    plugins.list_models(thread_id.as_deref())
                })
                .await
                {
                    Ok(Ok(out)) => HostResponseEnvelope::ok(req_id, out),
                    _ => HostResponseEnvelope::err(
                        req_id,
                        HostErrorCode::Unavailable,
                        HostErrorCode::Unavailable.default_message(),
                    ),
                };
                if let Ok(encoded) = encode_ws_reply(&reply, "plugin-meshy-models") {
                    let _ = task_out_tx.send(OutboundFrame::Text(encoded));
                }
            });
            return None;
        }

        let Some(model_id) = sotto_core::host_plugins::parse_id_request(&req.fields) else {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        };
        let is_remove = req.op == "plugin-meshy-model-remove";
        if !is_remove && wire.meshy_phone {
            let plugins = Arc::clone(&state.plugins);
            let task_out_tx = out_tx.clone();
            let req_id = req.id;
            tokio::spawn(async move {
                let reply =
                    match tokio::task::spawn_blocking(move || plugins.model_view(&model_id)).await {
                        Ok(Ok(out)) => HostResponseEnvelope::ok(req_id, out),
                        _ => HostResponseEnvelope::err(
                            req_id,
                            HostErrorCode::Unavailable,
                            HostErrorCode::Unavailable.default_message(),
                        ),
                    };
                if let Ok(encoded) = encode_ws_reply(&reply, "plugin-meshy-model") {
                    let _ = task_out_tx.send(OutboundFrame::Text(encoded));
                }
            });
            return None;
        }
        if !wire.hello_done
            || !offered_features(state, mode, client_id)
                .iter()
                .any(|f| f == "plugin-meshy-models")
        {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        if wire.meshy_models_asked && !wire.meshy_models {
            wire.meshy_models = true;
            for tid in wire.observed_held_thread_ids() {
                if let Ok(detail) = state.coordinator.detail(tid.clone()).await {
                    let frame = wire.encode_whole_detail_push(&tid, detail.as_ref());
                    if let Ok(encoded) = serde_json::to_string(&frame) {
                        let _ = out_tx.send(OutboundFrame::Text(encoded));
                    }
                }
            }
        }
        let plugins = Arc::clone(&state.plugins);
        let task_out_tx = out_tx.clone();
        let req_id = req.id;
        let op_name = req.op;
        tokio::spawn(async move {
            let reply = match tokio::task::spawn_blocking(move || {
                if is_remove {
                    plugins.remove_gone_model(&model_id)
                } else {
                    plugins.model_view(&model_id)
                }
            })
            .await
            {
                Ok(Ok(out)) => HostResponseEnvelope::ok(req_id, out),
                _ => HostResponseEnvelope::err(
                    req_id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            };
            if let Ok(encoded) = encode_ws_reply(&reply, &op_name) {
                let _ = task_out_tx.send(OutboundFrame::Text(encoded));
            }
        });
        return None;
    }
    if req.op == "plugin-meshy-model-bytes" {
        let Some(parsed) = sotto_core::host_plugins::parse_model3d_host_bytes_request(&req.fields)
        else {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        };
        let phone = wire.meshy_phone;
        let desktop_allowed = wire.hello_done
            && offered_features(state, mode, client_id)
                .iter()
                .any(|f| f == "plugin-meshy-models");
        let part_ok = if phone {
            parsed.part == "still" || parsed.part == "usdz"
        } else {
            desktop_allowed && parsed.part != "usdz"
        };
        if !part_ok {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        if wire.preview_busy.swap(true, Ordering::SeqCst) {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::Busy,
                HostErrorCode::Busy.default_message(),
            ));
        }
        let busy_flag = Arc::clone(&wire.preview_busy);
        let plugins = Arc::clone(&state.plugins);
        let cid = client_id.to_string();
        let task_out_tx = out_tx.clone();
        let req_id = req.id;
        tokio::spawn(async move {
            struct BusyReset(Arc<AtomicBool>);
            impl Drop for BusyReset {
                fn drop(&mut self) {
                    self.0.store(false, Ordering::SeqCst);
                }
            }
            let _reset = BusyReset(busy_flag);
            let reply = match tokio::task::spawn_blocking(move || {
                plugins.model_bytes(&parsed, &cid)
            })
            .await
            {
                Ok(Ok(out)) => HostResponseEnvelope::ok(req_id, out),
                _ => HostResponseEnvelope::err(
                    req_id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            };
            if let Ok(encoded) = encode_ws_reply(&reply, "plugin-meshy-model-bytes") {
                let _ = task_out_tx.send(OutboundFrame::Text(encoded));
            }
        });
        return None;
    }
    if req.op == "plugin-elevenlabs-sound" {
        let Some(sound_id) = sotto_core::host_plugins::parse_id_request(&req.fields) else {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        };
        if !wire.hello_done || !wire.elevenlabs_sounds_asked {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        let late = !wire.elevenlabs_sounds;
        if late {
            let mut desktops = state.desktops.lock().unwrap();
            desktops.refresh();
        }
        if !offered_features(state, mode, client_id)
            .iter()
            .any(|f| f == "plugin-elevenlabs-sounds")
        {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        if late {
            wire.elevenlabs_sounds = true;
            for tid in wire.observed_held_thread_ids() {
                if let Ok(detail) = state.coordinator.detail(tid.clone()).await {
                    let frame = wire.encode_whole_detail_push(&tid, detail.as_ref());
                    if let Ok(encoded) = serde_json::to_string(&frame) {
                        let _ = out_tx.send(OutboundFrame::Text(encoded));
                    }
                }
            }
        }
        let plugins = Arc::clone(&state.plugins);
        let coordinator = state.coordinator.clone();
        let task_out_tx = out_tx.clone();
        let req_id = req.id;
        tokio::spawn(async move {
            let rec_res =
                tokio::task::spawn_blocking(move || plugins.sound_record(&sound_id)).await;
            let reply = match rec_res {
                Ok(Ok(None)) => HostResponseEnvelope::ok(req_id, Value::Null),
                Ok(Ok(Some(sound))) => {
                    let folder = coordinator.thread_folder(sound.thread_id.clone()).await;
                    match tokio::task::spawn_blocking(move || {
                        sotto_core::host_plugins::HostPlugins::sound_view_for_record(
                            &sound,
                            folder.as_deref(),
                        )
                    })
                    .await
                    {
                        Ok(view) => HostResponseEnvelope::ok(req_id, view),
                        Err(_) => HostResponseEnvelope::err(
                            req_id,
                            HostErrorCode::Unavailable,
                            HostErrorCode::Unavailable.default_message(),
                        ),
                    }
                }
                _ => HostResponseEnvelope::err(
                    req_id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            };
            if let Ok(encoded) = encode_ws_reply(&reply, "plugin-elevenlabs-sound") {
                let _ = task_out_tx.send(OutboundFrame::Text(encoded));
            }
        });
        return None;
    }
    if req.op == "plugin-elevenlabs-sound-bytes" {
        let Some(parsed) = sotto_core::host_plugins::parse_sound_host_bytes_request(&req.fields)
        else {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        };
        if !wire.hello_done
            || !wire.elevenlabs_sounds
            || !offered_features(state, mode, client_id)
                .iter()
                .any(|f| f == "plugin-elevenlabs-sounds")
        {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        if wire.preview_busy.swap(true, Ordering::SeqCst) {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::Busy,
                HostErrorCode::Busy.default_message(),
            ));
        }
        let busy_flag = Arc::clone(&wire.preview_busy);
        let plugins = Arc::clone(&state.plugins);
        let coordinator = state.coordinator.clone();
        let cid = client_id.to_string();
        let task_out_tx = out_tx.clone();
        let req_id = req.id;
        tokio::spawn(async move {
            struct BusyReset(Arc<AtomicBool>);
            impl Drop for BusyReset {
                fn drop(&mut self) {
                    self.0.store(false, Ordering::SeqCst);
                }
            }
            let _reset = BusyReset(busy_flag);
            let cached_plugins = Arc::clone(&plugins);
            let cached_req = parsed.clone();
            let cached_cid = cid.clone();
            if let Ok(Some(hit)) = tokio::task::spawn_blocking(move || {
                cached_plugins.sound_bytes_cached(&cached_req, &cached_cid)
            })
            .await
            {
                let reply = HostResponseEnvelope::ok(req_id, hit);
                if let Ok(encoded) = encode_ws_reply(&reply, "plugin-elevenlabs-sound-bytes") {
                    let _ = task_out_tx.send(OutboundFrame::Text(encoded));
                }
                return;
            }
            let lookup_plugins = Arc::clone(&plugins);
            let sound_id = parsed.id.clone();
            let rec_res =
                tokio::task::spawn_blocking(move || lookup_plugins.sound_record(&sound_id)).await;
            let reply = match rec_res {
                Ok(Ok(sound)) => {
                    let folder = match sound.as_ref() {
                        Some(s) => coordinator.thread_folder(s.thread_id.clone()).await,
                        None => None,
                    };
                    match tokio::task::spawn_blocking(move || {
                        plugins.sound_bytes(&parsed, &cid, sound.as_ref(), folder.as_deref())
                    })
                    .await
                    {
                        Ok(out) => HostResponseEnvelope::ok(req_id, out),
                        Err(_) => HostResponseEnvelope::err(
                            req_id,
                            HostErrorCode::Unavailable,
                            HostErrorCode::Unavailable.default_message(),
                        ),
                    }
                }
                _ => HostResponseEnvelope::err(
                    req_id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            };
            if let Ok(encoded) = encode_ws_reply(&reply, "plugin-elevenlabs-sound-bytes") {
                let _ = task_out_tx.send(OutboundFrame::Text(encoded));
            }
        });
        return None;
    }
    if req.op == "plugin-github-sign-in" {
        if !req.fields.is_empty() {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        {
            let mut desktops = state.desktops.lock().unwrap();
            desktops.refresh();
        }
        if !wire.hello_done
            || !offered_features(state, mode, client_id)
                .iter()
                .any(|f| f == "plugin-github-sign-in")
        {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        let plugins = Arc::clone(&state.plugins);
        let task_out_tx = out_tx.clone();
        let req_id = req.id;
        tokio::spawn(async move {
            let status = plugins.github_sign_in().await;
            let reply = match serde_json::to_value(status) {
                Ok(val) => HostResponseEnvelope::ok(req_id, val),
                Err(_) => HostResponseEnvelope::err(
                    req_id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            };
            if let Ok(encoded) = encode_ws_reply(&reply, "plugin-github-sign-in") {
                let _ = task_out_tx.send(OutboundFrame::Text(encoded));
            }
        });
        return None;
    }
    if req.op == "project-setup" {
        let parsed = req
            .fields
            .keys()
            .all(|k| k == "request")
            .then(|| sotto_core::project_setup::ProjectSetupRequest::parse(req.fields.get("request")))
            .flatten();
        let Some(parsed) = parsed else {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        };
        if !offered_features(state, mode, client_id).iter().any(|f| f == "project-setup") {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        let task_state = Arc::clone(state);
        let task_out_tx = out_tx.clone();
        let req_id = req.id;
        tokio::spawn(async move {
            let reply = match task_state.coordinator.project_setup_context().await {
                Ok((projects_directory, project_paths, own_folder)) => {
                    let context = sotto_core::project_setup::ProjectSetupContext {
                        projects_directory,
                        project_paths,
                        home: resolve_user_home(),
                        own_folder: Some(own_folder),
                    };
                    let coord_for_check = task_state.coordinator.clone();
                    let coord_for_add = task_state.coordinator.clone();
                    let result = task_state
                        .project_copies
                        .set_up(
                            parsed,
                            context,
                            move || async move {
                                coord_for_check
                                    .project_setup_context()
                                    .await
                                    .map(|(_, paths, _)| paths)
                                    .map_err(|err| err.message)
                            },
                            move |title, path| async move {
                                coord_for_add.add_project_for_setup(title, path).await
                            },
                        )
                        .await;
                    HostResponseEnvelope::ok(req_id, result.to_json())
                }
                Err(err) => HostResponseEnvelope::err(req_id, err.code, err.message),
            };
            if let Ok(encoded) = encode_ws_reply(&reply, "project-setup") {
                let _ = task_out_tx.send(OutboundFrame::Text(encoded));
            }
        });
        return None;
    }
    if req.op == "hermes-sign-out" {
        if !req.fields.is_empty() {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        if wire.is_unknown_provider("hermes") {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::Forbidden,
                HostErrorCode::Forbidden.default_message(),
            ));
        }
        if !offered_features(state, mode, client_id)
            .iter()
            .any(|f| f == "provider-sign-in")
        {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        let task_state = Arc::clone(state);
        let task_out_tx = out_tx.clone();
        let req_id = req.id;
        tokio::spawn(async move {
            let reply = match task_state.sign_ins.sign_out_hermes().await {
                Ok(()) => HostResponseEnvelope::ok(req_id, Value::Null),
                Err(refusal) => {
                    HostResponseEnvelope::err(req_id, HostErrorCode::Unavailable, refusal.0)
                }
            };
            if let Ok(encoded) = encode_ws_reply(&reply, "hermes-sign-out") {
                let _ = task_out_tx.send(OutboundFrame::Text(encoded));
            }
        });
        return None;
    }
    if req.op == "sign-in-start" {
        if req.fields.keys().any(|k| k != "provider") {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        let Some(provider) = req
            .fields
            .get("provider")
            .and_then(Value::as_str)
            .filter(|p| sotto_core::workspace::ALL_PROVIDER_IDS.contains(p))
        else {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        };
        if wire.is_unknown_provider(provider) {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::Forbidden,
                HostErrorCode::Forbidden.default_message(),
            ));
        }
        if !offered_features(state, mode, client_id)
            .iter()
            .any(|f| f == "provider-sign-in")
        {
            return Some(HostResponseEnvelope::err(
                req.id,
                HostErrorCode::InvalidRequest,
                HostErrorCode::InvalidRequest.default_message(),
            ));
        }
        let task_state = Arc::clone(state);
        let task_out_tx = out_tx.clone();
        let req_id = req.id;
        let provider_owned = provider.to_string();
        let client_owned = client_id.to_string();
        tokio::spawn(async move {
            let reply = match task_state
                .sign_ins
                .start(&provider_owned, &client_owned)
                .await
            {
                Ok(view) => HostResponseEnvelope::ok(
                    req_id,
                    serde_json::to_value(view).unwrap_or(Value::Null),
                ),
                Err(refusal) => {
                    HostResponseEnvelope::err(req_id, HostErrorCode::Unavailable, refusal.0)
                }
            };
            if let Ok(encoded) = encode_ws_reply(&reply, "sign-in-start") {
                let _ = task_out_tx.send(OutboundFrame::Text(encoded));
            }
        });
        return None;
    }
    Some(
        handle_ws_request(
            state,
            mode,
            client_id,
            client_name,
            upgrade_session,
            wire,
            watcher_peer,
            out_tx,
            req,
        )
        .await,
    )
}

async fn hides_thread_cached(
    state: &HostState,
    wire: &ClientWireState,
    thread_id: &str,
    cache: &mut HashMap<String, bool>,
) -> bool {
    if let Some(&hidden) = cache.get(thread_id) {
        return hidden;
    }
    let hidden = hides_thread(state, wire, thread_id).await;
    cache.insert(thread_id.to_string(), hidden);
    hidden
}

#[allow(clippy::too_many_arguments)]
async fn handle_ws_request(
    state: &HostState,
    mode: &ListenerMode,
    client_id: &str,
    client_name: &str,
    upgrade_session: &str,
    wire: &mut ClientWireState,
    watcher_peer: &mut WatcherPeerState,
    out_tx: &mpsc::UnboundedSender<OutboundFrame>,
    req: HostRequestEnvelope,
) -> HostResponseEnvelope {

    let may_answer = state
        .memory
        .lock()
        .unwrap()
        .may_grant_remote(client_id)
        .unwrap_or(false);

    match req.op.as_str() {
        "hello" => {
            let is_desktop = {
                let mut desktops = state.desktops.lock().unwrap();
                desktops.refresh();
                desktops.has(client_id)
            };
            let on_desktop = desktop_on_listener(mode, is_desktop);
            let client_features = features_for_client(&state.features, is_desktop, on_desktop);
            let advertised: std::collections::HashSet<&str> =
                client_features.iter().map(String::as_str).collect();
            let raw_accepts: HashSet<&str> = req
                .fields
                .get("accepts")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let accepts: Vec<String> = raw_accepts
                .iter()
                .copied()
                .filter(|feat| advertised.contains(feat))
                .map(ToString::to_string)
                .collect();
            wire.is_phone_peer = !on_desktop;
            wire.meshy_spending_asked = raw_accepts.contains("plugin-meshy-spending");
            wire.meshy_spending =
                wire.meshy_spending_asked && advertised.contains("plugin-meshy-spending");
            wire.elevenlabs_spending_asked = raw_accepts.contains("plugin-elevenlabs-spending");
            wire.elevenlabs_spending = wire.elevenlabs_spending_asked
                && advertised.contains("plugin-elevenlabs-spending");
            wire.meshy_models_asked = raw_accepts.contains("plugin-meshy-models");
            wire.meshy_models =
                wire.meshy_models_asked && advertised.contains("plugin-meshy-models");
            wire.elevenlabs_sounds_asked = raw_accepts.contains("plugin-elevenlabs-sounds");
            wire.elevenlabs_sounds =
                wire.elevenlabs_sounds_asked && advertised.contains("plugin-elevenlabs-sounds");
            wire.meshy_phone = raw_accepts.contains("plugin-meshy-phone")
                && advertised.contains("plugin-meshy-phone")
                && wire.is_phone_peer;
            wire.apply_hello(accepts);
            watcher_peer.reset();
            // A desktop that takes this host's threads' messages for its Watcher, as Node registers one: kept from its
            // first such hello, even past a narrower one, and the newest asked first from each hello on.
            if wire.has("watcher-tell") {
                let desktop = Arc::clone(wire.tell_watcher.get_or_insert_with(|| tell_watcher_desktop(state, client_id, upgrade_session, out_tx)));
                desktop.set_ready(wire.has("watcher-ready"));
                state.tell_watcher_relay.desktop_connected(&desktop);
            }
            // Clear a previously selected thread and prune observed threads if a narrower re-hello now hides them
            // (`socketServer.ts:2129-2130`). Memoize `hides_thread` per page so each thread takes at most one lookup.
            let mut hidden_cache: HashMap<String, bool> = HashMap::new();
            if let Some(selected_tid) = wire.selected_thread_id.clone() {
                if hides_thread_cached(state, wire, &selected_tid, &mut hidden_cache).await {
                    wire.selected_thread_id = None;
                    wire.editing_thread_id = None;
                }
            }
            if !wire.observed.is_empty() {
                let before_len = wire.observed.len();
                let mut kept = Vec::with_capacity(before_len);
                for tid in wire.observed.iter().cloned().collect::<Vec<_>>() {
                    if !hides_thread_cached(state, wire, &tid, &mut hidden_cache).await {
                        kept.push(tid);
                    }
                }
                if kept.len() != before_len {
                    wire.set_observed(&kept);
                    let _ = state.coordinator.observe(wire.observer.clone(), kept, !wire.hidden).await;
                }
            }

            let after_seq = req
                .fields
                .get("afterSeq")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let raw_shell = match state.coordinator.shell(may_answer).await {
                Ok(s) => s,
                Err(err) => return HostResponseEnvelope::err(req.id, err.code, err.message),
            };
            let shell = wire.encode_reply_shell(raw_shell);
            let (raw_events, has_more, latest_seq) = state
                .coordinator
                .events(None, after_seq, 200)
                .await
                .unwrap_or_default();
            let allow_aliases = wire.has("message-aliases");
            let mut events = Vec::with_capacity(raw_events.len());
            for ev in raw_events {
                if !allow_aliases && ev.event.get("kind").and_then(Value::as_str) == Some("message-aliased") {
                    continue;
                }
                if !ev.thread_id.is_empty()
                    && hides_thread_cached(state, wire, &ev.thread_id, &mut hidden_cache).await
                {
                    continue;
                }
                events.push(ev);
            }
            let memory_version = state.memory.lock().unwrap().schema_version().unwrap_or(0);
            let subagents_ok = state
                .subagents
                .lock()
                .unwrap()
                .quick_check()
                .map(|s| s == "ok")
                .unwrap_or(false);
            let credentials_secure = state.credentials.lock().unwrap().is_secure();

            let phone_access_visible = match mode {
                ListenerMode::Admin => true,
                ListenerMode::Tailnet(_) => is_desktop,
            };
            let mut result = json!({
                "hostId": state.host_id,
                "clientId": client_id,
                "sottoVersion": state.sotto_version,
                "features": client_features,
                "capabilities": { "mayAnswer": may_answer },
                // The host program this host is (ADR-0214), for a desktop row's Node | Rust control.
                "hostProgram": "rust",
                "events": events,
                "hasMore": has_more,
                "latestSeq": latest_seq.max(after_seq),
                "shell": shell,
                "stores": {
                    "memorySchemaVersion": memory_version,
                    "subagentsOk": subagents_ok,
                    "credentialsSecure": credentials_secure,
                },
            });
            if let Some(obj) = result.as_object_mut() {
                if let Some(ref started_by) = state.started_by {
                    obj.insert("startedBy".into(), Value::String(started_by.clone()));
                }
                if let Some(tailnet_address) = state.phones.address() {
                    obj.insert("tailnetAddress".into(), Value::String(tailnet_address));
                }
                if phone_access_visible {
                    let summary = state.phones.summary();
                    obj.insert(
                        "phoneAccess".into(),
                        serde_json::to_value(summary)
                            .unwrap_or_else(|_| json!({ "status": "off", "phones": 0 })),
                    );
                }
            }
            HostResponseEnvelope::ok(req.id, result)
        }
        "ping" => HostResponseEnvelope::ok(req.id, json!({ "pong": true })),
        "shell" | "state" => match state.coordinator.shell(may_answer).await {
            Ok(raw_shell) => HostResponseEnvelope::ok(req.id, wire.encode_reply_shell(raw_shell)),
            Err(err) => HostResponseEnvelope::err(req.id, err.code, err.message),
        },
        "observe" => {
            let Some(arr) = req.fields.get("threadIds").and_then(Value::as_array) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            // `shown: false`: a desktop whose window is behind another app. Its threads stay observed, but none counts as
            // shown, which sees a failure (ADR-0092). Node's schema takes only `false`.
            let shown = match req.fields.get("shown") {
                None => true,
                Some(Value::Bool(false)) => false,
                Some(_) => {
                    return HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::InvalidRequest,
                        HostErrorCode::InvalidRequest.default_message(),
                    );
                }
            };
            let raw_ids: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect();
            let mut thread_ids = Vec::with_capacity(raw_ids.len());
            let mut hidden_cache: HashMap<String, bool> = HashMap::new();
            for tid in raw_ids {
                if !hides_thread_cached(state, wire, &tid, &mut hidden_cache).await {
                    thread_ids.push(tid);
                }
            }
            wire.hidden = !shown;
            let previously_observed = wire.observed.clone();
            wire.set_observed(&thread_ids);

            let details = match state.coordinator.observe(wire.observer.clone(), thread_ids.clone(), shown).await {
                Ok(list) => list,
                Err(err) => return HostResponseEnvelope::err(req.id, err.code, err.message),
            };
            // Protocol v1 promise: push every newly observed thread's detail BEFORE answering `observe`
            // (unless `detail-read-held` confirmed the client already holds this exact revision).
            for (tid, detail) in details {
                if !previously_observed.contains(&tid) {
                    if let Some(push_frame) = wire.encode_observe_detail_push(&tid, detail.as_ref()) {
                        if let Ok(encoded) = serde_json::to_string(&push_frame) {
                            let _ = out_tx.send(OutboundFrame::Text(encoded));
                        }
                    }
                }
            }
            HostResponseEnvelope::ok(req.id, Value::Null)
        }
        "detail" => {
            let Some(thread_id) = req.fields.get("threadId").and_then(Value::as_str) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            if hides_thread(state, wire, thread_id).await {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Forbidden,
                    HostErrorCode::Forbidden.default_message(),
                );
            }
            match state.coordinator.detail(thread_id.to_string()).await {
                Ok(Some(detail)) => {
                    let formatted = wire.record_detail_read(&detail);
                    HostResponseEnvelope::ok(
                        req.id,
                        serde_json::to_value(formatted).unwrap_or(Value::Null),
                    )
                }
                Ok(None) => HostResponseEnvelope::ok(req.id, Value::Null),
                Err(err) => HostResponseEnvelope::err(req.id, err.code, err.message),
            }
        }
        "events" => {
            let thread_id = req
                .fields
                .get("threadId")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            if let Some(ref tid) = thread_id {
                if hides_thread(state, wire, tid).await {
                    return HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::Forbidden,
                        HostErrorCode::Forbidden.default_message(),
                    );
                }
            }
            let after_seq = req
                .fields
                .get("afterSeq")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let limit = req
                .fields
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(200)
                .min(500) as usize;
            match state.coordinator.events(thread_id, after_seq, limit).await {
                Ok((raw_events, has_more, latest_seq)) => {
                    let allow_aliases = wire.has("message-aliases");
                    let mut events = Vec::with_capacity(raw_events.len());
                    let mut hidden_cache: HashMap<String, bool> = HashMap::new();
                    for ev in raw_events {
                        if !allow_aliases
                            && ev.event.get("kind").and_then(Value::as_str) == Some("message-aliased")
                        {
                            continue;
                        }
                        if !ev.thread_id.is_empty()
                            && hides_thread_cached(state, wire, &ev.thread_id, &mut hidden_cache).await
                        {
                            continue;
                        }
                        events.push(ev);
                    }
                    HostResponseEnvelope::ok(
                        req.id,
                        json!({
                            "events": events,
                            "hasMore": has_more,
                            "latestSeq": latest_seq,
                        }),
                    )
                }
                Err(err) => HostResponseEnvelope::err(req.id, err.code, err.message),
            }
        }
        "stage-attachment" => {
            let Some(img) = req.fields.get("image").and_then(Value::as_object) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let (Some(name), Some(mime), Some(data)) = (
                img.get("name").and_then(Value::as_str),
                img.get("mimeType").and_then(Value::as_str),
                img.get("data").and_then(Value::as_str),
            ) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let dimensions = img.get("dimensions").cloned();
            match state
                .coordinator
                .stage_image(name.into(), mime.into(), data.into(), dimensions)
                .await
            {
                Ok(handle) => HostResponseEnvelope::ok(
                    req.id,
                    serde_json::to_value(handle).unwrap_or(Value::Null),
                ),
                Err(err) => HostResponseEnvelope::err(req.id, err.code, err.message),
            }
        }
        "attachment-content" => {
            let Some(digest) = req.fields.get("digest").and_then(Value::as_str) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            match state
                .coordinator
                .attachment_content(digest.to_string())
                .await
            {
                Ok(Some((mime, bytes))) => HostResponseEnvelope::ok(
                    req.id,
                    json!({
                        "mimeType": mime,
                        "data": base64::engine::general_purpose::STANDARD.encode(bytes),
                    }),
                ),
                Ok(None) => HostResponseEnvelope::ok(req.id, Value::Null),
                Err(err) => HostResponseEnvelope::err(req.id, err.code, err.message),
            }
        }
        // One part of a file for a draft on this host (`file-staging`, ADR-0131), the last part's answer its handle, as
        // Node's host takes it: one upload per paired client across its sockets, a video's parts on disk with
        // `video-staging`. Node takes one part at a time per socket; this host answers a socket's requests in turn.
        "stage-file-part" => {
            let offered = offered_features(state, mode, client_id);
            let part = match checked_file_part(&req.fields, |feature| offered.iter().any(|name| name == feature)) {
                Ok(part) => part,
                Err((code, words)) => return HostResponseEnvelope::err(req.id, code, words),
            };
            let uploads = Arc::clone(&state.uploads).lock_owned().await;
            let client = client_id.to_string();
            let now = now_ms();
            let taken = tokio::task::spawn_blocking(move || {
                let mut uploads = uploads;
                uploads.receive_part(&client, &part, now)
            })
            .await
            .unwrap_or(Err(AttachmentError::Failed));
            let received = match taken {
                Ok(PartTaken::Whole(received)) => received,
                Ok(PartTaken::More { wait_ms }) => {
                    // The upload goes once its wait after this part is over, unless another part came, as Node's timer
                    // after each part lets it go; a video's part file goes with it.
                    let uploads = Arc::clone(&state.uploads);
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(wait_ms)).await;
                        uploads.lock().await.sweep(now_ms());
                    });
                    return HostResponseEnvelope::ok(req.id, Value::Null);
                }
                Err(AttachmentError::Refused(words)) => return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, words),
                Err(AttachmentError::Failed) => {
                    return HostResponseEnvelope::err(req.id, HostErrorCode::Unavailable, HostErrorCode::Unavailable.default_message())
                }
            };
            let upload_file = match &received {
                Received::Video { path, .. } => Some(path.clone()),
                Received::File { .. } => None,
            };
            let staged = state.coordinator.stage_received(received).await;
            // Moved into the store, or not kept: the upload's file goes either way.
            if let Some(path) = upload_file {
                let _ = fs::remove_file(path);
            }
            match staged {
                Ok(handle) => HostResponseEnvelope::ok(req.id, serde_json::to_value(handle).unwrap_or(Value::Null)),
                // A file refused for what it is says so; anything else is the host's failure to keep it.
                Err(AttachmentError::Refused(words)) => HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, words),
                Err(AttachmentError::Failed) => {
                    HostResponseEnvelope::err(req.id, HostErrorCode::Unavailable, HostErrorCode::Unavailable.default_message())
                }
            }
        }
        // How many parts of an upload the host holds for this client (`video-staging`), so it can carry on where it
        // stopped, or null when it holds none.
        "file-upload-progress" => {
            let offered = offered_features(state, mode, client_id);
            let upload_id = match checked_upload_progress(&req.fields, |feature| offered.iter().any(|name| name == feature)) {
                Ok(upload_id) => upload_id,
                Err(code) => return HostResponseEnvelope::err(req.id, code, code.default_message()),
            };
            let parts = state.uploads.lock().await.progress(client_id, &upload_id, now_ms());
            HostResponseEnvelope::ok(req.id, parts.map_or(Value::Null, |parts| json!({ "parts": parts })))
        }
        // One part of a file a sent message carries, for the iPhone's Quick Look (ADR-0131, October 25 amendment), as
        // Node's host answers it: only a file that user message carries and the store still keeps. Node reads one at a
        // time per socket, which this host does by answering a socket's requests in turn, and one per paired client
        // across its sockets.
        "attachment-file" => {
            let checked = offered_thread_read(state, mode, client_id, wire, &req.fields, sotto_core::attachment_files::attachment_file_request).await;
            let request = match checked {
                Ok(request) => request,
                Err(code) => return HostResponseEnvelope::err(req.id, code, code.default_message()),
            };
            let Some(_reading) = FileRead::start(state, client_id) else {
                return HostResponseEnvelope::err(req.id, HostErrorCode::Busy, HostErrorCode::Busy.default_message());
            };
            let part = request.part;
            let named = (request.thread_id, request.message_id, request.attachment_id);
            read_sent_attachment(state, req.id, named, Wanted::File, move |path, file| sotto_core::attachment_files::read_part(path, file, part)).await
        }
        // A picture a sent message carries, as Node's host answers `preview` (ADR-0031): only one that user message's
        // preview entry names and the store still keeps, as a data URL. An edge is refused, since this host offers no
        // picture edges. Node reads one at a time per socket, which this host does by answering a socket's requests in turn.
        "preview" => {
            let checked = offered_thread_read(state, mode, client_id, wire, &req.fields, sotto_core::attachment_previews::preview_request).await;
            let request = match checked {
                Ok(request) => request,
                Err(code) => return HostResponseEnvelope::err(req.id, code, code.default_message()),
            };
            let named = (request.thread_id, request.message_id, request.attachment_id);
            read_sent_attachment(state, req.id, named, Wanted::Picture, sotto_core::attachment_previews::read_preview).await
        }
        "command" => {
            let Some(cmd) = req.fields.get("command").and_then(Value::as_object) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            // A command sent again under the same request ID is answered from its first run, before any other check.
            let receipt = CommandReceipt::new(state, client_id, &req.id, cmd);
            if let Some(reply) = receipt.replay(wire, may_answer).await {
                return reply;
            }
            // Deleting a thread is read as Node's strict schema reads it (`commandFromProtocolV1`) before anything turns it
            // down or keeps its receipt, so one in the wrong shape is invalid_request whatever this client may do.
            let deleting = matches!(cmd.get("type").and_then(Value::as_str), Some("delete-thread" | "preview-delete-thread"));
            if deleting && !sotto_core::thread_clearing::delete_command_shape(cmd) {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            }
            // So is removing a thread's own worktree folder (ADR-0041), with its confirmations as Delete thread… limits them.
            let reclaiming = matches!(cmd.get("type").and_then(Value::as_str), Some("reclaim-thread-worktree" | "preview-reclaim-thread-worktree"));
            if reclaiming && !sotto_core::worktree_reclaim::reclaim_command_shape(cmd) {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            }
            // And so are Retry, Refresh and Restore branch of a thread's working copy.
            let working_copy = matches!(cmd.get("type").and_then(Value::as_str), Some("retry-thread-worktree" | "refresh-thread-worktree" | "restore-thread-branch"));
            if working_copy && !sotto_core::worktree_reclaim::working_copy_command_shape(cmd) {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            }
            // And so is choosing a thread's working copy before its first send.
            let choosing = cmd.get("type").and_then(Value::as_str) == Some("configure-thread-working-copy");
            if choosing && sotto_core::worktree_reclaim::WorkingCopySelection::from_command(cmd).is_none() {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            }
            // And so are Pull, Switch branch, Initialize Git, and Publish.
            let local_git = matches!(cmd.get("type").and_then(Value::as_str), Some("git-pull" | "git-switch-branch" | "git-init" | "git-publish"));
            if local_git && sotto_core::git_local::LocalGitCommand::from_command(cmd).is_none() {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            }
            // And so are the GitHub pull request commands (ADR-0027, #1691).
            let pr_cmd = matches!(
                cmd.get("type").and_then(Value::as_str),
                Some("git-pull-request-action" | "git-link-pull-request" | "git-unlink-pull-request" | "git-checkout-pull-request")
            );
            if pr_cmd && !valid_pull_request_command_shape(cmd) {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            }
            // And so are composer draft, skill, title, restart, babysit, session, and detached-run commands.
            let kind = cmd.get("type").and_then(Value::as_str).unwrap_or_default();
            let lifecycle_shape_ok = match kind {
                "compose" => sotto_core::remote_commands::valid_compose_shape(cmd),
                "send" => sotto_core::remote_commands::valid_send_shape(cmd),
                "cancel-draft" => sotto_core::remote_commands::valid_cancel_draft_shape(cmd),
                "refresh-thread-skills" => sotto_core::remote_commands::valid_refresh_skills_shape(cmd),
                "stop-detached-run" => sotto_core::remote_commands::valid_stop_detached_run_shape(cmd),
                "babysit-pull-request" | "stop-babysitting" => sotto_core::remote_commands::valid_babysit_shape(cmd),
                "start-thread-session" | "regenerate-thread-title" | "cancel-restart" => {
                    sotto_core::remote_commands::valid_thread_id_only_shape(cmd, kind)
                }
                "check-client-updates" | "dismiss-client-updates" => {
                    sotto_core::remote_commands::valid_no_arg_command_shape(cmd, kind)
                }
                "queue-client-updates" | "cancel-client-updates" => {
                    sotto_core::remote_commands::valid_client_updates_providers_shape(cmd, kind)
                }
                "create-owlet" => sotto_core::remote_commands::valid_create_owlet_shape(cmd),
                "set-owlet" => sotto_core::remote_commands::valid_set_owlet_shape(cmd),
                "bring-changes-back" => sotto_core::bring_back::BringBackCommand::from_command(cmd).is_some(),
                "continue-agent" => sotto_core::thread_starts::ContinueAgentCommand::parse(cmd).is_some(),
                "fork-thread" => sotto_core::thread_starts::ForkThreadCommand::parse(cmd).is_some(),
                _ => true,
            };
            if !lifecycle_shape_ok {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            }
            // A command for a thread of a provider this client does not know is not this client's to send, as Node's
            // socket server refuses it (`socketServer.ts:1670-1671`).
            let explicit_owner = cmd
                .get("threadId")
                .and_then(Value::as_str)
                .or_else(|| {
                    (kind == "send")
                        .then(|| cmd.get("draft").and_then(|d| d.get("threadId")).and_then(Value::as_str))
                        .flatten()
                })
                .or(wire.selected_thread_id.as_deref());
            if let Some(thread_id) = explicit_owner {
                if hides_thread(state, wire, thread_id).await {
                    return HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::Forbidden,
                        HostErrorCode::Forbidden.default_message(),
                    );
                }
            }
            let offered = offered_features(state, mode, client_id);
            if ((kind == "send" && cmd.contains_key("draft")) || (kind == "compose" && cmd.contains_key("threadId")))
                && !offered.iter().any(|f| f == "atomic-send")
            {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            }
            if ((kind == "compose" && cmd.contains_key("draftId"))
                || (kind == "send" && cmd.get("draft").and_then(|d| d.get("draftId")).is_some()))
                && !offered.iter().any(|f| f == "draft-revisions")
            {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            }
            // A save naming the revision it saw is a `draft-revisions` client's, as Node's socket server allows it.
            if kind == "save-thread-draft" && cmd.contains_key("expectedDraftId") && !wire.has("draft-revisions") {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            }
            // Per-socket thread/project selection (`socketServer.ts:1728-1733`).
            if kind == "select-thread" {
                let Some(tid) = protocol_id(cmd.get("threadId")) else {
                    return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
                };
                if cmd.len() != 2 {
                    return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
                }
                match state.coordinator.thread_project_id(tid.clone()).await {
                    Ok(Some(project_id)) => {
                        wire.selected_thread_id = Some(tid);
                        wire.selected_project_id = Some(project_id);
                    }
                    Ok(None) => {
                        return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
                    }
                    Err(err) => return HostResponseEnvelope::err(req.id, err.code, err.message),
                }
                return match state.coordinator.shell(may_answer).await {
                    Ok(raw_shell) => HostResponseEnvelope::ok(req.id, wire.encode_command_shell(raw_shell)),
                    Err(err) => HostResponseEnvelope::err(req.id, err.code, err.message),
                };
            }
            if kind == "select-project" {
                let Some(pid) = cmd
                    .get("projectId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 6_144)
                    .map(ToString::to_string)
                else {
                    return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
                };
                if cmd.len() != 2 {
                    return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
                }
                wire.selected_project_id = Some(pid);
                wire.selected_thread_id = None;
                return match state.coordinator.shell(may_answer).await {
                    Ok(raw_shell) => HostResponseEnvelope::ok(req.id, wire.encode_command_shell(raw_shell)),
                    Err(err) => HostResponseEnvelope::err(req.id, err.code, err.message),
                };
            }
            // A socket client's own `observe-threads` is what its connection observes, as an `observe` is, and goes with
            // the connection (`src/host/socketServer.ts`).
            if kind == "observe-threads" {
                let Some(raw_ids) = observed_thread_ids(cmd) else {
                    return HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::InvalidRequest,
                        HostErrorCode::InvalidRequest.default_message(),
                    );
                };
                let mut thread_ids = Vec::with_capacity(raw_ids.len());
                let mut hidden_cache: HashMap<String, bool> = HashMap::new();
                for tid in raw_ids {
                    if !hides_thread_cached(state, wire, &tid, &mut hidden_cache).await {
                        thread_ids.push(tid);
                    }
                }
                wire.set_observed(&thread_ids);
                if let Err(err) = state.coordinator.observe(wire.observer.clone(), thread_ids, !wire.hidden).await {
                    return HostResponseEnvelope::err(req.id, err.code, err.message);
                }
                return match state.coordinator.shell(may_answer).await {
                    Ok(raw_shell) => HostResponseEnvelope::ok(req.id, wire.encode_command_shell(raw_shell)),
                    Err(err) => HostResponseEnvelope::err(req.id, err.code, err.message),
                };
            }
            let client = ClientContext {
                client_id: client_id.to_string(),
                user: client_name.to_string(),
                may_answer,
            };
            // `compose` and atomic `send` must target this socket's selected thread (`remoteCommands.ts:196-199`).
            if kind == "compose" {
                if let Some(tid) = cmd.get("threadId").and_then(Value::as_str) {
                    if wire.selected_thread_id.as_deref() != Some(tid) {
                        return HostResponseEnvelope::err(req.id, HostErrorCode::Forbidden, HostErrorCode::Forbidden.default_message());
                    }
                }
            }
            if kind == "send" {
                if let Some(tid) = cmd.get("draft").and_then(|d| d.get("threadId")).and_then(Value::as_str) {
                    if wire.selected_thread_id.as_deref() != Some(tid) {
                        return HostResponseEnvelope::err(req.id, HostErrorCode::Forbidden, HostErrorCode::Forbidden.default_message());
                    }
                }
            }
            // Drafts answering a pending question require remote-answer policy (`remoteCommands.ts:152`, `socketServer.ts:1680-1693`).
            let mut answering_draft = false;
            if kind == "send" || (kind == "compose" && !cmd.contains_key("threadId")) {
                if let Some(ref tid) = wire.selected_thread_id {
                    let draft_req = match state.coordinator.draft_request_id(tid.clone()).await {
                        Ok(r) => r,
                        Err(err) => return HostResponseEnvelope::err(req.id, err.code, err.message),
                    };
                    if draft_req.is_some() {
                        if !may_answer {
                            return HostResponseEnvelope::err(req.id, HostErrorCode::Forbidden, HostErrorCode::Forbidden.default_message());
                        }
                        answering_draft = kind == "send";
                    }
                }
            }
            // Client update queue/cancel commands require the `client-updates` feature (`remoteCommands.ts:188`).
            if matches!(kind, "queue-client-updates" | "cancel-client-updates")
                && !offered.iter().any(|f| f == "client-updates")
            {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Forbidden,
                    HostErrorCode::Forbidden.default_message(),
                );
            }
            // Bringing changes back requires `bring-changes-back`; `away` is for a recorded desktop only (`remoteCommands.ts:190`).
            if kind == "bring-changes-back" {
                let is_recorded_desktop = {
                    let mut desktops = state.desktops.lock().unwrap();
                    desktops.refresh();
                    desktops.has(client_id)
                };
                if !offered.iter().any(|f| f == "bring-changes-back")
                    || (cmd.contains_key("away") && !is_recorded_desktop)
                {
                    return HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::Forbidden,
                        HostErrorCode::Forbidden.default_message(),
                    );
                }
            }
            // Continuing an agent or forking at a reply requires `thread-starts` (`remoteCommands.ts:189`, #1028);
            // strict shape validation already ran above before `hides_thread` and before keeping a receipt.
            if matches!(kind, "continue-agent" | "fork-thread")
                && !offered.iter().any(|f| f == "thread-starts")
            {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Forbidden,
                    HostErrorCode::Forbidden.default_message(),
                );
            }
            // Then Node's `remoteCommandRefusal`: deleting is only for a listener that offers `thread-delete` (ADR-0140),
            // and a delete takes the remote-answer policy. Both are turned down before the preview answers and before a
            // delete's receipt is kept.
            if deleting {
                if !offered.iter().any(|f| f == "thread-delete") {
                    return HostResponseEnvelope::err(req.id, HostErrorCode::Forbidden, HostErrorCode::Forbidden.default_message());
                }
                if let Err(refusal) = validate_remote_command(cmd, may_answer) {
                    let message = refusal.message.unwrap_or_else(|| refusal.code.default_message().to_string());
                    return HostResponseEnvelope::err(req.id, refusal.code, message);
                }
            }
            // A preview keeps no receipt: Node's socket server answers it before it keeps one, with its own outcome, once
            // `remoteCommandRefusal` has passed it.
            if kind == "preview-reclaim-thread-worktree" {
                if let Err(refusal) = validate_remote_command(cmd, may_answer) {
                    let message = refusal.message.unwrap_or_else(|| refusal.code.default_message().to_string());
                    return HostResponseEnvelope::err(req.id, refusal.code, message);
                }
            }
            if !keeps_receipt(kind) || kind == "preview-delete-thread" || kind == "preview-reclaim-thread-worktree" {
                return match state.coordinator.run_command(client, cmd.clone()).await {
                    Ok(raw_shell) => HostResponseEnvelope::ok(req.id, wire.encode_command_shell(raw_shell)),
                    Err(err) => HostResponseEnvelope::err(req.id, err.code, err.message),
                };
            }
            // What the coordinator turns down before acting (the allow-list, its fields and ADR-0004's answer policy) is
            // turned down here before a receipt is kept, as Node's socket server refuses a management command and
            // `remoteCommandRefusal`'s before it keeps one.
            if let Err(refusal) = validate_remote_command(cmd, may_answer) {
                let message = refusal.message.unwrap_or_else(|| refusal.code.default_message().to_string());
                return HostResponseEnvelope::err(req.id, refusal.code, message);
            }
            // An answer to a request its thread no longer waits on is stale and keeps no receipt, as Node refuses it.
            if kind == "answer" {
                if let (Some(thread_id), Some(request_id)) = (cmd.get("threadId").and_then(Value::as_str), cmd.get("requestId").and_then(Value::as_str)) {
                    match state.coordinator.request_waiting(thread_id.to_string(), request_id.to_string()).await {
                        Ok(true) => {}
                        Ok(false) => return HostResponseEnvelope::err(req.id, HostErrorCode::StaleRequest, HostErrorCode::StaleRequest.default_message()),
                        Err(err) => return HostResponseEnvelope::err(req.id, err.code, err.message),
                    }
                }
            }
            // A merge, close or auto-merge runs only on this client's own confirmation receipt for exactly this press,
            // spent inside `receipt.run` AFTER `make_room()` succeeds so a `busy` refusal never burns the receipt (#1691).
            // The coordinator is told the head commit the receipt was given on, never the receipt.
            let mut dispatched_cmd = cmd.clone();
            let mut confirm_redeem = None;
            if kind == "git-pull-request-action" {
                let Some(parsed) = GitPullRequestActionCommand::parse(cmd) else {
                    return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
                };
                dispatched_cmd.remove("confirmation");
                if let Some(confirmed_action) = ConfirmedPullRequestAction::from_action(parsed.action) {
                    confirm_redeem = Some(PullRequestConfirmRedeem {
                        thread_id: parsed.thread_id,
                        url: parsed.url,
                        action: confirmed_action,
                        method: parsed.method,
                        confirmation: parsed.confirmation,
                    });
                }
            }
            receipt.run(client, dispatched_cmd, confirm_redeem, answering_draft, wire).await
        }
        "receipt" => {
            // What became of one of this client's commands, as Node's socket server answers it. With an answer named,
            // the answer's own acceptance is read too, which outlives a restart; a client that takes `answer-receipts`
            // and is told it is not accepted yet is told once it is.
            let Some((command_id, answer)) = receipt_request(&req.fields) else {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            };
            let receipt = state.receipts.lock().unwrap().receipt(client_id, &command_id).map_or_else(unknown_receipt, |receipt| receipt.to_value());
            if let Some(target) = answer {
                match state.coordinator.accepted_answers(client_id.to_string(), vec![(command_id.clone(), target.clone())]).await {
                    Ok(accepted) if !accepted.is_empty() => {
                        wire.answer_watches.forget(&command_id);
                        return HostResponseEnvelope::ok(
                            req.id,
                            json!({ "status": "completed", "answerDelivered": true, "acceptedAnswer": target.accepted(&command_id) }),
                        );
                    }
                    Ok(_) => {}
                    Err(err) => return HostResponseEnvelope::err(req.id, err.code, err.message),
                }
                if wire.has("answer-receipts") {
                    wire.answer_watches.watch(&command_id, target);
                }
            }
            HostResponseEnvelope::ok(req.id, receipt)
        }
        "check-answer" => {
            // Whether a question this client holds an answer for still waits as it was asked, as Node's socket server
            // answers it: the request's shape, then the feature, then the client may answer, then the coordinator's own
            // check, then the session still holds and the client may still answer.
            let offered = offered_features(state, mode, client_id);
            let target = match checked_answer_check(&req.fields, |feature| offered.iter().any(|f| f == feature), may_answer) {
                Ok(target) => target,
                Err(code) => return HostResponseEnvelope::err(req.id, code, code.default_message()),
            };
            let client = ClientContext { client_id: client_id.to_string(), user: client_name.to_string(), may_answer };
            if let Err(err) = state.coordinator.check_request_answer(client, target).await {
                return HostResponseEnvelope::err(req.id, err.code, err.message);
            }
            // The provider's read may have outlasted this connection's session or the client's leave to answer.
            if state.pairing.lock().unwrap().verify_session(upgrade_session).as_deref() != Some(client_id) {
                return HostResponseEnvelope::err(req.id, HostErrorCode::Unauthenticated, HostErrorCode::Unauthenticated.default_message());
            }
            let may_answer = state.memory.lock().unwrap().may_grant_remote(client_id).unwrap_or(false);
            if !may_answer {
                return HostResponseEnvelope::err(req.id, HostErrorCode::Forbidden, HostErrorCode::Forbidden.default_message());
            }
            // Node answers with its plain `shell(peer)`, which moves neither the thread records nor the catalog a later
            // push or command answer is measured from.
            match state.coordinator.shell(may_answer).await {
                Ok(raw_shell) => HostResponseEnvelope::ok(req.id, wire.encode_plain_shell(raw_shell)),
                Err(err) => HostResponseEnvelope::err(req.id, err.code, err.message),
            }
        }
        "host-facts" => {
            let running = state
                .coordinator
                .running_threads_count()
                .await
                .unwrap_or(0);
            let facts = tokio::task::spawn_blocking(move || sotto_core::ops::host_facts(running))
                .await
                .unwrap_or_else(|_| json!({}));
            HostResponseEnvelope::ok(req.id, facts)
        }
        "host-folders" => {
            let req_obj = req.fields.get("request").and_then(Value::as_object);
            let requested: Option<Option<String>> = match req_obj.and_then(|r| r.get("path")) {
                Some(Value::Null) => Some(None),
                Some(Value::String(s)) => Some(Some(s.clone())),
                _ => None,
            };
            let fallback = state.data_directory.clone();
            match tokio::task::spawn_blocking(move || {
                let borrowed = requested.as_ref().map(|opt| opt.as_deref());
                sotto_core::ops::host_folders(borrowed, &fallback)
            })
            .await
            {
                Ok(val) => HostResponseEnvelope::ok(req.id, val),
                Err(_) => HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            }
        }
        "git-refs" => {
            let Some(r) = req.fields.get("request").and_then(Value::as_object) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let Some(tid) = r.get("threadId").and_then(Value::as_str) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let Ok(Some(ws)) = state.coordinator.thread_workspace(tid.to_string()).await else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Unavailable,
                    "This thread is unavailable.",
                );
            };
            let query = r.get("query").and_then(Value::as_str).map(ToString::to_string);
            let cursor = r.get("cursor").and_then(Value::as_u64).map(|v| v as usize);
            let limit = r.get("limit").and_then(Value::as_u64).map(|v| v as usize);
            let include_matching_remote = r
                .get("includeMatchingRemoteRefs")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let folder = ws.working_directory;
            match tokio::task::spawn_blocking(move || {
                sotto_core::ops::git_refs(
                    &folder,
                    query.as_deref(),
                    cursor,
                    limit,
                    include_matching_remote,
                )
            })
            .await
            {
                Ok(Ok(val)) => HostResponseEnvelope::ok(req.id, val),
                _ => HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            }
        }
        "git-changed-files" => {
            let Some(tid) = req
                .fields
                .get("request")
                .and_then(|r| r.get("threadId"))
                .and_then(Value::as_str)
            else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let Ok(Some(ws)) = state.coordinator.thread_workspace(tid.to_string()).await else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Unavailable,
                    "This thread is unavailable.",
                );
            };
            let folder = ws.working_directory;
            match tokio::task::spawn_blocking(move || sotto_core::ops::git_changed_files(&folder))
                .await
            {
                Ok(Ok(val)) => HostResponseEnvelope::ok(req.id, val),
                _ => HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            }
        }
        "git-pull-request" => {
            let parsed = req
                .fields
                .keys()
                .all(|k| k == "request")
                .then(|| GitPullRequestRequest::parse(req.fields.get("request")))
                .flatten();
            let Some(parsed) = parsed else {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            };
            if hides_thread(state, wire, &parsed.thread_id).await {
                return HostResponseEnvelope::err(req.id, HostErrorCode::Forbidden, HostErrorCode::Forbidden.default_message());
            }
            let thread_id = parsed.thread_id.clone();
            match state.coordinator.git_pull_request(parsed).await {
                Ok(mut val) => {
                    if let Some(obj) = val.as_object_mut() {
                        if !obj.contains_key("limited") {
                            let url = obj.get("url").and_then(Value::as_str).map(ToString::to_string);
                            let head_id = obj.get("headId").and_then(Value::as_str).map(ToString::to_string);
                            if let Some(url) = url {
                                if let Some(read_id) = state
                                    .pull_request_confirmations
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .read(client_id, &thread_id, &url, head_id.as_deref())
                                {
                                    obj.insert("readId".into(), Value::String(read_id));
                                }
                            }
                        }
                    }
                    HostResponseEnvelope::ok(req.id, val)
                }
                Err(err) => HostResponseEnvelope::err_with_reason(req.id, err.code, err.message, err.reason),
            }
        }
        "git-pull-request-list" => {
            let parsed = req
                .fields
                .keys()
                .all(|k| k == "request")
                .then(|| GitPullRequestListRequest::parse(req.fields.get("request")))
                .flatten();
            let Some(parsed) = parsed else {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            };
            if hides_thread(state, wire, &parsed.thread_id).await {
                return HostResponseEnvelope::err(req.id, HostErrorCode::Forbidden, HostErrorCode::Forbidden.default_message());
            }
            match state.coordinator.git_pull_request_list(parsed).await {
                Ok(val) => HostResponseEnvelope::ok(req.id, val),
                Err(err) => HostResponseEnvelope::err_with_reason(req.id, err.code, err.message, err.reason),
            }
        }
        "pull-request-confirmation" => {
            let parsed = req
                .fields
                .keys()
                .all(|k| k == "request")
                .then(|| PullRequestConfirmationRequest::parse(req.fields.get("request")))
                .flatten();
            let Some(parsed) = parsed else {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            };
            if hides_thread(state, wire, &parsed.thread_id).await {
                return HostResponseEnvelope::err(req.id, HostErrorCode::Forbidden, HostErrorCode::Forbidden.default_message());
            }
            if !offered_features(state, mode, client_id).iter().any(|f| f == "pull-request-confirmation") {
                return HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
            }
            match state
                .pull_request_confirmations
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .issue(client_id, &parsed)
            {
                Ok(receipt) => HostResponseEnvelope::ok(req.id, receipt.to_json()),
                Err(message) => HostResponseEnvelope::err(req.id, HostErrorCode::Forbidden, message),
            }
        }
        "thread-files" => {
            let Some(r) = req.fields.get("request").and_then(Value::as_object) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let Some(tid) = r.get("threadId").and_then(Value::as_str) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let rel = r.get("path").and_then(Value::as_str).unwrap_or("").to_string();
            let req_ws_id = r.get("workspaceId").and_then(Value::as_str);
            if !rel.is_empty() && req_ws_id.is_none() {
                return HostResponseEnvelope::ok(
                    req.id,
                    sotto_core::ops::tools_err("invalid-request", "Refresh the workspace first."),
                );
            }
            let Ok(Some(ws)) = state.coordinator.thread_workspace(tid.to_string()).await else {
                return HostResponseEnvelope::ok(
                    req.id,
                    sotto_core::ops::tools_err("thread-unavailable", "This thread is unavailable."),
                );
            };
            if let Some(expected_ws) = req_ws_id {
                if expected_ws != ws.workspace_id {
                    return HostResponseEnvelope::ok(
                        req.id,
                        sotto_core::ops::tools_err(
                            "workspace-changed",
                            "This thread's working folder changed. Refresh and try again.",
                        ),
                    );
                }
            }
            let res = tokio::task::spawn_blocking(move || sotto_core::ops::thread_files(&ws, &rel))
                .await
                .unwrap_or_else(|_| sotto_core::ops::tools_err("unavailable", "Could not read files."));
            HostResponseEnvelope::ok(req.id, res)
        }
        "thread-file-preview" => {
            let Some(r) = req.fields.get("request").and_then(Value::as_object) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let (Some(tid), Some(rel), Some(expected_ws)) = (
                r.get("threadId").and_then(Value::as_str),
                r.get("path").and_then(Value::as_str),
                r.get("workspaceId").and_then(Value::as_str),
            ) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let Ok(Some(ws)) = state.coordinator.thread_workspace(tid.to_string()).await else {
                return HostResponseEnvelope::ok(
                    req.id,
                    sotto_core::ops::tools_err("thread-unavailable", "This thread is unavailable."),
                );
            };
            if expected_ws != ws.workspace_id {
                return HostResponseEnvelope::ok(
                    req.id,
                    sotto_core::ops::tools_err(
                        "workspace-changed",
                        "This thread's working folder changed. Refresh and try again.",
                    ),
                );
            }
            let rel_owned = rel.to_string();
            let res = tokio::task::spawn_blocking(move || {
                sotto_core::ops::thread_file_preview(&ws, &rel_owned)
            })
            .await
            .unwrap_or_else(|_| sotto_core::ops::tools_err("unavailable", "Could not preview file."));
            HostResponseEnvelope::ok(req.id, res)
        }
        // A Markdown file a thread's message links to, for the side panel (ADR-0120, November 3 amendment), and where a
        // linked file is, its preview or one 4 MiB part of it for a download (November 12 amendment), as Node's host
        // answers them. As Node: the request's shape first, then a thread the client may not see, then whether it was
        // offered the read. Node reads one of these at a time per socket; this host answers a socket's requests in turn,
        // so it never has two.
        "thread-file-link" | "thread-linked-file" => {
            let op = req.op.as_str();
            let checked = offered_thread_read(state, mode, client_id, wire, &req.fields, |value| {
                sotto_core::linked_files::link_request(op, value)
            })
            .await;
            let request = match checked {
                Ok(request) => request,
                Err(code) => return HostResponseEnvelope::err(req.id, code, code.default_message()),
            };
            let Ok(workspace) = state.coordinator.thread_workspace(request.thread_id.clone()).await else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                );
            };
            let read =
                tokio::task::spawn_blocking(move || sotto_core::linked_files::read_link(workspace.as_ref(), &request)).await;
            match read {
                Ok(answer) => HostResponseEnvelope::ok(req.id, answer),
                // A read that failed outright is the host's failure to read, as Node's `toolRead` answers it.
                Err(_) => HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            }
        }
        // A picture, or one 8 MiB part of a video, that a thread's activity record names (ADR-0170), read from Node's
        // thread media store in this data folder as Node's host answers it. Node reads one of these at a time per
        // socket; this host answers a socket's requests in turn, so it never has two.
        "thread-media" | "thread-media-part" => {
            let op = req.op.as_str();
            let checked = offered_thread_read(state, mode, client_id, wire, &req.fields, |value| {
                sotto_core::thread_media::media_request(op, value)
            })
            .await;
            let request = match checked {
                Ok(request) => request,
                Err(code) => return HostResponseEnvelope::err(req.id, code, code.default_message()),
            };
            // The record as a pane is sent it, of a thread this host holds: only a handle it carries is read, and a thread
            // it does not hold, whatever rows its store keeps, names nothing.
            let record = match state.coordinator.thread_activity(request.thread_id.clone(), request.activity_id.clone()).await {
                Ok(record) => record,
                Err(err) => return HostResponseEnvelope::err(req.id, err.code, err.message),
            };
            let data = state.data_directory.clone();
            let read = tokio::task::spawn_blocking(move || {
                sotto_core::thread_media::read_media(&data, record.as_ref(), &request)
            })
            .await;
            match read {
                Ok(Ok(answer)) => HostResponseEnvelope::ok(req.id, answer),
                // A picture the store keeps but could not be read is the host's failure, as Node's read throws it.
                _ => HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            }
        }
        "thread-changes" => {
            let Some(r) = req.fields.get("request").and_then(Value::as_object) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let Some(tid) = r.get("threadId").and_then(Value::as_str) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let req_ws_id = r.get("workspaceId").and_then(Value::as_str);
            let Ok(Some(ws)) = state.coordinator.thread_workspace(tid.to_string()).await else {
                return HostResponseEnvelope::ok(
                    req.id,
                    sotto_core::ops::tools_err("thread-unavailable", "This thread is unavailable."),
                );
            };
            if let Some(expected_ws) = req_ws_id {
                if expected_ws != ws.workspace_id {
                    return HostResponseEnvelope::ok(
                        req.id,
                        sotto_core::ops::tools_err(
                            "workspace-changed",
                            "This thread's working folder changed. Refresh and try again.",
                        ),
                    );
                }
            }
            let res = tokio::task::spawn_blocking(move || sotto_core::ops::thread_changes(&ws))
                .await
                .unwrap_or_else(|_| sotto_core::ops::tools_err("unavailable", "Could not read changes."));
            HostResponseEnvelope::ok(req.id, res)
        }
        "thread-changes-review" => {
            let Some(r) = req.fields.get("request").and_then(Value::as_object) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let (Some(tid), Some(expected_ws)) = (
                r.get("threadId").and_then(Value::as_str),
                r.get("workspaceId").and_then(Value::as_str),
            ) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let scope = r
                .get("scope")
                .cloned()
                .unwrap_or_else(|| json!({ "kind": "working" }));
            let ignore_whitespace = r
                .get("ignoreWhitespace")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let Ok(Some(ws)) = state.coordinator.thread_workspace(tid.to_string()).await else {
                return HostResponseEnvelope::ok(
                    req.id,
                    sotto_core::ops::tools_err("thread-unavailable", "This thread is unavailable."),
                );
            };
            if expected_ws != ws.workspace_id {
                return HostResponseEnvelope::ok(
                    req.id,
                    sotto_core::ops::tools_err(
                        "workspace-changed",
                        "This thread's working folder changed. Refresh and try again.",
                    ),
                );
            }
            let res = tokio::task::spawn_blocking(move || {
                sotto_core::ops::thread_changes_review(&ws, &scope, ignore_whitespace)
            })
            .await
            .unwrap_or_else(|_| sotto_core::ops::tools_err("unavailable", "Could not read review."));
            HostResponseEnvelope::ok(req.id, res)
        }
        "activity-body" => {
            // One record whole, for the row a desktop opened (ADR-0025, October 18 amendment), as Node's host answers it.
            // As Node: the request's shape first, then a thread the client may not see, then whether it takes cut bodies.
            let Some((thread_id, activity_id)) = thread_read_ids(&req.fields, "activityId") else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            if hides_thread(state, wire, &thread_id).await {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Forbidden,
                    HostErrorCode::Forbidden.default_message(),
                );
            }
            if !wire.takes_cut_bodies() {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            // Of a thread this host holds, as Node's `threadActivity`: a thread it does not hold has no record.
            let record = match state.coordinator.thread_activity(thread_id, activity_id).await {
                Ok(record) => record.as_ref().map(sotto_core::activity_bodies::strip_agent_steps),
                Err(err) => return HostResponseEnvelope::err(req.id, err.code, err.message),
            };
            HostResponseEnvelope::ok(req.id, record.unwrap_or(Value::Null))
        }
        "thread-prompts" => {
            // The prompts above a pane's window for the message scrubber (ADR-0109), as Node's host answers them.
            // Offered to a desktop alone (`HOST_DESKTOP_FEATURES`), and its request is refused for any other client.
            let recorded = state.desktops.lock().unwrap().has(client_id);
            let ids = thread_read_ids(&req.fields, "beforeMessageId");
            // As Node: a thread the client may not see is refused before whether it is offered the read.
            if let Some((thread_id, _)) = &ids {
                if hides_thread(state, wire, thread_id).await {
                    return HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::Forbidden,
                        HostErrorCode::Forbidden.default_message(),
                    );
                }
            }
            let Some((thread_id, before)) = ids.filter(|_| desktop_on_listener(mode, recorded)) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let provider = match state.coordinator.thread_provider(thread_id.clone()).await {
                Ok(provider) => provider,
                Err(err) => return HostResponseEnvelope::err(req.id, err.code, err.message),
            };
            // A thread the host does not hold has no prompts it can say; one of a provider this client does not know is
            // not this client's to read.
            let Some(provider) = provider else {
                return HostResponseEnvelope::ok(req.id, Value::Null);
            };
            if wire.hides_provider(&provider) {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Forbidden,
                    HostErrorCode::Forbidden.default_message(),
                );
            }
            let dir = state.data_directory.clone();
            let prompts = tokio::task::spawn_blocking(move || sotto_core::ops::thread_prompts(&dir, &thread_id, &before))
                .await
                .ok()
                .flatten();
            HostResponseEnvelope::ok(req.id, prompts.unwrap_or(Value::Null))
        }
        "start-handover" => {
            // Strict schema (`hostRequestSchema` in `hostProtocol.ts:859`): only `threadId`, valid protocol ID.
            let thread_id = if req.fields.keys().any(|k| k != "threadId") {
                None
            } else {
                protocol_id(req.fields.get("threadId"))
            };
            let Some(thread_id) = thread_id else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let offered = offered_features(state, mode, client_id);
            if !offered.iter().any(|f| f == "thread-starts") {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            if hides_thread(state, wire, &thread_id).await {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Forbidden,
                    HostErrorCode::Forbidden.default_message(),
                );
            }
            match state.coordinator.start_handover(thread_id).await {
                Ok(text) => HostResponseEnvelope::ok(
                    req.id,
                    json!({ "handover": text.map(|t| json!({ "text": t })) }),
                ),
                Err(err) => HostResponseEnvelope::err(req.id, err.code, err.message),
            }
        }
        "thread-words" => {
            let Some(query) = req
                .fields
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|q| !q.is_empty())
                .map(ToString::to_string)
            else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let dir = state.data_directory.clone();
            let res = tokio::task::spawn_blocking(move || {
                sotto_core::ops::search_thread_words(&dir, &query)
            })
            .await
            .unwrap_or_else(|_| json!({ "found": [] }));
            HostResponseEnvelope::ok(req.id, res)
        }
        "subagent-page" => {
            let Some(r) = req.fields.get("request").and_then(Value::as_object) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let Some(tid) = r
                .get("threadId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
            else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let before = match r.get("before") {
                None | Some(Value::Null) => None,
                Some(v) => match v.as_i64() {
                    Some(n) if n > 0 => Some(n),
                    _ => {
                        return HostResponseEnvelope::err(
                            req.id,
                            HostErrorCode::InvalidRequest,
                            HostErrorCode::InvalidRequest.default_message(),
                        );
                    }
                },
            };
            let dir = state.data_directory.clone();
            let tid_fallback = tid.clone();
            let res = tokio::task::spawn_blocking(move || {
                sotto_core::ops::read_subagent_page(&dir, &tid, before)
            })
            .await
            .unwrap_or_else(|_| {
                json!({
                    "threadId": tid_fallback,
                    "revision": 0,
                    "rows": [],
                    "summary": { "total": 0, "working": 0, "completed": 0, "failed": 0, "interrupted": 0, "unknown": 0 }
                })
            });
            HostResponseEnvelope::ok(req.id, res)
        }
        "subagent-assignments" => {
            let Some(r) = req.fields.get("request").and_then(Value::as_object) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let (Some(tid), Some(aid)) = (
                r.get("threadId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string),
                r.get("agentId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string),
            ) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let before = match r.get("before") {
                None | Some(Value::Null) => None,
                Some(v) => match v.as_i64() {
                    Some(n) if n > 0 => Some(n),
                    _ => {
                        return HostResponseEnvelope::err(
                            req.id,
                            HostErrorCode::InvalidRequest,
                            HostErrorCode::InvalidRequest.default_message(),
                        );
                    }
                },
            };
            let dir = state.data_directory.clone();
            let tid_fallback = tid.clone();
            let aid_fallback = aid.clone();
            let res = tokio::task::spawn_blocking(move || {
                sotto_core::ops::read_subagent_assignments(&dir, &tid, &aid, before)
            })
            .await
            .unwrap_or_else(|_| {
                json!({
                    "threadId": tid_fallback,
                    "agentId": aid_fallback,
                    "assignments": [],
                })
            });
            HostResponseEnvelope::ok(req.id, res)
        }
        "usage-read" => {
            let q = req.fields.get("query").and_then(Value::as_object);
            let time_zone = q
                .and_then(|o| o.get("timeZone"))
                .and_then(Value::as_str)
                .map(ToString::to_string);
            if let Some(ref tz) = time_zone {
                if sotto_core::ops::parse_usage_time_zone(Some(tz.as_str())).is_err() {
                    return HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::InvalidRequest,
                        HostErrorCode::InvalidRequest.default_message(),
                    );
                }
            }
            let from = q
                .and_then(|o| o.get("from"))
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let to = q
                .and_then(|o| o.get("to"))
                .and_then(Value::as_str)
                .map(ToString::to_string);
            if let (Some(ref f), Some(ref t)) = (&from, &to) {
                if f > t {
                    return HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::InvalidRequest,
                        HostErrorCode::InvalidRequest.default_message(),
                    );
                }
            }
            let parse_str_list = |key: &str| -> Option<Vec<String>> {
                q.and_then(|o| o.get(key))
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(ToString::to_string)
                            .collect()
                    })
            };
            let accepts_history = wire.has("usage-history");
            let accepts_muse_opencode = wire.has("usage-muse-opencode");
            let accepts_antigravity = wire.has("usage-antigravity");
            let mut provider_ids = parse_str_list("providerIds");
            if !accepts_muse_opencode {
                let allowed = sotto_core::usage_ops::USAGE_PROVIDERS_BEFORE_MUSE;
                provider_ids = Some(match provider_ids {
                    Some(list) => list.into_iter().filter(|p| allowed.contains(&p.as_str())).collect(),
                    None => allowed.iter().map(|&s| s.to_string()).collect(),
                });
            } else if !accepts_antigravity {
                let allowed = sotto_core::usage_ops::USAGE_PROVIDERS_BEFORE_ANTIGRAVITY;
                provider_ids = Some(match provider_ids {
                    Some(list) => list.into_iter().filter(|p| allowed.contains(&p.as_str())).collect(),
                    None => allowed.iter().map(|&s| s.to_string()).collect(),
                });
            }
            let query = sotto_core::ops::UsageReadQuery {
                from,
                to,
                time_zone,
                provider_ids,
                model_ids: parse_str_list("modelIds"),
                include_daily: q.and_then(|o| o.get("includeDaily")).and_then(Value::as_bool),
                sources: if accepts_history {
                    parse_str_list("sources")
                } else {
                    None
                },
                since: if accepts_history {
                    q.and_then(|o| o.get("since"))
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                } else {
                    None
                },
            };
            let connected = state
                .coordinator
                .connected_providers()
                .await
                .unwrap_or_default();
            let dir = state.data_directory.clone();
            let raw = tokio::task::spawn_blocking(move || {
                sotto_core::ops::usage_read(&dir, &query, &connected)
            })
            .await
            .unwrap_or_else(|_| json!({ "status": "error", "quotas": [] }));
            let filtered = sotto_core::ops::filter_usage_read_for_peer(
                raw,
                accepts_history,
                accepts_muse_opencode,
                accepts_antigravity,
            );
            HostResponseEnvelope::ok(req.id, filtered)
        }
        "usage-refresh" => {
            if let Some(bg) = req.fields.get("background") {
                // Node `hostProtocol.ts:869`: `background: z.literal(true).optional()`.
                if bg != &Value::Bool(true) {
                    return HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::InvalidRequest,
                        HostErrorCode::InvalidRequest.default_message(),
                    );
                }
            }
            let accepts_history = wire.has("usage-history");
            let accepts_muse_opencode = wire.has("usage-muse-opencode");
            let accepts_antigravity = wire.has("usage-antigravity");
            let provider_ids: Option<Vec<String>> = req
                .fields
                .get("providerIds")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToString::to_string)
                        .collect()
                });
            let connected = state
                .coordinator
                .connected_providers()
                .await
                .unwrap_or_default();
            let raw = sotto_core::ops::usage_refresh(provider_ids.as_deref(), &connected);
            let filtered = sotto_core::ops::filter_usage_read_for_peer(
                raw,
                accepts_history,
                accepts_muse_opencode,
                accepts_antigravity,
            );
            HostResponseEnvelope::ok(req.id, filtered)
        }
        "watcher-control" => {
            let is_desktop = {
                let mut desktops = state.desktops.lock().unwrap();
                desktops.refresh();
                desktops.has(client_id)
            };
            if !is_desktop {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Forbidden,
                    HostErrorCode::Forbidden.default_message(),
                );
            }
            if !wire.hello_done {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            let Some(request_val) = req.fields.get("request").cloned() else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            // Reject swarm starts since this host does not advertise `worker-swarms`.
            if request_val.get("call").and_then(|c| c.get("name")).and_then(Value::as_str)
                == Some("start_thread")
            {
                let input = request_val.get("call").and_then(|c| c.get("input"));
                if input.and_then(|i| i.get("count")).is_some()
                    || input.and_then(|i| i.get("prompts")).is_some()
                {
                    return HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::InvalidRequest,
                        HostErrorCode::InvalidRequest.default_message(),
                    );
                }
            }
            let result = state
                .watcher
                .admit_remote(request_val, client_id, client_name, may_answer)
                .await;
            HostResponseEnvelope::ok(req.id, result)
        }
        "watcher-read" => {
            let is_desktop = {
                let mut desktops = state.desktops.lock().unwrap();
                desktops.refresh();
                desktops.has(client_id)
            };
            if !is_desktop {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Forbidden,
                    HostErrorCode::Forbidden.default_message(),
                );
            }
            if !wire.hello_done {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            let Some(request_val) = req.fields.get("request").cloned() else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let parsed_scope = parse_watcher_host_read(&request_val)
                .ok()
                .filter(|r| r.call.is_none());
            let result = state
                .watcher
                .read_remote(request_val, client_id, may_answer)
                .await;
            if let Some(scope_req) = parsed_scope {
                if result.get("status").and_then(Value::as_str) != Some("refused") {
                    if wire.has("watcher-reads") {
                        watcher_peer.scope = Some(scope_req.master);
                    }
                    if let Ok(proj) = serde_json::from_value::<WatcherHostProjection>(result.clone()) {
                        watcher_peer.record_written(&proj, wire.has("watcher-progress"));
                    }
                }
            }
            HostResponseEnvelope::ok(req.id, result)
        }
        "project-origins" => {
            if !req.fields.is_empty() {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            if !offered_features(state, mode, client_id).iter().any(|f| f == "project-origins") {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            let projects = match state.coordinator.projects_for_origins().await {
                Ok(list) => list
                    .into_iter()
                    .filter(|(_, _, provider)| provider.as_deref().is_none_or(|p| !wire.hides_provider(p)))
                    .map(|(id, path, _)| (id, path))
                    .collect::<Vec<_>>(),
                Err(err) => return HostResponseEnvelope::err(req.id, err.code, err.message),
            };
            match tokio::task::spawn_blocking(move || sotto_core::ops::project_origins(&projects))
                .await
            {
                Ok(val) => HostResponseEnvelope::ok(req.id, val),
                Err(_) => HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            }
        }
        "usage-clear" => {
            if !may_answer {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Forbidden,
                    HostErrorCode::Forbidden.default_message(),
                );
            }
            let Some(expected_rev) = req
                .fields
                .get("request")
                .and_then(|r| r.get("expectedRevision"))
                .and_then(Value::as_i64)
                .filter(|&v| v >= 0)
            else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let dir = state.data_directory.clone();
            match tokio::task::spawn_blocking(move || {
                sotto_core::ops::usage_clear(&dir, expected_rev)
            })
            .await
            {
                Ok(Ok(res)) => HostResponseEnvelope::ok(req.id, res),
                _ => HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Unavailable,
                    HostErrorCode::Unavailable.default_message(),
                ),
            }
        }
        "settled-threads" => {
            if req
                .fields
                .keys()
                .any(|k| !matches!(k.as_str(), "after" | "query" | "limit"))
            {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            let after = match req.fields.get("after") {
                None => None,
                Some(Value::String(s)) if s.encode_utf16().count() <= 200 => Some(s.as_str()),
                Some(_) => {
                    return HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::InvalidRequest,
                        HostErrorCode::InvalidRequest.default_message(),
                    );
                }
            };
            let query = match req.fields.get("query") {
                None => None,
                Some(Value::String(s)) if s.encode_utf16().count() <= 200 => Some(s.as_str()),
                Some(_) => {
                    return HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::InvalidRequest,
                        HostErrorCode::InvalidRequest.default_message(),
                    );
                }
            };
            let limit = match req.fields.get("limit") {
                None => None,
                Some(v) => match v.as_u64() {
                    Some(n) if (1..=crate::wire_codec::SETTLED_PAGE_MAX as u64).contains(&n) => {
                        Some(n as usize)
                    }
                    _ => {
                        return HostResponseEnvelope::err(
                            req.id,
                            HostErrorCode::InvalidRequest,
                            HostErrorCode::InvalidRequest.default_message(),
                        );
                    }
                },
            };
            if !wire.has("settled-threads-on-request") {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            let found: Option<HashSet<String>> = if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
                if wire.has("thread-words") {
                    let dir = state.data_directory.clone();
                    let q_owned = q.to_string();
                    tokio::task::spawn_blocking(move || {
                        sotto_core::ops::search_thread_words(&dir, &q_owned)
                    })
                    .await
                    .ok()
                    .map(|val| {
                        val.get("found")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|m| m.get("threadId").and_then(Value::as_str).map(ToString::to_string))
                                    .collect()
                            })
                            .unwrap_or_default()
                    })
                } else {
                    None
                }
            } else {
                None
            };
            match state.coordinator.shell(may_answer).await {
                Ok(raw_shell) => {
                    let page = wire.settled_threads_page(
                        raw_shell,
                        after,
                        query,
                        limit,
                        found.as_ref(),
                    );
                    HostResponseEnvelope::ok(req.id, page)
                }
                Err(err) => HostResponseEnvelope::err(req.id, err.code, err.message),
            }
        }
        "earlier-steps" => {
            if req.fields.keys().any(|k| k != "threadId") {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            let Some(thread_id) = protocol_id(req.fields.get("threadId")) else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            if !wire.has("step-window") {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            if hides_thread(state, wire, &thread_id).await {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::Forbidden,
                    HostErrorCode::Forbidden.default_message(),
                );
            }
            let mut detail = match state.coordinator.detail(thread_id.clone()).await {
                Ok(Some(d)) => d,
                Ok(None) => return HostResponseEnvelope::ok(req.id, Value::Null),
                Err(err) => return HostResponseEnvelope::err(req.id, err.code, err.message),
            };
            let wanted = wire.step_window_current_steps(&detail)
                + sotto_core::step_window::STEP_WINDOW_STEPS;
            let formatted = wire.format_detail(&detail);
            let mut start = sotto_core::step_window::step_window_start(&formatted, wanted);
            for _ in 0..sotto_core::step_window::EARLIER_STEP_WIDENINGS {
                if start.is_some() || detail.earlier_available != Some(true) {
                    break;
                }
                let formatted_now = wire.format_detail(&detail);
                let total_steps =
                    sotto_core::step_window::detail_in_step_window(&formatted_now, None)
                        .1
                        .steps;
                if total_steps >= wanted {
                    break;
                }
                let before = detail.messages.len();
                let ctx = ClientContext {
                    client_id: client_id.to_string(),
                    user: client_name.to_string(),
                    may_answer,
                };
                let cmd_map = json!({ "type": "load-earlier-messages", "threadId": thread_id })
                    .as_object()
                    .cloned()
                    .unwrap_or_default();
                if state.coordinator.run_command(ctx, cmd_map).await.is_err() {
                    return HostResponseEnvelope::err(
                        req.id,
                        HostErrorCode::Unavailable,
                        HostErrorCode::Unavailable.default_message(),
                    );
                }
                if let Ok(Some(next_detail)) = state.coordinator.detail(thread_id.clone()).await {
                    detail = next_detail;
                }
                if detail.messages.len() <= before {
                    break;
                }
                let formatted_next = wire.format_detail(&detail);
                start = sotto_core::step_window::step_window_start(&formatted_next, wanted);
            }
            let windowed = wire.record_earlier_steps_read(&detail, start.as_ref());
            HostResponseEnvelope::ok(
                req.id,
                serde_json::to_value(windowed).unwrap_or(Value::Null),
            )
        }
        // `hermes-sign-out` and `sign-in-start` are dispatched asynchronously in `dispatch_ws_request`
        // so slow CLI starts/logouts never block the socket loop.
        "sign-in-read" => {
            if req.fields.keys().any(|k| k != "signInId") {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            let Some(sign_in_id) = req
                .fields
                .get("signInId")
                .and_then(Value::as_str)
                .filter(|s| uuid::Uuid::parse_str(s).is_ok())
            else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            if !offered_features(state, mode, client_id)
                .iter()
                .any(|f| f == "provider-sign-in")
            {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            let view = state.sign_ins.read(sign_in_id, client_id);
            HostResponseEnvelope::ok(
                req.id,
                serde_json::to_value(view).unwrap_or(Value::Null),
            )
        }
        "sign-in-code" => {
            if req
                .fields
                .keys()
                .any(|k| k != "signInId" && k != "code")
            {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            let Some(sign_in_id) = req
                .fields
                .get("signInId")
                .and_then(Value::as_str)
                .filter(|s| uuid::Uuid::parse_str(s).is_ok())
            else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            let Some(code) = req
                .fields
                .get("code")
                .and_then(Value::as_str)
                .filter(|c| !c.is_empty() && c.len() <= sotto_core::provider_sign_in::PASTED_CODE_MAX)
            else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            if !offered_features(state, mode, client_id)
                .iter()
                .any(|f| f == "provider-sign-in")
            {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            match state.sign_ins.code(sign_in_id, client_id, code) {
                Ok(view) => HostResponseEnvelope::ok(
                    req.id,
                    serde_json::to_value(view).unwrap_or(Value::Null),
                ),
                Err(refusal) => {
                    HostResponseEnvelope::err(req.id, HostErrorCode::Unavailable, refusal.0)
                }
            }
        }
        "watcher-tell-answer" => {
            // The desktop's answer to a thread's message for Watcher. An answer nobody waits for is dropped.
            let answer = req
                .fields
                .keys()
                .all(|k| k == "askId" || k == "answer")
                .then(|| req.fields.get("askId").and_then(Value::as_str).filter(|id| sotto_core::protocol_fields::zod_uuid(id)))
                .flatten()
                .zip(req.fields.get("answer").filter(|answer| sotto_core::tell_watcher::TellWatcherAnswer::parse(answer).is_some()));
            match (answer, wire.tell_watcher.as_ref()) {
                (Some((ask_id, answer)), Some(_)) => {
                    HostResponseEnvelope::ok(req.id, json!({ "taken": state.tell_watcher_relay.answered(client_id, ask_id, answer) }))
                }
                _ => HostResponseEnvelope::err(req.id, HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message()),
            }
        }
        "sign-in-cancel" => {
            if req.fields.keys().any(|k| k != "signInId") {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            let Some(sign_in_id) = req
                .fields
                .get("signInId")
                .and_then(Value::as_str)
                .filter(|s| uuid::Uuid::parse_str(s).is_ok())
            else {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            };
            if !offered_features(state, mode, client_id)
                .iter()
                .any(|f| f == "provider-sign-in")
            {
                return HostResponseEnvelope::err(
                    req.id,
                    HostErrorCode::InvalidRequest,
                    HostErrorCode::InvalidRequest.default_message(),
                );
            }
            state.sign_ins.cancel(sign_in_id, client_id);
            HostResponseEnvelope::ok(req.id, Value::Null)
        }
        _ => HostResponseEnvelope::err(
            req.id,
            HostErrorCode::InvalidRequest,
            HostErrorCode::InvalidRequest.default_message(),
        ),
    }
}

fn is_allowed_origin(origin: Option<&str>) -> bool {
    let Some(raw) = origin else {
        return true;
    };
    let rest = raw
        .strip_prefix("http://")
        .or_else(|| raw.strip_prefix("https://"));
    let Some(host_port) = rest else {
        return false;
    };
    if host_port.contains('/') || host_port.contains('@') || host_port.contains('?') {
        return false;
    }
    let host = if let Some(after_bracket) = host_port.strip_prefix('[') {
        let Some((ipv6, tail)) = after_bracket.split_once(']') else {
            return false;
        };
        if !tail.is_empty() && !tail.strip_prefix(':').is_some_and(|p| p.parse::<u16>().is_ok()) {
            return false;
        }
        ipv6
    } else if let Some((h, p)) = host_port.split_once(':') {
        if p.parse::<u16>().is_err() {
            return false;
        }
        h
    } else {
        host_port
    };
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "::1"
}

fn extract_bearer(headers: &HashMap<String, String>) -> &str {
    headers
        .get("authorization")
        .and_then(|value| {
            value
                .strip_prefix("Bearer ")
                .or_else(|| value.strip_prefix("bearer "))
        })
        .map(str::trim)
        .unwrap_or("")
}

async fn send_http_json(stream: &mut TcpStream, status: u16, body: &Value) -> std::io::Result<()> {
    let payload = serde_json::to_vec(body).map_err(std::io::Error::other)?;
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        409 => "Conflict",
        413 => "Payload Too Large",
        429 => "Too Many Requests",
        _ => "Service Unavailable",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(&payload).await?;
    stream.flush().await
}

async fn send_http_error(
    stream: &mut TcpStream,
    code: HostErrorCode,
    message: Option<&str>,
) -> std::io::Result<()> {
    let body = json!({
        "v": HOST_PROTOCOL_VERSION,
        "error": {
            "code": code,
            "message": message.unwrap_or_else(|| code.default_message()),
        }
    });
    send_http_json(stream, code.http_status(), &body).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The parser of a link read's request.
    fn link(op: &'static str) -> impl FnOnce(Option<&Value>) -> Option<LinkRequest> {
        move |value: Option<&Value>| sotto_core::linked_files::link_request(op, value)
    }

    /// The parser of a media read's request.
    fn media(op: &'static str) -> impl FnOnce(Option<&Value>) -> Option<MediaRequest> {
        move |value: Option<&Value>| sotto_core::thread_media::media_request(op, value)
    }

    /// A link read is refused as Node's socket server refuses it, and in its order: a malformed request before the thread
    /// is looked at, a hidden provider's thread before whether the read is offered, and then a read not offered.
    #[tokio::test]
    async fn a_link_read_is_checked_in_nodes_order() {
        use sotto_core::linked_files::{LinkRead, LinkedWant};
        use std::cell::Cell;
        let fields = |value: Value| value.as_object().unwrap().clone();
        let good = json!({ "request": { "threadId": "t", "path": "notes.md", "want": "place" } });
        let asked = Cell::new(false);
        let hidden = |answer: bool| {
            let asked = &asked;
            move |_: String| {
                asked.set(true);
                async move { answer }
            }
        };

        let malformed = fields(json!({ "request": { "threadId": "t" } }));
        assert_eq!(checked_thread_read(&malformed, link("thread-linked-file"), hidden(true), |_| true).await, Err(HostErrorCode::InvalidRequest));
        let extra = fields(json!({ "request": { "threadId": "t", "path": "notes.md" }, "more": 1 }));
        assert_eq!(checked_thread_read(&extra, link("thread-file-link"), hidden(true), |_| true).await, Err(HostErrorCode::InvalidRequest));
        assert!(!asked.get(), "a malformed request is refused before its thread is looked at");

        assert_eq!(checked_thread_read(&fields(good.clone()), link("thread-linked-file"), hidden(true), |_| false).await, Err(HostErrorCode::Forbidden));
        assert!(asked.get());
        let mut named = None;
        let refused = checked_thread_read(&fields(good.clone()), link("thread-linked-file"), hidden(false), |feature: &str| {
            named = Some(feature.to_string());
            false
        })
        .await;
        assert_eq!(refused, Err(HostErrorCode::InvalidRequest));
        assert_eq!(named.as_deref(), Some("thread-linked-files"));

        let request = checked_thread_read(&fields(good), link("thread-linked-file"), hidden(false), |feature| feature == "thread-linked-files").await.unwrap();
        assert_eq!(request.read, LinkRead::LinkedFile(LinkedWant::Place));
        let markdown = fields(json!({ "request": { "threadId": "t", "path": "notes.md" } }));
        assert!(checked_thread_read(&markdown, link("thread-file-link"), hidden(false), |feature| feature == "thread-file-links").await.is_ok());
    }

    /// A media read is refused as Node's socket server refuses it, and in its order: a malformed request before the thread
    /// is looked at, a hidden provider's thread before whether the read is offered, then a read not offered, and then a
    /// picture at an edge, which no client of this host accepted.
    #[tokio::test]
    async fn a_media_read_is_checked_in_nodes_order() {
        use sotto_core::thread_media::MediaRead;
        use std::cell::Cell;
        let fields = |value: Value| value.as_object().unwrap().clone();
        let picture = json!({ "request": { "threadId": "t", "activityId": "a", "mediaId": "m0" } });
        let part = json!({ "request": { "threadId": "t", "activityId": "a", "mediaId": "m0", "part": 1 } });
        let asked = Cell::new(false);
        let hidden = |answer: bool| {
            let asked = &asked;
            move |_: String| {
                asked.set(true);
                async move { answer }
            }
        };

        for malformed in [
            json!({ "request": { "threadId": "t", "activityId": "a" } }),
            json!({ "request": { "threadId": "t", "activityId": "a", "mediaId": "m9" } }),
            json!({ "request": { "threadId": "t", "activityId": "a", "mediaId": "m0", "edge": 100 } }),
            json!({ "request": { "threadId": "t", "activityId": "a", "mediaId": "m0" }, "more": 1 }),
        ] {
            assert_eq!(checked_thread_read(&fields(malformed), media("thread-media"), hidden(true), |_| true).await, Err(HostErrorCode::InvalidRequest));
        }
        let past = json!({ "request": { "threadId": "t", "activityId": "a", "mediaId": "m0", "part": 25 } });
        assert_eq!(checked_thread_read(&fields(past), media("thread-media-part"), hidden(true), |_| true).await, Err(HostErrorCode::InvalidRequest));
        assert!(!asked.get(), "a malformed request is refused before its thread is looked at");

        assert_eq!(checked_thread_read(&fields(part.clone()), media("thread-media-part"), hidden(true), |_| false).await, Err(HostErrorCode::Forbidden));
        assert!(asked.get());
        let mut named = None;
        let refused = checked_thread_read(&fields(part.clone()), media("thread-media-part"), hidden(false), |feature: &str| {
            named = Some(feature.to_string());
            false
        })
        .await;
        assert_eq!(refused, Err(HostErrorCode::InvalidRequest));
        assert_eq!(named.as_deref(), Some("thread-media-video"));
        let edge = json!({ "request": { "threadId": "t", "activityId": "a", "mediaId": "m0", "edge": 640 } });
        assert_eq!(checked_thread_read(&fields(edge.clone()), media("thread-media"), hidden(true), |_| true).await, Err(HostErrorCode::Forbidden));
        assert_eq!(checked_thread_read(&fields(edge), media("thread-media"), hidden(false), |_| true).await, Err(HostErrorCode::InvalidRequest));

        let request = checked_thread_read(&fields(part), media("thread-media-part"), hidden(false), |feature| feature == "thread-media-video").await.unwrap();
        assert_eq!(request.read, MediaRead::VideoPart(1));
        let request = checked_thread_read(&fields(picture), media("thread-media"), hidden(false), |feature| feature == "thread-media").await.unwrap();
        assert_eq!(request.read, MediaRead::Picture);
    }

    /// Both media features are offered to every client, as Node offers them, a phone on a tailnet listener too, and
    /// picture edges to none.
    #[test]
    fn media_is_offered_to_every_client_without_picture_edges() {
        let all = advertised_features();
        // A desktop and a client on loopback, where every client counts as a desktop (`desktop_on_listener`), and a phone
        // on a tailnet listener, which does not.
        assert!(desktop_on_listener(&ListenerMode::Admin, false));
        for (desktop, on_listener) in [(true, true), (false, true), (false, false)] {
            let offered = features_for_client(&all, desktop, on_listener);
            assert!(offered.iter().any(|f| f == "thread-media") && offered.iter().any(|f| f == "thread-media-video"));
            assert!(!offered.iter().any(|f| f == "thread-media-edge"));
        }
    }

    /// A preview is refused as Node's socket server refuses it, and in its order: a malformed request before the thread is
    /// looked at, a hidden provider's thread before anything else, and then an edge, which no client of this host accepted.
    /// No feature is asked of a preview: every host answers one.
    #[tokio::test]
    async fn a_preview_is_checked_in_nodes_order() {
        use std::cell::Cell;
        let fields = |value: Value| value.as_object().unwrap().clone();
        let parse = sotto_core::attachment_previews::preview_request;
        let good = json!({ "request": { "threadId": "t", "messageId": "m", "attachmentId": "a" } });
        let edge = json!({ "request": { "threadId": "t", "messageId": "m", "attachmentId": "a", "edge": 640 } });
        let asked = Cell::new(false);
        let hidden = |answer: bool| {
            let asked = &asked;
            move |_: String| {
                asked.set(true);
                async move { answer }
            }
        };
        for malformed in [
            json!({ "request": { "threadId": "t", "messageId": "m" } }),
            json!({ "request": { "threadId": "t", "messageId": "m", "attachmentId": "a", "edge": 500 } }),
            json!({ "request": { "threadId": "t", "messageId": "m", "attachmentId": "a", "part": 0 } }),
            json!({ "request": { "threadId": "t", "messageId": "m", "attachmentId": "a" }, "more": 1 }),
        ] {
            assert_eq!(checked_thread_read(&fields(malformed), parse, hidden(true), |_| true).await, Err(HostErrorCode::InvalidRequest));
        }
        assert!(!asked.get(), "a malformed request is refused before its thread is looked at");
        assert_eq!(checked_thread_read(&fields(edge.clone()), parse, hidden(true), |_| true).await, Err(HostErrorCode::Forbidden));
        assert!(asked.get());
        assert_eq!(checked_thread_read(&fields(edge), parse, hidden(false), |_| true).await, Err(HostErrorCode::InvalidRequest));
        let mut named = None;
        let request = checked_thread_read(&fields(good), parse, hidden(false), |feature: &str| {
            named = Some(feature.to_string());
            false
        })
        .await
        .unwrap();
        assert_eq!(named, None, "a preview needs no feature");
        assert_eq!((request.message_id.as_str(), request.attachment_id.as_str(), request.edge), ("m", "a", false));
    }

    /// A sent file's part is refused as Node's socket server refuses it, and in its order: a malformed request before the
    /// thread is looked at, a hidden provider's thread before whether the read is offered, then a read not offered.
    #[tokio::test]
    async fn an_attachment_file_read_is_checked_in_nodes_order() {
        use std::cell::Cell;
        let fields = |value: Value| value.as_object().unwrap().clone();
        let parse = sotto_core::attachment_files::attachment_file_request;
        let good = json!({ "request": { "threadId": "t", "messageId": "m", "attachmentId": "a", "part": 0 } });
        let asked = Cell::new(false);
        let hidden = |answer: bool| {
            let asked = &asked;
            move |_: String| {
                asked.set(true);
                async move { answer }
            }
        };

        for malformed in [
            json!({ "request": { "threadId": "t", "messageId": "m", "attachmentId": "a" } }),
            json!({ "request": { "threadId": "t", "messageId": "m", "attachmentId": "a", "part": 4 } }),
            json!({ "request": { "threadId": "t", "messageId": "m", "attachmentId": "a", "part": 0, "digest": "d" } }),
            json!({ "request": { "threadId": "t", "messageId": "m", "attachmentId": "a", "part": 0 }, "more": 1 }),
        ] {
            assert_eq!(checked_thread_read(&fields(malformed), parse, hidden(true), |_| true).await, Err(HostErrorCode::InvalidRequest));
        }
        assert!(!asked.get(), "a malformed request is refused before its thread is looked at");

        assert_eq!(checked_thread_read(&fields(good.clone()), parse, hidden(true), |_| false).await, Err(HostErrorCode::Forbidden));
        assert!(asked.get());
        let mut named = None;
        let refused = checked_thread_read(&fields(good.clone()), parse, hidden(false), |feature: &str| {
            named = Some(feature.to_string());
            false
        })
        .await;
        assert_eq!(refused, Err(HostErrorCode::InvalidRequest));
        assert_eq!(named.as_deref(), Some("attachment-files"));
        let request = checked_thread_read(&fields(good), parse, hidden(false), |feature| feature == "attachment-files").await.unwrap();
        assert_eq!((request.message_id.as_str(), request.attachment_id.as_str(), request.part), ("m", "a", 0));
    }

    /// A file part is refused in Node's order: a malformed part, then a host that does not offer file staging, then a
    /// video larger than a file from a client it does not offer video staging, in Node's words.
    #[test]
    fn a_file_part_is_checked_in_nodes_order() {
        let fields = |value: Value| value.as_object().unwrap().clone();
        let part = |mime: &str, size: u64, count: u64| {
            json!({ "part": { "uploadId": "3f0c8a52-6c1e-4f5d-9b7a-2d4e6f8a0b1c", "index": 0, "count": count, "name": "clip",
                "mimeType": mime, "sizeBytes": size, "digest": "a".repeat(64), "data": "cHJvYmU=" } })
        };
        let invalid = (HostErrorCode::InvalidRequest, HostErrorCode::InvalidRequest.default_message());
        let large = part("video/mp4", 30 * 1024 * 1024, 4);
        let mut extra = large.clone();
        extra["more"] = json!(1);
        assert_eq!(checked_file_part(&fields(extra), |_| true), Err(invalid));
        assert_eq!(checked_file_part(&fields(part("text/plain", 30 * 1024 * 1024, 4)), |_| true), Err(invalid), "only a video may be larger than a file");
        assert_eq!(checked_file_part(&fields(large.clone()), |_| false), Err(invalid), "file staging is asked of first");
        let staging = |feature: &str| feature == "file-staging";
        assert_eq!(checked_file_part(&fields(large.clone()), staging), Err((HostErrorCode::InvalidRequest, HOST_CANNOT_STAGE_VIDEOS)));
        assert_eq!(checked_file_part(&fields(part("video/mp4", 5, 5)), staging), Err((HostErrorCode::InvalidRequest, HOST_CANNOT_STAGE_VIDEOS)));
        assert!(checked_file_part(&fields(part("video/mp4", 5, 1)), staging).is_ok(), "a video no larger than a file needs no video staging");
        assert!(checked_file_part(&fields(large), |feature| feature == "file-staging" || feature == "video-staging").unwrap().is_large_video());

        let upload = json!({ "uploadId": "3f0c8a52-6c1e-4f5d-9b7a-2d4e6f8a0b1c" });
        assert_eq!(checked_upload_progress(&fields(json!({ "uploadId": "x" })), |_| false), Err(HostErrorCode::InvalidRequest));
        assert_eq!(checked_upload_progress(&fields(upload.clone()), |feature| feature == "file-staging"), Err(HostErrorCode::InvalidRequest));
        assert!(checked_upload_progress(&fields(upload), |feature| feature == "video-staging").is_ok());
    }

    /// Video staging and sent files go with file staging to every client, as Node offers them, a phone on a tailnet
    /// listener too.
    #[test]
    fn file_staging_features_are_offered_to_every_client() {
        let all = advertised_features();
        for (desktop, on_listener) in [(true, true), (false, true), (false, false)] {
            let offered = features_for_client(&all, desktop, on_listener);
            for feature in ["file-staging", "video-staging", "attachment-files"] {
                assert!(offered.iter().any(|f| f == feature), "{feature} to desktop={desktop} on_listener={on_listener}");
            }
        }
    }

    /// A tailnet listener offers Node's desktop-only features to a recorded desktop alone, as Node's `featuresFor`; the
    /// loopback listener counts every client as a desktop.
    #[test]
    fn a_tailnet_phone_is_not_offered_the_desktop_features() {
        let all = advertised_features();
        assert!(all.iter().any(|f| f == "thread-prompts"));
        let phone = features_for_client(&all, false, desktop_on_listener(&ListenerMode::Admin, false));
        assert!(phone.iter().any(|f| f == "thread-prompts"), "on loopback every client is a desktop");
        let tailnet_phone = features_for_client(&all, false, false);
        for desktop_only in ["thread-prompts", "activity-bodies", "host-facts", "detail-read-held"] {
            assert!(!tailnet_phone.iter().any(|f| f == desktop_only), "{desktop_only} went to a tailnet phone");
        }
        assert!(tailnet_phone.iter().any(|f| f == "thread-snooze"), "a feature for every client still goes");
        let tailnet_desktop = features_for_client(&all, true, true);
        assert!(tailnet_desktop.iter().any(|f| f == "thread-prompts") && tailnet_desktop.iter().any(|f| f == "activity-bodies"));
    }

    fn answer_target() -> Value {
        json!({ "threadId": "t", "providerId": "codex", "requestId": "r", "questionsDigest": "a".repeat(64) })
    }

    const ASKING_THREAD: &str = "00000000-0000-4000-8000-00000000000a";

    /// A host on a mock Codex, one paired client that may answer and its session, and a thread whose provider asks one
    /// question, once the host has published it.
    struct AskingHost {
        server: RunningServer,
        mock: Arc<sotto_core::MockProviderAdapter>,
        client_id: String,
        session: String,
        question: Value,
        _dir: tempfile::TempDir,
    }

    /// One connection's own state, as its socket holds it.
    struct Connection {
        wire: ClientWireState,
        watcher_peer: WatcherPeerState,
        out_tx: mpsc::UnboundedSender<OutboundFrame>,
        out_rx: mpsc::UnboundedReceiver<OutboundFrame>,
    }

    impl AskingHost {
        async fn start() -> Self {
            Self::start_with_setup(|_| {}).await
        }

        async fn start_with_setup(setup: impl FnOnce(&Path)) -> Self {
            let dir = tempfile::tempdir().unwrap();
            setup(dir.path());
            let mock = Arc::new(sotto_core::MockProviderAdapter::new("codex"));
            let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
            providers.insert("codex".into(), mock.clone());
            let server = RunningServer::start(ServerConfig {
                data_directory: dir.path().to_path_buf(),
                host_id: "00000000-0000-4000-8000-000000000001".into(),
                port: 0,
                sotto_version: "0.1.0".into(),
                started_by: None,
                credentials: HostCredentials::open(dir.path(), None).unwrap(),
                providers,
                tailscale: None,
                phone_retry_interval: None,
            })
            .await
            .unwrap();
            let state = &server.state;
            let code = state.pairing.lock().unwrap().issue_pairing_code().code;
            let client_id = state.pairing.lock().unwrap().redeem_pairing_code(&code, "Test Desktop").unwrap().client_id;
            let session = state.pairing.lock().unwrap().issue_session(&client_id).unwrap().session;
            state.memory.lock().unwrap().set_remote_answers(&client_id, true, "test").unwrap();
            let client = ClientContext { client_id: client_id.clone(), user: "Test Desktop".into(), may_answer: true };
            let run = |command: Value| state.coordinator.run_command(client.clone(), command.as_object().unwrap().clone());
            let shell = run(json!({ "type": "create-project", "provider": "codex", "title": "P", "path": dir.path().to_string_lossy(), "useExisting": true })).await.unwrap();
            let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
            run(json!({ "type": "create-thread", "threadId": ASKING_THREAD, "projectId": project_id, "title": "T", "titleSource": "user",
                "modelId": "native:codex:model:fixture-model", "workingCopy": "shared", "managed": false })).await.unwrap();
            run(json!({ "type": "manual-send", "threadId": ASKING_THREAD, "text": "Go" })).await.unwrap();
            let question = json!({ "id": "req-1", "kind": "question", "text": "Which colour?", "options": [{ "id": "blue", "label": "Blue" }] });
            let mut published = state.coordinator.subscribe();
            mock.emit_request(ASKING_THREAD, question.clone());
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    if let Ok(CoordinatorBroadcast::Shell(shell)) = published.recv().await {
                        if shell["host"]["threads"][0]["requests"].as_array().is_some_and(|requests| requests.contains(&question)) {
                            return;
                        }
                    }
                }
            })
            .await
            .expect("the question was never published");
            Self { server, mock, client_id, session, question, _dir: dir }
        }

        /// A connection whose hello accepted `accepts`.
        async fn connect(&self, accepts: &[&str]) -> Connection {
            let (out_tx, out_rx) = mpsc::unbounded_channel();
            let mut connection = Connection { wire: ClientWireState::default(), watcher_peer: WatcherPeerState::default(), out_tx, out_rx };
            let hello = self.ask(&mut connection, json!({ "v": 1, "id": "hello", "op": "hello", "accepts": accepts })).await;
            assert_eq!(hello["ok"], true, "{hello}");
            connection
        }

        /// One request on `connection`, answered as its socket answers it.
        async fn ask(&self, connection: &mut Connection, request: Value) -> Value {
            let Connection { wire, watcher_peer, out_tx, out_rx } = connection;
            match dispatch_ws_request(
                &self.server.state,
                &ListenerMode::Admin,
                &self.client_id,
                "Test Desktop",
                &self.session,
                wire,
                watcher_peer,
                out_tx,
                &request.to_string(),
            )
            .await
            {
                Some(reply) => serde_json::to_value(reply).unwrap(),
                None => {
                    let Some(OutboundFrame::Text(raw)) = out_rx.recv().await else {
                        panic!("deferred request sent no reply frame");
                    };
                    serde_json::from_str(&raw).unwrap()
                }
            }
        }

        fn target(&self) -> Value {
            let questions_digest = sotto_core::answered_requests::request_questions_digest(&self.question).unwrap();
            json!({ "threadId": ASKING_THREAD, "providerId": "codex", "requestId": "req-1", "questionsDigest": questions_digest })
        }
    }

    /// One MCP request to a thread's tool server, as its client sends it, and the JSON it answers.
    async fn thread_tool_request(server: &sotto_core::thread_tools::ThreadMcpServer, frame: Value) -> Value {
        let address = server.url.strip_prefix("http://").and_then(|rest| rest.strip_suffix("/mcp")).unwrap().to_string();
        let body = frame.to_string();
        let headers: String = server.headers.iter().map(|header| format!("{}: {}\r\n", header.name, header.value)).collect();
        let request = format!(
            "POST /mcp HTTP/1.1\r\nHost: {address}\r\n{headers}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let mut stream = TcpStream::connect(&address).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).await.unwrap();
        let raw = String::from_utf8(raw).unwrap();
        let (head, body) = raw.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        serde_json::from_str(body).unwrap()
    }

    /// The next `watcher-tell-ask` pushed on this connection: its ask ID and the ask. The deadline is a failure bound, not
    /// a latency check. A READY TO MERGE first asks GitHub to link its pull request, for up to `READY_LINK_WAIT` (10 s),
    /// through the machine's own `gh`; the bound sits well past that, so a slow or signed-out `gh` cannot fail the test.
    async fn next_tell_ask(connection: &mut Connection, what: &str) -> (String, Value) {
        tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                let Some(OutboundFrame::Text(raw)) = connection.out_rx.recv().await else { continue };
                let frame: Value = serde_json::from_str(&raw).unwrap();
                if frame["event"] == "watcher-tell-ask" {
                    assert_eq!(frame["v"], 1);
                    return (frame["askId"].as_str().unwrap().to_string(), frame["ask"].clone());
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no watcher-tell-ask was pushed for the {what}"))
    }

    /// The ask `call` makes, pushed to `connection`. A call that answers before any ask arrives never went through the
    /// relay, so it fails at once with its answer rather than waiting out the deadline.
    async fn ask_made_by(connection: &mut Connection, call: &mut tokio::task::JoinHandle<Value>, what: &str) -> (String, Value) {
        tokio::select! {
            biased;
            asked = next_tell_ask(connection, what) => asked,
            answered = call => panic!("the {what} answered before any ask reached the desktop: {answered:?}"),
        }
    }

    /// A thread's `tell_watcher` call goes from its own tool server, through the relay, to the recorded desktop that
    /// accepted `watcher-tell`, and the desktop's `watcher-tell-answer` comes back to the thread as its tool's answer, as
    /// Node's host carries it (`tellWatcherRelay.ts`). A READY TO MERGE goes the same way; a connection that never said
    /// it takes asks cannot answer one.
    #[tokio::test]
    async fn a_threads_message_for_watcher_reaches_the_desktop_and_its_answer_comes_back() {
        let host = AskingHost::start().await;
        std::fs::write(host.server.state.data_directory.join("desktop-clients.json"), serde_json::to_string(&vec![host.client_id.clone()]).unwrap()).unwrap();
        let mut stranger = host.connect(&[]).await;
        let mut desktop = host.connect(&["watcher-tell", "watcher-ready"]).await;

        let tools = host.mock.thread_tools().expect("the host hands its providers its thread tools");
        let scoped = tools.scoped_servers(ASKING_THREAD).await.unwrap();
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[0].server.name, "sotto_watcher");
        assert_eq!(scoped[0].tool_names, ["tell_watcher", "ready_to_merge"]);
        assert!(tools.scoped_servers("no-such-thread").await.unwrap().is_empty(), "a thread the host does not hold gets none");
        let server = scoped[0].server.clone();

        let call = |arguments: Value| {
            let server = server.clone();
            tokio::spawn(async move {
                thread_tool_request(&server, json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": arguments["name"], "arguments": arguments["arguments"] } })).await
            })
        };
        let mut told = call(json!({ "name": "tell_watcher", "arguments": { "message": "Start slice 7" } }));
        let (ask_id, ask) = ask_made_by(&mut desktop, &mut told, "tell").await;
        assert_eq!(ask["threadId"], ASKING_THREAD);
        assert_eq!(ask["words"], "Start slice 7");
        assert_eq!(ask["userMessage"]["words"], "Go", "the user's own newest message rides along: {ask}");
        assert_eq!(ask["userMessage"]["named"], false);

        let answer = json!({ "status": "told", "requestOpened": false });
        let refused = host.ask(&mut stranger, json!({ "v": 1, "id": "a-0", "op": "watcher-tell-answer", "askId": ask_id, "answer": answer })).await;
        assert_eq!(refused["error"]["code"], "invalid_request", "{refused}");
        let malformed = host.ask(&mut desktop, json!({ "v": 1, "id": "a-1", "op": "watcher-tell-answer", "askId": ask_id, "answer": { "status": "told" } })).await;
        assert_eq!(malformed["error"]["code"], "invalid_request", "{malformed}");
        let taken = host.ask(&mut desktop, json!({ "v": 1, "id": "a-2", "op": "watcher-tell-answer", "askId": ask_id, "answer": answer })).await;
        assert_eq!(taken["result"], json!({ "taken": true }), "{taken}");
        let again = host.ask(&mut desktop, json!({ "v": 1, "id": "a-3", "op": "watcher-tell-answer", "askId": ask_id, "answer": answer })).await;
        assert_eq!(again["result"], json!({ "taken": false }), "an answer is taken once: {again}");

        let reply = told.await.unwrap();
        assert!(reply["result"].get("isError").is_none(), "an answer that went says no error, as Node leaves it out: {reply}");
        assert!(reply["result"]["content"][0]["text"].as_str().unwrap().starts_with("Delivered to Watcher"), "{reply}");

        let head = "0123456789abcdef0123456789abcdef01234567";
        let mut ready = call(json!({ "name": "ready_to_merge", "arguments": { "pullRequest": "https://github.com/o/r/pull/12", "head": head } }));
        let (ask_id, ask) = ask_made_by(&mut desktop, &mut ready, "READY TO MERGE").await;
        assert_eq!(ask, json!({ "threadId": ASKING_THREAD, "ready": { "pullRequest": "https://github.com/o/r/pull/12", "head": head } }));
        let refusal = json!({ "status": "refused", "reason": "no-watcher" });
        let taken = host.ask(&mut desktop, json!({ "v": 1, "id": "a-4", "op": "watcher-tell-answer", "askId": ask_id, "answer": refusal })).await;
        assert_eq!(taken["result"], json!({ "taken": true }));
        let reply = ready.await.unwrap();
        assert_eq!(reply["result"]["isError"], true, "{reply}");
        assert!(reply["result"]["content"][0]["text"].as_str().unwrap().starts_with("Watcher has not started"), "{reply}");
    }

    /// The session is checked again once the coordinator's answer check returns, as Node checks `authenticated(peer)`:
    /// a client revoked while its provider read the thread is unauthenticated, before whether it may answer.
    #[tokio::test]
    async fn an_answer_check_that_outlives_its_session_is_unauthenticated() {
        let host = AskingHost::start().await;
        let mut connection = host.connect(&[]).await;
        let check = json!({ "v": 1, "id": "check-1", "op": "check-answer", "answer": host.target() });
        let checked = host.ask(&mut connection, check.clone()).await;
        assert_eq!(checked["ok"], true, "the question still waits: {checked}");

        let sotto_core::provider::HeldThreadRead { started, finish } = host.mock.hold_next_thread_read();
        let revoke = async {
            started.await.unwrap();
            assert!(host.server.state.pairing.lock().unwrap().revoke(&host.client_id).unwrap());
            finish.send(Ok(None)).unwrap();
        };
        let (refused, ()) = tokio::join!(host.ask(&mut connection, check), revoke);
        assert_eq!(refused["error"]["code"], "unauthenticated", "{refused}");
        assert_eq!(refused["error"]["message"], HostErrorCode::Unauthenticated.default_message());
        host.server.close().await;
    }

    /// A command turned down before it acts keeps no receipt, as Node turns each one down before `receipts.record`: one
    /// the allow-list refuses, a save naming a revision from a client without `draft-revisions`, and an answer to a
    /// question no longer waiting. A receipt of a command that failed says only the host's `unavailable`, and a retry
    /// is answered in those words alone.
    #[tokio::test]
    async fn refused_commands_keep_no_receipt_and_a_receipt_keeps_only_the_hosts_words() {
        let host = AskingHost::start().await;
        let mut connection = host.connect(&["answer-receipts"]).await;
        let command = |id: &str, command: Value| json!({ "v": 1, "id": id, "op": "command", "command": command });
        let receipt = |id: &str| json!({ "v": 1, "id": format!("read-{id}"), "op": "receipt", "commandId": id });

        let refusals = [
            ("cmd-fields", json!({ "type": "rename-thread", "threadId": ASKING_THREAD, "title": "X", "later": 1 }), "invalid_request"),
            ("cmd-revision", json!({ "type": "save-thread-draft", "threadId": ASKING_THREAD, "text": "Hi", "expectedDraftId": "d" }), "invalid_request"),
            ("cmd-stale", json!({ "type": "answer", "threadId": ASKING_THREAD, "requestId": "req-9", "answer": "Blue" }), "stale_request"),
        ];
        for (id, refused, code) in refusals {
            let reply = host.ask(&mut connection, command(id, refused)).await;
            assert_eq!(reply["error"]["code"], code, "{id}: {reply}");
            assert_eq!(host.ask(&mut connection, receipt(id)).await["result"], json!({ "status": "unknown" }), "{id} kept no receipt");
        }
        // With no receipt kept, the same ID may carry another command, which runs.
        let renamed = host.ask(&mut connection, command("cmd-fields", json!({ "type": "rename-thread", "threadId": ASKING_THREAD, "title": "Renamed" }))).await;
        assert_eq!(renamed["ok"], true, "{renamed}");
        assert_eq!(host.ask(&mut connection, receipt("cmd-fields")).await["result"], json!({ "status": "completed" }));

        // The coordinator's own words answer the command, but its receipt and any retry say only the host's.
        let unknown = command("cmd-unknown", json!({ "type": "rename-thread", "threadId": "00000000-0000-4000-8000-0000000000ff", "title": "X" }));
        let first = host.ask(&mut connection, unknown.clone()).await;
        assert_eq!(first["ok"], false, "{first}");
        let words = HostErrorCode::Unavailable.default_message();
        let kept = host.ask(&mut connection, receipt("cmd-unknown")).await;
        assert_eq!(kept["result"], json!({ "status": "completed", "error": { "code": "unavailable", "message": words } }));
        let again = host.ask(&mut connection, unknown).await;
        assert_eq!(again["error"], json!({ "code": "unavailable", "message": words }));

        let answered = host.ask(&mut connection, command("cmd-answer", json!({ "type": "answer", "threadId": ASKING_THREAD, "requestId": "req-1", "answer": "Blue" }))).await;
        assert_eq!(answered["ok"], true, "{answered}");
        assert_eq!(host.ask(&mut connection, receipt("cmd-answer")).await["result"], json!({ "status": "completed", "answerDelivered": true }));
        host.server.close().await;
    }

    /// A delete or a preview in the wrong shape is invalid_request before anything turns it down, and keeps no receipt, as
    /// Node's socket server parses a command (`commandFromProtocolV1`) before `remoteCommandRefusal` and both before
    /// `receipts.record`. A well-formed delete from a client that may not answer is then forbidden and keeps none either,
    /// and a preview, which takes no answer policy, is answered with what deleting would do and keeps none.
    #[tokio::test]
    async fn a_delete_is_read_before_it_is_refused_and_keeps_no_receipt() {
        let host = AskingHost::start().await;
        let mut connection = host.connect(&["answer-receipts"]).await;
        let command = |id: &str, command: Value| json!({ "v": 1, "id": id, "op": "command", "command": command });
        let receipt = |id: &str| json!({ "v": 1, "id": format!("read-{id}"), "op": "receipt", "commandId": id });
        let malformed = [
            ("delete-empty-id", json!({ "type": "delete-thread", "threadId": "" })),
            ("delete-bad-items", json!({ "type": "delete-thread", "threadId": ASKING_THREAD, "confirmedItems": [{ "path": "a", "fileCount": -1 }] })),
            ("delete-bad-repositories", json!({ "type": "delete-thread", "threadId": ASKING_THREAD, "confirmedRepositories": [{ "path": "r", "changeCount": 0, "kind": "folder" }] })),
            ("delete-extra-field", json!({ "type": "delete-thread", "threadId": ASKING_THREAD, "later": 1 })),
            ("preview-extra-field", json!({ "type": "preview-delete-thread", "threadId": ASKING_THREAD, "confirmedIgnored": [] })),
        ];
        for may_answer in [true, false] {
            host.server.state.memory.lock().unwrap().set_remote_answers(&host.client_id, may_answer, "test").unwrap();
            for (name, refused) in &malformed {
                let id = format!("{name}-{may_answer}");
                let reply = host.ask(&mut connection, command(&id, refused.clone())).await;
                assert_eq!(reply["error"]["code"], "invalid_request", "{id}: {reply}");
                assert_eq!(host.ask(&mut connection, receipt(&id)).await["result"], json!({ "status": "unknown" }), "{id} kept no receipt");
            }
        }
        let refused = host.ask(&mut connection, command("delete-no-policy", json!({ "type": "delete-thread", "threadId": ASKING_THREAD }))).await;
        assert_eq!(refused["error"]["code"], "forbidden", "{refused}");
        assert_eq!(host.ask(&mut connection, receipt("delete-no-policy")).await["result"], json!({ "status": "unknown" }));
        let preview = host.ask(&mut connection, command("preview", json!({ "type": "preview-delete-thread", "threadId": ASKING_THREAD }))).await;
        assert_eq!(preview["ok"], true, "{preview}");
        assert_eq!(preview["result"]["error"], Value::Null);
        assert_eq!(preview["result"]["threadDeletePreview"], json!({ "threadId": ASKING_THREAD, "kept": "not-settled", "worktree": null }));
        assert_eq!(host.ask(&mut connection, receipt("preview")).await["result"], json!({ "status": "unknown" }), "a preview keeps no receipt");
        host.server.close().await;
    }

    /// Remove worktree is read as Node's schema reads it before anything turns it down (ADR-0041); its confirmations then
    /// take the remote-answer policy, before a receipt is kept; and its preview keeps no receipt and answers with its own
    /// outcome, here Node's words for a thread with no folder of its own.
    #[tokio::test]
    async fn a_worktree_removal_is_read_before_it_is_refused_and_its_preview_keeps_no_receipt() {
        let host = AskingHost::start().await;
        let mut connection = host.connect(&["answer-receipts"]).await;
        let command = |id: &str, command: Value| json!({ "v": 1, "id": id, "op": "command", "command": command });
        let receipt = |id: &str| json!({ "v": 1, "id": format!("read-{id}"), "op": "receipt", "commandId": id });
        let malformed = [
            ("reclaim-after-settle-false", json!({ "type": "reclaim-thread-worktree", "threadId": ASKING_THREAD, "afterSettle": false })),
            ("reclaim-bad-items", json!({ "type": "reclaim-thread-worktree", "threadId": ASKING_THREAD, "confirmedItems": [{ "path": "a", "fileCount": -1 }] })),
            ("preview-reclaim-extra-field", json!({ "type": "preview-reclaim-thread-worktree", "threadId": ASKING_THREAD, "withUncommittedChanges": true })),
        ];
        for may_answer in [true, false] {
            host.server.state.memory.lock().unwrap().set_remote_answers(&host.client_id, may_answer, "test").unwrap();
            for (name, refused) in &malformed {
                let id = format!("{name}-{may_answer}");
                let reply = host.ask(&mut connection, command(&id, refused.clone())).await;
                assert_eq!(reply["error"]["code"], "invalid_request", "{id}: {reply}");
                assert_eq!(host.ask(&mut connection, receipt(&id)).await["result"], json!({ "status": "unknown" }), "{id} kept no receipt");
            }
        }
        let refused = host.ask(&mut connection, command("reclaim-no-policy", json!({ "type": "reclaim-thread-worktree", "threadId": ASKING_THREAD, "withUncommittedChanges": true }))).await;
        assert_eq!(refused["error"]["code"], "forbidden", "{refused}");
        assert_eq!(host.ask(&mut connection, receipt("reclaim-no-policy")).await["result"], json!({ "status": "unknown" }));
        let preview = host.ask(&mut connection, command("preview", json!({ "type": "preview-reclaim-thread-worktree", "threadId": ASKING_THREAD }))).await;
        assert_eq!(preview["ok"], true, "{preview}");
        assert_eq!(preview["result"]["error"], "The folder could not be checked. Nothing was removed. Check the host connection and try again.");
        assert!(preview["result"].get("worktreeReclaimPreview").is_none());
        assert_eq!(host.ask(&mut connection, receipt("preview")).await["result"], json!({ "status": "unknown" }), "a preview keeps no receipt");
        host.server.close().await;
    }

    /// A connection that fell behind the host's publications is still told of each answer it watches that a provider took,
    /// as Node checks `answerWatches` on every publication, before the whole shell it is sent again.
    #[tokio::test]
    async fn a_connection_that_lagged_is_told_of_its_accepted_answers() {
        let host = AskingHost::start().await;
        let mut connection = host.connect(&["answer-receipts"]).await;
        let watch = json!({ "v": 1, "id": "read-1", "op": "receipt", "commandId": "cmd-answer", "answer": host.target() });
        assert_eq!(host.ask(&mut connection, watch).await["result"], json!({ "status": "unknown" }), "not given yet, so watched");
        let answer = json!({ "v": 1, "id": "cmd-answer", "op": "command",
            "command": { "type": "answer", "threadId": ASKING_THREAD, "requestId": "req-1", "answer": "Blue" } });
        assert_eq!(host.ask(&mut connection, answer).await["ok"], true);
        while connection.out_rx.try_recv().is_ok() {}

        let Connection { wire, out_tx, out_rx, .. } = &mut connection;
        let lagged = Err(broadcast::error::RecvError::Lagged(3));
        assert!(forward_coordinator_broadcast(&host.server.state, &host.client_id, wire, out_tx, lagged).await);
        let Ok(OutboundFrame::Text(first)) = out_rx.try_recv() else { panic!("nothing was pushed") };
        let pushed: Value = serde_json::from_str(&first).unwrap();
        assert_eq!(pushed["event"], "answer-receipt", "{pushed}");
        assert_eq!(pushed["acceptedAnswer"]["decisionId"], "cmd-answer");
        assert_eq!(pushed["acceptedAnswer"]["requestId"], "req-1");
        let Ok(OutboundFrame::Text(next)) = out_rx.try_recv() else { panic!("the shell was not sent again") };
        assert_eq!(serde_json::from_str::<Value>(&next).unwrap()["event"], "shell");
        assert!(wire.answer_watches.is_empty(), "an answer it was told of is no longer watched");
        host.server.close().await;
    }

    /// A `receipt` names a command ID and, if it likes, one exact answer, and nothing else, as Node's strict schema reads it.
    #[test]
    fn a_receipt_request_is_read_as_nodes_schema_reads_it() {
        let read = |value: Value| receipt_request(value.as_object().unwrap());
        assert_eq!(read(json!({ "commandId": "c" })).map(|(id, answer)| (id, answer.is_none())), Some(("c".into(), true)));
        let (id, answer) = read(json!({ "commandId": "c", "answer": answer_target() })).unwrap();
        assert_eq!((id.as_str(), answer.unwrap().request_id.as_str()), ("c", "r"));
        assert!(read(json!({})).is_none(), "no command ID");
        assert!(read(json!({ "commandId": "" })).is_none());
        assert!(read(json!({ "commandId": "c", "later": 1 })).is_none(), "a field Node's strict schema does not name");
        assert!(read(json!({ "commandId": "c", "answer": { "threadId": "t" } })).is_none(), "a malformed answer is not left out");
    }

    /// A `check-answer` is refused as Node's socket server refuses it, and in its order: a malformed request, then a
    /// client not offered `answer-check`, then a client that may not answer.
    #[test]
    fn an_answer_check_is_checked_in_nodes_order() {
        let fields = |value: Value| value.as_object().unwrap().clone();
        let good = fields(json!({ "answer": answer_target() }));
        assert_eq!(checked_answer_check(&good, |_| true, true).map(|target| target.thread_id), Ok("t".into()));
        let bad = fields(json!({ "answer": { "threadId": "t" } }));
        assert_eq!(checked_answer_check(&bad, |_| false, false), Err(HostErrorCode::InvalidRequest), "the shape comes first");
        let extra = fields(json!({ "answer": answer_target(), "commandId": "c" }));
        assert_eq!(checked_answer_check(&extra, |_| true, true), Err(HostErrorCode::InvalidRequest));
        assert_eq!(checked_answer_check(&good, |_| false, false), Err(HostErrorCode::InvalidRequest), "then the feature");
        assert_eq!(checked_answer_check(&good, |_| true, false), Err(HostErrorCode::Forbidden), "then whether it may answer");
    }

    /// Answer receipts and the answer check go to every client, a phone on a tailnet listener too, as Node offers them.
    #[test]
    fn answer_receipts_and_the_answer_check_are_offered_to_every_client() {
        let all = advertised_features();
        for (desktop, on_listener) in [(true, true), (false, true), (false, false)] {
            let offered = features_for_client(&all, desktop, on_listener);
            for feature in ["answer-receipts", "answer-check"] {
                assert!(offered.iter().any(|f| f == feature), "{feature} to desktop={desktop} on_listener={on_listener}");
            }
        }
    }

    /// A thread read takes its thread and its one other ID and nothing else, as Node's strict schema does.
    #[test]
    fn a_thread_read_takes_exactly_its_two_ids() {
        let fields = |value: Value| value.as_object().unwrap().clone();
        assert_eq!(thread_read_ids(&fields(json!({ "threadId": "t", "activityId": "a" })), "activityId"), Some(("t".into(), "a".into())));
        assert_eq!(thread_read_ids(&fields(json!({ "threadId": "t", "activityId": "a", "extra": 1 })), "activityId"), None);
        assert_eq!(thread_read_ids(&fields(json!({ "threadId": "", "activityId": "a" })), "activityId"), None);
        assert_eq!(thread_read_ids(&fields(json!({ "threadId": "t" })), "activityId"), None);
        assert_eq!(thread_read_ids(&fields(json!({ "threadId": "t", "activityId": "x".repeat(513) })), "activityId"), None);
    }

    /// An answer too large to send is refused with the sentence for what was asked, as Node's socket server words it.
    #[test]
    fn a_too_large_answer_says_what_was_too_large() {
        assert!(too_large_words("activity-body").starts_with("This activity is too large"));
        assert!(too_large_words("thread-media").starts_with("This attachment is too large"));
        assert!(too_large_words("thread-changes").starts_with("This file or comparison"));
        assert_eq!(too_large_words("detail"), HostErrorCode::TooLarge.default_message());
        assert!(too_large_words("shell").starts_with("The thread list on this host"));
    }

    #[test]
    fn advertised_features_truthfully_match_implemented_watcher_ops() {
        let feats = advertised_features();
        for required in [
            "watcher-control",
            "watcher-reads",
            "watcher-progress",
            "watcher-standing-watch",
            "watcher-work-settled",
            "watcher-outcomes",
            "watcher-new-owner",
            "watcher-check-queue",
            "watcher-check-stop",
            "watcher-muse",
            "watcher-cursor",
            "watcher-antigravity",
            "watcher-tell",
            "watcher-ready",
            "project-origins",
            "project-setup",
            "project-git-init",
            "branch-moves",
            "plugin-meshy-spending",
            "plugin-elevenlabs-spending",
            "plugin-meshy-models",
            "plugin-elevenlabs-sounds",
            "plugin-meshy-phone",
        ] {
            assert!(
                feats.iter().any(|f| f == required),
                "expected advertised feature {required}"
            );
        }
        // Never advertise unimplemented host-side MCP, swarm, or unused secret-copy features.
        for unimplemented in [
            "worker-swarms",
            "plugin-account-copies",
            "plugin-mail-copies",
            "plugin-meshy-copies",
            "plugin-elevenlabs-copies",
            "plugin-github-sign-in",
        ] {
            assert!(
                !feats.iter().any(|f| f == unimplemented),
                "must not advertise unimplemented feature {unimplemented}"
            );
        }
    }

    #[test]
    fn non_desktop_clients_receive_zero_watcher_or_project_origins_features() {
        let all = advertised_features();
        // Loopback unrecorded client: zero watcher-* features, but loopback desktop features (`project-origins`, `project-setup`) are offered as on Node.
        let loopback_unrecorded = features_for_client(&all, false, true);
        assert!(!loopback_unrecorded.iter().any(|f| f.starts_with("watcher-")));
        assert!(loopback_unrecorded.iter().any(|f| f == "project-origins"));
        assert!(loopback_unrecorded.iter().any(|f| f == "project-setup"));
        assert!(loopback_unrecorded.iter().any(|f| f == "detail-delta"));

        // Tailnet phone (not recorded desktop, not loopback): zero watcher-*, zero project-origins, zero project-setup.
        let tailnet_phone = features_for_client(&all, false, false);
        assert!(!tailnet_phone.iter().any(|f| f.starts_with("watcher-")));
        assert!(!tailnet_phone.iter().any(|f| f == "project-origins"));
        assert!(!tailnet_phone.iter().any(|f| f == "project-setup"));

        let desktop = features_for_client(&all, true, true);
        assert!(desktop.iter().any(|f| f == "watcher-control"));
        assert!(desktop.iter().any(|f| f == "watcher-reads"));
        assert!(desktop.iter().any(|f| f == "project-origins"));
        assert!(desktop.iter().any(|f| f == "project-setup"));
    }

    #[test]
    fn pull_request_features_are_offered_to_both_desktop_and_mobile_clients() {
        let all = advertised_features();
        for (desktop, on_listener) in [(true, true), (false, true), (false, false)] {
            let offered = features_for_client(&all, desktop, on_listener);
            for feature in [
                "git-pull-request",
                "git-pull-request-list",
                "pull-request-confirmation",
                "pull-request-view",
            ] {
                assert!(
                    offered.iter().any(|f| f == feature),
                    "expected {feature} for desktop={desktop} on_listener={on_listener}"
                );
            }
        }
    }

    #[test]
    fn resolve_user_home_matches_node_homedir_without_data_dir_fallback() {
        use std::ffi::OsString;
        let abs = if cfg!(windows) { r"C:\Users\zach" } else { "/home/zach" };
        let alt = if cfg!(windows) { r"C:\Users\alt" } else { "/home/alt" };

        // Missing or relative env vars return None rather than falling back to Sotto's own data directory.
        assert_eq!(resolve_user_home_from(cfg!(windows), |_| None), None);
        assert_eq!(
            resolve_user_home_from(cfg!(windows), |_| Some(OsString::from("relative/path"))),
            None
        );

        // Windows checks USERPROFILE -> HOMEDRIVE+HOMEPATH -> HOME.
        assert_eq!(
            resolve_user_home_from(true, |k| match k {
                "USERPROFILE" => Some(OsString::from(abs)),
                "HOME" => Some(OsString::from(alt)),
                _ => None,
            }),
            Some(PathBuf::from(abs))
        );
        if cfg!(windows) {
            assert_eq!(
                resolve_user_home_from(true, |k| match k {
                    "HOMEDRIVE" => Some(OsString::from("C:")),
                    "HOMEPATH" => Some(OsString::from(r"\Users\drivehome")),
                    _ => None,
                }),
                Some(PathBuf::from(r"C:\Users\drivehome"))
            );
        }

        // Unix checks HOME -> USERPROFILE.
        assert_eq!(
            resolve_user_home_from(false, |k| match k {
                "HOME" => Some(OsString::from(abs)),
                "USERPROFILE" => Some(OsString::from(alt)),
                _ => None,
            }),
            Some(PathBuf::from(abs))
        );
    }

    async fn send_masked_ws_frame(stream: &mut TcpStream, opcode: u8, payload: &[u8]) {
        let mask = [0x11u8, 0x22, 0x33, 0x44];
        let mut frame = Vec::with_capacity(14 + payload.len());
        frame.push(0x80 | opcode);
        if payload.len() < 126 {
            frame.push(0x80 | (payload.len() as u8));
        } else if payload.len() <= u16::MAX as usize {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        } else {
            panic!("test frame too large");
        }
        frame.extend_from_slice(&mask);
        for (i, &b) in payload.iter().enumerate() {
            frame.push(b ^ mask[i % 4]);
        }
        stream.write_all(&frame).await.unwrap();
        stream.flush().await.unwrap();
    }

    async fn read_server_ws_frame(stream: &mut TcpStream) -> (u8, Vec<u8>) {
        let mut header = [0u8; 2];
        stream.read_exact(&mut header).await.unwrap();
        let opcode = header[0] & 0x0f;
        let len_byte = header[1] & 0x7f;
        let len = if len_byte < 126 {
            len_byte as usize
        } else if len_byte == 126 {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext).await.unwrap();
            u16::from_be_bytes(ext) as usize
        } else {
            let mut ext = [0u8; 8];
            stream.read_exact(&mut ext).await.unwrap();
            u64::from_be_bytes(ext) as usize
        };
        let mut payload = vec![0u8; len];
        stream.read_exact(&mut payload).await.unwrap();
        (opcode, payload)
    }

    /// A long-running `project-setup` must not block the per-socket `select!` loop (L1), and
    /// `RunningServer::close` must cancel in-flight clones/fetches promptly rather than stalling
    /// shutdown (L2).
    #[tokio::test]
    async fn project_setup_does_not_block_socket_loop_and_close_aborts_it() {
        let dir = tempfile::tempdir().unwrap();
        // Keep the project folder outside `data_directory` (`own_folder`) so `usual_folder` scans it.
        let repos_temp = tempfile::tempdir().unwrap();
        let repos_dir = repos_temp.path().to_path_buf();
        let seed_dir = repos_dir.join("seed");
        let slow_repo = repos_dir.join("slow-repo");
        fs::create_dir_all(&seed_dir).unwrap();
        fs::create_dir_all(&slow_repo).unwrap();

        // Silent TCP server that accepts `git fetch` and never replies, keeping `project-setup` in flight.
        let silent_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let silent_port = silent_listener.local_addr().unwrap().port();
        let run_git = |cwd: &Path, args: &[&str]| {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(cwd)
                .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .status()
                .expect("git failed to spawn");
            assert!(status.success(), "git {args:?} failed");
        };
        run_git(&slow_repo, &["init", "-b", "main"]);
        run_git(&slow_repo, &["remote", "add", "origin", "https://github.com/acme/slow-repo.git"]);
        run_git(
            &slow_repo,
            &[
                "config",
                &format!("url.http://127.0.0.1:{silent_port}/.insteadOf"),
                "https://github.com/",
            ],
        );

        let mock = Arc::new(sotto_core::MockProviderAdapter::new("codex"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("codex".into(), mock);
        let server = RunningServer::start(ServerConfig {
            data_directory: dir.path().to_path_buf(),
            host_id: "00000000-0000-4000-8000-000000000002".into(),
            port: 0,
            sotto_version: "0.1.0".into(),
            started_by: None,
            credentials: HostCredentials::open(dir.path(), None).unwrap(),
            providers,
            tailscale: None,
            phone_retry_interval: None,
        })
        .await
        .unwrap();
        let port = server.state.port;
        let code = server.state.pairing.lock().unwrap().issue_pairing_code().code;
        let client_id = server
            .state
            .pairing
            .lock()
            .unwrap()
            .redeem_pairing_code(&code, "Test Desktop")
            .unwrap()
            .client_id;
        let session = server
            .state
            .pairing
            .lock()
            .unwrap()
            .issue_session(&client_id)
            .unwrap()
            .session;
        let client = ClientContext {
            client_id: client_id.clone(),
            user: "Test Desktop".into(),
            may_answer: true,
        };
        // Register `repos/seed` so `usual_folder` is `repos/` and `project-setup` scans `repos/slow-repo`.
        server
            .state
            .coordinator
            .run_command(
                client,
                json!({
                    "type": "create-project",
                    "provider": "codex",
                    "title": "Seed",
                    "path": seed_dir.to_string_lossy(),
                    "useExisting": true
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap();

        let mut ws = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let upgrade = format!(
            "GET /v1/socket HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer {session}\r\n\r\n"
        );
        ws.write_all(upgrade.as_bytes()).await.unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            let mut b = [0u8; 1];
            ws.read_exact(&mut b).await.unwrap();
            head.push(b[0]);
        }
        assert!(
            String::from_utf8_lossy(&head).starts_with("HTTP/1.1 101 "),
            "unexpected upgrade response: {}",
            String::from_utf8_lossy(&head)
        );

        // Hello first.
        let hello = json!({ "v": 1, "id": "h1", "op": "hello", "accepts": ["project-setup", "project-origins"] }).to_string();
        send_masked_ws_frame(&mut ws, 0x01, hello.as_bytes()).await;
        let (op, payload) = tokio::time::timeout(Duration::from_secs(5), read_server_ws_frame(&mut ws))
            .await
            .expect("hello timed out");
        assert_eq!(op, 0x01);
        let hello_reply: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(hello_reply["id"], "h1");
        assert_eq!(hello_reply["ok"], true);

        // Launch slow `project-setup` and wait until `git fetch` actually connects to our silent TCP server.
        let setup = json!({
            "v": 1,
            "id": "setup-1",
            "op": "project-setup",
            "request": {
                "title": "Slow Repo",
                "repository": { "host": "github.com", "owner": "acme", "name": "slow-repo" }
            }
        })
        .to_string();
        send_masked_ws_frame(&mut ws, 0x01, setup.as_bytes()).await;
        let (_held_git_conn, _) = tokio::time::timeout(Duration::from_secs(10), silent_listener.accept())
            .await
            .expect("git fetch never connected to silent listener")
            .unwrap();

        // While `project-setup` is actively blocked in `git fetch`, the SAME WebSocket must answer
        // both a Ping heartbeat AND another request (`project-origins`) promptly. Skip any
        // asynchronous server event frames (such as background client-update checks) arriving meanwhile.
        send_masked_ws_frame(&mut ws, 0x09, b"alive").await;
        let pong_payload = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let (frame_op, frame_bytes) = read_server_ws_frame(&mut ws).await;
                if frame_op == 0x0A {
                    return frame_bytes;
                }
                assert_eq!(frame_op, 0x01, "expected Pong or async Text event frame");
            }
        })
        .await
        .expect("WebSocket Pong starved while project-setup was in flight");
        assert_eq!(pong_payload, b"alive");

        let origins = json!({ "v": 1, "id": "orig-1", "op": "project-origins" }).to_string();
        send_masked_ws_frame(&mut ws, 0x01, origins.as_bytes()).await;
        let reply = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let (frame_op, frame_bytes) = read_server_ws_frame(&mut ws).await;
                if frame_op == 0x01 {
                    let v: Value = serde_json::from_slice(&frame_bytes).unwrap();
                    if v.get("id").and_then(Value::as_str) == Some("orig-1") {
                        return v;
                    }
                }
            }
        })
        .await
        .expect("project-origins starved while project-setup was in flight");
        assert_eq!(reply["ok"], true, "{reply}");

        // L2: closing the server aborts the in-flight `project-setup` promptly instead of waiting 2+ minutes.
        tokio::time::timeout(Duration::from_secs(5), server.close())
            .await
            .expect("RunningServer::close stalled waiting on in-flight project-setup");
    }

    #[test]
    fn atomic_send_feature_is_offered_to_every_client() {
        let all = advertised_features();
        for (desktop, on_listener) in [(true, true), (false, true), (false, false)] {
            let offered = features_for_client(&all, desktop, on_listener);
            assert!(
                offered.iter().any(|f| f == "atomic-send"),
                "expected atomic-send for desktop={desktop} on_listener={on_listener}"
            );
        }
    }

    /// `compose`, `send` (plain and atomic), and `cancel-draft` follow Node's per-socket selection,
    /// cross-thread ownership refusal, and remote-answer policy for question-bound drafts.
    #[tokio::test]
    async fn compose_send_and_cancel_draft_enforce_selection_and_answer_policy() {
        let host = AskingHost::start().await;
        let mut connection = host.connect(&[]).await;
        let cmd = |id: &str, command: Value| json!({ "v": 1, "id": id, "op": "command", "command": command });

        // Without selecting a thread on this socket, compose/send/cancel-draft refuse with NO_THREAD.
        for (id, body) in [
            ("c-none", json!({ "type": "compose", "text": "draft" })),
            ("s-none", json!({ "type": "send" })),
            ("x-none", json!({ "type": "cancel-draft" })),
        ] {
            let reply = host.ask(&mut connection, cmd(id, body)).await;
            assert_eq!(reply["ok"], true, "{id}: {reply}");
            assert_eq!(reply["result"]["error"], "Select an available thread first.", "{id}: {reply}");
        }

        // Targeted compose / atomic send for a thread this socket has not selected is Forbidden.
        let wrong_owner = host
            .ask(
                &mut connection,
                cmd("c-wrong", json!({ "type": "compose", "threadId": ASKING_THREAD, "text": "x" })),
            )
            .await;
        assert_eq!(wrong_owner["error"]["code"], "forbidden", "{wrong_owner}");

        // Select ASKING_THREAD (which has pending question `req-1`).
        let sel = host
            .ask(&mut connection, cmd("sel-1", json!({ "type": "select-thread", "threadId": ASKING_THREAD })))
            .await;
        assert_eq!(sel["ok"], true, "{sel}");
        assert_eq!(connection.wire.selected_thread_id.as_deref(), Some(ASKING_THREAD));

        // Revoking remote-answer policy refuses question-bound compose and send with Forbidden.
        host.server
            .state
            .memory
            .lock()
            .unwrap()
            .set_remote_answers(&host.client_id, false, "test")
            .unwrap();
        let no_grant_compose = host
            .ask(&mut connection, cmd("c-denied", json!({ "type": "compose", "text": "Blue" })))
            .await;
        assert_eq!(no_grant_compose["error"]["code"], "forbidden", "{no_grant_compose}");
        let no_grant_send = host
            .ask(
                &mut connection,
                cmd("s-denied", json!({ "type": "send", "draft": { "threadId": ASKING_THREAD, "text": "Blue" } })),
            )
            .await;
        assert_eq!(no_grant_send["error"]["code"], "forbidden", "{no_grant_send}");

        // Re-granting remote answers lets compose save the draft and cancel-draft clear it.
        host.server
            .state
            .memory
            .lock()
            .unwrap()
            .set_remote_answers(&host.client_id, true, "test")
            .unwrap();
        let composed = host
            .ask(&mut connection, cmd("c-ok", json!({ "type": "compose", "text": "Blue" })))
            .await;
        assert_eq!(composed["ok"], true, "{composed}");
        assert_eq!(composed["result"]["error"], Value::Null, "{composed}");
        assert_eq!(composed["result"]["composing"], true, "{composed}");
        assert_eq!(composed["result"]["draft"], "Blue", "{composed}");

        let cleared = host
            .ask(&mut connection, cmd("x-ok", json!({ "type": "cancel-draft" })))
            .await;
        assert_eq!(cleared["ok"], true, "{cleared}");
        assert_eq!(cleared["result"]["error"], Value::Null, "{cleared}");
        assert_eq!(cleared["result"]["composing"], false, "{cleared}");

        host.server.close().await;
    }

    /// Re-hello with narrower `accepts` that hides the selected thread's provider clears both
    /// `selected_thread_id` and `editing_thread_id` (`socketServer.ts:2129`).
    #[tokio::test]
    async fn rehello_hiding_selected_provider_clears_selection_and_editor() {
        let dir = tempfile::tempdir().unwrap();
        let cursor = Arc::new(sotto_core::MockProviderAdapter::new("cursor"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("cursor".into(), cursor);
        let server = RunningServer::start(ServerConfig {
            data_directory: dir.path().to_path_buf(),
            host_id: "00000000-0000-4000-8000-000000000001".into(),
            port: 0,
            sotto_version: "0.1.0".into(),
            started_by: None,
            credentials: HostCredentials::open(dir.path(), None).unwrap(),
            providers,
            tailscale: None,
            phone_retry_interval: None,
        })
        .await
        .unwrap();
        let state = &server.state;
        let code = state.pairing.lock().unwrap().issue_pairing_code().code;
        let client_id = state.pairing.lock().unwrap().redeem_pairing_code(&code, "Test Desktop").unwrap().client_id;
        let session = state.pairing.lock().unwrap().issue_session(&client_id).unwrap().session;
        let client = ClientContext { client_id: client_id.clone(), user: "Test Desktop".into(), may_answer: true };
        let run = |command: Value| state.coordinator.run_command(client.clone(), command.as_object().unwrap().clone());
        let shell = run(json!({
            "type": "create-project",
            "provider": "cursor",
            "title": "P",
            "path": dir.path().to_string_lossy(),
            "useExisting": true
        }))
        .await
        .unwrap();
        let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
        let cursor_tid = "00000000-0000-4000-8000-00000000c001";
        run(json!({
            "type": "create-thread",
            "threadId": cursor_tid,
            "projectId": project_id,
            "title": "Cursor Thread",
            "titleSource": "user",
            "modelId": "native:cursor:model:fixture-model",
            "workingCopy": "shared",
            "managed": false
        }))
        .await
        .unwrap();

        #[allow(clippy::too_many_arguments)]
        async fn ask_req(
            state: &Arc<HostState>,
            client_id: &str,
            session: &str,
            out_tx: &mpsc::UnboundedSender<OutboundFrame>,
            wire: &mut ClientWireState,
            watcher_peer: &mut WatcherPeerState,
            out_rx: &mut mpsc::UnboundedReceiver<OutboundFrame>,
            req: Value,
        ) -> Value {
            match dispatch_ws_request(
                state,
                &ListenerMode::Admin,
                client_id,
                "Test Desktop",
                session,
                wire,
                watcher_peer,
                out_tx,
                &req.to_string(),
            )
            .await
            {
                Some(reply) => serde_json::to_value(reply).unwrap(),
                None => {
                    let Some(OutboundFrame::Text(raw)) = out_rx.recv().await else {
                        panic!("deferred request sent no reply frame");
                    };
                    serde_json::from_str(&raw).unwrap()
                }
            }
        }

        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let mut wire = ClientWireState::default();
    wire.host_id = state.host_id.clone();
        let mut watcher_peer = WatcherPeerState::default();

        // Initial hello accepts `provider-cursor`; select and compose on the cursor thread.
        let h1 = ask_req(state, &client_id, &session, &out_tx, &mut wire, &mut watcher_peer, &mut out_rx, json!({ "v": 1, "id": "h1", "op": "hello", "accepts": ["provider-cursor"] })).await;
        assert_eq!(h1["ok"], true, "{h1}");
        let sel = ask_req(
            state,
            &client_id,
            &session,
            &out_tx,
            &mut wire,
            &mut watcher_peer,
            &mut out_rx,
            json!({ "v": 1, "id": "sel", "op": "command", "command": { "type": "select-thread", "threadId": cursor_tid } }),
        )
        .await;
        assert_eq!(sel["ok"], true, "{sel}");
        let comp = ask_req(
            state,
            &client_id,
            &session,
            &out_tx,
            &mut wire,
            &mut watcher_peer,
            &mut out_rx,
            json!({ "v": 1, "id": "comp", "op": "command", "command": { "type": "compose", "text": "hi" } }),
        )
        .await;
        assert_eq!(comp["ok"], true, "{comp}");
        assert_eq!(wire.selected_thread_id.as_deref(), Some(cursor_tid));
        assert_eq!(wire.editing_thread_id.as_deref(), Some(cursor_tid));

        // Re-hello dropping `provider-cursor` hides the selected thread and clears both pointers.
        let h2 = ask_req(state, &client_id, &session, &out_tx, &mut wire, &mut watcher_peer, &mut out_rx, json!({ "v": 1, "id": "h2", "op": "hello", "accepts": [] })).await;
        assert_eq!(h2["ok"], true, "{h2}");
        assert_eq!(wire.selected_thread_id, None);
        assert_eq!(wire.editing_thread_id, None);
        while out_rx.try_recv().is_ok() {}

        server.close().await;
    }

    #[test]
    fn owlets_and_client_updates_features_follow_listener_visibility_rules() {
        let all = advertised_features();
        let desktop = features_for_client(&all, true, true);
        let loopback_unrecorded = features_for_client(&all, false, true);
        let tailnet_phone = features_for_client(&all, false, false);

        assert!(desktop.iter().any(|f| f == "owlets"), "desktop missing owlets");
        assert!(loopback_unrecorded.iter().any(|f| f == "owlets"), "loopback unrecorded missing owlets");
        assert!(tailnet_phone.iter().any(|f| f == "owlets"), "tailnet phone should be offered owlets");

        // Client update features are offered to recorded desktops and loopback clients, never tailnet phones.
        for feat in ["client-updates", "client-update-outcomes", "client-update-not-listed"] {
            assert!(all.iter().any(|f| f == feat), "{feat} must be advertised on the host");
            assert!(desktop.iter().any(|f| f == feat), "desktop missing {feat}");
            assert!(
                loopback_unrecorded.iter().any(|f| f == feat),
                "loopback unrecorded missing {feat}"
            );
            assert!(
                !tailnet_phone.iter().any(|f| f == feat),
                "tailnet phone must not be offered {feat}"
            );
        }
    }

    #[tokio::test]
    async fn phone_peer_gates_client_updates_and_hidden_owlets_over_ws() {
        let host = AskingHost::start().await;
        let state = &host.server.state;
        let owlet_tid = "00000000-0000-4000-8000-000000000991";

        // Create an owlet via desktop admin connection.
        let mut desktop = host.connect(&["owlets", "client-updates"]).await;
        let made = host
            .ask(
                &mut desktop,
                json!({
                    "v": 1,
                    "id": "make-owlet",
                    "op": "command",
                    "command": {
                        "type": "create-owlet",
                        "threadId": owlet_tid,
                        "name": "Hidden Owl",
                        "role": "Private helper",
                        "modelId": "native:codex:model:fixture-model"
                    }
                }),
            )
            .await;
        assert_eq!(made["ok"], true, "{made}");
        assert_eq!(made["result"]["error"], Value::Null, "{made}");

        // Desktop client gets in-shell refusal (not protocol Forbidden) for an unchecked provider
        // (`grok` is held/unconnected on AskingHost, so it is never checked by startup background checks).
        let desktop_refused = host
            .ask(
                &mut desktop,
                json!({ "v": 1, "id": "desk-q", "op": "command", "command": { "type": "queue-client-updates", "providers": ["grok"] } }),
            )
            .await;
        assert_eq!(desktop_refused["ok"], true, "{desktop_refused}");
        assert_eq!(
            desktop_refused["result"]["error"].as_str(),
            Some("Sotto has not checked Grok Build yet. Check again, then update it."),
            "{desktop_refused}"
        );

        // Malformed client-updates / owlet commands fail pre-receipt with invalid_request and keep no receipt.
        let bad_queue = host
            .ask(
                &mut desktop,
                json!({ "v": 1, "id": "bad-q", "op": "command", "command": { "type": "queue-client-updates", "providers": [] } }),
            )
            .await;
        assert_eq!(bad_queue["error"]["code"], "invalid_request", "{bad_queue}");
        let bad_q_rcpt = host
            .ask(&mut desktop, json!({ "v": 1, "id": "rcpt-bad-q", "op": "receipt", "commandId": "bad-q" }))
            .await;
        assert_eq!(bad_q_rcpt["result"], json!({ "status": "unknown" }));

        // create-owlet with non-approval-required runtimeMode when may_answer == false returns private error (not protocol Forbidden).
        state
            .memory
            .lock()
            .unwrap()
            .set_remote_answers(&host.client_id, false, "test")
            .unwrap();
        let denied_owlet = host
            .ask(
                &mut desktop,
                json!({
                    "v": 1,
                    "id": "deny-owlet",
                    "op": "command",
                    "command": {
                        "type": "create-owlet",
                        "threadId": "00000000-0000-4000-8000-000000000992",
                        "name": "Full Access Owl",
                        "role": "Helper",
                        "modelId": "native:codex:model:fixture-model",
                        "runtimeMode": "full-access"
                    }
                }),
            )
            .await;
        assert_eq!(denied_owlet["ok"], true, "{denied_owlet}");
        assert!(
            denied_owlet["result"]["error"]
                .as_str()
                .is_some_and(|e| e.contains("not allowed from this device")),
            "{denied_owlet}"
        );

        // Simulate a tailnet phone peer whose hello does NOT accept `owlets` or `client-updates`.
        let (drop_tx, _drop_rx) = broadcast::channel::<()>(1);
        let tailnet_mode = ListenerMode::Tailnet(Arc::new(TailnetListenerControl {
            serving: AtomicBool::new(true),
            allow_phones: AtomicBool::new(true),
            computer_name: Mutex::new("Test".into()),
            connected: Arc::new(Mutex::new(HashMap::new())),
            drop_tx,
            on_paired: Arc::new(|_| {}),
            on_peers_changed: Arc::new(|| {}),
        }));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let mut phone_wire = ClientWireState::default();
        phone_wire.is_phone_peer = true;
        let mut phone_watcher = WatcherPeerState::default();

        #[allow(clippy::too_many_arguments)]
        async fn ask_phone(
            state: &Arc<HostState>,
            mode: &ListenerMode,
            client_id: &str,
            session: &str,
            out_tx: &mpsc::UnboundedSender<OutboundFrame>,
            wire: &mut ClientWireState,
            watcher_peer: &mut WatcherPeerState,
            out_rx: &mut mpsc::UnboundedReceiver<OutboundFrame>,
            req: Value,
        ) -> Value {
            match dispatch_ws_request(
                state,
                mode,
                client_id,
                "Test Phone",
                session,
                wire,
                watcher_peer,
                out_tx,
                &req.to_string(),
            )
            .await
            {
                Some(reply) => serde_json::to_value(reply).unwrap(),
                None => {
                    let Some(OutboundFrame::Text(raw)) = out_rx.recv().await else {
                        panic!("deferred request sent no reply frame");
                    };
                    serde_json::from_str(&raw).unwrap()
                }
            }
        }

        // Even before hello, detail on hidden owlet is Forbidden on a tailnet phone.
        let pre_detail = ask_phone(
            state,
            &tailnet_mode,
            &host.client_id,
            &host.session,
            &out_tx,
            &mut phone_wire,
            &mut phone_watcher,
            &mut out_rx,
            json!({ "v": 1, "id": "pre-det", "op": "detail", "threadId": owlet_tid }),
        )
        .await;
        assert_eq!(pre_detail["error"]["code"], "forbidden", "{pre_detail}");

        // Hello without `owlets` hides the owlet thread from the shell.
        let ph = ask_phone(
            state,
            &tailnet_mode,
            &host.client_id,
            &host.session,
            &out_tx,
            &mut phone_wire,
            &mut phone_watcher,
            &mut out_rx,
            json!({ "v": 1, "id": "ph", "op": "hello", "accepts": [] }),
        )
        .await;
        assert_eq!(ph["ok"], true, "{ph}");
        assert!(
            !ph["result"]["shell"]["host"]["threads"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["id"] == owlet_tid),
            "owlet thread must be hidden from phone without owlets"
        );

        // `queue-client-updates`, `set-owlet` on hidden owlet, and `events` for hidden owlet are Forbidden.
        for (id, body) in [
            ("p-q", json!({ "v": 1, "id": "p-q", "op": "command", "command": { "type": "queue-client-updates", "providers": ["codex"] } })),
            ("p-set", json!({ "v": 1, "id": "p-set", "op": "command", "command": { "type": "set-owlet", "threadId": owlet_tid, "name": "Nope" } })),
            ("p-ev", json!({ "v": 1, "id": "p-ev", "op": "events", "threadId": owlet_tid, "afterSeq": 0 })),
        ] {
            let r = ask_phone(
                state,
                &tailnet_mode,
                &host.client_id,
                &host.session,
                &out_tx,
                &mut phone_wire,
                &mut phone_watcher,
                &mut out_rx,
                body,
            )
            .await;
            assert_eq!(r["error"]["code"], "forbidden", "{id}: {r}");
        }

        // `observe` silently drops hidden owlet IDs.
        let obs = ask_phone(
            state,
            &tailnet_mode,
            &host.client_id,
            &host.session,
            &out_tx,
            &mut phone_wire,
            &mut phone_watcher,
            &mut out_rx,
            json!({ "v": 1, "id": "p-obs", "op": "observe", "threadIds": [owlet_tid] }),
        )
        .await;
        assert_eq!(obs["ok"], true, "{obs}");
        assert!(!phone_wire.observed.contains(owlet_tid));

        host.server.close().await;
    }

    #[tokio::test]
    async fn bring_changes_back_advertised_validates_shape_and_gates_away_to_desktops() {
        let all = advertised_features();
        assert!(features_for_client(&all, true, true).iter().any(|f| f == "bring-changes-back"));
        assert!(features_for_client(&all, false, true).iter().any(|f| f == "bring-changes-back"));
        assert!(features_for_client(&all, false, false).iter().any(|f| f == "bring-changes-back"));

        let host = AskingHost::start().await;
        let state = &host.server.state;
        let mut peer = host.connect(&["bring-changes-back"]).await;

        // Invalid shape (non-UUID actionId) fails pre-receipt with invalid_request and keeps no receipt.
        let bad = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "bad-bb",
                    "op": "command",
                    "command": { "type": "bring-changes-back", "threadId": "missing", "actionId": "not-a-uuid" }
                }),
            )
            .await;
        assert_eq!(bad["error"]["code"], "invalid_request", "{bad}");
        let bad_rcpt = host
            .ask(&mut peer, json!({ "v": 1, "id": "rcpt-bad-bb", "op": "receipt", "commandId": "bad-bb" }))
            .await;
        assert_eq!(bad_rcpt["result"], json!({ "status": "unknown" }));

        // `away` is Forbidden for an unrecorded client (even on loopback admin).
        let action_id = "7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a6b";
        let move_id = "4b5c6d7e-8f90-4a1b-8c2d-3e4f5a6b7c8d";
        let unrecorded_away = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "away-unrec",
                    "op": "command",
                    "command": {
                        "type": "bring-changes-back",
                        "threadId": "missing",
                        "actionId": action_id,
                        "away": { "moveId": move_id, "from": "Forge / Task", "target": "main" }
                    }
                }),
            )
            .await;
        assert_eq!(unrecorded_away["error"]["code"], "forbidden", "{unrecorded_away}");

        // Without `may_answer`, a normal `bring-changes-back` is NOT Forbidden (answers no permission; reaches coordinator refusal).
        state
            .memory
            .lock()
            .unwrap()
            .set_remote_answers(&host.client_id, false, "test")
            .unwrap();
        let no_answer = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "bb-no-ans",
                    "op": "command",
                    "command": { "type": "bring-changes-back", "threadId": "missing", "actionId": action_id }
                }),
            )
            .await;
        assert_eq!(no_answer["ok"], true, "{no_answer}");
        assert!(no_answer["result"]["error"].is_string(), "{no_answer}");

        // Once recorded in desktop-clients.json, `away` passes the Forbidden gate and reaches coordinator refusal.
        std::fs::write(
            state.data_directory.join(sotto_core::DESKTOP_CLIENTS_FILE),
            json!([&host.client_id]).to_string(),
        )
        .unwrap();
        let recorded_away = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "away-rec",
                    "op": "command",
                    "command": {
                        "type": "bring-changes-back",
                        "threadId": "missing",
                        "actionId": action_id,
                        "away": { "moveId": move_id, "from": "Forge / Task", "target": "main" }
                    }
                }),
            )
            .await;
        assert_eq!(recorded_away["ok"], true, "{recorded_away}");
        assert!(recorded_away["result"]["error"].is_string(), "{recorded_away}");

        host.server.close().await;
    }

    #[tokio::test]
    async fn thread_starts_feature_shape_and_start_handover_op_match_node() {
        let all = advertised_features();
        assert!(features_for_client(&all, true, true).iter().any(|f| f == "thread-starts"));
        assert!(features_for_client(&all, false, true).iter().any(|f| f == "thread-starts"));
        assert!(features_for_client(&all, false, false).iter().any(|f| f == "thread-starts"));

        let host = AskingHost::start().await;
        let mut peer = host.connect(&["thread-starts"]).await;

        // Malformed `continue-agent` (`handover: false`) is refused pre-receipt with `invalid_request`.
        let bad_ca = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "bad-ca",
                    "op": "command",
                    "command": {
                        "type": "continue-agent",
                        "threadId": "t-1",
                        "agentId": "a-1",
                        "newThreadId": "11111111-1111-4111-8111-111111111111",
                        "handover": false
                    }
                }),
            )
            .await;
        assert_eq!(bad_ca["error"]["code"], "invalid_request", "{bad_ca}");
        let rcpt = host
            .ask(&mut peer, json!({ "v": 1, "id": "r-bad-ca", "op": "receipt", "commandId": "bad-ca" }))
            .await;
        assert_eq!(rcpt["result"], json!({ "status": "unknown" }));

        // Malformed `start-handover` (extra key) is refused with `invalid_request`.
        let bad_sh = host
            .ask(&mut peer, json!({ "v": 1, "id": "bad-sh", "op": "start-handover", "threadId": "t-1", "extra": 1 }))
            .await;
        assert_eq!(bad_sh["error"]["code"], "invalid_request", "{bad_sh}");

        // Valid `start-handover` for a thread without a handover returns `{ handover: null }`.
        let none_sh = host
            .ask(&mut peer, json!({ "v": 1, "id": "ok-sh", "op": "start-handover", "threadId": "missing-thread" }))
            .await;
        assert_eq!(none_sh["ok"], true, "{none_sh}");
        assert_eq!(none_sh["result"], json!({ "handover": null }));

        // Valid `continue-agent` / `fork-thread` on unknown thread return `ok` with refusal error (matching Node).
        let ca_refused = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "ca-ref",
                    "op": "command",
                    "command": {
                        "type": "continue-agent",
                        "threadId": "missing-thread",
                        "agentId": "a-1",
                        "newThreadId": "11111111-1111-4111-8111-111111111112"
                    }
                }),
            )
            .await;
        assert_eq!(ca_refused["ok"], true, "{ca_refused}");
        assert!(ca_refused["result"]["error"].is_string(), "{ca_refused}");

        let ft_refused = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "ft-ref",
                    "op": "command",
                    "command": {
                        "type": "fork-thread",
                        "threadId": "missing-thread",
                        "messageId": "m-1",
                        "newThreadId": "11111111-1111-4111-8111-111111111113"
                    }
                }),
            )
            .await;
        assert_eq!(ft_refused["ok"], true, "{ft_refused}");
        assert!(ft_refused["result"]["error"].is_string(), "{ft_refused}");

        host.server.close().await;
    }

    #[tokio::test]
    async fn wire_features_and_sign_in_ops_match_node() {
        let all = advertised_features();
        let desktop = features_for_client(&all, true, true);
        let tailnet_phone = features_for_client(&all, false, false);

        // `provider-sign-in` is desktop-only on tailnet; the wire/model/settled/step/usage/deepseek features go to both.
        assert!(desktop.iter().any(|f| f == "provider-sign-in"));
        assert!(!tailnet_phone.iter().any(|f| f == "provider-sign-in"));
        for shared in [
            "usable-models",
            "provider-mode-lists",
            "settled-threads-on-request",
            "step-window",
            "usage-background-refresh",
            "provider-deepseek",
        ] {
            assert!(desktop.iter().any(|f| f == shared), "desktop missing {shared}");
            assert!(tailnet_phone.iter().any(|f| f == shared), "phone missing {shared}");
        }

        let host = AskingHost::start().await;

        // Peer without `settled-threads-on-request` / `step-window` / `provider-hermes`:
        let mut desktop_peer = host.connect(&["provider-sign-in"]).await;
        let settled_refused = host
            .ask(&mut desktop_peer, json!({ "v": 1, "id": "st-0", "op": "settled-threads" }))
            .await;
        assert_eq!(settled_refused["error"]["code"], "invalid_request");

        let steps_refused = host
            .ask(&mut desktop_peer, json!({ "v": 1, "id": "es-0", "op": "earlier-steps", "threadId": "missing" }))
            .await;
        assert_eq!(steps_refused["error"]["code"], "invalid_request");

        // `hermes-sign-out` without `provider-hermes` is forbidden; with it, returns unavailable when hermes is absent.
        let hermes_forbidden = host
            .ask(&mut desktop_peer, json!({ "v": 1, "id": "hs-0", "op": "hermes-sign-out" }))
            .await;
        assert_eq!(hermes_forbidden["error"]["code"], "forbidden");

        let mut full_peer = host
            .connect(&[
                "provider-sign-in",
                "provider-hermes",
                "settled-threads-on-request",
                "step-window",
                "usage-background-refresh",
            ])
            .await;

        let devin_start = host
            .ask(&mut full_peer, json!({ "v": 1, "id": "si-1", "op": "sign-in-start", "provider": "devin" }))
            .await;
        assert_eq!(devin_start["error"]["code"], "unavailable");

        let read_none = host
            .ask(&mut full_peer, json!({ "v": 1, "id": "si-2", "op": "sign-in-read", "signInId": "11111111-1111-4111-8111-111111111111" }))
            .await;
        assert_eq!(read_none["ok"], true);
        assert!(read_none["result"].is_null());

        let code_ended = host
            .ask(&mut full_peer, json!({ "v": 1, "id": "si-3", "op": "sign-in-code", "signInId": "11111111-1111-4111-8111-111111111111", "code": "abc" }))
            .await;
        assert_eq!(code_ended["error"]["code"], "unavailable");

        let cancel_ok = host
            .ask(&mut full_peer, json!({ "v": 1, "id": "si-4", "op": "sign-in-cancel", "signInId": "11111111-1111-4111-8111-111111111111" }))
            .await;
        assert_eq!(cancel_ok["ok"], true);
        assert!(cancel_ok["result"].is_null());

        let settled_ok = host
            .ask(&mut full_peer, json!({ "v": 1, "id": "st-1", "op": "settled-threads" }))
            .await;
        assert_eq!(settled_ok["ok"], true);
        assert_eq!(settled_ok["result"], json!({ "threads": [], "next": null }));

        let steps_missing = host
            .ask(&mut full_peer, json!({ "v": 1, "id": "es-1", "op": "earlier-steps", "threadId": "missing" }))
            .await;
        assert_eq!(steps_missing["ok"], true);
        assert!(steps_missing["result"].is_null());

        // `usage-refresh` accepts only `background: true` and rejects `false` / non-boolean (N4).
        let usage_bad = host
            .ask(&mut full_peer, json!({ "v": 1, "id": "ur-0", "op": "usage-refresh", "background": "yes" }))
            .await;
        assert_eq!(usage_bad["error"]["code"], "invalid_request");
        let usage_false = host
            .ask(&mut full_peer, json!({ "v": 1, "id": "ur-false", "op": "usage-refresh", "background": false }))
            .await;
        assert_eq!(usage_false["error"]["code"], "invalid_request");
        let usage_ok = host
            .ask(&mut full_peer, json!({ "v": 1, "id": "ur-1", "op": "usage-refresh", "providerIds": [], "background": true }))
            .await;
        assert_eq!(usage_ok["ok"], true);

        // `settled-threads` refuses `limit > 50`, `limit == 0`, and `after`/`query` > 200 chars (N4).
        let over_200 = "a".repeat(201);
        for (req_id, bad) in [
            ("st-lim-0", json!({ "v": 1, "id": "st-lim-0", "op": "settled-threads", "limit": 0 })),
            ("st-lim-51", json!({ "v": 1, "id": "st-lim-51", "op": "settled-threads", "limit": 51 })),
            ("st-after", json!({ "v": 1, "id": "st-after", "op": "settled-threads", "after": over_200 })),
            ("st-query", json!({ "v": 1, "id": "st-query", "op": "settled-threads", "query": over_200 })),
        ] {
            let res = host.ask(&mut full_peer, bad).await;
            assert_eq!(res["error"]["code"], "invalid_request", "{req_id}: {res}");
        }

        // `sign-in-start` accepts all provider IDs including `deepseek` and `pi` (N2):
        // `pi` returns `unavailable` with terminal hint; `deepseek` returns `forbidden` unless
        // `provider-deepseek` was accepted, in which case it returns `unavailable` with terminal hint.
        let pi_start = host
            .ask(&mut full_peer, json!({ "v": 1, "id": "si-pi", "op": "sign-in-start", "provider": "pi" }))
            .await;
        assert_eq!(pi_start["error"]["code"], "unavailable");
        assert!(pi_start["error"]["message"].as_str().unwrap().contains("terminal"));

        let ds_forbidden = host
            .ask(&mut full_peer, json!({ "v": 1, "id": "si-ds-0", "op": "sign-in-start", "provider": "deepseek" }))
            .await;
        assert_eq!(ds_forbidden["error"]["code"], "forbidden");

        let mut ds_peer = host
            .connect(&["provider-sign-in", "provider-deepseek"])
            .await;
        let ds_start = host
            .ask(&mut ds_peer, json!({ "v": 1, "id": "si-ds-1", "op": "sign-in-start", "provider": "deepseek" }))
            .await;
        assert_eq!(ds_start["error"]["code"], "unavailable");
        assert!(ds_start["error"]["message"].as_str().unwrap().contains("DeepSeek signs in from a terminal"));

        host.server.close().await;
    }

    #[tokio::test]
    async fn sign_in_start_does_not_block_socket_loop_and_hermes_sign_out_keeps_connection() {
        // N5: `why_not_connected` inspects provider row connection + error, fallback, and ChatGPT models.
        let connected_shell = json!({
            "host": {
                "providers": [{ "id": "codex", "connection": "connected" }],
                "models": [{ "id": "openai-codex/gpt-5", "providerId": "hermes" }]
            }
        });
        assert_eq!(why_not_connected(&connected_shell, "codex"), None);
        assert!(has_hermes_chatgpt_models(&connected_shell));

        let row_err_shell = json!({
            "host": {
                "providers": [{ "id": "codex", "connection": "error", "error": "Not signed in." }],
                "models": [{ "id": "own-local/llama", "providerId": "hermes" }]
            }
        });
        assert_eq!(
            why_not_connected(&row_err_shell, "codex").as_deref(),
            Some("Not signed in.")
        );
        assert!(!has_hermes_chatgpt_models(&row_err_shell));

        let fallback_shell = json!({
            "host": { "providers": [{ "id": "codex", "connection": "disconnected" }] }
        });
        assert_eq!(
            why_not_connected(&fallback_shell, "codex").as_deref(),
            Some("It did not confirm the connection.")
        );

        // L4: `refresh_hermes_after_sign_out` keeps Hermes connected and never persists it turned off.
        let dir = tempfile::tempdir().unwrap();
        let hermes = Arc::new(sotto_core::MockProviderAdapter::new("hermes"));
        let mut providers: BTreeMap<String, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("hermes".into(), hermes);

        // L5: A slow `sign-in-start` must not block `ping` on the same WebSocket connection.
        struct SlowSignInBackend {
            started: Arc<tokio::sync::Notify>,
            release: Arc<tokio::sync::Notify>,
        }
        impl sotto_core::provider_sign_in::SignInBackend for SlowSignInBackend {
            fn resolve_command(
                &self,
                _provider: &str,
            ) -> sotto_core::provider_sign_in::BoxFuture<'_, Option<sotto_core::provider_sign_in::SignInCommand>> {
                let started = Arc::clone(&self.started);
                let release = Arc::clone(&self.release);
                Box::pin(async move {
                    started.notify_one();
                    release.notified().await;
                    None
                })
            }
            fn resolve_hermes_logout(
                &self,
            ) -> sotto_core::provider_sign_in::BoxFuture<'_, Option<sotto_core::provider_sign_in::SignInCommand>> {
                Box::pin(async { None })
            }
            fn connect_provider(
                &self,
                _provider: &str,
                _client_id: &str,
            ) -> sotto_core::provider_sign_in::BoxFuture<'_, Option<String>> {
                Box::pin(async { None })
            }
            fn on_hermes_signed_out(
                &self,
            ) -> sotto_core::provider_sign_in::BoxFuture<'_, ()> {
                Box::pin(async {})
            }
        }

        let started = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let slow_sign_ins = Arc::new(sotto_core::provider_sign_in::ProviderSignIns::new(Arc::new(
            SlowSignInBackend {
                started: Arc::clone(&started),
                release: Arc::clone(&release),
            },
        )));
        let server = RunningServer::start_with_sign_ins(
            ServerConfig {
                data_directory: dir.path().to_path_buf(),
                host_id: "00000000-0000-4000-8000-000000000099".into(),
                port: 0,
                sotto_version: "0.1.0".into(),
                started_by: None,
                credentials: HostCredentials::open(dir.path(), None).unwrap(),
                providers,
                tailscale: None,
                phone_retry_interval: None,
            },
            slow_sign_ins,
        )
        .await
        .unwrap();

        // Connect Hermes and verify `refresh_hermes_after_sign_out` leaves it connected & not turned off.
        let ctx = ClientContext {
            client_id: "test-client".into(),
            user: "Test".into(),
            may_answer: true,
        };
        let connect_map = json!({ "type": "connect", "provider": "hermes" })
            .as_object()
            .cloned()
            .unwrap();
        let before = server
            .state
            .coordinator
            .run_command(ctx, connect_map)
            .await
            .unwrap();
        assert!(provider_is_connected(&before, "hermes"));
        refresh_hermes_after_sign_out(&server.state.coordinator).await;
        let after = server.state.coordinator.shell(false).await.unwrap();
        assert!(
            provider_is_connected(&after, "hermes"),
            "Hermes must stay connected after ChatGPT sign-out: {after}"
        );
        let turned_off = after["configuration"]["disconnectedProviders"]
            .as_array()
            .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some("hermes")));
        assert!(!turned_off, "Hermes sign-out must not persist Hermes turned off");

        // Open a WebSocket, send slow `sign-in-start`, verify `ping` replies immediately while in flight.
        let port = server.state.port;
        let code = server.state.pairing.lock().unwrap().issue_pairing_code().code;
        let client_id = server
            .state
            .pairing
            .lock()
            .unwrap()
            .redeem_pairing_code(&code, "Test Desktop")
            .unwrap()
            .client_id;
        let session = server
            .state
            .pairing
            .lock()
            .unwrap()
            .issue_session(&client_id)
            .unwrap()
            .session;
        let mut ws = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let upgrade = format!(
            "GET /v1/socket HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer {session}\r\n\r\n"
        );
        ws.write_all(upgrade.as_bytes()).await.unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            let mut b = [0u8; 1];
            ws.read_exact(&mut b).await.unwrap();
            head.push(b[0]);
        }
        assert!(String::from_utf8_lossy(&head).starts_with("HTTP/1.1 101 "));

        let hello = json!({ "v": 1, "id": "h-1", "op": "hello", "accepts": ["provider-sign-in"] }).to_string();
        send_masked_ws_frame(&mut ws, 0x01, hello.as_bytes()).await;
        let (op, payload) = tokio::time::timeout(Duration::from_secs(5), read_server_ws_frame(&mut ws))
            .await
            .expect("hello timed out");
        assert_eq!(op, 0x01);
        let hello_reply: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(hello_reply["id"], "h-1");

        let start_msg = json!({ "v": 1, "id": "si-slow", "op": "sign-in-start", "provider": "codex" }).to_string();
        send_masked_ws_frame(&mut ws, 0x01, start_msg.as_bytes()).await;
        tokio::time::timeout(Duration::from_secs(2), started.notified())
            .await
            .expect("sign-in-start should begin executing");

        let ping_msg = json!({ "v": 1, "id": "ping-1", "op": "ping" }).to_string();
        send_masked_ws_frame(&mut ws, 0x01, ping_msg.as_bytes()).await;
        let ping_reply: Value = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let (frame_op, frame_bytes) = read_server_ws_frame(&mut ws).await;
                if frame_op == 0x01 {
                    let parsed: Value = serde_json::from_slice(&frame_bytes).unwrap();
                    if parsed["id"] == "ping-1" {
                        return parsed;
                    }
                }
            }
        })
        .await
        .expect("ping must answer while sign-in-start is blocked");
        assert_eq!(ping_reply["ok"], true);
        assert_eq!(ping_reply["result"]["pong"], true);

        release.notify_one();
        let sign_in_reply: Value = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let (frame_op, frame_bytes) = read_server_ws_frame(&mut ws).await;
                if frame_op == 0x01 {
                    let parsed: Value = serde_json::from_slice(&frame_bytes).unwrap();
                    if parsed["id"] == "si-slow" {
                        return parsed;
                    }
                }
            }
        })
        .await
        .expect("sign-in-start should answer once released");
        assert_eq!(sign_in_reply["error"]["code"], "unavailable");

        server.close().await;
    }

    #[tokio::test]
    async fn branch_moves_gated_to_recorded_desktops_and_answers_over_ws() {
        let all = advertised_features();
        let recorded_desktop = features_for_client(&all, true, true);
        let unrecorded_loopback = features_for_client(&all, false, true);
        let tailnet_phone = features_for_client(&all, false, false);
        assert!(recorded_desktop.iter().any(|f| f == "branch-moves"));
        assert!(!unrecorded_loopback.iter().any(|f| f == "branch-moves"));
        assert!(!tailnet_phone.iter().any(|f| f == "branch-moves"));

        let host = AskingHost::start().await;
        // Before `desktop-clients.json` records this client, `branch-move` is refused as `invalid_request`.
        let mut peer = host.connect(&["branch-moves"]).await;
        let refused_unrecorded = host
            .ask(
                &mut peer,
                json!({ "v": 1, "id": "bm-0", "op": "branch-move", "request": { "action": "tips", "projectId": "missing" } }),
            )
            .await;
        assert_eq!(refused_unrecorded["error"]["code"], "invalid_request");

        // Record this client in `desktop-clients.json`; `offered_features` refreshes automatically.
        std::fs::write(
            host.server.state.data_directory.join("desktop-clients.json"),
            serde_json::to_string(&vec![host.client_id.clone()]).unwrap(),
        )
        .unwrap();

        let unknown_proj = host
            .ask(
                &mut peer,
                json!({ "v": 1, "id": "bm-1", "op": "branch-move", "request": { "action": "tips", "projectId": "missing" } }),
            )
            .await;
        assert_eq!(unknown_proj["ok"], true, "{unknown_proj}");
        assert_eq!(unknown_proj["result"]["type"], "refused");
        assert_eq!(unknown_proj["result"]["reason"], "unknown-project");

        // Unknown extra field on request is strictly refused.
        let extra_field = host
            .ask(
                &mut peer,
                json!({ "v": 1, "id": "bm-2", "op": "branch-move", "request": { "action": "tips", "projectId": "missing", "extra": 1 } }),
            )
            .await;
        assert_eq!(extra_field["error"]["code"], "invalid_request");

        host.server.close().await;
    }

    #[tokio::test]
    async fn host_plugins_gated_and_answers_over_ws() {
        let all = advertised_features();
        let recorded_desktop = features_for_client(&all, true, true);
        let unrecorded_loopback = features_for_client(&all, false, true);
        let tailnet_phone = features_for_client(&all, false, false);

        for desktop_only in [
            "plugin-meshy-spending",
            "plugin-elevenlabs-spending",
            "plugin-meshy-models",
            "plugin-elevenlabs-sounds",
        ] {
            assert!(
                recorded_desktop.iter().any(|f| f == desktop_only),
                "expected {desktop_only} for recorded desktop"
            );
            assert!(
                !unrecorded_loopback.iter().any(|f| f == desktop_only),
                "unexpected {desktop_only} for unrecorded loopback"
            );
            assert!(
                !tailnet_phone.iter().any(|f| f == desktop_only),
                "unexpected {desktop_only} for tailnet phone"
            );
        }
        // L1: unused copy/sign-in features are never advertised until Rust runs plugin tools.
        for unadvertised in [
            "plugin-account-copies",
            "plugin-mail-copies",
            "plugin-meshy-copies",
            "plugin-elevenlabs-copies",
            "plugin-github-sign-in",
        ] {
            assert!(!recorded_desktop.iter().any(|f| f == unadvertised));
            assert!(!unrecorded_loopback.iter().any(|f| f == unadvertised));
            assert!(!tailnet_phone.iter().any(|f| f == unadvertised));
        }
        assert!(recorded_desktop.iter().any(|f| f == "plugin-meshy-phone"));
        assert!(unrecorded_loopback.iter().any(|f| f == "plugin-meshy-phone"));
        assert!(tailnet_phone.iter().any(|f| f == "plugin-meshy-phone"));

        let acc_id = uuid::Uuid::new_v4().to_string();
        let stale_model_id = "model-on-deleted-thread";
        let del_thread_id = "thread-to-delete-with-stale-error";
        let seed_acc = acc_id.clone();
        let host = AskingHost::start_with_setup(move |dir| {
            std::fs::write(
                dir.join("3d-models.json"),
                serde_json::to_string(&json!({
                    "version": 1,
                    "models": [{
                        "id": stale_model_id,
                        "threadId": del_thread_id,
                        "accountId": seed_acc,
                        "name": "Cube",
                        "source": { "kind": "words", "words": "a cube" },
                        "root": dir.to_string_lossy(),
                        "folder": dir.to_string_lossy(),
                        "formats": ["glb"],
                        "state": "done",
                        "credits": 30,
                        "askedAt": "2026-11-28T10:00:00.000Z",
                        "files": [],
                        "job": {}
                    }]
                }))
                .unwrap(),
            )
            .unwrap();
        })
        .await;
        // Connect without `plugin-elevenlabs-sounds` first, and before recording desktop.
        let mut peer = host
            .connect(&[
                "plugin-meshy-spending",
                "plugin-elevenlabs-spending",
                "plugin-meshy-models",
            ])
            .await;

        // Unrecorded client is refused for desktop-only plugin ops.
        let unrec = host
            .ask(&mut peer, json!({ "v": 1, "id": "p-0", "op": "plugin-meshy-spending", "reports": [] }))
            .await;
        assert_eq!(unrec["error"]["code"], "invalid_request");

        // Record this client in `desktop-clients.json` (late recording!).
        std::fs::write(
            host.server.state.data_directory.join("desktop-clients.json"),
            serde_json::to_string(&vec![host.client_id.clone()]).unwrap(),
        )
        .unwrap();

        // L1: copy & GitHub sign-in ops stay gated off (`invalid_request`) until Rust runs plugin tools.
        let copy_res = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "p-1",
                    "op": "plugin-account-copy",
                    "copy": {
                        "account": {
                            "id": acc_id,
                            "plugin": "vercel",
                            "name": "Probe",
                            "savedAt": "2026-11-28T10:00:00.000Z",
                            "signedInAs": null,
                            "on": true,
                            "projects": null
                        },
                        "secret": "probe-secret"
                    }
                }),
            )
            .await;
        assert_eq!(copy_res["error"]["code"], "invalid_request", "{copy_res}");

        let copies_res = host
            .ask(&mut peer, json!({ "v": 1, "id": "p-3", "op": "plugin-account-copies" }))
            .await;
        assert_eq!(copies_res["error"]["code"], "invalid_request", "{copies_res}");

        let remove_res = host
            .ask(
                &mut peer,
                json!({ "v": 1, "id": "p-4", "op": "plugin-account-copy-remove", "accountId": acc_id }),
            )
            .await;
        assert_eq!(remove_res["error"]["code"], "invalid_request", "{remove_res}");

        let gh_res = host
            .ask(&mut peer, json!({ "v": 1, "id": "p-15", "op": "plugin-github-sign-in" }))
            .await;
        assert_eq!(gh_res["error"]["code"], "invalid_request", "{gh_res}");

        let meshy_spend = host
            .ask(&mut peer, json!({ "v": 1, "id": "p-5", "op": "plugin-meshy-spending", "reports": [] }))
            .await;
        assert_eq!(meshy_spend["ok"], true, "{meshy_spend}");
        assert_eq!(meshy_spend["result"], json!([]));

        let el_spend = host
            .ask(&mut peer, json!({ "v": 1, "id": "p-6", "op": "plugin-elevenlabs-spending", "reports": [] }))
            .await;
        assert_eq!(el_spend["ok"], true, "{el_spend}");
        assert_eq!(el_spend["result"], json!([]));

        let models_list = host
            .ask(&mut peer, json!({ "v": 1, "id": "p-7", "op": "plugin-meshy-models", "request": {} }))
            .await;
        assert_eq!(models_list["ok"], true, "{models_list}");
        assert_eq!(models_list["result"].as_array().unwrap().len(), 1);
        assert_eq!(models_list["result"][0]["id"], stale_model_id);

        let model_one = host
            .ask(&mut peer, json!({ "v": 1, "id": "p-8", "op": "plugin-meshy-model", "request": { "id": "missing" } }))
            .await;
        assert_eq!(model_one["ok"], true, "{model_one}");
        assert_eq!(model_one["result"], Value::Null);

        let model_bytes = host
            .ask(&mut peer, json!({ "v": 1, "id": "p-9", "op": "plugin-meshy-model-bytes", "request": { "id": "missing", "part": "model", "offset": 0 } }))
            .await;
        assert_eq!(model_bytes["ok"], true, "{model_bytes}");
        assert_eq!(model_bytes["result"], Value::Null);

        // Desktop cannot ask for `usdz` part.
        let desktop_usdz = host
            .ask(&mut peer, json!({ "v": 1, "id": "p-10", "op": "plugin-meshy-model-bytes", "request": { "id": "missing", "part": "usdz", "offset": 0 } }))
            .await;
        assert_eq!(desktop_usdz["error"]["code"], "invalid_request");

        let model_remove = host
            .ask(&mut peer, json!({ "v": 1, "id": "p-11", "op": "plugin-meshy-model-remove", "request": { "id": "missing" } }))
            .await;
        assert_eq!(model_remove["ok"], true, "{model_remove}");
        assert_eq!(model_remove["result"], json!("no-record"));

        // `plugin-elevenlabs-sound` is refused when hello did not accept `plugin-elevenlabs-sounds`!
        let sound_unasked = host
            .ask(&mut peer, json!({ "v": 1, "id": "p-12", "op": "plugin-elevenlabs-sound", "request": { "id": "missing" } }))
            .await;
        assert_eq!(sound_unasked["error"]["code"], "invalid_request");

        // Reconnect accepting `plugin-elevenlabs-sounds`: sound view + bytes now succeed.
        let mut sound_peer = host.connect(&["plugin-elevenlabs-sounds"]).await;
        let sound_ok = host
            .ask(&mut sound_peer, json!({ "v": 1, "id": "p-13", "op": "plugin-elevenlabs-sound", "request": { "id": "missing" } }))
            .await;
        assert_eq!(sound_ok["ok"], true, "{sound_ok}");
        assert_eq!(sound_ok["result"], Value::Null);
        let sound_bytes_ok = host
            .ask(&mut sound_peer, json!({ "v": 1, "id": "p-14", "op": "plugin-elevenlabs-sound-bytes", "request": { "id": "missing", "offset": 0 } }))
            .await;
        assert_eq!(sound_bytes_ok["ok"], true, "{sound_bytes_ok}");
        assert_eq!(sound_bytes_ok["result"], Value::Null);

        // L2: delete-thread forgets plugin records even when coordinator.error carries a stale refusal.
        // Verify seeded model is initially visible via `plugin-meshy-model`.
        let before_del = host
            .ask(&mut peer, json!({ "v": 1, "id": "p-16", "op": "plugin-meshy-model", "request": { "id": stale_model_id } }))
            .await;
        assert_eq!(before_del["result"]["id"], stale_model_id);
        // Create an idle thread without an open question, settle it, trigger stale `recover-draft` error, then delete.
        let shell_now = host
            .ask(&mut peer, json!({ "v": 1, "id": "p-16b", "op": "shell" }))
            .await;
        let project_id = shell_now["result"]["host"]["projects"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        host.server
            .state
            .memory
            .lock()
            .unwrap()
            .set_remote_answers(&host.client_id, true, "test")
            .unwrap();
        let created = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "p-16c",
                    "op": "command",
                    "command": {
                        "type": "create-thread",
                        "threadId": del_thread_id,
                        "projectId": project_id,
                        "title": "To Delete",
                        "modelId": "native:codex:model:fixture-model",
                        "workingCopy": "shared"
                    }
                }),
            )
            .await;
        assert_eq!(created["ok"], true, "{created}");
        let _ = host
            .ask(
                &mut peer,
                json!({ "v": 1, "id": "p-17", "op": "command", "command": { "type": "settle-thread", "threadId": del_thread_id } }),
            )
            .await;
        let stale_err = host
            .ask(
                &mut peer,
                json!({ "v": 1, "id": "p-18", "op": "command", "command": { "type": "recover-draft", "threadId": del_thread_id } }),
            )
            .await;
        assert!(
            stale_err["result"]["error"].as_str().is_some_and(|e| !e.is_empty()),
            "expected stale error from recover-draft: {stale_err}"
        );
        let del = host
            .ask(
                &mut peer,
                json!({ "v": 1, "id": "p-19", "op": "command", "command": { "type": "delete-thread", "threadId": del_thread_id } }),
            )
            .await;
        assert_eq!(del["ok"], true, "{del}");
        // Confirm the stale error is STILL present in the shell even though the thread was erased!
        assert!(
            del["result"]["error"].as_str().is_some_and(|e| !e.is_empty()),
            "expected stale error to still sit on delete-thread shell: {del}"
        );
        // Wait briefly for the spawned `forget_threads` task to complete and confirm model record is gone.
        let mut forgotten = false;
        for _ in 0..40 {
            let after_del = host
                .ask(&mut peer, json!({ "v": 1, "id": "p-20", "op": "plugin-meshy-model", "request": { "id": stale_model_id } }))
                .await;
            if after_del["result"].is_null() {
                forgotten = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(forgotten, "delete-thread must forget plugin records even with a stale shell error");

        host.server.close().await;
    }

    #[tokio::test]
    async fn thread_moves_gated_and_exercises_start_keep_and_source_lifecycle_over_ws() {
        let all = advertised_features();
        let recorded_desktop = features_for_client(&all, true, true);
        let unrecorded_loopback = features_for_client(&all, false, true);
        let tailnet_phone = features_for_client(&all, false, false);
        for feat in ["thread-move", "thread-move-keep", "thread-move-source"] {
            assert!(
                recorded_desktop.iter().any(|f| f == feat),
                "expected {feat} for recorded desktop"
            );
            assert!(
                !unrecorded_loopback.iter().any(|f| f == feat),
                "unexpected {feat} for unrecorded loopback"
            );
            assert!(
                !tailnet_phone.iter().any(|f| f == feat),
                "unexpected {feat} for tailnet phone"
            );
        }

        // Create a real Git repo in a temp dir for moved-branch worktree creation.
        let repo_dir = tempfile::tempdir().unwrap();
        let git_run = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(args)
                .current_dir(repo_dir.path())
                .output()
                .expect("git invocation");
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        git_run(&["init"]);
        git_run(&["config", "user.email", "test@sotto.local"]);
        git_run(&["config", "user.name", "Sotto Test"]);
        std::fs::write(repo_dir.path().join("README.md"), "hello\n").unwrap();
        git_run(&["add", "README.md"]);
        git_run(&["commit", "-m", "Initial commit"]);
        let head_sha = git_run(&["rev-parse", "HEAD"]);

        let move_start_id = "11111111-1111-4111-8111-111111111111";
        let move_keep_id = "22222222-2222-4222-8222-222222222222";
        let move_src_settle_id = "33333333-3333-4333-8333-333333333333";
        let move_src_release_id = "44444444-4444-4444-8444-444444444444";
        let src_host_id = "55555555-5555-4555-8555-555555555555";
        let incoming_ref = format!("refs/sotto/incoming/{move_start_id}/feat/moved-work");
        git_run(&["update-ref", &incoming_ref, &head_sha]);

        let host = AskingHost::start().await;

        // Before `desktop-clients.json` records this client, `thread-move` is refused as `invalid_request`.
        let mut peer = host.connect(&["thread-move", "thread-move-keep", "thread-move-source"]).await;
        let refused_unrecorded = host
            .ask(
                &mut peer,
                json!({ "v": 1, "id": "tm-0", "op": "thread-move", "request": { "action": "keep", "moveId": move_keep_id } }),
            )
            .await;
        assert_eq!(refused_unrecorded["error"]["code"], "invalid_request");

        // Record this client in `desktop-clients.json`.
        std::fs::write(
            host.server.state.data_directory.join("desktop-clients.json"),
            serde_json::to_string(&vec![host.client_id.clone()]).unwrap(),
        )
        .unwrap();

        // Add the Git repo as a project on the host.
        let add_proj = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "tm-proj",
                    "op": "command",
                    "command": {
                        "type": "create-project",
                        "title": "Move Repo",
                        "path": repo_dir.path().to_string_lossy(),
                        "useExisting": true
                    }
                }),
            )
            .await;
        assert_eq!(add_proj["ok"], true, "{add_proj}");
        let project_id = add_proj["result"]["host"]["projects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["title"] == "Move Repo")
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // `keep` on a never-started move fences it so a later `start` is refused with `kept`.
        let kept_unstarted = host
            .ask(
                &mut peer,
                json!({ "v": 1, "id": "tm-keep-0", "op": "thread-move", "request": { "action": "keep", "moveId": move_keep_id } }),
            )
            .await;
        assert_eq!(kept_unstarted["ok"], true, "{kept_unstarted}");
        assert_eq!(kept_unstarted["result"], json!({ "type": "kept", "moveId": move_keep_id, "made": false }));

        let handover_prefix = format!(
            "{} Context.\n\n[End of the handover. Sotto’s facts about the move follow.]\n\n",
            sotto_core::thread_starts::HANDOVER_LEAD
        );
        let (prefix_len, prefix_digest) =
            sotto_core::thread_moves::handover_prefix_proof(&handover_prefix);
        let full_prompt = format!("{handover_prefix}Pick up the work.");
        let handover_obj = json!({
            "prefixLength": prefix_len,
            "prefixDigest": prefix_digest,
            "counts": {
                "total": 2, "carried": 2, "tooLong": 0, "notCarried": 0,
                "images": 0, "files": 0, "visuals": 0, "toolRecords": 0,
                "historyKept": true, "answered": true
            }
        });

        let start_after_keep = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "tm-start-kept",
                    "op": "thread-move",
                    "request": {
                        "action": "start",
                        "moveId": move_keep_id,
                        "projectId": project_id,
                        "title": "Kept move",
                        "modelId": "native:codex:model:fixture-model",
                        "from": { "threadId": "src-0", "provider": "codex", "hostId": src_host_id },
                        "prompt": full_prompt,
                        "handover": handover_obj
                    }
                }),
            )
            .await;
        assert_eq!(start_after_keep["ok"], true, "{start_after_keep}");
        assert_eq!(start_after_keep["result"]["type"], "refused");
        assert_eq!(start_after_keep["result"]["reason"], "kept");

        // `start` without `may_answer` caps `full-access` down to `approval-required`, makes an
        // independent worktree from the incoming ref, links `continuedFrom`, and sends the prompt.
        let start_req = json!({
            "action": "start",
            "moveId": move_start_id,
            "projectId": project_id,
            "title": "Moved work",
            "titleSource": "user",
            "modelId": "native:codex:model:fixture-model",
            "runtimeMode": "full-access",
            "from": { "threadId": "src-remote-1", "provider": "codex", "hostId": src_host_id },
            "prompt": full_prompt,
            "handover": handover_obj
        });
        let started = host
            .ask(&mut peer, json!({ "v": 1, "id": "tm-start-1", "op": "thread-move", "request": start_req }))
            .await;
        assert_eq!(started["ok"], true, "{started}");
        assert_eq!(started["result"]["type"], "started", "{started}");
        assert_eq!(started["result"]["moveId"], move_start_id);
        assert_eq!(started["result"]["sent"], true);
        let moved_thread_id = started["result"]["threadId"].as_str().unwrap().to_string();

        // Retry with same `moveId` and identical identity answers the SAME threadId.
        let started_again = host
            .ask(&mut peer, json!({ "v": 1, "id": "tm-start-2", "op": "thread-move", "request": start_req }))
            .await;
        assert_eq!(started_again["result"]["threadId"], moved_thread_id);

        // Retry with same `moveId` and a different source thread returns `move-differs`.
        let mut differs_req = start_req.clone();
        differs_req["from"]["threadId"] = json!("src-remote-other");
        let differs = host
            .ask(&mut peer, json!({ "v": 1, "id": "tm-start-diff", "op": "thread-move", "request": differs_req }))
            .await;
        assert_eq!(differs["result"]["type"], "refused");
        assert_eq!(differs["result"]["reason"], "move-differs");

        // Verify the created thread has `continuedFrom`, independent worktree on `feat/moved-work`,
        // and splits the handover prefix off its echoed user message in detail!
        let shell_after = host
            .ask(&mut peer, json!({ "v": 1, "id": "tm-shell", "op": "shell" }))
            .await;
        let moved_thread = shell_after["result"]["host"]["threads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == moved_thread_id)
            .expect("moved thread in shell");
        assert_eq!(moved_thread["continuedFrom"]["threadId"], "src-remote-1");
        assert_eq!(moved_thread["continuedFrom"]["host"], src_host_id);
        assert_eq!(moved_thread["worktree"]["mode"], "independent");
        assert_eq!(moved_thread["worktree"]["branch"], "feat/moved-work");
        assert_eq!(moved_thread["worktree"]["incomingRef"], incoming_ref);

        let detail = host
            .ask(&mut peer, json!({ "v": 1, "id": "tm-detail", "op": "detail", "threadId": moved_thread_id }))
            .await;
        let first_user = detail["result"]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["role"] == "user")
            .expect("user message in moved thread");
        assert_eq!(first_user["text"], "Pick up the work.");
        assert!(first_user["handover"]["text"].as_str().is_some());

        // While the first turn is still running, `hold` refuses with the exact running-turn words.
        let held_running = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "tm-hold-running",
                    "op": "thread-move",
                    "request": { "action": "hold", "moveId": move_src_release_id, "threadId": moved_thread_id, "machine": "forge" }
                }),
            )
            .await;
        assert_eq!(held_running["result"]["type"], "refused");
        assert_eq!(held_running["result"]["reason"], "not-movable");
        assert_eq!(
            held_running["result"]["message"],
            sotto_core::thread_moves::WORD_RUNNING
        );

        // Stop the running turn, then run the full `hold` -> `handover` -> `release` lifecycle.
        let stopped_turn = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "tm-interrupt",
                    "op": "command",
                    "command": { "type": "interrupt", "threadId": moved_thread_id }
                }),
            )
            .await;
        assert_eq!(stopped_turn["ok"], true, "{stopped_turn}");

        let held = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "tm-hold-1",
                    "op": "thread-move",
                    "request": { "action": "hold", "moveId": move_src_release_id, "threadId": moved_thread_id, "machine": "forge" }
                }),
            )
            .await;
        assert_eq!(held["ok"], true, "{held}");
        assert_eq!(held["result"], json!({ "type": "held", "moveId": move_src_release_id }));

        // While fenced, `manual-send` to `moved_thread_id` is refused with the fence's exact sentence!
        let fenced_send = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "tm-fenced-send",
                    "op": "command",
                    "command": { "type": "manual-send", "threadId": moved_thread_id, "text": "hello while moving" }
                }),
            )
            .await;
        assert_eq!(
            fenced_send["result"]["error"],
            "This thread is moving to forge. It takes no sends here while it moves."
        );

        // `handover` returns the thread's handover, stripping the prior `continuedFrom` handover prefix!
        let ho = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "tm-ho-1",
                    "op": "thread-move",
                    "request": { "action": "handover", "moveId": move_src_release_id }
                }),
            )
            .await;
        assert_eq!(ho["ok"], true, "{ho}");
        assert_eq!(ho["result"]["type"], "handover", "{ho}");
        assert!(ho["result"]["text"].as_str().unwrap().contains("Pick up the work."));
        assert!(!ho["result"]["text"].as_str().unwrap().contains("Sotto’s facts about the move follow"));

        // `release` lifts the fence and releases `keeps_worktree`.
        let released = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "tm-rel-1",
                    "op": "thread-move",
                    "request": { "action": "release", "moveId": move_src_release_id }
                }),
            )
            .await;
        assert_eq!(released["result"], json!({ "type": "done", "moveId": move_src_release_id }));
        assert!(!host.server.state.thread_moves.sources().unwrap().keeps_worktree(&moved_thread_id));

        // Now `hold` -> `settle` links `continuedIn`, settles the source, lifts the fence, and keeps its worktree!
        let held2 = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "tm-hold-2",
                    "op": "thread-move",
                    "request": { "action": "hold", "moveId": move_src_settle_id, "threadId": moved_thread_id, "machine": "forge" }
                }),
            )
            .await;
        assert_eq!(held2["result"], json!({ "type": "held", "moveId": move_src_settle_id }));

        let settled = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "tm-settle-2",
                    "op": "thread-move",
                    "request": {
                        "action": "settle",
                        "moveId": move_src_settle_id,
                        "link": {
                            "threadId": "dst-thread-9",
                            "provider": "codex",
                            "hostId": src_host_id,
                            "at": "2026-11-28T12:00:00.000Z"
                        }
                    }
                }),
            )
            .await;
        assert_eq!(settled["result"], json!({ "type": "done", "moveId": move_src_settle_id }));
        assert!(host.server.state.thread_moves.sources().unwrap().keeps_worktree(&moved_thread_id));

        let shell_settled = host
            .ask(&mut peer, json!({ "v": 1, "id": "tm-shell-settled", "op": "shell" }))
            .await;
        let settled_thread = shell_settled["result"]["host"]["threads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == moved_thread_id)
            .unwrap();
        assert!(settled_thread["workspaceSettledAt"].as_str().is_some());
        assert_eq!(settled_thread["continuedIn"][0]["threadId"], "dst-thread-9");
        assert_eq!(settled_thread["continuedIn"][0]["host"], src_host_id);

        // `keep` on the already-started move returns `made: true`.
        let kept_made = host
            .ask(
                &mut peer,
                json!({ "v": 1, "id": "tm-keep-made", "op": "thread-move", "request": { "action": "keep", "moveId": move_start_id } }),
            )
            .await;
        assert_eq!(kept_made["result"], json!({ "type": "kept", "moveId": move_start_id, "made": true }));

        // Unsupported `reasoningEffort` fails `create-thread` validation and cleans up the move record.
        let bad_effort_id = "66666666-6666-4666-8666-666666666666";
        let bad_effort_ref = format!("refs/sotto/incoming/{bad_effort_id}/feat/bad-effort");
        git_run(&["update-ref", &bad_effort_ref, &head_sha]);
        let mut bad_effort_req = start_req.clone();
        bad_effort_req["moveId"] = json!(bad_effort_id);
        bad_effort_req["reasoningEffort"] = json!("nonexistent-effort");
        let bad_effort = host
            .ask(&mut peer, json!({ "v": 1, "id": "tm-bad-effort", "op": "thread-move", "request": bad_effort_req }))
            .await;
        assert_eq!(bad_effort["result"]["type"], "refused");
        assert_eq!(bad_effort["result"]["reason"], "failed");

        // Uppercase UUID accepted on `keep` (matching `branchMoveIdSchema = z.uuid()`).
        let upper_keep = host
            .ask(
                &mut peer,
                json!({
                    "v": 1,
                    "id": "tm-upper-keep",
                    "op": "thread-move",
                    "request": { "action": "keep", "moveId": "77777777-7777-4777-8777-77777777777A" }
                }),
            )
            .await;
        assert_eq!(upper_keep["ok"], true, "{upper_keep}");
        assert_eq!(upper_keep["result"]["type"], "kept");

        host.server.close().await;
    }
}
