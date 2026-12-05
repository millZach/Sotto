use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use crate::side_writing::ShortTextPrompt;
use crate::stores::StoredMessage;
use crate::workspace::{
    now_iso, provider_label, public_provider_entity_id, AgentCapabilities, AgentModel,
    AgentProviderStatus, ClientUpdateRow, StagedAttachmentEntry,
};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone)]
pub struct SendMessageRequest {
    pub thread_id: String,
    /// What the provider's record for this thread carries for Node if this send creates one.
    pub record_seed: ThreadRecordSeed,
    pub message_id: String,
    pub cwd: String,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    pub runtime_mode: Option<String>,
    /// The provider's own permission setting the thread shows (`providerMode`), where its provider offers them, as Devin does.
    pub provider_mode: Option<String>,
    pub text: String,
    pub command_id: String,
    pub draft_id: String,
    pub attachments: Vec<StagedAttachmentEntry>,
    /// System/developer instructions for an owlet thread (`owletInstructions`, ADR-0213), `None` for regular threads.
    pub owlet_instructions: Option<String>,
}

/// The thread facts a provider record this host creates carries so Node can read it after a rollback (ADR-0214).
/// Node's schema for every provider store requires `projectId`, `title` and `createdAt`, which a provider adapter has
/// no other way to know.
#[derive(Debug, Clone, Default)]
pub struct ThreadRecordSeed {
    pub project_id: String,
    pub title: String,
    pub created_at: String,
}

#[derive(Debug, Clone)]
pub struct SendMessageAck {
    pub message_id: String,
    pub turn_id: String,
    pub status: String,
    pub provider_latency_ms: u64,
}

#[derive(Debug, Clone)]
pub struct AnswerRequestInput {
    pub thread_id: String,
    pub request_id: String,
    pub answer: String,
    pub approved: Option<bool>,
    pub permission_choice: Option<String>,
    pub question_answers: Option<Value>,
    pub skipped: Option<bool>,
}

/// Request to natively fork a provider conversation (`continue-agent` on Codex or `fork-thread` on Codex/Claude, #1028).
#[derive(Debug, Clone)]
pub struct ThreadForkRequest {
    pub thread_id: String,
    pub source_thread_id: String,
    pub record_seed: ThreadRecordSeed,
    pub cwd: String,
    pub model_id: String,
    pub reasoning_effort: Option<String>,
    pub runtime_mode: Option<String>,
    pub agent_id: Option<String>,
    pub message_id: Option<String>,
}

/// Result of a native provider fork (`fork_thread`): whether the provider confirmed the copy,
/// any history messages read back from the copy, and an optional history-read error when the copy
/// succeeded but its transcript could not be read yet.
#[derive(Debug, Clone)]
pub struct ThreadForkResult {
    pub accepted: bool,
    pub history_messages: Vec<StoredMessage>,
    pub history_error: Option<String>,
}

#[derive(Debug, Clone)]
pub enum ProviderEvent {
    StatusChanged {
        provider_id: String,
        status: AgentProviderStatus,
        models: Vec<AgentModel>,
        client_update: Option<ClientUpdateRow>,
    },
    TurnStarted {
        thread_id: String,
        turn_id: String,
        after_message_id: Option<String>,
        activity: Value,
    },
    MessageAdded {
        thread_id: String,
        message: StoredMessage,
    },
    MessageTextAppended {
        thread_id: String,
        message_id: String,
        append_text: String,
    },
    MessageReplaced {
        thread_id: String,
        message: StoredMessage,
    },
    ActivityUpserted {
        thread_id: String,
        activity: Value,
    },
    RequestOpened {
        thread_id: String,
        request: Value,
    },
    RequestCleared {
        thread_id: String,
        request_id: String,
    },
    TurnCompleted {
        thread_id: String,
        turn_id: String,
        status: String,
    },
}

/// The end of a refused change of permission mode, where a new thread starts in the mode chosen for it.
pub const MODE_IN_A_NEW_THREAD: &str = "Start a new thread in the mode you want.";
/// The same where this host gives the provider no mode, not even a new thread's. Node offers some of them fewer modes than
/// this host does, so it promises no more than those; the Host program control's word is Node.
pub const MODE_ON_NODE: &str = "A host set to Node follows the modes it offers.";

/// What a thread's provider session makes of a newly chosen permission mode.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionMode {
    /// The provider has no session for the thread.
    NoSession,
    /// The provider's saved-threads store cannot be read right now, so Sotto cannot tell whether this thread has a session.
    StoreUnreadable(&'static str),
    /// The next turn runs in the chosen mode, or its send fails.
    Follows,
    /// The session keeps the mode it has. `runs_in` is the mode its next turn runs in, where this host knows it, whatever the
    /// thread shows, and `instead` is what the user can do.
    Keeps { runs_in: Option<String>, instead: &'static str },
}

/// Language-neutral provider adapter interface implemented by Codex, Claude Code, and held/mock
/// providers in `sotto-core`.
pub trait ProviderAdapter: Send + Sync {
    fn id(&self) -> &str;
    fn name(&self) -> &str;
    fn is_held(&self) -> bool {
        false
    }
    fn status(&self) -> AgentProviderStatus;
    fn models(&self) -> Vec<AgentModel>;
    fn client_update(&self) -> Option<ClientUpdateRow> {
        None
    }
    /// The host's thread tool servers, given once before any thread starts. An adapter whose client can reach a
    /// loopback MCP server hands each thread it starts or resumes the servers that answer for it, as Node's adapters
    /// take `scopedThreadServers`; side calls and probes get none.
    fn use_thread_tools(&self, _tools: crate::thread_tools::ThreadTools) {}

    fn connect(&self, events: mpsc::UnboundedSender<ProviderEvent>) -> BoxFuture<'_, Result<(), String>>;
    fn disconnect(&self) -> BoxFuture<'_, Result<(), String>>;

    fn create_thread(
        &self,
        thread_id: String,
        cwd: String,
        model_id: Option<String>,
        runtime_mode: Option<String>,
        reasoning_effort: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>>;

    fn send_message(&self, req: SendMessageRequest) -> BoxFuture<'_, Result<SendMessageAck, String>>;

    fn answer_request(&self, req: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>>;

    fn interrupt(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>>;

    fn compact(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>>;

    /// Changes a thread's settings. `provider_mode` is one of the provider's own permission settings (`providerModes`), for
    /// a provider that offers them.
    fn configure_thread(
        &self,
        _thread_id: String,
        _model_id: Option<String>,
        _runtime_mode: Option<String>,
        _provider_mode: Option<String>,
        _reasoning_effort: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    /// What this thread's session makes of a newly chosen permission mode, so a change it would not follow is refused rather
    /// than reported (#2973). `started` is whether Sotto has seen the session start; an adapter counts one its own record
    /// names too, as a first send that failed leaves one. `saved` is the mode the thread shows, which a send names. Answer
    /// `MODE_IN_A_NEW_THREAD` only where a new thread's first start uses the mode.
    fn session_mode(&self, _thread_id: &str, started: bool, _saved: Option<&str>) -> SessionMode {
        if started { SessionMode::Keeps { runs_in: None, instead: MODE_ON_NODE } } else { SessionMode::NoSession }
    }

    /// Early-starts a thread's provider session when the user begins typing (`start-thread-session`),
    /// matching `startThreadSession` in `src/main/agents/control.ts`.
    fn start_thread_session(&self, _thread_id: String, _cwd: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    /// Lists native skills for a thread (`refresh-thread-skills`), matching `listThreadSkills` in `workspace.ts`.
    fn list_thread_skills(
        &self,
        _thread_id: String,
        _cwd: String,
        _force_reload: bool,
    ) -> BoxFuture<'_, Result<Value, String>> {
        Box::pin(async { Err("Skills are unavailable for this thread.".into()) })
    }

    /// Reads a thread's waiting questions and permissions from the provider again, as Node's host `refreshThread` reads a
    /// thread for an answer check (ADR-0025). `None` when the adapter has no read of its own: the questions it last
    /// reported are what it holds, so they stand. A failure's words are the adapter's and go no further than the host.
    fn read_thread_requests(&self, _thread_id: String) -> BoxFuture<'_, ThreadRequestsRead> {
        Box::pin(async { Ok(None) })
    }

    /// Drops any live session whose system instructions (such as an owlet's name or role) changed,
    /// matching `threadInstructionsChanged` in `src/main/agents/workspace.ts:6031`.
    fn thread_instructions_changed(&self, _thread_id: String) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }

    /// Lets go of a deleted thread's alias record (ADR-0140 decision 4), as Node's adapters' `forgetThread` do. Asked
    /// while `threads.json` still binds the thread, so a record Node made is found under Node's key for it. An adapter
    /// that keeps no record of its own has nothing to forget.
    fn forget_thread(&self, _thread_id: &str) {}

    /// A side call on this thread's own client, account and model (ADR-0026), as Node's adapters' `writeShortText`
    /// make it: `Ok(None)` when this provider writes nothing for the thread, `Err` when it was asked and failed. Its
    /// words go no further than the host and are never logged. An adapter with no side call writes nothing, as Node's
    /// Muse, Devin and Hermes adapters write nothing.
    fn write_short_text(&self, _thread_id: String, _prompt: ShortTextPrompt) -> BoxFuture<'_, Result<Option<String>, String>> {
        Box::pin(async { Ok(None) })
    }

    /// Creates a native provider fork of an existing thread or sub-agent (`forkThread`, #1028).
    /// Only Codex and Claude Code override this; every other provider starts from a handover instead.
    fn fork_thread(&self, _req: ThreadForkRequest) -> BoxFuture<'_, Result<ThreadForkResult, String>> {
        let label = self.name().to_string();
        Box::pin(async move { Err(format!("{label} has no fork of its own, so nothing was made.")) })
    }

    /// Notifies the adapter that its CLI client binary was updated on disk (ADR-0042),
    /// letting it refresh its detected version for future threads without stopping running turns.
    fn client_updated(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
}

/// Stand-in adapter for providers held by an Owl feature gate or inactive during a referee run.
pub struct HeldProviderAdapter {
    id: String,
    name: String,
}

impl HeldProviderAdapter {
    pub fn new(id: &str) -> Self {
        Self {
            id: id.to_string(),
            name: provider_label(id).to_string(),
        }
    }
}

impl ProviderAdapter for HeldProviderAdapter {
    fn id(&self) -> &str {
        &self.id
    }

    fn name(&self) -> &str {
        &self.name
    }

    fn is_held(&self) -> bool {
        true
    }

    fn status(&self) -> AgentProviderStatus {
        AgentProviderStatus::held(&self.id)
    }

    fn models(&self) -> Vec<AgentModel> {
        Vec::new()
    }

    fn connect(&self, _events: mpsc::UnboundedSender<ProviderEvent>) -> BoxFuture<'_, Result<(), String>> {
        let msg = format!("{} is available in Sotto Owl; it is not in this build.", self.name);
        Box::pin(async move { Err(msg) })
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
        let msg = format!("{} is available in Sotto Owl; it is not in this build.", self.name);
        Box::pin(async move { Err(msg) })
    }

    fn send_message(&self, _req: SendMessageRequest) -> BoxFuture<'_, Result<SendMessageAck, String>> {
        let msg = format!("{} is available in Sotto Owl; it is not in this build.", self.name);
        Box::pin(async move { Err(msg) })
    }

    fn answer_request(&self, _req: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> {
        let msg = format!("{} is available in Sotto Owl; it is not in this build.", self.name);
        Box::pin(async move { Err(msg) })
    }

    fn interrupt(&self, _thread_id: String) -> BoxFuture<'_, Result<(), String>> {
        let msg = format!("{} is available in Sotto Owl; it is not in this build.", self.name);
        Box::pin(async move { Err(msg) })
    }

    fn compact(&self, _thread_id: String) -> BoxFuture<'_, Result<(), String>> {
        let msg = format!("{} is available in Sotto Owl; it is not in this build.", self.name);
        Box::pin(async move { Err(msg) })
    }
}

/// Deterministic in-memory provider used by Rust unit and protocol v1 socket tests.
pub struct MockProviderAdapter {
    id: String,
    name: String,
    version: String,
    connected: Arc<Mutex<bool>>,
    events_tx: Arc<Mutex<Option<mpsc::UnboundedSender<ProviderEvent>>>>,
    active_turns: Arc<Mutex<std::collections::HashMap<String, String>>>,
    /// The next thread read, held until a test answers it.
    held_read: Arc<Mutex<Option<HeldReadEnds>>>,
    /// The threads the host asked this adapter to forget, in order.
    forgotten: Arc<Mutex<Vec<String>>>,
    /// The folder each send went to, in order.
    sent_folders: Arc<Mutex<Vec<String>>>,
    /// The owlet instructions each send carried, in order, by thread.
    sent_owlet_instructions: SentOwletInstructions,
    /// The threads whose provider instructions changed, in order.
    instruction_resets: Arc<Mutex<Vec<String>>>,
    /// What the next side calls answer, in order; once they run out, it writes nothing.
    side_answers: Arc<Mutex<std::collections::VecDeque<SideAnswer>>>,
    /// Each side call asked of it, in order, by thread.
    side_calls: Arc<Mutex<Vec<(String, ShortTextPrompt)>>>,
    /// Whether an interrupt leaves its turn unended, as a provider's turn winds down after one.
    hold_interrupts: Arc<Mutex<bool>>,
    /// The host's thread tool servers, as the host handed them over.
    thread_tools: Arc<Mutex<Option<crate::thread_tools::ThreadTools>>>,
    /// What it answers of every thread's session, where a test said.
    session_mode: Arc<Mutex<Option<SessionMode>>>,
}

type SentOwletInstructions = Arc<Mutex<Vec<(String, Option<String>)>>>;

/// What one of the mock's side calls answers: what it wrote, nothing, or why it failed.
pub type SideAnswer = Result<Option<String>, String>;

/// The adapter's ends of a held read: it tells the test the read began, and waits for what the read returns.
type HeldReadEnds = (oneshot::Sender<()>, oneshot::Receiver<ThreadRequestsRead>);

/// What a provider's read of a thread's waiting requests returns.
pub type ThreadRequestsRead = Result<Option<Vec<Value>>, String>;

/// A mock thread read a test holds: `started` is told once the host asks, and the read returns what `finish` sends.
pub struct HeldThreadRead {
    pub started: oneshot::Receiver<()>,
    pub finish: oneshot::Sender<ThreadRequestsRead>,
}

impl MockProviderAdapter {
    pub fn new(id: &str) -> Self {
        Self {
            id: id.to_string(),
            name: provider_label(id).to_string(),
            version: format!("{id}/0.154.0"),
            connected: Arc::new(Mutex::new(false)),
            events_tx: Arc::new(Mutex::new(None)),
            active_turns: Arc::new(Mutex::new(std::collections::HashMap::new())),
            held_read: Arc::new(Mutex::new(None)),
            forgotten: Arc::new(Mutex::new(Vec::new())),
            sent_folders: Arc::new(Mutex::new(Vec::new())),
            sent_owlet_instructions: Arc::new(Mutex::new(Vec::new())),
            instruction_resets: Arc::new(Mutex::new(Vec::new())),
            side_answers: Arc::default(),
            side_calls: Arc::default(),
            hold_interrupts: Arc::default(),
            thread_tools: Arc::default(),
            session_mode: Arc::default(),
        }
    }

    /// Answers this of every thread's session from here on.
    pub fn answer_session_mode(&self, answer: SessionMode) {
        *self.session_mode.lock().unwrap() = Some(answer);
    }

    /// The host's thread tool servers, once the host handed them to this adapter.
    pub fn thread_tools(&self) -> Option<crate::thread_tools::ThreadTools> {
        self.thread_tools.lock().unwrap().clone()
    }

    /// Leaves each interrupted turn to the provider, unended, as a turn still winding down after its stop.
    pub fn hold_interrupts(&self) {
        *self.hold_interrupts.lock().unwrap() = true;
    }

    /// Queues what the next side call answers.
    pub fn answer_side_call(&self, answer: SideAnswer) {
        self.side_answers.lock().unwrap().push_back(answer);
    }

    /// Each side call asked of it so far, in order, by thread.
    pub fn side_calls(&self) -> Vec<(String, ShortTextPrompt)> {
        self.side_calls.lock().unwrap().clone()
    }

    /// The threads the host asked this adapter to forget, in order.
    pub fn forgotten(&self) -> Vec<String> {
        self.forgotten.lock().unwrap().clone()
    }

    /// The folder each send went to, in order.
    pub fn sent_folders(&self) -> Vec<String> {
        self.sent_folders.lock().unwrap().clone()
    }

    /// The owlet instructions each send carried, in order, by thread.
    pub fn sent_owlet_instructions(&self) -> Vec<(String, Option<String>)> {
        self.sent_owlet_instructions.lock().unwrap().clone()
    }

    /// The threads whose provider instructions changed, in order.
    pub fn instruction_resets(&self) -> Vec<String> {
        self.instruction_resets.lock().unwrap().clone()
    }

    /// Holds the next `read_thread_requests` until the test sends what it returns.
    pub fn hold_next_thread_read(&self) -> HeldThreadRead {
        let (started_tx, started) = oneshot::channel();
        let (finish, finish_rx) = oneshot::channel();
        *self.held_read.lock().unwrap() = Some((started_tx, finish_rx));
        HeldThreadRead { started, finish }
    }

    pub fn complete_turn(&self, thread_id: &str, reply_text: &str) {
        let turn_id = self
            .active_turns
            .lock()
            .unwrap()
            .remove(thread_id)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        if let Some(tx) = self.events_tx.lock().unwrap().as_ref() {
            let msg_id = Uuid::new_v4().to_string();
            let now = now_iso();
            let _ = tx.send(ProviderEvent::MessageAdded {
                thread_id: thread_id.to_string(),
                message: StoredMessage {
                    id: msg_id,
                    role: "assistant".into(),
                    text: reply_text.to_string(),
                    created_at: now.clone(),
                    command_id: None,
                    turn_message_id: None,
                    attachments: None,
                    watcher_own_change: None,
                    watcher_observed_changes: None,
                    provider_error: None,
                    handover: None,
                },
            });
            let _ = tx.send(ProviderEvent::TurnCompleted {
                thread_id: thread_id.to_string(),
                turn_id,
                status: "completed".into(),
            });
        }
    }

    /// Ends the thread's running turn as failed, with no reply.
    pub fn fail_turn(&self, thread_id: &str) {
        let turn_id = self
            .active_turns
            .lock()
            .unwrap()
            .remove(thread_id)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        if let Some(tx) = self.events_tx.lock().unwrap().as_ref() {
            let _ = tx.send(ProviderEvent::TurnCompleted {
                thread_id: thread_id.to_string(),
                turn_id,
                status: "failed".into(),
            });
        }
    }

    pub fn emit_request(&self, thread_id: &str, request: Value) {
        if let Some(tx) = self.events_tx.lock().unwrap().as_ref() {
            let _ = tx.send(ProviderEvent::RequestOpened {
                thread_id: thread_id.to_string(),
                request,
            });
        }
    }
}

impl ProviderAdapter for MockProviderAdapter {
    fn id(&self) -> &str {
        &self.id
    }

    fn use_thread_tools(&self, tools: crate::thread_tools::ThreadTools) {
        *self.thread_tools.lock().unwrap() = Some(tools);
    }

    fn forget_thread(&self, thread_id: &str) {
        self.forgotten.lock().unwrap().push(thread_id.to_string());
    }

    fn session_mode(&self, _thread_id: &str, started: bool, _saved: Option<&str>) -> SessionMode {
        let kept = started.then_some(SessionMode::Keeps { runs_in: None, instead: MODE_ON_NODE });
        self.session_mode.lock().unwrap().clone().or(kept).unwrap_or(SessionMode::NoSession)
    }

    fn thread_instructions_changed(&self, thread_id: String) -> BoxFuture<'_, ()> {
        self.instruction_resets.lock().unwrap().push(thread_id);
        Box::pin(async {})
    }

    fn name(&self) -> &str {
        &self.name
    }

    fn status(&self) -> AgentProviderStatus {
        let connected = *self.connected.lock().unwrap();
        AgentProviderStatus {
            id: self.id.clone(),
            name: self.name.clone(),
            connection: if connected { "connected" } else { "disconnected" }.into(),
            version: self.version.clone(),
            capabilities: AgentCapabilities::full(),
            error: None,
        }
    }

    fn models(&self) -> Vec<AgentModel> {
        vec![AgentModel {
            id: public_provider_entity_id(&self.id, "model", "fixture-model"),
            name: format!("Fixture {}", self.name),
            provider: self.name.clone(),
            provider_id: self.id.clone(),
            ready: true,
            default_reasoning_effort: Some("low".into()),
            reasoning_efforts: Some(vec!["low".into(), "high".into()]),
            runtime_modes: Some(vec![
                "approval-required".into(),
                "auto-accept-edits".into(),
                "auto".into(),
                "full-access".into(),
            ]),
            provider_modes: None,
            supports_images: Some(true),
        }]
    }

    fn client_update(&self) -> Option<ClientUpdateRow> {
        Some(ClientUpdateRow {
            id: self.id.clone(),
            installed: "0.154.0".into(),
            behind: false,
            can_install: false,
            channel: "unknown".into(),
            state: "idle".into(),
            checked_at: Some(now_iso()),
            ..Default::default()
        })
    }

    fn connect(&self, events: mpsc::UnboundedSender<ProviderEvent>) -> BoxFuture<'_, Result<(), String>> {
        *self.connected.lock().unwrap() = true;
        *self.events_tx.lock().unwrap() = Some(events.clone());
        let status = self.status();
        let models = self.models();
        let update = self.client_update();
        let provider_id = self.id.clone();
        Box::pin(async move {
            let _ = events.send(ProviderEvent::StatusChanged {
                provider_id,
                status,
                models,
                client_update: update,
            });
            Ok(())
        })
    }

    fn disconnect(&self) -> BoxFuture<'_, Result<(), String>> {
        *self.connected.lock().unwrap() = false;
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
        self.sent_folders.lock().unwrap().push(req.cwd.clone());
        self.sent_owlet_instructions
            .lock()
            .unwrap()
            .push((req.thread_id.clone(), req.owlet_instructions.clone()));
        let message_id = req.message_id;
        let turn_id = Uuid::new_v4().to_string();
        self.active_turns
            .lock()
            .unwrap()
            .insert(req.thread_id.clone(), turn_id.clone());
        let tx = self.events_tx.lock().unwrap().clone();
        let id_prefix = self.id.clone();
        Box::pin(async move {
            if let Some(tx) = tx {
                let activity = json!({
                    "id": format!("{id_prefix}-activity-{}", Uuid::new_v4()),
                    "kind": "turn",
                    "sequence": 0,
                    "startedAt": now_iso(),
                    "status": "running",
                    "timingSource": "provider",
                    "title": "Working",
                    "turnId": turn_id,
                    "afterMessageId": message_id,
                });
                let _ = tx.send(ProviderEvent::TurnStarted {
                    thread_id: req.thread_id,
                    turn_id: turn_id.clone(),
                    after_message_id: Some(message_id.clone()),
                    activity,
                });
            }
            Ok(SendMessageAck {
                message_id,
                turn_id,
                status: "accepted".into(),
                provider_latency_ms: 1,
            })
        })
    }

    fn answer_request(&self, req: AnswerRequestInput) -> BoxFuture<'_, Result<(), String>> {
        let tx = self.events_tx.lock().unwrap().clone();
        Box::pin(async move {
            if let Some(tx) = tx {
                let _ = tx.send(ProviderEvent::RequestCleared {
                    thread_id: req.thread_id,
                    request_id: req.request_id,
                });
            }
            Ok(())
        })
    }

    fn interrupt(&self, thread_id: String) -> BoxFuture<'_, Result<(), String>> {
        if *self.hold_interrupts.lock().unwrap() {
            return Box::pin(async { Ok(()) });
        }
        let turn_id = self
            .active_turns
            .lock()
            .unwrap()
            .remove(&thread_id)
            .unwrap_or_default();
        let tx = self.events_tx.lock().unwrap().clone();
        Box::pin(async move {
            if let Some(tx) = tx {
                let _ = tx.send(ProviderEvent::TurnCompleted {
                    thread_id,
                    turn_id,
                    status: "interrupted".into(),
                });
            }
            Ok(())
        })
    }

    fn compact(&self, _thread_id: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn read_thread_requests(&self, _thread_id: String) -> BoxFuture<'_, ThreadRequestsRead> {
        let held = self.held_read.lock().unwrap().take();
        Box::pin(async move {
            let Some((started, finish)) = held else {
                return Ok(None);
            };
            let _ = started.send(());
            finish.await.unwrap_or(Ok(None))
        })
    }

    fn write_short_text(&self, thread_id: String, prompt: ShortTextPrompt) -> BoxFuture<'_, Result<Option<String>, String>> {
        self.side_calls.lock().unwrap().push((thread_id, prompt));
        let answer = self.side_answers.lock().unwrap().pop_front();
        Box::pin(async move { answer.unwrap_or(Ok(None)) })
    }
}
