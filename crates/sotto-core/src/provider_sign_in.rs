//! Provider CLI sign-in over a headless host (ADR-0037), porting `src/host/providerSignIn.ts`
//! and `src/shared/hostProviders.ts`.
//!
//! Spawns the provider's own CLI with pipes, extracts its sign-in URL and optional device code
//! in memory for the originating client only, forwards a pasted code on stdin for `paste-code`
//! flows, and connects the provider when the CLI exits cleanly. Neither URLs nor codes are ever
//! logged or written to disk.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::oneshot;

use crate::cli_lookup::{resolve_provider_cli, CliLookupOptions, ResolvedCli};
use crate::providers::acp_side::{
    antigravity_arguments, antigravity_environment_overrides,
    write_antigravity_settings_google_account, ANTIGRAVITY_ENVIRONMENT_KEYS,
    CURSOR_ENVIRONMENT_KEYS,
};
use crate::providers::claude::ENVIRONMENT_KEYS as CLAUDE_ENVIRONMENT_KEYS;
use crate::providers::codex::NATIVE_ENVIRONMENT_KEYS as CODEX_ENVIRONMENT_KEYS;
use crate::providers::grok_side::{
    session_environment_overrides as grok_session_environment_overrides,
    SESSION_ENVIRONMENT_KEYS as GROK_ENVIRONMENT_KEYS,
};
use crate::providers::side_process::keep_only_environment;

fn apply_windows_no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// Kills a Hermes launcher's process tree on Windows (`taskkill /T /F /PID`) so its isolated
/// Python child does not keep polling after a sign-in ends or times out (Node `stopProcessTree`).
fn stop_hermes_windows_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = std::process::Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
    }
}

async fn kill_sign_in_child(provider: &str, child: &mut tokio::process::Child) {
    #[cfg(windows)]
    if provider == "hermes" {
        if let Some(pid) = child.id() {
            let _ = tokio::task::spawn_blocking(move || stop_hermes_windows_tree(pid)).await;
        }
    }
    #[cfg(not(windows))]
    let _ = provider;
    let _ = child.start_kill();
    let _ = child.wait().await;
}

/// How long a sign-in lives on the host before its client is stopped and what it printed is dropped.
pub const PROVIDER_SIGN_IN_LIFETIME: Duration = Duration::from_secs(15 * 60);
/// How long a client has to print its page before the sign-in is given up.
pub const PROVIDER_SIGN_IN_START_TIMEOUT: Duration = Duration::from_secs(30);
/// How long an ended sign-in can still be read, so the client that started it learns how it ended.
pub const PROVIDER_SIGN_IN_KEEP_ENDED: Duration = Duration::from_secs(2 * 60);
/// Maximum length of a sign-in's `message` field (`SIGN_IN_MESSAGE_MAX`, `hostProviders.ts:113`).
pub const SIGN_IN_MESSAGE_MAX: usize = 600;
/// Maximum length of a pasted sign-in code (`PASTED_CODE_MAX`, `hostProviders.ts:126`).
pub const PASTED_CODE_MAX: usize = 2048;
/// Maximum stdout/stderr bytes buffered while waiting for the sign-in URL/code.
const OUTPUT_LIMIT: usize = 64 * 1024;

/// Node's Hermes `safeEnvironment` (`src/main/agents/hermesRpc.ts:44`), lowercase.
pub(crate) const HERMES_ENVIRONMENT_KEYS: &[&str] = &[
    "path",
    "pathext",
    "systemroot",
    "windir",
    "comspec",
    "temp",
    "tmp",
    "tmpdir",
    "home",
    "user",
    "logname",
    "username",
    "userprofile",
    "homedrive",
    "homepath",
    "appdata",
    "localappdata",
    "programdata",
    "allusersprofile",
    "lang",
    "lc_all",
    "lc_ctype",
    "tz",
    "https_proxy",
    "http_proxy",
    "no_proxy",
    "ssl_cert_file",
    "ssl_cert_dir",
];

pub type BoxFuture<'a, T> = Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// Wire representation of one active or recently ended sign-in (`HostSignIn`, `hostProviders.ts:114-119`).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostSignIn {
    pub id: String,
    pub provider: String,
    pub shape: &'static str,
    pub stage: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_in_minutes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Refusal returned to the client with its exact sentence (`ProviderSignInRefusal`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderSignInRefusal(pub String);

impl std::fmt::Display for ProviderSignInRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Command specification resolved for one provider sign-in.
#[derive(Debug, Clone)]
pub struct SignInCommand {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub allow_env_keys: Option<&'static [&'static str]>,
    pub env_overrides: Vec<(String, String)>,
}

/// Callbacks for resolving provider sign-in commands and connecting once sign-in succeeds.
pub trait SignInBackend: Send + Sync {
    fn resolve_command(&self, provider: &str) -> BoxFuture<'_, Option<SignInCommand>>;
    fn resolve_hermes_logout(&self) -> BoxFuture<'_, Option<SignInCommand>>;
    fn connect_provider(&self, provider: &str, client_id: &str) -> BoxFuture<'_, Option<String>>;
    fn on_hermes_signed_out(&self) -> BoxFuture<'_, ()>;
}

/// Default backend using local CLI discovery and a caller-provided connect callback.
pub struct SystemSignInBackend {
    data_directory: PathBuf,
    connect: Arc<dyn Fn(String, String) -> BoxFuture<'static, Option<String>> + Send + Sync>,
    hermes_signed_out: Arc<dyn Fn() -> BoxFuture<'static, ()> + Send + Sync>,
}

impl SystemSignInBackend {
    pub fn new(
        data_directory: PathBuf,
        connect: Arc<dyn Fn(String, String) -> BoxFuture<'static, Option<String>> + Send + Sync>,
        hermes_signed_out: Arc<dyn Fn() -> BoxFuture<'static, ()> + Send + Sync>,
    ) -> Self {
        Self {
            data_directory,
            connect,
            hermes_signed_out,
        }
    }
}

/// Finds Hermes's private Python interpreter sitting beside the resolved `hermes` binary
/// (`hermesPython`, `src/main/agents/hermesRpc.ts:70-74`).
pub(crate) fn hermes_python(executable: &Path) -> Option<PathBuf> {
    let bin = executable.parent()?;
    let names: &[&str] = if cfg!(windows) {
        &["python.exe", "python"]
    } else {
        &["python"]
    };
    names
        .iter()
        .map(|name| bin.join(name))
        .find(|path| path.is_file())
}

/// Keeps discovered user tools on `PATH` while stripping Hermes's private venv `bin` folder when
/// a private Python interpreter sits beside `executable` (`withHermesPath`, `hermesRpc.ts:77-84`).
pub(crate) fn with_hermes_path(augmented_path: &str, executable: &Path) -> String {
    if hermes_python(executable).is_none() {
        return augmented_path.to_string();
    }
    let Some(private_bin) = executable.parent() else {
        return augmented_path.to_string();
    };
    let filtered: Vec<PathBuf> = std::env::split_paths(augmented_path)
        .filter(|folder| folder.as_path() != private_bin)
        .collect();
    std::env::join_paths(filtered)
        .map(|os| os.to_string_lossy().into_owned())
        .unwrap_or_else(|_| augmented_path.to_string())
}

/// Runs a Python snippet through Hermes's private interpreter (`-I -c`) or the official launcher's
/// `--run-module timeit` wrapper (`hermesPythonCommand`, `src/main/agents/hermesRpc.ts:87-91`).
pub(crate) fn hermes_python_command(executable: &Path, script: &str) -> (PathBuf, Vec<String>) {
    if let Some(python) = hermes_python(executable) {
        (python, vec!["-I".into(), "-c".into(), script.into()])
    } else {
        (
            executable.to_path_buf(),
            vec![
                "--run-module".into(),
                "timeit".into(),
                "--number".into(),
                "1".into(),
                "--repeat".into(),
                "1".into(),
                script.into(),
            ],
        )
    }
}

/// Builds a Hermes account command (sign-in or logout) using a line-buffered Python wrapper so
/// device codes flush immediately through pipes even under the official launcher's isolated `-I`
/// Python (`hermesAccountCommand`, `src/host/providerSignIn.ts:74-92`).
pub(crate) fn hermes_account_command(
    resolved: ResolvedCli,
    hermes_home: &Path,
    args: &[&str],
) -> SignInCommand {
    let _ = std::fs::create_dir_all(hermes_home);
    // Follow symlinks so private Python beside the real script is found (`findHermesExecutable`).
    let real_executable = std::fs::canonicalize(&resolved.executable).unwrap_or(resolved.executable);
    let mut argv = Vec::with_capacity(args.len() + 1);
    argv.push("hermes");
    argv.extend_from_slice(args);
    let argv_json = serde_json::to_string(&argv).unwrap_or_else(|_| "[\"hermes\"]".into());
    let script = format!(
        "import sys\nsys.stdout.reconfigure(line_buffering=True)\nfrom hermes_cli.main import main\nsys.argv = {argv_json}\ntry:\n main()\nexcept SystemExit as error:\n if error.code not in (None, 0): raise"
    );
    let (executable, cmd_args) = if resolved.prefix_args.is_empty() {
        hermes_python_command(&real_executable, &script)
    } else {
        let mut full_args = resolved.prefix_args;
        full_args.extend(args.iter().map(|s| (*s).to_string()));
        (real_executable.clone(), full_args)
    };
    let path_value = with_hermes_path(&resolved.augmented_path, &real_executable);
    let env_overrides = vec![
        ("PATH".into(), path_value),
        ("HERMES_HOME".into(), hermes_home.to_string_lossy().into_owned()),
        (
            "CODEX_HOME".into(),
            hermes_home.join("codex").to_string_lossy().into_owned(),
        ),
    ];
    SignInCommand {
        executable,
        args: cmd_args,
        allow_env_keys: Some(HERMES_ENVIRONMENT_KEYS),
        env_overrides,
    }
}

/// Pure builder for a provider's sign-in `SignInCommand`, matching Node's `defaultSignInCommand`
/// (`src/host/providerSignIn.ts:98-133`).
pub(crate) fn build_sign_in_command(
    provider: &str,
    data_dir: &Path,
    resolved: ResolvedCli,
) -> Option<SignInCommand> {
    let args: &[&str] = provider_sign_in_args(provider)?;
    if provider == "hermes" {
        if data_dir.as_os_str().is_empty() {
            return None;
        }
        return Some(hermes_account_command(resolved, &data_dir.join("hermes"), args));
    }
    let mut cmd_args: Vec<String> = resolved.prefix_args;
    let (allow_env_keys, mut env_overrides): (Option<&'static [&'static str]>, Vec<(String, String)>) =
        match provider {
            "codex" => (
                Some(CODEX_ENVIRONMENT_KEYS),
                vec![("NO_COLOR".into(), "1".into())],
            ),
            "grok" => {
                let mut overrides = grok_session_environment_overrides();
                overrides.push(("NO_COLOR".into(), "1".into()));
                (Some(GROK_ENVIRONMENT_KEYS), overrides)
            }
            "claude" => (Some(CLAUDE_ENVIRONMENT_KEYS), Vec::new()),
            "cursor" => {
                if data_dir.as_os_str().is_empty() {
                    return None;
                }
                (
                    Some(CURSOR_ENVIRONMENT_KEYS),
                    vec![
                        (
                            "CURSOR_CONFIG_DIR".into(),
                            data_dir
                                .join("cursor")
                                .join("config")
                                .to_string_lossy()
                                .into_owned(),
                        ),
                        ("CURSOR_INVOKED_AS".into(), "agent".into()),
                        ("NO_OPEN_BROWSER".into(), "1".into()),
                    ],
                )
            }
            "antigravity" => {
                if data_dir.as_os_str().is_empty() {
                    return None;
                }
                write_antigravity_settings_google_account(data_dir).ok()?;
                cmd_args.extend(antigravity_arguments(data_dir));
                (
                    Some(ANTIGRAVITY_ENVIRONMENT_KEYS),
                    antigravity_environment_overrides(data_dir),
                )
            }
            _ => return None,
        };
    env_overrides.push(("PATH".into(), resolved.augmented_path));
    cmd_args.extend(args.iter().map(|s| (*s).to_string()));
    Some(SignInCommand {
        executable: resolved.executable,
        args: cmd_args,
        allow_env_keys,
        env_overrides,
    })
}

/// Pure builder for Hermes's logout `SignInCommand`, matching Node's `hermesAccountCommand`
/// (`src/host/providerSignIn.ts:310-322`).
pub(crate) fn build_hermes_logout_command(
    data_dir: &Path,
    resolved: ResolvedCli,
) -> Option<SignInCommand> {
    if data_dir.as_os_str().is_empty() {
        return None;
    }
    Some(hermes_account_command(
        resolved,
        &data_dir.join("hermes"),
        &["logout", "--provider", "openai-codex"],
    ))
}

impl SignInBackend for SystemSignInBackend {
    fn resolve_command(&self, provider: &str) -> BoxFuture<'_, Option<SignInCommand>> {
        let provider = provider.to_string();
        let data_dir = self.data_directory.clone();
        Box::pin(async move {
            let _ = provider_sign_in_args(&provider)?;
            tokio::task::spawn_blocking(move || {
                let opts = CliLookupOptions::from_process_env();
                let resolved = resolve_provider_cli(&provider, &data_dir, &opts)?;
                build_sign_in_command(&provider, &data_dir, resolved)
            })
            .await
            .ok()
            .flatten()
        })
    }

    fn resolve_hermes_logout(&self) -> BoxFuture<'_, Option<SignInCommand>> {
        let data_dir = self.data_directory.clone();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || {
                let opts = CliLookupOptions::from_process_env();
                let resolved = resolve_provider_cli("hermes", &data_dir, &opts)?;
                build_hermes_logout_command(&data_dir, resolved)
            })
            .await
            .ok()
            .flatten()
        })
    }

    fn connect_provider(&self, provider: &str, client_id: &str) -> BoxFuture<'_, Option<String>> {
        (self.connect)(provider.to_string(), client_id.to_string())
    }

    fn on_hermes_signed_out(&self) -> BoxFuture<'_, ()> {
        (self.hermes_signed_out)()
    }
}

pub fn provider_sign_in_shape(provider: &str) -> Option<&'static str> {
    match provider {
        "codex" | "grok" | "hermes" => Some("device-code"),
        "claude" | "antigravity" => Some("paste-code"),
        "cursor" => Some("page"),
        _ => None,
    }
}

pub fn provider_sign_in_args(provider: &str) -> Option<&'static [&'static str]> {
    match provider {
        "codex" | "grok" => Some(&["login", "--device-auth"]),
        "claude" => Some(&["auth", "login", "--claudeai"]),
        "cursor" => Some(&["login"]),
        "hermes" => Some(&["auth", "add", "openai-codex", "--type", "oauth", "--no-browser"]),
        "antigravity" => Some(&["--login"]),
        _ => None,
    }
}

pub fn provider_sign_in_label(provider: &str) -> &'static str {
    match provider {
        "codex" => "Codex",
        "claude" => "Claude Code",
        "grok" => "Grok Build",
        "devin" => "Devin",
        "muse" => "Muse",
        "opencode" => "OpenCode",
        "cursor" => "Cursor",
        "deepseek" => "DeepSeek",
        "hermes" => "Hermes",
        "pi" => "Pi",
        "antigravity" => "Antigravity",
        _ => "Provider",
    }
}

pub fn provider_sign_in_pages(provider: &str) -> &'static [&'static str] {
    match provider {
        "codex" | "hermes" => &["auth.openai.com"],
        "grok" => &["accounts.x.ai"],
        "claude" => &["claude.com", "claude.ai"],
        "cursor" => &["cursor.com"],
        "antigravity" => &["accounts.google.com"],
        _ => &[],
    }
}

/// Validates a sign-in URL against `PROVIDER_SIGN_IN_PAGES` (`isProviderSignInPage`, `hostProviders.ts:99-105`).
/// Must be `https://`, no port, no userinfo, no whitespace, <= 4096 chars, exact hostname match.
pub fn is_provider_sign_in_page(provider: &str, value: &str) -> bool {
    if value.len() > 4096 || value.chars().any(char::is_whitespace) {
        return false;
    }
    let Some(host) = extract_https_hostname(value) else {
        return false;
    };
    provider_sign_in_pages(provider).contains(&host.as_str())
}

fn extract_https_hostname(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://")?;
    let authority_end = rest
        .find(['/', '?', '#'])
        .unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() || authority.contains('@') || authority.contains(':') {
        return None;
    }
    // Reject non-hostname characters.
    if !authority
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        return None;
    }
    Some(authority.to_ascii_lowercase())
}

/// Strips ANSI OSC, CSI, and 2-byte ESC terminal sequences (`TERMINAL_SEQUENCES`, `providerSignIn.ts:64`).
pub fn strip_terminal_sequences(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b && i + 1 < bytes.len() {
            match bytes[i + 1] {
                b']' => {
                    // OSC: `\x1b]...(\x07|\x1b\\)`
                    let mut j = i + 2;
                    while j < bytes.len() {
                        if bytes[j] == 0x07 {
                            j += 1;
                            break;
                        }
                        if bytes[j] == 0x1b && j + 1 < bytes.len() && bytes[j + 1] == b'\\' {
                            j += 2;
                            break;
                        }
                        j += 1;
                    }
                    i = j;
                    continue;
                }
                b'[' => {
                    // CSI: `\x1b\[[0-9;?]*[ -/]*[@-~]`
                    let mut j = i + 2;
                    while j < bytes.len() && (bytes[j].is_ascii_digit() || matches!(bytes[j], b';' | b'?')) {
                        j += 1;
                    }
                    while j < bytes.len() && (0x20..=0x2f).contains(&bytes[j]) {
                        j += 1;
                    }
                    if j < bytes.len() && (0x40..=0x7e).contains(&bytes[j]) {
                        j += 1;
                    }
                    i = j;
                    continue;
                }
                b if (0x40..=0x5a).contains(&b) || matches!(b, b'\\' | b'-' | b'_') => {
                    i += 2;
                    continue;
                }
                _ => {}
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Finds the first `https://...` URL that is followed by at least one more character (`followed()`).
fn find_followed_https_url(text: &str) -> Option<String> {
    let start = text.find("https://")?;
    let tail = &text[start..];
    let len = tail
        .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | '`'))
        .unwrap_or(tail.len());
    // Must be followed by at least one char in `text` so a mid-chunk URL is not parsed prematurely.
    if start + len >= text.len() {
        return None;
    }
    let raw = &tail[..len];
    let trimmed = raw.trim_end_matches(['.', ',', ';', ':', ')', ']']);
    if trimmed.len() <= "https://".len() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Finds a device code `\b([A-Z0-9]{4,5}-[A-Z0-9]{4,6})\b`.
fn find_device_code(text: &str, require_followed: bool) -> Option<String> {
    let bytes = text.as_bytes();
    let is_word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let is_code_char = |b: u8| b.is_ascii_uppercase() || b.is_ascii_digit();

    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'-' {
            // Walk back up to 5 uppercase/digit chars.
            let mut left = i;
            while left > 0 && is_code_char(bytes[left - 1]) {
                left -= 1;
            }
            let left_len = i - left;
            // Walk forward up to 6 uppercase/digit chars.
            let mut right = i + 1;
            while right < bytes.len() && is_code_char(bytes[right]) {
                right += 1;
            }
            let right_len = right - (i + 1);
            let left_boundary = left == 0 || !is_word(bytes[left - 1]);
            let right_boundary = right == bytes.len() || !is_word(bytes[right]);
            if (4..=5).contains(&left_len)
                && (4..=6).contains(&right_len)
                && left_boundary
                && right_boundary
                && (!require_followed || right < bytes.len())
            {
                return Some(text[left..right].to_string());
            }
        }
        i += 1;
    }
    None
}

fn find_expires_minutes(text: &str) -> Option<u32> {
    let lower = text.to_ascii_lowercase();
    let needle = "expires in ";
    let idx = lower.find(needle)?;
    let rest = &lower[idx + needle.len()..];
    let digits_end = rest
        .bytes()
        .take_while(u8::is_ascii_digit)
        .count();
    if !(1..=2).contains(&digits_end) {
        return None;
    }
    let after = &rest[digits_end..];
    if !after.starts_with(" minute") {
        return None;
    }
    let val: u32 = rest[..digits_end].parse().ok()?;
    (1..=60).contains(&val).then_some(val)
}

fn is_ended_stage(stage: &str) -> bool {
    matches!(stage, "connected" | "refused" | "failed" | "ended")
}

fn truncate_message(msg: String) -> String {
    if msg.chars().count() <= SIGN_IN_MESSAGE_MAX {
        return msg;
    }
    let cut: String = msg.chars().take(SIGN_IN_MESSAGE_MAX - 1).collect();
    format!("{}\u{2026}", cut.trim_end())
}

struct SignInEntry {
    view: HostSignIn,
    client_id: String,
    shape: &'static str,
    output: String,
    code_sent: bool,
    stdin_tx: Option<tokio::sync::mpsc::UnboundedSender<String>>,
    kill_tx: Option<oneshot::Sender<()>>,
    ready_tx: Option<oneshot::Sender<()>>,
    gen: u64,
}

struct SignInState {
    entries: HashMap<String, SignInEntry>,
    closed: bool,
    hermes_signing_out: bool,
    next_gen: u64,
}

/// Manages active provider CLI sign-ins for a host (`ProviderSignIns`, `providerSignIn.ts:147-337`).
pub struct ProviderSignIns {
    backend: Arc<dyn SignInBackend>,
    state: Arc<Mutex<SignInState>>,
    lifetime: Duration,
    start_timeout: Duration,
    keep_ended: Duration,
}

impl ProviderSignIns {
    pub fn new(backend: Arc<dyn SignInBackend>) -> Self {
        Self::with_timeouts(
            backend,
            PROVIDER_SIGN_IN_LIFETIME,
            PROVIDER_SIGN_IN_START_TIMEOUT,
            PROVIDER_SIGN_IN_KEEP_ENDED,
        )
    }

    pub fn with_timeouts(
        backend: Arc<dyn SignInBackend>,
        lifetime: Duration,
        start_timeout: Duration,
        keep_ended: Duration,
    ) -> Self {
        Self {
            backend,
            state: Arc::new(Mutex::new(SignInState {
                entries: HashMap::new(),
                closed: false,
                hermes_signing_out: false,
                next_gen: 1,
            })),
            lifetime,
            start_timeout,
            keep_ended,
        }
    }

    /// Starts a provider's sign-in for `client_id` and resolves once the CLI prints its page
    /// (and device code when applicable), or ends without one.
    pub async fn start(
        &self,
        provider: &str,
        client_id: &str,
    ) -> Result<HostSignIn, ProviderSignInRefusal> {
        let name = provider_sign_in_label(provider);
        let shape = provider_sign_in_shape(provider).ok_or_else(|| {
            ProviderSignInRefusal(format!(
                "{name} signs in from a terminal on the host. Nothing was changed."
            ))
        })?;

        let (id, gen) = {
            let mut st = self.state.lock().unwrap();
            if st.closed {
                return Err(ProviderSignInRefusal(
                    "This host is stopping. Nothing was signed in. Connect again and try once more."
                        .into(),
                ));
            }
            if provider == "hermes" && st.hermes_signing_out {
                return Err(ProviderSignInRefusal(
                    "Hermes is signing out. Try again in a moment.".into(),
                ));
            }
            let existing_ids: Vec<String> = st
                .entries
                .iter()
                .filter(|(_, e)| e.view.provider == provider && !is_ended_stage(e.view.stage))
                .map(|(k, _)| k.clone())
                .collect();
            for existing in existing_ids {
                end_entry_locked(&mut st, &existing, "ended", None, &self.state, self.keep_ended);
            }
            let id = uuid::Uuid::new_v4().to_string();
            let gen = st.next_gen;
            st.next_gen += 1;
            st.entries.insert(
                id.clone(),
                SignInEntry {
                    view: HostSignIn {
                        id: id.clone(),
                        provider: provider.to_string(),
                        shape,
                        stage: "starting",
                        url: None,
                        code: None,
                        page: None,
                        expires_in_minutes: None,
                        message: None,
                    },
                    client_id: client_id.to_string(),
                    shape,
                    output: String::new(),
                    code_sent: false,
                    stdin_tx: None,
                    kill_tx: None,
                    ready_tx: None,
                    gen,
                },
            );
            (id, gen)
        };

        let command = self.backend.resolve_command(provider).await;

        {
            let mut st = self.state.lock().unwrap();
            if st.closed {
                return Ok(st
                    .entries
                    .get(&id)
                    .map(|e| e.view.clone())
                    .unwrap_or_else(|| ended_placeholder(&id, provider, shape)));
            }
            match st.entries.get(&id) {
                Some(entry) if entry.gen == gen && !is_ended_stage(entry.view.stage) => {}
                Some(entry) => return Ok(entry.view.clone()),
                None => return Ok(ended_placeholder(&id, provider, shape)),
            }
            if command.is_none() {
                st.entries.remove(&id);
                return Err(ProviderSignInRefusal(format!(
                    "{name} is not installed on this host, so it cannot sign in. Nothing was changed."
                )));
            }
        }

        let cmd_spec = command.unwrap();
        let mut cmd = Command::new(&cmd_spec.executable);
        cmd.args(&cmd_spec.args)
            .stdin(if shape == "paste-code" {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(home) = CliLookupOptions::from_process_env().home {
            cmd.current_dir(home);
        }
        apply_windows_no_window(&mut cmd);
        if let Some(keys) = cmd_spec.allow_env_keys {
            keep_only_environment(&mut cmd, keys);
        }
        for (k, v) in &cmd_spec.env_overrides {
            cmd.env(k, v);
        }

        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(_) => {
                let mut st = self.state.lock().unwrap();
                end_entry_locked(
                    &mut st,
                    &id,
                    "failed",
                    Some(format!(
                        "{name} could not be started on this host. Nothing was changed."
                    )),
                    &self.state,
                    self.keep_ended,
                );
                return Ok(st
                    .entries
                    .get(&id)
                    .map(|e| e.view.clone())
                    .unwrap_or_else(|| ended_placeholder(&id, provider, shape)));
            }
        };

        let (ready_tx, ready_rx) = oneshot::channel::<()>();
        let (kill_tx, mut kill_rx) = oneshot::channel::<()>();
        let stdin_tx = if let Some(mut stdin) = child.stdin.take() {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
            tokio::spawn(async move {
                while let Some(line) = rx.recv().await {
                    if stdin.write_all(line.as_bytes()).await.is_err() {
                        break;
                    }
                    let _ = stdin.flush().await;
                }
            });
            Some(tx)
        } else {
            None
        };

        let early_ended = {
            let mut st = self.state.lock().unwrap();
            if st.closed
                || st
                    .entries
                    .get(&id)
                    .is_none_or(|e| e.gen != gen || is_ended_stage(e.view.stage))
            {
                Some(
                    st.entries
                        .get(&id)
                        .map(|e| e.view.clone())
                        .unwrap_or_else(|| ended_placeholder(&id, provider, shape)),
                )
            } else {
                if let Some(entry) = st.entries.get_mut(&id) {
                    entry.stdin_tx = stdin_tx;
                    entry.kill_tx = Some(kill_tx);
                    entry.ready_tx = Some(ready_tx);
                }
                None
            }
        };
        if let Some(view) = early_ended {
            kill_sign_in_child(provider, &mut child).await;
            return Ok(view);
        }

        let stdout_task = child.stdout.take().map(|out| {
            spawn_output_reader(
                out,
                Arc::clone(&self.state),
                id.clone(),
                gen,
                self.keep_ended,
            )
        });
        let stderr_task = child.stderr.take().map(|err| {
            spawn_output_reader(
                err,
                Arc::clone(&self.state),
                id.clone(),
                gen,
                self.keep_ended,
            )
        });

        // Start timeout: if still `starting` after `start_timeout`, fail.
        {
            let st_arc = Arc::clone(&self.state);
            let id_t = id.clone();
            let start_timeout = self.start_timeout;
            let keep_ended = self.keep_ended;
            tokio::spawn(async move {
                tokio::time::sleep(start_timeout).await;
                let mut st = st_arc.lock().unwrap();
                if st
                    .entries
                    .get(&id_t)
                    .is_some_and(|e| e.gen == gen && e.view.stage == "starting")
                {
                    end_entry_locked(
                        &mut st,
                        &id_t,
                        "failed",
                        Some(format!("{name} did not show a sign-in page. Nothing was changed.")),
                        &st_arc,
                        keep_ended,
                    );
                }
            });
        }

        // Lifetime timeout: stop after 15 minutes if still open.
        {
            let st_arc = Arc::clone(&self.state);
            let id_t = id.clone();
            let lifetime = self.lifetime;
            let keep_ended = self.keep_ended;
            tokio::spawn(async move {
                tokio::time::sleep(lifetime).await;
                let mut st = st_arc.lock().unwrap();
                if st
                    .entries
                    .get(&id_t)
                    .is_some_and(|e| e.gen == gen && !is_ended_stage(e.view.stage))
                {
                    end_entry_locked(
                        &mut st,
                        &id_t,
                        "ended",
                        Some("The sign-in ran out of time.".into()),
                        &st_arc,
                        keep_ended,
                    );
                }
            });
        }

        // Child watcher: wait for exit or kill signal, drain stdout/stderr before inspecting exit
        // state (Node uses `close`), and connect provider on exit 0.
        {
            let st_arc = Arc::clone(&self.state);
            let backend = Arc::clone(&self.backend);
            let id_w = id.clone();
            let provider_w = provider.to_string();
            let keep_ended = self.keep_ended;
            tokio::spawn(async move {
                let exit_code = tokio::select! {
                    status = child.wait() => status.ok().and_then(|s| s.code()),
                    _ = &mut kill_rx => {
                        kill_sign_in_child(&provider_w, &mut child).await;
                        return;
                    }
                };
                if let Some(task) = stdout_task {
                    let _ = tokio::time::timeout(Duration::from_secs(2), task).await;
                }
                if let Some(task) = stderr_task {
                    let _ = tokio::time::timeout(Duration::from_secs(2), task).await;
                }
                let (client_id, was_starting, code_sent, still_active) = {
                    let mut st = st_arc.lock().unwrap();
                    let Some(entry) = st.entries.get_mut(&id_w) else {
                        return;
                    };
                    if entry.gen != gen || is_ended_stage(entry.view.stage) {
                        return;
                    }
                    let was_starting = entry.view.stage == "starting";
                    let code_sent = entry.code_sent;
                    let client_id = entry.client_id.clone();
                    if exit_code != Some(0) {
                        let (stage, msg) = if code_sent {
                            ("refused", None)
                        } else if was_starting {
                            (
                                "failed",
                                Some(format!(
                                    "{name} stopped before it showed a sign-in page. Nothing was changed."
                                )),
                            )
                        } else {
                            ("failed", None)
                        };
                        end_entry_locked(&mut st, &id_w, stage, msg, &st_arc, keep_ended);
                        return;
                    }
                    entry.view.stage = "finishing";
                    entry.view.url = None;
                    entry.view.code = None;
                    entry.view.page = None;
                    entry.view.expires_in_minutes = None;
                    (client_id, was_starting, code_sent, true)
                };
                let _ = (was_starting, code_sent, still_active);
                let err = backend.connect_provider(&provider_w, &client_id).await;
                let mut st = st_arc.lock().unwrap();
                if st
                    .entries
                    .get(&id_w)
                    .is_some_and(|e| e.gen == gen && !is_ended_stage(e.view.stage))
                {
                    let (stage, msg) = match err {
                        Some(e) => ("failed", Some(format!("{name} signed in, but did not connect: {e}"))),
                        None => ("connected", None),
                    };
                    end_entry_locked(&mut st, &id_w, stage, msg, &st_arc, keep_ended);
                }
            });
        }

        let _ = ready_rx.await;
        let st = self.state.lock().unwrap();
        Ok(st
            .entries
            .get(&id)
            .map(|e| e.view.clone())
            .unwrap_or_else(|| ended_placeholder(&id, provider, shape)))
    }

    /// Reads an active or recently ended sign-in for its originating client only.
    pub fn read(&self, sign_in_id: &str, client_id: &str) -> Option<HostSignIn> {
        let st = self.state.lock().unwrap();
        st.entries
            .get(sign_in_id)
            .filter(|e| e.client_id == client_id)
            .map(|e| e.view.clone())
    }

    /// Writes a pasted code to a `paste-code` sign-in's stdin (`ProviderSignIns.code`).
    pub fn code(
        &self,
        sign_in_id: &str,
        client_id: &str,
        code: &str,
    ) -> Result<HostSignIn, ProviderSignInRefusal> {
        let mut st = self.state.lock().unwrap();
        let entry = st
            .entries
            .get_mut(sign_in_id)
            .filter(|e| e.client_id == client_id && !is_ended_stage(e.view.stage))
            .ok_or_else(|| {
                ProviderSignInRefusal(
                    "This sign-in has ended. Nothing was signed in. Start it again.".into(),
                )
            })?;
        if entry.shape != "paste-code" || entry.view.stage != "waiting" || entry.stdin_tx.is_none()
        {
            return Err(ProviderSignInRefusal(
                "This sign-in is not waiting for a code. Nothing was sent.".into(),
            ));
        }
        let text = code.trim();
        if text.is_empty()
            || text.len() > PASTED_CODE_MAX
            || text.chars().any(|ch| (ch as u32) < 32 || (ch as u32) == 127)
        {
            return Err(ProviderSignInRefusal(
                "That code has characters a sign-in code does not. Copy it from the page again. Nothing was sent.".into(),
            ));
        }
        if entry.view.provider == "claude" && !is_valid_claude_code(text) {
            return Err(ProviderSignInRefusal(
                "That is not the whole code. Copy all of it from the page, then paste it again. Nothing was sent.".into(),
            ));
        }
        if let Some(ref tx) = entry.stdin_tx {
            let _ = tx.send(format!("{text}\n"));
        }
        entry.code_sent = true;
        entry.view.stage = "finishing";
        Ok(entry.view.clone())
    }

    /// Cancels an active sign-in for its originating client.
    pub fn cancel(&self, sign_in_id: &str, client_id: &str) {
        let mut st = self.state.lock().unwrap();
        let matches = st
            .entries
            .get(sign_in_id)
            .is_some_and(|e| e.client_id == client_id && !is_ended_stage(e.view.stage));
        if matches {
            end_entry_locked(&mut st, sign_in_id, "ended", None, &self.state, self.keep_ended);
        }
    }

    /// Signs out Hermes's OAuth session (`ProviderSignIns.signOutHermes`).
    pub async fn sign_out_hermes(&self) -> Result<(), ProviderSignInRefusal> {
        {
            let mut st = self.state.lock().unwrap();
            let active_hermes = st
                .entries
                .values()
                .any(|e| e.view.provider == "hermes" && !is_ended_stage(e.view.stage));
            if st.closed || st.hermes_signing_out || active_hermes {
                return Err(ProviderSignInRefusal(
                    "Hermes cannot sign out right now. Close any sign-in and try again.".into(),
                ));
            }
            st.hermes_signing_out = true;
        }
        struct ResetGuard(Arc<Mutex<SignInState>>);
        impl Drop for ResetGuard {
            fn drop(&mut self) {
                if let Ok(mut st) = self.0.lock() {
                    st.hermes_signing_out = false;
                }
            }
        }
        let _guard = ResetGuard(Arc::clone(&self.state));

        let cmd_spec = self.backend.resolve_hermes_logout().await;
        let closed = self.state.lock().unwrap().closed;
        let Some(cmd_spec) = cmd_spec.filter(|_| !closed) else {
            return Err(ProviderSignInRefusal(
                "Hermes could not start to sign out. Try again.".into(),
            ));
        };

        let mut cmd = Command::new(&cmd_spec.executable);
        cmd.args(&cmd_spec.args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        apply_windows_no_window(&mut cmd);
        if let Some(keys) = cmd_spec.allow_env_keys {
            keep_only_environment(&mut cmd, keys);
        }
        for (k, v) in &cmd_spec.env_overrides {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().map_err(|_| {
            ProviderSignInRefusal("Hermes could not start to sign out. Try again.".into())
        })?;
        let status = match tokio::time::timeout(Duration::from_secs(30), child.wait()).await {
            Ok(Ok(status)) => status,
            Ok(Err(_)) => {
                return Err(ProviderSignInRefusal(
                    "Hermes could not finish signing out. Check the connection and try again."
                        .into(),
                ));
            }
            Err(_) => {
                kill_sign_in_child("hermes", &mut child).await;
                return Err(ProviderSignInRefusal(
                    "Hermes could not finish signing out. Check the connection and try again."
                        .into(),
                ));
            }
        };
        if !status.success() {
            return Err(ProviderSignInRefusal(
                "Hermes could not finish signing out. Check the connection and try again.".into(),
            ));
        }
        self.backend.on_hermes_signed_out().await;
        Ok(())
    }

    /// Stops all active sign-ins on host shutdown.
    pub fn close(&self) {
        let mut st = self.state.lock().unwrap();
        st.closed = true;
        let ids: Vec<String> = st.entries.keys().cloned().collect();
        for id in ids {
            end_entry_locked(&mut st, &id, "ended", None, &self.state, self.keep_ended);
        }
        st.entries.clear();
    }
}

fn is_valid_claude_code(text: &str) -> bool {
    let mut parts = text.split('#');
    let (Some(a), Some(b), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    !a.is_empty()
        && !b.is_empty()
        && !a.chars().any(char::is_whitespace)
        && !b.chars().any(char::is_whitespace)
}

fn ended_placeholder(id: &str, provider: &str, shape: &'static str) -> HostSignIn {
    HostSignIn {
        id: id.to_string(),
        provider: provider.to_string(),
        shape,
        stage: "ended",
        url: None,
        code: None,
        page: None,
        expires_in_minutes: None,
        message: None,
    }
}

fn spawn_output_reader<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
    mut reader: R,
    state: Arc<Mutex<SignInState>>,
    id: String,
    gen: u64,
    keep_ended: Duration,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let chunk = String::from_utf8_lossy(&buf[..n]);
                    let mut st = state.lock().unwrap();
                    let Some(entry) = st.entries.get_mut(&id) else {
                        break;
                    };
                    if entry.gen != gen || entry.view.stage != "starting" {
                        continue;
                    }
                    if entry.output.len() < OUTPUT_LIMIT {
                        let rem = OUTPUT_LIMIT - entry.output.len();
                        let mut take = rem.min(chunk.len());
                        while take > 0 && !chunk.is_char_boundary(take) {
                            take -= 1;
                        }
                        entry.output.push_str(&chunk[..take]);
                        parse_entry_locked(&mut st, &id, &state, keep_ended);
                    }
                }
            }
        }
    })
}

fn parse_entry_locked(
    st: &mut SignInState,
    id: &str,
    state_arc: &Arc<Mutex<SignInState>>,
    keep_ended: Duration,
) {
    let (provider, shape, text) = {
        let Some(entry) = st.entries.get(id) else {
            return;
        };
        if entry.view.stage != "starting" {
            return;
        }
        (
            entry.view.provider.clone(),
            entry.shape,
            strip_terminal_sequences(&entry.output),
        )
    };
    let Some(page_url) = find_followed_https_url(&text) else {
        return;
    };
    let name = provider_sign_in_label(&provider);
    if !is_provider_sign_in_page(&provider, &page_url) {
        end_entry_locked(
            st,
            id,
            "failed",
            Some(format!(
                "{name} asked to sign in on a page Sotto does not open. Nothing was signed in. Sign in to {name} on the host itself."
            )),
            state_arc,
            keep_ended,
        );
        return;
    }
    let code = if shape == "device-code" {
        let rest = text.replacen(&page_url, "", 1);
        let found = find_device_code(&rest, true).or_else(|| find_device_code(&page_url, false));
        match found {
            Some(c) => Some(c),
            None => return,
        }
    } else {
        None
    };
    let host = extract_https_hostname(&page_url);
    let expires = find_expires_minutes(&text);
    if let Some(entry) = st.entries.get_mut(id) {
        entry.view.stage = "waiting";
        entry.view.url = Some(page_url);
        entry.view.page = host;
        entry.view.code = code;
        entry.view.expires_in_minutes = expires;
        entry.output.clear();
        if let Some(tx) = entry.ready_tx.take() {
            let _ = tx.send(());
        }
    }
}

fn end_entry_locked(
    st: &mut SignInState,
    id: &str,
    stage: &'static str,
    message: Option<String>,
    state_arc: &Arc<Mutex<SignInState>>,
    keep_ended: Duration,
) {
    let Some(entry) = st.entries.get_mut(id) else {
        return;
    };
    let gen = entry.gen;
    if let Some(kill) = entry.kill_tx.take() {
        let _ = kill.send(());
    }
    entry.stdin_tx = None;
    entry.output.clear();
    entry.code_sent = false;
    entry.view.stage = stage;
    entry.view.url = None;
    entry.view.code = None;
    entry.view.page = None;
    entry.view.expires_in_minutes = None;
    entry.view.message = message.map(truncate_message);
    if let Some(tx) = entry.ready_tx.take() {
        let _ = tx.send(());
    }
    if !st.closed {
        let st_arc = Arc::clone(state_arc);
        let id_f = id.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(keep_ended).await;
            let mut st = st_arc.lock().unwrap();
            if st.entries.get(&id_f).is_some_and(|e| e.gen == gen) {
                st.entries.remove(&id_f);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MockSignInBackend {
        command: Option<SignInCommand>,
        hermes_logout: Option<SignInCommand>,
        connect_error: Option<String>,
    }

    impl SignInBackend for MockSignInBackend {
        fn resolve_command(&self, _provider: &str) -> BoxFuture<'_, Option<SignInCommand>> {
            let cmd = self.command.clone();
            Box::pin(async move { cmd })
        }
        fn resolve_hermes_logout(&self) -> BoxFuture<'_, Option<SignInCommand>> {
            let cmd = self.hermes_logout.clone();
            Box::pin(async move { cmd })
        }
        fn connect_provider(&self, _provider: &str, _client_id: &str) -> BoxFuture<'_, Option<String>> {
            let err = self.connect_error.clone();
            Box::pin(async move { err })
        }
        fn on_hermes_signed_out(&self) -> BoxFuture<'_, ()> {
            Box::pin(async {})
        }
    }

    #[test]
    fn parses_sign_in_pages_device_codes_and_terminal_sequences() {
        assert!(is_provider_sign_in_page("codex", "https://auth.openai.com/codex/device"));
        assert!(is_provider_sign_in_page("claude", "https://claude.com/cai/oauth/authorize?x=1"));
        assert!(is_provider_sign_in_page("claude", "https://claude.ai/login"));
        assert!(is_provider_sign_in_page("grok", "https://accounts.x.ai/oauth2/device"));
        assert!(is_provider_sign_in_page("cursor", "https://cursor.com/loginDeepControl"));
        assert!(is_provider_sign_in_page("antigravity", "https://accounts.google.com/o/oauth2/auth"));
        // Rejects http, explicit port, userinfo, and unlisted hostnames.
        assert!(!is_provider_sign_in_page("codex", "http://auth.openai.com/codex/device"));
        assert!(!is_provider_sign_in_page("codex", "https://auth.openai.com:443/codex/device"));
        assert!(!is_provider_sign_in_page("codex", "https://user@auth.openai.com/codex/device"));
        assert!(!is_provider_sign_in_page("codex", "https://evil.example/codex/device"));

        let colored = "\x1b[32mOpen \x1b]8;;https://auth.openai.com/codex/device\x07https://auth.openai.com/codex/device\x1b]8;;\x07\x1b[0m\nEnter code ABCD-12345 (expires in 15 minutes)\n";
        let clean = strip_terminal_sequences(colored);
        assert_eq!(
            find_followed_https_url(&clean).as_deref(),
            Some("https://auth.openai.com/codex/device")
        );
        assert_eq!(find_device_code(&clean, true).as_deref(), Some("ABCD-12345"));
        assert_eq!(find_expires_minutes(&clean), Some(15));
    }

    #[tokio::test]
    async fn terminal_only_provider_and_unknown_sign_in_ids_match_node_refusals() {
        let sign_ins = ProviderSignIns::new(Arc::new(MockSignInBackend {
            command: None,
            hermes_logout: None,
            connect_error: None,
        }));

        let err = sign_ins.start("devin", "client-a").await.unwrap_err();
        assert_eq!(
            err.0,
            "Devin signs in from a terminal on the host. Nothing was changed."
        );

        let not_installed = sign_ins.start("codex", "client-a").await.unwrap_err();
        assert_eq!(
            not_installed.0,
            "Codex is not installed on this host, so it cannot sign in. Nothing was changed."
        );

        assert!(sign_ins.read("no-such-id", "client-a").is_none());
        let code_err = sign_ins.code("no-such-id", "client-a", "abc#def").unwrap_err();
        assert!(code_err.0.contains("This sign-in has ended"));
        sign_ins.cancel("no-such-id", "client-a");

        let logout_err = sign_ins.sign_out_hermes().await.unwrap_err();
        assert_eq!(logout_err.0, "Hermes could not start to sign out. Try again.");
    }

    #[test]
    fn sign_in_command_builders_use_lowercase_env_lists_and_provider_parity() {
        // B1: every allow-list passed to `keep_only_environment` must be strictly lowercase.
        for (name, keys) in [
            ("codex", CODEX_ENVIRONMENT_KEYS),
            ("claude", CLAUDE_ENVIRONMENT_KEYS),
            ("grok", GROK_ENVIRONMENT_KEYS),
            ("cursor", CURSOR_ENVIRONMENT_KEYS),
            ("antigravity", ANTIGRAVITY_ENVIRONMENT_KEYS),
            ("hermes", HERMES_ENVIRONMENT_KEYS),
        ] {
            for key in keys {
                assert_eq!(
                    *key,
                    key.to_ascii_lowercase(),
                    "{name} allow-list contains non-lowercase key {key:?}"
                );
            }
            assert!(keys.contains(&"home"), "{name} allow-list must keep home");
            assert!(keys.contains(&"userprofile"), "{name} allow-list must keep userprofile");
            assert!(keys.contains(&"systemroot"), "{name} allow-list must keep systemroot");
            assert!(keys.contains(&"https_proxy"), "{name} allow-list must keep https_proxy");
        }
        assert!(CODEX_ENVIRONMENT_KEYS.contains(&"codex_home"));

        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path();

        // L1: Antigravity runs `acp --gemini-dir ... --app-data-dir antigravity-acp --login`,
        // sets `GEMINI_HOME`/`AGY_ACP_FORCE_FILE_STORAGE`/`SSH_CONNECTION`, and writes `oauth-personal` settings.
        let agy_cmd = build_sign_in_command(
            "antigravity",
            data_dir,
            ResolvedCli {
                executable: PathBuf::from("/usr/bin/agy"),
                prefix_args: Vec::new(),
                augmented_path: "/usr/bin".into(),
            },
        )
        .expect("antigravity sign-in command");
        assert_eq!(agy_cmd.args.first().map(String::as_str), Some("acp"));
        assert!(agy_cmd.args.contains(&"--gemini-dir".to_string()));
        assert!(agy_cmd.args.contains(&"--app-data-dir".to_string()));
        assert!(agy_cmd.args.contains(&"antigravity-acp".to_string()));
        assert_eq!(agy_cmd.args.last().map(String::as_str), Some("--login"));
        assert!(agy_cmd.env_overrides.iter().any(|(k, _)| k == "GEMINI_HOME"));
        assert!(agy_cmd
            .env_overrides
            .iter()
            .any(|(k, v)| k == "AGY_ACP_FORCE_FILE_STORAGE" && v == "1"));
        assert!(agy_cmd
            .env_overrides
            .iter()
            .any(|(k, _)| k == "SSH_CONNECTION"));
        assert!(!agy_cmd
            .env_overrides
            .iter()
            .any(|(k, _)| k == "AGY_CONFIG_DIR"));
        let settings_path = data_dir
            .join("antigravity")
            .join("gemini")
            .join("antigravity-acp")
            .join("settings.json");
        let settings: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&settings_path).unwrap()).unwrap();
        assert_eq!(settings["auth"]["type"], "oauth-personal");

        // N1: Grok uses session allow-list + disables API-key auth and autoupdater.
        let grok_cmd = build_sign_in_command(
            "grok",
            data_dir,
            ResolvedCli {
                executable: PathBuf::from("/usr/bin/grok"),
                prefix_args: Vec::new(),
                augmented_path: "/usr/bin".into(),
            },
        )
        .expect("grok sign-in command");
        assert_eq!(grok_cmd.allow_env_keys, Some(GROK_ENVIRONMENT_KEYS));
        assert!(grok_cmd
            .env_overrides
            .iter()
            .any(|(k, v)| k == "GROK_DISABLE_API_KEY_AUTH" && v == "1"));
        assert!(grok_cmd
            .env_overrides
            .iter()
            .any(|(k, v)| k == "GROK_DISABLE_AUTOUPDATER" && v == "1"));
        assert!(grok_cmd
            .env_overrides
            .iter()
            .any(|(k, v)| k == "NO_COLOR" && v == "1"));

        // L2: Hermes uses line-buffered Python wrapper for both sign-in and logout; private venv python
        // is preferred with `-I -c` and its bin folder is stripped from PATH.
        let hermes_bin = data_dir.join("hermes-venv-bin");
        std::fs::create_dir_all(&hermes_bin).unwrap();
        let fake_hermes = hermes_bin.join(if cfg!(windows) { "hermes.exe" } else { "hermes" });
        let fake_python = hermes_bin.join(if cfg!(windows) { "python.exe" } else { "python" });
        std::fs::write(&fake_hermes, b"").unwrap();
        std::fs::write(&fake_python, b"").unwrap();
        let real_bin = std::fs::canonicalize(&hermes_bin).unwrap();
        let other_bin = data_dir.join("other-tools");
        std::fs::create_dir_all(&other_bin).unwrap();
        let joined_path = std::env::join_paths([real_bin.as_path(), other_bin.as_path()])
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let hermes_cmd = build_sign_in_command(
            "hermes",
            data_dir,
            ResolvedCli {
                executable: fake_hermes.clone(),
                prefix_args: Vec::new(),
                augmented_path: joined_path.clone(),
            },
        )
        .expect("hermes sign-in command");
        assert_eq!(
            hermes_cmd.executable,
            std::fs::canonicalize(&fake_python).unwrap()
        );
        assert_eq!(hermes_cmd.args[0], "-I");
        assert_eq!(hermes_cmd.args[1], "-c");
        assert!(hermes_cmd.args[2].contains("line_buffering=True"));
        assert!(hermes_cmd.args[2].contains("openai-codex"));
        let hermes_path = hermes_cmd
            .env_overrides
            .iter()
            .find(|(k, _)| k == "PATH")
            .map(|(_, v)| v.as_str())
            .unwrap();
        assert!(
            std::env::split_paths(hermes_path).all(|p| p != real_bin),
            "private venv bin must be stripped from Hermes PATH: {hermes_path}"
        );
        assert_eq!(hermes_cmd.allow_env_keys, Some(HERMES_ENVIRONMENT_KEYS));

        // Official launcher fallback (no sibling python) uses `--run-module timeit`.
        let launcher_bin = data_dir.join("hermes-launcher");
        std::fs::create_dir_all(&launcher_bin).unwrap();
        let fake_launcher = launcher_bin.join("hermes");
        std::fs::write(&fake_launcher, b"").unwrap();
        let logout_cmd = build_hermes_logout_command(
            data_dir,
            ResolvedCli {
                executable: fake_launcher.clone(),
                prefix_args: Vec::new(),
                augmented_path: "/usr/bin".into(),
            },
        )
        .expect("hermes logout command");
        assert_eq!(
            logout_cmd.executable,
            std::fs::canonicalize(&fake_launcher).unwrap()
        );
        assert_eq!(logout_cmd.args[0], "--run-module");
        assert_eq!(logout_cmd.args[1], "timeit");
        assert!(logout_cmd.args[6].contains("line_buffering=True"));
        assert!(logout_cmd.args[6].contains("\"logout\""));
    }

    #[tokio::test]
    async fn sign_in_preserves_allowlisted_home_env_and_drains_output_before_exit() {
        // B1 live spawn: verify `keep_only_environment` with `CODEX_ENVIRONMENT_KEYS` actually
        // delivers the host's HOME/USERPROFILE into the child process.
        #[cfg(windows)]
        let env_cmd = SignInCommand {
            executable: PathBuf::from("cmd"),
            args: vec![
                "/C".into(),
                "if defined USERPROFILE (echo https://auth.openai.com/codex/device?ok=1 & echo ABCD-12345 & ping -n 2 127.0.0.1 >NUL) else (echo NO_HOME & exit /b 1)".into(),
            ],
            allow_env_keys: Some(CODEX_ENVIRONMENT_KEYS),
            env_overrides: Vec::new(),
        };
        #[cfg(not(windows))]
        let env_cmd = SignInCommand {
            executable: PathBuf::from("/bin/sh"),
            args: vec![
                "-c".into(),
                "if [ -n \"$HOME\" ]; then printf 'https://auth.openai.com/codex/device?ok=1\\nABCD-12345\\n'; sleep 1; else echo NO_HOME; exit 1; fi".into(),
            ],
            allow_env_keys: Some(CODEX_ENVIRONMENT_KEYS),
            env_overrides: Vec::new(),
        };
        let sign_ins = ProviderSignIns::with_timeouts(
            Arc::new(MockSignInBackend {
                command: Some(env_cmd),
                hermes_logout: None,
                connect_error: None,
            }),
            Duration::from_secs(10),
            Duration::from_secs(5),
            Duration::from_secs(10),
        );
        let view = sign_ins.start("codex", "client-a").await.unwrap();
        assert_eq!(view.stage, "waiting", "child must see HOME/USERPROFILE: {view:?}");
        assert_eq!(view.code.as_deref(), Some("ABCD-12345"));
        sign_ins.cancel(&view.id, "client-a");

        // N3 live spawn: child prints a disallowed URL and exits non-zero immediately; output
        // readers must drain before exit handling so the disallowed-page message wins.
        #[cfg(windows)]
        let drain_cmd = SignInCommand {
            executable: PathBuf::from("cmd"),
            args: vec![
                "/C".into(),
                "echo https://evil.example/login & exit /b 1".into(),
            ],
            allow_env_keys: Some(CODEX_ENVIRONMENT_KEYS),
            env_overrides: Vec::new(),
        };
        #[cfg(not(windows))]
        let drain_cmd = SignInCommand {
            executable: PathBuf::from("/bin/sh"),
            args: vec![
                "-c".into(),
                "printf 'https://evil.example/login\\n'; exit 1".into(),
            ],
            allow_env_keys: Some(CODEX_ENVIRONMENT_KEYS),
            env_overrides: Vec::new(),
        };
        let drain_sign_ins = ProviderSignIns::with_timeouts(
            Arc::new(MockSignInBackend {
                command: Some(drain_cmd),
                hermes_logout: None,
                connect_error: None,
            }),
            Duration::from_secs(10),
            Duration::from_secs(5),
            Duration::from_secs(10),
        );
        let drained = drain_sign_ins.start("codex", "client-a").await.unwrap();
        assert_eq!(drained.stage, "failed", "{drained:?}");
        assert!(
            drained
                .message
                .as_deref()
                .is_some_and(|m| m.contains("page Sotto does not open")),
            "expected disallowed-page message after draining output, got: {drained:?}"
        );
    }
}
