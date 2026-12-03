use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use serde_json::{json, Map, Value};

use sotto_core::activity_bodies::{cut_activity_bodies, strip_agent_steps, ACTIVITY_BODY_LIMIT};
use sotto_core::step_window::{
    delta_in_step_window, detail_in_step_window, step_window_after_delta, step_window_start,
    StepWindowCut, StepWindowStart, STEP_WINDOW_STEPS,
};

/// The parts of the host's state no phone reads, as Node's `PHONE_UNREAD_SHELL_PARTS`.
const PHONE_UNREAD_SHELL_PARTS: &[&str] = &["skillCatalogs", "obsoleteDrafts", "clientUpdates", "threadDrafts", "threadDraftPersistence"];
use sotto_core::{
    diff_thread_detail, summarize_activity_for_wire, AgentThreadDetail, Observer, HOST_PROTOCOL_VERSION,
};

const READ_AHEAD_LIMIT: usize = 64;
/// The most threads one `settled-threads` read returns, and the default page size (`heldBackSettled.ts:18-19`).
pub const SETTLED_PAGE_MAX: usize = 50;
pub const SETTLED_PAGE_DEFAULT: usize = 30;

const GATED_PROVIDERS: &[(&str, &str)] = &[
    ("opencode", "provider-opencode"),
    ("cursor", "provider-cursor"),
    ("deepseek", "provider-deepseek"),
    ("hermes", "provider-hermes"),
    ("antigravity", "provider-antigravity"),
];

#[derive(Clone)]
struct ReadAheadEntry {
    revision: u64,
    digest: String,
}

static NEXT_WIRE_CONN_ID: AtomicU64 = AtomicU64::new(1);

/// Per-WebSocket-connection protocol v1 wire encoder implementing `tests/referee/fold.ts` and
/// `docs/host-protocol.md` (capability filtering, `model-catalog-revision`, `usable-models`,
/// `provider-mode-lists`, `settled-threads-on-request`, `changed-thread-records`,
/// `reply-thread-records`, `command-changed-thread-records`, `kept-parts`, `detail-delta`,
/// `detail-read-held`, `step-window`, and `activity-summaries`).
pub struct ClientWireState {
    /// Unique per-connection ID for transfer ownership (`HostBranchMoves`).
    pub conn_id: u64,
    /// Set to `true` when this WebSocket connection closes so in-flight transfers abort cleanly.
    pub conn_gone: Arc<AtomicBool>,
    /// Who this connection observes threads as, its own from the start, so the host can tell which threads each client
    /// shows.
    pub observer: Observer,
    /// This host's own ID, used when resolving `host:<hostId>:<id>` delegation links in `held_back_settled`.
    pub host_id: String,
    /// Whether this peer is a phone on a tailnet listener (not recorded as a desktop).
    /// Used to hide owlet threads/projects when the phone did not accept `owlets` (ADR-0213).
    pub is_phone_peer: bool,
    /// Set by an `observe` with `shown: false`: a desktop behind another app, whose threads stay observed but none is
    /// shown (ADR-0092). Kept until its next `observe`, so its own `observe-threads` shows nothing either, as on Node.
    pub hidden: bool,
    pub hello_done: bool,
    pub accepts: HashSet<String>,
    pub observed: HashSet<String>,
    last_models_revision: Option<u64>,
    last_models_variant: Option<String>,
    thread_records_revision: u64,
    last_threads: Option<Vec<Value>>,
    last_top: Option<Map<String, Value>>,
    last_host: Option<Map<String, Value>>,
    held_details: HashMap<String, AgentThreadDetail>,
    read_ahead: HashMap<String, ReadAheadEntry>,
    read_ahead_order: VecDeque<String>,
    /// Threads already sent in this connection's shell list while `settled-threads-on-request` is active.
    listed_threads: HashSet<String>,
    /// Per-thread step window cut while `step-window` is active (ADR-0194).
    step_windows: HashMap<String, StepWindowCut>,
    /// The answers this connection asked the receipt of and was told were not accepted yet (`answer-receipts`).
    pub answer_watches: sotto_core::command_receipts::AnswerWatches,
    /// Per-socket selection and composer state (`peer.selectedThreadId`, `peer.selectedProjectId`, `peer.editingThreadId`).
    pub selected_thread_id: Option<String>,
    pub selected_project_id: Option<String>,
    pub editing_thread_id: Option<String>,
    /// Per-socket one-at-a-time guard for large binary byte reads (`plugin-meshy-model-bytes`, `plugin-elevenlabs-sound-bytes`).
    pub preview_busy: Arc<AtomicBool>,
    /// Plugin feature negotiation state matching `Peer` in `src/host/socketServer.ts:2059-2068`.
    pub meshy_spending_asked: bool,
    pub meshy_spending: bool,
    pub elevenlabs_spending_asked: bool,
    pub elevenlabs_spending: bool,
    pub meshy_models_asked: bool,
    pub meshy_models: bool,
    pub meshy_phone: bool,
    pub elevenlabs_sounds_asked: bool,
    pub elevenlabs_sounds: bool,
    /// This desktop as the relay knows it once a hello accepted `watcher-tell`, as Node's `peer.tellWatcher`.
    pub tell_watcher: Option<Arc<sotto_core::tell_watcher::TellWatcherDesktop>>,
}

impl Default for ClientWireState {
    fn default() -> Self {
        Self {
            conn_id: NEXT_WIRE_CONN_ID.fetch_add(1, Ordering::Relaxed),
            conn_gone: Arc::new(AtomicBool::new(false)),
            observer: Observer::default(),
            host_id: String::new(),
            is_phone_peer: false,
            hidden: false,
            hello_done: false,
            accepts: HashSet::new(),
            observed: HashSet::new(),
            last_models_revision: None,
            last_models_variant: None,
            thread_records_revision: 0,
            last_threads: None,
            last_top: None,
            last_host: None,
            held_details: HashMap::new(),
            read_ahead: HashMap::new(),
            read_ahead_order: VecDeque::new(),
            listed_threads: HashSet::new(),
            step_windows: HashMap::new(),
            answer_watches: sotto_core::command_receipts::AnswerWatches::default(),
            selected_thread_id: None,
            selected_project_id: None,
            editing_thread_id: None,
            preview_busy: Arc::new(AtomicBool::new(false)),
            meshy_spending_asked: false,
            meshy_spending: false,
            elevenlabs_spending_asked: false,
            elevenlabs_spending: false,
            meshy_models_asked: false,
            meshy_models: false,
            meshy_phone: false,
            elevenlabs_sounds_asked: false,
            elevenlabs_sounds: false,
            tell_watcher: None,
        }
    }
}

impl ClientWireState {
    pub fn apply_hello(&mut self, accepts: impl IntoIterator<Item = String>) {
        self.hello_done = true;
        self.accepts = accepts.into_iter().collect();
        self.last_models_revision = None;
        self.last_models_variant = None;
        self.last_threads = None;
        self.last_top = None;
        self.last_host = None;
        // After a fresh hello, previously held details must be resent whole on next observe.
        self.held_details.clear();
        self.read_ahead.clear();
        self.read_ahead_order.clear();
        self.listed_threads.clear();
        self.step_windows.clear();
    }

    pub fn has(&self, feature: &str) -> bool {
        self.accepts.contains(feature)
    }

    pub fn set_observed(&mut self, thread_ids: &[String]) {
        let next: HashSet<String> = thread_ids.iter().cloned().collect();
        self.held_details.retain(|tid, _| next.contains(tid));
        self.step_windows.retain(|tid, _| next.contains(tid));
        self.observed = next;
    }

    pub fn observed_held_thread_ids(&self) -> Vec<String> {
        self.observed
            .iter()
            .filter(|tid| self.held_details.contains_key(*tid))
            .cloned()
            .collect()
    }

    /// Forces a whole `detail` event push for an observed thread (`repush_observed_held_details`).
    pub fn encode_whole_detail_push(
        &mut self,
        thread_id: &str,
        detail: Option<&AgentThreadDetail>,
    ) -> Value {
        let Some(detail) = detail else {
            self.held_details.remove(thread_id);
            self.step_windows.remove(thread_id);
            return json!({
                "v": HOST_PROTOCOL_VERSION,
                "event": "detail",
                "threadId": thread_id,
                "detail": Value::Null,
            });
        };
        let formatted = self.format_detail(detail);
        let windowed = self.apply_step_window(&formatted, None);
        self.held_details
            .insert(thread_id.to_string(), formatted);
        json!({
            "v": HOST_PROTOCOL_VERSION,
            "event": "detail",
            "threadId": thread_id,
            "detail": windowed,
        })
    }

    /// Whether this client's hello did not accept `provider`'s feature (`peer.unknownProviders` in Node).
    /// Unlike `hides_provider`, this does not include providers held on a headless host (`deepseek` when
    /// `provider-deepseek` was accepted), matching `socketServer.ts:2676` for `sign-in-start`.
    pub fn is_unknown_provider(&self, provider: &str) -> bool {
        GATED_PROVIDERS
            .iter()
            .any(|(prov, feat)| *prov == provider && !self.has(feat))
    }

    /// Whether this client is not sent threads of `provider`, since its hello does not accept that provider's feature.
    pub fn hides_provider(&self, provider: &str) -> bool {
        self.hidden_providers().contains(provider)
    }

    fn hidden_providers(&self) -> HashSet<&'static str> {
        let mut hidden: HashSet<&'static str> = GATED_PROVIDERS
            .iter()
            .filter(|(_, feat)| !self.has(feat))
            .map(|(prov, _)| *prov)
            .collect();
        // A headless host lists `provider-deepseek` in hello features while holding DeepSeek
        // (`heldOnHost`, ADR-0138, `src/shared/hostProtocol.ts:331-333`), so nothing of DeepSeek
        // is ever sent on the wire even when a client accepts `provider-deepseek`.
        hidden.insert("deepseek");
        hidden
    }

    /// Filters gated providers, `usable-models`, `provider-mode-lists`, `settled-threads-on-request`,
    /// and applies `model-catalog-revision` elision when the client already holds this exact catalog.
    fn filter_shell(&mut self, mut shell: Value, may_omit_catalog: bool, whole_settled: bool) -> Value {
        let hidden = self.hidden_providers();
        if let Some(obj) = shell.as_object_mut() {
            // Collect named models BEFORE holding back settled threads (`usable-models`, `socketServer.ts:909-914`).
            let named_models: HashSet<String> = if self.has("usable-models") {
                collect_named_models(obj)
            } else {
                HashSet::new()
            };
            // Identify hidden owlet threads and owlet-only projects before projecting peer selection/composer
            // (`withoutOwlets` in `src/shared/owletVisibility.ts:11-23` + `socketServer.ts:868-873`).
            let (hidden_owlet_threads, hidden_owlet_only_projects) = if self.is_phone_peer && !self.has("owlets") {
                let mut owlet_tids: HashSet<String> = HashSet::new();
                let mut owlet_pids: HashSet<String> = HashSet::new();
                let mut visible_pids: HashSet<String> = HashSet::new();
                if let Some(threads) = obj
                    .get("host")
                    .and_then(|h| h.get("threads"))
                    .and_then(Value::as_array)
                {
                    for t in threads {
                        let is_owlet = t.get("owlet").is_some_and(Value::is_object);
                        if is_owlet {
                            if let Some(tid) = t.get("id").and_then(Value::as_str) {
                                owlet_tids.insert(tid.to_string());
                            }
                        }
                        if let Some(pid) = t.get("projectId").and_then(Value::as_str) {
                            if is_owlet {
                                owlet_pids.insert(pid.to_string());
                            } else {
                                visible_pids.insert(pid.to_string());
                            }
                        }
                    }
                }
                owlet_pids.retain(|pid| !visible_pids.contains(pid));
                (owlet_tids, owlet_pids)
            } else {
                (HashSet::new(), HashSet::new())
            };

            // Project this socket peer's own selection and composer draft before stripping `PHONE_UNREAD_SHELL_PARTS`
            // (matching `src/host/socketServer.ts:853-882`). Always overwrite selection and clear unrelated legacy
            // composer fields so another peer's or host-global state never leaks to this socket.
            if obj.contains_key("activeProjectId") {
                let proj = self
                    .selected_project_id
                    .as_deref()
                    .filter(|p| !hidden_owlet_only_projects.contains(*p));
                obj.insert(
                    "activeProjectId".into(),
                    proj.map_or(Value::Null, |p| Value::String(p.to_string())),
                );
            }
            if obj.contains_key("activeThreadId") {
                let thr = self
                    .selected_thread_id
                    .as_deref()
                    .filter(|t| !hidden_owlet_threads.contains(*t));
                obj.insert(
                    "activeThreadId".into(),
                    thr.map_or(Value::Null, |t| Value::String(t.to_string())),
                );
            }
            let editing_draft = if self.editing_thread_id.is_some()
                && self.editing_thread_id == self.selected_thread_id
                && self
                    .editing_thread_id
                    .as_deref()
                    .is_none_or(|t| !hidden_owlet_threads.contains(t))
            {
                self.editing_thread_id.as_deref().and_then(|tid| {
                    obj.get("threadDrafts")
                        .and_then(Value::as_array)
                        .and_then(|arr| {
                            arr.iter().find(|d| d.get("threadId").and_then(Value::as_str) == Some(tid))
                        })
                        .cloned()
                        .map(|draft| (tid.to_string(), draft))
                })
            } else {
                None
            };
            if let Some((tid, draft)) = editing_draft {
                obj.insert("composing".into(), Value::Bool(true));
                obj.insert("draft".into(), draft.get("text").cloned().unwrap_or_else(|| json!("")));
                obj.insert("draftAttachments".into(), draft.get("attachments").cloned().unwrap_or_else(|| json!([])));
                obj.insert("draftThreadId".into(), Value::String(tid));
                obj.insert("draftRequestId".into(), draft.get("requestId").cloned().unwrap_or(Value::Null));
            } else if obj.contains_key("composing") {
                obj.insert("composing".into(), Value::Bool(false));
                obj.insert("draft".into(), Value::String(String::new()));
                obj.insert("draftAttachments".into(), Value::Array(Vec::new()));
                obj.insert("draftThreadId".into(), Value::Null);
                obj.insert("draftRequestId".into(), Value::Null);
            }
            if !hidden_owlet_threads.is_empty() {
                for key in [
                    "threadDrafts",
                    "deliveries",
                    "deliveredDrafts",
                    "obsoleteDrafts",
                    "followups",
                    "followupReceipts",
                    "threadDraftPersistence",
                    "unconfirmedSettings",
                    "nextTurnSettings",
                ] {
                    if let Some(arr) = obj.get_mut(key).and_then(Value::as_array_mut) {
                        arr.retain(|item| {
                            item.get("threadId")
                                .and_then(Value::as_str)
                                .is_none_or(|tid| !hidden_owlet_threads.contains(tid))
                        });
                    }
                }
            }
            // A phone, which says so by accepting activity summaries, is sent none of the parts no phone reads
            // (`PHONE_UNREAD_SHELL_PARTS` in `src/shared/hostProtocol.ts`).
            if self.has("activity-summaries") {
                for part in PHONE_UNREAD_SHELL_PARTS {
                    obj.remove(*part);
                }
            }
            if !hidden.is_empty() {
                if let Some(updates) = obj.get_mut("clientUpdates").and_then(Value::as_array_mut) {
                    updates.retain(|u| {
                        u.get("id")
                            .and_then(Value::as_str)
                            .is_none_or(|id| !hidden.contains(id))
                    });
                }
                if let Some(run) = obj.get_mut("clientUpdateRun").and_then(Value::as_object_mut) {
                    if let Some(line) = run.get_mut("line").and_then(Value::as_array_mut) {
                        line.retain(|item| item.as_str().is_none_or(|id| !hidden.contains(id)));
                        if line.is_empty() {
                            run.remove("line");
                        }
                    }
                }
                if let Some(catalogs) = obj.get_mut("skillCatalogs").and_then(Value::as_array_mut) {
                    catalogs.retain(|c| {
                        c.get("providerId")
                            .and_then(Value::as_str)
                            .is_none_or(|id| !hidden.contains(id))
                    });
                }
            }
            // Downgrade newer client-update channel/state/failure enum values for older clients
            // (`clientUpdateForOlderClient` / `clientUpdateWithoutNotListed`, `hostProtocol.ts:559-565`).
            if let Some(updates) = obj.get_mut("clientUpdates").and_then(Value::as_array_mut) {
                let knows_client_updates = self.has("client-updates");
                let knows_not_listed = self.has("client-update-not-listed");
                if !knows_client_updates || !knows_not_listed {
                    for u in updates.iter_mut() {
                        if let Some(map) = u.as_object_mut() {
                            if !knows_client_updates {
                                if map.get("channel").and_then(Value::as_str) == Some("mise") {
                                    map.insert("channel".into(), Value::String("unknown".into()));
                                }
                                if map.get("state").and_then(Value::as_str) == Some("queued") {
                                    map.insert("state".into(), Value::String("idle".into()));
                                }
                            }
                            if (!knows_client_updates || !knows_not_listed)
                                && map.get("failure").and_then(Value::as_str) == Some("not-listed")
                            {
                                map.insert("failure".into(), Value::String("installer".into()));
                            }
                        }
                    }
                }
            }
            let mut settled_held_back_count: Option<usize> = None;
            if let Some(host) = obj.get_mut("host").and_then(Value::as_object_mut) {
                if !hidden.is_empty() {
                    if let Some(provs) = host.get_mut("providers").and_then(Value::as_array_mut) {
                        provs.retain(|p| {
                            p.get("id")
                                .and_then(Value::as_str)
                                .is_none_or(|id| !hidden.contains(id))
                        });
                    }
                    if let Some(models) = host.get_mut("models").and_then(Value::as_array_mut) {
                        models.retain(|m| {
                            m.get("providerId")
                                .and_then(Value::as_str)
                                .is_none_or(|id| !hidden.contains(id))
                        });
                    }
                    if let Some(projects) = host.get_mut("projects").and_then(Value::as_array_mut) {
                        projects.retain(|p| {
                            p.get("providerId")
                                .and_then(Value::as_str)
                                .is_none_or(|id| !hidden.contains(id))
                        });
                    }
                    if let Some(threads) = host.get_mut("threads").and_then(Value::as_array_mut) {
                        let hidden_thread_ids: HashSet<String> = threads
                            .iter()
                            .filter(|t| {
                                t.get("providerId")
                                    .and_then(Value::as_str)
                                    .is_some_and(|id| hidden.contains(id))
                            })
                            .filter_map(|t| t.get("id").and_then(Value::as_str).map(ToString::to_string))
                            .collect();
                        threads.retain(|t| {
                            t.get("providerId")
                                .and_then(Value::as_str)
                                .is_none_or(|id| !hidden.contains(id))
                        });
                        if !hidden_thread_ids.is_empty() {
                            for t in threads.iter_mut() {
                                if let Some(map) = t.as_object_mut() {
                                    for link_key in ["startedFrom", "continuedFrom"] {
                                        if map
                                            .get(link_key)
                                            .and_then(|v| v.get("threadId"))
                                            .and_then(Value::as_str)
                                            .is_some_and(|tid| hidden_thread_ids.contains(tid))
                                        {
                                            map.remove(link_key);
                                        }
                                    }
                                    if map
                                        .get("delegatedBy")
                                        .and_then(Value::as_str)
                                        .is_some_and(|tid| hidden_thread_ids.contains(tid))
                                    {
                                        map.remove("delegatedBy");
                                    }
                                }
                            }
                        }
                    }
                }
                // A phone whose hello did not accept `owlets` sees no owlet threads or owlet-only projects (ADR-0213).
                if !hidden_owlet_threads.is_empty() {
                    if let Some(threads) = host.get_mut("threads").and_then(Value::as_array_mut) {
                        threads.retain(|t| {
                            t.get("id")
                                .and_then(Value::as_str)
                                .is_none_or(|id| !hidden_owlet_threads.contains(id))
                        });
                        for t in threads.iter_mut() {
                            if let Some(map) = t.as_object_mut() {
                                for link_key in ["startedFrom", "continuedFrom"] {
                                    if map
                                        .get(link_key)
                                        .and_then(|v| v.get("threadId"))
                                        .and_then(Value::as_str)
                                        .is_some_and(|tid| hidden_owlet_threads.contains(tid))
                                    {
                                        map.remove(link_key);
                                    }
                                }
                                if map
                                    .get("delegatedBy")
                                    .and_then(Value::as_str)
                                    .is_some_and(|tid| hidden_owlet_threads.contains(tid))
                                {
                                    map.remove("delegatedBy");
                                }
                            }
                        }
                    }
                    if !hidden_owlet_only_projects.is_empty() {
                        if let Some(projects) = host.get_mut("projects").and_then(Value::as_array_mut) {
                            projects.retain(|p| {
                                p.get("id")
                                    .and_then(Value::as_str)
                                    .is_none_or(|id| !hidden_owlet_only_projects.contains(id))
                            });
                        }
                    }
                }

                // Hold back settled threads for clients that accept `settled-threads-on-request` (ADR-0028).
                if self.has("settled-threads-on-request") && !whole_settled {
                    let projects_slice = host
                        .get("projects")
                        .and_then(Value::as_array)
                        .map(Vec::as_slice)
                        .unwrap_or(&[]);
                    let threads_slice = host
                        .get("threads")
                        .and_then(Value::as_array)
                        .map(Vec::as_slice)
                        .unwrap_or(&[]);
                    let held = held_back_settled(
                        threads_slice,
                        projects_slice,
                        |id| {
                            self.observed.contains(id)
                                || self.selected_thread_id.as_deref() == Some(id)
                                || self.listed_threads.contains(id)
                        },
                        (!self.host_id.is_empty()).then_some(self.host_id.as_str()),
                    );
                    let mut shelf_count = 0usize;
                    if !held.is_empty() {
                        for t in threads_slice {
                            let tid = t.get("id").and_then(Value::as_str).unwrap_or("");
                            let has_delegator = t
                                .get("delegatedBy")
                                .and_then(Value::as_str)
                                .is_some_and(|s| !s.is_empty());
                            if held.contains(tid) && !has_delegator {
                                shelf_count += 1;
                            }
                        }
                        if let Some(threads) = host.get_mut("threads").and_then(Value::as_array_mut) {
                            threads.retain(|t| {
                                t.get("id")
                                    .and_then(Value::as_str)
                                    .is_none_or(|id| !held.contains(id))
                            });
                        }
                    }
                    if let Some(threads) = host.get("threads").and_then(Value::as_array) {
                        for t in threads {
                            if let Some(id) = t.get("id").and_then(Value::as_str) {
                                self.listed_threads.insert(id.to_string());
                            }
                        }
                    }
                    settled_held_back_count = Some(shelf_count);
                }

                // Cut unready unused models for clients that accept `usable-models` (ADR-0028).
                let usable_variant_key = if self.has("usable-models") {
                    host.get_mut("models")
                        .and_then(Value::as_array_mut)
                        .map(|models| apply_usable_models(models, &named_models))
                } else {
                    None
                };

                if self.has("model-catalog-revision") {
                    if let Some(rev) = host.get("modelsRevision").and_then(Value::as_u64) {
                        if may_omit_catalog
                            && self.last_models_revision == Some(rev)
                            && self.last_models_variant == usable_variant_key
                        {
                            host.remove("models");
                        } else {
                            self.last_models_revision = Some(rev);
                            self.last_models_variant = usable_variant_key;
                        }
                    }
                } else {
                    host.remove("modelsRevision");
                }

                // Deduplicate `providerModes` into `providerModeLists` for clients accepting `provider-mode-lists`.
                if self.has("provider-mode-lists") {
                    if let Some(models) = host.get_mut("models").and_then(Value::as_array_mut) {
                        let lists = apply_provider_mode_lists(models);
                        if !lists.is_empty() {
                            host.insert("providerModeLists".into(), Value::Array(lists));
                        }
                    }
                }
            }
            if let Some(count) = settled_held_back_count {
                obj.insert("settledHeldBack".into(), Value::from(count));
            }
        }
        shell
    }

    /// Computes one `settled-threads` page for a peer that accepted `settled-threads-on-request`
    /// (`socketServer.ts:2141-2149`, `heldBackSettled.ts:69-105`).
    pub fn settled_threads_page(
        &mut self,
        raw_shell: Value,
        after: Option<&str>,
        query: Option<&str>,
        limit: Option<usize>,
        found: Option<&HashSet<String>>,
    ) -> Value {
        let catalog_sent = self.last_models_revision;
        let catalog_variant = self.last_models_variant.clone();
        let whole = self.filter_shell(raw_shell, false, true);
        self.last_models_revision = catalog_sent;
        self.last_models_variant = catalog_variant;

        let projects = whole
            .get("host")
            .and_then(|h| h.get("projects"))
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let threads = whole
            .get("host")
            .and_then(|h| h.get("threads"))
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let held = held_back_settled(
            threads,
            projects,
            |id| {
                self.observed.contains(id)
                    || self.selected_thread_id.as_deref() == Some(id)
                    || self.listed_threads.contains(id)
            },
            (!self.host_id.is_empty()).then_some(self.host_id.as_str()),
        );
        let candidates: Vec<&Value> = threads
            .iter()
            .filter(|t| {
                let id = t.get("id").and_then(Value::as_str).unwrap_or("");
                let has_delegator = t
                    .get("delegatedBy")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty());
                held.contains(id) && !has_delegator
            })
            .collect();
        settled_page(&candidates, projects, after, query, limit, found)
    }

    /// Encodes the shell returned inside a `hello` or `shell` response.
    pub fn encode_reply_shell(&mut self, raw_shell: Value) -> Value {
        let mut shell = self.filter_shell(raw_shell, false, false);
        if self.has("reply-thread-records") {
            self.thread_records_revision += 1;
            let rev = self.thread_records_revision;
            let threads = shell
                .get("host")
                .and_then(|h| h.get("threads"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            self.last_threads = Some(threads);
            self.last_top = None;
            self.last_host = None;
            if let Some(obj) = shell.as_object_mut() {
                obj.insert("threadRecordsRevision".into(), Value::from(rev));
            }
        } else {
            self.last_threads = None;
            self.last_top = None;
            self.last_host = None;
        }
        shell
    }

    /// Encodes a shell an answer carries as Node's plain `shell(peer)` does, as `check-answer` answers: filtered for this
    /// client, with its catalog whole and no revision, and moving nothing a later push or command answer is measured from.
    pub fn encode_plain_shell(&mut self, raw_shell: Value) -> Value {
        let catalog_sent = self.last_models_revision;
        let catalog_variant = self.last_models_variant.clone();
        let mut shell = self.filter_shell(raw_shell, false, false);
        self.last_models_revision = catalog_sent;
        self.last_models_variant = catalog_variant;
        if let Some(host) = shell.get_mut("host").and_then(Value::as_object_mut) {
            host.remove("modelsRevision");
        }
        shell
    }

    /// Encodes the shell returned inside a `command` response.
    pub fn encode_command_shell(&mut self, raw_shell: Value) -> Value {
        let mut shell = self.filter_shell(raw_shell, true, false);
        if self.has("command-changed-thread-records") {
            if let Some(ref prev_threads) = self.last_threads {
                let next_threads = shell
                    .get("host")
                    .and_then(|h| h.get("threads"))
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let wire_threads = build_thread_records_diff(
                    prev_threads,
                    &next_threads,
                    self.thread_records_revision,
                    self.thread_records_revision + 1,
                );
                if let Some(obj) = shell.as_object_mut() {
                    obj.insert("threadRecords".into(), wire_threads);
                    if let Some(host) = obj.get_mut("host").and_then(Value::as_object_mut) {
                        host.insert("threads".into(), Value::Array(Vec::new()));
                    }
                }
            }
        }
        shell
    }

    /// Encodes an async `event: "shell"` push frame for this connection.
    pub fn encode_shell_push(&mut self, raw_shell: Value) -> Value {
        let filtered = self.filter_shell(raw_shell, true, false);
        if !self.has("changed-thread-records") {
            return json!({
                "v": HOST_PROTOCOL_VERSION,
                "event": "shell",
                "state": filtered,
            });
        }

        let next_threads = filtered
            .get("host")
            .and_then(|h| h.get("threads"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let prev_rev = self.thread_records_revision;
        let next_rev = prev_rev + 1;
        let wire_threads = match self.last_threads.as_ref() {
            Some(prev) => build_thread_records_diff(prev, &next_threads, prev_rev, next_rev),
            None => json!({
                "revision": next_rev,
                "base": Value::Null,
                "changed": next_threads,
            }),
        };

        let mut wire_state = filtered.clone();
        if let Some(host) = wire_state.get_mut("host").and_then(Value::as_object_mut) {
            host.insert("threads".into(), Value::Array(Vec::new()));
        }

        // Apply `kept-parts` elision when we have a matching baseline from `prev_rev`.
        let final_state = if self.has("kept-parts") {
            if let (Some(prev_top), Some(prev_host)) = (&self.last_top, &self.last_host) {
                elide_kept_parts(&wire_state, prev_top, prev_host)
            } else {
                wire_state.clone()
            }
        } else {
            wire_state.clone()
        };

        self.thread_records_revision = next_rev;
        self.last_threads = Some(next_threads);
        if let Some(obj) = filtered.as_object() {
            let mut top = obj.clone();
            top.remove("host");
            self.last_top = Some(top);
            if let Some(host) = obj.get("host").and_then(Value::as_object) {
                let mut h = host.clone();
                h.remove("threads");
                self.last_host = Some(h);
            }
        }

        json!({
            "v": HOST_PROTOCOL_VERSION,
            "event": "shell",
            "state": final_state,
            "threads": wire_threads,
        })
    }

    /// Slices `formatted` through this peer's `step-window` cut (matching `windowedFor` in
    /// `src/host/socketServer.ts:1147-1158`).
    fn apply_step_window(
        &mut self,
        formatted: &AgentThreadDetail,
        moved: Option<Option<&StepWindowStart>>,
    ) -> AgentThreadDetail {
        if !self.has("step-window") {
            return formatted.clone();
        }
        let held = self.step_windows.get(&formatted.thread_id);
        let keeps = held.is_some_and(|h| match &h.start {
            None => h.steps > 0,
            Some(s) => formatted.messages.iter().any(|m| m.id == s.from),
        });
        let start = match moved {
            Some(m) => m.cloned(),
            None => {
                if keeps {
                    held.and_then(|h| h.start.clone())
                } else {
                    step_window_start(formatted, STEP_WINDOW_STEPS)
                }
            }
        };
        let (windowed, cut) = detail_in_step_window(formatted, start.as_ref());
        self.step_windows.insert(formatted.thread_id.clone(), cut);
        windowed
    }

    /// Current step count inside this peer's step window for `thread_id`, used by `earlier-steps`
    /// (`socketServer.ts:2159`).
    pub fn step_window_current_steps(&self, detail: &AgentThreadDetail) -> usize {
        let formatted = self.format_detail(detail);
        let start = self
            .step_windows
            .get(&detail.thread_id)
            .and_then(|cut| cut.start.as_ref());
        detail_in_step_window(&formatted, start).1.steps
    }

    /// Records an `earlier-steps` read with an explicit widened start (`socketServer.ts:2171`).
    pub fn record_earlier_steps_read(
        &mut self,
        detail: &AgentThreadDetail,
        start: Option<&StepWindowStart>,
    ) -> AgentThreadDetail {
        let formatted = self.format_detail(detail);
        let windowed = self.apply_step_window(&formatted, Some(start));
        if self.observed.contains(&formatted.thread_id) {
            self.held_details
                .insert(formatted.thread_id.clone(), formatted);
        }
        windowed
    }

    /// Formats a thread detail for a direct `detail` read (applying `activity-summaries` and
    /// `step-window` if active) and updates this connection's held revision or `detail-read-held` cache.
    pub fn record_detail_read(&mut self, detail: &AgentThreadDetail) -> AgentThreadDetail {
        let formatted = self.format_detail(detail);
        let windowed = self.apply_step_window(&formatted, None);
        if self.observed.contains(&formatted.thread_id) {
            self.held_details
                .insert(formatted.thread_id.clone(), formatted);
        } else if self.has("detail-delta") && self.has("detail-read-held") && !self.has("step-window") {
            let digest = detail_content_digest(&windowed);
            self.read_ahead.insert(
                windowed.thread_id.clone(),
                ReadAheadEntry {
                    revision: windowed.revision,
                    digest,
                },
            );
            self.read_ahead_order.retain(|id| id != &windowed.thread_id);
            self.read_ahead_order.push_back(windowed.thread_id.clone());
            while self.read_ahead_order.len() > READ_AHEAD_LIMIT {
                if let Some(oldest) = self.read_ahead_order.pop_front() {
                    self.read_ahead.remove(&oldest);
                }
            }
        }
        windowed
    }

    /// Whether this client is sent records with cut bodies: a desktop that accepts `activity-bodies` and not summaries
    /// (ADR-0025, October 18 amendment), as Node's socket server decides at hello.
    pub fn takes_cut_bodies(&self) -> bool {
        self.has("activity-bodies") && !self.has("activity-summaries")
    }

    /// Formats a thread detail for this client: summaries when it accepts `activity-summaries`, records with cut bodies
    /// when it accepts `activity-bodies`, and the records whole otherwise. No record carries its agents' steps, which
    /// only the host's own sub-agent store reads, as Node's socket server sends them.
    pub fn format_detail(&self, detail: &AgentThreadDetail) -> AgentThreadDetail {
        let record_for_client: fn(&Value) -> Value = if self.takes_cut_bodies() {
            |record| cut_activity_bodies(record, ACTIVITY_BODY_LIMIT)
        } else if self.has("activity-summaries") {
            summarize_activity_for_wire
        } else {
            strip_agent_steps
        };
        let hidden = self.hidden_providers();
        let messages = if hidden.is_empty() {
            detail.messages.clone()
        } else {
            detail
                .messages
                .iter()
                .cloned()
                .map(|mut msg| {
                    if msg
                        .handover
                        .as_ref()
                        .and_then(|h| h.get("provider"))
                        .and_then(Value::as_str)
                        .is_some_and(|prov| hidden.contains(prov))
                    {
                        msg.handover = None;
                    }
                    msg
                })
                .collect()
        };
        AgentThreadDetail {
            thread_id: detail.thread_id.clone(),
            revision: detail.revision,
            messages,
            activities: detail.activities.iter().map(record_for_client).collect(),
            earlier_available: detail.earlier_available,
            earlier_steps: detail.earlier_steps,
        }
    }

    /// Produces a push frame for a newly observed thread, honoring `detail-read-held` (#1990)
    /// and `step-window` (ADR-0194).
    pub fn encode_observe_detail_push(
        &mut self,
        thread_id: &str,
        detail: Option<&AgentThreadDetail>,
    ) -> Option<Value> {
        let Some(detail) = detail else {
            self.held_details.remove(thread_id);
            self.read_ahead.remove(thread_id);
            self.step_windows.remove(thread_id);
            return Some(json!({
                "v": HOST_PROTOCOL_VERSION,
                "event": "detail",
                "threadId": thread_id,
                "detail": Value::Null,
            }));
        };
        let formatted = self.format_detail(detail);
        if !self.has("step-window") {
            if let Some(read) = self.read_ahead.get(thread_id).cloned() {
                if formatted.revision >= read.revision {
                    self.read_ahead.remove(thread_id);
                    if detail_content_digest(&formatted) == read.digest {
                        self.held_details
                            .insert(thread_id.to_string(), formatted.clone());
                        if formatted.revision == read.revision {
                            return None;
                        }
                        return Some(json!({
                            "v": HOST_PROTOCOL_VERSION,
                            "event": "detail-delta",
                            "threadId": thread_id,
                            "delta": {
                                "threadId": thread_id,
                                "baseRevision": read.revision,
                                "revision": formatted.revision,
                                "messageDeltas": [],
                                "activityDeltas": [],
                            },
                        }));
                    }
                }
            }
        }
        let windowed = self.apply_step_window(&formatted, None);
        self.held_details
            .insert(thread_id.to_string(), formatted);
        Some(json!({
            "v": HOST_PROTOCOL_VERSION,
            "event": "detail",
            "threadId": thread_id,
            "detail": windowed,
        }))
    }

    /// Encodes a live thread detail update for an observed thread, returning `None` if this client
    /// already holds `detail.revision` or newer (#2699).
    pub fn encode_detail_update_push(&mut self, detail: &AgentThreadDetail) -> Option<Value> {
        if !self.observed.contains(&detail.thread_id) {
            return None;
        }
        let formatted = self.format_detail(detail);
        if let Some(held) = self.held_details.get(&detail.thread_id) {
            if formatted.revision <= held.revision {
                return None;
            }
            if self.has("detail-delta") {
                if let Some(mut delta) = diff_thread_detail(held, &formatted) {
                    if self.has("step-window") {
                        if let Some(cut) = self.step_windows.get_mut(&detail.thread_id) {
                            delta = delta_in_step_window(delta, cut);
                            step_window_after_delta(cut, &delta);
                        }
                    }
                    self.held_details
                        .insert(detail.thread_id.clone(), formatted);
                    return Some(json!({
                        "v": HOST_PROTOCOL_VERSION,
                        "event": "detail-delta",
                        "threadId": detail.thread_id,
                        "delta": delta,
                    }));
                }
            }
        }
        let windowed = self.apply_step_window(&formatted, None);
        self.held_details
            .insert(detail.thread_id.clone(), formatted);
        Some(json!({
            "v": HOST_PROTOCOL_VERSION,
            "event": "detail",
            "threadId": detail.thread_id,
            "detail": windowed,
        }))
    }
}

fn detail_content_digest(detail: &AgentThreadDetail) -> String {
    let mut copy = detail.clone();
    copy.revision = 0;
    let raw = serde_json::to_vec(&copy).unwrap_or_default();
    sotto_core::workspace::sha256_hex(&raw)
}

fn build_thread_records_diff(
    prev: &[Value],
    next: &[Value],
    base_rev: u64,
    next_rev: u64,
) -> Value {
    let prev_map: HashMap<&str, &Value> = prev
        .iter()
        .filter_map(|t| t.get("id").and_then(Value::as_str).map(|id| (id, t)))
        .collect();
    let next_ids: Vec<&str> = next
        .iter()
        .filter_map(|t| t.get("id").and_then(Value::as_str))
        .collect();
    let prev_ids: Vec<&str> = prev
        .iter()
        .filter_map(|t| t.get("id").and_then(Value::as_str))
        .collect();
    let next_set: HashSet<&str> = next_ids.iter().copied().collect();

    let changed: Vec<Value> = next
        .iter()
        .filter(|t| {
            t.get("id")
                .and_then(Value::as_str)
                .is_none_or(|id| prev_map.get(id).copied() != Some(*t))
        })
        .cloned()
        .collect();
    let removed: Vec<&str> = prev_ids
        .iter()
        .copied()
        .filter(|id| !next_set.contains(id))
        .collect();

    let mut obj = Map::new();
    obj.insert("revision".into(), Value::from(next_rev));
    obj.insert("base".into(), Value::from(base_rev));
    obj.insert("changed".into(), Value::Array(changed));
    if !removed.is_empty() {
        obj.insert(
            "removed".into(),
            Value::Array(removed.into_iter().map(Value::from).collect()),
        );
    }
    if prev_ids != next_ids {
        obj.insert(
            "order".into(),
            Value::Array(next_ids.into_iter().map(Value::from).collect()),
        );
    }
    Value::Object(obj)
}

fn elide_kept_parts(
    wire_state: &Value,
    prev_top: &Map<String, Value>,
    prev_host: &Map<String, Value>,
) -> Value {
    let Some(obj) = wire_state.as_object() else {
        return wire_state.clone();
    };
    let mut top = Map::new();
    let mut kept_top = Vec::new();
    for (k, v) in obj {
        if k == "host" {
            continue;
        }
        if prev_top.get(k) == Some(v) {
            kept_top.push(Value::String(k.clone()));
        } else {
            top.insert(k.clone(), v.clone());
        }
    }
    if !kept_top.is_empty() {
        top.insert("kept".into(), Value::Array(kept_top));
    }

    if let Some(host_obj) = obj.get("host").and_then(Value::as_object) {
        let mut host = Map::new();
        let mut kept_host = Vec::new();
        for (k, v) in host_obj {
            // Matching `SOCKET_HOST_SENT` in `src/host/socketServer.ts`: threads and catalog fields
            // are always carried directly rather than elided into `host.kept`.
            if matches!(
                k.as_str(),
                "threads" | "models" | "modelsRevision" | "providerModeLists"
            ) {
                host.insert(k.clone(), v.clone());
            } else if prev_host.get(k) == Some(v) {
                kept_host.push(Value::String(k.clone()));
            } else {
                host.insert(k.clone(), v.clone());
            }
        }
        if !kept_host.is_empty() {
            host.insert("kept".into(), Value::Array(kept_host));
        }
        top.insert("host".into(), Value::Object(host));
    }
    Value::Object(top)
}

fn collect_named_models(shell_obj: &Map<String, Value>) -> HashSet<String> {
    let mut named = HashSet::new();
    if let Some(threads) = shell_obj
        .get("host")
        .and_then(|h| h.get("threads"))
        .and_then(Value::as_array)
    {
        for t in threads {
            if let Some(mid) = t.get("modelId").and_then(Value::as_str) {
                named.insert(mid.to_string());
            }
        }
    }
    if let Some(mid) = shell_obj
        .get("configuration")
        .and_then(|c| c.get("newThreadModelId"))
        .and_then(Value::as_str)
    {
        named.insert(mid.to_string());
    }
    if let Some(wp) = shell_obj.get("watcherPhone") {
        if let Some(mid) = wp
            .get("current")
            .and_then(|c| c.get("modelId"))
            .and_then(Value::as_str)
        {
            named.insert(mid.to_string());
        }
        if let Some(mid) = wp
            .get("nextTurnOptions")
            .and_then(|c| c.get("modelId"))
            .and_then(Value::as_str)
        {
            named.insert(mid.to_string());
        }
    }
    named
}

/// Strips `[context]` suffix from a model ID (`baseModelId`, `modelCatalog.ts`).
fn base_model_id(id: &str) -> &str {
    if let Some(open) = id.rfind('[') {
        if id.ends_with(']') && open > 0 {
            return &id[..open];
        }
    }
    id
}

/// Filters `models` in-place to keep every ready model plus any unready model referenced in `named`
/// (`usableModels`, `src/host/usableModels.ts:15-33`), returning the variant key of kept unready IDs.
fn apply_usable_models(models: &mut Vec<Value>, named: &HashSet<String>) -> String {
    let mut listed: HashSet<String> = HashSet::new();
    let mut unready: HashSet<String> = HashSet::new();
    for m in models.iter() {
        if let Some(id) = m.get("id").and_then(Value::as_str) {
            listed.insert(id.to_string());
            if m.get("ready").and_then(Value::as_bool) != Some(true) {
                unready.insert(id.to_string());
            }
        }
    }
    if unready.is_empty() {
        return String::new();
    }
    let mut kept: HashSet<String> = HashSet::new();
    for name in named {
        let resolved = if listed.contains(name) {
            name.as_str()
        } else {
            base_model_id(name)
        };
        if unready.contains(resolved) {
            kept.insert(resolved.to_string());
        }
    }
    models.retain(|m| {
        m.get("ready").and_then(Value::as_bool) == Some(true)
            || m.get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| kept.contains(id))
    });
    let mut sorted: Vec<&str> = kept.iter().map(String::as_str).collect();
    sorted.sort_unstable();
    sorted.join("\n")
}

/// Deduplicates `providerModes` across `models` into `providerModeLists` (`shareProviderModes`,
/// `src/host/providerModeLists.ts:14-31`).
fn apply_provider_mode_lists(models: &mut [Value]) -> Vec<Value> {
    let mut lists: Vec<Value> = Vec::new();
    let mut places: HashMap<String, usize> = HashMap::new();
    for m in models.iter_mut() {
        let Some(obj) = m.as_object_mut() else {
            continue;
        };
        let Some(modes) = obj.get("providerModes").filter(|v| !v.is_null()).cloned() else {
            continue;
        };
        let key = serde_json::to_string(&modes).unwrap_or_default();
        let idx = match places.get(&key).copied() {
            Some(i) => i,
            None => {
                let i = lists.len();
                places.insert(key, i);
                lists.push(modes);
                i
            }
        };
        obj.remove("providerModes");
        obj.insert("providerModeList".into(), Value::from(idx));
    }
    lists
}

fn parse_timestamp_ms(val: Option<&Value>) -> Option<i64> {
    let s = val?.as_str()?;
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

/// When `thread` was settled in ms, `Some(i64::MIN)` when settled without a timestamp, or `None` when open
/// (`settledSince`, `src/host/heldBackSettled.ts:22-30`).
fn settled_since(thread: &Value, project: Option<&Value>) -> Option<i64> {
    let thread_ws = parse_timestamp_ms(thread.get("workspaceSettledAt"));
    let project_ws = project.and_then(|p| parse_timestamp_ms(p.get("workspaceSettledAt")));
    let workspace = thread_ws.is_some() || project_ws.is_some();

    let archived = parse_timestamp_ms(thread.get("archivedAt"));

    let override_val = thread.get("settledOverride").and_then(Value::as_str);
    let provider_ts = parse_timestamp_ms(thread.get("settledAt"));
    let provider = match override_val {
        Some("active") => false,
        Some("settled") => true,
        _ => provider_ts.is_some(),
    };

    if !workspace && archived.is_none() && !provider {
        return None;
    }
    let mut best: Option<i64> = None;
    for ts in [
        workspace.then_some(thread_ws).flatten(),
        workspace.then_some(project_ws).flatten(),
        archived,
        provider.then_some(provider_ts).flatten(),
    ]
    .into_iter()
    .flatten()
    {
        best = Some(best.map_or(ts, |prev| prev.max(ts)));
    }
    Some(best.unwrap_or(i64::MIN))
}

fn local_parent_id<'a>(delegated_by: Option<&'a str>, host_id: Option<&str>) -> Option<&'a str> {
    let raw = delegated_by.filter(|s| !s.is_empty())?;
    if let Some(rest) = raw.strip_prefix("host:") {
        let (hid, tid) = rest.split_once(':')?;
        if host_id == Some(hid) && !tid.is_empty() {
            return Some(tid);
        }
        return None;
    }
    Some(raw)
}

/// Computes the set of settled thread IDs held back from a peer's shell list (`heldBackSettled`,
/// `src/host/heldBackSettled.ts:41-61`).
fn held_back_settled<F>(
    threads: &[Value],
    projects: &[Value],
    kept: F,
    host_id: Option<&str>,
) -> HashSet<String>
where
    F: Fn(&str) -> bool,
{
    let by_project: HashMap<&str, &Value> = projects
        .iter()
        .filter_map(|p| p.get("id").and_then(Value::as_str).map(|id| (id, p)))
        .collect();
    let by_id: HashMap<&str, &Value> = threads
        .iter()
        .filter_map(|t| t.get("id").and_then(Value::as_str).map(|id| (id, t)))
        .collect();

    let mut asking: HashSet<&str> = HashSet::new();
    for thread in threads {
        let has_requests = thread
            .get("requests")
            .and_then(Value::as_array)
            .is_some_and(|r| !r.is_empty());
        if !has_requests {
            continue;
        }
        let mut cursor = Some(thread);
        while let Some(cur) = cursor {
            let Some(cid) = cur.get("id").and_then(Value::as_str) else {
                break;
            };
            if !asking.insert(cid) {
                break;
            }
            let parent = local_parent_id(cur.get("delegatedBy").and_then(Value::as_str), host_id);
            cursor = parent.and_then(|pid| by_id.get(pid).copied());
        }
    }

    let mut held = HashSet::new();
    for thread in threads {
        let Some(tid) = thread.get("id").and_then(Value::as_str) else {
            continue;
        };
        if asking.contains(tid) || kept(tid) {
            continue;
        }
        let proj = thread
            .get("projectId")
            .and_then(Value::as_str)
            .and_then(|pid| by_project.get(pid).copied());
        if settled_since(thread, proj).is_some() {
            held.insert(tid.to_string());
        }
    }
    held
}

fn read_settled_cursor(text: &str) -> Option<(i64, &str)> {
    let (head, id) = text.split_once(':')?;
    if head.is_empty() {
        return None;
    }
    let since = if head == "-" {
        i64::MIN
    } else {
        head.parse::<i64>().ok()?
    };
    Some((since, id))
}

fn write_settled_cursor(since: i64, id: &str) -> String {
    if since == i64::MIN {
        format!("-:{id}")
    } else {
        format!("{since}:{id}")
    }
}

fn settled_precedes(a_since: i64, a_id: &str, b_since: i64, b_id: &str) -> bool {
    a_since > b_since || (a_since == b_since && a_id < b_id)
}

fn settled_follows(since: i64, id: &str, cur_since: i64, cur_id: &str) -> bool {
    since < cur_since || (since == cur_since && id > cur_id)
}

/// Returns `{ "threads": [...], "next": ... }` matching `settledPage` (`heldBackSettled.ts:69-105`).
fn settled_page(
    held: &[&Value],
    projects: &[Value],
    after: Option<&str>,
    query: Option<&str>,
    limit: Option<usize>,
    found: Option<&HashSet<String>>,
) -> Value {
    let by_project: HashMap<&str, &Value> = projects
        .iter()
        .filter_map(|p| p.get("id").and_then(Value::as_str).map(|id| (id, p)))
        .collect();
    let words = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let cursor = after.and_then(read_settled_cursor);
    let size = limit
        .unwrap_or(SETTLED_PAGE_DEFAULT)
        .clamp(1, SETTLED_PAGE_MAX);

    let mut items: Vec<(&Value, i64, &str)> = Vec::new();
    for &thread in held {
        let tid = thread.get("id").and_then(Value::as_str).unwrap_or("");
        let proj = thread
            .get("projectId")
            .and_then(Value::as_str)
            .and_then(|pid| by_project.get(pid).copied());
        let since = settled_since(thread, proj).unwrap_or(i64::MIN);
        if let Some((cur_since, cur_id)) = cursor {
            if !settled_follows(since, tid, cur_since, cur_id) {
                continue;
            }
        }
        if let Some(ref needle) = words {
            let matched_words = found.is_some_and(|set| set.contains(tid));
            if !matched_words {
                let title = thread.get("title").and_then(Value::as_str).unwrap_or("");
                let ptitle = proj
                    .and_then(|p| p.get("title"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let prov = thread.get("providerId").and_then(Value::as_str).unwrap_or("");
                let haystack = format!("{title} {ptitle} {prov}").to_lowercase();
                if !haystack.contains(needle.as_str()) {
                    continue;
                }
            }
        }
        items.push((thread, since, tid));
    }
    items.sort_by(|a, b| {
        if settled_precedes(a.1, a.2, b.1, b.2) {
            std::cmp::Ordering::Less
        } else if a.1 == b.1 && a.2 == b.2 {
            std::cmp::Ordering::Equal
        } else {
            std::cmp::Ordering::Greater
        }
    });
    let has_more = items.len() > size;
    let page: Vec<Value> = items.iter().take(size).map(|(t, _, _)| (*t).clone()).collect();
    let next = if has_more {
        items
            .get(size - 1)
            .map(|(_, since, tid)| Value::String(write_settled_cursor(*since, tid)))
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    json!({
        "threads": page,
        "next": next,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn detail() -> AgentThreadDetail {
        let output: String = (0..400).map(|line| format!("out {line:04}\n")).collect();
        AgentThreadDetail {
            thread_id: "t".into(),
            revision: 1,
            messages: Vec::new(),
            activities: vec![json!({ "id": "a", "kind": "command", "title": "Ran it", "output": output })],
            earlier_available: None,
            earlier_steps: None,
        }
    }

    fn client(accepts: &[&str]) -> ClientWireState {
        let mut wire = ClientWireState::default();
        wire.apply_hello(accepts.iter().map(ToString::to_string));
        wire
    }

    /// The shell `check-answer` carries is Node's plain `shell(peer)`: whole, naming no records or catalog revision, and
    /// moving nothing the next push or command answer is measured from.
    #[test]
    fn a_plain_shell_moves_nothing_a_later_shell_is_measured_from() {
        let mut wire = client(&["changed-thread-records", "reply-thread-records", "command-changed-thread-records", "model-catalog-revision"]);
        let shell = |title: &str, catalog: u64| {
            json!({ "host": { "threads": [{ "id": "t", "title": title, "providerId": "codex" }], "models": [{ "id": "m", "providerId": "codex" }], "modelsRevision": catalog } })
        };
        wire.encode_reply_shell(shell("A", 2));
        let measured_from = |wire: &ClientWireState| (wire.thread_records_revision, wire.last_threads.clone(), wire.last_models_revision);
        let before = measured_from(&wire);
        let plain = wire.encode_plain_shell(shell("B", 3));
        assert_eq!(plain["host"]["threads"][0]["title"], "B", "the threads go whole");
        assert_eq!(plain["host"]["models"], json!([{ "id": "m", "providerId": "codex" }]), "and so does the catalog");
        assert!(plain.get("threadRecordsRevision").is_none() && plain["host"].get("modelsRevision").is_none());
        assert_eq!(measured_from(&wire), before);
    }

    /// A desktop that accepts `activity-bodies` and not summaries is sent cut bodies; one that accepts summaries is sent
    /// summaries; any other client is sent the records whole, as Node's socket server decides (ADR-0025).
    #[test]
    fn each_client_is_sent_the_records_its_hello_accepts() {
        let whole = detail();
        let cut = client(&["activity-bodies"]).format_detail(&whole);
        assert!(cut.activities[0]["cut"]["output"].is_number());
        assert!(cut.activities[0]["output"].as_str().unwrap().len() <= sotto_core::activity_bodies::ACTIVITY_BODY_LIMIT);
        let summaries = client(&["activity-bodies", "activity-summaries"]).format_detail(&whole);
        assert!(summaries.activities[0].get("output").is_none() && summaries.activities[0].get("cut").is_none());
        assert_eq!(client(&[]).format_detail(&whole).activities, whole.activities);
    }

    /// No client is sent an agent's steps, whatever its hello accepts, as Node's socket server strips them.
    #[test]
    fn no_client_is_sent_agents_steps() {
        let mut with_steps = detail();
        with_steps.activities = vec![json!({ "id": "g", "kind": "agents", "agents": [{ "id": "x", "steps": [{ "id": "s" }] }] })];
        for accepts in [&[][..], &["activity-bodies"][..]] {
            assert!(client(accepts).format_detail(&with_steps).activities[0]["agents"][0].get("steps").is_none(), "{accepts:?}");
        }
    }

    /// A body that grows reaches a desktop that takes cut bodies as a delta carrying the record cut again.
    #[test]
    fn a_growing_body_is_sent_cut_in_its_delta() {
        let mut wire = client(&["activity-bodies", "detail-delta"]);
        wire.set_observed(&["t".to_string()]);
        let mut grown = detail();
        let first = wire.encode_detail_update_push(&grown).unwrap();
        assert_eq!(first["event"], "detail");
        let output: String = (0..800).map(|line| format!("out {line:04}\n")).collect();
        grown.revision = 2;
        grown.activities[0]["output"] = json!(output);
        let delta = wire.encode_detail_update_push(&grown).unwrap();
        assert_eq!(delta["event"], "detail-delta");
        let record = &delta["delta"]["activityDeltas"][0]["record"];
        assert_eq!(record["cut"]["output"], output.len());
        assert!(record["output"].as_str().unwrap().len() <= ACTIVITY_BODY_LIMIT);
    }

    #[test]
    fn downgrades_client_update_enums_and_hides_owlets_from_older_phones() {
        let raw = json!({
            "activeThreadId": "t-owlet",
            "activeProjectId": "p-owlet",
            "composing": false,
            "draft": "",
            "draftAttachments": [],
            "draftThreadId": null,
            "draftRequestId": null,
            "clientUpdates": [{
                "id": "codex",
                "installed": "0.154.0",
                "behind": true,
                "canInstall": false,
                "channel": "mise",
                "state": "queued",
                "failure": "not-listed"
            }],
            "clientUpdateRun": {
                "total": 2,
                "done": 0,
                "line": ["codex", "opencode"]
            },
            "followups": [
                { "id": "f1", "threadId": "t-owlet", "text": "secret owlet prompt" },
                { "id": "f2", "threadId": "t-normal", "text": "visible prompt" }
            ],
            "deliveries": [
                { "commandId": "c1", "threadId": "t-owlet", "draftId": "d1" },
                { "commandId": "c2", "threadId": "t-normal", "draftId": "d2" }
            ],
            "threadDrafts": [
                { "threadId": "t-owlet", "draftId": "d1", "text": "owlet draft", "attachments": [], "requestId": null },
                { "threadId": "t-normal", "draftId": "d2", "text": "normal draft", "attachments": [], "requestId": null }
            ],
            "host": {
                "projects": [
                    { "id": "p-owlet", "providerId": "codex" },
                    { "id": "p-normal", "providerId": "codex" }
                ],
                "threads": [
                    { "id": "t-owlet", "projectId": "p-owlet", "providerId": "codex", "owlet": { "name": "Owl", "role": "Helper" } },
                    { "id": "t-normal", "projectId": "p-normal", "providerId": "codex", "owlet": null }
                ]
            }
        });

        // Older phone without `client-updates`, `client-update-not-listed`, or `owlets`:
        let mut old_phone = client(&[]);
        old_phone.is_phone_peer = true;
        old_phone.selected_thread_id = Some("t-owlet".into());
        old_phone.selected_project_id = Some("p-owlet".into());
        old_phone.editing_thread_id = Some("t-owlet".into());
        let filtered = old_phone.encode_reply_shell(raw.clone());
        assert_eq!(filtered["clientUpdates"][0]["channel"], "unknown");
        assert_eq!(filtered["clientUpdates"][0]["state"], "idle");
        assert_eq!(filtered["clientUpdates"][0]["failure"], "installer");
        assert_eq!(filtered["clientUpdateRun"]["line"], json!(["codex"]));
        assert_eq!(filtered["activeThreadId"], Value::Null);
        assert_eq!(filtered["activeProjectId"], Value::Null);
        assert_eq!(filtered["composing"], false);
        assert_eq!(filtered["followups"].as_array().unwrap().len(), 1);
        assert_eq!(filtered["followups"][0]["threadId"], "t-normal");
        assert_eq!(filtered["deliveries"].as_array().unwrap().len(), 1);
        assert_eq!(filtered["threadDrafts"].as_array().unwrap().len(), 1);
        assert_eq!(filtered["host"]["threads"].as_array().unwrap().len(), 1);
        assert_eq!(filtered["host"]["threads"][0]["id"], "t-normal");
        assert_eq!(filtered["host"]["projects"].as_array().unwrap().len(), 1);
        assert_eq!(filtered["host"]["projects"][0]["id"], "p-normal");

        // Phone with `owlets` and `client-updates` (but not `client-update-not-listed`):
        let mut newer_phone = client(&["owlets", "client-updates"]);
        newer_phone.is_phone_peer = true;
        let filtered2 = newer_phone.encode_reply_shell(raw.clone());
        assert_eq!(filtered2["clientUpdates"][0]["channel"], "mise");
        assert_eq!(filtered2["clientUpdates"][0]["state"], "queued");
        assert_eq!(filtered2["clientUpdates"][0]["failure"], "installer");
        assert_eq!(filtered2["host"]["threads"].as_array().unwrap().len(), 2);
        assert_eq!(filtered2["followups"].as_array().unwrap().len(), 2);

        // Desktop with all features keeps `not-listed` and owlets untouched:
        let mut desktop = client(&["owlets", "client-updates", "client-update-not-listed"]);
        let filtered3 = desktop.encode_reply_shell(raw);
        assert_eq!(filtered3["clientUpdates"][0]["failure"], "not-listed");
        assert_eq!(filtered3["host"]["threads"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn usable_models_provider_mode_lists_and_settled_threads_on_request_match_node() {
        let modes = json!([{ "id": "default", "label": "Default" }, { "id": "plan", "label": "Plan" }]);
        let raw = json!({
            "configuration": { "newThreadModelId": "m-unready-default" },
            "host": {
                "modelsRevision": 4,
                "models": [
                    { "id": "m-ready", "providerId": "codex", "ready": true, "providerModes": modes },
                    { "id": "m-unready-default", "providerId": "codex", "ready": false, "providerModes": modes },
                    { "id": "m-unready-thread", "providerId": "codex", "ready": false },
                    { "id": "m-unready-unused", "providerId": "codex", "ready": false }
                ],
                "projects": [{ "id": "p1", "title": "Alpha" }],
                "threads": [
                    { "id": "t-open", "projectId": "p1", "title": "Open", "providerId": "codex", "modelId": "m-ready", "requests": [] },
                    { "id": "t-settled-1", "projectId": "p1", "title": "Old work", "providerId": "codex", "modelId": "m-unready-thread[1m]", "workspaceSettledAt": "2026-11-28T01:00:00Z", "requests": [] },
                    { "id": "t-settled-2", "projectId": "p1", "title": "Newer work", "providerId": "codex", "modelId": "m-ready", "workspaceSettledAt": "2026-11-28T02:00:00Z", "requests": [] },
                    { "id": "t-settled-asking", "projectId": "p1", "title": "Asking", "providerId": "codex", "modelId": "m-ready", "workspaceSettledAt": "2026-11-28T03:00:00Z", "requests": [{ "id": "r1" }] }
                ]
            }
        });

        let mut phone = client(&[
            "usable-models",
            "provider-mode-lists",
            "settled-threads-on-request",
            "model-catalog-revision",
        ]);
        let shell = phone.encode_reply_shell(raw.clone());

        // `usable-models`: drops `m-unready-unused`, keeps `m-ready`, `m-unready-default`, and `m-unready-thread` (referenced via `[1m]` even though its thread is settled).
        let model_ids: Vec<&str> = shell["host"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_str().unwrap())
            .collect();
        assert_eq!(model_ids, vec!["m-ready", "m-unready-default", "m-unready-thread"]);

        // `provider-mode-lists`: deduplicates identical `providerModes` into one list.
        assert_eq!(shell["host"]["providerModeLists"].as_array().unwrap().len(), 1);
        assert_eq!(shell["host"]["models"][0]["providerModeList"], 0);
        assert!(shell["host"]["models"][0].get("providerModes").is_none());
        assert_eq!(shell["host"]["models"][1]["providerModeList"], 0);
        assert!(shell["host"]["models"][2].get("providerModeList").is_none());

        // `settled-threads-on-request`: keeps open + asking threads, holds back the 2 quiet settled ones.
        let thread_ids: Vec<&str> = shell["host"]["threads"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].as_str().unwrap())
            .collect();
        assert_eq!(thread_ids, vec!["t-open", "t-settled-asking"]);
        assert_eq!(shell["settledHeldBack"], 2);

        // `settled_threads_page`: returns newest settled first, with pagination cursor.
        let page1 = phone.settled_threads_page(raw.clone(), None, None, Some(1), None);
        assert_eq!(page1["threads"].as_array().unwrap().len(), 1);
        assert_eq!(page1["threads"][0]["id"], "t-settled-2");
        let cursor = page1["next"].as_str().expect("next cursor");
        let page2 = phone.settled_threads_page(raw, Some(cursor), None, Some(1), None);
        assert_eq!(page2["threads"].as_array().unwrap().len(), 1);
        assert_eq!(page2["threads"][0]["id"], "t-settled-1");
        assert!(page2["next"].is_null());

        // Even when a client accepts `provider-deepseek`, a headless host holds DeepSeek out of
        // `host.providers`, `host.models`, and `host.threads` (ADR-0138, `hostProtocol.ts:331-333`).
        let mut ds_peer = client(&["provider-deepseek", "provider-hermes"]);
        let ds_shell = ds_peer.encode_reply_shell(json!({
            "host": {
                "providers": [{ "id": "codex" }, { "id": "deepseek" }, { "id": "hermes" }],
                "models": [{ "id": "m1", "providerId": "deepseek", "ready": true }],
                "threads": [{ "id": "t1", "providerId": "deepseek" }]
            }
        }));
        let prov_ids: Vec<&str> = ds_shell["host"]["providers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].as_str().unwrap())
            .collect();
        assert_eq!(prov_ids, vec!["codex", "hermes"]);
        assert!(ds_shell["host"]["models"].as_array().unwrap().is_empty());
        assert!(ds_shell["host"]["threads"].as_array().unwrap().is_empty());
    }
}
