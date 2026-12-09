import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentHostSnapshot, AgentRuntimeMode, AgentThread } from '../../../src/shared/agents'
import type { AgentSkillCatalog } from '../../../src/shared/agentSkills'
import { AtomicJsonStore } from '../../../src/main/storage/atomicJsonStore'
import { AcpThreadIndex, type AcpLiveTurn, type AcpOrigin } from '../../../src/main/agents/acpAdapterState'
import type { AcpAliasRecord, AcpNewAliasBase, AcpPendingRequest, AcpPreparedSend, AcpRpcHandle, AcpSessionConnection } from '../../../src/main/agents/acpSessionHost'
import { AntigravityAcpHost } from '../../../src/main/agents/antigravity'
import { AntigravityUncertain } from '../../../src/main/agents/antigravityRpc'
import { CursorAcpHost } from '../../../src/main/agents/cursor'
import { CursorUncertain } from '../../../src/main/agents/cursorRpc'
import { DeepSeekAcpHost } from '../../../src/main/agents/deepseek'
import { GrokAcpHost } from '../../../src/main/agents/grok'
import { GrokUncertain } from '../../../src/main/agents/grokRpc'
import { HermesAcpHost } from '../../../src/main/agents/hermes'
import type { AgentHostCommand, ShortTextPrompt, ThreadLaunchProfiles, WatcherLaunchProfile } from '../../../src/main/agents/host'
import { MuseMspHost } from '../../../src/main/agents/muse'
import { MuseUncertain } from '../../../src/main/agents/museRpc'
import { SIDE_WRITING_TIMEOUT_MS } from '../../../src/main/agents/sideWriting'
import type { AcpFrame } from '../../../src/main/agents/stdioJsonRpc'
import * as threadWorktrees from '../../../src/main/agents/threadWorktrees'
import {
  finishWatcherProfileRevocation,
  resolveWatcherLaunchProfile,
  verifyWatcherLaunchProfile,
  WatcherAcpSessionHost,
  type AcpShortTextRpc,
  type WatcherLaunchContext,
  type WatcherLaunchEntry,
  type WatcherShortTextOptions,
} from '../../../src/main/agents/watcherLaunchGuard'
import { WatcherProfileRefusal } from '../../../src/main/agents/watcherProfile'

const VALID_PROFILE: WatcherLaunchProfile = {
  kind: 'watcher',
  server: { name: 'sotto_threads', type: 'http', url: 'http://127.0.0.1:43210/mcp', headers: [{ name: 'Authorization', value: 'Bearer test-token' }] },
  toolNames: ['list_threads'],
  revoke: vi.fn(),
}

interface FakeRpc { readonly tag: string }

function createHarness(initialProfile: WatcherLaunchProfile | undefined = VALID_PROFILE) {
  let generation = 1
  const profileFor = vi.fn<ThreadLaunchProfiles['profileFor']>().mockResolvedValue(initialProfile)
  let launchProfiles: ThreadLaunchProfiles | undefined = { profileFor }
  const knownLaunchProfiles = new Map<string, WatcherLaunchProfile>()
  const entries = new Map<string, WatcherLaunchEntry<FakeRpc>>()
  const revokeProfile = vi.fn()
  const assertGeneration = vi.fn((expected: number) => {
    if (expected !== generation) throw new Error('generation-changed')
  })

  const context: WatcherLaunchContext<FakeRpc> = {
    generation: () => generation,
    launchProfiles: () => launchProfiles,
    knownLaunchProfiles,
    entryOf: id => entries.get(id),
    revokeProfile,
    assertGeneration,
    profileCheckChanged: () => new Error('profile-check-changed'),
    missingWatcherToolsMessage: 'Started without Watcher tools.',
  }

  return {
    context,
    profileFor,
    knownLaunchProfiles,
    entries,
    revokeProfile,
    assertGeneration,
    bumpGeneration: () => { generation++ },
    setLaunchProfiles: (next: ThreadLaunchProfiles | undefined) => { launchProfiles = next },
  }
}

interface AdapterGuardSurface {
  generation: number
  launchProfiles: ThreadLaunchProfiles | undefined
  knownLaunchProfiles: Map<string, WatcherLaunchProfile>
  connections?: Map<string, WatcherLaunchEntry<{ readonly tag: string }>>
  processes?: Map<string, WatcherLaunchEntry<{ readonly tag: string }>>
  state: { readonly name: string }
  revokeProfile: ReturnType<typeof vi.fn>
  launchProfile(id: string, rpc?: unknown): Promise<WatcherLaunchProfile | undefined>
  checkLaunchProfile(id: string): Promise<WatcherLaunchProfile | undefined>
}

interface TestAlias extends AcpAliasRecord {
  sessionId?: string
  origins: AcpOrigin[]
  answeredRequestIds: string[]
}
interface TestConnection extends AcpSessionConnection<AcpShortTextRpc> {
  readonly watcher: boolean
  commands?: AgentSkillCatalog['skills'] | undefined
}
class TestWatcherUncertain extends Error {}
class TestWatcherRejected extends Error {}

class FakeWatcherAcpHost extends WatcherAcpSessionHost<
  TestAlias,
  AcpThreadIndex<AcpOrigin, TestAlias>,
  AcpShortTextRpc,
  TestConnection,
  AcpLiveTurn<AcpOrigin>,
  AcpPendingRequest<TestConnection>
> {
  readonly closedRpcs: AcpRpcHandle[] = []
  private rpcSeq = 0

  constructor(dir: string, providerId = 'test-watcher-acp', name = 'TestWatcherAcp') {
    super({
      providerId,
      state: {
        connected: false, name, version: '1.0', projects: [], models: [], threads: [],
        capabilities: { projects: true, threads: true, submit: true, observe: true, questions: true, permissions: true, interrupt: true, messageOrigin: true, reconcile: true, configureThread: false, skills: false },
      },
      aliasStore: new AtomicJsonStore(join(dir, 'aliases.json'), v => v as Record<string, TestAlias>, () => ({})),
      projectStore: new AtomicJsonStore(join(dir, 'projects.json'), v => v as AgentHostSnapshot['projects'], () => []),
      reaperSweepMs: 1_000,
      sessionIdleMs: 5_000,
      processLostMessage: 'lost',
      openFailedMessage: 'open failed',
    })
  }

  async connect(): Promise<AgentHostSnapshot> {
    this.generation += 1
    this.state.connected = true
    this.reaper.start()
    this.emit()
    return this.current()
  }

  protected sessionIdOf(alias: TestAlias): string | undefined { return alias.sessionId }
  protected createIndex(alias: TestAlias): AcpThreadIndex<AcpOrigin, TestAlias> { return new AcpThreadIndex<AcpOrigin, TestAlias>(alias) }
  protected isUncertainError(error: unknown): boolean { return error instanceof TestWatcherUncertain }
  protected isRejectedError(error: unknown): boolean { return error instanceof TestWatcherRejected }
  protected createUncertainError(message: string): Error { return new TestWatcherUncertain(message) }
  protected async startProcess(): Promise<TestConnection> { throw new Error('unused') }
  protected async attachLoadedSession(): Promise<void> { /* no-op */ }
  protected finishLoadedSession(): void { /* no-op */ }
  protected runtimeModeOf(command: { runtimeMode?: AgentRuntimeMode | undefined }): AgentRuntimeMode { return command.runtimeMode ?? 'approval-required' }
  protected createAlias(base: AcpNewAliasBase): TestAlias { return { ...base, turns: 0, origins: [], answeredRequestIds: [] } }
  protected async createNewSession(): Promise<void> { /* no-op */ }
  protected async prepareSend(): Promise<AcpPreparedSend<AcpOrigin, AcpLiveTurn<AcpOrigin>>> { throw new Error('unused') }
  protected answerPending(_pending: AcpPendingRequest<TestConnection>, _command: Extract<AgentHostCommand, { type: 'answer' }>): unknown {
    void _pending; void _command
    return { outcome: { outcome: 'selected', optionId: 'allow' } }
  }
  protected override async load(id: string): Promise<TestConnection> {
    const rpc: AcpShortTextRpc = {
      pid: ++this.rpcSeq,
      closed: Promise.resolve(),
      close: () => { this.closedRpcs.push(rpc) },
      write: () => undefined,
      reply: async () => undefined,
      request: async () => undefined,
    }
    const connection: TestConnection = { rpc, clientRevision: 0, closing: false, watcher: true }
    this.processes.add(rpc)
    this.connections.set(id, connection)
    this.reaper.touch(id)
    return connection
  }
  protected endTurn(): void { /* no-op */ }
  protected declinePending(): unknown { return { outcome: { outcome: 'cancelled' } } }

  seedWatcherThread(id: string, profile: WatcherLaunchProfile, cwd = '/repo'): void {
    this.aliases[id] = { projectId: 'p-1', cwd, title: 'Watcher', modelId: 'm-1', runtimeMode: 'approval-required', turns: 0, origins: [], answeredRequestIds: [], sessionId: `sess-${id}` }
    this.thread(id)
    this.knownLaunchProfiles.set(id, profile)
  }

  seedOrdinaryThread(id: string, cwd: string): void {
    this.aliases[id] = { projectId: 'p-1', cwd, title: 'Thread', modelId: 'm-1', runtimeMode: 'approval-required', turns: 0, origins: [], answeredRequestIds: [], sessionId: `sess-${id}` }
    this.thread(id)
  }

  deleteAlias(id: string): void { delete this.aliases[id] }
  setFallbackCommands(commands: AgentSkillCatalog['skills'] | undefined): void { this.commands = commands }
  bumpGeneration(): void { this.generation += 1 }
  assertCurrentGeneration(generation: number): void { this.assertGeneration(generation) }

  invokeShortText<Target, Prepared = void>(
    id: string, prompt: ShortTextPrompt, signal: AbortSignal | undefined,
    options: WatcherShortTextOptions<TestAlias, AcpShortTextRpc, Target, Prepared>,
  ): Promise<string | null> {
    return this.runShortText(id, prompt, signal, options)
  }

  async startSession(id: string): Promise<TestConnection> { return this.load(id) }
  liveConnection(id: string): TestConnection | undefined { return this.connections.get(id) }
  currentGeneration(): number { return this.generation }
  seedPending(id: string, request: AgentThread['requests'][number], connection: TestConnection): void {
    this.pending.set(request.id, { threadId: id, wireId: 9, request, connection, answering: false })
    this.thread(id).requests.push(request)
  }
}

const tempDirs: string[] = []

describe('watcherLaunchGuard', () => {
  afterEach(async () => {
    vi.useRealTimers()
    while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true })
  })

  it('validates and caches a valid Watcher launch profile and passes through ordinary threads', async () => {
    const h = createHarness(VALID_PROFILE)
    await expect(resolveWatcherLaunchProfile(h.context, 'w-1')).resolves.toBe(VALID_PROFILE)
    expect(h.knownLaunchProfiles.get('w-1')).toBe(VALID_PROFILE)
    expect(h.revokeProfile).not.toHaveBeenCalled()

    h.profileFor.mockResolvedValueOnce(undefined)
    await expect(resolveWatcherLaunchProfile(h.context, 'ordinary-1')).resolves.toBeUndefined()
    expect(h.knownLaunchProfiles.has('ordinary-1')).toBe(false)
    expect(h.revokeProfile).not.toHaveBeenCalled()
  })

  it('refuses and revokes on lost admission or invalid profile, and leaves a replaced entry untouched on rejection without rpc', async () => {
    const h = createHarness(VALID_PROFILE)
    const entry1: WatcherLaunchEntry<FakeRpc> = { rpc: { tag: 'rpc-1' }, watcher: true }
    h.entries.set('w-1', entry1)
    await resolveWatcherLaunchProfile(h.context, 'w-1')

    h.profileFor.mockResolvedValueOnce(undefined)
    await expect(resolveWatcherLaunchProfile(h.context, 'w-1')).rejects.toBeInstanceOf(WatcherProfileRefusal)
    expect(h.revokeProfile).toHaveBeenCalledTimes(1)
    expect(h.revokeProfile).toHaveBeenCalledWith('w-1', VALID_PROFILE, 'Watcher’s tools are no longer admitted. Its session was stopped. Reopen Watcher to recover.')

    h.revokeProfile.mockClear()
    h.profileFor.mockResolvedValueOnce({
      ...VALID_PROFILE,
      server: { ...VALID_PROFILE.server, url: 'https://remote.example/mcp' },
    })
    await expect(resolveWatcherLaunchProfile(h.context, 'w-1')).rejects.toBeInstanceOf(WatcherProfileRefusal)
    expect(h.revokeProfile).toHaveBeenCalledTimes(1)

    // Lookup rejection when entry was replaced (without passing rpc) -> refuses caller but leaves replacement alive.
    h.revokeProfile.mockClear()
    const entry2: WatcherLaunchEntry<FakeRpc> = { rpc: { tag: 'rpc-2' }, watcher: true }
    h.profileFor.mockImplementationOnce(async () => {
      h.entries.set('w-1', entry2)
      throw new Error('store offline')
    })
    await expect(resolveWatcherLaunchProfile(h.context, 'w-1')).rejects.toThrow('Watcher’s saved profile could not be verified.')
    expect(h.revokeProfile).not.toHaveBeenCalled()
    expect(h.entries.get('w-1')).toBe(entry2)
  })

  it('throws profileCheckChanged without revoking across a reconnect, resolver swap, or replaced RPC', async () => {
    const h1 = createHarness(VALID_PROFILE)
    const entry1: WatcherLaunchEntry<FakeRpc> = { rpc: { tag: 'rpc-1' }, watcher: true }
    h1.entries.set('w-1', entry1)
    h1.profileFor.mockImplementationOnce(async () => {
      h1.bumpGeneration()
      return VALID_PROFILE
    })
    await expect(resolveWatcherLaunchProfile(h1.context, 'w-1')).rejects.toThrow('profile-check-changed')
    expect(h1.revokeProfile).not.toHaveBeenCalled()

    const h2 = createHarness(VALID_PROFILE)
    h2.entries.set('w-1', entry1)
    h2.profileFor.mockImplementationOnce(async () => {
      h2.setLaunchProfiles({ profileFor: vi.fn() })
      throw new Error('stale rejection')
    })
    await expect(resolveWatcherLaunchProfile(h2.context, 'w-1')).rejects.toThrow('profile-check-changed')
    expect(h2.revokeProfile).not.toHaveBeenCalled()

    const h3 = createHarness(VALID_PROFILE)
    h3.entries.set('w-1', entry1)
    h3.profileFor.mockImplementationOnce(async () => {
      h3.entries.set('w-1', { rpc: { tag: 'rpc-2' }, watcher: true })
      return VALID_PROFILE
    })
    await expect(resolveWatcherLaunchProfile(h3.context, 'w-1', entry1.rpc)).rejects.toThrow('profile-check-changed')
    expect(h3.revokeProfile).not.toHaveBeenCalled()
  })

  it('stops a live non-Watcher process during verifyWatcherLaunchProfile, preserves WatcherProfileRefusal if revoke throws, and never revokes a replacement process or stale resolver', async () => {
    // 1. Original ordinary process -> revoked, and WatcherProfileRefusal still wins even when revokeProfile throws.
    const h = createHarness(VALID_PROFILE)
    h.entries.set('w-1', { rpc: { tag: 'rpc-ordinary' }, watcher: false })
    h.revokeProfile.mockImplementationOnce(() => { throw new Error('close boom') })
    await expect(verifyWatcherLaunchProfile(h.context, 'w-1')).rejects.toThrow('Started without Watcher tools.')
    expect(h.revokeProfile).toHaveBeenCalledWith('w-1', VALID_PROFILE, 'Started without Watcher tools.')

    // 2. Ordinary process replaced by a genuine Watcher process before lookup settled -> replacement survives.
    h.revokeProfile.mockClear()
    const watcherReplacement: WatcherLaunchEntry<FakeRpc> = { rpc: { tag: 'rpc-watcher' }, watcher: true }
    h.profileFor.mockImplementationOnce(async () => {
      h.entries.set('w-1', watcherReplacement)
      return VALID_PROFILE
    })
    await expect(verifyWatcherLaunchProfile(h.context, 'w-1')).resolves.toBe(VALID_PROFILE)
    expect(h.revokeProfile).not.toHaveBeenCalled()
    expect(h.entries.get('w-1')).toBe(watcherReplacement)

    // 3. Watcher process replaced by a different ordinary process while lookup was pending -> fail uncertain without revoking replacement.
    h.revokeProfile.mockClear()
    const ordinaryReplacement: WatcherLaunchEntry<FakeRpc> = { rpc: { tag: 'rpc-ordinary-2' }, watcher: false }
    h.profileFor.mockImplementationOnce(async () => {
      h.entries.set('w-1', ordinaryReplacement)
      return VALID_PROFILE
    })
    await expect(verifyWatcherLaunchProfile(h.context, 'w-1')).rejects.toThrow('profile-check-changed')
    expect(h.revokeProfile).not.toHaveBeenCalled()
    expect(h.entries.get('w-1')).toBe(ordinaryReplacement)

    // 4. Resolver replaced between inner lookup resolution and outer verify continuation -> throws profileCheckChanged.
    const hSwap = createHarness(VALID_PROFILE)
    let resolveLookup!: (value: WatcherLaunchProfile | undefined) => void
    hSwap.profileFor.mockImplementationOnce(() => new Promise(resolve => { resolveLookup = resolve }))
    const verifying = verifyWatcherLaunchProfile(hSwap.context, 'w-1')
    resolveLookup(VALID_PROFILE)
    // Queue a microtask right after the inner `await resolver.profileFor(id)` resumes, before outer `verify` resumes.
    queueMicrotask(() => { hSwap.setLaunchProfiles({ profileFor: vi.fn() }) })
    await expect(verifying).rejects.toThrow('profile-check-changed')
    expect(hSwap.revokeProfile).not.toHaveBeenCalled()
  })

  it('preserves exact microtask settlement count for both launchProfile and checkLaunchProfile across all four adapters', async () => {
    const adapters = [
      { name: 'Antigravity', prototype: AntigravityAcpHost.prototype, mapField: 'connections' as const },
      { name: 'Cursor', prototype: CursorAcpHost.prototype, mapField: 'connections' as const },
      { name: 'Grok', prototype: GrokAcpHost.prototype, mapField: 'processes' as const },
      { name: 'Muse', prototype: MuseMspHost.prototype, mapField: 'processes' as const },
    ]

    for (const adapter of adapters) {
      for (const method of ['launchProfile', 'checkLaunchProfile'] as const) {
        let resolveProfile!: (value: WatcherLaunchProfile | undefined) => void
        const pending = new Promise<WatcherLaunchProfile | undefined>(resolve => { resolveProfile = resolve })
        const host = Object.assign(Object.create(adapter.prototype) as AdapterGuardSurface, {
          generation: 1,
          launchProfiles: { profileFor: () => pending },
          knownLaunchProfiles: new Map<string, WatcherLaunchProfile>(),
          [adapter.mapField]: new Map(),
          state: { name: adapter.name },
          revokeProfile: vi.fn(),
        })

        // Baseline: native async chain matching direct `launchProfile` (1 await) vs `checkLaunchProfile` (2 awaits).
        let resolveBaseline!: (value: WatcherLaunchProfile | undefined) => void
        const baselinePending = new Promise<WatcherLaunchProfile | undefined>(resolve => { resolveBaseline = resolve })
        const baseline = method === 'launchProfile'
          ? (async () => await baselinePending)()
          : (async () => await (async () => await baselinePending)())()

        let ticks = 0
        let settledAt = -1
        let baselineAt = -1
        const bump = () => {
          ticks += 1
          if (ticks < 8) queueMicrotask(bump)
        }

        const check = host[method]('w-1').then(() => { settledAt = ticks })
        const base = baseline.then(() => { baselineAt = ticks })
        queueMicrotask(bump)
        resolveProfile(VALID_PROFILE)
        resolveBaseline(VALID_PROFILE)
        await Promise.all([check, base])

        expect(settledAt, `${adapter.name}.${method} microtask ticks`).toBe(baselineAt)
      }
    }
  })

  it('preserves exact error classes and messages across Antigravity, Cursor, Grok, and Muse, and omits profileRefusalHandler on DeepSeek and Hermes', async () => {
    const cases = [
      {
        name: 'Antigravity',
        prototype: AntigravityAcpHost.prototype,
        mapField: 'connections' as const,
        uncertainClass: AntigravityUncertain,
        changedMessage: 'Antigravity’s connection changed while the thread’s profile was checked.',
        missingToolsMessage: 'This Antigravity process started without Watcher’s tools. Nothing was sent. Reopen Watcher.',
      },
      {
        name: 'Cursor',
        prototype: CursorAcpHost.prototype,
        mapField: 'connections' as const,
        uncertainClass: CursorUncertain,
        changedMessage: 'Cursor’s connection changed while the thread’s profile was checked.',
        missingToolsMessage: 'This Cursor process started without Watcher’s tools. Nothing was sent. Reopen Watcher.',
      },
      {
        name: 'Grok',
        prototype: GrokAcpHost.prototype,
        mapField: 'processes' as const,
        uncertainClass: GrokUncertain,
        changedMessage: 'Grok connection changed while checking the thread profile.',
        missingToolsMessage: 'This Grok Build process started without Watcher’s settings. Nothing was sent. Reopen Watcher.',
      },
      {
        name: 'Muse',
        prototype: MuseMspHost.prototype,
        mapField: 'processes' as const,
        uncertainClass: MuseUncertain,
        changedMessage: 'Muse connection changed while checking the thread profile.',
        missingToolsMessage: 'This Muse host started without Watcher’s tools. Nothing was sent. Reopen Watcher.',
      },
    ]

    for (const entry of cases) {
      const profileFor = vi.fn<ThreadLaunchProfiles['profileFor']>()
      const map = new Map<string, WatcherLaunchEntry<{ readonly tag: string }>>()
      const host = Object.assign(Object.create(entry.prototype) as AdapterGuardSurface, {
        generation: 1,
        launchProfiles: { profileFor },
        knownLaunchProfiles: new Map<string, WatcherLaunchProfile>(),
        [entry.mapField]: map,
        state: { name: entry.name },
        revokeProfile: vi.fn(),
      })

      profileFor.mockImplementationOnce(async () => {
        host.generation += 1
        return VALID_PROFILE
      })
      const changedError = await host.launchProfile('w-1').catch((err: unknown) => err)
      expect(changedError).toBeInstanceOf(entry.uncertainClass)
      expect((changedError as Error).message).toBe(entry.changedMessage)

      map.set('w-1', { rpc: { tag: 'ordinary' }, watcher: false })
      profileFor.mockResolvedValueOnce(VALID_PROFILE)
      const missingError = await host.checkLaunchProfile('w-1').catch((err: unknown) => err)
      expect(missingError).toBeInstanceOf(WatcherProfileRefusal)
      expect((missingError as Error).message).toBe(entry.missingToolsMessage)
      expect(host.revokeProfile).toHaveBeenCalledWith('w-1', VALID_PROFILE, entry.missingToolsMessage)
    }

    expect('profileRefusalHandler' in DeepSeekAcpHost.prototype).toBe(false)
    expect('profileRefusalHandler' in HermesAcpHost.prototype).toBe(false)
  })

  it('guards refusal handlers across a real WatcherAcpSessionHost idle reaper stop, session restart, and disconnect/reconnect', async () => {
    vi.useFakeTimers()
    const dir = await mkdtemp(join(tmpdir(), 'sotto-watcher-guard-'))
    tempDirs.push(dir)
    const host = new FakeWatcherAcpHost(dir)
    const revoke = vi.fn()
    const profile: WatcherLaunchProfile = { ...VALID_PROFILE, revoke }

    await host.connect()
    host.seedWatcherThread('w-1', profile)
    expect(host.profileRefusalHandler('w-1')).toBeUndefined()

    const first = await host.startSession('w-1')
    const firstHandler = host.profileRefusalHandler('w-1')!
    expect(firstHandler).toBeTypeOf('function')

    // 1. Cross a real idle gap so AcpSessionHost's SessionReaper stops the first session, then start a replacement session.
    await vi.advanceTimersByTimeAsync(6_500)
    expect(host.liveConnection('w-1')).toBeUndefined()
    expect(host.closedRpcs).toContain(first.rpc)

    const restarted = await host.startSession('w-1')
    // Stale pre-idle handler must not close or revoke the restarted session.
    firstHandler('stale-after-idle-reap')
    expect(host.liveConnection('w-1')).toBe(restarted)
    expect(revoke).not.toHaveBeenCalled()

    // 2. Capture handler on the restarted session, then run real disconnect() + connect() advancing generation.
    const genBeforeReconnect = host.currentGeneration()
    const preDisconnectHandler = host.profileRefusalHandler('w-1')!
    host.disconnect()
    await host.connect()
    expect(host.currentGeneration()).toBeGreaterThan(genBeforeReconnect)

    const reconnected = await host.startSession('w-1')
    // Stale pre-disconnect handler must not close or revoke the post-reconnect session.
    preDisconnectHandler('stale-after-reconnect')
    expect(host.liveConnection('w-1')).toBe(reconnected)
    expect(revoke).not.toHaveBeenCalled()

    // 3. Active handler on the live post-reconnect session revokes and closes it after a short idle interval.
    const activeHandler = host.profileRefusalHandler('w-1')!
    await vi.advanceTimersByTimeAsync(2_000)
    activeHandler('revoked-live')
    expect(host.liveConnection('w-1')).toBeUndefined()
    expect(host.closedRpcs).toContain(reconnected.rpc)
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledWith('revoked-live')

    host.disconnect()
  })

  it('declines pending requests before closing in WatcherAcpSessionHost.revokeProfile and still revokes and emits when closing throws', () => {
    const order: string[] = []
    const rpc = {
      pid: 123,
      closed: Promise.resolve(),
      close: vi.fn(() => { order.push('close'); throw new Error('close boom') }),
      write: vi.fn(),
      reply: vi.fn(async () => { order.push('decline') }),
    }
    const connection = { rpc, clientRevision: 0, closing: false, watcher: true }
    const thread: AgentThread = {
      id: 'w-1', projectId: 'p-1', title: 'Watcher', workingDirectory: '/repo', modelId: 'm-1',
      runtimeMode: 'approval-required', status: 'running', messages: [],
      requests: [{ id: 'req-1', kind: 'permission', text: 'Allow?', options: [] }],
    }
    const profileRevoke = vi.fn(() => { order.push('revoke') })

    const host = Object.assign(Object.create(WatcherAcpSessionHost.prototype) as {
      revokeProfile(id: string, profile: WatcherLaunchProfile | undefined, reason: string): void
    }, {
      endTurn: vi.fn(() => { order.push('endTurn') }),
      connections: new Map([['w-1', connection]]),
      loaded: { delete: vi.fn() },
      outdated: new Set<string>(),
      log: { release: vi.fn() },
      reaper: { forget: vi.fn() },
      pending: new Map([['req-1', { threadId: 'w-1', wireId: 7, request: thread.requests[0]!, connection }]]),
      declinePending: vi.fn(() => ({ outcome: { outcome: 'cancelled' } })),
      threads: new Map([['w-1', thread]]),
      changed: vi.fn(() => { order.push('changed') }),
      close: (conn: typeof connection) => { conn.closing = true; conn.rpc.close() },
      emit: vi.fn(() => { order.push('emit') }),
    })

    expect(() => host.revokeProfile('w-1', { ...VALID_PROFILE, revoke: profileRevoke }, 'Watcher stopped.')).toThrow('close boom')

    expect(thread.requests).toEqual([])
    expect(thread.status).toBe('error')
    expect(thread.requestNotice).toBe('Watcher stopped.')
    expect(rpc.reply).toHaveBeenCalledWith(7, { outcome: { outcome: 'cancelled' } })
    expect(profileRevoke).toHaveBeenCalledWith('Watcher stopped.')
    expect(order).toEqual(['endTurn', 'decline', 'changed', 'close', 'revoke', 'emit'])

    const directOrder: string[] = []
    expect(() => finishWatcherProfileRevocation({
      thread: undefined,
      reason: 'Revoked.',
      changed: () => directOrder.push('changed'),
      closeProcess: () => directOrder.push('close'),
      profile: { ...VALID_PROFILE, revoke: () => { directOrder.push('revoke'); throw new Error('revoke boom') } },
      emit: () => directOrder.push('emit'),
    })).toThrow('revoke boom')
    expect(directOrder).toEqual(['close', 'revoke', 'emit'])
  })

  it('enforces Watcher permission-mode and remembered-choice guards through WatcherAcpSessionHost', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-watcher-acp-guard-'))
    tempDirs.push(dir)
    const host = new FakeWatcherAcpHost(dir)
    host.useLaunchProfiles({ profileFor: vi.fn(async () => VALID_PROFILE) })
    await host.connect()
    host.seedWatcherThread('w-1', VALID_PROFILE)
    const conn = await host.startSession('w-1')

    // Watcher threads refuse provider-specific permission modes through WatcherAcpSessionHost.assertCommandAccess.
    await expect(host.execute({
      type: 'configure-thread', commandId: 'cmd-w-mode', threadId: 'w-1', providerMode: 'custom-mode',
    })).rejects.toThrow('Choose one of Watcher’s ordinary permission modes.')

    // Watcher threads refuse remembered permission choices through WatcherAcpSessionHost.assertAnswerAccess.
    host.seedPending('w-1', {
      id: 'req-w1', kind: 'permission', text: 'Run?', options: [],
      permissionChoices: [{ id: 'always', label: 'Always allow', kind: 'allow-session' }],
    }, conn)
    await expect(host.execute({
      type: 'answer', commandId: 'cmd-w-ans', threadId: 'w-1', requestId: 'req-w1', answer: '', approved: true, permissionChoice: 'always',
    })).rejects.toThrow('Watcher cannot remember this permission grant. Allow this request once, or deny it.')

    host.disconnect()
    await host.closed()
  })

  it('lists native skills with connection cache, open-and-poll, host fallback, alias re-read, and provider wording', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-watcher-acp-skills-'))
    tempDirs.push(dir)
    const cursorHost = new FakeWatcherAcpHost(join(dir, 'cursor'), 'cursor', 'Cursor')
    const agyHost = new AntigravityAcpHost(join(dir, 'agy'))
    const profileFor = vi.fn<ThreadLaunchProfiles['profileFor']>(async () => undefined)
    cursorHost.useLaunchProfiles({ profileFor })

    // Disconnected error and scope cwd matching; missing alias skips checkLaunchProfile.
    await expect(cursorHost.listThreadSkills('missing', false, { providerId: 'cursor', workingDirectory: '/scope', projectPath: '/scope' }))
      .resolves.toMatchObject({ providerId: 'cursor', cwd: '/scope', status: 'error', error: 'Connect Cursor to read its skills.' })
    await expect(cursorHost.listThreadSkills('missing', false, { providerId: 'antigravity', workingDirectory: '/other', projectPath: '/other' }))
      .resolves.toMatchObject({ providerId: 'cursor', cwd: '', status: 'error' })
    expect(profileFor).not.toHaveBeenCalled()

    await cursorHost.connect()
    await expect(cursorHost.listThreadSkills('missing'))
      .resolves.toMatchObject({ status: 'error', error: 'Cursor has not listed its skills yet. Open a Cursor thread, then try again.' })
    expect((agyHost as unknown as { noSkillsMessage: string }).noSkillsMessage)
      .toBe('Antigravity has not listed its skills yet. Open an Antigravity thread, then try again.')

    // Alias is checked through checkLaunchProfile and re-read after the await.
    cursorHost.seedOrdinaryThread('vanishing', dir)
    profileFor.mockImplementationOnce(async () => { cursorHost.deleteAlias('vanishing'); return undefined })
    await expect(cursorHost.listThreadSkills('vanishing', false, { providerId: 'cursor', workingDirectory: '/fallback-cwd', projectPath: '/fallback-cwd' }))
      .resolves.toMatchObject({ cwd: '/fallback-cwd', status: 'error' })
    expect(profileFor).toHaveBeenCalledWith('vanishing')

    // Open-and-poll path waits for connection.commands arriving after open().
    vi.useFakeTimers()
    cursorHost.seedOrdinaryThread('polled', dir)
    const polledSkill = { name: 'ship', path: 'cursor:/ship', description: 'Ship', scope: 'system' as const, enabled: true, userInvocable: true, invocation: '/ship', nativeSource: 'cursor' }
    const polling = cursorHost.listThreadSkills('polled')
    await vi.advanceTimersByTimeAsync(150)
    const openedConn = cursorHost.liveConnection('polled')
    expect(openedConn).toBeDefined()
    openedConn!.commands = [polledSkill]
    await vi.advanceTimersByTimeAsync(100)
    const fromPoll = await polling
    expect(fromPoll).toMatchObject({ cwd: dir, status: 'ready', skills: [polledSkill] })
    expect(fromPoll.skills[0]).not.toBe(polledSkill)
    vi.useRealTimers()

    // Host fallback is used when the thread has no session commands, and cached connection commands take precedence.
    const fallbackSkill = { name: 'review', path: 'cursor:/review', description: 'Review', scope: 'system' as const, enabled: true, userInvocable: true, invocation: '/review', nativeSource: 'cursor' }
    cursorHost.setFallbackCommands([fallbackSkill])
    const fromFallback = await cursorHost.listThreadSkills('missing')
    expect(fromFallback).toMatchObject({ status: 'ready', skills: [fallbackSkill] })
    expect(fromFallback.skills[0]).not.toBe(fallbackSkill)

    cursorHost.seedOrdinaryThread('t-1', dir)
    const conn = await cursorHost.startSession('t-1')
    const liveSkill = { name: 'plan', path: 'cursor:/plan', description: 'Plan', scope: 'user' as const, enabled: true, userInvocable: true, invocation: '/plan', nativeSource: 'cursor' }
    conn.commands = [liveSkill]
    const fromConn = await cursorHost.listThreadSkills('t-1')
    expect(fromConn).toMatchObject({ cwd: dir, status: 'ready', skills: [liveSkill] })
    expect(fromConn.skills[0]).not.toBe(liveSkill)

    cursorHost.disconnect()
    agyHost.disconnect()
    await cursorHost.closed()
    await agyHost.closed()
  })

  function createShortTextWriter(
    behavior: (receive: (frame: AcpFrame, rpc: AcpShortTextRpc) => void, rpc: AcpShortTextRpc) => Promise<string | void>,
  ) {
    const writes: unknown[] = []
    const replies: Array<{ id: string | number; result: unknown }> = []
    const close = vi.fn()
    const afterClose = vi.fn(async () => undefined)
    let receiveFrame: ((frame: AcpFrame, rpc: AcpShortTextRpc) => void) | undefined
    const rpc: AcpShortTextRpc = {
      pid: 42,
      closed: Promise.resolve(),
      close,
      write: frame => { writes.push(frame) },
      reply: async (id, result) => { replies.push({ id, result }) },
      request: async (method, _params, apply) => {
        if (method === 'session/prompt') {
          const stopReason = await behavior(receiveFrame!, rpc)
          await apply?.({ stopReason: stopReason ?? 'end_turn' })
        }
      },
    }
    return {
      writes, replies, close, afterClose, rpc,
      receive: (frame: AcpFrame) => receiveFrame!(frame, rpc),
      options: (extra: Partial<WatcherShortTextOptions<TestAlias, AcpShortTextRpc, string>> = {}): WatcherShortTextOptions<TestAlias, AcpShortTextRpc, string> => ({
        target: () => 'fake-bin',
        prepare: async () => undefined,
        spawn: (_target, _cwd, _prepared, receive) => { receiveFrame = receive; return rpc },
        startSession: async (_writer, _alias, _cwd, _prepared, setSessionId) => { setSessionId('side-1') },
        afterClose,
        ...extra,
      }),
    }
  }

  it('checks Watcher profile before disconnected or missing-target early returns and orders cwd, generation, and prepare', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-watcher-acp-short-order-'))
    tempDirs.push(dir)
    const host = new FakeWatcherAcpHost(dir, 'cursor', 'Cursor')
    const profileFor = vi.fn<ThreadLaunchProfiles['profileFor']>(async () => undefined)
    host.useLaunchProfiles({ profileFor })
    host.seedOrdinaryThread('t-1', dir)

    // Disconnected and missing target still run checkLaunchProfile first.
    const unused = createShortTextWriter(async () => undefined)
    await expect(host.invokeShortText('t-1', { instruction: 'Name it', material: 'Body' }, undefined, unused.options())).resolves.toBeNull()
    expect(profileFor).toHaveBeenCalledTimes(1)

    await host.connect()
    await expect(host.invokeShortText('t-1', { instruction: 'Name it', material: 'Body' }, undefined, unused.options({ target: () => undefined }))).resolves.toBeNull()
    expect(profileFor).toHaveBeenCalledTimes(2)

    // Watcher threads refuse non-allowed purposes before spawning, and allow next-prompt.
    profileFor.mockImplementation(async id => id === 'w-1' ? VALID_PROFILE : undefined)
    host.seedWatcherThread('w-1', VALID_PROFILE, dir)
    const spawnSpy = vi.fn(unused.options().spawn)
    await expect(host.invokeShortText('w-1', { purpose: 'thread-title', instruction: 'Name it', material: 'Body' }, undefined, unused.options({ spawn: spawnSpy }))).resolves.toBeNull()
    expect(spawnSpy).not.toHaveBeenCalled()
    const watcherAllowed = createShortTextWriter(async (receive, rpc) => {
      receive({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'side-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Next prompt' } } } }, rpc)
    })
    await expect(host.invokeShortText('w-1', { purpose: 'next-prompt', instruction: 'Draft next', material: 'Body' }, undefined, watcherAllowed.options())).resolves.toBe('Next prompt')

    // Ordering: existingWorkingDirectory -> assertGeneration -> prepare (including generation change during prepare).
    const order: string[] = []
    const cwdSpy = vi.spyOn(threadWorktrees, 'existingWorkingDirectory').mockImplementation(async p => { order.push('cwd'); return p })
    try {
      await expect(host.invokeShortText('t-1', { instruction: 'Name it', material: 'Body' }, undefined, unused.options({
        prepare: async generation => {
          order.push('prepare')
          host.bumpGeneration()
          host.assertCurrentGeneration(generation)
        },
      }))).rejects.toBeInstanceOf(TestWatcherUncertain)
      expect(order).toEqual(['cwd', 'prepare'])
    } finally { cwdSpy.mockRestore() }

    host.disconnect()
    await host.closed()
  })

  it('trims short text, cancels on tool calls or non-end_turn, and honours stopBeforeSession', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-watcher-acp-short-frames-'))
    tempDirs.push(dir)
    const host = new FakeWatcherAcpHost(dir, 'cursor', 'Cursor')
    await host.connect()
    host.seedOrdinaryThread('t-1', dir)

    const ok = createShortTextWriter(async (receive, rpc) => {
      receive({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'side-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '  Short ' } } } }, rpc)
      receive({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'side-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'title \n' } } } }, rpc)
    })
    await expect(host.invokeShortText('t-1', { instruction: 'Name it', material: 'Body' }, undefined, ok.options())).resolves.toBe('Short title')
    expect(ok.close).toHaveBeenCalledOnce()
    expect(ok.afterClose).toHaveBeenCalledWith(ok.rpc, 'side-1')

    const nonEndTurn = createShortTextWriter(async (receive, rpc) => {
      receive({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'side-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Cut' } } } }, rpc)
      return 'max_tokens'
    })
    await expect(host.invokeShortText('t-1', { instruction: 'Name it', material: 'Body' }, undefined, nonEndTurn.options())).resolves.toBeNull()

    const toolCall = createShortTextWriter(async (receive, rpc) => {
      receive({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'side-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial' } } } }, rpc)
      receive({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'side-1', update: { sessionUpdate: 'tool_call' } } }, rpc)
      receive({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'side-1', update: { sessionUpdate: 'tool_call_update' } } }, rpc)
    })
    await expect(host.invokeShortText('t-1', { instruction: 'Name it', material: 'Body' }, undefined, toolCall.options())).resolves.toBeNull()
    expect(toolCall.writes).toEqual([{ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'side-1' } }])

    for (const stopBeforeSession of [true, false]) {
      const preSession = createShortTextWriter(async (receive, rpc) => {
        receive({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'side-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Kept' } } } }, rpc)
      })
      const result = await host.invokeShortText('t-1', { instruction: 'Name it', material: 'Body' }, undefined, preSession.options({
        stopBeforeSession,
        startSession: async (_writer, _alias, _cwd, _prepared, setSessionId) => {
          preSession.receive({ jsonrpc: '2.0', id: 11, method: 'session/request_permission', params: {} })
          setSessionId('side-1')
        },
      }))
      expect(preSession.replies).toEqual([{ id: 11, result: { outcome: { outcome: 'cancelled' } } }])
      expect(result).toBe(stopBeforeSession ? null : 'Kept')
    }

    host.disconnect()
    await host.closed()
  })

  it('handles pre-abort, mid-call abort, SIDE_WRITING_TIMEOUT_MS timeout, and wrapped errors with cleanup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-watcher-acp-short-abort-'))
    tempDirs.push(dir)
    const host = new FakeWatcherAcpHost(dir, 'cursor', 'Cursor')
    await host.connect()
    host.seedOrdinaryThread('t-1', dir)

    // Pre-aborted signal returns null and still runs cleanup.
    const preAborted = createShortTextWriter(async () => undefined)
    await expect(host.invokeShortText('t-1', { instruction: 'Name it', material: 'Body' }, AbortSignal.abort(), preAborted.options())).resolves.toBeNull()
    expect(preAborted.close).toHaveBeenCalledOnce()
    expect(preAborted.afterClose).toHaveBeenCalledWith(preAborted.rpc, undefined)

    // Mid-call abort closes the writer, swallows the close error, and returns null.
    const controller = new AbortController()
    let rejectPrompt!: (error: Error) => void
    const midAbort = createShortTextWriter(() => new Promise<void>((_resolve, reject) => { rejectPrompt = reject }))
    midAbort.close.mockImplementation(() => rejectPrompt(new Error('closed on abort')))
    const pendingAbort = host.invokeShortText('t-1', { instruction: 'Name it', material: 'Body' }, controller.signal, midAbort.options())
    await vi.waitFor(() => expect(rejectPrompt).toBeTypeOf('function'))
    controller.abort()
    await expect(pendingAbort).resolves.toBeNull()
    expect(midAbort.afterClose).toHaveBeenCalledWith(midAbort.rpc, 'side-1')

    // Timeout closes the writer after SIDE_WRITING_TIMEOUT_MS and wraps the error.
    vi.useFakeTimers()
    const cwdSpy = vi.spyOn(threadWorktrees, 'existingWorkingDirectory').mockResolvedValue(dir)
    try {
      let rejectTimeout!: (error: Error) => void
      const timedOut = createShortTextWriter(() => new Promise<void>((_resolve, reject) => { rejectTimeout = reject }))
      timedOut.close.mockImplementation(() => rejectTimeout(new Error('closed on timeout')))
      const pendingTimeout = host.invokeShortText('t-1', { instruction: 'Name it', material: 'Body' }, undefined, timedOut.options())
      const timeoutHandled = expect(pendingTimeout).rejects.toMatchObject({ message: 'Cursor could not write this text. Nothing else changed.' })
      await vi.advanceTimersByTimeAsync(SIDE_WRITING_TIMEOUT_MS)
      await timeoutHandled
      expect(timedOut.afterClose).toHaveBeenCalledWith(timedOut.rpc, 'side-1')
    } finally {
      cwdSpy.mockRestore()
      vi.useRealTimers()
    }

    // Non-abort errors wrap with the provider's plain-English message and preserve cause.
    const boom = new Error('wire broken')
    const failed = createShortTextWriter(async () => { throw boom })
    await expect(host.invokeShortText('t-1', { instruction: 'Name it', material: 'Body' }, undefined, failed.options()))
      .rejects.toMatchObject({ message: 'Cursor could not write this text. Nothing else changed.', cause: boom })
    expect(failed.afterClose).toHaveBeenCalledWith(failed.rpc, 'side-1')

    host.disconnect()
    await host.closed()
  })
})
