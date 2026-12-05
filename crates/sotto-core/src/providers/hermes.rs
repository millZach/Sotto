//! What keeps a Hermes thread on this host aligned with Node's `hermes.ts` and `hermesModels.ts` (#2973):
//! Full access is the only permission mode Sotto offers or runs on Hermes (`dont_ask` over `session/set_mode`),
//! applied and confirmed before every prompt on thread start, resume, and idle configuration. A thread showing or
//! carrying a narrower or unsupported mode is refused rather than run wider than shown.

use serde_json::Value;

/// Hermes's single permission mode (Node's `HERMES_RUNTIME_MODES`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    /// Hermes's `dont_ask` ACP mode: Full access.
    Full,
}

impl Mode {
    /// Every mode a Hermes thread offers (Node's `HERMES_RUNTIME_MODES`).
    pub(crate) const ALL: [Mode; 1] = [Mode::Full];

    /// The runtime mode's ID, as a thread and Node's record name it.
    pub(crate) fn id(self) -> &'static str {
        match self {
            Mode::Full => "full-access",
        }
    }

    /// The ACP `session/set_mode` `modeId` Sotto sends Hermes (Node's `applySettings`).
    pub(crate) fn acp_mode_id(self) -> &'static str {
        match self {
            Mode::Full => "dont_ask",
        }
    }

    /// Parses a thread's runtime mode as Node's `runtimeModeOf` does: none defaults to Full access, Full access
    /// passes, and any other mode is refused so Hermes never runs wider than asked or shown.
    pub(crate) fn parse(mode: Option<&str>) -> Result<Mode, &'static str> {
        match mode {
            None | Some("full-access") => Ok(Mode::Full),
            Some(_) => Err(MODE_NOT_SUPPORTED),
        }
    }

    /// Parses an explicitly provided mode; anything other than Full access is refused.
    pub(crate) fn parse_explicit(mode: &str) -> Result<Mode, &'static str> {
        Self::parse(Some(mode))
    }
}

/// Validates a saved record's `runtimeMode` JSON value: absent or `null` means legacy Full access,
/// `"full-access"` is allowed, and any other string or non-string value fails closed (ADR-0004).
pub(crate) fn validate_saved_mode(value: Option<&Value>) -> Result<(), &'static str> {
    match value {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(s)) => Mode::parse_explicit(s).map(|_| ()),
        Some(_) => Err(MODE_NOT_SUPPORTED),
    }
}

/// Confirms Hermes's JSON-RPC result for `session/set_mode`.
///
/// ACP's `SetSessionModeResponse` is an empty object `{}` (or `null`), which confirms the mode when no error was
/// returned. If Hermes includes an explicit mode field (`modeId`, `currentModeId`, `modes.currentModeId`, or a
/// `configOptions` entry with `id == "mode"`), it must match `expected.acp_mode_id()`, failing closed otherwise.
/// Unexpected non-object/non-null shapes also fail closed.
pub(crate) fn confirm_set_mode_result(result: &Value, expected: Mode) -> Result<(), &'static str> {
    let want = expected.acp_mode_id();
    match result {
        Value::Null => Ok(()),
        Value::Object(map) => {
            if let Some(reported) = map.get("modeId") {
                if reported.as_str() != Some(want) {
                    return Err(MODE_UNCONFIRMED);
                }
            }
            if let Some(reported) = map.get("currentModeId") {
                if reported.as_str() != Some(want) {
                    return Err(MODE_UNCONFIRMED);
                }
            }
            if let Some(modes) = map.get("modes") {
                let Some(modes_obj) = modes.as_object() else {
                    return Err(MODE_UNCONFIRMED);
                };
                if let Some(reported) = modes_obj.get("currentModeId") {
                    if reported.as_str() != Some(want) {
                        return Err(MODE_UNCONFIRMED);
                    }
                }
            }
            if let Some(config_options) = map.get("configOptions") {
                let Some(options) = config_options.as_array() else {
                    return Err(MODE_UNCONFIRMED);
                };
                for opt in options {
                    let Some(opt) = opt.as_object() else {
                        return Err(MODE_UNCONFIRMED);
                    };
                    if opt.get("id").and_then(Value::as_str) == Some("mode")
                        && opt.get("currentValue").and_then(Value::as_str) != Some(want)
                    {
                        return Err(MODE_UNCONFIRMED);
                    }
                    // Hermes reports its edit approval policy as `edit_approval_policy` (`"session"` for `dont_ask`).
                    if opt.get("id").and_then(Value::as_str) == Some("edit_approval_policy")
                        && opt.get("currentValue").and_then(Value::as_str) != Some("session")
                    {
                        return Err(MODE_UNCONFIRMED);
                    }
                }
            }
            Ok(())
        }
        _ => Err(MODE_UNCONFIRMED),
    }
}

/// Node's `hermesModelValue` (`src/main/agents/hermesModels.ts`): encodes a `<server>/<model>` route for
/// `session/set_model`. Returns `None` for the Rust placeholder `"default"` model or unrouted IDs.
pub(crate) fn model_value(model_id: &str) -> Option<String> {
    let (server, model) = model_id.split_once('/')?;
    if server.is_empty() || model.is_empty() {
        return None;
    }
    if server == "openai-codex" {
        Some(format!("openai-codex:{model}"))
    } else {
        Some(format!("custom:{server}:{model}"))
    }
}

/// Node's `hermesEffortValue` (`src/main/agents/hermesModels.ts`): maps Sotto's `"off"` to Hermes's `"none"`.
pub(crate) fn effort_value(effort: &str) -> &str {
    if effort == "off" { "none" } else { effort }
}

/// Reads Hermes's reported `reasoning_effort` value from a `session/set_config_option` reply
/// (Node's `hermesSettingsOf`), mapping `"none"` back to Sotto's `"off"`. Returns `None` when
/// the reply names no `reasoning_effort` option or its `currentValue` is empty.
pub(crate) fn reported_effort(result: &Value) -> Option<String> {
    result
        .get("configOptions")
        .and_then(Value::as_array)
        .and_then(|opts| opts.iter().find(|opt| opt.get("id").and_then(Value::as_str) == Some("reasoning_effort")))
        .and_then(|opt| opt.get("currentValue"))
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .map(|v| if v == "none" { "off".to_string() } else { v.to_string() })
}

/// What a Hermes action that failed on the wire says in a send or configure: a request Hermes refused or one it
/// never answered, in plain words, never Hermes's own error text (Node's `HermesRejected`). Sotto's own sentences
/// pass through unchanged.
pub(crate) fn plain(error: String) -> String {
    if error == REFUSED || error == METHOD_NOT_FOUND {
        SEND_REFUSED.into()
    } else if unanswered(&error) {
        UNANSWERED.into()
    } else {
        error
    }
}

/// `plain` for connecting, where no thread is involved (Node's `connect`).
pub(crate) fn plain_connect(error: String) -> String {
    if error == REFUSED || error == METHOD_NOT_FOUND || unanswered(&error) {
        CONNECT_FAILED.into()
    } else {
        error
    }
}

fn unanswered(error: &str) -> bool {
    error.starts_with("timeout:")
        || error.starts_with("ACP process")
        || error == super::acp::PROCESS_ENDED
        || error == UNREADABLE_REPLY
}

/// ACP protocol version Node's Hermes adapter requires (`HERMES_ACP_VERSION`).
pub(crate) const ACP_VERSION: i64 = 1;
/// The most UTF-16 code units of a session ID Node's `hermes-threads.json` schema keeps (`aliasSchema`).
pub(crate) const MAX_SESSION_ID: usize = 512;

/// What the reader hands a caller for any request Hermes refused, in Node's words (`HermesRejected`); Hermes's own
/// error text is never published.
pub(crate) const REFUSED: &str = "Hermes refused the operation. Review the thread before retrying.";
/// Internal marker for JSON-RPC `-32601` (Method not found) from Hermes, matching Node's `HermesRejected(-32601)` so
/// older Hermes binaries without `session/set_config_option` degrade only on `-32601`; mapped to `SEND_REFUSED` by
/// `plain` so it is never shown directly.
pub(crate) const METHOD_NOT_FOUND: &str = "hermes:method_not_found";
/// Internal marker for a malformed JSON-RPC reply missing both `result` and `error` (Node's `frameSchema`).
pub(crate) const UNREADABLE_REPLY: &str = "Hermes sent an answer Sotto could not read.";
pub(crate) const MODE_NOT_SUPPORTED: &str = "That permission mode is not supported by this provider.";
pub(crate) const MODE_UNCONFIRMED: &str = "Hermes did not confirm Full access for this thread. Nothing was sent. Your thread and draft are kept. Try again, or reconnect Hermes.";
pub(crate) const MODE_CHANGE_UNCONFIRMED: &str = "Hermes did not confirm Full access for this thread. Its settings are unchanged. Try again, or reconnect Hermes.";
pub(crate) const WORKING_MODE_UNCHANGED: &str = "Hermes is working on this thread. Its permission mode is unchanged. Change it once the thread is idle.";
pub(crate) const RECEIVING: &str = "Hermes is already receiving work for this thread. Wait for its delivery result.";
pub(crate) const STILL_WORKING: &str = "Hermes is still working on this thread. Queue this follow-up.";
pub(crate) const REQUEST_PENDING: &str = "Answer Hermes\u{2019}s pending request before sending another message.";
pub(crate) const CONNECT_FIRST: &str = "Connect Hermes before managing threads.";
pub(crate) const CONNECT_FAILED: &str = "Could not connect Hermes. Connect again to retry.";
pub(crate) const SEND_REFUSED: &str = "Hermes turned down a request Sotto made for this thread. Nothing was sent. Your thread and draft are kept. Review the thread\u{2019}s settings, then try again.";
pub(crate) const UNANSWERED: &str = "Hermes stopped answering. Nothing was sent. Your thread and draft are kept. Try again, or reconnect Hermes.";
pub(crate) const SESSION_NOT_MADE: &str = "Hermes did not start a session for this thread. Nothing was sent. Your draft is kept. Try again, or reconnect Hermes.";
pub(crate) const SESSION_NOT_OPENED: &str = "Hermes could not open this thread\u{2019}s saved session. Nothing was sent. Your Sotto history and draft are kept. Start a new thread to carry on; Sotto will not resend earlier work.";
pub(crate) const THREAD_NOT_SAVED: &str = "Sotto could not save this Hermes thread. Nothing was sent. Your draft is kept. Check access to Sotto\u{2019}s data folder, then try again.";
pub(crate) const RECORD_NOT_PUT_BACK: &str = "Hermes stopped before it took this message, and Sotto could not restore this thread\u{2019}s saved record. Nothing was sent. Your draft is kept. Check access to Sotto\u{2019}s data folder, then try again.";
pub(crate) const CONNECTION_CHANGED: &str = "The Hermes connection changed while this thread was starting. Nothing was sent. Your draft is kept. Try again.";
pub(crate) const SETTINGS_WAIT: &str = "Hermes is working on this thread. Its settings are unchanged. Change them once the thread is idle.";
pub(crate) const SAVED_SESSION_UNKEPT: &str = "Sotto can\u{2019}t open this thread\u{2019}s saved Hermes session, because its ID is longer than Sotto keeps. Nothing was sent. Your Sotto history and draft are kept. Start a new thread to carry on.";
pub(crate) const SESSION_UNKEPT: &str = "Hermes started a session Sotto can\u{2019}t keep. Nothing was sent. Your draft is kept. Try again, or reconnect Hermes.";
pub(crate) const STORE_UNREADABLE: &str = "Sotto could not read its saved Hermes threads, so nothing was changed or sent. Your draft is kept. Check access to Sotto\u{2019}s data folder, then try again.";
pub(crate) const UNSUPPORTED_PROTOCOL: &str = "Sotto speaks ACP 1, and this Hermes client did not answer ACP 1. Update Hermes, then connect again. Your threads are kept.";

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_full_access_is_offered_and_accepted() {
        assert_eq!(Mode::ALL.map(Mode::id), ["full-access"]);
        assert_eq!(Mode::Full.acp_mode_id(), "dont_ask");
        assert_eq!(Mode::parse(None), Ok(Mode::Full));
        assert_eq!(Mode::parse(Some("full-access")), Ok(Mode::Full));
        assert_eq!(Mode::parse_explicit("full-access"), Ok(Mode::Full));
        for unsupported in ["approval-required", "auto-accept-edits", "auto", "bypass", ""] {
            assert_eq!(Mode::parse(Some(unsupported)), Err(MODE_NOT_SUPPORTED), "{unsupported}");
            assert_eq!(Mode::parse_explicit(unsupported), Err(MODE_NOT_SUPPORTED), "{unsupported}");
        }
        assert_eq!(validate_saved_mode(None), Ok(()));
        assert_eq!(validate_saved_mode(Some(&Value::Null)), Ok(()));
        assert_eq!(validate_saved_mode(Some(&json!("full-access"))), Ok(()));
        assert_eq!(validate_saved_mode(Some(&json!("approval-required"))), Err(MODE_NOT_SUPPORTED));
        assert_eq!(validate_saved_mode(Some(&json!(true))), Err(MODE_NOT_SUPPORTED));
        assert_eq!(validate_saved_mode(Some(&json!(42))), Err(MODE_NOT_SUPPORTED));
    }

    #[test]
    fn confirm_set_mode_result_accepts_empty_or_matching_and_rejects_mismatch() {
        for ok in [
            json!({}),
            Value::Null,
            json!({ "modeId": "dont_ask" }),
            json!({ "currentModeId": "dont_ask" }),
            json!({ "modes": { "currentModeId": "dont_ask" } }),
            json!({ "configOptions": [{ "id": "mode", "currentValue": "dont_ask" }] }),
        ] {
            assert_eq!(confirm_set_mode_result(&ok, Mode::Full), Ok(()), "{ok}");
        }
        for bad in [
            json!({ "modeId": "ask" }),
            json!({ "modeId": null }),
            json!({ "currentModeId": "default" }),
            json!({ "modes": { "currentModeId": "ask" } }),
            json!({ "modes": "dont_ask" }),
            json!({ "configOptions": "dont_ask" }),
            json!({ "configOptions": null }),
            json!({ "configOptions": ["mode"] }),
            json!({ "configOptions": [{ "id": "mode", "currentValue": "ask" }] }),
            json!({ "configOptions": [{ "id": "edit_approval_policy", "currentValue": "ask" }] }),
            json!("dont_ask"),
            json!(true),
            json!([]),
        ] {
            assert_eq!(confirm_set_mode_result(&bad, Mode::Full), Err(MODE_UNCONFIRMED), "{bad}");
        }
    }

    #[test]
    fn model_and_effort_mapping_match_node() {
        assert_eq!(model_value("openai-codex/gpt-5.4").as_deref(), Some("openai-codex:gpt-5.4"));
        assert_eq!(model_value("own-spark/deepseek-v4").as_deref(), Some("custom:own-spark:deepseek-v4"));
        assert_eq!(model_value("default"), None);
        assert_eq!(model_value("/model"), None);
        assert_eq!(model_value("server/"), None);
        assert_eq!(effort_value("off"), "none");
        assert_eq!(effort_value("high"), "high");
        assert_eq!(effort_value("default"), "default");
        assert_eq!(reported_effort(&json!({})), None);
        assert_eq!(
            reported_effort(&json!({ "configOptions": [{ "id": "reasoning_effort", "currentValue": "low" }] })).as_deref(),
            Some("low")
        );
        assert_eq!(
            reported_effort(&json!({ "configOptions": [{ "id": "reasoning_effort", "currentValue": "none" }] })).as_deref(),
            Some("off")
        );
        assert_eq!(
            reported_effort(&json!({ "configOptions": [{ "id": "reasoning_effort", "currentValue": "" }] })),
            None
        );
    }

    #[test]
    fn plain_hides_wire_and_protocol_details() {
        assert_eq!(plain(REFUSED.into()), SEND_REFUSED);
        assert_eq!(plain("timeout:session/set_mode".into()), UNANSWERED);
        assert_eq!(plain("ACP process exited before answering.".into()), UNANSWERED);
        assert_eq!(plain(MODE_NOT_SUPPORTED.into()), MODE_NOT_SUPPORTED);
        assert_eq!(plain_connect(REFUSED.into()), CONNECT_FAILED);
        assert_eq!(plain_connect("timeout:initialize".into()), CONNECT_FAILED);
        assert_eq!(plain_connect(UNSUPPORTED_PROTOCOL.into()), UNSUPPORTED_PROTOCOL);
    }
}
