use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::{JoinHandle, JoinSet};
use uuid::Uuid;

use crate::provider::{
    AnswerRequestInput, BoxFuture, ProviderAdapter, ProviderEvent, SendMessageAck,
    SendMessageRequest, SessionMode,
};
use crate::stores::StoredMessage;
use crate::thread_tools::{ScopedServer, ThreadTools};
use crate::workspace::{
    now_iso, parse_public_provider_entity_id, public_provider_entity_id,
    AgentCapabilities, AgentModel, AgentProviderStatus, ClientUpdateRow,
};

pub const OPENCODE_THREADS_FILE: &str = "opencode-threads.json";

/// How long a thread's server may sit idle before it is stopped, and how often that is looked for: Node's
/// `SessionReaper` defaults, which its OpenCode adapter keeps.
const SESSION_IDLE: Duration = Duration::from_secs(30 * 60);
const REAPER_SWEEP: Duration = Duration::from_secs(5 * 60);
/// How long a prompt not yet seen running keeps its thread's server, from when it was sent or its answer was lost: Node's
/// `UNCONFIRMED_PROMPT_HOLD_MS`. OpenCode may take it after Sotto stopped waiting, and stopping the server then would end
/// that turn.
const UNCONFIRMED_PROMPT_HOLD: Duration = Duration::from_secs(60);
/// How long a thread's new server may take to open its event stream, which it does before anything is asked of it.
const STREAM_OPEN_TIMEOUT: Duration = Duration::from_secs(15);
/// How long a thread's event stream may say nothing before its server is taken as gone: OpenCode writes a heartbeat every
/// 15 seconds (Node's `STREAM_SILENCE_MS`).
const STREAM_SILENCE: Duration = Duration::from_secs(45);
/// The most background work one thread's server is tracked for, as Node's `MAX_BACKGROUND_WORK`.
const MAX_BACKGROUND_WORK: usize = 64;
/// What a turn whose server stopped under it says, as Node's `SERVER_LOST`.
const SERVER_LOST: &str = "OpenCode stopped before this reply finished, so it may be cut short. Send a message to carry on.";
/// How long OpenCode may take to connect one of Sotto's tool servers, from its add to its listing as connected: it may
/// hold the add while it connects, or answer it at once and list the server as pending until it has (Node's
/// `TOOL_CONNECT_TIMEOUT_MS`).
const TOOL_CONNECT_TIMEOUT: Duration = Duration::from_secs(45);
/// How often the tool servers OpenCode lists as pending are read again.
const TOOL_SETTLE_POLL: Duration = Duration::from_millis(250);
/// How long a send waits for its server's tool servers before it goes without them. Sotto's servers answer at once, so
/// they are in place well inside this; a connect that hangs never holds a prompt longer, and the tools join a later step.
const TOOL_SEND_GRACE: Duration = Duration::from_secs(2);
/// How long taking the tool servers off may take, retries included, as a thread's session ends; its server is stopped
/// whatever the answer.
const TOOL_REMOVE_TIMEOUT: Duration = Duration::from_secs(3);

/// The permission modes an OpenCode thread is offered, as Node's `opencodeRuntimeModes`. There is no Auto: OpenCode has no
/// mode of its own that matches it.
const MODES: [&str; 3] = ["approval-required", "auto-accept-edits", "full-access"];
/// Node's words for a mode that is none of them, for a settings change while the thread works, and for a provider session
/// OpenCode no longer has.
const MODE_UNSUPPORTED: &str = "That permission mode is not supported by this provider.";
const THREAD_BUSY: &str = "Wait for this OpenCode thread to finish and answer its pending requests before changing its settings.";
const SESSION_GONE: &str = "OpenCode no longer has this thread’s provider session. Nothing was changed.";
/// A send whose thread's provider session could not be put in the mode the thread shows.
const MODE_NOT_SET: &str = "OpenCode did not confirm this thread’s permission mode, so your message was not sent. Send it again, or choose another mode first.";
/// A change of mode OpenCode refused.
const MODE_REFUSED: &str = "OpenCode refused that permission mode, so this thread stays in the one it shows. Nothing was lost. Choose a mode again, or carry on in this one.";
/// A change of mode OpenCode never answered. Its server is stopped, since the change may have been made, or still be.
const MODE_UNKNOWN: &str = "OpenCode did not say whether it took that permission mode, so this thread stays in the one it shows. Sotto stopped this thread’s OpenCode, so it can’t report on background work it started. The conversation is kept. Choose the mode again, or send your next message.";

#[derive(Debug, Clone)]
pub struct OpenCodeAdapterConfig {
    pub data_directory: PathBuf,
    pub executable: String,
    pub args: Vec<String>,
    pub request_timeout_ms: u64,
    pub use_cli_lookup: bool,
    /// How long a side call has (Node's `SIDE_WRITING_TIMEOUT_MS`); a test shortens it.
    pub side_writing_deadline: Duration,
    /// How long a thread's server may sit idle before it is stopped (Node's `sessionIdleMs`); a test shortens it.
    pub session_idle: Duration,
    /// How often idle and outdated thread servers are looked for (Node's `reaperSweepMs`); a test shortens it.
    pub reaper_sweep: Duration,
    /// How long a thread's event stream may be silent before its server is taken as gone; a test shortens it.
    pub stream_silence: Duration,
}

impl OpenCodeAdapterConfig {
    pub fn native(data_directory: PathBuf) -> Self {
        Self {
            data_directory,
            executable: "opencode".into(),
            args: vec![
                "serve".into(),
                "--hostname=127.0.0.1".into(),
                "--port=0".into(),
            ],
            request_timeout_ms: 30_000,
            use_cli_lookup: true,
            side_writing_deadline: crate::side_writing::SIDE_WRITING_DEADLINE,
            session_idle: SESSION_IDLE,
            reaper_sweep: REAPER_SWEEP,
            stream_silence: STREAM_SILENCE,
        }
    }

    pub fn fake(data_directory: PathBuf, fake_script: PathBuf) -> Self {
        Self {
            data_directory: data_directory.clone(),
            executable: std::env::var("SOTTO_NODE_BIN").unwrap_or_else(|_| "node".into()),
            args: vec![
                fake_script.to_string_lossy().into_owned(),
                data_directory.to_string_lossy().into_owned(),
                "--port=0".into(),
            ],
            request_timeout_ms: 3_000,
            use_cli_lookup: false,
            side_writing_deadline: crate::side_writing::SIDE_WRITING_DEADLINE,
            session_idle: SESSION_IDLE,
            reaper_sweep: REAPER_SWEEP,
            stream_silence: STREAM_SILENCE,
        }
    }

    /// The data folder every server of Sotto's is given as `XDG_DATA_HOME`, where OpenCode keeps its database.
    fn data_home(&self) -> PathBuf {
        if self.use_cli_lookup {
            self.data_directory.join("opencode").join("data")
        } else {
            self.data_directory.join("xdg-data")
        }
    }

    /// OpenCode's database in that folder (Node's `opencodeDatabase`): while it is missing, the next server to start
    /// runs its migrations.
    fn database(&self) -> PathBuf {
        self.data_home().join("opencode").join("opencode.db")
    }
}

/// What Node's `opencode-threads.json` requires of a record beyond the thread's own facts (ADR-0214): a `createToken`,
/// which Node uses only to find a session whose creation answer was lost, and the mode the thread runs in.
fn opencode_node_record_defaults(mode: &str) -> Vec<(&'static str, Value)> {
    vec![("createToken", Value::String(Uuid::new_v4().to_string())), (RECORD_MODE, json!(mode))]
}

/// The mode a thread that shows `shown` runs in: that one, or Ask for approval where it shows none or one OpenCode has no
/// rules for, as Node runs them. An earlier build of this host offered Auto, so saved threads may show it.
fn mode_for(shown: Option<&str>) -> &'static str {
    MODES.into_iter().find(|mode| shown == Some(*mode)).unwrap_or("approval-required")
}

/// Where a thread's record keeps its mode, which Node's record requires.
const RECORD_MODE: &str = "runtimeMode";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenCodeThreadRecord {
    session_id: String,
    #[serde(default)]
    cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<String>,
    /// Every field Node's record has that this one does not model, kept as they were so a rollback to Node finds its
    /// record whole (ADR-0214).
    #[serde(default, flatten)]
    extra: Map<String, Value>,
}

#[derive(Debug, Clone)]
enum PendingOpenCodeRequest {
    Permission {
        sotto_thread_id: String,
        native_session_id: String,
        permission_id: String,
    },
    Form {
        sotto_thread_id: String,
        native_session_id: String,
        form_id: String,
        field_keys: Vec<String>,
    },
}

impl PendingOpenCodeRequest {
    /// The Sotto thread whose server asked it.
    fn thread_id(&self) -> &str {
        match self {
            Self::Permission { sotto_thread_id, .. } | Self::Form { sotto_thread_id, .. } => sotto_thread_id,
        }
    }
}

/// One thread's background work on its own server, as OpenCode 2.3.0 reports it (Node's `OpenCodeBackgroundWork`,
/// #2635). A subagent's `task` call, or a shell call moved to the background, succeeds at once with `status: running`
/// in its metadata, naming the child session (`sessionID`) or the shell (`shellID`); the child's own run ending, or
/// `shell.exited` with that ID, is its end. OpenCode then wakes the thread's session to report it, so an ended one is
/// held until that session's next run ends. Only whether it holds the server is kept: nothing is saved, and a new
/// server starts with none.
#[derive(Default)]
struct BackgroundWork {
    /// By what ends it, `session:<child session>` or `shell:<shell ID>`.
    work: HashMap<String, Work>,
    /// Endings that came before their call's success, as a quick shell's can: that call left nothing running.
    ended_early: VecDeque<String>,
}

/// Where one piece of background work is.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Work {
    Running,
    /// Ended, and OpenCode is waking the thread's session to report it.
    Reporting,
}

impl BackgroundWork {
    /// Whether anything still runs, or is still being reported: the server must not be stopped under it.
    fn holds(&self) -> bool {
        !self.work.is_empty()
    }

    /// A tool call of the thread's session succeeded with `metadata`; whether it left work in the background.
    fn started(&mut self, metadata: Option<&Value>) -> bool {
        let Some(meta) = metadata.filter(|meta| meta.get("status").and_then(Value::as_str) == Some("running")) else {
            return false;
        };
        if self.work.len() >= MAX_BACKGROUND_WORK {
            return false;
        }
        let native = |key: &str| meta.get(key).and_then(Value::as_str).filter(|id| !id.is_empty() && id.len() <= 512);
        let Some(key) = native("sessionID").map(|child| format!("session:{child}")).or_else(|| native("shellID").map(|shell| format!("shell:{shell}"))) else {
            return false;
        };
        if self.work.contains_key(&key) {
            return false;
        }
        if let Some(early) = self.ended_early.iter().position(|ended| *ended == key) {
            self.ended_early.remove(early);
            return false;
        }
        self.work.insert(key, Work::Running);
        true
    }

    /// A child session's run, or a shell, ended.
    fn ended(&mut self, key: String) {
        match self.work.get_mut(&key) {
            Some(work) => *work = Work::Reporting,
            None => {
                self.ended_early.push_back(key);
                if self.ended_early.len() > MAX_BACKGROUND_WORK {
                    self.ended_early.pop_front();
                }
            }
        }
    }

    /// The thread's session finished a run: what it was woken to report has been reported.
    fn reported(&mut self) {
        self.work.retain(|_, work| *work == Work::Running);
    }
}

/// Where a thread's server sends what its event stream says: that thread, and only its own provider session's events.
struct ServerEvents {
    shared: Arc<OpenCodeSharedState>,
    thread_id: String,
    /// The thread's server's `session_rules`, which its provider session reporting others puts in doubt.
    session_rules: SessionRules,
}

/// Each reply still streaming, by its thread and OpenCode's message ID.
type StreamingReplies = HashMap<(String, String), StreamingReply>;

/// One reply still streaming.
#[derive(Default)]
struct StreamingReply {
    /// The Sotto message it shows as.
    sotto_id: String,
    /// Its text so far.
    text: String,
    /// Whether the message was added yet; later text is appended to it.
    added: bool,
}

/// One rule of a provider session's rule set, as its action, resource and effect.
type Rule = (String, String, String);

/// What a thread's server knows of its provider session's rule set.
type SessionRules = Arc<Mutex<KnownRules>>;

#[derive(Debug, Default)]
struct KnownRules {
    /// The rule set it holds, as OpenCode answered last; `None` until then, while a change is asked for or unanswered, and
    /// once the session has reported another.
    held: Option<Vec<Rule>>,
    /// The change OpenCode was last asked for, until the next `set_rules`. The session reporting just that is its echo.
    asked: Option<Vec<Rule>>,
    /// Counts the reports of other rules, so an answer one overtook is not taken for what the session holds.
    reports: u64,
    /// The latest change OpenCode never answered. It may still make it, over a later one, until this server ends. Each was
    /// asked for only where the one before was no wider, so the latest stands for them all.
    unanswered: Option<Vec<Rule>>,
}

impl KnownRules {
    /// The session reported a rule set, `None` where it does not read. A report can come late, after the answer to a newer
    /// change, so it never says what the session holds: one of other rules only puts what is known in doubt.
    fn reported(&mut self, rules: Option<&[Rule]>) {
        if rules.is_none() || rules != self.held.as_deref().or(self.asked.as_deref()) {
            self.held = None;
            self.reports += 1;
        }
    }
}

/// Why a thread's provider session could not be given its rule set.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RulesNotSet {
    /// OpenCode no longer has the provider session.
    Gone,
    Refused,
    /// OpenCode never answered, so it may have made the change, or still make it, or accepted it and then did not say that
    /// the session holds it.
    Unanswered,
}

/// One `opencode serve` process of Sotto's: a thread's own (ADR-0038, ADR-0087), with its event stream, or a short-lived
/// one the connect check and the update check read the client on, with none.
struct OpenCodeServerHandle {
    port: u16,
    auth_header: String,
    child: Mutex<Option<Child>>,
    sse_task: Mutex<Option<JoinHandle<()>>>,
    /// Set as the server is being stopped: nothing its event stream says after is read.
    closing: Arc<AtomicBool>,
    /// Set when its event stream ended, which a thread's server only does when it has gone.
    stream_ended: Arc<AtomicBool>,
}

impl OpenCodeServerHandle {
    /// Starts a server in `cwd` and, for a thread's server, opens its event stream before it answers anything, so nothing
    /// asked of it after can be missed (Node's `stream.connected`). A stream that does not open stops the server again.
    async fn start(
        config: &OpenCodeAdapterConfig,
        cwd: &Path,
        events: Option<ServerEvents>,
    ) -> Result<Arc<Self>, String> {
        let mut pw_bytes = [0u8; 18];
        rand::thread_rng().fill_bytes(&mut pw_bytes);
        let password = URL_SAFE_NO_PAD.encode(pw_bytes);
        let auth_header = format!(
            "Basic {}",
            STANDARD.encode(format!("opencode:{password}").as_bytes())
        );

        let resolved = if config.use_cli_lookup {
            let opts = crate::cli_lookup::CliLookupOptions::from_process_env();
            Some(
                crate::cli_lookup::resolve_provider_cli("opencode", &config.data_directory, &opts)
                    .ok_or_else(|| {
                        "Install OpenCode and sign in before connecting this provider.".to_string()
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
        if config.use_cli_lookup {
            let oc_base = config.data_directory.join("opencode");
            let oc_data = oc_base.join("data");
            let oc_config = oc_base.join("config");
            let oc_state = oc_base.join("state");
            let oc_cache = oc_base.join("cache");
            for d in [&oc_data, &oc_config, &oc_state, &oc_cache] {
                let _ = fs::create_dir_all(d);
            }
            cmd.env("XDG_DATA_HOME", &oc_data)
                .env("XDG_CONFIG_HOME", &oc_config)
                .env("XDG_STATE_HOME", &oc_state)
                .env("XDG_CACHE_HOME", &oc_cache)
                .env("OPENCODE_CONFIG_CONTENT", r#"{"share":"disabled","update":"disable"}"#)
                .env("OPENCODE_DISABLE_AUTOUPDATE", "1");
        } else {
            let xdg_data = config.data_home();
            let _ = fs::create_dir_all(&xdg_data);
            cmd.env("XDG_DATA_HOME", &xdg_data);
        }
        // A thread's server runs in its folder, as Node starts it there; one whose folder is gone starts where Sotto does.
        if cwd.is_dir() {
            cmd.current_dir(cwd);
        }
        cmd.args(&config.args)
            .env("OPENCODE_PASSWORD", &password)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|_| {
            "Could not start OpenCode. Check its installation and try again.".to_string()
        })?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "OpenCode stdout unavailable.".to_string())?;

        let mut lines = BufReader::new(stdout).lines();
        let port = tokio::time::timeout(Duration::from_secs(15), async {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(pos) = line.find("http://127.0.0.1:") {
                    let rest = &line[pos + "http://127.0.0.1:".len()..];
                    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
                    if let Ok(p) = digits.parse::<u16>() {
                        return Ok(p);
                    }
                }
            }
            Err("OpenCode exited before printing its listener port.".to_string())
        })
        .await
        .map_err(|_| "OpenCode did not start listening in time.".to_string())??;

        // Keep draining stdout so the child never blocks on a full stdout pipe.
        tokio::spawn(async move {
            while let Ok(Some(_)) = lines.next_line().await {}
        });

        let server = Arc::new(Self {
            port,
            auth_header,
            child: Mutex::new(Some(child)),
            sse_task: Mutex::new(None),
            closing: Arc::new(AtomicBool::new(false)),
            stream_ended: Arc::new(AtomicBool::new(false)),
        });
        if let Some(events) = events {
            let (opened_tx, opened) = oneshot::channel();
            let auth = server.auth_header.clone();
            let closing = Arc::clone(&server.closing);
            let own = Arc::downgrade(&server);
            let silence = config.stream_silence;
            let task = tokio::spawn(async move {
                let _ = run_sse_loop(port, &auth, &events, &closing, opened_tx, silence).await;
                // A stream Sotto did not close ends only when its server has gone (Node's `stream.ended` with an error).
                if let Some(server) = own.upgrade() {
                    server.stream_ended.store(true, Ordering::SeqCst);
                    events.shared.process_lost(&events.thread_id, &server);
                }
            });
            *server.sse_task.lock().unwrap() = Some(task);
            if !matches!(tokio::time::timeout(STREAM_OPEN_TIMEOUT, opened).await, Ok(Ok(()))) {
                server.shutdown().await;
                return Err("OpenCode started but did not open its event stream.".into());
            }
        }
        Ok(server)
    }

    /// Whether the server can still be asked anything: not being stopped, its process still running, and its event
    /// stream, where it has one, still open.
    fn is_running(&self) -> bool {
        if self.closing.load(Ordering::SeqCst) || self.stream_ended.load(Ordering::SeqCst) {
            return false;
        }
        self.child
            .lock()
            .unwrap()
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(None)))
    }

    async fn http_json(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        timeout_ms: u64,
    ) -> Result<(u16, Value), String> {
        let started = Instant::now();
        let total = Duration::from_millis(timeout_ms);
        let wait_limit = total.min(Duration::from_secs(30));
        let mut attempt: u64 = 0;
        loop {
            let remaining = total.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                return Err(format!("timeout:{method}:{path}"));
            }
            let req_fut = http_request_loopback(self.port, method, path, &self.auth_header, body);
            let (status, parsed) = match tokio::time::timeout(remaining, req_fut).await {
                Ok(Ok(res)) => res,
                Ok(Err(e)) => return Err(e),
                Err(_) => return Err(format!("timeout:{method}:{path}")),
            };
            if is_wait_503(status, &parsed) && started.elapsed() < wait_limit {
                let delay = Duration::from_millis((250 * (attempt + 1)).min(1_000));
                let sleep_for = delay.min(wait_limit.saturating_sub(started.elapsed()));
                if !sleep_for.is_zero() {
                    tokio::time::sleep(sleep_for).await;
                    attempt += 1;
                    continue;
                }
            }
            return Ok((status, parsed));
        }
    }

    /// Ends the server without waiting for its process, for where nothing can wait.
    fn kill_now(&self) {
        self.closing.store(true, Ordering::SeqCst);
        if let Some(task) = self.sse_task.lock().unwrap().take() {
            task.abort();
        }
        if let Some(mut child) = self.child.lock().unwrap().take() {
            let _ = child.start_kill();
            // Dropped unwaited, the killed child is reaped by tokio in the background, as it reaps any child dropped
            // that way; it was started with `kill_on_drop` besides.
        }
    }

    async fn shutdown(&self) {
        self.closing.store(true, Ordering::SeqCst);
        if let Some(task) = self.sse_task.lock().unwrap().take() {
            task.abort();
        }
        let child = self.child.lock().unwrap().take();
        if let Some(mut c) = child {
            let _ = c.kill().await;
        }
    }
}

/// A thread's own server (ADR-0038, ADR-0087): OpenCode keeps MCP servers per process and per folder, and every
/// provider session in that folder sees them, so no two threads share one.
struct ThreadServer {
    handle: Arc<OpenCodeServerHandle>,
    /// The client revision it started on: one older than the adapter's is outdated, and moves to a fresh server as soon
    /// as its thread is not busy (Node's `revision` and `stopOutdated`).
    revision: u64,
    /// Sotto's tool servers given to it, for the folder they were given for.
    tools: Mutex<GivenTools>,
    session_rules: SessionRules,
    /// Changes to the provider session's rule set, one at a time. A send holds it until its prompt is answered, so the
    /// rules the prompt was sent under are the ones it was checked against.
    rules_turn: Arc<tokio::sync::Mutex<()>>,
}

/// What a thread's server was given of Sotto's tool servers (Node's `toolsFolder`, `toolServers` and `toolActions`). It
/// holds names and permission actions only: a server's token goes to OpenCode and is never kept here.
#[derive(Default)]
struct GivenTools {
    /// The folder they were given for, the one its thread's provider session works in.
    folder: Option<String>,
    /// Every server it was asked to add, which are taken off again when the thread's session ends.
    names: Vec<String>,
    /// The permission actions of the servers it was given and connected, the only ones its rule set allows.
    actions: Vec<String>,
    /// Told once the servers are given and the rule set brought in line; a send waits a moment for it.
    settled: Option<watch::Receiver<bool>>,
}

/// A command running for a thread, which keeps its server from being stopped as idle or outdated until it ends (Node's
/// `hold`). Letting it go stops the thread's server if that server is outdated and the thread is idle now.
struct ThreadHold {
    shared: Arc<OpenCodeSharedState>,
    thread_id: String,
}

impl Drop for ThreadHold {
    fn drop(&mut self) {
        {
            let mut holds = self.shared.holds.lock().unwrap();
            match holds.get_mut(&self.thread_id) {
                Some(count) if *count > 1 => *count -= 1,
                _ => {
                    holds.remove(&self.thread_id);
                }
            }
        }
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(Arc::clone(&self.shared).stop_outdated());
        }
    }
}

struct OpenCodeSharedState {
    data_directory: PathBuf,
    events_tx: Mutex<Option<mpsc::UnboundedSender<ProviderEvent>>>,
    status: Mutex<AgentProviderStatus>,
    models: Mutex<Vec<AgentModel>>,
    client_update: Mutex<Option<ClientUpdateRow>>,
    records: Mutex<HashMap<String, OpenCodeThreadRecord>>,
    /// Whether the last save of `records` failed, so the file is behind them.
    unsaved: AtomicBool,
    native_to_sotto: Mutex<HashMap<String, String>>,
    active_turns: Mutex<HashMap<String, (String, Value)>>,
    last_user_msg: Mutex<HashMap<String, String>>,
    streaming_msgs: Mutex<StreamingReplies>,
    pending_requests: Mutex<HashMap<String, PendingOpenCodeRequest>>,
    /// Each thread's own server, by Sotto thread ID. Other locks are taken while it is held: the sweep and
    /// `stop_outdated` call `busy` under it, which takes `holds`, `active_turns`, `background`, `pending_requests` and
    /// `awaiting_turn`; they call `let_go`, which takes `streaming_msgs` and `starting` too; the sweep takes `activity`;
    /// and `thread_server` takes `status` and its new server's own `child`. So none of those is ever held while taking
    /// it; a thread's start gate may be.
    servers: Mutex<HashMap<String, Arc<ThreadServer>>>,
    /// One start at a time for each thread, so a thread never gets two servers.
    starting: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// When each thread's server last had activity of its own: a command, an event, or a sweep that found it busy.
    activity: Mutex<HashMap<String, Instant>>,
    /// The commands running for each thread (`ThreadHold`).
    holds: Mutex<HashMap<String, usize>>,
    /// When each thread's prompt not yet seen running was sent, or its answer lost (`UNCONFIRMED_PROMPT_HOLD`).
    awaiting_turn: Mutex<HashMap<String, Instant>>,
    /// Each thread's background work on its own server (#2635).
    background: Mutex<HashMap<String, BackgroundWork>>,
    /// Bumped when the client on disk changes: every thread server started before is outdated.
    revision: AtomicU64,
    /// Bumped by each disconnect, so a server whose start it overtook is stopped rather than kept.
    generation: AtomicU64,
    session_idle: Duration,
}

impl OpenCodeSharedState {
    fn new(data_directory: PathBuf, session_idle: Duration) -> Self {
        let records = load_opencode_records(&data_directory);
        let mut native_to_sotto = HashMap::new();
        for (sotto_id, rec) in &records {
            native_to_sotto.insert(rec.session_id.clone(), sotto_id.clone());
        }
        Self {
            data_directory,
            events_tx: Mutex::new(None),
            status: Mutex::new(AgentProviderStatus {
                id: "opencode".into(),
                name: "OpenCode".into(),
                connection: "disconnected".into(),
                version: String::new(),
                capabilities: opencode_capabilities(),
                error: None,
            }),
            models: Mutex::new(Vec::new()),
            client_update: Mutex::new(None),
            records: Mutex::new(records),
            unsaved: AtomicBool::new(false),
            native_to_sotto: Mutex::new(native_to_sotto),
            active_turns: Mutex::new(HashMap::new()),
            last_user_msg: Mutex::new(HashMap::new()),
            streaming_msgs: Mutex::new(HashMap::new()),
            pending_requests: Mutex::new(HashMap::new()),
            servers: Mutex::new(HashMap::new()),
            starting: Mutex::new(HashMap::new()),
            activity: Mutex::new(HashMap::new()),
            holds: Mutex::new(HashMap::new()),
            awaiting_turn: Mutex::new(HashMap::new()),
            background: Mutex::new(HashMap::new()),
            revision: AtomicU64::new(0),
            generation: AtomicU64::new(0),
            session_idle,
        }
    }

    /// Whether the thread's server is in use (Node's `busy`): a command running for it, a turn running, a request the
    /// user has not answered, a prompt not yet seen running, or work it left running in the background, which stopping
    /// the server would end (#2635).
    fn busy(&self, thread_id: &str) -> bool {
        self.holds.lock().unwrap().contains_key(thread_id) || self.has_background(thread_id) || self.in_turn(thread_id)
    }

    fn has_background(&self, thread_id: &str) -> bool {
        self.background.lock().unwrap().get(thread_id).is_some_and(BackgroundWork::holds)
    }

    /// Whether the thread is in a turn, one it is asking the user in included, or may be: its prompt is not yet seen running.
    fn in_turn(&self, thread_id: &str) -> bool {
        if self.active_turns.lock().unwrap().contains_key(thread_id) {
            return true;
        }
        let asking = self.pending_requests.lock().unwrap().values().any(|pending| pending.thread_id() == thread_id);
        if asking {
            return true;
        }
        let mut awaiting = self.awaiting_turn.lock().unwrap();
        match awaiting.get(thread_id) {
            Some(since) if since.elapsed() < UNCONFIRMED_PROMPT_HOLD => true,
            Some(_) => {
                awaiting.remove(thread_id);
                false
            }
            None => false,
        }
    }

    fn touch(&self, thread_id: &str) {
        self.activity.lock().unwrap().insert(thread_id.to_string(), Instant::now());
    }

    fn start_gate(&self, thread_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        Arc::clone(self.starting.lock().unwrap().entry(thread_id.to_string()).or_default())
    }

    /// Stops a thread's server once it is no longer the thread's: out of `servers`, so nothing new is asked of it. Its
    /// tool servers are taken off first, and it is stopped whatever OpenCode answers (Node's `stopSession`).
    async fn stop_server(&self, server: &ThreadServer) {
        server.handle.closing.store(true, Ordering::SeqCst);
        remove_tool_servers(server).await;
        server.handle.shutdown().await;
    }

    /// Ends a thread's session (Node's `stopSession`): its server is stopped, and its next action starts a fresh one. A
    /// start already running for it finishes first, so the server that start makes is the one stopped.
    async fn stop_session(&self, thread_id: &str) {
        let server = {
            let gate = self.start_gate(thread_id);
            let _starting = gate.lock().await;
            self.servers.lock().unwrap().remove(thread_id)
        };
        self.activity.lock().unwrap().remove(thread_id);
        self.let_go(thread_id);
        if let Some(server) = server {
            self.stop_server(&server).await;
        }
    }

    /// Lets go of what was kept for a thread whose server has stopped: its unseen prompt, its background work, its
    /// replies still streaming, and its start gate unless a start holds or waits on it, so none of these grows with every
    /// thread that ever ran.
    fn let_go(&self, thread_id: &str) {
        self.awaiting_turn.lock().unwrap().remove(thread_id);
        self.background.lock().unwrap().remove(thread_id);
        // A reply that was still streaming ends with its server. Dropping its buffers is the Rust counterpart of Node's
        // `log.release`, which unpins the thread's message log; it is not the same thing.
        self.streaming_msgs.lock().unwrap().retain(|(thread, _), _| thread != thread_id);
        let mut starting = self.starting.lock().unwrap();
        // Only this map holds it: nothing can take it again, since every copy is taken under this lock.
        if starting.get(thread_id).is_some_and(|gate| Arc::strong_count(gate) == 1) {
            starting.remove(thread_id);
        }
    }

    /// Ends a thread's session where nothing can wait: its server is ended at once, its tool servers left to go with it.
    fn end_session_now(&self, thread_id: &str) {
        let server = self.servers.lock().unwrap().remove(thread_id);
        self.activity.lock().unwrap().remove(thread_id);
        self.let_go(thread_id);
        if let Some(server) = server {
            server.handle.kill_now();
        }
    }

    /// Stops each outdated thread server whose thread is not busy (Node's `stopOutdated`); a busy one finishes on the old
    /// client and is stopped once it is not.
    async fn stop_outdated(self: Arc<Self>) {
        let current = self.revision.load(Ordering::SeqCst);
        let outdated: Vec<Arc<ThreadServer>> = {
            let mut servers = self.servers.lock().unwrap();
            let ids: Vec<String> = servers
                .iter()
                .filter(|(id, server)| server.revision < current && !self.busy(id))
                .map(|(id, _)| id.clone())
                .collect();
            self.take_stopped(&mut servers, &ids)
        };
        for server in outdated {
            self.stop_server(&server).await;
        }
    }

    /// One pass of Node's `SessionReaper` over the thread servers: a busy one keeps its full idle window from when it
    /// stops being busy, and one idle past `session_idle`, or outdated and idle, is stopped.
    async fn sweep(&self) {
        let now = Instant::now();
        let current = self.revision.load(Ordering::SeqCst);
        let stopping: Vec<Arc<ThreadServer>> = {
            let mut servers = self.servers.lock().unwrap();
            let mut activity = self.activity.lock().unwrap();
            let mut ids = Vec::new();
            for (id, server) in servers.iter() {
                if self.busy(id) {
                    activity.insert(id.clone(), now);
                    continue;
                }
                let idle = activity.get(id).is_none_or(|last| now.duration_since(*last) >= self.session_idle);
                if idle || server.revision < current {
                    ids.push(id.clone());
                }
            }
            for id in &ids {
                activity.remove(id);
            }
            self.take_stopped(&mut servers, &ids)
        };
        for server in stopping {
            self.stop_server(&server).await;
        }
    }

    /// Takes the servers of `ids` out of `servers`, which the caller holds, and lets go of what was kept for each
    /// thread before any of them is stopped: a send that starts a thread's next server while an earlier one is still
    /// stopping keeps what it sets.
    fn take_stopped(&self, servers: &mut HashMap<String, Arc<ThreadServer>>, ids: &[String]) -> Vec<Arc<ThreadServer>> {
        ids.iter()
            .filter_map(|id| {
                let server = servers.remove(id)?;
                self.let_go(id);
                Some(server)
            })
            .collect()
    }

    /// A thread's server ended without Sotto stopping it: its event stream closed, or its process is gone (Node's
    /// `processLost`). It is stopped, and when it was still the thread's, what ran on it went with it: a running turn
    /// ends as interrupted and says so, its requests are withdrawn, and its background work and unseen prompt are let
    /// go, so nothing of it holds the thread's next server.
    fn process_lost(&self, thread_id: &str, handle: &Arc<OpenCodeServerHandle>) {
        if handle.closing.load(Ordering::SeqCst) {
            return;
        }
        let lost = {
            let mut servers = self.servers.lock().unwrap();
            match servers.get(thread_id) {
                Some(server) if Arc::ptr_eq(&server.handle, handle) => servers.remove(thread_id),
                _ => None,
            }
        };
        let stopping = Arc::clone(handle);
        tokio::spawn(async move { stopping.shutdown().await });
        if lost.is_some() {
            self.session_lost(thread_id);
        }
    }

    /// What ran on a thread's server that is no longer the thread's went with it, as `process_lost` says.
    fn session_lost(&self, thread_id: &str) {
        self.activity.lock().unwrap().remove(thread_id);
        self.let_go(thread_id);
        let withdrawn: Vec<String> = {
            let mut pending = self.pending_requests.lock().unwrap();
            let ids: Vec<String> = pending.iter().filter(|(_, request)| request.thread_id() == thread_id).map(|(id, _)| id.clone()).collect();
            for id in &ids {
                pending.remove(id);
            }
            ids
        };
        for request_id in withdrawn {
            self.emit(ProviderEvent::RequestCleared { thread_id: thread_id.to_string(), request_id });
        }
        if let Some(turn_id) = self.settle_turn(thread_id, "interrupted", Some(SERVER_LOST)) {
            self.emit(ProviderEvent::TurnCompleted { thread_id: thread_id.to_string(), turn_id, status: "interrupted".into() });
        }
    }

    /// Settles the thread's running turn, if it has one, as `status`: its turn row ends, carrying `error` where one is
    /// given. Returns the turn's ID, whose completion the caller sends.
    fn settle_turn(&self, thread_id: &str, status: &str, error: Option<&str>) -> Option<String> {
        let (turn_id, mut activity) = self.active_turns.lock().unwrap().remove(thread_id)?;
        let title = match status {
            "interrupted" => "Turn interrupted",
            "failed" => "Turn failed",
            _ => "Turn completed",
        };
        if let Some(row) = activity.as_object_mut() {
            row.insert("status".into(), Value::String(status.into()));
            row.insert("title".into(), Value::String(title.into()));
            row.insert("completedAt".into(), Value::String(now_iso()));
            if let Some(error) = error {
                row.insert("error".into(), Value::String(error.into()));
            }
        }
        self.emit(ProviderEvent::ActivityUpserted { thread_id: thread_id.to_string(), activity });
        Some(turn_id)
    }

    fn emit(&self, ev: ProviderEvent) {
        if let Some(tx) = self.events_tx.lock().unwrap().as_ref() {
            let _ = tx.send(ev);
        }
    }

    fn save_records(&self) {
        // Held while the file is written, so a record `forget_thread` let go is never written back from an earlier copy.
        let snapshot = self.records.lock().unwrap();
        let path = self.data_directory.join(OPENCODE_THREADS_FILE);
        let written = crate::providers::write_thread_records(&path, &snapshot, crate::providers::parse_serde_record::<OpenCodeThreadRecord>, crate::providers::encode_serde_record);
        self.unsaved.store(written.is_err(), Ordering::SeqCst);
    }

    fn resolve_sotto(&self, native_sid: &str) -> Option<String> {
        self.native_to_sotto.lock().unwrap().get(native_sid).cloned()
    }

    /// An event from `owner`'s own server that ends background work: a child session's run, or a shell, whose
    /// `shell.exited` names no session (Node's `backgroundEvent`). Says whether it was one, so the caller reads it no
    /// further. Only a thread with a record has any, as Node asks for its alias first, so a late end for a forgotten
    /// thread leaves nothing behind; only a run's end copies its session, to tell a child's run from the thread's.
    fn background_event(&self, owner: &str, etype: &str, data: &Value) -> bool {
        let key = match etype {
            "shell.exited" => {
                if !self.records.lock().unwrap().contains_key(owner) {
                    return false;
                }
                data.get("id").and_then(Value::as_str).map(|shell| format!("shell:{shell}"))
            }
            "session.execution.succeeded" | "session.execution.failed" | "session.execution.interrupted" => {
                let Some(session) = data.get("sessionID").and_then(Value::as_str) else {
                    return false;
                };
                let child = self.records.lock().unwrap().get(owner).is_some_and(|record| record.session_id != session);
                child.then(|| format!("session:{session}"))
            }
            _ => return false,
        };
        let Some(key) = key else {
            return false;
        };
        self.background.lock().unwrap().entry(owner.to_string()).or_default().ended(key);
        true
    }

    /// One event from `owner`'s own server. Only that thread's provider session is read; everything else is skipped, as
    /// Node's `applyEvent` skips it.
    fn handle_sse_event(&self, owner: &str, event: &Value) {
        let etype = event.get("type").and_then(Value::as_str).unwrap_or("");
        let data = event.get("data").cloned().unwrap_or(Value::Null);
        let native_sid = data
            .get("sessionID")
            .or_else(|| data.get("form").and_then(|f| f.get("sessionID")))
            .and_then(Value::as_str)
            .unwrap_or("");
        if self.background_event(owner, etype, &data) {
            return;
        }
        let Some(sotto_tid) = self.resolve_sotto(native_sid).filter(|sotto| sotto == owner) else {
            return;
        };
        self.touch(&sotto_tid);
        if etype.starts_with("session.execution.") {
            // The prompt is running, or has run: the turn, not the prompt, keeps the server now.
            self.awaiting_turn.lock().unwrap().remove(&sotto_tid);
        }

        match etype {
            "session.execution.started" => {
                let turn_id = Uuid::new_v4().to_string();
                let after = self.last_user_msg.lock().unwrap().get(&sotto_tid).cloned();
                let mut act = json!({
                    "id": opencode_id("turn", &format!("{native_sid}:{turn_id}")),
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
                self.active_turns
                    .lock()
                    .unwrap()
                    .insert(sotto_tid.clone(), (turn_id.clone(), act.clone()));
                self.emit(ProviderEvent::TurnStarted {
                    thread_id: sotto_tid,
                    turn_id,
                    after_message_id: after,
                    activity: act,
                });
            }
            "session.text.delta" => {
                let msg_key = data
                    .get("assistantMessageID")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let delta = data.get("delta").and_then(Value::as_str).unwrap_or("");
                if msg_key.is_empty() || delta.is_empty() {
                    return;
                }
                let mut map = self.streaming_msgs.lock().unwrap();
                let reply = map
                    .entry((sotto_tid.clone(), msg_key.to_string()))
                    .or_insert_with(|| StreamingReply { sotto_id: Uuid::new_v4().to_string(), ..StreamingReply::default() });
                reply.text.push_str(delta);
                let msg_id = reply.sotto_id.clone();
                if !reply.added {
                    reply.added = true;
                    let text = reply.text.clone();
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
            "session.text.ended" => {
                let msg_key = data
                    .get("assistantMessageID")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let text = data.get("text").and_then(Value::as_str).unwrap_or("");
                if msg_key.is_empty() {
                    return;
                }
                let prev = self.streaming_msgs.lock().unwrap().remove(&(sotto_tid.clone(), msg_key.to_string()));
                let (msg_id, was_added) = match prev {
                    Some(reply) => (reply.sotto_id, reply.added),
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
            "session.execution.succeeded"
            | "session.execution.interrupted"
            | "session.execution.failed" => {
                let status = if etype.ends_with("interrupted") {
                    "interrupted"
                } else if etype.ends_with("failed") {
                    "failed"
                } else {
                    "completed"
                };
                let turn_id = self.settle_turn(&sotto_tid, status, None).unwrap_or_else(|| Uuid::new_v4().to_string());
                if let Some(work) = self.background.lock().unwrap().get_mut(&sotto_tid) {
                    work.reported();
                }
                self.emit(ProviderEvent::TurnCompleted {
                    thread_id: sotto_tid,
                    turn_id,
                    status: status.into(),
                });
            }
            "session.tool.success" => {
                // A call that succeeds with its work still running left it in the background (#2635).
                self.background.lock().unwrap().entry(sotto_tid).or_default().started(data.get("metadata"));
            }
            "permission.asked" => {
                let perm_id = data.get("id").and_then(Value::as_str).unwrap_or("");
                if perm_id.is_empty() {
                    return;
                }
                let text = data
                    .get("resources")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .and_then(Value::as_str)
                    .unwrap_or("Approve OpenCode action?");
                let req_id = opencode_id("permission", perm_id);
                self.pending_requests.lock().unwrap().insert(
                    req_id.clone(),
                    PendingOpenCodeRequest::Permission {
                        sotto_thread_id: sotto_tid.clone(),
                        native_session_id: native_sid.to_string(),
                        permission_id: perm_id.to_string(),
                    },
                );
                let card = json!({
                    "id": req_id,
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
                        "toolName": data.get("action").and_then(Value::as_str).unwrap_or("shell"),
                        "summary": text,
                    }
                });
                self.emit(ProviderEvent::RequestOpened {
                    thread_id: sotto_tid,
                    request: card,
                });
            }
            "permission.replied" => {
                if let Some(pid) = data.get("requestID").and_then(Value::as_str) {
                    let req_id = opencode_id("permission", pid);
                    self.pending_requests.lock().unwrap().remove(&req_id);
                    self.emit(ProviderEvent::RequestCleared {
                        thread_id: sotto_tid,
                        request_id: req_id,
                    });
                }
            }
            "form.created" => {
                let Some(form) = data.get("form") else {
                    return;
                };
                let form_id = form.get("id").and_then(Value::as_str).unwrap_or("");
                if form_id.is_empty() {
                    return;
                }
                let fields = form
                    .get("fields")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let keys: Vec<String> = fields
                    .iter()
                    .filter_map(|f| f.get("key").and_then(Value::as_str).map(ToString::to_string))
                    .collect();
                let text = fields
                    .first()
                    .and_then(|f| f.get("description").or_else(|| f.get("title")))
                    .and_then(Value::as_str)
                    .unwrap_or("Answer OpenCode question");
                let req_id = opencode_id("form", form_id);
                self.pending_requests.lock().unwrap().insert(
                    req_id.clone(),
                    PendingOpenCodeRequest::Form {
                        sotto_thread_id: sotto_tid.clone(),
                        native_session_id: native_sid.to_string(),
                        form_id: form_id.to_string(),
                        field_keys: keys,
                    },
                );
                let card = json!({
                    "id": req_id,
                    "kind": "question",
                    "text": text,
                    "since": now_iso(),
                    "options": [],
                    "context": { "toolName": "question" },
                });
                self.emit(ProviderEvent::RequestOpened {
                    thread_id: sotto_tid,
                    request: card,
                });
            }
            "form.replied" | "form.cancelled" => {
                if let Some(fid) = data.get("id").and_then(Value::as_str) {
                    let req_id = opencode_id("form", fid);
                    self.pending_requests.lock().unwrap().remove(&req_id);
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

/// OpenCode 2 as a thread provider (ADR-0087): one `opencode serve` per thread (ADR-0038), started when the thread first
/// needs it and stopped once it has sat idle, as Node's adapter runs them. Connecting and the update check read the
/// client on a short-lived server of their own, which stops once it has answered.
pub struct OpenCodeAdapter {
    config: OpenCodeAdapterConfig,
    shared: Arc<OpenCodeSharedState>,
    /// The first server on a data folder with no database starts alone (Node's `withFirstServerLock`).
    first_start: tokio::sync::Mutex<()>,
    /// Connecting, disconnecting and the update check, one at a time.
    lifecycle: tokio::sync::Mutex<()>,
    /// The sweep for idle and outdated thread servers, while connected.
    reaper: Mutex<Option<JoinHandle<()>>>,
    /// The host's scoped tool servers, handed over once before any thread starts.
    thread_tools: Mutex<ThreadTools>,
}

impl OpenCodeAdapter {
    pub fn new(config: OpenCodeAdapterConfig) -> Self {
        let shared = Arc::new(OpenCodeSharedState::new(config.data_directory.clone(), config.session_idle));
        Self {
            config,
            shared,
            first_start: tokio::sync::Mutex::new(()),
            lifecycle: tokio::sync::Mutex::new(()),
            reaper: Mutex::new(None),
            thread_tools: Mutex::new(ThreadTools::default()),
        }
    }

    fn connected(&self) -> bool {
        self.shared.status.lock().unwrap().connection == "connected"
    }

    /// Starts one server. Several OpenCode servers migrating one new database at once lose a race over its tables and
    /// one fails to start, so while the database is missing every start waits for the one running its migrations; once
    /// it is there, they start side by side (ADR-0087).
    async fn start_server(&self, cwd: &Path, events: Option<ServerEvents>) -> Result<Arc<OpenCodeServerHandle>, String> {
        let database = self.config.database();
        let _first = if database.exists() {
            None
        } else {
            let first = self.first_start.lock().await;
            (!database.exists()).then_some(first)
        };
        OpenCodeServerHandle::start(&self.config, cwd, events).await
    }

    /// Marks a command running for this thread until the hold drops (`ThreadHold`).
    fn hold(&self, thread_id: &str) -> ThreadHold {
        *self.shared.holds.lock().unwrap().entry(thread_id.to_string()).or_default() += 1;
        self.shared.touch(thread_id);
        ThreadHold { shared: Arc::clone(&self.shared), thread_id: thread_id.to_string() }
    }

    /// The thread's own server, started in `folder` if it has none or the one it had has gone (Node's `threadProcess`).
    async fn thread_server(&self, thread_id: &str, folder: &str) -> Result<Arc<ThreadServer>, String> {
        if !self.connected() {
            return Err("Connect OpenCode before managing threads.".into());
        }
        let gate = self.shared.start_gate(thread_id);
        let _starting = gate.lock().await;
        let current = self.shared.servers.lock().unwrap().get(thread_id).cloned();
        if let Some(server) = current {
            if server.handle.is_running() {
                self.shared.touch(thread_id);
                return Ok(server);
            }
            // Its process ended before its event stream said so.
            self.shared.process_lost(thread_id, &server.handle);
        }
        let generation = self.shared.generation.load(Ordering::SeqCst);
        let revision = self.shared.revision.load(Ordering::SeqCst);
        let cwd = if folder.is_empty() { self.config.data_home() } else { PathBuf::from(folder) };
        let session_rules = SessionRules::default();
        let events = ServerEvents {
            shared: Arc::clone(&self.shared),
            thread_id: thread_id.to_string(),
            session_rules: Arc::clone(&session_rules),
        };
        let handle = self.start_server(&cwd, Some(events)).await?;
        let server = Arc::new(ThreadServer {
            handle,
            revision,
            tools: Mutex::new(GivenTools::default()),
            session_rules,
            rules_turn: Arc::default(),
        });
        let refused = {
            let mut servers = self.shared.servers.lock().unwrap();
            if generation != self.shared.generation.load(Ordering::SeqCst) || !self.connected() {
                Some("The OpenCode connection changed while the thread was starting.")
            } else if !server.handle.is_running() {
                // Its event stream already ended, and that loss found no entry to clear: Node wires `processLost` only
                // once the entry has passed these checks.
                Some("OpenCode stopped while the thread was starting. Nothing was sent. Try again.")
            } else {
                servers.insert(thread_id.to_string(), Arc::clone(&server));
                None
            }
        };
        if let Some(refused) = refused {
            server.handle.shutdown().await;
            return Err(refused.into());
        }
        self.shared.touch(thread_id);
        Ok(server)
    }

    /// The thread's own server for a command that counts on its provider session's rules, with their `rules_turn`. It is a
    /// fresh one where a change to them went unanswered and nothing runs on the old, so that change cannot land after this
    /// one. What went unanswered is read under the turn, since the command before may have left it so.
    async fn settled_server(&self, thread_id: &str, folder: &str) -> Result<(Arc<ThreadServer>, tokio::sync::OwnedMutexGuard<()>), String> {
        loop {
            let server = self.thread_server(thread_id, folder).await?;
            let turn = Arc::clone(&server.rules_turn).lock_owned().await;
            if server.handle.closing.load(Ordering::SeqCst) {
                continue;
            }
            let settled = server.session_rules.lock().unwrap().unanswered.is_none();
            if settled || self.shared.in_turn(thread_id) || self.shared.has_background(thread_id) {
                return Ok((server, turn));
            }
            self.shared.stop_session(thread_id).await;
        }
    }

    /// Puts the thread's provider session in `mode`, confirmed by OpenCode, and saves it on the thread's record as Node's
    /// `configure-thread` does. The caller holds the server's `rules_turn`.
    async fn put_mode(&self, thread_id: &str, server: &ThreadServer, mode: &str) -> Result<(), RulesNotSet> {
        set_rules(&self.shared, thread_id, server, Some(mode), self.config.request_timeout_ms).await?;
        let changed = self.shared.records.lock().unwrap().get_mut(thread_id).is_some_and(|record| {
            record.extra.insert(RECORD_MODE.into(), json!(mode)).is_none_or(|before| before != json!(mode))
        });
        // OpenCode has the mode whether or not the file could be written, and the next send writes it again where not.
        if changed || self.shared.unsaved.load(Ordering::SeqCst) {
            self.shared.save_records();
        }
        Ok(())
    }

    /// The folder a thread's server starts in: its provider session's, or `fallback` for a thread with none yet.
    fn thread_folder(&self, thread_id: &str, fallback: &str) -> String {
        self.shared
            .records
            .lock()
            .unwrap()
            .get(thread_id)
            .map(|record| record.cwd.clone())
            .filter(|cwd| !cwd.is_empty())
            .unwrap_or_else(|| fallback.to_string())
    }

    /// Gives a thread's server Sotto's tool servers for the folder its provider session works in, unless it has them for
    /// that folder already (Node's `giveTools`). It runs beside whatever the thread does next, since OpenCode holds the
    /// request while it connects. Only a send gives them: a side call, the connect check and the update check never do,
    /// and a Climb judge's record is given none.
    fn give_tools(&self, thread_id: &str, server: &Arc<ThreadServer>, folder: &str) {
        let (settled_tx, settled) = watch::channel(false);
        {
            let mut given = server.tools.lock().unwrap();
            if given.folder.as_deref() == Some(folder) || server.handle.closing.load(Ordering::SeqCst) {
                return;
            }
            // Servers given for another folder are not this one's, so their tools are allowed no longer.
            given.folder = Some(folder.to_string());
            given.actions.clear();
            given.settled = Some(settled);
        }
        let tools = self.thread_tools.lock().unwrap().clone();
        let record = self.shared.records.lock().unwrap().get(thread_id).map(|record| record.extra.clone());
        let shared = Arc::clone(&self.shared);
        let server = Arc::clone(server);
        let thread_id = thread_id.to_string();
        let folder = folder.to_string();
        let timeout_ms = self.config.request_timeout_ms;
        tokio::spawn(async move {
            add_tool_servers(&tools, &thread_id, record.as_ref(), &server, &folder, timeout_ms).await;
            let turn = server.rules_turn.lock().await;
            // Rules OpenCode does not take leave the tools asking first, as in Node.
            let _ = set_rules(&shared, &thread_id, &server, None, timeout_ms).await;
            drop(turn);
            let _ = settled_tx.send(true);
        });
    }

    /// Sweeps for idle and outdated thread servers every `reaper_sweep` while connected.
    fn start_reaper(&self) {
        let mut reaper = self.reaper.lock().unwrap();
        if reaper.is_some() {
            return;
        }
        let shared = Arc::downgrade(&self.shared);
        let every = self.config.reaper_sweep;
        *reaper = Some(tokio::spawn(async move {
            loop {
                tokio::time::sleep(every).await;
                let Some(shared) = shared.upgrade() else { break };
                shared.sweep().await;
            }
        }));
    }
}

impl ProviderAdapter for OpenCodeAdapter {
    fn use_thread_tools(&self, tools: ThreadTools) {
        *self.thread_tools.lock().unwrap() = tools;
    }

    /// Lets go of a deleted thread's alias record (ADR-0140 decision 4), as Node's adapter `forgetThread` removes it:
    /// its entry in this provider's `*-threads.json` goes, under the records lock so no save from an earlier copy
    /// writes it back, and so does the adapter's own map to it.
    fn forget_thread(&self, thread_id: &str) {
        let mut records = self.shared.records.lock().unwrap();
        records.remove(thread_id);
        crate::providers::forget_thread_record(&self.shared.data_directory.join(OPENCODE_THREADS_FILE), thread_id);
        drop(records);
        self.shared.native_to_sotto.lock().unwrap().retain(|_, sotto| sotto != thread_id);
        // Its own server goes with it, as Node's `forgetThread` stops the thread's session.
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                let shared = Arc::clone(&self.shared);
                let thread_id = thread_id.to_string();
                runtime.spawn(async move { shared.stop_session(&thread_id).await });
            }
            Err(_) => self.shared.end_session_now(thread_id),
        }
    }

    fn id(&self) -> &str {
        "opencode"
    }

    fn name(&self) -> &str {
        "OpenCode"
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
            let _lifecycle = self.lifecycle.lock().await;
            if !self.connected() {
                let record_err = |err: String| {
                    let status = AgentProviderStatus {
                        id: "opencode".into(),
                        name: "OpenCode".into(),
                        connection: "error".into(),
                        version: String::new(),
                        capabilities: opencode_capabilities(),
                        error: Some(err.clone()),
                    };
                    *self.shared.status.lock().unwrap() = status.clone();
                    let models = self.shared.models.lock().unwrap().clone();
                    let upd = self.shared.client_update.lock().unwrap().clone();
                    self.shared.emit(ProviderEvent::StatusChanged {
                        provider_id: "opencode".into(),
                        status,
                        models,
                        client_update: upd,
                    });
                    err
                };
                // The connect check reads the client on a server of its own, which stops once it has answered.
                let srv = self.start_server(&self.config.data_home(), None).await.map_err(record_err)?;
                let (_, info) = match srv
                    .http_json("GET", "/api/info", None, self.config.request_timeout_ms)
                    .await
                {
                    Ok(v) => v,
                    Err(e) => {
                        srv.shutdown().await;
                        return Err(record_err(e));
                    }
                };
                let version = info
                    .get("version")
                    .and_then(Value::as_str)
                    .unwrap_or("2.0.31")
                    .to_string();
                let model_res = srv
                    .http_json("GET", "/api/model", None, self.config.request_timeout_ms)
                    .await;
                srv.shutdown().await;
                let (_, model_res) = model_res.map_err(record_err)?;

                let models = parse_opencode_models(&model_res);

                let status = AgentProviderStatus {
                    id: "opencode".into(),
                    name: "OpenCode".into(),
                    connection: "connected".into(),
                    version: version.clone(),
                    capabilities: opencode_capabilities(),
                    error: None,
                };
                let upd = ClientUpdateRow {
                    id: "opencode".into(),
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
                self.start_reaper();

                self.shared.emit(ProviderEvent::StatusChanged {
                    provider_id: "opencode".into(),
                    status,
                    models,
                    client_update: Some(upd),
                });
            }
            Ok(())
        })
    }

    fn client_updated(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            if !self.connected() {
                return Ok(());
            }
            // The new client is checked on a server of its own with no event stream, so nothing it says reaches a
            // thread, matching `opencode.ts:1176-1197`.
            let probe = self
                .start_server(&self.config.data_home(), None)
                .await
                .map_err(|_| {
                    "OpenCode was updated, but Sotto cannot find it now. Threads that are working carry on and nothing was lost. Check the OpenCode install, then connect OpenCode again.".to_string()
                })?;
            let info = match probe
                .http_json("GET", "/api/info", None, self.config.request_timeout_ms)
                .await
            {
                Ok((_, v)) => v,
                Err(_) => {
                    probe.shutdown().await;
                    return Err(
                        "OpenCode was updated, but the new version did not answer. Threads that are working carry on and nothing was lost. Connect OpenCode again to try the new version.".into(),
                    );
                }
            };
            let version = info
                .get("version")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let refreshed_models = probe
                .http_json("GET", "/api/model", None, self.config.request_timeout_ms)
                .await
                .ok()
                .map(|(_, v)| parse_opencode_models(&v))
                .filter(|m| !m.is_empty());
            probe.shutdown().await;

            let status = {
                let mut status_guard = self.shared.status.lock().unwrap();
                if status_guard.connection != "connected" {
                    return Ok(());
                }
                if let Some(ref v) = version {
                    status_guard.version = v.clone();
                    if let Some(upd) = self.shared.client_update.lock().unwrap().as_mut() {
                        upd.installed = v.clone();
                    }
                }
                status_guard.clone()
            };
            let models = if let Some(new_models) = refreshed_models {
                *self.shared.models.lock().unwrap() = new_models.clone();
                new_models
            } else {
                self.shared.models.lock().unwrap().clone()
            };
            // Every thread server started before now is outdated (ADR-0042, ADR-0038): an idle one stops now, and a busy
            // one finishes on the old client and stops once it is not, so its thread's next action starts a fresh one.
            self.shared.revision.fetch_add(1, Ordering::SeqCst);
            Arc::clone(&self.shared).stop_outdated().await;
            self.shared.emit(ProviderEvent::StatusChanged {
                provider_id: "opencode".into(),
                status,
                models,
                client_update: None,
            });
            Ok(())
        })
    }

    fn disconnect(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let _lifecycle = self.lifecycle.lock().await;
            if let Some(reaper) = self.reaper.lock().unwrap().take() {
                reaper.abort();
            }
            // Bumped under the servers lock, so a start this overtakes is stopped rather than kept.
            let servers: Vec<Arc<ThreadServer>> = {
                let mut servers = self.shared.servers.lock().unwrap();
                self.shared.generation.fetch_add(1, Ordering::SeqCst);
                servers.drain().map(|(_, server)| server).collect()
            };
            self.shared.activity.lock().unwrap().clear();
            self.shared.background.lock().unwrap().clear();
            self.shared.awaiting_turn.lock().unwrap().clear();
            self.shared.streaming_msgs.lock().unwrap().clear();
            self.shared.starting.lock().unwrap().retain(|_, gate| Arc::strong_count(gate) > 1);
            for server in servers {
                server.handle.shutdown().await;
            }
            let mut status = self.shared.status.lock().unwrap().clone();
            status.connection = "disconnected".into();
            *self.shared.status.lock().unwrap() = status.clone();
            let models = self.shared.models.lock().unwrap().clone();
            let upd = self.shared.client_update.lock().unwrap().clone();
            self.shared.emit(ProviderEvent::StatusChanged {
                provider_id: "opencode".into(),
                status,
                models,
                client_update: upd,
            });
            Ok(())
        })
    }

    /// A change puts the mode's rules on its provider session, and each send checks them before its prompt goes.
    fn session_mode(&self, thread_id: &str, started: bool, _saved: Option<&str>) -> SessionMode {
        if started || self.shared.records.lock().unwrap().contains_key(thread_id) { SessionMode::Follows } else { SessionMode::NoSession }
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
            let _hold = self.hold(&req.thread_id);
            let folder = self.thread_folder(&req.thread_id, &req.cwd);
            let (server, _) = self.settled_server(&req.thread_id, &folder).await?;
            let srv = &server.handle;
            self.give_tools(&req.thread_id, &server, &folder);
            let mode = mode_for(req.runtime_mode.as_deref());

            let raw_model = req
                .model_id
                .as_deref()
                .and_then(|m| parse_public_provider_entity_id(m).map(|(_, _, r)| r.to_string()))
                .or(req.model_id.clone())
                .unwrap_or_else(|| "opencode/fixture-model".to_string());

            let models = self.models();
            let existing = self
                .shared
                .records
                .lock()
                .unwrap()
                .get(&req.thread_id)
                .cloned();
            let native_sid = match existing {
                Some(rec) => {
                    if rec.model_id.as_deref() != Some(raw_model.as_str())
                        || rec.reasoning_effort != req.reasoning_effort
                    {
                        let model_obj = opencode_model_ref(&models, &raw_model, req.reasoning_effort.as_deref())?;
                        let path = format!("/api/session/{}/model", rec.session_id);
                        let (status, _) = srv
                            .http_json("POST", &path, Some(&json!({ "model": model_obj })), self.config.request_timeout_ms)
                            .await?;
                        if !(200..300).contains(&status) {
                            return Err(format!("OpenCode refused model change (HTTP {status})."));
                        }
                        if let Some(entry) = self.shared.records.lock().unwrap().get_mut(&req.thread_id) {
                            entry.model_id = Some(raw_model.clone());
                            entry.reasoning_effort = req.reasoning_effort.clone();
                        }
                        self.shared.save_records();
                    }
                    rec.session_id
                }
                None => {
                    // Build Node-compatible record fields first so `createToken` marks the provider session (`CREATE_MARK`)
                    // as Sotto-created, preventing `opencode_unmarked_sessions` from mistaking concurrent threads for
                    // unexpected side-call sessions.
                    let fields = crate::providers::node_record_fields(
                        &self.shared.data_directory.join(OPENCODE_THREADS_FILE),
                        &req.thread_id,
                        &req.record_seed,
                        &opencode_node_record_defaults(mode),
                    );
                    let create_token = fields
                        .get("createToken")
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                        .unwrap_or_else(|| Uuid::new_v4().to_string());
                    let model_obj = opencode_model_ref(&models, &raw_model, req.reasoning_effort.as_deref())?;
                    // The rule set allows the tools the thread's server has been given, so it waits a moment for them.
                    tools_given(&server).await;
                    let rules = with_tools(mode_rules(mode), &server.tools.lock().unwrap().actions);
                    // OpenCode Zen refuses client-chosen session IDs; omit `id` on session.create.
                    let create = json!({
                        "title": "Sotto thread",
                        "location": { "directory": req.cwd },
                        "model": model_obj,
                        "permissions": rules_json(&rules),
                        "metadata": { "sotto": { "thread": create_token } },
                    });
                    let (_, created) = srv
                        .http_json("POST", "/api/session", Some(&create), self.config.request_timeout_ms)
                        .await?;
                    let sid = created
                        .get("data")
                        .and_then(|d| d.get("id"))
                        .and_then(Value::as_str)
                        .ok_or_else(|| "OpenCode session.create returned no id.".to_string())?
                        .to_string();
                    let mut record = crate::providers::with_node_fields(
                        OpenCodeThreadRecord {
                            session_id: sid.clone(),
                            cwd: req.cwd.clone(),
                            model_id: Some(raw_model.clone()),
                            reasoning_effort: req.reasoning_effort.clone(),
                            extra: Map::new(),
                        },
                        fields,
                    );
                    record.extra.insert("sessionConfirmed".into(), Value::Bool(true));
                    self.shared.records.lock().unwrap().insert(req.thread_id.clone(), record);
                    self.shared
                        .native_to_sotto
                        .lock()
                        .unwrap()
                        .insert(sid.clone(), req.thread_id.clone());
                    self.shared.save_records();
                    sid
                }
            };
            let mut files = Vec::new();
            for att in &req.attachments {
                if let Ok(bytes) = fs::read(&att.path) {
                    let uri = format!("data:{};base64,{}", att.handle.mime_type, STANDARD.encode(bytes));
                    files.push(json!({
                        "uri": uri,
                        "name": att.handle.name,
                    }));
                }
            }
            let mut body = json!({
                "text": req.text,
                "delivery": "steer",
            });
            if !files.is_empty() {
                body.as_object_mut().unwrap().insert("files".into(), Value::Array(files));
            }

            // The prompt waits a moment for the server's tool servers, as Node's send does, and goes without them after.
            tools_given(&server).await;
            // It goes only to a provider session OpenCode says is in the mode the thread shows. One this server has not read,
            // such as one an earlier build of this host made with no mode, is put in it first.
            let _rules = server.rules_turn.lock().await;
            self.put_mode(&req.thread_id, &server, mode)
                .await
                .map_err(|why| if why == RulesNotSet::Gone { SESSION_GONE } else { MODE_NOT_SET })?;

            let message_id = req.message_id.clone();
            self.shared
                .last_user_msg
                .lock()
                .unwrap()
                .insert(req.thread_id.clone(), message_id.clone());

            let path = format!("/api/session/{native_sid}/prompt");
            // Until its run is seen, the prompt keeps the thread's server, so nothing stops it while OpenCode takes it.
            self.shared.awaiting_turn.lock().unwrap().insert(req.thread_id.clone(), Instant::now());
            let res = srv
                .http_json("POST", &path, Some(&body), self.config.request_timeout_ms)
                .await;
            let latency = started.elapsed().as_millis() as u64;

            match res {
                Ok((status, _)) if (200..300).contains(&status) => Ok(SendMessageAck {
                    message_id,
                    turn_id: Uuid::new_v4().to_string(),
                    status: "accepted".into(),
                    provider_latency_ms: latency,
                }),
                Ok((status, _)) => {
                    self.shared.awaiting_turn.lock().unwrap().remove(&req.thread_id);
                    Err(format!("OpenCode refused prompt (HTTP {status})."))
                }
                // Anything but a refusal may have reached OpenCode, so a lost answer holds the server for a minute from
                // the loss, in case OpenCode is still taking it, as Node's `lostPrompts` does.
                Err(e) => {
                    self.shared.awaiting_turn.lock().unwrap().insert(req.thread_id.clone(), Instant::now());
                    if e.starts_with("timeout:") {
                        Ok(SendMessageAck {
                            message_id,
                            turn_id: Uuid::new_v4().to_string(),
                            status: "uncertain".into(),
                            provider_latency_ms: latency,
                        })
                    } else {
                        Err(e)
                    }
                }
            }
        })
    }

    fn answer_request(&self, req: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let thread_id = match self.shared.pending_requests.lock().unwrap().get(&req.request_id) {
                Some(pending) => pending.thread_id().to_string(),
                None => return Err("No pending OpenCode request matches that ID.".to_string()),
            };
            // The answer goes to the server that asked: the thread's own.
            let _hold = self.hold(&thread_id);
            let folder = self.thread_folder(&thread_id, "");
            let server = self.thread_server(&thread_id, &folder).await?;
            let srv = &server.handle;
            let pending = self
                .shared
                .pending_requests
                .lock()
                .unwrap()
                .remove(&req.request_id)
                .ok_or_else(|| "No pending OpenCode request matches that ID.".to_string())?;

            let sotto_tid = match pending {
                PendingOpenCodeRequest::Permission {
                    sotto_thread_id,
                    native_session_id,
                    permission_id,
                } => {
                    // NEVER send `"always"` (ADR-0004).
                    let decision = if req.approved.unwrap_or(false) { "once" } else { "reject" };
                    let path = format!("/api/session/{native_session_id}/permission/{permission_id}/reply");
                    srv.http_json(
                        "POST",
                        &path,
                        Some(&json!({ "decision": decision })),
                        self.config.request_timeout_ms,
                    )
                    .await?;
                    sotto_thread_id
                }
                PendingOpenCodeRequest::Form {
                    sotto_thread_id,
                    native_session_id,
                    form_id,
                    field_keys,
                } => {
                    let mut answer = Map::new();
                    for k in field_keys {
                        answer.insert(k, Value::String(req.answer.clone()));
                    }
                    let path = format!("/api/session/{native_session_id}/form/{form_id}/reply");
                    srv.http_json(
                        "POST",
                        &path,
                        Some(&json!({ "answer": Value::Object(answer) })),
                        self.config.request_timeout_ms,
                    )
                    .await?;
                    sotto_thread_id
                }
            };

            self.shared.emit(ProviderEvent::RequestCleared {
                thread_id: sotto_tid,
                request_id: req.request_id,
            });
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
                .map(|r| r.session_id.clone())
                .ok_or_else(|| "OpenCode has no active session for this thread.".to_string())?;
            let _hold = self.hold(&thread_id);
            let folder = self.thread_folder(&thread_id, "");
            let server = self.thread_server(&thread_id, &folder).await?;
            let path = format!("/api/session/{sid}/interrupt");
            server
                .handle
                .http_json("POST", &path, Some(&json!({})), self.config.request_timeout_ms)
                .await?;
            Ok(())
        })
    }

    fn compact(&self, _thread_id: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    /// Node's OpenCode `writeShortText` (`src/main/agents/opencode.ts`): calls `POST /api/experimental/generate` on the
    /// thread's own server, started for it if it has none, with the thread's model at its least effort (no tools, no
    /// turn). Reads unmarked sessions before and after so a call that unexpectedly created a provider session writes
    /// nothing; an HTTP refusal (such as OpenCode Zen's 503) writes nothing and leaves the stand-in subject in place.
    fn write_short_text(&self, thread_id: String, prompt: crate::side_writing::ShortTextPrompt) -> BoxFuture<'_, Result<Option<String>, String>> {
        Box::pin(async move {
            if !self.connected() {
                return Ok(None);
            }
            let Some(record) = self.shared.records.lock().unwrap().get(&thread_id).cloned() else {
                return Ok(None);
            };
            // Matches Node's `!alias?.sessionConfirmed`.
            if record.extra.get("sessionConfirmed") != Some(&Value::Bool(true)) {
                return Ok(None);
            }
            let Some(model) = record.model_id.filter(|m| !m.trim().is_empty()) else {
                return Ok(None);
            };
            let models = self.models();
            let least_effort = crate::side_writing::side_writing_effort(&models, &public_provider_entity_id("opencode", "model", &model));
            let model_ref = opencode_model_ref(&models, &model, least_effort.as_deref())?;
            let _hold = self.hold(&thread_id);
            let folder = self.thread_folder(&thread_id, "");
            let server = self.thread_server(&thread_id, &folder).await?;
            let srv = &server.handle;

            let before = opencode_unmarked_sessions(srv, self.config.request_timeout_ms).await?;
            let timeout_ms = u64::try_from(self.config.side_writing_deadline.as_millis()).unwrap_or(u64::MAX);
            let (status, answer) = srv
                .http_json(
                    "POST",
                    "/api/experimental/generate",
                    Some(&json!({
                        "prompt": format!("{}\n\n{}", prompt.instruction, prompt.material),
                        "model": model_ref,
                    })),
                    timeout_ms,
                )
                .await?;
            if !(200..300).contains(&status) {
                return Ok(None);
            }
            let Some(text) = answer.pointer("/data/text").and_then(Value::as_str) else {
                return Err("OpenCode sent side text Sotto cannot read.".into());
            };
            let after = opencode_unmarked_sessions(srv, self.config.request_timeout_ms).await?;
            if after.iter().any(|sid| !before.contains(sid)) {
                return Ok(None);
            }
            Ok(Some(text.to_string()))
        })
    }

    fn configure_thread(
        &self,
        thread_id: String,
        model_id: Option<String>,
        runtime_mode: Option<String>,
        _provider_mode: Option<String>,
        reasoning_effort: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            if runtime_mode.as_deref().is_some_and(|mode| !MODES.contains(&mode)) {
                return Err(MODE_UNSUPPORTED.into());
            }
            // A thread with no provider session yet starts its first one in the settings it then shows.
            let Some(rec) = self.shared.records.lock().unwrap().get(&thread_id).cloned() else {
                return Ok(());
            };
            let raw_model = model_id
                .as_deref()
                .map(|m| {
                    parse_public_provider_entity_id(m)
                        .map(|(_, _, r)| r.to_string())
                        .unwrap_or_else(|| m.to_string())
                })
                .or(rec.model_id.clone());
            let eff = reasoning_effort.or(rec.reasoning_effort.clone());
            let model = raw_model.filter(|raw| rec.model_id.as_ref() != Some(raw) || rec.reasoning_effort != eff);
            if model.is_none() && runtime_mode.is_none() {
                return Ok(());
            }
            let _hold = self.hold(&thread_id);
            let folder = self.thread_folder(&thread_id, "");
            let (server, _rules) = self.settled_server(&thread_id, &folder).await?;
            // The coordinator refuses any change under a turn it knows of; a mode is never set under one it does not, nor
            // where OpenCode may still make an unanswered change over it, which background work keeps this server for.
            let unanswered = server.session_rules.lock().unwrap().unanswered.is_some();
            if runtime_mode.is_some() && (unanswered || self.shared.in_turn(&thread_id)) {
                return Err(THREAD_BUSY.into());
            }
            // The model goes first, unlike in Node: one OpenCode refuses then leaves the mode alone, where this host would show
            // the old mode over a provider session in the new one.
            if let Some(raw) = model {
                let model_obj = opencode_model_ref(&self.models(), &raw, eff.as_deref())?;
                let path = format!("/api/session/{}/model", rec.session_id);
                let (status, _) = server
                    .handle
                    .http_json("POST", &path, Some(&json!({ "model": model_obj })), self.config.request_timeout_ms)
                    .await?;
                if !(200..300).contains(&status) {
                    return Err(format!("OpenCode refused model change (HTTP {status})."));
                }
                if let Some(entry) = self.shared.records.lock().unwrap().get_mut(&thread_id) {
                    entry.model_id = Some(raw);
                    entry.reasoning_effort = eff;
                }
                self.shared.save_records();
            }
            let Some(mode) = runtime_mode else {
                return Ok(());
            };
            match self.put_mode(&thread_id, &server, &mode).await {
                Ok(()) => Ok(()),
                Err(RulesNotSet::Gone) => Err(SESSION_GONE.into()),
                Err(RulesNotSet::Refused) => Err(MODE_REFUSED.into()),
                Err(RulesNotSet::Unanswered) => {
                    // Its provider session may be in the new mode now, and OpenCode wakes it by itself to report background work.
                    self.shared.stop_session(&thread_id).await;
                    self.shared.session_lost(&thread_id);
                    Err(MODE_UNKNOWN.into())
                }
            }
        })
    }
}

/// A location query as OpenCode reads it, deep-object style (Node's `locationQuery`).
fn location_query(folder: &str) -> String {
    format!("{}={}", encode_query_component("location[directory]"), encode_query_component(folder))
}

/// One of Sotto's tool servers in the form OpenCode 2's runtime MCP route takes (Node's `opencodeToolServer`): loopback
/// HTTP with the thread's bearer token, each tool under its own name rather than only from a script, and the server's
/// own wait for one call where it names one.
fn opencode_tool_config(scoped: &ScopedServer) -> Value {
    let mut config = json!({
        "type": "remote",
        "url": scoped.server.url,
        "headers": Value::Object(scoped.server.headers_object()),
        "oauth": false,
        "codemode": false,
    });
    if let Some(wait) = scoped.timeout_ms.filter(|wait| *wait > 0) {
        config["timeout"] = json!({ "execution": wait });
    }
    config
}

/// The permission actions OpenCode names a server's tools by: `<server>_<tool>`, the name the model is offered and the
/// action a permission request carries (checked against 2.0.31 in Node).
fn tool_actions(scoped: &ScopedServer) -> Vec<String> {
    scoped.tool_names.iter().map(|tool| format!("{}_{tool}", scoped.server.name)).collect()
}

/// Each server OpenCode lists in `GET /api/mcp`, by name, with its status: `connected`, `pending` while it is connecting,
/// `failed`, `needs_auth` or `disabled` (Node's `toolServerStatuses`). An answer Sotto cannot read gives none.
fn tool_server_statuses(body: &Value) -> Option<HashMap<String, Option<String>>> {
    body.get("data")?
        .as_array()?
        .iter()
        .map(|server| {
            let name = server.get("name")?.as_str()?.to_string();
            let status = server.pointer("/status/status").and_then(Value::as_str).map(ToString::to_string);
            Some((name, status))
        })
        .collect()
}

/// A rule set as OpenCode reports it, or `None` where any rule of it does not read.
fn rule_set(permissions: &Value) -> Option<Vec<Rule>> {
    let part = |rule: &Value, key: &str| rule.get(key).and_then(Value::as_str).map(ToString::to_string);
    permissions.as_array()?.iter().map(|rule| Some((part(rule, "action")?, part(rule, "resource")?, part(rule, "effect")?))).collect()
}

fn rules_json(rules: &[Rule]) -> Vec<Value> {
    rules.iter().map(|(action, resource, effect)| json!({ "action": action, "resource": resource, "effect": effect })).collect()
}

/// One of Sotto's tool allows, which says nothing of the thread's mode. Sotto's servers all go by `sotto_` names.
fn is_tool_rule((action, _, effect): &Rule) -> bool {
    effect == "allow" && action.starts_with("sotto_")
}

/// One of `MODES` as a session's rule set (Node's `opencodeRules`, ADR-0087): the last matching rule wins, OpenCode's own
/// agent rules still apply, and nothing is denied outright, since OpenCode Zen's free models refuse that.
fn mode_rules(mode: &str) -> Vec<Rule> {
    let rule = |action: &str, effect: &str| (action.to_string(), "*".to_string(), effect.to_string());
    if mode == "full-access" {
        return vec![rule("*", "allow")];
    }
    let edits = if mode == "auto-accept-edits" { "allow" } else { "ask" };
    vec![
        rule("shell", "ask"),
        rule("edit", edits),
        rule("external_directory", "ask"),
        rule("webfetch", "ask"),
        rule("websearch", "ask"),
        rule("subagent", "ask"),
    ]
}

/// `of_mode`, then the rules that let the model call Sotto's own tools with no prompt of OpenCode's, each by its own action
/// name, so nothing else is widened (Node's `rulesFor` and `opencodeToolRules`, ADR-0020, ADR-0087).
fn with_tools(mut of_mode: Vec<Rule>, actions: &[String]) -> Vec<Rule> {
    of_mode.extend(actions.iter().map(|action| (action.clone(), "*".to_string(), "allow".to_string())));
    of_mode
}

/// Sotto's tool servers reach an OpenCode thread as remote MCP servers on that thread's own server, each with the thread's
/// bearer token (Node's `addToolServers`, ADR-0087): the same servers Claude, Codex and ACP threads get, asked for at each
/// start, so a renewed token reaches a new server. OpenCode keeps them for the folder until the process ends. They are
/// asked for again once the first ones connect, so a scoped server that began answering for the thread meanwhile is
/// given too. A server OpenCode refuses, or does not list as connected once it has stopped connecting it, leaves its tools
/// unallowed and nothing more is asked.
async fn add_tool_servers(
    tools: &ThreadTools,
    thread_id: &str,
    record: Option<&Map<String, Value>>,
    server: &ThreadServer,
    folder: &str,
    timeout_ms: u64,
) {
    let stale = || server.handle.closing.load(Ordering::SeqCst) || server.tools.lock().unwrap().folder.as_deref() != Some(folder);
    let location = location_query(folder);
    let mut given: Vec<(String, Vec<String>)> = Vec::new();
    for _round in 0..2 {
        let Ok(offered) = crate::providers::launch_servers(tools, thread_id, record).await else {
            return;
        };
        let offered: Vec<ScopedServer> = offered.into_iter().filter(|scoped| !given.iter().any(|(name, _)| *name == scoped.server.name)).collect();
        if stale() || offered.is_empty() {
            return;
        }
        {
            let mut held = server.tools.lock().unwrap();
            for scoped in &offered {
                if !held.names.contains(&scoped.server.name) {
                    held.names.push(scoped.server.name.clone());
                }
            }
        }
        let deadline = Instant::now() + TOOL_CONNECT_TIMEOUT;
        let mut adds = JoinSet::new();
        for scoped in &offered {
            let handle = Arc::clone(&server.handle);
            let path = format!("/api/experimental/mcp/{}?{location}", encode_query_component(&scoped.server.name));
            let body = json!({ "config": opencode_tool_config(scoped) });
            adds.spawn(async move {
                let wait = u64::try_from(TOOL_CONNECT_TIMEOUT.as_millis()).unwrap_or(u64::MAX);
                matches!(handle.http_json("PUT", &path, Some(&body), wait).await, Ok((status, _)) if (200..300).contains(&status))
            });
        }
        let mut added = true;
        while let Some(answer) = adds.join_next().await {
            added &= matches!(answer, Ok(true));
        }
        if stale() {
            return;
        }
        let names: Vec<String> = offered.iter().map(|scoped| scoped.server.name.clone()).collect();
        let connected = if added {
            connected_once_settled(&server.handle, &location, &names, deadline, &stale, timeout_ms).await
        } else {
            std::collections::HashSet::new()
        };
        if stale() {
            return;
        }
        for scoped in &offered {
            if connected.contains(&scoped.server.name) {
                given.push((scoped.server.name.clone(), tool_actions(scoped)));
            }
        }
        server.tools.lock().unwrap().actions = given.iter().flat_map(|(_, actions)| actions.clone()).collect();
        if !names.iter().all(|name| connected.contains(name)) {
            return;
        }
    }
}

/// Which of `names` OpenCode lists as connected once each has settled (Node's `connectedOnceSettled`). OpenCode may
/// answer an add before it has connected the server and list it as pending meanwhile, so the list is read again until
/// none of them is pending, or `deadline` passes, or the server is no longer meant to have them. A list it cannot give
/// ends the wait with none connected.
async fn connected_once_settled(
    handle: &OpenCodeServerHandle,
    location: &str,
    names: &[String],
    deadline: Instant,
    stale: &impl Fn() -> bool,
    timeout_ms: u64,
) -> std::collections::HashSet<String> {
    loop {
        let statuses = match handle.http_json("GET", &format!("/api/mcp?{location}"), None, timeout_ms).await {
            Ok((status, body)) if (200..300).contains(&status) => tool_server_statuses(&body),
            _ => None,
        };
        let Some(statuses) = statuses else {
            return std::collections::HashSet::new();
        };
        let status_of = |name: &String| statuses.get(name).and_then(Option::as_deref);
        let connected = names.iter().filter(|name| status_of(name) == Some("connected")).cloned().collect();
        if !names.iter().any(|name| status_of(name) == Some("pending")) || Instant::now() >= deadline || stale() {
            return connected;
        }
        tokio::time::sleep(TOOL_SETTLE_POLL).await;
    }
}

/// Reads the rule set the thread's provider session holds, unknown where OpenCode gives none that reads. One the session
/// reported other rules during may be the older news, so it is not kept.
async fn read_rules(server: &ThreadServer, session_id: &str, timeout_ms: u64) -> Result<(), RulesNotSet> {
    let reports = server.session_rules.lock().unwrap().reports;
    let read = match server.handle.http_json("GET", &format!("/api/session/{session_id}"), None, timeout_ms).await {
        Ok((404, _)) => return Err(RulesNotSet::Gone),
        Ok((status, read)) if (200..300).contains(&status) => read.pointer("/data/permissions").and_then(rule_set),
        _ => None,
    };
    let mut known = server.session_rules.lock().unwrap();
    if known.reports == reports {
        known.held = read;
    }
    Ok(())
}

/// Whether a session holding `rules` runs no wider than one holding `wanted`: in the same mode, with no tool allow more.
fn no_wider(rules: &[Rule], wanted: &[Rule]) -> bool {
    let of_mode = |rules: &[Rule]| -> Vec<Rule> { rules.iter().filter(|rule| !is_tool_rule(rule)).cloned().collect() };
    of_mode(rules) == of_mode(wanted) && rules.iter().all(|rule| wanted.contains(rule))
}

/// Brings the thread's provider session's rule set in line with its mode and with the tool servers its server was given
/// (Node's `changeRules`): the mode's rules, then an allow for each given server's tools and for nothing else. The caller
/// holds the server's `rules_turn`.
///
/// With a `mode`, `Ok` means OpenCode has said that the session holds that mode's rules, as the answer to a read or to a
/// change, and that no change it has yet to answer would make it wider. With none, as once the tools are given (Node's
/// `syncToolRules`), the rules it holds for its mode stay as they are, and a session whose rules are not known is left for
/// its next send.
async fn set_rules(shared: &OpenCodeSharedState, thread_id: &str, server: &ThreadServer, mode: Option<&str>, timeout_ms: u64) -> Result<(), RulesNotSet> {
    let Some(session_id) = shared.records.lock().unwrap().get(thread_id).map(|record| record.session_id.clone()) else {
        return Err(RulesNotSet::Gone);
    };
    if server.handle.closing.load(Ordering::SeqCst) {
        return Err(RulesNotSet::Unanswered);
    }
    server.session_rules.lock().unwrap().asked = None;
    if mode.is_some() && server.session_rules.lock().unwrap().held.is_none() {
        read_rules(server, &session_id, timeout_ms).await?;
    }
    let (held, wanted, reports) = {
        let mut known = server.session_rules.lock().unwrap();
        let of_mode = match (mode, &known.held) {
            (Some(mode), _) => mode_rules(mode),
            (None, Some(held)) => held.iter().filter(|rule| !is_tool_rule(rule)).cloned().collect(),
            (None, None) => return Ok(()),
        };
        let wanted = with_tools(of_mode, &server.tools.lock().unwrap().actions);
        if known.unanswered.as_ref().is_some_and(|late| !no_wider(late, &wanted)) {
            return Err(RulesNotSet::Unanswered);
        }
        if known.held.as_ref() == Some(&wanted) {
            return Ok(());
        }
        known.asked = Some(wanted.clone());
        (known.held.take(), wanted, known.reports)
    };
    let change = json!({ "permissions": rules_json(&wanted) });
    let answer = server.handle.http_json("PATCH", &format!("/api/session/{session_id}"), Some(&change), timeout_ms).await;
    {
        let mut known = server.session_rules.lock().unwrap();
        let overtaken = known.reports != reports;
        // Only an allow of Sotto's own tools was to be added, so the session is no wider whether or not OpenCode did.
        let safe = !overtaken && held.is_some_and(|held| no_wider(&held, &wanted));
        match answer {
            Ok((200..=299, _)) if overtaken => {}
            Ok((200..=299, _)) => {
                known.held = Some(wanted);
                return Ok(());
            }
            Ok((404, _)) => return Err(RulesNotSet::Gone),
            Ok(_) => return if safe { Ok(()) } else { Err(RulesNotSet::Refused) },
            Err(_) => {
                known.unanswered = Some(wanted);
                return if safe { Ok(()) } else { Err(RulesNotSet::Unanswered) };
            }
        }
    }
    // Most often the late echo of the change before it overtook this one, which one read tells.
    let _ = read_rules(server, &session_id, timeout_ms).await;
    let mut known = server.session_rules.lock().unwrap();
    if known.held.as_ref() == Some(&wanted) {
        return Ok(());
    }
    // The change reported during that read is not counted as other rules, so what it said may be the older news.
    known.held = None;
    Err(RulesNotSet::Unanswered)
}

/// A send waits a moment for its server's tool servers, never longer: a connect that hangs does not hold the prompt.
async fn tools_given(server: &ThreadServer) {
    let settled = server.tools.lock().unwrap().settled.clone();
    if let Some(mut settled) = settled {
        let _ = tokio::time::timeout(TOOL_SEND_GRACE, settled.wait_for(|done| *done)).await;
    }
}

/// Takes Sotto's tool servers off a thread's server as its session ends (Node's `removeToolServers`), all within one
/// deadline, so retries for a folder not ready yet cannot hold the stop past it.
async fn remove_tool_servers(server: &ThreadServer) {
    let (folder, names) = {
        let given = server.tools.lock().unwrap();
        (given.folder.clone(), given.names.clone())
    };
    let Some(folder) = folder.filter(|_| !names.is_empty()) else {
        return;
    };
    let location = location_query(&folder);
    let wait = u64::try_from(TOOL_REMOVE_TIMEOUT.as_millis()).unwrap_or(u64::MAX);
    let mut removals = JoinSet::new();
    for name in names {
        let handle = Arc::clone(&server.handle);
        let path = format!("/api/experimental/mcp/{}?{location}", encode_query_component(&name));
        removals.spawn(async move {
            let _ = handle.http_json("DELETE", &path, None, wait).await;
        });
    }
    let _ = tokio::time::timeout(TOOL_REMOVE_TIMEOUT, async { while removals.join_next().await.is_some() {} }).await;
}

/// Node's `modelRef` (`src/main/agents/opencode.ts`): splits `providerID/id` and attaches `variant` only when the
/// model offers that effort (excluding `"default"`), mapping `"off"` to `"none"`.
fn opencode_model_ref(models: &[AgentModel], model_id: &str, effort: Option<&str>) -> Result<Value, String> {
    let Some((pid, mid)) = model_id.split_once('/').filter(|(p, m)| !p.is_empty() && !m.is_empty()) else {
        return Err("That model is not an OpenCode model.".into());
    };
    let mut model_obj = json!({ "providerID": pid, "id": mid });
    if let Some(effort) = effort.filter(|e| !e.is_empty() && *e != "default") {
        let public_id = public_provider_entity_id("opencode", "model", model_id);
        let offered = models
            .iter()
            .find(|m| m.id == public_id || m.id == model_id)
            .and_then(|m| m.reasoning_efforts.as_ref());
        let allowed = match offered {
            Some(list) => list.iter().any(|level| level != "default" && level == effort),
            None => false,
        };
        if allowed {
            model_obj["variant"] = json!(if effort == "off" { "none" } else { effort });
        }
    }
    Ok(model_obj)
}

/// Node's `isWait503` (`src/main/agents/opencodeClient.ts`): a 503 with no `service`, `service: null`, or
/// `service: "plugin"` means OpenCode's location plugins are still activating; a 503 naming a model source
/// (such as `"opencode"` for OpenCode Zen) is an immediate refusal.
fn is_wait_503(status: u16, body: &Value) -> bool {
    if status != 503 {
        return false;
    }
    match body.get("service") {
        None | Some(Value::Null) => true,
        Some(Value::String(service)) => service == "plugin",
        Some(_) => false,
    }
}

/// Reads every provider session in OpenCode that carries no `metadata.sotto.thread` creation mark (matching Node's
/// `unmarkedSessions` in `src/main/agents/opencode.ts`).
async fn opencode_unmarked_sessions(srv: &OpenCodeServerHandle, timeout_ms: u64) -> Result<std::collections::HashSet<String>, String> {
    let mut found = std::collections::HashSet::new();
    let mut cursor: Option<String> = None;
    for _ in 0..50 {
        let path = match &cursor {
            Some(c) => format!("/api/session?cursor={}", encode_query_component(c)),
            None => "/api/session".to_string(),
        };
        let (status, body) = srv.http_json("GET", &path, None, timeout_ms).await?;
        if !(200..300).contains(&status) {
            return Err("OpenCode refused to list sessions.".into());
        }
        let Some(data) = body.get("data").and_then(Value::as_array) else {
            return Err("OpenCode returned an unreadable session list.".into());
        };
        for session in data {
            let marked = session
                .pointer("/metadata/sotto/thread")
                .and_then(Value::as_str)
                .is_some();
            if !marked {
                if let Some(id) = session.get("id").and_then(Value::as_str) {
                    found.insert(id.to_string());
                }
            }
        }
        let next = body
            .pointer("/cursor/next")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        if data.is_empty() || next.is_none() || next == cursor {
            break;
        }
        cursor = next;
    }
    Ok(found)
}

fn encode_query_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

async fn http_request_loopback(
    port: u16,
    method: &str,
    path: &str,
    auth_header: &str,
    body: Option<&Value>,
) -> Result<(u16, Value), String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .map_err(|e| format!("Could not connect to OpenCode: {e}"))?;
    let body_bytes = match body {
        Some(v) => serde_json::to_vec(v).map_err(|e| e.to_string())?,
        None => Vec::new(),
    };
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: {auth_header}\r\nConnection: close\r\nContent-Length: {}\r\n",
        body_bytes.len()
    );
    if !body_bytes.is_empty() {
        req.push_str("Content-Type: application/json\r\n");
    }
    req.push_str("\r\n");
    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    if !body_bytes.is_empty() {
        stream
            .write_all(&body_bytes)
            .await
            .map_err(|e| e.to_string())?;
    }
    stream.flush().await.map_err(|e| e.to_string())?;

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .await
        .map_err(|e| e.to_string())?;
    let sep = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "Malformed HTTP response from OpenCode.".to_string())?;
    let head = String::from_utf8_lossy(&raw[..sep]);
    let status: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse().ok())
        .unwrap_or(500);
    let body_slice = &raw[sep + 4..];
    let parsed = if body_slice.is_empty() {
        Value::Null
    } else if is_chunked_encoding(&head) {
        let decoded = decode_chunked(body_slice);
        serde_json::from_slice(&decoded).unwrap_or(Value::Null)
    } else {
        serde_json::from_slice(body_slice).unwrap_or(Value::Null)
    };
    Ok((status, parsed))
}

fn is_chunked_encoding(head: &str) -> bool {
    head.lines().skip(1).any(|line| {
        let Some((name, value)) = line.split_once(':') else {
            return false;
        };
        name.trim().eq_ignore_ascii_case("transfer-encoding")
            && value.split(',').any(|token| token.trim().eq_ignore_ascii_case("chunked"))
    })
}

fn decode_chunked(mut input: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(pos) = input.windows(2).position(|w| w == b"\r\n") {
        let size_line = String::from_utf8_lossy(&input[..pos]);
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(size_hex, 16) else {
            break;
        };
        input = &input[pos + 2..];
        if size == 0 || input.len() < size {
            break;
        }
        out.extend_from_slice(&input[..size]);
        input = &input[size..];
        if input.starts_with(b"\r\n") {
            input = &input[2..];
        }
    }
    out
}

/// Follows one thread's server's event stream until it ends. `opened` is told on the first frame, which OpenCode sends as
/// soon as the stream is open (Node's `connected`); a stream refused, or ended before it, never tells it. Each step has
/// `silence` to finish, so any line, a heartbeat comment included, restarts the clock, and a stream silent past it ends
/// with an error (Node's `STREAM_SILENCE_MS`).
async fn run_sse_loop(
    port: u16,
    auth_header: &str,
    events: &ServerEvents,
    closing: &AtomicBool,
    opened: oneshot::Sender<()>,
    silence: Duration,
) -> Result<(), String> {
    let mut opened = Some(opened);
    let mut stream = within(silence, TcpStream::connect(("127.0.0.1", port))).await?;
    let req = format!(
        "GET /api/event HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: {auth_header}\r\nAccept: text/event-stream\r\n\r\n"
    );
    within(silence, stream.write_all(req.as_bytes())).await?;
    within(silence, stream.flush()).await?;

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    within(silence, reader.read_line(&mut status_line)).await?;
    if status_line.split_whitespace().nth(1) != Some("200") {
        return Err("OpenCode refused its event stream.".into());
    }
    // Skip HTTP response headers.
    loop {
        let mut line = String::new();
        let n = within(silence, reader.read_line(&mut line)).await?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
    }

    let mut data_buf = String::new();
    loop {
        let mut line = String::new();
        let n = within(silence, reader.read_line(&mut line)).await?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            if !data_buf.is_empty() {
                if let Ok(val) = serde_json::from_str::<Value>(&data_buf) {
                    if let Some(opened) = opened.take() {
                        let _ = opened.send(());
                    }
                    if closing.load(Ordering::SeqCst) {
                        break;
                    }
                    events.shared.handle_sse_event(&events.thread_id, &val);
                    if let Some(said) = own_session_rules(events, &val) {
                        events.session_rules.lock().unwrap().reported(rule_set(said).as_deref());
                    }
                    if settles_thread(&val) {
                        // The thread may be idle now: an outdated server of its moves to a fresh one (Node's
                        // `stopOutdated` on every emit).
                        tokio::spawn(Arc::clone(&events.shared).stop_outdated());
                    }
                }
                data_buf.clear();
            }
            continue;
        }
        if let Some(payload) = trimmed.strip_prefix("data:") {
            if !data_buf.is_empty() {
                data_buf.push('\n');
            }
            data_buf.push_str(payload.trim_start());
        }
    }
    Ok(())
}

/// One step of an event stream, which fails once it has taken longer than `silence`.
async fn within<T>(silence: Duration, step: impl std::future::Future<Output = std::io::Result<T>>) -> Result<T, String> {
    match tokio::time::timeout(silence, step).await {
        Ok(done) => done.map_err(|error| error.to_string()),
        Err(_) => Err("OpenCode stopped answering on its event stream.".into()),
    }
}

/// The rule set the thread's own provider session reports it holds now, from a `session.permissions` event.
fn own_session_rules<'a>(events: &ServerEvents, event: &'a Value) -> Option<&'a Value> {
    if event.get("type").and_then(Value::as_str) != Some("session.permissions") {
        return None;
    }
    let session = event.pointer("/data/sessionID").and_then(Value::as_str)?;
    if events.shared.resolve_sotto(session).as_deref() != Some(events.thread_id.as_str()) {
        return None;
    }
    event.pointer("/data/permissions")
}

/// Whether an event can leave its thread idle: a run ended, or a request it held was settled.
fn settles_thread(event: &Value) -> bool {
    matches!(
        event.get("type").and_then(Value::as_str),
        Some(
            "session.execution.succeeded"
                | "session.execution.interrupted"
                | "session.execution.failed"
                | "permission.replied"
                | "form.replied"
                | "form.cancelled"
        )
    )
}

fn opencode_capabilities() -> AgentCapabilities {
    AgentCapabilities {
        compact: Some(false),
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

fn opencode_id(kind: &str, key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("opencode:{kind}:{key}").as_bytes());
    format!("opencode-{kind}-{}", crate::providers::hex_encode(&hasher.finalize()))
}

fn load_opencode_records(data_directory: &Path) -> HashMap<String, OpenCodeThreadRecord> {
    crate::providers::load_thread_records(&data_directory.join(OPENCODE_THREADS_FILE), crate::providers::parse_serde_record)
}

fn parse_opencode_models(model_res: &Value) -> Vec<AgentModel> {
    let mut models = Vec::new();
    if let Some(arr) = model_res.get("data").and_then(Value::as_array) {
        for entry in arr {
            let pid = entry
                .get("providerID")
                .and_then(Value::as_str)
                .unwrap_or("opencode");
            let mid = entry
                .get("modelID")
                .or_else(|| entry.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("fixture-model");
            let full_raw = format!("{pid}/{mid}");
            let name = entry.get("name").and_then(Value::as_str).unwrap_or(&full_raw);
            let supports_images = entry
                .get("capabilities")
                .and_then(|c| c.get("input"))
                .and_then(Value::as_array)
                .is_some_and(|inputs| inputs.iter().any(|v| v.as_str() == Some("image")));
            let efforts: Vec<String> = entry
                .get("variants")
                .and_then(Value::as_array)
                .map(|v| {
                    let raw: Vec<String> = v
                        .iter()
                        .filter_map(|x| x.get("id").and_then(Value::as_str).map(ToString::to_string))
                        .collect();
                    super::order_reasoning_efforts(&raw)
                })
                .unwrap_or_default();
            models.push(AgentModel {
                id: public_provider_entity_id("opencode", "model", &full_raw),
                name: name.to_string(),
                provider: "OpenCode".into(),
                provider_id: "opencode".into(),
                ready: true,
                default_reasoning_effort: efforts.first().cloned(),
                reasoning_efforts: (!efforts.is_empty()).then_some(efforts),
                runtime_modes: Some(MODES.map(String::from).to_vec()),
                provider_modes: None,
                supports_images: Some(supports_images),
            });
        }
    }
    models
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wait_503_retries_plugin_activation_but_not_model_source_refusals() {
        assert!(is_wait_503(503, &json!({})));
        assert!(is_wait_503(503, &json!({ "service": null })));
        assert!(is_wait_503(503, &json!({ "service": "plugin" })));
        assert!(!is_wait_503(503, &json!({ "service": "opencode" })));
        assert!(!is_wait_503(400, &json!({ "service": "plugin" })));
    }

    #[test]
    fn chunked_header_decoding_and_query_encoding_handle_edge_cases() {
        assert!(is_chunked_encoding("HTTP/1.1 200 OK\r\nTransfer-Encoding:  gzip, Chunked\r\n"));
        assert!(!is_chunked_encoding("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"));
        assert_eq!(decode_chunked(b"5;ext=1\r\nhello\r\n0\r\n\r\n"), b"hello");
        assert_eq!(encode_query_component("a/b+c=1~_-."), "a%2Fb%2Bc%3D1~_-.");
    }

    /// A thread's server is in use while a command runs for it, a turn runs, a request waits for the user or a prompt it
    /// sent has not been seen running for a minute, and only then, so an update or the idle sweep stops it at no other
    /// time.
    #[tokio::test]
    async fn a_thread_is_busy_while_a_command_turn_request_or_unseen_prompt_holds_it() {
        let dir = tempfile::tempdir().unwrap();
        let adapter = OpenCodeAdapter::new(OpenCodeAdapterConfig::native(dir.path().to_path_buf()));
        let shared = &adapter.shared;
        assert!(!shared.busy("t1"));

        let hold = adapter.hold("t1");
        let second = adapter.hold("t1");
        assert!(shared.busy("t1"));
        drop(hold);
        assert!(shared.busy("t1"), "one command still runs");
        drop(second);
        assert!(!shared.busy("t1"));

        shared.active_turns.lock().unwrap().insert("t1".into(), ("turn-1".into(), json!({})));
        assert!(shared.busy("t1"));
        assert!(!shared.busy("t2"), "another thread's turn holds nothing here");
        shared.active_turns.lock().unwrap().clear();

        shared.pending_requests.lock().unwrap().insert(
            "req-1".into(),
            PendingOpenCodeRequest::Permission { sotto_thread_id: "t1".into(), native_session_id: "s1".into(), permission_id: "p1".into() },
        );
        assert!(shared.busy("t1"));
        shared.pending_requests.lock().unwrap().clear();

        shared.awaiting_turn.lock().unwrap().insert("t1".into(), Instant::now());
        assert!(shared.busy("t1"));
        let unseen_for_a_minute = Instant::now().checked_sub(UNCONFIRMED_PROMPT_HOLD).unwrap();
        shared.awaiting_turn.lock().unwrap().insert("t1".into(), unseen_for_a_minute);
        assert!(!shared.busy("t1"), "a prompt unseen for a minute no longer holds the server");
    }

    const FAKE_OPENCODE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeOpenCodeServer.mjs");

    /// The scripted OpenCode server in its own folder, its data in `data` and threads working in the folder itself.
    struct Fake {
        dir: tempfile::TempDir,
        data: PathBuf,
    }

    impl Fake {
        fn new(script: Value) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let data = dir.path().join("data");
            fs::create_dir_all(&data).unwrap();
            fs::write(data.join("script.json"), script.to_string()).unwrap();
            Self { dir, data }
        }

        fn config(&self) -> OpenCodeAdapterConfig {
            OpenCodeAdapterConfig::fake(self.data.clone(), FAKE_OPENCODE.into())
        }

        fn folder(&self) -> String {
            self.dir.path().to_string_lossy().into_owned()
        }

        /// Every request the fake's servers took, in order, each with the process that took it.
        fn requests(&self) -> Vec<Value> {
            fs::read_to_string(self.data.join("requests.jsonl"))
                .unwrap_or_default()
                .lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .collect()
        }

        /// The requests of one kind, in order.
        fn of(&self, method: &str) -> Vec<Value> {
            self.requests().into_iter().filter(|record| record["method"] == method).collect()
        }

        /// One driver action, taken by the server holding `session`.
        fn drive(&self, session: &str, action: Value) {
            let mut action = action;
            action["id"] = json!(Uuid::new_v4().to_string());
            action["sessionId"] = json!(session);
            fs::write(self.data.join("control.json"), action.to_string()).unwrap();
        }

        /// One driver action, waiting until the server has taken it, so another can follow.
        async fn drive_taken(&self, session: &str, action: Value) {
            self.drive(session, action);
            let control = self.data.join("control.json");
            eventually(|| !control.exists(), "the fake took the action").await;
        }
    }

    fn send(thread_id: &str, message_id: &str, cwd: &str) -> SendMessageRequest {
        SendMessageRequest {
            thread_id: thread_id.into(),
            record_seed: crate::provider::ThreadRecordSeed { project_id: "project-1".into(), title: "T".into(), created_at: "2026-12-01T10:00:00.000Z".into() },
            message_id: message_id.into(),
            cwd: cwd.into(),
            model_id: Some("opencode/fixture-model".into()),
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

    /// Waits up to fifteen seconds for `ready`.
    async fn eventually(mut ready: impl FnMut() -> bool, what: &str) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while !ready() {
            assert!(Instant::now() < deadline, "{what}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    fn session_of(adapter: &OpenCodeAdapter, thread_id: &str) -> String {
        adapter.shared.records.lock().unwrap()[thread_id].session_id.clone()
    }

    /// The process that took each request of `method` for `session`, in order.
    fn process_for(fake: &Fake, method: &str, session: &str) -> Vec<u64> {
        fake.of(method)
            .iter()
            .filter(|record| record["params"]["sessionID"] == session)
            .filter_map(|record| record["process"].as_u64())
            .collect()
    }

    /// The process each thread's provider session was made on.
    fn created_on(fake: &Fake) -> Vec<u64> {
        fake.of("session.create").iter().filter_map(|record| record["process"].as_u64()).collect()
    }

    /// The thread's running turn ends with a reply, once the adapter has seen it run.
    async fn end_turn(fake: &Fake, adapter: &OpenCodeAdapter, thread_id: &str) {
        eventually(|| adapter.shared.active_turns.lock().unwrap().contains_key(thread_id), "the turn ran").await;
        fake.drive(&session_of(adapter, thread_id), json!({ "type": "complete", "text": "Done" }));
        eventually(|| !adapter.shared.in_turn(thread_id), "the turn ended").await;
    }

    /// A send for a thread that shows `mode`.
    fn send_in(mode: &str, message_id: &str, cwd: &str) -> SendMessageRequest {
        SendMessageRequest { runtime_mode: Some(mode.into()), ..send("a", message_id, cwd) }
    }

    /// What OpenCode is sent for each mode, as Node's `opencodeRules` gives it.
    fn rules_of(mode: &str) -> Vec<Value> {
        let edit = match mode {
            "full-access" => return vec![json!({ "action": "*", "resource": "*", "effect": "allow" })],
            "auto-accept-edits" => "allow",
            _ => "ask",
        };
        let rule = |(action, effect)| json!({ "action": action, "resource": "*", "effect": effect });
        [("shell", "ask"), ("edit", edit), ("external_directory", "ask"), ("webfetch", "ask"), ("websearch", "ask"), ("subagent", "ask")].map(rule).to_vec()
    }

    /// The rules thread a's provider session holds now, as OpenCode keeps them.
    fn rules_held(fake: &Fake, adapter: &OpenCodeAdapter) -> Value {
        let stored: Value = serde_json::from_slice(&fs::read(fake.data.join("native-sessions.json")).unwrap()).unwrap();
        stored["sessions"][session_of(adapter, "a")]["permissions"].clone()
    }

    /// Every change of a provider session's rules and every prompt OpenCode took, in order: the rules, or null for a prompt.
    fn changes_and_prompts(fake: &Fake) -> Vec<Value> {
        let kept = |record: &Value| matches!(record["method"].as_str(), Some("session.update" | "session.prompt"));
        fake.requests().iter().filter(|record| kept(record)).map(|record| record["params"]["permissions"].clone()).collect()
    }

    /// Takes a command as far as it goes now, and says whether it still waits.
    async fn still_waits<T>(command: &mut BoxFuture<'_, T>) -> bool {
        std::future::poll_fn(|cx| std::task::Poll::Ready(command.as_mut().poll(cx).is_pending())).await
    }

    /// Gives a provider session of thread a's other rules, as nothing of this adapter's own does.
    async fn give_rules(adapter: &OpenCodeAdapter, session: &str, rules: Value) {
        let server = adapter.shared.servers.lock().unwrap()["a"].clone();
        let path = format!("/api/session/{session}");
        let (status, _) = server.handle.http_json("PATCH", &path, Some(&json!({ "permissions": rules })), 3_000).await.unwrap();
        assert_eq!(status, 204);
    }

    async fn reconnect(adapter: &OpenCodeAdapter) {
        adapter.disconnect().await.unwrap();
        adapter.connect(mpsc::unbounded_channel().0).await.unwrap();
    }

    /// A thread's first start creates its provider session with the rules of the mode it shows, and needs no change after.
    /// One that shows no mode, or Auto, which an earlier build offered, runs in Ask for approval as Node runs it.
    #[tokio::test]
    async fn a_first_start_sends_the_rules_of_the_mode_shown() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        adapter.connect(mpsc::unbounded_channel().0).await.unwrap();
        assert_eq!(adapter.models()[0].runtime_modes, Some(MODES.map(String::from).to_vec()));
        let ask = "approval-required";
        for (shown, runs_in) in [(Some(ask), ask), (Some("auto-accept-edits"), "auto-accept-edits"), (Some("full-access"), "full-access"), (Some("auto"), ask), (None, ask)] {
            let thread = format!("{shown:?}");
            adapter.send_message(SendMessageRequest { runtime_mode: shown.map(String::from), ..send(&thread, &thread, &fake.folder()) }).await.unwrap();
            assert_eq!(fake.of("session.create").last().unwrap()["params"]["permissions"], json!(rules_of(runs_in)), "{shown:?}");
            assert_eq!(adapter.shared.records.lock().unwrap()[&thread].extra["runtimeMode"], runs_in);
            assert_eq!(adapter.session_mode(&thread, true, shown), SessionMode::Follows);
        }
        assert_eq!(changes_and_prompts(&fake), vec![Value::Null; 5], "five prompts and no change of rules");
        adapter.disconnect().await.unwrap();
    }

    /// A provider session in no mode, as an earlier build of this host made them, or in a wider one than its thread shows is
    /// given the shown mode's rules before its prompt, and so is one that still allows a tool of Sotto's its thread no longer
    /// has. While OpenCode does not confirm them, nothing is sent.
    #[tokio::test]
    async fn a_session_in_another_mode_is_put_in_the_one_shown_before_its_prompt() {
        let ask = json!(rules_of("approval-required"));
        for other in [json!([]), json!(rules_of("full-access")), ask_and_allows()] {
            let fake = Fake::new(json!({ "migrationMs": 1 }));
            let adapter = OpenCodeAdapter::new(fake.config());
            adapter.connect(mpsc::unbounded_channel().0).await.unwrap();
            adapter.send_message(send_in("approval-required", "m-1", &fake.folder())).await.unwrap();
            end_turn(&fake, &adapter, "a").await;
            give_rules(&adapter, &session_of(&adapter, "a"), other.clone()).await;
            reconnect(&adapter).await;

            for script in [json!({ "refuse": { "session.update": 400 } }), json!({ "loseAnswer": { "session.update": true } })] {
                fs::write(fake.data.join("script.json"), script.to_string()).unwrap();
                let not_sent = adapter.send_message(send_in("approval-required", "m-2", &fake.folder())).await;
                assert_eq!(not_sent.unwrap_err(), MODE_NOT_SET, "{script}");
            }
            // The change whose answer was lost was made, which the next send reads on a fresh server.
            adapter.send_message(send_in("approval-required", "m-3", &fake.folder())).await.unwrap();
            assert_eq!(changes_and_prompts(&fake), [Value::Null, other, ask.clone(), ask.clone(), Value::Null]);
            assert_eq!(rules_held(&fake, &adapter), ask);
            let asked = fake.of("session.update");
            assert_ne!(fake.of("session.prompt")[1]["process"], asked.last().unwrap()["process"]);
            adapter.disconnect().await.unwrap();
        }
    }

    /// A started Full access thread narrowed to Ask for approval has its provider session's rules changed at once, before
    /// any later turn, with the mode saved on its record. A mode OpenCode has no rules for is refused.
    #[tokio::test]
    async fn narrowing_a_started_thread_changes_its_sessions_rules_before_the_next_turn() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        adapter.connect(mpsc::unbounded_channel().0).await.unwrap();
        adapter.send_message(send_in("full-access", "m-1", &fake.folder())).await.unwrap();
        end_turn(&fake, &adapter, "a").await;
        let change = |mode: &str| adapter.configure_thread("a".into(), None, Some(mode.into()), None, None);
        assert_eq!(change("auto").await.unwrap_err(), MODE_UNSUPPORTED);

        change("approval-required").await.unwrap();
        let ask = json!(rules_of("approval-required"));
        assert_eq!(rules_held(&fake, &adapter), ask);
        let saved: Value = serde_json::from_slice(&fs::read(fake.data.join(OPENCODE_THREADS_FILE)).unwrap()).unwrap();
        assert_eq!(saved["a"]["runtimeMode"], "approval-required");
        adapter.send_message(send_in("approval-required", "m-2", &fake.folder())).await.unwrap();
        assert_eq!(changes_and_prompts(&fake), [Value::Null, ask, Value::Null], "one change, before the second prompt");
        adapter.disconnect().await.unwrap();
    }

    /// A change of mode OpenCode refuses, or makes and never answers, is not a success, and the thread's next turn runs in
    /// the mode it still shows. The server that never answered is stopped, so the change cannot come after that turn's rules.
    #[tokio::test]
    async fn a_refused_or_unanswered_change_is_no_success_and_the_next_send_runs_no_wider() {
        let (ask, full) = (json!(rules_of("approval-required")), json!(rules_of("full-access")));
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        adapter.connect(mpsc::unbounded_channel().0).await.unwrap();
        adapter.send_message(send_in("approval-required", "m-1", &fake.folder())).await.unwrap();
        end_turn(&fake, &adapter, "a").await;
        let widen = || adapter.configure_thread("a".into(), None, Some("full-access".into()), None, None);

        for (status, words) in [(400, MODE_REFUSED), (404, SESSION_GONE)] {
            fs::write(fake.data.join("script.json"), json!({ "refuse": { "session.update": status } }).to_string()).unwrap();
            assert_eq!(widen().await.unwrap_err(), words);
        }
        adapter.send_message(send_in("approval-required", "m-2", &fake.folder())).await.unwrap();
        assert_eq!(rules_held(&fake, &adapter), ask);
        end_turn(&fake, &adapter, "a").await;

        let server = adapter.shared.servers.lock().unwrap()["a"].clone();
        fs::write(fake.data.join("script.json"), json!({ "loseAnswer": { "session.update": true } }).to_string()).unwrap();
        assert_eq!(widen().await.unwrap_err(), MODE_UNKNOWN);
        assert_eq!(rules_held(&fake, &adapter), full, "OpenCode made the change");
        assert!(server.session_rules.lock().unwrap().unanswered.is_some());
        assert_eq!(port_of(&adapter, "a"), None, "nothing can run in it");
        assert_eq!(adapter.shared.records.lock().unwrap()["a"].extra["runtimeMode"], "approval-required");
        adapter.send_message(send_in("approval-required", "m-3", &fake.folder())).await.unwrap();
        assert_eq!(rules_held(&fake, &adapter), ask);
        assert_eq!(changes_and_prompts(&fake), [Value::Null, full.clone(), full.clone(), Value::Null, full, ask, Value::Null]);
        adapter.disconnect().await.unwrap();
    }

    /// A thread in a turn, or asking the user in one, takes no change of mode, nor of the model asked with it, as in Node.
    #[tokio::test]
    async fn a_thread_in_a_turn_takes_no_change_of_mode() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        adapter.connect(mpsc::unbounded_channel().0).await.unwrap();
        adapter.send_message(send_in("full-access", "m-1", &fake.folder())).await.unwrap();
        let mode = || adapter.configure_thread("a".into(), Some("opencode/text-only".into()), Some("approval-required".into()), None, None);
        assert_eq!(mode().await.unwrap_err(), THREAD_BUSY);
        fake.drive_taken(&session_of(&adapter, "a"), json!({ "type": "permission", "text": "Run build?" })).await;
        eventually(|| !adapter.shared.pending_requests.lock().unwrap().is_empty(), "the permission was shown").await;
        assert_eq!(mode().await.unwrap_err(), THREAD_BUSY);
        assert!(fake.of("session.update").is_empty() && fake.of("session.switchModel").is_empty(), "OpenCode was asked nothing");
        adapter.disconnect().await.unwrap();
    }

    /// Rules the provider session reports that this adapter did not put on it are never taken as the thread's: the shown
    /// mode's go back before the next prompt, a steer's too.
    #[tokio::test]
    async fn rules_changed_elsewhere_are_put_right_before_the_next_prompt() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        adapter.connect(mpsc::unbounded_channel().0).await.unwrap();
        adapter.send_message(send_in("approval-required", "m-1", &fake.folder())).await.unwrap();
        let server = adapter.shared.servers.lock().unwrap()["a"].clone();
        let full = json!(rules_of("full-access"));
        give_rules(&adapter, &session_of(&adapter, "a"), full.clone()).await;
        eventually(|| server.session_rules.lock().unwrap().held.is_none(), "the event put the known rules in doubt").await;

        adapter.send_message(send_in("approval-required", "m-2", &fake.folder())).await.unwrap();
        assert_eq!(changes_and_prompts(&fake), [Value::Null, full, json!(rules_of("approval-required")), Value::Null]);
        adapter.disconnect().await.unwrap();
    }

    /// Rules changed after OpenCode made a thread's provider session and before its answer was read, whose report names no
    /// session this adapter knows yet, are put right before the first prompt.
    #[tokio::test]
    async fn rules_changed_while_a_session_is_made_are_put_right_before_its_first_prompt() {
        let fake = Fake::new(json!({ "migrationMs": 1, "holdCreateAnswer": "answer-create" }));
        let adapter = OpenCodeAdapter::new(fake.config());
        adapter.connect(mpsc::unbounded_channel().0).await.unwrap();
        let server = adapter.thread_server("a", &fake.folder()).await.unwrap();
        let mut sent = adapter.send_message(send_in("approval-required", "m-1", &fake.folder()));
        while fake.of("session.create").is_empty() {
            assert!(still_waits(&mut sent).await);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let (_, made) = server.handle.http_json("GET", "/api/session", None, 3_000).await.unwrap();
        let full = json!(rules_of("full-access"));
        give_rules(&adapter, made["data"][0]["id"].as_str().unwrap(), full.clone()).await;
        fs::write(fake.data.join("answer-create"), "").unwrap();
        sent.await.unwrap();
        assert_eq!(changes_and_prompts(&fake), [full, json!(rules_of("approval-required")), Value::Null]);
        adapter.disconnect().await.unwrap();
    }

    /// A server that never answered a change of rules keeps its thread while a turn or background work runs on it, and is
    /// replaced before the next send after.
    #[tokio::test]
    async fn a_server_that_never_answered_a_rule_change_is_replaced_once_nothing_runs_on_it() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        adapter.connect(mpsc::unbounded_channel().0).await.unwrap();
        adapter.send_message(send_in("full-access", "m-1", &fake.folder())).await.unwrap();
        let server = adapter.shared.servers.lock().unwrap()["a"].clone();
        server.session_rules.lock().unwrap().unanswered = Some(mode_rules("full-access"));
        adapter.send_message(send_in("full-access", "m-2", &fake.folder())).await.unwrap();
        assert_eq!(port_of(&adapter, "a"), Some(server.handle.port), "a steer stays with its turn");
        end_turn(&fake, &adapter, "a").await;
        adapter.shared.background.lock().unwrap().entry("a".into()).or_default().started(Some(&json!({ "status": "running", "shellID": "sh_1" })));
        adapter.settled_server("a", &fake.folder()).await.unwrap();
        assert_eq!(port_of(&adapter, "a"), Some(server.handle.port), "its background work runs there");
        adapter.shared.background.lock().unwrap().clear();

        adapter.send_message(send_in("full-access", "m-3", &fake.folder())).await.unwrap();
        assert_ne!(port_of(&adapter, "a"), Some(server.handle.port));
        assert!(std::net::TcpStream::connect(("127.0.0.1", server.handle.port)).is_err(), "the old one had ended");
        adapter.disconnect().await.unwrap();
    }

    /// A change of mode that waited behind a change of tool allows OpenCode then never answered, which carries the old mode's
    /// rules, goes to a fresh server. While background work keeps the old one, the change is refused whole, and only a
    /// prompt that the late change would let run no wider goes there.
    #[tokio::test]
    async fn an_unanswered_change_of_tool_allows_cannot_widen_a_mode_chosen_after_it() {
        for background in [false, true] {
            let fake = Fake::new(json!({ "migrationMs": 1 }));
            let adapter = OpenCodeAdapter::new(fake.config());
            adapter.connect(mpsc::unbounded_channel().0).await.unwrap();
            adapter.send_message(send_in("full-access", "m-1", &fake.folder())).await.unwrap();
            end_turn(&fake, &adapter, "a").await;
            let server = adapter.shared.servers.lock().unwrap()["a"].clone();
            let turn = server.rules_turn.lock().await;
            let mut narrow = adapter.configure_thread("a".into(), Some("opencode/text-only".into()), Some("approval-required".into()), None, None);
            assert!(still_waits(&mut narrow).await, "the change waits for the rules");

            server.tools.lock().unwrap().actions = vec!["sotto_watcher_late".into()];
            fs::write(fake.data.join("script.json"), json!({ "loseAnswer": { "session.update": true } }).to_string()).unwrap();
            set_rules(&adapter.shared, "a", &server, None, 3_000).await.unwrap();
            if background {
                adapter.shared.background.lock().unwrap().entry("a".into()).or_default().started(Some(&json!({ "status": "running", "shellID": "sh_1" })));
            }
            drop(turn);
            if background {
                assert_eq!(narrow.await.unwrap_err(), THREAD_BUSY);
                assert_eq!(adapter.send_message(send_in("approval-required", "m-2", &fake.folder())).await.unwrap_err(), MODE_NOT_SET);
                assert_eq!((fake.of("session.update").len(), fake.of("session.switchModel").len(), fake.of("session.prompt").len()), (1, 0, 1));
                adapter.send_message(send_in("full-access", "m-3", &fake.folder())).await.unwrap();
                assert_eq!(port_of(&adapter, "a"), Some(server.handle.port));
            } else {
                narrow.await.unwrap();
                assert_ne!(port_of(&adapter, "a"), Some(server.handle.port));
                assert_eq!(rules_held(&fake, &adapter), json!(rules_of("approval-required")));
            }
            adapter.disconnect().await.unwrap();
        }
    }

    /// What a scripted OpenCode does with one request: the rules the session reports meanwhile, then its status and the rules read.
    type Scripted = (Option<Vec<Rule>>, u16, Option<Vec<Rule>>);

    /// Answers one request after another as `script` says, and keeps the method of each.
    fn answering(listener: tokio::net::TcpListener, server: &ThreadServer, script: Vec<Scripted>) -> Arc<Mutex<Vec<String>>> {
        let (known, asked) = (Arc::clone(&server.session_rules), Arc::<Mutex<Vec<String>>>::default());
        let methods = Arc::clone(&asked);
        tokio::spawn(async move {
            for (reported, status, read) in script {
                let mut stream = BufReader::new(listener.accept().await.unwrap().0);
                let (mut line, mut length) = (String::new(), 0);
                stream.read_line(&mut line).await.unwrap();
                methods.lock().unwrap().push(line.split(' ').next().unwrap().to_string());
                while line != "\r\n" {
                    line.clear();
                    stream.read_line(&mut line).await.unwrap();
                    length = line.strip_prefix("Content-Length: ").map_or(length, |value| value.trim().parse().unwrap());
                }
                stream.read_exact(&mut vec![0; length]).await.unwrap();
                if let Some(rules) = reported {
                    known.lock().unwrap().reported(Some(&rules));
                }
                let body = read.map(|rules| json!({ "data": { "permissions": rules_json(&rules) } }).to_string()).unwrap_or_default();
                stream.write_all(format!("HTTP/1.1 {status} Scripted\r\n\r\n{body}").as_bytes()).await.unwrap();
            }
        });
        asked
    }

    /// An answer that other rules were reported during may be the older news. A read is then not counted, and the change goes
    /// out. A change OpenCode accepted is a success only where one more read says just its rules, as when the report was the
    /// late echo of the change before. Otherwise OpenCode has not said what the session holds, whatever it would answer next.
    #[tokio::test]
    async fn an_answer_a_report_of_other_rules_overtook_is_not_taken_for_the_rules_held() {
        let actions = vec!["sotto_watcher_tell_watcher".to_string()];
        let bare = mode_rules("approval-required");
        let (ask, full) = (super::with_tools(bare.clone(), &actions), super::with_tools(mode_rules("full-access"), &actions));
        let read = |reported: Option<&Vec<Rule>>, rules: &Vec<Rule>| (reported.cloned(), 200, Some(rules.clone()));
        let says = |reported: Option<&Vec<Rule>>, status: u16| (reported.cloned(), status, None);
        let overtaken_then = |next: Scripted| vec![says(Some(&full), 204), next, says(None, 400)];
        let (narrow, there_and_back) = (&["approval-required"][..], &["full-access", "approval-required"][..]);
        let (done, refused, unanswered) = (Ok(()), Err(RulesNotSet::Refused), Err(RulesNotSet::Unanswered));
        for (held, modes, script, asked, ends) in [
            (None, narrow, vec![read(Some(&full), &ask), says(Some(&ask), 204)], "GET PATCH", vec![done]),
            (None, narrow, vec![read(Some(&full), &ask), says(None, 400)], "GET PATCH", vec![refused]),
            (Some(&bare), narrow, vec![says(Some(&full), 400)], "PATCH", vec![refused]),
            (Some(&ask), there_and_back, vec![says(None, 204), says(Some(&full), 204), read(Some(&ask), &ask)], "PATCH PATCH GET", vec![done, done]),
            (Some(&ask), there_and_back, vec![says(None, 400), read(Some(&full), &ask), says(Some(&ask), 204)], "PATCH GET PATCH", vec![refused, done]),
            (Some(&full), narrow, overtaken_then(read(None, &full)), "PATCH GET", vec![unanswered]),
            (Some(&full), narrow, overtaken_then(read(Some(&full), &ask)), "PATCH GET", vec![unanswered]),
            (Some(&full), narrow, overtaken_then(says(None, 500)), "PATCH GET", vec![unanswered]),
            (Some(&full), narrow, overtaken_then(says(None, 404)), "PATCH GET", vec![unanswered]),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let adapter = OpenCodeAdapter::new(OpenCodeAdapterConfig::native(dir.path().to_path_buf()));
            let record = OpenCodeThreadRecord { session_id: "ses_a".into(), cwd: "/".into(), model_id: None, reasoning_effort: None, extra: Map::new() };
            adapter.shared.records.lock().unwrap().insert("a".into(), record);
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let server = tooled_server(listener.local_addr().unwrap().port(), "/");
            server.tools.lock().unwrap().actions = actions.clone();
            server.session_rules.lock().unwrap().held = held.cloned();
            let methods = answering(listener, &server, script);
            let mut set = Vec::new();
            for mode in modes {
                set.push(set_rules(&adapter.shared, "a", &server, Some(mode), 15_000).await);
            }
            assert_eq!((methods.lock().unwrap().join(" ").as_str(), &set), (asked, &ends));
            assert_eq!(server.session_rules.lock().unwrap().held.as_ref(), (ends.last() == Some(&done)).then_some(&ask), "{asked}");
        }
    }

    /// A mode OpenCode took is a success though its record could not be saved, and the next send saves it.
    #[tokio::test]
    async fn a_mode_whose_record_could_not_be_saved_is_saved_by_the_next_send() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        adapter.connect(mpsc::unbounded_channel().0).await.unwrap();
        adapter.send_message(send_in("full-access", "m-1", &fake.folder())).await.unwrap();
        end_turn(&fake, &adapter, "a").await;
        let (store, aside) = (fake.data.join(OPENCODE_THREADS_FILE), fake.data.join("set-aside.json"));
        fs::rename(&store, &aside).unwrap();
        fs::create_dir(&store).unwrap();
        adapter.configure_thread("a".into(), None, Some("approval-required".into()), None, None).await.unwrap();
        fs::remove_dir(&store).unwrap();
        fs::rename(&aside, &store).unwrap();
        let saved = || serde_json::from_slice::<Value>(&fs::read(&store).unwrap()).unwrap()["a"]["runtimeMode"].clone();
        assert_eq!(saved(), "full-access");
        adapter.send_message(send_in("approval-required", "m-2", &fake.folder())).await.unwrap();
        assert_eq!(saved(), "approval-required");
        adapter.disconnect().await.unwrap();
    }

    /// Where OpenCode takes the model of a change and refuses its mode, the thread still shows its old model, and its next
    /// send puts that back before its prompt.
    #[tokio::test]
    async fn a_model_taken_with_a_refused_mode_is_put_back_by_the_next_send() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        adapter.connect(mpsc::unbounded_channel().0).await.unwrap();
        adapter.send_message(send("a", "m-1", &fake.folder())).await.unwrap();
        end_turn(&fake, &adapter, "a").await;
        fs::write(fake.data.join("script.json"), json!({ "refuse": { "session.update": 400 } }).to_string()).unwrap();
        let both = adapter.configure_thread("a".into(), Some("opencode/text-only".into()), Some("full-access".into()), None, None);
        assert_eq!(both.await.unwrap_err(), MODE_REFUSED);
        adapter.send_message(send("a", "m-2", &fake.folder())).await.unwrap();
        let said = |record: &Value| record["params"]["model"]["id"].as_str().unwrap_or("prompt").to_string();
        let kept = |record: &&Value| matches!(record["method"].as_str(), Some("session.switchModel" | "session.prompt"));
        assert_eq!(fake.requests().iter().filter(kept).map(said).collect::<Vec<_>>(), ["prompt", "text-only", "fixture-model", "prompt"]);
        adapter.disconnect().await.unwrap();
    }

    fn port_of(adapter: &OpenCodeAdapter, thread_id: &str) -> Option<u16> {
        adapter.shared.servers.lock().unwrap().get(thread_id).map(|server| server.handle.port)
    }

    /// Two threads in one folder each run on a server of their own, which neither the connect check's server nor the
    /// other thread's is, and every command for a thread goes to its own: its prompts, model change, answer and stop.
    #[tokio::test]
    async fn each_thread_runs_on_its_own_server_and_its_commands_go_there() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        let (events, mut received) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();
        let probe = fake.of("server.info")[0]["process"].as_u64().unwrap();

        adapter.send_message(send("a", "m-1", &fake.folder())).await.unwrap();
        adapter.send_message(send("b", "m-2", &fake.folder())).await.unwrap();
        let (a, b) = (session_of(&adapter, "a"), session_of(&adapter, "b"));
        let made = created_on(&fake);
        assert_eq!(made.len(), 2);
        let (server_a, server_b) = (made[0], made[1]);
        assert_ne!(server_a, server_b, "two threads in one folder share no server");
        assert!(![server_a, server_b].contains(&probe), "the connect check's server is no thread's");
        assert_eq!(process_for(&fake, "session.prompt", &a), [server_a]);
        assert_eq!(process_for(&fake, "session.prompt", &b), [server_b]);

        adapter.send_message(send("a", "m-3", &fake.folder())).await.unwrap();
        assert_eq!(process_for(&fake, "session.prompt", &a), [server_a, server_a], "a thread keeps its server");
        adapter
            .configure_thread("a".into(), Some("opencode/text-only".into()), None, None, None)
            .await
            .unwrap();
        assert_eq!(process_for(&fake, "session.switchModel", &a), [server_a]);

        fake.drive(&b, json!({ "type": "permission", "text": "Run build?" }));
        let mut asked = None;
        eventually(
            || {
                while let Ok(event) = received.try_recv() {
                    if let ProviderEvent::RequestOpened { thread_id, request } = event {
                        assert_eq!(thread_id, "b", "only b's server asked");
                        asked = request["id"].as_str().map(ToString::to_string);
                    }
                }
                asked.is_some()
            },
            "b's permission was shown",
        )
        .await;
        adapter
            .answer_request(AnswerRequestInput {
                thread_id: "b".into(),
                request_id: asked.unwrap(),
                answer: String::new(),
                approved: Some(true),
                permission_choice: None,
                question_answers: None,
                skipped: None,
            })
            .await
            .unwrap();
        assert_eq!(process_for(&fake, "session.permission.reply", &b), [server_b]);
        adapter.interrupt("b".into()).await.unwrap();
        assert_eq!(process_for(&fake, "session.interrupt", &b), [server_b]);
        assert!(!fake.data.join("violations.jsonl").exists());
        adapter.disconnect().await.unwrap();
        assert!(adapter.shared.servers.lock().unwrap().is_empty());
    }

    /// A thread's server that sits idle past `session_idle` is stopped, while a thread with a turn running keeps its own;
    /// the stopped thread's next send starts a fresh server, which reads its provider session as before.
    #[tokio::test]
    async fn an_idle_threads_server_stops_while_a_working_ones_stays() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let mut config = fake.config();
        config.session_idle = Duration::from_millis(400);
        config.reaper_sweep = Duration::from_millis(50);
        let adapter = OpenCodeAdapter::new(config);
        let (events, _received) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();

        adapter.send_message(send("idle", "m-1", &fake.folder())).await.unwrap();
        adapter.send_message(send("working", "m-2", &fake.folder())).await.unwrap();
        let idle = session_of(&adapter, "idle");
        let first = process_for(&fake, "session.prompt", &idle)[0];
        let idle_port = port_of(&adapter, "idle").unwrap();
        eventually(|| adapter.shared.active_turns.lock().unwrap().len() == 2, "both turns ran").await;
        fake.drive(&idle, json!({ "type": "complete", "text": "Done" }));

        eventually(|| port_of(&adapter, "idle").is_none(), "the idle thread's server was stopped").await;
        eventually(|| std::net::TcpStream::connect(("127.0.0.1", idle_port)).is_err(), "its process ended").await;
        tokio::time::sleep(Duration::from_millis(600)).await;
        let working = port_of(&adapter, "working").expect("a working thread keeps its server");
        assert!(std::net::TcpStream::connect(("127.0.0.1", working)).is_ok());

        adapter.send_message(send("idle", "m-3", &fake.folder())).await.unwrap();
        let prompts = process_for(&fake, "session.prompt", &idle);
        assert_eq!(prompts.len(), 2);
        assert_ne!(prompts[1], first, "its next send started a fresh server");
        assert!(!fake.data.join("violations.jsonl").exists());
        adapter.disconnect().await.unwrap();
    }

    /// After an update, an idle thread's server stops at once and a working one's once its turn ends (ADR-0042), so each
    /// thread's next action runs on the new client while nothing in flight is cut short.
    #[tokio::test]
    async fn an_update_retires_idle_servers_now_and_working_ones_once_their_turn_ends() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        let (events, _received) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();

        adapter.send_message(send("idle", "m-1", &fake.folder())).await.unwrap();
        adapter.send_message(send("working", "m-2", &fake.folder())).await.unwrap();
        let (idle, working) = (session_of(&adapter, "idle"), session_of(&adapter, "working"));
        eventually(|| adapter.shared.active_turns.lock().unwrap().len() == 2, "both turns ran").await;
        fake.drive(&idle, json!({ "type": "complete", "text": "Done" }));
        eventually(|| !adapter.shared.busy("idle"), "the idle thread's turn ended").await;

        adapter.client_updated().await.unwrap();
        assert!(port_of(&adapter, "idle").is_none(), "an idle thread's outdated server stops at once");
        assert!(port_of(&adapter, "working").is_some(), "a working thread finishes on the old client");

        fake.drive(&working, json!({ "type": "complete", "text": "Done" }));
        eventually(|| port_of(&adapter, "working").is_none(), "the working thread's server retired once idle").await;
        adapter.send_message(send("working", "m-3", &fake.folder())).await.unwrap();
        let prompts = process_for(&fake, "session.prompt", &working);
        assert_eq!(prompts.len(), 2);
        assert_ne!(prompts[0], prompts[1], "its next send runs on a fresh server");
        adapter.disconnect().await.unwrap();
    }

    /// A thread whose turn left a subagent and a shell running in the background keeps its server through the idle sweep
    /// and through an update, since stopping it would end them (#2635), and loses it once both have ended and been
    /// reported.
    #[tokio::test]
    async fn a_threads_server_stays_while_its_background_work_runs() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let mut config = fake.config();
        // Any server not busy is idle at once, and the sweep runs only when the test calls it.
        config.session_idle = Duration::ZERO;
        config.reaper_sweep = Duration::from_secs(3_600);
        let adapter = OpenCodeAdapter::new(config);
        let (events, _received) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();

        adapter.send_message(send("a", "m-1", &fake.folder())).await.unwrap();
        let session = session_of(&adapter, "a");
        eventually(|| adapter.shared.active_turns.lock().unwrap().contains_key("a"), "the turn ran").await;
        fake.drive_taken(&session, json!({ "type": "background", "kind": "subagent", "description": "Review" })).await;
        fake.drive_taken(&session, json!({ "type": "background", "kind": "shell", "command": "npm run dev", "text": "Started both" })).await;
        eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key("a"), "the turn ended").await;
        let port = port_of(&adapter, "a").unwrap();

        adapter.shared.sweep().await;
        assert_eq!(port_of(&adapter, "a"), Some(port), "the idle sweep keeps a server with work running on it");
        adapter.client_updated().await.unwrap();
        assert_eq!(port_of(&adapter, "a"), Some(port), "an update keeps an outdated server with work running on it");

        fake.drive_taken(&session, json!({ "type": "background-end" })).await;
        let left = || adapter.shared.background.lock().unwrap().get("a").map(|work| work.work.len());
        eventually(|| left() == Some(1), "the subagent's end was reported").await;
        adapter.shared.sweep().await;
        assert_eq!(port_of(&adapter, "a"), Some(port), "the shell still runs");

        fake.drive_taken(&session, json!({ "type": "background-end" })).await;
        eventually(|| port_of(&adapter, "a").is_none(), "the server stopped once its work ended").await;
        eventually(|| std::net::TcpStream::connect(("127.0.0.1", port)).is_err(), "its process ended").await;
        adapter.disconnect().await.unwrap();
    }

    /// A thread's server that ends mid-turn, with a permission waiting and a reply streaming, ends that turn as interrupted
    /// with Node's words, withdraws the permission and lets the reply go as soon as its event stream closes, so the
    /// thread is idle and its next server, started for a model change, is retired at once by an update.
    #[tokio::test]
    async fn a_server_lost_mid_turn_ends_its_turn_and_requests() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        let (events, mut received) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();
        adapter.send_message(send("a", "m-1", &fake.folder())).await.unwrap();
        let session = session_of(&adapter, "a");
        eventually(|| adapter.shared.active_turns.lock().unwrap().contains_key("a"), "the turn ran").await;
        fake.drive_taken(&session, json!({ "type": "permission", "text": "Run build?" })).await;
        eventually(|| !adapter.shared.pending_requests.lock().unwrap().is_empty(), "the permission was shown").await;
        let port = port_of(&adapter, "a").unwrap();
        // A reply is still streaming, as one cut off mid-sentence is.
        let half = StreamingReply { sotto_id: "m-a".into(), text: "Half".into(), added: true };
        adapter.shared.streaming_msgs.lock().unwrap().insert(("a".into(), "msg_1".into()), half);

        fake.drive(&session, json!({ "type": "exit" }));
        let (mut cleared, mut interrupted, mut said) = (false, false, None);
        eventually(
            || {
                while let Ok(event) = received.try_recv() {
                    match event {
                        ProviderEvent::RequestCleared { thread_id, .. } => cleared |= thread_id == "a",
                        ProviderEvent::ActivityUpserted { activity, .. } if activity["kind"] == "turn" => said = activity["error"].as_str().map(ToString::to_string),
                        ProviderEvent::TurnCompleted { thread_id, status, .. } => interrupted |= thread_id == "a" && status == "interrupted",
                        _ => {}
                    }
                }
                interrupted
            },
            "the turn ended as interrupted",
        )
        .await;
        assert!(cleared, "its permission was withdrawn");
        assert_eq!(said.as_deref(), Some(SERVER_LOST));
        assert!(adapter.shared.pending_requests.lock().unwrap().is_empty());
        assert!(adapter.shared.streaming_msgs.lock().unwrap().is_empty(), "its reply still streaming was let go");
        assert!(!adapter.shared.busy("a"), "nothing of the lost server holds the thread");
        assert_eq!(port_of(&adapter, "a"), None);

        adapter.configure_thread("a".into(), Some("opencode/text-only".into()), None, None, None).await.unwrap();
        let next = port_of(&adapter, "a").expect("a model change started a fresh server");
        assert_ne!(next, port);
        adapter.client_updated().await.unwrap();
        assert_eq!(port_of(&adapter, "a"), None, "the next server is retired at once by an update");
        adapter.disconnect().await.unwrap();
    }

    /// A thread forgotten while its first server is still starting has that server stopped once the start finishes,
    /// rather than left running for a thread that is gone.
    #[tokio::test]
    async fn a_thread_forgotten_while_its_server_starts_has_it_stopped() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = Arc::new(OpenCodeAdapter::new(fake.config()));
        let (events, _received) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();
        // With no database, the thread's first server takes a while to start.
        fs::remove_file(adapter.config.database()).unwrap();
        fs::write(fake.data.join("script.json"), json!({ "migrationMs": 800 }).to_string()).unwrap();

        let sending = {
            let adapter = Arc::clone(&adapter);
            let folder = fake.folder();
            tokio::spawn(async move { adapter.send_message(send("x", "m-1", &folder)).await })
        };
        let starting = || adapter.shared.starting.lock().unwrap().get("x").is_some_and(|gate| gate.try_lock().is_err());
        eventually(starting, "x's server is starting").await;
        adapter.forget_thread("x");
        let _ = sending.await.unwrap();
        // The start ran to its end: a process other than the connect check's started and opened its event stream.
        let probe = fake.of("server.info").first().expect("the connect check read the client")["process"].as_u64().unwrap();
        let started: Vec<u64> = fake.of("fixture/process").iter().filter_map(|record| record["process"].as_u64()).filter(|pid| *pid != probe).collect();
        assert_eq!(started.len(), 1, "one server was started for x");
        assert!(fake.of("event.subscribe").iter().any(|record| record["process"].as_u64() == Some(started[0])), "its event stream opened");
        eventually(|| port_of(&adapter, "x").is_none(), "the forgotten thread's server was stopped").await;
        adapter.disconnect().await.unwrap();
    }

    /// A thread forgotten where no runtime runs still has its server ended at once.
    #[test]
    fn a_thread_forgotten_outside_a_runtime_has_its_server_ended() {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        let port = runtime.block_on(async {
            let (events, _received) = mpsc::unbounded_channel();
            adapter.connect(events).await.unwrap();
            adapter.send_message(send("x", "m-1", &fake.folder())).await.unwrap();
            port_of(&adapter, "x").unwrap()
        });
        adapter.forget_thread("x");
        assert_eq!(port_of(&adapter, "x"), None);
        runtime.block_on(async {
            eventually(|| std::net::TcpStream::connect(("127.0.0.1", port)).is_err(), "its process ended").await;
            adapter.disconnect().await.unwrap();
        });
    }

    /// A thread whose idle server stopped, and a forgotten one whose prompt's answer was lost, keep no start gate and no
    /// unseen prompt, so neither map grows with every thread that ever ran.
    #[tokio::test]
    async fn a_stopped_threads_start_gate_and_unseen_prompt_are_let_go() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let mut config = fake.config();
        config.session_idle = Duration::from_millis(300);
        config.reaper_sweep = Duration::from_millis(50);
        let adapter = OpenCodeAdapter::new(config);
        let (events, _received) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();
        adapter.send_message(send("idle", "m-1", &fake.folder())).await.unwrap();
        adapter.send_message(send("gone", "m-2", &fake.folder())).await.unwrap();
        eventually(|| adapter.shared.active_turns.lock().unwrap().len() == 2, "both turns ran").await;
        let kept = |thread: &str| {
            adapter.shared.starting.lock().unwrap().contains_key(thread) || adapter.shared.awaiting_turn.lock().unwrap().contains_key(thread)
        };

        fake.drive(&session_of(&adapter, "idle"), json!({ "type": "complete", "text": "Done" }));
        eventually(|| port_of(&adapter, "idle").is_none(), "the idle thread's server stopped").await;
        eventually(|| !kept("idle"), "nothing is kept for the idle thread").await;

        adapter.shared.awaiting_turn.lock().unwrap().insert("gone".into(), Instant::now());
        adapter.forget_thread("gone");
        eventually(|| port_of(&adapter, "gone").is_none(), "the forgotten thread's server stopped").await;
        eventually(|| !kept("gone"), "nothing is kept for the forgotten thread").await;
        adapter.disconnect().await.unwrap();
    }

    /// A thread server on `port` that was given Sotto's watcher tool server for `folder`, with no process of its own.
    fn tooled_server(port: u16, folder: &str) -> Arc<ThreadServer> {
        Arc::new(ThreadServer {
            handle: Arc::new(OpenCodeServerHandle {
                port,
                auth_header: "Basic fixture".into(),
                child: Mutex::new(None),
                sse_task: Mutex::new(None),
                closing: Arc::default(),
                stream_ended: Arc::default(),
            }),
            revision: 0,
            tools: Mutex::new(GivenTools { folder: Some(folder.into()), names: vec!["sotto_watcher".into()], ..GivenTools::default() }),
            session_rules: SessionRules::default(),
            rules_turn: Arc::default(),
        })
    }

    /// While the sweep stops two idle threads' servers, a send for either lands as the first is still taking its tool
    /// servers off: what the send set for the thread's next server, its unseen prompt and its background work, is kept.
    #[tokio::test]
    async fn a_send_landing_while_the_sweep_stops_servers_keeps_what_it_set() {
        let dir = tempfile::tempdir().unwrap();
        let adapter = OpenCodeAdapter::new(OpenCodeAdapterConfig::native(dir.path().to_path_buf()));
        let shared = Arc::clone(&adapter.shared);
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        for id in ["a", "b"] {
            shared.servers.lock().unwrap().insert(id.into(), tooled_server(port, &dir.path().to_string_lossy()));
        }
        let sweeping = tokio::spawn({
            let shared = Arc::clone(&shared);
            async move { shared.sweep().await }
        });

        // The first server's tool server is being taken off; the second's stop has not begun.
        let (first, _) = listener.accept().await.unwrap();
        for id in ["a", "b"] {
            shared.awaiting_turn.lock().unwrap().insert(id.into(), Instant::now());
            shared.background.lock().unwrap().entry(id.into()).or_default().started(Some(&json!({ "status": "running", "shellID": "sh_1" })));
        }
        drop(first);
        tokio::spawn(async move {
            while let Ok((next, _)) = listener.accept().await {
                drop(next);
            }
        });
        sweeping.await.unwrap();

        assert!(shared.servers.lock().unwrap().is_empty(), "both idle servers were stopped");
        for id in ["a", "b"] {
            assert!(shared.awaiting_turn.lock().unwrap().contains_key(id), "{id}'s unseen prompt is kept");
            assert!(shared.background.lock().unwrap().get(id).is_some_and(BackgroundWork::holds), "{id}'s background work is kept");
        }
    }

    /// A thread's server whose event stream goes silent, though its process stays up, is taken as gone once the silence
    /// passes its limit: its turn ends as interrupted with Node's words. Heartbeats alone keep a quiet stream open.
    #[tokio::test]
    async fn a_silent_event_stream_ends_its_servers_turn() {
        let fake = Fake::new(json!({ "migrationMs": 1, "heartbeatMs": 50 }));
        let mut config = fake.config();
        config.stream_silence = Duration::from_millis(300);
        let adapter = OpenCodeAdapter::new(config);
        let (events, mut received) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();
        adapter.send_message(send("a", "m-1", &fake.folder())).await.unwrap();
        let session = session_of(&adapter, "a");
        eventually(|| adapter.shared.active_turns.lock().unwrap().contains_key("a"), "the turn ran").await;
        let port = port_of(&adapter, "a").unwrap();

        tokio::time::sleep(Duration::from_millis(650)).await;
        assert_eq!(port_of(&adapter, "a"), Some(port), "heartbeats keep a stream with nothing else to say open");
        assert!(adapter.shared.active_turns.lock().unwrap().contains_key("a"));

        fake.drive_taken(&session, json!({ "type": "silent" })).await;
        let mut said = None;
        eventually(
            || {
                while let Ok(event) = received.try_recv() {
                    if let ProviderEvent::ActivityUpserted { activity, .. } = event {
                        said = activity["error"].as_str().map(ToString::to_string);
                    }
                }
                said.is_some()
            },
            "the turn ended once the stream fell silent",
        )
        .await;
        assert_eq!(said.as_deref(), Some(SERVER_LOST));
        assert!(!adapter.shared.busy("a"));
        assert_eq!(port_of(&adapter, "a"), None);
        eventually(|| std::net::TcpStream::connect(("127.0.0.1", port)).is_err(), "the silent server was stopped").await;
        adapter.disconnect().await.unwrap();
    }

    /// Three threads' first servers on a data folder with no database start one after another until it exists: OpenCode
    /// fails a migration race, which the fake records as a violation and exits on.
    #[tokio::test]
    async fn the_first_servers_on_a_new_data_folder_start_one_at_a_time() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        let (events, _received) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();
        // The connect check made the database; take it away so the threads' first servers would race to make it again.
        fs::remove_file(adapter.config.database()).unwrap();
        fs::write(fake.data.join("script.json"), json!({ "migrationMs": 600 }).to_string()).unwrap();

        let folder = fake.folder();
        let (one, two, three) = tokio::join!(
            adapter.send_message(send("one", "m-1", &folder)),
            adapter.send_message(send("two", "m-2", &folder)),
            adapter.send_message(send("three", "m-3", &folder)),
        );
        assert!(one.is_ok() && two.is_ok() && three.is_ok(), "{one:?} {two:?} {three:?}");
        assert!(!fake.data.join("violations.jsonl").exists());
        adapter.disconnect().await.unwrap();
    }

    /// `sotto_watcher` as a real loopback tool server, which gives each thread its own token and admits no other, so the
    /// fake connects a server only with the token of the thread it is meant for.
    struct RealTools(crate::thread_tools::ThreadToolServer);

    impl RealTools {
        fn new() -> Arc<Self> {
            use crate::thread_tools::{ThreadToolDefinition, ThreadToolResult, ThreadToolServer, ThreadToolServerIdentity};
            let identity = ThreadToolServerIdentity {
                name: "sotto_watcher".into(),
                server_name: "sotto-watcher".into(),
                instructions: "Test instructions.".into(),
                unavailable: "Unavailable.".into(),
                failed: "Failed.".into(),
                max_request_bytes: None,
            };
            let definitions = ["tell_watcher", "ready_to_merge"]
                .into_iter()
                .map(|name| ThreadToolDefinition {
                    name: name.into(),
                    description: String::new(),
                    input_schema: json!({ "type": "object" }),
                    output_schema: None,
                    annotations: None,
                    meta: None,
                })
                .collect();
            let invoke: crate::thread_tools::ThreadToolInvoke = Arc::new(|_, _, _, _| Box::pin(async { Ok(ThreadToolResult::text("ok")) }));
            Arc::new(Self(ThreadToolServer::new(identity, definitions, invoke, None)))
        }

        async fn token(&self, thread_id: &str) -> String {
            self.0.mcp_server(thread_id).await.unwrap().headers[0].value.clone()
        }
    }

    impl crate::thread_tools::ScopedThreadTools for RealTools {
        fn name(&self) -> &str {
            "sotto_watcher"
        }
        fn definitions(&self) -> Vec<crate::thread_tools::ThreadToolDefinition> {
            self.0.definitions().to_vec()
        }
        fn mcp_server<'a>(&'a self, thread_id: &'a str) -> BoxFuture<'a, Result<Option<crate::thread_tools::ThreadMcpServer>, String>> {
            Box::pin(async move { self.0.mcp_server(thread_id).await.map(Some) })
        }
    }

    fn with_tools(adapter: &OpenCodeAdapter, tools: &Arc<RealTools>) -> ThreadTools {
        let list = ThreadTools::new(vec![Arc::clone(tools) as Arc<dyn crate::thread_tools::ScopedThreadTools>]);
        adapter.use_thread_tools(list.clone());
        list
    }

    const WATCHER_ALLOWS: [&str; 2] = ["sotto_watcher_tell_watcher", "sotto_watcher_ready_to_merge"];

    /// Ask for approval's rules, then Sotto's tool allows.
    fn ask_and_allows() -> Value {
        let allow = |action: &&str| json!({ "action": action, "resource": "*", "effect": "allow" });
        rules_of("approval-required").into_iter().chain(WATCHER_ALLOWS.iter().map(allow)).collect()
    }

    /// The rule set OpenCode was last given by a process, at a session's creation or by a change since.
    fn rules_sent(fake: &Fake, process: u64) -> Option<Value> {
        fake.requests()
            .into_iter()
            .filter(|record| matches!(record["method"].as_str(), Some("session.create" | "session.update")))
            .rfind(|record| record["process"].as_u64() == Some(process) && record["params"].get("permissions").is_some())
            .map(|record| record["params"]["permissions"].clone())
    }

    /// Two threads in one folder each have Sotto's tool server added to their own server only, with their own token, for
    /// the folder their provider session works in; OpenCode connects each with that token, and each session's rules
    /// are its mode's, then an allow for exactly that server's tools by the names OpenCode gives them.
    #[tokio::test]
    async fn each_threads_server_is_given_its_own_tool_servers_with_its_own_token() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        let tools = RealTools::new();
        with_tools(&adapter, &tools);
        let (events, _received) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();

        adapter.send_message(send("a", "m-1", &fake.folder())).await.unwrap();
        adapter.send_message(send("b", "m-2", &fake.folder())).await.unwrap();
        eventually(|| fake.of("fixture/mcp-connected").len() == 2, "both tool servers connected").await;
        let made = created_on(&fake);
        let (server_a, server_b) = (made[0], made[1]);
        for record in fake.of("fixture/mcp-connected") {
            assert_eq!(record["params"], json!({ "server": "sotto_watcher", "status": "connected" }));
        }
        let url = tools.0.mcp_server("a").await.unwrap().url;
        let added = fake.of("experimental.mcp.add");
        assert_eq!(added.len(), 2, "one add on each thread's server");
        for (thread, process) in [("a", server_a), ("b", server_b)] {
            let own: Vec<&Value> = added.iter().filter(|record| record["process"].as_u64() == Some(process)).collect();
            assert_eq!(own.len(), 1, "{thread}'s server was given its servers once");
            assert_eq!(own[0]["params"]["server"], "sotto_watcher");
            assert_eq!(own[0]["params"]["query"], json!({ "location[directory]": fake.folder() }));
            assert_eq!(
                own[0]["params"]["config"],
                json!({ "type": "remote", "url": url, "headers": { "Authorization": tools.token(thread).await }, "oauth": false, "codemode": false }),
                "{thread}'s server carries only {thread}'s token"
            );
            assert_eq!(rules_sent(&fake, process), Some(ask_and_allows()));
        }
        assert_ne!(tools.token("a").await, tools.token("b").await);
        assert!(!fake.of("mcp.list").is_empty(), "OpenCode was asked whether they connected");
        assert!(!fake.data.join("violations.jsonl").exists());
        adapter.disconnect().await.unwrap();
    }

    /// As a thread's idle session ends, its tool servers are taken off its server for their folder before the server
    /// stops, as Node's `stopSession` does.
    #[tokio::test]
    async fn a_threads_tool_servers_come_off_its_server_as_its_session_ends() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let mut config = fake.config();
        config.session_idle = Duration::from_millis(400);
        config.reaper_sweep = Duration::from_millis(50);
        let adapter = OpenCodeAdapter::new(config);
        let tools = RealTools::new();
        with_tools(&adapter, &tools);
        let (events, _received) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();

        adapter.send_message(send("a", "m-1", &fake.folder())).await.unwrap();
        eventually(|| fake.of("fixture/mcp-connected").len() == 1, "the tool server connected").await;
        let server_a = created_on(&fake)[0];
        eventually(|| adapter.shared.active_turns.lock().unwrap().contains_key("a"), "the turn ran").await;
        fake.drive(&session_of(&adapter, "a"), json!({ "type": "complete", "text": "Done" }));

        eventually(|| !fake.of("experimental.mcp.remove").is_empty(), "the tool server was taken off").await;
        eventually(|| port_of(&adapter, "a").is_none(), "the server was stopped").await;
        let removed = fake.of("experimental.mcp.remove");
        assert_eq!(removed.len(), 1);
        assert_eq!(removed[0]["process"].as_u64(), Some(server_a));
        assert_eq!(removed[0]["params"]["server"], "sotto_watcher");
        assert_eq!(removed[0]["params"]["query"], json!({ "location[directory]": fake.folder() }));
        adapter.disconnect().await.unwrap();
    }

    /// A Climb judge's server is given none of Sotto's tool servers, and nor is a server started for a side call, while
    /// a worker thread beside them is given its own.
    #[tokio::test]
    async fn a_council_judge_and_a_side_call_get_no_tool_servers() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        let list = ThreadTools::default();
        adapter.use_thread_tools(list.clone());
        let (events, _received) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();
        adapter.send_message(send("judge", "m-1", &fake.folder())).await.unwrap();
        adapter.send_message(send("writer", "m-2", &fake.folder())).await.unwrap();
        adapter.shared.records.lock().unwrap().get_mut("judge").unwrap().extra.insert("councilJudge".into(), Value::Bool(true));
        list.set(vec![RealTools::new() as Arc<dyn crate::thread_tools::ScopedThreadTools>]);
        // Every server goes, so each thread's next action starts a fresh one with the tools on the list.
        adapter.disconnect().await.unwrap();
        let (events, _received) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();

        adapter.send_message(send("judge", "m-3", &fake.folder())).await.unwrap();
        let prompt = crate::side_writing::ShortTextPrompt {
            instruction: "Name this.".into(),
            material: "Material.".into(),
            purpose: crate::side_writing::ShortTextPurpose::ThreadTitle,
        };
        assert_eq!(adapter.write_short_text("writer".into(), prompt).await, Ok(Some("Fixture side text".into())));
        adapter.send_message(send("worker", "m-4", &fake.folder())).await.unwrap();
        eventually(|| fake.of("fixture/mcp-connected").len() == 1, "the worker's tool server connected").await;

        let judge = *process_for(&fake, "session.prompt", &session_of(&adapter, "judge")).last().unwrap();
        let side: Vec<u64> = fs::read_to_string(fake.data.join("side-calls.jsonl"))
            .unwrap()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok()?["process"].as_u64())
            .collect();
        let worker = *created_on(&fake).last().unwrap();
        let added: Vec<u64> = fake.of("experimental.mcp.add").iter().filter_map(|record| record["process"].as_u64()).collect();
        assert_eq!(added, [worker], "only the worker's server was given tool servers (judge {judge}, side call {side:?})");
        adapter.disconnect().await.unwrap();
    }

    /// A provider session made before its thread had Sotto's tools gets their allows after its mode's rules before its next
    /// prompt. OpenCode refusing only those holds no prompt back, since the session is in its mode either way.
    #[tokio::test]
    async fn a_session_made_before_its_thread_had_tools_allows_them_at_its_next_prompt() {
        let fake = Fake::new(json!({ "migrationMs": 1 }));
        let adapter = OpenCodeAdapter::new(fake.config());
        let list = ThreadTools::default();
        adapter.use_thread_tools(list.clone());
        adapter.connect(mpsc::unbounded_channel().0).await.unwrap();
        adapter.send_message(send("a", "m-1", &fake.folder())).await.unwrap();
        list.set(vec![RealTools::new() as Arc<dyn crate::thread_tools::ScopedThreadTools>]);
        reconnect(&adapter).await;

        fs::write(fake.data.join("script.json"), json!({ "refuse": { "session.update": [400, 2] } }).to_string()).unwrap();
        adapter.send_message(send("a", "m-2", &fake.folder())).await.unwrap();
        assert_eq!(rules_held(&fake, &adapter), json!(rules_of("approval-required")));
        fs::write(fake.data.join("script.json"), "{}").unwrap();
        adapter.send_message(send("a", "m-3", &fake.folder())).await.unwrap();
        assert_eq!(rules_held(&fake, &adapter), ask_and_allows());
        adapter.disconnect().await.unwrap();
    }
}
