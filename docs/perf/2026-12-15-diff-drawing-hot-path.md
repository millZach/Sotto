# Diff decoration and line-painting hot path - December 15, 2026

`decorateDiff`, `paintedParts`, `wordSegments`, `changedWords`, `editWeight`, and `markdownPaint`
(`src/renderer/src/tools/diffDrawing.ts`) run whenever Changes or a transcript tool card renders a diff. Before this
change, decorating a diff and slicing each line into painted runs repeated avoidable regex, allocation, and sorting
work on every line:

- `decorateDiff` on Markdown/document diffs tokenized every paired line and ran `shortestEdits` **twice** per pair
  (once inside `changedWords`, then again inside `wordSegments`).
- `inkLength` called `text.replace(/\s+/gu, '').length`, allocating a new stripped string every time (`1,000`
  `String.prototype.replace` calls on a 40-pair document diff), including inside `markedInk`, `joined`, `wordSegments`,
  and `editWeight`.
- `withoutEdgeSpace`, `joined`, and `wordSegments` sliced substrings and ran Unicode regexes (`/\s/u`,
  `/[\p{L}\p{N}]/u`, `/[\p{L}\p{N}_]+/gu`) on every range and gap, even for plain ASCII text.
- `paintedParts` allocated a `Set<number>` of cut points, spread it into an array, and sorted it on every highlighted
  or marked line (`2,400` `Set.prototype.add` calls across 200 lines), even though highlighter tokens and diff marks
  are already sorted, non-empty, and non-overlapping.
- `markdownPaint` ran three prefix regexes (`heading`, `list`, `quote`), two fence/table tests, and `INLINE.exec` on
  every line unconditionally (`600` `RegExp.prototype.exec` calls and `200` `RegExp.prototype.test` calls across 100
  plain prose lines).

## What changed

- **Single shared `tokenizeDiff` per pair (`src/renderer/src/tools/diffDrawing.ts`).** Extracts `tokenizeDiff`,
  `changedWordsFrom`, and `wordSegmentsFrom` so `decorateDiff` on documents tokenizes each paired line, computes its
  token offset table and `inkLength`, and runs `shortestEdits` once per pair instead of twice, and checks
  `segmentsCutMarks` directly over `WordSegment[]` without allocating intermediate filtered/mapped arrays.
- **Zero-allocation whitespace and ASCII-fast range helpers (`src/renderer/src/tools/diffDrawing.ts`).** Replaces
  `text.replace(/\s+/gu, '').length` with an exact BMP UTF-16 `isWhitespaceCode` scan (`inkLengthRange`), uses
  `isWhitespaceCode` directly in `withoutEdgeSpace` and `wordSegmentsFrom` edge trimming, fast-paths ASCII in
  `hasAlphaNumRange` and `atMostTwoWordsRange` (falling back to the exact Unicode regexes on any code unit `>= 128`),
  uses `WORD_NON_WS` in `wordSet` to skip whitespace tokens and `.trim()`, and removes tuple allocation in `likeness`.
- **Two-pointer fast path in `paintedParts` (`src/renderer/src/tools/diffDrawing.ts`).** Sweeps `tokens` and `marks`
  directly in O(T + M) without allocating a `Set` or sorting when both arrays are ordered, non-empty, and
  non-overlapping (with a tighter tokens-only loop when `marks` is empty), falling back to the original `Set` + sort
  path for unsorted, overlapping, zero-length, or out-of-bounds ranges.
- **Character-gated `markdownPaint` and `isFenceLine` (`src/renderer/src/tools/diffDrawing.ts`).** Hoists block-prefix
  regexes to module scope, skips fence/table/heading/quote/list regexes when the first non-whitespace character cannot
  match, and skips `INLINE.exec` when the line contains none of `*`, `_`, `` ` ``, or `[`.
- **Work-count guards and paired benchmark (`tests/perf/diffDrawing.perf.test.ts`).** CI always checks `0`
  `String.prototype.replace` calls and `160` `String.prototype.match` calls on 40 document diff pairs (`80` from
  `pairChangedLines`' `wordSet` plus `80` from `tokenizeDiff`, down from `480`), `0` `Set.prototype.add` calls across
  200 `paintedParts` lines, and `0` `RegExp.prototype.exec` / `RegExp.prototype.test` calls across 100 plain prose
  lines in `markdownPaint` (with positive controls for every spy); wall-clock timing runs only under
  `SOTTO_PERF_BENCH=1`.

## Work counts

| Count | Before (`757d21383`) | After |
|---|---:|---:|
| `String.prototype.replace` (`decorateDiff`, 40 document pairs) | 1,000 | 0 |
| `String.prototype.match` (`decorateDiff`, 40 document pairs) | 480 | 160 |
| `Set.prototype.add` (`paintedParts`, 200 lines) | 2,400 | 0 |
| `RegExp.prototype.exec` (`markdownPaint`, 100 plain prose lines) | 600 | 0 |
| `RegExp.prototype.test` (`markdownPaint`, 100 plain prose lines) | 200 | 0 |

## Paired benchmarks (`tests/perf/diffDrawing.perf.test.ts`)

Measured back-to-back on Windows (`win32`, Node `v24.14.1` locally; CI pins `.node-version` `24.22.1`, `--maxWorkers=1`),
medians (min–max) over 7 runs after 1 warm-up on `origin/main` (`757d21383`) versus this change:

| Scenario | Before (`757d21383`) | After | After / before |
|---|---:|---:|---:|
| `decorateDiff` document (60 pairs × 20) | 20.82 ms (18.41–34.60) | 8.73 ms (8.31–12.59) | 0.42 |
| `decorateDiff` code (100 pairs × 20) | 12.87 ms (12.43–13.63) | 7.92 ms (7.17–8.81) | 0.62 |
| `paintedParts` (500 lines × 40) | 21.47 ms (19.41–25.45) | 4.10 ms (3.71–4.59) | 0.19 |
| `wordSegments` + `editWeight` + `changedWords` (100 pairs × 20) | 24.78 ms (23.36–28.61) | 15.32 ms (14.28–15.96) | 0.62 |
| `markdownPaint` mixed lines (200 lines × 20) | 2.53 ms (1.45–3.27) | 0.76 ms (0.68–0.94) | 0.30 |

## Re-run

To reproduce the `Before` column, restore `src/renderer/src/tools/diffDrawing.ts` from `757d21383`
(`git checkout 757d21383 -- src/renderer/src/tools/diffDrawing.ts`), run the benchmark command below with
`-t "benchmarks"`, and then restore the branch copy (`git checkout HEAD -- src/renderer/src/tools/diffDrawing.ts`).

```powershell
npx vitest run tests/perf/diffDrawing.perf.test.ts tests/unit/renderer/tools/diffDrawing.test.ts --maxWorkers=2
$env:SOTTO_PERF_BENCH = '1'
npx vitest run tests/perf/diffDrawing.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
