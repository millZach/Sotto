# Coordinator persistence and broadcast shells (`control.ts`, `savedAgentsText.ts`, `activitySnapshots.ts`, `cloneHostSnapshot.ts`)

Measured on December 6, 2026 on Windows 11 (`Node v24.14.1`; CI pins `.node-version` `24.22.1`) against `origin/main` (`a9bfd735a`) using `tests/perf/controlPersistAndShell.perf.test.ts`, `tests/perf/agentSavedSerialize.perf.test.ts`, and `tests/perf/streamingMainCost.perf.test.ts` (`SOTTO_PERF_BENCH=1`, `--maxWorkers=1`).

## Workload

1. **`tests/perf/controlPersistAndShell.perf.test.ts`** (owner-scale `AgentControl`: `250` threads, `10` projects, `128` deliveries, `128` delivered drafts, `128` obsolete drafts, `79` follow-up receipts, `12` queued follow-ups, `25` thread drafts, `128` delivered prompt digests, `128` answered requests, `50` `finishedUnread`, `50` `failuresSeen`, `5` `threadSnoozes`, `50` `prototypesCleared`, `30` `prototypesMarked`):
   - `streamingAccepts` (200 streaming updates on a running thread + microtask flush)
   - `persistNoOp` (200 awaited `persist()` calls with nothing saved changed)
   - `broadcastShell` (200 `broadcastShell()` calls with one thread replaced per call)
   - `replyShell` (200 `replyShell()` calls)
2. **`tests/perf/agentSavedSerialize.perf.test.ts`** (existing 250-thread `agents.json` 151 KB + `watcher-record.json` 330 KB no-op save benchmark).
3. **`tests/perf/streamingMainCost.perf.test.ts`** (full end-to-end main-process streaming chain, 300 chunks × 5 rounds, medians).

## What changed

1. **Skip no-op `persistAfterSnapshots()` during steady streaming (`src/main/agents/control.ts`, `src/main/agents/watcherRecords.ts`, `src/main/agents/savedAgentsText.ts`):**
   - Captured `PersistedRefs` with each `QueuedWrite` (using a zero-allocation, zero-clone 64-bit `plainValueDigest()` over small mutable `configuration` and live `draftAttachments`, skipping hashing for frozen parked `dormantLegacyDraft` attachments, freezing `outbox` and live `threadDrafts` in `persist()` — including when `saved.threadDrafts` is mapped/filtered for dormant drafts or history-off Watcher — so `samePersistedRefs()` matches `outbox`, `threadDrafts`, and `deliveries` in O(1) without walking entries, and refreshing refs on `onlySettledSettings` even when other sends remain in `outbox`) plus O(1) `WatcherRecords.hasUnwritten()` (comparing live record identity without calling `forDisk()` synchronously) and `PrototypeReady.savedRevision`.
   - `AgentControl.accepted()` now checks `finishedChanged || failuresChanged || snoozesChanged || outboxSettled || !persistedMatchesQueued()` before queueing `persistAfterSnapshots()`, eliminating per-frame `persist()` microtasks and `JSON.stringify` scans on pure streaming frames while still persisting every real change (including in-place `configuration`/`outbox` edits, finished/failed/snooze-wake/prototype-mark changes, active thread fallback, Watcher record updates, and retries after failed writes).
   - Replaced in-place startup delivery recovery mutation in `control.ts` with immutable record replacement so an expired snooze timer persisting during `start()` cannot freeze `deliveries` ahead of recovery.
2. **Expand cached immutable sections & extract `SavedTextCache` (`src/main/agents/savedAgentsText.ts`, `finishedUnread.ts`, `failuresSeen.ts`, `threadSnoozes.ts`, `prototypeReady.ts`):**
   - Cached and froze `.saved()` / `.marked()` outputs on `FinishedUnread`, `FailuresSeen`, `ThreadSnoozes`, and `PrototypeReady` (invalidated on every mutation and across `PrototypeReady.checkpoint()` restores).
   - Replaced in-place `delivery.localFeedbackMs` mutation in `AgentControl.publish(feedback)` with an immutable slice/object replacement, skipped `threadDrafts.map(...)` in `savedOverLiveState()` when `dormantThreadDrafts.size === 0`, and expanded `REPLACED_SECTIONS` from 4 to all 11 immutable-on-replace sections (`deliveredDrafts`, `obsoleteDrafts`, `deliveredPromptDigests`, `answeredRequests`, `deliveries`, `threadDrafts`, `finishedUnread`, `failuresSeen`, `threadSnoozes`, `prototypesCleared`, `prototypesMarked`).
3. **Eliminate `JSON.stringify` and deep ledger walks in `shellOf()` / `broadcast()` / `persist()` (`src/main/agents/control.ts`, `src/main/agents/activitySnapshots.ts`, `src/main/agents/cloneHostSnapshot.ts`):**
   - Added opt-in `shareFrozen = true` to `immutableUpdates()` (used exclusively by `AgentControl.shellOf()`, leaving `cloneActivitySnapshot()`, `immutableRecord()`, `ownBuiltRecord()`, and `ThreadMap` publications untouched) so `shellOf()` skips walking frozen `deliveries`, `deliveredDrafts`, `obsoleteDrafts`, `threadDrafts`, `followups`, and `followupReceipts` (frozen on replace in `syncFollowups()` / `forgetDeletedThreads()`).
   - Replaced double `Object.keys(before)` + `.some()` closure in `cloneHostSnapshot.ts`'s `updateValue()` with a zero-allocation `for...in` key-order check.
   - Added `DraftPersistenceCache` (caching signatures only for deeply frozen drafts and caching frozen `threadDraftPersistence` via `VersionedMap` / `VersionedSet` whenever `threadDrafts` is empty or frozen), replaced `JSON.stringify([draftPersistence, obsoleteDrafts])` in both `broadcast()` and `persist()` with O(1) reference-first structural comparisons (`sameDraftPersistence` / `sameReceipts`), and added a frozen-projects cache (verifying `owletProjectIds()` contents against in-place Set mutation) + no-dormant-threads fast path in `hideWatcher()`.

## Paired before / after measurements

### `tests/perf/controlPersistAndShell.perf.test.ts` (200 calls, 5 rounds, medians; two alternating runs)

| Metric | Before (`a9bfd735a`) | After (Slice #7) | Delta |
|---|---:|---:|---:|
| `persistNoOp` (200 awaited calls) | 21.85, 15.56 ms | 3.06, 2.99 ms | **5.2–7.1× faster (-81% to -86%)** |
| `broadcastShell` (200 calls) | 23.50, 22.35 ms | 4.68, 4.27 ms | **5.0–5.2× faster (-80% to -81%)** |
| `replyShell` (200 calls) | 20.27, 19.76 ms | 1.04, 1.01 ms | **19.5–19.6× faster (-94.9%)** |
| `streamingAccepts` (200 whole-snapshot accepts) | 149.49, 113.71 ms | 83.85, 97.63 ms | **1.16–1.78× faster** (0 `persist()` calls) |

### `tests/perf/agentSavedSerialize.perf.test.ts` (151 KB `agents.json` + 330 KB `watcher-record.json` at 250 threads)

| Metric | Before (`a9bfd735a`) | After (Slice #7) | Delta |
|---|---:|---:|---:|
| `persist()` with nothing new (to first wait) | 0.095 ms | 0.015 ms | **6.3× faster (-84.2%)** |
| `persist()` with nothing new (awaited) | 0.212 ms | 0.012 ms | **17.7× faster (-94.3%)** |

### `tests/perf/streamingMainCost.perf.test.ts` (300 chunks × 5 rounds, medians)

| Metric | Before (`a9bfd735a`) | After (Slice #7) | Delta |
|---|---:|---:|---:|
| `cpuMsPerChunk` | 0.99 ms | 0.88 ms | **-11.1% main CPU/chunk** |
| `gcMs` per round | 3.74 ms | 2.11 ms | **-43.6% GC time** |

## Regression guards

- `tests/perf/controlPersistAndShell.perf.test.ts` runs in CI by default with deterministic work-count and parity guards: `0` `persist()` calls and `0` `JSON.stringify` calls across 40 steady-state streaming snapshots; real persistence verified on disk for `finishedUnread`, `failuresSeen`, `threadSnoozes` wake, `activeThreadId` disappearance fallback, `watcher-record.json` update, failed-write retry (`queuedWrite = undefined`), and `onlySettledSettings` + `closed()` flush; `publish(feedback)` updating `localFeedbackMs` on frozen deliveries; `0` `JSON.stringify` calls and flat `Object.keys` counts across 40 `broadcastShell()` / `replyShell()` calls between 0.125× and 1× owner-scale ledgers; strict `toStrictEqual(control.shell())` parity across Owl, Stable dormant threads, and unfrozen in-place mutations; and byte-for-byte `SavedTextCache` parity across all 11 `REPLACED_SECTIONS` plus sentinel fallback.
- `tests/unit/main/codeSizeBudget.test.ts` caps `src/main/agents/savedAgentsText.ts` (`14 KB`) and keeps `src/main/agents/control.ts` under its `319 KB` budget.

To reproduce the timed benchmarks:

```sh
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/controlPersistAndShell.perf.test.ts tests/perf/agentSavedSerialize.perf.test.ts tests/perf/streamingMainCost.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
