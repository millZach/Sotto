# Stop thread switches and streaming from re-rendering the whole sidebar - December 5, 2026

Clicking another thread in the sidebar previously rebuilt the shared `PaneActions` object (`currentThreadId`, `listedThreadId`, `openThreadIds`) passed to every project folder, status group, shelf and `ThreadNavRow`, busting `React.memo` across every visible row. Five other per-render costs compounded on every switch or streaming update:

1. **Full-sidebar row re-renders on thread switch (`ThreadSidebar.tsx`, `threadMenu.tsx`).** Every switch re-rendered every open `ThreadNavRow` (500–1,000+ rows at owner scale) instead of only the two rows whose selection changed.
2. **Unconditional collapsed-rail build while expanded (`ThreadSidebar.tsx`).** `ThreadSidebar` computed `railRows`, `railPops`, `rowStatus()` for every open thread, grouped project trays with quadratic array spreads (`[...projects.get(key) ?? [], item]`), and constructed every `<RailTile>` element even while the sidebar stood expanded and `SidebarFrame` discarded `collapsedContent`.
3. **Unstable `onNewThread` and `swarmAngles` on streaming updates (`ThreadsView.tsx`, `ThreadSidebar.tsx`).** `createThreadIn` / `startNewThread` closed over `state` instead of `stateRef`, giving every `FolderView` a fresh `onNewThread` callback on every chunk; with `worker-swarms` enabled, `swarmAnglesByLead` also returned a fresh `Map` on every chunk.
4. **Duplicate `groupByStatus` sort and redundant `organizeWorkspace` (`ThreadSidebar.tsx`, `threadFacts.ts`).** `openOrder` sorted all open threads a second time after `statusGroups`, and `organizeWorkspace` depended on the entire `AgentState` (and Watcher-filtered wrapper arrays), re-running on same-project switches.
5. **First-update double render in `useWordCut` (`wordCut.ts`).** On mount, `useWordCut` unconditionally called `setCut(title)` inside `useLayoutEffect` even when `cut` already equalled `title`, causing React 19 to run every row twice on its first subsequent update.

## What changed

- **Scoped primitive selection props (`ThreadSidebar.tsx`, `threadMenu.tsx`, `RailTile.tsx`).** Split `RowPaneActions` (stable across switches) from per-group primitive selection props (`listedId`, `focusedId`, `openKey`, `swarmLeadId`, `swarmCurrentId`) computed from a single shared `OpenLookup` per render, skipped held settle gaps when matching open work so settled rows keep their selection, skipped snoozed/settled scans once open work already accounts for every tracked ID, and replaced the non-memo `<ListPlace>` wrapper component with a direct render helper. Memoised `OwlRailTile` / `PlainRailTile` with a per-row rail status cache (re-evaluating time-dependent scheduled restarts when due), and skipped rail computation altogether while the sidebar stands expanded.
- **Stable streaming boundaries (`ThreadsView.tsx`, `PageSidebar.tsx`, `workspaceOrganization.ts`, `threadSnooze.tsx`, `threadFacts.ts`, `ThreadSidebar.tsx`).** Shared `useWorkspaceOrganization` preserves the `threads` array reference when elements are identical (including across `withoutRoomWatcher` filtering), `useThreadSnoozes` preserves its `Map` reference when snooze entries are unchanged, `createThreadIn` / `startNewThread` read a `useLayoutEffect`-synced `stateRef`, `openOrder` reuses `statusGroups` when no rows are held or renaming, `swarmAngles` preserves lead array identity by thread reference without walking message histories, and `useWordCut` skips no-op `setCut` calls.

## Before and after

Measured on the Windows development laptop (Node `v24.14.1`, single-worker `--maxWorkers=1`) with `tests/perf/sidebarSwitchWork.perf.test.tsx`:

### Deterministic work counts (200 open threads across 10 projects, Owl `sidebar-rail`, `needs-you-queue`, `thread-delegation`, `worker-swarms` and `thread-snooze` on)

| Scenario | Metric | Before | After | Change |
| --- | --- | ---: | ---: | ---: |
| Status-group same-project switch | `ThreadNavRow` renders | 400 | 2 | **200× fewer** |
| Status-group same-project switch | `rowStatus` calls | 600 | 2 | **300× fewer** |
| Status-group same-project switch | `organizeWorkspace` calls | 1 | 0 | **100% eliminated** |
| Status-group cross-project switch | `ThreadNavRow` renders | 200 | 2 | **100× fewer** |
| Status-group cross-project switch | `rowStatus` calls | 400 | 2 | **200× fewer** |
| Status-group streaming chunk | `rowStatus` calls | 201 | 1 | **201× fewer** |
| Status-group streaming chunk | `groupByStatus` sorts | 2 | 1 | **2× fewer** |
| Expanded project-folder switch | `ThreadNavRow` renders | 400 | 2 | **200× fewer** |
| Expanded project-folder switch | `rowStatus` calls | 600 | 2 | **300× fewer** |
| Expanded project-folder streaming chunk | `rowStatus` calls | 201 | 1 | **201× fewer** |
| Collapsed Owl rail switch | `RailTile` renders | 200 | 2 | **100× fewer** |
| Collapsed Owl rail streaming chunk | `RailTile` renders | 200 | 1 | **200× fewer** |
| Streaming swarm angle chunk | Older angle `message.text` reads | O(messages) | 0 | **Zero deep walk** |

### Wall-clock switch timing (15 `flushSync` switches after 5 warm-ups, 500 open rows in status-group mode)

| Measurement | Before | After | Speedup |
| --- | ---: | ---: | ---: |
| Switch wall-clock median (min–max) | 293.24 ms (188.11–758.59 ms) | 23.74–39.52 ms (13.01–76.16 ms) | **7.4–12.4× faster** |
| React Profiler render per switch | 276.24 ms | 13.77–29.39 ms | **9.4–20.1× faster** |

## Re-run

Default CI work-count guards:

```sh
npx vitest run tests/perf/sidebarSwitchWork.perf.test.tsx --maxWorkers=1
```

Opt-in 500-row timing benchmark:

```powershell
$env:SOTTO_PERF_BENCH = '1'; npx vitest run tests/perf/sidebarSwitchWork.perf.test.tsx --maxWorkers=1 --disable-console-intercept
```
