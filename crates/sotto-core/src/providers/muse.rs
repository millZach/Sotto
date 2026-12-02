use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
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
/// What a turn Muse 1.4.12 failed for a compacted session's servers says while the thread moves onto a copy, and what it
/// says when the copy could not be made, as Node's `MUSE_COPYING_CONVERSATION` and `MUSE_COPY_FAILED`.
const MUSE_COPYING_CONVERSATION: &str = "Muse could not give this thread its tools after its conversation was compacted, so Sotto is moving the thread onto a copy of the conversation. Nothing was lost. Send your message again.";
const MUSE_COPY_FAILED: &str = "Muse could not give this thread its tools after its conversation was compacted, and Sotto could not copy the conversation. Nothing was lost. Start a new thread to carry on.";
/// What a turn's record says when Muse failed it, in Node's words. Muse's own error is not written for the user to read.
const MUSE_TURN_FAILED: &str = "Muse could not finish this turn. Nothing else was lost. Send a message to carry on.";
const MUSE_NOT_SIGNED_IN: &str = "Muse is not signed in on this machine. Run muse login, then send again.";
/// What a send, or a press on a card whose last answer may have reached Muse, says when Muse's open requests cannot be read.
const MUSE_REQUESTS_UNREAD: &str = "Sotto could not read what Muse is still asking. Nothing was sent. Try again.";
/// What a send says while the thread has a request up, in Node's words.
const MUSE_REQUESTS_OPEN: &str = "Answer the pending Muse request before sending another prompt.";
/// What an answer to a request says when the request has moved on, as Node's words are.
const MUSE_REQUEST_CHANGED: &str = "This request changed. Review it and answer again.";
const MUSE_REQUEST_OVER: &str = "That Muse request is no longer pending.";
/// What an answer says when its mark could not be saved, so it was not sent (Node's `answer` persists before it sends).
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
}

/// The record's field for a permission mode the thread wants and Muse has not confirmed, as Node's record has it
/// (`MuseThreadRecord::want_mode`). Node holds its sends on it after a rollback too.
const PENDING_MODE: &str = "pendingRuntimeMode";
/// How many marks a thread's record keeps beyond those of the approvals Muse still holds, as Node's Cursor and Hermes
/// adapters keep (`ANSWERED_KEPT`).
const ANSWERED_KEPT: usize = 128;

impl MuseThreadRecord {
    /// The permission mode the thread is to have: one Muse has not confirmed, or the one it runs in.
    fn wanted_mode(&self) -> Option<&str> {
        self.extra.get(PENDING_MODE).and_then(Value::as_str).or(self.runtime_mode.as_deref())
    }

    /// Records a mode no host has been told of, so the next open puts the session in it before any turn. In both fields,
    /// since Node takes choosing the mode that is only pending for no change, and would never ask Muse for it.
    fn want_mode(&mut self, mode: &str) {
        self.runtime_mode = Some(mode.to_string());
        self.extra.insert(PENDING_MODE.into(), json!(mode));
        self.extra.insert("settingsConfirmed".into(), json!(false));
    }

    /// Node's `answeredRequestIds`: an ID for each whole approval that is the user's (`muse_id`), which Node keeps and
    /// matches to nothing, and a card's ID for each stage Muse may have an answer to, the user's or Sotto's.
    fn marks(&self) -> Vec<String> {
        self.extra.get("answeredRequestIds").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
    }
}

/// The thread's permission mode as Node's `muse-threads.json` records it (ADR-0214). Node's store has three; any other
/// runs as `promptUnmatched` (`muse_approval_mode`), which is approval-required, and is recorded as that.
fn muse_node_runtime_mode(runtime_mode: Option<&str>) -> Option<String> {
    runtime_mode.map(|mode| match mode {
        "auto" | "full-access" => mode.to_string(),
        _ => "approval-required".to_string(),
    })
}

/// Muse's own mode for each of Sotto's, as Node's `MSP_MODE` has them (ADR-0079).
fn muse_approval_mode(runtime_mode: Option<&str>) -> &'static str {
    match runtime_mode.unwrap_or("approval-required") {
        "full-access" => "allowAll",
        "auto" => "onRequest",
        _ => "promptUnmatched",
    }
}

#[derive(Debug, Clone)]
enum PendingMuseRequest {
    /// One stage of an approval, with the approval as Muse last told it. It stays from its card going up until Muse says it
    /// ended, a later stage takes its place or its host goes, an answer on its way included, so the approval is never
    /// without it while it could be taken for one Sotto may answer.
    Approval {
        sotto_thread_id: String,
        approval: Value,
        answer: ApprovalAnswer,
    },
    UserInput {
        sotto_thread_id: String,
        native_session_id: String,
        user_input_id: String,
        questions: Vec<Value>,
    },
}

/// Where the user's answer to one stage of an approval stands (Node's `answering` and `delivery`).
#[derive(Debug, Clone, Copy, PartialEq)]
enum ApprovalAnswer {
    /// None was given, or Muse refused it, so the card is the user's to answer.
    Open,
    /// It is on its way, or Muse took it and has a further stage to ask about.
    Sent,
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
    /// When each thread's approvals last changed, by `revision`.
    changes: HashMap<String, HashMap<String, u64>>,
    revision: u64,
}

impl MuseRequests {
    fn note(&mut self, thread_id: &str, approval_id: &str) {
        if self.reads.contains_key(thread_id) {
            self.revision += 1;
            self.changes.entry(thread_id.to_string()).or_default().insert(approval_id.to_string(), self.revision);
        }
    }

    fn unchanged(&self, thread_id: &str, approval_id: &str, since: u64) -> bool {
        self.changes.get(thread_id).and_then(|changes| changes.get(approval_id)).is_none_or(|revision| *revision <= since)
    }

    /// The card up for an approval, which has at most one: each stage's takes the place of the one before.
    fn card_of(&self, thread_id: &str, approval_id: &str) -> Option<(&String, &Value)> {
        self.cards.iter().find_map(|(card_id, request)| match request {
            PendingMuseRequest::Approval { sotto_thread_id, approval, .. } if sotto_thread_id == thread_id && approval["approvalId"] == approval_id => Some((card_id, approval)),
            _ => None,
        })
    }
}

/// A read of Muse's list of a thread's open requests, and where `changes` stood when it began.
struct ApprovalRead {
    shared: Arc<MuseSharedState>,
    thread_id: String,
    since: u64,
}

impl ApprovalRead {
    fn begin(shared: &Arc<MuseSharedState>, thread_id: &str) -> Self {
        let mut requests = shared.requests.lock().unwrap();
        *requests.reads.entry(thread_id.to_string()).or_default() += 1;
        Self { shared: Arc::clone(shared), thread_id: thread_id.to_string(), since: requests.revision }
    }
}

impl Drop for ApprovalRead {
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
}

type PendingMspMap = Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value, MspRejection>>>>>;

/// How requests reach one host, shared by its process and its frame reader, so the reader can answer Muse's prompt for
/// one of Sotto's own tools without waiting on itself.
#[derive(Clone)]
struct MspWriter {
    stdin_tx: mpsc::UnboundedSender<String>,
    pending: PendingMspMap,
    next_id: Arc<AtomicI64>,
}

/// A request that is queued for a host, whose reply is still to come.
struct MspSent {
    id: i64,
    method: String,
    replied: oneshot::Receiver<Result<Value, MspRejection>>,
}

impl MspWriter {
    /// Queues a request, behind everything queued before it, without waiting for anything.
    fn start(&self, method: &str, params: Value) -> Result<MspSent, MspRejection> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, replied) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let encoded = serde_json::to_string(&payload).map_err(|e| MspRejection::plain(e.to_string()))?;
        if self.stdin_tx.send(encoded).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(MspRejection::plain("Muse process is not running."));
        }
        Ok(MspSent { id, method: method.to_string(), replied })
    }

    async fn reply(&self, sent: MspSent, timeout_ms: u64) -> Result<Value, MspRejection> {
        match tokio::time::timeout(Duration::from_millis(timeout_ms), sent.replied).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(MspRejection::plain("Muse closed before answering.")),
            Err(_) => {
                self.pending.lock().unwrap().remove(&sent.id);
                Err(MspRejection::plain(format!("timeout:{}", sent.method)))
            }
        }
    }

    async fn request(&self, method: &str, params: Value, timeout_ms: u64) -> Result<Value, MspRejection> {
        let sent = self.start(method, params)?;
        self.reply(sent, timeout_ms).await
    }
}

/// Sotto's own tools in one host's session, shared with its frame reader (Node's `entry.tools` and `entry.admitted`).
#[derive(Default)]
struct MspSessionTools {
    /// Set once this host has built the thread's session runtime, by a start or the first resume that went through, with
    /// the names Muse gives Sotto's tools in it: empty when it was built with none. A host gives its servers only once.
    built: Mutex<Option<HashSet<String>>>,
    /// Held for the whole of whatever this host does with an approval (`MuseHost::present_under`), so no two of them ever
    /// act on half of what the other did.
    admissions: Mutex<MuseAdmissions>,
    /// This host resumed the session with Sotto's servers rather than starting it (Node's `resumedWithTools`).
    resumed_with_tools: AtomicBool,
    /// Whether the session's history is known to hold no compaction, so a failure one would explain reads it only once.
    uncompacted: Mutex<Uncompacted>,
}

/// What one host has answered for the user with Muse's one-time allow.
#[derive(Debug, Default)]
struct MuseAdmissions {
    /// The approvals it answered so and has not seen resolved, each as it was last admitted, so a later stage can be
    /// admitted by what it then names (Node's `entry.admitted`).
    admitted: HashMap<String, Value>,
    /// The stages whose allow is on its way, by card ID, so Muse asking for one again meanwhile gets no second answer
    /// (Node's `entry.admitting`).
    admitting: HashSet<String>,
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

/// A host as its frame reader and what it starts need it, which keeps no host from being dropped and killed.
#[derive(Clone)]
struct MuseHost {
    shared: Arc<MuseSharedState>,
    writer: MspWriter,
    tools: Arc<MspSessionTools>,
    /// Set once this host is stopped or has exited, so it is no longer its thread's. A thread's next host is only ever
    /// started after its last one has gone, so a host that has not gone is still its thread's.
    gone: Arc<AtomicBool>,
    /// Set once this host exited by itself, before its thread's cards go, which is before it is marked `gone`.
    lost: Arc<AtomicBool>,
    timeout_ms: u64,
}

struct MspProcess {
    host: MuseHost,
    child: Mutex<Option<Child>>,
    /// Whether this host granted `sessionMcp` at `initialize`, so its sessions may be given Sotto's tool servers.
    session_mcp: AtomicBool,
    /// Held while a send opens the thread's session here, as Node opens it once for all that wait, so two first sends never
    /// start two sessions and the later record never replaces the earlier one's marks.
    opening: tokio::sync::Mutex<()>,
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

        let writer = MspWriter {
            stdin_tx,
            pending: Arc::new(Mutex::new(HashMap::new())),
            next_id: Arc::new(AtomicI64::new(1)),
        };
        let reader_pending = Arc::clone(&writer.pending);
        let timeout_ms = config.request_timeout_ms;
        let host = MuseHost { shared, writer, tools: Arc::default(), gone: Arc::default(), lost: Arc::default(), timeout_ms };
        let reader = host.clone();
        let proc = Arc::new(Self { host, child: Mutex::new(Some(child)), session_mcp: AtomicBool::new(false), opening: tokio::sync::Mutex::default() });
        // Weak, so the reader never keeps its host from being dropped and killed.
        let reader_host = Arc::downgrade(&proc);

        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                let has_method = val.get("method").and_then(Value::as_str).is_some();
                let has_id = val.get("id").is_some();

                if !has_method && has_id {
                    if let Some(id_num) = val.get("id").and_then(Value::as_i64) {
                        if let Some(tx) = reader_pending.lock().unwrap().remove(&id_num) {
                            if let Some(err) = val.get("error") {
                                let message = err
                                    .get("message")
                                    .and_then(Value::as_str)
                                    .unwrap_or("Muse rejected the request.")
                                    .to_string();
                                let missing = err.get("code").and_then(Value::as_i64) == Some(-32601);
                                let kind = err.get("data").and_then(|data| data.get("kind")).and_then(Value::as_str).or_else(|| missing.then_some(METHOD_NOT_FOUND)).map(str::to_string);
                                let _ = tx.send(Err(MspRejection { message, refused: true, kind }));
                            } else {
                                let _ = tx.send(Ok(val.get("result").cloned().unwrap_or(Value::Null)));
                            }
                        }
                    }
                } else if has_method {
                    let method = val["method"].as_str().unwrap_or("");
                    let params = val.get("params").cloned().unwrap_or(Value::Null);
                    if method == "approval/requested" {
                        reader.present(&params, None);
                        continue;
                    } else if method == "approval/updated" {
                        reader.update(&params);
                        continue;
                    } else if method == "approval/resolved" {
                        reader.resolve(params);
                        continue;
                    } else if method == "turn/completed" {
                        if let (Some((thread_id, from)), Some(host)) = (reader.shared.tools_audit_failed(&params, &reader.tools), reader_host.upgrade()) {
                            // The gate closes before the turn shows failed, so a send that follows waits for the outcome. The
                            // turn says what any failed one says until its history shows a copy will help. This reader
                            // delivers the answers the move waits for, so the move runs on its own.
                            let gate = MoveGate::begin(&reader.shared, &thread_id, &from);
                            let failed = reader.shared.complete_turn(thread_id, &params, muse_turn_said(&params));
                            tokio::spawn(move_to_copy(host, failed, gate, timeout_ms));
                            continue;
                        }
                    } else if method == "item/completed" && is_compaction(&params["item"]) {
                        *reader.tools.uncompacted.lock().unwrap() = Uncompacted::Unknown;
                    }
                    reader.shared.handle_notification(method, params);
                }
            }
            // A host that exited by itself, rather than one Sotto stopped, takes its thread's turn and cards with it. That
            // happens before it is marked gone, so a send that finds it gone and starts the next host finds them cleared.
            if !reader.gone.load(Ordering::SeqCst) {
                if let Some(thread_id) = &owner {
                    reader.lost.store(true, Ordering::SeqCst);
                    reader.shared.host_lost(thread_id);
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

    async fn call(&self, method: &str, params: Value, timeout_ms: u64) -> Result<Value, String> {
        self.writer.request(method, params, timeout_ms).await.map_err(|rejection| rejection.message)
    }

    fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let payload = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let encoded = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        self.writer
            .stdin_tx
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

/// What the adapter's threads share with every host's frame reader. Where locks nest, they are taken in this order and
/// never the other way: a host's `admissions` (`MspSessionTools`), then one of its `built`, `native_to_sotto` (through
/// `resolve_sotto`), `records` (through `marks` too) or `requests`, never two of those four at once. A host's `pending` requests (`MspWriter`)
/// are taken only to add or take out one, under `records` too, and `events_tx` only to send an event, under any of them.
/// Every other lock here is held alone.
struct MuseSharedState {
    data_directory: PathBuf,
    events_tx: Mutex<Option<mpsc::UnboundedSender<ProviderEvent>>>,
    status: Mutex<AgentProviderStatus>,
    models: Mutex<Vec<AgentModel>>,
    client_update: Mutex<Option<ClientUpdateRow>>,
    records: Mutex<HashMap<String, MuseThreadRecord>>,
    native_to_sotto: Mutex<HashMap<String, String>>,
    active_turns: Mutex<HashMap<String, String>>,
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
        let mut native_to_sotto = HashMap::new();
        for (sotto_id, rec) in &records {
            native_to_sotto.insert(rec.muse_session_id.clone(), sotto_id.clone());
        }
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
            native_to_sotto: Mutex::new(native_to_sotto),
            active_turns: Mutex::new(HashMap::new()),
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

    fn resolve_sotto(&self, native_sid: &str) -> Option<String> {
        self.native_to_sotto.lock().unwrap().get(native_sid).cloned()
    }

    fn marks(&self, thread_id: &str) -> Vec<String> {
        self.records.lock().unwrap().get(thread_id).map(MuseThreadRecord::marks).unwrap_or_default()
    }

    /// Marks an approval as the user's, so Sotto never sends its own allow for it again (`MuseHost::allow`), and the card of
    /// its stage when Muse may have an answer to that. No mark is ever taken back, and the marks are saved with the thread, so
    /// this holds after a refusal, a lost answer, a host that went and a restart. Node takes a refused answer's mark back and
    /// looks only at the stage asked about; this is stricter on purpose. One that could not be written still stands for
    /// this run, and the next write has it.
    fn mark_users(&self, thread_id: &str, approval_id: &str, stage: Option<&str>) -> std::io::Result<()> {
        let mut records = self.records.lock().unwrap();
        let record = records.get_mut(thread_id).ok_or(std::io::ErrorKind::NotFound)?;
        let mut marks = record.marks();
        let made: Vec<String> = [Some(muse_id("approval", approval_id)), stage.map(str::to_string)].into_iter().flatten().filter(|mark| !marks.contains(mark)).collect();
        // A stage is saved every time, since an earlier write of its mark can have failed.
        if made.is_empty() && stage.is_none() {
            return Ok(());
        }
        marks.extend(made);
        record.extra.insert("answeredRequestIds".into(), json!(marks));
        self.write_records(&records)
    }

    /// Lets go of a thread's oldest marks past `ANSWERED_KEPT`, but of none for an approval Muse `held` when it was just read
    /// or whose card is up.
    fn prune_marks(&self, thread_id: &str, held: &[Value]) {
        let asked: Vec<Value> = {
            let requests = self.requests.lock().unwrap();
            let up = requests.cards.values().filter_map(|request| match request {
                PendingMuseRequest::Approval { sotto_thread_id, approval, .. } if sotto_thread_id == thread_id => Some(approval),
                _ => None,
            });
            up.chain(held).cloned().collect()
        };
        let mut records = self.records.lock().unwrap();
        let Some(record) = records.get_mut(thread_id) else {
            return;
        };
        let mut marks = record.marks();
        let old = marks.len().saturating_sub(ANSWERED_KEPT);
        if old == 0 {
            return;
        }
        let kept: HashSet<String> = asked.iter().flat_map(approval_marks).collect();
        let newest = marks.split_off(old);
        marks.retain(|mark| kept.contains(mark));
        marks.extend(newest);
        record.extra.insert("answeredRequestIds".into(), json!(marks));
        let _ = self.write_records(&records);
    }

    /// Takes a card for the answer the user gave it, and answers the approval and where its last answer stood. One whose
    /// last answer may have reached Muse is taken only once that was `checked`.
    fn begin_answer(&self, card_id: &str, checked: bool) -> Result<(Value, ApprovalAnswer), String> {
        match self.requests.lock().unwrap().cards.get_mut(card_id) {
            Some(PendingMuseRequest::Approval { approval, answer, .. }) if *answer == ApprovalAnswer::Open || (checked && *answer == ApprovalAnswer::Unknown) => {
                Ok((approval.clone(), std::mem::replace(answer, ApprovalAnswer::Sent)))
            }
            Some(_) => Err(MUSE_ANSWER_ON_ITS_WAY.into()),
            None => Err(MUSE_REQUEST_OVER.into()),
        }
    }

    /// Says where a card's answer now stands, if the card is still up: a later stage, Muse's own end of the approval and a
    /// host that went each took it away for good.
    fn set_answer(&self, card_id: &str, stands: ApprovalAnswer) -> bool {
        match self.requests.lock().unwrap().cards.get_mut(card_id) {
            Some(PendingMuseRequest::Approval { answer, .. }) => {
                *answer = stands;
                true
            }
            _ => false,
        }
    }

    /// Takes down the cards of a thread's approvals that `over` names.
    fn end_approvals(&self, thread_id: &str, over: impl Fn(&MuseRequests, &str) -> bool) {
        let mut requests = self.requests.lock().unwrap();
        let ended: Vec<(String, String)> = requests
            .cards
            .iter()
            .filter_map(|(card_id, request)| match request {
                PendingMuseRequest::Approval { sotto_thread_id, approval, .. } if sotto_thread_id == thread_id => Some((card_id.clone(), approval["approvalId"].as_str()?.to_string())),
                _ => None,
            })
            .filter(|(_, approval_id)| over(&requests, approval_id))
            .collect();
        for (card_id, approval_id) in ended {
            requests.cards.remove(&card_id);
            requests.note(thread_id, &approval_id);
            self.emit(ProviderEvent::RequestCleared { thread_id: thread_id.to_string(), request_id: card_id });
        }
    }

    /// An `approval/updated` for an approval Sotto did not admit: what it says of the card that is up, if one is.
    fn update_approval(&self, update: &Value, host: Option<&MuseHost>) {
        let Some(thread_id) = update.get("sessionId").and_then(Value::as_str).and_then(|session_id| self.resolve_sotto(session_id)) else {
            return;
        };
        let approval_id = update.get("approvalId").and_then(Value::as_str).unwrap_or("");
        let up = self.requests.lock().unwrap().card_of(&thread_id, approval_id).map(|(_, approval)| refreshed_approval(approval, update));
        if let Some(refreshed) = up {
            self.show_approval(&refreshed, host, None);
        }
    }

    /// Node's `showRequest`: shows an approval's current stage as the user's card. Each stage is its own card (Node's
    /// `museApprovalPending`), so an answer meant for one never lands on another: a later stage's takes the place of an
    /// earlier one's, and an earlier one's never that of a later. One Muse asks for again while it is up is told afresh,
    /// and stays as answered as it was. Nothing is shown for a `host` that is over, or from a read of Muse's list when its
    /// stream has said something of the approval since the read began. The only place a card goes up, and the approval is
    /// marked as the user's before it does.
    fn show_approval(&self, approval: &Value, host: Option<&MuseHost>, since: Option<u64>) {
        let Some(thread_id) = approval.get("sessionId").and_then(Value::as_str).and_then(|session_id| self.resolve_sotto(session_id)) else {
            return;
        };
        let Some(approval_id) = approval.get("approvalId").and_then(Value::as_str).filter(|id| !id.is_empty()) else {
            return;
        };
        // Looked at again below, with the cards held. One that is not shown is not marked.
        if host.is_some_and(MuseHost::over) {
            return;
        }
        let _ = self.mark_users(&thread_id, approval_id, None);
        let card_id = muse_approval_card_id(approval_id, &approval_requirement(approval));
        // One that was answered is asked about again only once Muse is read, since it may have taken that answer.
        let answer = if self.marks(&thread_id).contains(&card_id) { ApprovalAnswer::Unknown } else { ApprovalAnswer::Open };
        let mut requests = self.requests.lock().unwrap();
        if host.is_some_and(MuseHost::over) || since.is_some_and(|since| !requests.unchanged(&thread_id, approval_id, since)) {
            return;
        }
        let up = requests.card_of(&thread_id, approval_id).map(|(id, up)| (id.clone(), requirement_stage(&approval_requirement(up))));
        if let Some((up, stage)) = up {
            if stage > requirement_stage(&approval_requirement(approval)) {
                return;
            }
            requests.note(&thread_id, approval_id);
            if up == card_id {
                if let Some(PendingMuseRequest::Approval { approval: held, answer, .. }) = requests.cards.get_mut(&up) {
                    if held != approval {
                        *held = approval.clone();
                        if *answer != ApprovalAnswer::Sent {
                            self.emit(ProviderEvent::RequestOpened { thread_id, request: muse_approval_card(&card_id, approval) });
                        }
                    }
                }
                return;
            }
            requests.cards.remove(&up);
            self.emit(ProviderEvent::RequestCleared { thread_id: thread_id.clone(), request_id: up });
        }
        requests.note(&thread_id, approval_id);
        requests.cards.insert(card_id.clone(), PendingMuseRequest::Approval { sotto_thread_id: thread_id.clone(), approval: approval.clone(), answer });
        self.emit(ProviderEvent::RequestOpened { thread_id, request: muse_approval_card(&card_id, approval) });
    }

    /// Node's `processLost`: a thread's host exited by itself, so its cards go, and its running turn ends as failed and
    /// says why. The thread's next send starts a new host.
    fn host_lost(&self, thread_id: &str) {
        self.clear_cards(thread_id);
        self.end_running_turn(thread_id, THREAD_PROCESS_LOST);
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

    fn has_cards(&self, thread_id: &str) -> bool {
        self.requests.lock().unwrap().cards.values().any(|request| {
            let (PendingMuseRequest::Approval { sotto_thread_id, .. } | PendingMuseRequest::UserInput { sotto_thread_id, .. }) = request;
            sotto_thread_id == thread_id
        })
    }

    /// Takes down every card the thread has up.
    fn clear_cards(&self, thread_id: &str) {
        let mut requests = self.requests.lock().unwrap();
        let mut cards = Vec::new();
        requests.cards.retain(|request_id, pending| {
            let (PendingMuseRequest::Approval { sotto_thread_id, .. } | PendingMuseRequest::UserInput { sotto_thread_id, .. }) = pending;
            let theirs = sotto_thread_id == thread_id;
            if theirs {
                cards.push(request_id.clone());
            }
            !theirs
        });
        for request_id in cards {
            self.emit(ProviderEvent::RequestCleared { thread_id: thread_id.to_string(), request_id });
        }
    }

    /// The part of Node's `toolsLostToCompaction` a failed turn shows by itself: Muse failed it for the session's servers,
    /// on a host that resumed the session with them and has not read that its history holds no compaction, and this run is
    /// not moving or has not moved the thread off that session. `move_to_copy` reads whether the history holds one. Names
    /// the thread and its session.
    fn tools_audit_failed(&self, params: &Value, tools: &MspSessionTools) -> Option<(String, String)> {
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
        let thread_id = self.resolve_sotto(session_id)?;
        if self.copied.lock().unwrap().contains_key(session_id) {
            return None;
        }
        Some((thread_id, session_id.to_string()))
    }

    /// Ends the thread's turn as Muse says it ended, with `said` on its record when there is something to say, and
    /// answers the record as it ended.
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
        self.active_turns.lock().unwrap().remove(&sotto_tid);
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

    fn handle_notification(&self, method: &str, params: Value) {
        let native_sid = params
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let Some(sotto_tid) = self.resolve_sotto(native_sid) else {
            return;
        };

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
                let after = self.last_user_msg.lock().unwrap().get(&sotto_tid).cloned();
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
                    act.as_object_mut()
                        .unwrap()
                        .insert("afterMessageId".into(), Value::String(a.clone()));
                }
                self.turn_activities
                    .lock()
                    .unwrap()
                    .insert(sotto_tid.clone(), act.clone());
                self.emit(ProviderEvent::TurnStarted {
                    thread_id: sotto_tid,
                    turn_id,
                    after_message_id: after,
                    activity: act,
                });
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
            "approval/resolved" => {
                if let Some(approval_id) = params.get("approvalId").and_then(Value::as_str) {
                    self.requests.lock().unwrap().note(&sotto_tid, approval_id);
                    self.end_approvals(&sotto_tid, |_, up| up == approval_id);
                }
            }
            "userInput/requested" => {
                let user_input_id = params
                    .get("userInputId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if user_input_id.is_empty() {
                    return;
                }
                let req_id = muse_id("input", &user_input_id);
                let questions = params
                    .get("questions")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let text = questions
                    .first()
                    .and_then(|q| q.get("question"))
                    .and_then(Value::as_str)
                    .unwrap_or("Answer Muse question");
                self.requests.lock().unwrap().cards.insert(
                    req_id.clone(),
                    PendingMuseRequest::UserInput {
                        sotto_thread_id: sotto_tid.clone(),
                        native_session_id: native_sid.to_string(),
                        user_input_id,
                        questions: questions.clone(),
                    },
                );
                let card = json!({
                    "id": req_id,
                    "kind": "question",
                    "text": text,
                    "since": now_iso(),
                    "options": [],
                    "context": { "toolName": "request_user_input" },
                });
                self.emit(ProviderEvent::RequestOpened {
                    thread_id: sotto_tid,
                    request: card,
                });
            }
            "userInput/settled" => {
                if let Some(uid) = params.get("userInputId").and_then(Value::as_str) {
                    let req_id = muse_id("input", uid);
                    self.requests.lock().unwrap().cards.remove(&req_id);
                    self.emit(ProviderEvent::RequestCleared {
                        thread_id: sotto_tid,
                        request_id: req_id,
                    });
                }
            }
            _ => {}
        }
    }
}

impl MuseHost {
    /// Whether this host is no longer its thread's, or is about to be: it exited, or Sotto stopped it.
    fn over(&self) -> bool {
        self.lost.load(Ordering::SeqCst) || self.gone.load(Ordering::SeqCst)
    }

    /// An approval as Muse's stream asks for it, or, with `since`, as a read of Muse's list holds it.
    fn present(&self, approval: &Value, since: Option<u64>) {
        self.present_under(&mut self.tools.admissions.lock().unwrap(), approval, since);
    }

    /// An `approval/updated`: a later stage of an approval Sotto admitted is admitted the same way, by the subject it now
    /// names, and shown once it no longer qualifies. Any other update is for the card that is up.
    fn update(&self, update: &Value) {
        let mut admissions = self.tools.admissions.lock().unwrap();
        let admitted = admissions.admitted.get(update["approvalId"].as_str().unwrap_or_default()).map(|admitted| refreshed_approval(admitted, update));
        match admitted {
            Some(refreshed) => self.present_under(&mut admissions, &refreshed, None),
            None => self.shared.update_approval(update, Some(self)),
        }
    }

    /// An `approval/resolved`, which leaves nothing admitted and no card.
    fn resolve(&self, resolved: Value) {
        let mut admissions = self.tools.admissions.lock().unwrap();
        admissions.admitted.remove(resolved["approvalId"].as_str().unwrap_or_default());
        self.shared.handle_notification("approval/resolved", resolved);
    }

    /// Node's `present`: one for this session's own Sotto tools is answered here with Muse's own one-time allow, once the
    /// host built the session with them, and every other is the user's card, from then on never Sotto's. One asked for
    /// again while its allow is on its way is left to that allow, and one Muse's stream has said more of since the read of
    /// its list that holds it is left as the stream said.
    fn present_under(&self, admissions: &mut MuseAdmissions, approval: &Value, since: Option<u64>) {
        let thread_id = approval["sessionId"].as_str().and_then(|session_id| self.shared.resolve_sotto(session_id));
        let (Some(thread_id), Some(approval_id)) = (thread_id, approval["approvalId"].as_str().filter(|id| !id.is_empty())) else {
            return;
        };
        if since.is_some_and(|since| !self.shared.requests.lock().unwrap().unchanged(&thread_id, approval_id, since)) {
            return;
        }
        let choice_id = self.tools.built.lock().unwrap().as_ref().filter(|_| approval["currentRequirementId"].is_object()).and_then(|own| muse_tool_admission(approval, own));
        if let Some(choice_id) = choice_id {
            let stage = muse_approval_card_id(approval_id, &approval["currentRequirementId"]);
            if admissions.admitting.contains(&stage) {
                return;
            }
            if let Some(allow) = self.allow(&thread_id, approval, &choice_id) {
                admissions.admitting.insert(stage.clone());
                admissions.admitted.insert(approval_id.to_string(), approval.clone());
                self.shared.requests.lock().unwrap().note(&thread_id, approval_id);
                tokio::spawn(self.clone().admit(allow, thread_id, stage, approval.clone()));
                return;
            }
        }
        admissions.admitted.remove(approval_id);
        self.shared.show_approval(approval, Some(self), since);
    }

    /// Queues Sotto's one-time allow, which is sent from here and nowhere else, unless the approval is the user's, its
    /// thread is a personal chat or was forgotten, its session is no longer the thread's, or this host is over. Every mark is
    /// made under `records`, on whichever host, and so is this whole step, so an allow is always queued before the mark and
    /// never after it, and what the user's answer sends follows the mark.
    fn allow(&self, thread_id: &str, approval: &Value, choice_id: &str) -> Option<MspSent> {
        let records = self.shared.records.lock().unwrap();
        let record = records.get(thread_id).filter(|record| approval["sessionId"] == record.muse_session_id.as_str() && !is_personal(&record.extra))?;
        let marks = record.marks();
        if self.over() || approval_marks(approval).iter().any(|mark| marks.contains(mark)) {
            return None;
        }
        let decision = json!({
            "commandId": muse_command_id(),
            "sessionId": approval["sessionId"],
            "approvalId": approval["approvalId"],
            "choiceId": choice_id,
            "requirementId": approval["currentRequirementId"],
        });
        self.writer.start("approval/decide", decision).ok()
    }

    /// Settles an allow as Node's `admit` does, beside whatever the reader reads next. When Muse refuses it the prompt is the
    /// user's after all, unless Muse says it was already resolved, it was resolved meanwhile, or its host is no longer
    /// the thread's, as when it exited before answering. An answer whose acknowledgement does not read as one counts as
    /// refused. When the approval moved on before the allow reached it, what Muse holds now is read, which admits the current
    /// stage or shows it.
    async fn admit(self, allow: MspSent, thread_id: String, stage: String, approval: Value) {
        let settled = match self.writer.reply(allow, self.timeout_ms).await {
            Ok(ack) => approval_decided(&ack).is_some(),
            Err(rejection) if rejection.is(APPROVAL_RESOLVED) => true,
            Err(rejection) if rejection.is(APPROVAL_STALE) => self.reread_approvals(&thread_id, approval["sessionId"].as_str().unwrap_or_default()).await.is_ok(),
            Err(_) => false,
        };
        let approval_id = approval["approvalId"].as_str().unwrap_or_default();
        let mut admissions = self.tools.admissions.lock().unwrap();
        // A later stage that took over the approval meanwhile, or its end, leaves nothing of this stage to show.
        if !settled && admissions.admitted.get(approval_id) == Some(&approval) {
            admissions.admitted.remove(approval_id);
            // Muse may have the allow after all, so the card says so in either host program, as for an answer of the user's.
            if !self.over() {
                let _ = self.shared.mark_users(&thread_id, approval_id, Some(&stage));
            }
            self.shared.show_approval(&approval, Some(&self), None);
        }
        // As Node's `finally` does.
        admissions.admitting.remove(&stage);
    }

    /// Reads the approvals Muse still holds for a thread, as Node's `resync` and `retryUncertainAnswers` do: a card for one
    /// it no longer holds goes, and the stage it holds of each other is presented. What its stream said of an approval
    /// since the read began is newer, and stands.
    async fn reread_approvals(&self, thread_id: &str, session_id: &str) -> Result<(), MspRejection> {
        let read = ApprovalRead::begin(&self.shared, thread_id);
        let listed = self.writer.request("approval/listPending", json!({ "sessionId": session_id }), self.timeout_ms).await?;
        if !listed.is_object() {
            return Err(MspRejection::plain("Muse did not list its open requests."));
        }
        if self.over() {
            return Err(MspRejection::plain("Muse stopped before its open requests could be shown."));
        }
        let approvals = listed.get("approvals").and_then(Value::as_array).cloned().unwrap_or_default();
        let held: HashSet<&str> = approvals.iter().filter_map(|approval| approval.get("approvalId").and_then(Value::as_str)).collect();
        self.shared.end_approvals(thread_id, |requests, up| !held.contains(up) && requests.unchanged(thread_id, up, read.since));
        self.shared.prune_marks(thread_id, &approvals);
        for approval in &approvals {
            self.present(approval, Some(read.since));
        }
        Ok(())
    }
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
    gate.moved = copy_session(&gate.shared, &host, &gate.thread_id, &gate.from, timeout_ms).await.is_ok();
    // A disconnect or a forgotten thread stopped the move rather than Muse refusing it, so `say` then says nothing.
    if !gate.moved {
        gate.say(&failed, MUSE_COPY_FAILED);
    }
}

/// A session's history, from the host that has it open. A host with no `session/read` serves it to a second
/// `session/resume`, as Node's `resync` reads it, which builds nothing on a host that already has.
async fn read_history(host: &MspProcess, session_id: &str, timeout_ms: u64) -> Result<Value, MspRejection> {
    match host.writer.request("session/read", json!({ "sessionId": session_id, "excludeItems": false }), timeout_ms).await {
        Err(rejection) if rejection.is(METHOD_NOT_FOUND) => {
            host.writer.request("session/resume", json!({ "commandId": muse_command_id(), "sessionId": session_id, "excludeItems": false }), timeout_ms).await
        }
        read => read,
    }
}

async fn copy_session(shared: &MuseSharedState, host: &MspProcess, thread_id: &str, from: &str, timeout_ms: u64) -> Result<(), String> {
    // The fork's command is saved before it is asked for, so a lost answer is asked for again, not repeated.
    let command_id = {
        let mut records = shared.records.lock().unwrap();
        let record = records.get_mut(thread_id).ok_or("The thread was forgotten.")?;
        // One Muse would refuse every time, as a record can hold from before this host named its commands as Node does, is
        // replaced: no fork was ever made under it.
        let saved = record.extra.get("forkCommandId").and_then(Value::as_str).filter(|id| is_muse_command_id(id)).map(ToString::to_string);
        let command = saved.unwrap_or_else(muse_command_id);
        record.extra.insert("forkCommandId".into(), json!(command));
        command
    };
    shared.save_records();
    let forked = host.call("session/fork", json!({ "commandId": command_id, "sessionId": from, "excludeItems": false }), timeout_ms).await?;
    let session_id = forked.get("session").and_then(|session| session.get("sessionId")).and_then(Value::as_str).filter(|id| !id.is_empty()).ok_or("Muse did not name the copy.")?;
    let items = muse_history_items(&forked).ok_or("Muse did not serve the copy’s history.")?;
    if !host.gone.load(Ordering::SeqCst) {
        host.shutdown().await;
    }
    // Requests the old host raised while it forked end with it; the copy's own come when it opens.
    shared.clear_cards(thread_id);
    let rebuilt = muse_rebuilt_messages(items);
    {
        let mut records = shared.records.lock().unwrap();
        let record = records.get_mut(thread_id).ok_or("The thread was forgotten.")?;
        record.muse_session_id = session_id.to_string();
        record.extra.insert("forkedMessages".into(), Value::Array(rebuilt));
        // Muse copied the settings the session had when it made the fork, and one can have changed since.
        let mode = record.runtime_mode.clone().unwrap_or_else(|| "approval-required".into());
        record.want_mode(&mode);
        record.extra.remove("forkCommandId");
        record.extra.remove("endedTurn");
        // Steers still unsettled stay so, as Node's `moveToCopy` leaves them: the copy's history can say nothing of them.
        for origin in record.extra.get_mut("origins").and_then(Value::as_array_mut).into_iter().flatten() {
            if origin.get("steerTurnId").is_some() && origin["confirmed"] != true && origin["notTaken"] != true {
                origin["inherited"] = json!(true);
            }
        }
    }
    {
        let mut native = shared.native_to_sotto.lock().unwrap();
        native.remove(from);
        native.insert(session_id.to_string(), thread_id.to_string());
    }
    shared.save_records();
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
/// stage names.
fn refreshed_approval(approval: &Value, update: &Value) -> Value {
    let mut refreshed = approval.clone();
    for key in ["subject", "availableChoices", "currentRequirementId"] {
        if let Some(value) = update.get(key) {
            refreshed[key] = value.clone();
        }
    }
    refreshed
}

/// Node's `museApprovalDecidedSchema`: an acknowledgement naming the approval and command, its status and whether it ended.
/// Answers whether it ended the approval, or nothing for one that does not read as an acknowledgement.
fn approval_decided(ack: &Value) -> Option<bool> {
    let named = |key: &str| ack.get(key).and_then(Value::as_str).is_some_and(|value| !value.is_empty());
    ack.get("terminal").and_then(Value::as_bool).filter(|_| named("approvalId") && named("commandId") && named("status"))
}

/// What Muse says of an answer to an approval that ended, and of one to a stage that did.
const APPROVAL_RESOLVED: &str = "approvalAlreadyResolved";
const APPROVAL_STALE: &str = "approvalRequirementStale";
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

/// Node's `museToolName`: the name Muse gives a session tool server's tool, `mcp__<server>__<tool>`, every character but
/// a letter or digit made `_`.
fn muse_tool_name(server: &str, tool: &str) -> String {
    let plain = |name: &str| name.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect::<String>();
    format!("mcp__{}__{}", plain(server), plain(tool))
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
/// any to give, and the names Muse will give their tools. Its `Debug` names the tools and never shows the config, whose
/// headers carry each server's bearer token.
#[derive(Default)]
struct MuseSessionTools {
    config: Option<Value>,
    names: HashSet<String>,
}

impl std::fmt::Debug for MuseSessionTools {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MuseSessionTools").field("config", &self.config.as_ref().map(|_| "<servers>")).field("names", &self.names).finish()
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
    let mut names = HashSet::new();
    for entry in scoped {
        let name = muse_session_server_name(&entry.server.name, suffix)?;
        let mut headers = entry.server.headers_object();
        headers.insert(TOOL_WAIT_HEADER.into(), Value::String(wait_seconds.to_string()));
        servers.insert(
            name.clone(),
            json!({ "transport": "streamableHttp", "url": entry.server.url, "mode": "required", "headers": headers }),
        );
        names.extend(entry.tool_names.iter().map(|tool| muse_tool_name(&name, tool)));
    }
    Ok(MuseSessionTools { config: Some(json!({ "mcpServers": servers })), names })
}

/// Node's `museToolAdmission`: Muse's prompt before a call to one of this session's own Sotto tools gets Muse's own
/// one-time allow (ADR-0079, as Grok's does under ADR-0020 and ADR-0035). Only a tool subject whose name is exactly one
/// the session was given qualifies; any other subject, or a prompt with no one-time allow, is the user's.
fn muse_tool_admission(approval: &Value, own: &HashSet<String>) -> Option<String> {
    let subject = approval.get("subject")?;
    if subject.get("kind").and_then(Value::as_str) != Some("tool") {
        return None;
    }
    if !subject.get("toolName").and_then(Value::as_str).is_some_and(|tool| own.contains(tool)) {
        return None;
    }
    approval
        .get("availableChoices")
        .and_then(Value::as_array)?
        .iter()
        .find(|choice| choice.get("decision").and_then(Value::as_str) == Some("approved") && choice.get("scope").and_then(Value::as_str) == Some("once"))
        .and_then(|choice| choice.get("choiceId").and_then(Value::as_str))
        .filter(|id| !id.is_empty())
        .map(str::to_string)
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
        if let Some(built) = proc.tools.built.lock().unwrap().clone() {
            return Ok(MuseSessionTools { config: None, names: built });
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
            let session = self.shared.records.lock().unwrap().get(thread_id).map(|record| record.muse_session_id.clone());
            let done = work().await;
            if !self.shared.left(thread_id, session.as_deref()) {
                return done;
            }
        }
    }

    /// Puts a session on a model, and says so on its thread's record.
    async fn set_model(&self, proc: &MspProcess, thread_id: &str, session_id: &str, model: &str) -> Result<(), String> {
        proc.call("session/setModel", json!({ "commandId": muse_command_id(), "sessionId": session_id, "model": { "modelId": model } }), self.config.request_timeout_ms).await?;
        self.shared.took(thread_id, session_id, |record| record.model_id = Some(model.to_string()));
        Ok(())
    }

    /// Puts a session in a permission mode, and says so on its thread's record.
    async fn set_mode(&self, proc: &MspProcess, thread_id: &str, session_id: &str, mode: &str) -> Result<(), String> {
        proc.call("session/setApprovalMode", json!({ "commandId": muse_command_id(), "sessionId": session_id, "mode": muse_approval_mode(Some(mode)) }), self.config.request_timeout_ms).await?;
        self.shared.took(thread_id, session_id, |record| {
            record.runtime_mode = Some(mode.to_string());
            record.extra.remove(PENDING_MODE);
        });
        Ok(())
    }

    /// The thread's host, and its session open on it as the send asks for it: started, or resumed where the host has not yet,
    /// on the send's model and permission mode.
    async fn open_for_send(&self, req: &SendMessageRequest) -> Result<(Arc<MspProcess>, String), String> {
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
            .cloned();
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
                let res = proc
                    .call("session/start", params, self.config.request_timeout_ms)
                    .await?;
                let sid = res
                    .get("session")
                    .and_then(|s| s.get("sessionId"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Muse session/start returned no sessionId.".to_string())?
                    .to_string();
                *proc.tools.built.lock().unwrap() = Some(tools.names);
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
                        runtime_mode: muse_node_runtime_mode(req.runtime_mode.as_deref()),
                        extra: Map::new(),
                    },
                    fields,
                );
                self.shared.records.lock().unwrap().insert(req.thread_id.clone(), record);
                self.shared
                    .native_to_sotto
                    .lock()
                    .unwrap()
                    .insert(sid.clone(), req.thread_id.clone());
                self.shared.save_records();
                sid
            }
            Some(rec) => {
                // The session is opened once on each host, as Node's open resumes it once: a send or a steer on a host
                // that already built its runtime goes straight to its turn.
                let opened = proc.tools.built.lock().unwrap().is_some();
                if !opened {
                    let carried = tools.config.is_some();
                    let mut params = json!({
                        "commandId": muse_command_id(),
                        "sessionId": rec.muse_session_id,
                        "excludeItems": true,
                    });
                    tools.carry_in(&mut params);
                    // A refused resume fails the send with Muse's own words, as Node's open throws, rather than a turn
                    // that cannot start. Only one that went through built the runtime, so the next send asks again.
                    proc.call("session/resume", params, self.config.request_timeout_ms).await?;
                    if carried {
                        proc.tools.resumed_with_tools.store(true, Ordering::SeqCst);
                    }
                    *proc.tools.built.lock().unwrap() = Some(tools.names);
                    // What Muse still holds is shown again, as Node's open shows it, and a card a lost connection left up
                    // for an approval it no longer holds goes. A host that cannot say is stopped, so the next send asks.
                    if proc.reread_approvals(&req.thread_id, &rec.muse_session_id).await.is_err() {
                        proc.shutdown().await;
                        return Err(MUSE_REQUESTS_UNREAD.into());
                    }
                }
                // As Node's send refuses. The coordinator could not know of one the open has just brought back.
                if self.shared.has_cards(&req.thread_id) {
                    return Err(MUSE_REQUESTS_OPEN.into());
                }
                // A session Muse has not confirmed the settings of is put on both before its first turn, the mode last,
                // since Muse taking it is what ends that (`set_mode`). One Muse does not take fails the send.
                if rec.extra.contains_key(PENDING_MODE) || rec.model_id.as_deref() != Some(raw_model.as_str()) {
                    self.set_model(&proc, &req.thread_id, &rec.muse_session_id, &raw_model).await?;
                }
                // Read again: a mode the user chose since this send began is newer than the one it carries.
                let now = self.shared.records.lock().unwrap().get(&req.thread_id).cloned().ok_or("The thread was forgotten.")?;
                let carried = muse_node_runtime_mode(req.runtime_mode.as_deref()).filter(|_| now.wanted_mode() == rec.wanted_mode());
                let unset = now.extra.contains_key(PENDING_MODE);
                if let Some(mode) = carried.as_deref().or(now.wanted_mode()).filter(|mode| unset || now.runtime_mode.as_deref() != Some(mode)) {
                    self.set_mode(&proc, &req.thread_id, &rec.muse_session_id, mode).await?;
                }
                rec.muse_session_id
            }
        };
        drop(opening);
        Ok((proc, muse_sid))
    }

    /// The user's answer to one stage of an approval, as Node's `answer` gives it. Its mark is saved before the card is
    /// taken for it, and stays whatever becomes of it (`mark_users`). One that cannot be saved is not sent. The card's entry
    /// stays until Muse says what became of the answer.
    ///
    /// A refusal leaves the card as it was, to be answered again. A stale one reads the stage Muse now has, and so does an
    /// answer that settled one stage of several. An answer Muse may have taken keeps its card, and the next press
    /// first reads whether Muse still asks, as Node's **Check again** does, before anything more is sent.
    async fn answer_approval(&self, req: &AnswerRequestInput, thread_id: &str, approval: &Value) -> Result<(), String> {
        let shared = &self.shared;
        let card_id = req.request_id.as_str();
        let session_id = approval["sessionId"].as_str().unwrap_or_default();
        let approval_id = approval["approvalId"].as_str().unwrap_or_default();
        let unsettled = matches!(shared.requests.lock().unwrap().cards.get(card_id), Some(PendingMuseRequest::Approval { answer: ApprovalAnswer::Unknown, .. }));
        if unsettled {
            let proc = self.live_thread_process(thread_id).await.ok_or(MUSE_NOT_RUNNING)?;
            proc.reread_approvals(thread_id, session_id).await.map_err(|_| MUSE_REQUESTS_UNREAD)?;
            let requests = shared.requests.lock().unwrap();
            if !requests.cards.contains_key(card_id) {
                return Err(if requests.card_of(thread_id, approval_id).is_some() { MUSE_REQUEST_CHANGED } else { MUSE_REQUEST_OVER }.into());
            }
        }
        shared.mark_users(thread_id, approval_id, Some(card_id)).map_err(|_| MUSE_ANSWER_UNSAVED)?;
        let (approval, stood) = shared.begin_answer(card_id, unsettled)?;
        let Some(proc) = self.live_thread_process(thread_id).await else {
            shared.set_answer(card_id, stood);
            return Err(MUSE_NOT_RUNNING.into());
        };
        let decided = proc
            .writer
            .request(
                "approval/decide",
                json!({
                    "commandId": muse_command_id(),
                    "sessionId": session_id,
                    "approvalId": approval_id,
                    "requirementId": approval_requirement(&approval),
                    "choiceId": if req.approved.unwrap_or(false) { "yes" } else { "no" },
                }),
                self.config.request_timeout_ms,
            )
            .await;
        match decided.map(|ack| approval_decided(&ack)) {
            Ok(Some(false)) => {
                // This answer settled one stage. The next is read if its update has not come, and is the user's to answer.
                let waiting = shared.requests.lock().unwrap().cards.contains_key(card_id);
                if waiting {
                    let _ = proc.reread_approvals(thread_id, session_id).await;
                }
                // Its card still up, nothing said what comes next, so the next press asks.
                if shared.set_answer(card_id, ApprovalAnswer::Unknown) { Err(MUSE_NEXT_STAGE_UNREAD.into()) } else { Ok(()) }
            }
            // Its card gone, the approval ended or went on to a later stage, whose card stays.
            Ok(None) => if shared.set_answer(card_id, ApprovalAnswer::Unknown) { Err(MUSE_ANSWER_UNKNOWN.into()) } else { Ok(()) },
            Ok(Some(true)) => {
                shared.end_approvals(thread_id, |_, up| up == approval_id);
                Ok(())
            }
            Err(rejection) if rejection.is(APPROVAL_RESOLVED) => {
                shared.end_approvals(thread_id, |_, up| up == approval_id);
                Ok(())
            }
            Err(rejection) if rejection.is(APPROVAL_STALE) => {
                shared.set_answer(card_id, ApprovalAnswer::Open);
                let _ = proc.reread_approvals(thread_id, session_id).await;
                Err(MUSE_REQUEST_CHANGED.into())
            }
            Err(rejection) if rejection.refused => {
                shared.set_answer(card_id, ApprovalAnswer::Open);
                Err(rejection.message)
            }
            Err(_) => {
                shared.set_answer(card_id, ApprovalAnswer::Unknown);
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
    /// writes it back, and so does the adapter's own map to it. Its host stops, as Node's `forgetThread` stops its
    /// session, since it holds the bearer token of each of the thread's servers, and the name its servers went by goes,
    /// with its cards and what was kept for its moves onto a copy.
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
        // Before the record and its marks, so nothing Muse still asks is taken for a thread with none.
        self.shared.native_to_sotto.lock().unwrap().retain(|_, sotto| sotto != thread_id);
        let mut records = self.shared.records.lock().unwrap();
        records.remove(thread_id);
        crate::providers::forget_thread_record(&self.shared.data_directory.join(MUSE_THREADS_FILE), thread_id);
        drop(records);
        self.shared.clear_cards(thread_id);
        self.shared.copied.lock().unwrap().retain(|_, thread| thread != thread_id);
        self.shared.moves.lock().unwrap().remove(thread_id);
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
                        runtime_modes: Some(vec![
                            "approval-required".into(),
                            "auto".into(),
                            "full-access".into(),
                        ]),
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
            let procs: Vec<_> = self.thread_procs.lock().await.drain().collect();
            for (_, p) in procs {
                p.shutdown().await;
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
            let (proc, muse_sid) = self.clear_of_moves(&req.thread_id, || self.open_for_send(&req)).await?;

            let message_id = req.message_id.clone();
            self.shared
                .last_user_msg
                .lock()
                .unwrap()
                .insert(req.thread_id.clone(), message_id.clone());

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
            let rpc = if let Some(expected_turn) = active {
                proc.call(
                    "turn/steer",
                    json!({
                        "sessionId": muse_sid,
                        "expectedTurnId": expected_turn,
                        "commandId": muse_command_id(),
                        "input": input,
                    }),
                    self.config.request_timeout_ms,
                )
                .await
            } else {
                proc.call(
                    "turn/start",
                    json!({
                        "sessionId": muse_sid,
                        "commandId": muse_command_id(),
                        "input": input,
                    }),
                    self.config.request_timeout_ms,
                )
                .await
            };

            let latency = started.elapsed().as_millis() as u64;
            match rpc {
                Ok(res) => {
                    let turn_id = res
                        .get("turnId")
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                        .unwrap_or_else(|| Uuid::new_v4().to_string());
                    self.shared
                        .active_turns
                        .lock()
                        .unwrap()
                        .insert(req.thread_id.clone(), turn_id.clone());
                    Ok(SendMessageAck {
                        message_id,
                        turn_id,
                        status: "accepted".into(),
                        provider_latency_ms: latency,
                    })
                }
                Err(e) if e.starts_with("timeout:") => Ok(SendMessageAck {
                    message_id,
                    turn_id: Uuid::new_v4().to_string(),
                    status: "uncertain".into(),
                    provider_latency_ms: latency,
                }),
                Err(e) => Err(e),
            }
        })
    }

    fn answer_request(&self, req: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let pending = {
                let mut requests = self.shared.requests.lock().unwrap();
                let pending = requests.cards.get(&req.request_id).cloned();
                if matches!(pending, Some(PendingMuseRequest::UserInput { .. })) {
                    requests.cards.remove(&req.request_id);
                }
                pending
            };
            let (sotto_thread_id, native_session_id, user_input_id, questions) = match pending {
                Some(PendingMuseRequest::Approval { sotto_thread_id, approval, .. }) => return self.answer_approval(&req, &sotto_thread_id, &approval).await,
                Some(PendingMuseRequest::UserInput { sotto_thread_id, native_session_id, user_input_id, questions }) => (sotto_thread_id, native_session_id, user_input_id, questions),
                None => return Err("No pending Muse request matches that ID.".into()),
            };
            let proc = self.live_thread_process(&sotto_thread_id).await.ok_or(MUSE_NOT_RUNNING)?;
            let answers: Vec<Value> = questions
                .iter()
                .map(|q| {
                    let qid = q.get("id").and_then(Value::as_str).unwrap_or("q1");
                    json!({ "questionId": qid, "text": req.answer })
                })
                .collect();
            proc.call(
                "userInput/answer",
                json!({
                    "commandId": muse_command_id(),
                    "sessionId": native_session_id,
                    "userInputId": user_input_id,
                    "answers": answers,
                }),
                self.config.request_timeout_ms,
            )
            .await?;
            self.shared.emit(ProviderEvent::RequestCleared { thread_id: sotto_thread_id, request_id: req.request_id });
            Ok(())
        })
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
        _reasoning_effort: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            self.clear_of_moves(&thread_id, || async {
                // A thread with no session yet starts its first one as the coordinator then has it.
                let Some(rec) = self.shared.records.lock().unwrap().get(&thread_id).cloned() else {
                    return Ok(());
                };
                let mode = muse_node_runtime_mode(runtime_mode.as_deref()).filter(|mode| rec.runtime_mode.as_ref() != Some(mode) || rec.extra.contains_key(PENDING_MODE));
                // Without a host that has the session open there is none to tell, so the next open tells it. A model needs
                // no record of its own: every send names it.
                let Some(proc) = self.live_thread_process(&thread_id).await.filter(|proc| proc.tools.built.lock().unwrap().is_some()) else {
                    if let Some(mode) = mode {
                        self.shared.took(&thread_id, &rec.muse_session_id, |record| record.want_mode(&mode));
                    }
                    return Ok(());
                };
                let model = model_id.as_deref().map(|model| parse_public_provider_entity_id(model).map_or(model.to_string(), |(_, _, raw)| raw.to_string()));
                if let Some(model) = model.filter(|model| rec.model_id.as_ref() != Some(model)) {
                    self.set_model(&proc, &thread_id, &rec.muse_session_id, &model).await?;
                }
                if let Some(mode) = mode {
                    self.set_mode(&proc, &thread_id, &rec.muse_session_id, &mode).await?;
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

/// Every mark that says an approval is the user's: this host's own, and the card's ID of each stage it can have, since Node
/// saves only the stage that was answered.
fn approval_marks(approval: &Value) -> Vec<String> {
    let approval_id = approval["approvalId"].as_str().unwrap_or_default();
    let of = approval_requirement(approval)["approvalId"].clone();
    let stages = (0..128).map(|stage| muse_approval_card_id(approval_id, &json!({ "approvalId": of, "sourceIndex": stage })));
    stages.chain([muse_id("approval", approval_id)]).collect()
}

/// The requirement an approval asks about, its first when it names none.
fn approval_requirement(approval: &Value) -> Value {
    approval.get("currentRequirementId").cloned().unwrap_or_else(|| json!({ "approvalId": approval["approvalId"], "sourceIndex": 0 }))
}

/// An approval as the thread's card for its current stage.
fn muse_approval_card(card_id: &str, approval: &Value) -> Value {
    let text = approval.get("subject").and_then(|s| s.get("command").or_else(|| s.get("toolName"))).and_then(Value::as_str).unwrap_or("Approve Muse action?");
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
    requirement_id.get("sourceIndex").and_then(Value::as_i64).unwrap_or(0)
}

fn muse_id(kind: &str, key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("muse:{kind}:{key}").as_bytes());
    format!("muse-{kind}-{}", crate::providers::hex_encode(&hasher.finalize()))
}

fn load_muse_records(data_directory: &Path) -> HashMap<String, MuseThreadRecord> {
    crate::providers::load_thread_records(&data_directory.join(MUSE_THREADS_FILE), crate::providers::parse_serde_record)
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
    async fn act(root: &Path, adapter: &MuseAdapter, thread_id: &str, mut action: Value) {
        let session = adapter.shared.records.lock().unwrap()[thread_id].muse_session_id.clone();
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
        let names: HashSet<String> = ["mcp__sotto_watcher_0a1b2c3d4e__tell_watcher", "mcp__sotto_watcher_0a1b2c3d4e__ready_to_merge"].map(String::from).into();
        assert_eq!(tools.names, names);
        assert!(!format!("{tools:?}").contains("Bearer"), "its Debug never shows a token: {tools:?}");
        assert!(muse_session_tools(&[], "0a1b2c3d4e", 300).unwrap().config.is_none(), "no server, no config");
        // Muse would show these changed, or as another server's, so they are refused.
        for server in ["sotto-watcher", "sotto__watcher", "_sotto", "sotto_", "sotto é"] {
            assert!(muse_session_server_name(server, "0a1b2c3d4e").is_err(), "{server}");
        }
        assert_eq!(muse_tool_name("sotto-browser", "browser.open"), "mcp__sotto_browser__browser_open");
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

    #[test]
    fn only_a_prompt_for_the_sessions_own_tool_gets_muses_one_time_allow() {
        let own: HashSet<String> = ["mcp__sotto_watcher_0a1b2c3d4e__tell_watcher".to_string()].into();
        let offered = json!([
            { "choiceId": "for-session", "decision": "approvedForSession", "label": "Allow for this session", "scope": "session" },
            { "choiceId": "allow-1", "decision": "approved", "label": "Allow once", "scope": "once" },
            { "choiceId": "no", "decision": "denied", "label": "Deny", "scope": "once" },
        ]);
        let approval = |kind: &str, tool: &str, choices: &Value| json!({ "subject": { "kind": kind, "toolName": tool }, "availableChoices": choices });
        let mine = "mcp__sotto_watcher_0a1b2c3d4e__tell_watcher";
        assert_eq!(muse_tool_admission(&approval("tool", mine, &offered), &own).as_deref(), Some("allow-1"));
        for tool in ["mcp__sotto_watcher__tell_watcher", "mcp__someone_else__tell_watcher", "mcp__sotto_watcher_0a1b2c3d4e__run_anything"] {
            assert_eq!(muse_tool_admission(&approval("tool", tool, &offered), &own), None, "{tool}");
        }
        assert_eq!(muse_tool_admission(&approval("shell", mine, &offered), &own), None, "only a tool subject");
        let wider = json!([offered[0], offered[2]]);
        assert_eq!(muse_tool_admission(&approval("tool", mine, &wider), &own), None, "never a wider allow");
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

    /// Muse's prompt for one of the thread's own Sotto tools is answered with the one-time allow Muse offers, and no card
    /// is shown; a prompt for any other tool, or for a command, is the user's card.
    #[tokio::test]
    async fn a_prompt_for_the_threads_own_tool_is_admitted_and_every_other_is_shown() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let server = servers(&frames(dir.path(), "session/start")[0]).unwrap().keys().next().unwrap().clone();
        let choices = json!([
            { "choiceId": "allow-1", "decision": "approved", "label": "Allow once", "scope": "once" },
            { "choiceId": "no", "decision": "denied", "label": "Deny", "scope": "once" },
        ]);
        act(dir.path(), &adapter, "t", json!({ "type": "tool-permission", "toolName": muse_tool_name(&server, "tell_watcher"), "choices": choices })).await;
        let decided = frames_soon(dir.path(), "approval/decide", 1).await;
        assert_eq!(decided.len(), 1);
        assert_eq!(decided[0]["params"]["choiceId"], "allow-1");
        assert_eq!(decided[0]["params"]["requirementId"]["sourceIndex"], 0);
        let others = [muse_tool_name("sotto_watcher", "tell_watcher"), "mcp__someone_else__tell_watcher".into(), muse_tool_name(&server, "run_anything")];
        for tool in &others {
            act(dir.path(), &adapter, "t", json!({ "type": "tool-permission", "toolName": tool })).await;
            assert_eq!(next_card(&mut events).await.unwrap()["text"], json!(tool), "the first card is the next prompt's, never the admitted one's");
        }
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
        assert_eq!(next_card(&mut events).await.unwrap()["text"], "rm -rf build");
        assert_eq!(frames(dir.path(), "approval/decide").len(), 1, "only the thread's own tool was answered");
        let _ = adapter.disconnect().await;
    }

    /// An admitted prompt Muse resolved before its acknowledgement, which did not read as one, has nothing left to show.
    #[tokio::test]
    async fn an_admitted_prompt_muse_resolved_shows_nothing() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let server = servers(&frames(dir.path(), "session/start")[0]).unwrap().keys().next().unwrap().clone();
        std::fs::write(dir.path().join("script.json"), json!({ "unreadableApprovalAck": true }).to_string()).unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "tool-permission", "toolName": muse_tool_name(&server, "tell_watcher") })).await;
        assert_eq!(frames_soon(dir.path(), "approval/decide", 1).await.len(), 1);
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
        assert_eq!(next_card(&mut events).await.unwrap()["text"], "rm -rf build");
        let _ = adapter.disconnect().await;
    }

    /// A prompt the user answered is never answered for them, even when Muse asks for it again before it has their answer.
    #[tokio::test]
    async fn a_prompt_the_user_answered_is_never_admitted() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let server = servers(&frames(dir.path(), "session/start")[0]).unwrap().keys().next().unwrap().clone();
        // Muse refuses Sotto's allow, so the prompt for the thread's own tool reaches the user.
        std::fs::write(dir.path().join("script.json"), json!({ "rejectApprovalChoice": true }).to_string()).unwrap();
        let tool = muse_tool_name(&server, "tell_watcher");
        act(dir.path(), &adapter, "t", json!({ "type": "tool-permission", "toolName": tool })).await;
        let card = next_card(&mut events).await.unwrap();
        std::fs::write(dir.path().join("script.json"), json!({ "repeatApprovalOnDecide": true }).to_string()).unwrap();
        adapter
            .answer_request(AnswerRequestInput {
                thread_id: "t".into(),
                request_id: card["id"].as_str().unwrap().into(),
                answer: String::new(),
                approved: Some(false),
                permission_choice: None,
                question_answers: None,
                skipped: None,
            })
            .await
            .unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
        assert_eq!(next_card(&mut events).await.unwrap()["text"], "rm -rf build", "Muse's second ask opens no card while the answer is on its way");
        assert_eq!(choices(dir.path()), ["yes", "no"], "Sotto's refused allow, then the user's no, and nothing after it");
        let _ = adapter.disconnect().await;
    }

    /// Muse asking again for a prompt whose allow is on its way gets no second answer, as Node's `admitting` swallows it.
    #[tokio::test]
    async fn a_prompt_asked_again_while_its_allow_is_on_its_way_is_answered_once() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let server = servers(&frames(dir.path(), "session/start")[0]).unwrap().keys().next().unwrap().clone();
        std::fs::write(dir.path().join("script.json"), json!({ "repeatApprovalOnDecide": true }).to_string()).unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "tool-permission", "toolName": muse_tool_name(&server, "tell_watcher") })).await;
        assert_eq!(frames_soon(dir.path(), "approval/decide", 1).await.len(), 1);
        // A later prompt the user must answer comes after the repeat, so the adapter has read the repeat by then.
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
        assert_eq!(next_card(&mut events).await.unwrap()["text"], "rm -rf build", "no card for the repeat");
        assert_eq!(frames(dir.path(), "approval/decide").len(), 1, "one answer, not one for each ask");
        let _ = adapter.disconnect().await;
    }

    /// A later stage of a prompt Sotto admitted is admitted the same way, by the subject it now names, as Node does on
    /// `approval/updated`, so the turn goes on with no card.
    #[tokio::test]
    async fn a_later_stage_of_an_admitted_prompt_is_admitted_too() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let server = servers(&frames(dir.path(), "session/start")[0]).unwrap().keys().next().unwrap().clone();
        act(dir.path(), &adapter, "t", json!({ "type": "tool-permission", "toolName": muse_tool_name(&server, "tell_watcher"), "stages": 2 })).await;
        let stages: Vec<Value> = frames_soon(dir.path(), "approval/decide", 2).await.iter().map(|frame| frame["params"]["requirementId"]["sourceIndex"].clone()).collect();
        assert_eq!(stages, [json!(0), json!(1)], "each stage answered once");
        act(dir.path(), &adapter, "t", json!({ "type": "complete", "text": "Told Watcher." })).await;
        let seen = events_until(&mut events, |event| matches!(event, ProviderEvent::TurnCompleted { .. })).await;
        assert!(matches!(seen.last(), Some(ProviderEvent::TurnCompleted { status, .. }) if status == "completed"), "the turn went on: {seen:?}");
        assert!(!seen.iter().any(|event| matches!(event, ProviderEvent::RequestOpened { .. })), "no card: {seen:?}");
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
        adapter.shared.update_approval(
            &json!({ "sessionId": session, "approvalId": approval, "subject": { "kind": "shell", "command": "make deploy" }, "availableChoices": [], "currentRequirementId": { "approvalId": approval, "sourceIndex": 0 } }),
            None,
        );
        assert!(!std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(event, ProviderEvent::RequestOpened { .. })), "no card for the stage the user answered");
        adapter.answer_request(answer(&second)).await.unwrap();
        let stages: Vec<Value> = frames(dir.path(), "approval/decide").iter().map(|frame| frame["params"]["requirementId"]["sourceIndex"].clone()).collect();
        assert_eq!(stages, [json!(0), json!(1)]);
        let _ = adapter.disconnect().await;
    }

    /// Shows a card for the thread's own tool by having Muse refuse Sotto's allow, then lets Muse take answers again.
    /// Answers the card and the tool's name.
    async fn own_tool_card(dir: &Path, adapter: &MuseAdapter, events: &mut mpsc::UnboundedReceiver<ProviderEvent>) -> (Value, String) {
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir)).await.unwrap();
        let server = servers(&frames(dir, "session/start")[0]).unwrap().keys().next().unwrap().clone();
        std::fs::write(dir.join("script.json"), json!({ "rejectApprovalChoice": true }).to_string()).unwrap();
        let tool = muse_tool_name(&server, "tell_watcher");
        act(dir, adapter, "t", json!({ "type": "tool-permission", "toolName": tool })).await;
        let card = next_card(events).await.unwrap();
        std::fs::write(dir.join("script.json"), "{}").unwrap();
        (card, tool)
    }

    /// What each decision Muse was sent chose, Sotto's and the user's, in order.
    fn choices(root: &Path) -> Vec<String> {
        frames(root, "approval/decide").iter().map(|frame| frame["params"]["choiceId"].as_str().unwrap_or_default().to_string()).collect()
    }

    fn script(root: &Path, script: Value) {
        std::fs::write(root.join("script.json"), script.to_string()).unwrap();
    }

    /// Where the user's answer to the card stands, if the card is up.
    fn stands(adapter: &MuseAdapter, card: &Value) -> Option<ApprovalAnswer> {
        match adapter.shared.requests.lock().unwrap().cards.get(card["id"].as_str().unwrap()) {
            Some(PendingMuseRequest::Approval { answer, .. }) => Some(*answer),
            _ => None,
        }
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

    /// The user's answer is theirs before it waits for anything. While it waits for the host map, which another
    /// thread's host can hold as it starts, Muse asking again gets no allow from Sotto and opens no second card.
    #[tokio::test]
    async fn a_prompt_asked_again_while_the_users_answer_waits_is_theirs() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let (card, _) = own_tool_card(dir.path(), &adapter, &mut events).await;
        // As when no answer may have reached Muse, so the press does not read first.
        adapter.shared.set_answer(card["id"].as_str().unwrap(), ApprovalAnswer::Open);
        let held = adapter.thread_procs.lock().await;
        let answering = adapter.answer_request(deny(&card));
        let asking = async {
            let deadline = Instant::now() + Duration::from_secs(10);
            while stands(&adapter, &card) != Some(ApprovalAnswer::Sent) && Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert_eq!(stands(&adapter, &card), Some(ApprovalAnswer::Sent), "the card stays while its answer is on its way");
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
        assert_eq!(choices(dir.path()), ["yes", "no"], "Sotto's refused allow, then the user's no, and no allow after it");
        let _ = adapter.disconnect().await;
    }

    /// An answer Muse refused, or one there was no host to take, leaves the card to be answered again, and the approval is
    /// never Sotto's meanwhile, even when Muse asks for the thread's own tool again.
    #[tokio::test]
    async fn an_answer_that_did_not_go_leaves_the_card_the_users() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let (card, _) = own_tool_card(dir.path(), &adapter, &mut events).await;
        let card_id = card["id"].as_str().unwrap();
        script(dir.path(), json!({ "rejectApprovalChoice": true }));
        assert_eq!(adapter.answer_request(deny(&card)).await.unwrap_err(), "This choice was rejected");
        assert_eq!(stands(&adapter, &card), Some(ApprovalAnswer::Open));
        assert!(adapter.shared.marks("t").contains(&card_id.to_string()), "a refusal takes no mark back");
        script(dir.path(), json!({}));
        act(dir.path(), &adapter, "t", json!({ "type": "repeat-permission" })).await;
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
        let other = next_card(&mut events).await.unwrap();
        assert_eq!(other["text"], "rm -rf build");
        assert_eq!(choices(dir.path()), ["yes", "no"], "no allow after the user's refused no");
        adapter.answer_request(deny(&card)).await.unwrap();
        assert_eq!(choices(dir.path()), ["yes", "no", "no"], "a second press is delivered");
        assert_eq!(stands(&adapter, &card), None);
        adapter.disconnect().await.unwrap();
        assert_eq!(adapter.answer_request(deny(&other)).await.unwrap_err(), MUSE_NOT_RUNNING);
        assert_eq!(stands(&adapter, &other), Some(ApprovalAnswer::Open));
        assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN);
        adapter.answer_request(deny(&other)).await.unwrap();
        assert_eq!(choices(dir.path()), ["yes", "no", "no", "no"], "and goes once there is one");
        let _ = adapter.disconnect().await;
    }

    /// A host that goes while the answer waits takes the card with it, and the answer's mark then keeps the request the
    /// user's when the next host asks for it again.
    #[tokio::test]
    async fn an_answer_whose_host_went_keeps_the_request_the_users() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let (card, _) = own_tool_card(dir.path(), &adapter, &mut events).await;
        adapter.shared.set_answer(card["id"].as_str().unwrap(), ApprovalAnswer::Open);
        let held = adapter.thread_procs.lock().await;
        let host = held["t"].clone();
        let answering = adapter.answer_request(deny(&card));
        let going = async {
            let deadline = Instant::now() + Duration::from_secs(10);
            while stands(&adapter, &card) != Some(ApprovalAnswer::Sent) && Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            adapter.shared.host_lost("t");
            host.gone.store(true, Ordering::SeqCst);
            drop(held);
        };
        let (answered, ()) = tokio::join!(answering, going);
        assert_eq!(answered.unwrap_err(), MUSE_NOT_RUNNING);
        assert_eq!(stands(&adapter, &card), None, "the card is not put back for a host that went");
        assert!(adapter.shared.marks("t").contains(&card["id"].as_str().unwrap().to_string()));
        let _ = adapter.disconnect().await;
    }

    /// An answer Muse may or may not have taken is never followed by an allow of Sotto's. The next press first reads whether
    /// Muse still asks, and goes only if it does.
    #[tokio::test]
    async fn an_answer_muse_may_have_taken_is_checked_before_another_goes() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        let (card, _) = own_tool_card(dir.path(), &adapter, &mut events).await;
        script(dir.path(), json!({ "loseApprovalDecide": true }));
        assert_eq!(adapter.answer_request(deny(&card)).await.unwrap_err(), MUSE_ANSWER_UNKNOWN);
        assert_eq!(stands(&adapter, &card), Some(ApprovalAnswer::Unknown));
        act(dir.path(), &adapter, "t", json!({ "type": "repeat-permission" })).await;
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
        assert_eq!(next_card(&mut events).await.unwrap()["text"], "rm -rf build");
        assert_eq!(choices(dir.path()), ["yes", "no"], "no allow after it");
        assert_eq!(frames(dir.path(), "approval/listPending").len(), 1, "before the first press, as Muse might have had Sotto's allow");
        script(dir.path(), json!({ "rejectPendingList": true }));
        assert_eq!(adapter.answer_request(deny(&card)).await.unwrap_err(), MUSE_REQUESTS_UNREAD);
        assert_eq!((stands(&adapter, &card), choices(dir.path()).len()), (Some(ApprovalAnswer::Unknown), 2), "nothing more goes unread");
        script(dir.path(), json!({}));
        adapter.answer_request(deny(&card)).await.unwrap();
        assert_eq!(frames(dir.path(), "approval/listPending").len(), 3);
        assert_eq!(choices(dir.path()), ["yes", "no", "no"], "Muse still asked, so the second press went");
        // One Muse no longer holds: its earlier answer settled it, and nothing more is sent.
        let gone = unknown_approval(&adapter, 0);
        adapter.shared.show_approval(&gone, None, None);
        let card = next_card(&mut events).await.unwrap();
        adapter.shared.set_answer(card["id"].as_str().unwrap(), ApprovalAnswer::Unknown);
        assert_eq!(adapter.answer_request(deny(&card)).await.unwrap_err(), MUSE_REQUEST_OVER);
        assert_eq!(stands(&adapter, &card), None);
        assert_eq!(choices(dir.path()).len(), 3);
        let _ = adapter.disconnect().await;
    }

    /// The thread's approval as Muse holds it now. The fake takes an action before it has saved what came of it, so this waits
    /// until it holds one.
    fn held_approval(dir: &Path, adapter: &MuseAdapter) -> Value {
        let session = adapter.shared.records.lock().unwrap()["t"].muse_session_id.clone();
        let held = || {
            let stored: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("native-sessions.json")).ok()?).ok()?;
            Some(stored["sessions"][&session]["pendingApprovals"][0].clone()).filter(Value::is_object)
        };
        let mut found = None;
        until(|| {
            found = held();
            found.is_some()
        });
        found.unwrap()
    }

    /// Whether the next run would send Sotto's allow for an approval of the thread's own tool, from what this one saved.
    fn next_run_admits(dir: &Path, approval: &Value) -> bool {
        let adapter = MuseAdapter::new(MuseAdapterConfig::fake(dir.to_path_buf(), FAKE_MUSE.into()));
        let (host, _sent) = paper_host(&adapter.shared);
        host.allow("t", approval, "yes").is_some()
    }

    const OWN_TOOL: &str = "mcp__sotto_watcher_0a1b2c3d4e__tell_watcher";

    /// A host of the thread's with no process, which built the session with `OWN_TOOL`. What it is sent stays in the channel.
    fn paper_host(shared: &Arc<MuseSharedState>) -> (MuseHost, mpsc::UnboundedReceiver<String>) {
        let (stdin_tx, sent) = mpsc::unbounded_channel();
        let writer = MspWriter { stdin_tx, pending: Arc::default(), next_id: Arc::new(AtomicI64::new(1)) };
        let tools: Arc<MspSessionTools> = Arc::default();
        *tools.built.lock().unwrap() = Some(HashSet::from([OWN_TOOL.to_string()]));
        (MuseHost { shared: Arc::clone(shared), writer, tools, gone: Arc::default(), lost: Arc::default(), timeout_ms: 10_000 }, sent)
    }

    /// An adapter with one thread, whose session no host has open, and a paper host of it.
    fn paper_thread() -> (tempfile::TempDir, MuseAdapter, MuseHost, mpsc::UnboundedReceiver<String>) {
        let (dir, adapter) = fake(json!({}));
        let record = MuseThreadRecord { muse_session_id: "s-1".into(), cwd: String::new(), model_id: None, runtime_mode: None, extra: Map::new() };
        adapter.shared.records.lock().unwrap().insert("t".into(), record);
        adapter.shared.native_to_sotto.lock().unwrap().insert("s-1".into(), "t".into());
        let (host, sent) = paper_host(&adapter.shared);
        (dir, adapter, host, sent)
    }

    /// One stage of an approval of the paper thread's own tool.
    fn own_tool_stage(stage: i64) -> Value {
        json!({ "sessionId": "s-1", "approvalId": "a-1", "subject": { "kind": "tool", "toolName": OWN_TOOL },
            "availableChoices": [{ "choiceId": "yes", "decision": "approved", "label": "Allow once", "scope": "once" }],
            "currentRequirementId": { "approvalId": "a-1", "sourceIndex": stage } })
    }

    /// The stages a paper host was sent an allow for since last asked.
    fn allowed(sent: &mut mpsc::UnboundedReceiver<String>) -> Vec<i64> {
        std::iter::from_fn(|| sent.try_recv().ok()).map(|frame| serde_json::from_str::<Value>(&frame).unwrap()["params"]["requirementId"]["sourceIndex"].as_i64().unwrap()).collect()
    }

    /// The stage whose card is up for the paper thread's approval.
    fn stage_up(shared: &MuseSharedState) -> Option<i64> {
        shared.requests.lock().unwrap().card_of("t", "a-1").map(|(_, approval)| requirement_stage(&approval_requirement(approval)))
    }

    /// Waits, on this thread, for what another does.
    fn until(mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !done() {
            assert!(Instant::now() < deadline, "it never came");
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    fn is_held<T>(lock: &Mutex<T>) -> bool {
        matches!(lock.try_lock(), Err(std::sync::TryLockError::WouldBlock))
    }

    async fn host_gone(adapter: &MuseAdapter) {
        let host = adapter.thread_procs.lock().await["t"].clone();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !host.gone.load(Ordering::SeqCst) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(host.gone.load(Ordering::SeqCst));
    }

    /// Once an approval was the user's card, because Muse did not take Sotto's allow or for any other reason, answered or not,
    /// Sotto never sends its allow for it again: not after an answer was refused, not for a later stage, not on the thread's
    /// next host and not in the next run. The next host shows it and takes no prompt, and the user's answer goes.
    #[tokio::test]
    async fn an_approval_that_is_the_users_stays_theirs_on_every_later_host_and_run() {
        for case in ["refused deny", "answered stage", "refused allow", "only shown"] {
            let (dir, adapter) = fake(json!({ "suppressApproval": true }));
            let (tx, mut events) = mpsc::unbounded_channel();
            *adapter.shared.events_tx.lock().unwrap() = Some(tx);
            adapter.use_thread_tools(one_thread("t"));
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            let server = servers(&frames(dir.path(), "session/start")[0]).unwrap().keys().next().unwrap().clone();
            let tool = muse_tool_name(&server, "tell_watcher");
            act(dir.path(), &adapter, "t", json!({ "type": "tool-permission", "toolName": tool, "stages": 2 })).await;
            let asked = held_approval(dir.path(), &adapter);
            assert!(next_run_admits(dir.path(), &asked), "nothing made it the user's yet");
            if case == "refused allow" {
                script(dir.path(), json!({ "rejectApprovalChoice": true }));
                adapter.thread_procs.lock().await["t"].clone().present(&asked, None);
                next_card(&mut events).await.unwrap();
            } else {
                // Shown with no allow of Sotto's tried.
                adapter.shared.show_approval(&asked, None, None);
                let card = next_card(&mut events).await.unwrap();
                if case == "only shown" {
                    assert!(!next_run_admits(dir.path(), &asked), "a card is the user's from the moment it is up");
                } else if case == "refused deny" {
                    script(dir.path(), json!({ "rejectApprovalChoice": true }));
                    assert!(adapter.answer_request(deny(&card)).await.is_err());
                } else {
                    script(dir.path(), json!({}));
                    adapter.answer_request(approve(&card)).await.unwrap();
                    next_card(&mut events).await.unwrap();
                }
            }
            let before = choices(dir.path());
            script(dir.path(), json!({}));
            act(dir.path(), &adapter, "t", json!({ "type": "exit" })).await;
            host_gone(&adapter).await;
            assert!(adapter.shared.requests.lock().unwrap().cards.is_empty(), "its cards went with it");
            let held = held_approval(dir.path(), &adapter);
            assert_eq!(held["currentRequirementId"]["sourceIndex"], if case == "answered stage" { 1 } else { 0 });
            let saved = std::fs::read_to_string(dir.path().join(MUSE_THREADS_FILE)).unwrap();
            let answered = matches!(case, "refused deny" | "refused allow");
            let card_id = muse_approval_card_id(held["approvalId"].as_str().unwrap(), &held["currentRequirementId"]);
            assert_eq!(saved.contains(&card_id), answered, "Node shows a stage Muse may have an answer to as uncertain after a rollback: {case}");
            assert_eq!(adapter.send_message(send("t", "m-2", dir.path())).await.unwrap_err(), MUSE_REQUESTS_OPEN);
            let card = next_card(&mut events).await.unwrap();
            assert_eq!(card["id"], json!(muse_approval_card_id(held["approvalId"].as_str().unwrap(), &held["currentRequirementId"])), "{case}");
            assert_eq!(stands(&adapter, &card), Some(if answered { ApprovalAnswer::Unknown } else { ApprovalAnswer::Open }), "{case}");
            act(dir.path(), &adapter, "t", json!({ "type": "repeat-permission" })).await;
            act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
            assert_eq!(next_card(&mut events).await.unwrap()["text"], "rm -rf build", "{case}");
            assert_eq!(choices(dir.path()), before, "no allow of Sotto's: {case}");
            assert!(!next_run_admits(dir.path(), &held), "{case}");
            let reads = frames(dir.path(), "approval/listPending").len();
            adapter.answer_request(deny(&card)).await.unwrap();
            assert_eq!(frames(dir.path(), "approval/listPending").len(), reads + usize::from(answered), "one already answered is checked first: {case}");
            assert_eq!(choices(dir.path()).len(), before.len() + 1, "the user's answer goes: {case}");
            let _ = adapter.disconnect().await;
        }
    }

    /// Node saves only the card's ID of a stage the user answered, and this host an ID of the whole approval too. Either one
    /// keeps every stage the user's, an earlier one Muse asks for again included.
    #[tokio::test]
    async fn a_mark_from_either_host_program_covers_the_approval() {
        let (dir, adapter) = fake(json!({ "suppressApproval": true }));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "tool-permission", "toolName": OWN_TOOL, "stages": 4 })).await;
        let asked = held_approval(dir.path(), &adapter);
        let at = |stage: i64| {
            let mut approval = asked.clone();
            approval["currentRequirementId"]["sourceIndex"] = json!(stage);
            approval
        };
        let card_id = muse_approval_card_id(asked["approvalId"].as_str().unwrap(), &at(1)["currentRequirementId"]);
        let marked = |marks: Value| {
            adapter.shared.records.lock().unwrap().get_mut("t").unwrap().extra.insert("answeredRequestIds".into(), marks);
            adapter.shared.save_records();
        };
        marked(json!([]));
        assert!(next_run_admits(dir.path(), &at(1)));
        marked(json!([card_id]));
        assert!((0..4).all(|stage| !next_run_admits(dir.path(), &at(stage))), "Node's mark");
        marked(json!([]));
        adapter.shared.mark_users("t", asked["approvalId"].as_str().unwrap(), Some(&card_id)).unwrap();
        assert!((0..4).all(|stage| !next_run_admits(dir.path(), &at(stage))), "this host's");
        assert!(adapter.shared.marks("t").contains(&card_id), "with the one Node reads after a rollback");
        let _ = adapter.disconnect().await;
    }

    /// Reading what Muse still holds lets go of a thread's oldest marks, never those of an approval Muse holds or whose card
    /// is up. All of them are strings, as Node's schema takes.
    #[tokio::test]
    async fn a_thread_keeps_its_newest_marks_and_those_still_asked_about() {
        let (dir, adapter) = fake(json!({ "suppressApproval": true }));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "tool-permission", "toolName": OWN_TOOL })).await;
        let held = held_approval(dir.path(), &adapter);
        let mark = |approval_id: &str| adapter.shared.mark_users("t", approval_id, None).unwrap();
        let has = |approval_id: &str| adapter.shared.marks("t").contains(&muse_id("approval", approval_id));
        let held_id = held["approvalId"].as_str().unwrap();
        mark(held_id);
        mark("over-1");
        adapter.shared.show_approval(&unknown_approval(&adapter, 1), None, None);
        (0..ANSWERED_KEPT).for_each(|later| mark(&format!("later-{later}")));
        assert_eq!(adapter.shared.marks("t").len(), ANSWERED_KEPT + 3, "none goes before Muse is read");
        adapter.shared.prune_marks("t", std::slice::from_ref(&held));
        assert!(has(held_id) && has("gone-1") && has("later-0") && !has("over-1"));
        // The card is for an approval Muse does not hold, so reading Muse takes it down, and its mark may go.
        let host = adapter.thread_procs.lock().await["t"].clone();
        *host.tools.built.lock().unwrap() = Some(HashSet::from([OWN_TOOL.to_string()]));
        host.reread_approvals("t", held["sessionId"].as_str().unwrap()).await.unwrap();
        assert!(has(held_id) && !has("gone-1"));
        assert!(frames(dir.path(), "approval/decide").is_empty(), "the one Muse held was shown, not allowed");
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join(MUSE_THREADS_FILE)).unwrap()).unwrap();
        let marks: Vec<String> = serde_json::from_value(saved["t"]["answeredRequestIds"].clone()).unwrap();
        assert_eq!(marks, adapter.shared.marks("t"));
        assert_eq!(marks.len(), ANSWERED_KEPT + 1);
        let _ = adapter.disconnect().await;
    }

    /// Muse refusing Sotto's allow and Muse asking for a stage each hold the host's approvals from their first look to their
    /// last step, so neither acts on half of what the other did. A card for a refused allow is never followed by another, and
    /// a later stage Sotto allowed first is not covered by the earlier one's card.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refused_allow_and_the_next_ask_never_cross() {
        for (refused_first, stage) in [(true, 0), (true, 1), (false, 1)] {
            let (_dir, adapter, host, mut sent) = paper_thread();
            let shared = Arc::clone(&adapter.shared);
            let refuse = || {
                let (_, reply) = host.writer.pending.lock().unwrap().drain().next().unwrap();
                reply.send(Err(MspRejection { message: "No".into(), refused: true, kind: None })).unwrap();
            };
            let ask = || {
                let (host, runtime) = (host.clone(), tokio::runtime::Handle::current());
                std::thread::spawn(move || {
                    let _runtime = runtime.enter();
                    host.present(&own_tool_stage(stage), None);
                })
            };
            host.present(&own_tool_stage(0), None);
            assert_eq!(allowed(&mut sent), [0]);
            // Both need the records, so the first to go stops there, halfway, with the second still to come.
            let records = shared.records.lock().unwrap();
            let asking = if refused_first {
                refuse();
                until(|| is_held(&host.tools.admissions));
                ask()
            } else {
                let asking = ask();
                until(|| is_held(&host.tools.admissions));
                refuse();
                asking
            };
            drop(records);
            asking.join().unwrap();
            let first = muse_approval_card_id("a-1", &own_tool_stage(0)["currentRequirementId"]);
            until(|| !host.tools.admissions.lock().unwrap().admitting.contains(&first));
            if refused_first {
                assert_eq!((allowed(&mut sent), stage_up(&shared)), (vec![], Some(stage)), "no allow after the card");
            } else {
                assert_eq!((allowed(&mut sent), stage_up(&shared)), (vec![1], None), "no card over the stage Sotto allowed");
                refuse();
                until(|| stage_up(&shared) == Some(1));
            }
            host.present(&own_tool_stage(2), None);
            assert_eq!((allowed(&mut sent), stage_up(&shared)), (vec![], Some(2)));
        }
    }

    /// The records are held from the look at the marks until the allow is queued, so no mark, on any of the thread's hosts,
    /// comes between the two. Once there is one no host of the thread's sends an allow, and a thread with no record, as one
    /// being forgotten has none, is never Sotto's to answer for.
    #[tokio::test]
    async fn no_mark_comes_between_the_look_at_the_marks_and_the_allow() {
        let (_dir, adapter, host, mut sent) = paper_thread();
        let queueing = host.writer.pending.lock().unwrap();
        let asking = {
            let (host, runtime) = (host.clone(), tokio::runtime::Handle::current());
            std::thread::spawn(move || {
                let _runtime = runtime.enter();
                host.present(&own_tool_stage(0), None);
            })
        };
        // A request takes its number just before it waits for the lock this test holds.
        until(|| host.writer.next_id.load(Ordering::Relaxed) == 2);
        assert!(is_held(&adapter.shared.records));
        drop(queueing);
        asking.join().unwrap();
        assert_eq!(allowed(&mut sent), [0]);
        let (next, mut sent_next) = paper_host(&adapter.shared);
        assert!(next.allow("t", &own_tool_stage(1), "yes").is_some());
        adapter.shared.mark_users("t", "a-1", None).unwrap();
        assert!(host.allow("t", &own_tool_stage(1), "yes").is_none() && next.allow("t", &own_tool_stage(1), "yes").is_none());
        assert_eq!((allowed(&mut sent), allowed(&mut sent_next)), (vec![], vec![1]));
        let mut other = own_tool_stage(0);
        other["approvalId"] = json!("a-2");
        assert!(host.allow("t", &other, "yes").is_some(), "another approval is still Sotto's");
        next.lost.store(true, Ordering::SeqCst);
        assert!(next.allow("t", &other, "yes").is_none(), "not from a host that is over");
        adapter.shared.records.lock().unwrap().get_mut("t").unwrap().muse_session_id = "s-2".into();
        assert!(host.allow("t", &other, "yes").is_none(), "nor for a session the thread has left");
        adapter.shared.records.lock().unwrap().clear();
        assert!(host.allow("t", &other, "yes").is_none());
    }

    /// What Muse's stream said since a read of its list began is newer than the list, an allow of Sotto's included: an earlier
    /// stage the list still holds is neither allowed nor shown, and takes nothing from the stage that was.
    #[tokio::test]
    async fn an_older_list_never_overwrites_a_newer_admitted_stage() {
        let (_dir, adapter, host, mut sent) = paper_thread();
        let read = ApprovalRead::begin(&adapter.shared, "t");
        host.present(&own_tool_stage(1), None);
        host.present(&own_tool_stage(0), Some(read.since));
        assert_eq!((allowed(&mut sent), stage_up(&adapter.shared)), (vec![1], None));
        assert_eq!(host.tools.admissions.lock().unwrap().admitted["a-1"], own_tool_stage(1));
        let mut shell = own_tool_stage(0);
        shell["subject"] = json!({ "kind": "shell", "command": "make" });
        host.present(&shell, Some(read.since));
        assert_eq!(stage_up(&adapter.shared), None);
        assert_eq!(host.tools.admissions.lock().unwrap().admitted["a-1"], own_tool_stage(1));
    }

    /// A forgotten thread's session is no longer its own before its record and marks go.
    #[tokio::test]
    async fn a_forgotten_threads_marks_go_last() {
        let (_dir, adapter, _host, _sent) = paper_thread();
        std::thread::scope(|scope| {
            let records = adapter.shared.records.lock().unwrap();
            scope.spawn(|| adapter.forget_thread("t"));
            until(|| adapter.shared.native_to_sotto.lock().unwrap().is_empty());
            assert!(records.contains_key("t"));
        });
        assert!(adapter.shared.records.lock().unwrap().is_empty());
    }

    /// An answer whose mark cannot be written is not sent, as Node sends none, and its card is the user's to answer again. A
    /// card goes up all the same when its mark cannot be written, and the approval is the user's for the rest of the run.
    #[tokio::test]
    async fn an_answer_whose_mark_cannot_be_saved_is_not_sent() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let server = servers(&frames(dir.path(), "session/start")[0]).unwrap().keys().next().unwrap().clone();
        // Nothing can be renamed over a folder.
        let records = dir.path().join(MUSE_THREADS_FILE);
        std::fs::remove_file(&records).unwrap();
        std::fs::create_dir(&records).unwrap();
        script(dir.path(), json!({ "rejectApprovalChoice": true }));
        act(dir.path(), &adapter, "t", json!({ "type": "tool-permission", "toolName": muse_tool_name(&server, "tell_watcher") })).await;
        let card = next_card(&mut events).await.expect("the card is shown all the same");
        script(dir.path(), json!({}));
        let stood = stands(&adapter, &card);
        assert_eq!(adapter.answer_request(deny(&card)).await.unwrap_err(), MUSE_ANSWER_UNSAVED);
        assert_eq!((stands(&adapter, &card), choices(dir.path())), (stood, vec!["yes".to_string()]), "Sotto's refused allow, and no answer after it");
        act(dir.path(), &adapter, "t", json!({ "type": "repeat-permission" })).await;
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
        assert_eq!(next_card(&mut events).await.unwrap()["text"], "rm -rf build");
        assert_eq!(choices(dir.path()), ["yes"], "and no allow");
        std::fs::remove_dir(&records).unwrap();
        adapter.answer_request(deny(&card)).await.unwrap();
        assert_eq!(choices(dir.path()), ["yes", "no"]);
        assert!(std::fs::read_to_string(&records).unwrap().contains(card["id"].as_str().unwrap()), "its mark is saved now");
        let _ = adapter.disconnect().await;
    }

    /// Two first sends at once open one session, so no record takes the place of one whose marks say what is the user's.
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
    /// Muse holds comes back, and the send that brought it back starts no turn, in Node's words. One a lost connection left
    /// up goes if Muse no longer holds it. A host that has the session open reads nothing, and one that cannot say takes no
    /// turn.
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
        assert_eq!(stands(&adapter, &card), Some(ApprovalAnswer::Open));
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
        assert_eq!(stands(&adapter, &second), Some(ApprovalAnswer::Open), "which has had no answer");
        assert_eq!(choices(dir.path()), ["yes"], "the choice for the first stage is not carried to the second");
        script(dir.path(), json!({ "rejectPendingList": true }));
        act(dir.path(), &adapter, "t", json!({ "type": "permission-update", "silent": true })).await;
        assert_eq!(adapter.answer_request(approve(&second)).await.unwrap_err(), MUSE_REQUEST_CHANGED);
        assert_eq!(stands(&adapter, &second), Some(ApprovalAnswer::Open));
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
            host.lost.store(true, Ordering::SeqCst);
            act(dir.path(), &adapter, "t", json!({ "type": "permission-read-release" })).await;
        };
        let (answered, ()) = tokio::join!(adapter.answer_request(approve(&card)), going);
        assert_eq!(answered.unwrap_err(), MUSE_NEXT_STAGE_UNREAD);
        assert_eq!(stands(&adapter, &card), Some(ApprovalAnswer::Unknown));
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
        adapter.shared.show_approval(&unknown_approval(&adapter, 0), None, None);
        let card = next_card(&mut events).await.unwrap();
        adapter.answer_request(approve(&card)).await.unwrap();
        assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(event, ProviderEvent::RequestCleared { request_id, .. } if request_id == card["id"].as_str().unwrap())));
        assert_eq!(stands(&adapter, &card), None);
        let _ = adapter.disconnect().await;
    }

    /// An ask for an earlier stage never takes the place of a later one's card.
    #[tokio::test]
    async fn an_earlier_stage_never_replaces_a_later_ones_card() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        adapter.shared.show_approval(&unknown_approval(&adapter, 1), None, None);
        let later = next_card(&mut events).await.unwrap();
        adapter.shared.show_approval(&unknown_approval(&adapter, 0), None, None);
        assert!(!std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(event, ProviderEvent::RequestOpened { .. } | ProviderEvent::RequestCleared { .. })));
        assert_eq!(stands(&adapter, &later), Some(ApprovalAnswer::Open));
        let _ = adapter.disconnect().await;
    }

    /// When Muse moved on before Sotto's allow reached it, what Muse holds now is read, and its current stage is admitted as
    /// any other of the thread's own tool.
    #[tokio::test]
    async fn a_stale_allow_reads_the_stage_muse_now_has() {
        let (dir, adapter) = fake(json!({ "suppressApproval": true }));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let server = servers(&frames(dir.path(), "session/start")[0]).unwrap().keys().next().unwrap().clone();
        act(dir.path(), &adapter, "t", json!({ "type": "tool-permission", "toolName": muse_tool_name(&server, "tell_watcher"), "stages": 2 })).await;
        let asked = held_approval(dir.path(), &adapter);
        act(dir.path(), &adapter, "t", json!({ "type": "permission-update", "silent": true })).await;
        let host = adapter.thread_procs.lock().await["t"].clone();
        host.present(&asked, None);
        let stages: Vec<Value> = frames_soon(dir.path(), "approval/decide", 2).await.iter().map(|frame| frame["params"]["requirementId"]["sourceIndex"].clone()).collect();
        assert_eq!(stages, [json!(0), json!(1)]);
        script(dir.path(), json!({}));
        act(dir.path(), &adapter, "t", json!({ "type": "permission", "text": "rm -rf build" })).await;
        assert_eq!(next_card(&mut events).await.unwrap()["text"], "rm -rf build", "no card for either stage");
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
        host.lost.store(true, Ordering::SeqCst);
        host.present(&unknown_approval(&adapter, 0), None);
        assert!(adapter.shared.requests.lock().unwrap().cards.is_empty());
        assert!(!std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(event, ProviderEvent::RequestOpened { .. })));
        let _ = adapter.disconnect().await;
    }

    /// A host that exits before answering Sotto's allow is no longer the thread's, so nothing is shown for its prompt.
    #[tokio::test]
    async fn an_admission_on_a_host_that_went_away_shows_nothing() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let server = servers(&frames(dir.path(), "session/start")[0]).unwrap().keys().next().unwrap().clone();
        std::fs::write(dir.path().join("script.json"), json!({ "exitOnApprovalDecide": true }).to_string()).unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "tool-permission", "toolName": muse_tool_name(&server, "tell_watcher") })).await;
        assert_eq!(frames_soon(dir.path(), "approval/decide", 1).await.len(), 1);
        let proc = adapter.thread_procs.lock().await["t"].clone();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !proc.tools.admissions.lock().unwrap().admitted.is_empty() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(proc.tools.admissions.lock().unwrap().admitted.is_empty(), "the admission was settled");
        while let Ok(event) = events.try_recv() {
            assert!(!matches!(event, ProviderEvent::RequestOpened { .. }), "no card for a host that is gone");
        }
        let _ = adapter.disconnect().await;
    }

    /// Forgetting a thread stops its host, which holds its servers' token, as Node's `forgetThread` stops its session, and
    /// lets go of the name its servers went by, its cards and everything kept for its moves.
    #[tokio::test]
    async fn forgetting_a_thread_stops_its_host() {
        let (dir, adapter) = fake(json!({}));
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let host = adapter.thread_procs.lock().await["t"].clone();
        adapter.shared.copied.lock().unwrap().insert("moved-off".into(), "t".into());
        adapter.shared.moves.lock().unwrap().insert("t".into(), watch::channel(false).1);
        adapter.shared.show_approval(&unknown_approval(&adapter, 0), None, None);
        adapter.forget_thread("t");
        assert!(!adapter.server_suffixes.lock().unwrap().contains_key("t"), "its servers' name is let go");
        assert!(adapter.shared.copied.lock().unwrap().is_empty() && adapter.shared.moves.lock().unwrap().is_empty(), "and its moves");
        assert!(adapter.shared.requests.lock().unwrap().cards.is_empty(), "and its cards");
        let deadline = Instant::now() + Duration::from_secs(10);
        while adapter.thread_procs.lock().await.contains_key("t") && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(!adapter.thread_procs.lock().await.contains_key("t"), "its host is no longer the thread's");
        assert!(host.gone.load(Ordering::SeqCst) && host.child.lock().unwrap().is_none(), "its host was stopped");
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

    /// When Muse will not copy the conversation, the failed turn says so and the thread stays on its session.
    #[tokio::test]
    async fn a_compacted_thread_muse_will_not_copy_stays_on_its_session() {
        let (dir, adapter, mut events, before) = left_by_an_earlier_run(true).await;
        std::fs::write(dir.path().join("script.json"), json!({ "compactedToolsBug": true, "rejectFork": true }).to_string()).unwrap();
        adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
        assert_eq!(failed_turn(&mut events).await, Some(json!(MUSE_TURN_FAILED)));
        move_ended(&adapter).await;
        assert_eq!(said_since(&mut events), [json!(MUSE_COPYING_CONVERSATION), json!(MUSE_COPY_FAILED)]);
        assert_eq!(adapter.shared.records.lock().unwrap()["t"].muse_session_id, before);
        let _ = adapter.disconnect().await;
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

    /// A host with no `session/read` serves the history to a resume of the session it already has open.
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
            adapter.configure_thread("t".into(), None, Some("approval-required".into()), None),
            move_to_copy(host, None, gate, 10_000)
        );
        configured.unwrap();
        let record = || adapter.shared.records.lock().unwrap()["t"].clone();
        let copy = record().muse_session_id;
        assert_ne!(copy, before);
        assert!(!frames(dir.path(), "session/setApprovalMode").iter().any(|set| set["params"]["mode"] == "promptUnmatched"), "the change waited for the move");
        assert_eq!((record().runtime_mode.as_deref(), record().extra[PENDING_MODE].as_str()), (Some("approval-required"), Some("approval-required")));
        adapter.send_message(sent("m-3", "approval-required")).await.unwrap();
        let of_copy: Vec<(String, Value)> = std::fs::read_to_string(dir.path().join("requests.jsonl"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|frame| frame["params"]["sessionId"] == json!(copy) && !frame["method"].as_str().unwrap().starts_with("fixture/"))
            .map(|frame| (frame["method"].as_str().unwrap().to_string(), frame["params"]["mode"].clone()))
            .collect();
        let expected = [("session/resume", json!(null)), ("approval/listPending", json!(null)), ("session/setModel", json!(null)), ("session/setApprovalMode", json!("promptUnmatched")), ("turn/start", json!(null))];
        assert_eq!(of_copy, expected.map(|(method, mode)| (method.to_string(), mode)));
        assert!(record().extra.get(PENDING_MODE).is_none());
        let sets = frames(dir.path(), "session/setApprovalMode").len();
        adapter.send_message(sent("m-4", "approval-required")).await.unwrap();
        assert_eq!(frames(dir.path(), "session/setApprovalMode").len(), sets, "once");
        let _ = adapter.disconnect().await;
    }

    /// A permission mode chosen while no host has the thread's session open, after a disconnect, an exit or a refused resume,
    /// is saved in both Node's fields, and the next open puts the session in it before any turn. Choosing the mode it already
    /// runs in saves nothing.
    #[tokio::test]
    async fn a_mode_chosen_with_no_host_is_set_before_the_next_turn() {
        for case in ["disconnected", "exited", "not opened"] {
            let (dir, adapter) = fake(json!({}));
            let (tx, mut events) = mpsc::unbounded_channel();
            *adapter.shared.events_tx.lock().unwrap() = Some(tx);
            let sent = |message: &str, mode: &str| SendMessageRequest { runtime_mode: Some(mode.into()), ..send("t", message, dir.path()) };
            adapter.configure_thread("t".into(), None, Some("auto".into()), None).await.unwrap();
            assert!(adapter.shared.records.lock().unwrap().is_empty(), "a thread with no session has nothing to save it on");
            adapter.send_message(sent("m-1", "full-access")).await.unwrap();
            act(dir.path(), &adapter, "t", json!({ "type": "complete", "text": "Reply" })).await;
            assert!(!events_until(&mut events, |event| matches!(event, ProviderEvent::TurnCompleted { .. })).await.is_empty());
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
            adapter.configure_thread("t".into(), None, Some("full-access".into()), None).await.unwrap();
            assert!(saved().get(PENDING_MODE).is_none());
            adapter.configure_thread("t".into(), None, Some("approval-required".into()), None).await.unwrap();
            assert_eq!((&saved()["runtimeMode"], &saved()[PENDING_MODE], &saved()["settingsConfirmed"]), (&json!("approval-required"), &json!("approval-required"), &json!(false)));
            assert!(frames(dir.path(), "session/setApprovalMode").is_empty());
            adapter.send_message(sent("m-2", "approval-required")).await.unwrap();
            let order: Vec<String> = std::fs::read_to_string(dir.path().join("requests.jsonl"))
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .filter(|frame| frame["method"] == "turn/start" || frame["method"] == "session/setApprovalMode")
                .map(|frame| frame["params"]["mode"].as_str().unwrap_or("turn").to_string())
                .collect();
            assert_eq!(order, ["turn", "promptUnmatched", "turn"], "{case}");
            assert!(saved().get(PENDING_MODE).is_none());
            let _ = adapter.disconnect().await;
        }
    }

    /// A mode the user chose while a send was opening the session is newer than the one the send carries, so the send does
    /// not put the session back in that.
    #[tokio::test]
    async fn a_send_never_puts_back_a_mode_the_user_has_changed() {
        let (dir, adapter) = fake(json!({}));
        let sent = |message: &str, model: &str| SendMessageRequest { runtime_mode: Some("full-access".into()), model_id: Some(model.into()), ..send("t", message, dir.path()) };
        adapter.send_message(sent("m-1", "fixture-model")).await.unwrap();
        act(dir.path(), &adapter, "t", json!({ "type": "complete", "text": "Reply" })).await;
        // The send waits for the model it names, which Muse takes only once the mode has changed.
        script(dir.path(), json!({ "parkSetModel": "another-model" }));
        let narrowing = async {
            assert_eq!(frames_soon(dir.path(), "session/setModel", 1).await.len(), 1);
            adapter.configure_thread("t".into(), None, Some("approval-required".into()), None).await.unwrap();
            act(dir.path(), &adapter, "t", json!({ "type": "release-set-model" })).await;
        };
        let (done, ()) = tokio::join!(adapter.send_message(sent("m-2", "another-model")), narrowing);
        done.unwrap();
        let modes: Vec<Value> = frames(dir.path(), "session/setApprovalMode").iter().map(|set| set["params"]["mode"].clone()).collect();
        assert_eq!(modes, ["promptUnmatched"]);
        let _ = adapter.disconnect().await;
    }

    /// Each of Sotto's modes is the mode Node asks Muse for, at a session's start and on a live one, and the fake, as real
    /// Muse is taken to, refuses one it does not have.
    #[tokio::test]
    async fn each_permission_mode_is_the_one_node_asks_for() {
        for (mode, asked) in [("approval-required", "promptUnmatched"), ("auto", "onRequest"), ("full-access", "allowAll")] {
            let (dir, adapter) = fake(json!({}));
            adapter.send_message(SendMessageRequest { runtime_mode: Some(mode.into()), ..send("t", "m-1", dir.path()) }).await.unwrap();
            assert_eq!(frames(dir.path(), "session/start")[0]["params"]["approvalMode"], asked);
            for other in ["full-access", "approval-required", mode] {
                adapter.configure_thread("t".into(), None, Some(other.into()), None).await.unwrap();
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
        script(dir.path(), json!({ "ceiling": true }));
        for message in ["m-3", "m-4"] {
            assert_eq!(adapter.send_message(sent(message)).await.unwrap_err(), "Refused by the fixture ceiling");
        }
        assert_eq!(frames(dir.path(), "turn/start").len(), 2, "both before the move");
        script(dir.path(), json!({}));
        adapter.send_message(sent("m-5")).await.unwrap();
        assert_eq!(frames(dir.path(), "turn/start").len(), 3);
        let _ = adapter.disconnect().await;
    }

    /// Muse taking a mode for the session a move leaves says nothing of the copy.
    #[tokio::test]
    async fn a_mode_taken_by_the_session_a_move_left_is_not_the_copys() {
        let (dir, adapter) = fake(json!({}));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let host = adapter.thread_procs.lock().await["t"].clone();
        let session = adapter.shared.records.lock().unwrap()["t"].muse_session_id.clone();
        let moved = async {
            let mut records = adapter.shared.records.lock().unwrap();
            let record = records.get_mut("t").unwrap();
            record.muse_session_id = "copy".into();
            record.extra.insert(PENDING_MODE.into(), json!("approval-required"));
        };
        let (set, ()) = tokio::join!(adapter.set_mode(&host, "t", &session, "full-access"), moved);
        set.unwrap();
        let record = adapter.shared.records.lock().unwrap()["t"].clone();
        assert_eq!((record.runtime_mode.as_deref(), record.extra[PENDING_MODE].as_str()), (Some("approval-required"), Some("approval-required")));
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
            adapter.shared.handle_notification("turn/completed", ended);
            assert_eq!(failed_turn(&mut events).await, Some(json!(said)));
            turn = "turn-2".into();
            adapter.shared.handle_notification("turn/started", json!({ "sessionId": session, "turnId": turn }));
        }
        let ended = json!({ "sessionId": session, "turnId": turn, "terminal": "completed" });
        adapter.shared.handle_notification("turn/completed", ended);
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
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let server = servers(&frames(dir.path(), "session/start")[0]).unwrap().keys().next().unwrap().clone();
        act(dir.path(), &adapter, "t", json!({ "type": "tool-permission", "toolName": muse_tool_name(&server, "tell_watcher") })).await;
        assert_eq!(frames_soon(dir.path(), "approval/decide", 1).await.len(), 1, "admitted");
        for action in [json!({ "type": "permission", "text": "rm -rf build" }), json!({ "type": "question", "text": "Which one?" })] {
            act(dir.path(), &adapter, "t", action).await;
            let card = next_card(&mut events).await.unwrap();
            adapter.answer_request(deny(&card)).await.unwrap();
        }
        adapter.send_message(send("t", "m-2", dir.path())).await.unwrap();
        adapter.interrupt("t".into()).await.unwrap();
        assert!(!events_until(&mut events, |event| matches!(event, ProviderEvent::TurnCompleted { .. })).await.is_empty());
        adapter.compact("t".into()).await.unwrap();
        adapter.configure_thread("t".into(), Some("another-model".into()), Some("auto".into()), None).await.unwrap();
        adapter.disconnect().await.unwrap();
        // A new host resumes the session, and the send puts its model and mode back.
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
            ("approval/decide", 2),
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

    /// When Muse refuses the allow Sotto sent, the prompt is shown after all.
    #[tokio::test]
    async fn an_admission_muse_refuses_is_shown_to_the_user() {
        let (dir, adapter) = fake(json!({}));
        let (tx, mut events) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.use_thread_tools(one_thread("t"));
        adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
        let server = servers(&frames(dir.path(), "session/start")[0]).unwrap().keys().next().unwrap().clone();
        std::fs::write(dir.path().join("script.json"), json!({ "rejectApprovalChoice": true }).to_string()).unwrap();
        let tool = muse_tool_name(&server, "tell_watcher");
        act(dir.path(), &adapter, "t", json!({ "type": "tool-permission", "toolName": tool })).await;
        assert_eq!(next_card(&mut events).await.unwrap()["text"], json!(tool));
        assert_eq!(frames(dir.path(), "approval/decide").len(), 1);
        let _ = adapter.disconnect().await;
    }
}
