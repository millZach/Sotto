//! Step-window slicing for mobile clients (`step-window`, ADR-0194), porting
//! `src/shared/stepWindow.ts`.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use crate::stores::StoredMessage;
use crate::workspace::AgentThreadDetail;

/// How many of a thread's newest steps a client that accepts `step-window` opens it on,
/// and how many more each `earlier-steps` read adds (`STEP_WINDOW_STEPS`).
pub const STEP_WINDOW_STEPS: usize = 200;

/// Maximum number of `load-earlier-messages` widenings in one `earlier-steps` call.
pub const EARLIER_STEP_WIDENINGS: usize = 25;

/// Where a step window starts: at a message, with steps placed after it from `min_sequence` on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepWindowStart {
    pub from: String,
    pub min_sequence: i64,
}

/// Where one client's step window starts and what lies above it, made from the last whole detail it was sent.
#[derive(Debug, Clone)]
pub struct StepWindowCut {
    pub start: Option<StepWindowStart>,
    pub above: HashSet<String>,
    pub outside: HashSet<String>,
    pub steps: usize,
    pub newest: i64,
}

fn step_sequence(record: &Value) -> i64 {
    record.get("sequence").and_then(Value::as_i64).unwrap_or(0)
}

fn step_id(record: &Value) -> &str {
    record.get("id").and_then(Value::as_str).unwrap_or("")
}

fn is_turn_record(record: &Value) -> bool {
    record.get("kind").and_then(Value::as_str) == Some("turn")
}

fn parse_iso_ms(stamp: Option<&str>) -> Option<i64> {
    let s = stamp?;
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn steps_of(detail: &AgentThreadDetail) -> Vec<&Value> {
    let mut steps: Vec<&Value> = detail
        .activities
        .iter()
        .filter(|r| !is_turn_record(r))
        .collect();
    steps.sort_by_key(|r| step_sequence(r));
    steps
}

fn slots_of(messages: &[StoredMessage], steps: &[&Value], earlier_available: bool) -> Vec<usize> {
    let mut positions: HashMap<&str, usize> = HashMap::new();
    for (idx, msg) in messages.iter().enumerate() {
        positions.entry(msg.id.as_str()).or_insert(idx);
    }

    let mut message_times: Vec<Option<i64>> = Vec::with_capacity(messages.len());
    let mut latest: Option<i64> = None;
    for msg in messages {
        if let Some(own) = parse_iso_ms(Some(msg.created_at.as_str())) {
            latest = Some(latest.map_or(own, |prev| prev.max(own)));
        }
        message_times.push(latest);
    }
    let first_message_time = message_times.iter().copied().flatten().next();

    let mut step_times: Vec<Option<i64>> = Vec::with_capacity(steps.len());
    let mut carried: Option<i64> = None;
    for step in steps {
        if let Some(own) = parse_iso_ms(step.get("startedAt").and_then(Value::as_str)) {
            carried = Some(carried.map_or(own, |prev| prev.max(own)));
        }
        step_times.push(carried);
    }
    let first_step_time = step_times.iter().copied().flatten().next();

    let last_user = messages
        .iter()
        .enumerate()
        .rev()
        .find(|(_, m)| m.role == "user")
        .map(|(idx, _)| idx);
    let after_last_user = last_user.map_or(messages.len(), |idx| idx + 1);

    let mut slots = Vec::with_capacity(steps.len());
    let mut previous = 0usize;
    let mut cursor = 0usize;
    for (idx, step) in steps.iter().enumerate() {
        let after_id = step.get("afterMessageId").and_then(Value::as_str);
        let after = after_id.and_then(|id| positions.get(id).copied());
        let at = step_times[idx].or(first_step_time);
        let slot = if let Some(pos) = after {
            pos + 1
        } else if after_id.is_some() && earlier_available {
            previous
        } else if let (Some(fmt), Some(at_ms)) = (first_message_time, at) {
            if earlier_available && at_ms < fmt {
                previous
            } else {
                while cursor < messages.len()
                    && message_times[cursor].is_none_or(|mt| mt <= at_ms)
                {
                    cursor += 1;
                }
                cursor.max(previous)
            }
        } else {
            after_last_user.max(previous)
        };
        previous = slot;
        slots.push(slot);
    }
    slots
}

fn shown_order(slots: &[usize]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..slots.len()).collect();
    order.sort_by_key(|&idx| (slots[idx], idx));
    order
}

fn inside_window(slot: usize, sequence: i64, start_slot: usize, min_sequence: i64) -> bool {
    slot > start_slot || (slot == start_slot && sequence >= min_sequence)
}

/// Computes where a window of `detail`'s newest `count` steps starts (`stepWindowStart`, `stepWindow.ts:109-116`).
pub fn step_window_start(detail: &AgentThreadDetail, count: usize) -> Option<StepWindowStart> {
    let steps = steps_of(detail);
    if steps.len() <= count {
        return None;
    }
    let slots = slots_of(&detail.messages, &steps, detail.earlier_available == Some(true));
    let order = shown_order(&slots);
    let oldest = order[steps.len() - count];
    let slot = slots[oldest];
    if slot > 0 {
        Some(StepWindowStart {
            from: detail.messages[slot - 1].id.clone(),
            min_sequence: step_sequence(steps[oldest]),
        })
    } else {
        None
    }
}

/// Slices `detail` from `start` on (`detailInStepWindow`, `stepWindow.ts:123-137`).
pub fn detail_in_step_window(
    detail: &AgentThreadDetail,
    start: Option<&StepWindowStart>,
) -> (AgentThreadDetail, StepWindowCut) {
    let steps = steps_of(detail);
    let newest = steps.last().map_or(i64::MIN, |s| step_sequence(s));
    let index = start.and_then(|s| detail.messages.iter().position(|m| m.id == s.from));
    let (Some(start), Some(index)) = (start, index) else {
        return (
            detail.clone(),
            StepWindowCut {
                start: None,
                above: HashSet::new(),
                outside: HashSet::new(),
                steps: steps.len(),
                newest,
            },
        );
    };

    let slots = slots_of(&detail.messages, &steps, detail.earlier_available == Some(true));
    let mut outside: HashSet<String> = HashSet::new();
    for (pos, step) in steps.iter().enumerate() {
        if !inside_window(slots[pos], step_sequence(step), index + 1, start.min_sequence) {
            outside.insert(step_id(step).to_string());
        }
    }
    let kept = steps.len() - outside.len();
    let activities: Vec<Value> = detail
        .activities
        .iter()
        .filter(|r| is_turn_record(r) || !outside.contains(step_id(r)))
        .cloned()
        .collect();
    let above: HashSet<String> = detail.messages[..index]
        .iter()
        .map(|m| m.id.clone())
        .collect();
    let mut sliced = detail.clone();
    sliced.messages = detail.messages[index..].to_vec();
    sliced.activities = activities;
    sliced.earlier_available = Some(true);
    sliced.earlier_steps = Some(steps.len() - kept);
    (
        sliced,
        StepWindowCut {
            start: Some(start.clone()),
            above,
            outside,
            steps: kept,
            newest,
        },
    )
}

/// Filters a `detail-delta` JSON object so messages and steps above `cut` are omitted
/// (`deltaInStepWindow`, `stepWindow.ts:145-156`).
pub fn delta_in_step_window(mut delta: Value, cut: &StepWindowCut) -> Value {
    if cut.start.is_none() {
        return delta;
    }
    if let Some(obj) = delta.as_object_mut() {
        if let Some(msg_deltas) = obj.get_mut("messageDeltas").and_then(Value::as_array_mut) {
            msg_deltas.retain(|item| {
                let id = item
                    .get("message")
                    .and_then(|m| m.get("id"))
                    .and_then(Value::as_str)
                    .or_else(|| item.get("id").and_then(Value::as_str));
                id.is_none_or(|mid| !cut.above.contains(mid))
            });
        }
        if let Some(act_deltas) = obj.get_mut("activityDeltas").and_then(Value::as_array_mut) {
            act_deltas.retain(|item| {
                let Some(record) = item.get("record") else {
                    return true;
                };
                if is_turn_record(record) {
                    return true;
                }
                let rid = step_id(record);
                if cut.outside.contains(rid) {
                    return false;
                }
                if let Some(named) = record.get("afterMessageId").and_then(Value::as_str) {
                    if cut.above.contains(named) {
                        return false;
                    }
                }
                true
            });
        }
    }
    delta
}

/// Updates `cut` for any newer steps carried by a filtered `detail-delta` (`stepWindowAfterDelta`).
pub fn step_window_after_delta(cut: &mut StepWindowCut, delta: &Value) {
    let Some(act_deltas) = delta.get("activityDeltas").and_then(Value::as_array) else {
        return;
    };
    let prev_newest = cut.newest;
    for item in act_deltas {
        let Some(record) = item.get("record") else {
            continue;
        };
        if is_turn_record(record) {
            continue;
        }
        let seq = step_sequence(record);
        if seq <= prev_newest {
            continue;
        }
        cut.steps += 1;
        cut.newest = cut.newest.max(seq);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn msg(id: &str, role: &str, ts: &str) -> StoredMessage {
        StoredMessage {
            id: id.into(),
            role: role.into(),
            text: id.into(),
            created_at: ts.into(),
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
    fn cuts_detail_to_newest_steps_and_filters_above_window_deltas() {
        let detail = AgentThreadDetail {
            thread_id: "t1".into(),
            revision: 5,
            messages: vec![
                msg("m1", "user", "2026-11-28T00:00:01Z"),
                msg("m2", "assistant", "2026-11-28T00:00:02Z"),
                msg("m3", "user", "2026-11-28T00:00:03Z"),
            ],
            activities: vec![
                json!({ "id": "turn-1", "kind": "turn", "sequence": 0 }),
                json!({ "id": "a1", "kind": "tool", "sequence": 1, "afterMessageId": "m1" }),
                json!({ "id": "a2", "kind": "tool", "sequence": 2, "afterMessageId": "m2" }),
                json!({ "id": "a3", "kind": "tool", "sequence": 3, "afterMessageId": "m3" }),
                json!({ "id": "a4", "kind": "tool", "sequence": 4, "afterMessageId": "m3" }),
            ],
            earlier_available: None,
            earlier_steps: None,
        };

        let start = step_window_start(&detail, 2).expect("window start");
        assert_eq!(start.from, "m3");
        assert_eq!(start.min_sequence, 3);

        let (sliced, mut cut) = detail_in_step_window(&detail, Some(&start));
        assert_eq!(sliced.messages.len(), 1);
        assert_eq!(sliced.messages[0].id, "m3");
        assert_eq!(sliced.earlier_available, Some(true));
        assert_eq!(sliced.earlier_steps, Some(2));
        // Keeps turn-1 plus a3 and a4.
        assert_eq!(sliced.activities.len(), 3);
        assert!(cut.above.contains("m1"));
        assert!(cut.above.contains("m2"));
        assert!(cut.outside.contains("a1"));
        assert!(cut.outside.contains("a2"));
        assert_eq!(cut.steps, 2);

        let delta = json!({
            "threadId": "t1",
            "baseRevision": 5,
            "revision": 6,
            "messageDeltas": [
                { "id": "m1", "appendText": "ignored" },
                { "id": "m3", "appendText": "kept" }
            ],
            "activityDeltas": [
                { "record": { "id": "a1", "kind": "tool", "sequence": 1, "afterMessageId": "m1" } },
                { "record": { "id": "a5", "kind": "tool", "sequence": 5, "afterMessageId": "m3" } }
            ]
        });
        let filtered = delta_in_step_window(delta, &cut);
        assert_eq!(filtered["messageDeltas"].as_array().unwrap().len(), 1);
        assert_eq!(filtered["messageDeltas"][0]["id"], "m3");
        assert_eq!(filtered["activityDeltas"].as_array().unwrap().len(), 1);
        assert_eq!(filtered["activityDeltas"][0]["record"]["id"], "a5");

        step_window_after_delta(&mut cut, &filtered);
        assert_eq!(cut.steps, 3);
        assert_eq!(cut.newest, 5);
    }
}
