pub mod acp;
pub(crate) mod acp_side;
pub(crate) mod antigravity;
pub mod claude;
mod claude_side;
pub mod claude_history;
pub mod codex;
mod codex_side;
pub(crate) mod cursor;
pub(crate) mod devin;
pub(crate) mod grok;
pub(crate) mod grok_side;
pub(crate) mod side_process;
pub mod muse;
pub mod opencode;

pub use acp::{AcpAdapter, AcpAdapterConfig, AcpFlavor};
pub use claude::{ClaudeAdapter, ClaudeAdapterConfig};
pub use claude_history::{
    claude_project_dir, fork_claude_session, read_claude_session_transcript, ClaudeTranscriptMessage,
};
pub use codex::{CodexAdapter, CodexAdapterConfig};
pub use muse::{MuseAdapter, MuseAdapterConfig};
pub use opencode::{OpenCodeAdapter, OpenCodeAdapterConfig};

/// Node's `effortKey`: lowercased, with hyphens, underscores and white space taken out.
fn effort_key(id: &str) -> String {
    id.to_lowercase().chars().filter(|c| !matches!(c, '-' | '_') && !crate::git_local::js_space(*c)).collect()
}

/// Node's `EFFORT_RANK`: the levels whose place is known, least thorough first.
pub(crate) fn effort_rank(id: &str) -> Option<u8> {
    Some(match effort_key(id).as_str() {
        "off" | "none" => 0,
        "minimal" => 1,
        "low" => 2,
        "medium" => 3,
        "high" => 4,
        "xhigh" | "extrahigh" => 5,
        "max" => 6,
        "ultra" => 7,
        "ultracode" => 8,
        _ => return None,
    })
}

/// Node's `orderReasoningEfforts` (`src/shared/reasoningEfforts.ts`): a provider's reported levels in Sotto's order,
/// least thorough first, with repeats dropped and the list turned round as a whole when its known levels run highest
/// first, as Grok reports them. A side call runs at the first.
pub(crate) fn order_reasoning_efforts(ids: &[String]) -> Vec<String> {
    let mut unique: Vec<String> = Vec::new();
    for id in ids {
        if !unique.contains(id) {
            unique.push(id.clone());
        }
    }
    let ranks: Vec<u8> = unique.iter().filter_map(|id| effort_rank(id)).collect();
    if ranks.len() > 1 && ranks[0] > ranks[ranks.len() - 1] {
        unique.reverse();
    }
    unique
}

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Node's key for each thread in one provider's store, where it is not the thread's Sotto ID (ADR-0002, ADR-0214).
/// Node's `ThreadRegistry` binds each Sotto thread to the provider adapter's own ID for it, and the adapter keys its
/// `<provider>-threads.json` by that ID; `threads.json` beside the store holds the bindings. This host keys its records
/// by the Sotto thread ID, so a thread Node made is read and written under Node's key. A thread this host made is bound
/// to its own ID and needs nothing.
#[derive(Default)]
pub(crate) struct StoreKeys {
    to_disk: std::collections::HashMap<String, String>,
    to_sotto: std::collections::HashMap<String, String>,
}

impl StoreKeys {
    pub(crate) fn of(path: &std::path::Path) -> Self {
        Self::read(path).unwrap_or_default()
    }

    /// `of`, for a caller that must not guess a key: an error where `threads.json` is there but can't be read or isn't a
    /// JSON object, rather than no bindings.
    pub(crate) fn read(path: &std::path::Path) -> std::io::Result<Self> {
        use serde_json::Value;
        let mut keys = Self::default();
        let Some(provider) = path.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_suffix("-threads.json")) else {
            return Ok(keys);
        };
        let registry = match std::fs::read_to_string(path.with_file_name("threads.json")) {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                // Node's registry schema requires a `bindings` array; anything else is a file it can't read either.
                Ok(registry @ Value::Object(_)) if registry.get("bindings").is_some_and(Value::is_array) => registry,
                _ => return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "thread bindings are not a list")),
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(keys),
            Err(error) => return Err(error),
        };
        for binding in registry.get("bindings").and_then(Value::as_array).into_iter().flatten() {
            let text = |key: &str| binding.get(key).and_then(Value::as_str);
            let (Some(thread_id), Some(session_id)) = (text("threadId"), text("sessionId")) else { continue };
            // Node keeps the first of two rows for one thread or one session, and so does this host.
            if text("provider") != Some(provider) || thread_id == session_id
                || keys.to_disk.contains_key(thread_id) || keys.to_sotto.contains_key(session_id) {
                continue;
            }
            keys.to_disk.insert(thread_id.to_string(), session_id.to_string());
            keys.to_sotto.insert(session_id.to_string(), thread_id.to_string());
        }
        Ok(keys)
    }

    /// The key a thread's record has on disk.
    pub(crate) fn disk<'a>(&'a self, sotto_id: &'a str) -> &'a str {
        self.to_disk.get(sotto_id).map_or(sotto_id, String::as_str)
    }

    /// The Sotto thread a key on disk is the record of.
    pub(crate) fn sotto<'a>(&'a self, disk_key: &'a str) -> &'a str {
        self.to_sotto.get(disk_key).map_or(disk_key, String::as_str)
    }
}

/// Reads a provider's `*-threads.json` the way Node's `AtomicJsonStore` writes it (ADR-0214): one record per provider
/// thread, which the Node host and this one share over the same data folder, returned by Sotto thread ID (`StoreKeys`).
/// Each entry is read on its own, so one this build cannot read costs only that entry, and `save_thread_records` writes
/// it back untouched. A file that is not a JSON object is moved aside as `<name>.corrupt-<millis>`, as Node does, rather
/// than overwritten by the next save.
pub(crate) fn load_thread_records<T>(path: &std::path::Path, parse: impl Fn(&serde_json::Value) -> Option<T>) -> std::collections::HashMap<String, T> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return std::collections::HashMap::new();
    };
    thread_records_in(path, &raw, || StoreKeys::of(path), parse).unwrap_or_default()
}

/// `load_thread_records`, for a caller that must not take a store it could not read for an empty one: the file and the
/// thread bindings beside it (`StoreKeys::read`) are each read once, and an error where either is there but can't be read,
/// or where a file that is not a store could not be moved aside, so nothing is loaded from a half-read store and no save
/// goes over one. No file is no threads.
pub(crate) fn read_thread_records<T>(
    path: &std::path::Path,
    parse: impl Fn(&serde_json::Value) -> Option<T>,
) -> std::io::Result<std::collections::HashMap<String, T>> {
    let keys = StoreKeys::read(path)?;
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(std::collections::HashMap::new()),
        Err(error) => return Err(error),
    };
    thread_records_in(path, &raw, || keys, parse)
}

/// The records `raw`, the text of the store at `path`, holds, by Sotto thread ID under `keys`: none where it is not a
/// store, once it is moved aside, and the move's error where it could not be.
fn thread_records_in<T>(
    path: &std::path::Path,
    raw: &str,
    keys: impl FnOnce() -> StoreKeys,
    parse: impl Fn(&serde_json::Value) -> Option<T>,
) -> std::io::Result<std::collections::HashMap<String, T>> {
    let mut out = std::collections::HashMap::new();
    match serde_json::from_str::<serde_json::Value>(raw) {
        Ok(serde_json::Value::Object(map)) => {
            let keys = keys();
            for (disk_key, value) in &map {
                let sotto_id = keys.sotto(disk_key);
                // A record under the Sotto ID of a thread Node bound to another key is a stray an earlier build made.
                // It is never read, so it can never be written over the record under Node's key, which may be one Node
                // made before the thread had a session.
                if keys.disk(sotto_id) != disk_key {
                    continue;
                }
                if let Some(record) = parse(value) {
                    out.insert(sotto_id.to_string(), record);
                }
            }
        }
        _ => std::fs::rename(path, crate::workspace::corrupt_copy_path(path))?,
    }
    Ok(out)
}

/// Writes a provider's `*-threads.json` whole: every record this host holds, under its key on disk (`StoreKeys`) and
/// encoded with every field it read, and every entry on disk it could not read or does not write, as it was, so a Node
/// record this build does not understand survives a Rust host and a rollback to Node (ADR-0214). A record it can read
/// and no longer holds is one it removed, and is not written. A file there that can't be read, or isn't a JSON object, is
/// left as it is and nothing is written.
pub(crate) fn save_thread_records<T>(
    path: &std::path::Path,
    records: &std::collections::HashMap<String, T>,
    parse: impl Fn(&serde_json::Value) -> Option<T>,
    encode: impl Fn(&T) -> serde_json::Value,
) {
    let _ = write_thread_records(path, records, parse, encode);
}

/// `save_thread_records`, for a caller that must know whether the file was written.
pub(crate) fn write_thread_records<T>(
    path: &std::path::Path,
    records: &std::collections::HashMap<String, T>,
    parse: impl Fn(&serde_json::Value) -> Option<T>,
    encode: impl Fn(&T) -> serde_json::Value,
) -> std::io::Result<()> {
    write_thread_records_putting_back(path, records, &std::collections::HashMap::new(), parse, encode)
}

/// `write_thread_records`, also putting back the entries an earlier `put_back_thread_record` could not: each thread in
/// `put_backs` this write does not hold gets that entry under its key on disk, exactly, or no entry for `None`, whatever
/// the file holds for it now. A thread this write holds is written from its record instead.
pub(crate) fn write_thread_records_putting_back<T>(
    path: &std::path::Path,
    records: &std::collections::HashMap<String, T>,
    put_backs: &std::collections::HashMap<String, Option<serde_json::Value>>,
    parse: impl Fn(&serde_json::Value) -> Option<T>,
    encode: impl Fn(&T) -> serde_json::Value,
) -> std::io::Result<()> {
    // Bindings that can't be read would put a Node thread's record under the wrong key and drop the one under Node's.
    let keys = StoreKeys::read(path)?;
    let owed = |sotto_id: &str| !records.contains_key(sotto_id) && put_backs.contains_key(sotto_id);
    let mut out = serde_json::Map::new();
    // Never written over with only what this host holds: what the file has would be lost.
    match std::fs::read_to_string(path) {
        Ok(raw) => {
            let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(&raw) else {
                return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "thread records are not an object"));
            };
            for (disk_key, value) in map {
                let sotto_id = keys.sotto(&disk_key);
                let stray = keys.disk(sotto_id) != disk_key;
                if stray || (!records.contains_key(sotto_id) && !owed(sotto_id) && parse(&value).is_none()) {
                    out.insert(disk_key, value);
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    for (sotto_id, entry) in put_backs {
        if let (true, Some(entry)) = (owed(sotto_id), entry) {
            out.insert(keys.disk(sotto_id).to_string(), entry.clone());
        }
    }
    for (sotto_id, record) in records {
        out.insert(keys.disk(sotto_id).to_string(), encode(record));
    }
    crate::workspace::write_atomic_json(path, &serde_json::Value::Object(out))
}

/// One thread's entry in a provider's `*-threads.json` as it is on disk, under its key there (`StoreKeys`), whether or not
/// this build can read it. None where there is no file or no entry. A file that can't be read, or doesn't read as an
/// object, is an error rather than an empty store, and so are bindings beside it that can't be read: the caller can't
/// tell what it would have to put back, so it saves nothing.
pub(crate) fn thread_record_on_disk(path: &std::path::Path, sotto_id: &str) -> std::io::Result<Option<serde_json::Value>> {
    let keys = StoreKeys::read(path)?;
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    match serde_json::from_str::<serde_json::Value>(&raw) {
        Ok(serde_json::Value::Object(mut map)) => Ok(map.remove(keys.disk(sotto_id))),
        _ => Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "thread records are not an object")),
    }
}

/// Puts one thread's entry in a provider's `*-threads.json` back as it was: `entry` under its key on disk, exactly, or no
/// entry where there was none. Every other entry stays as it is. A missing file with nothing to put back is left alone.
pub(crate) fn put_back_thread_record(path: &std::path::Path, sotto_id: &str, entry: Option<&serde_json::Value>) -> std::io::Result<()> {
    use serde_json::Value;
    let mut map = match std::fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(Value::Object(map)) => map,
            _ => return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "thread records are not an object")),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && entry.is_none() => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => serde_json::Map::new(),
        Err(error) => return Err(error),
    };
    let key = StoreKeys::read(path)?.disk(sotto_id).to_string();
    let changed = match entry {
        Some(entry) => map.insert(key, entry.clone()).as_ref() != Some(entry),
        None => map.remove(&key).is_some(),
    };
    if !changed {
        return Ok(());
    }
    crate::workspace::write_atomic_json(path, &Value::Object(map))
}

/// Takes one thread's record out of a provider's `*-threads.json`, as Node's adapters' `forgetThread` delete its alias
/// (ADR-0140 decision 4): the entry under its key on disk (`StoreKeys`) goes, whether or not this build can read it, and
/// every other entry stays as it was. A file that is missing or is not an object is left alone.
pub(crate) fn forget_thread_record(path: &std::path::Path, sotto_id: &str) {
    let Ok(raw) = std::fs::read_to_string(path) else { return };
    let Ok(serde_json::Value::Object(mut map)) = serde_json::from_str::<serde_json::Value>(&raw) else { return };
    let Ok(keys) = StoreKeys::read(path) else { return };
    if map.remove(keys.disk(sotto_id)).is_some() {
        let _ = crate::workspace::write_atomic_json(path, &serde_json::Value::Object(map));
    }
}

/// The servers a thread's launch is given, as Node's adapters ask `scopedThreadServers`: none for a Climb judge, whose
/// record says `councilJudge` and which Node starts with none of Sotto's thread tools, and otherwise each of the host's
/// scoped servers that answers for the thread.
pub(crate) async fn launch_servers(
    tools: &crate::thread_tools::ThreadTools,
    thread_id: &str,
    record: Option<&serde_json::Map<String, serde_json::Value>>,
) -> Result<Vec<crate::thread_tools::ScopedServer>, String> {
    if record.is_some_and(|extra| extra.get("councilJudge") == Some(&serde_json::Value::Bool(true))) {
        return Ok(Vec::new());
    }
    tools.scoped_servers(thread_id).await
}

/// Reads one thread's raw JSON entry from a Node/Rust thread store (including entries with no native session ID yet).
/// Returns `Ok(None)` when the store file does not exist or has no entry for `thread_id`, and `Err(())` when an existing
/// store file cannot be read or parsed as a JSON object.
pub(crate) fn read_thread_entry(
    path: &std::path::Path,
    thread_id: &str,
) -> Result<Option<serde_json::Value>, ()> {
    use serde_json::Value;
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    let mut store: Value = serde_json::from_str(&raw).map_err(|_| ())?;
    let Some(map) = store.as_object_mut() else {
        return Err(());
    };
    let keys = StoreKeys::of(path);
    Ok(map.remove(keys.disk(thread_id)))
}

/// The fields a record this host creates for `thread_id` starts from, so Node reads it after a rollback (ADR-0214). An
/// entry already on disk for the thread is kept whole: a Node record with no session yet, which this host cannot read.
/// What Node's schema requires and the entry lacks comes from the thread (`projectId`, `title`, `createdAt`, no
/// `origins`) and then from `defaults`, the provider's own fields with the value Node gives a session this host made.
pub(crate) fn node_record_fields(
    path: &std::path::Path,
    thread_id: &str,
    seed: &crate::provider::ThreadRecordSeed,
    defaults: &[(&str, serde_json::Value)],
) -> serde_json::Map<String, serde_json::Value> {
    let entry = read_thread_entry(path, thread_id).ok().flatten();
    node_record_fields_over(entry.as_ref(), seed, defaults)
}

/// `node_record_fields` over `entry` rather than the thread's entry on disk.
pub(crate) fn node_record_fields_over(
    entry: Option<&serde_json::Value>,
    seed: &crate::provider::ThreadRecordSeed,
    defaults: &[(&str, serde_json::Value)],
) -> serde_json::Map<String, serde_json::Value> {
    use serde_json::Value;
    let mut fields = entry.and_then(Value::as_object).cloned().unwrap_or_default();
    if fields.get("kind").and_then(Value::as_str) != Some("personal") && !seed.project_id.is_empty() {
        fields.entry("projectId").or_insert_with(|| Value::String(seed.project_id.clone()));
    }
    fields.entry("title").or_insert_with(|| Value::String(seed.title.clone()));
    let created_at = if seed.created_at.is_empty() { crate::workspace::now_iso() } else { seed.created_at.clone() };
    fields.entry("createdAt").or_insert(Value::String(created_at));
    fields.entry("origins").or_insert_with(|| Value::Array(Vec::new()));
    for (key, value) in defaults {
        fields.entry(key.to_string()).or_insert_with(|| value.clone());
    }
    fields
}

/// `record` with Node's `fields` under it: what `record` sets wins, and the rest land in its flattened `extra`, so
/// nothing it models is written twice.
pub(crate) fn with_node_fields<T: serde::Serialize + serde::de::DeserializeOwned>(
    record: T,
    mut fields: serde_json::Map<String, serde_json::Value>,
) -> T {
    if let Ok(serde_json::Value::Object(own)) = serde_json::to_value(&record) {
        fields.extend(own);
    }
    parse_serde_record(&serde_json::Value::Object(fields)).unwrap_or(record)
}

/// The serde form of `load_thread_records` and `save_thread_records`' record functions, for a record that derives serde.
pub(crate) fn parse_serde_record<T: serde::de::DeserializeOwned>(value: &serde_json::Value) -> Option<T> {
    serde_json::from_value(value.clone()).ok()
}
pub(crate) fn encode_serde_record<T: serde::Serialize>(record: &T) -> serde_json::Value {
    serde_json::to_value(record).unwrap_or(serde_json::Value::Null)
}

#[cfg(test)]
mod tests {
    #[test]
    fn orders_efforts_as_nodes_order_reasoning_efforts_does() {
        let order = |ids: &[&str]| order_reasoning_efforts(&ids.iter().map(|id| id.to_string()).collect::<Vec<_>>());
        assert_eq!(order(&["xhigh", "high", "medium", "low"]), ["low", "medium", "high", "xhigh"]);
        assert_eq!(order(&["low", "high", "low"]), ["low", "high"]);
        assert_eq!(order(&["Extra_High", "custom", "minimal"]), ["minimal", "custom", "Extra_High"]);
        assert_eq!(order(&["high", "custom"]), ["high", "custom"]);
    }

    use super::*;
    use serde_json::{json, Value};
    use std::path::Path;

    /// A Rust host's whole life with a store: read it at start, and write it whole at its next save.
    fn load_and_save<T>(path: &Path, parse: impl Fn(&Value) -> Option<T> + Copy, encode: impl Fn(&T) -> Value) {
        let records = load_thread_records(path, parse);
        save_thread_records(path, &records, parse, encode);
    }

    type Trip = Box<dyn Fn(&Path)>;

    fn acp(flavor: AcpFlavor) -> Trip {
        Box::new(move |path| load_and_save(path, |value| acp::AcpThreadRecord::parse(flavor, value), |record| record.encode(flavor)))
    }

    /// Every provider store a Rust host shares with Node, its session ID field, and its Rust load and save.
    fn stores() -> Vec<(&'static str, &'static str, Trip)> {
        vec![
            ("claude-threads.json", "sessionId", Box::new(|path| load_and_save(path, parse_serde_record::<claude::ClaudeThreadRecord>, encode_serde_record))),
            ("codex-threads.json", "codexThreadId", Box::new(|path| load_and_save(path, parse_serde_record::<codex::CodexThreadRecord>, encode_serde_record))),
            ("muse-threads.json", "museSessionId", Box::new(|path| load_and_save(path, parse_serde_record::<muse::MuseThreadRecord>, encode_serde_record))),
            ("opencode-threads.json", "sessionId", Box::new(|path| load_and_save(path, parse_serde_record::<opencode::OpenCodeThreadRecord>, encode_serde_record))),
            ("grok-threads.json", "grokSessionId", acp(AcpFlavor::Grok)),
            ("devin-threads.json", "devinSessionId", acp(AcpFlavor::Devin)),
            ("cursor-threads.json", "cursorSessionId", acp(AcpFlavor::Cursor)),
            ("antigravity-threads.json", "antigravitySessionId", acp(AcpFlavor::Antigravity)),
            ("hermes-threads.json", "hermesSessionId", acp(AcpFlavor::Hermes)),
        ]
    }

    /// Whether `outer` holds everything `inner` does: every key of an object with the same value, anything else equal.
    fn holds(outer: &Value, inner: &Value) -> bool {
        match (outer, inner) {
            (Value::Object(o), Value::Object(i)) => i.iter().all(|(key, value)| o.get(key).is_some_and(|held| holds(held, value))),
            _ => outer == inner,
        }
    }

    /// A store as Node writes it: a thread with every field Node keeps, and one with no session yet, which Rust cannot read.
    fn node_store(session_field: &str) -> Value {
        json!({
            "6f1c2d3e-4b5a-4c6d-8e7f-001122334455": {
                session_field: "1b4e28ba-2fa1-41d2-883f-0016d3cca427",
                "projectId": "project-1",
                "cwd": "/home/zach/work",
                "title": "Fix the build",
                "modelId": "model-1",
                "reasoningEffort": "high",
                "runtimeMode": "auto",
                "createdAt": "2026-11-20T10:00:00.000Z",
                "lineage": [{ "sessionId": "2c5f39cb-3a52-42e3-994e-1127e4ddb538" }],
                "origins": [{ "messageId": "m-1", "commandId": "c-1" }],
                "answeredRequestIds": ["r-1"],
            },
            "7a2b3c4d-5e6f-4a7b-9c8d-112233445566": {
                "projectId": "project-1",
                "cwd": "/home/zach/work",
                "title": "Not started yet",
                "modelId": "model-1",
                "createdAt": "2026-11-21T10:00:00.000Z",
            },
        })
    }

    /// Node -> Rust -> Node for every shared provider store (ADR-0214): a Rust host's load and save keeps every field of
    /// every record Node wrote, and every entry it cannot read, so a rollback to Node never quarantines a store. On forge a
    /// Rust save once stripped 208 Claude records to six fields, and Node then refused the whole file. With
    /// `SOTTO_SHARED_STORES_DIR` set, the stores in that folder are the ones Node wrote, for
    /// `tests/integration/rustHostThreadStoreRollback.test.ts` to read back with Node's own parsers.
    #[test]
    fn node_thread_stores_survive_a_rust_load_and_save() {
        let dir = tempfile::tempdir().unwrap();
        let shared = crate::store_trip::shared_dir();
        let base = shared.clone().unwrap_or_else(|| dir.path().to_path_buf());
        for (file, session_field, trip) in stores() {
            let path = base.join(file);
            if shared.is_none() {
                std::fs::write(&path, serde_json::to_string_pretty(&node_store(session_field)).unwrap()).unwrap();
            }
            let before: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            trip(&path);
            let after: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            assert!(holds(&after, &before), "{file} lost a field Node wrote:\nbefore {before}\nafter {after}");
        }
    }

    fn seed() -> crate::provider::ThreadRecordSeed {
        crate::provider::ThreadRecordSeed {
            project_id: "project-1".into(),
            title: "Fix the build".into(),
            created_at: "2026-11-20T10:00:00.000Z".into(),
        }
    }

    /// A send that makes a thread's session, as the coordinator asks for it.
    fn send(thread_id: &str) -> crate::provider::SendMessageRequest {
        crate::provider::SendMessageRequest {
            thread_id: thread_id.into(),
            record_seed: seed(),
            message_id: "m-1".into(),
            cwd: "/home/zach/work".into(),
            model_id: Some("model-1".into()),
            reasoning_effort: None,
            runtime_mode: Some("approval-required".into()),
            provider_mode: Some("bypass".into()),
            text: "Hello".into(),
            command_id: "c-1".into(),
            draft_id: "d-1".into(),
            attachments: Vec::new(),
            owlet_instructions: None,
        }
    }

    /// A thread Node made and never sent to has a record with no session, which this host cannot read. The record this
    /// host makes when it starts the session keeps that one whole and adds only what it lacks.
    #[test]
    fn a_node_record_with_no_session_yet_is_kept_whole_when_this_host_starts_its_session() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("opencode-threads.json");
        let waiting = json!({ "projectId": "project-node", "cwd": "/w", "title": "Named in Node", "modelId": "model-1",
            "createdAt": "2026-11-19T10:00:00.000Z", "createToken": "token-node", "origins": [{ "messageId": "m-0" }] });
        std::fs::write(&path, json!({ "t-1": waiting }).to_string()).unwrap();

        let fields = node_record_fields(&path, "t-1", &seed(), &[("createToken", json!("token-rust")), ("sessionConfirmed", json!(false))]);
        assert!(crate::store_trip::holds(&Value::Object(fields.clone()), &waiting), "lost what Node wrote: {fields:?}");
        assert_eq!(fields["sessionConfirmed"], false);

        let fresh = node_record_fields(&path, "t-2", &seed(), &[]);
        assert_eq!(Value::Object(fresh), json!({ "projectId": "project-1", "title": "Fix the build", "createdAt": "2026-11-20T10:00:00.000Z", "origins": [] }));
    }

    #[test]
    fn a_record_with_node_fields_writes_each_field_once_with_its_own_value() {
        let record: codex::CodexThreadRecord = parse_serde_record(&json!({ "codexThreadId": "t", "cwd": "/w", "modelId": "new" })).unwrap();
        let mut fields = serde_json::Map::new();
        fields.insert("modelId".into(), json!("old"));
        fields.insert("projectId".into(), json!("project-1"));
        let merged = with_node_fields(record, fields);
        let encoded = encode_serde_record(&merged);
        assert_eq!(encoded["modelId"], "new");
        assert_eq!(encoded["projectId"], "project-1");
        assert_eq!(serde_json::to_string(&merged).unwrap().matches("modelId").count(), 1);
    }

    /// The record this host makes for each ACP provider carries what Node's schema requires. With
    /// `SOTTO_SHARED_STORES_DIR` set, the stores are written there for `rustHostThreadStoreRollback.test.ts` to read
    /// with Node's own parsers; Hermes has no fake to drive, so this is where its record is checked.
    #[test]
    fn rust_created_acp_records_carry_what_node_requires() {
        let own = tempfile::tempdir().unwrap();
        let dir = crate::store_trip::shared_dir().unwrap_or_else(|| own.path().to_path_buf());
        for flavor in [AcpFlavor::Grok, AcpFlavor::Devin, AcpFlavor::Cursor, AcpFlavor::Antigravity, AcpFlavor::Hermes] {
            let thread = "6f1c2d3e-4b5a-4c6d-8e7f-001122334455";
            let record = acp::AcpThreadRecord::created(flavor, &dir, &send(thread), "1b4e28ba-2fa1-41d2-883f-0016d3cca427".into());
            let path = dir.join(flavor.threads_file());
            let parse = |value: &Value| acp::AcpThreadRecord::parse(flavor, value);
            save_thread_records(&path, &std::collections::HashMap::from([(thread.to_string(), record)]), parse, |r| r.encode(flavor));
            let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            let entry = &saved[thread];
            for key in ["projectId", "title", "createdAt", "origins", "modelId", "cwd", flavor.session_id_field()] {
                assert!(entry.get(key).is_some(), "{} record has no {key}: {entry}", flavor.threads_file());
            }
            // Devin's record keeps the setting its session is opened in, which Node opens it in after a rollback.
            let mode = (flavor == AcpFlavor::Devin).then(|| json!("bypass"));
            assert_eq!(entry.get("providerMode"), mode.as_ref(), "{}", flavor.threads_file());
            // Cursor's, Grok's and Antigravity's keep the mode they run in, which Node opens them in after a rollback.
            if matches!(flavor, AcpFlavor::Cursor | AcpFlavor::Grok | AcpFlavor::Antigravity) {
                assert_eq!(entry["runtimeMode"], "approval-required");
            }
        }
    }

    /// Only Claude Code, Codex, Muse, OpenCode, Devin, Cursor, Grok Build and Antigravity put a session into a newly
    /// chosen permission mode (#2973). Hermes keeps a session's for good, and counts one its own record names though
    /// Sotto never saw it start, as a first send that failed leaves.
    #[test]
    fn each_provider_says_whether_a_session_keeps_its_permission_mode() {
        use crate::provider::{ProviderAdapter, SessionMode::{Follows, Keeps, NoSession}, MODE_ON_NODE};
        use acp::AcpFlavor::{Antigravity, Cursor, Devin, Grok, Hermes};
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_path_buf();
        let store = |file: &str, field: &str| std::fs::write(data.join(file), json!({ "begun": { field: "native-1", "cwd": "/w" } }).to_string()).unwrap();
        store("codex-threads.json", "codexThreadId");
        store("opencode-threads.json", "sessionId");
        let mut keeping: Vec<Box<dyn ProviderAdapter>> = Vec::new();
        store(Hermes.threads_file(), Hermes.session_id_field());
        keeping.push(Box::new(acp::AcpAdapter::new(acp::AcpAdapterConfig::native(Hermes, data.clone()))));
        store(Grok.threads_file(), Grok.session_id_field());
        let grok = acp::AcpAdapter::new(acp::AcpAdapterConfig::native(Grok, data.clone()));
        store(Devin.threads_file(), Devin.session_id_field());
        let devin = acp::AcpAdapter::new(acp::AcpAdapterConfig::native(Devin, data.clone()));
        store(Cursor.threads_file(), Cursor.session_id_field());
        let cursor = acp::AcpAdapter::new(acp::AcpAdapterConfig::native(Cursor, data.clone()));
        store(Antigravity.threads_file(), Antigravity.session_id_field());
        let antigravity = acp::AcpAdapter::new(acp::AcpAdapterConfig::native(Antigravity, data.clone()));
        for adapter in keeping {
            let kept = Keeps { runs_in: None, instead: MODE_ON_NODE };
            assert_eq!((adapter.session_mode("new", false, None), adapter.session_mode("begun", false, None)), (NoSession, kept.clone()), "{}", adapter.id());
            assert!(matches!(adapter.session_mode("new", true, None), Keeps { .. }), "{}", adapter.id());
            assert_eq!(adapter.session_mode("begun", true, Some("full-access")), kept, "{}", adapter.id());
        }
        let claude = claude::ClaudeAdapter::new(claude::ClaudeAdapterConfig::native(data.clone()));
        let muse = muse::MuseAdapter::new(muse::MuseAdapterConfig::native(data.clone()));
        let codex = codex::CodexAdapter::new(codex::CodexAdapterConfig::native(data.clone()));
        assert_eq!((codex.session_mode("begun", false, None), codex.session_mode("begun", true, Some("full-access"))), (Follows, Follows));
        let opencode = opencode::OpenCodeAdapter::new(opencode::OpenCodeAdapterConfig::native(data.clone()));
        assert_eq!(opencode.session_mode("begun", false, None), Follows);
        // Grok Build closes and reloads its session in the mode its thread shows.
        assert_eq!((grok.session_mode("begun", false, None), grok.session_mode("begun", true, Some("full-access"))), (Follows, Follows));
        // A Devin session's next action opens it on the profile and in the mode its thread shows.
        assert_eq!((devin.session_mode("begun", false, None), devin.session_mode("begun", true, Some("full-access"))), (Follows, Follows));
        // A Cursor session's next action starts its process in the mode its thread shows.
        assert_eq!((cursor.session_mode("begun", false, None), cursor.session_mode("begun", true, Some("full-access"))), (Follows, Follows));
        // An Antigravity session puts agy into its mode before each prompt and delivers mode changes live.
        assert_eq!((antigravity.session_mode("begun", false, None), antigravity.session_mode("begun", true, Some("full-access"))), (Follows, Follows));
        for adapter in [&claude as &dyn ProviderAdapter, &codex, &muse, &opencode, &grok, &devin, &cursor, &antigravity] {
            assert_eq!((adapter.session_mode("new", false, None), adapter.session_mode("new", true, None)), (NoSession, Follows), "{}", adapter.id());
        }
    }

    /// Node keys a provider store by the adapter's own ID for each thread, which `threads.json` binds to the Sotto thread.
    /// On forge none of Node's threads matched a Rust lookup by Sotto ID, so every send there began a fresh session.
    #[test]
    fn a_thread_node_made_is_read_and_written_under_nodes_key_for_it() {
        let dir = tempfile::tempdir().unwrap();
        let (thread, node_key, rust_thread) = ("sotto-thread-1", "adapter-key-1", "sotto-thread-2");
        std::fs::write(dir.path().join("threads.json"), json!({ "bindings": [
            { "threadId": thread, "provider": "codex", "sessionId": node_key, "projectId": "p", "createdAt": "2026-11-20T10:00:00.000Z" },
            { "threadId": "sotto-thread-3", "provider": "claude", "sessionId": "claude-key", "projectId": "p", "createdAt": "2026-11-20T10:00:00.000Z" },
            { "threadId": rust_thread, "provider": "codex", "sessionId": rust_thread, "projectId": "p", "createdAt": "2026-11-20T10:00:00.000Z" },
        ] }).to_string()).unwrap();
        let path = dir.path().join("codex-threads.json");
        let node = json!({ "codexThreadId": "native-1", "cwd": "/w", "modelId": "m", "projectId": "p", "title": "Node's", "createdAt": "2026-11-20T10:00:00.000Z" });
        let rust = json!({ "codexThreadId": "native-2", "cwd": "/w", "modelId": "m", "projectId": "p", "title": "Rust's", "createdAt": "2026-11-21T10:00:00.000Z" });
        // A record an earlier build made under the Sotto ID of a thread Node had bound to another key.
        let stray = json!({ "codexThreadId": "native-stray", "cwd": "/w", "modelId": "m" });
        std::fs::write(&path, json!({ node_key: node, rust_thread: rust, thread: stray }).to_string()).unwrap();

        let records = load_thread_records(&path, parse_serde_record::<codex::CodexThreadRecord>);
        assert_eq!(encode_serde_record(&records[thread])["codexThreadId"], "native-1");
        assert_eq!(encode_serde_record(&records[rust_thread])["codexThreadId"], "native-2");
        assert_eq!(records.len(), 2);

        save_thread_records(&path, &records, parse_serde_record::<codex::CodexThreadRecord>, encode_serde_record);
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved, json!({ node_key: node, rust_thread: rust, thread: stray }));

        // Node made the thread and never sent to it, and an earlier build started a session under the Sotto ID: the
        // stray is not read, so Node's record is not written over, and both stay on disk.
        let node_waiting = json!({ "cwd": "/w", "modelId": "m", "projectId": "p", "title": "Node's", "createdAt": "2026-11-20T10:00:00.000Z" });
        std::fs::write(&path, json!({ node_key: node_waiting, thread: stray }).to_string()).unwrap();
        let records = load_thread_records(&path, parse_serde_record::<codex::CodexThreadRecord>);
        assert!(records.is_empty(), "read a stray");
        save_thread_records(&path, &records, parse_serde_record::<codex::CodexThreadRecord>, encode_serde_record);
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved, json!({ node_key: node_waiting, thread: stray }));

        let waiting = dir.path().join("devin-threads.json");
        std::fs::write(dir.path().join("threads.json"), json!({ "bindings": [
            { "threadId": thread, "provider": "devin", "sessionId": node_key, "projectId": "p", "createdAt": "2026-11-20T10:00:00.000Z" },
        ] }).to_string()).unwrap();
        std::fs::write(&waiting, json!({ node_key: { "projectId": "p", "title": "Named in Node", "settingsConfirmed": false } }).to_string()).unwrap();
        assert_eq!(node_record_fields(&waiting, thread, &seed(), &[])["title"], "Named in Node");
    }

    /// A deleted thread's alias goes from its provider's store under Node's key for it, readable or not, and nothing
    /// else does, as Node's adapters' `forgetThread` delete it.
    #[test]
    fn a_deleted_threads_alias_goes_under_nodes_key_for_it() {
        let dir = tempfile::tempdir().unwrap();
        let (thread, node_key, kept) = ("sotto-thread-1", "adapter-key-1", "sotto-thread-2");
        std::fs::write(dir.path().join("threads.json"), json!({ "bindings": [
            { "threadId": thread, "provider": "codex", "sessionId": node_key, "projectId": "p", "createdAt": "2026-11-20T10:00:00.000Z" },
        ] }).to_string()).unwrap();
        let path = dir.path().join("codex-threads.json");
        let other = json!({ "codexThreadId": "native-2", "cwd": "/w", "modelId": "m", "projectId": "p", "title": "Kept", "createdAt": "2026-11-21T10:00:00.000Z" });
        std::fs::write(&path, json!({ node_key: { "unreadable": true }, kept: other }).to_string()).unwrap();
        forget_thread_record(&path, thread);
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved, json!({ kept: other }));
        forget_thread_record(&dir.path().join("claude-threads.json"), thread);
        assert!(!dir.path().join("claude-threads.json").exists(), "a store that is not there is not made");
    }

    #[test]
    fn a_store_that_is_not_an_object_is_moved_aside_rather_than_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("claude-threads.json");
        std::fs::write(&path, "{ not json").unwrap();
        let records = load_thread_records(&path, parse_serde_record::<claude::ClaudeThreadRecord>);
        assert!(records.is_empty());
        assert!(!path.exists());
        let aside: Vec<_> = std::fs::read_dir(dir.path()).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
        assert_eq!(aside.len(), 1);
        assert!(aside[0].starts_with("claude-threads.json.corrupt-"));
    }

    /// A store this host can't read is never written over with only what it holds: a save leaves it byte for byte, and one
    /// that must know is told it was not written. A store that is not there is written fresh.
    #[test]
    fn a_store_that_cannot_be_read_is_left_as_it_is_by_a_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("codex-threads.json");
        let records = std::collections::HashMap::from([("t".to_string(), json!({ "codexThreadId": "native-1", "cwd": "/w" }))]);
        for unreadable in [&b"\xff\xfe not text"[..], b"{ not json", b"[1, 2]"] {
            std::fs::write(&path, unreadable).unwrap();
            save_thread_records(&path, &records, parse_serde_record::<Value>, encode_serde_record);
            assert_eq!(std::fs::read(&path).unwrap(), unreadable, "a save wrote over a store it could not read");
            assert!(write_thread_records(&path, &records, parse_serde_record::<Value>, encode_serde_record).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), unreadable, "a save wrote over a store it could not read");
        }
        std::fs::remove_file(&path).unwrap();
        write_thread_records(&path, &records, parse_serde_record::<Value>, encode_serde_record).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&std::fs::read_to_string(&path).unwrap()).unwrap(), json!({ "t": records["t"] }));
    }

    #[test]
    fn a_save_leaves_the_store_alone_while_its_bindings_cannot_be_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("codex-threads.json");
        // A Node record under Node's own key, bound to Sotto thread "t" in threads.json.
        let store = json!({ "native-1": { "codexThreadId": "native-1", "cwd": "/w" } }).to_string();
        std::fs::write(&path, &store).unwrap();
        let records = std::collections::HashMap::from([("u".to_string(), json!({ "codexThreadId": "native-2", "cwd": "/w" }))]);
        for bindings in ["{ not json", r#"{ "bindings": null }"#, "{}"] {
            std::fs::write(dir.path().join("threads.json"), bindings).unwrap();
            assert!(write_thread_records(&path, &records, parse_serde_record::<Value>, encode_serde_record).is_err(), "{bindings}");
            assert!(put_back_thread_record(&path, "t", None).is_err(), "{bindings}");
            forget_thread_record(&path, "native-1");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), store, "a save changed a store whose bindings it could not read: {bindings}");
        }
    }

    #[test]
    fn a_codex_record_an_earlier_rust_build_wrote_reads_its_model() {
        let record: codex::CodexThreadRecord = parse_serde_record(&json!({ "codexThreadId": "t", "cwd": "/w", "model": "gpt-x" })).unwrap();
        assert_eq!(encode_serde_record(&record)["modelId"], "gpt-x");
    }
}
