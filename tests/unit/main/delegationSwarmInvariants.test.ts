// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DelegationService, type DelegationControlHooks, type DelegationCoordinator } from '../../../src/main/agents/delegation'
type DelegationMachines = NonNullable<ConstructorParameters<typeof DelegationService>[0]['machines']>
import { WorkerAdmission } from '../../../src/main/agents/workerAdmission'
import { EMPTY_AGENT_HOST, type AgentHostSnapshot, type AgentThread } from '../../../src/shared/agents'
import type { DelegationNews } from '../../../src/shared/delegation'
import { swarmMemberTerminal, type SwarmReceipt, type WorkerSwarm } from '../../../src/shared/workerSwarms'
import type { WorkerRoleChoices } from '../../../src/shared/workerRoles'

const roots: string[] = []
const cleanups: (() => void)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  for (const root of roots.splice(0)) {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes('sotto-delegation-swarm-inv-')) throw new Error('Unexpected test directory')
    await rm(root, { recursive: true, force: true })
  }
})

const AT = '2026-10-15T00:00:00.000Z'
const LOCAL_HOST_ID = '11111111-1111-4111-8111-111111111111'
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

const makeThread = (id: string, patch: Partial<AgentThread> = {}): AgentThread => ({
  id,
  projectId: 'project',
  providerId: 'codex',
  title: id,
  modelId: 'model',
  status: 'idle',
  messages: [],
  requests: [],
  ...patch,
})

interface SwarmFixtureOptions {
  readonly ceiling?: number
  readonly existing?: { readonly root: string; readonly snapshot: AgentHostSnapshot }
  readonly machines?: DelegationMachines
  readonly roles?: () => WorkerRoleChoices
  readonly queued?: DelegationNews[]
  readonly pendingWork?: () => boolean
  readonly deliverSend?: (threadId: string, draftId: string) => 'accepted' | 'uncertain'
}

async function swarmFixture(opts: SwarmFixtureOptions = {}) {
  const root = opts.existing?.root ?? await mkdtemp(join(tmpdir(), 'sotto-delegation-swarm-inv-'))
  if (!opts.existing) roots.push(root)
  const snapshot: AgentHostSnapshot = opts.existing?.snapshot ?? {
    ...structuredClone(EMPTY_AGENT_HOST),
    hostId: LOCAL_HOST_ID,
    connected: true,
    projects: [{ id: 'project', title: 'Project', path: join(root, 'project') }],
    models: [
      { id: 'model', provider: 'Codex', providerId: 'codex', name: 'Model', ready: true, runtimeModes: ['approval-required', 'auto'] },
      { id: 'model-alt', provider: 'Codex', providerId: 'codex', name: 'Model Alt', ready: true, runtimeModes: ['approval-required', 'auto'] },
    ],
    threads: [
      makeThread('parent', {
        status: 'idle',
        runtimeMode: 'auto',
        lastUserMessageId: 'root',
        messages: [{ id: 'root', role: 'user', text: 'Run swarm', createdAt: AT }],
      }),
    ],
  }
  const ceiling = opts.ceiling ?? 4
  const admission = new WorkerAdmission({
    ceiling: () => ceiling,
    working: () => new Set(snapshot.threads.filter(item => item.status === 'running').map(item => item.id)),
  })
  let hooks: DelegationControlHooks | undefined
  const created: { id: string; workingCopy?: string | undefined }[] = []
  const sent: string[] = []
  const told: { threadId: string; news: DelegationNews }[] = []
  const delivery = { queued: opts.queued ?? [] as DelegationNews[], pending: false }
  const control: DelegationCoordinator = {
    hostId: () => LOCAL_HOST_ID,
    watcherSnapshot: () => snapshot,
    configuration: () => ({ newThreadRuntimeMode: 'auto' }),
    useDelegation: given => { hooks = given; return () => { hooks = undefined } },
    commandFromDelegation: async (command, guard) => {
      guard?.()
      if (command.type === 'create-thread') {
        created.push({ id: command.threadId!, workingCopy: command.workingCopy })
        snapshot.threads.push(makeThread(command.threadId!, { modelId: command.modelId! }))
      } else if (command.type === 'manual-send') {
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
        // Uncertain delivery: message did not land in target.messages and deliveredDrafts omits it.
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
    ...(opts.roles ? { roles: opts.roles } : {}),
  })
  cleanups.push(() => { delegation.close(); admission.close() })
  await delegation.recover()

  const finish = async (id: string, status: 'completed' | 'failed' | 'interrupted' = 'completed', reply = 'Complete synthesis with sources and gaps named.') => {
    const target = snapshot.threads.find(item => item.id === id)!
    target.status = status === 'failed' ? 'error' : 'idle'
    target.lastTurn = { id: target.lastUserMessageId!, status }
    if (status === 'completed') target.messages.push({ id: randomUUID(), role: 'assistant', text: reply, createdAt: AT })
    hooks!.observe(snapshot)
    await settle()
    await settle()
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
    await (delegation as unknown as { save(): Promise<void> }).save()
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
    finish,
    start,
    readDisk,
    observe: () => hooks!.observe(snapshot),
    newsReady: (threadId: string, news: DelegationNews[]) => hooks!.newsReady!(threadId, news),
    userCommand: (command: Parameters<DelegationControlHooks['userCommand']>[0], threadId: string) => hooks!.userCommand(command, threadId, false),
  }
}

describe('Invariant 1: Concurrent delegateSwarm (callerId, retry_key) single-flight and rollback', () => {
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

    // Fire two identical swarm starts concurrently while place() is pending.
    const call1 = f.delegation.delegate('parent', input) as Promise<SwarmReceipt & { status: string }>
    const call2 = f.delegation.delegate('parent', input) as Promise<SwarmReceipt & { status: string }>
    await vi.waitFor(() => expect(placeSpy).toHaveBeenCalledTimes(1))

    releasePlace()
    const [r1, r2] = await Promise.all([call1, call2])

    // Must start exactly ONE swarm (1 lead + 2 angles = 3 threads) and return the identical receipt to both callers.
    expect(r1.status).toBe('ok')
    expect(r2.status).toBe('ok')
    expect(r1.swarmId).toBe(r2.swarmId)
    expect(r1.lead.thread).toBe(r2.lead.thread)
    // 1 swarm placement (single-flight before releasePlace) + 1 lead + 2 angles = 4 total; a double-start would call 8 times.
    expect(placeSpy).toHaveBeenCalledTimes(4)
    expect(f.created).toHaveLength(3)
    const disk = await f.readDisk()
    expect(disk.swarms).toHaveLength(1)
  })

  it('refuses a concurrent delegateSwarm with the same (callerId, retry_key) and different input digest without clobbering the first', async () => {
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
      brief: 'First swarm',
      provider: 'codex' as const,
      model: 'model',
      permission: 'approval-required' as const,
      count: 2,
      prompts: ['Angle 1', 'Angle 2'],
      retry_key: retryKey,
      machine: LOCAL_HOST_ID,
      wait_seconds: 0,
    }

    const first = f.delegation.delegate('parent', base) as Promise<SwarmReceipt & { status: string }>
    const conflicting = await f.delegation.delegate('parent', { ...base, brief: 'Different swarm' })
    expect(conflicting).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })

    releasePlace()
    const ok = await first
    expect(ok).toMatchObject({ status: 'ok' })
    expect(f.created).toHaveLength(3)
  })

  it('refuses retry_key collisions in both directions between single-thread delegations and swarms', async () => {
    const f = await swarmFixture()
    const retryKey = randomUUID()
    const single = await f.delegation.delegate('parent', {
      work: 'code-review',
      brief: 'Single delegation',
      provider: 'codex',
      model: 'model',
      permission: 'approval-required',
      retry_key: retryKey,
      wait_seconds: 0,
    })
    expect(single).toMatchObject({ status: 'ok' })

    const collision = await f.delegation.delegate('parent', {
      work: 'code-review',
      brief: 'Swarm reusing single retry key',
      provider: 'codex',
      model: 'model',
      permission: 'approval-required',
      count: 2,
      prompts: ['Angle A', 'Angle B'],
      retry_key: retryKey,
      wait_seconds: 0,
    })
    expect(collision).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })
    expect(f.created).toHaveLength(1)

    const swarmKey = randomUUID()
    const started = await f.start(['Angle A', 'Angle B'], swarmKey)
    expect(started.receipt).toMatchObject({ status: 'ok' })
    const reverseCollision = await f.delegation.delegate('parent', {
      work: 'code-review',
      brief: 'Single delegation reusing swarm retry key',
      provider: 'codex',
      model: 'model',
      permission: 'approval-required',
      retry_key: swarmKey,
      wait_seconds: 0,
    })
    expect(reverseCollision).toMatchObject({ status: 'refused', code: 'RETRY_KEY_CONFLICT' })
    expect(f.created).toHaveLength(4)
  })

  it('rolls back in-memory swarm indexes when save() fails in delegateSwarm or startSwarmForLead so retry succeeds cleanly', async () => {
    const f = await swarmFixture()
    const saveSpy = vi.spyOn(f.delegation as unknown as { save(): Promise<void> }, 'save')
    saveSpy.mockRejectedValueOnce(new Error('disk-full'))

    const retryKey = randomUUID()
    const failed = await f.start(['Angle 1', 'Angle 2'], retryKey)
    expect(failed.receipt).toMatchObject({ status: 'refused', code: 'PROVIDER_UNAVAILABLE' })
    expect(f.created).toHaveLength(0)

    // After disk recovers, retrying with the SAME retry_key must succeed (no ghost swarm left in swarmByRetry!).
    saveSpy.mockRestore()
    const retried = await f.start(['Angle 1', 'Angle 2'], retryKey)
    expect(retried.receipt).toMatchObject({ status: 'ok' })
    expect(f.created).toHaveLength(3)

    // Same rollback guarantee in startSwarmForLead.
    const lead2 = makeThread('watcher-lead-2')
    f.snapshot.threads.push(lead2)
    const swarmId2 = randomUUID()
    const saveSpy2 = vi.spyOn(f.delegation as unknown as { save(): Promise<void> }, 'save')
    saveSpy2.mockRejectedValueOnce(new Error('disk-full'))
    const identity = { id: swarmId2, ownerThreadId: 'parent', retryKey: randomUUID(), rootUserMessageId: 'root' }
    await expect(f.delegation.startSwarmForLead(lead2.id, failed.input, identity)).rejects.toThrow('disk-full')
    expect(f.delegation.swarmReceiptForLead(lead2.id)).toBeUndefined()
    saveSpy2.mockRestore()
    const recoveredLead = await f.delegation.startSwarmForLead(lead2.id, failed.input, identity)
    expect(recoveredLead.swarmId).toBe(swarmId2)
  })

  it('retains askedDigest across role-held delegateSwarm retries', async () => {
    let roleModel = 'model'
    const f = await swarmFixture({
      roles: () => ({ 'code-review': { modelId: roleModel, reasoningEffort: null, runtimeMode: 'approval-required' } }),
    })
    const retryKey = randomUUID()
    // Caller asks for model-alt, but role holds it to `model`.
    const asked = {
      work: 'code-review' as const,
      brief: 'Role-held swarm',
      provider: 'codex' as const,
      model: 'model-alt',
      permission: 'approval-required' as const,
      count: 2,
      prompts: ['A1', 'A2'],
      retry_key: retryKey,
      wait_seconds: 0,
    }
    const first = await f.delegation.delegate('parent', asked) as SwarmReceipt & { status: string }
    expect(first).toMatchObject({ status: 'ok' })

    // Role changes to model-alt; retrying the EXACT same call must still match askedDigest and return the existing swarm.
    roleModel = 'model-alt'
    const retry = await f.delegation.delegate('parent', asked) as SwarmReceipt & { status: string }
    expect(retry).toMatchObject({ status: 'ok', swarmId: first.swarmId })
    expect(f.created).toHaveLength(3)
  })
})

describe('Invariant 2: swarmMemberTerminal paused & unknown deadlock and admission-slot invariants', () => {
  it('treats paused and unknown as terminal states in swarmMemberTerminal', () => {
    expect(swarmMemberTerminal('paused')).toBe(true)
    expect(swarmMemberTerminal('unknown')).toBe(true)
    expect(swarmMemberTerminal('planned')).toBe(false)
    expect(swarmMemberTerminal('queued')).toBe(false)
    expect(swarmMemberTerminal('working')).toBe(false)
    expect(swarmMemberTerminal('background')).toBe(false)
  })

  it('completes a swarm and wakes its lead when an angle ends in paused (user takeover), allowing settlement with zero leaked slots', async () => {
    const f = await swarmFixture()
    const { receipt } = await f.start()
    await f.finish(receipt.lead.thread)
    // Angle 0 finishes normally.
    await f.finish(receipt.receipts[0]!.thread!)
    // Angle 1's brief turn is interrupted and superseded by the user's own message -> outcome becomes 'paused'.
    const angle1 = f.snapshot.threads.find(item => item.id === receipt.receipts[1]!.thread)!
    const briefMsgId = angle1.lastUserMessageId!
    const userMsgId = randomUUID()
    angle1.activities = [{ id: 'turn-brief', sequence: 0, kind: 'turn', turnId: 'native-brief', afterMessageId: briefMsgId, status: 'interrupted', title: 'Turn', startedAt: AT }]
    angle1.messages.push({ id: userMsgId, role: 'user', text: 'User takes over angle 1', createdAt: AT })
    angle1.lastUserMessageId = userMsgId
    angle1.lastTurn = { id: userMsgId, status: 'completed' }
    angle1.status = 'idle'
    f.observe()
    await settle()

    expect(f.delegation.swarmReceiptForLead(receipt.lead.thread)?.receipts.map(item => item.state)).toEqual(['answered', 'paused'])
    expect(f.delegation.canSettle(receipt.receipts[1]!.thread!)).toBe(true)
    // Swarm MUST NOT deadlock: completion wake-up reaches lead so lead can synthesize.
    await vi.waitFor(() => expect(f.told.filter(item => item.threadId === receipt.lead.thread)).toHaveLength(1))
    await f.finish(receipt.lead.thread)
    expect(f.delegation.canSettle(receipt.lead.thread)).toBe(true)
    expect(f.admission.reserved('this-computer')).toBe(0)
  })

  it('completes a swarm when an angle reaches permanent unknown (deleted thread or unconfirmed delivery) without deadlocking', async () => {
    // Sub-case A: angle thread deleted (unknownBecause: 'gone').
    const f = await swarmFixture()
    const { receipt } = await f.start()
    await f.finish(receipt.lead.thread)
    await f.finish(receipt.receipts[0]!.thread!)
    const goneId = receipt.receipts[1]!.thread!
    f.snapshot.threads = f.snapshot.threads.filter(item => item.id !== goneId)
    f.observe()
    await settle()

    expect(f.delegation.swarmReceiptForLead(receipt.lead.thread)?.receipts.map(item => item.state)).toEqual(['answered', 'unknown'])
    await vi.waitFor(() => expect(f.told.filter(item => item.threadId === receipt.lead.thread)).toHaveLength(1))
    await f.finish(receipt.lead.thread)
    expect(f.delegation.canSettle(receipt.lead.thread)).toBe(true)
    expect(f.admission.reserved('this-computer')).toBe(0)

    // Sub-case B: angle delivery never confirmed (unknownBecause: 'unconfirmed').
    let sends = 0
    const f2 = await swarmFixture({
      deliverSend: () => (++sends === 3 ? 'uncertain' : 'accepted'),
    })
    const { receipt: r2 } = await f2.start()
    await f2.finish(r2.lead.thread)
    await f2.finish(r2.receipts[0]!.thread!)
    f2.observe()
    await settle()

    expect(f2.delegation.swarmReceiptForLead(r2.lead.thread)?.receipts.map(item => item.state)).toEqual(['answered', 'unknown'])
    await vi.waitFor(() => expect(f2.told.filter(item => item.threadId === r2.lead.thread)).toHaveLength(1))
    await f2.finish(r2.lead.thread)
    expect(f2.delegation.canSettle(r2.lead.thread)).toBe(true)
    expect(f2.admission.reserved('this-computer')).toBe(0)
  })

  it('releases the swarm-synthesis admission slot and notifies the parent when synthesis ends in paused or lead thread is deleted', async () => {
    // Sub-case A: user takes over the lead during synthesis -> synthesis outcome is 'paused'.
    const f = await swarmFixture({ ceiling: 1 })
    const { receipt } = await f.start(['Only angle 1', 'Only angle 2'])
    await f.finish(receipt.lead.thread)
    await vi.waitFor(() => expect(f.sent).toContain(receipt.receipts[0]!.thread))
    await f.finish(receipt.receipts[0]!.thread!)
    await vi.waitFor(() => expect(f.sent).toContain(receipt.receipts[1]!.thread))
    await f.finish(receipt.receipts[1]!.thread!)
    await vi.waitFor(() => expect(f.told.filter(item => item.threadId === receipt.lead.thread)).toHaveLength(1))
    // Synthesis holds the single machine slot.
    expect(f.admission.reserved('this-computer')).toBe(1)

    // User interrupts synthesis and sends a message in the lead thread -> watcherTurnOutcome returns 'paused'.
    const lead = f.snapshot.threads.find(item => item.id === receipt.lead.thread)!
    const synthesisMsgId = lead.lastUserMessageId!
    const userMsg = randomUUID()
    lead.activities = [{ id: 'turn-synth', sequence: 0, kind: 'turn', turnId: 'native-synth', afterMessageId: synthesisMsgId, status: 'interrupted', title: 'Turn', startedAt: AT }]
    lead.messages.push({ id: userMsg, role: 'user', text: 'User interrupts synthesis', createdAt: AT })
    lead.lastUserMessageId = userMsg
    lead.lastTurn = { id: userMsg, status: 'completed' }
    lead.status = 'idle'
    f.observe()
    await settle()

    // Admission slot MUST be released immediately (zero leak!), synthesisFailed recorded, and parent notified.
    expect(f.admission.reserved('this-computer')).toBe(0)
    expect(f.delegation.swarmForThread(receipt.lead.thread)).toMatchObject({ synthesisDone: false, synthesisFailed: 'failed' })
    expect(f.delegation.canSettle(receipt.lead.thread)).toBe(true)
    await vi.waitFor(() => expect(f.told.some(item => item.threadId === 'parent' && item.news.items[0]?.delegationId === receipt.lead.delegation)).toBe(true))

    // Sub-case B: lead thread deleted while synthesis holds the single machine slot.
    const f2 = await swarmFixture({ ceiling: 1 })
    const { receipt: r2 } = await f2.start(['Angle X', 'Angle Y'])
    await f2.finish(r2.lead.thread)
    await vi.waitFor(() => expect(f2.sent).toContain(r2.receipts[0]!.thread))
    await f2.finish(r2.receipts[0]!.thread!)
    await vi.waitFor(() => expect(f2.sent).toContain(r2.receipts[1]!.thread))
    await f2.finish(r2.receipts[1]!.thread!)
    await vi.waitFor(() => expect(f2.told.filter(item => item.threadId === r2.lead.thread)).toHaveLength(1))
    expect(f2.admission.reserved('this-computer')).toBe(1)

    f2.snapshot.threads = f2.snapshot.threads.filter(item => item.id !== r2.lead.thread)
    f2.observe()
    await settle()

    expect(f2.admission.reserved('this-computer')).toBe(0)
    await vi.waitFor(() => expect(f2.told.some(item => item.threadId === 'parent' && item.news.items[0]?.outcome === 'unknown')).toBe(true))
  })

  it('replaces a stale queued newsReady admission callback on recovery so synthesis delivers when capacity opens', async () => {
    let blockWakeUp = true
    const f = await swarmFixture({ ceiling: 4 })
    const { receipt } = await f.start()
    await f.finish(receipt.lead.thread)
    // Intercept deliverWakeUp so synthesisStarted is saved while completionSent stays undefined.
    const control = (f.delegation as unknown as { options: { control: DelegationCoordinator } }).options.control
    const realDeliver = control.deliverWakeUp
    let attempted = false
    control.deliverWakeUp = async (threadId, news, opts) => {
      if (blockWakeUp) { attempted = true; throw new Error('temporary-failure') }
      return realDeliver(threadId, news, opts)
    }
    await f.finish(receipt.receipts[0]!.thread!)
    await f.finish(receipt.receipts[1]!.thread!)
    await vi.waitFor(() => expect(attempted).toBe(true))
    await settle()
    await f.readDisk()
    f.delegation.close()
    f.admission.close()

    // Restart at ceiling = 1 with a busy thread occupying the slot AND queued completion news initially present.
    blockWakeUp = false
    const queuedNews: DelegationNews = { source: 'delegation', swarmId: receipt.swarmId, items: [] }
    f.snapshot.threads.push(makeThread('busy', { status: 'running' }))
    const restored = await swarmFixture({ ceiling: 1, existing: { root: f.root, snapshot: f.snapshot }, queued: [queuedNews] })

    // newsReady registers a queued admission entry under `swarm-synthesis:${swarmId}` while busy holds the slot.
    expect(restored.newsReady(receipt.lead.thread, [queuedNews])).toBe(false)
    expect(restored.admission.waiting('this-computer')).toBe(1)

    // Now the queued news disappears BEFORE busy finishes — sendSwarmCompletion must clear the stale newsReady entry and enqueue its own `tell` callback.
    restored.delivery.queued = []
    restored.observe()
    await settle()
    expect(restored.admission.waiting('this-computer')).toBe(1)

    // Once busy finishes, capacity opens and `tell` MUST fire instead of deadlocking behind newsReady's callback!
    restored.snapshot.threads.find(item => item.id === 'busy')!.status = 'idle'
    restored.observe()
    await vi.waitFor(() => expect(restored.told.some(item => item.threadId === receipt.lead.thread && item.news.swarmId === receipt.swarmId)).toBe(true))
  })
})
