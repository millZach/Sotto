// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { share } from '../../../../src/renderer/src/agents/stateSharing'

describe('structural sharing of derived facts', () => {
  it('keeps a value holding NaN when it is NaN on both sides', () => {
    const previous = { id: 'row', activityAt: Number.NaN, workingSince: Number.NaN, tags: [Number.NaN] }
    expect(share(previous, structuredClone(previous))).toBe(previous)
    expect(share(new Map([['row', Number.NaN]]), new Map([['row', Number.NaN]]))).toEqual(new Map([['row', Number.NaN]]))
    const map = new Map([['row', Number.NaN]])
    expect(share(map, new Map(map))).toBe(map)
  })

  it('hands back a new value that borrows nothing, so sharing a shared value again changes nothing', () => {
    const previous = { thread: { id: 't', title: 'Old', messages: [{ id: 'm', text: 'Hello' }] }, when: '2:02 pm' }
    const next = { thread: { id: 't', title: 'New', messages: [{ id: 'm', text: 'Hello' }] }, when: '2:02 pm' }
    const shared = share(previous, next)
    expect(shared).toEqual(next)
    expect(shared.thread.messages).toBe(previous.thread.messages)
    expect(share(previous, shared)).toBe(shared)
    const fresh = { thread: { id: 'other', title: 'Other' }, when: '3:00 pm' }
    expect(share(previous, fresh)).toBe(fresh)
  })

  it('matches an item the old array held to itself wherever it moved', () => {
    // Rows with no `id` of their own, each with an equal project of its own: matched against a neighbour, a row would
    // borrow the neighbour's project and come back a new object.
    const rows = Array.from({ length: 5 }, (_, index) => ({ thread: { title: `Thread ${index}`, at: index }, project: { title: 'Workshop' } }))
    const changed = { thread: { title: 'Thread 3', at: 99 }, project: { title: 'Workshop' } }
    // One row changed and moved to the front; the rest shifted down one place.
    const resorted = [changed, rows[0]!, rows[1]!, rows[2]!, rows[4]!]
    const shared = share(rows, resorted)
    expect(shared).toEqual(resorted)
    expect(shared.slice(1).every((row, index) => row === resorted[index + 1])).toBe(true)
  })

  it('matches composite keys including empty strings, handles Maps and null-prototype objects, and stays idempotent with duplicate keys', () => {
    const a = { threadId: '', draftId: 'd1', body: { text: 'hello' } }
    const b = { threadId: 't1', requestId: 'r1', projectId: 'p1', body: { text: 'world' } }
    const moved = share([a, b], [{ threadId: 't1', requestId: 'r1', projectId: 'p1', body: { text: 'world' }, extra: 1 }, { threadId: '', draftId: 'd1', body: { text: 'hello' } }])
    expect(moved[0]!.body).toBe(b.body)
    expect(moved[1]).toBe(a)

    // Maps: unchanged returns previous; changed without borrowing returns next; changed with borrowing shares subtrees.
    const nested = { count: 1 }
    const mPrev = new Map<string, unknown>([['a', nested], ['b', 2]])
    const mNextUnborrowed = new Map<string, unknown>([['a', { count: 2 }], ['b', 3]])
    expect(share(mPrev, mNextUnborrowed)).toBe(mNextUnborrowed)
    const mNextBorrowed = new Map<string, unknown>([['a', { count: 1 }], ['b', 3]])
    const mShared = share(mPrev, mNextBorrowed)
    expect(mShared).not.toBe(mPrev)
    expect(mShared).not.toBe(mNextBorrowed)
    expect(mShared.get('a')).toBe(nested)

    // Null-prototype objects with added/removed keys compare own keys accurately.
    const npPrev = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1, b: 2 })
    const npSmaller = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 })
    expect(share(npPrev, npSmaller)).toBe(npSmaller)
    const npSame = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1, b: 2 })
    expect(share(npPrev, npSame)).toBe(npPrev)

    // Duplicate-key arrays stay deeply equal and idempotent.
    const dupPrev = [{ id: 'dup', v: 1, sub: { x: 1 } }, { id: 'dup', v: 2, sub: { x: 2 } }]
    const dupNext = [dupPrev[0]!, { id: 'dup', v: 3, sub: { x: 2 } }]
    const dupShared = share(dupPrev, dupNext)
    expect(dupShared).toEqual(dupNext)
    expect(dupShared[1]!.sub).toBe(dupPrev[1]!.sub)
    expect(share(dupPrev, dupShared)).toBe(dupShared)
  })
})
