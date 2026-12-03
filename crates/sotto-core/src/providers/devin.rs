//! What keeps a Devin thread on this host no wider than the permission it shows, as Node's `devin.ts` and `devinPolicy.ts`
//! do (ADR-0017, ADR-0022): Devin's own modes with what each one allows, the owned approval profile every Devin process
//! starts with and reads back, the native configuration and integrations a session must not load, and the slash words a
//! prompt may start with. What Devin may do unasked is written in the profile, never inferred from the mode's name.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Map, Value};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::cli_lookup::ResolvedCli;
use crate::git_local::js_space;

/// The Devin CLI version Sotto checked (Node's `DEVIN_CLI_VERSION`).
pub(crate) const CLI_VERSION: &str = "3000.14.30821";

/// What a thread's profile lets Devin do unasked; everything else is asked, every time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Allowance {
    Nothing,
    Edits,
    Everything,
}

impl Allowance {
    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::Nothing => "nothing",
            Self::Edits => "edits",
            Self::Everything => "everything",
        }
    }

    /// How much this allowance lets Devin do unasked, so two can be compared.
    fn reach(self) -> u8 {
        match self {
            Self::Nothing => 0,
            Self::Edits => 1,
            Self::Everything => 2,
        }
    }
}

/// Node's `RUNTIME_OF_ALLOWANCE`, by the allowance's own name, as a provider mode's `allows` carries it.
pub(crate) fn runtime_of_allowance(allows: &str) -> Option<&'static str> {
    match allows {
        "nothing" => Some("approval-required"),
        "edits" => Some("auto-accept-edits"),
        "everything" => Some("full-access"),
        _ => None,
    }
}

/// One setting the permission chip offers for a Devin thread (Node's `DEVIN_MODES`).
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Mode {
    pub(crate) id: &'static str,
    pub(crate) devin_mode: &'static str,
    pub(crate) allows: Allowance,
    name: &'static str,
    description: &'static str,
    asks: &'static str,
}

const ASKS_EVERYTHING: &str = "Sotto asks before every edit, command and fetch.";
const ASKS_ACTIONS: &str = "Sotto asks before every command and fetch.";

/// Devin's own modes, each with the allowance Sotto writes into the owned profile so the mode means what it says, plus
/// `ask-first`, which is Devin coding with Sotto asking about everything. That one comes first because it is what a thread
/// starts on, and what a thread with no mode recorded keeps.
pub(crate) const MODES: [Mode; 6] = [
    Mode { id: "ask-first", devin_mode: "accept-edits", allows: Allowance::Nothing, name: "Ask first",
        description: "Devin writes code and Sotto asks you first.", asks: ASKS_EVERYTHING },
    Mode { id: "accept-edits", devin_mode: "accept-edits", allows: Allowance::Edits, name: "Code",
        description: "Write and edit code.", asks: ASKS_ACTIONS },
    Mode { id: "smart", devin_mode: "smart", allows: Allowance::Edits, name: "Smart",
        description: "Auto-approve actions the model judges safe.", asks: ASKS_ACTIONS },
    Mode { id: "plan", devin_mode: "plan", allows: Allowance::Nothing, name: "Plan",
        description: "Plan changes before implementing.", asks: ASKS_EVERYTHING },
    Mode { id: "ask", devin_mode: "ask", allows: Allowance::Nothing, name: "Ask",
        description: "Answer questions without code changes.", asks: ASKS_EVERYTHING },
    Mode { id: "bypass", devin_mode: "bypass", allows: Allowance::Everything, name: "Bypass permissions",
        description: "Auto-approve all tool calls.", asks: "Sotto asks about nothing. Devin acts without asking you." },
];

/// The mode by its ID, where Sotto offers one by it.
pub(crate) fn find_mode(id: &str) -> Option<&'static Mode> {
    MODES.iter().find(|mode| mode.id == id)
}

/// Node's `modeOf`: an unknown or missing mode is the asking one, never a more permissive guess.
pub(crate) fn mode_of(id: Option<&str>) -> &'static Mode {
    id.and_then(find_mode).unwrap_or(&MODES[0])
}

/// The setting a send runs in where the thread shows one and its saved record another, as a failed save can leave them:
/// the one that lets Devin do less unasked, and the shown one where they allow the same.
pub(crate) fn narrower(shown: &'static Mode, saved: &'static Mode) -> &'static Mode {
    if saved.allows.reach() < shown.allows.reach() { saved } else { shown }
}

/// What a Devin action that failed on the wire says: a request Devin turned down or one it never answered, in words, never
/// Devin's own text or the request's name (Node's `DevinRejected`). Sotto's own sentences pass as they are.
pub(crate) fn plain(error: String) -> String {
    if error.starts_with("timeout:") || error.starts_with("ACP process") {
        UNANSWERED.into()
    } else {
        error
    }
}

pub(crate) const MODES_UNREPORTED: &str = "Devin did not report its permission modes. Your threads are kept. Use a Devin CLI version Sotto has checked, then reconnect.";
pub(crate) const MODE_UNCONFIRMED: &str = "Devin did not confirm the selected permission setting. Nothing was sent. Your thread and draft are kept. Try again, or reconnect Devin.";
pub(crate) const MODE_CHANGED: &str = "Devin changed this thread\u{2019}s permission setting by itself, so Sotto stopped it. Nothing was sent. Your thread and draft are kept. Send again to start it in the setting it shows.";
pub(crate) const MODE_UNKNOWN: &str = "This thread\u{2019}s Devin permission setting is not one Sotto offers. Nothing was sent. Your draft is kept. Choose a permission setting for the thread, then send.";
pub(crate) const REJECTED: &str = "Devin turned down a request Sotto made for this thread. Nothing was sent. Your thread and draft are kept. Review the thread\u{2019}s settings, then try again.";
pub(crate) const UNANSWERED: &str = "Devin stopped answering. Nothing was sent. Your thread and draft are kept. Try again, or reconnect Devin.";
pub(crate) const SESSION_NOT_MADE: &str = "Devin did not start a session for this thread. Nothing was sent. Your draft is kept. Try again, or reconnect Devin.";
pub(crate) const THREAD_NOT_SAVED: &str = "Sotto could not save this Devin thread. Nothing was sent. Your draft is kept. Check access to Sotto\u{2019}s data folder, then try again.";
pub(crate) const RECORD_NOT_PUT_BACK: &str = "Devin stopped before this message went, and Sotto could not put this thread\u{2019}s saved Devin record back as it was. Nothing was sent. Your draft is kept. Check access to Sotto\u{2019}s data folder, then send again.";
pub(crate) const CONNECTION_CHANGED: &str = "The Devin connection changed while this thread was starting. Nothing was sent. Your draft is kept. Try again.";
pub(crate) const STORE_UNREADABLE: &str = "Sotto could not read its saved Devin threads, so nothing was changed or sent. Your draft is kept. Check access to Sotto\u{2019}s data folder, then try again.";
pub(crate) const MODE_UNOFFERED: &str = "Devin does not offer that permission setting.";
pub(crate) const ONLY_EFFORT_AND_PERMISSIONS: &str = "Devin can only change this thread\u{2019}s effort and permissions. Start a new thread to choose a model.";
pub(crate) const WORKING_SETTING_UNCHANGED: &str = "Devin is working on this thread. Your permission setting is unchanged. Change it once the thread is idle.";
pub(crate) const STILL_WORKING: &str = "Devin is still working. Queue this follow-up.";
pub(crate) const SETTING_NOT_SAVED: &str = "Sotto could not save this Devin thread\u{2019}s permission setting. Your permission setting is unchanged. Check access to Sotto\u{2019}s data folder, then try again.";
pub(crate) const SESSION_NOT_OPENED: &str = "Devin could not open this saved session. Nothing was sent. Your Sotto history and draft are kept. Reconnect Devin, or start a new thread; Sotto will not resend earlier work.";
pub(crate) const NOT_INSTALLED: &str = "Install Devin CLI and run devin auth login, then connect again. Your threads and drafts are kept.";
pub(crate) const CATALOG_FOLDER: &str = "Sotto could not prepare its own Devin folder. Your threads and drafts are kept. Check access to Sotto\u{2019}s data folder and connect again.";
pub(crate) const SIGNED_OUT: &str = "Devin returned no available models. Run devin auth login and check your account access, then reconnect. Your threads and drafts are kept.";
pub(crate) const SIGN_IN_REQUIRED: &str = "Native Devin sign-in is required.";
const VERSION_UNREAD: &str = "Sotto could not check the installed Devin version. Reinstall Devin and reconnect.";
const VERSION_BANNER: &str = "Devin returned an unsupported version banner.";

/// Connecting refuses a CLI older than the one Sotto checked.
pub(crate) fn too_old() -> String {
    format!("This Devin version is older than the one Sotto checked. Your threads are kept. Use Devin CLI {CLI_VERSION} or newer before connecting.")
}

/// The modes a session's config options report, Node's `sessionModeConfig`: the current one and each offered one with
/// Devin's own name and description, groups flattened.
pub(crate) struct ReportedModes {
    pub(crate) current: Option<String>,
    reported: Vec<(String, Option<String>, Option<String>)>,
}

pub(crate) fn session_mode_config(value: &Value) -> Result<ReportedModes, String> {
    let mode = value
        .get("configOptions")
        .and_then(Value::as_array)
        .and_then(|options| options.iter().find(|option| option.get("id").and_then(Value::as_str) == Some("mode")))
        .ok_or_else(|| MODES_UNREPORTED.to_string())?;
    let text = |entry: &Value, key: &str| entry.get(key).and_then(Value::as_str).map(ToString::to_string);
    let mut reported = Vec::new();
    for entry in mode.get("options").and_then(Value::as_array).into_iter().flatten() {
        let grouped = entry.get("options").and_then(Value::as_array).filter(|_| entry.get("value").is_none());
        for option in grouped.map(|list| list.iter().collect::<Vec<_>>()).unwrap_or_else(|| vec![entry]) {
            if let Some(value) = text(option, "value") {
                reported.push((value, text(option, "name"), text(option, "description")));
            }
        }
    }
    Ok(ReportedModes { current: text(mode, "currentValue"), reported })
}

/// Node's `offeredModes`: only the modes Devin reports, in Devin's own words where the setting is Devin's mode, and each
/// with what Sotto still asks and what it allows. Ask first is Sotto's, so it keeps Sotto's words.
pub(crate) fn offered_modes(modes: &ReportedModes) -> Vec<Value> {
    MODES
        .iter()
        .filter_map(|mode| {
            let reported = modes.reported.iter().find(|(value, _, _)| value == mode.devin_mode)?;
            let own = (mode.id == mode.devin_mode).then_some(reported);
            let name = own.and_then(|(_, name, _)| name.clone()).unwrap_or_else(|| mode.name.to_string());
            let description = own.and_then(|(_, _, description)| description.clone()).unwrap_or_else(|| mode.description.to_string());
            Some(json!({ "id": mode.id, "name": name, "description": description, "asks": mode.asks, "allows": mode.allows.id() }))
        })
        .collect()
}

// --- The owned profile --------------------------------------------------------------------------------------------------

const EDITS: [&str; 4] = ["edit", "write", "Write(**)", "Write(/**)"];
const ACTIONS: [&str; 3] = ["exec", "Fetch(*)", "mcp__*"];
/// Sotto's own tool servers a Devin thread can be given, by the names Sotto passes them under (Node's `DEVIN_SOTTO_SERVERS`).
const SOTTO_SERVERS: [&str; 8] = ["sotto_browser", "sotto_visual", "sotto_media", "sotto_pull_requests", "sotto_delegate", "sotto_watcher", "sotto_plugins", "sotto_secrets"];
/// The profile's own version, in its file name. An owned profile is never rewritten, so changing what it says means a new file.
const PROFILE_VERSION: u32 = 7;

#[derive(Serialize)]
struct Policy {
    version: u32,
    permissions: Permissions,
    read_config_from: ReadConfigFrom,
    hooks: Empty,
    #[serde(rename = "mcpServers")]
    mcp_servers: Empty,
    auto_update: bool,
    subagents_enabled: bool,
    otel: Otel,
    process_model: &'static str,
    permission_mode: &'static str,
}

#[derive(Serialize)]
struct Permissions {
    allow: Vec<String>,
    deny: Vec<String>,
    ask: Vec<String>,
}

#[derive(Serialize)]
struct ReadConfigFrom {
    agents_standard: bool,
    cursor: bool,
    windsurf: bool,
    claude: bool,
    copilot: bool,
    codex: bool,
    kiro: bool,
    opencode: bool,
    zed: bool,
    cloud: bool,
}

#[derive(Serialize)]
struct Empty {}

#[derive(Serialize)]
struct Otel {
    enabled: bool,
}

/// Node's `policyFor`, field for field and in its order, so the file reads as Node writes it.
fn policy(allows: Allowance) -> Policy {
    let strings = |items: &[&str]| items.iter().map(ToString::to_string).collect::<Vec<_>>();
    let sotto: Vec<String> = SOTTO_SERVERS.iter().map(|server| format!("mcp__{server}__*")).collect();
    let (allow, ask) = match allows {
        Allowance::Everything => ([strings(&EDITS), strings(&ACTIONS)].concat(), Vec::new()),
        Allowance::Edits => ([strings(&EDITS), sotto].concat(), strings(&ACTIONS)),
        Allowance::Nothing => (sotto, [strings(&EDITS), strings(&ACTIONS)].concat()),
    };
    Policy {
        version: 1,
        permissions: Permissions { allow, deny: Vec::new(), ask },
        read_config_from: ReadConfigFrom {
            agents_standard: false, cursor: false, windsurf: false, claude: false, copilot: false,
            codex: false, kiro: false, opencode: false, zed: false, cloud: false,
        },
        hooks: Empty {},
        mcp_servers: Empty {},
        auto_update: false,
        subagents_enabled: false,
        otel: Otel { enabled: false },
        process_model: "in-process",
        permission_mode: "normal",
    }
}

fn policy_value(allows: Allowance) -> Value {
    serde_json::to_value(policy(allows)).unwrap_or(Value::Null)
}

/// The profile's text, as Node's `JSON.stringify(policy, null, 2)` writes it, with its closing line break.
pub(crate) fn policy_text(allows: Allowance) -> String {
    let mut text = serde_json::to_string_pretty(&policy(allows)).unwrap_or_default();
    text.push('\n');
    text
}

/// Node's `devinPolicyPath`: one file per allowance, so a thread's file says what it was allowed.
pub(crate) fn policy_path(data_directory: &Path, allows: Allowance) -> PathBuf {
    let name = format!("approval-policy-v{PROFILE_VERSION}");
    let file = if allows == Allowance::Nothing { format!("{name}.json") } else { format!("{name}-{}.json", allows.id()) };
    lexical(&std::path::absolute(data_directory).unwrap_or_else(|_| data_directory.to_path_buf()).join("devin").join(file))
}

/// A written, confirmed profile and what it allows, as one value: a profile checked against the wrong allowance is
/// exactly the mistake the readback exists to catch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Profile {
    pub(crate) path: PathBuf,
    pub(crate) allows: Allowance,
}

const PROFILE_UNWRITTEN: &str = "Sotto could not write its approval profile for Devin. Your thread is kept. Check access to Sotto\u{2019}s data folder and reconnect Devin.";
const PROFILE_UNREAD: &str = "Sotto could not read its approval profile for Devin. Your thread is kept. Check access to Sotto\u{2019}s data folder and reconnect Devin.";
const PROFILE_CHANGED: &str = "The Sotto approval profile for Devin has changed. Your thread is kept. Restore the profile before reconnecting Devin.";
const NATIVE_CONFIGURATION: &str = "This folder or Devin installation has native configuration that Sotto cannot safely combine with its approval policy. Your thread is kept. Use a folder without native Devin configuration.";
const CONFIGURATION_UNCHECKED: &str = "Sotto could not check Devin configuration. Your thread is kept. Check folder access and reconnect Devin.";
const RELATIVE_FOLDER: &str = "Devin needs an absolute working folder. Your thread is kept.";
const NO_HOME: &str = "Sotto could not find your home folder, so it could not check Devin\u{2019}s own configuration. Your thread is kept. Set HOME for the host, then reconnect Devin.";
const NATIVE_FILES: [&str; 5] = ["config.json", "config.local.json", "hooks.v1.json", "mcp_config.json", "mcp_config.local.json"];

/// Where Devin keeps its own user configuration (Node's `nativeConfigDirectory`).
pub(crate) fn native_config_directory() -> PathBuf {
    native_config_in(|name| std::env::var_os(name).map(PathBuf::from), std::env::home_dir)
}

/// The home folder as Node's `homedir()` finds it: the variable named exactly `HOME` (`USERPROFILE` on Windows), and where
/// that is unset, the account's own (`std::env::home_dir` then asks the system, as libuv does). One found nowhere leaves a
/// relative path, which `assert_working_directory` refuses.
fn native_config_in(env: impl Fn(&str) -> Option<PathBuf>, account_home: impl FnOnce() -> Option<PathBuf>) -> PathBuf {
    let home = env(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).or_else(account_home).unwrap_or_default();
    if cfg!(windows) {
        let appdata = env("APPDATA").filter(|value| !value.as_os_str().is_empty());
        appdata.unwrap_or_else(|| home.join("AppData").join("Roaming")).join("devin")
    } else {
        home.join(".config").join("devin")
    }
}

/// Presence only: native MCP files can carry secrets, so none is ever read.
fn reject_existing(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Err(NATIVE_CONFIGURATION.into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(CONFIGURATION_UNCHECKED.into()),
    }
}

/// Node's `assertDevinWorkingDirectory`: no native hooks in Devin's own folder, and no native `.devin` file in the working
/// folder or any folder above it, which is everywhere Devin reads one from.
pub(crate) fn assert_working_directory(cwd: Option<&Path>, native_config: &Path) -> Result<(), String> {
    if !native_config.is_absolute() {
        return Err(NO_HOME.into());
    }
    reject_existing(&native_config.join("hooks.v1.json"))?;
    let Some(cwd) = cwd else { return Ok(()) };
    if !cwd.is_absolute() {
        return Err(RELATIVE_FOLDER.into());
    }
    let mut directory = std::fs::canonicalize(cwd).map_err(|_| CONFIGURATION_UNCHECKED.to_string())?;
    loop {
        for name in NATIVE_FILES {
            reject_existing(&directory.join(".devin").join(name))?;
        }
        match directory.parent() {
            Some(parent) if parent != directory => directory = parent.to_path_buf(),
            _ => return Ok(()),
        }
    }
}

/// Writing and checking a profile is one step at a time across the process, as Node's `preparing` map makes it.
static PREPARING: Mutex<()> = Mutex::new(());

/// Node's `prepareDevinPolicy`: the folder checked, then the allowance's own file written once, never rewritten, and
/// refused unless it still says exactly what Sotto wrote.
pub(crate) fn prepare_profile(data_directory: &Path, allows: Allowance, cwd: Option<&Path>, native_config: &Path) -> Result<Profile, String> {
    assert_working_directory(cwd, native_config)?;
    let path = policy_path(data_directory, allows);
    let _one_at_a_time = PREPARING.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let text = policy_text(allows);
    publish_new(&path, |file| std::io::Write::write_all(file, text.as_bytes())).map_err(|_| PROFILE_UNWRITTEN.to_string())?;
    let metadata = std::fs::symlink_metadata(&path).map_err(|_| PROFILE_UNREAD.to_string())?;
    if metadata.file_type().is_symlink() {
        return Err(PROFILE_CHANGED.into());
    }
    let existing = std::fs::read_to_string(&path).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
    if existing.as_ref() != Some(&policy_value(allows)) {
        return Err(PROFILE_CHANGED.into());
    }
    Ok(Profile { path, allows })
}

/// Publishes the file only where none is, readable by its owner alone; one already there is left for the check. It is
/// written whole beside its final name first and then linked there, which never replaces a file, so a write cut short
/// leaves nothing at the final name and the next start writes it again.
fn publish_new(path: &Path, write: impl FnOnce(&mut std::fs::File) -> std::io::Result<()>) -> std::io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return Err(std::io::Error::other("no folder"));
    };
    std::fs::create_dir_all(parent)?;
    let draft = parent.join(format!(".{}.{}.partial", name.to_string_lossy(), uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options.open(&draft).and_then(|mut file| {
        write(&mut file)?;
        file.sync_all()
    });
    let published = written.and_then(|()| std::fs::hard_link(&draft, path));
    let _ = std::fs::remove_file(&draft);
    match published {
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        other => other,
    }
}

/// A path with its `.` and `..` taken out by name, as Node's `resolve` does without touching the disk.
fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(component);
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// How a readback compares with the owned profile. `Newer` is a top-level block Sotto has never checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Readback {
    Matches,
    Differs,
    Telemetry,
    Newer,
    Older,
}

fn otel_defaults() -> Map<String, Value> {
    let Value::Object(map) = json!({
        "endpoint": null, "logs_endpoint": null, "metrics_endpoint": null, "headers": {}, "logs_headers": {}, "metrics_headers": {},
        "resource_attributes": {}, "timeout_ms": null, "log_export_interval_ms": null, "metric_export_interval_ms": null,
        "disable_user_prompt_logging": false, "disable_tool_logging": false,
    }) else {
        unreachable!("an object literal is an object")
    };
    map
}

/// Node's `compareOtel`: only the shapes that cannot export match. A field Sotto knows set away from its default is
/// telemetry; every known field at rest beside one Sotto has never seen is a newer version.
fn compare_otel(value: &Value) -> Readback {
    let defaults = otel_defaults();
    let with = |enabled: bool| {
        let mut shape = defaults.clone();
        shape.insert("enabled".into(), Value::Bool(enabled));
        Value::Object(shape)
    };
    if [json!({ "enabled": false }), with(false), with(true)].contains(value) {
        return Readback::Matches;
    }
    let known = |key: &str| key == "enabled" || defaults.contains_key(key);
    let Some(otel) = value.as_object() else { return Readback::Telemetry };
    if otel.keys().all(|key| known(key)) {
        return Readback::Telemetry;
    }
    let at_rest = otel.iter().all(|(key, field)| !known(key) || if key == "enabled" { field.is_boolean() } else { defaults.get(key) == Some(field) });
    if at_rest { Readback::Newer } else { Readback::Telemetry }
}

const PRESENTATION_FIELDS: [&str; 17] = [
    "typewriter", "theme_mode", "theme_auto_detect", "pty_for_noninteractive_exec", "skip_home_directory_warning", "show_path",
    "include_gitignored_files", "respect_gitignore", "attribution", "unicode_mode", "legacy_terminal", "disable_osc",
    "skip_workspace_trust", "notify", "mouse_capture", "show_hints", "vim_mode",
];

/// The routing and execution blocks a readback fills in, each at the only value it may read back (Node's `normalizedRoutes`).
fn normalized_routes() -> Map<String, Value> {
    let Value::Object(map) = json!({
        "proxy": { "mode": "system", "url": null, "no_proxy": null, "gzip": true },
        "devin": { "org_id": null },
        "shell": { "setup_complete": false, "exec_shell": null },
        "sandbox": { "allowed_domains": [], "denied_domains": [], "network_mode": "full", "excluded": { "allow": [], "ask": [], "deny": [] } },
        "cloud": { "platform": null, "environment": null },
        "disabled_tools": [], "keymap": {}, "session_store": null, "local_tools_approval_mode": null,
    }) else {
        unreachable!("an object literal is an object")
    };
    map
}

fn sorted(fields: &[&str]) -> Vec<String> {
    let mut fields: Vec<String> = fields.iter().map(ToString::to_string).collect();
    fields.sort();
    fields
}

/// JavaScript's `Number.isSafeInteger`.
fn safe_integer(value: Option<&Value>) -> bool {
    const LIMIT: f64 = 9_007_199_254_740_991.0;
    value.and_then(Value::as_f64).is_some_and(|number| number.fract() == 0.0 && number.abs() <= LIMIT)
}

/// Node's `compareNormalizedProfile`.
fn compare_normalized(config: &Map<String, Value>, policy: &Map<String, Value>) -> Readback {
    if !policy.iter().all(|(key, value)| key == "otel" || config.get(key) == Some(value)) {
        return Readback::Differs;
    }
    let otel = config.get("otel").map_or(Readback::Matches, compare_otel);
    if otel == Readback::Telemetry {
        return Readback::Telemetry;
    }
    let routes = normalized_routes();
    let older_agents = [
        sorted(&["model", "preferred_family_models", "show_history_on_continue", "thinking", "model_mixture", "compaction_threshold_tokens", "codex_tools"]),
        sorted(&["model", "subagent_model", "preferred_family_models", "show_history_on_continue", "thinking", "model_mixture", "compaction_threshold_tokens", "codex_tools"]),
    ];
    let agent_fields = sorted(&["model", "subagent_model", "preferred_family_models", "pinned_models", "show_history_on_continue", "thinking", "compaction_threshold_tokens", "codex_tools", "verbosity"]);
    let mut unknown = otel == Readback::Newer;
    let mut older = false;
    for (key, value) in config {
        if policy.contains_key(key) {
            continue;
        }
        // An older CLI's own defaults for blocks a newer one leaves out.
        let older_default = (key == "proxy" && *value == json!({ "mode": "system", "url": null, "no_proxy": null }))
            || (key == "shell" && *value == json!({ "setup_complete": false, "startup_messages_remaining": 10, "exec_shell": null }));
        if older_default {
            older = true;
        } else if key == "local_tools_bypass_permissions" {
            if *value != Value::Bool(false) {
                return Readback::Differs;
            }
            older = true;
        } else if let Some(route) = routes.get(key) {
            if value != route {
                return Readback::Differs;
            }
        } else if key == "agent" {
            let agent = value.as_object();
            let fields: Vec<String> = agent.map(|agent| agent.keys().cloned().collect()).unwrap_or_default();
            let mut fields = fields;
            fields.sort();
            if older_agents.contains(&fields) {
                if agent.and_then(|agent| agent.get("model_mixture")) != Some(&Value::Null) {
                    return Readback::Differs;
                }
                older = true;
            } else if fields != agent_fields
                || agent.and_then(|agent| agent.get("pinned_models")) != Some(&json!([]))
                || !safe_integer(agent.and_then(|agent| agent.get("verbosity")))
            {
                return Readback::Differs;
            }
            let Some(agent) = agent else { return Readback::Differs };
            if agent.get("model") != Some(&Value::Null)
                || agent.get("subagent_model").is_some_and(|model| !model.is_null())
                || agent.get("preferred_family_models") != Some(&json!({}))
                || agent.get("compaction_threshold_tokens") != Some(&Value::Null)
                || agent.get("codex_tools") != Some(&Value::Bool(false))
                || !agent.get("show_history_on_continue").is_some_and(Value::is_boolean)
            {
                return Readback::Differs;
            }
            let thinking = agent.get("thinking").and_then(Value::as_object);
            if !thinking.is_some_and(|thinking| thinking.len() == 1 && thinking.get("mode").is_some_and(Value::is_string)) {
                return Readback::Differs;
            }
        } else if PRESENTATION_FIELDS.contains(&key.as_str()) {
            if !(value.is_null() || value.is_string() || value.is_boolean()) {
                return Readback::Differs;
            }
        } else {
            unknown = true;
        }
    }
    if older {
        Readback::Older
    } else if unknown {
        Readback::Newer
    } else {
        Readback::Matches
    }
}

pub(crate) const PROFILE_UNCONFIRMED: &str = "Devin did not confirm the Sotto approval profile. Your thread is kept. Reconnect with the supported Devin version.";

/// Node's `verifyDevinPolicy`, over the result of `_cognition.ai/config/read`: the profile Devin read is the one this
/// process was started with, and it reads back as Sotto wrote it.
pub(crate) fn verify_readback(result: &Value, profile: &Profile) -> Result<(), String> {
    let config = result.get("config").and_then(Value::as_object);
    let path = result.get("configPath").and_then(Value::as_str).map(Path::new);
    let readback = match (path, config, policy_value(profile.allows)) {
        (Some(path), Some(config), Value::Object(policy)) if path.is_absolute() && lexical(path) == lexical(&profile.path) => compare_normalized(config, &policy),
        _ => Readback::Differs,
    };
    match readback {
        Readback::Matches => Ok(()),
        Readback::Telemetry => Err("Devin reports telemetry settings that Sotto\u{2019}s profile does not set, such as a collector to send to. Nothing was sent, and your threads are kept. Remove the otel settings Devin reads, then reconnect.".into()),
        Readback::Older => Err(format!("This Devin version is older than the one Sotto checked. Nothing was sent, and your threads are kept. Use Devin CLI {CLI_VERSION} or newer, then reconnect Devin.")),
        Readback::Newer => Err(format!("This Devin version is newer than the one Sotto checked, and it has settings Sotto has not checked. Nothing was sent, and your threads are kept. Use Devin CLI {CLI_VERSION} until Sotto checks this version.")),
        Readback::Differs => Err(PROFILE_UNCONFIRMED.into()),
    }
}

/// Whether Devin's `initialize` answer offers its own browser sign-in, which every session needs.
pub(crate) fn require_sign_in(initialized: &Value) -> Result<(), String> {
    let methods = initialized.get("authMethods").and_then(Value::as_array);
    if methods.is_some_and(|methods| methods.iter().any(|method| method.get("id").and_then(Value::as_str) == Some("devin-browser"))) {
        Ok(())
    } else {
        Err(SIGN_IN_REQUIRED.into())
    }
}

// --- Native integrations ------------------------------------------------------------------------------------------------

const PLUGIN_REFUSAL: &str = "Devin has a plugin that brings more than skills, or a skill that lets tools run without asking, or Sotto could not confirm what its plugins bring. Your thread is kept. Remove Devin plugins with hooks, rules, agents, MCP servers or skills that allow tools, then reconnect.";
const MCP_REFUSAL: &str = "Devin has enabled MCP servers or could not confirm they are disabled. Your thread is kept. Disable native Devin MCP servers before reconnecting.";
const INTEGRATIONS_UNCHECKED: &str = "Sotto could not check Devin integrations. Your thread is kept. Check the supported Devin installation and reconnect.";
pub(crate) const SKILL_REFUSAL: &str = "Sotto could not confirm that this Devin skill leaves every tool call asking, so nothing was sent. A skill Sotto runs sets only its name, description, argument hint, triggers and whether Devin\u{2019}s model may run it. Remove the slash, or change the skill\u{2019}s frontmatter.";
const MAX_SKILL_BYTES: u64 = 256 * 1024;

/// JavaScript's `split(/\r?\n/)`.
fn lines(text: &str) -> Vec<&str> {
    text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect()
}

/// `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`.
fn plugin_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && name.len() <= 128
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// `\S+`: at least one character, none of them JavaScript white space.
fn unbroken(text: &str) -> bool {
    !text.is_empty() && !text.chars().any(js_space)
}

/// `[^\r\n]+`, or `*` where `empty` is allowed.
fn single_line(text: &str, empty: bool) -> bool {
    (empty || !text.is_empty()) && !text.contains(['\r', '\n'])
}

/// Node's `verifyDevinPluginList`: the names `plugins list` reports, from its version-pinned output; anything else is refused.
pub(crate) fn verify_plugin_list(stdout: &str) -> Result<Vec<String>, String> {
    let text = stdout.trim_matches(js_space);
    if text == "No plugins installed." {
        return Ok(Vec::new());
    }
    let all = lines(text);
    let mut valid = all.first() == Some(&"Installed plugins");
    let mut names: Vec<String> = Vec::new();
    for line in all.iter().skip(1) {
        if line.is_empty() {
            continue;
        }
        let entry = line.strip_prefix("  \u{2022} ").and_then(|rest| rest.split_once(" v")).filter(|(name, version)| unbroken(name) && unbroken(version));
        match entry {
            Some((name, _)) if plugin_name(name) && !names.iter().any(|known| known == name) => names.push(name.to_string()),
            _ => valid = false,
        }
    }
    if !valid || names.is_empty() {
        return Err(PLUGIN_REFUSAL.into());
    }
    Ok(names)
}

const PLUGIN_SECTIONS: [&str; 5] = ["Skills", "Agents", "Hooks", "Rules", "MCP servers"];
const PLUGIN_LISTS: [&str; 3] = ["Required plugins: (none)", "Optional plugins: (none)", "Forbidden plugins: (none)"];

/// Node's `verifyDevinPluginInfo`: a plugin brings only skills, with its version and source above them, once each. Returns
/// the skills' names, each `plugin:skill`.
pub(crate) fn verify_plugin_info(stdout: &str, name: &str) -> Result<Vec<String>, String> {
    let trimmed = stdout.trim_end_matches(js_space);
    let mut all = lines(trimmed).into_iter();
    let mut valid = all.next() == Some(format!("Plugin: {name}").as_str());
    let mut metadata = [false, false];
    let mut seen: HashSet<&str> = HashSet::new();
    let mut section: Option<&str> = None;
    let mut entries: i64 = 0;
    let mut skills: Vec<String> = Vec::new();
    for line in all {
        if line.is_empty() {
            continue;
        }
        let empty_section = |section: Option<&str>, entries: i64| section.is_some() && entries == 0;
        if PLUGIN_SECTIONS.contains(&line) && !seen.contains(line) {
            if empty_section(section, entries) {
                valid = false;
            }
            section = Some(line);
            seen.insert(line);
            entries = 0;
        } else if PLUGIN_LISTS.contains(&line) && !seen.contains(line) {
            if empty_section(section, entries) {
                valid = false;
            }
            section = None;
            seen.insert(line);
        } else if section.is_none() && seen.is_empty() && first_metadata(line, &mut metadata) {
            continue;
        } else if section.is_some() && line == "  (none)" && entries == 0 {
            entries = -1;
        } else if section == Some("Skills") && entries >= 0 && skill_line(line, name, &mut skills) {
            entries += 1;
        } else {
            valid = false;
        }
    }
    if section.is_some() && entries == 0 {
        valid = false;
    }
    if !valid || !metadata.iter().all(|seen| *seen) || seen.len() != PLUGIN_SECTIONS.len() + PLUGIN_LISTS.len() {
        return Err(PLUGIN_REFUSAL.into());
    }
    Ok(skills)
}

/// Whether the line is a `version` or `source` field not yet seen; a repeated one is not.
fn first_metadata(line: &str, metadata: &mut [bool; 2]) -> bool {
    let index = if line.strip_prefix("  version: ").is_some_and(unbroken) {
        0
    } else if line.strip_prefix("  source: ").is_some_and(unbroken) {
        1
    } else {
        return false;
    };
    if metadata[index] {
        return false;
    }
    metadata[index] = true;
    true
}

/// Whether the line names a new skill of this plugin, `/plugin:skill` and its description; adds it to `skills` if so.
fn skill_line(line: &str, plugin: &str, skills: &mut Vec<String>) -> bool {
    let Some(rest) = line.strip_prefix("  /") else { return false };
    let (skill, description) = match rest.find(js_space) {
        Some(at) => (&rest[..at], Some(&rest[at..])),
        None => (rest, None),
    };
    // `(\S+)` runs to the first white space, so what follows it must be ` - ` and one line.
    let described = description.is_none_or(|text| text.strip_prefix(" - ").is_some_and(|text| single_line(text, true)));
    let own = skill.strip_prefix(plugin).and_then(|rest| rest.strip_prefix(':')).is_some_and(plugin_name);
    if !unbroken(skill) || !described || !own || skills.iter().any(|known| known == skill) {
        return false;
    }
    skills.push(skill.to_string());
    true
}

/// Node's `verifyDevinSkillShow`: the skill's name, then only its provider, description, base directory and triggers above
/// its content. Returns the base directory, where the skill's own file is read.
pub(crate) fn verify_skill_show(stdout: &str, skill: &str) -> Result<String, String> {
    let mut all = lines(stdout).into_iter();
    let mut valid = all.next() == Some(format!("Skill: {skill}").as_str());
    let mut fields: Vec<(&str, &str)> = Vec::new();
    let mut content = false;
    for line in all {
        if line == "Content:" {
            content = true;
            break;
        }
        if line.is_empty() {
            continue;
        }
        let field = ["Provider", "Description", "Base directory", "Triggers"]
            .into_iter()
            .find_map(|name| line.strip_prefix(name).and_then(|rest| rest.strip_prefix(": ")).filter(|value| single_line(value, true)).map(|value| (name, value)));
        match field {
            Some((name, value)) if !fields.iter().any(|(known, _)| *known == name) => fields.push((name, value)),
            _ => valid = false,
        }
    }
    let base = fields.iter().find(|(name, _)| *name == "Base directory").map(|(_, value)| *value).filter(|base| !base.is_empty());
    match base {
        Some(base) if valid && content && Path::new(base).is_absolute() => Ok(base.to_string()),
        _ => Err(PLUGIN_REFUSAL.into()),
    }
}

const SKILL_FIELDS: [&str; 5] = ["name", "description", "argument-hint", "triggers", "disable-model-invocation"];

/// Node's `verifyDevinSkillFile`: a frontmatter, if the file has one, sets only `SKILL_FIELDS`, each written plainly.
pub(crate) fn verify_skill_file(text: &str) -> Result<(), String> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let all = lines(text);
    let Some(start) = all.iter().position(|line| !line.trim_matches(js_space).is_empty()) else { return Ok(()) };
    if all[start].trim_end_matches(js_space) != "---" {
        return Ok(());
    }
    let Some(end) = all.iter().enumerate().position(|(index, line)| index > start && line.trim_end_matches(js_space) == "---") else {
        return Err(PLUGIN_REFUSAL.into());
    };
    let mut under_field = false;
    for line in &all[start + 1..end] {
        if line.trim_matches(js_space).is_empty() || line.trim_start_matches(js_space).starts_with('#') {
            continue;
        }
        if line.starts_with(js_space) {
            if !under_field {
                return Err(PLUGIN_REFUSAL.into());
            }
            continue;
        }
        under_field = true;
        // `^([A-Za-z][A-Za-z0-9_-]*):(?:\s|$)`
        let field = line.split_once(':').filter(|(name, rest)| {
            let mut chars = name.chars();
            chars.next().is_some_and(|c| c.is_ascii_alphabetic())
                && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
                && rest.chars().next().is_none_or(js_space)
        });
        if !field.is_some_and(|(name, _)| SKILL_FIELDS.contains(&name)) {
            return Err(PLUGIN_REFUSAL.into());
        }
    }
    Ok(())
}

fn read_skill_file(base: &str) -> Result<String, String> {
    let path = Path::new(base).join("SKILL.md");
    let metadata = std::fs::symlink_metadata(&path).map_err(|_| PLUGIN_REFUSAL.to_string())?;
    if !metadata.is_file() || metadata.len() > MAX_SKILL_BYTES {
        return Err(PLUGIN_REFUSAL.into());
    }
    std::fs::read_to_string(&path).map_err(|_| PLUGIN_REFUSAL.to_string())
}

/// Node's `verifyDevinMcpList`: no server, or every one disabled, each with one command or URL and at most one source.
/// The output can carry secrets, so it is never kept or put in an error.
pub(crate) fn verify_mcp_list(stdout: &str) -> Result<(), String> {
    let text = stdout.trim_end_matches(js_space);
    if ["No MCP servers configured. Use 'devin mcp add' to add servers.", "No MCP servers configured. Use 'devin.exe mcp add' to add servers."].contains(&text) {
        return Ok(());
    }
    let mut all = lines(text).into_iter();
    let mut valid = matches!(all.next(), Some("Configured MCP servers:" | "Configured MCP servers"));
    let (mut servers, mut details, mut sources) = (0, 0, 0);
    for line in all {
        if line.is_empty() {
            continue;
        }
        let disabled = line.strip_prefix("  \u{2717} ").and_then(|rest| rest.strip_suffix(" (disabled)")).is_some_and(|name| single_line(name, false));
        let detail = ["    Command: ", "    URL: "].iter().any(|field| line.strip_prefix(field).is_some_and(|value| single_line(value, false)));
        let source = line.strip_prefix("    Source: ").is_some_and(|value| single_line(value, false));
        if disabled {
            if servers > 0 && (details != 1 || sources > 1) {
                valid = false;
            }
            servers += 1;
            details = 0;
            sources = 0;
        } else if detail && servers > 0 {
            details += 1;
        } else if source && servers > 0 {
            sources += 1;
        } else {
            valid = false;
        }
    }
    if !valid || servers == 0 || details != 1 || sources > 1 {
        return Err(MCP_REFUSAL.into());
    }
    Ok(())
}

/// Devin's CLI as this host runs it: where it is, and what a test launch puts before every argument.
pub(crate) struct Cli<'a> {
    pub(crate) launch: &'a ResolvedCli,
    pub(crate) prefix_args: &'a [String],
}

/// Node's `devinEnvironment`: the few variables a Devin process may see.
pub(crate) fn environment(command: &mut Command) {
    super::side_process::keep_only_environment(command, super::grok_side::SIDE_ENVIRONMENT_KEYS);
}

impl Cli<'_> {
    fn command(&self, args: &[&str], cwd: Option<&Path>) -> Command {
        let mut command = Command::new(&self.launch.executable);
        environment(&mut command);
        self.launch.apply_tokio(&mut command);
        command.args(&self.launch.prefix_args).args(self.prefix_args).args(args);
        if let Some(cwd) = cwd {
            command.current_dir(cwd);
        }
        command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        command
    }

    /// Runs one command and gives its output, or `None` where it failed, ran over `limit` bytes or past `deadline`.
    async fn output(&self, args: &[&str], cwd: Option<&Path>, deadline: Duration, limit: u64) -> Option<(String, String)> {
        let mut child = self.command(args, cwd).spawn().ok()?;
        let stdout = child.stdout.take()?;
        let stderr = child.stderr.take()?;
        let run = async {
            let mut out = Vec::new();
            let mut err = Vec::new();
            let (mut stdout, mut stderr) = (stdout.take(limit + 1), stderr.take(limit + 1));
            let (read_out, read_err) = tokio::join!(stdout.read_to_end(&mut out), stderr.read_to_end(&mut err));
            read_out.ok()?;
            read_err.ok()?;
            // Past the limit the process is stopped as it is dropped, without waiting for it.
            if out.len() as u64 > limit || err.len() as u64 > limit {
                return None;
            }
            let status = child.wait().await.ok()?;
            status.success().then(|| (String::from_utf8_lossy(&out).into_owned(), String::from_utf8_lossy(&err).into_owned()))
        };
        tokio::time::timeout(deadline, run).await.ok().flatten()
    }

    /// Node's `nativeList`: one list read under the owned profile, refused on any error or anything on stderr.
    async fn list(&self, profile: &Profile, args: &[&str], cwd: &Path) -> Result<String, String> {
        let config = profile.path.to_string_lossy();
        let mut all = vec!["--config", config.as_ref()];
        all.extend_from_slice(args);
        match self.output(&all, Some(cwd), Duration::from_secs(15), 64 * 1024).await {
            Some((stdout, stderr)) if stderr.trim_matches(js_space).is_empty() => Ok(stdout),
            _ => Err(INTEGRATIONS_UNCHECKED.into()),
        }
    }

    /// Node's `readDevinVersion`.
    pub(crate) async fn version(&self) -> Result<String, String> {
        let (stdout, _) = self.output(&["--version"], None, Duration::from_secs(30), 4_096).await.ok_or_else(|| VERSION_UNREAD.to_string())?;
        parse_version(&stdout).ok_or_else(|| VERSION_BANNER.to_string())
    }

    /// Node's `assertDevinSkillOnlyPlugins`: each plugin's info, then each of its skills' details and file, judged in the
    /// list's order; the first refusal ends the check.
    async fn skill_only_plugins(&self, profile: &Profile, cwd: &Path) -> Result<(), String> {
        let names = verify_plugin_list(&self.list(profile, &["plugins", "list"], cwd).await?)?;
        let mut skills = Vec::new();
        for name in &names {
            skills.extend(verify_plugin_info(&self.list(profile, &["plugins", "info", name], cwd).await?, name)?);
        }
        for skill in &skills {
            let base = verify_skill_show(&self.list(profile, &["skills", "show", skill], cwd).await?, skill)?;
            verify_skill_file(&read_skill_file(&base)?)?;
        }
        Ok(())
    }

    /// Node's `assertDevinIntegrationsAllowed`: plugins that bring only skills, and no enabled native MCP server. The two
    /// reads change nothing, so they run side by side, and the plugins are judged first so a refusal reads the same.
    pub(crate) async fn integrations_allowed(&self, profile: &Profile, cwd: &Path) -> Result<(), String> {
        let (plugins, mcp) = tokio::join!(self.skill_only_plugins(profile, cwd), self.list(profile, &["mcp", "list"], cwd));
        plugins?;
        verify_mcp_list(&mcp?)
    }

    /// Node's `assertDevinSkillGrantsNothing`: a skill a prompt starts with runs only when its frontmatter grants nothing.
    pub(crate) async fn skill_grants_nothing(&self, profile: &Profile, skill: &str, cwd: &Path) -> Result<(), String> {
        let checked = async {
            let base = verify_skill_show(&self.list(profile, &["skills", "show", skill], cwd).await?, skill)?;
            verify_skill_file(&read_skill_file(&base)?)
        };
        checked.await.map_err(|_| SKILL_REFUSAL.to_string())
    }
}

/// `^devin (\d+\.\d+\.\d+)(?: \([a-f0-9]+\))?\s*$`
fn parse_version(stdout: &str) -> Option<String> {
    let rest = stdout.strip_prefix("devin ")?;
    let numbers = rest.find(|c: char| !(c.is_ascii_digit() || c == '.')).map_or(rest, |end| &rest[..end]);
    let parts: Vec<&str> = numbers.split('.').collect();
    if parts.len() != 3 || parts.iter().any(|part| part.is_empty()) {
        return None;
    }
    let mut tail = &rest[numbers.len()..];
    if let Some(build) = tail.strip_prefix(" (").and_then(|text| text.split_once(')')) {
        if !build.0.is_empty() && build.0.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')) {
            tail = build.1;
        }
    }
    tail.chars().all(js_space).then(|| numbers.to_string())
}

// --- Slash words and skills ---------------------------------------------------------------------------------------------

pub(crate) const SLASH_REFUSED: &str = "Devin runs a slash word at the start of a prompt only when it names one of Devin\u{2019}s skills, and this one does not. Nothing was sent. Remove the slash, or start with a skill Devin lists.";
pub(crate) const SKILLS_UNLISTED: &str = "Devin did not list its skills for this thread in time, so Sotto could not check the slash word this prompt starts with. Nothing was sent. Try again, or remove the slash.";
/// How long a send that starts with a slash word waits for a session that has not listed its commands yet.
pub(crate) const SKILLS_LISTED_WAIT: Duration = Duration::from_secs(5);

/// A letter `[a-z]` matches under the `i` and `u` flags: either case, and the two letters that fold to one.
fn slash_letter(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '\u{17f}' || c == '\u{212a}'
}

/// The word a prompt starts with when it starts with a slash, which Devin reads as a command or a skill
/// (`^\s*\/([a-z][\w:.-]*)(?:\s|$)` with the `i` and `u` flags).
pub(crate) fn leading_slash_word(text: &str) -> Option<String> {
    let rest = text.trim_start_matches(js_space).strip_prefix('/')?;
    let mut chars = rest.char_indices();
    let (_, first) = chars.next()?;
    if !slash_letter(first) {
        return None;
    }
    let end = chars
        .find(|(_, c)| !(slash_letter(*c) || c.is_ascii_digit() || matches!(c, '_' | ':' | '.' | '-')))
        .map_or(rest.len(), |(at, _)| at);
    let after = rest[end..].chars().next();
    after.is_none_or(js_space).then(|| rest[..end].to_string())
}

/// The skills a session's `available_commands_update` lists: commands marked with the category `Skills` and not named as
/// one of Devin's own commands, which may run instead. A list that does not read is no skills, so a slash word is refused
/// rather than guessed at.
pub(crate) fn listed_skills(commands: Option<&Value>) -> HashSet<String> {
    let Some(list) = commands.and_then(Value::as_array) else { return HashSet::new() };
    let mut read = Vec::new();
    for command in list {
        let Some(name) = command.get("name").and_then(Value::as_str) else { return HashSet::new() };
        let length = name.encode_utf16().count();
        let meta = command.get("_meta");
        if !(1..=256).contains(&length) || meta.is_some_and(|meta| !meta.is_object()) {
            return HashSet::new();
        }
        let skill = meta.and_then(|meta| meta.get("cognition.ai/category")) == Some(&Value::String("Skills".into()));
        read.push((name, skill));
    }
    let own: HashSet<&str> = read.iter().filter(|(_, skill)| !skill).map(|(name, _)| *name).collect();
    read.iter().filter(|(name, skill)| *skill && !own.contains(name)).map(|(name, _)| name.to_string()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn readback(profile: &Profile, extra: Value) -> Value {
        let mut config = policy_value(profile.allows);
        let defaults = json!({ "proxy": { "mode": "system", "url": null, "no_proxy": null, "gzip": true }, "disabled_tools": [], "keymap": {},
            "typewriter": true, "vim_mode": false, "shell": { "setup_complete": false, "exec_shell": null }, "cloud": { "platform": null, "environment": null },
            "session_store": null, "local_tools_approval_mode": null,
            "agent": { "model": null, "subagent_model": null, "preferred_family_models": {}, "pinned_models": [], "show_history_on_continue": true,
                "thinking": { "mode": "stream" }, "compaction_threshold_tokens": null, "codex_tools": false, "verbosity": 1 } });
        for source in [defaults, extra] {
            for (key, value) in source.as_object().unwrap() {
                config.as_object_mut().unwrap().insert(key.clone(), value.clone());
            }
        }
        json!({ "config": config, "configPath": profile.path })
    }

    #[test]
    fn each_allowance_writes_the_profile_node_writes_and_nothing_else_is_accepted() {
        let dir = tempfile::tempdir().unwrap();
        let native = dir.path().join("native-config");
        for (allows, file) in [(Allowance::Nothing, "approval-policy-v7.json"), (Allowance::Edits, "approval-policy-v7-edits.json"), (Allowance::Everything, "approval-policy-v7-everything.json")] {
            let profile = prepare_profile(dir.path(), allows, None, &native).unwrap();
            assert_eq!(profile.path, dir.path().join("devin").join(file));
            let text = std::fs::read_to_string(&profile.path).unwrap();
            assert_eq!(text, policy_text(allows));
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(std::fs::metadata(&profile.path).unwrap().permissions().mode() & 0o777, 0o600);
            }
        }
        // Node's own text for the asking profile, byte for byte.
        let sotto = SOTTO_SERVERS.iter().map(|server| format!("      \"mcp__{server}__*\"")).collect::<Vec<_>>().join(",\n");
        let expected = format!("{{\n  \"version\": 1,\n  \"permissions\": {{\n    \"allow\": [\n{sotto}\n    ],\n    \"deny\": [],\n    \"ask\": [\n      \"edit\",\n      \"write\",\n      \"Write(**)\",\n      \"Write(/**)\",\n      \"exec\",\n      \"Fetch(*)\",\n      \"mcp__*\"\n    ]\n  }},\n  \"read_config_from\": {{\n    \"agents_standard\": false,\n    \"cursor\": false,\n    \"windsurf\": false,\n    \"claude\": false,\n    \"copilot\": false,\n    \"codex\": false,\n    \"kiro\": false,\n    \"opencode\": false,\n    \"zed\": false,\n    \"cloud\": false\n  }},\n  \"hooks\": {{}},\n  \"mcpServers\": {{}},\n  \"auto_update\": false,\n  \"subagents_enabled\": false,\n  \"otel\": {{\n    \"enabled\": false\n  }},\n  \"process_model\": \"in-process\",\n  \"permission_mode\": \"normal\"\n}}\n");
        assert_eq!(policy_text(Allowance::Nothing), expected);
        let everything = policy_value(Allowance::Everything);
        assert_eq!(everything["permissions"], json!({ "allow": ["edit", "write", "Write(**)", "Write(/**)", "exec", "Fetch(*)", "mcp__*"], "deny": [], "ask": [] }));
        let edits = policy_value(Allowance::Edits);
        assert_eq!(edits["permissions"]["ask"], json!(["exec", "Fetch(*)", "mcp__*"]));
        assert_eq!(edits["permissions"]["allow"][4], json!("mcp__sotto_browser__*"));

        // A changed profile is refused, never rewritten; so is one replaced by a link.
        let path = policy_path(dir.path(), Allowance::Nothing);
        std::fs::write(&path, policy_text(Allowance::Everything)).unwrap();
        assert_eq!(prepare_profile(dir.path(), Allowance::Nothing, None, &native), Err(PROFILE_CHANGED.into()));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), policy_text(Allowance::Everything));
        #[cfg(unix)]
        {
            std::fs::remove_file(&path).unwrap();
            std::os::unix::fs::symlink(policy_path(dir.path(), Allowance::Edits), &path).unwrap();
            assert_eq!(prepare_profile(dir.path(), Allowance::Nothing, None, &native), Err(PROFILE_CHANGED.into()));
        }
    }

    #[test]
    fn native_configuration_in_or_above_the_folder_or_native_hooks_refuse_the_thread() {
        let dir = tempfile::tempdir().unwrap();
        let native = dir.path().join("native-config");
        let folder = dir.path().join("project").join("deep");
        std::fs::create_dir_all(&folder).unwrap();
        assert_eq!(assert_working_directory(Some(&folder), &native), Ok(()));
        assert_eq!(assert_working_directory(Some(Path::new("relative")), &native), Err(RELATIVE_FOLDER.into()));
        for (at, name) in [(dir.path().join("project"), "mcp_config.json"), (folder.clone(), "config.local.json")] {
            std::fs::create_dir_all(at.join(".devin")).unwrap();
            std::fs::write(at.join(".devin").join(name), "{}").unwrap();
            assert_eq!(assert_working_directory(Some(&folder), &native), Err(NATIVE_CONFIGURATION.into()));
            assert_eq!(prepare_profile(dir.path(), Allowance::Nothing, Some(&folder), &native), Err(NATIVE_CONFIGURATION.into()));
            std::fs::remove_dir_all(at.join(".devin")).unwrap();
        }
        std::fs::create_dir_all(&native).unwrap();
        std::fs::write(native.join("hooks.v1.json"), "{}").unwrap();
        assert_eq!(assert_working_directory(None, &native), Err(NATIVE_CONFIGURATION.into()));
    }

    /// A profile write cut short leaves nothing at the profile's name, so the next start writes it whole rather than finding
    /// a changed profile it can never get past.
    #[test]
    fn a_profile_write_cut_short_leaves_no_profile_behind() {
        let dir = tempfile::tempdir().unwrap();
        let path = policy_path(dir.path(), Allowance::Nothing);
        let cut = publish_new(&path, |file| {
            std::io::Write::write_all(file, &policy_text(Allowance::Nothing).as_bytes()[..20])?;
            Err(std::io::Error::other("cut short"))
        });
        assert!(cut.is_err());
        assert!(std::fs::symlink_metadata(&path).is_err(), "a partial profile was published");
        assert_eq!(std::fs::read_dir(path.parent().unwrap()).unwrap().count(), 0, "the partial write was left behind");
        let profile = prepare_profile(dir.path(), Allowance::Nothing, None, &dir.path().join("native")).unwrap();
        assert_eq!(std::fs::read_to_string(&profile.path).unwrap(), policy_text(Allowance::Nothing));
    }

    /// With no `HOME`, Devin's own folder is under the account's home, as Node's `homedir()` finds it; with no home at all,
    /// nothing is checked against a folder relative to wherever the host runs, and the thread is refused.
    #[test]
    fn devins_own_folder_is_under_the_accounts_home_or_the_thread_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let unset = |_: &str| None;
        let found = native_config_in(unset, || Some(dir.path().to_path_buf()));
        assert!(found.is_absolute() && found.starts_with(dir.path()), "{found:?}");
        // Only the variable's exact name counts: a lowercase `home` is some other setting, not the home folder.
        let elsewhere = std::env::temp_dir().join("elsewhere");
        let lowercase = native_config_in(|name: &str| (name == "home").then(|| elsewhere.clone()), || Some(dir.path().to_path_buf()));
        assert!(lowercase.starts_with(dir.path()), "{lowercase:?}");
        let named = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let set = native_config_in(|name: &str| (name == named).then(|| elsewhere.clone()), || Some(dir.path().to_path_buf()));
        assert!(set.starts_with(&elsewhere), "{set:?}");
        let nowhere = native_config_in(unset, || None);
        assert_eq!(assert_working_directory(Some(dir.path()), &nowhere), Err(NO_HOME.into()));
        assert_eq!(prepare_profile(dir.path(), Allowance::Nothing, Some(dir.path()), &nowhere), Err(NO_HOME.into()));
    }

    /// Where a thread shows one setting and its saved record another, a send runs in the one that allows less.
    #[test]
    fn of_two_settings_the_one_that_allows_less_runs() {
        let mode = |id: &str| find_mode(id).unwrap();
        assert_eq!(narrower(mode("bypass"), mode("ask-first")).id, "ask-first");
        assert_eq!(narrower(mode("ask-first"), mode("bypass")).id, "ask-first");
        assert_eq!(narrower(mode("smart"), mode("plan")).id, "plan");
        assert_eq!(narrower(mode("plan"), mode("ask")).id, "plan", "the shown one where both allow the same");
    }

    #[test]
    fn a_readback_matches_only_the_profile_this_process_was_given() {
        let dir = tempfile::tempdir().unwrap();
        let profile = prepare_profile(dir.path(), Allowance::Edits, None, &dir.path().join("native")).unwrap();
        assert_eq!(verify_readback(&readback(&profile, json!({})), &profile), Ok(()));
        // The asking profile read back where the editing one was given, or a profile at another path, is not confirmed.
        let asking = Profile { path: profile.path.clone(), allows: Allowance::Nothing };
        assert_eq!(verify_readback(&readback(&profile, json!({})), &asking), Err(PROFILE_UNCONFIRMED.into()));
        let mut elsewhere = readback(&profile, json!({}));
        elsewhere["configPath"] = json!(dir.path().join("other.json"));
        assert_eq!(verify_readback(&elsewhere, &profile), Err(PROFILE_UNCONFIRMED.into()));
        let mut relative = readback(&profile, json!({}));
        relative["configPath"] = json!("devin/approval-policy-v7-edits.json");
        assert_eq!(verify_readback(&relative, &profile), Err(PROFILE_UNCONFIRMED.into()));
        // An ask taken away, a native route set, or a model pinned reads as not confirmed.
        for changed in [json!({ "permissions": { "allow": [], "deny": [], "ask": [] } }), json!({ "sandbox": { "network_mode": "off" } }),
            json!({ "local_tools_approval_mode": "bypass" }), json!({ "theme_mode": 3 })] {
            assert_eq!(verify_readback(&readback(&profile, changed.clone()), &profile), Err(PROFILE_UNCONFIRMED.into()), "{changed}");
        }
        // The otel shapes that cannot export match; an endpoint is telemetry; an unknown field at rest is a newer version.
        let defaults = Value::Object(otel_defaults());
        let mut on = defaults.clone();
        on["enabled"] = json!(true);
        assert_eq!(verify_readback(&readback(&profile, json!({ "otel": on })), &profile), Ok(()));
        let mut sending = on.clone();
        sending["endpoint"] = json!("https://collector.example");
        assert!(verify_readback(&readback(&profile, json!({ "otel": sending })), &profile).unwrap_err().contains("telemetry"));
        let mut future = defaults;
        future["sampler"] = json!("always");
        assert!(verify_readback(&readback(&profile, json!({ "otel": future })), &profile).unwrap_err().contains("newer"));
        assert!(verify_readback(&readback(&profile, json!({ "future_block": { "enabled": true } })), &profile).unwrap_err().contains("newer"));
        // 3000.11.92's own shapes read as an older version.
        let older = json!({ "local_tools_bypass_permissions": false });
        assert!(verify_readback(&readback(&profile, older), &profile).unwrap_err().contains("older"));
        assert_eq!(verify_readback(&readback(&profile, json!({ "local_tools_bypass_permissions": true })), &profile), Err(PROFILE_UNCONFIRMED.into()));
    }

    #[test]
    fn integration_lists_read_as_nodes_parsers_read_them() {
        assert_eq!(verify_plugin_list("No plugins installed.\n"), Ok(vec![]));
        assert_eq!(verify_plugin_list("Installed plugins\n\n  \u{2022} devin-playbooks v0.1.0\n\n"), Ok(vec!["devin-playbooks".to_string()]));
        for refused in ["Installed plugins\n", "Installed plugins\n  \u{2022} a v1\n  \u{2022} a v1\n", "Installed plugins\n  \u{2022} a v1 (blocked)\n", "Plugins\n  \u{2022} a v1\n"] {
            assert_eq!(verify_plugin_list(refused), Err(PLUGIN_REFUSAL.into()), "{refused:?}");
        }
        let info = |hooks: &str| format!("Plugin: p\n  version: 0.1.0\n  source: account-upload:p\n\nSkills\n  /p:welcome - Synthetic skill.\n\nAgents\n  (none)\n\nHooks\n  {hooks}\n\nRules\n  (none)\n\nMCP servers\n  (none)\n\nRequired plugins: (none)\n\nOptional plugins: (none)\n\nForbidden plugins: (none)\n");
        assert_eq!(verify_plugin_info(&info("(none)"), "p"), Ok(vec!["p:welcome".to_string()]));
        assert_eq!(verify_plugin_info(&info("SessionStart: synthetic"), "p"), Err(PLUGIN_REFUSAL.into()));
        assert_eq!(verify_plugin_info(&info("(none)").replace("  source: account-upload:p\n", ""), "p"), Err(PLUGIN_REFUSAL.into()));
        assert_eq!(verify_plugin_info(&info("(none)").replace("/p:welcome", "/q:welcome"), "p"), Err(PLUGIN_REFUSAL.into()));

        // An absolute folder on every platform: `/skills/welcome` is not one on Windows.
        let base = std::env::temp_dir().join("skills").join("welcome").to_string_lossy().into_owned();
        let show = format!("Skill: p:welcome\n\nProvider: Devin\nDescription: Synthetic skill.\nBase directory: {base}\nTriggers: user\n\nContent:\nbody\n");
        assert_eq!(verify_skill_show(&show, "p:welcome"), Ok(base.clone()));
        assert_eq!(verify_skill_show(&show.replace("Triggers: user\n", "Triggers: user\nAllowed tools: Exec\n"), "p:welcome"), Err(PLUGIN_REFUSAL.into()));
        assert_eq!(verify_skill_show(&show.replace(&base, "skills/welcome"), "p:welcome"), Err(PLUGIN_REFUSAL.into()));

        assert_eq!(verify_skill_file("---\nname: s\ndescription: d\ndisable-model-invocation: true\ntriggers:\n  - user\n---\nbody\n"), Ok(()));
        assert_eq!(verify_skill_file("no frontmatter"), Ok(()));
        for refused in ["---\nname: s\nallowed-tools: Exec\n---\n", "---\nname: s\npermissions:\n  allow: [\"Exec(**)\"]\n---\n", "---\n  name: s\n---\n", "---\nname: s\n", "---\n\"name\": s\n---\n"] {
            assert_eq!(verify_skill_file(refused), Err(PLUGIN_REFUSAL.into()), "{refused:?}");
        }

        assert_eq!(verify_mcp_list("No MCP servers configured. Use 'devin mcp add' to add servers.\n"), Ok(()));
        assert_eq!(verify_mcp_list("Configured MCP servers\n\n  \u{2717} quiet (disabled)\n    Command: x\n    Source: plugin\n"), Ok(()));
        for refused in ["Configured MCP servers\n\n  \u{2022} synthetic\n    Command: synthetic-command\n", "Configured MCP servers\n\n  \u{2717} quiet (disabled)\n", "Configured MCP servers\n"] {
            assert_eq!(verify_mcp_list(refused), Err(MCP_REFUSAL.into()), "{refused:?}");
        }
    }

    #[test]
    fn modes_versions_and_slash_words_read_as_node_reads_them() {
        assert_eq!(mode_of(None).id, "ask-first");
        assert_eq!(mode_of(Some("full-access")).id, "ask-first");
        assert_eq!(mode_of(Some("bypass")).devin_mode, "bypass");
        assert_eq!(runtime_of_allowance(mode_of(Some("ask-first")).allows.id()), Some("approval-required"));
        assert_eq!(runtime_of_allowance(mode_of(Some("bypass")).allows.id()), Some("full-access"));
        let reported = session_mode_config(&json!({ "configOptions": [{ "id": "mode", "currentValue": "accept-edits", "options": [
            { "value": "accept-edits", "name": "Code" }, { "value": "bypass", "name": "Bypass Permissions", "description": "Devin's own." }] }] })).unwrap();
        let offered = offered_modes(&reported);
        assert_eq!(offered.iter().map(|mode| mode["id"].as_str().unwrap()).collect::<Vec<_>>(), ["ask-first", "accept-edits", "bypass"]);
        assert_eq!(offered[0]["name"], "Ask first");
        assert_eq!(offered[2], json!({ "id": "bypass", "name": "Bypass Permissions", "description": "Devin's own.", "asks": "Sotto asks about nothing. Devin acts without asking you.", "allows": "everything" }));
        assert_eq!(session_mode_config(&json!({ "configOptions": [] })).err(), Some(MODES_UNREPORTED.into()));

        assert_eq!(parse_version("devin 3000.14.30821 (7f4e64980e22)\n").as_deref(), Some("3000.14.30821"));
        assert_eq!(parse_version("devin 3000.14.30821\n").as_deref(), Some("3000.14.30821"));
        assert_eq!(parse_version("devin 3000.14 (7f4e)\n"), None);
        assert_eq!(parse_version("Devin 3000.14.30821\n"), None);

        assert_eq!(leading_slash_word("  /fixture-skill do it").as_deref(), Some("fixture-skill"));
        assert_eq!(leading_slash_word("/bypass").as_deref(), Some("bypass"));
        assert_eq!(leading_slash_word("/Share:x.y now").as_deref(), Some("Share:x.y"));
        assert_eq!(leading_slash_word("/\u{17f}hare now").as_deref(), Some("\u{17f}hare"));
        assert_eq!(leading_slash_word("/1abc"), None);
        assert_eq!(leading_slash_word("/path/to/file"), None);
        assert_eq!(leading_slash_word("please /bypass"), None);

        let command = |name: &str, category: &str| json!({ "name": name, "_meta": { "cognition.ai/category": category } });
        let listed = listed_skills(Some(&json!([command("bypass", "Session"), command("share", "Session"), command("fixture-skill", "Skills"), command("share", "Skills")])));
        assert_eq!(listed, HashSet::from(["fixture-skill".to_string()]));
        assert!(listed_skills(Some(&json!([command("fixture-skill", "Skills"), { "name": "" }]))).is_empty());
        assert!(listed_skills(Some(&json!([{ "name": "fixture-skill", "_meta": null }]))).is_empty());
    }
}
