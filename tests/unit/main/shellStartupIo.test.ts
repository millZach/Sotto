// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_SETTINGS, parseSettings, type AppSettings } from '../../../src/shared/settings'
import { hostEntityKey } from '../../../src/shared/clientIdentity'
import { AgentCredentials, type CredentialEncryption } from '../../../src/main/agents/credentials'
import { removeRetiredVoiceCache } from '../../../src/main/agents/retiredVoiceCache'
import { SecureSettings } from '../../../src/main/agents/secureSettings'
import { NativeRuntimeController } from '../../../src/main/app/bootstrap'
import { AtomicJsonStore } from '../../../src/main/storage/atomicJsonStore'
import { SettingsRepository } from '../../../src/main/storage/settingsRepository'

const roots: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

const noopEncryption: CredentialEncryption = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(value, 'utf8'),
  decryptString: buffer => buffer.toString('utf8'),
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) {
    if (dirname(resolve(root)) !== resolve(tmpdir())) throw new Error('Unexpected test directory')
    await rm(root, { recursive: true, force: true })
  }
})

describe('shell startup I/O guards', () => {
  it('migrateStartup performs zero disk writes for missing or already-canonical settings.json', async () => {
    const dir = await createTempDir('sotto-startup-io-settings-')
    const filePath = join(dir, 'settings.json')
    const store = new AtomicJsonStore(filePath, input => parseSettings(input, DEFAULT_SETTINGS, false), () => parseSettings(DEFAULT_SETTINGS, DEFAULT_SETTINGS, false))
    const writeSerialized = vi.spyOn(store, 'writeSerialized')
    const write = vi.spyOn(store, 'write')
    const repository = new SettingsRepository(filePath, { store })
    const hostId = '11111111-1111-4111-8111-111111111111'

    // Empty profile: zero writes and does not create settings.json.
    const fromMissing = await repository.migrateStartup(hostId)
    expect(fromMissing).toEqual(DEFAULT_SETTINGS)
    expect(await repository.exists()).toBe(false)
    expect(writeSerialized).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()

    // Save canonical settings once, then confirm repeated startup reads perform zero writes.
    await repository.save({ ...DEFAULT_SETTINGS, theme: 'dark', onboardingComplete: true })
    writeSerialized.mockClear()
    write.mockClear()

    const loaded = await repository.migrateStartup(hostId)
    expect(loaded.theme).toBe('dark')
    expect(loaded.onboardingComplete).toBe(true)
    expect(writeSerialized).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  })

  it('migrateStartup strips retired keys once while preserving held Owl settings, then stops writing', async () => {
    const dir = await createTempDir('sotto-startup-io-retired-')
    const filePath = join(dir, 'settings.json')
    const workerRoles = { ui: { modelId: 'native:codex:model:gpt-6.1-sol', reasoningEffort: 'high' as const } }
    const dynamicThreads = { highestEffort: 'high' as const, workersAtOnce: 3 }
    await writeFile(filePath, JSON.stringify({
      ...DEFAULT_SETTINGS,
      theme: 'dark',
      workerRoles,
      dynamicThreads,
      voiceCoordinatorEnabled: true,
      productEventsEnabled: true,
    }), 'utf8')

    const store = new AtomicJsonStore(filePath, input => parseSettings(input, DEFAULT_SETTINGS, false), () => parseSettings(DEFAULT_SETTINGS, DEFAULT_SETTINGS, false))
    const writeSerialized = vi.spyOn(store, 'writeSerialized')
    const stableRepo = new SettingsRepository(filePath, {
      store,
      workerRolesEnabled: false,
      dynamicThreadsEnabled: false,
    })
    const hostId = '11111111-1111-4111-8111-111111111111'

    // First startup strips retired keys in one write and preserves held Owl settings.
    await stableRepo.migrateStartup(hostId)
    expect(writeSerialized).toHaveBeenCalledTimes(1)
    const persisted = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>
    expect(persisted).not.toHaveProperty('voiceCoordinatorEnabled')
    expect(persisted).not.toHaveProperty('productEventsEnabled')
    expect(persisted.workerRoles).toEqual(workerRoles)
    expect(persisted.dynamicThreads).toEqual(dynamicThreads)

    // Subsequent startup performs zero writes.
    writeSerialized.mockClear()
    await stableRepo.migrateStartup(hostId)
    expect(writeSerialized).not.toHaveBeenCalled()
  })

  it('migrateStartup migrates local host project defaults once and skips rewriting files with a pending plaintext key', async () => {
    const dir = await createTempDir('sotto-startup-io-migrate-')
    const filePath = join(dir, 'settings.json')
    const local = '11111111-1111-4111-8111-111111111111'
    const remote = '22222222-2222-4222-8222-222222222222'
    await writeFile(filePath, JSON.stringify({
      ...DEFAULT_SETTINGS,
      projectThreadWorkingCopyDefaults: {
        [hostEntityKey(local, 'one')]: 'independent',
        [hostEntityKey(remote, 'two')]: 'shared',
      },
    }), 'utf8')

    const store = new AtomicJsonStore(filePath, input => parseSettings(input, DEFAULT_SETTINGS, false), () => parseSettings(DEFAULT_SETTINGS, DEFAULT_SETTINGS, false))
    const writeSerialized = vi.spyOn(store, 'writeSerialized')
    const repository = new SettingsRepository(filePath, { store })

    const first = await repository.migrateStartup(local)
    expect(first.projectThreadWorkingCopyDefaults).toEqual({
      one: 'independent',
      [hostEntityKey(remote, 'two')]: 'shared',
    })
    expect(writeSerialized).toHaveBeenCalledTimes(1)

    writeSerialized.mockClear()
    await repository.migrateStartup(local)
    expect(writeSerialized).not.toHaveBeenCalled()

    // A file carrying BOTH a legacy plaintext llmApiKey and a host-prefixed local project default
    // is left untouched until migrateDesktopKey() secures the key, so plaintext is never rewritten.
    await writeFile(filePath, JSON.stringify({
      ...DEFAULT_SETTINGS,
      llmApiKey: 'sk-legacy-plaintext',
      voiceCoordinatorEnabled: true,
      projectThreadWorkingCopyDefaults: {
        [hostEntityKey(local, 'one')]: 'independent',
      },
    }), 'utf8')
    writeSerialized.mockClear()
    const plain = await repository.migrateStartup(local)
    expect(plain.llmApiKey).toBe('sk-legacy-plaintext')
    expect(writeSerialized).not.toHaveBeenCalled()

    // SecureSettings.migrate clears llmApiKey first, then a follow-up migrateStartup repairs the local default.
    const credentials = new AgentCredentials(dir, noopEncryption)
    await credentials.load()
    const secure = new SecureSettings(repository, credentials)
    await secure.migrate()
    const migratedAfterKey = await repository.migrateStartup(local)
    expect(migratedAfterKey.projectThreadWorkingCopyDefaults).toEqual({ one: 'independent' })
    const after = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>
    expect(after.llmApiKey).toBe('')
    expect(after).not.toHaveProperty('voiceCoordinatorEnabled')
    expect(secure.redact(migratedAfterKey).llmApiKey).not.toBe('')
  })

  it('migrateStartup invokes onCanonicalWriteFailed without throwing and persists recovered defaults for corrupt settings', async () => {
    const dir = await createTempDir('sotto-startup-io-errors-')
    const filePath = join(dir, 'settings.json')
    await writeFile(filePath, JSON.stringify({ ...DEFAULT_SETTINGS, voiceCoordinatorEnabled: true }), 'utf8')

    const store = new AtomicJsonStore(filePath, input => parseSettings(input, DEFAULT_SETTINGS, false), () => parseSettings(DEFAULT_SETTINGS, DEFAULT_SETTINGS, false))
    vi.spyOn(store, 'writeSerialized').mockRejectedValueOnce(new Error('read-only'))
    const onFailed = vi.fn()
    const repository = new SettingsRepository(filePath, { store })
    const result = await repository.migrateStartup('11111111-1111-4111-8111-111111111111', onFailed)
    expect(result).toEqual(DEFAULT_SETTINGS)
    expect(onFailed).toHaveBeenCalledOnce()

    // Corrupt settings back up the bad file, fire recovery, and persist canonical defaults so
    // returning profiles (including Omarchy) are not misclassified as fresh installs on next launch.
    const corruptDir = await createTempDir('sotto-startup-io-corrupt-')
    const corruptPath = join(corruptDir, 'settings.json')
    await writeFile(corruptPath, '{not valid json', 'utf8')
    const recovered = vi.fn()
    const corruptRepo = new SettingsRepository(corruptPath, { onRecovery: recovered })
    expect(await corruptRepo.migrateStartup('11111111-1111-4111-8111-111111111111')).toEqual(DEFAULT_SETTINGS)
    expect(recovered).toHaveBeenCalledWith({ code: 'SETTINGS_RECOVERED' })
    expect(await corruptRepo.exists()).toBe(true)
  })

  it('removeRetiredVoiceCache never reads agents.json when no retired Supertonic cache directory exists', async () => {
    const dir = await createTempDir('sotto-startup-io-voice-cache-')
    // Make agents.json a directory: any attempt to readFile('agents.json') fails with EISDIR and bumps `failed`.
    await mkdir(join(dir, 'agents.json'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    // Case 1: no models/ directory at all.
    expect(await removeRetiredVoiceCache(dir)).toEqual({ removed: 0, retained: 0, failed: 0 })
    expect(warn).not.toHaveBeenCalled()

    // Case 2: models/ exists, no onnx-community/.
    await mkdir(join(dir, 'models'))
    expect(await removeRetiredVoiceCache(dir)).toEqual({ removed: 0, retained: 0, failed: 0 })
    expect(warn).not.toHaveBeenCalled()

    // Case 3: models/onnx-community/ exists with unrelated models and a regular file sharing the cache name.
    await mkdir(join(dir, 'models', 'onnx-community', 'Another-model'), { recursive: true })
    await writeFile(join(dir, 'models', 'onnx-community', 'Supertonic-TTS-ONNX'), 'not a directory', 'utf8')
    expect(await removeRetiredVoiceCache(dir)).toEqual({ removed: 0, retained: 0, failed: 0 })
    expect(warn).not.toHaveBeenCalled()
  })

  it('NativeRuntimeController reuses initialSettings during start() without re-reading settings.json', async () => {
    const getSettings = vi.fn<() => Promise<AppSettings>>(async () => DEFAULT_SETTINGS)
    const controller = new NativeRuntimeController({
      windows: {
        createMainWindow: vi.fn(async () => undefined),
        createWidgetWindow: vi.fn(async () => undefined),
        showMain: vi.fn(async () => undefined),
        showWidget: vi.fn(async () => undefined),
        beginQuit: vi.fn(),
        dispose: vi.fn(),
      },
      hotkeys: { replace: vi.fn(() => ({ ok: true as const, accelerator: DEFAULT_SETTINGS.hotkey })), dispose: vi.fn() },
      tray: { update: vi.fn(), dispose: vi.fn() },
      startup: { set: vi.fn() },
      settings: { get: getSettings },
      initialSettings: DEFAULT_SETTINGS,
      installPermissions: () => () => undefined,
      registerIpc: () => () => undefined,
      log: vi.fn(),
    })

    await controller.start()
    expect(getSettings).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('keeps createRuntime() and headless host free of unconditional startup settings saves, redundant reads, and blocking non-Glass reg.exe probes', async () => {
    const mainPath = join(process.cwd(), 'src/main/index.ts')
    const mainSource = await readFile(mainPath, 'utf8')
    const sourceFile = ts.createSourceFile(mainPath, mainSource, ts.ScriptTarget.Latest, true)

    let createRuntimeBody: ts.Block | undefined
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'createRuntime' && node.body) {
        createRuntimeBody = node.body
        return
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sourceFile, visit)
    expect(createRuntimeBody).toBeDefined()

    let topLevelMigrateStartupCalls = 0
    let plainSettingsSaveCalls = 0
    let initialSettingsPassed = false
    const topLevelSettingsGetAwaitLines: number[] = []
    const topLevelRefreshTransparencyLines: number[] = []
    const readWindowsTransparencyCallSites: { line: number; gatedBySeeThroughOrDeferred: boolean }[] = []

    const walk = (node: ts.Node, inNestedFunction: boolean): void => {
      const nextNested = inNestedFunction || (node !== createRuntimeBody && (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)))
      if (ts.isCallExpression(node)) {
        if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
          const obj = node.expression.expression.text
          const prop = node.expression.name.text
          if (obj === 'plainSettings' && prop === 'migrateStartup' && !inNestedFunction) {
            let insideLlmKeyBranch = false
            let cursor: ts.Node | undefined = node.parent
            while (cursor && cursor !== createRuntimeBody) {
              if (ts.isIfStatement(cursor) && cursor.expression.getText(sourceFile).includes('llmApiKey')) {
                insideLlmKeyBranch = true
                break
              }
              cursor = cursor.parent
            }
            if (!insideLlmKeyBranch) topLevelMigrateStartupCalls += 1
          }
          if (obj === 'plainSettings' && prop === 'save') plainSettingsSaveCalls += 1
          if (!inNestedFunction && obj === 'settings' && prop === 'get') {
            topLevelSettingsGetAwaitLines.push(sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1)
          }
        }
        const calleeText = node.expression.getText(sourceFile).replace(/!$/u, '')
        if (calleeText === 'refreshWindowsTransparency' && !inNestedFunction) {
          topLevelRefreshTransparencyLines.push(sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1)
        }
        if (calleeText === 'readWindowsTransparency') {
          let gated = false
          let cursor: ts.Node | undefined = node.parent
          while (cursor && cursor !== createRuntimeBody) {
            if (ts.isConditionalExpression(cursor) && cursor.condition.getText(sourceFile).includes('checkWindowsTransparencyAtStart')) {
              gated = true
              break
            }
            if (ts.isVariableDeclaration(cursor) && ts.isIdentifier(cursor.name) && cursor.name.text === 'refreshWindowsTransparency') {
              gated = true
              break
            }
            cursor = cursor.parent
          }
          readWindowsTransparencyCallSites.push({
            line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
            gatedBySeeThroughOrDeferred: gated,
          })
        }
      }
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'initialSettings') {
        initialSettingsPassed = true
      }
      ts.forEachChild(node, child => walk(child, nextNested))
    }
    ts.forEachChild(createRuntimeBody!, child => walk(child, false))

    expect(topLevelMigrateStartupCalls).toBe(1)
    expect(plainSettingsSaveCalls).toBe(0)
    expect(initialSettingsPassed).toBe(true)
    expect(topLevelSettingsGetAwaitLines).toEqual([])
    expect(topLevelRefreshTransparencyLines).toEqual([])
    expect(readWindowsTransparencyCallSites.length).toBeGreaterThan(0)
    expect(readWindowsTransparencyCallSites.every(site => site.gatedBySeeThroughOrDeferred)).toBe(true)

    const hostSource = await readFile(join(process.cwd(), 'src/host/index.ts'), 'utf8')
    expect(hostSource).toContain('repositories.settings.migrateStartup(')
    expect(hostSource).not.toContain('repositories.settings.save(await repositories.settings.get())')
  })
})
