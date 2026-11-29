//! Headless host plugins runtime (ADR-0205, ADR-0141) matching:
//! - `src/host/plugins.ts`
//! - `src/main/plugins/accountCopies.ts` (`plugin-account-copy-senders.json`)
//! - `src/host/pluginSpending.ts` (shared monthly spending for Meshy & ElevenLabs)
//! - `src/main/tools/meshy/{view,page,files,glb,usdz,hostViews}.ts`
//! - `src/main/tools/elevenlabs/{view,hostViews}.ts`
//! - `src/main/plugins/github/signIn.ts` (`sharedGitHubSignIn`)
//!
//! No plugin account secret ever leaves this process, appears in a list response, or reaches a log.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};
use tokio::sync::{broadcast, watch};
use uuid::Uuid;

use crate::attachment_store::has_raster_signature;
use crate::credentials::HostCredentials;
use crate::plugins::{
    current_local_month, is_account_plugin, read_github_sign_in, GitHubSignIn, HeardSpendingStore,
    MailGrantsStore, ModelRecord, ModelRecordsStore, ModelSource, PluginAccount,
    PluginAccountResult, PluginAccountsStore, PluginBridge, PluginSpending, SoundRecord,
    SoundRecordsStore, SpendingReport, PLUGIN_ACCOUNTS_MAX, PLUGIN_ACCOUNT_NAME_MAX,
    PLUGIN_ACCOUNT_PROJECTS_MAX, PLUGIN_MONTHLY_LIMIT_MAX, PLUGIN_SECRET_MAX,
};
use crate::protocol_fields::{is_digest, utf16_len, whole_number};
use crate::workspace::{now_iso, sha256_hex};

/// Maximum length of a recorded desktop client ID (`DESKTOP_CLIENT_ID_MAX` in `src/shared/desktopClients.ts`).
pub const DESKTOP_CLIENT_ID_MAX: usize = 128;
/// Maximum credits or cents a single spending report may carry (`SPENDING_CREDITS_MAX`).
pub const SPENDING_CREDITS_MAX: u64 = 100_000_000;
/// Maximum size of one 3D model bytes part (`MODEL_3D_HOST_PART_BYTES`, 8 MiB).
pub const MODEL_3D_HOST_PART_BYTES: usize = 8 * 1024 * 1024;
/// Maximum total size of a 3D model served to a remote client (`MODEL_3D_HOST_BYTES_MAX`, 64 MiB).
pub const MODEL_3D_HOST_BYTES_MAX: usize = 64 * 1024 * 1024;
/// Maximum size of one sound MP3 part (`SOUND_HOST_PART_BYTES`, 8 MiB).
pub const SOUND_HOST_PART_BYTES: usize = 8 * 1024 * 1024;
/// Maximum total size of a sound MP3 (`SOUND_BYTES_MAX`, 32 MiB).
pub const SOUND_BYTES_MAX: usize = 32 * 1024 * 1024;
/// Maximum number of removed 3D model IDs per push event (`MODEL_3D_REMOVED_MAX`).
const MODEL_3D_REMOVED_MAX: usize = 2_000;
/// How long a checked file's bytes stay cached per client for multi-part reads (`HELD_BYTES_MS`).
const HELD_BYTES_TTL: Duration = Duration::from_secs(60);
const MAIL_ADDRESS_MAX: usize = 320;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const SENDERS_FILE: &str = "plugin-account-copy-senders.json";

/// Broadcast news from `HostPlugins` pushed over WebSocket to subscribed peers.
#[derive(Debug, Clone)]
pub enum HostPluginEvent {
    MeshyModelsNews(Value),
    ElevenLabsSoundsNews(Value),
    MeshySpendingChanged,
    ElevenLabsSpendingChanged,
}

/// Validated `plugin-account-copy` request payload (`pluginAccountCopySchema`).
#[derive(Clone)]
pub struct PluginAccountCopyRequest {
    pub account: PluginAccount,
    pub secret: String,
}

impl std::fmt::Debug for PluginAccountCopyRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PluginAccountCopyRequest")
            .field("account", &self.account)
            .field("secret", &"[redacted]")
            .finish()
    }
}

/// Validated `plugin-meshy-model-bytes` request payload (`model3dHostBytesRequestSchema`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Model3dHostBytesRequest {
    pub id: String,
    pub part: String,
    pub offset: usize,
    pub digest: Option<String>,
}

/// Validated `plugin-elevenlabs-sound-bytes` request payload (`soundHostBytesRequestSchema`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SoundHostBytesRequest {
    pub id: String,
    pub offset: usize,
    pub digest: Option<String>,
}

/// Strict RFC 4122/9562 hyphenated UUID check matching Zod v4's `z.uuid()`
/// (version nibble 1..=8 and variant nibble 8/9/a/b, plus nil and max UUIDs).
pub fn is_hyphenated_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 36 || b[8] != b'-' || b[13] != b'-' || b[18] != b'-' || b[23] != b'-' {
        return false;
    }
    if Uuid::parse_str(s).is_err() {
        return false;
    }
    if s == "00000000-0000-0000-0000-000000000000"
        || s.eq_ignore_ascii_case("ffffffff-ffff-ffff-ffff-ffffffffffff")
    {
        return true;
    }
    matches!(b[14], b'1'..=b'8') && matches!(b[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
}

fn is_valid_month(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 7 || b[4] != b'-' {
        return false;
    }
    if !b[0..4].iter().all(u8::is_ascii_digit) {
        return false;
    }
    matches!((b[5], b[6]), (b'0', b'1'..=b'9') | (b'1', b'0'..=b'2'))
}

fn parse_trimmed_account_name(value: &Value) -> Option<String> {
    let raw = value.as_str()?;
    let trimmed = raw.trim();
    let len = utf16_len(trimmed);
    if !(1..=PLUGIN_ACCOUNT_NAME_MAX).contains(&len) {
        return None;
    }
    if !trimmed.chars().all(|c| {
        let code = c as u32;
        code >= 0x20 && code != 0x7f
    }) {
        return None;
    }
    Some(trimmed.to_string())
}

fn parse_trimmed_mail_address(value: &Value) -> Option<String> {
    let raw = value.as_str()?;
    let trimmed = raw.trim();
    let len = utf16_len(trimmed);
    if !(3..=MAIL_ADDRESS_MAX).contains(&len) {
        return None;
    }
    let mut parts = trimmed.split('@');
    let local = parts.next()?;
    let domain = parts.next()?;
    if parts.next().is_some() || local.is_empty() || domain.is_empty() {
        return None;
    }
    let bad = |c: char| c.is_whitespace() || matches!(c, '@' | '<' | '>' | '"' | '\\');
    if local.chars().any(bad) || domain.chars().any(bad) {
        return None;
    }
    Some(trimmed.to_string())
}

fn is_valid_iso_datetime(s: &str) -> bool {
    // Zod `z.iso.datetime()` (default `offset: false`) requires uppercase `T` and trailing `Z`.
    s.len() >= 20
        && s.as_bytes().get(10) == Some(&b'T')
        && s.ends_with('Z')
        && DateTime::parse_from_rfc3339(s).is_ok()
}

/// Strictly parses `copy` matching `pluginAccountCopySchema` (`src/shared/pluginAccountCopies.ts:24-34`).
pub fn parse_plugin_account_copy(fields: &Map<String, Value>) -> Option<PluginAccountCopyRequest> {
    if fields.len() != 1 {
        return None;
    }
    let copy_obj = fields.get("copy")?.as_object()?;
    if copy_obj.len() != 2 {
        return None;
    }
    let secret = copy_obj.get("secret")?.as_str()?;
    let secret_len = utf16_len(secret);
    if !(1..=PLUGIN_SECRET_MAX).contains(&secret_len) {
        return None;
    }
    let acc = copy_obj.get("account")?.as_object()?;
    const ALLOWED_KEYS: &[&str] = &[
        "id",
        "plugin",
        "name",
        "savedAt",
        "signedInAs",
        "address",
        "on",
        "projects",
        "spending",
        "bridge",
    ];
    if acc.keys().any(|k| !ALLOWED_KEYS.contains(&k.as_str())) {
        return None;
    }
    let id = acc.get("id")?.as_str()?;
    if !is_hyphenated_uuid(id) {
        return None;
    }
    let plugin = acc.get("plugin")?.as_str()?;
    if !is_account_plugin(plugin) {
        return None;
    }
    let name = parse_trimmed_account_name(acc.get("name")?)?;
    let saved_at = acc.get("savedAt")?.as_str()?;
    if !is_valid_iso_datetime(saved_at) {
        return None;
    }
    let signed_in_as = match acc.get("signedInAs")? {
        Value::Null => None,
        Value::String(s) if utf16_len(s) <= 200 => Some(s.clone()),
        _ => return None,
    };
    let address = match acc.get("address") {
        None => None,
        Some(v) => Some(parse_trimmed_mail_address(v)?),
    };
    let on = acc.get("on")?.as_bool()?;
    let projects = match acc.get("projects")? {
        Value::Null => None,
        Value::Array(arr) => {
            if arr.is_empty() || arr.len() > PLUGIN_ACCOUNT_PROJECTS_MAX {
                return None;
            }
            let mut seen = HashSet::with_capacity(arr.len());
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item.as_str()?;
                let len = utf16_len(s);
                if !(1..=512).contains(&len) || !seen.insert(s.to_string()) {
                    return None;
                }
                out.push(s.to_string());
            }
            Some(out)
        }
        _ => return None,
    };
    let spending = match acc.get("spending") {
        None => None,
        Some(v) => {
            let sp = v.as_object()?;
            if sp.len() != 2 {
                return None;
            }
            let ask_before = sp.get("askBefore")?.as_bool()?;
            let monthly_limit = whole_number(sp.get("monthlyLimit")?)?;
            if monthly_limit > PLUGIN_MONTHLY_LIMIT_MAX {
                return None;
            }
            Some(PluginSpending {
                ask_before,
                monthly_limit,
                extra: Map::new(),
            })
        }
    };
    let bridge = match acc.get("bridge") {
        None => None,
        Some(v) => {
            let br = v.as_object()?;
            if br.len() != 3 {
                return None;
            }
            let imap = whole_number(br.get("imapPort")?)?;
            let smtp = whole_number(br.get("smtpPort")?)?;
            let cert = br.get("certificate")?.as_str()?;
            if !(1..=65_535).contains(&imap) || !(1..=65_535).contains(&smtp) || !is_digest(cert) {
                return None;
            }
            Some(PluginBridge {
                imap_port: imap as u16,
                smtp_port: smtp as u16,
                certificate: cert.to_string(),
                extra: Map::new(),
            })
        }
    };
    Some(PluginAccountCopyRequest {
        account: PluginAccount {
            id: id.to_string(),
            plugin: plugin.to_string(),
            name,
            saved_at: saved_at.to_string(),
            signed_in_as,
            address,
            on,
            projects,
            spending,
            bridge,
            extra: Map::new(),
        },
        secret: secret.to_string(),
    })
}

/// Strictly parses `{ accountId }` for `plugin-account-copy-remove`.
pub fn parse_plugin_account_copy_remove(fields: &Map<String, Value>) -> Option<String> {
    if fields.len() != 1 {
        return None;
    }
    let id = fields.get("accountId")?.as_str()?;
    is_hyphenated_uuid(id).then(|| id.to_string())
}

/// Strictly parses `{ reports }` matching `spendingReportsSchema`.
pub fn parse_spending_reports(fields: &Map<String, Value>) -> Option<Vec<SpendingReport>> {
    if fields.len() != 1 {
        return None;
    }
    let arr = fields.get("reports")?.as_array()?;
    if arr.len() > PLUGIN_ACCOUNTS_MAX {
        return None;
    }
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item.as_object()?;
        if obj.len() != 5 {
            return None;
        }
        let account_id = obj.get("accountId")?.as_str()?;
        let month = obj.get("month")?.as_str()?;
        let credits = whole_number(obj.get("credits")?)?;
        let session = obj.get("session")?.as_str()?;
        let revision = whole_number(obj.get("revision")?)?;
        if !is_hyphenated_uuid(account_id)
            || !is_valid_month(month)
            || credits > SPENDING_CREDITS_MAX
            || !is_hyphenated_uuid(session)
            || revision == 0
            || revision > MAX_SAFE_INTEGER
        {
            return None;
        }
        out.push(SpendingReport {
            account_id: account_id.to_string(),
            month: month.to_string(),
            credits,
            session: session.to_string(),
            revision,
        });
    }
    Some(out)
}

/// Strictly parses `{ request: { threadId? } }` matching `model3dListRequestSchema`.
pub fn parse_model3d_list_request(fields: &Map<String, Value>) -> Option<Option<String>> {
    if fields.len() != 1 {
        return None;
    }
    let obj = fields.get("request")?.as_object()?;
    if obj.is_empty() {
        return Some(None);
    }
    if obj.len() != 1 {
        return None;
    }
    let tid = obj.get("threadId")?.as_str()?;
    let len = utf16_len(tid);
    if !(1..=600).contains(&len) {
        return None;
    }
    Some(Some(tid.to_string()))
}

/// Strictly parses `{ request: { id } }` matching `model3dRequestSchema` / `soundRequestSchema`.
pub fn parse_id_request(fields: &Map<String, Value>) -> Option<String> {
    if fields.len() != 1 {
        return None;
    }
    let obj = fields.get("request")?.as_object()?;
    if obj.len() != 1 {
        return None;
    }
    let id = obj.get("id")?.as_str()?;
    let len = utf16_len(id);
    if !(1..=100).contains(&len) {
        return None;
    }
    Some(id.to_string())
}

/// Strictly parses `{ request: { id, part, offset, digest? } }` matching `model3dHostBytesRequestSchema`.
pub fn parse_model3d_host_bytes_request(
    fields: &Map<String, Value>,
) -> Option<Model3dHostBytesRequest> {
    if fields.len() != 1 {
        return None;
    }
    let obj = fields.get("request")?.as_object()?;
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "id" | "part" | "offset" | "digest"))
    {
        return None;
    }
    let id = obj.get("id")?.as_str()?;
    if !(1..=100).contains(&utf16_len(id)) {
        return None;
    }
    let part = obj.get("part")?.as_str()?;
    if !matches!(part, "model" | "still" | "shape" | "usdz") {
        return None;
    }
    let offset = whole_number(obj.get("offset")?)?;
    if offset >= MODEL_3D_HOST_BYTES_MAX as u64 {
        return None;
    }
    let digest = match obj.get("digest") {
        None => None,
        Some(v) => {
            let s = v.as_str()?;
            if !is_digest(s) {
                return None;
            }
            Some(s.to_string())
        }
    };
    Some(Model3dHostBytesRequest {
        id: id.to_string(),
        part: part.to_string(),
        offset: offset as usize,
        digest,
    })
}

/// Strictly parses `{ request: { id, offset, digest? } }` matching `soundHostBytesRequestSchema`.
pub fn parse_sound_host_bytes_request(
    fields: &Map<String, Value>,
) -> Option<SoundHostBytesRequest> {
    if fields.len() != 1 {
        return None;
    }
    let obj = fields.get("request")?.as_object()?;
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "id" | "offset" | "digest"))
    {
        return None;
    }
    let id = obj.get("id")?.as_str()?;
    if !(1..=100).contains(&utf16_len(id)) {
        return None;
    }
    let offset = whole_number(obj.get("offset")?)?;
    if offset >= SOUND_BYTES_MAX as u64 {
        return None;
    }
    let digest = match obj.get("digest") {
        None => None,
        Some(v) => {
            let s = v.as_str()?;
            if !is_digest(s) {
                return None;
            }
            Some(s.to_string())
        }
    };
    Some(SoundHostBytesRequest {
        id: id.to_string(),
        offset: offset as usize,
        digest,
    })
}

/// Rounds US dollars up to whole cents matching `centsOf` (`src/main/plugins/spendingSync.ts:204-206`).
pub fn cents_of(dollars: f64) -> u64 {
    if !dollars.is_finite() || dollars <= 0.0 {
        return 0;
    }
    let cents = (dollars * 100.0 - 1e-6).ceil();
    if cents <= 0.0 {
        0
    } else if cents >= SPENDING_CREDITS_MAX as f64 {
        SPENDING_CREDITS_MAX
    } else {
        cents as u64
    }
}

// ---------------------------------------------------------------------------
// File format validation: GLB, USDZ, MP3, and containment-checked reads
// ---------------------------------------------------------------------------

fn read_u32_le(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice: [u8; 4] = bytes.get(offset..offset + 4)?.try_into().ok()?;
    Some(u32::from_le_bytes(slice))
}

fn read_u16_le(bytes: &[u8], offset: usize) -> Option<u16> {
    let slice: [u8; 2] = bytes.get(offset..offset + 2)?.try_into().ok()?;
    Some(u16::from_le_bytes(slice))
}

/// Validates a standalone binary glTF 2.0 (GLB) file matching `glbProblem` (`src/main/tools/meshy/glb.ts`).
pub fn glb_problem(bytes: &[u8]) -> Option<&'static str> {
    check_glb(bytes).err()
}

fn check_glb(bytes: &[u8]) -> Result<(), &'static str> {
    const MAGIC: u32 = 0x4654_6c67;
    const JSON_CHUNK: u32 = 0x4e4f_534a;
    const HEADER_BYTES: usize = 12;
    const CHUNK_HEADER_BYTES: usize = 8;

    if bytes.len() < HEADER_BYTES {
        return Err(if bytes.len() >= 4 && read_u32_le(bytes, 0) == Some(MAGIC) {
            "truncated"
        } else {
            "not-glb"
        });
    }
    if read_u32_le(bytes, 0) != Some(MAGIC) || read_u32_le(bytes, 4) != Some(2) {
        return Err("not-glb");
    }
    let length = read_u32_le(bytes, 8).ok_or("truncated")? as usize;
    if length > bytes.len() {
        return Err("truncated");
    }
    if length < HEADER_BYTES + CHUNK_HEADER_BYTES {
        return Err("not-glb");
    }
    let mut offset = HEADER_BYTES;
    let mut json_val: Option<Value> = None;
    let mut first = true;
    while offset < length {
        if offset
            .checked_add(CHUNK_HEADER_BYTES)
            .is_none_or(|x| x > length)
        {
            return Err("truncated");
        }
        let chunk_len = read_u32_le(bytes, offset).ok_or("truncated")? as usize;
        let chunk_type = read_u32_le(bytes, offset + 4).ok_or("truncated")?;
        let start = offset.checked_add(CHUNK_HEADER_BYTES).ok_or("truncated")?;
        let end = start.checked_add(chunk_len).ok_or("truncated")?;
        if end > length {
            return Err("truncated");
        }
        if first {
            if chunk_type != JSON_CHUNK {
                return Err("not-glb");
            }
            let text = std::str::from_utf8(&bytes[start..end]).map_err(|_| "not-glb")?;
            let val: Value = serde_json::from_str(text).map_err(|_| "not-glb")?;
            json_val = Some(val);
            first = false;
        } else if chunk_type == JSON_CHUNK {
            return Err("not-glb");
        }
        offset = end;
    }
    let Some(Value::Object(obj)) = json_val else {
        return Err("not-glb");
    };
    for list in ["buffers", "images"] {
        let Some(entries) = obj.get(list) else {
            continue;
        };
        let Some(arr) = entries.as_array() else {
            return Err("not-glb");
        };
        for entry in arr {
            let Some(eobj) = entry.as_object() else {
                return Err("external");
            };
            if eobj.contains_key("uri") {
                return Err("external");
            }
        }
    }
    Ok(())
}

/// Validates a whole uncompressed USDZ archive matching `usdzProblem` (`src/main/tools/meshy/usdz.ts`).
pub fn usdz_problem(bytes: &[u8]) -> Option<&'static str> {
    check_usdz(bytes).err()
}

fn check_usdz(bytes: &[u8]) -> Result<(), &'static str> {
    const LOCAL_FILE: u32 = 0x0403_4b50;
    const DIRECTORY_ENTRY: u32 = 0x0201_4b50;
    const END_OF_DIRECTORY: u32 = 0x0605_4b50;
    const LOCAL_HEADER_BYTES: usize = 30;
    const ENTRY_BYTES: usize = 46;
    const END_BYTES: usize = 22;
    const COMMENT_MAX: usize = 0xffff;
    const STORED: u16 = 0;
    const ZIP64: u32 = 0xffff_ffff;

    if bytes.len() < LOCAL_HEADER_BYTES + END_BYTES || read_u32_le(bytes, 0) != Some(LOCAL_FILE) {
        return Err("not-usdz");
    }
    let earliest = bytes.len().saturating_sub(END_BYTES + COMMENT_MAX);
    let mut end_pos = None;
    let mut at = bytes.len() - END_BYTES;
    loop {
        if read_u32_le(bytes, at) == Some(END_OF_DIRECTORY)
            && read_u16_le(bytes, at + 20)
                .and_then(|c| at.checked_add(END_BYTES)?.checked_add(c as usize))
                == Some(bytes.len())
        {
            end_pos = Some(at);
            break;
        }
        if at == earliest {
            break;
        }
        at -= 1;
    }
    let end = end_pos.ok_or("truncated")?;
    let count = read_u16_le(bytes, end + 10).ok_or("truncated")? as usize;
    let size = read_u32_le(bytes, end + 12).ok_or("truncated")?;
    let start = read_u32_le(bytes, end + 16).ok_or("truncated")?;
    if count == 0 || size == ZIP64 || start == ZIP64 {
        return Err("not-usdz");
    }
    let start = start as usize;
    let size = size as usize;
    if start.checked_add(size) != Some(end) {
        return Err("truncated");
    }
    let mut cur = start;
    let mut has_first = false;
    for _ in 0..count {
        if cur.checked_add(ENTRY_BYTES).is_none_or(|x| x > end)
            || read_u32_le(bytes, cur) != Some(DIRECTORY_ENTRY)
        {
            return Err("truncated");
        }
        let method = read_u16_le(bytes, cur + 10).ok_or("truncated")?;
        let stored = read_u32_le(bytes, cur + 20).ok_or("truncated")?;
        let name_len = read_u16_le(bytes, cur + 28).ok_or("truncated")? as usize;
        let extra_len = read_u16_le(bytes, cur + 30).ok_or("truncated")? as usize;
        let comment_len = read_u16_le(bytes, cur + 32).ok_or("truncated")? as usize;
        let local = read_u32_le(bytes, cur + 42).ok_or("truncated")?;
        if method != STORED || stored == ZIP64 || local == ZIP64 || name_len == 0 {
            return Err("not-usdz");
        }
        let local_pos = local as usize;
        let stored_len = stored as usize;
        if local_pos
            .checked_add(LOCAL_HEADER_BYTES)
            .is_none_or(|x| x > start)
            || read_u32_le(bytes, local_pos) != Some(LOCAL_FILE)
        {
            return Err("truncated");
        }
        if read_u16_le(bytes, local_pos + 8) != Some(STORED) {
            return Err("not-usdz");
        }
        let l_name_len = read_u16_le(bytes, local_pos + 26).ok_or("truncated")? as usize;
        let l_extra_len = read_u16_le(bytes, local_pos + 28).ok_or("truncated")? as usize;
        let data_end = local_pos
            .checked_add(LOCAL_HEADER_BYTES)
            .and_then(|x| x.checked_add(l_name_len))
            .and_then(|x| x.checked_add(l_extra_len))
            .and_then(|x| x.checked_add(stored_len))
            .ok_or("truncated")?;
        if data_end > start {
            return Err("truncated");
        }
        let name_start = cur.checked_add(ENTRY_BYTES).ok_or("truncated")?;
        let name_end = name_start.checked_add(name_len).ok_or("truncated")?;
        if name_end > end {
            return Err("truncated");
        }
        if local_pos == 0 {
            has_first = true;
            let name_lower = String::from_utf8_lossy(&bytes[name_start..name_end]).to_ascii_lowercase();
            let valid_layer = name_lower.ends_with(".usd")
                || name_lower.ends_with(".usda")
                || name_lower.ends_with(".usdc");
            if !valid_layer {
                return Err("not-usdz");
            }
        }
        cur = name_end
            .checked_add(extra_len)
            .and_then(|x| x.checked_add(comment_len))
            .ok_or("truncated")?;
    }
    if cur != end {
        return Err("truncated");
    }
    if has_first {
        Ok(())
    } else {
        Err("not-usdz")
    }
}

/// Checks for an MPEG Audio Layer III frame header (optionally after an ID3v2 tag),
/// matching `looksLikeMp3` (`src/main/tools/elevenlabs/view.ts:102-122`).
pub fn looks_like_mp3(bytes: &[u8]) -> bool {
    let mut at = 0usize;
    if bytes.len() >= 10 && bytes[0] == 0x49 && bytes[1] == 0x44 && bytes[2] == 0x33 {
        let version = bytes[3];
        let size = [bytes[6], bytes[7], bytes[8], bytes[9]];
        if !(2..=4).contains(&version) || size.iter().any(|&b| b >= 0x80) {
            return false;
        }
        let tag_size = ((size[0] as usize) << 21)
            | ((size[1] as usize) << 14)
            | ((size[2] as usize) << 7)
            | (size[3] as usize);
        let footer = if (bytes[5] & 0x10) != 0 { 10 } else { 0 };
        at = 10 + tag_size + footer;
    }
    if bytes.len() < at.saturating_add(4) {
        return false;
    }
    let (b0, b1, b2) = (bytes[at], bytes[at + 1], bytes[at + 2]);
    if b0 != 0xff || (b1 & 0xe0) != 0xe0 {
        return false;
    }
    let version = (b1 >> 3) & 0x03;
    let layer = (b1 >> 1) & 0x03;
    let bitrate = (b2 >> 4) & 0x0f;
    let rate = (b2 >> 2) & 0x03;
    version != 0x01 && layer == 0x01 && bitrate != 0x00 && bitrate != 0x0f && rate != 0x03
}

/// Checks whether canonical path `inner` is equal to or inside canonical path `outer`.
fn is_inside(outer: &Path, inner: &Path) -> bool {
    inner.starts_with(outer)
}

fn real_folder(root: &Path, folder: &str) -> Option<(PathBuf, PathBuf)> {
    let real_root = fs::canonicalize(root).ok()?;
    let real_folder = fs::canonicalize(folder).ok()?;
    is_inside(&real_root, &real_folder).then_some((real_root, real_folder))
}

fn model_file_path(root: &Path, folder: &str, files: &[String], name: &str) -> Option<PathBuf> {
    if !files.iter().any(|f| f == name) {
        return None;
    }
    let (_, real_dir) = real_folder(root, folder)?;
    let real_file = fs::canonicalize(real_dir.join(name)).ok()?;
    if !is_inside(&real_dir, &real_file) {
        return None;
    }
    let meta = fs::metadata(&real_file).ok()?;
    meta.is_file().then_some(real_file)
}

fn model_file_sizes(root: &str, folder: &str, files: &[String]) -> HashMap<String, u64> {
    let mut out = HashMap::new();
    let Some((_, real_dir)) = real_folder(Path::new(root), folder) else {
        return out;
    };
    for name in files {
        let joined = real_dir.join(name);
        if let Ok(real_file) = fs::canonicalize(&joined) {
            if is_inside(&real_dir, &real_file) {
                if let Ok(meta) = fs::metadata(&real_file) {
                    if meta.is_file() {
                        out.insert(name.clone(), meta.len());
                    }
                }
            }
        }
    }
    out
}

fn read_checked_model_file(
    root: &Path,
    folder: &str,
    files: &[String],
    name: &str,
    max_bytes: usize,
) -> Option<Vec<u8>> {
    if !files.iter().any(|f| f == name) {
        return None;
    }
    let (_, real_dir) = real_folder(root, folder)?;
    let named = real_dir.join(name);
    let real = fs::canonicalize(&named).ok()?;
    if !is_inside(&real_dir, &real) {
        return None;
    }
    let mut file = File::open(&real).ok()?;
    let info = file.metadata().ok()?;
    if !info.is_file() || info.len() == 0 || info.len() > max_bytes as u64 {
        return None;
    }
    let expected = info.len() as usize;
    let mut bytes = Vec::with_capacity(expected);
    (&mut file)
        .take((expected as u64).saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() != expected {
        return None;
    }
    // Re-verify path containment and file identity after read (`src/main/tools/meshy/files.ts:53-57`).
    let after = fs::canonicalize(&named).ok()?;
    let (after_root, after_dir) = real_folder(root, folder)?;
    if after != real || after_dir != real_dir || !is_inside(&after_root, &real) {
        return None;
    }
    let now = fs::metadata(&real).ok()?;
    if !now.is_file() || now.len() != info.len() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if now.dev() != info.dev() || now.ino() != info.ino() {
            return None;
        }
    }
    #[cfg(not(unix))]
    {
        if now.modified().ok() != info.modified().ok() {
            return None;
        }
    }
    Some(bytes)
}

fn strip_windows_verbatim(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(s) = path.to_str() {
            if let Some(stripped) = s.strip_prefix(r"\\?\") {
                return PathBuf::from(stripped);
            }
        }
    }
    path.to_path_buf()
}

/// Resolves `path` through symlinks and Windows 8.3 short names even when trailing directory
/// segments no longer exist on disk (e.g. a deleted `models` folder under macOS `/var` ->
/// `/private/var` or Windows `RUNNER~1` -> `runneradmin`).
fn resolve_path_preserving_missing_tail(path: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(path) {
        return strip_windows_verbatim(&canon);
    }
    let mut tail = Vec::new();
    let mut cur = path;
    while let Some(name) = cur.file_name() {
        tail.push(name.to_os_string());
        let Some(parent) = cur.parent() else {
            break;
        };
        if let Ok(canon_parent) = fs::canonicalize(parent) {
            let mut resolved = strip_windows_verbatim(&canon_parent);
            for seg in tail.into_iter().rev() {
                resolved.push(seg);
            }
            return resolved;
        }
        cur = parent;
    }
    strip_windows_verbatim(path)
}

fn relative_folder_for_view(root: &str, folder: &str) -> String {
    let real_root = resolve_path_preserving_missing_tail(Path::new(root));
    let real_folder = resolve_path_preserving_missing_tail(Path::new(folder));
    let Ok(rel) = real_folder.strip_prefix(&real_root) else {
        return String::new();
    };
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => parts.push(seg.to_string_lossy().into_owned()),
            Component::CurDir => {}
            _ => return String::new(),
        }
    }
    parts.join("/")
}

fn build_model_view(model: &ModelRecord) -> Value {
    let sizes = if !model.files.is_empty() && model.state != "making" {
        model_file_sizes(&model.root, &model.folder, &model.files)
    } else {
        HashMap::new()
    };
    let folder = relative_folder_for_view(&model.root, &model.folder);
    let source = match model.source {
        ModelSource::Words { .. } => "words",
        ModelSource::Photo { .. } => "photo",
    };
    let files: Vec<Value> = model
        .files
        .iter()
        .map(|name| {
            if let Some(&bytes) = sizes.get(name) {
                json!({ "name": name, "bytes": bytes })
            } else {
                json!({ "name": name })
            }
        })
        .collect();
    let mut obj = Map::new();
    obj.insert("id".into(), json!(model.id));
    obj.insert("name".into(), json!(model.name));
    obj.insert("source".into(), json!(source));
    obj.insert("state".into(), json!(model.state));
    obj.insert("credits".into(), json!(model.credits));
    obj.insert("folder".into(), json!(folder));
    obj.insert("files".into(), Value::Array(files));
    if let Some(ref still) = model.still {
        obj.insert("still".into(), json!(still));
    }
    if model.state == "making" {
        if let Some(ref stage) = model.stage {
            obj.insert("stage".into(), json!(stage));
        }
    }
    if let Some(ref failure) = model.failure {
        obj.insert("failure".into(), json!(failure));
    }
    Value::Object(obj)
}

fn build_sound_view(sound: &SoundRecord, thread_root: Option<&Path>) -> Value {
    let file_info = if sound.state == "made" {
        if let (Some(root), Some(file_name)) = (thread_root, sound.file_name.as_deref()) {
            let files = [file_name.to_string()];
            model_file_path(root, &sound.folder, &files, file_name).and_then(|path| {
                let meta = fs::metadata(&path).ok()?;
                let mtime = meta.modified().ok()?;
                let dt: DateTime<Utc> = mtime.into();
                Some((
                    meta.len(),
                    dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                ))
            })
        } else {
            None
        }
    } else {
        None
    };

    let mut obj = Map::new();
    obj.insert("id".into(), json!(sound.id));
    obj.insert("name".into(), json!(sound.name));
    obj.insert("kind".into(), json!(sound.kind));
    obj.insert("state".into(), json!(sound.state));
    obj.insert("cost".into(), json!(sound.cost));
    if let Some(ref failure) = sound.failure {
        if !failure.is_empty() {
            obj.insert("failure".into(), json!(failure));
        }
    }
    if let Some(ref voice) = sound.voice {
        if !voice.is_empty() {
            obj.insert("voice".into(), json!(voice));
        }
    }
    if let Some(ref words) = sound.words {
        obj.insert("words".into(), json!(words));
    }
    if sound.state == "made" {
        if let Some(ref file_name) = sound.file_name {
            if !file_name.is_empty() {
                obj.insert("fileName".into(), json!(file_name));
            }
        }
    }
    if let Some((bytes, made_at)) = file_info {
        obj.insert("bytes".into(), json!(bytes));
        obj.insert("madeAt".into(), json!(made_at));
    }
    Value::Object(obj)
}

// ---------------------------------------------------------------------------
// Senders store (`plugin-account-copy-senders.json` v1)
// ---------------------------------------------------------------------------

fn write_atomic_private_json(path: &Path, value: &Value) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let body = serde_json::to_string(value).map_err(std::io::Error::other)?;
    let tmp = path.with_extension(format!("json.tmp-{}", Uuid::new_v4()));
    let write_res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(body.as_bytes())?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

fn read_senders(path: &Path) -> Result<BTreeMap<String, String>, String> {
    let text = match fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(e) => return Err(format!("Could not read senders: {e}")),
    };
    let val: Value =
        serde_json::from_str(&text).map_err(|_| "Senders file unreadable.".to_string())?;
    let obj = val
        .as_object()
        .ok_or_else(|| "Senders file unreadable.".to_string())?;
    if obj.len() != 2 || obj.get("version").and_then(Value::as_u64) != Some(1) {
        return Err("Senders file unreadable.".to_string());
    }
    let raw_senders = obj
        .get("senders")
        .and_then(Value::as_object)
        .ok_or_else(|| "Senders file unreadable.".to_string())?;
    let mut out = BTreeMap::new();
    for (k, v) in raw_senders {
        if !is_hyphenated_uuid(k) {
            return Err("Senders file unreadable.".to_string());
        }
        let Some(client_id) = v.as_str() else {
            return Err("Senders file unreadable.".to_string());
        };
        let len = utf16_len(client_id);
        if !(1..=DESKTOP_CLIENT_ID_MAX).contains(&len) {
            return Err("Senders file unreadable.".to_string());
        }
        out.insert(k.clone(), client_id.to_string());
    }
    Ok(out)
}

fn write_senders(path: &Path, senders: &BTreeMap<String, String>) -> Result<(), String> {
    write_atomic_private_json(path, &json!({ "version": 1, "senders": senders }))
        .map_err(|e| format!("Could not write senders: {e}"))
}

// ---------------------------------------------------------------------------
// Per-client held bytes caches (60 s TTL)
// ---------------------------------------------------------------------------

struct HeldModelBytes {
    id: String,
    part: String,
    digest: String,
    bytes: Vec<u8>,
    expires_at: Instant,
}

struct HeldSoundBytes {
    id: String,
    digest: String,
    bytes: Vec<u8>,
    expires_at: Instant,
}

struct SpendingSession {
    session: String,
    revision: u64,
}

impl SpendingSession {
    fn new() -> Self {
        Self {
            session: Uuid::new_v4().to_string(),
            revision: 0,
        }
    }

    fn next_revision(&mut self) -> u64 {
        self.revision = self.revision.saturating_add(1);
        self.revision
    }
}

struct HostPluginsInner {
    senders_path: PathBuf,
    accounts: PluginAccountsStore,
    mail_grants: MailGrantsStore,
    models: ModelRecordsStore,
    sounds: SoundRecordsStore,
    meshy_spending: HeardSpendingStore,
    meshy_revisions: SpendingSession,
    elevenlabs_spending: HeardSpendingStore,
    elevenlabs_revisions: SpendingSession,
    held_model_bytes: HashMap<String, HeldModelBytes>,
    held_sound_bytes: HashMap<String, HeldSoundBytes>,
    last_month: String,
}

/// Host-side plugins manager backing all `plugin-*` WebSocket operations and lifecycle sweeps.
pub struct HostPlugins {
    data_directory: PathBuf,
    inner: Mutex<HostPluginsInner>,
    credentials: Arc<Mutex<HostCredentials>>,
    events_tx: broadcast::Sender<HostPluginEvent>,
    github_inflight: tokio::sync::Mutex<Option<watch::Receiver<Option<GitHubSignIn>>>>,
}

impl HostPlugins {
    pub fn new(directory: &Path, credentials: Arc<Mutex<HostCredentials>>) -> Self {
        let abs = if directory.is_absolute() {
            directory.to_path_buf()
        } else {
            std::env::current_dir()
                .map(|cwd| cwd.join(directory))
                .unwrap_or_else(|_| directory.to_path_buf())
        };
        let (events_tx, _) = broadcast::channel(128);
        Self {
            data_directory: abs.clone(),
            inner: Mutex::new(HostPluginsInner {
                senders_path: abs.join(SENDERS_FILE),
                accounts: PluginAccountsStore::new(&abs),
                mail_grants: MailGrantsStore::new(&abs),
                models: ModelRecordsStore::new(&abs),
                sounds: SoundRecordsStore::new(&abs),
                meshy_spending: HeardSpendingStore::new(abs.join("plugin-meshy-spending.json")),
                meshy_revisions: SpendingSession::new(),
                elevenlabs_spending: HeardSpendingStore::new(
                    abs.join("plugin-elevenlabs-spending.json"),
                ),
                elevenlabs_revisions: SpendingSession::new(),
                held_model_bytes: HashMap::new(),
                held_sound_bytes: HashMap::new(),
                last_month: current_local_month(),
            }),
            credentials,
            events_tx,
            github_inflight: tokio::sync::Mutex::new(None),
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<HostPluginEvent> {
        self.events_tx.subscribe()
    }

    /// Startup sweep matching `src/host/index.ts:247-249` + `hostPlugins.start()`:
    /// drops copies whose sender is no longer paired, forgets mail grants of gone copies,
    /// settles any sounds cut off mid-make, and applies `historyEnabled` privacy settings.
    pub fn start<F>(&self, paired: F)
    where
        F: Fn(&str) -> bool,
    {
        let _ = self.forget_unpaired(&paired);
        self.forget_grants_of_gone();
        let history = crate::attachment_previews::history_enabled(&self.data_directory);
        let mut inner = self.inner.lock().unwrap();
        let _ = inner.models.set_history_enabled(history);
        let _ = inner.sounds.settle_unfinished();
        let _ = inner.sounds.set_history_enabled(history);
    }

    /// Removes every copy and secret that no paired desktop sent (`forgetUnpaired`).
    pub fn forget_unpaired<F>(&self, paired: F) -> Result<(), String>
    where
        F: Fn(&str) -> bool,
    {
        let mut inner = self.inner.lock().unwrap();
        let mut creds = self.credentials.lock().unwrap();
        let senders = read_senders(&inner.senders_path)?;
        let held = inner.accounts.load(|slot| creds.has(slot))?;
        let mut gone: Vec<String> = Vec::new();
        for acc in &held {
            if let Some(sender) = senders.get(&acc.id) {
                if paired(sender) {
                    continue;
                }
            }
            let res = inner.accounts.remove_with_credentials(&acc.id, &mut creds);
            if matches!(res, PluginAccountResult::Ok { .. })
                || matches!(res, PluginAccountResult::Err { ref problem, .. } if problem == "gone")
            {
                gone.push(acc.id.clone());
                inner.mail_grants.forget_account(&acc.id);
            }
        }
        for (id, sender) in &senders {
            if !paired(sender) && !held.iter().any(|a| &a.id == id) {
                gone.push(id.clone());
            }
        }
        if !gone.is_empty() {
            let mut next = senders;
            for id in &gone {
                next.remove(id);
            }
            write_senders(&inner.senders_path, &next)?;
        }
        Ok(())
    }

    /// Removes mail grants whose copy is no longer held (`forgetGrantsOfGone`).
    pub fn forget_grants_of_gone(&self) {
        let mut inner = self.inner.lock().unwrap();
        let creds = self.credentials.lock().unwrap();
        let Ok(held) = inner.accounts.load(|slot| creds.has(slot)) else {
            return;
        };
        let held_ids: HashSet<String> = held.into_iter().map(|a| a.id).collect();
        let grant_accounts: HashSet<String> = inner
            .mail_grants
            .list()
            .into_iter()
            .map(|g| g.account_id)
            .collect();
        for account_id in grant_accounts {
            if !held_ids.contains(&account_id) {
                inner.mail_grants.forget_account(&account_id);
            }
        }
    }

    /// Drops expired per-client held model/sound byte caches without waiting for another request
    /// (matching Node's 60 s `HELD_BYTES_MS` timer).
    pub fn sweep_expired_held_bytes(&self) {
        let now = Instant::now();
        let mut inner = self.inner.lock().unwrap();
        inner.held_model_bytes.retain(|_, v| v.expires_at > now);
        inner.held_sound_bytes.retain(|_, v| v.expires_at > now);
    }

    /// Emits spending-changed news when the local calendar month turns (`everyMonthStart` parity).
    pub fn check_month_rollover(&self, month: &str) -> bool {
        let rolled = {
            let mut inner = self.inner.lock().unwrap();
            if inner.last_month != month {
                inner.last_month = month.to_string();
                true
            } else {
                false
            }
        };
        if rolled {
            let _ = self.events_tx.send(HostPluginEvent::MeshySpendingChanged);
            let _ = self
                .events_tx
                .send(HostPluginEvent::ElevenLabsSpendingChanged);
        }
        rolled
    }

    /// Periodic maintenance tick: sweeps expired held byte buffers and checks for month rollover.
    pub fn tick_maintenance(&self) {
        self.sweep_expired_held_bytes();
        let month = current_local_month();
        self.check_month_rollover(&month);
    }

    /// Deletes every copy, secret, and cached binary buffer held for a revoked desktop (`forgetDesktop`).
    pub fn forget_desktop(&self, client_id: &str) {
        let mut inner = self.inner.lock().unwrap();
        inner.held_model_bytes.remove(client_id);
        inner.held_sound_bytes.remove(client_id);
        let mut creds = self.credentials.lock().unwrap();
        let Ok(senders) = read_senders(&inner.senders_path) else {
            return;
        };
        let mut gone = Vec::new();
        for (id, sender) in &senders {
            if sender != client_id {
                continue;
            }
            let res = inner.accounts.remove_with_credentials(id, &mut creds);
            if matches!(res, PluginAccountResult::Ok { .. })
                || matches!(res, PluginAccountResult::Err { ref problem, .. } if problem == "gone")
            {
                gone.push(id.clone());
                inner.mail_grants.forget_account(id);
            }
        }
        if !gone.is_empty() {
            let mut next = senders;
            for id in &gone {
                next.remove(id);
            }
            let _ = write_senders(&inner.senders_path, &next);
        }
    }

    /// Drops plugin records for deleted threads, emitting `plugin-meshy-models` removal news.
    pub fn forget_threads(&self, thread_ids: &[String]) {
        if thread_ids.is_empty() {
            return;
        }
        let removed_models = {
            let mut inner = self.inner.lock().unwrap();
            inner.mail_grants.forget_threads(thread_ids);
            let _ = inner.sounds.forget_threads(thread_ids);
            inner
                .models
                .forget_threads(thread_ids)
                .unwrap_or_default()
        };
        if !removed_models.is_empty() {
            for chunk in removed_models.chunks(MODEL_3D_REMOVED_MAX) {
                let _ = self
                    .events_tx
                    .send(HostPluginEvent::MeshyModelsNews(json!({ "removed": chunk })));
            }
        }
    }

    /// Keeps an account copy sent by `client_id` (`plugin-account-copy`).
    /// Re-checks `paired(client_id)` while holding `inner` so a keep racing a revoke's
    /// `forget_desktop` never leaves a revoked desktop's copy or secret behind.
    pub fn keep_account_copy<F>(
        &self,
        copy: PluginAccountCopyRequest,
        client_id: &str,
        paired: F,
    ) -> Value
    where
        F: Fn(&str) -> bool,
    {
        let mut inner = self.inner.lock().unwrap();
        let mut creds = self.credentials.lock().unwrap();
        if !paired(client_id) {
            return json!({ "kept": false, "problem": "store" });
        }
        let Ok(senders) = read_senders(&inner.senders_path) else {
            return json!({ "kept": false, "problem": "store" });
        };
        let id = copy.account.id.clone();
        let prior_sender = senders.get(&id).cloned();
        let mut updated_senders = senders.clone();
        if prior_sender.is_none() {
            updated_senders.insert(id.clone(), client_id.to_string());
            if write_senders(&inner.senders_path, &updated_senders).is_err() {
                return json!({ "kept": false, "problem": "store" });
            }
        }
        let mine = |held: &PluginAccount| {
            senders.get(&held.id).map(String::as_str) == Some(client_id)
        };
        match inner.accounts.adopt(copy.account, &copy.secret, mine, &mut creds) {
            Ok(replaced) => {
                if let Some(replaced_id) = replaced {
                    inner.mail_grants.forget_account(&replaced_id);
                    updated_senders.insert(id, client_id.to_string());
                    updated_senders.remove(&replaced_id);
                    let _ = write_senders(&inner.senders_path, &updated_senders);
                }
                json!({ "kept": true, "keptAt": now_iso() })
            }
            Err(problem) => {
                if prior_sender.is_none() {
                    let _ = write_senders(&inner.senders_path, &senders);
                }
                json!({ "kept": false, "problem": problem })
            }
        }
    }

    /// Removes an account copy sent by `client_id` (`plugin-account-copy-remove`).
    pub fn remove_account_copy(&self, id: &str, client_id: &str) -> Result<Value, String> {
        let mut inner = self.inner.lock().unwrap();
        let mut creds = self.credentials.lock().unwrap();
        let senders = read_senders(&inner.senders_path)?;
        let accounts = inner.accounts.load(|slot| creds.has(slot))?;
        if !accounts.iter().any(|a| a.id == id) {
            return Ok(json!({ "removed": true }));
        }
        if senders.get(id).map(String::as_str) != Some(client_id) {
            return Ok(json!({ "removed": false }));
        }
        let res = inner.accounts.remove_with_credentials(id, &mut creds);
        if let PluginAccountResult::Err { ref problem, .. } = res {
            if problem != "gone" {
                return Err("PLUGIN_ACCOUNT_COPY_NOT_REMOVED".into());
            }
        }
        inner.mail_grants.forget_account(id);
        let mut next = senders;
        next.remove(id);
        let _ = write_senders(&inner.senders_path, &next);
        Ok(json!({ "removed": true }))
    }

    /// Lists account copies held for `client_id`, never secrets (`plugin-account-copies`).
    pub fn list_account_copies(&self, client_id: &str) -> Result<Value, String> {
        let mut inner = self.inner.lock().unwrap();
        let creds = self.credentials.lock().unwrap();
        let senders = read_senders(&inner.senders_path)?;
        let accounts = inner.accounts.load(|slot| creds.has(slot))?;
        let listed: Vec<Value> = accounts
            .into_iter()
            .filter(|a| senders.get(&a.id).map(String::as_str) == Some(client_id))
            .map(|a| {
                let mut obj = Map::new();
                obj.insert("id".into(), json!(a.id));
                obj.insert("plugin".into(), json!(a.plugin));
                obj.insert("savedAt".into(), json!(a.saved_at));
                obj.insert("name".into(), json!(a.name));
                obj.insert("signedInAs".into(), json!(a.signed_in_as));
                obj.insert("on".into(), json!(a.on));
                obj.insert("projects".into(), json!(a.projects));
                if let Some(sp) = a.spending {
                    obj.insert(
                        "spending".into(),
                        json!({ "askBefore": sp.ask_before, "monthlyLimit": sp.monthly_limit }),
                    );
                }
                Value::Object(obj)
            })
            .collect();
        Ok(Value::Array(listed))
    }

    /// Shares monthly Meshy spending with `client_id` (`plugin-meshy-spending`).
    /// Re-checks `paired(client_id)` under `inner` so a revoked desktop writes nothing.
    pub fn share_meshy_spending<F>(
        &self,
        reports: &[SpendingReport],
        client_id: &str,
        paired: F,
    ) -> Result<Value, String>
    where
        F: Fn(&str) -> bool,
    {
        let mut inner = self.inner.lock().unwrap();
        let creds = self.credentials.lock().unwrap();
        if !paired(client_id) {
            return Err("UNPAIRED".into());
        }
        let senders = read_senders(&inner.senders_path)?;
        let mine: Vec<SpendingReport> = reports
            .iter()
            .filter(|r| senders.get(&r.account_id).map(String::as_str) == Some(client_id))
            .cloned()
            .collect();
        inner.meshy_spending.hear(client_id, &mine)?;
        let month = current_local_month();
        let own = inner.models.month_credits_checked(&month)?;
        let accounts = inner.accounts.load(|slot| creds.has(slot))?;
        let revision = inner.meshy_revisions.next_revision();
        let session = inner.meshy_revisions.session.clone();
        let out: Vec<SpendingReport> = accounts
            .into_iter()
            .filter(|a| {
                a.plugin == "meshy"
                    && senders.get(&a.id).map(String::as_str) == Some(client_id)
            })
            .map(|a| SpendingReport {
                credits: own.get(&a.id).copied().unwrap_or(0).min(SPENDING_CREDITS_MAX),
                account_id: a.id,
                month: month.clone(),
                session: session.clone(),
                revision,
            })
            .collect();
        serde_json::to_value(out).map_err(|e| e.to_string())
    }

    /// Computes this host's own monthly Meshy spending report for `client_id` (for push events).
    pub fn own_meshy_spending(&self, client_id: &str) -> Result<Value, String> {
        let mut inner = self.inner.lock().unwrap();
        let creds = self.credentials.lock().unwrap();
        let senders = read_senders(&inner.senders_path)?;
        let month = current_local_month();
        let own = inner.models.month_credits_checked(&month)?;
        let accounts = inner.accounts.load(|slot| creds.has(slot))?;
        let revision = inner.meshy_revisions.next_revision();
        let session = inner.meshy_revisions.session.clone();
        let out: Vec<SpendingReport> = accounts
            .into_iter()
            .filter(|a| {
                a.plugin == "meshy"
                    && senders.get(&a.id).map(String::as_str) == Some(client_id)
            })
            .map(|a| SpendingReport {
                credits: own.get(&a.id).copied().unwrap_or(0).min(SPENDING_CREDITS_MAX),
                account_id: a.id,
                month: month.clone(),
                session: session.clone(),
                revision,
            })
            .collect();
        serde_json::to_value(out).map_err(|e| e.to_string())
    }

    /// Shares monthly ElevenLabs spending (in whole US cents) with `client_id` (`plugin-elevenlabs-spending`).
    /// Re-checks `paired(client_id)` under `inner` so a revoked desktop writes nothing.
    pub fn share_elevenlabs_spending<F>(
        &self,
        reports: &[SpendingReport],
        client_id: &str,
        paired: F,
    ) -> Result<Value, String>
    where
        F: Fn(&str) -> bool,
    {
        let mut inner = self.inner.lock().unwrap();
        let creds = self.credentials.lock().unwrap();
        if !paired(client_id) {
            return Err("UNPAIRED".into());
        }
        let senders = read_senders(&inner.senders_path)?;
        let mine: Vec<SpendingReport> = reports
            .iter()
            .filter(|r| senders.get(&r.account_id).map(String::as_str) == Some(client_id))
            .cloned()
            .collect();
        inner.elevenlabs_spending.hear(client_id, &mine)?;
        let month = current_local_month();
        let own_dollars = inner.sounds.month_spent_checked(&month)?;
        let accounts = inner.accounts.load(|slot| creds.has(slot))?;
        let revision = inner.elevenlabs_revisions.next_revision();
        let session = inner.elevenlabs_revisions.session.clone();
        let out: Vec<SpendingReport> = accounts
            .into_iter()
            .filter(|a| {
                a.plugin == "elevenlabs"
                    && senders.get(&a.id).map(String::as_str) == Some(client_id)
            })
            .map(|a| SpendingReport {
                credits: own_dollars.get(&a.id).copied().map(cents_of).unwrap_or(0),
                account_id: a.id,
                month: month.clone(),
                session: session.clone(),
                revision,
            })
            .collect();
        serde_json::to_value(out).map_err(|e| e.to_string())
    }

    /// Computes this host's own monthly ElevenLabs spending report for `client_id` (for push events).
    pub fn own_elevenlabs_spending(&self, client_id: &str) -> Result<Value, String> {
        let mut inner = self.inner.lock().unwrap();
        let creds = self.credentials.lock().unwrap();
        let senders = read_senders(&inner.senders_path)?;
        let month = current_local_month();
        let own_dollars = inner.sounds.month_spent_checked(&month)?;
        let accounts = inner.accounts.load(|slot| creds.has(slot))?;
        let revision = inner.elevenlabs_revisions.next_revision();
        let session = inner.elevenlabs_revisions.session.clone();
        let out: Vec<SpendingReport> = accounts
            .into_iter()
            .filter(|a| {
                a.plugin == "elevenlabs"
                    && senders.get(&a.id).map(String::as_str) == Some(client_id)
            })
            .map(|a| SpendingReport {
                credits: own_dollars.get(&a.id).copied().map(cents_of).unwrap_or(0),
                account_id: a.id,
                month: month.clone(),
                session: session.clone(),
                revision,
            })
            .collect();
        serde_json::to_value(out).map_err(|e| e.to_string())
    }

    /// Lists 3D models (`state == "making" | "done"`), newest first (`plugin-meshy-models`).
    pub fn list_models(&self, thread_id: Option<&str>) -> Result<Value, String> {
        let (models, account_names) = {
            let mut inner = self.inner.lock().unwrap();
            let creds = self.credentials.lock().unwrap();
            let all = inner.models.list_records()?;
            let names: HashMap<String, String> = inner
                .accounts
                .load(|slot| creds.has(slot))
                .unwrap_or_default()
                .into_iter()
                .filter(|a| a.plugin == "meshy")
                .map(|a| (a.id, a.name))
                .collect();
            (all, names)
        };
        let mut listed: Vec<(i64, Value)> = models
            .into_iter()
            .filter(|m| {
                (m.state == "making" || m.state == "done")
                    && thread_id.is_none_or(|tid| m.thread_id == tid)
            })
            .map(|m| {
                let ts = DateTime::parse_from_rfc3339(&m.asked_at)
                    .map(|dt| dt.timestamp_millis())
                    .unwrap_or(0);
                let mut view = build_model_view(&m);
                if let Some(obj) = view.as_object_mut() {
                    obj.insert("threadId".into(), json!(m.thread_id));
                    obj.insert(
                        "account".into(),
                        json!(account_names.get(&m.account_id).cloned().unwrap_or_default()),
                    );
                    obj.insert("askedAt".into(), json!(m.asked_at));
                    match &m.source {
                        ModelSource::Words { words: Some(w), .. } => {
                            obj.insert("words".into(), json!(w));
                        }
                        ModelSource::Photo { file_name, .. } => {
                            obj.insert("photo".into(), json!(file_name));
                        }
                        _ => {}
                    }
                }
                (ts, view)
            })
            .collect();
        listed.sort_by_key(|a| std::cmp::Reverse(a.0));
        Ok(Value::Array(listed.into_iter().map(|(_, v)| v).collect()))
    }

    /// Reads one 3D model's view by ID (`plugin-meshy-model`).
    pub fn model_view(&self, id: &str) -> Result<Value, String> {
        let record = {
            let mut inner = self.inner.lock().unwrap();
            inner.models.record(id)?
        };
        Ok(match record {
            Some(m) => build_model_view(&m),
            None => Value::Null,
        })
    }

    /// Removes the record of a finished 3D model whose files are all gone (`plugin-meshy-model-remove`).
    pub fn remove_gone_model(&self, id: &str) -> Result<Value, String> {
        let record = {
            let mut inner = self.inner.lock().unwrap();
            inner.models.record(id)?
        };
        let Some(model) = record else {
            return Ok(json!("no-record"));
        };
        if model.state != "done" {
            return Ok(json!("changed"));
        }
        if !model_file_sizes(&model.root, &model.folder, &model.files).is_empty() {
            return Ok(json!("files-there"));
        }
        let expected_files = model.files.join("\n");
        let removed = {
            let mut inner = self.inner.lock().unwrap();
            inner.models.remove_matching(id, |held| {
                held.state == "done" && held.files.join("\n") == expected_files
            })?
        };
        if removed {
            let _ = self
                .events_tx
                .send(HostPluginEvent::MeshyModelsNews(json!({ "removed": [id] })));
            return Ok(json!("removed"));
        }
        let still_there = {
            let mut inner = self.inner.lock().unwrap();
            inner.models.record(id)?.is_some()
        };
        Ok(json!(if still_there { "changed" } else { "no-record" }))
    }

    /// Reads one part of a 3D model's checked bytes (`plugin-meshy-model-bytes`).
    pub fn model_bytes(
        &self,
        request: &Model3dHostBytesRequest,
        client_id: &str,
    ) -> Result<Value, String> {
        let now = Instant::now();
        {
            let mut inner = self.inner.lock().unwrap();
            inner.held_model_bytes.retain(|_, v| v.expires_at > now);
            if request.offset > 0 {
                if let Some(kept) = inner.held_model_bytes.get(client_id) {
                    if kept.id == request.id
                        && kept.part == request.part
                        && request.digest.as_deref() == Some(kept.digest.as_str())
                    {
                        if request.offset >= kept.bytes.len() {
                            inner.held_model_bytes.remove(client_id);
                            return Ok(Value::Null);
                        }
                        let end = (request.offset + MODEL_3D_HOST_PART_BYTES).min(kept.bytes.len());
                        let out = json!({
                            "data": STANDARD.encode(&kept.bytes[request.offset..end]),
                            "total": kept.bytes.len(),
                            "digest": kept.digest,
                        });
                        if end == kept.bytes.len() {
                            inner.held_model_bytes.remove(client_id);
                        }
                        return Ok(out);
                    }
                }
            }
            inner.held_model_bytes.remove(client_id);
        }

        if request.part == "shape" {
            return Ok(Value::Null);
        }
        let record = {
            let mut inner = self.inner.lock().unwrap();
            inner.models.record(&request.id)?
        };
        let Some(model) = record else {
            return Ok(Value::Null);
        };
        if model.state != "done" {
            return Ok(Value::Null);
        }
        let bytes = match request.part.as_str() {
            "still" => {
                let Some(ref still) = model.still else {
                    return Ok(Value::Null);
                };
                let mime = match still.rsplit('.').next().map(str::to_ascii_lowercase).as_deref() {
                    Some("png") => "image/png",
                    Some("jpg" | "jpeg") => "image/jpeg",
                    Some("webp") => "image/webp",
                    _ => return Ok(Value::Null),
                };
                match read_checked_model_file(
                    Path::new(&model.root),
                    &model.folder,
                    &model.files,
                    still,
                    MODEL_3D_HOST_BYTES_MAX,
                ) {
                    Some(b) if has_raster_signature(mime, &b) => b,
                    _ => return Ok(Value::Null),
                }
            }
            "usdz" => {
                let Some(usdz) = model
                    .files
                    .iter()
                    .find(|n| n.to_ascii_lowercase().ends_with(".usdz"))
                else {
                    return Ok(Value::Null);
                };
                match read_checked_model_file(
                    Path::new(&model.root),
                    &model.folder,
                    &model.files,
                    usdz,
                    MODEL_3D_HOST_BYTES_MAX,
                ) {
                    Some(b) if usdz_problem(&b).is_none() => b,
                    _ => return Ok(Value::Null),
                }
            }
            "model" => {
                let Some(glb) = model
                    .files
                    .iter()
                    .find(|n| n.to_ascii_lowercase().ends_with(".glb"))
                else {
                    return Ok(Value::Null);
                };
                match read_checked_model_file(
                    Path::new(&model.root),
                    &model.folder,
                    &model.files,
                    glb,
                    MODEL_3D_HOST_BYTES_MAX,
                ) {
                    Some(b) if glb_problem(&b).is_none() => b,
                    _ => return Ok(Value::Null),
                }
            }
            _ => return Ok(Value::Null),
        };
        let digest = sha256_hex(&bytes);
        if request.offset > 0 && request.digest.as_deref() != Some(digest.as_str()) {
            return Ok(Value::Null);
        }
        if request.offset >= bytes.len() {
            return Ok(Value::Null);
        }
        let end = (request.offset + MODEL_3D_HOST_PART_BYTES).min(bytes.len());
        let out = json!({
            "data": STANDARD.encode(&bytes[request.offset..end]),
            "total": bytes.len(),
            "digest": digest,
        });
        if end < bytes.len() {
            let mut inner = self.inner.lock().unwrap();
            inner.held_model_bytes.insert(
                client_id.to_string(),
                HeldModelBytes {
                    id: request.id.clone(),
                    part: request.part.clone(),
                    digest,
                    bytes,
                    expires_at: Instant::now() + HELD_BYTES_TTL,
                },
            );
        }
        Ok(out)
    }

    /// Reads one sound's record (`plugin-elevenlabs-sound`).
    pub fn sound_record(&self, id: &str) -> Result<Option<SoundRecord>, String> {
        let mut inner = self.inner.lock().unwrap();
        inner.sounds.sound_checked(id)
    }

    /// Builds a sound view from a fetched record and its thread's working folder.
    pub fn sound_view_for_record(sound: &SoundRecord, thread_root: Option<&Path>) -> Value {
        build_sound_view(sound, thread_root)
    }

    /// Serves a continuation part (`offset > 0`) straight from the per-client held sound buffer
    /// without re-reading `sounds.json` or looking up the thread folder (`hostViews.ts:37-42`).
    pub fn sound_bytes_cached(
        &self,
        request: &SoundHostBytesRequest,
        client_id: &str,
    ) -> Option<Value> {
        if request.offset == 0 {
            return None;
        }
        let now = Instant::now();
        let mut inner = self.inner.lock().unwrap();
        inner.held_sound_bytes.retain(|_, v| v.expires_at > now);
        let kept = inner.held_sound_bytes.get(client_id)?;
        if kept.id != request.id || request.digest.as_deref() != Some(kept.digest.as_str()) {
            return None;
        }
        if request.offset >= kept.bytes.len() {
            inner.held_sound_bytes.remove(client_id);
            return Some(Value::Null);
        }
        let end = (request.offset + SOUND_HOST_PART_BYTES).min(kept.bytes.len());
        let out = json!({
            "data": STANDARD.encode(&kept.bytes[request.offset..end]),
            "total": kept.bytes.len(),
            "digest": kept.digest,
        });
        if end == kept.bytes.len() {
            inner.held_sound_bytes.remove(client_id);
        }
        Some(out)
    }

    /// Reads one part of a sound's checked MP3 bytes (`plugin-elevenlabs-sound-bytes`).
    pub fn sound_bytes(
        &self,
        request: &SoundHostBytesRequest,
        client_id: &str,
        sound: Option<&SoundRecord>,
        thread_root: Option<&Path>,
    ) -> Value {
        if let Some(hit) = self.sound_bytes_cached(request, client_id) {
            return hit;
        }
        {
            let now = Instant::now();
            let mut inner = self.inner.lock().unwrap();
            inner.held_sound_bytes.retain(|_, v| v.expires_at > now);
            inner.held_sound_bytes.remove(client_id);
        }

        let Some(sound) = sound else {
            return Value::Null;
        };
        if sound.state != "made" {
            return Value::Null;
        }
        let (Some(root), Some(file_name)) = (thread_root, sound.file_name.as_deref()) else {
            return Value::Null;
        };
        let files = [file_name.to_string()];
        let Some(bytes) =
            read_checked_model_file(root, &sound.folder, &files, file_name, SOUND_BYTES_MAX)
        else {
            return Value::Null;
        };
        if !looks_like_mp3(&bytes) {
            return Value::Null;
        }
        let digest = sha256_hex(&bytes);
        if request.offset > 0 && request.digest.as_deref() != Some(digest.as_str()) {
            return Value::Null;
        }
        if request.offset >= bytes.len() {
            return Value::Null;
        }
        let end = (request.offset + SOUND_HOST_PART_BYTES).min(bytes.len());
        let out = json!({
            "data": STANDARD.encode(&bytes[request.offset..end]),
            "total": bytes.len(),
            "digest": digest,
        });
        if end < bytes.len() {
            let mut inner = self.inner.lock().unwrap();
            inner.held_sound_bytes.insert(
                client_id.to_string(),
                HeldSoundBytes {
                    id: request.id.clone(),
                    digest,
                    bytes,
                    expires_at: Instant::now() + HELD_BYTES_TTL,
                },
            );
        }
        out
    }

    /// Reads this machine's `gh` sign-in state, sharing any in-flight check across concurrent
    /// callers (`sharedGitHubSignIn` in `src/main/plugins/github/signIn.ts`).
    pub async fn github_sign_in(&self) -> GitHubSignIn {
        let existing = {
            let guard = self.github_inflight.lock().await;
            guard.clone()
        };
        if let Some(mut rx) = existing {
            while rx.borrow().is_none() {
                if rx.changed().await.is_err() {
                    return GitHubSignIn::Unknown;
                }
            }
            return rx.borrow().clone().unwrap_or(GitHubSignIn::Unknown);
        }

        let (tx, rx) = watch::channel(None);
        {
            let mut guard = self.github_inflight.lock().await;
            if let Some(mut raced) = guard.clone() {
                drop(guard);
                while raced.borrow().is_none() {
                    if raced.changed().await.is_err() {
                        return GitHubSignIn::Unknown;
                    }
                }
                return raced.borrow().clone().unwrap_or(GitHubSignIn::Unknown);
            }
            *guard = Some(rx);
        }

        let result = tokio::task::spawn_blocking(read_github_sign_in)
            .await
            .unwrap_or(GitHubSignIn::Unknown);
        {
            let mut guard = self.github_inflight.lock().await;
            *guard = None;
        }
        let _ = tx.send(Some(result.clone()));
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::plugin_account_slot;

    fn test_credentials(dir: &Path, with_key: bool) -> Arc<Mutex<HostCredentials>> {
        let key_path = if with_key {
            let p = dir.join("host.key");
            fs::write(&p, "0123456789abcdef0123456789abcdef").unwrap();
            Some(p)
        } else {
            None
        };
        Arc::new(Mutex::new(
            HostCredentials::open(dir, key_path.as_deref()).unwrap(),
        ))
    }

    fn copy_req(id: &str, plugin: &str, name: &str, saved_at: &str) -> PluginAccountCopyRequest {
        let mut fields = Map::new();
        fields.insert(
            "copy".into(),
            json!({
                "account": {
                    "id": id,
                    "plugin": plugin,
                    "name": name,
                    "savedAt": saved_at,
                    "signedInAs": "zach",
                    "on": true,
                    "projects": null
                },
                "secret": "top-secret-token"
            }),
        );
        parse_plugin_account_copy(&fields).expect("valid copy")
    }

    fn minimal_glb(json_str: &str) -> Vec<u8> {
        let mut chunk = json_str.as_bytes().to_vec();
        while !chunk.len().is_multiple_of(4) {
            chunk.push(b' ');
        }
        let total = 12 + 8 + chunk.len();
        let mut out = Vec::with_capacity(total);
        out.extend_from_slice(&0x4654_6c67u32.to_le_bytes());
        out.extend_from_slice(&2u32.to_le_bytes());
        out.extend_from_slice(&(total as u32).to_le_bytes());
        out.extend_from_slice(&(chunk.len() as u32).to_le_bytes());
        out.extend_from_slice(&0x4e4f_534au32.to_le_bytes());
        out.extend_from_slice(&chunk);
        out
    }

    fn minimal_usdz(file_name: &str, payload: &[u8]) -> Vec<u8> {
        let name_bytes = file_name.as_bytes();
        let mut out = Vec::new();
        // Local file header (30 bytes + name + payload)
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // STORED
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(payload);

        let cd_start = out.len() as u32;
        // Central directory entry (46 bytes + name)
        out.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // STORED
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes()); // local offset = 0
        out.extend_from_slice(name_bytes);
        let cd_size = (out.len() as u32) - cd_start;

        // End of central directory (22 bytes)
        out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_start.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn account_copies_enforce_sender_isolation_key_requirement_and_revocation() {
        let dir = tempfile::tempdir().unwrap();
        // Without a key file, keeping a copy fails cleanly with `store` and leaves no record or sender.
        let no_key = HostPlugins::new(dir.path(), test_credentials(dir.path(), false));
        let acc_id = Uuid::new_v4().to_string();
        let receipt = no_key.keep_account_copy(
            copy_req(&acc_id, "vercel", "Work", "2026-11-28T10:00:00.000Z"),
            "desktop-a",
            |_| true,
        );
        assert_eq!(receipt, json!({ "kept": false, "problem": "store" }));
        assert_eq!(no_key.list_account_copies("desktop-a").unwrap(), json!([]));

        // With a key file, desktop-a keeps its copy, desktop-b cannot list, replace, name-clash, or remove it.
        let creds = test_credentials(dir.path(), true);
        let plugins = HostPlugins::new(dir.path(), Arc::clone(&creds));
        let kept = plugins.keep_account_copy(
            copy_req(&acc_id, "vercel", "Work", "2026-11-28T10:00:00.000Z"),
            "desktop-a",
            |_| true,
        );
        assert_eq!(kept["kept"], true);
        let list_a = plugins.list_account_copies("desktop-a").unwrap();
        assert_eq!(list_a.as_array().unwrap().len(), 1);
        assert!(list_a[0].get("secret").is_none());
        assert_eq!(plugins.list_account_copies("desktop-b").unwrap(), json!([]));

        let held = plugins.keep_account_copy(
            copy_req(&acc_id, "vercel", "Work", "2026-11-28T10:01:00.000Z"),
            "desktop-b",
            |_| true,
        );
        assert_eq!(held, json!({ "kept": false, "problem": "held" }));

        let clash = plugins.keep_account_copy(
            copy_req(
                &Uuid::new_v4().to_string(),
                "vercel",
                "work",
                "2026-11-28T10:01:00.000Z",
            ),
            "desktop-b",
            |_| true,
        );
        assert_eq!(clash, json!({ "kept": false, "problem": "name-taken" }));

        assert_eq!(
            plugins.remove_account_copy(&acc_id, "desktop-b").unwrap(),
            json!({ "removed": false })
        );

        // Revoking desktop-a deletes both the copy and its encrypted secret.
        plugins.forget_desktop("desktop-a");
        assert_eq!(plugins.list_account_copies("desktop-a").unwrap(), json!([]));
        assert!(!creds.lock().unwrap().has(&plugin_account_slot(&acc_id)));

        // L3: a keep or spending share arriving after revoke (paired == false) writes nothing.
        let late_id = Uuid::new_v4().to_string();
        let late_keep = plugins.keep_account_copy(
            copy_req(&late_id, "vercel", "Late", "2026-11-28T10:02:00.000Z"),
            "desktop-a",
            |cid| cid != "desktop-a",
        );
        assert_eq!(late_keep, json!({ "kept": false, "problem": "store" }));
        assert!(!creds.lock().unwrap().has(&plugin_account_slot(&late_id)));
        assert!(plugins
            .share_meshy_spending(&[], "desktop-a", |cid| cid != "desktop-a")
            .is_err());
        assert!(plugins
            .share_elevenlabs_spending(&[], "desktop-a", |cid| cid != "desktop-a")
            .is_err());
    }

    #[test]
    fn validates_glb_usdz_mp3_and_serves_checked_bytes_in_parts() {
        assert_eq!(glb_problem(&minimal_glb(r#"{"asset":{"version":"2.0"}}"#)), None);
        assert_eq!(
            glb_problem(&minimal_glb(
                r#"{"asset":{"version":"2.0"},"buffers":[{"uri":"evil.bin"}]}"#
            )),
            Some("external")
        );
        assert_eq!(glb_problem(b"not a glb"), Some("not-glb"));

        assert_eq!(usdz_problem(&minimal_usdz("scene.usdc", b"PXR-USDC")), None);
        assert_eq!(usdz_problem(&minimal_usdz("readme.txt", b"hello")), Some("not-usdz"));

        // MPEG1 Layer III frame header (sync 0xffe0, ver=11, layer=01, bitrate=1001, rate=00).
        let mp3 = [0xffu8, 0xfb, 0x90, 0x00, 0x11, 0x22];
        assert!(looks_like_mp3(&mp3));
        assert!(!looks_like_mp3(b"not an mp3"));
        assert_eq!(cents_of(0.0100000001), 1);
        assert_eq!(cents_of(0.011), 2);

        // Round-trip model view, checked bytes, and remove-gone-model.
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("work");
        let models_dir = root.join("models");
        fs::create_dir_all(&models_dir).unwrap();
        let glb_bytes = minimal_glb(r#"{"asset":{"version":"2.0"}}"#);
        let usdz_bytes = minimal_usdz("chair.usdc", b"PXR-USDC");
        fs::write(models_dir.join("chair.glb"), &glb_bytes).unwrap();
        fs::write(models_dir.join("chair.usdz"), &usdz_bytes).unwrap();
        let acc_id = Uuid::new_v4().to_string();
        let model_id = "model-1";
        fs::write(
            dir.path().join("3d-models.json"),
            serde_json::to_string(&json!({
                "version": 1,
                "models": [{
                    "id": model_id,
                    "threadId": "t-1",
                    "accountId": acc_id,
                    "name": "Chair",
                    "source": { "kind": "words", "words": "wooden chair" },
                    "root": root.to_string_lossy(),
                    "folder": models_dir.to_string_lossy(),
                    "formats": ["glb", "usdz"],
                    "state": "done",
                    "credits": 30,
                    "askedAt": "2026-11-28T10:00:00.000Z",
                    "files": ["chair.glb", "chair.usdz"],
                    "job": {}
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let plugins = HostPlugins::new(dir.path(), test_credentials(dir.path(), false));
        let listed = plugins.list_models(None).unwrap();
        assert_eq!(listed.as_array().unwrap().len(), 1);
        assert_eq!(listed[0]["folder"], "models");
        assert_eq!(listed[0]["files"][0]["bytes"], glb_bytes.len());

        let glb_resp = plugins
            .model_bytes(
                &Model3dHostBytesRequest {
                    id: model_id.into(),
                    part: "model".into(),
                    offset: 0,
                    digest: None,
                },
                "client-1",
            )
            .unwrap();
        assert_eq!(glb_resp["total"], glb_bytes.len());
        assert_eq!(glb_resp["digest"], sha256_hex(&glb_bytes));

        let usdz_resp = plugins
            .model_bytes(
                &Model3dHostBytesRequest {
                    id: model_id.into(),
                    part: "usdz".into(),
                    offset: 0,
                    digest: None,
                },
                "phone-1",
            )
            .unwrap();
        assert_eq!(usdz_resp["total"], usdz_bytes.len());

        // Cannot remove while files exist; succeeds once files are deleted and preserves spent credits.
        assert_eq!(plugins.remove_gone_model(model_id).unwrap(), json!("files-there"));
        fs::remove_file(models_dir.join("chair.glb")).unwrap();
        fs::remove_file(models_dir.join("chair.usdz")).unwrap();
        // Deleting the folder itself still reports the relative folder name cleanly (including Windows verbatim paths).
        fs::remove_dir(&models_dir).unwrap();
        let view_deleted_dir = plugins.model_view(model_id).unwrap();
        assert_eq!(view_deleted_dir["folder"], "models");
        assert_eq!(plugins.remove_gone_model(model_id).unwrap(), json!("removed"));
        assert_eq!(plugins.model_view(model_id).unwrap(), Value::Null);
    }

    #[test]
    fn enforces_redacted_debug_fail_closed_validators_and_history_privacy_at_start() {
        // Redacted Debug never exposes secret.
        let req = copy_req(
            &Uuid::new_v4().to_string(),
            "vercel",
            "SecretCheck",
            "2026-11-28T10:00:00.000Z",
        );
        let debug_str = format!("{req:?}");
        assert!(!debug_str.contains("top-secret-token"));
        assert!(debug_str.contains("[redacted]"));

        // Fail-closed GLB chunk length overflow (u32::MAX) must return Some("truncated"), never None.
        let mut bad_glb = Vec::new();
        bad_glb.extend_from_slice(&0x4654_6c67u32.to_le_bytes());
        bad_glb.extend_from_slice(&2u32.to_le_bytes());
        bad_glb.extend_from_slice(&20u32.to_le_bytes());
        bad_glb.extend_from_slice(&u32::MAX.to_le_bytes());
        bad_glb.extend_from_slice(&0x4e4f_534au32.to_le_bytes());
        assert_eq!(glb_problem(&bad_glb), Some("truncated"));

        // `historyEnabled: false` strips `words` from both 3d-models.json and sounds.json on startup.
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("settings.json"),
            r#"{"historyEnabled":false}"#,
        )
        .unwrap();
        let acc_id = Uuid::new_v4().to_string();
        fs::write(
            dir.path().join("3d-models.json"),
            serde_json::to_string(&json!({
                "version": 1,
                "models": [{
                    "id": "m-priv",
                    "threadId": "t-1",
                    "accountId": acc_id,
                    "name": "Lamp",
                    "source": { "kind": "words", "words": "private prompt" },
                    "root": dir.path().to_string_lossy(),
                    "folder": dir.path().to_string_lossy(),
                    "formats": ["glb"],
                    "state": "done",
                    "credits": 30,
                    "askedAt": "2026-11-28T10:00:00.000Z",
                    "files": [],
                    "job": {}
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            dir.path().join("sounds.json"),
            serde_json::to_string(&json!({
                "version": 1,
                "sounds": [{
                    "id": "s-priv",
                    "threadId": "t-1",
                    "accountId": acc_id,
                    "kind": "speech",
                    "name": "Intro",
                    "words": "private speech",
                    "folder": dir.path().to_string_lossy(),
                    "cost": 0.1,
                    "askedAt": "2026-11-28T10:00:00.000Z",
                    "state": "making"
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let plugins = HostPlugins::new(dir.path(), test_credentials(dir.path(), false));
        plugins.start(|_| true);

        let models = plugins.list_models(None).unwrap();
        assert!(models[0].get("words").is_none());
        let sound = plugins.sound_record("s-priv").unwrap().unwrap();
        assert_eq!(sound.state, "failed");
        assert_eq!(sound.failure.as_deref(), Some("stopped"));
        assert!(sound.words.is_none());

        // Relative folder calculation preserves deleted nested tails and rejects traversal outside root.
        let nested_missing = dir.path().join("models").join("nested");
        assert_eq!(
            relative_folder_for_view(
                &dir.path().to_string_lossy(),
                &nested_missing.to_string_lossy()
            ),
            "models/nested"
        );
        let escaped = dir.path().join("..").join("outside");
        assert_eq!(
            relative_folder_for_view(&dir.path().to_string_lossy(), &escaped.to_string_lossy()),
            ""
        );

        // N3: strict RFC 4122/9562 UUID validation matching Zod v4 `z.uuid()`.
        assert!(is_hyphenated_uuid(&Uuid::new_v4().to_string()));
        assert!(is_hyphenated_uuid("00000000-0000-0000-0000-000000000000"));
        assert!(is_hyphenated_uuid("ffffffff-ffff-ffff-ffff-ffffffffffff"));
        assert!(!is_hyphenated_uuid("11111111-1111-0111-8111-111111111111")); // version 0
        assert!(!is_hyphenated_uuid("11111111-1111-4111-0111-111111111111")); // bad variant 0
        assert!(!is_hyphenated_uuid("11111111-1111-9111-a111-111111111111")); // version 9

        // N4: strict `Z`-only ISO datetime matching Zod `z.iso.datetime()` default.
        assert!(is_valid_iso_datetime("2026-11-28T10:00:00.000Z"));
        assert!(is_valid_iso_datetime("2026-11-28T10:00:00Z"));
        assert!(!is_valid_iso_datetime("2026-11-28T10:00:00+02:00"));
        assert!(!is_valid_iso_datetime("2026-11-28 10:00:00Z"));
        assert!(!is_valid_iso_datetime("2026-11-28t10:00:00z"));

        // N1 + N2: held byte sweep + forget_desktop drop + month rollover events.
        {
            let mut inner = plugins.inner.lock().unwrap();
            inner.held_model_bytes.insert(
                "client-expired".into(),
                HeldModelBytes {
                    id: "m1".into(),
                    part: "model".into(),
                    digest: "a".repeat(64),
                    bytes: vec![1, 2, 3],
                    expires_at: Instant::now() - Duration::from_secs(1),
                },
            );
            inner.held_sound_bytes.insert(
                "client-revoked".into(),
                HeldSoundBytes {
                    id: "s1".into(),
                    digest: "b".repeat(64),
                    bytes: vec![4, 5, 6],
                    expires_at: Instant::now() + Duration::from_secs(60),
                },
            );
        }
        plugins.sweep_expired_held_bytes();
        assert!(!plugins.inner.lock().unwrap().held_model_bytes.contains_key("client-expired"));
        plugins.forget_desktop("client-revoked");
        assert!(!plugins.inner.lock().unwrap().held_sound_bytes.contains_key("client-revoked"));

        let mut rx = plugins.subscribe();
        assert!(plugins.check_month_rollover("2099-01"));
        assert!(!plugins.check_month_rollover("2099-01"));
        assert!(matches!(
            rx.try_recv(),
            Ok(HostPluginEvent::MeshySpendingChanged)
        ));
        assert!(matches!(
            rx.try_recv(),
            Ok(HostPluginEvent::ElevenLabsSpendingChanged)
        ));
    }
}
