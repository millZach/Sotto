import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_AGENT_HOST, type AgentCommand, type AgentHostSnapshot, type AgentThread } from '../../../src/shared/agents'
import { delegateInputSchema, type DelegationNews } from '../../../src/shared/delegation'
import type { WorkerRoleChoices } from '../../../src/shared/workerRoles'
import { THIS_COMPUTER } from '../../../src/shared/workingThreads'
import { swarmMemberTerminal, type SwarmReceipt, type WorkerSwarm } from '../../../src/shared/workerSwarms'
import { DelegationService, type DelegationControlHooks } from '../../../src/main/agents/delegation'
import { DesktopRemoteDelegations } from '../../../src/main/agents/delegationRemoteDesktop'
import { WorkerAdmission } from '../../../src/main/agents/workerAdmission'

type DelegationOptions = ConstructorParameters<typeof DelegationService>[0]
type DelegationControl = DelegationOptions['control']
type DelegationMachines = NonNullable<DelegationOptions['machines']>
type DelegationRemote = NonNullable<DelegationOptions['remote']>

const AT = '2026-12-06T00:00:00.000Z'
const LOCAL_HOST_ID = '11111111-1111-4111-8111-111111111111'
const REMOTE_HOST_ID = '22222222-2222-4222-8222-222222222222'
const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

const makeThread = (id: string, extra: Partial<AgentThread> = {}): AgentThread => ({
  id,
  providerId: 'codex',
  projectId: 'project',
  modelId: 'model',
  title: id,
  status: 'idle',
  runtimeMode: 'auto',
  updatedAt: AT,
  messages: [{ id: `${id}-ask`, role: 'user', text: 'Work on this', createdAt: AT }],
  requests: [],
  lastUserMessageId: `${id}-ask`,
  ...extra,
})

const baseSnapshot = (threads: AgentThread[]): AgentHostSnapshot => ({
  ...EMPTY_AGENT_HOST,
  connected: true,
  hostId: LOCAL_HOST_ID,
  projects: [{ id: 'project', providerId: 'codex', title: 'Project', path: '/project' }],
  models: [
    { id: 'model', provider: 'codex', providerId: 'codex', name: 'Model', ready: true, runtimeModes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'] },
    { id: 'other-model', provider: 'codex', providerId: 'codex', name: 'Other Model', ready: true, runtimeModes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'] },
  ],
  threads,
})

interface SwarmFixtureOptions {
  readonly ceiling?: number
  readonly root?: string
  readonly snapshot?: AgentHostSnapshot
  readonly machines?: DelegationMachines
  readonly remote?: DelegationRemote
  readonly roles?: () => WorkerRoleChoices
  readonly deliverSend?: (threadId: string, draftId: string) => 'accepted' | 'uncertain'
  readonly deliverWakeUp?: (threadId: string, news: DelegationNews) => Promise<void>
  readonly queuedNews?: DelegationNews[]
  readonly pendingWork?: () => boolean
}

async function swarmFixture(opts: SwarmFixtureOptions = {}) {
  const root = opts.root ?? await mkdtemp(join(tmpdir(), 'sotto-swarm-inv-'))
  if (!opts.root) cleanups.push(() => rm(root, { recursive: true, force: true }))

  const snapshot = opts.snapshot ?? baseSnapshot([makeThread('parent')])
  const created: string[] = []
  const sent: string[] = []
  const told: { threadId: string; news: DelegationNews }[] = []
  const delivery = { queued: [...(opts.queuedNews ?? [])], pending: false }
  const admission = new WorkerAdmission({
    ceiling: () => opts.ceiling ?? 4,
    working: () => new Set(snapshot.threads.filter(thread => thread.status === 'running').map(thread => thread.id)),
  })

  let hooks: DelegationControlHooks | undefined
  const control: DelegationControl = {
    watcherSnapshot: () => snapshot,
    hostId: () => LOCAL_HOST_ID,
    configuration: () => ({}),
    useDelegation: next => { hooks = next; return () => undefined },
    commandFromDelegation: async (command: AgentCommand, guard) => {
      guard()
      if (command.type === 'create-thread') {
        const id = command.threadId ?? randomUUID()
        created.push(id)
        snapshot.threads.push(makeThread(id, {
          modelId: command.modelId ?? 'model',
          runtimeMode: command.runtimeMode ?? 'approval-required',
          messages: [],
          lastUserMessageId: undefined,
        }))
        return { host: snapshot } as never
      }
      if (command.type === 'manual-send') {
        const target = snapshot.threads.find(item => item.id === command.threadId)!
        const messageId = hooks!.messageIdFor(command.draftId!)!
        const outcome = opts.deliverSend?.(command.threadId, command.draftId!) ?? 'accepted'
        if (outcome === 'accepted') {
          target.messages.push({ id: messageId, role: 'user', text: command.text, createdAt: AT })
          target.lastUserMessageId = messageId
          target.lastTurn = { id: messageId, status: 'running' }
          target.status = 'running'
          sent.push(command.threadId)
          return { host: snapshot, deliveredDrafts: [{ threadId: command.threadId, draftId: command.draftId }] } as never
        }
        return { host: snapshot, deliveredDrafts: [] } as never
      }
      return { host: snapshot } as never
    },
    hasPendingThreadWork: () => opts.pendingWork?.() ?? delivery.pending,
    hasUserDraft: () => false,
    refreshDelegationObservation: () => undefined,
    hasQueuedDelegationNews: (_threadId, ids) => delivery.queued.some(news => news.swarmId !== undefined && ids.has(news.swarmId)
      || news.items.some(item => ids.has(item.delegationId))),
    deliverWakeUp: async (threadId, news) => {
      told.push({ threadId, news })
      if (opts.deliverWakeUp) {
        await opts.deliverWakeUp(threadId, news)
        return
      }
      const target = snapshot.threads.find(item => item.id === threadId)!
      const messageId = randomUUID()
      target.messages.push({ id: messageId, role: 'user', text: 'Wake-up', wakeUp: true, hiddenWakeUp: true, createdAt: AT })
      target.lastUserMessageId = messageId
      target.lastTurn = { id: messageId, status: 'running' }
      target.status = 'running'
    },
  }

  const delegation = new DelegationService({
    directory: root,
    control,
    host: {
      setDelegatedBy: async (id, parent) => { snapshot.threads.find(item => item.id === id)!.delegatedBy = parent },
      threadMessage: (id, messageId) => snapshot.threads.find(item => item.id === id)?.messages.find(message => message.id === messageId),
    },
    historyEnabled: () => true,
    swarms: { admission },
    ...(opts.machines ? { machines: opts.machines } : {}),
    ...(opts.remote ? { remote: opts.remote } : {}),
    ...(opts.roles ? { roles: opts.roles } : {}),
  })
  cleanups.push(() => { delegation.close(); admission.close() })
  await delegation.recover()

  const flushSaves = async (): Promise<void> => {
    await (delegation as unknown as { save(): Promise<void> }).save()
  }

  const finish = async (id: string, status: 'completed' | 'failed' | 'interrupted' = 'completed', reply = 'Complete synthesis with sources and gaps named.') => {
    const target = snapshot.threads.find(item => item.id === id)!
    target.status = status === 'failed' ? 'error' : 'idle'
    target.lastTurn = { id: target.lastUserMessageId!, status }
    if (status === 'completed') target.messages.push({ id: randomUUID(), role: 'assistant', text: reply, createdAt: AT })
    hooks!.observe(snapshot)
    await flushSaves()
  }

  const start = async (prompts: string[] = ['Angle A', 'Angle B'], retryKey = randomUUID(), extra: Record<string, unknown> = {}) => {
    const input = {
      work: 'code-review' as const,
      brief: 'Review changes',
      provider: 'codex' as const,
      model: 'model',
      permission: 'approval-required' as const,
      count: prompts.length,
      prompts,
      retry_key: retryKey,
      wait_seconds: 0,
      ...extra,
    }
    const receipt = await delegation.delegate('parent', input) as SwarmReceipt & { status: string; code?: string }
    return { input, receipt }
  }

  const readDisk = async (): Promise<{ swarms?: WorkerSwarm[]; delegations: Record<string, unknown>[] }> => {
    await flushSaves()
    return JSON.parse(await readFile(join(root, 'delegations.json'), 'utf8'))
  }

  return {
    root,
    delegation,
    admission,
    snapshot,
    created,
    sent,
    told,
    delivery,
    flushSaves,
    finish,
    start,
    readDisk,
    observe: () => hooks!.observe(snapshot),
    newsReady: (threadId: string, news: DelegationNews[]) => hooks!.newsReady!(threadId, news),
  }
}

describe('Invariant 1: Concurrent retry_key single-flight, conflict checks, and rollback', () => {
  it('deduplicates concurrent delegateSwarm calls with identical (callerId, retry_key) across async place() without double-starting', async () => {
    let releasePlace!: () => void
    const placeGate = new Promise<void>(resolve => { releasePlace = resolve })
    const placeSpy = vi.fn(async () => {
      await placeGate
      return { hostId: LOCAL_HOST_ID, projectId: 'project', receipt: { hostId: LOCAL_HOST_ID, name: 'This computer', awayFromDefault: false } }
    })
    const machines: DelegationMachines = {
      setting: () => 'this-computer',
      name: () => 'This computer',
      place: placeSpy,
      list: async () => ({ status: 'ok', machines: [] }),
    }
    const f = await swarmFixture({ machines })
    const retryKey = randomUUID()
    const input = {
      work: 'code-review' as const,
      brief: 'Audit concurrently',
      provider: 'codex' as const,
      model: 'model',
      permission: 'approval-required' as const,
      count: 2,
      prompts: ['Check invariants', 'Check tests'],
      retry_key: retryKey,
      machine: LOCAL_HOST_ID,
      wait_seconds: 0,
    }

    const call1 = f.delegation.delegate('parent', input) as Promise<SwarmReceipt & { status: string }>
    const call2 = f.delegation.delegate('parent', input) as Promise<SwarmReceipt & { status: string }>
    await vi.waitFor(() => expect(placeSpy).toHaveBeenCalledTimes(1))

    releasePlace()
    const [r1, r2] = await Promise.all([call1, call2])

    expect(r1.status).toBe('ok')
    expect(r2.status).toBe('ok')
    expect(r1.swarmId).toBe(r2.swarmId)
    expect(r1.lead.thread).toBe(r2.lead.thread)
    // 1 swarm admission + 1 lead + 2 angles = 4 total; a double-start would invoke place() twice before release and 8 times total.
    expect(placeSpy).toHaveBeenCalledTimes(4)
    expect(f.created).toHaveLength(3)
    const disk = await f.readDisk()
    expect(disk.swarms).toHaveLength(1)
  })

  it('refuses a concurrent delegateSwarm with the same (callerId, retry_key) and different digest without clobbering the first', async () => {
    let releasePlace!: () => void
    const placeGate = new Promise<void>(resolve => { releasePlace = resolve })
    const machines: DelegationMachines = {
      setting: () => 'this-computer',
      name: () => 'This computer',
      place: async () => {
        await placeGate
        return { hostId: LOCAL_HOST_ID, projectId: 'project', receipt: { hostId: LOCAL_HOST_ID, name: 'This computer', awayFromDefault: false } }
      },
      list: async () => ({ status: 'ok', machines: [] }),
    }
    const f = await swarmFixture({ machines })
    const retryKey = randomUUID()
    const base = {
      work: 'code-review' as const,
      brief: 'First brief',
      provider: 'codex' as const,
      model: 'model',
      permission: 'approval-required' as const,
      count: 2,
      prompts: ['Angle 1', 'Angle 2'],
      retry_key: retryKey,
      machine: LOCAL_HOST_ID,
      wait_seconds: 0,
    }

    const first = f.delegation.delegate('parent', base)
    const conflicting = await f.delegation.delegate('parent', { ...base, brief: 'Different brief' })
    expect(conflicting).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })

    releasePlace()
    expect(await first).toMatchObject({ status: 'ok' })
    expect(f.created).toHaveLength(3)
  })

  it('refuses retry_key collisions between single-thread delegations and swarms both sequentially and concurrently across place()', async () => {
    let releasePlace!: () => void
    const placeGate = new Promise<void>(resolve => { releasePlace = resolve })
    let gateFirst = true
    const machines: DelegationMachines = {
      setting: () => 'this-computer',
      name: () => 'This computer',
      place: async () => {
        if (gateFirst) { gateFirst = false; await placeGate }
        return { hostId: LOCAL_HOST_ID, projectId: 'project', receipt: { hostId: LOCAL_HOST_ID, name: 'This computer', awayFromDefault: false } }
      },
      list: async () => ({ status: 'ok', machines: [] }),
    }
    const f = await swarmFixture({ machines })

    // Concurrent: single delegation blocked in place(), swarm reuses its key -> swarm is refused and original single succeeds.
    const racingKey = randomUUID()
    const singlePending = f.delegation.delegate('parent', {
      work: 'code-review',
      brief: 'Original single call',
      provider: 'codex',
      model: 'model',
      permission: 'approval-required',
      machine: LOCAL_HOST_ID,
      retry_key: racingKey,
      wait_seconds: 0,
    })
    const racingSwarm = await f.delegation.delegate('parent', {
      work: 'code-review',
      brief: 'Swarm stealing single key',
      provider: 'codex',
      model: 'model',
      permission: 'approval-required',
      count: 2,
      prompts: ['Angle A', 'Angle B'],
      machine: LOCAL_HOST_ID,
      retry_key: racingKey,
      wait_seconds: 0,
    })
    expect(racingSwarm).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })
    releasePlace()
    expect(await singlePending).toMatchObject({ status: 'ok' })
    expect(f.created).toHaveLength(1)

    // Sequential reverse: swarm owns key, single delegation reuses it -> refused.
    const swarmKey = randomUUID()
    expect((await f.start(['Angle A', 'Angle B'], swarmKey)).receipt).toMatchObject({ status: 'ok' })
    const reverseCollision = await f.delegation.delegate('parent', {
      work: 'code-review',
      brief: 'Single reusing swarm key',
      provider: 'codex',
      model: 'model',
      permission: 'approval-required',
      retry_key: swarmKey,
      wait_seconds: 0,
    })
    expect(reverseCollision).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })
    expect(f.created).toHaveLength(4)
  })

  it('refuses concurrent fillSwarm calls from the lead with differing prompts', async () => {
    const f = await swarmFixture()
    const retryKey = randomUUID()
    const base = {
      work: 'code-review' as const,
      brief: 'Lead plans angles',
      provider: 'codex' as const,
      model: 'model',
      permission: 'approval-required' as const,
      count: 2,
      retry_key: retryKey,
      wait_seconds: 0,
    }
    const started = await f.delegation.delegate('parent', base) as SwarmReceipt & { status: string }
    expect(started.status).toBe('ok')

    const originalSave = (f.delegation as unknown as { save(): Promise<void> }).save.bind(f.delegation)
    let releaseSave!: () => void
    const saveGate = new Promise<void>(resolve => { releaseSave = resolve })
    let blocked = false
    const saveSpy = vi.spyOn(f.delegation as unknown as { save(): Promise<void> }, 'save').mockImplementation(async () => {
      if (!blocked) { blocked = true; await saveGate }
      return await originalSave()
    })

    const fill1 = f.delegation.delegate(started.lead.thread, { ...base, prompts: ['Plan A1', 'Plan A2'] })
    await vi.waitFor(() => expect(blocked).toBe(true))
    const fill2 = await f.delegation.delegate(started.lead.thread, { ...base, prompts: ['Different B1', 'Different B2'] })
    expect(fill2).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })

    releaseSave()
    saveSpy.mockRestore()
    expect(await fill1).toMatchObject({ status: 'ok', swarmId: started.swarmId })
  })

  it('refuses changed or cross-kind retries against a paired-host remote delegation with the same retry_key', async () => {
    const remoteRoot = await mkdtemp(join(tmpdir(), 'sotto-remote-inv-'))
    cleanups.push(() => rm(remoteRoot, { recursive: true, force: true }))
    const remote = new DesktopRemoteDelegations(remoteRoot, {
      machineName: () => 'Remote Mac',
      localHostId: () => LOCAL_HOST_ID,
    })
    remote.useHosts({
      subscribeConnected: () => () => undefined,
      remoteConnections: () => [{
        hostId: REMOTE_HOST_ID,
        kind: 'remote',
        service: {
          supportsDelegationRemote: true,
          delegationRemoteAsk: async () => ({
            status: 'ok',
            delegation: { id: randomUUID(), thread: 'remote-thread-1', outcome: 'working' },
          }),
        },
      }],
    })
    remote.useDelivery(async () => undefined)
    cleanups.push(() => remote.close())
    await remote.load()

    const machines: DelegationMachines = {
      setting: () => REMOTE_HOST_ID,
      name: () => 'Remote Mac',
      place: async () => ({ hostId: REMOTE_HOST_ID, projectId: 'remote-project', receipt: { hostId: REMOTE_HOST_ID, name: 'Remote Mac', awayFromDefault: true } }),
      list: async () => ({ status: 'ok', machines: [] }),
    }
    const f = await swarmFixture({ machines, remote })

    const key = randomUUID()
    const first = await f.delegation.delegate('parent', {
      work: 'code-review',
      brief: 'Remote single check',
      provider: 'codex',
      model: 'model',
      permission: 'approval-required',
      machine: REMOTE_HOST_ID,
      retry_key: key,
      wait_seconds: 0,
    })
    expect(first).toMatchObject({ status: 'ok' })

    // Reusing the same key for a swarm must be refused.
    const swarmConflict = await f.delegation.delegate('parent', {
      work: 'code-review',
      brief: 'Remote single check',
      provider: 'codex',
      model: 'model',
      permission: 'approval-required',
      count: 2,
      prompts: ['Angle 1', 'Angle 2'],
      machine: REMOTE_HOST_ID,
      retry_key: key,
      wait_seconds: 0,
    })
    expect(swarmConflict).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })

    // Reusing the same key for a changed single request must also be refused.
    const changedSingle = await f.delegation.delegate('parent', {
      work: 'code-review',
      brief: 'Completely different brief',
      provider: 'codex',
      model: 'model',
      permission: 'approval-required',
      machine: REMOTE_HOST_ID,
      retry_key: key,
      wait_seconds: 0,
    })
    expect(changedSingle).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })
  })

  it('keeps role-held swarm retries matching both pre-upgrade held digests and post-upgrade asked digests', async () => {
    const f = await swarmFixture({
      roles: () => ({ 'code-review': { providerId: 'codex', modelId: 'model', reasoningEffort: null, speed: null, permission: 'approval-required' } }),
    })
    const retryKey = randomUUID()
    const request = {
      work: 'code-review' as const,
      brief: 'Review under role hold',
      provider: 'codex' as const,
      model: 'other-model',
      permission: 'approval-required' as const,
      count: 2,
      prompts: ['Angle 1', 'Angle 2'],
      retry_key: retryKey,
      wait_seconds: 0,
    }
    const first = await f.delegation.delegate('parent', request) as SwarmReceipt & { status: string }
    expect(first.status).toBe('ok')
    const second = await f.delegation.delegate('parent', request) as SwarmReceipt & { status: string }
    expect(second).toMatchObject({ status: 'ok', swarmId: first.swarmId })

    // Simulate a pre-upgrade saved swarm whose digest was computed after role-holding stripped provider/model and re-appended permission.
    const disk = await f.readDisk()
    const { createHash } = await import('node:crypto')
    const parsed = delegateInputSchema.parse(request)
    const { provider: _p, model: _m, permission, ...restHeld } = parsed
    void _p; void _m
    const heldDigest = createHash('sha256').update(JSON.stringify({ ...restHeld, permission })).digest('hex')
    disk.swarms![0]!.digest = heldDigest
    await writeFile(join(f.root, 'delegations.json'), JSON.stringify(disk))

    const restored = await swarmFixture({
      root: f.root,
      snapshot: f.snapshot,
      roles: () => ({ 'code-review': { providerId: 'codex', modelId: 'model', reasoningEffort: null, speed: null, permission: 'approval-required' } }),
    })
    const afterUpgradeRetry = await restored.delegation.delegate('parent', request) as SwarmReceipt & { status: string }
    expect(afterUpgradeRetry).toMatchObject({ status: 'ok', swarmId: first.swarmId })
  })

  it('rolls back swarm indexes on save() failure and serializes concurrent startSwarmForLead retries across pending saves', async () => {
    const f = await swarmFixture()
    const saveSpy = vi.spyOn(f.delegation as unknown as { save(): Promise<void> }, 'save')
    saveSpy.mockRejectedValueOnce(new Error('disk-full'))

    const retryKey = randomUUID()
    const failed = await f.start(['Angle 1', 'Angle 2'], retryKey)
    expect(failed.receipt).toMatchObject({ status: 'refused', code: 'PROVIDER_UNAVAILABLE' })
    expect(f.created).toHaveLength(0)

    saveSpy.mockRestore()
    const retried = await f.start(['Angle 1', 'Angle 2'], retryKey)
    expect(retried.receipt).toMatchObject({ status: 'ok' })

    // startSwarmForLead: concurrent identical retry awaits pending save() and fails together if save rejects,
    // while a conflicting Watcher operation sharing (ownerThreadId, retryKey) cannot overwrite the retry entry.
    const leadId = 'watcher-lead'
    f.snapshot.threads.push(makeThread(leadId))
    const watcherSwarmId = randomUUID()
    const watcherRetryKey = randomUUID()
    const watcherInput = {
      work: 'code-review' as const,
      brief: 'Watcher swarm',
      count: 2,
      prompts: ['Angle 1', 'Angle 2'],
      retry_key: watcherRetryKey,
      wait_seconds: 0,
    }
    let rejectSave!: (err: Error) => void
    let saveEntered = false
    const saveSpy2 = vi.spyOn(f.delegation as unknown as { save(): Promise<void> }, 'save').mockImplementationOnce(
      () => new Promise<void>((_, reject) => { saveEntered = true; rejectSave = reject }),
    )
    const p1 = f.delegation.startSwarmForLead(leadId, watcherInput, {
      id: watcherSwarmId, ownerThreadId: 'parent', retryKey: watcherRetryKey, rootUserMessageId: 'parent-ask',
    })
    await vi.waitFor(() => expect(saveEntered).toBe(true))
    const p2 = f.delegation.startSwarmForLead(leadId, watcherInput, {
      id: watcherSwarmId, ownerThreadId: 'parent', retryKey: watcherRetryKey, rootUserMessageId: 'parent-ask',
    })
    // Conflicting operation sharing (ownerThreadId, retryKey) is rejected immediately.
    await expect(f.delegation.startSwarmForLead(leadId, { ...watcherInput, brief: 'Different watcher swarm' }, {
      id: randomUUID(), ownerThreadId: 'parent', retryKey: watcherRetryKey, rootUserMessageId: 'parent-ask',
    })).rejects.toThrow('This swarm retry belongs to another request.')

    rejectSave(new Error('disk-full'))
    await expect(p1).rejects.toThrow('disk-full')
    await expect(p2).rejects.toThrow('disk-full')
    saveSpy2.mockRestore()
    expect(f.delegation.swarmReceiptForLead(leadId)).toBeUndefined()

    // Once disk recovers, retrying succeeds and a different operation sharing (ownerThreadId, retryKey) still cannot overwrite it.
    const ok = await f.delegation.startSwarmForLead(leadId, watcherInput, {
      id: watcherSwarmId, ownerThreadId: 'parent', retryKey: watcherRetryKey, rootUserMessageId: 'parent-ask',
    })
    expect(ok.swarmId).toBe(watcherSwarmId)
    await expect(f.delegation.startSwarmForLead(leadId, watcherInput, {
      id: randomUUID(), ownerThreadId: 'parent', retryKey: watcherRetryKey, rootUserMessageId: 'parent-ask',
    })).rejects.toThrow('This swarm retry belongs to another request.')
  })
})

describe('Invariant 2: Angle unfinished semantics vs synthesis terminal outcomes and zero leaked slots', () => {
  it('keeps paused, unknown, and unconfirmed angles unfinished per CONTEXT.md/ADR-0162 while releasing worker admission slots', async () => {
    expect(swarmMemberTerminal('paused')).toBe(false)
    expect(swarmMemberTerminal('unknown')).toBe(false)
    expect(swarmMemberTerminal('background')).toBe(false)
    expect(swarmMemberTerminal('answered')).toBe(true)
    expect(swarmMemberTerminal('failed')).toBe(true)
    expect(swarmMemberTerminal('stopped')).toBe(true)
    expect(swarmMemberTerminal('refused')).toBe(true)

    // Angle interrupted by user takeover ('paused') stays unfinished (no premature synthesis), yet frees its machine slot.
    const f = await swarmFixture({ ceiling: 2 })
    const { receipt } = await f.start(['Angle 1', 'Angle 2'])
    await f.finish(receipt.lead.thread)
    await f.finish(receipt.receipts[0]!.thread!)

    const angle2 = f.snapshot.threads.find(item => item.id === receipt.receipts[1]!.thread!)!
    const briefId = angle2.lastUserMessageId!
    const userMsg = randomUUID()
    angle2.activities = [{ id: 'turn-1', sequence: 0, kind: 'turn', turnId: 'native-1', afterMessageId: briefId, status: 'interrupted', title: 'Turn', startedAt: AT }]
    angle2.messages.push({ id: userMsg, role: 'user', text: 'User took over', createdAt: AT })
    angle2.lastUserMessageId = userMsg
    angle2.lastTurn = { id: userMsg, status: 'completed' }
    angle2.status = 'idle'
    f.observe()
    await f.flushSaves()

    expect(f.delegation.swarmReceiptForLead(receipt.lead.thread)?.receipts.map(item => item.state)).toEqual(['answered', 'paused'])
    expect(f.told.filter(item => item.threadId === receipt.lead.thread)).toHaveLength(0)
    expect(f.delegation.canSettle(receipt.lead.thread)).toBe(false)
    expect(f.admission.reserved(THIS_COMPUTER)).toBe(0)

    // Uncertain delivery still awaiting confirmation also does not trigger synthesis early.
    let sends = 0
    const f2 = await swarmFixture({
      deliverSend: () => (++sends === 3 ? 'uncertain' : 'accepted'),
      pendingWork: () => true,
    })
    const { receipt: r2 } = await f2.start()
    await f2.finish(r2.lead.thread)
    await f2.finish(r2.receipts[0]!.thread!)
    f2.observe()
    await f2.flushSaves()
    expect(f2.told.filter(item => item.threadId === r2.lead.thread)).toHaveLength(0)
  })

  it('releases swarm-synthesis admission slots on paused synthesis, deleted delegated lead, deleted Watcher lead, and close()', async () => {
    // Sub-case A: user takes over delegated lead during synthesis -> synthesis ends in 'paused', slot released immediately.
    const f = await swarmFixture({ ceiling: 1 })
    const { receipt } = await f.start(['Only angle 1', 'Only angle 2'])
    await f.finish(receipt.lead.thread)
    await vi.waitFor(() => expect(f.sent).toContain(receipt.receipts[0]!.thread))
    await f.finish(receipt.receipts[0]!.thread!)
    await vi.waitFor(() => expect(f.sent).toContain(receipt.receipts[1]!.thread))
    await f.finish(receipt.receipts[1]!.thread!)
    await vi.waitFor(() => expect(f.told.filter(item => item.threadId === receipt.lead.thread)).toHaveLength(1))
    expect(f.admission.reserved(THIS_COMPUTER)).toBe(1)

    const lead = f.snapshot.threads.find(item => item.id === receipt.lead.thread)!
    const synthesisMsgId = lead.lastUserMessageId!
    const userMsg = randomUUID()
    lead.activities = [{ id: 'turn-synth', sequence: 0, kind: 'turn', turnId: 'native-synth', afterMessageId: synthesisMsgId, status: 'interrupted', title: 'Turn', startedAt: AT }]
    lead.messages.push({ id: userMsg, role: 'user', text: 'User interrupts synthesis', createdAt: AT })
    lead.lastUserMessageId = userMsg
    lead.lastTurn = { id: userMsg, status: 'completed' }
    lead.status = 'idle'
    f.observe()
    await f.flushSaves()

    expect(f.admission.reserved(THIS_COMPUTER)).toBe(0)
    expect(f.delegation.swarmForThread(receipt.lead.thread)).toMatchObject({ synthesisDone: false, synthesisFailed: 'failed' })
    expect(f.delegation.canSettle(receipt.lead.thread)).toBe(true)
    await vi.waitFor(() => expect(f.told.some(item => item.threadId === 'parent' && item.news.items[0]?.delegationId === receipt.lead.delegation)).toBe(true))

    // Sub-case B: Watcher-created lead (no leadDelegationId) deleted while synthesis holds the single machine slot.
    const f2 = await swarmFixture({ ceiling: 1 })
    const watcherLeadId = 'watcher-owned-lead'
    f2.snapshot.threads.push(makeThread(watcherLeadId))
    const watcherReceipt = await f2.delegation.startSwarmForLead(watcherLeadId, {
      work: 'code-review',
      brief: 'Watcher swarm',
      provider: 'codex',
      model: 'model',
      permission: 'approval-required',
      count: 2,
      prompts: ['Angle W1', 'Angle W2'],
      retry_key: randomUUID(),
      wait_seconds: 0,
    }, { id: randomUUID(), ownerThreadId: 'parent', retryKey: randomUUID(), rootUserMessageId: 'parent-ask' })
    await vi.waitFor(() => expect(f2.sent).toContain(watcherReceipt.receipts[0]!.thread))
    await f2.finish(watcherReceipt.receipts[0]!.thread!)
    await vi.waitFor(() => expect(f2.sent).toContain(watcherReceipt.receipts[1]!.thread))
    await f2.finish(watcherReceipt.receipts[1]!.thread!)
    await vi.waitFor(() => expect(f2.told.filter(item => item.threadId === watcherLeadId)).toHaveLength(1))
    expect(f2.admission.reserved(THIS_COMPUTER)).toBe(1)

    f2.snapshot.threads = f2.snapshot.threads.filter(item => item.id !== watcherLeadId)
    f2.observe()
    await f2.flushSaves()
    expect(f2.admission.reserved(THIS_COMPUTER)).toBe(0)

    // Sub-case C: close() releases all active worker and synthesis reservations immediately.
    const f3 = await swarmFixture({ ceiling: 4 })
    await f3.start(['Angle C1', 'Angle C2'])
    expect(f3.admission.reserved(THIS_COMPUTER)).toBe(3)
    f3.delegation.close()
    expect(f3.admission.reserved(THIS_COMPUTER)).toBe(0)
  })
})

describe('Invariant 3: Synthesis wake-up recovery, O(1) observation, and stale admission cleanup', () => {
  it('recovers synthesis wake-up even when pre-send anchor was trimmed and user message advanced head, and keeps queued/pending observation O(1)', async () => {
    const f = await swarmFixture({ ceiling: 4 })
    const { receipt } = await f.start(['Angle 1', 'Angle 2'])
    await f.finish(receipt.lead.thread)
    await f.finish(receipt.receipts[0]!.thread!)
    await f.finish(receipt.receipts[1]!.thread!)
    await vi.waitFor(() => expect(f.told.filter(item => item.threadId === receipt.lead.thread)).toHaveLength(1))

    // Simulate a restart where completionSent wasn't saved, synthesisAfterMessageId was trimmed from lead.messages,
    // and a newer user message already advanced nativeHead(lead) past the hidden synthesis wake-up.
    const lead = f.snapshot.threads.find(item => item.id === receipt.lead.thread)!
    const synthMsg = lead.messages.at(-1)!
    const replyMsg = randomUUID()
    const laterUser = randomUUID()
    lead.messages = [
      synthMsg,
      { id: replyMsg, role: 'assistant', text: 'Full synthesis answer with findings.', createdAt: AT },
      { id: laterUser, role: 'user', text: 'Follow-up question from user', createdAt: AT },
    ]
    lead.lastUserMessageId = laterUser
    lead.activities = [
      { id: 't-synth', sequence: 0, kind: 'turn', turnId: synthMsg.id, afterMessageId: synthMsg.id, status: 'completed', title: 'Turn', startedAt: AT },
      { id: 't-user', sequence: 1, kind: 'turn', turnId: laterUser, afterMessageId: laterUser, status: 'completed', title: 'Turn', startedAt: AT },
    ]
    lead.lastTurn = { id: laterUser, status: 'completed' }
    lead.status = 'idle'

    const disk = await f.readDisk()
    delete disk.swarms![0]!.synthesisMessageId
    disk.swarms![0]!.completionSent = false
    await writeFile(join(f.root, 'delegations.json'), JSON.stringify(disk))

    const restored = await swarmFixture({ root: f.root, snapshot: f.snapshot })
    restored.observe()
    await restored.flushSaves()
    expect(restored.delegation.swarmForThread(receipt.lead.thread)).toMatchObject({ synthesisDone: true })
    expect(restored.told.filter(item => item.threadId === receipt.lead.thread)).toHaveLength(0)

    // O(1) observation work budget: while synthesis wake-up is queued, repeated observe() passes do NOT scan transcript messages.
    const f2 = await swarmFixture({
      deliverWakeUp: async (_threadId, news) => { f2.delivery.queued.push(news) },
    })
    const { receipt: r2 } = await f2.start(['Angle A', 'Angle B'])
    await f2.finish(r2.lead.thread)
    await f2.finish(r2.receipts[0]!.thread!)
    await f2.finish(r2.receipts[1]!.thread!)
    await vi.waitFor(() => expect(f2.delivery.queued).toHaveLength(1))

    const lead2 = f2.snapshot.threads.find(item => item.id === r2.lead.thread)!
    for (let i = 0; i < 500; i++) {
      lead2.messages.unshift({ id: `old-${i}`, role: 'assistant', text: 'Old context', createdAt: AT })
    }
    // Also place an unrelated hidden wake-up while synthesis news is still queued — must NOT hijack synthesis!
    const unrelatedWakeUp = randomUUID()
    lead2.messages.push({ id: unrelatedWakeUp, role: 'user', text: 'Unrelated wake-up', wakeUp: true, hiddenWakeUp: true, createdAt: AT })
    lead2.lastUserMessageId = unrelatedWakeUp

    let messageReads = 0
    const rawMessages = lead2.messages
    lead2.messages = new Proxy(rawMessages, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/u.test(prop)) messageReads++
        return Reflect.get(target, prop, receiver)
      },
    })
    // While synthesis news is queued, swarmOutcome() must stay O(1) (0 transcript reads) and refuse hijacking by unrelated hidden wake-ups.
    for (let tick = 0; tick < 10; tick++) {
      expect(f2.delegation.swarmOutcome(r2.lead.thread, lead2)).toEqual({ pending: true })
    }
    expect(messageReads).toBe(0)
    expect(f2.delegation.swarmForThread(r2.lead.thread)?.synthesisDone).toBe(false)

    // Even after the queue clears with a non-wakeup head change and no matching wake-up,
    // appending assistant messages with unchanged head triggers ZERO additional transcript reads,
    // while marking a hidden wake-up in hiddenWakeUpMessageIds invalidates the cache immediately.
    f2.delivery.queued.length = 0
    rawMessages.pop() // remove unrelated hidden wake-up
    const userMsg2 = randomUUID()
    rawMessages.push({ id: userMsg2, role: 'user', text: 'User chat while waiting', createdAt: AT })
    lead2.lastUserMessageId = userMsg2
    f2.delegation.swarmOutcome(r2.lead.thread, lead2)
    const afterFirstScan = messageReads
    for (let tick = 0; tick < 10; tick++) {
      rawMessages.push({ id: `assistant-stream-${tick}`, role: 'assistant', text: 'Streaming reply', createdAt: AT })
      f2.delegation.swarmOutcome(r2.lead.thread, lead2)
    }
    expect(messageReads).toBe(afterFirstScan)

    const markedWakeUp = randomUUID()
    rawMessages.splice(rawMessages.length - 11, 0, { id: markedWakeUp, role: 'user', text: 'Marked wake-up', createdAt: AT })
    lead2.hiddenWakeUpMessageIds = [markedWakeUp]
    expect(f2.delegation.swarmOutcome(r2.lead.thread, lead2)).toMatchObject({ pending: false, messageId: markedWakeUp })
  })

  it('does not swallow a genuine retry turn that completed before the failed synthesis was observed', async () => {
    const f = await swarmFixture()
    const { receipt } = await f.start(['Angle 1', 'Angle 2'])
    await f.finish(receipt.lead.thread)
    await f.finish(receipt.receipts[0]!.thread!)
    await f.finish(receipt.receipts[1]!.thread!)
    await vi.waitFor(() => expect(f.told.filter(item => item.threadId === receipt.lead.thread)).toHaveLength(1))

    // Both the failed synthesis turn AND a subsequent user retry with an answer arrive before one observe().
    const lead = f.snapshot.threads.find(item => item.id === receipt.lead.thread)!
    const synthMsgId = lead.lastUserMessageId!
    const retryMsgId = randomUUID()
    const retryReplyId = randomUUID()
    lead.messages.push(
      { id: retryMsgId, role: 'user', text: 'Please retry the synthesis', createdAt: AT },
      { id: retryReplyId, role: 'assistant', text: 'Retried synthesis with full findings.', createdAt: AT },
    )
    lead.activities = [
      { id: 't-fail', sequence: 0, kind: 'turn', turnId: synthMsgId, afterMessageId: synthMsgId, status: 'failed', title: 'Turn', startedAt: AT },
      { id: 't-retry', sequence: 1, kind: 'turn', turnId: retryMsgId, afterMessageId: retryMsgId, status: 'completed', title: 'Turn', startedAt: AT },
    ]
    lead.lastUserMessageId = retryMsgId
    lead.lastTurn = { id: retryMsgId, status: 'completed' }
    lead.status = 'idle'

    // First observe() records synthesis failure at synthesisAfterMessageId = synthMsgId (NOT retryMsgId).
    // Next observe() binds retryMsgId as the genuine retry and completes the swarm!
    f.observe()
    f.observe()
    await f.flushSaves()
    expect(f.delegation.swarmForThread(receipt.lead.thread)).toMatchObject({ synthesisDone: true })
  })

  it('replaces a stale queued newsReady admission when recovery proves queued synthesis news never landed', async () => {
    const f = await swarmFixture({ ceiling: 1 })
    const { receipt } = await f.start(['Angle 1', 'Angle 2'])
    await f.finish(receipt.lead.thread)
    await vi.waitFor(() => expect(f.sent).toContain(receipt.receipts[0]!.thread))
    await f.finish(receipt.receipts[0]!.thread!)
    await vi.waitFor(() => expect(f.sent).toContain(receipt.receipts[1]!.thread))
    await f.finish(receipt.receipts[1]!.thread!)
    await vi.waitFor(() => expect(f.told.filter(item => item.threadId === receipt.lead.thread)).toHaveLength(1))

    const disk = await f.readDisk()
    disk.swarms![0]!.completionSent = false
    delete disk.swarms![0]!.synthesisMessageId
    await writeFile(join(f.root, 'delegations.json'), JSON.stringify(disk))
    const lead = f.snapshot.threads.find(item => item.id === receipt.lead.thread)!
    lead.messages.pop()
    lead.lastUserMessageId = lead.messages.findLast(message => message.role === 'user')?.id
    lead.lastTurn = { id: lead.lastUserMessageId!, status: 'completed' }
    lead.status = 'idle'
    f.delegation.close()
    f.admission.close()

    const blocker = makeThread('blocker', { status: 'running' })
    f.snapshot.threads.push(blocker)
    const queuedNews: DelegationNews = { source: 'delegation', swarmId: receipt.swarmId, items: [] }
    const restored = await swarmFixture({ ceiling: 1, root: f.root, snapshot: f.snapshot, queuedNews: [queuedNews] })

    expect(restored.newsReady(receipt.lead.thread, [queuedNews])).toBe(false)
    restored.delivery.queued.length = 0
    restored.observe()

    blocker.status = 'idle'
    restored.observe()
    await vi.waitFor(() => expect(restored.told.filter(item => item.threadId === receipt.lead.thread)).toHaveLength(1))
    expect(restored.admission.reserved(THIS_COMPUTER)).toBe(1)
  })

  it('enforces Round 2 edge invariants: local swarm vs remote routes, concurrent effort conflicts, remote save rollback, disconnected lead, and close during admission', async () => {
    // 1. Local swarm retry_key is refused BEFORE remote start AND before remote follow-up send (elsewhereSend).
    const remoteRoot = await mkdtemp(join(tmpdir(), 'sotto-remote-r2-'))
    cleanups.push(() => rm(remoteRoot, { recursive: true, force: true }))
    const remoteCalls: string[] = []
    const forgottenBranches: string[] = []
    const remote = new DesktopRemoteDelegations(remoteRoot, {
      machineName: () => 'Remote Mac',
      localHostId: () => LOCAL_HOST_ID,
      letGo: async landed => { forgottenBranches.push(landed.moveId) },
    })
    remote.useHosts({
      subscribeConnected: () => () => undefined,
      remoteConnections: () => [{
        hostId: REMOTE_HOST_ID,
        kind: 'remote',
        service: {
          supportsDelegationRemote: true,
          delegationRemoteAsk: async ask => {
            remoteCalls.push(ask.type)
            return { status: 'ok', delegation: { id: randomUUID(), thread: 'remote-thread-r2', outcome: 'working' } }
          },
        },
      }],
    })
    remote.useDelivery(async () => undefined)
    cleanups.push(() => remote.close())
    await remote.load()

    let routeRemote = false
    const machines: DelegationMachines = {
      setting: () => (routeRemote ? REMOTE_HOST_ID : 'this-computer'),
      name: id => (id === REMOTE_HOST_ID ? 'Remote Mac' : 'This computer'),
      place: async () => (routeRemote
        ? { hostId: REMOTE_HOST_ID, projectId: 'remote-project', receipt: { hostId: REMOTE_HOST_ID, name: 'Remote Mac', awayFromDefault: true } }
        : { hostId: LOCAL_HOST_ID, projectId: 'project', receipt: { hostId: LOCAL_HOST_ID, name: 'This computer', awayFromDefault: false } }),
      list: async () => ({ status: 'ok', machines: [] }),
    }
    const f = await swarmFixture({ machines, remote })
    const localSwarmKey = randomUUID()
    expect((await f.start(['Angle 1', 'Angle 2'], localSwarmKey)).receipt).toMatchObject({ status: 'ok' })

    // Create an ordinary remote thread first so elsewhereSend can target it.
    routeRemote = true
    const remoteSeedKey = randomUUID()
    const remoteSingle = await f.delegation.delegate('parent', {
      work: 'code-review', brief: 'Remote seed', provider: 'codex', model: 'model', permission: 'approval-required',
      machine: REMOTE_HOST_ID, retry_key: remoteSeedKey, wait_seconds: 0,
    }) as { status: string; delegation: { thread: string } }
    expect(remoteSingle.status).toBe('ok')
    const callsBeforeConflict = remoteCalls.length

    // Reusing the local swarm key for a remote start OR remote send must be refused locally without contacting the host.
    expect(await f.delegation.delegate('parent', {
      work: 'code-review', brief: 'Remote start stealing swarm key', provider: 'codex', model: 'model', permission: 'approval-required',
      machine: REMOTE_HOST_ID, retry_key: localSwarmKey, wait_seconds: 0,
    })).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })
    expect(await f.delegation.delegate('parent', {
      work: 'code-review', brief: 'Remote send stealing swarm key', thread: remoteSingle.delegation.thread,
      retry_key: localSwarmKey, wait_seconds: 0,
    })).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })
    // Reusing a saved remote delegation's key for a local follow-up send OR startSwarmForLead must also be refused.
    routeRemote = false
    const localChild = f.created[0]!
    expect(await f.delegation.delegate('parent', {
      work: 'code-review', brief: 'Local follow-up stealing remote key', thread: localChild,
      retry_key: remoteSeedKey, wait_seconds: 0,
    })).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })
    await expect(f.delegation.startSwarmForLead(localChild, {
      work: 'code-review', brief: 'Lead stealing remote key', count: 2, prompts: ['A', 'B'], retry_key: remoteSeedKey, wait_seconds: 0,
    }, { id: randomUUID(), ownerThreadId: 'parent', retryKey: remoteSeedKey, rootUserMessageId: 'parent-ask' })).rejects.toThrow('This swarm retry belongs to another request.')
    expect(remoteCalls.length).toBe(callsBeforeConflict)

    // 2. DesktopRemoteDelegations: blocked save deduplicates identical retry (no premature read) and failed save rolls back local state + remote branch & queue reservation.
    const originalRemoteSave = (remote as unknown as { save(): Promise<void> }).save.bind(remote)
    let rejectRemoteSave!: (err: Error) => void
    let remoteSaveEntered = false
    const remoteSaveSpy = vi.spyOn(remote as unknown as { save(): Promise<void> }, 'save').mockImplementationOnce(
      () => new Promise<void>((_, reject) => { remoteSaveEntered = true; rejectRemoteSave = reject }),
    )
    const remoteFailKey = randomUUID()
    const failedMoveId = randomUUID()
    const failedReservation = randomUUID()
    const placement = { hostId: REMOTE_HOST_ID, projectId: 'remote-project', receipt: { hostId: REMOTE_HOST_ID, name: 'Remote Mac', awayFromDefault: true } }
    const askOpts = {
      levels: 0, rootUserMessageId: 'parent-ask', runtimeMode: 'auto' as const, input: { work: 'code-review', brief: 'X' },
      retryKey: remoteFailKey, inputDigest: 'a'.repeat(64), isSwarm: false, waitMs: 0,
      branch: { moveId: failedMoveId, branch: 'feat/test', madeFrom: { thread: 'parent' } },
      reservation: failedReservation,
    }
    const rp1 = remote.start('parent', 'code-review', placement, askOpts)
    await vi.waitFor(() => expect(remoteSaveEntered).toBe(true))
    const rp2 = remote.start('parent', 'code-review', placement, askOpts)
    rejectRemoteSave(new Error('remote-disk-full'))
    await expect(rp1).rejects.toThrow('remote-disk-full')
    await expect(rp2).rejects.toThrow('remote-disk-full')
    remoteSaveSpy.mockImplementation(originalRemoteSave)
    expect(remote.retried('parent', remoteFailKey)).toBeUndefined()
    expect(remote.pendingStarts(REMOTE_HOST_ID)).toEqual([])
    expect(forgottenBranches).toContain(failedMoveId)
    expect(remoteCalls.filter(call => call === 'release')).toHaveLength(2)
    expect(remoteCalls.filter(call => call === 'read')).toHaveLength(0)

    // 3. Live concurrent role-held requests differing only in effort ('high' vs 'low') are rejected (not merged via heldDigest).
    let releaseEffortPlace!: () => void
    const effortGate = new Promise<void>(resolve => { releaseEffortPlace = resolve })
    let gateOnce = true
    const fEffort = await swarmFixture({
      machines: {
        setting: () => 'this-computer',
        name: () => 'This computer',
        place: async () => {
          if (gateOnce) { gateOnce = false; await effortGate }
          return { hostId: LOCAL_HOST_ID, projectId: 'project', receipt: { hostId: LOCAL_HOST_ID, name: 'This computer', awayFromDefault: false } }
        },
        list: async () => ({ status: 'ok', machines: [] }),
      },
      roles: () => ({ 'code-review': { providerId: 'codex', modelId: 'model', reasoningEffort: null, speed: null, permission: 'approval-required' } }),
    })
    const effortKey = randomUUID()
    const highReq = fEffort.delegation.delegate('parent', {
      work: 'code-review', brief: 'Role held effort race', provider: 'codex', model: 'other-model', effort: 'high',
      permission: 'approval-required', machine: LOCAL_HOST_ID, retry_key: effortKey, wait_seconds: 0,
    })
    const lowReq = await fEffort.delegation.delegate('parent', {
      work: 'code-review', brief: 'Role held effort race', provider: 'codex', model: 'other-model', effort: 'low',
      permission: 'approval-required', machine: LOCAL_HOST_ID, retry_key: effortKey, wait_seconds: 0,
    })
    expect(lowReq).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })
    releaseEffortPlace()
    expect(await highReq).toMatchObject({ status: 'ok' })

    // 4. Disconnected snapshot omitting lead must NOT mark synthesis failed or drop observation.
    const fDisc = await swarmFixture({ ceiling: 4 })
    const { receipt: rDisc } = await fDisc.start(['Angle D1', 'Angle D2'])
    await fDisc.finish(rDisc.lead.thread)
    await fDisc.finish(rDisc.receipts[0]!.thread!)
    await fDisc.finish(rDisc.receipts[1]!.thread!)
    await vi.waitFor(() => expect(fDisc.told.filter(item => item.threadId === rDisc.lead.thread)).toHaveLength(1))
    const savedThreads = [...fDisc.snapshot.threads]
    fDisc.snapshot.connected = false
    fDisc.snapshot.threads = []
    fDisc.observe()
    expect(fDisc.delegation.swarmForThread(rDisc.lead.thread)?.synthesisFailed).toBeUndefined()
    // Reconnect and finish synthesis cleanly.
    fDisc.snapshot.connected = true
    fDisc.snapshot.threads = savedThreads
    await fDisc.finish(rDisc.lead.thread)
    expect(fDisc.delegation.swarmForThread(rDisc.lead.thread)).toMatchObject({ synthesisDone: true })

    // 5. Closing while admission save is in flight must NOT enqueue a worker after close().
    const fClose = await swarmFixture({ ceiling: 1 })
    fClose.snapshot.threads.push(makeThread('busy', { status: 'running' }))
    let releaseCloseSave!: () => void
    let closeSaveEntered = false
    const origCloseSave = (fClose.delegation as unknown as { save(): Promise<void> }).save.bind(fClose.delegation)
    vi.spyOn(fClose.delegation as unknown as { save(): Promise<void> }, 'save').mockImplementationOnce(async () => {
      closeSaveEntered = true
      await new Promise<void>(resolve => { releaseCloseSave = resolve })
      return await origCloseSave()
    })
    const pendingSingle = fClose.delegation.delegate('parent', {
      work: 'code-review', brief: 'Closing mid-save', provider: 'codex', model: 'model',
      permission: 'approval-required', retry_key: randomUUID(), wait_seconds: 0,
    })
    await vi.waitFor(() => expect(closeSaveEntered).toBe(true))
    fClose.delegation.close()
    releaseCloseSave()
    expect(await pendingSingle).toMatchObject({ status: 'refused', code: 'PROVIDER_UNAVAILABLE' })
    expect(fClose.admission.reserved(THIS_COMPUTER)).toBe(0)
  })

  it('prevents duplicate synthesis sends if lead turn stops mid-send (L1), rescans after history loads (N1), and refuses changed remote follow-up retries (N3)', async () => {
    // SBB-3018-L1: lead's planning turn ends in 'stopped' while synthesis wake-up delivery is still in flight -> must NOT send twice.
    let releaseWakeUp!: () => void
    let wakeUpCalls = 0
    const fL1 = await swarmFixture({
      deliverWakeUp: async (threadId, news) => {
        if (news.swarmId) {
          wakeUpCalls++
          await new Promise<void>(resolve => { releaseWakeUp = resolve })
          const target = fL1.snapshot.threads.find(item => item.id === threadId)!
          const messageId = randomUUID()
          target.messages.push({ id: messageId, role: 'user', text: 'Synthesis wake-up', wakeUp: true, hiddenWakeUp: true, createdAt: AT })
          target.lastUserMessageId = messageId
          target.lastTurn = { id: messageId, status: 'running' }
          target.status = 'running'
        }
      },
    })
    const { receipt: rL1 } = await fL1.start(['Angle L1', 'Angle L2'])
    await fL1.finish(rL1.receipts[0]!.thread!)
    await fL1.finish(rL1.receipts[1]!.thread!)
    await vi.waitFor(() => expect(wakeUpCalls).toBe(1))

    // Lead's prior planning turn stops while synthesis wake-up is still awaiting delivery.
    await fL1.finish(rL1.lead.thread, 'interrupted')
    fL1.observe()
    fL1.observe()
    await fL1.flushSaves()
    expect(wakeUpCalls).toBe(1)

    releaseWakeUp()
    await fL1.flushSaves()
    expect(wakeUpCalls).toBe(1)
    await fL1.finish(rL1.lead.thread)
    expect(fL1.delegation.swarmForThread(rL1.lead.thread)).toMatchObject({ synthesisDone: true })
    expect(await fL1.delegation.read('parent', { delegation: rL1.lead.delegation! })).toMatchObject({
      status: 'ok',
      delegation: { outcome: 'answered' },
    })

    // SBB-3018-N1: idle lead after restart with empty/errored history must neither resend synthesis nor poison synthesisScanHead.
    const fN1 = await swarmFixture()
    const { receipt: rN1 } = await fN1.start(['Angle N1', 'Angle N2'])
    await fN1.finish(rN1.lead.thread)
    await fN1.finish(rN1.receipts[0]!.thread!)
    await fN1.finish(rN1.receipts[1]!.thread!)
    await vi.waitFor(() => expect(fN1.told.filter(item => item.threadId === rN1.lead.thread)).toHaveLength(1))

    const diskN1 = await fN1.readDisk()
    delete diskN1.swarms![0]!.synthesisMessageId
    diskN1.swarms![0]!.completionSent = false
    await writeFile(join(fN1.root, 'delegations.json'), JSON.stringify(diskN1))
    const leadN1 = fN1.snapshot.threads.find(item => item.id === rN1.lead.thread)!
    const synthMsg = leadN1.messages.at(-1)!
    const laterUser = randomUUID()
    // Before history loads: lead is idle, summary names laterUser as head, messages are empty, and historyStatus is 'error'.
    leadN1.status = 'idle'
    leadN1.lastTurn = { id: laterUser, status: 'completed' }
    leadN1.messages = []
    leadN1.lastUserMessageId = undefined
    leadN1.summary = { lastUser: { id: laterUser, text: 'Later user turn', createdAt: AT } } as never
    leadN1.historyStatus = 'error'

    const restoredN1 = await swarmFixture({ root: fN1.root, snapshot: fN1.snapshot })
    restoredN1.observe()
    await restoredN1.flushSaves()
    expect(restoredN1.told.filter(item => item.threadId === rN1.lead.thread)).toHaveLength(0)
    expect(restoredN1.delegation.swarmOutcome(rN1.lead.thread, leadN1)).toEqual({ pending: true })

    // History later loads with the SAME head: must rescan and recover synthMsg!
    leadN1.messages = [
      synthMsg,
      { id: randomUUID(), role: 'assistant', text: 'Full synthesis', createdAt: AT },
      { id: laterUser, role: 'user', text: 'Later user turn', createdAt: AT },
    ]
    leadN1.lastUserMessageId = laterUser
    leadN1.historyStatus = 'ready'
    expect(restoredN1.delegation.swarmOutcome(rN1.lead.thread, leadN1)).toMatchObject({ pending: false, messageId: synthMsg.id })

    // SBB-3018-N3: changed remote follow-up send under the same retry_key and direct remote start/send conflicts return RETRY_KEY_CONFLICT.
    const remoteRoot = await mkdtemp(join(tmpdir(), 'sotto-remote-n3-'))
    cleanups.push(() => rm(remoteRoot, { recursive: true, force: true }))
    const remote = new DesktopRemoteDelegations(remoteRoot, {
      machineName: () => 'Remote Mac',
      localHostId: () => LOCAL_HOST_ID,
    })
    remote.useHosts({
      subscribeConnected: () => () => undefined,
      remoteConnections: () => [{
        hostId: REMOTE_HOST_ID,
        kind: 'remote',
        service: {
          supportsDelegationRemote: true,
          delegationRemoteAsk: async () => ({
            status: 'ok',
            delegation: { id: randomUUID(), thread: 'remote-thread-n3', outcome: 'working' },
          }),
        },
      }],
    })
    remote.useDelivery(async () => undefined)
    cleanups.push(() => remote.close())
    await remote.load()

    const placement = { hostId: REMOTE_HOST_ID, projectId: 'remote-project', receipt: { hostId: REMOTE_HOST_ID, name: 'Remote Mac', awayFromDefault: true } }
    const startKey = randomUUID()
    const startedRemote = await remote.start('parent', 'code-review', placement, {
      levels: 0, rootUserMessageId: 'parent-ask', runtimeMode: 'auto', input: { work: 'code-review', brief: 'Start' },
      retryKey: startKey, inputDigest: '1'.repeat(64), isSwarm: false, waitMs: 0,
    })
    expect(startedRemote).toMatchObject({ status: 'ok' })
    // Direct start() conflict on saved byRetry record.
    expect(await remote.start('parent', 'code-review', placement, {
      levels: 0, rootUserMessageId: 'parent-ask', runtimeMode: 'auto', input: { work: 'code-review', brief: 'Changed start' },
      retryKey: startKey, inputDigest: '2'.repeat(64), isSwarm: false, waitMs: 0,
    })).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })

    const fN3 = await swarmFixture({
      machines: {
        setting: () => REMOTE_HOST_ID,
        name: () => 'Remote Mac',
        place: async () => placement,
        list: async () => ({ status: 'ok', machines: [] }),
      },
      remote,
    })
    const remoteThreadKey = `host:${REMOTE_HOST_ID}:remote-thread-n3`
    const sendKey = randomUUID()
    expect(await fN3.delegation.delegate('parent', {
      work: 'code-review', brief: 'Follow-up one', thread: remoteThreadKey, retry_key: sendKey, wait_seconds: 0,
    })).toMatchObject({ status: 'ok' })
    // Changed follow-up send reusing the same retry_key must be refused with RETRY_KEY_CONFLICT.
    expect(await fN3.delegation.delegate('parent', {
      work: 'code-review', brief: 'Changed follow-up two', thread: remoteThreadKey, retry_key: sendKey, wait_seconds: 0,
    })).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })
  })
})
