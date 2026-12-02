// @vitest-environment node
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CodexActivityProjection, codexItemSchema } from '../../../src/main/agents/providers/codex/codexActivity'
import { immutableActivities } from '../../../src/main/agents/activitySnapshots'
import { agentThreadSchema, type AgentThread } from '../../../src/shared/agents'
import { MAX_ACTIVITY_TEXT, MAX_AGENT_ACTIVITIES, mergeAgentActivities } from '../../../src/shared/agentActivity'
import { activityItems } from '../../fixtures/codexActivityFixture'

const thread = (): AgentThread => ({ id: 'sotto-thread', projectId: 'project', title: 'Fixture', modelId: 'fixture', status: 'running', requests: [], messages: [{ id: 'original-message', role: 'user', text: 'Do the work', createdAt: '2026-09-12T00:00:00.000Z' }] })
const context = { turnId: 'turn-1', phase: 'started' as const, afterMessageId: 'original-message', startedAtMs: 1_000 }

describe('Codex activity projection', () => {
  it('ignores unsupported native item payloads without interpreting shared field names as tool output', () => {
    const t = thread(); const projection = new CodexActivityProjection()
    const image = codexItemSchema.parse({ id: 'image', type: 'imageGeneration', status: 'completed', result: 'SYNTHETIC_IMAGE_RESULT', revisedPrompt: null })
    const item = { id: 'future', type: 'futureNativeItem', result: ['opaque'], error: 'opaque', content: 'private', summary: 'opaque' }
    const parsed = codexItemSchema.parse(item)
    expect(parsed).toEqual({ id: item.id, type: item.type })
    // Without `inline-media` a generated image is no step, as before (ADR-0170).
    for (const each of [image, parsed]) projection.item(t, each, { ...context, phase: 'completed' })
    expect(t.activities).toBeUndefined()
    expect(t.messages).toHaveLength(1)
  })
  it('shows a generated image as an image step, never reading its result as tool output or keeping it (ADR-0170)', () => {
    const t = thread(); const projection = new CodexActivityProjection(undefined, () => [])
    const parsed = codexItemSchema.parse({ id: 'image', type: 'imageGeneration', status: 'completed', result: 'SYNTHETIC_IMAGE_RESULT', revisedPrompt: null })
    expect(parsed.result).toBeUndefined()
    projection.item(t, parsed, { ...context, phase: 'completed' })
    expect(t.activities).toEqual([expect.objectContaining({ kind: 'tool', title: 'Image', status: 'completed', generates: 'image' })])
    expect(t.activities?.[0]?.output).toBeUndefined()
    expect(JSON.stringify(t.activities)).not.toContain('SYNTHETIC_IMAGE_RESULT')
  })
  it('upserts lifecycle replay in order, uses authoritative output, and never rewrites messages', () => {
    const t = thread(); const messages = structuredClone(t.messages); const projection = new CodexActivityProjection(() => 2_000)
    projection.item(t, codexItemSchema.parse(activityItems.command), context)
    projection.delta(t, 'item/commandExecution/outputDelta', { turnId: context.turnId, itemId: activityItems.command.id, delta: '2 ' })
    projection.item(t, codexItemSchema.parse(activityItems.change), { ...context, phase: 'completed', completedAtMs: 1_500 })
    projection.item(t, codexItemSchema.parse(activityItems.commandDone), { ...context, phase: 'completed', completedAtMs: 1_800 })
    const expected = structuredClone(t.activities)
    projection.item(t, codexItemSchema.parse(activityItems.command), context)
    projection.delta(t, 'item/commandExecution/outputDelta', { turnId: context.turnId, itemId: activityItems.command.id, delta: 'late replay' })
    projection.item(t, codexItemSchema.parse(activityItems.commandDone), { ...context, phase: 'completed', completedAtMs: 9_000 })
    expect(t.activities).toEqual(expected)
    expect(t.activities?.map(record => record.kind)).toEqual(['command', 'file-change'])
    expect(t.activities?.[0]).toMatchObject({ status: 'completed', output: '2 tests passed\n', durationMs: 800, timingSource: 'provider', afterMessageId: 'original-message' })
    expect(t.messages).toEqual(messages)
    expect(agentThreadSchema.parse(t)).toEqual(t)
  })

  it('streams ordered visible summary parts and replaces them with the native summary without raw reasoning', () => {
    const t = thread(); const projection = new CodexActivityProjection()
    projection.item(t, codexItemSchema.parse({ ...activityItems.reasoning, summary: [] }), context)
    projection.delta(t, 'item/reasoning/summaryTextDelta', { turnId: context.turnId, itemId: activityItems.reasoning.id, summaryIndex: 1, delta: 'Second' })
    projection.delta(t, 'item/reasoning/summaryTextDelta', { turnId: context.turnId, itemId: activityItems.reasoning.id, summaryIndex: 0, delta: 'First' })
    expect(t.activities?.[0]?.text).toBe('First\n\nSecond')
    projection.item(t, codexItemSchema.parse(activityItems.reasoning), { ...context, phase: 'completed' })
    expect(t.activities?.[0]?.text).toBe('Checking the public interface.')
    expect(JSON.stringify(t)).not.toContain('PRIVATE_REASONING')
  })

  it('shows no row for reasoning that came without a summary, and drops one an earlier read kept', () => {
    const t = thread(); const projection = new CodexActivityProjection()
    const wordless = { ...activityItems.reasoning, id: 'wordless', summary: [] }
    projection.item(t, codexItemSchema.parse(wordless), context)
    projection.item(t, codexItemSchema.parse(wordless), { ...context, phase: 'completed' })
    projection.item(t, codexItemSchema.parse(activityItems.command), context)
    expect(t.activities?.map(record => record.kind)).toEqual(['command'])

    // A row streamed summary words keeps them when the finished item carries none.
    projection.delta(t, 'item/reasoning/summaryTextDelta', { turnId: context.turnId, itemId: activityItems.reasoning.id, summaryIndex: 0, delta: 'Streamed' })
    projection.item(t, codexItemSchema.parse({ ...activityItems.reasoning, summary: [] }), { ...context, phase: 'completed' })
    expect(t.activities?.find(record => record.kind === 'reasoning')).toMatchObject({ status: 'completed', text: 'Streamed' })

    // A wordless row an earlier Sotto saved goes when native history is read again.
    const saved = thread(); const reread = new CodexActivityProjection()
    const id = `codex-activity-${createHash('sha256').update(JSON.stringify(['old', 'wordless'])).digest('hex')}`
    // An earlier Sotto kept an empty summary's parts as blank text.
    saved.activities = [{ id, turnId: 'old', sequence: 0, kind: 'reasoning', title: 'Reasoning summary', status: 'completed', text: '\n\n' }]
    reread.item(saved, codexItemSchema.parse(wordless), { turnId: 'old', phase: 'history', terminal: true })
    expect(saved.activities).toEqual([])
  })

  it('retains repeated output chunks, bounds detail, and marks truncation', () => {
    const t = thread(); const projection = new CodexActivityProjection()
    projection.item(t, codexItemSchema.parse(activityItems.command), context)
    for (let i = 0; i < 2; i++) projection.delta(t, 'item/commandExecution/outputDelta', { turnId: context.turnId, itemId: activityItems.command.id, delta: 'repeat\n' })
    expect(t.activities?.[0]?.output).toBe('repeat\nrepeat\n')
    projection.delta(t, 'item/commandExecution/outputDelta', { turnId: context.turnId, itemId: activityItems.command.id, delta: 'x'.repeat(MAX_ACTIVITY_TEXT + 1) })
    expect(t.activities?.[0]?.output!.length).toBeLessThan(MAX_ACTIVITY_TEXT)
    expect(t.activities?.[0]?.truncated).toBe(true)
  })

  it('restores untimed historical work without inventing elapsed time and scopes reused item IDs to turns', () => {
    const t = thread(); const projection = new CodexActivityProjection()
    projection.item(t, codexItemSchema.parse(activityItems.change), { turnId: 'old', phase: 'history' })
    projection.item(t, codexItemSchema.parse(activityItems.change), { turnId: 'new', phase: 'history' })
    expect(new Set(t.activities?.map(record => record.id)).size).toBe(2)
    expect(t.activities?.[0]).not.toHaveProperty('startedAt')
    expect(t.activities?.[0]).not.toHaveProperty('completedAt')
    expect(t.activities?.[0]).not.toHaveProperty('durationMs')
    expect(mergeAgentActivities(t.activities, t.activities)).toEqual(t.activities)
  })

  it('reports subagent lifecycle without leaking routable native thread IDs or creating child messages', () => {
    const t = thread(); const projection = new CodexActivityProjection()
    projection.item(t, codexItemSchema.parse(activityItems.spawn), { ...context, phase: 'completed' })
    expect(t.activities?.[0]?.agents?.[0]?.status).toBe('running')
    expect(projection.childNotification('unrelated', 'turn/completed', { turn: { status: 'completed' } })).toBeUndefined()
    expect(projection.childNotification('native-child', 'turn/completed', { turn: { status: 'failed', error: { message: 'Review failed' } } })).toBe(t)
    expect(t.activities?.[0]?.agents?.[0]).toMatchObject({ status: 'failed', message: 'Review failed' })
    expect(JSON.stringify(t)).not.toContain('native-child')
    expect(t.messages).toHaveLength(1)
  })

  it('keeps provider tool errors and interruption distinct from successful completion', () => {
    const t = thread(); const projection = new CodexActivityProjection()
    projection.item(t, codexItemSchema.parse(activityItems.tool), { ...context, phase: 'completed' })
    projection.item(t, codexItemSchema.parse(activityItems.command), context)
    projection.turn(t, { id: context.turnId, status: 'interrupted' }, true)
    expect(t.activities?.find(record => record.kind === 'tool')).toMatchObject({ status: 'failed', error: 'Fixture resource unavailable' })
    expect(t.activities?.find(record => record.kind === 'command')?.status).toBe('interrupted')
    // A command still running when its turn ends on its own carries on in the background (codex-cli 0.169.0, #2634):
    // it stays running, never inferred to have succeeded, until its own completion says how it ended.
    const unfinished = thread()
    projection.item(unfinished, codexItemSchema.parse(activityItems.command), context)
    projection.turn(unfinished, { id: context.turnId, status: 'completed' }, true)
    expect(unfinished.activities?.find(record => record.kind === 'command')?.status).toBe('running')
    expect(projection.backgroundWork(unfinished).map(work => work.type)).toEqual(['command'])
    projection.delta(unfinished, 'item/commandExecution/outputDelta', { turnId: context.turnId, itemId: activityItems.command.id, delta: 'late' })
    expect(unfinished.activities?.find(record => record.kind === 'command')?.status).toBe('running')
    // Read from history, the same turn proves nothing of what still runs.
    const read = thread()
    projection.item(read, codexItemSchema.parse(activityItems.command), { ...context, phase: 'history' })
    projection.turn(read, { id: context.turnId, status: 'completed' })
    expect(read.activities?.find(record => record.kind === 'command')?.status).toBe('unknown')
    expect(projection.backgroundWork(read)).toEqual([])
  })

  it('keeps a declined change, which the user denied, apart from one that failed (#2159)', () => {
    const t = thread(); const projection = new CodexActivityProjection()
    const item = (id: string, status: string) => codexItemSchema.parse({ id, type: 'fileChange', status,
      changes: [{ path: '/tmp/repo/tests/new.test.ts', kind: { type: 'add' }, diff: '+it()' }] })
    projection.item(t, item('declined', 'declined'), { ...context, phase: 'completed' })
    projection.item(t, item('failed', 'failed'), { ...context, phase: 'completed' })
    const [declined, failure] = t.activities!
    expect(declined).toMatchObject({ kind: 'file-change', status: 'failed', denied: true })
    expect(failure).toMatchObject({ kind: 'file-change', status: 'failed' })
    expect(failure!.denied).toBeUndefined()
  })

  it('does not append an evicted historical prefix after recent activity when native history is reread', () => {
    const t = thread(); const projection = new CodexActivityProjection()
    for (let index = 0; index < MAX_AGENT_ACTIVITIES + 1; index++) projection.item(t, codexItemSchema.parse({ ...activityItems.change, id: `change-${index}` }), { turnId: 'turn', phase: 'history' })
    const before = structuredClone(t.activities)
    projection.item(t, codexItemSchema.parse({ ...activityItems.change, id: 'change-0' }), { turnId: 'turn', phase: 'history' })
    expect(t.activities).toEqual(before)
    expect(t.activities).toHaveLength(MAX_AGENT_ACTIVITIES)
    expect(t.activities?.[0]?.truncated).toBe(true)
  })

  it('places each record where the full merge would, past the bound as well (#352)', () => {
    // The same events on two threads. The second's array is replaced by a copy after every call, so the
    // projection never recognises it and merges every record into the whole list, as it did before #352.
    const placed = thread(), merged = thread()
    const projections = [new CodexActivityProjection(() => 5_000), new CodexActivityProjection(() => 5_000)] as const
    const both = (call: (projection: CodexActivityProjection, t: AgentThread) => void): void => {
      call(projections[0], placed); call(projections[1], merged)
      merged.activities = merged.activities && [...merged.activities]
    }
    // Three records a turn, so the last few turns evict the oldest.
    for (let index = 0; index < 680; index++) {
      const turnId = `turn-${index}`, at = 1_000 + index
      both((projection, t) => projection.turn(t, { id: turnId, status: 'inProgress', startedAt: at }, true))
      both((projection, t) => projection.item(t, codexItemSchema.parse({ ...activityItems.command, id: `command-${index}` }), { turnId, phase: 'started' }))
      both((projection, t) => projection.delta(t, 'item/commandExecution/outputDelta', { turnId, itemId: `command-${index}`, delta: 'ok ' }))
      both((projection, t) => projection.item(t, codexItemSchema.parse({ ...activityItems.reasoning, id: `reasoning-${index}` }), { turnId, phase: 'completed' }))
      both((projection, t) => projection.anchor(t, turnId, `message-${index}`))
      both((projection, t) => projection.item(t, codexItemSchema.parse({ ...activityItems.commandDone, id: `command-${index}` }), { turnId, phase: 'completed', completedAtMs: at * 1000 + 800 }))
      // A late replay of a finished item must not reopen it.
      both((projection, t) => projection.item(t, codexItemSchema.parse({ ...activityItems.command, id: `command-${index}` }), { turnId, phase: 'history' }))
      both((projection, t) => projection.turn(t, { id: turnId, status: 'completed', startedAt: at, completedAt: at + 1 }, true))
      expect(placed.activities).toEqual(merged.activities)
      // An activity snapshot installs a frozen copy on the first thread from time to time, as the adapter does on an
      // emit; its next record takes the full merge, and the ones after it are placed again.
      if (index % 7 === 3) placed.activities = immutableActivities(placed.activities!)
    }
    expect(placed.activities).toHaveLength(MAX_AGENT_ACTIVITIES)
    expect(placed.activities?.[0]?.truncated).toBe(true)
  })

  it('anchors a new turn only to its own first user message, not the previous prompt', () => {
    const t = thread(); const projection = new CodexActivityProjection()
    projection.turn(t, { id: 'new-turn', status: 'inProgress' }, true)
    expect(t.activities?.[0]).not.toHaveProperty('afterMessageId')
    projection.anchor(t, 'new-turn', 'new-message')
    projection.anchor(t, 'new-turn', 'steered-message')
    projection.turn(t, { id: 'new-turn', status: 'completed' }, true)
    expect(t.activities?.[0]?.afterMessageId).toBe('new-message')
  })

  it("reads a sub-agent's own notifications against their shapes, refusing what does not parse and changing nothing", () => {
    let now = 5_000
    const t = thread(); const projection = new CodexActivityProjection(() => now)
    projection.item(t, codexItemSchema.parse(activityItems.spawn), { ...context, phase: 'completed' })
    const before = JSON.stringify(t)
    const nested = { id: 'nested-spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['native-grandchild'], agentsStates: { 'native-grandchild': { status: 'running' } } }
    for (const [method, params] of [
      ['item/completed', { item: nested }],
      ['item/completed', { turnId: 'child-turn', item: { ...nested, id: 7 } }],
      ['item/started', { turnId: 'child-turn', item: { id: 'reply', type: 'agentMessage', text: 'Done' } }],
      ['item/completed', { turnId: 'child-turn', item: nested, startedAtMs: 'soon' }],
      ['turn/completed', { turn: { status: 3 } }],
      ['turn/completed', { turn: { status: 'completed', durationMs: -1 } }],
      ['turn/completed', { turn: { status: 'failed', error: { code: 1 } } }],
      ['turn/completed', { status: { type: 1 } }],
      ['thread/status/changed', { status: { type: 'unheardOf' } }],
      ['turn/aborted', { turn: { status: 'completed' } }],
    ] as const) expect(projection.childNotification('native-child', method, params), `${method} ${JSON.stringify(params)}`).toBeUndefined()
    expect(JSON.stringify(t)).toBe(before)

    expect(projection.childNotification('native-child', 'item/completed', { turnId: 'child-turn', item: nested, startedAtMs: 4_000, completedAtMs: null })).toBe(t)
    expect(t.activities?.some(record => record.agents?.some(agent => agent.status === 'running' && agent.id !== t.activities?.[0]?.agents?.[0]?.id))).toBe(true)
    expect(JSON.stringify(t)).not.toContain('native-grandchild')

    now = 6_000
    expect(projection.childNotification('native-child', 'thread/status/changed', { status: { type: 'active' } })).toBe(t)
    expect(t.activities?.[0]?.agents?.[0]?.status).toBe('running')
    expect(projection.childNotification('native-child', 'turn/completed', { turn: { id: 'child-turn', status: 'completed', startedAt: 4, completedAt: 6, durationMs: 1_500 } })).toBe(t)
    expect(t.activities?.[0]?.agents?.[0]).toMatchObject({ status: 'completed', durationMs: 1_500, startedAt: new Date(4_000).toISOString(), completedAt: new Date(6_000).toISOString() })
  })
})

// #2634, after review: background work follows what Codex said live, not what the bounded rows or a reread keep.
describe('Codex background work in the projection', () => {
  const agentStarted = (child: string, id = `call-${child}`) => codexItemSchema.parse({ type: 'subAgentActivity', id, kind: 'started', agentThreadId: child, agentPath: `/root/${child}` })
  const startAgent = (projection: CodexActivityProjection, t: AgentThread, child: string) => {
    projection.item(t, agentStarted(child), context)
    projection.childNotification(child, 'turn/started', { threadId: child, turn: { id: `${child}-turn`, status: 'inProgress' } })
  }

  it('keeps rows a live turn left running through a reread of the same history', () => {
    const t = thread(); const projection = new CodexActivityProjection()
    startAgent(projection, t, 'draw')
    projection.item(t, codexItemSchema.parse(activityItems.command), context)
    projection.turn(t, { id: context.turnId, status: 'completed' }, true)
    // The same turn read back from history, as a refresh or a check before a send reads it.
    projection.turn(t, { id: context.turnId, status: 'completed' })
    expect(t.activities?.filter(record => record.kind === 'command' || record.kind === 'subagent').map(record => [record.kind, record.status])).toEqual([['subagent', 'running'], ['command', 'running']])
    expect(projection.backgroundWork(t).map(work => work.type)).toEqual(['subagent', 'command'])
  })

  it('leaves a command running in the background even once its row has left the bounded window', () => {
    const t = thread(); const projection = new CodexActivityProjection()
    projection.item(t, codexItemSchema.parse(activityItems.command), context)
    // The command's row is evicted, as a long turn's later steps push it out.
    t.activities = t.activities!.filter(record => record.kind !== 'command')
    projection.turn(t, { id: context.turnId, status: 'completed' }, true)
    expect(projection.backgroundWork(t).map(work => [work.type, work.label])).toEqual([['command', 'npm test']])
    projection.item(t, codexItemSchema.parse(activityItems.commandDone), { ...context, phase: 'completed' })
    expect(projection.backgroundWork(t)).toEqual([])
  })

  it('keeps an agent that outlived its turn as background work when a later turn messages it', () => {
    const t = thread(); const projection = new CodexActivityProjection()
    startAgent(projection, t, 'draw')
    projection.turn(t, { id: context.turnId, status: 'completed' }, true)
    const [before] = projection.backgroundWork(t)
    expect(before).toMatchObject({ type: 'subagent', label: 'draw' })
    projection.item(t, codexItemSchema.parse({ type: 'subAgentActivity', id: 'call-message', kind: 'interacted', agentThreadId: 'draw', agentPath: '/root/draw' }), { ...context, turnId: 'turn-2' })
    expect(projection.backgroundWork(t)).toEqual([before])
  })

  it('stops every agent the runtime ran when it ends, even in a row a stop had already closed', () => {
    const t = thread(); const projection = new CodexActivityProjection()
    startAgent(projection, t, 'draw')
    projection.turn(t, { id: context.turnId, status: 'interrupted' }, true)
    expect(t.activities?.find(record => record.kind === 'subagent')?.agents?.[0]?.status).toBe('running')
    projection.runtimeEnded(t)
    expect(t.activities?.find(record => record.kind === 'subagent')?.agents?.[0]?.status).toBe('interrupted')
    expect(projection.backgroundWork(t)).toEqual([])
  })

  it('anchors nested Codex child notifications to the owning parent turn without reparenting siblings or misanchoring evicted turns', () => {
    const t = thread(); const projection = new CodexActivityProjection(() => 2_000)
    projection.anchor(t, 'parent-turn', 'original-message')
    projection.item(t, codexItemSchema.parse({ id: 'spawn-a', type: 'subAgentActivity', kind: 'started', agentThreadId: 'native-a', agentPath: '/root/a' }),
      { turnId: 'parent-turn', afterMessageId: 'original-message', phase: 'completed' })
    projection.item(t, codexItemSchema.parse({ id: 'spawn-b', type: 'subAgentActivity', kind: 'started', agentThreadId: 'native-b', agentPath: '/root/b' }),
      { turnId: 'parent-turn', afterMessageId: 'original-message', phase: 'completed' })
    projection.childNotification('native-a', 'turn/started', { turn: { id: 'child-turn-a1', status: 'inProgress' } })
    projection.childNotification('native-b', 'turn/started', { turn: { id: 'child-turn-b1', status: 'inProgress' } })
    const spawnAId = t.activities![0]!.id
    const spawnBId = t.activities![1]!.id

    // Sibling /root/a messaging working sibling /root/b updates /root/b without reparenting it into a cycle.
    projection.childNotification('native-a', 'item/completed', { turnId: 'child-turn-a1', item: { id: 'msg-ab', type: 'subAgentActivity', kind: 'interacted', agentThreadId: 'native-b', agentPath: '/root/b' } })
    projection.childNotification('native-b', 'item/completed', { turnId: 'child-turn-b1', item: { id: 'msg-ba', type: 'subAgentActivity', kind: 'interacted', agentThreadId: 'native-a', agentPath: '/root/a' } })
    expect(t.activities!.find(record => record.id === spawnAId)?.parentId).toBeUndefined()
    expect(t.activities!.find(record => record.id === spawnBId)?.parentId).toBeUndefined()

    // Child emits collabAgentToolCall (including empty-agent wait calls) and nested grandchild spawn under its own child turn IDs.
    projection.childNotification('native-a', 'item/started', { turnId: 'child-turn-a1', item: { id: 'call-1', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress' } })
    projection.childNotification('native-a', 'item/completed', { turnId: 'child-turn-a2', item: { id: 'call-1', type: 'collabAgentToolCall', tool: 'wait', status: 'completed' } })
    projection.childNotification('native-a', 'item/completed', {
      turnId: 'child-turn-a2', item: { id: 'nested-spawn', type: 'subAgentActivity', kind: 'started', agentThreadId: 'native-grandchild', agentPath: '/root/a/sub' },
    })
    projection.childNotification('native-grandchild', 'turn/started', { turn: { id: 'gc-turn-1', status: 'inProgress' } })

    // Parent turn completes while native-a is still working: native-a's running nested wait stays running, and grandchild stays out of top-level backgroundWork.
    projection.turn(t, { id: 'parent-turn', status: 'completed' }, true)
    const nestedRunning = t.activities!.find(record => record.parentId === spawnAId && record.status === 'running')
    expect(nestedRunning).toBeDefined()
    expect(projection.backgroundWork(t).map(work => work.label).sort()).toEqual(['a', 'b'])

    // Background grandchild starting a nested wait after parent turn ended is still recorded under parent-turn.
    projection.childNotification('native-grandchild', 'item/started', { turnId: 'gc-turn-1', item: { id: 'gc-wait', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress' } })
    const subagents = t.activities!.filter(record => record.kind === 'subagent')
    expect(subagents).toHaveLength(6)
    expect(new Set(subagents.map(record => record.id)).size).toBe(6)
    expect(subagents.every(record => record.turnId === 'parent-turn')).toBe(true)
    expect(subagents.every(record => record.afterMessageId === 'original-message')).toBe(true)

    // Evicting the spawn record still anchors the child-state fallback to the owning parent turn (never an unrelated newer message).
    t.messages.push({ id: 'newer-message', role: 'assistant', text: 'Later reply', createdAt: '2026-09-12T00:05:00.000Z' })
    t.activities = []
    projection.childNotification('native-a', 'turn/completed', { turn: { id: 'child-turn-a2', status: 'completed' } })
    expect(t.activities).toHaveLength(1)
    expect(t.activities[0]).toMatchObject({ turnId: 'parent-turn', afterMessageId: 'original-message', kind: 'subagent' })

    // Without an owner record or turn anchor, fallback leaves afterMessageId unset rather than latching onto the newest message.
    const unanchored = thread()
    unanchored.messages.push({ id: 'newest', role: 'assistant', text: 'Latest', createdAt: '2026-09-12T00:10:00.000Z' })
    const fresh = new CodexActivityProjection(() => 2_000)
    fresh.item(unanchored, codexItemSchema.parse({ id: 'spawn-old', type: 'subAgentActivity', kind: 'started', agentThreadId: 'old-child', agentPath: '/root/old' }),
      { turnId: 'old-turn', phase: 'history' })
    unanchored.activities = []
    fresh.childNotification('old-child', 'turn/completed', { turn: { id: 'old-child-turn', status: 'completed' } })
    expect(unanchored.activities[0]).toMatchObject({ turnId: 'old-turn', kind: 'subagent' })
    expect(unanchored.activities[0]!.afterMessageId).toBeUndefined()
  })

  it('tracks root reassignment of a previously nested agent as background work and keeps cross-turn sibling turns intact', () => {
    const t = thread(); const projection = new CodexActivityProjection(() => 3_000)
    projection.anchor(t, 'turn-1', 'msg-1')
    projection.item(t, codexItemSchema.parse({ id: 'spawn-a', type: 'subAgentActivity', kind: 'started', agentThreadId: 'native-a', agentPath: '/root/a' }),
      { turnId: 'turn-1', afterMessageId: 'msg-1', phase: 'completed' })
    projection.childNotification('native-a', 'turn/started', { turn: { id: 'child-a-1', status: 'inProgress' } })
    projection.childNotification('native-a', 'item/completed', {
      turnId: 'child-a-1', item: { id: 'spawn-gc', type: 'subAgentActivity', kind: 'started', agentThreadId: 'native-gc', agentPath: '/root/a/sub' },
    })
    projection.childNotification('native-gc', 'turn/started', { turn: { id: 'gc-1', status: 'inProgress' } })
    projection.childNotification('native-gc', 'turn/completed', { turn: { id: 'gc-1', status: 'completed' } })
    projection.childNotification('native-a', 'item/completed', {
      turnId: 'child-a-1', item: { id: 'done-gc', type: 'subAgentActivity', kind: 'completed', agentThreadId: 'native-gc', agentPath: '/root/a/sub' },
    })
    projection.turn(t, { id: 'turn-1', status: 'completed' }, true)

    // Turn 2 spawns sibling /root/b and directly gives the finished grandchild a brand-new assignment.
    projection.anchor(t, 'turn-2', 'msg-2')
    projection.item(t, codexItemSchema.parse({ id: 'spawn-b', type: 'subAgentActivity', kind: 'started', agentThreadId: 'native-b', agentPath: '/root/b' }),
      { turnId: 'turn-2', afterMessageId: 'msg-2', phase: 'completed' })
    projection.childNotification('native-b', 'turn/started', { turn: { id: 'child-b-1', status: 'inProgress' } })

    // Sibling /root/a (from turn-1) messaging working /root/b (from turn-2) must not move /root/b's owning turn to turn-1.
    projection.childNotification('native-a', 'item/completed', {
      turnId: 'child-a-1', item: { id: 'cross-turn-msg', type: 'subAgentActivity', kind: 'interacted', agentThreadId: 'native-b', agentPath: '/root/b' },
    })
    projection.childNotification('native-b', 'item/completed', {
      turnId: 'child-b-1', item: { id: 'b-wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed' },
    })
    const bWait = t.activities!.find(record => record.parentId === t.activities!.find(item => item.title === 'b')?.id)
    expect(bWait).toMatchObject({ turnId: 'turn-2', afterMessageId: 'msg-2' })

    // Root hands the previously nested grandchild a new assignment in turn-2; once turn-2 finishes it counts as background work.
    projection.item(t, codexItemSchema.parse({ id: 'root-followup-gc', type: 'subAgentActivity', kind: 'interacted', agentThreadId: 'native-gc', agentPath: '/root/a/sub' }),
      { turnId: 'turn-2', afterMessageId: 'msg-2', phase: 'completed' })
    projection.childNotification('native-gc', 'turn/started', { turn: { id: 'gc-2', status: 'inProgress' } })
    projection.turn(t, { id: 'turn-2', status: 'completed' }, true)
    expect(projection.backgroundWork(t).map(work => work.label).sort()).toEqual(['a', 'b', 'sub'])

    // Legacy collabAgentToolCall wait from turn-3 targeting an agent spawned in turn-1 must not transfer ownership to turn-3.
    projection.anchor(t, 'turn-3', 'msg-3')
    projection.item(t, codexItemSchema.parse({ id: 'legacy-spawn-1', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['legacy-a'], agentsStates: { 'legacy-a': { status: 'running' } } }),
      { turnId: 'turn-1', afterMessageId: 'msg-1', phase: 'completed' })
    const legacySpawn = t.activities!.find(item => item.title === 'spawnAgent' && item.turnId === 'turn-1')
    expect(legacySpawn).toBeDefined()
    projection.item(t, codexItemSchema.parse({ id: 'legacy-wait-3', type: 'collabAgentToolCall', tool: 'wait', status: 'completed', receiverThreadIds: ['legacy-a'], agentsStates: { 'legacy-a': { status: 'running' } } }),
      { turnId: 'turn-3', afterMessageId: 'msg-3', phase: 'completed' })
    const beforeLegacyCount = t.activities!.length
    projection.childNotification('legacy-a', 'item/completed', {
      turnId: 'legacy-child-turn', item: { id: 'legacy-nested-wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed' },
    })
    expect(t.activities!.length).toBe(beforeLegacyCount + 1)
    const legacyNested = t.activities!.at(-1)!
    expect(legacyNested).toMatchObject({ turnId: 'turn-1', afterMessageId: 'msg-1', parentId: legacySpawn!.id })

    // A late completion of an older wait (started while its turn was open) must not overwrite a newer assignment.
    projection.anchor(t, 'turn-4', 'msg-4')
    projection.item(t, codexItemSchema.parse({ id: 'legacy-spawn-4', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['legacy-b'], agentsStates: { 'legacy-b': { status: 'running' } } }),
      { turnId: 'turn-4', afterMessageId: 'msg-4', phase: 'completed' })
    const legacySpawn4 = t.activities!.at(-1)!
    projection.item(t, codexItemSchema.parse({ id: 'old-wait-4', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress', receiverThreadIds: ['legacy-b'], agentsStates: { 'legacy-b': { status: 'running' } } }),
      { turnId: 'turn-4', afterMessageId: 'msg-4', phase: 'started' })
    projection.anchor(t, 'turn-5', 'msg-5')
    projection.item(t, codexItemSchema.parse({ id: 'legacy-reassign-5', type: 'collabAgentToolCall', tool: 'sendInput', prompt: 'New task', status: 'completed', receiverThreadIds: ['legacy-b'], agentsStates: { 'legacy-b': { status: 'running' } } }),
      { turnId: 'turn-5', afterMessageId: 'msg-5', phase: 'completed' })
    const legacyReassign = t.activities!.at(-1)!
    projection.item(t, codexItemSchema.parse({ id: 'old-wait-4', type: 'collabAgentToolCall', tool: 'wait', status: 'completed', receiverThreadIds: ['legacy-b'], agentsStates: { 'legacy-b': { status: 'completed' } } }),
      { turnId: 'turn-4', afterMessageId: 'msg-4', phase: 'completed' })
    projection.childNotification('legacy-b', 'item/completed', {
      turnId: 'legacy-child-turn-2', item: { id: 'legacy-after-reassign-wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed' },
    })
    expect(t.activities!.at(-1)).toMatchObject({ turnId: 'turn-5', afterMessageId: 'msg-5', parentId: legacyReassign.id })

    // An unseen late wait completing in an already-ended turn resolves to that turn's assignment (not the newer one),
    // and emits no assignment-less observation if the older turn's records were evicted.
    projection.turn(t, { id: 'turn-4', status: 'completed' }, true)
    projection.item(t, codexItemSchema.parse({ id: 'unseen-wait-4', type: 'collabAgentToolCall', tool: 'wait', status: 'completed', receiverThreadIds: ['legacy-b'], agentsStates: { 'legacy-b': { status: 'completed' } } }),
      { turnId: 'turn-4', afterMessageId: 'msg-4', phase: 'completed' })
    expect(t.activities!.at(-1)?.agents?.[0]?.assignmentId).toBe(legacySpawn4.id)
    t.activities = t.activities!.filter(record => record.turnId !== 'turn-4')
    projection.item(t, codexItemSchema.parse({ id: 'unseen-wait-4-evicted', type: 'collabAgentToolCall', tool: 'wait', status: 'completed', receiverThreadIds: ['legacy-b'], agentsStates: { 'legacy-b': { status: 'completed' } } }),
      { turnId: 'turn-4', afterMessageId: 'msg-4', phase: 'completed' })
    expect(t.activities!.at(-1)?.agents).toEqual([])
    projection.childNotification('legacy-b', 'item/completed', {
      turnId: 'legacy-child-turn-3', item: { id: 'legacy-after-unseen-wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed' },
    })
    expect(t.activities!.at(-1)).toMatchObject({ turnId: 'turn-5', afterMessageId: 'msg-5', parentId: legacyReassign.id })

    // After native-a's original spawn leaves the bounded window, a sibling message from turn-2 keeps turn-1's turnId and anchor (never turn-2's).
    t.activities = t.activities!.filter(record => record.title !== 'a')
    projection.childNotification('native-b', 'item/completed', {
      turnId: 'child-b-2', item: { id: 'msg-evicted-a', type: 'subAgentActivity', kind: 'interacted', agentThreadId: 'native-a', agentPath: '/root/a' },
    })
    const evictedA = t.activities!.find(record => record.title === 'a')
    expect(evictedA).toMatchObject({ turnId: 'turn-1', afterMessageId: 'msg-1' })
    expect(evictedA?.parentId).toBeUndefined()
    projection.childNotification('native-a', 'item/completed', {
      turnId: 'child-a-2', item: { id: 'a-after-evict-wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed' },
    })
    const aAfterEvict = t.activities!.find(record => record.parentId === evictedA?.id)
    expect(aAfterEvict).toMatchObject({ turnId: 'turn-1', afterMessageId: 'msg-1' })
  })

  it('keeps an already-opened nested child item in its original parent turn if sendInput reassigns the child before completion', () => {
    const t = thread(); const projection = new CodexActivityProjection(() => 4_000)
    projection.anchor(t, 'T1', 'm1')
    projection.turn(t, { id: 'T1', status: 'inProgress' }, true)
    projection.item(t, codexItemSchema.parse({ id: 'spawn-1', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['child-c'], agentsStates: { 'child-c': { status: 'running' } } }),
      { turnId: 'T1', afterMessageId: 'm1', phase: 'completed' })
    const spawn1 = t.activities!.find(item => item.title === 'spawnAgent' && item.turnId === 'T1')!
    projection.childNotification('child-c', 'turn/started', { turn: { id: 'ca1', status: 'inProgress' } })
    projection.childNotification('child-c', 'item/started', { turnId: 'ca1', item: { id: 'w', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress' } })
    const waitStarted = t.activities!.find(item => item.parentId === spawn1.id)!
    expect(waitStarted).toMatchObject({ turnId: 'T1', afterMessageId: 'm1', status: 'running' })
    projection.turn(t, { id: 'T1', status: 'completed' }, true)

    // T2 reassigns the child via sendInput before the T1 nested wait completes.
    projection.anchor(t, 'T2', 'm2')
    projection.turn(t, { id: 'T2', status: 'inProgress' }, true)
    projection.item(t, codexItemSchema.parse({ id: 'send-2', type: 'collabAgentToolCall', tool: 'sendInput', prompt: 'Next task', status: 'completed', receiverThreadIds: ['child-c'], agentsStates: { 'child-c': { status: 'running' } } }),
      { turnId: 'T2', afterMessageId: 'm2', phase: 'completed' })

    // Late completion of w (from native turn ca1) must stay on T1 with m1, never moving turnId to T2.
    projection.childNotification('child-c', 'item/completed', { turnId: 'ca1', item: { id: 'w', type: 'collabAgentToolCall', tool: 'wait', status: 'completed' } })
    const waitDone = t.activities!.find(item => item.id === waitStarted.id)!
    expect(waitDone).toMatchObject({ turnId: 'T1', afterMessageId: 'm1', parentId: spawn1.id, status: 'completed' })

    // A brand-new item emitted in the child's T2 turn still lands on T2 under m2.
    const send2 = t.activities!.find(item => item.title === 'sendInput' && item.turnId === 'T2')!
    projection.childNotification('child-c', 'item/completed', { turnId: 'ca2', item: { id: 'w2', type: 'collabAgentToolCall', tool: 'wait', status: 'completed' } })
    expect(t.activities!.at(-1)).toMatchObject({ turnId: 'T2', afterMessageId: 'm2', parentId: send2.id, status: 'completed' })

    // Replaying the completed T1 spawnAgent or completing an earlier T1 sendInput must not reclaim child-c from T2.
    projection.item(t, codexItemSchema.parse({ id: 'spawn-1', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['child-c'], agentsStates: { 'child-c': { status: 'completed' } } }),
      { turnId: 'T1', afterMessageId: 'm1', phase: 'completed' })
    projection.childNotification('child-c', 'item/completed', { turnId: 'ca2', item: { id: 'w3', type: 'collabAgentToolCall', tool: 'wait', status: 'completed' } })
    expect(t.activities!.at(-1)).toMatchObject({ turnId: 'T2', afterMessageId: 'm2', parentId: send2.id })

    // An initially unanchored nested item opened in T1 preserves its absent anchor when completed late after T2 reassigns the child.
    const unanchored = thread(); const p2 = new CodexActivityProjection(() => 5_000)
    p2.item(unanchored, codexItemSchema.parse({ id: 'spawn-u', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['child-u'], agentsStates: { 'child-u': { status: 'running' } } }),
      { turnId: 'T1', phase: 'completed' })
    p2.childNotification('child-u', 'item/started', { turnId: 'cu1', item: { id: 'wu', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress' } })
    const wuId = unanchored.activities!.at(-1)!.id
    expect(unanchored.activities!.at(-1)!.afterMessageId).toBeUndefined()
    p2.anchor(unanchored, 'T2', 'm2')
    p2.item(unanchored, codexItemSchema.parse({ id: 'send-u2', type: 'collabAgentToolCall', tool: 'sendInput', prompt: 'Follow up', status: 'completed', receiverThreadIds: ['child-u'], agentsStates: { 'child-u': { status: 'running' } } }),
      { turnId: 'T2', afterMessageId: 'm2', phase: 'completed' })
    p2.childNotification('child-u', 'item/completed', { turnId: 'cu1', item: { id: 'wu', type: 'collabAgentToolCall', tool: 'wait', status: 'completed' } })
    const wuDone = unanchored.activities!.find(item => item.id === wuId)!
    expect(wuDone.turnId).toBe('T1')
    expect(wuDone.afterMessageId).toBeUndefined()
  })
})
