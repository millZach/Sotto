# Lazy-import the desktop engine in Electron main - December 6, 2026

Follow-up to ADR-0210 (`out-of-process-engine`) and #995. Previously, `src/main/index.ts` statically imported
`createDesktopEngine` from `./engine/createDesktopEngine`, along with `phonesCompressed` from `./phones/phoneAccess`
(which pulls in `src/host/socketServer.ts`) and `chooseProjectDirectoryInElectron` from `./agents/ipc` (which pulls in
`src/main/agents/ipcCore.ts`). Rollup therefore merged the entire desktop engine graph into `out/main/chunks/transport-*.js`
(9.36 MB), forcing Electron's main process to read, parse and evaluate 11.01 MB of JavaScript before `app.whenReady()`
even on Owl (`out-of-process-engine`), where `engineProcess.js` parses and evaluates the same engine code a second time
in its child process.

## What changed

- **Dynamic import for the in-process branch (`src/main/index.ts`).** Removed the top-level static import of
  `createDesktopEngine` and replaced it with `await import('./engine/createDesktopEngine')` inside the
  `!owlFeatures['out-of-process-engine']` branch of `createRuntime()`.
- **Shell-only leaf helpers (`src/main/phones/phoneCompression.ts`, `src/main/agents/projectDirectoryDialog.ts`).**
  Extracted the 1-line `phonesCompressed()` env helper (re-exported from `src/main/phones/phoneAccess.ts`) and the
  Electron folder picker `chooseProjectDirectoryInElectron()` (re-exported from `src/main/agents/ipc.ts`) so
  `src/main/index.ts` does not transitively import `socketServer.ts` or `ipcCore.ts`.
- **Deterministic CI boundary guards (`tests/unit/main/engine/engineBoundary.test.ts`, `tests/e2e/engine-lazy-load.spec.ts`).**
  Uses TypeScript's parser (`ts.createSourceFile`) to walk the transitive static value-import graph of `src/main/index.ts`
  (including side-effect imports and `require()`) and assert that `createDesktopEngine.ts`, `control.ts`, `watcher.ts`,
  `ipcCore.ts`, `desktopHostRouter.ts`, `desktopHosts.ts`, `phoneAccess.ts`, `socketServer.ts`, and everything under
  `src/main/agents/providers/` are unreachable statically, while verifying that the sole dynamic
  `import('./engine/createDesktopEngine')` sits inside the in-process branch of `owlFeatures['out-of-process-engine']`.
  `tests/e2e/engine-lazy-load.spec.ts` launches the built app in both modes and asserts the `createDesktopEngine` chunk
  is absent from Electron main's module cache when `out-of-process-engine=1` and present in-process.

## Bundle size (`npm run build`, `out/main/`)

Static JavaScript loaded by `out/main/index.js` at cold start (measured across `index.js` and its transitive static
`require()` chunk closure, excluding dynamic `import()` chunks):

| | Before (`70470ba28`) | After (`perf/lazy-import-desktop-engine`) | Change |
|---|---:|---:|---:|
| `out/main/index.js` | 1,613,328 B | 1,613,461 B | +133 B |
| `out/main/chunks/transport-*.js` | 9,364,870 B | 1,596,168 B | -7,768,702 B (-83.0%) |
| Small shared chunks (`dictationRuntime`, `mainHangWatch`, `audio`) | 35,503 B | 35,503 B | unchanged |
| **Total static JS evaluated by Electron main** | **11,013,701 B (11.01 MB)** | **3,245,132 B (3.25 MB)** | **-7,768,569 B (-70.5%)** |
| Lazy chunk `out/main/chunks/createDesktopEngine-*.js` | (merged in `transport`) | 7,860,674 B (7.86 MB) | Loaded only by `engineProcess.js` on Owl, or lazily in-process |

## Paired launch measurements on Windows

`tests/e2e/launch-time.spec.ts` on the Windows development laptop (`win32`, Node 24.22.1), empty profile, built and run
back-to-back on `origin/main` (`70470ba28`) vs `perf/lazy-import-desktop-engine`. Numbers are medians (min to max) after
one warm-up launch; `mark:` rows are milliseconds since main's clock started.

### Owl mode (`SOTTO_OWL_FEATURES=out-of-process-engine=1`, 7 launches each)

| Metric | Before (`70470ba28`) | After | After / before |
|---|---:|---:|---:|
| **`mark:main-bundle-evaluated`** | **436.1 ms** (425.5–510.4) | **300.3 ms** (278.4–324.3) | **0.69 (-135.8 ms)** |
| **`mark:app-ready`** | **487.2 ms** (480.1–565.6) | **353.4 ms** (332.5–377.1) | **0.73 (-133.8 ms)** |
| `mark:runtime-created` | 1,255.5 ms (1,174.0–1,390.4) | 1,134.3 ms (982.7–1,667.0) | 0.90 (-121.2 ms) |
| `askedToPageStartMs` | 1,393.1 ms (1,261.8–1,485.6) | 1,215.5 ms (1,126.0–1,757.6) | 0.87 (-177.6 ms) |
| `askedToFirstPaintMs` | 1,922.0 ms (1,733.8–2,025.6) | 1,775.4 ms (1,602.5–2,321.6) | 0.92 (-146.6 ms) |
| **`mainMemoryMb` at rest** | **208.3 MB** (205.4–209.4) | **175.0 MB** (174.1–177.1) | **0.84 (-33.3 MB)** |
| **`allMemoryMb` at rest (5 processes)** | **730.5 MB** (725.1–740.3) | **693.1 MB** (689.4–695.8) | **0.95 (-37.4 MB)** |

### In-process default (stable path, `SOTTO_OWL_FEATURES` unset, 5 launches each)

| Metric | Before (`70470ba28`) | After | After / before |
|---|---:|---:|---:|
| **`mark:main-bundle-evaluated`** | **418.1 ms** (368.5–554.4) | **313.6 ms** (254.5–329.5) | **0.75 (-104.5 ms)** |
| **`mark:app-ready`** | **469.9 ms** (411.8–612.0) | **373.7 ms** (307.8–394.4) | **0.80 (-96.2 ms)** |
| `mark:runtime-created` | 947.5 ms (799.1–1,290.4) | 818.1 ms (786.6–1,017.1) | 0.86 (-129.4 ms) |
| `askedToFirstPaintMs` | 1,538.2 ms (1,390.6–1,906.8) | 1,372.3 ms (1,332.5–1,692.2) | 0.89 (-165.9 ms) |
| `allMemoryMb` at rest (5 processes) | 765.7 MB (760.2–774.3) | 765.2 MB (761.9–778.5) | 1.00 |

On Owl (`out-of-process-engine=1`), `main-bundle-evaluated` dropped by **135.8 ms** (-31.1%), `mainMemoryMb` dropped by
**33.3 MB** (-16.0%), and `allMemoryMb` dropped by **37.4 MB** (-5.1%) with non-overlapping ranges across all 7 launches.
In-process launches saw no regression and reached `app-ready` ~96 ms sooner because the engine module loads after
Electron finishes initializing.

These numbers are local paired developer-laptop measurements on Windows (empty profile, warm disk cache); unpackaged
built-app comparisons on hosted Windows and macOS runners can be run via `.github/workflows/launch-time.yml`.

## Re-run

```powershell
npm run build
$env:SOTTO_OWL_FEATURES = 'out-of-process-engine=1'; $env:SOTTO_PERF_BENCH = '1'; $env:SOTTO_LAUNCH_RUNS = '7'
npx playwright test tests/e2e/launch-time.spec.ts
npx vitest run tests/unit/main/engine/engineBoundary.test.ts tests/unit/release/packaging.test.ts --maxWorkers=2
npx playwright test tests/e2e/engine-lazy-load.spec.ts
```
