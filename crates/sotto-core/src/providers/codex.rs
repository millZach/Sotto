use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use crate::provider::{
    AnswerRequestInput, BoxFuture, ProviderAdapter, ProviderEvent, SendMessageAck,
    SendMessageRequest, SessionMode, ThreadForkRequest, ThreadForkResult,
};
use crate::stores::StoredMessage;
use crate::thread_starts::FORKED_THREAD_SOURCE_MISSING;
use crate::thread_tools::{ScopedServer, ThreadTools};
use crate::watcher_host::runtime_mode_rank;
use crate::workspace::{
    now_iso, parse_public_provider_entity_id, public_provider_entity_id,
    AgentCapabilities, AgentModel, AgentProviderStatus, ClientUpdateRow,
};

pub const CODEX_THREADS_FILE: &str = "codex-threads.json";

/// What a send says when Codex did not confirm the settings its turn would run in: Node's `SettingsUnconfirmed`, with what
/// became of the message.
const SETTINGS_UNCONFIRMED: &str = "Codex did not confirm this thread’s settings. Nothing was sent. Choose the thread settings again before sending.";
/// What a send says when its session could not be started or resumed, as Node's `SessionUnavailable` does.
const SESSION_UNAVAILABLE: &str = "Codex could not start this thread’s session. Nothing was sent. Try again, or reconnect Codex.";
/// What a send and a settings change say when Codex no longer has the session, in Node's words.
const SESSION_MISSING: &str = "Codex could not find this thread’s saved session. Create a new thread to continue.";
/// What a message to a running turn says when the turn runs in another permission mode than it would be sent in.
const TURN_IN_ANOTHER_MODE: &str = "This turn does not run in the thread’s permission mode, so your message was not sent. Send it again when the turn ends.";
/// What a settings change says when Codex did not confirm it.
const CHANGE_UNCONFIRMED: &str = "Codex did not confirm this change, so this thread keeps the settings it shows. Its conversation is kept, but a command it left running may have stopped. Choose the settings again to retry.";
/// What a change that names no permission mode says where Node left one of the mode unconfirmed.
const MODE_FIRST: &str = "Codex did not confirm this thread’s permission mode, so nothing was changed. Choose the permission mode first.";
/// What a settings change says under a turn or an open request, in Node's words.
const CHANGE_WHILE_BUSY: &str = "Wait for the thread and resolve pending requests before changing settings.";

#[derive(Debug, Clone)]
pub struct CodexAdapterConfig {
    pub data_directory: PathBuf,
    pub executable: String,
    /// Node's `options.args`: what a test launch puts before everything else, a session's arguments and a side call's
    /// `exec` alike. A native launch has none.
    pub prefix_args: Vec<String>,
    /// A session's own arguments, after `prefix_args`.
    pub args: Vec<String>,
    pub codex_home: Option<PathBuf>,
    pub request_timeout_ms: u64,
    pub use_cli_lookup: bool,
    /// How long a side call has (Node's `SIDE_WRITING_TIMEOUT_MS`); a test shortens it.
    pub side_writing_deadline: Duration,
}

impl CodexAdapterConfig {
    pub fn native(data_directory: PathBuf) -> Self {
        Self {
            data_directory,
            executable: "codex".into(),
            prefix_args: Vec::new(),
            args: vec!["app-server".into(), "--stdio".into()],
            codex_home: None,
            request_timeout_ms: 30_000,
            use_cli_lookup: true,
            side_writing_deadline: crate::side_writing::SIDE_WRITING_DEADLINE,
        }
    }

    pub fn fake(data_directory: PathBuf, fake_script: PathBuf) -> Self {
        let codex_home = data_directory.join("home");
        Self {
            data_directory: data_directory.clone(),
            executable: std::env::var("SOTTO_NODE_BIN").unwrap_or_else(|_| "node".into()),
            prefix_args: vec![
                fake_script.to_string_lossy().into_owned(),
                data_directory.to_string_lossy().into_owned(),
            ],
            args: Vec::new(),
            codex_home: Some(codex_home),
            request_timeout_ms: 2_000,
            use_cli_lookup: false,
            side_writing_deadline: crate::side_writing::SIDE_WRITING_DEADLINE,
        }
    }

    /// The user's Codex as the CLI lookup finds it, or the configured client when no lookup is made; `None` when the
    /// lookup finds none. The configured leading arguments are the caller's to add.
    fn launch(&self) -> Option<CodexLaunch> {
        let cli = if self.use_cli_lookup {
            let options = crate::cli_lookup::CliLookupOptions::from_process_env();
            crate::cli_lookup::resolve_provider_cli("codex", &self.data_directory, &options)?
        } else {
            crate::cli_lookup::ResolvedCli { executable: PathBuf::from(&self.executable), prefix_args: Vec::new(), augmented_path: String::new() }
        };
        Some(CodexLaunch { cli, codex_home: self.codex_home() })
    }

    /// Node's `codexHome()`: the configured folder, else `CODEX_HOME` as the host was given it, else `~/.codex`.
    fn codex_home(&self) -> Option<std::ffi::OsString> {
        if let Some(home) = &self.codex_home {
            return Some(home.clone().into_os_string());
        }
        std::env::var_os("CODEX_HOME").or_else(|| Some(crate::cli_lookup::CliLookupOptions::from_process_env().home?.join(".codex").into_os_string()))
    }
}

/// Node's `nativeEnvironment` (`src/main/agents/subscriptionCodex.ts`), lowercase: the native login discovery, OS and
/// keychain access and system proxy a Codex process keeps, never an API key, a provider endpoint override or
/// `NODE_OPTIONS`.
pub(crate) const NATIVE_ENVIRONMENT_KEYS: &[&str] = &[
    "path", "systemroot", "windir", "comspec", "home", "user", "logname", "username", "userprofile", "homedrive", "homepath",
    "appdata", "localappdata", "programdata", "temp", "tmp", "tmpdir", "codex_home", "http_proxy", "https_proxy", "all_proxy",
    "no_proxy", "ssl_cert_file", "ssl_cert_dir", "lang", "lc_all",
];

/// How the user's Codex starts: the client the lookup found and the Codex home it works in.
pub(crate) struct CodexLaunch {
    cli: crate::cli_lookup::ResolvedCli,
    codex_home: Option<std::ffi::OsString>,
}

impl CodexLaunch {
    /// The user's Codex with its own leading arguments, on the environment Node gives every Codex process Sotto starts,
    /// a thread's app-server and its side call alike: the allow-list above, `CODEX_HOME` as Node's `codexHome()` reads
    /// it, and the PATH the lookup found the client on (Node's `withCliPath`).
    pub(crate) fn command(&self) -> Command {
        let mut command = Command::new(&self.cli.executable);
        command.args(&self.cli.prefix_args);
        super::side_process::keep_only_environment(&mut command, NATIVE_ENVIRONMENT_KEYS);
        if let Some(home) = &self.codex_home {
            command.env("CODEX_HOME", home);
        }
        self.cli.apply_tokio(&mut command);
        command
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexThreadRecord {
    codex_thread_id: String,
    #[serde(default)]
    cwd: String,
    /// Node's `modelId`; `model` is what earlier Rust builds wrote.
    #[serde(alias = "model", skip_serializing_if = "Option::is_none")]
    model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    runtime_mode: Option<String>,
    /// Every field Node's record has that this one does not model, kept as they were so a rollback to Node finds its
    /// record whole (ADR-0214).
    #[serde(default, flatten)]
    extra: Map<String, Value>,
}

#[derive(Debug, Clone)]
struct InboundCodexRequest {
    raw_id: Value,
    method: String,
    sotto_thread_id: String,
    params: Value,
    stdin_tx: mpsc::UnboundedSender<String>,
}

type PendingRpcMap = Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value, String>>>>>;

/// What a thread's session is loaded in. Codex takes none of it from a `thread/resume` of a session it has loaded, so one
/// that differs is loaded again on a new app-server.
#[derive(Debug, Clone, PartialEq)]
struct SessionSettings {
    model: String,
    effort: String,
    mode: String,
    instructions: Option<String>,
}

const EXITED: &str = "Codex exited before answering.";
const NOT_RUNNING: &str = "Codex process is not running.";

/// Whether a call's error is that Codex never answered it, rather than Codex's own refusal.
fn unanswered(err: &str) -> bool {
    err.starts_with("timeout:") || [EXITED, NOT_RUNNING].contains(&err)
}

/// Whether an app-server runs, and for a thread's own, the thread it runs.
struct Life {
    owner: Option<(Arc<CodexSharedState>, String)>,
    /// Held while what the app-server says is taken and while its end is handled, so nothing of it is taken after its end,
    /// and nobody sees it ended, and starts another, while its requests and turn are still the thread's.
    alive: Mutex<bool>,
}

impl Life {
    /// Handles the app-server's end, once.
    fn end(&self) {
        let mut alive = self.alive.lock().unwrap();
        if std::mem::take(&mut *alive) {
            if let Some((shared, thread_id)) = &self.owner {
                shared.handle_thread_process_exit(thread_id);
            }
        }
    }
}

struct RpcProcess {
    /// What the thread's session was loaded in here, once Codex confirmed its permission mode.
    session: Mutex<Option<SessionSettings>>,
    life: Arc<Life>,
    /// Holds its stdin.
    writer: tokio::task::AbortHandle,
    stdin_tx: mpsc::UnboundedSender<String>,
    pending_outbound: PendingRpcMap,
    next_id: AtomicI64,
    client_revision: std::sync::atomic::AtomicU64,
    child: Mutex<Option<Child>>,
}

impl RpcProcess {
    fn is_alive(&self) -> bool {
        *self.life.alive.lock().unwrap()
    }

    fn spawn(
        config: &CodexAdapterConfig,
        shared: Arc<CodexSharedState>,
        owner_thread_id: Option<String>,
    ) -> Result<Arc<Self>, String> {
        let launch = config
            .launch()
            .ok_or_else(|| "Install Codex and sign in before connecting this provider.".to_string())?;
        if let Some(ref home) = config.codex_home {
            let _ = fs::create_dir_all(home);
        }
        let mut cmd = launch.command();
        cmd.args(&config.prefix_args)
            .args(&config.args)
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
            .map_err(|_| "Could not start Codex. Check its installation and try again.".to_string())?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Codex stdin unavailable.".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Codex stdout unavailable.".to_string())?;

        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        let writer = tokio::spawn(async move {
            while let Some(line) = stdin_rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if stdin.write_all(b"\n").await.is_err() {
                    break;
                }
                let _ = stdin.flush().await;
            }
        })
        .abort_handle();

        let server_id = Uuid::new_v4().to_string();
        let pending_outbound: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
        let life = Arc::new(Life { owner: owner_thread_id.map(|thread_id| (Arc::clone(&shared), thread_id)), alive: Mutex::new(true) });

        let reader_pending = Arc::clone(&pending_outbound);
        let reader_server_id = server_id.clone();
        let reader_stdin_tx = stdin_tx.clone();
        let reader_shared = shared;
        let reader_life = Arc::clone(&life);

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
                let alive = reader_life.alive.lock().unwrap();
                if !*alive {
                    // It was let go, and another may run its thread by now.
                    continue;
                }
                let has_method = val.get("method").and_then(Value::as_str).is_some();
                let has_id = val.get("id").is_some();

                if !has_method && has_id {
                    // Response to our outbound JSON-RPC request.
                    if let Some(id_num) = val.get("id").and_then(Value::as_i64) {
                        if let Some(tx) = reader_pending.lock().unwrap().remove(&id_num) {
                            if let Some(err) = val.get("error") {
                                let msg = err
                                    .get("message")
                                    .and_then(Value::as_str)
                                    .unwrap_or("Codex rejected the request.")
                                    .to_string();
                                let _ = tx.send(Err(msg));
                            } else {
                                let result = val.get("result").cloned().unwrap_or(Value::Null);
                                let _ = tx.send(Ok(result));
                            }
                        }
                    }
                } else if has_method && has_id {
                    // Server-to-client JSON-RPC request (permission / question / elicitation).
                    let method = val["method"].as_str().unwrap_or("").to_string();
                    let raw_id = val["id"].clone();
                    let params = val.get("params").cloned().unwrap_or(Value::Null);
                    reader_shared.handle_server_request(
                        &reader_server_id,
                        raw_id,
                        &method,
                        params,
                        reader_stdin_tx.clone(),
                    );
                } else if has_method {
                    // Notification from Codex.
                    let method = val["method"].as_str().unwrap_or("");
                    let params = val.get("params").cloned().unwrap_or(Value::Null);
                    reader_shared.handle_notification(method, params);
                }
            }

            // Clear its requests and fail its turn before its callers wake, since one may try again on another app-server.
            reader_life.end();
            let drained: Vec<_> = reader_pending.lock().unwrap().drain().collect();
            for (_, tx) in drained {
                let _ = tx.send(Err(EXITED.into()));
            }
        });

        Ok(Arc::new(Self {
            session: Mutex::new(None),
            life,
            writer,
            stdin_tx,
            pending_outbound,
            next_id: AtomicI64::new(1),
            client_revision: std::sync::atomic::AtomicU64::new(0),
            child: Mutex::new(Some(child)),
        }))
    }

    async fn call(&self, method: &str, params: Value, timeout_ms: u64) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending_outbound.lock().unwrap().insert(id, tx);

        let payload = json!({
            "id": id,
            "method": method,
            "params": params,
        });
        let encoded = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        if self.stdin_tx.send(encoded).is_err() {
            self.pending_outbound.lock().unwrap().remove(&id);
            return Err(NOT_RUNNING.into());
        }

        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(EXITED.into()),
            Err(_) => {
                // Keep entry absent so late response is silently ignored, or handle timeout.
                self.pending_outbound.lock().unwrap().remove(&id);
                Err(format!("timeout:{method}"))
            }
        }
    }

    fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let payload = json!({
            "method": method,
            "params": params,
        });
        let encoded = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        self.stdin_tx
            .send(encoded)
            .map_err(|_| NOT_RUNNING.to_string())
    }

    async fn initialize(&self, timeout_ms: u64) -> Result<Value, String> {
        let res = self
            .call(
                "initialize",
                json!({
                    "clientInfo": {
                        "name": "sotto",
                        "title": "Sotto",
                        "version": env!("CARGO_PKG_VERSION"),
                    }
                }),
                timeout_ms,
            )
            .await?;
        self.notify("initialized", json!({}))?;
        Ok(res)
    }

    async fn shutdown(&self) {
        self.life.end();
        // A launcher, as npm's `codex` is, is all the kill below ends. Codex itself goes once its input closes.
        self.writer.abort();
        let child = self.child.lock().unwrap().take();
        if let Some(mut c) = child {
            let _ = c.kill().await;
        }
    }

    /// Shuts down an old control process once any in-flight RPC calls finish (`endServer(previous, 'whenIdle')`,
    /// `codex.ts:993`), bounded by `grace` so a wedged process never leaks forever.
    async fn shutdown_when_idle(self: Arc<Self>, grace: Duration) {
        let deadline = tokio::time::Instant::now() + grace;
        while self.is_alive()
            && !self.pending_outbound.lock().unwrap().is_empty()
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        self.shutdown().await;
    }
}

struct CodexSharedState {
    data_directory: PathBuf,
    events_tx: Mutex<Option<mpsc::UnboundedSender<ProviderEvent>>>,
    status: Mutex<AgentProviderStatus>,
    models: Mutex<Vec<AgentModel>>,
    client_update: Mutex<Option<ClientUpdateRow>>,
    /// Sotto thread ID -> saved Codex thread record.
    records: Mutex<HashMap<String, CodexThreadRecord>>,
    /// Codex native thread ID -> Sotto thread ID.
    native_to_sotto: Mutex<HashMap<String, String>>,
    /// Sotto thread ID -> active Codex turn ID.
    active_turns: Mutex<HashMap<String, String>>,
    /// Sotto thread ID -> the Codex turn that last ended there. A turn can end before its `turn/start` answer is read, and
    /// that late answer must not make it the thread's active turn again, or the next prompt goes as a steer of a turn
    /// that is over and Codex refuses it.
    ended_turns: Mutex<HashMap<String, String>>,
    /// Sotto thread ID -> last user message ID for `afterMessageId` on turns.
    last_user_message_id: Mutex<HashMap<String, String>>,
    /// Sotto thread ID -> active turn activity JSON so completion preserves id/startedAt.
    turn_activities: Mutex<HashMap<String, Value>>,
    /// Codex item ID -> (Sotto message ID, accumulated text, added_to_store).
    streaming_items: Mutex<HashMap<String, (String, String, bool)>>,
    /// Request ID (`rpc:<serverId>:<rawId>`) -> inbound request awaiting user answer.
    pending_requests: Mutex<HashMap<String, InboundCodexRequest>>,
    /// Sotto thread ID -> bounded FIFO of `(message_id, native_turn_id)` observed in this session (for `fork_thread`).
    message_turns: Mutex<HashMap<String, std::collections::VecDeque<(String, String)>>>,
    /// (Sotto thread ID, native Codex turn ID) pairs that have reached a terminal status.
    terminal_turns: Mutex<std::collections::HashSet<(String, String)>>,
}

const MAX_CODEX_MESSAGE_TURNS_PER_THREAD: usize = 256;

impl CodexSharedState {
    fn record_message_turn(&self, thread_id: &str, msg_id: &str, turn_id: &str) {
        if msg_id.is_empty() || turn_id.is_empty() {
            return;
        }
        let mut map = self.message_turns.lock().unwrap();
        let queue = map.entry(thread_id.to_string()).or_default();
        if let Some(existing) = queue.iter_mut().find(|(m, _)| m == msg_id) {
            existing.1 = turn_id.to_string();
            return;
        }
        if queue.len() >= MAX_CODEX_MESSAGE_TURNS_PER_THREAD {
            queue.pop_front();
        }
        queue.push_back((msg_id.to_string(), turn_id.to_string()));
    }

    fn lookup_message_turn(&self, thread_id: &str, msg_id: &str) -> Option<String> {
        self.message_turns
            .lock()
            .unwrap()
            .get(thread_id)
            .and_then(|q| q.iter().rev().find(|(m, _)| m == msg_id).map(|(_, t)| t.clone()))
    }

    /// Persists `(msg_id, native_item_id) -> turn_id` into `codex-threads.json`'s `messageIdentities`
    /// matching Node's `codexTurnIdentitySchema` (`src/main/agents/providers/codex/codexMessageIdentity.ts:5-11`)
    /// so both Rust forks after host restart and Node cross-engine rollbacks (ADR-0214) read it cleanly.
    fn record_message_identities(
        &self,
        thread_id: &str,
        entries: &[(&str, &str, &str, &str, &str, &str)],
    ) {
        use sha2::{Digest, Sha256};
        if entries.is_empty() {
            return;
        }
        let mut changed = false;
        {
            let mut records = self.records.lock().unwrap();
            let Some(rec) = records.get_mut(thread_id) else {
                return;
            };
            let arr = rec
                .extra
                .entry("messageIdentities".to_string())
                .or_insert_with(|| Value::Array(Vec::new()));
            if !arr.is_array() {
                *arr = Value::Array(Vec::new());
            }
            let Some(list) = arr.as_array_mut() else {
                return;
            };
            for &(turn_id, msg_id, native_id, role, text, created_at) in entries {
                if turn_id.is_empty() || msg_id.is_empty() {
                    continue;
                }
                let role_norm = if role == "user" { "user" } else { "assistant" };
                let turn_entry = if let Some(found) = list
                    .iter_mut()
                    .find(|item| item.get("turnId").and_then(Value::as_str) == Some(turn_id))
                {
                    found
                } else {
                    list.push(json!({
                        "turnId": turn_id,
                        "ordered": true,
                        "sealed": false,
                        "messages": [],
                    }));
                    list.last_mut().unwrap()
                };
                let msgs = turn_entry
                    .as_object_mut()
                    .and_then(|o| o.get_mut("messages"))
                    .and_then(Value::as_array_mut);
                if let Some(msgs) = msgs {
                    if let Some(existing) = msgs
                        .iter_mut()
                        .find(|m| m.get("id").and_then(Value::as_str) == Some(msg_id))
                    {
                        if !native_id.is_empty() {
                            if let Some(nids) = existing
                                .as_object_mut()
                                .and_then(|o| o.get_mut("nativeIds"))
                                .and_then(Value::as_array_mut)
                            {
                                if !nids.iter().any(|v| v.as_str() == Some(native_id)) {
                                    nids.push(Value::String(native_id.to_string()));
                                    changed = true;
                                }
                            }
                        }
                    } else {
                        let native_ids: Vec<Value> = if native_id.is_empty() {
                            Vec::new()
                        } else {
                            vec![Value::String(native_id.to_string())]
                        };
                        let text_digest = format!("{:x}", Sha256::digest(text.as_bytes()));
                        msgs.push(json!({
                            "id": msg_id,
                            "nativeIds": native_ids,
                            "role": role_norm,
                            "digest": text_digest,
                            "createdAt": created_at,
                            "complete": true,
                        }));
                        changed = true;
                    }
                }
            }
        }
        if changed {
            self.save_records();
        }
    }
    /// The turn a prompt's answer names becomes the thread's active turn, unless it has already ended.
    fn turn_acknowledged(&self, thread_id: &str, turn_id: &str) {
        if self.ended_turns.lock().unwrap().get(thread_id).map(String::as_str) == Some(turn_id) {
            return;
        }
        self.active_turns.lock().unwrap().insert(thread_id.to_string(), turn_id.to_string());
    }

    fn new(data_directory: PathBuf) -> Self {
        let records = load_codex_records(&data_directory);
        let mut native_to_sotto = HashMap::new();
        for (sotto_id, rec) in &records {
            native_to_sotto.insert(rec.codex_thread_id.clone(), sotto_id.clone());
        }
        Self {
            data_directory,
            events_tx: Mutex::new(None),
            status: Mutex::new(AgentProviderStatus {
                id: "codex".into(),
                name: "Codex".into(),
                connection: "disconnected".into(),
                version: String::new(),
                capabilities: codex_capabilities(),
                error: None,
            }),
            models: Mutex::new(Vec::new()),
            client_update: Mutex::new(None),
            records: Mutex::new(records),
            native_to_sotto: Mutex::new(native_to_sotto),
            active_turns: Mutex::new(HashMap::new()),
            ended_turns: Mutex::new(HashMap::new()),
            last_user_message_id: Mutex::new(HashMap::new()),
            turn_activities: Mutex::new(HashMap::new()),
            streaming_items: Mutex::new(HashMap::new()),
            pending_requests: Mutex::new(HashMap::new()),
            message_turns: Mutex::new(HashMap::new()),
            terminal_turns: Mutex::new(std::collections::HashSet::new()),
        }
    }

    fn emit(&self, ev: ProviderEvent) {
        if let Some(tx) = self.events_tx.lock().unwrap().as_ref() {
            let _ = tx.send(ev);
        }
    }

    fn save_records(&self) {
        // Held while the file is written, so a record `forget_thread` let go is never written back from an earlier copy.
        let snapshot = self.records.lock().unwrap();
        let path = self.data_directory.join(CODEX_THREADS_FILE);
        crate::providers::save_thread_records(&path, &*snapshot, crate::providers::parse_serde_record::<CodexThreadRecord>, crate::providers::encode_serde_record);
    }

    /// Saves a change of settings Codex confirmed here, which replaces the whole of one Node left unconfirmed, as Node's
    /// `configure-thread` has it.
    fn settle(&self, thread_id: &str, settings: &SessionSettings) {
        let mut records = self.records.lock().unwrap();
        let Some(record) = records.get_mut(thread_id) else { return };
        let before = (record.model_id.clone(), record.reasoning_effort.clone(), record.runtime_mode.clone(), record.extra.contains_key(PENDING_SETTINGS));
        record.model_id = Some(settings.model.clone());
        record.reasoning_effort = Some(settings.effort.clone());
        record.runtime_mode = Some(settings.mode.clone());
        record.extra.remove(PENDING_SETTINGS);
        if before != (record.model_id.clone(), record.reasoning_effort.clone(), record.runtime_mode.clone(), false) {
            drop(records);
            self.save_records();
        }
    }

    fn resolve_sotto_thread(&self, native_thread_id: &str) -> Option<String> {
        self.native_to_sotto
            .lock()
            .unwrap()
            .get(native_thread_id)
            .cloned()
    }

    fn handle_notification(&self, method: &str, params: Value) {
        let native_tid = params
            .get("threadId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let Some(sotto_tid) = self.resolve_sotto_thread(native_tid) else {
            return;
        };

        match method {
            "turn/started" => {
                let turn_id = params
                    .get("turn")
                    .and_then(|t| t.get("id"))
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
                let after_message_id = self
                    .last_user_message_id
                    .lock()
                    .unwrap()
                    .get(&sotto_tid)
                    .cloned();
                let act_id = codex_activity_id(native_tid, &turn_id);
                let mut act = json!({
                    "id": act_id,
                    "kind": "turn",
                    "sequence": 0,
                    "startedAt": now_iso(),
                    "status": "running",
                    "timingSource": "provider",
                    "title": "Working",
                    "turnId": turn_id,
                });
                if let Some(ref after) = after_message_id {
                    act.as_object_mut()
                        .unwrap()
                        .insert("afterMessageId".into(), Value::String(after.clone()));
                }
                self.turn_activities
                    .lock()
                    .unwrap()
                    .insert(sotto_tid.clone(), act.clone());
                self.emit(ProviderEvent::TurnStarted {
                    thread_id: sotto_tid,
                    turn_id,
                    after_message_id,
                    activity: act,
                });
            }
            "item/started" => {
                let Some(item) = params.get("item") else {
                    return;
                };
                let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
                let item_id = item.get("id").and_then(Value::as_str).unwrap_or("");
                if item_id.is_empty() {
                    return;
                }
                match item_type {
                    "agentMessage" => {
                        let initial = item.get("text").and_then(Value::as_str).unwrap_or("");
                        let msg_id = Uuid::new_v4().to_string();
                        if let Some(turn_id) = params.get("turnId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            self.record_message_turn(&sotto_tid, &msg_id, turn_id);
                        }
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
                    "commandExecution" => {
                        let command = item
                            .get("command")
                            .and_then(Value::as_str)
                            .unwrap_or("command");
                        let turn_id = params.get("turnId").and_then(Value::as_str).unwrap_or("");
                        let act = json!({
                            "id": codex_activity_id(native_tid, item_id),
                            "kind": "command",
                            "title": command,
                            "command": command,
                            "status": "running",
                            "turnId": turn_id,
                            "startedAt": now_iso(),
                        });
                        self.emit(ProviderEvent::ActivityUpserted {
                            thread_id: sotto_tid,
                            activity: act,
                        });
                    }
                    "fileChange" => {
                        let turn_id = params.get("turnId").and_then(Value::as_str).unwrap_or("");
                        let act = json!({
                            "id": codex_activity_id(native_tid, item_id),
                            "kind": "file-change",
                            "title": "Editing files",
                            "status": "running",
                            "turnId": turn_id,
                            "startedAt": now_iso(),
                        });
                        self.emit(ProviderEvent::ActivityUpserted {
                            thread_id: sotto_tid,
                            activity: act,
                        });
                    }
                    _ => {}
                }
            }
            "item/agentMessage/delta" => {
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
                let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
                let item_id = item.get("id").and_then(Value::as_str).unwrap_or("");
                if item_id.is_empty() {
                    return;
                }
                match item_type {
                    "agentMessage" => {
                        let final_text = item.get("text").and_then(Value::as_str).unwrap_or("");
                        let prev = self.streaming_items.lock().unwrap().remove(item_id);
                        let (msg_id, was_added) = match prev {
                            Some((id, _, added)) => (id, added),
                            None => (Uuid::new_v4().to_string(), false),
                        };
                        let created_at = now_iso();
                        if let Some(turn_id) = params.get("turnId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            self.record_message_turn(&sotto_tid, &msg_id, turn_id);
                            self.record_message_identities(
                                &sotto_tid,
                                &[(turn_id, &msg_id, item_id, "assistant", final_text, &created_at)],
                            );
                        }
                        let msg = StoredMessage {
                            id: msg_id,
                            role: "assistant".into(),
                            text: final_text.to_string(),
                            created_at,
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
                    "commandExecution" => {
                        let command = item
                            .get("command")
                            .and_then(Value::as_str)
                            .unwrap_or("command");
                        let turn_id = params.get("turnId").and_then(Value::as_str).unwrap_or("");
                        let act = json!({
                            "id": codex_activity_id(native_tid, item_id),
                            "kind": "command",
                            "title": command,
                            "command": command,
                            "status": "completed",
                            "turnId": turn_id,
                            "completedAt": now_iso(),
                        });
                        self.emit(ProviderEvent::ActivityUpserted {
                            thread_id: sotto_tid,
                            activity: act,
                        });
                    }
                    "fileChange" => {
                        let turn_id = params.get("turnId").and_then(Value::as_str).unwrap_or("");
                        let act = json!({
                            "id": codex_activity_id(native_tid, item_id),
                            "kind": "file-change",
                            "title": "Edited files",
                            "status": "completed",
                            "turnId": turn_id,
                            "completedAt": now_iso(),
                        });
                        self.emit(ProviderEvent::ActivityUpserted {
                            thread_id: sotto_tid,
                            activity: act,
                        });
                    }
                    _ => {}
                }
            }
            "turn/completed" => {
                let turn = params.get("turn").cloned().unwrap_or(Value::Null);
                let turn_id = turn
                    .get("id")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .or_else(|| self.active_turns.lock().unwrap().get(&sotto_tid).cloned())
                    .unwrap_or_default();
                let raw_status = turn
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("completed");
                let status = match raw_status {
                    "interrupted" => "interrupted",
                    "failed" => "failed",
                    _ => "completed",
                };
                let title = match status {
                    "interrupted" => "Turn interrupted",
                    "failed" => "Turn failed",
                    _ => "Turn completed",
                };
                self.active_turns.lock().unwrap().remove(&sotto_tid);
                if !turn_id.is_empty() {
                    self.ended_turns.lock().unwrap().insert(sotto_tid.clone(), turn_id.clone());
                    self.terminal_turns.lock().unwrap().insert((sotto_tid.clone(), turn_id.clone()));
                }
                if let Some(mut act) = self.turn_activities.lock().unwrap().remove(&sotto_tid) {
                    if let Some(obj) = act.as_object_mut() {
                        obj.insert("status".into(), Value::String(status.into()));
                        obj.insert("title".into(), Value::String(title.into()));
                        obj.insert("completedAt".into(), Value::String(now_iso()));
                    }
                    self.emit(ProviderEvent::ActivityUpserted {
                        thread_id: sotto_tid.clone(),
                        activity: act,
                    });
                }
                self.emit(ProviderEvent::TurnCompleted {
                    thread_id: sotto_tid,
                    turn_id,
                    status: status.into(),
                });
            }
            "serverRequest/resolved" => {
                if let Some(raw_req_id) = params.get("requestId") {
                    let matched_key = self
                        .pending_requests
                        .lock()
                        .unwrap()
                        .iter()
                        .find(|(_, r)| r.sotto_thread_id == sotto_tid && &r.raw_id == raw_req_id)
                        .map(|(k, _)| k.clone());
                    if let Some(key) = matched_key {
                        self.pending_requests.lock().unwrap().remove(&key);
                        self.emit(ProviderEvent::RequestCleared {
                            thread_id: sotto_tid,
                            request_id: key,
                        });
                    }
                }
            }
            _ => {}
        }
    }

    fn handle_server_request(
        &self,
        server_id: &str,
        raw_id: Value,
        method: &str,
        params: Value,
        stdin_tx: mpsc::UnboundedSender<String>,
    ) {
        let native_tid = params
            .get("threadId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let Some(sotto_tid) = self.resolve_sotto_thread(native_tid) else {
            return;
        };
        let req_id_str = match &raw_id {
            Value::Number(n) => format!("rpc:{server_id}:{n}"),
            Value::String(s) => format!("rpc:{server_id}:{s}"),
            other => format!("rpc:{server_id}:{other}"),
        };

        let request_card = build_codex_request_card(&req_id_str, method, &params);
        self.pending_requests.lock().unwrap().insert(
            req_id_str,
            InboundCodexRequest {
                raw_id,
                method: method.to_string(),
                sotto_thread_id: sotto_tid.clone(),
                params,
                stdin_tx,
            },
        );
        self.emit(ProviderEvent::RequestOpened {
            thread_id: sotto_tid,
            request: request_card,
        });
    }

    fn handle_thread_process_exit(&self, sotto_tid: &str) {
        let cleared_ids: Vec<String> = {
            let mut map = self.pending_requests.lock().unwrap();
            let ids: Vec<String> = map
                .iter()
                .filter(|(_, r)| r.sotto_thread_id == sotto_tid)
                .map(|(k, _)| k.clone())
                .collect();
            for id in &ids {
                map.remove(id);
            }
            ids
        };
        for req_id in cleared_ids {
            self.emit(ProviderEvent::RequestCleared {
                thread_id: sotto_tid.to_string(),
                request_id: req_id,
            });
        }
        let active_turn = self.active_turns.lock().unwrap().remove(sotto_tid);
        if let Some(turn_id) = active_turn {
            if let Some(mut act) = self.turn_activities.lock().unwrap().remove(sotto_tid) {
                if let Some(obj) = act.as_object_mut() {
                    obj.insert("status".into(), Value::String("failed".into()));
                    obj.insert("title".into(), Value::String("Codex exited unexpectedly".into()));
                    obj.insert("completedAt".into(), Value::String(now_iso()));
                }
                self.emit(ProviderEvent::ActivityUpserted {
                    thread_id: sotto_tid.to_string(),
                    activity: act,
                });
            }
            self.emit(ProviderEvent::TurnCompleted {
                thread_id: sotto_tid.to_string(),
                turn_id,
                status: "failed".into(),
            });
        }
    }
}

pub struct CodexAdapter {
    config: CodexAdapterConfig,
    shared: Arc<CodexSharedState>,
    control_proc: tokio::sync::Mutex<Option<Arc<RpcProcess>>>,
    thread_procs: tokio::sync::Mutex<HashMap<String, Arc<RpcProcess>>>,
    client_revision: std::sync::atomic::AtomicU64,
    /// The host's scoped tool servers, handed over once before any thread starts.
    thread_tools: Mutex<ThreadTools>,
}

impl CodexAdapter {
    pub fn new(config: CodexAdapterConfig) -> Self {
        let shared = Arc::new(CodexSharedState::new(config.data_directory.clone()));
        Self {
            config,
            shared,
            control_proc: tokio::sync::Mutex::new(None),
            thread_procs: tokio::sync::Mutex::new(HashMap::new()),
            client_revision: std::sync::atomic::AtomicU64::new(0),
            thread_tools: Mutex::new(ThreadTools::default()),
        }
    }

    /// Each of Sotto's scoped servers that answers for this thread, as Node's `threadConfig` asks `scopedThreadServers`
    /// for every start, resume and fork, and none for a Climb judge, as Node's `threadConfiguration` gives one none;
    /// `record` is the thread's own, where it has one. One server that cannot answer fails the launch.
    async fn scoped_servers(&self, thread_id: &str, record: Option<&CodexThreadRecord>) -> Result<Vec<ScopedServer>, String> {
        let tools = self.thread_tools.lock().unwrap().clone();
        crate::providers::launch_servers(&tools, thread_id, record.map(|record| &record.extra)).await
    }

    /// Lets this thread's own app-server go, as Node's `stopSession` does when a new thread's setup fails (#1133), rather
    /// than leave it for the reaper.
    async fn stop_thread_process(&self, sotto_thread_id: &str) {
        // Ended before another can take its place.
        let stopped = self.thread_procs.lock().await.remove(sotto_thread_id).inspect(|proc| proc.life.end());
        if let Some(proc) = stopped {
            proc.shutdown().await;
        }
    }

    fn thread_is_busy(&self, sotto_thread_id: &str) -> bool {
        self.shared
            .active_turns
            .lock()
            .unwrap()
            .contains_key(sotto_thread_id)
            || self
                .shared
                .pending_requests
                .lock()
                .unwrap()
                .values()
                .any(|r| r.sotto_thread_id == sotto_thread_id)
    }

    /// Stops every idle per-thread Codex process started before the current `client_revision`
    /// (`stopOutdated`, `codex.ts:996-1014`). Busy threads finish on the old client and retire on next send.
    async fn stop_outdated_thread_procs(&self) {
        let current = self.client_revision.load(Ordering::SeqCst);
        let mut to_stop = Vec::new();
        {
            let mut procs = self.thread_procs.lock().await;
            let outdated_ids: Vec<String> = procs
                .iter()
                .filter(|(tid, proc)| {
                    proc.client_revision.load(Ordering::SeqCst) < current && !self.thread_is_busy(tid)
                })
                .map(|(tid, _)| tid.clone())
                .collect();
            for tid in outdated_ids {
                if let Some(proc) = procs.remove(&tid) {
                    proc.life.end();
                    to_stop.push(proc);
                }
            }
        }
        for proc in to_stop {
            proc.shutdown().await;
        }
    }

    async fn ensure_thread_process(
        &self,
        sotto_thread_id: &str,
    ) -> Result<Arc<RpcProcess>, String> {
        let current_rev = self.client_revision.load(Ordering::SeqCst);
        let mut procs = self.thread_procs.lock().await;
        if let Some(existing) = procs.get(sotto_thread_id) {
            let outdated = existing.client_revision.load(Ordering::SeqCst) < current_rev;
            if existing.is_alive() && (!outdated || self.thread_is_busy(sotto_thread_id)) {
                return Ok(Arc::clone(existing));
            }
            if let Some(old) = procs.remove(sotto_thread_id) {
                old.shutdown().await;
            }
        }
        let proc = RpcProcess::spawn(
            &self.config,
            Arc::clone(&self.shared),
            Some(sotto_thread_id.to_string()),
        )?;
        proc.client_revision.store(current_rev, Ordering::SeqCst);
        if proc.initialize(self.config.request_timeout_ms).await.is_err() {
            proc.shutdown().await;
            return Err(SESSION_UNAVAILABLE.into());
        }
        procs.insert(sotto_thread_id.to_string(), Arc::clone(&proc));
        Ok(proc)
    }

    /// The model of a thread that names none.
    /// The default effort of a model in the catalog.
    fn default_effort(&self, model: &str) -> Option<String> {
        let model = raw_codex_model(model);
        self.shared.models.lock().unwrap().iter().find(|known| raw_codex_model(&known.id) == model).and_then(|known| known.default_reasoning_effort.clone())
    }

    fn first_model(&self) -> String {
        self.shared.models.lock().unwrap().first().map_or_else(|| "fixture-model".to_string(), |model| raw_codex_model(&model.id))
    }

    /// Loads an idle thread's session in these settings on an app-server that does not have it loaded, and answers that
    /// app-server once Codex's reply confirms the permission mode. Otherwise the app-server goes, so nothing runs in what it
    /// has, and the thread's record stays as it was.
    async fn resume_session(&self, thread_id: &str, record: &CodexThreadRecord, cwd: &str, settings: SessionSettings, confirms: &(dyn Fn(&Value) -> bool + Sync)) -> Result<Arc<RpcProcess>, String> {
        let mut proc = self.ensure_thread_process(thread_id).await?;
        if proc.session.lock().unwrap().is_some() {
            self.stop_thread_process(thread_id).await;
            proc = self.ensure_thread_process(thread_id).await?;
        }
        // One server that cannot answer keeps the app-server, as Node's `resume` keeps it for anything but Codex's own refusal.
        let scoped = self.scoped_servers(thread_id, Some(record)).await?;
        let params = build_codex_thread_resume_params(
            &self.shared.data_directory,
            cwd,
            &record.codex_thread_id,
            &settings.model,
            &settings.mode,
            &settings.effort,
            settings.instructions.as_deref(),
            &scoped,
        );
        let refusal = match proc.call("thread/resume", params, self.config.request_timeout_ms).await {
            Ok(reply) if confirms_mode(&reply, &settings.mode) && confirms(&reply) => None,
            Ok(_) => Some(SETTINGS_UNCONFIRMED),
            Err(err) if err.starts_with("no rollout found for thread id ") => Some(SESSION_MISSING),
            Err(err) if err.starts_with("invalid paginated history lineage for ") => Some(FORKED_THREAD_SOURCE_MISSING),
            Err(_) => Some(SESSION_UNAVAILABLE),
        };
        if let Some(words) = refusal {
            self.stop_thread_process(thread_id).await;
            return Err(words.into());
        }
        if let Some(stored) = self.shared.records.lock().unwrap().get_mut(thread_id) {
            stored.model_id = Some(settings.model.clone());
            stored.reasoning_effort = Some(settings.effort.clone());
            // A send may run narrower than the record. Written beside a change Node left, that would read as a hold nobody made.
            if !stored.extra.contains_key(PENDING_SETTINGS) {
                stored.runtime_mode = Some(settings.mode.clone());
            }
        }
        self.shared.save_records();
        *proc.session.lock().unwrap() = Some(settings);
        Ok(proc)
    }
}

impl ProviderAdapter for CodexAdapter {
    fn use_thread_tools(&self, tools: ThreadTools) {
        *self.thread_tools.lock().unwrap() = tools;
    }

    /// Lets go of a deleted thread's alias record (ADR-0140 decision 4), as Node's adapter `forgetThread` removes it:
    /// its entry in this provider's `*-threads.json` goes, under the records lock so no save from an earlier copy
    /// writes it back, and so does the adapter's own map to it.
    fn forget_thread(&self, thread_id: &str) {
        let mut records = self.shared.records.lock().unwrap();
        records.remove(thread_id);
        crate::providers::forget_thread_record(&self.shared.data_directory.join(CODEX_THREADS_FILE), thread_id);
        drop(records);
        self.shared.native_to_sotto.lock().unwrap().retain(|_, sotto| sotto != thread_id);
        self.shared.message_turns.lock().unwrap().remove(thread_id);
        self.shared.terminal_turns.lock().unwrap().retain(|(tid, _)| tid != thread_id);
    }

    fn id(&self) -> &str {
        "codex"
    }

    fn name(&self) -> &str {
        "Codex"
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
            let mut guard = self.control_proc.lock().await;
            if guard.is_none() {
                let record_err = |err: String| {
                    let status = AgentProviderStatus {
                        id: "codex".into(),
                        name: "Codex".into(),
                        connection: "error".into(),
                        version: String::new(),
                        capabilities: codex_capabilities(),
                        error: Some(err.clone()),
                    };
                    *self.shared.status.lock().unwrap() = status.clone();
                    let models = self.shared.models.lock().unwrap().clone();
                    let upd = self.shared.client_update.lock().unwrap().clone();
                    self.shared.emit(ProviderEvent::StatusChanged {
                        provider_id: "codex".into(),
                        status,
                        models,
                        client_update: upd,
                    });
                    err
                };
                let proc = RpcProcess::spawn(&self.config, Arc::clone(&self.shared), None)
                    .map_err(record_err)?;
                let init = match proc.initialize(self.config.request_timeout_ms).await {
                    Ok(v) => v,
                    Err(e) => {
                        proc.shutdown().await;
                        return Err(record_err(e));
                    }
                };
                let version = init
                    .get("userAgent")
                    .and_then(Value::as_str)
                    .unwrap_or("codex/0.154.0")
                    .to_string();
                let installed = version
                    .strip_prefix("codex/")
                    .unwrap_or(&version)
                    .to_string();

                let mut models = Vec::new();
                let mut cursor: Option<String> = None;
                loop {
                    let params = match &cursor {
                        Some(c) => json!({ "cursor": c }),
                        None => json!({}),
                    };
                    let page = match proc
                        .call("model/list", params, self.config.request_timeout_ms)
                        .await
                    {
                        Ok(p) => p,
                        Err(e) => {
                            proc.shutdown().await;
                            return Err(record_err(e));
                        }
                    };
                    if let Some(arr) = page.get("data").and_then(Value::as_array) {
                        for entry in arr {
                            let raw_model = entry
                                .get("model")
                                .or_else(|| entry.get("id"))
                                .and_then(Value::as_str)
                                .unwrap_or("codex-default");
                            let display_name = entry
                                .get("displayName")
                                .and_then(Value::as_str)
                                .unwrap_or(raw_model);
                            let default_effort = entry
                                .get("defaultReasoningEffort")
                                .and_then(Value::as_str)
                                .map(ToString::to_string);
                            let efforts: Vec<String> = entry
                                .get("supportedReasoningEfforts")
                                .and_then(Value::as_array)
                                .map(|items| {
                                    items
                                        .iter()
                                        .filter_map(|e| {
                                            e.get("reasoningEffort")
                                                .and_then(Value::as_str)
                                                .map(ToString::to_string)
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();
                            models.push(AgentModel {
                                id: public_provider_entity_id("codex", "model", raw_model),
                                name: display_name.to_string(),
                                provider: "Codex".into(),
                                provider_id: "codex".into(),
                                ready: true,
                                default_reasoning_effort: default_effort,
                                // Node orders every reported list (`orderReasoningEfforts`), so a side call runs at the least.
                                reasoning_efforts: (!efforts.is_empty()).then(|| super::order_reasoning_efforts(&efforts)),
                                runtime_modes: Some(vec![
                                    "approval-required".into(),
                                    "auto-accept-edits".into(),
                                    "auto".into(),
                                    "full-access".into(),
                                ]),
                                provider_modes: None,
                                supports_images: Some(true),
                            });
                        }
                    }
                    cursor = page
                        .get("nextCursor")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    if cursor.is_none() {
                        break;
                    }
                }

                let status = AgentProviderStatus {
                    id: "codex".into(),
                    name: "Codex".into(),
                    connection: "connected".into(),
                    version,
                    capabilities: codex_capabilities(),
                    error: None,
                };
                let client_upd = ClientUpdateRow {
                    id: "codex".into(),
                    installed,
                    behind: false,
                    can_install: false,
                    channel: "unknown".into(),
                    checked_at: Some(now_iso()),
                    state: "idle".into(),
                    ..Default::default()
                };
                *self.shared.status.lock().unwrap() = status.clone();
                *self.shared.models.lock().unwrap() = models.clone();
                *self.shared.client_update.lock().unwrap() = Some(client_upd.clone());
                *guard = Some(proc);

                self.shared.emit(ProviderEvent::StatusChanged {
                    provider_id: "codex".into(),
                    status,
                    models,
                    client_update: Some(client_upd),
                });
            }
            Ok(())
        })
    }

    fn client_updated(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            if self.shared.status.lock().unwrap().connection != "connected" {
                return Ok(());
            }
            let proc = RpcProcess::spawn(&self.config, Arc::clone(&self.shared), None).map_err(|_| {
                "Codex was updated, but Sotto cannot find it now. Threads that are working carry on and nothing was lost. Check the Codex install, then connect Codex again.".to_string()
            })?;
            let init = match proc.initialize(self.config.request_timeout_ms).await {
                Ok(v) => v,
                Err(_) => {
                    proc.shutdown().await;
                    return Err(
                        "Codex was updated, but the new version did not start. Threads that are working carry on and nothing was lost. Connect Codex again to try the new version.".into(),
                    );
                }
            };
            let version = init
                .get("userAgent")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let mut refreshed_models = Vec::new();
            let mut cursor: Option<String> = None;
            let mut catalog_ok = true;
            loop {
                let params = match &cursor {
                    Some(c) => json!({ "cursor": c }),
                    None => json!({}),
                };
                let Ok(page) = proc
                    .call("model/list", params, self.config.request_timeout_ms)
                    .await
                else {
                    catalog_ok = false;
                    break;
                };
                if let Some(arr) = page.get("data").and_then(Value::as_array) {
                    for entry in arr {
                        let raw_model = entry
                            .get("model")
                            .or_else(|| entry.get("id"))
                            .and_then(Value::as_str)
                            .unwrap_or("codex-default");
                        let display_name = entry
                            .get("displayName")
                            .and_then(Value::as_str)
                            .unwrap_or(raw_model);
                        let default_effort = entry
                            .get("defaultReasoningEffort")
                            .and_then(Value::as_str)
                            .map(ToString::to_string);
                        let efforts: Vec<String> = entry
                            .get("supportedReasoningEfforts")
                            .and_then(Value::as_array)
                            .map(|items| {
                                items
                                    .iter()
                                    .filter_map(|e| {
                                        e.get("reasoningEffort")
                                            .and_then(Value::as_str)
                                            .map(ToString::to_string)
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        refreshed_models.push(AgentModel {
                            id: public_provider_entity_id("codex", "model", raw_model),
                            name: display_name.to_string(),
                            provider: "Codex".into(),
                            provider_id: "codex".into(),
                            ready: true,
                            default_reasoning_effort: default_effort,
                            reasoning_efforts: (!efforts.is_empty())
                                .then(|| super::order_reasoning_efforts(&efforts)),
                            runtime_modes: Some(vec![
                                "approval-required".into(),
                                "auto-accept-edits".into(),
                                "auto".into(),
                                "full-access".into(),
                            ]),
                            provider_modes: None,
                            supports_images: Some(true),
                        });
                    }
                }
                cursor = page
                    .get("nextCursor")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                if cursor.is_none() {
                    break;
                }
            }
            let mut guard = self.control_proc.lock().await;
            if self.shared.status.lock().unwrap().connection != "connected" {
                drop(guard);
                proc.shutdown().await;
                return Ok(());
            }
            let next_rev = self.client_revision.fetch_add(1, Ordering::SeqCst) + 1;
            proc.client_revision.store(next_rev, Ordering::SeqCst);
            let previous = guard.replace(proc);
            drop(guard);
            if let Some(old) = previous {
                let grace = Duration::from_millis(self.config.request_timeout_ms);
                tokio::spawn(old.shutdown_when_idle(grace));
            }
            self.stop_outdated_thread_procs().await;
            let mut status_guard = self.shared.status.lock().unwrap();
            if status_guard.connection != "connected" {
                return Ok(());
            }
            if let Some(ref v) = version {
                status_guard.version = v.clone();
                if let Some(upd) = self.shared.client_update.lock().unwrap().as_mut() {
                    upd.installed = v.strip_prefix("codex/").unwrap_or(v).to_string();
                }
            }
            let status = status_guard.clone();
            drop(status_guard);
            let models = if catalog_ok && !refreshed_models.is_empty() {
                *self.shared.models.lock().unwrap() = refreshed_models.clone();
                refreshed_models
            } else {
                self.shared.models.lock().unwrap().clone()
            };
            self.shared.emit(ProviderEvent::StatusChanged {
                provider_id: "codex".into(),
                status,
                models,
                client_update: None,
            });
            Ok(())
        })
    }

    fn disconnect(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            if let Some(proc) = self.control_proc.lock().await.take() {
                proc.shutdown().await;
            }
            let procs: Vec<_> = self.thread_procs.lock().await.drain().map(|(_, proc)| proc).inspect(|proc| proc.life.end()).collect();
            for proc in procs {
                proc.shutdown().await;
            }
            let mut status = self.shared.status.lock().unwrap().clone();
            status.connection = "disconnected".into();
            *self.shared.status.lock().unwrap() = status.clone();
            let models = self.shared.models.lock().unwrap().clone();
            let upd = self.shared.client_update.lock().unwrap().clone();
            self.shared.emit(ProviderEvent::StatusChanged {
                provider_id: "codex".into(),
                status,
                models,
                client_update: upd,
            });
            Ok(())
        })
    }

    /// `configure_thread` loads the session in the chosen mode. A thread that started and whose record is gone gets a new
    /// session at its next send, in the thread's mode.
    fn session_mode(&self, thread_id: &str, started: bool, _saved: Option<&str>) -> SessionMode {
        if started || self.shared.records.lock().unwrap().contains_key(thread_id) { SessionMode::Follows } else { SessionMode::NoSession }
    }

    /// Node asks `thread/settings/update` and waits for the notification that confirms it. Here the idle thread's session is
    /// loaded again in the whole chosen policy, and its reply confirms it, so no change is ever left unconfirmed: one that
    /// fails leaves no session loaded, and the next send loads it in the mode the thread still shows.
    fn configure_thread(
        &self,
        thread_id: String,
        model_id: Option<String>,
        runtime_mode: Option<String>,
        _provider_mode: Option<String>,
        reasoning_effort: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            // A thread with no session yet starts its first one as the coordinator then has it.
            let Some(record) = self.shared.records.lock().unwrap().get(&thread_id).cloned() else {
                return Ok(());
            };
            if record.extra.get("councilJudge") == Some(&Value::Bool(true)) {
                return Err("Climb judge settings cannot be changed.".into());
            }
            let pending = record.extra.contains_key(PENDING_SETTINGS);
            if runtime_mode.is_none() {
                // A model or an effort alone goes with the next send. A change Node left that holds nothing stays as it is, for
                // Node to compare with what Codex reports: loading it here at once could race a send that took the old one.
                if !settings_held(&record) {
                    return Ok(());
                }
                // It ends a hold only from Ask for approval, where that drops a widening: a client that may not approve can send
                // it, and choosing the mode the thread shows sends nothing. A held thread sends nothing meanwhile.
                if record.runtime_mode.as_deref() != Some("approval-required") {
                    return Err(MODE_FIRST.into());
                }
            }
            if self.thread_is_busy(&thread_id) {
                return Err(CHANGE_WHILE_BUSY.into());
            }
            let loaded = self.thread_procs.lock().await.get(&thread_id).and_then(|proc| proc.session.lock().unwrap().clone());
            // A new model with no effort named takes that model's default, as the coordinator then shows it (Node's
            // `effortAfterChange`).
            let chosen_effort = reasoning_effort.or_else(|| model_id.as_deref().and_then(|chosen| self.default_effort(chosen)));
            let settings = SessionSettings {
                model: model_id.as_deref().map(raw_codex_model).or_else(|| record.model_id.clone()).unwrap_or_else(|| self.first_model()),
                effort: chosen_effort.clone().or_else(|| record.reasoning_effort.clone()).unwrap_or_else(|| DEFAULT_EFFORT.into()),
                // One that names no mode loads the session as a send does, never wider than what a send loaded, or Ask for
                // approval where none did: a client that may not approve can send it, and the record's mode may be wider than
                // the thread shows while a change Node left is pending.
                mode: runtime_mode.unwrap_or_else(|| resumed_mode(&record, loaded.as_ref().map(|loaded| loaded.mode.as_str()))),
                // An owlet's, where this host has loaded it; a send that brings others loads the session again in those.
                instructions: loaded.as_ref().and_then(|loaded| loaded.instructions.clone()),
            };
            // Codex's reply confirms the model too, and an effort the change chose, as Node's settings check has it. A send's
            // reply confirms only the mode, so one Node left is not replaced on what a send loaded.
            let (model, effort) = (settings.model.clone(), chosen_effort);
            let confirms = move |reply: &Value| reply["model"] == model && effort.as_ref().is_none_or(|effort| reply["reasoningEffort"] == *effort);
            if pending || loaded.as_ref() != Some(&settings) {
                self.resume_session(&thread_id, &record, &record.cwd, settings.clone(), &confirms).await.map_err(|words| {
                    if [SESSION_MISSING, FORKED_THREAD_SOURCE_MISSING].contains(&words.as_str()) { words } else { CHANGE_UNCONFIRMED.into() }
                })?;
            }
            self.shared.settle(&thread_id, &settings);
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
        // Codex sessions start lazily on first send, matching Sotto's TS adapter.
        Box::pin(async { Ok(()) })
    }

    fn send_message(&self, req: SendMessageRequest) -> BoxFuture<'_, Result<SendMessageAck, String>> {
        Box::pin(async move {
            let started = Instant::now();
            let raw_model = req.model_id.as_deref().map(raw_codex_model).unwrap_or_else(|| self.first_model());
            let effort = req.reasoning_effort.clone().unwrap_or_else(|| DEFAULT_EFFORT.into());

            let existing_record = self
                .shared
                .records
                .lock()
                .unwrap()
                .get(&req.thread_id)
                .cloned();
            let mode = match &existing_record {
                None => req.runtime_mode.clone().unwrap_or_else(|| DEFAULT_RUNTIME_MODE.into()),
                // Its session could ask for nothing, and Node resumes none.
                Some(record) if record.extra.get("councilJudge") == Some(&Value::Bool(true)) => {
                    self.stop_thread_process(&req.thread_id).await;
                    return Err("A stopped Climb judge cannot resume. Start a fresh assessment.".into());
                }
                Some(record) if settings_held(record) => return Err(SETTINGS_UNCONFIRMED.into()),
                Some(record) => resumed_mode(record, req.runtime_mode.as_deref()),
            };
            let settings = SessionSettings { model: raw_model.clone(), effort: effort.clone(), mode: mode.clone(), instructions: req.owlet_instructions.clone() };

            // Start the native Codex thread on this thread's app-server, or resume it there if it is not loaded in these settings.
            let mut proc = self.ensure_thread_process(&req.thread_id).await?;
            let begins = existing_record.is_none();
            let codex_thread_id = match existing_record {
                None => {
                    let scoped = match self.scoped_servers(&req.thread_id, None).await {
                        Ok(scoped) => scoped,
                        Err(err) => {
                            // A start whose setup fails lets the app-server it started go at once, as Node's `newThreadSetup` does.
                            self.stop_thread_process(&req.thread_id).await;
                            return Err(err);
                        }
                    };
                    let params = build_codex_thread_start_params(
                        &self.shared.data_directory,
                        &req.cwd,
                        &raw_model,
                        &mode,
                        &effort,
                        req.owlet_instructions.as_deref(),
                        &scoped,
                    );
                    let answer = proc.call("thread/start", params, self.config.request_timeout_ms).await;
                    let native_id = match &answer {
                        Ok(reply) => confirmed_thread(reply, &settings.mode, &settings.model, req.reasoning_effort.as_deref()).ok_or(SETTINGS_UNCONFIRMED),
                        Err(_) => Err(SESSION_UNAVAILABLE),
                    };
                    let native_id = match native_id {
                        Ok(native_id) => native_id,
                        Err(words) => {
                            // Codex may have made a thread in other settings. Nothing names it, and it goes with its app-server.
                            self.stop_thread_process(&req.thread_id).await;
                            return Err(words.into());
                        }
                    };
                    // The record carries what Node's schema requires, so Node reads it after a rollback (ADR-0214).
                    let fields = crate::providers::node_record_fields(
                        &self.shared.data_directory.join(CODEX_THREADS_FILE),
                        &req.thread_id,
                        &req.record_seed,
                        &[],
                    );
                    let record = crate::providers::with_node_fields(
                        CodexThreadRecord {
                            codex_thread_id: native_id.clone(),
                            cwd: req.cwd.clone(),
                            model_id: Some(raw_model),
                            reasoning_effort: Some(effort),
                            runtime_mode: Some(mode.clone()),
                            extra: Map::new(),
                        },
                        fields,
                    );
                    self.shared.records.lock().unwrap().insert(req.thread_id.clone(), record);
                    self.shared
                        .native_to_sotto
                        .lock()
                        .unwrap()
                        .insert(native_id.clone(), req.thread_id.clone());
                    self.shared.save_records();
                    *proc.session.lock().unwrap() = Some(settings);
                    native_id
                }
                Some(rec) => {
                    let loaded = proc.session.lock().unwrap().clone();
                    let busy = self.thread_is_busy(&req.thread_id);
                    match loaded {
                        // A running turn keeps the model and effort it has; its mode is the one a message may not go past.
                        Some(loaded) if loaded == settings || (busy && loaded.mode == settings.mode) => {}
                        Some(_) if busy => return Err(TURN_IN_ANOTHER_MODE.into()),
                        _ => {
                            let effective_cwd = if req.cwd.is_empty() { rec.cwd.as_str() } else { req.cwd.as_str() };
                            proc = self.resume_session(&req.thread_id, &rec, effective_cwd, settings, &|_| true).await?;
                        }
                    }
                    rec.codex_thread_id
                }
            };

            let message_id = req.message_id.clone();
            self.shared
                .last_user_message_id
                .lock()
                .unwrap()
                .insert(req.thread_id.clone(), message_id.clone());

            let mut input = vec![json!({ "type": "text", "text": req.text })];
            for att in &req.attachments {
                if att.handle.is_image() {
                    input.push(json!({
                        "type": "localImage",
                        "path": att.path.to_string_lossy(),
                    }));
                } else {
                    input.push(json!({
                        "type": "text",
                        "text": format!("Attached file: {} ({})", att.handle.name, att.path.to_string_lossy()),
                    }));
                }
            }

            let active_turn = self
                .shared
                .active_turns
                .lock()
                .unwrap()
                .get(&req.thread_id)
                .cloned();

            let rpc_res = if let Some(expected_turn_id) = active_turn {
                proc.call(
                    "turn/steer",
                    json!({
                        "threadId": codex_thread_id,
                        "expectedTurnId": expected_turn_id,
                        "clientUserMessageId": message_id,
                        "input": input,
                    }),
                    self.config.request_timeout_ms,
                )
                .await
            } else {
                let [approval_policy, approvals_reviewer, _] = runtime_policy(&mode);
                proc.call(
                    "turn/start",
                    json!({
                        "threadId": codex_thread_id,
                        "cwd": req.cwd,
                        "clientUserMessageId": message_id,
                        "input": input,
                        "approvalPolicy": approval_policy.1,
                        "approvalsReviewer": approvals_reviewer.1,
                    }),
                    self.config.request_timeout_ms,
                )
                .await
            };

            let latency = started.elapsed().as_millis() as u64;
            match rpc_res {
                Ok(result) => {
                    let turn_id = result
                        .get("turn")
                        .and_then(|t| t.get("id"))
                        .or_else(|| result.get("turnId"))
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                        .unwrap_or_else(|| Uuid::new_v4().to_string());
                    self.shared.turn_acknowledged(&req.thread_id, &turn_id);
                    Ok(SendMessageAck {
                        message_id,
                        turn_id,
                        status: "accepted".into(),
                        provider_latency_ms: latency,
                    })
                }
                Err(err) if err.starts_with("timeout:") => Ok(SendMessageAck {
                    message_id,
                    turn_id: Uuid::new_v4().to_string(),
                    status: "uncertain".into(),
                    provider_latency_ms: latency,
                }),
                Err(err) => {
                    // Codex saves a session at its first message, so one it made and then refused a message in cannot be
                    // loaded again. It is forgotten, and the next send starts another. An app-server that is gone refused nothing.
                    if begins && proc.is_alive() {
                        self.forget_thread(&req.thread_id);
                    }
                    Err(err)
                }
            }
        })
    }

    fn answer_request(&self, req: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let pending = self
                .shared
                .pending_requests
                .lock()
                .unwrap()
                .remove(&req.request_id)
                .ok_or_else(|| "No pending Codex request matches that ID.".to_string())?;

            let result = build_codex_response_payload(&pending.method, &pending.params, &req);
            let frame = json!({
                "id": pending.raw_id,
                "result": result,
            });
            let encoded = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
            pending
                .stdin_tx
                .send(encoded)
                .map_err(|_| "Codex process closed before receiving the answer.".to_string())?;

            self.shared.emit(ProviderEvent::RequestCleared {
                thread_id: pending.sotto_thread_id,
                request_id: req.request_id,
            });
            Ok(())
        })
    }

    fn interrupt(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let codex_thread_id = self
                .shared
                .records
                .lock()
                .unwrap()
                .get(&thread_id)
                .map(|r| r.codex_thread_id.clone())
                .ok_or_else(|| "Codex has no active session for this thread.".to_string())?;
            let turn_id = self
                .shared
                .active_turns
                .lock()
                .unwrap()
                .get(&thread_id)
                .cloned()
                .unwrap_or_default();
            let proc = {
                let procs = self.thread_procs.lock().await;
                procs.get(&thread_id).cloned()
            }
            .ok_or_else(|| "Codex thread process is not running.".to_string())?;

            proc.call(
                "turn/interrupt",
                json!({
                    "threadId": codex_thread_id,
                    "turnId": turn_id,
                }),
                self.config.request_timeout_ms,
            )
            .await?;
            Ok(())
        })
    }

    /// Node's `writeShortText`: a side call on this thread's model, at its least effort, in its folder, as its own
    /// ephemeral `codex exec`, so no thread is started, resumed or listed for it on any app-server. Nothing is written
    /// while Codex is not connected, for a council judge's thread or a personal one, for a thread it has no record of,
    /// or when the client is not found.
    fn write_short_text(&self, thread_id: String, prompt: crate::side_writing::ShortTextPrompt) -> BoxFuture<'_, Result<Option<String>, String>> {
        Box::pin(async move {
            if self.shared.status.lock().unwrap().connection != "connected" {
                return Ok(None);
            }
            let Some(record) = self.shared.records.lock().unwrap().get(&thread_id).cloned() else {
                return Ok(None);
            };
            if record.extra.get("councilJudge") == Some(&Value::Bool(true)) || record.extra.get("kind").and_then(Value::as_str) == Some("personal") {
                return Ok(None);
            }
            // Node's record always names its model; one that does not has nothing to write on.
            let Some(model) = record.model_id else {
                return Ok(None);
            };
            let Some(launch) = self.config.launch() else {
                return Ok(None);
            };
            let effort = crate::side_writing::side_writing_effort(&self.models(), &public_provider_entity_id("codex", "model", &model));
            let cwd = crate::worktree_reclaim::existing_folder(&record.cwd)?;
            let run = super::codex_side::SideRun { prompt: &prompt, model: &model, effort: effort.as_deref(), cwd: &cwd, deadline: self.config.side_writing_deadline };
            super::codex_side::write(&launch, &self.config.prefix_args, run).await.map(Some)
        })
    }

    fn compact(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let codex_thread_id = self
                .shared
                .records
                .lock()
                .unwrap()
                .get(&thread_id)
                .map(|r| r.codex_thread_id.clone())
                .ok_or_else(|| "Codex has no active session for this thread.".to_string())?;
            let proc = {
                let procs = self.thread_procs.lock().await;
                procs.get(&thread_id).cloned()
            }
            .ok_or_else(|| "Codex thread process is not running.".to_string())?;

            proc.call(
                "thread/compact/start",
                json!({ "threadId": codex_thread_id }),
                self.config.request_timeout_ms,
            )
            .await?;
            Ok(())
        })
    }

    fn list_thread_skills(
        &self,
        thread_id: String,
        cwd: String,
        force_reload: bool,
    ) -> BoxFuture<'_, Result<Value, String>> {
        Box::pin(async move {
            let effective_cwd = self
                .shared
                .records
                .lock()
                .unwrap()
                .get(&thread_id)
                .map(|r| r.cwd.clone())
                .filter(|p| !p.is_empty())
                .unwrap_or(cwd);
            if self.shared.status.lock().unwrap().connection != "connected" {
                return Err("Reconnect Codex before browsing skills.".into());
            }
            if effective_cwd.is_empty() || !std::path::Path::new(&effective_cwd).is_absolute() {
                return Err("This thread has no available Codex working folder.".into());
            }
            if !std::path::Path::new(&effective_cwd).is_dir() {
                return Ok(codex_skills_error(&thread_id, &effective_cwd));
            }
            let proc = {
                let procs = self.thread_procs.lock().await;
                procs.get(&thread_id).cloned()
            };
            let proc = match proc {
                Some(p) if p.is_alive() => p,
                _ => {
                    let ctrl = self.control_proc.lock().await.clone();
                    match ctrl {
                        Some(p) if p.is_alive() => p,
                        _ => return Err("Reconnect Codex before browsing skills.".into()),
                    }
                }
            };
            let response = proc
                .call(
                    "skills/list",
                    json!({ "cwds": [&effective_cwd], "forceReload": force_reload }),
                    self.config.request_timeout_ms,
                )
                .await;
            match response.and_then(|val| parse_codex_skill_catalog(&val, &thread_id, &effective_cwd)) {
                Ok(catalog) => Ok(catalog),
                Err(_) => Ok(codex_skills_error(&thread_id, &effective_cwd)),
            }
        })
    }

    /// Native Codex fork (`thread/fork`, `codex.ts:1861-1941`, #1028): copies an agent's or thread's
    /// conversation up to `lastTurnId`, binds the new Sotto thread to the returned Codex thread ID,
    /// and reads its turns back.
    fn fork_thread(&self, req: ThreadForkRequest) -> BoxFuture<'_, Result<ThreadForkResult, String>> {
        Box::pin(async move {
            if self.shared.status.lock().unwrap().connection != "connected" {
                return Err("Connect to Codex before continuing.".into());
            }
            if self.shared.records.lock().unwrap().contains_key(&req.thread_id) {
                return Ok(ThreadForkResult {
                    accepted: true,
                    history_messages: Vec::new(),
                    history_error: None,
                });
            }
            let Some(source) = self.shared.records.lock().unwrap().get(&req.source_thread_id).cloned() else {
                return Err("That Codex thread is unavailable.".into());
            };
            if source.extra.get("councilJudge") == Some(&Value::Bool(true))
                || source.extra.get("kind").and_then(Value::as_str) == Some("personal")
            {
                return Err("That Codex thread is unavailable.".into());
            }

            let raw_model = raw_codex_model(&req.model_id);
            let model_ready = self
                .shared
                .models
                .lock()
                .unwrap()
                .iter()
                .any(|m| (m.id == req.model_id || raw_codex_model(&m.id) == raw_model) && m.ready);
            if !model_ready {
                return Err("Choose an available Codex model.".into());
            }

            let mut native_source = source.codex_thread_id.clone();
            let mut last_turn_id: Option<String> = None;

            // Open/read source history from Codex when needed to locate child agent threads or reply turns
            // (matching `codex.ts:1871`, which works across restarts and on previously forked threads).
            let read_source_turns = async || -> Option<Vec<Value>> {
                let proc = {
                    let procs = self.thread_procs.lock().await;
                    procs.get(&req.source_thread_id).cloned()
                };
                let proc = match proc {
                    Some(p) if p.is_alive() => p,
                    _ => {
                        let ctrl = self.control_proc.lock().await.clone()?;
                        if !ctrl.is_alive() {
                            return None;
                        }
                        ctrl
                    }
                };
                let read = proc
                    .call(
                        "thread/read",
                        json!({ "threadId": source.codex_thread_id, "includeTurns": true }),
                        self.config.request_timeout_ms,
                    )
                    .await
                    .ok()?;
                read.get("thread")
                    .and_then(|t| t.get("turns"))
                    .and_then(Value::as_array)
                    .cloned()
            };

            if let Some(ref agent_id) = req.agent_id {
                let child = read_source_turns()
                    .await
                    .and_then(|turns| find_codex_agent_thread(&turns, agent_id));
                let Some(child_id) = child else {
                    return Err(crate::thread_starts::AGENT_FORK_GONE.into());
                };
                native_source = child_id;
            } else if let Some(ref message_id) = req.message_id {
                let rewound: Vec<&str> = source
                    .extra
                    .get("rewoundTurnIds")
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                    .unwrap_or_default();
                let from_identities = source
                    .extra
                    .get("messageIdentities")
                    .and_then(Value::as_array)
                    .and_then(|arr| {
                        arr.iter().find_map(|ident| {
                            let tid = ident.get("turnId").and_then(Value::as_str)?;
                            let has_msg = ident.get("messages").and_then(Value::as_array)?.iter().any(|m| {
                                m.get("id").and_then(Value::as_str) == Some(message_id.as_str())
                                    || m.get("nativeIds")
                                        .and_then(Value::as_array)
                                        .is_some_and(|ids| ids.iter().any(|v| v.as_str() == Some(message_id.as_str())))
                            });
                            has_msg.then(|| tid.to_string())
                        })
                    });
                let from_live = self.shared.lookup_message_turn(&req.source_thread_id, message_id);
                let mut resolved_turn = from_identities.or(from_live);
                let mut turn_is_terminal_from_read = false;
                let needs_turn_read = match &resolved_turn {
                    None => true,
                    Some(tid) => !self
                        .shared
                        .terminal_turns
                        .lock()
                        .unwrap()
                        .contains(&(req.source_thread_id.clone(), tid.clone())),
                };
                if needs_turn_read {
                    if let Some(turns) = read_source_turns().await {
                        for turn in &turns {
                            let Some(tid) = turn.get("id").and_then(Value::as_str) else {
                                continue;
                            };
                            let status = turn.get("status").and_then(Value::as_str).unwrap_or("completed");
                            let is_done = matches!(status, "completed" | "interrupted" | "failed");
                            if is_done {
                                self.shared
                                    .terminal_turns
                                    .lock()
                                    .unwrap()
                                    .insert((req.source_thread_id.clone(), tid.to_string()));
                            }
                            if resolved_turn.as_deref() == Some(tid) {
                                turn_is_terminal_from_read = is_done;
                            }
                            if let Some(items) = turn.get("items").and_then(Value::as_array) {
                                for item in items {
                                    if let Some(item_id) = item.get("id").and_then(Value::as_str) {
                                        self.shared.record_message_turn(&req.source_thread_id, item_id, tid);
                                        if resolved_turn.is_none() && item_id == message_id.as_str() {
                                            resolved_turn = Some(tid.to_string());
                                            turn_is_terminal_from_read = is_done;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                let Some(turn_id) = resolved_turn else {
                    return Err("Codex doesn’t have that reply in this thread any more, so nothing was made. Refresh the thread and try again.".into());
                };
                if rewound.contains(&turn_id.as_str()) {
                    return Err("Codex doesn’t have that reply in this thread any more, so nothing was made. Refresh the thread and try again.".into());
                }
                let is_active = self
                    .shared
                    .active_turns
                    .lock()
                    .unwrap()
                    .get(&req.source_thread_id)
                    .is_some_and(|active| active == &turn_id);
                let is_terminal = turn_is_terminal_from_read
                    || self
                        .shared
                        .terminal_turns
                        .lock()
                        .unwrap()
                        .contains(&(req.source_thread_id.clone(), turn_id.clone()));
                if is_active || !is_terminal {
                    return Err("That turn is still running, so nothing was made. Fork from it once it finishes.".into());
                }
                last_turn_id = Some(turn_id);
            }

            let cwd = if req.cwd.is_empty() { source.cwd.clone() } else { req.cwd.clone() };
            let cwd = tokio::task::spawn_blocking(move || crate::worktree_reclaim::existing_folder(&cwd))
                .await
                .map_err(|_| "The thread’s folder could not be checked, so nothing was made.".to_string())??;
            let proc = self.ensure_thread_process(&req.thread_id).await?;
            // The fork's own choice, never its source's, which is what the client was allowed and what the fork shows.
            let mode = req.runtime_mode.unwrap_or_else(|| DEFAULT_RUNTIME_MODE.into());
            let effort = req.reasoning_effort.clone().unwrap_or_else(|| DEFAULT_EFFORT.into());

            let mut params = Map::new();
            params.insert("threadId".into(), json!(native_source));
            if let Some(ref tid) = last_turn_id {
                params.insert("lastTurnId".into(), json!(tid));
            }
            params.insert("cwd".into(), json!(cwd));
            params.insert("model".into(), json!(raw_model));
            params.insert("modelProvider".into(), json!("openai"));
            insert_policy(&mut params, &mode);
            params.insert("serviceTier".into(), Value::Null);
            // The fork is the new thread, so it is given the new thread's servers; a judge's thread is never forked.
            let own_record = self.shared.records.lock().unwrap().get(&req.thread_id).cloned();
            let scoped = match self.scoped_servers(&req.thread_id, own_record.as_ref()).await {
                Ok(scoped) => scoped,
                Err(err) => {
                    // As a start's: the fork's own app-server goes at once, as Node's `newThreadSetup` lets it go.
                    self.stop_thread_process(&req.thread_id).await;
                    return Err(err);
                }
            };
            params.insert("config".into(), build_codex_thread_config(&self.shared.data_directory, &cwd, &effort, &scoped));
            params.insert("ephemeral".into(), json!(false));
            params.insert("excludeTurns".into(), json!(true));

            let answer = proc.call("thread/fork", Value::Object(params), self.config.request_timeout_ms).await;
            let confirmed = answer.as_ref().ok().and_then(|reply| confirmed_thread(reply, &mode, &raw_model, req.reasoning_effort.as_deref()));
            let Some(native_id) = confirmed else {
                // Only Codex's own refusal says it made no copy. The coordinator says it may have kept any other.
                let refusal = answer.err().filter(|err| !unanswered(err));
                self.stop_thread_process(&req.thread_id).await;
                let Some(refusal) = refusal else {
                    return Ok(ThreadForkResult {
                        accepted: false,
                        history_messages: Vec::new(),
                        history_error: None,
                    });
                };
                let lower = refusal.to_lowercase();
                if lower.contains("archived") {
                    return Err(crate::thread_starts::AGENT_FORK_ARCHIVED.into());
                }
                if lower.contains("lineage") || lower.contains("forked from") {
                    return Err(crate::thread_starts::FORK_SOURCE_MISSING.into());
                }
                if req.agent_id.is_some()
                    && (lower.contains("no rollout found for thread id")
                        || lower.contains("not found")
                        || lower.contains("missing"))
                {
                    return Err(crate::thread_starts::AGENT_FORK_GONE.into());
                }
                if lower.contains("turn") && (lower.contains("not found") || lower.contains("unknown")) {
                    return Err("Codex doesn’t have that turn in this thread any more, so nothing was made. Refresh the thread and try again.".into());
                }
                return Err("Codex could not copy this conversation, so nothing was made. Try again.".into());
            };

            *proc.session.lock().unwrap() = Some(SessionSettings { model: raw_model.clone(), effort: effort.clone(), mode: mode.clone(), instructions: None });
            let fields = crate::providers::node_record_fields(
                &self.shared.data_directory.join(CODEX_THREADS_FILE),
                &req.thread_id,
                &req.record_seed,
                &[],
            );
            let record = crate::providers::with_node_fields(
                CodexThreadRecord {
                    codex_thread_id: native_id.clone(),
                    cwd,
                    model_id: Some(raw_model),
                    reasoning_effort: req.reasoning_effort.or(Some(effort)),
                    runtime_mode: Some(mode),
                    extra: Map::new(),
                },
                fields,
            );
            self.shared.records.lock().unwrap().insert(req.thread_id.clone(), record);
            self.shared
                .native_to_sotto
                .lock()
                .unwrap()
                .insert(native_id.clone(), req.thread_id.clone());
            self.shared.save_records();

            // Read back the forked copy's turns (`codex.ts:1934-1939`) and persist message->turn mappings
            // in `messageIdentities` so a subsequent fork of this fork survives host restarts.
            let (history_messages, history_error) = match read_codex_fork_history(&proc, &native_id, self.config.request_timeout_ms).await {
                Ok((msgs, turn_links)) => {
                    {
                        let mut tt = self.shared.terminal_turns.lock().unwrap();
                        for (msg_id, turn_id) in &turn_links {
                            self.shared.record_message_turn(&req.thread_id, msg_id, turn_id);
                            tt.insert((req.thread_id.clone(), turn_id.clone()));
                        }
                    }
                    let msg_by_id: HashMap<&str, &StoredMessage> =
                        msgs.iter().map(|m| (m.id.as_str(), m)).collect();
                    let idents: Vec<(&str, &str, &str, &str, &str, &str)> = turn_links
                        .iter()
                        .filter_map(|(msg_id, turn_id)| {
                            let m = msg_by_id.get(msg_id.as_str())?;
                            Some((
                                turn_id.as_str(),
                                msg_id.as_str(),
                                msg_id.as_str(),
                                m.role.as_str(),
                                m.text.as_str(),
                                m.created_at.as_str(),
                            ))
                        })
                        .collect();
                    self.shared.record_message_identities(&req.thread_id, &idents);
                    (msgs, None)
                }
                Err(_) => (
                    Vec::new(),
                    Some("Codex made the copy, but its history could not be read yet. Refresh this thread to read it.".into()),
                ),
            };
            Ok(ThreadForkResult {
                accepted: true,
                history_messages,
                history_error,
            })
        })
    }
}

/// Matches Node's `agentId` (`src/main/agents/providers/codex/codexActivity.ts:98-100`):
/// `codex-agent-${sha256(JSON.stringify([nativeId]))}`.
pub(crate) fn codex_agent_id(native_id: &str) -> String {
    use sha2::{Digest, Sha256};
    let encoded = serde_json::to_string(&[native_id]).unwrap_or_default();
    let digest = Sha256::digest(encoded.as_bytes());
    format!("codex-agent-{digest:x}")
}

fn find_codex_agent_thread(turns: &[Value], agent_id: &str) -> Option<String> {
    let matches_agent = |native: &str| native == agent_id || codex_agent_id(native) == agent_id;
    for turn in turns.iter().rev() {
        let Some(items) = turn.get("items").and_then(Value::as_array) else {
            continue;
        };
        for item in items.iter().rev() {
            let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
            if item_type == "collabAgentToolCall" {
                if let Some(receivers) = item.get("receiverThreadIds").and_then(Value::as_array) {
                    for native in receivers.iter().filter_map(Value::as_str) {
                        if matches_agent(native) {
                            return Some(native.to_string());
                        }
                    }
                }
                if let Some(states) = item.get("agentsStates").and_then(Value::as_object) {
                    for native in states.keys() {
                        if matches_agent(native) {
                            return Some(native.clone());
                        }
                    }
                }
            }
        }
    }
    None
}

async fn read_codex_fork_history(
    proc: &RpcProcess,
    native_id: &str,
    timeout_ms: u64,
) -> Result<(Vec<StoredMessage>, Vec<(String, String)>), String> {
    let read = proc
        .call("thread/read", json!({ "threadId": native_id, "includeTurns": true }), timeout_ms)
        .await?;
    let mut turns: Vec<Value> = read
        .get("thread")
        .and_then(|t| t.get("turns"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if turns.is_empty() {
        let mut cursor: Option<String> = None;
        for _ in 0..20 {
            let mut params = Map::new();
            params.insert("threadId".into(), json!(native_id));
            params.insert("sortDirection".into(), json!("asc"));
            params.insert("itemsView".into(), json!("full"));
            params.insert("limit".into(), json!(50));
            if let Some(ref c) = cursor {
                params.insert("cursor".into(), json!(c));
            }
            let page = proc.call("thread/turns/list", Value::Object(params), timeout_ms).await?;
            if let Some(data) = page.get("data").and_then(Value::as_array) {
                turns.extend(data.iter().cloned());
            }
            cursor = page.get("nextCursor").and_then(Value::as_str).map(ToString::to_string);
            if cursor.is_none() {
                break;
            }
        }
    }
    let mut messages = Vec::new();
    let mut turn_links = Vec::new();
    for turn in turns {
        let turn_id = turn.get("id").and_then(Value::as_str).map(ToString::to_string);
        let Some(items) = turn.get("items").and_then(Value::as_array) else {
            continue;
        };
        for item in items {
            let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
            let id = item
                .get("id")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            let created_at = item
                .get("createdAt")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(now_iso);
            match kind {
                "userMessage" => {
                    let text = item
                        .get("content")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|p| p.get("text").and_then(Value::as_str))
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                        .or_else(|| item.get("text").and_then(Value::as_str).map(ToString::to_string))
                        .unwrap_or_default();
                    if let Some(ref tid) = turn_id {
                        turn_links.push((id.clone(), tid.clone()));
                    }
                    messages.push(StoredMessage {
                        id,
                        role: "user".into(),
                        text,
                        created_at,
                        command_id: None,
                        turn_message_id: None,
                        attachments: None,
                        watcher_own_change: None,
                        watcher_observed_changes: None,
                        provider_error: None,
                        handover: None,
                    });
                }
                "agentMessage" => {
                    let text = item.get("text").and_then(Value::as_str).unwrap_or("").to_string();
                    if let Some(ref tid) = turn_id {
                        turn_links.push((id.clone(), tid.clone()));
                    }
                    messages.push(StoredMessage {
                        id,
                        role: "assistant".into(),
                        text,
                        created_at,
                        command_id: None,
                        turn_message_id: None,
                        attachments: None,
                        watcher_own_change: None,
                        watcher_observed_changes: None,
                        provider_error: None,
                        handover: None,
                    });
                }
                _ => {}
            }
        }
    }
    Ok((messages, turn_links))
}

fn codex_skills_error(thread_id: &str, cwd: &str) -> Value {
    json!({
        "threadId": thread_id,
        "providerId": "codex",
        "cwd": cwd,
        "status": "error",
        "skills": [],
        "errors": [],
        "error": "Codex skills could not be listed. Check Codex and refresh skills.",
    })
}

fn normalize_skill_path_key(path: &str) -> String {
    let cleaned = std::path::Path::new(path)
        .components()
        .collect::<PathBuf>()
        .to_string_lossy()
        .into_owned();
    if cfg!(windows) {
        cleaned.to_lowercase()
    } else {
        cleaned
    }
}

/// Parses Codex `skills/list` RPC output matching `parseCodexSkillCatalog` (`src/main/agents/providers/codex/codexSkills.ts`).
pub(crate) fn parse_codex_skill_catalog(value: &Value, thread_id: &str, cwd: &str) -> Result<Value, String> {
    let data = value
        .get("data")
        .and_then(Value::as_array)
        .ok_or_else(|| "Codex returned an invalid skill catalog.".to_string())?;
    let wanted = normalize_skill_path_key(cwd);
    let entry = data
        .iter()
        .find(|item| {
            item.get("cwd")
                .and_then(Value::as_str)
                .is_some_and(|c| normalize_skill_path_key(c) == wanted)
        })
        .ok_or_else(|| "Codex returned no skill catalog for this working folder.".to_string())?;
    let raw_skills = entry
        .get("skills")
        .and_then(Value::as_array)
        .ok_or_else(|| "Codex returned an invalid skill catalog.".to_string())?;
    let mut skills = Vec::new();
    for item in raw_skills {
        let path = item
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| "Codex returned an invalid skill reference.".to_string())?;
        if !std::path::Path::new(path).is_absolute() {
            return Err("Codex returned an invalid skill reference.".to_string());
        }
        if item.get("enabled").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Codex returned an invalid skill reference.".to_string())?;
        let description = item.get("description").and_then(Value::as_str).unwrap_or("");
        let scope = item.get("scope").and_then(Value::as_str).unwrap_or("repo");
        skills.push(json!({
            "name": name,
            "description": description,
            "path": path,
            "scope": scope,
        }));
    }
    let errors: Vec<Value> = entry
        .get("errors")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|e| {
                    let path = e.get("path").and_then(Value::as_str)?;
                    let message = e.get("message").and_then(Value::as_str)?;
                    Some(json!({ "path": path, "message": message }))
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(json!({
        "threadId": thread_id,
        "providerId": "codex",
        "cwd": cwd,
        "status": "ready",
        "skills": skills,
        "errors": errors,
    }))
}

fn codex_capabilities() -> AgentCapabilities {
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
        skills: Some(true),
        steer: Some(true),
        submit: true,
        threads: true,
    }
}

fn raw_codex_model(model_id: &str) -> String {
    parse_public_provider_entity_id(model_id)
        .map(|(_, _, raw)| raw.to_string())
        .unwrap_or_else(|| model_id.to_string())
}

/// The mode of a new thread that names none. Node's is Allow edits, which its thread then shows; this host's shows none, so it
/// is given the narrowest.
const DEFAULT_RUNTIME_MODE: &str = "approval-required";
/// The reasoning effort of a thread that names none.
const DEFAULT_EFFORT: &str = "low";
/// Node's field for a settings change Codex has not confirmed.
const PENDING_SETTINGS: &str = "pendingSettings";

/// What Codex is told of a permission mode, as Node's `runtimePolicy` tells it.
fn runtime_policy(mode: &str) -> [(&'static str, &'static str); 3] {
    let (approval, reviewer, sandbox) = match mode {
        "full-access" => ("never", "user", "danger-full-access"),
        "auto" => ("on-request", "auto_review", "workspace-write"),
        "auto-accept-edits" => ("on-request", "user", "workspace-write"),
        _ => ("untrusted", "user", "read-only"),
    };
    [("approvalPolicy", approval), ("approvalsReviewer", reviewer), ("sandbox", sandbox)]
}

fn insert_policy(params: &mut Map<String, Value>, mode: &str) {
    params.extend(runtime_policy(mode).map(|(key, value)| (key.to_string(), json!(value))));
}

/// The mode a session Codex already has goes on in: the one its record names, or the thread's where that is narrower, and
/// never a wider one. Either of them missing counts as Ask for approval.
fn resumed_mode(record: &CodexThreadRecord, chosen: Option<&str>) -> String {
    let kept = record.runtime_mode.as_deref().unwrap_or(DEFAULT_RUNTIME_MODE);
    let chosen = chosen.unwrap_or(DEFAULT_RUNTIME_MODE);
    if runtime_mode_rank(chosen) < runtime_mode_rank(kept) { chosen } else { kept }.to_string()
}

/// Whether a settings change Node left unconfirmed holds the thread, as Node's `settingsHold` has it: only one that sets another
/// permission mode than the confirmed one does. A record that names no mode is Node's, for Allow edits.
fn settings_held(record: &CodexThreadRecord) -> bool {
    let confirmed = record.runtime_mode.as_deref().unwrap_or("auto-accept-edits");
    record.extra.get(PENDING_SETTINGS).is_some_and(|pending| pending.get("runtimeMode").and_then(Value::as_str) != Some(confirmed))
}

/// Whether Codex's answer to a start, resume or fork names this mode's whole policy as the one the session has, checked as
/// Node's `thread/start` checks it.
fn confirms_mode(reply: &Value, mode: &str) -> bool {
    let [approval, reviewer, sandbox] = runtime_policy(mode).map(|(_, value)| value);
    let sandbox = match sandbox {
        "read-only" => "readOnly",
        "workspace-write" => "workspaceWrite",
        _ => "dangerFullAccess",
    };
    reply["approvalPolicy"] == approval && reply["approvalsReviewer"] == reviewer && reply["sandbox"]["type"] == sandbox
}

/// The native ID of the thread a start or fork made, where Codex confirms the mode, the model and any effort it was asked for.
fn confirmed_thread(reply: &Value, mode: &str, model: &str, effort: Option<&str>) -> Option<String> {
    let confirmed = confirms_mode(reply, mode) && reply["model"] == model && effort.is_none_or(|effort| reply["reasoningEffort"] == effort);
    reply["thread"]["id"].as_str().filter(|_| confirmed).map(ToString::to_string)
}

fn codex_activity_id(native_thread_id: &str, key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("codex:{native_thread_id}:{key}").as_bytes());
    let digest = crate::providers::hex_encode(&hasher.finalize());
    format!("codex-activity-{digest}")
}

fn load_codex_records(data_directory: &Path) -> HashMap<String, CodexThreadRecord> {
    crate::providers::load_thread_records(&data_directory.join(CODEX_THREADS_FILE), crate::providers::parse_serde_record)
}

fn build_codex_request_card(req_id: &str, method: &str, params: &Value) -> Value {
    let item_id = params
        .get("itemId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    match method {
        "item/tool/requestUserInput" => {
            let mut questions = Vec::new();
            let mut top_options = Vec::new();
            let mut text = String::new();
            if let Some(arr) = params.get("questions").and_then(Value::as_array) {
                for (idx, q) in arr.iter().enumerate() {
                    let qid = q
                        .get("id")
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                        .unwrap_or_else(|| idx.to_string());
                    let header = q.get("header").and_then(Value::as_str).unwrap_or("Question");
                    let question = q.get("question").and_then(Value::as_str).unwrap_or("");
                    if text.is_empty() {
                        text = question.to_string();
                    }
                    let opts: Vec<Value> = q
                        .get("options")
                        .and_then(Value::as_array)
                        .map(|list| {
                            list.iter()
                                .map(|o| {
                                    let label = o.get("label").and_then(Value::as_str).unwrap_or("");
                                    let desc = o.get("description").and_then(Value::as_str);
                                    let mut obj = Map::new();
                                    obj.insert("id".into(), Value::String(label.into()));
                                    obj.insert("label".into(), Value::String(label.into()));
                                    if let Some(d) = desc {
                                        obj.insert("description".into(), Value::String(d.into()));
                                    }
                                    Value::Object(obj)
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    if idx == 0 {
                        for o in &opts {
                            if let Some(lbl) = o.get("label").and_then(Value::as_str) {
                                top_options.push(json!({ "id": lbl, "label": lbl }));
                            }
                        }
                    }
                    questions.push(json!({
                        "id": qid,
                        "header": header,
                        "question": question,
                        "options": opts,
                        "allowFreeText": true,
                        "multiSelect": false,
                    }));
                }
            }
            json!({
                "id": req_id,
                "kind": "question",
                "text": text,
                "since": now_iso(),
                "options": top_options,
                "questions": questions,
                "context": {
                    "toolCallId": item_id,
                    "toolName": method,
                }
            })
        }
        "mcpServer/elicitation/request" => {
            let msg = params
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Provide input");
            json!({
                "id": req_id,
                "kind": "question",
                "text": msg,
                "since": now_iso(),
                "options": [],
                "context": {
                    "toolCallId": item_id,
                    "toolName": method,
                }
            })
        }
        _ => {
            // Permission requests (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, etc.).
            let command = params.get("command").and_then(Value::as_str);
            let reason = params
                .get("reason")
                .and_then(Value::as_str)
                .or(command)
                .unwrap_or("Approve Codex action?");
            let mut ctx = Map::new();
            ctx.insert("toolCallId".into(), Value::String(item_id));
            ctx.insert("toolName".into(), Value::String(method.into()));
            if let Some(cmd) = command {
                ctx.insert("command".into(), Value::String(cmd.into()));
            }
            ctx.insert("summary".into(), Value::String(reason.into()));
            json!({
                "id": req_id,
                "kind": "permission",
                "text": reason,
                "since": now_iso(),
                "options": [
                    { "id": "allow", "label": "Allow" },
                    { "id": "deny", "label": "Deny" }
                ],
                "permissionChoices": [
                    { "id": "allow", "kind": "allow-once", "label": "Allow once" },
                    { "id": "deny", "kind": "deny", "label": "Deny" }
                ],
                "context": Value::Object(ctx),
            })
        }
    }
}

/// Decodes a single entry from Sotto's `agentQuestionAnswersSchema`:
/// `{ optionIds: string[], text?: string, skipped?: true }` (plus string/array compatibility).
pub(crate) fn decode_question_answer_values(val: &Value, fallback: &str) -> (Vec<String>, bool) {
    match val {
        Value::Object(obj) => {
            if obj.get("skipped").and_then(Value::as_bool) == Some(true) {
                return (Vec::new(), true);
            }
            let mut list: Vec<String> = obj
                .get("optionIds")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(ToString::to_string))
                        .collect()
                })
                .unwrap_or_default();
            if let Some(t) = obj
                .get("text")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if !list.iter().any(|item| item == t) {
                    list.push(t.to_string());
                }
            }
            (list, false)
        }
        Value::String(s) => (vec![s.clone()], false),
        Value::Array(arr) => (
            arr.iter()
                .filter_map(|x| x.as_str().map(ToString::to_string))
                .collect(),
            false,
        ),
        _ => (vec![fallback.to_string()], false),
    }
}

fn build_codex_response_payload(method: &str, params: &Value, req: &AnswerRequestInput) -> Value {
    match method {
        "item/tool/requestUserInput" => {
            if req.skipped == Some(true) {
                return json!({ "answers": {} });
            }
            let mut answers = Map::new();
            if let Some(obj) = req.question_answers.as_ref().and_then(Value::as_object) {
                for (k, v) in obj {
                    let (vals, is_skipped) = decode_question_answer_values(v, &req.answer);
                    let list: Vec<Value> = if is_skipped {
                        Vec::new()
                    } else {
                        vals.into_iter().map(Value::String).collect()
                    };
                    answers.insert(k.clone(), json!({ "answers": list }));
                }
            } else if let Some(arr) = params.get("questions").and_then(Value::as_array) {
                for (idx, q) in arr.iter().enumerate() {
                    let qid = q
                        .get("id")
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                        .unwrap_or_else(|| idx.to_string());
                    answers.insert(qid, json!({ "answers": [req.answer.clone()] }));
                }
            }
            json!({ "answers": Value::Object(answers) })
        }
        "item/permissions/requestApproval" => {
            let approved = req.approved.unwrap_or(false);
            let perms = if approved {
                params.get("permissions").cloned().unwrap_or_else(|| json!({}))
            } else {
                json!({})
            };
            json!({ "permissions": perms, "scope": "turn" })
        }
        "mcpServer/elicitation/request" => {
            if req.skipped == Some(true) || req.approved == Some(false) {
                return json!({ "action": "decline" });
            }
            if let Some(obj) = req.question_answers.as_ref().and_then(Value::as_object) {
                let mut content = Map::new();
                for (k, v) in obj {
                    let (vals, is_skipped) = decode_question_answer_values(v, &req.answer);
                    if is_skipped {
                        continue;
                    }
                    if vals.len() > 1 {
                        content.insert(k.clone(), json!(vals));
                    } else if let Some(first) = vals.into_iter().next() {
                        content.insert(k.clone(), Value::String(first));
                    }
                }
                return json!({ "action": "accept", "content": Value::Object(content) });
            }
            let action = if req.approved.unwrap_or(!req.answer.is_empty()) {
                "accept"
            } else {
                "decline"
            };
            json!({ "action": action })
        }
        "applyPatchApproval" | "execCommandApproval" => {
            let decision = if req.approved.unwrap_or(false) {
                "approved"
            } else {
                "abort"
            };
            json!({ "decision": decision })
        }
        _ => {
            // `item/commandExecution/requestApproval` and `item/fileChange/requestApproval`.
            let decision = match req.permission_choice.as_deref() {
                Some("allow-session") | Some("acceptForSession") => "acceptForSession",
                Some("allow") | Some("allow-once") | Some("accept") => "accept",
                Some("deny") | Some("decline") => "decline",
                _ => {
                    if req.approved.unwrap_or(false) {
                        "accept"
                    } else {
                        "decline"
                    }
                }
            };
            json!({ "decision": decision })
        }
    }
}

fn build_codex_thread_config(data_directory: &Path, cwd: &str, effort: &str, scoped: &[ScopedServer]) -> Value {
    let mut cfg = Map::new();
    cfg.insert("model_reasoning_effort".into(), json!(effort));
    cfg.insert("features.default_mode_request_user_input".into(), json!(true));
    if crate::owlets::in_owlet_folder(data_directory, cwd) {
        cfg.insert("features.memories".into(), json!(false));
    }
    if let Some(servers) = codex_mcp_servers(scoped) {
        cfg.insert("mcp_servers".into(), servers);
    }
    Value::Object(cfg)
}

/// A thread's servers as Codex's `mcp_servers` takes them, as Node's `threadConfig` writes them: each by its name, with
/// its headers, a call's longest wait in whole seconds where it has one, and no native prompt, since Sotto asks where an
/// answer matters (ADR-0035). None when no server answers for the thread.
fn codex_mcp_servers(scoped: &[ScopedServer]) -> Option<Value> {
    if scoped.is_empty() {
        return None;
    }
    let servers: Map<String, Value> = scoped
        .iter()
        .map(|entry| {
            let mut server = Map::new();
            server.insert("url".into(), json!(entry.server.url));
            if let Some(timeout_ms) = entry.timeout_ms {
                server.insert("tool_timeout_sec".into(), json!(timeout_ms.div_ceil(1000)));
            }
            server.insert("default_tools_approval_mode".into(), json!("approve"));
            server.insert("http_headers".into(), Value::Object(entry.server.headers_object()));
            (entry.server.name.clone(), Value::Object(server))
        })
        .collect();
    Some(Value::Object(servers))
}

#[allow(clippy::too_many_arguments)]
fn build_codex_thread_start_params(
    data_directory: &Path,
    cwd: &str,
    model: &str,
    mode: &str,
    effort: &str,
    owlet_instructions: Option<&str>,
    scoped: &[ScopedServer],
) -> Value {
    let mut params = Map::new();
    params.insert("cwd".into(), json!(cwd));
    params.insert("model".into(), json!(model));
    insert_policy(&mut params, mode);
    params.insert("config".into(), build_codex_thread_config(data_directory, cwd, effort, scoped));
    if let Some(instr) = owlet_instructions.filter(|s| !s.trim().is_empty()) {
        params.insert("developerInstructions".into(), json!(instr));
    }
    Value::Object(params)
}

#[allow(clippy::too_many_arguments)]
fn build_codex_thread_resume_params(
    data_directory: &Path,
    cwd: &str,
    codex_thread_id: &str,
    model: &str,
    mode: &str,
    effort: &str,
    owlet_instructions: Option<&str>,
    scoped: &[ScopedServer],
) -> Value {
    let mut params = Map::new();
    params.insert("threadId".into(), json!(codex_thread_id));
    params.insert("excludeTurns".into(), json!(true));
    params.insert("model".into(), json!(model));
    insert_policy(&mut params, mode);
    params.insert("config".into(), build_codex_thread_config(data_directory, cwd, effort, scoped));
    if let Some(instr) = owlet_instructions.filter(|s| !s.trim().is_empty()) {
        params.insert("developerInstructions".into(), json!(instr));
    }
    Value::Object(params)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A deleted thread's alias goes from codex-threads.json under Node's key for it and stays gone when the adapter next
    /// saves, as Node's `forgetThread` removes it (ADR-0140 decision 4); another thread's record is kept.
    #[test]
    fn a_deleted_threads_alias_is_forgotten_and_not_written_back() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("threads.json"), serde_json::json!({ "bindings": [
            { "threadId": "gone", "provider": "codex", "sessionId": "node-key", "projectId": "p", "createdAt": "2026-11-20T10:00:00.000Z" },
        ] }).to_string()).unwrap();
        let record = |native: &str| serde_json::json!({ "codexThreadId": native, "cwd": "/w", "modelId": "m", "projectId": "p", "title": "T", "createdAt": "2026-11-20T10:00:00.000Z" });
        let path = dir.path().join(CODEX_THREADS_FILE);
        std::fs::write(&path, serde_json::json!({ "node-key": record("native-1"), "kept": record("native-2") }).to_string()).unwrap();
        let adapter = CodexAdapter::new(CodexAdapterConfig::native(dir.path().to_path_buf()));
        assert!(adapter.shared.records.lock().unwrap().contains_key("gone"), "Node's record is read under its thread");
        adapter.forget_thread("gone");
        assert!(!adapter.shared.records.lock().unwrap().contains_key("gone"));
        adapter.shared.save_records();
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved, serde_json::json!({ "kept": record("native-2") }));
    }

    /// A turn that ends before its `turn/start` answer is read stays ended: the late answer does not make it the active
    /// turn again, so the thread's next prompt starts a turn rather than steering one that is over.
    #[test]
    fn a_late_answer_does_not_bring_back_a_turn_that_ended() {
        let dir = tempfile::tempdir().unwrap();
        let shared = CodexSharedState::new(dir.path().to_path_buf());
        shared.ended_turns.lock().unwrap().insert("t".into(), "turn-1".into());
        shared.turn_acknowledged("t", "turn-1");
        assert!(!shared.active_turns.lock().unwrap().contains_key("t"));
        shared.turn_acknowledged("t", "turn-2");
        assert_eq!(shared.active_turns.lock().unwrap().get("t").map(String::as_str), Some("turn-2"));
    }

    #[test]
    fn codex_response_shapes_match_generated_schema() {
        let q_params = json!({
            "questions": [{ "id": "choice", "header": "Choice", "question": "Which colour?", "options": [{ "label": "Blue" }] }]
        });
        let q_res = build_codex_response_payload(
            "item/tool/requestUserInput",
            &q_params,
            &AnswerRequestInput {
                thread_id: "t1".into(),
                request_id: "rpc:s:1".into(),
                answer: String::new(),
                approved: None,
                permission_choice: None,
                question_answers: Some(json!({
                    "choice": { "optionIds": ["Blue"], "text": "Sky" }
                })),
                skipped: None,
            },
        );
        assert_eq!(q_res["answers"]["choice"]["answers"][0], "Blue");
        assert_eq!(q_res["answers"]["choice"]["answers"][1], "Sky");

        let p_res = build_codex_response_payload(
            "item/commandExecution/requestApproval",
            &json!({}),
            &AnswerRequestInput {
                thread_id: "t1".into(),
                request_id: "rpc:s:2".into(),
                answer: String::new(),
                approved: Some(true),
                permission_choice: None,
                question_answers: None,
                skipped: None,
            },
        );
        assert_eq!(p_res["decision"], "accept");
    }

    #[test]
    fn parses_codex_skill_catalog_from_rpc_result() {
        let repo = std::env::temp_dir().join("codex-skills-repo");
        let repo_str = repo.to_string_lossy().into_owned();
        let skill_path = repo.join(".codex/skills/review/SKILL.md").to_string_lossy().into_owned();
        let broken_path = repo.join(".codex/skills/broken/SKILL.md").to_string_lossy().into_owned();
        let res = json!({
            "data": [{
                "cwd": repo_str,
                "skills": [{
                    "name": "review",
                    "description": "Review changes",
                    "path": skill_path,
                    "scope": "repo",
                    "enabled": true
                }],
                "errors": [{ "path": broken_path, "message": "Invalid frontmatter" }]
            }]
        });
        let catalog = parse_codex_skill_catalog(&res, "t1", &repo_str).unwrap();
        assert_eq!(catalog["status"], "ready");
        assert_eq!(catalog["providerId"], "codex");
        assert_eq!(catalog["skills"].as_array().unwrap().len(), 1);
        assert_eq!(catalog["skills"][0]["name"], "review");
        assert_eq!(catalog["skills"][0]["description"], "Review changes");
        assert_eq!(catalog["skills"][0]["path"], skill_path);
        assert_eq!(catalog["skills"][0]["scope"], "repo");
        assert_eq!(catalog["errors"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn codex_owlet_payload_disables_memories_and_sets_developer_instructions() {
        let data = std::env::temp_dir().join("sotto-codex-owlet-test");
        let owlet_cwd = data.join("owlets").join("Probe").to_string_lossy().into_owned();
        let normal_cwd = data.join("projects").join("App").to_string_lossy().into_owned();
        let instr = "You are Probe, an owlet.";

        let start_owlet = build_codex_thread_start_params(
            &data,
            &owlet_cwd,
            "gpt-5",
            "approval-required",
            "low",
            Some(instr),
            &[],
        );
        assert_eq!(start_owlet["config"]["features.memories"], false);
        assert_eq!(start_owlet["developerInstructions"], instr);

        let resume_owlet = build_codex_thread_resume_params(
            &data,
            &owlet_cwd,
            "codex-1",
            "gpt-5",
            "approval-required",
            "low",
            Some(instr),
            &[],
        );
        assert_eq!(resume_owlet["config"]["features.memories"], false);
        assert_eq!(resume_owlet["developerInstructions"], instr);

        let start_normal = build_codex_thread_start_params(
            &data,
            &normal_cwd,
            "gpt-5",
            "approval-required",
            "low",
            None,
            &[],
        );
        assert!(start_normal["config"].get("features.memories").is_none());
        assert!(start_normal.get("developerInstructions").is_none());
        assert!(start_normal["config"].get("mcp_servers").is_none(), "no server, no mcp_servers");
    }

    /// A Climb judge's start or resume carries none of Sotto's thread tools, as Node's `threadConfiguration` returns
    /// before asking for any; any other thread, and one with no record yet, is given each server that answers for it.
    #[tokio::test]
    async fn a_council_judge_is_given_no_thread_tools() {
        let data = tempfile::tempdir().unwrap();
        let adapter = CodexAdapter::new(CodexAdapterConfig::native(data.path().to_path_buf()));
        adapter.use_thread_tools(crate::thread_tools::test_support::one_thread("t"));
        let record = |extra: Value| CodexThreadRecord {
            codex_thread_id: "codex-1".into(),
            cwd: "/work".into(),
            model_id: None,
            reasoning_effort: None,
            runtime_mode: None,
            extra: extra.as_object().unwrap().clone(),
        };
        assert!(adapter.scoped_servers("t", Some(&record(json!({ "councilJudge": true })))).await.unwrap().is_empty());
        assert_eq!(adapter.scoped_servers("t", Some(&record(json!({ "kind": "personal" })))).await.unwrap().len(), 1);
        assert_eq!(adapter.scoped_servers("t", None).await.unwrap().len(), 1);
    }

    /// A native fork's `thread/fork` carries the new thread's servers on the fake Codex, as Node's fork is given them. A
    /// start or fork whose servers cannot answer lets the app-server it started go at once, as Node's `newThreadSetup`
    /// does, and asks Codex nothing.
    #[tokio::test]
    async fn a_fork_carries_its_tool_servers_and_a_failed_setup_lets_its_app_server_go() {
        const FAKE_CODEX: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeCodexAppServer.mjs");
        let data = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let cwd = work.path().to_string_lossy().into_owned();
        let adapter = CodexAdapter::new(CodexAdapterConfig::fake(data.path().to_path_buf(), FAKE_CODEX.into()));
        let (events, _events_rx) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();
        let model_id = adapter.models()[0].id.clone();
        let seed = || crate::provider::ThreadRecordSeed { project_id: "project-1".into(), title: "Fix the build".into(), created_at: "2026-12-01T10:00:00.000Z".into() };
        let send = |thread_id: &str| SendMessageRequest {
            thread_id: thread_id.into(),
            record_seed: seed(),
            message_id: format!("m-{thread_id}"),
            cwd: cwd.clone(),
            model_id: Some(model_id.clone()),
            reasoning_effort: Some("low".into()),
            runtime_mode: Some("approval-required".into()),
            provider_mode: None,
            text: "Hello".into(),
            command_id: format!("c-{thread_id}"),
            draft_id: format!("d-{thread_id}"),
            attachments: Vec::new(),
            owlet_instructions: None,
        };
        let fork = |thread_id: &str| ThreadForkRequest {
            thread_id: thread_id.into(),
            source_thread_id: "source".into(),
            record_seed: seed(),
            cwd: cwd.clone(),
            model_id: model_id.clone(),
            reasoning_effort: None,
            runtime_mode: Some("approval-required".into()),
            agent_id: None,
            message_id: None,
        };
        let requests = |method: &str| -> Vec<Value> {
            std::fs::read_to_string(data.path().join("requests.jsonl"))
                .unwrap_or_default()
                .lines()
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .filter(|request| request["method"] == method)
                .collect()
        };

        // A start whose server cannot answer starts no thread and keeps no app-server for it.
        adapter.use_thread_tools(crate::thread_tools::test_support::failing());
        assert_eq!(adapter.send_message(send("broken")).await.unwrap_err(), "The tool server could not start.");
        assert!(!adapter.thread_procs.lock().await.contains_key("broken"));
        assert!(requests("thread/start").is_empty());

        // The source starts with none of the fork's servers.
        adapter.use_thread_tools(crate::thread_tools::test_support::one_thread("fork"));
        adapter.send_message(send("source")).await.unwrap();
        assert!(requests("thread/start")[0]["params"]["config"].get("mcp_servers").is_none());

        // A fork whose server cannot answer is not asked of Codex, and its app-server goes.
        adapter.use_thread_tools(crate::thread_tools::test_support::failing());
        assert_eq!(adapter.fork_thread(fork("fork")).await.unwrap_err(), "The tool server could not start.");
        assert!(!adapter.thread_procs.lock().await.contains_key("fork"));
        assert!(requests("thread/fork").is_empty());

        adapter.use_thread_tools(crate::thread_tools::test_support::one_thread("fork"));
        assert!(adapter.fork_thread(fork("fork")).await.unwrap().accepted);
        let forked = requests("thread/fork");
        assert_eq!(forked.len(), 1);
        assert_eq!(
            forked[0]["params"]["config"]["mcp_servers"],
            json!({ "sotto_watcher": { "url": "http://127.0.0.1:4100/mcp", "default_tools_approval_mode": "approve", "http_headers": { "Authorization": "Bearer t" } } })
        );
        adapter.disconnect().await.unwrap();
    }

    /// Codex is told Node's policy for a thread's mode wherever it is told one: at its start, its resume, its turns and its
    /// fork. A session goes on in the narrower of the mode it was made in and its thread's, and a Climb judge's in none.
    #[tokio::test]
    async fn codex_is_told_nodes_policy_and_never_a_wider_one_on_a_resume() {
        const FAKE_CODEX: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeCodexAppServer.mjs");
        const ASK: [&str; 3] = ["untrusted", "user", "read-only"];
        const EDITS: [&str; 3] = ["on-request", "user", "workspace-write"];
        const AUTO: [&str; 3] = ["on-request", "auto_review", "workspace-write"];
        const FULL: [&str; 3] = ["never", "user", "danger-full-access"];
        let (data, work) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let cwd = work.path().to_string_lossy().into_owned();
        let adapter = CodexAdapter::new(CodexAdapterConfig::fake(data.path().to_path_buf(), FAKE_CODEX.into()));
        let (events, _events_rx) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();
        let model_id = adapter.models()[0].id.clone();
        let seed = || crate::provider::ThreadRecordSeed { project_id: "project-1".into(), title: "Fix the build".into(), created_at: "2026-12-01T10:00:00.000Z".into() };
        let send = |thread_id: &str, mode: Option<&str>| {
            adapter.shared.active_turns.lock().unwrap().clear();
            adapter.send_message(SendMessageRequest {
                thread_id: thread_id.into(),
                record_seed: seed(),
                message_id: Uuid::new_v4().to_string(),
                cwd: cwd.clone(),
                model_id: Some(model_id.clone()),
                reasoning_effort: Some("low".into()),
                runtime_mode: mode.map(str::to_string),
                provider_mode: None,
                text: "Hello".into(),
                command_id: Uuid::new_v4().to_string(),
                draft_id: Uuid::new_v4().to_string(),
                attachments: Vec::new(),
                owlet_instructions: None,
            })
        };
        // The policy of the last request of this method, in `runtimePolicy`'s order.
        let told = |method: &str| -> Value {
            let requests = std::fs::read_to_string(data.path().join("requests.jsonl")).unwrap();
            let last = requests.lines().rev().map(|line| serde_json::from_str::<Value>(line).unwrap()).find(|request| request["method"] == method);
            let params = last.unwrap_or_else(|| panic!("no {method}"))["params"].clone();
            json!([params["approvalPolicy"], params["approvalsReviewer"], params["sandbox"]])
        };

        for (mode, policy) in [(Some("approval-required"), ASK), (Some("auto-accept-edits"), EDITS), (Some("auto"), AUTO), (Some("full-access"), FULL), (None, ASK)] {
            send(mode.unwrap_or("none"), mode).await.unwrap();
            assert_eq!(told("thread/start"), json!(policy), "{mode:?}");
            assert_eq!(told("turn/start"), json!([policy[0], policy[1], null]), "{mode:?}");
        }

        for (made_in, chosen, policy) in [
            (Some("full-access"), Some("full-access"), FULL),
            (Some("full-access"), None, ASK),
            (Some("full-access"), Some("approval-required"), ASK),
            (Some("auto"), Some("auto-accept-edits"), EDITS),
            (Some("approval-required"), Some("full-access"), ASK),
            (Some("approval-required"), None, ASK),
            (None, Some("full-access"), ASK),
            (None, None, ASK),
        ] {
            adapter.stop_thread_process("none").await;
            adapter.shared.records.lock().unwrap().get_mut("none").unwrap().runtime_mode = made_in.map(str::to_string);
            send("none", chosen).await.unwrap();
            assert_eq!(told("thread/resume"), json!(policy), "{made_in:?} {chosen:?}");
            assert_eq!(told("turn/start"), json!([policy[0], policy[1], null]), "{made_in:?} {chosen:?}");
        }

        adapter.shared.records.lock().unwrap().get_mut("none").unwrap().runtime_mode = Some("full-access".into());
        for (thread_id, mode, policy) in [("fork", None, ASK), ("chosen", Some("auto"), AUTO)] {
            let fork = ThreadForkRequest {
                thread_id: thread_id.into(),
                source_thread_id: "none".into(),
                record_seed: seed(),
                cwd: cwd.clone(),
                model_id: model_id.clone(),
                reasoning_effort: None,
                runtime_mode: mode.map(str::to_string),
                agent_id: None,
                message_id: None,
            };
            assert!(adapter.fork_thread(fork).await.unwrap().accepted);
            assert_eq!(told("thread/fork"), json!(policy), "{mode:?}");
        }

        let before = std::fs::read_to_string(data.path().join("requests.jsonl")).unwrap().matches("thread/resume").count();
        adapter.shared.records.lock().unwrap().get_mut("none").unwrap().extra.insert("councilJudge".into(), Value::Bool(true));
        assert_eq!(send("none", None).await.unwrap_err(), "A stopped Climb judge cannot resume. Start a fresh assessment.");
        assert_eq!(adapter.configure_thread("none".into(), None, Some("full-access".into()), None, None).await.unwrap_err(), "Climb judge settings cannot be changed.");
        assert_eq!(std::fs::read_to_string(data.path().join("requests.jsonl")).unwrap().matches("thread/resume").count(), before);
        adapter.disconnect().await.unwrap();
    }

    /// A connected adapter on the fake Codex, with one thread `t`.
    struct OnFake {
        data: tempfile::TempDir,
        adapter: CodexAdapter,
        events: mpsc::UnboundedReceiver<ProviderEvent>,
    }

    impl OnFake {
        async fn new(script: Value) -> Self {
            Self::launched_by(script, |_| {}).await
        }

        async fn launched_by(script: Value, launcher: impl FnOnce(&mut CodexAdapterConfig)) -> Self {
            const FAKE_CODEX: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeCodexAppServer.mjs");
            let data = tempfile::tempdir().unwrap();
            let mut config = CodexAdapterConfig::fake(data.path().to_path_buf(), FAKE_CODEX.into());
            launcher(&mut config);
            let adapter = CodexAdapter::new(config);
            let (tx, events) = mpsc::unbounded_channel();
            let fake = Self { data, adapter, events };
            fake.script(script);
            fake.adapter.connect(tx).await.unwrap();
            fake
        }

        fn script(&self, script: Value) {
            std::fs::write(self.data.path().join("script.json"), script.to_string()).unwrap();
        }

        async fn send(&self, mode: &str) -> Result<SendMessageAck, String> {
            self.send_as(mode, None).await
        }

        async fn send_as(&self, mode: &str, owlet_instructions: Option<&str>) -> Result<SendMessageAck, String> {
            let request = SendMessageRequest {
                thread_id: "t".into(),
                record_seed: crate::provider::ThreadRecordSeed { project_id: "project-1".into(), title: "Fix the build".into(), created_at: "2026-12-01T10:00:00.000Z".into() },
                message_id: Uuid::new_v4().to_string(),
                cwd: self.data.path().to_string_lossy().into_owned(),
                model_id: Some("fixture-model".into()),
                reasoning_effort: Some("low".into()),
                runtime_mode: Some(mode.into()),
                provider_mode: None,
                text: "Hello".into(),
                command_id: Uuid::new_v4().to_string(),
                draft_id: Uuid::new_v4().to_string(),
                attachments: Vec::new(),
                owlet_instructions: owlet_instructions.map(str::to_string),
            };
            self.adapter.send_message(request).await
        }

        /// A message the scripted reply answers, to the end of its turn.
        async fn turn(&mut self, mode: &str) {
            self.send(mode).await.unwrap();
            self.turn_over().await;
        }

        async fn turn_over(&mut self) {
            while !matches!(self.events.recv().await.unwrap(), ProviderEvent::TurnCompleted { .. }) {}
        }

        async fn choose(&self, mode: &str) -> Result<(), String> {
            self.configure(None, Some(mode), None).await
        }

        /// Puts the thread's record as Node leaves one of a change Codex did not confirm, on a host that has just started.
        async fn left_by_node(&self, confirmed: Option<&str>, pending: Value) {
            self.adapter.stop_thread_process("t").await;
            let mut records = self.adapter.shared.records.lock().unwrap();
            let record = records.get_mut("t").unwrap();
            record.runtime_mode = confirmed.map(str::to_string);
            record.extra.insert(PENDING_SETTINGS.into(), pending);
        }

        async fn configure(&self, model: Option<&str>, mode: Option<&str>, effort: Option<&str>) -> Result<(), String> {
            let [model, mode, effort] = [model, mode, effort].map(|choice| choice.map(str::to_string));
            self.adapter.configure_thread("t".into(), model, mode, None, effort).await
        }

        /// The thread's app-server, once it owes an answer to more than its own start.
        async fn waiting_on_codex(&self) -> Arc<RpcProcess> {
            loop {
                let proc = self.adapter.thread_procs.try_lock().ok().and_then(|procs| procs.get("t").cloned());
                if let Some(proc) = proc.filter(|proc| !proc.pending_outbound.lock().unwrap().is_empty()) {
                    return proc;
                }
                tokio::task::yield_now().await;
            }
        }

        /// Each request of these methods in order, with the policy it names.
        fn asked(&self, methods: &[&str]) -> Vec<Value> {
            let requests = std::fs::read_to_string(self.data.path().join("requests.jsonl")).unwrap();
            let requests = requests.lines().map(|line| serde_json::from_str::<Value>(line).unwrap());
            requests
                .filter(|request| methods.iter().any(|method| request["method"] == *method))
                .map(|request| json!([request["method"], request["params"]["approvalPolicy"], request["params"]["approvalsReviewer"], request["params"]["sandbox"]]))
                .collect()
        }

        /// The policy the fake's own session has, which no resume of a loaded session changes.
        fn session(&self) -> Value {
            let state: Value = serde_json::from_str(&std::fs::read_to_string(self.data.path().join("state.json")).unwrap()).unwrap();
            let native = self.record().unwrap().codex_thread_id;
            let thread = &state["threads"][native];
            json!([thread["approvalPolicy"], thread["approvalsReviewer"], thread["sandbox"]])
        }

        fn record(&self) -> Option<CodexThreadRecord> {
            self.adapter.shared.records.lock().unwrap().get("t").cloned()
        }

        fn saved(&self) -> Value {
            serde_json::from_str::<Value>(&std::fs::read_to_string(self.data.path().join(CODEX_THREADS_FILE)).unwrap()).unwrap()["t"].clone()
        }

        async fn has_app_server(&self) -> bool {
            self.adapter.thread_procs.lock().await.contains_key("t")
        }
    }

    const THREAD_CALLS: [&str; 4] = ["thread/start", "thread/resume", "turn/start", "turn/steer"];
    /// Replies that name another policy than Ask for approval's or Allow edits', one field at a time.
    fn other_settings() -> Vec<Value> {
        vec![
            json!({ "sandbox": { "type": "dangerFullAccess" } }),
            json!({ "approvalPolicy": "never" }),
            json!({ "approvalPolicy": { "granular": {} } }),
            json!({ "approvalsReviewer": "auto_review" }),
            json!({ "sandbox": null }),
        ]
    }

    /// A Full access thread whose app-server is running is put into another mode before its next turn: Codex is asked for the
    /// whole policy on an app-server that does not have the session loaded, since one that has takes none of it. The next
    /// turn runs on that app-server and asks for nothing again.
    #[tokio::test]
    async fn a_running_threads_session_is_loaded_again_in_the_mode_chosen_for_it() {
        let mut fake = OnFake::new(json!({ "reply": "Done" })).await;
        fake.turn("full-access").await;
        assert_eq!(fake.session(), json!(["never", "user", "danger-full-access"]));
        for (mode, [approval, reviewer, sandbox]) in [
            ("approval-required", ["untrusted", "user", "read-only"]),
            ("full-access", ["never", "user", "danger-full-access"]),
            ("auto", ["on-request", "auto_review", "workspace-write"]),
            ("auto-accept-edits", ["on-request", "user", "workspace-write"]),
        ] {
            let before = fake.asked(&THREAD_CALLS).len();
            fake.choose(mode).await.unwrap();
            assert_eq!(fake.asked(&THREAD_CALLS)[before..], [json!(["thread/resume", approval, reviewer, sandbox])], "{mode}");
            assert_eq!((fake.session(), &fake.saved()["runtimeMode"]), (json!([approval, reviewer, sandbox]), &json!(mode)));
            fake.turn(mode).await;
            assert_eq!(fake.asked(&THREAD_CALLS)[before + 1..], [json!(["turn/start", approval, reviewer, null])], "{mode}");
            assert_eq!(fake.session(), json!([approval, reviewer, sandbox]));
        }

        // The mode the session is loaded in already asks for nothing.
        let before = fake.asked(&THREAD_CALLS).len();
        fake.choose("auto-accept-edits").await.unwrap();
        assert_eq!(fake.asked(&THREAD_CALLS).len(), before);

        // An owlet's instructions come only with its messages, so one that brings them loads the session again with them.
        fake.send_as("auto-accept-edits", Some("You are Probe.")).await.unwrap();
        let requests = std::fs::read_to_string(fake.data.path().join("requests.jsonl")).unwrap();
        let resumed = requests.lines().rev().map(|line| serde_json::from_str::<Value>(line).unwrap()).find(|request| request["method"] == "thread/resume").unwrap();
        assert_eq!(resumed["params"]["developerInstructions"], "You are Probe.");
        fake.adapter.disconnect().await.unwrap();
    }

    /// The app-server that had the session goes with a change of mode where a launcher started it, as npm's `codex` does. What
    /// its output still holds, here until `hold` goes, and its end add nothing to the turn the next app-server runs, and end
    /// nothing of it.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_app_server_a_launcher_started_goes_with_a_change_of_mode() {
        let mut fake = OnFake::launched_by(json!({ "reply": "Done" }), |config| {
            std::fs::write(config.data_directory.join("hold"), "").unwrap();
            let node = std::mem::replace(&mut config.executable, "sh".into());
            let launcher = format!("(while [ -e \"$1/hold\" ]; do sleep 0.01; done; cat \"$1/late-$$\") & {node} \"$0\" \"$@\"; exit");
            config.prefix_args.splice(0..0, ["-c".to_string(), launcher]);
        })
        .await;
        fake.turn("full-access").await;
        // A request it still owes an answer fails when its output ends.
        let (owed, ended) = oneshot::channel();
        let launcher = {
            let procs = fake.adapter.thread_procs.lock().await;
            procs["t"].pending_outbound.lock().unwrap().insert(-1, owed);
            let child = procs["t"].child.lock().unwrap();
            child.as_ref().unwrap().id().unwrap()
        };
        fake.choose("approval-required").await.unwrap();
        fake.script(json!({}));
        fake.send("approval-required").await.unwrap();
        let thread = fake.record().unwrap().codex_thread_id;
        let turn = fake.adapter.shared.active_turns.lock().unwrap()["t"].clone();
        let late = [
            json!({ "id": 1, "method": "item/commandExecution/requestApproval", "params": { "threadId": thread, "turnId": turn, "itemId": "1", "command": "ls" } }),
            json!({ "method": "turn/completed", "params": { "threadId": thread, "turn": { "id": turn, "status": "completed" } } }),
        ];
        std::fs::write(fake.data.path().join(format!("late-{launcher}")), late.map(|line| format!("{line}\n")).concat()).unwrap();
        std::fs::remove_file(fake.data.path().join("hold")).unwrap();
        assert!(tokio::time::timeout(Duration::from_secs(30), ended).await.expect("the old app-server still runs").unwrap().is_err());
        assert_eq!(fake.adapter.shared.active_turns.lock().unwrap().get("t"), Some(&turn));
        assert!(fake.adapter.shared.pending_requests.lock().unwrap().is_empty());
        fake.adapter.disconnect().await.unwrap();
        assert!(!fake.adapter.thread_is_busy("t"));
    }

    /// A launcher's app-server that will not start goes too, rather than one more at each try.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_app_server_a_launcher_started_goes_where_it_would_not_start() {
        let fake = OnFake::launched_by(json!({}), |config| {
            let node = std::mem::replace(&mut config.executable, "sh".into());
            let launcher = format!("exec 3<&0; ({node} \"$0\" \"$@\" <&3; [ -p \"$1/gone\" ] && echo > \"$1/gone\") & wait");
            config.prefix_args.splice(0..0, ["-c".to_string(), launcher]);
        })
        .await;
        let gone = fake.data.path().join("gone");
        assert!(std::process::Command::new("mkfifo").arg(&gone).status().unwrap().success());
        let (told, heard) = oneshot::channel();
        let pipe = gone.clone();
        std::thread::spawn(move || told.send(std::fs::read(pipe)));
        fake.script(json!({ "reject": "initialize" }));
        assert_eq!(fake.send("approval-required").await.unwrap_err(), SESSION_UNAVAILABLE);
        tokio::time::timeout(Duration::from_secs(30), heard).await.expect("the app-server still runs").unwrap().unwrap();
        std::fs::remove_file(gone).unwrap();
        fake.adapter.disconnect().await.unwrap();
    }

    /// Where an app-server exits, what it left open is cleared before a caller it owed an answer wakes, since that caller may
    /// try again at once on another app-server, whose requests are its own.
    #[tokio::test]
    async fn an_app_servers_turn_and_requests_end_before_its_callers_wake() {
        struct OnWake<F>(F);
        impl<F: Fn() + Send + Sync> std::task::Wake for OnWake<F> {
            fn wake(self: Arc<Self>) {
                (self.0)();
            }
        }
        let fake = OnFake::new(json!({})).await;
        fake.send("full-access").await.unwrap();
        let (owed, mut answer) = oneshot::channel();
        let (woken, mut busy) = mpsc::unbounded_channel();
        let shared = Arc::clone(&fake.adapter.shared);
        let waker = Arc::new(OnWake(move || woken.send(shared.active_turns.lock().unwrap().contains_key("t")).unwrap())).into();
        assert!(std::future::Future::poll(std::pin::Pin::new(&mut answer), &mut std::task::Context::from_waker(&waker)).is_pending());
        {
            let procs = fake.adapter.thread_procs.lock().await;
            procs["t"].pending_outbound.lock().unwrap().insert(-1, owed);
            procs["t"].child.lock().unwrap().as_mut().unwrap().start_kill().unwrap();
        }
        assert_eq!(busy.recv().await, Some(false));
        fake.adapter.disconnect().await.unwrap();
    }

    /// A start whose reply does not confirm what it asked for, or that Codex refuses, sends nothing, keeps no record of a
    /// thread and leaves no app-server that has one.
    #[tokio::test]
    async fn a_start_codex_does_not_confirm_sends_nothing() {
        let fake = OnFake::new(json!({})).await;
        for reply in other_settings().into_iter().chain([json!({ "model": "another-model" }), json!({ "reasoningEffort": "high" })]) {
            fake.script(json!({ "threadStartSettings": reply }));
            assert_eq!(fake.send("approval-required").await.unwrap_err(), SETTINGS_UNCONFIRMED, "{reply}");
            assert!(fake.record().is_none() && !fake.has_app_server().await, "{reply}");
        }
        fake.script(json!({ "reject": "thread/start" }));
        assert_eq!(fake.send("approval-required").await.unwrap_err(), SESSION_UNAVAILABLE);
        assert!(!fake.has_app_server().await);
        assert!(fake.asked(&["turn/start"]).is_empty());

        fake.send("approval-required").await.unwrap();
        assert_eq!(fake.asked(&["turn/start"]), [json!(["turn/start", "untrusted", "user", null])]);
        fake.adapter.disconnect().await.unwrap();
    }

    /// A resume that fails, or whose reply names other settings, sends nothing. As a change of mode it is refused and the
    /// record stays as it was. Either way the next send runs in the mode the thread had.
    #[tokio::test]
    async fn a_resume_codex_does_not_confirm_sends_nothing_and_changes_nothing() {
        let mut fake = OnFake::new(json!({ "reply": "Done" })).await;
        fake.turn("approval-required").await;
        let saved = fake.saved();
        let refusal = |message: &str| json!({ "reject": "thread/resume", "rejection": { "code": -32600, "message": message } });
        let failures = other_settings().into_iter().map(|reply| (json!({ "threadResumeSettings": reply }), SETTINGS_UNCONFIRMED, CHANGE_UNCONFIRMED));
        for (script, unsent, unchanged) in failures.chain([
            (json!({ "reject": "thread/resume" }), SESSION_UNAVAILABLE, CHANGE_UNCONFIRMED),
            (refusal("no rollout found for thread id 1"), SESSION_MISSING, SESSION_MISSING),
            (refusal("invalid paginated history lineage for 1: missing source rollout"), FORKED_THREAD_SOURCE_MISSING, FORKED_THREAD_SOURCE_MISSING),
        ]) {
            fake.adapter.stop_thread_process("t").await;
            fake.script(script.clone());
            assert_eq!(fake.send("approval-required").await.unwrap_err(), unsent, "{script}");
            assert!(!fake.has_app_server().await, "{script}");
            fake.script(script.clone());
            assert_eq!(fake.choose("auto-accept-edits").await.unwrap_err(), unchanged, "{script}");
            assert!(!fake.has_app_server().await, "{script}");
            assert_eq!(fake.saved(), saved, "{script}");
        }
        assert_eq!(fake.asked(&["turn/start"]).len(), 1);

        fake.script(json!({ "reply": "Done" }));
        let before = fake.asked(&THREAD_CALLS).len();
        fake.turn("approval-required").await;
        assert_eq!(fake.asked(&THREAD_CALLS)[before..], [json!(["thread/resume", "untrusted", "user", "read-only"]), json!(["turn/start", "untrusted", "user", null])]);
        fake.adapter.disconnect().await.unwrap();
    }

    /// A change of mode Node left unconfirmed holds the thread: nothing is asked of Codex until a permission mode is chosen,
    /// and Codex confirming it ends the hold. A change that names none ends it only from Ask for approval, where Codex confirms
    /// that mode first, since a client that may not approve can send one.
    #[tokio::test]
    async fn a_change_node_left_unconfirmed_holds_the_thread_until_its_mode_is_chosen_again() {
        let mut fake = OnFake::new(json!({ "reply": "Done" })).await;
        fake.turn("full-access").await;
        for (confirmed, wanted) in [(Some("full-access"), "approval-required"), (None, "approval-required"), (Some("approval-required"), "full-access")] {
            let pending = json!({ "modelId": "fixture-model", "runtimeMode": wanted });
            fake.left_by_node(confirmed, pending.clone()).await;
            let before = fake.asked(&THREAD_CALLS).len();
            assert_eq!(fake.send("approval-required").await.unwrap_err(), SETTINGS_UNCONFIRMED);
            let widening = wanted == "full-access";
            assert!(!fake.has_app_server().await);
            fake.script(json!({ "reply": "Done", "reject": "thread/resume" }));
            assert_eq!(fake.configure(None, None, Some("low")).await.unwrap_err(), if widening { CHANGE_UNCONFIRMED } else { MODE_FIRST });
            assert_eq!(fake.asked(&THREAD_CALLS).len(), before + usize::from(widening));
            assert_eq!(fake.record().unwrap().extra[PENDING_SETTINGS], pending);

            fake.script(json!({ "reply": "Done" }));
            fake.configure(None, (!widening).then_some("approval-required"), Some("low")).await.unwrap();
            assert_eq!(fake.asked(&THREAD_CALLS).last(), Some(&json!(["thread/resume", "untrusted", "user", "read-only"])));
            assert_eq!((fake.saved().get(PENDING_SETTINGS), &fake.saved()["runtimeMode"]), (None, &json!("approval-required")));
            fake.turn("approval-required").await;
        }
        fake.adapter.disconnect().await.unwrap();
    }

    /// A model or an effort alone leaves a change Node left that holds nothing as it is and goes with the next send. A mode
    /// chosen replaces it only once Codex confirms the whole change, its model and effort too, and is saved even where the
    /// thread already runs in it. A model chosen with no effort takes its own default, which Codex must confirm too.
    #[tokio::test]
    async fn a_change_that_replaces_one_node_left_is_confirmed_before_it_is_saved() {
        let mut fake = OnFake::new(json!({ "reply": "Done" })).await;
        fake.turn("auto-accept-edits").await;
        let left = json!({ "modelId": "another-model", "reasoningEffort": "high", "runtimeMode": "auto-accept-edits" });
        fake.left_by_node(Some("auto-accept-edits"), left.clone()).await;
        let asked = |fake: &OnFake| fake.asked(&THREAD_CALLS).len();

        let before = asked(&fake);
        fake.configure(None, None, Some("low")).await.unwrap();
        fake.configure(Some("fixture-model"), None, None).await.unwrap();
        for reply in [json!({ "model": "fixture-model-b" }), json!({ "reasoningEffort": "medium" })] {
            fake.script(json!({ "reply": "Done", "threadResumeSettings": reply }));
            assert_eq!(fake.configure(None, Some("approval-required"), Some("low")).await.unwrap_err(), CHANGE_UNCONFIRMED);
        }
        // The model's own default effort, low, is the one Codex must confirm.
        fake.script(json!({ "reply": "Done", "threadResumeSettings": { "reasoningEffort": "high" } }));
        assert_eq!(fake.configure(Some("fixture-model"), Some("approval-required"), None).await.unwrap_err(), CHANGE_UNCONFIRMED);
        let kept = fake.record().unwrap();
        assert_eq!((asked(&fake), &kept.extra[PENDING_SETTINGS], kept.runtime_mode.as_deref()), (before + 3, &left, Some("auto-accept-edits")));

        fake.script(json!({ "reply": "Done" }));
        fake.configure(None, Some("auto-accept-edits"), Some("low")).await.unwrap();
        assert_eq!(asked(&fake), before + 4);
        assert_eq!((fake.saved().get(PENDING_SETTINGS), &fake.saved()["reasoningEffort"]), (None, &json!("low")));

        // A send confirms only the mode, so a session it loaded in another model is no answer to the change chosen over it.
        fake.left_by_node(Some("auto-accept-edits"), left.clone()).await;
        fake.script(json!({ "reply": "Done", "threadResumeSettings": { "model": "fixture-model-b" } }));
        fake.turn("auto-accept-edits").await;
        assert_eq!(fake.choose("auto-accept-edits").await.unwrap_err(), CHANGE_UNCONFIRMED);
        assert_eq!(fake.record().unwrap().extra[PENDING_SETTINGS], left);
        fake.script(json!({ "reply": "Done" }));
        fake.choose("auto-accept-edits").await.unwrap();
        assert_eq!(fake.saved().get(PENDING_SETTINGS), None);

        // A record that names no mode, as an older Node leaves, gains the one chosen though the session already runs in it.
        fake.adapter.shared.records.lock().unwrap().get_mut("t").unwrap().runtime_mode = None;
        fake.turn("approval-required").await;
        let before = asked(&fake);
        fake.choose("approval-required").await.unwrap();
        assert_eq!((asked(&fake), &fake.saved()["runtimeMode"]), (before, &json!("approval-required")));

        // One that names no mode never loads the session wider than a send did, though the record's mode is wider.
        let wide = json!({ "modelId": "another-model", "runtimeMode": "full-access" });
        fake.left_by_node(Some("full-access"), wide.clone()).await;
        fake.turn("approval-required").await;
        let before = asked(&fake);
        fake.configure(None, None, Some("high")).await.unwrap();
        assert_eq!((asked(&fake), fake.session()), (before, json!(["untrusted", "user", "read-only"])));
        assert_eq!(fake.record().unwrap().extra[PENDING_SETTINGS], wide);

        // A model chosen with no effort takes its own default, as the thread then shows it.
        fake.adapter.shared.records.lock().unwrap().get_mut("t").unwrap().reasoning_effort = Some("high".into());
        fake.configure(Some("fixture-model"), Some("auto-accept-edits"), None).await.unwrap();
        assert_eq!(fake.saved()["reasoningEffort"], "low");
        fake.adapter.disconnect().await.unwrap();
    }

    /// A change Node left that holds nothing stays as it is through a send, for Node to compare with what Codex reports, and the
    /// record's mode stays beside it, so a narrower send leaves no hold. A change of settings taken here replaces all of it,
    /// and a send under way brings none of it back.
    #[tokio::test]
    async fn only_a_change_taken_here_replaces_one_node_left() {
        let mut fake = OnFake::new(json!({ "reply": "Done" })).await;
        fake.turn("full-access").await;
        let left = |mode: &str| json!({ "modelId": "another-model", "reasoningEffort": "high", "runtimeMode": mode, "speed": null, "fastMode": false });
        for (confirmed, mode) in [(Some("full-access"), "full-access"), (None, "auto-accept-edits")] {
            fake.left_by_node(confirmed, left(mode)).await;
            fake.turn("approval-required").await;
            fake.turn("approval-required").await;
            assert_eq!((&fake.saved()[PENDING_SETTINGS], fake.saved()["runtimeMode"].as_str()), (&left(mode), confirmed));
            assert_eq!(fake.session(), json!(["untrusted", "user", "read-only"]));
        }
        fake.choose("approval-required").await.unwrap();
        assert_eq!((fake.saved().get(PENDING_SETTINGS), &fake.saved()["runtimeMode"]), (None, &json!("approval-required")));

        fake.left_by_node(Some("approval-required"), left("approval-required")).await;
        fake.script(json!({ "reject": "thread/resume" }));
        assert_eq!(fake.choose("auto").await.unwrap_err(), CHANGE_UNCONFIRMED);
        assert_eq!(fake.record().unwrap().extra[PENDING_SETTINGS], left("approval-required"));
        fake.script(json!({ "reply": "Done" }));
        fake.choose("auto").await.unwrap();
        assert_eq!((fake.saved().get(PENDING_SETTINGS), &fake.saved()["runtimeMode"]), (None, &json!("auto")));

        fake.left_by_node(Some("auto"), left("auto")).await;
        fake.script(json!({ "reply": "Done", "holdReply": "thread/resume" }));
        let (sent, ()) = tokio::join!(fake.send("auto"), async {
            fake.waiting_on_codex().await;
            fake.configure(None, Some("auto"), Some("low")).await.unwrap();
            assert_eq!(fake.saved().get(PENDING_SETTINGS), None);
            std::fs::write(fake.data.path().join("control.json"), json!({ "id": "1", "type": "release-reply", "method": "thread/resume" }).to_string()).unwrap();
        });
        sent.unwrap();
        fake.turn_over().await;
        assert_eq!(fake.saved().get(PENDING_SETTINGS), None);
        fake.adapter.disconnect().await.unwrap();
    }

    /// No message joins a turn that runs in another mode than its thread's, and no mode changes under a turn.
    #[tokio::test]
    async fn a_running_turn_takes_no_message_in_another_mode_and_no_change_of_mode() {
        let fake = OnFake::new(json!({})).await;
        fake.send("full-access").await.unwrap();
        assert_eq!(fake.send("approval-required").await.unwrap_err(), TURN_IN_ANOTHER_MODE);
        assert_eq!(fake.choose("approval-required").await.unwrap_err(), CHANGE_WHILE_BUSY);
        fake.send("full-access").await.unwrap();
        assert_eq!(fake.asked(&THREAD_CALLS).iter().map(|request| &request[0]).collect::<Vec<_>>(), ["thread/start", "turn/start", "turn/steer"]);
        assert_eq!(fake.saved()["runtimeMode"], "full-access");
        fake.adapter.disconnect().await.unwrap();
    }

    /// Codex has no saved session to load again where it refused the first message, so that session is forgotten, and the next
    /// send starts one in the mode the thread then has.
    #[tokio::test]
    async fn a_session_whose_first_message_codex_refused_is_not_loaded_again() {
        let fake = OnFake::new(json!({ "reject": "turn/start" })).await;
        assert_eq!(fake.send("full-access").await.unwrap_err(), "Synthetic rejection");
        assert!(fake.record().is_none());
        fake.choose("approval-required").await.unwrap();
        fake.send("approval-required").await.unwrap();
        assert_eq!(
            fake.asked(&["thread/start", "thread/resume"]),
            [json!(["thread/start", "never", "user", "danger-full-access"]), json!(["thread/start", "untrusted", "user", "read-only"])]
        );
        assert_eq!(fake.saved()["runtimeMode"], "approval-required");
        fake.adapter.disconnect().await.unwrap();
    }

    /// A fork Codex does not confirm makes no thread, and is told as a copy Codex may have kept, except where Codex refused to
    /// make one. One it confirms has its session loaded for its first send.
    #[tokio::test]
    async fn a_fork_codex_does_not_confirm_makes_no_thread() {
        let mut fake = OnFake::new(json!({ "reply": "Done" })).await;
        fake.turn("full-access").await;
        let source = fake.adapter.shared.records.lock().unwrap().remove("t").unwrap();
        fake.adapter.shared.records.lock().unwrap().insert("source".into(), source);
        fake.adapter.stop_thread_process("t").await;
        let fork = || {
            fake.adapter.fork_thread(ThreadForkRequest {
                thread_id: "t".into(),
                source_thread_id: "source".into(),
                record_seed: crate::provider::ThreadRecordSeed { project_id: "project-1".into(), title: "Fix the build".into(), created_at: "2026-12-01T10:00:00.000Z".into() },
                cwd: fake.data.path().to_string_lossy().into_owned(),
                model_id: "fixture-model".into(),
                reasoning_effort: Some("low".into()),
                runtime_mode: Some("approval-required".into()),
                agent_id: None,
                message_id: None,
            })
        };
        let unconfirmed = other_settings().into_iter().map(|reply| (json!({ "threadForkSettings": reply }), None));
        let refusal = (json!({ "reject": "thread/fork" }), Some("Codex could not copy this conversation, so nothing was made. Try again."));
        for (script, refused) in unconfirmed.chain([refusal]) {
            fake.script(script.clone());
            // The end of this turn is told as the fork's app-server is let go, which keeps no other thread from its own.
            fake.adapter.shared.active_turns.lock().unwrap().insert("t".into(), "turn".into());
            let (answer, free) = tokio::join!(fork(), async {
                while !matches!(fake.events.recv().await.unwrap(), ProviderEvent::TurnCompleted { .. }) {}
                fake.adapter.thread_procs.try_lock().is_ok()
            });
            assert!(free, "{script}");
            match refused {
                Some(words) => assert_eq!(answer.unwrap_err(), words),
                None => assert!(matches!(answer.unwrap(), ThreadForkResult { accepted: false, history_error: None, .. }), "{script}"),
            }
            assert!(fake.record().is_none() && !fake.has_app_server().await, "{script}");
        }
        // Codex gone before it answers may have made the copy too. One that refused first made none, though it is gone by now.
        for refused in [false, true] {
            fake.script(json!({ "hangOn": "thread/fork" }));
            let (answer, ()) = tokio::join!(fork(), async {
                let proc = fake.waiting_on_codex().await;
                if refused {
                    proc.life.end();
                    let (_, owed) = proc.pending_outbound.lock().unwrap().drain().next().unwrap();
                    owed.send(Err("Synthetic rejection".into())).unwrap();
                } else {
                    proc.child.lock().unwrap().as_mut().unwrap().start_kill().unwrap();
                }
            });
            assert_eq!((answer.is_err(), answer.is_ok_and(|fork| fork.accepted)), (refused, false));
            assert!(fake.record().is_none());
        }
        fake.script(json!({}));
        assert!(fork().await.unwrap().accepted);
        fake.send("approval-required").await.unwrap();
        assert!(fake.asked(&["thread/resume"]).is_empty());
        fake.adapter.disconnect().await.unwrap();
    }

    /// A thread's start, resume and fork config carry its servers as Node's `threadConfig` writes them.
    #[test]
    fn a_threads_start_and_resume_carry_its_tool_servers_as_node_writes_them() {
        let data = tempfile::tempdir().unwrap();
        let server = |name: &str, timeout_ms: Option<u64>| ScopedServer {
            server: crate::thread_tools::ThreadMcpServer {
                name: name.into(),
                url: "http://127.0.0.1:4100/mcp".into(),
                headers: vec![crate::thread_tools::McpHeader { name: "Authorization".into(), value: "Bearer t".into() }],
            },
            tool_names: vec!["tell_watcher".into()],
            timeout_ms,
        };
        let scoped = [server("sotto_watcher", None), server("sotto_setup", Some(300_001))];
        let start = build_codex_thread_start_params(data.path(), "/work", "gpt-5", "approval-required", "low", None, &scoped);
        assert_eq!(
            start["config"]["mcp_servers"],
            json!({
                "sotto_watcher": { "url": "http://127.0.0.1:4100/mcp", "default_tools_approval_mode": "approve", "http_headers": { "Authorization": "Bearer t" } },
                "sotto_setup": { "url": "http://127.0.0.1:4100/mcp", "tool_timeout_sec": 301, "default_tools_approval_mode": "approve", "http_headers": { "Authorization": "Bearer t" } },
            })
        );
        let resume = build_codex_thread_resume_params(data.path(), "/work", "codex-1", "gpt-5", "approval-required", "low", None, &scoped[..1]);
        assert_eq!(resume["config"]["mcp_servers"]["sotto_watcher"]["url"], "http://127.0.0.1:4100/mcp");
        assert_eq!(build_codex_thread_config(data.path(), "/work", "low", &scoped[..1])["mcp_servers"], resume["config"]["mcp_servers"]);
    }

    #[test]
    fn codex_persists_message_identities_bounds_cache_and_resolves_hashed_agent_ids() {
        let dir = tempfile::tempdir().unwrap();
        let shared = CodexSharedState::new(dir.path().to_path_buf());
        let sotto_tid = "11111111-1111-4111-8111-111111111301";
        let native_tid = "codex-native-1";
        shared.records.lock().unwrap().insert(
            sotto_tid.into(),
            CodexThreadRecord {
                codex_thread_id: native_tid.into(),
                cwd: "/tmp/proj".into(),
                model_id: Some("gpt-5-codex".into()),
                reasoning_effort: Some("medium".into()),
                runtime_mode: Some("approval-required".into()),
                extra: Map::new(),
            },
        );
        shared.native_to_sotto.lock().unwrap().insert(native_tid.into(), sotto_tid.into());

        // L4: `item/completed` persists `messageIdentities` so a reloaded state after host restart still has the turn mapping.
        let (tx, mut rx) = mpsc::unbounded_channel();
        *shared.events_tx.lock().unwrap() = Some(tx);
        shared.handle_notification(
            "item/started",
            json!({
                "threadId": native_tid,
                "turnId": "turn-42",
                "item": { "type": "agentMessage", "id": "item-42", "text": "Part 1" }
            }),
        );
        shared.handle_notification(
            "item/completed",
            json!({
                "threadId": native_tid,
                "turnId": "turn-42",
                "item": { "type": "agentMessage", "id": "item-42", "text": "Part 1 done" }
            }),
        );
        let mut emitted_msg_id = None;
        while let Ok(ev) = rx.try_recv() {
            if let ProviderEvent::MessageAdded { message, .. } | ProviderEvent::MessageReplaced { message, .. } = ev {
                emitted_msg_id = Some(message.id);
            }
        }
        let msg_id = emitted_msg_id.expect("emitted assistant message id");

        let reloaded = CodexSharedState::new(dir.path().to_path_buf());
        let rec = reloaded.records.lock().unwrap().get(sotto_tid).cloned().expect("reloaded record");
        let idents = rec.extra.get("messageIdentities").and_then(Value::as_array).expect("persisted messageIdentities");
        assert_eq!(idents.len(), 1);
        assert_eq!(idents[0]["turnId"], "turn-42");
        assert_eq!(idents[0]["ordered"], true);
        assert_eq!(idents[0]["sealed"], false);
        assert_eq!(idents[0]["messages"][0]["id"], msg_id);
        assert_eq!(idents[0]["messages"][0]["nativeIds"][0], "item-42");
        assert_eq!(idents[0]["messages"][0]["role"], "assistant");
        assert_eq!(idents[0]["messages"][0]["complete"], true);
        assert_eq!(idents[0]["messages"][0]["digest"].as_str().map(str::len), Some(64));
        assert!(idents[0]["messages"][0]["createdAt"].as_str().is_some_and(|s| !s.is_empty()));

        // N5: `message_turns` stays bounded at `MAX_CODEX_MESSAGE_TURNS_PER_THREAD` per thread.
        for i in 0..(MAX_CODEX_MESSAGE_TURNS_PER_THREAD + 25) {
            shared.record_message_turn(sotto_tid, &format!("m-{i}"), &format!("t-{i}"));
        }
        {
            let map = shared.message_turns.lock().unwrap();
            assert_eq!(map.get(sotto_tid).unwrap().len(), MAX_CODEX_MESSAGE_TURNS_PER_THREAD);
        }
        assert!(shared.lookup_message_turn(sotto_tid, "m-0").is_none());
        assert_eq!(
            shared.lookup_message_turn(sotto_tid, &format!("m-{}", MAX_CODEX_MESSAGE_TURNS_PER_THREAD + 24)).as_deref(),
            Some(format!("t-{}", MAX_CODEX_MESSAGE_TURNS_PER_THREAD + 24).as_str())
        );

        // L5: `find_codex_agent_thread` matches Node's hashed `codex-agent-<sha256(JSON.stringify([native]))>` ids.
        let hashed_receiver = codex_agent_id("child-thread-alpha");
        let hashed_state = codex_agent_id("child-thread-beta");
        assert!(hashed_receiver.starts_with("codex-agent-"));
        assert_eq!(hashed_receiver.len(), "codex-agent-".len() + 64);
        let turns = vec![json!({
            "id": "turn-1",
            "status": "completed",
            "items": [{
                "type": "collabAgentToolCall",
                "id": "call-1",
                "receiverThreadIds": ["child-thread-alpha"],
                "agentsStates": { "child-thread-beta": { "status": "completed" } }
            }]
        })];
        assert_eq!(find_codex_agent_thread(&turns, &hashed_receiver).as_deref(), Some("child-thread-alpha"));
        assert_eq!(find_codex_agent_thread(&turns, &hashed_state).as_deref(), Some("child-thread-beta"));
        assert!(find_codex_agent_thread(&turns, "codex-agent-missing").is_none());
    }
}
