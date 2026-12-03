//! What keeps a Cursor thread on this host no wider than the permission mode it shows, as Node's `cursor.ts` and
//! `cursorModels.ts` do (ADR-0128): Cursor's three modes, the launch flags that give a process its approval mode, and the
//! words a Cursor thread's refusals say. A Cursor process takes its approval mode when it starts, so a thread runs in its
//! mode by having its own process started in it, and a new mode means a new process.

/// The permission modes a Cursor thread offers (Node's `CURSOR_RUNTIME_MODES`), the one that lets Cursor do least first.
/// Allow edits is not one: on Cursor it would do exactly what Ask for approval does.
pub(crate) const RUNTIME_MODES: [&str; 3] = ["approval-required", "auto", "full-access"];

/// The mode a chosen or saved mode runs in on Cursor (Node's `cursorRuntimeMode`): one of Cursor's own, or Ask for approval
/// for anything else, such as the Allow edits a thread continued from another provider may carry, or none.
pub(crate) fn runtime_mode(mode: Option<&str>) -> &'static str {
    RUNTIME_MODES.iter().find(|own| Some(**own) == mode).copied().unwrap_or(RUNTIME_MODES[0])
}

/// The flags that start a Cursor process in `mode` (Node's `cursorModeArguments`): none for Ask for approval, which runs
/// Cursor's allowlist, Cursor's own auto-review for Auto, and `--force` for Full access.
pub(crate) fn mode_arguments(mode: &str) -> &'static [&'static str] {
    match mode {
        "auto" => &["--auto-review"],
        "full-access" => &["--force"],
        _ => &[],
    }
}

/// The mode a send runs in where the thread shows one and its saved record another, as a change the host could not save
/// leaves them: the one that lets Cursor do less unasked.
pub(crate) fn narrower(shown: &'static str, saved: &'static str) -> &'static str {
    let reach = |mode: &str| RUNTIME_MODES.iter().position(|own| *own == mode).unwrap_or(0);
    if reach(saved) < reach(shown) { saved } else { shown }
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
    } else {
        error
    }
}

fn unanswered(error: &str) -> bool {
    error.starts_with("timeout:") || error.starts_with("ACP process")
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mode_cursor_has_not_runs_as_ask_for_approval() {
        for mode in [None, Some("auto-accept-edits"), Some("bypass"), Some("")] {
            assert_eq!(runtime_mode(mode), "approval-required", "{mode:?}");
        }
        for mode in RUNTIME_MODES {
            assert_eq!(runtime_mode(Some(mode)), mode);
        }
    }

    #[test]
    fn each_mode_starts_cursor_with_nodes_flags() {
        assert_eq!(RUNTIME_MODES.map(mode_arguments), [&[][..], &["--auto-review"][..], &["--force"][..]]);
    }

    #[test]
    fn the_narrower_mode_lets_cursor_do_less() {
        assert_eq!(narrower("full-access", "approval-required"), "approval-required");
        assert_eq!(narrower("approval-required", "full-access"), "approval-required");
        assert_eq!(narrower("full-access", "auto"), "auto");
        assert_eq!(narrower("auto", "auto"), "auto");
    }
}
