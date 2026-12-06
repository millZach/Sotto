# Watcher phone state at 20 Hz (`watcherPhone.ts`, `detailSends.ts`, `phoneDetailCache.ts`, `detailRevisions.ts`, `attachmentPreviews.ts`)

Measured on December 6, 2026 on Windows 11 (`Node v24.14.1`; CI pins `.node-version` `24.22.1`) against `origin/main` (`2a778ce5d`) using `tests/perf/watcherPhoneState.perf.test.ts` (`SOTTO_PERF_BENCH=1`, `--maxWorkers=1`).

## Workload

A local desktop host (`100` local threads, including Watcher's active thread with `200` messages and `400` activity records) paired with a remote host (`400` remote threads), `30` watched threads, `150` Watcher requests, `300` live receipts + `200` recalled receipts, and `200` takeovers, calling `WatcherPhoneService.state(true, true, true)` at 20 Hz across three streaming workloads:
1. `idleWatcherWorkerStream`: an unrelated remote worker streams while Watcher is idle.
2. `watchedWorkerStream`: a watched remote worker streams while Watcher is idle.
3. `watcherSelfStream`: Watcher streams tokens into its latest assistant reply.

## What changed

1. **Bounded message-only phone detail without activity cloning (`src/main/agents/attachmentPreviews.ts`, `src/main/agents/phoneDetailCache.ts`, `src/main/agents/detailSends.ts`, `src/main/agents/detailRevisions.ts`, `src/main/agents/control.ts`):**
   - `WatcherPhoneService.state()` previously called `this.control.threadDetail(current.id)`, which ran `DetailSends.wholeDetail()` (`clonePlainData` over every message AND every unused activity record, plus resetting `detailSnapshots` on every 20 Hz read).
   - `AttachmentPreviews.threadStamp(threadId)` shares `isLiveEntry()` with `live()`, indexes entries per thread (`entriesByThread`), and caches each thread's preview stamp in O(1) across `entryVersion`, `historyEnabled()`, and exact `[prevBoundaryAt, nextBoundaryAt)` retention boundaries. Remembering a preview on an unrelated thread does not invalidate Watcher's cached stamp, and recomputing a stamp scans only that thread's entries.
   - `DetailRevisions.detailMessagesVersion()` short-circuits in O(1) when an unchanged frozen `thread.messages` array is re-read at 20 Hz (zero reads of earlier messages on an idle 2,000-message thread).
   - `PhoneDetailCache` (owned by `DetailSends.phoneDetail()`, exposed as `AgentControl.watcherPhoneDetail()`) scans backwards from the end of `presentedMessages` to collect at most the phone's `200` visible messages plus `1` earlier-visible witness (capping cached tail entries at `400` so pathological silent-reply floods stay bounded), skips cloning `activities` and resetting `detailSnapshots`, skips preview decoration on attachment-free assistant replies, reuses unchanged earlier messages (including messages with attachments) across Watcher token streaming, catches in-place mutations (including `NO_REPLY` -> `RESPONSE` and `pointed` attachment edits), and honors ADR-0073 by verifying offscreen reads transiently without caching and immediately releasing both `PhoneDetailCache` and `WatcherPhoneService.conversationCache` when Watcher stops being observed (`keepPhoneOnly`, `privacyChanged`, `close`, including after an intervening preview `redecorate()`).
   - Moved `rememberPreviews()` marker-diff choreography onto `DetailSends` and switched `watcherPhoneTurn()` to O(1) `threadById()`, keeping both `control.ts` (`<= 319 KB`) and `detailSends.ts` (`<= 19 KB`) within their code-size budgets.
2. **Indexed snapshot lookup & incremental phone projection (`src/main/agents/hostThreadIndex.ts`, `src/main/agents/watcherHosts.ts`, `src/main/agents/watcher.ts`, `src/main/agents/watcherPhone.ts`):**
   - `WatcherService.phoneSnapshotIndex(snapshot)` delegates to `WatcherHosts.phoneIndex(snapshot)` so `WatcherPhoneService.state()` looks up threads in O(1) without materializing `WatcherHosts.merged()`'s lazy `snapshot.threads` array on unique-ID snapshots, while falling back to the legacy last-row-wins scan whenever any host has duplicate thread IDs.
   - `WatcherService` marks its immutable `requests`, `receipts`, and `questions` projections (`isWatcherImmutableRoomList`), while `WatcherPhoneService` verifies row-level freeze (`verifiedFrozenLists`) on external lists so shallow-frozen test mocks with mutable rows never return stale data.
   - `phoneConversation()` validates only the final streamed message in O(1) when `PhoneDetailCache` reports `lastMessageOnlyUpdated`, skipping prefix scans, `Date.parse()`, and `receiptGroups` rebuilds (`structureVersion` unchanged), and freezes cached phone state objects so callers cannot mutate cached results across reads.
   - `receiptGroups` caches grouped receipts keyed on `requests`, `receipts`, `recalledReceipts`, and `conversation.structureVersion`, uses an O(1) request lookup map (replacing O(R × Q) `.find()`), and matches reply message IDs via index scans instead of 3 `.slice()`/`.filter()` allocations per receipt; unchanged target titles/providers are verified in O(unique receipt targets) via the O(1) snapshot index.
   - `activeRequestIds()` and `openWatcherQuestions()` cache active request IDs (for `!standing` phones) and open Watcher questions on immutable room lists, avoiding repeated closed-request and answered-question scans at 20 Hz.
   - `takeovers` caches both sorted takeover lines (avoiding `Date.parse()` and sorting at 20 Hz) and decorated rows, verifying target titles in O(unique takeover targets) via the snapshot index without `JSON.stringify`.
   - Section-level Zod validation reuses module-scope `watcherPhoneStateSchema.shape` schemas and preserves validated values when structurally equal (including deep structural equality on open `needsYou` cards without `JSON.stringify`), matching the exact own-property shape of `watcherPhoneStateSchema.parse()`.

## Paired before / after measurements

| Metric | Before (`2a778ce5d`) | After (Slice #5) | Delta |
|---|---:|---:|---:|
| `snapshot.threads` lazy-getter materializations (10 calls, all 3 workloads, `N = 40` & `N = 400`) | 20 | 0 | **Eliminated** |
| `control.threadDetail()` (`clonePlainData` + activity clone) calls (10 calls, all 3 workloads) | 10 | 0 | **Eliminated** |
| `Date.parse()` calls in steady-state streaming (10 calls, all 3 workloads, incl. earlier attachments) | 7,000 | 0 | **Eliminated** |
| `JSON.stringify()` calls in steady-state streaming (10 calls, all 3 workloads & `threadStamp()`) | 7,000 | 0 | **Eliminated** |
| Reads of messages `0 .. 1,798` on an unchanged frozen `2,000`-message thread (`DetailRevisions` + `PhoneDetailCache`, 10 reads) | 17,990+ | 0 | **Eliminated** |
| `idleWatcherWorkerStream` median (100 calls, `N = 400` remote + `100` local) | 284.99 ms (2.8499 ms/call) | 20.37 ms (0.2037 ms/call) | **14.0× faster** |
| `watchedWorkerStream` median (100 calls, `N = 400` remote + `100` local) | 337.26 ms (3.3726 ms/call) | 13.15 ms (0.1315 ms/call) | **25.6× faster** |
| `watcherSelfStream` median (100 calls, `N = 400` remote + `100` local) | 279.65 ms (2.7965 ms/call) | 11.92 ms (0.1192 ms/call) | **23.5× faster** |

## Regression guard

`tests/perf/watcherPhoneState.perf.test.ts` runs in CI by default with deterministic work-count and behavioral parity assertions: `0` `snapshot.threads` materializations, `0` `control.threadDetail()` calls, `0` `Date.parse()` calls (including with an earlier message carrying attachments), `0` `JSON.stringify()` calls (including cached per-thread `AttachmentPreviews.threadStamp()` after unrelated thread previews are remembered), `0` `AttachmentPreviews.decorate()` calls on attachment-free assistant streaming tokens even with a live Watcher preview, and `0` reads of messages `0 .. 1,798` on an unchanged frozen `2,000`-message thread through real `DetailRevisions` + `PhoneDetailCache`, plus exact parity against fresh uncached reads across all 8 `(mayAnswer, standing, steer)` permission flag combinations (both before and with live open worker cards + Watcher's own open question), in-place `NO_REPLY` -> `RESPONSE` mutation at equal length and revision, in-place `pointed` attachment edits and attachment removal, in-place pending request text/option mutation, shallow-frozen receipt row `deliveryState` edits, in-place `standingWatches` emptying, missing `hostId` schema rejection, frozen returned conversation messages, absent optional room fields' own-property shape, ADR-0073 offscreen transient reads and disconnect release (including after preview `redecorate()`), bounded handling of a 450-silent-reply flood, duplicate thread IDs matching legacy last-row-wins parity across `WatcherHosts.phoneIndex()` and fallback lookups, and attachment preview remember / privacy-toggle / retention-expiry transitions. The timed benchmark runs only under `SOTTO_PERF_BENCH=1`:

```sh
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/watcherPhoneState.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
