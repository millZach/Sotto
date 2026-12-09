# Activity body cutting fast path - December 8, 2026

`WindowActivityBodies` (`src/main/agents/windowActivityBodies.ts`) and `CutBodies` / `cutActivityBodies`
(`src/shared/activityBodies.ts`) process every activity record when opening a thread on this computer or over a paired
host socket (#2737) and on every activity delta. Most activity records in a long history are short (under 2,048 UTF-8
bytes), yet both paths still performed full-record work on every entry:

- `WindowActivityBodies.sent` and `CutBodies.record` computed `agentActivitySignature(record)` unconditionally for
  every non-exempt record, even when no body field could possibly exceed `ACTIVITY_BODY_LIMIT` (`length * 3 <= 2048`)
  and no cached cut existed.
- `WindowActivityBodies.detail`, `WindowActivityBodies.update`, `CutBodies.detail`, and `CutBodies.delta` allocated
  full replacement arrays (and in `WindowActivityBodies.detail`, a `Map` even when zero records were cut) even when no
  record changed.
- `utf8Bytes` ran a character-by-character JavaScript `charCodeAt` loop on multi-megabyte outputs instead of using
  Node's native `Buffer.byteLength` when running in main or the headless host.
- `cutText` allocated a `{ bytes, units }` object per character via `codePointAt`, and `cutJson` called
  `utf8Bytes(compact)` twice and allocated `Object.entries`/`Object.fromEntries`/`Object.values` inside its shrink loop.

## What changed

- **Length-bound fast path and lazy signatures (`src/shared/activityBodies.ts`, `src/main/agents/windowActivityBodies.ts`).**
  Added `mayExceedActivityBodyLimit(record, limit)` using the exact UTF-16→UTF-8 upper bound (`length * 3 <= limit`).
  Records below the bound skip `agentActivitySignature`, `utf8Bytes`, and `Cut` object construction in
  `cutActivityBodies`, `CutBodies.record`, and `WindowActivityBodies.sent` (while still running `stripAgentSteps` and
  clearing stale cached cuts if a record shrank in place). Records above the length bound only compute
  `agentActivitySignature` when an existing cached cut needs verification or when the record is actually cut.
- **Copy-on-write detail and delta wrappers (`src/shared/activityBodies.ts`, `src/main/agents/windowActivityBodies.ts`).**
  `WindowActivityBodies.detail`/`update` and `CutBodies.detail`/`delta` allocate replacement arrays only on the first
  changed item, returning unchanged details and deltas by exact `===` identity, and `WindowActivityBodies.detail`
  allocates its kept-cuts `Map` lazily.
- **Native UTF-8 sizing and allocation-free cutting (`src/shared/activityBodies.ts`).** `utf8Bytes` delegates strings
  of 64 or more code units to `Buffer.byteLength(value, 'utf8')` when `Buffer` is available (matching the JS fallback
  including lone surrogates), `cutText` inlines UTF-8 step counting with zero per-character object allocations,
  `shortenString` short-circuits when `value.length * 6 + 2 <= limit`, and `cutJson` caches `compactBytes` and avoids
  `Object.entries`/`Object.fromEntries`/`Math.max(...literals)` while preserving `"__proto__"` keys via null-prototype copies.
- **Work-count guards and parity tests (`tests/perf/activityBodies.perf.test.ts`, `tests/unit/shared/activityBodies.test.ts`).**
  CI always verifies zero `agentActivitySignature` calls on short records in `WindowActivityBodies.detail` and
  `CutBodies.detail`/`delta`, exact `===` preservation on all-short histories/deltas, and `utf8Bytes` parity across
  short JS and long Node `Buffer` paths; wall-clock timing runs only when `SOTTO_PERF_BENCH=1`.

## Work counts

| Count | Before (`2178628a0`) | After (`perf/activity-bodies-fast-path`) |
|---|---:|---:|
| `agentActivitySignature` calls in `WindowActivityBodies.detail` (1,000 short records) | 1,000 | 0 |
| `agentActivitySignature` calls in `WindowActivityBodies.detail` (950 short + 50 cut records) | 1,000 | 50 |
| `agentActivitySignature` calls in `CutBodies.detail` + `delta` (1,000 + 20 short records) | 1,020 | 0 |
| `CutBodies.detail` / `delta` identity preserved on all-short inputs | no (copied) | yes (`===`) |

## Paired benchmarks (`tests/perf/activityBodies.perf.test.ts`)

Measured on Windows (`win32`, Node `v24.14.1` locally; CI pins `.node-version` `24.22.1`, `--maxWorkers=1`), medians
(min–max) over 7 runs after 1 warm-up on `origin/main` (`2178628a0`) versus `perf/activity-bodies-fast-path`:

| Scenario | Before (`2178628a0`) | After | After / before |
|---|---:|---:|---:|
| `WindowActivityBodies.detail` mixed 2,000 records (1,850 short + 50 × 100 KB, ×3) | 18.60 ms (17.41–19.26) | 5.77 ms (5.51–7.49) | 0.31 |
| `WindowActivityBodies.detail` short 2,000 records (×20) | 11.66 ms (10.24–13.60) | 0.76 ms (0.71–0.84) | 0.07 |
| `CutBodies.detail` mixed 2,000 records (1,900 short + 100 × 50 KB, ×3) | 24.58 ms (20.80–29.97) | 5.58 ms (5.29–5.76) | 0.23 |
| `utf8Bytes` on 1 MB mixed ASCII/Unicode string (×20) | 31.40 ms (28.62–35.04) | 7.31 ms (6.39–7.49) | 0.23 |
| `cutActivityBodies` on 12 KB JSON tool input (×200) | 22.48 ms (21.29–25.04) | 11.24 ms (10.02–12.89) | 0.50 |

## Re-run

```powershell
npx vitest run tests/perf/activityBodies.perf.test.ts tests/unit/shared/activityBodies.test.ts tests/unit/shared/activityBodies.property.test.ts tests/unit/main/windowActivityBodies.test.ts tests/unit/main/windowActivityBodies.property.test.ts --maxWorkers=2
$env:SOTTO_PERF_BENCH = '1'
npx vitest run tests/perf/activityBodies.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
