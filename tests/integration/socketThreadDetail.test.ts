// @vitest-environment node
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { version as packageVersion } from '../../package.json'
import { SocketFrames } from '../../src/host/socketFrames'
import { startSocketServer } from '../../src/host/socketServer'
import { AGENT_STATE_PUBLISH_INTERVAL_MS } from '../../src/main/agents/control'
import { type HostService } from '../../src/main/agents/hostService'
import { SocketHostService } from '../../src/main/agents/socketHostService'
import { ThreadStore } from '../../src/main/agents/threadStore'
import { agentActivitySchema, type AgentActivity } from '../../src/shared/agentActivity'
import { type AgentThreadDetail, type AgentThreadDetailDelta, type AgentThreadDetailUpdate } from '../../src/shared/agents'
import { applyAgentThreadDetailDelta } from '../../src/shared/agentThreadDetail'
import { hostPushSchema } from '../../src/shared/hostProtocol'
import { cutActivityBodies } from '../../src/shared/activityBodies'
import { rawPeer } from '../fixtures/rawHostPeer'
import { useSocketHostFixture } from '../fixtures/socketHostFixture'

const fixture = useSocketHostFixture()
/** A detail as a desktop that accepts `activity-bodies` holds it. */
const cutDetail = (detail: AgentThreadDetail): AgentThreadDetail => ({ ...detail, activities: detail.activities?.map(record => cutActivityBodies(record)) })

const { pair } = fixture

describe('thread detail over the socket', () => {
  const message = (text: string) => ({ id: 'reply', role: 'assistant' as const, text, createdAt: '2026-09-23T00:00:00.000Z' })
  const delta = (baseRevision: number, revision: number, appendText: string): AgentThreadDetailDelta => ({ threadId: 'streaming', baseRevision, revision, messageDeltas: [{ id: 'reply', appendText }], activityDeltas: [] })
  /**
   * A service whose two threads' histories the test sets, and whose detail stream the test drives. Like the
   * coordinator, it publishes a thread whole the moment some client starts observing it, and forgets what it
   * published once nobody does.
   */
  async function streamingHost() {
    const stream: { current: AgentThreadDetail; quiet: AgentThreadDetail; reads: number; widened: number; earlier?: AgentThreadDetail; emit: (update: AgentThreadDetailUpdate) => void } = { current: { threadId: 'streaming', revision: 1, messages: [message('Hello')] },
      quiet: { threadId: 'quiet', revision: 1, messages: [message('Quiet')] }, reads: 0, widened: 0, emit: () => undefined }
    const published = new Set<string>()
    const service: HostService = {
      shell: () => fixture.host.service.shell(), state: () => fixture.host.service.state(),
      threadDetail: id => {
        if (id === 'quiet') return structuredClone(stream.quiet)
        if (id !== 'streaming') return fixture.host.service.threadDetail(id)
        stream.reads++; return structuredClone(stream.current)
      },
      command: (command, identity) => {
        // Show earlier messages widens the thread's window to what the test set aside as its earlier history.
        if (command.type === 'load-earlier-messages' && command.threadId === 'streaming') {
          stream.widened++
          const earlier = stream.earlier
          if (earlier) stream.current = earlier
          return Promise.resolve(fixture.host.service.state())
        }
        if (command.type === 'observe-threads') {
          const targets: string[] = command.threadIds.filter(id => id === 'streaming' || id === 'quiet')
          for (const id of [...published]) if (!targets.includes(id)) published.delete(id)
          for (const id of targets) if (!published.has(id)) { published.add(id); stream.emit(service.threadDetail(id)!) }
        }
        return fixture.host.service.command(command, identity)
      },
      events: (afterSeq, threadId, limit) => fixture.host.service.events(afterSeq, threadId, limit), subscribe: listener => fixture.host.service.subscribe(listener),
      subscribeThreadDetail: listener => { stream.emit = listener; return () => undefined },
    }
    const server = await startSocketServer({ service, pairing: fixture.host.pairing })
    const paired = await fixture.host.pairing.redeem(fixture.host.pairing.issuePairingCode().code, 'Streaming')
    const pushErrors: (string | null)[] = []
    let connected = true
    const client = new SocketHostService({ url: 'http://127.0.0.1:' + server.descriptor.port, token: paired.token, onPushError: text => pushErrors.push(text),
      onPushErrorCleared: () => pushErrors.push(null), onConnectionChange: value => { connected = value } }); fixture.clients.push(client)
    await client.connect()
    const updates: AgentThreadDetailUpdate[] = []
    client.subscribeThreadDetail(update => updates.push(update))
    await client.observe(['streaming'])
    expect(client.threadDetail('streaming')?.revision).toBe(1)
    return { stream, server, client, updates, pushErrors, connected: () => connected, session: () => fixture.host.pairing.signSession(paired.clientId) }
  }

  it('stops materialising observed details after the peer closes while waiting for drain', async () => {
    const { client } = await pair()
    await client.command({ type: 'connect', provider: 'codex' })
    const ids = client.shell().host.threads.slice(0, 2).map(thread => thread.id)
    const details = vi.spyOn(fixture.host.service, 'threadDetail')
    const drain = vi.spyOn(SocketFrames.prototype, 'drained').mockImplementation(function (this: SocketFrames) {
      this.close(); return Promise.resolve()
    })
    try {
      await expect(client.observe(ids)).rejects.toMatchObject({ code: 'disconnected' })
      expect(drain).toHaveBeenCalled()
      expect(details).not.toHaveBeenCalled()
    } finally { drain.mockRestore(); details.mockRestore() }
  })
  it('receives each observed detail once on reconnect', async () => {
    const { stream, server, client } = await streamingHost()
    try {
      const reads = stream.reads
      await client.close()
      await client.connect()
      expect(stream.reads).toBe(reads + 1)
      expect(client.threadDetail('streaming')?.revision).toBe(1)
    } finally { await client.close(); await server.close() }
  })

  it('sends a thread whole once when a client starts observing it, and not again while it holds it (#700)', async () => {
    const { stream, server, session } = await streamingHost()
    const phone = await rawPeer(server.descriptor.port, session())
    const wholes = (threadId: string) => phone.messages.filter(item => item.event === 'detail' && item.threadId === threadId)
    try {
      await phone.call('hello', { op: 'hello', accepts: ['detail-delta'] })
      // Nobody observed this thread: the service publishes it whole as the phone starts observing it, and that is the only copy.
      await phone.call('observe-quiet', { op: 'observe', threadIds: ['quiet'] })
      expect(wholes('quiet')).toHaveLength(1)
      // Adding a thread sends only that thread, and one the phone already holds is not sent again.
      await phone.call('observe-both', { op: 'observe', threadIds: ['quiet', 'streaming'] })
      expect(wholes('quiet')).toHaveLength(1)
      expect(wholes('streaming')).toHaveLength(1)
      // Opening the same thread again sends nothing, and the read the phone makes when it holds no copy still answers whole.
      await phone.call('observe-again', { op: 'observe', threadIds: ['quiet', 'streaming'] })
      expect(phone.messages.filter(item => item.event === 'detail')).toHaveLength(2)
      expect(await phone.call('read', { op: 'detail', threadId: 'streaming' })).toMatchObject({ ok: true, result: stream.current })
      // A thread let go and observed again is sent whole again: nothing kept it current in between.
      await phone.call('observe-one', { op: 'observe', threadIds: ['streaming'] })
      await phone.call('observe-back', { op: 'observe', threadIds: ['streaming', 'quiet'] })
      expect(wholes('quiet')).toHaveLength(2)
      expect(wholes('streaming')).toHaveLength(1)
    } finally { phone.frames.close(); await server.close() }
  })

  it('does not send a thread whole a second time when the copy published as it was observed was still waiting to go (#700)', async () => {
    const { stream, server, session } = await streamingHost()
    const phone = await rawPeer(server.descriptor.port, session())
    const wholes = () => phone.messages.filter(item => item.event === 'detail' && item.threadId === 'quiet')
    try {
      await phone.call('hello', { op: 'hello', accepts: ['detail-delta'] })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      // The thread was published a moment ago, so what the service publishes as the phone observes it waits for the window to close.
      stream.emit(structuredClone(stream.quiet))
      await phone.call('observe', { op: 'observe', threadIds: ['quiet'] })
      expect(wholes()).toHaveLength(1)
      vi.advanceTimersByTime(AGENT_STATE_PUBLISH_INTERVAL_MS)
      // A delta published after the waiting copy goes out behind it, so its arrival shows the copy was not sent.
      stream.quiet = { threadId: 'quiet', revision: 2, messages: [message('Quiet now')] }
      stream.emit({ threadId: 'quiet', baseRevision: 1, revision: 2, messageDeltas: [{ id: 'reply', appendText: ' now' }], activityDeltas: [] })
      vi.advanceTimersByTime(AGENT_STATE_PUBLISH_INTERVAL_MS)
      vi.useRealTimers()
      await expect.poll(() => phone.messages.some(item => item.event === 'detail-delta' && item.threadId === 'quiet')).toBe(true)
      expect(wholes()).toHaveLength(1)
    } finally { vi.useRealTimers(); phone.frames.close(); await server.close() }
  })

  it('sends a thread whole once to a client that starts observing it while another client\'s whole copy is still waiting to go (#700)', async () => {
    // Every coalescing window stays open until the test closes it, from the first copy the desktop client is sent.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { stream, server, client, session } = await streamingHost()
    const phone = await rawPeer(server.descriptor.port, session())
    const wholes = () => phone.messages.filter(item => item.event === 'detail' && item.threadId === 'streaming')
    try {
      await phone.call('hello', { op: 'hello', accepts: ['detail-delta'] })
      // The desktop client already observes the thread, so observing it publishes nothing. The thread went out a moment
      // ago and was then rewritten, so its whole copy is waiting to go.
      stream.emit(structuredClone(stream.current))
      stream.current = { threadId: 'streaming', revision: 2, messages: [message('Rewritten')] }
      stream.emit(structuredClone(stream.current))
      await phone.call('observe', { op: 'observe', threadIds: ['streaming'] })
      expect(wholes()).toEqual([expect.objectContaining({ detail: stream.current })])
      vi.advanceTimersByTime(AGENT_STATE_PUBLISH_INTERVAL_MS)
      await expect.poll(() => client.threadDetail('streaming')?.revision).toBe(2)
      // A delta published after the waiting copy goes out behind it, so its arrival shows the copy was not sent again.
      stream.current = { threadId: 'streaming', revision: 3, messages: [message('Rewritten!')] }
      stream.emit(delta(2, 3, '!'))
      vi.advanceTimersByTime(AGENT_STATE_PUBLISH_INTERVAL_MS)
      vi.useRealTimers()
      await expect.poll(() => phone.messages.some(item => item.event === 'detail-delta' && item.threadId === 'streaming')).toBe(true)
      expect(wholes()).toHaveLength(1)
      await expect.poll(() => client.threadDetail('streaming')?.revision).toBe(3)
    } finally { vi.useRealTimers(); phone.frames.close(); await client.close(); await server.close() }
  })

  it('sends no client a visual, only its words, in a whole thread, a delta and a read (ADR-0056)', async () => {
    const { stream, server, client, session } = await streamingHost()
    const visual = { id: 'v1', title: 'How a send moves', kind: 'diagram', source: 'flowchart LR\n  A --> B' }
    const drawn = { id: 'visual:v1', role: 'assistant' as const, text: '**How a send moves**\n\nThe visual is in Sotto on your computer.', createdAt: '2026-09-23T00:00:01.000Z', visual }
    const phone = await rawPeer(server.descriptor.port, session())
    try {
      await phone.call('hello', { op: 'hello', accepts: ['detail-delta', 'activity-summaries'] })
      await phone.call('observe', { op: 'observe', threadIds: ['streaming'] })
      stream.current = { threadId: 'streaming', revision: 2, messages: [message('Hello'), drawn] }
      stream.emit({ threadId: 'streaming', baseRevision: 1, revision: 2, messageDeltas: [{ message: drawn }], activityDeltas: [] })
      await expect.poll(() => client.threadDetail('streaming')?.messages.length).toBe(2)
      expect(client.threadDetail('streaming')?.messages[1]).toEqual({ id: 'visual:v1', role: 'assistant', text: drawn.text, createdAt: drawn.createdAt })
      await expect.poll(() => phone.messages.some(item => item.event === 'detail-delta')).toBe(true)
      stream.current = { threadId: 'streaming', revision: 3, messages: [message('Hello'), drawn] }
      stream.emit(structuredClone(stream.current))
      await expect.poll(() => phone.messages.filter(item => item.event === 'detail').length).toBe(2)
      const read = await phone.call('read', { op: 'detail', threadId: 'streaming' })
      const wire = JSON.stringify([...phone.messages, read])
      expect(wire).toContain('The visual is in Sotto on your computer.')
      expect(wire).not.toContain('"visual":{')
      expect(wire).not.toContain('flowchart LR')
    } finally { phone.frames.close(); await client.close(); await server.close() }
  })

  it('sends a phone that accepts step-window the newest steps, keeps its window\'s top while the thread works, and moves it back on earlier-steps (ADR-0194)', async () => {
    const { stream, server, client, session } = await streamingHost()
    // Five turns of a question, a run of 90 steps and an answer: 450 steps, as a long picture thread holds in a few turns.
    const at = (second: number) => new Date(Date.UTC(2026, 10, 5, 12, 0, 0) + second * 1000).toISOString()
    const messages: AgentThreadDetail['messages'] = [], activities: AgentActivity[] = []
    let clock = 0
    for (let turn = 0; turn < 5; turn++) {
      messages.push({ id: `ask-${turn}`, role: 'user', text: 'Go on', createdAt: at(clock++) })
      for (let step = 0; step < 90; step++) activities.push(agentActivitySchema.parse({ id: `step-${turn}-${step}`, turnId: `ask-${turn}`, sequence: activities.length + 1, kind: 'command', status: 'completed', title: 'Ran', command: 'node shoot.js', startedAt: at(clock++) }))
      messages.push({ id: `answer-${turn}`, role: 'assistant', text: 'Done', createdAt: at(clock++) })
    }
    const steps = (detail: unknown) => (detail as AgentThreadDetail).activities?.length ?? 0
    const phone = await rawPeer(server.descriptor.port, session())
    try {
      stream.current = { threadId: 'streaming', revision: 2, messages, activities }
      stream.emit(structuredClone(stream.current))
      await expect.poll(() => client.threadDetail('streaming')?.revision).toBe(2)
      await phone.call('hello', { op: 'hello', accepts: ['detail-delta', 'activity-summaries', 'step-window'] })
      await phone.call('observe', { op: 'observe', threadIds: ['streaming'] })
      await expect.poll(() => phone.messages.some(item => item.event === 'detail' && (item.detail as AgentThreadDetail).revision === 2)).toBe(true)
      const opened = phone.messages.find(item => item.event === 'detail' && (item.detail as AgentThreadDetail).revision === 2)!.detail as AgentThreadDetail
      // The newest 200 steps reach seventy steps into turn 2's run, so the window starts at turn 2's question.
      expect(opened.messages[0]?.id).toBe('ask-2')
      expect(steps(opened)).toBe(200)
      expect(opened).toMatchObject({ earlierAvailable: true, earlierSteps: 250 })
      // The desktop still holds every step.
      expect(client.threadDetail('streaming')?.activities).toHaveLength(450)

      // The cap drops the oldest step for a new one: the phone is told of both, and holds nothing the removal takes.
      const fresh = agentActivitySchema.parse({ id: 'step-new', turnId: 'ask-4', sequence: 451, kind: 'command', status: 'running', title: 'Ran', command: 'node shoot.js', startedAt: at(clock++) })
      const old = { ...activities[1]!, status: 'failed' as const }
      stream.current = { threadId: 'streaming', revision: 3, messages, activities: [...activities.slice(1), fresh] }
      stream.emit({ threadId: 'streaming', baseRevision: 2, revision: 3, messageDeltas: [{ id: 'answer-0', appendText: '!' }], activityDeltas: [{ id: 'step-0-0', removed: true }, { record: old }, { record: fresh }] })
      await expect.poll(() => phone.messages.some(item => item.event === 'detail-delta')).toBe(true)
      const delta = phone.messages.find(item => item.event === 'detail-delta')!.delta as AgentThreadDetailDelta
      expect(delta.messageDeltas).toEqual([])
      expect(delta.activityDeltas.map(item => 'record' in item ? item.record.id : item.id)).toEqual(['step-0-0', 'step-new'])

      // A whole sent later starts where the phone's window started, so its page loses nothing at the top.
      stream.current = { ...stream.current, revision: 4 }
      stream.emit(structuredClone(stream.current))
      await expect.poll(() => phone.messages.some(item => item.event === 'detail' && (item.detail as AgentThreadDetail).revision === 4)).toBe(true)
      const later = phone.messages.find(item => item.event === 'detail' && (item.detail as AgentThreadDetail).revision === 4)!.detail as AgentThreadDetail
      expect(later.messages[0]?.id).toBe('ask-2')
      expect(steps(later)).toBe(201)

      // Show earlier messages: 200 more than the 201 the phone holds reach fifty into turn 0's run, at the revision it holds.
      const wider = (await phone.call('earlier', { op: 'earlier-steps', threadId: 'streaming' }) as { result: AgentThreadDetail }).result
      expect(wider.revision).toBe(4)
      expect(wider.messages[0]?.id).toBe('ask-0')
      expect(steps(wider)).toBe(401)
      expect(wider).toMatchObject({ earlierAvailable: true, earlierSteps: 49 })
      // A read from there sends the same window.
      expect(steps((await phone.call('read', { op: 'detail', threadId: 'streaming' }) as { result: AgentThreadDetail }).result)).toBe(401)
      // Once more, and the window reaches the thread's top: it is sent whole, with nothing above it.
      const top = (await phone.call('earlier-again', { op: 'earlier-steps', threadId: 'streaming' }) as { result: AgentThreadDetail }).result
      expect(steps(top)).toBe(450)
      expect(top.earlierAvailable).toBeUndefined()
      expect(top.earlierSteps).toBeUndefined()
    } finally { phone.frames.close(); await client.close(); await server.close() }
  })

  it('widens the thread\'s own window when a phone\'s step window already reaches its top (ADR-0194)', async () => {
    const { stream, server, client, session } = await streamingHost()
    const at = (second: number) => new Date(Date.UTC(2026, 10, 5, 12, 0, 0) + second * 1000).toISOString()
    const turn = (index: number, steps: number, from: number): { messages: AgentThreadDetail['messages']; activities: AgentActivity[] } => ({
      messages: [{ id: `ask-${index}`, role: 'user', text: 'Go on', createdAt: at(from) }, { id: `answer-${index}`, role: 'assistant', text: 'Done', createdAt: at(from + steps + 1) }],
      activities: Array.from({ length: steps }, (_, step) => agentActivitySchema.parse({ id: `step-${index}-${step}`, turnId: `ask-${index}`, sequence: from + step + 1, kind: 'command', status: 'completed', title: 'Ran', startedAt: at(from + step + 1) })) })
    const older = turn(0, 300, 0), newer = turn(1, 50, 400)
    const phone = await rawPeer(server.descriptor.port, session())
    try {
      stream.current = { threadId: 'streaming', revision: 2, messages: newer.messages, activities: newer.activities, earlierAvailable: true }
      stream.earlier = { threadId: 'streaming', revision: 3, messages: [...older.messages, ...newer.messages], activities: [...older.activities, ...newer.activities] }
      stream.emit(structuredClone(stream.current))
      await expect.poll(() => client.threadDetail('streaming')?.revision).toBe(2)
      await phone.call('hello', { op: 'hello', accepts: ['detail-delta', 'activity-summaries', 'step-window'] })
      await phone.call('observe', { op: 'observe', threadIds: ['streaming'] })
      await expect.poll(() => phone.messages.some(item => item.event === 'detail')).toBe(true)
      // Fifty steps, all the window holds: the phone has them all, and the store has more.
      expect(phone.messages.find(item => item.event === 'detail')!.detail).toMatchObject({ earlierAvailable: true })
      expect(stream.widened).toBe(0)
      const read = (await phone.call('earlier', { op: 'earlier-steps', threadId: 'streaming' }) as { result: AgentThreadDetail }).result
      expect(stream.widened).toBe(1)
      // The widened thread is cut 250 steps back, inside turn 0's run, so the window starts at turn 0's question.
      expect(read.messages[0]?.id).toBe('ask-0')
      expect(read.activities).toHaveLength(250)
      expect(read).toMatchObject({ earlierAvailable: true, earlierSteps: 100 })
    } finally { phone.frames.close(); await client.close(); await server.close() }
  })

  it('cuts a phone\'s window once a thread\'s steps arrive after its messages, and counts the steps deltas brought (ADR-0194)', async () => {
    const { stream, server, client, session } = await streamingHost()
    const at = (second: number) => new Date(Date.UTC(2026, 10, 5, 12, 0, 0) + second * 1000).toISOString()
    const messages: AgentThreadDetail['messages'] = [{ id: 'ask', role: 'user', text: 'Go on', createdAt: at(0) }]
    const step = (index: number) => agentActivitySchema.parse({ id: `step-${index}`, turnId: 'ask', sequence: index + 1, kind: 'command', status: 'completed', title: 'Ran', startedAt: at(index + 1) })
    const phone = await rawPeer(server.descriptor.port, session())
    const wholes = (revision: number) => phone.messages.filter(item => item.event === 'detail' && (item.detail as AgentThreadDetail).revision === revision).map(item => item.detail as AgentThreadDetail)
    try {
      // A stored thread is published with its messages first, its steps a moment later.
      stream.current = { threadId: 'streaming', revision: 2, messages }
      stream.emit(structuredClone(stream.current))
      await expect.poll(() => client.threadDetail('streaming')?.revision).toBe(2)
      await phone.call('hello', { op: 'hello', accepts: ['detail-delta', 'activity-summaries', 'step-window'] })
      await phone.call('observe', { op: 'observe', threadIds: ['streaming'] })
      await expect.poll(() => wholes(2).length).toBe(1)
      stream.current = { threadId: 'streaming', revision: 3, messages, activities: Array.from({ length: 450 }, (_, index) => step(index)) }
      stream.emit(structuredClone(stream.current))
      await expect.poll(() => wholes(3).length).toBe(1)
      expect(wholes(3)[0]!.activities).toHaveLength(200)

      // Three hundred more stream in as deltas; the next press counts the 500 the phone holds, not the 200 it was cut to.
      let revision = 3
      for (let index = 450; index < 750; index++) {
        stream.current = { ...stream.current, revision: revision + 1, activities: [...stream.current.activities!, step(index)] }
        stream.emit({ threadId: 'streaming', baseRevision: revision, revision: ++revision, messageDeltas: [], activityDeltas: [{ record: step(index) }] })
      }
      await expect.poll(() => phone.messages.filter(item => item.event === 'detail-delta').length).toBeGreaterThan(0)
      await expect.poll(() => client.threadDetail('streaming')?.revision).toBe(revision)
      await new Promise(resolve => setTimeout(resolve, AGENT_STATE_PUBLISH_INTERVAL_MS * 3))
      const wider = (await phone.call('earlier', { op: 'earlier-steps', threadId: 'streaming' }) as { result: AgentThreadDetail }).result
      expect(wider.activities).toHaveLength(700)
      expect(wider.earlierSteps).toBe(50)
    } finally { phone.frames.close(); await client.close(); await server.close() }
  })

  it('widens a thread of short turns as often as it takes to add 200 steps (ADR-0194)', async () => {
    const { stream, server, client, session } = await streamingHost()
    const at = (second: number) => new Date(Date.UTC(2026, 10, 5, 12, 0, 0) + second * 1000).toISOString()
    // 600 turns of a question and one step; the thread's window holds the newest 300 and widens by 20 turns.
    const turns = Array.from({ length: 600 }, (_, turn) => ({ message: { id: `ask-${turn}`, role: 'user' as const, text: 'Go on', createdAt: at(turn * 2) },
      step: agentActivitySchema.parse({ id: `step-${turn}`, turnId: `ask-${turn}`, sequence: turn + 1, kind: 'command', status: 'completed', title: 'Ran', startedAt: at(turn * 2 + 1) }) }))
    let from = 300
    const windowOf = (revision: number): AgentThreadDetail => ({ threadId: 'streaming', revision, messages: turns.slice(from).map(turn => turn.message),
      activities: turns.slice(from).map(turn => turn.step), ...(from > 0 ? { earlierAvailable: true } : {}) })
    const phone = await rawPeer(server.descriptor.port, session())
    try {
      stream.current = windowOf(2)
      stream.emit(structuredClone(stream.current))
      await expect.poll(() => client.threadDetail('streaming')?.revision).toBe(2)
      await phone.call('hello', { op: 'hello', accepts: ['detail-delta', 'activity-summaries', 'step-window'] })
      await phone.call('observe', { op: 'observe', threadIds: ['streaming'] })
      await expect.poll(() => phone.messages.some(item => item.event === 'detail')).toBe(true)
      expect((phone.messages.find(item => item.event === 'detail')!.detail as AgentThreadDetail).activities).toHaveLength(200)
      let revision = 2
      Object.defineProperty(stream, 'earlier', { configurable: true, get: () => { from = Math.max(0, from - 20); return windowOf(++revision) } })
      // 200 held and 100 more in the window: the press widens five times, twenty turns each, to reach 400.
      const wider = (await phone.call('earlier', { op: 'earlier-steps', threadId: 'streaming' }) as { result: AgentThreadDetail }).result
      expect(stream.widened).toBe(5)
      expect(wider.activities).toHaveLength(400)
    } finally { phone.frames.close(); await client.close(); await server.close() }
  })

  it('pushes what changed as a delta the client applies and passes on, and the whole thread to a client that never asked for deltas', async () => {
    const { stream, server, client, updates, session } = await streamingHost()
    try {
      const reads = stream.reads
      stream.current = { threadId: 'streaming', revision: 2, messages: [message('Hello, world')] }
      stream.emit(delta(1, 2, ', world'))
      await expect.poll(() => client.threadDetail('streaming')?.messages[0]?.text).toBe('Hello, world')
      expect(client.threadDetail('streaming')?.revision).toBe(2)
      // The window gets the same delta to apply to the revision it holds, and the host read no whole thread.
      expect(updates.at(-1)).toEqual(delta(1, 2, ', world'))
      expect(stream.reads).toBe(reads)

      // A client from before the freeze says nothing about deltas in its hello, and keeps getting whole threads.
      const legacy = await rawPeer(server.descriptor.port, session())
      try {
        // This detail-only service has no native Check implementation, so it must not advertise answer-check.
        expect(await legacy.call('hello', { op: 'hello', afterSeq: 0 })).toMatchObject({ ok: true, result: { sottoVersion: packageVersion, features: ['client-liveness', 'message-aliases', 'detail-delta', 'git-refs', 'git-changed-files', 'git-pull-request', 'git-pull-request-list', 'attachment-staging', 'host-folders', 'activity-summaries', 'model-catalog-revision', 'thread-files', 'thread-changes', 'subagents', 'answer-receipts', 'background-refresh', 'provider-opencode', 'activity-bodies', 'provider-cursor', 'changed-thread-records', 'reply-thread-records', 'provider-mode-lists', 'settled-threads-on-request', 'usable-models', 'command-changed-thread-records', 'step-window', 'provider-deepseek', 'provider-hermes', 'provider-antigravity', 'project-git-init', 'kept-parts', 'detail-read-held', 'settle-worktree-cleanup'] } })
        await legacy.call('observe', { op: 'observe', threadIds: ['streaming'] })
        stream.current = { threadId: 'streaming', revision: 3, messages: [message('Hello, world!')] }
        stream.emit(delta(2, 3, '!'))
        await expect.poll(() => client.threadDetail('streaming')?.revision).toBe(3)
        await expect.poll(() => legacy.messages.some(item => item.event === 'detail' && (item.detail as AgentThreadDetail).revision === 3)).toBe(true)
        expect(legacy.messages.some(item => item.event === 'detail-delta')).toBe(false)
        expect(updates.at(-1)).toEqual(delta(2, 3, '!'))
      } finally { legacy.frames.close() }
    } finally { await client.close(); await server.close() }
  })

  it('sends activity summaries to a client that accepts them, in every detail, delta and detail answer, and whole records to one that does not (#701)', async () => {
    const at = '2026-09-23T00:00:00.000Z'
    const running: AgentActivity = { id: 'build', turnId: 'turn', sequence: 1, kind: 'command', status: 'running', title: 'Run the build',
      command: 'npm run build', cwd: '/synthetic/project', output: 'compiled '.repeat(2_000), startedAt: at, timingSource: 'observed' }
    const activities: AgentActivity[] = [
      { id: 'turn', turnId: 'turn', sequence: 0, kind: 'turn', status: 'running', title: 'Turn', startedAt: at },
      running,
      { id: 'edit', turnId: 'turn', sequence: 2, kind: 'file-change', status: 'completed', title: 'Edited two files', afterMessageId: 'reply',
        changes: [{ path: 'src/a.ts', kind: 'update', diff: '+a\n'.repeat(500) }, { path: 'src/b.ts', kind: 'add', diff: '+b\n'.repeat(500) }], durationMs: 40 },
      { id: 'think', turnId: 'turn', sequence: 3, kind: 'reasoning', status: 'completed', title: 'Thinking', text: 'considered '.repeat(500) },
      { id: 'plan', turnId: 'turn', sequence: 4, kind: 'plan', status: 'completed', title: 'Plan', steps: [{ text: 'Build it', status: 'running' }] },
      { id: 'agents', turnId: 'turn', sequence: 5, kind: 'subagent', status: 'failed', title: 'Reviewers', error: 'One reviewer stopped.', parentId: 'turn',
        agents: [{ id: 'reviewer', status: 'failed', message: 'review notes '.repeat(200), prompt: 'Review the change' }], context: { before: 1000, after: 400 } },
      { id: 'test', turnId: 'turn', sequence: 6, kind: 'command', status: 'failed', title: 'Run the tests', command: 'npm test', output: 'FAIL '.repeat(1_000),
        error: 'Exit 1', exitCode: 1, durationMs: 1234.5, startedAt: at, completedAt: at },
    ]
    /** What a summary row reads, and nothing else. */
    const summary = (record: AgentActivity) => {
      const kept: Record<string, unknown> = { id: record.id, turnId: record.turnId, sequence: record.sequence, kind: record.kind, status: record.status, title: record.title }
      for (const key of ['command', 'exitCode', 'durationMs', 'startedAt'] as const) if (record[key] !== undefined) kept[key] = record[key]
      if (record.changes) kept.changes = record.changes.map(change => ({ path: change.path, kind: change.kind }))
      return kept
    }
    /** Fields a summary row never reads, checked on the activity alone: a message has text of its own. */
    const bodies = ['text', 'output', 'error', 'cwd', 'diff', 'steps', 'agents', 'context', 'completedAt', 'timingSource', 'parentId', 'afterMessageId']
    const carriesNoBodies = (value: unknown) => { for (const key of bodies) expect(JSON.stringify(value)).not.toContain(`"${key}":`) }
    const { stream, server, client, session } = await streamingHost()
    const summaries = await rawPeer(server.descriptor.port, session())
    const wholePeer = await rawPeer(server.descriptor.port, session())
    // A client may take summaries without deltas: it is sent each change as a whole detail of summaries.
    const summariesNoDeltas = await rawPeer(server.descriptor.port, session())
    const peers = [summaries, wholePeer, summariesNoDeltas]
    try {
      stream.current = { threadId: 'streaming', revision: 2, messages: [message('Hello')], activities }
      await summaries.call('hello', { op: 'hello', accepts: ['detail-delta', 'activity-summaries'] })
      await wholePeer.call('hello', { op: 'hello', accepts: ['detail-delta'] })
      await summariesNoDeltas.call('hello', { op: 'hello', accepts: ['activity-summaries'] })
      for (const peer of peers) await peer.call('observe', { op: 'observe', threadIds: ['streaming'] })
      const detailPush = (peer: typeof summaries, revision: number) => peer.messages.find(item => item.event === 'detail' && (item.detail as AgentThreadDetail).revision === revision)
      const summarised = (detail: AgentThreadDetail) => ({ ...detail, activities: detail.activities!.map(summary) })
      // The detail each observer is sent on observing.
      for (const peer of [summaries, summariesNoDeltas]) {
        const pushed = detailPush(peer, 2)!
        expect(hostPushSchema.parse(pushed)).toEqual(pushed)
        expect(pushed.detail).toEqual(summarised(stream.current))
        carriesNoBodies((pushed.detail as AgentThreadDetail).activities)
        for (const record of (pushed.detail as AgentThreadDetail).activities!) expect(agentActivitySchema.parse(record)).toEqual(record)
      }
      expect(detailPush(wholePeer, 2)!.detail).toEqual(stream.current)

      // The running command's output grew and the plan went. The record goes as its summary to the client that accepts
      // summaries and whole to the one that does not; the revisions are the same, so both apply it.
      const grown: AgentActivity = { ...running, output: running.output + 'linked '.repeat(1_000) }
      stream.current = { ...stream.current, revision: 3, activities: activities.filter(record => record.id !== 'plan').map(record => record.id === 'build' ? grown : record) }
      stream.emit({ threadId: 'streaming', baseRevision: 2, revision: 3, messageDeltas: [], activityDeltas: [{ record: grown }, { id: 'plan', removed: true }] })
      const deltaPush = (peer: typeof summaries) => peer.messages.find(item => item.event === 'detail-delta' && (item.delta as AgentThreadDetailDelta).revision === 3)
      await expect.poll(() => deltaPush(summaries)).toBeTruthy()
      await expect.poll(() => deltaPush(wholePeer)).toBeTruthy()
      expect(hostPushSchema.parse(deltaPush(summaries))).toEqual(deltaPush(summaries))
      expect(deltaPush(summaries)!.delta).toEqual({ threadId: 'streaming', baseRevision: 2, revision: 3, messageDeltas: [], activityDeltas: [{ record: summary(grown) }, { id: 'plan', removed: true }] })
      carriesNoBodies((deltaPush(summaries)!.delta as AgentThreadDetailDelta).activityDeltas)
      expect(deltaPush(wholePeer)!.delta).toEqual({ threadId: 'streaming', baseRevision: 2, revision: 3, messageDeltas: [], activityDeltas: [{ record: grown }, { id: 'plan', removed: true }] })
      await expect.poll(() => detailPush(summariesNoDeltas, 3)).toBeTruthy()
      expect(detailPush(summariesNoDeltas, 3)!.detail).toEqual(summarised(stream.current))
      // The desktop's own client never asks for summaries: it keeps every record with its bodies cut (ADR-0025, October 18
      // amendment), and fetches one whole when its row opens.
      await expect.poll(() => client.threadDetail('streaming')?.revision).toBe(3)
      expect(client.threadDetail('streaming')).toEqual(cutDetail(stream.current))
      expect(await client.activityBody('streaming', 'build')).toEqual(grown)

      // A whole detail the service publishes, and the detail a client reads, follow the same rule.
      stream.current = { ...stream.current, revision: 4 }
      stream.emit(stream.current)
      await expect.poll(() => detailPush(summaries, 4)).toBeTruthy()
      await expect.poll(() => detailPush(wholePeer, 4)).toBeTruthy()
      expect(detailPush(summaries, 4)!.detail).toEqual(summarised(stream.current))
      expect(detailPush(wholePeer, 4)!.detail).toEqual(stream.current)
      expect((await summaries.call('read', { op: 'detail', threadId: 'streaming' })).result).toEqual(summarised(stream.current))
      expect((await wholePeer.call('read', { op: 'detail', threadId: 'streaming' })).result).toEqual(stream.current)
      expect(await client.readThreadDetail('streaming')).toEqual(cutDetail(stream.current))
    } finally { for (const peer of peers) peer.frames.close(); await client.close(); await server.close() }
  })

  it('delivers saved long messages in whole details and replacement deltas and reopens without disconnecting', async () => {
    const { stream, server, client, connected, pushErrors } = await streamingHost()
    const store = new ThreadStore(join(fixture.root, 'long-replies.sqlite'))
    store.open()
    const text = 'a'.repeat(200_001)
    const replacement = 'b'.repeat(300_001)
    const save = (kind: 'message-added' | 'message-replaced', text: string) => {
      store.appendMany('streaming', [
        { kind, at: message('').createdAt, message: message(text.slice(0, 100_000)) },
        ...Array.from({ length: Math.ceil(text.length / 100_000) - 1 }, (_, index) => ({
          kind: 'message-text-appended' as const, at: message('').createdAt, messageId: 'reply', appendText: text.slice((index + 1) * 100_000, (index + 2) * 100_000),
        })),
      ])
    }
    try {
      save('message-added', text)
      stream.current = { threadId: 'streaming', revision: 2, messages: store.readMessages('streaming').messages }
      stream.emit(stream.current)
      await expect.poll(() => client.threadDetail('streaming')?.messages[0]?.text).toBe(text)
      save('message-replaced', replacement)
      stream.current = { threadId: 'streaming', revision: 3, messages: store.readMessages('streaming').messages }
      stream.emit({ threadId: 'streaming', baseRevision: 2, revision: 3, messageDeltas: [{ message: stream.current.messages[0]! }], activityDeltas: [] })
      await expect.poll(() => client.threadDetail('streaming')?.messages[0]?.text).toBe(replacement)
      expect(connected()).toBe(true)
      expect(pushErrors).toEqual([])
      const suffix = 'c'.repeat(150_001)
      stream.current = { ...stream.current, revision: 4, messages: [message(replacement + suffix)] }
      stream.emit(delta(3, 4, suffix))
      await expect.poll(() => client.threadDetail('streaming')?.messages[0]?.text).toBe(replacement + suffix)
      expect(connected()).toBe(true)
      store.close()
      store.open()
      store.rebuild()
      stream.current = { ...stream.current, messages: store.readMessages('streaming').messages }
      await client.close()
      await client.connect()
      await client.observe(['streaming'])
      expect((await client.readThreadDetail('streaming'))?.messages[0]?.text).toBe(replacement)
      expect(connected()).toBe(true)
      expect(pushErrors).toEqual([])
    } finally { store.close(); await client.close(); await server.close() }
  })

  it('holds a thread\'s updates for a client that stops reading and sends them folded once it drains, instead of every delta or a closed socket (#1089)', async () => {
    const { stream, server, client, session } = await streamingHost()
    // Sixteen command records of 60 KB, each round growing every one of them: about a megabyte a delta, as a busy
    // thread's running commands are. Forty such deltas queued for a client that has stopped reading would pass the
    // socket's hard cap of twice the frame limit, and the host would close it. From halfway, each round also removes the
    // oldest record and adds one, as a thread past its record limit does, so most deltas carry a removal.
    const rounds = 40, outputBytes = 60 * 1024, sliding = 21
    const firstAt = (round: number): number => Math.max(0, round - sliding + 1)
    const recordsAt = (round: number): AgentActivity[] => Array.from({ length: 16 }, (_, offset) => firstAt(round) + offset).map(index => ({ id: 'command-' + index, turnId: 'turn', sequence: index + 1,
      kind: 'command', status: 'running', title: 'Run step ' + index, command: 'step ' + index, output: String(round).padStart(4, '0') + 'x'.repeat(outputBytes) }))
    stream.current = { threadId: 'streaming', revision: 1, messages: [message('Hello')], activities: [] }
    const slow = await rawPeer(server.descriptor.port, session()), steady = await rawPeer(server.descriptor.port, session())
    // A client from before the freeze takes whole details only.
    const legacy = await rawPeer(server.descriptor.port, session())
    const deltasOf = (peer: typeof slow) => peer.messages.filter(item => item.event === 'detail-delta').map(item => item.delta as AgentThreadDetailDelta)
    const wholesOf = (peer: typeof slow) => peer.messages.filter(item => item.event === 'detail').map(item => item.detail as AgentThreadDetail)
    try {
      for (const peer of [slow, steady, legacy]) {
        await peer.call('hello', { op: 'hello', ...peer === legacy ? {} : { accepts: ['detail-delta'] } })
        await peer.call('observe', { op: 'observe', threadIds: ['streaming'] })
      }
      const opened = wholesOf(slow)[0]!
      expect(opened.revision).toBe(1)
      slow.stream.pause(); legacy.stream.pause()
      for (let round = 1; round <= rounds; round++) {
        const activityDeltas: AgentThreadDetailDelta['activityDeltas'] = [...round >= sliding ? [{ id: 'command-' + firstAt(round - 1), removed: true as const }] : [], ...recordsAt(round).map(record => ({ record }))]
        stream.current = { ...stream.current, revision: round + 1, activities: recordsAt(round) }
        stream.emit({ threadId: 'streaming', baseRevision: round, revision: round + 1, messageDeltas: [], activityDeltas })
        // A client that keeps reading is sent every round's delta, so the host has run this publish for every peer.
        await expect.poll(() => deltasOf(steady).some(delta => delta.revision === round + 1)).toBe(true)
      }
      expect(deltasOf(steady)).toHaveLength(rounds)
      slow.stream.resume(); legacy.stream.resume()
      // Still connected, and once it reads again it is sent what changed while it was behind.
      await expect.poll(() => deltasOf(slow).at(-1)?.revision, { timeout: 30_000 }).toBe(rounds + 1)
      expect(slow.frames.isClosed).toBe(false)
      const received = deltasOf(slow)
      // What was already on its way when it stopped, then the rest folded into one, removals and all: not one a round.
      expect(received.length).toBeLessThan(rounds / 4)
      expect(received.at(-1)!.activityDeltas.filter(item => 'removed' in item).length).toBeGreaterThan(1)
      // Each follows the revision the one before it brought, so the client applies them all and holds the newest.
      let held: AgentThreadDetail | null = opened
      for (const delta of received) { expect(delta.baseRevision).toBe(held!.revision); held = applyAgentThreadDetailDelta(held!, delta) }
      expect(held).toEqual(stream.current)
      expect(wholesOf(slow)).toHaveLength(1)
      expect(await slow.call('still-open', { op: 'receipt', commandId: 'none' })).toMatchObject({ ok: true, result: { status: 'unknown' } })
      // The older client is sent the newest whole once, rather than a whole a round, and holds what the host does.
      await expect.poll(() => wholesOf(legacy).at(-1)?.revision, { timeout: 30_000 }).toBe(rounds + 1)
      expect(legacy.frames.isClosed).toBe(false)
      expect(wholesOf(legacy).length).toBeLessThan(rounds / 4)
      expect(wholesOf(legacy).at(-1)).toEqual(stream.current)
      expect(deltasOf(legacy)).toEqual([])
    } finally { slow.frames.close(); steady.frames.close(); legacy.frames.close(); await client.close(); await server.close() }
  })

  it('sends a thread opened while the client is behind as it stands once it drains, with the changes made while it waited (#1089)', async () => {
    const { stream, server, client, session } = await streamingHost()
    const slowSession = session()
    const slow = await rawPeer(server.descriptor.port, slowSession), steady = await rawPeer(server.descriptor.port, session())
    // Whether the service has published the quiet thread whole, which it does as the slow client starts observing it.
    let quietPublished = false
    const emit = stream.emit
    stream.emit = update => { if (update.threadId === 'quiet' && !('messageDeltas' in update)) quietPublished = true; emit(update) }
    try {
      for (const peer of [slow, steady]) {
        await peer.call('hello', { op: 'hello', accepts: ['detail-delta'] })
        await peer.call('observe', { op: 'observe', threadIds: ['streaming'] })
      }
      // The slow client stops reading, and a streaming thread's output backs its socket up.
      slow.stream.pause()
      for (let round = 1; round <= 3; round++) {
        stream.current = { threadId: 'streaming', revision: round + 1, messages: [message('Hello' + 'x'.repeat(round * 4 * 1024 * 1024))] }
        stream.emit(delta(round, round + 1, 'x'.repeat(4 * 1024 * 1024)))
        await expect.poll(() => steady.messages.some(item => item.event === 'detail-delta' && (item.delta as AgentThreadDetailDelta).revision === round + 1)).toBe(true)
      }
      // It opens the quiet thread while behind. The thread's first whole is held for it, and the thread changes after.
      slow.frames.send({ v: 1, id: 'open-quiet', session: slowSession, op: 'observe', threadIds: ['streaming', 'quiet'] })
      await expect.poll(() => quietPublished).toBe(true)
      stream.quiet = { threadId: 'quiet', revision: 2, messages: [message('Quiet, then more')] }
      stream.emit({ threadId: 'quiet', baseRevision: 1, revision: 2, messageDeltas: [{ id: 'reply', appendText: ', then more' }], activityDeltas: [] })
      // Past the publish window, so the change has reached the listener while the client is still behind.
      await new Promise(resolve => setTimeout(resolve, AGENT_STATE_PUBLISH_INTERVAL_MS * 4))
      slow.stream.resume()
      await expect.poll(() => slow.messages.some(item => item.id === 'open-quiet'), { timeout: 30_000 }).toBe(true)
      // Nothing more is published for the quiet thread, so what it holds now is all it would ever be sent.
      await expect.poll(() => {
        let held: AgentThreadDetail | null = null
        for (const item of slow.messages) {
          if (item.threadId !== 'quiet') continue
          if (item.event === 'detail') held = item.detail as AgentThreadDetail
          if (item.event === 'detail-delta' && held) held = applyAgentThreadDetailDelta(held, item.delta as AgentThreadDetailDelta) ?? held
        }
        return held
      }, { timeout: 10_000 }).toEqual(stream.quiet)
      expect(slow.frames.isClosed).toBe(false)
    } finally { slow.frames.close(); steady.frames.close(); await client.close(); await server.close() }
  })

  it('sends a client that read a thread whole while behind no held delta from before that read (#1089)', async () => {
    const { stream, server, client, session } = await streamingHost()
    const slowSession = session()
    const slow = await rawPeer(server.descriptor.port, slowSession), steady = await rawPeer(server.descriptor.port, session())
    let round = 0
    const grow = async (bytes: number): Promise<void> => {
      round++
      stream.current = { threadId: 'streaming', revision: round + 1, messages: [message(stream.current.messages[0]!.text + 'x'.repeat(bytes))] }
      stream.emit(delta(round, round + 1, 'x'.repeat(bytes)))
      await expect.poll(() => steady.messages.some(item => item.event === 'detail-delta' && (item.delta as AgentThreadDetailDelta).revision === round + 1)).toBe(true)
    }
    try {
      for (const peer of [slow, steady]) {
        await peer.call('hello', { op: 'hello', accepts: ['detail-delta'] })
        await peer.call('observe', { op: 'observe', threadIds: ['streaming'] })
      }
      // The slow client stops reading and falls behind, with a delta held for it.
      slow.stream.pause()
      for (let index = 0; index < 3; index++) await grow(4 * 1024 * 1024)
      await grow(16)
      // It reads the thread whole while behind; the answer goes behind what is already in its socket, not behind what is
      // held. Then the thread changes again.
      const reads = stream.reads
      slow.frames.send({ v: 1, id: 'read', session: slowSession, op: 'detail', threadId: 'streaming' })
      await expect.poll(() => stream.reads).toBeGreaterThan(reads)
      await grow(16)
      await new Promise(resolve => setTimeout(resolve, AGENT_STATE_PUBLISH_INTERVAL_MS * 4))
      slow.stream.resume()
      await expect.poll(() => slow.messages.some(item => item.event === 'detail' && (item.detail as AgentThreadDetail).revision === round + 1)
        || slow.messages.some(item => item.event === 'detail-delta' && (item.delta as AgentThreadDetailDelta).revision === round + 1), { timeout: 30_000 }).toBe(true)
      // Read in order as the client does, every delta starts from what it holds, so it never has to read the thread again.
      let held: AgentThreadDetail | null = null
      for (const item of slow.messages) {
        if (item.event === 'detail') held = item.detail as AgentThreadDetail
        else if (item.id === 'read') held = (item as { result: AgentThreadDetail }).result
        else if (item.event === 'detail-delta') {
          const next = item.delta as AgentThreadDetailDelta
          if (next.revision <= held!.revision) continue
          expect(next.baseRevision).toBe(held!.revision)
          held = applyAgentThreadDetailDelta(held!, next)
        }
      }
      expect(held).toEqual(stream.current)
    } finally { slow.frames.close(); steady.frames.close(); await client.close(); await server.close() }
  })

  it('reads the whole thread once when a delta does not follow the revision the client holds', async () => {
    const { stream, server, client, updates } = await streamingHost()
    try {
      const reads = stream.reads
      // The client holds revision 1 and never saw 1 to 3: neither delta applies, and one read catches it up.
      stream.current = { threadId: 'streaming', revision: 5, messages: [message('Hello, world, again')] }
      stream.emit(delta(3, 4, ', world'))
      stream.emit(delta(4, 5, ', again'))
      await expect.poll(() => client.threadDetail('streaming')?.revision).toBe(5)
      expect(client.threadDetail('streaming')?.messages[0]?.text).toBe('Hello, world, again')
      await client.receipt('settled')
      expect(stream.reads).toBe(reads + 1)
      // What the window is given is the whole thread it can hold, not a delta it cannot follow either.
      expect(updates.at(-1)).toEqual(stream.current)
    } finally { await client.close(); await server.close() }
  })

  it('sends a thread whole, not a delta that starts before it, when a change waiting out its window began before the whole an observe sent (#2700)', async () => {
    // Every coalescing window stays open until the test closes it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { stream, server, client, session } = await streamingHost()
    const phoneSession = session()
    const phone = await rawPeer(server.descriptor.port, phoneSession)
    // Answered without polling: a poll moves fake timers on, which would close the window this test holds open.
    const answered = async (id: string): Promise<void> => { while (!phone.messages.some(item => item.id === id)) await new Promise(resolve => setImmediate(resolve)) }
    const step = (revision: number, text: string): void => {
      stream.current = { threadId: 'streaming', revision, messages: [message(stream.current.messages[0]!.text + text)] }
      stream.emit(delta(revision - 1, revision, text))
    }
    try {
      await phone.call('hello', { op: 'hello', accepts: ['detail-delta'] })
      // The thread changes while the desktop observes it: 1 to 2 goes at once and opens its window, and 2 to 3 waits it out.
      step(2, ', one')
      step(3, ', two')
      // The phone starts observing it then, and is sent it whole at 3. The next change joins the one waiting: 2 to 4.
      phone.frames.send({ v: 1, id: 'observe', session: phoneSession, op: 'observe', threadIds: ['streaming'] })
      await answered('observe')
      step(4, ', three')
      vi.advanceTimersByTime(AGENT_STATE_PUBLISH_INTERVAL_MS)
      step(5, ', four')
      vi.advanceTimersByTime(AGENT_STATE_PUBLISH_INTERVAL_MS)
      vi.advanceTimersByTime(AGENT_STATE_PUBLISH_INTERVAL_MS)
      vi.useRealTimers()
      await expect.poll(() => client.threadDetail('streaming')?.revision).toBe(5)
      await phone.call('settled', { op: 'receipt', commandId: 'settled' })
      // Read in order as the phone does: every delta starts from the revision it holds, and it ends holding the thread.
      let held: AgentThreadDetail | null = null
      const unfollowed: string[] = []
      for (const item of phone.messages) {
        if (item.event === 'detail' && item.threadId === 'streaming') held = item.detail as AgentThreadDetail
        else if (item.event === 'detail-delta' && item.threadId === 'streaming') {
          const next = item.delta as AgentThreadDetailDelta
          const applied: AgentThreadDetail | null = held && applyAgentThreadDetailDelta(held, next)
          if (!applied) unfollowed.push(`${next.baseRevision} to ${next.revision} while holding ${String(held?.revision)}`)
          held = applied ?? held
        }
      }
      expect(unfollowed).toEqual([])
      expect(held).toEqual(stream.current)
    } finally { vi.useRealTimers(); phone.frames.close(); await client.close(); await server.close() }
  })

  it('does not send a client a whole detail again at the revision it holds (#2699)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let server: Awaited<ReturnType<typeof streamingHost>>['server'] | undefined
    let phone: Awaited<ReturnType<typeof rawPeer>> | undefined
    try {
      const started = await streamingHost()
      server = started.server
      phone = await rawPeer(server.descriptor.port, started.session())
      const wholes = () => phone!.messages.filter(item => item.event === 'detail' && item.threadId === 'streaming')
      await phone.call('hello', { op: 'hello', accepts: ['detail-delta'] })
      await phone.call('observe', { op: 'observe', threadIds: ['streaming'] })
      expect(wholes()).toHaveLength(1)
      // Close streamingHost()'s initial observe coalescing window so the same-revision whole and delta below do not merge inside it.
      vi.advanceTimersByTime(AGENT_STATE_PUBLISH_INTERVAL_MS)
      // The service publishes the thread whole at the revision the phone holds, and then a change: only the change goes.
      started.stream.emit(structuredClone(started.stream.current))
      started.stream.current = { threadId: 'streaming', revision: 2, messages: [message('Hello, world')] }
      started.stream.emit(delta(1, 2, ', world'))
      vi.advanceTimersByTime(AGENT_STATE_PUBLISH_INTERVAL_MS)
      vi.useRealTimers()
      await expect.poll(() => phone!.messages.some(item => item.event === 'detail-delta' && item.threadId === 'streaming')).toBe(true)
      expect(wholes()).toHaveLength(1)
    } finally { vi.useRealTimers(); phone?.frames.close(); await server?.close() }
  })

  it('finishes a reconnect with an observed thread too large to send, reporting the thread instead of failing the connection', async () => {
    const { stream, server, client, pushErrors, connected } = await streamingHost()
    try {
      stream.current = { threadId: 'streaming', revision: 2, messages: [message('Hello' + 'x'.repeat(17 * 1024 * 1024))] }
      await client.close()
      // Failing here would have the desktop retry, and read the same thread whole, for as long as it stayed too large.
      await client.connect()
      expect(connected()).toBe(true)
      expect(pushErrors.at(-1)).toEqual(expect.stringContaining('A thread on this host is too large to send to this device'))
      expect(await client.receipt('still-open')).toEqual({ status: 'unknown' })
    } finally { await client.close(); await server.close() }
  })

  it('answers a delta too large for a frame with an error naming its thread, and does not ask for that thread again until it is observed again', async () => {
    const { stream, server, client, pushErrors, connected, session } = await streamingHost()
    // A second peer accepting deltas shows when the host has sent one: it sends to every peer in the same pass.
    const witness = await rawPeer(server.descriptor.port, session())
    try {
      await witness.call('hello', { op: 'hello', accepts: ['detail-delta'] })
      await witness.call('observe', { op: 'observe', threadIds: ['streaming'] })
      const reads = stream.reads
      const huge = 'x'.repeat(17 * 1024 * 1024)
      stream.current = { threadId: 'streaming', revision: 2, messages: [message('Hello' + huge)] }
      stream.emit(delta(1, 2, huge))
      await expect.poll(() => pushErrors).toEqual([expect.stringContaining('A thread on this host is too large to send to this device')])
      expect(witness.messages).toContainEqual(expect.objectContaining({ event: 'error', threadId: 'streaming', error: expect.objectContaining({ code: 'too_large' }) }))
      // The next delta fits, but follows a revision the client never got; the whole thread would not fit either.
      stream.current = { threadId: 'streaming', revision: 3, messages: [message('Hello' + huge + '!')] }
      stream.emit(delta(2, 3, '!'))
      await expect.poll(() => witness.messages.some(item => item.event === 'detail-delta' && (item.delta as AgentThreadDetailDelta).revision === 3)).toBe(true)
      await client.receipt('settled')
      expect(stream.reads).toBe(reads)
      expect(pushErrors).toHaveLength(1)
      expect(connected()).toBe(true)
      // Observing the thread again sends it whole, and once it fits the error clears.
      stream.current = { threadId: 'streaming', revision: 4, messages: [message('Short again')] }
      await client.observe(['streaming'])
      expect(client.threadDetail('streaming')?.revision).toBe(4)
      expect(pushErrors.at(-1)).toBeNull()
    } finally { witness.frames.close(); await client.close(); await server.close() }
  })
})
