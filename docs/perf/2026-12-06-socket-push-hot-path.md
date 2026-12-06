# 20 Hz socket push hot path (server & desktop client)

Measured on December 6, 2026 on Windows 11 (`Node v24.14.1`; CI pins `.node-version` `24.22.1`) against `origin/main` (`124c495a8`) using `tests/perf/socketPushHotPath.perf.test.ts` (`SOTTO_PERF_BENCH=1`, `--maxWorkers=1`).

## Workload

A forge-scale synthetic host (`200` threads, `12` projects, `24` models, `40` skill catalogs / `480` skills, `180` deliveries, `128` delivered drafts, `128` obsolete drafts, `80` follow-up receipts — ~205 KB of unchanged `kept-parts` shell data) streaming one active thread over a real loopback WebSocket (`startSocketServer` + `SocketHostService`) with `kept-parts`, `changed-thread-records`, `model-catalog-revision`, `detail-delta`, and `activity-bodies` negotiated.

## What changed

1. **Host socket server (`src/host/socketServer.ts`):**
   - `sendShell` previously called `shellText(listed)` on every streaming push — `JSON.stringify`-ing and SHA-1 hashing all ~205 KB of unchanged shell parts before discarding that string and serializing the ~1.2–3 KB `kept-parts` frame a second time. It now checks repeat suppression and Watcher's `WATCHER_WRITING_WINDOW_MS` window structurally via `sameShellForPush` / `sameWatcherPage` / `sameJsonData`, builds the compacted `kept-parts` payload first, and calls `JSON.stringify` once on the compacted wire frame.
   - `shellPublisher` now reuses the zero-copy broadcast shell published by `LocalHostService` (and falls back to `service.replyView()` on drain/timer sends, or `service.shell()` on legacy/test services without `replyView`) instead of cloning the full coordinator state on every 20 Hz push, and passes `source.host` to `peer.threadRecords.encode` when the thread array is unmodified so `ThreadRecordsBroadcast` takes its O(1) `threadsReplacedSince` path.
2. **Desktop socket client (`src/main/agents/socketHostService.ts`, `src/main/agents/retainedDraftStore.ts`):**
   - Mirrors `restoreCatalog`/`adoptCatalog` for `kept-parts`: validates the `kept`/`host.kept` names against the last applied push's `certifiedParts`, hands tiny static placeholders for required fields (omitting unchanged optional arrays such as `skillCatalogs`, `deliveries`, `projects`, `providers`) to `hostPushSchema.safeParse`, and restores the already-validated references afterwards so `===` object identity flows straight through `DesktopHostRouter` and `AgentStateBroadcaster`.
   - Maintains an O(1) `threadsById` index (updated incrementally on in-place `changed-thread-records` replacements), scopes `validateState`, `rememberDormantProviderThreads`, and `details`/`storedEvents` pruning to replaced threads when safe, skips `RetainedDraftStore.identifyThreads` and `retainedDrafts.list()` when no remote drafts exist for the host, and removes the redundant `structuredClone(delta)` in `applyDelta` (tightening `tests/fixtures/copySites.json` from 9 to 8 `structuredClone(` sites in `socketHostService.ts`).

## Paired before / after measurements

| Metric | Before (`124c495a8`) | After (Slice #3a) | Delta |
|---|---:|---:|---:|
| Server `JSON.stringify` chars per kept-parts push (1,216 B wire frame) | 212,926 chars | 1,378 chars | **154.5× fewer chars** |
| Server `service.shell()` full clones per 10 streaming pushes | 10 | 0 | **Eliminated** |
| Server `sendShell` median (10 pushes, per-push) | 51.67 ms (5.167 ms) | 6.67 ms (0.667 ms) | **7.7× faster** |
| Client `receive` kept-parts shell median (50 pushes, per-push) | 39.48 ms (0.790 ms) | 5.00 ms (0.100 ms) | **7.9× faster** |
| Client `receive` `detail-delta` median (50 pushes, per-push) | 0.43 ms (0.009 ms) | 0.22 ms (0.004 ms) | **2.0× faster** |
| Total `structuredClone` calls per 10 streaming pushes (shell + delta) | 30 | 0 | **Eliminated** |
| `RetainedDraftStore.identifyThreads` calls per 10 pushes (no drafts) | 10 | 0 | **Eliminated** |
| Unchanged shell parts preserving `===` reference identity on client | 1 / 11 (`models` only) | 11 / 11 (all parts) | **100% preserved** |

## Regression guard

`tests/perf/socketPushHotPath.perf.test.ts` runs in CI by default with deterministic count and reference-identity assertions (0 `service.shell()` copies, < 8,000 `JSON.stringify` chars/push, 0 `structuredClone` calls, 0 `identifyThreads` calls, 11/11 `===` unchanged part references, plus schema/legacy/`hostId` parity checks). The timed benchmark half runs only when `SOTTO_PERF_BENCH=1` is set:

```sh
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/socketPushHotPath.perf.test.ts --maxWorkers=1
```
