# 20 Hz socket push hot path (server & desktop client)

Measured on December 6, 2026 on Windows 11 (`Node v24.14.1`; CI pins `.node-version` `24.22.1`) against `origin/main` (`124c495a8`) using `tests/perf/socketPushHotPath.perf.test.ts` (`SOTTO_PERF_BENCH=1`, `--maxWorkers=1`).

## Workload

A forge-scale synthetic host (`200` threads, `12` projects, `24` models, `40` skill catalogs / `480` skills, `180` deliveries, `128` delivered drafts, `128` obsolete drafts, `80` follow-up receipts — ~205 KB of unchanged `kept-parts` shell data) streaming one active thread over a real loopback WebSocket (`startSocketServer` + `SocketHostService`) with `kept-parts`, `changed-thread-records`, `model-catalog-revision`, `detail-delta`, and `activity-bodies` negotiated.

## What changed

1. **Host socket server (`src/host/socketServer.ts`):**
   - `sendShell` previously called `shellText(listed)` on every streaming push — `JSON.stringify`-ing and SHA-1 hashing all ~205 KB of unchanged shell parts before discarding that string and serializing the ~1.2–3 KB `kept-parts` frame a second time. It now checks repeat suppression, Watcher's `WATCHER_WRITING_WINDOW_MS` window, and `pageStamp` reuse structurally via `sameShellForPush` / `sameWatcherPage` / `sameJsonData`, builds the compacted `kept-parts` payload first, and runs `JSON.stringify` and the 16 MiB frame-size check once on the compacted wire frame actually written.
   - `sharedRead()` now reads the service's current zero-copy view (`service.replyView()`) at send time (falling back to `service.shell()` on legacy/test services without `replyView`) instead of cloning the full coordinator state on every 20 Hz push. When the peer's thread list retains `source.host.threads` identity, `sendShell` passes `lastPublishedHost` whenever `threadsReplacedSince(source.host, lastPublishedHost)?.size === 0` (otherwise `source.host`), keeping `replyView()` reads anchored on the coordinator's broadcast patch chain so `ThreadRecordsBroadcast.encode` hits its O(1) `patchedEncodes` path on production `LocalHostService`.
2. **Desktop socket client (`src/main/agents/socketHostService.ts`, `src/main/agents/retainedDraftStore.ts`):**
   - Mirrors `restoreCatalog`/`adoptCatalog` for `kept-parts` (ADR-0028, December 6, 2026 amendment): validates the `kept`/`host.kept` names against the last applied push's `certifiedParts`, hands tiny static placeholders for required fields (omitting unchanged optional arrays such as `skillCatalogs`, `deliveries`, `projects`, `providers`) to `hostPushSchema.safeParse`, and restores the already-validated, recursively frozen references afterwards, preserving `===` object identity on `SocketHostService`'s cached shell so `DesktopHostRouter` and `AgentStateBroadcaster` meet identical references for every field they forward unchanged while `shell()` continues to return mutable copies.
   - Maintains an O(1) `threadsById` index (preserving first-match precedence on duplicate IDs and updating incrementally only when `this.cached` is the exact previous push base from a push carrying `message.threads`), scopes `validateState`, `rememberDormantProviderThreads`, and `details`/`storedEvents` pruning to replaced threads when safe, and maintains per-host `editsByHost` / `unclassifiedByHost` buckets directly in `RetainedDraftStore` so `needsThreadIdentification`, `read()`, and `list()` never scan unrelated hosts' drafts and skip `identifyThreads` / `structuredClone` when the host has no retained drafts. Per-listener `structuredClone(delta)` in `applyDelta` is preserved so detail listeners remain mutation-isolated from cached history and from each other.

## Paired before / after measurements

| Metric | Before (`124c495a8`) | After (Slice #3a) | Delta |
|---|---:|---:|---:|
| Server `JSON.stringify` chars per kept-parts push (1,216 B wire frame) | 212,926 chars | 1,378 chars (max 1,482) | **154.5× fewer chars** |
| Server `service.shell()` full clones per 10 streaming pushes | 10 | 0 | **Eliminated** |
| Server `sendShell` median (10 pushes, per-push; isolated kept-parts harness, 0 resyncs) | 51.67 ms (5.167 ms) | 8.68 ms (0.868 ms) | **6.0× faster** |
| Client `receive` kept-parts shell median (50 pushes, per-push) | 39.48 ms (0.790 ms) | 6.11 ms (0.122 ms) | **6.5× faster** |
| Total `structuredClone` calls per 10 streaming pushes (shell + delta) | 30 | 10 (detail-delta isolation only; 0 on shell) | **3.0× fewer (0 on shell)** |
| `RetainedDraftStore.identifyThreads` calls per 10 pushes (no drafts) | 10 | 0 | **Eliminated** |
| Unchanged shell parts omitted from `hostPushSchema.safeParse` & keeping `===` identity on `SocketHostService` | 1 / 11 (`models` only) | 11 / 11 (all parts) | **100% preserved** |

## Regression guard

`tests/perf/socketPushHotPath.perf.test.ts` runs in CI by default with deterministic count, Zod-input, and reference-identity assertions (0 `service.shell()` copies, < 8,000 `JSON.stringify` chars on every individual push, 0 `structuredClone` calls on shell pushes, 0 `identifyThreads` calls when no drafts are retained, unchanged kept fields omitted from `hostPushSchema.safeParse`, recursively frozen certified kept parts on `view()` with mutable `shell()`, 11/11 `===` unchanged part references, O(1) `ThreadRecordsBroadcast.patchedEncodes` on real `LocalHostService` streaming pushes, per-host `RetainedDraftStore` isolation when unrelated hosts hold edited drafts, plus parity tests for `legacyManagement`/`assignments`, duplicate kept keys, `__proto__`, intervening command replies, whole-shell pushes without `threads`, duplicate thread IDs, detail listener isolation, trailing coalescer freshness, and `hostId` checks). The timed benchmark half (with the server push loop isolated on its own freshly primed harness asserting 0 `readShell()` resyncs and 100% kept-parts frames) runs only when `SOTTO_PERF_BENCH=1` is set:

```sh
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/socketPushHotPath.perf.test.ts --maxWorkers=1
```
