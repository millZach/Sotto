# Trim renderer `AgentContext.receiveState` and `stateSharing` streaming work - December 8, 2026

Follow-up to #2733 and `docs/perf/2026-11-20-thread-switch.md`. On every streaming detail delta and shell
broadcast, the renderer's `useAgentConnection` and `createStateSharing` hot path performed O(N) allocations and
scans over the entire thread list (about 1,070 threads at owner scale) even when only 1–3 threads changed:

- **Unconditional `shareArray` indexing (`src/renderer/src/agents/stateSharing.ts`):** allocated a full `Map` and
  `Set` and invoked `keyOf()` (including array/filter allocation for unkeyed objects) over all N previous elements
  before checking `Object.is(previous[i], next[i])`, plus unconditionally allocated `Object.keys()` arrays and
  `shared` copies in `shareObject` / `shareMap` even when nothing changed or nothing was borrowed.
- **Unconditional detail re-splicing in `assemble()` (`src/renderer/src/agents/AgentContext.tsx`):** allocated fresh
  `{ ...thread, messages, activities }` objects for all 16 held threads in `detail.held` on every streaming update,
  breaking `Object.is` identity for all 15 unchanged held threads and forcing `shareObject` to re-walk them.
- **O(threads × drafts) request pruning on every update (`AgentContext.tsx`, `requestAnswers.ts`, `answeredChoices.ts`):**
  re-ran `new Set(threads.map(...))` and called `requestAnswerStore.prune(thread.id, thread.requests)` for every
  thread on every broadcast and every detail delta (where `detail.shell` did not change at all), allocating a key
  prefix and copying `entries.keys()` per thread.
- **Eager hidden-window `threadsKey()` on visible updates (`AgentContext.tsx`):** concatenated a full thread-status
  string and ran `JSON.stringify(thread.requests)` on every visible streaming update even though `threadsKey` is only
  compared while `windowHidden()` is true.
- **Unmemoized `AgentProvider` context value (`AgentContext.tsx`):** created a new context value object on every
  provider render, even when unrelated `settings` fields changed.

## What changed

- **Fast-path, copy-on-write structural sharing (`src/renderer/src/agents/stateSharing.ts`):**
  - `keyOf()` avoids array/filter allocations.
  - `shareArray()` scans leading identical elements (`Object.is`) with zero allocations, handles in-place same-key
    updates directly without building `byKey`/`held`, builds `byKey`/`held` lazily only on insertions, removals,
    reorders, or unkeyed diffs, and allocates the output array only when an element actually borrows identity.
  - `shareObject()` and `shareMap()` allocate copies lazily (copy-on-write) and avoid `Object.keys()` allocations.
- **Per-thread detail splice caching (`src/renderer/src/agents/AgentContext.tsx`):**
  `assemble()` caches each thread's spliced result keyed on `(original, held, loading)` so unchanged held threads keep
  exact `===` reference identity across detail deltas and shell broadcasts (bounded pruning keeps the cache tiny).
- **O(active owners) request pruning (`src/renderer/src/agents/requests/requestAnswers.ts`, `answeredChoices.ts`, `AgentContext.tsx`):**
  Added `RequestAnswerStore.hasAny()` / `pruneThreads()` and `AnsweredChoices.hasAny()` / `observeThreads()`;
  `receiveState()` skips pruning completely when `next.host.threads === session.prunedThreads` (all detail deltas)
  and otherwise prunes only owners with active drafts or tracked choices (including removed threads).
- **Lazy hidden-window `threadsKey()` & memoized `AgentProvider` (`src/renderer/src/agents/AgentContext.tsx`):**
  Computes `threadsKey()` only when `windowHidden()` is true (lazily materializing the last committed list on the
  first hidden broadcast), and memoizes `AgentProvider`'s context value.
- **Deterministic CI work-count guard & benchmark (`tests/perf/agentReceiveState.perf.test.tsx`, `tests/unit/renderer/agents/stateSharing.test.ts`):**
  Pins zero property reads on 1,069 unchanged elements in `shareArray`, preserved `===` identity across all 15
  unchanged held threads, zero `prune()` calls on detail deltas and ≤ O(active owners) on shell broadcasts, zero
  `JSON.stringify` calls while visible, exact hidden-window holds, and `AgentProvider` context stability.

## Deterministic work counts

| Hot-path work count | Before (`b0bdf1621`) | After (`perf/renderer-receive-state-and-sharing`) | Reduction |
|---|---:|---:|---:|
| `shareArray` property reads on 1,069 unchanged threads (1 changed in-place) | 5,345 | **0** | **-100%** |
| `requestAnswerStore.prune` calls on 25 detail deltas (400 threads) | 10,000 | **0** | **-100%** |
| `requestAnswerStore.prune` calls on 10 shell broadcasts (400 threads, 2 active drafts) | 4,000 | **20** | **-99.5%** |
| `JSON.stringify` calls in `threadsKey` during visible streaming (10 threads with requests) | 350 | **0** | **-100%** |
| Unchanged held threads preserving `===` identity across streaming chunks (of 15) | 0 / 15 | **15 / 15** | **100%** |

## Paired owner-scale benchmarks (`tests/perf/agentReceiveState.perf.test.tsx`)

Measured on Windows (`win32`, Node 24.22.1, `--maxWorkers=1`), medians (min–max) over 7 runs after 1 warm-up on
unmodified `origin/main` (`b0bdf1621`) vs `perf/renderer-receive-state-and-sharing`:

| Scenario (1,070 threads, 16 held details) | Before (`b0bdf1621`) | After | Speedup |
|---|---:|---:|---:|
| **`createStateSharing` (3 streaming threads × 120 commits)** | **11.88 ms** (11.39–16.11) | **0.84 ms** (0.77–1.24) | **14.1× (-92.9%)** |
| **`useAgentConnection` detail streaming (50 chunks)** | **24.48 ms** (19.77–29.88) | **6.96 ms** (4.96–8.14) | **3.52× (-71.6%)** |
| **`useAgentConnection` paired shell + detail streaming (20 ticks)** | **11.21 ms** (9.05–16.17) | **5.50 ms** (5.11–7.76) | **2.04× (-50.9%)** |

## Re-run

```powershell
npx vitest run tests/perf/agentReceiveState.perf.test.tsx tests/unit/renderer/agents/stateSharing.test.ts --maxWorkers=2
$env:SOTTO_PERF_BENCH = '1'
npx vitest run tests/perf/agentReceiveState.perf.test.tsx --maxWorkers=1 --disable-console-intercept
```
