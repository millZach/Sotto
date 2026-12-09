// @vitest-environment node
/**
 * The page puts a broadcast's whole thread array back from the records main sends it (issue #1330, ADR-0028's
 * October 22 amendment). Every case runs main's own `AgentStateBroadcaster` and the page's own `wrapAgentBridge`, with
 * each payload copied by structured clone as Electron copies it, and checks that every state the page delivers is the
 * state main broadcast: the same records in the same order, whatever was sent, lost or read again in between.
 */
import { describe, expect, it, vi } from 'vitest'
import { AgentStateBroadcaster } from '../../../src/main/agents/agentStateBroadcast'
import { wrapAgentBridge } from '../../../src/renderer/src/agents/agentStateCatalogs'
import { createThreadReassembly } from '../../../src/renderer/src/agents/agentStateThreads'
import { createStateSharing } from '../../../src/renderer/src/agents/stateSharing'
import type { AgentModel, AgentState, AgentStateBroadcast, AgentThread, AgentWireBridge } from '../../../src/shared/agents'
import { agentThread, threadsStateFixture } from '../../fixtures/agentState'

const MODELS: AgentModel[] = [{ id: 'gpt-5', provider: 'codex', name: 'gpt-5', ready: true }]

function shell(threads: readonly AgentThread[]): AgentState {
  return threadsStateFixture({ cloneOverrides: false, host: { hostId: 'aaaaaaaa-0000-4000-8000-000000000000', models: MODELS, threads: [...threads] } })
}

/**
 * Main and one window between them: `publish` broadcasts a shell as `src/main/index.ts` does; `lose` makes the next
 * delivery report success without reaching the page, as a message sent while a window reloads does; the page's `get()`
 * reads the current shell and tells the broadcaster, as `AGENT_GET` does. `sent` holds each payload main delivered.
 */
function wire() {
  const broadcaster = new AgentStateBroadcaster()
  let current: AgentState = shell([])
  let listener: ((raw: unknown) => void) | null = null
  let lost = 0
  const get = vi.fn(async (): Promise<AgentState> => { broadcaster.windowRead(); return structuredClone(current) })
  const bridge = { get, command: vi.fn(), onState: (next: (raw: unknown) => void) => { listener = next; return () => { listener = null } } } as unknown as AgentWireBridge
  const delivered: AgentState[] = [], sent: AgentStateBroadcast[] = []
  const subscribe = (): void => { wrapAgentBridge(bridge).onState(state => delivered.push(state)) }
  const publish = (state: AgentState, ok = true): void => {
    current = state
    broadcaster.send(state, (payload: AgentStateBroadcast) => {
      if (!ok) return false
      if (lost > 0) { lost--; return true }
      sent.push(payload)
      listener?.(structuredClone(payload))
      return true
    })
  }
  return { broadcaster, get, delivered, sent, subscribe, publish, lose: () => { lost++ }, emit: (raw: unknown) => listener?.(raw) }
}

/** A small seeded generator, so a failure names a sequence that can be run again. */
function random(seed: number): () => number {
  let value = seed
  return () => { value = (value * 1_103_515_245 + 12_345) % 2_147_483_648; return value / 2_147_483_648 }
}

describe('the page puts the broadcast thread array back (#1330)', () => {
  it('delivers exactly the state main broadcast, through changes, additions, removals and moves', () => {
    const { delivered, subscribe, publish, get } = wire()
    subscribe()
    const states: AgentState[] = []
    const send = (threads: AgentThread[]): void => { const state = shell(threads); states.push(state); publish(state) }
    const a = agentThread({ id: 'a', title: 'A' }), b = agentThread({ id: 'b', title: 'B' }), c = agentThread({ id: 'c', title: 'C' })
    send([a, b, c])
    send([{ ...a }, { ...b, status: 'running' }, { ...c }])
    send([{ ...c }, { ...a }])
    send([agentThread({ id: 'd', title: 'D' }), { ...c }, { ...a, title: 'A again' }])
    send([])
    send([{ ...b }])
    expect(get).not.toHaveBeenCalled()
    expect(delivered).toEqual(states)
  })

  it('hands back the record it holds for a thread that did not change', () => {
    const { delivered, subscribe, publish } = wire()
    subscribe()
    const a = agentThread({ id: 'a' }), b = agentThread({ id: 'b' })
    publish(shell([a, b]))
    publish(shell([{ ...a }, { ...b, title: 'Changed' }]))
    expect(delivered[1]!.host.threads[0]).toBe(delivered[0]!.host.threads[0])
    expect(delivered[1]!.host.threads[1]).not.toBe(delivered[0]!.host.threads[1])
    expect(delivered[1]!.host.threads).not.toBe(delivered[0]!.host.threads)
  })

  it('reads the whole state when a broadcast it never received is the base, then takes the complete broadcast that follows', async () => {
    const { delivered, subscribe, publish, lose, get } = wire()
    subscribe()
    const a = agentThread({ id: 'a' }), b = agentThread({ id: 'b' })
    publish(shell([a, b]))
    lose()
    publish(shell([{ ...a, title: 'Lost' }, { ...b }]))
    const third = shell([{ ...a, title: 'Lost' }, { ...b, status: 'running' }])
    publish(third)
    await vi.waitFor(() => expect(delivered).toHaveLength(2))
    expect(get).toHaveBeenCalledTimes(1)
    expect(delivered[1]).toEqual(third)
    await new Promise(resolve => { setImmediate(resolve) })
    const fourth = shell([{ ...a, title: 'Lost' }, { ...b, status: 'idle' }])
    publish(fourth)
    expect(delivered[2]).toEqual(fourth)
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('gives a page that loads again the whole state first, from its own read', async () => {
    const { delivered, subscribe, publish, get } = wire()
    subscribe()
    const a = agentThread({ id: 'a' })
    publish(shell([a]))
    // A reload runs the page fresh: a new wrapper with nothing held, which reads the whole state as it starts.
    subscribe()
    await get()
    const next = shell([{ ...a, title: 'After the reload' }])
    publish(next)
    expect(delivered.at(-1)).toEqual(next)
  })

  it('stays equal to main over a long run with lost messages, failed sends and reads', async () => {
    for (const seed of [1, 7, 42]) {
      const next = random(seed)
      const { delivered, subscribe, publish, lose } = wire()
      subscribe()
      let threads: AgentThread[] = Array.from({ length: 6 }, (_, index) => agentThread({ id: `t${index}`, title: `T${index}` }))
      let made = threads.length, losing = 0
      // The state the page should show: the newest one that reached it, or that its read of the whole state answered.
      let shown: AgentState | undefined
      for (let step = 0; step < 200; step++) {
        const roll = next()
        if (roll < 0.25 && threads.length) { const index = Math.floor(next() * threads.length); threads[index] = { ...threads[index]!, title: `T${step}` } }
        else if (roll < 0.35) threads.splice(Math.floor(next() * (threads.length + 1)), 0, agentThread({ id: `t${made++}` }))
        else if (roll < 0.45 && threads.length) threads.splice(Math.floor(next() * threads.length), 1)
        else if (roll < 0.55 && threads.length > 1) threads.reverse()
        threads = threads.map(thread => ({ ...thread }))
        if (next() < 0.05) { lose(); losing++ }
        const state = shell(threads), ok = next() > 0.05
        publish(state, ok)
        if (ok && losing > 0) losing--
        else if (ok) shown = state
        await new Promise(resolve => { setImmediate(resolve) })
        if (shown !== undefined) expect(delivered.at(-1)).toEqual(shown)
      }
    }
  })

  it('stays equal to main when broadcasts arrive while its read of the whole state is in flight', async () => {
    const settle = async (): Promise<void> => { for (let turn = 0; turn < 3; turn++) await new Promise(resolve => { setImmediate(resolve) }) }
    for (const seed of [3, 11, 99]) {
      const next = random(seed)
      const broadcaster = new AgentStateBroadcaster()
      let current: AgentState = shell([])
      let listener: ((raw: unknown) => void) | null = null
      // Main handles a read some time after the page asks, as `AGENT_GET` does: broadcasts sent before then reach the
      // page while it waits, measured from the base main held, and only those sent after it follow the answer.
      const reads: Array<() => void> = []
      const get = vi.fn(() => new Promise<AgentState>(resolve => { reads.push(() => { broadcaster.windowRead(); resolve(structuredClone(current)) }) }))
      const bridge = { get, command: vi.fn(), onState: (next: (raw: unknown) => void) => { listener = next; return () => { listener = null } } } as unknown as AgentWireBridge
      const delivered: AgentState[] = []
      wrapAgentBridge(bridge).onState(state => delivered.push(state))
      let threads: AgentThread[] = Array.from({ length: 5 }, (_, index) => agentThread({ id: `t${index}`, title: `T${index}` }))
      let made = threads.length, lost = 0
      for (let step = 0; step < 300; step++) {
        const roll = next()
        if (roll < 0.3 && threads.length) { const index = Math.floor(next() * threads.length); threads[index] = { ...threads[index]!, title: `T${step}` } }
        else if (roll < 0.4) threads.splice(Math.floor(next() * (threads.length + 1)), 0, agentThread({ id: `t${made++}` }))
        else if (roll < 0.5 && threads.length) threads.splice(Math.floor(next() * threads.length), 1)
        else if (roll < 0.55 && threads.length > 1) threads.reverse()
        threads = threads.map(thread => ({ ...thread }))
        const state = shell(threads)
        current = state
        const reached = next() > 0.08
        if (!reached) lost++
        broadcaster.send(state, payload => { if (reached) listener?.(structuredClone(payload)); return true })
        // Applied at once, unless the page is waiting on a read or this broadcast sent it to one.
        if (reached && reads.length === 0) expect(delivered.at(-1)).toEqual(state)
        if (reads.length > 0 && next() < 0.4) {
          for (const read of reads.splice(0)) read()
          await settle()
          // The answer is the newest state; nothing kept while it was in flight is shown after it.
          expect(delivered.at(-1)).toEqual(current)
          expect(reads).toHaveLength(0)
        }
      }
      for (const read of reads.splice(0)) read()
      await settle()
      const last = shell(threads.map(thread => ({ ...thread, title: `${thread.title} last` })))
      current = last
      broadcaster.send(last, payload => { listener?.(structuredClone(payload)); return true })
      // Measured from a broadcast the page lost, it sends the page to a read once more.
      for (const read of reads.splice(0)) read()
      await settle()
      expect(delivered.at(-1)).toEqual(last)
      // Each lost broadcast costs at most one read, and the complete broadcast after it settles the page again.
      expect(get.mock.calls.length).toBeLessThanOrEqual(lost)
    }
  })

  it('reads the whole state rather than deliver threads it cannot put back', async () => {
    const { delivered, subscribe, emit, get } = wire()
    subscribe()
    const base = shell([agentThread({ id: 'a' })])
    const payload = (threads: unknown): unknown => ({ ...base, host: { ...base.host, models: { revision: 1, models: MODELS }, threads } })
    emit(payload({ revision: 1, base: null, changed: base.host.threads }))
    expect(delivered).toHaveLength(1)
    for (const threads of [
      base.host.threads,
      { revision: 2, base: 9, changed: [] },
      { revision: 2, base: 1, changed: [agentThread({ id: 'new' })] },
      { revision: 2, base: 1, changed: [], removed: ['missing'], order: [] },
      { revision: 2, base: 1, changed: [], order: ['a', 'a'] },
      { revision: 2, base: 1, changed: [], order: ['b'] },
      { revision: 2, base: 1, changed: [], order: [] },
    ]) {
      get.mockClear()
      const before = delivered.length
      emit(payload(threads))
      expect(delivered).toHaveLength(before)
      expect(get).toHaveBeenCalledTimes(1)
      // The read answers with the whole state, and only once it has settled does the next broadcast get its own look.
      await vi.waitFor(() => expect(delivered).toHaveLength(before + 1))
      await new Promise(resolve => { setImmediate(resolve) })
    }
  })
})

describe('kept parts (ADR-0028, October 30)', () => {
  // As the router builds it: every part a new object on every publish, holding what it held.
  const rebuilt = (state: AgentState, threads: AgentThread[]): AgentState => ({ ...structuredClone(state), host: { ...structuredClone(state.host), threads } })

  it('leaves out each part that did not change, and the page puts back the very part it holds', () => {
    const { sent, delivered, subscribe, publish: send, get } = wire()
    subscribe()
    const a = agentThread({ id: 'a', title: 'A' })
    const first = { ...shell([a]), activeThreadId: 'a' }
    send(first)
    expect(sent[0]).not.toHaveProperty('kept')
    const second = rebuilt(first, [{ ...a, status: 'running' }])
    send(second)
    expect(sent[1]).not.toHaveProperty('configuration')
    expect(sent[1]!.kept).toEqual(expect.arrayContaining(['configuration', 'activeThreadId']))
    expect(sent[1]!.host).not.toHaveProperty('projects')
    expect(sent[1]!.host.kept).toEqual(expect.arrayContaining(['projects', 'capabilities']))
    expect(sent[1]!.host.threads.changed.map(thread => thread.status)).toEqual(['running'])
    expect(delivered[1]).toEqual(second)
    expect(delivered[1]!.configuration).toBe(delivered[0]!.configuration)
    expect(delivered[1]!.host.projects).toBe(delivered[0]!.host.projects)
    // A part that changed crosses whole, and the rest stays kept.
    const third = { ...rebuilt(second, second.host.threads), activeThreadId: null }
    send(third)
    expect(sent[2]).toHaveProperty('activeThreadId', null)
    expect(sent[2]!.kept).not.toContain('activeThreadId')
    expect(delivered[2]).toEqual(third)
    expect(get).not.toHaveBeenCalled()
  })

  it('sends every part after the window read the whole state, and reads it whole for kept parts it does not hold', async () => {
    const { broadcaster, sent, delivered, subscribe, publish: send, lose, get } = wire()
    subscribe()
    const a = agentThread({ id: 'a' })
    send(shell([a]))
    broadcaster.windowRead()
    send(rebuilt(shell([a]), [a]))
    expect(sent[1]).not.toHaveProperty('kept')
    expect(sent[1]!.host).not.toHaveProperty('kept')
    // A broadcast measured from one the page did not apply cannot have its kept parts put back.
    const lost = rebuilt(shell([a]), [{ ...a, title: 'Lost' }])
    lose(); send(lost)
    const after = rebuilt(lost, [{ ...a, title: 'After' }])
    send(after)
    expect(sent[2]!.kept?.length).toBeGreaterThan(0)
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(delivered.at(-1)).toEqual(after))
  })
})

describe('createThreadReassembly', () => {
  it('changes nothing it holds for a broadcast it cannot apply', () => {
    const reassemble = createThreadReassembly()
    const a = agentThread({ id: 'a' })
    expect(reassemble({ revision: 1, base: null, changed: [a] })).toEqual([a])
    expect(reassemble({ revision: 2, base: 1, changed: [agentThread({ id: 'b' })] })).toBeUndefined()
    const renamed = { ...a, title: 'Renamed' }
    expect(reassemble({ revision: 3, base: 1, changed: [renamed] })).toEqual([renamed])
  })

  it('handles 0, 1, 2, and 3+ in-place updates with ascending lastReplaced and isolated copies', () => {
    const reassemble = createThreadReassembly()
    const a = agentThread({ id: 'a', title: 'A' })
    const b = agentThread({ id: 'b', title: 'B' })
    const c = agentThread({ id: 'c', title: 'C' })
    const d = agentThread({ id: 'd', title: 'D' })
    const input = [a, b, c, d]
    const seeded = reassemble({ revision: 1, base: null, changed: input })!
    // Mutating caller input or returned array does not corrupt held state.
    input.push(agentThread({ id: 'extra' }))
    seeded.pop()
    expect(reassemble.current()).toEqual([a, b, c, d])
    expect(reassemble.lastReplaced()).toBeUndefined()

    // 0 changed records (with empty removed array) keeps order and sets lastReplaced to [].
    expect(reassemble({ revision: 2, base: 1, changed: [], removed: [] })).toEqual([a, b, c, d])
    expect(reassemble.lastReplaced()).toEqual([])

    // 1 changed record updates in place and keeps unchanged object identity.
    const b2 = { ...b, title: 'B2' }
    const afterOne = reassemble({ revision: 3, base: 2, changed: [b2] })!
    expect(afterOne).toEqual([a, b2, c, d])
    expect(afterOne[0]).toBe(a)
    expect(afterOne[1]).toBe(b2)
    expect(reassemble.lastReplaced()).toEqual([1])

    // 2 changed records in reverse order still yield ascending lastReplaced.
    const d2 = { ...d, title: 'D2' }
    const a2 = { ...a, title: 'A2' }
    const afterTwo = reassemble({ revision: 4, base: 3, changed: [d2, a2] })!
    expect(afterTwo).toEqual([a2, b2, c, d2])
    expect(reassemble.lastReplaced()).toEqual([0, 3])

    // 3+ changed records in arbitrary order yield ascending lastReplaced; duplicates are rejected without mutating held.
    const c2 = { ...c, title: 'C2' }
    expect(reassemble({ revision: 5, base: 4, changed: [c2, c2] })).toBeUndefined()
    expect(reassemble({ revision: 5, base: 4, changed: [d2, c2, d2] })).toBeUndefined()
    expect(reassemble.lastReplaced()).toEqual([0, 3])

    const a3 = { ...a2, title: 'A3' }
    const b3 = { ...b2, title: 'B3' }
    const afterThree = reassemble({ revision: 5, base: 4, changed: [c2, a3, b3] })!
    expect(afterThree).toEqual([a3, b3, c2, d2])
    expect(reassemble.lastReplaced()).toEqual([0, 1, 2])

    // peek does not advance revision or overwrite held state or lastReplaced.
    const d3 = { ...d2, title: 'D3' }
    const peeked = reassemble.peek({ revision: 6, base: 5, changed: [d3, a2] })!
    expect(peeked).toEqual([a2, b3, c2, d3])
    expect(reassemble.current()).toEqual([a3, b3, c2, d2])
    expect(reassemble.lastReplaced()).toEqual([0, 1, 2])
  })

  it('handles reorders, removals, additions, duplicate-ID base seeds, and peekOnArrival', async () => {
    const reassemble = createThreadReassembly()
    const a = agentThread({ id: 'a', title: 'A' })
    const b = agentThread({ id: 'b', title: 'B' })
    const c = agentThread({ id: 'c', title: 'C' })

    // Duplicate IDs in a base:null seed reject an in-place delta and allow an order delta that deduplicates.
    expect(reassemble({ revision: 1, base: null, changed: [a, { ...a, title: 'A2' }] })).toHaveLength(2)
    expect(reassemble({ revision: 2, base: 1, changed: [] })).toBeUndefined()
    const deduped = reassemble({ revision: 2, base: 1, changed: [b], order: ['a', 'b'] })!
    expect(deduped.map(t => `${t.id}:${t.title}`)).toEqual(['a:A2', 'b:B'])
    expect(reassemble.lastReplaced()).toBeUndefined()

    // Reorder + add + remove clears lastReplaced and isolates caller order mutations.
    const nextOrder = ['c', 'a']
    const reordered = reassemble({ revision: 3, base: 2, changed: [c], removed: ['b'], order: nextOrder })!
    nextOrder.push('mutated')
    expect(reordered).toEqual([c, { ...a, title: 'A2' }])
    expect(reassemble.lastReplaced()).toBeUndefined()

    // peekOnArrival waits for revision 4 and resolves via the fast path once revision 4 lands.
    const c2 = { ...c, title: 'C2' }
    const a3 = { ...a, title: 'A3' }
    const waiting = reassemble.peekOnArrival({ revision: 5, base: 4, changed: [a3] }, 500)
    expect(reassemble({ revision: 4, base: 3, changed: [c2] })).toEqual([c2, { ...a, title: 'A2' }])
    await expect(waiting).resolves.toEqual([c2, a3])
    expect(reassemble.current()).toEqual([c2, { ...a, title: 'A2' }])
  })
})

describe('createStateSharing with records the page hands back', () => {
  it('meets a record it reconciled before by identity, and still answers with what it was handed', () => {
    const share = createStateSharing()
    const shown = { threads: [agentThread({ id: 'a', title: 'A' }), agentThread({ id: 'b', title: 'B' })] }
    // The page holds the records of a broadcast; equal to what is shown, but not the same objects.
    const held = structuredClone(shown.threads)
    const first = share(shown, { threads: [...held] })
    expect(first).toBe(shown)
    // The next broadcast hands back the same held records: the result is the state already shown.
    expect(share(first, { threads: [...held] })).toBe(shown)
    // Against a state shown since that differs, a remembered record is still answered with what it holds.
    const renamed = { threads: [{ ...shown.threads[0]!, title: 'Renamed' }, shown.threads[1]!] }
    const after = share(renamed, { threads: [...held] })
    expect(after).toEqual({ threads: held })
    expect(after.threads[1]).toBe(shown.threads[1])
  })
})
