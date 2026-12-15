# Activity placement hot path - December 15, 2026

`placeActivities` (`src/renderer/src/agents/threadActivityView.ts`) runs on every thread switch, every newly appended
activity step on a running thread, every new message, and every "Show earlier" history expansion
(`src/renderer/src/agents/ThreadTranscript.tsx`). Before this change, each call repeated avoidable O(N) work across all
activities in the thread:

- Built `anchors = new Map<AgentActivity, string | null>()` and performed thousands of object-keyed `Map` lookups
  across placement, child-turn resolution, unshown-turn placement, and `newestTurnStatus`.
- Rebuilt message ID maps three times (`known`, `order`, and `index` inside `unshownPlaces`), plus a duplicate
  `visible` set even when `rendered === messages`.
- Ran all passes of `resolveChildTurns` (including building 1,000-entry `byId` and `precedingAnchored` maps) even when
  every record already had a resolved anchor.
- Inside `unshownPlaces`, called `Date.parse` on every record's `startedAt` and `completedAt` (2,000 `Date.parse` calls
  on a 1,000-activity thread) and allocated per-turn `Set`s even when every turn was already placed and no dates were
  needed.
- Spread and sorted `drafts.values()` by `draft.first`, even though `drafts` is inserted in `sorted` sequence order,
  and re-filtered `sorted` to build `lifecycles` inside `newestTurnStatus`.

## What changed

- **Indexed `anchors` array and single message `order` map (`src/renderer/src/agents/threadActivityView.ts`).**
  Replaces the object-keyed `anchors` map with a flat `(string | null)[]` indexed by position in `sorted` (assuming
  distinct activity records per position, as main's snapshots always produce), reuses one `order: Map<string, number>`
  across `namingUnshown`, `placeActivities`, and `unshownPlaces`, and reuses `order` as `visible` when
  `rendered === messages`.
- **Skip unused passes when all records are anchored (`src/renderer/src/agents/threadActivityView.ts`).** Skips the
  reverse `nextByTurn` pass when the forward pass resolves every non-empty anchor, skips `resolveChildTurns` when no
  unanchored records remain, and inside `resolveChildTurns` builds `byId` and `wasAnchored` lazily only when unanchored
  records actually need owner lookup or Codex subagent folding.
- **Single-pass `drafts`/`began`/`lifecycles` and deferred `Date.parse` (`src/renderer/src/agents/threadActivityView.ts`).**
  Builds `began`, `shownFrom`, `drafts`, and `lifecycles` in one loop over `sorted`, skips `unshownPlaces` when every
  turn is placed with a known opening anchor, and defers `Date.parse` inside `unshownPlaces` until at least one
  unplaced turn actually needs timestamp matching (parsing `completedAt` only on unplaced non-running turns). Also
  pre-parses visual message timestamps once per visual message and iterates `drafts.values()` directly in insertion
  order.
- **Work-count guards and paired benchmark (`tests/perf/placeActivities.perf.test.ts`).** CI always verifies `0`
  `Date.parse` calls and `320` `Map.prototype.set` calls on a 40-turn / 1,000-activity anchored thread (with positive
  controls proving both spies fire); wall-clock timing runs only under `SOTTO_PERF_BENCH=1`.

## Work counts

| Count (40 turns × 25 records = 1,000 activities, anchored thread) | Before (`444324027`) | After |
|---|---:|---:|
| `Date.parse` calls | 2,000 | 0 |
| `Map.prototype.set` calls | 6,359 | 320 |

## Paired benchmarks (`tests/perf/placeActivities.perf.test.ts`)

Measured back-to-back on Windows (`win32`, Node `v24.14.1` locally; CI pins `.node-version` `24.22.1`, `--maxWorkers=1`),
medians (min–max) over 7 runs after 1 warm-up on `origin/main` (`444324027`) versus this change:

| Scenario (1,000 activities / 40 turns) | Before (`444324027`) | After | After / before |
|---|---:|---:|---:|
| Anchored thread, all messages visible (×50) | 58.19 ms (45.75–60.54) | 5.28 ms (4.31–8.85) | 0.09 |
| Anchored thread, 40-message rendered window (×50) | 45.08 ms (36.91–65.51) | 5.01 ms (4.39–7.91) | 0.11 |
| Thread with 10 unanchored child subagents (×25) | 31.02 ms (24.65–39.41) | 6.98 ms (5.11–9.31) | 0.23 |
| Thread with 5 unshown turns (×25) | 33.48 ms (25.95–42.43) | 10.88 ms (7.59–17.47) | 0.32 |

## Re-run

To reproduce the `Before` column, restore `src/renderer/src/agents/threadActivityView.ts` from `444324027`
(`git checkout 444324027 -- src/renderer/src/agents/threadActivityView.ts`), run the benchmark command below, and then
restore the branch copy (`git checkout HEAD -- src/renderer/src/agents/threadActivityView.ts`). On `444324027`, the
work-count guard stops on its first assertion reporting `2,000` `Date.parse` calls (`Map.prototype.set` runs `6,359`
times on the same call).

```powershell
npx vitest run tests/perf/placeActivities.perf.test.ts tests/unit/renderer/threadActivityView.test.ts tests/perf/transcriptStreamingWork.perf.test.tsx --maxWorkers=2
$env:SOTTO_PERF_BENCH = '1'
npx vitest run tests/perf/placeActivities.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
