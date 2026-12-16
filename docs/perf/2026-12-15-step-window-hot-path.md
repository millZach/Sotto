# Step-window slicing and delta filtering hot path (`stepWindow.ts`)

## What was slow

`src/shared/stepWindow.ts` runs on the host whenever a phone opens a thread, loads earlier steps, or receives a streaming detail delta:

1. **`stepsOf` always filtered and sorted `detail.activities`** on every `stepWindowStart` and `detailInStepWindow` call, even when `detail.activities` was already in ascending `sequence` order (the invariant maintained by `mergeAgentActivities`) or when `detail.activities.length <= count`.
2. **`slotsOf` eagerly called `Date.parse` on every message and every step** (`2 × (messages + steps)` calls across `stepWindowStart` + `detailInStepWindow`), built `messageTimes` and `stepTimes`, and scanned `messages` three times even when every step carried a matching `afterMessageId` and never touched timestamps.
3. **`shownOrder` allocated a full index array (`slots.map(...)`) and ran `Array.prototype.sort`** even when `slots` was already monotonically non-decreasing (so `shownOrder(slots)[steps.length - count]` is simply `steps.length - count`).
4. **`detailInStepWindow(detail, null)` (and missing-start fallback) ran `stepsOf` (filter + sort)** just to count non-turn steps and read `newest`, and windowed cuts allocated two temporary arrays (`detail.messages.slice(0, index).map(...)`) to populate `cut.above`.
5. **`deltaInStepWindow` allocated two closures and ran `some` + `filter`** on every streaming detail delta sent to a phone with an active step window.

## What changed

- **`stepsOf`**: single pass over `detail.activities`, lazily copying only when a `'turn'` record is encountered, tracking sequence monotonicity inline, and skipping the sort when `skipIfAtMost` is satisfied or sequences are already ordered (sorting a copy only when out of order or containing `NaN` so `detail.activities` is never mutated).
- **`slotsOf`**: lazily builds the message-ID map only when a step has `afterMessageId`, and lazily computes `messageTimes`, `afterLastUser`, and (only if `firstMessageTime !== undefined`) `stepTimes` only when a step actually falls back to timestamp/user placement. Tracks slot monotonicity inline so `stepWindowStart` resolves `oldest` in O(1) without calling `shownOrder` when slots are non-decreasing.
- **`detailInStepWindow`**: computes `stepCount` and `newest` in a single allocation-free pass when `start === null || index < 0` (falling back to `stepsOf` only if a `NaN` sequence is present), builds `above` directly into a `Set` without `slice`/`map`, and replaces `forEach`/`filter` with indexed loops.
- **`deltaInStepWindow` & `stepWindowAfterDelta`**: hoist `isAboveRecord` / `isAboveMessage` helpers to module scope, scan with indexed loops (zero closures and zero `some`/`filter` on inside-window deltas), and copy only once from the first above-window item when filtering is required.

## Deterministic work-count guards (always run in CI)

Verified by `tests/perf/stepWindowHotPath.perf.test.ts` with positive controls:

| Operation | Before (`128333e06`) | After |
| --- | ---: | ---: |
| `Date.parse` on anchored 400-step `stepWindowStart` + `detailInStepWindow` | 960 | **0** |
| `Array.prototype.sort` on ordered anchored `stepWindowStart` + `detailInStepWindow` | 3 | **0** |
| `Array.prototype.map` on ordered anchored `stepWindowStart` + `detailInStepWindow` | 2 | **0** |
| `Array.prototype.filter` / `sort` / `some` on full-thread `stepWindowStart` + `detailInStepWindow` + inside-window `deltaInStepWindow` | 2 / 2 / 2 | **0 / 0 / 0** |

## Paired before/after benchmark

Windows 11, Node `v24.14.1` (same major as `.node-version` `24.22.1`), Vitest `v4.1.10`, `--maxWorkers=1`, median (min–max) across 7 timed runs after 1 warm-up run against `origin/main` (`128333e06`):

| Benchmark | Before (`128333e06`) | After | Speedup |
| --- | ---: | ---: | ---: |
| `stepWindowStartAnchored2000x50Ms` (2,000 anchored steps × 50) | 17.28 ms (16.29–19.39) | **1.55 ms (1.37–3.01)** | **11.1×** (−91.0%) |
| `detailInStepWindowAnchored2000x50Ms` (2,000 anchored steps × 50) | 24.79 ms (21.17–29.06) | **6.37 ms (5.59–8.55)** | **3.89×** (−74.3%) |
| `detailInStepWindowFull150x500Ms` (150-step full thread × 500) | 2.75 ms (2.33–3.01) | **0.51 ms (0.38–0.69)** | **5.39×** (−81.5%) |
| `deltaInStepWindow100000Ms` (100,000 inside-window streaming deltas) | 2.77 ms (2.62–3.32) | **2.27 ms (2.01–2.54)** | **1.22×** (−18.1%) |

## Re-run

```sh
# Deterministic CI work-count guard
npx vitest run tests/perf/stepWindowHotPath.perf.test.ts --maxWorkers=1

# Paired benchmark on HEAD
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/stepWindowHotPath.perf.test.ts --maxWorkers=1 --disable-console-intercept -t "benchmarks"

# Compare against origin/main (restore afterwards)
git checkout origin/main -- src/shared/stepWindow.ts
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/stepWindowHotPath.perf.test.ts --maxWorkers=1 --disable-console-intercept -t "benchmarks"
git checkout HEAD -- src/shared/stepWindow.ts
```
