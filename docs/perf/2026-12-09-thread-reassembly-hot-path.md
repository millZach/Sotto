# Thread reassembly streaming hot path - December 9, 2026

`createThreadReassembly` (`src/shared/threadReassembly.ts`) runs on every changed-thread-records broadcast and command
reply in both the renderer window (`src/renderer/src/agents/agentStateCatalogs.ts`) and the desktop client of every
paired remote host (`src/main/agents/socketHostService.ts`). While the sender (`ThreadRecordsBroadcast`) already
encoded in-place streaming updates in O(k) via `threadsReplacedSince`, the receiver rebuilt the entire thread index on
every tick:

- Allocated `new Set(ids)` over all N held thread IDs and ran two extra O(N) scans even when `order` was omitted and
  `removed` was empty.
- Rebuilt a fresh N-entry `Map(list.map(thread => [thread.id, thread]))` on every `apply` and `peek` call, including
  when only 1 thread changed out of 500–1,000 threads.
- Copied the thread list twice (`list` + `[...next.list]`) and spread `waiting` even when no `peekOnArrival` waiters
  were registered.

## What changed

- **O(k) in-place fast path (`src/shared/threadReassembly.ts`).** `HeldThreads` now keeps an internal `indexById` map
  alongside its private mutable `records` map and `list` array (callers still receive a fresh `.slice()` copy on every
  `apply`, `peek`, and `current` call, caller mutations to `wire.changed`/`wire.order` are isolated, and sparse
  `changed` arrays return `undefined` cleanly instead of throwing `TypeError`). When a delta has no `order` change, no
  removals, and unique held IDs, `apply` validates all k changed records up front, updates only those k slots in
  `records` and `list`, sorts `replaced` ascending, and returns `held.list.slice()`; `peek` copies `held.list.slice()`,
  patches the k slots, and returns without rebuilding any `Map` or `Set`.
- **Leaner general path (`src/shared/threadReassembly.ts`).** On reorders, additions, or removals, `resolve` builds
  `list`, `nextRecords`, and `nextIndexById` in a single pass (skipping `nextRecords`/`nextIndexById` entirely on
  `peek`, avoiding intermediate `[id, thread]` tuple arrays, and skipping `updates`/`gone` allocations when empty).
- **Work-count guards and paired benchmark (`tests/perf/threadReassembly.perf.test.ts`, `tests/unit/renderer/agentStateThreads.test.ts`).**
  CI always verifies `Map.prototype.set` and `Set.prototype.add` counts across 50 single-thread `apply` + 50 `peek`
  ticks on 500 threads (with positive controls proving both spies fire), plus unit coverage for 0/1/2/3+ in-place
  updates, duplicate rejections, reorders/removals/additions, duplicate-ID `base: null` seeds, caller mutation
  isolation, and `peekOnArrival`. Wall-clock timing runs only under `SOTTO_PERF_BENCH=1`.

## Work counts

| Count (50 single-thread `apply` + 50 single-thread `peek` on 500 threads) | Before (`6e2dd2c45`) | After |
|---|---:|---:|
| `Map.prototype.set` calls | 50,100 | 50 |
| `Set.prototype.add` calls | 50,000 | 0 |

## Paired benchmarks (`tests/perf/threadReassembly.perf.test.ts`)

Measured on Windows (`win32`, Node `v24.14.1` locally; CI pins `.node-version` `24.22.1`, `--maxWorkers=1`), medians
(min–max) over 7 runs after 1 warm-up on `origin/main` (`6e2dd2c45`) versus this change:

| Scenario (500 threads) | Before (`6e2dd2c45`) | After | After / before |
|---|---:|---:|---:|
| `apply` single changed thread (×200) | 12.67 ms (10.96–17.92) | 0.34 ms (0.15–0.71) | 0.03 |
| `apply` 3 changed threads (×200) | 10.54 ms (9.62–11.30) | 0.43 ms (0.22–0.88) | 0.04 |
| `apply` 0 changed threads / revision-only (×200) | 8.88 ms (8.11–11.52) | 0.13 ms (0.12–0.47) | 0.01 |
| `peek` single changed thread (×200) | 9.14 ms (8.29–9.70) | 0.14 ms (0.13–0.27) | 0.02 |
| `apply` reorder / general path (×50) | 2.53 ms (2.40–2.79) | 1.76 ms (1.60–3.61) | 0.70 |

## Re-run

To reproduce the `Before` column, restore `src/shared/threadReassembly.ts` from `6e2dd2c45` (`git checkout 6e2dd2c45 -- src/shared/threadReassembly.ts`) and run the same benchmark command before restoring the branch copy.

```powershell
npx vitest run tests/perf/threadReassembly.perf.test.ts tests/unit/renderer/agentStateThreads.test.ts tests/integration/socketChangedThreadRecords.test.ts --maxWorkers=2
$env:SOTTO_PERF_BENCH = '1'
npx vitest run tests/perf/threadReassembly.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
