// @vitest-environment node
import { existsSync, globSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { configDefaults } from 'vitest/config'
import { expect, it } from 'vitest'
import config from '../../../vitest.config'
import { OPT_IN_RULES, optInExcludes } from '../../vitestExcludes'

it('collects only repository tests and leaves external backups and top-level e2e specs out', () => {
  const root = mkdtempSync(join(tmpdir(), 'sotto-discovery-'))
  try {
    for (const file of ['tests/unit/example.test.ts', 'tests/integration/example.test.mjs', '.cache/backup/example.test.ts', 'src/example.test.ts', 'tests/e2e/example.test.ts', 'tests/unit/main/e2e/example.test.ts']) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), '')
    }
    const files = globSync(config.test?.include ?? configDefaults.include, {
      cwd: root, exclude: config.test?.exclude ?? configDefaults.exclude,
    })
    expect(files.map(file => file.split(sep).join('/')).sort()).toEqual(['tests/integration/example.test.mjs', 'tests/unit/example.test.ts', 'tests/unit/main/e2e/example.test.ts'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('defaults Vitest to node so pure-Node tests do not boot jsdom', () => {
  expect(config.test?.environment).toBe('node')
})

it('collects structural perf guards and CI-active suites under the resolved Vitest config', () => {
  const actualExclude = config.test?.exclude ?? configDefaults.exclude
  // Verify the live config actually wires optInExcludes(process.env) rather than only testing the helper in isolation.
  for (const excluded of optInExcludes(process.env)) {
    expect(actualExclude, `${excluded} must be wired into vitest.config.ts exclude`).toContain(excluded)
  }
  const collected = new Set(
    globSync(config.test?.include ?? configDefaults.include, {
      cwd: process.cwd(),
      exclude: actualExclude,
    }).map(file => file.split(sep).join('/')),
  )
  // Structural and mixed perf suites always stay in default collection.
  for (const required of [
    'tests/perf/ownerScaleWorkBudget.perf.test.ts',
    'tests/perf/remoteHostStreamingIndex.perf.test.ts',
    'tests/perf/attachmentHandles.perf.test.ts',
    'tests/perf/codexOpenApply.perf.test.ts',
    'tests/perf/snapshotCloning.perf.test.ts',
    'tests/integration/threadWorktreesNative.test.ts',
    'tests/integration/workspaceNative.test.ts',
    'tests/integration/hostBrowser.test.ts',
    'tests/integration/keyListenerDarwin.test.ts',
  ]) {
    expect(collected.has(required), `${required} must remain in default Vitest collection`).toBe(true)
  }
  // When no opt-in switches are set in this process, representative opt-in suites stay out of collection.
  const activeDefaults = new Set(optInExcludes(process.env))
  for (const excluded of [
    'tests/perf/claudeFramer.perf.test.ts',
    'tests/perf/usageStoreQuery.perf.test.ts',
    'tests/integration/claudeSettingsLive.test.ts',
    'tests/integration/codexActivityNative.test.ts',
    'tests/integration/realSshd.test.ts',
    'tests/integration/realSshdTerminal.test.ts',
    'tests/integration/socketOkHttpInterop.test.ts',
  ]) {
    if (activeDefaults.has(excluded)) expect(collected.has(excluded), `${excluded} must stay excluded by default`).toBe(false)
  }
})

it('re-includes each opt-in suite only under its own prerequisites', () => {
  // Disabled or unrelated switches must not pull skipped suites back into collection.
  expect(optInExcludes({ SOTTO_PERF_BENCH: '0' })).toContain('tests/perf/claudeFramer.perf.test.ts')
  expect(optInExcludes({ SOTTO_DEVIN_PIECES: '1' })).toContain('tests/perf/devinSendPath.perf.test.ts')
  expect(optInExcludes({ SOTTO_PERF_DATA: 'artifacts/review-393/absent-perf-data' })).toContain('tests/perf/claudeFramer.perf.test.ts')
  expect(optInExcludes({ SOTTO_KEY_LISTENER_LIVE: '1' })).toContain('tests/integration/claudeSettingsLive.test.ts')
  expect(optInExcludes({ SOTTO_CLAUDE_LIVE: '1' })).not.toContain('tests/integration/claudeSettingsLive.test.ts')
  expect(optInExcludes({ SOTTO_CLAUDE_LIVE: '1' })).toContain('tests/integration/codexThreadForkLive.test.ts')
  expect(optInExcludes({ SOTTO_CLAUDE_LIVE: '1' })).not.toContain('tests/integration/dynamicThreadInstructionsLive.test.ts')

  // SOTTO_PERF_ASSERT=1 brings back all four assert-or-bench suites, not benchmark-only perf files.
  for (const file of [
    'tests/perf/historySaveSync.perf.test.ts',
    'tests/perf/routerAndEngineIpc.perf.test.ts',
    'tests/perf/storedActivityRead.perf.test.ts',
    'tests/perf/usageStoreQuery.perf.test.ts',
  ]) {
    expect(optInExcludes({ SOTTO_PERF_ASSERT: '1' })).not.toContain(file)
    expect(optInExcludes({ SOTTO_PERF_BENCH: '1' })).not.toContain(file)
  }
  expect(optInExcludes({ SOTTO_PERF_ASSERT: '1' })).toContain('tests/perf/claudeFramer.perf.test.ts')

  // Data-backed and audit-home perf suites require their second prerequisite too.
  expect(optInExcludes({ SOTTO_PERF_BENCH: '1' })).toContain('tests/perf/statePipeline.perf.test.ts')
  expect(optInExcludes({ SOTTO_PERF_BENCH: '1', SOTTO_PERF_DATA: '/tmp/data' })).not.toContain('tests/perf/statePipeline.perf.test.ts')
  expect(optInExcludes({ SOTTO_PERF_BENCH: '1' })).toContain('tests/perf/codexRolloutRead.perf.test.ts')
  expect(optInExcludes({ SOTTO_PERF_BENCH: '1', SOTTO_AUDIT_CODEX_HOME: '/tmp/codex' })).not.toContain('tests/perf/codexRolloutRead.perf.test.ts')

  // Live suites with extra prerequisites (executable, provider, non-CI).
  expect(optInExcludes({ SOTTO_OPENCODE_LIVE: '1' })).toContain('tests/integration/opencodeHostLive.test.ts')
  expect(optInExcludes({ SOTTO_OPENCODE_LIVE: '1', SOTTO_OPENCODE_EXECUTABLE: '/usr/bin/opencode' })).not.toContain('tests/integration/opencodeHostLive.test.ts')
  expect(optInExcludes({ SOTTO_WATCHER_LIVE: '1' })).toContain('tests/integration/watcherOwnToolsLive.test.ts')
  expect(optInExcludes({ SOTTO_WATCHER_LIVE: '1', SOTTO_WATCHER_PROVIDER: 'claude', CI: 'true' })).toContain('tests/integration/watcherOwnToolsLive.test.ts')
  expect(optInExcludes({ SOTTO_WATCHER_LIVE: '1', SOTTO_WATCHER_PROVIDER: 'claude' })).not.toContain('tests/integration/watcherOwnToolsLive.test.ts')

  // Real-sshd preserves the suite's own fail-closed checks, including untrimmed whitespace SOTTO_REAL_SSHD_INSTALL.
  expect(optInExcludes({ SOTTO_REAL_SSHD: '1' })).not.toContain('tests/integration/realSshd.test.ts')
  expect(optInExcludes({ SOTTO_REAL_SSHD: '1' })).not.toContain('tests/integration/realSshdTerminal.test.ts')
  expect(optInExcludes({ SOTTO_REAL_SSHD_REQUIRED: '1' })).not.toContain('tests/integration/realSshd.test.ts')
  expect(optInExcludes({ SOTTO_REAL_SSHD_REQUIRED: '1' })).not.toContain('tests/integration/realSshdTerminal.test.ts')
  expect(optInExcludes({ SOTTO_REAL_SSHD_INSTALL: ' ' })).not.toContain('tests/integration/realSshd.test.ts')
  expect(optInExcludes({ SOTTO_REAL_SSHD_INSTALL: ' ' })).toContain('tests/integration/realSshdTerminal.test.ts')

  // Platform-scoped native paste smoke suites stay excluded on other platforms.
  expect(optInExcludes({ SOTTO_NATIVE_PASTE_SMOKE: '1' }, 'linux')).toContain('tests/integration/pasteCommand.darwin.test.ts')
  expect(optInExcludes({ SOTTO_NATIVE_PASTE_SMOKE: '1' }, 'linux')).toContain('tests/integration/pasteCommand.windows.test.ts')
  expect(optInExcludes({ SOTTO_NATIVE_PASTE_SMOKE: '1' }, 'darwin')).not.toContain('tests/integration/pasteCommand.darwin.test.ts')
  expect(optInExcludes({ SOTTO_BROWSER_PASTE_SMOKE: '1' }, 'win32')).not.toContain('tests/integration/pasteCommand.windows.test.ts')
  expect(optInExcludes({ SOTTO_BROWSER_PASTE_SMOKE: '1' }, 'darwin')).toContain('tests/integration/pasteCommand.darwin.test.ts')

  // Other exact opt-in switches.
  expect(optInExcludes({ SOTTO_SGLANG_EFFORT_URL: 'http://127.0.0.1:8000' })).not.toContain('tests/integration/sglangEffortLive.test.ts')
  expect(optInExcludes({ SOTTO_OKHTTP_CLASSPATH: '/tmp/okhttp.jar' })).not.toContain('tests/integration/socketOkHttpInterop.test.ts')
  expect(optInExcludes({ SOTTO_NATIVE_CODEX_ACTIVITY: '1' })).not.toContain('tests/integration/codexActivityNative.test.ts')
})

it('keeps every explicit opt-in exclude pointing at an existing file with no duplicates', () => {
  const seen = new Set<string>()
  const duplicates: string[] = []
  const missing: string[] = []
  for (const rule of OPT_IN_RULES) {
    for (const file of rule.files) {
      if (seen.has(file)) duplicates.push(file)
      seen.add(file)
      if (!existsSync(file)) missing.push(file)
    }
  }
  expect(duplicates).toEqual([])
  expect(missing).toEqual([])
})

it('gives every separate Playwright test tree an npm runner', () => {
  const scripts = Object.values(JSON.parse(readFileSync('package.json', 'utf8')).scripts) as string[]
  for (const config of globSync('tests/**/playwright.config.{ts,mts,cts,js,mjs,cjs}')) {
    const path = config.split(sep).join('/')
    expect(scripts.some(script => script.includes(`--config=${path}`) || script.includes(`--config ${path}`)), path).toBe(true)
  }
})
