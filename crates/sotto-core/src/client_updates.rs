//! Provider client update tracking and one-at-a-time update line (ADR-0042, ADR-0077),
//! matching `src/main/agents/clientUpdates.ts`.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::provider_clients::{
    compare_client_versions, compare_muse_versions, extract_client_version, is_comparable_version,
};
use crate::workspace::{provider_label, AgentProviderStatus, ClientUpdateRow};

/// Early retry delays (5, 10, 20 minutes) after a registry or channel feed gives no version
/// (`CLIENT_RETRY_DELAYS_MS`, `src/main/agents/providerClients.ts:43`, `clientUpdates.ts:105-136`).
pub const CLIENT_RETRY_DELAYS: [Duration; 3] = [
    Duration::from_secs(5 * 60),
    Duration::from_secs(10 * 60),
    Duration::from_secs(20 * 60),
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientUpdateRun {
    pub total: u32,
    pub done: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<Vec<String>>,
}

/// Final outcome applied to a provider's row when an update step completes (`updateOneClient`,
/// `src/main/agents/clientUpdates.ts:378-431`).
#[derive(Debug, Clone)]
pub struct ClientUpdateFinishOutcome {
    /// `"updated"`, `"unchanged"`, `"failed"`, or `"idle"` (when the provider disconnected).
    pub state: String,
    pub error: Option<String>,
    pub step: Option<u32>,
    pub failure: Option<String>,
    pub printed: Option<String>,
    /// Fresh post-install check reading when the provider stayed connected.
    pub refreshed_reading: Option<ClientUpdateRow>,
}

/// Manages the host's client update queue, run counters, and Not-now dismissal state.
#[derive(Debug, Default)]
pub struct ClientUpdatesManager {
    updating_client: Option<String>,
    client_line: VecDeque<String>,
    client_line_before: HashMap<String, ClientUpdateRow>,
    /// Monotonic count of update-line changes per provider, so an in-flight registry check
    /// never overwrites a newer queue/step/install outcome (`clientLineMoves`, `clientUpdates.ts:71`).
    client_line_moves: HashMap<String, u64>,
    pub client_update_run: Option<ClientUpdateRun>,
    pub client_updates_dismissed_at: Option<String>,
    dismissed_releases: HashMap<String, String>,
    /// Connected providers whose registry/feed gave no version when asked, with how many early
    /// retries (out of `CLIENT_RETRY_DELAYS.len()`) have been spent (`unanswered`, `clientUpdates.ts:82`).
    unanswered: HashMap<String, usize>,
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

    pub fn is_updating(&self) -> bool {
        self.updating_client.is_some() || !self.client_line.is_empty()
    }

    pub fn snapshot_line_moves(&self) -> HashMap<String, u64> {
        self.client_line_moves.clone()
    }

    fn bump_line_move(&mut self, provider: &str) {
        let entry = self.client_line_moves.entry(provider.to_string()).or_insert(0);
        *entry += 1;
    }

    /// Why a client cannot join the update line, or `None` when it can (`clientUpdateRefusal`,
    /// `clientUpdates.ts:273-284`).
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

    /// Applies fresh async readings from `ProviderClients::check` (`readClientUpdates`,
    /// `clientUpdates.ts:167-230`), preserving update-line moves and prior outcomes when `outcome_holds`.
    pub fn apply_checked_readings(
        &mut self,
        rows: &mut Vec<ClientUpdateRow>,
        checked_readings: Vec<ClientUpdateRow>,
        moves_before: &HashMap<String, u64>,
        previous_snapshot: &[ClientUpdateRow],
        fresh: bool,
    ) {
        let latest = rows.clone();
        let mut next_rows: Vec<ClientUpdateRow> = Vec::with_capacity(checked_readings.len());
        for mut reading in checked_readings {
            let before = previous_snapshot.iter().find(|r| r.id == reading.id);
            if let Some(prev) = before {
                if reading.published.is_none()
                    && prev.published.is_some()
                    && prev.installed == reading.installed
                {
                    reading.published = prev.published.clone();
                    reading.behind = prev.behind;
                    reading.can_install = prev.can_install;
                }
                let lined = self.in_client_line(&reading.id);
                if lined || (prev.state != "idle" && outcome_holds(prev, &reading)) {
                    apply_outcome(&mut reading, prev);
                }
            }
            if let Some(now_row) = latest.iter().find(|r| r.id == reading.id) {
                let moved = self.client_line_moves.get(&reading.id).copied().unwrap_or(0)
                    != moves_before.get(&reading.id).copied().unwrap_or(0);
                if moved && now_row.installed != reading.installed {
                    next_rows.push(now_row.clone());
                    continue;
                }
                if before != Some(now_row)
                    && (now_row.state == "queued"
                        || now_row.state == "updating"
                        || reading.published.is_none()
                        || reading.published == now_row.published)
                {
                    apply_outcome(&mut reading, now_row);
                }
            }
            next_rows.push(reading);
        }
        // Keep non-idle outcomes for disconnected providers so their status sentence is not dropped.
        for prev in &latest {
            if prev.state != "idle" && !next_rows.iter().any(|r| r.id == prev.id) {
                next_rows.push(prev.clone());
            }
        }
        *rows = next_rows;
        self.maybe_clear_dismissal(rows, fresh);
    }

    /// Synchronous check helper used by unit tests without registry lookups.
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
        let moves = self.snapshot_line_moves();
        let mut readings = Vec::new();
        for provider in connected_providers {
            if provider.connection != "connected" || provider.version.trim().is_empty() {
                continue;
            }
            let Some(installed) = extract_client_version(&provider.version) else {
                continue;
            };
            let before = previous.iter().find(|r| r.id == provider.id);
            readings.push(ClientUpdateRow {
                id: provider.id.clone(),
                installed,
                behind: false,
                can_install: false,
                channel: before.map_or_else(|| "unknown".into(), |b| b.channel.clone()),
                state: "idle".into(),
                checked_at: Some(now.clone()),
                published: None,
                command: before.and_then(|b| b.command.clone()),
                by_hand: before.and_then(|b| b.by_hand.clone()),
                steps: before.and_then(|b| b.steps),
                error: None,
                ran_at: None,
                step: None,
                failure: None,
                printed: None,
            });
        }
        self.apply_checked_readings(rows, readings, &moves, &previous, fresh);
    }

    /// Records which providers answered vs went unanswered on a check (`clientUpdates.ts:188-202`),
    /// returning the next early retry delay if any unanswered provider still has retries left.
    pub fn record_check_answers(
        &mut self,
        readings: &[ClientUpdateRow],
        present_ids: &HashSet<String>,
    ) -> Option<Duration> {
        for reading in readings {
            let asks = reading.channel != "devin-app" && reading.id != "hermes";
            if !asks || reading.published.is_some() {
                self.unanswered.remove(&reading.id);
            } else {
                self.unanswered.entry(reading.id.clone()).or_insert(0);
            }
        }
        self.unanswered.retain(|id, _| present_ids.contains(id));
        self.next_unanswered_retry_delay()
    }

    /// Shortest remaining early retry wait across unanswered providers (`askUnansweredSoon`, `clientUpdates.ts:110-120`).
    pub fn next_unanswered_retry_delay(&self) -> Option<Duration> {
        let min_asked = self
            .unanswered
            .values()
            .copied()
            .filter(|&count| count < CLIENT_RETRY_DELAYS.len())
            .min()?;
        CLIENT_RETRY_DELAYS.get(min_asked).copied()
    }

    /// Claims all unanswered providers that still have an early retry left (`askUnanswered`, `clientUpdates.ts:126-136`).
    pub fn take_due_unanswered(&mut self) -> Vec<String> {
        let mut due = Vec::new();
        for (provider, count) in self.unanswered.iter_mut() {
            if *count < CLIENT_RETRY_DELAYS.len() {
                due.push(provider.clone());
                *count += 1;
            }
        }
        due
    }

    fn maybe_clear_dismissal(&mut self, rows: &[ClientUpdateRow], fresh: bool) {
        let newer_behind = self.client_updates_dismissed_at.is_some()
            && rows.iter().any(|item| {
                item.behind
                    && item.published.as_deref().is_some_and(|pub_v| {
                        newer_than_dismissed(
                            &item.id,
                            pub_v,
                            self.dismissed_releases.get(&item.id).map(String::as_str),
                        )
                    })
            });
        if fresh || newer_behind {
            self.client_updates_dismissed_at = None;
            self.dismissed_releases.clear();
        }
    }

    /// Merges a single provider's incoming client update reading without wiping in-line or prior outcome states.
    pub fn merge_provider_row(&self, rows: &mut Vec<ClientUpdateRow>, mut incoming: ClientUpdateRow) {
        if let Some(prev) = rows.iter().find(|r| r.id == incoming.id).cloned() {
            if incoming.published.is_none()
                && prev.published.is_some()
                && prev.installed == incoming.installed
            {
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
        self.bump_line_move(&provider);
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

    /// Advances the current step on a multi-step update (e.g. Grok under mise step 2).
    pub fn set_step(&mut self, provider: &str, rows: &mut [ClientUpdateRow], step: u32) {
        if self.updating_client.as_deref() != Some(provider) || step <= 1 {
            return;
        }
        self.bump_line_move(provider);
        if let Some(row) = rows.iter_mut().find(|r| r.id == provider) {
            row.step = Some(step);
        }
    }

    /// Settles the currently running provider update and clears `client_update_run` when the line empties.
    pub fn finish_one(
        &mut self,
        provider: &str,
        rows: &mut Vec<ClientUpdateRow>,
        outcome: ClientUpdateFinishOutcome,
        now: String,
    ) {
        if self.updating_client.as_deref() == Some(provider) {
            self.updating_client = None;
        }
        self.bump_line_move(provider);
        if let Some(mut refreshed) = outcome.refreshed_reading {
            if let Some(existing) = rows.iter_mut().find(|r| r.id == provider) {
                if refreshed.published.is_none()
                    && existing.published.is_some()
                    && existing.installed == refreshed.installed
                {
                    refreshed.published = existing.published.clone();
                    refreshed.behind = existing.behind;
                    refreshed.can_install = existing.can_install;
                }
                *existing = refreshed;
            } else {
                rows.push(refreshed);
            }
        }
        if let Some(row) = rows.iter_mut().find(|r| r.id == provider) {
            clear_outcome_fields(row);
            row.state = outcome.state;
            row.ran_at = Some(now);
            row.error = outcome.error;
            row.step = outcome.step;
            row.failure = outcome.failure;
            row.printed = outcome.printed;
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
            self.bump_line_move(provider);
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
            self.bump_line_move(provider);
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

fn newer_than_dismissed(provider: &str, release: &str, dismissed: Option<&str>) -> bool {
    let Some(dismissed) = dismissed else {
        return true;
    };
    if provider == "muse" {
        return compare_muse_versions(dismissed, release)
            .map_or(release != dismissed, |ord| ord == Ordering::Less);
    }
    if is_comparable_version(release) && is_comparable_version(dismissed) {
        compare_client_versions(release, dismissed) == Ordering::Greater
    } else {
        release != dismissed
    }
}

/// Whether two lists of client readings say the same thing regardless of `checkedAt`
/// (`sameClientReadings`, `src/main/agents/clientUpdates.ts:30-36`).
pub fn same_client_readings(left: &[ClientUpdateRow], right: &[ClientUpdateRow]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter().zip(right.iter()).all(|(a, b)| {
        a.id == b.id
            && a.installed == b.installed
            && a.behind == b.behind
            && a.can_install == b.can_install
            && a.channel == b.channel
            && a.state == b.state
            && a.published == b.published
            && a.command == b.command
            && a.by_hand == b.by_hand
            && a.steps == b.steps
            && a.error == b.error
            && a.ran_at == b.ran_at
            && a.step == b.step
            && a.failure == b.failure
            && a.printed == b.printed
    })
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
            by_hand: None,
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
            extract_client_version("sotto/0.155.1 (Windows 10.0.26200; x86_64) unknown (sotto; 1.0)")
                .as_deref(),
            Some("0.155.1")
        );
        assert_eq!(
            extract_client_version("codex_cli_rs/0.154.0 (Mac OS 15.1; arm64) iTerm.app/3.5.10")
                .as_deref(),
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
        mgr.check(
            &mut rows,
            &[&fixture_provider],
            true,
            true,
            "2026-11-28T00:00:00.000Z".into(),
        );
        assert!(rows.is_empty());
    }

    #[test]
    fn queue_and_cancel_follow_node_refusals_and_restore_prior_state() {
        let mut mgr = ClientUpdatesManager::default();
        let mut devin_app_row = row("devin", true, false);
        devin_app_row.channel = "devin-app".into();
        let mut rows = vec![row("codex", false, false), row("claude", true, true), devin_app_row];

        // Unchecked provider refusal matches Node wording.
        assert_eq!(
            mgr.queue(&["grok".into()], &mut rows),
            Err("Sotto has not checked Grok Build yet. Check again, then update it.".into())
        );
        // Devin app refusal matches Node wording.
        assert_eq!(
            mgr.queue(&["devin".into()], &mut rows),
            Err("Devin updates with the Devin app.".into())
        );
        // Up-to-date provider refusal matches Node wording.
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
        assert_eq!(
            mgr.client_updates_dismissed_at.as_deref(),
            Some("2026-11-28T01:00:00.000Z")
        );
        mgr.check(&mut rows, &[], true, true, "2026-11-28T02:00:00.000Z".into());
        assert_eq!(mgr.client_updates_dismissed_at, None);
    }

    #[test]
    fn slow_check_does_not_clobber_newer_install_or_step_moves() {
        let mut mgr = ClientUpdatesManager::default();
        let mut grok = row("grok", true, true);
        grok.steps = Some(2);
        let mut rows = vec![grok.clone()];

        // Snapshot before a slow registry check starts.
        let moves_before = mgr.snapshot_line_moves();
        let prev_snapshot = rows.clone();

        // Meanwhile the user queues and starts updating Grok, advancing to step 2 and then finishing at 1.1.0.
        assert_eq!(mgr.queue(&["grok".into()], &mut rows), Ok(vec!["grok".into()]));
        assert_eq!(mgr.take_next_queued(&mut rows).as_deref(), Some("grok"));
        assert_eq!(rows[0].step, Some(1));
        mgr.set_step("grok", &mut rows, 2);
        assert_eq!(rows[0].step, Some(2));

        let mut installed_row = row("grok", false, false);
        installed_row.installed = "1.1.0".into();
        installed_row.published = Some("1.1.0".into());
        mgr.finish_one(
            "grok",
            &mut rows,
            ClientUpdateFinishOutcome {
                state: "updated".into(),
                error: None,
                step: None,
                failure: None,
                printed: None,
                refreshed_reading: Some(installed_row),
            },
            "2026-11-28T03:00:00.000Z".into(),
        );
        assert_eq!(rows[0].installed, "1.1.0");
        assert_eq!(rows[0].state, "updated");

        // Now the stale check from before the install completes with installed=1.0.0; it must NOT overwrite 1.1.0.
        mgr.apply_checked_readings(
            &mut rows,
            vec![grok],
            &moves_before,
            &prev_snapshot,
            false,
        );
        assert_eq!(rows[0].installed, "1.1.0");
        assert_eq!(rows[0].state, "updated");
    }

    #[test]
    fn unanswered_registry_retries_follow_5_10_20_minute_schedule() {
        let mut mgr = ClientUpdatesManager::default();
        let mut codex = row("codex", false, false);
        codex.published = None;
        let present: HashSet<String> = ["codex".into()].into_iter().collect();

        // First unanswered check schedules 5m retry.
        assert_eq!(
            mgr.record_check_answers(&[codex.clone()], &present),
            Some(Duration::from_secs(5 * 60))
        );
        assert_eq!(mgr.take_due_unanswered(), vec!["codex".to_string()]);
        // Second retry schedules 10m.
        assert_eq!(
            mgr.record_check_answers(&[codex.clone()], &present),
            Some(Duration::from_secs(10 * 60))
        );
        assert_eq!(mgr.take_due_unanswered(), vec!["codex".to_string()]);
        // Third retry schedules 20m.
        assert_eq!(
            mgr.record_check_answers(&[codex.clone()], &present),
            Some(Duration::from_secs(20 * 60))
        );
        assert_eq!(mgr.take_due_unanswered(), vec!["codex".to_string()]);
        // Exhausted: no more early retries until hourly check or provider answers.
        assert_eq!(mgr.record_check_answers(&[codex], &present), None);
        assert!(mgr.take_due_unanswered().is_empty());

        // Answering removes it from unanswered.
        let answered = row("codex", true, true);
        assert_eq!(mgr.record_check_answers(&[answered], &present), None);
    }
}
