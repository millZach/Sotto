# Turn diff and word-diff Myers hot path - December 14, 2026

`turnPatch` and `shortestEdits` (`src/shared/turnDiff.ts`) generate unified turn patches for Changes
(`src/renderer/src/tools/changesStore.ts`) and edit previews (`src/main/agents/antigravityEditLines.ts`), and compute
line/word diffs for every diff rendered in the UI (`src/renderer/src/tools/diffDrawing.ts`). Before this change, both
paths repeated large avoidable allocations:

- `myers` allocated a full `Int32Array(2 * max + 3)` frontier (up to 8 KB at `MAX_EDITS = 1000`, 2 KB at
  `MAX_WORD_EDITS = 256`) and pushed `v.slice()` onto `trace` on every edit step `d = 0..max` — copying up to 8 MB of
  mostly unused frontier entries on large rewrites and repeatedly slicing the full frontier on every word-diff pair.
- `turnPatch` wrapped every line in `{ text, newline }` objects, mapped every line of both files to key strings even for
  unchanged prefix/suffix lines, allocated `{ kind: 'same' }` edit objects for every unchanged line in the file, and
  ran `Array.prototype.filter` across the full edit script and twice per hunk.

## What changed

- **On-demand Myers frontier and packed diagonal trace (`src/shared/turnDiff.ts`).** `myers` finishes `d = 0` identical
  inputs without allocating any typed array, returns `null` cleanly for any negative `limit` (matching its doc comment
  rather than throwing `RangeError` for `limit <= -2`), grows its frontier `v` (`INITIAL_V_CAP = 32`) and a single flat
  packed diagonal trace slab (`INITIAL_TRACE_CAP = 256`) on demand so only the `d + 1` active diagonals written at step
  `d` are stored (tracking `traceBase`/`backBase` by addition/subtraction, with zero `Int32Array.prototype.slice`
  copies), and accepts `(aStart, n, bStart, m)` slice bounds directly.
- **Direct hunk emission without whole-file `Line`/`Edit` wrappers (`src/shared/turnDiff.ts`).** `turnPatch` returns
  immediately when `(before ?? '') === (after ?? '')`, represents each side as a plain `string[]` plus one
  `trailingNewline` boolean, compares prefix/suffix lines directly (skipping regex whitespace stripping on exact raw
  matches), passes `a.lines`/`b.lines` directly to `myers` when `!ignoreWhitespace` and no EOF `\0` sentinel is needed,
  and emits hunks directly over `[prefix, middle, suffix]` without allocating `{ kind: 'same' }` objects for unchanged
  prefix/suffix lines or calling `Array.prototype.filter`.
- **Work-count guards and paired benchmark (`tests/perf/turnDiff.perf.test.ts`, `tests/unit/shared/turnDiff.test.ts`).**
  CI always verifies `0` `Int32Array.prototype.slice` calls and `0` `Array.prototype.filter` calls across `turnPatch`
  and `shortestEdits` (with positive controls proving both spies fire), plus unit tests for Myers buffer growth across
  `INITIAL_V_CAP` / `INITIAL_TRACE_CAP` and fallback pure insertions/deletions. Wall-clock timing runs only under
  `SOTTO_PERF_BENCH=1`.

## Work counts

| Count (`turnPatch` 3,000-line small edit + 1,100-line fallback + `shortestEdits` 200 words) | Before (`6421bb360`) | After |
|---|---:|---:|
| `Int32Array.prototype.slice` calls | 1,073 | 0 |
| `Array.prototype.filter` calls | 34 | 0 |

## Paired benchmarks (`tests/perf/turnDiff.perf.test.ts`)

Measured on Windows (`win32`, Node `v24.14.1` locally; CI pins `.node-version` `24.22.1`, `--maxWorkers=1`), medians
(min–max) over 7 runs after 1 warm-up on `origin/main` (`6421bb360`) versus this change:

| Scenario | Before (`6421bb360`) | After | After / before |
|---|---:|---:|---:|
| `turnPatch` identical 5,000-line file (×50) | 33.52 ms (26.08–37.88) | 0.00 ms (0.00–0.00) | <0.01 |
| `shortestEdits` 200 word-diff pairs (×20) | 23.21 ms (20.80–41.29) | 6.23 ms (4.75–8.55) | 0.27 |
| `turnPatch` 5,000-line file with 4 edits (×20) | 19.40 ms (15.96–30.29) | 6.55 ms (5.70–7.97) | 0.34 |
| `turnPatch` 1,200-line rewrite hitting 1,000-edit cap (×5) | 70.84 ms (64.36–94.63) | 26.70 ms (25.38–32.63) | 0.38 |
| `turnPatch` 5,000-line file with 4 edits, `ignoreWhitespace` (×20) | 62.28 ms (55.66–89.74) | 26.96 ms (26.12–29.48) | 0.43 |

## Re-run

To reproduce the `Before` column, restore `src/shared/turnDiff.ts` from `6421bb360` (`git checkout 6421bb360 -- src/shared/turnDiff.ts`) and run the same benchmark command before restoring the branch copy. On `6421bb360`, the work-count guard stops on its first assertion reporting `1,073` `Int32Array.prototype.slice` calls (`Array.prototype.filter` runs `34` times across the same calls).

```powershell
npx vitest run tests/perf/turnDiff.perf.test.ts tests/unit/shared/turnDiff.test.ts tests/unit/shared/turnDiff.property.test.ts tests/integration/turnDiffGit.test.ts --maxWorkers=2
$env:SOTTO_PERF_BENCH = '1'
npx vitest run tests/perf/turnDiff.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
