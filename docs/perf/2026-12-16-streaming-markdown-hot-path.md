# Streaming Markdown boundary and fence hot path (`MessageContent.tsx`, `diagramSource.ts`)

## What was slow

While an assistant reply streams into the transcript, two boundary helpers ran on every incoming text chunk:

1. **`splitStreamingMarkdown` (`src/renderer/src/agents/MessageContent.tsx`)** called `text.split('\n')` (allocating an array of hundreds of line substrings on every chunk), called `line.trim()` on every non-fence line, and ran up to four regex checks (`BLOCK_FENCE_END`, `WHOLE_MESSAGE_ONLY`, `CLAIMABLE_BLOCK_START`, `BLOCK_FENCE`, and `/^[ \t]/u`) on every line of the entire accumulated message.
2. **`isFenceClosed` (`src/shared/diagramSource.ts`)** ran inside `MarkdownCodeBlock` and `DiagramBlock` on every streamed chunk of a fenced block. Even though it only inspects the first and last lines of the fence, it copied the entire block with `markdown.replace(/\s+$/u, '')` and split every line with `.split(/\r?\n/u)` — O(N) work and hundreds of line allocations per chunk on a large code block.

## What changed

- **`splitStreamingMarkdown` (`src/renderer/src/agents/MessageContent.tsx`)**: scans lines in place with `indexOf('\n', offset)` and direct `charCodeAt` helpers matching JavaScript `String.prototype.trim()` whitespace (including Unicode `White_Space` / `LineTerminator` / `U+FEFF`), `WHOLE_MESSAGE_ONLY` (including `/iu` `ſ` `U+017F` / `K` `U+212A` word-boundary parity), `CLAIMABLE_BLOCK_START`, `BLOCK_FENCE`, and `BLOCK_FENCE_END` with zero `split`, zero `trim`, zero `RegExp` calls, and zero line substring allocations.
- **`isFenceClosed` (`src/shared/diagramSource.ts`)**: trims trailing whitespace by backing `end` up via `charCodeAt`, locates only the first line (`indexOf('\n')`, stripping an optional `\r`) and last line (`lastIndexOf('\n', end - 1)`), and matches opening/closing fence prefixes with direct `charCodeAt` helpers — reducing work from O(block bytes) to O(first line + last line) with zero `replace`, zero `split`, and zero `RegExp` calls.

## Deterministic work-count guards (always run in CI)

Verified by `tests/perf/streamingMarkdownHotPath.perf.test.tsx` with positive controls:

| Operation | Before (`2a232dc0e`) | After |
| --- | ---: | ---: |
| `splitStreamingMarkdown` (21 KB, 338 lines): `String.prototype.split` | 1 | **0** |
| `splitStreamingMarkdown` (21 KB, 338 lines): `String.prototype.trim` | 90 | **0** |
| `splitStreamingMarkdown` (21 KB, 338 lines): `RegExp.prototype.exec` / `test` | 297 / 89 | **0 / 0** |
| `isFenceClosed` (open + closed 31 KB blocks): `String.prototype.replace` / `split` | 2 / 2 | **0 / 0** |
| `isFenceClosed` (open + closed 31 KB blocks): `RegExp.prototype.exec` | 4+ | **0** |

## Paired before/after benchmark

Windows 11, Node `v24.14.1` (same major as `.node-version` `24.22.1`), Vitest `v4.1.10`, `--maxWorkers=1`, median (min–max) across 7 timed runs after 1 warm-up run against `origin/main` (`2a232dc0e`):

| Benchmark | Before (`2a232dc0e`) | After | Speedup |
| --- | ---: | ---: | ---: |
| `splitStreamingStream80x20Ms` (21 KB reply, 80 chunks × 20) | 10.61 ms (7.80–11.60) | **4.41 ms (4.15–5.24)** | **2.41×** (−58.4%) |
| `splitStreamingWhole2000Ms` (21 KB reply × 2,000) | 19.78 ms (17.93–26.24) | **7.72 ms (7.56–16.73)** | **2.56×** (−61.0%) |
| `isFenceClosedOpen400x2000Ms` (31 KB open code block × 2,000) | 75.79 ms (72.60–96.26) | **0.15 ms (0.14–0.17)** | **505×** (−99.8%) |
| `isFenceClosedDone400x2000Ms` (31 KB closed code block × 2,000) | 81.94 ms (77.44–91.68) | **0.12 ms (0.10–0.31)** | **683×** (−99.9%) |

## Re-run

```sh
# Deterministic CI work-count guard
npx vitest run tests/perf/streamingMarkdownHotPath.perf.test.tsx --maxWorkers=1

# Paired benchmark on HEAD
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/streamingMarkdownHotPath.perf.test.tsx --maxWorkers=1 --disable-console-intercept -t "benchmarks"

# Compare against origin/main (restore afterwards)
git checkout origin/main -- src/renderer/src/agents/MessageContent.tsx src/shared/diagramSource.ts
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/streamingMarkdownHotPath.perf.test.tsx --maxWorkers=1 --disable-console-intercept -t "benchmarks"
git checkout HEAD -- src/renderer/src/agents/MessageContent.tsx src/shared/diagramSource.ts
```
