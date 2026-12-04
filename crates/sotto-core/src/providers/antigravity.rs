//! What keeps an Antigravity thread on this host no wider than the permission mode it shows, as Node's
//! `antigravity.ts`, `antigravityModels.ts` and `antigravityRequests.ts` do (ADR-0212): Antigravity's four modes,
//! which session mode each runs in on `agy`, which permission requests Sotto answers once on the thread's behalf,
//! and the plain words Antigravity's refusals say.

use serde_json::Value;

/// An Antigravity thread's permission mode (Node's `ANTIGRAVITY_RUNTIME_MODES`), ordered by Sotto's
/// `RUNTIME_MODE_ORDER` from least to most permitted unasked.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Mode {
    /// `agy` runs in `default`, and every permission request goes to the user.
    Ask,
    /// `agy` runs in `default`, and Sotto allows file edits (`edit`, `delete`, `move`) once; everything else goes to the user.
    AllowEdits,
    /// `agy` runs in its own `auto` mode when offered (otherwise `default`), and every request `agy` still raises goes to the user.
    Auto,
    /// `agy` runs in `default`, and Sotto allows every permission request with an `allow_once` option once; questions always go to the user.
    Full,
}

impl Mode {
    /// Every mode an Antigravity thread can offer, in Sotto's `RUNTIME_MODE_ORDER`.
    pub(crate) const ALL: [Mode; 4] = [Mode::Ask, Mode::AllowEdits, Mode::Auto, Mode::Full];

    /// The exact mode named by `mode`, or `None` for anything Antigravity does not offer.
    pub(crate) fn find(mode: &str) -> Option<Mode> {
        Mode::ALL.into_iter().find(|own| own.id() == mode)
    }

    /// The mode a chosen or saved mode runs in on Antigravity (Node's `antigravityRuntimeMode`): one of Antigravity's
    /// four modes, or Ask for approval for anything else or none.
    pub(crate) fn of(mode: Option<&str>) -> Mode {
        mode.and_then(Mode::find).unwrap_or(Mode::Ask)
    }

    /// The runtime mode's ID, as a thread and Node's `antigravity-threads.json` name it.
    pub(crate) fn id(self) -> &'static str {
        match self {
            Mode::Ask => "approval-required",
            Mode::AllowEdits => "auto-accept-edits",
            Mode::Auto => "auto",
            Mode::Full => "full-access",
        }
    }

    /// The ACP session mode this permission mode runs `agy` in (Node's `antigravitySessionMode`).
    /// `agy` refuses edit-only and run-everything modes over ACP, so every mode except Auto runs in `default`;
    /// Auto runs in `auto` only when the session offers it, and `default` otherwise.
    pub(crate) fn session_mode(self, offers_auto: bool) -> &'static str {
        if self == Mode::Auto && offers_auto { "auto" } else { "default" }
    }

    /// The runtime mode IDs offered by an Antigravity account's models (Node's `antigravityCatalog`).
    pub(crate) fn offered(offers_auto: bool) -> Vec<String> {
        Mode::ALL
            .into_iter()
            .filter(|mode| *mode != Mode::Auto || offers_auto)
            .map(|mode| mode.id().to_string())
            .collect()
    }
}

/// Whether `settings` (from `session/new`, `session/resume`, `session/set_config_option` or `config_option_update`)
/// advertises `agy`'s own `auto` session mode (Node's `antigravityOffersAuto`).
pub(crate) fn offers_auto(settings: &Value) -> bool {
    if settings
        .pointer("/modes/availableModes")
        .and_then(Value::as_array)
        .is_some_and(|modes| modes.iter().any(|entry| entry.get("id").and_then(Value::as_str) == Some("auto")))
    {
        return true;
    }
    let Some(mode_option) = settings
        .get("configOptions")
        .and_then(Value::as_array)
        .and_then(|options| options.iter().find(|entry| entry.get("id").and_then(Value::as_str) == Some("mode")))
    else {
        return false;
    };
    let Some(entries) = mode_option.get("options").and_then(Value::as_array) else {
        return false;
    };
    entries.iter().any(|entry| {
        if let Some(group) = entry.get("options").and_then(Value::as_array) {
            group.iter().any(|choice| choice.get("value").and_then(Value::as_str) == Some("auto"))
        } else {
            entry.get("value").and_then(Value::as_str) == Some("auto")
        }
    })
}

/// Tool kinds that change files, which Allow edits answers once (Node's `EDIT_KINDS` in `antigravityRequests.ts`).
const EDIT_KINDS: &[&str] = &["edit", "delete", "move"];
const QUESTION_PREFIX: &str = "interaction_";
const TEXT_LIMIT: usize = 20_000;
const MAX_OPTIONS: usize = 64;

/// The option ID Sotto answers a `session/request_permission` with for `mode`, or `None` when the request must go to
/// the user (Node's `antigravityPending` + `antigravityAutoAnswer` in `antigravityRequests.ts`).
///
/// - Questions (`elicitation/create`, or `session/request_permission` whose `toolCallId` starts `interaction_`) are
///   never auto-answered.
/// - `allow_always` is never selected; a request with no non-blank `allow_once` option goes to the user.
/// - Under `Mode::Full`, any valid permission request with an `allow_once` option is allowed once.
/// - Under `Mode::AllowEdits`, only `edit`, `delete`, or `move` tool calls with an `allow_once` option are allowed once.
/// - Under `Mode::Ask` and `Mode::Auto`, every request goes to the user.
pub(crate) fn auto_answer(mode: Mode, method: &str, params: &Value) -> Option<String> {
    if method != "session/request_permission" {
        return None;
    }
    if !matches!(mode, Mode::Full | Mode::AllowEdits) {
        return None;
    }
    let session_id = params.get("sessionId").and_then(Value::as_str)?;
    if session_id.is_empty() {
        return None;
    }
    let tool_call = params.get("toolCall")?.as_object()?;
    let tool_call_id = tool_call.get("toolCallId").and_then(Value::as_str)?;
    if tool_call_id.is_empty() || tool_call_id.encode_utf16().count() > MAX_SESSION_ID {
        return None;
    }
    if tool_call_id.starts_with(QUESTION_PREFIX) {
        return None;
    }
    let kind = match tool_call.get("kind") {
        None | Some(Value::Null) => None,
        Some(Value::String(kind)) if kind.encode_utf16().count() <= 64 => Some(kind.as_str()),
        Some(_) => return None,
    };
    let options = params.get("options")?.as_array()?;
    if options.is_empty() || options.len() > MAX_OPTIONS {
        return None;
    }
    for option in options {
        let option = option.as_object()?;
        let option_id = option.get("optionId").and_then(Value::as_str)?;
        let name = option.get("name").and_then(Value::as_str)?;
        let option_kind = option.get("kind").and_then(Value::as_str)?;
        if option_id.encode_utf16().count() > MAX_SESSION_ID
            || name.encode_utf16().count() > TEXT_LIMIT
            || !matches!(option_kind, "allow_once" | "allow_always" | "reject_once" | "reject_always")
        {
            return None;
        }
    }
    let once = options
        .iter()
        .find(|option| {
            option.get("kind").and_then(Value::as_str) == Some("allow_once")
                && option.get("optionId").and_then(Value::as_str).is_some_and(|id| !id.trim().is_empty())
        })?
        .get("optionId")?
        .as_str()?;

    match mode {
        Mode::Full => Some(once.to_string()),
        Mode::AllowEdits if kind.is_some_and(|k| EDIT_KINDS.contains(&k)) => Some(once.to_string()),
        _ => None,
    }
}

/// What an Antigravity action that failed on the wire says in a send or settings change: a request Antigravity
/// refused or one it never answered, in plain words, never Antigravity's own text or the request's name
/// (Node's `AntigravityRejected`). Sotto's own sentences pass as they are.
pub(crate) fn plain(error: String) -> String {
    if error == REFUSED {
        SEND_REFUSED.into()
    } else if unanswered(&error) {
        UNANSWERED.into()
    } else {
        error
    }
}

/// `plain` for connecting, where no thread is involved: Node's connect says only that it could not connect.
pub(crate) fn plain_connect(error: String) -> String {
    if error == REFUSED || unanswered(&error) {
        CONNECT_FAILED.into()
    } else {
        error
    }
}

pub(crate) fn unanswered(error: &str) -> bool {
    error.starts_with("timeout:") || error.starts_with("ACP process") || error == super::acp::PROCESS_ENDED
}

/// What the reader hands a caller for any request Antigravity refused, in Node's words; Antigravity's own are never kept.
pub(crate) const REFUSED: &str = "Antigravity refused the operation. Review the thread before retrying.";
pub(crate) const MODE_NOT_SUPPORTED: &str = "That permission mode is not supported by this provider.";
pub(crate) const RECEIVING: &str = "Antigravity is already receiving work for this thread. Wait for its delivery result.";
pub(crate) const STILL_WORKING: &str = "Antigravity is still working on this thread. Steer it, or queue this follow-up.";
pub(crate) const REQUEST_PENDING: &str = "Answer Antigravity\u{2019}s pending request before sending another message.";
pub(crate) const CONNECT_FIRST: &str = "Connect Antigravity before managing threads.";
pub(crate) const CONNECT_FAILED: &str = "Could not connect Antigravity. Connect again to retry.";
pub(crate) const SEND_REFUSED: &str = "Antigravity turned down a request Sotto made for this thread. Nothing was sent. Your thread and draft are kept. Review the thread\u{2019}s settings, then try again.";
pub(crate) const UNANSWERED: &str = "Antigravity stopped answering. Nothing was sent. Your thread and draft are kept. Try again, or reconnect Antigravity.";
pub(crate) const SESSION_NOT_MADE: &str = "Antigravity did not start a session for this thread. Nothing was sent. Your draft is kept. Try again, or reconnect Antigravity.";
pub(crate) const SESSION_NOT_OPENED: &str = "Antigravity could not open this thread\u{2019}s saved session. Nothing was sent. Your Sotto history and draft are kept. Start a new thread to carry on; Sotto will not resend earlier work.";
pub(crate) const MODEL_UNCONFIRMED: &str = "Antigravity did not confirm this thread\u{2019}s model. Your thread and draft are kept. Choose the model again, then send.";
pub(crate) const EFFORT_UNCONFIRMED: &str = "Antigravity did not confirm this thread\u{2019}s effort. Your thread and draft are kept. Choose the effort again, then send.";
pub(crate) const MODE_UNCONFIRMED: &str = "Antigravity did not confirm this thread\u{2019}s permission mode. Your thread and draft are kept. Choose the mode again, then send.";
pub(crate) const GEMINI_ONLY: &str = "Antigravity threads in Sotto run Gemini models only, under Google\u{2019}s terms. Nothing was sent, and your thread and draft are kept. Choose a Gemini model, then send.";
pub(crate) const THREAD_NOT_SAVED: &str = "Sotto could not save this Antigravity thread. Nothing was sent. Your draft is kept. Check access to Sotto\u{2019}s data folder, then try again.";
pub(crate) const CONNECTION_CHANGED: &str = "Antigravity\u{2019}s connection changed while this thread was starting. Nothing was sent. Your draft is kept. Try again.";
pub(crate) const MODEL_UNAVAILABLE: &str = "That model or account is unavailable. Choose a ready model; Sotto will not switch your account.";
pub(crate) const EFFORT_UNOFFERED: &str = "That reasoning level is not supported by this model.";
pub(crate) const SAVED_SESSION_UNKEPT: &str = "Sotto can\u{2019}t open this thread\u{2019}s saved Antigravity session, because its ID is longer than Sotto keeps. Nothing was sent. Your Sotto history and draft are kept. Start a new thread to carry on.";
pub(crate) const SESSION_UNKEPT: &str = "Antigravity started a session Sotto can\u{2019}t keep. Nothing was sent. Your draft is kept. Try again, or reconnect Antigravity.";
pub(crate) const STORE_UNREADABLE: &str = "Sotto could not read its saved Antigravity threads, so nothing was changed or sent. Your draft is kept. Check access to Sotto\u{2019}s data folder, then try again.";
pub(crate) const ALLOW_ONCE_UNOFFERED: &str = "Antigravity did not offer to allow this once. Nothing was approved.";
/// The most characters (UTF-16 units, as Node counts them) of a session ID Node's record keeps (`aliasSchema`).
pub(crate) const MAX_SESSION_ID: usize = 512;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn unknown_or_missing_modes_fall_back_to_ask_for_approval() {
        for mode in [None, Some("bypass"), Some("plan"), Some("")] {
            assert_eq!(Mode::of(mode), Mode::Ask, "{mode:?}");
        }
        for mode in Mode::ALL {
            assert_eq!(Mode::of(Some(mode.id())), mode);
            assert_eq!(Mode::find(mode.id()), Some(mode));
        }
        assert_eq!(Mode::find("bypass"), None);
    }

    #[test]
    fn narrower_mode_follows_sottos_permission_order() {
        assert_eq!(Mode::Full.min(Mode::Ask), Mode::Ask);
        assert_eq!(Mode::Ask.min(Mode::Full), Mode::Ask);
        assert_eq!(Mode::Full.min(Mode::Auto), Mode::Auto);
        assert_eq!(Mode::Auto.min(Mode::AllowEdits), Mode::AllowEdits);
        assert_eq!(Mode::AllowEdits.min(Mode::Ask), Mode::Ask);
    }

    #[test]
    fn session_mode_maps_auto_only_when_offered_and_everything_else_to_default() {
        assert_eq!(Mode::Ask.session_mode(true), "default");
        assert_eq!(Mode::AllowEdits.session_mode(true), "default");
        assert_eq!(Mode::Full.session_mode(true), "default");
        assert_eq!(Mode::Auto.session_mode(true), "auto");
        assert_eq!(Mode::Auto.session_mode(false), "default");
    }

    #[test]
    fn offers_auto_reads_both_config_options_and_legacy_modes() {
        assert!(offers_auto(&json!({ "modes": { "availableModes": [{ "id": "default" }, { "id": "auto" }] } })));
        assert!(!offers_auto(&json!({ "modes": { "availableModes": [{ "id": "default" }] } })));
        assert!(offers_auto(&json!({ "configOptions": [{ "id": "mode", "options": [{ "value": "default" }, { "value": "auto" }] }] })));
        assert!(!offers_auto(&json!({ "configOptions": [{ "id": "mode", "options": [{ "value": "default" }] }] })));
    }

    #[test]
    fn auto_answer_enforces_mode_and_never_answers_questions_or_allow_always() {
        let options = json!([
            { "optionId": "remember-this", "name": "Allow always", "kind": "allow_always" },
            { "optionId": "allow-once", "name": "Allow", "kind": "allow_once" },
            { "optionId": "reject-once", "name": "Deny", "kind": "reject_once" }
        ]);
        let execute = json!({ "sessionId": "s1", "toolCall": { "toolCallId": "toolu_1", "kind": "execute" }, "options": options });
        assert_eq!(auto_answer(Mode::Ask, "session/request_permission", &execute), None);
        assert_eq!(auto_answer(Mode::Auto, "session/request_permission", &execute), None);
        assert_eq!(auto_answer(Mode::AllowEdits, "session/request_permission", &execute), None);
        assert_eq!(auto_answer(Mode::Full, "session/request_permission", &execute).as_deref(), Some("allow-once"));

        for kind in ["edit", "delete", "move"] {
            let edit = json!({ "sessionId": "s1", "toolCall": { "toolCallId": "toolu_2", "kind": kind }, "options": options });
            assert_eq!(auto_answer(Mode::Ask, "session/request_permission", &edit), None, "{kind}");
            assert_eq!(auto_answer(Mode::Auto, "session/request_permission", &edit), None, "{kind}");
            assert_eq!(auto_answer(Mode::AllowEdits, "session/request_permission", &edit).as_deref(), Some("allow-once"), "{kind}");
            assert_eq!(auto_answer(Mode::Full, "session/request_permission", &edit).as_deref(), Some("allow-once"), "{kind}");
        }

        let question = json!({ "sessionId": "s1", "toolCall": { "toolCallId": "interaction_1", "kind": "other" }, "options": options });
        assert_eq!(auto_answer(Mode::Full, "session/request_permission", &question), None);
        assert_eq!(auto_answer(Mode::Full, "elicitation/create", &execute), None);

        let always_only = json!({
            "sessionId": "s1",
            "toolCall": { "toolCallId": "toolu_3", "kind": "edit" },
            "options": [
                { "optionId": "remember-this", "name": "Allow always", "kind": "allow_always" },
                { "optionId": "reject-once", "name": "Deny", "kind": "reject_once" }
            ]
        });
        assert_eq!(auto_answer(Mode::Full, "session/request_permission", &always_only), None);
        assert_eq!(auto_answer(Mode::AllowEdits, "session/request_permission", &always_only), None);

        let blank_once = json!({
            "sessionId": "s1",
            "toolCall": { "toolCallId": "toolu_4", "kind": "edit" },
            "options": [{ "optionId": "   ", "name": "Allow", "kind": "allow_once" }]
        });
        assert_eq!(auto_answer(Mode::Full, "session/request_permission", &blank_once), None);
    }
}
