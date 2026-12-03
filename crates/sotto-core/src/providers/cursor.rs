//! What keeps a Cursor thread on this host no wider than the permission mode it shows, as Node's `cursor.ts` and
//! `cursorModels.ts` do (ADR-0128): Cursor's three modes, the launch flags that give a process its approval mode, and the
//! words a Cursor thread's refusals say. A Cursor process takes its approval mode when it starts, so a thread runs in its
//! mode by having its own process started in it, and a new mode means a new process.

/// A Cursor thread's permission mode (Node's `CURSOR_RUNTIME_MODES`), ordered by how much it lets Cursor do unasked.
/// Allow edits is not one: on Cursor it would do exactly what Ask for approval does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Mode {
    /// Cursor's allowlist with Sotto's rules and no others.
    Ask,
    /// Cursor's own auto-review.
    Auto,
    /// Everything a rule does not deny.
    Full,
}

impl Mode {
    /// Every mode a Cursor thread offers, the one that lets Cursor do least first.
    pub(crate) const ALL: [Mode; 3] = [Mode::Ask, Mode::Auto, Mode::Full];

    /// The mode a chosen or saved mode runs in on Cursor (Node's `cursorRuntimeMode`): one of Cursor's own, or Ask for
    /// approval for anything else, such as the Allow edits a thread continued from another provider may carry, or none.
    pub(crate) fn of(mode: Option<&str>) -> Mode {
        Mode::ALL.into_iter().find(|own| Some(own.id()) == mode).unwrap_or(Mode::Ask)
    }

    /// The runtime mode's ID, as a thread and Node's record name it.
    pub(crate) fn id(self) -> &'static str {
        match self {
            Mode::Ask => "approval-required",
            Mode::Auto => "auto",
            Mode::Full => "full-access",
        }
    }

    /// The flags that start a Cursor process in this mode (Node's `cursorModeArguments`).
    pub(crate) fn arguments(self) -> &'static [&'static str] {
        match self {
            Mode::Ask => &[],
            Mode::Auto => &["--auto-review"],
            Mode::Full => &["--force"],
        }
    }
}

/// What a Cursor action that failed on the wire says in a send: a request Cursor refused or one it never answered, in
/// words, never Cursor's own text or the request's name (Node's `CursorRejected`). Sotto's own sentences pass as they are.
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
    } else if error == RULES_NOT_WRITTEN {
        CONNECT_RULES_NOT_WRITTEN.into()
    } else {
        error
    }
}

fn unanswered(error: &str) -> bool {
    error.starts_with("timeout:") || error.starts_with("ACP process") || error == super::acp::PROCESS_ENDED
}

/// What the reader hands a caller for any request Cursor refused, in Node's words; Cursor's own are never kept.
pub(crate) const REFUSED: &str = "Cursor refused the operation. Review the thread before retrying.";
/// What Sotto says once to a thread that came with Allow edits, which Cursor has not (Node's `CURSOR_ALLOW_EDITS_NOTICE`).
pub(crate) const ALLOW_EDITS_NOTICE: &str = "Cursor has no Allow edits mode, so this thread asks for approval. Cursor still makes edits inside the project folder without asking.";
pub(crate) const MODE_NOT_SUPPORTED: &str = "That permission mode is not supported by this provider.";
pub(crate) const WORKING_MODE_UNCHANGED: &str = "Cursor is working on this thread. Its permission mode is unchanged. Change it once the thread is idle.";
pub(crate) const RECEIVING: &str = "Cursor is already receiving work for this thread. Wait for its delivery result.";
pub(crate) const STILL_WORKING: &str = "Cursor is still working on this thread. Queue this follow-up.";
pub(crate) const REQUEST_PENDING: &str = "Answer Cursor\u{2019}s pending request before sending another message.";
pub(crate) const CONNECT_FIRST: &str = "Connect Cursor before managing threads.";
pub(crate) const CONNECT_FAILED: &str = "Could not connect Cursor. Connect again to retry.";
pub(crate) const SEND_REFUSED: &str = "Cursor turned down a request Sotto made for this thread. Nothing was sent. Your thread and draft are kept. Review the thread\u{2019}s settings, then try again.";
pub(crate) const UNANSWERED: &str = "Cursor stopped answering. Nothing was sent. Your thread and draft are kept. Try again, or reconnect Cursor.";
pub(crate) const SESSION_NOT_MADE: &str = "Cursor did not start a session for this thread. Nothing was sent. Your draft is kept. Try again, or reconnect Cursor.";
pub(crate) const SESSION_NOT_OPENED: &str = "Cursor could not open this thread\u{2019}s saved session. Nothing was sent. Your Sotto history and draft are kept. Start a new thread to carry on; Sotto will not resend earlier work.";
pub(crate) const MODEL_UNCONFIRMED: &str = "Cursor did not confirm this thread\u{2019}s model. Your thread and draft are kept. Choose the model again, then send.";
pub(crate) const THREAD_NOT_SAVED: &str = "Sotto could not save this Cursor thread. Nothing was sent. Your draft is kept. Check access to Sotto\u{2019}s data folder, then try again.";
pub(crate) const CONNECTION_CHANGED: &str = "The Cursor connection changed while this thread was starting. Nothing was sent. Your draft is kept. Try again.";
pub(crate) const MODEL_UNAVAILABLE: &str = "That model or account is unavailable. Choose a ready model; Sotto will not switch your account.";
pub(crate) const EFFORT_UNOFFERED: &str = "That reasoning level is not supported by this model.";
pub(crate) const EFFORT_UNCONFIRMED: &str = "Cursor did not confirm this thread\u{2019}s effort. Your thread and draft are kept. Choose the effort again, then send.";
pub(crate) const SETTINGS_WAIT: &str = "Cursor is working on this thread. Its settings are unchanged. Change them once the thread is idle.";
/// A saved session whose ID is longer than `MAX_SESSION_ID`, which Node's schema can't read, is never opened.
pub(crate) const SAVED_SESSION_UNKEPT: &str = "Sotto can\u{2019}t open this thread\u{2019}s saved Cursor session, because its ID is longer than Sotto keeps. Nothing was sent. Your Sotto history and draft are kept. Start a new thread to carry on.";
pub(crate) const SESSION_UNKEPT: &str = "Cursor started a session Sotto can\u{2019}t keep. Nothing was sent. Your draft is kept. Try again, or reconnect Cursor.";
pub(crate) const RULES_NOT_WRITTEN: &str = "Sotto could not write its rules for Cursor. Nothing was sent. Your draft is kept. Check access to Sotto\u{2019}s data folder, then try again.";
pub(crate) const CONNECT_RULES_NOT_WRITTEN: &str = "Could not connect Cursor. Sotto could not write its rules for Cursor. Check access to Sotto\u{2019}s data folder, then connect again.";
pub(crate) const STORE_UNREADABLE: &str = "Sotto could not read its saved Cursor threads, so nothing was changed or sent. Your draft is kept. Check access to Sotto\u{2019}s data folder, then try again.";
/// The most characters (UTF-16 units, as Node counts them) of a session ID Node's record keeps (`aliasSchema`).
pub(crate) const MAX_SESSION_ID: usize = 256;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mode_cursor_has_not_runs_as_ask_for_approval() {
        for mode in [None, Some("auto-accept-edits"), Some("bypass"), Some("")] {
            assert_eq!(Mode::of(mode), Mode::Ask, "{mode:?}");
        }
        for mode in Mode::ALL {
            assert_eq!(Mode::of(Some(mode.id())), mode);
        }
    }

    #[test]
    fn each_mode_starts_cursor_with_nodes_flags() {
        assert_eq!(Mode::ALL.map(Mode::arguments), [&[][..], &["--auto-review"][..], &["--force"][..]]);
    }

    #[test]
    fn the_narrower_mode_lets_cursor_do_less() {
        assert_eq!(Mode::Full.min(Mode::Ask), Mode::Ask);
        assert_eq!(Mode::Ask.min(Mode::Full), Mode::Ask);
        assert_eq!(Mode::Full.min(Mode::Auto), Mode::Auto);
        assert_eq!(Mode::Auto.min(Mode::Auto), Mode::Auto);
    }
}
