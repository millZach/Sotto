//! What keeps a Grok Build thread on this host no wider than the permission mode it shows, as Node's `grok.ts` does:
//! Grok's three modes, the explicit `_meta` policy flags sent on `session/new` and `session/load`, validation of Grok's
//! handshake, session lifecycle and model confirmation replies, and the plain words a Grok refusal says.
//!
//! Grok 1.0.5+ applies session `_meta` (`yoloMode`, `autoMode`) only when a session starts or loads while not resident.
//! A resident session can gain always-approve from `session/load` but never loses it, so changing permission modes closes
//! the session with `_x.ai/session/close` first (or stops the process) before loading with the new `_meta`.

use std::cmp::Ordering;
use std::collections::HashMap;

use serde_json::{json, Value};
use uuid::Uuid;

/// The oldest Grok CLI version Sotto drives (Node's `GROK_CLI_VERSION`, ADR-0042).
pub(crate) const CLI_VERSION: &str = "1.0.5";
/// The ACP protocol version Sotto speaks with Grok Build (Node's `GROK_ACP_VERSION`).
pub(crate) const ACP_VERSION: i64 = 1;

/// A Grok Build thread's permission mode (Node's `grokRuntimeModes`), ordered by how much it lets Grok do unasked.
/// Allow edits is not one: Grok has no per-session `_meta` flag for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Mode {
    /// Ask before acting (`{ yoloMode: false, autoMode: false }`, native `default`).
    Ask,
    /// Grok's own auto mode (`{ yoloMode: false, autoMode: true }`, native `auto`).
    Auto,
    /// Always approve (`{ yoloMode: true, autoMode: false }`, native `bypassPermissions`).
    Full,
}

impl Mode {
    /// Every mode a Grok Build thread offers, narrowest first.
    pub(crate) const ALL: [Mode; 3] = [Mode::Ask, Mode::Auto, Mode::Full];

    /// Strict parse for an explicit permission mode chosen by the user or a command (Node's `grokRuntimeMode`).
    /// Unsupported modes such as `auto-accept-edits` return `None`.
    pub(crate) fn parse(mode: &str) -> Option<Mode> {
        match mode {
            "approval-required" => Some(Mode::Ask),
            "auto" => Some(Mode::Auto),
            "full-access" => Some(Mode::Full),
            _ => None,
        }
    }

    /// Reads an optional or legacy stored mode, defaulting to Ask for approval (Node's `alias.runtimeMode ?? 'approval-required'`).
    pub(crate) fn of(mode: Option<&str>) -> Mode {
        mode.and_then(Mode::parse).unwrap_or(Mode::Ask)
    }

    /// The Sotto runtime mode ID, as a thread and `grok-threads.json` name it.
    pub(crate) fn id(self) -> &'static str {
        match self {
            Mode::Ask => "approval-required",
            Mode::Auto => "auto",
            Mode::Full => "full-access",
        }
    }

    /// The native permission mode ID Grok reports for this policy (`default`, `auto`, `bypassPermissions`).
    pub(crate) fn native_id(self) -> &'static str {
        match self {
            Mode::Ask => "default",
            Mode::Auto => "auto",
            Mode::Full => "bypassPermissions",
        }
    }

    /// The explicit `_meta` policy flags sent on `session/new` and `session/load` (Node's `sessionPolicy`).
    /// Both flags are always explicit booleans and never both true.
    pub(crate) fn policy_meta(self) -> Value {
        json!({
            "yoloMode": self == Mode::Full,
            "autoMode": self == Mode::Auto,
        })
    }
}

/// Validated catalog facts returned by `session/load` (Node's `confirmLoad`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LoadedSession {
    pub(crate) current_model_id: String,
    pub(crate) model_efforts: HashMap<String, String>,
}

impl LoadedSession {
    pub(crate) fn model_effort(&self, model_id: &str) -> Option<&str> {
        self.model_efforts.get(model_id).map(String::as_str)
    }
}

/// Matches Node's `/api.?key/iu`: `api` followed by an optional single character and `key`, ASCII case-insensitively.
fn mentions_api_key(id: &str) -> bool {
    let chars: Vec<char> = id.chars().map(|c| c.to_ascii_lowercase()).collect();
    for start in 0..chars.len() {
        if chars.get(start..start + 3) != Some(&['a', 'p', 'i']) {
            continue;
        }
        if chars.get(start + 3..start + 6) == Some(&['k', 'e', 'y'])
            || chars.get(start + 4..start + 7) == Some(&['k', 'e', 'y'])
        {
            return true;
        }
    }
    false
}

/// Validates a Grok `catalogSchema` (`models` or `_meta.modelState`), returning `(currentModelId, model -> reasoningEffort)`.
fn validate_catalog(catalog: &Value) -> Result<LoadedSession, String> {
    let current = catalog
        .get("currentModelId")
        .and_then(Value::as_str)
        .ok_or_else(|| INVALID_RESPONSE.to_string())?
        .to_string();
    let models = catalog
        .get("availableModels")
        .and_then(Value::as_array)
        .filter(|list| !list.is_empty())
        .ok_or_else(|| INVALID_RESPONSE.to_string())?;
    let mut model_efforts = HashMap::new();
    for model in models {
        let model_id = model
            .get("modelId")
            .and_then(Value::as_str)
            .ok_or_else(|| INVALID_RESPONSE.to_string())?;
        if model.get("name").and_then(Value::as_str).is_none() {
            return Err(INVALID_RESPONSE.into());
        }
        if let Some(effort) = model
            .get("_meta")
            .and_then(|meta| meta.get("reasoningEffort"))
            .and_then(Value::as_str)
        {
            model_efforts.insert(model_id.to_string(), effort.to_string());
        }
    }
    Ok(LoadedSession {
        current_model_id: current,
        model_efforts,
    })
}

/// Checks Grok's `initialize` response against Node's `initializeSchema` and `clientRefusal` (`grok.ts`).
pub(crate) fn validate_initialize(init: &Value) -> Result<(), String> {
    let protocol = init
        .get("protocolVersion")
        .and_then(Value::as_i64)
        .ok_or_else(|| INVALID_RESPONSE.to_string())?;
    if init
        .get("agentCapabilities")
        .and_then(|caps| caps.get("loadSession"))
        .and_then(Value::as_bool)
        != Some(true)
    {
        return Err(INVALID_RESPONSE.into());
    }
    let auth_methods = init
        .get("authMethods")
        .and_then(Value::as_array)
        .ok_or_else(|| INVALID_RESPONSE.to_string())?;
    let mut auth_ids = Vec::with_capacity(auth_methods.len());
    for entry in auth_methods {
        let id = entry
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| INVALID_RESPONSE.to_string())?;
        auth_ids.push(id);
    }
    let meta = init
        .get("_meta")
        .and_then(Value::as_object)
        .ok_or_else(|| INVALID_RESPONSE.to_string())?;
    let version = meta
        .get("agentVersion")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty() && v.len() <= 64)
        .ok_or_else(|| INVALID_RESPONSE.to_string())?;
    let model_state = meta.get("modelState").ok_or_else(|| INVALID_RESPONSE.to_string())?;
    let _ = validate_catalog(model_state)?;

    if protocol != ACP_VERSION {
        return Err(format!(
            "Could not connect Grok. Sotto speaks ACP {ACP_VERSION}, and this client answered ACP {protocol}. Install a Grok Build version Sotto supports, then connect again."
        ));
    }
    if crate::provider_clients::compare_client_versions(version, CLI_VERSION) == Ordering::Less {
        return Err(format!(
            "Could not connect Grok. Grok CLI {CLI_VERSION} or newer is required, and this client is {version}. Update Grok Build, then connect again."
        ));
    }
    if auth_ids.iter().any(|id| mentions_api_key(id)) {
        return Err(API_KEY_UNSUPPORTED.into());
    }
    if !auth_ids.contains(&"cached_token") {
        return Err(SIGNED_OUT.into());
    }
    Ok(())
}

/// Every permission mode field present on a `session/new` or `session/load` reply must match `expected`;
/// conflicting or mismatched fields fail closed.
fn check_reported_mode(value: &Value, expected: Mode) -> Result<(), String> {
    for pointer in ["/modes/currentModeId", "/_meta/permissionMode", "/_meta/mode"] {
        if let Some(reported) = value.pointer(pointer) {
            if reported.as_str() != Some(expected.native_id()) {
                return Err(MODE_UNCONFIRMED.into());
            }
        }
    }
    Ok(())
}

/// Whether `sid` is a canonical hyphenated UUID string, matching Node's `z.string().uuid()` so a saved record
/// survives a rollback to Node (ADR-0214).
fn is_canonical_uuid(sid: &str) -> bool {
    sid.len() == 36
        && Uuid::parse_str(sid)
            .is_ok_and(|parsed| parsed.hyphenated().to_string().eq_ignore_ascii_case(sid))
}

/// Validates a `session/new` reply against Node's `newSessionResponse` and checks every reported permission mode.
pub(crate) fn validate_session_new(value: &Value, expected_mode: Mode) -> Result<(String, LoadedSession), String> {
    let sid = value
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|sid| is_canonical_uuid(sid))
        .ok_or_else(|| SESSION_NOT_MADE.to_string())?
        .to_string();
    let models = value.get("models").ok_or_else(|| SESSION_NOT_MADE.to_string())?;
    let catalog = validate_catalog(models).map_err(|_| SESSION_NOT_MADE.to_string())?;
    check_reported_mode(value, expected_mode)?;
    Ok((sid, catalog))
}

/// Validates a `session/load` reply against Node's `confirmLoad` and checks any reported permission mode.
pub(crate) fn validate_session_load(value: &Value, expected_session_id: &str, expected_mode: Mode) -> Result<LoadedSession, String> {
    let echoed_sid = value
        .pointer("/_meta/sessionId")
        .and_then(Value::as_str);
    if echoed_sid != Some(expected_session_id) {
        return Err(SESSION_NOT_OPENED.into());
    }
    let models = value.get("models").ok_or_else(|| SESSION_NOT_OPENED.to_string())?;
    let catalog = validate_catalog(models).map_err(|_| SESSION_NOT_OPENED.to_string())?;
    check_reported_mode(value, expected_mode)?;
    Ok(catalog)
}

/// Validates a `_x.ai/session/close` reply against Node's `closeSessionResponse`.
pub(crate) fn validate_session_close(value: &Value) -> Result<(), String> {
    let success = value.pointer("/result/success").and_then(Value::as_bool);
    let outcome = value.pointer("/result/outcome").and_then(Value::as_str);
    if success == Some(true) && matches!(outcome, Some("closed" | "notResident")) {
        Ok(())
    } else {
        Err(CLOSE_UNCONFIRMED.into())
    }
}

/// Validates a `session/set_model` reply against Node's `_meta.model.Ok === modelId`.
pub(crate) fn validate_set_model(value: &Value, expected_model_id: &str) -> Result<(), String> {
    if value.pointer("/_meta/model/Ok").and_then(Value::as_str) == Some(expected_model_id) {
        Ok(())
    } else {
        Err(MODEL_UNCONFIRMED.into())
    }
}

/// What a Grok action that failed on the wire says in a send or settings change: never Grok's own raw error text or
/// internal timeout codes. Sotto's own plain sentences pass as they are.
pub(crate) fn plain(error: String) -> String {
    if error == REJECTED {
        SEND_REFUSED.into()
    } else if unanswered(&error) {
        UNANSWERED.into()
    } else {
        error
    }
}

/// `plain` for connecting, where no thread is involved.
pub(crate) fn plain_connect(error: String) -> String {
    if error == REJECTED || unanswered(&error) {
        CONNECT_FAILED.into()
    } else if error == INVALID_RESPONSE {
        CONNECT_INVALID_RESPONSE.into()
    } else {
        error
    }
}

fn unanswered(error: &str) -> bool {
    error.starts_with("timeout:") || error.starts_with("ACP process") || error == super::acp::PROCESS_ENDED
}

/// What the reader hands a caller for any request Grok refused (Node's `GrokRejected`); Grok's own words are never kept.
pub(crate) const REJECTED: &str = "Grok rejected the operation. Review the thread before retrying.";
pub(crate) const INVALID_RESPONSE: &str = "Grok Build sent an unreadable response. Nothing was sent. Try again, or reconnect Grok Build.";
pub(crate) const CONNECT_INVALID_RESPONSE: &str = "Could not connect Grok. Grok Build sent an unreadable response. Connect again to retry.";
pub(crate) const SIGNED_OUT: &str = "Could not connect Grok. Sign in to Grok Build on this machine, then connect it again.";
pub(crate) const API_KEY_UNSUPPORTED: &str = "Could not connect Grok. Grok must be signed in to its own subscription; Sotto never connects it with an API key.";
pub(crate) const MODE_NOT_SUPPORTED: &str = "That permission mode is not supported by this provider.";
pub(crate) const ONLY_PERMISSIONS: &str = "Grok cannot change the model or reasoning level of an existing thread in Sotto yet. Only the permission mode can be changed.";
pub(crate) const WORKING_MODE_UNCHANGED: &str = "Wait for this Grok thread to finish and answer its pending requests before changing its permission mode.";
pub(crate) const BACKGROUND_WORK: &str = "This Grok thread has background work still running. Wait for it to finish before changing its permission mode. Nothing was changed.";
pub(crate) const PENDING_MODE_UNCONFIRMED: &str = "Grok has not confirmed this thread\u{2019}s permission mode. Choose the permission mode again before sending.";
pub(crate) const RECEIVING: &str = "Grok is already receiving work for this thread. Wait for its delivery result.";
pub(crate) const STILL_WORKING: &str = "Grok is already running a prompt in this thread.";
pub(crate) const REQUEST_PENDING: &str = "Answer the pending Grok request before sending another prompt.";
pub(crate) const CONNECT_FIRST: &str = "Connect Grok before managing threads.";
pub(crate) const CONNECT_FAILED: &str = "Could not connect Grok. Connect again to retry.";
pub(crate) const SEND_REFUSED: &str = "Grok Build turned down a request Sotto made for this thread. Nothing was sent. Your thread and draft are kept. Review the thread\u{2019}s settings, then try again.";
pub(crate) const UNANSWERED: &str = "Grok Build stopped answering. Nothing was sent. Your thread and draft are kept. Try again, or reconnect Grok Build.";
pub(crate) const SESSION_NOT_MADE: &str = "Grok Build did not start a session for this thread. Nothing was sent. Your draft is kept. Try again, or reconnect Grok Build.";
pub(crate) const SESSION_NOT_OPENED: &str = "Grok Build could not open this thread\u{2019}s saved session. Nothing was sent. Your Sotto history and draft are kept. Start a new thread to carry on; Sotto will not resend earlier work.";
pub(crate) const CLOSE_UNCONFIRMED: &str = "Grok Build did not confirm closing this thread\u{2019}s session before applying the new permission mode. Nothing was sent. Try again, or reconnect Grok Build.";
pub(crate) const MODE_UNCONFIRMED: &str = "Grok Build did not confirm this thread\u{2019}s permission mode. Nothing was sent. Your thread and draft are kept. Try again, or reconnect Grok Build.";
pub(crate) const MODE_CHANGED: &str = "Grok Build changed this thread\u{2019}s permission mode on its own, so Sotto stopped its session. Nothing was sent. Your thread and draft are kept. Try again.";
pub(crate) const MODEL_UNCONFIRMED: &str = "Grok Build did not confirm this thread\u{2019}s model. Nothing was sent. Your thread and draft are kept. Choose the model again, then send.";
pub(crate) const EFFORT_UNCONFIRMED: &str = "Grok did not confirm the requested reasoning effort. Nothing was sent. Your thread and draft are kept. Try again.";
pub(crate) const THREAD_NOT_SAVED: &str = "Sotto could not save this Grok Build thread. Nothing was sent. Your draft is kept. Check access to Sotto\u{2019}s data folder, then try again.";
pub(crate) const CONNECTION_CHANGED: &str = "The Grok Build connection changed while this thread was starting. Nothing was sent. Your draft is kept. Try again.";
pub(crate) const STORE_UNREADABLE: &str = "Sotto could not read its saved Grok Build threads, so nothing was changed or sent. Your draft is kept. Check access to Sotto\u{2019}s data folder, then try again.";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grok_modes_parse_strictly_and_order_narrowest_first() {
        assert_eq!(Mode::parse("approval-required"), Some(Mode::Ask));
        assert_eq!(Mode::parse("auto"), Some(Mode::Auto));
        assert_eq!(Mode::parse("full-access"), Some(Mode::Full));
        for unsupported in ["auto-accept-edits", "bypass", "", "default"] {
            assert_eq!(Mode::parse(unsupported), None, "{unsupported}");
            assert_eq!(Mode::of(Some(unsupported)), Mode::Ask, "{unsupported}");
        }
        assert_eq!(Mode::of(None), Mode::Ask);
        assert_eq!(Mode::Full.min(Mode::Ask), Mode::Ask);
        assert_eq!(Mode::Full.min(Mode::Auto), Mode::Auto);
        assert_eq!(Mode::Auto.min(Mode::Ask), Mode::Ask);
    }

    #[test]
    fn policy_meta_sets_both_booleans_and_never_both_true() {
        assert_eq!(Mode::Ask.policy_meta(), json!({ "yoloMode": false, "autoMode": false }));
        assert_eq!(Mode::Auto.policy_meta(), json!({ "yoloMode": false, "autoMode": true }));
        assert_eq!(Mode::Full.policy_meta(), json!({ "yoloMode": true, "autoMode": false }));
    }

    #[test]
    fn initialize_validation_matches_nodes_client_refusals() {
        let valid = || {
            json!({
                "protocolVersion": 1,
                "agentCapabilities": { "loadSession": true, "mcpCapabilities": { "http": true } },
                "authMethods": [{ "id": "cached_token" }],
                "_meta": {
                    "agentVersion": "1.0.5",
                    "modelState": {
                        "currentModelId": "grok-4",
                        "availableModels": [{ "modelId": "grok-4", "name": "Grok 4" }]
                    }
                }
            })
        };
        assert!(validate_initialize(&valid()).is_ok());

        let mut old = valid();
        old["_meta"]["agentVersion"] = json!("1.0.4");
        assert!(validate_initialize(&old).unwrap_err().contains("1.0.5"));

        let mut api_key = valid();
        api_key["authMethods"] = json!([{ "id": "cached_token" }, { "id": "api_key" }]);
        assert_eq!(validate_initialize(&api_key).unwrap_err(), API_KEY_UNSUPPORTED);

        let mut signed_out = valid();
        signed_out["authMethods"] = json!([{ "id": "grok.com" }]);
        assert_eq!(validate_initialize(&signed_out).unwrap_err(), SIGNED_OUT);

        let mut bad_proto = valid();
        bad_proto["protocolVersion"] = json!(2);
        assert!(validate_initialize(&bad_proto).unwrap_err().contains("ACP 2"));
    }

    #[test]
    fn session_and_close_validators_fail_closed_on_mismatches() {
        let sid = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
        let catalog = json!({
            "currentModelId": "grok-4",
            "availableModels": [{ "modelId": "grok-4", "name": "Grok 4", "_meta": { "reasoningEffort": "high" } }]
        });
        assert!(validate_session_new(&json!({ "sessionId": sid, "models": catalog }), Mode::Ask).is_ok());
        assert_eq!(
            validate_session_new(&json!({ "sessionId": "not-a-uuid", "models": catalog }), Mode::Ask).unwrap_err(),
            SESSION_NOT_MADE
        );
        // Unhyphenated UUIDs are rejected because Node's `z.string().uuid()` rejects them on rollback.
        assert_eq!(
            validate_session_new(&json!({ "sessionId": "1b4e28ba2fa141d2883f0016d3cca427", "models": catalog }), Mode::Ask).unwrap_err(),
            SESSION_NOT_MADE
        );
        assert_eq!(
            validate_session_new(
                &json!({ "sessionId": sid, "models": catalog, "_meta": { "permissionMode": "bypassPermissions" } }),
                Mode::Ask
            )
            .unwrap_err(),
            MODE_UNCONFIRMED
        );
        // Conflicting mode fields must fail closed even when the first field matches.
        assert_eq!(
            validate_session_new(
                &json!({
                    "sessionId": sid,
                    "models": catalog,
                    "modes": { "currentModeId": "default" },
                    "_meta": { "permissionMode": "bypassPermissions" }
                }),
                Mode::Ask
            )
            .unwrap_err(),
            MODE_UNCONFIRMED
        );
        assert!(validate_session_load(&json!({ "models": catalog, "_meta": { "sessionId": sid } }), sid, Mode::Auto).is_ok());
        assert_eq!(
            validate_session_load(&json!({ "models": catalog, "_meta": { "sessionId": "other" } }), sid, Mode::Auto).unwrap_err(),
            SESSION_NOT_OPENED
        );
        assert_eq!(
            validate_session_load(
                &json!({
                    "models": catalog,
                    "modes": { "currentModeId": "default" },
                    "_meta": { "sessionId": sid, "permissionMode": "bypassPermissions" }
                }),
                sid,
                Mode::Ask
            )
            .unwrap_err(),
            MODE_UNCONFIRMED
        );
        assert!(validate_session_close(&json!({ "result": { "success": true, "outcome": "closed" } })).is_ok());
        assert!(validate_session_close(&json!({ "result": { "success": true, "outcome": "notResident" } })).is_ok());
        assert_eq!(
            validate_session_close(&json!({ "result": { "success": false, "outcome": "closed" } })).unwrap_err(),
            CLOSE_UNCONFIRMED
        );
        assert_eq!(
            validate_session_close(&json!({ "result": { "success": true, "outcome": "stillResident" } })).unwrap_err(),
            CLOSE_UNCONFIRMED
        );
        assert!(validate_set_model(&json!({ "_meta": { "model": { "Ok": "grok-4" } } }), "grok-4").is_ok());
        assert_eq!(
            validate_set_model(&json!({ "_meta": { "model": { "Ok": "other" } } }), "grok-4").unwrap_err(),
            MODEL_UNCONFIRMED
        );
    }
}
