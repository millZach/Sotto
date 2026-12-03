# Making the iPhone app and paired-host phone bridge faster - December 2, 2026

This note records the measurements from a four-layer speed pass across the iPhone app and its paired-host socket bridge, with no wire-protocol changes, no new dependencies and no visible change to the app:

1. **`SottoCore`** (`apps/ios/Sources/SottoCore/**`): pure-UTF8 ISO-8601 date parsing (`Stamp.date`), zero-allocation and streaming-incremental Markdown parsing (`Markdown.blocks`, `Markdown.cachedBlocks`, `MarkdownInline.attributed()`), non-blocking `RecentCache`, single-pass `ThreadTimeline.items`, in-place `ThreadDetail.apply(_:)`, single-decode model catalog replies (`Wire.readReply(_:as:reusing:)`), fast non-catalog frame routing, cached link scanning (`WebLinks.find`) and O(1) lookup tables across threads, agents, focus search and follow-ups.
2. **iPhone state and connection** (`apps/ios/Sotto/{AppModel,HostConnection,WatcherState,PhotoPipeline,KeychainStore,SottoApp}.swift`): scoped stores (`DraftPresenceStore`, `DetailMetaStore`, `WatcherMetaStore`) keeping unchanged chrome and background tabs at zero redraws during streaming and typing, `Live.equals` skipping the 753-model array scan when `modelsRevision` matches, `WatcherStore` keeping `observedAt` without publishing on `observedAt`-only pushes, O(1) cached `Listed` indexes (with generation-scoped `modelsByHost`), attributes-first Keychain account discovery (`kSecReturnAttributes` + `kSecMatchLimitAll`) followed by `kSecReturnData` + `kSecMatchLimitOne` only for existing needed accounts, single-decode photo thumbnails, off-MainActor WebSocket reading, non-blocking cross-host thread switching, skipping the redundant post-command `shell` read and preferring the last reached Tailscale Serve port on reconnect. Open-thread detail retention stays at the single open thread's copy (`held`) per [ADR-0033](../adr/0033-the-desktop-lets-paired-phones-reach-its-threads.md).
3. **iPhone views** (`apps/ios/Sotto/*Views.swift`, `Design.swift`): pre-resolved theme swatches and cached font tables, `Equatable` prefix/tail splitting in `Conversation` and `WatcherConversationPane` (keyed by `DetailStore.structuralRevision` and keeping the eager `VStack` so long threads never open blank), keystroke-isolated reply and Watcher docks, scroll-fade boxes outside `@State`, `DetailMetaStore`/`WatcherMetaStore` subscriptions in chrome and background cards, shared `StreamScrollCoalescer` for streaming scroll-to-bottom, and `LazyVStack` on the top-anchored Settled shelf and long pull request file/check lists.
4. **Paired-host phone bridge** (`src/host/socketServer.ts`, `src/host/socketFrames.ts`, `src/host/fileUploads.ts`): building on `origin/main`'s `PHONE_UNREAD_SHELL_PARTS` (#2392), `kept-parts` (#2393), `changed-thread-records` (#996) and `usage` omission (#2754), omitting remaining desktop-only optional fields on `host`, `providers`, `threads` and `worktree` for phones that identify via `activity-summaries` (while preserving every field `origin/main`'s iOS and Android clients decode, including `updatedAt`, `reasoningEffort`, `runtimeMode`, `providerMode`, `fastMode` and `unconfirmedSettings`), per-thread `WeakMap` caching and pre-serialization `sameShellForPush` checks on 20 Hz streaming publishes, eliding command-output-only `detail-delta` pushes for `activity-summaries` peers with sequential folded-delta tracking (ADR-0025:300) and contiguous `baseRevision` remapping, tightening `command()` to one admission `service.shell()` read (`tests/fixtures/copySites.json`: 10 to 7), single-buffer uncompressed WebSocket text framing with `Uint32Array` XOR masking/unmasking and reused `TextDecoder`, and incremental SHA-256 hashing on in-memory chunked file uploads. Two protocol rules stay unchanged per ADR-0025: `permessage-deflate` remains off for phones unless `compressPhones` is enabled, and `shellSent` still resets after a `command` reply (October 18 amendment).

## What was measured on forge

All local timings below were collected on `forge` (Linux x86_64, `swift` 6.4.2, `node` v26.12.0, single-worker `--maxWorkers=1`). Swift core and state hot paths were compiled with `swiftc -swift-version 5 -O -wmo` against a scratch Linux shim for Darwin-only Foundation helpers; the host bridge was measured directly over loopback sockets with Vitest.

### 1. Paired-host phone bridge (`tests/perf/phoneBridge.perf.test.ts`)

Owner-scale synthetic host: 300 threads, 12 projects, 753 models, 30 skill catalogs, 15 desktop drafts, 120 Watcher messages, 30 watched threads and a 400-activity open thread. Transfer seconds are computed at the 370 KB/s tailnet rate measured in [the remote thread open note](2026-10-18-remote-thread-open-bytes.md).

| Hot path | Before | After | Change |
| --- | ---: | ---: | ---: |
| Repeat phone `shell` push / `command` reply (minimal fixture without worktree paths/usage) | 431,263 B (1.17 s) | 220,586 B (0.60 s) | -48.9% (1.96× smaller) |
| Phone vs desktop repeat `shell` in `phoneBridge.perf.test.ts` (full worktree/usage/PR metadata) | 759,728 B (desktop) | 194,054 B (phone) | -74.5% (3.91× smaller) |
| Incremental forge-scale phone push (`hostPushSizeBudget.perf.test.ts`, with `kept-parts` + `changed-thread-records`) | 1,477 B | 1,256 B | -15.0% further reduction |
| Phone `hello` frame (minimal fixture, includes 685 KB catalog) | 1,117,247 B | 906,570 B | -210.7 KB (-18.9%) |
| `hello` exclusions / `mayAnswer` lookups | 301 / 3 | 1 / 1 | 301× / 3× fewer |
| 20 Hz no-op streaming publish CPU (leading-edge median) | 1.823 ms (301 exclusions, 2 `mayAnswer`) | 0.29–0.68 ms (1 exclusion, 1 `mayAnswer`) | 2.7–6.2× faster |
| Desktop draft edit (`threadDrafts`) / thread usage churn | 1 full 431 KB phone shell | 0 phone shells (0 B) | 100% eliminated |
| Command-output-only `detail-delta`s (`activity-summaries`) | 10 / 10 pushed (3,373 B) | 0 pure output-only deltas pushed | 100% eliminated |
| `select-thread` command (`shell()` / `mayAnswer` / ms) | 3 / 3 / 5.12 ms | 1 / 1 / 3.41–3.49 ms | 3× fewer reads, 1.5× faster |
| `SocketFrames` 5.5 MB masked frame receive (median) | 12.14 ms | 4.62 ms | 2.6× faster |
| `SocketFrames` 2 MB preview send framing (median) | 1.27 ms | 0.55 ms | 2.3× faster |
| 2 MB `preview` local RTT | 12.41 ms | 7.43–8.69 ms | 1.4–1.7× faster |

### 2. `SottoCore` (`apps/ios/Sources/SottoCore/**`)

Medians of 7 runs after 2 warm-ups, compiled with `swiftc -swift-version 5 -O -wmo` on `forge`:

| Hot path (owner-scale input) | Before | After | Speedup |
| --- | ---: | ---: | ---: |
| `Stamp.date` (10,000 ISO-8601 parses) | 377.36 ms | 0.21 ms | 1,797× |
| `ThreadGroups.merged` (500 threads, 2 hosts) | 30.89 ms | 0.20 ms | 154× |
| `FocusThreads.init` (500 threads, no query) | 31.04 ms | 0.49 ms | 63× |
| `FocusThreads.init` (500 threads, with query) | 31.62 ms | 1.01 ms | 31× |
| `ThreadTimeline.items` (100 msgs + 100 activities, ×50) | 278.65 ms | 1.80 ms | 155× |
| `StepRun.seconds` + `StepRun.live` (20 steps, ×100) | 57.90 ms | 0.41 ms | 141× |
| `Markdown.blocks` (7.8 KB rich doc, ×50) | 77.77 ms | 11.55 ms | 6.7× |
| `Markdown.cachedBlocks` (200 streaming chunks → 7.8 KB) | 161.50 ms | 3.17 ms | 51× |
| `ThreadDetail.apply` in-place (500 chunks → 42 KB) | 1.78 ms (`applying`) | 0.020 ms (`apply`) | 89× |
| `ThreadWatch.observe` (500 threads, ×50) | 3.07 ms | 2.05 ms | 1.5× |
| `Wire.readFrame` non-catalog reply (32 KB detail, ×20) | ~1.2 ms+ | 0.26 ms | ~5× |
| `Wire` hello + 753 models (`readFrame` + `readReply(reusing:)`, ×5) | 15.34 ms | 10.67 ms | 1.44× |

### 3. iPhone state and connection (`apps/ios/Sotto/{AppModel,HostConnection,WatcherState,KeychainStore,PhotoPipeline}.swift`)

Compiled with `swiftc -swift-version 5 -O` on `forge` (owner scale: 500 threads, 753 models, 120 Watcher messages, 40 watched threads, 150 receipts):

| Hot path | Before | After | Change |
| --- | ---: | ---: | ---: |
| 50× unchanged 753-model + 500-thread shell pushes (ticking `observedAt`) | 11.228 ms + 50 `WatcherStore` redraws | 3.474 ms + 0 publishes | 3.2× faster, 0 redraws |
| 1,000× `AppModel.thread(_:)` lookups (500 threads) | 6.391 ms | 0.180 ms | 35.6× |
| 1,000× `AppModel.watcherModel(_:)` lookups (753 models) | 4.642 ms | 1.038 ms | 4.5× |
| 100× `WatcherSummary(page)` (40 watched + 40 standing) | 9.735 ms | 1.932 ms | 5.0× |
| 50× `WatcherConversation.items` (120 msgs, 50 receipt groups, 20 ownChanges) | 1.544 ms | 0.002 ms (cached) | 704× |
| 200× streaming deltas | 200× `DetailMeta` & `WorkingCard` redraws | 0 `AppModel` / `DetailMetaStore` publishes | 100% eliminated |
| 36-char typing burst | 36× dock/button redraws | 1 `DraftPresenceStore` publish, 0 `AppModel` publishes | 36× fewer redraws |
| Cold-launch Keychain load (absent optional keys) | Unconditional per-account `SecItemCopyMatching` (`4 + K`) | 1 attributes-only discovery (`kSecMatchLimitAll`), then `kSecReturnData` + `kSecMatchLimitOne` only for existing needed keys | Skips all absent accounts |
| Command dispatch (`send`, `answer`, etc.) | 1 extra full `shell` RPC | 0 redundant `shell` RPCs | -1 full RTT + decode |

### 4. iPhone SwiftUI views (`apps/ios/Sotto/*Views.swift`, `Design.swift`)

SwiftUI layout, Metal rasterization, `XCTApplicationLaunchMetric`, `XCTOSSignpostMetric.scrollingAndDecelerationMetric` and `XCTCPUMetric` numbers cannot run on Linux. On `forge`, all modified Swift files passed `swiftc -swift-version 5 -parse` and `node apps/ios/Scripts/check-strings.mjs` (1,150 keys across 30 languages), and every `Equatable` view and `@EnvironmentObject` injection was verified against `SottoApp.swift`. Four opt-in journeys (`testLaunchPerformance`, `testScrollingCPUOnThreads`, `testTypingCPUInWatcher`, `testStreamingCPUOnWatcher`) were added beside the eleven existing `XCTCPUMetric` journeys in `apps/ios/Tests/SottoUITests/FocusJourneyTests.swift`, bringing the opt-in total to 15.

## What runs in GitHub Actions macOS CI vs opt-in local macOS runs

Linux cannot build the iOS UIKit/SwiftUI target, `CryptoKit`/`UniformTypeIdentifiers` in `Files.swift`, or the iOS Simulator UI test runner.

**Default GitHub Actions macOS CI (`Native iOS client (macOS)`)** runs on every pull request touching `apps/ios/` or `src/shared/hostProtocol.ts`:

- `sh apps/ios/Scripts/verify.sh` — full `swift test` (`SottoCoreTests`, `SottoAppModelTests`, `SottoConnectionTests`) and unsigned iOS Simulator `xcodebuild`.
- `sh apps/ios/Scripts/verify-ui.sh` — functional `FocusJourneyTests` on iPhone SE (3rd generation) and iPhone 16 Pro Max (without `TEST_RUNNER_SOTTO_IOS_PERF=1`, so the 15 perf journeys skip in default CI).

**Opt-in macOS performance runs** (run by hand on a Mac or an explicit perf workflow):

- `TEST_RUNNER_SOTTO_IOS_PERF=1 sh apps/ios/Scripts/verify-ui.sh` — all 15 opt-in journeys in `FocusJourneyTests` (launch, scrolling, typing, idle and streaming, including the `--ui-publish-everything` A/B baseline comparisons from [the publishing note](2026-10-06-iphone-publishing.md)).

## Re-run

Paired-host phone bridge structural guards and opt-in timings:

```sh
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/phoneBridge.perf.test.ts --maxWorkers=1 --disable-console-intercept
```

Paired-host regression tests and copy-site gate:

```sh
npx vitest run tests/unit/host/socketFrames.test.ts tests/unit/host/fileUploads.test.ts tests/integration/socketPhoneStreaming.test.ts tests/unit/main/copySites.test.ts --maxWorkers=1
```

iPhone Swift package tests, simulator build and opt-in perf journeys (on macOS):

```sh
SOTTO_PERF_ASSERT=1 sh apps/ios/Scripts/verify.sh
TEST_RUNNER_SOTTO_IOS_PERF=1 sh apps/ios/Scripts/verify-ui.sh
```

String catalog check (runs anywhere with Node):

```sh
node apps/ios/Scripts/check-strings.mjs
```
