# Trim and parallelize shell startup I/O in `createRuntime()` - December 6, 2026

Follow-up to #995 and ADR-0150. Previously, `createRuntime()` in `src/main/index.ts` ran shell startup I/O
serially before starting the desktop engine and performed several unnecessary reads, writes, and process spawns
on every launch:

- **Unconditional `settings.json` rewrite + 8–9 redundant reads:** `createRuntime()` read `settings.json` (with
  full Zod parsing) for `migrateDesktopKey()`, `plainSettings.save(await plainSettings.get())` (which also
  unconditionally wrote and `fsync()`ed `settings.json` on every launch, even on an empty or already-canonical
  profile), `migrateProjectWorkingCopyDefaults()`, `startupSettings`, `showWidgetWhenIdle`, `widgetPresentation`,
  `dockSettings`, and again inside `NativeRuntimeController.startOnce()`. The headless host (`src/host/index.ts`)
  repeated the same unconditional save.
- **Eager `agents.json` parse in `removeRetiredVoiceCache()`:** read and `JSON.parse()`d the full `agents.json`
  file before checking whether `models/onnx-community` even existed or held any retired `Supertonic-TTS-ONNX*`
  directories.
- **Blocking `reg.exe` spawn on every non-Glass Windows 11 launch:** `await readWindowsTransparency()` spawned
  `reg.exe` before creating `WindowManager` and starting the engine even when the saved theme was not Glass.
- **Serial startup I/O chain:** `installGuiPath()`, `removeRetiredVoiceCache()`, `removeLegacyTelemetryFiles()`,
  `history.initialize()`, `credentials.load()`, `cloudIphoneLedger.load()`, `loadHostIdentity()`,
  `widgetPlacementStore.get()`, `applyInterfaceLanguage()`, macOS Dock coverage, and Linux Omarchy resource
  discovery ran one after another before engine startup began.

## What changed

- **Single-pass conditional startup settings migration (`AtomicJsonStore.readWithRaw()`, `SettingsRepository.migrateStartup()`, `SecureSettings.redact()`):**
  Reads `settings.json` once, repairs any local-host-prefixed `projectThreadWorkingCopyDefaults`, and writes to disk
  only when an existing file actually changed (retired keys stripped or local project defaults migrated). Empty and
  already-canonical profiles perform **1 read and 0 writes**. `createRuntime()` reuses `startupSettings` for
  `showWidgetWhenIdle`, `widgetPresentation`, `dockSettings`, and `NativeRuntimeController` (`initialSettings`).
  `src/host/index.ts` shares `migrateStartup()`.
- **Fast-path `removeRetiredVoiceCache()` (`src/main/agents/retiredVoiceCache.ts`):**
  Checks `models/`, `models/onnx-community/`, and matching `Supertonic-TTS-ONNX*` directory entries first; reads
  `agents.json` only when a retired cache directory is actually present.
- **Deferred Windows `reg.exe` Transparency check for non-Glass launches (`src/main/index.ts`, ADR-0150):**
  When Glass is active at launch (`seeThroughAtStart() === true`), `readTransparencyEffects()` runs concurrently
  with engine startup and applies before `createMainWindow()` (zero flash). When another theme paints at launch,
  `reg.exe` is not spawned before first paint; it runs asynchronously in the background once `onMainWindowReady`
  fires (or immediately if Glass is selected before then) and on `nativeTheme.on('updated')`, guarded by a
  monotonic read ID.
- **Parallelized Wave 1 and engine-overlapped Wave 2 (`src/main/index.ts`):**
  Runs independent engine prerequisites concurrently in Wave 1, then overlaps shell-only startup I/O
  (`history.initialize()`, `cloudIphoneLedger.load()`, `widgetPlacementStore.get()`, macOS Dock coverage,
  Linux Omarchy resources, `applyInterfaceLanguage()`, and Glass transparency when active) with
  `startOutOfProcessEngine()` / `createDesktopEngine()` in Wave 2.
- **Deterministic CI I/O guard (`tests/unit/main/shellStartupIo.test.ts`):**
  Asserts zero disk writes for missing or canonical `settings.json`, single-write retired-key stripping with held
  Owl settings preserved, zero `agents.json` reads when no retired Supertonic cache exists, zero redundant
  `settings.get()` calls in `NativeRuntimeController.start()`, and AST-verified startup boundaries in
  `createRuntime()` and `src/host/index.ts`.

## Startup I/O work per clean launch (Windows 11, non-Glass)

| Startup operation | Before (`a1e3e9cf4`) | After (`perf/shell-startup-io`) |
|---|---:|---:|
| `settings.json` disk reads + Zod parses | 8–9 | **1** |
| `settings.json` atomic `fsync()` writes | 1 (unconditional) | **0** |
| `agents.json` read + `JSON.parse()` in `removeRetiredVoiceCache` | 1 (even with no cache) | **0** |
| Blocking `reg.exe` spawns before `main-window-shown` | 1 (~28 ms) | **0** |

Isolated component costs on the Windows development laptop (`win32`, 10 timed iterations after 1 warm-up):

| Operation | Median (min–max) |
|---|---:|
| `reg.exe` `EnableTransparency` query | 27.75 ms (25.88–38.81) |
| Read + `JSON.parse` 4 MB `agents.json` | 8.26 ms (7.07–9.47) |
| Fast-path `lstat` missing `models/onnx-community` | 0.11 ms (0.07–0.48) |
| Atomic `fsync()` + rename write of `settings.json` | 2.42 ms (2.09–3.01) |
| 7 redundant `settings.json` reads + parses | 1.37 ms (0.99–1.88) |

## Paired launch measurements on Windows

`tests/e2e/launch-time.spec.ts` on the Windows development laptop (`win32`, Node 24.22.1), empty profile, built and
run back-to-back on `origin/main` (`a1e3e9cf4`) vs `perf/shell-startup-io`. Numbers are medians (min to max) after
one warm-up launch; `mark:` rows are milliseconds since main's clock started.

### Owl mode (`SOTTO_OWL_FEATURES=out-of-process-engine=1`, 7 launches each)

| Metric | Before (`a1e3e9cf4`) | After | After / before |
|---|---:|---:|---:|
| `mark:app-ready` | 339.2 ms (310.6–380.7) | 327.1 ms (279.4–353.7) | 0.96 (-12.1 ms) |
| **`mark:runtime-created`** | **989.6 ms** (859.5–1,229.7) | **873.0 ms** (820.9–1,308.8) | **0.88 (-116.6 ms)** |
| **`createRuntime()` (`runtime-created - app-ready`)** | **650.4 ms** | **545.9 ms** | **0.84 (-104.5 ms)** |
| **`askedToPageStartMs`** | **1,065.6 ms** (937.0–1,375.8) | **952.7 ms** (894.7–1,384.3) | **0.89 (-112.9 ms)** |
| `mark:main-window-shown` | 1,354.5 ms (1,208.7–1,692.0) | 1,265.1 ms (1,147.2–1,719.2) | 0.93 (-89.4 ms) |
| `askedToFirstPaintMs` | 1,501.6 ms (1,353.0–1,887.8) | 1,420.7 ms (1,286.7–1,868.3) | 0.95 (-80.9 ms) |
| `mark:launch-finished` | 1,577.5 ms (1,421.2–1,915.4) | 1,493.8 ms (1,358.4–1,966.5) | 0.95 (-83.7 ms) |

### In-process default (stable path, `SOTTO_OWL_FEATURES` unset, 5 launches each)

| Metric | Before (`a1e3e9cf4`) | After | After / before |
|---|---:|---:|---:|
| `mark:app-ready` | 352.5 ms (294.2–402.3) | 319.4 ms (262.2–352.1) | 0.91 (-33.1 ms) |
| **`mark:runtime-created`** | **885.7 ms** (707.6–1,319.8) | **648.1 ms** (599.5–711.7) | **0.73 (-237.6 ms)** |
| **`createRuntime()` (`runtime-created - app-ready`)** | **533.2 ms** | **328.7 ms** | **0.62 (-204.5 ms)** |
| **`askedToPageStartMs`** | **1,008.3 ms** (782.0–1,410.6) | **720.2 ms** (670.0–788.8) | **0.71 (-288.1 ms)** |
| **`mark:main-window-shown`** | **1,314.3 ms** (1,075.0–1,813.4) | **1,024.4 ms** (991.1–1,078.1) | **0.78 (-289.9 ms)** |
| **`askedToFirstPaintMs`** | **1,518.3 ms** (1,234.0–1,990.6) | **1,178.3 ms** (1,126.7–1,230.0) | **0.78 (-340.0 ms)** |
| `mark:launch-finished` | 1,541.4 ms (1,288.4–2,058.3) | 1,268.4 ms (1,224.8–1,303.9) | 0.82 (-273.0 ms) |

These numbers are local paired developer-laptop measurements on Windows (empty profile, warm disk cache); returning
profiles with multi-megabyte `agents.json` files also avoid the ~8+ ms `agents.json` read/parse in
`removeRetiredVoiceCache()`. Unpackaged built-app comparisons on hosted Windows and macOS runners can be run via
`.github/workflows/launch-time.yml`.

## Re-run

```powershell
npm run build
$env:SOTTO_OWL_FEATURES = 'out-of-process-engine=1'; $env:SOTTO_PERF_BENCH = '1'; $env:SOTTO_LAUNCH_RUNS = '7'
npx playwright test tests/e2e/launch-time.spec.ts
npx vitest run tests/unit/main/shellStartupIo.test.ts tests/unit/main/settingsRepository.test.ts tests/unit/main/retiredVoiceCache.test.ts tests/unit/main/glassWindow.test.ts tests/unit/main/hostQuitDrain.test.ts --maxWorkers=2
```
