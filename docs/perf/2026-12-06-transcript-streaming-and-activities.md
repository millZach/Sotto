# Isolate streaming transcript updates and activity placement - December 6, 2026

While a thread streamed tokens or live activity updates, the transcript re-ran activity placement, turn splitting, and finished-turn rendering across the whole rendered history:

1. **Full `placeActivities` + `useShared` rebuild on every text chunk and in-place activity update (`ThreadTranscript.tsx`, `threadActivityView.ts`).** Appending a token to the newest assistant message or a line to a running command's output changed `thread.messages` or `thread.activities`, re-running `placeActivities` (sorting every activity, building draft maps with quadratic `[...map.get(k) ?? [], v]` spreads, and scanning unshown turns) and walking the whole `ActivityPlacement` structure in `useShared`.
2. **Global `placement`, `writing`, and `running` props busted `React.memo(TurnView)` for every finished turn (`ThreadTranscript.tsx`).** Every activity update in the live turn gave every earlier finished `TurnView` a fresh `placement` reference, and every `writing` transition passed the global `writing` ID to all turns, re-running `turnChanges` (and `diffLineCounts`), `workHeadline`, `workSummary`, `onlyAMoment`, and `quietTurn` across all finished turns.
3. **Unconditional `DelegatedWorkSummary` context subscriptions inside finished turns (`ThreadTranscript.tsx`).** Every finished `TurnView` mounted `<DelegatedWorkSummary views={undefined} />`, subscribing to `DelegationWorldContext` (which rebuilds on `state.host.threads` changes) and punching through `React.memo(TurnView)` on every streaming chunk.
4. **Inline `group` object literal in `LiveActivity` and spurious `BrowserLinesStore` notifications (`ThreadActivity.tsx`, `browserLine.ts`).** `LiveActivity` passed a fresh `{ key, turnId, anchorMessageId, records }` object literal to `ActivityGroupView` on every text chunk, and `browserLinesByTurn` allocated `{ ...NO_LINES, newest }` for turns with zero browser calls, triggering a second synchronous render of `LiveActivity` and `ActivityGroupView` on every non-browser activity update.
5. **Repeated scans and quadratic spreads in `threadActivityView.ts`.** `placeActivities` and `nestActivities` used quadratic array spreads, `liveTurnId` and `currentAction` allocated and sorted filtered arrays on every chunk, `activityInput` re-parsed the same activity JSON multiple times per render, and `groupSummary` / `workSummary` filtered `records` up to nine times per call.

## What changed

- **Incremental activity placement and turn scoping (`ThreadTranscript.tsx`).** Added `useActivityPlacement` to skip `placeActivities` on text-only chunks and patch only the affected `ActivityGroup` (keyed by activity `id`) when an existing activity record's payload (such as command output) updates without changing placement fields. Scoped `TurnPlacement` (checking ordered message-group entries), `writing`, and `running` per turn in `MessageList`, added a last-reply fast path (including Watcher news turns) that skips `splitTurns`, `useShared` deep walks, and per-turn placement rebuilds using linear pointer checks over the rendered window, and mounted `<DelegatedWorkSummary>`, `<StillWorking>`, `<DelegatedWork>`, `<UnfoldedWork>`, and `<PeerCoordinationWork>` only when non-empty.
- **Stable live activity boundaries (`ThreadActivity.tsx`, `browserLine.ts`).** Shared `useLiveTurnId` across `LiveActivity` and `ThreadTranscript` (memoising `runningTurnRecord(activities)` while keeping first-matching lifecycle semantics in `LiveActivity`), memoised `liveGroup` and `WorkingFor`, and omitted browser-free turns from `browserLinesByTurn` so non-browser activity chunks trigger zero spurious `BrowserLinesStore` notifications.
- **Linear single-pass helpers (`threadActivityView.ts`).** Replaced quadratic array spreads in `placeActivities` and `nestActivities` with `push`, skipped copying/sorting when `activities` or `turnSteps` are already sorted by `sequence`, precomputed timestamps in `unshownPlaces` only when dated unplaced turns exist, replaced `.filter().sort().at(-1)` in `liveTurnId` / `currentAction` with single-pass loops, cached `activityInput` per record in a `WeakMap` keyed by `record.text`, and collapsed `groupSummary` / `workSummary` / `workDuration` to single passes.

## Before and after

Measured on the Windows development laptop on Node `v24.14.1` (the Node 24 minor installed locally; CI pins `.node-version` `24.22.1`), single-worker `--maxWorkers=1`, with `tests/perf/transcriptStreamingWork.perf.test.tsx` (10 and 38 finished turns with tool/command/file-change/reasoning/lifecycle records + 1 live turn with open steps):

### Deterministic work counts

| Scenario | Metric | Before | After | Change |
| --- | --- | ---: | ---: | ---: |
| Live command output chunk | `placeActivities` calls | 1 | 0 | **100% eliminated** |
| Live command output chunk | `turnChanges` / `workHeadline` calls | 38 / 38 | 0 / 0 | **100% eliminated** |
| Live command output chunk | `workSummary` calls | 40 | 1 | **40× fewer** |
| Live command output chunk | `groupSummary` / `nestActivities` calls | 2 / 2 | 1 / 1 | **2× fewer (no double render)** |
| `writing` transition (command → reply) | `turnChanges` / `workHeadline` calls | 38 / 38 | 0 / 0 | **100% eliminated** |
| `writing` transition (command → reply) | `workSummary` calls | 40 | 1 | **40× fewer** |
| Streaming text chunk (live steps open) | `placeActivities` calls | 1 | 0 | **100% eliminated** |
| Streaming text chunk (live steps open) | `splitTurns` calls | 1 | 0 | **100% eliminated** |
| Streaming text chunk (live steps open) | `groupSummary` calls | 1 | 0 | **100% eliminated** |
| Streaming text chunk (live steps open) | `MessageContent` renders | 1 | 1 | **1 (streaming reply only)** |

### Wall-clock streaming timing (30 `flushSync` chunks after 5 warm-ups, 38 rendered finished turns)

| Measurement | Before | After | Speedup |
| --- | ---: | ---: | ---: |
| Activity chunk median (min–max) | 22.48 ms (14.17–51.42 ms) | 1.52–4.14 ms (1.31–8.45 ms) | **5.4–14.8× faster** |
| Activity chunk React Profiler | 16.48 ms/chunk | 0.88–2.77 ms/chunk | **5.9–18.7× faster** |
| Text chunk median (min–max) | 3.85 ms (2.30–8.90 ms) | 1.47–2.62 ms (1.27–7.25 ms) | **1.5–2.6× faster** |
| Text chunk React Profiler | 2.58 ms/chunk | 1.02–2.88 ms/chunk | **up to 2.5× faster** |
| Total 70-chunk benchmark duration | 1,716 ms | 429–481 ms | **3.6–4.0× faster** |

## Re-run

Default CI work-count guards:

```sh
npx vitest run tests/perf/transcriptStreamingWork.perf.test.tsx --maxWorkers=1
```

Opt-in wall-clock benchmark:

```powershell
$env:SOTTO_PERF_BENCH = '1'; npx vitest run tests/perf/transcriptStreamingWork.perf.test.tsx --maxWorkers=1 --disable-console-intercept
```
