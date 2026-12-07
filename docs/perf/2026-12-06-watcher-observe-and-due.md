# Watcher observe pass and wake-up due checks (`watcher.ts`, `watcherWakeUp.ts`, `watcherEvidence.ts`, `watcherNews.ts`, `cloneHostSnapshot.ts`, `control.ts`, `watcherPhone.ts`)

Measured on December 6, 2026 on Windows 11 (`Node v24.14.1`; CI pins `.node-version` `24.22.1`) against `origin/main` (`e6b50089c`) using `tests/perf/watcherObserveAndDue.perf.test.ts` and `tests/perf/watcherWakeUpPass.perf.test.ts` (`SOTTO_PERF_BENCH=1`, `--maxWorkers=1`).

## Workload

1. **`tests/perf/watcherObserveAndDue.perf.test.ts`** (owner-scale frozen `WatcherRecord`, patched-in-place `HostThreadIndex`, and production-parity local `progress => undefined` callback):
   - `WatcherService.observe()`: `100` local threads × `80` messages, `30` standing watches (including a running standing-watched thread with `0` indexed operations), `150` requests (`145` closed + `5` active), `500` operations (`465` historical accepted + `30` historical failed, half with `messageId` + `5` active working), streaming an unwatched thread at 20 Hz.
   - `WatcherWakeUp.news()` (`due()`), `observeSoon()`, and `observe()` (`observePass()`): `40` standing-watched threads (with Git working copies, linked PRs, and `10` open request cards) + `100` unwatched threads (including `20` `watcher-history` threads), `150` requests (`145` closed taken-over + `5` active), `500` operations (`480` accepted + `20` failed), and `100` due events.
2. **`tests/perf/watcherWakeUpPass.perf.test.ts`** (existing unfrozen-record long-history benchmark): `5` watched threads × `2,000` certified activities × `300` messages + `60` finished Git threads (`122` due events).

## What changed

1. **`WatcherService.observe()` (`src/main/agents/watcher.ts`):**
   - Extended `RecordIndex` (cached once per `WatcherRecord`) with `operationsById`, `latestRequestIndexByMessageId`, `activeWithoutWorkers`, `activeWithWorkers`, `openLocalDeliveries`, `failedWithMessageLocal`, `failedWithMessageByThread`, `settledLocalByDraftKey`, `settledLocalByDraftId`, `openLocalOutcomes`, `unresolvedByRequestId`, `watcherMessages`, `requestsById`, and `latestPromptTurnByWatcher`.
   - Short-circuited `deliveryChange()`'s `seen()` message scan for already-accepted operations unless `creationFailed`, an uncertain delivery, or a failed draft can supersede it (preserving ADR-0073 creation-uncertainty reconciliation when receipts age out); partitioned settled-failed operations without `messageId` into `settledLocalByDraft*` and indexed failed-with-`messageId` operations by thread (`failedWithMessageByThread`), verifying all once per record and only touched threads thereafter (no eviction thrash even above 500 failures).
   - Cached `outcomeChange === undefined` for active local operations on unchanged threads (bounded by current record operations, passing the already-computed `swarmOutcome` so cache misses avoid a double scan), eliminated redundant `nativeHead()` scans on unchanged standing-watched threads, made `machineHeadOf` lazy, skipped the `paused = null` no-op branch when a watch is already unpaused, fixed `humanTurnRunning` to return `false` in O(1) when a local thread has `0` indexed operations, and indexed `pruneRemoteGuards()` (`operationsById`) and `answeredWithoutWorkers()` (`latestRequestIndexByMessageId`).
2. **`WatcherEvidenceStore` (`src/main/agents/watcherEvidence.ts`):**
   - Added monotonic per-thread `threadVersion(key)` (bumped on every mutation path, including `noteReady()`, `endReady()`, and clock-only `refreshTurnObservedAt()`), kept a separate `attentionVersions` counter so clock-only refreshes do not flush `attentionIdentity(target, key)`, tracked exact `EvidenceSlots.idsRevision` + `landingSlots` count, and added `readIdsDigest()` and `landing()` so `due()` and `withLanding()` avoid rebuilding/hashing full evidence arrays on clock-only refreshes.
   - Preserved ADR-0073 clock-only `observedAt` refreshes on `'turn'` evidence via shared `refreshTurnObservedAt()` (advancing `observedAt` in place without reordering, SHA-256 hashing, Zod parsing, or bumping `idsRevision`), while skipping unchanged `'working-copy'` puts when `git.readAt` and all scalar fields match.
3. **`WatcherWakeUp` & `WatcherNews` (`src/main/agents/watcherWakeUp.ts`, `src/main/agents/watcherNews.ts`, `src/main/agents/cloneHostSnapshot.ts`):**
   - Exported `isFrozenPlainData()` from `cloneHostSnapshot.ts` so `WatcherWakeUp` caches a lazy `RecordWakeIndex` (`workersOpen`, `workersClosed`, `watchedByKey`, `watchedKeys`, `parked`, `requestsById`, `operationsById`, `takenOverWorkers`, `needsWatcherOps`) across passes for deeply frozen `WatcherRecords.view()` records while rebuilding per pass for mutable test records; replaced O(P × W) `watches.some()` with O(1) host-grouped lookup.
   - Cached `receiptRevision()` (bounded scalar map), `requestRevision()` (`WeakMap` on deeply immutable cards), and `due()`'s `evidence-changed` scope / attention / `readIdsDigest()`, indexed `project()` per pass, and added O(1) `operationsById` lookup in `due()`.
   - Added a bounded O(1) `edgesUnchanged()` fast path in `observeSoon()` (checking only `touched.keys <= 32` against `fast.rowEdges` via `threadEdgeText()` so both unwatched streaming and watched-thread text streaming avoid scanning `watcher-history` via `index.watchers()`) and reused untouched `rowEdges` in `computeThreadEdges()`.
   - Skipped unchanged `taken-over` and `delivery-changed` record scans in `observePass()` (keyed on frozen `record`, `delegatedOwner`, `seenDeleteVersion`, `toldReceiptsVersion`), added an early exit in `event('work-settled')` when `owedWorkSettled.size === 0`, extracted shared `nextAtRestAt()`, and added a steady-state fast path in `observeWatched()` for untouched watched threads (correctly handling production's `progress => undefined` for local threads, falling back to full `observeWatched()` if `refreshTurnObservedAt()` returns `false` after a 300-entry slot eviction, preserving exact per-thread `now` ISO timestamps, `withLanding`, `lookedAt`, `holders`, and quiet / at-rest deadline checks).
4. **PR #3025 bug-bot perf nits (`src/main/agents/control.ts`, `src/main/agents/watcherPhone.ts`):**
   - **`SBB-3025-1`:** Cached the `(message: AgentMessage) => number` closure directly in `AgentControl.shownLengths` (`WeakMap` per `presented` array) so `DetailRevisions.detailMessagesVersion()`'s `key.shownLengthRef === shownLength` hits on retained Watcher conversations.
   - **`SBB-3025-2`:** Compared `standingWatches[i].remoteOrigin` field-by-field (`clientId`, `masterHostId`, `masterCreationOperationId`, `masterCreatedAt`) in `WatcherPhoneService`'s `sameStandingWatches()` so paired-master watches hit the 20 Hz cache while detecting any single-field edit.

## Paired before / after measurements

### `tests/perf/watcherObserveAndDue.perf.test.ts` (frozen record, `HostThreadIndex`, production local `progress => undefined`)

| Metric | Before (`e6b50089c`) | After (Slice #6) | Delta |
|---|---:|---:|---:|
| `WatcherService.observe()` (100 calls, 100 threads × 80 msgs, 500 ops incl. 30 failed) | 132.94 ms (1.3294 ms/call) | 8.77 ms (0.0877 ms/call) | **15.2× faster (-93.4%)** |
| Older thread message reads during bench (510 calls; 1-time warmup prime, `0` steady-state) | 19,573,800 (38,380/call) | 1,520 warmup / 0 steady-state | **-99.99% (0 steady-state)** |
| `WatcherWakeUp.news()` (`due()`, 100 calls × 100 due events) | 38.27 ms (0.3827 ms/call) | 5.44 ms (0.0544 ms/call) | **7.0× faster (-85.8%)** |
| `WatcherWakeUp.observeSoon()` (100 calls inside one 250 ms wait window, fixed clock + 20 `watcher-history`) | 4.54 ms (0.0454 ms/call) | 1.94 ms (0.0194 ms/call) | **2.34× faster (-57.3%)** |
| `WatcherWakeUp.observe()` (`observePass()`, 100 calls, 1 watched streaming + 39 idle) | 268.30 ms (2.6830 ms/call) | 22.04 ms (0.2204 ms/call) | **12.2× faster (-91.8%)** |

### `tests/perf/watcherWakeUpPass.perf.test.ts` (legacy unfrozen-record benchmark)

| Metric | Before (`e6b50089c`) | After (Slice #6) | Delta |
|---|---:|---:|---:|
| `still` (`observe()`, unchanged) | 1.950 ms/call | 0.880 ms/call | **2.22× faster (-54.9%)** |
| `streaming` (`observe()`, 1 streaming) | 2.204 ms/call | 1.329 ms/call | **1.66× faster (-39.7%)** |
| `news` (`due()`, 122 due events) | 0.1239 ms/call | 0.0274 ms/call | **4.52× faster (-77.9%)** |
| `soon` (`observeSoon()`, inside wait) | 0.0304 ms/call | 0.0272 ms/call | **1.12× faster (-10.5%)** |

## Regression guards

- `tests/perf/watcherObserveAndDue.perf.test.ts` runs in CI by default with deterministic work-count and parity assertions: `0` older thread message reads in `WatcherService.observe()` across 50 steady-state streaming updates with 500+ failed operations (verifying both the 15 message-less and 525 message-carrying failed partitions above the former 500-entry cap, plus a running standing-watched thread with `0` indexed operations); `0` `attentionFacts()` / `evidence.put()` calls across 50 `news()` reads; `0` `observeThread()` and `0` `index.watchers()` calls across 50 unwatched-streaming + 20 watched-text-streaming `observeSoon()` calls with 20 `watcher-history` threads (with immediate wake when a watched thread finishes); `50` (not `2,000`) `observeThread()` calls and `0` `put()` calls across 50 `observe()` passes with 1 streaming + 39 idle watched threads under production's local `progress => undefined` callback; ADR-0073 native-turn clock-only `observedAt` refresh + `threadVersion()` bump + 300-entry eviction recovery; `noteReady()` / `endReady()` `threadVersion()` bumps; `creationUncertain` accepted-start reconciliation after delivery receipt age-out; invalidation coverage for mutable unfrozen records, PR attention flips, `toldReceipt()`, `settled(..., 'unknown')`, clock-driven `at-rest`, remote `progress()` changes, disconnect/reconnect transitions, and restart with restored `wakeEventIds` / `restoredEvents`; plus the `SBB-3025-1` real `AgentControl.detailShownLength` closure-identity + `DetailRevisions` O(1) short-circuit test.
- `tests/perf/watcherPhoneState.perf.test.ts` adds the `SBB-3025-2` paired-master `standingWatches` `remoteOrigin` 20 Hz cache-hit + isolated single-field invalidation test.

To reproduce the timed benchmarks:

```sh
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/watcherObserveAndDue.perf.test.ts tests/perf/watcherWakeUpPass.perf.test.ts -t "measures paired baseline|times an observe pass" --maxWorkers=1 --disable-console-intercept
```
