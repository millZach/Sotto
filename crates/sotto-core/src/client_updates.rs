//! Provider client update tracking and one-at-a-time update line (ADR-0042, ADR-0077),
//! matching `src/main/agents/clientUpdates.ts`.

use std::collections::{HashMap, HashSet, VecDeque};

use serde::{Deserialize, Serialize};

use crate::workspace::{provider_label, AgentProviderStatus, ClientUpdateRow};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientUpdateRun {
    pub total: u32,
    pub done: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<Vec<String>>,
}

/// Manages the host's client update queue, run counters, and Not-now dismissal state.
#[derive(Debug, Default)]
pub struct ClientUpdatesManager {
    updating_client: Option<String>,
    client_line: VecDeque<String>,
    client_line_before: HashMap<String, ClientUpdateRow>,
    pub client_update_run: Option<ClientUpdateRun>,
    pub client_updates_dismissed_at: Option<String>,
    dismissed_releases: HashMap<String, String>,
}

fn outcome_holds(before: &ClientUpdateRow, reading: &ClientUpdateRow) -> bool {
    before.installed == reading.installed
        && (reading.published.is_none() || reading.published == before.published)
}

fn apply_outcome(reading: &mut ClientUpdateRow, before: &ClientUpdateRow) {
    if reading.published.is_none() && before.published.is_some() {
        reading.published = before.published.clone();
    }
    reading.state = before.state.clone();
    reading.error = before.error.clone();
    reading.ran_at = before.ran_at.clone();
    reading.step = before.step;
    reading.failure = before.failure.clone();
    reading.printed = before.printed.clone();
}

fn clear_outcome_fields(row: &mut ClientUpdateRow) {
    row.error = None;
    row.step = None;
    row.failure = None;
    row.printed = None;
}

impl ClientUpdatesManager {
    pub fn in_client_line(&self, provider: &str) -> bool {
        self.updating_client.as_deref() == Some(provider)
            || self.client_line.iter().any(|p| p == provider)
    }

    /// Why a client cannot join the update line, or `None` when it can (`clientUpdateRefusal`, `clientUpdates.ts:273-284`).
    pub fn refusal(&self, provider: &str, rows: &[ClientUpdateRow]) -> Option<String> {
        let label = provider_label(provider);
        if self.in_client_line(provider) {
            return Some(format!("{label} is already updating. Wait for it to finish."));
        }
        let Some(record) = rows.iter().find(|item| item.id == provider) else {
            return Some(format!(
                "Sotto has not checked {label} yet. Check again, then update it."
            ));
        };
        if record.can_install {
            return None;
        }
        if record.channel == "devin-app" {
            return Some("Devin updates with the Devin app.".into());
        }
        if record.published.is_none() {
            return Some(format!(
                "Sotto has not checked {label} yet. Check again, then update it."
            ));
        }
        if !record.behind {
            return Some(format!("{label} is already at the published version."));
        }
        if record.channel == "mise" {
            if let Some(ref cmd) = record.command {
                return Some(format!(
                    "Sotto could not find mise, so it did not update {label}. Run {cmd} yourself."
                ));
            }
        }
        if let Some(ref cmd) = record.command {
            return Some(format!(
                "Sotto did not install {label}, so it will not replace it. Run {cmd} yourself."
            ));
        }
        Some(format!(
            "Sotto does not know how {label} was installed, so it will not replace it."
        ))
    }

    /// Not now (`dismiss`, `clientUpdates.ts:147-150`): hides the card until a behind client has a newer release.
    pub fn dismiss(&mut self, rows: &[ClientUpdateRow], now: String) {
        self.client_updates_dismissed_at = Some(now);
        self.dismissed_releases.clear();
        for item in rows {
            if item.behind {
                if let Some(ref published) = item.published {
                    self.dismissed_releases.insert(item.id.clone(), published.clone());
                }
            }
        }
    }

    /// Refreshes client update readings for connected providers (`check`, `clientUpdates.ts:162-230`),
    /// preserving in-line states and prior update outcomes when `outcome_holds`.
    pub fn check(
        &mut self,
        rows: &mut Vec<ClientUpdateRow>,
        connected_providers: &[&AgentProviderStatus],
        fresh: bool,
        check_enabled: bool,
        now: String,
    ) {
        if !check_enabled {
            rows.clear();
            return;
        }
        let previous = rows.clone();
        let mut next_rows: Vec<ClientUpdateRow> = Vec::new();
        for provider in connected_providers {
            if provider.connection != "connected" || provider.version.trim().is_empty() {
                continue;
            }
            let Some(installed) = extract_client_version(&provider.version) else {
                continue;
            };
            let before = previous.iter().find(|r| r.id == provider.id);
            let mut reading = ClientUpdateRow {
                id: provider.id.clone(),
                installed,
                behind: false,
                can_install: false,
                channel: before.map_or_else(|| "unknown".into(), |b| b.channel.clone()),
                state: "idle".into(),
                checked_at: Some(now.clone()),
                published: None,
                command: before.and_then(|b| b.command.clone()),
                steps: before.and_then(|b| b.steps),
                error: None,
                ran_at: None,
                step: None,
                failure: None,
                printed: None,
            };
            if let Some(prev) = before {
                if reading.published.is_none() && prev.published.is_some() && prev.installed == reading.installed {
                    reading.published = prev.published.clone();
                    reading.behind = prev.behind;
                    reading.can_install = prev.can_install;
                }
                let lined = self.in_client_line(&provider.id);
                if lined || (prev.state != "idle" && outcome_holds(prev, &reading)) {
                    apply_outcome(&mut reading, prev);
                }
            }
            next_rows.push(reading);
        }
        // Keep non-idle outcomes for disconnected providers so their status sentence is not dropped.
        for prev in &previous {
            if prev.state != "idle" && !next_rows.iter().any(|r| r.id == prev.id) {
                next_rows.push(prev.clone());
            }
        }
        *rows = next_rows;
        let newer_behind = self.client_updates_dismissed_at.is_some()
            && rows.iter().any(|item| {
                item.behind
                    && item
                        .published
                        .as_deref()
                        .is_some_and(|pub_v| newer_than_dismissed(pub_v, self.dismissed_releases.get(&item.id).map(String::as_str)))
            });
        if fresh || newer_behind {
            self.client_updates_dismissed_at = None;
            self.dismissed_releases.clear();
        }
    }

    /// Merges a single provider's incoming client update reading without wiping in-line or prior outcome states.
    pub fn merge_provider_row(&self, rows: &mut Vec<ClientUpdateRow>, mut incoming: ClientUpdateRow) {
        if let Some(prev) = rows.iter().find(|r| r.id == incoming.id).cloned() {
            if incoming.published.is_none() && prev.published.is_some() && prev.installed == incoming.installed {
                incoming.published = prev.published.clone();
                incoming.behind = prev.behind;
                incoming.can_install = prev.can_install;
            }
            let lined = self.in_client_line(&incoming.id);
            if lined || (prev.state != "idle" && outcome_holds(&prev, &incoming)) {
                apply_outcome(&mut incoming, &prev);
            }
            rows.retain(|r| r.id != incoming.id);
        }
        rows.push(incoming);
    }

    /// Claims the next waiting provider from `client_line` to run an update, marking it `"updating"`.
    pub fn take_next_queued(&mut self, rows: &mut [ClientUpdateRow]) -> Option<String> {
        if self.updating_client.is_some() {
            return None;
        }
        let provider = self.client_line.pop_front()?;
        self.client_line_before.remove(&provider);
        self.updating_client = Some(provider.clone());
        if let Some(row) = rows.iter_mut().find(|r| r.id == provider) {
            row.state = "updating".into();
            clear_outcome_fields(row);
            if row.steps.is_some_and(|s| s > 1) {
                row.step = Some(1);
            }
        }
        if let Some(run) = self.client_update_run.as_ref() {
            self.set_client_run(run.total, run.done);
        }
        Some(provider)
    }

    /// Settles the currently running provider update and clears `client_update_run` when the line empties.
    pub fn finish_one(
        &mut self,
        provider: &str,
        rows: &mut [ClientUpdateRow],
        ok: bool,
        detail: Option<String>,
        now: String,
    ) {
        if self.updating_client.as_deref() == Some(provider) {
            self.updating_client = None;
        }
        if let Some(row) = rows.iter_mut().find(|r| r.id == provider) {
            row.state = if ok { "updated".into() } else { "failed".into() };
            row.ran_at = Some(now);
            row.error = detail;
            if !ok {
                row.failure = Some("installer".into());
            }
        }
        if let Some(run) = self.client_update_run.as_ref() {
            let next_done = run.done + 1;
            if self.client_line.is_empty() {
                self.client_update_run = None;
            } else {
                self.set_client_run(run.total, next_done);
            }
        }
    }

    /// Queues installable providers into the one-at-a-time update line (`queue`, `clientUpdates.ts:290-307`).
    pub fn queue(
        &mut self,
        providers: &[String],
        rows: &mut [ClientUpdateRow],
    ) -> Result<Vec<String>, String> {
        let mut seen = HashSet::new();
        let mut refusals = Vec::new();
        let mut added = Vec::new();
        for provider in providers {
            if !seen.insert(provider.as_str()) {
                continue;
            }
            if let Some(reason) = self.refusal(provider, rows) {
                refusals.push(reason);
                continue;
            }
            self.client_line.push_back(provider.clone());
            if let Some(row) = rows.iter_mut().find(|r| r.id == *provider) {
                self.client_line_before.insert(provider.clone(), row.clone());
                row.state = "queued".into();
                clear_outcome_fields(row);
            }
            added.push(provider.clone());
        }
        if added.is_empty() {
            return Err(refusals
                .into_iter()
                .next()
                .unwrap_or_else(|| "Nothing to update.".into()));
        }
        let prev_total = self.client_update_run.as_ref().map_or(0, |r| r.total);
        let prev_done = self.client_update_run.as_ref().map_or(0, |r| r.done);
        self.set_client_run((prev_total + added.len() as u32).min(64), prev_done);
        Ok(added)
    }

    /// Removes still-waiting providers from the update line (`cancel`, `clientUpdates.ts:309-331`).
    pub fn cancel(
        &mut self,
        providers: &[String],
        rows: &mut [ClientUpdateRow],
    ) -> Result<(), String> {
        let mut seen = HashSet::new();
        let mut removed = 0u32;
        for provider in providers {
            if !seen.insert(provider.as_str()) {
                continue;
            }
            let Some(pos) = self.client_line.iter().position(|p| p == provider) else {
                continue;
            };
            self.client_line.remove(pos);
            let before = self.client_line_before.remove(provider);
            if let Some(row) = rows.iter_mut().find(|r| r.id == *provider) {
                clear_outcome_fields(row);
                if let Some(prev) = before.filter(|b| outcome_holds(b, row)) {
                    apply_outcome(row, &prev);
                } else {
                    row.state = "idle".into();
                }
            }
            removed += 1;
        }
        if removed == 0 {
            if let Some(running) = providers
                .iter()
                .find(|p| self.updating_client.as_deref() == Some(p.as_str()))
            {
                return Err(format!(
                    "{} is already updating, so it cannot be cancelled. Your threads keep working.",
                    provider_label(running)
                ));
            }
            return Err("That update is not waiting any more. Nothing was changed.".into());
        }
        if let Some(run) = self.client_update_run.as_ref() {
            let total = (run.total.saturating_sub(removed)).max(run.done + 1);
            let done = run.done;
            if self.updating_client.is_none() && self.client_line.is_empty() {
                self.client_update_run = None;
            } else {
                self.set_client_run(total, done);
            }
        }
        Ok(())
    }

    fn set_client_run(&mut self, total: u32, done: u32) {
        let mut line: Vec<String> = self.client_line.iter().cloned().collect();
        line.truncate(8);
        self.client_update_run = Some(ClientUpdateRun {
            total,
            done: done.min(total),
            line: (!line.is_empty()).then_some(line),
        });
    }
}

/// Compares dotted numeric release versions (`compareClientVersions`, `clientVersions.ts`).
fn parse_numeric_version(raw: &str) -> Option<Vec<u64>> {
    let base = raw.trim().split('-').next()?;
    let parts: Option<Vec<u64>> = base.split('.').map(|p| p.parse::<u64>().ok()).collect();
    parts.filter(|v| !v.is_empty())
}

fn newer_than_dismissed(release: &str, dismissed: Option<&str>) -> bool {
    let Some(dismissed) = dismissed else {
        return true;
    };
    if let (Some(a), Some(b)) = (parse_numeric_version(release), parse_numeric_version(dismissed)) {
        let max_len = a.len().max(b.len());
        for i in 0..max_len {
            let av = *a.get(i).unwrap_or(&0);
            let bv = *b.get(i).unwrap_or(&0);
            if av != bv {
                return av > bv;
            }
        }
        return false;
    }
    release != dismissed
}

/// Extracts the client's own version from whatever the adapter reports (`clientVersionOf` in
/// `src/main/agents/clientVersions.ts:29-34`): prefers `<client>/<version>` at the start, else
/// the first dotted version token, returning `None` when none is present.
fn extract_client_version(raw: &str) -> Option<String> {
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

/// Matches JS `\d+(?:\.\d+)+[\w.+-]*` anchored at the start of `s`.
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
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'_' | b'.' | b'+' | b'-')) {
        i += 1;
    }
    Some(&s[..i])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str, behind: bool, can_install: bool) -> ClientUpdateRow {
        ClientUpdateRow {
            id: id.into(),
            installed: "1.0.0".into(),
            behind,
            can_install,
            channel: "npm".into(),
            state: "idle".into(),
            checked_at: Some("2026-11-28T00:00:00.000Z".into()),
            published: Some(if behind { "1.1.0" } else { "1.0.0" }.into()),
            command: None,
            steps: None,
            error: None,
            ran_at: None,
            step: None,
            failure: None,
            printed: None,
        }
    }

    #[test]
    fn parses_client_versions_like_node() {
        assert_eq!(extract_client_version("1.0.5 / ACP 1").as_deref(), Some("1.0.5"));
        assert_eq!(extract_client_version("3000.10.31 / ACP 1").as_deref(), Some("3000.10.31"));
        assert_eq!(extract_client_version("2.1.278").as_deref(), Some("2.1.278"));
        assert_eq!(
            extract_client_version("sotto/0.155.1 (Windows 10.0.26200; x86_64) unknown (sotto; 1.0)").as_deref(),
            Some("0.155.1")
        );
        assert_eq!(
            extract_client_version("codex_cli_rs/0.154.0 (Mac OS 15.1; arm64) iTerm.app/3.5.10").as_deref(),
            Some("0.154.0")
        );
        assert_eq!(extract_client_version("fixture"), None);
        assert_eq!(extract_client_version("   "), None);

        // Unparseable version strings are skipped rather than recorded as installed.
        let mut mgr = ClientUpdatesManager::default();
        let mut rows = Vec::new();
        let fixture_provider = AgentProviderStatus {
            id: "codex".into(),
            name: "Codex".into(),
            connection: "connected".into(),
            version: "fixture".into(),
            capabilities: Default::default(),
            error: None,
        };
        mgr.check(&mut rows, &[&fixture_provider], true, true, "2026-11-28T00:00:00.000Z".into());
        assert!(rows.is_empty());
    }

    #[test]
    fn queue_and_cancel_follow_node_refusals_and_restore_prior_state() {
        let mut mgr = ClientUpdatesManager::default();
        let mut unchecked_row = row("devin", false, false);
        unchecked_row.published = None;
        let mut rows = vec![row("codex", false, false), row("claude", true, true), unchecked_row];

        // Unchecked provider refusal matches Node wording (both absent and published == None).
        assert_eq!(
            mgr.queue(&["grok".into()], &mut rows),
            Err("Sotto has not checked Grok Build yet. Check again, then update it.".into())
        );
        assert_eq!(
            mgr.queue(&["devin".into()], &mut rows),
            Err("Sotto has not checked Devin yet. Check again, then update it.".into())
        );
        // Up-to-date provider refusal matches Node wording when published is known.
        assert_eq!(
            mgr.queue(&["codex".into()], &mut rows),
            Err("Codex is already at the published version.".into())
        );
        // Cancel when nothing is waiting matches Node wording.
        assert_eq!(
            mgr.cancel(&["grok".into()], &mut rows),
            Err("That update is not waiting any more. Nothing was changed.".into())
        );

        // Queue an installable provider, then cancel it back to idle.
        assert_eq!(mgr.queue(&["claude".into()], &mut rows), Ok(vec!["claude".into()]));
        assert_eq!(rows[1].state, "queued");
        assert_eq!(mgr.client_update_run.as_ref().unwrap().total, 1);

        assert_eq!(mgr.cancel(&["claude".into()], &mut rows), Ok(()));
        assert_eq!(rows[1].state, "idle");
        assert!(mgr.client_update_run.is_none());
    }

    #[test]
    fn dismiss_sets_timestamp_and_fresh_check_clears_it() {
        let mut mgr = ClientUpdatesManager::default();
        let mut rows = vec![row("claude", true, true)];
        mgr.dismiss(&rows, "2026-11-28T01:00:00.000Z".into());
        assert_eq!(mgr.client_updates_dismissed_at.as_deref(), Some("2026-11-28T01:00:00.000Z"));
        mgr.check(&mut rows, &[], true, true, "2026-11-28T02:00:00.000Z".into());
        assert_eq!(mgr.client_updates_dismissed_at, None);
    }
}
