// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CheckQueue } from '../../../src/main/agents/checkQueue'
import {
  DelegationService,
  type DelegationControlHooks,
  type DelegationCoordinator,
  type DelegationServiceOptions,
} from '../../../src/main/agents/delegation'
import { WorkerAdmission } from '../../../src/main/agents/workerAdmission'
import { AtomicJsonStore } from '../../../src/main/storage/atomicJsonStore'
import {
  EMPTY_AGENT_HOST,
  type AgentCommand,
  type AgentHostSnapshot,
  type AgentModel,
  type AgentThread,
} from '../../../src/shared/agents'
import type { DelegationNews } from '../../../src/shared/delegation'

const AT = '2026-12-06T00:00:00.000Z'
const LOCAL_HOST_ID = '11111111-1111-4111-8111-111111111111'
const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  for (const root of roots.splice(0)) {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes('sotto-del-4b-')) {
      throw new Error('Unexpected test directory')
    }
    await rm(root, { recursive: true, force: true })
  }
})

const model: AgentModel = {
  id: 'model',
  provider: 'Codex',
  providerId: 'codex',
  name: 'Model',
  ready: true,
  reasoningEfforts: [],
  runtimeModes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
}

const makeThread = (id: string, patch: Partial<AgentThread> = {}): AgentThread => ({
  id,
  projectId: 'project',
  providerId: 'codex',
  title: id,
  modelId: 'model',
  status: 'idle',
  runtimeMode: 'auto',
  updatedAt: AT,
  messages: [{ id: `${id}-ask`, role: 'user', text: 'Work on this', createdAt: AT }],
  requests: [],
  lastUserMessageId: `${id}-ask`,
  worktree: { mode: 'shared', status: 'ready', branch: 'feat/main' },
  ...patch,
})

interface FixtureOptions {
  readonly ceiling?: number
  readonly failCreateFor?: (command: Extract<AgentCommand, { type: 'create-thread' }>) => boolean
  readonly deliverWakeUp?: (threadId: string, news: DelegationNews) => Promise<void>
  readonly remoteStopFor?: (threads: ReadonlySet<string>) => Promise<[]>
}

async function createFixture(options: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sotto-del-4b-'))
  roots.push(root)
  const snapshot: AgentHostSnapshot = {
    ...EMPTY_AGENT_HOST,
    connected: true,
    hostId: LOCAL_HOST_ID,
    projects: [{ id: 'project', providerId: 'codex', title: 'Project', path: join(root, 'project') }],
    models: [model],
    threads: [makeThread('parent')],
  }

  const commands: AgentCommand[] = []
  const interrupts: string[] = []
  const told: Array<{ readonly threadId: string; readonly news: DelegationNews }> = []
  const createdCommands: Array<Extract<AgentCommand, { type: 'create-thread' }>> = []
  const movedIds: string[] = []
  const forgottenHere: Array<{ readonly moveId: string }> = []

  const checks = new CheckQueue('This computer')
  const admission = new WorkerAdmission({
    ceiling: () => options.ceiling ?? 4,
    working: () => new Set(snapshot.threads.filter(thread => thread.status === 'running').map(thread => thread.id)),
  })

  let hooks: DelegationControlHooks | undefined
  const control: DelegationCoordinator = {
    hostId: () => LOCAL_HOST_ID,
    watcherSnapshot: () => snapshot,
    configuration: () => ({ newThreadRuntimeMode: 'auto' }),
    useDelegation: given => {
      hooks = given
      return () => { hooks = undefined }
    },
    commandFromDelegation: async (command, guard) => {
      guard()
      commands.push(command)
      if (command.type === 'create-thread') {
        createdCommands.push(command)
        if (options.failCreateFor?.(command)) {
          return { host: snapshot, error: 'Failed to create worktree' } as never
        }
        const id = command.threadId ?? randomUUID()
        snapshot.threads.push(makeThread(id, {
          modelId: command.modelId ?? 'model',
          runtimeMode: command.runtimeMode ?? 'auto',
          messages: [],
          lastUserMessageId: undefined,
        }))
        return { host: snapshot } as never
      }
      if (command.type === 'manual-send') {
        const target = snapshot.threads.find(item => item.id === command.threadId)!
        const messageId = hooks!.messageIdFor(command.draftId!)!
        target.messages.push({ id: messageId, role: 'user', text: command.text, createdAt: AT })
        target.lastUserMessageId = messageId
        target.lastTurn = { id: messageId, status: 'running' }
        target.status = 'running'
        return {
          host: snapshot,
          deliveredDrafts: [{ threadId: command.threadId, draftId: command.draftId }],
        } as never
      }
      if (command.type === 'interrupt') {
        interrupts.push(command.threadId)
        const target = snapshot.threads.find(item => item.id === command.threadId)
        if (target) target.status = 'idle'
        return { host: snapshot } as never
      }
      return { host: snapshot } as never
    },
    hasPendingThreadWork: () => false,
    hasUserDraft: () => false,
    refreshDelegationObservation: () => undefined,
    deliverWakeUp: async (threadId, news) => {
      told.push({ threadId, news })
      await options.deliverWakeUp?.(threadId, news)
    },
  }

  const branchMoves: NonNullable<DelegationServiceOptions['branchMoves']> = {
    forStart: async (input: { readonly snapshot: boolean; readonly moveId: string }) => {
      movedIds.push(input.moveId)
      return {
        type: 'moved' as const,
        moveId: input.moveId,
        branch: 'feat/main',
        commit: 'a'.repeat(40),
        ref: `refs/sotto/incoming/${input.moveId}/feat/main`,
        ...(input.snapshot ? { snapshot: { untracked: ['a.txt'], untrackedCount: 1 } } : {}),
      }
    },
    forgetHere: async (input: { readonly moveId: string }) => {
      forgottenHere.push({ moveId: input.moveId })
    },
    forget: async () => undefined,
  } as unknown as NonNullable<DelegationServiceOptions['branchMoves']>

  const delegation = new DelegationService({
    directory: root,
    control,
    host: {
      setDelegatedBy: async (threadId, delegatingThreadId) => {
        const target = snapshot.threads.find(item => item.id === threadId)
        if (target) target.delegatedBy = delegatingThreadId
      },
      threadMessage: (threadId, messageId) =>
        snapshot.threads.find(item => item.id === threadId)?.messages.find(item => item.id === messageId),
    },
    historyEnabled: () => true,
    checks,
    branchMoves,
    swarms: { admission },
    ...(options.remoteStopFor ? {
      remote: {
        holds: () => false,
        holdsThread: () => false,
        start: async () => ({}),
        send: async () => ({}),
        read: async () => ({}),
        cancel: async () => ({}),
        list: () => [],
        useDelivery: () => undefined,
        detail: () => undefined,
        retried: () => undefined,
        isOpen: () => false,
        hasOpen: () => false,
        takesBranches: () => false,
        stopFor: options.remoteStopFor,
      } as unknown as NonNullable<DelegationServiceOptions['remote']>,
    } : {}),
    clockTime: () => '14:02',
  })
  await delegation.recover()
  cleanups.push(() => { delegation.close() })

  const completeTurn = (
    threadId: string,
    opts: { readonly reply?: string; readonly backgroundSubagent?: boolean; readonly keepRunning?: boolean } = {},
  ) => {
    const target = snapshot.threads.find(item => item.id === threadId)!
    const lastUser = [...target.messages].reverse().find(message => message.role === 'user')!
    target.messages.push({
      id: randomUUID(),
      role: 'assistant',
      text: opts.reply ?? 'Done.',
      turnMessageId: lastUser.id,
      createdAt: AT,
    })
    target.lastTurn = { id: lastUser.id, status: 'completed' }
    target.activities = [
      ...(target.activities ?? []),
      {
        id: `turn-${lastUser.id}`,
        turnId: lastUser.id,
        sequence: (target.activities?.length ?? 0) + 1,
        afterMessageId: lastUser.id,
        kind: 'turn',
        status: 'completed',
        title: 'Turn',
        startedAt: AT,
        completedAt: AT,
      },
    ]
    target.status = opts.keepRunning ? 'running' : 'idle'
    target.backgroundWork = opts.backgroundSubagent
      ? [{ id: 'bg-subagent', type: 'subagent', label: 'Background worker', startedAt: AT }]
      : []
    hooks!.observe(snapshot)
  }

  return {
    delegation,
    hooks: hooks!,
    snapshot,
    checks,
    admission,
    commands,
    interrupts,
    told,
    createdCommands,
    movedIds,
    forgottenHere,
    completeTurn,
  }
}

const baseStart = {
  work: 'code-review' as const,
  brief: 'Run the check.',
  provider: 'codex' as const,
  model: 'model',
  permission: 'auto' as const,
  wait_seconds: 0,
}

describe('Slice 4b: cancel_delegation on active background delegations', () => {
  it('stops level-2 descendants, closes the background check as stopped, releases CheckQueue, and suppresses late answered wake-ups', async () => {
    const f = await createFixture({ ceiling: 4 })

    // 1. Parent starts check #1 (level 1).
    const check1 = await f.delegation.delegate('parent', { ...baseStart, test_run: true }) as {
      status: string; delegation: { id: string; thread: string; outcome: string }
    }
    expect(check1.status).toBe('ok')
    const t1 = check1.delegation.thread

    // 2. Parent queues check #2 behind check #1 in CheckQueue.
    const check2 = await f.delegation.delegate('parent', { ...baseStart, brief: 'Queued check 2.', test_run: true }) as {
      status: string; delegation: { id: string; thread: string; check?: { ahead: number } }
    }
    expect(check2.status).toBe('ok')
    expect(check2.delegation.check?.ahead).toBe(1)
    expect(f.snapshot.threads.some(thread => thread.id === check2.delegation.thread)).toBe(false)

    // 3. Level-1 thread T1 delegates level-2 worker T2 (still running), then finishes its own turn with background work active.
    const child = await f.delegation.delegate(t1, { ...baseStart, brief: 'Level-2 task.' }) as {
      status: string; delegation: { id: string; thread: string }
    }
    expect(child.status).toBe('ok')
    const t2 = child.delegation.thread
    expect(f.snapshot.threads.find(thread => thread.id === t2)?.status).toBe('running')

    f.completeTurn(t1, { reply: 'Spawned background work.', backgroundSubagent: true })
    expect(f.delegation.views('parent').made.find(item => item.id === check1.delegation.id)?.outcome).toBe('background')
    // Check #1 holds CheckQueue through background (CHECK_HOLDS_THROUGH_BACKGROUND), so Check #2 is still waiting.
    expect(f.snapshot.threads.some(thread => thread.id === check2.delegation.thread)).toBe(false)

    // 4. Parent cancels Check #1 while T1's turn is idle but outcome is 'background'.
    const cancelled = await f.delegation.cancel('parent', { delegation: check1.delegation.id }) as {
      status: string; delegation: { id: string; outcome: string }
    }
    expect(cancelled).toMatchObject({ status: 'ok', delegation: { id: check1.delegation.id, outcome: 'stopped' } })

    // Both T1 (which has active provider backgroundWork) and running level-2 descendant T2 MUST have been interrupted
    // before Check #2 starts, so no background check work runs concurrently with the next check.
    expect(f.interrupts).toContain(t1)
    expect(f.interrupts).toContain(t2)

    // Check #1 MUST have left CheckQueue, promoting Check #2 so its thread is created!
    await vi.waitFor(() => {
      expect(f.snapshot.threads.some(thread => thread.id === check2.delegation.thread)).toBe(true)
    })

    // 5. Later when T1's background work finishes, Check #1 stays 'stopped' and sends NO late 'answered' wake-up to parent.
    const toldBefore = f.told.length
    f.completeTurn(t1, { reply: 'Late completion', backgroundSubagent: false })
    await Promise.resolve()
    expect(f.delegation.views('parent').made.find(item => item.id === check1.delegation.id)?.outcome).toBe('stopped')
    expect(f.told.slice(toldBefore).some(entry => entry.news.items.some(item => item.delegationId === check1.delegation.id))).toBe(false)
  })

  it('closes a running-status background delegation as stopped without letting idle observation flip it to answered', async () => {
    const f = await createFixture({ ceiling: 4 })
    const start = await f.delegation.delegate('parent', baseStart) as {
      status: string; delegation: { id: string; thread: string }
    }
    const t1 = start.delegation.thread
    // Turn completed while provider still reports thread.status === 'running' -> watcherTurnOutcome returns 'background'.
    f.completeTurn(t1, { reply: 'Still wrapping up.', keepRunning: true })
    expect(f.delegation.views('parent').made.find(item => item.id === start.delegation.id)?.outcome).toBe('background')

    const cancelled = await f.delegation.cancel('parent', { delegation: start.delegation.id }) as {
      status: string; delegation: { outcome: string }
    }
    expect(cancelled).toMatchObject({ status: 'ok', delegation: { outcome: 'stopped' } })
    expect(f.interrupts).toContain(t1)

    // Even after thread becomes idle and observe() runs, outcome must stay 'stopped' (never flip to 'answered').
    f.hooks.observe(f.snapshot)
    await Promise.resolve()
    expect(f.delegation.views('parent').made.find(item => item.id === start.delegation.id)?.outcome).toBe('stopped')
  })

  it('closes a background delegation without interrupting a newer user turn on that thread', async () => {
    const f = await createFixture({ ceiling: 4 })
    const check1 = await f.delegation.delegate('parent', { ...baseStart, test_run: true }) as {
      status: string; delegation: { id: string; thread: string }
    }
    const check2 = await f.delegation.delegate('parent', { ...baseStart, brief: 'Check 2.', test_run: true }) as {
      status: string; delegation: { id: string; thread: string }
    }
    const t1 = check1.delegation.thread
    f.completeTurn(t1, { reply: 'Background running.', backgroundSubagent: true })

    // User sends a newer message on T1 so T1 is now running the user's own turn (!answering(current, thread)).
    const thread1 = f.snapshot.threads.find(thread => thread.id === t1)!
    const userMsgId = randomUUID()
    thread1.messages.push({ id: userMsgId, role: 'user', text: 'User follow-up', createdAt: AT })
    thread1.lastUserMessageId = userMsgId
    thread1.lastTurn = { id: userMsgId, status: 'running' }
    thread1.status = 'running'
    f.hooks.observe(f.snapshot)
    expect(f.delegation.views('parent').made.find(item => item.id === check1.delegation.id)?.outcome).toBe('background')

    const cancelled = await f.delegation.cancel('parent', { delegation: check1.delegation.id }) as {
      status: string; delegation: { outcome: string }
    }
    expect(cancelled).toMatchObject({ status: 'ok', delegation: { outcome: 'stopped' } })
    // User's newer turn on T1 MUST NOT be interrupted.
    expect(f.interrupts).not.toContain(t1)
    expect(thread1.status).toBe('running')

    // Yet the canceled background check still leaves CheckQueue and promotes Check #2.
    await vi.waitFor(() => {
      expect(f.snapshot.threads.some(thread => thread.id === check2.delegation.thread)).toBe(true)
    })
  })

  it('cascades stop to a background level-2 check descendant and releases its CheckQueue slot', async () => {
    const f = await createFixture({ ceiling: 4 })
    const level1 = await f.delegation.delegate('parent', baseStart) as {
      status: string; delegation: { id: string; thread: string }
    }
    const t1 = level1.delegation.thread
    // Level-1 T1 starts a level-2 check T2, and parent queues check #2 behind it.
    const level2Check = await f.delegation.delegate(t1, { ...baseStart, brief: 'Level-2 check.', test_run: true }) as {
      status: string; delegation: { id: string; thread: string }
    }
    const queuedCheck = await f.delegation.delegate('parent', { ...baseStart, brief: 'Parent check.', test_run: true }) as {
      status: string; delegation: { id: string; thread: string }
    }
    expect(f.snapshot.threads.some(thread => thread.id === queuedCheck.delegation.thread)).toBe(false)

    // Level-2 check T2 finishes its own turn into 'background', holding CheckQueue.
    f.completeTurn(level2Check.delegation.thread, { reply: 'Background check work.', backgroundSubagent: true })
    expect(f.delegation.views(t1).made.find(item => item.id === level2Check.delegation.id)?.outcome).toBe('background')

    // Parent cancels Level-1 (while T1 is still running) -> stopThreads cascades to T2 and releases CheckQueue!
    await f.delegation.cancel('parent', { delegation: level1.delegation.id })
    expect(f.delegation.views(t1).made.find(item => item.id === level2Check.delegation.id)?.outcome).toBe('stopped')
    await vi.waitFor(() => {
      expect(f.snapshot.threads.some(thread => thread.id === queuedCheck.delegation.thread)).toBe(true)
    })
  })

  it('does not cancel unrelated remote sibling delegations owned by the caller when cancelling a local background delegation', async () => {
    const stoppedSets: string[][] = []
    const f = await createFixture({
      ceiling: 4,
      remoteStopFor: async threads => {
        stoppedSets.push([...threads])
        return []
      },
    })
    const local = await f.delegation.delegate('parent', baseStart) as {
      status: string; delegation: { id: string; thread: string }
    }
    f.completeTurn(local.delegation.thread, { reply: 'Background running.', backgroundSubagent: true })

    await f.delegation.cancel('parent', { delegation: local.delegation.id })
    expect(stoppedSets).toEqual([[local.delegation.thread]])
    expect(stoppedSets.flat()).not.toContain('parent')
  })

  it('rechecks answering() at interrupt dispatch so a user turn starting during stopThreads persist is never interrupted', async () => {
    const f = await createFixture({ ceiling: 4 })
    const local = await f.delegation.delegate('parent', baseStart) as {
      status: string; delegation: { id: string; thread: string }
    }
    const t1 = local.delegation.thread
    f.completeTurn(t1, { reply: 'Background running.', keepRunning: true })

    const origWrite = AtomicJsonStore.prototype.writeLatest
    let injected = false
    const spy = vi.spyOn(AtomicJsonStore.prototype, 'writeLatest').mockImplementation(async function (this: AtomicJsonStore<unknown>, value: () => unknown) {
      if (!injected) {
        injected = true
        const thread1 = f.snapshot.threads.find(thread => thread.id === t1)!
        const userMsgId = randomUUID()
        thread1.messages.push({ id: userMsgId, role: 'user', text: 'New user turn mid-persist', createdAt: AT })
        thread1.lastUserMessageId = userMsgId
        thread1.lastTurn = { id: userMsgId, status: 'running' }
        thread1.status = 'running'
      }
      return await origWrite.call(this, value)
    })
    try {
      const cancelled = await f.delegation.cancel('parent', { delegation: local.delegation.id }) as {
        status: string; delegation: { outcome: string }
      }
      expect(cancelled).toMatchObject({ status: 'ok', delegation: { outcome: 'stopped' } })
      expect(f.interrupts).not.toContain(t1)
    } finally {
      spy.mockRestore()
    }
  })

  it('does not let an in-flight background wake-up overwrite told=stopped or re-notify after cancellation', async () => {
    let finishWakeUp!: () => void
    let wakeUpStarted!: () => void
    const wakeUpStartedPromise = new Promise<void>(resolve => { wakeUpStarted = resolve })
    const wakeUpGate = new Promise<void>(resolve => { finishWakeUp = resolve })
    let calls = 0
    const f = await createFixture({
      ceiling: 4,
      deliverWakeUp: async () => {
        calls++
        if (calls === 1) {
          wakeUpStarted()
          await wakeUpGate
        }
      },
    })
    const local = await f.delegation.delegate('parent', baseStart) as {
      status: string; delegation: { id: string; thread: string }
    }
    f.completeTurn(local.delegation.thread, { reply: 'Background running.', backgroundSubagent: true })
    await wakeUpStartedPromise

    // Cancel while the earlier background wake-up is still in flight.
    const cancelled = await f.delegation.cancel('parent', { delegation: local.delegation.id }) as {
      status: string; delegation: { outcome: string }
    }
    expect(cancelled).toMatchObject({ status: 'ok', delegation: { outcome: 'stopped' } })

    // Now the earlier background wake-up finishes delivery: it must NOT overwrite told='stopped' or trigger a second wake-up.
    finishWakeUp()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(f.told).toHaveLength(1)
    expect(f.told[0]?.news.items[0]?.outcome).toBe('background')
  })

  it('preserves a level-2 descendant thread that moved on to a newer user turn when cancelling its parent background delegation', async () => {
    const f = await createFixture({ ceiling: 4 })
    const level1 = await f.delegation.delegate('parent', baseStart) as {
      status: string; delegation: { id: string; thread: string }
    }
    const t1 = level1.delegation.thread
    const child = await f.delegation.delegate(t1, { ...baseStart, brief: 'Level-2 task.' }) as {
      status: string; delegation: { id: string; thread: string }
    }
    const t2 = child.delegation.thread

    // T2 finishes its delegated brief, then the user takes over T2 with a newer user turn.
    f.completeTurn(t2, { reply: 'Child answered.' })
    const thread2 = f.snapshot.threads.find(thread => thread.id === t2)!
    const userMsgId = randomUUID()
    thread2.messages.push({ id: userMsgId, role: 'user', text: 'User took over T2', createdAt: AT })
    thread2.lastUserMessageId = userMsgId
    thread2.lastTurn = { id: userMsgId, status: 'running' }
    thread2.status = 'running'

    // T1 finishes into background while still answering parent's brief.
    f.completeTurn(t1, { reply: 'Parent background.', backgroundSubagent: true })

    await f.delegation.cancel('parent', { delegation: level1.delegation.id })
    expect(f.interrupts).toContain(t1)
    expect(f.interrupts).not.toContain(t2)
    expect(thread2.status).toBe('running')
  })
})

describe('Slice 4b: runCheck preserves landed branch when queued behind WorkerAdmission ceiling', () => {
  it('keeps the landed branch intact across CheckQueue -> WorkerAdmission handoff and creates the worktree once capacity opens', async () => {
    // Ceiling = 1 so only 1 worker can run at a time.
    const f = await createFixture({ ceiling: 1 })

    // 1. Check #1 runs immediately (takes both CheckQueue head and the 1 WorkerAdmission slot).
    const check1 = await f.delegation.delegate('parent', { ...baseStart, brief: 'Check 1.', test_run: true }) as {
      status: string; delegation: { id: string; thread: string }
    }
    expect(check1.status).toBe('ok')
    const t1 = check1.delegation.thread

    // 2. Check #2 (from_my_branch: true, test_run: true) lands branch B2 and waits in CheckQueue.
    const check2 = await f.delegation.delegate('parent', {
      ...baseStart,
      brief: 'Check 2 from branch.',
      from_my_branch: true,
      test_run: true,
    }) as { status: string; delegation: { id: string; thread: string; check?: { ahead: number } } }
    expect(check2.status).toBe('ok')
    expect(check2.delegation.check?.ahead).toBe(1)
    expect(f.movedIds).toHaveLength(1)
    const moveId2 = f.movedIds[0]!

    // 3. Occupy the machine's 1 WorkerAdmission slot with another running thread (e.g. user started another thread)
    //    before Check #1 finishes, so when CheckQueue promotes Check #2, WorkerAdmission queues it in waitingWorkers!
    const busyOther = makeThread('other-running', { status: 'running' })
    f.snapshot.threads.push(busyOther)

    // 4. Check #1 finishes -> leaves CheckQueue -> triggers runCheck(check2) -> queueWorker returns true!
    f.completeTurn(t1, { reply: 'Check 1 passed.' })
    await vi.waitFor(() => {
      expect(f.admission.waiting('this-computer')).toBe(1)
    })

    // CRITICAL INVARIANT: B2 MUST NOT have been forgotten while Check #2 waits in waitingWorkers!
    expect(f.forgottenHere).toEqual([])
    expect(f.snapshot.threads.some(thread => thread.id === check2.delegation.thread)).toBe(false)

    // 5. Capacity opens when busyOther goes idle -> admission promotes Check #2 -> runWorker creates thread with startFromMove = moveId2!
    busyOther.status = 'idle'
    f.admission.leave(check1.delegation.id)
    f.hooks.observe(f.snapshot)

    await vi.waitFor(() => {
      expect(f.snapshot.threads.some(thread => thread.id === check2.delegation.thread)).toBe(true)
    })
    const createForCheck2 = f.createdCommands.find(cmd => cmd.threadId === check2.delegation.thread)
    expect(createForCheck2?.startFromMove).toBe(moveId2)
    expect(f.forgottenHere).toEqual([])
  })

  it('still forgets the landed branch when a CheckQueue -> WorkerAdmission queued check is cancelled before capacity opens', async () => {
    const f = await createFixture({ ceiling: 1 })
    const check1 = await f.delegation.delegate('parent', { ...baseStart, brief: 'Check 1.', test_run: true }) as {
      status: string; delegation: { id: string; thread: string }
    }
    const check2 = await f.delegation.delegate('parent', {
      ...baseStart,
      brief: 'Check 2.',
      from_my_branch: true,
      test_run: true,
    }) as { status: string; delegation: { id: string; thread: string } }
    const moveId2 = f.movedIds[0]!

    f.snapshot.threads.push(makeThread('other-running', { status: 'running' }))
    f.completeTurn(check1.delegation.thread, { reply: 'Check 1 passed.' })
    await vi.waitFor(() => {
      expect(f.admission.waiting('this-computer')).toBe(1)
    })
    expect(f.forgottenHere).toEqual([])

    // Cancel while queued in waitingWorkers -> branch MUST now be forgotten cleanly.
    const cancelled = await f.delegation.cancel('parent', { delegation: check2.delegation.id }) as {
      status: string; delegation: { outcome: string }
    }
    expect(cancelled).toMatchObject({ status: 'ok', delegation: { outcome: 'stopped' } })
    await vi.waitFor(() => {
      expect(f.forgottenHere).toEqual([{ moveId: moveId2 }])
    })
  })

  it('forgets the landed branch and releases WorkerAdmission if execute fails directly in runCheck', async () => {
    let check2ThreadId = ''
    const f = await createFixture({
      ceiling: 2,
      failCreateFor: cmd => cmd.threadId === check2ThreadId,
    })
    const check1 = await f.delegation.delegate('parent', { ...baseStart, brief: 'Check 1.', test_run: true }) as {
      status: string; delegation: { id: string; thread: string }
    }
    const check2 = await f.delegation.delegate('parent', {
      ...baseStart,
      brief: 'Check 2 failing create.',
      from_my_branch: true,
      test_run: true,
    }) as { status: string; delegation: { id: string; thread: string } }
    check2ThreadId = check2.delegation.thread
    const moveId2 = f.movedIds[0]!

    f.completeTurn(check1.delegation.thread, { reply: 'Check 1 passed.' })
    await vi.waitFor(() => {
      expect(f.forgottenHere).toEqual([{ moveId: moveId2 }])
    })
    expect(f.delegation.views('parent').made.find(item => item.id === check2.delegation.id)?.outcome).toBe('failed')
    expect(f.admission.view(check2.delegation.id)).toBeUndefined()
  })
})
