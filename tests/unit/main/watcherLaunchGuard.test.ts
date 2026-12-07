import { describe, expect, it, vi } from 'vitest'
import type { AgentThread } from '../../../src/shared/agents'
import type { ThreadLaunchProfiles, WatcherLaunchProfile } from '../../../src/main/agents/host'
import {
  createWatcherProfileRefusalHandler,
  finishWatcherProfileRevocation,
  resolveWatcherLaunchProfile,
  verifyWatcherLaunchProfile,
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

describe('watcherLaunchGuard', () => {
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

  it('refuses and revokes when a previously admitted Watcher thread loses admission or returns an invalid profile', async () => {
    const h = createHarness(VALID_PROFILE)
    const entry: FakeEntry = { rpc: { tag: 'rpc-1' }, watcher: true }
    h.entries.set('w-1', entry)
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

    // Lookup rejection -> wraps into WatcherProfileRefusal and still throws even if revokeProfile fails
    h.revokeProfile.mockImplementationOnce(() => { throw new Error('cleanup boom') })
    h.profileFor.mockRejectedValueOnce(new Error('store offline'))
    await expect(resolveWatcherLaunchProfile(h.context, 'w-1')).rejects.toThrow('Watcher’s saved profile could not be verified.')
  })

  it('throws profileCheckChanged without revoking across a reconnect, resolver swap, or replaced RPC', async () => {
    // 1. Reconnect (generation bump) during async profile lookup
    const h1 = createHarness(VALID_PROFILE)
    const entry1: FakeEntry = { rpc: { tag: 'rpc-1' }, watcher: true }
    h1.entries.set('w-1', entry1)
    h1.profileFor.mockImplementationOnce(async () => {
      h1.bumpGeneration()
      return VALID_PROFILE
    })
    await expect(resolveWatcherLaunchProfile(h1.context, 'w-1')).rejects.toThrow('profile-check-changed')
    expect(h1.revokeProfile).not.toHaveBeenCalled()

    // 2. Resolver swap during async rejection
    const h2 = createHarness(VALID_PROFILE)
    h2.entries.set('w-1', entry1)
    h2.profileFor.mockImplementationOnce(async () => {
      h2.setLaunchProfiles({ profileFor: vi.fn() })
      throw new Error('stale rejection')
    })
    await expect(resolveWatcherLaunchProfile(h2.context, 'w-1')).rejects.toThrow('profile-check-changed')
    expect(h2.revokeProfile).not.toHaveBeenCalled()

    // 3. Process replaced (different RPC) across async lookup when checking a specific RPC
    const h3 = createHarness(VALID_PROFILE)
    h3.entries.set('w-1', entry1)
    h3.profileFor.mockImplementationOnce(async () => {
      h3.entries.set('w-1', { rpc: { tag: 'rpc-2' }, watcher: true })
      return VALID_PROFILE
    })
    await expect(resolveWatcherLaunchProfile(h3.context, 'w-1', entry1.rpc)).rejects.toThrow('profile-check-changed')
    expect(h3.revokeProfile).not.toHaveBeenCalled()
  })

  it('stops and revokes a live process started without Watcher tools during verifyWatcherLaunchProfile', async () => {
    const h = createHarness(VALID_PROFILE)
    h.entries.set('w-1', { rpc: { tag: 'rpc-ordinary' }, watcher: false })

    await expect(verifyWatcherLaunchProfile(h.context, 'w-1')).rejects.toThrow('Started without Watcher tools.')
    expect(h.revokeProfile).toHaveBeenCalledWith('w-1', VALID_PROFILE, 'Started without Watcher tools.')
  })

  it('fires profile refusal handlers only while generation and process entry still match across idle/reconnect/restart', () => {
    const h = createHarness(VALID_PROFILE)
    expect(createWatcherProfileRefusalHandler(h.context, 'missing')).toBeUndefined()

    const first: FakeEntry = { rpc: { tag: 'rpc-1' }, watcher: true }
    h.entries.set('w-1', first)
    h.knownLaunchProfiles.set('w-1', VALID_PROFILE)
    const handler = createWatcherProfileRefusalHandler(h.context, 'w-1')!

    // Active entry + same generation -> revokes
    handler('revoked-live')
    expect(h.revokeProfile).toHaveBeenCalledTimes(1)
    expect(h.revokeProfile).toHaveBeenLastCalledWith('w-1', VALID_PROFILE, 'revoked-live')

    // After process restart (new entry) -> old handler is a no-op
    const restarted: FakeEntry = { rpc: { tag: 'rpc-2' }, watcher: true }
    h.entries.set('w-1', restarted)
    handler('stale-after-restart')
    expect(h.revokeProfile).toHaveBeenCalledTimes(1)

    // New handler on restarted entry, then reconnect (generation bump) -> stale handler is a no-op
    const restartedHandler = createWatcherProfileRefusalHandler(h.context, 'w-1')!
    h.bumpGeneration()
    restartedHandler('stale-after-reconnect')
    expect(h.revokeProfile).toHaveBeenCalledTimes(1)
  })

  it('marks the thread errored, closes the process, revokes profile, and always emits in finishWatcherProfileRevocation', () => {
    const thread: AgentThread = {
      id: 'w-1', projectId: 'p-1', title: 'Watcher', workingDirectory: '/repo', modelId: 'm-1',
      runtimeMode: 'approval-required', status: 'running', messages: [],
      requests: [{ id: 'req-1', kind: 'permission', text: 'Allow?', options: [] }],
    }
    const order: string[] = []
    const revoke = vi.fn(() => { order.push('revoke'); throw new Error('revoke failed') })

    expect(() => finishWatcherProfileRevocation(
      thread,
      'Watcher stopped.',
      () => order.push('changed'),
      () => order.push('close'),
      { ...VALID_PROFILE, revoke },
      () => order.push('emit'),
    )).toThrow('revoke failed')

    expect(thread.requests).toEqual([])
    expect(thread.status).toBe('error')
    expect(thread.requestNotice).toBe('Watcher stopped.')
    expect(order).toEqual(['changed', 'close', 'revoke', 'emit'])
  })
})
