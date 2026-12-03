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
        ok(adapter.connect(events).await, "connecting");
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

/// Checks a send or a change was refused with Sotto's own sentence `name`. A failure names the sentence it wanted, never
/// the words it got, which could be Cursor's.
#[track_caller]
fn assert_refused<T>(result: Result<T, String>, expected: &str, name: &str) {
    assert!(matches!(&result, Err(words) if words == expected), "not refused with {name}");
}

/// What a send or a change that should go through gave, failing with `what` alone, never the words it was refused with.
#[track_caller]
fn ok<T>(result: Result<T, String>, what: &str) -> T {
    match result {
        Ok(value) => value,
        Err(_) => panic!("{what} was refused"),
    }
}

fn session_of(adapter: &AcpAdapter, thread: &str) -> String {
    adapter.shared.records.lock().unwrap()[thread].session_id.clone()
}

fn mode_of(adapter: &AcpAdapter, thread: &str) -> Option<cursor::Mode> {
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
        ok(adapter.send_message(fixture.sending(thread, "m-1", shown)).await, "the send");
        let session = session_of(&adapter, thread);
        assert_eq!(fixture.prompted_flags(&session, 0).await, expected, "{shown:?}");
        assert_eq!(fixture.saved()[thread]["runtimeMode"], cursor::Mode::of(shown).id(), "{shown:?}");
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
        assert_eq!(model.runtime_modes.as_deref(), Some(&cursor::Mode::ALL.map(|mode| mode.id().to_string())[..]), "{}", model.id);
    }
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn narrowing_an_idle_thread_stops_its_process_and_the_next_send_starts_in_the_new_mode() {
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "the send");
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;

    ok(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "the change");
    // The record keeps the new mode, and the process in the old one is stopped.
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");
    assert!(process_of(&adapter, "t").await.is_none(), "the process in Full access was kept");

    let before = fixture.frames().len();
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("approval-required"))).await, "the send");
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
    assert!(replies == ["added Reply", "finished Reply one", "added Reply", "finished Reply two"], "a reply the load replayed was shown again, or one was missing");
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn a_mode_change_while_the_thread_works_is_refused_and_changes_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "the send");
    let running = process_of(&adapter, "t").await.unwrap();
    let narrow = || adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None);

    // A turn running.
    assert_refused(narrow().await, cursor::WORKING_MODE_UNCHANGED, "cursor::WORKING_MODE_UNCHANGED");
    // A request waiting on the user.
    prompt_taken(&fixture, "m-1").await;
    fixture.control(&session_of(&adapter, "t"), json!({ "type": "permission", "text": "Run it?" }));
    eventually(|| adapter.shared.has_request("t"), "Cursor's request never arrived").await;
    adapter.shared.active_turns.lock().unwrap().remove("t");
    assert_refused(narrow().await, cursor::WORKING_MODE_UNCHANGED, "cursor::WORKING_MODE_UNCHANGED");
    assert_eq!((fixture.saved()["t"]["runtimeMode"].clone(), mode_of(&adapter, "t")), (json!("full-access"), Some(cursor::Mode::Full)));
    assert!(Arc::ptr_eq(&running, &process_of(&adapter, "t").await.unwrap()), "the working process was stopped");
    // The mode it already has, and a provider's own setting, which Cursor has none of, change nothing and stop nothing.
    ok(adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await, "the change");
    assert_refused(adapter.configure_thread("t".into(), None, None, Some("bypass".into()), None).await, cursor::MODE_NOT_SUPPORTED, "cursor::MODE_NOT_SUPPORTED");
    assert!(Arc::ptr_eq(&running, &process_of(&adapter, "t").await.unwrap()));
    let _ = adapter.disconnect().await;
}

/// A send under way has chosen its process's mode already, so a change waits until it is done.
#[tokio::test]
async fn a_mode_change_while_a_send_is_under_way_is_refused() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "the send");
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;
    ok(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "the change");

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
    assert_refused(widened, cursor::WORKING_MODE_UNCHANGED, "cursor::WORKING_MODE_UNCHANGED");
    ok(sending.await.unwrap(), "the send");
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
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "the send");
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;
    ok(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "the change");

    let before = fixture.frames().len();
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("full-access"))).await, "the send");
    assert_eq!(fixture.prompted_flags(&session_of(&adapter, "t"), before).await, Vec::<String>::new(), "the wider mode ran");
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");

    // A thread whose process runs in Full access, sent from a client that shows Ask for approval, does not go on in it.
    ok(adapter.send_message(fixture.sending("u", "m-3", Some("full-access"))).await, "the send");
    finish_turn(&fixture, &adapter, "u", "m-3", "Reply three").await;
    let before = fixture.frames().len();
    ok(adapter.send_message(fixture.sending("u", "m-4", Some("approval-required"))).await, "the send");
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
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("approval-required"))).await, "the send");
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
    assert_refused(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, cursor::THREAD_NOT_SAVED, "cursor::THREAD_NOT_SAVED");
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
    assert_refused(adapter.send_message(fixture.sending("t", "m-1", None)).await, cursor::THREAD_NOT_SAVED, "cursor::THREAD_NOT_SAVED");
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert_eq!(fs::read_to_string(fixture.records()).unwrap(), "not a store", "the records file was written over");
    let _ = adapter.disconnect().await;
}

/// A mode change the record can't save is refused whole: the thread keeps its mode, here and on disk, and its process.
#[tokio::test]
async fn a_mode_change_the_host_cannot_save_is_refused_and_changes_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "the send");
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;
    let running = process_of(&adapter, "t").await.unwrap();

    fs::write(fixture.records(), "{ not a store").unwrap();
    assert_refused(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, SETTINGS_NOT_SAVED, "SETTINGS_NOT_SAVED");
    assert!(mode_of(&adapter, "t") == Some(cursor::Mode::Full), "the unsaved mode was kept");
    assert_eq!(fs::read_to_string(fixture.records()).unwrap(), "{ not a store");
    assert!(Arc::ptr_eq(&running, &process_of(&adapter, "t").await.unwrap()), "the process was stopped for a change that did not happen");
    // A model or effort change the record can't save is refused the same way.
    assert_refused(adapter.configure_thread("t".into(), None, None, None, Some("high".into())).await, SETTINGS_NOT_SAVED, "SETTINGS_NOT_SAVED");
    assert_eq!(adapter.shared.records.lock().unwrap()["t"].reasoning_effort, None);
    let _ = adapter.disconnect().await;
}

/// A process that has ended takes no prompt: a request to it is refused at once rather than left waiting on an answer that
/// never comes, and the thread's next send starts another in the thread's mode.
#[tokio::test]
async fn a_process_that_has_ended_takes_no_prompt() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("auto"))).await, "the send");
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;
    let ended = process_of(&adapter, "t").await.unwrap();
    ended.shutdown().await;
    assert!(ended.send_async_call("session/prompt", json!({})).is_err(), "a prompt was queued on a process that has ended");

    let before = fixture.frames().len();
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("auto"))).await, "the send");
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
    ok(adapter.disconnect().await, "disconnecting");
    fs::write(fixture.data().join("release-initialize"), "").unwrap();
    assert_refused(sending.await.unwrap(), cursor::CONNECTION_CHANGED, "cursor::CONNECTION_CHANGED");
    assert!(adapter.thread_procs.lock().await.is_empty(), "the start's process was kept");
    assert!(!fixture.frames().iter().any(|frame| method("session/new")(frame) || method("session/prompt")(frame)));
    assert_eq!(fixture.saved().get("t"), None);
}

/// A send once Cursor is disconnected starts nothing and sends nothing.
#[tokio::test]
async fn a_send_after_a_disconnect_starts_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.disconnect().await, "disconnecting");
    let processes = fixture.frames().iter().filter(|frame| method("fixture/process")(frame)).count();
    assert_refused(adapter.send_message(fixture.sending("t", "m-1", None)).await, cursor::CONNECT_FIRST, "cursor::CONNECT_FIRST");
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
    assert_refused(adapter.send_message(fixture.sending("t", "m-1", None)).await, cursor::SEND_REFUSED, "cursor::SEND_REFUSED");
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert_eq!(fixture.saved().get("t"), None);
    assert!(adapter.shared.records.lock().unwrap().is_empty());

    fixture.script(json!({}));
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("full-access"))).await, "the send");
    finish_turn(&fixture, &adapter, "t", "m-2", "Reply one").await;
    ok(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "the change");
    fixture.script(json!({ "rejectLoad": true }));
    let prompts = fixture.frames().iter().filter(|frame| method("session/prompt")(frame)).count();
    assert_refused(adapter.send_message(fixture.sending("t", "m-3", Some("approval-required"))).await, cursor::SESSION_NOT_OPENED, "cursor::SESSION_NOT_OPENED");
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
    assert_refused(adapter.send_message(fixture.sending("t", "m-1", None)).await, cursor::MODEL_UNCONFIRMED, "cursor::MODEL_UNCONFIRMED");
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert_eq!(fixture.saved().get("t"), None);
    assert!(adapter.thread_procs.lock().await.is_empty());
    let _ = adapter.disconnect().await;
}

/// Node's text for Sotto's rules over the stale file `every_cursor_process_starts_on_sottos_rules_and_no_others` leaves:
/// the stale rule and mode gone, Cursor's own key where it was, no vim keys added at the end.
const RULES_OVER_STALE: &str = "{\n  \"version\": 1,\n  \"permissions\": {\n    \"allow\": [],\n    \"deny\": []\n  },\n  \"approvalMode\": \"allowlist\",\n  \"model\": {\n    \"modelId\": \"x\"\n  },\n  \"editor\": {\n    \"vimMode\": false\n  }\n}\n";

/// Every Cursor process, the catalog's and each thread's in every mode, starts on Sotto's rules and no others, written as
/// Node writes them before it starts: a shell rule a Full access run left behind does not outlive the next start.
#[tokio::test]
async fn every_cursor_process_starts_on_sottos_rules_and_no_others() {
    let fixture = Fixture::new();
    let config = fixture.data().join("cursor").join("config");
    fs::create_dir_all(&config).unwrap();
    fs::write(config.join("cli-config.json"), r#"{"version":1,"permissions":{"allow":["Shell(*)"],"deny":[]},"approvalMode":"unrestricted","model":{"modelId":"x"}}"#).unwrap();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "the send");
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;
    ok(adapter.send_message(fixture.sending("u", "m-2", Some("auto"))).await, "the send");
    ok(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "the change");
    // A rule a past answer saved, written while the thread was idle, is gone again once it next starts.
    fs::write(config.join("cli-config.json"), r#"{"version":1,"permissions":{"allow":["Shell(*)"],"deny":[]},"approvalMode":"unrestricted","model":{"modelId":"x"}}"#).unwrap();
    ok(adapter.send_message(fixture.sending("t", "m-3", Some("approval-required"))).await, "the send");
    prompt_taken(&fixture, "m-3").await;

    let started: Vec<(Vec<String>, bool)> = fixture
        .frames()
        .iter()
        .filter(|frame| method("fixture/process")(frame))
        .map(|frame| (flags(&frame["params"]["args"]), frame["params"]["rules"] == RULES_OVER_STALE))
        .collect();
    assert_eq!(started, [(vec![], true), (vec!["--force".to_string()], true), (vec!["--auto-review".to_string()], true), (vec![], true)]);
    assert!(fs::read_to_string(config.join("cli-config.json")).unwrap() == RULES_OVER_STALE, "the rules file is not Node's");
    let _ = adapter.disconnect().await;
}

/// A Cursor process whose rules can't be written is not started, and the send says so: nothing is sent.
#[tokio::test]
async fn a_cursor_start_whose_rules_cannot_be_written_sends_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    let rules = fixture.data().join("cursor").join("config").join("cli-config.json");
    fs::remove_file(&rules).unwrap();
    fs::create_dir(&rules).unwrap();
    let processes = fixture.frames().iter().filter(|frame| method("fixture/process")(frame)).count();
    assert_refused(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, cursor::RULES_NOT_WRITTEN, "cursor::RULES_NOT_WRITTEN");
    assert_eq!(fixture.frames().iter().filter(|frame| method("fixture/process")(frame)).count(), processes, "a process started");
    assert!(adapter.shared.records.lock().unwrap().is_empty());
    let _ = adapter.disconnect().await;
}

/// Saved threads this host could not read at start are not taken for none: a change or a send is refused rather than
/// reported done for a thread it never loaded, and nothing is saved over them. Once they read, they are loaded beside the
/// rest, and a save keeps them.
#[tokio::test]
async fn saved_threads_that_cannot_be_read_are_never_taken_for_none() {
    let fixture = Fixture::new();
    fs::create_dir(fixture.records()).unwrap();
    let (adapter, _events) = fixture.adapter().await;
    assert_refused(adapter.configure_thread("n".into(), None, Some("full-access".into()), None, None).await, cursor::STORE_UNREADABLE, "cursor::STORE_UNREADABLE");
    assert_refused(adapter.send_message(fixture.sending("t", "m-1", None)).await, cursor::STORE_UNREADABLE, "cursor::STORE_UNREADABLE");
    assert!(!fixture.frames().iter().any(method("session/new")), "a session was made");

    fs::remove_dir(fixture.records()).unwrap();
    let node = json!({ "cursorSessionId": "s-node", "projectId": "project-1", "cwd": fixture.folder(), "title": "From Node", "createdAt": "2026-11-30T09:00:00.000Z",
        "modelId": "gpt-fixture", "runtimeMode": "auto", "turns": 1, "origins": [], "answeredRequestIds": [] });
    fs::write(fixture.records(), json!({ "n": node }).to_string()).unwrap();
    ok(adapter.send_message(fixture.sending("t", "m-1", None)).await, "the send");
    prompt_taken(&fixture, "m-1").await;
    ok(adapter.configure_thread("n".into(), None, Some("full-access".into()), None, None).await, "the change");
    let saved = fixture.saved();
    assert_eq!((&saved["n"]["runtimeMode"], &saved["n"]["title"], &saved["t"]["runtimeMode"]), (&json!("full-access"), &json!("From Node"), &json!("approval-required")));
    let _ = adapter.disconnect().await;
}

/// A first send has chosen the thread's settings by the time Cursor starts, so a change while it is under way is refused:
/// the mode with Node's words, the model or effort with the same thought.
#[tokio::test]
async fn a_change_during_a_threads_first_send_is_refused() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    fixture.script(json!({ "holdInitialize": true }));
    let starts = fixture.frames().iter().filter(|frame| method("initialize")(frame)).count();
    let sending = tokio::spawn({
        let adapter = Arc::clone(&adapter);
        let request = fixture.sending("t", "m-1", Some("approval-required"));
        async move { adapter.send_message(request).await }
    });
    eventually(|| fixture.frames().iter().filter(|frame| method("initialize")(frame)).count() > starts, "the send's process never asked to start").await;
    let widened = adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await;
    let effort = adapter.configure_thread("t".into(), None, None, None, Some("high".into())).await;
    fs::write(fixture.data().join("release-initialize"), "").unwrap();
    assert_refused(widened, cursor::WORKING_MODE_UNCHANGED, "cursor::WORKING_MODE_UNCHANGED");
    assert_refused(effort, cursor::SETTINGS_WAIT, "cursor::SETTINGS_WAIT");
    ok(sending.await.unwrap(), "the send");
    assert_eq!(fixture.prompted_flags(&session_of(&adapter, "t"), 0).await, Vec::<String>::new());
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");
    let _ = adapter.disconnect().await;
}

/// A thread runs only at an effort Cursor said back: one it answers without saying sends nothing and saves nothing.
#[tokio::test]
async fn an_effort_cursor_does_not_say_back_sends_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    fixture.script(json!({ "ignoreEffort": true }));
    let mut request = fixture.sending("t", "m-1", None);
    request.reasoning_effort = Some("high".into());
    assert_refused(adapter.send_message(request).await, cursor::EFFORT_UNCONFIRMED, "cursor::EFFORT_UNCONFIRMED");
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert_eq!(fixture.saved().get("t"), None);
    assert!(adapter.thread_procs.lock().await.is_empty());
    let _ = adapter.disconnect().await;
}

/// A thread made with no model runs on Cursor's own, and changes its permission mode with no model to check.
#[tokio::test]
async fn a_thread_with_no_model_changes_its_permission_mode() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    let mut request = fixture.sending("t", "m-1", None);
    request.model_id = None;
    ok(adapter.send_message(request).await, "the send");
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;
    ok(adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await, "the change");
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "full-access");
    assert!(process_of(&adapter, "t").await.is_none(), "the process in Ask for approval was kept");
    let _ = adapter.disconnect().await;
}

/// A session whose ID is longer than Node's record keeps could not be loaded after a rollback: nothing is sent or saved.
#[tokio::test]
async fn a_session_id_longer_than_node_keeps_sends_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    fixture.script(json!({ "longSessionId": true }));
    assert_refused(adapter.send_message(fixture.sending("t", "m-1", None)).await, cursor::SESSION_UNKEPT, "cursor::SESSION_UNKEPT");
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert_eq!(fixture.saved().get("t"), None);
    assert!(adapter.shared.records.lock().unwrap().is_empty() && adapter.thread_procs.lock().await.is_empty());
    let _ = adapter.disconnect().await;
}

/// Cursor holds a turn open while a subagent it moved to the background still runs, once Sotto says it takes subagents,
/// so the thread is working until that subagent ends: its mode can't change under it and its process is not stopped. What
/// the subagent asks on its own session is the thread's to answer.
#[tokio::test]
async fn background_work_keeps_a_thread_working_and_its_requests_reach_the_thread() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "the send");
    prompt_taken(&fixture, "m-1").await;
    let session = session_of(&adapter, "t");
    fixture.control(&session, json!({ "type": "background-task", "text": "Draw it", "permission": "Write the drawing?" }));
    eventually(|| adapter.shared.has_request("t"), "the subagent's request never reached the thread").await;
    let running = process_of(&adapter, "t").await.unwrap();
    assert!(adapter.shared.active_turns.lock().unwrap().contains_key("t"), "the turn ended while its subagent ran");
    assert_refused(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, cursor::WORKING_MODE_UNCHANGED, "cursor::WORKING_MODE_UNCHANGED");
    assert!(Arc::ptr_eq(&running, &process_of(&adapter, "t").await.unwrap()), "the process running the subagent was stopped");
    fixture.control(&session, json!({ "type": "background-task-end" }));
    eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key("t"), "the turn did not end with its subagent").await;
    let _ = adapter.disconnect().await;
}

/// Whatever saves next, nothing is written over saved threads this host could not read at start: a whole-file save then
/// would drop the threads it never loaded once the file reads again.
#[tokio::test]
async fn nothing_is_saved_over_threads_this_host_could_not_read() {
    let fixture = Fixture::new();
    fs::create_dir(fixture.records()).unwrap();
    let shared = AcpSharedState::new(AcpFlavor::Cursor, fixture.data());
    fs::remove_dir(fixture.records()).unwrap();
    let node = json!({ "n": { "cursorSessionId": "s-node", "projectId": "project-1", "cwd": fixture.folder(), "title": "From Node",
        "createdAt": "2026-11-30T09:00:00.000Z", "modelId": "gpt-fixture", "runtimeMode": "auto", "turns": 1, "origins": [], "answeredRequestIds": [] } });
    fs::write(fixture.records(), node.to_string()).unwrap();
    assert!(shared.write_records(None).is_err(), "a save went ahead over threads this host never loaded");
    assert_eq!(fixture.saved(), node);
}

/// Saved threads are read with their bindings in one step: where the bindings can't be read, no thread is loaded, not even
/// under its key on disk, and once both read, what they hold replaces the threads in memory.
#[tokio::test]
async fn threads_whose_bindings_cannot_be_read_are_not_loaded_under_their_keys_on_disk() {
    let fixture = Fixture::new();
    let node = json!({ "cursorSessionId": "s-disk", "projectId": "project-1", "cwd": fixture.folder(), "title": "From Node", "createdAt": "2026-11-30T09:00:00.000Z",
        "modelId": "gpt-fixture", "runtimeMode": "approval-required", "turns": 1, "origins": [], "answeredRequestIds": [] });
    fs::write(fixture.records(), json!({ "s-disk": node }).to_string()).unwrap();
    let bindings = fixture.data().join("threads.json");
    fs::write(&bindings, "not a list").unwrap();
    let shared = AcpSharedState::new(AcpFlavor::Cursor, fixture.data());
    assert!(shared.records.lock().unwrap().is_empty(), "a thread was loaded from a store whose bindings could not be read");
    assert!(!shared.store_readable(), "the store was taken as read");

    let binding = json!({ "threadId": "t", "provider": "cursor", "sessionId": "s-disk", "projectId": "project-1", "createdAt": "2026-11-30T09:00:00.000Z" });
    fs::write(&bindings, json!({ "bindings": [binding] }).to_string()).unwrap();
    assert!(shared.store_readable(), "the saved threads were not read again");
    let records = shared.records.lock().unwrap();
    assert_eq!(records.keys().collect::<Vec<_>>(), ["t"]);
    assert_eq!(records["t"].runtime_mode, Some(cursor::Mode::Ask));
    assert_eq!(shared.resolve_sotto_thread("s-disk").as_deref(), Some("t"));
}

/// Two threads' processes can each report a subagent under the same session ID; what each one asks reaches the thread
/// whose process reported it.
#[tokio::test]
async fn a_subagents_requests_reach_the_thread_whose_process_reported_it() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    for (thread, message) in [("a", "m-a"), ("b", "m-b")] {
        ok(adapter.send_message(fixture.sending(thread, message, Some("full-access"))).await, "the send");
        prompt_taken(&fixture, message).await;
    }
    let requests = |thread: &str| adapter.shared.pending_requests.lock().unwrap().values().filter(|request| request.sotto_thread_id == thread).count();
    let task = json!({ "type": "background-task", "text": "Draw it", "child": "child-1", "permission": "Write the drawing?" });
    fixture.control(&session_of(&adapter, "a"), task.clone());
    eventually(|| requests("a") == 1, "the first subagent's request never reached its thread").await;
    fixture.control(&session_of(&adapter, "b"), task);
    eventually(|| requests("b") == 1, "the second subagent's request did not reach its own thread").await;
    assert_eq!(requests("a"), 1, "the second subagent's request reached the first thread");
    let _ = adapter.disconnect().await;
}

/// A saved session whose ID is longer than Node keeps is never opened: the send is refused before Cursor is asked
/// anything, and the thread's record stays as it was.
#[tokio::test]
async fn a_saved_session_id_longer_than_node_keeps_is_never_opened() {
    let fixture = Fixture::new();
    let node = json!({ "cursorSessionId": "s".repeat(cursor::MAX_SESSION_ID + 1), "projectId": "project-1", "cwd": fixture.folder(), "title": "From Node",
        "createdAt": "2026-11-30T09:00:00.000Z", "modelId": "gpt-fixture", "runtimeMode": "auto", "turns": 1, "origins": [], "answeredRequestIds": [] });
    fs::write(fixture.records(), json!({ "t": node }).to_string()).unwrap();
    let (adapter, _events) = fixture.adapter().await;
    assert_refused(adapter.send_message(fixture.sending("t", "m-1", None)).await, cursor::SAVED_SESSION_UNKEPT, "cursor::SAVED_SESSION_UNKEPT");
    assert!(!fixture.frames().iter().any(method("session/load")), "the saved session was loaded");
    assert!(fixture.saved()["t"] == node, "the thread's saved record changed");
    let _ = adapter.disconnect().await;
}

/// Two callers that read an unreadable store again at once: the one that takes the threads second finds them already
/// taken and keeps what this host holds, so a change the first saved meanwhile stays, in memory and on disk.
#[test]
fn a_second_read_of_the_store_never_puts_back_what_the_first_has_changed() {
    let fixture = Fixture::new();
    let node = json!({ "cursorSessionId": "s-node", "projectId": "project-1", "cwd": fixture.folder(), "title": "From Node", "createdAt": "2026-11-30T09:00:00.000Z",
        "modelId": "gpt-fixture", "runtimeMode": "full-access", "turns": 1, "origins": [], "answeredRequestIds": [] });
    fs::write(fixture.records(), json!({ "t": node }).to_string()).unwrap();
    let bindings = fixture.data().join("threads.json");
    fs::write(&bindings, "not a list").unwrap();
    let shared = Arc::new(AcpSharedState::new(AcpFlavor::Cursor, fixture.data()));
    fs::write(&bindings, json!({ "bindings": [] }).to_string()).unwrap();

    let (read_tx, read_rx) = std::sync::mpsc::channel::<()>();
    let (go_tx, go_rx) = std::sync::mpsc::channel::<()>();
    *shared.read_again_hold.lock().unwrap() = Some(Box::new(move || {
        read_tx.send(()).unwrap();
        go_rx.recv().unwrap();
    }));
    let second = std::thread::spawn({
        let shared = Arc::clone(&shared);
        move || shared.store_readable()
    });
    read_rx.recv().unwrap();
    assert!(shared.store_readable(), "the first read again failed");
    {
        let mut records = shared.records.lock().unwrap();
        records.get_mut("t").unwrap().runtime_mode = Some(cursor::Mode::Ask);
        assert!(shared.write_held(&records, None).is_ok(), "the change was not saved");
    }
    go_tx.send(()).unwrap();
    assert!(second.join().unwrap(), "the second read again failed");
    assert_eq!(shared.records.lock().unwrap()["t"].runtime_mode, Some(cursor::Mode::Ask), "the second read put back what the first changed");
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");
}

/// A subagent's session ID can be another thread's own on another process; what it asks still reaches the thread whose
/// process reported it, which is the process its answer goes to.
#[tokio::test]
async fn a_subagent_under_another_threads_session_id_asks_its_own_thread() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    for (thread, message) in [("a", "m-a"), ("b", "m-b")] {
        ok(adapter.send_message(fixture.sending(thread, message, Some("full-access"))).await, "the send");
        prompt_taken(&fixture, message).await;
    }
    let requests = |thread: &str| adapter.shared.pending_requests.lock().unwrap().values().filter(|request| request.sotto_thread_id == thread).count();
    let task = json!({ "type": "background-task", "text": "Draw it", "child": session_of(&adapter, "b"), "permission": "Write the drawing?" });
    fixture.control(&session_of(&adapter, "a"), task);
    eventually(|| requests("a") == 1, "the subagent's request did not reach the thread whose process reported it").await;
    assert_eq!(requests("b"), 0, "the subagent's request reached another thread");
    let _ = adapter.disconnect().await;
}

/// Takes `events` up to the first card cleared from `thread`, and says whether there was one.
fn take_card_cleared(events: &mut mpsc::UnboundedReceiver<ProviderEvent>, thread: &str) -> bool {
    std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(event, ProviderEvent::RequestCleared { thread_id, .. } if thread_id == thread))
}

/// Sends `m-1` on thread `t` in `mode` and waits until Cursor asks the user something in its turn.
async fn open_card(fixture: &Fixture, adapter: &AcpAdapter, mode: &str) {
    ok(adapter.send_message(fixture.sending("t", "m-1", Some(mode))).await, "the send");
    prompt_taken(fixture, "m-1").await;
    fixture.control(&session_of(adapter, "t"), json!({ "type": "permission", "text": "Run it?" }));
    eventually(|| adapter.shared.has_request("t"), "Cursor's request never arrived").await;
}

/// When Cursor exits with a card open, Sotto clears the card, as Node's `processLost` does, and the thread can change modes.
#[tokio::test]
async fn a_card_whose_process_exits_is_cleared_and_the_thread_can_change_modes() {
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter().await;
    open_card(&fixture, &adapter, "full-access").await;

    // Cursor exits under the thread on its own, as a crash ends it.
    let exited = process_of(&adapter, "t").await.unwrap();
    exited.child.lock().unwrap().as_mut().unwrap().start_kill().unwrap();
    eventually(|| !adapter.shared.turn_or_request("t"), "the exited process's card or turn still holds the thread").await;
    assert!(take_card_cleared(&mut events, "t"), "the card was never cleared");
    ok(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "the change");
    assert_eq!(mode_of(&adapter, "t"), Some(cursor::Mode::Ask));
    let _ = adapter.disconnect().await;
}

/// A disconnect clears the cards of the processes it stops before it returns, so a connect right after finds none.
#[tokio::test]
async fn a_disconnect_clears_the_cards_of_what_it_stops() {
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter().await;
    open_card(&fixture, &adapter, "auto").await;

    ok(adapter.disconnect().await, "disconnecting");
    assert!(!adapter.shared.has_request("t"), "the stopped process's card was kept");
    assert!(take_card_cleared(&mut events, "t"), "the card was never cleared");
}

/// An answer to a card whose process can no longer take it still clears the card from its thread, so none is left behind.
#[tokio::test]
async fn an_answer_no_process_can_take_still_clears_its_card() {
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter().await;
    let (closed_writer, _) = mpsc::unbounded_channel();
    let request = InboundAcpRequest { raw_id: json!(7), method: "session/request_permission".into(), sotto_thread_id: "t".into(), params: json!({}), stdin_tx: closed_writer, process: u64::MAX };
    adapter.shared.pending_requests.lock().unwrap().insert("cursor-request-gone".into(), request);
    let answer = AnswerRequestInput { thread_id: "t".into(), request_id: "cursor-request-gone".into(), answer: "allow".into(), approved: Some(true), permission_choice: None, question_answers: None, skipped: None };
    assert!(adapter.answer_request(answer).await.is_err(), "an answer no process took was reported as taken");
    assert!(!adapter.shared.has_request("t"));
    assert!(take_card_cleared(&mut events, "t"), "the card was never cleared");
    let _ = adapter.disconnect().await;
}
