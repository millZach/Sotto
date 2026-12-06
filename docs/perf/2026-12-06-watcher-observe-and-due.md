# Watcher observe pass and wake-up due checks (`watcher.ts`, `watcherWakeUp.ts`, `watcherEvidence.ts`, `watcherNews.ts`, `cloneHostSnapshot.ts`, `control.ts`, `watcherPhone.ts`)

Measured on December 6, 2026 on Windows 11 (`Node v24.14.1`; CI pins `.node-version` `24.22.1`) against `origin/main` (`e6b50089c`) using `tests/perf/watcherObserveAndDue.perf.test.ts` and `tests/perf/watcherWakeUpPass.perf.test.ts` (`SOTTO_PERF_BENCH=1`, `--maxWorkers=1`).

## Workload

1. **`tests/perf/watcherObserveAndDue.perf.test.ts`** (owner-scale frozen `WatcherRecord` + patched-in-place `HostThreadIndex`):
   - `WatcherService.observe()`: `100` local threads × `80` messages, `30` standing watches, `150` requests (`145` closed + `5` active), `500` operations (`495` historical accepted + `5` active working), streaming an unwatched thread at 20 Hz.
   - `WatcherWakeUp.news()` (`due()`), `observeSoon()`, and `observe()` (`observePass()`): `40` standing-watched threads (with Git working copies, linked PRs, and `10` open request cards) + `100` unwatched threads, `150` requests (`145` closed taken-over + `5` active), `500` operations (`480` accepted + `20` failed), and `100` due events.
2. **`tests/perf/watcherWakeUpPass.perf.test.ts`** (existing unfrozen-record long-history benchmark): `5` watched threads × `2,000` certified activities × `300` messages + `60` finished Git threads (`122` due events).

## What changed

1. **`WatcherService.observe()` (`src/main/agents/watcher.ts`):**
   - Extended `RecordIndex` (cached once per `WatcherRecord`) with `activeWithoutWorkers`, `activeWithWorkers`, `openLocalDeliveries`, `acceptedLocalByDraftKey`, `acceptedLocalByDraftId`, `openLocalOutcomes`, `unresolvedByRequestId`, `watcherMessages`, `requestsById`, and `latestPromptTurnByWatcher`.
   - Short-circuited `deliveryChange()`'s `seen()` message scan for already-accepted operations unless an uncertain delivery or failed draft can supersede it, eliminating `38,380` message reads per `observe()` call on historical accepted operations.
   - Cached `outcomeChange === undefined` for active local operations on unchanged threads (keyed by frozen `record`, `thread`, `connected`, and swarm outcome), eliminated redundant `nativeHead()` scans on unchanged standing-watched threads, made `machineHeadOf` lazy, skipped the `paused = null` no-op branch when a watch is already unpaused, indexed `humanTurnRunning` operations per thread, and short-circuited `pruneRemoteGuards()` when `remoteGuards.size === 0`.
2. **`WatcherEvidenceStore` (`src/main/agents/watcherEvidence.ts`):**
   - Added monotonic per-thread `threadVersion(key)` (bumped on all mutations) and cached `attentionIdentity(target, key)` as a frozen array per thread version.
   - Skipped redundant `put('turn', ...)` and `put('working-copy', ...)` in `observeThread()` when existing slots already match all scalar fields, eliminating repeated SHA-256 hashing, Zod parsing, and `entries.revision` invalidations on steady passes.
3. **`WatcherWakeUp` & `WatcherNews` (`src/main/agents/watcherWakeUp.ts`, `src/main/agents/watcherNews.ts`, `src/main/agents/cloneHostSnapshot.ts`):**
   - Exported `isFrozenPlainData()` from `cloneHostSnapshot.ts` so `WatcherWakeUp` caches a lazy `RecordWakeIndex` (`workersOpen`, `workersClosed`, `watchedByKey`, `watchedKeys`, `parked`, `requestsById`, `operationsById`, `takenOverWorkers`, `needsWatcherOps`) across passes for deeply frozen `WatcherRecords.view()` records while rebuilding per pass for mutable test records; replaced O(P × W) `watches.some()` with O(1) host-grouped lookup.
   - Cached `receiptRevision()` (bounded scalar map), `requestRevision()` (`WeakMap` on deeply immutable cards), and `due()`'s `evidence-changed` scope / attention / read-IDs digests (`WeakMap` on `WatcherEvent`, frozen `attentionIdentity`, and frozen `evidence.read(target, true, this.now(), key)`), indexed `project()` per pass, and added O(1) `operationsById` lookup in `due()`.
   - Added an O(1) `edgesUnchanged()` fast path in `observeSoon()` (using `WatcherHosts.touchedSince()` + cached `edgeKeys` / `watcherKeys`) and reused untouched `rowEdges` in `computeThreadEdges()`.
   - Skipped unchanged `taken-over` and `delivery-changed` record scans in `observePass()` (keyed on frozen `record`, `delegatedOwner`, `seenDeleteVersion`, `toldReceiptsVersion`), added an early exit in `event('work-settled')` when `owedWorkSettled.size === 0`, and added a steady-state fast path in `observeWatched()` for untouched watched threads (preserving `observedAt` / `withLanding`, `lookedAt`, `holders`, and quiet / at-rest deadline checks).
4. **PR #3025 bug-bot perf nits (`src/main/agents/control.ts`, `src/main/agents/watcherPhone.ts`):**
   - **`SBB-3025-1`:** Cached the `(message: AgentMessage) => number` closure directly in `AgentControl.shownLengths` (`WeakMap` per `presented` array) so `DetailRevisions.detailMessagesVersion()`'s `key.shownLengthRef === shownLength` hits on retained Watcher conversations.
   - **`SBB-3025-2`:** Compared `standingWatches[i].remoteOrigin` field-by-field (`clientId`, `masterHostId`, `masterCreationOperationId`, `masterCreatedAt`) in `WatcherPhoneService`'s `sameStandingWatches()` so paired-master watches hit the 20 Hz cache while detecting any field edit.

## Paired before / after measurements

### `tests/perf/watcherObserveAndDue.perf.test.ts` (frozen record + `HostThreadIndex`)

| Metric | Before (`e6b50089c`) | After (Slice #6) | Delta |
|---|---:|---:|---:|
| `WatcherService.observe()` (100 calls, 100 threads × 80 msgs, 500 ops) | 160.57 ms (1.6057 ms/call) | 10.96 ms (0.1096 ms/call) | **14.6× faster (-93.2%)** |
| Older thread message reads during `WatcherService.observe()` bench (510 calls) | 19,573,800 (38,380/call) | 0 (0/call) | **Eliminated** |
| `WatcherWakeUp.news()` (`due()`, 100 calls × 100 due events) | 66.62 ms (0.6662 ms/call) | 3.22 ms (0.0322 ms/call) | **20.7× faster (-95.2%)** |
| `WatcherWakeUp.observeSoon()` (100 calls, unwatched streaming at 20 Hz) | 10.00 ms (0.1000 ms/call) | 1.53 ms (0.0153 ms/call) | **6.5× faster (-84.7%)** |
| `WatcherWakeUp.observe()` (`observePass()`, 100 calls, 1 watched streaming + 39 idle) | 591.83 ms (5.9183 ms/call) | 32.25 ms (0.3225 ms/call) | **18.4× faster (-94.6%)** |

### `tests/perf/watcherWakeUpPass.perf.test.ts` (legacy unfrozen-record benchmark)

| Metric | Before (`e6b50089c`) | After (Slice #6) | Delta |
|---|---:|---:|---:|
| `still` (`observe()`, unchanged) | 2.296 ms/call | 1.027 ms/call | **2.24× faster (-55.3%)** |
| `streaming` (`observe()`, 1 streaming) | 2.788 ms/call | 1.454 ms/call | **1.92× faster (-47.8%)** |
| `news` (`due()`, 122 due events) | 0.1142 ms/call | 0.0347 ms/call | **3.29× faster (-69.6%)** |
| `soon` (`observeSoon()`, inside wait) | 0.0345 ms/call | 0.0307 ms/call | **1.12× faster (-11.0%)** |

## Regression guards

- `tests/perf/watcherObserveAndDue.perf.test.ts` runs in CI by default with deterministic work-count and parity assertions: `0` older thread message reads in `WatcherService.observe()` across 50 streaming updates with 500 operations; `0` `attentionFacts()` / `evidence.put()` calls across 50 `news()` reads; `0` `observeThread()` calls and deferred passes across 50 `observeSoon()` calls on unwatched streaming (with immediate wake when a watched thread finishes); `50` (not `2,000`) `observeThread()` calls and `0` `put()` calls across 50 `observe()` passes with 1 streaming + 39 idle watched threads; invalidation coverage for mutable unfrozen records, PR attention flips, `toldReceipt()`, `settled(..., 'unknown')`, clock-driven `at-rest`, and remote `progress()` changes; plus the `SBB-3025-1` real `AgentControl.detailShownLength` closure-identity + `DetailRevisions` O(1) short-circuit test.
- `tests/perf/watcherPhoneState.perf.test.ts` adds the `SBB-3025-2` paired-master `standingWatches` `remoteOrigin` 20 Hz cache-hit + field-by-field invalidation test.

To reproduce the timed benchmarks:

```sh
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/watcherObserveAndDue.perf.test.ts tests/perf/watcherWakeUpPass.perf.test.ts -t "measures paired baseline|times an observe pass" --maxWorkers=1 --disable-console-intercept
```
