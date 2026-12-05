//! An Antigravity thread on this host runs no wider than the permission mode it shows (#2973, ADR-0212), driven
//! against `tests/fixtures/fakeAntigravityAgent.mjs` as Node's own Antigravity tests drive it. A failure prints
//! methods and modes, never what a prompt or Antigravity said.

use super::*;

const FAKE_ANTIGRAVITY: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeAntigravityAgent.mjs");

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
        self.data().join("antigravity-threads.json")
    }

    fn script(&self, script: Value) {
        fs::write(self.data().join("script.json"), script.to_string()).unwrap();
    }

    async fn adapter(&self) -> (Arc<AcpAdapter>, mpsc::UnboundedReceiver<ProviderEvent>) {
        let mut config = AcpAdapterConfig::fake(AcpFlavor::Antigravity, self.data(), FAKE_ANTIGRAVITY.into());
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

    fn mode_changes(&self) -> Vec<(String, String)> {
        self.frames()
            .into_iter()
            .filter_map(|frame| match frame["method"].as_str() {
                Some("session/set_config_option") if frame["params"]["configId"] == "mode" => {
                    Some(("set_config_option".to_string(), frame["params"]["value"].as_str()?.to_string()))
                }
                Some("session/set_mode") => {
                    Some(("set_mode".to_string(), frame["params"]["modeId"].as_str()?.to_string()))
                }
                _ => None,
            })
            .collect()
    }

    fn replies(&self) -> Vec<Value> {
        self.frames()
            .into_iter()
            .filter(|frame| frame.get("method").is_none() && frame.get("result").is_some())
            .map(|frame| frame["result"].clone())
            .collect()
    }

    fn saved(&self) -> Value {
        fs::read_to_string(self.records())
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or(Value::Null)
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
            model_id: Some(public_provider_entity_id("antigravity", "model", "gemini-3.8-flash")),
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

fn pending_count(adapter: &AcpAdapter, thread: &str) -> usize {
    adapter
        .shared
        .pending_requests
        .lock()
        .unwrap()
        .values()
        .filter(|request| request.sotto_thread_id == thread)
        .count()
}

fn first_pending_id(adapter: &AcpAdapter, thread: &str) -> String {
    adapter
        .shared
        .pending_requests
        .lock()
        .unwrap()
        .iter()
        .find(|(_, request)| request.sotto_thread_id == thread)
        .map(|(id, _)| id.clone())
        .expect("no pending request for thread")
}

async fn prompt_taken(fixture: &Fixture, message: &str) {
    let words = format!("Words of {message}");
    let taken = |frame: &Value| frame["method"] == "session/prompt" && frame["params"]["prompt"][0]["text"] == words.as_str();
    eventually(|| fixture.frames().iter().any(taken), "the prompt never reached Antigravity").await;
}

async fn finish_turn(fixture: &Fixture, adapter: &AcpAdapter, thread: &str, message: &str, text: &str) {
    prompt_taken(fixture, message).await;
    fixture.control(&session_of(adapter, thread), json!({ "type": "complete", "text": text }));
    eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key(thread), "the turn did not end").await;
}

#[tokio::test]
async fn connecting_offers_gemini_models_and_auto_only_when_offered() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    let models = adapter.models();
    let ids: Vec<String> = models.iter().map(|m| raw_model_id(&m.id)).collect();
    assert_eq!(ids, ["gemini-3.8-flash", "gemini-4-carbon"], "partner models must be filtered out");
    assert_eq!(models[0].reasoning_efforts.as_deref(), Some(&["low".into(), "medium".into(), "high".into()][..]));
    assert_eq!(models[1].reasoning_efforts.as_deref(), Some(&["low".into(), "high".into()][..]));
    for model in &models {
        assert_eq!(model.runtime_modes.as_deref(), Some(&antigravity::Mode::offered(true)[..]));
    }
    // Non-Gemini model sends are refused under Google's terms (ADR-0212).
    let mut partner = fixture.sending("partner", "m-1", Some("approval-required"));
    partner.model_id = Some(public_provider_entity_id("antigravity", "model", "claude-sonnet-5-5"));
    assert_refused(adapter.send_message(partner).await, antigravity::GEMINI_ONLY, "antigravity::GEMINI_ONLY");
    let _ = adapter.disconnect().await;

    let no_auto = Fixture::new();
    no_auto.script(json!({ "noAuto": true }));
    let (adapter, _events) = no_auto.adapter().await;
    for model in adapter.models() {
        assert_eq!(model.runtime_modes.as_deref(), Some(&antigravity::Mode::offered(false)[..]));
    }
    assert_refused(
        adapter.configure_thread("t".into(), None, Some("auto".into()), None, None).await,
        antigravity::MODE_NOT_SUPPORTED,
        "antigravity::MODE_NOT_SUPPORTED",
    );
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn before_every_prompt_sets_matching_session_mode_and_restores_external_drift() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;

    // Auto puts `agy` into its own `auto` mode before the first prompt.
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("auto"))).await, "auto send");
    assert_eq!(fixture.mode_changes(), [("set_config_option".into(), "auto".into())]);
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "auto");
    finish_turn(&fixture, &adapter, "t", "m-1", "One").await;

    // Narrowing to Ask puts `agy` back into `default`.
    ok(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "narrow to ask");
    assert_eq!(
        fixture.mode_changes(),
        [("set_config_option".into(), "auto".into()), ("set_config_option".into(), "default".into())]
    );

    // If `agy` drifts to `auto` via `current_mode_update`, Sotto puts it back in `default` before the next prompt.
    let session = session_of(&adapter, "t");
    fixture.control(&session, json!({ "type": "mode-update", "mode": "auto" }));
    eventually(
        || {
            let procs = adapter.thread_procs.try_lock().ok();
            procs.and_then(|map| map.get("t").cloned()).is_some_and(|proc| {
                proc.session_state.lock().unwrap().get(&session).and_then(|s| s.mode.clone()).as_deref() == Some("auto")
            })
        },
        "current_mode_update never reached adapter",
    )
    .await;
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("approval-required"))).await, "second send");
    finish_turn(&fixture, &adapter, "t", "m-2", "Two").await;
    assert_eq!(
        fixture.mode_changes(),
        [
            ("set_config_option".into(), "auto".into()),
            ("set_config_option".into(), "default".into()),
            ("set_config_option".into(), "default".into()),
        ]
    );
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;

    // Legacy `modes` path uses `session/set_mode`.
    let legacy = Fixture::new();
    legacy.script(json!({ "legacyModes": true }));
    let (adapter, _events) = legacy.adapter().await;
    ok(adapter.send_message(legacy.sending("t", "m-1", Some("auto"))).await, "legacy auto send");
    finish_turn(&legacy, &adapter, "t", "m-1", "Legacy").await;
    assert_eq!(legacy.mode_changes(), [("set_mode".into(), "auto".into())]);
    assert_eq!(legacy.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn fails_closed_when_antigravity_refuses_or_does_not_confirm_mode() {
    // 1. `agy` starts in `auto` and rejects `session/set_config_option` -> fails closed, sends no prompt.
    let refused_fix = Fixture::new();
    let (adapter, _events) = refused_fix.adapter().await;
    refused_fix.script(json!({ "startMode": "auto", "rejectSettings": true }));
    assert_refused(
        adapter.send_message(refused_fix.sending("t", "m-1", Some("approval-required"))).await,
        antigravity::SEND_REFUSED,
        "antigravity::SEND_REFUSED",
    );
    assert!(refused_fix.frames().iter().all(|f| f["method"] != "session/prompt"), "prompt sent after mode refusal");
    assert_eq!(refused_fix.saved(), Value::Null, "provisional record leaked on disk");
    let _ = adapter.disconnect().await;

    // 2. `agy` returns Ok to `session/set_config_option` without changing mode -> fails closed (`MODE_UNCONFIRMED`).
    let unconfirmed_fix = Fixture::new();
    let (adapter, _events) = unconfirmed_fix.adapter().await;
    unconfirmed_fix.script(json!({ "startMode": "auto", "ignoreMode": true }));
    assert_refused(
        adapter.send_message(unconfirmed_fix.sending("t", "m-1", Some("approval-required"))).await,
        antigravity::MODE_UNCONFIRMED,
        "antigravity::MODE_UNCONFIRMED",
    );
    assert!(unconfirmed_fix.frames().iter().all(|f| f["method"] != "session/prompt"), "prompt sent without mode confirmation");
    assert_eq!(unconfirmed_fix.saved(), Value::Null);
    let _ = adapter.disconnect().await;

    // 3. `agy` omits `mode` entirely -> fails closed, sends no prompt.
    let omitted_fix = Fixture::new();
    let (adapter, _events) = omitted_fix.adapter().await;
    omitted_fix.script(json!({ "omitMode": true }));
    assert_refused(
        adapter.send_message(omitted_fix.sending("t", "m-1", Some("approval-required"))).await,
        antigravity::SEND_REFUSED,
        "antigravity::SEND_REFUSED",
    );
    assert!(omitted_fix.frames().iter().all(|f| f["method"] != "session/prompt"), "prompt sent when mode was omitted");
    let _ = adapter.disconnect().await;

    // 4. `session/resume` failure fails closed instead of silently proceeding.
    let resume_fix = Fixture::new();
    let (adapter, _events) = resume_fix.adapter().await;
    ok(adapter.send_message(resume_fix.sending("t", "m-1", Some("approval-required"))).await, "first send");
    finish_turn(&resume_fix, &adapter, "t", "m-1", "One").await;
    let _ = adapter.disconnect().await;
    let (events, _rx) = mpsc::unbounded_channel();
    ok(adapter.connect(events).await, "reconnect");
    resume_fix.script(json!({ "rejectResume": true }));
    let before_prompts = resume_fix.frames().iter().filter(|f| f["method"] == "session/prompt").count();
    assert_refused(
        adapter.send_message(resume_fix.sending("t", "m-2", Some("approval-required"))).await,
        antigravity::SESSION_NOT_OPENED,
        "antigravity::SESSION_NOT_OPENED",
    );
    let after_prompts = resume_fix.frames().iter().filter(|f| f["method"] == "session/prompt").count();
    assert_eq!(after_prompts, before_prompts, "prompt sent after failed session/resume");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn full_access_allows_permissions_once_and_never_questions_or_always_only() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "full-access send");
    prompt_taken(&fixture, "m-1").await;
    let session = session_of(&adapter, "t");

    // Execute and edit permissions are both allowed once automatically without opening cards.
    fixture.control(&session, json!({ "type": "permission", "text": "npm test" }));
    eventually(|| fixture.replies().len() == 1, "execute permission was not auto-allowed").await;
    fixture.control(&session, json!({ "type": "edit-permission", "kind": "edit" }));
    eventually(|| fixture.replies().len() == 2, "edit permission was not auto-allowed").await;
    assert_eq!(
        fixture.replies(),
        [
            json!({ "outcome": { "outcome": "selected", "optionId": "allow-once" } }),
            json!({ "outcome": { "outcome": "selected", "optionId": "allow-once" } }),
        ]
    );
    assert_eq!(pending_count(&adapter, "t"), 0);

    // An `interaction_` question STILL goes to the user on Full access.
    fixture.control(&session, json!({ "type": "question", "text": "Blue or Red?" }));
    eventually(|| pending_count(&adapter, "t") == 1, "question did not open a card").await;
    let q_id = first_pending_id(&adapter, "t");
    ok(
        adapter
            .answer_request(AnswerRequestInput {
                thread_id: "t".into(),
                request_id: q_id,
                answer: "Red".into(),
                approved: None,
                permission_choice: None,
                question_answers: None,
                skipped: None,
            })
            .await,
        "answer question",
    );
    eventually(|| fixture.replies().len() == 3, "question answer never reached fake").await;

    // An `elicitation/create` form STILL goes to the user on Full access.
    fixture.control(
        &session,
        json!({ "type": "ask-question", "questions": [{ "question": "Tea or coffee?", "options": ["Tea", "Coffee"] }] }),
    );
    eventually(|| pending_count(&adapter, "t") == 1, "elicitation form did not open a card").await;
    let form_id = first_pending_id(&adapter, "t");
    ok(
        adapter
            .answer_request(AnswerRequestInput {
                thread_id: "t".into(),
                request_id: form_id,
                answer: "1".into(),
                approved: Some(true),
                permission_choice: None,
                question_answers: None,
                skipped: None,
            })
            .await,
        "answer form",
    );
    eventually(|| fixture.replies().len() == 4, "form answer never reached fake").await;

    // An always-only permission (no `allow_once`) is NEVER auto-allowed and cannot be approved via allow_always.
    fixture.control(&session, json!({ "type": "permission-always-only", "text": "rm -rf /tmp/x" }));
    eventually(|| pending_count(&adapter, "t") == 1, "always-only permission did not open a card").await;
    let always_id = first_pending_id(&adapter, "t");
    assert_refused(
        adapter
            .answer_request(AnswerRequestInput {
                thread_id: "t".into(),
                request_id: always_id.clone(),
                answer: String::new(),
                approved: Some(true),
                permission_choice: None,
                question_answers: None,
                skipped: None,
            })
            .await,
        antigravity::ALLOW_ONCE_UNOFFERED,
        "antigravity::ALLOW_ONCE_UNOFFERED",
    );
    // An unoffered or contradictory `permissionChoice` (e.g. `allow` when only `allow-once` is offered, or
    // `allow-once` with `approved: false`, or `remember-this`) is rejected and leaves the card open.
    assert_refused(
        adapter
            .answer_request(AnswerRequestInput {
                thread_id: "t".into(),
                request_id: always_id.clone(),
                answer: String::new(),
                approved: Some(false),
                permission_choice: Some("allow".into()),
                question_answers: None,
                skipped: None,
            })
            .await,
        antigravity::ALLOW_ONCE_UNOFFERED,
        "antigravity::ALLOW_ONCE_UNOFFERED",
    );
    assert_refused(
        adapter
            .answer_request(AnswerRequestInput {
                thread_id: "t".into(),
                request_id: always_id.clone(),
                answer: String::new(),
                approved: Some(true),
                permission_choice: Some("remember-this".into()),
                question_answers: None,
                skipped: None,
            })
            .await,
        antigravity::ALLOW_ONCE_UNOFFERED,
        "antigravity::ALLOW_ONCE_UNOFFERED",
    );
    assert_eq!(pending_count(&adapter, "t"), 1, "refused approval cleared the waiting card");
    ok(
        adapter
            .answer_request(AnswerRequestInput {
                thread_id: "t".into(),
                request_id: always_id,
                answer: String::new(),
                approved: Some(false),
                permission_choice: None,
                question_answers: None,
                skipped: None,
            })
            .await,
        "reject always-only",
    );
    eventually(|| fixture.replies().len() == 5, "rejection never reached fake").await;
    assert_eq!(fixture.replies()[4], json!({ "outcome": { "outcome": "selected", "optionId": "reject-once" } }));
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn allow_edits_allows_file_edits_once_and_asks_user_for_commands() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("auto-accept-edits"))).await, "allow-edits send");
    prompt_taken(&fixture, "m-1").await;
    let session = session_of(&adapter, "t");

    for (expected, kind) in ["edit", "delete", "move"].into_iter().enumerate() {
        fixture.control(&session, json!({ "type": "edit-permission", "kind": kind }));
        eventually(|| fixture.replies().len() == expected + 1, kind).await;
        assert_eq!(
            fixture.replies()[expected],
            json!({ "outcome": { "outcome": "selected", "optionId": "allow-once" } }),
            "{kind}"
        );
    }
    assert_eq!(pending_count(&adapter, "t"), 0);

    // Command execution and MCP (`kind: "other"`) still go to the user.
    fixture.control(&session, json!({ "type": "permission", "text": "cargo test" }));
    eventually(|| pending_count(&adapter, "t") == 1, "command permission did not open a card").await;
    fixture.control(&session, json!({ "type": "mcp-permission", "tool": "mcp_demo_run" }));
    eventually(|| pending_count(&adapter, "t") == 2, "mcp permission did not open a card").await;
    assert_eq!(fixture.replies().len(), 3, "non-edit permission was auto-answered");
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn ask_and_auto_leave_every_permission_request_to_the_user() {
    for mode in ["approval-required", "auto"] {
        let fixture = Fixture::new();
        let (adapter, _events) = fixture.adapter().await;
        ok(adapter.send_message(fixture.sending("t", "m-1", Some(mode))).await, mode);
        prompt_taken(&fixture, "m-1").await;
        let expected_modes: Vec<(String, String)> = if mode == "auto" {
            vec![("set_config_option".into(), "auto".into())]
        } else {
            vec![("set_config_option".into(), "default".into())]
        };
        assert_eq!(fixture.mode_changes(), expected_modes, "{mode} did not apply expected session mode");
        let session = session_of(&adapter, "t");

        fixture.control(&session, json!({ "type": "edit-permission", "kind": "edit" }));
        eventually(|| pending_count(&adapter, "t") == 1, "edit did not ask user").await;
        fixture.control(&session, json!({ "type": "permission", "text": "ls" }));
        eventually(|| pending_count(&adapter, "t") == 2, "execute did not ask user").await;
        assert!(fixture.replies().is_empty(), "{mode} auto-answered a permission");
        assert_eq!(fixture.violations(), "");
        let _ = adapter.disconnect().await;
    }
}

#[tokio::test]
async fn mid_turn_mode_change_delivers_at_once_and_stops_turn_if_refused() {
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter().await;

    // 1. Turn starts in `auto`; mid-turn narrowing to `approval-required` delivers `default` at once while running.
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("auto"))).await, "auto send");
    prompt_taken(&fixture, "m-1").await;
    assert_eq!(fixture.mode_changes(), [("set_config_option".into(), "auto".into())]);
    ok(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "mid-turn narrow");
    assert_eq!(
        fixture.mode_changes(),
        [("set_config_option".into(), "auto".into()), ("set_config_option".into(), "default".into())]
    );
    assert!(adapter.shared.active_turns.lock().unwrap().contains_key("t"), "turn stopped when mode succeeded");

    // 2. Widen back to `auto` mid-turn, then script `rejectSettings: true` and narrow -> Antigravity refuses, so Sotto cancels the turn!
    ok(adapter.configure_thread("t".into(), None, Some("auto".into()), None, None).await, "mid-turn auto");
    fixture.script(json!({ "rejectSettings": true }));
    ok(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "refused mid-turn narrow");
    eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key("t"), "turn was not stopped after mode refusal").await;
    assert!(fixture.frames().iter().any(|f| f["method"] == "session/cancel"), "session/cancel was not sent");
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");

    let mut completed_statuses = Vec::new();
    while let Ok(ev) = events.try_recv() {
        if let ProviderEvent::TurnCompleted { status, .. } = ev {
            completed_statuses.push(status);
        }
    }
    assert_eq!(completed_statuses, ["interrupted"]);

    // 3. Unconfirmed mode (`ignoreMode: true`) mid-turn ALSO stops the turn.
    fixture.script(json!({}));
    ok(adapter.configure_thread("t".into(), None, Some("auto".into()), None, None).await, "back to auto");
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("auto"))).await, "second auto send");
    prompt_taken(&fixture, "m-2").await;
    let cancels_before = fixture.frames().iter().filter(|f| f["method"] == "session/cancel").count();
    fixture.script(json!({ "ignoreMode": true }));
    ok(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "unconfirmed mid-turn narrow");
    eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key("t"), "turn was not stopped on unconfirmed mode").await;
    let cancels_after = fixture.frames().iter().filter(|f| f["method"] == "session/cancel").count();
    assert_eq!(cancels_after, cancels_before + 1);
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn widening_mid_turn_auto_answers_matching_waiting_permission_cards() {
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("approval-required"))).await, "ask send");
    prompt_taken(&fixture, "m-1").await;
    let session = session_of(&adapter, "t");

    // Raise an edit permission, an execute permission, and a question while in Ask.
    fixture.control(&session, json!({ "type": "edit-permission", "kind": "edit" }));
    eventually(|| pending_count(&adapter, "t") == 1, "edit card").await;
    fixture.control(&session, json!({ "type": "permission", "text": "npm test" }));
    eventually(|| pending_count(&adapter, "t") == 2, "execute card").await;
    fixture.control(&session, json!({ "type": "question", "text": "Pick one" }));
    eventually(|| pending_count(&adapter, "t") == 3, "question card").await;

    // Widening to Allow edits auto-answers ONLY the edit permission card.
    ok(adapter.configure_thread("t".into(), None, Some("auto-accept-edits".into()), None, None).await, "widen to allow-edits");
    eventually(|| fixture.replies().len() == 1, "edit card was not auto-answered on widen").await;
    assert_eq!(pending_count(&adapter, "t"), 2, "execute card or question was cleared under Allow edits");

    // Widening to Full access auto-answers the execute permission card, leaving the question open.
    ok(adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await, "widen to full-access");
    eventually(|| fixture.replies().len() == 2, "execute card was not auto-answered on widen").await;
    assert_eq!(pending_count(&adapter, "t"), 1, "question was auto-answered under Full access");

    let mut cleared = 0;
    while let Ok(ev) = events.try_recv() {
        if matches!(ev, ProviderEvent::RequestCleared { .. }) {
            cleared += 1;
        }
    }
    assert_eq!(cleared, 2);
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn send_runs_in_the_narrower_of_shown_and_saved_modes() {
    // 1. Saved = Ask, shown = Full -> runs in Ask (permission goes to user card, not auto-allowed).
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("approval-required"))).await, "first send");
    finish_turn(&fixture, &adapter, "t", "m-1", "One").await;
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("full-access"))).await, "send with wider shown");
    prompt_taken(&fixture, "m-2").await;
    let session = session_of(&adapter, "t");
    fixture.control(&session, json!({ "type": "permission", "text": "rm -rf build" }));
    eventually(|| pending_count(&adapter, "t") == 1, "ran wider than saved Ask").await;
    assert!(fixture.replies().is_empty());
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");
    let _ = adapter.disconnect().await;

    // 2. Saved = Full, shown = Ask -> runs in Ask (permission goes to user card, record narrowed to Ask).
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "full send");
    finish_turn(&fixture, &adapter, "t", "m-1", "One").await;
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("approval-required"))).await, "send with narrower shown");
    prompt_taken(&fixture, "m-2").await;
    let session = session_of(&adapter, "t");
    fixture.control(&session, json!({ "type": "permission", "text": "rm -rf build" }));
    eventually(|| pending_count(&adapter, "t") == 1, "ran wider than shown Ask").await;
    assert!(fixture.replies().is_empty());
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");
    let _ = adapter.disconnect().await;

    // 3. Saved = Auto, shown = AllowEdits -> runs in AllowEdits (`default` on `agy`, edits allowed, commands ask).
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("auto"))).await, "auto send");
    finish_turn(&fixture, &adapter, "t", "m-1", "One").await;
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("auto-accept-edits"))).await, "allow-edits send");
    prompt_taken(&fixture, "m-2").await;
    assert_eq!(
        fixture.mode_changes(),
        [("set_config_option".into(), "auto".into()), ("set_config_option".into(), "default".into())]
    );
    let session = session_of(&adapter, "t");
    fixture.control(&session, json!({ "type": "edit-permission", "kind": "edit" }));
    eventually(|| fixture.replies().len() == 1, "edit not allowed under narrower AllowEdits").await;
    fixture.control(&session, json!({ "type": "permission", "text": "npm test" }));
    eventually(|| pending_count(&adapter, "t") == 1, "command not asked under AllowEdits").await;
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "auto-accept-edits");
    let _ = adapter.disconnect().await;

    // 4. Saved record with no `runtimeMode` field (legacy) + shown = Full -> parsed as Ask, runs in Ask.
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "seed session");
    finish_turn(&fixture, &adapter, "t", "m-1", "Seed").await;
    let sid = session_of(&adapter, "t");
    let _ = adapter.disconnect().await;
    fs::write(
        fixture.records(),
        json!({ "t": { "antigravitySessionId": sid, "cwd": fixture.folder(), "modelId": "gemini-3.8-flash" } }).to_string(),
    )
    .unwrap();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("full-access"))).await, "send on legacy record");
    prompt_taken(&fixture, "m-2").await;
    fixture.control(&sid, json!({ "type": "permission", "text": "npm test" }));
    eventually(|| pending_count(&adapter, "t") == 1, "legacy no-mode record ran wider than Ask").await;
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");
    let _ = adapter.disconnect().await;

    // 5. Sessionless Node record on disk with `runtimeMode: "approval-required"` + shown = Full -> runs in Ask.
    let fixture = Fixture::new();
    fs::write(
        fixture.records(),
        json!({
            "t": {
                "projectId": "project-1",
                "cwd": fixture.folder(),
                "title": "Created in Node",
                "modelId": "gemini-3.8-flash",
                "runtimeMode": "approval-required",
                "createdAt": "2026-12-01T10:00:00.000Z"
            }
        })
        .to_string(),
    )
    .unwrap();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await, "send over sessionless Ask");
    prompt_taken(&fixture, "m-1").await;
    let sid = session_of(&adapter, "t");
    fixture.control(&sid, json!({ "type": "permission", "text": "npm test" }));
    eventually(|| pending_count(&adapter, "t") == 1, "sessionless Node Ask record ran wider than Ask").await;
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn unreadable_or_unsaved_state_fails_closed() {
    // 1. Unreadable `antigravity-threads.json` refuses send and configure until readable again.
    let fixture = Fixture::new();
    fs::create_dir_all(fixture.records()).unwrap();
    let (adapter, _events) = fixture.adapter().await;
    assert_refused(
        adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await,
        antigravity::STORE_UNREADABLE,
        "antigravity::STORE_UNREADABLE",
    );
    assert_refused(
        adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await,
        antigravity::STORE_UNREADABLE,
        "antigravity::STORE_UNREADABLE",
    );
    assert!(fixture.frames().iter().all(|f| f["method"] != "session/prompt"), "prompt sent while store unreadable");
    fs::remove_dir(fixture.records()).unwrap();
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("approval-required"))).await, "recovered send");
    finish_turn(&fixture, &adapter, "t", "m-2", "Ok").await;
    let _ = adapter.disconnect().await;

    // 2. Store becoming corrupt/unreadable AFTER an earlier successful Full send still fails closed on unchanged-mode sends.
    let corrupt_after = Fixture::new();
    let (adapter, _events) = corrupt_after.adapter().await;
    ok(adapter.send_message(corrupt_after.sending("t", "m-1", Some("full-access"))).await, "initial full send");
    finish_turn(&corrupt_after, &adapter, "t", "m-1", "One").await;
    fs::write(corrupt_after.records(), "{ corrupt json").unwrap();
    let before_prompts = corrupt_after.frames().iter().filter(|f| f["method"] == "session/prompt").count();
    assert_refused(
        adapter.send_message(corrupt_after.sending("t", "m-2", Some("full-access"))).await,
        antigravity::STORE_UNREADABLE,
        "antigravity::STORE_UNREADABLE",
    );
    assert_refused(
        adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await,
        antigravity::STORE_UNREADABLE,
        "antigravity::STORE_UNREADABLE",
    );
    let after_prompts = corrupt_after.frames().iter().filter(|f| f["method"] == "session/prompt").count();
    assert_eq!(after_prompts, before_prompts, "prompt sent after store became corrupt");
    let _ = adapter.disconnect().await;

    // 3. Oversized sessionId is refused before saving or sending.
    let long_fix = Fixture::new();
    let (adapter, _events) = long_fix.adapter().await;
    long_fix.script(json!({ "longSessionId": true }));
    assert_refused(
        adapter.send_message(long_fix.sending("t", "m-1", Some("approval-required"))).await,
        antigravity::SESSION_UNKEPT,
        "antigravity::SESSION_UNKEPT",
    );
    assert!(long_fix.frames().iter().all(|f| f["method"] != "session/prompt"));
    assert_eq!(long_fix.saved(), Value::Null);
    let _ = adapter.disconnect().await;

    // 3. Unwritable store fails closed on send and rolls back on configure (unix permissions).
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let ro_fix = Fixture::new();
        let (adapter, _events) = ro_fix.adapter().await;
        ok(adapter.send_message(ro_fix.sending("t", "m-1", Some("full-access"))).await, "seed");
        finish_turn(&ro_fix, &adapter, "t", "m-1", "Seed").await;

        fs::set_permissions(ro_fix.data(), fs::Permissions::from_mode(0o555)).unwrap();
        let writable_anyway = fs::write(ro_fix.data().join("probe"), "").is_ok();
        if !writable_anyway {
            let cfg_res = adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await;
            let send_new_res = adapter.send_message(ro_fix.sending("u", "m-2", Some("approval-required"))).await;
            fs::set_permissions(ro_fix.data(), fs::Permissions::from_mode(0o755)).unwrap();
            assert_refused(cfg_res, SETTINGS_NOT_SAVED, "SETTINGS_NOT_SAVED");
            assert_eq!(adapter.shared.records.lock().unwrap()["t"].antigravity_mode, Some(antigravity::Mode::Full));
            assert_refused(send_new_res, antigravity::THREAD_NOT_SAVED, "antigravity::THREAD_NOT_SAVED");
            assert!(!adapter.shared.records.lock().unwrap().contains_key("u"));
        } else {
            fs::set_permissions(ro_fix.data(), fs::Permissions::from_mode(0o755)).unwrap();
        }
        let _ = adapter.disconnect().await;
    }
}

#[tokio::test]
async fn pending_permission_cards_are_withdrawn_on_process_exit_and_host_disconnect() {
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter().await;

    // 1. Process exit withdraws pending permission cards and unjams the thread.
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("approval-required"))).await, "first send");
    prompt_taken(&fixture, "m-1").await;
    let session = session_of(&adapter, "t");
    fixture.control(&session, json!({ "type": "permission", "text": "npm test" }));
    eventually(|| pending_count(&adapter, "t") == 1, "permission card opened").await;
    let card_id = first_pending_id(&adapter, "t");

    fixture.control(&session, json!({ "type": "crash" }));
    eventually(|| pending_count(&adapter, "t") == 0, "card not withdrawn on process exit").await;
    eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key("t"), "turn not finished on process exit").await;
    let mut saw_clear = false;
    while let Ok(ev) = events.try_recv() {
        if matches!(ev, ProviderEvent::RequestCleared { ref request_id, .. } if request_id == &card_id) {
            saw_clear = true;
        }
    }
    assert!(saw_clear, "RequestCleared was not emitted on process exit");

    // Thread is unjammed and accepts a new send, resuming the session.
    ok(adapter.send_message(fixture.sending("t", "m-2", Some("approval-required"))).await, "send after crash");
    prompt_taken(&fixture, "m-2").await;
    fixture.control(&session, json!({ "type": "permission", "text": "cargo build" }));
    eventually(|| pending_count(&adapter, "t") == 1, "second permission card opened").await;
    let second_card = first_pending_id(&adapter, "t");

    // 2. Host disconnect withdraws pending cards immediately before disconnect returns.
    ok(adapter.disconnect().await, "disconnect");
    assert_eq!(pending_count(&adapter, "t"), 0, "card remained after disconnect");
    let mut saw_disconnect_clear = false;
    while let Ok(ev) = events.try_recv() {
        if matches!(ev, ProviderEvent::RequestCleared { ref request_id, .. } if request_id == &second_card) {
            saw_disconnect_clear = true;
        }
    }
    assert!(saw_disconnect_clear, "RequestCleared was not emitted on disconnect");

    // 3. Disconnect racing a starting process stops it cleanly and sends nothing.
    let race = Fixture::new();
    let (adapter, _events) = race.adapter().await;
    race.script(json!({ "holdInitialize": true }));
    let adapter_send = Arc::clone(&adapter);
    let req = race.sending("r", "m-1", Some("approval-required"));
    let send_task = tokio::spawn(async move { adapter_send.send_message(req).await });
    eventually(
        || race.frames().iter().filter(|f| f["method"] == "initialize").count() >= 2,
        "held initialize never reached fake",
    )
    .await;
    ok(adapter.disconnect().await, "disconnect during start");
    fs::write(race.data().join("release-initialize"), "go").unwrap();
    let result = send_task.await.unwrap();
    assert_refused(result, antigravity::CONNECTION_CHANGED, "antigravity::CONNECTION_CHANGED");
    assert!(race.frames().iter().all(|f| f["method"] != "session/prompt"));
}

#[tokio::test]
async fn failed_mode_switch_on_reused_process_drops_process_and_mid_turn_drift_stops_ask_turn() {
    // 1. A failed/unconfirmed mode switch on a reused process drops the process so the next send cannot
    // trust stale cached mode state.
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("auto"))).await, "initial auto send");
    finish_turn(&fixture, &adapter, "t", "m-1", "One").await;
    assert!(adapter.thread_procs.lock().await.get("t").is_some(), "reused proc missing");

    // Send with shown = Ask while `agy` is in `auto` and ignores mode changes -> fails closed AND drops the reused proc.
    fixture.script(json!({ "ignoreMode": true }));
    assert_refused(
        adapter.send_message(fixture.sending("t", "m-2", Some("approval-required"))).await,
        antigravity::MODE_UNCONFIRMED,
        "reused proc mode switch unconfirmed",
    );
    assert!(
        adapter.thread_procs.lock().await.get("t").is_none(),
        "failed mode switch kept reused process with uncertain wire state"
    );

    // 2. If `agy` spontaneously emits `current_mode_update: auto` mid-turn while an Ask turn is running,
    // the reader fails closed immediately and ends the turn.
    fixture.script(json!({}));
    ok(adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await, "back to ask");
    ok(adapter.send_message(fixture.sending("t", "m-3", Some("approval-required"))).await, "ask send");
    prompt_taken(&fixture, "m-3").await;
    let sid = session_of(&adapter, "t");
    fixture.control(&sid, json!({ "type": "mode-update", "mode": "auto" }));
    eventually(
        || !adapter.shared.active_turns.lock().unwrap().contains_key("t"),
        "mid-turn drift to auto did not stop running Ask turn",
    )
    .await;
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn configure_updates_sessionless_node_record_before_first_send() {
    let fixture = Fixture::new();
    fs::write(
        fixture.records(),
        json!({
            "t": {
                "projectId": "project-1",
                "cwd": fixture.folder(),
                "title": "Sessionless Node",
                "modelId": "gemini-3.8-flash",
                "createdAt": "2026-12-01T00:00:00.000Z",
                "origins": [],
                "runtimeMode": "approval-required"
            }
        })
        .to_string(),
    )
    .unwrap();
    let (adapter, _events) = fixture.adapter().await;
    ok(
        adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await,
        "widen sessionless Node record",
    );
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "full-access");
    ok(
        adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await,
        "first send after widening sessionless record",
    );
    prompt_taken(&fixture, "m-1").await;
    let sid = session_of(&adapter, "t");
    fixture.control(&sid, json!({ "type": "permission", "text": "npm test" }));
    eventually(|| fixture.replies().len() == 1, "first send stayed narrowed to old Ask record").await;
    assert_eq!(pending_count(&adapter, "t"), 0);
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mode_drift_right_after_session_resume_restores_or_fails_closed_without_losing_send() {
    // 1. `SBB-2988-L1`: when `agy` sends `current_mode_update: auto` right behind the `session/resume`
    // reply on an Ask thread, the fresh session always sends `session/set_config_option(mode = "default")`
    // in wire order so `agy` is restored to `default` and the prompt is delivered without losing the send.
    for run in 0..15 {
        let fixture = Fixture::new();
        let (adapter, _events) = fixture.adapter().await;
        ok(adapter.send_message(fixture.sending("t", "m-1", Some("approval-required"))).await, "initial ask");
        finish_turn(&fixture, &adapter, "t", "m-1", "One").await;
        ok(adapter.disconnect().await, "disconnect");

        let (resumed, _events) = fixture.adapter().await;
        fixture.script(json!({ "driftAfterResume": "auto" }));
        ok(
            resumed.send_message(fixture.sending("t", "m-2", Some("approval-required"))).await,
            &format!("resumed ask run {run}"),
        );
        prompt_taken(&fixture, "m-2").await;
        let sid = session_of(&resumed, "t");
        // Verify the turn stayed alive and `agy` is back in `default`.
        assert!(resumed.shared.active_turns.lock().unwrap().contains_key("t"), "run {run} turn killed");
        fixture.control(&sid, json!({ "type": "permission", "text": "ls" }));
        eventually(|| pending_count(&resumed, "t") == 1, "resumed Ask permission did not wait for user").await;
        assert!(fixture.replies().is_empty(), "run {run} auto-answered under Ask");
        assert_eq!(fixture.violations(), "");
        let _ = resumed.disconnect().await;
    }

    // 2. When `agy` both drifts after `session/resume` AND ignores the restoring mode call (`ignoreMode`),
    // the send fails closed with `MODE_UNCONFIRMED` and zero prompts reach `agy` (draft kept).
    for run in 0..8 {
        let fixture = Fixture::new();
        let (adapter, _events) = fixture.adapter().await;
        ok(adapter.send_message(fixture.sending("t", "m-1", Some("approval-required"))).await, "initial ask");
        finish_turn(&fixture, &adapter, "t", "m-1", "One").await;
        ok(adapter.disconnect().await, "disconnect");

        let (resumed, _events) = fixture.adapter().await;
        fixture.script(json!({ "driftAfterResume": "auto", "ignoreMode": true }));
        let prompts_before = fixture.frames().iter().filter(|f| f["method"] == "session/prompt").count();
        assert_refused(
            resumed.send_message(fixture.sending("t", "m-2", Some("approval-required"))).await,
            antigravity::MODE_UNCONFIRMED,
            &format!("ignoreMode driftAfterResume run {run}"),
        );
        let prompts_after = fixture.frames().iter().filter(|f| f["method"] == "session/prompt").count();
        assert_eq!(prompts_after, prompts_before, "run {run} sent a prompt after unconfirmed drift");
        assert!(resumed.thread_procs.lock().await.get("t").is_none(), "run {run} kept drifted proc");
        let _ = resumed.disconnect().await;
    }

    // 3. `SBB-2988-N1`: an Auto turn that drifts mid-turn to an unexpected mode (`accept-edits`) is also stopped.
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    ok(adapter.send_message(fixture.sending("t", "m-1", Some("auto"))).await, "auto send");
    prompt_taken(&fixture, "m-1").await;
    let sid = session_of(&adapter, "t");
    fixture.control(&sid, json!({ "type": "mode-update", "mode": "accept-edits" }));
    eventually(
        || !adapter.shared.active_turns.lock().unwrap().contains_key("t"),
        "Auto turn drifting to accept-edits was not stopped",
    )
    .await;
    assert_eq!(fixture.violations(), "");
    let _ = adapter.disconnect().await;
}
