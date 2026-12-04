use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot, watch};
use uuid::Uuid;

use crate::provider::{
    AnswerRequestInput, BoxFuture, ProviderAdapter, ProviderEvent, SendMessageAck,
    SendMessageRequest,
};
use crate::stores::StoredMessage;
use crate::thread_tools::{ScopedServer, ThreadTools, TOOL_WAIT_HEADER};
use crate::workspace::{
    now_iso, parse_public_provider_entity_id, public_provider_entity_id,
    AgentCapabilities, AgentModel, AgentProviderStatus, ClientUpdateRow,
};

pub const MUSE_THREADS_FILE: &str = "muse-threads.json";
/// What a turn says when its host exits under it, as Node's `THREAD_PROCESS_LOST`.
const THREAD_PROCESS_LOST: &str = "Muse stopped before this reply finished, so it may be cut short. Send a message to carry on.";
/// What it says when Sotto stopped the host over a gap in its stream (`view/gap`).
const MUSE_STREAM_GAP: &str = "Muse dropped some messages, so Sotto stopped it and this reply may be cut short. The conversation is kept. Send a message to carry on.";
/// What a turn Muse 1.4.12 failed for a compacted session's servers says while the thread moves onto a copy, and what it
/// says when the copy could not be made, as Node's `MUSE_COPYING_CONVERSATION` and `MUSE_COPY_FAILED`.
const MUSE_COPYING_CONVERSATION: &str = "Muse could not give this thread its tools after its conversation was compacted, so Sotto is moving the thread onto a copy of the conversation. Nothing was lost. Send your message again.";
const MUSE_COPY_FAILED: &str = "Muse could not give this thread its tools after its conversation was compacted, and Sotto could not copy the conversation. Nothing was lost. Start a new thread to carry on.";
/// What it says when the move could not be saved. The next turn fails the same way and tries again.
const MUSE_COPY_UNSAVED: &str = "Muse could not give this thread its tools after its conversation was compacted, and Sotto could not save the thread’s move onto a copy of it. Nothing was lost, and the thread is where it was. Check that the disk has room, then send your message again.";
/// What a turn's record says when Muse failed it, in Node's words. Muse's own error is not written for the user to read.
const MUSE_TURN_FAILED: &str = "Muse could not finish this turn. Nothing else was lost. Send a message to carry on.";
const MUSE_NOT_SIGNED_IN: &str = "Muse is not signed in on this machine. Run muse login, then send again.";
/// What a send, or a press on a card whose last answer may have reached Muse, says when Muse's open requests cannot be read.
const MUSE_REQUESTS_UNREAD: &str = "Sotto could not read what Muse is still asking. Nothing was sent. Try again.";
/// What a send says when Muse has requests open and no way to list them.
const MUSE_REQUESTS_UNLISTED: &str = "Muse is still asking something in this thread, and this version of Muse cannot tell Sotto what. Nothing was sent. Update Muse, then send again.";
/// What a send says when its thread's host went, or gave no answer that reads, before the session was open.
const MUSE_NOT_OPENED: &str = "Muse stopped, or gave no answer Sotto could read, while this thread was being opened, so your message was not sent. Send it again.";
/// What a send says when the host went with the message on its way.
const MUSE_SEND_LOST: &str = "Muse stopped before it confirmed your message, so it may not have been read. Look at the thread before you send it again.";
/// What a send says while the thread has a request up, in Node's words.
const MUSE_REQUESTS_OPEN: &str = "Answer the pending Muse request before sending another prompt.";
/// What a send says when Muse did not take the permission mode it carries, so no turn runs in another.
const MUSE_MODE_NOT_SET: &str = "Muse did not confirm this thread’s permission mode, so your message was not sent. Send it again, or choose another mode first.";
/// What a message to a running turn says when the turn may run in another mode. No mode is set under a turn.
const MUSE_TURN_MODE_UNKNOWN: &str = "Muse has not confirmed that this turn runs in the thread’s permission mode, so your message was not sent. Send it again when the turn ends.";
/// What a send and a change of permission mode say when the mode could not be saved, so Muse was not asked for it.
const MUSE_SEND_MODE_UNSAVED: &str = "Sotto could not save this thread’s permission mode, so your message was not sent. Check that the disk has room, then send it again.";
const MUSE_MODE_UNSAVED: &str = "Sotto could not save this thread’s permission mode, so it was not changed. Check that the disk has room, then choose it again.";
/// What a live change of permission mode says when Muse never answered it.
const MUSE_MODE_UNKNOWN: &str = "Muse did not say whether it took that permission mode, so this thread stays in the one it shows. Sotto asks Muse for that one before your next message goes.";
/// What a settings change says while a turn is running that the coordinator does not know of, as Node's words are.
const MUSE_BUSY: &str = "Wait for this Muse thread to finish and answer its pending requests before changing its settings.";
/// What an answer to a request says when the request has moved on, as Node's words are.
const MUSE_REQUEST_CHANGED: &str = "This request changed. Review it and answer again.";
const MUSE_REQUEST_OVER: &str = "That Muse request is no longer pending.";
/// What an answer says when it could not be saved, so it was not sent (Node's `answer` persists before it sends).
const MUSE_ANSWER_UNSAVED: &str = "Sotto could not save your answer, so it was not sent. Check that the disk has room, then answer again.";
const MUSE_NOT_RUNNING: &str = "Muse is not running for this thread, so your answer was not sent.";
const MUSE_ANSWER_ON_ITS_WAY: &str = "Muse has not said yet whether it took your answer. Wait a moment, then try again.";
const MUSE_ANSWER_UNKNOWN: &str = "Sotto could not tell whether Muse took your answer. If the request is still there, answer it again.";
const MUSE_NEXT_STAGE_UNREAD: &str = "Muse took your answer, but Sotto could not read what it asks next. Answer again to check.";
/// Muse 1.4.12's refusal of a compacted session's tool servers on a new host, from its turn's error.
const MUSE_TOOL_AUDIT_FAILED: &str = "MCP startup audit failed";

#[derive(Debug, Clone)]
pub struct MuseAdapterConfig {
    pub data_directory: PathBuf,
    pub executable: String,
    pub args: Vec<String>,
    pub request_timeout_ms: u64,
    pub use_cli_lookup: bool,
}

impl MuseAdapterConfig {
    pub fn native(data_directory: PathBuf) -> Self {
        Self {
            data_directory,
            executable: "muse".into(),
            args: vec!["serve".into()],
            request_timeout_ms: 30_000,
            use_cli_lookup: true,
        }
    }

    pub fn fake(data_directory: PathBuf, fake_script: PathBuf) -> Self {
        Self {
            data_directory: data_directory.clone(),
            executable: std::env::var("SOTTO_NODE_BIN").unwrap_or_else(|_| "node".into()),
            args: vec![
                fake_script.to_string_lossy().into_owned(),
                data_directory.to_string_lossy().into_owned(),
            ],
            request_timeout_ms: 2_000,
            use_cli_lookup: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MuseThreadRecord {
    muse_session_id: String,
    #[serde(default)]
    cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runtime_mode: Option<String>,
    /// Every field Node's record has that this one does not model, kept as they were so a rollback to Node finds its
    /// record whole (ADR-0214).
    #[serde(default, flatten)]
    extra: Map<String, Value>,
    /// The IDs in its `answeredRequestIds`, which grow with the thread, so one is looked up under the cards' lock and never read for.
    #[serde(skip)]
    answered_ids: HashSet<String>,
}

/// The record's field for a permission mode the thread wants and Muse has not confirmed, as Node's record has it. Beside it
/// `runtimeMode` is the last one Muse took. Both are for Node after a rollback, which holds the thread's sends while a mode
/// is pending: what a turn here runs in is only ever what its own host confirmed (`HostMode`).
const PENDING_MODE: &str = "pendingRuntimeMode";
impl MuseThreadRecord {
    /// Records the mode the thread wants and Muse has not confirmed, if there is one, and whether its settings are. Answers what it
    /// had of each.
    fn want_mode(&mut self, mode: Option<Value>, confirmed: Option<Value>) -> [Option<Value>; 2] {
        [(PENDING_MODE, mode), ("settingsConfirmed", confirmed)].map(|(field, value)| match value {
            Some(value) => self.extra.insert(field.into(), value),
            None => self.extra.remove(field),
        })
    }

    /// The record as a send reads it, without the lists Node's store keeps in it, such as `answeredRequestIds`. They grow with
    /// the thread, and a send needs none of them.
    fn for_send(&self) -> Self {
        Self {
            muse_session_id: self.muse_session_id.clone(),
            cwd: self.cwd.clone(),
            model_id: self.model_id.clone(),
            runtime_mode: self.runtime_mode.clone(),
            extra: self.extra.iter().filter(|(_, value)| !value.is_array() && !value.is_object()).map(|(key, value)| (key.clone(), value.clone())).collect(),
            answered_ids: HashSet::new(),
        }
    }

    /// Whether Muse may have an answer to a card, so its ID is in Node's `answeredRequestIds`.
    fn answered(&self, card_id: &str) -> bool {
        self.answered_ids.contains(card_id)
    }

    /// Puts a card's ID in `answeredRequestIds`, or takes it out, and leaves every other ID there as it was.
    fn set_answered(&mut self, card_id: &str, answered: bool) {
        if answered == self.answered(card_id) {
            return;
        }
        if answered {
            self.answered_ids.insert(card_id.to_string());
        } else {
            self.answered_ids.remove(card_id);
        }
        let ids = self.extra.entry("answeredRequestIds").or_insert_with(|| json!([]));
        match ids.as_array_mut() {
            Some(ids) if answered => ids.push(json!(card_id)),
            Some(ids) => ids.retain(|id| id != card_id),
            None => *ids = json!([card_id]),
        }
    }
}

/// The thread's permission mode as Node's `muse-threads.json` records it (ADR-0214). Node's store has three; any other
/// runs as `promptUnmatched` (`muse_approval_mode`), which is approval-required, and is recorded as that.
fn muse_node_runtime_mode(runtime_mode: &str) -> &str {
    if matches!(runtime_mode, "auto" | "full-access") { runtime_mode } else { "approval-required" }
}

/// Muse's own mode for each of Sotto's, as Node's `MSP_MODE` has them (ADR-0079).
fn muse_approval_mode(runtime_mode: Option<&str>) -> &'static str {
    match runtime_mode.unwrap_or("approval-required") {
        "full-access" => "allowAll",
        "auto" => "onRequest",
        _ => "promptUnmatched",
    }
}

/// What Muse asks, as it last told it: one stage of an approval, or a question.
#[derive(Debug, Clone, PartialEq)]
enum MuseAsk {
    Approval(Value),
    Question(Value),
}

impl MuseAsk {
    /// What a read of Muse's list knows it by: an approval's own ID, whichever its stage, and a question's (`muse_question_key`).
    fn key(&self) -> String {
        match self {
            Self::Approval(approval) => approval["approvalId"].as_str().unwrap_or_default().to_string(),
            Self::Question(input) => muse_question_key(&input["userInputId"]),
        }
    }

    /// What the end of the turn it was asked in is noted by (`MuseRequests::note`).
    fn turn_key(&self) -> String {
        let (Self::Approval(asked) | Self::Question(asked)) = self;
        muse_id("turn", asked["turnId"].as_str().unwrap_or_default())
    }

    /// Node's ID for the card, which is also what both host programs save once it is answered (`answeredRequestIds`).
    fn card_id(&self) -> String {
        match self {
            Self::Approval(approval) => muse_approval_card_id(approval["approvalId"].as_str().unwrap_or_default(), &approval["currentRequirementId"]),
            Self::Question(input) => input["userInputId"].as_str().unwrap_or_default().to_string(),
        }
    }

    fn card(&self) -> Value {
        match self {
            Self::Approval(approval) => muse_approval_card(&self.card_id(), approval),
            Self::Question(input) => json!({
                "id": self.card_id(),
                "kind": "question",
                "text": input["questions"][0]["question"],
                "since": now_iso(),
                "options": [],
                "context": { "toolName": "request_user_input" },
            }),
        }
    }
}

/// A request up as a thread's card. It stays from its card going up until Muse says it ended, a later stage of its approval
/// takes its place, or its turn ends or its host goes, an answer on its way included. So a thread's are its own host's.
#[derive(Debug, Clone)]
struct PendingMuseRequest {
    thread_id: String,
    ask: MuseAsk,
    answer: CardAnswer,
}

/// Where the user's answer to a card stands (Node's `answering` and `delivery`).
#[derive(Debug, Clone, Copy, PartialEq)]
enum CardAnswer {
    /// None was given, or Muse refused it, so the card is the user's to answer.
    Open,
    /// It is on its way, or Muse took it and has a further stage to ask about. Each answer has its own number, so what becomes of
    /// one never settles another to the same card.
    Sent(u64),
    /// Muse may or may not have it. Only what Muse still holds tells, so nothing more is sent before that is read.
    Unknown,
}

/// The requests up as cards, and what keeps a read of Muse's own list from undoing what its stream said since (Node's
/// `pending`, `requestReads` and `requestChanges`).
#[derive(Default)]
struct MuseRequests {
    cards: HashMap<String, PendingMuseRequest>,
    /// How many reads of Muse's list each thread has under way. Changes are noted only while it has one.
    reads: HashMap<String, usize>,
    /// When each thread's requests last changed, each by its `key`, and its turns last ended, each by its `turn_key`, by `revision`.
    changes: HashMap<String, HashMap<String, u64>>,
    revision: u64,
    /// The number of the last answer given (`CardAnswer::Sent`).
    answers: u64,
}

impl MuseRequests {
    fn note(&mut self, thread_id: &str, key: &str) {
        if self.reads.contains_key(thread_id) {
            self.revision += 1;
            self.changes.entry(thread_id.to_string()).or_default().insert(key.to_string(), self.revision);
        }
    }

    fn unchanged(&self, thread_id: &str, key: &str, since: u64) -> bool {
        self.changes.get(thread_id).and_then(|changes| changes.get(key)).is_none_or(|revision| *revision <= since)
    }

    fn any_of(&self, thread_id: &str) -> bool {
        self.cards.values().any(|request| request.thread_id == thread_id)
    }

    /// A card, if it is up in that thread: an answer is looked up by both, as in Node.
    fn up_in(&mut self, thread_id: &str, card_id: &str) -> Option<&mut PendingMuseRequest> {
        self.cards.get_mut(card_id).filter(|request| request.thread_id == thread_id)
    }

    /// The card up for an approval, which has at most one: each stage's takes the place of the one before.
    fn card_of(&self, thread_id: &str, approval_id: &str) -> Option<(&String, &Value)> {
        self.cards.iter().find_map(|(card_id, request)| match &request.ask {
            MuseAsk::Approval(approval) if request.thread_id == thread_id && approval["approvalId"] == approval_id => Some((card_id, approval)),
            _ => None,
        })
    }
}

/// A read of Muse's list of a thread's open requests, and where `changes` stood when it began.
struct RequestsRead {
    shared: Arc<MuseSharedState>,
    thread_id: String,
    since: u64,
}

impl RequestsRead {
    fn begin(shared: &Arc<MuseSharedState>, thread_id: &str) -> Self {
        let mut requests = shared.requests.lock().unwrap();
        *requests.reads.entry(thread_id.to_string()).or_default() += 1;
        Self { shared: Arc::clone(shared), thread_id: thread_id.to_string(), since: requests.revision }
    }
}

impl Drop for RequestsRead {
    fn drop(&mut self) {
        let mut requests = self.shared.requests.lock().unwrap();
        let left = requests.reads.get(&self.thread_id).map_or(0, |reads| reads - 1);
        if left > 0 {
            requests.reads.insert(self.thread_id.clone(), left);
        } else {
            requests.reads.remove(&self.thread_id);
            requests.changes.remove(&self.thread_id);
        }
    }
}

/// Why a request failed: its words, whether Muse itself refused it (Node's `MuseRejected`) rather than it going
/// unanswered, and the kind Muse's error's `data` names when it names one.
#[derive(Debug)]
struct MspRejection {
    message: String,
    refused: bool,
    kind: Option<String>,
}

impl MspRejection {
    fn is(&self, kind: &str) -> bool {
        self.refused && self.kind.as_deref() == Some(kind)
    }

    fn plain(message: impl Into<String>) -> Self {
        Self { message: message.into(), refused: false, kind: None }
    }

    /// Muse's own words where it refused, and `unanswered` where it never answered.
    fn said(self, unanswered: &str) -> String {
        if self.refused { self.message } else { unanswered.into() }
    }
}

type PendingMspMap = Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value, MspRejection>>>>>;

/// Sotto's own tools in one host's session, shared with its frame reader (Node's `entry.tools`).
#[derive(Default)]
struct MspSessionTools {
    /// Set once this host has built the thread's session runtime, by a start or the first resume that went through. A host
    /// gives its servers only once.
    built: AtomicBool,
    /// This host resumed the session with Sotto's servers rather than starting it (Node's `resumedWithTools`).
    resumed_with_tools: AtomicBool,
    /// Whether the session's history is known to hold no compaction, so a failure one would explain reads it only once.
    uncompacted: Mutex<Uncompacted>,
}

/// What this host knows of its session holding no compaction.
#[derive(Debug, Default, PartialEq)]
enum Uncompacted {
    /// Nothing: no whole history was read since a compaction completed, if one did.
    #[default]
    Unknown,
    /// A read is under way and no compaction has completed since it began.
    Reading,
    /// The whole history was read and held none.
    Known,
}

/// The permission mode of a host's session, in Muse's own words, by what Muse told that host. Each host begins knowing none,
/// whatever the thread's record says, and a turn starts only in one it has `Confirmed`.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
enum HostMode {
    #[default]
    Unknown,
    /// Muse was asked to open the session, and its answer says which it is in unless Muse has said it changed since.
    Opening,
    /// Muse was asked for it and has not said it took it.
    Asked(&'static str),
    Confirmed(&'static str),
}

/// A host as its frame reader needs it, which keeps no host from being dropped and killed.
#[derive(Clone)]
struct MuseHost {
    shared: Arc<MuseSharedState>,
    tools: Arc<MspSessionTools>,
    /// Set once this host is stopped or has exited, so it is no longer its thread's. A thread's next host is only ever
    /// started after its last one has gone, so a host that has not gone is still its thread's.
    gone: Arc<AtomicBool>,
    /// Why this host is no longer its thread's, set once it exited by itself, or said what ends it, before its thread's cards go, which
    /// is before it is marked `gone`.
    lost: Arc<OnceLock<&'static str>>,
    mode: Arc<Mutex<HostMode>>,
    /// Muse has said something of a turn here. Until then what `active_turns` has for the thread can be left from a host before this
    /// one (#2968), and no turn is known to run.
    turn_heard: Arc<AtomicBool>,
}

/// A request on its way to Muse, and where its reply comes.
struct SentRequest {
    id: i64,
    method: String,
    reply: oneshot::Receiver<Result<Value, MspRejection>>,
}

struct MspProcess {
    host: MuseHost,
    stdin_tx: mpsc::UnboundedSender<String>,
    pending: PendingMspMap,
    next_id: AtomicI64,
    child: Mutex<Option<Child>>,
    /// Whether this host granted `sessionMcp` at `initialize`, so its sessions may be given Sotto's tool servers.
    session_mcp: AtomicBool,
    /// Held while a send opens the thread's session here, as Node opens it once for all that wait, so two first sends never
    /// start two sessions.
    opening: tokio::sync::Mutex<()>,
    /// Held while a settings change is made here, and by a send from before it sets its mode until Muse has answered its
    /// message, so no other mode is set between the two, or under the turn before this host knows of it.
    settings: Arc<tokio::sync::Mutex<()>>,
}

impl std::ops::Deref for MspProcess {
    type Target = MuseHost;

    fn deref(&self) -> &MuseHost {
        &self.host
    }
}

impl MspProcess {
    /// Starts a host. `owner` is the thread a thread host is for, so its exit can end that thread's turn; a probe or a
    /// side call has none.
    fn spawn(
        config: &MuseAdapterConfig,
        shared: Arc<MuseSharedState>,
        ephemeral: bool,
        owner: Option<String>,
    ) -> Result<Arc<Self>, String> {
        let mut args = config.args.clone();
        if ephemeral {
            args.push("--no-session-log".into());
        }
        let resolved = if config.use_cli_lookup {
            let opts = crate::cli_lookup::CliLookupOptions::from_process_env();
            Some(
                crate::cli_lookup::resolve_provider_cli("muse", &config.data_directory, &opts)
                    .ok_or_else(|| {
                        "Install Muse and sign in before connecting this provider.".to_string()
                    })?,
            )
        } else {
            None
        };
        let mut cmd = match &resolved {
            Some(res) => {
                let mut c = Command::new(&res.executable);
                c.args(&res.prefix_args);
                res.apply_tokio(&mut c);
                c
            }
            None => Command::new(&config.executable),
        };
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|_| "Could not start Muse. Check its installation and try again.".to_string())?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Muse stdin unavailable.".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Muse stdout unavailable.".to_string())?;

        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            while let Some(line) = stdin_rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if stdin.write_all(b"\n").await.is_err() {
                    break;
                }
                let _ = stdin.flush().await;
            }
        });

        let pending: PendingMspMap = Arc::default();
        let reader_pending = Arc::clone(&pending);
        let timeout_ms = config.request_timeout_ms;
        let host = MuseHost { shared, tools: Arc::default(), gone: Arc::default(), lost: Arc::default(), mode: Arc::default(), turn_heard: Arc::default() };
        let reader = host.clone();
        let proc = Arc::new(Self {
            host,
            stdin_tx,
            pending,
            next_id: AtomicI64::new(1),
            child: Mutex::new(Some(child)),
            session_mcp: AtomicBool::new(false),
            opening: tokio::sync::Mutex::default(),
            settings: Arc::default(),
        });
        // Weak, so the reader never keeps its host from being dropped and killed.
        let reader_host = Arc::downgrade(&proc);

        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            let mut lost = THREAD_PROCESS_LOST;
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                // As in Node, a line that is no frame of Muse's ends the host, so what waits for it is unanswered, never refused.
                let Some(val) = serde_json::from_str::<Value>(trimmed).ok().filter(reads_as_frame) else {
                    break;
                };
                let has_method = val["method"].as_str().is_some_and(|method| !method.is_empty());

                if let Some(id) = val.get("id").filter(|_| has_method) {
                    // As in Node: MSP's questions come as notifications, so a request of Muse's own is one Sotto cannot answer.
                    let refusal = json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Sotto does not handle this request." } });
                    let _ = reader_host.upgrade().map(|host| host.stdin_tx.send(refusal.to_string()));
                } else if let Some(id) = val.get("id") {
                    // By its value, so 7.0 answers 7, and the string "7" answers nothing.
                    let waiting = whole(id).and_then(|id| reader_pending.lock().unwrap().remove(&id));
                    if let Some(tx) = waiting {
                        let _ = tx.send(match val.get("error") {
                            Some(error) => {
                                // JSON-RPC's own code for a method Muse does not have says so whatever kind is beside it, as in Node.
                                let missing = whole(&error["code"]) == Some(-32601);
                                let kind = if missing { Some(METHOD_NOT_FOUND) } else { error["data"]["kind"].as_str() };
                                Err(MspRejection { message: error["message"].as_str().unwrap_or_default().to_string(), refused: true, kind: kind.map(str::to_string) })
                            }
                            None => Ok(val.get("result").cloned().unwrap_or(Value::Null)),
                        });
                    }
                } else if let Some(thread_id) = owner.as_ref().filter(|_| has_method) {
                    let method = val["method"].as_str().unwrap_or("");
                    let params = val.get("params").cloned().unwrap_or(Value::Null);
                    // As Node's `sessionOf`: what another session says, such as the copy a move is making, changes nothing, whether it reads
                    // or not. An empty ID names none, so it is one that does not read.
                    let session = reader.shared.session_of(thread_id);
                    let named = params["sessionId"].as_str().filter(|said| !said.is_empty());
                    if session.as_deref().zip(named).is_some_and(|(own, said)| own != said) {
                        continue;
                    }
                    // As in Node, one Sotto cannot read ends a thread's host too, rather than half of what it says being taken.
                    if !reads_as_notification(method, &params) {
                        break;
                    }
                    // Until the thread has a session, what is said is of the one being started, and only its mode and a gap matter.
                    if session.is_none() && !matches!(method, "session/approvalModeChanged" | "view/gap") {
                        continue;
                    }
                    match method {
                        // Node reads the session again on the same host. This one keeps no history to read it into, so the host ends and the
                        // thread's next send opens the session afresh (ADR-0079).
                        "view/gap" => {
                            lost = MUSE_STREAM_GAP;
                            break;
                        }
                        "session/approvalModeChanged" => reader.hear_mode(&params),
                        "approval/requested" | "approval/updated" | "approval/resolved" | "userInput/requested" | "userInput/settled" => reader.shared.hear_request(method, &params, thread_id, &reader),
                        "turn/started" | "turn/completed" => reader.turn_heard.store(true, Ordering::SeqCst),
                        "item/completed" if is_compaction(&params["item"]) => *reader.tools.uncompacted.lock().unwrap() = Uncompacted::Unknown,
                        _ => {}
                    }
                    if method == "turn/completed" {
                        if let (Some(from), Some(host)) = (reader.shared.tools_audit_failed(&params, &reader.tools), reader_host.upgrade()) {
                            // The gate closes before the turn shows failed, so a send that follows waits for the outcome. The
                            // turn says what any failed one says until its history shows a copy will help. This reader
                            // delivers the answers the move waits for, so the move runs on its own.
                            let gate = MoveGate::begin(&reader.shared, thread_id, &from);
                            let failed = reader.shared.complete_turn(thread_id.clone(), &params, muse_turn_said(&params));
                            tokio::spawn(move_to_copy(host, failed, gate, timeout_ms));
                            continue;
                        }
                    }
                    reader.shared.handle_notification(thread_id.clone(), method, params);
                }
            }
            // Nothing more is read of this host, whatever ended that, so it knows no mode: under the lock a send's last look holds, as no
            // message may go on the strength of one it had.
            *reader.mode.lock().unwrap() = HostMode::Unknown;
            // So it goes as one that exited does. Only the thread's next send starts another.
            if let Some(mut child) = reader_host.upgrade().and_then(|host| host.child.lock().unwrap().take()) {
                let _ = child.start_kill();
            }
            // A host that exited by itself, rather than one Sotto stopped, takes its thread's turn and cards with it. That
            // happens before it is marked gone, so a send that finds it gone and starts the next host finds them cleared.
            if !reader.gone.load(Ordering::SeqCst) {
                if let Some(thread_id) = &owner {
                    let _ = reader.lost.set(lost);
                    reader.shared.host_lost(thread_id, lost);
                }
            }
            // Marked before the waiting requests hear it, so none of them takes this host for its thread's.
            reader.gone.store(true, Ordering::SeqCst);
            let drained: Vec<_> = reader_pending.lock().unwrap().drain().collect();
            for (_, tx) in drained {
                let _ = tx.send(Err(MspRejection::plain("Muse exited before answering.")));
            }
        });

        Ok(proc)
    }

    /// Puts a request on its way to Muse. Nothing is awaited, so what its sender checked under a lock holds as it goes.
    fn send(&self, method: &str, params: Value) -> Result<SentRequest, MspRejection> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, reply) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let frame = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        // A host marked gone before this has already let its waiting requests go.
        if self.gone.load(Ordering::SeqCst) || self.stdin_tx.send(frame.to_string()).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(MspRejection::plain("Muse process is not running."));
        }
        Ok(SentRequest { id, method: method.to_string(), reply })
    }

    async fn reply(&self, sent: SentRequest, timeout_ms: u64) -> Result<Value, MspRejection> {
        match tokio::time::timeout(Duration::from_millis(timeout_ms), sent.reply).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(MspRejection::plain("Muse closed before answering.")),
            Err(_) => {
                self.pending.lock().unwrap().remove(&sent.id);
                Err(MspRejection::plain(format!("timeout:{}", sent.method)))
            }
        }
    }

    async fn request(&self, method: &str, params: Value, timeout_ms: u64) -> Result<Value, MspRejection> {
        self.reply(self.send(method, params)?, timeout_ms).await
    }

    async fn call(&self, method: &str, params: Value, timeout_ms: u64) -> Result<Value, String> {
        self.request(method, params, timeout_ms).await.map_err(|rejection| rejection.message)
    }

    fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let payload = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let encoded = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        self.stdin_tx
            .send(encoded)
            .map_err(|_| "Muse process is not running.".to_string())
    }

    async fn initialize(&self, timeout_ms: u64) -> Result<Value, String> {
        let res = self
            .call(
                "initialize",
                json!({
                    "clientInfo": {
                        "name": "sotto",
                        "version": env!("CARGO_PKG_VERSION"),
                    },
                    // A client that does not know the capability leaves it out of its grant, so asking costs nothing.
                    "capabilities": {
                        "requestedCapabilities": [SESSION_MCP],
                        "experimentalApi": false,
                    }
                }),
                timeout_ms,
            )
            .await?;
        self.notify("initialized", json!({}))?;
        Ok(res)
    }

    async fn shutdown(&self) {
        self.gone.store(true, Ordering::SeqCst);
        let child = self.child.lock().unwrap().take();
        if let Some(mut c) = child {
            let _ = c.kill().await;
        }
    }
}

/// What the adapter's threads share with every host's frame reader. Each lock here is held alone, but for `events_tx`, which
/// is taken to send an event under any of them, `ended_turns`, which is taken under `active_turns`, and `requests`, which a card goes
/// up under and a send goes under: each takes others inside it, and nothing takes it inside another.
struct MuseSharedState {
    data_directory: PathBuf,
    events_tx: Mutex<Option<mpsc::UnboundedSender<ProviderEvent>>>,
    status: Mutex<AgentProviderStatus>,
    models: Mutex<Vec<AgentModel>>,
    client_update: Mutex<Option<ClientUpdateRow>>,
    records: Mutex<HashMap<String, MuseThreadRecord>>,
    active_turns: Mutex<HashMap<String, String>>,
    /// The turn of each thread's that ended last, which the sender of its message never puts back as the active one.
    ended_turns: Mutex<HashMap<String, String>>,
    last_user_msg: Mutex<HashMap<String, String>>,
    turn_activities: Mutex<HashMap<String, Value>>,
    streaming_items: Mutex<HashMap<String, (String, String, bool)>>,
    requests: Mutex<MuseRequests>,
    /// Sessions this run is deciding to move, is moving or has moved a thread off, so a failure the move did not clear is
    /// not moved again (Node's `copied`), each with the thread it was the session of.
    copied: Mutex<HashMap<String, String>>,
    /// Threads moving onto a copy, each with word of when its move ends, which the thread's sends wait for.
    moves: Mutex<HashMap<String, watch::Receiver<bool>>>,
    /// Counts disconnects, so a move that fails because one stopped its host says nothing (Node's `generation`).
    generation: AtomicU64,
}

impl MuseSharedState {
    fn new(data_directory: PathBuf) -> Self {
        let records = load_muse_records(&data_directory);
        Self {
            data_directory,
            events_tx: Mutex::new(None),
            status: Mutex::new(AgentProviderStatus {
                id: "muse".into(),
                name: "Muse".into(),
                connection: "disconnected".into(),
                version: String::new(),
                capabilities: muse_capabilities(),
                error: None,
            }),
            models: Mutex::new(Vec::new()),
            client_update: Mutex::new(None),
            records: Mutex::new(records),
            active_turns: Mutex::new(HashMap::new()),
            ended_turns: Mutex::new(HashMap::new()),
            last_user_msg: Mutex::new(HashMap::new()),
            turn_activities: Mutex::new(HashMap::new()),
            streaming_items: Mutex::new(HashMap::new()),
            requests: Mutex::new(MuseRequests::default()),
            copied: Mutex::new(HashMap::new()),
            moves: Mutex::new(HashMap::new()),
            generation: AtomicU64::new(0),
        }
    }

    fn emit(&self, ev: ProviderEvent) {
        if let Some(tx) = self.events_tx.lock().unwrap().as_ref() {
            let _ = tx.send(ev);
        }
    }

    fn save_records(&self) {
        let _ = self.write_records(&self.records.lock().unwrap());
    }

    /// Takes the records still locked, so one `forget_thread` let go is never written back from an earlier copy.
    fn write_records(&self, records: &HashMap<String, MuseThreadRecord>) -> std::io::Result<()> {
        let path = self.data_directory.join(MUSE_THREADS_FILE);
        crate::providers::write_thread_records(&path, records, crate::providers::parse_serde_record::<MuseThreadRecord>, crate::providers::encode_serde_record)
    }

    /// Changes a thread's record and saves it. What could not be saved is not kept either.
    fn save_change(&self, thread_id: &str, change: impl FnOnce(&mut MuseThreadRecord)) -> std::io::Result<()> {
        let mut records = self.records.lock().unwrap();
        let record = records.get_mut(thread_id).ok_or(std::io::ErrorKind::NotFound)?;
        let before = record.clone();
        change(record);
        let saved = self.write_records(&records);
        if saved.is_err() {
            records.insert(thread_id.to_string(), before);
        }
        saved
    }

    /// The session a thread is on, which its requests are answered in as in Node, whichever one they name.
    fn session_of(&self, thread_id: &str) -> Option<String> {
        self.records.lock().unwrap().get(thread_id).map(|record| record.muse_session_id.clone())
    }

    /// Saves that Muse may have the user's answer to a card, as Node does before it sends one, so a card for a request Muse
    /// still holds afterwards says so and is checked first (`answered`). What could not be saved is not kept either.
    fn save_answered(&self, thread_id: &str, card_id: &str) -> std::io::Result<()> {
        let mut records = self.records.lock().unwrap();
        let record = records.get_mut(thread_id).ok_or(std::io::ErrorKind::NotFound)?;
        let before = record.answered(card_id);
        record.set_answered(card_id, true);
        let saved = self.write_records(&records);
        if let (Err(_), Some(record)) = (&saved, records.get_mut(thread_id)) {
            record.set_answered(card_id, before);
        }
        saved
    }

    /// Takes a card for the answer the user gave it, and answers what it asks, where its last answer stood and where this one
    /// does. One whose last answer may have reached Muse is taken only once that was `checked`.
    fn begin_answer(&self, thread_id: &str, card_id: &str, checked: bool) -> Result<(MuseAsk, CardAnswer, CardAnswer), String> {
        let mut requests = self.requests.lock().unwrap();
        requests.answers += 1;
        let sent = CardAnswer::Sent(requests.answers);
        let request = requests.up_in(thread_id, card_id).ok_or(MUSE_REQUEST_OVER)?;
        if request.answer != CardAnswer::Open && !(checked && request.answer == CardAnswer::Unknown) {
            return Err(MUSE_ANSWER_ON_ITS_WAY.into());
        }
        Ok((request.ask.clone(), std::mem::replace(&mut request.answer, sent), sent))
    }

    /// Says where a card's answer now stands, if the card is up in that thread and `sent` is still its answer: a later stage,
    /// Muse's own end of the approval and a host that went each took it away for good. An answer Muse refused leaves its card open,
    /// and its ID is taken back under the same lock, as Node does, so either host program shows the request as one nobody answered.
    fn set_answer(&self, thread_id: &str, card_id: &str, sent: CardAnswer, stands: CardAnswer) -> bool {
        let mut requests = self.requests.lock().unwrap();
        let Some(request) = requests.up_in(thread_id, card_id).filter(|request| request.answer == sent) else {
            return false;
        };
        request.answer = stands;
        let mut records = self.records.lock().unwrap();
        if let Some(record) = records.get_mut(thread_id).filter(|record| stands == CardAnswer::Open && record.answered(card_id)) {
            record.set_answered(card_id, false);
            let _ = self.write_records(&records);
        }
        true
    }

    /// Takes down the cards `over` names, in one pass over them all.
    fn end_requests(&self, over: impl Fn(&MuseRequests, &PendingMuseRequest) -> bool) {
        let mut requests = self.requests.lock().unwrap();
        let ended: Vec<String> = requests.cards.iter().filter(|(_, request)| over(&requests, request)).map(|(card_id, _)| card_id.clone()).collect();
        for request_id in ended {
            if let Some(PendingMuseRequest { thread_id, ask, .. }) = requests.cards.remove(&request_id) {
                requests.note(&thread_id, &ask.key());
                self.emit(ProviderEvent::RequestCleared { thread_id, request_id });
            }
        }
    }

    /// What a thread's host says of what Muse asks: an approval, an update of the one whose card is up, a question, or the end of
    /// one.
    fn hear_request(&self, method: &str, said: &Value, owner: &str, host: &MuseHost) {
        let approval_id = said["approvalId"].as_str().unwrap_or_default();
        match method {
            "approval/requested" => self.show(owner, MuseAsk::Approval(said.clone()), host, None),
            "approval/updated" => {
                let up = self.requests.lock().unwrap().card_of(owner, approval_id).map(|(_, approval)| refreshed_approval(approval, said));
                if let Some(refreshed) = up {
                    self.show(owner, MuseAsk::Approval(refreshed), host, None);
                }
            }
            "approval/resolved" => {
                self.requests.lock().unwrap().note(owner, approval_id);
                self.end_requests(|_, up| up.thread_id == owner && up.ask.key() == approval_id);
            }
            "userInput/settled" => {
                // Whichever thread has its card, as in Node.
                let key = muse_question_key(&said["userInputId"]);
                self.requests.lock().unwrap().note(owner, &key);
                self.end_requests(|_, up| up.ask.key() == key);
            }
            _ => self.show(owner, MuseAsk::Question(said.clone()), host, None),
        }
    }

    /// Node's `showRequest`: shows what Muse asks as the thread's card. Each stage of an approval is its own card (Node's
    /// `museApprovalPending`), so an answer meant for one never lands on another: a later stage's takes the place of an
    /// earlier one's, and an earlier one's never that of a later. One asked again while it is up is told afresh, and stays as
    /// answered as it was, and one up in another thread stays there. Nothing is shown for a `host` that is over, or from a read
    /// of Muse's list when its stream has said something of it, or ended its turn, since the read began. The only place a card
    /// goes up, and only for what reads as Node's schemas have it.
    fn show(&self, thread_id: &str, mut ask: MuseAsk, host: &MuseHost, since: Option<u64>) {
        if let MuseAsk::Approval(approval) = &mut ask {
            // Muse may write a stage as 1.0, which Node reads as 1 and hashes and sends back so.
            approval["currentRequirementId"]["sourceIndex"] = json!(requirement_stage(&approval["currentRequirementId"]));
        }
        let (card_id, key) = (ask.card_id(), ask.key());
        // Held from the first look until the card is up, so a send never finds the thread clear of one Muse has asked.
        let mut requests = self.requests.lock().unwrap();
        // Read under that lock, so a thread being forgotten, whose record goes before its cards, is left with none.
        let Some(answered) = self.records.lock().unwrap().get(thread_id).map(|record| record.answered(&card_id)) else {
            return;
        };
        if host.over() || since.is_some_and(|since| [&key, &ask.turn_key()].iter().any(|key| !requests.unchanged(thread_id, key, since))) {
            return;
        }
        if let MuseAsk::Approval(approval) = &ask {
            let before = requests.card_of(thread_id, &key).map(|(id, up)| (id.clone(), requirement_stage(&up["currentRequirementId"])));
            if let Some((before, stage)) = before.filter(|(before, _)| *before != card_id) {
                if stage > requirement_stage(&approval["currentRequirementId"]) {
                    return;
                }
                requests.cards.remove(&before);
                requests.note(thread_id, &key);
                self.emit(ProviderEvent::RequestCleared { thread_id: thread_id.to_string(), request_id: before });
            }
        }
        if let Some(held) = requests.cards.get_mut(&card_id) {
            if held.thread_id != thread_id {
                return;
            }
            if matches!(ask, MuseAsk::Approval(_)) && held.ask != ask {
                self.emit(ProviderEvent::RequestOpened { thread_id: thread_id.to_string(), request: ask.card() });
                held.ask = ask;
            }
        } else {
            self.emit(ProviderEvent::RequestOpened { thread_id: thread_id.to_string(), request: ask.card() });
            // One that was answered is asked about again only once Muse is read, since it may have taken that answer.
            let answer = if answered { CardAnswer::Unknown } else { CardAnswer::Open };
            requests.cards.insert(card_id, PendingMuseRequest { thread_id: thread_id.to_string(), ask, answer });
        }
        requests.note(thread_id, &key);
    }

    /// Node's `processLost`: a thread's host exited by itself, or said what ends it, so its cards go, and its running turn ends as
    /// failed and says why. The thread's next send starts a new host.
    fn host_lost(&self, thread_id: &str, said: &str) {
        self.clear_cards(thread_id);
        self.end_running_turn(thread_id, said);
    }

    /// Ends the turn a thread's host was running when it went, as failed, saying why.
    fn end_running_turn(&self, thread_id: &str, said: &str) {
        let running = self.active_turns.lock().unwrap().get(thread_id).cloned();
        if let Some(turn_id) = running {
            self.complete_turn(thread_id.to_string(), &json!({ "turnId": turn_id, "terminal": "failed" }), Some(said));
        }
    }

    /// Whether a move onto a copy is under way for the thread, or has taken it off `session`.
    fn left(&self, thread_id: &str, session: Option<&str>) -> bool {
        // In this order: a move puts the thread on the copy before it ends.
        if self.moves.lock().unwrap().contains_key(thread_id) {
            return true;
        }
        session.is_some_and(|session| self.records.lock().unwrap().get(thread_id).is_some_and(|record| record.muse_session_id != session))
    }

    /// Records a setting for a session, unless a move has taken the thread off that session since.
    fn took(&self, thread_id: &str, session_id: &str, set: impl FnOnce(&mut MuseThreadRecord)) {
        if let Some(record) = self.records.lock().unwrap().get_mut(thread_id).filter(|record| record.muse_session_id == session_id) {
            set(record);
        }
        self.save_records();
    }

    /// Takes down every card the thread has up.
    fn clear_cards(&self, thread_id: &str) {
        self.end_requests(|_, up| up.thread_id == thread_id);
    }

    /// The part of Node's `toolsLostToCompaction` a failed turn shows by itself: Muse failed it for the session's servers,
    /// on a host that resumed the session with them and has not read that its history holds no compaction, and this run is
    /// not moving or has not moved the thread off that session. `move_to_copy` reads whether the history holds one. Names
    /// the session.
    fn tools_audit_failed(&self, params: &Value, tools: &MspSessionTools) -> Option<String> {
        if muse_turn_status(params.get("terminal").and_then(Value::as_str).unwrap_or("completed")) != "failed" {
            return None;
        }
        let error = params.get("error")?;
        if error.get("kind").and_then(Value::as_str) != Some("configError") || !error.get("message").and_then(Value::as_str).is_some_and(|message| message.contains(MUSE_TOOL_AUDIT_FAILED)) {
            return None;
        }
        if !tools.resumed_with_tools.load(Ordering::SeqCst) || *tools.uncompacted.lock().unwrap() == Uncompacted::Known {
            return None;
        }
        let session_id = params.get("sessionId").and_then(Value::as_str)?;
        (!self.copied.lock().unwrap().contains_key(session_id)).then(|| session_id.to_string())
    }

    /// Puts up the turn Muse took a message for as the thread's active one. Its host's reader can be ahead of the message's sender, so
    /// one that has ended is left so, and one whose host went with it unknown ends here, as `host_lost` would have ended it.
    fn turn_taken(&self, host: &MuseHost, thread_id: &str, turn_id: &str) {
        let mut turns = self.active_turns.lock().unwrap();
        if self.ended_turns.lock().unwrap().get(thread_id).is_some_and(|ended| ended == turn_id) {
            return;
        }
        // A host is over before its thread's active turn is looked for under this lock, so either this sees that or that finds this one.
        if !host.over() {
            turns.insert(thread_id.to_string(), turn_id.to_string());
            return;
        }
        drop(turns);
        self.complete_turn(thread_id.to_string(), &json!({ "turnId": turn_id, "terminal": "failed" }), Some(host.lost.get().unwrap_or(&THREAD_PROCESS_LOST)));
    }

    /// Ends the thread's turn as Muse says it ended, with `said` on its record when there is something to say, and
    /// answers the record as it ended. A turn ends once, and again only if it was active again: a new host can find the turn its last
    /// one went with still running, by its ID or without one, or hear it start.
    fn complete_turn(&self, sotto_tid: String, params: &Value, said: Option<&str>) -> Option<Value> {
        let turn_id = params
            .get("turnId")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .or_else(|| self.active_turns.lock().unwrap().get(&sotto_tid).cloned())
            .unwrap_or_default();
        let status = muse_turn_status(params.get("terminal").and_then(Value::as_str).unwrap_or("completed"));
        let title = match status {
            "interrupted" => "Turn interrupted",
            "failed" => "Turn failed",
            _ => "Turn completed",
        };
        let mut turns = self.active_turns.lock().unwrap();
        let active = turns.get(&sotto_tid).is_some_and(|active| active.is_empty() || *active == turn_id);
        let ended = self.ended_turns.lock().unwrap().insert(sotto_tid.clone(), turn_id.clone());
        if !active && ended.as_ref() == Some(&turn_id) {
            return None;
        }
        turns.remove(&sotto_tid);
        drop(turns);
        // A turn's end takes what it was waiting on with it, as Node's `settleTurn` does, and what a list still being read has of it.
        self.requests.lock().unwrap().note(&sotto_tid, &muse_id("turn", &turn_id));
        self.clear_cards(&sotto_tid);
        // One Muse never said it started has nothing to say why on, so it is put up as it ends.
        if said.is_some() && !self.turn_activities.lock().unwrap().contains_key(&sotto_tid) {
            self.show_turn(&sotto_tid, &turn_id);
        }
        let running = self.turn_activities.lock().unwrap().remove(&sotto_tid);
        let activity = running.map(|mut act| {
            if let Some(obj) = act.as_object_mut() {
                obj.insert("status".into(), Value::String(status.into()));
                obj.insert("title".into(), Value::String(title.into()));
                obj.insert("completedAt".into(), Value::String(now_iso()));
                if let Some(said) = said {
                    obj.insert("error".into(), json!(said));
                }
            }
            self.emit(ProviderEvent::ActivityUpserted { thread_id: sotto_tid.clone(), activity: act.clone() });
            act
        });
        self.emit(ProviderEvent::TurnCompleted { thread_id: sotto_tid, turn_id, status: status.into() });
        activity
    }

    /// Puts a turn up as running, after the message this run last sent.
    fn show_turn(&self, thread_id: &str, turn_id: &str) {
        let after = self.last_user_msg.lock().unwrap().get(thread_id).cloned();
        let native_sid = self.session_of(thread_id).unwrap_or_default();
        let mut act = json!({
            "id": muse_id("activity", &format!("{native_sid}:{turn_id}")),
            "kind": "turn",
            "sequence": 0,
            "startedAt": now_iso(),
            "status": "running",
            "timingSource": "provider",
            "title": "Working",
            "turnId": turn_id,
        });
        if let Some(ref a) = after {
            act["afterMessageId"] = json!(a);
        }
        self.turn_activities.lock().unwrap().insert(thread_id.to_string(), act.clone());
        self.emit(ProviderEvent::TurnStarted { thread_id: thread_id.to_string(), turn_id: turn_id.to_string(), after_message_id: after, activity: act });
    }

    fn handle_notification(&self, sotto_tid: String, method: &str, params: Value) {
        match method {
            "turn/started" => {
                let turn_id = params
                    .get("turnId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if turn_id.is_empty() {
                    return;
                }
                self.active_turns
                    .lock()
                    .unwrap()
                    .insert(sotto_tid.clone(), turn_id.clone());
                self.show_turn(&sotto_tid, &turn_id);
            }
            "item/started" => {
                let Some(item) = params.get("item") else {
                    return;
                };
                if item.get("kind").and_then(Value::as_str) == Some("agentMessage") {
                    if let Some(item_id) = item.get("itemId").and_then(Value::as_str) {
                        let initial = item.get("text").and_then(Value::as_str).unwrap_or("");
                        let msg_id = Uuid::new_v4().to_string();
                        let added = !initial.is_empty();
                        self.streaming_items.lock().unwrap().insert(
                            item_id.to_string(),
                            (msg_id.clone(), initial.to_string(), added),
                        );
                        if added {
                            self.emit(ProviderEvent::MessageAdded {
                                thread_id: sotto_tid,
                                message: StoredMessage {
                                    id: msg_id,
                                    role: "assistant".into(),
                                    text: initial.to_string(),
                                    created_at: now_iso(),
                                    command_id: None,
                                    turn_message_id: None,
                                    attachments: None,
                                    watcher_own_change: None,
                                    watcher_observed_changes: None,
                                    provider_error: None,
                                    handover: None,
                                },
                            });
                        }
                    }
                }
            }
            "item/delta" => {
                let item_id = params.get("itemId").and_then(Value::as_str).unwrap_or("");
                let delta = params.get("delta").and_then(Value::as_str).unwrap_or("");
                if item_id.is_empty() || delta.is_empty() {
                    return;
                }
                let mut map = self.streaming_items.lock().unwrap();
                let entry = map
                    .entry(item_id.to_string())
                    .or_insert_with(|| (Uuid::new_v4().to_string(), String::new(), false));
                entry.1.push_str(delta);
                let msg_id = entry.0.clone();
                if !entry.2 {
                    entry.2 = true;
                    let text = entry.1.clone();
                    drop(map);
                    self.emit(ProviderEvent::MessageAdded {
                        thread_id: sotto_tid,
                        message: StoredMessage {
                            id: msg_id,
                            role: "assistant".into(),
                            text,
                            created_at: now_iso(),
                            command_id: None,
                            turn_message_id: None,
                            attachments: None,
                            watcher_own_change: None,
                            watcher_observed_changes: None,
                            provider_error: None,
                            handover: None,
                        },
                    });
                } else {
                    drop(map);
                    self.emit(ProviderEvent::MessageTextAppended {
                        thread_id: sotto_tid,
                        message_id: msg_id,
                        append_text: delta.to_string(),
                    });
                }
            }
            "item/completed" => {
                let Some(item) = params.get("item") else {
                    return;
                };
                if item.get("kind").and_then(Value::as_str) == Some("agentMessage") {
                    let item_id = item.get("itemId").and_then(Value::as_str).unwrap_or("");
                    let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                    let prev = self.streaming_items.lock().unwrap().remove(item_id);
                    let (msg_id, was_added) = match prev {
                        Some((id, _, added)) => (id, added),
                        None => (Uuid::new_v4().to_string(), false),
                    };
                    let msg = StoredMessage {
                        id: msg_id,
                        role: "assistant".into(),
                        text: text.to_string(),
                        created_at: now_iso(),
                        command_id: None,
                        turn_message_id: None,
                        attachments: None,
                        watcher_own_change: None,
                        watcher_observed_changes: None,
                        provider_error: None,
                        handover: None,
                    };
                    if was_added {
                        self.emit(ProviderEvent::MessageReplaced {
                            thread_id: sotto_tid,
                            message: msg,
                        });
                    } else {
                        self.emit(ProviderEvent::MessageAdded {
                            thread_id: sotto_tid,
                            message: msg,
                        });
                    }
                }
            }
            "turn/completed" => {
                self.complete_turn(sotto_tid, &params, muse_turn_said(&params));
            }
            _ => {}
        }
    }
}

impl MuseHost {
    /// Whether this host is no longer its thread's, or is about to be: it exited, or Sotto stopped it.
    fn over(&self) -> bool {
        self.lost.get().is_some() || self.gone.load(Ordering::SeqCst)
    }

    /// Whether this host's session is running a turn.
    fn running(&self, thread_id: &str) -> bool {
        self.turn_heard.load(Ordering::SeqCst) && self.shared.active_turns.lock().unwrap().contains_key(thread_id)
    }

    /// Muse says its session's permission mode changed, as it also says of one Sotto set. Any mode but the one this host has
    /// or asked for leaves it knowing none. It is never followed: the next send asks for the thread's own.
    fn hear_mode(&self, said: &Value) {
        let mut mode = self.mode.lock().unwrap();
        let stands = match *mode {
            HostMode::Asked(known) | HostMode::Confirmed(known) => said["mode"] == known,
            HostMode::Opening | HostMode::Unknown => false,
        };
        if !stands {
            *mode = HostMode::Unknown;
        }
    }
}

impl MspProcess {
    /// The session Muse starts, resumes or forks. A reply Node's schema refuses is no answer, and nor is one to a resume that names
    /// another session, or one to a start or a fork that names a session a thread has, the one it would leave included.
    async fn session(&self, method: &str, params: Value, timeout_ms: u64) -> Result<Value, MspRejection> {
        let asked = params["sessionId"].clone();
        let served = self.request(method, params, timeout_ms).await?;
        let named = &served["session"]["sessionId"];
        let its = if method == "session/resume" { *named == asked } else { !self.shared.records.lock().unwrap().values().any(|record| *named == record.muse_session_id) };
        if reads_as_session(method, &served) && its {
            Ok(served)
        } else {
            Err(MspRejection::plain("Muse did not name the session it was asked for."))
        }
    }

    /// Asks Muse to open the session here, by a start or a resume, and takes the turn and the mode its answer describes the session
    /// with as its own word, as Node's `open` does, where its stream has said nothing of them since. A mode that is not there, or
    /// is none Sotto sets, says nothing. Nor does that of a turn this host finds running, which can have begun in another.
    async fn open_session(&self, thread_id: &str, method: &str, params: Value, timeout_ms: u64) -> Result<Value, MspRejection> {
        *self.mode.lock().unwrap() = HostMode::Opening;
        let opened = self.session(method, params, timeout_ms).await?;
        let session = &opened["session"];
        if session["status"] == "running" || session["activeTurnId"].is_string() {
            let mut turns = self.shared.active_turns.lock().unwrap();
            if !self.turn_heard.swap(true, Ordering::SeqCst) {
                let turn = turns.entry(thread_id.to_string()).or_default();
                *turn = session["activeTurnId"].as_str().unwrap_or(turn).to_string();
            }
        }
        let found_running = self.running(thread_id);
        let mut mode = self.mode.lock().unwrap();
        if *mode == HostMode::Opening {
            let named = ["allowAll", "onRequest", "promptUnmatched"].into_iter().find(|mode| session["approvalMode"]["mode"] == *mode);
            *mode = named.filter(|_| !found_running).map_or(HostMode::Unknown, HostMode::Confirmed);
        }
        drop(mode);
        Ok(opened)
    }

    /// Reads what Muse still asks in a thread, as Node's `resync` does: a card for an approval or a question it no longer holds
    /// goes, and the stage it holds of each other approval, and each other question, is shown. All are this thread's, whatever
    /// session one names, as in Node. What its stream said of one since the read began is newer, and stands.
    async fn reread_requests(&self, thread_id: &str, session_id: &str, timeout_ms: u64) -> Result<(), MspRejection> {
        let read = RequestsRead::begin(&self.shared, thread_id);
        let listed = self.request("approval/listPending", json!({ "sessionId": session_id }), timeout_ms).await?;
        let (approvals, questions) = listed_requests(&listed).ok_or_else(|| MspRejection::plain("Muse did not list its open requests."))?;
        let mut held: HashSet<String> = approvals.iter().filter_map(|approval| approval["approvalId"].as_str()).map(str::to_string).collect();
        held.extend(questions.iter().map(|question| muse_question_key(&question["userInputId"])));
        if self.over() {
            return Err(MspRejection::plain("Muse stopped before its open requests could be shown."));
        }
        self.shared.end_requests(|requests, up| up.thread_id == thread_id && !held.contains(&up.ask.key()) && requests.unchanged(thread_id, &up.ask.key(), read.since));
        for approval in approvals {
            self.shared.show(thread_id, MuseAsk::Approval(approval.clone()), self, Some(read.since));
        }
        for question in questions {
            self.shared.show(thread_id, MuseAsk::Question(question.clone()), self, Some(read.since));
        }
        Ok(())
    }
}

/// Whether a line reads as a frame by Node's `frameSchema`.
fn reads_as_frame(frame: &Value) -> bool {
    let reads_as_error = |error: &Value| {
        let detail = |data: &Value| data.is_object() && or_absent(data, &["kind", "reason"], Value::is_string);
        error["code"].is_number() && error["message"].is_string() && error.get("data").is_none_or(detail)
    };
    frame["jsonrpc"] == "2.0"
        && or_absent(frame, &["id"], |id| id.is_string() || id.is_number())
        && or_absent(frame, &["method"], Value::is_string)
        && frame.get("error").is_none_or(reads_as_error)
}

/// The approvals and the questions a list of Muse's open requests holds, as Node's `listPendingSchema` reads them: none of
/// either when it leaves them out, and nothing at all, which is a failed read, when the reply or anything in it does not read.
fn listed_requests(listed: &Value) -> Option<(&[Value], &[Value])> {
    let listed = listed.as_object()?;
    Some((listed_part(listed, "approvals", reads_as_approval)?, listed_part(listed, "userInputs", reads_as_question)?))
}

fn listed_part<'a>(listed: &'a Map<String, Value>, part: &str, reads: fn(&Value) -> bool) -> Option<&'a [Value]> {
    match listed.get(part) {
        Some(part) => part.as_array().map(Vec::as_slice).filter(|part| part.iter().all(reads)),
        None => Some(&[]),
    }
}

/// Whether each field is there with something in it, as Node's schemas require of one.
fn named(of: &Value, fields: &[&str]) -> bool {
    fields.iter().all(|field| of[*field].as_str().is_some_and(|text| !text.is_empty()))
}

/// Whether each field is of its own kind, where Muse sends it. A null is not a field left out.
fn or_absent(of: &Value, fields: &[&str], kind: impl Fn(&Value) -> bool) -> bool {
    fields.iter().all(|field| of.get(*field).is_none_or(&kind))
}

/// A whole number as Node's `z.number().int()` takes one: 1.0 is 1, and one past a safe integer is none.
fn whole(number: &Value) -> Option<i64> {
    number.as_f64().filter(|number| number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).map(|number| number as i64)
}

/// Whether a field is a list of what `reads`.
fn each(list: &Value, reads: impl Fn(&Value) -> bool) -> bool {
    list.as_array().is_some_and(|list| list.iter().all(reads))
}

/// Whether a notification reads by Node's schema for it. One Node has no schema for always does. Node checks before it looks at
/// whose session it is, so another session's that does not read ends a host there.
fn reads_as_notification(method: &str, said: &Value) -> bool {
    match method {
        "item/started" | "item/updated" | "item/completed" => named(said, &["sessionId"]) && or_absent(said, &["viewCursor"], Value::is_string) && reads_as_item(&said["item"]),
        "item/delta" => named(said, &["sessionId", "itemId"]) && said["delta"].is_string() && or_absent(said, &["field", "viewCursor"], Value::is_string),
        "turn/started" => named(said, &["sessionId", "turnId"]) && or_absent(said, &["commandId", "viewCursor"], Value::is_string),
        "turn/completed" => {
            let error = |error: &Value| error.is_object() && or_absent(error, &["kind", "message"], Value::is_string) && or_absent(error, &["retryable"], Value::is_boolean);
            named(said, &["sessionId", "turnId", "terminal"])
                && or_absent(said, &["error"], error)
                && or_absent(said, &["reason", "viewCursor"], Value::is_string)
                && or_absent(said, &["durationMs"], Value::is_number)
        }
        "approval/requested" => reads_as_approval(said),
        "approval/updated" => named(said, &["approvalId", "sessionId"]) && reads_as_stage(said),
        "approval/resolved" => named(said, &["approvalId", "sessionId"]),
        "userInput/requested" => reads_as_question(said),
        "userInput/settled" => named(said, &["userInputId", "sessionId"]),
        "session/modelChanged" => named(said, &["sessionId", "modelId"]),
        "session/approvalModeChanged" => named(said, &["sessionId", "mode"]),
        "session/tokenUsage" => {
            let (usage, cumulative) = (&said["usage"], &said["cumulative"]);
            named(said, &["sessionId"])
                && or_absent(said, &["modelId"], Value::is_string)
                && (usage.is_object() && or_absent(usage, &["inputTokens", "outputTokens", "cachedTokens"], Value::is_number))
                && (cumulative.is_object() && or_absent(cumulative, &["promptTokens", "outputTokens"], Value::is_number))
        }
        "session/contextUsage" => named(said, &["sessionId"]) && said["usedTokens"].is_number() && or_absent(said, &["windowTokens"], Value::is_number),
        "session/todoListChanged" => named(said, &["sessionId"]) && or_absent(said, &["items"], |items| each(items, |item| item["text"].is_string() && item["status"].is_string())),
        _ => true,
    }
}

/// Whether a reply to a start, a resume or a fork reads by Node's schema for it. All name a session, and all but a start serve a
/// history, if one with nothing in it.
fn reads_as_session(method: &str, served: &Value) -> bool {
    let (session, history) = (&served["session"], &served["history"]);
    let items = |items: &Value| items.is_null() || each(items, reads_as_item);
    let snapshot = |snapshot: &Value| snapshot.is_null() || snapshot["state"].is_object() && or_absent(&snapshot["state"], &["items"], |items| each(items, reads_as_item));
    named(session, &["sessionId"])
        && or_absent(session, &["status"], Value::is_string)
        && or_absent(session, &["modelId", "providerId", "activeTurnId"], |said| said.is_null() || said.is_string())
        && or_absent(session, &["approvalMode"], |mode| mode["mode"].is_string())
        && or_absent(session, &["permissionState"], |state| state.is_object() && or_absent(state, &["reviewerAuthority"], Value::is_string))
        && (method == "session/fork" || or_absent(served, &["viewCursor"], Value::is_string))
        && (method != "session/resume" || or_absent(served, &["pendingRequests"], |asked| each(asked, |asked| asked["kind"].is_string())))
        && (method == "session/start" || history["mode"].is_string() && or_absent(history, &["items"], items) && or_absent(history, &["snapshot"], snapshot))
}

/// Whether a transcript item reads as one by Node's `museItemSchema`.
fn reads_as_item(item: &Value) -> bool {
    let texts = [
        "recordedAt", "commandId", "text", "displayText", "fallbackText", "tool", "callId", "args", "visibleOutput", "failureReason", "commandText", "role", "objective", "controlStatus", "message", "outcome",
        "reason",
    ];
    let attachment = |attachment: &Value| attachment["type"].is_string() && attachment["mediaType"].is_string() && or_absent(attachment, &["width", "height"], Value::is_number);
    let child = |child: &Value| child["childId"].is_string() && child["attempt"].is_number() && child["status"].is_string() && or_absent(child, &["label", "terminal"], Value::is_string);
    named(item, &["itemId", "kind", "status"])
        && whole(&item["revision"]).is_some_and(|revision| revision >= 1)
        && or_absent(item, &["turnId"], |turn| turn.is_null() || turn.is_string())
        && or_absent(item, &texts, Value::is_string)
        && or_absent(item, &["truncated", "background", "steered", "retracted"], Value::is_boolean)
        && or_absent(item, &["exitCode"], |code| whole(code).is_some())
        && or_absent(item, &["durationMs", "tokensBefore", "tokensAfter"], Value::is_number)
        && or_absent(item, &["attachments"], |attachments| each(attachments, attachment))
        && or_absent(item, &["summary"], |summary| each(summary, Value::is_string))
        && or_absent(item, &["result"], |result| result.is_object() && or_absent(result, &["summary", "text"], Value::is_string))
        && or_absent(item, &["children"], |children| each(children, child))
}

/// Whether an approval reads as one by Node's `museApprovalSchema`.
fn reads_as_approval(approval: &Value) -> bool {
    named(approval, &["approvalId", "sessionId", "turnId", "toolName", "toolCallId", "itemId"])
        && or_absent(approval, &["rawArgs"], Value::is_string)
        && reads_as_stage(approval)
        && approval.get("subagentOrigin").is_none_or(|origin| named(origin, &["childRunId", "childSessionId", "subagentId"]))
}

/// Whether what Muse says of an approval holds a whole stage of it: what it asks, the choices it gives and which stage it
/// is. An approval and an update of one each name all three (`museApprovalSchema`, `museApprovalUpdatedSchema`).
fn reads_as_stage(said: &Value) -> bool {
    let choice = |choice: &Value| {
        named(choice, &["choiceId", "decision", "label", "scope"])
            && or_absent(choice, &["acceptsFeedback"], Value::is_boolean)
            && or_absent(choice, &["rulePreview"], Value::is_string)
    };
    let (subject, requirement) = (&said["subject"], &said["currentRequirementId"]);
    named(subject, &["kind"])
        && or_absent(subject, &["command", "path", "access", "host", "toolName", "target"], Value::is_string)
        && or_absent(subject, &["port"], Value::is_number)
        && said["availableChoices"].as_array().is_some_and(|choices| !choices.is_empty() && choices.iter().all(choice))
        && named(requirement, &["approvalId"])
        && whole(&requirement["sourceIndex"]).is_some()
}

/// Whether a question Muse waits on reads as one by Node's `museUserInputSchema`.
fn reads_as_question(input: &Value) -> bool {
    let option = |option: &Value| {
        named(option, &["label"])
            && or_absent(option, &["description"], Value::is_string)
            && option.get("preview").is_none_or(|preview| preview["format"].is_string() && preview["content"].is_string())
    };
    let question = |question: &Value| {
        let selection = &question["selection"];
        named(question, &["id", "question"])
            && or_absent(question, &["header"], Value::is_string)
            && (selection["mode"] == "single" || selection["mode"] == "multiple")
            && or_absent(selection, &["minSelections", "maxSelections"], |count| whole(count).is_some())
            && question.get("options").is_none_or(|options| options.as_array().is_some_and(|options| options.iter().all(option)))
    };
    named(input, &["userInputId", "sessionId", "turnId", "toolName"])
        && input["questions"].as_array().is_some_and(|questions| !questions.is_empty() && questions.iter().all(question))
        && or_absent(input, &["autoResolutionMs"], Value::is_number)
}

/// Node's `museCommandId`: a UUIDv7, which every MSP command carries as its idempotency handle. Muse refuses any other.
fn muse_command_id() -> String {
    Uuid::now_v7().to_string()
}

fn is_muse_command_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|id| id.get_version_num() == 7)
}

/// How a turn's `terminal` reads as its status, as Node reads it: one it does not know is a failure.
fn muse_turn_status(terminal: &str) -> &'static str {
    match terminal {
        "completed" => "completed",
        "cancelled" => "interrupted",
        _ => "failed",
    }
}

/// What a turn's record says of the way Muse ended it, when there is something to say.
fn muse_turn_said(params: &Value) -> Option<&'static str> {
    if params["error"]["kind"] == "authRequired" {
        return Some(MUSE_NOT_SIGNED_IN);
    }
    (muse_turn_status(params["terminal"].as_str().unwrap_or("completed")) == "failed").then_some(MUSE_TURN_FAILED)
}

/// The items a read or a fork served, inline or in a snapshot.
fn muse_history_items(served: &Value) -> Option<&Vec<Value>> {
    let history = served.get("history")?;
    history.get("items").and_then(Value::as_array).or_else(|| history.get("snapshot")?.get("state")?.get("items")?.as_array())
}

/// Node's `wholeHistory`: whether a read served the session's whole history, not a page of it.
fn whole_history(served: &Value, items: &[Value]) -> bool {
    let history = &served["history"];
    let another_page = history["nextCursor"].as_str().is_some_and(|cursor| !cursor.is_empty());
    !another_page && history["totalItemCount"].as_f64().is_none_or(|total| total <= items.len() as f64)
}

fn is_compaction(item: &Value) -> bool {
    item["kind"] == "compaction"
}

/// A thread's move onto a copy of its session, from the read that decides it, which its sends wait for; letting go of it
/// ends the move. Node makes the move the thread's open, so a send waits for it rather than reaching the session it leaves.
struct MoveGate {
    shared: Arc<MuseSharedState>,
    thread_id: String,
    /// The session the thread would leave, in `copied` from the start so a second failure starts nothing, and for the rest
    /// of the run once the thread has `moved`.
    from: String,
    moved: bool,
    generation: u64,
    done: watch::Sender<bool>,
}

impl MoveGate {
    fn begin(shared: &Arc<MuseSharedState>, thread_id: &str, from: &str) -> Self {
        shared.copied.lock().unwrap().insert(from.to_string(), thread_id.to_string());
        let (done, moving) = watch::channel(false);
        shared.moves.lock().unwrap().insert(thread_id.to_string(), moving);
        Self { shared: Arc::clone(shared), thread_id: thread_id.to_string(), from: from.to_string(), moved: false, generation: shared.generation.load(Ordering::SeqCst), done }
    }

    /// Nothing has disconnected the provider, forgotten the thread or put it on another session since the move began.
    fn stands(&self) -> bool {
        self.shared.generation.load(Ordering::SeqCst) == self.generation && self.shared.records.lock().unwrap().get(&self.thread_id).is_some_and(|record| record.muse_session_id == self.from)
    }

    /// Puts `said` on the failed turn's record, while the move still stands.
    fn say(&self, failed: &Option<Value>, said: &str) {
        if let Some(mut activity) = failed.clone().filter(|_| self.stands()) {
            activity["error"] = json!(said);
            self.shared.emit(ProviderEvent::ActivityUpserted { thread_id: self.thread_id.clone(), activity });
        }
    }
}

impl Drop for MoveGate {
    fn drop(&mut self) {
        // Before a waiting send goes on, so its own failure can try again.
        if !self.moved {
            self.shared.copied.lock().unwrap().remove(&self.from);
        }
        self.shared.moves.lock().unwrap().remove(&self.thread_id);
        let _ = self.done.send(true);
    }
}

/// Node's `moveToCopy`: Muse 1.4.12 fails every turn of a compacted session whose runtime a new host built with Sotto's
/// servers, and nothing on that session clears it, so the thread moves onto a fork of it, made on the host that failed
/// it. The fork loaded its runtime there without Sotto's servers, so that host stops, and the thread's next send opens the
/// copy on a new host that gives them, as every send resumes the thread's session. When no copy can be made, the failed
/// turn says so and the thread stays where it was.
///
/// Node finds the compaction in the history it keeps. This host keeps none, and a compaction can be older than this run,
/// so the history is read here, only after such a failure. One with no compaction moves nothing, and the
/// host remembers it until a compaction completes. A read Muse refuses, or one that serves a page with no compaction on
/// it, decides nothing and is not remembered: Node has no call for a further page to follow. Either way the turn says what
/// any failed one does.
async fn move_to_copy(host: Arc<MspProcess>, failed: Option<Value>, mut gate: MoveGate, timeout_ms: u64) {
    *host.tools.uncompacted.lock().unwrap() = Uncompacted::Reading;
    let Ok(read) = read_history(&host, &gate.from, timeout_ms).await else {
        return;
    };
    let Some(items) = muse_history_items(&read) else {
        return;
    };
    if !items.iter().any(is_compaction) {
        let mut uncompacted = host.tools.uncompacted.lock().unwrap();
        if *uncompacted == Uncompacted::Reading && whole_history(&read, items) {
            *uncompacted = Uncompacted::Known;
        }
        return;
    }
    if !gate.stands() {
        return;
    }
    gate.say(&failed, MUSE_COPYING_CONVERSATION);
    match copy_session(&gate.shared, &host, &gate.thread_id, &gate.from, timeout_ms).await {
        Ok(()) => gate.moved = true,
        // A disconnect or a forgotten thread stopped the move rather than Muse refusing it, so `say` then says nothing.
        Err(said) => gate.say(&failed, said),
    }
}

/// A session's history, from the host that has it open. A host with no `session/read` serves it to a second
/// `session/resume`, as Node's `resync` reads it, which builds nothing on a host that already has.
async fn read_history(host: &MspProcess, session_id: &str, timeout_ms: u64) -> Result<Value, MspRejection> {
    match host.request("session/read", json!({ "sessionId": session_id, "excludeItems": false }), timeout_ms).await {
        Err(rejection) if rejection.is(METHOD_NOT_FOUND) => {
            host.session("session/resume", json!({ "commandId": muse_command_id(), "sessionId": session_id, "excludeItems": false }), timeout_ms).await
        }
        read => read,
    }
}

/// Puts the thread on a fork of its session, or answers what its failed turn says instead. The thread goes on to the copy
/// only once that is saved, and until then it is on its session, on the host that has it.
async fn copy_session(shared: &MuseSharedState, host: &MspProcess, thread_id: &str, from: &str, timeout_ms: u64) -> Result<(), &'static str> {
    // The fork's command is saved before it is asked for, so a lost answer is asked for again, not repeated.
    let mut command_id = String::new();
    let mut settings = Default::default();
    shared
        .save_change(thread_id, |record| {
            // One Muse would refuse every time, as a record can hold from before this host named its commands as Node does, is
            // replaced: no fork was ever made under it.
            let saved = record.extra.get("forkCommandId").and_then(Value::as_str).filter(|id| is_muse_command_id(id)).map(ToString::to_string);
            command_id = saved.unwrap_or_else(muse_command_id);
            record.extra.insert("forkCommandId".into(), json!(command_id));
            settings = (record.model_id.clone(), record.runtime_mode.clone());
        })
        .map_err(|_| MUSE_COPY_UNSAVED)?;
    let forked = host.session("session/fork", json!({ "commandId": command_id, "sessionId": from, "excludeItems": false }), timeout_ms).await.map_err(|_| MUSE_COPY_FAILED)?;
    let session_id = forked["session"]["sessionId"].as_str().ok_or(MUSE_COPY_FAILED)?;
    let rebuilt = muse_rebuilt_messages(muse_history_items(&forked).ok_or(MUSE_COPY_FAILED)?);
    // One that cannot be saved keeps the fork's command, so the next try is answered with the copy Muse has just made.
    shared
        .save_change(thread_id, |record| {
            record.muse_session_id = session_id.to_string();
            record.extra.insert("forkedMessages".into(), Value::Array(rebuilt));
            // Those the session had when Muse was asked for the fork, which are the copy's. One changed since is set on it again.
            (record.model_id, record.runtime_mode) = settings;
            record.extra.remove("forkCommandId");
            record.extra.remove("endedTurn");
            // Steers still unsettled stay so, as Node's `moveToCopy` leaves them: the copy's history can say nothing of them.
            for origin in record.extra.get_mut("origins").and_then(Value::as_array_mut).into_iter().flatten() {
                if origin.get("steerTurnId").is_some() && origin["confirmed"] != true && origin["notTaken"] != true {
                    origin["inherited"] = json!(true);
                }
            }
        })
        .map_err(|_| MUSE_COPY_UNSAVED)?;
    if !host.gone.load(Ordering::SeqCst) {
        host.shutdown().await;
    }
    // Requests the old host raised while it forked end with it; the copy's own come when it opens.
    shared.clear_cards(thread_id);
    // One sent as the move began can have been running on the host that stopped. Nothing more is heard of its session.
    shared.end_running_turn(thread_id, MUSE_COPYING_CONVERSATION);
    Ok(())
}

/// The messages Muse rebuilt into a copy's history, reusing the old messages' items for other words, for the record's
/// `forkedMessages`: Node keeps them out of every later read of the copy, and this host never reads them. Only string
/// IDs, since Node's schema takes only strings and one of anything else would make Node drop the whole record.
fn muse_rebuilt_messages(items: &[Value]) -> Vec<Value> {
    items
        .iter()
        .filter(|item| matches!(item.get("kind").and_then(Value::as_str), Some("userMessage" | "agentMessage")))
        .filter_map(|item| item.get("itemId").and_then(Value::as_str))
        .map(|id| Value::String(id.to_string()))
        .collect()
}

/// Node's `museApprovalRefreshed`: an approval as a later stage leaves it, with the subject, choices and requirement that
/// stage names. Nothing of the stage before it is kept.
fn refreshed_approval(approval: &Value, update: &Value) -> Value {
    let mut refreshed = approval.clone();
    for key in ["subject", "availableChoices", "currentRequirementId"] {
        refreshed[key] = update[key].clone();
    }
    refreshed
}

/// Node's `museApprovalDecidedSchema`: an acknowledgement naming the approval and command, its status and whether it ended.
/// Answers whether it ended the approval, or nothing for one that does not read as an acknowledgement.
fn approval_decided(ack: &Value) -> Option<bool> {
    let named = |key: &str| ack.get(key).and_then(Value::as_str).is_some_and(|value| !value.is_empty());
    ack.get("terminal").and_then(Value::as_bool).filter(|_| named("approvalId") && named("commandId") && named("status"))
}

/// Whether an answer to `session/setApprovalMode` leaves the session in that mode, which MSP's `SessionSetApprovalModeResult` names in
/// its `effectiveMode`, as a session names its own in `approvalMode`. Node reads nothing of it; here one that does not name this mode
/// there is not Muse's word that it took it.
fn took_mode(answer: &Value, mode: &str) -> bool {
    answer["effectiveMode"]["mode"] == mode
}

/// What Muse says of an answer to an approval that ended, and of one to a stage that did.
const APPROVAL_RESOLVED: &str = "approvalAlreadyResolved";
const APPROVAL_STALE: &str = "approvalRequirementStale";
/// The same of an answer to a question that ended.
const INPUT_SETTLED: &str = "userInputAlreadySettled";
/// What Muse says of a method it does not have, beside JSON-RPC's own code for it.
const METHOD_NOT_FOUND: &str = "methodNotFound";

/// The capability a host grants before it takes tool servers on `session/start` and `session/resume` (ADR-0079).
const SESSION_MCP: &str = "sessionMcp";
/// How long Muse waits for one tool call, in seconds: Muse has no setting for it, so each of Sotto's servers is told
/// instead (ADR-0079), as Node's `MUSE_TOOL_WAIT_SECONDS`.
const MUSE_TOOL_WAIT_SECONDS: u64 = 300;

/// Whether a host's `initialize` answer granted `sessionMcp`.
fn grants_session_mcp(init: &Value) -> bool {
    init.get("grantedCapabilities")
        .and_then(Value::as_array)
        .is_some_and(|granted| granted.iter().any(|capability| capability.as_str() == Some(SESSION_MCP)))
}

fn is_personal(extra: &Map<String, Value>) -> bool {
    extra.get("kind").and_then(Value::as_str) == Some("personal")
}

/// Node's `museServerSuffix`: a fresh suffix for one thread's servers, 40 random bits as ten hex digits.
fn muse_server_suffix() -> String {
    let mut bytes = [0u8; 5];
    rand::thread_rng().fill_bytes(&mut bytes);
    crate::providers::hex_encode(&bytes)
}

/// Node's `museSessionServerName`: one of Sotto's servers in a Muse session goes by its own name and the thread's suffix,
/// so no server configured beforehand can show its tool names (ADR-0079). Refused unless it is letters and digits joined
/// by single underscores, so Muse shows it unchanged and each of Sotto's tool names belongs to exactly one server.
fn muse_session_server_name(server: &str, suffix: &str) -> Result<String, String> {
    let name = format!("{server}_{suffix}");
    if name.split('_').all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_alphanumeric())) {
        Ok(name)
    } else {
        Err("A Sotto tool server name must be letters and digits joined by single underscores.".into())
    }
}

/// What the next `session/start` or `session/resume` on a host carries: the `config` with Sotto's servers, when there are
/// any to give. Its `Debug` never shows the config, whose headers carry each server's bearer token.
#[derive(Default)]
struct MuseSessionTools {
    config: Option<Value>,
}

impl std::fmt::Debug for MuseSessionTools {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MuseSessionTools").field("config", &self.config.as_ref().map(|_| "<servers>")).finish()
    }
}

impl MuseSessionTools {
    /// Puts the servers, when there are any, in a `session/start` or `session/resume`'s `config`.
    fn carry_in(&mut self, params: &mut Value) {
        if let Some(config) = self.config.take() {
            params["config"] = config;
        }
    }
}

/// A thread's servers in MSP's form, as Node's `sessionTools` writes them: each by its suffixed name, loopback streamable
/// HTTP with its bearer token, required for the session to run, and told how long Muse waits for one call.
fn muse_session_tools(scoped: &[ScopedServer], suffix: &str, wait_seconds: u64) -> Result<MuseSessionTools, String> {
    if scoped.is_empty() {
        return Ok(MuseSessionTools::default());
    }
    let mut servers = Map::new();
    for entry in scoped {
        let name = muse_session_server_name(&entry.server.name, suffix)?;
        let mut headers = entry.server.headers_object();
        headers.insert(TOOL_WAIT_HEADER.into(), Value::String(wait_seconds.to_string()));
        servers.insert(
            name,
            json!({ "transport": "streamableHttp", "url": entry.server.url, "mode": "required", "headers": headers }),
        );
    }
    Ok(MuseSessionTools { config: Some(json!({ "mcpServers": servers })) })
}

pub struct MuseAdapter {
    config: MuseAdapterConfig,
    shared: Arc<MuseSharedState>,
    /// Each thread's own host. Shared, so `forget_thread`, which cannot wait, can have a task stop a forgotten thread's.
    thread_procs: Arc<tokio::sync::Mutex<HashMap<String, Arc<MspProcess>>>>,
    /// The host's scoped tool servers, handed over once before any thread starts.
    thread_tools: Mutex<ThreadTools>,
    /// The suffix each thread's servers carry on Muse for this run. It stays the same for the run and is never saved, so a
    /// new run names them afresh.
    server_suffixes: Mutex<HashMap<String, String>>,
}

impl MuseAdapter {
    pub fn new(config: MuseAdapterConfig) -> Self {
        let shared = Arc::new(MuseSharedState::new(config.data_directory.clone()));
        Self {
            config,
            shared,
            thread_procs: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            thread_tools: Mutex::new(ThreadTools::default()),
            server_suffixes: Mutex::new(HashMap::new()),
        }
    }

    /// The thread's host, started if it has none or its last one has gone, as Node's `threadProcess` starts one after
    /// `processLost` let the last one go.
    async fn ensure_thread_process(&self, thread_id: &str) -> Result<Arc<MspProcess>, String> {
        let mut map = self.thread_procs.lock().await;
        if let Some(existing) = map.get(thread_id).filter(|existing| !existing.gone.load(Ordering::SeqCst)) {
            return Ok(Arc::clone(existing));
        }
        let proc = MspProcess::spawn(&self.config, Arc::clone(&self.shared), false, Some(thread_id.to_string()))?;
        let init = proc.initialize(self.config.request_timeout_ms).await?;
        proc.session_mcp.store(grants_session_mcp(&init), Ordering::SeqCst);
        map.insert(thread_id.to_string(), Arc::clone(&proc));
        Ok(proc)
    }

    /// The thread's host if it has one that has not gone. A host that exited answers nothing, so it counts as none.
    async fn live_thread_process(&self, thread_id: &str) -> Option<Arc<MspProcess>> {
        self.thread_procs.lock().await.get(thread_id).filter(|proc| !proc.gone.load(Ordering::SeqCst)).cloned()
    }

    /// Node's `sessionTools`: what the next `session/start` or `session/resume` on this host carries. Sotto's servers for
    /// the thread (each scoped server that answers for it) go the first time the host builds the session's runtime; none
    /// when the host did not grant `sessionMcp`, for a personal chat or a Climb judge (`record` is the thread's own, where
    /// it has one), or once the runtime is built. One server that cannot answer fails the launch.
    async fn session_tools(&self, thread_id: &str, proc: &MspProcess, record: Option<&Map<String, Value>>) -> Result<MuseSessionTools, String> {
        if proc.tools.built.load(Ordering::SeqCst) {
            return Ok(MuseSessionTools::default());
        }
        // Only a record can say personal: a thread with none yet is one this host made, and `cmd_create_thread`, the
        // `ThreadStarted` outcome and `cmd_create_owlet` in coordinator.rs make every thread `kind: Some("project")`.
        // Node's personal chats came with their own provider record and were never Muse's (`retiredChats.ts`).
        if !proc.session_mcp.load(Ordering::SeqCst) || record.is_some_and(is_personal) {
            return Ok(MuseSessionTools::default());
        }
        let tools = self.thread_tools.lock().unwrap().clone();
        let scoped = crate::providers::launch_servers(&tools, thread_id, record).await?;
        if scoped.is_empty() {
            return Ok(MuseSessionTools::default());
        }
        let suffix = self.server_suffixes.lock().unwrap().entry(thread_id.to_string()).or_insert_with(muse_server_suffix).clone();
        muse_session_tools(&scoped, &suffix, MUSE_TOOL_WAIT_SECONDS)
    }
}

impl MuseAdapter {
    /// Does work on a thread's session clear of any move onto a copy, so it reaches the copy rather than the session the move
    /// leaves: once a move under way has ended, and over again when one began meanwhile, which leaves behind whatever the
    /// work did or was refused.
    async fn clear_of_moves<T, W: Future<Output = Result<T, String>>>(&self, thread_id: &str, work: impl Fn() -> W) -> Result<T, String> {
        loop {
            let moving = self.shared.moves.lock().unwrap().get(thread_id).cloned();
            if let Some(mut moving) = moving {
                let _ = moving.wait_for(|moved| *moved).await;
            }
            let session = self.shared.session_of(thread_id);
            let done = work().await;
            if !self.shared.left(thread_id, session.as_deref()) {
                return done;
            }
        }
    }

    /// Puts a session on a model, and says so on its thread's record.
    async fn set_model(&self, proc: &MspProcess, thread_id: &str, session_id: &str, model: &str) -> Result<(), MspRejection> {
        proc.request("session/setModel", json!({ "commandId": muse_command_id(), "sessionId": session_id, "model": { "modelId": model } }), self.config.request_timeout_ms).await?;
        self.shared.took(thread_id, session_id, |record| record.model_id = Some(model.to_string()));
        Ok(())
    }

    /// Puts a session in a permission mode, under the host's `settings`, unless Muse has told this host it is in it. Only Muse
    /// taking it says so: after a refusal, no answer or one that cannot be read, the host knows no mode and the next send asks.
    ///
    /// The mode is saved as pending before Muse is asked, as Node saves it, so one whose answer is lost is still pending there. A
    /// refusal puts back what was, and so does a host that went before it was asked. One that cannot be saved is not asked for, and
    /// answers no rejection.
    async fn set_mode(&self, proc: &MspProcess, thread_id: &str, session_id: &str, runtime_mode: &str) -> Result<(), Option<MspRejection>> {
        let (mode, recorded) = (muse_approval_mode(Some(runtime_mode)), muse_node_runtime_mode(runtime_mode));
        let confirmed = *proc.mode.lock().unwrap() == HostMode::Confirmed(mode);
        if !confirmed {
            let mut before = Default::default();
            self.shared.save_change(thread_id, |record| before = record.want_mode(Some(json!(recorded)), Some(json!(false)))).map_err(|_| None)?;
            let params = json!({ "commandId": muse_command_id(), "sessionId": session_id, "mode": mode });
            *proc.mode.lock().unwrap() = HostMode::Asked(mode);
            let (asked, set) = match proc.send("session/setApprovalMode", params) {
                Ok(sent) => (true, proc.reply(sent, self.config.request_timeout_ms).await),
                Err(rejection) => (false, Err(rejection)),
            };
            let answer = set.inspect_err(|rejection| {
                if rejection.refused || !asked {
                    let [pending, confirmed] = before;
                    self.shared.took(thread_id, session_id, |record| drop(record.want_mode(pending, confirmed)));
                }
            })?;
            let mut known = proc.mode.lock().unwrap();
            if *known != HostMode::Asked(mode) || !took_mode(&answer, mode) {
                return Err(Some(MspRejection::plain("Muse named another permission mode.")));
            }
            *known = HostMode::Confirmed(mode);
        }
        // Muse can say so itself as it opens the session, with another left pending or recorded.
        let stands = |record: &MuseThreadRecord| record.runtime_mode.as_deref() == Some(recorded) && !record.extra.contains_key(PENDING_MODE);
        if !self.shared.records.lock().unwrap().get(thread_id).is_some_and(stands) {
            self.shared.took(thread_id, session_id, |record| {
                record.runtime_mode = Some(recorded.to_string());
                record.extra.remove(PENDING_MODE);
            });
        }
        Ok(())
    }

    /// The thread's host, and its session open on it as the send asks for it: started, or resumed where the host has not yet,
    /// in the send's permission mode and on its model. The host's `settings` are held for the send, so they stay so.
    async fn open_for_send(&self, req: &SendMessageRequest) -> Result<(Arc<MspProcess>, String, tokio::sync::OwnedMutexGuard<()>), String> {
        let proc = self.ensure_thread_process(&req.thread_id).await?;
        let opening = proc.opening.lock().await;
        let raw_model = req
            .model_id
            .as_deref()
            .and_then(|m| parse_public_provider_entity_id(m).map(|(_, _, raw)| raw.to_string()))
            .or(req.model_id.clone())
            .unwrap_or_else(|| "fixture-model".into());

        let existing = self
            .shared
            .records
            .lock()
            .unwrap()
            .get(&req.thread_id)
            .map(MuseThreadRecord::for_send);
        let mut tools = self.session_tools(&req.thread_id, &proc, existing.as_ref().map(|record| &record.extra)).await?;
        let muse_sid = match existing {
            None => {
                let mut params = json!({
                    "commandId": muse_command_id(),
                    "workspaceRoot": req.cwd,
                    "modelId": raw_model,
                    "approvalMode": muse_approval_mode(req.runtime_mode.as_deref()),
                });
                tools.carry_in(&mut params);
                let res = proc.open_session(&req.thread_id, "session/start", params, self.config.request_timeout_ms).await.map_err(|rejection| rejection.said(MUSE_NOT_OPENED))?;
                let sid = res["session"]["sessionId"].as_str().unwrap_or_default().to_string();
                proc.tools.built.store(true, Ordering::SeqCst);
                // The record carries what Node's schema requires, so Node reads it after a rollback (ADR-0214).
                // Node confirms the settings again when it next loads the session.
                let fields = crate::providers::node_record_fields(
                    &self.shared.data_directory.join(MUSE_THREADS_FILE),
                    &req.thread_id,
                    &req.record_seed,
                    &[("settingsConfirmed", Value::Bool(false))],
                );
                let record = crate::providers::with_node_fields(
                    MuseThreadRecord {
                        muse_session_id: sid.clone(),
                        cwd: req.cwd.clone(),
                        model_id: Some(raw_model.clone()),
                        runtime_mode: req.runtime_mode.as_deref().map(|mode| muse_node_runtime_mode(mode).to_string()),
                        extra: Map::new(),
                        answered_ids: HashSet::new(),
                    },
                    fields,
                );
                self.shared.records.lock().unwrap().insert(req.thread_id.clone(), record);
                self.shared.save_records();
                sid
            }
            Some(rec) => {
                // The session is opened once on each host, as Node's open resumes it once: a send or a steer on a host
                // that already built its runtime goes straight to its turn.
                if !proc.tools.built.load(Ordering::SeqCst) {
                    let carried = tools.config.is_some();
                    let mut params = json!({
                        "commandId": muse_command_id(),
                        "sessionId": rec.muse_session_id,
                        "excludeItems": true,
                    });
                    tools.carry_in(&mut params);
                    let before = RequestsRead::begin(&self.shared, &req.thread_id);
                    // A refused resume fails the send with Muse's own words, as Node's open throws, rather than a turn
                    // that cannot start. Only one that went through built the runtime, so the next send asks again.
                    let resumed = proc.open_session(&req.thread_id, "session/resume", params, self.config.request_timeout_ms).await.map_err(|rejection| rejection.said(MUSE_NOT_OPENED))?;
                    if carried {
                        proc.tools.resumed_with_tools.store(true, Ordering::SeqCst);
                    }
                    proc.tools.built.store(true, Ordering::SeqCst);
                    let unread = match proc.reread_requests(&req.thread_id, &rec.muse_session_id, self.config.request_timeout_ms).await {
                        Ok(()) => None,
                        Err(rejection) if !rejection.is(METHOD_NOT_FOUND) => Some(MUSE_REQUESTS_UNREAD),
                        Err(_) if resumed.get("pendingRequests").is_some_and(|asked| *asked != json!([])) => Some(MUSE_REQUESTS_UNLISTED),
                        // A Muse with no such list is asking nothing when its resume named nothing it asks, but for what it has asked since.
                        Err(_) => {
                            self.shared.end_requests(|requests, up| up.thread_id == req.thread_id && requests.unchanged(&up.thread_id, &up.ask.key(), before.since));
                            None
                        }
                    };
                    // A host that cannot say what Muse still asks is stopped, so the next send asks.
                    if let Some(words) = unread {
                        proc.shutdown().await;
                        // What it had Muse ask meanwhile goes with it, since a card with no host to answer it would keep the
                        // next send from opening the session.
                        self.shared.clear_cards(&req.thread_id);
                        return Err(words.into());
                    }
                }
                rec.muse_session_id
            }
        };
        drop(opening);
        let settings = Arc::clone(&proc.settings).lock_owned().await;
        // As Node's send refuses. The coordinator could not know of one the open has just brought back.
        if self.shared.requests.lock().unwrap().any_of(&req.thread_id) {
            return Err(MUSE_REQUESTS_OPEN.into());
        }
        // No mode is set under a running turn, so a steer goes only if the turn's is the one it carries (`send_message`).
        if !proc.running(&req.thread_id) {
            let carried = req.runtime_mode.as_deref().unwrap_or_default();
            self.set_mode(&proc, &req.thread_id, &muse_sid, carried).await.map_err(|rejection| if rejection.is_some() { MUSE_MODE_NOT_SET } else { MUSE_SEND_MODE_UNSAVED })?;
        }
        // Read once the `settings` are held, as one send can have waited for another to set it.
        let on_model = self.shared.records.lock().unwrap().get(&req.thread_id).is_some_and(|record| record.model_id.as_ref() == Some(&raw_model));
        if !on_model {
            self.set_model(&proc, &req.thread_id, &muse_sid, &raw_model).await.map_err(|rejection| rejection.said(MUSE_NOT_OPENED))?;
        }
        Ok((proc, muse_sid, settings))
    }

    /// The user's answer to one stage of an approval or to a question, as Node's `answer` gives it, and the only thing that sends
    /// Muse one. The card's ID is saved before the answer goes (`save_answered`), and one that cannot be saved is not sent. The
    /// card's entry stays until Muse says what became of the answer.
    ///
    /// A refusal leaves the card as it was, to be answered again. A stale one reads the stage Muse now has, and so does an
    /// answer that settled one stage of several. An answer Muse may have taken keeps its card, and the next press
    /// first reads whether Muse still asks, as Node's **Check again** does, before anything more is sent.
    async fn answer(&self, req: &AnswerRequestInput) -> Result<(), String> {
        let shared = &self.shared;
        let (thread_id, card_id) = (req.thread_id.as_str(), req.request_id.as_str());
        let shown = shared.requests.lock().unwrap().up_in(thread_id, card_id).cloned().ok_or(MUSE_REQUEST_OVER)?;
        let session_id = &shared.session_of(thread_id).ok_or(MUSE_REQUEST_OVER)?;
        let key = shown.ask.key();
        let unsettled = shown.answer == CardAnswer::Unknown;
        if unsettled {
            let proc = self.live_thread_process(thread_id).await.ok_or(MUSE_NOT_RUNNING)?;
            proc.reread_requests(thread_id, session_id, self.config.request_timeout_ms).await.map_err(|_| MUSE_REQUESTS_UNREAD)?;
            if let MuseAsk::Approval(approval) = &shown.ask {
                let requests = shared.requests.lock().unwrap();
                // The user pressed on what the card said before this read, so a stage that now asks something else is theirs to see.
                match requests.card_of(thread_id, &key) {
                    None => return Err(MUSE_REQUEST_OVER.into()),
                    Some((up, now)) if up != card_id || now["subject"] != approval["subject"] || now["availableChoices"] != approval["availableChoices"] => return Err(MUSE_REQUEST_CHANGED.into()),
                    Some(_) => {}
                }
            }
        }
        let (ask, stood, sent) = shared.begin_answer(thread_id, card_id, unsettled)?;
        let set_answer = |stands| shared.set_answer(thread_id, card_id, sent, stands);
        let Some(proc) = self.live_thread_process(thread_id).await else {
            set_answer(stood);
            return Err(MUSE_NOT_RUNNING.into());
        };
        if shared.save_answered(thread_id, card_id).is_err() {
            set_answer(stood);
            return Err(MUSE_ANSWER_UNSAVED.into());
        }
        let mut params = json!({ "commandId": muse_command_id(), "sessionId": session_id });
        let method = match &ask {
            MuseAsk::Approval(approval) => {
                params["approvalId"] = approval["approvalId"].clone();
                params["requirementId"] = approval["currentRequirementId"].clone();
                params["choiceId"] = json!(if req.approved.unwrap_or(false) { "yes" } else { "no" });
                "approval/decide"
            }
            MuseAsk::Question(input) => {
                let questions = input["questions"].as_array().into_iter().flatten();
                params["userInputId"] = input["userInputId"].clone();
                params["answers"] = questions.map(|question| json!({ "questionId": question["id"], "text": req.answer })).collect();
                "userInput/answer"
            }
        };
        let answered = proc.request(method, params, self.config.request_timeout_ms).await;
        // Muse taking an answer to a question ends it, whatever it says.
        let ended = |ack: Value| if matches!(ask, MuseAsk::Question(_)) { Some(true) } else { approval_decided(&ack) };
        let end = || {
            shared.end_requests(|_, up| up.thread_id == thread_id && up.ask.key() == key);
            Ok(())
        };
        match answered.map(ended) {
            Ok(Some(false)) => {
                // This answer settled one stage. The next is read if its update has not come, and is the user's to answer.
                let waiting = shared.requests.lock().unwrap().cards.contains_key(card_id);
                if waiting {
                    let _ = proc.reread_requests(thread_id, session_id, self.config.request_timeout_ms).await;
                }
                // Its card still up, nothing said what comes next, so the next press asks.
                if set_answer(CardAnswer::Unknown) { Err(MUSE_NEXT_STAGE_UNREAD.into()) } else { Ok(()) }
            }
            // Its card gone, the approval ended or went on to a later stage, whose card stays.
            Ok(None) => if set_answer(CardAnswer::Unknown) { Err(MUSE_ANSWER_UNKNOWN.into()) } else { Ok(()) },
            Ok(Some(true)) => end(),
            Err(rejection) if rejection.is(APPROVAL_RESOLVED) || rejection.is(INPUT_SETTLED) => end(),
            Err(rejection) if rejection.is(APPROVAL_STALE) => {
                set_answer(CardAnswer::Open);
                let _ = proc.reread_requests(thread_id, session_id, self.config.request_timeout_ms).await;
                Err(MUSE_REQUEST_CHANGED.into())
            }
            Err(rejection) if rejection.refused => {
                set_answer(CardAnswer::Open);
                Err(rejection.message)
            }
            Err(_) => {
                set_answer(CardAnswer::Unknown);
                Err(MUSE_ANSWER_UNKNOWN.into())
            }
        }
    }
}

impl ProviderAdapter for MuseAdapter {
    fn use_thread_tools(&self, tools: ThreadTools) {
        *self.thread_tools.lock().unwrap() = tools;
    }

    /// Lets go of a deleted thread's alias record (ADR-0140 decision 4), as Node's adapter `forgetThread` removes it:
    /// its entry in this provider's `*-threads.json` goes, under the records lock so no save from an earlier copy
    /// writes it back. Its host stops, as Node's `forgetThread` stops its session, since it holds the bearer token of
    /// each of the thread's servers, and the name its servers went by goes, with its cards and what was kept for its
    /// moves onto a copy.
    fn forget_thread(&self, thread_id: &str) {
        self.server_suffixes.lock().unwrap().remove(thread_id);
        // The host map's lock can be held while another thread's host starts, so a task waits for it. Without a runtime
        // there is no host to stop: each is started on one.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let procs = Arc::clone(&self.thread_procs);
            let owner = thread_id.to_string();
            runtime.spawn(async move {
                let host = procs.lock().await.remove(&owner);
                if let Some(host) = host {
                    host.shutdown().await;
                }
            });
        }
        let mut records = self.shared.records.lock().unwrap();
        records.remove(thread_id);
        crate::providers::forget_thread_record(&self.shared.data_directory.join(MUSE_THREADS_FILE), thread_id);
        drop(records);
        self.shared.clear_cards(thread_id);
        self.shared.copied.lock().unwrap().retain(|_, thread| thread != thread_id);
        self.shared.moves.lock().unwrap().remove(thread_id);
        self.shared.ended_turns.lock().unwrap().remove(thread_id);
    }

    fn id(&self) -> &str {
        "muse"
    }

    fn name(&self) -> &str {
        "Muse"
    }

    fn status(&self) -> AgentProviderStatus {
        self.shared.status.lock().unwrap().clone()
    }

    fn models(&self) -> Vec<AgentModel> {
        self.shared.models.lock().unwrap().clone()
    }

    fn client_update(&self) -> Option<ClientUpdateRow> {
        self.shared.client_update.lock().unwrap().clone()
    }

    fn connect(&self, events: mpsc::UnboundedSender<ProviderEvent>) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            *self.shared.events_tx.lock().unwrap() = Some(events);
            let record_err = |err: String| {
                let status = AgentProviderStatus {
                    id: "muse".into(),
                    name: "Muse".into(),
                    connection: "error".into(),
                    version: String::new(),
                    capabilities: muse_capabilities(),
                    error: Some(err.clone()),
                };
                *self.shared.status.lock().unwrap() = status.clone();
                let models = self.shared.models.lock().unwrap().clone();
                let upd = self.shared.client_update.lock().unwrap().clone();
                self.shared.emit(ProviderEvent::StatusChanged {
                    provider_id: "muse".into(),
                    status,
                    models,
                    client_update: upd,
                });
                err
            };
            let probe = MspProcess::spawn(&self.config, Arc::clone(&self.shared), true, None)
                .map_err(record_err)?;
            let init = probe.initialize(self.config.request_timeout_ms).await;
            let init = match init {
                Ok(v) => v,
                Err(e) => {
                    probe.shutdown().await;
                    return Err(record_err(e));
                }
            };
            let version = init
                .get("serverInfo")
                .and_then(|s| s.get("version"))
                .and_then(Value::as_str)
                .unwrap_or("1.1.1")
                .to_string();
            let listed = probe
                .call("model/list", json!({}), self.config.request_timeout_ms)
                .await
                .unwrap_or_default();
            // Probe which approval modes this Muse host accepts (Node's `probeModes`), so a host started under a
            // ceiling never advertises modes it refuses.
            let mut offered_modes = vec!["approval-required".to_string()];
            for runtime_mode in ["auto", "full-access"] {
                let params = json!({
                    "commandId": muse_command_id(),
                    "workspaceRoot": self.config.data_directory.to_string_lossy(),
                    "approvalMode": muse_approval_mode(Some(runtime_mode)),
                });
                if probe
                    .call("session/start", params, self.config.request_timeout_ms)
                    .await
                    .is_ok_and(|res| reads_as_session("session/start", &res))
                {
                    offered_modes.push(runtime_mode.to_string());
                }
            }
            probe.shutdown().await;

            let mut models = Vec::new();
            if let Some(arr) = listed.get("models").and_then(Value::as_array) {
                for entry in arr {
                    let raw = entry
                        .get("modelId")
                        .and_then(Value::as_str)
                        .unwrap_or("fixture-model");
                    let name = entry
                        .get("displayLabel")
                        .and_then(Value::as_str)
                        .unwrap_or(raw);
                    models.push(AgentModel {
                        id: public_provider_entity_id("muse", "model", raw),
                        name: name.to_string(),
                        provider: "Muse".into(),
                        provider_id: "muse".into(),
                        ready: true,
                        default_reasoning_effort: None,
                        reasoning_efforts: None,
                        runtime_modes: Some(offered_modes.clone()),
                        provider_modes: None,
                        supports_images: Some(true),
                    });
                }
            }

            let status = AgentProviderStatus {
                id: "muse".into(),
                name: "Muse".into(),
                connection: "connected".into(),
                version: version.clone(),
                capabilities: muse_capabilities(),
                error: None,
            };
            let upd = ClientUpdateRow {
                id: "muse".into(),
                installed: version,
                behind: false,
                can_install: false,
                channel: "unknown".into(),
                checked_at: Some(now_iso()),
                state: "idle".into(),
                ..Default::default()
            };
            *self.shared.status.lock().unwrap() = status.clone();
            *self.shared.models.lock().unwrap() = models.clone();
            *self.shared.client_update.lock().unwrap() = Some(upd.clone());
            self.shared.emit(ProviderEvent::StatusChanged {
                provider_id: "muse".into(),
                status,
                models,
                client_update: Some(upd),
            });
            Ok(())
        })
    }

    fn disconnect(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            self.shared.generation.fetch_add(1, Ordering::SeqCst);
            let mut procs = self.thread_procs.lock().await;
            let stopped: HashMap<_, _> = procs.drain().collect();
            // As Node's `finishDisconnect`: the next host shows what Muse still asks. Each is gone first, so none shows another card, and
            // no thread's next host starts until theirs are down, so none of its own goes with them.
            stopped.values().for_each(|host| host.gone.store(true, Ordering::SeqCst));
            self.shared.end_requests(|_, up| stopped.contains_key(&up.thread_id));
            drop(procs);
            for host in stopped.values() {
                host.shutdown().await;
            }
            let mut status = self.shared.status.lock().unwrap().clone();
            status.connection = "disconnected".into();
            *self.shared.status.lock().unwrap() = status.clone();
            let models = self.shared.models.lock().unwrap().clone();
            let upd = self.shared.client_update.lock().unwrap().clone();
            self.shared.emit(ProviderEvent::StatusChanged {
                provider_id: "muse".into(),
                status,
                models,
                client_update: upd,
            });
            Ok(())
        })
    }

    /// `session/setApprovalMode` gives it the chosen mode, now or before the next turn, or the send fails.
    fn session_mode(&self, thread_id: &str, started: bool, _saved: Option<&str>) -> crate::provider::SessionMode {
        use crate::provider::SessionMode::{Follows, NoSession};
        if started || self.shared.records.lock().unwrap().contains_key(thread_id) { Follows } else { NoSession }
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
        Box::pin(async move {
            let started = Instant::now();
            let (proc, muse_sid, _settings) = self.clear_of_moves(&req.thread_id, || self.open_for_send(&req)).await?;

            let mut input = vec![json!({ "type": "text", "text": req.text })];
            for att in &req.attachments {
                if att.handle.is_image() {
                    input.push(json!({
                        "type": "image",
                        "path": att.path.to_string_lossy(),
                        "mimeType": att.handle.mime_type,
                    }));
                } else {
                    input.push(json!({
                        "type": "text",
                        "text": format!("Attached file: {} ({})", att.handle.name, att.path.to_string_lossy()),
                    }));
                }
            }

            let active = self
                .shared
                .active_turns
                .lock()
                .unwrap()
                .get(&req.thread_id)
                .cloned();
            let mut params = json!({ "sessionId": muse_sid, "commandId": muse_command_id(), "input": input });
            let method = if let Some(turn) = &active {
                params["expectedTurnId"] = json!(turn);
                "turn/steer"
            } else {
                "turn/start"
            };
            let message_id = req.message_id.clone();
            let sent = {
                // Muse may have asked something since the open looked, or said its mode changed. A card goes up under the first
                // of these and a mode is asked for under the second, so neither comes between this look and the message.
                let requests = self.shared.requests.lock().unwrap();
                let mode = proc.mode.lock().unwrap();
                if requests.any_of(&req.thread_id) {
                    return Err(MUSE_REQUESTS_OPEN.into());
                }
                if *mode != HostMode::Confirmed(muse_approval_mode(req.runtime_mode.as_deref())) {
                    return Err(if active.is_some() { MUSE_TURN_MODE_UNKNOWN } else { MUSE_MODE_NOT_SET }.into());
                }
                self.shared.last_user_msg.lock().unwrap().insert(req.thread_id.clone(), message_id.clone());
                proc.send(method, params).map_err(|rejection| rejection.said(MUSE_SEND_LOST))?
            };
            let rpc = proc.reply(sent, self.config.request_timeout_ms).await;

            let latency = started.elapsed().as_millis() as u64;
            match rpc {
                Ok(res) => {
                    let turn_id = res
                        .get("turnId")
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                        .unwrap_or_else(|| Uuid::new_v4().to_string());
                    proc.turn_heard.store(true, Ordering::SeqCst);
                    self.shared.turn_taken(&proc, &req.thread_id, &turn_id);
                    Ok(SendMessageAck {
                        message_id,
                        turn_id,
                        status: "accepted".into(),
                        provider_latency_ms: latency,
                    })
                }
                Err(rejection) if rejection.message.starts_with("timeout:") => Ok(SendMessageAck {
                    message_id,
                    turn_id: Uuid::new_v4().to_string(),
                    status: "uncertain".into(),
                    provider_latency_ms: latency,
                }),
                Err(rejection) => Err(rejection.said(MUSE_SEND_LOST)),
            }
        })
    }

    fn answer_request(&self, req: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move { self.answer(&req).await })
    }

    fn interrupt(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let sid = self
                .shared
                .records
                .lock()
                .unwrap()
                .get(&thread_id)
                .map(|r| r.muse_session_id.clone())
                .ok_or_else(|| "Muse has no active session for this thread.".to_string())?;
            let proc = self.live_thread_process(&thread_id).await
            .ok_or_else(|| "Muse thread process is not running.".to_string())?;
            proc.call(
                "turn/interrupt",
                json!({ "commandId": muse_command_id(), "sessionId": sid }),
                self.config.request_timeout_ms,
            )
            .await?;
            Ok(())
        })
    }

    fn compact(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let sid = self
                .shared
                .records
                .lock()
                .unwrap()
                .get(&thread_id)
                .map(|r| r.muse_session_id.clone())
                .ok_or_else(|| "Muse has no active session for this thread.".to_string())?;
            let proc = self.live_thread_process(&thread_id).await
            .ok_or_else(|| "Muse thread process is not running.".to_string())?;
            proc.call(
                "session/compact",
                json!({ "commandId": muse_command_id(), "sessionId": sid }),
                self.config.request_timeout_ms,
            )
            .await?;
            Ok(())
        })
    }

    fn configure_thread(
        &self,
        thread_id: String,
        model_id: Option<String>,
        runtime_mode: Option<String>,
        _provider_mode: Option<String>,
        _reasoning_effort: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            self.clear_of_moves(&thread_id, || async {
                let proc = self.live_thread_process(&thread_id).await;
                let _settings = match &proc {
                    Some(proc) => Some(proc.settings.lock().await),
                    None => None,
                };
                // A thread with no session yet starts its first one as the coordinator then has it.
                let Some(rec) = self.shared.records.lock().unwrap().get(&thread_id).cloned() else {
                    return Ok(());
                };
                let mode = runtime_mode.as_deref().map(muse_node_runtime_mode);
                // Without a host that has the session open there is none to tell, and the next send says both. The mode waits as pending.
                let Some(proc) = proc.as_ref().filter(|proc| proc.tools.built.load(Ordering::SeqCst)) else {
                    if let Some(mode) = mode.filter(|mode| rec.extra.contains_key(PENDING_MODE) || rec.runtime_mode.as_deref() != Some(*mode)) {
                        self.shared.save_change(&thread_id, |record| drop(record.want_mode(Some(json!(mode)), Some(json!(false))))).map_err(|_| MUSE_MODE_UNSAVED)?;
                    }
                    return Ok(());
                };
                // As Node refuses it. The coordinator does too, but hears nothing of a turn that a resume found running.
                if proc.running(&thread_id) {
                    return Err(MUSE_BUSY.into());
                }
                if let Some(mode) = mode {
                    self.set_mode(proc, &thread_id, &rec.muse_session_id, mode).await.map_err(|rejection| rejection.map_or(MUSE_MODE_UNSAVED.into(), |rejection| rejection.said(MUSE_MODE_UNKNOWN)))?;
                }
                let model = model_id.as_deref().map(|model| parse_public_provider_entity_id(model).map_or(model.to_string(), |(_, _, raw)| raw.to_string()));
                if let Some(model) = model.filter(|model| rec.model_id.as_ref() != Some(model)) {
                    self.set_model(proc, &thread_id, &rec.muse_session_id, &model).await.map_err(|rejection| rejection.message)?;
                }
                Ok(())
            })
            .await
        })
    }
}

fn muse_capabilities() -> AgentCapabilities {
    AgentCapabilities {
        compact: Some(true),
        configure_thread: Some(true),
        interrupt: true,
        message_origin: true,
        observe: true,
        permissions: true,
        projects: true,
        questions: true,
        reconcile: true,
        skills: Some(false),
        steer: Some(true),
        submit: true,
        threads: true,
    }
}

/// Node's request ID for one stage of an approval (`museApprovalPending`): each stage is its own card.
fn muse_approval_card_id(approval_id: &str, requirement_id: &Value) -> String {
    let stage = json!([approval_id, requirement_id.get("approvalId").cloned().unwrap_or(Value::Null), requirement_id.get("sourceIndex").cloned().unwrap_or(Value::Null)]);
    format!("muse-approval-{}", crate::providers::hex_encode(&Sha256::digest(stage.to_string().as_bytes())))
}

/// A question's key among a thread's requests, apart from an approval's of the same ID, as Node's is.
fn muse_question_key(user_input_id: &Value) -> String {
    muse_id("input", user_input_id.as_str().unwrap_or_default())
}

/// What an approval asks, as Node's `approvalText` says it but for a file whose access is not named: the file, the host or the command Muse names, and only the tool for any
/// other kind, whose fields could say anything. Nothing is cut, and a command stands alone, since this card shows nothing else of it.
fn muse_approval_text(approval: &Value) -> String {
    let subject = &approval["subject"];
    let said = |field: &str| subject[field].as_str().filter(|said| !said.is_empty());
    let asked = match subject["kind"].as_str() {
        Some("shell") => said("command").map(str::to_string),
        // Only where Muse says so: Node calls anything but a write a read, and MSP lets an edit come with no access named.
        Some("fileAccess") => said("path").map(|path| {
            let access = match said("access") {
                Some("read") => "Read",
                Some("write") => "Write to",
                _ => "Use",
            };
            format!("{access} {path}")
        }),
        Some("network") => said("host").map(|host| format!("Connect to {host}{}", whole(&subject["port"]).filter(|port| *port != 0).map_or(String::new(), |port| format!(":{port}")))),
        _ => None,
    };
    asked.unwrap_or_else(|| format!("Use {}", approval["toolName"].as_str().unwrap_or("Muse")))
}

/// An approval as the thread's card for its current stage.
fn muse_approval_card(card_id: &str, approval: &Value) -> Value {
    let text = muse_approval_text(approval);
    json!({
        "id": card_id,
        "kind": "permission",
        "text": text,
        "since": now_iso(),
        "options": [
            { "id": "allow", "label": "Allow" },
            { "id": "deny", "label": "Deny" }
        ],
        "permissionChoices": [
            { "id": "allow", "kind": "allow-once", "label": "Allow once" },
            { "id": "deny", "kind": "deny", "label": "Deny" }
        ],
        "context": {
            "toolName": approval.get("toolName").and_then(Value::as_str).unwrap_or("bash"),
            "summary": text,
        }
    })
}

/// Which stage of its approval a requirement is.
fn requirement_stage(requirement_id: &Value) -> i64 {
    whole(&requirement_id["sourceIndex"]).unwrap_or(0)
}

fn muse_id(kind: &str, key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("muse:{kind}:{key}").as_bytes());
    format!("muse-{kind}-{}", crate::providers::hex_encode(&hasher.finalize()))
}

fn load_muse_records(data_directory: &Path) -> HashMap<String, MuseThreadRecord> {
    let mut records: HashMap<String, MuseThreadRecord> = crate::providers::load_thread_records(&data_directory.join(MUSE_THREADS_FILE), crate::providers::parse_serde_record);
    for record in records.values_mut() {
        let answered = record.extra.get("answeredRequestIds").and_then(Value::as_array).into_iter().flatten();
        record.answered_ids = answered.filter_map(Value::as_str).map(str::to_string).collect();
    }
    records
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::thread_tools::test_support::{failing, one_thread};
    use crate::thread_tools::{McpHeader, ThreadMcpServer};

    const FAKE_MUSE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeMuseAgent.mjs");

    fn send(thread_id: &str, message_id: &str, cwd: &Path) -> SendMessageRequest {
        SendMessageRequest {
            thread_id: thread_id.into(),
            record_seed: crate::provider::ThreadRecordSeed { project_id: "project-1".into(), title: "T".into(), created_at: "2026-12-01T10:00:00.000Z".into() },
            message_id: message_id.into(),
            cwd: cwd.to_string_lossy().into_owned(),
            model_id: None,
            reasoning_effort: None,
            runtime_mode: Some("approval-required".into()),
            provider_mode: None,
            text: "Hello".into(),
            command_id: format!("c-{message_id}"),
            draft_id: format!("d-{message_id}"),
            attachments: Vec::new(),
            owlet_instructions: None,
        }
    }

    /// A Muse adapter on the fake, in a fresh folder, with `script` as its `script.json`.
    fn fake(script: Value) -> (tempfile::TempDir, MuseAdapter) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("script.json"), script.to_string()).unwrap();
        let adapter = MuseAdapter::new(MuseAdapterConfig::fake(dir.path().to_path_buf(), FAKE_MUSE.into()));
        (dir, adapter)
    }

    /// Every frame of `method` the fake's thread hosts were sent, in order.
    fn frames(root: &Path, method: &str) -> Vec<Value> {
        std::fs::read_to_string(root.join("requests.jsonl"))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|frame| frame["method"].as_str() == Some(method))
            .collect()
    }

    /// Every turn, steer, model and permission mode the fake's thread hosts were asked for, in order, a mode by its name.
    fn asked(root: &Path) -> Vec<String> {
        let kept = |line: &str| {
            let frame: Value = serde_json::from_str(line).unwrap();
            match frame["method"].as_str()? {
                "turn/start" => Some("turn".to_string()),
                "turn/steer" => Some("steer".to_string()),
                "session/setModel" => Some("model".to_string()),
                "session/setApprovalMode" => frame["params"]["mode"].as_str().map(str::to_string),
                _ => None,
            }
        };
        std::fs::read_to_string(root.join("requests.jsonl")).unwrap_or_default().lines().filter_map(kept).collect()
    }

    /// Ends the thread's running turn, so its next message starts one.
    async fn turn_over(root: &Path, adapter: &MuseAdapter) {
        act(root, adapter, "t", json!({ "type": "complete", "text": "Reply" })).await;
        let deadline = Instant::now() + Duration::from_secs(10);
        while adapter.shared.active_turns.lock().unwrap().contains_key("t") && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    async fn frames_soon(root: &Path, method: &str, count: usize) -> Vec<Value> {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let found = frames(root, method);
            if found.len() >= count || Instant::now() > deadline {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Hands the fake one driver action for the thread's session and waits until its host has taken it.
    async fn act(root: &Path, adapter: &MuseAdapter, thread_id: &str, action: Value) {
        act_on(root, &adapter.shared.session_of(thread_id).unwrap(), action).await;
    }

    async fn act_on(root: &Path, session: &str, mut action: Value) {
        action["id"] = json!(Uuid::new_v4().to_string());
        action["sessionId"] = json!(session);
        let control = root.join("control.json");
        std::fs::write(&control, action.to_string()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while control.exists() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(!control.exists(), "the fake took the action");
    }

    /// Has a thread's host say one notification, and waits until it was read, or until the host is over.
    async fn say(root: &Path, adapter: &MuseAdapter, thread_id: &str, method: &str, params: Value) {
        let line = json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string();
        act(root, adapter, thread_id, json!({ "type": "line", "line": line })).await;
        let host = adapter.thread_procs.lock().await[thread_id].clone();
        let _ = host.call("session/list", json!({}), 10_000).await;
    }

    /// The next card the adapter shows, skipping every other event.
    async fn next_card(events: &mut mpsc::UnboundedReceiver<ProviderEvent>) -> Option<Value> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            match tokio::time::timeout_at(deadline, events.recv()).await {
                Ok(Some(ProviderEvent::RequestOpened { request, .. })) => return Some(request),
                Ok(Some(_)) => continue,
                _ => return None,
            }
        }
    }

    /// Every event the adapter sends until one `done` accepts, that one last; empty if none comes in time.
    async fn events_until(events: &mut mpsc::UnboundedReceiver<ProviderEvent>, done: impl Fn(&ProviderEvent) -> bool) -> Vec<ProviderEvent> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        let mut seen = Vec::new();
        loop {
            match tokio::time::timeout_at(deadline, events.recv()).await {
                Ok(Some(event)) => {
                    let last = done(&event);
                    seen.push(event);
                    if last {
                        return seen;
                    }
                }
                _ => return Vec::new(),
            }
        }
    }

    /// The servers a start or resume carried, by name.
    fn servers(frame: &Value) -> Option<&Map<String, Value>> {
        frame["params"].get("config").map(|config| config["mcpServers"].as_object().expect("mcpServers"))
    }

    fn suffixed(name: &str, server: &str) -> bool {
        name.strip_prefix(server).and_then(|rest| rest.strip_prefix('_')).is_some_and(|suffix| suffix.len() == 10 && suffix.chars().all(|c| c.is_ascii_hexdigit()))
    }

    #[test]
    fn a_threads_servers_go_in_msp_form_under_names_only_this_run_knows() {
        let scoped = [ScopedServer {
            server: ThreadMcpServer {
                name: "sotto_watcher".into(),
                url: "http://127.0.0.1:4100/mcp".into(),
                headers: vec![McpHeader { name: "Authorization".into(), value: "Bearer t".into() }],
            },
            tool_names: vec!["tell_watcher".into(), "ready_to_merge".into()],
            timeout_ms: Some(360_000),
        }];
        let tools = muse_session_tools(&scoped, "0a1b2c3d4e", 300).unwrap();
        assert_eq!(
            tools.config,
            Some(json!({ "mcpServers": { "sotto_watcher_0a1b2c3d4e": {
                "transport": "streamableHttp",
                "url": "http://127.0.0.1:4100/mcp",
                "mode": "required",
                "headers": { "Authorization": "Bearer t", "Sotto-Tool-Wait": "300" },
            } } }))
        );
        assert!(!format!("{tools:?}").contains("Bearer"), "its Debug never shows a token: {tools:?}");
        assert!(muse_session_tools(&[], "0a1b2c3d4e", 300).unwrap().config.is_none(), "no server, no config");
        // Muse would show these changed, or as another server's, so they are refused.
        for server in ["sotto-watcher", "sotto__watcher", "_sotto", "sotto_", "sotto é"] {
            assert!(muse_session_server_name(server, "0a1b2c3d4e").is_err(), "{server}");
        }
        let suffix = muse_server_suffix();
        assert!(suffixed(&format!("s_{suffix}"), "s") && suffix != muse_server_suffix());
        assert!(grants_session_mcp(&json!({ "grantedCapabilities": ["sessionMcp"] })));
        assert!(!grants_session_mcp(&json!({ "grantedCapabilities": [] })) && !grants_session_mcp(&json!({})));
    }

    #[test]
    fn a_copys_rebuilt_messages_are_saved_only_by_string_ids() {
        let items = json!([
            { "itemId": "u-1", "kind": "userMessage" },
            { "itemId": 7, "kind": "agentMessage" },
            { "itemId": "a-1", "kind": "agentMessage" },
            { "itemId": "c-1", "kind": "compaction" },
        ]);
        assert_eq!(muse_rebuilt_messages(items.as_array().unwrap()), [json!("u-1"), json!("a-1")]);
    }

    /// A thread's first start carries its servers when the host granted `sessionMcp`, and never again on that host; a
    /// thread no server answers for, and a host that did not grant it, get none. A host that opened the session never
    /// resumes it, so a steer there goes through even when Muse would refuse a resume.
    #[tokio::test]
    async fn a_session_is_given_its_servers_once_where_the_host_takes_them() {
        for granted in [true, false] {
            let (dir, adapter) = fake(json!({ "sessionMcp": granted }));
            adapter.use_thread_tools(one_thread("t"));
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            std::fs::write(dir.path().join("script.json"), json!({ "sessionMcp": granted, "rejectResume": true }).to_string()).unwrap();
            adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
            assert_eq!(frames(dir.path(), "turn/steer").len(), 1, "m-2 steers m-1's turn");
            adapter.send_message(send("other", "m-3", dir.path())).await.unwrap();
            for init in frames(dir.path(), "initialize") {
                assert_eq!(init["params"]["capabilities"]["requestedCapabilities"], json!(["sessionMcp"]));
            }
            let starts = frames(dir.path(), "session/start");
            assert_eq!(starts.len(), 2);
            if granted {
                let given = servers(&starts[0]).expect("t's start carries its servers");
                assert_eq!(given.len(), 1);
                let (name, server) = given.iter().next().unwrap();
                assert!(suffixed(name, "sotto_watcher"), "{name}");
                assert_eq!(
                    server,
                    &json!({ "transport": "streamableHttp", "url": "http://127.0.0.1:4100/mcp", "mode": "required", "headers": { "Authorization": "Bearer t", "Sotto-Tool-Wait": "300" } })
                );
            } else {
                assert_eq!(servers(&starts[0]), None, "a host that did not grant sessionMcp is given none");
            }
            assert_eq!(servers(&starts[1]), None, "no server answers for this thread");
            assert!(frames(dir.path(), "session/resume").is_empty(), "a host that started the session never resumes it");
            let _ = adapter.disconnect().await;
        }
    }

    /// A new host resumes the session with its servers again under the run's names, as Muse keeps none across hosts, until
    /// a resume goes through; a Climb judge and a personal chat are given none.
    #[tokio::test]
    async fn a_new_host_gives_the_servers_again_but_never_to_a_judge_or_a_personal_chat() {
        let (dir, adapter) = fake(json!({}));
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let first = servers(&frames(dir.path(), "session/start")[0]).unwrap().clone();
        adapter.disconnect().await.unwrap();
        std::fs::write(dir.path().join("script.json"), json!({ "rejectResume": true }).to_string()).unwrap();
        // A refused resume fails the send with Muse's own words, as Node's open throws, and no turn is started on it.
        assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), "Scripted resume refusal");
        assert_eq!(frames(dir.path(), "turn/start").len(), 1);
        std::fs::write(dir.path().join("script.json"), "{}").unwrap();
        adapter.send_message(send("t", "m-3", dir.path())).await.unwrap();
        adapter.send_message(send("t", "m-4", dir.path())).await.unwrap();
        let resumes: Vec<Option<Map<String, Value>>> = frames(dir.path(), "session/resume").iter().map(|frame| servers(frame).cloned()).collect();
        assert_eq!(resumes, [Some(first.clone()), Some(first)], "a cold resume carries them until one goes through, and the host it opened never resumes again");
        for (key, value) in [("councilJudge", json!(true)), ("kind", json!("personal"))] {
            adapter.disconnect().await.unwrap();
            {
                let mut records = adapter.shared.records.lock().unwrap();
                let extra = &mut records.get_mut("t").unwrap().extra;
                extra.remove("councilJudge");
                extra.insert(key.into(), value);
            }
            adapter.send_message(send("t", &format!("m-{key}"), dir.path())).await.unwrap();
            assert_eq!(servers(frames(dir.path(), "session/resume").last().unwrap()), None, "{key}");
        }
        let _ = adapter.disconnect().await;
    }

    /// One server that cannot answer fails the launch before Muse is asked to start anything.
    #[tokio::test]
    async fn a_server_that_cannot_answer_fails_the_launch() {
        let (dir, adapter) = fake(json!({}));
        adapter.use_thread_tools(failing());
        assert_eq!(adapter.send_message(send("t", "m-1", dir.path())).await.unwrap_err(), "The tool server could not start.");
        assert!(frames(dir.path(), "session/start").is_empty());
        let _ = adapter.disconnect().await;
    }

    /// A later stage of a prompt the user answered is theirs too, on a card of its own, as Node keys each stage. The answer
    /// to the stage before, sent again, finds no card, so it never approves a stage the user has not seen, and an update
    /// for the stage they answered brings nothing back.
    #[tokio::test]
    async fn a_later_stage_of_a_prompt_the_user_answered_is_a_card_of_its_own() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy", "stages": 2 })).await;
        let first = next_card(&mut events).await.unwrap();
        let answer = |card: &Value| AnswerRequestInput {
            thread_id: "t".into(),
            request_id: card["id"].as_str().unwrap().into(),
            answer: String::new(),
            approved: Some(true),
            permission_choice: None,
            question_answers: None,
            skipped: None,
        };
        adapter.answer_request(answer(&first)).await.unwrap();
        let second = next_card(&mut events).await.expect("the second stage is shown");
        assert_eq!(second["text"], "make deploy (stage 2)");
        assert_ne!(second["id"], first["id"], "each stage is its own card");
        while let Ok(event) = events.try_recv() {
            assert!(!matches!(&event, ProviderEvent::RequestCleared { request_id, .. } if *request_id == second["id"]), "the answer to the first stage leaves the second: {event:?}");
        }
        assert!(adapter.answer_request(answer(&first)).await.is_err(), "the first stage's answer, sent again, finds no card");
        assert_eq!(frames(dir.path(), "approval/decide").len(), 1, "and approves nothing");
        let approval = frames(dir.path(), "approval/decide")[0]["params"]["approvalId"].clone();
        let session = adapter.shared.records.lock().unwrap()["t"].muse_session_id.clone();
        let choices = json!([{ "choiceId": "yes", "decision": "approved", "label": "Allow once", "scope": "once" }]);
        let earlier = json!({ "sessionId": session, "approvalId": approval, "subject": { "kind": "shell", "command": "make deploy" }, "availableChoices": choices, "currentRequirementId": { "approvalId": approval, "sourceIndex": 0 } });
        adapter.shared.hear_request("approval/updated", &earlier, "t", &adapter.thread_procs.lock().await["t"]);
        assert!(!std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(event, ProviderEvent::RequestOpened { .. })), "no card for the stage the user answered");
        adapter.answer_request(answer(&second)).await.unwrap();
        let stages: Vec<Value> = frames(dir.path(), "approval/decide").iter().map(|frame| frame["params"]["requirementId"]["sourceIndex"].clone()).collect();
        assert_eq!(stages, [json!(0), json!(1)]);
        let _ = adapter.disconnect().await;
    }

    /// A stage Muse writes as 1.0 is the card Node has for 1, and is answered as 1.
    #[tokio::test]
    async fn a_stage_written_as_a_decimal_is_the_whole_one() {
        let (dir, adapter) = fake(json!({}));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let mut approval = unknown_approval(&adapter, 1);
        let whole = muse_approval_card_id("gone-1", &approval["currentRequirementId"]);
        approval["currentRequirementId"]["sourceIndex"] = json!(1.0);
        ask(&adapter, &approval).await;
        assert!(adapter.shared.requests.lock().unwrap().cards.contains_key(&whole));
        assert_eq!(held_approval(&adapter)["currentRequirementId"]["sourceIndex"], json!(1));
        let _ = adapter.disconnect().await;
    }

    /// What Muse calls the thread's own tool, by the name its servers went by in its first start.
    fn own_tool(dir: &Path) -> String {
        let server = servers(&frames(dir, "session/start")[0]).unwrap().keys().next().unwrap().clone();
        format!("mcp__{server}__tell_watcher")
    }

    /// Starts the thread's first turn and has Muse ask about the thread's own tool. Answers the card.
    async fn own_tool_card(dir: &Path, adapter: &MuseAdapter, events: &mut mpsc::UnboundedReceiver<ProviderEvent>) -> Value {
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir)).await.unwrap();
        act(dir, adapter, "t", json!({ "type": "tool-permission", "toolName": own_tool(dir) })).await;
        next_card(events).await.unwrap()
    }

    /// An approval as the thread's host hears Muse ask for it.
    async fn ask(adapter: &MuseAdapter, approval: &Value) {
        let host = adapter.thread_procs.lock().await["t"].clone();
        adapter.shared.show("t", MuseAsk::Approval(approval.clone()), &host, None);
    }

    /// Node's `answeredRequestIds` as the thread's saved record has it.
    fn answered_ids(root: &Path) -> Vec<Value> {
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(root.join(MUSE_THREADS_FILE)).unwrap()).unwrap();
        saved["t"]["answeredRequestIds"].as_array().cloned().unwrap_or_default()
    }

    /// What each decision Muse was sent chose, in order.
    fn choices(root: &Path) -> Vec<String> {
        frames(root, "approval/decide").iter().map(|frame| frame["params"]["choiceId"].as_str().unwrap_or_default().to_string()).collect()
    }

    fn script(root: &Path, script: Value) {
        std::fs::write(root.join("script.json"), script.to_string()).unwrap();
    }

    /// Where the user's answer to the card stands, if the card is up.
    fn stands(adapter: &MuseAdapter, card: &Value) -> Option<CardAnswer> {
        adapter.shared.requests.lock().unwrap().cards.get(card["id"].as_str().unwrap()).map(|request| request.answer)
    }

    /// Has the card stand as if an answer to it did.
    fn put_answer(adapter: &MuseAdapter, card: &Value, stands: CardAnswer) {
        adapter.shared.requests.lock().unwrap().cards.get_mut(card["id"].as_str().unwrap()).unwrap().answer = stands;
    }

    fn on_its_way(adapter: &MuseAdapter, card: &Value) -> bool {
        matches!(stands(adapter, card), Some(CardAnswer::Sent(_)))
    }

    fn approve(card: &Value) -> AnswerRequestInput {
        AnswerRequestInput { approved: Some(true), ..deny(card) }
    }

    /// An approval the fake never raised, at one stage, on the thread's session.
    fn unknown_approval(adapter: &MuseAdapter, stage: i64) -> Value {
        let session = adapter.shared.records.lock().unwrap()["t"].muse_session_id.clone();
        json!({ "sessionId": session, "approvalId": "gone-1", "toolName": "bash", "subject": { "kind": "shell", "command": format!("stage {stage}") },
            "availableChoices": [], "currentRequirementId": { "approvalId": "gone-1", "sourceIndex": stage } })
    }

    fn deny(card: &Value) -> AnswerRequestInput {
        AnswerRequestInput {
            thread_id: "t".into(),
            request_id: card["id"].as_str().unwrap().into(),
            answer: String::new(),
            approved: Some(false),
            permission_choice: None,
            question_answers: None,
            skipped: None,
        }
    }

    /// Sotto answers none of Muse's approvals by itself, not even one for the thread's own tool that Muse would allow once.
    /// Asked for, asked again, at a later stage, on the thread's next host and in the next run, it is a card, and Muse is sent
    /// a decision only when the user answers.
    #[tokio::test]
    async fn only_the_users_answer_is_sent_to_muse() {
        let (dir, first) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *first.shared.events_tx.lock().unwrap() = Some(tx.clone());
        first.use_thread_tools(one_thread("t"));
        first.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &first, "t", json!({ "type": "tool-permission", "toolName": own_tool(dir.path()), "stages": 4 })).await;
        let mut card = next_card(&mut events).await.unwrap();
        assert_eq!(card["text"], json!(format!("Use {}", own_tool(dir.path()))));
        let next = MuseAdapter::new(MuseAdapterConfig::fake(dir.path().to_path_buf(), FAKE_MUSE.into()));
        for (opens, adapter) in [(None, &first), (Some("m-2"), &first), (Some("m-3"), &next)] {
            if let Some(message) = opens {
                act(dir.path(), &first, "t", json!({ "type": "exit" })).await;
                host_gone(&first).await;
                while events.try_recv().is_ok() {}
                *adapter.shared.events_tx.lock().unwrap() = Some(tx.clone());
                adapter.use_thread_tools(one_thread("t"));
                assert_eq!(adapter.send_message(send("t", message, dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN);
                assert!(servers(frames(dir.path(), "session/resume").last().unwrap()).is_some(), "the new host was given the tool");
                assert_eq!(next_card(&mut events).await.unwrap()["id"], card["id"]);
            }
            act(dir.path(), adapter, "t", json!({ "type": "repeat-permission" })).await;
            act(dir.path(), adapter, "t", json!({ "type": "permission-update" })).await;
            let later = next_card(&mut events).await.unwrap();
            assert_ne!(later["id"], card["id"], "the next stage is a card of its own, and the repeat opened none");
            card = later;
            assert_eq!(stands(adapter, &card), Some(CardAnswer::Open));
        }
        // Whatever Sotto had sent by itself reached the fake before what this has it do.
        act(dir.path(), &next, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
        assert_eq!(next_card(&mut events).await.unwrap()["text"], "rm -rf build");
        assert!(frames(dir.path(), "approval/decide").is_empty());
        next.answer_request(approve(&card)).await.unwrap();
        let decided = frames(dir.path(), "approval/decide");
        assert_eq!(decided.iter().map(|frame| (&frame["params"]["choiceId"], &frame["params"]["requirementId"]["sourceIndex"])).collect::<Vec<_>>(), [(&json!("yes"), &json!(3))]);
        let _ = next.disconnect().await;
    }

    /// The user's answer takes its card before it waits for anything. While it waits for the host map, which another
    /// thread's host can hold as it starts, Muse asking again opens no second card and a second answer is not taken.
    #[tokio::test]
    async fn a_prompt_asked_again_while_its_answer_waits_opens_no_second_card() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let card = own_tool_card(dir.path(), &adapter, &mut events).await;
        let held = adapter.thread_procs.lock().await;
        let answering = adapter.answer_request(deny(&card));
        let asking = async {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !on_its_way(&adapter, &card) && Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert!(on_its_way(&adapter, &card), "the card stays while its answer is on its way");
            // One that went would wait for the host map, which this test holds.
            let second = tokio::time::timeout(Duration::from_secs(10), adapter.answer_request(approve(&card))).await;
            assert_eq!(second, Ok(Err(MUSE_ANSWER_ON_ITS_WAY.into())), "and takes no second one");
            act(dir.path(), &adapter, "t", json!({ "type": "repeat-permission" })).await;
            act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
            let next = next_card(&mut events).await;
            drop(held);
            next
        };
        let (answered, next) = tokio::join!(answering, asking);
        answered.unwrap();
        assert_eq!(next.unwrap()["text"], "rm -rf build", "no card for the repeat");
        assert_eq!(choices(dir.path()), ["no"]);
        let _ = adapter.disconnect().await;
    }

    /// An answer Muse refused leaves the card to be answered again. One a disconnect took down is answered once the next host
    /// shows it.
    #[tokio::test]
    async fn an_answer_that_did_not_go_leaves_its_card() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let card = own_tool_card(dir.path(), &adapter, &mut events).await;
        script(dir.path(), json!({ "rejectApprovalChoice": true }));
        assert_eq!(adapter.answer_request(deny(&card)).await.unwrap_err(), "This choice was rejected");
        assert_eq!(stands(&adapter, &card), Some(CardAnswer::Open));
        script(dir.path(), json!({}));
        act(dir.path(), &adapter, "t", json!({ "type": "repeat-permission" })).await;
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
        let other = next_card(&mut events).await.unwrap();
        assert_eq!(other["text"], "rm -rf build");
        assert_eq!(choices(dir.path()), ["no"]);
        adapter.answer_request(deny(&card)).await.unwrap();
        assert_eq!(choices(dir.path()), ["no", "no"], "a second press is delivered");
        assert_eq!(stands(&adapter, &card), None);
        adapter.disconnect().await.unwrap();
        assert_eq!(adapter.answer_request(deny(&other)).await.unwrap_err(), MUSE_REQUEST_OVER);
        assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN);
        adapter.answer_request(deny(&other)).await.unwrap();
        assert_eq!(choices(dir.path()), ["no", "no", "no"], "and goes once there is one");
        let _ = adapter.disconnect().await;
    }

    /// A host that goes while the answer waits takes the card with it, and nothing is saved of an answer that never went.
    #[tokio::test]
    async fn an_answer_whose_host_went_is_not_saved() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let card = own_tool_card(dir.path(), &adapter, &mut events).await;
        let held = adapter.thread_procs.lock().await;
        let host = held["t"].clone();
        let answering = adapter.answer_request(deny(&card));
        let going = async {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !on_its_way(&adapter, &card) && Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            adapter.shared.host_lost("t", THREAD_PROCESS_LOST);
            host.gone.store(true, Ordering::SeqCst);
            drop(held);
        };
        let (answered, ()) = tokio::join!(answering, going);
        assert_eq!(answered.unwrap_err(), MUSE_NOT_RUNNING);
        assert_eq!(stands(&adapter, &card), None, "the card is not put back for a host that went");
        assert!(!answered_ids(dir.path()).contains(&card["id"]));
        let _ = adapter.disconnect().await;
    }

    /// After an answer Muse may or may not have taken, the next press first reads whether Muse still asks, and goes only if it
    /// does.
    #[tokio::test]
    async fn an_answer_muse_may_have_taken_is_checked_before_another_goes() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let card = own_tool_card(dir.path(), &adapter, &mut events).await;
        script(dir.path(), json!({ "loseApprovalDecide": true }));
        assert_eq!(adapter.answer_request(deny(&card)).await.unwrap_err(), MUSE_ANSWER_UNKNOWN);
        assert_eq!(stands(&adapter, &card), Some(CardAnswer::Unknown));
        act(dir.path(), &adapter, "t", json!({ "type": "repeat-permission" })).await;
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
        assert_eq!(next_card(&mut events).await.unwrap()["text"], "rm -rf build");
        assert_eq!((choices(dir.path()), frames(dir.path(), "approval/listPending").len()), (vec!["no".to_string()], 0));
        script(dir.path(), json!({ "rejectPendingList": true }));
        assert_eq!(adapter.answer_request(deny(&card)).await.unwrap_err(), MUSE_REQUESTS_UNREAD);
        assert_eq!((stands(&adapter, &card), choices(dir.path()).len()), (Some(CardAnswer::Unknown), 1), "nothing more goes unread");
        script(dir.path(), json!({}));
        adapter.answer_request(deny(&card)).await.unwrap();
        assert_eq!(frames(dir.path(), "approval/listPending").len(), 2);
        assert_eq!(choices(dir.path()), ["no", "no"], "Muse still asked, so the second press went");
        // One Muse no longer holds: its earlier answer settled it, and nothing more is sent.
        ask(&adapter, &unknown_approval(&adapter, 0)).await;
        let card = next_card(&mut events).await.unwrap();
        put_answer(&adapter, &card, CardAnswer::Unknown);
        assert_eq!(adapter.answer_request(deny(&card)).await.unwrap_err(), MUSE_REQUEST_OVER);
        assert_eq!(stands(&adapter, &card), None);
        assert_eq!(choices(dir.path()).len(), 2);
        let _ = adapter.disconnect().await;
    }

    /// What becomes of an answer settles that answer, in its own thread. One that comes late says nothing of a later answer to the
    /// card, which the thread's next host has shown again, nor takes back that Muse may have one.
    #[tokio::test]
    async fn what_becomes_of_an_answer_settles_only_that_one() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let card = own_tool_card(dir.path(), &adapter, &mut events).await;
        let (shared, id) = (&adapter.shared, card["id"].as_str().unwrap());
        let (_, stood, first) = shared.begin_answer("t", id, false).unwrap();
        assert_eq!(stood, CardAnswer::Open);
        shared.save_answered("t", id).unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "exit" })).await;
        host_gone(&adapter).await;
        for settled in [CardAnswer::Unknown, CardAnswer::Open] {
            assert!(!shared.set_answer("t", id, first, settled), "its card is gone");
        }
        assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN);
        let (_, stood, second) = shared.begin_answer("t", id, true).unwrap();
        assert_eq!(stood, CardAnswer::Unknown);
        assert!(!shared.set_answer("t", id, first, CardAnswer::Open) && !shared.set_answer("other", id, second, CardAnswer::Open));
        assert_eq!((stands(&adapter, &card), answered_ids(dir.path())), (Some(second), vec![card["id"].clone()]), "the later answer is still on its way");
        assert!(shared.set_answer("t", id, second, CardAnswer::Open));
        assert_eq!((stands(&adapter, &card), answered_ids(dir.path())), (Some(CardAnswer::Open), vec![]));
        let _ = adapter.disconnect().await;
    }

    async fn host_gone(adapter: &MuseAdapter) {
        let host = adapter.thread_procs.lock().await["t"].clone();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !host.gone.load(Ordering::SeqCst) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(host.gone.load(Ordering::SeqCst));
    }

    /// A card's ID is saved while Muse may have the user's answer to it, as Node saves it, and taken back once Muse refused the
    /// answer, so the next run, of either host program, shows what Muse still holds as a card the user can answer: one Muse
    /// may have an answer to is checked first, and the rest are as nobody answered them. Every other ID saved stays.
    #[tokio::test]
    async fn a_cards_id_is_saved_only_while_muse_may_have_its_answer() {
        for (case, kept) in [("only shown", false), ("refused", false), ("moved on", false), ("lost", true), ("exited", true)] {
            let (dir, adapter) = fake(json!({}));
            let (tx, mut events) = mpsc::unbounded_channel();
            *adapter.shared.events_tx.lock().unwrap() = Some(tx.clone());
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            let node = [json!("muse-approval-of-nodes"), json!("r-1")];
            adapter.shared.records.lock().unwrap().get_mut("t").unwrap().extra.insert("answeredRequestIds".into(), json!(node));
            adapter.shared.save_records();
            act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy", "stages": 2 })).await;
            let card = next_card(&mut events).await.unwrap();
            let said = match case {
                "refused" => Some((json!({ "rejectApprovalChoice": true }), "This choice was rejected")),
                "moved on" => Some((json!({ "rejectPendingList": true }), MUSE_REQUEST_CHANGED)),
                "lost" => Some((json!({ "loseApprovalDecide": true }), MUSE_ANSWER_UNKNOWN)),
                "exited" => Some((json!({ "exitOnApprovalDecide": true }), MUSE_ANSWER_UNKNOWN)),
                _ => None,
            };
            if case == "moved on" {
                act(dir.path(), &adapter, "t", json!({ "type": "permission-update", "silent": true })).await;
            }
            if let Some((scripted, said)) = said {
                script(dir.path(), scripted);
                assert_eq!(adapter.answer_request(approve(&card)).await.unwrap_err(), said, "{case}");
            }
            let saved = [&node[..], if kept { std::slice::from_ref(&card["id"]) } else { &[] }].concat();
            assert_eq!(answered_ids(dir.path()), saved, "{case}");
            adapter.disconnect().await.unwrap();
            script(dir.path(), json!({}));
            let next = MuseAdapter::new(MuseAdapterConfig::fake(dir.path().to_path_buf(), FAKE_MUSE.into()));
            *next.shared.events_tx.lock().unwrap() = Some(tx);
            assert_eq!(next.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN);
            let shown = next_card(&mut events).await.unwrap();
            assert_eq!(shown["id"] == card["id"], case != "moved on");
            assert_eq!(stands(&next, &shown), Some(if kept { CardAnswer::Unknown } else { CardAnswer::Open }), "{case}");
            let (reads, sent) = (frames(dir.path(), "approval/listPending").len(), choices(dir.path()).len());
            next.answer_request(deny(&shown)).await.unwrap();
            assert_eq!((frames(dir.path(), "approval/listPending").len(), choices(dir.path()).len()), (reads + usize::from(kept), sent + 1), "{case}");
            assert_eq!(answered_ids(dir.path()), [&node[..], std::slice::from_ref(&shown["id"])].concat(), "one Muse took stays, as Node's does: {case}");
            let _ = next.disconnect().await;
        }
    }

    /// An answer that cannot be saved is not sent, as Node sends none, and its card is the user's to answer again.
    #[tokio::test]
    async fn an_answer_that_cannot_be_saved_is_not_sent() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        // Nothing can be renamed over a folder.
        let records = dir.path().join(MUSE_THREADS_FILE);
        std::fs::remove_file(&records).unwrap();
        std::fs::create_dir(&records).unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy" })).await;
        let card = next_card(&mut events).await.unwrap();
        assert_eq!(adapter.answer_request(deny(&card)).await.unwrap_err(), MUSE_ANSWER_UNSAVED);
        assert_eq!((stands(&adapter, &card), choices(dir.path())), (Some(CardAnswer::Open), vec![]));
        assert!(!adapter.shared.records.lock().unwrap()["t"].answered(card["id"].as_str().unwrap()), "nor kept for a later write");
        std::fs::remove_dir(&records).unwrap();
        adapter.answer_request(deny(&card)).await.unwrap();
        assert_eq!(choices(dir.path()), ["no"]);
        assert!(answered_ids(dir.path()).contains(&card["id"]), "and is saved now");
        let _ = adapter.disconnect().await;
    }

    /// Two first sends at once open one session.
    #[tokio::test]
    async fn two_first_sends_start_one_session() {
        let (dir, adapter) = fake(json!({}));
        let (first, second) = tokio::join!(adapter.send_message(send("t", "m-1", dir.path())), adapter.send_message(send("t", "m-2", dir.path())));
        first.unwrap();
        second.unwrap();
        assert_eq!(frames(dir.path(), "session/start").len(), 1);
        let _ = adapter.disconnect().await;
    }

    /// Every new host reads what Muse still holds as it opens the session, whatever its resume says. A card for an approval
    /// Muse holds comes back, and the send that brought it back starts no turn, in Node's words. One Muse no longer holds does
    /// not. A host that has the session open reads nothing, and one that cannot say takes no turn.
    #[tokio::test]
    async fn a_new_host_shows_what_muse_still_asks() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let counts = || (frames(dir.path(), "approval/listPending").len(), frames(dir.path(), "turn/start").len());
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        assert_eq!(counts(), (0, 1), "a session just started holds nothing");
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy" })).await;
        let card = next_card(&mut events).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "exit" })).await;
        host_gone(&adapter).await;
        assert_eq!(stands(&adapter, &card), None);
        script(dir.path(), json!({ "rejectPendingList": true }));
        assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_REQUESTS_UNREAD);
        assert_eq!(counts(), (1, 1));
        script(dir.path(), json!({}));
        assert_eq!(adapter.send_message(send("t", "m-3", dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN);
        assert_eq!(next_card(&mut events).await.unwrap()["id"], card["id"]);
        assert_eq!(counts(), (2, 1), "no turn is started over the card");
        adapter.disconnect().await.unwrap();
        assert_eq!(stands(&adapter, &card), None);
        let path = dir.path().join("native-sessions.json");
        let mut stored: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let session = adapter.shared.records.lock().unwrap()["t"].muse_session_id.clone();
        stored["sessions"][&session]["pendingApprovals"] = json!([]);
        std::fs::write(&path, stored.to_string()).unwrap();
        adapter.send_message(send("t", "m-4", dir.path())).await.unwrap();
        assert_eq!((counts(), stands(&adapter, &card)), ((3, 2), None), "Muse no longer holds it");
        adapter.send_message(send("t", "m-5", dir.path())).await.unwrap();
        assert_eq!(counts().0, 3, "a warm send reads nothing");
        adapter.disconnect().await.unwrap();
        adapter.send_message(send("t", "m-6", dir.path())).await.unwrap();
        assert_eq!(counts().0, 4, "with nothing held or up it is read all the same");
        let _ = adapter.disconnect().await;
    }

    /// A question a lost host had open comes back with the thread's next host under the same card, and the send that opens it
    /// starts no turn over it. Once answered it is over, and one Muse no longer holds goes.
    #[tokio::test]
    async fn a_new_host_shows_the_questions_muse_still_asks() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let up = || adapter.shared.requests.lock().unwrap().cards.keys().cloned().collect::<Vec<_>>();
        let turns = || frames(dir.path(), "turn/start").len() + frames(dir.path(), "turn/steer").len();
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "question", "text": "Which database?" })).await;
        let card = next_card(&mut events).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "exit" })).await;
        host_gone(&adapter).await;
        assert!(up().is_empty());
        assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN);
        let shown = next_card(&mut events).await.unwrap();
        assert_eq!((&shown["id"], &shown["text"], &shown["kind"]), (&card["id"], &json!("Which database?"), &json!("question")));
        assert_eq!(turns(), 1, "no turn is started over it");
        adapter.answer_request(AnswerRequestInput { answer: "SQLite".into(), approved: None, ..deny(&shown) }).await.unwrap();
        let answered = &frames(dir.path(), "userInput/answer")[0]["params"];
        assert_eq!(answered["answers"], json!([{ "questionId": "q1", "text": "SQLite" }]));
        assert_eq!((&card["id"], answered_ids(dir.path())), (&answered["userInputId"], vec![card["id"].clone()]), "saved by Muse's own ID, which is Node's card's");
        assert!(up().is_empty());
        adapter.send_message(send("t", "m-3", dir.path())).await.unwrap();
        // A disconnect takes it down too, and the next host shows it only while Muse still asks it.
        act(dir.path(), &adapter, "t", json!({ "type": "question", "text": "Which port?" })).await;
        let card = next_card(&mut events).await.unwrap();
        adapter.disconnect().await.unwrap();
        assert!(up().is_empty());
        assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(event, ProviderEvent::RequestCleared { request_id, .. } if request_id == card["id"].as_str().unwrap())));
        assert_eq!(adapter.send_message(send("t", "m-4", dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN);
        assert_eq!(up(), [card["id"].as_str().unwrap()]);
        adapter.disconnect().await.unwrap();
        script(dir.path(), json!({ "pendingList": { "approvals": [] } }));
        adapter.send_message(send("t", "m-5", dir.path())).await.unwrap();
        assert!(up().is_empty());
        // One that ended while the list is read is not brought back by it, whether it was up, and one asked since is not taken by it.
        let host = adapter.thread_procs.lock().await["t"].clone();
        let session = adapter.shared.records.lock().unwrap()["t"].muse_session_id.clone();
        let asked = |id: &str| MuseAsk::Question(json!({ "sessionId": session, "userInputId": id, "questions": [{ "question": "Which?" }] }));
        adapter.shared.show("t", asked("input-1"), &host, None);
        let read = RequestsRead::begin(&adapter.shared, "t");
        adapter.shared.hear_request("userInput/settled", &json!({ "sessionId": session, "userInputId": "input-1" }), "t", &host);
        adapter.shared.show("t", asked("input-1"), &host, Some(read.since));
        assert!(up().is_empty());
        for (method, ended) in [("userInput/settled", asked("input-4")), ("approval/resolved", MuseAsk::Approval(unknown_approval(&adapter, 0)))] {
            adapter.shared.hear_request(method, &json!({ "sessionId": session, "userInputId": "input-4", "approvalId": "gone-1" }), "t", &host);
            adapter.shared.show("t", ended, &host, Some(read.since));
            assert!(up().is_empty(), "{method}");
        }
        adapter.shared.show("t", asked("input-2"), &host, None);
        adapter.shared.end_requests(|requests, up| requests.unchanged("t", &up.ask.key(), read.since));
        assert_eq!(up(), ["input-2"]);
        // Nor is an approval taken for a question of the same ID.
        adapter.shared.hear_request("approval/resolved", &json!({ "sessionId": session, "approvalId": "input-2" }), "t", &host);
        assert_eq!(up(), ["input-2"]);
        // One that is up stays as the user was shown it, as in Node.
        adapter.shared.show("t", MuseAsk::Question(json!({ "userInputId": "input-2", "questions": [] })), &host, None);
        assert!(adapter.shared.requests.lock().unwrap().cards.values().all(|request| request.ask == asked("input-2")));
        host.lost.set(THREAD_PROCESS_LOST).unwrap();
        adapter.shared.show("t", asked("input-3"), &host, None);
        assert_eq!(up().len(), 1, "nothing is shown for a host that is over");
        drop(read);
        let _ = adapter.disconnect().await;
    }

    /// A turn's end takes down every card its thread has up, as Node's does, before the thread is said to be done, so its next
    /// message starts a turn. Another thread's stay, then and when Muse's list of what the thread has open names none.
    #[tokio::test]
    async fn a_turns_end_takes_its_cards_down() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let mut cards = HashSet::new();
        for (thread, message) in [("t", "m-1"), ("other", "m-2")] {
            adapter.send_message(send(thread, message, dir.path())).await.unwrap();
            for action in ["permission", "question"] {
                act(dir.path(), &adapter, thread, json!({ "type": action, "text": "make deploy" })).await;
                let card = next_card(&mut events).await.unwrap();
                cards.extend((thread == "t").then(|| card["id"].as_str().unwrap().to_string()));
            }
        }
        act(dir.path(), &adapter, "t", json!({ "type": "complete", "text": "Reply" })).await;
        let seen = events_until(&mut events, |event| matches!(event, ProviderEvent::TurnCompleted { .. })).await;
        let cleared: HashSet<String> = seen.iter().filter_map(|event| if let ProviderEvent::RequestCleared { request_id, .. } = event { Some(request_id.clone()) } else { None }).collect();
        assert_eq!((cleared, cards.len()), (cards, 2), "{seen:?}");
        script(dir.path(), json!({ "pendingList": {} }));
        let host = adapter.thread_procs.lock().await["t"].clone();
        host.reread_requests("t", &adapter.shared.session_of("t").unwrap(), 10_000).await.unwrap();
        assert!(adapter.shared.requests.lock().unwrap().cards.len() == 2 && adapter.shared.requests.lock().unwrap().any_of("other"));
        adapter.send_message(send("t", "m-3", dir.path())).await.unwrap();
        let _ = adapter.disconnect().await;
    }

    /// Muse's list can be read as a turn ends and still hold what that turn asked. None of it goes up once the turn is over, and what
    /// another turn asks does.
    #[tokio::test]
    async fn a_list_read_as_a_turn_ends_brings_none_of_its_cards() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy" })).await;
        next_card(&mut events).await.unwrap();
        let (session, held) = (adapter.shared.session_of("t").unwrap(), held_approval(&adapter));
        let approval = |id: &str, turn: &Value| {
            let mut approval = held.clone();
            (approval["approvalId"], approval["turnId"]) = (json!(id), turn.clone());
            approval
        };
        let question = json!({ "userInputId": "input-1", "sessionId": session, "turnId": held["turnId"], "toolName": "x", "questions": [{ "id": "q", "question": "Which?", "selection": { "mode": "single" } }] });
        let list = json!({ "approvals": [held, approval("approval-8", &held["turnId"]), approval("approval-9", &json!("turn-9"))], "userInputs": [question] });
        let ended = json!({ "jsonrpc": "2.0", "method": "turn/completed", "params": { "sessionId": session, "turnId": held["turnId"], "terminal": "completed" } });
        script(dir.path(), json!({ "answers": { "approval/listPending": format!(r#"{ended}{}{{ "jsonrpc": "2.0", "id": $id, "result": {list} }}"#, '\n') } }));
        let host = adapter.thread_procs.lock().await["t"].clone();
        host.reread_requests("t", &session, 10_000).await.unwrap();
        let up: Vec<String> = adapter.shared.requests.lock().unwrap().cards.values().map(|request| request.ask.key()).collect();
        assert_eq!(up, ["approval-9"]);
        assert!(adapter.shared.requests.lock().unwrap().changes.is_empty(), "nothing is kept once the read is over");
        let _ = adapter.disconnect().await;
    }

    /// A disconnect takes every stopped host's cards down at once, when all have stopped, in one pass over the cards.
    #[tokio::test]
    async fn a_disconnect_takes_every_card_down_at_once() {
        let (dir, adapter) = fake(json!({}));
        for thread in ["t", "other", "third"] {
            adapter.send_message(send(thread, &format!("m-{thread}"), dir.path())).await.unwrap();
            act(dir.path(), &adapter, thread, json!({ "type": "permission", "text": "make deploy" })).await;
            adapter.thread_procs.lock().await[thread].call("session/list", json!({}), 10_000).await.unwrap();
        }
        let up = || adapter.shared.requests.lock().unwrap().cards.len();
        assert_eq!(up(), 3);
        let seen = async {
            let mut seen = HashSet::new();
            while adapter.shared.status.lock().unwrap().connection != "disconnected" || up() > 0 {
                seen.insert(up());
                tokio::task::yield_now().await;
            }
            seen
        };
        adapter.shared.status.lock().unwrap().connection = "connected".into();
        let (stopped, seen) = tokio::join!(adapter.disconnect(), seen);
        stopped.unwrap();
        assert!(seen.is_subset(&HashSet::from([3, 0])), "{seen:?}");
    }

    /// A thread's next host can start while the last ones are still being stopped, and what it shows stays up. None of the last shows
    /// anything more, however long it takes to stop them all.
    #[tokio::test]
    async fn a_disconnect_leaves_the_next_hosts_card_up() {
        let (dir, adapter) = fake(json!({}));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy" })).await;
        let host = adapter.thread_procs.lock().await["t"].clone();
        host.call("session/list", json!({}), 10_000).await.unwrap();
        adapter.send_message(send("other", "m-2", dir.path())).await.unwrap();
        let (last, next) = (held_approval(&adapter), unknown_approval(&adapter, 0));
        let hosts: Vec<_> = adapter.thread_procs.lock().await.values().cloned().collect();
        let next_host = async {
            while !hosts.iter().any(|host| host.over()) {
                tokio::task::yield_now().await;
            }
            assert!(hosts.iter().all(|host| host.over()));
            assert!(adapter.thread_procs.try_lock().is_ok_and(|hosts| hosts.is_empty()), "the next host can start");
            let started = MuseHost { gone: Arc::default(), ..host.host.clone() };
            adapter.shared.show("t", MuseAsk::Approval(next.clone()), &started, None);
        };
        tokio::join!(adapter.disconnect(), next_host).0.unwrap();
        let up: Vec<_> = adapter.shared.requests.lock().unwrap().cards.values().map(|request| request.ask.key()).collect();
        assert_eq!(up, [next["approvalId"].as_str().unwrap()], "{last}");
    }

    /// What Muse asks while its session is opened goes with a host that is then stopped for want of the list, as one left up
    /// could not be answered and would hold back the send that shows it again. That send opens a new host and does.
    #[tokio::test]
    async fn a_host_stopped_as_it_opens_takes_what_it_showed() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let up = || adapter.shared.requests.lock().unwrap().cards.keys().cloned().collect::<HashSet<_>>();
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy" })).await;
        let approval = next_card(&mut events).await.unwrap()["id"].as_str().unwrap().to_string();
        act(dir.path(), &adapter, "t", json!({ "type": "question", "text": "Which port?" })).await;
        let question = next_card(&mut events).await.unwrap()["id"].as_str().unwrap().to_string();
        let both = HashSet::from([approval, question]);
        act(dir.path(), &adapter, "t", json!({ "type": "exit" })).await;
        host_gone(&adapter).await;
        while events.try_recv().is_ok() {}
        script(dir.path(), json!({ "resumeAsksAgain": true, "rejectPendingList": true }));
        assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_REQUESTS_UNREAD);
        assert!(up().is_empty());
        let cleared: HashSet<String> = std::iter::from_fn(|| events.try_recv().ok())
            .filter_map(|event| match event {
                ProviderEvent::RequestCleared { request_id, .. } => Some(request_id),
                _ => None,
            })
            .collect();
        assert_eq!(cleared, both, "the coordinator hears of each, so it lets the next send through");
        script(dir.path(), json!({}));
        let hosts = frames(dir.path(), "session/resume").len();
        assert_eq!(adapter.send_message(send("t", "m-3", dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN);
        assert_eq!(frames(dir.path(), "session/resume").len(), hosts + 1, "a new host opened it");
        assert_eq!(up(), both);
        assert_eq!(frames(dir.path(), "turn/start").len(), 1);
        let _ = adapter.disconnect().await;
    }

    /// A list that cannot be read, or that holds an approval or a question that cannot, is a failed read and never an empty
    /// list: no card that is up goes, and neither a press on one that may have an answer nor a send that opens the session goes on.
    /// One that leaves them out holds none, as Node reads it.
    #[tokio::test]
    async fn a_list_that_cannot_be_read_takes_no_card_down() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy" })).await;
        let card = next_card(&mut events).await.unwrap();
        put_answer(&adapter, &card, CardAnswer::Unknown);
        let stored: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("native-sessions.json")).unwrap()).unwrap();
        let session = adapter.shared.records.lock().unwrap()["t"].muse_session_id.clone();
        let held = &stored["sessions"][&session]["pendingApprovals"][0];
        let asked = json!({ "userInputId": "input-1", "sessionId": session, "turnId": "turn-1", "toolName": "request_user_input", "autoResolutionMs": 1.5,
            "questions": [{ "id": "q1", "header": "", "question": "Which?", "selection": { "mode": "multiple", "minSelections": 0 }, "options": [{ "label": "One", "description": "", "preview": { "format": "", "content": "" } }] }, { "id": "q2", "question": "And?", "selection": { "mode": "single" } }] });
        assert!(listed_requests(&json!({ "approvals": [held], "userInputs": [asked] })).is_some_and(|(approvals, questions)| (approvals.len(), questions.len()) == (1, 1)));
        let changed = |whole: &Value, pointer: &str, value: Value| {
            let mut whole = whole.clone();
            *whole.pointer_mut(pointer).unwrap_or_else(|| panic!("{pointer}")) = value;
            whole
        };
        let mut held = held.clone();
        held["subagentOrigin"] = json!({ "childRunId": "r", "childSessionId": "s", "subagentId": "a" });
        held["subject"]["port"] = json!(443);
        held["availableChoices"][0]["acceptsFeedback"] = json!(true);
        held["availableChoices"][0]["rulePreview"] = json!("");
        assert!(listed_requests(&json!({ "approvals": [held] })).is_some());
        let mut decimal = asked.clone();
        decimal["questions"][0]["selection"] = json!({ "mode": "multiple", "minSelections": 1.0, "maxSelections": 2.0 });
        assert!(listed_requests(&json!({ "approvals": [changed(&held, "/currentRequirementId/sourceIndex", json!(1.0))], "userInputs": [decimal] })).is_some());
        let mut unnamed = held.clone();
        unnamed.as_object_mut().unwrap().remove("approvalId");
        let lists = [
            json!(null),
            json!("approvals"),
            json!([]),
            json!({ "approvals": null }),
            json!({ "approvals": {} }),
            json!({ "approvals": [held, {}] }),
            json!({ "approvals": [unnamed] }),
            json!({ "userInputs": null }),
            json!({ "approvals": [held], "userInputs": {} }),
            json!({ "approvals": [], "userInputs": [asked, {}] }),
        ];
        for (pointer, value) in [
            ("/sessionId", json!(null)),
            ("/turnId", json!("")),
            ("/toolName", json!("")),
            ("/toolCallId", json!(7)),
            ("/itemId", json!("")),
            ("/rawArgs", json!(null)),
            ("/subject", json!({})),
            ("/subject/command", json!(null)),
            ("/subject/port", json!("443")),
            ("/availableChoices", json!([])),
            ("/availableChoices/0/scope", json!("")),
            ("/availableChoices/0/acceptsFeedback", json!("yes")),
            ("/availableChoices/0/rulePreview", json!(null)),
            ("/currentRequirementId/approvalId", json!("")),
            ("/currentRequirementId/sourceIndex", json!("0")),
            ("/currentRequirementId/sourceIndex", json!(1.5)),
            ("/currentRequirementId/sourceIndex", json!(9_007_199_254_740_992_i64)),
            ("/subagentOrigin", json!({ "childRunId": "r", "childSessionId": "s" })),
        ] {
            assert_eq!(listed_requests(&json!({ "approvals": [changed(&held, pointer, value)] })), None, "{pointer}");
        }
        for (pointer, value) in [
            ("/userInputId", json!("")),
            ("/sessionId", json!(null)),
            ("/turnId", json!("")),
            ("/toolName", json!(7)),
            ("/autoResolutionMs", json!(null)),
            ("/questions", json!([])),
            ("/questions/0/id", json!("")),
            ("/questions/0/header", json!(null)),
            ("/questions/0/question", json!("")),
            ("/questions/0/selection", json!(null)),
            ("/questions/0/selection/mode", json!("many")),
            ("/questions/0/selection/minSelections", json!("0")),
            ("/questions/0/selection/minSelections", json!(0.5)),
            ("/questions/0/options", json!(null)),
            ("/questions/0/options/0/label", json!("")),
            ("/questions/0/options/0/description", json!(null)),
            ("/questions/0/options/0/preview", json!({ "format": "text" })),
        ] {
            assert_eq!(listed_requests(&json!({ "userInputs": [changed(&asked, pointer, value)] })), None, "{pointer}");
        }
        for list in &lists {
            script(dir.path(), json!({ "pendingList": list }));
            assert_eq!(adapter.answer_request(deny(&card)).await.unwrap_err(), MUSE_REQUESTS_UNREAD, "{list}");
            assert_eq!(stands(&adapter, &card), Some(CardAnswer::Unknown), "{list}");
        }
        adapter.disconnect().await.unwrap();
        for list in &lists {
            script(dir.path(), json!({ "pendingList": list }));
            assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_REQUESTS_UNREAD, "{list}");
        }
        assert!(choices(dir.path()).is_empty() && frames(dir.path(), "turn/start").len() == 1);
        script(dir.path(), json!({ "pendingList": {} }));
        adapter.send_message(send("t", "m-3", dir.path())).await.unwrap();
        assert_eq!(stands(&adapter, &card), None, "a list that leaves them out holds none");
        let _ = adapter.disconnect().await;
    }

    /// A Muse that has no list of its open requests takes a send that opens the session when its resume names none. A card up from
    /// before the resume is then over, and one Muse asks for as it resumes is not. The send is refused in plain words when the resume
    /// names one, until it can be listed.
    #[tokio::test]
    async fn a_muse_with_no_list_of_its_requests_goes_by_its_resume() {
        // One with a kind of its own beside the code says the same.
        let unsupported = r#"{ "jsonrpc": "2.0", "id": $id, "error": { "code": -32601, "message": "No", "data": { "kind": "unsupported" } } }"#;
        let (dir, adapter) = fake(json!({ "answers": { "approval/listPending": unsupported } }));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        adapter.disconnect().await.unwrap();
        adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
        assert_eq!(frames(dir.path(), "approval/listPending").len(), 1);
        // Muse holds one no card is up for.
        script(dir.path(), json!({ "rejectPendingList": "methodNotFound", "suppressApproval": true }));
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy" })).await;
        act(dir.path(), &adapter, "t", json!({ "type": "exit" })).await;
        host_gone(&adapter).await;
        let sent = || frames(dir.path(), "turn/start").len() + frames(dir.path(), "turn/steer").len();
        let before = sent();
        for message in ["m-3", "m-4"] {
            assert_eq!(adapter.send_message(send("t", message, dir.path())).await.unwrap_err(), MUSE_REQUESTS_UNLISTED);
        }
        script(dir.path(), json!({}));
        assert_eq!(adapter.send_message(send("t", "m-5", dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN);
        assert_eq!(sent(), before);
        let session = adapter.shared.session_of("t").unwrap();
        let mut asked = unknown_approval(&adapter, 0);
        asked.as_object_mut().unwrap().extend(json!({ "turnId": "turn-9", "toolCallId": "c", "itemId": "i", "availableChoices": [{ "choiceId": "yes", "decision": "approved", "label": "Yes", "scope": "once" }] }).as_object().unwrap().clone());
        let asks = json!({ "jsonrpc": "2.0", "method": "approval/requested", "params": asked });
        let resumed = json!({ "session": { "sessionId": session }, "history": { "mode": "none" }, "pendingRequests": [] });
        for since in [false, true] {
            adapter.disconnect().await.unwrap();
            let answer = format!(r#"{}{{ "jsonrpc": "2.0", "id": $id, "result": {resumed} }}"#, if since { format!("{asks}\n") } else { String::new() });
            script(dir.path(), json!({ "answers": { "approval/listPending": unsupported, "session/resume": answer } }));
            adapter.ensure_thread_process("t").await.unwrap();
            if !since {
                ask(&adapter, &asked).await;
                let others = PendingMuseRequest { thread_id: "other".into(), ask: MuseAsk::Approval(asked.clone()), answer: CardAnswer::Open };
                adapter.shared.requests.lock().unwrap().cards.insert("others".into(), others);
            }
            assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.err().as_deref(), since.then_some(MUSE_REQUESTS_OPEN), "asked since: {since}");
            let up = adapter.shared.requests.lock().unwrap().cards.clone();
            assert!(up.contains_key("others") && up.len() == if since { 2 } else { 1 }, "asked since: {since}");
        }
        let _ = adapter.disconnect().await;
    }

    /// An answer to a stage Muse has moved on from is refused, and the stage it now has is read and shown, the user's to
    /// answer. When it cannot be read the card stays, so the next update still shows its stage.
    #[tokio::test]
    async fn a_stale_answer_shows_the_stage_muse_now_has() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy", "stages": 4 })).await;
        let first = next_card(&mut events).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission-update", "silent": true })).await;
        assert_eq!(adapter.answer_request(approve(&first)).await.unwrap_err(), MUSE_REQUEST_CHANGED);
        let second = next_card(&mut events).await.unwrap();
        assert_eq!(second["text"], "make deploy (stage 2)");
        assert_eq!(stands(&adapter, &second), Some(CardAnswer::Open), "which has had no answer");
        assert_eq!(choices(dir.path()), ["yes"], "the choice for the first stage is not carried to the second");
        script(dir.path(), json!({ "rejectPendingList": true }));
        act(dir.path(), &adapter, "t", json!({ "type": "permission-update", "silent": true })).await;
        assert_eq!(adapter.answer_request(approve(&second)).await.unwrap_err(), MUSE_REQUEST_CHANGED);
        assert_eq!(stands(&adapter, &second), Some(CardAnswer::Open));
        act(dir.path(), &adapter, "t", json!({ "type": "permission-update" })).await;
        let last = next_card(&mut events).await.unwrap();
        assert_eq!(last["text"], "make deploy (stage 4)", "the update after it is not dropped");
        adapter.answer_request(deny(&last)).await.unwrap();
        assert_eq!(choices(dir.path()), ["yes", "yes", "no"]);
        let _ = adapter.disconnect().await;
    }

    /// An answer that settled one stage reads the next when no update says it, and a read that fails leaves the card, whose
    /// next press reads again and sends nothing for a stage the user has not seen.
    #[tokio::test]
    async fn the_stage_after_an_answer_is_read_when_no_update_says_it() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy", "stages": 3, "updateTiming": "silent" })).await;
        let first = next_card(&mut events).await.unwrap();
        adapter.answer_request(approve(&first)).await.unwrap();
        let second = next_card(&mut events).await.unwrap();
        assert_eq!(second["text"], "make deploy (stage 2)");
        assert_eq!(choices(dir.path()), ["yes"]);
        script(dir.path(), json!({ "rejectPendingList": true }));
        assert_eq!(adapter.answer_request(approve(&second)).await.unwrap_err(), MUSE_NEXT_STAGE_UNREAD);
        script(dir.path(), json!({}));
        assert_eq!(adapter.answer_request(approve(&second)).await.unwrap_err(), MUSE_REQUEST_CHANGED);
        assert_eq!(next_card(&mut events).await.unwrap()["text"], "make deploy (stage 3)");
        assert_eq!(choices(dir.path()), ["yes", "yes"], "the press that read it sent nothing");
        let _ = adapter.disconnect().await;
    }

    /// A host that goes just after it listed what it holds shows none of it, so the card waits to be checked rather than for
    /// an answer that is over.
    #[tokio::test]
    async fn a_card_whose_next_stage_was_never_shown_waits_to_be_checked() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy", "stages": 2, "updateTiming": "silent" })).await;
        let card = next_card(&mut events).await.unwrap();
        script(dir.path(), json!({ "pendingListRace": "none", "holdPendingList": true }));
        let host = adapter.thread_procs.lock().await["t"].clone();
        let going = async {
            assert_eq!(frames_soon(dir.path(), "approval/listPending", 1).await.len(), 1);
            host.lost.set(THREAD_PROCESS_LOST).unwrap();
            act(dir.path(), &adapter, "t", json!({ "type": "permission-read-release" })).await;
        };
        let (answered, ()) = tokio::join!(adapter.answer_request(approve(&card)), going);
        assert_eq!(answered.unwrap_err(), MUSE_NEXT_STAGE_UNREAD);
        assert_eq!(stands(&adapter, &card), Some(CardAnswer::Unknown));
        let _ = adapter.disconnect().await;
    }

    /// A host that exits with the answer says what became of it in plain words, never the adapter's own.
    #[tokio::test]
    async fn an_answer_a_host_exits_with_says_so_plainly() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy" })).await;
        let card = next_card(&mut events).await.unwrap();
        script(dir.path(), json!({ "exitOnApprovalDecide": true }));
        assert_eq!(adapter.answer_request(approve(&card)).await.unwrap_err(), MUSE_ANSWER_UNKNOWN);
        let _ = adapter.disconnect().await;
    }

    /// What Muse's stream says while its list is read is newer than the list, so an approval resolved meanwhile does not
    /// come back.
    #[tokio::test]
    async fn an_approval_resolved_while_the_list_is_read_stays_gone() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy", "stages": 2, "updateTiming": "silent" })).await;
        let first = next_card(&mut events).await.unwrap();
        script(dir.path(), json!({ "pendingListRace": "resolved" }));
        adapter.answer_request(approve(&first)).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
        assert_eq!(next_card(&mut events).await.unwrap()["text"], "rm -rf build");
        assert!(adapter.shared.requests.lock().unwrap().changes.is_empty(), "nothing is kept once the read is over");
        let _ = adapter.disconnect().await;
    }

    /// An answer to an approval Muse had already resolved has nothing left to settle: its card goes and the answer is taken.
    #[tokio::test]
    async fn an_answer_to_a_resolved_approval_clears_its_card() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        ask(&adapter, &unknown_approval(&adapter, 0)).await;
        let card = next_card(&mut events).await.unwrap();
        adapter.answer_request(approve(&card)).await.unwrap();
        assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(event, ProviderEvent::RequestCleared { request_id, .. } if request_id == card["id"].as_str().unwrap())));
        assert_eq!(stands(&adapter, &card), None);
        let _ = adapter.disconnect().await;
    }

    /// A question's card stays, saved as answered, until Muse says what became of the answer, so a host that goes meanwhile takes
    /// it down. Muse saying it was settled counts as taken, a refusal leaves it to be answered again, and one that went unanswered
    /// is sent again only once Muse is read. An answer pressed while one is on its way, or that cannot be saved, is not sent.
    #[tokio::test]
    async fn a_question_stays_until_muse_takes_its_answer() {
        for outcome in ["exit", "taken", "settled", "refused", "lost", "unsaved"] {
            let (dir, adapter) = fake(json!({}));
            let (tx, mut events) = mpsc::unbounded_channel();
            *adapter.shared.events_tx.lock().unwrap() = Some(tx);
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            act(dir.path(), &adapter, "t", json!({ "type": "question", "text": "Which database?" })).await;
            let card = next_card(&mut events).await.unwrap();
            let answer = || adapter.answer_request(AnswerRequestInput { answer: "SQLite".into(), approved: None, ..deny(&card) });
            let refusal = |kind: &str| json!({ "answers": { "userInput/answer": format!(r#"{{ "jsonrpc": "2.0", "id": $id, "error": {{ "code": -32000, "message": "No", "data": {{ "kind": "{kind}" }} }} }}"#) } });
            match outcome {
                "exit" => script(dir.path(), json!({ "exitOn": "userInput/answer" })),
                "taken" => script(dir.path(), json!({ "answers": { "userInput/answer": r#"{ "jsonrpc": "2.0", "id": $id }"# } })),
                "settled" => script(dir.path(), refusal(INPUT_SETTLED)),
                "refused" => script(dir.path(), refusal("commandRejected")),
                // An empty line answers nothing.
                "lost" => script(dir.path(), json!({ "answers": { "userInput/answer": " " } })),
                _ => saves_fail(dir.path()),
            }
            let again = async {
                let deadline = Instant::now() + Duration::from_secs(10);
                while outcome == "lost" && !on_its_way(&adapter, &card) && Instant::now() < deadline {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                if outcome == "lost" { Some(answer().await) } else { None }
            };
            let (said, pressed) = tokio::join!(answer(), again);
            assert_eq!(pressed, (outcome == "lost").then(|| Err(MUSE_ANSWER_ON_ITS_WAY.to_string())));
            let (words, stood, saved) = match outcome {
                "exit" => (Some(MUSE_ANSWER_UNKNOWN), None, true),
                "taken" | "settled" => (None, None, true),
                "refused" => (Some("No"), Some(CardAnswer::Open), false),
                "lost" => (Some(MUSE_ANSWER_UNKNOWN), Some(CardAnswer::Unknown), true),
                _ => (Some(MUSE_ANSWER_UNSAVED), Some(CardAnswer::Open), false),
            };
            assert_eq!((said.err().as_deref(), stands(&adapter, &card)), (words, stood), "{outcome}");
            let cleared = std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(event, ProviderEvent::RequestCleared { .. }));
            assert_eq!(cleared, stood.is_none(), "{outcome}");
            assert_eq!(frames(dir.path(), "userInput/answer").len(), usize::from(outcome != "unsaved"), "{outcome}");
            if outcome == "unsaved" {
                saves_again(dir.path());
            } else {
                assert_eq!(answered_ids(dir.path()), if saved { vec![card["id"].clone()] } else { vec![] }, "{outcome}");
            }
            script(dir.path(), json!({}));
            if outcome == "exit" {
                // The next host shows it as one Muse may have the answer to.
                host_gone(&adapter).await;
                assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN);
                assert_eq!(stands(&adapter, &card), Some(CardAnswer::Unknown));
            }
            if !matches!(outcome, "taken" | "settled") {
                let read = frames(dir.path(), "approval/listPending").len();
                answer().await.unwrap();
                assert_eq!(frames(dir.path(), "approval/listPending").len() - read, usize::from(matches!(outcome, "exit" | "lost")), "{outcome}");
                assert_eq!(stands(&adapter, &card), None);
            }
            let _ = adapter.disconnect().await;
        }
    }

    /// A card goes up under the one hold of the cards' lock it is looked for under, so no send goes between the two. The IDs a
    /// thread has answered grow with it, so they are looked up there and not read through.
    #[tokio::test]
    async fn no_send_goes_between_hearing_of_an_approval_and_its_card() {
        let (dir, adapter) = fake(json!({}));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let (host, approval) = (adapter.thread_procs.lock().await["t"].clone(), unknown_approval(&adapter, 0));
        let records = adapter.shared.records.lock().unwrap();
        let shared = Arc::clone(&adapter.shared);
        let showing = std::thread::spawn(move || shared.show("t", MuseAsk::Approval(approval), &host, None));
        // The card has been looked for once the lock is held, and it is still held while `show` waits here for the records. A hold seen
        // twice, apart, is that one and not a look that is already over.
        let held = || {
            std::thread::sleep(Duration::from_millis(1));
            adapter.shared.requests.try_lock().is_err()
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        while !(held() && held()) {
            assert!(Instant::now() < deadline, "the cards are let go of before this one is up");
        }
        drop(records);
        showing.join().unwrap();
        assert!(adapter.shared.requests.lock().unwrap().any_of("t"));
        let _ = adapter.disconnect().await;
        // What an earlier run saved is known without the list.
        let mut saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join(MUSE_THREADS_FILE)).unwrap()).unwrap();
        saved["t"]["answeredRequestIds"] = json!(["r-1", "r-2"]);
        std::fs::write(dir.path().join(MUSE_THREADS_FILE), saved.to_string()).unwrap();
        let mut record = load_muse_records(dir.path()).remove("t").unwrap();
        record.set_answered("r-2", false);
        assert_eq!(record.extra.remove("answeredRequestIds"), Some(json!(["r-1"])));
        assert!(record.answered("r-1") && !record.answered("r-2"));
    }

    /// A card names the command, the file or the host a kind Sotto knows asks for, and the tool for any other, whatever else it says.
    #[test]
    fn a_card_says_what_is_asked() {
        for (subject, text) in [
            (json!({ "kind": "shell", "command": "make deploy" }), "make deploy"),
            (json!({ "kind": "tool", "toolName": "mcp__server__tool" }), "Use bash"),
            (json!({ "kind": "fileAccess", "access": "write", "path": "/etc/hosts", "toolName": "edit" }), "Write to /etc/hosts"),
            (json!({ "kind": "fileAccess", "access": "read", "path": "/etc/hosts" }), "Read /etc/hosts"),
            (json!({ "kind": "fileAccess", "path": "/etc/hosts" }), "Use /etc/hosts"),
            (json!({ "kind": "fileAccess", "access": "readWrite", "path": "/etc/hosts" }), "Use /etc/hosts"),
            (json!({ "kind": "network", "host": "example.com", "port": 443 }), "Connect to example.com:443"),
            (json!({ "kind": "network", "host": "example.com" }), "Connect to example.com"),
            (json!({ "kind": "unixSocket", "path": "/run/a.sock" }), "Use bash"),
            (json!({ "kind": "process", "target": "make" }), "Use bash"),
            (json!({ "kind": "newer", "target": "Check status", "command": "true", "path": "/a", "host": "a" }), "Use bash"),
        ] {
            let card = muse_approval_card("c-1", &json!({ "toolName": "bash", "subject": subject }));
            assert_eq!((card["text"].as_str(), card["context"]["summary"].as_str()), (Some(text), Some(text)), "{subject}");
        }
    }

    /// An ask for an earlier stage never takes the place of a later one's card.
    #[tokio::test]
    async fn an_earlier_stage_never_replaces_a_later_ones_card() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        ask(&adapter, &unknown_approval(&adapter, 1)).await;
        let later = next_card(&mut events).await.unwrap();
        ask(&adapter, &unknown_approval(&adapter, 0)).await;
        assert!(!std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(event, ProviderEvent::RequestOpened { .. } | ProviderEvent::RequestCleared { .. })));
        assert_eq!(stands(&adapter, &later), Some(CardAnswer::Open));
        let _ = adapter.disconnect().await;
    }

    /// Nothing is shown for a host that is over, so a card never outlives the host that went between an answer of Muse's
    /// and the card it asks for.
    #[tokio::test]
    async fn a_host_that_is_over_shows_no_card() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let host = adapter.thread_procs.lock().await["t"].clone();
        host.lost.set(THREAD_PROCESS_LOST).unwrap();
        ask(&adapter, &unknown_approval(&adapter, 0)).await;
        assert!(adapter.shared.requests.lock().unwrap().cards.is_empty());
        assert!(!std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(event, ProviderEvent::RequestOpened { .. })));
        let _ = adapter.disconnect().await;
    }

    /// Forgetting a thread stops its host, which holds its servers' token, as Node's `forgetThread` stops its session, and
    /// lets go of the name its servers went by, its cards and everything kept for its moves.
    #[tokio::test]
    async fn forgetting_a_thread_stops_its_host() {
        let (dir, adapter) = fake(json!({}));
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let (hosts, session) = (adapter.thread_procs.lock().await, adapter.shared.session_of("t").unwrap());
        let host = hosts["t"].clone();
        adapter.shared.copied.lock().unwrap().insert("moved-off".into(), "t".into());
        adapter.shared.moves.lock().unwrap().insert("t".into(), watch::channel(false).1);
        adapter.shared.ended_turns.lock().unwrap().insert("t".into(), "turn-1".into());
        let approval = unknown_approval(&adapter, 0);
        adapter.shared.show("t", MuseAsk::Approval(approval.clone()), &host, None);
        adapter.forget_thread("t");
        // What its host still says until it is stopped is no thread's, so none of it is kept.
        while events.try_recv().is_ok() {}
        let said = json!({ "jsonrpc": "2.0", "method": "item/completed", "params": { "sessionId": session, "item": { "itemId": "i-1", "kind": "agentMessage", "status": "completed", "revision": 1, "text": "Hello" } } });
        act_on(dir.path(), &session, json!({ "type": "line", "line": said.to_string() })).await;
        host.call("session/list", json!({}), 10_000).await.unwrap();
        assert!(events.try_recv().is_err());
        drop(hosts);
        // Nor does a list still being read bring one back.
        let reading = MuseHost { shared: Arc::clone(&adapter.shared), tools: Arc::default(), gone: Arc::default(), lost: Arc::default(), mode: Arc::default(), turn_heard: Arc::default() };
        adapter.shared.show("t", MuseAsk::Approval(approval), &reading, None);
        adapter.shared.show("t", MuseAsk::Question(json!({ "userInputId": "input-1", "questions": [{ "question": "Which?" }] })), &reading, None);
        assert!(!adapter.server_suffixes.lock().unwrap().contains_key("t"), "its servers' name is let go");
        assert!(adapter.shared.copied.lock().unwrap().is_empty() && adapter.shared.moves.lock().unwrap().is_empty(), "and its moves");
        assert!(adapter.shared.ended_turns.lock().unwrap().is_empty(), "and its last turn");
        assert!(adapter.shared.requests.lock().unwrap().cards.is_empty(), "and its cards");
        let deadline = Instant::now() + Duration::from_secs(10);
        while adapter.thread_procs.lock().await.contains_key("t") && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(!adapter.thread_procs.lock().await.contains_key("t"), "its host is no longer the thread's");
        assert!(host.gone.load(Ordering::SeqCst) && host.child.lock().unwrap().is_none(), "its host was stopped");
        let _ = adapter.disconnect().await;
    }

    /// As in Node, a notification that does not read ends its host at once, unless it names another session: every card of the thread's
    /// goes, its turn ends and says why, and no other host starts until the user's next send, which shows what Muse asks.
    #[tokio::test]
    async fn a_notification_that_does_not_read_ends_its_host() {
        for (said, omit) in [
            ("permission-update", "subject"),
            ("permission-update", "approvalId"),
            ("permission-update", "sessionId"),
            ("repeat-permission", "subject"),
            ("repeat-permission", "sessionId"),
            ("question", "questions"),
            ("question", "turnId"),
            ("approval/resolved", "approvalId"),
            ("approval/resolved", "sessionId"),
            ("userInput/settled", "userInputId"),
            ("userInput/settled", "sessionId"),
            ("session/approvalModeChanged", "mode"),
            // An empty session ID names no other session, so a wider mode said under one is not passed over.
            ("session/approvalModeChanged", ""),
            ("turn/completed", "terminal"),
        ] {
            let (dir, adapter) = fake(json!({}));
            let (tx, mut events) = mpsc::unbounded_channel();
            *adapter.shared.events_tx.lock().unwrap() = Some(tx);
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            act(dir.path(), &adapter, "t", json!({ "type": "question", "text": "Which port?" })).await;
            next_card(&mut events).await.unwrap();
            act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy", "stages": 3 })).await;
            let card = next_card(&mut events).await.unwrap();
            let host = adapter.thread_procs.lock().await["t"].clone();
            let pid = host.child.lock().unwrap().as_ref().unwrap().id().unwrap();
            let action = if said.contains('/') {
                let mut params = json!({ "sessionId": adapter.shared.session_of("t"), "approvalId": "approval-1", "userInputId": "input-1", "turnId": "turn-1" });
                if omit.is_empty() {
                    (params["sessionId"], params["mode"]) = (json!(""), json!("allowAll"));
                }
                params.as_object_mut().unwrap().remove(omit);
                json!({ "type": "line", "line": json!({ "jsonrpc": "2.0", "method": said, "params": params }).to_string() })
            } else {
                json!({ "type": said, "omit": omit, "text": "Which database?" })
            };
            act(dir.path(), &adapter, "t", action).await;
            let seen = events_until(&mut events, |event| matches!(event, ProviderEvent::TurnCompleted { .. })).await;
            assert!(matches!(seen.last(), Some(ProviderEvent::TurnCompleted { status, .. }) if status == "failed"), "{said} {omit}: {seen:?}");
            assert!(seen.iter().any(|event| matches!(event, ProviderEvent::ActivityUpserted { activity, .. } if activity["error"] == THREAD_PROCESS_LOST)), "{said} {omit}: {seen:?}");
            assert_eq!(seen.iter().filter(|event| matches!(event, ProviderEvent::RequestCleared { .. })).count(), 2, "{said} {omit}: {seen:?}");
            assert!(!seen.iter().any(|event| matches!(event, ProviderEvent::RequestOpened { .. })), "{said} {omit}: {seen:?}");
            host_gone(&adapter).await;
            assert!(adapter.shared.requests.lock().unwrap().cards.is_empty());
            assert!(adapter.answer_request(approve(&card)).await.is_err());
            assert!(choices(dir.path()).is_empty() && frames(dir.path(), "approval/listPending").is_empty());
            process_ended(pid).await;
            assert_eq!(frames(dir.path(), "initialize").len(), 1, "no host starts by itself");
            assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN, "{said} {omit}");
            let text = if said == "permission-update" { "make deploy (stage 2)" } else { "make deploy" };
            assert_eq!(next_card(&mut events).await.unwrap()["text"], text, "{said} {omit}");
            let _ = adapter.disconnect().await;
        }
    }

    /// What each notification Node has a schema for, and each reply that opens a session, must name, may leave out and may not hold.
    /// Every field here is one Node's schema has: each is refused as another type or as a null, but for those `or_null` lists, and
    /// each is refused left out or empty only where it is listed. The approvals and questions have their own
    /// (`a_list_that_cannot_be_read_takes_no_card_down`).
    #[test]
    fn a_notification_or_a_session_reads_as_nodes_schema_for_it() {
        fn fields(value: &Value, at: &str) -> Vec<String> {
            let inner: Vec<(String, &Value)> = match value {
                Value::Object(inner) => inner.iter().map(|(key, value)| (format!("{at}/{key}"), value)).collect(),
                Value::Array(inner) => inner.iter().enumerate().map(|(index, value)| (format!("{at}/{index}"), value)).collect(),
                _ => Vec::new(),
            };
            inner.into_iter().flat_map(|(at, value)| [vec![at.clone()], fields(value, &at)].concat()).collect()
        }
        let item = json!({ "itemId": "i", "kind": "k", "status": "s", "revision": 1, "turnId": "t", "recordedAt": "x", "commandId": "x", "text": "x", "displayText": "x", "fallbackText": "x",
            "attachments": [{ "type": "x", "mediaType": "x", "width": 1.5, "height": 1 }], "summary": ["x"], "tool": "x", "callId": "x", "args": "x", "visibleOutput": "x", "failureReason": "x",
            "truncated": true, "commandText": "x", "exitCode": 1, "durationMs": 1.5, "role": "x", "objective": "x", "controlStatus": "x", "result": { "summary": "x", "text": "x" },
            "children": [{ "childId": "x", "attempt": 1.5, "status": "x", "label": "x", "terminal": "x" }], "message": "x", "outcome": "x", "reason": "x", "tokensBefore": 1.5, "tokensAfter": 1,
            "background": true, "steered": true, "retracted": true });
        let item_named = ["/sessionId", "/item/itemId", "/item/kind", "/item/status"];
        let item_needed = ["/item", "/item/revision", "/item/attachments/0/type", "/item/attachments/0/mediaType", "/item/children/0/childId", "/item/children/0/attempt", "/item/children/0/status"];
        let session = json!({ "sessionId": "s", "status": "x", "modelId": "x", "providerId": "x", "activeTurnId": "x", "approvalMode": { "mode": "x" }, "permissionState": { "reviewerAuthority": "x" } });
        let items = json!([{ "itemId": "i", "kind": "k", "status": "s", "revision": 1 }]);
        let history = json!({ "mode": "x", "items": items, "snapshot": { "state": { "items": items } } });
        let served_named = ["/session/sessionId", "/history/items/0/itemId", "/history/items/0/kind", "/history/items/0/status", "/history/snapshot/state/items/0/itemId",
            "/history/snapshot/state/items/0/kind", "/history/snapshot/state/items/0/status"];
        let served_needed = ["/session", "/session/approvalMode/mode", "/history", "/history/mode", "/history/items/0/revision", "/history/snapshot/state", "/history/snapshot/state/items/0/revision",
            "/pendingRequests/0/kind"];
        let or_null = ["/item/turnId", "/session/modelId", "/session/providerId", "/session/activeTurnId", "/history/items", "/history/snapshot"];
        // The methods, one read whole, its fields that must be there and not empty, and the others that must be there.
        type Row<'a> = (&'a [&'a str], Value, &'a [&'a str], &'a [&'a str]);
        let rows: [Row; 12] = [
            (&["session/start"], json!({ "session": session, "viewCursor": "x" }), &served_named, &served_needed),
            (&["session/resume"], json!({ "session": session, "history": history, "pendingRequests": [{ "kind": "x" }], "viewCursor": "x" }), &served_named, &served_needed),
            (&["session/fork"], json!({ "session": session, "history": history }), &served_named, &served_needed),
            (&["item/started", "item/updated", "item/completed"], json!({ "sessionId": "s", "item": item, "viewCursor": "x" }), &item_named, &item_needed),
            (&["item/delta"], json!({ "sessionId": "s", "itemId": "i", "delta": "x", "field": "x", "viewCursor": "x" }), &["/sessionId", "/itemId"], &["/delta"]),
            (&["turn/started"], json!({ "sessionId": "s", "turnId": "t", "commandId": "x", "viewCursor": "x" }), &["/sessionId", "/turnId"], &[]),
            (
                &["turn/completed"],
                json!({ "sessionId": "s", "turnId": "t", "terminal": "completed", "error": { "kind": "x", "message": "x", "retryable": true }, "reason": "x", "durationMs": 1.5, "viewCursor": "x" }),
                &["/sessionId", "/turnId", "/terminal"],
                &[],
            ),
            (&["session/modelChanged"], json!({ "sessionId": "s", "modelId": "m" }), &["/sessionId", "/modelId"], &[]),
            (&["session/approvalModeChanged"], json!({ "sessionId": "s", "mode": "m" }), &["/sessionId", "/mode"], &[]),
            (
                &["session/tokenUsage"],
                json!({ "sessionId": "s", "modelId": "x", "usage": { "inputTokens": 1.5, "outputTokens": 1, "cachedTokens": 1 }, "cumulative": { "promptTokens": 1.5, "outputTokens": 1 } }),
                &["/sessionId"],
                &["/usage", "/cumulative"],
            ),
            (&["session/contextUsage"], json!({ "sessionId": "s", "usedTokens": 1.5, "windowTokens": 1 }), &["/sessionId"], &["/usedTokens"]),
            (&["session/todoListChanged"], json!({ "sessionId": "s", "items": [{ "text": "x", "status": "x" }] }), &["/sessionId"], &["/items/0/text", "/items/0/status"]),
        ];
        for (methods, whole, named, needed) in rows {
            let reads = |said: &Value| {
                let opens = matches!(methods[0], "session/start" | "session/resume" | "session/fork");
                let reads: HashSet<bool> = methods.iter().map(|method| if opens { reads_as_session(method, said) } else { reads_as_notification(method, said) }).collect();
                assert_eq!(reads.len(), 1, "{methods:?} read alike");
                reads.contains(&true)
            };
            assert!(reads(&whole), "{methods:?}");
            for field in fields(&whole, "") {
                let with = |value: Value| {
                    let mut said = whole.clone();
                    *said.pointer_mut(&field).unwrap() = value;
                    reads(&said)
                };
                let held = whole.pointer(&field).unwrap();
                assert!(!with(if held.is_object() { json!([]) } else { json!({}) }), "{methods:?} {field} of another type");
                assert_eq!(with(json!(null)), or_null.contains(&field.as_str()), "{methods:?} {field} null");
                let is_named = named.contains(&field.as_str());
                if held.is_string() {
                    assert_eq!(with(json!("")), !is_named, "{methods:?} {field} empty");
                }
                let (of, key) = field.rsplit_once('/').unwrap();
                let mut said = whole.clone();
                if let Some(of) = said.pointer_mut(of).unwrap().as_object_mut() {
                    of.remove(key);
                    assert_eq!(reads(&said), !is_named && !needed.contains(&field.as_str()), "{methods:?} {field} left out");
                }
            }
        }
        let with = |field: &str, value: Value| {
            let mut item = item.clone();
            item[field] = value;
            reads_as_item(&item)
        };
        assert!(with("revision", json!(2.0)) && with("exitCode", json!(-1)));
        assert!(!with("revision", json!(0)) && !with("revision", json!(1.5)) && !with("exitCode", json!(1.5)));
        assert!(reads_as_notification("usage/changed", &json!(null)) && reads_as_notification("view/gap", &json!(null)));
    }

    /// A reply that does not read, or one to a resume that names another session, opens nothing: the send is refused in plain words,
    /// nothing in it is taken as Muse's word, and the next send asks again. Nor does one make a copy.
    #[tokio::test]
    async fn a_reply_that_names_no_session_opens_none() {
        let described = |session: &str| json!({ "sessionId": session, "activeTurnId": "turn-2", "approvalMode": { "mode": "promptUnmatched" } });
        let answer = |method: &str, result: &Value| json!({ "answers": { method: format!(r#"{{ "jsonrpc": "2.0", "id": $id, "result": {result} }}"#) } });
        for (method, result) in [
            ("session/start", json!({ "session": described("") })),
            ("session/start", json!({ "session": described("new"), "viewCursor": null })),
            ("session/start", json!({ "session": described("other's") })),
            ("session/resume", json!({ "session": described("another"), "history": { "mode": "none" } })),
            ("session/resume", json!({ "session": described("t's"), "history": null })),
        ] {
            let (dir, adapter) = fake(json!({}));
            adapter.send_message(send("other", "m-0", dir.path())).await.unwrap();
            if method == "session/resume" {
                adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
                turn_over(dir.path(), &adapter).await;
                adapter.disconnect().await.unwrap();
            }
            let own = adapter.shared.session_of("t");
            let result = result.to_string().replace("other's", &adapter.shared.session_of("other").unwrap());
            let result: Value = serde_json::from_str(&result.replace("t's", own.as_deref().unwrap_or_default())).unwrap();
            script(dir.path(), answer(method, &result));
            assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_NOT_OPENED, "{method} {result}");
            let host = adapter.thread_procs.lock().await["t"].clone();
            assert!(!matches!(*host.mode.lock().unwrap(), HostMode::Confirmed(_)) && !host.running("t") && !host.tools.built.load(Ordering::SeqCst), "{method} {result}");
            assert_eq!(adapter.shared.session_of("t"), own);
            script(dir.path(), json!({}));
            adapter.send_message(send("t", "m-3", dir.path())).await.unwrap();
            assert_eq!(frames(dir.path(), method).len(), 2 + usize::from(method == "session/start"), "{method} {result}");
            let _ = adapter.disconnect().await;
        }
    }

    /// As in Node, a line that is not one of Muse's frames ends its host, and what waits there for a reply is unanswered, never
    /// refused: an answer it may have taken is said to be unknown and stays saved.
    #[tokio::test]
    async fn a_reply_that_does_not_read_is_no_refusal() {
        let error = |error: &str| format!(r#"{{ "jsonrpc": "2.0", "id": $id, "error": {error} }}"#);
        let lines = [
            error("null"),
            error(r#"{ "message": "No" }"#),
            error(r#"{ "code": "1", "message": "No" }"#),
            error(r#"{ "code": 1 }"#),
            error(r#"{ "code": 1, "message": "No", "data": null }"#),
            error(r#"{ "code": 1, "message": "No", "data": { "kind": 1 } }"#),
            r#"{ "id": $id, "result": {} }"#.to_string(),
            r#"{ "jsonrpc": "2.0", "id": null, "result": {} }"#.to_string(),
            r#"{ "jsonrpc": "2.0", "id": $id, "method": 1 }"#.to_string(),
            "Muse is starting".to_string(),
        ];
        for line in lines {
            let (dir, adapter) = fake(json!({ "answers": { "approval/decide": line } }));
            let (tx, mut events) = mpsc::unbounded_channel();
            *adapter.shared.events_tx.lock().unwrap() = Some(tx);
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy" })).await;
            let card = next_card(&mut events).await.unwrap();
            let pid = adapter.thread_procs.lock().await["t"].child.lock().unwrap().as_ref().unwrap().id().unwrap();
            assert_eq!(adapter.answer_request(approve(&card)).await.unwrap_err(), MUSE_ANSWER_UNKNOWN, "{line}");
            assert_eq!((stands(&adapter, &card), answered_ids(dir.path())), (None, vec![card["id"].clone()]), "{line}");
            let seen = events_until(&mut events, |event| matches!(event, ProviderEvent::TurnCompleted { .. })).await;
            assert!(matches!(seen.last(), Some(ProviderEvent::TurnCompleted { status, .. }) if status == "failed"), "{line}: {seen:?}");
            host_gone(&adapter).await;
            process_ended(pid).await;
        }
    }

    /// A reply is matched by its ID's value, as Node matches it, and so is the code of a method Muse does not have.
    #[tokio::test]
    async fn a_reply_is_matched_by_the_value_of_its_id() {
        let (dir, adapter) = fake(json!({}));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let host = adapter.thread_procs.lock().await["t"].clone();
        let answered = |line: &'static str| {
            script(dir.path(), json!({ "answers": { "session/list": line } }));
            host.request("session/list", json!({}), 500)
        };
        assert_eq!(answered(r#"{ "jsonrpc": "2.0", "id": $id.0, "result": 1 }"#).await.unwrap(), 1);
        assert!(answered(r#"{ "jsonrpc": "2.0", "id": $id.0, "error": { "code": -32601.0, "message": "No" } }"#).await.unwrap_err().is(METHOD_NOT_FOUND));
        assert!(answered(r#"{ "jsonrpc": "2.0", "id": $id, "error": { "code": -32601, "message": "No", "data": { "kind": "unsupported" } } }"#).await.unwrap_err().is(METHOD_NOT_FOUND));
        assert!(!answered(r#"{ "jsonrpc": "2.0", "id": "$id", "result": 1 }"#).await.unwrap_err().refused, "the string answers nothing");
        assert!(!host.over());
        let _ = adapter.disconnect().await;
    }

    /// A frame with both an ID and a method is a request of Muse's own. It is refused as Node refuses it, by its own ID, and never read
    /// as a notification: a method that is one, whole or not, changes nothing and ends nothing.
    #[tokio::test]
    async fn a_request_of_muses_own_is_refused() {
        let (dir, adapter) = fake(json!({}));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let host = adapter.thread_procs.lock().await["t"].clone();
        let approval = json!({ "approvalId": "approval-1", "sessionId": adapter.shared.session_of("t"), "turnId": "turn-1", "toolName": "bash", "toolCallId": "call-1", "itemId": "item-1",
            "subject": { "kind": "shell" }, "availableChoices": [{ "choiceId": "yes", "decision": "approved", "label": "Allow once", "scope": "once" }], "currentRequirementId": { "approvalId": "approval-1", "sourceIndex": 0 } });
        assert!(reads_as_approval(&approval));
        for (id, method, params) in [(json!(7), "approval/request", json!({})), (json!("a-1"), "turn/completed", json!({})), (json!(8), "approval/requested", approval), (json!(9), "view/gap", json!({}))] {
            let asked = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
            act(dir.path(), &adapter, "t", json!({ "type": "line", "line": asked.to_string() })).await;
            // The first answer comes after the request, so the host has read that, and the second after the fake has read its refusal.
            for _ in 0..2 {
                host.call("session/list", json!({}), 10_000).await.unwrap();
            }
            let answered = std::fs::read_to_string(dir.path().join("requests.jsonl")).unwrap().lines().map(|line| serde_json::from_str::<Value>(line).unwrap()).find(|frame| frame.get("method").is_none() && frame["id"] == id);
            assert_eq!(answered.unwrap()["error"], json!({ "code": -32601, "message": "Sotto does not handle this request." }), "{method}");
        }
        assert!(!host.over() && !adapter.shared.requests.lock().unwrap().any_of("t"));
        let _ = adapter.disconnect().await;
    }

    /// Waits until a host's process has ended, reaped or not.
    async fn process_ended(pid: u32) {
        #[cfg(target_os = "linux")]
        {
            let running = || std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| !stat.rsplit(')').next().unwrap().trim_start().starts_with('Z'));
            let deadline = Instant::now() + Duration::from_secs(10);
            while running() && Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert!(!running(), "its process is ended");
        }
        let _ = pid;
    }

    /// When every host says the same unreadable thing, each send starts one host, says plainly that it was not sent, and leaves
    /// nothing up. None starts in between.
    #[tokio::test]
    async fn hosts_that_cannot_be_read_start_only_for_a_send() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy" })).await;
        next_card(&mut events).await.unwrap();
        script(dir.path(), json!({ "resumeAsksAgain": "subject" }));
        act(dir.path(), &adapter, "t", json!({ "type": "repeat-permission", "omit": "subject" })).await;
        host_gone(&adapter).await;
        for sends in 1..=3 {
            assert_eq!(adapter.send_message(send("t", &format!("again-{sends}"), dir.path())).await.unwrap_err(), MUSE_NOT_OPENED);
            host_gone(&adapter).await;
            assert_eq!(frames(dir.path(), "initialize").len(), 1 + sends);
            assert!(adapter.shared.requests.lock().unwrap().cards.is_empty());
        }
        assert_eq!(frames(dir.path(), "turn/start").len(), 1);
        // A host that has gone is not waited for.
        let gone = adapter.thread_procs.lock().await["t"].clone();
        assert_eq!(gone.request("turn/start", json!({}), 2_000).await.unwrap_err().message, "Muse process is not running.");
        let _ = adapter.disconnect().await;
    }

    /// A message on its way to a host that goes is not said to be sent, nor to be lost.
    #[tokio::test]
    async fn a_message_its_host_went_with_is_said_plainly() {
        let (dir, adapter) = fake(json!({ "exitOn": "turn/start" }));
        assert_eq!(adapter.send_message(send("t", "m-1", dir.path())).await.unwrap_err(), MUSE_SEND_LOST);
        let _ = adapter.disconnect().await;
    }

    /// As in Node, what a thread's list holds is that thread's, whatever session it names: shown there and answered in its own
    /// session, with no card on the thread whose session it names. One already up stays the thread's that has it when another
    /// thread's list names it too, and only that thread's answer is sent. Another session's end of one changes nothing, but a
    /// question another thread's own session settles goes.
    #[tokio::test]
    async fn what_a_threads_list_holds_is_that_threads() {
        let (dir, earlier) = fake(json!({}));
        earlier.send_message(send("t", "m-1", dir.path())).await.unwrap();
        earlier.send_message(send("other", "m-2", dir.path())).await.unwrap();
        act(dir.path(), &earlier, "other", json!({ "type": "permission", "text": "make deploy" })).await;
        let deadline = Instant::now() + Duration::from_secs(10);
        while !earlier.shared.requests.lock().unwrap().any_of("other") && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let approval = held_approval(&earlier);
        let question = json!({ "userInputId": "input-1", "sessionId": approval["sessionId"], "turnId": "turn-1", "toolName": "request_user_input", "questions": [{ "id": "q1", "question": "Which?", "selection": { "mode": "single" } }] });
        let session = earlier.shared.session_of("t");
        let _ = earlier.disconnect().await;
        script(dir.path(), json!({ "pendingList": { "approvals": [approval], "userInputs": [question.clone()] } }));
        let adapter = MuseAdapter::new(MuseAdapterConfig::fake(dir.path().to_path_buf(), FAKE_MUSE.into()));
        assert_eq!(adapter.send_message(send("t", "m-3", dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN);
        let up = || adapter.shared.requests.lock().unwrap().cards.clone();
        let (cards, approval) = (up(), &approval["approvalId"]);
        assert!(cards.len() == 2 && cards.values().all(|request| request.thread_id == "t"), "{cards:?}");
        adapter.send_message(send("other", "m-4", dir.path())).await.unwrap();
        let t_host = adapter.thread_procs.lock().await["t"].clone();
        assert!(up().len() == 2 && up().values().all(|request| request.thread_id == "t"), "{:?}", up());
        for card in cards.keys() {
            assert_eq!(adapter.answer_request(AnswerRequestInput { thread_id: "other".into(), ..approve(&json!({ "id": card })) }).await.unwrap_err(), MUSE_REQUEST_OVER);
        }
        assert!(frames(dir.path(), "approval/decide").is_empty() && frames(dir.path(), "userInput/answer").is_empty());
        // Nor does the other thread's host end them, the one by another session's word and the other by its own of an approval it has not.
        for (method, ended) in [("userInput/settled", &session), ("approval/resolved", &adapter.shared.session_of("other"))] {
            say(dir.path(), &adapter, "other", method, json!({ "sessionId": ended, "approvalId": approval, "userInputId": "input-1" })).await;
            assert_eq!(up().len(), 2, "{method}");
        }
        for card in cards.keys() {
            let _ = adapter.answer_request(approve(&json!({ "id": card }))).await;
        }
        for method in ["approval/decide", "userInput/answer"] {
            assert_eq!(frames(dir.path(), method)[0]["params"]["sessionId"].as_str(), session.as_deref(), "{method}");
        }
        adapter.shared.show("t", MuseAsk::Question(question), &t_host, None);
        say(dir.path(), &adapter, "other", "userInput/settled", json!({ "sessionId": adapter.shared.session_of("other"), "userInputId": "input-1" })).await;
        assert!(!up().contains_key("input-1"));
        let _ = adapter.disconnect().await;
    }

    /// A host speaks for its own thread's session alone, as in Node. What it says of another, whether that is another thread's or no
    /// thread's, changes nothing for either thread, whatever the method, and ends nothing, even where it does not read. Said of its
    /// own, each does something.
    #[tokio::test]
    async fn what_a_host_says_of_another_session_changes_nothing() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        adapter.send_message(send("other", "m-2", dir.path())).await.unwrap();
        turn_over(dir.path(), &adapter).await;
        act(dir.path(), &adapter, "other", json!({ "type": "permission", "text": "make deploy" })).await;
        adapter.thread_procs.lock().await["other"].call("session/list", json!({}), 10_000).await.unwrap();
        let (approval, host) = (held_approval(&adapter), adapter.thread_procs.lock().await["t"].clone());
        let mut another = approval.clone();
        another["approvalId"] = json!("approval-9");
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let item = |kind: &str| json!({ "itemId": "i-1", "kind": kind, "status": "completed", "revision": 1, "text": "Hello" });
        let failed = json!({ "turnId": "turn-9", "terminal": "failed", "error": { "kind": "configError", "message": AUDIT_FAILED } });
        let asked = json!({ "userInputId": "input-1", "turnId": "turn-9", "toolName": "x", "questions": [{ "id": "q", "question": "Which?", "selection": { "mode": "single" } }] });
        let said = [
            ("turn/started", json!({ "turnId": "turn-9" })),
            ("turn/completed", failed),
            ("item/started", json!({ "item": item("agentMessage") })),
            ("item/delta", json!({ "itemId": "i-1", "delta": "Hello" })),
            ("item/completed", json!({ "item": item("agentMessage") })),
            ("item/completed", json!({ "item": item("compaction") })),
            ("approval/requested", another),
            ("userInput/requested", asked),
            ("approval/resolved", json!({ "approvalId": approval["approvalId"] })),
            ("session/approvalModeChanged", json!({ "mode": "allowAll" })),
            ("item/delta", json!({ "itemId": 1 })),
            ("view/gap", json!({})),
        ];
        host.tools.resumed_with_tools.store(true, Ordering::SeqCst);
        let state = || {
            let turn = |thread: &str| adapter.shared.active_turns.lock().unwrap().get(thread).cloned();
            let mut cards: Vec<String> = adapter.shared.requests.lock().unwrap().cards.keys().cloned().collect();
            cards.sort();
            let compacted = *host.tools.uncompacted.lock().unwrap() != Uncompacted::Known;
            format!("{:?} {:?} {cards:?} {compacted} {:?} {} {}", turn("t"), turn("other"), *host.mode.lock().unwrap(), host.over(), adapter.shared.copied.lock().unwrap().len())
        };
        for session in [adapter.shared.session_of("other").unwrap(), "another".to_string(), adapter.shared.session_of("t").unwrap()] {
            let own = adapter.shared.session_of("t").as_ref() == Some(&session);
            // One of its own that does not read ends it, as `a_notification_that_does_not_read_ends_its_host` says.
            for (method, said) in said.iter().filter(|(_, said)| !own || said["itemId"] != 1) {
                *host.tools.uncompacted.lock().unwrap() = Uncompacted::Known;
                let before = state();
                let mut said = said.clone();
                said["sessionId"] = json!(session);
                say(dir.path(), &adapter, "t", method, said).await;
                move_ended(&adapter).await;
                let heard = std::iter::from_fn(|| events.try_recv().ok()).count() > 0;
                // The approval is the other thread's, so its end takes nothing down here.
                assert_eq!(heard || state() != before, own && *method != "approval/resolved", "{method} of {session}");
            }
        }
        host_gone(&adapter).await;
        let _ = adapter.disconnect().await;
    }

    /// The approval the thread has a card up for.
    fn held_approval(adapter: &MuseAdapter) -> Value {
        match adapter.shared.requests.lock().unwrap().cards.values().next().map(|request| &request.ask) {
            Some(MuseAsk::Approval(approval)) => approval.clone(),
            other => panic!("an approval is up: {other:?}"),
        }
    }

    /// A stage whose command changes while an answer to it is on its way, or is found changed by the read a press makes first,
    /// is told again, and no answer given to the old command goes to the new one.
    #[tokio::test]
    async fn an_answer_to_a_command_that_changed_is_the_users_to_give_again() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy" })).await;
        let card = next_card(&mut events).await.unwrap();
        let mut changed = held_approval(&adapter);
        put_answer(&adapter, &card, CardAnswer::Sent(0));
        changed["subject"]["command"] = json!("make release");
        ask(&adapter, &changed).await;
        assert_eq!(next_card(&mut events).await.unwrap()["text"], "make release");
        assert!(on_its_way(&adapter, &card));
        put_answer(&adapter, &card, CardAnswer::Unknown);
        // What the fake holds is still the first command.
        assert_eq!(adapter.answer_request(approve(&card)).await.unwrap_err(), MUSE_REQUEST_CHANGED);
        assert_eq!(next_card(&mut events).await.unwrap()["text"], "make deploy");
        assert!(choices(dir.path()).is_empty());
        adapter.answer_request(approve(&card)).await.unwrap();
        assert_eq!(choices(dir.path()), ["yes"]);
        let _ = adapter.disconnect().await;
    }

    /// What the fake's turns fail with on a session whose servers Muse will not give it, in Muse's own words.
    const AUDIT_FAILED: &str = "invalid run configuration: MCP startup audit failed; MCP is disabled for this runtime";

    /// A thread an earlier run left, whose session fails every turn on a new host that gives it servers, and this run's
    /// adapter for it. With `compacted` its stored history holds the compaction, which no host of this adapter ever saw,
    /// as with a thread Node compacted. Answers its session too.
    async fn left_by_an_earlier_run(compacted: bool) -> (tempfile::TempDir, MuseAdapter, mpsc::UnboundedReceiver<ProviderEvent>, String) {
        let (dir, earlier) = fake(json!({ "compactedToolsBug": true }));
        let (tx, mut events) = mpsc::unbounded_channel();
        *earlier.shared.events_tx.lock().unwrap() = Some(tx);
        earlier.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &earlier, "t", json!({ "type": "complete", "text": "First reply" })).await;
        assert!(!events_until(&mut events, |event| matches!(event, ProviderEvent::TurnCompleted { .. })).await.is_empty());
        earlier.disconnect().await.unwrap();
        let session = earlier.shared.records.lock().unwrap()["t"].muse_session_id.clone();
        let path = dir.path().join("native-sessions.json");
        let mut stored: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        stored["sessions"][&session]["compacted"] = json!(true);
        if compacted {
            let items = stored["sessions"][&session]["items"].as_array_mut().unwrap();
            items.push(json!({ "itemId": "c-1", "kind": "compaction", "status": "completed", "revision": 1, "turnId": null }));
        }
        std::fs::write(&path, stored.to_string()).unwrap();
        let adapter = MuseAdapter::new(MuseAdapterConfig::fake(dir.path().to_path_buf(), FAKE_MUSE.into()));
        adapter.use_thread_tools(one_thread("t"));
        let (tx, events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        (dir, adapter, events, session)
    }

    /// The failed turn a send ran, and what its record said when it ended.
    async fn failed_turn(events: &mut mpsc::UnboundedReceiver<ProviderEvent>) -> Option<Value> {
        let seen = events_until(events, |event| matches!(event, ProviderEvent::TurnCompleted { .. })).await;
        assert!(matches!(seen.last(), Some(ProviderEvent::TurnCompleted { status, .. }) if status == "failed"), "{seen:?}");
        seen.into_iter().rev().find_map(|event| match event {
            ProviderEvent::ActivityUpserted { activity, .. } if activity["kind"] == "turn" => Some(activity["error"].clone()),
            _ => None,
        })
    }

    /// What every turn record the adapter has shown since said, leaving out those that said nothing.
    fn said_since(events: &mut mpsc::UnboundedReceiver<ProviderEvent>) -> Vec<Value> {
        let mut said = Vec::new();
        while let Ok(event) = events.try_recv() {
            if let ProviderEvent::ActivityUpserted { activity, .. } = event {
                said.extend(activity.get("error").cloned());
            }
        }
        said
    }

    /// Waits until the thread's move has ended, as a send does.
    async fn move_ended(adapter: &MuseAdapter) {
        let moving = adapter.shared.moves.lock().unwrap().get("t").cloned();
        if let Some(mut moving) = moving {
            let _ = moving.wait_for(|moved| *moved).await;
        }
    }

    /// Muse 1.4.12 fails every turn of a compacted session whose runtime a new host built with Sotto's servers, and a copy
    /// of it builds cleanly. The thread moves onto a copy, as Node's `moveToCopy` moves it, saving what Node saves, and its
    /// next send runs on the copy, which a new host opened with the thread's servers. The compaction is found in the
    /// session's own history, so one this adapter never saw made counts.
    #[tokio::test]
    async fn a_compacted_thread_moves_onto_a_copy_when_a_new_host_cannot_give_it_its_tools() {
        let (dir, adapter, mut events, before) = left_by_an_earlier_run(true).await;
        adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
        assert_eq!(failed_turn(&mut events).await, Some(json!(MUSE_TURN_FAILED)), "nothing says a copy is coming before the history is read");
        // Sent while the history is still being read, so it waits for the copy.
        adapter.send_message(send("t", "m-3", dir.path())).await.unwrap();
        assert_eq!(said_since(&mut events), [json!(MUSE_COPYING_CONVERSATION)], "then the failed turn says so");
        let reads = frames(dir.path(), "session/read");
        assert_eq!(reads.len(), 1, "the history is read once");
        assert_eq!(reads[0]["params"], json!({ "sessionId": before, "excludeItems": false }));
        let forks = frames(dir.path(), "session/fork");
        assert_eq!(forks.len(), 1);
        assert_eq!((forks[0]["params"]["sessionId"].as_str(), forks[0]["params"]["excludeItems"].clone()), (Some(before.as_str()), json!(false)));
        let record = adapter.shared.records.lock().unwrap()["t"].clone();
        assert_ne!(record.muse_session_id, before, "the thread is on the copy");
        assert!(record.extra.get("forkCommandId").is_none());
        assert!(record.extra["forkedMessages"].as_array().is_some_and(|ids| !ids.is_empty()), "Node keeps the copy's rebuilt messages out of its log");
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join(MUSE_THREADS_FILE)).unwrap()).unwrap();
        assert_eq!(saved["t"]["museSessionId"], json!(record.muse_session_id), "saved");
        let resumes = frames(dir.path(), "session/resume");
        assert!(resumes.iter().all(|resume| resume["params"]["excludeItems"] == json!(true)), "no resume reads the history");
        let resume = resumes.last().unwrap();
        assert_eq!(resume["params"]["sessionId"], json!(record.muse_session_id));
        assert!(servers(resume).is_some(), "a new host opens the copy with the thread's servers");
        let starts = frames(dir.path(), "turn/start");
        assert_eq!(starts.last().unwrap()["params"]["sessionId"], json!(record.muse_session_id), "the next message starts a turn of the copy's own");
        act(dir.path(), &adapter, "t", json!({ "type": "complete", "text": "Second reply" })).await;
        let seen = events_until(&mut events, |event| matches!(event, ProviderEvent::TurnCompleted { .. })).await;
        assert!(matches!(seen.last(), Some(ProviderEvent::TurnCompleted { status, .. }) if status == "completed"), "{seen:?}");
        let _ = adapter.disconnect().await;
    }

    /// When Muse will not copy the conversation, or its copy does not read or is a session a thread has, its own or another's, the
    /// failed turn says so and the thread stays on its session.
    #[tokio::test]
    async fn a_compacted_thread_muse_will_not_copy_stays_on_its_session() {
        for copy in [None, Some(("copy", "")), Some(("other's", "inline")), Some(("own", "inline"))] {
            let (dir, adapter, mut events, before) = left_by_an_earlier_run(true).await;
            let mut other = adapter.shared.records.lock().unwrap()["t"].clone();
            other.muse_session_id = "other's".into();
            adapter.shared.records.lock().unwrap().insert("other".into(), other);
            script(dir.path(), match copy {
                None => json!({ "compactedToolsBug": true, "rejectFork": true }),
                Some((named, mode)) => {
                    let history = if mode.is_empty() { json!({ "items": [] }) } else { json!({ "mode": mode, "items": [] }) };
                    let served = json!({ "session": { "sessionId": if named == "own" { &before } else { named } }, "history": history });
                    json!({ "compactedToolsBug": true, "answers": { "session/fork": format!(r#"{{ "jsonrpc": "2.0", "id": $id, "result": {served} }}"#) } })
                }
            });
            adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
            assert_eq!(failed_turn(&mut events).await, Some(json!(MUSE_TURN_FAILED)));
            move_ended(&adapter).await;
            assert_eq!(said_since(&mut events), [json!(MUSE_COPYING_CONVERSATION), json!(MUSE_COPY_FAILED)], "{copy:?}");
            assert_eq!(adapter.shared.records.lock().unwrap()["t"].muse_session_id, before, "{copy:?}");
            let _ = adapter.disconnect().await;
        }
    }

    /// Has no write of the threads' records go through until `saves_again`: nothing can be renamed over a folder.
    fn saves_fail(root: &Path) {
        std::fs::rename(root.join(MUSE_THREADS_FILE), root.join("set-aside.json")).unwrap();
        std::fs::create_dir(root.join(MUSE_THREADS_FILE)).unwrap();
    }

    fn saves_again(root: &Path) {
        std::fs::remove_dir(root.join(MUSE_THREADS_FILE)).unwrap();
        std::fs::rename(root.join("set-aside.json"), root.join(MUSE_THREADS_FILE)).unwrap();
    }

    /// A send reads its thread's record with what it decides by, and without the lists that grow with the thread.
    #[test]
    fn a_send_reads_its_record_without_the_lists_in_it() {
        let record: MuseThreadRecord = serde_json::from_value(json!({ "museSessionId": "s", "cwd": "/", "modelId": "m", "runtimeMode": "auto", "pendingRuntimeMode": "full-access",
            "kind": "personal", "councilJudge": true, "answeredRequestIds": ["r-1"], "origins": [{ "messageId": "m-1" }], "forkedMessages": ["u-1"] }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(record.for_send()).unwrap(),
            json!({ "museSessionId": "s", "cwd": "/", "modelId": "m", "runtimeMode": "auto", "pendingRuntimeMode": "full-access", "kind": "personal", "councilJudge": true })
        );
    }

    /// A copy whose command cannot be saved is not asked for, and one Muse made that cannot be saved is not gone on to: the
    /// thread stays on its session and its host, its turn says so, and the next try asks for the copy under the same command.
    #[tokio::test]
    async fn a_move_that_cannot_be_saved_leaves_the_thread_where_it_was() {
        for made in [false, true] {
            let (dir, adapter, mut events, before) = left_by_an_earlier_run(true).await;
            script(dir.path(), json!({ "compactedToolsBug": true, "holdFork": made }));
            if !made {
                saves_fail(dir.path());
            }
            adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
            assert_eq!(failed_turn(&mut events).await, Some(json!(MUSE_TURN_FAILED)));
            if made {
                assert_eq!(frames_soon(dir.path(), "session/fork", 1).await.len(), 1);
                saves_fail(dir.path());
                act(dir.path(), &adapter, "t", json!({ "type": "release-fork" })).await;
            }
            move_ended(&adapter).await;
            assert_eq!(said_since(&mut events), [json!(MUSE_COPYING_CONVERSATION), json!(MUSE_COPY_UNSAVED)]);
            assert_eq!(frames(dir.path(), "session/fork").len(), usize::from(made), "no copy is asked for under a command that was not saved");
            assert_eq!(adapter.shared.records.lock().unwrap()["t"].muse_session_id, before);
            assert_eq!(adapter.shared.session_of("t").as_deref(), Some(before.as_str()));
            assert!(!adapter.thread_procs.lock().await["t"].gone.load(Ordering::SeqCst), "its host still has its session");
            saves_again(dir.path());
            script(dir.path(), json!({ "compactedToolsBug": true }));
            adapter.send_message(send("t", "m-3", dir.path())).await.unwrap();
            assert_eq!(failed_turn(&mut events).await, Some(json!(MUSE_TURN_FAILED)));
            move_ended(&adapter).await;
            let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join(MUSE_THREADS_FILE)).unwrap()).unwrap();
            assert_ne!(saved["t"]["museSessionId"], json!(before), "the thread is on the copy");
            let stored: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("native-sessions.json")).unwrap()).unwrap();
            let copies: Vec<&Value> = stored["sessions"].as_object().unwrap().values().filter(|session| session["forkedFrom"] == json!(before)).map(|session| &session["sessionId"]).collect();
            assert_eq!(copies, [&saved["t"]["museSessionId"]], "every try is the same command, so Muse makes one copy");
            let _ = adapter.disconnect().await;
        }
    }

    /// A permission mode that cannot be saved is refused, with a host to take it or without, and the thread's stays as it was.
    /// Muse is sent nothing.
    #[tokio::test]
    async fn a_mode_that_cannot_be_saved_is_not_changed() {
        for live in [false, true] {
            let (dir, adapter) = fake(json!({}));
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            turn_over(dir.path(), &adapter).await;
            if !live {
                adapter.disconnect().await.unwrap();
            }
            let record = || serde_json::to_value(&adapter.shared.records.lock().unwrap()["t"]).unwrap();
            let before = record();
            saves_fail(dir.path());
            assert_eq!(adapter.configure_thread("t".into(), Some("another-model".into()), Some("full-access".into()), None, None).await.unwrap_err(), MUSE_MODE_UNSAVED);
            assert_eq!(record(), before);
            assert_eq!(asked(dir.path()), ["turn"]);
            saves_again(dir.path());
            adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await.unwrap();
            assert_eq!((&record()["runtimeMode"], record().get(PENDING_MODE).is_some()), (&json!(if live { "full-access" } else { "approval-required" }), !live));
            let _ = adapter.disconnect().await;
        }
    }

    /// A live change Muse never answered for, answered with anything else as the mode or with nothing, or answered after naming
    /// another, does not take effect by itself: the thread stays in the mode it shows, and the next send asks for that one,
    /// whichever of the two is wider. While Muse does not take it either, nothing is sent, and pressing send again asks again. What
    /// was asked for stays pending for Node.
    #[tokio::test]
    async fn a_mode_muse_never_answered_for_is_not_the_threads() {
        for (shown, chosen) in [("approval-required", "full-access"), ("full-access", "approval-required")] {
            let (own, other) = (muse_approval_mode(Some(shown)), muse_approval_mode(Some(chosen)));
            for lost in [
                json!("exit"),
                json!("another"),
                json!(null),
                json!({}),
                json!({ "mode": other }),
                json!({ "effectiveMode": null }),
                json!({ "effectiveMode": other }),
                json!({ "effectiveMode": { "mode": null } }),
                json!({ "effectiveMode": { "mode": "onRequest" } }),
            ] {
                let (dir, adapter) = fake(json!({}));
                let sent = || SendMessageRequest { runtime_mode: Some(shown.into()), ..send("t", "m", dir.path()) };
                let saved = || serde_json::from_str::<Value>(&std::fs::read_to_string(dir.path().join(MUSE_THREADS_FILE)).unwrap()).unwrap()["t"].clone();
                adapter.send_message(sent()).await.unwrap();
                turn_over(dir.path(), &adapter).await;
                let mut answer = format!(r#"{{ "jsonrpc": "2.0", "id": $id, "result": {lost} }}"#);
                if lost == "another" {
                    let named = json!({ "jsonrpc": "2.0", "method": "session/approvalModeChanged", "params": { "sessionId": adapter.shared.session_of("t"), "mode": "onRequest" } });
                    answer = format!("{named}\n{}", answer.replace(&lost.to_string(), &json!({ "effectiveMode": { "mode": other } }).to_string()));
                }
                script(dir.path(), if lost == "exit" { json!({ "exitOn": "session/setApprovalMode", "approvalMode": null }) } else { json!({ "answers": { "session/setApprovalMode": answer } }) });
                assert_eq!(adapter.configure_thread("t".into(), None, Some(chosen.into()), None, None).await.unwrap_err(), MUSE_MODE_UNKNOWN);
                assert_eq!((&saved()["runtimeMode"], &saved()[PENDING_MODE], &saved()["settingsConfirmed"]), (&json!(shown), &json!(chosen), &json!(false)));
                for _ in 0..2 {
                    assert_eq!(adapter.send_message(sent()).await.unwrap_err(), MUSE_MODE_NOT_SET);
                }
                script(dir.path(), json!({ "approvalMode": null }));
                adapter.send_message(sent()).await.unwrap();
                assert_eq!(asked(dir.path()), ["turn", other, own, own, own, "turn"], "{shown} {lost}");
                assert_eq!((&saved()["runtimeMode"], saved().get(PENDING_MODE)), (&json!(shown), None));
                let _ = adapter.disconnect().await;
            }
        }
    }

    /// A mode a send asks for by itself is pending in the thread's record until Muse answers, as a chosen one is, so Node holds the
    /// thread after a rollback where the answer was lost. Muse taking it ends that, a refusal puts back what was there, and so does a
    /// host that went before it was asked. One that cannot be saved is not asked for.
    #[tokio::test]
    async fn a_mode_a_send_asks_for_is_pending_until_muse_answers() {
        for outcome in ["taken", "lost", "refused", "unsent", "unsaved"] {
            let (dir, adapter) = fake(json!({}));
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            adapter.disconnect().await.unwrap();
            let session = adapter.shared.session_of("t").unwrap();
            adapter.shared.took("t", &session, |record| drop(record.want_mode(Some(json!("auto")), Some(json!(true)))));
            let fields = |record: &Value| [record["runtimeMode"].clone(), record[PENDING_MODE].clone(), record["settingsConfirmed"].clone()];
            let saved = || fields(&serde_json::from_str::<Value>(&std::fs::read_to_string(dir.path().join(MUSE_THREADS_FILE)).unwrap()).unwrap()["t"]);
            let before = [json!("approval-required"), json!("auto"), json!(true)];
            assert_eq!(saved(), before);
            script(dir.path(), match outcome {
                "lost" => json!({ "exitOn": "session/setApprovalMode" }),
                "refused" => json!({ "ceiling": true }),
                _ => json!({}),
            });
            if outcome == "unsaved" {
                saves_fail(dir.path());
            }
            let sent = if outcome == "unsent" {
                let host = adapter.ensure_thread_process("t").await.unwrap();
                host.shutdown().await;
                adapter.set_mode(&host, "t", &session, "full-access").await.map_err(|rejection| rejection.map_or("unsaved", |_| MUSE_MODE_NOT_SET).to_string())
            } else {
                adapter.send_message(SendMessageRequest { runtime_mode: Some("full-access".into()), ..send("t", "m-2", dir.path()) }).await.map(|_| ())
            };
            let words = match outcome {
                "taken" => None,
                "unsaved" => Some(MUSE_SEND_MODE_UNSAVED),
                _ => Some(MUSE_MODE_NOT_SET),
            };
            assert_eq!(sent.err().as_deref(), words, "{outcome}");
            let kept = fields(&serde_json::to_value(&adapter.shared.records.lock().unwrap()["t"]).unwrap());
            if outcome == "unsaved" {
                saves_again(dir.path());
            } else {
                assert_eq!(kept, saved(), "{outcome}");
            }
            let expected = match outcome {
                "taken" => [json!("full-access"), json!(null), json!(false)],
                "lost" => [json!("approval-required"), json!("full-access"), json!(false)],
                _ => before,
            };
            assert_eq!(kept, expected, "{outcome}");
            assert_eq!(frames(dir.path(), "session/setApprovalMode").len(), usize::from(!outcome.starts_with("uns")), "{outcome}");
            let _ = adapter.disconnect().await;
        }
    }

    /// A mode Muse refuses leaves the thread's record as it was, with whatever was pending there, and the next send asks for the
    /// thread's own.
    #[tokio::test]
    async fn a_mode_muse_refuses_leaves_the_thread_in_its_own() {
        for pending in [None, Some(json!("full-access"))] {
            let (dir, adapter) = fake(json!({ "ceiling": true }));
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            turn_over(dir.path(), &adapter).await;
            adapter.shared.records.lock().unwrap().get_mut("t").unwrap().want_mode(pending, Some(json!(false)));
            let record = || serde_json::to_value(&adapter.shared.records.lock().unwrap()["t"]).unwrap();
            let before = record();
            assert_eq!(adapter.configure_thread("t".into(), None, Some("auto".into()), None, None).await.unwrap_err(), "Refused by the fixture ceiling");
            assert_eq!(record(), before);
            adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
            assert_eq!(asked(dir.path()), ["turn", "onRequest", "promptUnmatched", "turn"]);
            let _ = adapter.disconnect().await;
        }
    }

    /// A mode Muse took with a model it refused leaves the thread showing the mode before, as the whole change was turned down, so
    /// the next send asks for that one.
    #[tokio::test]
    async fn a_mode_taken_with_a_refused_model_is_not_the_threads() {
        let (dir, adapter) = fake(json!({ "rejectSetModel": ["refused-model"] }));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        turn_over(dir.path(), &adapter).await;
        assert_eq!(adapter.configure_thread("t".into(), Some("refused-model".into()), Some("full-access".into()), None, None).await.unwrap_err(), "Refused by the fixture");
        adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
        assert_eq!(asked(dir.path()), ["turn", "allowAll", "model", "promptUnmatched", "turn"]);
        let _ = adapter.disconnect().await;
    }

    /// Muse saying its session is in another mode leaves the host knowing none. Nothing is sent to
    /// the turn running then, and no mode is set under it, and the next turn's is asked for first. Muse saying the mode it was
    /// just asked for, and another session's mode, change nothing.
    #[tokio::test]
    async fn a_mode_muse_changed_is_asked_for_before_the_next_turn() {
        for (session, mode, known) in [("", json!("allowAll"), false), ("", json!("promptUnmatched"), true), ("another", json!("allowAll"), true)] {
            let (dir, adapter) = fake(json!({}));
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            let session = if session.is_empty() { adapter.shared.session_of("t").unwrap() } else { session.to_string() };
            say(dir.path(), &adapter, "t", "session/approvalModeChanged", json!({ "sessionId": session, "mode": mode })).await;
            let steered = adapter.send_message(send("t", "m-2", dir.path())).await;
            assert_eq!(steered.err().as_deref(), (!known).then_some(MUSE_TURN_MODE_UNKNOWN), "{mode}");
            turn_over(dir.path(), &adapter).await;
            adapter.send_message(send("t", "m-3", dir.path())).await.unwrap();
            assert_eq!(asked(dir.path()), if known { ["turn", "steer", "turn"] } else { ["turn", "promptUnmatched", "turn"] }, "{mode}");
            let _ = adapter.disconnect().await;
        }
    }

    /// A message Muse has taken runs a turn before its stream says so, and no mode is set under that one either.
    #[tokio::test]
    async fn a_turn_muse_took_a_message_for_is_running() {
        let (dir, adapter) = fake(json!({ "answers": { "turn/start": r#"{ "jsonrpc": "2.0", "id": $id, "result": { "turnId": "turn-1" } }"# } }));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        say(dir.path(), &adapter, "t", "session/approvalModeChanged", json!({ "sessionId": adapter.shared.session_of("t"), "mode": "allowAll" })).await;
        assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_TURN_MODE_UNKNOWN);
        assert_eq!(asked(dir.path()), ["turn"]);
        let _ = adapter.disconnect().await;
    }

    /// A gap in its stream ends a host as one that exited, unlike in Node: its turn says why, its cards go and nothing starts by
    /// itself. The thread's next send opens the session on a new host, which shows an approval the gap took and confirms the mode.
    /// With no turn running nothing is said.
    #[tokio::test]
    async fn a_gap_in_the_stream_ends_its_host() {
        for (running, asks) in [(true, true), (true, false), (false, false)] {
            let (dir, adapter) = fake(json!({}));
            let (tx, mut events) = mpsc::unbounded_channel();
            *adapter.shared.events_tx.lock().unwrap() = Some(tx);
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            act(dir.path(), &adapter, "t", json!({ "type": "question", "text": "Which port?" })).await;
            next_card(&mut events).await.unwrap();
            if !running {
                turn_over(dir.path(), &adapter).await;
            }
            script(dir.path(), json!({ "suppressApproval": true, "approvalMode": null }));
            if asks {
                act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy" })).await;
            } else {
                script(dir.path(), json!({ "approvalMode": null, "pendingList": {} }));
            }
            let pid = adapter.thread_procs.lock().await["t"].child.lock().unwrap().as_ref().unwrap().id().unwrap();
            while events.try_recv().is_ok() {}
            act(dir.path(), &adapter, "t", json!({ "type": "gap" })).await;
            host_gone(&adapter).await;
            process_ended(pid).await;
            let said: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
            if running {
                assert!(matches!(&said[0], ProviderEvent::RequestCleared { .. }), "{said:?}");
                assert!(matches!(&said[1], ProviderEvent::ActivityUpserted { activity, .. } if activity["status"] == "failed" && activity["error"] == MUSE_STREAM_GAP), "{said:?}");
                assert!(matches!(&said[2], ProviderEvent::TurnCompleted { status, .. } if status == "failed"), "{said:?}");
            }
            assert_eq!(said.len(), if running { 3 } else { 0 }, "{said:?}");
            assert_eq!((frames(dir.path(), "initialize").len(), frames(dir.path(), "session/resume").len()), (1, 0), "nothing starts by itself");
            let sent = adapter.send_message(send("t", "m-2", dir.path())).await;
            assert_eq!(sent.err().as_deref(), asks.then_some(MUSE_REQUESTS_OPEN));
            if asks {
                assert!(matches!(next_card(&mut events).await, Some(card) if card["kind"] == "permission" && card["text"] == "make deploy"));
            }
            let expected: &[&str] = if asks { &["turn"] } else { &["turn", "promptUnmatched", "turn"] };
            assert_eq!(asked(dir.path()), expected);
            assert_eq!((frames(dir.path(), "initialize").len(), frames(dir.path(), "session/resume").len(), frames(dir.path(), "approval/listPending").len()), (2, 1, 1));
            let _ = adapter.disconnect().await;
        }
    }

    /// A turn whose start Muse never said is put up as it fails, so the thread says why, whatever ended it. One that ends with nothing to
    /// say is not.
    #[tokio::test]
    async fn a_turn_muse_never_said_it_started_still_says_why_it_failed() {
        let completed = |terminal: &str| json!({ "type": "line", "line": json!({ "jsonrpc": "2.0", "method": "turn/completed", "params": { "sessionId": "own", "turnId": "turn-1", "terminal": terminal } }).to_string() });
        for (ended, words) in [(json!({ "type": "exit" }), Some(THREAD_PROCESS_LOST)), (json!({ "type": "gap" }), Some(MUSE_STREAM_GAP)), (completed("failed"), Some(MUSE_TURN_FAILED)), (completed("completed"), None)] {
            let (dir, adapter) = fake(json!({ "answers": { "turn/start": r#"{ "jsonrpc": "2.0", "id": $id, "result": { "turnId": "turn-1" } }"# } }));
            let (tx, mut events) = mpsc::unbounded_channel();
            *adapter.shared.events_tx.lock().unwrap() = Some(tx);
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            let ended = serde_json::from_str(&ended.to_string().replace("own", &adapter.shared.session_of("t").unwrap())).unwrap();
            act(dir.path(), &adapter, "t", ended).await;
            let seen = events_until(&mut events, |event| matches!(event, ProviderEvent::TurnCompleted { .. })).await;
            assert!(matches!(seen.last(), Some(ProviderEvent::TurnCompleted { turn_id, .. }) if turn_id == "turn-1"), "{seen:?}");
            if let Some(words) = words {
                assert!(matches!(&seen[0], ProviderEvent::TurnStarted { turn_id, after_message_id, .. } if turn_id == "turn-1" && after_message_id.as_deref() == Some("m-1")), "{seen:?}");
                assert!(matches!(&seen[1], ProviderEvent::ActivityUpserted { activity, .. } if activity["turnId"] == "turn-1" && activity["status"] == "failed" && activity["error"] == words), "{seen:?}");
            }
            assert_eq!(seen.len(), if words.is_some() { 3 } else { 1 }, "{seen:?}");
            let _ = adapter.disconnect().await;
        }
    }

    /// Muse's answer to a message can be read together with what came after it, before the message's sender has it. A turn that ended
    /// meanwhile stays as it ended, one whose host went with it ends as failed and says why, each once, and neither is left running.
    #[tokio::test]
    async fn a_turn_that_is_over_before_its_sender_hears_of_it_is_not_left_running() {
        let gap = ("view/gap", json!({}));
        let started = ("turn/started", json!({ "turnId": "turn-1" }));
        let completed = ("turn/completed", json!({ "turnId": "turn-1", "terminal": "completed" }));
        for (after, status, said) in [
            (vec![&gap], "failed", Some(MUSE_STREAM_GAP)),
            (vec![&started, &gap], "failed", Some(MUSE_STREAM_GAP)),
            (vec![&started, &completed, &gap], "completed", None),
            (vec![&started, &completed], "completed", None),
        ] {
            let (dir, adapter) = fake(json!({}));
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            turn_over(dir.path(), &adapter).await;
            let (tx, mut events) = mpsc::unbounded_channel();
            *adapter.shared.events_tx.lock().unwrap() = Some(tx);
            let mut lines = vec![r#"{ "jsonrpc": "2.0", "id": $id, "result": { "turnId": "turn-1" } }"#.to_string()];
            for (method, params) in &after {
                let mut params = params.clone();
                params["sessionId"] = json!(adapter.shared.session_of("t"));
                lines.push(json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string());
            }
            script(dir.path(), json!({ "answers": { "turn/start": lines.join("\n") } }));
            let sent = adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
            assert_eq!((sent.status.as_str(), sent.turn_id.as_str()), ("accepted", "turn-1"));
            // The end can be read after the answer its sender was given, so it is waited for.
            let mut seen = Vec::new();
            while !matches!(seen.last(), Some(ProviderEvent::TurnCompleted { .. })) {
                seen.push(tokio::time::timeout(Duration::from_secs(10), events.recv()).await.expect("the turn ends").unwrap());
            }
            assert!(!adapter.shared.active_turns.lock().unwrap().contains_key("t"), "{after:?}");
            let of_turn = |kind: fn(&ProviderEvent) -> bool| seen.iter().filter(|event| kind(event)).count();
            assert_eq!((of_turn(|event| matches!(event, ProviderEvent::TurnStarted { .. })), of_turn(|event| matches!(event, ProviderEvent::TurnCompleted { .. }))), (1, 1), "{seen:?}");
            assert!(matches!(seen.last(), Some(ProviderEvent::TurnCompleted { status: ended, .. }) if ended == status), "{seen:?}");
            assert!(seen.iter().any(|event| matches!(event, ProviderEvent::ActivityUpserted { activity, .. } if activity.get("error").and_then(Value::as_str) == said)), "{seen:?}");
            // It ends no second time, as it could where its sender and its host's end come to it together.
            adapter.shared.complete_turn("t".into(), &json!({ "turnId": "turn-1", "terminal": "failed" }), Some(THREAD_PROCESS_LOST));
            assert!(events.try_recv().is_err());
            if after.contains(&&gap) {
                host_gone(&adapter).await;
            }
            script(dir.path(), json!({}));
            adapter.send_message(send("t", "m-3", dir.path())).await.unwrap();
            assert_eq!(asked(dir.path()), ["turn", "turn", "turn"], "{after:?}");
            let _ = adapter.disconnect().await;
        }
    }

    /// A turn ended as failed with its host can still run in Muse. Where the next host finds it, by Muse's description with or without
    /// its ID or by its stream, its own end is heard: the thread is not left running, nor held back. An end said once more changes nothing, the next turn included.
    #[tokio::test]
    async fn a_turn_a_new_host_finds_again_ends_again() {
        for found in ["turn", "status", "started"] {
            let (dir, adapter) = fake(json!({}));
            let (tx, mut events) = mpsc::unbounded_channel();
            *adapter.shared.events_tx.lock().unwrap() = Some(tx);
            let turn = adapter.send_message(send("t", "m-1", dir.path())).await.unwrap().turn_id;
            let session = adapter.shared.session_of("t").unwrap();
            act(dir.path(), &adapter, "t", json!({ "type": "exit" })).await;
            host_gone(&adapter).await;
            let described = match found {
                "turn" => json!({ "sessionId": session, "activeTurnId": turn }),
                "status" => json!({ "sessionId": session, "status": "running", "activeTurnId": null }),
                _ => json!({ "sessionId": session }),
            };
            let mut resumed = format!(r#"{{ "jsonrpc": "2.0", "id": $id, "result": {} }}"#, json!({ "session": described, "history": { "mode": "none" } }));
            if found == "started" {
                let started = json!({ "jsonrpc": "2.0", "method": "turn/started", "params": { "sessionId": session, "turnId": turn } });
                resumed = format!("{started}\n{resumed}");
            }
            script(dir.path(), json!({ "answers": { "session/resume": resumed } }));
            assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_TURN_MODE_UNKNOWN, "{found}");
            let host = adapter.thread_procs.lock().await["t"].clone();
            assert!(host.running("t"), "{found}");
            let seen = |events: &mut mpsc::UnboundedReceiver<ProviderEvent>| {
                let mut seen = Vec::new();
                while let Ok(event) = events.try_recv() {
                    match event {
                        ProviderEvent::TurnStarted { .. } => seen.push("started".to_string()),
                        ProviderEvent::TurnCompleted { status, .. } => seen.push(status),
                        _ => {}
                    }
                }
                seen
            };
            let before = if found == "started" { vec!["started", "failed", "started"] } else { vec!["started", "failed"] };
            assert_eq!(seen(&mut events), before, "{found}");
            let ended = json!({ "sessionId": session, "turnId": turn, "terminal": "completed" });
            say(dir.path(), &adapter, "t", "turn/completed", ended.clone()).await;
            assert!(!host.running("t") && !adapter.shared.active_turns.lock().unwrap().contains_key("t"), "{found}");
            assert_eq!(seen(&mut events), ["completed"], "{found}");
            say(dir.path(), &adapter, "t", "turn/completed", ended.clone()).await;
            assert!(seen(&mut events).is_empty(), "{found}");
            adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await.unwrap();
            adapter.send_message(send("t", "m-3", dir.path())).await.unwrap();
            assert_eq!(asked(dir.path()), ["turn", "allowAll", "promptUnmatched", "turn"], "{found}");
            say(dir.path(), &adapter, "t", "turn/completed", ended).await;
            assert!(adapter.thread_procs.lock().await["t"].running("t"), "{found}");
            assert_eq!(seen(&mut events), ["started"], "{found}");
            let _ = adapter.disconnect().await;
        }
    }

    /// A host that is no longer read knows no mode from before anything of it is ended, so a send that found its mode confirmed sends
    /// it nothing.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_host_no_longer_read_knows_no_mode() {
        let line = |line: &str| json!({ "type": "line", "line": line });
        for mut ended in [json!({ "type": "gap" }), json!({ "type": "exit" }), line("Muse is starting"), line(r#"{ "jsonrpc": "2.0", "method": "turn/completed" }"#)] {
            let (dir, adapter) = fake(json!({}));
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            let host = adapter.thread_procs.lock().await["t"].clone();
            assert!(matches!(*host.mode.lock().unwrap(), HostMode::Confirmed(_)));
            ended["id"] = json!("ended");
            ended["sessionId"] = json!(adapter.shared.session_of("t"));
            {
                // The reader waits for this as it takes the thread's cards down, the first thing it ends.
                let _cards = adapter.shared.requests.lock().unwrap();
                std::fs::write(dir.path().join("control.json"), ended.to_string()).unwrap();
                let deadline = Instant::now() + Duration::from_secs(10);
                while !host.over() {
                    assert!(Instant::now() < deadline, "the host is lost");
                    std::thread::yield_now();
                }
                assert!(!host.gone.load(Ordering::SeqCst), "nothing of it is ended yet");
                assert_eq!(*host.mode.lock().unwrap(), HostMode::Unknown, "{ended}");
            }
            let _ = adapter.disconnect().await;
        }
    }

    /// One heard while the session is opened, or while a message or an answer is on its way, says what a host that exits then does.
    #[tokio::test]
    async fn a_gap_heard_while_muse_is_asked_something_loses_it() {
        for (method, words) in [("session/start", MUSE_NOT_OPENED), ("session/resume", MUSE_NOT_OPENED), ("session/setApprovalMode", MUSE_MODE_NOT_SET), ("turn/start", MUSE_SEND_LOST), ("approval/decide", MUSE_ANSWER_UNKNOWN)] {
            let gap = json!({ "answers": { method: r#"{ "jsonrpc": "2.0", "method": "view/gap", "params": {} }"# } });
            let (dir, adapter) = fake(json!({}));
            let (tx, mut events) = mpsc::unbounded_channel();
            *adapter.shared.events_tx.lock().unwrap() = Some(tx);
            if method != "session/start" {
                adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            }
            let lost = if method == "approval/decide" {
                act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "make deploy" })).await;
                let card = next_card(&mut events).await.unwrap();
                script(dir.path(), gap);
                let lost = adapter.answer_request(approve(&card)).await;
                assert_eq!((stands(&adapter, &card), answered_ids(dir.path())), (None, vec![card["id"].clone()]));
                script(dir.path(), json!({ "pendingList": {} }));
                lost
            } else {
                if method != "session/start" {
                    turn_over(dir.path(), &adapter).await;
                }
                if method == "session/resume" {
                    adapter.disconnect().await.unwrap();
                }
                script(dir.path(), gap);
                let lost = adapter.send_message(SendMessageRequest { runtime_mode: Some("auto".into()), ..send("t", "m-2", dir.path()) }).await.map(|_| ());
                script(dir.path(), json!({}));
                lost
            };
            assert_eq!(lost.unwrap_err(), words, "{method}");
            host_gone(&adapter).await;
            let hosts = frames(dir.path(), "initialize").len();
            adapter.send_message(send("t", "m-3", dir.path())).await.unwrap();
            assert_eq!(frames(dir.path(), "initialize").len(), hosts + 1, "{method}: a new host");
            let _ = adapter.disconnect().await;
        }
    }

    /// The same failure with no compaction in the history is not one a copy clears, so the thread stays where it is and the
    /// turn says what any failed one does.
    #[tokio::test]
    async fn the_same_failure_without_a_compaction_moves_nothing() {
        let (dir, adapter, mut events, before) = left_by_an_earlier_run(false).await;
        adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
        assert_eq!(failed_turn(&mut events).await, Some(json!(MUSE_TURN_FAILED)));
        move_ended(&adapter).await;
        assert_eq!(frames(dir.path(), "session/read").len(), 1);
        assert!(said_since(&mut events).is_empty(), "and nothing more is said");
        assert!(frames(dir.path(), "session/fork").is_empty());
        assert_eq!(adapter.shared.records.lock().unwrap()["t"].muse_session_id, before);
        let _ = adapter.disconnect().await;
    }

    /// A history Muse will not serve decides nothing: the turn says no more, and the next failure reads again.
    #[tokio::test]
    async fn a_history_muse_will_not_read_is_read_again_at_the_next_failure() {
        let (dir, adapter, mut events, before) = left_by_an_earlier_run(true).await;
        let script = dir.path().join("script.json");
        std::fs::write(&script, json!({ "compactedToolsBug": true, "rejectRead": true }).to_string()).unwrap();
        adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
        assert_eq!(failed_turn(&mut events).await, Some(json!(MUSE_TURN_FAILED)));
        move_ended(&adapter).await;
        assert!(said_since(&mut events).is_empty(), "nothing more is said");
        assert!(frames(dir.path(), "session/fork").is_empty());
        assert_eq!(adapter.shared.records.lock().unwrap()["t"].muse_session_id, before);
        std::fs::write(&script, json!({ "compactedToolsBug": true }).to_string()).unwrap();
        adapter.send_message(send("t", "m-3", dir.path())).await.unwrap();
        assert_eq!(failed_turn(&mut events).await, Some(json!(MUSE_TURN_FAILED)));
        move_ended(&adapter).await;
        assert_eq!(said_since(&mut events), [json!(MUSE_COPYING_CONVERSATION)]);
        assert_ne!(adapter.shared.records.lock().unwrap()["t"].muse_session_id, before, "the thread is on the copy");
        let _ = adapter.disconnect().await;
    }

    /// A host with no `session/read` serves the history to a resume of the session it already has open. Another session's is none.
    #[tokio::test]
    async fn a_host_that_cannot_read_a_session_serves_its_history_to_a_resume() {
        for missing in [json!(true), json!("code")] {
            let (dir, adapter, mut events, before) = left_by_an_earlier_run(true).await;
            script(dir.path(), json!({ "compactedToolsBug": true, "noSessionRead": missing }));
            adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
            assert!(failed_turn(&mut events).await.is_some());
            move_ended(&adapter).await;
            assert_eq!(said_since(&mut events), [json!(MUSE_COPYING_CONVERSATION)], "{missing}");
            assert_ne!(adapter.shared.records.lock().unwrap()["t"].muse_session_id, before, "the thread is on the copy");
            let resumes = frames(dir.path(), "session/resume");
            let read = &resumes.last().unwrap()["params"];
            assert_eq!((resumes.len(), read["sessionId"].as_str(), &read["excludeItems"]), (2, Some(before.as_str()), &json!(false)));
            assert!(read.get("config").is_none(), "the runtime is built already");
            let _ = adapter.disconnect().await;
        }
        let another = r#"{ "jsonrpc": "2.0", "id": $id, "result": { "session": { "sessionId": "another" }, "history": { "mode": "inline", "items": [] } } }"#;
        let (dir, adapter) = fake(json!({}));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        script(dir.path(), json!({ "noSessionRead": true, "answers": { "session/resume": another } }));
        let host = adapter.thread_procs.lock().await["t"].clone();
        assert!(read_history(&host, &adapter.shared.session_of("t").unwrap(), 10_000).await.is_err());
        let _ = adapter.disconnect().await;
    }

    /// A further page's cursor, or a count of more items than were served, each say a history is not whole.
    #[test]
    fn a_history_is_whole_only_with_no_page_or_item_left() {
        let items = [json!({ "kind": "userMessage" })];
        for (history, whole) in [
            (json!({}), true),
            (json!({ "nextCursor": null, "totalItemCount": 1 }), true),
            (json!({ "nextCursor": "" }), true),
            (json!({ "nextCursor": "page-2" }), false),
            (json!({ "nextCursor": null, "totalItemCount": 2 }), false),
        ] {
            assert_eq!(whole_history(&json!({ "history": history }), &items), whole, "{history}");
        }
    }

    /// A page of the history with no compaction on it decides nothing, so nothing moves and the next failure reads again.
    /// One that shows a compaction is enough.
    #[tokio::test]
    async fn a_page_of_history_proves_a_compaction_but_never_the_lack_of_one() {
        for (page, moves) in [(1, false), (3, true)] {
            let (dir, adapter, mut events, before) = left_by_an_earlier_run(true).await;
            let path = dir.path().join("native-sessions.json");
            let mut stored: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            let items = stored["sessions"][&before]["items"].as_array_mut().unwrap();
            assert_eq!(items.iter().position(is_compaction), Some(2));
            items.push(json!({ "itemId": "last", "kind": "agentMessage", "status": "completed", "revision": 1, "turnId": null, "text": "Later" }));
            std::fs::write(&path, stored.to_string()).unwrap();
            script(dir.path(), json!({ "compactedToolsBug": true, "pageRead": page }));
            for message in if moves { vec!["m-2"] } else { vec!["m-2", "m-3"] } {
                adapter.send_message(send("t", message, dir.path())).await.unwrap();
                assert_eq!(failed_turn(&mut events).await, Some(json!(MUSE_TURN_FAILED)));
                move_ended(&adapter).await;
            }
            assert_eq!(frames(dir.path(), "session/read").len(), if moves { 1 } else { 2 });
            assert_eq!(adapter.shared.records.lock().unwrap()["t"].muse_session_id != before, moves);
            let _ = adapter.disconnect().await;
        }
    }

    /// A whole history with no compaction is read once on a host. A compaction that completes there since, even while the
    /// history is being read, has the next failure read it again.
    #[tokio::test]
    async fn a_history_without_a_compaction_is_read_once_until_one_completes() {
        let (dir, adapter, mut events, before) = left_by_an_earlier_run(false).await;
        let reads = || frames(dir.path(), "session/read").len();
        for (message, count) in [("m-2", 1), ("m-3", 1)] {
            adapter.send_message(send("t", message, dir.path())).await.unwrap();
            assert_eq!(failed_turn(&mut events).await, Some(json!(MUSE_TURN_FAILED)));
            move_ended(&adapter).await;
            assert_eq!(reads(), count, "{message}");
        }
        let host = adapter.thread_procs.lock().await["t"].clone();
        adapter.compact("t".into()).await.unwrap();
        assert_eq!(*host.tools.uncompacted.lock().unwrap(), Uncompacted::Unknown);
        adapter.send_message(send("t", "m-4", dir.path())).await.unwrap();
        assert!(failed_turn(&mut events).await.is_some());
        move_ended(&adapter).await;
        assert_eq!(reads(), 2);
        assert_ne!(adapter.shared.records.lock().unwrap()["t"].muse_session_id, before, "the thread is on the copy");
        let _ = adapter.disconnect().await;
    }

    /// A compaction that completes while a history without it is on its way leaves nothing known.
    #[tokio::test]
    async fn a_compaction_made_while_the_history_is_read_is_not_forgotten() {
        let (dir, adapter, _events, before) = left_by_an_earlier_run(false).await;
        script(dir.path(), json!({}));
        adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
        let host = adapter.thread_procs.lock().await["t"].clone();
        for (compacted, known) in [(true, Uncompacted::Unknown), (false, Uncompacted::Known)] {
            let reading = move_to_copy(host.clone(), None, MoveGate::begin(&adapter.shared, "t", &before), 10_000);
            let compacting = async {
                if compacted {
                    *host.tools.uncompacted.lock().unwrap() = Uncompacted::Unknown;
                }
            };
            tokio::join!(reading, compacting);
            assert_eq!(*host.tools.uncompacted.lock().unwrap(), known);
        }
        let _ = adapter.disconnect().await;
    }

    /// A send that was opening the thread's session when a move began goes to the copy, not to the session the move leaves,
    /// whether it was waiting for the thread's host or for the model it asked for. One meant for a turn that has ended since
    /// starts the copy's next.
    #[tokio::test]
    async fn a_send_under_way_when_a_move_begins_goes_to_the_copy() {
        for steer in [false, true] {
            let (dir, adapter, mut events, before) = left_by_an_earlier_run(true).await;
            script(dir.path(), json!({ "parkSetModel": "another-model" }));
            adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
            let host = adapter.thread_procs.lock().await["t"].clone();
            let mut next = send("t", "m-3", dir.path());
            if steer {
                next.model_id = Some("another-model".into());
            } else {
                act(dir.path(), &adapter, "t", json!({ "type": "complete", "text": "Reply" })).await;
                assert!(!events_until(&mut events, |event| matches!(event, ProviderEvent::TurnCompleted { .. })).await.is_empty());
            }
            let held = adapter.thread_procs.lock().await;
            // The send is polled first, so it is past its first look for a move when this one begins.
            let moving = async {
                if steer {
                    drop(held);
                    assert_eq!(frames_soon(dir.path(), "session/setModel", 1).await.len(), 1);
                    let gate = MoveGate::begin(&adapter.shared, "t", &before);
                    adapter.shared.complete_turn("t".into(), &json!({ "terminal": "failed" }), None);
                    move_to_copy(host.clone(), None, gate, 10_000).await;
                } else {
                    let gate = MoveGate::begin(&adapter.shared, "t", &before);
                    drop(held);
                    move_to_copy(host.clone(), None, gate, 10_000).await;
                }
            };
            let (sent, ()) = tokio::join!(adapter.send_message(next), moving);
            sent.unwrap();
            let copy = adapter.shared.records.lock().unwrap()["t"].muse_session_id.clone();
            assert_ne!(copy, before);
            let turns: Vec<Value> = frames(dir.path(), "turn/start").iter().map(|start| start["params"]["sessionId"].clone()).collect();
            assert_eq!(turns, [json!(before), json!(before), json!(copy)], "steer: {steer}");
            assert!(frames(dir.path(), "turn/steer").is_empty());
            let _ = adapter.disconnect().await;
        }
    }

    /// A permission or model change made while the thread moves reaches the copy: it waits for the move, and the copy's first
    /// open puts it in the thread's mode and on its model before any turn, though the record already names both.
    #[tokio::test]
    async fn a_change_made_during_a_move_reaches_the_copy() {
        let (dir, adapter, _events, before) = left_by_an_earlier_run(true).await;
        script(dir.path(), json!({}));
        let sent = |message: &str, mode: &str| SendMessageRequest { runtime_mode: Some(mode.into()), ..send("t", message, dir.path()) };
        adapter.send_message(sent("m-2", "full-access")).await.unwrap();
        let host = adapter.thread_procs.lock().await["t"].clone();
        let gate = MoveGate::begin(&adapter.shared, "t", &before);
        let (configured, ()) = tokio::join!(
            adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None),
            move_to_copy(host, None, gate, 10_000)
        );
        configured.unwrap();
        let record = || adapter.shared.records.lock().unwrap()["t"].clone();
        let copy = record().muse_session_id;
        assert_ne!(copy, before);
        assert_eq!(asked(dir.path()), ["turn", "allowAll", "turn"], "the change waited for the move");
        assert_eq!((record().runtime_mode.as_deref(), record().extra[PENDING_MODE].as_str()), (Some("full-access"), Some("approval-required")));
        adapter.send_message(sent("m-3", "approval-required")).await.unwrap();
        let of_copy: Vec<(String, Value)> = std::fs::read_to_string(dir.path().join("requests.jsonl"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|frame| frame["params"]["sessionId"] == json!(copy) && !frame["method"].as_str().unwrap().starts_with("fixture/"))
            .map(|frame| (frame["method"].as_str().unwrap().to_string(), frame["params"]["mode"].clone()))
            .collect();
        let expected = [("session/resume", json!(null)), ("approval/listPending", json!(null)), ("session/setApprovalMode", json!("promptUnmatched")), ("turn/start", json!(null))];
        assert_eq!(of_copy, expected.map(|(method, mode)| (method.to_string(), mode)));
        assert!(record().extra.get(PENDING_MODE).is_none());
        let sets = frames(dir.path(), "session/setApprovalMode").len();
        adapter.send_message(sent("m-4", "approval-required")).await.unwrap();
        assert_eq!(frames(dir.path(), "session/setApprovalMode").len(), sets, "once");
        let _ = adapter.disconnect().await;
    }

    /// A permission mode chosen while no host has the thread's session open, after a disconnect, an exit or a refused resume,
    /// is saved as pending beside the one Muse last took, so Node holds the thread's sends after a rollback. The next send asks
    /// for the mode it carries, whatever either field says. Choosing the mode the thread runs in saves nothing.
    #[tokio::test]
    async fn a_mode_chosen_with_no_host_is_set_before_the_next_turn() {
        for (case, carried) in ["disconnected", "exited", "not opened"].into_iter().flat_map(|case| [(case, "approval-required"), (case, "full-access")]) {
            let (dir, adapter) = fake(json!({}));
            let sent = |message: &str, mode: &str| SendMessageRequest { runtime_mode: Some(mode.into()), ..send("t", message, dir.path()) };
            adapter.configure_thread("t".into(), None, Some("auto".into()), None, None).await.unwrap();
            assert!(adapter.shared.records.lock().unwrap().is_empty(), "a thread with no session has nothing to save it on");
            adapter.send_message(sent("m-1", "full-access")).await.unwrap();
            turn_over(dir.path(), &adapter).await;
            if case == "exited" {
                act(dir.path(), &adapter, "t", json!({ "type": "exit" })).await;
                host_gone(&adapter).await;
            } else {
                adapter.disconnect().await.unwrap();
            }
            if case == "not opened" {
                script(dir.path(), json!({ "rejectResume": true }));
                adapter.send_message(sent("m-0", "full-access")).await.unwrap_err();
                script(dir.path(), json!({}));
            }
            let saved = || serde_json::from_str::<Value>(&std::fs::read_to_string(dir.path().join(MUSE_THREADS_FILE)).unwrap()).unwrap()["t"].clone();
            adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await.unwrap();
            assert!(saved().get(PENDING_MODE).is_none());
            // As Node leaves it once Muse has taken them all.
            adapter.shared.took("t", &adapter.shared.session_of("t").unwrap(), |record| drop(record.extra.insert("settingsConfirmed".into(), json!(true))));
            // Choosing that one again leaves nothing else pending.
            for mode in ["approval-required", "full-access", "approval-required"] {
                adapter.configure_thread("t".into(), None, Some(mode.into()), None, None).await.unwrap();
                assert_eq!((&saved()["runtimeMode"], &saved()[PENDING_MODE], &saved()["settingsConfirmed"]), (&json!("full-access"), &json!(mode), &json!(false)));
            }
            adapter.send_message(sent("m-2", carried)).await.unwrap();
            let before: &[&str] = if carried == "full-access" { &[] } else { &["promptUnmatched"] };
            assert_eq!(asked(dir.path()), [&["turn"], before, &["turn"]].concat(), "{case}: it is in full access");
            assert_eq!((&saved()["runtimeMode"], saved().get(PENDING_MODE)), (&json!(carried), None));
            let _ = adapter.disconnect().await;
        }
    }

    /// Nothing is taken as confirmed from a thread's record: not the mode Node left it in, one Node left pending, or none. What Muse
    /// says as it opens the session is, and the next send asks for the mode it carries only where Muse named none or another, once
    /// on each host. Whichever it was, the record then has that mode and none pending.
    #[tokio::test]
    async fn a_new_host_goes_by_what_muse_says_whatever_the_record_does() {
        for (left, pending) in [(Some("approval-required"), None), (Some("approval-required"), Some("full-access")), (Some("full-access"), Some("approval-required")), (None, None)] {
            for described in [json!({ "mode": "promptUnmatched" }), json!({ "mode": "allowAll" }), json!({ "mode": "denyUnmatched" }), json!(null)] {
                let (dir, earlier) = fake(json!({ "approvalMode": described }));
                earlier.send_message(send("t", "m-1", dir.path())).await.unwrap();
                earlier.disconnect().await.unwrap();
                let mut record = json!({ "projectId": "project-1", "title": "T", "cwd": "/", "modelId": "fixture-model", "nativeModelId": "fixture-model", "createdAt": "2026-12-01T10:00:00.000Z",
                    "origins": [], "answeredRequestIds": [], "settingsConfirmed": true, "museSessionId": earlier.shared.session_of("t") });
                for (field, mode) in [("runtimeMode", left), (PENDING_MODE, pending)] {
                    record.as_object_mut().unwrap().extend(mode.map(|mode| (field.to_string(), json!(mode))));
                }
                std::fs::write(dir.path().join(MUSE_THREADS_FILE), json!({ "t": record }).to_string()).unwrap();
                let adapter = MuseAdapter::new(MuseAdapterConfig::fake(dir.path().to_path_buf(), FAKE_MUSE.into()));
                for message in ["m-2", "m-3"] {
                    adapter.send_message(send("t", message, dir.path())).await.unwrap();
                    turn_over(dir.path(), &adapter).await;
                }
                let asks: &[&str] = if described["mode"] == "promptUnmatched" { &[] } else { &["promptUnmatched"] };
                assert_eq!(asked(dir.path()), [asks, &["turn"], asks, &["turn", "turn"]].concat(), "{left:?} {pending:?} {described}");
                let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join(MUSE_THREADS_FILE)).unwrap()).unwrap();
                assert_eq!((&saved["t"]["runtimeMode"], saved["t"].get(PENDING_MODE)), (&json!("approval-required"), None), "{left:?} {pending:?} {described}");
                let _ = adapter.disconnect().await;
            }
        }
    }

    /// A mode Muse says its session changed to as it is opened is newer than the one its answer describes, a session's first start
    /// included, whose thread has no record yet.
    #[tokio::test]
    async fn a_mode_changed_as_the_session_opens_is_not_the_described_one() {
        for method in ["session/start", "session/resume"] {
            let (dir, adapter) = fake(json!({}));
            if method == "session/resume" {
                adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
                turn_over(dir.path(), &adapter).await;
                adapter.disconnect().await.unwrap();
            }
            let session = adapter.shared.session_of("t").unwrap_or("new".into());
            let changed = json!({ "jsonrpc": "2.0", "method": "session/approvalModeChanged", "params": { "sessionId": session, "mode": "allowAll" } });
            let opened = json!({ "session": { "sessionId": session, "approvalMode": { "mode": "promptUnmatched" } }, "history": { "mode": "none" } });
            script(dir.path(), json!({ "answers": { method: format!(r#"{changed}{}{{ "jsonrpc": "2.0", "id": $id, "result": {opened} }}"#, '\n') } }));
            // The fake never started the session `new`, so it refuses the mode asked for.
            assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.err().as_deref(), (method == "session/start").then_some(MUSE_MODE_NOT_SET));
            let expected: &[&str] = if method == "session/start" { &["promptUnmatched"] } else { &["turn", "promptUnmatched", "turn"] };
            assert_eq!(asked(dir.path()), expected, "{method}");
            let _ = adapter.disconnect().await;
        }
    }

    /// A turn a new host finds running as it opens the session, by its stream or by Muse's own description, is left in whatever mode
    /// it has: none is set under it and nothing is sent to it, and the mode is asked for once it ends. One its stream said ended
    /// meanwhile, another session's and one left from the host before are not running.
    #[tokio::test]
    async fn no_mode_is_set_under_a_turn_a_new_host_finds_running() {
        for found in ["started", "turn", "status", "ended", "another's", "left"] {
            let (dir, adapter) = fake(json!({}));
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            // Its turn is left in `active_turns` (#2968).
            adapter.disconnect().await.unwrap();
            let session = adapter.shared.session_of("t").unwrap();
            let description = match found {
                "status" => json!({ "sessionId": session, "status": "running" }),
                "another's" => json!({ "sessionId": session }),
                _ => json!({ "sessionId": session, "status": "idle", "activeTurnId": "turn-2", "approvalMode": { "mode": "promptUnmatched" } }),
            };
            let resumed = format!(r#"{{ "jsonrpc": "2.0", "id": $id, "result": {} }}"#, json!({ "session": description, "history": { "mode": "none" } }));
            let ended = json!({ "jsonrpc": "2.0", "method": "turn/completed", "params": { "sessionId": session, "turnId": "turn-2", "terminal": "completed" } });
            let another = json!({ "jsonrpc": "2.0", "method": "turn/started", "params": { "sessionId": "another", "turnId": "turn-3" } });
            script(dir.path(), match found {
                "started" => json!({ "resumeTurnRace": "start" }),
                "ended" => json!({ "answers": { "session/resume": format!("{ended}\n{resumed}") } }),
                "another's" => json!({ "answers": { "session/resume": format!("{another}\n{resumed}") } }),
                "left" => json!({ "approvalMode": null }),
                _ => json!({ "answers": { "session/resume": resumed } }),
            });
            let running = matches!(found, "started" | "turn" | "status");
            for message in ["m-2", "m-3"].into_iter().take(if running { 2 } else { 1 }) {
                let sent = adapter.send_message(send("t", message, dir.path())).await;
                assert_eq!(sent.err().as_deref(), running.then_some(MUSE_TURN_MODE_UNKNOWN), "{found}");
            }
            if running {
                assert_eq!(asked(dir.path()), ["turn"], "{found}");
                act(dir.path(), &adapter, "t", json!({ "type": "line", "line": ended.to_string() })).await;
                adapter.thread_procs.lock().await["t"].call("session/list", json!({}), 10_000).await.unwrap();
                adapter.send_message(send("t", "m-4", dir.path())).await.unwrap();
            }
            assert_eq!(asked(dir.path())[1..][..1], [if found == "ended" { "turn" } else { "promptUnmatched" }], "{found}");
            let _ = adapter.disconnect().await;
        }
    }

    /// No setting is changed under a turn the host knows is running, as one it found when it opened the session, and the thread's record
    /// stays as it was. A turn left from the host before is not one, so it holds nothing back.
    #[tokio::test]
    async fn no_setting_is_changed_under_a_turn_the_host_knows_of() {
        for running in [true, false] {
            let (dir, adapter) = fake(json!({}));
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            adapter.disconnect().await.unwrap();
            assert!(adapter.shared.active_turns.lock().unwrap().contains_key("t"), "left there (#2968)");
            let session = adapter.shared.session_of("t").unwrap();
            let found = json!({ "session": { "sessionId": session, "activeTurnId": "turn-2" }, "history": { "mode": "none" } });
            let (method, result) = if running { ("session/resume", found) } else { ("session/setApprovalMode", json!({})) };
            script(dir.path(), json!({ "approvalMode": null, "answers": { method: format!(r#"{{ "jsonrpc": "2.0", "id": $id, "result": {result} }}"#) } }));
            assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), if running { MUSE_TURN_MODE_UNKNOWN } else { MUSE_MODE_NOT_SET });
            script(dir.path(), json!({}));
            let record = || serde_json::to_value(&adapter.shared.records.lock().unwrap()["t"]).unwrap();
            let (before, sets) = (record(), asked(dir.path()));
            let mode = || adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None);
            let model = || adapter.configure_thread("t".into(), Some("another-model".into()), None, None, None);
            if running {
                assert_eq!((mode().await.unwrap_err().as_str(), model().await.unwrap_err().as_str()), (MUSE_BUSY, MUSE_BUSY));
                assert_eq!((record(), asked(dir.path())), (before, sets.clone()));
                say(dir.path(), &adapter, "t", "turn/completed", json!({ "sessionId": session, "turnId": "turn-2", "terminal": "completed" })).await;
            }
            mode().await.unwrap();
            model().await.unwrap();
            assert_eq!(asked(dir.path())[sets.len()..], ["allowAll", "model"]);
            let _ = adapter.disconnect().await;
        }
    }

    /// No mode is set between a send's own and Muse's answer to its message, by a settings change or by another send, so its turn
    /// starts and is known of in the mode it carries. The change, or a second send that carries another mode, then finds that turn and
    /// stops.
    #[tokio::test]
    async fn no_other_mode_is_set_as_a_send_goes() {
        let full = |message: &str, dir: &Path| SendMessageRequest { runtime_mode: Some("full-access".into()), ..send("t", message, dir) };
        for other in ["change", "send"] {
            let (dir, adapter) = fake(json!({}));
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            turn_over(dir.path(), &adapter).await;
            script(dir.path(), json!({ "parkSetModel": "another-model" }));
            let going = adapter.send_message(SendMessageRequest { model_id: Some("another-model".into()), ..send("t", "m-2", dir.path()) });
            let during = async {
                assert_eq!(frames_soon(dir.path(), "session/setModel", 1).await.len(), 1);
                let released = async {
                    tokio::task::yield_now().await;
                    act(dir.path(), &adapter, "t", json!({ "type": "release-set-model" })).await;
                };
                if other == "change" {
                    assert_eq!(tokio::join!(adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None), released).0.unwrap_err(), MUSE_BUSY);
                } else {
                    let next = SendMessageRequest { model_id: Some("another-model".into()), ..full("m-3", dir.path()) };
                    assert_eq!(tokio::join!(adapter.send_message(next), released).0.unwrap_err(), MUSE_TURN_MODE_UNKNOWN);
                }
            };
            tokio::join!(going, during).0.unwrap();
            assert_eq!(asked(dir.path()), ["turn", "model", "turn"], "{other}");
            let _ = adapter.disconnect().await;
        }
    }

    /// What Muse asks while a send waits for its model is the user's to answer first, so no turn starts over its card. Nor does
    /// one start once Muse has said meanwhile that its mode changed, and the next send asks for the thread's again.
    #[tokio::test]
    async fn a_send_stops_for_what_muse_said_while_it_set_the_model() {
        for changed in [false, true] {
            let (dir, adapter) = fake(json!({}));
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            turn_over(dir.path(), &adapter).await;
            script(dir.path(), json!({ "parkSetModel": "another-model" }));
            let said = json!({ "jsonrpc": "2.0", "method": "session/approvalModeChanged", "params": { "sessionId": adapter.shared.session_of("t"), "mode": "allowAll" } });
            let saying = async {
                assert_eq!(frames_soon(dir.path(), "session/setModel", 1).await.len(), 1);
                act(dir.path(), &adapter, "t", if changed { json!({ "type": "line", "line": said.to_string() }) } else { json!({ "type": "permission", "text": "make deploy" }) }).await;
                act(dir.path(), &adapter, "t", json!({ "type": "release-set-model" })).await;
            };
            let on = |model: &str| SendMessageRequest { model_id: Some(model.into()), ..send("t", "m-2", dir.path()) };
            let (sent, ()) = tokio::join!(adapter.send_message(on("another-model")), saying);
            assert_eq!(sent.unwrap_err(), if changed { MUSE_MODE_NOT_SET } else { MUSE_REQUESTS_OPEN });
            if changed {
                adapter.send_message(on("another-model")).await.unwrap();
                assert_eq!(asked(dir.path()), ["turn", "model", "promptUnmatched", "turn"]);
            } else {
                // With its card up from the start, the model is left alone too.
                assert_eq!(adapter.send_message(on("fixture-model")).await.unwrap_err(), MUSE_REQUESTS_OPEN);
                assert_eq!(asked(dir.path()), ["turn", "model"]);
            }
            let _ = adapter.disconnect().await;
        }
    }

    /// Each of Sotto's modes is the mode Node asks Muse for, at a session's start and on a live one, and the fake, as real
    /// Muse is taken to, refuses one it does not have.
    #[tokio::test]
    async fn each_permission_mode_is_the_one_node_asks_for() {
        for (mode, asked) in [("approval-required", "promptUnmatched"), ("auto", "onRequest"), ("full-access", "allowAll")] {
            let (dir, adapter) = fake(json!({}));
            adapter.send_message(SendMessageRequest { runtime_mode: Some(mode.into()), ..send("t", "m-1", dir.path()) }).await.unwrap();
            assert_eq!(frames(dir.path(), "session/start")[0]["params"]["approvalMode"], asked);
            turn_over(dir.path(), &adapter).await;
            for other in ["full-access", "approval-required", mode] {
                adapter.configure_thread("t".into(), None, Some(other.into()), None, None).await.unwrap();
            }
            assert_eq!(adapter.shared.records.lock().unwrap()["t"].runtime_mode.as_deref(), Some(mode));
            let session = adapter.shared.records.lock().unwrap()["t"].muse_session_id.clone();
            let host = adapter.thread_procs.lock().await["t"].clone();
            assert!(host.call("session/setApprovalMode", json!({ "commandId": muse_command_id(), "sessionId": session, "mode": "allowEdits" }), 10_000).await.is_err());
            let _ = adapter.disconnect().await;
        }
    }

    /// A mode Muse does not take for the copy fails the send, and so does the next, rather than run the turn in whatever mode
    /// the copy has.
    #[tokio::test]
    async fn a_copy_that_does_not_take_the_threads_mode_runs_no_turn() {
        let (dir, adapter, _events, before) = left_by_an_earlier_run(true).await;
        script(dir.path(), json!({}));
        let sent = |message: &str| SendMessageRequest { runtime_mode: Some("full-access".into()), ..send("t", message, dir.path()) };
        adapter.send_message(sent("m-2")).await.unwrap();
        let host = adapter.thread_procs.lock().await["t"].clone();
        move_to_copy(host, None, MoveGate::begin(&adapter.shared, "t", &before), 10_000).await;
        script(dir.path(), json!({ "ceiling": true, "approvalMode": null }));
        for message in ["m-3", "m-4"] {
            assert_eq!(adapter.send_message(sent(message)).await.unwrap_err(), MUSE_MODE_NOT_SET);
        }
        assert_eq!(frames(dir.path(), "turn/start").len(), 2, "both before the move");
        // One whose next host is told it has the mode is not asked to take it.
        script(dir.path(), json!({}));
        adapter.disconnect().await.unwrap();
        let asks = frames(dir.path(), "session/setApprovalMode").len();
        adapter.send_message(sent("m-5")).await.unwrap();
        assert_eq!((frames(dir.path(), "turn/start").len(), frames(dir.path(), "session/setApprovalMode").len()), (3, asks));
        let _ = adapter.disconnect().await;
    }

    /// A mode or a model the session took after Muse was asked for the fork is not the copy's, so the thread's record goes back to
    /// the ones it had then. The change is made over again on the copy, and the next send asks for both.
    #[tokio::test]
    async fn what_a_session_took_once_it_was_forked_is_not_the_copys() {
        let (dir, adapter, _events, before) = left_by_an_earlier_run(true).await;
        script(dir.path(), json!({ "holdFork": true }));
        adapter.send_message(SendMessageRequest { runtime_mode: Some("full-access".into()), ..send("t", "m-2", dir.path()) }).await.unwrap();
        let host = adapter.thread_procs.lock().await["t"].clone();
        let changed = async {
            assert_eq!(frames_soon(dir.path(), "session/fork", 1).await.len(), 1);
            adapter.set_mode(&host, "t", &before, "approval-required").await.unwrap();
            adapter.set_model(&host, "t", &before, "another-model").await.unwrap();
            act(dir.path(), &adapter, "t", json!({ "type": "release-fork" })).await;
        };
        tokio::join!(move_to_copy(Arc::clone(&host), None, MoveGate::begin(&adapter.shared, "t", &before), 10_000), changed);
        let record = adapter.shared.records.lock().unwrap()["t"].clone();
        assert_ne!(record.muse_session_id, before);
        assert_eq!((record.runtime_mode.as_deref(), record.model_id.as_deref()), (Some("full-access"), Some("fixture-model")));
        // One the old session is asked for now says nothing of the copy either.
        adapter.shared.took("t", &before, |record| record.runtime_mode = None);
        assert!(adapter.shared.records.lock().unwrap()["t"].runtime_mode.is_some());
        let asked_before = asked(dir.path()).len();
        adapter.send_message(SendMessageRequest { model_id: Some("another-model".into()), ..send("t", "m-3", dir.path()) }).await.unwrap();
        assert_eq!(asked(dir.path())[asked_before..], ["promptUnmatched", "model", "turn"]);
        let _ = adapter.disconnect().await;
    }

    /// A turn still running on the host a move stops ends with it, and says to send again.
    #[tokio::test]
    async fn a_turn_running_when_a_move_stops_its_host_ends() {
        let (dir, adapter, mut events, before) = left_by_an_earlier_run(true).await;
        script(dir.path(), json!({}));
        let running = adapter.send_message(send("t", "m-2", dir.path())).await.unwrap().turn_id;
        assert!(!events_until(&mut events, |event| matches!(event, ProviderEvent::TurnStarted { .. })).await.is_empty());
        let host = adapter.thread_procs.lock().await["t"].clone();
        move_to_copy(host, None, MoveGate::begin(&adapter.shared, "t", &before), 10_000).await;
        assert_ne!(adapter.shared.records.lock().unwrap()["t"].muse_session_id, before, "the thread is on the copy");
        assert!(adapter.shared.active_turns.lock().unwrap().is_empty());
        let seen: Vec<ProviderEvent> = std::iter::from_fn(|| events.try_recv().ok()).collect();
        assert!(seen.iter().any(|event| matches!(event, ProviderEvent::TurnCompleted { turn_id, status, .. } if *turn_id == running && status == "failed")), "{seen:?}");
        assert!(seen.iter().any(|event| matches!(event, ProviderEvent::ActivityUpserted { activity, .. } if activity["error"] == MUSE_COPYING_CONVERSATION)), "{seen:?}");
        let _ = adapter.disconnect().await;
    }

    /// Disconnecting, or forgetting the thread, while its history is being read ends the move and says nothing. Until then
    /// the session is marked, so another failure of it starts no second read.
    #[tokio::test]
    async fn a_disconnect_or_a_forgotten_thread_ends_the_read_quietly() {
        for forget in [false, true] {
            let (dir, adapter, mut events, before) = left_by_an_earlier_run(true).await;
            std::fs::write(dir.path().join("script.json"), json!({ "compactedToolsBug": true, "holdRead": true }).to_string()).unwrap();
            adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
            assert_eq!(failed_turn(&mut events).await, Some(json!(MUSE_TURN_FAILED)));
            assert_eq!(frames_soon(dir.path(), "session/read", 1).await.len(), 1);
            let host = adapter.thread_procs.lock().await["t"].clone();
            let again = json!({ "sessionId": before, "terminal": "failed", "error": { "kind": "configError", "message": AUDIT_FAILED } });
            assert!(adapter.shared.tools_audit_failed(&again, &host.tools).is_none(), "one read at a time");
            let mut moving = adapter.shared.moves.lock().unwrap()["t"].clone();
            if forget {
                adapter.forget_thread("t");
            } else {
                adapter.disconnect().await.unwrap();
            }
            let _ = moving.wait_for(|moved| *moved).await;
            assert!(said_since(&mut events).is_empty(), "forget: {forget}");
            assert!(adapter.shared.copied.lock().unwrap().is_empty() && adapter.shared.moves.lock().unwrap().is_empty());
            assert!(frames(dir.path(), "session/fork").is_empty());
            let _ = adapter.disconnect().await;
        }
    }

    /// Only a failure a copy could clear reads the history: a thread whose sends go through never does, compacted or not,
    /// on the host that started its session or on one that resumed it.
    #[tokio::test]
    async fn ordinary_sends_read_no_history() {
        let (dir, adapter, mut events, _) = left_by_an_earlier_run(true).await;
        std::fs::write(dir.path().join("script.json"), "{}").unwrap();
        for message in ["m-2", "m-3"] {
            adapter.send_message(send("t", message, dir.path())).await.unwrap();
            act(dir.path(), &adapter, "t", json!({ "type": "complete", "text": "Reply" })).await;
            let seen = events_until(&mut events, |event| matches!(event, ProviderEvent::TurnCompleted { .. })).await;
            assert!(matches!(seen.last(), Some(ProviderEvent::TurnCompleted { status, .. }) if status == "completed"), "{seen:?}");
        }
        assert_eq!(frames(dir.path(), "turn/start").len(), 3);
        assert!(frames(dir.path(), "session/read").is_empty());
        assert!(frames(dir.path(), "session/resume").iter().all(|resume| resume["params"]["excludeItems"] == json!(true)));
        let _ = adapter.disconnect().await;
    }

    /// A turn Muse failed says so in Node's words, never Muse's own, and one it failed for want of a sign-in says how to.
    #[tokio::test]
    async fn a_failed_turn_says_what_node_says() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let mut turn = adapter.send_message(send("t", "m-1", dir.path())).await.unwrap().turn_id;
        let session = adapter.shared.records.lock().unwrap()["t"].muse_session_id.clone();
        for (terminal, kind, said) in [("failed", "configError", MUSE_TURN_FAILED), ("abandoned", "", MUSE_TURN_FAILED), ("failed", "authRequired", MUSE_NOT_SIGNED_IN)] {
            let ended = json!({ "sessionId": session, "turnId": turn, "terminal": terminal, "error": { "kind": kind, "message": "invalid run configuration" } });
            adapter.shared.handle_notification("t".into(), "turn/completed", ended);
            assert_eq!(failed_turn(&mut events).await, Some(json!(said)));
            turn = format!("after-{turn}");
            adapter.shared.handle_notification("t".into(), "turn/started", json!({ "sessionId": session, "turnId": turn }));
        }
        let ended = json!({ "sessionId": session, "turnId": turn, "terminal": "completed" });
        adapter.shared.handle_notification("t".into(), "turn/completed", ended);
        assert!(said_since(&mut events).is_empty(), "and one that ended well says nothing");
        let _ = adapter.disconnect().await;
    }

    /// Every command goes to Muse under a UUIDv7 of its own, as Node's `museCommandId` makes it: Muse 1.4.25 refuses any
    /// other, the coordinator's own ID for a send included.
    #[tokio::test]
    async fn every_command_carries_an_id_muse_takes() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        for action in [json!({ "type": "permission", "text": "rm -rf build" }), json!({ "type": "question", "text": "Which one?" })] {
            act(dir.path(), &adapter, "t", action).await;
            let card = next_card(&mut events).await.unwrap();
            adapter.answer_request(deny(&card)).await.unwrap();
        }
        adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
        adapter.interrupt("t".into()).await.unwrap();
        assert!(!events_until(&mut events, |event| matches!(event, ProviderEvent::TurnCompleted { .. })).await.is_empty());
        adapter.compact("t".into()).await.unwrap();
        adapter.configure_thread("t".into(), Some("another-model".into()), Some("auto".into()), None, None).await.unwrap();
        adapter.disconnect().await.unwrap();
        // This one's send puts the mode and the model back.
        adapter.send_message(send("t", "m-3", dir.path())).await.unwrap();
        let mut seen = HashSet::new();
        for (method, count) in [
            ("session/start", 1),
            ("session/resume", 1),
            ("turn/start", 2),
            ("turn/steer", 1),
            ("turn/interrupt", 1),
            ("session/compact", 1),
            ("session/setModel", 2),
            ("session/setApprovalMode", 2),
            ("approval/decide", 1),
            ("userInput/answer", 1),
        ] {
            let sent = frames(dir.path(), method);
            assert_eq!(sent.len(), count, "{method}");
            for frame in sent {
                let id = frame["params"]["commandId"].as_str().unwrap_or_default().to_string();
                assert!(is_muse_command_id(&id), "{method}: {id:?}");
                assert!(seen.insert(id), "{method} has an ID of its own");
            }
        }
        let _ = adapter.disconnect().await;
    }

    /// A steer Node sent and had not settled is marked as inherited by the copy, whose history can say nothing of it, and one
    /// that was settled, or was never a steer, is left as it was.
    #[tokio::test]
    async fn a_move_marks_unsettled_steers_inherited() {
        let (dir, adapter, mut events, before) = left_by_an_earlier_run(true).await;
        let origins = json!([
            { "messageId": "sent" },
            { "messageId": "unsettled", "steerTurnId": "turn-1" },
            { "messageId": "taken", "steerTurnId": "turn-1", "confirmed": true },
            { "messageId": "refused", "steerTurnId": "turn-1", "notTaken": true },
        ]);
        adapter.shared.records.lock().unwrap().get_mut("t").unwrap().extra.insert("origins".into(), origins.clone());
        adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
        assert!(failed_turn(&mut events).await.is_some());
        move_ended(&adapter).await;
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join(MUSE_THREADS_FILE)).unwrap()).unwrap();
        assert_ne!(saved["t"]["museSessionId"], json!(before), "the thread is on the copy");
        let mut expected = origins;
        expected[1]["inherited"] = json!(true);
        assert_eq!(saved["t"]["origins"], expected);
        let _ = adapter.disconnect().await;
    }

    /// A fork's command saved by an earlier run is asked for again under its ID, so Muse can answer with the copy it
    /// already made, unless Muse would refuse the ID every time.
    #[tokio::test]
    async fn a_saved_fork_command_is_kept_only_if_muse_would_take_it() {
        for (saved, kept) in [(muse_command_id(), true), (Uuid::new_v4().to_string(), false)] {
            let (dir, adapter, mut events, before) = left_by_an_earlier_run(true).await;
            adapter.shared.records.lock().unwrap().get_mut("t").unwrap().extra.insert("forkCommandId".into(), json!(saved));
            adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
            assert_eq!(failed_turn(&mut events).await, Some(json!(MUSE_TURN_FAILED)));
            move_ended(&adapter).await;
            let forks = frames(dir.path(), "session/fork");
            assert_eq!(forks.len(), 1);
            let sent = forks[0]["params"]["commandId"].as_str().unwrap();
            assert!(is_muse_command_id(sent));
            assert_eq!(sent == saved, kept, "{saved}");
            assert_ne!(adapter.shared.records.lock().unwrap()["t"].muse_session_id, before, "the thread is on the copy");
            let _ = adapter.disconnect().await;
        }
    }

    /// A host that exits ends its thread's running turn as failed and takes its cards with it, as Node's `processLost`
    /// does, and the thread's next send starts a new host, which gives the session its servers again.
    #[tokio::test]
    async fn a_host_that_exits_is_replaced_on_the_next_send() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.use_thread_tools(one_thread("t"));
        let running = adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
        let card = next_card(&mut events).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "exit" })).await;
        let seen = events_until(&mut events, |event| matches!(event, ProviderEvent::TurnCompleted { .. })).await;
        assert!(seen.iter().any(|event| matches!(event, ProviderEvent::RequestCleared { request_id, .. } if request_id == card["id"].as_str().unwrap())), "its card went with it: {seen:?}");
        assert!(
            seen.iter().any(|event| matches!(event, ProviderEvent::ActivityUpserted { activity, .. } if activity["status"] == "failed" && activity["error"] == THREAD_PROCESS_LOST)),
            "its turn says what happened: {seen:?}"
        );
        match seen.last() {
            Some(ProviderEvent::TurnCompleted { turn_id, status, .. }) => assert_eq!((turn_id.as_str(), status.as_str()), (running.turn_id.as_str(), "failed")),
            other => panic!("the running turn ended: {other:?}"),
        }
        assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN, "Muse still asks");
        adapter.answer_request(deny(&card)).await.unwrap();
        adapter.send_message(send("t", "m-3", dir.path())).await.unwrap();
        assert_eq!(frames(dir.path(), "initialize").len(), 2, "a new host");
        let resumes = frames(dir.path(), "session/resume");
        assert_eq!(resumes.len(), 1);
        assert!(servers(&resumes[0]).is_some(), "the new host gives the session its servers again");
        assert_eq!(frames(dir.path(), "turn/start").len(), 2);
        let _ = adapter.disconnect().await;
    }

    /// `connect` probes which permission modes Muse accepts on a memory-only host, matching Node's
    /// `probeModes`, so a host started under an approval-mode ceiling never advertises modes it refuses.
    #[tokio::test]
    async fn connect_probes_offered_modes_against_host_ceiling() {
        let (open_dir, open_adapter) = fake(json!({}));
        let (tx, _rx) = mpsc::unbounded_channel();
        open_adapter.connect(tx).await.unwrap();
        let open_models = open_adapter.models();
        assert!(!open_models.is_empty());
        assert_eq!(
            open_models[0].runtime_modes.as_deref(),
            Some(&[
                "approval-required".to_string(),
                "auto".to_string(),
                "full-access".to_string(),
            ][..]),
        );
        let _ = open_adapter.disconnect().await;
        drop(open_dir);

        let (capped_dir, capped_adapter) = fake(json!({ "ceiling": true }));
        let (tx, _rx) = mpsc::unbounded_channel();
        capped_adapter.connect(tx).await.unwrap();
        let capped_models = capped_adapter.models();
        assert!(!capped_models.is_empty());
        assert_eq!(
            capped_models[0].runtime_modes.as_deref(),
            Some(&["approval-required".to_string()][..]),
        );
        let _ = capped_adapter.disconnect().await;
        drop(capped_dir);
    }

}
