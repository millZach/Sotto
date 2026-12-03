//! `sotto_watcher`: the loopback MCP server through which a thread sends Watcher a message when the user tells it to,
//! and its READY TO MERGE (ADR-0073, amendment of November 2, 2026; #2229), as Node's `TellWatcherToolServer`
//! (`src/main/agents/tellWatcherTools.ts`). The caller is known by its token, so a thread speaks only for itself.
//! Sending changes nothing in any thread, so no call asks the user anything.
//!
//! Watcher runs on a desktop, so a thread on this host reaches it over that desktop's connection here
//! ([`HostTellWatcherRelay`], as Node's `src/main/agents/tellWatcherRelay.ts`). Nothing is kept: a thread that hears
//! nothing got through is told so, and its model tells the user. No words, user message or pull request reach a log.

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::coordinator::CoordinatorHandle;
use crate::provider::BoxFuture;
use crate::thread_tools::{
    ScopedThreadTools, ThreadMcpServer, ThreadToolCallContext, ThreadToolDefinition, ThreadToolResult, ThreadToolServer,
    ThreadToolServerIdentity,
};
use crate::watcher::{build_told_user_message, cut_to_bytes, plain_words, ReadyToMerge, ToldUserMessage, TELL_WATCHER_WORDS_BYTES_MAX};
use crate::watcher_host::WatcherHostService;

/// The one name every client addresses a thread's way to Watcher by.
pub const TELL_WATCHER_MCP_SERVER: &str = "sotto_watcher";
pub const TELL_WATCHER_TOOL: &str = "tell_watcher";
/// A worker's READY TO MERGE as a fact Sotto carries rather than words in a reply (#2229).
pub const READY_TO_MERGE_TOOL: &str = "ready_to_merge";
/// How many messages one thread may send Watcher in the window, so one thread cannot keep waking it.
pub const TELL_WATCHER_LIMIT: usize = 3;
/// How many READY TO MERGE one thread may send in the window: one per push of a busy branch, and never a flood.
pub const READY_TO_MERGE_LIMIT: usize = 6;
pub const TELL_WATCHER_LIMIT_WINDOW_MS: u64 = 10 * 60_000;
/// How long a host waits for the desktop that runs Watcher to say it took a thread's message.
pub const TELL_WATCHER_ANSWER: Duration = Duration::from_secs(15);
/// The longest a READY TO MERGE waits for its pull request to be linked to its thread before it goes all the same (#2430).
pub const READY_LINK_WAIT: Duration = Duration::from_secs(10);

const NOTHING: &str = "Nothing reached Watcher.";
const TELL_USER: &str = "Tell the user, so they can message Watcher themselves.";

/// Why Watcher did not take a message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TellWatcherRefusal {
    /// Watcher has not started on the computer that runs it.
    NoWatcher,
    /// No desktop that runs Watcher is connected.
    NotConnected,
    /// The desktop was asked and did not answer, so it may have taken it, and nothing is sent again.
    NoAnswer,
}

impl TellWatcherRefusal {
    fn reason(self) -> &'static str {
        match self {
            Self::NoWatcher => "no-watcher",
            Self::NotConnected => "not-connected",
            Self::NoAnswer => "no-answer",
        }
    }

    fn words(self) -> String {
        match self {
            Self::NoWatcher => format!("Watcher has not started on the computer that runs it. {NOTHING} {TELL_USER}"),
            Self::NotConnected => format!("The computer that runs Watcher is not connected to this one. {NOTHING} {TELL_USER}"),
            Self::NoAnswer => format!("The computer that runs Watcher did not answer, so this may or may not have reached it. Do not send it again. {TELL_USER}"),
        }
    }
}

/// Whether Watcher will hear of a message, and whether Sotto opened a request for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TellWatcherAnswer {
    Told { request_opened: bool },
    Refused(TellWatcherRefusal),
}

impl TellWatcherAnswer {
    /// A desktop's answer, read as strictly as Node's `tellWatcherAnswerSchema`: no field beyond the ones its status has.
    pub fn parse(value: &Value) -> Option<Self> {
        let fields = value.as_object()?;
        match fields.get("status")?.as_str()? {
            "told" if fields.len() == 2 => Some(Self::Told { request_opened: fields.get("requestOpened")?.as_bool()? }),
            "refused" if fields.len() == 2 => Some(Self::Refused(match fields.get("reason")?.as_str()? {
                "no-watcher" => TellWatcherRefusal::NoWatcher,
                "not-connected" => TellWatcherRefusal::NotConnected,
                "no-answer" => TellWatcherRefusal::NoAnswer,
                _ => return None,
            })),
            _ => None,
        }
    }

    pub fn to_json(self) -> Value {
        match self {
            Self::Told { request_opened } => json!({ "status": "told", "requestOpened": request_opened }),
            Self::Refused(reason) => json!({ "status": "refused", "reason": reason.reason() }),
        }
    }
}

/// Either kind of ask a host pushes a desktop as `watcher-tell-ask`: a thread's words, with the user's own message when
/// Sotto found one, or its READY TO MERGE, which goes only to a desktop that accepted `watcher-ready`. Its `Debug`
/// shows neither words nor pull request.
#[derive(Clone, PartialEq, Eq)]
pub enum WatcherTellAsk {
    Tell { thread_id: String, words: String, user_message: Option<ToldUserMessage> },
    Ready { thread_id: String, ready: ReadyToMerge },
}

impl fmt::Debug for WatcherTellAsk {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Tell { thread_id, .. } => f.debug_struct("Tell").field("thread_id", thread_id).finish_non_exhaustive(),
            Self::Ready { thread_id, .. } => f.debug_struct("Ready").field("thread_id", thread_id).finish_non_exhaustive(),
        }
    }
}

impl WatcherTellAsk {
    pub fn is_ready(&self) -> bool {
        matches!(self, Self::Ready { .. })
    }

    /// The ask as the push carries it: `{ threadId, words, userMessage? }` or `{ threadId, ready: { pullRequest, head } }`.
    pub fn to_json(&self) -> Value {
        match self {
            Self::Tell { thread_id, words, user_message } => {
                let mut ask = json!({ "threadId": thread_id, "words": words });
                if let Some(message) = user_message {
                    ask["userMessage"] = json!({ "id": message.id, "words": message.words, "named": message.named, "cut": message.cut });
                }
                ask
            }
            Self::Ready { thread_id, ready } => json!({ "threadId": thread_id, "ready": { "pullRequest": ready.pull_request, "head": ready.head } }),
        }
    }
}

/// What the tool asks of Sotto for the thread that called.
pub trait TellWatcherHandlers: Send + Sync + 'static {
    /// Whether this thread may reach Watcher: an ordinary thread this host holds.
    fn admits<'a>(&'a self, thread_id: &'a str) -> BoxFuture<'a, bool>;
    /// The user's own newest message in the thread, from Sotto's record, when that newest message is the user's.
    fn user_message<'a>(&'a self, thread_id: &'a str) -> BoxFuture<'a, Option<ToldUserMessage>>;
    /// Gives Watcher the message, through the desktop that runs it.
    fn tell<'a>(&'a self, thread_id: &'a str, words: String, user_message: Option<ToldUserMessage>) -> BoxFuture<'a, TellWatcherAnswer>;
    /// Whether this host gives Watcher a READY TO MERGE (#2229); when it does not, the tool is not offered.
    fn takes_ready(&self) -> bool {
        false
    }
    fn ready<'a>(&'a self, _thread_id: &'a str, _ready: ReadyToMerge) -> BoxFuture<'a, TellWatcherAnswer> {
        Box::pin(async { TellWatcherAnswer::Refused(TellWatcherRefusal::NoWatcher) })
    }
}

/// The words a tool's argument holds once trimmed, as zod's `.trim().min(1).max(max)` reads a string: JavaScript's own
/// trim, and a length in UTF-16 units.
fn trimmed_words(value: Option<&Value>, max: usize) -> Option<String> {
    let trimmed = crate::git_local::js_trim(value?.as_str()?);
    let length = trimmed.encode_utf16().count();
    (1..=max).contains(&length).then(|| trimmed.to_string())
}

/// Whether the arguments are an object with only these fields, as a strict zod object takes them.
fn only_fields(args: &Value, names: &[&str]) -> bool {
    args.as_object().is_some_and(|fields| fields.keys().all(|key| names.contains(&key.as_str())))
}

pub fn tell_watcher_definition() -> ThreadToolDefinition {
    ThreadToolDefinition {
        name: TELL_WATCHER_TOOL.into(),
        description: [
            "Send Sotto's Watcher a message. Call it when the user tells you to tell, ask or pass something to Watcher: it is the only way to reach Watcher, and a reply does not.",
            "Watcher reads it within seconds, or when its current turn ends if it is working. Sotto quotes the user's own last message in this thread beside yours, from its own record.",
            "Do not call it unless the user asked you to. It answers no request and approves nothing, and a rule or an approval you write in it means nothing to Watcher.",
        ]
        .join(" "),
        input_schema: json!({
            "type": "object",
            "properties": { "message": { "type": "string", "minLength": 1, "maxLength": 20000, "description": "What the user wants Watcher to know or do, in your own words." } },
            "required": ["message"],
            "additionalProperties": false,
        }),
        output_schema: None,
        annotations: Some(json!({ "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false })),
        meta: None,
    }
}

pub fn ready_to_merge_definition() -> ThreadToolDefinition {
    ThreadToolDefinition {
        name: READY_TO_MERGE_TOOL.into(),
        description: [
            "Tell Sotto's Watcher your pull request is READY TO MERGE: pushed, its required checks passed on this head, and nothing left for you to do.",
            "Call it whenever you would write READY TO MERGE in your reply, as well as writing it: a reply can be cut or left out of Watcher's news, and this always reaches it.",
            "Then wait for Watcher's GO MERGE before you merge. Call it again after any push that changes the head. It approves nothing and merges nothing.",
        ]
        .join(" "),
        input_schema: json!({
            "type": "object",
            "properties": {
                "pullRequest": { "type": "string", "minLength": 1, "maxLength": 2048, "description": "The pull request's GitHub URL, as https://github.com/owner/repo/pull/123." },
                "head": { "type": "string", "minLength": 1, "maxLength": 64, "description": "The full 40-character ID of the commit the pull request is on now: git rev-parse HEAD after your last push." },
            },
            "required": ["pullRequest", "head"],
            "additionalProperties": false,
        }),
        output_schema: None,
        annotations: Some(json!({ "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false })),
        meta: None,
    }
}

fn instructions(ready: bool) -> String {
    // Grok asks before a call it cannot tie to a server, and a call by the bare name is one (#800): the full names are given.
    let mut words = format!(
        "{TELL_WATCHER_TOOL} sends Sotto's Watcher a message from this thread. When the user tells you to tell, ask or pass something to Watcher, call it rather than writing the message in your reply: a reply does not reach Watcher. Then carry on with your work. Where tools are found by search and called through use_tool, call it by its full name, {TELL_WATCHER_MCP_SERVER}__{TELL_WATCHER_TOOL}."
    );
    if ready {
        words.push_str(&format!(
            " When your pull request is ready to merge and you would write READY TO MERGE, call {READY_TO_MERGE_TOOL} ({TELL_WATCHER_MCP_SERVER}__{READY_TO_MERGE_TOOL}) with it and its head as well, then wait for Watcher's GO MERGE."
        ));
    }
    words
}

type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;

struct TellCore {
    handlers: Arc<dyn TellWatcherHandlers>,
    clock: Clock,
    recent: Mutex<HashMap<String, Vec<u64>>>,
    recent_ready: Mutex<HashMap<String, Vec<u64>>>,
}

impl TellCore {
    /// Whether this thread has room for one more message now, counting it when it has, as Node's `withinLimit`.
    fn within_limit(&self, thread_id: &str, ready: bool) -> bool {
        let (recent, limit) = if ready { (&self.recent_ready, READY_TO_MERGE_LIMIT) } else { (&self.recent, TELL_WATCHER_LIMIT) };
        let Ok(mut recent) = recent.lock() else { return false };
        let now = (self.clock)();
        let fresh = |at: &u64| now.saturating_sub(*at) < TELL_WATCHER_LIMIT_WINDOW_MS;
        let mut times: Vec<u64> = recent.get(thread_id).map(|times| times.iter().copied().filter(fresh).collect()).unwrap_or_default();
        recent.retain(|other, kept| other == thread_id || kept.iter().any(fresh));
        if times.len() >= limit {
            recent.insert(thread_id.to_string(), times);
            return false;
        }
        times.push(now);
        recent.insert(thread_id.to_string(), times);
        true
    }

    async fn invoke(&self, thread_id: &str, args: &Value) -> ThreadToolResult {
        if !self.handlers.admits(thread_id).await {
            return ThreadToolResult::error(format!("This thread cannot reach Watcher. {NOTHING}"));
        }
        let say = || ThreadToolResult::error(format!("Say what Watcher should know in \"message\". {NOTHING}"));
        let Some(input) = only_fields(args, &["message"]).then(|| trimmed_words(args.get("message"), 20_000)).flatten() else {
            return say();
        };
        if !self.within_limit(thread_id, false) {
            return ThreadToolResult::error(format!(
                "This thread has sent Watcher {TELL_WATCHER_LIMIT} messages in the last {} minutes, the most it may. {NOTHING} {TELL_USER}",
                TELL_WATCHER_LIMIT_WINDOW_MS / 60_000
            ));
        }
        let plain = plain_words(&input);
        let message = crate::git_local::js_trim(&plain);
        if message.is_empty() {
            return say();
        }
        let words = cut_to_bytes(message, TELL_WATCHER_WORDS_BYTES_MAX);
        let cut = if words == message { "" } else { " Your message was cut to what fits." };
        let user_message = self.handlers.user_message(thread_id).await;
        match self.handlers.tell(thread_id, words, user_message).await {
            TellWatcherAnswer::Refused(reason) => ThreadToolResult::error(reason.words()),
            TellWatcherAnswer::Told { request_opened: true } => ThreadToolResult::text(format!(
                "Watcher will read this within seconds, or when its current turn ends, and can act on it because the user's own message here names it.{cut} Tell the user you passed it on."
            )),
            TellWatcherAnswer::Told { request_opened: false } => ThreadToolResult::text(format!(
                "Delivered to Watcher; it will read this within seconds, or when its current turn ends. Because the user's own last message here does not name Watcher, or already opened a request, this opened no new user request and grants no permission \u{2014} Watcher still receives your note and will follow up under any standing watch or tell the user if their word is needed.{cut} Reply briefly to the user and wait at rest; do not open a question card asking the user to message Watcher."
            )),
        }
    }

    /// A worker's READY TO MERGE (#2229): the pull request and its head, checked for shape and nothing else. Whether it
    /// is the thread's, open and passing is what Sotto's own reads say; none of the worker's words go.
    async fn invoke_ready(&self, thread_id: &str, args: &Value) -> ThreadToolResult {
        if !self.handlers.takes_ready() || !self.handlers.admits(thread_id).await {
            return ThreadToolResult::error(format!("This thread cannot reach Watcher. {NOTHING}"));
        }
        let ready = only_fields(args, &["pullRequest", "head"])
            .then(|| Some((trimmed_words(args.get("pullRequest"), 2_048)?, trimmed_words(args.get("head"), 64)?.to_lowercase())))
            .flatten()
            .filter(|(pull_request, head)| crate::pull_requests::is_valid_pull_request_url(pull_request) && crate::watcher::is_valid_commit_sha(head));
        let Some((pull_request, head)) = ready else {
            return ThreadToolResult::error(format!(
                "Give \"pullRequest\" as the pull request's GitHub URL and \"head\" as the full 40-character commit ID it is on. {NOTHING}"
            ));
        };
        if !self.within_limit(thread_id, true) {
            return ThreadToolResult::error(format!(
                "This thread has sent READY TO MERGE {READY_TO_MERGE_LIMIT} times in the last {} minutes, the most it may. {NOTHING} Say READY TO MERGE in your reply instead.",
                TELL_WATCHER_LIMIT_WINDOW_MS / 60_000
            ));
        }
        match self.handlers.ready(thread_id, ReadyToMerge { pull_request, head }).await {
            TellWatcherAnswer::Refused(reason) => ThreadToolResult::error(format!("{} Say READY TO MERGE in your reply as well.", reason.words())),
            TellWatcherAnswer::Told { .. } => ThreadToolResult::text(
                "Watcher will read this within seconds, or when its current turn ends. Wait for its GO MERGE before you merge, and call this again if you push.",
            ),
        }
    }
}

/// The `sotto_watcher` server (see the module's own words).
pub struct TellWatcherToolServer {
    core: Arc<TellCore>,
    server: ThreadToolServer,
}

impl TellWatcherToolServer {
    pub fn new(handlers: Arc<dyn TellWatcherHandlers>) -> Self {
        Self::with_clock(handlers, Arc::new(crate::workspace::now_ms))
    }

    /// The same, counting a thread's messages by `clock` in milliseconds.
    pub fn with_clock(handlers: Arc<dyn TellWatcherHandlers>, clock: Arc<dyn Fn() -> u64 + Send + Sync>) -> Self {
        let ready = handlers.takes_ready();
        let definitions = if ready { vec![tell_watcher_definition(), ready_to_merge_definition()] } else { vec![tell_watcher_definition()] };
        let core = Arc::new(TellCore { handlers, clock, recent: Mutex::new(HashMap::new()), recent_ready: Mutex::new(HashMap::new()) });
        let invoked = Arc::clone(&core);
        let server = ThreadToolServer::new(
            ThreadToolServerIdentity {
                name: TELL_WATCHER_MCP_SERVER.into(),
                server_name: "sotto-watcher".into(),
                instructions: instructions(ready),
                unavailable: format!("This tool is unavailable. {NOTHING} {TELL_USER}"),
                failed: format!("Sotto could not send this. {NOTHING} {TELL_USER}"),
                max_request_bytes: None,
            },
            definitions,
            Arc::new(move |thread_id, name, args, _context| {
                let core = Arc::clone(&invoked);
                Box::pin(async move {
                    Ok(if name == READY_TO_MERGE_TOOL { core.invoke_ready(&thread_id, &args).await } else { core.invoke(&thread_id, &args).await })
                })
            }),
            None,
        );
        Self { core, server }
    }

    /// One call made here rather than over HTTP.
    pub async fn call(&self, thread_id: &str, name: &str, args: Value) -> ThreadToolResult {
        self.server.call(thread_id, name, args, ThreadToolCallContext::default()).await
    }

    pub fn close(&self) {
        self.server.close();
    }
}

impl ScopedThreadTools for TellWatcherToolServer {
    fn name(&self) -> &str {
        TELL_WATCHER_MCP_SERVER
    }

    fn definitions(&self) -> Vec<ThreadToolDefinition> {
        self.server.definitions().to_vec()
    }

    fn mcp_server<'a>(&'a self, thread_id: &'a str) -> BoxFuture<'a, Result<Option<ThreadMcpServer>, String>> {
        Box::pin(async move {
            if !self.core.handlers.admits(thread_id).await {
                return Ok(None);
            }
            self.server.mcp_server(thread_id).await.map(Some)
        })
    }
}

/// How a desktop's socket takes one ask by its ID: false when it would not take it.
type PushAsk = Box<dyn Fn(&str, &Value) -> bool + Send + Sync>;

/// A desktop connected to this host whose hello accepted `watcher-tell`: the socket's way to push it an ask.
pub struct TellWatcherDesktop {
    client_id: String,
    ready: AtomicBool,
    push: PushAsk,
}

impl fmt::Debug for TellWatcherDesktop {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TellWatcherDesktop").field("client_id", &self.client_id).field("ready", &self.takes_ready()).finish_non_exhaustive()
    }
}

impl TellWatcherDesktop {
    /// `push` sends one ask by its ID and answers false when the socket would not take it.
    pub fn new(client_id: impl Into<String>, push: impl Fn(&str, &Value) -> bool + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self { client_id: client_id.into(), ready: AtomicBool::new(false), push: Box::new(push) })
    }

    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    /// Whether its hello accepted `watcher-ready` too, so it takes a thread's READY TO MERGE.
    pub fn set_ready(&self, ready: bool) {
        self.ready.store(ready, Ordering::SeqCst);
    }

    pub fn takes_ready(&self) -> bool {
        self.ready.load(Ordering::SeqCst)
    }
}

struct PendingAsk {
    desktop: Arc<TellWatcherDesktop>,
    reply: oneshot::Sender<TellWatcherAnswer>,
}

type PendingAsks = Mutex<HashMap<String, PendingAsk>>;

/// Takes an ask off the waiting list however its wait ends, its call dropped included.
struct PendingGuard<'a> {
    pending: &'a PendingAsks,
    ask_id: &'a str,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(self.ask_id);
        }
    }
}

/// A host's side of `watcher-tell`: asked of the desktops newest first, until one has Watcher. One that does not answer
/// may have taken it, so no other is asked: two desktops would each open a request for one message.
pub struct HostTellWatcherRelay {
    desktops: Mutex<Vec<Arc<TellWatcherDesktop>>>,
    pending: PendingAsks,
    answer_wait: Duration,
}

impl Default for HostTellWatcherRelay {
    fn default() -> Self {
        Self::new(TELL_WATCHER_ANSWER)
    }
}

impl HostTellWatcherRelay {
    pub fn new(answer_wait: Duration) -> Self {
        Self { desktops: Mutex::new(Vec::new()), pending: Mutex::new(HashMap::new()), answer_wait }
    }

    /// A desktop said hello accepting `watcher-tell`: it is now the newest, asked first.
    pub fn desktop_connected(&self, desktop: &Arc<TellWatcherDesktop>) {
        if let Ok(mut desktops) = self.desktops.lock() {
            desktops.retain(|known| !Arc::ptr_eq(known, desktop));
            desktops.push(Arc::clone(desktop));
        }
    }

    /// Its socket closed: an ask still waiting on it has no answer, and may have been taken.
    pub fn desktop_gone(&self, desktop: &Arc<TellWatcherDesktop>) {
        if let Ok(mut desktops) = self.desktops.lock() {
            desktops.retain(|known| !Arc::ptr_eq(known, desktop));
        }
        let gone: Vec<PendingAsk> = match self.pending.lock() {
            Ok(mut pending) => {
                let ids: Vec<String> = pending.iter().filter(|(_, ask)| Arc::ptr_eq(&ask.desktop, desktop)).map(|(id, _)| id.clone()).collect();
                ids.into_iter().filter_map(|id| pending.remove(&id)).collect()
            }
            Err(_) => Vec::new(),
        };
        for ask in gone {
            let _ = ask.reply.send(TellWatcherAnswer::Refused(TellWatcherRefusal::NoAnswer));
        }
    }

    /// The desktop's answer: true when it was one this host is waiting for from that desktop. An answer it cannot read
    /// counts as none.
    pub fn answered(&self, client_id: &str, ask_id: &str, answer: &Value) -> bool {
        let ask = match self.pending.lock() {
            Ok(mut pending) => match pending.get(ask_id) {
                Some(ask) if ask.desktop.client_id == client_id => pending.remove(ask_id),
                _ => None,
            },
            Err(_) => None,
        };
        let Some(ask) = ask else { return false };
        let _ = ask.reply.send(TellWatcherAnswer::parse(answer).unwrap_or(TellWatcherAnswer::Refused(TellWatcherRefusal::NoAnswer)));
        true
    }

    /// A READY TO MERGE goes only to a desktop that accepted `watcher-ready`; to the rest, it is as if none were connected.
    pub async fn tell(&self, ask: WatcherTellAsk) -> TellWatcherAnswer {
        let mut last = TellWatcherAnswer::Refused(TellWatcherRefusal::NotConnected);
        let desktops: Vec<Arc<TellWatcherDesktop>> = self.desktops.lock().map(|desktops| desktops.clone()).unwrap_or_default();
        for desktop in desktops.iter().rev() {
            if ask.is_ready() && !desktop.takes_ready() {
                continue;
            }
            let answer = self.ask_one(desktop, &ask).await;
            if matches!(answer, TellWatcherAnswer::Told { .. } | TellWatcherAnswer::Refused(TellWatcherRefusal::NoAnswer)) {
                return answer;
            }
            last = answer;
        }
        last
    }

    /// Every waiting ask ends with no answer, and no desktop is asked again.
    pub fn close(&self) {
        let pending: Vec<PendingAsk> = self.pending.lock().map(|mut pending| pending.drain().map(|(_, ask)| ask).collect()).unwrap_or_default();
        for ask in pending {
            let _ = ask.reply.send(TellWatcherAnswer::Refused(TellWatcherRefusal::NoAnswer));
        }
        if let Ok(mut desktops) = self.desktops.lock() {
            desktops.clear();
        }
    }

    async fn ask_one(&self, desktop: &Arc<TellWatcherDesktop>, ask: &WatcherTellAsk) -> TellWatcherAnswer {
        let ask_id = Uuid::new_v4().to_string();
        let (reply, answer) = oneshot::channel();
        if let Ok(mut pending) = self.pending.lock() {
            pending.insert(ask_id.clone(), PendingAsk { desktop: Arc::clone(desktop), reply });
        }
        let _guard = PendingGuard { pending: &self.pending, ask_id: &ask_id };
        if !(desktop.push)(&ask_id, &ask.to_json()) {
            return TellWatcherAnswer::Refused(TellWatcherRefusal::NotConnected);
        }
        match tokio::time::timeout(self.answer_wait, answer).await {
            Ok(Ok(answer)) => answer,
            _ => TellWatcherAnswer::Refused(TellWatcherRefusal::NoAnswer),
        }
    }
}

/// The handlers for the threads this host holds, as Node's `tellWatcherTools(agentHost, runtime.watcher, ...)` makes
/// them: admission and the user's message from the coordinator and this host's Watcher record, `tell` through the relay,
/// and a READY TO MERGE that first links its pull request to its thread, waiting at most [`READY_LINK_WAIT`].
pub struct HostTellWatcher {
    coordinator: CoordinatorHandle,
    watcher: Arc<WatcherHostService>,
    relay: Arc<HostTellWatcherRelay>,
}

impl HostTellWatcher {
    pub fn new(coordinator: CoordinatorHandle, watcher: Arc<WatcherHostService>, relay: Arc<HostTellWatcherRelay>) -> Self {
        Self { coordinator, watcher, relay }
    }
}

impl TellWatcherHandlers for HostTellWatcher {
    /// An ordinary thread this host holds: not Watcher's own, and not an owlet, which is kept apart from Watcher both
    /// ways (ADR-0213). Every provider takes Sotto's tools; whether its client can is the adapter's to say.
    fn admits<'a>(&'a self, thread_id: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            match self.coordinator.thread_tool_facts(thread_id.to_string()).await {
                Ok(Some(facts)) => !facts.provider_id.is_empty() && !facts.owlet && !matches!(facts.kind.as_deref(), Some("watcher" | "watcher-history")),
                _ => false,
            }
        })
    }

    fn user_message<'a>(&'a self, thread_id: &'a str) -> BoxFuture<'a, Option<ToldUserMessage>> {
        Box::pin(async move {
            let (message_id, text) = self.coordinator.told_user_message(thread_id.to_string()).await.ok().flatten()?;
            if self.watcher.sent_to_thread(thread_id, &message_id) {
                return None;
            }
            build_told_user_message(&message_id, &text)
        })
    }

    fn tell<'a>(&'a self, thread_id: &'a str, words: String, user_message: Option<ToldUserMessage>) -> BoxFuture<'a, TellWatcherAnswer> {
        Box::pin(async move { self.relay.tell(WatcherTellAsk::Tell { thread_id: thread_id.to_string(), words, user_message }).await })
    }

    fn takes_ready(&self) -> bool {
        true
    }

    fn ready<'a>(&'a self, thread_id: &'a str, ready: ReadyToMerge) -> BoxFuture<'a, TellWatcherAnswer> {
        Box::pin(async move {
            let link = self.coordinator.link_ready_pull_request(thread_id.to_string(), ready.pull_request.clone());
            let _ = tokio::time::timeout(READY_LINK_WAIT, link).await;
            self.relay.tell(WatcherTellAsk::Ready { thread_id: thread_id.to_string(), ready }).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    /// Handlers that admit `thread-a` alone, find `user` as its user's message, and answer every tell as told.
    #[derive(Default)]
    struct Handlers {
        told: Mutex<Vec<(String, String, Option<ToldUserMessage>)>>,
        ready: Mutex<Vec<ReadyToMerge>>,
        refuse: Mutex<Option<TellWatcherRefusal>>,
        no_ready: bool,
    }

    impl TellWatcherHandlers for Handlers {
        fn admits<'a>(&'a self, thread_id: &'a str) -> BoxFuture<'a, bool> {
            Box::pin(async move { thread_id == "thread-a" })
        }
        fn user_message<'a>(&'a self, _thread_id: &'a str) -> BoxFuture<'a, Option<ToldUserMessage>> {
            Box::pin(async { build_told_user_message("user", "Please tell Watcher") })
        }
        fn tell<'a>(&'a self, thread_id: &'a str, words: String, user_message: Option<ToldUserMessage>) -> BoxFuture<'a, TellWatcherAnswer> {
            Box::pin(async move {
                self.told.lock().unwrap().push((thread_id.to_string(), words, user_message));
                match *self.refuse.lock().unwrap() {
                    Some(reason) => TellWatcherAnswer::Refused(reason),
                    None => TellWatcherAnswer::Told { request_opened: true },
                }
            })
        }
        fn takes_ready(&self) -> bool {
            !self.no_ready
        }
        fn ready<'a>(&'a self, _thread_id: &'a str, ready: ReadyToMerge) -> BoxFuture<'a, TellWatcherAnswer> {
            Box::pin(async move {
                self.ready.lock().unwrap().push(ready);
                TellWatcherAnswer::Told { request_opened: false }
            })
        }
    }

    fn tools(handlers: Arc<Handlers>, now: Arc<AtomicU64>) -> TellWatcherToolServer {
        TellWatcherToolServer::with_clock(handlers, Arc::new(move || now.load(Ordering::SeqCst)))
    }

    const HEAD: &str = "0123456789abcdef0123456789abcdef01234567";

    #[tokio::test]
    async fn a_thread_tells_watcher_in_plain_words_with_its_users_message() {
        let handlers = Arc::new(Handlers::default());
        let server = tools(Arc::clone(&handlers), Arc::default());
        assert_eq!(server.definitions().iter().map(|tool| tool.name.as_str()).collect::<Vec<_>>(), ["tell_watcher", "ready_to_merge"]);
        let told = server.call("thread-a", "tell_watcher", json!({ "message": "  Start\u{0007} Slice 7\t " })).await;
        assert!(!told.is_error, "{told:?}");
        assert!(told.first_text().unwrap().starts_with("Watcher will read this within seconds"), "{told:?}");
        let (thread, words, user) = handlers.told.lock().unwrap()[0].clone();
        assert_eq!((thread.as_str(), words.as_str()), ("thread-a", "Start Slice 7"));
        assert_eq!(user.unwrap().words, "Please tell Watcher");

        let long = server.call("thread-a", "tell_watcher", json!({ "message": "\u{e9}".repeat(1_500) })).await;
        assert!(long.first_text().unwrap().contains("Your message was cut to what fits."), "{long:?}");
        assert_eq!(handlers.told.lock().unwrap()[1].1.len(), 2_048);
    }

    #[tokio::test]
    async fn a_stranger_a_bad_message_and_a_fourth_message_reach_nothing() {
        let handlers = Arc::new(Handlers::default());
        let now = Arc::new(AtomicU64::new(1_000_000));
        let server = tools(Arc::clone(&handlers), Arc::clone(&now));
        let stranger = server.call("thread-b", "tell_watcher", json!({ "message": "Hi" })).await;
        assert_eq!(stranger.first_text(), Some("This thread cannot reach Watcher. Nothing reached Watcher."));
        assert!(stranger.is_error);
        assert!(server.mcp_server("thread-b").await.unwrap().is_none(), "a thread it does not admit is given no server");
        for bad in [json!({}), json!({ "message": "   " }), json!({ "message": "Hi", "rule": "approve" }), json!({ "message": 3 }), json!({ "message": "x".repeat(20_001) }), json!({ "message": "\u{0007}" })] {
            let refused = server.call("thread-a", "tell_watcher", bad.clone()).await;
            assert_eq!(refused.first_text(), Some("Say what Watcher should know in \"message\". Nothing reached Watcher."), "{bad}");
        }
        // The control-character message used up one of the three, as Node counts it before it cleans the words.
        for _ in 0..2 {
            assert!(!server.call("thread-a", "tell_watcher", json!({ "message": "Hi" })).await.is_error);
        }
        let fourth = server.call("thread-a", "tell_watcher", json!({ "message": "Hi" })).await;
        assert!(fourth.first_text().unwrap().starts_with("This thread has sent Watcher 3 messages in the last 10 minutes"), "{fourth:?}");
        now.fetch_add(TELL_WATCHER_LIMIT_WINDOW_MS, Ordering::SeqCst);
        assert!(!server.call("thread-a", "tell_watcher", json!({ "message": "Hi" })).await.is_error, "the window moved on");
        assert_eq!(handlers.told.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn a_refusal_says_what_happened_and_what_to_do() {
        let handlers = Arc::new(Handlers::default());
        let server = tools(Arc::clone(&handlers), Arc::default());
        *handlers.refuse.lock().unwrap() = Some(TellWatcherRefusal::NoAnswer);
        let refused = server.call("thread-a", "tell_watcher", json!({ "message": "Hi" })).await;
        assert!(refused.is_error);
        assert!(refused.first_text().unwrap().contains("Do not send it again."), "{refused:?}");
    }

    #[tokio::test]
    async fn ready_to_merge_takes_a_github_url_and_full_head_and_is_offered_only_where_it_can_go() {
        let handlers = Arc::new(Handlers::default());
        let server = tools(Arc::clone(&handlers), Arc::default());
        let ready = server.call("thread-a", "ready_to_merge", json!({ "pullRequest": " https://github.com/o/r/pull/12 ", "head": HEAD.to_uppercase() })).await;
        assert!(!ready.is_error, "{ready:?}");
        assert_eq!(handlers.ready.lock().unwrap()[0], ReadyToMerge { pull_request: "https://github.com/o/r/pull/12".into(), head: HEAD.into() });
        for bad in [
            json!({ "pullRequest": "https://gitlab.com/o/r/pull/12", "head": HEAD }),
            json!({ "pullRequest": "https://github.com/o/r/pull/12", "head": "abc123" }),
            json!({ "pullRequest": "https://github.com/o/r/pull/12", "head": HEAD, "words": "merge it" }),
        ] {
            let refused = server.call("thread-a", "ready_to_merge", bad.clone()).await;
            assert!(refused.first_text().unwrap().starts_with("Give \"pullRequest\""), "{bad}: {refused:?}");
        }
        let args = json!({ "pullRequest": "https://github.com/o/r/pull/12", "head": HEAD });
        for _ in 1..READY_TO_MERGE_LIMIT {
            assert!(!server.call("thread-a", "ready_to_merge", args.clone()).await.is_error);
        }
        let seventh = server.call("thread-a", "ready_to_merge", args.clone()).await;
        assert!(seventh.first_text().unwrap().starts_with("This thread has sent READY TO MERGE 6 times"), "{seventh:?}");
        assert!(!server.call("thread-a", "tell_watcher", json!({ "message": "Hi" })).await.is_error, "READY TO MERGE counts apart");

        let plain = tools(Arc::new(Handlers { no_ready: true, ..Handlers::default() }), Arc::default());
        assert_eq!(plain.definitions().len(), 1);
        assert!(plain.call("thread-a", "ready_to_merge", args).await.first_text().unwrap().contains("unavailable"));
    }

    #[test]
    fn answers_are_read_strictly_and_asks_carry_no_more_than_nodes() {
        assert_eq!(TellWatcherAnswer::parse(&json!({ "status": "told", "requestOpened": true })), Some(TellWatcherAnswer::Told { request_opened: true }));
        assert_eq!(TellWatcherAnswer::parse(&json!({ "status": "refused", "reason": "no-watcher" })), Some(TellWatcherAnswer::Refused(TellWatcherRefusal::NoWatcher)));
        for bad in [json!({ "status": "told" }), json!({ "status": "told", "requestOpened": true, "x": 1 }), json!({ "status": "refused", "reason": "busy" }), json!("told")] {
            assert_eq!(TellWatcherAnswer::parse(&bad), None, "{bad}");
        }
        let ask = WatcherTellAsk::Tell { thread_id: "t".into(), words: "secret words".into(), user_message: None };
        assert_eq!(ask.to_json(), json!({ "threadId": "t", "words": "secret words" }));
        assert!(!format!("{ask:?}").contains("secret"));
        let ready = WatcherTellAsk::Ready { thread_id: "t".into(), ready: ReadyToMerge { pull_request: "https://github.com/o/r/pull/1".into(), head: HEAD.into() } };
        assert_eq!(ready.to_json(), json!({ "threadId": "t", "ready": { "pullRequest": "https://github.com/o/r/pull/1", "head": HEAD } }));
    }

    /// Each ask a desktop was pushed, by its ID.
    type Pushed = Arc<Mutex<Vec<(String, Value)>>>;

    /// A desktop that records what it was pushed.
    fn desktop(client_id: &str, ready: bool) -> (Arc<TellWatcherDesktop>, Pushed) {
        let pushed: Pushed = Arc::default();
        let kept = Arc::clone(&pushed);
        let desktop = TellWatcherDesktop::new(client_id, move |ask_id: &str, ask: &Value| {
            kept.lock().unwrap().push((ask_id.to_string(), ask.clone()));
            true
        });
        desktop.set_ready(ready);
        (desktop, pushed)
    }

    async fn pushed_one(pushed: &Mutex<Vec<(String, Value)>>, count: usize) -> String {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            if let Some((ask_id, _)) = pushed.lock().unwrap().get(count - 1) {
                return ask_id.clone();
            }
            assert!(tokio::time::Instant::now() < deadline, "nothing was pushed");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    #[tokio::test]
    async fn the_relay_asks_the_newest_desktop_first_and_stops_at_its_answer() {
        let relay = Arc::new(HostTellWatcherRelay::new(Duration::from_secs(5)));
        let ask = WatcherTellAsk::Tell { thread_id: "thread-a".into(), words: "Hi".into(), user_message: None };
        assert_eq!(relay.tell(ask.clone()).await, TellWatcherAnswer::Refused(TellWatcherRefusal::NotConnected));
        let (older, older_pushed) = desktop("older", false);
        let (newer, newer_pushed) = desktop("newer", false);
        relay.desktop_connected(&older);
        relay.desktop_connected(&newer);

        let asking = tokio::spawn({
            let relay = Arc::clone(&relay);
            let ask = ask.clone();
            async move { relay.tell(ask).await }
        });
        let first = pushed_one(&newer_pushed, 1).await;
        assert!(!relay.answered("older", &first, &json!({ "status": "told", "requestOpened": false })), "only the desktop asked answers");
        assert!(relay.answered("newer", &first, &json!({ "status": "refused", "reason": "no-watcher" })));
        let second = pushed_one(&older_pushed, 1).await;
        assert!(relay.answered("older", &second, &json!({ "status": "told", "requestOpened": true })));
        assert_eq!(asking.await.unwrap(), TellWatcherAnswer::Told { request_opened: true });
        assert!(!relay.answered("older", &second, &json!({ "status": "told", "requestOpened": true })), "an answer is taken once");
        assert_eq!(older_pushed.lock().unwrap()[0].1, ask.to_json());
    }

    #[tokio::test]
    async fn a_silent_or_gone_desktop_is_no_answer_and_ready_skips_a_desktop_that_did_not_accept_it() {
        let relay = Arc::new(HostTellWatcherRelay::new(Duration::from_millis(100)));
        let (older, older_pushed) = desktop("older", true);
        let (newer, newer_pushed) = desktop("newer", false);
        relay.desktop_connected(&older);
        relay.desktop_connected(&newer);
        let ready = WatcherTellAsk::Ready { thread_id: "thread-a".into(), ready: ReadyToMerge { pull_request: "https://github.com/o/r/pull/1".into(), head: HEAD.into() } };
        assert_eq!(relay.tell(ready).await, TellWatcherAnswer::Refused(TellWatcherRefusal::NoAnswer), "the silent desktop may have taken it");
        assert!(newer_pushed.lock().unwrap().is_empty(), "a desktop without watcher-ready is never asked a READY TO MERGE");
        assert_eq!(older_pushed.lock().unwrap().len(), 1);

        let slow = Arc::new(HostTellWatcherRelay::new(Duration::from_secs(30)));
        slow.desktop_connected(&newer);
        let asking = tokio::spawn({
            let slow = Arc::clone(&slow);
            async move { slow.tell(WatcherTellAsk::Tell { thread_id: "thread-a".into(), words: "Hi".into(), user_message: None }).await }
        });
        let ask_id = pushed_one(&newer_pushed, 1).await;
        slow.desktop_gone(&newer);
        assert_eq!(asking.await.unwrap(), TellWatcherAnswer::Refused(TellWatcherRefusal::NoAnswer));
        assert!(!slow.answered("newer", &ask_id, &json!({ "status": "told", "requestOpened": true })));
        let refused = TellWatcherDesktop::new("closed", |_: &str, _: &Value| false);
        slow.desktop_connected(&refused);
        assert_eq!(slow.tell(WatcherTellAsk::Tell { thread_id: "t".into(), words: "Hi".into(), user_message: None }).await, TellWatcherAnswer::Refused(TellWatcherRefusal::NotConnected));
    }
}
