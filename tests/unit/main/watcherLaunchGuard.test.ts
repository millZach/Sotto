import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentThread } from '../../../src/shared/agents'
import { AntigravityAcpHost } from '../../../src/main/agents/antigravity'
import { AntigravityUncertain } from '../../../src/main/agents/antigravityRpc'
import { CursorAcpHost } from '../../../src/main/agents/cursor'
import { CursorUncertain } from '../../../src/main/agents/cursorRpc'
import { DeepSeekAcpHost } from '../../../src/main/agents/deepseek'
import { GrokAcpHost } from '../../../src/main/agents/grok'
import { GrokUncertain } from '../../../src/main/agents/grokRpc'
import { HermesAcpHost } from '../../../src/main/agents/hermes'
import type { ThreadLaunchProfiles, WatcherLaunchProfile } from '../../../src/main/agents/host'
import { MuseMspHost } from '../../../src/main/agents/muse'
import { MuseUncertain } from '../../../src/main/agents/museRpc'
import { SessionReaper } from '../../../src/main/agents/sessionReaper'
import {
  createWatcherProfileRefusalHandler,
  finishWatcherProfileRevocation,
  resolveWatcherLaunchProfile,
  verifyWatcherLaunchProfile,
  WatcherAcpSessionHost,
  type WatcherLaunchContext,
} from '../../../src/main/agents/watcherLaunchGuard'
import { WatcherProfileRefusal } from '../../../src/main/agents/watcherProfile'

const VALID_PROFILE: WatcherLaunchProfile = {
  kind: 'watcher',
  server: { name: 'sotto_threads', type: 'http', url: 'http://127.0.0.1:43210/mcp', headers: [{ name: 'Authorization', value: 'Bearer test-token' }] },
  toolNames: ['list_threads'],
  revoke: vi.fn(),
}

interface FakeRpc { readonly tag: string }
interface FakeEntry { readonly rpc: FakeRpc; readonly watcher: boolean }

function createHarness(initialProfile: WatcherLaunchProfile | undefined = VALID_PROFILE) {
  let generation = 1
  const profileFor = vi.fn<ThreadLaunchProfiles['profileFor']>().mockResolvedValue(initialProfile)
  let launchProfiles: ThreadLaunchProfiles | undefined = { profileFor }
  const knownLaunchProfiles = new Map<string, WatcherLaunchProfile>()
  const entries = new Map<string, FakeEntry>()
  const revokeProfile = vi.fn()
  const assertGeneration = vi.fn((expected: number) => {
    if (expected !== generation) throw new Error('generation-changed')
  })

  const context: WatcherLaunchContext<FakeEntry, FakeRpc> = {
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
  connections?: Map<string, { readonly rpc: { readonly tag: string }; readonly watcher: boolean }>
  processes?: Map<string, { readonly rpc: { readonly tag: string }; readonly watcher: boolean }>
  state: { readonly name: string }
  revokeProfile: ReturnType<typeof vi.fn>
  launchProfile(id: string, rpc?: unknown): Promise<WatcherLaunchProfile | undefined>
  checkLaunchProfile(id: string): Promise<WatcherLaunchProfile | undefined>
}

describe('watcherLaunchGuard', () => {
  afterEach(() => {
    vi.useRealTimers()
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
    const entry1: FakeEntry = { rpc: { tag: 'rpc-1' }, watcher: true }
    h.entries.set('w-1', entry1)
    await resolveWatcherLaunchProfile(h.context, 'w-1')

    // Admission revoked -> throws WatcherProfileRefusal and revokes running entry
    h.profileFor.mockResolvedValueOnce(undefined)
    await expect(resolveWatcherLaunchProfile(h.context, 'w-1')).rejects.toBeInstanceOf(WatcherProfileRefusal)
    expect(h.revokeProfile).toHaveBeenCalledTimes(1)
    expect(h.revokeProfile).toHaveBeenCalledWith('w-1', VALID_PROFILE, 'Watcher’s tools are no longer admitted. Its session was stopped. Reopen Watcher to recover.')

    // Invalid profile URL -> throws WatcherProfileRefusal and revokes
    h.revokeProfile.mockClear()
    h.profileFor.mockResolvedValueOnce({
      ...VALID_PROFILE,
      server: { ...VALID_PROFILE.server, url: 'https://remote.example/mcp' },
    })
    await expect(resolveWatcherLaunchProfile(h.context, 'w-1')).rejects.toBeInstanceOf(WatcherProfileRefusal)
    expect(h.revokeProfile).toHaveBeenCalledTimes(1)

    // Lookup rejection when entry was replaced (without passing rpc) -> refuses caller but leaves replacement alive
    h.revokeProfile.mockClear()
    const entry2: FakeEntry = { rpc: { tag: 'rpc-2' }, watcher: true }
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
    const entry1: FakeEntry = { rpc: { tag: 'rpc-1' }, watcher: true }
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

  it('stops a live non-Watcher process during verifyWatcherLaunchProfile, but never revokes a replacement Watcher process', async () => {
    const h = createHarness(VALID_PROFILE)
    h.entries.set('w-1', { rpc: { tag: 'rpc-ordinary' }, watcher: false })

    await expect(verifyWatcherLaunchProfile(h.context, 'w-1')).rejects.toThrow('Started without Watcher tools.')
    expect(h.revokeProfile).toHaveBeenCalledWith('w-1', VALID_PROFILE, 'Started without Watcher tools.')

    // If an ordinary process was replaced by a genuine Watcher process before profileFor settled, the replacement survives.
    h.revokeProfile.mockClear()
    const replacement: FakeEntry = { rpc: { tag: 'rpc-watcher' }, watcher: true }
    h.profileFor.mockImplementationOnce(async () => {
      h.entries.set('w-1', replacement)
      return VALID_PROFILE
    })
    await expect(verifyWatcherLaunchProfile(h.context, 'w-1')).resolves.toBe(VALID_PROFILE)
    expect(h.revokeProfile).not.toHaveBeenCalled()
    expect(h.entries.get('w-1')).toBe(replacement)
  })

  it('preserves exact microtask settlement order without extra awaits on adapter launchProfile', async () => {
    let resolveProfile!: (value: WatcherLaunchProfile | undefined) => void
    const pending = new Promise<WatcherLaunchProfile | undefined>(resolve => { resolveProfile = resolve })
    const host = Object.assign(Object.create(CursorAcpHost.prototype) as AdapterGuardSurface, {
      generation: 1,
      launchProfiles: { profileFor: () => pending },
      knownLaunchProfiles: new Map<string, WatcherLaunchProfile>(),
      connections: new Map(),
      state: { name: 'Cursor' },
      revokeProfile: vi.fn(),
    })

    const order: string[] = []
    const check = host.launchProfile('w-1').then(() => { order.push('launchProfile-settled') })
    resolveProfile(VALID_PROFILE)
    // One microtask after resolveProfile settles `await resolver?.profileFor(id)`; a second microtask runs `.then`.
    queueMicrotask(() => {
      order.push('microtask-1')
      queueMicrotask(() => { order.push('microtask-2') })
    })
    await check
    expect(order.indexOf('launchProfile-settled')).toBeLessThan(order.indexOf('microtask-2'))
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
      const map = new Map<string, { readonly rpc: { readonly tag: string }; readonly watcher: boolean }>()
      const host = Object.assign(Object.create(entry.prototype) as AdapterGuardSurface, {
        generation: 1,
        launchProfiles: { profileFor },
        knownLaunchProfiles: new Map<string, WatcherLaunchProfile>(),
        [entry.mapField]: map,
        state: { name: entry.name },
        revokeProfile: vi.fn(),
      })

      // Connection changed across async lookup -> exact provider Uncertain class + message
      profileFor.mockImplementationOnce(async () => {
        host.generation += 1
        return VALID_PROFILE
      })
      const changedError = await host.launchProfile('w-1').catch((err: unknown) => err)
      expect(changedError).toBeInstanceOf(entry.uncertainClass)
      expect((changedError as Error).message).toBe(entry.changedMessage)

      // Live non-Watcher process -> exact WatcherProfileRefusal message
      map.set('w-1', { rpc: { tag: 'ordinary' }, watcher: false })
      profileFor.mockResolvedValueOnce(VALID_PROFILE)
      const missingError = await host.checkLaunchProfile('w-1').catch((err: unknown) => err)
      expect(missingError).toBeInstanceOf(WatcherProfileRefusal)
      expect((missingError as Error).message).toBe(entry.missingToolsMessage)
      expect(host.revokeProfile).toHaveBeenCalledWith('w-1', VALID_PROFILE, entry.missingToolsMessage)
    }

    // OwnServerAcpHost subclasses (DeepSeek, Hermes) do not inherit Watcher profile refusal handlers.
    expect('profileRefusalHandler' in DeepSeekAcpHost.prototype).toBe(false)
    expect('profileRefusalHandler' in HermesAcpHost.prototype).toBe(false)
  })

  it('guards refusal handlers across an idle reaper gap, session restart, and reconnect', async () => {
    vi.useFakeTimers()
    const h = createHarness(VALID_PROFILE)
    expect(createWatcherProfileRefusalHandler(h.context, 'missing')).toBeUndefined()

    const stopped: string[] = []
    const reaper = new SessionReaper({
      sweepEveryMs: 1_000,
      idleAfterMs: 5_000,
      isWatched: () => false,
      isBusy: () => false,
      stop: id => {
        stopped.push(id)
        h.entries.delete(id)
      },
    })

    reaper.start()
    const first: FakeEntry = { rpc: { tag: 'rpc-1' }, watcher: true }
    h.entries.set('w-1', first)
    h.knownLaunchProfiles.set('w-1', VALID_PROFILE)
    reaper.touch('w-1')
    const firstHandler = createWatcherProfileRefusalHandler(h.context, 'w-1')!

    // Cross an idle gap so the reaper stops the first session, then start a replacement session.
    await vi.advanceTimersByTimeAsync(6_500)
    expect(stopped).toEqual(['w-1'])
    expect(h.entries.has('w-1')).toBe(false)

    const replacement: FakeEntry = { rpc: { tag: 'rpc-2' }, watcher: true }
    h.entries.set('w-1', replacement)
    reaper.touch('w-1')

    // Late refusal on the pre-idle session must not touch the replacement session.
    firstHandler('stale-after-idle-restart')
    expect(h.revokeProfile).not.toHaveBeenCalled()
    expect(h.entries.get('w-1')).toBe(replacement)

    // Active handler for the replacement session fires across a short idle interval while still alive.
    const replacementHandler = createWatcherProfileRefusalHandler(h.context, 'w-1')!
    await vi.advanceTimersByTimeAsync(2_000)
    replacementHandler('revoked-live')
    expect(h.revokeProfile).toHaveBeenCalledTimes(1)
    expect(h.revokeProfile).toHaveBeenLastCalledWith('w-1', VALID_PROFILE, 'revoked-live')

    // After a reconnect (generation bump), the old handler is a no-op.
    h.bumpGeneration()
    replacementHandler('stale-after-reconnect')
    expect(h.revokeProfile).toHaveBeenCalledTimes(1)

    reaper.dispose()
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
    // Pending requests are declined BEFORE close(), and profile.revoke() + emit() still run even when close() throws.
    expect(order).toEqual(['endTurn', 'decline', 'changed', 'close', 'revoke', 'emit'])

    // Direct helper check when revoke throws: emit still runs in nested finally.
    const directOrder: string[] = []
    expect(() => finishWatcherProfileRevocation(
      undefined,
      'Revoked.',
      () => directOrder.push('changed'),
      () => directOrder.push('close'),
      { ...VALID_PROFILE, revoke: () => { directOrder.push('revoke'); throw new Error('revoke boom') } },
      () => directOrder.push('emit'),
    )).toThrow('revoke boom')
    expect(directOrder).toEqual(['close', 'revoke', 'emit'])
  })
})
