//! Thread moves over the host socket (`thread-move`, `thread-move-source`, `thread-move-keep`,
//! ADR-0105 decision 7, #1178), porting `src/shared/threadMoves.ts`,
//! `src/shared/newThreadDefaults.ts`, `src/shared/modelCatalog.ts`, `src/main/agents/sendOutcome.ts`,
//! and `src/main/agents/threadMovesHost.ts`.
//!
//! A desktop moves a thread to another machine by landing its branch via `branch-move` first, then
//! asking `thread-move` (`start`) to make the new thread in an independent worktree from that
//! incoming ref, link it back (`continuedFrom`), and send its first prompt. `thread-move-keep`
//! (`keep`) calls a move off and stops/settles any thread made for it. `thread-move-source`
//! (`hold`, `handover`, `settle`, `release`) holds and fences one of this machine's own threads
//! while it moves away.
//!
//! No prompt text or handover words are ever persisted or logged. A corrupt or unreadable move
//! record file (`thread-moves.json` or `thread-moves-held.json`) is never treated as empty:
//! requests return `unreadable` and nothing is overwritten.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};

use chrono::DateTime;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::branch_moves::{is_valid_sha256, is_valid_uuid};
use crate::coordinator::{CoordinatorHandle, HoldThreadOutcome, MoveGuard};
use crate::thread_starts::HandoverCounts;
use crate::workspace::{
    now_iso, parse_public_provider_entity_id, public_provider_entity_id, write_atomic_json,
    AgentModel, AgentThread, ALL_PROVIDER_IDS,
};

/// Maximum UTF-16 length of a prompt or handover (`AGENT_TEXT_MAX`).
pub const AGENT_TEXT_MAX: usize = 100_000;
/// Maximum move records retained in `thread-moves.json` (`HOST_THREAD_MOVES_MAX`).
pub const HOST_THREAD_MOVES_MAX: usize = 10_000;
/// Maximum finished held moves retained beside currently held ones (`HELD_FINISHED_KEPT`).
const HELD_FINISHED_KEPT: usize = 1_000;
/// Maximum entries in `thread-moves-held.json` (`kept`).
const HELD_KEPT_MAX: usize = 100_000;
/// Maximum delegation tree depth scanned for working children (`DELEGATION_LEVELS_MAX`).
const DELEGATION_LEVELS_MAX: usize = 2;

const RUNTIME_MODE_ORDER: &[&str] = &[
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
];

// Exact user-facing sentences shared with Node (`HOST_THREAD_MOVE_WORDS` & `THREAD_MOVE_WORDS`).
pub const WORD_UNKNOWN_PROJECT: &str = "That project is not on this machine. Nothing was made.";
pub const WORD_MODEL_UNAVAILABLE: &str = "That model isn’t ready on this machine. Nothing was made.";
pub const WORD_MOVE_DIFFERS: &str = "Another start already used this move. Nothing was made.";
pub const WORD_FAILED: &str = "This machine could not make the thread for this move. Nothing was made.";
pub const WORD_NOT_SENT: &str = "This machine made the thread for this move, but its first prompt did not go. It is sent again when the move is retried.";
pub const WORD_GRANT_GONE: &str = "This machine no longer lets that computer answer here, so it starts nothing that acts without asking. Nothing was sent.";
pub const WORD_FULL: &str = "This machine holds the records of 10,000 moves already, so it takes no more. Nothing was made. Move the thread to another machine.";
pub const WORD_UNREADABLE: &str = "This machine could not read its record of moves, so it starts none until it can. Nothing was made. Restart Sotto on this machine, then try again.";
pub const WORD_KEPT: &str = "This move was called off on this machine, so it starts nothing here. Nothing was made.";
pub const WORD_UNKNOWN_MOVE: &str = "This machine holds no thread for that move. Nothing changed.";
pub const WORD_SOURCE_DIFFERS: &str = "That move holds another thread on this machine. Nothing changed.";
pub const WORD_NO_HANDOVER: &str = "This machine could not read this thread’s history, so nothing was moved. Try again.";

pub const WORD_WATCHER: &str = "Watcher stays on This computer.";
pub const WORD_OWLET: &str = "An owlet stays on the computer it was made on.";
pub const WORD_DELEGATED: &str = "A delegated thread stays with the thread that delegated it.";
pub const WORD_DELEGATING: &str = "Threads this one delegated to are still working. Move it once they finish.";
pub const WORD_RUNNING: &str = "A turn is running. Move it once the turn ends, or stop it.";
pub const WORD_WAITING: &str = "This thread is waiting for your answer. Answer it, then move it.";
pub const WORD_BACKGROUND: &str = "Work this thread started is still running in the background. Move it once that finishes.";
pub const WORD_UNRESOLVED: &str = "A message to this thread is still on its way or unconfirmed. Move it once it has gone.";
pub const WORD_UNCOMMITTED: &str = "This thread has uncommitted changes. Commit them first, then move it.";
pub const WORD_NOT_ON_BRANCH: &str = "This thread isn’t on a branch. Check out a branch first, then move it.";
pub const WORD_ARCHIVED: &str = "This thread is archived. Restore it to move it.";
pub const WORD_EMPTY: &str = "Nothing to hand over: this thread has no messages yet.";
pub const WORD_GONE: &str = "This thread is no longer here.";
pub const WORD_FENCED: &str = "An earlier move of this thread is still open, and Sotto can’t read its record, so it can’t move again. Nothing was moved. Restart Sotto to try again.";

pub fn moving_words(machine: &str) -> String {
    format!("This thread is already moving to {machine}.")
}

pub fn fence_words(machine: &str) -> String {
    format!("This thread is moving to {machine}. It takes no sends here while it moves.")
}

/// Callback checked at dispatch time (ADR-0004): whether `client_id` currently holds the answers grant.
pub type MayAnswerCheck = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// Optional callback checked on `hold`: whether `thread_id` currently has open delegations on this host.
pub type OpenDelegationsCheck = Arc<dyn Fn(&str) -> bool + Send + Sync>;

// ---------------------------------------------------------------------------
// Strict wire request validation (`hostThreadMoveRequestSchema`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadMoveLink {
    pub thread_id: String,
    pub provider: String,
    pub host_id: String,
    pub at: String,
}

impl ThreadMoveLink {
    fn to_continued_in_json(&self) -> Value {
        json!({
            "threadId": self.thread_id,
            "provider": self.provider,
            "at": self.at,
            "host": self.host_id,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadMoveFrom {
    pub thread_id: String,
    pub provider: String,
    pub host_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadMoveStartHandover {
    pub prefix_length: usize,
    pub prefix_digest: String,
    pub counts: HandoverCounts,
}

impl ThreadMoveStartHandover {
    fn to_json(&self) -> Value {
        json!({
            "prefixLength": self.prefix_length,
            "prefixDigest": self.prefix_digest,
            "counts": self.counts,
        })
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct HostThreadMoveStart {
    pub move_id: String,
    pub project_id: String,
    pub title: String,
    pub title_source: Option<String>,
    pub model_id: String,
    pub reasoning_effort: Option<String>,
    pub runtime_mode: Option<String>,
    pub from: ThreadMoveFrom,
    pub prompt: String,
    pub handover: ThreadMoveStartHandover,
}

/// Redacted Debug so prompt text never reaches any log.
impl std::fmt::Debug for HostThreadMoveStart {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HostThreadMoveStart")
            .field("move_id", &self.move_id)
            .field("project_id", &self.project_id)
            .field("model_id", &self.model_id)
            .field("from", &self.from)
            .field("prompt", &"<redacted>")
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostThreadMoveSourceRequest {
    Hold {
        move_id: String,
        thread_id: String,
        machine: String,
    },
    Handover {
        move_id: String,
    },
    Settle {
        move_id: String,
        link: ThreadMoveLink,
    },
    Release {
        move_id: String,
        link: Option<ThreadMoveLink>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostThreadMoveRequest {
    Start(Box<HostThreadMoveStart>),
    Keep { move_id: String },
    Source(HostThreadMoveSourceRequest),
}

impl HostThreadMoveRequest {
    pub fn action(&self) -> &'static str {
        match self {
            Self::Start(_) => "start",
            Self::Keep { .. } => "keep",
            Self::Source(HostThreadMoveSourceRequest::Hold { .. }) => "hold",
            Self::Source(HostThreadMoveSourceRequest::Handover { .. }) => "handover",
            Self::Source(HostThreadMoveSourceRequest::Settle { .. }) => "settle",
            Self::Source(HostThreadMoveSourceRequest::Release { .. }) => "release",
        }
    }

    /// Returns the source thread ID named directly on `request` (`hold` only), matching
    /// `socketServer.ts:1996`'s `hiddenThread(peer, request.request.threadId)` check.
    pub fn thread_id(&self) -> Option<&str> {
        match self {
            Self::Source(HostThreadMoveSourceRequest::Hold { thread_id, .. }) => {
                Some(thread_id.as_str())
            }
            _ => None,
        }
    }

    /// Parses a strict `hostThreadMoveRequestSchema` JSON value.
    pub fn parse(raw: Option<&Value>) -> Option<Self> {
        let obj = raw?.as_object()?;
        let action = obj.get("action").and_then(Value::as_str)?;
        match action {
            "start" => {
                const ALLOWED: &[&str] = &[
                    "action",
                    "moveId",
                    "projectId",
                    "title",
                    "titleSource",
                    "modelId",
                    "reasoningEffort",
                    "runtimeMode",
                    "from",
                    "prompt",
                    "handover",
                ];
                if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
                    return None;
                }
                let move_id = parse_move_id(obj.get("moveId"))?;
                let project_id = parse_bounded_str(obj.get("projectId"), 1, 512)?;
                let title = parse_bounded_str(obj.get("title"), 1, 512)?;
                let title_source = match obj.get("titleSource") {
                    None => None,
                    Some(Value::String(s)) if s == "user" => Some(s.clone()),
                    Some(_) => return None,
                };
                let model_id = parse_bounded_str(obj.get("modelId"), 1, 6_144)?;
                let reasoning_effort = match obj.get("reasoningEffort") {
                    None => None,
                    Some(v) => Some(parse_bounded_str(Some(v), 1, 64)?),
                };
                let runtime_mode = match obj.get("runtimeMode") {
                    None => None,
                    Some(Value::String(s)) if RUNTIME_MODE_ORDER.contains(&s.as_str()) => {
                        Some(s.clone())
                    }
                    Some(_) => return None,
                };
                let from = parse_from(obj.get("from"))?;
                let prompt = parse_bounded_str(obj.get("prompt"), 1, AGENT_TEXT_MAX)?;
                let handover = parse_start_handover(obj.get("handover"))?;
                Some(Self::Start(Box::new(HostThreadMoveStart {
                    move_id,
                    project_id,
                    title,
                    title_source,
                    model_id,
                    reasoning_effort,
                    runtime_mode,
                    from,
                    prompt,
                    handover,
                })))
            }
            "keep" => {
                if obj.keys().any(|k| k != "action" && k != "moveId") {
                    return None;
                }
                let move_id = parse_move_id(obj.get("moveId"))?;
                Some(Self::Keep { move_id })
            }
            "hold" => {
                const ALLOWED: &[&str] = &["action", "moveId", "threadId", "machine"];
                if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
                    return None;
                }
                let move_id = parse_move_id(obj.get("moveId"))?;
                let thread_id = parse_bounded_str(obj.get("threadId"), 1, 512)?;
                let machine = parse_bounded_str(obj.get("machine"), 1, 200)?;
                Some(Self::Source(HostThreadMoveSourceRequest::Hold {
                    move_id,
                    thread_id,
                    machine,
                }))
            }
            "handover" => {
                if obj.keys().any(|k| k != "action" && k != "moveId") {
                    return None;
                }
                let move_id = parse_move_id(obj.get("moveId"))?;
                Some(Self::Source(HostThreadMoveSourceRequest::Handover {
                    move_id,
                }))
            }
            "settle" => {
                const ALLOWED: &[&str] = &["action", "moveId", "link"];
                if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
                    return None;
                }
                let move_id = parse_move_id(obj.get("moveId"))?;
                let link = parse_move_link(obj.get("link"))?;
                Some(Self::Source(HostThreadMoveSourceRequest::Settle {
                    move_id,
                    link,
                }))
            }
            "release" => {
                const ALLOWED: &[&str] = &["action", "moveId", "link"];
                if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
                    return None;
                }
                let move_id = parse_move_id(obj.get("moveId"))?;
                let link = match obj.get("link") {
                    None => None,
                    Some(v) => Some(parse_move_link(Some(v))?),
                };
                Some(Self::Source(HostThreadMoveSourceRequest::Release {
                    move_id,
                    link,
                }))
            }
            _ => None,
        }
    }
}

fn parse_move_id(val: Option<&Value>) -> Option<String> {
    let s = val.and_then(Value::as_str)?;
    is_valid_uuid(s).then(|| s.to_string())
}

fn parse_bounded_str(val: Option<&Value>, min: usize, max: usize) -> Option<String> {
    let s = val.and_then(Value::as_str)?;
    let len = s.encode_utf16().count();
    (len >= min && len <= max).then(|| s.to_string())
}

fn parse_provider(val: Option<&Value>) -> Option<String> {
    let s = val.and_then(Value::as_str)?;
    ALL_PROVIDER_IDS.contains(&s).then(|| s.to_string())
}

fn is_strict_iso_datetime_z(s: &str) -> bool {
    s.contains('T') && s.ends_with('Z') && DateTime::parse_from_rfc3339(s).is_ok()
}

fn parse_from(val: Option<&Value>) -> Option<ThreadMoveFrom> {
    let obj = val?.as_object()?;
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "threadId" | "provider" | "hostId"))
    {
        return None;
    }
    let thread_id = parse_bounded_str(obj.get("threadId"), 1, 512)?;
    let provider = parse_provider(obj.get("provider"))?;
    let host_id = obj.get("hostId").and_then(Value::as_str)?;
    if !is_valid_uuid(host_id) {
        return None;
    }
    Some(ThreadMoveFrom {
        thread_id,
        provider,
        host_id: host_id.to_string(),
    })
}

fn parse_move_link(val: Option<&Value>) -> Option<ThreadMoveLink> {
    let obj = val?.as_object()?;
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "threadId" | "provider" | "hostId" | "at"))
    {
        return None;
    }
    let thread_id = parse_bounded_str(obj.get("threadId"), 1, 512)?;
    let provider = parse_provider(obj.get("provider"))?;
    let host_id = obj.get("hostId").and_then(Value::as_str)?;
    if !is_valid_uuid(host_id) {
        return None;
    }
    let at = obj.get("at").and_then(Value::as_str)?;
    if !is_strict_iso_datetime_z(at) {
        return None;
    }
    Some(ThreadMoveLink {
        thread_id,
        provider,
        host_id: host_id.to_string(),
        at: at.to_string(),
    })
}

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn parse_non_neg_int(val: Option<&Value>) -> Option<usize> {
    let n = val?.as_u64()?;
    if n > MAX_SAFE_INTEGER {
        return None;
    }
    usize::try_from(n).ok()
}

fn parse_handover_counts(val: Option<&Value>) -> Option<HandoverCounts> {
    let obj = val?.as_object()?;
    const ALLOWED: &[&str] = &[
        "total",
        "carried",
        "tooLong",
        "notCarried",
        "images",
        "files",
        "visuals",
        "toolRecords",
        "historyKept",
        "answered",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return None;
    }
    Some(HandoverCounts {
        total: parse_non_neg_int(obj.get("total"))?,
        carried: parse_non_neg_int(obj.get("carried"))?,
        too_long: parse_non_neg_int(obj.get("tooLong"))?,
        not_carried: parse_non_neg_int(obj.get("notCarried"))?,
        images: parse_non_neg_int(obj.get("images"))?,
        files: parse_non_neg_int(obj.get("files"))?,
        visuals: parse_non_neg_int(obj.get("visuals"))?,
        tool_records: parse_non_neg_int(obj.get("toolRecords"))?,
        history_kept: obj.get("historyKept").and_then(Value::as_bool)?,
        answered: obj.get("answered").and_then(Value::as_bool)?,
    })
}

fn parse_start_handover(val: Option<&Value>) -> Option<ThreadMoveStartHandover> {
    let obj = val?.as_object()?;
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "prefixLength" | "prefixDigest" | "counts"))
    {
        return None;
    }
    let prefix_length = parse_non_neg_int(obj.get("prefixLength"))?;
    if prefix_length > AGENT_TEXT_MAX {
        return None;
    }
    let prefix_digest = obj.get("prefixDigest").and_then(Value::as_str)?;
    if !is_valid_sha256(prefix_digest) {
        return None;
    }
    let counts = parse_handover_counts(obj.get("counts"))?;
    Some(ThreadMoveStartHandover {
        prefix_length,
        prefix_digest: prefix_digest.to_string(),
        counts,
    })
}

// ---------------------------------------------------------------------------
// Model resolution, permission capping, sendOutcome, and eligibility helpers
// ---------------------------------------------------------------------------

fn base_model_id(model_id: &str) -> Option<String> {
    if let Some((provider, kind, raw)) = parse_public_provider_entity_id(model_id) {
        if provider != "claude" || kind != "model" {
            return None;
        }
        let lower = raw.to_ascii_lowercase();
        if !lower.ends_with("[1m]") || raw.len() <= 4 {
            return None;
        }
        let base = &raw[..raw.len() - 4];
        return Some(public_provider_entity_id("claude", "model", base));
    }
    if model_id.starts_with("native:") {
        return None;
    }
    let lower = model_id.to_ascii_lowercase();
    if !lower.ends_with("[1m]") || model_id.len() <= 4 {
        return None;
    }
    Some(model_id[..model_id.len() - 4].to_string())
}

/// Resolves a model ID against the catalog, mapping Claude `[1m]` variants onto their base model
/// (`resolveModel` in `src/shared/modelCatalog.ts`).
pub fn resolve_model(models: &[AgentModel], model_id: &str) -> Option<AgentModel> {
    if model_id.is_empty() {
        return None;
    }
    if let Some(exact) = models.iter().find(|m| m.id == model_id) {
        return Some(exact.clone());
    }
    let base = base_model_id(model_id)?;
    let mut entry = models.iter().find(|m| m.id == base)?.clone();
    entry.id = model_id.to_string();
    Some(entry)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedPermission {
    pub runtime_mode: Option<String>,
    pub provider_mode: Option<String>,
}

fn mode_index(mode: &str) -> Option<usize> {
    RUNTIME_MODE_ORDER.iter().position(|&m| m == mode)
}

/// Nearest offered runtime mode at or below `desired`, or least risky offered (`nearestRuntimeMode`).
pub fn nearest_runtime_mode(desired: &str, offered: &[String]) -> Option<String> {
    if offered.is_empty() {
        return None;
    }
    if offered.iter().any(|m| m == desired) {
        return Some(desired.to_string());
    }
    let desired_idx = mode_index(desired)?;
    let mut safest: Option<(usize, &String)> = None;
    for mode in offered {
        let Some(idx) = mode_index(mode) else {
            continue;
        };
        if idx <= desired_idx && safest.is_none_or(|(best, _)| idx > best) {
            safest = Some((idx, mode));
        }
    }
    if let Some((_, m)) = safest {
        return Some(m.clone());
    }
    offered
        .iter()
        .filter_map(|m| mode_index(m).map(|idx| (idx, m)))
        .min_by_key(|(idx, _)| *idx)
        .map(|(_, m)| m.clone())
}

/// Caps a new thread's permission for a host where `may_answer` may be false (`hostNewThreadPermission`).
pub fn host_new_thread_permission(
    model: Option<&AgentModel>,
    default_mode: Option<&str>,
    may_answer: bool,
) -> ResolvedPermission {
    let resolved = if let Some(first_id) = model
        .and_then(|m| m.provider_modes.as_ref())
        .and_then(|modes| modes.first())
        .and_then(|m| m.get("id"))
        .and_then(Value::as_str)
    {
        ResolvedPermission {
            runtime_mode: None,
            provider_mode: Some(first_id.to_string()),
        }
    } else if let Some(desired) = default_mode {
        let offered = model
            .and_then(|m| m.runtime_modes.as_ref())
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if offered.is_empty() {
            ResolvedPermission::default()
        } else {
            let nearest = nearest_runtime_mode(desired, offered).unwrap_or_else(|| desired.to_string());
            ResolvedPermission {
                runtime_mode: Some(nearest),
                provider_mode: None,
            }
        }
    } else {
        ResolvedPermission::default()
    };

    if may_answer
        || resolved.runtime_mode.is_none()
        || resolved.runtime_mode.as_deref() == Some("approval-required")
    {
        return resolved;
    }
    let offers_approval = model
        .and_then(|m| m.runtime_modes.as_ref())
        .is_some_and(|modes| modes.iter().any(|m| m == "approval-required"));
    if offers_approval {
        ResolvedPermission {
            runtime_mode: Some("approval-required".into()),
            provider_mode: None,
        }
    } else {
        ResolvedPermission::default()
    }
}

/// Whether a permission lets a thread act without asking (`actsWithoutAsking` in `threadMovesHost.ts`).
pub fn acts_without_asking(permission: &ResolvedPermission, model: Option<&AgentModel>) -> bool {
    if let Some(ref pm) = permission.provider_mode {
        let allows = model
            .and_then(|m| m.provider_modes.as_ref())
            .and_then(|modes| {
                modes
                    .iter()
                    .find(|item| item.get("id").and_then(Value::as_str) == Some(pm.as_str()))
            })
            .and_then(|item| item.get("allows"))
            .and_then(Value::as_str);
        return allows != Some("nothing");
    }
    permission
        .runtime_mode
        .as_deref()
        .is_some_and(|m| m != "approval-required")
}

/// Evaluates `sendOutcome` (`src/main/agents/sendOutcome.ts`) on a returned coordinator shell.
fn send_outcome_status(shell: Option<&Value>, thread_id: &str, draft_id: &str) -> &'static str {
    let Some(obj) = shell.and_then(Value::as_object) else {
        return "unconfirmed";
    };
    let delivery = obj
        .get("deliveries")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter().rev().find(|item| {
                item.get("threadId").and_then(Value::as_str) == Some(thread_id)
                    && item.get("draftId").and_then(Value::as_str) == Some(draft_id)
            })
        });
    let queue = obj
        .get("followups")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter().rev().find(|item| {
                item.get("threadId").and_then(Value::as_str) == Some(thread_id)
                    && item.get("draftId").and_then(Value::as_str) == Some(draft_id)
            })
        });
    let delivered_draft = obj
        .get("deliveredDrafts")
        .and_then(Value::as_array)
        .is_some_and(|arr| {
            arr.iter().any(|item| {
                item.get("threadId").and_then(Value::as_str) == Some(thread_id)
                    && item.get("draftId").and_then(Value::as_str) == Some(draft_id)
            })
        });
    let delivery_status = delivery.and_then(|d| d.get("status")).and_then(Value::as_str);
    let queue_status = queue.and_then(|q| q.get("status")).and_then(Value::as_str);

    if delivery_status == Some("accepted") || delivered_draft {
        return "accepted";
    }
    if matches!(delivery_status, Some("uncertain" | "submitting")) {
        return "uncertain";
    }
    if delivery_status == Some("failed") {
        return "failed";
    }
    if matches!(queue_status, Some("uncertain" | "dispatching")) {
        return "uncertain";
    }
    if queue_status == Some("failed") {
        return "failed";
    }
    if queue.is_some() || delivery_status == Some("queued") {
        return "queued";
    }
    if obj.get("error").and_then(Value::as_str).is_some_and(|e| !e.is_empty()) {
        "failed"
    } else {
        "unconfirmed"
    }
}

fn is_thread_archived(thread: &AgentThread) -> bool {
    thread
        .extra
        .get("archivedAt")
        .and_then(Value::as_str)
        .is_some_and(|s| DateTime::parse_from_rfc3339(s).is_ok())
}

pub(crate) fn is_thread_turn_running(thread: &AgentThread) -> bool {
    thread.status == "running"
        || thread
            .last_turn
            .as_ref()
            .is_some_and(|t| t.status == "running")
}

/// Counts live background work on a thread (`watcherBackgroundWorkCount` in `watcherWakeUp.ts`).
pub(crate) fn watcher_background_work_count(thread: &AgentThread) -> usize {
    let bg = thread
        .extra
        .get("backgroundWork")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let roster = if thread.provider_id == "claude" {
        0
    } else {
        let summary = thread.extra.get("subagentSummary").and_then(Value::as_object);
        let working = summary
            .and_then(|s| s.get("working"))
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize;
        let unknown = summary
            .and_then(|s| s.get("unknown"))
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize;
        working + unknown
    };
    let monitoring = thread
        .extra
        .get("monitoring")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    bg.max(roster) + monitoring
}

/// Every thread below `thread_id` that it delegated to, up to `DELEGATION_LEVELS_MAX` levels
/// (`delegatedThreadsBelow` in `src/shared/delegation.ts`).
pub(crate) fn delegated_threads_below(threads: &[AgentThread], thread_id: &str) -> Vec<String> {
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    for thread in threads {
        if let Some(ref parent) = thread.delegated_by {
            children
                .entry(parent.as_str())
                .or_default()
                .push(thread.id.as_str());
        }
    }
    let mut below = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    seen.insert(thread_id);
    let mut level = children.get(thread_id).cloned().unwrap_or_default();
    for _ in 0..DELEGATION_LEVELS_MAX {
        if level.is_empty() {
            break;
        }
        let mut next = Vec::new();
        for child in level {
            if seen.insert(child) {
                below.push(child.to_string());
                if let Some(grandchildren) = children.get(child) {
                    next.extend(grandchildren.iter().copied());
                }
            }
        }
        level = next;
    }
    below
}

pub struct MoveEligibility<'a> {
    pub delegated_working: bool,
    pub background_work: usize,
    pub unresolved: bool,
    pub moving_to: Option<&'a str>,
    pub fenced: bool,
}

/// Why a thread cannot move now, in its plain words, or `None` when it can (`threadMoveRefusal`).
pub fn thread_move_refusal(thread: &AgentThread, context: &MoveEligibility<'_>) -> Option<String> {
    if matches!(thread.kind.as_deref(), Some("watcher" | "watcher-history")) {
        return Some(WORD_WATCHER.into());
    }
    if thread
        .extra
        .get("owlet")
        .is_some_and(|v| !v.is_null())
    {
        return Some(WORD_OWLET.into());
    }
    if is_thread_archived(thread) {
        return Some(WORD_ARCHIVED.into());
    }
    if let Some(machine) = context.moving_to {
        return Some(moving_words(machine));
    }
    if context.fenced {
        return Some(WORD_FENCED.into());
    }
    if thread.delegated_by.is_some() {
        return Some(WORD_DELEGATED.into());
    }
    if context.delegated_working {
        return Some(WORD_DELEGATING.into());
    }
    if is_thread_turn_running(thread) {
        return Some(WORD_RUNNING.into());
    }
    if !thread.requests.is_empty() {
        return Some(WORD_WAITING.into());
    }
    if context.background_work > 0 {
        return Some(WORD_BACKGROUND.into());
    }
    if context.unresolved {
        return Some(WORD_UNRESOLVED.into());
    }
    let message_count = if thread.summary.message_count > 0 {
        thread.summary.message_count
    } else {
        thread.messages.len()
    };
    if !thread.native_session_started || (message_count == 0 && thread.messages.is_empty()) {
        return Some(WORD_EMPTY.into());
    }
    if let Some(ref wt) = thread.worktree {
        if let Some(git) = wt.git.as_ref().and_then(Value::as_object) {
            if git.get("isRepository").and_then(Value::as_bool) == Some(true)
                && git.get("branch").is_some_and(Value::is_null)
            {
                return Some(WORD_NOT_ON_BRANCH.into());
            }
            if git.get("dirty").and_then(Value::as_bool) == Some(true) {
                return Some(WORD_UNCOMMITTED.into());
            }
        }
        if wt.extra.get("dirty").and_then(Value::as_bool) == Some(true) {
            return Some(WORD_UNCOMMITTED.into());
        }
    }
    None
}

/// Computes `(prefixLength, prefixDigest)` for a handover prefix (`handoverPrefixProof`).
pub fn handover_prefix_proof(prefix: &str) -> (usize, String) {
    (prefix.encode_utf16().count(), sha256_hex(prefix))
}

fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    crate::providers::hex_encode(&hasher.finalize())
}

fn move_identity_digest(request: &HostThreadMoveStart) -> String {
    let payload = serde_json::to_string(&json!([
        request.project_id,
        request.model_id,
        request.from.thread_id,
        request.from.host_id
    ]))
    .unwrap_or_default();
    sha256_hex(&payload)
}

fn truncate_utf16(s: &str, max_units: usize) -> String {
    crate::thread_starts::take_utf16(s, max_units)
}

fn refused_json(reason: &str, message: &str) -> Value {
    json!({ "type": "refused", "reason": reason, "message": message })
}

// ---------------------------------------------------------------------------
// Strict on-disk JSON stores (`thread-moves.json` & `thread-moves-held.json`)
// ---------------------------------------------------------------------------

enum StrictRead<T> {
    Missing,
    Valid(T),
    Unreadable,
}

fn read_strict_json<T>(path: &Path, parse: impl FnOnce(&Value) -> Option<T>) -> StrictRead<T> {
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return StrictRead::Missing,
        Err(_) => return StrictRead::Unreadable,
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return StrictRead::Unreadable;
    };
    match parse(&val) {
        Some(v) => StrictRead::Valid(v),
        None => StrictRead::Unreadable,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveRecord {
    move_id: String,
    client_id: String,
    thread_id: String,
    draft_id: String,
    digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sent: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kept: Option<bool>,
    created_at: String,
    updated_at: String,
}

fn parse_moves_file(val: &Value) -> Option<Vec<MoveRecord>> {
    let obj = val.as_object()?;
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "version" | "moves"))
    {
        return None;
    }
    if obj.get("version").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    let arr = obj.get("moves")?.as_array()?;
    if arr.len() > HOST_THREAD_MOVES_MAX {
        return None;
    }
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let rec = item.as_object()?;
        const ALLOWED: &[&str] = &[
            "moveId",
            "clientId",
            "threadId",
            "draftId",
            "digest",
            "sent",
            "kept",
            "createdAt",
            "updatedAt",
        ];
        if rec.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
            return None;
        }
        let move_id = rec.get("moveId").and_then(Value::as_str)?;
        if !is_valid_uuid(move_id) {
            return None;
        }
        let client_id = parse_bounded_str(rec.get("clientId"), 1, 512)?;
        let thread_id = rec.get("threadId").and_then(Value::as_str)?;
        if !is_valid_uuid(thread_id) {
            return None;
        }
        let draft_id = rec.get("draftId").and_then(Value::as_str)?;
        if !is_valid_uuid(draft_id) {
            return None;
        }
        let digest = rec.get("digest").and_then(Value::as_str)?;
        if !is_valid_sha256(digest) {
            return None;
        }
        let sent = match rec.get("sent") {
            None => None,
            Some(Value::Bool(true)) => Some(true),
            Some(_) => return None,
        };
        let kept = match rec.get("kept") {
            None => None,
            Some(Value::Bool(true)) => Some(true),
            Some(_) => return None,
        };
        let created_at = rec.get("createdAt").and_then(Value::as_str)?;
        let updated_at = rec.get("updatedAt").and_then(Value::as_str)?;
        if !is_strict_iso_datetime_z(created_at) || !is_strict_iso_datetime_z(updated_at) {
            return None;
        }
        out.push(MoveRecord {
            move_id: move_id.to_string(),
            client_id,
            thread_id: thread_id.to_string(),
            draft_id: draft_id.to_string(),
            digest: digest.to_string(),
            sent,
            kept,
            created_at: created_at.to_string(),
            updated_at: updated_at.to_string(),
        });
    }
    Some(out)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeldRecord {
    move_id: String,
    client_id: String,
    thread_id: String,
    machine: String,
    state: String,
    created_at: String,
    updated_at: String,
}

struct ParsedHeldFile {
    held: Vec<HeldRecord>,
    kept: Vec<String>,
}

fn parse_held_file(val: &Value) -> Option<ParsedHeldFile> {
    let obj = val.as_object()?;
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "version" | "held" | "kept"))
    {
        return None;
    }
    if obj.get("version").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    let arr = obj.get("held")?.as_array()?;
    if arr.len() > HOST_THREAD_MOVES_MAX + HELD_FINISHED_KEPT {
        return None;
    }
    let mut held = Vec::with_capacity(arr.len());
    for item in arr {
        let rec = item.as_object()?;
        const ALLOWED: &[&str] = &[
            "moveId",
            "clientId",
            "threadId",
            "machine",
            "state",
            "createdAt",
            "updatedAt",
        ];
        if rec.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
            return None;
        }
        let move_id = rec.get("moveId").and_then(Value::as_str)?;
        if !is_valid_uuid(move_id) {
            return None;
        }
        let client_id = parse_bounded_str(rec.get("clientId"), 1, 512)?;
        let thread_id = parse_bounded_str(rec.get("threadId"), 1, 512)?;
        let machine = parse_bounded_str(rec.get("machine"), 1, 200)?;
        let state = rec.get("state").and_then(Value::as_str)?;
        if !matches!(state, "held" | "settled" | "released") {
            return None;
        }
        let created_at = rec.get("createdAt").and_then(Value::as_str)?;
        let updated_at = rec.get("updatedAt").and_then(Value::as_str)?;
        if !is_strict_iso_datetime_z(created_at) || !is_strict_iso_datetime_z(updated_at) {
            return None;
        }
        held.push(HeldRecord {
            move_id: move_id.to_string(),
            client_id,
            thread_id,
            machine,
            state: state.to_string(),
            created_at: created_at.to_string(),
            updated_at: updated_at.to_string(),
        });
    }
    let kept = match obj.get("kept") {
        None => Vec::new(),
        Some(Value::Array(items)) if items.len() <= HELD_KEPT_MAX => {
            let mut list = Vec::with_capacity(items.len());
            for item in items {
                list.push(parse_bounded_str(Some(item), 1, 512)?);
            }
            list
        }
        Some(_) => return None,
    };
    Some(ParsedHeldFile { held, kept })
}

// ---------------------------------------------------------------------------
// HostThreadMoveSources (`thread-move-source`, `thread-moves-held.json`)
// ---------------------------------------------------------------------------

struct SourcesState {
    read: bool,
    /// Preserves insertion order (newest updated last) via Vec + HashMap index semantics.
    order: Vec<String>,
    records: HashMap<String, HeldRecord>,
    kept: HashSet<String>,
}

impl SourcesState {
    fn new() -> Self {
        Self {
            read: false,
            order: Vec::new(),
            records: HashMap::new(),
            kept: HashSet::new(),
        }
    }

    fn insert_ordered(&mut self, record: HeldRecord) {
        let key = record.move_id.clone();
        self.order.retain(|id| id != &key);
        self.order.push(key.clone());
        self.records.insert(key, record);
    }

    fn remove_ordered(&mut self, move_id: &str) {
        self.order.retain(|id| id != move_id);
        self.records.remove(move_id);
    }

    fn ordered_records(&self) -> Vec<HeldRecord> {
        self.order
            .iter()
            .filter_map(|id| self.records.get(id).cloned())
            .collect()
    }
}

/// This machine's own threads as a move's source (`HostThreadMoveSources`).
pub struct HostThreadMoveSources {
    path: PathBuf,
    coordinator: CoordinatorHandle,
    delegations: Option<OpenDelegationsCheck>,
    state: Mutex<SourcesState>,
    step_lock: tokio::sync::Mutex<()>,
    closed: Arc<AtomicBool>,
}

impl HostThreadMoveSources {
    pub fn new(
        directory: &Path,
        coordinator: CoordinatorHandle,
        delegations: Option<OpenDelegationsCheck>,
    ) -> Self {
        Self {
            path: directory.join("thread-moves-held.json"),
            coordinator,
            delegations,
            state: Mutex::new(SourcesState::new()),
            step_lock: tokio::sync::Mutex::new(()),
            closed: Arc::new(AtomicBool::new(false)),
        }
    }

    fn ensure_loaded(&self) -> bool {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.read {
            return true;
        }
        match read_strict_json(&self.path, parse_held_file) {
            StrictRead::Unreadable => false,
            StrictRead::Missing => {
                st.order.clear();
                st.records.clear();
                st.kept.clear();
                st.read = true;
                true
            }
            StrictRead::Valid(file) => {
                st.order.clear();
                st.records.clear();
                st.kept.clear();
                for id in file.kept {
                    st.kept.insert(id);
                }
                for rec in file.held {
                    if rec.state == "held" {
                        st.kept.insert(rec.thread_id.clone());
                    }
                    st.insert_ordered(rec);
                }
                st.read = true;
                true
            }
        }
    }

    /// Reads the held record once the coordinator is running and reconciles move fences with it
    /// (`HostThreadMoveSources.start`). An unreadable record changes no fence.
    pub async fn start(&self) {
        let _guard = self.step_lock.lock().await;
        if !self.ensure_loaded() {
            return;
        }
        let held_map: BTreeMap<String, String> = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.records
                .values()
                .filter(|r| r.state == "held")
                .map(|r| (r.thread_id.clone(), r.machine.clone()))
                .collect()
        };
        for (thread_id, machine) in &held_map {
            let existing = self
                .coordinator
                .move_fence_of(thread_id.clone())
                .await
                .ok()
                .flatten();
            if existing.is_none() {
                let _ = self
                    .coordinator
                    .fence_for_move(thread_id.clone(), fence_words(machine))
                    .await;
            }
        }
        let fenced = self
            .coordinator
            .fenced_for_move()
            .await
            .unwrap_or_default();
        for thread_id in fenced {
            if !held_map.contains_key(&thread_id) {
                let _ = self.coordinator.lift_move_fence(thread_id).await;
            }
        }
    }

    /// Whether automatic cleanup keeps this thread's worktree: true for held/moved threads, and
    /// fail-closed true until `thread-moves-held.json` has been read.
    pub fn keeps_worktree(&self, thread_id: &str) -> bool {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        !st.read || st.kept.contains(thread_id)
    }

    /// Releases kept-worktree pins for deleted threads (`forgetThreads`, ADR-0140 decision 4).
    pub async fn forget_threads(&self, thread_ids: &[String]) {
        if thread_ids.is_empty() {
            return;
        }
        let _guard = self.step_lock.lock().await;
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !st.read {
            return;
        }
        let mut removed = Vec::new();
        for tid in thread_ids {
            if st.kept.remove(tid) {
                removed.push(tid.clone());
            }
        }
        if removed.is_empty() {
            return;
        }
        let payload = Self::serialize_state(&st);
        if write_atomic_json(&self.path, &payload).is_err() {
            for tid in removed {
                st.kept.insert(tid);
            }
        }
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    fn serialize_state(st: &SourcesState) -> Value {
        let held = st.ordered_records();
        let mut kept: Vec<&String> = st.kept.iter().collect();
        kept.sort();
        json!({
            "version": 1,
            "held": held,
            "kept": kept,
        })
    }

    fn put_record(&self, record: HeldRecord, keep: bool) -> Result<(), String> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let prev_order = st.order.clone();
        let prev_records = st.records.clone();
        let prev_kept = st.kept.clone();

        let thread_id = record.thread_id.clone();
        st.insert_ordered(record);
        let still_held = st
            .records
            .values()
            .any(|item| item.thread_id == thread_id && item.state == "held");
        if keep {
            st.kept.insert(thread_id);
        } else if !still_held {
            st.kept.remove(&thread_id);
        }

        // Trim oldest finished records past HELD_FINISHED_KEPT.
        let finished_ids: Vec<String> = st
            .order
            .iter()
            .filter(|id| st.records.get(*id).is_some_and(|r| r.state != "held"))
            .cloned()
            .collect();
        if finished_ids.len() > HELD_FINISHED_KEPT {
            let drop_count = finished_ids.len() - HELD_FINISHED_KEPT;
            for drop_id in &finished_ids[..drop_count] {
                st.remove_ordered(drop_id);
            }
        }

        let payload = Self::serialize_state(&st);
        if let Err(err) = write_atomic_json(&self.path, &payload) {
            st.order = prev_order;
            st.records = prev_records;
            st.kept = prev_kept;
            return Err(format!("Could not save thread-moves-held.json: {err}"));
        }
        Ok(())
    }

    async fn unfence(&self, thread_id: &str) -> Result<(), String> {
        let still_held = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.records
                .values()
                .any(|item| item.thread_id == thread_id && item.state == "held")
        };
        if still_held {
            return Ok(());
        }
        self.coordinator
            .lift_move_fence(thread_id.to_string())
            .await
    }

    async fn finish(&self, record: &HeldRecord, state: &str) -> Result<(), String> {
        let mut next = record.clone();
        next.state = state.to_string();
        next.updated_at = now_iso();
        self.put_record(next, state == "settled")?;
        self.unfence(&record.thread_id).await
    }

    pub async fn handle(
        &self,
        request: HostThreadMoveSourceRequest,
        client_id: &str,
    ) -> Result<Value, String> {
        let _guard = self.step_lock.lock().await;
        if !self.ensure_loaded() {
            return Ok(refused_json("unreadable", WORD_UNREADABLE));
        }
        if self.closed.load(Ordering::SeqCst) {
            return Err("Sotto is stopping.".into());
        }
        let move_id = match &request {
            HostThreadMoveSourceRequest::Hold { move_id, .. }
            | HostThreadMoveSourceRequest::Handover { move_id }
            | HostThreadMoveSourceRequest::Settle { move_id, .. }
            | HostThreadMoveSourceRequest::Release { move_id, .. } => move_id.clone(),
        };
        let existing = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.records.get(&move_id).cloned()
        };
        if let Some(ref rec) = existing {
            if rec.client_id != client_id {
                return Ok(refused_json("move-differs", WORD_SOURCE_DIFFERS));
            }
        }
        match request {
            HostThreadMoveSourceRequest::Hold {
                move_id,
                thread_id,
                machine,
            } => {
                if let Some(rec) = existing {
                    if rec.thread_id != thread_id {
                        return Ok(refused_json("move-differs", WORD_SOURCE_DIFFERS));
                    }
                    return Ok(if rec.state == "held" {
                        json!({ "type": "held", "moveId": rec.move_id })
                    } else {
                        refused_json("unknown-move", WORD_UNKNOWN_MOVE)
                    });
                }
                self.hold(&move_id, &thread_id, &machine, client_id).await
            }
            HostThreadMoveSourceRequest::Handover { move_id } => {
                let Some(rec) = existing else {
                    return Ok(refused_json("unknown-move", WORD_UNKNOWN_MOVE));
                };
                if rec.state != "held" {
                    return Ok(refused_json("unknown-move", WORD_UNKNOWN_MOVE));
                }
                let handover = self
                    .coordinator
                    .thread_handover(rec.thread_id.clone())
                    .await
                    .ok()
                    .flatten();
                let Some(handover) = handover else {
                    return Ok(refused_json("not-movable", WORD_NO_HANDOVER));
                };
                let text_len = handover.text.encode_utf16().count();
                if handover.counts.total == 0 || text_len == 0 || text_len > AGENT_TEXT_MAX {
                    return Ok(refused_json("not-movable", WORD_NO_HANDOVER));
                }
                Ok(json!({
                    "type": "handover",
                    "moveId": move_id,
                    "text": handover.text,
                    "counts": handover.counts,
                }))
            }
            HostThreadMoveSourceRequest::Settle { move_id, link } => {
                let Some(rec) = existing else {
                    return Ok(refused_json("unknown-move", WORD_UNKNOWN_MOVE));
                };
                if rec.state == "settled" {
                    self.unfence(&rec.thread_id).await?;
                    return Ok(json!({ "type": "done", "moveId": move_id }));
                }
                if rec.state != "held" {
                    return Ok(refused_json("unknown-move", WORD_UNKNOWN_MOVE));
                }
                self.coordinator
                    .add_continued_in(rec.thread_id.clone(), link.to_continued_in_json())
                    .await?;
                let mut cmd = Map::new();
                cmd.insert("type".into(), Value::String("settle-thread".into()));
                cmd.insert("threadId".into(), Value::String(rec.thread_id.clone()));
                if self.closed.load(Ordering::SeqCst) {
                    return Err("Sotto is stopping.".into());
                }
                let closed_flag = Arc::clone(&self.closed);
                let settle_shell = self
                    .coordinator
                    .move_command(
                        cmd,
                        Box::new(move || {
                            if closed_flag.load(Ordering::SeqCst) {
                                Err("Sotto is stopping.".into())
                            } else {
                                Ok(())
                            }
                        }),
                    )
                    .await
                    .map_err(|e| e.message)?;
                let settle_err = settle_shell
                    .get("error")
                    .and_then(Value::as_str)
                    .is_some_and(|e| !e.is_empty());
                if settle_err {
                    let snap = self
                        .coordinator
                        .move_snapshot()
                        .await
                        .map_err(|e| e.message)?;
                    let settled_now = snap
                        .threads
                        .iter()
                        .find(|t| t.id == rec.thread_id)
                        .and_then(|t| t.workspace_settled_at.as_ref())
                        .is_some();
                    if !settled_now {
                        return Err("The thread did not settle.".into());
                    }
                }
                self.finish(&rec, "settled").await?;
                Ok(json!({ "type": "done", "moveId": move_id }))
            }
            HostThreadMoveSourceRequest::Release { move_id, link } => {
                let Some(rec) = existing else {
                    return Ok(refused_json("unknown-move", WORD_UNKNOWN_MOVE));
                };
                if rec.state != "held" {
                    self.unfence(&rec.thread_id).await?;
                    return Ok(json!({ "type": "done", "moveId": move_id }));
                }
                if let Some(link) = link {
                    self.coordinator
                        .add_continued_in(rec.thread_id.clone(), link.to_continued_in_json())
                        .await?;
                }
                self.finish(&rec, "released").await?;
                Ok(json!({ "type": "done", "moveId": move_id }))
            }
        }
    }

    async fn hold(
        &self,
        move_id: &str,
        thread_id: &str,
        machine: &str,
        client_id: &str,
    ) -> Result<Value, String> {
        let (other_machine, held_count) = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let other = st
                .records
                .values()
                .find(|item| item.thread_id == thread_id && item.state == "held")
                .map(|item| item.machine.clone());
            let count = st
                .records
                .values()
                .filter(|item| item.state == "held")
                .count();
            (other, count)
        };
        if held_count >= HOST_THREAD_MOVES_MAX {
            return Ok(refused_json("not-movable", WORD_FULL));
        }
        let delegated_open = self
            .delegations
            .as_ref()
            .is_some_and(|check| check(thread_id));
        // Atomically evaluate eligibility and insert/persist the move fence inside one coordinator turn.
        match self
            .coordinator
            .hold_thread_for_move(
                thread_id.to_string(),
                machine.to_string(),
                other_machine,
                delegated_open,
            )
            .await
            .map_err(|e| e.message)?
        {
            HoldThreadOutcome::Refused(words) => {
                return Ok(refused_json("not-movable", &words));
            }
            HoldThreadOutcome::Error(err) => return Err(err),
            HoldThreadOutcome::Fenced => {}
        }

        let at = now_iso();
        let rec = HeldRecord {
            move_id: move_id.to_string(),
            client_id: client_id.to_string(),
            thread_id: thread_id.to_string(),
            machine: machine.to_string(),
            state: "held".into(),
            created_at: at.clone(),
            updated_at: at,
        };
        if let Err(err) = self.put_record(rec, true) {
            let _ = self
                .coordinator
                .lift_move_fence(thread_id.to_string())
                .await;
            return Err(err);
        }
        Ok(json!({ "type": "held", "moveId": move_id }))
    }
}

/// Reads `thread-moves-held.json` read-only when thread moves are off (`heldMoveWorktrees`).
pub fn held_move_worktrees(directory: &Path) -> Box<dyn Fn(&str) -> bool + Send + Sync> {
    match read_strict_json(&directory.join("thread-moves-held.json"), parse_held_file) {
        StrictRead::Missing => Box::new(|_| false),
        StrictRead::Unreadable => Box::new(|_| true),
        StrictRead::Valid(file) => {
            let mut kept: HashSet<String> = file.kept.into_iter().collect();
            for rec in file.held {
                if rec.state == "held" {
                    kept.insert(rec.thread_id);
                }
            }
            Box::new(move |thread_id| kept.contains(thread_id))
        }
    }
}

// ---------------------------------------------------------------------------
// HostThreadMoves (`thread-move`, `thread-move-keep`, `thread-moves.json`)
// ---------------------------------------------------------------------------

struct MovesState {
    loaded: bool,
    order: Vec<String>,
    records: HashMap<String, MoveRecord>,
}

impl MovesState {
    fn new() -> Self {
        Self {
            loaded: false,
            order: Vec::new(),
            records: HashMap::new(),
        }
    }

    fn insert_ordered(&mut self, record: MoveRecord) {
        let key = record.move_id.clone();
        self.order.retain(|id| id != &key);
        self.order.push(key.clone());
        self.records.insert(key, record);
    }

    fn remove_ordered(&mut self, move_id: &str) {
        self.order.retain(|id| id != move_id);
        self.records.remove(move_id);
    }

    fn ordered_records(&self) -> Vec<MoveRecord> {
        self.order
            .iter()
            .filter_map(|id| self.records.get(id).cloned())
            .collect()
    }
}

/// This machine's side of threads moved here (`HostThreadMoves`) and optionally its own threads
/// moved elsewhere (`sources`).
pub struct HostThreadMoves {
    path: PathBuf,
    coordinator: CoordinatorHandle,
    may_answer: MayAnswerCheck,
    sources: Option<Arc<HostThreadMoveSources>>,
    state: Mutex<MovesState>,
    move_locks: Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
    closed: Arc<AtomicBool>,
}

impl HostThreadMoves {
    pub fn new(
        directory: &Path,
        coordinator: CoordinatorHandle,
        may_answer: MayAnswerCheck,
        sources: Option<Arc<HostThreadMoveSources>>,
    ) -> Self {
        Self {
            path: directory.join("thread-moves.json"),
            coordinator,
            may_answer,
            sources,
            state: Mutex::new(MovesState::new()),
            move_locks: Mutex::new(HashMap::new()),
            closed: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn holds_sources(&self) -> bool {
        self.sources.is_some()
    }

    pub fn sources(&self) -> Option<&Arc<HostThreadMoveSources>> {
        self.sources.as_ref()
    }

    pub async fn start(&self) {
        if let Some(ref sources) = self.sources {
            sources.start().await;
        }
    }

    pub async fn forget_threads(&self, thread_ids: &[String]) {
        if let Some(ref sources) = self.sources {
            sources.forget_threads(thread_ids).await;
        }
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        if let Some(ref sources) = self.sources {
            sources.close();
        }
    }

    fn move_lock(&self, move_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.move_locks.lock().unwrap_or_else(|e| e.into_inner());
        locks.retain(|_, w| w.strong_count() > 0);
        if let Some(existing) = locks.get(move_id).and_then(Weak::upgrade) {
            return existing;
        }
        let created = Arc::new(tokio::sync::Mutex::new(()));
        locks.insert(move_id.to_string(), Arc::downgrade(&created));
        created
    }

    fn ensure_loaded(&self) -> bool {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.loaded {
            return true;
        }
        match read_strict_json(&self.path, parse_moves_file) {
            StrictRead::Unreadable => false,
            StrictRead::Missing => {
                st.order.clear();
                st.records.clear();
                st.loaded = true;
                true
            }
            StrictRead::Valid(moves) => {
                st.order.clear();
                st.records.clear();
                for rec in moves {
                    st.insert_ordered(rec);
                }
                st.loaded = true;
                true
            }
        }
    }

    /// Atomically checks `HOST_THREAD_MOVES_MAX` under the state lock when inserting a new record,
    /// returning `Ok(false)` when full (so concurrent distinct moves can never exceed 10,000),
    /// and rolls back the single entry on write failure without cloning the full map.
    fn put_record_checked(&self, record: MoveRecord) -> Result<bool, String> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let move_id = record.move_id.clone();
        let prev_record = st.records.get(&move_id).cloned();
        if prev_record.is_none() && st.records.len() >= HOST_THREAD_MOVES_MAX {
            return Ok(false);
        }
        let prev_pos = st.order.iter().position(|id| id == &move_id);
        st.insert_ordered(record);
        let payload = json!({ "version": 1, "moves": st.ordered_records() });
        if let Err(err) = write_atomic_json(&self.path, &payload) {
            st.remove_ordered(&move_id);
            if let Some(old) = prev_record {
                let idx = prev_pos.unwrap_or(st.order.len()).min(st.order.len());
                st.order.insert(idx, move_id.clone());
                st.records.insert(move_id, old);
            }
            return Err(format!("Could not save thread-moves.json: {err}"));
        }
        Ok(true)
    }

    fn remove_unmade(&self, move_id: &str) -> Result<(), String> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let prev_record = st.records.get(move_id).cloned();
        let prev_pos = st.order.iter().position(|id| id == move_id);
        st.remove_ordered(move_id);
        let payload = json!({ "version": 1, "moves": st.ordered_records() });
        if let Err(err) = write_atomic_json(&self.path, &payload) {
            if let Some(old) = prev_record {
                let idx = prev_pos.unwrap_or(st.order.len()).min(st.order.len());
                st.order.insert(idx, move_id.to_string());
                st.records.insert(move_id.to_string(), old);
            }
            return Err(format!("Could not save thread-moves.json: {err}"));
        }
        Ok(())
    }

    /// Handles one validated `thread-move` request from a recorded desktop.
    pub async fn handle(
        &self,
        request: HostThreadMoveRequest,
        client_id: &str,
    ) -> Result<Value, String> {
        match request {
            HostThreadMoveRequest::Keep { move_id } => {
                if !self.ensure_loaded() {
                    return Ok(refused_json("unreadable", WORD_UNREADABLE));
                }
                let lock = self.move_lock(&move_id);
                let _guard = lock.lock().await;
                self.keep(&move_id, client_id).await
            }
            HostThreadMoveRequest::Source(source_req) => {
                let Some(ref sources) = self.sources else {
                    return Err("This machine does not hold its threads for moves.".into());
                };
                sources.handle(source_req, client_id).await
            }
            HostThreadMoveRequest::Start(start_req) => {
                if !self.ensure_loaded() {
                    return Ok(refused_json("unreadable", WORD_UNREADABLE));
                }
                let lock = self.move_lock(&start_req.move_id);
                let _guard = lock.lock().await;
                self.start_move(&start_req, client_id).await
            }
        }
    }

    fn stopping_guard(&self) -> MoveGuard {
        let closed = Arc::clone(&self.closed);
        Box::new(move || {
            if closed.load(Ordering::SeqCst) {
                Err("Sotto is stopping.".into())
            } else {
                Ok(())
            }
        })
    }

    fn permission_guard(
        &self,
        permission: &ResolvedPermission,
        model: Option<&AgentModel>,
        client_id: &str,
        grant_gone: &Arc<AtomicBool>,
    ) -> MoveGuard {
        let closed = Arc::clone(&self.closed);
        let needs_grant = acts_without_asking(permission, model);
        let may_answer = Arc::clone(&self.may_answer);
        let client_id = client_id.to_string();
        let grant_gone = Arc::clone(grant_gone);
        Box::new(move || {
            if closed.load(Ordering::SeqCst) {
                return Err("Sotto is stopping.".into());
            }
            if !needs_grant || may_answer(&client_id) {
                return Ok(());
            }
            grant_gone.store(true, Ordering::SeqCst);
            Err(WORD_GRANT_GONE.into())
        })
    }

    async fn keep(&self, move_id: &str, client_id: &str) -> Result<Value, String> {
        if self.closed.load(Ordering::SeqCst) {
            return Err("Sotto is stopping.".into());
        }
        let existing = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.records.get(move_id).cloned()
        };
        if let Some(ref rec) = existing {
            if rec.client_id != client_id {
                return Ok(refused_json("move-differs", WORD_MOVE_DIFFERS));
            }
        }
        let at = now_iso();
        let record = match existing {
            None => {
                let rec = MoveRecord {
                    move_id: move_id.to_string(),
                    client_id: client_id.to_string(),
                    thread_id: Uuid::new_v4().to_string(),
                    draft_id: Uuid::new_v4().to_string(),
                    digest: sha256_hex(move_id),
                    sent: None,
                    kept: Some(true),
                    created_at: at.clone(),
                    updated_at: at,
                };
                if !self.put_record_checked(rec)? {
                    return Ok(refused_json("full", WORD_FULL));
                }
                return Ok(json!({ "type": "kept", "moveId": move_id, "made": false }));
            }
            Some(mut rec) => {
                if rec.kept != Some(true) {
                    rec.kept = Some(true);
                    rec.updated_at = at;
                    self.put_record_checked(rec.clone())?;
                }
                rec
            }
        };

        let snap = self
            .coordinator
            .move_snapshot()
            .await
            .map_err(|e| e.message)?;
        let Some(thread) = snap.threads.iter().find(|t| t.id == record.thread_id) else {
            return Ok(json!({ "type": "kept", "moveId": move_id, "made": false }));
        };
        if is_thread_turn_running(thread) {
            let mut cmd = Map::new();
            cmd.insert("type".into(), Value::String("interrupt".into()));
            cmd.insert("threadId".into(), Value::String(thread.id.clone()));
            let stopped = self
                .coordinator
                .move_command(cmd, self.stopping_guard())
                .await
                .map_err(|e| e.message)?;
            let stop_err = stopped
                .get("error")
                .and_then(Value::as_str)
                .is_some_and(|e| !e.is_empty());
            let after = self
                .coordinator
                .move_snapshot()
                .await
                .map_err(|e| e.message)?;
            let still_running = after
                .threads
                .iter()
                .find(|t| t.id == thread.id)
                .is_some_and(is_thread_turn_running);
            if stop_err || still_running {
                return Err("The thread made for this move has not stopped yet.".into());
            }
        }
        if thread.workspace_settled_at.is_none() {
            let mut cmd = Map::new();
            cmd.insert("type".into(), Value::String("settle-thread".into()));
            cmd.insert("threadId".into(), Value::String(thread.id.clone()));
            let settled = self
                .coordinator
                .move_command(cmd, self.stopping_guard())
                .await
                .map_err(|e| e.message)?;
            let settle_err = settled
                .get("error")
                .and_then(Value::as_str)
                .is_some_and(|e| !e.is_empty());
            if settle_err {
                let after = self
                    .coordinator
                    .move_snapshot()
                    .await
                    .map_err(|e| e.message)?;
                let settled_now = after
                    .threads
                    .iter()
                    .find(|t| t.id == thread.id)
                    .and_then(|t| t.workspace_settled_at.as_ref())
                    .is_some();
                if !settled_now {
                    return Err("The thread made for this move did not settle yet.".into());
                }
            }
        }
        Ok(json!({ "type": "kept", "moveId": move_id, "made": true }))
    }

    async fn start_move(
        &self,
        request: &HostThreadMoveStart,
        client_id: &str,
    ) -> Result<Value, String> {
        if self.closed.load(Ordering::SeqCst) {
            return Err("Sotto is stopping.".into());
        }
        let digest = move_identity_digest(request);
        let existing = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.records.get(&request.move_id).cloned()
        };
        if let Some(ref rec) = existing {
            if rec.kept == Some(true) && rec.client_id == client_id {
                return Ok(refused_json("kept", WORD_KEPT));
            }
            if rec.client_id != client_id || rec.digest != digest {
                return Ok(refused_json("move-differs", WORD_MOVE_DIFFERS));
            }
        }

        let snap = self
            .coordinator
            .move_snapshot()
            .await
            .map_err(|e| e.message)?;
        let model = resolve_model(&snap.models, &request.model_id);
        let mut record = match existing {
            Some(rec) => rec,
            None => {
                if !snap.projects.iter().any(|p| p.id == request.project_id) {
                    return Ok(refused_json("unknown-project", WORD_UNKNOWN_PROJECT));
                }
                if !model.as_ref().is_some_and(|m| m.ready) {
                    return Ok(refused_json("model-unavailable", WORD_MODEL_UNAVAILABLE));
                }
                let at = now_iso();
                let rec = MoveRecord {
                    move_id: request.move_id.clone(),
                    client_id: client_id.to_string(),
                    thread_id: Uuid::new_v4().to_string(),
                    draft_id: Uuid::new_v4().to_string(),
                    digest,
                    sent: None,
                    kept: None,
                    created_at: at.clone(),
                    updated_at: at,
                };
                if !self.put_record_checked(rec.clone())? {
                    return Ok(refused_json("full", WORD_FULL));
                }
                rec
            }
        };

        let permission = host_new_thread_permission(
            model.as_ref(),
            request.runtime_mode.as_deref(),
            (self.may_answer)(client_id),
        );
        let grant_gone = Arc::new(AtomicBool::new(false));

        let thread_exists = |threads: &[AgentThread], tid: &str| threads.iter().any(|t| t.id == tid);

        if !thread_exists(&snap.threads, &record.thread_id) {
            if !model.as_ref().is_some_and(|m| m.ready) {
                self.remove_unmade(&record.move_id)?;
                return Ok(refused_json("model-unavailable", WORD_MODEL_UNAVAILABLE));
            }
            let mut cmd = Map::new();
            cmd.insert("type".into(), Value::String("create-thread".into()));
            cmd.insert("threadId".into(), Value::String(record.thread_id.clone()));
            cmd.insert("projectId".into(), Value::String(request.project_id.clone()));
            cmd.insert("title".into(), Value::String(request.title.clone()));
            if let Some(ref ts) = request.title_source {
                cmd.insert("titleSource".into(), Value::String(ts.clone()));
            }
            cmd.insert("modelId".into(), Value::String(request.model_id.clone()));
            cmd.insert("workingCopy".into(), Value::String("independent".into()));
            cmd.insert("startFromMove".into(), Value::String(request.move_id.clone()));
            if let Some(ref effort) = request.reasoning_effort {
                cmd.insert("reasoningEffort".into(), Value::String(effort.clone()));
            }
            if let Some(ref rm) = permission.runtime_mode {
                cmd.insert("runtimeMode".into(), Value::String(rm.clone()));
            }
            if let Some(ref pm) = permission.provider_mode {
                cmd.insert("providerMode".into(), Value::String(pm.clone()));
            }
            let guard = self.permission_guard(&permission, model.as_ref(), client_id, &grant_gone);
            let create_res = self.coordinator.move_command(cmd, guard).await;
            let after_snap = self
                .coordinator
                .move_snapshot()
                .await
                .map_err(|e| e.message)?;
            let made_now = thread_exists(&after_snap.threads, &record.thread_id);
            if let Err(err) = create_res {
                if made_now || self.closed.load(Ordering::SeqCst) {
                    return Err(err.message);
                }
                self.remove_unmade(&record.move_id)?;
                let msg = if grant_gone.load(Ordering::SeqCst) {
                    WORD_GRANT_GONE.to_string()
                } else if !err.message.is_empty() {
                    truncate_utf16(&err.message, 600)
                } else {
                    WORD_FAILED.to_string()
                };
                return Ok(refused_json("failed", &msg));
            }
            if !made_now {
                let created_err = create_res
                    .ok()
                    .and_then(|v| v.get("error").and_then(Value::as_str).map(ToString::to_string))
                    .filter(|s| !s.is_empty());
                self.remove_unmade(&record.move_id)?;
                let msg = if grant_gone.load(Ordering::SeqCst) {
                    WORD_GRANT_GONE.to_string()
                } else if let Some(err_str) = created_err {
                    truncate_utf16(&err_str, 600)
                } else {
                    WORD_FAILED.to_string()
                };
                return Ok(refused_json("failed", &msg));
            }
        }

        // Link `continuedFrom` before sending the first prompt (ADR-0089 decision 3).
        let continued_from = json!({
            "threadId": request.from.thread_id,
            "provider": request.from.provider,
            "host": request.from.host_id,
            "at": record.created_at,
            "handover": request.handover.to_json(),
        });
        self.coordinator
            .set_continued_from(record.thread_id.clone(), continued_from)
            .await?;

        if record.sent != Some(true) {
            if self.closed.load(Ordering::SeqCst) {
                return Err("Sotto is stopping.".into());
            }
            let current_snap = self
                .coordinator
                .move_snapshot()
                .await
                .map_err(|e| e.message)?;
            let own = current_snap
                .threads
                .iter()
                .find(|t| t.id == record.thread_id)
                .map(|t| ResolvedPermission {
                    runtime_mode: t.runtime_mode.clone(),
                    provider_mode: t.provider_mode.clone(),
                })
                .unwrap_or_default();
            let mut send_cmd = Map::new();
            send_cmd.insert("type".into(), Value::String("manual-send".into()));
            send_cmd.insert("threadId".into(), Value::String(record.thread_id.clone()));
            send_cmd.insert("draftId".into(), Value::String(record.draft_id.clone()));
            send_cmd.insert("text".into(), Value::String(request.prompt.clone()));
            let guard = self.permission_guard(&own, model.as_ref(), client_id, &grant_gone);
            let went = match self.coordinator.move_command(send_cmd, guard).await {
                Ok(sent_shell) => {
                    let outcome = send_outcome_status(
                        Some(&sent_shell),
                        &record.thread_id,
                        &record.draft_id,
                    );
                    !grant_gone.load(Ordering::SeqCst)
                        && outcome != "failed"
                        && outcome != "queued"
                }
                Err(_) => {
                    if self.closed.load(Ordering::SeqCst) {
                        return Err("Sotto is stopping.".into());
                    }
                    false
                }
            };
            if !went {
                let mut answer = Map::new();
                answer.insert("type".into(), Value::String("started".into()));
                answer.insert("moveId".into(), Value::String(request.move_id.clone()));
                answer.insert("threadId".into(), Value::String(record.thread_id.clone()));
                if let Some(ref rm) = permission.runtime_mode {
                    answer.insert("runtimeMode".into(), Value::String(rm.clone()));
                }
                if let Some(ref pm) = permission.provider_mode {
                    answer.insert("providerMode".into(), Value::String(pm.clone()));
                }
                answer.insert("sent".into(), Value::Bool(false));
                answer.insert(
                    "message".into(),
                    Value::String(
                        if grant_gone.load(Ordering::SeqCst) {
                            WORD_GRANT_GONE
                        } else {
                            WORD_NOT_SENT
                        }
                        .to_string(),
                    ),
                );
                return Ok(Value::Object(answer));
            }
            record.sent = Some(true);
            record.updated_at = now_iso();
            let _ = self.put_record_checked(record.clone());
        }

        let mut answer = Map::new();
        answer.insert("type".into(), Value::String("started".into()));
        answer.insert("moveId".into(), Value::String(request.move_id.clone()));
        answer.insert("threadId".into(), Value::String(record.thread_id.clone()));
        if let Some(ref rm) = permission.runtime_mode {
            answer.insert("runtimeMode".into(), Value::String(rm.clone()));
        }
        if let Some(ref pm) = permission.provider_mode {
            answer.insert("providerMode".into(), Value::String(pm.clone()));
        }
        answer.insert("sent".into(), Value::Bool(true));
        Ok(Value::Object(answer))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::{AgentThreadSummary, AgentThreadWorktree, AgentTurnRecord};

    fn sample_model(id: &str, runtime_modes: &[&str], provider_modes: Option<Vec<Value>>) -> AgentModel {
        AgentModel {
            id: id.into(),
            name: id.into(),
            provider: "Codex".into(),
            provider_id: "codex".into(),
            ready: true,
            default_reasoning_effort: None,
            reasoning_efforts: None,
            runtime_modes: Some(runtime_modes.iter().map(|s| (*s).to_string()).collect()),
            provider_modes,
            supports_images: Some(true),
        }
    }

    fn sample_thread() -> AgentThread {
        AgentThread {
            id: "t-1".into(),
            project_id: "p-1".into(),
            provider_id: "codex".into(),
            title: "Work".into(),
            title_source: Some("user".into()),
            kind: Some("project".into()),
            status: "idle".into(),
            model_id: "native:codex:model:gpt-5".into(),
            reasoning_effort: None,
            runtime_mode: Some("auto".into()),
            provider_mode: None,
            native_session_started: true,
            created_at: "2026-11-28T10:00:00.000Z".into(),
            updated_at: "2026-11-28T10:00:00.000Z".into(),
            settled_at: None,
            workspace_settled_at: None,
            delegated_by: None,
            speed: None,
            working_directory: None,
            last_user_message_id: None,
            last_turn: Some(AgentTurnRecord {
                id: "turn-1".into(),
                status: "completed".into(),
                message_id: None,
                extra: Map::new(),
            }),
            messages: Vec::new(),
            requests: Vec::new(),
            activities: Vec::new(),
            summary: AgentThreadSummary {
                message_count: 2,
                last_user: None,
                last_assistant: None,
                activity_count: None,
                running_turn_started_at: None,
            },
            worktree: Some(AgentThreadWorktree {
                mode: "independent".into(),
                status: "ready".into(),
                path: Some("/tmp/wt".into()),
                repository_root: Some("/tmp/repo".into()),
                branch: Some("feat/x".into()),
                base_branch: None,
                start_from_origin: None,
                existing_worktree_path: None,
                reused: Some(false),
                temporary_branch: Some(false),
                error: None,
                git: Some(json!({ "isRepository": true, "branch": "feat/x", "dirty": false })),
                extra: Map::new(),
            }),
            extra: Map::new(),
        }
    }

    #[test]
    fn resolve_model_maps_claude_1m_variant_to_base_entry() {
        let mut claude = sample_model("native:claude:model:opus", &["approval-required", "auto"], None);
        claude.provider_id = "claude".into();
        let resolved = resolve_model(&[claude], "native:claude:model:opus%5B1m%5D").unwrap();
        assert_eq!(resolved.id, "native:claude:model:opus%5B1m%5D");
        assert!(resolved.ready);
        assert!(resolve_model(&[], "native:codex:model:gpt-5%5B1m%5D").is_none());
    }

    #[test]
    fn host_new_thread_permission_caps_without_answers_grant() {
        let model = sample_model(
            "native:codex:model:gpt-5",
            &["approval-required", "auto-accept-edits", "auto", "full-access"],
            None,
        );
        let held = host_new_thread_permission(Some(&model), Some("full-access"), false);
        assert_eq!(held.runtime_mode.as_deref(), Some("approval-required"));
        assert!(!acts_without_asking(&held, Some(&model)));

        let allowed = host_new_thread_permission(Some(&model), Some("full-access"), true);
        assert_eq!(allowed.runtime_mode.as_deref(), Some("full-access"));
        assert!(acts_without_asking(&allowed, Some(&model)));

        let no_approval = sample_model("native:codex:model:x", &["auto", "full-access"], None);
        let held_none = host_new_thread_permission(Some(&no_approval), Some("auto"), false);
        assert_eq!(held_none.runtime_mode, None);

        let devin = sample_model(
            "native:devin:model:d1",
            &[],
            Some(vec![json!({ "id": "safe", "name": "Safe", "allows": "nothing" })]),
        );
        let devin_perm = host_new_thread_permission(Some(&devin), Some("full-access"), false);
        assert_eq!(devin_perm.provider_mode.as_deref(), Some("safe"));
        assert!(!acts_without_asking(&devin_perm, Some(&devin)));
    }

    #[test]
    fn thread_move_refusal_enforces_exact_priority_order() {
        let ok_ctx = MoveEligibility {
            delegated_working: false,
            background_work: 0,
            unresolved: false,
            moving_to: None,
            fenced: false,
        };
        let t = sample_thread();
        assert_eq!(thread_move_refusal(&t, &ok_ctx), None);

        let mut watcher = t.clone();
        watcher.kind = Some("watcher".into());
        assert_eq!(thread_move_refusal(&watcher, &ok_ctx).as_deref(), Some(WORD_WATCHER));

        let mut owlet = t.clone();
        owlet.extra.insert("owlet".into(), json!({ "slug": "demo" }));
        assert_eq!(thread_move_refusal(&owlet, &ok_ctx).as_deref(), Some(WORD_OWLET));

        let mut archived = t.clone();
        archived.extra.insert("archivedAt".into(), json!("2026-11-28T10:00:00.000Z"));
        assert_eq!(thread_move_refusal(&archived, &ok_ctx).as_deref(), Some(WORD_ARCHIVED));

        let moving_ctx = MoveEligibility { moving_to: Some("forge"), ..ok_ctx };
        assert_eq!(
            thread_move_refusal(&t, &moving_ctx).as_deref(),
            Some("This thread is already moving to forge.")
        );

        let mut dirty = t.clone();
        dirty.worktree.as_mut().unwrap().git = Some(json!({ "isRepository": true, "branch": "feat/x", "dirty": true }));
        assert_eq!(thread_move_refusal(&dirty, &ok_ctx).as_deref(), Some(WORD_UNCOMMITTED));

        let mut detached = t.clone();
        detached.worktree.as_mut().unwrap().git = Some(json!({ "isRepository": true, "branch": null, "dirty": false }));
        assert_eq!(thread_move_refusal(&detached, &ok_ctx).as_deref(), Some(WORD_NOT_ON_BRANCH));

        let mut empty = t.clone();
        empty.summary.message_count = 0;
        assert_eq!(thread_move_refusal(&empty, &ok_ctx).as_deref(), Some(WORD_EMPTY));
    }

    #[test]
    fn request_parser_validates_strict_shapes_and_rejects_unknown_keys() {
        let move_id = "11111111-1111-4111-8111-111111111111";
        let host_id = "22222222-2222-4222-8222-222222222222";
        let digest = "a".repeat(64);
        let valid_start = json!({
            "action": "start",
            "moveId": move_id,
            "projectId": "p-1",
            "title": "My thread",
            "modelId": "native:codex:model:gpt-5",
            "from": { "threadId": "src-1", "provider": "codex", "hostId": host_id },
            "prompt": "Handover prompt",
            "handover": {
                "prefixLength": 10,
                "prefixDigest": digest,
                "counts": {
                    "total": 2, "carried": 2, "tooLong": 0, "notCarried": 0,
                    "images": 0, "files": 0, "visuals": 0, "toolRecords": 0,
                    "historyKept": true, "answered": true
                }
            }
        });
        assert!(HostThreadMoveRequest::parse(Some(&valid_start)).is_some());

        let mut extra_key = valid_start.clone();
        extra_key.as_object_mut().unwrap().insert("extra".into(), json!(1));
        assert!(HostThreadMoveRequest::parse(Some(&extra_key)).is_none());

        let upper_uuid = json!({ "action": "keep", "moveId": "11111111-1111-4111-8111-11111111111A" });
        assert!(HostThreadMoveRequest::parse(Some(&upper_uuid)).is_some());

        let bad_uuid = json!({ "action": "keep", "moveId": "not-a-uuid" });
        assert!(HostThreadMoveRequest::parse(Some(&bad_uuid)).is_none());

        let valid_hold = json!({ "action": "hold", "moveId": move_id, "threadId": "t-1", "machine": "forge" });
        let parsed_hold = HostThreadMoveRequest::parse(Some(&valid_hold)).unwrap();
        assert_eq!(parsed_hold.thread_id(), Some("t-1"));
    }

    #[test]
    fn send_outcome_reads_latest_delivery_for_retried_draft() {
        let shell = json!({
            "deliveries": [
                { "threadId": "t-1", "draftId": "d-1", "status": "failed" },
                { "threadId": "t-1", "draftId": "d-1", "status": "accepted" }
            ],
            "followups": []
        });
        assert_eq!(send_outcome_status(Some(&shell), "t-1", "d-1"), "accepted");
    }

    #[test]
    fn held_move_worktrees_fails_closed_on_corrupt_file() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!held_move_worktrees(dir.path())("t-1"));
        fs::write(dir.path().join("thread-moves-held.json"), "not json").unwrap();
        assert!(held_move_worktrees(dir.path())("t-1"));
    }
}
