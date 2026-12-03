//! A Cursor thread on this host runs no wider than the permission mode it shows (#2973, ADR-0128), driven against
//! `tests/fixtures/fakeCursorAgent.mjs` as Node's own Cursor tests drive it. A failure prints methods, modes and flags,
//! never what a prompt or Cursor said.

use super::*;

const FAKE_CURSOR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeCursorAgent.mjs");

struct Fixture {
    dir: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("data")).unwrap();
        fs::create_dir_all(dir.path().join("work")).unwrap();
        Self { dir }
    }

    fn data(&self) -> PathBuf {
        self.dir.path().join("data")
    }

    fn folder(&self) -> PathBuf {
        self.dir.path().join("work")
    }

    fn records(&self) -> PathBuf {
        self.data().join("cursor-threads.json")
    }

    fn script(&self, script: Value) {
        fs::write(self.data().join("script.json"), script.to_string()).unwrap();
    }

    /// An adapter on the fake, connected as the coordinator connects it, so its catalog is Cursor's.
    async fn adapter(&self) -> (Arc<AcpAdapter>, mpsc::UnboundedReceiver<ProviderEvent>) {
        let mut config = AcpAdapterConfig::fake(AcpFlavor::Cursor, self.data(), FAKE_CURSOR.into());
        // A send here waits on several fake processes in turn; under the whole suite's load one can miss five seconds.
        config.request_timeout_ms = 30_000;
        let adapter = Arc::new(AcpAdapter::new(config));
        let (events, received) = mpsc::unbounded_channel();
        adapter.connect(events).await.unwrap();
        (adapter, received)
    }

    /// Every frame the fake was sent, and every process it was started as, in order.
    fn frames(&self) -> Vec<Value> {
        fs::read_to_string(self.data().join("requests.jsonl"))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .collect()
    }

    /// The flags each process that made or loaded a session was started with ahead of `acp`, in the order they started.
    fn session_flags(&self) -> Vec<Vec<String>> {
        let frames = self.frames();
        let opened: HashSet<i64> = frames
            .iter()
            .filter(|frame| frame["method"] == "session/new" || frame["method"] == "session/load")
            .filter_map(|frame| frame["process"].as_i64())
            .collect();
        frames
            .iter()
            .filter(|frame| frame["method"] == "fixture/process" && frame["process"].as_i64().is_some_and(|pid| opened.contains(&pid)))
            .map(|frame| flags(&frame["params"]["args"]))
            .collect()
    }

    /// The flags the process that took the prompt on `session` was started with, once it has taken one after `from`.
    async fn prompted_flags(&self, session: &str, from: usize) -> Vec<String> {
        let prompted = |frames: &[Value]| {
            frames.iter().skip(from).find(|frame| frame["method"] == "session/prompt" && frame["params"]["sessionId"] == session).map(|frame| frame["process"].clone())
        };
        eventually(|| prompted(&self.frames()).is_some(), "no prompt reached Cursor").await;
        let frames = self.frames();
        let process = prompted(&frames).unwrap();
        let started = frames.iter().find(|frame| frame["method"] == "fixture/process" && frame["process"] == process).expect("the prompt's process never started");
        flags(&started["params"]["args"])
    }

    fn saved(&self) -> Value {
        fs::read_to_string(self.records()).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null)
    }

    /// What the fake found Sotto doing that real Cursor would refuse, as Node's Cursor tests check it.
    fn violations(&self) -> String {
        fs::read_to_string(self.data().join("violations.jsonl")).unwrap_or_default()
    }

    /// Has the process holding `session` carry `command` out, once.
    fn control(&self, session: &str, command: Value) {
        let mut command = command;
        command["id"] = json!(Uuid::new_v4().to_string());
        command["sessionId"] = json!(session);
        fs::write(self.data().join("control.json"), command.to_string()).unwrap();
    }

    fn sending(&self, thread: &str, message: &str, mode: Option<&str>) -> SendMessageRequest {
        SendMessageRequest {
            thread_id: thread.into(),
            record_seed: crate::provider::ThreadRecordSeed { project_id: "project-1".into(), title: "T".into(), created_at: "2026-12-01T10:00:00.000Z".into() },
            message_id: message.into(),
            cwd: self.folder().to_string_lossy().into_owned(),
            model_id: Some(public_provider_entity_id("cursor", "model", "gpt-fixture")),
            reasoning_effort: None,
            runtime_mode: mode.map(ToString::to_string),
            provider_mode: None,
            text: format!("Words of {message}"),
            command_id: format!("c-{message}"),
            draft_id: format!("d-{message}"),
            attachments: Vec::new(),
            owlet_instructions: None,
        }
    }
}

/// A process's flags ahead of `acp`.
fn flags(args: &Value) -> Vec<String> {
    let args: Vec<String> = args.as_array().into_iter().flatten().filter_map(Value::as_str).map(ToString::to_string).collect();
    args.strip_suffix(&["acp".to_string()]).unwrap_or(&args).to_vec()
}

fn method(name: &'static str) -> impl Fn(&Value) -> bool {
    move |frame: &Value| frame["method"] == name
}

/// What the frames from `from` on asked of Cursor, by method, never what a prompt said.
fn asked(frames: &[Value], from: usize) -> Vec<String> {
    frames.iter().skip(from).filter_map(|frame| frame["method"].as_str().map(ToString::to_string)).collect()
}

/// Waits up to ten seconds for `ready`.
async fn eventually(mut ready: impl FnMut() -> bool, what: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(Instant::now() < deadline, "{what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn session_of(adapter: &AcpAdapter, thread: &str) -> String {
    adapter.shared.records.lock().unwrap()[thread].session_id.clone()
}

fn mode_of(adapter: &AcpAdapter, thread: &str) -> Option<&'static str> {
    adapter.shared.records.lock().unwrap()[thread].runtime_mode
}

/// Waits until Cursor has taken the prompt `message` sent. A send returns once its prompt is queued, before Cursor reads it,
/// and the fake runs each control once, so a control written before Cursor has the prompt acts on no turn, and that turn
/// never ends.
async fn prompt_taken(fixture: &Fixture, message: &str) {
    let words = format!("Words of {message}");
    let taken = |frame: &Value| frame["method"] == "session/prompt" && frame["params"]["prompt"][0]["text"] == words.as_str();
    eventually(|| fixture.frames().iter().any(taken), "the prompt never reached Cursor").await;
}

/// Ends the turn `message` started on `thread`, once Cursor has its prompt.
async fn finish_turn(fixture: &Fixture, adapter: &AcpAdapter, thread: &str, message: &str, text: &str) {
    prompt_taken(fixture, message).await;
    fixture.control(&session_of(adapter, thread), json!({ "type": "complete", "text": text }));
    eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key(thread), "the turn did not end").await;
}

async fn process_of(adapter: &AcpAdapter, thread: &str) -> Option<Arc<AcpProcess>> {
    adapter.thread_procs.lock().await.get(thread).cloned()
}

#[tokio::test]
async fn a_cursor_thread_starts_its_own_process_in_the_mode_it_shows() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    // Allow edits, which Cursor has not, and no mode at all run as Ask for approval.
    let cases: [(&str, Option<&str>, &[&str]); 5] = [
        ("full", Some("full-access"), &["--force"]),
        ("auto", Some("auto"), &["--auto-review"]),
        ("ask", Some("approval-required"), &[]),
        ("none", None, &[]),
        ("edits", Some("auto-accept-edits"), &[]),
    ];
    for (thread, shown, expected) in cases {
        adapter.send_message(fixture.sending(thread, "m-1", shown)).await.unwrap();
        let session = session_of(&adapter, thread);
        assert_eq!(fixture.prompted_flags(&session, 0).await, expected, "{shown:?}");
        assert_eq!(fixture.saved()[thread]["runtimeMode"], cursor::runtime_mode(shown), "{shown:?}");
    }
    // Cursor's catalog ran on a process of its own, started in no mode.
    let catalog = fixture.frames().into_iter().find(method("fixture/process")).unwrap();
    assert_eq!(flags(&catalog["params"]["args"]), Vec::<String>::new());
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn connecting_offers_cursors_own_three_modes() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    let models = adapter.models();
    assert!(!models.is_empty());
    for model in models {
        assert_eq!(model.runtime_modes.as_deref(), Some(&cursor::RUNTIME_MODES.map(String::from)[..]), "{}", model.id);
    }
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn narrowing_an_idle_thread_stops_its_process_and_the_next_send_starts_in_the_new_mode() {
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter().await;
    adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap();
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;

    adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await.unwrap();
    // The record keeps the new mode, and the process in the old one is stopped.
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");
    assert!(process_of(&adapter, "t").await.is_none(), "the process in Full access was kept");

    let before = fixture.frames().len();
    adapter.send_message(fixture.sending("t", "m-2", Some("approval-required"))).await.unwrap();
    let session = session_of(&adapter, "t");
    assert_eq!(fixture.prompted_flags(&session, before).await, Vec::<String>::new(), "the next prompt ran in Full access");
    let frames = fixture.frames();
    let loaded = frames.iter().skip(before).position(method("session/load"));
    let prompted = frames.iter().skip(before).position(method("session/prompt"));
    assert!(loaded.is_some() && loaded < prompted, "the session was not loaded before the prompt: {:?}", asked(&frames, before));
    assert_eq!(fixture.session_flags(), [vec!["--force".to_string()], vec![]]);
    // The history the load replayed is not shown again: each turn's reply is its own message, once.
    finish_turn(&fixture, &adapter, "t", "m-2", "Reply two").await;
    let mut replies = Vec::new();
    while let Ok(event) = events.try_recv() {
        match event {
            ProviderEvent::MessageAdded { message, .. } => replies.push(format!("added {}", message.text)),
            ProviderEvent::MessageReplaced { message, .. } => replies.push(format!("finished {}", message.text)),
            _ => {}
        }
    }
    assert_eq!(replies, ["added Reply", "finished Reply one", "added Reply", "finished Reply two"]);
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn a_mode_change_while_the_thread_works_is_refused_and_changes_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap();
    let running = process_of(&adapter, "t").await.unwrap();
    let narrow = || adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None);

    // A turn running.
    assert_eq!(narrow().await.unwrap_err(), cursor::WORKING_MODE_UNCHANGED);
    // A request waiting on the user.
    prompt_taken(&fixture, "m-1").await;
    fixture.control(&session_of(&adapter, "t"), json!({ "type": "permission", "text": "Run it?" }));
    eventually(|| adapter.shared.has_request("t"), "Cursor's request never arrived").await;
    adapter.shared.active_turns.lock().unwrap().remove("t");
    assert_eq!(narrow().await.unwrap_err(), cursor::WORKING_MODE_UNCHANGED);
    assert_eq!((fixture.saved()["t"]["runtimeMode"].clone(), mode_of(&adapter, "t")), (json!("full-access"), Some("full-access")));
    assert!(Arc::ptr_eq(&running, &process_of(&adapter, "t").await.unwrap()), "the working process was stopped");
    // The mode it already has, and a provider's own setting, which Cursor has none of, change nothing and stop nothing.
    adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await.unwrap();
    assert_eq!(adapter.configure_thread("t".into(), None, None, Some("bypass".into()), None).await.unwrap_err(), cursor::MODE_NOT_SUPPORTED);
    assert!(Arc::ptr_eq(&running, &process_of(&adapter, "t").await.unwrap()));
    let _ = adapter.disconnect().await;
}

/// A send under way has chosen its process's mode already, so a change waits until it is done.
#[tokio::test]
async fn a_mode_change_while_a_send_is_under_way_is_refused() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap();
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;
    adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await.unwrap();

    // The next send's process holds its start until the test lets it go.
    fixture.script(json!({ "holdInitialize": true }));
    let before = fixture.frames().len();
    let starts = fixture.frames().iter().filter(|frame| method("initialize")(frame)).count();
    let sending = tokio::spawn({
        let adapter = Arc::clone(&adapter);
        let request = fixture.sending("t", "m-2", Some("approval-required"));
        async move { adapter.send_message(request).await }
    });
    eventually(|| fixture.frames().iter().filter(|frame| method("initialize")(frame)).count() > starts, "the send's process never asked to start").await;
    let widened = adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await;
    fs::write(fixture.data().join("release-initialize"), "").unwrap();
    assert_eq!(widened.unwrap_err(), cursor::WORKING_MODE_UNCHANGED);
    sending.await.unwrap().unwrap();
    assert_eq!(fixture.prompted_flags(&session_of(&adapter, "t"), before).await, Vec::<String>::new());
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");
    let _ = adapter.disconnect().await;
}

/// Where the thread shows one mode and its saved record another, as a change whose host save failed leaves them after a
/// restart, the send runs in the one that lets Cursor do less.
#[tokio::test]
async fn a_send_runs_in_the_narrower_of_the_shown_and_saved_modes() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap();
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;
    adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await.unwrap();

    let before = fixture.frames().len();
    adapter.send_message(fixture.sending("t", "m-2", Some("full-access"))).await.unwrap();
    assert_eq!(fixture.prompted_flags(&session_of(&adapter, "t"), before).await, Vec::<String>::new(), "the wider mode ran");
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");

    // A thread whose process runs in Full access, sent from a client that shows Ask for approval, does not go on in it.
    adapter.send_message(fixture.sending("u", "m-3", Some("full-access"))).await.unwrap();
    finish_turn(&fixture, &adapter, "u", "m-3", "Reply three").await;
    let before = fixture.frames().len();
    adapter.send_message(fixture.sending("u", "m-4", Some("approval-required"))).await.unwrap();
    assert_eq!(fixture.prompted_flags(&session_of(&adapter, "u"), before).await, Vec::<String>::new(), "the process in Full access took the prompt");
    assert_eq!(fixture.saved()["u"]["runtimeMode"], "approval-required");
    let _ = adapter.disconnect().await;
}

/// A record Node made for a thread with no session yet keeps its fields, but says the mode this host's process runs in,
/// not the one Node last saved, so a rollback to Node starts the thread no wider.
#[tokio::test]
async fn a_start_over_a_node_record_saves_the_mode_its_process_runs_in() {
    let fixture = Fixture::new();
    let waiting = json!({ "projectId": "project-1", "cwd": fixture.folder(), "title": "Named in Node", "createdAt": "2026-11-30T09:00:00.000Z",
        "modelId": "gpt-fixture", "runtimeMode": "full-access", "turns": 0, "origins": [], "answeredRequestIds": [] });
    fs::write(fixture.records(), json!({ "t": waiting }).to_string()).unwrap();
    let (adapter, _events) = fixture.adapter().await;
    adapter.send_message(fixture.sending("t", "m-1", Some("approval-required"))).await.unwrap();
    assert_eq!(fixture.prompted_flags(&session_of(&adapter, "t"), 0).await, Vec::<String>::new());
    let saved = fixture.saved();
    assert_eq!((&saved["t"]["runtimeMode"], &saved["t"]["title"]), (&json!("approval-required"), &json!("Named in Node")));
    let _ = adapter.disconnect().await;
}

/// The first prompt goes only once the thread's record is saved; a save that fails sends nothing and keeps nothing.
#[tokio::test]
async fn a_first_send_whose_thread_cannot_be_saved_sends_nothing_and_keeps_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    fs::create_dir(fixture.records()).unwrap();
    assert_eq!(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap_err(), cursor::THREAD_NOT_SAVED);
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert!(adapter.shared.records.lock().unwrap().is_empty(), "the unsaved record was kept");
    assert!(adapter.shared.provisional.lock().unwrap().is_empty());
    assert!(process_of(&adapter, "t").await.is_none(), "the process was kept");
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

/// A records file this host can't read as a store is never written over by a send: what it holds would be lost.
#[tokio::test]
async fn a_send_never_writes_over_records_it_cannot_read() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    fs::write(fixture.records(), "not a store").unwrap();
    assert_eq!(adapter.send_message(fixture.sending("t", "m-1", None)).await.unwrap_err(), cursor::THREAD_NOT_SAVED);
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert_eq!(fs::read_to_string(fixture.records()).unwrap(), "not a store", "the records file was written over");
    let _ = adapter.disconnect().await;
}

/// A mode change the record can't save is refused whole: the thread keeps its mode, here and on disk, and its process.
#[tokio::test]
async fn a_mode_change_the_host_cannot_save_is_refused_and_changes_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap();
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;
    let running = process_of(&adapter, "t").await.unwrap();

    fs::write(fixture.records(), "{ not a store").unwrap();
    let refused = adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await.unwrap_err();
    assert_eq!(refused, SETTINGS_NOT_SAVED);
    assert_eq!(mode_of(&adapter, "t"), Some("full-access"), "the unsaved mode was kept");
    assert_eq!(fs::read_to_string(fixture.records()).unwrap(), "{ not a store");
    assert!(Arc::ptr_eq(&running, &process_of(&adapter, "t").await.unwrap()), "the process was stopped for a change that did not happen");
    // A model or effort change the record can't save is refused the same way.
    let refused = adapter.configure_thread("t".into(), None, None, None, Some("high".into())).await.unwrap_err();
    assert_eq!(refused, SETTINGS_NOT_SAVED);
    assert_eq!(adapter.shared.records.lock().unwrap()["t"].reasoning_effort, None);
    let _ = adapter.disconnect().await;
}

/// A process that has ended takes no prompt: a request to it is refused at once rather than left waiting on an answer that
/// never comes, and the thread's next send starts another in the thread's mode.
#[tokio::test]
async fn a_process_that_has_ended_takes_no_prompt() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    adapter.send_message(fixture.sending("t", "m-1", Some("auto"))).await.unwrap();
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;
    let ended = process_of(&adapter, "t").await.unwrap();
    ended.shutdown().await;
    assert!(ended.send_async_call("session/prompt", json!({})).is_err(), "a prompt was queued on a process that has ended");

    let before = fixture.frames().len();
    adapter.send_message(fixture.sending("t", "m-2", Some("auto"))).await.unwrap();
    assert_eq!(fixture.prompted_flags(&session_of(&adapter, "t"), before).await, ["--auto-review"]);
    assert!(!Arc::ptr_eq(&ended, &process_of(&adapter, "t").await.unwrap()), "the process that had ended was kept");
    let _ = adapter.disconnect().await;
}

/// A disconnect while a thread's Cursor starts stops the process that start made, and the send fails in words.
#[tokio::test]
async fn a_disconnect_while_a_thread_starts_stops_what_the_start_made() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    fixture.script(json!({ "holdInitialize": true }));
    let starts = fixture.frames().iter().filter(|frame| method("initialize")(frame)).count();
    let sending = tokio::spawn({
        let adapter = Arc::clone(&adapter);
        let request = fixture.sending("t", "m-1", Some("full-access"));
        async move { adapter.send_message(request).await }
    });
    // Cursor holds its answer to the start until the disconnect is done.
    eventually(|| fixture.frames().iter().filter(|frame| method("initialize")(frame)).count() > starts, "the session process never asked to start").await;
    adapter.disconnect().await.unwrap();
    fs::write(fixture.data().join("release-initialize"), "").unwrap();
    assert_eq!(sending.await.unwrap().unwrap_err(), cursor::CONNECTION_CHANGED);
    assert!(adapter.thread_procs.lock().await.is_empty(), "the start's process was kept");
    assert!(!fixture.frames().iter().any(|frame| method("session/new")(frame) || method("session/prompt")(frame)));
    assert_eq!(fixture.saved().get("t"), None);
}

/// A send once Cursor is disconnected starts nothing and sends nothing.
#[tokio::test]
async fn a_send_after_a_disconnect_starts_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    adapter.disconnect().await.unwrap();
    let processes = fixture.frames().iter().filter(|frame| method("fixture/process")(frame)).count();
    assert_eq!(adapter.send_message(fixture.sending("t", "m-1", None)).await.unwrap_err(), cursor::CONNECT_FIRST);
    assert_eq!(fixture.frames().iter().filter(|frame| method("fixture/process")(frame)).count(), processes, "a process started");
    assert_eq!(fixture.saved().get("t"), None);
}

/// What Cursor says when it turns a request down is never shown; Sotto says what happened in its own words. A session
/// Cursor will not load sends nothing, rather than starting an empty one.
#[tokio::test]
async fn cursors_own_error_text_never_reaches_the_user() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    fixture.script(json!({ "rejectSettings": true }));
    let refused = adapter.send_message(fixture.sending("t", "m-1", None)).await.unwrap_err();
    assert_eq!(refused, cursor::SEND_REFUSED);
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert_eq!(fixture.saved().get("t"), None);
    assert!(adapter.shared.records.lock().unwrap().is_empty());

    fixture.script(json!({}));
    adapter.send_message(fixture.sending("t", "m-2", Some("full-access"))).await.unwrap();
    finish_turn(&fixture, &adapter, "t", "m-2", "Reply one").await;
    adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await.unwrap();
    fixture.script(json!({ "rejectLoad": true }));
    let prompts = fixture.frames().iter().filter(|frame| method("session/prompt")(frame)).count();
    assert_eq!(adapter.send_message(fixture.sending("t", "m-3", Some("approval-required"))).await.unwrap_err(), cursor::SESSION_NOT_OPENED);
    assert_eq!(fixture.frames().iter().filter(|frame| method("session/prompt")(frame)).count(), prompts, "a prompt was sent");
    assert!(process_of(&adapter, "t").await.is_none(), "the process that could not load the session was kept");
    let _ = adapter.disconnect().await;
}

/// A thread runs only on a model Cursor confirmed: one it answers without taking sends nothing and saves nothing.
#[tokio::test]
async fn a_model_cursor_does_not_confirm_sends_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    fixture.script(json!({ "ignoreModel": true }));
    assert_eq!(adapter.send_message(fixture.sending("t", "m-1", None)).await.unwrap_err(), cursor::MODEL_UNCONFIRMED);
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert_eq!(fixture.saved().get("t"), None);
    assert!(adapter.thread_procs.lock().await.is_empty());
    let _ = adapter.disconnect().await;
}
