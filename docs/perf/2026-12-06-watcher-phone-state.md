# Watcher phone state at 20 Hz (`watcherPhone.ts`, `detailSends.ts`, `attachmentPreviews.ts`)

Measured on December 6, 2026 on Windows 11 (`Node v24.14.1`; CI pins `.node-version` `24.22.1`) against `origin/main` (`2a778ce5d`) using `tests/perf/watcherPhoneState.perf.test.ts` (`SOTTO_PERF_BENCH=1`, `--maxWorkers=1`).

## Workload

A local desktop host (`100` local threads, including Watcher's active thread with `200` messages and `400` activity records) paired with a remote host (`400` remote threads), `30` watched threads, `150` Watcher requests, `300` live receipts + `200` recalled receipts, and `200` takeovers, calling `WatcherPhoneService.state(true, true, true)` at 20 Hz across three streaming workloads:
1. `idleWatcherWorkerStream`: an unrelated remote worker streams while Watcher is idle.
2. `watchedWorkerStream`: a watched remote worker streams while Watcher is idle.
3. `watcherSelfStream`: Watcher streams tokens into its latest assistant reply.

## What changed

1. **Message-only phone detail without activity cloning (`src/main/agents/attachmentPreviews.ts`, `src/main/agents/detailSends.ts`, `src/main/agents/control.ts`):**
   - `WatcherPhoneService.state()` previously called `this.control.threadDetail(current.id)`, which ran `DetailSends.wholeDetail()` (`clonePlainData` over every message AND every unused activity record, plus resetting `detailSnapshots` on every 20 Hz read).
   - `AttachmentPreviews.threadStamp(threadId)` now returns a collision-free stamp of live preview entries for `threadId` (zero allocations when the thread has no entries, tracking loads, saves, retention expiry, and `historyEnabled()` privacy toggles).
   - `DetailSends.phoneDetail(threadId)` (exposed as `AgentControl.watcherPhoneDetail(threadId)`) reads `presentedMessages` and `revision` via O(1) `threadById` without cloning `activities`, calling `clonePlainData`, or mutating `detailSnapshots`, caching the decorated messages across idle ticks and reusing unchanged prefix message references across Watcher self-streaming while guarding against in-place scalar mutations and preview changes.
   - Moved `rememberPreviews` marker-diff choreography into `DetailSends.rememberPreviews()` along the existing `DetailSends` seam (`control.ts` stays within its 319 KB budget) and switched `watcherPhoneTurn()` from `threads.find()` to O(1) `threadById()`.
2. **Indexed snapshot lookup & incremental phone projection (`src/main/agents/watcher.ts`, `src/main/agents/watcherPhone.ts`):**
   - `WatcherService.phoneSnapshotIndex(snapshot)` exposes `WatcherHosts.index(snapshot)` so `WatcherPhoneService.state()` looks up threads in O(1) without materializing `WatcherHosts.merged()`'s lazy `snapshot.threads` array (previously walked twice per call, including a `JSON.stringify` map in `takeovers()`).
   - `conversation` caches Zod-validated visible messages and applies an O(1) last-message incremental update when Watcher streams into its last visible message, keeping `structureVersion` unchanged so `receiptGroups` does not rebuild during token streaming.
   - `receiptGroups` caches grouped receipts keyed on `requests`, `receipts`, `recalledReceipts`, and `conversation.structureVersion`, builds an O(1) request lookup map (replacing O(R × Q) `.find()`), and matches reply message IDs via index scans instead of 3 `.slice()`/`.filter()` allocations per receipt; unchanged target titles/providers are verified in O(unique receipt targets) via the O(1) snapshot index.
   - `takeovers` caches both sorted takeover lines (avoiding `Date.parse()` and sorting at 20 Hz) and decorated rows, verifying target titles in O(unique takeover targets) via the snapshot index without `JSON.stringify`.
   - Section-level Zod validation reuses module-scope `watcherPhoneStateSchema.shape` schemas and preserves validated array/object references when structural inputs are unchanged, avoiding re-parsing 200 messages, 500 receipts, and 200 takeovers on every 20 Hz tick.

## Paired before / after measurements

| Metric | Before (`2a778ce5d`) | After (Slice #5) | Delta |
|---|---:|---:|---:|
| `snapshot.threads` lazy-getter materializations (10 calls, all 3 workloads, `N = 40` & `N = 400`) | 20 | 0 | **Eliminated** |
| `control.threadDetail()` (`clonePlainData` + activity clone) calls (10 calls, all 3 workloads) | 10 | 0 | **Eliminated** |
| `Date.parse()` calls in steady-state streaming (10 calls, all 3 workloads) | 7,000 | 0 | **Eliminated** |
| `JSON.stringify()` calls in steady-state streaming (10 calls, all 3 workloads) | 7,000 | 0 | **Eliminated** |
| `idleWatcherWorkerStream` median (100 calls, `N = 400` remote + `100` local) | 284.99 ms (2.8499 ms/call) | 9.60 ms (0.0960 ms/call) | **29.7× faster** |
| `watchedWorkerStream` median (100 calls, `N = 400` remote + `100` local) | 337.26 ms (3.3726 ms/call) | 10.03 ms (0.1003 ms/call) | **33.6× faster** |
| `watcherSelfStream` median (100 calls, `N = 400` remote + `100` local) | 279.65 ms (2.7965 ms/call) | 8.33 ms (0.0833 ms/call) | **33.6× faster** |

## Regression guard

`tests/perf/watcherPhoneState.perf.test.ts` runs in CI by default with deterministic work-count and behavioral parity assertions: `0` `snapshot.threads` materializations, `0` `control.threadDetail()` calls, `0` `Date.parse()` calls, and `0` `JSON.stringify()` calls across `idleWatcherWorkerStream`, `watchedWorkerStream`, and `watcherSelfStream` at both `N = 40` and `N = 400`, plus exact `toStrictEqual` parity against a fresh uncached `WatcherPhoneService` across all `(mayAnswer, standing, steer)` permission flag combinations, thread title and provider changes, silent `NO_REPLY` to visible message transitions, `needsYou` cards and Watcher open questions, unfrozen `standingWatches` updates, and `DetailSends.phoneDetail()` attachment preview remember / privacy-toggle / retention-expiry transitions. The timed benchmark runs only under `SOTTO_PERF_BENCH=1`:

```sh
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/watcherPhoneState.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
