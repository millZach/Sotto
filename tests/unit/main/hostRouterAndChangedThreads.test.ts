import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { DesktopHostRouter, type DesktopHostConnection } from '../../../src/main/hosts/desktopHostRouter'
import { emptyDesktopState } from '../../../src/main/hosts/inactiveLocalHost'
import { desktopWindowClient, type CoordinationViewsChange, type DelegationViewsChange } from '../../../src/main/agents/hostService'
import { REMOTE_COMPOSE_UNSAVED, SocketHostService } from '../../../src/main/agents/socketHostService'
import type { AgentCommand, AgentState, AgentThread } from '../../../src/shared/agents'
import type { DetachedRunElsewhere } from '../../../src/shared/agentMonitoring'
import type { BrowserEvent } from '../../../src/shared/browser'
import { hostEntityKey } from '../../../src/shared/clientIdentity'
import type { HostBrowserFrame } from '../../../src/shared/hostBrowser'
import type { NextPromptEntry } from '../../../src/shared/nextPrompt'
import type { CoordinationRead } from '../../../src/shared/threadCoordination'
import type { DelegationsRead } from '../../../src/shared/delegation'
import type { WatcherHostProjection } from '../../../src/shared/watcherHost'
import { deferred } from '../../fixtures/deferred'

const LOCAL = '11111111-1111-4111-8111-111111111111'
const REMOTE = '22222222-2222-4222-8222-222222222222'
const AT = '2026-12-06T00:00:00.000Z'

function makeThread(id: string, patch: Partial<AgentThread> = {}): AgentThread {
  return {
    id,
    hostId: REMOTE,
    projectId: 'project',
    providerId: 'codex',
    title: `Thread ${id}`,
    modelId: 'codex:model',
    status: 'idle',
    updatedAt: AT,
    messages: [],
    requests: [],
    ...patch,
  }
}

function makeBaseState(hostId: string, threads: AgentThread[]): AgentState {
  const state = emptyDesktopState(hostId)
  state.host.connected = true
  state.connection = 'connected'
  state.host.models = [{
    id: 'codex:model',
    name: 'Model',
    provider: 'Codex',
    providerId: 'codex',
    ready: true,
  }]
  state.host.projects = [{ id: 'project', hostId, providerId: 'codex', title: 'Project', path: '/repo' }]
  state.host.threads = threads.map(thread => ({ ...thread, hostId }))
  return state
}

describe('DesktopHostRouter session identity across rename, remove, and replace', () => {
  it('keeps remote push subscriptions alive across rename while rejecting stale callbacks after remove and re-add', () => {
    const router = new DesktopHostRouter(emptyDesktopState, { crossMachineWork: true })
    const remoteState = makeBaseState(REMOTE, [makeThread('t-1')])

    let fireShell: ((state: AgentState) => void) | undefined
    let fireWatcher: ((projection?: WatcherHostProjection) => void) | undefined
    let fireDelegation: ((change: DelegationViewsChange) => void) | undefined
    let fireCoordination: ((change: CoordinationViewsChange) => void) | undefined
    let fireCheckQueue: (() => void) | undefined
    let fireNextPrompt: ((entry: NextPromptEntry) => void) | undefined
    let fireBrowser: ((change: BrowserEvent) => void) | undefined
    let fireBrowserFrame: ((frame: HostBrowserFrame) => void) | undefined
    let fireRuns: (() => void) | undefined
    const runs: DetachedRunElsewhere[] = [{
      marks: [{ name: 'CODEX_THREAD_ID', value: 't-1' }],
      work: { id: 'run-1', label: 'npm test', type: 'detached-run', startedAt: AT },
    }]

    const delegationReads = vi.fn(async (threadId: string) => ({ threadId, delegations: [], received: [] }))
    const coordinationReads = vi.fn(async (threadId: string) => ({ threadId, sent: [], received: [] }))

    // Return no-op unsubscribers so session-run checks alone must block late callbacks after remove()+re-add().
    const sharedService: DesktopHostConnection['service'] = {
      shell: () => remoteState,
      subscribe: listener => { fireShell = listener; return () => undefined },
      subscribeWatcher: listener => { fireWatcher = listener; return () => undefined },
      command: async () => remoteState,
      supportsDelegationViews: true,
      supportsCoordinationViews: true,
      supportsDetachedRunsElsewhere: true,
      delegationViews: delegationReads,
      coordinationViews: coordinationReads,
      subscribeDelegationViews: listener => { fireDelegation = listener; return () => undefined },
      subscribeCoordinationViews: listener => { fireCoordination = listener; return () => undefined },
      subscribeCheckQueue: listener => { fireCheckQueue = listener; return () => undefined },
      subscribeNextPrompts: listener => { fireNextPrompt = listener; return () => undefined },
      subscribeDetachedRunsElsewhere: listener => { fireRuns = listener; return () => undefined },
      detachedRunsElsewhere: () => runs,
    }

    const connection: DesktopHostConnection = {
      hostId: REMOTE,
      name: 'Forge',
      kind: 'remote',
      service: sharedService,
      detail: async threadId => ({ threadId, revision: 1, messages: [] }),
      preview: () => null,
      subscribeBrowser: listener => { fireBrowser = listener; return () => undefined },
      subscribeBrowserFrames: listener => { fireBrowserFrame = listener; return () => undefined },
    }

    const shellEvents: AgentState[] = []
    let watcherEvents = 0
    const delegationEvents: string[][] = []
    const coordinationEvents: string[][] = []
    let checkQueueCount = 0
    const nextPromptEvents: NextPromptEntry[] = []
    const browserEvents: BrowserEvent[] = []
    const frameEvents: HostBrowserFrame[] = []
    const runEvents: Array<{ hostId: string; name: string; count: number }> = []

    router.subscribe(state => shellEvents.push(state))
    router.watcherHosts().subscribe(() => { watcherEvents++ })
    router.subscribeDelegationViews(ids => delegationEvents.push([...ids]))
    router.subscribeCoordinationViews(ids => coordinationEvents.push([...ids]))
    router.subscribeCheckQueues(() => { checkQueueCount++ })
    router.subscribeNextPrompts(entry => nextPromptEvents.push(entry))
    router.subscribeBrowser(change => browserEvents.push(change))
    router.subscribeBrowserFrames(frame => frameEvents.push(frame))
    router.subscribeDetachedRunsElsewhere((hostId, name, reported) => {
      runEvents.push({ hostId, name, count: reported.length })
    })

    router.add(connection)
    const oldShell = fireShell!
    const oldWatcher = fireWatcher!
    const oldDelegation = fireDelegation!
    const oldCoordination = fireCoordination!
    const oldCheckQueue = fireCheckQueue!
    const oldNextPrompt = fireNextPrompt!
    const oldBrowser = fireBrowser!
    const oldBrowserFrame = fireBrowserFrame!
    const oldRuns = fireRuns!

    // Rename replaces entry.connection with a new wrapper carrying the updated name.
    router.rename(REMOTE, 'Forge Renamed')
    const watcherBefore = watcherEvents

    oldWatcher()
    oldDelegation({ threadIds: ['t-1'] })
    oldCoordination({ threadIds: ['t-1'] })
    oldCheckQueue()
    oldNextPrompt({ threadId: 't-1', afterUserMessageId: 'm-1', prompt: { headline: 'Ship it', ghost: 'Ship it', suggestions: [], answers: [] } })
    oldBrowser({ type: 'page-closed', pageId: 'page-1' } as unknown as BrowserEvent)
    oldBrowserFrame({ pageId: 'page-1', data: 'abc', width: 100, height: 100 } as unknown as HostBrowserFrame)
    oldRuns()

    expect(watcherEvents).toBe(watcherBefore + 1)
    expect(delegationEvents.some(ids => ids.includes(hostEntityKey(REMOTE, 't-1')))).toBe(true)
    expect(coordinationEvents.some(ids => ids.includes(hostEntityKey(REMOTE, 't-1')))).toBe(true)
    expect(checkQueueCount).toBeGreaterThanOrEqual(1)
    expect(nextPromptEvents).toHaveLength(1)
    expect(nextPromptEvents[0]?.threadId).toBe(hostEntityKey(REMOTE, 't-1'))
    expect(browserEvents).toHaveLength(1)
    expect(frameEvents).toHaveLength(1)
    expect(runEvents.at(-1)).toEqual({ hostId: REMOTE, name: 'Forge Renamed', count: 1 })

    // Remove and re-add even with the same service object: stale callbacks from the prior session must be ignored.
    router.remove(REMOTE)
    router.add({ ...connection, name: 'Forge Session 2' })
    const shellsAfterReadd = shellEvents.length
    const watcherAfterReadd = watcherEvents
    const checksAfterReadd = checkQueueCount
    const promptsAfterReadd = nextPromptEvents.length
    const browsersAfterReadd = browserEvents.length
    const framesAfterReadd = frameEvents.length

    oldShell(makeBaseState(REMOTE, [makeThread('t-stale')]))
    oldWatcher()
    oldCheckQueue()
    oldNextPrompt({ threadId: 't-1', afterUserMessageId: 'm-2', prompt: { headline: 'Stale prompt', ghost: 'Stale prompt', suggestions: [], answers: [] } })
    oldBrowser({ type: 'page-closed', pageId: 'page-stale' } as unknown as BrowserEvent)
    oldBrowserFrame({ pageId: 'page-stale', data: 'xyz', width: 10, height: 10 } as unknown as HostBrowserFrame)

    expect(shellEvents).toHaveLength(shellsAfterReadd)
    expect(watcherEvents).toBe(watcherAfterReadd)
    expect(checkQueueCount).toBe(checksAfterReadd)
    expect(nextPromptEvents).toHaveLength(promptsAfterReadd)
    expect(browserEvents).toHaveLength(browsersAfterReadd)
    expect(frameEvents).toHaveLength(framesAfterReadd)

    // Meanwhile callbacks registered for the new session still deliver cleanly.
    fireCheckQueue!()
    fireWatcher!()
    expect(checkQueueCount).toBe(checksAfterReadd + 1)
    expect(watcherEvents).toBe(watcherAfterReadd + 1)
    router.dispose()
  })

  it('preserves in-flight usage reads, thread creation follow-up, and answer recovery deduplication across rename', async () => {
    const router = new DesktopHostRouter(emptyDesktopState)
    const remoteState = makeBaseState(REMOTE, [makeThread('t-existing')])
    const usageGate = deferred<{ status: 'ready'; quotas: [] }>()
    const createGate = deferred<AgentState>()
    const refreshStarted = deferred<void>()
    const refreshGate = deferred<void>()
    const delegationGate = deferred<DelegationsRead>()
    const coordinationGate = deferred<CoordinationRead>()
    const commands: AgentCommand[] = []
    const refreshCalls = vi.fn(async () => {
      refreshStarted.resolve()
      await refreshGate.promise
    })

    const connection: DesktopHostConnection = {
      hostId: REMOTE,
      name: 'Forge',
      kind: 'remote',
      service: {
        shell: () => remoteState,
        subscribe: () => () => undefined,
        supportsUsage: true,
        supportsDelegationViews: true,
        supportsCoordinationViews: true,
        delegationViews: async () => await delegationGate.promise,
        coordinationViews: async () => await coordinationGate.promise,
        usageRead: async () => await usageGate.promise,
        usageRefresh: async () => ({ status: 'ready', quotas: [] }),
        usageClear: async () => ({ status: 'cleared', metadata: { startedAt: AT, revision: 1, generation: 1, legacySeedCompleted: true } }),
        command: async (cmd: AgentCommand) => {
          commands.push(cmd)
          if (cmd.type === 'create-thread') {
            remoteState.host.threads = [...remoteState.host.threads, makeThread(cmd.threadId!, { projectId: cmd.projectId })]
            return await createGate.promise
          }
          return remoteState
        },
      },
      refreshRequestAnswer: refreshCalls,
      detail: async threadId => ({ threadId, revision: 1, messages: [] }),
      preview: () => null,
    }

    router.add(connection)
    router.select(REMOTE)

    const drafts = {
      heldThreadAnswers: async () => [{
        decisionId: 'decision-1',
        revision: 1,
        selections: {},
        held: true,
        target: {
          kind: 'thread' as const,
          ownerId: hostEntityKey(REMOTE, 't-existing'),
          providerId: 'codex' as const,
          requestId: 'req-1',
          questions: [{ id: 'q-1', question: 'Continue?', options: [], multiSelect: false, allowFreeText: true }],
        },
      }],
      reconcile: async () => undefined,
    }

    const usagePromise = router.usageRead({ hostIds: [REMOTE] })
    const delegationPromise = router.delegationViews(hostEntityKey(REMOTE, 't-existing'))
    const coordinationPromise = router.coordinationViews(hostEntityKey(REMOTE, 't-existing'))
    const newThreadId = randomUUID()
    const createPromise = router.command({
      type: 'create-thread',
      threadId: newThreadId,
      projectId: hostEntityKey(REMOTE, 'project'),
      title: 'Created during rename',
      modelId: 'codex:model',
    }, desktopWindowClient())
    const firstReconcile = router.reconcileRequestDrafts(drafts)

    // Wait until the first receipt read has actually entered refreshRequestAnswer on the pre-rename wrapper.
    await refreshStarted.promise
    router.rename(REMOTE, 'Forge Mid-Flight')

    // A second reconcile after rename must share the same run-keyed recovery lane instead of starting a second read.
    const secondReconcile = router.reconcileRequestDrafts(drafts)
    await Promise.resolve()
    await Promise.resolve()

    usageGate.resolve({ status: 'ready', quotas: [] })
    delegationGate.resolve({ threadId: 't-existing', delegations: [], received: [] })
    coordinationGate.resolve({
      threadId: 't-existing',
      sent: [{
        id: randomUUID(),
        direction: 'sent',
        peerThreadId: 't-peer',
        peerTitle: 'Peer thread',
        peerProvider: 'codex',
        messageId: 'm-coord',
        delivery: 'queued',
        deliveryState: 'accepted',
        outcome: 'answered',
        hopCount: 1,
        hopMax: 6,
        expectReply: true,
        hasReply: true,
        createdAt: AT,
        updatedAt: AT,
      }],
      received: [],
    })
    createGate.resolve(remoteState)
    refreshGate.resolve()

    const usage = await usagePromise
    expect(usage.hosts).toEqual([expect.objectContaining({ hostId: REMOTE, status: 'ready', quotas: [] })])
    const delegationRead = await delegationPromise
    expect(delegationRead.unread).toBeUndefined()
    expect(delegationRead.threadId).toBe(hostEntityKey(REMOTE, 't-existing'))
    const coordinationRead = await coordinationPromise
    expect(coordinationRead.sent).toHaveLength(1)
    expect(coordinationRead.sent[0]?.peerThreadId).toBe(hostEntityKey(REMOTE, 't-peer'))

    await createPromise
    expect(router.view().activeThreadId).toBe(hostEntityKey(REMOTE, newThreadId))
    expect(commands.some(cmd => cmd.type === 'select-thread' && cmd.threadId === newThreadId)).toBe(true)

    await Promise.all([firstReconcile, secondReconcile])
    expect(refreshCalls).toHaveBeenCalledTimes(1)
    router.dispose()
  })

  it('rejects stale usage errors, late unsupported-compose notices, and duplicate detached-run scans after replace', async () => {
    const router = new DesktopHostRouter(emptyDesktopState)
    const remoteState = makeBaseState(REMOTE, [makeThread('t-1')])
    const usageGate = deferred<{ status: 'ready'; quotas: [] }>()
    const clearGate = deferred<{ status: 'cleared'; metadata: { startedAt: string; revision: number; generation: number; legacySeedCompleted: boolean } }>()
    const composeGate = deferred<AgentState>()
    const selectGate = deferred<AgentState>()
    const lookCalls = vi.fn(async () => undefined)
    let composeCount = 0

    const sharedService: DesktopHostConnection['service'] = {
      shell: () => remoteState,
      subscribe: () => () => undefined,
      supportsUsage: true,
      supportsDraftRevisions: false,
      supportsDetachedRunsElsewhere: true,
      detachedRunsElsewhere: () => [],
      subscribeDetachedRunsElsewhere: () => () => undefined,
      lookForDetachedRuns: lookCalls,
      usageRead: async () => await usageGate.promise,
      usageRefresh: async () => ({ status: 'ready', quotas: [] }),
      usageClear: async () => await clearGate.promise,
      command: async (cmd: AgentCommand) => {
        if (cmd.type === 'compose') {
          composeCount++
          if (composeCount === 1) return await composeGate.promise
          return { ...remoteState, error: 'Replacement session error' }
        }
        if (cmd.type === 'select-project') return await selectGate.promise
        return remoteState
      },
    }

    const baseConnection: DesktopHostConnection = {
      hostId: REMOTE,
      name: 'Forge',
      kind: 'remote',
      service: sharedService,
      detail: async threadId => ({ threadId, revision: 1, messages: [] }),
      preview: () => null,
    }

    // Immediate replace after add (and queued lookForDetachedRunsElsewhere) must only scan once for the replacement session.
    router.add(baseConnection)
    router.lookForDetachedRunsElsewhere()
    const pendingUsage = router.usageRead({ hostIds: [REMOTE] })
    const pendingClear = router.usageClear({ hosts: [{ hostId: REMOTE, expectedRevision: 1 }] })
    const pendingStaleCompose = router.command({
      type: 'compose',
      threadId: hostEntityKey(REMOTE, 't-1'),
      text: 'stale draft',
    }, desktopWindowClient())
    const pendingStaleSelect = router.command({
      type: 'select-project',
      projectId: hostEntityKey(REMOTE, 'project'),
    }, desktopWindowClient())

    router.replace({ ...baseConnection, name: 'Forge Replacement' })
    await Promise.resolve()
    await Promise.resolve()
    expect(lookCalls).toHaveBeenCalledTimes(1)

    // With NO notice on the replacement session, the stale compose refusal still returns its own exact error to the caller
    // without setting a window notice on the replacement session.
    composeGate.resolve({ ...remoteState, error: REMOTE_COMPOSE_UNSAVED })
    const staleComposeResult = await pendingStaleCompose
    expect(staleComposeResult.error).toContain(REMOTE_COMPOSE_UNSAVED)
    expect(router.view().error).toBeNull()

    // Now set a fresh notice on the replacement session, then settle the old session's select refusal and usage errors.
    await router.command({
      type: 'compose',
      threadId: hostEntityKey(REMOTE, 't-1'),
      text: 'new session draft',
    }, desktopWindowClient())
    expect(router.view().error).toContain('Replacement session error')

    selectGate.resolve({ ...remoteState, error: 'Stale select refusal' })
    const staleSelectResult = await pendingStaleSelect
    expect(staleSelectResult.error).toContain('Stale select refusal')
    expect(router.view().error).toContain('Replacement session error')

    usageGate.reject(new Error('old socket closed'))
    const usage = await pendingUsage
    expect(usage.hosts).toEqual([{ hostId: REMOTE, status: 'offline', quotas: [] }])

    clearGate.reject(new Error('old socket closed'))
    const cleared = await pendingClear
    expect(cleared).toEqual([{ hostId: REMOTE, status: 'offline' }])
    router.dispose()
  })

  it('does not follow selection from a host removed while create-thread was in flight, and clears selectedProjectId on remove', async () => {
    const router = new DesktopHostRouter(emptyDesktopState)
    const localState = makeBaseState(LOCAL, [makeThread('local-t')])
    const remoteState = makeBaseState(REMOTE, [makeThread('remote-t')])
    const createGate = deferred<AgentState>()

    router.add({
      hostId: LOCAL,
      name: 'This computer',
      kind: 'local',
      service: { shell: () => localState, subscribe: () => () => undefined, command: async () => localState },
      detail: async threadId => ({ threadId, revision: 1, messages: [] }),
      preview: () => null,
    })
    router.add({
      hostId: REMOTE,
      name: 'Forge',
      kind: 'remote',
      service: {
        shell: () => remoteState,
        subscribe: () => () => undefined,
        command: async (cmd: AgentCommand) => {
          if (cmd.type === 'create-thread') {
            remoteState.activeThreadId = cmd.threadId!
            remoteState.activeProjectId = 'project'
            remoteState.host.threads = [...remoteState.host.threads, makeThread(cmd.threadId!)]
            return await createGate.promise
          }
          return remoteState
        },
      },
      detail: async threadId => ({ threadId, revision: 1, messages: [] }),
      preview: () => null,
    })

    await router.command({ type: 'select-project', projectId: hostEntityKey(REMOTE, 'project') }, desktopWindowClient())
    expect(router.view().activeProjectId).toBe(hostEntityKey(REMOTE, 'project'))

    const pendingThreadId = randomUUID()
    const pendingCreate = router.command({
      type: 'create-thread',
      threadId: pendingThreadId,
      projectId: hostEntityKey(REMOTE, 'project'),
      title: 'Removed before completion',
      modelId: 'codex:model',
    }, desktopWindowClient())

    router.remove(REMOTE)
    expect(router.view().activeProjectId).not.toBe(hostEntityKey(REMOTE, 'project'))

    createGate.resolve(remoteState)
    await pendingCreate
    expect(router.view().activeThreadId).not.toBe(hostEntityKey(REMOTE, pendingThreadId))
    expect(router.view().activeProjectId).not.toBe(hostEntityKey(REMOTE, 'project'))
    router.dispose()
  })
})

describe('SocketHostService changed thread records with subscribed DesktopHostRouter', () => {
  it('preserves unchanged projected thread references on consecutive pushes and never resurrects a deleted thread when a reply and deletion push arrive in the same read', async () => {
    const service = new SocketHostService({
      url: 'http://127.0.0.1:4319',
      token: 'paired-token',
      expectedHostId: REMOTE,
      catchUpEvents: false,
    })
    const router = new DesktopHostRouter(emptyDesktopState)
    const sentFrames: Array<{ id: string; op: string }> = []
    const internal = service as unknown as {
      receive(text: string): void
      frames: { send: (frame: { id: string; op: string }) => boolean; close: ReturnType<typeof vi.fn> }
      session: { v: 1; hostId: string; clientId: string; session: string; expiresAt: string }
      cached: AgentState | undefined
    }
    const framesClose = vi.fn()
    internal.frames = {
      send: frame => { sentFrames.push(frame); return true },
      close: framesClose,
    }
    internal.session = { v: 1, hostId: REMOTE, clientId: 'desktop', session: 'sess-1', expiresAt: AT }

    const initialThreads = Array.from({ length: 40 }, (_, index) => makeThread(`t-${index}`, { title: `Thread ${index} v1` }))
    const shellOf = (threads: AgentThread[]): AgentState => makeBaseState(REMOTE, threads)

    // Subscribe before the first publication so the router uses its cached incremental projection path.
    const published: AgentState[] = []
    router.subscribe(state => published.push(state))

    // 1. Push P1 (rev 1, full thread list of 40 threads).
    internal.receive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: shellOf([]),
      threads: { revision: 1, base: null, changed: initialThreads },
    }))
    expect(framesClose).not.toHaveBeenCalled()
    router.add({
      hostId: REMOTE,
      name: 'Forge',
      kind: 'remote',
      service,
      detail: async threadId => ({ threadId, revision: 1, messages: [] }),
      preview: () => null,
    })
    const afterP1 = published.at(-1)!
    expect(afterP1.host.threads).toHaveLength(40)

    // 2. Consecutive one-thread push P2 (rev 2, base 1, changed [t-0 v2]): preserves unchanged projected thread references.
    const t0v2 = makeThread('t-0', { title: 'Thread 0 v2' })
    internal.receive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: shellOf([]),
      threads: { revision: 2, base: 1, changed: [t0v2] },
    }))
    const afterP2 = published.at(-1)!
    expect(afterP2.host.threads[0]?.title).toBe('Thread 0 v2')
    expect(afterP2.host.threads[1]).toBe(afterP1.host.threads[1])

    // 3. Same-read race: a successful `configure` reply (carrying [t-0 v2]) and a newer deletion shell push
    // (carrying [] plus an unrelated error) arrive back-to-back in the same socket read before the microtask resumes.
    const configurePromise = service.command({ type: 'configure', patch: {} }, desktopWindowClient())
    expect(sentFrames).toHaveLength(1)
    const commandFrameId = sentFrames[0]!.id

    // Frame 1: successful command reply carrying the older thread list [t-0 v2].
    internal.receive(JSON.stringify({
      v: 1,
      id: commandFrameId,
      ok: true,
      result: shellOf([t0v2]),
    }))
    // Frame 2 (same tick, before commandPromise's microtask resumes): newer shell push deleting all threads with an unrelated error.
    internal.receive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: { ...shellOf([]), error: 'Unrelated push error' },
      threads: { revision: 3, base: null, changed: [] },
    }))
    expect(published.at(-1)!.host.threads).toEqual([])

    // Once the command's microtask settles, the older reply must keep its own error (null) and not resurrect t-0.
    const reply = await configurePromise
    expect(reply.error).toBeNull()
    expect(reply.host.threads).toEqual([])
    expect(published.at(-1)!.host.threads).toEqual([])

    // 4. Same-read refusal with checkoutHold + newer push: preserves both the refusal error and reply-only checkoutHold.
    const holdPromise = service.command({ type: 'configure', patch: {} }, desktopWindowClient())
    const holdFrameId = sentFrames[1]!.id
    internal.receive(JSON.stringify({
      v: 1,
      id: holdFrameId,
      ok: true,
      result: { ...shellOf([t0v2]), error: 'Folder is busy.', checkoutHold: { threadId: 't-0' } },
    }))
    internal.receive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: shellOf([]),
      threads: { revision: 4, base: null, changed: [] },
    }))
    const holdReply = await holdPromise
    expect(holdReply.error).toBe('Folder is busy.')
    expect(holdReply.checkoutHold).toEqual({ threadId: 't-0' })
    expect(published.at(-1)!.host.threads).toEqual([])

    // 5. Same-read reply + disconnect: a command reply followed immediately by disconnect must neither resurrect threads nor clear stale.
    const secondConfigure = service.command({ type: 'configure', patch: {} }, desktopWindowClient())
    const secondCommandId = sentFrames[2]!.id
    internal.receive(JSON.stringify({
      v: 1,
      id: secondCommandId,
      ok: true,
      result: shellOf([t0v2]),
    }))
    ;(service as unknown as { disconnected(frames: unknown): void }).disconnected(internal.frames)
    const afterDisconnect = await secondConfigure
    expect(afterDisconnect.error).toBeNull()
    expect(afterDisconnect.stale).toBe(true)
    expect(afterDisconnect.host.threads).toEqual([])
    expect(published.at(-1)!.host.threads).toEqual([])
    expect(framesClose).not.toHaveBeenCalled()
    router.dispose()
  })
})
