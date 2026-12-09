// @vitest-environment node
/**
 * The arithmetic of the detail stream: what a delta may say, what it refuses to say, and what a window
 * holds after applying one.
 */
import { describe, expect, it } from 'vitest'
import { agentActivitySignature, applyAgentThreadDetailDelta, diffAgentThreadDetail, diffAgentThreadDetailWithApplied, foldAgentThreadDetailUpdates, mergeAgentThreadDetailUpdates, withAppendsWhole } from '../../../src/shared/agentThreadDetail'
import type { AgentActivity } from '../../../src/shared/agentActivity'
import type { AgentActivityDelta, AgentMessage, AgentThreadDetail, AgentThreadDetailDelta, AgentThreadDetailUpdate } from '../../../src/shared/agents'

const message = (id: string, text: string): AgentMessage =>
  ({ id, role: 'assistant', text, createdAt: '2026-01-01T00:00:00.000Z' })
const record = (id: string, patch: Partial<AgentActivity> = {}): AgentActivity =>
  ({ id, turnId: 'turn', sequence: 1, kind: 'command', status: 'running', title: 'npm test', ...patch })
const base = (messages: AgentMessage[], activities?: AgentActivity[]): AgentThreadDetail =>
  ({ threadId: 'workshop', revision: 4, messages, ...(activities === undefined ? {} : { activities }) })

describe('applying a delta', () => {
  it('keeps whether older messages wait in the store, which no delta says, with records or without (#1990)', () => {
    for (const held of [base([message('a', 'Pick')]), base([message('a', 'Pick')], [record('build')])]) {
      const longer = { ...held, earlierAvailable: true }
      const told = { threadId: 'workshop', baseRevision: 4, revision: 6, messageDeltas: [], activityDeltas: [] }
      expect(applyAgentThreadDetailDelta(longer, told)).toEqual({ ...longer, revision: 6 })
      expect(applyAgentThreadDetailDelta(longer, { ...told, messageDeltas: [{ message: message('b', 'Indigo') }] })?.earlierAvailable).toBe(true)
      expect(applyAgentThreadDetailDelta(held, told)).not.toHaveProperty('earlierAvailable')
    }
  })
})

describe('diffing the detail of one thread', () => {
  it('says a streaming message grew by a suffix', () => {
    const held = base([message('a', 'Pick'), message('b', 'Indigo')])
    const delta = diffAgentThreadDetail(held, { messages: [message('a', 'Pick'), message('b', 'Indigo it is.')] }, 5)
    expect(delta).toMatchObject({ baseRevision: 4, revision: 5, messageDeltas: [{ id: 'b', appendText: ' it is.' }] })
  })

  it('sends the whole message when the text was rewritten rather than extended', () => {
    const held = base([message('a', 'Indigo')])
    const delta = diffAgentThreadDetail(held, { messages: [message('a', 'Copper')] }, 5)!
    expect(delta.messageDeltas).toEqual([{ message: message('a', 'Copper') }])
  })

  it('refuses a history whose messages were removed or reordered', () => {
    const held = base([message('a', 'One'), message('b', 'Two')])
    expect(diffAgentThreadDetail(held, { messages: [message('a', 'One')] }, 5)).toBeNull()
    expect(diffAgentThreadDetail(held, { messages: [message('b', 'Two'), message('a', 'One')] }, 5)).toBeNull()
  })

  it('refuses a thread whose activity has appeared or gone away entirely', () => {
    expect(diffAgentThreadDetail(base([]), { messages: [], activities: [record('one')] }, 5)).toBeNull()
    expect(diffAgentThreadDetail(base([], []), { messages: [] }, 5)).toBeNull()
  })

  it('carries an activity record as it now stands, and the id of one that has gone', () => {
    const held = base([], [record('one'), record('two')])
    const delta = diffAgentThreadDetail(held, { messages: [], activities: [record('two', { status: 'completed' })] }, 5)!
    expect(delta.activityDeltas).toEqual([{ id: 'one', removed: true }, { record: record('two', { status: 'completed' }) }])
  })

  it('carries task classification changes without changing the historical identity or status', () => {
    const old = record('agent', { kind: 'subagent', status: 'completed' })
    const held = base([], [old])
    const next = { ...old, taskUpdatesExcluded: true }
    const delta = diffAgentThreadDetail(held, { messages: [], activities: [next] }, 5)!
    expect(delta.activityDeltas).toEqual([{ record: next }])
    expect(applyAgentThreadDetailDelta(held, delta)?.activities).toEqual([next])
  })

  it('carries a failed change that is now known to be denied, though its status stays failed (#2159)', () => {
    const old = record('change', { kind: 'file-change', status: 'failed', title: 'File changes' })
    const held = base([], [old])
    const next = { ...old, denied: true as const }
    const delta = diffAgentThreadDetail(held, { messages: [], activities: [next] }, 5)!
    expect(delta.activityDeltas).toEqual([{ record: next }])
    expect(applyAgentThreadDetailDelta(held, delta)?.activities).toEqual([next])
  })

  it('carries a change whose diff changed form at the same length, as an edit placed on its lines (parity slice 5)', () => {
    const reported = '--- before\nab\n+++ after\ncd\n', placed = '@@ -3,2 +3,2 @@\n-ab\n+cd\n---'
    expect(placed.length).toBe(reported.length)
    const old = record('edit', { kind: 'file-change', status: 'completed', title: 'File a.ts', changes: [{ path: 'a.ts', kind: 'edit', diff: reported }] })
    const held = base([], [old])
    const next = { ...old, changes: [{ path: 'a.ts', kind: 'edit', diff: placed }] }
    const delta = diffAgentThreadDetail(held, { messages: [], activities: [next] }, 5)!
    expect(delta.activityDeltas).toEqual([{ record: next }])
  })

  it('carries a turn on the user’s own server that is tried again or let down while its status stays the same (ADR-0124)', () => {
    const server = { name: 'Sparks', model: 'DeepSeek V4.1 Flash', host: 'spark-head:8888' }
    const old = record('turn', { kind: 'turn', title: 'Working', ownServer: server })
    for (const ownServer of [{ ...server, attempt: 1, attempts: 10 }, { ...server, attempt: 3, attempts: 10 }]) {
      const next = { ...old, ownServer }
      const delta = diffAgentThreadDetail(base([], [old]), { messages: [], activities: [next] }, 5)!
      expect(delta.activityDeltas).toEqual([{ record: next }])
    }
    const failed = { ...old, status: 'failed' as const, ownServer: { ...server, failure: 'unreachable' as const } }
    expect(diffAgentThreadDetail(base([], [{ ...failed, ownServer: { ...server, failure: 'timeout' } }]), { messages: [], activities: [failed] }, 5)!.activityDeltas).toEqual([{ record: failed }])
  })

  it('copies what it carries, so the snapshot it builds never references the live thread', () => {
    const live = message('a', 'Indigo it is.')
    const delta = diffAgentThreadDetail(base([]), { messages: [live] }, 5)!
    expect(delta.messageDeltas[0]).toEqual({ message: live })
    expect((delta.messageDeltas[0] as { message: AgentMessage }).message).not.toBe(live)
  })
})

describe('applying a delta', () => {
  it('replaces only the message that changed', () => {
    const held = base([message('a', 'Pick'), message('b', 'Indigo')])
    const applied = applyAgentThreadDetailDelta(held, { threadId: 'workshop', baseRevision: 4, revision: 5,
      messageDeltas: [{ id: 'b', appendText: ' it is.' }], activityDeltas: [] })!
    expect(applied.messages[0]).toBe(held.messages[0])
    expect(applied.messages[1]).not.toBe(held.messages[1])
    expect(applied.messages[1]!.text).toBe('Indigo it is.')
    expect(applied.revision).toBe(5)
  })

  it('keeps an updated record in its place and puts a new one at the end', () => {
    const held = base([], [record('one'), record('two')])
    const applied = applyAgentThreadDetailDelta(held, { threadId: 'workshop', baseRevision: 4, revision: 5,
      messageDeltas: [], activityDeltas: [{ record: record('one', { status: 'completed' }) }, { record: record('three') }] })!
    expect(applied.activities!.map(item => item.id)).toEqual(['one', 'two', 'three'])
    expect(applied.activities![1]).toBe(held.activities![1])
  })

  it('refuses a delta measured from another revision or another thread', () => {
    const held = base([message('a', 'Pick')])
    const delta = { threadId: 'workshop', baseRevision: 3, revision: 5, messageDeltas: [], activityDeltas: [] }
    expect(applyAgentThreadDetailDelta(held, delta)).toBeNull()
    expect(applyAgentThreadDetailDelta(held, { ...delta, baseRevision: 4, threadId: 'docs' })).toBeNull()
  })
})

describe('merging two updates for one thread', () => {
  it('makes two appends to one message into one', () => {
    const first = { threadId: 'workshop', baseRevision: 1, revision: 2, messageDeltas: [{ id: 'a', appendText: ' one' }], activityDeltas: [] }
    const merged = mergeAgentThreadDetailUpdates(first, { ...first, baseRevision: 2, revision: 3, messageDeltas: [{ id: 'a', appendText: ' two' }] })
    expect(merged).toMatchObject({ baseRevision: 1, revision: 3, messageDeltas: [{ id: 'a', appendText: ' one two' }] })
  })

  it('keeps only the newest state of a record updated twice', () => {
    const first = { threadId: 'workshop', baseRevision: 1, revision: 2, messageDeltas: [], activityDeltas: [{ record: record('one', { output: 'a' }) }] }
    const merged = mergeAgentThreadDetailUpdates(first, { ...first, baseRevision: 2, revision: 3, activityDeltas: [{ record: record('one', { output: 'ab' }) }] })
    expect(merged).toMatchObject({ activityDeltas: [{ record: { output: 'ab' } }] })
  })

  it('will not merge a delta that does not follow the one waiting, or one carrying a removal', () => {
    const first = { threadId: 'workshop', baseRevision: 1, revision: 2, messageDeltas: [], activityDeltas: [] }
    expect(mergeAgentThreadDetailUpdates(first, { ...first, baseRevision: 7, revision: 8 })).toBeNull()
    expect(mergeAgentThreadDetailUpdates(first, { ...first, baseRevision: 2, revision: 3, activityDeltas: [{ id: 'one', removed: true }] })).toBeNull()
  })
})

describe('folding updates a host holds for a client that reads slowly (#1089)', () => {
  /** A seeded sequence, so a failure names the same deltas every run. */
  const random = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31 }

  it('folds any run of deltas, removals among them, into one that applies to the same history', () => {
    for (const seed of [1, 7, 42, 1089]) {
      const next = random(seed)
      const start = base([message('reply', 'Hi')], Array.from({ length: 5 }, (_, index) => record('r' + index)))
      let stepped: AgentThreadDetail = start
      let folded: AgentThreadDetailUpdate | null = null
      for (let revision = 5; revision < 205; revision++) {
        const present = stepped.activities!.map(item => item.id)
        const activityDeltas: AgentActivityDelta[] = []
        // Remove a record or two, often the oldest as a long thread's window does, and add or update others, some of them
        // records removed earlier.
        // As a diff does, a delta names each record once.
        const named = new Set<string>()
        const name = (id: string): boolean => !named.has(id) && named.add(id) !== undefined
        if (present.length > 0 && next() < 0.6 && name(present[0]!)) activityDeltas.push({ id: present[0]!, removed: true })
        const other = present[Math.floor(next() * present.length)]
        if (other !== undefined && next() < 0.3 && name(other)) activityDeltas.push({ id: other, removed: true })
        for (let count = Math.floor(next() * 3); count > 0; count--) {
          const id = 'r' + Math.floor(next() * 12)
          if (name(id)) activityDeltas.push({ record: record(id, { title: 'at ' + revision }) })
        }
        const delta: AgentThreadDetailDelta = { threadId: 'workshop', baseRevision: revision - 1, revision, activityDeltas,
          messageDeltas: next() < 0.5 ? [{ id: 'reply', appendText: ' ' + revision }] : [] }
        stepped = applyAgentThreadDetailDelta(stepped, delta)!
        folded = folded === null ? delta : foldAgentThreadDetailUpdates(folded, delta)
        expect(folded).not.toBeNull()
      }
      expect(applyAgentThreadDetailDelta(start, folded as AgentThreadDetailDelta)).toEqual(stepped)
      // A record has at most a removal and then an upsert in the fold, however many deltas named it.
      const entries = new Map<string, number>()
      for (const item of (folded as AgentThreadDetailDelta).activityDeltas) { const id = 'record' in item ? item.record.id : item.id; entries.set(id, (entries.get(id) ?? 0) + 1) }
      expect(Math.max(...entries.values())).toBeLessThanOrEqual(2)
    }
  })

  it('takes a delta into a whole it follows, and folds nothing that does not follow', () => {
    const whole = base([message('a', 'Pick')], [record('one')])
    const delta: AgentThreadDetailDelta = { threadId: 'workshop', baseRevision: 4, revision: 5, messageDeltas: [{ id: 'a', appendText: ' one' }], activityDeltas: [{ id: 'one', removed: true }] }
    expect(foldAgentThreadDetailUpdates(whole, delta)).toEqual({ threadId: 'workshop', revision: 5, messages: [message('a', 'Pick one')], activities: [] })
    expect(foldAgentThreadDetailUpdates(delta, { ...delta, baseRevision: 9, revision: 10 })).toBeNull()
  })
})

// A record that changed at the end of a long thread, as a tool's output grows, was diffed and applied by reading every
// record of the thread into maps (#1248): the work grew with the thread's length, not with what changed.
describe('a change at the end of a long thread', () => {
  /** Records whose IDs count each read, a measure of the records the diff and the apply look at. */
  const counted = (count: number, reads: { ids: number }): AgentActivity[] => Array.from({ length: count }, (_, position) => {
    const record = { turnId: 't', sequence: position, kind: 'command', status: 'completed', title: `Command ${position}`, output: `${position}` } as AgentActivity
    Object.defineProperty(record, 'id', { enumerable: true, get: () => { reads.ids++; return `a${position}` } })
    return Object.freeze(record)
  })
  const readsFor = (count: number): { ids: number; whole: number; delta: AgentThreadDetailDelta } => {
    const reads = { ids: 0 }
    const activities = counted(count, reads)
    Object.freeze(activities)
    const base: AgentThreadDetail = { threadId: 'thread', revision: 1, messages: [message('m', 'Hi')], activities }
    const last = activities.at(-1)!
    const grown = Object.freeze({ ...last, id: last.id, output: `${last.output} and more` })
    const next = [...activities.slice(0, -1), grown]
    Object.freeze(next)
    reads.ids = 0
    const delta = diffAgentThreadDetail(base, { messages: base.messages, activities: next }, 2)!
    applyAgentThreadDetailDelta(base, delta)
    const ids = reads.ids
    // What a socket client is sent instead: the grown record whole, found in the history the delta leads to.
    reads.ids = 0
    withAppendsWhole(delta, next)
    return { ids, whole: reads.ids, delta }
  }

  it('reads the same few records with 200 records as with 2,000', () => {
    const short = readsFor(200), long = readsFor(2_000)
    expect(long.delta.activityDeltas).toEqual([{ id: 'a1999', appendOutput: ' and more' }])
    expect(long.ids).toBe(short.ids)
    expect(long.ids).toBeLessThan(20)
    expect(long.whole).toBe(short.whole)
    expect(long.whole).toBeLessThan(5)
  })
})

// A running command's record was sent whole for every chunk of output it grew by, so a 24 KB log crossed to the window as
// about 750 KB (October 30). The window is sent what the output or text grew by; every other reader the record whole.
describe('a record whose output or text only grew', () => {
  const grows = (before: Partial<AgentActivity>, after: Partial<AgentActivity>) =>
    diffAgentThreadDetail(base([], [record('build', before)]), { messages: [], activities: [record('build', after)] }, 5)!

  it('is sent as what its output, its text or both grew by', () => {
    expect(grows({ output: 'npm test\n' }, { output: 'npm test\n12 passed\n' }).activityDeltas).toEqual([{ id: 'build', appendOutput: '12 passed\n' }])
    expect(grows({ text: 'Reading' }, { text: 'Reading the log' }).activityDeltas).toEqual([{ id: 'build', appendText: ' the log' }])
    expect(grows({ output: 'a', text: 'b' }, { output: 'ab', text: 'bc' }).activityDeltas).toEqual([{ id: 'build', appendOutput: 'b', appendText: 'c' }])
  })

  it('is sent whole when anything else changed with it, or the output was rewritten, cut or begun', () => {
    const wholeRecord = (before: Partial<AgentActivity>, after: Partial<AgentActivity>) =>
      expect(grows(before, after).activityDeltas).toEqual([{ record: record('build', after) }])
    wholeRecord({ output: 'a' }, { output: 'ab', status: 'completed' })
    wholeRecord({ output: 'abc' }, { output: 'xbcd' })
    wholeRecord({ output: 'abc' }, { output: 'ab' })
    wholeRecord({}, { output: 'a' })
    wholeRecord({ output: 'a' }, { output: 'ab', text: 'rewritten' })
    // The signature tells these apart only by length; an append would leave the window with the old value at the new revision.
    wholeRecord({ kind: 'plan', text: 'Next', steps: [{ text: 'Test A', status: 'pending' }] }, { kind: 'plan', text: 'Next step', steps: [{ text: 'Test B', status: 'pending' }] })
    wholeRecord({ output: 'a', title: 'npm test' }, { output: 'ab', title: 'npm lint' })
    wholeRecord({ output: 'a', changes: [{ path: 'a.ts', kind: 'edit' }] }, { output: 'ab', changes: [{ path: 'b.ts', kind: 'edit' }] })
    wholeRecord({ output: 'a', command: 'npm test' }, { output: 'ab', command: 'npm lint' })
    // A nested part rebuilt with the same values is no change.
    const steps = (): AgentActivity['steps'] => [{ text: 'Test A', status: 'pending' }]
    expect(grows({ kind: 'plan', text: 'Next', steps: steps() }, { kind: 'plan', text: 'Next step', steps: steps() }).activityDeltas).toEqual([{ id: 'build', appendText: ' step' }])
  })

  it('leaves the window holding the record it would have been sent whole, and every other record as it was', () => {
    const held = base([], [record('one'), record('build', { output: 'a' })])
    const delta = diffAgentThreadDetail(held, { messages: [], activities: [record('one'), record('build', { output: 'abc' })] }, 5)!
    const applied = applyAgentThreadDetailDelta(held, delta)!
    expect(applied.activities).toEqual([record('one'), record('build', { output: 'abc' })])
    expect(applied.activities![0]).toBe(held.activities![0])
    expect(held.activities![1]!.output).toBe('a')
    // Many records at once take the other path through the apply; it gives the same answer.
    const many = base([], Array.from({ length: 12 }, (_, index) => record(`r${index}`, { output: 'x' })))
    const grown = many.activities!.map(item => ({ ...item, output: 'xy' }))
    const manyDelta = diffAgentThreadDetail(many, { messages: [], activities: grown }, 5)!
    expect(manyDelta.activityDeltas).toHaveLength(12)
    expect(applyAgentThreadDetailDelta(many, manyDelta)!.activities).toEqual(grown)
  })

  it('cannot be applied to a detail that does not hold the record', () => {
    const delta: AgentThreadDetailDelta = { threadId: 'workshop', baseRevision: 4, revision: 5, messageDeltas: [], activityDeltas: [{ id: 'build', appendOutput: 'b' }] }
    expect(applyAgentThreadDetailDelta(base([], [record('one')]), delta)).toBeNull()
  })

  it('joins appends that wait together, and an append to the whole record waiting ahead of it', () => {
    const first = { threadId: 'workshop', baseRevision: 1, revision: 2, messageDeltas: [], activityDeltas: [{ id: 'build', appendOutput: 'b' }] as AgentActivityDelta[] }
    const second = { ...first, baseRevision: 2, revision: 3, activityDeltas: [{ id: 'build', appendOutput: 'c', appendText: 'Note' }] }
    expect(mergeAgentThreadDetailUpdates(first, second)).toMatchObject({ revision: 3, activityDeltas: [{ id: 'build', appendOutput: 'bc', appendText: 'Note' }] })
    const whole = { ...first, activityDeltas: [{ record: record('build', { output: 'ab' }) }] }
    expect(mergeAgentThreadDetailUpdates(whole, second)).toMatchObject({ activityDeltas: [{ record: { id: 'build', output: 'abc', text: 'Note' } }] })
    expect(foldAgentThreadDetailUpdates(first, second)).toMatchObject({ activityDeltas: [{ id: 'build', appendOutput: 'bc', appendText: 'Note' }] })
    // A whole record after an append replaces it.
    expect(mergeAgentThreadDetailUpdates(first, { ...second, activityDeltas: [{ record: record('build', { status: 'completed' }) }] }))
      .toMatchObject({ activityDeltas: [{ record: { status: 'completed' } }] })
  })

  it('folds any run of appends, removals and whole records into one that applies to the same history', () => {
    let seed = 7
    const next = (): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
    let appends = 0
    for (let run = 0; run < 100; run++) {
      const start = base([], [record('r0', { output: '' }), record('r1', { output: 'x' })])
      let stepped = start
      let folded: AgentThreadDetailUpdate | null = null
      for (let revision = 5; revision < 13; revision++) {
        const activities = stepped.activities!.flatMap(item => next() < 0.15 ? [] : [next() < 0.6 && item.output !== undefined
          ? { ...item, output: item.output + String.fromCharCode(97 + Math.floor(next() * 26)) } : next() < 0.2 ? { ...item, title: 'at ' + revision } : item])
        for (let count = Math.floor(next() * 2); count > 0; count--) {
          const id = 'r' + Math.floor(next() * 6)
          if (!activities.some(item => item.id === id)) activities.push(record(id, { output: '' }))
        }
        const delta = diffAgentThreadDetail({ ...stepped, revision: revision - 1 }, { messages: [], activities }, revision)
        if (delta === null) break
        appends += delta.activityDeltas.filter(item => !('record' in item) && !('removed' in item)).length
        stepped = applyAgentThreadDetailDelta({ ...stepped, revision: revision - 1 }, delta)!
        folded = folded === null ? delta : foldAgentThreadDetailUpdates(folded, delta)
        expect(folded).not.toBeNull()
      }
      if (folded !== null) expect(applyAgentThreadDetailDelta({ ...start, revision: (folded as AgentThreadDetailDelta).baseRevision }, folded as AgentThreadDetailDelta)!.activities).toEqual(stepped.activities)
    }
    expect(appends).toBeGreaterThan(100)
  })

  it('is sent to any reader other than the window as the record whole, read from the history the delta takes it to', () => {
    const held = base([], [record('one'), record('build', { output: 'a' })])
    const now = [record('one'), record('build', { output: 'abc' })]
    const delta = diffAgentThreadDetail(held, { messages: [], activities: now }, 5)!
    const expanded = withAppendsWhole(delta, now)!
    expect(expanded.activityDeltas).toEqual([{ record: record('build', { output: 'abc' }) }])
    expect((expanded.activityDeltas[0] as { record: AgentActivity }).record).not.toBe(now[1])
    expect(applyAgentThreadDetailDelta(held, expanded)).toEqual(applyAgentThreadDetailDelta(held, delta))
    // A delta with no append in it is handed on as it is.
    const plain: AgentThreadDetailDelta = { ...delta, activityDeltas: [{ id: 'one', removed: true }] }
    expect(withAppendsWhole(plain, now)).toBe(plain)
    // A history without the record cannot say it whole; the reader misses the update and reads the thread whole after it.
    expect(withAppendsWhole(delta, [record('one')])).toBeNull()
  })
})

describe('hot-path parity for signatures, message deltas, and single-tail diffs', () => {
  it('produces byte-for-byte identical agentActivitySignature values across minimal and full records', () => {
    const referenceSignature = (item: AgentActivity): string => {
      const sz = (v: string | undefined): number => (v === undefined ? -1 : v.length)
      return [
        item.turnId, item.sequence, item.afterMessageId ?? '', item.parentId ?? '', item.kind, item.status,
        item.title.length, sz(item.text), sz(item.command), sz(item.cwd), sz(item.output), sz(item.error),
        item.exitCode ?? '', item.startedAt ?? '', item.completedAt ?? '', item.timingSource ?? '', item.durationMs ?? '',
        item.context?.before ?? '', item.context?.after ?? '', item.truncated === true ? '1' : '', item.taskUpdatesExcluded === true ? '1' : '',
        item.denied === true ? '1' : '',
        (item.changes ?? []).map(c => `${c.path.length}:${c.kind.length}:${sz(c.diff)}:${c.diff?.slice(0, 3) ?? ''}`).join('~'),
        (item.steps ?? []).map(s => `${s.text.length}:${s.status}:${sz(s.active)}`).join('~'),
        (item.agents ?? []).map(a => `${a.id}:${a.status}:${sz(a.message)}`).join('~'),
        ...item.media ? [item.media.map(m => m.callouts ? `${m.digest}:${m.callouts.length}` : m.digest).join('~')] : [],
        ...item.generates ? [item.generates] : [],
        ...item.cut ? [`${item.cut.output ?? ''}:${item.cut.text ?? ''}:${(item.cut.diffs ?? []).map(d => `${d.index}=${d.bytes}`).join(',')}`] : [],
        ...item.ownServer ? [`${item.ownServer.name.length}:${item.ownServer.model.length}:${item.ownServer.host.length}:${item.ownServer.attempt ?? ''}:${item.ownServer.attempts ?? ''}:${item.ownServer.failure ?? ''}`] : [],
      ].join('|')
    }
    const samples: AgentActivity[] = [
      record('min'),
      record('empty-arrays', { changes: [], steps: [], agents: [], media: [], cut: { diffs: [] } }),
      record('full', {
        afterMessageId: 'm-1',
        parentId: 'p-1',
        kind: 'file-change',
        status: 'failed',
        text: 'note',
        command: 'npm test',
        cwd: '/repo',
        output: 'out',
        error: 'err',
        exitCode: 1,
        startedAt: '2026-12-08T00:00:00.000Z',
        completedAt: '2026-12-08T00:00:05.000Z',
        timingSource: 'provider',
        durationMs: 5000,
        context: { before: 100, after: 200 },
        truncated: true,
        taskUpdatesExcluded: true,
        denied: true,
        changes: [
          { path: 'a.ts', kind: 'edit', diff: '@@ -1 +1 @@\n-a\n+b' },
          { path: 'b.ts', kind: 'create' },
        ],
        steps: [
          { text: 'Build', status: 'completed' },
          { text: 'Test', status: 'running', active: 'Running tests' },
        ],
        agents: [
          { id: 'sub-1', status: 'running', message: 'Scanning' },
          { id: 'sub-2', status: 'completed' },
        ],
        media: [
          { digest: 'dig-1' } as unknown as NonNullable<AgentActivity['media']>[number],
          { digest: 'dig-2', callouts: [{ x: 1, y: 2 }] } as unknown as NonNullable<AgentActivity['media']>[number],
        ],
        generates: 'image',
        cut: { output: 9999, text: 444, diffs: [{ index: 0, bytes: 1200 }, { index: 1, bytes: 800 }] },
        ownServer: { name: 'Sparks', model: 'DeepSeek', host: 'spark:8888', attempt: 2, attempts: 5, failure: 'timeout' },
      }),
    ]
    for (const sample of samples) {
      expect(agentActivitySignature(sample), sample.id).toBe(referenceSignature(sample))
    }
  })

  it('handles frozen vs unfrozen empty message deltas, >8 message/activity map paths, and duplicate IDs', () => {
    const unfrozenMessages = [message('m0', 'a'), message('m1', 'b')]
    const unfrozenBase = base(unfrozenMessages, [record('a0')])
    const noMsgDelta: AgentThreadDetailDelta = { threadId: 'workshop', baseRevision: 4, revision: 5, messageDeltas: [], activityDeltas: [] }
    const fromUnfrozen = applyAgentThreadDetailDelta(unfrozenBase, noMsgDelta)!
    expect(fromUnfrozen.messages).not.toBe(unfrozenMessages)
    expect(fromUnfrozen.messages).toEqual(unfrozenMessages)

    const frozenMessages = Object.freeze([message('m0', 'a'), message('m1', 'b')])
    const frozenBase = base(frozenMessages as AgentMessage[], [record('a0')])
    const fromFrozen = applyAgentThreadDetailDelta(frozenBase, noMsgDelta)!
    expect(fromFrozen.messages).toBe(frozenMessages)

    // Duplicate message ID updates the last occurrence, matching Map insertion order.
    const dupBase = base([message('dup', 'first'), message('dup', 'second')])
    const dupApplied = applyAgentThreadDetailDelta(dupBase, {
      threadId: 'workshop', baseRevision: 4, revision: 5,
      messageDeltas: [{ id: 'dup', appendText: '!' }], activityDeltas: [],
    })!
    expect(dupApplied.messages.map(m => m.text)).toEqual(['first', 'second!'])
    expect(applyAgentThreadDetailDelta(dupBase, {
      threadId: 'workshop', baseRevision: 4, revision: 5,
      messageDeltas: [{ id: 'missing', appendText: '!' }], activityDeltas: [],
    })).toBeNull()

    // > FEW_RECORDS (8): 12 message deltas and 12 activity deltas exercise the Map branches cleanly.
    const manyMsgs = Array.from({ length: 12 }, (_, i) => message(`m${i}`, `v${i}`))
    const manyActs = Array.from({ length: 12 }, (_, i) => record(`a${i}`, { output: `o${i}` }))
    const manyBase = base(manyMsgs, manyActs)
    const manyDelta: AgentThreadDetailDelta = {
      threadId: 'workshop',
      baseRevision: 4,
      revision: 5,
      messageDeltas: [
        ...Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, appendText: '+' })),
        ...Array.from({ length: 4 }, (_, i) => ({ message: message(`m${i + 6}`, `replaced-${i}`) })),
        { message: message('m12', 'new-12') },
        { message: message('m13', 'new-13') },
      ],
      activityDeltas: [
        { id: 'a0', removed: true },
        ...Array.from({ length: 5 }, (_, i) => ({ id: `a${i + 1}`, appendOutput: '+' })),
        ...Array.from({ length: 4 }, (_, i) => ({ record: record(`a${i + 6}`, { title: `updated-${i}` }) })),
        { record: record('a12', { title: 'new-12' }) },
        { record: record('a13', { title: 'new-13' }) },
      ],
    }
    const manyApplied = applyAgentThreadDetailDelta(manyBase, manyDelta)!
    expect(manyApplied.messages).toHaveLength(14)
    expect(manyApplied.messages[0]!.text).toBe('v0+')
    expect(manyApplied.messages[6]!.text).toBe('replaced-0')
    expect(manyApplied.messages[13]!.id).toBe('m13')
    expect(manyApplied.activities).toHaveLength(13)
    expect(manyApplied.activities![0]!.id).toBe('a1')
    expect(manyApplied.activities![0]!.output).toBe('o1+')
    expect(manyApplied.activities![5]!.title).toBe('updated-0')
    expect(manyApplied.activities![12]!.id).toBe('a13')

    // Missing append target on > FEW_RECORDS branches returns null.
    expect(applyAgentThreadDetailDelta(manyBase, {
      ...manyDelta,
      messageDeltas: [...manyDelta.messageDeltas, { id: 'missing-msg', appendText: 'x' }],
    })).toBeNull()
    expect(applyAgentThreadDetailDelta(manyBase, {
      ...manyDelta,
      activityDeltas: [...manyDelta.activityDeltas, { id: 'missing-act', appendOutput: 'x' }],
    })).toBeNull()
  })

  it('returns matching delta and applied snapshot from diffAgentThreadDetailWithApplied across single-tail activity transitions', () => {
    const shared = record('a0', { status: 'completed', output: 'done' })
    const tail = record('a1', { status: 'running', output: 'ab' })
    const held = base([message('m0', 'hi')], [shared, tail])

    // Single-tail append
    const appended = diffAgentThreadDetailWithApplied(held, { messages: held.messages, activities: [shared, { ...tail, output: 'abcd' }] }, 5)!
    expect(appended.delta.activityDeltas).toEqual([{ id: 'a1', appendOutput: 'cd' }])
    expect(appended.applied).toEqual(applyAgentThreadDetailDelta(held, appended.delta))

    // Single-tail add
    const added = diffAgentThreadDetailWithApplied(held, { messages: held.messages, activities: [shared, tail, record('a2')] }, 5)!
    expect(added.delta.activityDeltas).toEqual([{ record: record('a2') }])
    expect(added.applied).toEqual(applyAgentThreadDetailDelta(held, added.delta))

    // Single-tail remove
    const removed = diffAgentThreadDetailWithApplied(held, { messages: held.messages, activities: [shared] }, 5)!
    expect(removed.delta.activityDeltas).toEqual([{ id: 'a1', removed: true }])
    expect(removed.applied).toEqual(applyAgentThreadDetailDelta(held, removed.delta))

    // Single-tail replace with different ID
    const replaced = diffAgentThreadDetailWithApplied(held, { messages: held.messages, activities: [shared, record('a2')] }, 5)!
    expect(replaced.delta.activityDeltas).toEqual([{ id: 'a1', removed: true }, { record: record('a2') }])
    expect(replaced.applied).toEqual(applyAgentThreadDetailDelta(held, replaced.delta))

    // Single-tail equal signature under new identity -> empty delta
    const unchanged = diffAgentThreadDetailWithApplied(held, { messages: held.messages, activities: [shared, { ...tail }] }, 5)!
    expect(unchanged.delta.activityDeltas).toEqual([])
    expect(unchanged.applied).toEqual(applyAgentThreadDetailDelta(held, unchanged.delta))

    // Duplicate activity ID in single-tail add cannot be represented without losing length -> returns null.
    expect(diffAgentThreadDetailWithApplied(held, { messages: held.messages, activities: [shared, tail, record('a0')] }, 5)).toBeNull()
  })
})
