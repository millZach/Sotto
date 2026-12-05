//! A Grok Build thread on this host runs no wider than the permission mode it shows (#2973), driven against
//! `tests/fixtures/fakeGrokThreadAgent.mjs` as Node's own Grok mode tests drive it. A failure prints methods and modes,
//! never what a prompt or Grok said.

use super::*;

const FAKE_GROK: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeGrokThreadAgent.mjs");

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
        self.data().join("grok-threads.json")
    }

    fn script(&self, script: Value) {
        fs::write(self.data().join("script.json"), script.to_string()).unwrap();
    }

    async fn adapter(&self) -> (Arc<AcpAdapter>, mpsc::UnboundedReceiver<ProviderEvent>) {
        let mut config = AcpAdapterConfig::fake(AcpFlavor::Grok, self.data(), FAKE_GROK.into());
        config.request_timeout_ms = 30_000;
        let adapter = Arc::new(AcpAdapter::new(config));
        let (events, received) = mpsc::unbounded_channel();
        ok(adapter.connect(events).await, "connecting");
        (adapter, received)
    }

    fn frames(&self) -> Vec<Value> {
        match fs::read_to_string(self.data().join("requests.jsonl")) {
            Ok(raw) => raw
                .lines()
                .filter(|line| !line.trim().is_empty())
                .map(|line| serde_json::from_str::<Value>(line).expect("malformed JSON in requests.jsonl"))
                .collect(),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(err) => panic!("failed to read requests.jsonl: {err}"),
        }
    }

    fn saved(&self) -> Value {
        fs::read_to_string(self.records())
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or(Value::Null)
    }

    fn native_sessions(&self) -> Value {
        fs::read_to_string(self.data().join("native-sessions.json"))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or(Value::Null)
    }

    fn effective_mode(&self, session: &str) -> Option<String> {
        self.native_sessions()
            .get(session)
            .and_then(|entry| entry.get("permissionMode"))
            .and_then(Value::as_str)
            .map(ToString::to_string)
    }

    fn violations(&self) -> String {
        match fs::read_to_string(self.data().join("violations.jsonl")) {
            Ok(raw) => raw,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(err) => panic!("failed to read violations.jsonl: {err}"),
        }
    }

    fn control(&self, session: &str, command: Value) {
        let mut command = command;
        command["id"] = json!(Uuid::new_v4().to_string());
        command["sessionId"] = json!(session);
        fs::write(self.data().join("control.json"), command.to_string()).unwrap();
    }

    fn sending(&self, thread: &str, message: &str, mode: Option<&str>) -> SendMessageRequest {
        SendMessageRequest {
            thread_id: thread.into(),
            record_seed: crate::provider::ThreadRecordSeed {
                project_id: "project-1".into(),
                title: "T".into(),
                created_at: "2026-12-01T10:00:00.000Z".into(),
            },
            message_id: message.into(),
            cwd: self.folder().to_string_lossy().into_owned(),
            model_id: Some(public_provider_entity_id("grok", "model", "fixture-model")),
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

fn method(name: &'static str) -> impl Fn(&Value) -> bool {
    move |frame: &Value| frame["method"] == name
}

fn asked(frames: &[Value], from: usize) -> Vec<String> {
    frames
        .iter()
        .skip(from)
        .filter_map(|frame| frame["method"].as_str().map(ToString::to_string))
        .collect()
}

async fn eventually(mut ready: impl FnMut() -> bool, what: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(Instant::now() < deadline, "{what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[track_caller]
fn assert_refused<T>(result: Result<T, String>, expected: &str, name: &str) {
    assert!(matches!(&result, Err(words) if words == expected), "not refused with {name}");
}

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

async fn process_of(adapter: &AcpAdapter, thread: &str) -> Option<Arc<AcpProcess>> {
    adapter.thread_procs.lock().await.get(thread).cloned()
}

async fn prompt_taken(fixture: &Fixture, message: &str) {
    let words = format!("Words of {message}");
    let taken = |frame: &Value| frame["method"] == "session/prompt" && frame["params"]["prompt"][0]["text"] == words.as_str();
    eventually(|| fixture.frames().iter().any(taken), "the prompt never reached Grok").await;
}

async fn finish_turn(fixture: &Fixture, adapter: &AcpAdapter, thread: &str, message: &str, text: &str) {
    prompt_taken(fixture, message).await;
    fixture.control(&session_of(adapter, thread), json!({ "type": "complete", "text": text }));
    eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key(thread), "the turn did not end").await;
}

fn take_card_cleared(events: &mut mpsc::UnboundedReceiver<ProviderEvent>, thread: &str) -> bool {
    std::iter::from_fn(|| events.try_recv().ok())
        .any(|event| matches!(event, ProviderEvent::RequestCleared { thread_id, .. } if thread_id == thread))
}

#[tokio::test]
async fn connecting_offers_groks_own_three_modes() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    let models = adapter.models();
    assert!(!models.is_empty());
    for model in models {
        assert_eq!(
            model.runtime_modes.as_deref(),
            Some(&grok::Mode::ALL.map(|mode| mode.id().to_string())[..]),
            "{}",
            model.id
        );
    }
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn connecting_fails_closed_on_old_cli_api_key_or_signed_out() {
    for (label, script) in [
        ("old-cli", json!({ "cliVersion": "1.0.4" })),
        ("api-key", json!({ "authMethods": [{ "id": "cached_token" }, { "id": "api_key" }] })),
        ("no-cached-token", json!({ "authMethods": [{ "id": "grok.com" }] })),
        ("rejected-auth", json!({ "rejectAuthenticate": true })),
        ("wrong-protocol", json!({ "protocolVersion": 2 })),
    ] {
        let fixture = Fixture::new();
        fixture.script(script);
        let adapter = AcpAdapter::new(AcpAdapterConfig::fake(AcpFlavor::Grok, fixture.data(), FAKE_GROK.into()));
        let (events, _) = mpsc::unbounded_channel();
        let res = adapter.connect(events).await;
        assert!(res.is_err(), "{label} should fail connect");
        assert_eq!(adapter.status().connection, "error", "{label}");
    }
}

#[tokio::test]
async fn a_grok_thread_starts_and_resumes_in_the_exact_shown_mode() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    let cases: [(&str, Option<&str>, grok::Mode); 4] = [
        ("none", None, grok::Mode::Ask),
        ("ask", Some("approval-required"), grok::Mode::Ask),
        ("auto", Some("auto"), grok::Mode::Auto),
        ("full", Some("full-access"), grok::Mode::Full),
    ];
    let mut sessions = Vec::new();
    for (thread, shown, expected) in cases {
        let before = fixture.frames().len();
        ok(adapter.send_message(fixture.sending(thread, "m-1", shown)).await, "the send");
        finish_turn(&fixture, &adapter, thread, "m-1", "Reply one").await;
        let sid = session_of(&adapter, thread);
        let created = fixture
            .frames()
            .into_iter()
            .skip(before)
            .find(method("session/new"))
            .expect("session/new missing");
        assert_eq!(created["params"]["_meta"], expected.policy_meta(), "{shown:?}");
        assert_eq!(fixture.effective_mode(&sid).as_deref(), Some(expected.native_id()), "{shown:?}");
        assert_eq!(fixture.saved()[thread]["runtimeMode"], expected.id(), "{shown:?}");
        // ADR-0214: Rust-created records leave settingsConfirmed false so Node rechecks model/settings on rollback.
        assert_eq!(fixture.saved()[thread]["settingsConfirmed"], false, "{shown:?}");
        assert!(fixture.saved()[thread].get("pendingRuntimeMode").is_none(), "{shown:?}");
        sessions.push((thread, shown, expected, sid));
    }
    ok(adapter.disconnect().await, "disconnecting");

    // Reconnect and resume each thread on a fresh adapter: session/load carries the exact policy _meta.
    let (resumed, _events) = fixture.adapter().await;
    for (thread, shown, expected, sid) in sessions {
        let before = fixture.frames().len();
        ok(resumed.send_message(fixture.sending(thread, "m-2", shown)).await, "the resumed send");
        finish_turn(&fixture, &resumed, thread, "m-2", "Reply two").await;
        let load = fixture
            .frames()
            .into_iter()
            .skip(before)
            .find(|frame| frame["method"] == "session/load" && frame["params"]["sessionId"] == sid)
            .expect("session/load missing on resume");
        assert_eq!(load["params"]["_meta"], expected.policy_meta(), "resume {shown:?}");
        assert_eq!(fixture.effective_mode(&sid).as_deref(), Some(expected.native_id()), "resume {shown:?}");
    }
    assert_eq!(fixture.violations(), "");
    let _ = resumed.disconnect().await;
}

#[tokio::test]
async fn an_unsupported_permission_mode_is_refused_before_starting_or_changing_a_session() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    assert_refused(
        adapter.send_message(fixture.sending("t", "m-1", Some("auto-accept-edits"))).await,
        grok::MODE_NOT_SUPPORTED,
        "grok::MODE_NOT_SUPPORTED",
    );
    let mut with_provider_mode = fixture.sending("t", "m-1", Some("approval-required"));
    with_provider_mode.provider_mode = Some("bypass".into());
    assert_refused(adapter.send_message(with_provider_mode).await, grok::MODE_NOT_SUPPORTED, "grok::MODE_NOT_SUPPORTED");
    assert!(!fixture.frames().iter().any(method("session/new")), "a session was created for an unsupported mode");

    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "the send");
    finish_turn(&fixture, &adapter, "t", "m-1", "Done").await;
    assert_refused(
        adapter.configure_thread("t".into(), None, Some("auto-accept-edits".into()), None, None).await,
        grok::MODE_NOT_SUPPORTED,
        "grok::MODE_NOT_SUPPORTED",
    );
    assert_refused(
        adapter.configure_thread("t".into(), None, None, Some("bypass".into()), None).await,
        grok::MODE_NOT_SUPPORTED,
        "grok::MODE_NOT_SUPPORTED",
    );
    assert!(!fixture.frames().iter().any(method("_x.ai/session/close")), "an unsupported mode closed the session");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn narrowing_and_changing_an_idle_thread_closes_and_reloads_with_the_new_policy() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "the send");
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;
    let sid = session_of(&adapter, "t");
    assert_eq!(fixture.effective_mode(&sid).as_deref(), Some("bypassPermissions"));

    // Narrow Full access -> Ask for approval: must close the resident session before loading so Grok narrows.
    let before_narrow = fixture.frames().len();
    ok(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "narrowing");
    let frames = fixture.frames();
    let methods: Vec<String> = asked(&frames, before_narrow)
        .into_iter()
        .filter(|m| m == "_x.ai/session/close" || m == "session/load")
        .collect();
    assert_eq!(methods, ["_x.ai/session/close", "session/load"], "narrowing must close before load");
    let load = frames
        .iter()
        .skip(before_narrow)
        .find(|frame| method("session/load")(frame))
        .expect("session/load missing");
    assert_eq!(load["params"]["_meta"], grok::Mode::Ask.policy_meta());
    assert_eq!(fixture.effective_mode(&sid).as_deref(), Some("default"), "resident session did not narrow");
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");
    assert_eq!(fixture.saved()["t"]["settingsConfirmed"], false);
    assert!(fixture.saved()["t"].get("pendingRuntimeMode").is_none());

    // Change Ask -> Auto: also closes and reloads.
    ok(adapter.configure_thread("t".into(), None, Some("auto".into()), None, None).await, "switching to auto");
    assert_eq!(fixture.effective_mode(&sid).as_deref(), Some("auto"));
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "auto");

    // Unchanged Auto -> Auto: does not touch the native session.
    let before_noop = fixture.frames().len();
    ok(adapter.configure_thread("t".into(), None, Some("auto".into()), None, None).await, "noop change");
    assert!(asked(&fixture.frames(), before_noop).is_empty(), "unchanged mode touched the native session");

    // Next send runs on the already confirmed Auto session without reloading again.
    let before_send = fixture.frames().len();
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("auto"))).await, "second send");
    finish_turn(&fixture, &adapter, "t", "m-2", "Reply two").await;
    assert!(
        !asked(&fixture.frames(), before_send).iter().any(|m| m == "session/load"),
        "already confirmed session reloaded unnecessarily"
    );
    assert_eq!(fixture.effective_mode(&sid).as_deref(), Some("auto"));
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn a_mode_change_while_working_asking_sending_or_with_background_work_is_refused() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "the send");
    let sid = session_of(&adapter, "t");
    let running = process_of(&adapter, "t").await.unwrap();
    let narrow = || adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None);

    // 1. Active turn.
    assert_refused(narrow().await, grok::WORKING_MODE_UNCHANGED, "grok::WORKING_MODE_UNCHANGED");

    // 2. Pending permission request (even if turn removed).
    prompt_taken(&fixture, "m-1").await;
    fixture.control(&sid, json!({ "type": "permission", "text": "Run it?" }));
    eventually(|| adapter.shared.has_request("t"), "permission request never arrived").await;
    let saved_turn = adapter.shared.active_turns.lock().unwrap().remove("t");
    assert_refused(narrow().await, grok::WORKING_MODE_UNCHANGED, "grok::WORKING_MODE_UNCHANGED");
    if let Some(turn) = saved_turn {
        adapter.shared.active_turns.lock().unwrap().insert("t".into(), turn);
    }
    let req_id = adapter.shared.pending_requests.lock().unwrap().keys().next().unwrap().clone();
    ok(
        adapter
            .answer_request(AnswerRequestInput {
                thread_id: "t".into(),
                request_id: req_id,
                answer: String::new(),
                approved: Some(false),
                permission_choice: Some("deny".into()),
                question_answers: None,
                skipped: None,
            })
            .await,
        "denying permission",
    );

    // 3. Background subagent outliving the turn.
    fixture.control(&sid, json!({ "type": "background-agent", "subagentId": "bg-1", "description": "Indexing", "text": "Done turn" }));
    eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key("t"), "turn did not end").await;
    eventually(|| running.grok.as_deref().is_some_and(GrokProcessState::has_background_work), "background subagent not observed").await;
    assert_refused(narrow().await, grok::BACKGROUND_WORK, "grok::BACKGROUND_WORK");
    assert!(Arc::ptr_eq(&running, &process_of(&adapter, "t").await.unwrap()), "process was stopped during background work");

    // Once background work finishes, model/effort changes are still refused, while mode narrowing succeeds.
    fixture.control(&sid, json!({ "type": "background-agent-end", "subagentId": "bg-1" }));
    eventually(|| !running.grok.as_deref().is_some_and(GrokProcessState::has_background_work), "background work did not clear").await;
    assert_refused(
        adapter.configure_thread("t".into(), Some("other-model".into()), None, None, None).await,
        grok::ONLY_PERMISSIONS,
        "grok::ONLY_PERMISSIONS",
    );
    assert_refused(
        adapter.configure_thread("t".into(), None, None, None, Some("low".into())).await,
        grok::ONLY_PERMISSIONS,
        "grok::ONLY_PERMISSIONS",
    );
    assert!(!fixture.frames().iter().any(method("_x.ai/session/close")), "refused changes closed the session");
    ok(narrow().await, "narrowing once idle");
    assert_eq!(fixture.effective_mode(&sid).as_deref(), Some("default"));
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn a_mode_change_while_a_first_send_is_starting_is_refused() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    fixture.script(json!({ "holdInitialize": true }));
    let starts = fixture.frames().iter().filter(|frame| method("initialize")(frame)).count();
    let sending = tokio::spawn({
        let adapter = Arc::clone(&adapter);
        let request = fixture.sending("t", "m-1", Some("approval-required"));
        async move { adapter.send_message(request).await }
    });
    eventually(|| fixture.frames().iter().filter(|frame| method("initialize")(frame)).count() > starts, "send never asked to start").await;
    let widened = adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await;
    fs::write(fixture.data().join("release-initialize"), "").unwrap();
    assert_refused(widened, grok::WORKING_MODE_UNCHANGED, "grok::WORKING_MODE_UNCHANGED");
    ok(sending.await.unwrap(), "the send");
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn a_failed_close_or_load_keeps_pending_mode_stops_process_and_blocks_sends_until_confirmed() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "first send");
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;
    let sid = session_of(&adapter, "t");
    assert_eq!(fixture.effective_mode(&sid).as_deref(), Some("bypassPermissions"));

    // 1. Rejected close: fails closed, stops the Full-access process, keeps pendingRuntimeMode, blocks sends.
    fixture.script(json!({ "rejectClose": true }));
    assert_refused(
        adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await,
        grok::SEND_REFUSED,
        "grok::SEND_REFUSED",
    );
    assert!(process_of(&adapter, "t").await.is_none(), "process in Full access was left running after failed close");
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "full-access");
    assert_eq!(fixture.saved()["t"]["pendingRuntimeMode"], "approval-required");
    assert_eq!(fixture.saved()["t"]["settingsConfirmed"], false);

    let prompts_before = fixture.frames().iter().filter(|f| method("session/prompt")(f)).count();
    assert_refused(
        adapter.send_message(fixture.sending("t", "m-blocked", Some("full-access"))).await,
        grok::PENDING_MODE_UNCONFIRMED,
        "grok::PENDING_MODE_UNCONFIRMED",
    );
    assert_eq!(
        fixture.frames().iter().filter(|f| method("session/prompt")(f)).count(),
        prompts_before,
        "prompt was sent while mode change was unconfirmed"
    );

    // 2. Rejected load on retry: still fails closed and keeps pendingRuntimeMode.
    fixture.script(json!({ "rejectLoad": true }));
    assert_refused(
        adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await,
        grok::SESSION_NOT_OPENED,
        "grok::SESSION_NOT_OPENED",
    );
    assert!(process_of(&adapter, "t").await.is_none());
    assert_eq!(fixture.saved()["t"]["pendingRuntimeMode"], "approval-required");

    // 3. Mismatched sessionId in session/load reply: fails closed.
    fixture.script(json!({ "wrongLoadSessionId": "00000000-0000-4000-8000-000000000000" }));
    assert_refused(
        adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await,
        grok::SESSION_NOT_OPENED,
        "grok::SESSION_NOT_OPENED",
    );
    assert!(process_of(&adapter, "t").await.is_none());

    // 4. Once Grok responds cleanly, retrying configure_thread confirms the mode and unblocks sends.
    fixture.script(json!({}));
    ok(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "retry configure");
    assert_eq!(fixture.effective_mode(&sid).as_deref(), Some("default"));
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");
    assert_eq!(fixture.saved()["t"]["settingsConfirmed"], false);
    assert!(fixture.saved()["t"].get("pendingRuntimeMode").is_none());

    ok(adapter.send_message(fixture.sending("t", "m-2", Some("approval-required"))).await, "send after confirmation");
    finish_turn(&fixture, &adapter, "t", "m-2", "Reply two").await;

    // 5. Unconfirmed close outcome (success: false) also fails closed and stops the running process.
    fixture.script(json!({ "closeResult": { "success": false, "outcome": "stillResident" } }));
    assert_refused(
        adapter.configure_thread("t".into(), None, Some("auto".into()), None, None).await,
        grok::CLOSE_UNCONFIRMED,
        "grok::CLOSE_UNCONFIRMED",
    );
    assert!(process_of(&adapter, "t").await.is_none());
    assert_eq!(fixture.saved()["t"]["pendingRuntimeMode"], "auto");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn a_send_fails_closed_when_grok_does_not_confirm_mode_model_effort_or_load() {
    // 1. session/new reports a wider permission mode than requested.
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    fixture.script(json!({ "reportedPermissionMode": "bypassPermissions" }));
    assert_refused(
        adapter.send_message(fixture.sending("t", "m-1", Some("approval-required"))).await,
        grok::MODE_UNCONFIRMED,
        "grok::MODE_UNCONFIRMED",
    );
    assert!(!fixture.frames().iter().any(method("session/prompt")), "prompt sent on unconfirmed mode");
    assert!(adapter.shared.records.lock().unwrap().is_empty());
    assert!(process_of(&adapter, "t").await.is_none());

    // 2. session/set_model echoes the wrong model.
    fixture.script(json!({ "wrongSetModel": "other-model" }));
    assert_refused(
        adapter.send_message(fixture.sending("t", "m-1", Some("approval-required"))).await,
        grok::MODEL_UNCONFIRMED,
        "grok::MODEL_UNCONFIRMED",
    );
    assert!(!fixture.frames().iter().any(method("session/prompt")), "prompt sent on unconfirmed model");
    assert!(adapter.shared.records.lock().unwrap().is_empty());

    // 3. Effort requested, no model_changed notification, and session/load reports a different effort.
    fixture.script(json!({ "modelNotificationAfterResponse": true }));
    let mut with_effort = fixture.sending("t", "m-1", Some("approval-required"));
    with_effort.reasoning_effort = Some("low".into());
    assert_refused(adapter.send_message(with_effort).await, grok::EFFORT_UNCONFIRMED, "grok::EFFORT_UNCONFIRMED");
    assert!(!fixture.frames().iter().any(method("session/prompt")), "prompt sent on unconfirmed effort");
    assert!(adapter.shared.records.lock().unwrap().is_empty());

    // 4. Resume when session/load is rejected: must fail closed and never swallow the load error.
    fixture.script(json!({}));
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("approval-required"))).await, "clean start");
    finish_turn(&fixture, &adapter, "t", "m-1", "Done").await;
    ok(adapter.disconnect().await, "disconnect");
    let (resumed, _events) = fixture.adapter().await;
    fixture.script(json!({ "rejectLoad": true }));
    let prompts_before = fixture.frames().iter().filter(|f| method("session/prompt")(f)).count();
    assert_refused(
        resumed.send_message(fixture.sending("t", "m-2", Some("approval-required"))).await,
        grok::SESSION_NOT_OPENED,
        "grok::SESSION_NOT_OPENED",
    );
    assert_eq!(fixture.frames().iter().filter(|f| method("session/prompt")(f)).count(), prompts_before);
    assert!(process_of(&resumed, "t").await.is_none());
    let _ = resumed.disconnect().await;
}

#[tokio::test]
async fn a_grok_process_that_changes_its_own_mode_stops_clears_cards_and_recovers_on_next_send() {
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("approval-required"))).await, "the send");
    prompt_taken(&fixture, "m-1").await;
    let sid = session_of(&adapter, "t");
    let first_proc = process_of(&adapter, "t").await.unwrap();
    fixture.control(&sid, json!({ "type": "permission", "text": "Run it?" }));
    eventually(|| adapter.shared.has_request("t"), "permission request never arrived").await;

    // Grok announces a mode wider than the confirmed Ask mode.
    fixture.control(
        &sid,
        json!({
            "type": "raw-burst",
            "frames": [{
                "method": "session/update",
                "params": {
                    "sessionId": sid,
                    "update": { "sessionUpdate": "current_mode_update", "currentModeId": "bypassPermissions" }
                }
            }]
        }),
    );
    eventually(
        || first_proc.grok.as_deref().is_some_and(|s| s.changed_mode.load(Ordering::SeqCst)) && !adapter.shared.turn_or_request("t"),
        "process that changed its own mode did not stop and settle the thread",
    )
    .await;
    assert!(take_card_cleared(&mut events, "t"), "pending card was not cleared when Grok changed mode");

    // Queuing a prompt on the stopped process fails with MODE_CHANGED.
    assert_refused(
        adapter.dispatch_prompt(&first_proc, &fixture.sending("t", "m-bad", Some("approval-required")), &sid, Instant::now()),
        grok::MODE_CHANGED,
        "grok::MODE_CHANGED",
    );

    // Next send starts a fresh process and reloads in approval-required.
    let before = fixture.frames().len();
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("approval-required"))).await, "recovery send");
    let second_proc = process_of(&adapter, "t").await.unwrap();
    assert!(!Arc::ptr_eq(&first_proc, &second_proc), "reused the process that changed its own mode");
    let load = fixture.frames().into_iter().skip(before).find(method("session/load")).expect("no session/load");
    assert_eq!(load["params"]["_meta"], grok::Mode::Ask.policy_meta());
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn a_send_runs_in_the_narrower_of_shown_and_saved_modes() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;

    // 1. Saved record is approval-required, send shows full-access -> must run in approval-required.
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "start t");
    finish_turn(&fixture, &adapter, "t", "m-1", "Done").await;
    ok(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "narrow t");
    let sid_t = session_of(&adapter, "t");
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("full-access"))).await, "send t with wider shown");
    finish_turn(&fixture, &adapter, "t", "m-2", "Done two").await;
    assert_eq!(fixture.effective_mode(&sid_t).as_deref(), Some("default"), "ran wider than saved record");
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");

    // 2. Running process is full-access, send shows approval-required -> must replace process and load in approval-required.
    ok(adapter.send_message(fixture.sending("u", "m-3", Some("full-access"))).await, "start u");
    finish_turn(&fixture, &adapter, "u", "m-3", "Done u").await;
    let sid_u = session_of(&adapter, "u");
    let full_proc = process_of(&adapter, "u").await.unwrap();
    ok(adapter.send_message(fixture.sending("u", "m-4", Some("approval-required"))).await, "send u with narrower shown");
    finish_turn(&fixture, &adapter, "u", "m-4", "Done u two").await;
    assert!(!Arc::ptr_eq(&full_proc, &process_of(&adapter, "u").await.unwrap()), "reused Full access process");
    assert_eq!(fixture.effective_mode(&sid_u).as_deref(), Some("default"), "did not narrow to shown mode");
    assert_eq!(fixture.saved()["u"]["runtimeMode"], "approval-required");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn rollback_safe_store_fields_and_unsaveable_store_fail_closed() {
    let fixture = Fixture::new();
    let waiting = json!({
        "projectId": "project-1",
        "cwd": fixture.folder(),
        "title": "Named in Node",
        "createdAt": "2026-11-30T09:00:00.000Z",
        "modelId": "fixture-model",
        "runtimeMode": "full-access",
        "settingsConfirmed": false,
        "origins": [],
        "answeredRequestIds": ["r-0"]
    });
    fs::write(fixture.records(), json!({ "t": waiting }).to_string()).unwrap();
    let (adapter, _events) = fixture.adapter().await;

    // Starting over a Node waiting record preserves its fields and writes the narrower running mode.
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("approval-required"))).await, "start over node record");
    finish_turn(&fixture, &adapter, "t", "m-1", "Done").await;
    let saved = fixture.saved();
    assert_eq!(saved["t"]["title"], "Named in Node");
    assert_eq!(saved["t"]["answeredRequestIds"], json!(["r-0"]));
    assert_eq!(saved["t"]["runtimeMode"], "approval-required");
    assert_eq!(saved["t"]["settingsConfirmed"], false);

    // Unsaveable store during configure_thread refuses cleanly without closing or mutating in memory.
    let running = process_of(&adapter, "t").await.unwrap();
    fs::write(fixture.records(), "{ not json").unwrap();
    let closes_before = fixture.frames().iter().filter(|f| method("_x.ai/session/close")(f)).count();
    assert_refused(
        adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await,
        SETTINGS_NOT_SAVED,
        "SETTINGS_NOT_SAVED",
    );
    assert_eq!(fixture.frames().iter().filter(|f| method("_x.ai/session/close")(f)).count(), closes_before);
    assert_eq!(adapter.shared.records.lock().unwrap()["t"].grok_mode, Some(grok::Mode::Ask));
    assert_eq!(adapter.shared.records.lock().unwrap()["t"].grok_pending_mode, None);
    assert!(Arc::ptr_eq(&running, &process_of(&adapter, "t").await.unwrap()));
    assert_eq!(fs::read_to_string(fixture.records()).unwrap(), "{ not json");

    // First send when store is unwriteable sends nothing and keeps no record or process.
    assert_refused(
        adapter.send_message(fixture.sending("u", "m-2", Some("full-access"))).await,
        grok::THREAD_NOT_SAVED,
        "grok::THREAD_NOT_SAVED",
    );
    assert!(!adapter.shared.records.lock().unwrap().contains_key("u"));
    assert!(process_of(&adapter, "u").await.is_none());
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn a_disconnect_during_start_or_before_send_starts_nothing_and_clears_cards() {
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter().await;

    // 1. Disconnect while a send is starting stops the new process and sends nothing.
    fixture.script(json!({ "holdInitialize": true }));
    let starts = fixture.frames().iter().filter(|frame| method("initialize")(frame)).count();
    let sending = tokio::spawn({
        let adapter = Arc::clone(&adapter);
        let request = fixture.sending("t", "m-1", Some("full-access"));
        async move { adapter.send_message(request).await }
    });
    eventually(|| fixture.frames().iter().filter(|frame| method("initialize")(frame)).count() > starts, "start never began").await;
    ok(adapter.disconnect().await, "disconnecting");
    fs::write(fixture.data().join("release-initialize"), "").unwrap();
    assert_refused(sending.await.unwrap(), grok::CONNECTION_CHANGED, "grok::CONNECTION_CHANGED");
    assert!(adapter.thread_procs.lock().await.is_empty());
    assert!(!fixture.frames().iter().any(method("session/new")));

    // 2. Send while disconnected starts nothing.
    let procs_before = fixture.frames().iter().filter(|frame| method("fixture/process")(frame)).count();
    assert_refused(adapter.send_message(fixture.sending("t", "m-1", None)).await, grok::CONNECT_FIRST, "grok::CONNECT_FIRST");
    assert_eq!(fixture.frames().iter().filter(|frame| method("fixture/process")(frame)).count(), procs_before);

    // 3. Process exit clears pending cards and lets the thread change modes.
    let (adapter2, mut events2) = fixture.adapter().await;
    ok(adapter2.send_message(fixture.sending("t", "m-2", Some("full-access"))).await, "send 2");
    prompt_taken(&fixture, "m-2").await;
    fixture.control(&session_of(&adapter2, "t"), json!({ "type": "permission", "text": "Run it?" }));
    eventually(|| adapter2.shared.has_request("t"), "permission card never opened").await;
    let exited = process_of(&adapter2, "t").await.unwrap();
    exited.child.lock().unwrap().as_mut().unwrap().start_kill().unwrap();
    eventually(|| !adapter2.shared.turn_or_request("t"), "exited process card or turn remained").await;
    assert!(take_card_cleared(&mut events2, "t"), "card was not cleared on process exit");
    ok(adapter2.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "narrow after exit");

    // 4. Disconnect clears pending cards before returning.
    ok(adapter2.send_message(fixture.sending("t", "m-3", Some("approval-required"))).await, "send 3");
    prompt_taken(&fixture, "m-3").await;
    fixture.control(&session_of(&adapter2, "t"), json!({ "type": "permission", "text": "Run again?" }));
    eventually(|| adapter2.shared.has_request("t"), "second permission card never opened").await;
    let _ = events.try_recv();
    ok(adapter2.disconnect().await, "disconnect 2");
    assert!(!adapter2.shared.has_request("t"), "card remained after disconnect");
    assert!(take_card_cleared(&mut events2, "t"), "card was not cleared on disconnect");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mode_drift_before_or_right_after_session_load_reply_fails_closed_before_any_prompt() {
    // Run `driftAfterLoad` across multiple iterations on a multi-thread runtime without any extra
    // post-load RPCs, including a reply padded near/past the 8 KiB BufReader boundary so a
    // `current_mode_update` arriving in the same stdout burst (even split across buffer reads)
    // is proved to fail closed deterministically (`SBB-2987-L2`).
    let padded_catalog = json!({
        "currentModelId": "fixture-model",
        "availableModels": [{
            "modelId": "fixture-model",
            "name": format!("Fixture Grok {}", "x".repeat(8120)),
            "_meta": { "supportsReasoningEffort": true, "reasoningEffort": "high", "reasoningEfforts": [{ "id": "high" }] }
        }]
    });
    for (knob, runs, pad) in [
        ("driftBeforeLoad", 2usize, false),
        ("driftAfterLoad", 10usize, false),
        ("driftAfterLoad", 5usize, true),
    ] {
        for run in 0..runs {
            let fixture = Fixture::new();
            let (adapter, _events) = fixture.adapter().await;
            ok(adapter.send_message(fixture.sending("t", "m-1", Some("approval-required"))).await, "initial send");
            finish_turn(&fixture, &adapter, "t", "m-1", "Done").await;
            ok(adapter.disconnect().await, "disconnect");

            let (resumed, _events) = fixture.adapter().await;
            let mut script = json!({ knob: "bypassPermissions" });
            if pad {
                script["catalog"] = padded_catalog.clone();
            }
            fixture.script(script);
            let prompts_before = fixture.frames().iter().filter(|f| method("session/prompt")(f)).count();
            let result = resumed.send_message(fixture.sending("t", "m-2", Some("approval-required"))).await;
            assert_refused(result, grok::MODE_CHANGED, &format!("{knob} pad={pad} run {run}"));
            assert_eq!(
                fixture.frames().iter().filter(|f| method("session/prompt")(f)).count(),
                prompts_before,
                "{knob} pad={pad} run {run} let a prompt through after mode drift"
            );
            assert!(process_of(&resumed, "t").await.is_none(), "{knob} pad={pad} run {run} kept the drifted process");
            let _ = resumed.disconnect().await;
        }
    }
}

#[tokio::test]
async fn a_sessionless_node_record_narrows_a_wider_workspace_mode_to_ask() {
    // A sessionless Node record in `grok-threads.json` (no `grokSessionId` yet) with explicit Ask
    // or an absent `runtimeMode` (Node's Ask default) must narrow a workspace showing Full access
    // down to Ask rather than widening it on first send.
    for (label, saved_entry) in [
        (
            "explicit-ask",
            json!({
                "projectId": "project-1",
                "cwd": "/tmp",
                "title": "Node Ask",
                "modelId": "fixture-model",
                "settingsConfirmed": false,
                "createdAt": "2026-12-01T00:00:00.000Z",
                "origins": [],
                "runtimeMode": "approval-required"
            }),
        ),
        (
            "absent-mode",
            json!({
                "projectId": "project-1",
                "cwd": "/tmp",
                "title": "Node Default Ask",
                "modelId": "fixture-model",
                "settingsConfirmed": false,
                "createdAt": "2026-12-01T00:00:00.000Z",
                "origins": []
            }),
        ),
    ] {
        let fixture = Fixture::new();
        fs::write(fixture.records(), json!({ "t": saved_entry }).to_string()).unwrap();
        let (adapter, _events) = fixture.adapter().await;
        ok(
            adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await,
            &format!("{label} first send"),
        );
        finish_turn(&fixture, &adapter, "t", "m-1", "Done").await;
        let sid = session_of(&adapter, "t");
        assert_eq!(fixture.effective_mode(&sid).as_deref(), Some("default"), "{label} widened past saved Ask");
        assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required", "{label} saved wrong mode");
        assert!(fixture.violations().is_empty(), "{label} violations: {}", fixture.violations());
        ok(adapter.disconnect().await, "disconnect");
    }

    // A sessionless Node record carrying `pendingRuntimeMode` must also fail closed.
    let fixture = Fixture::new();
    fs::write(
        fixture.records(),
        json!({
            "t": {
                "projectId": "project-1",
                "cwd": "/tmp",
                "title": "Node Pending",
                "modelId": "fixture-model",
                "settingsConfirmed": false,
                "createdAt": "2026-12-01T00:00:00.000Z",
                "origins": [],
                "pendingRuntimeMode": "approval-required"
            }
        })
        .to_string(),
    )
    .unwrap();
    let (adapter, _events) = fixture.adapter().await;
    assert_refused(
        adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await,
        grok::PENDING_MODE_UNCONFIRMED,
        "sessionless pendingRuntimeMode",
    );
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn configure_preserves_settings_confirmed_only_when_reload_matches_model_and_effort() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "start t");
    finish_turn(&fixture, &adapter, "t", "m-1", "Done").await;
    let sid = session_of(&adapter, "t");
    ok(adapter.disconnect().await, "disconnect");

    // Simulate a Node-confirmed record whose model matches the fixture catalog (`fixture-model`).
    let mut store = fixture.saved();
    store["t"]["settingsConfirmed"] = json!(true);
    fs::write(fixture.records(), store.to_string()).unwrap();

    let (adapter2, _events) = fixture.adapter().await;
    ok(adapter2.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "narrow matching model");
    assert_eq!(fixture.effective_mode(&sid).as_deref(), Some("default"));
    assert_eq!(fixture.saved()["t"]["settingsConfirmed"], true);
    ok(adapter2.disconnect().await, "disconnect 2");

    // If the record's model differs from what Grok reports on reload, settingsConfirmed must become false.
    let mut mismatched = fixture.saved();
    mismatched["t"]["modelId"] = json!("other-model");
    mismatched["t"]["settingsConfirmed"] = json!(true);
    fs::write(fixture.records(), mismatched.to_string()).unwrap();

    let (adapter3, _events) = fixture.adapter().await;
    ok(adapter3.configure_thread("t".into(), None, Some("auto".into()), None, None).await, "narrow mismatched model");
    assert_eq!(fixture.effective_mode(&sid).as_deref(), Some("auto"));
    assert_eq!(fixture.saved()["t"]["settingsConfirmed"], false, "falsely confirmed a mismatched model");
    let _ = adapter3.disconnect().await;
}
