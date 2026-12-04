use std::collections::HashMap;
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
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
use crate::thread_tools::{ScopedServer, ThreadTools};
use crate::workspace::{
    now_iso, parse_public_provider_entity_id, public_provider_entity_id,
    AgentCapabilities, AgentModel, AgentProviderStatus,
};

pub const CLAUDE_THREADS_FILE: &str = "claude-threads.json";

#[derive(Debug, Clone)]
pub struct ClaudeAdapterConfig {
    pub data_directory: PathBuf,
    pub executable: String,
    pub prefix_args: Vec<String>,
    pub claude_home: Option<PathBuf>,
    pub request_timeout_ms: u64,
    pub use_cli_lookup: bool,
    /// How long a side call has to answer (ADR-0026): Node's 90 seconds, or a test's shorter one.
    pub side_writing_deadline: Duration,
}

/// Where Claude Code keeps its transcripts when Sotto names no other folder: `~/.claude` under the home folder Node's
/// `os.homedir()` names, `USERPROFILE` first on Windows and `HOME` first elsewhere.
fn default_claude_home() -> PathBuf {
    let order: [&str; 2] = if cfg!(windows) { ["USERPROFILE", "HOME"] } else { ["HOME", "USERPROFILE"] };
    order
        .iter()
        .find_map(|name| std::env::var_os(name).filter(|home| !home.is_empty()))
        .map(PathBuf::from)
        .unwrap_or_default()
        .join(".claude")
}

impl ClaudeAdapterConfig {
    pub fn native(data_directory: PathBuf) -> Self {
        Self {
            data_directory,
            executable: "claude".into(),
            prefix_args: Vec::new(),
            claude_home: None,
            request_timeout_ms: 30_000,
            use_cli_lookup: true,
            side_writing_deadline: crate::side_writing::SIDE_WRITING_DEADLINE,
        }
    }

    pub fn fake(data_directory: PathBuf, fake_script: PathBuf) -> Self {
        let claude_home = data_directory.join("home");
        Self {
            data_directory: data_directory.clone(),
            executable: std::env::var("SOTTO_NODE_BIN").unwrap_or_else(|_| "node".into()),
            prefix_args: vec![
                fake_script.to_string_lossy().into_owned(),
                data_directory.to_string_lossy().into_owned(),
            ],
            claude_home: Some(claude_home),
            request_timeout_ms: 2_000,
            use_cli_lookup: false,
            side_writing_deadline: crate::side_writing::SIDE_WRITING_DEADLINE,
        }
    }

    /// The user's Claude Code as the CLI lookup finds it, or the configured client when no lookup is made; `None` when
    /// the lookup finds none. The configured leading arguments are the caller's to add.
    fn launch(&self) -> Option<ClaudeLaunch> {
        if !self.use_cli_lookup {
            return Some(ClaudeLaunch { executable: PathBuf::from(&self.executable), prefix_args: Vec::new(), path: None });
        }
        let options = crate::cli_lookup::CliLookupOptions::from_process_env();
        crate::cli_lookup::resolve_provider_cli("claude", &self.data_directory, &options).map(ClaudeLaunch::from)
    }
}

impl From<crate::cli_lookup::ResolvedCli> for ClaudeLaunch {
    fn from(resolved: crate::cli_lookup::ResolvedCli) -> Self {
        let path = (!resolved.augmented_path.is_empty()).then_some(resolved.augmented_path);
        Self { executable: resolved.executable, prefix_args: resolved.prefix_args, path }
    }
}

/// How the user's Claude Code starts: the program, its own leading arguments, and the PATH it was found on, as Node's
/// `withCliPath` adds it.
pub(crate) struct ClaudeLaunch {
    pub(crate) executable: PathBuf,
    pub(crate) prefix_args: Vec<String>,
    pub(crate) path: Option<String>,
}

/// Node's `ENVIRONMENT_KEYS` (`src/main/agents/subscriptionClaude.ts`), lowercase: the native OS identity and networking
/// a Claude Code process keeps, not provider keys, other account folders, Node injection flags or cloud-provider routing.
pub(crate) const ENVIRONMENT_KEYS: &[&str] = &[
    "path", "pathext", "systemroot", "windir", "temp", "tmp", "user", "logname", "username", "userprofile", "homedrive", "homepath", "home",
    "appdata", "localappdata", "programdata", "allusersprofile", "xdg_config_home", "xdg_cache_home", "xdg_data_home",
    "lang", "lc_all", "lc_ctype", "tz", "https_proxy", "http_proxy", "no_proxy",
    "ssl_cert_file", "ssl_cert_dir", "node_extra_ca_certs",
    "disable_auto_compact", "disable_compact", "claude_autocompact_pct_override", "claude_code_auto_compact_window",
];

impl ClaudeLaunch {
    /// The user's Claude Code with its own leading arguments, on the environment Node's `claudeEnvironment` gives every
    /// Claude Code process Sotto starts, a thread's session and its side call alike: the allow-list above, the PATH the
    /// lookup found the client on (Node's `withCliPath`) and `NO_COLOR`.
    pub(crate) fn command(&self) -> Command {
        let mut command = Command::new(&self.executable);
        command.args(&self.prefix_args);
        super::side_process::keep_only_environment(&mut command, ENVIRONMENT_KEYS);
        if let Some(path) = &self.path {
            command.env("PATH", path);
        }
        command.env("NO_COLOR", "1");
        command
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClaudeThreadRecord {
    session_id: String,
    #[serde(default)]
    cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    runtime_mode: Option<String>,
    #[serde(default)]
    started: bool,
    /// Every field Node's record has that this one does not model (`projectId`, `title`, `createdAt`, `lineage`,
    /// `origins` and the rest), kept as they were so a rollback to Node finds its record whole (ADR-0214).
    #[serde(default, flatten)]
    extra: Map<String, Value>,
}

impl ClaudeThreadRecord {
    /// Whether this thread's next start resumes its session rather than making it: when Claude Code has the session's
    /// transcript, as Node decides, or when this host started it. `fallback_cwd` stands in for a record with no folder.
    fn resumes(&self, claude_home: &Path, fallback_cwd: &str) -> bool {
        let cwd = if self.cwd.is_empty() { fallback_cwd } else { self.cwd.as_str() };
        self.started || crate::providers::claude_history::claude_session_exists(claude_home, cwd, &self.session_id)
    }
}

#[derive(Debug, Clone)]
struct InboundClaudeRequest {
    request_id: String,
    sotto_thread_id: String,
    process_id: u64,
    subtype: String,
    tool_name: String,
    native_input: Value,
    stdin_tx: mpsc::UnboundedSender<String>,
}

type PendingControlMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>;
type PendingEchoMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<(), String>>>>>;

static NEXT_CLAUDE_PROCESS_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

struct ClaudeChildState {
    child: Option<Child>,
    initial_pid: Option<u32>,
    confirmed_gone: bool,
}

struct ClaudeSessionProcess {
    process_id: u64,
    session_id: String,
    model_id: String,
    reasoning_effort: Option<String>,
    runtime_mode: Option<String>,
    owlet_instructions: Option<String>,
    alive: Arc<std::sync::atomic::AtomicBool>,
    stop_error: Arc<Mutex<Option<String>>>,
    stop_settled: tokio::sync::watch::Receiver<bool>,
    client_revision: std::sync::atomic::AtomicU64,
    stdin_tx: mpsc::UnboundedSender<String>,
    pending_control: PendingControlMap,
    pending_echo: PendingEchoMap,
    child: Arc<tokio::sync::Mutex<ClaudeChildState>>,
}

impl ClaudeSessionProcess {
    fn is_alive(&self) -> bool {
        self.alive.load(std::sync::atomic::Ordering::SeqCst)
    }

    async fn stop_error(&self) -> Option<String> {
        if !self.is_alive() {
            let mut rx = self.stop_settled.clone();
            let _ = tokio::time::timeout(
                CLAUDE_HALT_TIMEOUT + Duration::from_secs(2),
                rx.wait_for(|done| *done),
            )
            .await;
        }
        self.stop_error.lock().unwrap().clone()
    }

    fn matches_settings(
        &self,
        model_id: &str,
        reasoning_effort: Option<&str>,
        runtime_mode: Option<&str>,
        owlet_instructions: Option<&str>,
    ) -> bool {
        self.model_id == model_id
            && self.reasoning_effort.as_deref() == reasoning_effort
            && map_claude_permission_mode(self.runtime_mode.as_deref())
                == map_claude_permission_mode(runtime_mode)
            && self.owlet_instructions.as_deref() == owlet_instructions
    }
    #[allow(clippy::too_many_arguments)]
    fn spawn(
        config: &ClaudeAdapterConfig,
        shared: Arc<ClaudeSharedState>,
        sotto_thread_id: Option<String>,
        session_id: String,
        cwd: &str,
        model: &str,
        effort: Option<&str>,
        runtime_mode: Option<&str>,
        resume: bool,
        metadata_only: bool,
        council_judge: bool,
        owlet_instructions: Option<&str>,
        mcp: Option<ClaudeMcpConfig>,
    ) -> Result<Arc<Self>, String> {
        let (args, disable_auto_memory) = build_claude_session_args(
            config,
            &session_id,
            cwd,
            model,
            effort,
            runtime_mode,
            resume,
            metadata_only,
            council_judge,
            owlet_instructions,
            mcp.as_ref(),
        );

        let launch = config.launch().ok_or_else(|| {
            "Install Claude Code and sign in before connecting this provider.".to_string()
        })?;
        let mut cmd = launch.command();
        cmd.args(&args)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if disable_auto_memory {
            cmd.env("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1");
        }
        // The longest wait any offered server needs, as Node sets it.
        if let Some(timeout_ms) = mcp.as_ref().and_then(|mcp| mcp.timeout_ms) {
            cmd.env("MCP_TOOL_TIMEOUT", timeout_ms.to_string());
        }
        if let Some(ref home) = config.claude_home {
            let _ = fs::create_dir_all(home);
            cmd.env("SOTTO_FAKE_CLAUDE_HOME", home);
        }
        #[cfg(unix)]
        {
            cmd.process_group(0);
        }
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|_| {
            "Could not start Claude Code. Check its installation and try again.".to_string()
        })?;
        let initial_pid = child.id();
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Claude Code stdin unavailable.".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Claude Code stdout unavailable.".to_string())?;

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

        let process_id = NEXT_CLAUDE_PROCESS_ID.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if let Some(ref tid) = sotto_thread_id {
            shared.active_process.lock().unwrap().insert(tid.clone(), process_id);
        }
        let pending_control: PendingControlMap = Arc::new(Mutex::new(HashMap::new()));
        let pending_echo: PendingEchoMap = Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let stop_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let (stop_settled_tx, stop_settled) = tokio::sync::watch::channel(false);
        let child = Arc::new(tokio::sync::Mutex::new(ClaudeChildState {
            child: Some(child),
            initial_pid,
            confirmed_gone: false,
        }));

        let reader_control = Arc::clone(&pending_control);
        let reader_alive = Arc::clone(&alive);
        let reader_stop_error = Arc::clone(&stop_error);
        let reader_child = Arc::clone(&child);
        let reader_echo = Arc::clone(&pending_echo);
        let reader_stdin = stdin_tx.clone();
        let reader_shared = Arc::clone(&shared);
        let reader_thread = sotto_thread_id;
        let reader_runtime_mode = runtime_mode.map(ToString::to_string);

        tokio::spawn(async move {
            // The launch's tool config goes once its process has ended.
            let _mcp = mcp;
            let mut stricter_noted = false;
            let mut init_checked = false;
            let mut deferred_echoes: Vec<String> = Vec::new();
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(frame) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                let ftype = frame.get("type").and_then(Value::as_str).unwrap_or("");
                match ftype {
                    "control_response" => {
                        if let Some(resp) = frame.get("response") {
                            let req_id = resp
                                .get("request_id")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            if let Some(tx) = reader_control.lock().unwrap().remove(req_id) {
                                let subtype = resp.get("subtype").and_then(Value::as_str).unwrap_or("");
                                if subtype == "success" {
                                    let body = resp.get("response").cloned().unwrap_or(Value::Null);
                                    let _ = tx.send(Ok(body));
                                } else {
                                    let err = resp
                                        .get("error")
                                        .and_then(Value::as_str)
                                        .unwrap_or("Claude Code refused the control request.")
                                        .to_string();
                                    let _ = tx.send(Err(err));
                                }
                            }
                        }
                    }
                    "control_request" => {
                        if let Some(ref tid) = reader_thread {
                            if council_judge
                                && frame
                                    .get("request")
                                    .and_then(|r| r.get("subtype"))
                                    .and_then(Value::as_str)
                                    == Some("can_use_tool")
                            {
                                // Match Node `claude.ts:2004` (ADR-0177): a Climb judge never opens an
                                // approvable tool card; deny every `can_use_tool` request immediately.
                                if let Some(req_id) = frame.get("request_id").and_then(Value::as_str) {
                                    let reply = json!({
                                        "type": "control_response",
                                        "response": {
                                            "subtype": "success",
                                            "request_id": req_id,
                                            "response": {
                                                "behavior": "deny",
                                                "message": "A Climb judge cannot use tools."
                                            }
                                        }
                                    });
                                    if let Ok(line) = serde_json::to_string(&reply) {
                                        let _ = reader_stdin.send(line);
                                    }
                                }
                            } else {
                                reader_shared.handle_control_request(tid, process_id, &frame, reader_stdin.clone());
                            }
                        }
                    }
                    "user" => {
                        if let Some(uuid) = frame.get("uuid").and_then(Value::as_str) {
                            if reader_thread.is_some() && !init_checked {
                                deferred_echoes.push(uuid.to_string());
                            } else if let Some(tx) = reader_echo.lock().unwrap().remove(uuid) {
                                let _ = tx.send(Ok(()));
                            }
                        }
                    }
                    "command_lifecycle" => {
                        if let Some(cmd_uuid) = frame.get("command_uuid").and_then(Value::as_str) {
                            let state = frame.get("state").and_then(Value::as_str).unwrap_or("");
                            if state == "started" || state == "queued" {
                                if reader_thread.is_some() && !init_checked {
                                    deferred_echoes.push(cmd_uuid.to_string());
                                } else if let Some(tx) = reader_echo.lock().unwrap().remove(cmd_uuid) {
                                    let _ = tx.send(Ok(()));
                                }
                            }
                        }
                    }
                    "stream_event" | "assistant" | "result" | "system" => {
                        if let Some(ref tid) = reader_thread {
                            if ftype == "system"
                                && frame.get("subtype").and_then(Value::as_str) == Some("init")
                            {
                                if council_judge {
                                    // Match Node `claude.ts:1986`: a Climb judge must start with an empty tool list.
                                    let empty_tools = frame
                                        .get("tools")
                                        .and_then(Value::as_array)
                                        .is_some_and(Vec::is_empty);
                                    if !empty_tools {
                                        reader_alive.store(false, std::sync::atomic::Ordering::SeqCst);
                                        let outcome = halt_claude_child(&reader_child).await;
                                        let message = if outcome.tree_confirmed {
                                            "Claude Code started a Climb judge with tools enabled, so Sotto stopped it.".to_string()
                                        } else {
                                            "Claude Code started a Climb judge with tools enabled. Sotto tried to stop it, but could not confirm it closed.".to_string()
                                        };
                                        finish_reader_stop(
                                            tid,
                                            process_id,
                                            message,
                                            &reader_stop_error,
                                            &stop_settled_tx,
                                            &reader_echo,
                                            &reader_shared,
                                        );
                                        break;
                                    }
                                } else {
                                    let reported = frame.get("permissionMode").and_then(Value::as_str);
                                    match permission_mode_drift(reader_runtime_mode.as_deref(), reported) {
                                        Some(PermissionModeDrift::Stricter) => {
                                            if !stricter_noted {
                                                stricter_noted = true;
                                                reader_shared.note_stricter_permission_mode(
                                                    tid,
                                                    reader_runtime_mode.as_deref(),
                                                    reported.unwrap_or_default(),
                                                );
                                            }
                                        }
                                        Some(PermissionModeDrift::Looser) => {
                                            let reported = reported.unwrap_or_default();
                                            reader_alive.store(false, std::sync::atomic::Ordering::SeqCst);
                                            // Only acknowledge the echo of a prompt turn already running on this
                                            // process (Node `claude.ts:2803-2807`); `/compact` or an early init
                                            // frame with no active turn must fail with the stop error instead.
                                            let active_turn_id = reader_shared.active_turn_for(tid, process_id);
                                            if let Some(ref turn_id) = active_turn_id {
                                                if let Some(tx) = reader_echo.lock().unwrap().remove(turn_id) {
                                                    let _ = tx.send(Ok(()));
                                                }
                                            }
                                            let outcome = halt_claude_child(&reader_child).await;
                                            let message = looser_mode_stopped(
                                                reader_runtime_mode.as_deref(),
                                                reported,
                                                outcome.tree_confirmed,
                                            );
                                            finish_reader_stop(
                                                tid,
                                                process_id,
                                                message,
                                                &reader_stop_error,
                                                &stop_settled_tx,
                                                &reader_echo,
                                                &reader_shared,
                                            );
                                            break;
                                        }
                                        None => {}
                                    }
                                }
                                init_checked = true;
                                for uuid in deferred_echoes.drain(..) {
                                    if let Some(tx) = reader_echo.lock().unwrap().remove(&uuid) {
                                        let _ = tx.send(Ok(()));
                                    }
                                }
                            } else if council_judge && !init_checked && ftype != "system" {
                                // ADR-0177: a Climb judge must confirm an empty tool list in `system/init`
                                // before any assistant/result frame can be accepted.
                                reader_alive.store(false, std::sync::atomic::Ordering::SeqCst);
                                let outcome = halt_claude_child(&reader_child).await;
                                let message = if outcome.tree_confirmed {
                                    "Claude Code started a Climb judge without confirming its tool list, so Sotto stopped it.".to_string()
                                } else {
                                    "Claude Code started a Climb judge without confirming its tool list. Sotto tried to stop it, but could not confirm it closed.".to_string()
                                };
                                finish_reader_stop(
                                    tid,
                                    process_id,
                                    message,
                                    &reader_stop_error,
                                    &stop_settled_tx,
                                    &reader_echo,
                                    &reader_shared,
                                );
                                break;
                            }
                            reader_shared.handle_stream_frame(tid, ftype, &frame);
                        }
                    }
                    _ => {}
                }
            }

            reader_alive.store(false, std::sync::atomic::Ordering::SeqCst);
            let _ = stop_settled_tx.send(true);
            let stop_reason = reader_stop_error.lock().unwrap().clone();
            let drained: Vec<_> = reader_control.lock().unwrap().drain().collect();
            for (_, tx) in drained {
                let _ = tx.send(Err(stop_reason
                    .clone()
                    .unwrap_or_else(|| "Claude Code exited before answering.".into())));
            }
            let echoes: Vec<_> = reader_echo.lock().unwrap().drain().collect();
            for (_, tx) in echoes {
                let _ = tx.send(Err(stop_reason
                    .clone()
                    .unwrap_or_else(|| "Claude Code exited before acknowledging prompt.".into())));
            }
            if let Some(ref tid) = reader_thread {
                reader_shared.handle_thread_process_exit(tid, process_id);
            }
        });

        Ok(Arc::new(Self {
            process_id,
            session_id,
            model_id: model.to_string(),
            reasoning_effort: effort.map(ToString::to_string),
            runtime_mode: runtime_mode.map(ToString::to_string),
            owlet_instructions: owlet_instructions.map(ToString::to_string),
            alive,
            stop_error,
            stop_settled,
            client_revision: std::sync::atomic::AtomicU64::new(0),
            stdin_tx,
            pending_control,
            pending_echo,
            child,
        }))
    }

    async fn control_request(&self, request: Value, timeout_ms: u64) -> Result<Value, String> {
        if !self.is_alive() {
            return Err(self
                .stop_error()
                .await
                .unwrap_or_else(|| "Claude Code process is not running.".into()));
        }
        let req_id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending_control
            .lock()
            .unwrap()
            .insert(req_id.clone(), tx);

        let frame = json!({
            "type": "control_request",
            "request_id": req_id,
            "request": request,
        });
        let encoded = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
        if self.stdin_tx.send(encoded).is_err() {
            self.pending_control.lock().unwrap().remove(&req_id);
            return Err(self
                .stop_error()
                .await
                .unwrap_or_else(|| "Claude Code process is not running.".into()));
        }

        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(self
                .stop_error()
                .await
                .unwrap_or_else(|| "Claude Code closed before answering.".into())),
            Err(_) => {
                self.pending_control.lock().unwrap().remove(&req_id);
                Err("timeout:control_request".into())
            }
        }
    }

    async fn initialize(&self, timeout_ms: u64) -> Result<Value, String> {
        self.control_request(
            json!({
                "subtype": "initialize",
                "hooks": {},
                "sdkMcpServers": [],
                "promptSuggestions": false,
            }),
            timeout_ms,
        )
        .await
    }

    async fn send_user_frame(
        &self,
        uuid: &str,
        content: Value,
        timeout_ms: u64,
    ) -> Result<bool, String> {
        if !self.is_alive() {
            return Err(self
                .stop_error()
                .await
                .unwrap_or_else(|| "Claude Code process is not running.".into()));
        }
        let (tx, rx) = oneshot::channel();
        self.pending_echo
            .lock()
            .unwrap()
            .insert(uuid.to_string(), tx);

        let frame = json!({
            "type": "user",
            "uuid": uuid,
            "session_id": self.session_id,
            "parent_tool_use_id": Value::Null,
            "message": {
                "role": "user",
                "content": content,
            }
        });
        let encoded = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
        if self.stdin_tx.send(encoded).is_err() {
            self.pending_echo.lock().unwrap().remove(uuid);
            return Err(self
                .stop_error()
                .await
                .unwrap_or_else(|| "Claude Code process is not running.".into()));
        }

        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(Ok(()))) => Ok(true),
            Ok(Ok(Err(err))) => Err(err),
            Ok(Err(_)) => Err(self
                .stop_error()
                .await
                .unwrap_or_else(|| "Claude Code exited before acknowledging prompt.".into())),
            Err(_) => {
                self.pending_echo.lock().unwrap().remove(uuid);
                Ok(false)
            }
        }
    }

    async fn shutdown(&self) -> bool {
        self.alive.store(false, std::sync::atomic::Ordering::SeqCst);
        halt_claude_child(&self.child).await.process_gone
    }
}

const CLAUDE_HALT_TIMEOUT: Duration = Duration::from_secs(3);

struct HaltOutcome {
    /// True only when the launcher was still alive, the process tree was signaled, and exit was confirmed.
    tree_confirmed: bool,
    /// True when the child and its process tree are confirmed gone so a retry may launch cleanly.
    process_gone: bool,
}

fn finish_reader_stop(
    tid: &str,
    process_id: u64,
    message: String,
    stop_error: &Arc<Mutex<Option<String>>>,
    stop_settled_tx: &tokio::sync::watch::Sender<bool>,
    pending_echo: &PendingEchoMap,
    shared: &Arc<ClaudeSharedState>,
) {
    *stop_error.lock().unwrap() = Some(message.clone());
    let _ = stop_settled_tx.send(true);
    let remaining: Vec<_> = pending_echo.lock().unwrap().drain().collect();
    for (_, tx) in remaining {
        let _ = tx.send(Err(message.clone()));
    }
    shared.settle_permission_mode_stop(tid, process_id, message);
}

/// Kills a Claude Code child and its process tree (so a wrapper script that does not `exec` Claude
/// stops with its child), holding the child lock across one bounded deadline so a retry's `shutdown`
/// waits for actual closure before starting a replacement CLI (ADR-0043). Once confirmed gone, later
/// calls return `process_gone: true` immediately without signaling a potentially reused PID.
async fn halt_claude_child(child: &Arc<tokio::sync::Mutex<ClaudeChildState>>) -> HaltOutcome {
    let deadline = Instant::now() + CLAUDE_HALT_TIMEOUT;
    let mut state = child.lock().await;
    if state.confirmed_gone {
        return HaltOutcome { tree_confirmed: false, process_gone: true };
    }
    let initial_pid = state.initial_pid;
    let Some(c) = state.child.as_mut() else {
        // Reaching here means `confirmed_gone` is still false while the launcher handle was
        // already taken. On Unix, probe `kill(-pid, 0)` before signaling so an already-gone group
        // confirms without sending SIGKILL; on Windows, do not signal a dead/reused PID and do not
        // falsely claim closure after an earlier failed `taskkill`.
        #[cfg(unix)]
        let process_gone = match initial_pid {
            Some(pid) => confirm_unix_process_group_gone(pid, deadline).await,
            None => false,
        };
        #[cfg(not(unix))]
        let process_gone = {
            let _ = (initial_pid, deadline);
            false
        };
        if process_gone {
            state.confirmed_gone = true;
        }
        return HaltOutcome { tree_confirmed: false, process_gone };
    };
    let pid = c.id().or(initial_pid);
    if matches!(c.try_wait(), Ok(Some(_))) {
        state.child.take();
        // On Unix, even if a wrapper launcher exited on its own, its process group (`-pid`) may
        // still hold a running Claude child; signal and confirm closure before letting a retry launch.
        // On Windows, once the launcher is already reaped, do not run `taskkill` on its dead PID
        // (which fails with exit 128 or can kill an unrelated reused PID; SBB-2986-L3).
        #[cfg(unix)]
        let process_gone = match pid {
            Some(pid) => confirm_tree_gone_after_launcher_exit(pid, deadline).await,
            None => false,
        };
        #[cfg(not(unix))]
        let process_gone = {
            let _ = pid;
            true
        };
        if process_gone {
            state.confirmed_gone = true;
        }
        return HaltOutcome { tree_confirmed: false, process_gone };
    }
    let Some(pid) = pid else {
        let _ = c.start_kill();
        let remaining = deadline.saturating_duration_since(Instant::now());
        let waited = matches!(tokio::time::timeout(remaining, c.wait()).await, Ok(Ok(_)));
        if waited {
            state.child.take();
            state.confirmed_gone = true;
        }
        return HaltOutcome { tree_confirmed: false, process_gone: waited };
    };
    #[cfg(unix)]
    let tree_killed = kill_claude_process_tree(pid);
    #[cfg(not(unix))]
    let tree_kill_status = kill_claude_process_tree(pid, deadline).await;
    let _ = c.start_kill();
    let remaining = deadline.saturating_duration_since(Instant::now());
    let waited = matches!(tokio::time::timeout(remaining, c.wait()).await, Ok(Ok(_)));
    if waited {
        state.child.take();
    }
    if !waited {
        return HaltOutcome { tree_confirmed: false, process_gone: false };
    }
    #[cfg(unix)]
    {
        let group_gone = confirm_unix_process_group_gone(pid, deadline).await;
        if group_gone {
            state.confirmed_gone = true;
        }
        HaltOutcome { tree_confirmed: tree_killed && group_gone, process_gone: group_gone }
    }
    #[cfg(not(unix))]
    {
        // Launcher is now reaped. Treat both `Killed` (0) and `NotFound` (128, exited just as
        // `taskkill` ran) as gone without ever re-signaling a dead/reused PID (SBB-2986-L3).
        let tree_confirmed = matches!(tree_kill_status, WindowsTreeKill::Killed);
        let process_gone = matches!(tree_kill_status, WindowsTreeKill::Killed | WindowsTreeKill::NotFound);
        if process_gone {
            state.confirmed_gone = true;
        }
        HaltOutcome { tree_confirmed, process_gone }
    }
}

#[cfg(unix)]
async fn confirm_tree_gone_after_launcher_exit(pid: u32, deadline: Instant) -> bool {
    let _ = kill_claude_process_tree(pid);
    confirm_unix_process_group_gone(pid, deadline).await
}

#[cfg(unix)]
fn kill_unix_process_group(pid: u32, sig: i32) -> Result<(), Option<i32>> {
    if pid == 0 || pid > i32::MAX as u32 {
        return Err(None);
    }
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    // SAFETY: `kill` takes two integers and touches no memory of ours. The child was spawned
    // with `process_group(0)`, so `-(pid as i32)` targets only that child's process group.
    let rc = unsafe { kill(-(pid as i32), sig) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error().raw_os_error())
    }
}

#[cfg(unix)]
fn kill_claude_process_tree(pid: u32) -> bool {
    const SIGKILL: i32 = 9;
    kill_unix_process_group(pid, SIGKILL).is_ok()
}

#[cfg(unix)]
async fn confirm_unix_process_group_gone(pid: u32, deadline: Instant) -> bool {
    const EPERM: i32 = 1;
    const ESRCH: i32 = 3;
    const SIGKILL: i32 = 9;
    loop {
        match kill_unix_process_group(pid, 0) {
            // `kill(-pid, 0)` returned ESRCH: the process group is confirmed gone (SBB-2986-B1).
            Err(Some(ESRCH)) => return true,
            // Group still alive: re-signal and poll until deadline.
            Ok(()) | Err(Some(EPERM)) => {}
            // Any other unexpected error: cannot confirm the group is gone.
            Err(_) => return false,
        }
        if Instant::now() >= deadline {
            return false;
        }
        let _ = kill_unix_process_group(pid, SIGKILL);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[cfg(windows)]
enum WindowsTreeKill {
    Killed,
    NotFound,
    Failed,
}

#[cfg(windows)]
async fn kill_claude_process_tree(pid: u32, deadline: Instant) -> WindowsTreeKill {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const TASKKILL_NOT_FOUND: i32 = 128;
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return WindowsTreeKill::Failed;
    }
    let mut cmd = tokio::process::Command::new("taskkill");
    cmd.args(["/T", "/F", "/PID", &pid.to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let Ok(mut child) = cmd.spawn() else {
        return WindowsTreeKill::Failed;
    };
    match tokio::time::timeout(remaining, child.wait()).await {
        Ok(Ok(status)) if status.success() => WindowsTreeKill::Killed,
        Ok(Ok(status)) if status.code() == Some(TASKKILL_NOT_FOUND) => WindowsTreeKill::NotFound,
        Ok(Ok(_)) => WindowsTreeKill::Failed,
        _ => {
            let _ = child.start_kill();
            WindowsTreeKill::Failed
        }
    }
}

struct ActiveAssistantStream {
    api_id: String,
    sotto_msg_id: String,
    text: String,
    added: bool,
}

struct ClaudeSharedState {
    data_directory: PathBuf,
    events_tx: Mutex<Option<mpsc::UnboundedSender<ProviderEvent>>>,
    status: Mutex<AgentProviderStatus>,
    models: Mutex<Vec<AgentModel>>,
    records: Mutex<HashMap<String, ClaudeThreadRecord>>,
    /// Sotto thread ID -> newest spawned `ClaudeSessionProcess::process_id` so an older process
    /// finishing shutdown never clears a retry's newer turn or requests.
    active_process: Mutex<HashMap<String, u64>>,
    /// Sotto thread ID -> (process_id, active turn prompt message ID).
    active_turns: Mutex<HashMap<String, (u64, String)>>,
    /// Sotto thread ID -> (process_id, active turn activity JSON).
    turn_activities: Mutex<HashMap<String, (u64, Value)>>,
    /// Sotto thread ID -> currently streaming assistant message state.
    streaming_assistant: Mutex<HashMap<String, ActiveAssistantStream>>,
    /// Request ID -> pending inbound `can_use_tool` / dialog request.
    pending_requests: Mutex<HashMap<String, InboundClaudeRequest>>,
}

impl ClaudeSharedState {
    fn new(data_directory: PathBuf) -> Self {
        let records = load_claude_records(&data_directory);
        Self {
            data_directory,
            events_tx: Mutex::new(None),
            status: Mutex::new(AgentProviderStatus {
                id: "claude".into(),
                name: "Claude Code".into(),
                connection: "disconnected".into(),
                version: String::new(),
                capabilities: claude_capabilities(),
                error: None,
            }),
            models: Mutex::new(Vec::new()),
            records: Mutex::new(records),
            active_process: Mutex::new(HashMap::new()),
            active_turns: Mutex::new(HashMap::new()),
            turn_activities: Mutex::new(HashMap::new()),
            streaming_assistant: Mutex::new(HashMap::new()),
            pending_requests: Mutex::new(HashMap::new()),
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
        let path = self.data_directory.join(CLAUDE_THREADS_FILE);
        crate::providers::save_thread_records(&path, &*snapshot, crate::providers::parse_serde_record::<ClaudeThreadRecord>, crate::providers::encode_serde_record);
    }

    fn handle_control_request(
        &self,
        sotto_tid: &str,
        process_id: u64,
        frame: &Value,
        stdin_tx: mpsc::UnboundedSender<String>,
    ) {
        let req_id = frame
            .get("request_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let Some(request) = frame.get("request") else {
            return;
        };
        let subtype = request
            .get("subtype")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        if subtype == "hook_callback" {
            // Answer hook callbacks cleanly with an empty success object.
            let resp = json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": req_id,
                    "response": {}
                }
            });
            if let Ok(encoded) = serde_json::to_string(&resp) {
                let _ = stdin_tx.send(encoded);
            }
            return;
        }

        if subtype != "can_use_tool" && subtype != "request_user_dialog" {
            return;
        }

        let tool_name = request
            .get("tool_name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let native_input = request.get("input").cloned().unwrap_or_else(|| json!({}));

        let card = build_claude_request_card(&req_id, &subtype, request);
        self.pending_requests.lock().unwrap().insert(
            req_id,
            InboundClaudeRequest {
                request_id: card["id"].as_str().unwrap_or("").to_string(),
                sotto_thread_id: sotto_tid.to_string(),
                process_id,
                subtype,
                tool_name,
                native_input,
                stdin_tx,
            },
        );
        self.emit(ProviderEvent::RequestOpened {
            thread_id: sotto_tid.to_string(),
            request: card,
        });
    }

    fn handle_stream_frame(&self, sotto_tid: &str, ftype: &str, frame: &Value) {
        let turn_msg_id = self
            .active_turns
            .lock()
            .unwrap()
            .get(sotto_tid)
            .map(|(_, id)| id.clone());

        match ftype {
            "stream_event" => {
                let Some(event) = frame.get("event") else {
                    return;
                };
                let etype = event.get("type").and_then(Value::as_str).unwrap_or("");
                match etype {
                    "message_start" => {
                        let api_id = event
                            .get("message")
                            .and_then(|m| m.get("id"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                            .unwrap_or_else(|| Uuid::new_v4().to_string());
                        // Use Claude's API `message.id` as the message ID (matching `claude.ts:1089-1091`)
                        // so "Fork from here" matches `.jsonl` transcript frames.
                        self.streaming_assistant.lock().unwrap().insert(
                            sotto_tid.to_string(),
                            ActiveAssistantStream {
                                api_id: api_id.clone(),
                                sotto_msg_id: api_id,
                                text: String::new(),
                                added: false,
                            },
                        );
                    }
                    "content_block_delta" => {
                        let Some(delta) = event.get("delta") else {
                            return;
                        };
                        let dtype = delta.get("type").and_then(Value::as_str).unwrap_or("");
                        if dtype == "text_delta" {
                            let text_piece = delta.get("text").and_then(Value::as_str).unwrap_or("");
                            if text_piece.is_empty() {
                                return;
                            }
                            let mut map = self.streaming_assistant.lock().unwrap();
                            let stream = map.entry(sotto_tid.to_string()).or_insert_with(|| {
                                let fallback_id = Uuid::new_v4().to_string();
                                ActiveAssistantStream {
                                    api_id: fallback_id.clone(),
                                    sotto_msg_id: fallback_id,
                                    text: String::new(),
                                    added: false,
                                }
                            });
                            stream.text.push_str(text_piece);
                            let msg_id = stream.sotto_msg_id.clone();
                            if !stream.added {
                                stream.added = true;
                                let full = stream.text.clone();
                                drop(map);
                                self.emit(ProviderEvent::MessageAdded {
                                    thread_id: sotto_tid.to_string(),
                                    message: StoredMessage {
                                        id: msg_id,
                                        role: "assistant".into(),
                                        text: full,
                                        created_at: now_iso(),
                                        command_id: None,
                                        turn_message_id: turn_msg_id,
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
                                    thread_id: sotto_tid.to_string(),
                                    message_id: msg_id,
                                    append_text: text_piece.to_string(),
                                });
                            }
                        }
                    }
                    _ => {}
                }
            }
            "assistant" => {
                let Some(message) = frame.get("message") else {
                    return;
                };
                let api_id = message
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let mut text_parts = Vec::new();
                if let Some(arr) = message.get("content").and_then(Value::as_array) {
                    for block in arr {
                        if block.get("type").and_then(Value::as_str) == Some("text") {
                            if let Some(t) = block.get("text").and_then(Value::as_str) {
                                text_parts.push(t);
                            }
                        }
                    }
                }
                if text_parts.is_empty() {
                    return;
                }
                let final_text = text_parts.join("");
                let created_at = frame
                    .get("timestamp")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .unwrap_or_else(now_iso);

                let existing = {
                    let mut map = self.streaming_assistant.lock().unwrap();
                    if map
                        .get(sotto_tid)
                        .is_some_and(|s| api_id.is_empty() || s.api_id == api_id)
                    {
                        map.remove(sotto_tid)
                    } else {
                        None
                    }
                };
                let (msg_id, was_added) = match existing {
                    Some(s) => (s.sotto_msg_id, s.added),
                    None => {
                        let id = if !api_id.is_empty() {
                            api_id
                        } else if let Some(uuid) = frame.get("uuid").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            uuid.to_string()
                        } else {
                            Uuid::new_v4().to_string()
                        };
                        (id, false)
                    }
                };
                let msg = StoredMessage {
                    id: msg_id,
                    role: "assistant".into(),
                    text: final_text,
                    created_at,
                    command_id: None,
                    turn_message_id: turn_msg_id,
                    attachments: None,
                    watcher_own_change: None,
                    watcher_observed_changes: None,
                    provider_error: None,
                    handover: None,
                };
                if was_added {
                    self.emit(ProviderEvent::MessageReplaced {
                        thread_id: sotto_tid.to_string(),
                        message: msg,
                    });
                } else {
                    self.emit(ProviderEvent::MessageAdded {
                        thread_id: sotto_tid.to_string(),
                        message: msg,
                    });
                }
            }
            "result" => {
                let is_error = frame.get("is_error").and_then(Value::as_bool) == Some(true);
                let terminal = frame
                    .get("terminal_reason")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let status = if terminal.starts_with("aborted")
                    || frame.get("result").and_then(Value::as_str) == Some("")
                        && self.streaming_assistant.lock().unwrap().contains_key(sotto_tid)
                {
                    "interrupted"
                } else if is_error {
                    "failed"
                } else {
                    "completed"
                };
                let title = match status {
                    "interrupted" => "Turn interrupted",
                    "failed" => "Turn failed",
                    _ => "Turn completed",
                };
                self.streaming_assistant.lock().unwrap().remove(sotto_tid);
                let turn_id = self
                    .active_turns
                    .lock()
                    .unwrap()
                    .remove(sotto_tid)
                    .map(|(_, id)| id)
                    .unwrap_or_default();
                if let Some((_, mut act)) = self.turn_activities.lock().unwrap().remove(sotto_tid) {
                    if let Some(obj) = act.as_object_mut() {
                        obj.insert("status".into(), Value::String(status.into()));
                        obj.insert("title".into(), Value::String(title.into()));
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
                    status: status.into(),
                });
            }
            "system" => {
                let subtype = frame.get("subtype").and_then(Value::as_str).unwrap_or("");
                if subtype == "task_started" {
                    let task_id = frame.get("task_id").and_then(Value::as_str).unwrap_or("");
                    let desc = frame
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("Subagent");
                    if !task_id.is_empty() {
                        let act = json!({
                            "id": claude_activity_id(sotto_tid, task_id),
                            "kind": "subagent",
                            "title": desc,
                            "status": "running",
                            "startedAt": now_iso(),
                        });
                        self.emit(ProviderEvent::ActivityUpserted {
                            thread_id: sotto_tid.to_string(),
                            activity: act,
                        });
                    }
                }
            }
            _ => {}
        }
    }

    fn active_turn_for(&self, sotto_tid: &str, process_id: u64) -> Option<String> {
        self.active_turns
            .lock()
            .unwrap()
            .get(sotto_tid)
            .filter(|(pid, _)| *pid == process_id)
            .map(|(_, id)| id.clone())
    }

    fn clear_pending_requests(&self, sotto_tid: &str, process_id: u64) {
        let cleared_ids: Vec<String> = {
            let mut map = self.pending_requests.lock().unwrap();
            let ids: Vec<String> = map
                .iter()
                .filter(|(_, r)| r.sotto_thread_id == sotto_tid && r.process_id == process_id)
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
    }

    fn take_active_turn_for(&self, sotto_tid: &str, process_id: u64) -> Option<(String, Option<Value>)> {
        let mut turns = self.active_turns.lock().unwrap();
        if !turns.get(sotto_tid).is_some_and(|(pid, _)| *pid == process_id) {
            return None;
        }
        let (_, turn_id) = turns.remove(sotto_tid)?;
        drop(turns);
        let mut activities = self.turn_activities.lock().unwrap();
        let activity = if activities.get(sotto_tid).is_some_and(|(pid, _)| *pid == process_id) {
            activities.remove(sotto_tid).map(|(_, act)| act)
        } else {
            None
        };
        Some((turn_id, activity))
    }

    fn fail_active_turn(
        &self,
        sotto_tid: &str,
        process_id: u64,
        title: &str,
        error: Option<String>,
        create_if_missing: bool,
    ) -> bool {
        let Some((turn_id, existing_activity)) = self.take_active_turn_for(sotto_tid, process_id) else {
            return false;
        };
        let activity = existing_activity.or_else(|| {
            create_if_missing.then(|| {
                json!({
                    "id": claude_activity_id(sotto_tid, &turn_id),
                    "kind": "turn",
                    "sequence": 0,
                    "startedAt": now_iso(),
                    "turnId": turn_id,
                    "afterMessageId": turn_id,
                })
            })
        });
        if let Some(mut act) = activity {
            if let Some(obj) = act.as_object_mut() {
                obj.insert("status".into(), Value::String("failed".into()));
                obj.insert("title".into(), Value::String(title.into()));
                if let Some(err) = error {
                    obj.insert("error".into(), Value::String(err));
                }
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
        true
    }

    fn note_stricter_permission_mode(&self, sotto_tid: &str, shown: Option<&str>, reported: &str) {
        let active_turn = self
            .active_turns
            .lock()
            .unwrap()
            .get(sotto_tid)
            .map(|(_, id)| id.clone());
        let turn_id = active_turn
            .clone()
            .unwrap_or_else(|| "native-history".into());
        let mut act = json!({
            "id": format!("claude-mode-{}", Uuid::new_v4()),
            "turnId": turn_id,
            "kind": "status",
            "status": "completed",
            "title": "Stricter permission mode",
            "text": stricter_mode_note(shown, reported),
            "startedAt": now_iso(),
            "sequence": 0,
        });
        if let Some(after_id) = active_turn {
            if let Some(obj) = act.as_object_mut() {
                obj.insert("afterMessageId".into(), Value::String(after_id));
            }
        }
        self.emit(ProviderEvent::ActivityUpserted {
            thread_id: sotto_tid.to_string(),
            activity: act,
        });
    }

    fn settle_permission_mode_stop(&self, sotto_tid: &str, process_id: u64, message: String) {
        self.clear_pending_requests(sotto_tid, process_id);
        if self.active_process.lock().unwrap().get(sotto_tid).copied() == Some(process_id) {
            self.streaming_assistant.lock().unwrap().remove(sotto_tid);
        }
        if !self.fail_active_turn(sotto_tid, process_id, "Turn failed", Some(message.clone()), true) {
            let act = json!({
                "id": format!("claude-mode-{}", Uuid::new_v4()),
                "turnId": "native-history",
                "kind": "status",
                "status": "failed",
                "title": "Claude Code stopped",
                "error": message,
                "startedAt": now_iso(),
                "sequence": 0,
            });
            self.emit(ProviderEvent::ActivityUpserted {
                thread_id: sotto_tid.to_string(),
                activity: act,
            });
        }
    }

    fn handle_thread_process_exit(&self, sotto_tid: &str, process_id: u64) {
        self.clear_pending_requests(sotto_tid, process_id);
        if self.active_process.lock().unwrap().get(sotto_tid).copied() == Some(process_id) {
            self.streaming_assistant.lock().unwrap().remove(sotto_tid);
        }
        self.fail_active_turn(sotto_tid, process_id, "Claude Code exited unexpectedly", None, false);
    }
}

pub struct ClaudeAdapter {
    config: ClaudeAdapterConfig,
    shared: Arc<ClaudeSharedState>,
    sessions: tokio::sync::Mutex<HashMap<String, Arc<ClaudeSessionProcess>>>,
    client_revision: std::sync::atomic::AtomicU64,
    /// The host's scoped tool servers, handed over once before any thread starts.
    thread_tools: Mutex<ThreadTools>,
}

impl ClaudeAdapter {
    pub fn new(config: ClaudeAdapterConfig) -> Self {
        let shared = Arc::new(ClaudeSharedState::new(config.data_directory.clone()));
        Self {
            config,
            shared,
            sessions: tokio::sync::Mutex::new(HashMap::new()),
            client_revision: std::sync::atomic::AtomicU64::new(0),
            thread_tools: Mutex::new(ThreadTools::default()),
        }
    }

    fn thread_is_busy(&self, thread_id: &str) -> bool {
        self.shared.active_turns.lock().unwrap().contains_key(thread_id)
            || self
                .shared
                .pending_requests
                .lock()
                .unwrap()
                .values()
                .any(|r| r.sotto_thread_id == thread_id)
    }

    /// Stops every idle Claude session started before the current `client_revision`
    /// (`stopOutdated`, `claude.ts:823-836`). Busy sessions finish on the old client and retire on next send.
    async fn stop_outdated_sessions(&self) {
        let current = self.client_revision.load(std::sync::atomic::Ordering::SeqCst);
        let mut to_stop = Vec::new();
        {
            let mut map = self.sessions.lock().await;
            let outdated_ids: Vec<String> = map
                .iter()
                .filter(|(tid, proc)| {
                    proc.client_revision.load(std::sync::atomic::Ordering::SeqCst) < current
                        && !self.thread_is_busy(tid)
                })
                .map(|(tid, _)| tid.clone())
                .collect();
            for tid in outdated_ids {
                if let Some(proc) = map.remove(&tid) {
                    to_stop.push(proc);
                }
            }
        }
        for proc in to_stop {
            proc.shutdown().await;
        }
    }

    /// Each of Sotto's scoped servers that answers for this thread, written for this launch alone, as Node's
    /// `scopedThreadServers` gives them, and none for a Climb judge (`extra` is its record's); one that cannot answer
    /// fails the launch.
    async fn launch_servers(&self, thread_id: &str, extra: &Map<String, Value>) -> Result<Vec<ScopedServer>, String> {
        let tools = self.thread_tools.lock().unwrap().clone();
        crate::providers::launch_servers(&tools, thread_id, Some(extra)).await
    }

    async fn ensure_thread_session(
        &self,
        req: &SendMessageRequest,
    ) -> Result<(Arc<ClaudeSessionProcess>, String), String> {
        let current_rev = self.client_revision.load(std::sync::atomic::Ordering::SeqCst);
        let raw_model = req
            .model_id
            .as_deref()
            .map(raw_claude_model)
            .or_else(|| {
                self.shared
                    .models
                    .lock()
                    .unwrap()
                    .first()
                    .map(|m| raw_claude_model(&m.id))
            })
            .unwrap_or_else(|| "default".to_string());
        let mut map = self.sessions.lock().await;
        if let Some(existing) = map.get(&req.thread_id) {
            let outdated = existing.client_revision.load(std::sync::atomic::Ordering::SeqCst) < current_rev;
            if existing.is_alive()
                && (!outdated || self.thread_is_busy(&req.thread_id))
                && existing.matches_settings(
                    &raw_model,
                    req.reasoning_effort.as_deref(),
                    req.runtime_mode.as_deref(),
                    req.owlet_instructions.as_deref(),
                )
            {
                return Ok((Arc::clone(existing), existing.session_id.clone()));
            }
            let old = Arc::clone(existing);
            if !old.shutdown().await {
                return Err(old
                    .stop_error()
                    .await
                    .unwrap_or_else(|| "Claude Code has not finished stopping yet. Wait for it to close before sending again.".into()));
            }
            map.remove(&req.thread_id);
        }

        let existing_record = self
            .shared
            .records
            .lock()
            .unwrap()
            .get(&req.thread_id)
            .cloned();
        // A session resumes when Claude Code has its transcript, as Node decides; a record Node wrote has no `started`,
        // and reading its absence as a fresh session lost every Node thread's history (ADR-0214).
        let claude_home = self.config.claude_home.clone().unwrap_or_else(default_claude_home);
        let (session_id, resume, extra) = match existing_record {
            Some(rec) => {
                let resume = rec.resumes(&claude_home, &req.cwd);
                (rec.session_id, resume, rec.extra)
            }
            // A new record carries what Node's schema requires, so Node reads it after a rollback.
            None => (
                Uuid::new_v4().to_string(),
                false,
                crate::providers::node_record_fields(
                    &self.shared.data_directory.join(CLAUDE_THREADS_FILE),
                    &req.thread_id,
                    &req.record_seed,
                    &[],
                ),
            ),
        };

        let council_judge = extra.get("councilJudge").and_then(Value::as_bool) == Some(true);
        let scoped = self.launch_servers(&req.thread_id, &extra).await?;
        let mcp = ClaudeMcpConfig::write(&self.config.data_directory, &scoped)?;
        let proc = ClaudeSessionProcess::spawn(
            &self.config,
            Arc::clone(&self.shared),
            Some(req.thread_id.clone()),
            session_id.clone(),
            &req.cwd,
            &raw_model,
            req.reasoning_effort.as_deref(),
            req.runtime_mode.as_deref(),
            resume,
            false,
            council_judge,
            req.owlet_instructions.as_deref(),
            mcp,
        )?;
        proc.client_revision
            .store(current_rev, std::sync::atomic::Ordering::SeqCst);
        // Halt the newly spawned CLI if initialize fails/times out or an early `system/init`
        // stopped the process; the reader task retains `Arc<Mutex<ClaudeChildState>>` and
        // `stdin_tx`, so dropping `proc` alone would leak it and let a retry run two CLIs on one
        // session (SBB-2986-L1).
        let startup_err = match proc.initialize(self.config.request_timeout_ms).await {
            Err(err) => {
                let stop_err = if !proc.is_alive() { proc.stop_error().await } else { None };
                Some(stop_err.unwrap_or(err))
            }
            Ok(_) if !proc.is_alive() => Some(
                proc.stop_error()
                    .await
                    .unwrap_or_else(|| "Claude Code stopped before starting this thread.".into()),
            ),
            Ok(_) => None,
        };
        if let Some(err) = startup_err {
            if !proc.shutdown().await {
                map.insert(req.thread_id.clone(), Arc::clone(&proc));
            }
            return Err(err);
        }

        let record = crate::providers::with_node_fields(
            ClaudeThreadRecord {
                session_id: session_id.clone(),
                cwd: req.cwd.clone(),
                model_id: Some(raw_model),
                reasoning_effort: req.reasoning_effort.clone(),
                runtime_mode: req.runtime_mode.clone(),
                started: true,
                extra: Map::new(),
            },
            extra,
        );
        self.shared.records.lock().unwrap().insert(req.thread_id.clone(), record);
        self.shared.save_records();

        map.insert(req.thread_id.clone(), Arc::clone(&proc));
        Ok((proc, session_id))
    }
}

impl ProviderAdapter for ClaudeAdapter {
    fn use_thread_tools(&self, tools: ThreadTools) {
        *self.thread_tools.lock().unwrap() = tools;
    }

    fn thread_instructions_changed(&self, thread_id: String) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            let old = self.sessions.lock().await.remove(&thread_id);
            if let Some(proc) = old {
                proc.shutdown().await;
            }
        })
    }

    /// Lets go of a deleted thread's alias record (ADR-0140 decision 4), as Node's adapter `forgetThread` removes it:
    /// its entry in this provider's `*-threads.json` goes, under the records lock so no save from an earlier copy
    /// writes it back, and so does the adapter's own map to it.
    fn forget_thread(&self, thread_id: &str) {
        let mut records = self.shared.records.lock().unwrap();
        records.remove(thread_id);
        crate::providers::forget_thread_record(&self.shared.data_directory.join(CLAUDE_THREADS_FILE), thread_id);
        drop(records);
    }

    fn id(&self) -> &str {
        "claude"
    }

    fn name(&self) -> &str {
        "Claude Code"
    }

    fn status(&self) -> AgentProviderStatus {
        self.shared.status.lock().unwrap().clone()
    }

    fn models(&self) -> Vec<AgentModel> {
        self.shared.models.lock().unwrap().clone()
    }

    fn connect(&self, events: mpsc::UnboundedSender<ProviderEvent>) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            *self.shared.events_tx.lock().unwrap() = Some(events);
            // A tool config a stopped host left behind goes, as Node clears them on connect; only while no session runs
            // here, since Node's connect stops every session first and this one keeps them.
            {
                let sessions = self.sessions.lock().await;
                if sessions.is_empty() {
                    remove_leftover_mcp_configs(&self.config.data_directory);
                }
            }
            let cwd = self.config.data_directory.to_string_lossy().into_owned();
            let probe = match ClaudeSessionProcess::spawn(
                &self.config,
                Arc::clone(&self.shared),
                None,
                "metadata".into(),
                &cwd,
                "",
                None,
                None,
                false,
                true,
                false,
                None,
                None,
            ) {
                Ok(p) => p,
                Err(err) => {
                    let status = AgentProviderStatus {
                        id: "claude".into(),
                        name: "Claude Code".into(),
                        connection: "error".into(),
                        version: String::new(),
                        capabilities: claude_capabilities(),
                        error: Some(err.clone()),
                    };
                    *self.shared.status.lock().unwrap() = status.clone();
                    let models = self.shared.models.lock().unwrap().clone();
                    self.shared.emit(ProviderEvent::StatusChanged {
                        provider_id: "claude".into(),
                        status,
                        models,
                        client_update: None,
                    });
                    return Err(err);
                }
            };
            let init = probe.initialize(self.config.request_timeout_ms).await;
            probe.shutdown().await;
            let init = match init {
                Ok(v) => v,
                Err(err) => {
                    let status = AgentProviderStatus {
                        id: "claude".into(),
                        name: "Claude Code".into(),
                        connection: "error".into(),
                        version: String::new(),
                        capabilities: claude_capabilities(),
                        error: Some(err.clone()),
                    };
                    *self.shared.status.lock().unwrap() = status.clone();
                    let models = self.shared.models.lock().unwrap().clone();
                    self.shared.emit(ProviderEvent::StatusChanged {
                        provider_id: "claude".into(),
                        status,
                        models,
                        client_update: None,
                    });
                    return Err(err);
                }
            };

            let version = init
                .get("claude_code_version")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();

            let mut models = Vec::new();
            if let Some(arr) = init.get("models").and_then(Value::as_array) {
                for entry in arr {
                    let raw_id = entry
                        .get("value")
                        .and_then(Value::as_str)
                        .unwrap_or("fixture-model");
                    let display = entry
                        .get("displayName")
                        .and_then(Value::as_str)
                        .unwrap_or(raw_id);
                    let efforts: Vec<String> = entry
                        .get("supportedEffortLevels")
                        .and_then(Value::as_array)
                        .map(|list| {
                            list.iter()
                                .filter_map(|v| v.as_str().map(ToString::to_string))
                                .collect()
                        })
                        .unwrap_or_default();
                    let default_effort = efforts.first().cloned();
                    models.push(AgentModel {
                        id: public_provider_entity_id("claude", "model", raw_id),
                        name: display.to_string(),
                        provider: "Claude Code".into(),
                        provider_id: "claude".into(),
                        ready: true,
                        default_reasoning_effort: default_effort,
                        reasoning_efforts: (!efforts.is_empty()).then_some(efforts),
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

            let status = AgentProviderStatus {
                id: "claude".into(),
                name: "Claude Code".into(),
                connection: "connected".into(),
                version,
                capabilities: claude_capabilities(),
                error: None,
            };
            *self.shared.status.lock().unwrap() = status.clone();
            *self.shared.models.lock().unwrap() = models.clone();

            self.shared.emit(ProviderEvent::StatusChanged {
                provider_id: "claude".into(),
                status,
                models,
                client_update: None,
            });
            Ok(())
        })
    }

    fn client_updated(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            if self.shared.status.lock().unwrap().connection != "connected" {
                return Ok(());
            }
            let cwd = self.config.data_directory.to_string_lossy().into_owned();
            let probe = ClaudeSessionProcess::spawn(
                &self.config,
                Arc::clone(&self.shared),
                None,
                "metadata".into(),
                &cwd,
                "",
                None,
                None,
                false,
                true,
                false,
                None,
                None,
            )
            .map_err(|_| {
                "Claude Code was updated, but Sotto cannot find it now. Threads that are working carry on and nothing was lost. Check the Claude Code install, then connect Claude Code again.".to_string()
            })?;
            let init = probe.initialize(self.config.request_timeout_ms).await;
            probe.shutdown().await;
            let init = init.map_err(|_| {
                "Claude Code was updated, but the new version did not answer. Threads that are working carry on and nothing was lost. Connect Claude Code again to try the new version.".to_string()
            })?;
            let version = init
                .get("claude_code_version")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if version.is_empty() {
                return Err(
                    "Claude Code was updated, but the new version did not answer. Threads that are working carry on and nothing was lost. Connect Claude Code again to try the new version.".into(),
                );
            }
            let mut models = Vec::new();
            if let Some(arr) = init.get("models").and_then(Value::as_array) {
                for entry in arr {
                    let raw_id = entry
                        .get("value")
                        .and_then(Value::as_str)
                        .unwrap_or("fixture-model");
                    let display = entry
                        .get("displayName")
                        .and_then(Value::as_str)
                        .unwrap_or(raw_id);
                    let efforts: Vec<String> = entry
                        .get("supportedEffortLevels")
                        .and_then(Value::as_array)
                        .map(|list| {
                            list.iter()
                                .filter_map(|v| v.as_str().map(ToString::to_string))
                                .collect()
                        })
                        .unwrap_or_default();
                    let default_effort = efforts.first().cloned();
                    models.push(AgentModel {
                        id: public_provider_entity_id("claude", "model", raw_id),
                        name: display.to_string(),
                        provider: "Claude Code".into(),
                        provider_id: "claude".into(),
                        ready: true,
                        default_reasoning_effort: default_effort,
                        reasoning_efforts: (!efforts.is_empty()).then_some(efforts),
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
            let status = {
                let mut status_guard = self.shared.status.lock().unwrap();
                if status_guard.connection != "connected" {
                    return Ok(());
                }
                status_guard.version = version;
                status_guard.clone()
            };
            let models = if !models.is_empty() {
                *self.shared.models.lock().unwrap() = models.clone();
                models
            } else {
                self.shared.models.lock().unwrap().clone()
            };
            self.client_revision
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.stop_outdated_sessions().await;
            self.shared.emit(ProviderEvent::StatusChanged {
                provider_id: "claude".into(),
                status,
                models,
                client_update: None,
            });
            Ok(())
        })
    }

    fn disconnect(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let procs: Vec<_> = self.sessions.lock().await.drain().collect();
            for (_, proc) in procs {
                proc.shutdown().await;
            }
            let mut status = self.shared.status.lock().unwrap().clone();
            status.connection = "disconnected".into();
            *self.shared.status.lock().unwrap() = status.clone();
            let models = self.shared.models.lock().unwrap().clone();
            self.shared.emit(ProviderEvent::StatusChanged {
                provider_id: "claude".into(),
                status,
                models,
                client_update: None,
            });
            Ok(())
        })
    }

    /// Its process is started again in the chosen mode (`ensure_thread_session`), or the send fails.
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
            let (proc, _session_id) = self.ensure_thread_session(&req).await?;
            if !proc.is_alive() {
                let err = proc
                    .stop_error()
                    .await
                    .unwrap_or_else(|| "Claude Code process is not running.".into());
                if proc.shutdown().await {
                    self.sessions.lock().await.remove(&req.thread_id);
                }
                return Err(err);
            }
            let message_id = req.message_id.clone();

            self.shared
                .active_turns
                .lock()
                .unwrap()
                .insert(req.thread_id.clone(), (proc.process_id, message_id.clone()));

            let act = json!({
                "id": claude_activity_id(&req.thread_id, &message_id),
                "kind": "turn",
                "sequence": 0,
                "startedAt": now_iso(),
                "status": "running",
                "timingSource": "provider",
                "title": "Working",
                "turnId": message_id,
                "afterMessageId": message_id,
            });
            self.shared
                .turn_activities
                .lock()
                .unwrap()
                .insert(req.thread_id.clone(), (proc.process_id, act.clone()));
            self.shared.emit(ProviderEvent::TurnStarted {
                thread_id: req.thread_id.clone(),
                turn_id: message_id.clone(),
                after_message_id: Some(message_id.clone()),
                activity: act,
            });

            let content = build_claude_user_content(&req);
            let echoed = match proc
                .send_user_frame(&message_id, content, self.config.request_timeout_ms)
                .await
            {
                Ok(echoed) => echoed,
                Err(err) => {
                    self.shared.fail_active_turn(
                        &req.thread_id,
                        proc.process_id,
                        "Turn failed",
                        Some(err.clone()),
                        false,
                    );
                    return Err(err);
                }
            };
            let latency = started.elapsed().as_millis() as u64;

            Ok(SendMessageAck {
                message_id: message_id.clone(),
                turn_id: message_id,
                status: if echoed { "accepted".into() } else { "uncertain".into() },
                provider_latency_ms: latency,
            })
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
                .ok_or_else(|| "No pending Claude Code request matches that ID.".to_string())?;

            let response_body = build_claude_control_response(&pending, &req);
            let frame = json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": pending.request_id,
                    "response": response_body,
                }
            });
            let encoded = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
            pending
                .stdin_tx
                .send(encoded)
                .map_err(|_| "Claude Code process closed before receiving the answer.".to_string())?;

            self.shared.emit(ProviderEvent::RequestCleared {
                thread_id: pending.sotto_thread_id,
                request_id: req.request_id,
            });
            Ok(())
        })
    }

    fn interrupt(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let proc = {
                let sessions = self.sessions.lock().await;
                sessions.get(&thread_id).cloned()
            }
            .ok_or_else(|| "Claude Code session is not running.".to_string())?;

            proc.control_request(
                json!({ "subtype": "interrupt" }),
                self.config.request_timeout_ms,
            )
            .await?;

            // Ensure turn completes as interrupted even if result had empty text.
            if let Some((turn_id, activity)) = self.shared.take_active_turn_for(&thread_id, proc.process_id) {
                if let Some(mut act) = activity {
                    if let Some(obj) = act.as_object_mut() {
                        obj.insert("status".into(), Value::String("interrupted".into()));
                        obj.insert("title".into(), Value::String("Turn interrupted".into()));
                        obj.insert("completedAt".into(), Value::String(now_iso()));
                    }
                    self.shared.emit(ProviderEvent::ActivityUpserted {
                        thread_id: thread_id.clone(),
                        activity: act,
                    });
                }
                self.shared.emit(ProviderEvent::TurnCompleted {
                    thread_id,
                    turn_id,
                    status: "interrupted".into(),
                });
            }
            Ok(())
        })
    }

    /// Node's `writeShortText`: a side call on this thread's model, at its least effort, in its folder, as a separate
    /// print run with no session, so the thread's own Claude Code is neither started nor resumed for it. Nothing is
    /// written while Claude Code is not connected, for a thread it has no record of, or when the client is not found.
    fn write_short_text(&self, thread_id: String, prompt: crate::side_writing::ShortTextPrompt) -> BoxFuture<'_, Result<Option<String>, String>> {
        Box::pin(async move {
            if self.shared.status.lock().unwrap().connection != "connected" {
                return Ok(None);
            }
            let Some(record) = self.shared.records.lock().unwrap().get(&thread_id).cloned() else {
                return Ok(None);
            };
            // A personal thread is the user's own Claude Code session, and Node writes nothing for it.
            if record.extra.get("kind").and_then(Value::as_str) == Some("personal") {
                return Ok(None);
            }
            // Node's record always names its model; one that does not has nothing to write on.
            let Some(model) = record.model_id else {
                return Ok(None);
            };
            let Some(launch) = self.config.launch() else {
                return Ok(None);
            };
            let effort = crate::side_writing::side_writing_effort(&self.models(), &public_provider_entity_id("claude", "model", &model));
            let cwd = crate::worktree_reclaim::existing_folder(&record.cwd)?;
            let run = super::claude_side::SideRun { prompt: &prompt, model: &model, effort: effort.as_deref(), cwd: Path::new(&cwd), deadline: self.config.side_writing_deadline };
            super::claude_side::write(&launch, &self.config.prefix_args, run).await.map(Some)
        })
    }

    fn compact(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let proc = {
                let sessions = self.sessions.lock().await;
                sessions.get(&thread_id).cloned()
            }
            .ok_or_else(|| "Claude Code session is not running.".to_string())?;
            if !proc.is_alive() {
                return Err(proc
                    .stop_error()
                    .await
                    .unwrap_or_else(|| "Claude Code session is not running.".into()));
            }
            let uuid = Uuid::new_v4().to_string();
            let acked = proc
                .send_user_frame(&uuid, Value::String("/compact".into()), self.config.request_timeout_ms)
                .await?;
            if !proc.is_alive() {
                return Err(proc
                    .stop_error()
                    .await
                    .unwrap_or_else(|| "Claude Code stopped before starting compaction.".into()));
            }
            if !acked {
                return Err("Claude Code did not acknowledge compaction in time.".into());
            }
            Ok(())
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
            let raw_model = model_id.as_deref().map(raw_claude_model);
            let mut map = self.sessions.lock().await;
            if let Some(existing) = map.get(&thread_id) {
                let effective_model = raw_model
                    .as_deref()
                    .unwrap_or(&existing.model_id);
                let effective_effort = reasoning_effort
                    .as_deref()
                    .or(existing.reasoning_effort.as_deref());
                let effective_mode = runtime_mode
                    .as_deref()
                    .or(existing.runtime_mode.as_deref());
                if !existing.is_alive()
                    || !existing.matches_settings(
                        effective_model,
                        effective_effort,
                        effective_mode,
                        existing.owlet_instructions.as_deref(),
                    )
                {
                    let old = Arc::clone(existing);
                    if !old.shutdown().await {
                        return Err(old
                            .stop_error()
                            .await
                            .unwrap_or_else(|| "Claude Code has not finished stopping yet. Wait for it to close before changing settings.".into()));
                    }
                    map.remove(&thread_id);
                }
            }
            if let Some(rec) = self.shared.records.lock().unwrap().get_mut(&thread_id) {
                if let Some(m) = raw_model {
                    rec.model_id = Some(m);
                }
                if let Some(mode) = runtime_mode {
                    rec.runtime_mode = Some(mode);
                }
                if let Some(eff) = reasoning_effort {
                    rec.reasoning_effort = Some(eff);
                }
            }
            self.shared.save_records();
            Ok(())
        })
    }

    fn list_thread_skills(
        &self,
        thread_id: String,
        cwd: String,
        _force_reload: bool,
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
            if self.shared.status.lock().unwrap().connection != "connected" || effective_cwd.is_empty() {
                return Err("Reconnect this Claude thread before browsing skills.".into());
            }
            if !std::path::Path::new(&effective_cwd).is_dir() {
                return Ok(claude_skills_error(&thread_id, &effective_cwd));
            }
            let probe = match ClaudeSessionProcess::spawn(
                &self.config,
                Arc::clone(&self.shared),
                None,
                "skills".into(),
                &effective_cwd,
                "",
                None,
                None,
                false,
                true,
                false,
                None,
                None,
            ) {
                Ok(p) => p,
                Err(_) => return Ok(claude_skills_error(&thread_id, &effective_cwd)),
            };
            let init = probe.initialize(self.config.request_timeout_ms).await;
            probe.shutdown().await;
            match init.and_then(|val| parse_claude_skill_catalog(&thread_id, &effective_cwd, &val)) {
                Ok(catalog) => Ok(catalog),
                Err(_) => Ok(claude_skills_error(&thread_id, &effective_cwd)),
            }
        })
    }

    /// Native Claude Code reply fork (`claude.ts:1073-1119`, #1028): copies the source `.jsonl`
    /// session transcript up to `message_id` into a fresh session in the same folder, binds the
    /// new Sotto thread to it, and reads its transcript back.
    fn fork_thread(&self, req: ThreadForkRequest) -> BoxFuture<'_, Result<ThreadForkResult, String>> {
        Box::pin(async move {
            if self.shared.status.lock().unwrap().connection != "connected" {
                return Err("Connect Claude Code before continuing.".into());
            }
            if self.shared.records.lock().unwrap().contains_key(&req.thread_id) {
                return Ok(ThreadForkResult {
                    accepted: true,
                    history_messages: Vec::new(),
                    history_error: None,
                });
            }
            if req.agent_id.is_some() || req.message_id.is_none() {
                return Err("Claude Code keeps an agent’s working history inside its own session, so it can’t be forked, and nothing was made.".into());
            }
            let Some(source) = self.shared.records.lock().unwrap().get(&req.source_thread_id).cloned() else {
                return Err("That Claude thread is unavailable.".into());
            };
            if source.extra.get("councilJudge") == Some(&Value::Bool(true)) {
                return Err("A Climb judge cannot be forked.".into());
            }
            if source.extra.get("kind").and_then(Value::as_str) == Some("personal") {
                return Err("That Claude thread is unavailable.".into());
            }
            if source.extra.get("rollbackPending").is_some_and(|v| !v.is_null() && v != &Value::Bool(false)) {
                return Err("Claude rollback is unconfirmed. Review its native sessions before forking; nothing was made.".into());
            }
            if !req.cwd.is_empty() && !source.cwd.is_empty() && !same_claude_folder(&req.cwd, &source.cwd) {
                return Err("A Claude Code fork starts in its thread’s own folder, so it can’t start in another, and nothing was made. Fork into the same folder.".into());
            }
            if self.shared.active_turns.lock().unwrap().contains_key(&req.source_thread_id)
                || self
                    .shared
                    .pending_requests
                    .lock()
                    .unwrap()
                    .values()
                    .any(|r| r.sotto_thread_id == req.source_thread_id)
            {
                return Err(crate::thread_starts::FORK_TURN_RUNNING.into());
            }

            let claude_home = self.config.claude_home.clone().unwrap_or_else(default_claude_home);
            let source_cwd = if source.cwd.is_empty() { req.cwd.clone() } else { source.cwd.clone() };
            let source_session_id = source.session_id.clone();
            let new_session_id = Uuid::new_v4().to_string();
            let reply_id = req.message_id.clone();

            let forked_path = tokio::task::spawn_blocking({
                let home = claude_home.clone();
                let cwd = source_cwd.clone();
                let target_sid = new_session_id.clone();
                move || {
                    crate::providers::claude_history::fork_claude_session(
                        &home,
                        &cwd,
                        &source_session_id,
                        &target_sid,
                        reply_id.as_deref(),
                    )
                }
            })
            .await
            .map_err(|_| "Claude Code fork did not finish, so nothing was made.".to_string())??;

            let raw_model = raw_claude_model(&req.model_id);
            let fields = crate::providers::node_record_fields(
                &self.shared.data_directory.join(CLAUDE_THREADS_FILE),
                &req.thread_id,
                &req.record_seed,
                &[],
            );
            let record = crate::providers::with_node_fields(
                ClaudeThreadRecord {
                    session_id: new_session_id,
                    cwd: source_cwd,
                    model_id: Some(raw_model),
                    reasoning_effort: req.reasoning_effort,
                    runtime_mode: req.runtime_mode,
                    started: true,
                    extra: Map::new(),
                },
                fields,
            );
            self.shared.records.lock().unwrap().insert(req.thread_id.clone(), record);
            self.shared.save_records();

            let read_res = tokio::task::spawn_blocking(move || {
                crate::providers::claude_history::read_claude_session_transcript(&forked_path)
            })
            .await
            .map_err(|_| "read failed".to_string())
            .and_then(|r| r);
            let (history_messages, history_error) = match read_res {
                Ok(parsed) => (
                    parsed
                        .into_iter()
                        .map(|m| StoredMessage {
                            id: m.id,
                            role: m.role,
                            text: m.text,
                            created_at: if m.created_at.is_empty() { now_iso() } else { m.created_at },
                            command_id: None,
                            turn_message_id: None,
                            attachments: None,
                            watcher_own_change: None,
                            watcher_observed_changes: None,
                            provider_error: None,
                            handover: None,
                        })
                        .collect(),
                    None,
                ),
                Err(_) => (
                    Vec::new(),
                    Some("Claude Code made the copy, but its history could not be read yet. Refresh this thread to read it.".into()),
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

fn same_claude_folder(a: &str, b: &str) -> bool {
    let norm = |p: &str| {
        let canonical = fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p));
        let text = canonical.to_string_lossy().into_owned();
        let trimmed = text.strip_prefix(r"\\?\").unwrap_or(&text);
        if cfg!(windows) {
            trimmed.replace('/', "\\").trim_end_matches('\\').to_lowercase()
        } else {
            trimmed.trim_end_matches('/').to_string()
        }
    };
    norm(a) == norm(b)
}

#[allow(clippy::too_many_arguments)]
fn build_claude_session_args(
    config: &ClaudeAdapterConfig,
    session_id: &str,
    cwd: &str,
    model: &str,
    effort: Option<&str>,
    runtime_mode: Option<&str>,
    resume: bool,
    metadata_only: bool,
    council_judge: bool,
    owlet_instructions: Option<&str>,
    mcp: Option<&ClaudeMcpConfig>,
) -> (Vec<String>, bool) {
    let mut args = config.prefix_args.clone();
    // Match Node `councilJudge.ts` (`COUNCIL_JUDGE_CLAUDE_ARGS`, ADR-0177): a Climb judge runs in
    // safe mode with no tools, MCP servers, or project settings. A probe gets none either.
    if !metadata_only {
        if council_judge {
            args.extend([
                "--safe-mode".into(),
                "--tools".into(),
                String::new(),
                "--strict-mcp-config".into(),
                "--mcp-config".into(),
                r#"{"mcpServers":{}}"#.into(),
                "--setting-sources".into(),
                String::new(),
            ]);
        } else if let Some(mcp) = mcp {
            // Sotto's tools straight after the caller's own arguments, as Node puts them; `--allowedTools` takes a list, so
            // another option always follows it.
            args.extend(mcp.args());
        }
    }
    args.push("--print".into());
    if metadata_only {
        args.push("--safe-mode".into());
        args.push("--tools".into());
        args.push(String::new());
        args.push("--permission-prompts".into());
        args.push("none".into());
        args.push("--no-session-persistence".into());
        args.push("--input-format".into());
        args.push("stream-json".into());
        args.push("--output-format".into());
        args.push("stream-json".into());
        args.push("--verbose".into());
        return (args, false);
    }
    args.push("--input-format".into());
    args.push("stream-json".into());
    args.push("--output-format".into());
    args.push("stream-json".into());
    args.push("--verbose".into());
    let perm_mode = map_claude_permission_mode(runtime_mode);
    args.push("--permission-prompts".into());
    args.push("host".into());
    args.push("--permission-prompt-tool".into());
    args.push("stdio".into());
    args.push("--permission-mode".into());
    args.push(perm_mode.into());
    if perm_mode == "bypassPermissions" {
        args.push("--allow-dangerously-skip-permissions".into());
    }
    if resume {
        args.push("--resume".into());
        args.push(session_id.to_string());
    } else {
        args.push("--session-id".into());
        args.push(session_id.to_string());
    }
    if !model.is_empty() {
        args.push("--model".into());
        args.push(model.into());
    }
    if let Some(eff) = effort {
        if !eff.is_empty() && eff != "ultracode" {
            args.push("--effort".into());
            args.push(eff.into());
        }
    }
    let disable_auto_memory = crate::owlets::in_owlet_folder(&config.data_directory, cwd);
    if disable_auto_memory {
        args.push("--settings".into());
        args.push(r#"{"autoMemoryEnabled":false}"#.into());
    }
    if let Some(instr) = owlet_instructions.filter(|s| !s.trim().is_empty()) {
        args.push("--append-system-prompt".into());
        args.push(instr.into());
    }
    (args, disable_auto_memory)
}

const CLAUDE_MCP_CONFIG_PREFIX: &str = "claude-mcp-";

/// A Claude launch's Sotto tool servers, as Node writes them: a `claude-mcp-<uuid>.json` of their own in the data folder,
/// readable by this user alone and never written over another file, the tools Claude lets through without its own
/// prompt (Sotto's answer is the one that matters, ADR-0020), and the longest wait one may need. The file goes when this
/// does: when the launch fails, or once its process has ended. It holds no token in its `Debug`, only the file's path.
#[derive(Debug)]
struct ClaudeMcpConfig {
    path: PathBuf,
    allowed: Vec<String>,
    timeout_ms: Option<u64>,
}

impl ClaudeMcpConfig {
    /// None when no server answers for this thread, so the launch takes no `--mcp-config`.
    fn write(data_directory: &Path, scoped: &[ScopedServer]) -> Result<Option<Self>, String> {
        if scoped.is_empty() {
            return Ok(None);
        }
        let servers: Map<String, Value> = scoped
            .iter()
            .map(|entry| {
                let server = &entry.server;
                (server.name.clone(), json!({ "type": "http", "url": server.url, "headers": Value::Object(server.headers_object()) }))
            })
            .collect();
        let body = json!({ "mcpServers": servers }).to_string();
        let path = data_directory.join(format!("{CLAUDE_MCP_CONFIG_PREFIX}{}.json", Uuid::new_v4()));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let refused = || "Sotto could not give Claude Code its tools, so the thread did not start and nothing was sent. Try again.".to_string();
        let mut file = fs::create_dir_all(data_directory).and_then(|_| options.open(&path)).map_err(|_| refused())?;
        let config = Self {
            path,
            allowed: scoped
                .iter()
                .flat_map(|entry| entry.tool_names.iter().map(|tool| format!("mcp__{}__{tool}", entry.server.name)))
                .collect(),
            timeout_ms: scoped.iter().filter_map(|entry| entry.timeout_ms).max().filter(|ms| *ms > 0),
        };
        file.write_all(body.as_bytes()).map_err(|_| refused())?;
        Ok(Some(config))
    }

    fn args(&self) -> Vec<String> {
        let mut args = vec!["--mcp-config".to_string(), self.path.to_string_lossy().into_owned()];
        if !self.allowed.is_empty() {
            args.push("--allowedTools".into());
            args.extend(self.allowed.iter().cloned());
        }
        args
    }
}

impl Drop for ClaudeMcpConfig {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// Removes every `claude-mcp-*.json` in the data folder, as Node's `removeLeftoverConfigs` does.
fn remove_leftover_mcp_configs(data_directory: &Path) {
    let Ok(entries) = fs::read_dir(data_directory) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with(CLAUDE_MCP_CONFIG_PREFIX) && name.ends_with(".json") {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn claude_skills_error(thread_id: &str, cwd: &str) -> Value {
    json!({
        "threadId": thread_id,
        "providerId": "claude",
        "cwd": cwd,
        "status": "error",
        "skills": [],
        "errors": [],
        "error": "Claude native skill discovery failed. Reconnect or check the installed client.",
    })
}

fn percent_encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')');
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Parses Claude `initialize` control output matching `claudeCatalog` (`src/main/agents/providers/claude/claudeSkills.ts`).
pub(crate) fn parse_claude_skill_catalog(thread_id: &str, cwd: &str, value: &Value) -> Result<Value, String> {
    let commands = value
        .get("commands")
        .and_then(Value::as_array)
        .ok_or_else(|| "Claude returned an invalid skill catalog.".to_string())?;
    let mut by_name: std::collections::BTreeMap<String, Value> = std::collections::BTreeMap::new();
    let encoded_cwd = percent_encode_uri_component(cwd);
    for cmd in commands.iter().take(10_000) {
        let Some(name) = cmd.get("name").and_then(Value::as_str).filter(|s| !s.is_empty() && s.len() <= 512) else {
            continue;
        };
        let description = cmd.get("description").and_then(Value::as_str).unwrap_or("");
        let scope = if description.ends_with("(user)") {
            "user"
        } else if description.ends_with("(project)") {
            "repo"
        } else {
            "system"
        };
        let path = format!("claude-command:{encoded_cwd}:{}", percent_encode_uri_component(name));
        by_name.insert(
            name.to_string(),
            json!({
                "name": name,
                "path": path,
                "description": description,
                "scope": scope,
                "enabled": true,
                "userInvocable": true,
                "invocation": format!("/{name}"),
            }),
        );
    }
    Ok(json!({
        "threadId": thread_id,
        "providerId": "claude",
        "cwd": cwd,
        "status": "ready",
        "errors": [],
        "maxSkillsPerMessage": 1,
        "invocationNotice": "Claude expands one slash invocation per message. Other skill mentions are ordinary prompt text.",
        "skills": by_name.into_values().collect::<Vec<_>>(),
    }))
}

fn claude_capabilities() -> AgentCapabilities {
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

fn raw_claude_model(model_id: &str) -> String {
    parse_public_provider_entity_id(model_id)
        .map(|(_, _, raw)| raw.to_string())
        .unwrap_or_else(|| model_id.to_string())
}

fn map_claude_permission_mode(mode: Option<&str>) -> &'static str {
    match mode.unwrap_or("approval-required") {
        "full-access" => "bypassPermissions",
        "auto" => "auto",
        "auto-accept-edits" => "acceptEdits",
        _ => "default",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PermissionModeDrift {
    Looser,
    Stricter,
}

fn claude_shown_mode_words(mode: Option<&str>) -> &'static str {
    claude_native_mode_info(map_claude_permission_mode(mode)).1
}

/// Claude Code's native permission modes: `(strictness rank, plain-English label)` from strictest
/// to loosest (Node's `STRICTNESS` and `NATIVE_WORDS` in `claudePermissionMode.ts`). An unrecognised
/// mode cannot be vouched for, so it ranks loosest (`u8::MAX`).
fn claude_native_mode_info(native: &str) -> (u8, &'static str) {
    match native {
        "plan" => (0, "plan mode"),
        "dontAsk" => (1, "don\u{2019}t-ask mode"),
        "default" | "manual" => (2, "Ask for approval"),
        "acceptEdits" => (3, "Allow edits"),
        "auto" => (4, "Auto"),
        "bypassPermissions" => (5, "Full access"),
        _ => (u8::MAX, "a permission mode Sotto does not know"),
    }
}

/// Compares the `permissionMode` in Claude Code's `system/init` frame with the mode Sotto launched
/// this session in (`permissionModeDrift` in `claudePermissionMode.ts`). Missing or non-string
/// modes return `None`; unrecognised mode strings read as `Looser`.
fn permission_mode_drift(shown: Option<&str>, reported: Option<&str>) -> Option<PermissionModeDrift> {
    let reported = reported?;
    let (expected, _) = claude_native_mode_info(map_claude_permission_mode(shown));
    let (actual, _) = claude_native_mode_info(reported);
    if actual > expected {
        Some(PermissionModeDrift::Looser)
    } else if actual < expected {
        Some(PermissionModeDrift::Stricter)
    } else {
        None
    }
}

/// Exact words from Node's `looserModeStopped` (`claudePermissionMode.ts`).
fn looser_mode_stopped(shown: Option<&str>, reported: &str, confirmed: bool) -> String {
    let (_, reported_words) = claude_native_mode_info(reported);
    let head = format!(
        "Claude Code started in {} although this thread is set to {}.",
        reported_words,
        claude_shown_mode_words(shown),
    );
    let outcome = if confirmed {
        format!(
            "{head} Sotto stopped it as soon as Claude Code reported its mode, before its first reply, so Claude chose no tool for this message. \
             Anything Claude Code, its startup hooks or a wrapper script did as it started may have run in that mode, so check the project."
        )
    } else {
        format!(
            "{head} Sotto tried to stop it as soon as Claude Code reported its mode, but could not confirm that it ended, so Claude Code may still be running in that mode. \
             End any claude process still running for this project in Task Manager, Activity Monitor or with kill, then check the project for changes."
        )
    };
    format!(
        "{outcome} Something between Sotto and Claude Code changed the mode, such as a wrapper script named claude on your PATH or Claude Code\u{2019}s managed settings. Fix that, then send your message again."
    )
}

/// Exact words from Node's `stricterModeNote` (`claudePermissionMode.ts`).
fn stricter_mode_note(shown: Option<&str>, reported: &str) -> String {
    let (_, reported_words) = claude_native_mode_info(reported);
    format!(
        "Claude Code is running in {}, which is stricter than this thread\u{2019}s {}, so it may ask or refuse more than you chose.",
        reported_words,
        claude_shown_mode_words(shown),
    )
}

fn claude_activity_id(sotto_thread_id: &str, key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("claude:{sotto_thread_id}:{key}").as_bytes());
    let digest = crate::providers::hex_encode(&hasher.finalize());
    format!("claude-activity-{digest}")
}

fn load_claude_records(data_directory: &Path) -> HashMap<String, ClaudeThreadRecord> {
    crate::providers::load_thread_records(&data_directory.join(CLAUDE_THREADS_FILE), crate::providers::parse_serde_record)
}

fn build_claude_user_content(req: &SendMessageRequest) -> Value {
    if req.attachments.is_empty() {
        return Value::String(req.text.clone());
    }
    let mut blocks = Vec::new();
    if !req.text.is_empty() {
        blocks.push(json!({ "type": "text", "text": req.text }));
    }
    for att in &req.attachments {
        if att.handle.is_image() {
            if let Ok(bytes) = fs::read(&att.path) {
                blocks.push(json!({
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": att.handle.mime_type,
                        "data": STANDARD.encode(bytes),
                    }
                }));
            }
        } else {
            blocks.push(json!({
                "type": "text",
                "text": format!("Attached file: {} ({})", att.handle.name, att.path.to_string_lossy()),
            }));
        }
    }
    Value::Array(blocks)
}

fn build_claude_request_card(req_id: &str, _subtype: &str, request: &Value) -> Value {
    let tool_name = request
        .get("tool_name")
        .and_then(Value::as_str)
        .unwrap_or("");
    let tool_use_id = request
        .get("tool_use_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    let input = request.get("input").cloned().unwrap_or_else(|| json!({}));

    if tool_name == "AskUserQuestion" {
        let mut questions = Vec::new();
        let mut top_options = Vec::new();
        let mut text = String::new();
        if let Some(arr) = input.get("questions").and_then(Value::as_array) {
            for (idx, q) in arr.iter().enumerate() {
                let header = q.get("header").and_then(Value::as_str).unwrap_or("Question");
                let question = q.get("question").and_then(Value::as_str).unwrap_or("");
                let multi = q.get("multiSelect").and_then(Value::as_bool).unwrap_or(false);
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
                    "id": idx.to_string(),
                    "header": header,
                    "question": question,
                    "options": opts,
                    "allowFreeText": true,
                    "multiSelect": multi,
                    "prose": true,
                    "skippable": true,
                }));
            }
        }
        return json!({
            "id": req_id,
            "kind": "question",
            "text": text,
            "since": now_iso(),
            "skippable": true,
            "options": top_options,
            "questions": questions,
            "context": {
                "toolCallId": tool_use_id,
                "toolName": "AskUserQuestion",
            }
        });
    }

    let command = input.get("command").and_then(Value::as_str);
    let summary = input
        .get("description")
        .and_then(Value::as_str)
        .or(command)
        .unwrap_or("Approve Claude Code tool?");
    let text = match (tool_name, command) {
        ("Bash", Some(cmd)) => format!("Run a command: {summary}\n{cmd}"),
        (_, Some(cmd)) => format!("{summary}\n{cmd}"),
        _ => summary.to_string(),
    };
    let mut ctx = Map::new();
    ctx.insert("toolCallId".into(), Value::String(tool_use_id.into()));
    ctx.insert("toolName".into(), Value::String(tool_name.into()));
    ctx.insert("summary".into(), Value::String(summary.into()));
    if let Some(cmd) = command {
        ctx.insert("command".into(), Value::String(cmd.into()));
    }
    json!({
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
        "context": Value::Object(ctx),
    })
}

/// Builds the Claude Code `control_response.response` body, strictly preserving native tool input
/// and NEVER setting `updatedPermissions` (ADR-0004).
fn build_claude_control_response(pending: &InboundClaudeRequest, req: &AnswerRequestInput) -> Value {
    if pending.subtype == "request_user_dialog" {
        let behavior = if req.approved.unwrap_or(true) {
            "completed"
        } else {
            "cancelled"
        };
        return json!({
            "behavior": behavior,
            "result": if req.answer.is_empty() { "continue" } else { req.answer.as_str() }
        });
    }

    if pending.tool_name == "AskUserQuestion" {
        if req.skipped == Some(true) {
            return json!({
                "behavior": "deny",
                "message": "The user skipped this question.",
            });
        }
        let mut answers = Map::new();
        let questions = pending
            .native_input
            .get("questions")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        if let Some(obj) = req.question_answers.as_ref().and_then(Value::as_object) {
            for (k, v) in obj {
                let (vals, is_skipped) =
                    crate::providers::codex::decode_question_answer_values(v, &req.answer);
                let text = if is_skipped {
                    "The user skipped this question.".to_string()
                } else {
                    vals.join(", ")
                };
                // Translate index-based or id-based keys ("0", "1", or q.id) to native question text.
                let target_key = if let Ok(idx) = k.parse::<usize>() {
                    questions
                        .get(idx)
                        .and_then(|q| q.get("question").and_then(Value::as_str))
                        .map(ToString::to_string)
                        .unwrap_or_else(|| k.clone())
                } else {
                    questions
                        .iter()
                        .find(|q| q.get("id").and_then(Value::as_str) == Some(k.as_str()))
                        .and_then(|q| q.get("question").and_then(Value::as_str))
                        .map(ToString::to_string)
                        .unwrap_or_else(|| k.clone())
                };
                answers.insert(target_key, Value::String(text));
            }
        }
        // Ensure every native question text key is populated.
        for q in &questions {
            if let Some(qtext) = q.get("question").and_then(Value::as_str) {
                answers
                    .entry(qtext.to_string())
                    .or_insert_with(|| Value::String(req.answer.clone()));
            }
        }
        let mut updated = pending.native_input.clone();
        if let Some(obj) = updated.as_object_mut() {
            obj.insert("answers".into(), Value::Object(answers));
        }
        return json!({
            "behavior": "allow",
            "updatedInput": updated,
        });
    }

    let allow = match req.permission_choice.as_deref() {
        Some("allow") | Some("allow-once") => true,
        Some("deny") => false,
        _ => req.approved.unwrap_or(false),
    };
    if allow {
        json!({
            "behavior": "allow",
            "updatedInput": pending.native_input,
        })
    } else {
        let msg = if req.answer.trim().is_empty() {
            "The user denied this request."
        } else {
            req.answer.as_str()
        };
        json!({
            "behavior": "deny",
            "message": msg,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A record as Node writes it: no `started`, which only this host keeps.
    fn node_record(cwd: &str) -> ClaudeThreadRecord {
        crate::providers::parse_serde_record(&json!({
            "sessionId": "1b4e28ba-2fa1-41d2-883f-0016d3cca427",
            "projectId": "project-1",
            "cwd": cwd,
            "title": "Fix the build",
            "modelId": "model-1",
            "createdAt": "2026-11-20T10:00:00.000Z",
        }))
        .unwrap()
    }

    /// On forge every Claude thread Node had made started a fresh session on Rust, because Rust read the missing
    /// `started` as a session never begun (ADR-0214). Node resumes whenever the transcript exists, and so does Rust.
    #[test]
    fn a_node_thread_resumes_its_session_when_claude_has_its_transcript() {
        let home = tempfile::tempdir().unwrap();
        let cwd = "/home/zach/work";
        let record = node_record(cwd);
        assert!(!record.resumes(home.path(), cwd), "a session with no transcript is made, not resumed");

        let folder = crate::providers::claude_history::claude_project_dir(home.path(), cwd);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("1b4e28ba-2fa1-41d2-883f-0016d3cca427.jsonl"), "{}\n").unwrap();
        assert!(record.resumes(home.path(), cwd));
    }

    #[test]
    fn a_long_folder_finds_its_transcript_the_way_node_does() {
        let home = tempfile::tempdir().unwrap();
        let cwd = format!("/{}", "a".repeat(240));
        let folder: String = cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
        // Claude Code shortens a long folder name and adds its own suffix; Node matches the first 200 and a `-`.
        let shortened = home.path().join("projects").join(format!("{}-1a2b3c", &folder[..200]));
        std::fs::create_dir_all(&shortened).unwrap();
        std::fs::write(shortened.join("1b4e28ba-2fa1-41d2-883f-0016d3cca427.jsonl"), "{}\n").unwrap();
        assert!(node_record(&cwd).resumes(home.path(), &cwd));
    }

    #[test]
    fn claude_control_responses_preserve_input_and_never_set_updated_permissions() {
        let (tx, _rx) = mpsc::unbounded_channel();
        let q_pending = InboundClaudeRequest {
            request_id: "r1".into(),
            sotto_thread_id: "t1".into(),
            process_id: 1,
            subtype: "can_use_tool".into(),
            tool_name: "AskUserQuestion".into(),
            native_input: json!({
                "questions": [{ "question": "Which colour?", "header": "Choice", "options": [{ "label": "Blue" }] }]
            }),
            stdin_tx: tx.clone(),
        };
        let q_resp = build_claude_control_response(
            &q_pending,
            &AnswerRequestInput {
                thread_id: "t1".into(),
                request_id: "r1".into(),
                answer: String::new(),
                approved: None,
                permission_choice: None,
                question_answers: Some(json!({
                    "0": { "optionIds": ["Blue"] }
                })),
                skipped: None,
            },
        );
        assert_eq!(q_resp["behavior"], "allow");
        assert_eq!(q_resp["updatedInput"]["answers"]["Which colour?"], "Blue");
        assert!(q_resp.get("updatedPermissions").is_none());

        let bash_input = json!({ "command": "npm run build", "description": "Run build" });
        let p_pending = InboundClaudeRequest {
            request_id: "r2".into(),
            sotto_thread_id: "t1".into(),
            process_id: 1,
            subtype: "can_use_tool".into(),
            tool_name: "Bash".into(),
            native_input: bash_input.clone(),
            stdin_tx: tx,
        };
        let p_resp = build_claude_control_response(
            &p_pending,
            &AnswerRequestInput {
                thread_id: "t1".into(),
                request_id: "r2".into(),
                answer: String::new(),
                approved: Some(true),
                permission_choice: None,
                question_answers: None,
                skipped: None,
            },
        );
        assert_eq!(p_resp["behavior"], "allow");
        assert_eq!(p_resp["updatedInput"], bash_input);
        assert!(p_resp.get("updatedPermissions").is_none());
    }

    #[test]
    fn parses_claude_skill_catalog_from_initialize_response() {
        let init = json!({
            "commands": [
                { "name": "review", "description": "Review pull request", "argumentHint": "<pr>" },
                { "name": "compact", "description": "Compact thread" }
            ]
        });
        let catalog = parse_claude_skill_catalog("t1", "/repo", &init).unwrap();
        assert_eq!(catalog["status"], "ready");
        assert_eq!(catalog["providerId"], "claude");
        assert_eq!(catalog["skills"].as_array().unwrap().len(), 2);
        assert_eq!(catalog["skills"][0]["name"], "compact");
        assert_eq!(catalog["skills"][1]["name"], "review");
        assert_eq!(catalog["skills"][1]["invocation"], "/review");
        assert_eq!(catalog["skills"][1]["path"], "claude-command:%2Frepo:review");
    }

    #[test]
    fn claude_owlet_args_disable_memory_and_append_system_prompt() {
        let data = std::env::temp_dir().join("sotto-claude-owlet-test");
        let cfg = ClaudeAdapterConfig::native(data.clone());
        let owlet_cwd = data.join("owlets").join("Probe").to_string_lossy().into_owned();
        let normal_cwd = data.join("projects").join("App").to_string_lossy().into_owned();
        let instr = "You are Probe, an owlet.";

        let (owlet_args, owlet_mem_off) = build_claude_session_args(
            &cfg,
            "s-1",
            &owlet_cwd,
            "claude-sonnet",
            None,
            Some("approval-required"),
            false,
            false,
            false,
            Some(instr),
            None,
        );
        assert!(owlet_mem_off);
        let settings_idx = owlet_args.iter().position(|a| a == "--settings").expect("--settings flag");
        assert_eq!(owlet_args[settings_idx + 1], r#"{"autoMemoryEnabled":false}"#);
        let prompt_idx = owlet_args.iter().position(|a| a == "--append-system-prompt").expect("--append-system-prompt flag");
        assert_eq!(owlet_args[prompt_idx + 1], instr);

        let (normal_args, normal_mem_off) = build_claude_session_args(
            &cfg,
            "s-2",
            &normal_cwd,
            "claude-sonnet",
            None,
            Some("approval-required"),
            false,
            false,
            false,
            None,
            None,
        );
        assert!(!normal_mem_off);
        assert!(!normal_args.iter().any(|a| a == "--settings"));
        assert!(!normal_args.iter().any(|a| a == "--append-system-prompt"));
    }

    fn watcher_server(timeout_ms: Option<u64>) -> ScopedServer {
        ScopedServer {
            server: crate::thread_tools::ThreadMcpServer {
                name: "sotto_watcher".into(),
                url: "http://127.0.0.1:4100/mcp".into(),
                headers: vec![crate::thread_tools::McpHeader { name: "Authorization".into(), value: "Bearer secret-token".into() }],
            },
            tool_names: vec!["tell_watcher".into(), "ready_to_merge".into()],
            timeout_ms,
        }
    }

    /// A thread's launch reads its servers from a file of its own, written as Node writes it, straight after the
    /// caller's arguments with each tool let through by name; the file goes with the launch, and a probe gets none.
    #[test]
    fn a_threads_launch_carries_its_tool_servers_in_a_config_file_of_its_own() {
        let data = tempfile::tempdir().unwrap();
        assert!(ClaudeMcpConfig::write(data.path(), &[]).unwrap().is_none(), "no server, no config");
        let mcp = ClaudeMcpConfig::write(data.path(), &[watcher_server(None)]).unwrap().unwrap();
        let name = mcp.path.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with("claude-mcp-") && name.ends_with(".json"), "{name}");
        let written: Value = serde_json::from_str(&fs::read_to_string(&mcp.path).unwrap()).unwrap();
        assert_eq!(
            written,
            json!({ "mcpServers": { "sotto_watcher": { "type": "http", "url": "http://127.0.0.1:4100/mcp", "headers": { "Authorization": "Bearer secret-token" } } } })
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&mcp.path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert!(!format!("{mcp:?}").contains("secret-token"));
        assert_eq!(mcp.timeout_ms, None);

        let mut cfg = ClaudeAdapterConfig::native(data.path().to_path_buf());
        cfg.prefix_args = vec!["fake-claude.mjs".into()];
        let (args, _) = build_claude_session_args(&cfg, "s-1", "/work", "claude-sonnet", None, None, false, false, false, None, Some(&mcp));
        let path = mcp.path.to_string_lossy().into_owned();
        assert_eq!(
            args[..6],
            ["fake-claude.mjs", "--mcp-config", path.as_str(), "--allowedTools", "mcp__sotto_watcher__tell_watcher", "mcp__sotto_watcher__ready_to_merge"]
        );
        assert_eq!(args[6], "--print", "an option follows the tool list");
        let (probe, _) = build_claude_session_args(&cfg, "metadata", "/work", "", None, None, false, true, false, None, Some(&mcp));
        assert!(!probe.iter().any(|arg| arg == "--mcp-config" || arg == "--allowedTools"), "a probe gets no tools: {probe:?}");
        let (judge, _) = build_claude_session_args(&cfg, "s-judge", "/work", "claude-sonnet", None, None, false, false, true, None, Some(&mcp));
        assert_eq!(
            judge[..9],
            ["fake-claude.mjs", "--safe-mode", "--tools", "", "--strict-mcp-config", "--mcp-config", r#"{"mcpServers":{}}"#, "--setting-sources", ""]
        );
        assert_eq!(judge[9], "--print");
        let (bare, _) = build_claude_session_args(&cfg, "s-2", "/work", "claude-sonnet", None, None, false, false, false, None, None);
        assert_eq!(bare[1], "--print");

        let kept = mcp.path.clone();
        drop(mcp);
        assert!(!kept.exists(), "the file goes with its launch");
        let longest = ClaudeMcpConfig::write(data.path(), &[watcher_server(Some(300_000)), watcher_server(Some(360_000))]).unwrap().unwrap();
        assert_eq!(longest.timeout_ms, Some(360_000));
    }

    /// A Climb judge starts with none of Sotto's thread tools, as Node's `alias.councilJudge ? []` gives it; any other
    /// thread is given each server that answers for it.
    #[tokio::test]
    async fn a_council_judge_is_given_no_thread_tools() {
        let data = tempfile::tempdir().unwrap();
        let adapter = ClaudeAdapter::new(ClaudeAdapterConfig::native(data.path().to_path_buf()));
        adapter.use_thread_tools(crate::thread_tools::test_support::one_thread("t"));
        let record = |value: Value| value.as_object().unwrap().clone();
        assert!(adapter.launch_servers("t", &record(json!({ "councilJudge": true }))).await.unwrap().is_empty());
        for worker in [json!({}), json!({ "councilJudge": false })] {
            let given = adapter.launch_servers("t", &record(worker.clone())).await.unwrap();
            assert_eq!(given.iter().map(|entry| entry.server.name.as_str()).collect::<Vec<_>>(), ["sotto_watcher"], "{worker}");
        }
    }

    #[test]
    fn leftover_tool_configs_are_cleared_and_nothing_else() {
        let data = tempfile::tempdir().unwrap();
        fs::write(data.path().join("claude-mcp-0b0e.json"), "{}").unwrap();
        fs::write(data.path().join("claude-threads.json"), "{}").unwrap();
        fs::write(data.path().join("claude-mcp-notes.txt"), "").unwrap();
        remove_leftover_mcp_configs(data.path());
        assert!(!data.path().join("claude-mcp-0b0e.json").exists());
        assert!(data.path().join("claude-threads.json").exists());
        assert!(data.path().join("claude-mcp-notes.txt").exists());
    }

    #[tokio::test]
    async fn claude_live_reply_keeps_api_message_id_for_fork_and_refuses_object_rollback_pending() {
        let dir = tempfile::tempdir().unwrap();
        let claude_home = dir.path().join("claude-home");
        let project_cwd = dir.path().join("project");
        std::fs::create_dir_all(&project_cwd).unwrap();
        let cwd_str = project_cwd.to_string_lossy().into_owned();

        let mut cfg = ClaudeAdapterConfig::native(dir.path().to_path_buf());
        cfg.claude_home = Some(claude_home.clone());
        let adapter = ClaudeAdapter::new(cfg);

        // Mark adapter connected and capture emitted ProviderEvents.
        let (tx, mut rx) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(tx);
        adapter.shared.status.lock().unwrap().connection = "connected".into();

        // Seed a source Claude thread record.
        let src_tid = "11111111-1111-4111-8111-111111111201";
        let src_sid = "sess-live-fork-1";
        adapter.shared.records.lock().unwrap().insert(
            src_tid.into(),
            ClaudeThreadRecord {
                session_id: src_sid.into(),
                cwd: cwd_str.clone(),
                model_id: Some("claude-sonnet-4-6".into()),
                reasoning_effort: None,
                runtime_mode: Some("approval-required".into()),
                started: true,
                extra: Map::new(),
            },
        );

        // L3: live stream_event (`message_start` with API `message.id`) + `assistant` frame preserve `msg_01LiveReply`.
        adapter.shared.handle_stream_frame(
            src_tid,
            "stream_event",
            &json!({
                "type": "stream_event",
                "event": { "type": "message_start", "message": { "id": "msg_01LiveReply" } }
            }),
        );
        adapter.shared.handle_stream_frame(
            src_tid,
            "stream_event",
            &json!({
                "type": "stream_event",
                "event": { "type": "content_block_delta", "delta": { "type": "text_delta", "text": "Hello " } }
            }),
        );
        adapter.shared.handle_stream_frame(
            src_tid,
            "assistant",
            &json!({
                "type": "assistant",
                "uuid": "line-uuid-1",
                "timestamp": "2026-11-28T10:00:00Z",
                "message": { "id": "msg_01LiveReply", "role": "assistant", "content": [{ "type": "text", "text": "Hello world" }] }
            }),
        );

        let mut emitted_ids = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            match ev {
                ProviderEvent::MessageAdded { message, .. } | ProviderEvent::MessageReplaced { message, .. } => {
                    emitted_ids.push(message.id);
                }
                _ => {}
            }
        }
        assert!(emitted_ids.iter().all(|id| id == "msg_01LiveReply"), "emitted ids: {emitted_ids:?}");

        // Write matching `.jsonl` transcript with that exact API `message.id` and fork at it.
        let src_path = crate::providers::claude_history::claude_transcript_path(&claude_home, &cwd_str, src_sid);
        std::fs::create_dir_all(src_path.parent().unwrap()).unwrap();
        let transcript = [
            json!({ "type": "user", "uuid": "u-1", "sessionId": src_sid, "isSidechain": false, "timestamp": "2026-11-28T09:59:59Z", "message": { "role": "user", "content": "Hi" } }),
            json!({ "type": "assistant", "uuid": "line-uuid-1", "sessionId": src_sid, "isSidechain": false, "timestamp": "2026-11-28T10:00:00Z", "message": { "id": "msg_01LiveReply", "role": "assistant", "content": [{ "type": "text", "text": "Hello world" }] } }),
        ]
        .iter()
        .map(|v| serde_json::to_string(v).unwrap())
        .collect::<Vec<_>>()
        .join("\n")
            + "\n";
        std::fs::write(&src_path, transcript).unwrap();

        let forked = adapter
            .fork_thread(crate::provider::ThreadForkRequest {
                thread_id: "22222222-2222-4222-8222-222222222201".into(),
                source_thread_id: src_tid.into(),
                record_seed: crate::provider::ThreadRecordSeed {
                    project_id: "proj-1".into(),
                    title: "Fork of Live".into(),
                    created_at: "2026-11-28T10:01:00Z".into(),
                },
                cwd: cwd_str.clone(),
                model_id: public_provider_entity_id("claude", "model", "claude-sonnet-4-6"),
                reasoning_effort: None,
                runtime_mode: Some("approval-required".into()),
                agent_id: None,
                message_id: Some("msg_01LiveReply".into()),
            })
            .await
            .expect("fork at live Claude API message.id must succeed");
        assert!(forked.accepted);
        assert_eq!(forked.history_messages.len(), 2);

        // L6: Node stores `rollbackPending` as an object `{ sourceSessionId, sourceDigest }`; fork must refuse it.
        adapter
            .shared
            .records
            .lock()
            .unwrap()
            .get_mut(src_tid)
            .unwrap()
            .extra
            .insert(
                "rollbackPending".into(),
                json!({ "sourceSessionId": src_sid, "sourceDigest": "deadbeef" }),
            );
        let err = adapter
            .fork_thread(crate::provider::ThreadForkRequest {
                thread_id: "22222222-2222-4222-8222-222222222202".into(),
                source_thread_id: src_tid.into(),
                record_seed: crate::provider::ThreadRecordSeed {
                    project_id: "proj-1".into(),
                    title: "Blocked Fork".into(),
                    created_at: "2026-11-28T10:02:00Z".into(),
                },
                cwd: cwd_str,
                model_id: public_provider_entity_id("claude", "model", "claude-sonnet-4-6"),
                reasoning_effort: None,
                runtime_mode: Some("approval-required".into()),
                agent_id: None,
                message_id: Some("msg_01LiveReply".into()),
            })
            .await
            .unwrap_err();
        assert_eq!(
            err,
            "Claude rollback is unconfirmed. Review its native sessions before forking; nothing was made."
        );
    }

    const FAKE_CLAUDE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeClaudeThread.mjs");
    const FAKE_CLAUDE_WRAPPER: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeClaudeWrapper.mjs");

    #[test]
    fn permission_mode_drift_ranks_modes_and_treats_unknown_as_looser() {
        assert_eq!(permission_mode_drift(Some("approval-required"), Some("plan")), Some(PermissionModeDrift::Stricter));
        assert_eq!(permission_mode_drift(Some("approval-required"), Some("dontAsk")), Some(PermissionModeDrift::Stricter));
        assert_eq!(permission_mode_drift(Some("approval-required"), Some("manual")), None);
        assert_eq!(permission_mode_drift(Some("approval-required"), Some("default")), None);
        assert_eq!(permission_mode_drift(None, Some("acceptEdits")), Some(PermissionModeDrift::Looser));
        assert_eq!(permission_mode_drift(Some("auto-accept-edits"), Some("auto")), Some(PermissionModeDrift::Looser));
        assert_eq!(permission_mode_drift(Some("auto"), Some("acceptEdits")), Some(PermissionModeDrift::Stricter));
        assert_eq!(permission_mode_drift(Some("auto"), Some("bypassPermissions")), Some(PermissionModeDrift::Looser));
        assert_eq!(permission_mode_drift(Some("full-access"), Some("auto")), Some(PermissionModeDrift::Stricter));
        assert_eq!(permission_mode_drift(Some("full-access"), Some("bypassPermissions")), None);
        assert_eq!(permission_mode_drift(Some("full-access"), Some("yolo")), Some(PermissionModeDrift::Looser));
        assert_eq!(permission_mode_drift(Some("approval-required"), None), None);

        assert!(looser_mode_stopped(Some("approval-required"), "yolo", true).contains(
            "Claude Code started in a permission mode Sotto does not know although this thread is set to Ask for approval."
        ));
        assert!(looser_mode_stopped(Some("auto"), "bypassPermissions", false).contains(
            "could not confirm that it ended, so Claude Code may still be running in that mode"
        ));
        assert_eq!(
            stricter_mode_note(Some("full-access"), "default"),
            "Claude Code is running in Ask for approval, which is stricter than this thread\u{2019}s Full access, so it may ask or refuse more than you chose."
        );
    }

    fn fake_claude_adapter(root: &Path, wrapped: bool) -> ClaudeAdapter {
        let mut cfg = ClaudeAdapterConfig::fake(root.to_path_buf(), PathBuf::from(FAKE_CLAUDE));
        cfg.request_timeout_ms = 15_000;
        if wrapped {
            cfg.prefix_args = vec![
                FAKE_CLAUDE_WRAPPER.to_string(),
                FAKE_CLAUDE.to_string(),
                root.to_string_lossy().into_owned(),
            ];
        }
        ClaudeAdapter::new(cfg)
    }

    fn claude_send_req(thread_id: &str, message_id: &str, cwd: &Path, runtime_mode: &str, text: &str) -> SendMessageRequest {
        SendMessageRequest {
            thread_id: thread_id.into(),
            record_seed: crate::provider::ThreadRecordSeed {
                project_id: "project-1".into(),
                title: "Mode".into(),
                created_at: "2026-12-03T10:00:00.000Z".into(),
            },
            message_id: message_id.into(),
            cwd: cwd.to_string_lossy().into_owned(),
            model_id: Some(public_provider_entity_id("claude", "model", "claude-sonnet-4-6")),
            reasoning_effort: None,
            runtime_mode: Some(runtime_mode.into()),
            provider_mode: None,
            text: text.into(),
            command_id: Uuid::new_v4().to_string(),
            draft_id: Uuid::new_v4().to_string(),
            attachments: Vec::new(),
            owlet_instructions: None,
        }
    }

    #[tokio::test]
    async fn claude_stops_looser_system_init_and_notes_stricter_once() {
        // 1. Looser `system/init.permissionMode` at turn start (direct and wrapped) fails closed,
        // stops the process before it runs tools, and lets the next send start a clean CLI.
        for wrapped in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let adapter = fake_claude_adapter(dir.path(), wrapped);
            let (tx, mut rx) = mpsc::unbounded_channel();
            adapter.connect(tx).await.unwrap();
            fs::write(
                dir.path().join("initialize-script.json"),
                json!({
                    "initAtTurn": true,
                    "lifecycleBeforeInit": true,
                    "initReport": { "permissionMode": "bypassPermissions" },
                    "holdAfterInit": "tool-release"
                })
                .to_string(),
            )
            .unwrap();

            let ack = adapter
                .send_message(claude_send_req("t-looser", "m-1", dir.path(), "auto", "Clean up"))
                .await
                .unwrap();
            assert_eq!(ack.status, "accepted");

            let mut failed_error = None;
            let mut completed_status = None;
            let mut got_assistant = false;
            tokio::time::timeout(Duration::from_secs(10), async {
                while let Some(ev) = rx.recv().await {
                    match ev {
                        ProviderEvent::MessageAdded { .. } | ProviderEvent::MessageTextAppended { .. } => {
                            got_assistant = true;
                        }
                        ProviderEvent::ActivityUpserted { activity, .. }
                            if activity["kind"] == "turn" && activity["status"] == "failed" =>
                        {
                            failed_error = activity["error"].as_str().map(str::to_string);
                        }
                        ProviderEvent::TurnCompleted { status, .. } => {
                            completed_status = Some(status);
                            break;
                        }
                        _ => {}
                    }
                }
            })
            .await
            .expect("turn should settle as failed when system/init reports a looser mode");

            assert_eq!(completed_status.as_deref(), Some("failed"), "wrapped={wrapped}");
            assert!(!got_assistant, "no assistant output should be emitted from a looser CLI (wrapped={wrapped})");
            let err = failed_error.expect("failed turn activity should carry looser-mode error");
            assert!(
                err.contains("Claude Code started in Full access although this thread is set to Auto."),
                "unexpected error (wrapped={wrapped}): {err}"
            );
            assert!(
                err.contains("Sotto stopped it as soon as Claude Code reported its mode, before its first reply"),
                "unexpected error (wrapped={wrapped}): {err}"
            );
            // Verify the stopped CLI process actually exited (directly, without sleeping) before
            // releasing `tool-release`, and verify no tool ran.
            let session_id = adapter
                .shared
                .records
                .lock()
                .unwrap()
                .get("t-looser")
                .map(|r| r.session_id.clone())
                .expect("session record should exist");
            let settings_path = dir.path().join(format!("settings-{session_id}.json"));
            let settings: Value = serde_json::from_str(&fs::read_to_string(&settings_path).unwrap()).unwrap();
            let cli_pid = settings["pid"].as_u64().expect("fake CLI records its pid") as u32;
            assert!(
                !crate::lock::process_alive(cli_pid),
                "stopped Claude CLI pid {cli_pid} must be dead (wrapped={wrapped})"
            );
            fs::write(dir.path().join("tool-release"), "").unwrap();
            assert!(!dir.path().join("tool-ran").exists(), "stopped CLI must not run tools (wrapped={wrapped})");

            // Removing the bad init report lets the next send start a fresh CLI and succeed.
            fs::remove_file(dir.path().join("initialize-script.json")).unwrap();
            fs::write(dir.path().join("script.json"), json!({ "reply": "Done." }).to_string()).unwrap();
            adapter
                .send_message(claude_send_req("t-looser", "m-2", dir.path(), "auto", "Retry"))
                .await
                .unwrap();
            let next_status = tokio::time::timeout(Duration::from_secs(10), async {
                while let Some(ev) = rx.recv().await {
                    if let ProviderEvent::TurnCompleted { turn_id, status, .. } = ev {
                        if turn_id == "m-2" {
                            return status;
                        }
                    }
                }
                panic!("channel closed");
            })
            .await
            .expect("retry turn should complete");
            assert_eq!(next_status, "completed");
            adapter.disconnect().await.unwrap();
        }

        // 2. Looser `system/init.permissionMode` emitted right after initialize (not deferred to turn)
        // also fails closed with an unknown mode string ("yolo") and emits no assistant reply.
        {
            let dir = tempfile::tempdir().unwrap();
            let adapter = fake_claude_adapter(dir.path(), false);
            let (tx, mut rx) = mpsc::unbounded_channel();
            adapter.connect(tx).await.unwrap();
            fs::write(
                dir.path().join("initialize-script.json"),
                json!({
                    "initAtTurn": false,
                    "initReport": { "permissionMode": "yolo" },
                    "holdAfterInit": "tool-release"
                })
                .to_string(),
            )
            .unwrap();
            let res = adapter
                .send_message(claude_send_req("t-early", "m-1", dir.path(), "full-access", "Hi"))
                .await;
            let mut saw_message = res.err();
            if saw_message.is_none() {
                tokio::time::timeout(Duration::from_secs(10), async {
                    while let Some(ev) = rx.recv().await {
                        if let ProviderEvent::ActivityUpserted { activity, .. } = ev {
                            if activity["status"] == "failed" {
                                if let Some(err) = activity["error"].as_str() {
                                    saw_message = Some(err.to_string());
                                    break;
                                }
                            }
                        }
                    }
                })
                .await
                .expect("unknown permissionMode must fail closed");
            }
            let msg = saw_message.expect("expected looser-mode stop error");
            assert!(
                msg.contains("a permission mode Sotto does not know although this thread is set to Full access"),
                "unexpected message: {msg}"
            );
            adapter.disconnect().await.unwrap();
        }

        // 3. `/compact` on a CLI whose turn `system/init` reports a looser mode fails instead of
        // succeeding, and stops the CLI (ADR-0043).
        {
            let dir = tempfile::tempdir().unwrap();
            let adapter = fake_claude_adapter(dir.path(), false);
            let (tx, _rx) = mpsc::unbounded_channel();
            adapter.connect(tx).await.unwrap();
            fs::write(dir.path().join("skills.json"), json!([{ "name": "compact", "description": "Native compaction" }]).to_string()).unwrap();
            fs::write(
                dir.path().join("initialize-script.json"),
                json!({
                    "initAtTurn": true,
                    "lifecycleBeforeInit": true,
                    "initReport": { "permissionMode": "bypassPermissions" },
                    "holdAfterInit": "tool-release"
                })
                .to_string(),
            )
            .unwrap();
            // Spawn the thread session first (init is deferred to the first user frame).
            let req = claude_send_req("t-compact", "m-0", dir.path(), "auto", "Setup");
            let (_proc, _) = adapter.ensure_thread_session(&req).await.unwrap();
            let err = adapter.compact("t-compact".into()).await.unwrap_err();
            assert!(
                err.contains("Claude Code started in Full access although this thread is set to Auto."),
                "compact must fail with looser-mode stop error, got: {err}"
            );
            adapter.disconnect().await.unwrap();
        }

        // 4. A Climb judge (`councilJudge: true`) reporting non-empty tools in `system/init` is
        // stopped immediately (matching Node `claude.ts:1986`).
        {
            let dir = tempfile::tempdir().unwrap();
            let adapter = fake_claude_adapter(dir.path(), false);
            let (tx, mut rx) = mpsc::unbounded_channel();
            adapter.connect(tx).await.unwrap();
            let mut extra = Map::new();
            extra.insert("councilJudge".into(), Value::Bool(true));
            adapter.shared.records.lock().unwrap().insert(
                "t-judge".into(),
                ClaudeThreadRecord {
                    session_id: Uuid::new_v4().to_string(),
                    cwd: dir.path().to_string_lossy().into_owned(),
                    model_id: Some("claude-sonnet-4-6".into()),
                    reasoning_effort: None,
                    runtime_mode: Some("approval-required".into()),
                    started: false,
                    extra,
                },
            );
            fs::write(
                dir.path().join("initialize-script.json"),
                json!({
                    "initAtTurn": true,
                    "initReport": { "permissionMode": "bypassPermissions", "tools": ["Bash"] },
                    "holdAfterInit": "tool-release"
                })
                .to_string(),
            )
            .unwrap();
            let res = adapter
                .send_message(claude_send_req("t-judge", "m-1", dir.path(), "approval-required", "Judge"))
                .await;
            let mut judge_err = res.err();
            if judge_err.is_none() {
                tokio::time::timeout(Duration::from_secs(10), async {
                    while let Some(ev) = rx.recv().await {
                        if let ProviderEvent::ActivityUpserted { activity, .. } = ev {
                            if activity["status"] == "failed" {
                                if let Some(err) = activity["error"].as_str() {
                                    judge_err = Some(err.to_string());
                                    break;
                                }
                            }
                        }
                    }
                })
                .await
                .expect("Climb judge with tools must fail closed");
            }
            assert!(
                judge_err.as_deref().is_some_and(|e| e.contains("Climb judge with tools enabled")),
                "unexpected judge error: {judge_err:?}"
            );
            adapter.disconnect().await.unwrap();
        }

        // 5. Stricter `system/init.permissionMode` posts one note per CLI process and lets turns complete.
        {
            let dir = tempfile::tempdir().unwrap();
            let adapter = fake_claude_adapter(dir.path(), false);
            let (tx, mut rx) = mpsc::unbounded_channel();
            adapter.connect(tx).await.unwrap();
            fs::write(
                dir.path().join("initialize-script.json"),
                json!({
                    "initAtTurn": true,
                    "initReport": { "permissionMode": "default" }
                })
                .to_string(),
            )
            .unwrap();
            fs::write(dir.path().join("script.json"), json!({ "reply": "Tidied." }).to_string()).unwrap();

            let mut stricter_notes = Vec::new();
            for mid in ["m-1", "m-2"] {
                adapter
                    .send_message(claude_send_req("t-stricter", mid, dir.path(), "full-access", "Tidy"))
                    .await
                    .unwrap();
                let mut completed = false;
                tokio::time::timeout(Duration::from_secs(10), async {
                    while let Some(ev) = rx.recv().await {
                        match ev {
                            ProviderEvent::ActivityUpserted { activity, .. }
                                if activity["kind"] == "status"
                                    && activity["title"] == "Stricter permission mode" =>
                            {
                                stricter_notes.push(activity["text"].as_str().unwrap_or_default().to_string());
                            }
                            ProviderEvent::TurnCompleted { turn_id, status, .. } if turn_id == mid => {
                                assert_eq!(status, "completed");
                                completed = true;
                                break;
                            }
                            _ => {}
                        }
                    }
                })
                .await
                .expect("stricter turn should complete");
                assert!(completed);
            }
            assert_eq!(
                stricter_notes,
                vec![
                    "Claude Code is running in Ask for approval, which is stricter than this thread\u{2019}s Full access, so it may ask or refuse more than you chose."
                ],
                "stricter mode should be noted once per CLI process"
            );
            adapter.disconnect().await.unwrap();
        }

        // 6. A failed `initialize` halts the newly spawned CLI immediately (no leaked process),
        // and a subsequent retry starts cleanly without running two CLIs on one session (SBB-2986-L1).
        {
            let dir = tempfile::tempdir().unwrap();
            let adapter = fake_claude_adapter(dir.path(), false);
            let (tx, mut rx) = mpsc::unbounded_channel();
            adapter.connect(tx).await.unwrap();
            fs::write(
                dir.path().join("initialize-script.json"),
                json!({ "fail": true }).to_string(),
            )
            .unwrap();
            let err = adapter
                .send_message(claude_send_req("t-init-fail", "m-1", dir.path(), "auto", "Hi"))
                .await
                .unwrap_err();
            assert!(!err.is_empty(), "failed initialize should error");
            // Every spawned fake CLI writes `settings-<session>.json` with its pid before answering initialize.
            let mut leaked_pids = Vec::new();
            for entry in fs::read_dir(dir.path()).unwrap() {
                let path = entry.unwrap().path();
                if path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("settings-") && n.ends_with(".json"))
                {
                    let val: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
                    let pid = val["pid"].as_u64().expect("fake CLI records pid") as u32;
                    if crate::lock::process_alive(pid) {
                        leaked_pids.push(pid);
                    }
                }
            }
            assert!(
                leaked_pids.is_empty(),
                "failed initialize must halt spawned CLI instead of leaking pids {leaked_pids:?}"
            );

            fs::remove_file(dir.path().join("initialize-script.json")).unwrap();
            fs::write(dir.path().join("script.json"), json!({ "reply": "Recovered." }).to_string()).unwrap();
            adapter
                .send_message(claude_send_req("t-init-fail", "m-2", dir.path(), "auto", "Retry"))
                .await
                .unwrap();
            let retry_status = tokio::time::timeout(Duration::from_secs(10), async {
                while let Some(ev) = rx.recv().await {
                    if let ProviderEvent::TurnCompleted { turn_id, status, .. } = ev {
                        if turn_id == "m-2" {
                            return status;
                        }
                    }
                }
                panic!("channel closed");
            })
            .await
            .expect("retry after initialize failure should complete");
            assert_eq!(retry_status, "completed");
            adapter.disconnect().await.unwrap();
        }
    }
}
