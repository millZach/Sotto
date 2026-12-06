# Watcher phone state at 20 Hz (`watcherPhone.ts`, `detailSends.ts`, `phoneDetailCache.ts`, `attachmentPreviews.ts`)

Measured on December 6, 2026 on Windows 11 (`Node v24.14.1`; CI pins `.node-version` `24.22.1`) against `origin/main` (`2a778ce5d`) using `tests/perf/watcherPhoneState.perf.test.ts` (`SOTTO_PERF_BENCH=1`, `--maxWorkers=1`).

## Workload

A local desktop host (`100` local threads, including Watcher's active thread with `200` messages and `400` activity records) paired with a remote host (`400` remote threads), `30` watched threads, `150` Watcher requests, `300` live receipts + `200` recalled receipts, and `200` takeovers, calling `WatcherPhoneService.state(true, true, true)` at 20 Hz across three streaming workloads:
1. `idleWatcherWorkerStream`: an unrelated remote worker streams while Watcher is idle.
2. `watchedWorkerStream`: a watched remote worker streams while Watcher is idle.
3. `watcherSelfStream`: Watcher streams tokens into its latest assistant reply.

## What changed

1. **Bounded message-only phone detail without activity cloning (`src/main/agents/attachmentPreviews.ts`, `src/main/agents/phoneDetailCache.ts`, `src/main/agents/detailSends.ts`, `src/main/agents/control.ts`):**
   - `WatcherPhoneService.state()` previously called `this.control.threadDetail(current.id)`, which ran `DetailSends.wholeDetail()` (`clonePlainData` over every message AND every unused activity record, plus resetting `detailSnapshots` on every 20 Hz read).
   - `AttachmentPreviews.threadStamp(threadId)` shares `isLiveEntry()` with `live()` and caches each thread's preview stamp in O(1) across `entryVersion`, `historyEnabled()`, and exact `[prevBoundaryAt, nextBoundaryAt)` retention boundaries so 20 Hz reads neither scan unrelated threads' preview entries nor call `JSON.stringify()`.
   - `PhoneDetailCache` (owned by `DetailSends.phoneDetail()`, exposed as `AgentControl.watcherPhoneDetail()`) scans backwards from the end of `presentedMessages` to collect at most the phone's `200` visible messages plus `1` earlier-visible witness (zero reads of earlier loaded history regardless of conversation length), skips cloning `activities` and resetting `detailSnapshots`, reuses unchanged earlier messages (including messages with attachments) across Watcher token streaming, catches in-place mutations on unfrozen inputs, and honors ADR-0073 by verifying offscreen reads transiently without caching and immediately releasing both `PhoneDetailCache` and `WatcherPhoneService.conversationCache` when Watcher stops being observed (`keepPhoneOnly`, `privacyChanged`, `close`).
   - Moved `rememberPreviews()` marker-diff choreography onto `DetailSends` and switched `watcherPhoneTurn()` to O(1) `threadById()`, keeping both `control.ts` (`<= 319 KB`) and `detailSends.ts` (`<= 19 KB`) within their code-size budgets.
2. **Indexed snapshot lookup & incremental phone projection (`src/main/agents/watcher.ts`, `src/main/agents/watcherPhone.ts`):**
   - `WatcherService.phoneSnapshotIndex(snapshot)` exposes `WatcherHosts.index(snapshot)` so `WatcherPhoneService.state()` looks up threads in O(1) without materializing `WatcherHosts.merged()`'s lazy `snapshot.threads` array (previously walked twice per call, including a `JSON.stringify` map in `takeovers()`). The unindexed fallback Map preserves first-row semantics matching `WatcherHosts.index` and `threads.find()`.
   - `phoneConversation()` validates only the final streamed message in O(1) when `PhoneDetailCache` reports `lastMessageOnlyUpdated`, skipping prefix scans, `Date.parse()`, and `receiptGroups` rebuilds (`structureVersion` unchanged).
   - `receiptGroups` caches grouped receipts keyed on `requests`, `receipts`, `recalledReceipts`, and `conversation.structureVersion`, uses an O(1) request lookup map (replacing O(R × Q) `.find()`), and matches reply message IDs via index scans instead of 3 `.slice()`/`.filter()` allocations per receipt; unchanged target titles/providers are verified in O(unique receipt targets) via the O(1) snapshot index.
   - `activeRequestIds()` caches active request IDs for `!standing` phones when `room.requests` is frozen (avoiding rescans of closed historical requests).
   - `takeovers` caches both sorted takeover lines (avoiding `Date.parse()` and sorting at 20 Hz) and decorated rows, verifying target titles in O(unique takeover targets) via the snapshot index without `JSON.stringify`.
   - Section-level Zod validation reuses module-scope `watcherPhoneStateSchema.shape` schemas and preserves validated values when structurally equal (including deep structural equality on open `needsYou` cards without `JSON.stringify`), matching the exact own-property shape of `watcherPhoneStateSchema.parse()`.

## Paired before / after measurements

| Metric | Before (`2a778ce5d`) | After (Slice #5) | Delta |
|---|---:|---:|---:|
| `snapshot.threads` lazy-getter materializations (10 calls, all 3 workloads, `N = 40` & `N = 400`) | 20 | 0 | **Eliminated** |
| `control.threadDetail()` (`clonePlainData` + activity clone) calls (10 calls, all 3 workloads) | 10 | 0 | **Eliminated** |
| `Date.parse()` calls in steady-state streaming (10 calls, all 3 workloads, incl. earlier attachments) | 7,000 | 0 | **Eliminated** |
| `JSON.stringify()` calls in steady-state streaming (10 calls, all 3 workloads & `threadStamp()`) | 7,000 | 0 | **Eliminated** |
| Reads of loaded messages before the 200-message phone window (`2,000`-message thread, 10 streaming tokens) | 18,000+ | 0 | **Eliminated** |
| `idleWatcherWorkerStream` median (100 calls, `N = 400` remote + `100` local) | 284.99 ms (2.8499 ms/call) | 12.24 ms (0.1224 ms/call) | **23.3× faster** |
| `watchedWorkerStream` median (100 calls, `N = 400` remote + `100` local) | 337.26 ms (3.3726 ms/call) | 10.71 ms (0.1071 ms/call) | **31.5× faster** |
| `watcherSelfStream` median (100 calls, `N = 400` remote + `100` local) | 279.65 ms (2.7965 ms/call) | 8.84 ms (0.0884 ms/call) | **31.6× faster** |

## Regression guard

`tests/perf/watcherPhoneState.perf.test.ts` runs in CI by default with deterministic work-count and behavioral parity assertions: `0` `snapshot.threads` materializations, `0` `control.threadDetail()` calls, `0` `Date.parse()` calls (including with an earlier message carrying attachments), `0` `JSON.stringify()` calls (including cached `AttachmentPreviews.threadStamp()` with unrelated threads' previews), and `0` reads of messages `0 .. 1,798` in a `2,000`-message conversation across 10 streaming tokens, plus exact parity against fresh uncached reads across all 8 `(mayAnswer, standing, steer)` permission flag combinations (both before and with live open worker cards + Watcher's own open question), in-place `NO_REPLY` -> `RESPONSE` mutation at identical length and revision, in-place attachment removal, in-place pending request text/option mutation, in-place `standingWatches` emptying, absent optional room fields' own-property shape, ADR-0073 offscreen transient reads and disconnect release of both caches, duplicate thread IDs across indexed and fallback lookups, and attachment preview remember / privacy-toggle / retention-expiry transitions. The timed benchmark runs only under `SOTTO_PERF_BENCH=1`:

```sh
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/watcherPhoneState.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
