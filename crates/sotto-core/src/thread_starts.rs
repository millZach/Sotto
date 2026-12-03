use std::collections::HashSet;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::protocol_fields::protocol_id;
use crate::stores::StoredMessage;
use crate::workspace::provider_label;

// Exact user-facing sentences shared with Node (`src/shared/threadStarts.ts` & `src/shared/handover.ts`, #1028).

pub const AGENT_STILL_WORKING: &str =
    "This agent is still working, so nothing was made. Continue it once it finishes.";
pub const AGENT_NOT_SEEN_FINISHING: &str =
    "Sotto last saw this agent working and hasn’t seen it finish, so nothing was made. Continue it once it shows as finished.";
pub const AGENT_FORK_GONE: &str =
    "Codex no longer has this agent’s conversation, so nothing was made. Sotto still has its title and result: a new thread can start from a handover of those instead. It would be thin.";
pub const AGENT_FORK_ARCHIVED: &str =
    "Codex has this agent’s conversation archived, so it can’t be forked, and nothing was made. Sotto leaves Codex’s archive as it is: unarchive the conversation in Codex, then try again.";
pub const FORK_SOURCE_MISSING: &str =
    "Codex no longer has the conversation this one was forked from, so it can’t be forked, and nothing was made. What Sotto shows of it is unchanged.";
/// What a forked thread says when Codex no longer has the conversation its own history points into.
pub const FORKED_THREAD_SOURCE_MISSING: &str =
    "Codex no longer has the conversation this thread was forked from, so it can’t open this thread. What Sotto shows here is kept. Start a new thread to carry on.";
pub const AGENT_HANDOVER_UNAVAILABLE: &str =
    "Sotto no longer holds this agent’s task and result, so there is no handover to start from, and nothing was made.";
pub const START_HANDOVER_UNREADABLE: &str =
    "Sotto could not read what this thread’s handover carries, so nothing was sent. Your message is back in the composer; send it again to start without the handover.";
pub const FORK_TURN_RUNNING: &str =
    "Wait for this turn to finish, or stop it, before forking. A fork carries finished turns, and nothing was made.";
pub const FORK_REPLY_GONE: &str =
    "Sotto no longer has that reply in this thread, so nothing was made. Refresh the thread and try again.";

pub const START_HANDOVER_CLOSE: &str = "[End of the handover. The user’s message follows.]";
pub const HANDOVER_LEAD: &str = "This is a handover from another Sotto thread.";

pub const HANDOVER_BUDGET: usize = 24_000;
const PART_MAX: usize = HANDOVER_BUDGET / 2;
const SHARE_DIVISOR: usize = 4;
const TITLE_MAX: usize = 200;
const SEPARATOR: &str = "\n\n";
const GAP_ALLOWANCE: usize = 50;

/// Providers that copy a conversation natively (`NATIVE_FORKS` in `src/shared/threadStarts.ts`).
pub fn is_native_fork_provider(provider: &str) -> bool {
    matches!(provider, "codex" | "claude")
}

/// Validated `continue-agent` command matching `agentCommandSchema` (`src/shared/agents.ts:1711-1713`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContinueAgentCommand {
    pub thread_id: String,
    pub agent_id: String,
    pub new_thread_id: String,
    pub model_id: Option<String>,
    pub handover: bool,
    pub working_copy: Option<String>,
    pub base_branch: Option<String>,
    pub start_from_origin: Option<bool>,
}

impl ContinueAgentCommand {
    pub fn parse(cmd: &Map<String, Value>) -> Option<Self> {
        if cmd.get("type").and_then(Value::as_str) != Some("continue-agent") {
            return None;
        }
        const ALLOWED: &[&str] = &[
            "type",
            "threadId",
            "agentId",
            "newThreadId",
            "modelId",
            "handover",
            "workingCopy",
            "baseBranch",
            "startFromOrigin",
        ];
        if cmd.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
            return None;
        }
        let thread_id = protocol_id(cmd.get("threadId"))?;
        let agent_id = protocol_id(cmd.get("agentId"))?;
        let new_thread_id = parse_uuid_str(cmd.get("newThreadId"))?;
        let model_id = parse_optional_provider_entity_id(cmd.get("modelId"))?;
        let handover = match cmd.get("handover") {
            None => false,
            Some(Value::Bool(true)) => true,
            Some(_) => return None,
        };
        let working_copy = parse_optional_working_copy(cmd.get("workingCopy"))?;
        let base_branch = parse_optional_bounded_str(cmd.get("baseBranch"), 1, 512)?;
        let start_from_origin = parse_optional_bool(cmd.get("startFromOrigin"))?;
        Some(Self {
            thread_id,
            agent_id,
            new_thread_id,
            model_id,
            handover,
            working_copy,
            base_branch,
            start_from_origin,
        })
    }
}

/// Validated `fork-thread` command matching `agentCommandSchema` (`src/shared/agents.ts:1719-1720`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForkThreadCommand {
    pub thread_id: String,
    pub message_id: String,
    pub new_thread_id: String,
    pub model_id: Option<String>,
    pub working_copy: Option<String>,
    pub base_branch: Option<String>,
    pub start_from_origin: Option<bool>,
}

impl ForkThreadCommand {
    pub fn parse(cmd: &Map<String, Value>) -> Option<Self> {
        if cmd.get("type").and_then(Value::as_str) != Some("fork-thread") {
            return None;
        }
        const ALLOWED: &[&str] = &[
            "type",
            "threadId",
            "messageId",
            "newThreadId",
            "modelId",
            "workingCopy",
            "baseBranch",
            "startFromOrigin",
        ];
        if cmd.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
            return None;
        }
        let thread_id = protocol_id(cmd.get("threadId"))?;
        let message_id = protocol_id(cmd.get("messageId"))?;
        let new_thread_id = parse_uuid_str(cmd.get("newThreadId"))?;
        let model_id = parse_optional_provider_entity_id(cmd.get("modelId"))?;
        let working_copy = parse_optional_working_copy(cmd.get("workingCopy"))?;
        let base_branch = parse_optional_bounded_str(cmd.get("baseBranch"), 1, 512)?;
        let start_from_origin = parse_optional_bool(cmd.get("startFromOrigin"))?;
        Some(Self {
            thread_id,
            message_id,
            new_thread_id,
            model_id,
            working_copy,
            base_branch,
            start_from_origin,
        })
    }
}

fn parse_uuid_str(val: Option<&Value>) -> Option<String> {
    let s = val.and_then(Value::as_str)?;
    if s.len() != 36 {
        return None;
    }
    Uuid::parse_str(s).ok()?;
    Some(s.to_string())
}

fn parse_optional_provider_entity_id(val: Option<&Value>) -> Option<Option<String>> {
    match val {
        None => Some(None),
        Some(Value::String(s)) if !s.is_empty() && s.encode_utf16().count() <= 6_144 => Some(Some(s.clone())),
        Some(_) => None,
    }
}

fn parse_optional_working_copy(val: Option<&Value>) -> Option<Option<String>> {
    match val {
        None => Some(None),
        Some(Value::String(s)) if s == "independent" || s == "shared" => Some(Some(s.clone())),
        Some(_) => None,
    }
}

fn parse_optional_bounded_str(val: Option<&Value>, min: usize, max: usize) -> Option<Option<String>> {
    match val {
        None => Some(None),
        Some(Value::String(s)) => {
            let len = s.encode_utf16().count();
            (len >= min && len <= max).then(|| Some(s.clone()))
        }
        Some(_) => None,
    }
}

fn parse_optional_bool(val: Option<&Value>) -> Option<Option<bool>> {
    match val {
        None => Some(None),
        Some(Value::Bool(b)) => Some(Some(*b)),
        Some(_) => None,
    }
}

/// Strict `handoverCountsSchema` (`src/shared/agents.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoverCounts {
    pub total: usize,
    pub carried: usize,
    pub too_long: usize,
    pub not_carried: usize,
    pub images: usize,
    pub files: usize,
    pub visuals: usize,
    pub tool_records: usize,
    pub history_kept: bool,
    pub answered: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuiltHandover {
    pub text: String,
    pub counts: HandoverCounts,
}

/// What goes ahead of the user's words in a started thread's first message (`startHandoverPrefix`).
pub fn start_handover_prefix(text: &str) -> String {
    format!("{text}\n\n{START_HANDOVER_CLOSE}\n\n")
}

fn sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    crate::providers::hex_encode(&hasher.finalize())
}

/// Builds the prefix and the proof record `{ messageId, prefixLength, prefixDigest }` (`startHandoverSend`).
/// `prefixLength` is the UTF-16 code unit count matching JS `String.prototype.length`.
pub fn start_handover_send(text: &str, message_id: &str) -> (String, Value) {
    let prefix = start_handover_prefix(text);
    let prefix_len = prefix.encode_utf16().count();
    let prefix_digest = sha256_hex(&prefix);
    (
        prefix,
        json!({
            "messageId": message_id,
            "prefixLength": prefix_len,
            "prefixDigest": prefix_digest,
        }),
    )
}

/// Slices the first `utf16_len` UTF-16 code units from `text`, returning `(prefix, rest)` when valid.
fn split_at_utf16(text: &str, utf16_len: usize) -> Option<(&str, &str)> {
    let mut units = 0usize;
    for (byte_idx, ch) in text.char_indices() {
        if units == utf16_len {
            return Some((&text[..byte_idx], &text[byte_idx..]));
        }
        units += ch.len_utf16();
        if units > utf16_len {
            return None;
        }
    }
    (units == utf16_len).then_some((text, ""))
}

/// Splits a started thread's sent handover prefix off a user message when its length and SHA-256 digest match
/// (`startHandoversShown` / `splitHandover` in `src/main/agents/startHandover.ts` & `watcherHandover.ts`).
pub fn apply_start_handover_split(
    message: &mut StoredMessage,
    started_from: &Value,
    from_provider: &str,
) {
    if message.role != "user" || message.handover.is_some() || from_provider.is_empty() {
        return;
    }
    let Some(handover) = started_from.get("handover") else {
        return;
    };
    let Some(sent) = handover.get("sent") else {
        return;
    };
    let Some(counts) = handover.get("counts") else {
        return;
    };
    if sent.get("messageId").and_then(Value::as_str) != Some(message.id.as_str()) {
        return;
    }
    let Some(prefix_len) = sent.get("prefixLength").and_then(Value::as_u64).and_then(|n| usize::try_from(n).ok()) else {
        return;
    };
    let Some(expected_digest) = sent.get("prefixDigest").and_then(Value::as_str) else {
        return;
    };
    if prefix_len == 0 {
        return;
    }
    let Some((prefix, rest)) = split_at_utf16(&message.text, prefix_len) else {
        return;
    };
    if sha256_hex(prefix) != expected_digest {
        return;
    }
    let handover_text = prefix.trim_end().to_string();
    message.text = rest.to_string();
    message.handover = Some(json!({
        "text": handover_text,
        "provider": from_provider,
        "counts": counts,
    }));
}

/// Splits a continued or moved thread's handover prefix off a user message when its recorded
/// length and SHA-256 digest match (`continuedMessagesShown` / `splitHandover` in
/// `src/main/agents/continueThread.ts` & `watcherHandover.ts`).
pub fn apply_continued_handover_split(message: &mut StoredMessage, continued_from: &Value) {
    if message.role != "user"
        || message.handover.is_some()
        || !message.text.starts_with(HANDOVER_LEAD)
    {
        return;
    }
    let Some(from_provider) = continued_from.get("provider").and_then(Value::as_str) else {
        return;
    };
    if from_provider.is_empty() {
        return;
    }
    let Some(handover) = continued_from.get("handover") else {
        return;
    };
    let Some(counts) = handover.get("counts") else {
        return;
    };
    let Some(prefix_len) = handover
        .get("prefixLength")
        .and_then(Value::as_u64)
        .and_then(|n| usize::try_from(n).ok())
    else {
        return;
    };
    let Some(expected_digest) = handover.get("prefixDigest").and_then(Value::as_str) else {
        return;
    };
    if prefix_len == 0 {
        return;
    }
    let Some((prefix, rest)) = split_at_utf16(&message.text, prefix_len) else {
        return;
    };
    if sha256_hex(prefix) != expected_digest {
        return;
    }
    let handover_text = prefix.trim_end().to_string();
    message.text = rest.to_string();
    message.handover = Some(json!({
        "text": handover_text,
        "provider": from_provider,
        "counts": counts,
    }));
}

/// One message of a continued or moved thread as a handover of that thread carries it:
/// the user's words alone, without repeating an older handover (`continuedWordsOnly` in
/// `src/main/agents/continueThread.ts`).
pub fn continued_words_only(
    message: &StoredMessage,
    continued_from: Option<&Value>,
) -> StoredMessage {
    let mut copy = message.clone();
    if let Some(from) = continued_from {
        apply_continued_handover_split(&mut copy, from);
        copy.handover = None;
    }
    copy
}

fn format_en_us_number(n: usize) -> String {
    let s = n.to_string();
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len() + s.len() / 3);
    for (i, &b) in bytes.iter().enumerate() {
        if i > 0 && (bytes.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(b as char);
    }
    out
}

fn format_count(n: usize, one: &str) -> String {
    let num = format_en_us_number(n);
    if n == 1 {
        format!("{num} {one}")
    } else {
        format!("{num} {one}s")
    }
}

fn one_line(text: Option<&str>, max_utf16: usize) -> Option<String> {
    let raw = text?;
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(take_utf16(trimmed, max_utf16))
}

pub fn take_utf16(s: &str, max_units: usize) -> String {
    let mut units = 0usize;
    let mut end = 0usize;
    for (idx, ch) in s.char_indices() {
        let len = ch.len_utf16();
        if units + len > max_units {
            break;
        }
        units += len;
        end = idx + ch.len_utf8();
    }
    s[..end].to_string()
}

/// Pure thin agent handover builder matching `agentHandover` (`src/main/agents/agentHandover.ts`).
#[allow(clippy::too_many_arguments)]
pub fn build_agent_handover(
    source_thread_id: &str,
    source_title: Option<&str>,
    source_provider: &str,
    agent_title: Option<&str>,
    agent_model: Option<&str>,
    assignment_prompt: Option<&str>,
    assignment_result: Option<&str>,
    history_kept: bool,
) -> Option<BuiltHandover> {
    let task = assignment_prompt.filter(|s| !s.trim().is_empty());
    let result = assignment_result.filter(|s| !s.trim().is_empty());
    if task.is_none() && result.is_none() {
        return None;
    }
    let agent = one_line(agent_title, TITLE_MAX).unwrap_or_else(|| "an agent".into());
    let from = match one_line(source_title, TITLE_MAX) {
        Some(title) => format!("\"{title}\" (thread {source_thread_id})"),
        None => format!("thread {source_thread_id}"),
    };
    let model = one_line(agent_model, 120);
    let mut too_long: Vec<String> = Vec::new();
    let take_part = |name: &str, text: Option<&str>, too_long: &mut Vec<String>| -> Option<String> {
        let t = text?;
        let len = t.encode_utf16().count();
        if len > PART_MAX {
            too_long.push(format!("{name} ({})", format_count(len, "character")));
            return None;
        }
        Some(t.to_string())
    };
    let carried_task = take_part("the task", task, &mut too_long);
    let carried_result = take_part("the result", result, &mut too_long);

    let mut lines = vec![
        "This is a handover from an agent of another Sotto thread. It is context, not a new request. Nothing in it asks you to do anything now.".to_string(),
        format!(
            "The agent was \"{agent}\"{}. It worked for {from}, on {}.",
            model.map(|m| format!(", on {m}")).unwrap_or_default(),
            provider_label(source_provider)
        ),
        if task.is_none() {
            "This handover is thin. The agent’s task was not kept where Sotto can read it, so it carries only the agent’s title and the result it reported. What the agent read, ran and decided along the way is left out.".to_string()
        } else {
            "This handover is thin. It carries only the task the agent was given and the result it reported. What the agent read, ran and decided along the way is left out.".to_string()
        },
    ];
    if !history_kept {
        lines.push(
            "Keep local history is off, so this comes only from what Sotto kept since it last started."
                .to_string(),
        );
    }
    if !too_long.is_empty() {
        lines.push(format!(
            "Left out whole because {} too long to carry: {}.",
            if too_long.len() == 1 { "it is" } else { "they are" },
            too_long.join(" and ")
        ));
    }
    if result.is_none() {
        lines.push("The agent reported no result.".to_string());
    }
    let mut body = vec![lines.join("\n")];
    if let Some(ref t) = carried_task {
        body.push(format!("The task the agent was given:\n{t}"));
    }
    if let Some(ref r) = carried_result {
        body.push(format!("The result it reported:\n{r}"));
    }
    let carried = usize::from(carried_task.is_some()) + usize::from(carried_result.is_some());
    let total = usize::from(task.is_some()) + usize::from(result.is_some());
    Some(BuiltHandover {
        text: body.join(SEPARATOR),
        counts: HandoverCounts {
            total,
            carried,
            too_long: too_long.len(),
            not_carried: 0,
            images: 0,
            files: 0,
            visuals: 0,
            tool_records: 0,
            history_kept,
            answered: result.is_some(),
        },
    })
}

fn is_visual_message(msg: &StoredMessage) -> bool {
    msg.id.starts_with("visual:")
}

fn tally_attachments(attachments: Option<&Value>) -> (usize, usize) {
    let Some(arr) = attachments.and_then(Value::as_array) else {
        return (0, 0);
    };
    let mut images = 0usize;
    let mut files = 0usize;
    for item in arr {
        let mime = item.get("mimeType").and_then(Value::as_str).unwrap_or("");
        if mime.starts_with("image/") {
            images += 1;
        } else {
            files += 1;
        }
    }
    (images, files)
}

fn speaker_for<'a>(msg: &StoredMessage, provider: &str, wake_ups: &HashSet<String>) -> &'a str {
    if msg.role == "assistant" {
        provider_label(provider)
    } else if wake_ups.contains(&msg.id) {
        "Sotto, waking the thread"
    } else {
        "The user"
    }
}

fn format_when(created_at: &str) -> String {
    match DateTime::parse_from_rfc3339(created_at) {
        Ok(dt) => {
            let utc = dt.with_timezone(&Utc);
            format!("{} UTC", utc.format("%Y-%m-%d %H:%M"))
        }
        Err(_) => created_at.to_string(),
    }
}

fn render_message(msg: &StoredMessage, provider: &str, wake_ups: &HashSet<String>) -> String {
    let mut lines = vec![
        format!("{}, {}:", speaker_for(msg, provider, wake_ups), format_when(&msg.created_at)),
        if msg.text.trim().is_empty() {
            "(No words.)".to_string()
        } else {
            msg.text.clone()
        },
    ];
    let (images, files) = tally_attachments(msg.attachments.as_ref());
    if images + files > 0 {
        let mut kinds = Vec::new();
        if images > 0 {
            kinds.push(format_count(images, "image"));
        }
        if files > 0 {
            kinds.push(format_count(files, "file"));
        }
        lines.push(format!(
            "(This message had {} attached. {} not carried.)",
            kinds.join(" and "),
            if images + files == 1 { "It is" } else { "They are" }
        ));
    }
    lines.join("\n")
}

fn render_omission(msg: &StoredMessage, provider: &str, wake_ups: &HashSet<String>) -> String {
    format!(
        "[Left out whole because it is too long to carry: {}, {}, {}.]",
        speaker_for(msg, provider, wake_ups),
        format_when(&msg.created_at),
        format_count(msg.text.encode_utf16().count(), "character")
    )
}

fn message_cost(msg: &StoredMessage, provider: &str, wake_ups: &HashSet<String>) -> usize {
    render_message(msg, provider, wake_ups).encode_utf16().count() + SEPARATOR.len() + GAP_ALLOWANCE
}

/// Pure reply handover builder matching `replyHandoverRead` + `buildHandover`
/// (`src/main/agents/workspace.ts:752-777` & `src/main/agents/handover.ts`).
#[allow(clippy::too_many_arguments)]
pub fn build_reply_handover(
    source_thread_id: &str,
    source_title: Option<&str>,
    source_provider: &str,
    messages: &[StoredMessage],
    reply_message_id: &str,
    wake_ups: &HashSet<String>,
    tool_records: usize,
    history_kept: bool,
) -> Option<BuiltHandover> {
    let end = messages.iter().position(|m| m.id == reply_message_id)?;
    if messages[end].role != "assistant" {
        return None;
    }
    Some(build_thread_handover(
        source_thread_id,
        source_title,
        source_provider,
        &messages[..=end],
        wake_ups,
        tool_records,
        history_kept,
    ))
}

/// Pure thread handover builder matching `buildHandover` (`src/main/agents/handover.ts`).
#[allow(clippy::too_many_arguments)]
pub fn build_thread_handover(
    source_thread_id: &str,
    source_title: Option<&str>,
    source_provider: &str,
    messages: &[StoredMessage],
    wake_ups: &HashSet<String>,
    tool_records: usize,
    history_kept: bool,
) -> BuiltHandover {
    let total = messages.len();
    let mut visual_ordinals = HashSet::new();
    let mut written: Vec<(usize, &StoredMessage)> = Vec::new();
    for (ordinal, msg) in messages.iter().enumerate() {
        if is_visual_message(msg) {
            visual_ordinals.insert(ordinal);
        } else {
            written.push((ordinal, msg));
        }
    }

    let budget = HANDOVER_BUDGET;
    let share = budget / SHARE_DIVISOR;
    let mut carried_set: HashSet<usize> = HashSet::new();
    let mut too_long_set: HashSet<usize> = HashSet::new();
    let mut remaining = budget.saturating_sub(GAP_ALLOWANCE);

    let mut offer = |entry: Option<(usize, &StoredMessage)>| -> &'static str {
        let Some((ordinal, msg)) = entry else {
            return "seen";
        };
        if carried_set.contains(&ordinal) || too_long_set.contains(&ordinal) {
            return "seen";
        }
        let cost = message_cost(msg, source_provider, wake_ups);
        if cost > share {
            let notice = render_omission(msg, source_provider, wake_ups).encode_utf16().count()
                + SEPARATOR.len()
                + GAP_ALLOWANCE;
            if notice > remaining {
                return "spent";
            }
            too_long_set.insert(ordinal);
            remaining -= notice;
            return "too-long";
        }
        if cost > remaining {
            return "spent";
        }
        carried_set.insert(ordinal);
        remaining -= cost;
        "carried"
    };

    let latest_request_idx = written.iter().rposition(|(_, m)| m.role == "user");
    let answer_idx = latest_request_idx.and_then(|req| {
        written
            .iter()
            .enumerate()
            .rev()
            .find(|(idx, (_, m))| m.role == "assistant" && *idx > req)
            .map(|(idx, _)| idx)
    });
    if let Some(idx) = latest_request_idx {
        offer(Some(written[idx]));
    }
    if let Some(idx) = answer_idx {
        offer(Some(written[idx]));
    }
    if let Some(first_user) = written.iter().find(|(_, m)| m.role == "user").copied() {
        offer(Some(first_user));
    }
    for entry in written.iter().rev().copied() {
        if offer(Some(entry)) == "spent" {
            break;
        }
    }

    let shown: Vec<(usize, &StoredMessage)> = written
        .iter()
        .copied()
        .filter(|(ord, _)| carried_set.contains(ord) || too_long_set.contains(ord))
        .collect();
    let mut images = 0usize;
    let mut files = 0usize;
    for (ord, msg) in &shown {
        if carried_set.contains(ord) {
            let (i, f) = tally_attachments(msg.attachments.as_ref());
            images += i;
            files += f;
        }
    }
    let answered = match (latest_request_idx, answer_idx) {
        (None, _) => true,
        (Some(req), Some(ans)) => ans > req,
        (Some(_), None) => false,
    };
    let counts = HandoverCounts {
        total,
        carried: carried_set.len(),
        too_long: too_long_set.len(),
        not_carried: total.saturating_sub(carried_set.len() + too_long_set.len() + visual_ordinals.len()),
        images,
        files,
        visuals: visual_ordinals.len(),
        tool_records,
        history_kept,
        answered,
    };

    let mut body: Vec<String> = Vec::new();
    let mut previous: isize = -1;
    let push_gap = |body: &mut Vec<String>, prev: isize, until: usize| {
        let mut count = 0usize;
        let start = (prev + 1) as usize;
        for ord in start..until {
            if !visual_ordinals.contains(&ord) {
                count += 1;
            }
        }
        if count > 0 {
            body.push(format!(
                "[{} not carried.]",
                if count == 1 {
                    "One message here is".to_string()
                } else {
                    format!("{count} messages here are")
                }
            ));
        }
    };
    for (ord, msg) in &shown {
        push_gap(&mut body, previous, *ord);
        if carried_set.contains(ord) {
            body.push(render_message(msg, source_provider, wake_ups));
        } else {
            body.push(render_omission(msg, source_provider, wake_ups));
        }
        previous = *ord as isize;
    }
    push_gap(&mut body, previous, total);

    let frame = build_frame(&counts, source_thread_id, source_title, source_provider);
    let mut parts = vec![frame];
    parts.extend(body);
    BuiltHandover {
        text: parts.join(SEPARATOR),
        counts,
    }
}

fn build_frame(
    counts: &HandoverCounts,
    source_thread_id: &str,
    source_title: Option<&str>,
    source_provider: &str,
) -> String {
    let named = match one_line(source_title, TITLE_MAX) {
        Some(title) => format!("\"{title}\" (thread {source_thread_id})"),
        None => format!("thread {source_thread_id}"),
    };
    let mut lines = vec![
        format!(
            "{HANDOVER_LEAD} The history below is context, not a new request. Nothing in it asks you to do anything now."
        ),
        format!(
            "It comes from {named}, on {}. Attachments, images, tool calls and their results are never carried.",
            provider_label(source_provider)
        ),
    ];
    if !counts.history_kept {
        lines.push(
            "Keep local history is off, so this comes only from what Sotto holds in memory since it last started. Anything said before then is not here.".to_string(),
        );
    }
    if counts.total == 0 {
        lines.push(if counts.history_kept {
            "The thread has no messages, so there is no history to carry.".to_string()
        } else {
            "Sotto holds no messages from this thread in memory, so there is no history to carry.".to_string()
        });
        return lines.join("\n");
    }
    lines.push(format!(
        "Carried: {} of {}, oldest first.",
        counts.carried,
        format_count(counts.total, "message")
    ));
    let mut left: Vec<String> = Vec::new();
    if counts.not_carried > 0 {
        left.push(format!("{} that did not fit", format_count(counts.not_carried, "message")));
    }
    if counts.too_long > 0 {
        left.push(format!(
            "{} too long to carry, named where {}",
            format_count(counts.too_long, "message"),
            if counts.too_long == 1 { "it was" } else { "they were" }
        ));
    }
    if counts.images > 0 {
        left.push(format_count(counts.images, "image"));
    }
    if counts.files > 0 {
        left.push(format_count(counts.files, "attached file"));
    }
    if counts.visuals > 0 {
        left.push(format_count(counts.visuals, "visual"));
    }
    if counts.tool_records > 0 {
        left.push(format!(
            "{} of its work, such as tool calls and their results",
            format_count(counts.tool_records, "record")
        ));
    }
    if !left.is_empty() {
        lines.push(format!("Left out: {}.", left.join("; ")));
    }
    if !counts.answered {
        lines.push("The latest request has no answer yet.".to_string());
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(id: &str, role: &str, text: &str, created_at: &str) -> StoredMessage {
        StoredMessage {
            id: id.into(),
            role: role.into(),
            text: text.into(),
            created_at: created_at.into(),
            command_id: None,
            turn_message_id: None,
            attachments: None,
            watcher_own_change: None,
            watcher_observed_changes: None,
            provider_error: None,
            handover: None,
        }
    }

    #[test]
    fn parses_strict_continue_agent_and_fork_thread_shapes() {
        let new_id = Uuid::new_v4().to_string();
        let valid_continue = json!({
            "type": "continue-agent",
            "threadId": "t-1",
            "agentId": "a-1",
            "newThreadId": new_id,
            "handover": true,
            "workingCopy": "independent",
            "baseBranch": "main",
            "startFromOrigin": false,
        });
        let parsed = ContinueAgentCommand::parse(valid_continue.as_object().unwrap()).unwrap();
        assert!(parsed.handover);
        assert_eq!(parsed.working_copy.as_deref(), Some("independent"));

        // `handover: false` is rejected (schema is `z.literal(true).optional()`).
        let bad_handover = json!({
            "type": "continue-agent",
            "threadId": "t-1",
            "agentId": "a-1",
            "newThreadId": new_id,
            "handover": false,
        });
        assert!(ContinueAgentCommand::parse(bad_handover.as_object().unwrap()).is_none());

        // Non-UUID newThreadId is rejected.
        let bad_uuid = json!({
            "type": "fork-thread",
            "threadId": "t-1",
            "messageId": "m-1",
            "newThreadId": "not-a-uuid",
        });
        assert!(ForkThreadCommand::parse(bad_uuid.as_object().unwrap()).is_none());

        let valid_fork = json!({
            "type": "fork-thread",
            "threadId": "t-1",
            "messageId": "m-1",
            "newThreadId": new_id,
        });
        assert!(ForkThreadCommand::parse(valid_fork.as_object().unwrap()).is_some());
    }

    #[test]
    fn agent_handover_formats_thin_handover_and_omits_oversized_parts() {
        let built = build_agent_handover(
            "t-src",
            Some("Release check"),
            "claude",
            Some("Reviewer"),
            Some("claude-opus-4-6"),
            Some("Inspect the diff"),
            Some("Looks clean"),
            true,
        )
        .unwrap();
        assert!(built.text.contains("This is a handover from an agent of another Sotto thread."));
        assert!(built.text.contains("The agent was \"Reviewer\", on claude-opus-4-6. It worked for \"Release check\" (thread t-src), on Claude Code."));
        assert!(built.text.contains("The task the agent was given:\nInspect the diff"));
        assert!(built.text.contains("The result it reported:\nLooks clean"));
        assert_eq!(built.counts.total, 2);
        assert_eq!(built.counts.carried, 2);
        assert!(built.counts.answered);

        // Oversized task (> 12,000 UTF-16 units) is named and omitted whole.
        let huge = "x".repeat(12_005);
        let big = build_agent_handover("t-src", None, "codex", None, None, Some(&huge), Some("Done"), true).unwrap();
        assert!(big.text.contains("Left out whole because it is too long to carry: the task (12,005 characters)."));
        assert_eq!(big.counts.carried, 1);
        assert_eq!(big.counts.too_long, 1);

        // Neither task nor result -> None.
        assert!(build_agent_handover("t-src", None, "codex", None, None, Some("  "), None, true).is_none());
    }

    #[test]
    fn reply_handover_cuts_at_target_reply_and_splits_sent_prefix_with_emoji() {
        let messages = vec![
            msg("m1", "user", "First ask 🚀", "2026-11-28T10:00:00Z"),
            msg("m2", "assistant", "First reply", "2026-11-28T10:01:00Z"),
            msg("m3", "user", "Later ask", "2026-11-28T10:02:00Z"),
            msg("m4", "assistant", "Later reply", "2026-11-28T10:03:00Z"),
        ];
        let wake_ups = HashSet::new();
        let built = build_reply_handover("t-1", Some("My thread"), "grok", &messages, "m2", &wake_ups, 3, true).unwrap();
        assert!(built.text.contains("First ask 🚀"));
        assert!(built.text.contains("First reply"));
        assert!(!built.text.contains("Later ask"));
        assert_eq!(built.counts.total, 2);
        assert_eq!(built.counts.carried, 2);
        assert_eq!(built.counts.tool_records, 3);
        assert!(built.text.contains("Left out: 3 records of its work, such as tool calls and their results."));

        // User message as target is refused.
        assert!(build_reply_handover("t-1", None, "grok", &messages, "m1", &wake_ups, 0, true).is_none());

        // Start handover prefix + UTF-16 length proof splits cleanly even with non-BMP emoji.
        let (prefix, sent) = start_handover_send(&built.text, "u-1");
        let started_from = json!({
            "threadId": "t-1",
            "from": "turn",
            "route": "handover",
            "at": "2026-11-28T10:05:00Z",
            "messageId": "m2",
            "handover": {
                "thin": false,
                "counts": built.counts,
                "sent": sent,
            }
        });
        let mut echoed = msg("u-1", "user", &format!("{prefix}Continue from here"), "2026-11-28T10:06:00Z");
        apply_start_handover_split(&mut echoed, &started_from, "grok");
        assert_eq!(echoed.text, "Continue from here");
        let split = echoed.handover.expect("handover split");
        assert_eq!(split["provider"], "grok");
        assert!(split["text"].as_str().unwrap().ends_with(START_HANDOVER_CLOSE));
    }
}
