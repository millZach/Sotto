//! Branch moves over the host socket (`branch-moves`, ADR-0082 amended by ADR-0105 decision 8),
//! porting `src/shared/branchMoves.ts`, `src/main/agents/branchBundles.ts`, and `src/host/branchMoves.ts`.
//!
//! A committed branch (or a test run's uncommitted snapshot) travels as a Git bundle in chunks
//! over the host socket and lands in an incoming ref of its own (`refs/sotto/incoming/<move>/<branch>`),
//! written once with `--no-deref` and never forced. Git's own output never crosses the wire or
//! reaches a log; failures return plain-English `BranchMoveRefusal` answers.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD};
use base64::engine::DecodePaddingMode;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::watch;

/// Lenient standard base64 decoder matching Node's `Buffer.from(..., 'base64')` tolerance
/// for unpadded or non-canonical trailing-bit chunks (N1).
const LENIENT_BASE64: GeneralPurpose = GeneralPurpose::new(
    &base64::alphabet::STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_padding_mode(DecodePaddingMode::Indifferent)
        .with_decode_allow_trailing_bits(true),
);

use crate::workspace::{now_iso, write_atomic_json};

/// The most one move carries (`BRANCH_BUNDLE_MAX_BYTES`, 256 MiB).
pub const BRANCH_BUNDLE_MAX_BYTES: u64 = 256 * 1024 * 1024;
/// Bytes per chunk on the socket (`BRANCH_BUNDLE_CHUNK_BYTES`, 1 MiB).
pub const BRANCH_BUNDLE_CHUNK_BYTES: usize = 1024 * 1024;
/// Maximum base64 length of one chunk.
pub const BRANCH_BUNDLE_CHUNK_BASE64_MAX: usize = BRANCH_BUNDLE_CHUNK_BYTES.div_ceil(3) * 4;
/// How long `git bundle create` or `git bundle unbundle` may run before failing (600 s).
pub const BRANCH_BUNDLE_GIT_TIMEOUT: Duration = Duration::from_secs(600);
/// The receiver's branch tips a sender may bundle against (`BRANCH_TIPS_MAX`).
pub const BRANCH_TIPS_MAX: usize = 256;
/// Moves a machine stages at once, either way (`BRANCH_TRANSFERS_MAX`).
pub const BRANCH_TRANSFERS_MAX: usize = 4;
/// Untracked file paths listed in a snapshot receipt (`SNAPSHOT_UNTRACKED_LISTED`).
pub const SNAPSHOT_UNTRACKED_LISTED: usize = 200;
/// Maximum move records retained in `branch-moves.json` (`RECORDS_MAX`).
pub const RECORDS_MAX: usize = 1000;
/// How long a pinned snapshot is held (`SNAPSHOT_PIN_MS`, 30 minutes).
pub const SNAPSHOT_PIN_TTL: Duration = Duration::from_secs(30 * 60);
/// Maximum pinned snapshots kept in memory (`SNAPSHOTS_PINNED_MAX`).
pub const SNAPSHOTS_PINNED_MAX: usize = 64;

const SNAPSHOT_MESSAGE: &str = "Snapshot of uncommitted work for a check\n\nMade by Sotto from a temporary index. It is on no branch, and the working tree it came from is unchanged.\n";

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

/// Where a move lands in the receiving repository (`incomingRef`).
pub fn incoming_ref(move_id: &str, branch: &str) -> String {
    format!("refs/sotto/incoming/{move_id}/{branch}")
}

/// Temporary ref bundled by a sender (`outgoingRef`).
pub fn outgoing_ref(move_id: &str) -> String {
    format!("refs/sotto/outgoing/{move_id}")
}

/// Validates a 40- or 64-character lowercase hexadecimal Git commit OID (`commitIdSchema`).
pub fn is_valid_commit_id(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64)
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Validates a 64-character lowercase hexadecimal SHA-256 digest (`sha256Schema`).
pub fn is_valid_sha256(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Validates a hyphenated 36-character RFC-9562 UUID matching Zod v4's `z.uuid()`.
pub fn is_valid_uuid(s: &str) -> bool {
    if s.len() != 36 || !s.is_ascii() {
        return false;
    }
    let Ok(parsed) = uuid::Uuid::parse_str(s) else {
        return false;
    };
    if parsed.is_nil() || parsed.is_max() {
        return true;
    }
    let bytes = s.as_bytes();
    let version = bytes[14];
    let variant = bytes[19];
    (b'1'..=b'8').contains(&version) && matches!(variant, b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
}

/// Validates a lowercase hyphenated 36-character UUID matching Node's `/^[0-9a-f-]{36}$/u`.
pub fn is_valid_lowercase_uuid(s: &str) -> bool {
    is_valid_uuid(s)
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
}

fn absolutize_path(path: PathBuf) -> PathBuf {
    if path.is_absolute() {
        return path;
    }
    std::env::current_dir()
        .map(|cwd| cwd.join(&path))
        .unwrap_or(path)
}

fn lock_path_of(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".lock");
    PathBuf::from(os)
}

fn is_valid_id(s: &str) -> bool {
    !s.is_empty() && s.encode_utf16().count() <= 512
}

/// Validates a branch name matching `branchNameSchema` (`src/shared/branchMoves.ts:40-42`).
pub fn is_valid_branch_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 200 {
        return false;
    }
    if !name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'+' | b'@' | b'-'))
    {
        return false;
    }
    if name.starts_with('-')
        || name.starts_with('/')
        || name.ends_with('/')
        || name.ends_with('.')
        || name.ends_with(".lock")
        || name.contains("..")
        || name.contains("//")
        || name.contains("@{")
    {
        return false;
    }
    !name.split('/').any(|part| part.starts_with('.'))
}

fn is_valid_chunk_data(s: &str) -> bool {
    if s.len() > BRANCH_BUNDLE_CHUNK_BASE64_MAX {
        return false;
    }
    let trimmed = s.strip_suffix("==").or_else(|| s.strip_suffix('=')).unwrap_or(s);
    trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

fn format_mib(bytes: u64) -> String {
    let mib = 1024 * 1024;
    let rounded = bytes.div_ceil(mib).max(1);
    format!("{rounded} MiB")
}

/// Exact refusal sentences from `branchMoveWords` (`src/shared/branchMoves.ts:117-136`).
pub mod words {
    use super::{format_mib, BRANCH_BUNDLE_MAX_BYTES};

    pub const UNCOMMITTED: &str = "This thread has uncommitted changes. Commit them first, then move the branch. Nothing was moved.";
    pub const NOT_ON_BRANCH: &str = "This thread is not on a branch. Check out a branch first, then move it. Nothing was moved.";
    pub const BRANCH_NAME: &str = "This branch's name has characters a move cannot carry. Rename the branch, then move it. Nothing was moved.";
    pub const NOT_A_REPOSITORY: &str = "This project's folder is not a Git repository, so no branch can move into it. Nothing was changed.";
    pub const UNKNOWN_PROJECT: &str = "That project is not on this machine. Nothing was moved.";
    pub const UNKNOWN_THREAD: &str = "That thread is not on this machine. Nothing was moved.";
    pub const MOVE_DIFFERS: &str = "A different commit already arrived for this move. Nothing was changed. Start the move again.";
    pub const NOT_WHOLE: &str = "The branch did not arrive whole, so what arrived was discarded. Nothing was changed. Try the move again.";
    pub const CUT_OFF: &str = "The connection dropped while the branch was moving, so what arrived was discarded. Nothing was changed. Try the move again.";
    pub const BUSY: &str = "This machine is already moving as many branches as it can. Wait for one to finish, then try again. Nothing was moved.";
    pub const FAILED: &str = "Git could not move the branch. Nothing was changed. Try the move again.";
    pub const OUTGOING_REF_CHANGED: &str = "Something other than Sotto changed this project's refs/sotto folder, so the branch can't move safely. Nothing was moved.";
    pub const SUBMODULE_CHANGES: &str = "A submodule in this thread has uncommitted changes, and a check can't carry them. Commit them inside the submodule first, then start again. Nothing was started.";
    pub const SNAPSHOT_GONE: &str = "The snapshot taken when this check was asked for is no longer held, so it can't move. Start the check again. Nothing was moved.";

    pub fn too_large(bytes: u64, max: u64) -> String {
        let cap = if max == 0 { BRANCH_BUNDLE_MAX_BYTES } else { max };
        format!(
            "This branch needs {} to move, and one move carries at most {}. Nothing was moved.",
            format_mib(bytes),
            format_mib(cap),
        )
    }
}

pub fn refusal_json(reason: &str, message: impl Into<String>) -> Value {
    json!({
        "type": "refused",
        "reason": reason,
        "message": message.into(),
    })
}

/// Untracked files carried by a test-run snapshot (`SnapshotCarried`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotCarried {
    pub untracked: Vec<String>,
    pub untracked_count: usize,
}

/// Checked branch or test-run snapshot source (`BranchSource`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchSource {
    pub branch: String,
    pub commit: String,
    pub snapshot: Option<SnapshotCarried>,
}

/// Landed branch move receipt (`BranchMoved`).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BranchMoved {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub move_id: String,
    pub branch: String,
    pub commit: String,
    #[serde(rename = "ref")]
    pub ref_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<SnapshotCarried>,
}

impl BranchMoved {
    fn new(move_id: String, branch: String, commit: String, ref_name: String) -> Self {
        Self {
            kind: "moved",
            move_id,
            branch,
            commit,
            ref_name,
            snapshot: None,
        }
    }

    fn to_json(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
}

/// Strict parsed `branch-move` request matching `hostBranchMoveRequestSchema` (`shared/branchMoves.ts:72-85`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostBranchMoveRequest {
    Tips {
        project_id: String,
    },
    ReceiveBegin {
        move_id: String,
        project_id: String,
        branch: String,
        commit: String,
        size: u64,
        sha256: String,
    },
    ReceiveChunk {
        move_id: String,
        offset: u64,
        data: String,
    },
    ReceiveFinish {
        move_id: String,
    },
    ReceiveRef {
        move_id: String,
        project_id: String,
        branch: String,
        commit: String,
    },
    SendBegin {
        move_id: String,
        thread_id: String,
        bases: Vec<String>,
        snapshot: bool,
        pinned: Option<String>,
    },
    SendChunk {
        move_id: String,
        offset: u64,
    },
    End {
        move_id: String,
    },
    Copy {
        move_id: String,
        thread_id: String,
        project_id: String,
        snapshot: bool,
    },
    Forget {
        move_id: String,
        project_id: String,
    },
}

impl HostBranchMoveRequest {
    /// Returns the thread ID named by `send-begin` or `copy`, for hidden-thread checks.
    pub fn thread_id(&self) -> Option<&str> {
        match self {
            Self::SendBegin { thread_id, .. } | Self::Copy { thread_id, .. } => Some(thread_id),
            _ => None,
        }
    }

    pub fn parse(value: Option<&Value>) -> Option<Self> {
        let obj = value?.as_object()?;
        let action = obj.get("action")?.as_str()?;
        let exact_keys = |allowed: &[&str]| obj.keys().all(|k| k == "action" || allowed.contains(&k.as_str()));
        let req_str = |key: &str| obj.get(key).and_then(Value::as_str);
        let req_uuid = |key: &str| req_str(key).filter(|s| is_valid_uuid(s)).map(ToString::to_string);
        let req_id = |key: &str| req_str(key).filter(|s| is_valid_id(s)).map(ToString::to_string);
        let req_u64 = |key: &str| obj.get(key).and_then(Value::as_u64);

        match action {
            "tips" => {
                if !exact_keys(&["projectId"]) {
                    return None;
                }
                Some(Self::Tips {
                    project_id: req_id("projectId")?,
                })
            }
            "receive-begin" => {
                if !exact_keys(&["moveId", "projectId", "branch", "commit", "size", "sha256"]) {
                    return None;
                }
                let size = req_u64("size")?;
                if size == 0 || size > BRANCH_BUNDLE_MAX_BYTES {
                    return None;
                }
                let branch = req_str("branch").filter(|s| is_valid_branch_name(s))?.to_string();
                let commit = req_str("commit").filter(|s| is_valid_commit_id(s))?.to_string();
                let sha256 = req_str("sha256").filter(|s| is_valid_sha256(s))?.to_string();
                Some(Self::ReceiveBegin {
                    move_id: req_uuid("moveId")?,
                    project_id: req_id("projectId")?,
                    branch,
                    commit,
                    size,
                    sha256,
                })
            }
            "receive-chunk" => {
                if !exact_keys(&["moveId", "offset", "data"]) {
                    return None;
                }
                let offset = req_u64("offset")?;
                if offset > BRANCH_BUNDLE_MAX_BYTES {
                    return None;
                }
                let data = req_str("data").filter(|s| is_valid_chunk_data(s))?.to_string();
                Some(Self::ReceiveChunk {
                    move_id: req_uuid("moveId")?,
                    offset,
                    data,
                })
            }
            "receive-finish" => {
                if !exact_keys(&["moveId"]) {
                    return None;
                }
                Some(Self::ReceiveFinish {
                    move_id: req_uuid("moveId")?,
                })
            }
            "receive-ref" => {
                if !exact_keys(&["moveId", "projectId", "branch", "commit"]) {
                    return None;
                }
                let branch = req_str("branch").filter(|s| is_valid_branch_name(s))?.to_string();
                let commit = req_str("commit").filter(|s| is_valid_commit_id(s))?.to_string();
                Some(Self::ReceiveRef {
                    move_id: req_uuid("moveId")?,
                    project_id: req_id("projectId")?,
                    branch,
                    commit,
                })
            }
            "send-begin" => {
                if !exact_keys(&["moveId", "threadId", "bases", "snapshot", "pinned"]) {
                    return None;
                }
                let bases_arr = obj.get("bases")?.as_array()?;
                if bases_arr.len() > BRANCH_TIPS_MAX {
                    return None;
                }
                let mut bases = Vec::with_capacity(bases_arr.len());
                for item in bases_arr {
                    let s = item.as_str()?;
                    if !is_valid_commit_id(s) {
                        return None;
                    }
                    bases.push(s.to_string());
                }
                let snapshot = match obj.get("snapshot") {
                    None => false,
                    Some(Value::Bool(b)) => *b,
                    Some(_) => return None,
                };
                let pinned = match obj.get("pinned") {
                    None => None,
                    Some(Value::String(s)) if is_valid_uuid(s) => Some(s.clone()),
                    Some(_) => return None,
                };
                Some(Self::SendBegin {
                    move_id: req_uuid("moveId")?,
                    thread_id: req_id("threadId")?,
                    bases,
                    snapshot,
                    pinned,
                })
            }
            "send-chunk" => {
                if !exact_keys(&["moveId", "offset"]) {
                    return None;
                }
                let offset = req_u64("offset")?;
                if offset > BRANCH_BUNDLE_MAX_BYTES {
                    return None;
                }
                Some(Self::SendChunk {
                    move_id: req_uuid("moveId")?,
                    offset,
                })
            }
            "end" => {
                if !exact_keys(&["moveId"]) {
                    return None;
                }
                Some(Self::End {
                    move_id: req_uuid("moveId")?,
                })
            }
            "copy" => {
                if !exact_keys(&["moveId", "threadId", "projectId", "snapshot"]) {
                    return None;
                }
                let snapshot = match obj.get("snapshot") {
                    None => false,
                    Some(Value::Bool(b)) => *b,
                    Some(_) => return None,
                };
                Some(Self::Copy {
                    move_id: req_uuid("moveId")?,
                    thread_id: req_id("threadId")?,
                    project_id: req_id("projectId")?,
                    snapshot,
                })
            }
            "forget" => {
                if !exact_keys(&["moveId", "projectId"]) {
                    return None;
                }
                Some(Self::Forget {
                    move_id: req_uuid("moveId")?,
                    project_id: req_id("projectId")?,
                })
            }
            _ => None,
        }
    }
}

/// Whether `name` matches Node's `STAGED` regex (lowercase UUIDs) plus `.bundle.lock`
/// leftovers from killed `git bundle create` runs:
/// `<uuid>.<uuid>.(in|out).bundle(.lock)?` or `<uuid>.snapshot.index(.lock)?`.
fn is_staged_filename(name: &str) -> bool {
    if !name.is_ascii()
        || name.len() < 37
        || !is_valid_lowercase_uuid(&name[..36])
        || name.as_bytes()[36] != b'.'
    {
        return false;
    }
    let rest = &name[37..];
    if rest == "snapshot.index" || rest == "snapshot.index.lock" {
        return true;
    }
    if rest.len() > 37 && is_valid_lowercase_uuid(&rest[..36]) && rest.as_bytes()[36] == b'.' {
        let suffix = &rest[37..];
        return matches!(
            suffix,
            "in.bundle" | "out.bundle" | "in.bundle.lock" | "out.bundle.lock"
        );
    }
    false
}

/// Fence between a move and its incoming ref creation (`MoveFence`, `branchBundles.ts:76-96`).
/// Once cancelled, no ref creation may begin; if a ref creation is already under way, `cancel`
/// awaits its completion before returning.
pub struct MoveFence {
    inner: Mutex<FenceState>,
}

struct FenceState {
    ended: bool,
    landing: Option<watch::Receiver<bool>>,
}

impl Default for MoveFence {
    fn default() -> Self {
        Self::new()
    }
}

impl MoveFence {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(FenceState {
                ended: false,
                landing: None,
            }),
        }
    }

    pub fn cancelled(&self) -> bool {
        self.inner.lock().unwrap().ended
    }

    /// Synchronously marks the fence ended so no new landing can begin, returning the active
    /// landing handle (if any) for the caller to await.
    pub fn mark_ended(&self) -> Option<watch::Receiver<bool>> {
        let mut st = self.inner.lock().unwrap();
        st.ended = true;
        st.landing.clone()
    }

    pub async fn cancel(&self) {
        if let Some(mut rx) = self.mark_ended() {
            let _ = rx.wait_for(|done| *done).await;
        }
    }

    /// Runs `write` guarded by all `fences` simultaneously; returns `None` if any fence was already
    /// cancelled, and ensures any concurrent `cancel()` waits until `write` completes.
    pub async fn land<T, F, Fut>(fences: &[Arc<MoveFence>], write: F) -> Option<T>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = T>,
    {
        let (tx, rx) = watch::channel(false);
        // Lock fences in pointer order to prevent any lock-order inversion.
        let mut ordered: Vec<&Arc<MoveFence>> = fences.iter().collect();
        ordered.sort_by_key(|f| Arc::as_ptr(*f) as usize);
        ordered.dedup_by_key(|f| Arc::as_ptr(*f) as usize);
        {
            let mut guards: Vec<std::sync::MutexGuard<'_, FenceState>> =
                Vec::with_capacity(ordered.len());
            for f in &ordered {
                guards.push(f.inner.lock().unwrap());
            }
            if guards.iter().any(|g| g.ended) {
                return None;
            }
            for g in &mut guards {
                g.landing = Some(rx.clone());
            }
        }
        struct DoneGuard(watch::Sender<bool>);
        impl Drop for DoneGuard {
            fn drop(&mut self) {
                let _ = self.0.send(true);
            }
        }
        let _done = DoneGuard(tx);
        Some(write().await)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteChunkError {
    /// Out-of-order offset, empty chunk, past declared size, or already closed (`not-whole`).
    Invalid,
    /// Underlying filesystem write error (`failed`).
    Io,
}

/// Staged bundle arriving in order (`IncomingBundle`, `branchBundles.ts:99-116`).
pub struct IncomingBundle {
    pub move_id: String,
    pub repository: PathBuf,
    pub branch: String,
    pub commit: String,
    pub size: u64,
    pub sha256: String,
    pub path: PathBuf,
    pub fence: Arc<MoveFence>,
    writer: Arc<Mutex<IncomingWriter>>,
}

struct IncomingWriter {
    file: Option<File>,
    received: u64,
    hasher: Sha256,
    closed: bool,
}

impl IncomingBundle {
    #[allow(clippy::too_many_arguments)]
    fn new(
        move_id: String,
        repository: PathBuf,
        branch: String,
        commit: String,
        size: u64,
        sha256: String,
        path: PathBuf,
        file: File,
    ) -> Self {
        Self {
            move_id,
            repository,
            branch,
            commit,
            size,
            sha256,
            path,
            fence: Arc::new(MoveFence::new()),
            writer: Arc::new(Mutex::new(IncomingWriter {
                file: Some(file),
                received: 0,
                hasher: Sha256::new(),
                closed: false,
            })),
        }
    }

    pub async fn write(&self, offset: u64, bytes: Vec<u8>) -> Result<u64, WriteChunkError> {
        let writer = Arc::clone(&self.writer);
        let size = self.size;
        tokio::task::spawn_blocking(move || {
            let mut w = writer.lock().unwrap();
            if w.closed || offset != w.received || bytes.is_empty() {
                return Err(WriteChunkError::Invalid);
            }
            let next = w
                .received
                .checked_add(bytes.len() as u64)
                .ok_or(WriteChunkError::Invalid)?;
            if next > size {
                return Err(WriteChunkError::Invalid);
            }
            let file = w.file.as_mut().ok_or(WriteChunkError::Invalid)?;
            file.write_all(&bytes).map_err(|_| WriteChunkError::Io)?;
            w.hasher.update(&bytes);
            w.received = next;
            Ok(w.received)
        })
        .await
        .map_err(|_| WriteChunkError::Io)?
    }

    pub async fn close(&self) {
        let writer = Arc::clone(&self.writer);
        let _ = tokio::task::spawn_blocking(move || {
            let mut w = writer.lock().unwrap();
            if !w.closed {
                w.closed = true;
                if let Some(mut file) = w.file.take() {
                    let _ = file.flush();
                }
            }
        })
        .await;
    }

    pub async fn digest(&self) -> Option<String> {
        let w = self.writer.lock().unwrap();
        if w.received != self.size {
            return None;
        }
        Some(format!("{:x}", w.hasher.clone().finalize()))
    }
}

/// Bundle staged for sending (`PreparedBundle`).
#[derive(Debug, Clone)]
pub struct PreparedBundle {
    pub path: PathBuf,
    pub size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone)]
pub enum PrepareResult {
    Sending(PreparedBundle),
    Present,
    Refused(Value),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct MoveRecordEntry {
    commit: String,
    #[serde(rename = "ref")]
    ref_name: String,
    at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct MoveRecordsFile {
    v: u32,
    moves: BTreeMap<String, MoveRecordEntry>,
}

impl Default for MoveRecordsFile {
    fn default() -> Self {
        Self {
            v: 1,
            moves: BTreeMap::new(),
        }
    }
}

struct OutgoingLockCleanup<'a> {
    locks: &'a Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    move_id: String,
    lock: Arc<tokio::sync::Mutex<()>>,
}

impl Drop for OutgoingLockCleanup<'_> {
    fn drop(&mut self) {
        let mut map = self.locks.lock().unwrap();
        if map
            .get(&self.move_id)
            .is_some_and(|entry| Arc::ptr_eq(entry, &self.lock) && Arc::strong_count(&self.lock) == 2)
        {
            map.remove(&self.move_id);
        }
    }
}

struct PinnedSnapshot {
    working_copy: PathBuf,
    source: BranchSource,
    expires_at: Instant,
}

/// The Git half of branch moves (`BranchBundles`, `src/main/agents/branchBundles.ts:118-544`).
pub struct BranchBundles {
    staging_directory: PathBuf,
    records_path: PathBuf,
    max_bytes: u64,
    started: tokio::sync::OnceCell<()>,
    records_lock: tokio::sync::Mutex<()>,
    outgoing_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    pins: Mutex<Vec<(String, PinnedSnapshot)>>,
}

impl BranchBundles {
    pub fn new(staging_directory: PathBuf, records_path: PathBuf) -> Self {
        Self::with_max_bytes(staging_directory, records_path, BRANCH_BUNDLE_MAX_BYTES)
    }

    pub fn with_max_bytes(staging_directory: PathBuf, records_path: PathBuf, max_bytes: u64) -> Self {
        Self {
            staging_directory: absolutize_path(staging_directory),
            records_path: absolutize_path(records_path),
            max_bytes: max_bytes.min(BRANCH_BUNDLE_MAX_BYTES),
            started: tokio::sync::OnceCell::new(),
            records_lock: tokio::sync::Mutex::new(()),
            outgoing_locks: Mutex::new(HashMap::new()),
            pins: Mutex::new(Vec::new()),
        }
    }

    /// Creates the staging folder and clears leftover staged bundles/snapshot indexes from crashes.
    pub async fn start(&self) -> std::io::Result<()> {
        let dir = self.staging_directory.clone();
        self.started
            .get_or_try_init(|| async move {
                tokio::task::spawn_blocking(move || {
                    fs::create_dir_all(&dir)?;
                    if let Ok(entries) = fs::read_dir(&dir) {
                        for entry in entries.flatten() {
                            if let Some(name) = entry.file_name().to_str() {
                                if is_staged_filename(name) {
                                    let _ = fs::remove_file(entry.path());
                                }
                            }
                        }
                    }
                    Ok(())
                })
                .await
                .map_err(std::io::Error::other)?
            })
            .await
            .map(|_| ())
    }

/// Inherited Git environment variables cleared before running any Git command, matching
/// Node's `REDIRECTING_GIT_VARIABLES` (`src/main/agents/git/gitStatus.ts:57-63`).
const REDIRECTING_GIT_VARIABLES: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_CEILING_DIRECTORIES",
    "GIT_PREFIX",
    "GIT_EXTERNAL_DIFF",
    "GIT_EDITOR",
    "GIT_SEQUENCE_EDITOR",
    "GIT_PAGER",
];

    async fn git(
        &self,
        cwd: &Path,
        args: &[&str],
        stdin_data: Option<&str>,
        timeout: Duration,
        extra_env: &[(&str, &str)],
    ) -> Result<String, ()> {
        let mut cmd = Command::new("git");
        // `--no-optional-locks` ensures read-only checks (`git status`) never rewrite `.git/index`.
        cmd.args(["--no-optional-locks", "-c", "core.quotePath=false"])
            .args(args)
            .current_dir(cwd)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "never")
            .env("LC_ALL", "C")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .stdin(if stdin_data.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .kill_on_drop(true);
        apply_windows_no_window(&mut cmd);
        for key in Self::REDIRECTING_GIT_VARIABLES {
            cmd.env_remove(key);
        }
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().map_err(|_| ())?;
        if let Some(data) = stdin_data {
            if let Some(mut stdin) = child.stdin.take() {
                let bytes = data.as_bytes().to_vec();
                tokio::spawn(async move {
                    let _ = stdin.write_all(&bytes).await;
                    let _ = stdin.shutdown().await;
                });
            }
        }
        let mut stdout_reader = child.stdout.take();
        let stdout_task = tokio::spawn(async move {
            let mut buf = Vec::new();
            if let Some(ref mut out) = stdout_reader {
                let _ = out.read_to_end(&mut buf).await;
            }
            buf
        });
        let status = match tokio::time::timeout(timeout, child.wait()).await {
            Ok(Ok(status)) => status,
            Ok(Err(_)) => {
                stdout_task.abort();
                return Err(());
            }
            Err(_) => {
                // On Unix send SIGTERM first so Git's own atexit lockfile cleanup can remove
                // `.bundle.lock` before falling back to SIGKILL (L2).
                #[cfg(unix)]
                if let Some(pid) = child.id() {
                    extern "C" {
                        fn kill(pid: i32, sig: i32) -> i32;
                    }
                    // SAFETY: `child` has not been reaped yet so `pid` belongs to our child.
                    unsafe {
                        let _ = kill(pid as i32, 15);
                    }
                    if tokio::time::timeout(Duration::from_millis(500), child.wait())
                        .await
                        .is_err()
                    {
                        let _ = child.start_kill();
                        let _ = child.wait().await;
                    }
                }
                #[cfg(not(unix))]
                {
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                }
                stdout_task.abort();
                return Err(());
            }
        };
        let stdout = stdout_task.await.unwrap_or_default();
        if !status.success() {
            return Err(());
        }
        Ok(String::from_utf8_lossy(&stdout).into_owned())
    }

    async fn is_repository(&self, folder: &Path) -> bool {
        if !folder.is_dir() {
            return false;
        }
        self.git(
            folder,
            &["rev-parse", "--is-inside-work-tree", "--git-dir"],
            None,
            Duration::from_secs(30),
            &[],
        )
        .await
        .is_ok_and(|out| !out.is_empty())
    }

    async fn ref_commit(&self, repository: &Path, ref_name: &str) -> Option<String> {
        let spec = format!("{ref_name}^{{commit}}");
        self.git(
            repository,
            &["rev-parse", "--verify", "--quiet", &spec],
            None,
            Duration::from_secs(30),
            &[],
        )
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    }

    async fn is_commit(&self, repository: &Path, oid: &str) -> bool {
        self.git(
            repository,
            &["cat-file", "-t", oid],
            None,
            Duration::from_secs(30),
            &[],
        )
        .await
        .is_ok_and(|s| s.trim() == "commit")
    }

    async fn is_symbolic(&self, repository: &Path, ref_name: &str) -> bool {
        self.git(
            repository,
            &["symbolic-ref", "--quiet", ref_name],
            None,
            Duration::from_secs(30),
            &[],
        )
        .await
        .is_ok()
    }

    /// Reads the branch and commit of a clean working copy (`branchOf`).
    pub async fn branch_of(&self, working_copy: &Path) -> Result<BranchSource, Value> {
        if !self.is_repository(working_copy).await {
            return Err(refusal_json("not-a-repository", words::NOT_A_REPOSITORY));
        }
        let status = self
            .git(
                working_copy,
                &[
                    "status",
                    "--porcelain",
                    "--untracked-files=normal",
                    "--ignore-submodules=none",
                ],
                None,
                Duration::from_secs(60),
                &[],
            )
            .await
            .map_err(|_| refusal_json("failed", words::FAILED))?;
        if !status.trim().is_empty() {
            return Err(refusal_json("uncommitted", words::UNCOMMITTED));
        }
        let branch = self
            .git(
                working_copy,
                &["symbolic-ref", "--quiet", "--short", "HEAD"],
                None,
                Duration::from_secs(30),
                &[],
            )
            .await
            .map_err(|_| refusal_json("not-on-branch", words::NOT_ON_BRANCH))?
            .trim()
            .to_string();
        if !is_valid_branch_name(&branch) {
            return Err(refusal_json("unsupported", words::BRANCH_NAME));
        }
        let commit = self
            .git(
                working_copy,
                &["rev-parse", "--verify", "HEAD^{commit}"],
                None,
                Duration::from_secs(30),
                &[],
            )
            .await
            .map_err(|_| refusal_json("failed", words::FAILED))?
            .trim()
            .to_string();
        if !is_valid_commit_id(&commit) {
            return Err(refusal_json("failed", words::FAILED));
        }
        Ok(BranchSource {
            branch,
            commit,
            snapshot: None,
        })
    }

    /// Reads `branch_of` or `snapshot_of` (or a previously pinned snapshot).
    pub async fn source_of(
        &self,
        working_copy: &Path,
        snapshot: bool,
        pinned: Option<&str>,
    ) -> Result<BranchSource, Value> {
        if snapshot {
            if let Some(pin_id) = pinned {
                let wc = working_copy.to_path_buf();
                let resolved = tokio::task::spawn_blocking(move || {
                    fs::canonicalize(&wc).unwrap_or(wc)
                })
                .await
                .unwrap_or_else(|_| working_copy.to_path_buf());
                let now = Instant::now();
                let mut pins = self.pins.lock().unwrap();
                pins.retain(|(_, p)| p.expires_at > now);
                if let Some((_, held)) = pins.iter().find(|(id, _)| id == pin_id) {
                    if held.working_copy == resolved {
                        return Ok(held.source.clone());
                    }
                }
                return Err(refusal_json("failed", words::SNAPSHOT_GONE));
            }
            return self.snapshot_of(working_copy).await;
        }
        self.branch_of(working_copy).await
    }

    /// Pins a check snapshot of `working_copy` for a later move (`pin`).
    pub async fn pin(&self, working_copy: &Path) -> Result<(String, BranchSource), Value> {
        let source = self.snapshot_of(working_copy).await?;
        let wc = working_copy.to_path_buf();
        let resolved = tokio::task::spawn_blocking(move || fs::canonicalize(&wc).unwrap_or(wc))
            .await
            .unwrap_or_else(|_| working_copy.to_path_buf());
        let pinned = uuid::Uuid::new_v4().to_string();
        let now = Instant::now();
        let mut pins = self.pins.lock().unwrap();
        pins.retain(|(_, p)| p.expires_at > now);
        pins.push((
            pinned.clone(),
            PinnedSnapshot {
                working_copy: resolved,
                source: source.clone(),
                expires_at: now + SNAPSHOT_PIN_TTL,
            },
        ));
        while pins.len() > SNAPSHOTS_PINNED_MAX {
            pins.remove(0);
        }
        Ok((pinned, source))
    }

    pub fn unpin(&self, pinned: &str) {
        self.pins.lock().unwrap().retain(|(id, _)| id != pinned);
    }

    async fn dirty_submodule(&self, working_copy: &Path) -> Result<bool, ()> {
        let output = self
            .git(
                working_copy,
                &[
                    "status",
                    "--porcelain=v2",
                    "--untracked-files=normal",
                    "--ignore-submodules=none",
                ],
                None,
                Duration::from_secs(60),
                &[],
            )
            .await?;
        Ok(output.lines().any(|line| {
            let mut parts = line.split(' ');
            let kind = parts.next().unwrap_or("");
            let _xy = parts.next();
            let sub = parts.next().unwrap_or("");
            (kind == "1" || kind == "2")
                && sub.starts_with('S')
                && (sub.as_bytes().get(2) == Some(&b'M') || sub.as_bytes().get(3) == Some(&b'U'))
        }))
    }

    /// Takes a test-run snapshot commit from a temporary index copy without touching the working tree (`snapshotOf`).
    pub async fn snapshot_of(&self, working_copy: &Path) -> Result<BranchSource, Value> {
        if !self.is_repository(working_copy).await {
            return Err(refusal_json("not-a-repository", words::NOT_A_REPOSITORY));
        }
        self.start()
            .await
            .map_err(|_| refusal_json("failed", words::FAILED))?;
        let index_path = self
            .staging_directory
            .join(format!("{}.snapshot.index", uuid::Uuid::new_v4()));
        struct TempIndexGuard(PathBuf);
        impl Drop for TempIndexGuard {
            fn drop(&mut self) {
                let _ = fs::remove_file(&self.0);
                let mut lock = self.0.as_os_str().to_os_string();
                lock.push(".lock");
                let _ = fs::remove_file(PathBuf::from(lock));
            }
        }
        let _guard = TempIndexGuard(index_path.clone());

        let branch = self
            .git(
                working_copy,
                &["symbolic-ref", "--quiet", "--short", "HEAD"],
                None,
                Duration::from_secs(30),
                &[],
            )
            .await
            .map_err(|_| refusal_json("not-on-branch", words::NOT_ON_BRANCH))?
            .trim()
            .to_string();
        if !is_valid_branch_name(&branch) {
            return Err(refusal_json("unsupported", words::BRANCH_NAME));
        }
        let head = self
            .git(
                working_copy,
                &["rev-parse", "--verify", "HEAD^{commit}"],
                None,
                Duration::from_secs(30),
                &[],
            )
            .await
            .map_err(|_| refusal_json("failed", words::FAILED))?
            .trim()
            .to_string();
        if !is_valid_commit_id(&head) {
            return Err(refusal_json("failed", words::FAILED));
        }
        let status = self
            .git(
                working_copy,
                &[
                    "status",
                    "--porcelain",
                    "--untracked-files=normal",
                    "--ignore-submodules=none",
                ],
                None,
                Duration::from_secs(60),
                &[],
            )
            .await
            .map_err(|_| refusal_json("failed", words::FAILED))?;
        if status.trim().is_empty() {
            return Ok(BranchSource {
                branch,
                commit: head,
                snapshot: None,
            });
        }
        if self
            .dirty_submodule(working_copy)
            .await
            .map_err(|_| refusal_json("failed", words::FAILED))?
        {
            return Err(refusal_json("uncommitted", words::SUBMODULE_CHANGES));
        }
        let top_str = self
            .git(
                working_copy,
                &["rev-parse", "--show-toplevel"],
                None,
                Duration::from_secs(30),
                &[],
            )
            .await
            .map_err(|_| refusal_json("failed", words::FAILED))?
            .trim()
            .to_string();
        let top = PathBuf::from(&top_str);
        let untracked_raw = self
            .git(
                &top,
                &["ls-files", "--others", "--exclude-standard", "-z"],
                None,
                Duration::from_secs(60),
                &[],
            )
            .await
            .map_err(|_| refusal_json("failed", words::FAILED))?;
        let untracked_all: Vec<String> = untracked_raw
            .split('\0')
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .collect();
        let real_index_rel = self
            .git(
                &top,
                &["rev-parse", "--git-path", "index"],
                None,
                Duration::from_secs(30),
                &[],
            )
            .await
            .map_err(|_| refusal_json("failed", words::FAILED))?
            .trim()
            .to_string();
        let real_index = top.join(real_index_rel);
        let index_dst = index_path.clone();
        let copy_ok = tokio::task::spawn_blocking(move || match fs::copy(&real_index, &index_dst) {
            Ok(_) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        })
        .await;
        if !matches!(copy_ok, Ok(Ok(()))) {
            return Err(refusal_json("failed", words::FAILED));
        }
        let index_str = index_path.to_string_lossy().into_owned();
        let env = [("GIT_INDEX_FILE", index_str.as_str())];
        self.git(&top, &["add", "-A", "--", "."], None, Duration::from_secs(300), &env)
            .await
            .map_err(|_| refusal_json("failed", words::FAILED))?;
        let tree = self
            .git(&top, &["write-tree"], None, Duration::from_secs(60), &env)
            .await
            .map_err(|_| refusal_json("failed", words::FAILED))?
            .trim()
            .to_string();
        let identity = [
            ("GIT_AUTHOR_NAME", "Sotto"),
            ("GIT_AUTHOR_EMAIL", "sotto@localhost"),
            ("GIT_COMMITTER_NAME", "Sotto"),
            ("GIT_COMMITTER_EMAIL", "sotto@localhost"),
        ];
        let commit = self
            .git(
                &top,
                &["commit-tree", "--no-gpg-sign", &tree, "-p", &head, "-F", "-"],
                Some(SNAPSHOT_MESSAGE),
                Duration::from_secs(60),
                &identity,
            )
            .await
            .map_err(|_| refusal_json("failed", words::FAILED))?
            .trim()
            .to_string();
        if !is_valid_commit_id(&commit) {
            return Err(refusal_json("failed", words::FAILED));
        }
        let untracked_count = untracked_all.len();
        let untracked = untracked_all
            .into_iter()
            .take(SNAPSHOT_UNTRACKED_LISTED)
            .collect();
        Ok(BranchSource {
            branch,
            commit,
            snapshot: Some(SnapshotCarried {
                untracked,
                untracked_count,
            }),
        })
    }

    /// Reads the receiver's newest branch/remote/incoming tips (`tips`).
    pub async fn tips(&self, repository: &Path) -> Result<Vec<String>, Value> {
        if !self.is_repository(repository).await {
            return Err(refusal_json("not-a-repository", words::NOT_A_REPOSITORY));
        }
        let count_arg = format!("--count={}", BRANCH_TIPS_MAX * 2);
        let output = self
            .git(
                repository,
                &[
                    "for-each-ref",
                    "--sort=-committerdate",
                    &count_arg,
                    "--format=%(objectname)",
                    "refs/heads",
                    "refs/remotes",
                    "refs/sotto/incoming",
                ],
                None,
                Duration::from_secs(30),
                &[],
            )
            .await
            .map_err(|_| refusal_json("failed", words::FAILED))?;
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for line in output.lines() {
            let trimmed = line.trim();
            if is_valid_commit_id(trimmed) && seen.insert(trimmed.to_string()) {
                out.push(trimmed.to_string());
                if out.len() >= BRANCH_TIPS_MAX {
                    break;
                }
            }
        }
        Ok(out)
    }

    async fn present(&self, repository: &Path, commits: &[String]) -> Result<Vec<String>, ()> {
        let wanted: Vec<&str> = commits
            .iter()
            .map(String::as_str)
            .filter(|c| is_valid_commit_id(c))
            .collect();
        if wanted.is_empty() {
            return Ok(Vec::new());
        }
        let stdin = format!("{}\n", wanted.join("\n"));
        let output = self
            .git(
                repository,
                &["cat-file", "--batch-check=%(objectname) %(objecttype)"],
                Some(&stdin),
                Duration::from_secs(30),
                &[],
            )
            .await?;
        Ok(output
            .lines()
            .filter_map(|line| {
                let mut parts = line.trim().split(' ');
                let oid = parts.next()?;
                let kind = parts.next()?;
                (kind == "commit").then(|| oid.to_string())
            })
            .collect())
    }

    async fn disk_usage(&self, repository: &Path, commit: &str, bases: &[String]) -> Option<u64> {
        let stdin: String = bases.iter().map(|b| format!("^{b}\n")).collect();
        let output = self
            .git(
                repository,
                &["rev-list", "--objects", "--disk-usage", commit, "--stdin"],
                Some(&stdin),
                Duration::from_secs(120),
                &[],
            )
            .await
            .ok()?;
        output.trim().parse::<u64>().ok()
    }

    fn outgoing_lock_for(&self, move_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut map = self.outgoing_locks.lock().unwrap();
        Arc::clone(
            map.entry(move_id.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    /// Stages a Git bundle of `commit` excluding `bases`, or answers `Present` (`prepare`).
    pub async fn prepare(
        &self,
        repository: &Path,
        move_id: &str,
        commit: &str,
        bases: &[String],
    ) -> PrepareResult {
        if self.start().await.is_err() {
            return PrepareResult::Refused(refusal_json("failed", words::FAILED));
        }
        let path = self.staged_path(move_id, "out");
        let Ok(present_bases) = self.present(repository, bases).await else {
            return PrepareResult::Refused(refusal_json("failed", words::FAILED));
        };
        let bases_stdin: String = present_bases.iter().map(|b| format!("^{b}\n")).collect();
        if !present_bases.is_empty() {
            match self
                .git(
                    repository,
                    &["rev-list", "--count", commit, "--stdin"],
                    Some(&bases_stdin),
                    Duration::from_secs(120),
                    &[],
                )
                .await
            {
                Ok(out) if out.trim() == "0" => return PrepareResult::Present,
                Ok(_) => {}
                Err(_) => return PrepareResult::Refused(refusal_json("failed", words::FAILED)),
            }
        }
        if let Some(estimate) = self.disk_usage(repository, commit, &present_bases).await {
            if estimate > self.max_bytes {
                return PrepareResult::Refused(refusal_json(
                    "too-large",
                    words::too_large(estimate, self.max_bytes),
                ));
            }
        }

        let _cleanup = OutgoingLockCleanup {
            locks: &self.outgoing_locks,
            move_id: move_id.to_string(),
            lock: self.outgoing_lock_for(move_id),
        };
        let _guard = _cleanup.lock.lock().await;
        let out_ref = outgoing_ref(move_id);
        if self.is_symbolic(repository, &out_ref).await {
            return PrepareResult::Refused(refusal_json("failed", words::OUTGOING_REF_CHANGED));
        }
        if self
            .git(
                repository,
                &["update-ref", "--no-deref", &out_ref, commit],
                None,
                Duration::from_secs(30),
                &[],
            )
            .await
            .is_err()
        {
            return PrepareResult::Refused(refusal_json("failed", words::FAILED));
        }
        let path_str = path.to_string_lossy().into_owned();
        let create_res = self
            .git(
                repository,
                &["bundle", "create", "--quiet", &path_str, &out_ref, "--stdin"],
                Some(&bases_stdin),
                BRANCH_BUNDLE_GIT_TIMEOUT,
                &[],
            )
            .await;
        let _ = self
            .git(
                repository,
                &["update-ref", "--no-deref", "-d", &out_ref],
                None,
                Duration::from_secs(30),
                &[],
            )
            .await;
        drop(_guard);
        drop(_cleanup);

        if create_res.is_err() {
            let _ = fs::remove_file(&path);
            let _ = fs::remove_file(lock_path_of(&path));
            return PrepareResult::Refused(refusal_json("failed", words::FAILED));
        }
        let Ok(meta) = fs::metadata(&path) else {
            let _ = fs::remove_file(&path);
            let _ = fs::remove_file(lock_path_of(&path));
            return PrepareResult::Refused(refusal_json("failed", words::FAILED));
        };
        let size = meta.len();
        if size > self.max_bytes {
            let _ = fs::remove_file(&path);
            let _ = fs::remove_file(lock_path_of(&path));
            return PrepareResult::Refused(refusal_json(
                "too-large",
                words::too_large(size, self.max_bytes),
            ));
        }
        let path_for_hash = path.clone();
        let sha256 = match tokio::task::spawn_blocking(move || file_sha256(&path_for_hash)).await {
            Ok(Ok(hash)) => hash,
            _ => {
                let _ = fs::remove_file(&path);
                let _ = fs::remove_file(lock_path_of(&path));
                return PrepareResult::Refused(refusal_json("failed", words::FAILED));
            }
        };
        PrepareResult::Sending(PreparedBundle { path, size, sha256 })
    }

    pub async fn read_chunk(&self, path: &Path, offset: u64) -> std::io::Result<Vec<u8>> {
        let p = path.to_path_buf();
        tokio::task::spawn_blocking(move || {
            let mut file = File::open(&p)?;
            file.seek(SeekFrom::Start(offset))?;
            let mut buf = vec![0u8; BRANCH_BUNDLE_CHUNK_BYTES];
            let mut total = 0;
            while total < buf.len() {
                let n = file.read(&mut buf[total..])?;
                if n == 0 {
                    break;
                }
                total += n;
            }
            buf.truncate(total);
            Ok(buf)
        })
        .await
        .map_err(std::io::Error::other)?
    }

    pub fn discard(&self, prepared: &PreparedBundle) {
        let _ = fs::remove_file(&prepared.path);
        let _ = fs::remove_file(lock_path_of(&prepared.path));
    }

    async fn record(&self, move_id: &str, commit: &str, ref_name: &str) -> std::io::Result<()> {
        let _guard = self.records_lock.lock().await;
        let path = self.records_path.clone();
        let move_id = move_id.to_string();
        let commit = commit.to_string();
        let ref_name = ref_name.to_string();
        tokio::task::spawn_blocking(move || {
            let mut records = read_records_file(&path, true)?;
            records.moves.insert(
                move_id,
                MoveRecordEntry {
                    commit,
                    ref_name,
                    at: now_iso(),
                },
            );
            if records.moves.len() > RECORDS_MAX {
                let mut by_time: Vec<(String, String)> = records
                    .moves
                    .iter()
                    .map(|(id, entry)| (id.clone(), entry.at.clone()))
                    .collect();
                by_time.sort_by(|a, b| a.1.cmp(&b.1));
                let drop_count = by_time.len() - RECORDS_MAX;
                for (old_id, _) in by_time.into_iter().take(drop_count) {
                    records.moves.remove(&old_id);
                }
            }
            write_atomic_json(&path, &records)
        })
        .await
        .map_err(std::io::Error::other)?
    }

    async fn landed(
        &self,
        repository: &Path,
        move_id: &str,
        ref_name: &str,
        commit: &str,
    ) -> Option<Value> {
        let record = {
            let _guard = self.records_lock.lock().await;
            let path = self.records_path.clone();
            let id = move_id.to_string();
            match tokio::task::spawn_blocking(move || read_records_file(&path, true)).await {
                Ok(Ok(records)) => records.moves.get(&id).cloned(),
                _ => return Some(refusal_json("failed", words::FAILED)),
            }
        };
        if let Some(ref rec) = record {
            if rec.commit != commit || rec.ref_name != ref_name {
                return Some(refusal_json("move-differs", words::MOVE_DIFFERS));
            }
        }
        if self.is_symbolic(repository, ref_name).await {
            return Some(refusal_json("move-differs", words::MOVE_DIFFERS));
        }
        let existing = self.ref_commit(repository, ref_name).await?;
        if record.is_some() && existing == commit {
            let prefix = format!("refs/sotto/incoming/{move_id}/");
            let branch = ref_name.strip_prefix(&prefix).unwrap_or("").to_string();
            return Some(
                BranchMoved::new(
                    move_id.to_string(),
                    branch,
                    commit.to_string(),
                    ref_name.to_string(),
                )
                .to_json(),
            );
        }
        Some(refusal_json("move-differs", words::MOVE_DIFFERS))
    }

    async fn admit(
        &self,
        repository: &Path,
        move_id: &str,
        branch: &str,
        commit: &str,
    ) -> Option<Value> {
        if !self.is_repository(repository).await {
            return Some(refusal_json("not-a-repository", words::NOT_A_REPOSITORY));
        }
        let ref_name = incoming_ref(move_id, branch);
        if self
            .git(
                repository,
                &["check-ref-format", &ref_name],
                None,
                Duration::from_secs(30),
                &[],
            )
            .await
            .is_err()
        {
            return Some(refusal_json("unsupported", words::BRANCH_NAME));
        }
        self.landed(repository, move_id, &ref_name, commit).await
    }

    async fn create_ref(
        &self,
        repository: &Path,
        move_id: &str,
        branch: &str,
        commit: &str,
    ) -> Value {
        let ref_name = incoming_ref(move_id, branch);
        if !self.is_commit(repository, commit).await {
            return refusal_json("not-whole", words::NOT_WHOLE);
        }
        if self.is_symbolic(repository, &ref_name).await {
            return refusal_json("move-differs", words::MOVE_DIFFERS);
        }
        let _ = self
            .git(
                repository,
                &["update-ref", "--no-deref", &ref_name, commit, ""],
                None,
                Duration::from_secs(30),
                &[],
            )
            .await;
        if self.ref_commit(repository, &ref_name).await.as_deref() == Some(commit) {
            BranchMoved::new(
                move_id.to_string(),
                branch.to_string(),
                commit.to_string(),
                ref_name,
            )
            .to_json()
        } else {
            refusal_json("move-differs", words::MOVE_DIFFERS)
        }
    }

    /// Starts staging an incoming bundle (`receive`).
    pub async fn receive(
        &self,
        repository: &Path,
        move_id: &str,
        branch: &str,
        commit: &str,
        size: u64,
        sha256: &str,
    ) -> Result<Arc<IncomingBundle>, Value> {
        if self.start().await.is_err() {
            return Err(refusal_json("failed", words::FAILED));
        }
        if let Some(early) = self.admit(repository, move_id, branch, commit).await {
            return Err(early);
        }
        if size > self.max_bytes {
            return Err(refusal_json(
                "too-large",
                words::too_large(size, self.max_bytes),
            ));
        }
        let path = self.staged_path(move_id, "in");
        let file = match OpenOptions::new().create_new(true).write(true).open(&path) {
            Ok(f) => f,
            Err(_) => return Err(refusal_json("busy", words::BUSY)),
        };
        Ok(Arc::new(IncomingBundle::new(
            move_id.to_string(),
            repository.to_path_buf(),
            branch.to_string(),
            commit.to_string(),
            size,
            sha256.to_string(),
            path,
            file,
        )))
    }

    /// Lands a move whose commit `repository` already holds (`receiveRef`).
    pub async fn receive_ref(
        &self,
        repository: &Path,
        move_id: &str,
        branch: &str,
        commit: &str,
        fence: Arc<MoveFence>,
    ) -> Value {
        if let Some(early) = self.admit(repository, move_id, branch, commit).await {
            return early;
        }
        if !self.is_commit(repository, commit).await {
            return refusal_json("not-whole", words::NOT_WHOLE);
        }
        let missing = self
            .git(
                repository,
                &["rev-list", "--count", commit, "--not", "--all"],
                None,
                Duration::from_secs(60),
                &[],
            )
            .await
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if missing != "0" {
            return refusal_json("not-whole", words::NOT_WHOLE);
        }
        if fence.cancelled() {
            return refusal_json("cut-off", words::CUT_OFF);
        }
        let ref_name = incoming_ref(move_id, branch);
        if self.record(move_id, commit, &ref_name).await.is_err() {
            return refusal_json("failed", words::FAILED);
        }
        MoveFence::land(&[fence], || {
            self.create_ref(repository, move_id, branch, commit)
        })
        .await
        .unwrap_or_else(|| refusal_json("cut-off", words::CUT_OFF))
    }

    /// Verifies, unbundles, records, and lands a completed `IncomingBundle` (`finish`).
    pub async fn finish(
        &self,
        incoming: &Arc<IncomingBundle>,
        extra_fence: Option<Arc<MoveFence>>,
    ) -> Value {
        let mut fences = vec![Arc::clone(&incoming.fence)];
        if let Some(f) = extra_fence {
            fences.push(f);
        }
        let res = self.finish_inner(incoming, &fences).await;
        let _ = fs::remove_file(&incoming.path);
        res
    }

    async fn finish_inner(&self, incoming: &Arc<IncomingBundle>, fences: &[Arc<MoveFence>]) -> Value {
        incoming.close().await;
        if incoming.digest().await.as_deref() != Some(incoming.sha256.as_str()) {
            return refusal_json("not-whole", words::NOT_WHOLE);
        }
        let path_str = incoming.path.to_string_lossy().into_owned();
        if self
            .git(
                &incoming.repository,
                &["bundle", "verify", "--quiet", &path_str],
                None,
                Duration::from_secs(120),
                &[],
            )
            .await
            .is_err()
        {
            return refusal_json("not-whole", words::NOT_WHOLE);
        }
        let Ok(heads_out) = self
            .git(
                &incoming.repository,
                &["bundle", "list-heads", &path_str],
                None,
                Duration::from_secs(30),
                &[],
            )
            .await
        else {
            return refusal_json("failed", words::FAILED);
        };
        let heads: Vec<&str> = heads_out
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        let expected_head = format!("{} {}", incoming.commit, outgoing_ref(&incoming.move_id));
        if heads.len() != 1 || heads[0] != expected_head {
            return refusal_json("not-whole", words::NOT_WHOLE);
        }
        let ref_name = incoming_ref(&incoming.move_id, &incoming.branch);
        if let Some(already) = self
            .landed(&incoming.repository, &incoming.move_id, &ref_name, &incoming.commit)
            .await
        {
            return already;
        }
        if fences.iter().any(|f| f.cancelled()) {
            return refusal_json("cut-off", words::CUT_OFF);
        }
        if self
            .git(
                &incoming.repository,
                &["bundle", "unbundle", &path_str],
                None,
                BRANCH_BUNDLE_GIT_TIMEOUT,
                &[],
            )
            .await
            .is_err()
        {
            return refusal_json("failed", words::FAILED);
        }
        if !self.is_commit(&incoming.repository, &incoming.commit).await {
            return refusal_json("not-whole", words::NOT_WHOLE);
        }
        if fences.iter().any(|f| f.cancelled()) {
            return refusal_json("cut-off", words::CUT_OFF);
        }
        if self
            .record(&incoming.move_id, &incoming.commit, &ref_name)
            .await
            .is_err()
        {
            return refusal_json("failed", words::FAILED);
        }
        MoveFence::land(fences, || {
            self.create_ref(
                &incoming.repository,
                &incoming.move_id,
                &incoming.branch,
                &incoming.commit,
            )
        })
        .await
        .unwrap_or_else(|| refusal_json("cut-off", words::CUT_OFF))
    }

    pub async fn abandon(&self, incoming: &Arc<IncomingBundle>) {
        incoming.fence.cancel().await;
        incoming.close().await;
        let _ = fs::remove_file(&incoming.path);
    }

    /// Lands a branch between two folders on the same machine (`copy`).
    pub async fn copy(
        &self,
        from: &Path,
        source: &BranchSource,
        repository: &Path,
        move_id: &str,
        fence: Arc<MoveFence>,
    ) -> Value {
        let attach_snapshot = |mut val: Value| -> Value {
            if val.get("type").and_then(Value::as_str) == Some("moved") {
                if let (Some(snap), Some(obj)) = (&source.snapshot, val.as_object_mut()) {
                    obj.insert(
                        "snapshot".into(),
                        serde_json::to_value(snap).unwrap_or(Value::Null),
                    );
                }
            }
            val
        };
        if fence.cancelled() {
            return refusal_json("cut-off", words::CUT_OFF);
        }
        let tips = match self.tips(repository).await {
            Ok(t) => t,
            Err(refusal) => return refusal,
        };
        let prepared = match self.prepare(from, move_id, &source.commit, &tips).await {
            PrepareResult::Refused(refusal) => return refusal,
            PrepareResult::Present => {
                return attach_snapshot(
                    self.receive_ref(repository, move_id, &source.branch, &source.commit, fence)
                        .await,
                );
            }
            PrepareResult::Sending(p) => p,
        };

        let result = async {
            if fence.cancelled() {
                return refusal_json("cut-off", words::CUT_OFF);
            }
            let incoming = match self
                .receive(
                    repository,
                    move_id,
                    &source.branch,
                    &source.commit,
                    prepared.size,
                    &prepared.sha256,
                )
                .await
            {
                Ok(inc) => inc,
                Err(early) => return attach_snapshot(early),
            };
            let mut offset = 0u64;
            while offset < prepared.size {
                if fence.cancelled() {
                    self.abandon(&incoming).await;
                    return refusal_json("cut-off", words::CUT_OFF);
                }
                let Ok(chunk) = self.read_chunk(&prepared.path, offset).await else {
                    self.abandon(&incoming).await;
                    return refusal_json("failed", words::FAILED);
                };
                if chunk.is_empty() {
                    self.abandon(&incoming).await;
                    return refusal_json("not-whole", words::NOT_WHOLE);
                }
                let chunk_len = chunk.len() as u64;
                match incoming.write(offset, chunk).await {
                    Ok(_) => offset += chunk_len,
                    Err(WriteChunkError::Invalid) => {
                        self.abandon(&incoming).await;
                        return refusal_json("not-whole", words::NOT_WHOLE);
                    }
                    Err(WriteChunkError::Io) => {
                        self.abandon(&incoming).await;
                        return refusal_json("failed", words::FAILED);
                    }
                }
            }
            attach_snapshot(self.finish(&incoming, Some(fence)).await)
        }
        .await;
        self.discard(&prepared);
        result
    }

    /// Removes incoming refs landed for `move_id` (`forget`). Best effort.
    /// Restricts `move_id` to lowercase UUIDs matching Node's `/^[0-9a-f-]{36}$/u` (N4).
    pub async fn forget(&self, repository: &Path, move_id: &str) {
        if !is_valid_lowercase_uuid(move_id) {
            return;
        }
        let prefix = format!("refs/sotto/incoming/{move_id}/");
        if let Ok(output) = self
            .git(
                repository,
                &["for-each-ref", "--format=%(refname)", &prefix],
                None,
                Duration::from_secs(30),
                &[],
            )
            .await
        {
            for ref_name in output.lines().map(str::trim).filter(|l| !l.is_empty()) {
                let _ = self
                    .git(
                        repository,
                        &["update-ref", "-d", "--no-deref", ref_name],
                        None,
                        Duration::from_secs(30),
                        &[],
                    )
                    .await;
            }
        }
    }

    fn staged_path(&self, move_id: &str, way: &str) -> PathBuf {
        self.staging_directory
            .join(format!("{move_id}.{}.{way}.bundle", uuid::Uuid::new_v4()))
    }
}

/// Reads `branch-moves.json`, matching Node's `AtomicJsonStore`:
/// - `NotFound` returns an empty default record.
/// - Non-`NotFound` I/O errors propagate so unreadable files are never silently overwritten.
/// - Corrupt JSON or unexpected version is backed up to `<path>.corrupt-<ms>-<uuid>` before
///   resetting when `recover` is true (N3).
fn read_records_file(path: &Path, recover: bool) -> std::io::Result<MoveRecordsFile> {
    let raw = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(MoveRecordsFile::default());
        }
        Err(err) => return Err(err),
    };
    if let Ok(records) = serde_json::from_str::<MoveRecordsFile>(&raw) {
        if records.v == 1 {
            return Ok(records);
        }
    }
    if recover {
        let ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let mut backup = path.as_os_str().to_os_string();
        backup.push(format!(".corrupt-{ms}-{}", uuid::Uuid::new_v4()));
        let backup_path = PathBuf::from(backup);
        if fs::copy(path, &backup_path).is_err() {
            let _ = fs::rename(path, &backup_path);
        }
    }
    Ok(MoveRecordsFile::default())
}

fn file_sha256(path: &Path) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// Callback interface resolving a project or thread folder by Sotto ID (`BranchMoveFolders`).
pub trait BranchMoveFolders: Send + Sync {
    fn project_folder<'a>(&'a self, project_id: &'a str) -> crate::BoxFuture<'a, Option<PathBuf>>;
    fn thread_folder<'a>(&'a self, thread_id: &'a str) -> crate::BoxFuture<'a, Option<PathBuf>>;
}

#[derive(Clone)]
struct Transfer {
    attempt_id: u64,
    owner_conn: u64,
    incoming: Option<Arc<IncomingBundle>>,
    outgoing: Option<PreparedBundle>,
    fence: Option<Arc<MoveFence>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReserveError {
    CutOff,
    Busy,
}

impl ReserveError {
    fn into_refusal(self) -> Value {
        match self {
            Self::CutOff => refusal_json("cut-off", words::CUT_OFF),
            Self::Busy => refusal_json("busy", words::BUSY),
        }
    }
}

struct SlotGuard<'a> {
    moves: &'a HostBranchMoves,
    move_id: String,
    attempt_id: u64,
    active: bool,
}

impl<'a> SlotGuard<'a> {
    fn new(moves: &'a HostBranchMoves, move_id: String, attempt_id: u64) -> Self {
        Self {
            moves,
            move_id,
            attempt_id,
            active: true,
        }
    }

    fn disarm(&mut self) {
        self.active = false;
    }
}

impl Drop for SlotGuard<'_> {
    fn drop(&mut self) {
        if self.active {
            self.moves.release(&self.move_id, self.attempt_id);
        }
    }
}

/// Host I/O error surfaced as protocol `unavailable` without dropping the staged transfer (N2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BranchMoveUnavailable;

/// Per-host branch move transfer manager (`HostBranchMoves`, `src/host/branchMoves.ts:13-161`).
pub struct HostBranchMoves {
    bundles: Arc<BranchBundles>,
    transfers: Mutex<HashMap<String, Transfer>>,
    next_attempt: AtomicU64,
    closed: AtomicBool,
}

impl HostBranchMoves {
    pub fn new(bundles: Arc<BranchBundles>) -> Self {
        Self {
            bundles,
            transfers: Mutex::new(HashMap::new()),
            next_attempt: AtomicU64::new(1),
            closed: AtomicBool::new(false),
        }
    }

    pub fn bundles(&self) -> &Arc<BranchBundles> {
        &self.bundles
    }

    pub async fn start(&self) -> std::io::Result<()> {
        self.bundles.start().await
    }

    /// Number of currently staged transfers (for tests).
    pub fn staged(&self) -> usize {
        self.transfers.lock().unwrap().len()
    }

    /// Handles one `branch-move` step for connection `owner_conn` whose disconnect signal is `gone`.
    /// Returns `Ok(value)` for normal answers and plain-English refusals, or `Err(())` for host
    /// disk I/O errors that Node's socket server surfaces as `unavailable` without dropping the
    /// staged transfer (N2).
    pub async fn handle(
        &self,
        request: HostBranchMoveRequest,
        owner_conn: u64,
        gone: &AtomicBool,
        folders: &dyn BranchMoveFolders,
    ) -> Result<Value, BranchMoveUnavailable> {
        if self.closed.load(Ordering::SeqCst) || gone.load(Ordering::SeqCst) {
            return Ok(refusal_json("cut-off", words::CUT_OFF));
        }
        match request {
            HostBranchMoveRequest::Tips { project_id } => {
                let Some(folder) = folders.project_folder(&project_id).await else {
                    return Ok(refusal_json("unknown-project", words::UNKNOWN_PROJECT));
                };
                Ok(match self.bundles.tips(&folder).await {
                    Ok(tips) => json!({ "type": "tips", "tips": tips }),
                    Err(refusal) => refusal,
                })
            }
            HostBranchMoveRequest::ReceiveBegin {
                move_id,
                project_id,
                branch,
                commit,
                size,
                sha256,
            } => {
                let Some(folder) = folders.project_folder(&project_id).await else {
                    return Ok(refusal_json("unknown-project", words::UNKNOWN_PROJECT));
                };
                let attempt_id = match self.reserve_slot(&move_id, owner_conn, gone, None) {
                    Ok(id) => id,
                    Err(err) => return Ok(err.into_refusal()),
                };
                let mut slot = SlotGuard::new(self, move_id.clone(), attempt_id);
                Ok(match self
                    .bundles
                    .receive(&folder, &move_id, &branch, &commit, size, &sha256)
                    .await
                {
                    Err(early) => early,
                    Ok(begun) => {
                        let replaced = {
                            let mut map = self.transfers.lock().unwrap();
                            if self.closed.load(Ordering::SeqCst)
                                || gone.load(Ordering::SeqCst)
                                || map.get(&move_id).is_none_or(|t| t.attempt_id != attempt_id)
                            {
                                if map.get(&move_id).is_some_and(|t| t.attempt_id == attempt_id) {
                                    map.remove(&move_id);
                                }
                                true
                            } else {
                                map.insert(
                                    move_id.clone(),
                                    Transfer {
                                        attempt_id,
                                        owner_conn,
                                        incoming: Some(Arc::clone(&begun)),
                                        outgoing: None,
                                        fence: None,
                                    },
                                );
                                false
                            }
                        };
                        if replaced {
                            self.bundles.abandon(&begun).await;
                            return Ok(refusal_json("cut-off", words::CUT_OFF));
                        }
                        slot.disarm();
                        json!({ "type": "receiving" })
                    }
                })
            }
            HostBranchMoveRequest::ReceiveChunk {
                move_id,
                offset,
                data,
            } => {
                let Some(transfer) = self.own(&move_id, owner_conn) else {
                    return Ok(refusal_json("cut-off", words::CUT_OFF));
                };
                let Some(incoming) = transfer.incoming.clone() else {
                    return Ok(refusal_json("cut-off", words::CUT_OFF));
                };
                let Ok(bytes) = LENIENT_BASE64.decode(&data) else {
                    self.drop_transfer(&move_id, &transfer).await;
                    return Ok(refusal_json("not-whole", words::NOT_WHOLE));
                };
                match incoming.write(offset, bytes).await {
                    Ok(received) => Ok(json!({ "type": "received", "bytes": received })),
                    Err(WriteChunkError::Invalid) => {
                        self.drop_transfer(&move_id, &transfer).await;
                        Ok(refusal_json("not-whole", words::NOT_WHOLE))
                    }
                    // Disk write failure: keep transfer and answer `unavailable` matching Node (N2).
                    Err(WriteChunkError::Io) => Err(BranchMoveUnavailable),
                }
            }
            HostBranchMoveRequest::ReceiveFinish { move_id } => {
                let Some(transfer) = self.own(&move_id, owner_conn) else {
                    return Ok(refusal_json("cut-off", words::CUT_OFF));
                };
                let Some(incoming) = transfer.incoming.clone() else {
                    return Ok(refusal_json("cut-off", words::CUT_OFF));
                };
                let _slot = SlotGuard::new(self, move_id.clone(), transfer.attempt_id);
                Ok(self.bundles.finish(&incoming, None).await)
            }
            HostBranchMoveRequest::ReceiveRef {
                move_id,
                project_id,
                branch,
                commit,
            } => {
                let Some(folder) = folders.project_folder(&project_id).await else {
                    return Ok(refusal_json("unknown-project", words::UNKNOWN_PROJECT));
                };
                let fence = Arc::new(MoveFence::new());
                let attempt_id =
                    match self.reserve_slot(&move_id, owner_conn, gone, Some(Arc::clone(&fence))) {
                        Ok(id) => id,
                        Err(err) => return Ok(err.into_refusal()),
                    };
                let _slot = SlotGuard::new(self, move_id.clone(), attempt_id);
                Ok(self
                    .bundles
                    .receive_ref(&folder, &move_id, &branch, &commit, fence)
                    .await)
            }
            HostBranchMoveRequest::SendBegin {
                move_id,
                thread_id,
                bases,
                snapshot,
                pinned,
            } => {
                let Some(folder) = folders.thread_folder(&thread_id).await else {
                    return Ok(refusal_json("unknown-thread", words::UNKNOWN_THREAD));
                };
                let attempt_id = match self.reserve_slot(&move_id, owner_conn, gone, None) {
                    Ok(id) => id,
                    Err(err) => return Ok(err.into_refusal()),
                };
                let mut slot = SlotGuard::new(self, move_id.clone(), attempt_id);
                let source = match self
                    .bundles
                    .source_of(&folder, snapshot, pinned.as_deref())
                    .await
                {
                    Ok(s) => s,
                    Err(refusal) => return Ok(refusal),
                };
                Ok(match self
                    .bundles
                    .prepare(&folder, &move_id, &source.commit, &bases)
                    .await
                {
                    PrepareResult::Present => {
                        let mut out = json!({
                            "type": "present",
                            "branch": source.branch,
                            "commit": source.commit,
                        });
                        if let Some(snap) = source.snapshot {
                            out["snapshot"] = serde_json::to_value(snap).unwrap_or(Value::Null);
                        }
                        out
                    }
                    PrepareResult::Refused(refusal) => refusal,
                    PrepareResult::Sending(prepared) => {
                        let cut = {
                            let mut map = self.transfers.lock().unwrap();
                            if self.closed.load(Ordering::SeqCst)
                                || gone.load(Ordering::SeqCst)
                                || map.get(&move_id).is_none_or(|t| t.attempt_id != attempt_id)
                            {
                                if map.get(&move_id).is_some_and(|t| t.attempt_id == attempt_id) {
                                    map.remove(&move_id);
                                }
                                true
                            } else {
                                map.insert(
                                    move_id.clone(),
                                    Transfer {
                                        attempt_id,
                                        owner_conn,
                                        incoming: None,
                                        outgoing: Some(prepared.clone()),
                                        fence: None,
                                    },
                                );
                                false
                            }
                        };
                        if cut {
                            self.bundles.discard(&prepared);
                            return Ok(refusal_json("cut-off", words::CUT_OFF));
                        }
                        slot.disarm();
                        let mut out = json!({
                            "type": "sending",
                            "branch": source.branch,
                            "commit": source.commit,
                            "size": prepared.size,
                            "sha256": prepared.sha256,
                        });
                        if let Some(snap) = source.snapshot {
                            out["snapshot"] = serde_json::to_value(snap).unwrap_or(Value::Null);
                        }
                        out
                    }
                })
            }
            HostBranchMoveRequest::Copy {
                move_id,
                thread_id,
                project_id,
                snapshot,
            } => {
                let Some(from) = folders.thread_folder(&thread_id).await else {
                    return Ok(refusal_json("unknown-thread", words::UNKNOWN_THREAD));
                };
                let Some(repository) = folders.project_folder(&project_id).await else {
                    return Ok(refusal_json("unknown-project", words::UNKNOWN_PROJECT));
                };
                let fence = Arc::new(MoveFence::new());
                let attempt_id =
                    match self.reserve_slot(&move_id, owner_conn, gone, Some(Arc::clone(&fence))) {
                        Ok(id) => id,
                        Err(err) => return Ok(err.into_refusal()),
                    };
                let _slot = SlotGuard::new(self, move_id.clone(), attempt_id);
                Ok(match self.bundles.source_of(&from, snapshot, None).await {
                    Err(refusal) => refusal,
                    Ok(source) => {
                        if self.closed.load(Ordering::SeqCst)
                            || gone.load(Ordering::SeqCst)
                            || fence.cancelled()
                        {
                            refusal_json("cut-off", words::CUT_OFF)
                        } else {
                            self.bundles
                                .copy(&from, &source, &repository, &move_id, fence)
                                .await
                        }
                    }
                })
            }
            HostBranchMoveRequest::Forget {
                move_id,
                project_id,
            } => {
                if let Some(folder) = folders.project_folder(&project_id).await {
                    let active = self.transfers.lock().unwrap().contains_key(&move_id);
                    if !active {
                        self.bundles.forget(&folder, &move_id).await;
                    }
                }
                Ok(Value::Null)
            }
            HostBranchMoveRequest::SendChunk { move_id, offset } => {
                let Some(outgoing) = self.own(&move_id, owner_conn).and_then(|t| t.outgoing) else {
                    return Ok(refusal_json("cut-off", words::CUT_OFF));
                };
                if offset >= outgoing.size {
                    return Ok(refusal_json("cut-off", words::CUT_OFF));
                }
                match self.bundles.read_chunk(&outgoing.path, offset).await {
                    Ok(chunk) => Ok(json!({
                        "type": "chunk",
                        "data": STANDARD.encode(chunk),
                    })),
                    // Disk read failure: keep transfer and answer `unavailable` matching Node (N2).
                    Err(_) => Err(BranchMoveUnavailable),
                }
            }
            HostBranchMoveRequest::End { move_id } => {
                if let Some(transfer) = self.own(&move_id, owner_conn) {
                    self.drop_transfer(&move_id, &transfer).await;
                }
                Ok(Value::Null)
            }
        }
    }

    /// Atomically checks `closed`/`gone`, checks `BRANCH_TRANSFERS_MAX`, and reserves a slot under
    /// `self.transfers.lock()` so a concurrent `drop_connection` or `close` is totally ordered
    /// against new transfers.
    fn reserve_slot(
        &self,
        move_id: &str,
        owner_conn: u64,
        gone: &AtomicBool,
        fence: Option<Arc<MoveFence>>,
    ) -> Result<u64, ReserveError> {
        let mut map = self.transfers.lock().unwrap();
        if self.closed.load(Ordering::SeqCst) || gone.load(Ordering::SeqCst) {
            return Err(ReserveError::CutOff);
        }
        if map.contains_key(move_id) || map.len() >= BRANCH_TRANSFERS_MAX {
            return Err(ReserveError::Busy);
        }
        let attempt_id = self.next_attempt.fetch_add(1, Ordering::Relaxed);
        map.insert(
            move_id.to_string(),
            Transfer {
                attempt_id,
                owner_conn,
                incoming: None,
                outgoing: None,
                fence,
            },
        );
        Ok(attempt_id)
    }

    fn own(&self, move_id: &str, owner_conn: u64) -> Option<Transfer> {
        self.transfers
            .lock()
            .unwrap()
            .get(move_id)
            .filter(|t| t.owner_conn == owner_conn)
            .cloned()
    }

    fn release(&self, move_id: &str, attempt_id: u64) {
        let mut map = self.transfers.lock().unwrap();
        if map.get(move_id).is_some_and(|t| t.attempt_id == attempt_id) {
            map.remove(move_id);
        }
    }

    async fn drop_transfer(&self, move_id: &str, transfer: &Transfer) {
        self.release(move_id, transfer.attempt_id);
        if let Some(ref incoming) = transfer.incoming {
            self.bundles.abandon(incoming).await;
        }
        if let Some(ref fence) = transfer.fence {
            fence.cancel().await;
        }
        if let Some(ref outgoing) = transfer.outgoing {
            self.bundles.discard(outgoing);
        }
    }

    async fn drop_many(&self, transfers: Vec<Transfer>) {
        // Synchronously mark every transfer's fence ended before awaiting any in-flight landing,
        // matching Node's `Promise.all` in `dropAll` so sibling transfers cannot slip past.
        for transfer in &transfers {
            if let Some(ref incoming) = transfer.incoming {
                let _ = incoming.fence.mark_ended();
            }
            if let Some(ref fence) = transfer.fence {
                let _ = fence.mark_ended();
            }
        }
        let mut tasks = tokio::task::JoinSet::new();
        for transfer in transfers {
            let bundles = Arc::clone(&self.bundles);
            tasks.spawn(async move {
                if let Some(ref incoming) = transfer.incoming {
                    bundles.abandon(incoming).await;
                }
                if let Some(ref fence) = transfer.fence {
                    fence.cancel().await;
                }
                if let Some(ref outgoing) = transfer.outgoing {
                    bundles.discard(outgoing);
                }
            });
        }
        while tasks.join_next().await.is_some() {}
    }

    /// Drops every transfer staged by `owner_conn` when that connection closes.
    pub async fn drop_connection(&self, owner_conn: u64) {
        let mine: Vec<Transfer> = {
            let mut map = self.transfers.lock().unwrap();
            let keys: Vec<String> = map
                .iter()
                .filter(|(_, t)| t.owner_conn == owner_conn)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| map.remove(&k)).collect()
        };
        self.drop_many(mine).await;
    }

    /// Permanently closes this manager and drops all active transfers on host shutdown.
    pub async fn close(&self) {
        let all: Vec<Transfer> = {
            let mut map = self.transfers.lock().unwrap();
            self.closed.store(true, Ordering::SeqCst);
            map.drain().map(|(_, t)| t).collect()
        };
        self.drop_many(all).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct StaticFolders {
        projects: HashMap<String, PathBuf>,
        threads: HashMap<String, PathBuf>,
    }

    impl BranchMoveFolders for StaticFolders {
        fn project_folder<'a>(&'a self, project_id: &'a str) -> crate::BoxFuture<'a, Option<PathBuf>> {
            let res = self.projects.get(project_id).cloned();
            Box::pin(async move { res })
        }

        fn thread_folder<'a>(&'a self, thread_id: &'a str) -> crate::BoxFuture<'a, Option<PathBuf>> {
            let res = self.threads.get(thread_id).cloned();
            Box::pin(async move { res })
        }
    }

    fn git_sync(cwd: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.invalid")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.invalid")
            .output()
            .expect("git spawn");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[test]
    fn validates_branch_names_uuids_staged_files_and_request_schemas() {
        assert!(is_valid_branch_name("feat/rust-branch-moves"));
        assert!(!is_valid_branch_name("-bad"));
        assert!(!is_valid_branch_name("foo..bar"));
        assert!(!is_valid_branch_name("foo/.hidden"));
        assert!(!is_valid_branch_name("foo.lock"));
        assert!(!is_valid_branch_name("foo@{1}"));

        let id1 = uuid::Uuid::new_v4().to_string();
        let id2 = uuid::Uuid::new_v4().to_string();
        assert!(is_staged_filename(&format!("{id1}.{id2}.in.bundle")));
        assert!(is_staged_filename(&format!("{id1}.{id2}.out.bundle")));
        assert!(is_staged_filename(&format!("{id1}.{id2}.in.bundle.lock")));
        assert!(is_staged_filename(&format!("{id1}.{id2}.out.bundle.lock")));
        assert!(is_staged_filename(&format!("{id1}.snapshot.index")));
        assert!(is_staged_filename(&format!("{id1}.snapshot.index.lock")));
        assert!(!is_staged_filename(&format!(
            "{}.{}.in.bundle",
            id1.to_ascii_uppercase(),
            id2
        )));
        assert!(!is_staged_filename("branch-moves.json"));
        // Non-ASCII names crossing byte offset 36 must never panic.
        assert!(!is_staged_filename("ééééééééééééééééééé.in.bundle"));
        assert!(!is_valid_uuid("00000000-0000-9000-0000-000000000001"));
        assert!(is_valid_uuid("00000000-0000-0000-0000-000000000000"));
        assert!(is_valid_lowercase_uuid(&id1));
        assert!(!is_valid_lowercase_uuid(&id1.to_ascii_uppercase()));

        // Strict unknown-key rejection.
        assert!(HostBranchMoveRequest::parse(Some(&json!({
            "action": "tips",
            "projectId": "p1",
            "extra": true
        })))
        .is_none());
        assert!(HostBranchMoveRequest::parse(Some(&json!({
            "action": "tips",
            "projectId": "p1"
        })))
        .is_some());
    }

    #[tokio::test]
    async fn full_send_receive_retry_copy_snapshot_and_forget_round_trip() {
        let tmp = tempfile::tempdir().unwrap();
        let sender_repo = tmp.path().join("sender");
        let receiver_repo = tmp.path().join("receiver");
        fs::create_dir_all(&sender_repo).unwrap();
        fs::create_dir_all(&receiver_repo).unwrap();

        // Seed shared base commit in sender, clone into receiver, then commit a feature branch in sender.
        git_sync(&sender_repo, &["init", "-b", "main"]);
        fs::write(sender_repo.join("README.md"), "base\n").unwrap();
        git_sync(&sender_repo, &["add", "."]);
        git_sync(&sender_repo, &["commit", "-m", "Initial"]);
        git_sync(
            tmp.path(),
            &[
                "clone",
                sender_repo.to_str().unwrap(),
                receiver_repo.to_str().unwrap(),
            ],
        );

        git_sync(&sender_repo, &["checkout", "-b", "feat/move-test"]);
        fs::write(sender_repo.join("work.txt"), "hello move\n").unwrap();
        git_sync(&sender_repo, &["add", "."]);
        git_sync(&sender_repo, &["commit", "-m", "Feature work"]);
        let feature_commit = git_sync(&sender_repo, &["rev-parse", "HEAD"]);

        let staging = tmp.path().join("branch-moves");
        let records = tmp.path().join("branch-moves.json");
        // Seed stale staged files (including `.bundle.lock`, L2) that `start()` must clean up.
        fs::create_dir_all(&staging).unwrap();
        let stale = staging.join(format!("{}.{}.in.bundle", uuid::Uuid::new_v4(), uuid::Uuid::new_v4()));
        let stale_lock = staging.join(format!("{}.{}.out.bundle.lock", uuid::Uuid::new_v4(), uuid::Uuid::new_v4()));
        fs::write(&stale, b"stale").unwrap();
        fs::write(&stale_lock, b"stale-lock").unwrap();

        let bundles = Arc::new(BranchBundles::new(staging, records));
        let moves = HostBranchMoves::new(bundles);
        moves.start().await.unwrap();
        assert!(!stale.exists(), "start() must clear stale staged bundles");
        assert!(!stale_lock.exists(), "start() must clear stale .bundle.lock files");

        let folders = StaticFolders {
            projects: HashMap::from([("p-recv".into(), receiver_repo.clone())]),
            threads: HashMap::from([("t-send".into(), sender_repo.clone())]),
        };
        let gone = AtomicBool::new(false);

        // 1. tips -> send-begin -> send-chunk -> receive-begin -> receive-chunk -> receive-finish.
        let tips_res = moves
            .handle(
                HostBranchMoveRequest::Tips {
                    project_id: "p-recv".into(),
                },
                1,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        assert_eq!(tips_res["type"], "tips", "{tips_res}");
        let bases: Vec<String> = tips_res["tips"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        assert!(!bases.is_empty());

        let move_id = uuid::Uuid::new_v4().to_string();
        let send_begin = moves
            .handle(
                HostBranchMoveRequest::SendBegin {
                    move_id: move_id.clone(),
                    thread_id: "t-send".into(),
                    bases: bases.clone(),
                    snapshot: false,
                    pinned: None,
                },
                1,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        assert_eq!(send_begin["type"], "sending", "{send_begin}");
        assert_eq!(send_begin["branch"], "feat/move-test");
        assert_eq!(send_begin["commit"], feature_commit);
        let size = send_begin["size"].as_u64().unwrap();
        let sha256 = send_begin["sha256"].as_str().unwrap().to_string();

        let chunk = moves
            .handle(
                HostBranchMoveRequest::SendChunk {
                    move_id: move_id.clone(),
                    offset: 0,
                },
                1,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        assert_eq!(chunk["type"], "chunk", "{chunk}");
        let chunk_b64 = chunk["data"].as_str().unwrap().to_string();

        // Another connection cannot touch conn 1's staged transfer.
        let stolen = moves
            .handle(
                HostBranchMoveRequest::SendChunk {
                    move_id: move_id.clone(),
                    offset: 0,
                },
                2,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        assert_eq!(stolen["reason"], "cut-off");

        moves
            .handle(
                HostBranchMoveRequest::End {
                    move_id: move_id.clone(),
                },
                1,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        assert_eq!(moves.staged(), 0);

        let recv_begin = moves
            .handle(
                HostBranchMoveRequest::ReceiveBegin {
                    move_id: move_id.clone(),
                    project_id: "p-recv".into(),
                    branch: "feat/move-test".into(),
                    commit: feature_commit.clone(),
                    size,
                    sha256,
                },
                2,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        assert_eq!(recv_begin["type"], "receiving", "{recv_begin}");

        // N1: strip trailing `=` padding to prove unpadded base64 is accepted like Node's Buffer.from.
        let unpadded_b64 = chunk_b64.trim_end_matches('=').to_string();
        let recv_chunk = moves
            .handle(
                HostBranchMoveRequest::ReceiveChunk {
                    move_id: move_id.clone(),
                    offset: 0,
                    data: unpadded_b64,
                },
                2,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        assert_eq!(recv_chunk["type"], "received", "{recv_chunk}");
        assert_eq!(recv_chunk["bytes"], size);

        let finished = moves
            .handle(
                HostBranchMoveRequest::ReceiveFinish {
                    move_id: move_id.clone(),
                },
                2,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        assert_eq!(finished["type"], "moved", "{finished}");
        let expected_ref = incoming_ref(&move_id, "feat/move-test");
        assert_eq!(finished["ref"], expected_ref);
        assert_eq!(
            git_sync(&receiver_repo, &["rev-parse", &expected_ref]),
            feature_commit
        );

        // 2. Retrying the same moveId with the same commit answers `moved`; with a different commit answers `move-differs`.
        let retry_same = moves
            .handle(
                HostBranchMoveRequest::ReceiveRef {
                    move_id: move_id.clone(),
                    project_id: "p-recv".into(),
                    branch: "feat/move-test".into(),
                    commit: feature_commit.clone(),
                },
                2,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        assert_eq!(retry_same["type"], "moved", "{retry_same}");

        let retry_diff = moves
            .handle(
                HostBranchMoveRequest::ReceiveRef {
                    move_id: move_id.clone(),
                    project_id: "p-recv".into(),
                    branch: "feat/move-test".into(),
                    commit: "0".repeat(40),
                },
                2,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        assert_eq!(retry_diff["reason"], "move-differs", "{retry_diff}");

        // 3. Same-host `copy` with uncommitted + untracked snapshot carries untracked files without modifying sender.
        fs::write(sender_repo.join("untracked-note.txt"), "temp work\n").unwrap();
        let copy_move_id = uuid::Uuid::new_v4().to_string();
        let copy_refused_dirty = moves
            .handle(
                HostBranchMoveRequest::Copy {
                    move_id: copy_move_id.clone(),
                    thread_id: "t-send".into(),
                    project_id: "p-recv".into(),
                    snapshot: false,
                },
                2,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        assert_eq!(copy_refused_dirty["reason"], "uncommitted", "{copy_refused_dirty}");

        let copy_snap = moves
            .handle(
                HostBranchMoveRequest::Copy {
                    move_id: copy_move_id.clone(),
                    thread_id: "t-send".into(),
                    project_id: "p-recv".into(),
                    snapshot: true,
                },
                2,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        assert_eq!(copy_snap["type"], "moved", "{copy_snap}");
        assert_eq!(copy_snap["snapshot"]["untrackedCount"], 1);
        assert_eq!(copy_snap["snapshot"]["untracked"], json!(["untracked-note.txt"]));

        // 4. N4: `forget` ignores uppercase UUIDs and removes lowercase ones.
        moves
            .handle(
                HostBranchMoveRequest::Forget {
                    move_id: move_id.to_ascii_uppercase(),
                    project_id: "p-recv".into(),
                },
                2,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        let still_there = std::process::Command::new("git")
            .args(["rev-parse", "--verify", "--quiet", &expected_ref])
            .current_dir(&receiver_repo)
            .status()
            .unwrap();
        assert!(still_there.success(), "uppercase moveId must not forget lowercase ref");

        moves
            .handle(
                HostBranchMoveRequest::Forget {
                    move_id: move_id.clone(),
                    project_id: "p-recv".into(),
                },
                2,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        let check = std::process::Command::new("git")
            .args(["rev-parse", "--verify", "--quiet", &expected_ref])
            .current_dir(&receiver_repo)
            .status()
            .unwrap();
        assert!(!check.success(), "forget must remove incoming ref");
        assert!(
            moves.bundles().outgoing_locks.lock().unwrap().is_empty(),
            "outgoing_locks must not leak settled move entries"
        );

        // 5. Sticky `close()` refuses any subsequent move with `cut-off`.
        moves.close().await;
        let after_close = moves
            .handle(
                HostBranchMoveRequest::Tips {
                    project_id: "p-recv".into(),
                },
                2,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        assert_eq!(after_close["reason"], "cut-off", "{after_close}");
    }

    #[tokio::test]
    async fn relative_paths_corrupt_records_backup_and_io_error_parity() {
        // L1: Relative staging and records paths are absolutized so `git bundle create` succeeds
        // even when `cwd` is an unrelated repository outside the process working directory.
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        git_sync(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "hello\n").unwrap();
        git_sync(&repo, &["add", "."]);
        git_sync(&repo, &["commit", "-m", "Init"]);
        let commit = git_sync(&repo, &["rev-parse", "HEAD"]);

        let short = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let rel_dir = PathBuf::from(format!(".tmp-bm-{short}"));
        struct CleanupDir(PathBuf);
        impl Drop for CleanupDir {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let abs_cleanup = absolutize_path(rel_dir.clone());
        let _cleanup = CleanupDir(abs_cleanup.clone());

        let bundles = Arc::new(BranchBundles::new(
            rel_dir.join("branch-moves"),
            rel_dir.join("branch-moves.json"),
        ));
        assert!(bundles.staging_directory.is_absolute());
        assert!(bundles.records_path.is_absolute());
        bundles.start().await.unwrap();

        let move_id = uuid::Uuid::new_v4().to_string();
        let prepared = bundles.prepare(&repo, &move_id, &commit, &[]).await;
        let prepared = match prepared {
            PrepareResult::Sending(p) => p,
            other => panic!("expected Sending with relative staging dir, got {other:?}"),
        };
        assert!(prepared.path.is_file());
        // L2: `discard()` also removes any sibling `.bundle.lock`.
        let lock_file = lock_path_of(&prepared.path);
        fs::write(&lock_file, b"lock").unwrap();
        bundles.discard(&prepared);
        assert!(!prepared.path.exists());
        assert!(!lock_file.exists());

        // N2: Disk I/O error on `send-chunk` returns `Err(())` (`unavailable`) and keeps transfer.
        let moves = HostBranchMoves::new(Arc::clone(&bundles));
        let folders = StaticFolders {
            projects: HashMap::new(),
            threads: HashMap::from([("t1".into(), repo.clone())]),
        };
        let gone = AtomicBool::new(false);
        let io_move_id = uuid::Uuid::new_v4().to_string();
        let sb = moves
            .handle(
                HostBranchMoveRequest::SendBegin {
                    move_id: io_move_id.clone(),
                    thread_id: "t1".into(),
                    bases: Vec::new(),
                    snapshot: false,
                    pinned: None,
                },
                1,
                &gone,
                &folders,
            )
            .await
            .unwrap();
        assert_eq!(sb["type"], "sending", "{sb}");
        // Remove staged file out from under the transfer to simulate a disk read error.
        let staged_path = moves
            .transfers
            .lock()
            .unwrap()
            .get(&io_move_id)
            .and_then(|t| t.outgoing.as_ref().map(|o| o.path.clone()))
            .unwrap();
        fs::remove_file(&staged_path).unwrap();
        let chunk_err = moves
            .handle(
                HostBranchMoveRequest::SendChunk {
                    move_id: io_move_id.clone(),
                    offset: 0,
                },
                1,
                &gone,
                &folders,
            )
            .await;
        assert!(chunk_err.is_err(), "disk read failure must return Err(()) for unavailable");
        assert_eq!(moves.staged(), 1, "disk read failure must keep transfer");
        moves.close().await;

        // N3: Corrupt `branch-moves.json` is backed up to `.corrupt-*` before resetting.
        let corrupt_records = tmp.path().join("corrupt-branch-moves.json");
        fs::write(&corrupt_records, b"{ not valid json").unwrap();
        let parsed = read_records_file(&corrupt_records, true).unwrap();
        assert!(parsed.moves.is_empty());
        let has_backup = fs::read_dir(tmp.path())
            .unwrap()
            .flatten()
            .any(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("corrupt-branch-moves.json.corrupt-")
            });
        assert!(has_backup, "corrupt branch-moves.json must be backed up to .corrupt-*");
    }
}
