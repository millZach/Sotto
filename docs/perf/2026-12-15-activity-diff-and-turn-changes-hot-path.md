# Activity diff counting, nesting, and turnChanges hot path - December 15, 2026

`diffLineCounts`, `displayDiff`, `activityChanges`, `turnChanges`, `nestActivities`, and `activityLeadKind`
(`src/renderer/src/agents/threadActivityView.ts`) run across a thread's turns and activity groups whenever the
transcript renders finished-turn summaries, file-change line counts, or expanded activity rows (`ThreadTranscript.tsx`,
`ThreadActivity.tsx`).

Before this change:

- `diffLineCounts(diff)` called `displayDiff(diff).split('\n')`. On Claude and Grok before/after diffs, `displayDiff`
  ran two `.replace(/\n$/u, '').split('\n').map(...)` passes, spread both into a third array, joined the entire diff
  into a new string, and `diffLineCounts` immediately `.split('\n')` it back into line strings just to count `+` and
  `-` lines. On unified diffs it allocated a full line array via `.split('\n')`.
- `turnChanges(groups)` flattened and sorted every activity record in the turn (`groups.flatMap(g => [...g.records]).sort(bySequence)`)
  and allocated `Map` and `Set` instances even on command-only turns with zero file changes or turns with one file
  change among 100 steps.
- `nestActivities(records)` always allocated two `Set`s (`ids`, `placed`), a `Map` (`children`), and an empty `[]`
  per leaf even when no record had a `parentId`.
- `activityChanges(record)` rebuilt the prefixed `+`/`-` diff string from JSON tool input on every call for Claude
  `Write` and `MultiEdit` records without caching.
- `activityLeadKind(record)` allocated a `Set`, a `.map()` array, and a spread array even on single-file changes.

## What changed

- **Split-free `diffLineCounts` and single-buffer `displayDiff` (`src/renderer/src/agents/threadActivityView.ts`).**
  Extracts `beforeAfterRanges` and `countLinesInRange` so `diffLineCounts` counts lines directly with `indexOf('\n')`
  without constructing prefixed lines or splitting into arrays, preserving exact `--- ` / `+++ ` header-skip parity at
  the before/after boundary and across unified diffs. Rewrites `displayDiff` and `activityChanges` around
  `appendPrefixed` and caches resolved `Write`/`MultiEdit` changes per record in a `WeakMap` (keyed on
  `record.changes`, `record.changes[0]`, and `record.text`).
- **Filter-before-sort `turnChanges`, flat `nestActivities` fast path, and zero-allocation `activityLeadKind`
  (`src/renderer/src/agents/threadActivityView.ts`).** `turnChanges` collects only non-failed `file-change` records
  first, returns a frozen empty array immediately when none exist, and sorts only when more than one file-change record
  is out of sequence. `nestActivities` scans for any `parentId` first and builds flat root nodes sharing a frozen empty
  children array when none exist. `activityLeadKind` compares verbs in a single loop with no `Set` or array
  allocations.
- **Work-count guards and paired benchmark (`tests/perf/activityDiffAndTurnChanges.perf.test.ts`).** CI always verifies
  zero `String.prototype.split` and `Array.prototype.join` calls in `diffLineCounts`, zero `Set.prototype.add` and
  `Array.prototype.sort` calls across flat `nestActivities`, command-only `turnChanges`, and multi-change
  `activityLeadKind`, and zero `Array.prototype.join` calls on repeated `activityChanges` lookups for a `Write` record
  (with positive controls for every spy); wall-clock timing runs only under `SOTTO_PERF_BENCH=1`.

## Work counts

| Count | Before (`be14de93a`) | After |
|---|---:|---:|
| `String.prototype.split` (`diffLineCounts`, 1 before/after + 1 unified) | 4 | 0 |
| `Array.prototype.join` (`diffLineCounts`, 1 before/after + 1 unified) | 1 | 0 |
| `Set.prototype.add` (flat `nestActivities(60)` + empty `turnChanges(60)` + 4-change `activityLeadKind`) | 124 | 0 |
| `Array.prototype.sort` (empty `turnChanges(60)`) | 1 | 0 |
| `Array.prototype.join` (second `activityChanges` call on 100-line `Write`) | 1 | 0 |

## Paired benchmarks (`tests/perf/activityDiffAndTurnChanges.perf.test.ts`)

Measured back-to-back on Windows (`win32`, Node `v24.14.1` locally; CI pins `.node-version` `24.22.1`, `--maxWorkers=1`),
medians (min–max) over 7 runs after 1 warm-up on `origin/main` (`be14de93a`) versus this change:

| Scenario | Before (`be14de93a`) | After | After / before |
|---|---:|---:|---:|
| `diffLineCounts` before/after (40 diffs × 40) | 22.73 ms (20.60–32.20) | 4.49 ms (4.19–5.20) | 0.20 |
| `diffLineCounts` unified (40 diffs × 40) | 4.76 ms (4.26–7.42) | 2.84 ms (2.40–3.92) | 0.60 |
| `turnChanges` no-edits turn (120 records × 200) | 0.60 ms (0.40–0.67) | 0.03 ms (0.03–0.20) | 0.05 |
| `turnChanges` mixed turn (120 records, 6 edits × 40) | 2.04 ms (1.74–2.62) | 0.75 ms (0.69–1.42) | 0.37 |
| `nestActivities` flat group (80 records × 500) | 2.28 ms (1.97–4.24) | 0.33 ms (0.26–2.16) | 0.14 |
| `activityChanges` repeated Write record (200 lines × 100) | 0.83 ms (0.65–1.48) | 0.01 ms (0.01–0.03) | 0.01 |
| `activityLeadKind` (6 records × 2,000) | 0.61 ms (0.46–1.01) | 0.21 ms (0.19–0.25) | 0.34 |

## Re-run

To reproduce the `Before` column, restore `src/renderer/src/agents/threadActivityView.ts` from `be14de93a`
(`git checkout be14de93a -- src/renderer/src/agents/threadActivityView.ts`), run the benchmark command below with
`-t "benchmarks"`, and then restore the branch copy
(`git checkout HEAD -- src/renderer/src/agents/threadActivityView.ts`).

```powershell
npx vitest run tests/perf/activityDiffAndTurnChanges.perf.test.ts tests/unit/renderer/threadActivityView.test.ts --maxWorkers=2
$env:SOTTO_PERF_BENCH = '1'
npx vitest run tests/perf/activityDiffAndTurnChanges.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
