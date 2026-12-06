# Remote-host streaming incremental index (`desktopHostRouter.ts` & `watcherHosts.ts`)

Measured on December 6, 2026 on Windows 11 (`Node v24.14.1`; CI pins `.node-version` `24.22.1`) against `origin/main` (`3ff8ff9fe`) using `tests/perf/remoteHostStreamingIndex.perf.test.ts` (`SOTTO_PERF_BENCH=1`, `--maxWorkers=1`).

## Workload

A local desktop host (`10` threads) paired with a forge-scale remote host (`40` and `400` threads, with default held providers including retired `pi`, `watcherEnabled: true`, `owletsEnabled: true`, `crossMachineWork: true`) streaming `K = 1` thread in place via `noteThreadsReplaced` pushes through `DesktopHostRouter` and `WatcherHosts` (`snapshot`, `index`, `touchedSince`, `takeChanges`), plus a `WatcherWakeUp` pass watching `20` remote threads (`1` streaming, `19` idle) beside `380` unwatched remote threads.

## What changed

1. **Desktop host router (`src/main/hosts/desktopHostRouter.ts`, `src/main/agents/heldProviderGate.ts`):**
   - `visibleState()` previously rebuilt `host` via `catalogWithoutHeld()` on every push whenever `this.held.size > 0` (always true in production because retired `pi` is always in `held`), allocating fresh `projects`/`providers` arrays, breaking `threadsReplacedSince` and `before.providers === providers` downstream in `projectClientAgentState()` and `windowThreads()`, and scanning all `N` threads in `rememberDormantProviderThreads()`, `visibleWatcherState()`, `withoutHeldOwlets()`, `withoutThreads()`, and `requestDraftWatcherOwnerIds()`. `rememberDormantProviderThreads()` now shares `rememberDormantProviderThread()` with `heldProviderGate.ts` and inspects only `threadsReplacedSince` indices on unique-ID snapshots when `models` is unchanged; `visibleState()` uses a unified `hiddenIndices` incremental filter over `threadsReplacedSince` (keeping unrelated streaming pushes O(K) both with zero hidden threads and with persistent hidden owlets or dormant threads), gates catalog reuse on post-filter frozen or identical-host references, and propagates `noteThreadsReplaced` onto the wrapped `host`. `requestDraftWatcherOwnerIds()` likewise validates only `threadsReplacedSince` indices on unique-ID snapshots.
   - `watcherHosts().snapshot(id)` previously mapped all `N` remote threads on every push, allocating `N` new thread wrappers, breaking `===` identity for unchanged threads, and dropping `noteThreadsReplaced`. It now patches only `threadsReplacedSince` indices in place (keying its cache on `supportsOwlets` as well, and gating unpatched identity reuse on frozen lists and frozen rows so mutable callers never see stale or misaligned wrappers), and propagates `noteThreadsReplaced` to `WatcherHosts`. Per-thread work (property reads, wrapper allocations, index updates, and diff comparisons) drops from O(N) to O(K); `AgentHostSnapshot.threads` remains a frozen `AgentThread[]` with one shallow array-slot copy (`slice()`) on modified pushes, matching `AgentControl`, `clientIdentity`, and `windowThreads`.
2. **Watcher hosts index & diff (`src/main/agents/watcherHosts.ts`):**
   - `ListIndex` now supports an O(K) layered `base` + `overrides` patch (`patchListIndex` / `listIndexFor`, folding into a fresh base map after `32` distinct overridden IDs) when `threadsReplacedSince` reports in-place replacements that preserve `id`, Watcher `kind`, `delegatedBy`, and `hostId` on a list with unique IDs; any structural change or duplicate ID falls back to the full index build. `WatcherHosts.owning()` (`lastIndexedRemote`, evicted on host removal in `build()` and `takeChanges()`) and standalone `threadsById()` (bounded ring of up to 4 `WeakRef` predecessors per `hostId`, falling back to a full build if collected or evicted) chain off recent predecessors so direct lookups stay O(K) even without an intervening `build()` or across alternating streams sharing a `hostId`.
   - `WatcherHosts.compare()` now runs an O(K) `comparePatched()` fast path when `threadsReplacedSince(after, before)` connects two unique-ID frozen snapshots with matching fallback host ID and preserved IDs at replaced positions, visiting only the `K` replaced positions and recording only actually changed remote thread keys in `touched.keys` instead of walking `2 × N` threads and marking all `N` remote threads dirty.

## Paired before / after measurements

| Metric | Before (`3ff8ff9fe`) | After (Slice #4) | Delta |
|---|---:|---:|---:|
| Unchanged remote thread property reads (10 pushes, `N = 40`) | 8,970 | 0 | **Eliminated (O(N) → O(K))** |
| Unchanged remote thread property reads (10 pushes, `N = 400`) | 91,770 | 0 | **Eliminated (O(N) → O(K))** |
| Unchanged thread reads in `WatcherWakeUp.observe()` (19 idle watched + 380 unwatched, 10 pushes) | 91,770 | 0 | **Eliminated** |
| Unchanged remote threads keeping `===` identity in `watcherHosts().snapshot()` (`N = 400`) | 0 / 399 | 399 / 399 | **100% preserved** |
| `WatcherHosts.touchedSince().keys.size` per 1-thread streaming push (`N = 400`) | 400 | 1 | **400× fewer dirty keys** |
| Watcher snapshot + index + compare median (100 pushes, `N = 400`, `watcherOnly`) | 28.71 ms (0.2871 ms/push) | 2.99 ms (0.0299 ms/push) | **9.6× faster** |
| Router `emit()` + Watcher snapshot + index + compare median (100 pushes, `N = 400`, `withWindowSubscriber`) | 31.23 ms (0.3123 ms/push) | 4.35 ms (0.0435 ms/push) | **7.2× faster** |

## Regression guard

`tests/perf/remoteHostStreamingIndex.perf.test.ts` runs in CI by default with deterministic work-count and parity assertions: `0` property reads on all `N - 1` unchanged remote threads (both raw router inputs and frozen Watcher wrappers) at `N = 40` and `N = 400` (including with Owlets off on an owlet-capable host, with persistent hidden owlets and dormant threads present, after a remembered dormant thread disappears, after an intervening `router.shell()` read, in `requestDraftWatcherOwnerIds()`, in direct `threadsById()` / `owning()` calls including alternating streams sharing a host ID, and inside `WatcherWakeUp.observe()`), `N - 1` preserved `===` thread identities, `touchedSince().keys.size === 1`, evicted removed hosts in `lastIndexedRemote`, and exact parity against a fresh uncached `DesktopHostRouter` + `WatcherHosts` across override folds (`> 32` distinct threads), non-thread pushes, chained multi-push batches, `kind`/`delegatedBy` structural edits, unpatched additions/removals, duplicate thread IDs and duplicate dormant/owlet IDs, restored owlet-only projects, bidirectional dynamic `supportsOwlets` transitions, unpatched mutable array/row/project inputs, disconnects/reconnects, provider disconnects, and held-provider filtering. The timed benchmark half runs only under `SOTTO_PERF_BENCH=1`:

```sh
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/remoteHostStreamingIndex.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
