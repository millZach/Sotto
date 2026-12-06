use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot, Notify};
use uuid::Uuid;

/// What a model or effort change on a thread with no running process says when its record can't be saved. It is put back,
/// so the thread keeps the settings it had.
const SETTINGS_NOT_SAVED: &str = "Sotto could not save this thread\u{2019}s settings, so they are unchanged. Check access to Sotto\u{2019}s data folder, then try again.";
/// What a prompt for a process that has ended or was stopped says: it was never queued, and the next send starts another.
pub(crate) const PROCESS_ENDED: &str = "The agent stopped before it took this message. Nothing was sent. Your draft is kept. Try again.";

use super::antigravity;
use super::cursor;
use super::devin;
use super::grok;
use super::hermes;

use crate::provider::{
    AnswerRequestInput, BoxFuture, ProviderAdapter, ProviderEvent, SendMessageAck,
    SendMessageRequest, SessionMode,
};
use crate::stores::StoredMessage;
use crate::thread_tools::ThreadTools;
use crate::workspace::{
    now_iso, provider_label, public_provider_entity_id, AgentCapabilities,
    AgentModel, AgentProviderStatus, ClientUpdateRow,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcpFlavor {
    Grok,
    Devin,
    Cursor,
    Antigravity,
    Hermes,
}

impl AcpFlavor {
    pub fn id(self) -> &'static str {
        match self {
            Self::Grok => "grok",
            Self::Devin => "devin",
            Self::Cursor => "cursor",
            Self::Antigravity => "antigravity",
            Self::Hermes => "hermes",
        }
    }

    pub fn name(self) -> &'static str {
        provider_label(self.id())
    }

    /// What a send or a settings change says while this provider's saved threads can't be read (`store_readable`).
    pub(crate) fn store_unreadable(self) -> &'static str {
        match self {
            Self::Cursor => cursor::STORE_UNREADABLE,
            Self::Devin => devin::STORE_UNREADABLE,
            Self::Grok => grok::STORE_UNREADABLE,
            Self::Antigravity => antigravity::STORE_UNREADABLE,
            Self::Hermes => hermes::STORE_UNREADABLE,
        }
    }

    pub fn threads_file(self) -> &'static str {
        match self {
            Self::Grok => "grok-threads.json",
            Self::Devin => "devin-threads.json",
            Self::Cursor => "cursor-threads.json",
            Self::Antigravity => "antigravity-threads.json",
            Self::Hermes => "hermes-threads.json",
        }
    }

    /// What Node's schema for this provider's store requires of a record beyond the thread's own facts, with the value
    /// Node gives a session this host made (ADR-0214). Node confirms the model and settings again when it next loads the
    /// session. The thread's permission mode is kept where Node's store allows it; elsewhere Node's default applies.
    pub(crate) fn node_record_defaults(self, model_id: String, runtime_mode: Option<&str>) -> Vec<(&'static str, Value)> {
        let mut defaults = vec![("modelId", Value::String(model_id))];
        let modes: &[&str] = match self {
            Self::Grok | Self::Cursor => &["approval-required", "auto", "full-access"],
            Self::Antigravity => &["approval-required", "auto-accept-edits", "auto", "full-access"],
            Self::Hermes => &["full-access"],
            Self::Devin => &[],
        };
        if let Some(mode) = runtime_mode.filter(|mode| modes.contains(mode)) {
            defaults.push(("runtimeMode", Value::String(mode.to_string())));
        } else if self == Self::Hermes {
            // Node's Hermes `aliasSchema` only allows `full-access` (defaulting to it), so created records always write it.
            defaults.push(("runtimeMode", Value::String(hermes::Mode::Full.id().into())));
        }
        if matches!(self, Self::Grok | Self::Devin) {
            defaults.push(("settingsConfirmed", Value::Bool(false)));
        }
        defaults
    }

    pub fn session_id_field(self) -> &'static str {
        match self {
            Self::Grok => "grokSessionId",
            Self::Devin => "devinSessionId",
            Self::Cursor => "cursorSessionId",
            Self::Antigravity => "antigravitySessionId",
            Self::Hermes => "hermesSessionId",
        }
    }

    pub fn supports_images(self) -> bool {
        matches!(self, Self::Cursor | Self::Antigravity)
    }

    pub fn default_executable(self) -> &'static str {
        match self {
            Self::Grok => "grok",
            Self::Devin => "devin",
            Self::Cursor => "agent",
            Self::Antigravity => "agy",
            Self::Hermes => "hermes",
        }
    }

    pub fn default_args(self) -> Vec<String> {
        match self {
            Self::Grok => vec![
                "--permission-mode".into(),
                "default".into(),
                "agent".into(),
                "--no-leader".into(),
                "stdio".into(),
            ],
            // A Devin process is started with its owned profile before `acp` (`AcpProcess::spawn`).
            Self::Devin => Vec::new(),
            Self::Cursor => vec!["acp".into()],
            Self::Antigravity => vec!["acp".into()],
            Self::Hermes => vec!["acp".into()],
        }
    }
}

#[derive(Debug, Clone)]
pub struct AcpAdapterConfig {
    pub flavor: AcpFlavor,
    pub data_directory: PathBuf,
    pub executable: String,
    /// Node's `options.args` for Grok: what a test launch puts before everything else, a session's arguments and a side
    /// call's alike. A native launch has none.
    pub prefix_args: Vec<String>,
    /// A session's own arguments, after `prefix_args`.
    pub args: Vec<String>,
    pub request_timeout_ms: u64,
    pub use_cli_lookup: bool,
    /// How long a side call has (Node's `SIDE_WRITING_TIMEOUT_MS`); a test shortens it.
    pub side_writing_deadline: Duration,
    /// The folder Devin reads its own user configuration from, which a test points at its own; `None` is Devin's
    /// (`devin::native_config_directory`).
    pub devin_native_config: Option<PathBuf>,
}

impl AcpAdapterConfig {
    pub fn native(flavor: AcpFlavor, data_directory: PathBuf) -> Self {
        let args = if flavor == AcpFlavor::Antigravity {
            super::acp_side::antigravity_arguments(&data_directory)
        } else {
            flavor.default_args()
        };
        Self {
            flavor,
            data_directory,
            executable: flavor.default_executable().into(),
            prefix_args: Vec::new(),
            args,
            request_timeout_ms: 30_000,
            use_cli_lookup: true,
            side_writing_deadline: crate::side_writing::SIDE_WRITING_DEADLINE,
            devin_native_config: None,
        }
    }

    pub fn fake(flavor: AcpFlavor, data_directory: PathBuf, fake_script: PathBuf) -> Self {
        let prefix_args = vec![
            fake_script.to_string_lossy().into_owned(),
            data_directory.to_string_lossy().into_owned(),
        ];
        let args = if matches!(flavor, AcpFlavor::Cursor | AcpFlavor::Antigravity) { vec!["acp".into()] } else { Vec::new() };
        let devin_native_config = Some(data_directory.join("native-config"));
        Self {
            flavor,
            data_directory,
            executable: std::env::var("SOTTO_NODE_BIN").unwrap_or_else(|_| "node".into()),
            prefix_args,
            args,
            request_timeout_ms: 5_000,
            use_cli_lookup: false,
            side_writing_deadline: crate::side_writing::SIDE_WRITING_DEADLINE,
            devin_native_config,
        }
    }

    /// The provider's client as the CLI lookup finds it, or the configured client when no lookup is made; `None` when the
    /// lookup finds none. The configured leading arguments are the caller's to add.
    fn launch(&self) -> Option<crate::cli_lookup::ResolvedCli> {
        if !self.use_cli_lookup {
            return Some(crate::cli_lookup::ResolvedCli { executable: PathBuf::from(&self.executable), prefix_args: Vec::new(), augmented_path: String::new() });
        }
        let options = crate::cli_lookup::CliLookupOptions::from_process_env();
        crate::cli_lookup::resolve_provider_cli(self.flavor.id(), &self.data_directory, &options)
    }
}

#[derive(Debug, Clone)]
struct InboundAcpRequest {
    raw_id: Value,
    method: String,
    sotto_thread_id: String,
    params: Value,
    stdin_tx: mpsc::UnboundedSender<String>,
    /// The process that asked, which alone can take the answer: its requests are withdrawn when it ends.
    process: u64,
}

type PendingAcpMap = Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value, String>>>>>;

#[derive(Default, Clone)]
struct AcpSessionState {
    model: Option<String>,
    effort: Option<String>,
    effort_option: Option<String>,
    /// The session mode the provider last reported for this session (e.g. Antigravity's `default` or `auto`).
    mode: Option<String>,
    /// Whether this session configures its mode via a `mode` configOption (`session/set_config_option`) rather than
    /// `session/set_mode`.
    mode_is_option: bool,
    /// Whether this session advertised `auto` as an available session mode.
    offers_auto: bool,
}

/// What an in-flight Antigravity config/session RPC updates in `AcpProcess::session_state` as soon as the reader
/// reads its response, before waking the caller and before any subsequent `session/update` notification on the wire.
enum AntigravityPendingConfig {
    NewSession,
    SessionConfig(String),
    SetMode { session_id: String, mode: String },
}

/// What a Devin process was started under and has confirmed, as Node's `Connection` keeps it (ADR-0022).
struct DevinProcessState {
    /// The owned profile this process was started with, which decides what Devin may do unasked.
    profile: devin::Profile,
    /// The setting this process runs its thread's session in; none for the catalog process.
    mode: Option<&'static devin::Mode>,
    /// The session this process holds and the Devin mode it runs in, set by the reader as it reads Devin's answer confirming
    /// that mode (Node's `connection.mode`). Any other mode Devin announces for that session after the answer, in the order
    /// Devin sends them, is its own change; one it announced before is where the session was.
    confirmed: Mutex<Option<(String, String)>>,
    /// The mode request waiting on its answer: its ID, the session and the Devin mode asked for.
    asking: Mutex<Option<(i64, String, String)>>,
    /// Held while a prompt is queued and while the reader marks the process stopped, so no prompt is queued on a process
    /// stopped after the checks before it passed.
    running: Mutex<()>,
    /// Devin announced another mode than the one asked for, so this process was stopped.
    changed_mode: AtomicBool,
    /// The session is open on this process: settings applied, mode confirmed and the checks passed.
    opened: AtomicBool,
    /// A saved session is loading, and what it streams is its history, not new work.
    replaying: AtomicBool,
    /// The process has ended, or was stopped for changing its own mode.
    closed: AtomicBool,
    /// The skills this process listed, with the session it listed them for (Node's `Connection.skills`).
    skills: Mutex<Option<(String, HashSet<String>)>>,
    /// Wakes the sends waiting for the session to list its commands.
    skills_listed: Notify,
}

/// What a Devin process's reader does with one notification.
enum DevinFrame {
    Pass,
    /// History a loading session replays, which was shown when it was new.
    Skip,
    /// Devin announced a mode other than the one confirmed on this session.
    ChangedMode(String),
}

impl DevinProcessState {
    fn new(profile: devin::Profile, mode: Option<&'static devin::Mode>) -> Self {
        Self {
            profile,
            mode,
            confirmed: Mutex::new(None),
            asking: Mutex::new(None),
            running: Mutex::new(()),
            changed_mode: AtomicBool::new(false),
            opened: AtomicBool::new(false),
            replaying: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            skills: Mutex::new(None),
            skills_listed: Notify::new(),
        }
    }

    fn closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Marks the process stopped, and stopped for changing its own mode where it did, once no prompt is being queued on it.
    fn stop(&self, changed_mode: bool) {
        let _running = self.running.lock().unwrap();
        if changed_mode {
            self.changed_mode.store(true, Ordering::SeqCst);
        }
        self.closed.store(true, Ordering::SeqCst);
    }

    /// The reader's half of Node's `applyMode`, run as it reads an answer and before the request's caller sees it: the answer
    /// to the mode asked for confirms that mode where it says Devin runs in it, so every mode Devin announces after it, and
    /// none before, is held to it.
    fn answered(&self, id: i64, result: Option<&Value>) {
        let asked = self.asking.lock().unwrap().take_if(|(asked, _, _)| *asked == id);
        let Some((_, session, mode)) = asked else { return };
        let echoed = result.and_then(|result| devin::session_mode_config(result).ok()).and_then(|config| config.current);
        if echoed.as_deref() == Some(mode.as_str()) {
            *self.confirmed.lock().unwrap() = Some((session, mode));
        }
    }

    /// The session this process opened, once it is open.
    fn opened_session(&self) -> Option<String> {
        if !self.opened.load(Ordering::SeqCst) {
            return None;
        }
        self.confirmed.lock().unwrap().as_ref().map(|(session, _)| session.clone())
    }

    /// Node's `frame` for what it checks before anything is shown: the skills a session lists, a mode Devin changed by
    /// itself, and history a load replays.
    fn observe(&self, method: &str, params: &Value) -> DevinFrame {
        if method != "session/update" {
            return DevinFrame::Pass;
        }
        let session = params.get("sessionId").and_then(Value::as_str);
        let update = params.get("update");
        let kind = update.and_then(|update| update.get("sessionUpdate")).and_then(Value::as_str);
        if kind == Some("available_commands_update") {
            if let Some(session) = session {
                let names = devin::listed_skills(update.and_then(|update| update.get("availableCommands")));
                *self.skills.lock().unwrap() = Some((session.to_string(), names));
                self.skills_listed.notify_waiters();
            }
            return DevinFrame::Pass;
        }
        if kind == Some("current_mode_update") {
            let announced = update.and_then(|update| update.get("currentModeId")).and_then(Value::as_str);
            let confirmed = self.confirmed.lock().unwrap().clone();
            if let (Some((own, mode)), Some(session)) = (confirmed, session) {
                if own == session && announced != Some(mode.as_str()) {
                    return DevinFrame::ChangedMode(own);
                }
            }
        }
        if self.replaying.load(Ordering::SeqCst) {
            return DevinFrame::Skip;
        }
        DevinFrame::Pass
    }

    fn skills_of(&self, session: &str) -> Option<HashSet<String>> {
        self.skills.lock().unwrap().as_ref().filter(|(listed, _)| listed == session).map(|(_, names)| names.clone())
    }

    /// The skills the session listed, waiting up to `wait` for its list; a list for another session waits on.
    async fn listed_skills(&self, session: &str, wait: Duration) -> Option<HashSet<String>> {
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            let notified = self.skills_listed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(names) = self.skills_of(session) {
                return Some(names);
            }
            if self.closed() || tokio::time::timeout_at(deadline, notified).await.is_err() {
                return self.skills_of(session);
            }
        }
    }
}

/// What a Grok Build process tracks for background work (matching Node's `GrokBackgroundWork`):
/// top-level subagents and running background shell tasks whose live session must not be closed under them.
#[derive(Default)]
struct GrokBackgroundState {
    subagents: HashMap<String, GrokSubagent>,
    running_tasks: HashSet<String>,
}

struct GrokSubagent {
    waking: bool,
    superseded: bool,
}

impl GrokBackgroundState {
    fn holds(&self) -> bool {
        !self.subagents.is_empty() || !self.running_tasks.is_empty()
    }

    fn clear(&mut self) {
        self.subagents.clear();
        self.running_tasks.clear();
    }

    fn apply(&mut self, update: &Value) {
        let Some(kind) = update.get("sessionUpdate").and_then(Value::as_str) else {
            return;
        };
        fn valid_id(v: Option<&Value>) -> Option<&str> {
            v.and_then(Value::as_str)
                .filter(|id| !id.is_empty() && id.len() <= 512)
        }
        match kind {
            "subagent_spawned" => {
                if update.get("parent_subagent_id").is_some_and(|v| !v.is_null()) {
                    return;
                }
                if let Some(id) = valid_id(update.get("subagent_id")) {
                    if self.subagents.len() < MAX_SUBAGENTS {
                        self.subagents
                            .entry(id.to_string())
                            .or_insert(GrokSubagent { waking: false, superseded: false });
                    }
                }
            }
            "subagent_finished" => {
                if let Some(id) = valid_id(update.get("subagent_id")) {
                    if update.get("will_wake") == Some(&Value::Bool(true)) {
                        if let Some(entry) = self.subagents.get_mut(id) {
                            entry.waking = true;
                        }
                    } else {
                        self.subagents.remove(id);
                    }
                }
            }
            "turn_completed" => {
                let report = update
                    .get("prompt_id")
                    .and_then(Value::as_str)
                    .and_then(|id| id.strip_prefix("subagent-completed-"));
                self.subagents.retain(|id, entry| !(entry.waking && (Some(id.as_str()) == report || entry.superseded)));
            }
            "user_message_chunk" => {
                for entry in self.subagents.values_mut() {
                    if entry.waking {
                        entry.superseded = true;
                    }
                }
            }
            "background_tasks" => {
                if let Some(tasks) = update.get("tasks").and_then(Value::as_array) {
                    self.running_tasks.clear();
                    for task in tasks {
                        if task.get("status").and_then(Value::as_str) == Some("running") {
                            if let Some(id) = valid_id(task.get("task_id")) {
                                self.running_tasks.insert(id.to_string());
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

/// What a Grok Build process holds and confirms, matching Node's per-thread process model:
/// which session and mode are resident on this process, the in-flight `session/new` or `session/load`
/// waiting for its reply, whether Grok announced a mode change on its own, the latest `model_changed`
/// notification, and whether background work is still running.
struct GrokProcessState {
    thread_id: String,
    confirmed: Mutex<Option<(String, grok::Mode)>>,
    /// The `session/new` (`None` session ID) or `session/load` (`Some(sid)`) request waiting for its reply,
    /// populated before writing so the reader confirms the session in frame order and catches drift both before
    /// and immediately after the reply.
    asking: Mutex<Option<(i64, Option<String>, grok::Mode)>>,
    running: Mutex<()>,
    changed_mode: AtomicBool,
    closed: AtomicBool,
    model_selections: Mutex<HashMap<String, (String, Option<String>)>>,
    background: Mutex<GrokBackgroundState>,
}

enum GrokFrame {
    Pass,
    ChangedMode,
}

impl GrokProcessState {
    fn new(thread_id: String) -> Self {
        Self {
            thread_id,
            confirmed: Mutex::new(None),
            asking: Mutex::new(None),
            running: Mutex::new(()),
            changed_mode: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            model_selections: Mutex::new(HashMap::new()),
            background: Mutex::new(GrokBackgroundState::default()),
        }
    }

    fn closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn stop(&self, changed_mode: bool) {
        let _running = self.running.lock().unwrap();
        if changed_mode {
            self.changed_mode.store(true, Ordering::SeqCst);
        }
        self.closed.store(true, Ordering::SeqCst);
        *self.asking.lock().unwrap() = None;
        *self.confirmed.lock().unwrap() = None;
        self.background.lock().unwrap().clear();
    }

    /// The reader's half of Grok session confirmation: runs in frame order as soon as the reply to `session/new`
    /// or `session/load` arrives and before the next stdout line is read, so any `current_mode_update` emitted
    /// right after the reply is checked against the confirmed mode.
    fn answered(&self, id: i64, result: Option<&Value>) {
        let asked = self.asking.lock().unwrap().take_if(|(asked, _, _)| *asked == id);
        let Some((_, expected_sid, mode)) = asked else { return };
        let Some(result) = result else { return };
        let confirmed_sid = match expected_sid {
            None => grok::validate_session_new(result, mode).ok().map(|(sid, _)| sid),
            Some(sid) => grok::validate_session_load(result, &sid, mode).ok().map(|_| sid),
        };
        if let Some(sid) = confirmed_sid {
            *self.confirmed.lock().unwrap() = Some((sid, mode));
        }
    }

    fn clear_confirmed(&self) {
        *self.asking.lock().unwrap() = None;
        *self.confirmed.lock().unwrap() = None;
        self.background.lock().unwrap().clear();
    }

    fn confirmed_session(&self) -> Option<(String, grok::Mode)> {
        self.confirmed.lock().unwrap().clone()
    }

    fn selected_effort(&self, session_id: &str) -> Option<String> {
        self.model_selections
            .lock()
            .unwrap()
            .get(session_id)
            .and_then(|(_, effort)| effort.clone())
    }

    fn has_background_work(&self) -> bool {
        self.background.lock().unwrap().holds()
    }

    /// Reads one Grok notification before anything is shown: tracks `model_changed`, background work, and fails closed
    /// if Grok announces a mode other than the one confirmed (or being opened/loaded) on its session.
    fn observe(&self, method: &str, params: &Value) -> GrokFrame {
        let (method, params) = if let Some(stripped) = method.strip_prefix('_') {
            if let (Some(inner_method), Some(inner_params)) = (
                params.get("method").and_then(Value::as_str),
                params.get("params"),
            ) {
                (inner_method, inner_params)
            } else {
                (stripped, params)
            }
        } else {
            (method, params)
        };
        if !matches!(method, "session/update" | "x.ai/session/update" | "x.ai/session_notification") {
            return GrokFrame::Pass;
        }
        let session = params.get("sessionId").and_then(Value::as_str);
        let Some(update) = params.get("update") else {
            return GrokFrame::Pass;
        };
        let kind = update.get("sessionUpdate").and_then(Value::as_str);
        if kind == Some("model_changed") {
            if let (Some(session), Some(model_id)) = (session, update.get("model_id").and_then(Value::as_str)) {
                let effort = update.get("reasoning_effort").and_then(Value::as_str).map(ToString::to_string);
                self.model_selections
                    .lock()
                    .unwrap()
                    .insert(session.to_string(), (model_id.to_string(), effort));
            }
            return GrokFrame::Pass;
        }
        if kind == Some("current_mode_update") {
            let mode_matches = |expected: grok::Mode| {
                let mut saw_any = false;
                for key in ["currentModeId", "modeId", "mode"] {
                    if let Some(value) = update.get(key) {
                        saw_any = true;
                        if value.as_str() != Some(expected.native_id()) {
                            return false;
                        }
                    }
                }
                saw_any
            };
            let confirmed = self.confirmed.lock().unwrap().clone();
            if let (Some((own, mode)), Some(session)) = (confirmed, session) {
                if own == session && !mode_matches(mode) {
                    return GrokFrame::ChangedMode;
                }
            }
            let asking = self.asking.lock().unwrap().clone();
            if let Some((_, expected_sid, mode)) = asking {
                let matches_session = match (&expected_sid, session) {
                    (Some(expected), Some(actual)) => expected == actual,
                    (None, Some(_)) => true,
                    _ => false,
                };
                if matches_session && !mode_matches(mode) {
                    return GrokFrame::ChangedMode;
                }
            }
        }
        if matches!(
            kind,
            Some("subagent_spawned" | "subagent_finished" | "turn_completed" | "user_message_chunk" | "background_tasks")
        ) {
            let confirmed = self.confirmed.lock().unwrap().clone();
            let asking = self.asking.lock().unwrap().clone();
            let matches_confirmed = confirmed
                .as_ref()
                .zip(session)
                .is_some_and(|((own, _), actual)| own == actual);
            let matches_asking = asking
                .as_ref()
                .zip(session)
                .is_some_and(|((_, expected_sid, _), actual)| {
                    expected_sid.as_deref().is_none_or(|expected| expected == actual)
                });
            if matches_confirmed || matches_asking {
                self.background.lock().unwrap().apply(update);
            }
        }
        GrokFrame::Pass
    }
}

struct AcpProcess {
    stdin_tx: mpsc::UnboundedSender<String>,
    pending_outbound: PendingAcpMap,
    next_id: AtomicI64,
    /// Shared with the reader, which stops a Devin or Grok process that changed its own mode.
    child: Arc<Mutex<Option<Child>>>,
    /// The model, reasoning effort, `thought_level` config option ID, and session mode last seen or applied for each
    /// native session on this process instance, updated in wire order by the reader for Antigravity.
    session_state: Arc<Mutex<HashMap<String, AcpSessionState>>>,
    /// In-flight Antigravity session/mode/config RPCs whose responses the reader applies to `session_state` in wire order.
    antigravity_config_waiters: Arc<Mutex<HashMap<i64, AntigravityPendingConfig>>>,
    /// Whether this client said at `initialize` that it takes HTTP MCP servers (`acp_takes_http_servers`).
    http_tool_servers: Arc<AtomicBool>,
    /// A Devin process's profile, mode and what it has confirmed; none for the other flavours.
    devin: Option<Arc<DevinProcessState>>,
    /// The mode a Cursor thread's process was started in; none for a catalog process and for the other flavours.
    cursor_mode: Option<cursor::Mode>,
    /// A Grok Build thread process's confirmed session, mode and background work; none for catalog probes and other flavours.
    grok: Option<Arc<GrokProcessState>>,
    /// Set once the process's output has ended, or it was stopped: it answers nothing more.
    closed: Arc<AtomicBool>,
    /// A saved session is loading, and the conversation it streams is its history, not new work.
    replaying: Arc<AtomicBool>,
    /// The session a Cursor or Hermes thread's process has open, once its `session/new`, `session/load` or `session/resume` was answered.
    opened: Mutex<Option<String>>,
    /// This process's own number, which its reader passes with every frame it hands on (`thread_process`, `subagents`).
    number: u64,
}

impl AcpProcess {
    /// Starts the provider's client in `cwd`. A Devin process is started with the owned profile `devin` names, and only
    /// with one: Node's `--config <profile> acp`. Every Cursor process starts on Sotto's rules, written first, and a thread's
    /// in `cursor_mode`, by its flags ahead of `acp`, as Node's `startProcess` starts it.
    fn spawn(
        config: &AcpAdapterConfig,
        shared: Arc<AcpSharedState>,
        cwd: &Path,
        devin: Option<Arc<DevinProcessState>>,
        cursor_mode: Option<cursor::Mode>,
        grok: Option<Arc<GrokProcessState>>,
    ) -> Result<Arc<Self>, String> {
        let cursor_mode = cursor_mode.filter(|_| config.flavor == AcpFlavor::Cursor);
        if (config.flavor == AcpFlavor::Devin) != devin.is_some() {
            return Err(devin::PROFILE_UNCONFIRMED.into());
        }
        let launch = config.launch().ok_or_else(|| {
            format!(
                "Install {} and sign in before connecting this provider.",
                config.flavor.name()
            )
        })?;
        let mut cmd = Command::new(&launch.executable);
        // Node starts every Grok, Cursor and Antigravity process on its allow-listed environment, a test's fake included.
        match config.flavor {
            AcpFlavor::Grok => super::grok_side::session_environment(&mut cmd),
            AcpFlavor::Cursor => {
                // Sotto's rules and no others, before every Cursor process, as Node's `writeCursorConfig` writes them: what
                // a past process left there, such as a rule an answer saved, never outlives the next start (ADR-0128).
                let cfg_dir = config.data_directory.join("cursor").join("config");
                let servers: Vec<String> = shared.thread_tools.lock().unwrap().tool_names().into_iter().map(|(server, _)| server).collect();
                super::acp_side::write_cursor_config(&cfg_dir, &servers).map_err(|_| cursor::RULES_NOT_WRITTEN.to_string())?;
                super::acp_side::cursor_environment(&mut cmd, &cfg_dir);
            }
            AcpFlavor::Antigravity => {
                super::acp_side::antigravity_environment(&mut cmd, &config.data_directory);
            }
            // Node's `devinEnvironment`, the few variables a Devin process may see.
            AcpFlavor::Devin => devin::environment(&mut cmd),
            AcpFlavor::Hermes => {}
        }
        cmd.args(&launch.prefix_args);
        launch.apply_tokio(&mut cmd);
        cmd.args(&config.prefix_args).args(cursor_mode.map_or(&[][..], cursor::Mode::arguments)).args(&config.args);
        if let Some(state) = &devin {
            cmd.arg("--config").arg(&state.profile.path).arg("acp");
        }
        cmd.current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if config.use_cli_lookup && config.flavor == AcpFlavor::Hermes {
            let hermes_home = config.data_directory.join("hermes");
            let _ = fs::create_dir_all(&hermes_home);
            cmd.env("HERMES_HOME", hermes_home);
        }
        #[cfg(unix)]
        if config.flavor == AcpFlavor::Grok {
            cmd.process_group(0);
        }
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|_| {
            format!(
                "Could not start {}. Check its installation and try again.",
                config.flavor.name()
            )
        })?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| format!("{} stdin unavailable.", config.flavor.name()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| format!("{} stdout unavailable.", config.flavor.name()))?;

        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        let writer_devin = devin.clone();
        let writer_grok = grok.clone();
        tokio::spawn(async move {
            while let Some(line) = stdin_rx.recv().await {
                // Nothing more reaches a Devin or Grok process once the reader has seen it change its own mode:
                // a frame queued after that is dropped here, and the process's input closes.
                if writer_devin.as_deref().is_some_and(|state| state.changed_mode.load(Ordering::SeqCst))
                    || writer_grok.as_deref().is_some_and(|state| state.changed_mode.load(Ordering::SeqCst))
                {
                    break;
                }
                // One write per frame, so a frame is written whole after the check or not at all.
                let mut frame = line;
                frame.push('\n');
                if stdin.write_all(frame.as_bytes()).await.is_err() {
                    break;
                }
                let _ = stdin.flush().await;
            }
        });

        let pending_outbound: PendingAcpMap = Arc::new(Mutex::new(HashMap::new()));
        let reader_pending = Arc::clone(&pending_outbound);
        let reader_shared = Arc::clone(&shared);
        let reader_stdin = stdin_tx.clone();
        let http_tool_servers = Arc::new(AtomicBool::new(false));
        let reader_http = Arc::clone(&http_tool_servers);
        let child = Arc::new(Mutex::new(Some(child)));
        // Weak, so the reader never keeps a process alive that its owner let go of: dropping the process still kills it.
        let reader_child = Arc::downgrade(&child);
        let reader_devin = devin.clone();
        let reader_grok = grok.clone();
        let closed = Arc::new(AtomicBool::new(false));
        let reader_closed = Arc::clone(&closed);
        let replaying = Arc::new(AtomicBool::new(false));
        let reader_replaying = Arc::clone(&replaying);
        let session_state: Arc<Mutex<HashMap<String, AcpSessionState>>> = Arc::new(Mutex::new(HashMap::new()));
        let reader_session_state = Arc::clone(&session_state);
        let antigravity_config_waiters: Arc<Mutex<HashMap<i64, AntigravityPendingConfig>>> = Arc::new(Mutex::new(HashMap::new()));
        let reader_agy_waiters = Arc::clone(&antigravity_config_waiters);
        // Which process said what, for what only that process may say again: the subagents it reported.
        let process = NEXT_PROCESS.fetch_add(1, Ordering::Relaxed);

        tokio::spawn(async move {
            type DeferredReply = (oneshot::Sender<Result<Value, String>>, Result<Value, String>);
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            let mut deferred_replies: Vec<DeferredReply> = Vec::new();
            loop {
                // For Grok, deliver buffered RPC replies only once the reader buffer is completely drained,
                // so a `current_mode_update` arriving in the same stdout burst right behind `session/load`
                // or `session/new` — even if its trailing newline straddles the buffer boundary — is always
                // observed (and kills the process) before the caller resumes (`SBB-2987-L2`).
                if !deferred_replies.is_empty() && reader.buffer().is_empty() {
                    for (tx, reply) in deferred_replies.drain(..) {
                        let _ = tx.send(reply);
                    }
                }
                line.clear();
                let Ok(n) = reader.read_line(&mut line).await else {
                    break;
                };
                if n == 0 {
                    break;
                }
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
                        let agy_waiter = (reader_shared.flavor == AcpFlavor::Antigravity)
                            .then(|| reader_agy_waiters.lock().unwrap().remove(&id_num))
                            .flatten();
                        if let Some(tx) = reader_pending.lock().unwrap().remove(&id_num) {
                            if let Some(state) = reader_devin.as_deref() {
                                state.answered(id_num, val.get("result").filter(|_| val.get("error").is_none()));
                            }
                            if let Some(state) = reader_grok.as_deref() {
                                state.answered(id_num, val.get("result").filter(|_| val.get("error").is_none()));
                            }
                            let reply = if reader_shared.flavor == AcpFlavor::Hermes
                                && (val.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
                                    || val.get("method").is_some()
                                    || (val.get("error").is_some() && val.get("result").is_some()))
                            {
                                // Node's `frameSchema` requires `jsonrpc: "2.0"`, no `method`, and `result` xor `error`.
                                Err(hermes::UNREADABLE_REPLY.to_string())
                            } else if let Some(err) = val.get("error") {
                                // Devin's, Cursor's, Grok's, Antigravity's and Hermes's own error text is never shown (Node's
                                // `DevinRejected`, `CursorRejected`, `GrokRejected`, `AntigravityRejected` and `HermesRejected`).
                                let msg = if reader_devin.is_some() {
                                    devin::REJECTED.to_string()
                                } else if reader_shared.flavor == AcpFlavor::Cursor {
                                    cursor::REFUSED.to_string()
                                } else if reader_shared.flavor == AcpFlavor::Grok {
                                    grok::REJECTED.to_string()
                                } else if reader_shared.flavor == AcpFlavor::Antigravity {
                                    antigravity::REFUSED.to_string()
                                } else if reader_shared.flavor == AcpFlavor::Hermes {
                                    // Node's `frameSchema` (`hermesRpc.ts:141`) requires `{ code: number, message: string }`.
                                    match err.as_object() {
                                        Some(obj)
                                            if obj.get("message").and_then(Value::as_str).is_some()
                                                && obj.get("code").and_then(Value::as_i64) == Some(-32601) =>
                                        {
                                            hermes::METHOD_NOT_FOUND.to_string()
                                        }
                                        Some(obj)
                                            if obj.get("message").and_then(Value::as_str).is_some()
                                                && obj.get("code").and_then(Value::as_i64).is_some() =>
                                        {
                                            hermes::REFUSED.to_string()
                                        }
                                        _ => hermes::UNREADABLE_REPLY.to_string(),
                                    }
                                } else {
                                    err.get("message").and_then(Value::as_str).unwrap_or("ACP provider rejected request.").to_string()
                                };
                                Err(msg)
                            } else if let Some(result) = val.get("result") {
                                let result = result.clone();
                                if let Some(waiter) = agy_waiter {
                                    apply_antigravity_response_config(&reader_session_state, waiter, &result);
                                }
                                Ok(result)
                            } else if reader_shared.flavor == AcpFlavor::Hermes {
                                // Node's `frameSchema` requires `result` xor `error`; a frame missing both never confirms anything.
                                Err(hermes::UNREADABLE_REPLY.to_string())
                            } else {
                                let result = Value::Null;
                                if let Some(waiter) = agy_waiter {
                                    apply_antigravity_response_config(&reader_session_state, waiter, &result);
                                }
                                Ok(result)
                            };
                            if reader_grok.is_some() && !reader.buffer().is_empty() {
                                deferred_replies.push((tx, reply));
                            } else {
                                let _ = tx.send(reply);
                            }
                        }
                    }
                } else if has_method && has_id {
                    let method = val["method"].as_str().unwrap_or("");
                    let raw_id = val["id"].clone();
                    let params = val.get("params").cloned().unwrap_or(Value::Null);
                    let http = reader_http.load(Ordering::SeqCst);
                    reader_shared.handle_server_request(
                        process,
                        raw_id,
                        method,
                        params,
                        reader_stdin.clone(),
                        http,
                        reader_grok.as_deref(),
                    );
                } else if has_method {
                    let method = val["method"].as_str().unwrap_or("");
                    let params = val.get("params").cloned().unwrap_or(Value::Null);
                    if let Some(state) = reader_devin.as_deref() {
                        match state.observe(method, &params) {
                            DevinFrame::Pass => {}
                            DevinFrame::Skip => continue,
                            DevinFrame::ChangedMode(session) => {
                                // Node's `frame` throws `Devin changed the session mode.`, which closes the process and
                                // fails the turn it was running: nothing more runs under a mode the thread does not show.
                                // Killed first, before waiting on a prompt being queued, so a frame still being written
                                // goes to a process already being killed. Killed in place, not taken, so the stop that
                                // follows waits for it to exit before a new process loads the session; the process's own
                                // lock is only ever held for an instant. A prompt Devin read before its announcement
                                // reached Sotto is the same window Node has.
                                if let Some(child) = reader_child.upgrade() {
                                    if let Some(child) = child.lock().unwrap().as_mut() {
                                        let _ = child.start_kill();
                                    }
                                }
                                // Then marked, still before any wait, so from here nothing more is written to Devin and no
                                // prompt is queued, even while a prompt being queued holds the process.
                                state.changed_mode.store(true, Ordering::SeqCst);
                                state.stop(true);
                                if let Some(thread_id) = reader_shared.resolve_sotto_thread(&session) {
                                    reader_shared.lose_thread(&thread_id);
                                }
                                break;
                            }
                        }
                    }
                    if let Some(state) = reader_grok.as_deref() {
                        match state.observe(method, &params) {
                            GrokFrame::Pass => {}
                            GrokFrame::ChangedMode => {
                                // Fail closed if Grok announces a mode other than the confirmed one: mark stopped
                                // immediately so no queued prompt can write to stdin, withdraw only this process's
                                // cards, then terminate the entire process tree (Unix process group or Windows
                                // `taskkill /T` while the launcher is still alive) (ADR-0038).
                                state.changed_mode.store(true, Ordering::SeqCst);
                                state.stop(true);
                                reader_shared.lose_process_thread(&state.thread_id, process);
                                if let Some(child_arc) = reader_child.upgrade() {
                                    let alive_pid = {
                                        let mut guard = child_arc.lock().unwrap();
                                        guard.as_mut().and_then(|child| match child.try_wait() {
                                            Ok(Some(_)) => None,
                                            _ => child.id(),
                                        })
                                    };
                                    #[cfg(unix)]
                                    if let Some(pid) = alive_pid {
                                        signal_unix_process_group_kill(pid);
                                    }
                                    #[cfg(windows)]
                                    if let Some(pid) = alive_pid {
                                        taskkill_windows_tree(pid).await;
                                    }
                                    if let Some(child) = child_arc.lock().unwrap().as_mut() {
                                        let _ = child.start_kill();
                                    }
                                }
                                break;
                            }
                        }
                    }
                    // Keep Antigravity's live session mode and config in wire order as `agy` announces changes
                    // (Node's `liveUpdate` for `current_mode_update` and `config_option_update`). If a running
                    // turn drifts away from the session mode Sotto expects (`effective.session_mode(offers_auto)`),
                    // stop the process immediately so `agy` cannot act unasked under another mode (ADR-0004, N1).
                    if reader_shared.flavor == AcpFlavor::Antigravity && method == "session/update" {
                        if let Some((sid, observed_mode, offers_auto)) =
                            observe_antigravity_update(&reader_session_state, &params)
                        {
                            if let Some(sotto_tid) = reader_shared.own_thread(process, &sid) {
                                let running = reader_shared.active_turns.lock().unwrap().contains_key(&sotto_tid);
                                if running {
                                    let effective = reader_shared.effective_antigravity_mode(&sotto_tid);
                                    let expected = effective.session_mode(offers_auto);
                                    if observed_mode != expected {
                                        let cancel = json!({
                                            "jsonrpc": "2.0",
                                            "method": "session/cancel",
                                            "params": { "sessionId": sid },
                                        });
                                        if let Ok(encoded) = serde_json::to_string(&cancel) {
                                            let _ = reader_stdin.send(encoded);
                                        }
                                        if let Some(child_arc) = reader_child.upgrade() {
                                            if let Some(child) = child_arc.lock().unwrap().as_mut() {
                                                let _ = child.start_kill();
                                            }
                                        }
                                        reader_shared.lose_process_thread(&sotto_tid, process);
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    // A loading session's history was shown when it was new; the skills it lists are still read.
                    if reader_replaying.load(Ordering::SeqCst)
                        && matches!(method, "session/update" | "_x.ai/session/update")
                        && params.pointer("/update/sessionUpdate").and_then(Value::as_str) != Some("available_commands_update")
                    {
                        continue;
                    }
                    reader_shared.handle_notification(process, method, params);
                }
            }
            reader_closed.store(true, Ordering::SeqCst);
            // An ended process can take no answer, so what it asked is withdrawn and holds no thread, as Node's `processLost`
            // withdraws it.
            reader_shared.withdraw_requests(|request| request.process == process);
            // An ended process's subagents ended with it.
            reader_shared.subagents.lock().unwrap().retain(|(owner, _), _| *owner != process);
            // Marked stopped before what waits is answered, so a prompt queued before the mark is answered here and none
            // is queued after it.
            if let Some(state) = reader_devin.as_deref() {
                state.stop(false);
                state.skills_listed.notify_waiters();
            }
            if let Some(state) = reader_grok.as_deref() {
                state.stop(false);
            }

            let mode_drift_err = if reader_grok.as_deref().is_some_and(|s| s.changed_mode.load(Ordering::SeqCst)) {
                Some(grok::MODE_CHANGED.to_string())
            } else {
                None
            };
            for (tx, reply) in deferred_replies.drain(..) {
                let _ = tx.send(match &mode_drift_err {
                    Some(err) => Err(err.clone()),
                    None => reply,
                });
            }

            reader_agy_waiters.lock().unwrap().clear();
            let drained: Vec<_> = reader_pending.lock().unwrap().drain().collect();
            for (_, tx) in drained {
                let _ = tx.send(Err("ACP process exited before answering.".into()));
            }
        });

        Ok(Arc::new(Self {
            stdin_tx,
            pending_outbound,
            next_id: AtomicI64::new(1),
            child,
            session_state,
            antigravity_config_waiters,
            http_tool_servers,
            devin,
            cursor_mode,
            grok,
            closed,
            replaying,
            opened: Mutex::new(None),
            number: process,
        }))
    }

    /// Whether the process has ended or was stopped.
    fn closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// The session this process has open, once it has one.
    fn opened_session(&self) -> Option<String> {
        self.opened.lock().unwrap().clone()
    }

    fn record_session_config(&self, session_id: &str, value: &Value) {
        record_session_config_in(&self.session_state, session_id, value);
    }

    async fn call_antigravity_config(
        &self,
        method: &str,
        params: Value,
        timeout_ms: u64,
        waiter: AntigravityPendingConfig,
    ) -> Result<Value, String> {
        let mut waiter = Some(waiter);
        self.call_noting(method, params, timeout_ms, |id| {
            if let Some(waiter) = waiter.take() {
                self.antigravity_config_waiters.lock().unwrap().insert(id, waiter);
            }
        })
        .await
    }

    async fn call(&self, method: &str, params: Value, timeout_ms: u64) -> Result<Value, String> {
        self.call_noting(method, params, timeout_ms, |_| {}).await
    }

    /// `call`, telling `sending` the request's ID before the request goes, so the reader knows it when the answer comes.
    async fn call_noting(&self, method: &str, params: Value, timeout_ms: u64, sending: impl FnOnce(i64)) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending_outbound.lock().unwrap().insert(id, tx);
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let encoded = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        sending(id);
        if self.stdin_tx.send(encoded).is_err() {
            self.pending_outbound.lock().unwrap().remove(&id);
            self.antigravity_config_waiters.lock().unwrap().remove(&id);
            return Err("ACP process is not running.".into());
        }
        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => {
                self.antigravity_config_waiters.lock().unwrap().remove(&id);
                Err("ACP process closed before answering.".into())
            }
            Err(_) => {
                self.pending_outbound.lock().unwrap().remove(&id);
                self.antigravity_config_waiters.lock().unwrap().remove(&id);
                Err(format!("timeout:{method}"))
            }
        }
    }

    /// Sends a long-running RPC (`session/prompt`) whose completion arrives asynchronously when the
    /// turn finishes, returning the receiver so a background task can emit `TurnCompleted`.
    fn send_async_call(&self, method: &str, params: Value) -> Result<oneshot::Receiver<Result<Value, String>>, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            // A process that has ended or was stopped takes no request with no deadline. Refused under the hold the reader
            // answers every waiting request by once it has marked the process closed, so a turn never waits on a process
            // that will not answer it.
            let mut pending = self.pending_outbound.lock().unwrap();
            if self.closed() {
                return Err(PROCESS_ENDED.into());
            }
            pending.insert(id, tx);
        }
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let encoded = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        if self.stdin_tx.send(encoded).is_err() {
            self.pending_outbound.lock().unwrap().remove(&id);
            return Err(PROCESS_ENDED.into());
        }
        Ok(rx)
    }

    async fn initialize(&self, flavor: AcpFlavor, timeout_ms: u64) -> Result<Value, String> {
        self.initialize_with_forms(flavor, timeout_ms, true).await
    }

    async fn initialize_with_forms(&self, flavor: AcpFlavor, timeout_ms: u64, forms: bool) -> Result<Value, String> {
        let mut caps = json!({
            "fs": { "readTextFile": false, "writeTextFile": false },
            "terminal": false,
        });
        if flavor == AcpFlavor::Cursor {
            // `subagents`, as Node's `handshake` says it: Cursor then holds a turn's prompt open while a subagent it moved to
            // the background still runs, so the thread is working until that subagent ends (#2631).
            caps.as_object_mut()
                .unwrap()
                .insert("_meta".into(), json!({ "parameterizedModelPicker": true, "subagents": true }));
        } else if flavor == AcpFlavor::Antigravity && forms {
            caps.as_object_mut()
                .unwrap()
                .insert("elicitation".into(), json!({ "form": {} }));
        }

        let res = self
            .call(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientInfo": {
                        "name": "sotto",
                        "version": env!("CARGO_PKG_VERSION"),
                    },
                    "clientCapabilities": caps,
                }),
                timeout_ms,
            )
            .await?;

        if flavor == AcpFlavor::Grok {
            grok::validate_initialize(&res)?;
            let auth = self
                .call(
                    "authenticate",
                    json!({ "methodId": "cached_token", "_meta": { "headless": true } }),
                    timeout_ms,
                )
                .await
                .map_err(|err| if err == grok::REJECTED { grok::SIGNED_OUT.to_string() } else { err })?;
            if !auth.is_object() {
                return Err(grok::INVALID_RESPONSE.into());
            }
        } else if flavor == AcpFlavor::Antigravity {
            if res.get("protocolVersion").and_then(Value::as_i64) != Some(1) {
                return Err(antigravity::CONNECT_FAILED.into());
            }
            // Headless hosts always sign in to Antigravity via the Google account (ADR-0212); ambient GEMINI_API_KEY
            // is stripped by `antigravity_environment`.
            self.call("authenticate", json!({ "methodId": "oauth-personal" }), timeout_ms)
                .await?;
        } else if flavor == AcpFlavor::Hermes
            && res.get("protocolVersion").and_then(Value::as_i64) != Some(hermes::ACP_VERSION)
        {
            return Err(hermes::UNSUPPORTED_PROTOCOL.into());
        }
        Ok(res)
    }

    async fn shutdown(&self) {
        if let Some(state) = &self.devin {
            state.stop(false);
        }
        if let Some(state) = &self.grok {
            state.stop(false);
        }
        self.closed.store(true, Ordering::SeqCst);
        let child = self.child.lock().unwrap().take();
        if let Some(mut c) = child {
            if self.grok.is_some() {
                kill_grok_child_tree(&mut c).await;
            } else {
                let _ = c.kill().await;
            }
        }
    }
}

#[cfg(unix)]
fn signal_unix_process_group_kill(pid: u32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    const SIGKILL: i32 = 9;
    if let Ok(pgid) = i32::try_from(pid) {
        if pgid > 0 {
            // SAFETY: `pgid > 0` targets only the Grok child's own process group (`process_group(0)`).
            unsafe {
                kill(-pgid, SIGKILL);
            }
        }
    }
}

#[cfg(windows)]
async fn taskkill_windows_tree(pid: u32) {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut cmd = Command::new("taskkill");
    cmd.args(["/T", "/F", "/PID", &pid.to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let _ = tokio::time::timeout(Duration::from_secs(5), cmd.status()).await;
}

/// Terminates a Grok child and its entire process tree: on Unix via `kill(-pgid, SIGKILL)`,
/// and on Windows by awaiting `taskkill /T /F /PID` while the launcher is still alive before
/// falling back to `child.kill()` (ADR-0038).
async fn kill_grok_child_tree(child: &mut Child) {
    let alive_pid = match child.try_wait() {
        Ok(Some(_)) => None,
        _ => child.id(),
    };
    #[cfg(unix)]
    if let Some(pid) = alive_pid {
        signal_unix_process_group_kill(pid);
    }
    #[cfg(windows)]
    if let Some(pid) = alive_pid {
        taskkill_windows_tree(pid).await;
    }
    let _ = child.kill().await;
}

/// Records `configOptions` and `modes` from a session response or `config_option_update` into `session_state`.
fn record_session_config_in(
    session_state: &Mutex<HashMap<String, AcpSessionState>>,
    session_id: &str,
    value: &Value,
) {
    let options = value.get("configOptions").and_then(Value::as_array);
    let modes = value.get("modes").and_then(Value::as_object);
    if options.is_none() && modes.is_none() {
        return;
    }
    let mut map = session_state.lock().unwrap();
    let state = map.entry(session_id.to_string()).or_default();
    let mut mode_from_option = false;
    if let Some(options) = options {
        let model_opt = options
            .iter()
            .find(|entry| entry.get("id").and_then(Value::as_str) == Some("model"));
        let model_changed = model_opt
            .and_then(|entry| entry.get("currentValue"))
            .and_then(Value::as_str)
            .is_some_and(|model| {
                let changed = state.model.as_deref() != Some(model);
                state.model = Some(model.to_string());
                changed
            });
        if let Some((id, _, current)) = super::acp_side::parse_thought_level_option(options) {
            state.effort_option = Some(id);
            state.effort = current;
        } else if let Some(prev_id) = state.effort_option.as_deref() {
            if let Some(current) = options
                .iter()
                .find(|entry| entry.get("id").and_then(Value::as_str) == Some(prev_id))
                .and_then(|entry| entry.get("currentValue"))
                .and_then(Value::as_str)
            {
                state.effort = Some(current.to_string());
            } else if model_changed || model_opt.is_some() {
                state.effort_option = None;
                state.effort = None;
            }
        }
        if let Some(mode_opt) = options
            .iter()
            .find(|entry| entry.get("id").and_then(Value::as_str) == Some("mode"))
        {
            state.mode_is_option = true;
            if let Some(current) = mode_opt
                .get("currentValue")
                .and_then(Value::as_str)
                .filter(|mode| !mode.is_empty())
            {
                state.mode = Some(current.to_string());
                mode_from_option = true;
            }
        } else if modes.is_some() {
            state.mode_is_option = false;
        }
    }
    if antigravity::offers_auto(value) {
        state.offers_auto = true;
    }
    if !mode_from_option {
        if let Some(current) = modes
            .and_then(|modes| modes.get("currentModeId"))
            .and_then(Value::as_str)
            .filter(|mode| !mode.is_empty())
        {
            state.mode = Some(current.to_string());
        }
    }
}

/// Applies the config/mode carried by an Antigravity RPC response inside the reader loop so responses and
/// subsequent `session/update` notifications are always reflected in `session_state` in wire order.
fn apply_antigravity_response_config(
    session_state: &Mutex<HashMap<String, AcpSessionState>>,
    waiter: AntigravityPendingConfig,
    result: &Value,
) {
    match waiter {
        AntigravityPendingConfig::NewSession => {
            if let Some(sid) = result.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                record_session_config_in(session_state, sid, result);
            }
        }
        AntigravityPendingConfig::SessionConfig(session_id) => {
            record_session_config_in(session_state, &session_id, result);
        }
        AntigravityPendingConfig::SetMode { session_id, mode } => {
            if result.get("configOptions").is_some() || result.get("modes").is_some() {
                record_session_config_in(session_state, &session_id, result);
            } else {
                session_state.lock().unwrap().entry(session_id).or_default().mode = Some(mode);
            }
        }
    }
}

/// Applies Antigravity's `current_mode_update` and `config_option_update` notifications in wire order,
/// returning `(session_id, mode, offers_auto)` whenever the notification carries a session mode.
fn observe_antigravity_update(
    session_state: &Mutex<HashMap<String, AcpSessionState>>,
    params: &Value,
) -> Option<(String, String, bool)> {
    let session_id = params.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    let update = params.get("update")?;
    match update.get("sessionUpdate").and_then(Value::as_str) {
        Some("current_mode_update") => {
            let mode = update.get("currentModeId").and_then(Value::as_str).filter(|m| !m.is_empty())?;
            let mut map = session_state.lock().unwrap();
            let entry = map.entry(session_id.to_string()).or_default();
            entry.mode = Some(mode.to_string());
            Some((session_id.to_string(), mode.to_string(), entry.offers_auto))
        }
        Some("config_option_update") => {
            record_session_config_in(session_state, session_id, update);
            let map = session_state.lock().unwrap();
            let entry = map.get(session_id)?;
            let mode = entry.mode.clone()?;
            Some((session_id.to_string(), mode, entry.offers_auto))
        }
        _ => None,
    }
}

/// Sends a one-time `selected` permission outcome to Antigravity; returns `true` if queued on stdin.
fn send_antigravity_permission_selection(
    stdin_tx: &mpsc::UnboundedSender<String>,
    raw_id: &Value,
    option_id: &str,
) -> bool {
    let reply = json!({
        "jsonrpc": "2.0",
        "id": raw_id,
        "result": { "outcome": { "outcome": "selected", "optionId": option_id } },
    });
    serde_json::to_string(&reply).is_ok_and(|encoded| stdin_tx.send(encoded).is_ok())
}

#[derive(Debug, Clone)]
pub(crate) struct AcpThreadRecord {
    session_id: String,
    cwd: String,
    model_id: Option<String>,
    reasoning_effort: Option<String>,
    /// Devin's `providerMode`: the setting the thread's session was last opened in, or chosen for it while idle. Node reads
    /// a missing or unknown one as Ask first (`devin::mode_of`).
    provider_mode: Option<String>,
    /// Cursor's `runtimeMode`: the mode the thread's process was last started in, or chosen for it while idle, always one
    /// Cursor has (`cursor::Mode`), so Node's schema, which allows no other, reads the record. None for the others.
    runtime_mode: Option<cursor::Mode>,
    /// Grok Build's `runtimeMode`, kept optional when absent on disk so a Node store without one round-trips untouched
    /// (ADR-0214); an absent mode runs as Ask for approval (`grok::Mode::Ask`).
    grok_mode: Option<grok::Mode>,
    /// Grok Build's `pendingRuntimeMode`, persisted before closing/reloading a session and cleared only once `session/load`
    /// confirms the new mode (matching Node's `grok.ts`). Blocks sends until confirmed.
    grok_pending_mode: Option<grok::Mode>,
    /// Grok Build's `settingsConfirmed`, preserved as read and updated when settings are confirmed or a mode change begins.
    grok_settings_confirmed: Option<bool>,
    /// Antigravity's `runtimeMode`: the permission mode the thread runs in, always one Antigravity has
    /// (`antigravity::Mode`), so Node's schema reads the record. None for the others.
    antigravity_mode: Option<antigravity::Mode>,
    /// The whole record as Node wrote it (`projectId`, `title`, `createdAt`, `origins` and the rest), which a save
    /// writes back with the fields above set, so a rollback to Node finds its record whole (ADR-0214).
    extra: Map<String, Value>,
}

impl AcpThreadRecord {
    /// A record as Node's `*-threads.json` holds it, under this provider's own session ID field; none without one.
    pub(crate) fn parse(flavor: AcpFlavor, value: &Value) -> Option<Self> {
        let obj = value.as_object()?;
        let session_id = obj.get(flavor.session_id_field())?.as_str()?.to_string();
        let text = |key: &str| obj.get(key).and_then(Value::as_str).map(ToString::to_string);
        Some(Self {
            session_id,
            cwd: text("cwd").unwrap_or_default(),
            model_id: text("modelId"),
            reasoning_effort: text("reasoningEffort"),
            provider_mode: text("providerMode").filter(|_| flavor == AcpFlavor::Devin),
            // Node's schema reads a missing one as Ask for approval.
            runtime_mode: (flavor == AcpFlavor::Cursor).then(|| cursor::Mode::of(text("runtimeMode").as_deref())),
            grok_mode: (flavor == AcpFlavor::Grok)
                .then(|| text("runtimeMode").map(|mode| grok::Mode::of(Some(&mode))))
                .flatten(),
            grok_pending_mode: (flavor == AcpFlavor::Grok)
                .then(|| text("pendingRuntimeMode").map(|mode| grok::Mode::of(Some(&mode))))
                .flatten(),
            grok_settings_confirmed: (flavor == AcpFlavor::Grok)
                .then(|| obj.get("settingsConfirmed").and_then(Value::as_bool))
                .flatten(),
            antigravity_mode: (flavor == AcpFlavor::Antigravity).then(|| antigravity::Mode::of(text("runtimeMode").as_deref())),
            extra: obj.clone(),
        })
    }

    /// The record for a session this host just made for `req`'s thread. It carries what Node's schema for the store
    /// requires, so Node reads it after a rollback (ADR-0214); the model is the one the thread asked for, which Node
    /// confirms again when it next loads the session.
    pub(crate) fn created(flavor: AcpFlavor, data_directory: &std::path::Path, req: &SendMessageRequest, session_id: String) -> Self {
        Self::created_from(flavor, req, session_id, |defaults| {
            crate::providers::node_record_fields(&data_directory.join(flavor.threads_file()), &req.thread_id, &req.record_seed, defaults)
        })
    }

    /// `created`, starting from `entry` rather than the thread's entry on disk: the one a refused send still owes it.
    fn created_over(flavor: AcpFlavor, entry: Option<&Value>, req: &SendMessageRequest, session_id: String) -> Self {
        Self::created_from(flavor, req, session_id, |defaults| crate::providers::node_record_fields_over(entry, &req.record_seed, defaults))
    }

    fn created_from(
        flavor: AcpFlavor,
        req: &SendMessageRequest,
        session_id: String,
        fields: impl FnOnce(&[(&str, Value)]) -> Map<String, Value>,
    ) -> Self {
        let requested_model = req
            .model_id
            .as_deref()
            .map(|m| {
                crate::workspace::parse_public_provider_entity_id(m)
                    .map(|(_, _, raw)| raw.to_string())
                    .unwrap_or_else(|| m.to_string())
            })
            .unwrap_or_default();
        let extra = fields(&flavor.node_record_defaults(requested_model, req.runtime_mode.as_deref()));
        // The setting the session is opened in, set over whatever an earlier record on disk said: the session runs in it.
        let provider_mode = (flavor == AcpFlavor::Devin).then(|| devin::mode_of(req.provider_mode.as_deref()).id.to_string());
        // Cursor's the same: the mode its process starts in, written over an earlier record's.
        let runtime_mode = (flavor == AcpFlavor::Cursor).then(|| cursor::Mode::of(req.runtime_mode.as_deref()));
        // Grok's the same: the mode its session starts in, with settingsConfirmed false until confirmed.
        let grok_mode = (flavor == AcpFlavor::Grok).then(|| grok::Mode::of(req.runtime_mode.as_deref()));
        let grok_settings_confirmed = (flavor == AcpFlavor::Grok).then_some(false);
        // Antigravity's the same: the mode its session runs in, written over an earlier record's.
        let antigravity_mode = (flavor == AcpFlavor::Antigravity).then(|| antigravity::Mode::of(req.runtime_mode.as_deref()));
        Self {
            session_id,
            cwd: req.cwd.clone(),
            model_id: None,
            reasoning_effort: None,
            provider_mode,
            runtime_mode,
            grok_mode,
            grok_pending_mode: None,
            grok_settings_confirmed,
            antigravity_mode,
            extra,
        }
    }

    pub(crate) fn encode(&self, flavor: AcpFlavor) -> Value {
        let mut entry = self.extra.clone();
        entry.insert(flavor.session_id_field().into(), Value::String(self.session_id.clone()));
        entry.insert("cwd".into(), Value::String(self.cwd.clone()));
        if let Some(model_id) = &self.model_id {
            entry.insert("modelId".into(), Value::String(model_id.clone()));
        }
        if let Some(effort) = &self.reasoning_effort {
            entry.insert("reasoningEffort".into(), Value::String(effort.clone()));
        }
        if let Some(mode) = self.provider_mode.as_ref().filter(|_| flavor == AcpFlavor::Devin) {
            entry.insert("providerMode".into(), Value::String(mode.clone()));
        }
        if let Some(mode) = self.runtime_mode.filter(|_| flavor == AcpFlavor::Cursor) {
            entry.insert("runtimeMode".into(), Value::String(mode.id().into()));
        }
        if flavor == AcpFlavor::Grok {
            if let Some(mode) = self.grok_mode {
                entry.insert("runtimeMode".into(), Value::String(mode.id().into()));
            }
            match self.grok_pending_mode {
                Some(mode) => {
                    entry.insert("pendingRuntimeMode".into(), Value::String(mode.id().into()));
                }
                None => {
                    entry.remove("pendingRuntimeMode");
                }
            }
            if let Some(confirmed) = self.grok_settings_confirmed {
                entry.insert("settingsConfirmed".into(), Value::Bool(confirmed));
            }
        }
        if let Some(mode) = self.antigravity_mode.filter(|_| flavor == AcpFlavor::Antigravity) {
            entry.insert("runtimeMode".into(), Value::String(mode.id().into()));
        }
        Value::Object(entry)
    }
}

struct AcpStreamingMessage {
    msg_id: String,
    text: String,
}

struct AcpSharedState {
    flavor: AcpFlavor,
    data_directory: PathBuf,
    events_tx: Mutex<Option<mpsc::UnboundedSender<ProviderEvent>>>,
    status: Mutex<AgentProviderStatus>,
    models: Mutex<Vec<AgentModel>>,
    /// Raw model ID -> `thought_level` config option ID discovered from the provider catalog (Cursor's per-model effort option).
    effort_options: Mutex<HashMap<String, String>>,
    client_update: Mutex<Option<ClientUpdateRow>>,
    /// Sotto thread ID -> native ACP session ID.
    records: Mutex<HashMap<String, AcpThreadRecord>>,
    /// Native ACP session ID -> Sotto thread ID.
    native_to_sotto: Mutex<HashMap<String, String>>,
    /// Sotto thread ID -> active turn ID + activity JSON.
    active_turns: Mutex<HashMap<String, (String, Value)>>,
    /// Sotto thread ID -> currently streaming assistant message.
    streaming_msg: Mutex<HashMap<String, AcpStreamingMessage>>,
    /// Pending inbound requests (permission / question / elicitation).
    pending_requests: Mutex<HashMap<String, InboundAcpRequest>>,
    /// Latest skill/command list emitted by any session via `available_commands_update`.
    commands: Mutex<Option<Vec<Value>>>,
    /// Per-thread skill/command list emitted via `available_commands_update`.
    thread_commands: Mutex<HashMap<String, Vec<Value>>>,
    /// The host's scoped tool servers, handed over once before any thread starts.
    thread_tools: Mutex<ThreadTools>,
    /// Devin, Cursor, Grok, Antigravity and Hermes threads whose send is opening, checking or dispatching, which no
    /// permission change may cut under (Node's `loading` and `dispatching`), or whose permission mode is changing.
    sending: Mutex<HashSet<String>>,
    /// Narrowed effective Antigravity mode for a thread whose `send_antigravity` is opening/resuming/applying settings,
    /// so a permission request arriving during `session/resume` of a saved-Full/shown-Ask thread never auto-approves.
    sending_mode: Mutex<HashMap<String, antigravity::Mode>>,
    /// Threads whose first session is made but not yet confirmed and saved: kept in `records` for this host, never
    /// saved by another thread's save, so a start that fails leaves nothing on disk.
    provisional: Mutex<HashSet<String>>,
    /// Devin threads whose entry on disk a refused first send could not put back as it was: the entry each should have
    /// (none for `None`), which the next save that writes puts back, so a whole-file save never drops a Node record this
    /// host could read only as the refused send left it.
    put_backs: Mutex<HashMap<String, Option<Value>>>,
    /// The provider's saved threads, or the thread bindings beside them, could not be read, so `records` holds nothing.
    /// Every send and settings change is refused until they read again (`store_readable`); nothing is saved meanwhile.
    store_unreadable: AtomicBool,
    /// Each running Cursor subagent's own session, under the process that reported it, and the thread whose session
    /// started it, as Cursor announces them to a client that takes `subagents` (Node's `CursorSubagents`, one per
    /// process): what one asks on its own session, on that process, is that thread's to answer. Another process reporting
    /// the same session ID is another subagent.
    subagents: Mutex<HashMap<(u64, String), String>>,
    /// The number of the process each thread's own session runs on (`AcpProcess::number`), so a frame naming a thread's
    /// session is taken as the thread's only from that process.
    thread_process: Mutex<HashMap<String, u64>>,
    /// A test's hold on the next caller of `store_readable`, once it has read the store again and before it takes the
    /// records.
    #[cfg(test)]
    read_again_hold: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

/// More running Cursor subagents on one process than this are not tracked, and what they ask is not shown, as Node's
/// `MAX_TRACKED`.
const MAX_SUBAGENTS: usize = 256;

/// Each started process's own number, which `subagents` keys what it reported by.
static NEXT_PROCESS: AtomicU64 = AtomicU64::new(1);

impl AcpSharedState {
    fn new(flavor: AcpFlavor, data_directory: PathBuf) -> Self {
        let (records, readable) = match read_acp_records(&data_directory, flavor) {
            Ok(records) => (records, true),
            Err(_) => (HashMap::new(), false),
        };
        let mut native_to_sotto = HashMap::new();
        for (sotto_id, rec) in &records {
            native_to_sotto.insert(rec.session_id.clone(), sotto_id.clone());
        }
        Self {
            flavor,
            data_directory,
            events_tx: Mutex::new(None),
            status: Mutex::new(AgentProviderStatus {
                id: flavor.id().into(),
                name: flavor.name().into(),
                connection: "disconnected".into(),
                version: String::new(),
                capabilities: acp_capabilities(),
                error: None,
            }),
            models: Mutex::new(Vec::new()),
            effort_options: Mutex::new(HashMap::new()),
            client_update: Mutex::new(None),
            records: Mutex::new(records),
            native_to_sotto: Mutex::new(native_to_sotto),
            active_turns: Mutex::new(HashMap::new()),
            streaming_msg: Mutex::new(HashMap::new()),
            pending_requests: Mutex::new(HashMap::new()),
            commands: Mutex::new(None),
            thread_commands: Mutex::new(HashMap::new()),
            thread_tools: Mutex::new(ThreadTools::default()),
            sending: Mutex::new(HashSet::new()),
            sending_mode: Mutex::new(HashMap::new()),
            provisional: Mutex::new(HashSet::new()),
            put_backs: Mutex::new(HashMap::new()),
            store_unreadable: AtomicBool::new(!readable),
            subagents: Mutex::new(HashMap::new()),
            thread_process: Mutex::new(HashMap::new()),
            #[cfg(test)]
            read_again_hold: Mutex::new(None),
        }
    }

    /// A Cursor subagent started or ended on a session this host knows, the thread's own or a running subagent's: one
    /// started is tracked under that thread until its own ending. Says whether `update` was one of these.
    fn subagent_changed(&self, process: u64, native_sid: &str, update: &Value) -> bool {
        let kind = update.get("sessionUpdate").and_then(Value::as_str);
        if self.flavor != AcpFlavor::Cursor || !matches!(kind, Some("subagent_spawned" | "subagent_state_update")) {
            return false;
        }
        let Some(child) = update.get("subagentSessionId").and_then(Value::as_str).filter(|child| !child.is_empty() && child.len() <= 512) else {
            return true;
        };
        let owner = self.own_thread(process, native_sid).or_else(|| self.subagent_owner(process, native_sid));
        let mut subagents = self.subagents.lock().unwrap();
        let key = (process, child.to_string());
        if kind == Some("subagent_spawned") {
            let tracked = subagents.keys().filter(|(reported_by, _)| *reported_by == process).count();
            if let Some(owner) = owner.filter(|_| tracked < MAX_SUBAGENTS) {
                subagents.entry(key).or_insert(owner);
            }
        } else if matches!(update.get("state").and_then(Value::as_str), Some("completed" | "failed" | "cancelled" | "disconnected")) {
            subagents.remove(&key);
        }
        true
    }

    /// The thread whose own session `native_sid` is, where that session runs on `process`, the one that reported it: a
    /// subagent's session ID is only its process's, and can be another thread's own on another process.
    fn own_thread(&self, process: u64, native_sid: &str) -> Option<String> {
        self.resolve_sotto_thread(native_sid).filter(|thread| self.thread_process.lock().unwrap().get(thread) == Some(&process))
    }

    /// The thread whose session started the running subagent `process` reported under `native_sid`.
    fn subagent_owner(&self, process: u64, native_sid: &str) -> Option<String> {
        self.subagents.lock().unwrap().get(&(process, native_sid.to_string())).cloned()
    }


    /// Whether this host holds every thread the provider's saved threads file has. A store that could not be read is
    /// read again here, with its bindings, in one step; once both read, what they hold replaces the threads in memory,
    /// which are none, as nothing could send or change a thread meanwhile. While either still can't be read, a change or a
    /// send for any thread could report success for a thread this host never loaded, so none is made.
    fn store_readable(&self) -> bool {
        if !self.store_unreadable.load(Ordering::SeqCst) {
            return true;
        }
        #[cfg(test)]
        {
            let hold = self.read_again_hold.lock().unwrap().take();
            if let Some(hold) = hold {
                hold();
            }
        }
        // Read, moved aside if malformed, and put in place under the records lock, so no other caller's read, save or
        // forgotten thread comes in between: a second reader never moves aside a store the first has saved since.
        let mut records = self.records.lock().unwrap();
        // Another caller read the store again first and may have saved since: what this host holds now is newer.
        if !self.store_unreadable.load(Ordering::SeqCst) {
            return true;
        }
        let Ok(loaded) = read_acp_records(&self.data_directory, self.flavor) else {
            return false;
        };
        *self.native_to_sotto.lock().unwrap() = loaded.iter().map(|(thread, record)| (record.session_id.clone(), thread.clone())).collect();
        *records = loaded;
        // Cleared under the records lock, so no send reads the threads before they are in place.
        self.store_unreadable.store(false, Ordering::SeqCst);
        true
    }

    /// A thread whose process stopped under it, as Node's `lost` settles it: its requests can no longer be answered and
    /// its turn failed.
    fn lose_thread(&self, sotto_tid: &str) {
        self.withdraw_requests(|request| request.sotto_thread_id == sotto_tid);
        self.finish_turn(sotto_tid, "error");
    }

    /// Scoped variant for a specific process (ADR-0038): withdraws only requests belonging to `process` and fails
    /// `sotto_tid`'s active turn only if `process` currently owns `sotto_tid`.
    fn lose_process_thread(&self, sotto_tid: &str, process: u64) {
        self.withdraw_requests(|request| request.process == process);
        if self.thread_process.lock().unwrap().get(sotto_tid).copied() == Some(process) {
            self.finish_turn(sotto_tid, "error");
        }
    }

    /// Withdraws every request `picked` chooses, in one pass over the requests, as Node's `clearRequests` does: each is
    /// cleared from its thread and no longer holds it.
    ///
    /// Each is cleared under the requests' lock, as each is opened under it, so a card's clear never reaches the coordinator
    /// before its open, nor after the open of a card a new process asked under the same ID.
    fn withdraw_requests(&self, picked: impl Fn(&InboundAcpRequest) -> bool) {
        let mut pending = self.pending_requests.lock().unwrap();
        pending.retain(|request_id, request| {
            let withdraw = picked(request);
            if withdraw {
                self.emit(ProviderEvent::RequestCleared { thread_id: request.sotto_thread_id.clone(), request_id: request_id.clone() });
            }
            !withdraw
        });
    }

    /// Whether a Devin or Cursor thread is working: a turn running, a request waiting, or a send under way.
    fn working(&self, sotto_tid: &str) -> bool {
        self.turn_or_request(sotto_tid) || self.sending.lock().unwrap().contains(sotto_tid)
    }

    /// Whether a thread has a turn running or a request waiting on the user.
    fn turn_or_request(&self, sotto_tid: &str) -> bool {
        self.active_turns.lock().unwrap().contains_key(sotto_tid) || self.has_request(sotto_tid)
    }

    fn has_request(&self, sotto_tid: &str) -> bool {
        self.pending_requests.lock().unwrap().values().any(|request| request.sotto_thread_id == sotto_tid)
    }

    fn emit(&self, ev: ProviderEvent) {
        if let Some(tx) = self.events_tx.lock().unwrap().as_ref() {
            let _ = tx.send(ev);
        }
    }

    fn save_records(&self) {
        let _ = self.write_records(None);
    }

    fn records_path(&self) -> PathBuf {
        self.data_directory.join(self.flavor.threads_file())
    }

    /// `save_records`, for a caller that must know whether the file was written. `confirmed` is a Devin thread whose
    /// session is now confirmed: it is saved from this write on, and stays unsaved if this write fails.
    fn write_records(&self, confirmed: Option<&str>) -> std::io::Result<()> {
        // Held while the file is written, so a record `forget_thread` let go is never written back from an earlier copy,
        // and no other save comes between a confirmed session's first write and its outcome.
        let records = self.records.lock().unwrap();
        self.write_held(&records, confirmed)
    }

    /// `write_records` for a caller already holding the records, so it can change one, write it and put it back if the
    /// write fails, with no other save in between.
    fn write_held(&self, records: &HashMap<String, AcpThreadRecord>, confirmed: Option<&str>) -> std::io::Result<()> {
        // A store this host could not read holds threads it never loaded, which a whole-file save would drop.
        if self.store_unreadable.load(Ordering::SeqCst) {
            return Err(std::io::Error::other("the saved threads could not be read"));
        }
        let flavor = self.flavor;
        let path = self.data_directory.join(flavor.threads_file());
        let parse = |value: &Value| AcpThreadRecord::parse(flavor, value);
        let mut provisional = self.provisional.lock().unwrap();
        let mut put_backs = self.put_backs.lock().unwrap();
        let was_provisional = confirmed.is_some_and(|thread| provisional.remove(thread));
        let encode = |record: &AcpThreadRecord| record.encode(flavor);
        let written = if provisional.is_empty() {
            crate::providers::write_thread_records_putting_back(&path, records, &put_backs, parse, encode)
        } else {
            // Only while a Devin start is under way: the records without the sessions it has not confirmed.
            let kept: HashMap<String, AcpThreadRecord> =
                records.iter().filter(|(thread, _)| !provisional.contains(*thread)).map(|(thread, record)| (thread.clone(), record.clone())).collect();
            crate::providers::write_thread_records_putting_back(&path, &kept, &put_backs, parse, encode)
        };
        match (&written, confirmed, was_provisional) {
            // Every entry owed is on disk now, or written over by the record of a thread held again.
            (Ok(()), _, _) => put_backs.clear(),
            (Err(_), Some(thread), true) => {
                provisional.insert(thread.to_string());
            }
            _ => {}
        }
        written
    }

    fn resolve_sotto_thread(&self, native_session_id: &str) -> Option<String> {
        let map = self.native_to_sotto.lock().unwrap();
        if let Some(id) = map.get(native_session_id) {
            return Some(id.clone());
        }
        // Cursor `cursor/ask_question` omits sessionId on a per-thread process; fall back to the
        // single active thread when unambiguous.
        if native_session_id.is_empty() && map.len() == 1 {
            return map.values().next().cloned();
        }
        None
    }

    /// Whether the thread is a personal chat, by its record, as Node's alias `kind` says.
    fn is_personal(&self, sotto_tid: &str) -> bool {
        self.records.lock().unwrap().get(sotto_tid).is_some_and(|record| record.extra.get("kind").and_then(Value::as_str) == Some("personal"))
    }

    fn finish_turn(&self, sotto_tid: &str, stop_reason: &str) {
        // A turn that ended took its subagents with it, as Node's does.
        self.subagents.lock().unwrap().retain(|_, thread| thread != sotto_tid);
        let status = match stop_reason {
            "cancelled" => "interrupted",
            "error" => "failed",
            _ => "completed",
        };
        let title = match status {
            "interrupted" => "Turn interrupted",
            "failed" => "Turn failed",
            _ => "Turn completed",
        };
        // Finalize any open streamed assistant message.
        if let Some(stream) = self.streaming_msg.lock().unwrap().remove(sotto_tid) {
            self.emit(ProviderEvent::MessageReplaced {
                thread_id: sotto_tid.to_string(),
                message: StoredMessage {
                    id: stream.msg_id,
                    role: "assistant".into(),
                    text: stream.text,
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
        if let Some((turn_id, mut act)) = self.active_turns.lock().unwrap().remove(sotto_tid) {
            if let Some(obj) = act.as_object_mut() {
                obj.insert("status".into(), Value::String(status.into()));
                obj.insert("title".into(), Value::String(title.into()));
                obj.insert("completedAt".into(), Value::String(now_iso()));
            }
            self.emit(ProviderEvent::ActivityUpserted {
                thread_id: sotto_tid.to_string(),
                activity: act,
            });
            self.emit(ProviderEvent::TurnCompleted {
                thread_id: sotto_tid.to_string(),
                turn_id,
                status: status.into(),
            });
        }
    }

    fn handle_notification(&self, process: u64, method: &str, params: Value) {
        if method != "session/update" && method != "_x.ai/session/update" {
            return;
        }
        let native_sid = params
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or("");
        if params.get("update").is_some_and(|update| self.subagent_changed(process, native_sid, update)) {
            return;
        }
        let Some(sotto_tid) = self.resolve_sotto_thread(native_sid) else {
            return;
        };
        let Some(update) = params.get("update") else {
            return;
        };
        let kind = update
            .get("sessionUpdate")
            .and_then(Value::as_str)
            .unwrap_or("");

        match kind {
            "agent_message_chunk" => {
                let text = update
                    .get("content")
                    .and_then(|c| c.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if text.is_empty() {
                    return;
                }
                let mut map = self.streaming_msg.lock().unwrap();
                if let Some(existing) = map.get_mut(&sotto_tid) {
                    existing.text.push_str(text);
                    let msg_id = existing.msg_id.clone();
                    drop(map);
                    self.emit(ProviderEvent::MessageTextAppended {
                        thread_id: sotto_tid,
                        message_id: msg_id,
                        append_text: text.to_string(),
                    });
                } else {
                    let msg_id = Uuid::new_v4().to_string();
                    map.insert(
                        sotto_tid.clone(),
                        AcpStreamingMessage {
                            msg_id: msg_id.clone(),
                            text: text.to_string(),
                        },
                    );
                    drop(map);
                    self.emit(ProviderEvent::MessageAdded {
                        thread_id: sotto_tid,
                        message: StoredMessage {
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
                        },
                    });
                }
            }
            "tool_call" | "tool_call_update" => {
                let call_id = update
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or("tool");
                let title = update
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("Tool call");
                let status = match update.get("status").and_then(Value::as_str) {
                    Some("completed") => "completed",
                    Some("failed") => "failed",
                    _ => "running",
                };
                let act = json!({
                    "id": acp_activity_id(self.flavor.id(), native_sid, call_id),
                    "kind": "command",
                    "title": title,
                    "command": title,
                    "status": status,
                    "startedAt": now_iso(),
                });
                self.emit(ProviderEvent::ActivityUpserted {
                    thread_id: sotto_tid,
                    activity: act,
                });
            }
            "available_commands_update" => {
                if let Some(list) = update.get("availableCommands").and_then(Value::as_array) {
                    let skills = parse_acp_commands(self.flavor.id(), list);
                    self.thread_commands
                        .lock()
                        .unwrap()
                        .insert(sotto_tid, skills.clone());
                    *self.commands.lock().unwrap() = Some(skills);
                }
            }
            "turn_completed" => {
                let reason = update
                    .get("stop_reason")
                    .and_then(Value::as_str)
                    .unwrap_or("end_turn");
                self.finish_turn(&sotto_tid, reason);
            }
            _ => {}
        }
    }

    /// Effective Antigravity mode for `sotto_tid`: the narrower of its saved record mode and any in-flight `sending_mode`.
    fn effective_antigravity_mode(&self, sotto_tid: &str) -> antigravity::Mode {
        let record_mode = self
            .records
            .lock()
            .unwrap()
            .get(sotto_tid)
            .and_then(|record| record.antigravity_mode)
            .unwrap_or(antigravity::Mode::Ask);
        match self.sending_mode.lock().unwrap().get(sotto_tid).copied() {
            Some(narrowed) => record_mode.min(narrowed),
            None => record_mode,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_server_request(
        &self,
        process: u64,
        raw_id: Value,
        method: &str,
        params: Value,
        stdin_tx: mpsc::UnboundedSender<String>,
        http_tool_servers: bool,
        grok_state: Option<&GrokProcessState>,
    ) {
        // Immediate acks for Cursor informational extension requests.
        if matches!(
            method,
            "cursor/update_todos" | "cursor/task" | "cursor/generate_image"
        ) {
            let reply = json!({ "jsonrpc": "2.0", "id": raw_id, "result": {} });
            if let Ok(encoded) = serde_json::to_string(&reply) {
                let _ = stdin_tx.send(encoded);
            }
            return;
        }

        let native_sid = params
            .get("sessionId")
            .or_else(|| params.get("params").and_then(|p| p.get("sessionId")))
            .and_then(Value::as_str)
            .unwrap_or("");
        // A running Cursor subagent asks on its own session, and the thread whose session started it answers.
        // For Grok, if a request arrives in the same stdout burst right after `session/new` before `grok_open`
        // binds the native session ID, `GrokProcessState::confirmed_session` already owns it.
        let own_session = self.own_thread(process, native_sid).or_else(|| {
            grok_state
                .filter(|state| state.confirmed_session().is_some_and(|(sid, _)| sid == native_sid))
                .map(|state| state.thread_id.clone())
        });
        let subagent = own_session.is_none();
        let Some(sotto_tid) = own_session.or_else(|| self.subagent_owner(process, native_sid)) else {
            return;
        };

        // Grok asks before every call to one of Sotto's own tools, and the answer that matters is Sotto's (ADR-0020,
        // ADR-0035), so a request for exactly one of them is answered with Grok's own one-time allow, as Node's
        // `ordinaryToolAdmission` does; anything else stays the user's card.
        if self.flavor == AcpFlavor::Grok && method == "session/request_permission" && http_tool_servers && !self.is_personal(&sotto_tid) {
            let servers = self.thread_tools.lock().unwrap().tool_names();
            if let Some(answer) = grok_tool_admission(&params, &servers) {
                let reply = json!({ "jsonrpc": "2.0", "id": raw_id, "result": answer });
                if serde_json::to_string(&reply).is_ok_and(|encoded| stdin_tx.send(encoded).is_ok()) {
                    return;
                }
            }
        }

        // A subagent's session ID is only its own process's, and so is the request's, so another process's subagent asking
        // under the same two is told apart by its process.
        let asked = if subagent { format!("{process}:{native_sid}:{raw_id}:{method}") } else { format!("{native_sid}:{raw_id}:{method}") };
        let req_id = format!("{}-request-{}", self.flavor.id(), acp_digest(&asked));
        let card = build_acp_request_card(self.flavor, &req_id, method, &params);
        // Opened under the requests' lock, as a withdrawal clears it, so the two reach the coordinator in the order they happened.
        // Antigravity also reads the thread's permission mode under this lock so a mid-turn mode widening in
        // `configure_antigravity` cannot miss a card that was about to be inserted.
        let mut pending = self.pending_requests.lock().unwrap();
        if self.flavor == AcpFlavor::Antigravity {
            let mode = self.effective_antigravity_mode(&sotto_tid);
            if let Some(option_id) = antigravity::auto_answer(mode, method, &params) {
                if send_antigravity_permission_selection(&stdin_tx, &raw_id, &option_id) {
                    return;
                }
            }
        }
        pending.insert(
            req_id,
            InboundAcpRequest {
                raw_id,
                method: method.to_string(),
                sotto_thread_id: sotto_tid.clone(),
                params,
                stdin_tx,
                process,
            },
        );
        self.emit(ProviderEvent::RequestOpened {
            thread_id: sotto_tid,
            request: card,
        });
    }
}

pub struct AcpAdapter {
    config: AcpAdapterConfig,
    shared: Arc<AcpSharedState>,
    thread_procs: tokio::sync::Mutex<HashMap<String, Arc<AcpProcess>>>,
    /// Counts disconnects, each bumped under the `thread_procs` lock, so a Devin start a disconnect overtook is stopped
    /// rather than kept (OpenCode's `generation`).
    generation: AtomicU64,
}

impl AcpAdapter {
    pub fn new(config: AcpAdapterConfig) -> Self {
        if config.flavor == AcpFlavor::Grok {
            super::grok_side::note_start();
        }
        let shared = Arc::new(AcpSharedState::new(
            config.flavor,
            config.data_directory.clone(),
        ));
        Self {
            config,
            shared,
            thread_procs: tokio::sync::Mutex::new(HashMap::new()),
            generation: AtomicU64::new(0),
        }
    }

    /// Sotto's own tool servers for this thread, each with the thread's bearer token, as Node's ACP adapters pass them
    /// in `session/new`, `session/load` and `session/resume`: none where the client cannot take HTTP servers, nor for a
    /// personal Grok chat; one server that cannot answer fails the launch.
    async fn tool_servers(&self, proc: &AcpProcess, thread_id: &str, personal: bool) -> Result<Vec<Value>, String> {
        if !proc.http_tool_servers.load(Ordering::SeqCst) || (personal && self.config.flavor == AcpFlavor::Grok) {
            return Ok(Vec::new());
        }
        let tools = self.shared.thread_tools.lock().unwrap().clone();
        Ok(tools.scoped_servers(thread_id).await?.iter().map(|entry| entry.server.to_json()).collect())
    }

    async fn ensure_thread_process(
        &self,
        sotto_thread_id: &str,
        cwd: &Path,
    ) -> Result<Arc<AcpProcess>, String> {
        let mut map = self.thread_procs.lock().await;
        // One that has ended takes nothing more, so the thread's next send starts another, which loads its session.
        if let Some(existing) = map.get(sotto_thread_id).filter(|existing| !existing.closed()) {
            return Ok(Arc::clone(existing));
        }
        let proc = AcpProcess::spawn(&self.config, Arc::clone(&self.shared), cwd, None, None, None)?;
        let init = proc
            .initialize(self.config.flavor, self.config.request_timeout_ms)
            .await?;
        proc.http_tool_servers
            .store(acp_takes_http_servers(self.config.flavor, &init), Ordering::SeqCst);
        self.shared.thread_process.lock().unwrap().insert(sotto_thread_id.to_string(), proc.number);
        map.insert(sotto_thread_id.to_string(), Arc::clone(&proc));
        Ok(proc)
    }

    /// Sends `session/set_config_option` and records the returned `configOptions` into `proc.session_state`
    /// (in wire order inside the reader for Antigravity, or directly after the call for other flavors).
    async fn call_session_config(
        &self,
        proc: &AcpProcess,
        session_id: &str,
        config_id: &str,
        value: &str,
    ) -> Result<Value, String> {
        let params = json!({
            "sessionId": session_id,
            "configId": config_id,
            "value": value,
        });
        if self.config.flavor == AcpFlavor::Antigravity {
            proc.call_antigravity_config(
                "session/set_config_option",
                params,
                self.config.request_timeout_ms,
                AntigravityPendingConfig::SessionConfig(session_id.to_string()),
            )
            .await
        } else {
            let res = proc
                .call("session/set_config_option", params, self.config.request_timeout_ms)
                .await?;
            proc.record_session_config(session_id, &res);
            Ok(res)
        }
    }

    async fn apply_session_settings(
        &self,
        proc: &AcpProcess,
        thread_id: &str,
        session_id: &str,
        model_id: Option<&str>,
        reasoning_effort: Option<&str>,
        persist: bool,
    ) -> Result<(), String> {
        let flavor = self.config.flavor;
        let raw_model = model_id.map(|m| {
            crate::workspace::parse_public_provider_entity_id(m)
                .map(|(_, _, raw)| raw.to_string())
                .unwrap_or_else(|| m.to_string())
        });
        let raw_effort = reasoning_effort
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let prev_state = proc
            .session_state
            .lock()
            .unwrap()
            .get(session_id)
            .cloned()
            .unwrap_or_default();

        let model_changed = raw_model.is_some() && raw_model != prev_state.model;
        let effort_changed = raw_effort.is_some() && raw_effort != prev_state.effort;
        let mut applied_effort: Option<String> = None;

        match flavor {
            AcpFlavor::Grok => {
                if model_changed || effort_changed {
                    if let Some(ref mid) = raw_model {
                        let mut params = json!({
                            "sessionId": session_id,
                            "modelId": mid,
                        });
                        if let Some(ref eff) = raw_effort {
                            params.as_object_mut().unwrap().insert(
                                "_meta".into(),
                                json!({ "reasoningEffort": eff }),
                            );
                        }
                        proc.call("session/set_model", params, self.config.request_timeout_ms)
                            .await?;
                        let mut map = proc.session_state.lock().unwrap();
                        let state = map.entry(session_id.to_string()).or_default();
                        state.model = Some(mid.clone());
                        if let Some(ref eff) = raw_effort {
                            state.effort = Some(eff.clone());
                            applied_effort = Some(eff.clone());
                        }
                    }
                } else if raw_effort.is_some() {
                    applied_effort = raw_effort.clone();
                }
            }
            AcpFlavor::Hermes => {
                if let Some(ref mid) = raw_model {
                    if model_changed {
                        if let Some(wire_model) = hermes::model_value(mid) {
                            let res = proc
                                .call(
                                    "session/set_model",
                                    json!({
                                        "sessionId": session_id,
                                        "modelId": wire_model,
                                    }),
                                    self.config.request_timeout_ms,
                                )
                                .await?;
                            hermes::confirm_set_mode_result(&res, hermes::Mode::Full)?;
                            let mut map = proc.session_state.lock().unwrap();
                            let state = map.entry(session_id.to_string()).or_default();
                            state.model = Some(mid.clone());
                        }
                    }
                }
                let cur_state = proc
                    .session_state
                    .lock()
                    .unwrap()
                    .get(session_id)
                    .cloned()
                    .unwrap_or_default();
                if let Some(ref eff) = raw_effort {
                    if cur_state.effort.as_deref() == Some(eff.as_str()) {
                        applied_effort = Some(eff.clone());
                    } else {
                        let wire_effort = hermes::effort_value(eff);
                        match proc
                            .call(
                                "session/set_config_option",
                                json!({
                                    "sessionId": session_id,
                                    "configId": "reasoning_effort",
                                    "value": wire_effort,
                                }),
                                self.config.request_timeout_ms,
                            )
                            .await
                        {
                            Ok(res) => {
                                hermes::confirm_set_mode_result(&res, hermes::Mode::Full)?;
                                proc.record_session_config(session_id, &res);
                                let mut map = proc.session_state.lock().unwrap();
                                let state = map.entry(session_id.to_string()).or_default();
                                // Preserve Hermes's reported effort from this reply (Node's `hermesSettingsOf` /
                                // `applySettings`, ADR-0124); a `"default"` reset keeps `"default"` even if Hermes
                                // reports the profile's resolved level so later sends do not resend it.
                                let observed = if wire_effort == "default" {
                                    None
                                } else {
                                    hermes::reported_effort(&res)
                                };
                                let effective = observed.unwrap_or_else(|| eff.clone());
                                state.effort = Some(effective.clone());
                                applied_effort = Some(effective);
                            }
                            // Only degrade on `-32601` (older Hermes without effort control), matching Node `hermes.ts:1062`.
                            Err(err) if err == hermes::METHOD_NOT_FOUND => {}
                            Err(err) => return Err(err),
                        }
                    }
                }
            }
            AcpFlavor::Devin | AcpFlavor::Cursor | AcpFlavor::Antigravity => {
                if let Some(ref mid) = raw_model {
                    // ADR-0212: Antigravity runs only Google's Gemini models in Sotto; never switch `agy` to another.
                    if flavor == AcpFlavor::Antigravity && !super::acp_side::is_antigravity_gemini_model(mid) {
                        return Err(antigravity::GEMINI_ONLY.into());
                    }
                    if model_changed {
                        self.call_session_config(proc, session_id, "model", mid).await?;
                        let mut map = proc.session_state.lock().unwrap();
                        let state = map.entry(session_id.to_string()).or_default();
                        // Cursor's and Antigravity's answers say the model their session is on, and a thread runs
                        // only on one confirmed back (Node's `applySettings`).
                        if flavor == AcpFlavor::Cursor && state.model.as_deref() != Some(mid.as_str()) {
                            return Err(cursor::MODEL_UNCONFIRMED.into());
                        }
                        if flavor == AcpFlavor::Antigravity && state.model.as_deref() != Some(mid.as_str()) {
                            return Err(antigravity::MODEL_UNCONFIRMED.into());
                        }
                        state.model = Some(mid.clone());
                    }
                }
                let cur_state = proc
                    .session_state
                    .lock()
                    .unwrap()
                    .get(session_id)
                    .cloned()
                    .unwrap_or_default();
                let active_model = raw_model.as_deref().or(cur_state.model.as_deref());
                let effort_config_id = match flavor {
                    AcpFlavor::Cursor => cur_state.effort_option.clone().or_else(|| {
                        active_model.and_then(|m| self.shared.effort_options.lock().unwrap().get(m).cloned())
                    }),
                    AcpFlavor::Antigravity => cur_state
                        .effort_option
                        .clone()
                        .or_else(|| active_model.and_then(|m| self.shared.effort_options.lock().unwrap().get(m).cloned()))
                        .or_else(|| Some("thinking_level".into())),
                    AcpFlavor::Devin => cur_state
                        .effort_option
                        .clone()
                        .or_else(|| Some("reasoning_effort".into())),
                    AcpFlavor::Grok | AcpFlavor::Hermes => None,
                };
                if let Some(ref eff) = raw_effort {
                    if cur_state.effort.as_deref() == Some(eff.as_str()) {
                        applied_effort = Some(eff.clone());
                    } else if let Some(config_id) = effort_config_id {
                        let call_res = self.call_session_config(proc, session_id, &config_id, eff).await;
                        match (flavor, call_res) {
                            (_, Ok(_)) => {
                                let mut map = proc.session_state.lock().unwrap();
                                let state = map.entry(session_id.to_string()).or_default();
                                // Cursor's and Antigravity's answers must say the effort back, as Node's
                                // `applySettings` reads them, so an answer that says nothing confirms nothing.
                                let unconfirmed = state.effort.as_deref() != Some(eff.as_str())
                                    && matches!(flavor, AcpFlavor::Cursor | AcpFlavor::Antigravity);
                                if unconfirmed && flavor == AcpFlavor::Cursor {
                                    return Err(cursor::EFFORT_UNCONFIRMED.into());
                                }
                                if unconfirmed && flavor == AcpFlavor::Antigravity {
                                    return Err(antigravity::EFFORT_UNCONFIRMED.into());
                                }
                                state.effort = Some(eff.clone());
                                applied_effort = Some(eff.clone());
                            }
                            (AcpFlavor::Cursor | AcpFlavor::Antigravity, Err(err)) => return Err(err),
                            (AcpFlavor::Devin | AcpFlavor::Hermes | AcpFlavor::Grok, Err(_)) => {}
                        }
                    }
                }
            }
        }

        let mut changed_record = false;
        if let Some(rec) = self.shared.records.lock().unwrap().get_mut(thread_id) {
            if let Some(model) = raw_model.as_ref().filter(|_| flavor == AcpFlavor::Grok) {
                if rec.extra.get("nativeModelId").and_then(Value::as_str) != Some(model.as_str()) {
                    // Node's `alias.nativeModelId = modelId` once Grok takes the change: the model the session is on, which
                    // its side call runs on, must not stay the one Node last saw.
                    rec.extra.insert("nativeModelId".into(), Value::String(model.clone()));
                    changed_record = true;
                }
            }
            if raw_model.is_some() && rec.model_id != raw_model {
                rec.model_id = raw_model;
                changed_record = true;
            }
            if applied_effort.is_some() && rec.reasoning_effort != applied_effort {
                rec.reasoning_effort = applied_effort;
                changed_record = true;
            }
        }
        if changed_record && persist {
            self.shared.save_records();
        }
        Ok(())
    }

    fn devin_cli<'a>(&'a self, launch: &'a crate::cli_lookup::ResolvedCli) -> devin::Cli<'a> {
        devin::Cli { launch, prefix_args: &self.config.prefix_args }
    }

    fn connected(&self) -> bool {
        self.shared.status.lock().unwrap().connection == "connected"
    }

    fn devin_native_config(&self) -> PathBuf {
        self.config.devin_native_config.clone().unwrap_or_else(devin::native_config_directory)
    }

    /// Node's `start`: the profile for `allows` written and checked, the integrations it would load checked before the
    /// process exists, then the process started on that profile, signed in, and reading the profile back as Sotto wrote it.
    async fn start_devin(&self, cwd: &Path, allows: devin::Allowance, mode: Option<&'static devin::Mode>) -> Result<Arc<AcpProcess>, String> {
        let launch = self.config.launch().ok_or_else(|| devin::NOT_INSTALLED.to_string())?;
        let profile = devin::prepare_profile(&self.config.data_directory, allows, Some(cwd), &self.devin_native_config())?;
        self.devin_cli(&launch).integrations_allowed(&profile, cwd).await?;
        let state = Arc::new(DevinProcessState::new(profile, mode));
        let proc = AcpProcess::spawn(&self.config, Arc::clone(&self.shared), cwd, Some(Arc::clone(&state)), None, None)?;
        let timeout = self.config.request_timeout_ms;
        let checked = async {
            let initialized = proc.initialize(AcpFlavor::Devin, timeout).await.map_err(devin::plain)?;
            devin::require_sign_in(&initialized)?;
            proc.http_tool_servers.store(acp_takes_http_servers(AcpFlavor::Devin, &initialized), Ordering::SeqCst);
            let readback = proc
                .call("_cognition.ai/config/read", json!({}), timeout)
                .await
                .map_err(|_| devin::PROFILE_UNCONFIRMED.to_string())?;
            devin::verify_readback(&readback, &state.profile)
        }
        .await;
        if let Err(words) = checked {
            proc.shutdown().await;
            return Err(words);
        }
        Ok(proc)
    }

    /// Node's `revalidate`: the profile and the integrations confirmed again for a running process, side by side with its
    /// own reading of the profile. Both must pass; the integrations are judged first, so a refusal reads the same.
    async fn devin_revalidate(&self, proc: &AcpProcess, cwd: &Path) -> Result<(), String> {
        let state = proc.devin.as_ref().ok_or_else(|| devin::PROFILE_UNCONFIRMED.to_string())?;
        let launch = self.config.launch().ok_or_else(|| devin::NOT_INSTALLED.to_string())?;
        let profile = devin::prepare_profile(&self.config.data_directory, state.profile.allows, Some(cwd), &self.devin_native_config())?;
        let cli = self.devin_cli(&launch);
        let (integrations, readback) = tokio::join!(
            cli.integrations_allowed(&profile, cwd),
            proc.call("_cognition.ai/config/read", json!({}), self.config.request_timeout_ms),
        );
        integrations?;
        let readback = readback.map_err(|_| devin::PROFILE_UNCONFIRMED.to_string())?;
        devin::verify_readback(&readback, &state.profile)
    }

    /// The thread's Devin process, on the profile `mode` allows. One started for another setting, or one that has ended, is
    /// stopped and replaced, since a profile is chosen when a process starts (ADR-0022). Says whether it was started now.
    async fn devin_process(&self, thread_id: &str, cwd: &Path, mode: &'static devin::Mode) -> Result<(Arc<AcpProcess>, bool), String> {
        let stale = {
            let mut procs = self.thread_procs.lock().await;
            let runs = |proc: &Arc<AcpProcess>| proc.devin.as_ref().is_some_and(|state| !state.closed() && state.mode.is_some_and(|own| own.id == mode.id));
            if let Some(proc) = procs.get(thread_id).filter(|proc| runs(proc)) {
                return Ok((Arc::clone(proc), false));
            }
            procs.remove(thread_id)
        };
        if let Some(stale) = stale {
            stale.shutdown().await;
        }
        let generation = self.generation.load(Ordering::SeqCst);
        let proc = self.start_devin(cwd, mode.allows, Some(mode)).await?;
        // Judged under the lock a disconnect takes, as OpenCode's start is: one that came before this start began, as while
        // the coordinator prepared the thread's folder, leaves the generation as read but Devin disconnected.
        self.keep_started(thread_id, &proc, generation, devin::CONNECTION_CHANGED).await?;
        Ok((proc, true))
    }

    /// Stops a thread's Devin or Cursor process after a send it could not make, and lets go of a session that send made,
    /// which no prompt ever reached and nothing saved: the next send makes its own.
    async fn abandon_start(&self, thread_id: &str, proc: &Arc<AcpProcess>, made: bool) {
        {
            let mut procs = self.thread_procs.lock().await;
            if procs.get(thread_id).is_some_and(|current| Arc::ptr_eq(current, proc)) {
                procs.remove(thread_id);
            }
        }
        proc.shutdown().await;
        if made {
            if let Some(record) = self.shared.records.lock().unwrap().remove(thread_id) {
                self.shared.native_to_sotto.lock().unwrap().remove(&record.session_id);
            }
            self.shared.provisional.lock().unwrap().remove(thread_id);
        }
    }

    /// Node's `load`, and the session half of its `create-thread`: the thread's session made or loaded on this process,
    /// its model and effort set back on it, the thread's mode set and echoed back by Devin, then the profile and
    /// integrations checked again. Nothing is saved here, and nothing is sent.
    async fn devin_open(
        &self,
        proc: &AcpProcess,
        state: &DevinProcessState,
        req: &SendMessageRequest,
        mode: &'static devin::Mode,
        record: Option<AcpThreadRecord>,
    ) -> Result<String, String> {
        let timeout = self.config.request_timeout_ms;
        let session_id = match record {
            None => {
                // A thread a refused send still owes its entry starts from that entry, not from what the send left on disk.
                let owed = self.shared.put_backs.lock().unwrap().get(&req.thread_id).cloned();
                let mut record = match owed {
                    Some(entry) => AcpThreadRecord::created_over(AcpFlavor::Devin, entry.as_ref(), req, String::new()),
                    None => AcpThreadRecord::created(AcpFlavor::Devin, &self.shared.data_directory, req, String::new()),
                };
                let servers = self.tool_servers(proc, &req.thread_id, false).await?;
                let created = proc.call("session/new", json!({ "cwd": req.cwd, "mcpServers": servers }), timeout).await?;
                let sid = created
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .filter(|sid| !sid.is_empty())
                    .ok_or_else(|| devin::SESSION_NOT_MADE.to_string())?
                    .to_string();
                proc.record_session_config(&sid, &created);
                record.session_id = sid.clone();
                // Held for this host only until its mode is confirmed: another thread's save leaves it out.
                self.shared.provisional.lock().unwrap().insert(req.thread_id.clone());
                self.shared.records.lock().unwrap().insert(req.thread_id.clone(), record);
                self.shared.native_to_sotto.lock().unwrap().insert(sid.clone(), req.thread_id.clone());
                sid
            }
            Some(record) => {
                let personal = record.extra.get("kind").and_then(Value::as_str) == Some("personal");
                let servers = self.tool_servers(proc, &req.thread_id, personal).await?;
                // Loading replays the session's history, which was shown when it was new.
                state.replaying.store(true, Ordering::SeqCst);
                let loaded = proc
                    .call("session/load", json!({ "sessionId": record.session_id, "cwd": req.cwd, "mcpServers": servers }), timeout)
                    .await;
                state.replaying.store(false, Ordering::SeqCst);
                let loaded = loaded.map_err(|_| devin::SESSION_NOT_OPENED.to_string())?;
                proc.record_session_config(&record.session_id, &loaded);
                record.session_id
            }
        };
        self.apply_session_settings(proc, &req.thread_id, &session_id, req.model_id.as_deref(), req.reasoning_effort.as_deref(), false)
            .await?;
        // A session opens on Devin's own default mode, whether it was made or loaded, so the mode this thread shows is set
        // on it before anything runs under it, and kept only once Devin says back that it is the one it runs. As Node's
        // `applyMode` does, the reader confirms the mode as it reads that answer, in the order Devin sent it, so a mode Devin
        // announces after its answer, even before this check, stops the process, and one it announced before does not.
        let asked = (session_id.clone(), mode.devin_mode.to_string());
        let answered = proc
            .call_noting(
                "session/set_config_option",
                json!({ "sessionId": session_id, "configId": "mode", "value": mode.devin_mode }),
                timeout,
                |id| *state.asking.lock().unwrap() = Some((id, asked.0, asked.1)),
            )
            .await;
        if state.changed_mode.load(Ordering::SeqCst) {
            return Err(devin::MODE_CHANGED.into());
        }
        // The reader's reading of the answer is the decision: it confirmed the mode only where Devin said back the one asked.
        let confirmed = state.confirmed.lock().unwrap().clone();
        if answered.is_err() || confirmed.as_ref().map(|(session, mode)| (session.as_str(), mode.as_str())) != Some((session_id.as_str(), mode.devin_mode)) {
            return Err(devin::MODE_UNCONFIRMED.into());
        }
        self.devin_revalidate(proc, Path::new(&req.cwd)).await?;
        Ok(session_id)
    }

    /// Node's slash-word check: a word a prompt starts with runs only when it names a skill the session listed, and that
    /// skill's frontmatter grants nothing (ADR-0017). Devin's own commands change its settings outside Sotto's.
    async fn devin_slash_allowed(&self, state: &DevinProcessState, session_id: &str, word: &str, cwd: &Path) -> Result<(), String> {
        let skills = state.listed_skills(session_id, devin::SKILLS_LISTED_WAIT).await.ok_or_else(|| devin::SKILLS_UNLISTED.to_string())?;
        if !skills.contains(word) {
            return Err(devin::SLASH_REFUSED.into());
        }
        let launch = self.config.launch().ok_or_else(|| devin::NOT_INSTALLED.to_string())?;
        self.devin_cli(&launch).skill_grants_nothing(&state.profile, word, cwd).await
    }

    /// A Devin send, as Node's `open` and `send` make it: the thread's process on the profile its setting allows, its
    /// session open in that setting, every check passed, and only then the prompt. A send that fails a check sends nothing.
    async fn send_devin(&self, req: SendMessageRequest) -> Result<SendMessageAck, String> {
        let started = Instant::now();
        let _sending = SendHold::hold(&self.shared, &req.thread_id).ok_or_else(|| devin::STILL_WORKING.to_string())?;
        if !self.shared.store_readable() {
            return Err(devin::STORE_UNREADABLE.into());
        }
        // The setting the thread shows, refused where Sotto does not offer it rather than read as another one.
        let shown = match req.provider_mode.as_deref() {
            Some(id) => devin::find_mode(id).ok_or_else(|| devin::MODE_UNKNOWN.to_string())?,
            None => devin::mode_of(None),
        };
        let record = self.shared.records.lock().unwrap().get(&req.thread_id).cloned();
        // Where the record kept another setting, as a change whose host save failed leaves the two, the one that lets
        // Devin do less runs.
        let mode = record.as_ref().map_or(shown, |record| devin::narrower(shown, devin::mode_of(record.provider_mode.as_deref())));
        let made = record.is_none();
        let generation = self.generation.load(Ordering::SeqCst);
        let cwd = PathBuf::from(&req.cwd);
        let (proc, _) = self.devin_process(&req.thread_id, &cwd, mode).await?;
        let Some(state) = proc.devin.clone() else { return Err(devin::PROFILE_UNCONFIRMED.into()) };
        let opened = match state.opened_session() {
            Some(session) => Ok((session, false)),
            None => self.devin_open(&proc, &state, &req, mode, record.clone()).await.map(|session| (session, true)),
        };
        let (session_id, fresh) = match opened {
            Ok(opened) => opened,
            Err(words) => {
                self.abandon_start(&req.thread_id, &proc, made).await;
                // A check that failed because Devin changed its mode and was stopped says so.
                return Err(if state.changed_mode.load(Ordering::SeqCst) { devin::MODE_CHANGED.into() } else { words });
            }
        };
        state.opened.store(true, Ordering::SeqCst);
        let word = devin::leading_slash_word(&req.text);
        // A refusal, and whether it stops the process: a check the process failed does, a word it was not asked for does not.
        let mut refused: Option<(String, bool)> = None;
        if let Some(word) = &word {
            if let Err(words) = self.devin_slash_allowed(&state, &session_id, word, &cwd).await {
                refused = Some((words, false));
            }
        }
        // The profile and integrations are confirmed again before every prompt, unless opening the session for this send
        // has just done it.
        if refused.is_none() && !fresh {
            if let Err(words) = self.devin_revalidate(&proc, &cwd).await {
                refused = Some((words, true));
            }
        }
        // Devin may list its commands again while the checks run; a skill it no longer lists is not sent.
        if refused.is_none() && word.as_ref().is_some_and(|word| !state.skills_of(&session_id).is_some_and(|skills| skills.contains(word))) {
            refused = Some((devin::SLASH_REFUSED.to_string(), false));
        }
        let working = self.shared.active_turns.lock().unwrap().contains_key(&req.thread_id)
            || self.shared.pending_requests.lock().unwrap().values().any(|request| request.sotto_thread_id == req.thread_id);
        if refused.is_none() && working {
            refused = Some((devin::STILL_WORKING.to_string(), false));
        }
        // Devin changed its mode while the checks ran, which any check it failed for it comes to; or a disconnect stopped it.
        if state.changed_mode.load(Ordering::SeqCst) {
            refused = Some((devin::MODE_CHANGED.to_string(), true));
        }
        if refused.is_none() && (generation != self.generation.load(Ordering::SeqCst) || !self.connected()) {
            refused = Some((devin::CONNECTION_CHANGED.to_string(), true));
        }
        if let Some((words, stop)) = refused {
            if stop || made {
                self.abandon_start(&req.thread_id, &proc, made).await;
            }
            return Err(words);
        }
        // The record says the setting the session now runs in, so a Node host after this one opens it the same way. It is
        // saved before the first prompt goes, and a save that fails sends nothing. Changed, written and put back under one
        // hold of the records, so no other save writes it first.
        // The thread's entry on disk is kept as it was before this save, readable here or not, so a send that goes no further
        // puts back exactly that: a Node record with no session yet whole, and no entry where there was none (ADR-0214).
        let path = self.shared.records_path();
        let (saved, before) = {
            let mut records = self.shared.records.lock().unwrap();
            let previous = records.get_mut(&req.thread_id).map(|record| record.provider_mode.replace(mode.id.to_string()));
            let saving = fresh || previous.as_ref().is_some_and(|previous| previous.as_deref() != Some(mode.id));
            // An entry an earlier send could not put back is the one this thread's entry should be, not what is on disk.
            let owed = self.shared.put_backs.lock().unwrap().get(&req.thread_id).cloned();
            let before = saving.then(|| owed.map_or_else(|| crate::providers::thread_record_on_disk(&path, &req.thread_id), Ok));
            // An entry that can't be read back can't be put back, so nothing is written over it.
            let saved = saving.then(|| {
                before.as_ref().is_some_and(Result::is_ok) && self.shared.write_held(&records, Some(&req.thread_id)).is_ok()
            });
            let before = before.and_then(Result::ok);
            if saved == Some(false) {
                if let Some(record) = record.clone().filter(|_| !made) {
                    records.insert(req.thread_id.clone(), record);
                }
            }
            (saved, before)
        };
        if saved == Some(false) {
            self.abandon_start(&req.thread_id, &proc, made).await;
            return Err(devin::THREAD_NOT_SAVED.into());
        }
        let mut words = match self.dispatch_prompt(&proc, &req, &session_id, started) {
            Ok(ack) => return Ok(ack),
            Err(words) => words,
        };
        // The reader stopped the process after the checks passed, as the record was saved: no prompt went, so the record goes
        // back to what it was before this send, here and on disk, and one this send made is let go.
        if let Some(before) = before {
            let mut records = self.shared.records.lock().unwrap();
            if made {
                if let Some(record) = records.remove(&req.thread_id) {
                    self.shared.native_to_sotto.lock().unwrap().remove(&record.session_id);
                }
            } else if let Some(record) = record {
                records.insert(req.thread_id.clone(), record);
            }
            if crate::providers::put_back_thread_record(&path, &req.thread_id, before.as_ref()).is_err() {
                // Kept until a later save puts it back, so no save in between drops the entry it should have.
                self.shared.put_backs.lock().unwrap().insert(req.thread_id.clone(), before);
                words = devin::RECORD_NOT_PUT_BACK.to_string();
            }
        }
        self.abandon_start(&req.thread_id, &proc, made).await;
        Err(words)
    }

    /// Node's `configure-thread` for Devin: only the effort and the permission setting change. A new setting's profile is
    /// written and confirmed, the record keeps it, and the session's process is stopped, so the thread's next action opens
    /// the session again under that profile. Never while the thread works.
    async fn configure_devin(
        &self,
        thread_id: String,
        model_id: Option<String>,
        runtime_mode: Option<String>,
        provider_mode: Option<String>,
        reasoning_effort: Option<String>,
    ) -> Result<(), String> {
        // A thread whose record this host could not read is not one with no session yet.
        if !self.shared.store_readable() {
            return Err(devin::STORE_UNREADABLE.into());
        }
        // A thread with no session yet starts its first one in the setting it then shows.
        let Some(record) = self.shared.records.lock().unwrap().get(&thread_id).cloned() else {
            return Ok(());
        };
        let recorded_model = record.model_id.clone().or_else(|| record.extra.get("modelId").and_then(Value::as_str).map(ToString::to_string));
        if model_id.as_deref().map(raw_model_id).is_some_and(|model| Some(model) != recorded_model) || runtime_mode.is_some() {
            return Err(devin::ONLY_EFFORT_AND_PERMISSIONS.into());
        }
        if reasoning_effort.is_some() {
            self.configure_settings(thread_id.clone(), None, reasoning_effort).await?;
        }
        let Some(chosen) = provider_mode else { return Ok(()) };
        let mode = devin::find_mode(&chosen).ok_or_else(|| devin::MODE_UNOFFERED.to_string())?;
        if devin::mode_of(record.provider_mode.as_deref()).id == mode.id {
            return Ok(());
        }
        // A session being opened or sent to has chosen its profile already, so the change waits until the thread is quiet.
        if self.shared.working(&thread_id) {
            return Err(devin::WORKING_SETTING_UNCHANGED.into());
        }
        let folder = Some(PathBuf::from(&record.cwd)).filter(|folder| !folder.as_os_str().is_empty());
        devin::prepare_profile(&self.config.data_directory, mode.allows, folder.as_deref(), &self.devin_native_config())?;
        // Saved as every other save is, so another thread's unconfirmed session stays off the disk. Changed, written and put
        // back on failure under one hold of the records, so no other thread's save writes a setting this one could not.
        {
            let mut records = self.shared.records.lock().unwrap();
            let Some(previous) = records.get_mut(&thread_id).map(|entry| entry.provider_mode.replace(mode.id.to_string())) else {
                return Ok(());
            };
            if self.shared.write_held(&records, None).is_err() {
                if let Some(entry) = records.get_mut(&thread_id) {
                    entry.provider_mode = previous;
                }
                return Err(devin::SETTING_NOT_SAVED.into());
            }
        }
        let stopped = self.thread_procs.lock().await.remove(&thread_id);
        if let Some(stopped) = stopped {
            stopped.shutdown().await;
        }
        Ok(())
    }

    /// Node's `establish` for Devin: the CLI found and no older than the checked version, then a catalog process in Sotto's
    /// own empty folder, on the asking profile, whose throwaway session reports the models and modes. Gives the version
    /// the status shows and the models, each offering Devin's own modes with what each allows.
    async fn devin_catalog(&self) -> Result<(String, Vec<AgentModel>), String> {
        let catalog = self.config.data_directory.join("devin").join("catalog");
        fs::create_dir_all(&catalog).map_err(|_| devin::CATALOG_FOLDER.to_string())?;
        let launch = self.config.launch().ok_or_else(|| devin::NOT_INSTALLED.to_string())?;
        let version = self.devin_cli(&launch).version().await?;
        if crate::provider_clients::compare_client_versions(&version, devin::CLI_VERSION) == std::cmp::Ordering::Less {
            return Err(devin::too_old());
        }
        let proc = self.start_devin(&catalog, devin::Allowance::Nothing, None).await?;
        let read = async {
            let created = proc
                .call("session/new", json!({ "cwd": catalog.to_string_lossy(), "mcpServers": [] }), self.config.request_timeout_ms)
                .await?;
            let modes = devin::offered_modes(&devin::session_mode_config(&created)?);
            let mut models = extract_config_option_models(AcpFlavor::Devin, &created);
            for model in &mut models {
                model.runtime_modes = None;
                model.provider_modes = Some(modes.clone());
            }
            self.devin_revalidate(&proc, &catalog).await?;
            // This empty session belongs only to discovery; no inference runs at connect.
            if let Some(session) = created.get("sessionId").and_then(Value::as_str) {
                proc.call("session/delete", json!({ "sessionId": session }), self.config.request_timeout_ms).await?;
            }
            if models.is_empty() {
                return Err(devin::SIGNED_OUT.to_string());
            }
            Ok(models)
        };
        let models = read.await;
        proc.shutdown().await;
        Ok((format!("{version} / ACP 1"), models?))
    }

    /// Saves and applies a model or effort chosen for a thread: on its live process where it has one, and on its record
    /// for the next send where it has none.
    async fn configure_settings(&self, thread_id: String, model_id: Option<String>, reasoning_effort: Option<String>) -> Result<(), String> {
        let sid = self
            .shared
            .records
            .lock()
            .unwrap()
            .get(&thread_id)
            .map(|r| r.session_id.clone());
        let proc = {
            let map = self.thread_procs.lock().await;
            map.get(&thread_id).cloned()
        };
        if let Some(sid) = sid {
            if let Some(proc) = proc {
                self.apply_session_settings(
                    &proc,
                    &thread_id,
                    &sid,
                    model_id.as_deref(),
                    reasoning_effort.as_deref(),
                    true,
                )
                .await?;
            } else {
                // Persist model and effort switches even while no live thread process is running, matching Node;
                // the next `send_message` starts a fresh process whose `applied_settings` is empty and applies them.
                let raw_model = model_id.as_deref().map(|m| {
                    crate::workspace::parse_public_provider_entity_id(m)
                        .map(|(_, _, raw)| raw.to_string())
                        .unwrap_or_else(|| m.to_string())
                });
                let raw_effort = reasoning_effort
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let mut changed = false;
                let mut records = self.shared.records.lock().unwrap();
                let before = records.get(&thread_id).cloned();
                if let Some(rec) = records.get_mut(&thread_id) {
                    if let Some(ref model) = raw_model {
                        if self.config.flavor == AcpFlavor::Grok
                            && rec.extra.get("nativeModelId").and_then(Value::as_str) != Some(model.as_str())
                        {
                            rec.extra.insert("nativeModelId".into(), Value::String(model.clone()));
                            changed = true;
                        }
                        if rec.model_id.as_deref() != Some(model.as_str()) {
                            rec.model_id = Some(model.clone());
                            changed = true;
                        }
                    }
                    if let Some(ref effort) = raw_effort {
                        if rec.reasoning_effort.as_deref() != Some(effort.as_str()) {
                            rec.reasoning_effort = Some(effort.clone());
                            changed = true;
                        }
                    }
                }
                // Reported saved only once it is: a change the file didn't take is put back, here as on disk.
                if changed && self.shared.write_held(&records, None).is_err() {
                    if let Some(before) = before {
                        records.insert(thread_id.clone(), before);
                    }
                    return Err(SETTINGS_NOT_SAVED.into());
                }
            }
        }
        Ok(())
    }

    /// Sends the prompt on a session that is ready for it and reports the turn, whose end arrives with the prompt's answer.
    fn dispatch_prompt(&self, proc: &AcpProcess, req: &SendMessageRequest, session_id: &str, started: Instant) -> Result<SendMessageAck, String> {
        self.dispatch_prompt_checked(proc, req, session_id, started, None)
    }

    fn dispatch_prompt_checked(
        &self,
        proc: &AcpProcess,
        req: &SendMessageRequest,
        session_id: &str,
        started: Instant,
        antigravity_mode: Option<antigravity::Mode>,
    ) -> Result<SendMessageAck, String> {
        // A Devin or Grok prompt is queued only on a running process, judged under the hold its reader takes to mark it
        // stopped: one stopped after the checks before it passed takes no prompt, and the send says why.
        let _devin_running = match proc.devin.as_deref() {
            Some(state) => {
                let running = state.running.lock().unwrap();
                if state.closed() {
                    return Err(if state.changed_mode.load(Ordering::SeqCst) { devin::MODE_CHANGED } else { devin::UNANSWERED }.into());
                }
                Some(running)
            }
            None => None,
        };
        let _grok_running = match proc.grok.as_deref() {
            Some(state) => {
                let running = state.running.lock().unwrap();
                if state.closed() {
                    return Err(if state.changed_mode.load(Ordering::SeqCst) { grok::MODE_CHANGED } else { grok::UNANSWERED }.into());
                }
                Some(running)
            }
            None => None,
        };
        let flavor = self.config.flavor;
        let message_id = req.message_id.clone();
        let turn_id = Uuid::new_v4().to_string();
        let act = json!({
            "id": acp_activity_id(flavor.id(), session_id, &turn_id),
            "kind": "turn",
            "sequence": 0,
            "startedAt": now_iso(),
            "status": "running",
            "timingSource": "provider",
            "title": "Working",
            "turnId": turn_id,
            "afterMessageId": message_id,
        });
        let publish = || {
            self.shared
                .active_turns
                .lock()
                .unwrap()
                .insert(req.thread_id.clone(), (turn_id.clone(), act.clone()));
            self.shared.emit(ProviderEvent::TurnStarted {
                thread_id: req.thread_id.clone(),
                turn_id: turn_id.clone(),
                after_message_id: Some(message_id.clone()),
                activity: act,
            });
        };

        let mut prompt_blocks = vec![json!({ "type": "text", "text": req.text })];
        if flavor != AcpFlavor::Devin {
            for att in &req.attachments {
                if att.handle.is_image() && flavor.supports_images() {
                    if let Ok(bytes) = fs::read(&att.path) {
                        prompt_blocks.push(json!({
                            "type": "image",
                            "mimeType": att.handle.mime_type,
                            "data": STANDARD.encode(bytes),
                        }));
                    }
                } else if !att.handle.is_image() {
                    prompt_blocks.push(json!({
                        "type": "text",
                        "text": format!("Attached file: {} ({})", att.handle.name, att.path.to_string_lossy()),
                    }));
                }
            }
        }

        let mut prompt_params = json!({
            "sessionId": session_id,
            "prompt": prompt_blocks,
        });
        if flavor == AcpFlavor::Devin {
            prompt_params.as_object_mut().unwrap().insert(
                "_meta".into(),
                json!({ "cognition.ai/clientMessageId": message_id }),
            );
        }

        let prompt_rx = match (proc.devin.as_deref(), proc.grok.as_deref()) {
            // A Devin or Grok prompt is queued before its turn is published, so one that does not go publishes no turn,
            // and is not queued once the reader has seen the provider change its own mode; the writer drops one queued
            // as it sees it.
            (Some(state), _) => {
                if state.changed_mode.load(Ordering::SeqCst) {
                    return Err(devin::MODE_CHANGED.into());
                }
                let prompt_rx = proc.send_async_call("session/prompt", prompt_params)?;
                publish();
                prompt_rx
            }
            (_, Some(state)) => {
                // `_grok_running` is already held above against `GrokProcessState::stop`; re-verify
                // confirmed session state immediately before queuing `session/prompt` (`SBB-2987-L2`).
                if state.changed_mode.load(Ordering::SeqCst) {
                    return Err(grok::MODE_CHANGED.into());
                }
                if state.closed()
                    || !state
                        .confirmed_session()
                        .as_ref()
                        .is_some_and(|(own, _)| own == session_id)
                {
                    return Err(grok::MODE_UNCONFIRMED.into());
                }
                let prompt_rx = proc.send_async_call("session/prompt", prompt_params)?;
                publish();
                prompt_rx
            }
            // Every other flavour's the same, so a prompt its process has ended before taking publishes no turn that would
            // never end, and the send says so. Antigravity verifies its confirmed session mode and publishes the active
            // turn under `session_state`, so any `current_mode_update` recorded after confirmation is guaranteed to see
            // `active_turns.contains_key(tid) == true` and fail closed (`SBB-2988-L2`).
            (None, None) => {
                if let Some(mode) = antigravity_mode {
                    let map = proc.session_state.lock().unwrap();
                    let state = map.get(session_id);
                    let still_confirmed = state
                        .is_some_and(|s| s.mode.as_deref() == Some(mode.session_mode(s.offers_auto)));
                    if !still_confirmed {
                        return Err(antigravity::MODE_UNCONFIRMED.into());
                    }
                    // Re-verify Gemini-only under the dispatch lock in case the mode RPC returned updated model settings (ADR-0212).
                    if let Some(model) = state
                        .and_then(|s| s.model.as_deref())
                        .filter(|m| !m.trim().is_empty())
                    {
                        if !super::acp_side::is_antigravity_gemini_model(model) {
                            return Err(antigravity::GEMINI_ONLY.into());
                        }
                    }
                    let prompt_rx = proc.send_async_call("session/prompt", prompt_params)?;
                    publish();
                    drop(map);
                    prompt_rx
                } else if flavor == AcpFlavor::Hermes {
                    // Atomically guard prompt dispatch against any pending permission request (ADR-0007).
                    let pending = self.shared.pending_requests.lock().unwrap();
                    if pending.values().any(|request| request.sotto_thread_id == req.thread_id) {
                        return Err(hermes::REQUEST_PENDING.into());
                    }
                    let prompt_rx = proc.send_async_call("session/prompt", prompt_params)?;
                    drop(pending);
                    publish();
                    prompt_rx
                } else {
                    let prompt_rx = proc.send_async_call("session/prompt", prompt_params)?;
                    publish();
                    prompt_rx
                }
            }
        };
        let shared_done = Arc::clone(&self.shared);
        let tid_done = req.thread_id.clone();
        tokio::spawn(async move {
            match prompt_rx.await {
                Ok(Ok(res)) => {
                    let stop = res
                        .get("stopReason")
                        .and_then(Value::as_str)
                        .unwrap_or("end_turn");
                    shared_done.finish_turn(&tid_done, stop);
                }
                Ok(Err(_)) | Err(_) => {
                    shared_done.finish_turn(&tid_done, "error");
                }
            }
        });

        Ok(SendMessageAck {
            message_id,
            turn_id,
            status: "accepted".into(),
            provider_latency_ms: started.elapsed().as_millis() as u64,
        })
    }
}

/// What a Cursor send or change reads of a thread's record, and puts back when it goes no further: the fields they change
/// and the few they read, never the whole record, which carries the thread's history.
#[derive(Debug, Clone, PartialEq)]
struct CursorSettings {
    session_id: String,
    personal: bool,
    runtime_mode: Option<cursor::Mode>,
    model_id: Option<String>,
    /// The model a record Node made before its thread had a session names, where the record has none of its own.
    saved_model: Option<String>,
    reasoning_effort: Option<String>,
}

impl CursorSettings {
    fn of(record: &AcpThreadRecord) -> Self {
        Self {
            session_id: record.session_id.clone(),
            personal: record.extra.get("kind").and_then(Value::as_str) == Some("personal"),
            runtime_mode: record.runtime_mode,
            model_id: record.model_id.clone(),
            saved_model: record.extra.get("modelId").and_then(Value::as_str).map(ToString::to_string),
            reasoning_effort: record.reasoning_effort.clone(),
        }
    }

    /// Whether `record` says what these did of what a send or a change sets.
    fn same(&self, record: &AcpThreadRecord) -> bool {
        self.runtime_mode == record.runtime_mode && self.model_id == record.model_id && self.reasoning_effort == record.reasoning_effort
    }

    fn put_back(&self, record: &mut AcpThreadRecord) {
        record.runtime_mode = self.runtime_mode;
        record.model_id = self.model_id.clone();
        record.reasoning_effort = self.reasoning_effort.clone();
    }
}

impl AcpAdapter {
    /// Keeps a thread's newly started process, unless a disconnect came before this start or while it ran, judged under
    /// the lock a disconnect takes: then the process is stopped and the start fails with `changed`. A process it replaces
    /// is stopped.
    async fn keep_started(&self, thread_id: &str, proc: &Arc<AcpProcess>, generation: u64, changed: &str) -> Result<(), String> {
        let replaced = {
            let mut procs = self.thread_procs.lock().await;
            if generation != self.generation.load(Ordering::SeqCst) || !self.connected() {
                None
            } else {
                self.shared.thread_process.lock().unwrap().insert(thread_id.to_string(), proc.number);
                Some(procs.insert(thread_id.to_string(), Arc::clone(proc)))
            }
        };
        let Some(replaced) = replaced else {
            proc.shutdown().await;
            return Err(changed.into());
        };
        if let Some(replaced) = replaced {
            replaced.shutdown().await;
        }
        Ok(())
    }

    /// The thread's own Cursor process, started in `mode` and holding `session`, the thread's saved session, where it has
    /// one. One started in another mode, holding another session, or that has ended is stopped and replaced, since Cursor
    /// takes its approval mode when it starts (Node's `startProcess`, ADR-0128).
    async fn cursor_process(&self, thread_id: &str, cwd: &Path, mode: cursor::Mode, session: Option<&str>, generation: u64) -> Result<Arc<AcpProcess>, String> {
        let stale = {
            let mut procs = self.thread_procs.lock().await;
            let fits = |proc: &Arc<AcpProcess>| {
                !proc.closed() && proc.cursor_mode == Some(mode) && session.is_some() && proc.opened_session().as_deref() == session
            };
            if let Some(proc) = procs.get(thread_id).filter(|proc| fits(proc)) {
                return Ok(Arc::clone(proc));
            }
            procs.remove(thread_id)
        };
        if let Some(stale) = stale {
            stale.shutdown().await;
        }
        let proc = AcpProcess::spawn(&self.config, Arc::clone(&self.shared), cwd, None, Some(mode), None)?;
        let initialized = match proc.initialize(AcpFlavor::Cursor, self.config.request_timeout_ms).await {
            Ok(initialized) => initialized,
            Err(words) => {
                proc.shutdown().await;
                return Err(words);
            }
        };
        proc.http_tool_servers.store(acp_takes_http_servers(AcpFlavor::Cursor, &initialized), Ordering::SeqCst);
        self.keep_started(thread_id, &proc, generation, cursor::CONNECTION_CHANGED).await?;
        Ok(proc)
    }

    /// Node's `load`, and the session half of its `create-thread`: the thread's session made or loaded on its process. A
    /// session made here is kept for this host only, never written by another thread's save, until the send saves it.
    /// Nothing is saved here, and nothing is sent.
    async fn cursor_open(&self, proc: &AcpProcess, req: &SendMessageRequest, mode: cursor::Mode, saved: Option<&CursorSettings>) -> Result<String, String> {
        let timeout = self.config.request_timeout_ms;
        let session_id = match saved {
            None => {
                let mut record = AcpThreadRecord::created(AcpFlavor::Cursor, &self.shared.data_directory, req, String::new());
                record.runtime_mode = Some(mode);
                let servers = self.tool_servers(proc, &req.thread_id, false).await?;
                let created = proc.call("session/new", json!({ "cwd": req.cwd, "mcpServers": servers }), timeout).await?;
                let sid = created
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .filter(|sid| !sid.is_empty())
                    .ok_or_else(|| cursor::SESSION_NOT_MADE.to_string())?
                    .to_string();
                // Node's record keeps no longer an ID, so a session with one could never be loaded after a rollback.
                if sid.encode_utf16().count() > cursor::MAX_SESSION_ID {
                    return Err(cursor::SESSION_UNKEPT.into());
                }
                proc.record_session_config(&sid, &created);
                record.session_id = sid.clone();
                self.shared.provisional.lock().unwrap().insert(req.thread_id.clone());
                self.shared.records.lock().unwrap().insert(req.thread_id.clone(), record);
                self.shared.native_to_sotto.lock().unwrap().insert(sid.clone(), req.thread_id.clone());
                sid
            }
            Some(saved) => {
                let servers = self.tool_servers(proc, &req.thread_id, saved.personal).await?;
                // Loading replays the session's history, which was shown when it was new.
                proc.replaying.store(true, Ordering::SeqCst);
                let loaded = proc
                    .call("session/load", json!({ "sessionId": saved.session_id, "cwd": req.cwd, "mcpServers": servers }), timeout)
                    .await;
                proc.replaying.store(false, Ordering::SeqCst);
                let loaded = loaded.map_err(|words| if words == cursor::REFUSED { cursor::SESSION_NOT_OPENED.to_string() } else { words })?;
                proc.record_session_config(&saved.session_id, &loaded);
                saved.session_id.clone()
            }
        };
        *proc.opened.lock().unwrap() = Some(session_id.clone());
        Ok(session_id)
    }

    /// Stops a Cursor send that went no further: its process stops, and the thread's record says what it did before the
    /// send, here and on disk, which a session the send made has none of.
    async fn cursor_abandon(&self, thread_id: &str, proc: &Arc<AcpProcess>, saved: Option<&CursorSettings>) {
        if let Some(saved) = saved {
            if let Some(record) = self.shared.records.lock().unwrap().get_mut(thread_id) {
                saved.put_back(record);
            }
        }
        self.abandon_start(thread_id, proc, saved.is_none()).await;
    }

    /// A Cursor send, as Node's `open` and `send` make it: the thread's own process started in the mode the thread shows,
    /// its session made or loaded there, its model and effort set and read back, the thread's record saved with the mode the
    /// process runs in, and only then the prompt. A send that fails any of these sends nothing.
    async fn send_cursor(&self, req: SendMessageRequest) -> Result<SendMessageAck, String> {
        let started = Instant::now();
        let _sending = SendHold::hold(&self.shared, &req.thread_id).ok_or_else(|| cursor::RECEIVING.to_string())?;
        if self.shared.active_turns.lock().unwrap().contains_key(&req.thread_id) {
            return Err(cursor::STILL_WORKING.into());
        }
        if self.shared.has_request(&req.thread_id) {
            return Err(cursor::REQUEST_PENDING.into());
        }
        if !self.connected() {
            return Err(cursor::CONNECT_FIRST.into());
        }
        // A thread this host could not read has a session it would not know of, and would start another.
        if !self.shared.store_readable() {
            return Err(cursor::STORE_UNREADABLE.into());
        }
        let generation = self.generation.load(Ordering::SeqCst);
        let saved = self.shared.records.lock().unwrap().get(&req.thread_id).map(CursorSettings::of);
        // Node's record keeps no longer an ID, so one saved longer is never loaded, as `session/new` never keeps one.
        if saved.as_ref().is_some_and(|saved| saved.session_id.encode_utf16().count() > cursor::MAX_SESSION_ID) {
            return Err(cursor::SAVED_SESSION_UNKEPT.into());
        }
        // The mode the thread shows, or Ask for approval for one Cursor has not. Where the record kept another, as a change
        // whose host save failed leaves the two, the one that lets Cursor do less runs.
        let shown = cursor::Mode::of(req.runtime_mode.as_deref());
        let mode = saved.as_ref().map_or(shown, |saved| shown.min(saved.runtime_mode.unwrap_or(cursor::Mode::Ask)));
        let session = saved.as_ref().map(|saved| saved.session_id.as_str());
        let proc = self.cursor_process(&req.thread_id, Path::new(&req.cwd), mode, session, generation).await?;
        let opened = match proc.opened_session() {
            Some(session) => Ok(session),
            None => self.cursor_open(&proc, &req, mode, saved.as_ref()).await,
        };
        let session_id = match opened {
            Ok(session) => session,
            Err(words) => {
                self.cursor_abandon(&req.thread_id, &proc, saved.as_ref()).await;
                return Err(words);
            }
        };
        let applied = self
            .apply_session_settings(&proc, &req.thread_id, &session_id, req.model_id.as_deref(), req.reasoning_effort.as_deref(), false)
            .await;
        if let Err(words) = applied {
            self.cursor_abandon(&req.thread_id, &proc, saved.as_ref()).await;
            return Err(words);
        }
        if generation != self.generation.load(Ordering::SeqCst) || !self.connected() {
            self.cursor_abandon(&req.thread_id, &proc, saved.as_ref()).await;
            return Err(cursor::CONNECTION_CHANGED.into());
        }
        // The record says the mode the process runs in and the model and effort its session is on, so a Node host after this
        // one starts it the same way. It is saved before the prompt goes, and a save that fails sends nothing. Changed,
        // written and put back under one hold of the records, so no other save writes it first.
        let saved_now = {
            let mut records = self.shared.records.lock().unwrap();
            let changed = records.get_mut(&req.thread_id).map(|entry| {
                entry.runtime_mode = Some(mode);
                saved.as_ref().is_none_or(|saved| !saved.same(entry))
            });
            match changed {
                // Forgotten while it started.
                None => false,
                Some(changed) => !changed || self.shared.write_held(&records, Some(&req.thread_id)).is_ok(),
            }
        };
        if !saved_now {
            self.cursor_abandon(&req.thread_id, &proc, saved.as_ref()).await;
            return Err(cursor::THREAD_NOT_SAVED.into());
        }
        // The record is saved from here: it names a session Cursor made, in the mode the thread shows or a narrower one, and
        // stays whatever becomes of the prompt.
        match self.dispatch_prompt(&proc, &req, &session_id, started) {
            Ok(ack) => Ok(ack),
            Err(words) => {
                self.abandon_start(&req.thread_id, &proc, false).await;
                Err(words)
            }
        }
    }

    /// Node's `configure-thread` for Cursor: the thread's record takes the model, effort and permission mode, checked against
    /// Cursor's catalog, and the model and effort reach Cursor before the next prompt that needs them. A permission mode
    /// alone needs no model. A new mode stops the thread's process, since a process takes its approval mode when it starts,
    /// so the next send starts one in it; never while the thread works. A change the record cannot save is put back and
    /// changes nothing.
    async fn configure_cursor(
        &self,
        thread_id: String,
        model_id: Option<String>,
        runtime_mode: Option<String>,
        provider_mode: Option<String>,
        reasoning_effort: Option<String>,
    ) -> Result<(), String> {
        if provider_mode.is_some() {
            return Err(cursor::MODE_NOT_SUPPORTED.into());
        }
        // A thread whose record this host could not read is not one with no session yet.
        if !self.shared.store_readable() {
            return Err(cursor::STORE_UNREADABLE.into());
        }
        let mode = runtime_mode.as_deref().map(|mode| cursor::Mode::of(Some(mode)));
        let saved = {
            let records = self.shared.records.lock().unwrap();
            records.get(&thread_id).filter(|_| !self.shared.provisional.lock().unwrap().contains(&thread_id)).map(CursorSettings::of)
        };
        let Some(saved) = saved else {
            // A thread with no saved session starts its first one in the settings it then shows. A first send under way has
            // chosen them already, so a change waits until it is done.
            let _quiet = SendHold::hold(&self.shared, &thread_id)
                .ok_or_else(|| if mode.is_some() { cursor::WORKING_MODE_UNCHANGED } else { cursor::SETTINGS_WAIT }.to_string())?;
            return Ok(());
        };
        if !self.connected() {
            return Err(cursor::CONNECT_FIRST.into());
        }
        let (model_id, effort) = if model_id.is_none() && reasoning_effort.is_none() {
            (saved.model_id.clone(), saved.reasoning_effort.clone())
        } else {
            let named = model_id.is_some();
            let wanted = model_id.as_deref().map(raw_model_id).or_else(|| saved.model_id.clone().or_else(|| saved.saved_model.clone()));
            let model = wanted
                .and_then(|raw| self.shared.models.lock().unwrap().iter().find(|model| raw_model_id(&model.id) == raw).cloned())
                .filter(|model| model.ready)
                .ok_or_else(|| cursor::MODEL_UNAVAILABLE.to_string())?;
            // Node's `effortAfterChange`: the effort named, else a newly named model's default, else the one the thread has.
            let effort = match reasoning_effort.as_deref().map(str::trim).filter(|effort| !effort.is_empty()) {
                Some(effort) if model.reasoning_efforts.as_ref().is_some_and(|efforts| efforts.iter().any(|offered| offered == effort)) => Some(effort.to_string()),
                Some(_) => return Err(cursor::EFFORT_UNOFFERED.into()),
                None if named => model.default_reasoning_effort.clone(),
                None => saved.reasoning_effort.clone(),
            };
            (Some(raw_model_id(&model.id)), effort)
        };
        let changes_mode = mode.is_some_and(|mode| Some(mode) != saved.runtime_mode);
        // A new mode waits until the thread is quiet, and holds off any send until the process in the old one is stopped.
        let _changing = if changes_mode {
            let hold = SendHold::hold(&self.shared, &thread_id).ok_or_else(|| cursor::WORKING_MODE_UNCHANGED.to_string())?;
            if self.shared.turn_or_request(&thread_id) {
                return Err(cursor::WORKING_MODE_UNCHANGED.into());
            }
            Some(hold)
        } else {
            None
        };
        // Changed, written and put back on failure under one hold of the records, so no other save writes a change this one
        // could not.
        {
            let mut records = self.shared.records.lock().unwrap();
            let Some(entry) = records.get_mut(&thread_id) else { return Ok(()) };
            let before = CursorSettings::of(entry);
            entry.model_id = model_id;
            entry.reasoning_effort = effort;
            if let Some(mode) = mode {
                entry.runtime_mode = Some(mode);
            }
            let changed = !before.same(entry);
            if changed && self.shared.write_held(&records, None).is_err() {
                if let Some(entry) = records.get_mut(&thread_id) {
                    before.put_back(entry);
                }
                return Err(SETTINGS_NOT_SAVED.into());
            }
        }
        if changes_mode {
            let stopped = self.thread_procs.lock().await.remove(&thread_id);
            if let Some(stopped) = stopped {
                stopped.shutdown().await;
            }
        }
        Ok(())
    }
}

/// What a Grok Build send or change reads of a thread's record, and puts back when it goes no further: the fields they
/// change and the few they read, never the whole record, which carries the thread's origins and history.
#[derive(Debug, Clone, PartialEq)]
struct GrokSettings {
    session_id: String,
    cwd: String,
    personal: bool,
    runtime_mode: Option<grok::Mode>,
    pending_runtime_mode: Option<grok::Mode>,
    settings_confirmed: Option<bool>,
    model_id: Option<String>,
    native_model_id: Option<String>,
    saved_model: Option<String>,
    reasoning_effort: Option<String>,
}

impl GrokSettings {
    fn of(record: &AcpThreadRecord) -> Self {
        Self {
            session_id: record.session_id.clone(),
            cwd: record.cwd.clone(),
            personal: record.extra.get("kind").and_then(Value::as_str) == Some("personal"),
            runtime_mode: record.grok_mode,
            pending_runtime_mode: record.grok_pending_mode,
            settings_confirmed: record.grok_settings_confirmed,
            model_id: record.model_id.clone(),
            native_model_id: record.extra.get("nativeModelId").and_then(Value::as_str).map(ToString::to_string),
            saved_model: record.extra.get("modelId").and_then(Value::as_str).map(ToString::to_string),
            reasoning_effort: record.reasoning_effort.clone(),
        }
    }

    fn effective_mode(&self) -> grok::Mode {
        self.runtime_mode.unwrap_or(grok::Mode::Ask)
    }

    fn same(&self, record: &AcpThreadRecord) -> bool {
        self.runtime_mode == record.grok_mode
            && self.pending_runtime_mode == record.grok_pending_mode
            && self.settings_confirmed == record.grok_settings_confirmed
            && self.model_id == record.model_id
            && self.native_model_id.as_deref() == record.extra.get("nativeModelId").and_then(Value::as_str)
            && self.reasoning_effort == record.reasoning_effort
    }

    fn put_back(&self, record: &mut AcpThreadRecord) {
        record.grok_mode = self.runtime_mode;
        record.grok_pending_mode = self.pending_runtime_mode;
        record.grok_settings_confirmed = self.settings_confirmed;
        record.model_id = self.model_id.clone();
        match &self.native_model_id {
            Some(model) => {
                record.extra.insert("nativeModelId".into(), Value::String(model.clone()));
            }
            None => {
                record.extra.remove("nativeModelId");
            }
        }
        record.reasoning_effort = self.reasoning_effort.clone();
    }
}

impl AcpAdapter {
    /// Spawns a fresh Grok Build process for `thread_id`, validates its handshake and sign-in, and installs it under
    /// `thread_procs` unless a disconnect overtook the start. Any existing process for `thread_id` is stopped first.
    async fn grok_spawn_process(&self, thread_id: &str, cwd: &Path, generation: u64) -> Result<Arc<AcpProcess>, String> {
        let stale = self.thread_procs.lock().await.remove(thread_id);
        if let Some(stale) = stale {
            stale.shutdown().await;
        }
        let state = Arc::new(GrokProcessState::new(thread_id.to_string()));
        let proc = AcpProcess::spawn(&self.config, Arc::clone(&self.shared), cwd, None, None, Some(state))?;
        let initialized = match proc.initialize(AcpFlavor::Grok, self.config.request_timeout_ms).await {
            Ok(initialized) => initialized,
            Err(words) => {
                proc.shutdown().await;
                return Err(words);
            }
        };
        proc.http_tool_servers.store(acp_takes_http_servers(AcpFlavor::Grok, &initialized), Ordering::SeqCst);
        self.keep_started(thread_id, &proc, generation, grok::CONNECTION_CHANGED).await?;
        Ok(proc)
    }

    /// The thread's own Grok Build process, reused only while it is still running, has not changed its mode, and already
    /// holds `session` resident and confirmed in `mode`. Otherwise any older process is stopped and a fresh one started so
    /// `session/load` applies `mode`'s `_meta` to a non-resident session.
    async fn grok_process(
        &self,
        thread_id: &str,
        cwd: &Path,
        mode: grok::Mode,
        session: Option<&str>,
        generation: u64,
    ) -> Result<Arc<AcpProcess>, String> {
        {
            let procs = self.thread_procs.lock().await;
            let fits = |proc: &Arc<AcpProcess>| {
                !proc.closed()
                    && proc.grok.as_deref().is_some_and(|state| {
                        !state.closed()
                            && !state.changed_mode.load(Ordering::SeqCst)
                            && session.is_some_and(|sid| {
                                state.confirmed_session().as_ref().is_some_and(|(own, own_mode)| own == sid && *own_mode == mode)
                            })
                    })
            };
            if let Some(proc) = procs.get(thread_id) {
                if fits(proc) {
                    return Ok(Arc::clone(proc));
                }
                if !proc.closed()
                    && proc.grok.as_deref().is_some_and(|state| !state.closed() && state.has_background_work())
                {
                    return Err(grok::BACKGROUND_WORK.into());
                }
            }
        }
        self.grok_spawn_process(thread_id, cwd, generation).await
    }

    /// Loads `session_id` on `proc` in `mode` while suppressing history replay, confirming the session in the reader
    /// at reply time so any `current_mode_update` before or after the reply is caught in frame order.
    #[allow(clippy::too_many_arguments)]
    async fn grok_load_session(
        &self,
        proc: &AcpProcess,
        state: &GrokProcessState,
        session_id: &str,
        cwd: &str,
        servers: &[Value],
        mode: grok::Mode,
        reject_words: &str,
    ) -> Result<grok::LoadedSession, String> {
        let timeout = self.config.request_timeout_ms;
        proc.replaying.store(true, Ordering::SeqCst);
        let asked_sid = session_id.to_string();
        let loaded = proc
            .call_noting(
                "session/load",
                json!({
                    "sessionId": session_id,
                    "cwd": cwd,
                    "mcpServers": servers,
                    "_meta": mode.policy_meta(),
                }),
                timeout,
                |id| *state.asking.lock().unwrap() = Some((id, Some(asked_sid), mode)),
            )
            .await;
        proc.replaying.store(false, Ordering::SeqCst);
        if state.changed_mode.load(Ordering::SeqCst) {
            return Err(grok::MODE_CHANGED.into());
        }
        let loaded = loaded.map_err(|words| if words == grok::REJECTED { reject_words.to_string() } else { words })?;
        let catalog = grok::validate_session_load(&loaded, session_id, mode)?;
        if state.changed_mode.load(Ordering::SeqCst) {
            return Err(grok::MODE_CHANGED.into());
        }
        Ok(catalog)
    }

    /// Sets and confirms `model_id` and optional `reasoning_effort` on a Grok session, matching Node's `session/set_model`
    /// check (`_meta.model.Ok`) and `session/load` fallback when `model_changed` has not confirmed the requested effort.
    #[allow(clippy::too_many_arguments)]
    async fn grok_set_model(
        &self,
        proc: &AcpProcess,
        state: &GrokProcessState,
        thread_id: &str,
        session_id: &str,
        cwd: &str,
        servers: &[Value],
        mode: grok::Mode,
        model_id: &str,
        reasoning_effort: Option<&str>,
    ) -> Result<(), String> {
        let timeout = self.config.request_timeout_ms;
        let mut params = json!({
            "sessionId": session_id,
            "modelId": model_id,
        });
        if let Some(eff) = reasoning_effort {
            params.as_object_mut().unwrap().insert("_meta".into(), json!({ "reasoningEffort": eff }));
        }
        let res = proc.call("session/set_model", params, timeout).await?;
        if state.changed_mode.load(Ordering::SeqCst) {
            return Err(grok::MODE_CHANGED.into());
        }
        grok::validate_set_model(&res, model_id)?;
        if let Some(eff) = reasoning_effort {
            if state.selected_effort(session_id).as_deref() != Some(eff) {
                let catalog = self
                    .grok_load_session(proc, state, session_id, cwd, servers, mode, grok::EFFORT_UNCONFIRMED)
                    .await?;
                if catalog.current_model_id != model_id || catalog.model_effort(model_id) != Some(eff) {
                    return Err(grok::EFFORT_UNCONFIRMED.into());
                }
            }
        }
        {
            let mut map = proc.session_state.lock().unwrap();
            let entry = map.entry(session_id.to_string()).or_default();
            entry.model = Some(model_id.to_string());
            if let Some(eff) = reasoning_effort {
                entry.effort = Some(eff.to_string());
            }
        }
        if let Some(record) = self.shared.records.lock().unwrap().get_mut(thread_id) {
            record.model_id = Some(model_id.to_string());
            record.extra.insert("nativeModelId".into(), Value::String(model_id.to_string()));
            if let Some(eff) = reasoning_effort {
                record.reasoning_effort = Some(eff.to_string());
            }
        }
        Ok(())
    }

    /// Creates or loads a Grok Build session on a fresh process in `mode`, validates Grok's reply, and confirms the
    /// requested model and reasoning effort. Nothing is saved to disk here, and nothing is sent.
    async fn grok_open(
        &self,
        proc: &AcpProcess,
        state: &GrokProcessState,
        req: &SendMessageRequest,
        mode: grok::Mode,
        saved: Option<&GrokSettings>,
    ) -> Result<String, String> {
        let timeout = self.config.request_timeout_ms;
        let raw_model = req.model_id.as_deref().map(raw_model_id);
        let raw_effort = req
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        match saved {
            None => {
                let mut record = AcpThreadRecord::created(AcpFlavor::Grok, &self.shared.data_directory, req, String::new());
                record.grok_mode = Some(mode);
                record.grok_pending_mode = None;
                // ADR-0214: a record Rust creates leaves settingsConfirmed false so Node rechecks model/settings on rollback.
                record.grok_settings_confirmed = Some(false);
                let servers = self.tool_servers(proc, &req.thread_id, false).await?;
                let created = proc
                    .call_noting(
                        "session/new",
                        json!({
                            "cwd": req.cwd,
                            "mcpServers": servers,
                            "_meta": mode.policy_meta(),
                        }),
                        timeout,
                        |id| *state.asking.lock().unwrap() = Some((id, None, mode)),
                    )
                    .await?;
                if state.changed_mode.load(Ordering::SeqCst) {
                    return Err(grok::MODE_CHANGED.into());
                }
                let (sid, catalog) = grok::validate_session_new(&created, mode)?;
                if state.changed_mode.load(Ordering::SeqCst) {
                    return Err(grok::MODE_CHANGED.into());
                }
                record.session_id = sid.clone();
                record.extra.insert("nativeModelId".into(), Value::String(catalog.current_model_id.clone()));
                self.shared.provisional.lock().unwrap().insert(req.thread_id.clone());
                self.shared.records.lock().unwrap().insert(req.thread_id.clone(), record);
                self.shared.native_to_sotto.lock().unwrap().insert(sid.clone(), req.thread_id.clone());
                {
                    let mut map = proc.session_state.lock().unwrap();
                    let entry = map.entry(sid.clone()).or_default();
                    entry.model = Some(catalog.current_model_id.clone());
                    entry.effort = catalog.model_effort(&catalog.current_model_id).map(ToString::to_string);
                }
                if raw_model.is_some() || raw_effort.is_some() {
                    let target_model = raw_model.as_deref().unwrap_or(&catalog.current_model_id);
                    self.grok_set_model(proc, state, &req.thread_id, &sid, &req.cwd, &servers, mode, target_model, raw_effort.as_deref()).await?;
                }
                Ok(sid)
            }
            Some(saved) => {
                let servers = self.tool_servers(proc, &req.thread_id, saved.personal).await?;
                let catalog = self
                    .grok_load_session(proc, state, &saved.session_id, &req.cwd, &servers, mode, grok::SESSION_NOT_OPENED)
                    .await?;
                {
                    let mut map = proc.session_state.lock().unwrap();
                    let entry = map.entry(saved.session_id.clone()).or_default();
                    entry.model = Some(catalog.current_model_id.clone());
                    entry.effort = catalog.model_effort(&catalog.current_model_id).map(ToString::to_string);
                }
                let model_differs = raw_model.as_deref().is_some_and(|m| m != catalog.current_model_id);
                let effort_differs = raw_effort
                    .as_deref()
                    .is_some_and(|e| catalog.model_effort(raw_model.as_deref().unwrap_or(&catalog.current_model_id)) != Some(e));
                if model_differs || effort_differs {
                    let target_model = raw_model.as_deref().unwrap_or(&catalog.current_model_id);
                    self.grok_set_model(proc, state, &req.thread_id, &saved.session_id, &req.cwd, &servers, mode, target_model, raw_effort.as_deref())
                        .await?;
                } else if let Some(record) = self.shared.records.lock().unwrap().get_mut(&req.thread_id) {
                    record.extra.insert("nativeModelId".into(), Value::String(catalog.current_model_id.clone()));
                    if let Some(mid) = raw_model {
                        record.model_id = Some(mid);
                    }
                    if let Some(eff) = raw_effort {
                        record.reasoning_effort = Some(eff);
                    }
                }
                Ok(saved.session_id.clone())
            }
        }
    }

    /// Stops a Grok Build send that went no further: its process stops, and the thread's record says what it did before the
    /// send, here and on disk, which a session the send made has none of.
    async fn grok_abandon(&self, thread_id: &str, proc: &Arc<AcpProcess>, saved: Option<&GrokSettings>) {
        if let Some(saved) = saved {
            if let Some(record) = self.shared.records.lock().unwrap().get_mut(thread_id) {
                saved.put_back(record);
            }
        }
        self.abandon_start(thread_id, proc, saved.is_none()).await;
    }

    /// A Grok Build send, matching Node's `grok.ts` permission guarantees: rejects unsupported modes and unconfirmed
    /// pending mode changes, runs in `min(shown, saved)` on a process confirmed in that exact mode, fails closed if Grok
    /// does not confirm or changes its own mode, saves the confirmed record before sending, and dispatches the prompt.
    async fn send_grok(&self, req: SendMessageRequest) -> Result<SendMessageAck, String> {
        let started = Instant::now();
        let _sending = SendHold::hold(&self.shared, &req.thread_id).ok_or_else(|| grok::RECEIVING.to_string())?;
        if self.shared.active_turns.lock().unwrap().contains_key(&req.thread_id) {
            return Err(grok::STILL_WORKING.into());
        }
        if self.shared.has_request(&req.thread_id) {
            return Err(grok::REQUEST_PENDING.into());
        }
        if !self.connected() {
            return Err(grok::CONNECT_FIRST.into());
        }
        if !self.shared.store_readable() {
            return Err(grok::STORE_UNREADABLE.into());
        }
        if req.provider_mode.is_some() {
            return Err(grok::MODE_NOT_SUPPORTED.into());
        }
        let shown = match req.runtime_mode.as_deref() {
            None => grok::Mode::Ask,
            Some(mode) => grok::Mode::parse(mode).ok_or_else(|| grok::MODE_NOT_SUPPORTED.to_string())?,
        };
        let generation = self.generation.load(Ordering::SeqCst);
        let saved = self.shared.records.lock().unwrap().get(&req.thread_id).map(GrokSettings::of);
        if saved.as_ref().is_some_and(|saved| saved.pending_runtime_mode.is_some()) {
            return Err(grok::PENDING_MODE_UNCONFIRMED.into());
        }
        // Never run wider than shown or saved: where workspace.json and grok-threads.json disagree (including a
        // sessionless Node record on disk that `AcpThreadRecord::parse` skips), the narrower of the two runs.
        let saved_mode = match saved.as_ref() {
            Some(saved) => Some(saved.effective_mode()),
            None => match crate::providers::read_thread_entry(
                &self.shared.data_directory.join(self.shared.flavor.threads_file()),
                &req.thread_id,
            ) {
                Ok(Some(entry)) => {
                    if entry.get("pendingRuntimeMode").is_some_and(|v| !v.is_null()) {
                        return Err(grok::PENDING_MODE_UNCONFIRMED.into());
                    }
                    Some(grok::Mode::of(entry.get("runtimeMode").and_then(Value::as_str)))
                }
                Ok(None) => None,
                Err(()) => return Err(grok::THREAD_NOT_SAVED.into()),
            },
        };
        let mode = saved_mode.map_or(shown, |saved_mode| shown.min(saved_mode));
        let session = saved.as_ref().map(|saved| saved.session_id.as_str());
        let proc = self.grok_process(&req.thread_id, Path::new(&req.cwd), mode, session, generation).await?;
        let Some(state) = proc.grok.clone() else {
            self.grok_abandon(&req.thread_id, &proc, saved.as_ref()).await;
            return Err(grok::MODE_UNCONFIRMED.into());
        };
        let already_confirmed = state
            .confirmed_session()
            .filter(|(own, own_mode)| session == Some(own.as_str()) && *own_mode == mode)
            .map(|(own, _)| own);
        let session_id = match already_confirmed {
            Some(sid) => {
                // Reused process already confirmed in `(sid, mode)`; only check if model/effort differs from process state.
                let raw_model = req.model_id.as_deref().map(raw_model_id);
                let raw_effort = req
                    .reasoning_effort
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let prev = proc.session_state.lock().unwrap().get(&sid).cloned().unwrap_or_default();
                let model_changed = raw_model.is_some() && raw_model != prev.model;
                let effort_changed = raw_effort.is_some() && raw_effort != prev.effort;
                if model_changed || effort_changed {
                    let target_model = raw_model.as_deref().or(prev.model.as_deref());
                    if let Some(target_model) = target_model {
                        let servers = match self.tool_servers(&proc, &req.thread_id, saved.as_ref().is_some_and(|s| s.personal)).await {
                            Ok(servers) => servers,
                            Err(words) => {
                                self.grok_abandon(&req.thread_id, &proc, saved.as_ref()).await;
                                return Err(words);
                            }
                        };
                        if let Err(words) = self
                            .grok_set_model(&proc, &state, &req.thread_id, &sid, &req.cwd, &servers, mode, target_model, raw_effort.as_deref())
                            .await
                        {
                            self.grok_abandon(&req.thread_id, &proc, saved.as_ref()).await;
                            return Err(if state.changed_mode.load(Ordering::SeqCst) { grok::MODE_CHANGED.into() } else { words });
                        }
                    }
                }
                sid
            }
            None => match self.grok_open(&proc, &state, &req, mode, saved.as_ref()).await {
                Ok(sid) => sid,
                Err(words) => {
                    self.grok_abandon(&req.thread_id, &proc, saved.as_ref()).await;
                    return Err(if state.changed_mode.load(Ordering::SeqCst) { grok::MODE_CHANGED.into() } else { words });
                }
            },
        };
        if state.changed_mode.load(Ordering::SeqCst) {
            self.grok_abandon(&req.thread_id, &proc, saved.as_ref()).await;
            return Err(grok::MODE_CHANGED.into());
        }
        if generation != self.generation.load(Ordering::SeqCst) || !self.connected() {
            self.grok_abandon(&req.thread_id, &proc, saved.as_ref()).await;
            return Err(grok::CONNECTION_CHANGED.into());
        }
        // Save the record before dispatching the prompt; a failed save sends nothing and abandons the start.
        // ADR-0214: Rust-created records keep settingsConfirmed false so Node rechecks model and settings on rollback.
        let saved_now = {
            let mut records = self.shared.records.lock().unwrap();
            let changed = records.get_mut(&req.thread_id).map(|entry| {
                entry.grok_mode = Some(mode);
                entry.grok_pending_mode = None;
                saved.as_ref().is_none_or(|saved| !saved.same(entry))
            });
            match changed {
                None => false,
                Some(changed) => !changed || self.shared.write_held(&records, Some(&req.thread_id)).is_ok(),
            }
        };
        if !saved_now {
            self.grok_abandon(&req.thread_id, &proc, saved.as_ref()).await;
            return Err(grok::THREAD_NOT_SAVED.into());
        }
        // Re-check pending permission requests immediately before dispatch (ADR-0007, Node `grok.ts:1471`),
        // since Grok may have opened a card while `session/load` or `session/set_model` was in flight.
        if self.shared.has_request(&req.thread_id) {
            return Err(grok::REQUEST_PENDING.into());
        }
        match self.dispatch_prompt(&proc, &req, &session_id, started) {
            Ok(ack) => Ok(ack),
            Err(words) => {
                self.abandon_start(&req.thread_id, &proc, false).await;
                Err(if state.changed_mode.load(Ordering::SeqCst) { grok::MODE_CHANGED.into() } else { words })
            }
        }
    }

    /// Node's `configure-thread` for Grok Build (`grok.ts:1351-1430`): only the permission mode changes on an existing
    /// thread, never while the thread is working or has background work running. Persists `pendingRuntimeMode` before
    /// closing the resident session with `_x.ai/session/close` and reloading with the new `_meta` policy, committing the
    /// mode only after `session/load` confirms it. Fails closed and stops the process on any close/load failure.
    async fn configure_grok(
        &self,
        thread_id: String,
        model_id: Option<String>,
        runtime_mode: Option<String>,
        provider_mode: Option<String>,
        reasoning_effort: Option<String>,
    ) -> Result<(), String> {
        if !self.shared.store_readable() {
            return Err(grok::STORE_UNREADABLE.into());
        }
        let saved = {
            let records = self.shared.records.lock().unwrap();
            records
                .get(&thread_id)
                .filter(|_| !self.shared.provisional.lock().unwrap().contains(&thread_id))
                .map(GrokSettings::of)
        };
        let moving_away = saved.is_none()
            && model_id
                .as_deref()
                .and_then(crate::workspace::parse_public_provider_entity_id)
                .is_some_and(|(provider, _, _)| provider != "grok");
        if !moving_away && provider_mode.is_some() {
            return Err(grok::MODE_NOT_SUPPORTED.into());
        }
        let mode = if moving_away {
            None
        } else {
            match runtime_mode.as_deref() {
                Some(mode) => Some(grok::Mode::parse(mode).ok_or_else(|| grok::MODE_NOT_SUPPORTED.to_string())?),
                None => None,
            }
        };
        let Some(saved) = saved else {
            // An unstarted thread will create its first session in the mode it shows; hold off while a first send runs.
            let _quiet = SendHold::hold(&self.shared, &thread_id).ok_or_else(|| grok::WORKING_MODE_UNCHANGED.to_string())?;
            return Ok(());
        };
        if !self.connected() {
            return Err(grok::CONNECT_FIRST.into());
        }
        let recorded_model = saved.model_id.as_deref().or(saved.saved_model.as_deref());
        let changes_model = model_id
            .as_deref()
            .map(raw_model_id)
            .is_some_and(|m| Some(m.as_str()) != recorded_model);
        let changes_effort = reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|e| !e.is_empty())
            .is_some_and(|e| Some(e) != saved.reasoning_effort.as_deref());
        if changes_model || changes_effort {
            return Err(grok::ONLY_PERMISSIONS.into());
        }
        let Some(mode) = mode else {
            return Ok(());
        };
        let _changing = SendHold::hold(&self.shared, &thread_id).ok_or_else(|| grok::WORKING_MODE_UNCHANGED.to_string())?;
        if self.shared.turn_or_request(&thread_id) {
            return Err(grok::WORKING_MODE_UNCHANGED.into());
        }
        let live = {
            let procs = self.thread_procs.lock().await;
            procs.get(&thread_id).cloned().filter(|proc| {
                !proc.closed()
                    && proc
                        .grok
                        .as_deref()
                        .is_some_and(|state| !state.closed() && !state.changed_mode.load(Ordering::SeqCst))
            })
        };
        if live.as_ref().is_some_and(|proc| proc.grok.as_deref().is_some_and(GrokProcessState::has_background_work)) {
            return Err(grok::BACKGROUND_WORK.into());
        }
        let live_matches = live.as_ref().is_none_or(|proc| {
            proc.grok
                .as_deref()
                .and_then(GrokProcessState::confirmed_session)
                .is_some_and(|(own, own_mode)| own == saved.session_id && own_mode == mode)
        });
        if saved.pending_runtime_mode.is_none() && saved.effective_mode() == mode && live_matches {
            return Ok(());
        }

        // Persist pendingRuntimeMode before touching the live session: until session/load confirms the new mode,
        // sends are blocked and a rollback to Node reconciles it on reconnect.
        {
            let mut records = self.shared.records.lock().unwrap();
            let Some(entry) = records.get_mut(&thread_id) else {
                return Ok(());
            };
            let before = GrokSettings::of(entry);
            entry.grok_pending_mode = Some(mode);
            entry.grok_settings_confirmed = Some(false);
            if self.shared.write_held(&records, None).is_err() {
                if let Some(entry) = records.get_mut(&thread_id) {
                    before.put_back(entry);
                }
                return Err(SETTINGS_NOT_SAVED.into());
            }
        }

        let generation = self.generation.load(Ordering::SeqCst);
        let load_cwd = if saved.cwd.is_empty() {
            self.config.data_directory.to_string_lossy().into_owned()
        } else {
            saved.cwd.clone()
        };
        let timeout = self.config.request_timeout_ms;

        // Close the resident session on the thread's live process first (since a resident Grok session can never be
        // narrowed by session/load alone), or start a fresh process where none is running.
        let proc = match live {
            Some(proc) => {
                let Some(state) = proc.grok.clone() else {
                    self.abandon_start(&thread_id, &proc, false).await;
                    return Err(grok::CLOSE_UNCONFIRMED.into());
                };
                let closed = proc
                    .call("_x.ai/session/close", json!({ "sessionId": saved.session_id }), timeout)
                    .await
                    .and_then(|value| grok::validate_session_close(&value));
                if let Err(words) = closed {
                    self.abandon_start(&thread_id, &proc, false).await;
                    return Err(if state.changed_mode.load(Ordering::SeqCst) { grok::MODE_CHANGED.into() } else { words });
                }
                state.clear_confirmed();
                proc
            }
            None => self.grok_spawn_process(&thread_id, Path::new(&load_cwd), generation).await?,
        };
        let Some(state) = proc.grok.clone() else {
            self.abandon_start(&thread_id, &proc, false).await;
            return Err(grok::MODE_UNCONFIRMED.into());
        };
        if generation != self.generation.load(Ordering::SeqCst) || !self.connected() {
            self.abandon_start(&thread_id, &proc, false).await;
            return Err(grok::CONNECTION_CHANGED.into());
        }
        let servers = match self.tool_servers(&proc, &thread_id, saved.personal).await {
            Ok(servers) => servers,
            Err(words) => {
                self.abandon_start(&thread_id, &proc, false).await;
                return Err(words);
            }
        };
        let catalog = match self
            .grok_load_session(&proc, &state, &saved.session_id, &load_cwd, &servers, mode, grok::SESSION_NOT_OPENED)
            .await
        {
            Ok(catalog) => catalog,
            Err(words) => {
                self.abandon_start(&thread_id, &proc, false).await;
                return Err(if state.changed_mode.load(Ordering::SeqCst) { grok::MODE_CHANGED.into() } else { words });
            }
        };
        if generation != self.generation.load(Ordering::SeqCst) || !self.connected() {
            self.abandon_start(&thread_id, &proc, false).await;
            return Err(grok::CONNECTION_CHANGED.into());
        }
        {
            let mut map = proc.session_state.lock().unwrap();
            let entry = map.entry(saved.session_id.clone()).or_default();
            entry.model = Some(catalog.current_model_id.clone());
            entry.effort = catalog.model_effort(&catalog.current_model_id).map(ToString::to_string);
        }
        // Commit the confirmed mode and clear pendingRuntimeMode. Match Node's `confirmLoad` (`grok.ts:856`) and
        // ADR-0214: never mark `settingsConfirmed` true unless the record was already confirmed and the reload's
        // reported model and reasoning effort both match.
        let committed = {
            let mut records = self.shared.records.lock().unwrap();
            let Some(entry) = records.get_mut(&thread_id) else {
                return Ok(());
            };
            let before_commit = GrokSettings::of(entry);
            let recorded_model = entry
                .model_id
                .as_deref()
                .or_else(|| entry.extra.get("modelId").and_then(Value::as_str));
            let model_matches = recorded_model.is_some_and(|m| m == catalog.current_model_id);
            let effort_matches = entry
                .reasoning_effort
                .as_deref()
                .is_none_or(|eff| catalog.model_effort(&catalog.current_model_id) == Some(eff));
            let settings_ok = saved.settings_confirmed.unwrap_or(false) && model_matches && effort_matches;
            entry.grok_mode = Some(mode);
            entry.grok_pending_mode = None;
            entry.grok_settings_confirmed = Some(settings_ok);
            entry.extra.insert("nativeModelId".into(), Value::String(catalog.current_model_id));
            if self.shared.write_held(&records, None).is_err() {
                if let Some(entry) = records.get_mut(&thread_id) {
                    before_commit.put_back(entry);
                }
                false
            } else {
                true
            }
        };
        if !committed {
            self.abandon_start(&thread_id, &proc, false).await;
            return Err(SETTINGS_NOT_SAVED.into());
        }
        Ok(())
    }
}

/// What an Antigravity send or settings change reads of a thread's record, and puts back when it goes no further.
#[derive(Debug, Clone, PartialEq)]
struct AntigravitySettings {
    session_id: String,
    personal: bool,
    runtime_mode: Option<antigravity::Mode>,
    /// The mode explicitly written on disk (`extra["runtimeMode"]`), `None` if missing or unknown on a legacy record.
    disk_mode: Option<antigravity::Mode>,
    model_id: Option<String>,
    saved_model: Option<String>,
    reasoning_effort: Option<String>,
}

impl AntigravitySettings {
    fn of(record: &AcpThreadRecord) -> Self {
        let disk_mode = record
            .extra
            .get("runtimeMode")
            .and_then(Value::as_str)
            .and_then(antigravity::Mode::find);
        Self {
            session_id: record.session_id.clone(),
            personal: record.extra.get("kind").and_then(Value::as_str) == Some("personal"),
            runtime_mode: record.antigravity_mode,
            disk_mode,
            model_id: record.model_id.clone(),
            saved_model: record.extra.get("modelId").and_then(Value::as_str).map(ToString::to_string),
            reasoning_effort: record.reasoning_effort.clone(),
        }
    }

    fn same(&self, record: &AcpThreadRecord) -> bool {
        self.runtime_mode == record.antigravity_mode
            && self.disk_mode == record.antigravity_mode
            && self.model_id == record.model_id
            && self.reasoning_effort == record.reasoning_effort
    }

    fn put_back(&self, record: &mut AcpThreadRecord) {
        record.antigravity_mode = self.runtime_mode;
        match self.disk_mode {
            Some(mode) => {
                record.extra.insert("runtimeMode".into(), Value::String(mode.id().into()));
            }
            None => {
                record.extra.remove("runtimeMode");
            }
        }
        record.model_id = self.model_id.clone();
        record.reasoning_effort = self.reasoning_effort.clone();
    }
}

impl AcpAdapter {
    /// The thread's own Antigravity process, reusing an open healthy process for `session`, or starting a fresh one.
    /// Returns the process and whether an already-open process for this session was reused.
    async fn antigravity_process(
        &self,
        thread_id: &str,
        cwd: &Path,
        session: Option<&str>,
        generation: u64,
    ) -> Result<(Arc<AcpProcess>, bool), String> {
        let stale = {
            let mut procs = self.thread_procs.lock().await;
            let fits = |proc: &Arc<AcpProcess>| {
                !proc.closed() && session.is_some() && proc.opened_session().as_deref() == session
            };
            if let Some(proc) = procs.get(thread_id).filter(|proc| fits(proc)) {
                return Ok((Arc::clone(proc), true));
            }
            procs.remove(thread_id)
        };
        if let Some(stale) = stale {
            stale.shutdown().await;
        }
        let proc = AcpProcess::spawn(&self.config, Arc::clone(&self.shared), cwd, None, None, None)?;
        let initialized = match proc.initialize_with_forms(AcpFlavor::Antigravity, self.config.request_timeout_ms, true).await {
            Ok(initialized) => initialized,
            Err(words) => {
                proc.shutdown().await;
                return Err(words);
            }
        };
        proc.http_tool_servers
            .store(acp_takes_http_servers(AcpFlavor::Antigravity, &initialized), Ordering::SeqCst);
        self.keep_started(thread_id, &proc, generation, antigravity::CONNECTION_CHANGED).await?;
        Ok((proc, false))
    }

    /// Opens an Antigravity session on `proc`: `session/new` for a brand new thread (stored provisionally until the
    /// send confirms settings and saves it), or `session/resume` for an existing one (failing closed if resume fails).
    async fn antigravity_open(
        &self,
        proc: &AcpProcess,
        req: &SendMessageRequest,
        mode: antigravity::Mode,
        saved: Option<&AntigravitySettings>,
    ) -> Result<String, String> {
        let timeout = self.config.request_timeout_ms;
        let session_id = match saved {
            None => {
                let mut record = AcpThreadRecord::created(AcpFlavor::Antigravity, &self.shared.data_directory, req, String::new());
                record.antigravity_mode = Some(mode);
                let servers = self.tool_servers(proc, &req.thread_id, false).await?;
                let created = proc
                    .call_antigravity_config(
                        "session/new",
                        json!({ "cwd": req.cwd, "mcpServers": servers }),
                        timeout,
                        AntigravityPendingConfig::NewSession,
                    )
                    .await?;
                let sid = created
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .filter(|sid| !sid.is_empty())
                    .ok_or_else(|| antigravity::SESSION_NOT_MADE.to_string())?
                    .to_string();
                if sid.encode_utf16().count() > antigravity::MAX_SESSION_ID {
                    return Err(antigravity::SESSION_UNKEPT.into());
                }
                record.session_id = sid.clone();
                self.shared.provisional.lock().unwrap().insert(req.thread_id.clone());
                self.shared.records.lock().unwrap().insert(req.thread_id.clone(), record);
                self.shared.native_to_sotto.lock().unwrap().insert(sid.clone(), req.thread_id.clone());
                sid
            }
            Some(saved) => {
                let servers = self.tool_servers(proc, &req.thread_id, saved.personal).await?;
                proc.call_antigravity_config(
                    "session/resume",
                    json!({ "sessionId": saved.session_id, "cwd": req.cwd, "mcpServers": servers }),
                    timeout,
                    AntigravityPendingConfig::SessionConfig(saved.session_id.clone()),
                )
                .await
                .map_err(|words| if words == antigravity::REFUSED { antigravity::SESSION_NOT_OPENED.to_string() } else { words })?;
                saved.session_id.clone()
            }
        };
        *proc.opened.lock().unwrap() = Some(session_id.clone());
        Ok(session_id)
    }

    /// Puts `proc`'s Antigravity session in the ACP session mode for `mode` and fails closed unless Antigravity
    /// confirms it (Node's `applyMode`, `antigravity.ts`). On freshly opened/resumed sessions (`force_set`), always
    /// issue the wire-ordered mode RPC rather than trusting the open reply alone so any trailing `current_mode_update`
    /// is resolved before dispatch (`SBB-2988-L1`).
    async fn apply_antigravity_mode(
        &self,
        proc: &AcpProcess,
        session_id: &str,
        mode: antigravity::Mode,
        force_set: bool,
    ) -> Result<(), String> {
        let state = proc
            .session_state
            .lock()
            .unwrap()
            .get(session_id)
            .cloned()
            .unwrap_or_default();
        let wanted = mode.session_mode(state.offers_auto);
        if !force_set && state.mode.as_deref() == Some(wanted) {
            return Ok(());
        }
        // Clear any prior cached mode before sending the RPC so a reply that omits mode cannot pass
        // confirmation on a stale open/resume value (`SBB-2988-L1`).
        if let Some(entry) = proc.session_state.lock().unwrap().get_mut(session_id) {
            entry.mode = None;
        }
        let timeout = self.config.request_timeout_ms;
        let rpc_res = if state.mode_is_option {
            proc.call_antigravity_config(
                "session/set_config_option",
                json!({ "sessionId": session_id, "configId": "mode", "value": wanted }),
                timeout,
                AntigravityPendingConfig::SessionConfig(session_id.to_string()),
            )
            .await
        } else {
            proc.call_antigravity_config(
                "session/set_mode",
                json!({ "sessionId": session_id, "modeId": wanted }),
                timeout,
                AntigravityPendingConfig::SetMode {
                    session_id: session_id.to_string(),
                    mode: wanted.to_string(),
                },
            )
            .await
        };
        if let Err(err) = rpc_res {
            // Clear cached mode on any RPC failure/timeout so a subsequent send never trusts stale state.
            if let Some(entry) = proc.session_state.lock().unwrap().get_mut(session_id) {
                entry.mode = None;
            }
            return Err(err);
        }
        let confirmed = proc
            .session_state
            .lock()
            .unwrap()
            .get(session_id)
            .and_then(|s| s.mode.clone());
        if confirmed.as_deref() != Some(wanted) {
            if let Some(entry) = proc.session_state.lock().unwrap().get_mut(session_id) {
                entry.mode = None;
            }
            return Err(antigravity::MODE_UNCONFIRMED.into());
        }
        Ok(())
    }

    /// Reverts a failed Antigravity send before prompt dispatch: restores any pre-existing record fields and stops a
    /// newly created, newly started, or uncertain process (and drops any provisional session).
    async fn antigravity_abandon(
        &self,
        thread_id: &str,
        proc: &Arc<AcpProcess>,
        saved: Option<&AntigravitySettings>,
        reused: bool,
        drop_proc: bool,
    ) {
        if let Some(saved) = saved {
            if let Some(record) = self.shared.records.lock().unwrap().get_mut(thread_id) {
                saved.put_back(record);
            }
        }
        if drop_proc || saved.is_none() || !reused || proc.closed() || !self.connected() {
            self.abandon_start(thread_id, proc, saved.is_none()).await;
        }
    }

    /// An Antigravity send, matching Node's `open` and `send` (ADR-0212): verifies readable state, enforces the
    /// narrower of shown and saved modes, applies model/effort/mode and fails closed if Antigravity does not confirm
    /// them, persists the thread record before dispatching, and only then sends `session/prompt`.
    async fn send_antigravity(&self, req: SendMessageRequest) -> Result<SendMessageAck, String> {
        let started = Instant::now();
        let _sending = SendHold::hold(&self.shared, &req.thread_id).ok_or_else(|| antigravity::RECEIVING.to_string())?;
        if self.shared.active_turns.lock().unwrap().contains_key(&req.thread_id) {
            return Err(antigravity::STILL_WORKING.into());
        }
        if self.shared.has_request(&req.thread_id) {
            return Err(antigravity::REQUEST_PENDING.into());
        }
        if !self.connected() {
            return Err(antigravity::CONNECT_FIRST.into());
        }
        if !self.shared.store_readable() {
            return Err(antigravity::STORE_UNREADABLE.into());
        }
        // Re-check the store and thread bindings on disk directly so a store that became unreadable after startup
        // fails closed even on an unchanged-mode send, and so a sessionless Node record on disk still narrows the mode.
        let disk_entry = crate::providers::thread_record_on_disk(&self.shared.records_path(), &req.thread_id)
            .map_err(|_| antigravity::STORE_UNREADABLE.to_string())?;
        let generation = self.generation.load(Ordering::SeqCst);
        let saved = self.shared.records.lock().unwrap().get(&req.thread_id).map(AntigravitySettings::of);
        if saved.as_ref().is_some_and(|saved| saved.session_id.encode_utf16().count() > antigravity::MAX_SESSION_ID) {
            return Err(antigravity::SAVED_SESSION_UNKEPT.into());
        }
        let disk_model = disk_entry
            .as_ref()
            .and_then(|entry| entry.get("modelId"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let effective_model = req
            .model_id
            .as_deref()
            .map(raw_model_id)
            .or_else(|| saved.as_ref().and_then(|s| s.model_id.clone().or_else(|| s.saved_model.clone())))
            .or(disk_model);
        if let Some(model) = effective_model.as_deref().filter(|m| !m.trim().is_empty()) {
            if !super::acp_side::is_antigravity_gemini_model(model) {
                return Err(antigravity::GEMINI_ONLY.into());
            }
        }
        // Never wider: run in the narrowest of shown, in-memory saved, and on-disk (including sessionless Node) modes.
        let shown = antigravity::Mode::of(req.runtime_mode.as_deref());
        let mut mode = saved
            .as_ref()
            .map_or(shown, |saved| shown.min(saved.runtime_mode.unwrap_or(antigravity::Mode::Ask)));
        if let Some(entry) = disk_entry.as_ref() {
            let disk_mode = antigravity::Mode::of(entry.get("runtimeMode").and_then(Value::as_str));
            mode = mode.min(disk_mode);
        }
        // Enforce the narrowed mode for inbound permission requests immediately before resuming/opening, so a
        // permission received during `session/resume` of a saved-Full/shown-Ask thread can never auto-approve.
        self.shared.sending_mode.lock().unwrap().insert(req.thread_id.clone(), mode);
        let session = saved.as_ref().map(|saved| saved.session_id.as_str());
        let (proc, reused) = self
            .antigravity_process(&req.thread_id, Path::new(&req.cwd), session, generation)
            .await?;
        let opened = match proc.opened_session() {
            Some(session) => Ok(session),
            None => self.antigravity_open(&proc, &req, mode, saved.as_ref()).await,
        };
        let session_id = match opened {
            Ok(session) => session,
            Err(words) => {
                self.antigravity_abandon(&req.thread_id, &proc, saved.as_ref(), reused, false).await;
                return Err(words);
            }
        };
        if let Err(words) = self
            .apply_session_settings(
                &proc,
                &req.thread_id,
                &session_id,
                req.model_id.as_deref(),
                req.reasoning_effort.as_deref(),
                false,
            )
            .await
        {
            self.antigravity_abandon(&req.thread_id, &proc, saved.as_ref(), reused, true).await;
            return Err(words);
        }
        // Enforce Gemini-only even on a model-less send whose session defaulted to a partner model (ADR-0212).
        let active_model = proc
            .session_state
            .lock()
            .unwrap()
            .get(&session_id)
            .and_then(|state| state.model.clone());
        if let Some(model) = active_model.as_deref().filter(|m| !m.trim().is_empty()) {
            if !super::acp_side::is_antigravity_gemini_model(model) {
                self.antigravity_abandon(&req.thread_id, &proc, saved.as_ref(), reused, true).await;
                return Err(antigravity::GEMINI_ONLY.into());
            }
        }
        if let Err(words) = self.apply_antigravity_mode(&proc, &session_id, mode, !reused).await {
            // Drop even a reused process on mode failure/timeout so a lost reply can never leave stale cached state.
            self.antigravity_abandon(&req.thread_id, &proc, saved.as_ref(), reused, true).await;
            return Err(words);
        }
        if generation != self.generation.load(Ordering::SeqCst) || !self.connected() {
            self.antigravity_abandon(&req.thread_id, &proc, saved.as_ref(), reused, true).await;
            return Err(antigravity::CONNECTION_CHANGED.into());
        }
        // Persist the session ID and the narrower running mode before dispatching the prompt; fail closed on save error.
        let store_missing = !self.shared.records_path().exists();
        let saved_now = {
            let mut records = self.shared.records.lock().unwrap();
            let changed = records.get_mut(&req.thread_id).map(|entry| {
                entry.antigravity_mode = Some(mode);
                entry.extra.insert("runtimeMode".into(), Value::String(mode.id().into()));
                store_missing || saved.as_ref().is_none_or(|saved| !saved.same(entry))
            });
            match changed {
                None => false,
                Some(changed) => !changed || self.shared.write_held(&records, Some(&req.thread_id)).is_ok(),
            }
        };
        if !saved_now {
            self.antigravity_abandon(&req.thread_id, &proc, saved.as_ref(), reused, false).await;
            return Err(antigravity::THREAD_NOT_SAVED.into());
        }
        match self.dispatch_prompt_checked(&proc, &req, &session_id, started, Some(mode)) {
            Ok(ack) => Ok(ack),
            Err(words) => {
                if words != antigravity::MODE_UNCONFIRMED {
                    self.abandon_start(&req.thread_id, &proc, false).await;
                }
                Err(words)
            }
        }
    }

    /// Node's `configure-thread` for Antigravity: validates options against the Gemini catalog, saves atomically
    /// (putting back on write failure), delivers permission mode changes to a live session at once (even mid-turn)
    /// and stops the turn if Antigravity refuses, and auto-answers any waiting permission cards allowed by a widened mode.
    async fn configure_antigravity(
        &self,
        thread_id: String,
        model_id: Option<String>,
        runtime_mode: Option<String>,
        provider_mode: Option<String>,
        reasoning_effort: Option<String>,
    ) -> Result<(), String> {
        if !self.shared.store_readable()
            || crate::providers::thread_record_on_disk(&self.shared.records_path(), &thread_id).is_err()
        {
            return Err(antigravity::STORE_UNREADABLE.into());
        }
        // Hold off concurrent send dispatch while changing settings, without blocking mid-turn mode changes
        // (`SendHold` is only held while `send_antigravity` is dispatching, not while a turn is running).
        let _changing = SendHold::hold(&self.shared, &thread_id).ok_or_else(|| antigravity::RECEIVING.to_string())?;
        let saved = {
            let records = self.shared.records.lock().unwrap();
            records
                .get(&thread_id)
                .filter(|_| !self.shared.provisional.lock().unwrap().contains(&thread_id))
                .map(AntigravitySettings::of)
        };
        let moving_away = saved.is_none()
            && model_id
                .as_deref()
                .and_then(crate::workspace::parse_public_provider_entity_id)
                .is_some_and(|(provider, _, _)| provider != "antigravity");
        if !moving_away && provider_mode.is_some() {
            return Err(antigravity::MODE_NOT_SUPPORTED.into());
        }
        let chosen_mode = if moving_away {
            None
        } else {
            match runtime_mode.as_deref() {
                Some(raw) => {
                    let mode = antigravity::Mode::find(raw).ok_or_else(|| antigravity::MODE_NOT_SUPPORTED.to_string())?;
                    if mode == antigravity::Mode::Auto {
                        let models = self.shared.models.lock().unwrap();
                        if !models.is_empty()
                            && !models.iter().any(|m| m.runtime_modes.as_ref().is_some_and(|modes| modes.iter().any(|x| x == "auto")))
                        {
                            return Err(antigravity::MODE_NOT_SUPPORTED.into());
                        }
                    }
                    Some(mode)
                }
                None => None,
            }
        };
        let Some(saved) = saved else {
            // Update a sessionless Node record on disk if present so widening before first send is not undone by
            // `send_antigravity`'s narrowing against the older disk entry. Serialize with `self.shared.records`
            // so concurrent saves on other threads cannot be overwritten.
            if let Some(mode) = chosen_mode {
                let _records_lock = self.shared.records.lock().unwrap();
                if let Some(mut entry) = crate::providers::thread_record_on_disk(&self.shared.records_path(), &thread_id)
                    .map_err(|_| antigravity::STORE_UNREADABLE.to_string())?
                {
                    if let Some(obj) = entry.as_object_mut() {
                        obj.insert("runtimeMode".into(), Value::String(mode.id().into()));
                        crate::providers::put_back_thread_record(&self.shared.records_path(), &thread_id, Some(&entry))
                            .map_err(|_| SETTINGS_NOT_SAVED.to_string())?;
                    }
                }
            }
            return Ok(());
        };
        if !self.connected() {
            return Err(antigravity::CONNECT_FIRST.into());
        }
        let (next_model, next_effort) = if model_id.is_none() && reasoning_effort.is_none() {
            (saved.model_id.clone(), saved.reasoning_effort.clone())
        } else {
            if let Some(m) = model_id.as_deref() {
                if !super::acp_side::is_antigravity_gemini_model(&raw_model_id(m)) {
                    return Err(antigravity::GEMINI_ONLY.into());
                }
            }
            let named = model_id.is_some();
            let wanted = model_id
                .as_deref()
                .map(raw_model_id)
                .or_else(|| saved.model_id.clone().or_else(|| saved.saved_model.clone()));
            let model = wanted
                .and_then(|raw| self.shared.models.lock().unwrap().iter().find(|m| raw_model_id(&m.id) == raw).cloned())
                .filter(|m| m.ready)
                .ok_or_else(|| antigravity::MODEL_UNAVAILABLE.to_string())?;
            let effort = match reasoning_effort.as_deref().map(str::trim).filter(|e| !e.is_empty()) {
                Some(effort) if model.reasoning_efforts.as_ref().is_some_and(|efforts| efforts.iter().any(|offered| offered == effort)) => {
                    Some(effort.to_string())
                }
                Some(_) => return Err(antigravity::EFFORT_UNOFFERED.into()),
                None if named => model.default_reasoning_effort.clone(),
                None => saved.reasoning_effort.clone(),
            };
            (Some(raw_model_id(&model.id)), effort)
        };
        // Persist atomically under the records lock; put back on write failure.
        {
            let mut records = self.shared.records.lock().unwrap();
            let Some(entry) = records.get_mut(&thread_id) else {
                return Ok(());
            };
            let before = AntigravitySettings::of(entry);
            entry.model_id = next_model;
            entry.reasoning_effort = next_effort;
            if let Some(mode) = chosen_mode {
                entry.antigravity_mode = Some(mode);
                entry.extra.insert("runtimeMode".into(), Value::String(mode.id().into()));
            }
            let changed = !before.same(entry);
            if changed && self.shared.write_held(&records, None).is_err() {
                if let Some(entry) = records.get_mut(&thread_id) {
                    before.put_back(entry);
                }
                return Err(SETTINGS_NOT_SAVED.into());
            }
        }
        let Some(mode) = chosen_mode else {
            return Ok(());
        };
        // Deliver the new mode to a running session at once, even mid-turn; if Antigravity refuses or does not confirm
        // it, stop the turn rather than leaving it running on the wider mode (Node's `configure`, `antigravity.ts`).
        let live = {
            let procs = self.thread_procs.lock().await;
            procs.get(&thread_id).filter(|p| !p.closed()).cloned()
        };
        let mut mode_applied = true;
        if let Some(live) = live {
            if let Err(err) = self.apply_antigravity_mode(&live, &saved.session_id, mode, false).await {
                mode_applied = false;
                let was_running = self.shared.active_turns.lock().unwrap().contains_key(&thread_id);
                let cancel = json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": saved.session_id },
                });
                let cancelled = serde_json::to_string(&cancel)
                    .is_ok_and(|encoded| live.stdin_tx.send(encoded).is_ok());
                // Give `agy` a brief window to honor `session/cancel` cleanly; if it ignores cancellation (or was
                // idle, or the mode call went unanswered), shut the live process down so it cannot keep running
                // in the older wider mode.
                let mut still_running = was_running;
                if cancelled && was_running && !antigravity::unanswered(&err) {
                    let deadline = Instant::now() + Duration::from_secs(1);
                    while Instant::now() < deadline {
                        if !self.shared.active_turns.lock().unwrap().contains_key(&thread_id) {
                            still_running = false;
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(15)).await;
                    }
                }
                if !cancelled || still_running || !was_running || antigravity::unanswered(&err) {
                    let mut procs = self.thread_procs.lock().await;
                    if procs.get(&thread_id).is_some_and(|current| Arc::ptr_eq(current, &live)) {
                        procs.remove(&thread_id);
                    }
                    drop(procs);
                    live.shutdown().await;
                    self.shared.lose_thread(&thread_id);
                }
            }
        }
        // If widening succeeded, auto-answer any waiting permission cards on this thread that the new mode allows.
        if mode_applied {
            self.auto_answer_pending_antigravity(&thread_id, mode);
        }
        Ok(())
    }

    /// Auto-answers waiting permission requests on `thread_id` that `mode` now allows, matching Node's `configure`
    /// loop in `antigravity.ts`.
    fn auto_answer_pending_antigravity(&self, thread_id: &str, mode: antigravity::Mode) {
        let mut pending = self.shared.pending_requests.lock().unwrap();
        pending.retain(|request_id, request| {
            if request.sotto_thread_id != thread_id {
                return true;
            }
            let Some(option_id) = antigravity::auto_answer(mode, &request.method, &request.params) else {
                return true;
            };
            if send_antigravity_permission_selection(&request.stdin_tx, &request.raw_id, &option_id) {
                self.shared.emit(ProviderEvent::RequestCleared {
                    thread_id: thread_id.to_string(),
                    request_id: request_id.clone(),
                });
                false
            } else {
                true
            }
        });
    }
}

/// What a Hermes send or change reads of a thread's record, and puts back when it goes no further: the fields they
/// change and the few they read, never the whole record, which carries the thread's history.
#[derive(Debug, Clone, PartialEq)]
struct HermesSettings {
    session_id: String,
    cwd: String,
    personal: bool,
    runtime_mode: Option<Value>,
    model_id: Option<String>,
    reasoning_effort: Option<String>,
}

impl HermesSettings {
    fn of(record: &AcpThreadRecord) -> Self {
        Self {
            session_id: record.session_id.clone(),
            cwd: record.cwd.clone(),
            personal: record.extra.get("kind").and_then(Value::as_str) == Some("personal"),
            runtime_mode: record.extra.get("runtimeMode").cloned(),
            model_id: record.model_id.clone(),
            reasoning_effort: record.reasoning_effort.clone(),
        }
    }

    fn same(&self, record: &AcpThreadRecord) -> bool {
        self.runtime_mode.as_ref() == record.extra.get("runtimeMode")
            && self.model_id == record.model_id
            && self.reasoning_effort == record.reasoning_effort
    }

    fn put_back(&self, record: &mut AcpThreadRecord) {
        match &self.runtime_mode {
            Some(mode) => {
                record.extra.insert("runtimeMode".into(), mode.clone());
            }
            None => {
                record.extra.remove("runtimeMode");
            }
        }
        record.model_id = self.model_id.clone();
        record.reasoning_effort = self.reasoning_effort.clone();
    }
}

impl AcpAdapter {
    /// The thread's own Hermes process, holding `session` where it has one. One holding another session or that has
    /// ended is stopped and replaced (Node's `startProcess`).
    async fn hermes_process(&self, thread_id: &str, cwd: &Path, session: Option<&str>, generation: u64) -> Result<Arc<AcpProcess>, String> {
        let stale = {
            let mut procs = self.thread_procs.lock().await;
            let fits = |proc: &Arc<AcpProcess>| {
                !proc.closed() && session.is_some() && proc.opened_session().as_deref() == session
            };
            if let Some(proc) = procs.get(thread_id).filter(|proc| fits(proc)) {
                return Ok(Arc::clone(proc));
            }
            procs.remove(thread_id)
        };
        if let Some(stale) = stale {
            stale.shutdown().await;
        }
        let proc = AcpProcess::spawn(&self.config, Arc::clone(&self.shared), cwd, None, None, None)?;
        let initialized = match proc.initialize(AcpFlavor::Hermes, self.config.request_timeout_ms).await {
            Ok(initialized) => initialized,
            Err(words) => {
                proc.shutdown().await;
                return Err(words);
            }
        };
        proc.http_tool_servers.store(acp_takes_http_servers(AcpFlavor::Hermes, &initialized), Ordering::SeqCst);
        self.keep_started(thread_id, &proc, generation, hermes::CONNECTION_CHANGED).await?;
        Ok(proc)
    }

    /// Resumes an existing saved Hermes session on `proc` via `session/resume`, skipping replayed history and failing
    /// closed on error.
    async fn hermes_open_saved(&self, proc: &AcpProcess, thread_id: &str, saved: &HermesSettings, cwd: &str) -> Result<String, String> {
        let servers = self.tool_servers(proc, thread_id, saved.personal).await?;
        proc.replaying.store(true, Ordering::SeqCst);
        let resumed = proc
            .call(
                "session/resume",
                json!({ "sessionId": saved.session_id, "cwd": cwd, "mcpServers": servers }),
                self.config.request_timeout_ms,
            )
            .await;
        proc.replaying.store(false, Ordering::SeqCst);
        let resumed = resumed.map_err(|words| {
            if words == hermes::REFUSED || words == hermes::METHOD_NOT_FOUND {
                hermes::SESSION_NOT_OPENED.to_string()
            } else {
                words
            }
        })?;
        proc.record_session_config(&saved.session_id, &resumed);
        *proc.opened.lock().unwrap() = Some(saved.session_id.clone());
        Ok(saved.session_id.clone())
    }

    /// Node's `load` (`session/resume`), and the session half of its `create` (`session/new` + Windows ChatGPT
    /// `session/load`). A session made here stays provisional until its permission mode is confirmed and saved.
    async fn hermes_open(&self, proc: &AcpProcess, req: &SendMessageRequest, saved: Option<&HermesSettings>) -> Result<String, String> {
        let timeout = self.config.request_timeout_ms;
        if let Some(saved) = saved {
            return self.hermes_open_saved(proc, &req.thread_id, saved, &req.cwd).await;
        }
        // A thread whose earlier failed first send could not restore its entry starts from that owed entry.
        let owed = self.shared.put_backs.lock().unwrap().get(&req.thread_id).cloned();
        let mut record = match owed {
            Some(entry) => AcpThreadRecord::created_over(AcpFlavor::Hermes, entry.as_ref(), req, String::new()),
            None => AcpThreadRecord::created(AcpFlavor::Hermes, &self.shared.data_directory, req, String::new()),
        };
        let servers = self.tool_servers(proc, &req.thread_id, false).await?;
        let saved_model = record.extra.get("modelId").and_then(Value::as_str);
        let attach_after_create = hermes_attaches_after_create(cfg!(windows), AcpFlavor::Hermes, !servers.is_empty(), saved_model);
        let created = proc
            .call(
                "session/new",
                json!({
                    "cwd": req.cwd,
                    "mcpServers": if attach_after_create { Vec::new() } else { servers.clone() },
                }),
                timeout,
            )
            .await?;
        let sid = created
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|sid| !sid.is_empty())
            .ok_or_else(|| hermes::SESSION_NOT_MADE.to_string())?
            .to_string();
        // Node's `aliasSchema` keeps at most 512 UTF-16 code units; reject longer IDs so rollback stays intact.
        if sid.encode_utf16().count() > hermes::MAX_SESSION_ID {
            return Err(hermes::SESSION_UNKEPT.into());
        }
        proc.record_session_config(&sid, &created);
        // Bind the provisional session before Windows `session/load` so any permission request arriving during
        // `session/load` is owned by this thread and never dropped.
        record.session_id = sid.clone();
        self.shared.provisional.lock().unwrap().insert(req.thread_id.clone());
        self.shared.records.lock().unwrap().insert(req.thread_id.clone(), record);
        self.shared.native_to_sotto.lock().unwrap().insert(sid.clone(), req.thread_id.clone());
        if attach_after_create {
            let attached = proc
                .call("session/load", json!({ "sessionId": sid, "cwd": req.cwd, "mcpServers": servers }), timeout)
                .await?;
            proc.record_session_config(&sid, &attached);
        }
        *proc.opened.lock().unwrap() = Some(sid.clone());
        Ok(sid)
    }

    /// Sends Hermes's `session/set_mode` (`dont_ask`) and confirms its answer, failing closed on any refusal,
    /// disconnect, timeout, malformed reply or conflicting mode in the response (Node's `applySettings`).
    async fn apply_hermes_mode(&self, proc: &AcpProcess, session_id: &str, mode: hermes::Mode, unconfirmed: &str) -> Result<(), String> {
        let res = proc
            .call(
                "session/set_mode",
                json!({ "sessionId": session_id, "modeId": mode.acp_mode_id() }),
                self.config.request_timeout_ms,
            )
            .await
            .map_err(|_| unconfirmed.to_string())?;
        hermes::confirm_set_mode_result(&res, mode).map_err(|_| unconfirmed.to_string())
    }

    /// Stops a Hermes send or configure that went no further: its process stops, and the thread's record says what it
    /// did before the action, here and on disk, which a session the send made has none of.
    async fn hermes_abandon(&self, thread_id: &str, proc: &Arc<AcpProcess>, saved: Option<&HermesSettings>) {
        if let Some(saved) = saved {
            if let Some(record) = self.shared.records.lock().unwrap().get_mut(thread_id) {
                saved.put_back(record);
            }
        }
        self.abandon_start(thread_id, proc, saved.is_none()).await;
    }

    /// Abandons a failed Hermes setup/configure step and reports `CONNECTION_CHANGED` if a disconnect raced it.
    async fn hermes_fail(
        &self,
        thread_id: &str,
        proc: &Arc<AcpProcess>,
        saved: Option<&HermesSettings>,
        generation: u64,
        words: String,
    ) -> String {
        self.hermes_abandon(thread_id, proc, saved).await;
        if generation != self.generation.load(Ordering::SeqCst) || !self.connected() {
            hermes::CONNECTION_CHANGED.into()
        } else {
            words
        }
    }

    /// Persists Hermes settings under one hold of `records`, comparing against `before` (taken prior to any live
    /// mutation so changes applied in place are always written to disk) and rolling back to `before` on write failure.
    fn save_hermes_settings(
        &self,
        thread_id: &str,
        before: &HermesSettings,
        next_model: Option<String>,
        next_effort: Option<String>,
        mode: Option<hermes::Mode>,
        live_applied: bool,
    ) -> Result<(), String> {
        let path = self.shared.records_path();
        let mut records = self.shared.records.lock().unwrap();
        let Some(entry) = records.get_mut(thread_id) else {
            return Ok(());
        };
        if !live_applied {
            entry.model_id = next_model;
            entry.reasoning_effort = next_effort;
        }
        if let Some(mode) = mode {
            entry.extra.insert("runtimeMode".into(), Value::String(mode.id().into()));
        }
        let disk_entry = crate::providers::thread_record_on_disk(&path, thread_id);
        let Ok(disk_entry) = disk_entry else {
            before.put_back(entry);
            return Err(hermes::STORE_UNREADABLE.into());
        };
        if (!before.same(entry) || disk_entry.is_none()) && self.shared.write_held(&records, None).is_err() {
            if let Some(entry) = records.get_mut(thread_id) {
                before.put_back(entry);
            }
            return Err(SETTINGS_NOT_SAVED.into());
        }
        Ok(())
    }

    /// A Hermes send, matching Node's `create`, `load`, `applySettings` and `send`: refuses unsupported or narrower
    /// modes before starting Hermes, opens (`session/new` or `session/resume`) on the thread's own process, applies and
    /// confirms `session/set_mode` (`dont_ask`), applies model/effort, saves the record, and only then dispatches the
    /// prompt. Any failure stops the process, rolls back any newly written first-send record, and sends nothing.
    async fn send_hermes(&self, req: SendMessageRequest) -> Result<SendMessageAck, String> {
        let started = Instant::now();
        let _sending = SendHold::hold(&self.shared, &req.thread_id).ok_or_else(|| hermes::RECEIVING.to_string())?;
        if self.shared.active_turns.lock().unwrap().contains_key(&req.thread_id) {
            return Err(hermes::STILL_WORKING.into());
        }
        if self.shared.has_request(&req.thread_id) {
            return Err(hermes::REQUEST_PENDING.into());
        }
        if !self.connected() {
            return Err(hermes::CONNECT_FIRST.into());
        }
        if !self.shared.store_readable() {
            return Err(hermes::STORE_UNREADABLE.into());
        }
        if req.provider_mode.is_some() {
            return Err(hermes::MODE_NOT_SUPPORTED.into());
        }
        let mode = hermes::Mode::parse(req.runtime_mode.as_deref())?;
        let saved = self.shared.records.lock().unwrap().get(&req.thread_id).map(HermesSettings::of);
        if saved.as_ref().is_some_and(|saved| saved.session_id.encode_utf16().count() > hermes::MAX_SESSION_ID) {
            return Err(hermes::SAVED_SESSION_UNKEPT.into());
        }
        let path = self.shared.records_path();
        // Never run wider than a saved record's mode either (including a sessionless on-disk record or a non-string
        // `runtimeMode` value, ADR-0004).
        if let Some(saved) = &saved {
            hermes::validate_saved_mode(saved.runtime_mode.as_ref())?;
        } else {
            let owed = self.shared.put_backs.lock().unwrap().get(&req.thread_id).cloned();
            let disk = owed.map_or_else(|| crate::providers::thread_record_on_disk(&path, &req.thread_id), Ok);
            if let Ok(Some(entry)) = disk {
                hermes::validate_saved_mode(entry.get("runtimeMode"))?;
            }
        }
        let made = saved.is_none();
        let generation = self.generation.load(Ordering::SeqCst);
        let session = saved.as_ref().map(|saved| saved.session_id.as_str());
        let proc = self.hermes_process(&req.thread_id, Path::new(&req.cwd), session, generation).await?;
        let opened = match proc.opened_session() {
            Some(session) => Ok(session),
            None => self.hermes_open(&proc, &req, saved.as_ref()).await,
        };
        let session_id = match opened {
            Ok(session) => session,
            Err(words) => {
                return Err(self.hermes_fail(&req.thread_id, &proc, saved.as_ref(), generation, words).await);
            }
        };
        if let Err(words) = self.apply_hermes_mode(&proc, &session_id, mode, hermes::MODE_UNCONFIRMED).await {
            return Err(self.hermes_fail(&req.thread_id, &proc, saved.as_ref(), generation, words).await);
        }
        // Snapshot the thread's on-disk entry BEFORE `apply_session_settings` mutates the shared record so a
        // concurrent save by another thread cannot overwrite the rollback snapshot (ADR-0214).
        let owed = self.shared.put_backs.lock().unwrap().get(&req.thread_id).cloned();
        let pre_settings_disk = owed.map_or_else(|| crate::providers::thread_record_on_disk(&path, &req.thread_id), Ok);
        let applied = self
            .apply_session_settings(&proc, &req.thread_id, &session_id, req.model_id.as_deref(), req.reasoning_effort.as_deref(), false)
            .await;
        if let Err(words) = applied {
            return Err(self.hermes_fail(&req.thread_id, &proc, saved.as_ref(), generation, words).await);
        }
        if generation != self.generation.load(Ordering::SeqCst) || !self.connected() {
            self.hermes_abandon(&req.thread_id, &proc, saved.as_ref()).await;
            return Err(hermes::CONNECTION_CHANGED.into());
        }
        let mut store_err: Option<&str> = None;
        let (saved_now, before_disk) = {
            let mut records = self.shared.records.lock().unwrap();
            let changed = records.get_mut(&req.thread_id).map(|entry| {
                entry.extra.insert("runtimeMode".into(), Value::String(mode.id().into()));
                saved.as_ref().is_none_or(|saved| !saved.same(entry))
            });
            match changed {
                None => (false, None),
                Some(false) => match crate::providers::thread_record_on_disk(&path, &req.thread_id) {
                    Ok(Some(_)) => (true, None),
                    Ok(None) => {
                        let ok = self.shared.write_held(&records, Some(&req.thread_id)).is_ok();
                        (ok, Some(None))
                    }
                    Err(_) => {
                        store_err = Some(hermes::STORE_UNREADABLE);
                        (false, None)
                    }
                },
                Some(true) => {
                    let ok = pre_settings_disk.as_ref().is_ok() && self.shared.write_held(&records, Some(&req.thread_id)).is_ok();
                    (ok, pre_settings_disk.ok())
                }
            }
        };
        if !saved_now {
            self.hermes_abandon(&req.thread_id, &proc, saved.as_ref()).await;
            return Err(store_err.unwrap_or(hermes::THREAD_NOT_SAVED).into());
        }
        let mut words = match self.dispatch_prompt(&proc, &req, &session_id, started) {
            Ok(ack) => return Ok(ack),
            Err(words) => words,
        };
        // No prompt went out: restore the previous on-disk entry (and drop a newly created session binding).
        if let Some(before) = before_disk {
            let mut records = self.shared.records.lock().unwrap();
            if made {
                if let Some(record) = records.remove(&req.thread_id) {
                    self.shared.native_to_sotto.lock().unwrap().remove(&record.session_id);
                }
            } else if let Some(saved) = &saved {
                if let Some(record) = records.get_mut(&req.thread_id) {
                    saved.put_back(record);
                }
            }
            if crate::providers::put_back_thread_record(&path, &req.thread_id, before.as_ref()).is_err() {
                self.shared.put_backs.lock().unwrap().insert(req.thread_id.clone(), before);
                words = hermes::RECORD_NOT_PUT_BACK.to_string();
            }
        }
        // Keep an already-saved process open if dispatch was blocked only by a pending permission card, so the user
        // can answer that card; otherwise abandon the process cleanly.
        if made || words != hermes::REQUEST_PENDING {
            self.abandon_start(&req.thread_id, &proc, made).await;
        }
        Err(words)
    }

    /// Node's `configure` for Hermes: rejects `providerMode` and any `runtimeMode` other than Full access once Hermes
    /// owns or keeps the thread (unstarted threads moving to another provider are not vetoed). Any permission mode
    /// change waits until the thread is quiet, confirms `session/set_mode` (`dont_ask`) with Hermes before saving, and
    /// fails closed if Hermes cannot confirm it.
    async fn configure_hermes(
        &self,
        thread_id: String,
        model_id: Option<String>,
        runtime_mode: Option<String>,
        provider_mode: Option<String>,
        reasoning_effort: Option<String>,
    ) -> Result<(), String> {
        if !self.shared.store_readable() {
            return Err(hermes::STORE_UNREADABLE.into());
        }
        let saved = {
            let records = self.shared.records.lock().unwrap();
            records.get(&thread_id).filter(|_| !self.shared.provisional.lock().unwrap().contains(&thread_id)).map(HermesSettings::of)
        };
        let Some(saved) = saved else {
            let _quiet = SendHold::hold(&self.shared, &thread_id).ok_or_else(|| {
                if runtime_mode.is_some() || provider_mode.is_some() {
                    hermes::WORKING_MODE_UNCHANGED
                } else {
                    hermes::SETTINGS_WAIT
                }
                .to_string()
            })?;
            // An unstarted Hermes thread moving onto another provider's model takes that destination provider's modes.
            let moving_elsewhere = model_id
                .as_deref()
                .and_then(crate::workspace::parse_public_provider_entity_id)
                .is_some_and(|(prov, _, _)| prov != "hermes");
            if moving_elsewhere {
                return Ok(());
            }
            if provider_mode.is_some() {
                return Err(hermes::MODE_NOT_SUPPORTED.into());
            }
            if let Some(chosen) = runtime_mode.as_deref() {
                hermes::Mode::parse_explicit(chosen)?;
            }
            return Ok(());
        };
        if provider_mode.is_some() {
            return Err(hermes::MODE_NOT_SUPPORTED.into());
        }
        let mode = match runtime_mode.as_deref() {
            Some(chosen) => Some(hermes::Mode::parse_explicit(chosen)?),
            None => None,
        };
        if !self.connected() {
            return Err(hermes::CONNECT_FIRST.into());
        }
        let raw_model = model_id.as_deref().map(raw_model_id);
        let raw_effort = reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let next_model = raw_model.clone().or_else(|| saved.model_id.clone());
        let next_effort = raw_effort.clone().or_else(|| saved.reasoning_effort.clone());
        let settings_change = next_model != saved.model_id || next_effort != saved.reasoning_effort;
        let mode_changes = mode.is_some_and(|m| saved.runtime_mode.as_ref().and_then(Value::as_str) != Some(m.id()));
        // Any permission mode configuration waits until the thread is quiet, and holds off sends while applying.
        let _changing = if mode.is_some() {
            let hold = SendHold::hold(&self.shared, &thread_id).ok_or_else(|| hermes::WORKING_MODE_UNCHANGED.to_string())?;
            if self.shared.turn_or_request(&thread_id) {
                return Err(hermes::WORKING_MODE_UNCHANGED.into());
            }
            Some(hold)
        } else {
            None
        };
        if mode_changes {
            // Repairing a legacy record whose saved mode differed from Full access: resume on a fresh process, confirm
            // `session/set_mode` (`dont_ask`) with Hermes first, and save only once confirmed.
            if saved.session_id.encode_utf16().count() > hermes::MAX_SESSION_ID {
                return Err(hermes::SAVED_SESSION_UNKEPT.into());
            }
            let generation = self.generation.load(Ordering::SeqCst);
            let cwd = if saved.cwd.is_empty() {
                self.config.data_directory.to_string_lossy().into_owned()
            } else {
                saved.cwd.clone()
            };
            let proc = self.hermes_process(&thread_id, Path::new(&cwd), None, generation).await?;
            if let Err(words) = self.hermes_open_saved(&proc, &thread_id, &saved, &cwd).await {
                return Err(self.hermes_fail(&thread_id, &proc, Some(&saved), generation, words).await);
            }
            if let Err(words) = self.apply_hermes_mode(&proc, &saved.session_id, hermes::Mode::Full, hermes::MODE_CHANGE_UNCONFIRMED).await {
                return Err(self.hermes_fail(&thread_id, &proc, Some(&saved), generation, words).await);
            }
            let mut live_applied = false;
            if settings_change {
                if let Err(words) = self
                    .apply_session_settings(&proc, &thread_id, &saved.session_id, model_id.as_deref(), reasoning_effort.as_deref(), false)
                    .await
                {
                    let words = if words == hermes::MODE_UNCONFIRMED {
                        hermes::MODE_CHANGE_UNCONFIRMED.into()
                    } else {
                        words
                    };
                    return Err(self.hermes_fail(&thread_id, &proc, Some(&saved), generation, words).await);
                }
                live_applied = true;
            }
            if generation != self.generation.load(Ordering::SeqCst) || !self.connected() {
                self.hermes_abandon(&thread_id, &proc, Some(&saved)).await;
                return Err(hermes::CONNECTION_CHANGED.into());
            }
            if let Err(words) = self.save_hermes_settings(&thread_id, &saved, next_model, next_effort, mode, live_applied) {
                self.hermes_abandon(&thread_id, &proc, Some(&saved)).await;
                return Err(words);
            }
            return Ok(());
        }
        // If a live process is open and idle (and the saved record allows Full access), confirm `session/set_mode`
        // (`dont_ask`) and apply model/effort in place, failing closed if Hermes rejects or fails to confirm.
        let mut live_applied = false;
        let saved_allows_full = hermes::validate_saved_mode(saved.runtime_mode.as_ref()).is_ok();
        if (mode.is_some() || settings_change) && saved_allows_full {
            let _live_hold = if _changing.is_none() {
                SendHold::hold(&self.shared, &thread_id)
            } else {
                None
            };
            let live_ok = _changing.is_some() || _live_hold.is_some();
            if live_ok && !self.shared.turn_or_request(&thread_id) {
                let proc = {
                    let procs = self.thread_procs.lock().await;
                    procs.get(&thread_id).filter(|p| !p.closed()).cloned()
                };
                if let Some(proc) = proc {
                    if let Err(words) = self.apply_hermes_mode(&proc, &saved.session_id, hermes::Mode::Full, hermes::MODE_CHANGE_UNCONFIRMED).await {
                        self.abandon_start(&thread_id, &proc, false).await;
                        return Err(words);
                    }
                    if settings_change {
                        if let Err(words) = self
                            .apply_session_settings(&proc, &thread_id, &saved.session_id, model_id.as_deref(), reasoning_effort.as_deref(), false)
                            .await
                        {
                            if let Some(record) = self.shared.records.lock().unwrap().get_mut(&thread_id) {
                                saved.put_back(record);
                            }
                            if words == hermes::MODE_UNCONFIRMED {
                                self.abandon_start(&thread_id, &proc, false).await;
                                return Err(hermes::MODE_CHANGE_UNCONFIRMED.into());
                            }
                            return Err(words);
                        }
                        live_applied = true;
                    }
                }
            }
        }
        self.save_hermes_settings(&thread_id, &saved, next_model, next_effort, mode, live_applied)
    }
}

impl AcpAdapter {
    /// What every flavour but Devin connects by: its client started in Sotto's data folder, asked for its version and
    /// models, and stopped.
    async fn probe_catalog(&self) -> Result<(String, Vec<AgentModel>), String> {
        let flavor = self.config.flavor;
        {
            // Cursor's and Grok's catalogs run on a process of their own (Node's `readCatalog` / `probe`).
            let probe = AcpProcess::spawn(
                &self.config,
                Arc::clone(&self.shared),
                &self.config.data_directory,
                None,
                None,
                None,
            )?;
            let init = probe
                .initialize_with_forms(flavor, self.config.request_timeout_ms, flavor != AcpFlavor::Antigravity)
                .await;
            let init = match init {
                Ok(v) => v,
                Err(e) => {
                    probe.shutdown().await;
                    return Err(e);
                }
            };

            let version = init
                .get("_meta")
                .and_then(|m| m.get("agentVersion"))
                .or_else(|| init.get("agentInfo").and_then(|a| a.get("version")))
                .and_then(Value::as_str)
                .unwrap_or("1.0.0")
                .to_string();

            let models = match flavor {
                AcpFlavor::Grok => extract_grok_models(&init),
                AcpFlavor::Cursor => {
                    let res = probe
                        .call(
                            "cursor/list_available_models",
                            json!({}),
                            self.config.request_timeout_ms,
                        )
                        .await
                        .unwrap_or_default();
                    let (models, effort_options) = extract_cursor_models(&res);
                    *self.shared.effort_options.lock().unwrap() = effort_options;
                    models
                }
                AcpFlavor::Antigravity => {
                    let created = match probe
                        .call(
                            "session/new",
                            json!({
                                "cwd": self.config.data_directory.to_string_lossy(),
                                "mcpServers": [],
                            }),
                            self.config.request_timeout_ms,
                        )
                        .await
                    {
                        Ok(created) => created,
                        Err(err) => {
                            probe.shutdown().await;
                            return Err(err);
                        }
                    };
                    let scratch_sid = created.get("sessionId").and_then(Value::as_str).map(ToString::to_string);
                    let (models, effort_options) =
                        extract_antigravity_models(&probe, &created, self.config.request_timeout_ms).await;
                    let cleanup_scratch = || {
                        if let Some(sid) = scratch_sid.as_deref() {
                            let app_data = self.config.data_directory.join("antigravity").join("gemini").join("antigravity-acp");
                            super::acp_side::remove_antigravity_session_files(&app_data, sid);
                        }
                    };
                    if models.is_empty() {
                        probe.shutdown().await;
                        cleanup_scratch();
                        return Err("Antigravity listed no models for this account. Sign in again, then connect. Your threads are kept.".into());
                    }
                    *self.shared.effort_options.lock().unwrap() = effort_options;
                    probe.shutdown().await;
                    cleanup_scratch();
                    return Ok((version, models));
                }
                // Devin connects by `devin_catalog`, never on a process without its profile.
                AcpFlavor::Devin => Vec::new(),
                AcpFlavor::Hermes => vec![AgentModel {
                    id: public_provider_entity_id("hermes", "model", "default"),
                    name: "Hermes Default".into(),
                    provider: "Hermes".into(),
                    provider_id: "hermes".into(),
                    ready: true,
                    default_reasoning_effort: None,
                    reasoning_efforts: None,
                    // Node's `HERMES_RUNTIME_MODES`: Full access is the only mode Sotto runs Hermes in.
                    runtime_modes: Some(hermes::Mode::ALL.map(|mode| mode.id().to_string()).to_vec()),
                    provider_modes: None,
                    supports_images: Some(false),
                }],
            };
            probe.shutdown().await;
            Ok((version, models))
        }
    }
}

impl ProviderAdapter for AcpAdapter {
    fn use_thread_tools(&self, tools: ThreadTools) {
        *self.shared.thread_tools.lock().unwrap() = tools;
    }

    /// Lets go of a deleted thread's alias record (ADR-0140 decision 4), as Node's adapter `forgetThread` removes it:
    /// its entry in this provider's `*-threads.json` goes, under the records lock so no save from an earlier copy
    /// writes it back, and so does the adapter's own map to it.
    fn forget_thread(&self, thread_id: &str) {
        let shared = &self.shared;
        let mut records = shared.records.lock().unwrap();
        records.remove(thread_id);
        shared.put_backs.lock().unwrap().remove(thread_id);
        crate::providers::forget_thread_record(&shared.data_directory.join(shared.flavor.threads_file()), thread_id);
        drop(records);
        shared.native_to_sotto.lock().unwrap().retain(|_, sotto| sotto != thread_id);
        shared.thread_commands.lock().unwrap().remove(thread_id);
        shared.thread_process.lock().unwrap().remove(thread_id);
    }

    fn id(&self) -> &str {
        self.config.flavor.id()
    }

    fn name(&self) -> &str {
        self.config.flavor.name()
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
            let flavor = self.config.flavor;
            let record_err = |err: String| {
                let status = AgentProviderStatus {
                    id: flavor.id().into(),
                    name: flavor.name().into(),
                    connection: "error".into(),
                    version: String::new(),
                    capabilities: acp_capabilities(),
                    error: Some(err.clone()),
                };
                *self.shared.status.lock().unwrap() = status.clone();
                let models = self.shared.models.lock().unwrap().clone();
                let upd = self.shared.client_update.lock().unwrap().clone();
                self.shared.emit(ProviderEvent::StatusChanged {
                    provider_id: flavor.id().into(),
                    status,
                    models,
                    client_update: upd,
                });
                err
            };
            let (version, models) = if flavor == AcpFlavor::Devin {
                // Devin is never started without its owned profile, not even to list its models (ADR-0022).
                self.devin_catalog().await.map_err(devin::plain).map_err(record_err)?
            } else if flavor == AcpFlavor::Cursor {
                // Cursor's own words never reach the provider's row (Node's `connect`).
                self.probe_catalog().await.map_err(cursor::plain_connect).map_err(record_err)?
            } else if flavor == AcpFlavor::Grok {
                // Grok's own wire error text never reaches the provider's row (Node's `connect`).
                self.probe_catalog().await.map_err(grok::plain_connect).map_err(record_err)?
            } else if flavor == AcpFlavor::Antigravity {
                // Antigravity's own words never reach the provider's row (Node's `connect`).
                self.probe_catalog().await.map_err(antigravity::plain_connect).map_err(record_err)?
            } else if flavor == AcpFlavor::Hermes {
                // Hermes's own words never reach the provider's row (Node's `connect`).
                self.probe_catalog().await.map_err(hermes::plain_connect).map_err(record_err)?
            } else {
                self.probe_catalog().await.map_err(record_err)?
            };

            let status = AgentProviderStatus {
                id: flavor.id().into(),
                name: flavor.name().into(),
                connection: "connected".into(),
                version: version.clone(),
                capabilities: acp_capabilities(),
                error: None,
            };
            let upd = ClientUpdateRow {
                id: flavor.id().into(),
                installed: installed_version(flavor, &version),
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
                provider_id: flavor.id().into(),
                status,
                models,
                client_update: Some(upd),
            });
            Ok(())
        })
    }

    fn client_updated(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let flavor = self.config.flavor;
            if self.shared.status.lock().unwrap().connection != "connected" {
                return Ok(());
            }
            let label = flavor.name();
            let missing = format!("{label} was updated, but Sotto cannot find it now. Threads that are working carry on and nothing was lost. Check the {label} install, then connect {label} again.");
            let silent = format!("{label} was updated, but the new version did not answer. Threads that are working carry on and nothing was lost. Connect {label} again to try the new version.");
            let version = if flavor == AcpFlavor::Devin {
                // Devin's version is read from its CLI, which never starts a session without the owned profile.
                let launch = self.config.launch().ok_or(missing)?;
                Some(self.devin_cli(&launch).version().await.map_err(|_| silent)?).map(|version| format!("{version} / ACP 1"))
            } else {
                let probe = AcpProcess::spawn(&self.config, Arc::clone(&self.shared), &self.config.data_directory, None, None, None).map_err(|_| missing)?;
                let init = probe.initialize(flavor, self.config.request_timeout_ms).await;
                probe.shutdown().await;
                let init = init.map_err(|_| silent)?;
                init.get("_meta")
                    .and_then(|m| m.get("agentVersion"))
                    .or_else(|| init.get("agentInfo").and_then(|a| a.get("version")))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
            };
            let mut status_guard = self.shared.status.lock().unwrap();
            if status_guard.connection != "connected" {
                return Ok(());
            }
            if let Some(ref v) = version {
                status_guard.version = v.clone();
                if let Some(upd) = self.shared.client_update.lock().unwrap().as_mut() {
                    upd.installed = installed_version(flavor, v);
                }
            }
            let status = status_guard.clone();
            drop(status_guard);
            let models = self.shared.models.lock().unwrap().clone();
            self.shared.emit(ProviderEvent::StatusChanged {
                provider_id: flavor.id().into(),
                status,
                models,
                client_update: None,
            });
            Ok(())
        })
    }

    fn disconnect(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            // Disconnected and a new generation under the lock a start's insert takes, before the drain, so a start that
            // inserts after it sees both while the drained processes are still stopping.
            let procs: Vec<_> = {
                let mut procs = self.thread_procs.lock().await;
                self.generation.fetch_add(1, Ordering::SeqCst);
                self.shared.status.lock().unwrap().connection = "disconnected".into();
                procs.drain().collect()
            };
            let stopped: HashSet<u64> = procs.iter().map(|(_, p)| p.number).collect();
            for (_, p) in procs {
                p.shutdown().await;
            }
            // Withdrawn here as well as when each one's output ends, so a connect right after finds no card left behind.
            self.shared.withdraw_requests(|request| stopped.contains(&request.process));
            let mut status = self.shared.status.lock().unwrap().clone();
            status.connection = "disconnected".into();
            *self.shared.status.lock().unwrap() = status.clone();
            let models = self.shared.models.lock().unwrap().clone();
            let upd = self.shared.client_update.lock().unwrap().clone();
            self.shared.emit(ProviderEvent::StatusChanged {
                provider_id: self.config.flavor.id().into(),
                status,
                models,
                client_update: upd,
            });
            Ok(())
        })
    }

    /// Every ACP provider on the Rust host now runs in the permission mode its thread shows (`send_grok`, `send_devin`,
    /// `send_cursor`, `send_antigravity`, `send_hermes`).
    fn session_mode(&self, thread_id: &str, started: bool, _saved: Option<&str>) -> SessionMode {
        // An unreadable provider store (at startup or later on disk) may still hold a session for this thread,
        // so report StoreUnreadable first instead of claiming NoSession or a misleading session-exists refusal.
        if !self.shared.store_readable() {
            return SessionMode::StoreUnreadable(self.config.flavor.store_unreadable());
        }
        if !started && !self.shared.records.lock().unwrap().contains_key(thread_id) {
            let store_path = self.shared.data_directory.join(self.config.flavor.threads_file());
            match fs::read_to_string(&store_path) {
                Ok(raw) if !raw.trim().is_empty() && serde_json::from_str::<Value>(&raw).is_err() => {
                    return SessionMode::StoreUnreadable(self.config.flavor.store_unreadable());
                }
                Err(err) if err.kind() != std::io::ErrorKind::NotFound => {
                    return SessionMode::StoreUnreadable(self.config.flavor.store_unreadable());
                }
                _ => {}
            }
            return SessionMode::NoSession;
        }
        SessionMode::Follows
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
            if self.config.flavor == AcpFlavor::Devin {
                return self.send_devin(req).await.map_err(devin::plain);
            }
            if self.config.flavor == AcpFlavor::Cursor {
                return self.send_cursor(req).await.map_err(cursor::plain);
            }
            if self.config.flavor == AcpFlavor::Grok {
                return self.send_grok(req).await.map_err(grok::plain);
            }
            if self.config.flavor == AcpFlavor::Antigravity {
                return self.send_antigravity(req).await.map_err(antigravity::plain);
            }
            if self.config.flavor == AcpFlavor::Hermes {
                return self.send_hermes(req).await.map_err(hermes::plain);
            }
            let started = Instant::now();
            let flavor = self.config.flavor;
            // A thread this host could not read has a session it would not know of, and would start another.
            if !self.shared.store_readable() {
                return Err(flavor.store_unreadable().into());
            }
            let existing = self
                .shared
                .records
                .lock()
                .unwrap()
                .get(&req.thread_id)
                .cloned();
            let cwd_path = PathBuf::from(&req.cwd);
            let proc = self.ensure_thread_process(&req.thread_id, &cwd_path).await?;
            let session_id = match existing {
                None => {
                    // The record carries what Node's schema requires, so Node reads it after a rollback (ADR-0214).
                    // The model is the one the thread asked for, or the one Node saved for it; Node confirms it again
                    // when it next loads the session.
                    let mut record = AcpThreadRecord::created(flavor, &self.shared.data_directory, &req, String::new());
                    let servers = self.tool_servers(&proc, &req.thread_id, false).await?;
                    let saved_model = record.extra.get("modelId").and_then(Value::as_str);
                    let attach_after_create = hermes_attaches_after_create(cfg!(windows), flavor, !servers.is_empty(), saved_model);
                    let params = json!({
                        "cwd": req.cwd,
                        "mcpServers": if attach_after_create { Vec::new() } else { servers.clone() },
                    });
                    let created = proc
                        .call("session/new", params, self.config.request_timeout_ms)
                        .await?;
                    let sid = created
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .ok_or_else(|| format!("{} session/new returned no sessionId.", flavor.name()))?
                        .to_string();
                    proc.record_session_config(&sid, &created);
                    if attach_after_create {
                        let attached = proc
                            .call("session/load", json!({ "sessionId": sid, "cwd": req.cwd, "mcpServers": servers }), self.config.request_timeout_ms)
                            .await?;
                        proc.record_session_config(&sid, &attached);
                    }
                    record.session_id = sid.clone();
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
                    // Ensure loaded on this process (e.g. after restart).
                    let load_method = if flavor == AcpFlavor::Antigravity {
                        "session/resume"
                    } else {
                        "session/load"
                    };
                    let personal = rec.extra.get("kind").and_then(Value::as_str) == Some("personal");
                    let servers = self.tool_servers(&proc, &req.thread_id, personal).await?;
                    let params = json!({
                        "sessionId": rec.session_id,
                        "cwd": req.cwd,
                        "mcpServers": servers,
                    });
                    if let Ok(loaded) = proc
                        .call(load_method, params, self.config.request_timeout_ms)
                        .await
                    {
                        proc.record_session_config(&rec.session_id, &loaded);
                    }
                    rec.session_id
                }
            };

            // Apply requested model and reasoning effort via this ACP flavor's session call before sending.
            self.apply_session_settings(
                &proc,
                &req.thread_id,
                &session_id,
                req.model_id.as_deref(),
                req.reasoning_effort.as_deref(),
                true,
            )
            .await?;
            self.dispatch_prompt(&proc, &req, &session_id, started)
        })
    }

    fn answer_request(&self, req: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let (pending, result) = {
                let mut map = self.shared.pending_requests.lock().unwrap();
                let Some(existing) = map.get(&req.request_id) else {
                    return Err(format!("No pending {} request matches that ID.", self.config.flavor.name()));
                };
                // Validate before taking the card off the adapter so a refused approval (such as an Antigravity
                // always-only permission with no `allow_once` option) leaves the card waiting on the user.
                let result = try_build_acp_response_payload(
                    self.config.flavor,
                    &existing.method,
                    &existing.params,
                    &req,
                )?;
                let pending = map.remove(&req.request_id).unwrap();
                (pending, result)
            };
            let frame = json!({
                "jsonrpc": "2.0",
                "id": pending.raw_id,
                "result": result,
            });
            let sent = serde_json::to_string(&frame)
                .map_err(|e| e.to_string())
                .and_then(|encoded| pending.stdin_tx.send(encoded).map_err(|_| format!("{} process closed before receiving the answer.", self.config.flavor.name())));
            // Taken off the adapter either way, so cleared from the thread either way: an answer its ended process could not
            // take leaves no card behind.
            self.shared.emit(ProviderEvent::RequestCleared {
                thread_id: pending.sotto_thread_id,
                request_id: req.request_id,
            });
            sent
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
                .ok_or_else(|| format!("{} has no active session for this thread.", self.config.flavor.name()))?;
            let proc = {
                let map = self.thread_procs.lock().await;
                map.get(&thread_id).cloned()
            }
            .ok_or_else(|| format!("{} thread process is not running.", self.config.flavor.name()))?;

            // `session/cancel` is a notification in ACP (Devin also accepts an id; sending as
            // notification/call completes the pending `session/prompt`).
            let frame = json!({
                "jsonrpc": "2.0",
                "id": proc.next_id.fetch_add(1, Ordering::Relaxed),
                "method": "session/cancel",
                "params": { "sessionId": sid },
            });
            if let Ok(encoded) = serde_json::to_string(&frame) {
                let _ = proc.stdin_tx.send(encoded);
            }
            Ok(())
        })
    }

    /// Node's Grok, Cursor and Antigravity `writeShortText`: a short-lived side call on this thread's model in its folder,
    /// with tools disabled and isolated from the thread's session. Nothing is written while disconnected, for a personal
    /// thread or one with no confirmed provider session, or by Devin and Hermes (which write nothing in Node).
    fn write_short_text(&self, thread_id: String, prompt: crate::side_writing::ShortTextPrompt) -> BoxFuture<'_, Result<Option<String>, String>> {
        Box::pin(async move {
            let flavor = self.config.flavor;
            if !matches!(flavor, AcpFlavor::Grok | AcpFlavor::Cursor | AcpFlavor::Antigravity)
                || self.shared.status.lock().unwrap().connection != "connected"
            {
                return Ok(None);
            }
            let Some(record) = self.shared.records.lock().unwrap().get(&thread_id).cloned() else {
                return Ok(None);
            };
            if record.extra.get("kind").and_then(Value::as_str) == Some("personal") {
                return Ok(None);
            }
            let extra_model = record.extra.get("modelId").and_then(Value::as_str).map(String::from);
            let model = if flavor == AcpFlavor::Grok {
                // Node's `nativeModelId ?? modelId`.
                record
                    .extra
                    .get("nativeModelId")
                    .and_then(Value::as_str)
                    .map(String::from)
                    .or(record.model_id)
                    .or(extra_model)
            } else {
                record.model_id.or(extra_model)
            };
            let Some(model) = model.filter(|m| !m.trim().is_empty()) else {
                return Ok(None);
            };
            let cwd = crate::worktree_reclaim::existing_folder(&record.cwd)?;
            match flavor {
                AcpFlavor::Grok => {
                    let writing = self.config.data_directory.join("writing").join("grok");
                    let run = super::grok_side::SideRun {
                        prompt: &prompt,
                        model: &model,
                        cwd: Path::new(&cwd),
                        deadline: self.config.side_writing_deadline,
                        homes_folder: &writing,
                    };
                    super::grok_side::write(self.config.launch().as_ref(), &self.config.prefix_args, run).await.map(Some)
                }
                AcpFlavor::Cursor => {
                    let Some(launch) = self.config.launch() else {
                        return Ok(None);
                    };
                    let run = super::acp_side::SideRun {
                        prompt: &prompt,
                        model: &model,
                        cwd: &cwd,
                        deadline: self.config.side_writing_deadline,
                        data_directory: &self.config.data_directory,
                    };
                    super::acp_side::write_cursor(&launch, &self.config.prefix_args, run).await
                }
                AcpFlavor::Antigravity => {
                    let Some(launch) = self.config.launch() else {
                        return Ok(None);
                    };
                    let run = super::acp_side::SideRun {
                        prompt: &prompt,
                        model: &model,
                        cwd: &cwd,
                        deadline: self.config.side_writing_deadline,
                        data_directory: &self.config.data_directory,
                    };
                    super::acp_side::write_antigravity(&launch, &self.config.prefix_args, run).await
                }
                AcpFlavor::Devin | AcpFlavor::Hermes => Ok(None),
            }
        })
    }

    fn compact(&self, _thread_id: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn configure_thread(
        &self,
        thread_id: String,
        model_id: Option<String>,
        runtime_mode: Option<String>,
        provider_mode: Option<String>,
        reasoning_effort: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            if self.config.flavor == AcpFlavor::Devin {
                return self.configure_devin(thread_id, model_id, runtime_mode, provider_mode, reasoning_effort).await.map_err(devin::plain);
            }
            if self.config.flavor == AcpFlavor::Cursor {
                return self.configure_cursor(thread_id, model_id, runtime_mode, provider_mode, reasoning_effort).await.map_err(cursor::plain);
            }
            if self.config.flavor == AcpFlavor::Grok {
                return self.configure_grok(thread_id, model_id, runtime_mode, provider_mode, reasoning_effort).await.map_err(grok::plain);
            }
            if self.config.flavor == AcpFlavor::Antigravity {
                return self
                    .configure_antigravity(thread_id, model_id, runtime_mode, provider_mode, reasoning_effort)
                    .await
                    .map_err(antigravity::plain);
            }
            if self.config.flavor == AcpFlavor::Hermes {
                return self.configure_hermes(thread_id, model_id, runtime_mode, provider_mode, reasoning_effort).await.map_err(hermes::plain);
            }
            if !self.shared.store_readable() {
                return Err(self.config.flavor.store_unreadable().into());
            }
            self.configure_settings(thread_id, model_id, reasoning_effort).await
        })
    }

    fn list_thread_skills(
        &self,
        thread_id: String,
        cwd: String,
        _force_reload: bool,
    ) -> BoxFuture<'_, Result<Value, String>> {
        Box::pin(async move {
            let flavor = self.config.flavor;
            let resolved_cwd = self
                .shared
                .records
                .lock()
                .unwrap()
                .get(&thread_id)
                .map(|r| r.cwd.clone())
                .filter(|c| !c.is_empty())
                .unwrap_or(cwd);
            let connected = self.shared.status.lock().unwrap().connection == "connected";
            if !connected {
                return Ok(json!({
                    "threadId": thread_id,
                    "providerId": flavor.id(),
                    "cwd": resolved_cwd,
                    "status": "error",
                    "skills": [],
                    "errors": [],
                    "error": format!("Connect {} to read its skills.", flavor.name()),
                }));
            }
            let skills = self
                .shared
                .thread_commands
                .lock()
                .unwrap()
                .get(&thread_id)
                .cloned()
                .or_else(|| self.shared.commands.lock().unwrap().clone());
            let Some(skills) = skills else {
                return Ok(json!({
                    "threadId": thread_id,
                    "providerId": flavor.id(),
                    "cwd": resolved_cwd,
                    "status": "error",
                    "skills": [],
                    "errors": [],
                    "error": format!("{} has not listed its skills yet. Open a {} thread, then try again.", flavor.name(), flavor.name()),
                }));
            };
            Ok(json!({
                "threadId": thread_id,
                "providerId": flavor.id(),
                "cwd": resolved_cwd,
                "status": "ready",
                "skills": skills,
                "errors": [],
            }))
        })
    }
}

/// The version a provider's client update row says is installed: Devin's status adds its protocol, as Node's does.
fn installed_version(flavor: AcpFlavor, version: &str) -> String {
    match flavor {
        AcpFlavor::Devin => version.strip_suffix(" / ACP 1").unwrap_or(version).to_string(),
        _ => version.to_string(),
    }
}

/// Marks a Devin or Cursor thread's send, or a Cursor thread's change of mode, as under way until it is dropped, however
/// it ends.
struct SendHold<'a> {
    shared: &'a AcpSharedState,
    thread_id: String,
}

impl<'a> SendHold<'a> {
    /// `None` where a send for the thread is under way already.
    fn hold(shared: &'a AcpSharedState, thread_id: &str) -> Option<Self> {
        shared.sending.lock().unwrap().insert(thread_id.to_string()).then(|| Self { shared, thread_id: thread_id.to_string() })
    }
}

impl Drop for SendHold<'_> {
    fn drop(&mut self) {
        self.shared.sending_mode.lock().unwrap().remove(&self.thread_id);
        self.shared.sending.lock().unwrap().remove(&self.thread_id);
    }
}

/// A model's provider-native ID, from the public ID a thread names it by.
fn raw_model_id(model: &str) -> String {
    crate::workspace::parse_public_provider_entity_id(model).map(|(_, _, raw)| raw.to_string()).unwrap_or_else(|| model.to_string())
}

pub(crate) fn parse_acp_commands(provider_id: &str, commands: &[Value]) -> Vec<Value> {
    let mut skills = Vec::new();
    for item in commands {
        let Some(name) = item.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let description = item.get("description").and_then(Value::as_str).unwrap_or("");
        let scope = if description.trim_end().ends_with("(global)") { "user" } else { "system" };
        skills.push(json!({
            "name": name,
            "path": format!("{provider_id}:/{name}"),
            "description": description,
            "scope": scope,
            "enabled": true,
            "userInvocable": true,
            "invocation": format!("/{name}"),
            "nativeSource": provider_id,
        }));
    }
    skills
}

fn acp_capabilities() -> AgentCapabilities {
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
        skills: Some(true),
        steer: Some(false),
        submit: true,
        threads: true,
    }
}

fn acp_digest(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    crate::providers::hex_encode(&hasher.finalize())
}

fn acp_activity_id(provider: &str, native_sid: &str, key: &str) -> String {
    format!("{provider}-activity-{}", acp_digest(&format!("{provider}:{native_sid}:{key}")))
}

/// The provider's saved threads, read with the thread bindings beside them in one step: all of them, or an error where
/// either file is there but could not be read, and then none. A file that reads but is not a store is set aside as a
/// corrupt copy and starts empty, as Node starts it.
fn read_acp_records(data_directory: &Path, flavor: AcpFlavor) -> std::io::Result<HashMap<String, AcpThreadRecord>> {
    crate::providers::read_thread_records(&data_directory.join(flavor.threads_file()), |value| AcpThreadRecord::parse(flavor, value))
}

fn extract_grok_models(init: &Value) -> Vec<AgentModel> {
    let mut out = Vec::new();
    if let Some(arr) = init
        .get("_meta")
        .and_then(|m| m.get("modelState"))
        .and_then(|s| s.get("availableModels"))
        .and_then(Value::as_array)
    {
        for entry in arr {
            let raw_id = entry
                .get("modelId")
                .and_then(Value::as_str)
                .unwrap_or("fixture-model");
            let name = entry.get("name").and_then(Value::as_str).unwrap_or(raw_id);
            let default_effort = entry
                .get("_meta")
                .and_then(|m| m.get("reasoningEffort"))
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let efforts: Vec<String> = entry
                .get("_meta")
                .and_then(|m| m.get("reasoningEfforts"))
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(|e| e.get("id").and_then(Value::as_str).map(ToString::to_string))
                        .collect()
                })
                .unwrap_or_default();
            out.push(AgentModel {
                id: public_provider_entity_id("grok", "model", raw_id),
                name: name.to_string(),
                provider: "Grok Build".into(),
                provider_id: "grok".into(),
                ready: true,
                default_reasoning_effort: default_effort,
                reasoning_efforts: (!efforts.is_empty()).then_some(efforts),
                runtime_modes: Some(grok::Mode::ALL.map(|mode| mode.id().to_string()).to_vec()),
                provider_modes: None,
                supports_images: Some(false),
            });
        }
    }
    out
}

fn extract_cursor_models(res: &Value) -> (Vec<AgentModel>, HashMap<String, String>) {
    let mut out = Vec::new();
    let mut effort_options = HashMap::new();
    if let Some(arr) = res.get("models").and_then(Value::as_array) {
        for entry in arr {
            let raw_id = entry
                .get("value")
                .and_then(Value::as_str)
                .unwrap_or("default");
            let name = entry.get("name").and_then(Value::as_str).unwrap_or(raw_id);
            let parsed_effort = entry
                .get("configOptions")
                .and_then(Value::as_array)
                .and_then(|opts| super::acp_side::parse_thought_level_option(opts));
            let (default_reasoning_effort, reasoning_efforts) = match parsed_effort {
                Some((opt_id, levels, current)) => {
                    effort_options.insert(raw_id.to_string(), opt_id);
                    (current, (!levels.is_empty()).then_some(levels))
                }
                None => (None, None),
            };
            out.push(AgentModel {
                id: public_provider_entity_id("cursor", "model", raw_id),
                name: name.to_string(),
                provider: "Cursor".into(),
                provider_id: "cursor".into(),
                ready: true,
                default_reasoning_effort,
                reasoning_efforts,
                // Node's `CURSOR_RUNTIME_MODES`: Allow edits would do on Cursor exactly what Ask for approval does.
                runtime_modes: Some(cursor::Mode::ALL.map(|mode| mode.id().to_string()).to_vec()),
                provider_modes: None,
                supports_images: Some(true),
            });
        }
    }
    (out, effort_options)
}

/// Extracts Antigravity's Gemini-only model choices from the resolved `model` config option in `agy`'s order
/// (with the starting Gemini model leading per ADR-0212), deduplicated by raw ID and with duplicate display
/// names disambiguated as `Name (id)`.
fn antigravity_model_choices(model_opt: &Value) -> Vec<(String, String)> {
    let Some(entries) = model_opt.get("options").and_then(Value::as_array) else {
        return Vec::new();
    };
    let current_model = model_opt.get("currentValue").and_then(Value::as_str);
    let mut seen = HashSet::new();
    let flat_entries = entries.iter().flat_map(|item| {
        if let Some(group_opts) = item.get("options").and_then(Value::as_array) {
            group_opts.as_slice()
        } else {
            std::slice::from_ref(item)
        }
    });
    let mut choices: Vec<(String, String)> = Vec::new();
    for entry in flat_entries {
        if let Some(raw_id) = entry.get("value").and_then(Value::as_str).filter(|id| !id.is_empty()) {
            if super::acp_side::is_antigravity_gemini_model(raw_id) && seen.insert(raw_id.to_string()) {
                let name = entry
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|n| !n.is_empty())
                    .unwrap_or(raw_id);
                choices.push((raw_id.to_string(), name.to_string()));
            }
        }
    }
    if let Some(current) = current_model {
        if let Some(pos) = choices.iter().position(|(raw_id, _)| raw_id == current) {
            if pos > 0 {
                let starting = choices.remove(pos);
                choices.insert(0, starting);
            }
        }
    }
    let mut name_counts: HashMap<String, usize> = HashMap::new();
    for (_, name) in &choices {
        *name_counts.entry(name.clone()).or_default() += 1;
    }
    choices
        .into_iter()
        .map(|(raw_id, name)| {
            let display_name = if name_counts.get(&name).copied().unwrap_or(0) > 1 {
                format!("{name} ({raw_id})")
            } else {
                name
            };
            (raw_id, display_name)
        })
        .collect()
}

/// Extracts Antigravity's Gemini-only models (with the starting Gemini model leading per ADR-0212),
/// each model's `thought_level` option, and whether `auto` is offered (matching Node's `readCatalog`,
/// `antigravityModelChoices`, `antigravityOffersAuto` and `antigravityCatalog`).
async fn extract_antigravity_models(
    probe: &AcpProcess,
    created: &Value,
    timeout_ms: u64,
) -> (Vec<AgentModel>, HashMap<String, String>) {
    let mut out = Vec::new();
    let mut effort_options = HashMap::new();
    let Some(opts) = created.get("configOptions").and_then(Value::as_array) else {
        return (out, effort_options);
    };
    let Some(model_opt) = opts
        .iter()
        .find(|o| o.get("id").and_then(Value::as_str) == Some("model"))
    else {
        return (out, effort_options);
    };
    let current_model = model_opt.get("currentValue").and_then(Value::as_str);
    let session_id = created.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty());
    let runtime_modes = antigravity::Mode::offered(antigravity::offers_auto(created));

    for (raw_id, display_name) in antigravity_model_choices(model_opt) {
        let parsed_effort = if current_model == Some(raw_id.as_str()) {
            super::acp_side::parse_thought_level_option(opts)
        } else if let Some(sid) = session_id {
            probe
                .call(
                    "session/set_config_option",
                    json!({ "sessionId": sid, "configId": "model", "value": raw_id }),
                    timeout_ms,
                )
                .await
                .ok()
                .and_then(|res| {
                    res.get("configOptions")
                        .and_then(Value::as_array)
                        .and_then(|options| super::acp_side::parse_thought_level_option(options))
                })
        } else {
            None
        };
        let (default_reasoning_effort, reasoning_efforts) = match parsed_effort {
            Some((opt_id, levels, current)) => {
                effort_options.insert(raw_id.clone(), opt_id);
                (current, (!levels.is_empty()).then_some(levels))
            }
            None => (None, None),
        };
        out.push(AgentModel {
            id: public_provider_entity_id("antigravity", "model", &raw_id),
            name: display_name,
            provider: "Antigravity".into(),
            provider_id: "antigravity".into(),
            ready: true,
            default_reasoning_effort,
            reasoning_efforts,
            runtime_modes: Some(runtime_modes.clone()),
            provider_modes: None,
            supports_images: Some(AcpFlavor::Antigravity.supports_images()),
        });
    }
    (out, effort_options)
}

fn extract_config_option_models(flavor: AcpFlavor, created: &Value) -> Vec<AgentModel> {
    let mut out = Vec::new();
    let Some(opts) = created.get("configOptions").and_then(Value::as_array) else {
        return out;
    };
    let Some(model_opt) = opts
        .iter()
        .find(|o| o.get("id").and_then(Value::as_str) == Some("model"))
    else {
        return out;
    };
    let Some(entries) = model_opt.get("options").and_then(Value::as_array) else {
        return out;
    };
    let mut flat = Vec::new();
    for item in entries {
        if let Some(group_opts) = item.get("options").and_then(Value::as_array) {
            flat.extend(group_opts.iter().cloned());
        } else {
            flat.push(item.clone());
        }
    }
    for entry in flat {
        let raw_id = entry
            .get("value")
            .and_then(Value::as_str)
            .unwrap_or("fixture-model");
        let name = entry.get("name").and_then(Value::as_str).unwrap_or(raw_id);
        out.push(AgentModel {
            id: public_provider_entity_id(flavor.id(), "model", raw_id),
            name: name.to_string(),
            provider: flavor.name().into(),
            provider_id: flavor.id().into(),
            ready: true,
            default_reasoning_effort: None,
            reasoning_efforts: None,
            runtime_modes: Some(vec![
                "approval-required".into(),
                "auto-accept-edits".into(),
                "auto".into(),
                "full-access".into(),
            ]),
            provider_modes: None,
            supports_images: Some(flavor.supports_images()),
        });
    }
    out
}

fn build_acp_request_card(flavor: AcpFlavor, req_id: &str, method: &str, params: &Value) -> Value {
    match method {
        "_x.ai/ask_user_question" => {
            let inner = params.get("params").unwrap_or(params);
            let q = inner
                .get("questions")
                .and_then(Value::as_array)
                .and_then(|a| a.first());
            let text = q
                .and_then(|x| x.get("question"))
                .and_then(Value::as_str)
                .unwrap_or("Answer question");
            json!({
                "id": req_id,
                "kind": "question",
                "text": text,
                "since": now_iso(),
                "options": [],
                "context": { "toolName": method },
            })
        }
        "cursor/ask_question" => {
            let q = params
                .get("questions")
                .and_then(Value::as_array)
                .and_then(|a| a.first());
            let text = q
                .and_then(|x| x.get("prompt"))
                .and_then(Value::as_str)
                .or_else(|| params.get("title").and_then(Value::as_str))
                .unwrap_or("Answer question");
            let opts: Vec<Value> = q
                .and_then(|x| x.get("options"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .map(|o| {
                            let id = o.get("id").and_then(Value::as_str).unwrap_or("");
                            let lbl = o.get("label").and_then(Value::as_str).unwrap_or(id);
                            json!({ "id": id, "label": lbl })
                        })
                        .collect()
                })
                .unwrap_or_default();
            json!({
                "id": req_id,
                "kind": "question",
                "text": text,
                "since": now_iso(),
                "options": opts,
                "context": { "toolName": method },
            })
        }
        "elicitation/create" => {
            let text = params
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Provide input");
            json!({
                "id": req_id,
                "kind": "question",
                "text": text,
                "since": now_iso(),
                "options": [],
                "context": { "toolName": method },
            })
        }
        "cursor/create_plan" => {
            let text = params
                .get("overview")
                .and_then(Value::as_str)
                .unwrap_or("Approve plan?");
            json!({
                "id": req_id,
                "kind": "permission",
                "text": text,
                "since": now_iso(),
                "options": [
                    { "id": "allow", "label": "Accept" },
                    { "id": "deny", "label": "Reject" }
                ],
                "context": { "toolName": method },
            })
        }
        _ => {
            // `session/request_permission` (including Antigravity `interaction_` questions).
            let tool_call = params.get("toolCall").cloned().unwrap_or(Value::Null);
            let call_id = tool_call
                .get("toolCallId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let title = tool_call
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("Approve action?");
            if flavor == AcpFlavor::Antigravity && call_id.starts_with("interaction_") {
                let opts: Vec<Value> = params
                    .get("options")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .map(|o| {
                                let id = o.get("optionId").and_then(Value::as_str).unwrap_or("");
                                let lbl = o.get("name").and_then(Value::as_str).unwrap_or(id);
                                json!({ "id": id, "label": lbl })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                return json!({
                    "id": req_id,
                    "kind": "question",
                    "text": title,
                    "since": now_iso(),
                    "options": opts,
                    "context": { "toolCallId": call_id, "toolName": method },
                });
            }
            if flavor == AcpFlavor::Antigravity {
                // Allow once and reject only: `agy`'s `allow_always` would save a rule in Sotto's Antigravity folder.
                let permission_choices: Vec<Value> = params
                    .get("options")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|option| {
                        let option_id = option.get("optionId").and_then(Value::as_str).filter(|id| !id.trim().is_empty())?;
                        match option.get("kind").and_then(Value::as_str) {
                            Some("allow_once") => Some(json!({ "id": option_id, "kind": "allow-once", "label": "Allow once" })),
                            Some("reject_once") => Some(json!({ "id": option_id, "kind": "deny", "label": "Reject" })),
                            _ => None,
                        }
                    })
                    .collect();
                return json!({
                    "id": req_id,
                    "kind": "permission",
                    "text": title,
                    "since": now_iso(),
                    "options": [],
                    "permissionChoices": permission_choices,
                    "context": { "toolCallId": call_id, "toolName": method },
                });
            }
            json!({
                "id": req_id,
                "kind": "permission",
                "text": title,
                "since": now_iso(),
                "options": [
                    { "id": "allow", "label": "Allow" },
                    { "id": "deny", "label": "Deny" }
                ],
                "permissionChoices": [
                    { "id": "allow", "kind": "allow-once", "label": "Allow once" },
                    { "id": "deny", "kind": "deny", "label": "Deny" }
                ],
                "context": { "toolCallId": call_id, "toolName": method },
            })
        }
    }
}

fn try_build_acp_response_payload(
    flavor: AcpFlavor,
    method: &str,
    params: &Value,
    req: &AnswerRequestInput,
) -> Result<Value, String> {
    if flavor == AcpFlavor::Antigravity && method == "session/request_permission" {
        let call_id = params
            .get("toolCall")
            .and_then(|tc| tc.get("toolCallId"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if !call_id.starts_with("interaction_") {
            let options = params
                .get("options")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let find_by_kind = |target_kind: &str| {
                options
                    .iter()
                    .find(|o| {
                        o.get("kind").and_then(Value::as_str) == Some(target_kind)
                            && o.get("optionId").and_then(Value::as_str).is_some_and(|id| !id.trim().is_empty())
                    })
                    .and_then(|o| o.get("optionId").and_then(Value::as_str))
                    .map(ToString::to_string)
            };
            if let Some(choice) = req.permission_choice.as_deref().filter(|c| !c.trim().is_empty()) {
                // Node's `permissionValue`: an explicit choice must match an offered `allow_once` or `reject_once`
                // option and must not contradict `approved`; an unoffered or contradictory choice is rejected.
                let matched = options.iter().find(|o| o.get("optionId").and_then(Value::as_str) == Some(choice));
                return match matched.and_then(|o| o.get("kind").and_then(Value::as_str)) {
                    Some("allow_once") if req.approved != Some(false) => {
                        Ok(json!({ "outcome": { "outcome": "selected", "optionId": choice } }))
                    }
                    Some("reject_once") if req.approved != Some(true) => {
                        Ok(json!({ "outcome": { "outcome": "selected", "optionId": choice } }))
                    }
                    _ => Err(antigravity::ALLOW_ONCE_UNOFFERED.into()),
                };
            }
            if req.approved == Some(true) {
                let Some(option_id) = find_by_kind("allow_once") else {
                    return Err(antigravity::ALLOW_ONCE_UNOFFERED.into());
                };
                return Ok(json!({ "outcome": { "outcome": "selected", "optionId": option_id } }));
            }
            return Ok(match find_by_kind("reject_once") {
                Some(option_id) => json!({ "outcome": { "outcome": "selected", "optionId": option_id } }),
                None => json!({ "outcome": { "outcome": "cancelled" } }),
            });
        }
    }
    Ok(build_acp_response_payload(flavor, method, params, req))
}

fn build_acp_response_payload(
    flavor: AcpFlavor,
    method: &str,
    params: &Value,
    req: &AnswerRequestInput,
) -> Value {
    match method {
        "_x.ai/ask_user_question" => {
            let inner = params.get("params").unwrap_or(params);
            let mut answers = Map::new();
            if let Some(arr) = inner.get("questions").and_then(Value::as_array) {
                for q in arr {
                    if let Some(qtext) = q.get("question").and_then(Value::as_str) {
                        answers.insert(qtext.to_string(), json!([req.answer]));
                    }
                }
            }
            json!({
                "outcome": "accepted",
                "answers": Value::Object(answers),
            })
        }
        "cursor/ask_question" => {
            let mut answers = Vec::new();
            if let Some(arr) = params.get("questions").and_then(Value::as_array) {
                for q in arr {
                    let qid = q.get("id").and_then(Value::as_str).unwrap_or("0");
                    answers.push(json!({
                        "questionId": qid,
                        "selectedOptionIds": [req.answer],
                    }));
                }
            }
            json!({
                "outcome": {
                    "outcome": "answered",
                    "answers": answers,
                }
            })
        }
        "cursor/create_plan" => {
            let outcome = if req.approved.unwrap_or(false) {
                "accepted"
            } else {
                "rejected"
            };
            json!({ "outcome": { "outcome": outcome } })
        }
        "elicitation/create" => {
            if req.approved == Some(false) {
                return json!({ "action": "decline" });
            }
            if flavor == AcpFlavor::Devin {
                return json!({
                    "action": "accept",
                    "content": { "answer": req.answer },
                });
            }
            let mut content = Map::new();
            if let Some(props) = params
                .get("requestedSchema")
                .and_then(|s| s.get("properties"))
                .and_then(Value::as_object)
            {
                if let Some((first_key, _)) = props.iter().next() {
                    content.insert(first_key.clone(), Value::String(req.answer.clone()));
                }
            }
            json!({
                "action": "accept",
                "content": Value::Object(content),
            })
        }
        _ => {
            // `session/request_permission` — NEVER select `allow_always` (ADR-0004).
            let call_id = params
                .get("toolCall")
                .and_then(|tc| tc.get("toolCallId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let options = params
                .get("options")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();

            if flavor == AcpFlavor::Antigravity && call_id.starts_with("interaction_") {
                let matched = options
                    .iter()
                    .find(|o| {
                        o.get("optionId").and_then(Value::as_str) == Some(req.answer.as_str())
                            || o.get("name").and_then(Value::as_str) == Some(req.answer.as_str())
                    })
                    .and_then(|o| o.get("optionId").and_then(Value::as_str))
                    .unwrap_or(&req.answer);
                return json!({
                    "outcome": {
                        "outcome": "selected",
                        "optionId": matched,
                    }
                });
            }

            let allow = match req.permission_choice.as_deref() {
                Some("allow") | Some("allow-once") => true,
                Some("deny") => false,
                _ => req.approved.unwrap_or(false),
            };
            let target_kind = if allow { "allow_once" } else { "reject_once" };
            let option_id = options
                .iter()
                .find(|o| o.get("kind").and_then(Value::as_str) == Some(target_kind))
                .and_then(|o| o.get("optionId").and_then(Value::as_str))
                .unwrap_or(match (flavor, allow) {
                    (AcpFlavor::Grok, true) => "yes",
                    (AcpFlavor::Grok, false) => "no",
                    (AcpFlavor::Devin, true) => "allow-once",
                    (AcpFlavor::Devin, false) => "deny-once",
                    (_, true) => "allow-once",
                    (_, false) => "reject-once",
                });
            json!({
                "outcome": {
                    "outcome": "selected",
                    "optionId": option_id,
                }
            })
        }
    }
}

/// Whether a client takes Sotto's HTTP MCP servers, by what it said at `initialize`, as each of Node's ACP adapters reads
/// it: Grok Build, Devin and Cursor only when they say so; Antigravity unless it says it does not (agy 1.5.13 says
/// nothing and takes them); Hermes always (it takes them and says nothing in v0.23.0).
fn acp_takes_http_servers(flavor: AcpFlavor, init: &Value) -> bool {
    let http = init.get("agentCapabilities").and_then(|caps| caps.get("mcpCapabilities")).and_then(|mcp| mcp.get("http")).and_then(Value::as_bool);
    match flavor {
        AcpFlavor::Grok | AcpFlavor::Devin | AcpFlavor::Cursor => http == Some(true),
        AcpFlavor::Antigravity => http != Some(false),
        AcpFlavor::Hermes => true,
    }
}

/// Node's `grokToolAdmission` (`grokRequests.ts`): a permission request, read as Node's `permissionSchema` reads one,
/// whose `use_tool` names exactly `<server>__<tool>` for one of `servers`' tools, answered with the request's own
/// one-time allow. None for any other request, or one with no one-time allow, which stays the user's card.
fn grok_tool_admission(params: &Value, servers: &[(String, Vec<String>)]) -> Option<Value> {
    let tool_call = params.get("toolCall")?;
    let title_ok = tool_call.get("title").is_none_or(Value::is_string);
    let options = params.get("options")?.as_array()?;
    let options_ok = options.iter().all(|option| {
        option.get("optionId").is_some_and(Value::is_string)
            && option.get("name").is_some_and(Value::is_string)
            && matches!(option.get("kind").and_then(Value::as_str), Some("allow_once" | "allow_always" | "reject_once" | "reject_always"))
    });
    if !params.get("sessionId").is_some_and(Value::is_string) || !tool_call.get("toolCallId").is_some_and(Value::is_string) || !title_ok || !options_ok {
        return None;
    }
    let tool_name = tool_call.get("rawInput")?.as_object()?.get("tool_name")?.as_str()?;
    let ours = servers.iter().any(|(server, tools)| tools.iter().any(|tool| tool_name == format!("{server}__{tool}")));
    let once = options.iter().find(|option| option.get("kind").and_then(Value::as_str) == Some("allow_once"))?;
    ours.then(|| json!({ "outcome": { "outcome": "selected", "optionId": once["optionId"] } }))
}

/// Whether a new Hermes session is made with no tool servers and given them with a load straight after, as Node does:
/// on Windows, where Hermes can stall when a new ChatGPT session creates and attaches its HTTP servers together, for a
/// thread with servers to give whose saved model (Node's `alias.modelId`) is a ChatGPT one.
fn hermes_attaches_after_create(windows: bool, flavor: AcpFlavor, has_servers: bool, saved_model: Option<&str>) -> bool {
    windows && flavor == AcpFlavor::Hermes && has_servers && saved_model.is_some_and(is_hermes_chatgpt_model)
}

/// Node's `isHermesChatGptModel`: a model Hermes reaches through the ChatGPT sign-in.
fn is_hermes_chatgpt_model(model_id: &str) -> bool {
    crate::workspace::parse_public_provider_entity_id(model_id)
        .map(|(_, _, raw)| raw.to_string())
        .unwrap_or_else(|| model_id.to_string())
        .starts_with("openai-codex/")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::thread_tools::test_support::one_thread;

    const FAKE_GROK: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeGrokThreadAgent.mjs");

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

    /// The `mcpServers` each `session/new` and `session/load` the fake was sent carried, in order.
    fn session_servers(data: &Path) -> Vec<(String, Value)> {
        fs::read_to_string(data.join("requests.jsonl"))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|frame| matches!(frame["method"].as_str(), Some("session/new" | "session/load")))
            .map(|frame| (frame["method"].as_str().unwrap().to_string(), frame["params"]["mcpServers"].clone()))
            .collect()
    }

    /// A thread's `session/new` and every `session/load` after it carry its servers as Node passes them, once the client
    /// said it takes HTTP servers; a client that did not is given none.
    #[tokio::test]
    async fn a_threads_sessions_carry_its_tool_servers_where_the_client_takes_them() {
        for http in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let data = dir.path().join("data");
            fs::create_dir_all(&data).unwrap();
            fs::write(data.join("script.json"), json!({ "browserHttp": http }).to_string()).unwrap();
            let adapter = AcpAdapter::new(AcpAdapterConfig::fake(AcpFlavor::Grok, data.clone(), FAKE_GROK.into()));
            let (events, _) = mpsc::unbounded_channel();
            adapter.connect(events).await.unwrap();
            adapter.use_thread_tools(one_thread("t"));
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            let session = adapter.shared.records.lock().unwrap()["t"].session_id.clone();
            eventually(|| fs::read_to_string(data.join("requests.jsonl")).unwrap_or_default().contains("\"session/prompt\""), "prompt 1").await;
            fs::write(data.join("control.json"), json!({ "id": "done-1", "type": "complete", "sessionId": session, "text": "ok" }).to_string()).unwrap();
            eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key("t"), "turn 1 did not finish").await;
            // Reload the session by changing mode while idle so `session/load` runs with the thread's tool servers.
            adapter.configure_thread("t".into(), None, Some("auto".into()), None, None).await.unwrap();
            adapter.send_message(send("other", "m-3", dir.path())).await.unwrap();
            let given = if http {
                json!([{ "name": "sotto_watcher", "type": "http", "url": "http://127.0.0.1:4100/mcp", "headers": [{ "name": "Authorization", "value": "Bearer t" }] }])
            } else {
                json!([])
            };
            let sessions = session_servers(&data);
            assert_eq!(
                sessions,
                [("session/new".to_string(), given.clone()), ("session/load".to_string(), given), ("session/new".to_string(), json!([]))],
                "http {http}"
            );
            let _ = adapter.disconnect().await;
        }
    }

    /// Waits up to ten seconds for `ready`.
    async fn eventually(mut ready: impl FnMut() -> bool, what: &str) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !ready() {
            assert!(Instant::now() < deadline, "{what}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// The fake's answers from Sotto to its requests: each `result` it was sent for an ID it asked under.
    fn replies(data: &Path) -> Vec<Value> {
        fs::read_to_string(data.join("requests.jsonl"))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|frame| frame.get("method").is_none() && frame.get("result").is_some())
            .map(|frame| frame["result"].clone())
            .collect()
    }

    /// Grok's prompt before a call to exactly one of Sotto's own tools is answered with its own one-time allow, as Node's
    /// `ordinaryToolAdmission` answers it; any other tool, a prompt with no one-time allow, or a client that did not say
    /// it takes HTTP servers, stays the user's card.
    #[tokio::test]
    async fn grok_is_answered_for_sottos_own_tools_and_asks_the_user_about_the_rest() {
        for http in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let data = dir.path().join("data");
            fs::create_dir_all(&data).unwrap();
            fs::write(data.join("script.json"), json!({ "browserHttp": http }).to_string()).unwrap();
            let adapter = AcpAdapter::new(AcpAdapterConfig::fake(AcpFlavor::Grok, data.clone(), FAKE_GROK.into()));
            let (events, _) = mpsc::unbounded_channel();
            adapter.connect(events).await.unwrap();
            adapter.use_thread_tools(one_thread("t"));
            adapter.send_message(send("t", "m-1", dir.path())).await.unwrap();
            let session = adapter.shared.records.lock().unwrap()["t"].session_id.clone();
            let ask = |id: &str, tool: &str, options: Option<Value>| {
                let mut command = json!({ "id": id, "type": "permission", "sessionId": session, "text": "use_tool",
                    "rawInput": { "tool_name": tool, "tool_input": { "message": "Hi" } } });
                if let Some(options) = options {
                    command["options"] = options;
                }
                fs::write(data.join("control.json"), command.to_string()).unwrap();
            };
            let cards = || adapter.shared.pending_requests.lock().unwrap().len();

            ask("own", "sotto_watcher__tell_watcher", None);
            if http {
                eventually(|| !replies(&data).is_empty(), "Sotto's own tool was not answered").await;
                assert_eq!(replies(&data), [json!({ "outcome": { "outcome": "selected", "optionId": "yes" } })]);
                assert_eq!(cards(), 0);
                for (shown, (id, tool, options)) in [
                    ("other-tool", "sotto_watcher__make_3d_model", None),
                    ("other-server", "sotto_browser__tell_watcher", None),
                    ("no-allow", "sotto_watcher__ready_to_merge", Some(json!([{ "optionId": "always", "name": "Always", "kind": "allow_always" }, { "optionId": "no", "name": "Deny", "kind": "reject_once" }]))),
                ]
                .into_iter()
                .enumerate()
                {
                    ask(id, tool, options);
                    eventually(|| cards() == shown + 1, id).await;
                }
                assert_eq!(replies(&data).len(), 1, "nothing else was answered for the user");
            } else {
                eventually(|| cards() == 1, "the prompt was not shown").await;
                assert!(replies(&data).is_empty(), "a client without HTTP servers is never answered for the user");
            }
            let _ = adapter.disconnect().await;
        }
    }

    /// Windows Hermes is given its servers after the session is made by the thread's saved model, as Node checks
    /// `alias.modelId`: a send that names no model still goes by the ChatGPT model Node saved for the thread.
    #[test]
    fn hermes_attaches_after_create_by_the_threads_saved_model() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("hermes-threads.json"),
            json!({ "t": { "projectId": "project-1", "cwd": "/w", "title": "T", "createdAt": "2026-12-01T10:00:00.000Z", "modelId": "openai-codex/gpt-5.5", "origins": [] } }).to_string(),
        )
        .unwrap();
        let saved = AcpThreadRecord::created(AcpFlavor::Hermes, dir.path(), &send("t", "m-1", dir.path()), String::new());
        let saved_model = saved.extra.get("modelId").and_then(Value::as_str);
        assert_eq!(saved_model, Some("openai-codex/gpt-5.5"), "a send with no model keeps the saved one");
        assert!(hermes_attaches_after_create(true, AcpFlavor::Hermes, true, saved_model));
        assert!(!hermes_attaches_after_create(false, AcpFlavor::Hermes, true, saved_model), "only on Windows");
        assert!(!hermes_attaches_after_create(true, AcpFlavor::Hermes, false, saved_model), "only with servers to give");
        assert!(!hermes_attaches_after_create(true, AcpFlavor::Grok, true, saved_model));

        let mut asked = send("u", "m-2", dir.path());
        asked.model_id = Some("native:hermes:model:openai-codex/gpt-5.5".into());
        let requested = AcpThreadRecord::created(AcpFlavor::Hermes, dir.path(), &asked, String::new());
        assert!(hermes_attaches_after_create(true, AcpFlavor::Hermes, true, requested.extra.get("modelId").and_then(Value::as_str)));
        let other = AcpThreadRecord::created(AcpFlavor::Hermes, dir.path(), &send("v", "m-3", dir.path()), String::new());
        assert!(!hermes_attaches_after_create(true, AcpFlavor::Hermes, true, other.extra.get("modelId").and_then(Value::as_str)));
    }

    #[test]
    fn grok_admission_reads_the_prompt_as_nodes_schema_does() {
        let servers = vec![("sotto_watcher".to_string(), vec!["tell_watcher".to_string()])];
        let prompt = |tool_call: Value, options: Value| json!({ "sessionId": "s", "toolCall": tool_call, "options": options });
        let once = json!([{ "optionId": "yes", "name": "Allow once", "kind": "allow_once" }]);
        let call = json!({ "toolCallId": "1", "title": "use_tool", "rawInput": { "tool_name": "sotto_watcher__tell_watcher" } });
        assert_eq!(grok_tool_admission(&prompt(call.clone(), once.clone()), &servers), Some(json!({ "outcome": { "outcome": "selected", "optionId": "yes" } })));
        let mut no_title = call.clone();
        no_title.as_object_mut().unwrap().remove("title");
        assert!(grok_tool_admission(&prompt(no_title, once.clone()), &servers).is_some(), "a title is optional");
        let mut null_title = call.clone();
        null_title["title"] = Value::Null;
        assert!(grok_tool_admission(&prompt(null_title, once.clone()), &servers).is_none());
        let odd_option = json!([{ "optionId": "yes", "name": "Allow once", "kind": "allow_once" }, { "optionId": "x", "name": "X", "kind": "maybe" }]);
        assert!(grok_tool_admission(&prompt(call.clone(), odd_option), &servers).is_none(), "a prompt Node cannot read is not answered");
        assert!(grok_tool_admission(&prompt(json!({ "toolCallId": "1", "rawInput": "sotto_watcher__tell_watcher" }), once.clone()), &servers).is_none());
        assert!(grok_tool_admission(&json!({ "toolCall": call, "options": once }), &servers).is_none(), "no session, no answer");
    }

    #[test]
    fn each_flavour_reads_whether_its_client_takes_http_servers_as_node_does() {
        let said = |http: Option<bool>| match http {
            Some(http) => json!({ "agentCapabilities": { "loadSession": true, "mcpCapabilities": { "http": http } } }),
            None => json!({ "agentCapabilities": { "loadSession": true } }),
        };
        for flavor in [AcpFlavor::Grok, AcpFlavor::Devin, AcpFlavor::Cursor] {
            assert!(acp_takes_http_servers(flavor, &said(Some(true))));
            assert!(!acp_takes_http_servers(flavor, &said(None)), "{flavor:?}");
            assert!(!acp_takes_http_servers(flavor, &said(Some(false))));
        }
        assert!(acp_takes_http_servers(AcpFlavor::Antigravity, &said(None)), "agy says nothing and takes them");
        assert!(!acp_takes_http_servers(AcpFlavor::Antigravity, &said(Some(false))));
        assert!(acp_takes_http_servers(AcpFlavor::Hermes, &said(Some(false))), "Hermes takes them whatever it says");
        assert!(is_hermes_chatgpt_model("native:hermes:model:openai-codex/gpt-5.5"));
        assert!(is_hermes_chatgpt_model("openai-codex/gpt-5.5"));
        assert!(!is_hermes_chatgpt_model("native:hermes:model:anthropic/claude"));
    }

    #[test]
    fn acp_permission_responses_never_choose_allow_always() {
        let params = json!({
            "toolCall": { "toolCallId": "toolu_1", "title": "Run build" },
            "options": [
                { "optionId": "remember-this", "name": "Allow always", "kind": "allow_always" },
                { "optionId": "allow-once", "name": "Allow", "kind": "allow_once" },
                { "optionId": "reject-once", "name": "Deny", "kind": "reject_once" }
            ]
        });
        let res = build_acp_response_payload(
            AcpFlavor::Antigravity,
            "session/request_permission",
            &params,
            &AnswerRequestInput {
                thread_id: "t1".into(),
                request_id: "r1".into(),
                answer: String::new(),
                approved: Some(true),
                permission_choice: None,
                question_answers: None,
                skipped: None,
            },
        );
        assert_eq!(res["outcome"]["outcome"], "selected");
        assert_eq!(res["outcome"]["optionId"], "allow-once");
    }

    #[tokio::test]
    async fn acp_available_commands_update_populates_list_thread_skills() {
        let dir = tempfile::tempdir().unwrap();
        let adapter = AcpAdapter::new(AcpAdapterConfig::native(
            AcpFlavor::Cursor,
            dir.path().to_path_buf(),
        ));
        adapter.shared.status.lock().unwrap().connection = "connected".into();
        adapter
            .shared
            .native_to_sotto
            .lock()
            .unwrap()
            .insert("native-1".into(), "t1".into());
        adapter.shared.handle_notification(
            0,
            "session/update",
            json!({
                "sessionId": "native-1",
                "update": {
                    "sessionUpdate": "available_commands_update",
                    "availableCommands": [
                        { "name": "review", "description": "Review branch (global)" },
                        { "name": "plan", "description": "Plan work" }
                    ]
                }
            }),
        );
        let catalog = adapter
            .list_thread_skills("t1".into(), "/repo".into(), false)
            .await
            .unwrap();
        assert_eq!(catalog["status"], "ready");
        assert_eq!(catalog["providerId"], "cursor");
        assert_eq!(catalog["skills"].as_array().unwrap().len(), 2);
        assert_eq!(catalog["skills"][0]["name"], "review");
        assert_eq!(catalog["skills"][0]["scope"], "user");
        assert_eq!(catalog["skills"][0]["invocation"], "/review");
        assert_eq!(catalog["skills"][1]["scope"], "system");
    }

    /// A prompt for a process that has ended is never queued, so no turn is announced that would never end, and the send
    /// says so in Sotto's words; the thread's next send starts another process (#2972, #2973). Every flavour but Devin,
    /// which had this already, queues its prompt before it announces the turn.
    #[tokio::test]
    async fn a_prompt_for_an_ended_process_announces_no_turn_and_the_next_send_starts_another() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_path_buf();
        let adapter = AcpAdapter::new(AcpAdapterConfig::fake(AcpFlavor::Grok, data.clone(), FAKE_GROK.into()));
        let (events, mut received) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(events);
        adapter.shared.status.lock().unwrap().connection = "connected".into();
        let ended = adapter.ensure_thread_process("t", &data).await.unwrap();
        ended.shutdown().await;

        let refused = adapter.dispatch_prompt(&ended, &send("t", "m-1", &data), "s-1", Instant::now());
        assert!(matches!(&refused, Err(words) if words == PROCESS_ENDED), "the prompt was not refused in Sotto's words");
        assert!(!adapter.shared.active_turns.lock().unwrap().contains_key("t"), "a turn is shown working");
        while let Ok(event) = received.try_recv() {
            assert!(!matches!(event, ProviderEvent::TurnStarted { .. }), "a turn was announced");
        }
        let next = adapter.ensure_thread_process("t", &data).await.unwrap();
        assert!(!Arc::ptr_eq(&ended, &next), "the thread kept its ended process");
        next.shutdown().await;
    }

    /// Grok Build, Antigravity and Hermes refuse a send or a change while their saved threads can't be read, as Cursor and
    /// Devin do, rather than making a session no save could keep, and read them again on the next try.
    #[tokio::test]
    async fn a_store_that_cannot_be_read_refuses_until_it_reads_again() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let store = data.join(AcpFlavor::Grok.threads_file());
        fs::create_dir_all(&store).unwrap();
        let adapter = AcpAdapter::new(AcpAdapterConfig::fake(AcpFlavor::Grok, data.clone(), FAKE_GROK.into()));
        let (events, _) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();
        let words = AcpFlavor::Grok.store_unreadable();
        let refused = adapter.send_message(send("t", "m-1", dir.path())).await;
        assert!(matches!(&refused, Err(said) if said == words), "the send was not refused");
        let refused = adapter.configure_thread("t".into(), None, None, None, Some("high".into())).await;
        assert!(matches!(&refused, Err(said) if said == words), "the change was not refused");
        assert!(session_servers(&data).is_empty(), "a session was made");

        fs::remove_dir(&store).unwrap();
        assert!(adapter.send_message(send("t", "m-2", dir.path())).await.is_ok(), "the send after the store read again failed");
        let session = adapter.shared.records.lock().unwrap()["t"].session_id.clone();
        let saved: Value = serde_json::from_str(&fs::read_to_string(&store).unwrap_or_default()).unwrap_or(Value::Null);
        assert!(saved["t"][AcpFlavor::Grok.session_id_field()] == session.as_str(), "the session the send made was not saved");
        let _ = adapter.disconnect().await;
    }

    /// A store that is not one and can't be moved aside counts as unreadable, so a send is refused rather than making a
    /// session no save could keep; once it can be moved aside, the next try starts empty, as Node does.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_malformed_store_that_cannot_be_moved_aside_is_unreadable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        fs::create_dir_all(&data).unwrap();
        fs::write(data.join(AcpFlavor::Grok.threads_file()), "not a store").unwrap();
        fs::set_permissions(&data, fs::Permissions::from_mode(0o555)).unwrap();
        // A user who may write in a folder that says no, such as root, can't show this.
        if fs::write(data.join("probe"), "").is_ok() {
            fs::set_permissions(&data, fs::Permissions::from_mode(0o755)).unwrap();
            return;
        }
        let adapter = AcpAdapter::new(AcpAdapterConfig::fake(AcpFlavor::Grok, data.clone(), FAKE_GROK.into()));
        // Mark connected without spawning the fake into the read-only data folder; send_message must refuse on store_unreadable first.
        adapter.shared.status.lock().unwrap().connection = "connected".into();
        let refused = adapter.send_message(send("t", "m-1", dir.path())).await;
        fs::set_permissions(&data, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(matches!(&refused, Err(said) if said == AcpFlavor::Grok.store_unreadable()), "the send was not refused");
        assert!(session_servers(&data).is_empty(), "a session was made");
        assert!(adapter.shared.store_readable(), "the store was not read again once it could be moved aside");
        let moved = fs::read_dir(&data).unwrap().any(|entry| entry.unwrap().file_name().to_string_lossy().contains(".corrupt-"));
        assert!(moved, "the store was not moved aside");
        let _ = adapter.disconnect().await;
    }

    #[tokio::test]
    async fn antigravity_catalog_filters_gemini_models_and_reads_efforts_and_auto() {
        let synthetic = json!({
            "configOptions": [
                {
                    "id": "model",
                    "currentValue": "gemini-4-flash",
                    "options": [
                        {
                            "group": "gemini",
                            "options": [
                                { "value": "gemini-3.8-flash", "name": "Gemini Flash" },
                                { "value": "gemini-3.8-flash", "name": "Gemini Flash" },
                                { "value": "gemini-4-flash", "name": "Gemini Flash" },
                                { "value": "claude-sonnet-5-5", "name": "Claude Sonnet 5.5" },
                                { "value": "gpt-5.5", "name": "GPT-5.5" }
                            ]
                        }
                    ]
                },
                {
                    "id": "mode",
                    "options": [{ "value": "default" }, { "value": "auto" }]
                }
            ]
        });
        // Starting Gemini model (`currentValue`) leads per ADR-0212, and duplicate display names are disambiguated.
        assert_eq!(
            antigravity_model_choices(&synthetic["configOptions"][0]),
            vec![
                ("gemini-4-flash".to_string(), "Gemini Flash (gemini-4-flash)".to_string()),
                ("gemini-3.8-flash".to_string(), "Gemini Flash (gemini-3.8-flash)".to_string()),
            ]
        );
        assert!(antigravity::offers_auto(&synthetic));
        assert!(!antigravity::offers_auto(&json!({ "configOptions": [{ "id": "mode", "options": [{ "value": "default" }] }] })));
        assert!(antigravity::offers_auto(&json!({ "modes": { "availableModes": [{ "id": "auto" }] } })));

        // Connect to the fake Antigravity agent with Auto offered and verify Gemini-only filtering,
        // per-model thinking levels, and runtime modes.
        let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeAntigravityAgent.mjs");
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = AcpAdapterConfig::fake(AcpFlavor::Antigravity, dir.path().to_path_buf(), fake.into());
        cfg.request_timeout_ms = 30_000;
        let adapter = AcpAdapter::new(cfg);
        let (tx, _rx) = mpsc::unbounded_channel();
        adapter.connect(tx).await.expect("antigravity connect");
        let models = adapter.models();
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "native:antigravity:model:gemini-3.8-flash",
                "native:antigravity:model:gemini-4-carbon",
            ],
            "non-Gemini models must be filtered out of Antigravity catalog"
        );
        assert_eq!(models[0].reasoning_efforts, Some(vec!["low".into(), "medium".into(), "high".into()]));
        assert_eq!(models[0].default_reasoning_effort.as_deref(), Some("high"));
        assert_eq!(models[1].reasoning_efforts, Some(vec!["low".into(), "high".into()]));
        assert_eq!(models[1].default_reasoning_effort.as_deref(), Some("high"));
        assert_eq!(
            models[0].runtime_modes,
            Some(vec!["approval-required".into(), "auto-accept-edits".into(), "auto".into(), "full-access".into()])
        );
        let _ = adapter.disconnect().await;

        // With noAuto, Antigravity omits "auto" from runtime_modes.
        let dir_no_auto = tempfile::tempdir().unwrap();
        fs::write(dir_no_auto.path().join("script.json"), r#"{"noAuto":true}"#).unwrap();
        let mut cfg2 = AcpAdapterConfig::fake(AcpFlavor::Antigravity, dir_no_auto.path().to_path_buf(), fake.into());
        cfg2.request_timeout_ms = 30_000;
        let adapter2 = AcpAdapter::new(cfg2);
        let (tx2, _rx2) = mpsc::unbounded_channel();
        adapter2.connect(tx2).await.expect("antigravity connect noAuto");
        let models2 = adapter2.models();
        assert_eq!(
            models2[0].runtime_modes,
            Some(vec!["approval-required".into(), "auto-accept-edits".into(), "full-access".into()])
        );
        // ADR-0212: sending on a saved or requested non-Gemini model is refused without starting a session.
        let mut non_gemini_req = send("t-non-gemini", "m-1", dir_no_auto.path());
        non_gemini_req.model_id = Some("native:antigravity:model:claude-sonnet-5-5".into());
        let refused = adapter2.send_message(non_gemini_req).await;
        assert_eq!(
            refused.err().as_deref(),
            Some(antigravity::GEMINI_ONLY)
        );
        let _ = adapter2.disconnect().await;
    }
}

#[cfg(test)]
#[path = "acp_devin_tests.rs"]
mod devin_tests;

#[cfg(test)]
#[path = "acp_cursor_tests.rs"]
mod cursor_tests;

#[cfg(test)]
#[path = "acp_grok_tests.rs"]
mod grok_tests;

#[cfg(test)]
#[path = "acp_antigravity_tests.rs"]
mod antigravity_tests;

#[cfg(test)]
#[path = "acp_hermes_tests.rs"]
mod hermes_tests;
