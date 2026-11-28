//! Provider CLI sign-in over a headless host (ADR-0037), porting `src/host/providerSignIn.ts`
//! and `src/shared/hostProviders.ts`.
//!
//! Spawns the provider's own CLI with pipes, extracts its sign-in URL and optional device code
//! in memory for the originating client only, forwards a pasted code on stdin for `paste-code`
//! flows, and connects the provider when the CLI exits cleanly. Neither URLs nor codes are ever
//! logged or written to disk.

use std::collections::HashMap;
use std::path::PathBuf;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::oneshot;

use crate::cli_lookup::{resolve_provider_cli, CliLookupOptions};
use crate::providers::acp_side::{ANTIGRAVITY_ENVIRONMENT_KEYS, CURSOR_ENVIRONMENT_KEYS};
use crate::providers::grok_side::SIDE_ENVIRONMENT_KEYS as GROK_ENVIRONMENT_KEYS;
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

/// Allowed environment keys for Codex / Claude / Hermes sign-in processes.
const BASIC_SIGN_IN_ENV_KEYS: &[&str] = &[
    "PATH",
    "PATHEXT",
    "COMSPEC",
    "SYSTEMROOT",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "USER",
    "LOGNAME",
    "USERNAME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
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

impl SignInBackend for SystemSignInBackend {
    fn resolve_command(&self, provider: &str) -> BoxFuture<'_, Option<SignInCommand>> {
        let provider = provider.to_string();
        let data_dir = self.data_directory.clone();
        Box::pin(async move {
            let args: &[&str] = provider_sign_in_args(&provider)?;
            tokio::task::spawn_blocking(move || {
                let opts = CliLookupOptions::from_process_env();
                let resolved = resolve_provider_cli(&provider, &data_dir, &opts)?;
                let mut env_overrides = vec![("PATH".into(), resolved.augmented_path)];
                let mut cmd_args: Vec<String> = resolved.prefix_args;
                let allow_env_keys: Option<&'static [&'static str]> = match provider.as_str() {
                    "codex" => {
                        env_overrides.push(("NO_COLOR".into(), "1".into()));
                        Some(BASIC_SIGN_IN_ENV_KEYS)
                    }
                    "grok" => {
                        env_overrides.push(("NO_COLOR".into(), "1".into()));
                        Some(GROK_ENVIRONMENT_KEYS)
                    }
                    "claude" => Some(BASIC_SIGN_IN_ENV_KEYS),
                    "cursor" => {
                        if !data_dir.as_os_str().is_empty() {
                            env_overrides.push((
                                "CURSOR_CONFIG_DIR".into(),
                                data_dir.join("cursor").join("config").to_string_lossy().into_owned(),
                            ));
                        }
                        env_overrides.push(("CURSOR_INVOKED_AS".into(), "agent".into()));
                        env_overrides.push(("NO_OPEN_BROWSER".into(), "1".into()));
                        Some(CURSOR_ENVIRONMENT_KEYS)
                    }
                    "antigravity" => {
                        if !data_dir.as_os_str().is_empty() {
                            let agy_root = data_dir.join("antigravity");
                            env_overrides.push((
                                "AGY_CONFIG_DIR".into(),
                                agy_root.join("config").to_string_lossy().into_owned(),
                            ));
                        }
                        Some(ANTIGRAVITY_ENVIRONMENT_KEYS)
                    }
                    "hermes" => {
                        if !data_dir.as_os_str().is_empty() {
                            let hermes_home = data_dir.join("hermes");
                            let _ = std::fs::create_dir_all(&hermes_home);
                            env_overrides.push((
                                "HERMES_HOME".into(),
                                hermes_home.to_string_lossy().into_owned(),
                            ));
                            env_overrides.push((
                                "CODEX_HOME".into(),
                                hermes_home.join("codex").to_string_lossy().into_owned(),
                            ));
                        }
                        env_overrides.push(("PYTHONUNBUFFERED".into(), "1".into()));
                        Some(BASIC_SIGN_IN_ENV_KEYS)
                    }
                    _ => return None,
                };
                cmd_args.extend(args.iter().map(|s| (*s).to_string()));
                Some(SignInCommand {
                    executable: resolved.executable,
                    args: cmd_args,
                    allow_env_keys,
                    env_overrides,
                })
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
                let mut env_overrides = vec![
                    ("PATH".into(), resolved.augmented_path),
                    ("PYTHONUNBUFFERED".into(), "1".into()),
                ];
                if !data_dir.as_os_str().is_empty() {
                    let hermes_home = data_dir.join("hermes");
                    let _ = std::fs::create_dir_all(&hermes_home);
                    env_overrides.push((
                        "HERMES_HOME".into(),
                        hermes_home.to_string_lossy().into_owned(),
                    ));
                    env_overrides.push((
                        "CODEX_HOME".into(),
                        hermes_home.join("codex").to_string_lossy().into_owned(),
                    ));
                }
                let mut args = resolved.prefix_args;
                args.extend(["logout".into(), "--provider".into(), "openai-codex".into()]);
                Some(SignInCommand {
                    executable: resolved.executable,
                    args,
                    allow_env_keys: Some(BASIC_SIGN_IN_ENV_KEYS),
                    env_overrides,
                })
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

        {
            let mut st = self.state.lock().unwrap();
            if st.closed
                || st
                    .entries
                    .get(&id)
                    .is_none_or(|e| e.gen != gen || is_ended_stage(e.view.stage))
            {
                let _ = child.start_kill();
                return Ok(st
                    .entries
                    .get(&id)
                    .map(|e| e.view.clone())
                    .unwrap_or_else(|| ended_placeholder(&id, provider, shape)));
            }
            if let Some(entry) = st.entries.get_mut(&id) {
                entry.stdin_tx = stdin_tx;
                entry.kill_tx = Some(kill_tx);
                entry.ready_tx = Some(ready_tx);
            }
        }

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        if let Some(out) = stdout {
            spawn_output_reader(
                out,
                Arc::clone(&self.state),
                id.clone(),
                gen,
                self.keep_ended,
            );
        }
        if let Some(err) = stderr {
            spawn_output_reader(
                err,
                Arc::clone(&self.state),
                id.clone(),
                gen,
                self.keep_ended,
            );
        }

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

        // Child watcher: wait for exit or kill signal, and connect provider on exit 0.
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
                        let _ = child.start_kill();
                        let _ = child.wait().await;
                        return;
                    }
                };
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
        let status = tokio::time::timeout(Duration::from_secs(30), child.wait())
            .await
            .map_err(|_| {
                let _ = child.start_kill();
                ProviderSignInRefusal(
                    "Hermes could not finish signing out. Check the connection and try again."
                        .into(),
                )
            })?
            .map_err(|_| {
                ProviderSignInRefusal(
                    "Hermes could not finish signing out. Check the connection and try again."
                        .into(),
                )
            })?;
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
) {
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
    });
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
}
