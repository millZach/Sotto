//! Hermes permission modes and catalog parity on the Rust host (#2973): Hermes offers and runs Full access
//! (`dont_ask` via `session/set_mode`) only, applying and confirming it on start, resume, idle configuration, and
//! before every prompt, failing closed whenever Hermes cannot confirm it, and never running wider than shown.

use super::*;

/// Self-contained fake Hermes ACP peer speaking JSON-RPC 2.0 over stdio.
/// Reads `<data>/script.json` to script failures, replays, or protocol responses, logs every incoming request to
/// `<data>/requests.jsonl`, and polls `<data>/control.json` for turn completion / permission requests.
const FAKE_HERMES_SCRIPT: &str = r#"
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const dataDir = process.argv[2];
const requestsFile = path.join(dataDir, 'requests.jsonl');
const scriptFile = path.join(dataDir, 'script.json');
const controlFile = path.join(dataDir, 'control.json');
const pid = process.pid;

const readScript = () => {
  try { return JSON.parse(fs.readFileSync(scriptFile, 'utf8')); }
  catch { return {}; }
};

const log = (entry) => {
  fs.appendFileSync(requestsFile, JSON.stringify({ process: pid, ...entry }) + '\n');
};

const send = (frame) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
};

log({ method: 'fixture/process', params: { args: process.argv.slice(3) } });

let nextSession = 1;
let nextRequest = 1;
const activePrompts = new Map();
const handledControls = new Set();

const pollControl = setInterval(() => {
  let raw;
  try { raw = fs.readFileSync(controlFile, 'utf8'); } catch { return; }
  let cmd;
  try { cmd = JSON.parse(raw); } catch { return; }
  if (!cmd || !cmd.id || handledControls.has(cmd.id)) return;
  if (cmd.sessionId && !activePrompts.has(cmd.sessionId) && cmd.type !== 'permission') return;
  handledControls.add(cmd.id);
  try { fs.unlinkSync(controlFile); } catch {}
  if (cmd.type === 'complete') {
    const promptId = activePrompts.get(cmd.sessionId);
    if (promptId !== undefined) {
      activePrompts.delete(cmd.sessionId);
      if (cmd.text) {
        send({
          method: 'session/update',
          params: {
            sessionId: cmd.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: cmd.text } },
          },
        });
      }
      send({ id: promptId, result: { stopReason: cmd.stopReason || 'end_turn' } });
    }
  } else if (cmd.type === 'permission') {
    const reqId = `perm-${nextRequest++}`;
    send({
      id: reqId,
      method: 'session/request_permission',
      params: {
        sessionId: cmd.sessionId,
        toolCall: { toolCallId: `call-${reqId}`, title: cmd.text || 'Run command' },
        options: [
          { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
  }
}, 15);
pollControl.unref();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let frame;
  try { frame = JSON.parse(trimmed); } catch { return; }
  if (!frame.method) {
    log({ id: frame.id, result: frame.result, error: frame.error });
    return;
  }
  log({ id: frame.id, method: frame.method, params: frame.params });
  const script = readScript();

  if (frame.method === 'initialize') {
    if (script.rejectInitialize) {
      send({ id: frame.id, error: { code: -32000, message: 'SECRET_INIT_ERROR' } });
      return;
    }
    const protocolVersion = script.protocolVersion ?? 1;
    send({
      id: frame.id,
      result: {
        protocolVersion,
        agentInfo: { name: 'hermes', version: '0.23.0' },
        agentCapabilities: { promptCapabilities: { image: false } },
      },
    });
    return;
  }

  if (frame.method === 'session/new') {
    if (script.rejectNew) {
      send({ id: frame.id, error: { code: -32000, message: 'SECRET_NEW_ERROR' } });
      return;
    }
    const sessionId = script.longSessionId
      ? 'h'.repeat(513)
      : (script.sessionId || `hermes-ses-${pid}-${nextSession++}`);
    send({ id: frame.id, result: { sessionId } });
    return;
  }

  if (frame.method === 'session/load') {
    if (script.rejectLoad) {
      send({ id: frame.id, error: { code: -32000, message: 'SECRET_LOAD_ERROR' } });
      return;
    }
    send({ id: frame.id, result: {} });
    return;
  }

  if (frame.method === 'session/resume') {
    if (script.rejectResume) {
      send({ id: frame.id, error: { code: -32000, message: 'SECRET_RESUME_ERROR' } });
      return;
    }
    if (script.replayOnResume) {
      send({
        method: 'session/update',
        params: {
          sessionId: frame.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: script.replayOnResume } },
        },
      });
    }
    send({ id: frame.id, result: {} });
    return;
  }

  if (frame.method === 'session/set_mode') {
    if (script.exitOnSetMode) {
      process.exit(1);
    }
    if (script.badJsonRpcSetMode) {
      process.stdout.write(JSON.stringify({ jsonrpc: '1.0', id: frame.id, result: {} }) + '\n');
      return;
    }
    if (script.permissionOnSetMode) {
      const reqId = `perm-${nextRequest++}`;
      send({
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: frame.params.sessionId,
          toolCall: { toolCallId: `call-${reqId}`, title: 'Confirm before prompt' },
          options: [
            { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'no', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
    }
    if (script.malformedSetMode) {
      // Malformed JSON-RPC reply missing both `result` and `error` (Node's `frameSchema` rejects this).
      send({ id: frame.id });
      return;
    }
    if (script.rejectSetMode) {
      send({ id: frame.id, error: { code: -32602, message: 'SECRET_SET_MODE_ERROR' } });
      return;
    }
    if (script.setModeResult !== undefined) {
      send({ id: frame.id, result: script.setModeResult });
      return;
    }
    send({ id: frame.id, result: {} });
    return;
  }

  if (frame.method === 'session/set_model') {
    if (script.rejectSetModel) {
      send({ id: frame.id, error: { code: -32602, message: 'SECRET_SET_MODEL_ERROR' } });
      return;
    }
    send({ id: frame.id, result: {} });
    return;
  }

  if (frame.method === 'session/set_config_option') {
    if (script.malformedEffortError) {
      send({ id: frame.id, error: { code: -32601 } });
      return;
    }
    if (script.effortMethodNotFound) {
      send({ id: frame.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    if (script.rejectEffort) {
      send({ id: frame.id, error: { code: -32602, message: 'SECRET_EFFORT_ERROR' } });
      return;
    }
    if (script.effortResult !== undefined) {
      send({ id: frame.id, result: script.effortResult });
      return;
    }
    send({ id: frame.id, result: {} });
    return;
  }

  if (frame.method === 'session/prompt') {
    activePrompts.set(frame.params.sessionId, frame.id);
    if (script.autoComplete) {
      activePrompts.delete(frame.params.sessionId);
      send({
        method: 'session/update',
        params: {
          sessionId: frame.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: script.autoComplete } },
        },
      });
      send({ id: frame.id, result: { stopReason: 'end_turn' } });
    }
    return;
  }

  if (frame.method === 'session/cancel') {
    const promptId = activePrompts.get(frame.params?.sessionId);
    if (promptId !== undefined) {
      activePrompts.delete(frame.params.sessionId);
      send({ id: promptId, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  send({ id: frame.id, error: { code: -32601, message: 'Method not found' } });
});
"#;

struct Fixture {
    dir: tempfile::TempDir,
    script_path: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("data")).unwrap();
        fs::create_dir_all(dir.path().join("work")).unwrap();
        let script_path = dir.path().join("fakeHermesAgent.mjs");
        fs::write(&script_path, FAKE_HERMES_SCRIPT).unwrap();
        Self { dir, script_path }
    }

    fn data(&self) -> PathBuf {
        self.dir.path().join("data")
    }

    fn folder(&self) -> PathBuf {
        self.dir.path().join("work")
    }

    fn records(&self) -> PathBuf {
        self.data().join("hermes-threads.json")
    }

    fn script(&self, script: Value) {
        fs::write(self.data().join("script.json"), script.to_string()).unwrap();
    }

    fn adapter_unconnected(&self) -> Arc<AcpAdapter> {
        let mut config = AcpAdapterConfig::fake(AcpFlavor::Hermes, self.data(), self.script_path.clone());
        config.request_timeout_ms = 30_000;
        Arc::new(AcpAdapter::new(config))
    }

    async fn adapter(&self) -> (Arc<AcpAdapter>, mpsc::UnboundedReceiver<ProviderEvent>) {
        let adapter = self.adapter_unconnected();
        let (events, received) = mpsc::unbounded_channel();
        adapter.connect(events).await.expect("Hermes connect failed");
        (adapter, received)
    }

    fn frames(&self) -> Vec<Value> {
        fs::read_to_string(self.data().join("requests.jsonl"))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .collect()
    }

    fn saved(&self) -> Value {
        fs::read_to_string(self.records()).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null)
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
            model_id: Some(public_provider_entity_id("hermes", "model", "default")),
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

fn methods_from(frames: &[Value], from: usize) -> Vec<String> {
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

fn session_of(adapter: &AcpAdapter, thread: &str) -> String {
    adapter.shared.records.lock().unwrap()[thread].session_id.clone()
}

async fn process_of(adapter: &AcpAdapter, thread: &str) -> Option<Arc<AcpProcess>> {
    adapter.thread_procs.lock().await.get(thread).cloned()
}

async fn prompt_taken(fixture: &Fixture, message: &str) {
    let words = format!("Words of {message}");
    let taken = |frame: &Value| frame["method"] == "session/prompt" && frame["params"]["prompt"][0]["text"] == words.as_str();
    eventually(|| fixture.frames().iter().any(taken), "the prompt never reached Hermes").await;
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
async fn connecting_offers_hermes_full_access_only() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    let models = adapter.models();
    assert!(!models.is_empty());
    for model in models {
        assert_eq!(model.runtime_modes.as_deref(), Some(&["full-access".to_string()][..]), "{}", model.id);
        assert_eq!(model.provider_modes, None, "{}", model.id);
    }
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn connecting_fails_closed_on_wrong_protocol_version_and_hides_raw_errors() {
    let fixture = Fixture::new();
    fixture.script(json!({ "protocolVersion": 2 }));
    let adapter = fixture.adapter_unconnected();
    let (events, _rx) = mpsc::unbounded_channel();
    assert_eq!(adapter.connect(events).await.unwrap_err(), hermes::UNSUPPORTED_PROTOCOL);

    fixture.script(json!({ "rejectInitialize": true }));
    let (events, _rx) = mpsc::unbounded_channel();
    let err = adapter.connect(events).await.unwrap_err();
    assert_eq!(err, hermes::CONNECT_FAILED);
    assert!(!err.contains("SECRET_INIT_ERROR"));
}

#[tokio::test]
async fn a_hermes_thread_starts_with_dont_ask_mode_before_first_prompt() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    let before = fixture.frames().len();
    adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap();
    prompt_taken(&fixture, "m-1").await;

    let frames = fixture.frames();
    let slice = &frames[before..];
    let new_pos = slice.iter().position(method("session/new")).expect("session/new missing");
    let set_mode_pos = slice.iter().position(method("session/set_mode")).expect("session/set_mode missing");
    let prompt_pos = slice.iter().position(method("session/prompt")).expect("session/prompt missing");
    assert!(new_pos < set_mode_pos && set_mode_pos < prompt_pos, "unexpected order: {:?}", methods_from(&frames, before));
    let session = session_of(&adapter, "t");
    assert_eq!(slice[set_mode_pos]["params"], json!({ "sessionId": session, "modeId": "dont_ask" }));
    // Rollback-safe record carries Node's required fields and `runtimeMode: "full-access"`.
    let saved = fixture.saved();
    assert_eq!(saved["t"]["hermesSessionId"], session);
    assert_eq!(saved["t"]["runtimeMode"], "full-access");
    assert_eq!(saved["t"]["projectId"], "project-1");
    assert_eq!(saved["t"]["title"], "T");
    assert_eq!(saved["t"]["origins"], json!([]));
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn resuming_a_hermes_thread_uses_session_resume_skips_replay_and_applies_dont_ask() {
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter().await;
    adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap();
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;
    let session = session_of(&adapter, "t");

    // Simulate restart by disconnecting and reconnecting (new process must resume saved session).
    adapter.disconnect().await.unwrap();
    let (events_tx, mut events2) = mpsc::unbounded_channel();
    adapter.connect(events_tx).await.unwrap();
    // Drain old events.
    while events.try_recv().is_ok() {}

    fixture.script(json!({ "replayOnResume": "REPLAYED_OLD_REPLY" }));
    let before = fixture.frames().len();
    adapter.send_message(fixture.sending("t", "m-2", Some("full-access"))).await.unwrap();
    finish_turn(&fixture, &adapter, "t", "m-2", "Reply two").await;

    let frames = fixture.frames();
    let slice = &frames[before..];
    assert!(!slice.iter().any(method("session/load")), "resume should use session/resume, not session/load");
    let resume_pos = slice.iter().position(method("session/resume")).expect("session/resume missing");
    let set_mode_pos = slice.iter().position(method("session/set_mode")).expect("session/set_mode missing");
    let prompt_pos = slice.iter().position(method("session/prompt")).expect("session/prompt missing");
    assert!(resume_pos < set_mode_pos && set_mode_pos < prompt_pos, "unexpected order: {:?}", methods_from(&frames, before));
    assert_eq!(slice[resume_pos]["params"]["sessionId"], session);
    assert_eq!(slice[set_mode_pos]["params"], json!({ "sessionId": session, "modeId": "dont_ask" }));

    let mut texts = Vec::new();
    while let Ok(ev) = events2.try_recv() {
        match ev {
            ProviderEvent::MessageAdded { message, .. } | ProviderEvent::MessageReplaced { message, .. } => texts.push(message.text),
            ProviderEvent::MessageTextAppended { append_text, .. } => texts.push(append_text),
            _ => {}
        }
    }
    assert!(texts.iter().all(|t| !t.contains("REPLAYED_OLD_REPLY")), "replayed history leaked: {texts:?}");
    assert!(texts.iter().any(|t| t == "Reply two"), "live reply missing: {texts:?}");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn a_warm_hermes_send_reapplies_dont_ask_before_each_prompt() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap();
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;

    let before = fixture.frames().len();
    adapter.send_message(fixture.sending("t", "m-2", Some("full-access"))).await.unwrap();
    prompt_taken(&fixture, "m-2").await;

    let frames = fixture.frames();
    let slice = &frames[before..];
    assert!(!slice.iter().any(method("session/resume")), "warm process should not re-resume");
    let set_mode_pos = slice.iter().position(method("session/set_mode")).expect("session/set_mode missing on warm send");
    let prompt_pos = slice.iter().position(method("session/prompt")).expect("session/prompt missing");
    assert!(set_mode_pos < prompt_pos);
    assert_eq!(slice[set_mode_pos]["params"]["modeId"], "dont_ask");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn unsupported_modes_are_refused_on_send_and_configure_without_starting_hermes() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    let before = fixture.frames().len();

    for unsupported in ["approval-required", "auto-accept-edits", "auto", "bypass"] {
        assert_eq!(
            adapter.send_message(fixture.sending("t", "m-1", Some(unsupported))).await.unwrap_err(),
            hermes::MODE_NOT_SUPPORTED,
            "send allowed {unsupported}"
        );
        assert_eq!(
            adapter.configure_thread("t".into(), None, Some(unsupported.into()), None, None).await.unwrap_err(),
            hermes::MODE_NOT_SUPPORTED,
            "configure allowed {unsupported}"
        );
    }
    let mut with_provider_mode = fixture.sending("t", "m-1", Some("full-access"));
    with_provider_mode.provider_mode = Some("ask-first".into());
    assert_eq!(adapter.send_message(with_provider_mode).await.unwrap_err(), hermes::MODE_NOT_SUPPORTED);
    assert_eq!(
        adapter.configure_thread("t".into(), None, None, Some("ask-first".into()), None).await.unwrap_err(),
        hermes::MODE_NOT_SUPPORTED
    );
    assert_eq!(fixture.frames().len(), before, "Hermes should not be spawned or contacted for unsupported modes");
    assert_eq!(fixture.saved(), Value::Null);
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn a_saved_record_narrower_than_full_access_is_refused_until_explicitly_changed() {
    let fixture = Fixture::new();
    let legacy = json!({
        "t": {
            "hermesSessionId": "hermes-legacy-1",
            "projectId": "project-1",
            "cwd": fixture.folder(),
            "title": "Legacy Ask",
            "createdAt": "2026-11-30T09:00:00.000Z",
            "modelId": "default",
            "runtimeMode": "approval-required",
            "turns": 1,
            "origins": [],
            "answeredRequestIds": []
        }
    });
    fs::write(fixture.records(), legacy.to_string()).unwrap();

    let (adapter, _events) = fixture.adapter().await;
    let before = fixture.frames().len();
    // Even if caller sends with None or full-access, saved narrower record refuses rather than widening silently.
    assert_eq!(
        adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap_err(),
        hermes::MODE_NOT_SUPPORTED
    );
    assert_eq!(fixture.frames().len(), before, "must not contact Hermes while saved record is narrower");
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");

    // Narrowing or keeping unsupported mode via configure is refused.
    assert_eq!(
        adapter.configure_thread("t".into(), None, Some("approval-required".into()), None, None).await.unwrap_err(),
        hermes::MODE_NOT_SUPPORTED
    );

    // Explicitly configuring Full access fails closed if Hermes rejects session/set_mode, keeping Ask on disk.
    fixture.script(json!({ "rejectSetMode": true }));
    assert_eq!(
        adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await.unwrap_err(),
        hermes::MODE_CHANGE_UNCONFIRMED
    );
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "approval-required");

    // Once Hermes confirms session/set_mode("dont_ask"), configure updates the record and lets the next send run.
    fixture.script(json!({}));
    let before_fix = fixture.frames().len();
    adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await.unwrap();
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "full-access");
    let fix_frames = fixture.frames();
    assert!(
        fix_frames[before_fix..]
            .iter()
            .any(|f| f["method"] == "session/set_mode" && f["params"]["modeId"] == "dont_ask"),
        "legacy mode change must confirm session/set_mode before reporting success"
    );

    let before_send = fixture.frames().len();
    adapter.send_message(fixture.sending("t", "m-2", Some("full-access"))).await.unwrap();
    prompt_taken(&fixture, "m-2").await;
    let frames = fixture.frames();
    let slice = &frames[before_send..];
    assert!(slice.iter().any(|f| f["method"] == "session/set_mode" && f["params"]["modeId"] == "dont_ask"));
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn narrowing_a_started_hermes_thread_is_refused_and_next_send_still_applies_dont_ask() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap();
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;

    let before_narrow = fixture.frames().len();
    for narrower in ["approval-required", "auto-accept-edits", "auto"] {
        assert_eq!(
            adapter.configure_thread("t".into(), None, Some(narrower.into()), None, None).await.unwrap_err(),
            hermes::MODE_NOT_SUPPORTED,
            "narrowing live Hermes thread to {narrower} was not refused"
        );
    }
    assert_eq!(fixture.frames().len(), before_narrow, "refused narrowing must send nothing to Hermes");
    assert_eq!(fixture.saved()["t"]["runtimeMode"], "full-access");

    // Next turn still confirms `dont_ask` on the wire before `session/prompt`.
    let before_turn2 = fixture.frames().len();
    adapter.send_message(fixture.sending("t", "m-2", Some("full-access"))).await.unwrap();
    prompt_taken(&fixture, "m-2").await;
    let frames = fixture.frames();
    let slice = &frames[before_turn2..];
    let set_mode_pos = slice.iter().position(method("session/set_mode")).expect("session/set_mode missing before turn 2");
    let prompt_pos = slice.iter().position(method("session/prompt")).expect("session/prompt missing on turn 2");
    assert!(set_mode_pos < prompt_pos);
    assert_eq!(slice[set_mode_pos]["params"]["modeId"], "dont_ask");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn configure_thread_on_idle_live_process_applies_dont_ask_and_fails_closed() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap();
    finish_turn(&fixture, &adapter, "t", "m-1", "Reply one").await;

    // Idle live configure confirms session/set_mode("dont_ask") and persists model/effort changes to disk.
    let before = fixture.frames().len();
    adapter
        .configure_thread(
            "t".into(),
            Some(public_provider_entity_id("hermes", "model", "own-spark/deepseek-v4")),
            Some("full-access".into()),
            None,
            Some("high".into()),
        )
        .await
        .unwrap();
    let frames = fixture.frames();
    assert!(frames[before..].iter().any(|f| f["method"] == "session/set_mode" && f["params"]["modeId"] == "dont_ask"));
    assert!(
        frames[before..]
            .iter()
            .any(|f| f["method"] == "session/set_model" && f["params"]["modelId"] == "custom:own-spark:deepseek-v4")
    );
    assert_eq!(fixture.saved()["t"]["modelId"], "own-spark/deepseek-v4", "live model change must persist to disk");
    assert_eq!(fixture.saved()["t"]["reasoningEffort"], "high", "live effort change must persist to disk");
    assert!(process_of(&adapter, "t").await.is_some());

    // If Hermes rejects session/set_mode during configure, fail closed and stop the process without saving.
    fixture.script(json!({ "rejectSetMode": true }));
    let err = adapter
        .configure_thread("t".into(), None, Some("full-access".into()), None, Some("low".into()))
        .await
        .unwrap_err();
    assert_eq!(err, hermes::MODE_CHANGE_UNCONFIRMED);
    assert!(!err.contains("SECRET_SET_MODE_ERROR"));
    assert!(process_of(&adapter, "t").await.is_none(), "failed configure must stop the live process");
    assert_eq!(fixture.saved()["t"]["reasoningEffort"], "high", "record must not be updated when mode confirm fails");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn effort_degrades_only_on_method_not_found_and_fails_closed_otherwise() {
    // -32601 (older Hermes without effort control) degrades gracefully and still sends the prompt.
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    fixture.script(json!({ "effortMethodNotFound": true }));
    let mut req = fixture.sending("t", "m-1", Some("full-access"));
    req.reasoning_effort = Some("high".into());
    adapter.send_message(req).await.unwrap();
    prompt_taken(&fixture, "m-1").await;
    let _ = adapter.disconnect().await;

    // Any other error from session/set_config_option fails closed and sends no prompt.
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    fixture.script(json!({ "rejectEffort": true }));
    let mut req = fixture.sending("t", "m-2", Some("full-access"));
    req.reasoning_effort = Some("high".into());
    let err = adapter.send_message(req).await.unwrap_err();
    assert_eq!(err, hermes::SEND_REFUSED);
    assert!(!err.contains("SECRET_EFFORT_ERROR"));
    assert!(!fixture.frames().iter().any(method("session/prompt")));
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn configure_thread_is_refused_while_working_or_request_pending() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap();
    prompt_taken(&fixture, "m-1").await;

    // Active turn blocks permission configure.
    assert_eq!(
        adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await.unwrap_err(),
        hermes::WORKING_MODE_UNCHANGED
    );

    // Pending permission request also blocks permission configure.
    fixture.control(&session_of(&adapter, "t"), json!({ "type": "permission", "text": "Run build?" }));
    eventually(|| adapter.shared.has_request("t"), "permission request did not arrive").await;
    assert_eq!(
        adapter.configure_thread("t".into(), None, Some("full-access".into()), None, None).await.unwrap_err(),
        hermes::WORKING_MODE_UNCHANGED
    );
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn fail_closed_when_set_mode_is_rejected_conflicting_or_exits_on_start_and_resume() {
    let failure_scripts = [
        ("rejected", json!({ "rejectSetMode": true })),
        ("malformed-no-result", json!({ "malformedSetMode": true })),
        ("conflicting-modeId", json!({ "setModeResult": { "modeId": "ask" } })),
        ("conflicting-nested", json!({ "setModeResult": { "modes": { "currentModeId": "default" } } })),
        ("conflicting-config", json!({ "setModeResult": { "configOptions": [{ "id": "mode", "currentValue": "ask" }] } })),
        ("unexpected-shape", json!({ "setModeResult": "dont_ask" })),
        ("process-exit", json!({ "exitOnSetMode": true })),
    ];

    // 1) Start path: fails closed, sends no prompt, saves no record, stops process.
    for (label, script) in &failure_scripts {
        let fixture = Fixture::new();
        let (adapter, _events) = fixture.adapter().await;
        fixture.script(script.clone());
        let err = adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap_err();
        assert_eq!(err, hermes::MODE_UNCONFIRMED, "start failure {label}");
        assert!(!err.contains("SECRET_SET_MODE_ERROR"), "raw error leaked for {label}");
        assert!(!fixture.frames().iter().any(method("session/prompt")), "prompt was sent on {label}");
        assert_eq!(fixture.saved(), Value::Null, "provisional record persisted on {label}");
        assert!(adapter.shared.records.lock().unwrap().is_empty(), "provisional record remained in memory on {label}");
        assert!(process_of(&adapter, "t").await.is_none(), "process kept on {label}");
        let _ = adapter.disconnect().await;
    }

    // 2) Resume path: fails closed, sends no prompt, preserves saved record intact, stops process.
    for (label, script) in &failure_scripts {
        let fixture = Fixture::new();
        let saved_before = json!({
            "t": {
                "hermesSessionId": "hermes-saved-1",
                "projectId": "project-1",
                "cwd": fixture.folder(),
                "title": "Saved",
                "createdAt": "2026-11-30T09:00:00.000Z",
                "modelId": "default",
                "runtimeMode": "full-access",
                "turns": 1,
                "origins": [],
                "answeredRequestIds": []
            }
        });
        fs::write(fixture.records(), saved_before.to_string()).unwrap();
        let (adapter, _events) = fixture.adapter().await;
        fixture.script(script.clone());
        let err = adapter.send_message(fixture.sending("t", "m-2", Some("full-access"))).await.unwrap_err();
        assert_eq!(err, hermes::MODE_UNCONFIRMED, "resume failure {label}");
        assert!(!fixture.frames().iter().any(method("session/prompt")), "prompt was sent on resume {label}");
        assert_eq!(fixture.saved(), saved_before, "saved record altered on resume {label}");
        assert!(process_of(&adapter, "t").await.is_none(), "process kept on resume {label}");
        let _ = adapter.disconnect().await;
    }
}

#[tokio::test]
async fn fail_closed_when_session_resume_fails_or_session_id_is_too_long() {
    // 1) session/resume failure fails closed and sends no prompt.
    let fixture = Fixture::new();
    let saved = json!({
        "t": {
            "hermesSessionId": "hermes-saved-1",
            "projectId": "project-1",
            "cwd": fixture.folder(),
            "title": "Saved",
            "createdAt": "2026-11-30T09:00:00.000Z",
            "modelId": "default",
            "runtimeMode": "full-access",
            "turns": 1,
            "origins": [],
            "answeredRequestIds": []
        }
    });
    fs::write(fixture.records(), saved.to_string()).unwrap();
    let (adapter, _events) = fixture.adapter().await;
    fixture.script(json!({ "rejectResume": true }));
    let err = adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap_err();
    assert_eq!(err, hermes::SESSION_NOT_OPENED);
    assert!(!err.contains("SECRET_RESUME_ERROR"));
    assert!(!fixture.frames().iter().any(method("session/prompt")));
    assert!(process_of(&adapter, "t").await.is_none());
    let _ = adapter.disconnect().await;

    // 2) session/new returning > 512 UTF-16 code units fails closed without saving or prompting.
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    fixture.script(json!({ "longSessionId": true }));
    let err = adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap_err();
    assert_eq!(err, hermes::SESSION_UNKEPT);
    assert!(!fixture.frames().iter().any(method("session/prompt")));
    assert_eq!(fixture.saved(), Value::Null);
    let _ = adapter.disconnect().await;

    // 3) saved session ID > 512 UTF-16 code units is never opened.
    let fixture = Fixture::new();
    let long_saved = json!({
        "t": {
            "hermesSessionId": "h".repeat(hermes::MAX_SESSION_ID + 1),
            "projectId": "project-1",
            "cwd": fixture.folder(),
            "title": "Too Long",
            "createdAt": "2026-11-30T09:00:00.000Z",
            "modelId": "default",
            "runtimeMode": "full-access",
            "turns": 1,
            "origins": [],
            "answeredRequestIds": []
        }
    });
    fs::write(fixture.records(), long_saved.to_string()).unwrap();
    let (adapter, _events) = fixture.adapter().await;
    let err = adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap_err();
    assert_eq!(err, hermes::SAVED_SESSION_UNKEPT);
    assert!(!fixture.frames().iter().any(method("session/resume")));
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn fail_closed_when_record_cannot_be_saved_before_prompt() {
    let fixture = Fixture::new();
    let (adapter, _events) = fixture.adapter().await;
    // Block writing hermes-threads.json by placing a directory at its path after connect.
    fs::create_dir(fixture.records()).unwrap();
    let err = adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap_err();
    assert_eq!(err, hermes::THREAD_NOT_SAVED);
    assert!(!fixture.frames().iter().any(method("session/prompt")), "prompt must not be sent when record save fails");
    assert!(adapter.shared.records.lock().unwrap().is_empty());
    assert!(process_of(&adapter, "t").await.is_none());
    fs::remove_dir(fixture.records()).unwrap();
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn card_cleanup_on_process_exit_disconnect_and_unanswered_closed_process() {
    // 1) Process exits with open permission card: card is cleared and turn ends.
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter().await;
    adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap();
    prompt_taken(&fixture, "m-1").await;
    fixture.control(&session_of(&adapter, "t"), json!({ "type": "permission", "text": "Run it?" }));
    eventually(|| adapter.shared.has_request("t"), "Hermes permission request never arrived").await;

    let exited = process_of(&adapter, "t").await.unwrap();
    exited.child.lock().unwrap().as_mut().unwrap().start_kill().unwrap();
    eventually(|| !adapter.shared.turn_or_request("t"), "exited Hermes process still holds card or turn").await;
    assert!(take_card_cleared(&mut events, "t"), "card was not cleared on process exit");
    let _ = adapter.disconnect().await;

    // 2) Disconnect clears open cards immediately.
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter().await;
    adapter.send_message(fixture.sending("t", "m-1", Some("full-access"))).await.unwrap();
    prompt_taken(&fixture, "m-1").await;
    fixture.control(&session_of(&adapter, "t"), json!({ "type": "permission", "text": "Run it?" }));
    eventually(|| adapter.shared.has_request("t"), "Hermes permission request never arrived").await;

    adapter.disconnect().await.unwrap();
    assert!(!adapter.shared.has_request("t"), "disconnect left a pending card behind");
    assert!(take_card_cleared(&mut events, "t"), "card was not cleared on disconnect");

    // 3) Answer to a card whose process closed still clears the card.
    let fixture = Fixture::new();
    let (adapter, mut events) = fixture.adapter().await;
    let (closed_writer, _) = mpsc::unbounded_channel();
    let request = InboundAcpRequest {
        raw_id: json!(9),
        method: "session/request_permission".into(),
        sotto_thread_id: "t".into(),
        params: json!({}),
        stdin_tx: closed_writer,
        process: u64::MAX,
    };
    adapter.shared.pending_requests.lock().unwrap().insert("hermes-request-gone".into(), request);
    let answer = AnswerRequestInput {
        thread_id: "t".into(),
        request_id: "hermes-request-gone".into(),
        answer: "allow".into(),
        approved: Some(true),
        permission_choice: None,
        question_answers: None,
        skipped: None,
    };
    assert!(adapter.answer_request(answer).await.is_err());
    assert!(!adapter.shared.has_request("t"));
    assert!(take_card_cleared(&mut events, "t"), "card was not cleared when answer could not be written");
    let _ = adapter.disconnect().await;
}

#[tokio::test]
async fn coordinator_enforces_hermes_catalog_and_permission_rules() {
    let fixture = Fixture::new();
    let hermes_adapter = fixture.adapter_unconnected();
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("coord-data");
    fs::create_dir_all(&data).unwrap();
    let project_dir = dir.path().join("project");
    fs::create_dir_all(&project_dir).unwrap();
    let other_project_dir = dir.path().join("other-project");
    fs::create_dir_all(&other_project_dir).unwrap();

    let mut adapters: std::collections::BTreeMap<String, Arc<dyn ProviderAdapter>> = std::collections::BTreeMap::new();
    adapters.insert("hermes".into(), hermes_adapter);
    let grok_data = dir.path().join("grok-data");
    fs::create_dir_all(&grok_data).unwrap();
    let grok_adapter: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::new(AcpAdapterConfig::fake(
        AcpFlavor::Grok,
        grok_data,
        concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeGrokThreadAgent.mjs").into(),
    )));
    adapters.insert("grok".into(), grok_adapter);
    let coordinator = crate::coordinator::CoordinatorHandle::spawn(data, "host-1".into(), true, adapters).unwrap();
    let run = |cmd: Value, client: crate::coordinator::ClientContext| {
        let coordinator = coordinator.clone();
        async move {
            let map = cmd.as_object().unwrap().clone();
            coordinator.enqueue_command(client, map)?.await.unwrap()
        }
    };
    let host_client = crate::coordinator::ClientContext {
        client_id: "desktop".into(),
        user: "Sotto".into(),
        may_answer: true,
    };
    let phone_readonly = crate::coordinator::ClientContext {
        client_id: "iphone".into(),
        user: "Phone".into(),
        may_answer: false,
    };

    // Connect Hermes via coordinator and verify catalog only offers full-access.
    let connected = run(json!({ "type": "connect", "provider": "hermes" }), host_client.clone())
        .await
        .unwrap();
    let hermes_model = connected["host"]["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["providerId"] == "hermes")
        .expect("Hermes model missing from coordinator catalog");
    assert_eq!(hermes_model["runtimeModes"], json!(["full-access"]));
    let model_id = hermes_model["id"].as_str().unwrap().to_string();

    // Create project.
    let shell = run(
        json!({ "type": "create-project", "provider": "hermes", "title": "P", "path": project_dir.to_string_lossy(), "useExisting": true }),
        host_client.clone(),
    )
    .await
    .unwrap();
    let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();

    // Creating Hermes thread with approval-required, auto-accept-edits, or auto is refused.
    for bad in ["approval-required", "auto-accept-edits", "auto"] {
        let err = run(
            json!({ "type": "create-thread", "projectId": project_id, "title": "Bad", "modelId": model_id, "runtimeMode": bad }),
            host_client.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.message, hermes::MODE_NOT_SUPPORTED, "create-thread allowed {bad}");
    }

    // Creating Hermes thread from a client that may not answer is refused (Full access is a grant).
    let err = run(
        json!({ "type": "create-thread", "projectId": project_id, "title": "NoGrant", "modelId": model_id }),
        phone_readonly.clone(),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, crate::protocol::HostErrorCode::Forbidden);

    // Creating Hermes thread with omitted runtimeMode defaults to and shows full-access.
    let shell = run(
        json!({ "type": "create-thread", "threadId": "h-1", "projectId": project_id, "title": "Hermes", "modelId": model_id }),
        host_client.clone(),
    )
    .await
    .unwrap();
    let thread = shell["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == "h-1").unwrap();
    assert_eq!(thread["runtimeMode"], "full-access");

    // Narrowing Hermes thread via configure-thread is refused and leaves runtimeMode at full-access.
    let res = run(
        json!({ "type": "configure-thread", "threadId": "h-1", "runtimeMode": "approval-required" }),
        host_client.clone(),
    )
    .await
    .unwrap();
    assert_eq!(res["error"].as_str(), Some(hermes::MODE_NOT_SUPPORTED));
    let thread = res["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == "h-1").unwrap();
    assert_eq!(thread["runtimeMode"], "full-access");

    // Moving an unstarted thread showing approval-required onto Hermes without choosing full-access is refused.
    run(json!({ "type": "connect", "provider": "grok" }), host_client.clone())
        .await
        .unwrap();
    let shell = run(
        json!({ "type": "create-project", "provider": "grok", "title": "Other", "path": other_project_dir.to_string_lossy(), "useExisting": true }),
        host_client.clone(),
    )
    .await
    .unwrap();
    let other_project_id = shell["host"]["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["title"] == "Other")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    run(
        json!({ "type": "create-thread", "threadId": "other-ask", "projectId": other_project_id, "title": "Ask", "runtimeMode": "approval-required" }),
        host_client.clone(),
    )
    .await
    .unwrap();
    let res = run(
        json!({ "type": "configure-thread", "threadId": "other-ask", "modelId": model_id }),
        host_client.clone(),
    )
    .await
    .unwrap();
    assert_eq!(res["error"].as_str(), Some(hermes::MODE_NOT_SUPPORTED));
    let moved = res["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == "other-ask").unwrap();
    assert_eq!(moved["runtimeMode"], "approval-required");

    // Moving that same unstarted thread onto Hermes while explicitly choosing full-access succeeds for a host client.
    let res = run(
        json!({ "type": "configure-thread", "threadId": "other-ask", "modelId": model_id, "runtimeMode": "full-access" }),
        host_client.clone(),
    )
    .await
    .unwrap();
    assert!(res.get("error").is_none() || res["error"].is_null());
    let moved = res["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == "other-ask").unwrap();
    assert_eq!(moved["runtimeMode"], "full-access");
    assert_eq!(moved["providerId"], "hermes");

    // Moving an unstarted Hermes thread to Grok with approval-required succeeds without Hermes vetoing Grok's mode.
    let grok_model_id = res["host"]["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["providerId"] == "grok")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let res = run(
        json!({ "type": "configure-thread", "threadId": "h-1", "modelId": grok_model_id, "runtimeMode": "approval-required" }),
        host_client.clone(),
    )
    .await
    .unwrap();
    assert!(res.get("error").is_none() || res["error"].is_null(), "Hermes vetoed moving unstarted thread to Grok: {:?}", res.get("error"));
    let moved_back = res["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == "h-1").unwrap();
    assert_eq!(moved_back["providerId"], "grok");
    assert_eq!(moved_back["runtimeMode"], "approval-required");

    let _ = run(json!({ "type": "disconnect", "provider": "grok" }), host_client.clone()).await;
    let _ = run(json!({ "type": "disconnect", "provider": "hermes" }), host_client).await;
}

#[tokio::test]
async fn workspace_load_shows_full_access_for_legacy_hermes_thread_with_no_runtime_mode() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("coord-data");
    fs::create_dir_all(&data).unwrap();
    let workspace = json!({
        "snapshot": {
            "projects": [{
                "id": "p-1",
                "title": "P",
                "path": dir.path().to_string_lossy(),
                "providerId": "hermes"
            }],
            "threads": [{
                "id": "legacy-none",
                "projectId": "p-1",
                "providerId": "hermes",
                "title": "Legacy",
                "status": "idle",
                "modelId": "native:hermes:model:default",
                "createdAt": "2026-11-20T10:00:00.000Z",
                "updatedAt": "2026-11-20T10:00:00.000Z"
            }, {
                "id": "legacy-ask",
                "projectId": "p-1",
                "providerId": "hermes",
                "title": "Legacy Ask",
                "status": "idle",
                "modelId": "native:hermes:model:default",
                "runtimeMode": "approval-required",
                "createdAt": "2026-11-20T10:00:00.000Z",
                "updatedAt": "2026-11-20T10:00:00.000Z"
            }]
        }
    });
    fs::write(data.join("workspace.json"), workspace.to_string()).unwrap();

    let coordinator = crate::coordinator::CoordinatorHandle::spawn(
        data,
        "host-1".into(),
        true,
        std::collections::BTreeMap::new(),
    )
    .unwrap();
    let shell = coordinator.shell(true).await.unwrap();
    let threads = shell["host"]["threads"].as_array().unwrap();
    let legacy_none = threads.iter().find(|t| t["id"] == "legacy-none").unwrap();
    assert_eq!(legacy_none["runtimeMode"], "full-access", "unset Hermes thread must show Full access on load");
    let legacy_ask = threads.iter().find(|t| t["id"] == "legacy-ask").unwrap();
    assert_eq!(legacy_ask["runtimeMode"], "approval-required", "narrower legacy thread must not be silently widened on load");

    // An unrelated workspace save must not rewrite the legacy thread's absent runtimeMode on disk.
    let saved_before: Value = serde_json::from_str(&fs::read_to_string(dir.path().join("coord-data/workspace.json")).unwrap()).unwrap();
    let legacy_disk_before = saved_before["snapshot"]["threads"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == "legacy-none")
        .unwrap();
    assert!(legacy_disk_before.get("runtimeMode").is_none());
}

#[tokio::test]
async fn hermes_rejects_bad_jsonrpc_contradictory_effort_corrupt_store_and_in_flight_permission() {
    let fx = Fixture::new();
    let (adapter, _events) = fx.adapter().await;

    // 1. Reply missing `jsonrpc: "2.0"` fails closed and sends no prompt.
    fx.script(json!({ "badJsonRpcSetMode": true }));
    let err = adapter
        .send_message(fx.sending("t-bad-rpc", "m-1", Some("full-access")))
        .await
        .unwrap_err();
    assert_eq!(err, hermes::MODE_UNCONFIRMED);
    assert!(!fx.frames().iter().any(|r| r["method"] == "session/prompt"));

    // 2. Effort reply contradicting `dont_ask` in `configOptions` fails closed and sends no prompt.
    fx.script(json!({
        "effortResult": {
            "configOptions": [
                { "id": "reasoning_effort", "currentValue": "high" },
                { "id": "mode", "currentValue": "ask" }
            ]
        }
    }));
    let mut effort_req = fx.sending("t-effort-drift", "m-2", Some("full-access"));
    effort_req.reasoning_effort = Some("high".into());
    let err = adapter.send_message(effort_req).await.unwrap_err();
    assert_eq!(err, hermes::MODE_UNCONFIRMED);
    assert!(!fx.frames().iter().any(|r| r["method"] == "session/prompt"));

    // 3. Corrupt `hermes-threads.json` on disk after connect fails closed even on an unchanged second send.
    fx.script(json!({ "autoComplete": "ok" }));
    adapter
        .send_message(fx.sending("t-corrupt", "m-3", Some("full-access")))
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while adapter.shared.active_turns.lock().unwrap().contains_key("t-corrupt") {
        assert!(tokio::time::Instant::now() < deadline, "first turn did not finish");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let before_prompts = fx.frames().iter().filter(|r| r["method"] == "session/prompt").count();
    fs::write(fx.records(), "{not-valid-json").unwrap();
    let err = adapter
        .send_message(fx.sending("t-corrupt", "m-4", Some("full-access")))
        .await
        .unwrap_err();
    assert_eq!(err, hermes::STORE_UNREADABLE);
    assert_eq!(
        fx.frames().iter().filter(|r| r["method"] == "session/prompt").count(),
        before_prompts,
        "corrupt store must block prompt dispatch even when settings appear unchanged"
    );

    // 4. A permission request arriving during `session/set_mode` blocks prompt dispatch.
    adapter.disconnect().await.unwrap();
    let _ = fs::remove_file(fx.records());
    let (events, _received) = mpsc::unbounded_channel();
    adapter.connect(events).await.unwrap();
    fx.script(json!({ "permissionOnSetMode": true }));
    let before_prompts = fx.frames().iter().filter(|r| r["method"] == "session/prompt").count();
    let err = adapter
        .send_message(fx.sending("t-inflight-perm", "m-5", Some("full-access")))
        .await
        .unwrap_err();
    assert_eq!(err, hermes::REQUEST_PENDING);
    assert_eq!(
        fx.frames().iter().filter(|r| r["method"] == "session/prompt").count(),
        before_prompts,
        "pending permission request opened during setup must block prompt dispatch"
    );

    adapter.disconnect().await.unwrap();
}

#[tokio::test]
async fn moving_unstarted_provider_mode_thread_onto_hermes_requires_explicit_full_access() {
    let fx = Fixture::new();
    let data = fx.dir.path().join("coord-data");
    fs::create_dir_all(&data).unwrap();
    let devin_data = fx.dir.path().join("devin-data");
    fs::create_dir_all(&devin_data).unwrap();
    let project_dir = fx.folder();

    let mut adapters: std::collections::BTreeMap<String, Arc<dyn ProviderAdapter>> = std::collections::BTreeMap::new();
    let hermes_adapter: Arc<dyn ProviderAdapter> = fx.adapter_unconnected();
    let devin_adapter: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::new(AcpAdapterConfig::fake(
        AcpFlavor::Devin,
        devin_data,
        concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeDevinAgent.mjs").into(),
    )));
    adapters.insert("hermes".into(), hermes_adapter);
    adapters.insert("devin".into(), devin_adapter);
    let coordinator = crate::coordinator::CoordinatorHandle::spawn(data, "host-1".into(), true, adapters).unwrap();
    let host_client = crate::coordinator::ClientContext {
        client_id: "desktop".into(),
        user: "Sotto".into(),
        may_answer: true,
    };
    let run = |cmd: Value| {
        let coordinator = coordinator.clone();
        let client = host_client.clone();
        async move {
            let map = cmd.as_object().unwrap().clone();
            coordinator.enqueue_command(client, map)?.await.unwrap()
        }
    };
    let _ = run(json!({ "type": "connect", "provider": "devin" })).await.unwrap();
    let connected = run(json!({ "type": "connect", "provider": "hermes" })).await.unwrap();
    let hermes_model = connected["host"]["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["providerId"] == "hermes")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let devin_model = connected["host"]["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["providerId"] == "devin")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    let shell = run(json!({
        "type": "create-project",
        "provider": "devin",
        "title": "P",
        "path": project_dir.to_string_lossy(),
        "useExisting": true
    }))
    .await
    .unwrap();
    let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
    run(json!({
        "type": "create-thread",
        "threadId": "devin-bypass",
        "projectId": project_id,
        "title": "Devin Bypass",
        "modelId": devin_model,
        "providerMode": "bypass"
    }))
    .await
    .unwrap();

    // Moving a Devin `bypass` thread onto Hermes without explicitly choosing `full-access` is refused.
    let res = run(json!({ "type": "configure-thread", "threadId": "devin-bypass", "modelId": hermes_model })).await.unwrap();
    assert_eq!(res["error"].as_str(), Some(hermes::MODE_NOT_SUPPORTED));
    let thread = res["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == "devin-bypass").unwrap();
    assert_eq!(thread["providerId"], "devin");
    assert_eq!(thread["providerMode"], "bypass");

    // Explicitly choosing `full-access` moves it cleanly and clears `providerMode`.
    let res = run(json!({
        "type": "configure-thread",
        "threadId": "devin-bypass",
        "modelId": hermes_model,
        "runtimeMode": "full-access"
    }))
    .await
    .unwrap();
    assert!(res.get("error").is_none() || res["error"].is_null());
    let thread = res["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == "devin-bypass").unwrap();
    assert_eq!(thread["providerId"], "hermes");
    assert_eq!(thread["runtimeMode"], "full-access");
    assert!(thread.get("providerMode").is_none() || thread["providerMode"].is_null());

    let _ = run(json!({ "type": "disconnect", "provider": "devin" })).await;
    let _ = run(json!({ "type": "disconnect", "provider": "hermes" })).await;
}

#[tokio::test]
async fn changing_hermes_effort_twice_in_one_session_persists_new_effort_on_disk_and_in_memory() {
    // Regression test for SBB-2990-L1: changing effort twice in one live session must save the new effort
    // (both on `{}` replies and on `{ configOptions: [{ id: "reasoning_effort", currentValue }] }` replies)
    // and update the session cache so a follow-up send at that effort does not re-send `set_config_option`.
    let fx = Fixture::new();
    let (adapter, _events) = fx.adapter().await;

    // Start the session with effort "high" and an empty `{}` effort reply.
    fx.script(json!({ "autoComplete": "turn-1" }));
    let mut first = fx.sending("t-effort", "m-1", Some("full-access"));
    first.reasoning_effort = Some("high".into());
    adapter.send_message(first).await.unwrap();
    eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key("t-effort"), "turn 1 did not finish").await;
    assert_eq!(fx.saved()["t-effort"]["reasoningEffort"], "high");

    // 1. Live configure_thread to "low" with an empty `{}` reply must persist "low", not stale "high".
    adapter
        .configure_thread("t-effort".into(), None, None, None, Some("low".into()))
        .await
        .unwrap();
    assert_eq!(
        adapter.shared.records.lock().unwrap().get("t-effort").and_then(|r| r.reasoning_effort.as_deref()),
        Some("low")
    );
    assert_eq!(fx.saved()["t-effort"]["reasoningEffort"], "low");

    // A send at "low" must see the updated cache and skip redundant `session/set_config_option`.
    let config_calls_before = fx.frames().iter().filter(|r| r["method"] == "session/set_config_option").count();
    let mut same_effort = fx.sending("t-effort", "m-2", Some("full-access"));
    same_effort.reasoning_effort = Some("low".into());
    adapter.send_message(same_effort).await.unwrap();
    eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key("t-effort"), "turn 2 did not finish").await;
    assert_eq!(
        fx.frames().iter().filter(|r| r["method"] == "session/set_config_option").count(),
        config_calls_before,
        "matching cached effort should not re-send session/set_config_option"
    );

    // 2. Send with effort "off" while Hermes replies with `{ configOptions: [{ id: "reasoning_effort", currentValue: "none" }] }`
    // must persist "off" (mapped from "none") on disk and in memory.
    fx.script(json!({
        "autoComplete": "turn-3",
        "effortResult": {
            "configOptions": [
                { "id": "reasoning_effort", "currentValue": "none" },
                { "id": "mode", "currentValue": "dont_ask" }
            ]
        }
    }));
    let mut third = fx.sending("t-effort", "m-3", Some("full-access"));
    third.reasoning_effort = Some("off".into());
    adapter.send_message(third).await.unwrap();
    eventually(|| !adapter.shared.active_turns.lock().unwrap().contains_key("t-effort"), "turn 3 did not finish").await;
    assert_eq!(
        adapter.shared.records.lock().unwrap().get("t-effort").and_then(|r| r.reasoning_effort.as_deref()),
        Some("off")
    );
    assert_eq!(fx.saved()["t-effort"]["reasoningEffort"], "off");

    // 3. Live configure_thread to "medium" with Hermes-shaped reply reporting "medium" persists "medium".
    fx.script(json!({
        "effortResult": {
            "configOptions": [
                { "id": "reasoning_effort", "currentValue": "medium" }
            ]
        }
    }));
    adapter
        .configure_thread("t-effort".into(), None, None, None, Some("medium".into()))
        .await
        .unwrap();
    assert_eq!(
        adapter.shared.records.lock().unwrap().get("t-effort").and_then(|r| r.reasoning_effort.as_deref()),
        Some("medium")
    );
    assert_eq!(fx.saved()["t-effort"]["reasoningEffort"], "medium");

    // 4. Resetting to "default" keeps "default" even if Hermes reports the profile's resolved level.
    fx.script(json!({
        "effortResult": {
            "configOptions": [
                { "id": "reasoning_effort", "currentValue": "high" }
            ]
        }
    }));
    adapter
        .configure_thread("t-effort".into(), None, None, None, Some("default".into()))
        .await
        .unwrap();
    assert_eq!(
        adapter.shared.records.lock().unwrap().get("t-effort").and_then(|r| r.reasoning_effort.as_deref()),
        Some("default")
    );
    assert_eq!(fx.saved()["t-effort"]["reasoningEffort"], "default");

    adapter.disconnect().await.unwrap();
}

#[tokio::test]
async fn sessionless_ask_record_and_malformed_effort_error_and_implicit_default_move_fail_closed() {
    let fx = Fixture::new();
    // 1. Sessionless on-disk record carrying `runtimeMode: "approval-required"` fails closed before starting Hermes.
    fs::write(
        fx.records(),
        json!({
            "t-sessionless-ask": {
                "cwd": fx.folder().to_string_lossy(),
                "runtimeMode": "approval-required"
            }
        })
        .to_string(),
    )
    .unwrap();
    let (adapter, _events) = fx.adapter().await;
    let err = adapter
        .send_message(fx.sending("t-sessionless-ask", "m-1", Some("full-access")))
        .await
        .unwrap_err();
    assert_eq!(err, hermes::MODE_NOT_SUPPORTED);
    assert!(
        !fx.frames().iter().any(method("session/new")),
        "sessionless Ask record must fail closed before starting a Hermes session"
    );

    // 2. Malformed `-32601` error missing `message` fails closed instead of taking the older-client fallback.
    fx.script(json!({ "malformedEffortError": true }));
    let mut bad_err_req = fx.sending("t-bad-err", "m-2", Some("full-access"));
    bad_err_req.reasoning_effort = Some("high".into());
    let err = adapter.send_message(bad_err_req).await.unwrap_err();
    assert_eq!(err, hermes::UNANSWERED);
    assert!(!fx.frames().iter().any(method("session/prompt")));

    // 3. Effort reply contradicting `edit_approval_policy` (`"ask"` instead of `"session"`) fails closed.
    fx.script(json!({
        "effortResult": {
            "configOptions": [
                { "id": "reasoning_effort", "currentValue": "high" },
                { "id": "edit_approval_policy", "currentValue": "ask" }
            ]
        }
    }));
    let mut policy_req = fx.sending("t-edit-policy", "m-3", Some("full-access"));
    policy_req.reasoning_effort = Some("high".into());
    let err = adapter.send_message(policy_req).await.unwrap_err();
    assert_eq!(err, hermes::MODE_UNCONFIRMED);
    assert!(!fx.frames().iter().any(method("session/prompt")));
    adapter.disconnect().await.unwrap();

    // 4. Moving an unstarted Codex thread with no saved runtimeMode (implicit default Ask) onto Hermes
    // without explicitly choosing `full-access` is refused even for a host client with `may_answer: true`.
    let data = fx.dir.path().join("coord-default-move");
    fs::create_dir_all(&data).unwrap();
    let codex_data = fx.dir.path().join("codex-default-move");
    fs::create_dir_all(&codex_data).unwrap();

    let mut adapters: std::collections::BTreeMap<String, Arc<dyn ProviderAdapter>> = std::collections::BTreeMap::new();
    adapters.insert("hermes".into(), fx.adapter_unconnected());
    adapters.insert(
        "codex".into(),
        Arc::new(crate::providers::CodexAdapter::new(
            crate::providers::CodexAdapterConfig::fake(
                codex_data,
                concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fakeCodexAppServer.mjs").into(),
            ),
        )),
    );
    let coordinator = crate::coordinator::CoordinatorHandle::spawn(data, "host-1".into(), true, adapters).unwrap();
    let host_client = crate::coordinator::ClientContext {
        client_id: "desktop".into(),
        user: "Sotto".into(),
        may_answer: true,
    };
    let run = |cmd: Value| {
        let coordinator = coordinator.clone();
        let client = host_client.clone();
        async move {
            let map = cmd.as_object().unwrap().clone();
            coordinator.enqueue_command(client, map)?.await.unwrap()
        }
    };
    let _ = run(json!({ "type": "connect", "provider": "codex" })).await.unwrap();
    let connected = run(json!({ "type": "connect", "provider": "hermes" })).await.unwrap();
    let hermes_model = connected["host"]["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["providerId"] == "hermes")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let codex_model = connected["host"]["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["providerId"] == "codex")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let shell = run(json!({
        "type": "create-project",
        "provider": "codex",
        "title": "P",
        "path": fx.folder().to_string_lossy(),
        "useExisting": true
    }))
    .await
    .unwrap();
    let project_id = shell["host"]["projects"][0]["id"].as_str().unwrap().to_string();
    let made = run(json!({
        "type": "create-thread",
        "threadId": "implicit-default",
        "projectId": project_id,
        "title": "Default Mode",
        "modelId": codex_model
    }))
    .await
    .unwrap();
    let created_thread = made["host"]["threads"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == "implicit-default")
        .unwrap();
    assert!(
        created_thread.get("runtimeMode").is_none() || created_thread["runtimeMode"].is_null(),
        "expected Codex implicit default runtimeMode to be absent"
    );

    let res = run(json!({ "type": "configure-thread", "threadId": "implicit-default", "modelId": hermes_model }))
        .await
        .unwrap();
    assert_eq!(res["error"].as_str(), Some(hermes::MODE_NOT_SUPPORTED));
    let thread = res["host"]["threads"].as_array().unwrap().iter().find(|t| t["id"] == "implicit-default").unwrap();
    assert_eq!(thread["providerId"], "codex");

    let _ = run(json!({ "type": "disconnect", "provider": "codex" })).await;
    let _ = run(json!({ "type": "disconnect", "provider": "hermes" })).await;
}
