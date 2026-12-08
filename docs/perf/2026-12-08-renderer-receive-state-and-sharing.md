# Renderer state ingestion and structural sharing - December 8, 2026

Follow-up to #2733 and `docs/perf/2026-11-20-thread-switch.md`. Every streaming detail delta and shell broadcast passes
through `useAgentConnection` (`AgentContext.tsx`) and `createStateSharing` (`stateSharing.ts`). At the owner's thread
count (1,070 threads and up to 16 held thread details), that path repeated whole-list work even when only a few
threads changed:

- `shareArray` built a full `Map` and `Set` and ran `keyOf` on every element of the previous array before checking
  whether elements were identical in place. `shareObject` and `shareMap` also allocated copies even when nothing
  changed or nothing was borrowed.
- `assemble` built fresh `{ ...thread, messages, activities }` objects for all 16 held threads on every update, so
  the 15 unchanged held threads lost reference identity and had to be walked again by `shareObject`.
- `receiveState` built a `Set` of every thread ID and called `requestAnswerStore.prune` once per thread on every
  broadcast and every detail delta, even when the thread list was unchanged or no request drafts existed.
- `receiveState` built `threadsKey` (including `JSON.stringify` over each thread's open requests) on every visible
  update, even though `threadsKey` is only compared while the window is hidden.
- `AgentProvider` created a new context value object on every render, including unrelated `settings` changes.

## What changed

- **Structural sharing (`src/renderer/src/agents/stateSharing.ts`).** `keyOf` reads key fields directly without
  allocating temporary arrays. `shareArray` skips identical leading elements, keeps already-held object references
  without reading keys of unchanged items, reconciles in-place same-key updates directly against `previous[index]`,
  and builds its `Map`/`Set` index only when an item is inserted, removed, reordered or unkeyed. `shareObject` and
  `shareMap` allocate copies only when a child borrows an older reference. When an array holds duplicate keys and a
  new object updates the second entry in place, the fast path now reconciles against `previous[index]` rather than
  the first entry with that key; the result stays equal to `next` and idempotent under `share`.
- **Detail splice cache (`src/renderer/src/agents/AgentContext.tsx`).** `assemble` caches each thread's spliced
  object by `(original, held, loading)` so unchanged held and loading threads keep their reference across updates,
  with bounded pruning when evicted threads leave the cache.
- **Active-owner request pruning (`requestAnswers.ts`, `answeredChoices.ts`, `AgentContext.tsx`).** Added
  `pruneThreads(threads, previousThreads)` and `observeThreads(threads, previousThreads)` so pruning visits only
  owners that currently hold entries or bindings in the store and are present in `threads` or removed since
  `previousThreads`. Composite keys and Watcher questions remain untouched. Both stores expose `mutationVersion()` so
  a detail delta skips pruning when neither the thread list nor the store changed, and still prunes immediately if an
  entry was written in between.
- **Lazy hidden-window key and memoized provider (`src/renderer/src/agents/AgentContext.tsx`).** `threadsKey` runs
  only when `windowHidden()` is true, computing the baseline key lazily from the last committed thread list on the
  first hidden broadcast. `AgentProvider` memoizes its context value.
- **Work-count guards and benchmark (`tests/perf/agentReceiveState.perf.test.tsx`, `tests/unit/renderer/agents/stateSharing.test.ts`).**
  CI always verifies the work counts and edge cases below; wall-clock timing runs only when `SOTTO_PERF_BENCH=1`.

## Work counts

| Count | Before (`b0bdf1621`) | After (`perf/renderer-receive-state-and-sharing`) |
|---|---:|---:|
| `shareArray` property reads on 1,069 unchanged threads (1 changed in place) | 5,345 | 0 |
| `requestAnswerStore.prune` calls across 25 detail deltas (400 threads) | 10,000 | 0 |
| `requestAnswerStore.prune` calls across 10 shell broadcasts (400 threads, 2 drafts) | 4,000 | 20 |
| `JSON.stringify` calls in `threadsKey` during visible streaming (10 threads with requests) | 350 | 0 |
| Unchanged held threads keeping reference identity across streaming chunks | 0 of 15 | 15 of 15 |

## Paired benchmarks (`tests/perf/agentReceiveState.perf.test.tsx`)

Measured on Windows (`win32`, Node 24.22.1, `--maxWorkers=1`), medians (min–max) over 7 runs after 1 warm-up on
`origin/main` (`b0bdf1621`) versus `perf/renderer-receive-state-and-sharing`:

| Scenario (1,070 threads, 16 held details) | Before (`b0bdf1621`) | After | After / before |
|---|---:|---:|---:|
| `createStateSharing` (3 streaming threads × 120 commits) | 11.88 ms (11.39–16.11) | 1.08 ms (0.91–1.97) | 0.09 |
| `useAgentConnection` detail streaming (50 chunks) | 24.48 ms (19.77–29.88) | 8.61 ms (6.34–19.01) | 0.35 |
| `useAgentConnection` paired shell + detail streaming (20 ticks) | 11.21 ms (9.05–16.17) | 8.88 ms (7.65–14.44) | 0.79 |

## Re-run

```powershell
npx vitest run tests/perf/agentReceiveState.perf.test.tsx tests/unit/renderer/agents/stateSharing.test.ts --maxWorkers=2
$env:SOTTO_PERF_BENCH = '1'
npx vitest run tests/perf/agentReceiveState.perf.test.tsx --maxWorkers=1 --disable-console-intercept
```
