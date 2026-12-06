/**
 * Preliminary Vitest collection filter for opt-in test files that skip every case in default CI and local runs
 * unless their opt-in prerequisites are set. Keeping them out of default collection avoids transforming, importing,
 * and booting worker environments for 113 files that execute zero assertions without credentials, benchmark flags,
 * data directories, or host tooling. Each rule mirrors the suite's top-level environment and platform gate.
 */

export interface OptInRule {
  readonly files: readonly string[]
  readonly enabled: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => boolean
}

const isOne = (value: string | undefined): boolean => value === '1'
const hasTrimmed = (value: string | undefined): boolean => Boolean(value?.trim())

/** Benchmark-only perf suites gated strictly on `SOTTO_PERF_BENCH=1` (excludes structural/mixed perf guards). */
export const OPT_IN_PERF_BENCH_FILES = [
  'tests/perf/agentSavedSerialize.perf.test.ts',
  'tests/perf/certifiedDetail.perf.test.ts',
  'tests/perf/certifiedDetailStreaming.perf.test.ts',
  'tests/perf/checkpointSend.perf.test.ts',
  'tests/perf/claudeFramer.perf.test.ts',
  'tests/perf/claudeSettings.perf.test.ts',
  'tests/perf/claudeStoredActivities.perf.test.ts',
  'tests/perf/claudeTranscriptPoll.perf.test.ts',
  'tests/perf/claudeTranscriptRead.perf.test.ts',
  'tests/perf/codexRolloutTail.perf.test.ts',
  'tests/perf/codexSendRead.perf.test.ts',
  'tests/perf/commandReceipt.perf.test.ts',
  'tests/perf/commandReply.perf.test.ts',
  'tests/perf/dataTransfer.perf.test.ts',
  'tests/perf/devinSendPath.perf.test.ts',
  'tests/perf/earlyStart.perf.test.ts',
  'tests/perf/firstWordsBridge.perf.test.ts',
  'tests/perf/gitOffSendPath.perf.test.ts',
  'tests/perf/gitStatusCadence.perf.test.ts',
  'tests/perf/grokChunkAppend.perf.test.ts',
  'tests/perf/loadWindow.perf.test.ts',
  'tests/perf/mainLoopMonitor.perf.test.ts',
  'tests/perf/nativeUsageWrites.perf.test.ts',
  'tests/perf/phoneShellParts.perf.test.ts',
  'tests/perf/phoneWireProbe.perf.test.ts',
  'tests/perf/previewSend.perf.test.ts',
  'tests/perf/screenshotResize.perf.test.ts',
  'tests/perf/screenshotTotal.perf.test.tsx',
  'tests/perf/selectThreadPersist.perf.test.ts',
  'tests/perf/sendReads.perf.test.ts',
  'tests/perf/sendToFirstWords.perf.test.ts',
  'tests/perf/sendWrites.perf.test.ts',
  'tests/perf/settingsPressToPaint.perf.test.tsx',
  'tests/perf/socketCatalogRevision.perf.test.ts',
  'tests/perf/storeReadsOffMain.perf.test.ts',
  'tests/perf/streamingCommits.perf.test.ts',
  'tests/perf/streamingMainCost.perf.test.ts',
  'tests/perf/threadCommandLanes.perf.test.tsx',
  'tests/perf/threadSettings.perf.test.ts',
  'tests/perf/threadSwitchComposer.perf.test.tsx',
  'tests/perf/threadSwitchSharing.perf.test.ts',
  'tests/perf/usageStreamWrites.perf.test.ts',
  'tests/perf/watcherObserveBenchmark.perf.test.ts',
  'tests/perf/watcherObservePass.perf.test.ts',
  'tests/perf/watcherProgressPush.perf.test.ts',
  'tests/perf/watcherRoomPipeline.perf.test.ts',
  'tests/perf/watcherRoomRemote.perf.test.ts',
  'tests/perf/watcherStatePush.perf.test.ts',
  'tests/perf/watcherWakePassWatches.perf.test.ts',
  'tests/perf/watcherWakeUpPass.perf.test.ts',
  'tests/perf/workspaceFlush.perf.test.ts',
] as const

/** Data-backed perf suites gated on `SOTTO_PERF_BENCH=1` and a non-blank `SOTTO_PERF_DATA` directory (`perfDataDirectory`). */
export const OPT_IN_PERF_DATA_FILES = [
  'tests/perf/longTranscript.perf.test.tsx',
  'tests/perf/preloadReplyParse.perf.test.ts',
  'tests/perf/shellCacheWrites.perf.test.tsx',
  'tests/perf/statePipeline.perf.test.ts',
  'tests/perf/threadSwitchRender.perf.test.tsx',
  'tests/perf/threadsRender.perf.test.tsx',
  'tests/perf/windowHistoryBytes.perf.test.ts',
] as const

/** Perf suites that run under either `SOTTO_PERF_BENCH=1` or `SOTTO_PERF_ASSERT=1`. */
export const OPT_IN_PERF_ASSERT_OR_BENCH_FILES = [
  'tests/perf/historySaveSync.perf.test.ts',
  'tests/perf/routerAndEngineIpc.perf.test.ts',
  'tests/perf/storedActivityRead.perf.test.ts',
  'tests/perf/usageStoreQuery.perf.test.ts',
] as const

export const OPT_IN_RULES: readonly OptInRule[] = [
  // Perf benchmarks
  { files: OPT_IN_PERF_BENCH_FILES, enabled: env => isOne(env.SOTTO_PERF_BENCH) },
  { files: OPT_IN_PERF_DATA_FILES, enabled: env => isOne(env.SOTTO_PERF_BENCH) && hasTrimmed(env.SOTTO_PERF_DATA) },
  { files: OPT_IN_PERF_ASSERT_OR_BENCH_FILES, enabled: env => isOne(env.SOTTO_PERF_BENCH) || isOne(env.SOTTO_PERF_ASSERT) },
  { files: ['tests/perf/codexRolloutRead.perf.test.ts'], enabled: env => isOne(env.SOTTO_PERF_BENCH) && Boolean(env.SOTTO_AUDIT_CODEX_HOME) },

  // Live provider & tool integration suites (each matched to its top-level enabling prerequisites)
  { files: ['tests/integration/antigravityLive.test.ts', 'tests/integration/antigravityParityLive.test.ts'], enabled: env => isOne(env.SOTTO_ANTIGRAVITY_LIVE) },
  { files: ['tests/integration/babysittingLive.test.ts'], enabled: env => isOne(env.SOTTO_GITHUB_LIVE) },
  { files: ['tests/integration/browserProvidersLive.test.ts'], enabled: env => isOne(env.SOTTO_BROWSER_LIVE) || isOne(env.SOTTO_BROWSER_TURN_LIVE) },
  {
    files: [
      'tests/integration/claudeBackgroundReportLive.test.ts',
      'tests/integration/claudeEarlyStartLive.test.ts',
      'tests/integration/claudeSettingsLive.test.ts',
      'tests/integration/claudeSteeringLive.test.ts',
    ],
    enabled: env => isOne(env.SOTTO_CLAUDE_LIVE),
  },
  { files: ['tests/integration/codexApprovalPolicyLive.test.ts'], enabled: env => isOne(env.SOTTO_CODEX_POLICY_LIVE) },
  {
    files: [
      'tests/integration/codexBackgroundWorkLive.test.ts',
      'tests/integration/codexSubagentRoleLive.test.ts',
      'tests/integration/codexThreadForkLive.test.ts',
    ],
    enabled: env => isOne(env.SOTTO_CODEX_LIVE),
  },
  { files: ['tests/integration/codexComputerUseLive.test.ts'], enabled: env => isOne(env.SOTTO_CODEX_COMPUTER_USE_LIVE) },
  { files: ['tests/integration/codexNewestTurnLive.test.ts'], enabled: env => isOne(env.SOTTO_CODEX_TURNS_LIVE) },
  { files: ['tests/integration/cursorLive.test.ts', 'tests/integration/watcherOnCursorLive.test.ts'], enabled: env => isOne(env.SOTTO_CURSOR_LIVE) },
  { files: ['tests/integration/deepseekLive.test.ts'], enabled: env => isOne(env.SOTTO_DEEPSEEK_LIVE) },
  {
    files: [
      'tests/integration/devinEffortLive.test.ts',
      'tests/integration/devinLive.test.ts',
      'tests/integration/devinThinkingLive.test.ts',
    ],
    enabled: env => isOne(env.SOTTO_DEVIN_LIVE),
  },
  { files: ['tests/integration/dynamicThreadInstructionsLive.test.ts'], enabled: env => isOne(env.SOTTO_CLAUDE_LIVE) || isOne(env.SOTTO_CODEX_LIVE) },
  { files: ['tests/integration/grokAdapterLive.test.ts'], enabled: env => isOne(env.SOTTO_GROK_LIVE) },
  { files: ['tests/integration/hermesLive.test.ts'], enabled: env => isOne(env.SOTTO_HERMES_LIVE) },
  { files: ['tests/integration/modelRouterLive.test.ts'], enabled: env => isOne(env.SOTTO_ROUTER_LIVE) && Boolean(env.SOTTO_ROUTER_BENCHMARK) },
  { files: ['tests/integration/museAdapterLive.test.ts', 'tests/integration/museThreadToolsLive.test.ts'], enabled: env => isOne(env.SOTTO_MUSE_LIVE) },
  { files: ['tests/integration/watcherOnMuseLive.test.ts'], enabled: env => isOne(env.SOTTO_MUSE_LIVE) && !env.CI },
  { files: ['tests/integration/nativeProviderCatalogsLive.test.ts'], enabled: env => isOne(env.SOTTO_PHASE3_CATALOG_LIVE) },
  { files: ['tests/integration/nativeProviderGrokLive.test.ts'], enabled: env => isOne(env.SOTTO_PHASE3_GROK_LIVE) },
  { files: ['tests/integration/opencodeHostLive.test.ts'], enabled: env => isOne(env.SOTTO_OPENCODE_LIVE) && Boolean(env.SOTTO_OPENCODE_EXECUTABLE) },
  { files: ['tests/integration/opencodeLive.test.ts', 'tests/integration/opencodeOwnServersLive.test.ts'], enabled: env => isOne(env.SOTTO_OPENCODE_LIVE) },
  { files: ['tests/integration/sglangEffortLive.test.ts'], enabled: env => Boolean(env.SOTTO_SGLANG_EFFORT_URL) },
  { files: ['tests/integration/sideWritingLive.test.ts'], enabled: env => isOne(env.SOTTO_SIDE_WRITING_LIVE) },
  {
    files: ['tests/integration/watcherOwnToolsLive.test.ts'],
    enabled: env => isOne(env.SOTTO_WATCHER_LIVE) && !env.CI && ['codex', 'claude', 'grok'].includes(env.SOTTO_WATCHER_PROVIDER ?? ''),
  },
  { files: ['tests/integration/watcherPairedHostsLive.test.ts'], enabled: env => isOne(env.SOTTO_WATCHER_PAIRED_LIVE) && !env.CI },
  { files: ['tests/integration/watcherThreadToolsLive.test.ts'], enabled: env => isOne(env.SOTTO_WATCHER_THREAD_TOOLS_LIVE) && !env.CI },

  // Opt-in native client verification suites (excludes CI-active threadWorktreesNative and workspaceNative)
  { files: ['tests/integration/claudeRollbackNative.test.ts'], enabled: env => isOne(env.SOTTO_PHASE4_CLAUDE_ROLLBACK_NATIVE) },
  { files: ['tests/integration/codexActivityNative.test.ts'], enabled: env => isOne(env.SOTTO_NATIVE_CODEX_ACTIVITY) },
  { files: ['tests/integration/codexConnectionNative.test.ts'], enabled: env => isOne(env.SOTTO_CODEX_CONNECTION_LIVE) },
  { files: ['tests/integration/codexRollbackNative.test.ts'], enabled: env => isOne(env.SOTTO_NATIVE_CODEX_REWIND) },
  { files: ['tests/integration/codexSettingsNative.test.ts'], enabled: env => isOne(env.SOTTO_CODEX_SETTINGS_LIVE) },
  { files: ['tests/integration/codexSkillsNative.test.ts'], enabled: env => isOne(env.SOTTO_VERIFY_CODEX_SKILLS) },
  { files: ['tests/integration/compactionNative.test.ts'], enabled: env => isOne(env.SOTTO_PHASE5_COMPACTION_NATIVE) },
  { files: ['tests/integration/subscriptionCodexNative.test.ts'], enabled: env => isOne(env.SOTTO_NATIVE_CODEX_CONTRACT) },

  // Opt-in host tooling & native paste smoke suites (preserves realSshd fail-closed guards on untrimmed SOTTO_REAL_SSHD_INSTALL)
  { files: ['tests/integration/pasteCommand.darwin.test.ts'], enabled: (env, platform) => platform === 'darwin' && isOne(env.SOTTO_NATIVE_PASTE_SMOKE) },
  {
    files: ['tests/integration/pasteCommand.windows.test.ts'],
    enabled: (env, platform) => platform === 'win32' && (isOne(env.SOTTO_NATIVE_PASTE_SMOKE) || isOne(env.SOTTO_BROWSER_PASTE_SMOKE)),
  },
  {
    files: ['tests/integration/realSshd.test.ts'],
    enabled: env => isOne(env.SOTTO_REAL_SSHD) || isOne(env.SOTTO_REAL_SSHD_REQUIRED) || Boolean(env.SOTTO_REAL_SSHD_INSTALL),
  },
  {
    files: ['tests/integration/realSshdTerminal.test.ts'],
    enabled: env => isOne(env.SOTTO_REAL_SSHD) || isOne(env.SOTTO_REAL_SSHD_REQUIRED),
  },
  { files: ['tests/integration/socketOkHttpInterop.test.ts'], enabled: env => Boolean(env.SOTTO_OKHTTP_CLASSPATH) },
]

/** Returns exclude paths for opt-in test files whose top-level prerequisites are absent in `env` / `platform`. */
export function optInExcludes(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] {
  const excluded: string[] = []
  for (const rule of OPT_IN_RULES) {
    if (!rule.enabled(env, platform)) excluded.push(...rule.files)
  }
  return excluded
}
