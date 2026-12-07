# Show the main window before the widget - December 6, 2026

Part of #995 (its fourth change, "Show the main window without waiting for the widget"). Previously,
`NativeRuntimeController.startOnce()` awaited `windows.createWindows(...)` (which created and loaded both the main
window and the floating dictation widget sequentially) and Linux's `dictationCommands.start()` before calling
`windows.showMain()`. As recorded in `docs/perf/2026-11-10-startup-marks.md`, the main window sat loaded and invisible
while the widget window was constructed and loaded.

## What changed

- **Show the main window once its page loads (`src/main/app/bootstrap.ts`).** `NativeRuntimeWindowService` now splits
  `createMainWindow()` and `createWidgetWindow()` instead of bundling both behind `createWindows()`. `startOnce()`
  creates and loads the main window, starts Linux's `dictationCommands` socket so Omarchy dictation shortcuts work as
  soon as the window is visible (ADR-0086), immediately calls `showMain()` when `startMinimized` is off, and only then
  creates the floating widget window (re-checking the live `dictationOn()` gate before both creation and reveal per
  ADR-0107), shows the resting widget sliver and seeds its idle state.
- **Keep startup dictation safe (`src/main/app/nativeDictationLifecycle.ts`, `src/main/index.ts`).** Because the main
  window is now visible and interactive while the widget finishes loading, `NativeDictationLifecycle.publishIdle()` skips
  cold-launch idle seeding if a dictation session has already started, so a hotkey press during startup cannot be
  overwritten by the late idle seed (#995 "Must not change").
- **Startup marks order (`src/main/performance/startupMarks.ts`).** `STARTUP_MARKS` now places `main-window-shown`
  immediately after `main-window-loaded` and ahead of `widget-created` and `widget-loaded`.
- **Deterministic CI guards (`tests/unit/main/app/nativeRuntime.test.ts`, `tests/unit/main/startupMarks.test.ts`,
  `tests/unit/main/nativeDictationLifecycle.test.ts`).** Unit tests pin the exact call ordering (`createMainWindow` →
  `dictationCommands` → `showMain` → `createWidgetWindow` → `showWidget` → `publishIdleWidgetState`), assert zero
  widget `BrowserWindow`s exist when `main.show()` runs on a real `WindowManager`, verify `startMinimized`,
  dictation-off (including disabling dictation mid-launch while the widget loads) and mid-widget disposal containment,
  and verify `publishIdle()` leaves an active recording intact.

## Paired launch measurement on Windows

`tests/e2e/launch-time.spec.ts` on the Windows development laptop (`win32`, Node 24.22.1), empty profile, 7 launches
after one warm-up each, built and run back-to-back on `origin/main` (`22d998634`) vs this branch (`perf/show-main-before-widget`).
Numbers are medians (min to max) in milliseconds; `mark:` rows are milliseconds since main's clock started.

| Metric | Before (`22d998634`) | After | After / before |
|---|---:|---:|---:|
| `askedToWindowMs` | 1,342 (1,088 to 1,425) | 1,155 (1,051 to 1,214) | 0.86 |
| `askedToPageStartMs` | 1,004.8 (752.5 to 1,039.6) | 848.2 (709.3 to 900.6) | 0.84 |
| `pageStartToDomMs` | 335.3 (310.8 to 411.5) | 312.1 (291.0 to 339.8) | 0.93 |
| **`pageStartToFirstPaintMs`** | **572 (528 to 644)** | **408 (388 to 456)** | **0.71 (-164 ms)** |
| **`askedToFirstPaintMs`** | **1,576.8 (1,316.5 to 1,657.2)** | **1,251.3 (1,165.3 to 1,308.6)** | **0.79 (-325.5 ms)** |
| `mark:main-window-loaded` | 1,240.6 (1,037.4 to 1,373.5) | 1,103.6 (998.6 to 1,164.9) | 0.89 |
| **`mark:main-window-shown`** | **1,450.3 (1,243.8 to 1,581.7)** | **1,108.4 (1,004.5 to 1,168.7)** | **0.76 (-341.9 ms)** |
| **`main-window-loaded` → `main-window-shown` gap** | **+209.7 ms** | **+4.8 ms** | **0.02 (-204.9 ms)** |
| `mark:widget-created` | 1,250.3 (1,046.3 to 1,382.4) | 1,118.1 (1,016.3 to 1,177.8) | 0.89 |
| `mark:widget-loaded` | 1,444.8 (1,238.4 to 1,577.0) | 1,321.2 (1,228.7 to 1,379.3) | 0.91 |
| `mark:launch-finished` | 1,450.7 (1,243.8 to 1,581.9) | 1,321.2 (1,228.7 to 1,379.4) | 0.91 |
| `allMemoryMb` at rest (5 processes, 2 renderers) | 764.5 (760.6 to 770.6) | 765.6 (763.6 to 769.6) | 1.00 |

The structural step this change targets — the wait between `main-window-loaded` and `main-window-shown` — dropped from
**209.7 ms** to **4.8 ms** (-97.7%), and `pageStartToFirstPaintMs` dropped from **572 ms** (528–644) to **408 ms**
(388–456) with non-overlapping ranges across all 7 launches. Resting process count and memory are unchanged.

These numbers are local paired developer-laptop measurements on Windows (empty profile, warm disk cache); no macOS
machine is available locally. Unpackaged built-app comparisons (`npm run build` launching `out/main/index.js` through
Playwright) on hosted Windows and macOS runners can be run via `.github/workflows/launch-time.yml`.

## Re-run

```powershell
npm run build
$env:SOTTO_PERF_BENCH = '1'; $env:SOTTO_LAUNCH_RUNS = '7'
npx playwright test tests/e2e/launch-time.spec.ts
npx vitest run tests/unit/main/startupMarks.test.ts tests/unit/main/app/nativeRuntime.test.ts tests/unit/main/nativeDictationLifecycle.test.ts --maxWorkers=2
```
