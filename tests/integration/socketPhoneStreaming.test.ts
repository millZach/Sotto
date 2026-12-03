// @vitest-environment node
/**
 * What a phone is pushed while threads stream. Each thread row's summary carries the newest reply's opening words and a
 * count of its activity records, and both change with every word and every step. No phone reads either, but with them
 * every publish made the phone's shell new, so the October 18 repeat check never matched: a phone with threads working
 * was pushed its whole shell about twenty times a second, and the iPhone lagged while typing and scrolling (October 26).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { startSocketServer } from '../../src/host/socketServer'
import type { HostService } from '../../src/main/agents/hostService'
import type { AgentActivity } from '../../src/shared/agentActivity'
import type { AgentHostSnapshot, AgentState, AgentThreadDetail, AgentThreadDetailDelta, AgentThreadDetailUpdate } from '../../src/shared/agents'
import { applyAgentThreadDetailDelta } from '../../src/shared/agentThreadDetail'
import { hostPushSchema, protocolAgentStateSchema } from '../../src/shared/hostProtocol'
import { rawPeer } from '../fixtures/rawHostPeer'
import { useSocketHostFixture } from '../fixtures/socketHostFixture'
import { hostSizedShellParts, PHONE_SENT_STATE_PARTS, PHONE_SENT_WIRE_PARTS, withShellParts } from '../fixtures/shellParts'
import { PHONE_UNREAD_SHELL_PARTS } from '../../src/shared/hostProtocol'

const fixture = useSocketHostFixture()
/** The fixture's provider, whose threads' usage a test sets and publishes itself: it has no event for usage. */
const nativeHost = () => fixture.native as unknown as { state: AgentHostSnapshot; emit(): void }
const cleanups: (() => unknown)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

/** What the iPhone's hello accepts (`WatcherWire.hello` in apps/ios). */
const PHONE_ACCEPTS = ['detail-delta', 'client-liveness', 'activity-summaries', 'model-catalog-revision', 'provider-opencode', 'provider-cursor', 'provider-deepseek', 'watcher-phone', 'watcher-phone-stop-all']
const THREADS = ['workshop', 'docs']
const STREAM_MS = 1_200
/** How many times each working thread's usage moves, a tenth of a second apart. */
const USAGE_MOVES = 12
/** A thread's usage, as a desktop's compaction line reads it. */
const SOME_USAGE = { contextUsed: 4_200, contextWindow: 200_000, rateVersions: [], partial: false, updatedAt: new Date(0).toISOString() }

type ShellPush = { event: 'shell'; state: AgentState }
async function peerOn(port: number, name: string) {
  const pairing = fixture.host.pairing
  const paired = await pairing.redeem(pairing.issuePairingCode().code, name)
  const peer = await rawPeer(port, pairing.signSession(paired.clientId))
  cleanups.push(() => peer.frames.close())
  await peer.call('hello', { op: 'hello', afterSeq: Number.MAX_SAFE_INTEGER, accepts: PHONE_ACCEPTS })
  return { ...peer, shells: () => peer.messages.filter((message): message is ShellPush => message.event === 'shell') }
}
/** A listener as the desktop's own phone listener runs, over the fixture host's service. */
async function phone() {
  const listener = await startSocketServer({ service: fixture.host.service, pairing: fixture.host.pairing, admin: false })
  cleanups.push(() => listener.close())
  return peerOn(listener.descriptor.port, 'Synthetic phone')
}
const TITLES: Record<string, string> = { workshop: 'Workshop', docs: 'Docs' }
/** A thread's row, by the fixture provider's own ID: the host lists it under its Sotto thread ID, with the same title. */
const row = (state: AgentState, nativeId: string) => state.host.threads.find(thread => thread.title === TITLES[nativeId])!

const steps = (count: number) => Array.from({ length: count }, (_, index) => ({ id: 'step-' + index, turnId: 'turn', sequence: index, kind: 'command' as const,
  status: index === count - 1 ? 'running' as const : 'completed' as const, title: 'Run', command: 'ls', startedAt: new Date(0).toISOString() }))

/** Streams words and steps into both threads for `STREAM_MS`, as two working threads do. */
async function stream(): Promise<void> {
  let text = 'Synthetic reply', step = 0
  const began = Date.now()
  while (Date.now() - began < STREAM_MS) {
    text += ' word'; step++
    for (const threadId of THREADS) fixture.native.event({ type: 'stream', threadId, messageId: threadId + '-reply', text, status: 'running', activities: steps(Math.floor(step / 10) + 1) })
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('a phone while threads stream', () => {
  it('is pushed no shell for words and steps it does not read, and one when a thread finishes', async () => {
    const peer = await phone()
    for (const threadId of THREADS) fixture.native.event({ type: 'stream', threadId, messageId: threadId + '-reply', text: 'Synthetic reply', status: 'running', activities: steps(1) })
    await expect.poll(() => peer.shells().some(push => THREADS.every(id => row(push.state, id)?.status === 'running'))).toBe(true)
    // Let the window that carried the threads starting close before counting.
    await new Promise(resolve => setTimeout(resolve, 200))
    const before = peer.shells().length
    await stream()
    await new Promise(resolve => setTimeout(resolve, 200))
    // Before, this was about one shell every 50ms for the whole stream.
    expect(peer.shells().length - before).toBeLessThanOrEqual(1)
    // A thread's summary on a phone keeps what a phone reads, and leaves out the words and the count.
    const summary = row(peer.shells().at(-1)!.state, 'workshop').summary!
    expect(summary).not.toHaveProperty('lastAssistant')
    expect(summary).not.toHaveProperty('lastUser')
    expect(summary).not.toHaveProperty('activityCount')
    expect(summary.lastMessageAt).toEqual(expect.any(String))
    // What a phone does read still goes at once.
    fixture.native.event({ type: 'stream', threadId: 'workshop', messageId: 'workshop-reply', text: 'Synthetic reply, done', status: 'idle' })
    await expect.poll(() => row(peer.shells().at(-1)!.state, 'workshop')?.status).toBe('idle')
    expect(peer.frames.isClosed).toBe(false)
  })

  it('is pushed no shell while only the threads\' token usage moves, which no phone reads (November 20)', async () => {
    // A working thread's usage moves with each request its turn makes, and its elapsed time with it. No phone reads a
    // thread's usage, but with it on the row every move made the phone's shell new, so a phone was pushed its thread list
    // for every move of every working thread's, and read and compared each one on its main thread.
    const peer = await phone()
    for (const threadId of THREADS) fixture.native.event({ type: 'stream', threadId, messageId: threadId + '-reply', text: 'Synthetic reply', status: 'running', activities: steps(1) })
    await expect.poll(() => peer.shells().some(push => THREADS.every(id => row(push.state, id)?.status === 'running'))).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 200))
    const before = peer.shells().length
    for (let move = 1; move <= USAGE_MOVES; move++) {
      for (const thread of nativeHost().state.threads.filter(item => THREADS.includes(item.id))) {
        thread.usage = { total: { input: 1_000 * move, output: 100 * move }, contextUsed: 2_000 * move, contextWindow: 200_000, elapsedMs: 500 * move,
          rateVersions: [], partial: false, updatedAt: new Date(Date.UTC(2026, 10, 20, 12, 0, 0, move * 500)).toISOString() }
      }
      nativeHost().emit()
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    await new Promise(resolve => setTimeout(resolve, 200))
    // Before, this was a shell for each move: USAGE_MOVES.
    expect(peer.shells().length - before).toBe(0)
    // What a phone does read still goes at once, and the row it comes on, whose thread still holds its usage, leaves it out.
    fixture.native.event({ type: 'stream', threadId: 'workshop', messageId: 'workshop-reply', text: 'Synthetic reply, done', status: 'idle' })
    await expect.poll(() => row(peer.shells().at(-1)!.state, 'workshop')?.status).toBe('idle')
    expect(nativeHost().state.threads.find(item => item.id === 'workshop')?.usage).toBeDefined()
    for (const threadId of THREADS) expect(row(peer.shells().at(-1)!.state, threadId)).not.toHaveProperty('usage')
  })

  it('leaves a desktop\'s usage whole', async () => {
    const desktop = await peerOn(fixture.host.descriptor!.port, 'Synthetic desktop')
    nativeHost().state.threads.find(item => item.id === 'workshop')!.usage = SOME_USAGE
    nativeHost().emit()
    await expect.poll(() => desktop.shells().map(push => row(push.state, 'workshop')?.usage?.contextUsed).at(-1)).toBe(SOME_USAGE.contextUsed)
  })

  it('leaves usage whole for a client on the phone listener that did not say it is a phone', async () => {
    // A desktop whose record the listener has lost is admitted as a phone; its compaction line reads the thread's usage.
    const listener = await startSocketServer({ service: fixture.host.service, pairing: fixture.host.pairing, admin: false })
    cleanups.push(() => listener.close())
    const paired = await fixture.host.pairing.redeem(fixture.host.pairing.issuePairingCode().code, 'Synthetic desktop without a record')
    const peer = await rawPeer(listener.descriptor.port, fixture.host.pairing.signSession(paired.clientId))
    cleanups.push(() => peer.frames.close())
    await peer.call('hello', { op: 'hello', afterSeq: Number.MAX_SAFE_INTEGER, accepts: ['detail-delta', 'client-liveness', 'client-updates', 'activity-bodies'] })
    nativeHost().state.threads.find(item => item.id === 'workshop')!.usage = SOME_USAGE
    nativeHost().emit()
    const shells = () => peer.messages.filter((message): message is ShellPush => message.event === 'shell')
    await expect.poll(() => shells().map(push => row(push.state, 'workshop')?.usage?.contextUsed).at(-1)).toBe(SOME_USAGE.contextUsed)
  })

  it('leaves a desktop\'s summaries whole', async () => {
    const desktop = await peerOn(fixture.host.descriptor!.port, 'Synthetic desktop')
    fixture.native.event({ type: 'stream', threadId: 'workshop', messageId: 'workshop-reply', text: 'Synthetic reply for the sidebar', status: 'running' })
    await expect.poll(() => desktop.shells().map(push => row(push.state, 'workshop')?.summary?.lastAssistant?.text).at(-1)).toBe('Synthetic reply for the sidebar')
  })

  it('omits desktop-only shell and thread fields for phones and ignores desktop draft or usage churn while keeping desktop shells whole', async () => {
    fixture.native.event({ type: 'stream', threadId: 'workshop', messageId: 'workshop-seed', text: 'Seed', status: 'idle' })
    await expect.poll(() => fixture.host.service.shell().host.threads.length).toBeGreaterThan(0)
    const base = fixture.host.service.shell()
    const listeners = new Set<(state: AgentState) => void>()
    const publish = (state: AgentState) => { for (const listener of listeners) listener(state) }
    let phoneShellReads = 0
    let current: AgentState = {
      ...base,
      skillCatalogs: [{ threadId: base.host.threads[0]!.id, providerId: 'codex', cwd: '/tmp/worktree-0', status: 'ready',
        skills: [{ name: 'skill-1', description: 'Desktop skill', scope: 'repo', path: '/tmp/SKILL.md', enabled: true }], errors: [] }],
      threadDrafts: [{ threadId: base.host.threads[0]!.id, draftId: '11111111-1111-4111-8111-111111111111', text: 'Draft on desktop', attachments: [], requestId: null, updatedAt: '2026-10-28T00:00:00.000Z' }],
      obsoleteDrafts: [{ threadId: base.host.threads[0]!.id, draftId: '22222222-2222-4222-8222-222222222222' }],
      host: {
        ...base.host,
        threads: base.host.threads.map((thread, index) => index === 0 ? {
          ...thread,
          workingDirectory: '/tmp/worktree-0',
          updatedAt: '2026-10-28T00:00:00.000Z',
          worktree: { mode: 'independent', status: 'ready', branch: 'feat/test', path: '/tmp/worktree-0', repositoryRoot: '/tmp/repo', baseCommit: 'abc123' },
          usage: { latest: { input: 100, output: 50 }, rateVersions: [], partial: false, updatedAt: '2026-10-28T00:00:00.000Z' },
          lastTurn: { id: 'turn-1', status: 'running' },
        } : thread),
      },
    }
    const baseService: HostService = {
      shell: () => current, state: () => current, threadDetail: id => fixture.host.service.threadDetail(id),
      command: (command, identity) => fixture.host.service.command(command, identity),
      events: () => [], subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    }
    const phoneService: HostService = { ...baseService, shell: () => { phoneShellReads++; return current } }
    const phoneListener = await startSocketServer({ service: phoneService, pairing: fixture.host.pairing, admin: false })
    const desktopListener = await startSocketServer({ service: baseService, pairing: fixture.host.pairing })
    cleanups.push(() => phoneListener.close(), () => desktopListener.close())

    const handset = await peerOn(phoneListener.descriptor.port, 'Synthetic phone')
    const desktop = await peerOn(desktopListener.descriptor.port, 'Synthetic desktop')

    // Initial push after hello
    publish(current)
    await expect.poll(() => handset.shells().length).toBe(1)
    await expect.poll(() => desktop.shells().length).toBe(1)

    const phoneState = handset.shells()[0]!.state
    const desktopState = desktop.shells()[0]!.state
    // Phone shell remains valid under the strict protocol v1 schema (with held models restored) while omitting desktop-only optional fields.
    expect(() => protocolAgentStateSchema.parse({ ...phoneState, host: { ...phoneState.host, models: base.host.models } })).not.toThrow()
    expect(phoneState).not.toHaveProperty('skillCatalogs')
    expect(phoneState).not.toHaveProperty('threadDrafts')
    expect(phoneState).not.toHaveProperty('obsoleteDrafts')
    expect(phoneState.host.threads[0]).not.toHaveProperty('workingDirectory')
    expect(phoneState.host.threads[0]).toHaveProperty('updatedAt', '2026-10-28T00:00:00.000Z')
    expect(phoneState.host.threads[0]).not.toHaveProperty('usage')
    expect(phoneState.host.threads[0]).not.toHaveProperty('lastTurn')
    expect(phoneState.host.threads[0]!.worktree).toEqual({ mode: 'independent', status: 'ready', branch: 'feat/test' })
    // Desktop shell keeps every field intact.
    expect(desktopState.skillCatalogs).toHaveLength(1)
    expect(desktopState.threadDrafts).toHaveLength(1)
    expect(desktopState.host.threads[0]!.workingDirectory).toBe('/tmp/worktree-0')
    expect(desktopState.host.threads[0]!.worktree?.path).toBe('/tmp/worktree-0')

    // Mutating desktop draft text and thread usage/lastTurn pushes to desktop, never to phone.
    current = {
      ...current,
      threadDrafts: [{ threadId: base.host.threads[0]!.id, draftId: '11111111-1111-4111-8111-111111111111', text: 'Draft on desktop edited', attachments: [], requestId: null, updatedAt: '2026-10-28T00:00:05.000Z' }],
      host: {
        ...current.host,
        threads: current.host.threads.map((thread, index) => index === 0 ? {
          ...thread, lastTurn: { id: 'turn-2', status: 'running' },
          usage: { latest: { input: 900, output: 450 }, rateVersions: [], partial: false, updatedAt: '2026-10-28T00:00:05.000Z' },
        } : thread),
      },
    }
    const readsBefore = phoneShellReads
    publish(current)
    await expect.poll(() => desktop.shells().length).toBe(2)
    // Wait until phoneListener's coalescer has read and evaluated the publish, then flush ordered frames via an RPC barrier.
    await expect.poll(() => phoneShellReads).toBeGreaterThan(readsBefore)
    await handset.call('barrier', { op: 'events', afterSeq: Number.MAX_SAFE_INTEGER })
    expect(handset.shells().length).toBe(1)
  })

  it('elides no-op command-output detail-deltas for phones and remaps baseRevision contiguously on the next real delta', async () => {
    fixture.native.event({ type: 'stream', threadId: 'workshop', messageId: 'workshop-seed-2', text: 'Seed', status: 'idle' })
    await expect.poll(() => fixture.host.service.shell().host.threads.length).toBeGreaterThan(0)
    const base = fixture.host.service.shell()
    const threadId = base.host.threads[0]!.id
    let detailListener: ((update: AgentThreadDetailUpdate) => void) | undefined
    const activity = (output: string, status: 'running' | 'completed' = 'running'): AgentActivity => ({
      id: 'cmd-1', turnId: 'turn-1', sequence: 1, kind: 'command', status, title: 'Run tests',
      command: 'npx vitest run', startedAt: '2026-10-28T00:00:00.000Z', output,
    })
    let currentDetail: AgentThreadDetail = {
      threadId, revision: 1,
      messages: [{ id: 'm1', role: 'assistant', text: 'Starting', createdAt: '2026-10-28T00:00:00.000Z' }],
      activities: [activity('line 1\n')],
    }
    const service: HostService = {
      shell: () => base, state: () => base, threadDetail: id => id === threadId ? currentDetail : null,
      command: (command, identity) => fixture.host.service.command(command, identity),
      events: () => [], subscribe: () => () => undefined,
      subscribeThreadDetail: listener => { detailListener = listener; return () => { detailListener = undefined } },
    }
    const listener = await startSocketServer({ service, pairing: fixture.host.pairing, admin: false })
    cleanups.push(() => listener.close())

    const handset = await peerOn(listener.descriptor.port, 'Synthetic phone')
    await handset.call('observe', { op: 'observe', threadIds: [threadId] })
    const initialPush = handset.messages.find(message => message.event === 'detail') as { detail: AgentThreadDetail } | undefined
    expect(initialPush?.detail.revision).toBe(1)

    // Emit 4 consecutive command-output-only deltas (revisions 2..5): summary fields do not change,
    // followed immediately by a meaningful revision 6 delta. FIFO delivery of revision 6 proves revisions 2..5
    // were processed and elided without any fixed sleep.
    for (let rev = 2; rev <= 5; rev++) {
      const nextAct = activity(`line 1\nchunk ${rev}\n`)
      currentDetail = { ...currentDetail, revision: rev, activities: [nextAct] }
      detailListener!({ threadId, baseRevision: rev - 1, revision: rev, messageDeltas: [], activityDeltas: [{ record: nextAct }] })
    }
    const doneAct = activity('line 1\nall done\n', 'completed')
    currentDetail = {
      ...currentDetail, revision: 6,
      messages: [{ id: 'm1', role: 'assistant', text: 'Starting... done!', createdAt: '2026-10-28T00:00:00.000Z' }],
      activities: [doneAct],
    }
    detailListener!({
      threadId, baseRevision: 5, revision: 6,
      messageDeltas: [{ id: 'm1', appendText: '... done!' }],
      activityDeltas: [{ record: doneAct }],
    })
    const deltas = () => handset.messages.filter(message => message.event === 'detail-delta') as Array<{ delta: AgentThreadDetailDelta }>
    await expect.poll(() => deltas().some(item => item.delta.revision === 6)).toBe(true)
    expect(deltas()).toHaveLength(1)
    const pushed = handset.messages.find(message => message.event === 'detail-delta')!
    expect(hostPushSchema.parse(pushed)).toEqual(pushed)
    expect(deltas()[0]!.delta.baseRevision).toBe(1)
    expect(deltas()[0]!.delta.revision).toBe(6)
    const applied = applyAgentThreadDetailDelta(initialPush!.detail, deltas()[0]!.delta)
    expect(applied).not.toBeNull()
    expect(applied!.revision).toBe(6)
    expect(applied!.messages[0]!.text).toBe('Starting... done!')
    expect(applied!.activities![0]!.status).toBe('completed')
  })

  it('suppresses a folded remove plus identical re-add with no net summary change and delivers a subsequent genuine removal with contiguous baseRevision', async () => {
    fixture.native.event({ type: 'stream', threadId: 'workshop', messageId: 'workshop-seed-3', text: 'Seed', status: 'idle' })
    await expect.poll(() => fixture.host.service.shell().host.threads.length).toBeGreaterThan(0)
    const base = fixture.host.service.shell()
    const threadId = base.host.threads[0]!.id
    let detailListener: ((update: AgentThreadDetailUpdate) => void) | undefined
    const act: AgentActivity = {
      id: 'cmd-fold', turnId: 'turn-1', sequence: 1, kind: 'command', status: 'running', title: 'Run build',
      command: 'npm run build', startedAt: '2026-10-28T00:00:00.000Z', output: 'building',
    }
    let currentDetail: AgentThreadDetail = {
      threadId, revision: 1,
      messages: [{ id: 'm1', role: 'assistant', text: 'Working', createdAt: '2026-10-28T00:00:00.000Z' }],
      activities: [act],
    }
    const service: HostService = {
      shell: () => base, state: () => base, threadDetail: id => id === threadId ? currentDetail : null,
      command: (command, identity) => fixture.host.service.command(command, identity),
      events: () => [], subscribe: () => () => undefined,
      subscribeThreadDetail: listener => { detailListener = listener; return () => { detailListener = undefined } },
    }
    const listener = await startSocketServer({ service, pairing: fixture.host.pairing, admin: false })
    cleanups.push(() => listener.close())

    const handset = await peerOn(listener.descriptor.port, 'Synthetic phone')
    await handset.call('observe', { op: 'observe', threadIds: [threadId] })
    const initialPush = handset.messages.find(message => message.event === 'detail') as { detail: AgentThreadDetail }
    expect(initialPush.detail.revision).toBe(1)

    // Folded delta (ADR-0025:300): removes `cmd-fold` and re-adds an identical summary for `cmd-fold` in the same delta.
    // Net summary state is unchanged, so rev 2 is suppressed; rev 3's genuine removal then arrives with baseRevision 1.
    currentDetail = { ...currentDetail, revision: 2, activities: [act] }
    detailListener!({
      threadId, baseRevision: 1, revision: 2, messageDeltas: [],
      activityDeltas: [{ id: 'cmd-fold', removed: true }, { record: act }],
    })
    currentDetail = { ...currentDetail, revision: 3, activities: [] }
    detailListener!({
      threadId, baseRevision: 2, revision: 3, messageDeltas: [],
      activityDeltas: [{ id: 'cmd-fold', removed: true }],
    })
    const deltas = () => handset.messages.filter(message => message.event === 'detail-delta') as Array<{ delta: AgentThreadDetailDelta }>
    await expect.poll(() => deltas().some(item => item.delta.revision === 3)).toBe(true)
    expect(deltas()).toHaveLength(1)
    expect(deltas()[0]!.delta.baseRevision).toBe(1)
    expect(deltas()[0]!.delta.revision).toBe(3)

    const applied = applyAgentThreadDetailDelta(initialPush.detail, deltas()[0]!.delta)
    expect(applied).not.toBeNull()
    expect(applied!.revision).toBe(3)
    expect(applied!.activities).toEqual([])
  })

  it('re-reads answer policy after hello observe() so revocation during handshake is reflected immediately', async () => {
    const base = fixture.host.service.shell()
    let allowed = true
    const service: HostService = {
      shell: () => base, state: () => base, threadDetail: () => null,
      command: async input => {
        // Policy is revoked while hello awaits observe() for watcher-phone.
        if (input.type === 'observe-threads') allowed = false
        return { ok: true, error: null } as unknown as Awaited<ReturnType<HostService['command']>>
      },
      events: () => [], subscribe: () => () => undefined,
      watcherPhone: {
        offersMachines: false, currentThreadId: () => 'watcher-thread',
        state: (mayAnswer: boolean) => ({ available: true, enabled: true, running: false, observedAt: '2026-10-28T00:00:00.000Z',
          mayAnswer, permission: { runtimeMode: 'approval-required', changing: false }, current: null,
          messages: [], watchedThreads: [], needsYou: [], receipts: [], followups: [] }) as unknown as ReturnType<NonNullable<HostService['watcherPhone']>['state']>,
        useAdmission: () => () => undefined,
      } as unknown as HostService['watcherPhone'],
    }
    const listener = await startSocketServer({ service, pairing: fixture.host.pairing, admin: false, mayAnswer: () => allowed })
    cleanups.push(() => listener.close())
    const paired = await fixture.host.pairing.redeem(fixture.host.pairing.issuePairingCode().code, 'Policy phone')
    const peer = await rawPeer(listener.descriptor.port, fixture.host.pairing.signSession(paired.clientId))
    cleanups.push(() => peer.frames.close())

    const response = await peer.call('hello', { op: 'hello', afterSeq: Number.MAX_SAFE_INTEGER, accepts: PHONE_ACCEPTS }) as {
      ok: boolean; result: { capabilities: { mayAnswer: boolean }; shell: { clientCapabilities?: { mayAnswer: boolean } } }
    }
    expect(response.ok).toBe(true)
    expect(response.result.capabilities.mayAnswer).toBe(false)
    expect(response.result.shell.clientCapabilities?.mayAnswer).toBe(false)
  })
})

describe('a phone\'s shell without the parts no phone reads (#2392)', () => {
  /** A phone listener and a desktop listener over the fixture host, its state holding the parts a busy host's does. */
  async function listeners() {
    const service = withShellParts(fixture.host.service, hostSizedShellParts())
    const phones = await startSocketServer({ service, pairing: fixture.host.pairing, admin: false })
    const desktops = await startSocketServer({ service, pairing: fixture.host.pairing, port: 0 })
    cleanups.push(() => phones.close(), () => desktops.close())
    return { phone: await peerOn(phones.descriptor.port, 'Synthetic phone'), desktop: await peerOn(desktops.descriptor.port, 'Synthetic desktop') }
  }
  const held = (state: Partial<AgentState>): string[] => PHONE_UNREAD_SHELL_PARTS.filter(part => state[part] !== undefined)
  type Answer = { result?: { shell?: AgentState; state?: AgentState } & Partial<AgentState> }
  const answered = (message: Record<string, unknown>): AgentState => { const result = (message as Answer).result!; return result.shell ?? result.state ?? result as AgentState }

  it('leaves them out of a hello, a shell read and a push, and keeps what a phone reads', async () => {
    const { phone } = await listeners()
    const hello = answered(phone.messages.find(message => message.id === 'hello')!)
    expect(held(hello)).toEqual([])
    expect(hello.deliveries).toHaveLength(128)
    expect(hello.deliveredDrafts).toHaveLength(128)
    expect(held(answered(await phone.call('read', { op: 'shell' })))).toEqual([])
    fixture.native.event({ type: 'stream', threadId: 'workshop', messageId: 'workshop-reply', text: 'Synthetic reply', status: 'running', activities: steps(1) })
    await expect.poll(() => phone.shells().some(push => row(push.state, 'workshop')?.status === 'running')).toBe(true)
    for (const push of phone.shells()) expect(held(push.state)).toEqual([])
  })

  it('sends a phone no part that is on neither list', async () => {
    const { phone } = await listeners()
    const sent: readonly string[] = [...PHONE_SENT_STATE_PARTS, ...PHONE_SENT_WIRE_PARTS]
    fixture.native.event({ type: 'stream', threadId: 'workshop', messageId: 'workshop-reply', text: 'Synthetic reply', status: 'running', activities: steps(1) })
    await expect.poll(() => phone.shells().length).toBeGreaterThan(0)
    const states = [answered(phone.messages.find(message => message.id === 'hello')!), answered(await phone.call('read', { op: 'shell' })), ...phone.shells().map(push => push.state)]
    for (const state of states) expect(Object.keys(state).filter(part => !sent.includes(part))).toEqual([])
  })

  it('keeps every part for a client on the phone listener that did not say it is a phone', async () => {
    // A desktop whose record the listener has lost is admitted as a phone; it reads its drafts' save evidence here.
    const service = withShellParts(fixture.host.service, hostSizedShellParts())
    const phones = await startSocketServer({ service, pairing: fixture.host.pairing, admin: false })
    cleanups.push(() => phones.close())
    const paired = await fixture.host.pairing.redeem(fixture.host.pairing.issuePairingCode().code, 'Synthetic desktop without a record')
    const peer = await rawPeer(phones.descriptor.port, fixture.host.pairing.signSession(paired.clientId))
    cleanups.push(() => peer.frames.close())
    const hello = await peer.call('hello', { op: 'hello', afterSeq: Number.MAX_SAFE_INTEGER, accepts: ['detail-delta', 'client-liveness', 'client-updates', 'activity-bodies'] })
    expect(held(answered(hello))).toEqual([...PHONE_UNREAD_SHELL_PARTS])
  })

  it('keeps every part in a desktop\'s shell', async () => {
    const { desktop } = await listeners()
    expect(held(answered(desktop.messages.find(message => message.id === 'hello')!))).toEqual([...PHONE_UNREAD_SHELL_PARTS])
  })
})
