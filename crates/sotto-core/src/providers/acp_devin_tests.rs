//! A Devin thread on this host runs no wider than the setting it shows (#2973, ADR-0022), driven against
//! `tests/fixtures/fakeDevinAgent.mjs` as Node's own Devin tests drive it.

use super::*;

const FAKE_DEVIN: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeDevinAgent.mjs");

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

    fn script(&self, script: Value) {
        fs::write(self.data().join("script.json"), script.to_string()).unwrap();
    }

    fn adapter(&self) -> (AcpAdapter, mpsc::UnboundedReceiver<ProviderEvent>) {
        let mut config = AcpAdapterConfig::fake(AcpFlavor::Devin, self.data(), FAKE_DEVIN.into());
        // A send here waits on several fake processes in turn; under the whole suite's load one can miss five seconds.
        config.request_timeout_ms = 30_000;
        let adapter = AcpAdapter::new(config);
        let (events, received) = mpsc::unbounded_channel();
        *adapter.shared.events_tx.lock().unwrap() = Some(events);
        // Connected, as the coordinator sends only to a provider that is; connecting itself starts a catalog process.
        adapter.shared.status.lock().unwrap().connection = "connected".into();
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

    /// The `--config` each Devin session process was started with, in order.
    fn session_profiles(&self) -> Vec<String> {
        self.frames()
            .iter()
            .filter(|frame| frame["method"] == "fixture/spawn" && frame["params"]["kind"] == "acp")
            .map(|frame| frame["params"]["config"].as_str().unwrap_or("none").to_string())
            .collect()
    }

    fn saved(&self) -> Value {
        fs::read_to_string(self.data().join("devin-threads.json")).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null)
    }

    /// What the fake found Sotto doing that real Devin would refuse, as Node's Devin tests check it.
    fn violations(&self) -> String {
        fs::read_to_string(self.data().join("violations.jsonl")).unwrap_or_default()
    }

    fn control(&self, session: &str, command: Value) {
        let mut command = command;
        command["id"] = json!(Uuid::new_v4().to_string());
        fs::write(self.data().join(format!("control-{session}.json")), command.to_string()).unwrap();
    }

    fn profile(&self, allows: devin::Allowance) -> String {
        devin::policy_path(&self.data(), allows).to_string_lossy().into_owned()
    }

    fn sending(&self, message: &str, mode: &str, text: &str) -> SendMessageRequest {
        self.sending_for("t", message, mode, text)
    }

    fn sending_for(&self, thread: &str, message: &str, mode: &str, text: &str) -> SendMessageRequest {
        SendMessageRequest {
            thread_id: thread.into(),
            record_seed: crate::provider::ThreadRecordSeed { project_id: "project-1".into(), title: "T".into(), created_at: "2026-12-01T10:00:00.000Z".into() },
            message_id: message_id(message),
            cwd: self.folder().to_string_lossy().into_owned(),
            model_id: Some(public_provider_entity_id("devin", "model", "fixture-model")),
            reasoning_effort: None,
            runtime_mode: None,
            provider_mode: Some(mode.into()),
            text: text.into(),
            command_id: format!("c-{message}"),
            draft_id: format!("d-{message}"),
            attachments: Vec::new(),
            owlet_instructions: None,
        }
    }
}

/// The ID Sotto gives the message `m-<n>`: Devin takes a message's ID as its own and refuses one that is not a UUID, as
/// Sotto's always are.
fn message_id(message: &str) -> String {
    format!("00000000-0000-4000-8000-{:0>12}", message.trim_start_matches("m-"))
}

/// Where in `frames` the first frame after `from` that `matches` sits.
fn first_after(frames: &[Value], from: usize, matches: impl Fn(&Value) -> bool) -> Option<usize> {
    frames.iter().enumerate().skip(from).find(|(_, frame)| matches(frame)).map(|(at, _)| at)
}

fn method(name: &'static str) -> impl Fn(&Value) -> bool {
    move |frame: &Value| frame["method"] == name
}

fn mode_set(mode: &'static str) -> impl Fn(&Value) -> bool {
    move |frame: &Value| frame["method"] == "session/set_config_option" && frame["params"]["configId"] == "mode" && frame["params"]["value"] == mode
}

/// What the frames from `from` on asked of Devin, by method and the setting each change named, never what a prompt said,
/// so a failure prints nothing a prompt carried.
fn asked(frames: &[Value], from: usize) -> Vec<String> {
    frames
        .iter()
        .skip(from)
        .map(|frame| match frame["method"].as_str() {
            Some("session/set_config_option") => format!("set {} {}", frame["params"]["configId"], frame["params"]["value"]),
            Some(method) => method.to_string(),
            None => "answer".to_string(),
        })
        .collect()
}

/// Waits up to ten seconds for `ready`.
async fn eventually(mut ready: impl FnMut() -> bool, what: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(Instant::now() < deadline, "{what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Waits up to ten seconds for `ready` without yielding, for a test thread holding a lock no await may hold.
fn wait_for(mut ready: impl FnMut() -> bool, what: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(Instant::now() < deadline, "{what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// The frames once a prompt after `from` has reached the fake: a send returns once its prompt is queued, before Devin reads it.
async fn prompted_after(fixture: &Fixture, from: usize) -> Vec<Value> {
    eventually(|| first_after(&fixture.frames(), from, method("session/prompt")).is_some(), "no prompt reached Devin").await;
    fixture.frames()
}

fn session_of(adapter: &AcpAdapter) -> String {
    adapter.shared.records.lock().unwrap()["t"].session_id.clone()
}

/// Waits until Devin has taken `message`'s prompt. A send returns once its prompt is queued, before Devin reads it, and the
/// fake runs each control once, so a control written before Devin has the prompt acts on no turn, and that turn never ends.
async fn prompt_taken(fixture: &Fixture, message: &str) {
    let id = message_id(message);
    let taken = |frame: &Value| frame["method"] == "session/prompt" && frame["params"]["_meta"]["cognition.ai/clientMessageId"] == id.as_str();
    eventually(|| fixture.frames().iter().any(taken), "the prompt never reached Devin").await;
}

/// Ends the turn `message` started, once Devin has its prompt.
async fn finish_turn(fixture: &Fixture, adapter: &AcpAdapter, message: &str, text: &str) {
    prompt_taken(fixture, message).await;
    let session = session_of(adapter);
    fixture.control(&session, json!({ "type": "complete", "text": text }));
    eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key("t"), "the turn did not end").await;
    // Each fake process remembers only the commands it ran, so a later process for this session would run it again.
    let _ = fs::remove_file(fixture.data().join(format!("control-{session}.json")));
}

#[tokio::test]
async fn a_devin_thread_starts_on_its_settings_profile_and_confirms_its_mode_before_any_prompt() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter();
    adapter.send_message(fixture.sending("m-1", "bypass", "Hello")).await.unwrap();

    // The session process was started on the profile Bypass permissions allows, written as Node writes it.
    let everything = fixture.profile(devin::Allowance::Everything);
    assert_eq!(fixture.session_profiles(), std::slice::from_ref(&everything));
    assert_eq!(fs::read_to_string(&everything).unwrap(), devin::policy_text(devin::Allowance::Everything));
    let frames = prompted_after(&fixture, 0).await;
    // Its integrations were read under that profile before it started.
    let spawned = first_after(&frames, 0, |frame| frame["method"] == "fixture/spawn" && frame["params"]["kind"] == "acp").unwrap();
    for kind in ["plugins", "mcp"] {
        let checked = first_after(&frames, 0, |frame| frame["method"] == "fixture/spawn" && frame["params"]["kind"] == kind).unwrap();
        assert!(checked < spawned, "{kind} was not checked before the session process started");
        assert_eq!(frames[checked]["params"]["config"], json!(everything));
    }
    // It read the profile back, the mode was set, and the profile was read back again, all before the prompt.
    let read = first_after(&frames, spawned, method("_cognition.ai/config/read")).unwrap();
    let made = first_after(&frames, read, method("session/new")).unwrap();
    let mode = first_after(&frames, made, mode_set("bypass")).unwrap();
    let again = first_after(&frames, mode, method("_cognition.ai/config/read")).unwrap();
    let prompt = first_after(&frames, 0, method("session/prompt")).unwrap();
    assert!(again < prompt, "the prompt went out before the checks: {:?}", asked(&frames, 0));
    // The record keeps the setting the session runs in, for Node too.
    assert_eq!(fixture.saved()["t"]["providerMode"], "bypass");
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn a_start_whose_profile_or_mode_devin_does_not_confirm_sends_nothing_and_saves_nothing() {
    // A profile Devin does not read back stops the start before any session is made; a mode it does not take, after.
    let refusals = [
        (json!({ "readback": { "permissions": { "allow": ["exec"], "deny": [], "ask": [] } } }), devin::PROFILE_UNCONFIRMED, false),
        (json!({ "ignoreMode": true }), devin::MODE_UNCONFIRMED, true),
    ];
    for (script, words, made) in refusals {
        let fixture = Fixture::new();
        fixture.script(script.clone());
        let (adapter, _events) = fixture.adapter();
        assert_eq!(adapter.send_message(fixture.sending("m-1", "bypass", "Hello")).await.unwrap_err(), words, "{script}");
        assert!(!fixture.frames().iter().any(method("session/prompt")), "{script}: a prompt was sent");
        assert_eq!(fixture.frames().iter().any(method("session/new")), made, "{script}");
        assert_eq!(fixture.saved().get("t"), None, "{script}: a record was saved");
        assert!(adapter.shared.records.lock().unwrap().is_empty(), "{script}");
        assert!(adapter.thread_procs.lock().await.is_empty(), "{script}: the process was kept");
        assert_eq!(fixture.violations(), "", "{script}");
        let _ = adapter.disconnect().await;
    }
}

/// An effort change on a thread with no running process is reported only once its record is saved; one the file can't
/// take is put back, so the thread keeps the effort it had.
#[tokio::test]
async fn an_effort_change_the_host_cannot_save_is_not_reported_saved() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter();
    adapter.send_message(fixture.sending("m-1", "ask-first", "Hello")).await.unwrap();
    finish_turn(&fixture, &adapter, "m-1", "Reply one").await;
    adapter.configure_thread("t".into(), None, None, Some("bypass".into()), None).await.unwrap();
    assert!(!adapter.thread_procs.lock().await.contains_key("t"), "the thread still has a process");
    let effort = adapter.shared.records.lock().unwrap()["t"].reasoning_effort.clone();

    let path = fixture.data().join("devin-threads.json");
    fs::write(&path, "{ not a store").unwrap();
    let refused = adapter.configure_thread("t".into(), None, None, None, Some("high".into())).await.unwrap_err();
    assert_eq!(refused, SETTINGS_NOT_SAVED);
    assert_eq!(adapter.shared.records.lock().unwrap()["t"].reasoning_effort, effort, "the unsaved effort was kept");
    assert_eq!(fs::read_to_string(&path).unwrap(), "{ not a store");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn narrowing_an_idle_thread_takes_effect_before_its_next_turn() {
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter();
    adapter.send_message(fixture.sending("m-1", "bypass", "Hello")).await.unwrap();
    finish_turn(&fixture, &adapter, "m-1", "Reply one").await;

    adapter.configure_thread("t".into(), None, None, Some("ask-first".into()), None).await.unwrap();
    // The new setting's profile is written, the record keeps it, and the process on the old one is stopped.
    assert_eq!(fs::read_to_string(fixture.profile(devin::Allowance::Nothing)).unwrap(), devin::policy_text(devin::Allowance::Nothing));
    assert_eq!(fixture.saved()["t"]["providerMode"], "ask-first");
    assert!(!adapter.thread_procs.lock().await.contains_key("t"));

    let before = fixture.frames().len();
    adapter.send_message(fixture.sending("m-2", "ask-first", "Next")).await.unwrap();
    assert_eq!(fixture.session_profiles(), [fixture.profile(devin::Allowance::Everything), fixture.profile(devin::Allowance::Nothing)]);
    let frames = prompted_after(&fixture, before).await;
    let loaded = first_after(&frames, before, method("session/load")).unwrap();
    let mode = first_after(&frames, loaded, mode_set("accept-edits")).unwrap();
    let prompt = first_after(&frames, before, method("session/prompt")).unwrap();
    assert!(mode < prompt, "the next prompt went out before the mode was set: {:?}", asked(&frames, before));
    // The session's history the load replayed is not shown again: each turn's reply is its own message, once.
    finish_turn(&fixture, &adapter, "m-2", "Reply two").await;
    let mut replies = Vec::new();
    while let Ok(event) = events.try_recv() {
        match event {
            ProviderEvent::MessageAdded { message, .. } => replies.push(format!("added {}", message.text)),
            ProviderEvent::MessageReplaced { message, .. } => replies.push(format!("finished {}", message.text)),
            _ => {}
        }
    }
    assert_eq!(replies, ["added Repl", "finished Reply one", "added Repl", "finished Reply two"]);
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn a_change_while_the_thread_works_or_of_its_model_is_refused_and_changes_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter();
    adapter.send_message(fixture.sending("m-1", "bypass", "Hello")).await.unwrap();
    let running = adapter.thread_procs.lock().await.get("t").cloned().unwrap();

    assert_eq!(adapter.configure_thread("t".into(), None, None, Some("ask-first".into()), None).await.unwrap_err(), devin::WORKING_SETTING_UNCHANGED);
    assert_eq!(fixture.saved()["t"]["providerMode"], "bypass");
    assert!(Arc::ptr_eq(&running, adapter.thread_procs.lock().await.get("t").unwrap()), "the working process was stopped");

    finish_turn(&fixture, &adapter, "m-1", "Reply one").await;
    let other = Some(public_provider_entity_id("devin", "model", "fixture-plain"));
    assert_eq!(adapter.configure_thread("t".into(), other, None, Some("ask-first".into()), None).await.unwrap_err(), devin::ONLY_EFFORT_AND_PERMISSIONS);
    assert_eq!(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await.unwrap_err(), devin::ONLY_EFFORT_AND_PERMISSIONS);
    assert_eq!(adapter.configure_thread("t".into(), None, None, Some("approval-required".into()), None).await.unwrap_err(), devin::MODE_UNOFFERED);
    assert_eq!(fixture.saved()["t"]["providerMode"], "bypass");
    // The same model and the setting it already has change nothing either, and stop nothing.
    let same = Some(public_provider_entity_id("devin", "model", "fixture-model"));
    adapter.configure_thread("t".into(), same, None, Some("bypass".into()), None).await.unwrap();
    assert!(Arc::ptr_eq(&running, adapter.thread_procs.lock().await.get("t").unwrap()));
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn devin_changing_its_own_mode_fails_the_turn_and_the_next_send_starts_again() {
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter();
    adapter.send_message(fixture.sending("m-1", "ask-first", "Hello")).await.unwrap();
    let running = adapter.thread_procs.lock().await.get("t").cloned().unwrap();

    // Devin changes its mode during the turn, once it has the prompt.
    prompt_taken(&fixture, "m-1").await;
    let session = session_of(&adapter);
    fixture.control(&session, json!({ "type": "mode", "mode": "bypass" }));
    eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key("t"), "the turn did not end").await;
    // Spent: the next process for this session would announce it again.
    fs::remove_file(fixture.data().join(format!("control-{session}.json"))).unwrap();
    assert!(running.devin.as_ref().unwrap().closed(), "the process that changed its mode was kept");
    let mut ended = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let ProviderEvent::TurnCompleted { status, .. } = event {
            ended.push(status);
        }
    }
    assert_eq!(ended, ["failed"]);

    adapter.send_message(fixture.sending("m-2", "ask-first", "Again")).await.unwrap();
    assert_eq!(fixture.session_profiles().len(), 2, "the next send did not start a process of its own");
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn native_configuration_and_integrations_refuse_a_thread_before_its_process_starts() {
    let fixture = Fixture::new();
    fs::write(fixture.data().join("integrations.json"), json!({ "enabledMcp": true }).to_string()).unwrap();
    let (adapter, _events) = fixture.adapter();
    let refused = adapter.send_message(fixture.sending("m-1", "ask-first", "Hello")).await.unwrap_err();
    assert!(refused.starts_with("Devin has enabled MCP servers"), "{refused}");
    assert!(fixture.session_profiles().is_empty(), "a session process started");

    fs::remove_file(fixture.data().join("integrations.json")).unwrap();
    fs::create_dir_all(fixture.folder().join(".devin")).unwrap();
    fs::write(fixture.folder().join(".devin").join("config.json"), "{}").unwrap();
    let refused = adapter.send_message(fixture.sending("m-2", "ask-first", "Hello")).await.unwrap_err();
    assert!(refused.starts_with("This folder or Devin installation has native configuration"), "{refused}");
    assert!(fixture.session_profiles().is_empty(), "a session process started");
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn a_slash_word_runs_only_for_a_listed_skill_that_grants_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter();
    for (text, words) in [("/bypass now", devin::SLASH_REFUSED), ("/share", devin::SLASH_REFUSED), ("/fixture-granting-skill go", devin::SKILL_REFUSAL)] {
        assert_eq!(adapter.send_message(fixture.sending("m-1", "ask-first", text)).await.unwrap_err(), words, "{text}");
        assert!(!fixture.frames().iter().any(method("session/prompt")), "{text} was sent");
    }
    adapter.send_message(fixture.sending("m-1", "ask-first", "/fixture-skill go")).await.unwrap();
    let frames = prompted_after(&fixture, 0).await;
    assert_eq!(frames.iter().filter(|frame| method("session/prompt")(frame)).count(), 1);
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn connecting_offers_devins_own_modes_from_a_catalog_on_the_asking_profile() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter();
    let (events, _received) = mpsc::unbounded_channel();
    adapter.connect(events).await.unwrap();
    let models = adapter.models();
    assert_eq!(models.len(), 1);
    assert_eq!(models[0].runtime_modes, None);
    let offered: Vec<_> = models[0].provider_modes.iter().flatten().map(|mode| (mode["id"].as_str().unwrap(), mode["allows"].as_str().unwrap())).collect();
    assert_eq!(offered, [("ask-first", "nothing"), ("accept-edits", "edits"), ("smart", "edits"), ("plan", "nothing"), ("ask", "nothing"), ("bypass", "everything")]);
    assert_eq!(adapter.status().version, "3000.14.30821 / ACP 1");
    assert_eq!(fixture.session_profiles(), [fixture.profile(devin::Allowance::Nothing)]);
    assert!(fixture.frames().iter().any(method("session/delete")));
    assert_eq!(fixture.violations(), "");

    // A CLI older than the one Sotto checked is refused before any session process starts.
    let older = Fixture::new();
    older.script(json!({ "cliVersion": "3000.13.1" }));
    let (adapter, _events) = older.adapter();
    let (events, _received) = mpsc::unbounded_channel();
    assert_eq!(adapter.connect(events).await.unwrap_err(), devin::too_old());
    assert!(older.session_profiles().is_empty());
}

/// A mode Devin announces after it confirmed the one asked for, before Sotto has read the confirmation, is Devin's own
/// change: the start stops and nothing is sent, however the two arrive.
#[tokio::test]
async fn a_mode_devin_announces_right_after_confirming_the_asked_one_stops_the_start() {
    let fixture = Fixture::new();
    fixture.script(json!({ "modeAfterAnswer": "bypass" }));
    let (adapter, _events) = fixture.adapter();
    assert_eq!(adapter.send_message(fixture.sending("m-1", "ask-first", "Hello")).await.unwrap_err(), devin::MODE_CHANGED);
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert_eq!(fixture.saved().get("t"), None);
    assert!(adapter.thread_procs.lock().await.is_empty(), "the process that changed its mode was kept");
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

/// A disconnect while a thread's Devin starts stops the process that start made, and the send fails in words.
#[tokio::test]
async fn a_disconnect_while_a_thread_starts_stops_what_the_start_made() {
    let fixture = Fixture::new();
    fixture.script(json!({ "holdInitialize": true }));
    let (adapter, _events) = fixture.adapter();
    let adapter = Arc::new(adapter);
    let sending = tokio::spawn({
        let adapter = Arc::clone(&adapter);
        let request = fixture.sending("m-1", "ask-first", "Hello");
        async move { adapter.send_message(request).await }
    });
    // Devin holds its answer to the start until the disconnect is done.
    eventually(|| fixture.frames().iter().any(method("initialize")), "the session process never asked to start").await;
    adapter.disconnect().await.unwrap();
    fs::write(fixture.data().join("release-initialize"), "").unwrap();
    assert_eq!(sending.await.unwrap().unwrap_err(), devin::CONNECTION_CHANGED);
    assert!(adapter.thread_procs.lock().await.is_empty(), "the start's process was kept");
    assert!(!fixture.frames().iter().any(|frame| method("session/new")(frame) || method("session/prompt")(frame)));
    assert_eq!(fixture.saved().get("t"), None);
}

/// The first prompt goes only once the thread's record is saved; a save that fails sends nothing and keeps nothing.
#[tokio::test]
async fn a_send_whose_thread_cannot_be_saved_sends_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter();
    fs::create_dir(fixture.data().join("devin-threads.json")).unwrap();
    assert_eq!(adapter.send_message(fixture.sending("m-1", "ask-first", "Hello")).await.unwrap_err(), devin::THREAD_NOT_SAVED);
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert!(adapter.shared.records.lock().unwrap().is_empty(), "the unsaved record was kept");
    assert!(adapter.thread_procs.lock().await.is_empty(), "the process was kept");
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

/// A records file this host can't read as a store is never written over by a first send: what it holds couldn't be put
/// back if the send went no further.
#[tokio::test]
async fn a_send_never_writes_over_records_it_cannot_read() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter();
    let path = fixture.data().join("devin-threads.json");
    fs::write(&path, "not a store").unwrap();
    assert_eq!(adapter.send_message(fixture.sending("m-1", "ask-first", "Hello")).await.unwrap_err(), devin::THREAD_NOT_SAVED);
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert_eq!(fs::read_to_string(&path).unwrap(), "not a store", "the records file was written over");
    let _ = adapter.disconnect().await;
}

/// Nor where the bindings beside the records can't be read: the thread's key on disk can't be told, so neither can what
/// would have to be put back.
#[tokio::test]
async fn a_send_never_saves_where_it_cannot_read_the_bindings() {
    let fixture = Fixture::new();
    let path = fixture.data().join("devin-threads.json");
    let records = json!({ "other": { "devinSessionId": "s-other", "cwd": "/w" } }).to_string();
    fs::write(&path, &records).unwrap();
    fs::write(fixture.data().join("threads.json"), b"\xff\xfe not text").unwrap();
    let (adapter, _events) = fixture.adapter();
    // Unreadable when the host started, so the send is refused before anything starts.
    assert_eq!(adapter.send_message(fixture.sending("m-1", "ask-first", "Hello")).await.unwrap_err(), devin::STORE_UNREADABLE);
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert_eq!(fs::read_to_string(&path).unwrap(), records, "the records file was written");
    let _ = adapter.disconnect().await;
}

/// What Devin says when it turns a request down is never shown; Sotto says what happened in its own words.
#[tokio::test]
async fn devins_own_error_text_never_reaches_the_user() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter();
    let mut request = fixture.sending("m-1", "ask-first", "Hello");
    request.model_id = Some(public_provider_entity_id("devin", "model", "fixture-unknown"));
    let refused = adapter.send_message(request).await.unwrap_err();
    assert_eq!(refused, devin::REJECTED);
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert_eq!(fixture.saved().get("t"), None);
    let _ = adapter.disconnect().await;
}

/// A setting Sotto does not offer is refused before anything starts, never read as Ask first.
#[tokio::test]
async fn a_setting_sotto_does_not_offer_starts_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter();
    assert_eq!(adapter.send_message(fixture.sending("m-1", "no-such-setting", "Hello")).await.unwrap_err(), devin::MODE_UNKNOWN);
    assert!(fixture.session_profiles().is_empty(), "a session process started");
    let _ = adapter.disconnect().await;
}

/// Where the thread shows one setting and its saved record another, as a change whose host save failed leaves them after
/// a restart, the send runs in the one that lets Devin do less.
#[tokio::test]
async fn a_send_runs_in_the_narrower_of_the_shown_and_saved_settings() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter();
    adapter.send_message(fixture.sending("m-1", "bypass", "Hello")).await.unwrap();
    finish_turn(&fixture, &adapter, "m-1", "Reply one").await;
    adapter.configure_thread("t".into(), None, None, Some("ask-first".into()), None).await.unwrap();

    let before = fixture.frames().len();
    adapter.send_message(fixture.sending("m-2", "bypass", "Next")).await.unwrap();
    assert_eq!(fixture.session_profiles().last(), Some(&fixture.profile(devin::Allowance::Nothing)));
    let frames = prompted_after(&fixture, before).await;
    assert!(first_after(&frames, before, mode_set("accept-edits")).is_some(), "Ask first's mode was not set: {:?}", asked(&frames, before));
    assert!(first_after(&frames, before, mode_set("bypass")).is_none(), "the wider setting ran");
    assert_eq!(fixture.saved()["t"]["providerMode"], "ask-first");
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

/// A session another thread's start has made but not yet confirmed in its setting is never saved, so when that start
/// fails nothing of it is left on disk, even where another thread saved while it waited.
#[tokio::test]
async fn a_failed_start_leaves_nothing_another_threads_save_could_write() {
    let fixture = Fixture::new();
    fixture.script(json!({ "holdMode": true, "ignoreMode": true }));
    let (adapter, _events) = fixture.adapter();
    let adapter = Arc::new(adapter);
    let waiting = tokio::spawn({
        let adapter = Arc::clone(&adapter);
        // Bypass permissions, which Devin's default mode is not, so the ignored change is not confirmed.
        let request = fixture.sending_for("b", "m-1", "bypass", "Hello");
        async move { adapter.send_message(request).await }
    });
    eventually(|| fixture.frames().iter().any(mode_set("bypass")), "the waiting start never asked for its mode").await;
    fixture.script(json!({}));
    adapter.send_message(fixture.sending("m-2", "ask-first", "Hello")).await.unwrap();
    assert!(fixture.saved().get("t").is_some(), "the other thread was not saved");
    assert_eq!(fixture.saved().get("b"), None, "a session not yet confirmed was saved");
    fs::write(fixture.data().join("release-mode"), "").unwrap();
    assert_eq!(waiting.await.unwrap().unwrap_err(), devin::MODE_UNCONFIRMED);
    assert_eq!(fixture.saved().get("b"), None, "the failed start's session was left on disk");
    assert!(!adapter.shared.records.lock().unwrap().contains_key("b"));
    let _ = adapter.disconnect().await;
}

/// Letting go of an ACP process stops it, for every provider: its reader never keeps it alive (an initialize that timed
/// out lets the process go without stopping it).
#[tokio::test]
async fn letting_go_of_an_acp_process_stops_it() {
    let fixture = Fixture::new();
    let script = fixture.dir.path().join("idle.cjs");
    // Says it started, then runs until it is stopped, never closing its output by itself.
    fs::write(&script, "require('fs').writeFileSync(require('path').join(process.argv[2], 'started'), ''); setInterval(() => {}, 1000)\n").unwrap();
    let config = AcpAdapterConfig::fake(AcpFlavor::Hermes, fixture.data(), script);
    let adapter = AcpAdapter::new(config.clone());
    let proc = AcpProcess::spawn(&config, Arc::clone(&adapter.shared), &fixture.folder(), None, None, None).unwrap();
    eventually(|| fixture.data().join("started").exists(), "the process never ran").await;
    // A request left waiting is answered only once the reader reaches the end of the process's output, which comes only
    // when the process ends.
    let (waiting, ended) = oneshot::channel();
    proc.pending_outbound.lock().unwrap().insert(0, waiting);
    drop(proc);
    let ended = tokio::time::timeout(Duration::from_secs(30), ended).await.expect("the process kept running after it was let go");
    assert_eq!(ended.unwrap(), Err("ACP process exited before answering.".to_string()));
}

/// A mode Devin announces before it answers the mode Sotto asked for, such as late word of the mode the session was in, is
/// not a change of its own: only what it announces after that answer is held to it.
#[tokio::test]
async fn a_mode_devin_announces_before_confirming_the_asked_one_does_not_stop_the_start() {
    let fixture = Fixture::new();
    fixture.script(json!({ "modeBeforeAnswer": "bypass" }));
    let (adapter, _events) = fixture.adapter();
    adapter.send_message(fixture.sending("m-1", "ask-first", "Hello")).await.unwrap();
    let frames = prompted_after(&fixture, 0).await;
    assert_eq!(frames.iter().filter(|frame| method("session/prompt")(frame)).count(), 1);
    assert_eq!(fixture.saved()["t"]["providerMode"], "ask-first");
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

/// A send that comes once Devin is disconnected, as one does when the disconnect lands while Sotto prepares the thread's
/// folder, keeps nothing it started and sends nothing.
#[tokio::test]
async fn a_send_after_a_disconnect_keeps_nothing_and_sends_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter();
    adapter.disconnect().await.unwrap();
    assert_eq!(adapter.send_message(fixture.sending("m-1", "ask-first", "Hello")).await.unwrap_err(), devin::CONNECTION_CHANGED);
    assert!(adapter.thread_procs.lock().await.is_empty(), "the process was kept");
    assert!(!fixture.frames().iter().any(|frame| method("session/new")(frame) || method("session/prompt")(frame)));
    assert_eq!(fixture.saved().get("t"), None);
}

/// A mode Devin announces while a thread's first record is being saved, after the checks before its prompt passed, stops
/// the send: no prompt goes, the send fails, and the thread's entry on disk is put back exactly as it was, a Node record
/// with no session yet whole and no entry where there was none (ADR-0214). The save is held from another thread until the
/// reader has read the announcement, as a slow disk or a busy host would hold it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mode_change_while_the_first_record_is_saved_sends_nothing_and_keeps_nothing() {
    let node_record = json!({ "projectId": "project-1", "title": "T", "createdAt": "2026-11-30T09:00:00.000Z", "origins": [],
        "modelId": "fixture-model", "settingsConfirmed": false, "nodeOnly": { "kept": true } });
    for before in [None, Some(node_record)] {
        mode_change_while_the_first_record_is_saved(before).await;
    }
}

async fn mode_change_while_the_first_record_is_saved(before: Option<Value>) {
    let fixture = Fixture::new();
    fixture.script(json!({ "holdMode": true }));
    if let Some(record) = &before {
        fs::write(fixture.data().join("devin-threads.json"), json!({ "t": record }).to_string()).unwrap();
    }
    let (adapter, mut events) = fixture.adapter();
    let adapter = Arc::new(adapter);
    // Off the runtime's workers, so the send waiting on the held save stalls none of the I/O the reader and this test need.
    let sending = tokio::task::spawn_blocking({
        let adapter = Arc::clone(&adapter);
        let request = fixture.sending("m-1", "ask-first", "Hello");
        let runtime = tokio::runtime::Handle::current();
        move || runtime.block_on(adapter.send_message(request))
    });
    eventually(|| fixture.frames().iter().any(mode_set("accept-edits")), "the start never asked for its mode").await;
    let frames = fixture.frames();
    let session = frames.iter().find(|frame| mode_set("accept-edits")(frame)).unwrap()["params"]["sessionId"].as_str().unwrap().to_string();
    let state = adapter.thread_procs.lock().await.get("t").and_then(|proc| proc.devin.clone()).unwrap();
    // A save takes the records, then the set of unconfirmed sessions, which this thread holds.
    let (release, released) = std::sync::mpsc::channel::<()>();
    let (holding, held) = std::sync::mpsc::channel::<()>();
    let holder = std::thread::spawn({
        let shared = Arc::clone(&adapter.shared);
        move || {
            let _held = shared.provisional.lock().unwrap();
            holding.send(()).unwrap();
            let _ = released.recv();
        }
    });
    held.recv().unwrap();
    fs::write(fixture.data().join("release-mode"), "").unwrap();
    // The send holds the records only once its checks have passed, to save, where it now waits.
    eventually(|| adapter.shared.records.try_lock().is_err(), "the send never came to its save").await;
    fixture.control(&session, json!({ "type": "mode", "mode": "bypass" }));
    eventually(|| state.changed_mode.load(Ordering::SeqCst), "the announcement was never read").await;
    release.send(()).unwrap();
    holder.join().unwrap();

    assert_eq!(sending.await.unwrap().unwrap_err(), devin::MODE_CHANGED);
    fs::remove_file(fixture.data().join(format!("control-{session}.json"))).unwrap();
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    assert_eq!(fixture.saved().get("t"), before.as_ref(), "the thread's entry on disk was not put back as it was");
    assert!(adapter.shared.records.lock().unwrap().is_empty());
    assert!(adapter.thread_procs.lock().await.is_empty(), "the process was kept");
    while let Ok(event) = events.try_recv() {
        assert!(!matches!(event, ProviderEvent::TurnStarted { .. }), "a turn was started");
    }
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

/// Once the reader has seen Devin change its own mode, nothing more reaches Devin: a frame queued after that is dropped, and
/// the request waiting on it fails rather than being answered.
#[tokio::test]
async fn nothing_is_written_to_devin_once_it_has_changed_its_own_mode() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter();
    adapter.send_message(fixture.sending("m-1", "ask-first", "Hello")).await.unwrap();
    finish_turn(&fixture, &adapter, "m-1", "Reply one").await;
    let proc = adapter.thread_procs.lock().await.get("t").cloned().unwrap();
    // As the reader marks it, first, on reading Devin's own change.
    proc.devin.as_ref().unwrap().changed_mode.store(true, Ordering::SeqCst);
    let before = fixture.frames().len();
    // The writer drops the frame and closes Devin's input, so Devin ends and the reader answers the call with the end of its
    // output; the deadline only bounds a failure.
    let answered = proc.call("_cognition.ai/config/read", json!({}), 30_000).await;
    assert!(
        matches!(answered, Err(ref error) if error == "ACP process exited before answering."),
        "the call ended {}, not with the end of Devin's output",
        if answered.is_ok() { "Ok" } else { "in another Err" }
    );
    assert_eq!(first_after(&fixture.frames(), before, method("_cognition.ai/config/read")), None, "the frame reached Devin");
    let _ = adapter.disconnect().await;
}

/// The reader stops Devin and marks its own change of mode before it waits on anything, so a frame still being written goes
/// to a process already being killed, and a prompt being queued while it waits sees the mark and is not sent.
#[tokio::test]
async fn the_reader_stops_devin_and_marks_its_change_before_it_waits_on_a_prompt_being_queued() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter();
    adapter.send_message(fixture.sending("m-1", "ask-first", "Hello")).await.unwrap();
    finish_turn(&fixture, &adapter, "m-1", "Reply one").await;
    let proc = adapter.thread_procs.lock().await.get("t").cloned().unwrap();
    let state = proc.devin.clone().unwrap();
    let session = session_of(&adapter);
    // Holds the process as a prompt being queued holds it, and says whether Devin was stopped and the change marked while
    // it held it.
    let (holding, held) = std::sync::mpsc::channel();
    let holder = std::thread::spawn({
        let state = Arc::clone(&state);
        let child = Arc::clone(&proc.child);
        move || {
            let _queueing = state.running.lock().unwrap();
            holding.send(()).unwrap();
            let ended = || child.lock().unwrap().as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(Some(_))));
            let deadline = Instant::now() + Duration::from_secs(10);
            while !(ended() && state.changed_mode.load(Ordering::SeqCst)) && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            (ended(), state.changed_mode.load(Ordering::SeqCst))
        }
    });
    held.recv().unwrap();
    fixture.control(&session, json!({ "type": "mode", "mode": "bypass" }));
    eventually(|| state.closed(), "the process that changed its mode was not stopped").await;
    fs::remove_file(fixture.data().join(format!("control-{session}.json"))).unwrap();
    assert_eq!(holder.join().unwrap(), (true, true), "the reader waited before it stopped Devin or marked the change");
    let _ = adapter.disconnect().await;
}

/// A start that comes while a disconnect is still stopping the processes it took finds Devin disconnected and keeps
/// nothing: the disconnect marks it before it takes them.
#[tokio::test]
async fn a_start_while_a_disconnect_stops_its_processes_keeps_nothing() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter();
    let adapter = Arc::new(adapter);
    adapter.send_message(fixture.sending("m-1", "ask-first", "Hello")).await.unwrap();
    finish_turn(&fixture, &adapter, "m-1", "Reply one").await;
    let state = adapter.thread_procs.lock().await.get("t").and_then(|proc| proc.devin.clone()).unwrap();
    // Holds the thread's process, so the disconnect waits on it once it has taken it, and meanwhile starts another thread on
    // a runtime of its own.
    let (holding, held) = std::sync::mpsc::channel();
    let starter = std::thread::spawn({
        let adapter = Arc::clone(&adapter);
        let request = fixture.sending_for("u", "m-2", "ask-first", "Other");
        move || {
            let _stopping = state.running.lock().unwrap();
            holding.send(()).unwrap();
            wait_for(|| adapter.thread_procs.try_lock().is_ok_and(|procs| procs.is_empty()), "the disconnect never took the thread's process");
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(adapter.send_message(request))
        }
    });
    held.recv().unwrap();
    adapter.disconnect().await.unwrap();
    assert_eq!(starter.join().unwrap().unwrap_err(), devin::CONNECTION_CHANGED);
    assert!(adapter.thread_procs.lock().await.is_empty(), "the start's process was kept");
    assert_eq!(fixture.saved().get("u"), None);
}

/// A prompt that is not sent publishes no turn, so the thread is not left working and the send again the refusal asks for
/// is not turned down as one Devin is still working on.
#[tokio::test]
async fn a_prompt_that_is_not_sent_leaves_no_turn_working() {
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter();
    adapter.send_message(fixture.sending("m-1", "ask-first", "Hello")).await.unwrap();
    finish_turn(&fixture, &adapter, "m-1", "Reply one").await;
    while events.try_recv().is_ok() {}
    let proc = adapter.thread_procs.lock().await.get("t").cloned().unwrap();
    proc.devin.as_ref().unwrap().changed_mode.store(true, Ordering::SeqCst);
    let refused = adapter.dispatch_prompt(&proc, &fixture.sending("m-2", "ask-first", "Next"), &session_of(&adapter), Instant::now());
    assert_eq!(refused.unwrap_err(), devin::MODE_CHANGED);
    assert!(!adapter.shared.working("t"), "the thread was left working");
    while let Ok(event) = events.try_recv() {
        assert!(!matches!(event, ProviderEvent::TurnStarted { .. }), "a turn was published");
    }
    let _ = adapter.disconnect().await;
}

/// Where the record a refused first send saved cannot be put back as it was, the send says so and what to do, and the next
/// save of any thread puts it back: a Node record with no session yet is not lost after all.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_record_that_cannot_be_put_back_is_said_so_and_the_next_save_puts_it_back() {
    let fixture = Fixture::new();
    fixture.script(json!({ "holdMode": true }));
    let (adapter, node_record) = refused_with_its_record_not_put_back(&fixture).await;
    // The file comes back holding the session the send saved, an entry this host can read and no longer holds.
    let records = fixture.data().join("devin-threads.json");
    fs::remove_dir(&records).unwrap();
    fs::rename(fixture.data().join("devin-threads.json.aside"), &records).unwrap();
    assert!(fixture.saved()["t"].get("devinSessionId").is_some());
    adapter.send_message(fixture.sending_for("u", "m-2", "ask-first", "Other")).await.unwrap();
    assert!(fixture.saved().get("u").is_some(), "the other thread was not saved");
    assert_eq!(fixture.saved().get("t"), Some(&node_record), "the next save did not put the Node record back");
    let _ = adapter.disconnect().await;
}

/// A send for a thread whose entry is still owed starts from that entry, so the Node record's own fields carry on into
/// the session it makes, whatever the file holds by then.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_send_after_a_record_that_cannot_be_put_back_keeps_its_fields() {
    let fixture = Fixture::new();
    let (adapter, node_record) = refused_with_its_record_not_put_back(&fixture).await;
    // The file comes back without the thread's entry.
    let records = fixture.data().join("devin-threads.json");
    fs::remove_dir(&records).unwrap();
    fs::write(&records, "{}").unwrap();
    adapter.send_message(fixture.sending("m-2", "ask-first", "Again")).await.unwrap();
    let saved = fixture.saved()["t"].clone();
    assert!(saved.get("devinSessionId").is_some(), "the thread's session was not saved");
    assert_eq!((&saved["origins"], &saved["nodeOnly"]), (&node_record["origins"], &node_record["nodeOnly"]), "the Node record's own fields were lost");
    let _ = adapter.disconnect().await;
}

/// A first send for a thread with a Node record and no session yet, refused after it saved its record, whose record file
/// was then set aside as `devin-threads.json.aside` for a directory, so the record could not be put back.
async fn refused_with_its_record_not_put_back(fixture: &Fixture) -> (Arc<AcpAdapter>, Value) {
    fixture.script(json!({ "holdMode": true }));
    let node_record = json!({ "projectId": "project-1", "title": "T", "createdAt": "2026-11-30T09:00:00.000Z",
        "origins": [{ "kind": "watcher" }], "modelId": "fixture-model", "settingsConfirmed": false, "nodeOnly": { "kept": true } });
    fs::write(fixture.data().join("devin-threads.json"), json!({ "t": node_record }).to_string()).unwrap();
    let (adapter, _events) = fixture.adapter();
    let adapter = Arc::new(adapter);
    let sending = tokio::task::spawn_blocking({
        let adapter = Arc::clone(&adapter);
        let request = fixture.sending("m-1", "ask-first", "Hello");
        let runtime = tokio::runtime::Handle::current();
        move || runtime.block_on(adapter.send_message(request))
    });
    eventually(|| fixture.frames().iter().any(mode_set("accept-edits")), "the start never asked for its mode").await;
    let frames = fixture.frames();
    let session = frames.iter().find(|frame| mode_set("accept-edits")(frame)).unwrap()["params"]["sessionId"].as_str().unwrap().to_string();
    let state = adapter.thread_procs.lock().await.get("t").and_then(|proc| proc.devin.clone()).unwrap();
    let records = fixture.data().join("devin-threads.json");
    let aside = fixture.data().join("devin-threads.json.aside");
    {
        // Held as a prompt being queued holds it, here and never across an await: the send saves its record and then waits
        // to queue its prompt while Devin changes its mode and the record's file is set aside for one Sotto cannot write.
        let _queueing = state.running.lock().unwrap();
        fs::write(fixture.data().join("release-mode"), "").unwrap();
        wait_for(|| fixture.saved()["t"].get("devinSessionId").is_some(), "the send never saved its record");
        fixture.control(&session, json!({ "type": "mode", "mode": "bypass" }));
        wait_for(|| state.changed_mode.load(Ordering::SeqCst), "the change was never read");
        fs::rename(&records, &aside).unwrap();
        fs::create_dir(&records).unwrap();
    }
    assert_eq!(sending.await.unwrap().unwrap_err(), devin::RECORD_NOT_PUT_BACK);
    fs::remove_file(fixture.data().join(format!("control-{session}.json"))).unwrap();
    assert!(!fixture.frames().iter().any(method("session/prompt")), "a prompt was sent");
    (adapter, node_record)
}

/// Saved Devin threads this host could not read at start are not taken for none: a setting change or a send is refused
/// rather than reported done for a thread it never loaded, as a Cursor thread's is.
#[tokio::test]
async fn saved_devin_threads_that_cannot_be_read_are_never_taken_for_none() {
    let fixture = Fixture::new();
    fs::create_dir(fixture.data().join("devin-threads.json")).unwrap();
    let (adapter, _events) = fixture.adapter();
    let refused = adapter.configure_thread("t".into(), None, None, Some("plan".into()), None).await;
    assert!(matches!(&refused, Err(words) if words == devin::STORE_UNREADABLE), "the change was not refused");
    let refused = adapter.send_message(fixture.sending("m-1", "plan", "Hello")).await;
    assert!(matches!(&refused, Err(words) if words == devin::STORE_UNREADABLE), "the send was not refused");
    assert!(!fixture.frames().iter().any(|frame| frame["method"] == "session/new"), "a session was made");
}
