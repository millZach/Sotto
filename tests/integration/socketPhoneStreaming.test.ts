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
import type { AgentState, AgentThreadDetail, AgentThreadDetailDelta, AgentThreadDetailUpdate } from '../../src/shared/agents'
import { applyAgentThreadDetailDelta } from '../../src/shared/agentThreadDetail'
import { hostPushSchema, protocolAgentStateSchema } from '../../src/shared/hostProtocol'
import { rawPeer } from '../fixtures/rawHostPeer'
import { useSocketHostFixture } from '../fixtures/socketHostFixture'

const fixture = useSocketHostFixture()
const cleanups: (() => unknown)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

/** What the iPhone's hello accepts (`WatcherWire.hello` in apps/ios). */
const PHONE_ACCEPTS = ['detail-delta', 'client-liveness', 'activity-summaries', 'model-catalog-revision', 'provider-opencode', 'provider-cursor', 'watcher-phone', 'watcher-phone-stop-all']
const THREADS = ['workshop', 'docs']
const STREAM_MS = 1_200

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
    const service: HostService = {
      shell: () => current, state: () => current, threadDetail: id => fixture.host.service.threadDetail(id),
      command: (command, identity) => fixture.host.service.command(command, identity),
      events: () => [], subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    }
    const phoneListener = await startSocketServer({ service, pairing: fixture.host.pairing, admin: false })
    const desktopListener = await startSocketServer({ service, pairing: fixture.host.pairing })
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
    expect(phoneState.host.threads[0]).not.toHaveProperty('updatedAt')
    expect(phoneState.host.threads[0]).not.toHaveProperty('usage')
    expect(phoneState.host.threads[0]).not.toHaveProperty('lastTurn')
    expect(phoneState.host.threads[0]!.worktree).toEqual({ mode: 'independent', status: 'ready', branch: 'feat/test' })
    // Desktop shell keeps every field intact.
    expect(desktopState.skillCatalogs).toHaveLength(1)
    expect(desktopState.threadDrafts).toHaveLength(1)
    expect(desktopState.host.threads[0]!.workingDirectory).toBe('/tmp/worktree-0')
    expect(desktopState.host.threads[0]!.worktree?.path).toBe('/tmp/worktree-0')

    // Mutating desktop draft text and thread usage/updatedAt pushes to desktop, never to phone.
    current = {
      ...current,
      threadDrafts: [{ threadId: base.host.threads[0]!.id, draftId: '11111111-1111-4111-8111-111111111111', text: 'Draft on desktop edited', attachments: [], requestId: null, updatedAt: '2026-10-28T00:00:05.000Z' }],
      host: {
        ...current.host,
        threads: current.host.threads.map((thread, index) => index === 0 ? {
          ...thread, updatedAt: '2026-10-28T00:00:05.000Z',
          usage: { latest: { input: 900, output: 450 }, rateVersions: [], partial: false, updatedAt: '2026-10-28T00:00:05.000Z' },
        } : thread),
      },
    }
    publish(current)
    await expect.poll(() => desktop.shells().length).toBe(2)
    await new Promise(resolve => setTimeout(resolve, 120))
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

    // Emit 4 consecutive command-output-only deltas (revisions 2..5): summary fields do not change.
    for (let rev = 2; rev <= 5; rev++) {
      const nextAct = activity(`line 1\nchunk ${rev}\n`)
      currentDetail = { ...currentDetail, revision: rev, activities: [nextAct] }
      detailListener!({ threadId, baseRevision: rev - 1, revision: rev, messageDeltas: [], activityDeltas: [{ record: nextAct }] })
      await new Promise(resolve => setTimeout(resolve, 70))
    }
    const deltas = () => handset.messages.filter(message => message.event === 'detail-delta') as Array<{ delta: AgentThreadDetailDelta }>
    expect(deltas()).toHaveLength(0)

    // Now emit a meaningful delta (revision 6): message appended + activity completed.
    // Its baseRevision must be remapped to 1 (what the phone actually holds) so the phone applies it atomically.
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
    await expect.poll(() => deltas().length).toBe(1)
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
})
