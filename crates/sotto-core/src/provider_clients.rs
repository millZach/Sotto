//! Provider client release checks, install-channel detection, and installer execution
//! (ADR-0042, ADR-0077, ADR-0165), matching `src/main/agents/providerClients.ts` and
//! `src/main/agents/installerDetail.ts`.
//!
//! Privacy: only contacts the README-documented release hosts (`registry.npmjs.org`,
//! `downloads.claude.ai`, `cursor.com`), never follows redirects, bounds response
//! sizes, and redacts local home directories, usernames, and absolute paths from installer output.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::cli_lookup::{
    build_augmented_path, mise_data_folder, resolve_provider_cli, resolve_tool_cli, CliLookupOptions,
};
use crate::provider::BoxFuture;
use crate::workspace::{now_iso, provider_label, ClientUpdateRow};

const REGISTRY: &str = "https://registry.npmjs.org";
const CLAUDE_RELEASES: &str = "https://downloads.claude.ai/claude-code-releases";
const CURSOR_INSTALL_URL: &str = "https://cursor.com/install";

const PUBLISHED_CACHE_TTL: Duration = Duration::from_secs(4 * 60);
const REGISTRY_TIMEOUT: Duration = Duration::from_secs(10);
const REGISTRY_MAX_BYTES: usize = 256 * 1024;
const CLAUDE_RELEASE_MAX_BYTES: usize = 64;
const UPDATE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const RUN_OUTPUT_BYTES: usize = 1024 * 1024;

pub const GROK_INSTALL_STEP: &str = "node bin/postinstall.js";

/// The npm package whose `latest` tag names what a provider client has published.
pub fn client_package(provider: &str) -> Option<&'static str> {
    match provider {
        "claude" => Some("@anthropic-ai/claude-code"),
        "codex" => Some("@openai/codex"),
        "grok" => Some("@xai-official/grok"),
        "opencode" => Some("@opencode/cli"),
        "deepseek" => Some("@deepseek-ai/dsh"),
        _ => None,
    }
}

/// True when `value` begins with a comparable numeric version (`^v?\d+(\.\d+)*`).
pub fn is_comparable_version(value: &str) -> bool {
    let s = value.trim();
    let s = s.strip_prefix('v').unwrap_or(s);
    s.as_bytes().first().is_some_and(u8::is_ascii_digit)
}

/// Compares two client version strings numerically, ignoring `-`/`+` prerelease/build suffixes
/// (`compareClientVersions`, `src/main/agents/clientVersions.ts:7-16`).
pub fn compare_client_versions(a: &str, b: &str) -> Ordering {
    fn parts(raw: &str) -> Vec<u64> {
        let s = raw.trim();
        let s = s.strip_prefix('v').unwrap_or(s);
        let core = s.split(['-', '+']).next().unwrap_or("");
        core.split('.')
            .filter_map(|seg| {
                let digits: String = seg.chars().take_while(|c| c.is_ascii_digit()).collect();
                if digits.is_empty() {
                    None
                } else {
                    digits.parse::<u64>().ok()
                }
            })
            .collect()
    }
    let left = parts(a);
    let right = parts(b);
    let len = left.len().max(right.len());
    for idx in 0..len {
        let l = *left.get(idx).unwrap_or(&0);
        let r = *right.get(idx).unwrap_or(&0);
        match l.cmp(&r) {
            Ordering::Equal => continue,
            other => return other,
        }
    }
    Ordering::Equal
}

/// Extracts the client's own version from whatever the adapter reports (`clientVersionOf`,
/// `src/main/agents/clientVersions.ts:29-34`).
pub fn extract_client_version(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(slash) = trimmed.find('/') {
        let prefix = &trimmed[..slash];
        if !prefix.is_empty() && !prefix.chars().any(char::is_whitespace) {
            if let Some(ver) = match_dotted_version_prefix(&trimmed[slash + 1..]) {
                return Some(ver.to_string());
            }
        }
    }
    let bytes = trimmed.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i].is_ascii_digit() {
            if let Some(ver) = match_dotted_version_prefix(&trimmed[i..]) {
                return Some(ver.to_string());
            }
        }
    }
    None
}

fn match_dotted_version_prefix(s: &str) -> Option<&str> {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 || bytes.get(i) != Some(&b'.') || !bytes.get(i + 1).is_some_and(u8::is_ascii_digit) {
        return None;
    }
    i += 2;
    while i < bytes.len()
        && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'_' | b'.' | b'+' | b'-'))
    {
        i += 1;
    }
    Some(&s[..i])
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaudeReleaseChannel {
    Latest,
    Stable,
}

impl ClaudeReleaseChannel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Latest => "latest",
            Self::Stable => "stable",
        }
    }
}

pub fn claude_managed_folder(windows: bool, macos: bool) -> PathBuf {
    if windows {
        PathBuf::from(r"C:\Program Files\ClaudeCode")
    } else if macos {
        PathBuf::from("/Library/Application Support/ClaudeCode")
    } else {
        PathBuf::from("/etc/claude-code")
    }
}

fn channel_in_file(path: &Path) -> Option<ClaudeReleaseChannel> {
    let raw = fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    match val.get("autoUpdatesChannel").and_then(Value::as_str)? {
        "latest" => Some(ClaudeReleaseChannel::Latest),
        "stable" => Some(ClaudeReleaseChannel::Stable),
        _ => None,
    }
}

/// Resolves the release channel `claude update` follows (`claudeReleaseChannel`,
/// `providerClients.ts:78-89`).
pub fn claude_release_channel(
    env: &HashMap<String, String>,
    home: Option<&Path>,
    managed_folder: &Path,
) -> ClaudeReleaseChannel {
    let mut drop_ins: Vec<String> = fs::read_dir(managed_folder.join("managed-settings.d"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| name.to_ascii_lowercase().ends_with(".json") && !name.starts_with('.'))
        .collect();
    drop_ins.sort();

    let mut managed = channel_in_file(&managed_folder.join("managed-settings.json"));
    for name in drop_ins {
        if let Some(ch) = channel_in_file(&managed_folder.join("managed-settings.d").join(name)) {
            managed = Some(ch);
        }
    }
    if let Some(ch) = managed {
        return ch;
    }

    let config_dir = env_get_ci(env, "CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| home.map(|h| h.join(".claude")));
    if let Some(dir) = config_dir {
        if let Some(ch) = channel_in_file(&dir.join("settings.json")) {
            return ch;
        }
    }
    ClaudeReleaseChannel::Latest
}

fn is_valid_claude_release(version: &str) -> bool {
    let trimmed = version.trim();
    if trimmed.is_empty() || trimmed.len() > CLAUDE_RELEASE_MAX_BYTES {
        return false;
    }
    let mut parts = trimmed.splitn(2, '-');
    let core = parts.next().unwrap_or("");
    let nums: Vec<&str> = core.split('.').collect();
    if nums.len() != 3 || !nums.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())) {
        return false;
    }
    if let Some(pre) = parts.next() {
        if pre.is_empty()
            || !pre
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        {
            return false;
        }
    }
    true
}

fn is_valid_mise_tool(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    if !(bytes[0].is_ascii_alphanumeric() || bytes[0] == b'@') {
        return false;
    }
    bytes[1..].iter().all(|&b| {
        b.is_ascii_alphanumeric() || matches!(b, b'@' | b'/' | b':' | b'.' | b'_' | b'+' | b'-')
    })
}

fn is_valid_mise_version(version: &str) -> bool {
    let bytes = version.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 || !bytes[0].is_ascii_digit() {
        return false;
    }
    bytes[1..].iter().all(|&b| {
        b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'_' | b'-')
    })
}

fn is_valid_manager_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !(bytes[0].is_ascii_alphanumeric() || bytes[0] == b'@') {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'@' | b'.' | b'_' | b'+' | b'-'))
}

fn is_platform_package_suffix(suffix: &str) -> bool {
    let lower = suffix.to_ascii_lowercase();
    for os in ["darwin-", "linux-", "win32-"] {
        if let Some(rest) = lower.strip_prefix(os) {
            for arch in ["x64", "arm64"] {
                if rest == arch {
                    return true;
                }
                if let Some(abi) = rest.strip_prefix(&format!("{arch}-")) {
                    if !abi.is_empty() && abi.bytes().all(|b| b.is_ascii_alphanumeric()) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn env_get_ci<'a>(env: &'a HashMap<String, String>, key: &str) -> Option<&'a str> {
    if let Some(v) = env.get(key) {
        return Some(v.as_str());
    }
    env.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.as_str())
}

fn normalize_sep(path: &str, windows: bool) -> String {
    if windows {
        path.replace('/', "\\").to_ascii_lowercase()
    } else {
        path.replace('\\', "/")
    }
}

fn within_dir(path: &Path, dir: &Path, windows: bool) -> bool {
    let sep = if windows { "\\" } else { "/" };
    let p = normalize_sep(&path.to_string_lossy(), windows);
    let mut d = normalize_sep(&dir.to_string_lossy(), windows);
    while d.ends_with(sep) {
        d.pop();
    }
    !d.is_empty() && p.starts_with(&format!("{d}{sep}"))
}

fn same_folder_path(left: &Path, right: &Path, windows: bool) -> bool {
    let clean = |p: &Path| {
        let s = normalize_sep(&p.to_string_lossy(), windows);
        s.trim_end_matches(['/', '\\']).to_string()
    };
    clean(left) == clean(right)
}

fn path_has_marker(path: &Path, markers: &[&str], windows: bool) -> bool {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    let norm = if windows {
        lower.replace('/', "\\")
    } else {
        lower.replace('\\', "/")
    };
    markers.iter().any(|m| {
        let m_norm = if windows {
            m.replace('/', "\\")
        } else {
            m.replace('\\', "/")
        };
        norm.contains(&m_norm)
    })
}

const MANAGED_ELSEWHERE: &[&str] = &[
    "/.bun/",
    "/pnpm/",
    "/.pnpm/",
    "/.volta/",
    "/.mise/",
    "/mise/installs/",
    "/.asdf/",
    "homebrew",
    "linuxbrew",
];

const OTHER_PACKAGE_MANAGERS: &[&str] = &[
    "/.bun/",
    "/pnpm/",
    "/.pnpm/",
    "/.volta/",
    "/.mise/",
    "/mise/installs/",
    "/.asdf/",
];

const YARN_GLOBAL: &[&str] = &[
    "/yarn/data/global/",
    "/yarn/global/",
    "/.yarn/",
];

fn grok_bin_dir(env: &HashMap<String, String>, home: Option<&Path>) -> Option<PathBuf> {
    let base = env_get_ci(env, "GROK_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| home.map(|h| h.join(".grok")))?;
    Some(base.join("bin"))
}

fn antigravity_install_folders(
    env: &HashMap<String, String>,
    home: Option<&Path>,
    windows: bool,
) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if windows {
        if let Some(local_app_data) = env_get_ci(env, "LOCALAPPDATA")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
        {
            out.push(local_app_data.join("agy").join("bin"));
        }
    }
    if let Some(h) = home {
        out.push(h.join(".local").join("bin"));
    }
    out
}

fn antigravity_standalone_command(executable: &Path, windows: bool) -> Option<&'static str> {
    let name = executable.file_name()?.to_str()?;
    if windows {
        match name.to_ascii_lowercase().as_str() {
            "agy.exe" => Some("agy"),
            "antigravity.exe" => Some("antigravity"),
            _ => None,
        }
    } else {
        match name {
            "agy" => Some("agy"),
            "antigravity" => Some("antigravity"),
            _ => None,
        }
    }
}

fn own_home_dirs(
    provider: &str,
    env: &HashMap<String, String>,
    home: Option<&Path>,
    windows: bool,
) -> Vec<PathBuf> {
    match provider {
        "claude" => home
            .map(|h| vec![h.join(".local").join("bin"), h.join(".claude")])
            .unwrap_or_default(),
        "grok" => grok_bin_dir(env, home).into_iter().collect(),
        "opencode" => home
            .map(|h| vec![h.join(".opencode").join("bin")])
            .unwrap_or_default(),
        "cursor" => {
            let mut dirs = Vec::new();
            if let Some(h) = home {
                if windows {
                    if let Some(local) = env_get_ci(env, "LOCALAPPDATA")
                        .map(PathBuf::from)
                        .filter(|p| p.is_absolute())
                    {
                        dirs.push(local.join("cursor-agent"));
                    }
                } else {
                    dirs.push(h.join(".local").join("share").join("cursor-agent"));
                    dirs.push(h.join(".local").join("bin"));
                }
            }
            dirs
        }
        "antigravity" => antigravity_install_folders(env, home, windows),
        _ => Vec::new(),
    }
}

fn npm_global_roots(env: &HashMap<String, String>, home: Option<&Path>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(prefix) = env_get_ci(env, "npm_config_prefix")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        roots.push(prefix.join("lib").join("node_modules"));
        roots.push(prefix.join("node_modules"));
    }
    if let Some(appdata) = env_get_ci(env, "APPDATA")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        roots.push(appdata.join("npm").join("node_modules"));
    }
    roots.push(PathBuf::from("/usr/local/lib/node_modules"));
    roots.push(PathBuf::from("/usr/lib/node_modules"));
    if let Some(h) = home {
        roots.push(h.join(".npm-global").join("lib").join("node_modules"));
        roots.push(
            h.join(".local")
                .join("share")
                .join("npm")
                .join("lib")
                .join("node_modules"),
        );
    }
    roots
}

/// Computes the npm prefix of an installed global package (`npmPrefixOf`, `providerClients.ts:216-222`).
pub fn npm_prefix_of(folder: &Path, package_name: &str, windows: bool) -> Option<PathBuf> {
    let mut root = folder;
    for _ in package_name.split('/') {
        root = root.parent()?;
    }
    if !root.file_name()?.to_str()?.eq_ignore_ascii_case("node_modules") {
        return None;
    }
    if windows {
        return root.parent().map(Path::to_path_buf);
    }
    let parent = root.parent()?;
    if parent.file_name()?.to_str()?.eq_ignore_ascii_case("lib") {
        parent.parent().map(Path::to_path_buf)
    } else {
        None
    }
}

fn npm_package_folder(
    package_name: &str,
    executable: &Path,
    env: Option<&HashMap<String, String>>,
    home: Option<&Path>,
    windows: bool,
) -> Option<PathBuf> {
    let parts: Vec<String> = executable
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    let names: Vec<&str> = package_name.split('/').collect();
    let inside = parts.iter().enumerate().position(|(idx, part)| {
        part.eq_ignore_ascii_case("node_modules")
            && names.iter().enumerate().all(|(offset, wanted)| {
                let Some(found) = parts.get(idx + 1 + offset) else {
                    return false;
                };
                if found.eq_ignore_ascii_case(wanted) {
                    return true;
                }
                if offset + 1 == names.len() {
                    let fl = found.to_ascii_lowercase();
                    let wl = wanted.to_ascii_lowercase();
                    if let Some(rest) = fl.strip_prefix(&format!("{wl}-")) {
                        return is_platform_package_suffix(rest);
                    }
                }
                false
            })
    });

    let bin = executable.parent()?;
    let mut own_prefix = vec![bin.join("node_modules")];
    if let Some(bin_parent) = bin.parent() {
        own_prefix.push(bin_parent.join("lib").join("node_modules"));
        own_prefix.push(bin_parent.join("node_modules"));
    }

    let real = if windows {
        None
    } else {
        Some(fs::canonicalize(executable).unwrap_or_else(|_| executable.to_path_buf()))
    };
    let linked = real.as_ref().is_some_and(|r| {
        let bin_real = fs::canonicalize(bin).unwrap_or_else(|_| bin.to_path_buf());
        r.parent().is_some_and(|rp| rp != bin_real)
    });
    let grok_bin = env.and_then(|e| grok_bin_dir(e, home));
    let grok_copy = client_package("grok") == Some(package_name)
        && grok_bin
            .as_ref()
            .is_some_and(|gb| same_folder_path(bin, gb, windows));

    let mut roots: Vec<(PathBuf, bool)> = Vec::new();
    if let Some(at) = inside {
        let mut root = PathBuf::new();
        for p in &parts[..=at] {
            root.push(p);
        }
        roots.push((root, false));
    }
    for p in &own_prefix {
        roots.push((p.clone(), true));
    }
    if let Some(e) = env {
        for p in npm_global_roots(e, home) {
            roots.push((p, false));
        }
    }

    for (root, is_own_prefix) in roots {
        let mut folder = root.clone();
        for n in &names {
            folder.push(n);
        }
        if let Some(ref r) = real {
            if inside.is_none() && (is_own_prefix || linked) {
                let real_folder = fs::canonicalize(&folder).unwrap_or_else(|_| folder.clone());
                if !within_dir(r, &real_folder, windows) {
                    continue;
                }
            }
        }
        if windows && inside.is_none() && !grok_copy {
            let launcher_ok = npm_prefix_of(&folder, package_name, true)
                .is_some_and(|prefix| same_folder_path(&prefix, bin, true));
            if !launcher_ok {
                continue;
            }
        }
        if folder.join("package.json").is_file() {
            return Some(folder);
        }
    }
    None
}

fn mise_folder_tool_fallback(folder: &str) -> Option<&'static str> {
    match folder {
        "claude" => Some("claude"),
        "codex" => Some("codex"),
        "npm-xai-official-grok" => Some("npm:@xai-official/grok"),
        "npm-openai-codex" => Some("npm:@openai/codex"),
        "npm-anthropic-ai-claude-code" => Some("npm:@anthropic-ai/claude-code"),
        _ => None,
    }
}

fn mise_tool_named(installs: &Path, folder: &str) -> Option<String> {
    if let Ok(record) = fs::read_to_string(installs.join(folder).join(".mise.backend.toml")) {
        for line in record.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("short") {
                let rest = rest.trim_start();
                if let Some(rest) = rest.strip_prefix('=') {
                    let rest = rest.trim();
                    if let Some(inner) = rest.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
                        if is_valid_mise_tool(inner) {
                            return Some(inner.to_string());
                        }
                    }
                }
            }
        }
    }
    mise_folder_tool_fallback(folder).map(ToString::to_string)
}

/// Identifies the mise tool that installed `executable`, matching `miseToolOf`
/// (`providerClients.ts:314-336`).
pub fn mise_tool_of(
    provider: &str,
    executable: &Path,
    env: &HashMap<String, String>,
    home: Option<&Path>,
    windows: bool,
) -> Option<String> {
    let opts = CliLookupOptions {
        env: env.clone(),
        home: home.map(Path::to_path_buf),
        windows,
        macos: cfg!(target_os = "macos"),
        login_shell_path: Some(None),
    };
    let installs = home
        .and_then(|h| mise_data_folder(&opts, h))
        .map(|d| d.join("installs"));
    let real = fs::canonicalize(executable).unwrap_or_else(|_| executable.to_path_buf());

    let mut candidates = vec![executable.to_path_buf()];
    if real != executable {
        candidates.push(real);
    }

    for candidate in &candidates {
        if let Some(ref inst) = installs {
            if within_dir(candidate, inst, windows) {
                if let Ok(rel) = candidate.strip_prefix(inst) {
                    if let Some(first) = rel.components().next() {
                        let folder = first.as_os_str().to_string_lossy();
                        if !folder.is_empty() {
                            return mise_tool_named(inst, &folder);
                        }
                    }
                }
            }
        }
        let comps: Vec<String> = candidate
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        for (idx, part) in comps.iter().enumerate() {
            if idx > 0
                && part.eq_ignore_ascii_case("installs")
                && comps[idx - 1].trim_start_matches('.').eq_ignore_ascii_case("mise")
            {
                if let Some(folder) = comps.get(idx + 1) {
                    let mut inst_root = PathBuf::new();
                    for c in &comps[..=idx] {
                        inst_root.push(c);
                    }
                    return mise_tool_named(&inst_root, folder);
                }
            }
        }
    }

    if provider == "grok" {
        if let (Some(inst), Some(gb)) = (installs, grok_bin_dir(env, home)) {
            if within_dir(executable, &gb, windows) {
                if let Ok(entries) = fs::read_dir(&inst) {
                    for entry in entries.flatten() {
                        let folder = entry.file_name().to_string_lossy().into_owned();
                        if mise_tool_named(&inst, &folder).as_deref() == Some("npm:@xai-official/grok") {
                            let has_version = fs::read_dir(inst.join(&folder))
                                .into_iter()
                                .flatten()
                                .flatten()
                                .any(|e| {
                                    e.file_type().is_ok_and(|t| t.is_dir())
                                        && e.file_name()
                                            .to_str()
                                            .is_some_and(|n| n.as_bytes().first().is_some_and(u8::is_ascii_digit))
                                });
                            if has_version {
                                return Some("npm:@xai-official/grok".to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

fn opencode_manager(executable: &Path) -> Option<Vec<String>> {
    let real = fs::canonicalize(executable).unwrap_or_else(|_| executable.to_path_buf());
    for candidate in [&real, executable] {
        let comps: Vec<String> = candidate
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        if comps.iter().any(|c| c.eq_ignore_ascii_case("node_modules")) {
            return None;
        }
    }
    for candidate in [&real, executable] {
        let comps: Vec<String> = candidate
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        let lower: Vec<String> = comps.iter().map(|c| c.to_ascii_lowercase()).collect();
        if let Some(cellar) = lower.iter().position(|p| p == "cellar") {
            if let Some(formula) = comps.get(cellar + 1).filter(|f| is_valid_manager_name(f)) {
                return Some(vec![format!("brew upgrade {formula}")]);
            }
        }
        if lower
            .iter()
            .any(|p| p == "homebrew" || p == "linuxbrew" || p == ".linuxbrew")
        {
            return Some(vec!["brew upgrade opencode".into()]);
        }
        if let Some(apps) = lower
            .iter()
            .enumerate()
            .position(|(i, p)| p == "apps" && i > 0 && lower[i - 1] == "scoop")
        {
            if let Some(app) = comps.get(apps + 1).filter(|a| is_valid_manager_name(a)) {
                return Some(vec![format!("scoop update {app}")]);
            }
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientInstall {
    pub channel: String,
    pub mise_tool: Option<String>,
    pub npm_prefix: Option<PathBuf>,
    pub antigravity_command: Option<&'static str>,
    pub by_hand: Option<Vec<String>>,
}

impl ClientInstall {
    fn channel_only(channel: &str) -> Self {
        Self {
            channel: channel.into(),
            mise_tool: None,
            npm_prefix: None,
            antigravity_command: None,
            by_hand: None,
        }
    }
}

/// Determines which package manager or installer owns `executable` (`detectClientInstall`,
/// `providerClients.ts:413-476`).
pub fn detect_client_install(
    provider: &str,
    executable: Option<&Path>,
    env: &HashMap<String, String>,
    home: Option<&Path>,
    windows: bool,
) -> ClientInstall {
    if provider == "devin" {
        return ClientInstall::channel_only("devin-app");
    }
    let Some(exe) = executable.filter(|p| p.is_absolute()) else {
        return ClientInstall::channel_only("unknown");
    };
    if provider == "antigravity" {
        let Some(cmd) = antigravity_standalone_command(exe, windows) else {
            return ClientInstall::channel_only("unknown");
        };
        let folders = antigravity_install_folders(env, home, windows);
        let Some(exe_dir) = exe.parent() else {
            return ClientInstall::channel_only("unknown");
        };
        if !folders.iter().any(|f| same_folder_path(exe_dir, f, windows)) {
            return ClientInstall::channel_only("unknown");
        }
        let real = match fs::canonicalize(exe) {
            Ok(r) => r,
            Err(_) => {
                if fs::symlink_metadata(exe).is_ok_and(|m| m.file_type().is_symlink()) {
                    return ClientInstall::channel_only("unknown");
                }
                exe.to_path_buf()
            }
        };
        let resolved_folders: Vec<PathBuf> = folders
            .iter()
            .filter_map(|f| fs::canonicalize(f).ok())
            .collect();
        let real_in_folder = real.parent().is_some_and(|rp| {
            folders.iter().any(|f| same_folder_path(rp, f, windows))
                || resolved_folders
                    .iter()
                    .any(|f| same_folder_path(rp, f, windows))
        });
        if !real_in_folder
            || antigravity_standalone_command(&real, windows).is_none()
            || path_has_marker(exe, MANAGED_ELSEWHERE, windows)
            || path_has_marker(&real, MANAGED_ELSEWHERE, windows)
        {
            return ClientInstall::channel_only("unknown");
        }
        return ClientInstall {
            channel: "self-update".into(),
            mise_tool: None,
            npm_prefix: None,
            antigravity_command: Some(cmd),
            by_hand: None,
        };
    }

    let own_homes = own_home_dirs(provider, env, home, windows);
    let in_own_home = own_homes.iter().any(|d| within_dir(exe, d, windows));

    if !in_own_home {
        if let Some(tool) = mise_tool_of(provider, exe, env, home, windows) {
            return ClientInstall {
                channel: "mise".into(),
                mise_tool: Some(tool),
                npm_prefix: None,
                antigravity_command: None,
                by_hand: None,
            };
        }
    }

    if provider == "opencode" {
        let real = fs::canonicalize(exe).unwrap_or_else(|_| exe.to_path_buf());
        if path_has_marker(exe, OTHER_PACKAGE_MANAGERS, windows)
            || path_has_marker(&real, OTHER_PACKAGE_MANAGERS, windows)
            || path_has_marker(exe, YARN_GLOBAL, windows)
            || path_has_marker(&real, YARN_GLOBAL, windows)
        {
            return ClientInstall::channel_only("unknown");
        }
        for var in ["BUN_INSTALL", "PNPM_HOME"] {
            if let Some(dir) = env_get_ci(env, var).map(PathBuf::from).filter(|p| p.is_absolute()) {
                if within_dir(exe, &dir, windows) || within_dir(&real, &dir, windows) {
                    return ClientInstall::channel_only("unknown");
                }
            }
        }
        for path in [exe, real.as_path()] {
            if let Some(folder) = npm_package_folder("@opencode/cli", path, None, home, windows) {
                return ClientInstall {
                    channel: "npm".into(),
                    mise_tool: None,
                    npm_prefix: npm_prefix_of(&folder, "@opencode/cli", windows),
                    antigravity_command: None,
                    by_hand: None,
                };
            }
        }
        if let Some(by_hand) = opencode_manager(exe) {
            return ClientInstall {
                channel: "unknown".into(),
                mise_tool: None,
                npm_prefix: None,
                antigravity_command: None,
                by_hand: Some(by_hand),
            };
        }
        return ClientInstall::channel_only(if in_own_home { "self-update" } else { "unknown" });
    }

    if path_has_marker(exe, MANAGED_ELSEWHERE, windows) {
        return ClientInstall::channel_only("unknown");
    }

    if provider == "cursor" {
        let real = fs::canonicalize(exe).unwrap_or_else(|_| exe.to_path_buf());
        let ok = in_own_home || own_homes.iter().any(|d| within_dir(&real, d, windows));
        return ClientInstall::channel_only(if ok { "self-update" } else { "unknown" });
    }

    if let Some(pkg) = client_package(provider) {
        if let Some(folder) = npm_package_folder(pkg, exe, Some(env), home, windows) {
            return ClientInstall {
                channel: "npm".into(),
                mise_tool: None,
                npm_prefix: npm_prefix_of(&folder, pkg, windows),
                antigravity_command: None,
                by_hand: None,
            };
        }
    }

    if exe
        .components()
        .any(|c| c.as_os_str().to_string_lossy().eq_ignore_ascii_case("node_modules"))
    {
        return ClientInstall::channel_only("npm");
    }

    if in_own_home {
        if let Some(tool) = mise_tool_of(provider, exe, env, home, windows) {
            return ClientInstall {
                channel: "mise".into(),
                mise_tool: Some(tool),
                npm_prefix: None,
                antigravity_command: None,
                by_hand: None,
            };
        }
        return ClientInstall::channel_only("self-update");
    }

    ClientInstall::channel_only("unknown")
}

/// Formats a path as a single shell argument (`shellArgument`, `providerClients.ts:533-536`).
pub fn shell_argument(value: &str, windows: bool) -> Option<String> {
    if windows {
        if value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'\\' | b'/' | b'.' | b':' | b'+' | b'-'))
        {
            Some(value.to_string())
        } else if value.bytes().any(|b| matches!(b, b'$' | b'`' | b'%' | b'!' | b'"')) {
            None
        } else {
            Some(format!("\"{value}\""))
        }
    } else if value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'/' | b'.' | b':' | b'+' | b'-'))
    {
        Some(value.to_string())
    } else {
        Some(format!("'{}'", value.replace('\'', "'\\''")))
    }
}

fn needs_install_step(provider: &str, mise_tool: &str) -> bool {
    provider == "grok" && mise_tool == "npm:@xai-official/grok"
}

struct MiseTarget {
    verb: &'static str,
    tool: String,
    version: Option<String>,
}

fn mise_target(mise_tool: &str, version: Option<&str>) -> MiseTarget {
    if let Some(v) = version.filter(|v| is_valid_mise_version(v)) {
        MiseTarget {
            verb: "install",
            tool: format!("{mise_tool}@{v}"),
            version: Some(v.to_string()),
        }
    } else {
        MiseTarget {
            verb: "upgrade",
            tool: mise_tool.to_string(),
            version: None,
        }
    }
}

/// Builds the manual shell commands a user can run (`byHandFor`, `providerClients.ts:498-527`).
pub fn by_hand_for(
    provider: &str,
    install: &ClientInstall,
    windows: bool,
    release_age_flag: bool,
    version: Option<&str>,
) -> Option<Vec<String>> {
    let pkg = client_package(provider);
    match install.channel.as_str() {
        "npm" => {
            let pkg = pkg?;
            let prefix = match install.npm_prefix.as_ref() {
                Some(p) => Some(shell_argument(&p.to_string_lossy(), windows)?),
                None => None,
            };
            let prefix_flag = prefix.map(|p| format!(" --prefix {p}")).unwrap_or_default();
            Some(vec![format!(
                "npm install -g{prefix_flag} --allow-scripts={pkg} {pkg}@latest"
            )])
        }
        "self-update" => match provider {
            "antigravity" => Some(vec![format!("{} update", install.antigravity_command.unwrap_or("agy"))]),
            "claude" | "grok" => Some(vec![format!("{provider} update")]),
            "opencode" => Some(vec!["opencode upgrade".into()]),
            "cursor" => Some(vec!["agent update".into()]),
            _ => None,
        },
        "mise" => {
            let tool = install.mise_tool.as_deref()?;
            let target = mise_target(tool, version);
            let age = if release_age_flag {
                " --minimum-release-age 0s"
            } else {
                ""
            };
            let cmd = format!("mise {} {}{age}", target.verb, target.tool);
            let upgrade = if windows {
                format!("cmd /c \"set MISE_MINIMUM_RELEASE_AGE=0s&& {cmd}\"")
            } else {
                format!("MISE_MINIMUM_RELEASE_AGE=0s {cmd}")
            };
            let mut lines = if target.version.is_some() {
                vec![format!("mise cache clear {tool}"), upgrade]
            } else {
                vec![upgrade]
            };
            if needs_install_step(provider, tool) {
                if let Some(pkg) = pkg {
                    lines.push(format!("cd \"$(mise where {})/node_modules/{pkg}\"", target.tool));
                    lines.push(GROK_INSTALL_STEP.to_string());
                }
            }
            Some(lines)
        }
        _ => install.by_hand.clone().filter(|v| !v.is_empty()),
    }
}

fn command_of(install: &ClientInstall, lines: &[String], version: Option<&str>) -> Option<String> {
    if lines.is_empty() {
        return None;
    }
    let idx = if install.channel == "mise"
        && install.mise_tool.as_deref().is_some_and(|t| mise_target(t, version).version.is_some())
        && lines.len() > 1
    {
        1
    } else {
        0
    };
    lines.get(idx).cloned()
}

struct RedactionContext {
    home_variants: Vec<String>,
    username: Option<String>,
}

impl RedactionContext {
    fn from_process_env() -> Self {
        let opts = CliLookupOptions::from_process_env();
        let home = opts.home.map(|h| h.to_string_lossy().into_owned());
        let user = env_get_ci(&opts.env, "USER")
            .or_else(|| env_get_ci(&opts.env, "USERNAME"))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        Self::new(home.as_deref(), user.as_deref())
    }

    fn new(home: Option<&str>, username: Option<&str>) -> Self {
        let mut home_variants = Vec::new();
        if let Some(h) = home.filter(|h| h.len() > 1) {
            home_variants.push(h.to_string());
            let fwd = h.replace('\\', "/");
            if fwd != h {
                home_variants.push(fwd);
            }
        }
        let username = username
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        Self {
            home_variants,
            username,
        }
    }
}

/// Redacts local paths and home directories from installer output (`installerDetail` /
/// `installerOutput`, `src/main/agents/installerDetail.ts`).
pub fn installer_detail(output: &str) -> Option<String> {
    installer_detail_with(output, &RedactionContext::from_process_env())
}

fn installer_detail_with(output: &str, ctx: &RedactionContext) -> Option<String> {
    let lines = shown_lines(output);
    let tail = lines.last()?;
    let redacted = redact_installer_line(tail, ctx);
    if redacted.is_empty() {
        None
    } else {
        Some(redacted.chars().take(200).collect())
    }
}

pub fn installer_output(output: &str) -> Option<String> {
    installer_output_with(output, &RedactionContext::from_process_env())
}

fn installer_output_with(output: &str, ctx: &RedactionContext) -> Option<String> {
    let lines = shown_lines(output);
    let start = lines.len().saturating_sub(8);
    let mut shown: Vec<String> = lines[start..]
        .iter()
        .map(|l| redact_installer_line(l, ctx).chars().take(300).collect::<String>())
        .filter(|s| !s.is_empty())
        .collect();
    if shown.is_empty() {
        return None;
    }
    let mut joined = shown.join("\n");
    while joined.chars().count() > 1200 && shown.len() > 1 {
        shown.remove(0);
        joined = shown.join("\n");
    }
    Some(joined.chars().take(1200).collect())
}

fn shown_lines(output: &str) -> Vec<&str> {
    output
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.to_ascii_lowercase().contains("complete log of this run"))
        .collect()
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn find_non_file_urls(line: &str) -> Vec<(usize, usize)> {
    let bytes = line.as_bytes();
    let mut spans = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_alphabetic() && (i == 0 || !is_word_byte(bytes[i - 1])) {
            let start = i;
            let mut j = i + 1;
            while j < bytes.len()
                && (bytes[j].is_ascii_alphanumeric() || matches!(bytes[j], b'+' | b'.' | b'-'))
            {
                j += 1;
            }
            if j + 3 <= bytes.len() && &bytes[j..j + 3] == b"://" {
                let scheme = &line[start..j];
                if !scheme.eq_ignore_ascii_case("file") {
                    let mut end = j + 3;
                    while end < bytes.len()
                        && !bytes[end].is_ascii_whitespace()
                        && !matches!(bytes[end], b'"' | b'\'' | b'<' | b'>')
                    {
                        end += 1;
                    }
                    if end > j + 3 {
                        spans.push((start, end));
                        i = end;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    spans
}

fn strip_non_file_urls(s: &str) -> String {
    let urls = find_non_file_urls(s);
    if urls.is_empty() {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut cursor = 0;
    for (start, end) in urls {
        out.push_str(&s[cursor..start]);
        cursor = end;
    }
    out.push_str(&s[cursor..]);
    out
}

#[derive(Debug)]
struct PathStart {
    start: usize,
    quote: Option<u8>,
    windows: bool,
    prefix_len: usize,
}

fn find_absolute_path_starts(line: &str, urls: &[(usize, usize)]) -> Vec<PathStart> {
    let bytes = line.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if urls.iter().any(|&(s, e)| i >= s && i < e) {
            i += 1;
            continue;
        }
        let mut matched: Option<(usize, usize, bool)> = None; // (prefix_start, match_len, windows)
        if i >= 7 && line[i - 7..i].eq_ignore_ascii_case("file://") && bytes[i] == b'/' {
            let win_drive = i + 3 < bytes.len()
                && bytes[i + 1].is_ascii_alphabetic()
                && bytes[i + 2] == b':'
                && matches!(bytes[i + 3], b'\\' | b'/');
            let len = if win_drive { 4 } else { 1 };
            matched = Some((i - 7, 7 + len, win_drive));
        } else {
            let prev = if i > 0 { Some(bytes[i - 1]) } else { None };
            let ok_prev = !prev.is_some_and(|b| is_word_byte(b) || matches!(b, b'/' | b'\\' | b'~'));
            if ok_prev
                && i + 2 < bytes.len()
                && bytes[i].is_ascii_alphabetic()
                && bytes[i + 1] == b':'
                && matches!(bytes[i + 2], b'\\' | b'/')
            {
                matched = Some((i, 3, true));
            } else if ok_prev
                && i + 1 < bytes.len()
                && ((bytes[i] == b'\\' && bytes[i + 1] == b'\\')
                    || (prev != Some(b':') && bytes[i] == b'/' && bytes[i + 1] == b'/'))
            {
                matched = Some((i, 2, true));
            } else if ok_prev
                && i + 1 < bytes.len()
                && bytes[i] == b'/'
                && !bytes[i + 1].is_ascii_whitespace()
                && bytes[i + 1] != b'/'
            {
                matched = Some((i, 1, false));
            }
        }
        if let Some((prefix_start, prefix_len, windows)) = matched {
            let quote = if prefix_start > 0 && matches!(bytes[prefix_start - 1], b'"' | b'\'') {
                Some(bytes[prefix_start - 1])
            } else {
                None
            };
            let start = if quote.is_some() {
                prefix_start - 1
            } else {
                prefix_start
            };
            // Avoid overlapping with the immediately preceding match.
            if out.last().is_none_or(|prev: &PathStart| start >= prev.start + prev.prefix_len) {
                out.push(PathStart {
                    start,
                    quote,
                    windows,
                    prefix_len: prefix_len + usize::from(quote.is_some()),
                });
                i = prefix_start + prefix_len;
                continue;
            }
        }
        i += 1;
    }
    out
}

fn find_trailing_separator(span: &str) -> Option<usize> {
    let trimmed = span.trim_end();
    for sep in ["->", "to"] {
        if let Some(before) = trimmed.strip_suffix(sep) {
            let sep_start = before.len();
            if sep_start > 0 && before.as_bytes()[sep_start - 1].is_ascii_whitespace() {
                let mut ws_start = sep_start;
                while ws_start > 0 && before.as_bytes()[ws_start - 1].is_ascii_whitespace() {
                    ws_start -= 1;
                }
                return Some(ws_start);
            }
        }
    }
    None
}

fn redact_paths(line: &str) -> String {
    let urls = find_non_file_urls(line);
    let paths = find_absolute_path_starts(line, &urls);
    if paths.is_empty() {
        return line.to_string();
    }
    let mut shown = String::with_capacity(line.len());
    let mut cursor = 0usize;
    for (idx, path) in paths.iter().enumerate() {
        let next = paths.get(idx + 1);
        let end = next.map_or(line.len(), |n| n.start);
        if path.start < cursor || path.start > end {
            continue;
        }
        let span = &line[path.start..end];
        let mut suffix = "";
        if let Some(q) = path.quote {
            if let Some(closing) = span[1..].rfind(q as char).map(|p| p + 1) {
                let after = &span[closing + 1..];
                let after_trim = after.trim();
                let is_link_sep = next.is_some() && matches!(after_trim, "->" | "to" | ",");
                let is_diag = after
                    .trim_start()
                    .as_bytes()
                    .first()
                    .is_some_and(|b| matches!(b, b',' | b';' | b':' | b')'))
                    && !strip_non_file_urls(after).contains(['/', '\\']);
                if after_trim.is_empty() || is_link_sep || is_diag {
                    suffix = after;
                }
            }
        } else {
            let body = &span[path.prefix_len.min(span.len())..];
            let body_bytes = body.as_bytes();
            let continues = next.is_some_and(|n| {
                n.start > 0
                    && line.as_bytes()[n.start] == b'/'
                    && !line.as_bytes()[n.start - 1].is_ascii_whitespace()
            });
            let mut diagnostic_at: Option<usize> = None;
            let mut k = 0usize;
            while k < body_bytes.len() {
                let b = body_bytes[k];
                let mut is_bound = false;
                let mut is_paren = false;
                if path.windows {
                    if b == b':' && body_bytes.get(k + 1).is_some_and(|&nb| nb == b' ' || nb.is_ascii_digit()) {
                        is_bound = true;
                    } else if matches!(b, b'"' | b'<' | b'>' | b'|' | b'?' | b'*' | b')') {
                        is_bound = true;
                        is_paren = b == b')';
                    }
                } else if b == b':' && body_bytes.get(k + 1) == Some(&b' ') {
                    is_bound = true;
                } else if b == b':' && body_bytes.get(k + 1).is_some_and(u8::is_ascii_digit) {
                    let mut m = k + 1;
                    while m < body_bytes.len() && body_bytes[m].is_ascii_digit() {
                        m += 1;
                    }
                    if m < body_bytes.len()
                        && body_bytes[m] == b':'
                        && body_bytes.get(m + 1).is_some_and(u8::is_ascii_digit)
                    {
                        is_bound = true;
                    }
                } else if matches!(b, b'(' | b')') {
                    is_bound = true;
                }
                if is_bound {
                    let keep = (path.windows && !is_paren)
                        || (!continues && !strip_non_file_urls(&body[k..]).contains(['/', '\\']));
                    if keep {
                        let mut start_k = k;
                        if !path.windows && matches!(b, b'(' | b')') {
                            while start_k > 0 && body_bytes[start_k - 1].is_ascii_whitespace() {
                                start_k -= 1;
                            }
                        }
                        diagnostic_at = Some(path.prefix_len + start_k);
                        break;
                    }
                }
                k += 1;
            }
            let sep_at = if next.is_some() {
                find_trailing_separator(span)
            } else {
                None
            };
            let suffix_start = diagnostic_at
                .unwrap_or(span.len())
                .min(sep_at.unwrap_or(span.len()));
            suffix = &span[suffix_start..];
        }
        shown.push_str(&line[cursor..path.start]);
        if let Some(q) = path.quote {
            shown.push(q as char);
            shown.push('…');
            shown.push(q as char);
        } else {
            shown.push('…');
        }
        shown.push_str(suffix);
        cursor = end;
    }
    shown.push_str(&line[cursor..]);
    shown
}

/// Redacts `username` only when it appears as a path segment (`/(?<=[\\/])<user>(?=[\\/\s"']|$)/gi`),
/// matching `ownNames` in `src/main/agents/installerDetail.ts:63-64`.
fn redact_username_segment(line: &str, username: &str) -> String {
    if username.is_empty() {
        return line.to_string();
    }
    let l_lower = line.to_ascii_lowercase();
    let u_lower = username.to_ascii_lowercase();
    if l_lower.len() != line.len() || u_lower.len() != username.len() {
        return line.to_string();
    }
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut last = 0usize;
    let mut pos = 0usize;
    while let Some(rel) = l_lower[pos..].find(&u_lower) {
        let start = pos + rel;
        let end = start + u_lower.len();
        let preceded = start > 0 && matches!(bytes[start - 1], b'/' | b'\\');
        let followed = end == bytes.len()
            || matches!(bytes[end], b'/' | b'\\' | b'"' | b'\'')
            || bytes[end].is_ascii_whitespace();
        if preceded && followed {
            out.push_str(&line[last..start]);
            out.push('…');
            last = end;
            pos = end;
        } else {
            pos = start + 1;
        }
    }
    out.push_str(&line[last..]);
    out
}

fn redact_installer_line(line: &str, ctx: &RedactionContext) -> String {
    let mut shown = redact_paths(line);
    for home in &ctx.home_variants {
        shown = replace_ci(&shown, home, "…");
    }
    if let Some(ref user) = ctx.username {
        shown = redact_username_segment(&shown, user);
    }
    shown.trim().to_string()
}

fn replace_ci(haystack: &str, needle: &str, replacement: &str) -> String {
    if needle.is_empty() {
        return haystack.to_string();
    }
    let h_lower = haystack.to_ascii_lowercase();
    let n_lower = needle.to_ascii_lowercase();
    if h_lower.len() != haystack.len() || n_lower.len() != needle.len() {
        return haystack.replace(needle, replacement);
    }
    let mut result = String::with_capacity(haystack.len());
    let mut last = 0;
    for (idx, _) in h_lower.match_indices(&n_lower) {
        result.push_str(&haystack[last..idx]);
        result.push_str(replacement);
        last = idx + needle.len();
    }
    result.push_str(&haystack[last..]);
    result
}

pub fn is_download_failed(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "error sending request",
        "connection reset",
        "connection closed",
        "connection aborted",
        "reset by peer",
        "socket hang up",
        "unexpected eof",
        "econnreset",
        "operation timed out",
        "error decoding response body",
    ]
    .iter()
    .any(|p| lower.contains(p))
}

#[derive(Debug, Clone)]
pub struct ProcessRunRequest {
    pub executable: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env_overrides: Vec<(String, String)>,
    pub strip_env_ci: Vec<String>,
    pub timeout: Duration,
}

#[derive(Debug, Clone)]
pub struct ProcessRunResult {
    pub ok: bool,
    pub detail: Option<String>,
    pub printed: Option<String>,
    pub stdout: Option<String>,
}

#[derive(Debug, Clone)]
pub struct InstallOutcome {
    pub ok: bool,
    pub detail: Option<String>,
    pub printed: Option<String>,
    pub step: Option<u32>,
    pub failure: Option<String>,
}

/// Pluggable I/O backend for `ProviderClients` so production uses real HTTP/CLI execution
/// while tests run deterministically with zero network or package-manager side effects.
pub trait ClientUpdatesBackend: Send + Sync {
    fn fetch_text(&self, url: &str, accept: &str, max_bytes: usize) -> BoxFuture<'_, Option<String>>;
    fn run_process(&self, req: ProcessRunRequest) -> BoxFuture<'_, ProcessRunResult>;
    fn locate_client(&self, provider: &str) -> BoxFuture<'_, Option<PathBuf>>;
    fn locate_node(&self) -> BoxFuture<'_, Option<PathBuf>>;
    fn locate_npm_cli(&self) -> BoxFuture<'_, Option<PathBuf>>;
    fn locate_mise_binary(&self) -> BoxFuture<'_, Option<PathBuf>>;
    fn mise_supports_release_age(&self, mise: &Path) -> BoxFuture<'_, bool>;
}

/// Verifies `candidate` is a real `mise` binary (regular file, executable on Unix, not a `#!` script),
/// matching `miseBinary` (`providerClients.ts:636-649`).
pub fn is_real_mise_binary(candidate: &Path) -> Option<PathBuf> {
    let real = fs::canonicalize(candidate).ok()?;
    let lower_name = real.file_name()?.to_str()?.to_ascii_lowercase();
    let stem = lower_name.strip_suffix(".exe").unwrap_or(&lower_name);
    let meta = fs::metadata(&real).ok()?;
    if stem != "mise" || !meta.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    let mut f = File::open(&real).ok()?;
    let mut head = [0u8; 2];
    if f.read(&mut head).ok()? >= 2 && &head == b"#!" {
        return None;
    }
    Some(real)
}

async fn read_pipe_bounded<R: tokio::io::AsyncRead + Unpin>(
    pipe: R,
    limit: usize,
) -> Result<(Vec<u8>, bool), std::io::Error> {
    use tokio::io::AsyncReadExt;
    let mut buf = Vec::new();
    let cap = (limit as u64).saturating_add(1);
    pipe.take(cap).read_to_end(&mut buf).await?;
    let exceeded = buf.len() > limit;
    if exceeded {
        buf.truncate(limit);
    }
    Ok((buf, exceeded))
}

fn augmented_path_for_executable(executable: &str) -> Option<String> {
    let opts = CliLookupOptions::from_process_env();
    let ahead: Vec<PathBuf> = Path::new(executable)
        .parent()
        .filter(|p| p.is_absolute())
        .map(Path::to_path_buf)
        .into_iter()
        .collect();
    let joined = build_augmented_path(&ahead, &opts, false);
    (!joined.is_empty()).then_some(joined)
}

pub struct SystemClientUpdatesBackend {
    data_directory: PathBuf,
}

impl SystemClientUpdatesBackend {
    pub fn new(data_directory: PathBuf) -> Self {
        Self { data_directory }
    }
}

impl ClientUpdatesBackend for SystemClientUpdatesBackend {
    fn fetch_text(&self, url: &str, accept: &str, max_bytes: usize) -> BoxFuture<'_, Option<String>> {
        let url = url.to_string();
        let accept = accept.to_string();
        Box::pin(async move {
            use std::process::Stdio;
            let mut cmd = tokio::process::Command::new("curl");
            cmd.args([
                "--silent",
                "--show-error",
                "--proto",
                "=https",
                "--max-time",
                "10",
                "--max-redirs",
                "0",
                "--max-filesize",
                &max_bytes.to_string(),
                "--header",
                &format!("Accept: {accept}"),
                "--write-out",
                "\n%{http_code}",
                "--",
                &url,
            ]);
            cmd.stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            #[cfg(windows)]
            {
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            let mut child = cmd.spawn().ok()?;
            let stdout_pipe = child.stdout.take()?;
            let deadline = REGISTRY_TIMEOUT + Duration::from_secs(2);
            let cap = max_bytes.saturating_add(32);
            let res = tokio::time::timeout(deadline, async {
                let (bytes, exceeded) = read_pipe_bounded(stdout_pipe, cap).await.ok()?;
                if exceeded {
                    let _ = child.kill().await;
                    return None;
                }
                let status = child.wait().await.ok()?;
                if !status.success() {
                    return None;
                }
                Some(bytes)
            })
            .await
            .ok()??;
            let stdout = String::from_utf8(res).ok()?;
            let (body, status_str) = stdout.rsplit_once('\n')?;
            let status: u16 = status_str.trim().parse().ok()?;
            if !(200..300).contains(&status) || body.len() > max_bytes {
                return None;
            }
            Some(body.to_string())
        })
    }

    fn run_process(&self, req: ProcessRunRequest) -> BoxFuture<'_, ProcessRunResult> {
        Box::pin(async move {
            use std::process::Stdio;
            let mut cmd = tokio::process::Command::new(&req.executable);
            cmd.args(&req.args);
            if let Some(ref cwd) = req.cwd {
                cmd.current_dir(cwd);
            }
            let overrides_path = req
                .env_overrides
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("PATH"));
            if !overrides_path {
                if let Some(aug) = augmented_path_for_executable(&req.executable) {
                    cmd.env("PATH", aug);
                }
            }
            for key in &req.strip_env_ci {
                for (existing_k, _) in std::env::vars() {
                    if existing_k.eq_ignore_ascii_case(key) {
                        cmd.env_remove(existing_k);
                    }
                }
            }
            for (k, v) in &req.env_overrides {
                cmd.env(k, v);
            }
            cmd.stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            #[cfg(windows)]
            {
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(err) => {
                    return ProcessRunResult {
                        ok: false,
                        detail: installer_detail(&err.to_string()),
                        printed: None,
                        stdout: None,
                    };
                }
            };
            let Some(stdout_pipe) = child.stdout.take() else {
                return ProcessRunResult {
                    ok: false,
                    detail: Some("Could not read installer output.".into()),
                    printed: None,
                    stdout: None,
                };
            };
            let Some(stderr_pipe) = child.stderr.take() else {
                return ProcessRunResult {
                    ok: false,
                    detail: Some("Could not read installer error output.".into()),
                    printed: None,
                    stdout: None,
                };
            };
            let fut = async {
                let (out_res, err_res) = tokio::join!(
                    read_pipe_bounded(stdout_pipe, RUN_OUTPUT_BYTES),
                    read_pipe_bounded(stderr_pipe, RUN_OUTPUT_BYTES),
                );
                let (out_bytes, out_exceeded) = out_res?;
                let (err_bytes, err_exceeded) = err_res?;
                if out_exceeded || err_exceeded {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    return Ok((None, out_bytes, err_bytes, true));
                }
                let status = child.wait().await?;
                Ok::<_, std::io::Error>((Some(status), out_bytes, err_bytes, false))
            };
            match tokio::time::timeout(req.timeout, fut).await {
                Ok(Ok((status_opt, out_bytes, err_bytes, exceeded))) => {
                    let stdout = String::from_utf8_lossy(&out_bytes).into_owned();
                    let stderr = String::from_utf8_lossy(&err_bytes).into_owned();
                    if exceeded {
                        let said = if !stderr.trim().is_empty() { &stderr } else { &stdout };
                        return ProcessRunResult {
                            ok: false,
                            detail: Some("Installer output exceeded the limit.".into()),
                            printed: installer_output(said),
                            stdout: Some(stdout),
                        };
                    }
                    if status_opt.is_some_and(|s| s.success()) {
                        ProcessRunResult {
                            ok: true,
                            detail: None,
                            printed: None,
                            stdout: Some(stdout),
                        }
                    } else {
                        let said = if !stderr.trim().is_empty() { &stderr } else { &stdout };
                        ProcessRunResult {
                            ok: false,
                            detail: installer_detail(said),
                            printed: installer_output(said),
                            stdout: Some(stdout),
                        }
                    }
                }
                Ok(Err(err)) => ProcessRunResult {
                    ok: false,
                    detail: installer_detail(&err.to_string()),
                    printed: None,
                    stdout: None,
                },
                Err(_) => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    ProcessRunResult {
                        ok: false,
                        detail: Some("operation timed out".into()),
                        printed: None,
                        stdout: None,
                    }
                }
            }
        })
    }

    fn locate_client(&self, provider: &str) -> BoxFuture<'_, Option<PathBuf>> {
        let provider = provider.to_string();
        let data_directory = self.data_directory.clone();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || {
                let opts = CliLookupOptions::from_process_env();
                resolve_provider_cli(&provider, &data_directory, &opts).map(|r| r.executable)
            })
            .await
            .ok()
            .flatten()
        })
    }

    fn locate_node(&self) -> BoxFuture<'_, Option<PathBuf>> {
        Box::pin(async move {
            tokio::task::spawn_blocking(|| {
                let opts = CliLookupOptions::from_process_env();
                resolve_tool_cli("node", &opts).map(|r| r.executable)
            })
            .await
            .ok()
            .flatten()
        })
    }

    fn locate_npm_cli(&self) -> BoxFuture<'_, Option<PathBuf>> {
        Box::pin(async move {
            tokio::task::spawn_blocking(|| {
                let opts = CliLookupOptions::from_process_env();
                let mut candidates: Vec<PathBuf> = Vec::new();
                if let Some(node) = resolve_tool_cli("node", &opts) {
                    if let Some(dir) = node.executable.parent() {
                        candidates.push(dir.join("node_modules/npm/bin/npm-cli.js"));
                        candidates.push(dir.join("../lib/node_modules/npm/bin/npm-cli.js"));
                    }
                }
                if let Some(path_val) = env_get_ci(&opts.env, "PATH") {
                    for entry in std::env::split_paths(path_val) {
                        if entry.is_absolute() {
                            candidates.push(entry.join("node_modules/npm/bin/npm-cli.js"));
                            candidates.push(entry.join("../lib/node_modules/npm/bin/npm-cli.js"));
                        }
                    }
                }
                for root in npm_global_roots(&opts.env, opts.home.as_deref()) {
                    candidates.push(root.join("npm/bin/npm-cli.js"));
                }
                let mut seen = HashSet::new();
                candidates
                    .into_iter()
                    .find(|c| seen.insert(c.clone()) && c.is_file())
            })
            .await
            .ok()
            .flatten()
        })
    }

    fn locate_mise_binary(&self) -> BoxFuture<'_, Option<PathBuf>> {
        Box::pin(async move {
            tokio::task::spawn_blocking(|| {
                let opts = CliLookupOptions::from_process_env();
                let mut dirs: Vec<PathBuf> = Vec::new();
                if let Some(install_path) = env_get_ci(&opts.env, "MISE_INSTALL_PATH") {
                    if let Some(real) = is_real_mise_binary(Path::new(install_path)) {
                        return Some(real);
                    }
                }
                let path_val = build_augmented_path(&[], &opts, false);
                for entry in std::env::split_paths(&path_val) {
                    if entry.is_absolute() && !dirs.iter().any(|d| d == &entry) {
                        dirs.push(entry);
                    }
                }
                if !opts.windows {
                    dirs.push(PathBuf::from("/usr/bin"));
                }
                let names: &[&str] = if opts.windows { &["mise.exe", "mise"] } else { &["mise"] };
                for dir in dirs {
                    for name in names {
                        if let Some(real) = is_real_mise_binary(&dir.join(name)) {
                            return Some(real);
                        }
                    }
                }
                None
            })
            .await
            .ok()
            .flatten()
        })
    }

    fn mise_supports_release_age(&self, mise: &Path) -> BoxFuture<'_, bool> {
        let mise = mise.to_path_buf();
        Box::pin(async move {
            let res = self
                .run_process(ProcessRunRequest {
                    executable: mise.to_string_lossy().into_owned(),
                    args: vec!["upgrade".into(), "--help".into()],
                    cwd: None,
                    env_overrides: Vec::new(),
                    strip_env_ci: Vec::new(),
                    timeout: Duration::from_secs(5),
                })
                .await;
            res.ok
                && res
                    .stdout
                    .as_deref()
                    .is_some_and(|s| s.contains("--minimum-release-age"))
        })
    }
}

struct CachedVersion {
    version: String,
    expires_at: Instant,
}

#[derive(Debug, Clone)]
struct UpdateAction {
    command: String,
    by_hand: Vec<String>,
    executable: String,
    args: Vec<String>,
    cwd: Option<PathBuf>,
    env_overrides: Vec<(String, String)>,
    strip_env_ci: Vec<String>,
    mise_list: Option<MiseListSpec>,
    install_step: Option<GrokInstallStep>,
}

#[derive(Debug, Clone)]
struct MiseListSpec {
    tool: String,
    version: String,
    release_age: bool,
}

#[derive(Debug, Clone)]
struct GrokInstallStep {
    mise: PathBuf,
    tool: String,
    package_name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MiseListing {
    Listed,
    OtherBuild,
    Missing,
}

/// Checks published versions for connected provider clients and executes updates through the
/// owning package manager or self-updater (`ProviderClients`, `providerClients.ts:718-996`).
pub struct ProviderClients {
    backend: Arc<dyn ClientUpdatesBackend>,
    cache: Mutex<HashMap<String, CachedVersion>>,
    env: HashMap<String, String>,
    home: Option<PathBuf>,
    windows: bool,
    claude_managed_folder: PathBuf,
    data_directory: PathBuf,
}

impl Default for ProviderClients {
    fn default() -> Self {
        Self::system()
    }
}

impl ProviderClients {
    pub fn system() -> Self {
        Self::system_for_data_dir(PathBuf::new())
    }

    pub fn system_for_data_dir(data_directory: PathBuf) -> Self {
        let opts = CliLookupOptions::from_process_env();
        let managed = claude_managed_folder(opts.windows, opts.macos);
        Self {
            backend: Arc::new(SystemClientUpdatesBackend::new(data_directory.clone())),
            cache: Mutex::new(HashMap::new()),
            env: opts.env,
            home: opts.home,
            windows: opts.windows,
            claude_managed_folder: managed,
            data_directory,
        }
    }

    pub fn with_backend(
        backend: Arc<dyn ClientUpdatesBackend>,
        env: HashMap<String, String>,
        home: Option<PathBuf>,
        windows: bool,
        claude_managed_folder: PathBuf,
    ) -> Self {
        Self {
            backend,
            cache: Mutex::new(HashMap::new()),
            env,
            home,
            windows,
            claude_managed_folder,
            data_directory: PathBuf::new(),
        }
    }

    fn cached_version(&self, key: &str, afresh: bool) -> Option<String> {
        if afresh {
            return None;
        }
        let now = Instant::now();
        self.cache
            .lock()
            .unwrap()
            .get(key)
            .filter(|c| c.expires_at > now)
            .map(|c| c.version.clone())
    }

    fn store_cached_version(&self, key: &str, version: &str) {
        self.cache.lock().unwrap().insert(
            key.to_string(),
            CachedVersion {
                version: version.to_string(),
                expires_at: Instant::now() + PUBLISHED_CACHE_TTL,
            },
        );
    }

    pub async fn published_version(&self, provider: &str, afresh: bool) -> Option<String> {
        if provider == "cursor" {
            let key = "cursor:install";
            if let Some(v) = self.cached_version(key, afresh) {
                return Some(v);
            }
            let body = self
                .backend
                .fetch_text(CURSOR_INSTALL_URL, "text/plain", REGISTRY_MAX_BYTES)
                .await?;
            let version = parse_cursor_published_version(&body)?;
            self.store_cached_version(key, &version);
            return Some(version);
        }
        let pkg = client_package(provider)?;
        if let Some(v) = self.cached_version(pkg, afresh) {
            return Some(v);
        }
        let encoded = pkg
            .split('/')
            .map(percent_encode_segment)
            .collect::<Vec<_>>()
            .join("/");
        let url = format!("{REGISTRY}/{encoded}/latest");
        let body = self
            .backend
            .fetch_text(&url, "application/json", REGISTRY_MAX_BYTES)
            .await?;
        let parsed: Value = serde_json::from_str(&body).ok()?;
        let version = parsed
            .get("version")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 64)?
            .to_string();
        self.store_cached_version(pkg, &version);
        Some(version)
    }

    async fn published_claude_native_version(
        &self,
        channel: ClaudeReleaseChannel,
        afresh: bool,
    ) -> Option<String> {
        let key = format!("claude-native:{}", channel.as_str());
        if let Some(v) = self.cached_version(&key, afresh) {
            return Some(v);
        }
        let url = format!("{CLAUDE_RELEASES}/{}", channel.as_str());
        let body = self
            .backend
            .fetch_text(&url, "text/plain", CLAUDE_RELEASE_MAX_BYTES)
            .await?;
        let version = body.trim().to_string();
        if !is_valid_claude_release(&version) {
            return None;
        }
        self.store_cached_version(&key, &version);
        Some(version)
    }

    async fn update_action_for(
        &self,
        provider: &str,
        install: &ClientInstall,
        executable: Option<&Path>,
        version: Option<&str>,
    ) -> Option<UpdateAction> {
        let by_hand = by_hand_for(provider, install, self.windows, false, version)?;
        match install.channel.as_str() {
            "npm" => {
                let pkg = client_package(provider)?;
                if install.npm_prefix.is_none() && !self.windows {
                    return None;
                }
                let node = self.backend.locate_node().await?;
                let npm_cli = self.backend.locate_npm_cli().await?;
                let mut args = vec![
                    npm_cli.to_string_lossy().into_owned(),
                    "install".into(),
                    "-g".into(),
                ];
                if let Some(ref prefix) = install.npm_prefix {
                    args.push("--prefix".into());
                    args.push(prefix.to_string_lossy().into_owned());
                }
                args.push(format!("--allow-scripts={pkg}"));
                args.push(format!("{pkg}@latest"));
                Some(UpdateAction {
                    command: by_hand[0].clone(),
                    by_hand,
                    executable: node.to_string_lossy().into_owned(),
                    args,
                    cwd: None,
                    env_overrides: Vec::new(),
                    strip_env_ci: Vec::new(),
                    mise_list: None,
                    install_step: None,
                })
            }
            "self-update" => {
                if provider == "muse" {
                    return None;
                }
                let exe = executable?;
                let subcmd = if provider == "opencode" { "upgrade" } else { "update" };
                let mut args: Vec<String> = Vec::new();
                // Cursor on Windows launches via its bundled `node.exe <dir>/index.js update` (`cursorProgramOf`).
                if provider == "cursor"
                    && self.windows
                    && exe
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.eq_ignore_ascii_case("node.exe"))
                {
                    if let Some(index_js) = exe.parent().map(|d| d.join("index.js")).filter(|p| p.is_file()) {
                        args.push(index_js.to_string_lossy().into_owned());
                    }
                }
                args.push(subcmd.into());
                let strip = if provider == "antigravity" {
                    vec!["AGY_CLI_DISABLE_AUTO_UPDATE".into()]
                } else {
                    Vec::new()
                };
                let mut env_overrides: Vec<(String, String)> = Vec::new();
                if !self.data_directory.as_os_str().is_empty() {
                    if provider == "opencode" {
                        let base = self.data_directory.join("opencode");
                        env_overrides.push((
                            "XDG_CONFIG_HOME".into(),
                            base.join("config").to_string_lossy().into_owned(),
                        ));
                        env_overrides.push((
                            "XDG_DATA_HOME".into(),
                            base.join("data").to_string_lossy().into_owned(),
                        ));
                        env_overrides.push((
                            "XDG_STATE_HOME".into(),
                            base.join("state").to_string_lossy().into_owned(),
                        ));
                        env_overrides.push((
                            "XDG_CACHE_HOME".into(),
                            base.join("cache").to_string_lossy().into_owned(),
                        ));
                    } else if provider == "cursor" {
                        env_overrides.push((
                            "CURSOR_CONFIG_DIR".into(),
                            self.data_directory
                                .join("cursor")
                                .join("config")
                                .to_string_lossy()
                                .into_owned(),
                        ));
                    }
                }
                Some(UpdateAction {
                    command: by_hand[0].clone(),
                    by_hand,
                    executable: exe.to_string_lossy().into_owned(),
                    args,
                    cwd: None,
                    env_overrides,
                    strip_env_ci: strip,
                    mise_list: None,
                    install_step: None,
                })
            }
            "mise" => {
                let tool = install.mise_tool.as_deref()?;
                let mise = self.backend.locate_mise_binary().await?;
                let supports_flag = self.backend.mise_supports_release_age(&mise).await;
                let target = mise_target(tool, version);
                let commands = by_hand_for(provider, install, self.windows, supports_flag, version)?;
                let command = command_of(install, &commands, version)?;
                let mut args = vec![target.verb.to_string(), target.tool.clone()];
                if supports_flag {
                    args.push("--minimum-release-age".into());
                    args.push("0s".into());
                }
                let mise_list = target.version.map(|v| MiseListSpec {
                    tool: tool.to_string(),
                    version: v,
                    release_age: supports_flag,
                });
                let install_step = if needs_install_step(provider, tool) {
                    client_package(provider).map(|pkg| GrokInstallStep {
                        mise: mise.clone(),
                        tool: target.tool.clone(),
                        package_name: pkg.to_string(),
                    })
                } else {
                    None
                };
                Some(UpdateAction {
                    command,
                    by_hand: commands,
                    executable: mise.to_string_lossy().into_owned(),
                    args,
                    cwd: self.home.clone(),
                    env_overrides: vec![("MISE_MINIMUM_RELEASE_AGE".into(), "0s".into())],
                    strip_env_ci: Vec::new(),
                    mise_list,
                    install_step,
                })
            }
            _ => None,
        }
    }

    /// Checks one connected provider client (`ProviderClients.check`, `providerClients.ts:860-890`).
    pub async fn check(&self, provider: &str, installed: &str, afresh: bool) -> ClientUpdateRow {
        let checked_at = now_iso();
        if provider == "hermes" {
            return ClientUpdateRow {
                id: provider.to_string(),
                installed: installed.to_string(),
                behind: false,
                can_install: false,
                channel: "unknown".into(),
                state: "idle".into(),
                checked_at: Some(checked_at),
                ..Default::default()
            };
        }
        let executable = self.backend.locate_client(provider).await;
        let install = detect_client_install(
            provider,
            executable.as_deref(),
            &self.env,
            self.home.as_deref(),
            self.windows,
        );
        let claude_channel = if provider == "claude" && install.channel == "self-update" {
            Some(claude_release_channel(
                &self.env,
                self.home.as_deref(),
                &self.claude_managed_folder,
            ))
        } else {
            None
        };
        let asks = install.channel != "devin-app" && provider != "muse";
        let latest = if !asks {
            None
        } else if let Some(ch) = claude_channel {
            self.published_claude_native_version(ch, afresh).await
        } else {
            self.published_version(provider, afresh).await
        };
        let behind = latest.as_deref().is_some_and(|pub_v| {
            if provider == "cursor" {
                compare_cursor_versions(installed, pub_v) == Some(Ordering::Less)
            } else {
                is_comparable_version(installed)
                    && is_comparable_version(pub_v)
                    && compare_client_versions(installed, pub_v) == Ordering::Less
            }
        });
        let target = if behind { latest.as_deref() } else { None };
        let action = self
            .update_action_for(provider, &install, executable.as_deref(), target)
            .await;
        let by_hand = action
            .as_ref()
            .map(|a| a.by_hand.clone())
            .or_else(|| by_hand_for(provider, &install, self.windows, false, target));
        let (command, steps) = if let Some(ref act) = action {
            (
                Some(act.command.clone()),
                Some(if act.install_step.is_some() { 2 } else { 1 }),
            )
        } else if let Some(ref lines) = by_hand {
            (command_of(&install, lines, target), None)
        } else {
            (None, None)
        };
        ClientUpdateRow {
            id: provider.to_string(),
            installed: installed.to_string(),
            behind,
            can_install: action.is_some() && behind,
            channel: install.channel,
            state: "idle".into(),
            checked_at: Some(checked_at),
            published: latest,
            command,
            by_hand,
            steps,
            error: None,
            ran_at: None,
            step: None,
            failure: None,
            printed: None,
        }
    }

    async fn mise_lists(
        &self,
        mise: &str,
        spec: &MiseListSpec,
        env_overrides: &[(String, String)],
    ) -> Option<MiseListing> {
        let _ = self
            .backend
            .run_process(ProcessRunRequest {
                executable: mise.to_string(),
                args: vec!["cache".into(), "clear".into(), spec.tool.clone()],
                cwd: self.home.clone(),
                env_overrides: env_overrides.to_vec(),
                strip_env_ci: Vec::new(),
                timeout: Duration::from_secs(30),
            })
            .await;
        let mut args = vec![
            "ls-remote".into(),
            spec.tool.clone(),
            spec.version.clone(),
        ];
        if spec.release_age {
            args.push("--minimum-release-age".into());
            args.push("0s".into());
        }
        let listed = self
            .backend
            .run_process(ProcessRunRequest {
                executable: mise.to_string(),
                args,
                cwd: self.home.clone(),
                env_overrides: env_overrides.to_vec(),
                strip_env_ci: Vec::new(),
                timeout: Duration::from_secs(30),
            })
            .await;
        if !listed.ok {
            return None;
        }
        let lines: Vec<&str> = listed
            .stdout
            .as_deref()
            .unwrap_or("")
            .lines()
            .map(str::trim)
            .collect();
        if lines.contains(&spec.version.as_str()) {
            return Some(MiseListing::Listed);
        }
        let prefix_dash = format!("{}-", spec.version);
        let prefix_dot = format!("{}.", spec.version);
        if lines
            .iter()
            .any(|l| l.len() > spec.version.len() + 1 && (l.starts_with(&prefix_dash) || l.starts_with(&prefix_dot)))
        {
            Some(MiseListing::OtherBuild)
        } else {
            Some(MiseListing::Missing)
        }
    }

    /// Runs the update for one provider client (`ProviderClients.install`, `providerClients.ts:897-957`),
    /// calling `on_step(1)` / `on_step(2)` as each step begins.
    pub async fn install<F>(
        &self,
        provider: &str,
        version: Option<&str>,
        mut on_step: F,
    ) -> InstallOutcome
    where
        F: FnMut(u32) + Send,
    {
        let label = provider_label(provider);
        let executable = self.backend.locate_client(provider).await;
        let install = detect_client_install(
            provider,
            executable.as_deref(),
            &self.env,
            self.home.as_deref(),
            self.windows,
        );
        let Some(action) = self
            .update_action_for(provider, &install, executable.as_deref(), version)
            .await
        else {
            let detail = match install.channel.as_str() {
                "devin-app" => format!("{label} updates with the Devin app."),
                "mise" => format!("Sotto could not find mise, so it did not update {label}."),
                "npm" if install.npm_prefix.is_none() => format!(
                    "Sotto cannot tell which npm folder {label} is in, so it did not update it. Nothing changed."
                ),
                _ => format!("Sotto does not know how {label} was installed, so it will not replace it."),
            };
            return InstallOutcome {
                ok: false,
                detail: Some(detail),
                printed: None,
                step: None,
                failure: None,
            };
        };

        on_step(1);
        let listing = if let Some(ref spec) = action.mise_list {
            self.mise_lists(&action.executable, spec, &action.env_overrides)
                .await
        } else {
            None
        };
        let not_listed = action.mise_list.as_ref().map(|spec| {
            format!(
                "mise does not list {label} {} yet, so Sotto could not install it. Nothing was changed. Try again later.",
                spec.version
            )
        });
        if listing == Some(MiseListing::OtherBuild) {
            return InstallOutcome {
                ok: false,
                detail: not_listed,
                printed: None,
                step: Some(1),
                failure: Some("not-listed".into()),
            };
        }

        if self.windows && install.channel == "npm" {
            if let (Some(exe), Some(pkg)) = (executable.as_deref(), client_package(provider)) {
                if let Some(folder) = npm_package_folder(pkg, exe, Some(&self.env), self.home.as_deref(), true) {
                    let _ = tokio::task::spawn_blocking(move || clear_leftover_package(&folder)).await;
                }
            }
        }

        let upgrade = self
            .backend
            .run_process(ProcessRunRequest {
                executable: action.executable.clone(),
                args: action.args.clone(),
                cwd: action.cwd.clone(),
                env_overrides: action.env_overrides.clone(),
                strip_env_ci: action.strip_env_ci.clone(),
                timeout: UPDATE_TIMEOUT,
            })
            .await;

        if !upgrade.ok {
            let combined = upgrade
                .printed
                .as_deref()
                .or(upgrade.detail.as_deref())
                .unwrap_or("");
            if is_download_failed(combined) {
                return InstallOutcome {
                    ok: false,
                    detail: upgrade.detail,
                    printed: upgrade.printed,
                    step: Some(1),
                    failure: Some("download".into()),
                };
            }
            if listing == Some(MiseListing::Missing) {
                return InstallOutcome {
                    ok: false,
                    detail: not_listed,
                    printed: upgrade.printed,
                    step: Some(1),
                    failure: Some("not-listed".into()),
                };
            }
            return InstallOutcome {
                ok: false,
                detail: upgrade.detail,
                printed: upgrade.printed,
                step: Some(1),
                failure: Some("installer".into()),
            };
        }

        let Some(step2) = action.install_step else {
            return InstallOutcome {
                ok: true,
                detail: None,
                printed: None,
                step: None,
                failure: None,
            };
        };

        on_step(2);
        let where_res = self
            .backend
            .run_process(ProcessRunRequest {
                executable: step2.mise.to_string_lossy().into_owned(),
                args: vec!["where".into(), step2.tool.clone()],
                cwd: self.home.clone(),
                env_overrides: Vec::new(),
                strip_env_ci: Vec::new(),
                timeout: Duration::from_secs(30),
            })
            .await;
        let root_str = where_res
            .stdout
            .as_deref()
            .and_then(|s| s.lines().rev().find(|l| !l.trim().is_empty()))
            .map(str::trim);
        let root_path = if where_res.ok {
            root_str.map(PathBuf::from).filter(|p| p.is_absolute())
        } else {
            None
        };
        let Some(root_path) = root_path else {
            return InstallOutcome {
                ok: false,
                detail: if where_res.ok {
                    Some(format!("mise did not say where it installed {}.", step2.tool))
                } else {
                    where_res.detail
                },
                printed: where_res.printed,
                step: Some(2),
                failure: Some("install-step".into()),
            };
        };
        let mut pkg_folder = root_path.join("node_modules");
        for seg in step2.package_name.split('/') {
            pkg_folder.push(seg);
        }
        let script = pkg_folder.join("bin").join("postinstall.js");
        if !script.is_file() {
            return InstallOutcome {
                ok: false,
                detail: Some("The package mise installed has no install step at bin/postinstall.js.".into()),
                printed: None,
                step: Some(2),
                failure: Some("install-step".into()),
            };
        }
        let Some(node) = self.backend.locate_node().await else {
            return InstallOutcome {
                ok: false,
                detail: Some("Node was not found to run the install step.".into()),
                printed: None,
                step: Some(2),
                failure: Some("install-step".into()),
            };
        };
        let ran = self
            .backend
            .run_process(ProcessRunRequest {
                executable: node.to_string_lossy().into_owned(),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: Some(pkg_folder),
                env_overrides: Vec::new(),
                strip_env_ci: Vec::new(),
                timeout: UPDATE_TIMEOUT,
            })
            .await;
        if ran.ok {
            InstallOutcome {
                ok: true,
                detail: None,
                printed: None,
                step: None,
                failure: None,
            }
        } else {
            InstallOutcome {
                ok: false,
                detail: ran.detail,
                printed: ran.printed,
                step: Some(2),
                failure: Some("install-step".into()),
            }
        }
    }
}

fn percent_encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for b in segment.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Clears Windows npm leftover `.<pkg>-<8-alnum>(.old-*)?` folders (`clearLeftoverPackage`,
/// `providerClients.ts:253-278`) before running `npm install -g`.
fn clear_leftover_package(package_folder: &Path) {
    let (Some(scope), Some(base)) = (
        package_folder.parent(),
        package_folder.file_name().and_then(|n| n.to_str()),
    ) else {
        return;
    };
    let prefix = format!(".{base}-");
    let Ok(entries) = fs::read_dir(scope) else {
        return;
    };
    let now = crate::workspace::now_ms();
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(rest) = name.strip_prefix(&prefix) else {
            continue;
        };
        let (hash, is_old) = match rest.split_once(".old-") {
            Some((h, ts)) if !ts.is_empty() && ts.bytes().all(|b| b.is_ascii_digit()) => (h, true),
            None => (rest, false),
            _ => continue,
        };
        if hash.len() != 8 || !hash.bytes().all(|b| b.is_ascii_alphanumeric()) {
            continue;
        }
        let folder = entry.path();
        if !has_running_binary(&folder) {
            let _ = fs::remove_dir_all(&folder);
        } else if !is_old {
            let dest = scope.join(format!("{name}.old-{now}"));
            for delay_ms in [50u64, 100, 200, 400, 800, 1600] {
                if fs::rename(&folder, &dest).is_ok() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(delay_ms));
            }
        }
    }
}

fn has_running_binary(folder: &Path) -> bool {
    let mut stack = vec![folder.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                stack.push(path);
                continue;
            }
            let lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if lower.ends_with(".exe") || lower.ends_with(".dll") || lower.ends_with(".node") {
                if let Err(err) = fs::OpenOptions::new().read(true).write(true).open(&path) {
                    if matches!(
                        err.kind(),
                        std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::WouldBlock
                    ) || err.raw_os_error() == Some(32)
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Parses Cursor's `YYYY.MM.DD(-HH-MM-SS)?-<hex>` version (`parseCursorVersion`, `cursorRpc.ts`).
fn parse_cursor_version(version: &str) -> Option<(u64, u64, u64, u64, u64, u64)> {
    let trimmed = version.trim();
    let (head, hex) = trimmed.rsplit_once('-')?;
    if hex.is_empty() || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut dash_parts = head.split('-');
    let date_part = dash_parts.next()?;
    let date_nums: Vec<u64> = date_part
        .split('.')
        .map(|p| p.parse::<u64>().ok())
        .collect::<Option<Vec<_>>>()?;
    if date_nums.len() != 3 {
        return None;
    }
    let time_parts: Vec<&str> = dash_parts.collect();
    let (hh, mm, ss) = match time_parts.as_slice() {
        [] => (0, 0, 0),
        [h, m, s] if h.len() == 2 && m.len() == 2 && s.len() == 2 => {
            (h.parse::<u64>().ok()?, m.parse::<u64>().ok()?, s.parse::<u64>().ok()?)
        }
        _ => return None,
    };
    Some((date_nums[0], date_nums[1], date_nums[2], hh, mm, ss))
}

fn compare_cursor_versions(a: &str, b: &str) -> Option<Ordering> {
    Some(parse_cursor_version(a)?.cmp(&parse_cursor_version(b)?))
}

/// Matches `downloads.cursor.com/lab/<version>/` (`cursorPublishedVersion`, `cursorRpc.ts:305-308`).
fn parse_cursor_published_version(script: &str) -> Option<String> {
    const NEEDLE: &str = "downloads.cursor.com/lab/";
    let mut rest = script;
    while let Some(idx) = rest.find(NEEDLE) {
        let after = &rest[idx + NEEDLE.len()..];
        if let Some(slash) = after.find('/') {
            let candidate = &after[..slash];
            if parse_cursor_version(candidate).is_some() {
                return Some(candidate.to_string());
            }
        }
        rest = after;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    struct MockBackend {
        fetches: HashMap<String, String>,
        clients: HashMap<String, PathBuf>,
        node: Option<PathBuf>,
        npm_cli: Option<PathBuf>,
        mise: Option<PathBuf>,
        release_age: bool,
        runs: StdMutex<Vec<ProcessRunRequest>>,
        run_results: StdMutex<std::collections::VecDeque<ProcessRunResult>>,
    }

    impl ClientUpdatesBackend for MockBackend {
        fn fetch_text(&self, url: &str, _accept: &str, _max_bytes: usize) -> BoxFuture<'_, Option<String>> {
            let res = self.fetches.get(url).cloned();
            Box::pin(async move { res })
        }
        fn run_process(&self, req: ProcessRunRequest) -> BoxFuture<'_, ProcessRunResult> {
            self.runs.lock().unwrap().push(req);
            let res = self.run_results.lock().unwrap().pop_front().unwrap_or(ProcessRunResult {
                ok: true,
                detail: None,
                printed: None,
                stdout: Some(String::new()),
            });
            Box::pin(async move { res })
        }
        fn locate_client(&self, provider: &str) -> BoxFuture<'_, Option<PathBuf>> {
            let res = self.clients.get(provider).cloned();
            Box::pin(async move { res })
        }
        fn locate_node(&self) -> BoxFuture<'_, Option<PathBuf>> {
            let res = self.node.clone();
            Box::pin(async move { res })
        }
        fn locate_npm_cli(&self) -> BoxFuture<'_, Option<PathBuf>> {
            let res = self.npm_cli.clone();
            Box::pin(async move { res })
        }
        fn locate_mise_binary(&self) -> BoxFuture<'_, Option<PathBuf>> {
            let res = self.mise.clone();
            Box::pin(async move { res })
        }
        fn mise_supports_release_age(&self, _mise: &Path) -> BoxFuture<'_, bool> {
            let flag = self.release_age;
            Box::pin(async move { flag })
        }
    }

    #[test]
    fn compares_client_versions_and_redacts_installer_paths() {
        assert_eq!(compare_client_versions("1.0.5", "1.0.40"), Ordering::Less);
        assert_eq!(compare_client_versions("v2.1.10-rc.1", "2.1.10"), Ordering::Equal);
        assert_eq!(extract_client_version("sotto/0.155.1 (Windows 10)"), Some("0.155.1".into()));
        assert_eq!(extract_client_version("1.0.5 / ACP 1"), Some("1.0.5".into()));

        let noisy = "npm error code EACCES\nnpm error path /home/zach/.npm-global/lib/node_modules/@openai/codex\nnpm error A complete log of this run can be found in /home/zach/.npm/_logs/err.log";
        let ctx = RedactionContext::new(Some("/home/zach"), Some("zach"));
        let detail = installer_detail_with(noisy, &ctx).expect("detail");
        assert!(!detail.contains("complete log"));
        assert!(!detail.contains("/home/zach"));
        assert!(detail.contains("…"));

        // Redacts usernames outside $HOME, paths with spaces, and prefixed paths while keeping URLs.
        let outside = installer_detail_with(
            "https://registry.npmjs.org/pkg: failed open('/var/tmp/zach/secret dir/bin') path=C:\\Program Files\\My App\\tool.exe",
            &ctx,
        )
        .expect("outside");
        assert!(!outside.contains("zach"), "{outside}");
        assert!(!outside.contains("secret dir"), "{outside}");
        assert!(!outside.contains("My App"), "{outside}");
        assert!(outside.contains("https://registry.npmjs.org/pkg"), "{outside}");

        let rel_user = installer_detail_with("cannot read ../zach/cache", &ctx).expect("rel_user");
        assert!(!rel_user.contains("zach"), "{rel_user}");

        // Cursor version parser only matches downloads.cursor.com/lab/<ver>/ and orders same-day timestamps.
        assert_eq!(
            parse_cursor_published_version("# 2026.01.01-comment\nURL=https://downloads.cursor.com/lab/2026.11.28-14-30-00-ab12cd/linux/x64\n"),
            Some("2026.11.28-14-30-00-ab12cd".into())
        );
        assert_eq!(
            compare_cursor_versions("2026.11.28-09-00-00-aaaa", "2026.11.28-14-30-00-bbbb"),
            Some(Ordering::Less)
        );
    }

    #[tokio::test]
    async fn checks_mise_and_npm_installs_and_classifies_not_listed_and_two_step_grok() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let mise_installs = home.join(".local/share/mise/installs");
        let codex_dir = mise_installs.join("codex/0.155.1/bin");
        let grok_pkg_root = mise_installs.join("npm-xai-official-grok/1.0.43");
        let grok_postinstall = grok_pkg_root.join("node_modules/@xai-official/grok/bin/postinstall.js");
        let grok_bin = home.join(".grok/bin");
        fs::create_dir_all(&codex_dir).unwrap();
        fs::create_dir_all(grok_postinstall.parent().unwrap()).unwrap();
        fs::create_dir_all(&grok_bin).unwrap();
        fs::write(mise_installs.join("codex/.mise.backend.toml"), "short = \"codex\"\n").unwrap();
        fs::write(&grok_postinstall, "console.log('ok')").unwrap();
        let codex_exe = codex_dir.join("codex");
        let grok_exe = grok_bin.join("grok");
        fs::write(&codex_exe, "bin").unwrap();
        fs::write(&grok_exe, "bin").unwrap();

        let mut env = HashMap::new();
        env.insert("MISE_DATA_DIR".into(), home.join(".local/share/mise").to_string_lossy().into_owned());

        let mut fetches = HashMap::new();
        fetches.insert(
            "https://registry.npmjs.org/%40openai/codex/latest".into(),
            r#"{"version":"0.158.0"}"#.into(),
        );
        fetches.insert(
            "https://registry.npmjs.org/%40xai-official/grok/latest".into(),
            r#"{"version":"1.0.43"}"#.into(),
        );
        let mut clients_map = HashMap::new();
        clients_map.insert("codex".into(), codex_exe);
        clients_map.insert("grok".into(), grok_exe);

        let backend = Arc::new(MockBackend {
            fetches,
            clients: clients_map,
            node: Some(PathBuf::from("/usr/bin/node")),
            npm_cli: None,
            mise: Some(PathBuf::from("/usr/bin/mise")),
            release_age: true,
            runs: StdMutex::new(Vec::new()),
            run_results: StdMutex::new(std::collections::VecDeque::from([
                // Codex check -> install: cache clear (ok), ls-remote returns other-build -> not-listed!
                ProcessRunResult { ok: true, detail: None, printed: None, stdout: Some(String::new()) },
                ProcessRunResult { ok: true, detail: None, printed: None, stdout: Some("0.158.0-alpha.1\n".into()) },
                // Grok install: cache clear, ls-remote (listed), mise install (ok), mise where, node postinstall (ok)
                ProcessRunResult { ok: true, detail: None, printed: None, stdout: Some(String::new()) },
                ProcessRunResult { ok: true, detail: None, printed: None, stdout: Some("1.0.43\n".into()) },
                ProcessRunResult { ok: true, detail: None, printed: None, stdout: Some(String::new()) },
                ProcessRunResult {
                    ok: true,
                    detail: None,
                    printed: None,
                    stdout: Some(format!("{}\n", grok_pkg_root.to_string_lossy())),
                },
                ProcessRunResult { ok: true, detail: None, printed: None, stdout: Some("ok\n".into()) },
            ])),
        });

        let pc = ProviderClients::with_backend(
            Arc::clone(&backend) as Arc<dyn ClientUpdatesBackend>,
            env,
            Some(home.clone()),
            false,
            tmp.path().join("managed"),
        );

        let codex_row = pc.check("codex", "0.155.1", true).await;
        assert_eq!(codex_row.channel, "mise");
        assert!(codex_row.behind);
        assert!(codex_row.can_install);
        assert_eq!(codex_row.published.as_deref(), Some("0.158.0"));
        assert_eq!(codex_row.steps, Some(1));

        let grok_row = pc.check("grok", "1.0.41", true).await;
        assert_eq!(grok_row.channel, "mise");
        assert!(grok_row.behind);
        assert!(grok_row.can_install);
        assert_eq!(grok_row.steps, Some(2));

        // Codex install hits `other-build` -> `not-listed`, step 1, without running `mise install`.
        let mut codex_steps = Vec::new();
        let codex_res = pc.install("codex", Some("0.158.0"), |s| codex_steps.push(s)).await;
        assert!(!codex_res.ok);
        assert_eq!(codex_res.failure.as_deref(), Some("not-listed"));
        assert_eq!(codex_res.step, Some(1));
        assert_eq!(codex_steps, vec![1]);

        // Grok install runs both step 1 (mise install) and step 2 (node bin/postinstall.js).
        let mut grok_steps = Vec::new();
        let grok_res = pc.install("grok", Some("1.0.43"), |s| grok_steps.push(s)).await;
        assert!(grok_res.ok, "{grok_res:?}");
        assert_eq!(grok_steps, vec![1, 2]);
    }
}
