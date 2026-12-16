// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LIMIT_RESTART_CHECK_MS, LIMIT_RESTART_REPORT_MS, LIMIT_RESTART_RETRY_MS, LimitRestart, type LimitRestartControl } from '../../../src/main/agents/limitRestart'
import { EMPTY_AGENT_HOST, type AgentHostSnapshot, type AgentThread } from '../../../src/shared/agents'
import { LIMIT_RESTART_GRACE_MS, LIMIT_RESTART_HORIZON_MS, LIMIT_RESTARTS_IN_A_ROW_MAX, WORK_LEFT_RESTART_NOTE, limitRestartNote, type LimitRestartNews } from '../../../src/shared/limitRestart'
import type { AgentControl } from '../../../src/main/agents/control'
import type { AgentHost, AgentHostCommand, AgentHostResult } from '../../../src/main/agents/host'
import { E2EAgentHost, e2eAgentReasoner } from '../../../src/main/e2e/agentEffects'
import { immediatePublishScheduler } from '../../fixtures/publishScheduler'
import { testCredentials } from '../../fixtures/testCredentials'
import { createAgentControl } from '../../fixtures/agentControlFixture'

/**
 * Restarting threads a usage limit stopped (ADR-0144): a turn that ended at a usage limit is recorded with when its limit
 * resets, the thread carries its scheduled restart, one timer waits for the reset, and then each thread still waiting gets
 * one note from Sotto, Watcher's first. The record keeps thread IDs and times only.
 */
const roots: string[] = []; const restarts: LimitRestart[] = []
afterEach(async () => {
  for (const restart of restarts.splice(0)) await restart.close()
  for (const root of roots.splice(0)) {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes('sotto-limit-restart-')) throw new Error('Unexpected fixture path')
    await rm(root, { recursive: true, force: true })
  }
})

const START = Date.parse('2026-10-26T20:00:00.000Z')
const thread = (id: string, patch: Partial<AgentThread> = {}): AgentThread => ({ id, title: id, projectId: 'project', modelId: 'claude:test', providerId: 'claude',
  status: 'running', messages: [], requests: [], lastTurn: { id: `${id}-1`, status: 'running' }, ...patch })
const limitStop = (id: string, resetsAt?: string, turn = `${id}-1`): Partial<AgentThread> =>
  ({ status: 'error', lastTurn: { id: turn, status: 'failed', limitStop: resetsAt ? { resetsAt } : {} } })

async function fixture(options: { threads?: AgentThread[]; enabled?: () => boolean; watcher?: string; saved?: unknown; deliver?: (id: string) => Promise<void>; checkEveryMs?: number
  watched?: readonly string[]; waiting?: (id: string) => boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sotto-limit-restart-')); roots.push(root)
  if (options.saved) await writeFile(join(root, 'limit-restarts.json'), JSON.stringify(options.saved))
  let now = START
  const timers: { callback: () => void; delay: number; cancelled: boolean }[] = []
  const host: AgentHostSnapshot = { ...structuredClone(EMPTY_AGENT_HOST), connected: true, threads: options.threads ?? [thread('workshop')],
    providers: [{ id: 'claude', connection: 'connected', name: 'Claude Code', version: '', capabilities: EMPTY_AGENT_HOST.capabilities }] }
  const delivered: { threadId: string; news: LimitRestartNews }[] = []
  const told: { provider: string; threadIds: readonly string[]; cause?: 'work-left' }[] = []
  const control: LimitRestartControl = {
    host: () => host, thread: id => host.threads.find(item => item.id === id),
    deliverWakeUp: async (threadId, news) => { await options.deliver?.(threadId); delivered.push({ threadId, news }) },
  }
  const restart = new LimitRestart({ directory: root, control, enabled: options.enabled ?? (() => true), watcherThreadId: () => options.watcher,
    restarted: (provider, threadIds, cause) => told.push({ provider, threadIds, ...cause ? { cause } : {} }), now: () => now,
    ...options.watched ? { watched: () => options.watched } : {}, ...options.waiting ? { waiting: options.waiting } : {}, checkEveryMs: options.checkEveryMs ?? 2_147_000_000,
    schedule: (callback, delay) => { const timer = { callback, delay, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true } } })
  restarts.push(restart)
  await restart.start()
  /** Sees the threads as the coordinator would hand them over after a change. */
  const read = (): void => restart.track(host, host.threads)
  const update = (id: string, patch: Partial<AgentThread>): void => {
    host.threads = host.threads.map(item => item.id === id ? { ...item, ...patch } : item); read()
  }
  const live = () => timers.filter(timer => !timer.cancelled)
  /** Moves the clock to the soonest timer and runs it, as its wait ending would. */
  const fire = async (): Promise<void> => {
    const timer = live().at(-1)
    if (!timer) throw new Error('No timer is set.')
    now += timer.delay; timer.cancelled = true; timer.callback(); await restart.settled()
  }
  const saved = async (): Promise<unknown[]> => {
    try { return (JSON.parse(await readFile(join(root, 'limit-restarts.json'), 'utf8')) as { threads: unknown[] }).threads } catch { return [] }
  }
  read()
  return { root, host, restart, read, update, live, fire, saved, delivered, told, advance: (ms: number) => { now += ms } }
}

describe('restarting threads a usage limit stopped', () => {
  it('schedules a stopped turn for its reset plus the grace, and publishes the reset on the thread', async () => {
    const f = await fixture()
    const reset = new Date(START + 3 * 60 * 60_000).toISOString()
    f.update('workshop', limitStop('workshop', reset))
    const scheduled = { provider: 'claude', stoppedAt: new Date(START).toISOString(), at: new Date(Date.parse(reset)).toISOString() }
    expect(f.restart.publish(f.host.threads[0]!).scheduledRestart).toEqual(scheduled)
    expect(f.live()).toEqual([expect.objectContaining({ delay: 3 * 60 * 60_000 + LIMIT_RESTART_GRACE_MS })])
    // The record is thread IDs and times only.
    await expect.poll(f.saved).toEqual([{ threadId: 'workshop', ...scheduled, at: new Date(Date.parse(reset) + LIMIT_RESTART_GRACE_MS).toISOString(), restarts: 0, turnId: 'workshop-1' }])
    // Published as the same object while nothing moved, so a broadcast lists the thread as it did.
    const once = f.restart.publish(f.host.threads[0]!)
    expect(f.restart.publish(once)).toBe(once)
  })

  it('does not take a stop a thread already showed when first seen as news', async () => {
    const f = await fixture({ threads: [thread('workshop', limitStop('workshop', new Date(START + 60_000).toISOString()))] })
    expect(f.restart.scheduled('workshop')).toBeUndefined()
    expect(f.live()).toEqual([])
  })

  it('schedules nothing for a provider that did not say, or said a reset past the horizon, and nothing with the setting off', async () => {
    const f = await fixture({ threads: [thread('workshop'), thread('docs')] })
    f.update('workshop', limitStop('workshop'))
    f.update('docs', limitStop('docs', new Date(START + LIMIT_RESTART_HORIZON_MS + 60_000).toISOString()))
    expect(f.restart.scheduled('workshop')).toEqual({ provider: 'claude', stoppedAt: expect.any(String) })
    expect(f.restart.scheduled('docs')).toEqual({ provider: 'claude', stoppedAt: expect.any(String) })
    expect(f.live()).toEqual([])
    const off = await fixture({ enabled: () => false })
    off.update('workshop', limitStop('workshop', new Date(START + 60_000).toISOString()))
    expect(off.restart.scheduled('workshop')).toBeUndefined()
  })

  it('restarts Watcher first, then the rest in the order they stopped, and tells Watcher which', async () => {
    const f = await fixture({ threads: [thread('first'), thread('second'), thread('watcher')], watcher: 'watcher' })
    const reset = new Date(START + 60 * 60_000).toISOString()
    f.update('first', limitStop('first', reset)); f.advance(1_000)
    f.update('second', limitStop('second', reset)); f.advance(1_000)
    f.update('watcher', limitStop('watcher', reset))
    await f.fire()
    expect(f.delivered.map(item => item.threadId)).toEqual(['watcher', 'first', 'second'])
    expect(f.delivered[0]!.news).toEqual({ source: 'limit-restart', provider: 'claude', since: expect.any(String), restarts: 1 })
    expect(f.told).toEqual([{ provider: 'claude', threadIds: ['watcher', 'first', 'second'] }])
    // Restarted: nothing is scheduled any more, and the record only counts the restarts.
    expect(f.restart.scheduled('first')).toBeUndefined()
    await expect.poll(f.saved).toEqual(expect.arrayContaining([expect.objectContaining({ threadId: 'first', restarts: 1, sent: true })]))
  })

  it('counts restarts in a row, leaves a thread for the user past the most, and starts again from none after a turn of its own', async () => {
    const f = await fixture()
    let turn = 1
    for (let restart = 1; restart <= LIMIT_RESTARTS_IN_A_ROW_MAX; restart++) {
      f.update('workshop', limitStop('workshop', new Date(START + restart * 60 * 60_000).toISOString(), `workshop-${turn++}`))
      await f.fire()
      expect(f.delivered.at(-1)!.news.restarts).toBe(restart)
      // The restart note's own turn runs, and stops at the limit again.
      f.update('workshop', { status: 'running', lastTurn: { id: `workshop-${turn}`, status: 'running' } })
    }
    f.update('workshop', limitStop('workshop', new Date(START + 9 * 60 * 60_000).toISOString(), `workshop-${turn++}`))
    expect(f.restart.scheduled('workshop')).toBeUndefined()
    expect(f.live()).toEqual([])
    // A turn of its own that finishes resets the count: the next stop is a first restart again.
    f.update('workshop', { status: 'idle', lastTurn: { id: `workshop-${turn++}`, status: 'completed' } })
    f.update('workshop', limitStop('workshop', new Date(START + 10 * 60 * 60_000).toISOString(), `workshop-${turn}`))
    await f.fire()
    expect(f.delivered.at(-1)!.news.restarts).toBe(1)
  })

  it('drops a restart the thread no longer needs: it works again, it is archived, or the user says Don’t restart', async () => {
    const f = await fixture({ threads: [thread('a'), thread('b'), thread('c')] })
    const reset = new Date(START + 60 * 60_000).toISOString()
    for (const id of ['a', 'b', 'c']) f.update(id, limitStop(id, reset))
    f.update('a', { status: 'running', lastTurn: { id: 'a-2', status: 'running' } })
    f.update('b', { archivedAt: new Date(START).toISOString() })
    expect(f.restart.cancel('c')).toBe(true)
    expect(f.restart.cancel('c')).toBe(false)
    expect(['a', 'b', 'c'].map(id => f.restart.scheduled(id))).toEqual([undefined, undefined, undefined])
    expect(f.live()).toEqual([])
    await expect.poll(f.saved).toEqual([])
  })

  it.each([undefined, new Date(START + 60_000).toISOString()])('drops a restart when Watcher becomes read-only history, with reset %s', async reset => {
    const f = await fixture({ threads: [thread('watcher', { kind: 'watcher' })] })
    f.update('watcher', limitStop('watcher', reset))
    expect(f.restart.scheduled('watcher')).toBeDefined()
    f.update('watcher', { kind: 'watcher-history' })
    expect(f.restart.publish(f.host.threads[0]!).scheduledRestart).toBeUndefined()
    expect(f.live()).toEqual([])
    await expect.poll(f.saved).toEqual([])
  })

  describe.each([
    ['settled', { settledAt: new Date(START).toISOString() }],
    ['marked settled', { settledOverride: 'settled' as const }],
    ['archived', { archivedAt: new Date(START).toISOString() }],
  ])('a %s thread', (_name, closed) => {
    it.each([undefined, new Date(START + 60_000).toISOString()])('keeps no restart after a fresh limit stop, with reset %s', async reset => {
      const f = await fixture({ threads: [thread('fresh'), thread('prior')] })
      f.update('prior', limitStop('prior', reset))
      expect(f.restart.scheduled('prior')).toBeDefined()
      // Closed before the failure, or in the same update as a new failed turn: neither can restart.
      f.update('fresh', closed)
      f.update('fresh', limitStop('fresh', reset))
      f.update('prior', { ...limitStop('prior', reset, 'prior-2'), ...closed })
      expect(['fresh', 'prior'].map(id => f.restart.scheduled(id))).toEqual([undefined, undefined])
      expect(f.live()).toEqual([])
      await expect.poll(f.saved).toEqual([])
      f.update('fresh', { archivedAt: undefined, settledAt: undefined, settledOverride: 'active' })
      expect(f.restart.scheduled('fresh')).toBeUndefined()
    })
  })

  it.each([undefined, new Date(START + 60_000).toISOString()])('does not recreate a restart for Watcher history with background work when a sibling stops, with reset %s', async reset => {
    const backgroundWork = [{ id: 'job', kind: 'command', status: 'running' }] as unknown as AgentThread['backgroundWork']
    // History is read first, so its own cleanup cannot hide a record created by the sibling afterwards.
    const f = await fixture({ threads: [thread('history', { kind: 'watcher-history', status: 'idle',
      lastTurn: { id: 'history-1', status: 'completed' }, backgroundWork }), thread('worker')] })
    f.update('worker', limitStop('worker', reset))
    expect(f.restart.scheduled('history')).toBeUndefined()
    expect(f.restart.scheduled('worker')).toBeDefined()
    await expect.poll(f.saved).toEqual([expect.objectContaining({ threadId: 'worker' })])
  })

  it('removes a saved no-reset card for an earlier Watcher conversation on startup', async () => {
    const f = await fixture({
      threads: [thread('watcher', { ...limitStop('watcher'), kind: 'watcher-history' })],
      saved: { version: 1, threads: [{ threadId: 'watcher', provider: 'claude', stoppedAt: new Date(START).toISOString(), restarts: 0 }] },
    })
    expect(f.restart.publish(f.host.threads[0]!).scheduledRestart).toBeUndefined()
    expect(f.live()).toEqual([])
    await expect.poll(f.saved).toEqual([])
  })

  it('leaves a thread the user sent to after the stop to them, and schedules it again only when that turn stops at the limit too', async () => {
    const f = await fixture({ threads: [thread('a'), thread('b')] })
    const reset = new Date(START + 60 * 60_000).toISOString()
    for (const id of ['a', 'b']) f.update(id, limitStop(id, reset))
    // The user's send is first seen already over, failed for another reason: the thread is theirs, and no note goes.
    f.update('a', { status: 'error', lastTurn: { id: 'a-2', status: 'failed' } })
    expect(f.restart.scheduled('a')).toBeUndefined()
    // The user's send stopped at the limit as well: it takes the old record's place, from none in a row.
    const later = new Date(START + 2 * 60 * 60_000).toISOString()
    f.update('b', limitStop('b', later, 'b-2'))
    expect(f.restart.scheduled('b')?.at).toBe(later)
    await f.fire()
    expect(f.delivered.map(item => [item.threadId, item.news.restarts])).toEqual([['b', 1]])
  })

  it('drops a restart once a later turn shows, even one first read after Sotto starts again (November 9, 2026)', async () => {
    const f = await fixture({ threads: [thread('workshop'), thread('docs')] })
    f.update('workshop', limitStop('workshop'))
    await expect.poll(f.saved).toEqual([expect.objectContaining({ threadId: 'workshop', turnId: 'workshop-1' })])
    // Sotto closes with the record saved; the user's send ran and finished before this run first reads the thread.
    const again = await fixture({ saved: { version: 1, threads: await f.saved() }, threads: [thread('workshop', { status: 'idle', lastTurn: { id: 'workshop-2', status: 'completed' } })] })
    expect(again.restart.scheduled('workshop')).toBeUndefined()
    await expect.poll(again.saved).toEqual([])
    // Still on the stopped turn after a start, it stays.
    const still = await fixture({ saved: { version: 1, threads: await f.saved() }, threads: [thread('workshop', limitStop('workshop'))] })
    expect(still.restart.scheduled('workshop')).toBeDefined()
  })

  it('keeps a saved restart for a thread first read with no turn, as Claude Code’s are before their history loads', async () => {
    const at = new Date(START + 30 * 60_000).toISOString(), stoppedAt = new Date(START - 60_000).toISOString()
    const saved = { version: 1, threads: [{ threadId: 'workshop', provider: 'claude', stoppedAt, at, restarts: 0, turnId: 'workshop-1' }] }
    const f = await fixture({ saved, threads: [thread('workshop', { status: 'idle', lastTurn: undefined })] })
    expect(f.restart.scheduled('workshop')?.at).toBeDefined()
    expect(f.live()).toHaveLength(1)
    // Its history loads on the stopped turn: still scheduled.
    f.update('workshop', limitStop('workshop', at))
    expect(f.restart.scheduled('workshop')?.at).toBeDefined()
  })

  it('drops a no-reset card an older build saved once its thread is first read on a turn that is not a limit’s stop', async () => {
    const stoppedAt = new Date(START - 60_000).toISOString(), at = new Date(START + 30 * 60_000).toISOString()
    const saved = { version: 1, threads: [{ threadId: 'card', provider: 'claude', stoppedAt, restarts: 0 }, { threadId: 'stopped', provider: 'claude', stoppedAt, restarts: 0 },
      { threadId: 'timed', provider: 'claude', stoppedAt, at, restarts: 0 }, { threadId: 'loading', provider: 'claude', stoppedAt, restarts: 0 }] }
    const f = await fixture({ saved, threads: [thread('card', { status: 'idle', lastTurn: { id: 'card-2', status: 'completed' } }), thread('stopped', limitStop('stopped')),
      thread('timed', { status: 'idle', lastTurn: { id: 'timed-2', status: 'completed' } }), thread('loading', { status: 'idle', lastTurn: undefined })] })
    expect(['card', 'stopped', 'timed', 'loading'].map(id => f.restart.scheduled(id) !== undefined)).toEqual([false, true, true, true])
    // Once its history loads, the one read with no turn is judged the same way.
    f.update('loading', { lastTurn: { id: 'loading-2', status: 'completed' } })
    expect(f.restart.scheduled('loading')).toBeUndefined()
  })

  it('drops the restarts a provider named no reset for once a turn of that provider finishes, and leaves timed ones and other providers', async () => {
    const reset = new Date(START + 60 * 60_000).toISOString()
    const f = await fixture({ threads: [thread('a'), thread('b'), thread('timed'), thread('devin', { providerId: 'devin' }), thread('worker')] })
    f.update('a', limitStop('a')); f.update('b', limitStop('b'))
    f.update('devin', limitStop('devin'))
    f.update('timed', limitStop('timed', reset, 'timed-2'))
    f.update('worker', { status: 'idle', lastTurn: { id: 'worker-1', status: 'completed' } })
    expect(['a', 'b', 'devin'].map(id => f.restart.scheduled(id))).toEqual([undefined, undefined, expect.objectContaining({ provider: 'devin' })])
    expect(f.restart.scheduled('timed')?.at).toBe(reset)
    // A thread first seen already finished is no news of the limit.
    const first = await fixture({ threads: [thread('a')] })
    first.update('a', limitStop('a'))
    first.host.threads.push(thread('late', { status: 'idle', lastTurn: { id: 'late-1', status: 'completed' } })); first.read()
    expect(first.restart.scheduled('a')).toBeDefined()
  })

  it('saves a note as sent as soon as it is queued, so a start after a crash does not queue it again', async () => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const f = await fixture({ threads: [thread('a'), thread('b')], deliver: async id => { if (id === 'b') await held } })
    const reset = new Date(START + 60_000).toISOString()
    for (const id of ['a', 'b']) f.update(id, limitStop(id, reset))
    const timer = f.live().at(-1)!
    f.advance(timer.delay); timer.cancelled = true; timer.callback()
    // While the second note is still on its way, the first is already on disk as sent.
    await expect.poll(async () => (await f.saved() as { threadId: string; sent?: boolean }[]).find(item => item.threadId === 'a')?.sent).toBe(true)
    release(); await f.restart.settled()
    expect(f.delivered.map(item => item.threadId)).toEqual(['a', 'b'])
  })

  it.each([
    ['settled', { settledAt: new Date(START).toISOString() }],
    ['archived', { archivedAt: new Date(START).toISOString() }],
  ])('records a delivered restart when its thread is %s while delivery is in flight', async (_name, closed) => {
    let entered!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    const f = await fixture({ deliver: async () => { entered(); await held } })
    f.update('workshop', limitStop('workshop', new Date(START + 60_000).toISOString()))
    const fired = f.fire()
    await started
    f.update('workshop', closed)
    release(); await fired
    expect(f.delivered.map(item => item.threadId)).toEqual(['workshop'])
    expect(f.restart.scheduled('workshop')).toBeUndefined()
    expect(f.told).toEqual([{ provider: 'claude', threadIds: ['workshop'] }])
    await f.restart.close()
    expect(await f.saved()).toEqual([{ threadId: 'workshop', provider: 'claude', stoppedAt: new Date(START).toISOString(), restarts: 1, sent: true }])
  })

  it('reads the clock again each minute, so a computer asleep past the reset restarts within a minute of waking', async () => {
    const f = await fixture({ checkEveryMs: LIMIT_RESTART_CHECK_MS })
    f.update('workshop', limitStop('workshop', new Date(START + 3 * 60 * 60_000).toISOString()))
    // The wait is a minute, however far off the reset is.
    expect(f.live()).toEqual([expect.objectContaining({ delay: LIMIT_RESTART_CHECK_MS })])
    // A minute of the timer's own time passes, but the computer slept for four hours of the clock's.
    const timer = f.live().at(-1)!
    f.advance(4 * 60 * 60_000); timer.cancelled = true; timer.callback(); await f.restart.settled()
    expect(f.delivered.map(item => item.threadId)).toEqual(['workshop'])
  })

  it('records the provider’s threads working in the background at its first stop, and only that provider’s', async () => {
    const work = [{ id: 'job', kind: 'command', status: 'running' }] as unknown as AgentThread['backgroundWork']
    const f = await fixture({ threads: [thread('workshop'), thread('waiting', { status: 'idle', lastTurn: { id: 'w', status: 'completed' }, backgroundWork: work }),
      thread('codex', { providerId: 'codex', status: 'idle', backgroundWork: work })] })
    f.update('workshop', limitStop('workshop', new Date(START + 60_000).toISOString()))
    expect(f.restart.scheduled('waiting')).toEqual(f.restart.scheduled('workshop'))
    expect(f.restart.scheduled('codex')).toBeUndefined()
  })

  it('leaves a thread whose only background work is a detached run, which a limit does not stop (#2476)', async () => {
    const run = [{ id: 'ced23e61-1ed2-577f-9219-04dcdf869f0d', label: 'art-director', type: 'detached-run', run: { client: 'Claude Code', command: 'claude -p' } }] as AgentThread['backgroundWork']
    const f = await fixture({ threads: [thread('workshop'), thread('detached', { status: 'idle', lastTurn: { id: 'd', status: 'completed' }, backgroundWork: run })] })
    f.update('workshop', limitStop('workshop', new Date(START + 60_000).toISOString()))
    expect(f.restart.scheduled('workshop')).toBeDefined()
    expect(f.restart.scheduled('detached')).toBeUndefined()
  })

  it('waits for the provider to connect before it restarts, and looks again', async () => {
    const f = await fixture()
    f.update('workshop', limitStop('workshop', new Date(START + 60_000).toISOString()))
    f.host.providers = f.host.providers!.map(provider => ({ ...provider, connection: 'disconnected' }))
    await f.fire()
    expect(f.delivered).toEqual([])
    expect(f.live()).toEqual([expect.objectContaining({ delay: LIMIT_RESTART_RETRY_MS })])
    f.host.providers = f.host.providers.map(provider => ({ ...provider, connection: 'connected' }))
    await f.fire()
    expect(f.delivered.map(item => item.threadId)).toEqual(['workshop'])
  })

  it('drops a restart whose note the coordinator would not take, and sends nothing once the setting is off', async () => {
    const f = await fixture({ deliver: async () => { throw new Error('This thread is working again.') } })
    f.update('workshop', limitStop('workshop', new Date(START + 60_000).toISOString()))
    await f.fire()
    expect(f.delivered).toEqual([])
    await expect.poll(f.saved).toEqual([])
    let enabled = true
    const off = await fixture({ enabled: () => enabled })
    off.update('workshop', limitStop('workshop', new Date(START + 60_000).toISOString()))
    enabled = false
    await off.fire()
    expect(off.delivered).toEqual([])
    expect(off.restart.scheduled('workshop')).toBeUndefined()
  })

  it('keeps what was scheduled across a restart of Sotto, and a record it cannot read schedules nothing', async () => {
    const at = new Date(START + 30 * 60_000).toISOString(), stoppedAt = new Date(START - 60_000).toISOString()
    const f = await fixture({ saved: { version: 1, threads: [{ threadId: 'workshop', provider: 'claude', stoppedAt, at, restarts: 0 }] }, threads: [thread('workshop', limitStop('workshop'))] })
    expect(f.restart.scheduled('workshop')).toEqual({ provider: 'claude', stoppedAt, at: new Date(Date.parse(at) - LIMIT_RESTART_GRACE_MS).toISOString() })
    expect(f.live()).toEqual([expect.objectContaining({ delay: 30 * 60_000 })])
    const unreadable = await fixture({ saved: { version: 1, threads: [{ threadId: 'workshop', provider: 'claude', stoppedAt, at, restarts: 0, title: 'Fix the build' }] } })
    expect(unreadable.restart.scheduled('workshop')).toBeUndefined()
  })
})

/** The coordinator's side (ADR-0144): it hands each change's threads over, publishes the restart, and sends the note. */
class Host implements AgentHost {
  state!: AgentHostSnapshot
  listeners = new Set<(s: AgentHostSnapshot) => void>()
  attempts: AgentHostCommand[] = []
  async connect() { this.state ??= await new E2EAgentHost().connect(); this.state.connected = true; for (const item of this.state.threads) item.providerId = 'claude'; return this.snapshot() }
  async snapshot() { return structuredClone(this.state) }
  subscribe(fn: (s: AgentHostSnapshot) => void) { this.listeners.add(fn); return () => this.listeners.delete(fn) }
  disconnect() { this.state.connected = false }
  update(id: string, patch: Partial<AgentThread>) { Object.assign(this.state.threads.find(t => t.id === id)!, patch); this.emit() }
  emit() { for (const fn of this.listeners) fn(structuredClone(this.state)) }
  async execute(c: AgentHostCommand): Promise<AgentHostResult> {
    this.attempts.push(c)
    if (c.type === 'send') {
      const item = this.state.threads.find(t => t.id === c.threadId)!
      item.messages.push({ id: c.messageId, commandId: c.commandId, role: 'user', text: c.text, createdAt: new Date().toISOString() })
      item.status = 'running'; item.lastTurn = { id: c.commandId, status: 'running' }; this.emit()
    }
    return { accepted: true }
  }
}
const controls: AgentControl[] = []
afterEach(async () => { for (const c of controls.splice(0)) { c.dispose(); await c.privacyChanged() } })

describe('the coordinator restarting a thread a usage limit stopped', () => {
  it('sets aside an unconfirmed work-left note once across an idle gap, restart and reconnect', async () => {
    class LostAck extends Host {
      override async execute(c: AgentHostCommand): Promise<AgentHostResult> {
        if (c.type === 'send' && c.wakeUp) { this.attempts.push(c); return { accepted: false, uncertain: true } }
        return super.execute(c)
      }
    }
    const root = await mkdtemp(join(tmpdir(), 'sotto-limit-restart-')); roots.push(root)
    const host = new LostAck()
    await host.connect()
    host.update('workshop', { status: 'error', lastTurn: { id: 'failed-1', status: 'failed' } })
    let now = START
    const open = async () => {
      const credentials = await testCredentials(root, { mode: 'unavailable' })
      const control = createAgentControl({ schedule: immediatePublishScheduler, directory: root, host, credentials, reasoner: e2eAgentReasoner, restartStoppedThreads: true })
      controls.push(control)
      const timers = new Set<() => void>()
      const restart = new LimitRestart({ directory: root, enabled: () => true, now: () => now, watched: () => ['workshop'],
        control: { host: () => control.watcherSnapshot(), thread: id => control.liveThread(id), deliverWakeUp: (id, news, options) => control.deliverWakeUp(id, news, options) },
        schedule: callback => { timers.add(callback); return () => { timers.delete(callback) } } })
      restarts.push(restart)
      control.useLimitRestart(restart)
      await restart.start(); await control.start(); await control.command({ type: 'connect' })
      for (const callback of [...timers]) callback()
      await restart.settled(); await control.followupsSettled()
      return { control, restart }
    }
    const first = await open()
    const sends = () => host.attempts.filter(c => c.type === 'send').map(c => c.text)
    expect(sends()).toEqual([WORK_LEFT_RESTART_NOTE])
    expect(first.control.get().followups ?? []).toEqual([])
    await first.restart.close(); first.control.dispose()
    now += 60 * 60_000
    const next = await open()
    await next.control.command({ type: 'disconnect' }); await next.control.command({ type: 'connect' })
    await next.control.command({ type: 'manual-send', threadId: 'workshop', draftId: randomUUID(), text: 'Continue here.' })
    expect(sends()).toEqual([WORK_LEFT_RESTART_NOTE, 'Continue here.'])
    await next.restart.close(); next.control.dispose()
    host.update('workshop', { status: 'error', lastTurn: { id: 'failed-2', status: 'failed' } })
    await open()
    expect(sends()).toEqual([WORK_LEFT_RESTART_NOTE, 'Continue here.', WORK_LEFT_RESTART_NOTE])
  })

  it('publishes the scheduled restart, takes it back on Don’t restart, and sends the note as Sotto’s wake-up at the reset', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sotto-limit-restart-')); roots.push(root)
    const host = new Host()
    await host.connect()
    const credentials = await testCredentials(root, { mode: 'unavailable' })
    const control = createAgentControl({ schedule: immediatePublishScheduler, directory: root, host, credentials, reasoner: e2eAgentReasoner, restartStoppedThreads: true }); controls.push(control)
    const timers: { callback: () => void; cancelled: boolean }[] = []
    let clock = Date.now()
    const restart = new LimitRestart({ directory: root, enabled: () => true, now: () => clock,
      control: { host: () => control.watcherSnapshot(), thread: id => control.liveThread(id), deliverWakeUp: (id, news, given) => control.deliverWakeUp(id, news, given) },
      schedule: callback => { const timer = { callback, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true } } })
    restarts.push(restart)
    control.useLimitRestart(restart)
    await restart.start()
    await control.start(); await control.command({ type: 'connect' })
    const shown = (id: string) => control.shell().host.threads.find(item => item.id === id)?.scheduledRestart
    host.update('workshop', { status: 'running', lastTurn: { id: 'w1', status: 'running' } })
    host.update('docs', { status: 'running', lastTurn: { id: 'd1', status: 'running' } })
    const resetsAt = new Date(Date.now() + 60 * 60_000).toISOString()
    host.update('workshop', { status: 'error', lastTurn: { id: 'w1', status: 'failed', limitStop: { resetsAt } } })
    host.update('docs', { status: 'error', lastTurn: { id: 'd1', status: 'failed', limitStop: { resetsAt } } })
    await expect.poll(() => shown('workshop')).toEqual({ provider: 'claude', stoppedAt: expect.any(String), at: expect.any(String) })
    // Don't restart: the thread waits for the user.
    expect((await control.command({ type: 'cancel-restart', threadId: 'docs' })).error).toBeNull()
    await expect.poll(() => shown('docs')).toBeUndefined()
    clock += 2 * 60 * 60_000
    timers.filter(timer => !timer.cancelled).at(-1)!.callback()
    await restart.settled()
    await expect.poll(() => host.attempts.filter((c): c is Extract<AgentHostCommand, { type: 'send' }> => c.type === 'send').map(c => c.text)[0])
      .toBe(limitRestartNote('Claude Code'))
    expect(host.attempts.find(c => c.type === 'send')).toMatchObject({ threadId: 'workshop', wakeUp: true })
    expect(host.attempts.some(c => c.type === 'send' && c.threadId === 'docs')).toBe(false)
    expect(shown('workshop')).toBeUndefined()
  })

  it('answers Don’t restart plainly where the feature is off, and changes nothing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sotto-limit-restart-')); roots.push(root)
    const host = new Host()
    const credentials = await testCredentials(root, { mode: 'unavailable' })
    const control = createAgentControl({ schedule: immediatePublishScheduler, directory: root, host, credentials, reasoner: e2eAgentReasoner }); controls.push(control)
    await control.start(); await control.command({ type: 'connect' })
    const answer = await control.command({ type: 'cancel-restart', threadId: 'workshop' })
    expect(answer.error).toBe('This host does not restart stopped threads. Nothing was changed.')
  })
})

/**
 * Watched threads that stopped with work left (ADR-0144, November 5, 2026 amendment, #2234): restarted once Sotto starts
 * and this run first reads the failed turn, and when Watcher's own limit resets, through the same record, note path, cap
 * and setting. Watcher hears them together, once.
 */
describe('restarting watched threads that stopped with work left', () => {
  const failed = (id: string, turn = `${id}-1`): Partial<AgentThread> => ({ status: 'error', lastTurn: { id: turn, status: 'failed' } })

  it('restarts a watched thread whose last turn failed once this run reads it, and tells Watcher of it once', async () => {
    const f = await fixture({ threads: [thread('worker', failed('worker'))], watched: ['worker'] })
    // Restarted at once: nothing says it is scheduled.
    expect(f.restart.publish(f.host.threads[0]!).scheduledRestart).toBeUndefined()
    await f.fire()
    expect(f.delivered).toEqual([{ threadId: 'worker', news: { source: 'limit-restart', provider: 'claude', since: new Date(START).toISOString(), restarts: 1, cause: 'work-left' } }])
    expect(f.told).toEqual([])
    expect(f.live()).toEqual([expect.objectContaining({ delay: LIMIT_RESTART_REPORT_MS })])
    await f.fire()
    expect(f.told).toEqual([{ provider: 'claude', threadIds: ['worker'], cause: 'work-left' }])
    // Read again, the same failed turn is not restarted twice.
    f.read()
    expect(f.live()).toEqual([])
    expect(f.delivered).toHaveLength(1)
  })

  it('leaves a thread the user stopped, one waiting on them, one still working in the background, one not watched, one whose queue carries it, and Watcher', async () => {
    const card = { id: 'card', kind: 'question' as const, title: 'Which one?', questions: [] } as unknown as AgentThread['requests'][number]
    const f = await fixture({ watcher: 'watcher', watched: ['stopped', 'asking', 'reviewing', 'background', 'queued', 'watcher'], waiting: id => id === 'queued', threads: [
      thread('reviewing', { ...failed('reviewing'), prototypeReady: { messageId: 'reply', at: new Date(START).toISOString() } as unknown as AgentThread['prototypeReady'] }),
      thread('background', { ...failed('background'), backgroundWork: [{ id: 'agent', type: 'subagent', label: 'Agent' }] }),
      thread('stopped', { status: 'idle', lastTurn: { id: 'stopped-1', status: 'interrupted' } }),
      thread('asking', { ...failed('asking'), requests: [card] }),
      thread('unwatched', failed('unwatched')),
      thread('queued', failed('queued')),
      thread('watcher', failed('watcher')),
    ] })
    expect(f.live()).toEqual([])
    expect(await f.saved()).toEqual([])
  })

  it('leaves a turn that fails while Sotto runs to Watcher, and a limit that named no reset to the user', async () => {
    const f = await fixture({ watched: ['worker', 'devin'], threads: [thread('worker', { status: 'idle', lastTurn: { id: 'worker-1', status: 'completed' } }),
      thread('devin', { providerId: 'claude', status: 'error', lastTurn: { id: 'devin-1', status: 'failed', limitStop: {} } })] })
    f.update('worker', failed('worker', 'worker-2'))
    expect(f.live()).toEqual([])
  })

  it('restarts a limit stop whose reset passed while Sotto was closed', async () => {
    const reset = new Date(START - 60 * 60_000).toISOString()
    const f = await fixture({ watched: ['worker'], threads: [thread('worker', limitStop('worker', reset))] })
    await f.fire()
    expect(f.delivered).toEqual([expect.objectContaining({ threadId: 'worker', news: expect.objectContaining({ cause: 'work-left' }) })])
  })

  it('waits for the watched set before it decides', async () => {
    let watched: readonly string[] | undefined = undefined
    const f = await fixture({ threads: [thread('worker', failed('worker'))] })
    expect(f.live()).toEqual([])
    // A restart that names no watched set yet decides nothing, so a later read still can.
    const later = new LimitRestart({ directory: f.root, control: { host: () => f.host, thread: id => f.host.threads.find(item => item.id === id), deliverWakeUp: async () => undefined },
      enabled: () => true, watched: () => watched, now: () => START, schedule: () => () => undefined })
    restarts.push(later)
    await later.start()
    later.track(f.host, f.host.threads)
    expect(await f.saved()).toEqual([])
    watched = ['worker']
    later.track(f.host, f.host.threads)
    expect(later.publish(f.host.threads[0]!).scheduledRestart).toBeUndefined()
    await later.close()
    expect(JSON.parse(await readFile(join(f.root, 'limit-restarts.json'), 'utf8'))).toEqual({ version: 1, threads: [expect.objectContaining({ threadId: 'worker', cause: 'work-left', restarts: 0 })] })
  })

  it('stops after three restarts in a row, as a limit restart does', async () => {
    const f = await fixture({ watched: ['worker'], threads: [thread('worker', failed('worker'))], saved: { version: 1, threads: [
      { threadId: 'worker', provider: 'claude', stoppedAt: new Date(START - 60_000).toISOString(), restarts: LIMIT_RESTARTS_IN_A_ROW_MAX, sent: true, cause: 'work-left' }] } })
    expect(f.live()).toEqual([])
    expect(f.delivered).toEqual([])
  })

  it('restarts nothing while the setting is off', async () => {
    const f = await fixture({ watched: ['worker'], threads: [thread('worker', failed('worker'))], enabled: () => false })
    expect(f.live()).toEqual([])
  })

  it('restarts the watched threads that stopped with work left once Watcher’s own limit resets, after Watcher', async () => {
    const reset = new Date(START + 60 * 60_000).toISOString()
    const f = await fixture({ watcher: 'watcher', watched: ['worker'], threads: [thread('watcher'), thread('worker', { status: 'idle', lastTurn: { id: 'worker-1', status: 'completed' } })] })
    f.update('watcher', limitStop('watcher', reset))
    // While Watcher could not hear it, a watched thread's turn failed.
    f.update('worker', failed('worker', 'worker-2'))
    await f.fire()
    expect(f.delivered.map(item => item.threadId)).toEqual(['watcher'])
    await f.fire()
    expect(f.delivered.map(item => [item.threadId, item.news.cause])).toEqual([['watcher', undefined], ['worker', 'work-left']])
  })
})
