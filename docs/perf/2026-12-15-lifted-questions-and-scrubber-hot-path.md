# Lifted questions and message scrubber hot path - December 15, 2026

`questionsIn` (`src/renderer/src/agents/liftedQuestions.ts`) runs synchronously on every folded assistant reply when a
thread opens or expands (`ThreadTranscript.tsx`), and on scrubber tick cards (`messageScrubberMarks.ts`).
`scrubberMarks`, `joinedMarks`, `aboveWindow`, `plainOpening`, and `nearestTick`
(`src/renderer/src/agents/messageScrubberMarks.ts`) run on every streamed word on long threads and on every pointer
move over the scrubber lane (`MessageScrubber.tsx`).

Before this change:

- `questionsIn` ran the full `unified` + `remark-parse` + `remark-gfm` Markdown AST parser on **every** reply, even
  when the text contained no `?` (and no HTML question-mark entity) or only URL query parameters (`?page=1`) and
  TypeScript optional syntax (`?.`, `?:`). On an 80-reply thread, opening the transcript spent ~18 ms per pass parsing
  Markdown ASTs for non-question replies.
- Inside `questionsIn`, every paragraph of a parsed reply built recursive `.map().join('')` arrays and ran regex
  whitespace normalization and `SENTENCE_END` splitting even when the paragraph had no `?` outside inline code.
- `plainOpening` ran seven global regex `.replace(...)` passes and `.trim()` on every card string, even when the text
  had no Markdown syntax and already had normalized spacing (`1,400` `String.prototype.replace` and `200` `trim` calls
  across 200 plain lines).
- `joinedMarks` and `aboveWindow` mapped mark IDs into an intermediate array, filtered the entire stored tick array
  into a second copy, and spread it into a third array on every streamed word; `scrubberMarks` allocated a default
  `Set()`, `.entries()` iterator tuples, and `.trim()` strings per assistant message; `nearestTick` allocated
  `places.entries()` `[index, place]` tuples across all ticks on every pointer move.

## What changed

- **Sound precheck and per-paragraph short-circuit in `questionsIn` (`src/renderer/src/agents/liftedQuestions.ts`).**
  Adds `mayContainQuestion(text)` before `markdown.parse(text)`: returns `false` only when `text` has no CommonMark
  HTML question-mark entity (`&quest;`, `&#63;`, `&#x3f;`) and every literal `?` is immediately followed by a
  mid-token character (`[A-Za-z0-9./=:,;]`) that cannot precede `ASKS`. When `markdown.parse(text)` runs, visits prose
  paragraphs directly, skips paragraphs without a `?` outside inline code (`hasProseQuestion`), builds prose into a
  flat buffer (`appendProse`), and skips `CODE_MARK` replacement when `\uE000` is absent.
- **Character-gated `plainOpening` and zero-allocation scrubber loops (`src/renderer/src/agents/messageScrubberMarks.ts`).**
  Hoists `plainOpening`'s seven regexes to module scope and gates each pass on the literal syntax it requires
  (fences, images, links, inline code, line-start block prefixes via `hasBlockPrefixHint`, emphasis via
  `hasEmphasisHint`, and whitespace normalization via `needsWhitespaceNormalize`). Reuses a shared empty `Set` default,
  replaces `.entries()` / `.map()` / `.filter()` / `.trim()` in `scrubberMarks`, `storedMarks`, `aboveWindow`,
  `joinedMarks`, and `nearestTick` with indexed loops and BMP `isWhitespaceCode`.
- **Work-count guards and paired benchmark (`tests/perf/liftedQuestionsAndScrubber.perf.test.ts`).** CI always verifies
  zero `split` and `replace` calls on 60 non-question replies (including URLs and TypeScript `?.`/`?:`), `2` `split`
  calls on a 15-paragraph reply with one question (down from `16`), zero `replace` and `trim` calls on 200 plain
  `plainOpening` inputs (down from `1,400` and `200`), and zero `Array.map`, `Array.filter`, and `String.trim` calls
  across `scrubberMarks`, `joinedMarks`, and `aboveWindow` (with positive controls for every spy); wall-clock timing
  runs only under `SOTTO_PERF_BENCH=1`.

## Work counts

| Count | Before (`9764d2715`) | After |
|---|---:|---:|
| `String.prototype.split` (`questionsIn`, 60 non-question replies) | 120 | 0 |
| `String.prototype.replace` (`questionsIn`, 60 non-question replies) | 240 | 0 |
| `String.prototype.split` (`questionsIn`, 15-paragraph reply w/ 1 question) | 16 | 2 |
| `String.prototype.replace` (`plainOpening`, 200 plain lines) | 1,400 | 0 |
| `String.prototype.trim` (`plainOpening`, 200 plain lines) | 200 | 0 |
| `Array.prototype.map` / `filter` (`joinedMarks` + `aboveWindow`) | 2 / 2 | 0 / 0 |
| `String.prototype.trim` (`scrubberMarks`, 10 turns / 20 assistant msgs) | 20 | 0 |

## Paired benchmarks (`tests/perf/liftedQuestionsAndScrubber.perf.test.ts`)

Measured back-to-back on Windows (`win32`, Node `v24.14.1` locally; CI pins `.node-version` `24.22.1`, `--maxWorkers=1`),
medians (min–max) over 7 runs after 1 warm-up on `origin/main` (`9764d2715`) versus this change:

| Scenario | Before (`9764d2715`) | After | After / before |
|---|---:|---:|---:|
| `questionsIn` mixed 80-reply thread (×10) | 184.12 ms (147.95–315.99) | 14.67 ms (14.03–21.84) | 0.08 |
| `questionsIn` 80 non-question replies w/ URLs & `?.`/`?:` (×10) | 144.59 ms (137.24–151.50) | 0.07 ms (0.07–0.10) | < 0.01 |
| `plainOpening` mixed 200 lines (×40) | 7.59 ms (6.97–8.84) | 3.67 ms (3.55–3.96) | 0.48 |
| `joinedMarks` + `scrubberMarks` (5,000 stored ticks × 40 words) | 4.29 ms (3.68–4.75) | 1.94 ms (1.63–2.16) | 0.45 |
| `nearestTick` (5,000 ticks × 500 pointermoves) | 26.85 ms (23.81–27.54) | 3.33 ms (0.76–3.90) | 0.12 |

## Re-run

To reproduce the `Before` column, restore both files from `9764d2715`
(`git checkout 9764d2715 -- src/renderer/src/agents/liftedQuestions.ts src/renderer/src/agents/messageScrubberMarks.ts`),
run the benchmark command below with `-t "benchmarks"`, and then restore the branch copies
(`git checkout HEAD -- src/renderer/src/agents/liftedQuestions.ts src/renderer/src/agents/messageScrubberMarks.ts`).

```powershell
npx vitest run tests/perf/liftedQuestionsAndScrubber.perf.test.ts tests/unit/renderer/liftedQuestions.test.ts tests/unit/renderer/messageScrubberMarks.test.ts --maxWorkers=2
$env:SOTTO_PERF_BENCH = '1'
npx vitest run tests/perf/liftedQuestionsAndScrubber.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
