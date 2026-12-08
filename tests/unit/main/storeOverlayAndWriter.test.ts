import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyEventsToIdentities,
  applyEventsToMessage,
  applyEventsToSummary,
  applyEventsToWindow,
  pageWithEvents,
  projectedMessage,
} from '../../../src/main/agents/storeOverlay'
import { StoreWorker, type StoreWorkerResult, type UnansweredWrite } from '../../../src/main/agents/storeWorker'
import { anonReceiptThread, ThreadStore, windowPositionSource } from '../../../src/main/agents/threadStore'
import { applyWrite, ThreadStoreWriterOnWorker, throwIfFailed, type ThreadStoreWrite, type ThreadStoreWriteOutcome } from '../../../src/main/agents/threadStoreWriter'
import type { AgentMessage } from '../../../src/shared/agents'
import type { ThreadEvent } from '../../../src/shared/threadEvents'

const AT = '2026-12-06T12:00:00.000Z'
const THREAD = 'thread-overlay-1'
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function openStore(): Promise<{ readonly store: ThreadStore; readonly path: string }> {
  const root = await mkdtemp(join(tmpdir(), 'sotto-overlay-writer-'))
  roots.push(root)
  const path = join(root, 'threads.sqlite')
  const store = new ThreadStore(path, undefined, null)
  store.open()
  return { store, path }
}

function makeMessage(id: string, text: string, patch: Partial<AgentMessage> = {}): AgentMessage {
  return {
    id,
    role: 'assistant',
    text,
    createdAt: AT,
    ...patch,
  }
}

function added(message: AgentMessage): ThreadEvent {
  return { kind: 'message-added', at: AT, message }
}

function appended(messageId: string, appendText: string): ThreadEvent {
  return { kind: 'message-text-appended', at: AT, messageId, appendText }
}

function replaced(message: AgentMessage): ThreadEvent {
  return { kind: 'message-replaced', at: AT, message }
}

function aliased(messageId: string, canonicalId: string): ThreadEvent {
  return { kind: 'message-aliased', at: AT, messageId, canonicalId }
}

function reset(): ThreadEvent {
  return { kind: 'messages-reset', at: AT }
}

describe('storeOverlay projection equivalence with ThreadStore', () => {
  it('preserves providerError across projection, replacement, window, summary, single-message, and chronological paged reads', async () => {
    const { store } = await openStore()
    try {
      const errorMsg = makeMessage('m-err', 'Rate limited', { providerError: true })
      const replacementWithoutFlag = makeMessage('m-err', 'Rate limited (retried)')
      const events: ThreadEvent[] = [added(errorMsg), replaced(replacementWithoutFlag)]

      expect(projectedMessage(errorMsg).providerError).toBe(true)

      const windowOverlay = applyEventsToWindow(store.readMessages(THREAD), events, id => store.message(THREAD, id))
      const summaryOverlay = applyEventsToSummary(store.summaryMessages(THREAD), events)
      const singleOverlay = applyEventsToMessage('m-err', events, id => store.message(THREAD, id))
      const pagedOverlay = pageWithEvents(opts => store.readMessages(THREAD, opts), -1, events, { limit: 10 })

      store.appendMany(THREAD, events)
      const committedWindow = store.readMessages(THREAD)
      const committedSummary = store.summaryMessages(THREAD)
      const committedSingle = store.message(THREAD, 'm-err')

      expect(committedSingle?.providerError).toBe(true)
      expect(windowOverlay).toEqual(committedWindow)
      expect(summaryOverlay).toEqual(committedSummary)
      expect(singleOverlay).toEqual(committedSingle)
      expect(pagedOverlay).toEqual(committedWindow)

      // A replacement for a missing message before it is added must not invent providerError on the later addition.
      const { store: pageStore } = await openStore()
      try {
        const orderEvents: ThreadEvent[] = [
          replaced(makeMessage('x', 'Flagged replacement', { providerError: true })),
          added(makeMessage('x', 'Unflagged addition')),
        ]
        const pagedOrder = pageWithEvents(opts => pageStore.readMessages(THREAD, opts), -1, orderEvents, { limit: 10 })
        pageStore.appendMany(THREAD, orderEvents)
        expect(pagedOrder).toEqual(pageStore.readMessages(THREAD))
        expect(pagedOrder.messages[0]!.providerError).toBeUndefined()

        // Sparse handover pagination (0, 3, 10) with limit 5 before 10 must return SQLite's cursor 0 and earlierAvailable=false.
        pageStore.appendMany('sparse-page', [
          added(makeMessage('p0', 'Same')),
          ...Array.from({ length: 10 }, (_, i) => added(makeMessage(`p${i + 1}`, 'Same'))),
          ...([1, 2, 4, 5, 6, 7, 8, 9].map(i => aliased(`p${i}`, 'p0'))),
        ])
        const pendingAppend: ThreadEvent[] = [appended('p10', ' delta')]
        const pagedSparse = pageWithEvents(opts => pageStore.readMessages('sparse-page', opts), 10, pendingAppend, { limit: 5, beforePosition: 10 })
        expect(pagedSparse).toEqual(pageStore.readMessages('sparse-page', { limit: 5, beforePosition: 10 }))
        expect(pagedSparse.firstPosition).toBe(0)
        expect(pagedSparse.lastPosition).toBe(3)
        expect(pagedSparse.earlierAvailable).toBe(false)
      } finally { pageStore.close() }
    } finally { store.close() }
  })

  it('matches SQLite on chained aliases in applyEventsToMessage and applyEventsToIdentities', async () => {
    const { store } = await openStore()
    try {
      store.appendMany(THREAD, [
        added(makeMessage('a', 'Same reply')),
        added(makeMessage('b', 'Same reply')),
        added(makeMessage('c', 'Same reply')),
      ])

      const events: ThreadEvent[] = [aliased('b', 'c'), aliased('a', 'b')]
      const overlaidA = applyEventsToMessage('a', events, id => store.message(THREAD, id))
      const overlaidB = applyEventsToMessage('b', events, id => store.message(THREAD, id))
      const overlaidIds = applyEventsToIdentities(store.messageIdentities(THREAD), events, id => store.message(THREAD, id))

      store.appendMany(THREAD, events)
      expect(overlaidA).toEqual(store.message(THREAD, 'a'))
      expect(overlaidA?.id).toBe('a')
      expect(overlaidB).toBeUndefined()
      expect(store.message(THREAD, 'b')).toBeUndefined()
      expect(overlaidIds).toEqual(store.messageIdentities(THREAD))

      const { store: storeReverse } = await openStore()
      try {
        storeReverse.appendMany(THREAD, [
          added(makeMessage('a', 'Same reply')),
          added(makeMessage('b', 'Same reply')),
          added(makeMessage('c', 'Same reply')),
        ])
        const reverseEvents: ThreadEvent[] = [aliased('a', 'b'), aliased('b', 'c')]
        const reverseA = applyEventsToMessage('a', reverseEvents, id => storeReverse.message(THREAD, id))
        const reverseIds = applyEventsToIdentities(storeReverse.messageIdentities(THREAD), reverseEvents, id => storeReverse.message(THREAD, id))
        storeReverse.appendMany(THREAD, reverseEvents)
        expect(reverseA).toBeUndefined()
        expect(storeReverse.message(THREAD, 'a')).toBeUndefined()
        expect(reverseIds).toEqual(storeReverse.messageIdentities(THREAD))
      } finally { storeReverse.close() }
    } finally { store.close() }
  })

  it('does not reload a deleted visible message and removes all duplicate rows on alias in applyEventsToWindow', async () => {
    const { store } = await openStore()
    try {
      store.appendMany(THREAD, [
        added(makeMessage('a', 'Same text')),
        added(makeMessage('b', 'Same text')),
        added(makeMessage('c', 'Same text')),
      ])

      const window = store.readMessages(THREAD, { limit: 2 })
      expect(window.earlierAvailable).toBe(true)
      const events: ThreadEvent[] = [aliased('b', 'a'), aliased('c', 'b')]
      const overlaid = applyEventsToWindow(window, events, id => store.message(THREAD, id))

      store.appendMany(THREAD, events)
      expect(overlaid.messages.map(m => m.id)).toEqual(['c'])
      expect(overlaid.firstPosition).toBe(2)
      expect(overlaid.lastPosition).toBe(2)
      expect(store.readMessages(THREAD).messages.map(m => m.id)).toEqual(['a', 'c'])
    } finally { store.close() }

    // Duplicate message IDs (A@0, D@1, D@2): aliasing D -> A removes both D rows, so added E takes position 1.
    const { store: dupStore } = await openStore()
    try {
      dupStore.appendMany(THREAD, [
        added(makeMessage('a', 'Same text')),
        added(makeMessage('d', 'Same text')),
        added(makeMessage('d', 'Same text')),
      ])
      const dupEvents: ThreadEvent[] = [aliased('d', 'a'), added(makeMessage('e', 'Next'))]
      const dupOverlay = applyEventsToWindow(dupStore.readMessages(THREAD), dupEvents, id => dupStore.message(THREAD, id))
      dupStore.appendMany(THREAD, dupEvents)
      expect(dupOverlay).toEqual(dupStore.readMessages(THREAD))
      expect(dupOverlay.messages.map(m => m.id)).toEqual(['a', 'e'])
      expect(dupOverlay.lastPosition).toBe(1)
    } finally { dupStore.close() }

    // Hidden older duplicate with different content: SQLite compares the oldest row and keeps visible duplicates.
    const { store: hiddenDup } = await openStore()
    try {
      hiddenDup.appendMany(THREAD, [
        added(makeMessage('dup', 'old', { role: 'user' })),
        added(makeMessage('anchor', 'same', { role: 'user' })),
        added(makeMessage('dup', 'same', { role: 'user' })),
        added(makeMessage('dup', 'same', { role: 'user' })),
      ])
      const tailTwo = hiddenDup.readMessages(THREAD, { limit: 2 })
      expect(tailTwo.earlierAvailable).toBe(true)
      const aliasEvent: ThreadEvent[] = [aliased('dup', 'anchor')]
      const overlaid = applyEventsToWindow(tailTwo, aliasEvent, id => hiddenDup.message(THREAD, id))
      hiddenDup.appendMany(THREAD, aliasEvent)
      expect(overlaid.messages).toEqual(tailTwo.messages)
      expect(hiddenDup.readMessages(THREAD, { limit: 2 })).toEqual(overlaid)
    } finally { hiddenDup.close() }

    // Reusing a deleted hidden message ID (D="same" hidden, A="same" visible -> D->A, add D="different", D->A) keeps new D.
    const { store: reuseStore } = await openStore()
    try {
      reuseStore.appendMany(THREAD, [
        added(makeMessage('d', 'same', { role: 'user' })),
        added(makeMessage('a', 'same', { role: 'user' })),
      ])
      const oneTurn = reuseStore.readMessages(THREAD, { turns: 1 })
      const reuseEvents: ThreadEvent[] = [
        aliased('d', 'a'),
        added(makeMessage('d', 'different', { role: 'user' })),
        aliased('d', 'a'),
      ]
      const overlaid = applyEventsToWindow(oneTurn, reuseEvents, id => reuseStore.message(THREAD, id))
      reuseStore.appendMany(THREAD, reuseEvents)
      expect(overlaid.messages.map(m => [m.id, m.text])).toEqual([['a', 'same'], ['d', 'different']])
      expect(reuseStore.readMessages(THREAD).messages.map(m => [m.id, m.text])).toEqual([['a', 'same'], ['d', 'different']])
    } finally { reuseStore.close() }
  })

  it('updates window boundary positions accurately on dense, sparse, chained alias-free, and hidden-predecessor alias windows', async () => {
    // Case 1: dense tail alias + add.
    const { store } = await openStore()
    try {
      store.appendMany(THREAD, [
        added(makeMessage('u1', 'Hello', { role: 'user' })),
        added(makeMessage('a1', 'Answer')),
        added(makeMessage('a2', 'Answer')),
      ])
      const tailEvents: ThreadEvent[] = [aliased('a2', 'a1'), added(makeMessage('a3', 'Next'))]
      const tailOverlay = applyEventsToWindow(store.readMessages(THREAD), tailEvents, id => store.message(THREAD, id))
      store.appendMany(THREAD, tailEvents)
      expect(tailOverlay).toEqual(store.readMessages(THREAD))

      const baseWindow = store.readMessages(THREAD, { limit: 2 })
      const frontEvents: ThreadEvent[] = [added(makeMessage('dup-a1', 'Answer')), aliased('a1', 'dup-a1')]
      const frontOverlay = applyEventsToWindow(baseWindow, frontEvents, id => store.message(THREAD, id))
      expect(frontOverlay.firstPosition).toBe(2)
      expect(frontOverlay.lastPosition).toBe(3)
      expect(frontOverlay.messages.map(message => message.id)).toEqual(['a3', 'dup-a1'])
    } finally { store.close() }

    // Case 2: sparse surviving positions 0 and 3 -> alias away tail (3) and add -> lastPosition must be 1.
    const { store: sparseStore } = await openStore()
    try {
      sparseStore.appendMany(THREAD, [
        added(makeMessage('m0', 'Same')),
        added(makeMessage('m1', 'Same')),
        added(makeMessage('m2', 'Same')),
        added(makeMessage('m3', 'Same')),
        aliased('m1', 'm0'),
        aliased('m2', 'm0'),
      ])
      const fullWindow = sparseStore.readMessages(THREAD)
      const singleWindow = sparseStore.readMessages(THREAD, { limit: 1 })

      // Alias-free overlay on the single-message sparse window must preserve lazy position metadata for chained overlays.
      const replacedSingle = applyEventsToWindow(singleWindow, [replaced(makeMessage('m3', 'Same'))], id => sparseStore.message(THREAD, id))
      const sparseEvents: ThreadEvent[] = [aliased('m3', 'm0'), added(makeMessage('m4', 'Fresh'))]
      const fullOverlay = applyEventsToWindow(fullWindow, sparseEvents, id => sparseStore.message(THREAD, id))
      const chainedSingleOverlay = applyEventsToWindow(replacedSingle, sparseEvents, id => sparseStore.message(THREAD, id))

      sparseStore.appendMany(THREAD, sparseEvents)
      expect(fullOverlay).toEqual(sparseStore.readMessages(THREAD))
      expect(fullOverlay.lastPosition).toBe(1)
      expect(chainedSingleOverlay.messages.map(m => m.id)).toEqual(['m4'])
      expect(chainedSingleOverlay.firstPosition).toBe(1)
      expect(chainedSingleOverlay.lastPosition).toBe(1)
    } finally { sparseStore.close() }

    // Case 3: hidden predecessor deleted before emptying visible window (A@0, B@1, C@2; [C] visible; B->A, C->A, add D -> D@1).
    const { store: hiddenPred } = await openStore()
    try {
      hiddenPred.appendMany(THREAD, [
        added(makeMessage('a', 'Same', { role: 'user' })),
        added(makeMessage('b', 'Same', { role: 'user' })),
        added(makeMessage('c', 'Same', { role: 'user' })),
      ])
      const lastTurn = hiddenPred.readMessages(THREAD, { turns: 1 })
      expect(lastTurn.messages.map(m => m.id)).toEqual(['c'])
      const events: ThreadEvent[] = [aliased('b', 'a'), aliased('c', 'a'), added(makeMessage('d', 'New', { role: 'user' }))]
      const overlaid = applyEventsToWindow(lastTurn, events, id => hiddenPred.message(THREAD, id))
      // Chained two-call overlay (emptying window in call 1, adding in call 2) must preserve the predecessor boundary too.
      const emptied = applyEventsToWindow(lastTurn, [aliased('b', 'a'), aliased('c', 'a')], id => hiddenPred.message(THREAD, id))
      const chainedAdded = applyEventsToWindow(emptied, [added(makeMessage('d', 'New', { role: 'user' }))], id => hiddenPred.message(THREAD, id))
      hiddenPred.appendMany(THREAD, events)
      expect(overlaid.messages.map(m => m.id)).toEqual(['d'])
      expect(overlaid.firstPosition).toBe(1)
      expect(overlaid.lastPosition).toBe(1)
      expect(chainedAdded.messages.map(m => m.id)).toEqual(['d'])
      expect(chainedAdded.firstPosition).toBe(1)
      expect(chainedAdded.lastPosition).toBe(1)
      expect(hiddenPred.readMessages(THREAD).lastPosition).toBe(1)
    } finally { hiddenPred.close() }

    // Case 4: chained hidden replacement (replace hidden A to match visible B in call 1, alias B->A in call 2).
    const { store: hiddenReplace } = await openStore()
    try {
      hiddenReplace.appendMany(THREAD, [
        added(makeMessage('a', 'Before', { role: 'user' })),
        added(makeMessage('b', 'After', { role: 'user' })),
      ])
      const winB = hiddenReplace.readMessages(THREAD, { limit: 1 })
      const afterHiddenReplace = applyEventsToWindow(winB, [replaced(makeMessage('a', 'After', { role: 'user' }))], id => hiddenReplace.message(THREAD, id))
      const afterChainedAlias = applyEventsToWindow(afterHiddenReplace, [aliased('b', 'a')], id => hiddenReplace.message(THREAD, id))
      hiddenReplace.appendMany(THREAD, [replaced(makeMessage('a', 'After', { role: 'user' })), aliased('b', 'a')])
      expect(afterChainedAlias.messages).toEqual([])
      expect(afterChainedAlias.firstPosition).toBe(-1)
      expect(afterChainedAlias.lastPosition).toBe(-1)
      expect(hiddenReplace.readMessages(THREAD).messages.map(m => m.id)).toEqual(['a'])
    } finally { hiddenReplace.close() }

    // Case 5: chained append to a duplicated ID (hidden d="a", visible c="a!", d="b") then alias d->c in next call.
    const { store: hiddenAppendDup } = await openStore()
    try {
      hiddenAppendDup.appendMany(THREAD, [
        added(makeMessage('d', 'a', { role: 'user' })),
        added(makeMessage('c', 'a!', { role: 'user' })),
        added(makeMessage('d', 'b', { role: 'user' })),
      ])
      const tailWin = hiddenAppendDup.readMessages(THREAD, { limit: 2 })
      const afterAppend = applyEventsToWindow(tailWin, [appended('d', '!')], id => hiddenAppendDup.message(THREAD, id))
      const afterAlias = applyEventsToWindow(afterAppend, [aliased('d', 'c')], id => hiddenAppendDup.message(THREAD, id))
      hiddenAppendDup.appendMany(THREAD, [appended('d', '!'), aliased('d', 'c')])
      expect(afterAlias.messages.map(m => m.id)).toEqual(['c'])
      expect(hiddenAppendDup.readMessages(THREAD).messages.map(m => m.id)).toEqual(['c'])
    } finally { hiddenAppendDup.close() }
  })

  it('keeps streaming overlay paths linear with zero eager sparse position allocations and no irrelevant SQLite reads', async () => {
    // Proof 1: applyEventsToMessage visits reverse alias chains linearly (<= 2*N reads) and skips irrelevant later aliases.
    const countMessageReads = (chainLength: number): number => {
      const storedMessages = new Map<string, AgentMessage>()
      for (let i = 0; i <= chainLength; i++) storedMessages.set(`m${i}`, makeMessage(`m${i}`, 'Dup'))
      const rawEvents: ThreadEvent[] = []
      for (let i = chainLength - 1; i >= 0; i--) rawEvents.push(aliased(`m${i}`, `m${i + 1}`))
      let reads = 0
      const tracked = new Proxy(rawEvents, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && /^\d+$/u.test(prop)) reads++
          return Reflect.get(target, prop, receiver)
        },
      })
      const result = applyEventsToMessage('m0', tracked, id => storedMessages.get(id))
      expect(result?.id).toBe('m0')
      return reads
    }
    const reads32 = countMessageReads(32)
    const reads64 = countMessageReads(64)
    expect(reads32).toBeLessThanOrEqual(96)
    expect(reads64).toBeLessThanOrEqual(192)
    expect(reads64 / reads32).toBeLessThanOrEqual(2.1)

    // Proof 2: A->B followed by 128 B->Ci reads only A and B (2 store reads, not 130).
    let storedCalls = 0
    const irrelevantEvents: ThreadEvent[] = [
      aliased('a', 'b'),
      ...Array.from({ length: 128 }, (_, i) => aliased('b', `c${i}`)),
    ]
    const irrelevantResult = applyEventsToMessage('a', irrelevantEvents, id => {
      storedCalls++
      return makeMessage(id, 'Same')
    })
    expect(irrelevantResult).toBeUndefined()
    expect(storedCalls).toBe(2)

    // Proof 2b: absent A with 128 B_i->C_i + 128 absent->B_i performs only 1 stored() call (never loads dependencies for an absent target).
    let absentCalls = 0
    const absentEvents: ThreadEvent[] = [
      ...Array.from({ length: 128 }, (_, i) => aliased(`b${i}`, `c${i}`)),
      ...Array.from({ length: 128 }, (_, i) => aliased('absent', `b${i}`)),
    ]
    expect(applyEventsToMessage('absent', absentEvents, id => {
      absentCalls++
      return id === 'absent' ? undefined : makeMessage(id, 'Same')
    })).toBeUndefined()
    expect(absentCalls).toBe(1)

    // Proof 2c: target `a` deleted by `a->b` and never re-added stops immediately (2 store reads, not 258 across 128 di->ci + 128 a->di).
    let deletedTargetCalls = 0
    const deletedTargetEvents: ThreadEvent[] = [
      aliased('a', 'b'),
      ...Array.from({ length: 128 }, (_, i) => aliased(`d${i}`, `c${i}`)),
      ...Array.from({ length: 128 }, (_, i) => aliased('a', `d${i}`)),
    ]
    expect(applyEventsToMessage('a', deletedTargetEvents, id => {
      deletedTargetCalls++
      return makeMessage(id, 'Same')
    })).toBeUndefined()
    expect(deletedTargetCalls).toBe(2)

    // Proof 2d: absent target `t` added last after a 256-link reverse alias chain + `t->m0` performs only 1 store read.
    let addedLastCalls = 0
    const addedLastEvents: ThreadEvent[] = [
      ...Array.from({ length: 256 }, (_, i) => aliased(`m${255 - i}`, `m${256 - i}`)),
      aliased('t', 'm0'),
      added(makeMessage('t', 'Freshly added')),
    ]
    const addedLast = applyEventsToMessage('t', addedLastEvents, id => {
      addedLastCalls++
      return id === 't' ? undefined : makeMessage(id, 'Same')
    })
    expect(addedLast?.text).toBe('Freshly added')
    expect(addedLastCalls).toBe(1)

    // Proof 3: applyEventsToIdentities runs linearly in BOTH SQLite reads and identity-ID inspections (no O(N^2) list scans/filters).
    const countIdentityWork = (chainLength: number): { readonly storeCalls: number; readonly idReads: number } => {
      let idReads = 0
      const identities = Array.from({ length: chainLength + 1 }, (_, i) => {
        const raw = { id: `m${i}`, role: 'assistant' as const }
        return new Proxy(raw, {
          get(target, prop, receiver) {
            if (prop === 'id') idReads++
            return Reflect.get(target, prop, receiver)
          },
        })
      })
      const events: ThreadEvent[] = []
      for (let i = chainLength - 1; i >= 0; i--) events.push(aliased(`m${i}`, `m${i + 1}`))
      let storeCalls = 0
      const result = applyEventsToIdentities(identities, events, id => {
        storeCalls++
        return makeMessage(id, 'Same')
      })
      // On a reverse chain (m_{N-1}->m_N, ..., m_0->m_1), odd IDs delete and even IDs survive (N/2 + 1).
      expect(result).toHaveLength(chainLength / 2 + 1)
      return { storeCalls, idReads }
    }
    const work32 = countIdentityWork(32)
    const work64 = countIdentityWork(64)
    expect(work32.storeCalls).toBeLessThanOrEqual(33)
    expect(work64.storeCalls).toBeLessThanOrEqual(65)
    expect(work32.idReads).toBeLessThanOrEqual(100)
    expect(work64.idReads).toBeLessThanOrEqual(200)
    expect(work64.idReads / work32.idReads).toBeLessThanOrEqual(2.1)

    // Proof 3b: N duplicate identities with N interleaved replace(X) + add(X) stay O(N) instead of O(N^2).
    const countReplaceWork = (count: number): number => {
      let idReads = 0
      const identities = Array.from({ length: count }, () => new Proxy({ id: 'dup', role: 'user' as const }, {
        get(target, prop, receiver) {
          if (prop === 'id') idReads++
          return Reflect.get(target, prop, receiver)
        },
      }))
      const events: ThreadEvent[] = []
      for (let i = 0; i < count; i++) {
        events.push(replaced(makeMessage('dup', `v${i}`, { role: i % 2 === 0 ? 'assistant' : 'user' })))
        events.push(added(makeMessage('dup', `added${i}`, { role: 'user' })))
      }
      const result = applyEventsToIdentities(identities, events, () => undefined)
      expect(result).toHaveLength(count * 2)
      expect(result[0]!.role).toBe((count - 1) % 2 === 0 ? 'assistant' : 'user')
      expect(result.at(-1)!.role).toBe('user')
      return idReads
    }
    const rep100 = countReplaceWork(100)
    const rep200 = countReplaceWork(200)
    expect(rep100).toBeLessThanOrEqual(400)
    expect(rep200).toBeLessThanOrEqual(800)
    expect(rep200 / rep100).toBeLessThanOrEqual(2.2)

    // Proof 4: reading a genuinely sparse 199-row window AND streaming an append over an 800-message partial window run zero history scans.
    const { store } = await openStore()
    try {
      const seed: ThreadEvent[] = [
        added(makeMessage('m0', 'Same')),
        added(makeMessage('m1', 'Same')),
        added(makeMessage('m2', 'Keep at pos 2')),
        aliased('m1', 'm0'),
        ...Array.from({ length: 197 }, (_, i) => added(makeMessage(`k${i}`, `Message ${i}`))),
      ]
      store.appendMany(THREAD, seed)
      const posSpy = vi.spyOn(store as unknown as { messagePositions: (...args: unknown[]) => unknown }, 'messagePositions')
      const beforeSpy = vi.spyOn(store as unknown as { messageBefore: (...args: unknown[]) => unknown }, 'messageBefore')
      const win = store.readMessages(THREAD)
      expect(win.messages).toHaveLength(199)
      expect(win.firstPosition).toBe(0)
      expect(win.lastPosition).toBe(199)
      expect(windowPositionSource(win)).toBeDefined()
      const mapSpy = vi.spyOn(win.messages, 'map')
      const appendedWin = applyEventsToWindow(win, [appended('k196', ' delta')], id => store.message(THREAD, id))
      expect(posSpy).not.toHaveBeenCalled()
      expect(beforeSpy).not.toHaveBeenCalled()
      expect(mapSpy).not.toHaveBeenCalled()
      expect(appendedWin.messages.at(-1)!.text).toBe('Message 196 delta')

      // Partial 10-turn window over 800 messages: streaming append to visible OR 128 hidden IDs must run zero SQLite lookups.
      store.appendMany('long-thread', Array.from({ length: 800 }, (_, i) => added(makeMessage(`u${i}`, `Turn ${i}`, { role: 'user' }))))
      const tenTurns = store.readMessages('long-thread', { turns: 10 })
      expect(tenTurns.earlierAvailable).toBe(true)
      const storedSpy = vi.fn((id: string) => store.message('long-thread', id))
      const appendedLong = applyEventsToWindow(tenTurns, [
        appended('u799', '!'),
        ...Array.from({ length: 128 }, (_, i) => appended(`u${i}`, '!')),
      ], storedSpy)
      expect(beforeSpy).not.toHaveBeenCalled()
      expect(storedSpy).not.toHaveBeenCalled()
      expect(appendedLong.messages.at(-1)!.text).toBe('Turn 799!')
      const plan = store.connection().prepare('EXPLAIN QUERY PLAN SELECT * FROM messages WHERE thread_id = ? AND message_id = ? LIMIT 1').all('long-thread', 'u799')
      expect(plan.map(row => String(row.detail)).join(' ')).toContain('messages_thread_message')

      // Chaining 128 single-append overlays to a hidden ID uses O(1) linked nodes (zero SQLite reads) and still resolves accurately on alias.
      store.appendMany('chain-hidden', [
        added(makeMessage('h', 'x', { role: 'user' })),
        added(makeMessage('c', `x${'a'.repeat(128)}`, { role: 'user' })),
      ])
      let chainedWin = store.readMessages('chain-hidden', { limit: 1 })
      const chainSpy = vi.fn((id: string) => store.message('chain-hidden', id))
      for (let i = 0; i < 128; i++) {
        chainedWin = applyEventsToWindow(chainedWin, [appended('h', 'a')], chainSpy)
      }
      expect(chainSpy).not.toHaveBeenCalled()
      const aliasedHidden = applyEventsToWindow(chainedWin, [aliased('c', 'h')], id => store.message('chain-hidden', id))
      expect(aliasedHidden.messages).toEqual([])

      // Chaining 16,000 single-append overlays to hidden rows on a sparse window must not overflow the call stack.
      store.appendMany('deep-chain', [
        added(makeMessage('a', 'Same', { role: 'user' })),
        added(makeMessage('q', 'Same', { role: 'user' })),
        added(makeMessage('b', 'Same', { role: 'user' })),
        added(makeMessage('c', 'Same', { role: 'user' })),
        aliased('b', 'q'),
      ])
      let deepWin = store.readMessages('deep-chain', { limit: 3 })
      for (let i = 0; i < 16_000; i++) {
        deepWin = applyEventsToWindow(deepWin, [appended('a', '.')], () => undefined)
      }
      const deepAliased = applyEventsToWindow(deepWin, [aliased('c', 'q')], id => store.message('deep-chain', id))
      expect(deepAliased.messages.map(m => m.id)).toEqual(['q'])
    } finally { store.close() }
  })
})

describe('ThreadStoreWriterOnWorker exact write receipts, crash recovery, and drain termination', () => {
  interface FakeWorker {
    readonly worker: StoreWorker
    readonly runId: string
    setApplying(id: number): void
    drainSpy: ReturnType<typeof vi.fn>
    postSpy: ReturnType<typeof vi.fn>
    pending(): Array<{ id: number; write: ThreadStoreWrite; settle: (result: StoreWorkerResult) => void }>
  }

  function makeFakeWorker(runId = 'run-test-1'): FakeWorker {
    let nextId = 1
    let applying = 0
    const queued: Array<{ id: number; write: ThreadStoreWrite; settle: (result: StoreWorkerResult) => void }> = []
    const drainSpy = vi.fn(() => true)
    const postSpy = vi.fn((write: ThreadStoreWrite, settle: (result: StoreWorkerResult) => void): number => {
      const id = nextId++
      queued.push({ id, write, settle })
      return id
    })
    const worker = {
      runId,
      live: true,
      post: postSpy,
      started: (id: number) => applying >= id,
      drain: drainSpy,
      stop: () => undefined,
    } as unknown as StoreWorker
    return {
      worker,
      runId,
      setApplying: id => { applying = id },
      drainSpy,
      postSpy,
      pending: () => queued,
    }
  }

  it('deduplicates shared-prefix, failed-savepoint, and forgotten writes in O(1) without confirmation queries', async () => {
    const { store } = await openStore()
    try {
      store.appendMany(THREAD, [added(makeMessage('m0', ''))])
      const fake = makeFakeWorker('run-prefix')
      Object.assign(store, { worker: fake.worker })
      const writer = new ThreadStoreWriterOnWorker(store)

      const x = appended('m0', 'x')
      const y = appended('m0', 'y')

      // W1 = [x] (failed), W2 = [x, y] (committed with receipt writeId=2).
      writer.post({ kind: 'events', threadId: THREAD, events: [x] })
      writer.post({ kind: 'events', threadId: THREAD, events: [x, y] })

      store.appendMany(THREAD, [x, y], { runId: fake.runId, writeId: 2 })
      fake.setApplying(2)

      expect(writer.posted(THREAD)).toEqual([])
      expect(store.readMessages(THREAD).messages[0]!.text).toBe('xy')

      // Failed savepoint for THREAD in event-batches alongside committed other-thread must not overlay THREAD's failed reset.
      const badReset = [reset(), { kind: 'message-added', at: AT, message: { id: 'bad' } } as unknown as ThreadEvent]
      writer.post({ kind: 'event-batches', batches: new Map([[THREAD, badReset], ['other', [added(makeMessage('o1', 'ok'))]]]) })
      store.appendBatches(new Map([[THREAD, badReset], ['other', [added(makeMessage('o1', 'ok'))]]]), { runId: fake.runId, writeId: 3 })
      fake.setApplying(3)
      expect(writer.posted(THREAD)).toEqual([])
      expect(store.readMessages(THREAD).messages[0]!.text).toBe('xy')

      // Committed events followed by committed forget before either confirmation must not resurrect forgotten messages in posted().
      writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('m-gone', 'Secret'))] })
      writer.post({ kind: 'forget', threadIds: [THREAD] })
      store.appendMany(THREAD, [added(makeMessage('m-gone', 'Secret'))], { runId: fake.runId, writeId: 4 })
      store.forgetMany([THREAD], { runId: fake.runId, writeId: 5 })
      fake.setApplying(5)
      expect(writer.posted(THREAD)).toEqual([])
      expect(applyEventsToWindow(store.readMessages(THREAD), writer.posted(THREAD), id => store.message(THREAD, id)).messages).toEqual([])

      // Committed events + forget followed by history-off redaction before confirmations must keep watermark advanced.
      writer.post({ kind: 'history-off', reopen: false, threads: [] })
      store.redactAll({ runId: fake.runId, writeId: 6 })
      fake.setApplying(6)
      expect(writer.posted(THREAD)).toEqual([])
      expect(applyEventsToWindow(store.readMessages(THREAD), writer.posted(THREAD), id => store.message(THREAD, id)).messages).toEqual([])

      // Settle pending writes; history-off without memory: true leaves the privacy barrier armed until history-on clears it.
      for (const entry of fake.pending()) entry.settle({ outcome: { failed: new Set() } })
      writer.post({ kind: 'history-on' })
      fake.pending().at(-1)!.settle({ outcome: { failed: new Set() } })
      const receiptSpy = vi.spyOn(store, 'committedWriteReceipts')
      const watermarkSpy = vi.spyOn(store, 'lastCommittedWriteId')
      const settleBatch: Array<{ id: number; write: ThreadStoreWrite; settle: (result: StoreWorkerResult) => void }> = []
      for (let i = 0; i < 20; i++) {
        writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage(`s${i}`, '.'))] })
        settleBatch.push(fake.pending().at(-1)!)
      }
      for (const entry of settleBatch) entry.settle({ outcome: { failed: new Set() } })
      expect(receiptSpy).not.toHaveBeenCalled()
      expect(watermarkSpy).not.toHaveBeenCalled()
      expect(writer.unconfirmed(THREAD)).toBe(false)

      // Pruning confirmed receipts clears idle thread receipts completely.
      store.appendMany(THREAD, [added(makeMessage('p1', 'a'))], { runId: fake.runId, writeId: 100 })
      store.appendMany(THREAD, [added(makeMessage('p2', 'b'))], { runId: fake.runId, writeId: 101 })
      expect(store.committedWriteIds(THREAD, fake.runId, 1).size).toBe(2)
      store.pruneConfirmedWriteReceipts(fake.runId, 102)
      expect(store.committedWriteIds(THREAD, fake.runId, 1).size).toBe(0)
    } finally { store.close() }
  })

  it('recovers linearly without erasing or duplicating later committed writes after failed resets, shared prefixes, or partial batches', async () => {
    // Case 1: failed messages-reset (W1) followed by committed message-added (W2) before crash.
    const { store: storeReset } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-reset')
      Object.assign(storeReset, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeReset)
      const outcomes: ThreadStoreWriteOutcome[] = []

      writer.post({ kind: 'events', threadId: THREAD, events: [reset()] }, o => outcomes.push(o))
      writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('m-keep', 'Must survive'))] }, o => outcomes.push(o))

      storeReset.appendMany(THREAD, [added(makeMessage('m-keep', 'Must survive'))], { runId: fake.runId, writeId: 2 })
      Object.assign(storeReset, { worker: undefined })

      const pending = fake.pending()
      onUnanswered!([
        { write: pending[0]!.write, started: true, settle: pending[0]!.settle },
        { write: pending[1]!.write, started: true, settle: pending[1]!.settle },
      ])

      expect(outcomes).toHaveLength(2)
      expect([...outcomes[0]!.failed]).toEqual([THREAD])
      expect(outcomes[0]!.error).toBeInstanceOf(Error)
      expect(outcomes[1]!.failed.size).toBe(0)
      expect(storeReset.readMessages(THREAD).messages.map(m => m.id)).toEqual(['m-keep'])
    } finally { storeReset.close() }

    // Case 2: failed shared-prefix [x] (W1) + committed [x, y] (W2) -> 'xy', not 'xyxy'.
    const { store: storePrefix } = await openStore()
    try {
      storePrefix.appendMany(THREAD, [added(makeMessage('m0', ''))])
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-prefix-crash')
      Object.assign(storePrefix, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storePrefix)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const x = appended('m0', 'x')
      const y = appended('m0', 'y')

      writer.post({ kind: 'events', threadId: THREAD, events: [x] }, o => outcomes.push(o))
      writer.post({ kind: 'events', threadId: THREAD, events: [x, y] }, o => outcomes.push(o))

      storePrefix.appendMany(THREAD, [x, y], { runId: fake.runId, writeId: 2 })
      Object.assign(storePrefix, { worker: undefined })

      const pending = fake.pending()
      onUnanswered!([
        { write: pending[0]!.write, started: true, settle: pending[0]!.settle },
        { write: pending[1]!.write, started: true, settle: pending[1]!.settle },
      ])

      expect([...outcomes[0]!.failed]).toEqual([THREAD])
      expect(outcomes[1]!.failed.size).toBe(0)
      expect(storePrefix.readMessages(THREAD).messages[0]!.text).toBe('xy')
    } finally { storePrefix.close() }

    // Case 3: recovering 32 committed unanswered writes on one thread runs only 1 receipt query (linear, not quadratic).
    const { store: storeBatch } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-32-crash')
      Object.assign(storeBatch, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeBatch)
      const outcomes: ThreadStoreWriteOutcome[] = []

      for (let i = 1; i <= 32; i++) {
        const event = added(makeMessage(`m-${i}`, `Body ${i}`))
        writer.post({ kind: 'events', threadId: THREAD, events: [event] }, o => outcomes.push(o))
        storeBatch.appendMany(THREAD, [event], { runId: fake.runId, writeId: i })
      }
      Object.assign(storeBatch, { worker: undefined })
      const receiptsSpy = vi.spyOn(storeBatch, 'committedWriteReceipts')
      const watermarkSpy = vi.spyOn(storeBatch, 'lastCommittedWriteId')

      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))

      expect(outcomes).toHaveLength(32)
      expect(outcomes.every(o => o.failed.size === 0)).toBe(true)
      expect(receiptsSpy).toHaveBeenCalledTimes(1)
      expect(watermarkSpy).toHaveBeenCalledTimes(1)
      expect(storeBatch.readMessages(THREAD).messages).toHaveLength(32)
    } finally { storeBatch.close() }

    // Case 4: committed forget(T) followed by committed add(T, new) before crash must not replay forget and erase `new`.
    const { store: storeForget } = await openStore()
    try {
      storeForget.appendMany(THREAD, [added(makeMessage('old', 'Gone'))])
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-forget-add')
      Object.assign(storeForget, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeForget)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const fresh = added(makeMessage('fresh', 'Keep me'))

      writer.post({ kind: 'forget', threadIds: [THREAD] }, o => outcomes.push(o))
      writer.post({ kind: 'events', threadId: THREAD, events: [fresh] }, o => outcomes.push(o))

      storeForget.forgetMany([THREAD], { runId: fake.runId, writeId: 1 })
      storeForget.appendMany(THREAD, [fresh], { runId: fake.runId, writeId: 2 })
      Object.assign(storeForget, { worker: undefined })

      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(outcomes).toHaveLength(2)
      expect(outcomes.every(o => o.failed.size === 0)).toBe(true)
      expect(storeForget.readMessages(THREAD).messages.map(m => m.id)).toEqual(['fresh'])
    } finally { storeForget.close() }

    // Case 5: committed forget whose WAL scrub fails during recovery must report failure (never falsely confirm unscrubbed clear),
    // and a rolled-back forget followed by a committed write on another thread must still be replayed and erase the thread.
    const { store: storeScrub } = await openStore()
    try {
      storeScrub.appendMany(THREAD, [added(makeMessage('secret', 'Erase me'))])
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-forget-scrub')
      Object.assign(storeScrub, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeScrub)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'forget', threadIds: [THREAD] }, o => outcomes.push(o))
      storeScrub.forgetMany([THREAD], { runId: fake.runId, writeId: 1 })
      Object.assign(storeScrub, { worker: undefined })
      const scrubSpy = vi.spyOn(storeScrub, 'scrubLog').mockImplementationOnce(() => { throw new Error('The history log could not be cleared') })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(scrubSpy).toHaveBeenCalledTimes(1)
      expect([...outcomes[0]!.failed]).toEqual([THREAD])
      expect(outcomes[0]!.error).toBeInstanceOf(Error)
    } finally { storeScrub.close() }

    const { store: storeRolledForget } = await openStore()
    try {
      storeRolledForget.appendMany(THREAD, [added(makeMessage('secret', 'Must be erased'))])
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-forget-rollback')
      Object.assign(storeRolledForget, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeRolledForget)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'forget', threadIds: [THREAD] }, o => outcomes.push(o))
      writer.post({ kind: 'events', threadId: 'other-thread', events: [added(makeMessage('o1', 'Other'))] }, o => outcomes.push(o))
      // Forget rolled back (no '' receipt for write 1), while write 2 committed on another thread (watermark=2).
      storeRolledForget.appendMany('other-thread', [added(makeMessage('o1', 'Other'))], { runId: fake.runId, writeId: 2 })
      Object.assign(storeRolledForget, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(outcomes.every(o => o.failed.size === 0)).toBe(true)
      expect(storeRolledForget.readMessages(THREAD).messages).toEqual([])
      expect(storeRolledForget.readMessages('other-thread').messages.map(m => m.id)).toEqual(['o1'])
    } finally { storeRolledForget.close() }

    // Case 6: committed visual(T, V) followed by committed forget(T) before crash must NEVER resurrect V on recovery.
    const { store: storeVisualForget } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-visual-forget')
      Object.assign(storeVisualForget, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeVisualForget)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const storedVisual = {
        visual: { id: 'v1', title: 'Private', kind: 'diagram' as const, source: 'graph TD; A-->B;' },
        createdAt: AT,
        anchorMessageId: null,
        anchorUserMessageId: null,
      }
      writer.post({ kind: 'visual', threadId: THREAD, stored: storedVisual }, o => outcomes.push(o))
      writer.post({ kind: 'forget', threadIds: [THREAD] }, o => outcomes.push(o))
      storeVisualForget.addVisual(THREAD, storedVisual, { runId: fake.runId, writeId: 1 })
      storeVisualForget.forgetMany([THREAD], { runId: fake.runId, writeId: 2 })
      Object.assign(storeVisualForget, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(outcomes).toHaveLength(2)
      expect(outcomes.every(o => o.failed.size === 0)).toBe(true)
      expect(storeVisualForget.readVisuals(THREAD)).toEqual([])
    } finally { storeVisualForget.close() }

    // Case 7: rolled-back forget(T) followed by committed activity-list(T, [fresh]) before crash must NOT replay forget and redact fresh.
    const { store: storeActForget } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-act-forget')
      Object.assign(storeActForget, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeActForget)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const freshActivity = { id: 'act-fresh', turnId: 'turn-1', sequence: 1, kind: 'command' as const, title: 'ls', status: 'completed' as const, command: 'ls' }
      writer.post({ kind: 'forget', threadIds: [THREAD] }, o => outcomes.push(o))
      writer.post({ kind: 'activity-list', threadId: THREAD, activities: [freshActivity] }, o => outcomes.push(o))
      storeActForget.syncActivities(THREAD, [freshActivity], undefined, { runId: fake.runId, writeId: 2 })
      Object.assign(storeActForget, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect([...outcomes[0]!.failed]).toEqual([THREAD])
      expect(outcomes[1]!.failed.size).toBe(0)
      expect(storeActForget.readActivities(THREAD).map(a => a.id)).toEqual(['act-fresh'])
    } finally { storeActForget.close() }

    // Case 8: rolled-back forget followed by hidden wake-up (no asks) OR unchanged activity save must NOT replay forget.
    const { store: storeWakeForget } = await openStore()
    try {
      storeWakeForget.appendMany(THREAD, [added(makeMessage('keep-wake', 'Retained'))])
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-wake-forget')
      Object.assign(storeWakeForget, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeWakeForget)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'forget', threadIds: [THREAD] }, o => outcomes.push(o))
      writer.post({ kind: 'wake-up', threadId: THREAD, messageId: 'keep-wake', hidden: true }, o => outcomes.push(o))
      storeWakeForget.addWakeUp(THREAD, 'keep-wake', undefined, true, { runId: fake.runId, writeId: 2 })
      Object.assign(storeWakeForget, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect([...outcomes[0]!.failed]).toEqual([THREAD])
      expect(outcomes[1]!.failed.size).toBe(0)
      expect(storeWakeForget.readMessages(THREAD).messages.map(m => m.id)).toEqual(['keep-wake'])
    } finally { storeWakeForget.close() }

    // Case 9: partially committed activities batch (A landed, B rolled back) reports exact partial failure on recovery,
    // and committed activity-list before unversioned messages-reset is NOT replayed (keeping its original reset sequence).
    const { store: storePartAct } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-part-act')
      Object.assign(storePartAct, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storePartAct)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const actA = { id: 'act-a', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'a', status: 'completed' as const, command: 'a' }
      const actB = { id: 'act-b', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'b', status: 'completed' as const, command: 'b' }
      writer.post({ kind: 'activities', entries: [{ threadId: 't-a', activities: [actA] }, { threadId: 't-b', activities: [actB] }] }, o => outcomes.push(o))
      writer.post({ kind: 'events', threadId: 't-a', events: [reset()] }, o => outcomes.push(o))
      // Only t-a committed in write 1, then messages-reset committed in write 2.
      storePartAct.syncActivities('t-a', [actA], undefined, { runId: fake.runId, writeId: 1 })
      storePartAct.appendMany('t-a', [reset()], { runId: fake.runId, writeId: 2 })
      Object.assign(storePartAct, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect([...outcomes[0]!.failed]).toEqual(['t-b'])
      expect(outcomes[1]!.failed.size).toBe(0)
      expect(storePartAct.readActivityResetSequence('t-a')).toBe(0)
      expect(storePartAct.readActivities('t-b')).toEqual([])
    } finally { storePartAct.close() }

    // Case 10: rejected duplicate visual followed by visuals-removed must NOT insert the rejected visual on recovery,
    // and selective redactAll cleans unpreserved wake-up-only thread receipts.
    const { store: storeVisRej } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-vis-rej')
      Object.assign(storeVisRej, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const v1 = { visual: { id: 'v1', title: 'First', kind: 'diagram' as const, source: 'graph TD; A-->B;' }, createdAt: AT, anchorMessageId: null, anchorUserMessageId: 'u1' }
      const v1Dup = { visual: { id: 'v1', title: 'Rejected', kind: 'diagram' as const, source: 'graph TD; C-->D;' }, createdAt: AT, anchorMessageId: null, anchorUserMessageId: 'u2' }
      storeVisRej.addVisual(THREAD, v1)
      const writer = new ThreadStoreWriterOnWorker(storeVisRej)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'visual', threadId: THREAD, stored: v1Dup }, o => outcomes.push(o))
      writer.post({ kind: 'visuals-removed', threadId: THREAD, userMessageIds: ['u1'] }, o => outcomes.push(o))
      // Write 1 failed (duplicate v1), write 2 removed u1's visual with receipt 2.
      storeVisRej.deleteVisualsForTurns(THREAD, ['u1'], { runId: fake.runId, writeId: 2 })
      Object.assign(storeVisRej, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect([...outcomes[0]!.failed]).toEqual([THREAD])
      expect(outcomes[1]!.failed.size).toBe(0)
      expect(storeVisRej.readVisuals(THREAD)).toEqual([])
    } finally { storeVisRej.close() }
  })

  it('completes a pending takeover within shutdown budget and respects bounded deadlines when the lock stays held', async () => {
    const { store, path } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-takeover')
      Object.assign(store, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(store)
      const outcomes: ThreadStoreWriteOutcome[] = []

      writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('m-recover', 'Saved on takeover'))] }, o => outcomes.push(o))
      Object.assign(fake.worker, { live: false })
      const finishSpy = vi.spyOn(store, 'finishTakeOver').mockImplementation(() => {
        Object.assign(store, { worker: undefined })
        const pending = fake.pending()
        onUnanswered!([{ write: pending[0]!.write, started: false, settle: pending[0]!.settle }])
        return true
      })

      writer.drain(500)
      expect(finishSpy).toHaveBeenCalledTimes(1)
      expect(writer.unconfirmed()).toBe(false)
      expect(outcomes).toHaveLength(1)
      expect(outcomes[0]!.failed.size).toBe(0)
      expect(store.readMessages(THREAD).messages.map(m => m.id)).toEqual(['m-recover'])

      // Bounded finishTakeOver against a continuously held lock must return false right at budget without blocked replays.
      finishSpy.mockRestore()
      const locker = new DatabaseSync(path)
      try {
        locker.exec('BEGIN IMMEDIATE')
        const fakeLocked = makeFakeWorker('run-locked')
        Object.assign(fakeLocked.worker, { live: false })
        const unanswered: UnansweredWrite[] = [{ write: { kind: 'events', threadId: THREAD, events: [] }, started: false, settle: vi.fn() }]
        Object.assign(store, {
          worker: fakeLocked.worker,
          pendingTakeOver: { worker: fakeLocked.worker, unanswered, timer: undefined },
        })
        expect(store.finishTakeOver(40)).toBe(false)
        expect(unanswered[0]!.settle).not.toHaveBeenCalled()
        expect(store.writer).toBeUndefined()
        Object.assign(store, { worker: undefined, pendingTakeOver: undefined })
      } finally {
        try { locker.exec('ROLLBACK') } catch { /* already rolled back */ }
        locker.close()
      }
    } finally { store.close() }
  })

  it('delivers every confirmation during abandon without committing or re-sending re-entrant retries across 1,000+ retries', async () => {
    const { store } = await openStore()
    try {
      // Case 1: stalled live worker with 1,000 chained retries -> 1,001 posts, 1,001 failure callbacks, only 1 initial worker.post.
      const fake = makeFakeWorker('run-reentrant')
      Object.assign(store, { worker: fake.worker })
      const writer = new ThreadStoreWriterOnWorker(store)
      let callbacks = 0
      let retries = 0
      const postRetry = (): void => {
        writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage(`m-${retries}`, 'Retry'))] }, outcome => {
          expect(outcome.error).toBeInstanceOf(Error)
          callbacks++
          if (retries < 1_000) {
            retries++
            postRetry()
          }
        })
      }
      postRetry()
      const waited = writer.confirmed(THREAD)

      writer.drain(100)
      await waited
      expect(fake.drainSpy).toHaveBeenCalledTimes(1)
      expect(fake.postSpy).toHaveBeenCalledTimes(1)
      expect(callbacks).toBe(1_001)
      expect(writer.unconfirmed()).toBe(false)
      expect(store.readMessages(THREAD).messages).toEqual([])

      // Case 2: dead worker (store.writer === undefined) with re-entrant retry inside abandon -> must NOT commit synchronously on main.
      const fake2 = makeFakeWorker('run-switch')
      Object.assign(store, { worker: fake2.worker })
      const writer2 = new ThreadStoreWriterOnWorker(store)
      const outcomes2: ThreadStoreWriteOutcome[] = []
      let retriedMain = false
      writer2.post({ kind: 'history-off', reopen: false, threads: [] }, o => {
        outcomes2.push(o)
        if (!retriedMain) {
          retriedMain = true
          writer2.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('must-not-commit', 'Abandoned'))] }, r => outcomes2.push(r))
        }
      })
      writer2.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('m2', 'Held behind switch'))] }, o => outcomes2.push(o))
      Object.assign(store, { worker: undefined })
      const waited2 = writer2.confirmed()

      writer2.drain(100)
      await waited2
      expect(writer2.unconfirmed()).toBe(false)
      expect(outcomes2).toHaveLength(3)
      expect(outcomes2.every(o => o.error instanceof Error)).toBe(true)
      expect(store.readMessages(THREAD).messages).toEqual([])

      // Case 3: 2,002 queued writes each posting 1 retry (4,004 total) AND 2 queued writes where #1 posts 2,001 retries
      // in one callback (2,003 total) must confirm 100% of accepted posts without throwing or discarding callbacks.
      const fakeBurst = makeFakeWorker('run-burst')
      Object.assign(store, { worker: fakeBurst.worker })
      const writerBurst = new ThreadStoreWriterOnWorker(store)
      let burstCallbacks = 0
      writerBurst.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('b1', 'One'))] }, () => {
        burstCallbacks++
        for (let i = 0; i < 2_001; i++) {
          writerBurst.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage(`br-${i}`, 'Retry'))] }, () => { burstCallbacks++ })
        }
      })
      writerBurst.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('b2', 'Two'))] }, () => { burstCallbacks++ })
      writerBurst.drain(1)
      expect(burstCallbacks).toBe(2_003)
      expect(writerBurst.unconfirmed()).toBe(false)
      expect(fakeBurst.postSpy).toHaveBeenCalledTimes(2)

      // Case 4: unconditional infinite retry loop inside abandon confirms every accepted wave and terminates via wave cap.
      const fake3 = makeFakeWorker('run-infinite')
      Object.assign(store, { worker: fake3.worker })
      const writer3 = new ThreadStoreWriterOnWorker(store)
      let infiniteCount = 0
      const loopPost = (): void => {
        writer3.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('inf', 'Loop'))] }, () => {
          infiniteCount++
          loopPost()
        })
      }
      loopPost()
      expect(() => writer3.drain(1)).toThrow('Thread store is shutting down')
      expect(infiniteCount).toBe(1_002)
      expect(writer3.unconfirmed()).toBe(false)
      expect(fake3.postSpy).toHaveBeenCalledTimes(1)

      // Case 5: branching 2x-per-wave retries hit the total retry ceiling before exhausting memory while confirming 100% of accepted posts.
      const fakeBranch = makeFakeWorker('run-branch')
      Object.assign(store, { worker: fakeBranch.worker })
      const writerBranch = new ThreadStoreWriterOnWorker(store)
      let acceptedBranch = 0
      let confirmedBranch = 0
      const postBranch = (): void => {
        writerBranch.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('br', 'Branch'))] }, () => {
          confirmedBranch++
          postBranch()
          postBranch()
        })
        acceptedBranch++
      }
      postBranch()
      expect(() => writerBranch.drain(1)).toThrow('Thread store is shutting down')
      expect(confirmedBranch).toBe(acceptedBranch)
      expect(acceptedBranch).toBe(10_001)
      expect(writerBranch.unconfirmed()).toBe(false)
      expect(fakeBranch.postSpy).toHaveBeenCalledTimes(1)
    } finally { store.close() }
  })

  it('preserves activity receipts across forgotten siblings, isolates per-thread activity failures, preserves visual removal counts, and rejects unconfirmed duplicate visuals', async () => {
    // 1. Committed activities(A, B=old) -> forget(A) -> activity-list(B=fresh), losing all 3 replies:
    //    recovery must consult B's receipt instead of replaying B=old over B=fresh.
    const { store: storeFresh } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-act-forget-fresh')
      Object.assign(storeFresh, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeFresh)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const actA = { id: 'a1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'A', status: 'completed' as const, command: 'a' }
      const actBOld = { id: 'b-old', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'Old', status: 'completed' as const, command: 'old' }
      const actBFresh = { id: 'b-fresh', turnId: 't2', sequence: 1, kind: 'command' as const, title: 'Fresh', status: 'completed' as const, command: 'fresh' }
      writer.post({ kind: 'activities', entries: [{ threadId: 't-a', activities: [actA] }, { threadId: 't-b', activities: [actBOld] }] }, o => outcomes.push(o))
      writer.post({ kind: 'forget', threadIds: ['t-a'] }, o => outcomes.push(o))
      writer.post({ kind: 'activity-list', threadId: 't-b', activities: [actBFresh] }, o => outcomes.push(o))
      storeFresh.syncActivitiesMany([{ threadId: 't-a', activities: [actA] }, { threadId: 't-b', activities: [actBOld] }], { runId: fake.runId, writeId: 1 })
      storeFresh.forgetMany(['t-a'], { runId: fake.runId, writeId: 2 })
      storeFresh.syncActivities('t-b', [actBFresh], undefined, { runId: fake.runId, writeId: 3 })
      Object.assign(storeFresh, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(outcomes.every(o => o.failed.size === 0)).toBe(true)
      expect(storeFresh.readActivities('t-a')).toEqual([])
      expect(storeFresh.readActivities('t-b').map(a => a.id)).toEqual(['b-fresh'])
    } finally { storeFresh.close() }

    // 2. Committed activities(A, B) -> messages-reset(B) -> forget(A): recovery must not advance B's reset sequence.
    const { store: storeReset } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-act-forget-reset')
      Object.assign(storeReset, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeReset)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const actA = { id: 'a1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'A', status: 'completed' as const, command: 'a' }
      const actB = { id: 'b1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'B', status: 'completed' as const, command: 'b' }
      writer.post({ kind: 'activities', entries: [{ threadId: 't-a', activities: [actA] }, { threadId: 't-b', activities: [actB] }] }, o => outcomes.push(o))
      writer.post({ kind: 'events', threadId: 't-b', events: [reset()] }, o => outcomes.push(o))
      writer.post({ kind: 'forget', threadIds: ['t-a'] }, o => outcomes.push(o))
      storeReset.syncActivitiesMany([{ threadId: 't-a', activities: [actA] }, { threadId: 't-b', activities: [actB] }], { runId: fake.runId, writeId: 1 })
      storeReset.appendMany('t-b', [reset()], { runId: fake.runId, writeId: 2 })
      storeReset.forgetMany(['t-a'], { runId: fake.runId, writeId: 3 })
      Object.assign(storeReset, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(outcomes.every(o => o.failed.size === 0)).toBe(true)
      expect(storeReset.readActivityResetSequence('t-b')).toBe(0)
    } finally { storeReset.close() }

    // 3. Ordinary applyWrite for activities reports only the failing thread when one savepoint aborts,
    //    and isolates a receipt insert failure on an unchanged thread from another thread's committed activity.
    const { store: storeIso, path: isoPath } = await openStore()
    try {
      const actA = { id: 'a-ok', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'A', status: 'completed' as const, command: 'a' }
      const actB = { id: 'b-fail', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'B', status: 'completed' as const, command: 'b' }
      const trigDb = new DatabaseSync(isoPath)
      try {
        trigDb.exec("CREATE TRIGGER abort_b_act BEFORE INSERT ON activities WHEN NEW.thread_id = 't-b' BEGIN SELECT RAISE(ABORT, 'b activity blocked'); END;")
      } finally { trigDb.close() }
      const partial = applyWrite(storeIso, { kind: 'activities', entries: [{ threadId: 't-a', activities: [actA] }, { threadId: 't-b', activities: [actB] }] }, { runId: 'run-iso', writeId: 1 })
      expect([...partial.failed]).toEqual(['t-b'])
      expect(partial.error).toBeInstanceOf(Error)
      expect(storeIso.readActivities('t-a').map(a => a.id)).toEqual(['a-ok'])
      expect(storeIso.readActivities('t-b')).toEqual([])

      // Seed t-u as unchanged, then abort ONLY t-u's receipt insert while writing new activity for t-c.
      const actU = { id: 'u-same', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'U', status: 'completed' as const, command: 'u' }
      const actC = { id: 'c-new', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'C', status: 'completed' as const, command: 'c' }
      storeIso.syncActivities('t-u', [actU])
      const trigDb2 = new DatabaseSync(isoPath)
      try {
        trigDb2.exec("CREATE TRIGGER abort_u_receipt BEFORE INSERT ON event_write_receipts WHEN NEW.thread_id = 't-u' BEGIN SELECT RAISE(ABORT, 'u receipt blocked'); END;")
      } finally { trigDb2.close() }
      const unchangedPartial = applyWrite(storeIso, { kind: 'activities', entries: [{ threadId: 't-c', activities: [actC] }, { threadId: 't-u', activities: [actU] }] }, { runId: 'run-iso', writeId: 2 })
      expect([...unchangedPartial.failed]).toEqual(['t-u'])
      expect(storeIso.readActivities('t-c').map(a => a.id)).toEqual(['c-new'])
      expect(storeIso.committedWriteIds('t-c', 'run-iso', 2).has(2)).toBe(true)
      expect(storeIso.committedWriteIds('t-u', 'run-iso', 2).has(2)).toBe(false)
    } finally { storeIso.close() }

    // 4. Recovery preserves exact visual deletion count (`removed: 1` when one anchored visual was deleted, `removed: 0` when none).
    const { store: storeVisCount } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-vis-count')
      Object.assign(storeVisCount, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const v1 = { visual: { id: 'v-del', title: 'Anchored', kind: 'diagram' as const, source: 'graph TD; A-->B;' }, createdAt: AT, anchorMessageId: null, anchorUserMessageId: 'u1' }
      storeVisCount.addVisual(THREAD, v1)
      const writer = new ThreadStoreWriterOnWorker(storeVisCount)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'visuals-removed', threadId: THREAD, userMessageIds: ['u1'] }, o => outcomes.push(o))
      writer.post({ kind: 'visuals-removed', threadId: THREAD, userMessageIds: ['u-none'] }, o => outcomes.push(o))
      expect(storeVisCount.deleteVisualsForTurns(THREAD, ['u1'], { runId: fake.runId, writeId: 1 })).toBe(1)
      expect(storeVisCount.deleteVisualsForTurns(THREAD, ['u-none'], { runId: fake.runId, writeId: 2 })).toBe(0)
      Object.assign(storeVisCount, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(outcomes[0]!.failed.size).toBe(0)
      expect(outcomes[0]!.removed).toBe(1)
      expect(outcomes[1]!.failed.size).toBe(0)
      expect(outcomes[1]!.removed).toBe(0)
    } finally { storeVisCount.close() }

    // 5. A rejected duplicate visual losing its confirmation before any later write commits must report failure, not success.
    const { store: storeDupVis } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-dup-vis')
      Object.assign(storeDupVis, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const vOrig = { visual: { id: 'v-same', title: 'Original', kind: 'diagram' as const, source: 'graph TD; A-->B;' }, createdAt: AT, anchorMessageId: null, anchorUserMessageId: 'u1' }
      const vDiff = { visual: { id: 'v-same', title: 'Different', kind: 'diagram' as const, source: 'graph TD; X-->Y;' }, createdAt: AT, anchorMessageId: null, anchorUserMessageId: 'u2' }
      storeDupVis.addVisual(THREAD, vOrig)
      const writer = new ThreadStoreWriterOnWorker(storeDupVis)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'visual', threadId: THREAD, stored: vDiff }, o => outcomes.push(o))
      // Worker rejected duplicate PK (no receipt, no later write committed) and lost the reply.
      Object.assign(storeDupVis, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect([...outcomes[0]!.failed]).toEqual([THREAD])
      expect(outcomes[0]!.error).toBeInstanceOf(Error)
      expect(storeDupVis.readVisuals(THREAD).map(v => v.visual.title)).toEqual(['Original'])
    } finally { storeDupVis.close() }
  })

  it('keeps chained overlays flat after alias deletions, avoids hiddenState cloning on nonmatching aliases, and cuts off absent intermediate aliases in applyEventsToMessage', async () => {
    // 1. Prior alias deletion + 16,000 separate hidden appends + second alias + add must not overflow stack.
    const { store: storeStack } = await openStore()
    try {
      storeStack.appendMany(THREAD, [
        added(makeMessage('d', 'same')),
        added(makeMessage('k', 'same')),
        added(makeMessage('h', 'hidden')),
        added(makeMessage('c', 'same')),
      ])
      const readStored = (id: string) => storeStack.message(THREAD, id)
      let win = storeStack.readMessages(THREAD, { limit: 1 })
      win = applyEventsToWindow(win, [aliased('d', 'k')], readStored)
      for (let i = 0; i < 16_000; i++) {
        win = applyEventsToWindow(win, [appended('h', '.')], readStored)
      }
      win = applyEventsToWindow(win, [aliased('c', 'k'), added(makeMessage('z', 'tail'))], readStored)
      expect(win.messages.map(m => m.id)).toEqual(['z'])
      expect(win.firstPosition).toBe(3)
      expect(win.lastPosition).toBe(3)
    } finally { storeStack.close() }

    // 2. Nonmatching alias probes must not grow hiddenState, and subsequent hidden appends reuse source maps by reference.
    const { store: storeProbe } = await openStore()
    try {
      const hiddenCount = 128
      const seed: ThreadEvent[] = []
      for (let i = 0; i < hiddenCount; i++) seed.push(added(makeMessage(`h-${i}`, `body-${i}`)))
      seed.push(added(makeMessage('vis', 'visible', { role: 'user' })))
      storeProbe.appendMany(THREAD, seed)
      const readStored = (id: string) => storeProbe.message(THREAD, id)
      const probeEvents: ThreadEvent[] = []
      for (let i = 0; i < hiddenCount; i++) probeEvents.push(aliased(`h-${i}`, 'vis'))
      probeEvents.push(appended('vis', '!'))
      let win = storeProbe.readMessages(THREAD, { limit: 1 })
      win = applyEventsToWindow(win, probeEvents, readStored)
      expect(windowPositionSource(win)?.hiddenState).toBeUndefined()
      const firstSource = windowPositionSource(win)
      for (let i = 0; i < hiddenCount; i++) {
        win = applyEventsToWindow(win, [appended(`h-${i}`, '+')], readStored)
      }
      expect(windowPositionSource(win)?.hiddenState).toBeUndefined()
      expect(windowPositionSource(win)?.lastBefore).toBe(firstSource?.lastBefore)
    } finally { storeProbe.close() }

    // 3. Intermediate alias pre-addition cutoff: absent `middle` aliased to 256 stored IDs before `middle` is added
    //    followed by `alias(target -> middle)` must read only `target` and `middle` (2 store reads).
    const { store: storeMid } = await openStore()
    try {
      const seed: ThreadEvent[] = [added(makeMessage('target', 'same'))]
      for (let i = 0; i < 256; i++) seed.push(added(makeMessage(`s-${i}`, `v-${i}`)))
      storeMid.appendMany(THREAD, seed)
      const events: ThreadEvent[] = []
      for (let i = 0; i < 256; i++) {
        events.push(appended(`s-${i}`, '!'))
        events.push(aliased('middle', `s-${i}`))
      }
      events.push(added(makeMessage('middle', 'same')))
      events.push(aliased('target', 'middle'))
      let reads = 0
      const resolved = applyEventsToMessage('target', events, id => { reads++; return storeMid.message(THREAD, id) })
      expect(resolved).toBeUndefined()
      expect(reads).toBe(2)

      // 4. Out-of-order canonical checkpoints (C->B before append(B), A->B after append(B), then A->C) and mutual aliases
      //    (B->A, append(A), A->B) must match SQLite exactly.
      const { store: storeSnap } = await openStore()
      try {
        storeSnap.appendMany(THREAD, [
          added(makeMessage('a', 'v1')),
          added(makeMessage('b', 'v0')),
          added(makeMessage('c', 'v0')),
        ])
        const snapEvents: ThreadEvent[] = [
          aliased('c', 'b'),
          appended('b', '!'),
          aliased('a', 'b'),
          aliased('a', 'c'),
          aliased('b', 'a'),
          appended('a', '!'),
          aliased('a', 'b'),
        ]
        const before = (id: string) => storeSnap.message(THREAD, id)
        const overlayA = applyEventsToMessage('a', snapEvents, before)
        const overlayB = applyEventsToMessage('b', snapEvents, before)
        const overlayC = applyEventsToMessage('c', snapEvents, before)
        storeSnap.appendMany(THREAD, snapEvents)
        expect(overlayA).toEqual(storeSnap.message(THREAD, 'a'))
        expect(overlayB).toEqual(storeSnap.message(THREAD, 'b'))
        expect(overlayC).toEqual(storeSnap.message(THREAD, 'c'))
      } finally { storeSnap.close() }
    } finally { storeMid.close() }
  })

  it('guards forget recovery across history-off, preserves visual removal counts across forget, reports full batch failure on BEGIN failure, settles receipt read errors, respects drain deadlines, and keeps alternating alias/append lookups logarithmic', async () => {
    // 1. Rolled-back forget(T) -> committed wake-up(T) -> committed history-off: recovery must NOT replay forget(T) or erase the wake-up.
    const { store: storeWakeOff } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-forget-wake-off')
      Object.assign(storeWakeOff, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeWakeOff)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'forget', threadIds: [THREAD] }, o => outcomes.push(o))
      writer.post({ kind: 'wake-up', threadId: THREAD, messageId: 'w-keep', hidden: false }, o => outcomes.push(o))
      writer.post({ kind: 'history-off', reopen: false, threads: [] }, o => outcomes.push(o))
      // Write 1 (forget) rolled back; write 2 (wake-up) and write 3 (redactAll) committed on the worker.
      storeWakeOff.addWakeUp(THREAD, 'w-keep', undefined, false, { runId: fake.runId, writeId: 2 })
      storeWakeOff.redactAll({ runId: fake.runId, writeId: 3 })
      Object.assign(storeWakeOff, { worker: undefined })
      onUnanswered!(fake.pending().slice(0, 2).map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect([...outcomes[0]!.failed]).toEqual([THREAD])
      expect(outcomes[0]!.error).toBeInstanceOf(Error)
      expect(storeWakeOff.wakeUps(THREAD).has('w-keep')).toBe(true)
    } finally { storeWakeOff.close() }

    // 2. visuals-removed followed by committed forget(T): recovery preserves exact `removed: 1` while erasing T's receipts.
    const { store: storeVisForget } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-vis-then-forget')
      Object.assign(storeVisForget, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const v1 = { visual: { id: 'v-rm', title: 'Anchored', kind: 'diagram' as const, source: 'graph TD; A-->B;' }, createdAt: AT, anchorMessageId: null, anchorUserMessageId: 'u1' }
      storeVisForget.addVisual(THREAD, v1)
      const writer = new ThreadStoreWriterOnWorker(storeVisForget)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'visuals-removed', threadId: THREAD, userMessageIds: ['u1'] }, o => outcomes.push(o))
      writer.post({ kind: 'forget', threadIds: [THREAD] }, o => outcomes.push(o))
      expect(storeVisForget.deleteVisualsForTurns(THREAD, ['u1'], { runId: fake.runId, writeId: 1 })).toBe(1)
      storeVisForget.forgetMany([THREAD], { runId: fake.runId, writeId: 2 })
      expect(storeVisForget.committedWriteIds(THREAD, fake.runId, 1).size).toBe(0)
      Object.assign(storeVisForget, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(outcomes[0]!.failed.size).toBe(0)
      expect(outcomes[0]!.removed).toBe(1)
      expect(outcomes[1]!.failed.size).toBe(0)
    } finally { storeVisForget.close() }

    // 3. Activities batch where A fails planning and BEGIN IMMEDIATE throws: both A and B must appear in `failed`.
    const beginRoot = await mkdtemp(join(tmpdir(), 'sotto-overlay-begin-'))
    roots.push(beginRoot)
    const beginPath = join(beginRoot, 'threads.sqlite')
    const storeBeginFail = new ThreadStore(beginPath, undefined, null)
    storeBeginFail.open({ busyTimeoutMs: 25 })
    try {
      const dupA = { id: 'dup', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'A', status: 'completed' as const, command: 'a' }
      const okB = { id: 'ok-b', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'B', status: 'completed' as const, command: 'b' }
      const locker = new DatabaseSync(beginPath)
      try {
        locker.exec('BEGIN IMMEDIATE')
        const out = applyWrite(storeBeginFail, {
          kind: 'activities',
          entries: [
            { threadId: 't-a', activities: [dupA, dupA] },
            { threadId: 't-b', activities: [okB] },
          ],
        }, { runId: 'run-begin-fail', writeId: 1 })
        expect([...out.failed].sort()).toEqual(['t-a', 't-b'])
        expect(out.error).toBeInstanceOf(Error)
      } finally {
        try { locker.exec('ROLLBACK') } catch { /* already rolled back */ }
        locker.close()
      }
      expect(storeBeginFail.readActivities('t-b')).toEqual([])
    } finally { storeBeginFail.close() }

    // 4. Receipt read error during recovery must settle all unanswered writes without stranding the queue.
    const { store: storeReadErr } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-read-err')
      Object.assign(storeReadErr, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeReadErr)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'forget', threadIds: ['t-forget'] }, o => outcomes.push(o))
      writer.post({ kind: 'events', threadId: 't-other', events: [added(makeMessage('m-other', 'Other'))] }, o => outcomes.push(o))
      vi.spyOn(storeReadErr, 'committedWriteReceipts').mockImplementation(() => { throw new Error('sqlite receipt read denied') })
      Object.assign(storeReadErr, { worker: undefined })
      expect(() => onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))).not.toThrow()
      expect(writer.unconfirmed()).toBe(false)
      expect(outcomes).toHaveLength(2)
      expect([...outcomes[0]!.failed]).toEqual(['t-forget'])
      expect(outcomes[0]!.error).toBeInstanceOf(Error)
      expect([...outcomes[1]!.failed]).toEqual(['t-other'])
      expect(outcomes[1]!.error).toBeInstanceOf(Error)
    } finally { storeReadErr.close() }

    // 5. Bounded drain(limitMs) uses a deterministic clock: replay #1 crosses the deadline, stopping replays #2/#3,
    //    AND a follow-on post from the last replay's confirmation after deadline must NOT commit on main.
    const { store: storeDeadline } = await openStore()
    let nowMs = 1_000
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs)
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-deadline')
      Object.assign(storeDeadline, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeDeadline)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'events', threadId: 't-1', events: [added(makeMessage('m1', 'One'))] }, o => outcomes.push(o))
      writer.post({ kind: 'events', threadId: 't-2', events: [added(makeMessage('m2', 'Two'))] }, o => outcomes.push(o))
      writer.post({ kind: 'events', threadId: 't-3', events: [added(makeMessage('m3', 'Three'))] }, o => outcomes.push(o))
      let appendCalls = 0
      const origAppend = storeDeadline.appendMany.bind(storeDeadline)
      const appendSpy = vi.spyOn(storeDeadline, 'appendMany').mockImplementation((...args) => {
        appendCalls++
        nowMs += 20
        return origAppend(...args)
      })
      Object.assign(fake.worker, { live: false })
      vi.spyOn(storeDeadline, 'finishTakeOver').mockImplementation(() => {
        Object.assign(storeDeadline, { worker: undefined })
        onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: false, settle: entry.settle })))
        return true
      })
      writer.drain(5)
      expect(appendCalls).toBe(1)
      expect(writer.unconfirmed()).toBe(false)
      expect(outcomes).toHaveLength(3)
      expect(outcomes[0]!.failed.size).toBe(0)
      expect([...outcomes[1]!.failed]).toEqual(['t-2'])
      expect([...outcomes[2]!.failed]).toEqual(['t-3'])
      expect(storeDeadline.readMessages('t-1').messages.map(m => m.id)).toEqual(['m1'])
      expect(storeDeadline.readMessages('t-2').messages).toEqual([])
      expect(storeDeadline.readMessages('t-3').messages).toEqual([])

      // Follow-on post from the last replay's confirmation past the deadline must not commit on main.
      appendSpy.mockRestore()
      nowMs = 2_000
      let onUnanswered2: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake2 = makeFakeWorker('run-deadline-followon')
      Object.assign(storeDeadline, {
        worker: fake2.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered2 = cb },
      })
      const writer2 = new ThreadStoreWriterOnWorker(storeDeadline)
      const followOutcomes: ThreadStoreWriteOutcome[] = []
      writer2.post({ kind: 'events', threadId: 't-last', events: [added(makeMessage('mlast', 'Last'))] }, o => {
        followOutcomes.push(o)
        writer2.post({ kind: 'events', threadId: 't-follow', events: [added(makeMessage('mfollow', 'Must not commit'))] }, f => followOutcomes.push(f))
      })
      vi.spyOn(storeDeadline, 'appendMany').mockImplementation((...args) => {
        nowMs += 15
        return origAppend(...args)
      })
      Object.assign(fake2.worker, { live: false })
      vi.spyOn(storeDeadline, 'finishTakeOver').mockImplementation(() => {
        Object.assign(storeDeadline, { worker: undefined })
        onUnanswered2!(fake2.pending().map(entry => ({ write: entry.write, started: false, settle: entry.settle })))
        return true
      })
      writer2.drain(5)
      expect(writer2.unconfirmed()).toBe(false)
      expect(followOutcomes).toHaveLength(2)
      expect(followOutcomes[0]!.failed.size).toBe(0)
      expect([...followOutcomes[1]!.failed]).toEqual(['t-follow'])
      expect(followOutcomes[1]!.error).toBeInstanceOf(Error)
      expect(storeDeadline.readMessages('t-follow').messages).toEqual([])
    } finally { nowSpy.mockRestore(); storeDeadline.close() }

    // 6. Alternating hidden appends + nonmatching aliases (same ID and distinct IDs) and descending batch sizes (64..1)
    //    append in O(1) on a single shared DeferredHiddenLog with zero older-entry copies while keeping earlier snapshots immutable.
    const { store: storeAlt } = await openStore()
    try {
      const n = 256
      const seed: ThreadEvent[] = []
      for (let i = 0; i < n; i++) seed.push(added(makeMessage(`h-${i}`, `body-${i}`)))
      seed.push(added(makeMessage('vis', 'visible', { role: 'user' })))
      storeAlt.appendMany(THREAD, seed)
      const readStored = (id: string) => storeAlt.message(THREAD, id)
      let win = storeAlt.readMessages(THREAD, { limit: 1 })
      const logs = new Set<unknown>()
      let snapshotAt10: typeof win | undefined
      for (let i = 0; i < n; i++) {
        win = applyEventsToWindow(win, [appended(`h-${i}`, '!')], readStored)
        logs.add(windowPositionSource(win)?.pendingHiddenState?.log)
        if (i === 10) snapshotAt10 = win
        win = applyEventsToWindow(win, [aliased(`h-${i}`, 'vis')], readStored)
      }
      expect(logs.size).toBe(1)
      expect(windowPositionSource(win)?.pendingHiddenState?.log.entries.size).toBe(n)
      expect(windowPositionSource(win)?.hiddenState).toBeUndefined()
      // Branching from an earlier snapshot forks cleanly without mutating the linear chain.
      const branched = applyEventsToWindow(snapshotAt10!, [appended('h-0', '?')], readStored)
      expect(windowPositionSource(branched)?.pendingHiddenState?.log).not.toBe(windowPositionSource(win)?.pendingHiddenState?.log)
      const branchedAlias = applyEventsToWindow(branched, [added(makeMessage('canon-b', 'body-0!?')), aliased('h-0', 'canon-b')], readStored)
      const deletedBranch = windowPositionSource(branchedAlias)?.hiddenState?.log.entries.get('h-0')?.at(-1)?.entry
      expect(deletedBranch).toBeDefined()
      expect(deletedBranch!.message).toBeUndefined()
      win = applyEventsToWindow(win, [added(makeMessage('canon-0', 'body-0!')), aliased('h-0', 'canon-0')], readStored)
      const deletedMain = windowPositionSource(win)?.hiddenState?.log.entries.get('h-0')?.at(-1)?.entry
      expect(deletedMain).toBeDefined()
      expect(deletedMain!.message).toBeUndefined()

      // Same-ID alternating append + nonmatching alias: each append composes in O(1) on one shared DeferredHiddenLog.
      let winSame = storeAlt.readMessages(THREAD, { limit: 1 })
      const sameLogs = new Set<unknown>()
      for (let i = 0; i < n; i++) {
        winSame = applyEventsToWindow(winSame, [appended('h-1', 'x')], readStored)
        sameLogs.add(windowPositionSource(winSame)?.pendingHiddenState?.log)
        winSame = applyEventsToWindow(winSame, [aliased('h-1', 'vis')], readStored)
      }
      expect(sameLogs.size).toBe(1)
      expect(windowPositionSource(winSame)?.pendingHiddenState?.log.entries.size).toBe(1)
      winSame = applyEventsToWindow(winSame, [added(makeMessage('canon-1', 'body-1' + 'x'.repeat(n))), aliased('h-1', 'canon-1')], readStored)
      const deletedSame = windowPositionSource(winSame)?.hiddenState?.log.entries.get('h-1')?.at(-1)?.entry
      expect(deletedSame).toBeDefined()
      expect(deletedSame!.message).toBeUndefined()

      // Descending variable batch sizes (64 down to 1 = 2,080 events): all share one DeferredHiddenLog with O(1) updates.
      let winDesc = storeAlt.readMessages(THREAD, { limit: 1 })
      const descLogs = new Set<unknown>()
      let totalEvents = 0
      for (let size = 64; size >= 1; size--) {
        const batch: ThreadEvent[] = []
        for (let j = 0; j < size; j++) batch.push(appended(`h-${(totalEvents + j) % n}`, '.'))
        totalEvents += size
        winDesc = applyEventsToWindow(winDesc, batch, readStored)
        descLogs.add(windowPositionSource(winDesc)?.pendingHiddenState?.log)
      }
      expect(descLogs.size).toBe(1)
      expect(windowPositionSource(winDesc)?.pendingHiddenState?.log.entries.size).toBe(n)
    } finally { storeAlt.close() }

    // 7. Committed wake-up + visuals-removed before history-off keep exact confirmed outcomes (and zero thread IDs left in receipts),
    //    unreadable forget(A) receipt preserves confirmed sibling B in event-batches, and transient forget(1) read error re-queries minWriteId=1.
    const { store: storeHist } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-hist-outcomes')
      Object.assign(storeHist, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const v1 = { visual: { id: 'v-hist', title: 'Anchored', kind: 'diagram' as const, source: 'graph TD; A-->B;' }, createdAt: AT, anchorMessageId: null, anchorUserMessageId: 'u1' }
      storeHist.addVisual(THREAD, v1)
      const writer = new ThreadStoreWriterOnWorker(storeHist)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'wake-up', threadId: THREAD, messageId: 'w-survive', hidden: false }, o => outcomes.push(o))
      writer.post({ kind: 'visuals-removed', threadId: THREAD, userMessageIds: ['u1'] }, o => outcomes.push(o))
      writer.post({ kind: 'history-off', reopen: false, threads: [] }, o => outcomes.push(o))
      storeHist.addWakeUp(THREAD, 'w-survive', undefined, false, { runId: fake.runId, writeId: 1 })
      expect(storeHist.deleteVisualsForTurns(THREAD, ['u1'], { runId: fake.runId, writeId: 2 })).toBe(1)
      storeHist.redactAll({ runId: fake.runId, writeId: 3 })
      expect(storeHist.committedWriteIds(THREAD, fake.runId, 1).size).toBe(0)
      Object.assign(storeHist, { worker: undefined })
      onUnanswered!(fake.pending().slice(0, 2).map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(outcomes[0]!.failed.size).toBe(0)
      expect(outcomes[1]!.failed.size).toBe(0)
      expect(outcomes[1]!.removed).toBe(1)
    } finally { storeHist.close() }

    const { store: storeSibling } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-sibling-preserve')
      Object.assign(storeSibling, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeSibling)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const batches = new Map<string, readonly ThreadEvent[]>([
        ['t-a', [added(makeMessage('ma', 'A'))]],
        ['t-b', [added(makeMessage('mb', 'B'))]],
      ])
      writer.post({ kind: 'event-batches', batches }, o => outcomes.push(o))
      writer.post({ kind: 'forget', threadIds: ['t-a'] }, o => outcomes.push(o))
      storeSibling.appendBatches(batches, { runId: fake.runId, writeId: 1 })
      const origCommitted = storeSibling.committedWriteReceipts.bind(storeSibling)
      vi.spyOn(storeSibling, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        if (tid === '') throw new Error('forget receipt denied')
        return origCommitted(tid, runId, min, anon)
      })
      Object.assign(storeSibling, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      // Partial event-batches outcome MUST leave `error` undefined so `workspace.ts` retries only `t-a` and never duplicates `t-b`.
      expect([...outcomes[0]!.failed]).toEqual(['t-a'])
      expect(outcomes[0]!.error).toBeUndefined()
      expect([...outcomes[1]!.failed]).toEqual(['t-a'])
      expect(outcomes[1]!.error).toBeInstanceOf(Error)
    } finally { storeSibling.close() }

    // Per-thread receipt read error on t-a inside event-batches(t-a, t-b) preserves t-b's confirmation (`failed = ['t-a']`, `error: undefined`).
    const { store: storePerThreadErr } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-per-thread-err')
      Object.assign(storePerThreadErr, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storePerThreadErr)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const batches = new Map<string, readonly ThreadEvent[]>([
        ['t-b', [added(makeMessage('mb', 'B'))]],
        ['t-a', [added(makeMessage('ma', 'A'))]],
      ])
      writer.post({ kind: 'event-batches', batches }, o => outcomes.push(o))
      storePerThreadErr.appendBatches(batches, { runId: fake.runId, writeId: 1 })
      const origCommitted = storePerThreadErr.committedWriteReceipts.bind(storePerThreadErr)
      vi.spyOn(storePerThreadErr, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        if (tid === 't-a') throw new Error('t-a receipt denied')
        return origCommitted(tid, runId, min, anon)
      })
      Object.assign(storePerThreadErr, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect([...outcomes[0]!.failed]).toEqual(['t-a'])
      expect(outcomes[0]!.error).toBeUndefined()
    } finally { storePerThreadErr.close() }

    // Committed multi-thread event-batches and activities before history-off keep exact per-thread outcomes via salted hashes
    // while leaving zero cleartext thread IDs in event_write_receipts.
    const { store: storeBatchHist } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-batch-hist')
      Object.assign(storeBatchHist, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeBatchHist)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const batches = new Map<string, readonly ThreadEvent[]>([
        ['t-a', [added(makeMessage('ma', 'A'))]],
        ['t-b', [added(makeMessage('mb', 'B'))]],
      ])
      const actA = { id: 'act-a', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'A', status: 'completed' as const, command: 'a' }
      const actB = { id: 'act-b', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'B', status: 'completed' as const, command: 'b' }
      writer.post({ kind: 'event-batches', batches }, o => outcomes.push(o))
      writer.post({ kind: 'activities', entries: [{ threadId: 't-a', activities: [actA] }, { threadId: 't-b', activities: [actB] }] }, o => outcomes.push(o))
      writer.post({ kind: 'history-off', reopen: false, threads: [] }, o => outcomes.push(o))
      storeBatchHist.appendBatches(batches, { runId: fake.runId, writeId: 1 })
      // In activities batch 2, only t-a committed while t-b rolled back, then history-off committed as write 3.
      storeBatchHist.syncActivities('t-a', [actA], undefined, { runId: fake.runId, writeId: 2 })
      storeBatchHist.redactAll({ runId: fake.runId, writeId: 3 })
      expect(storeBatchHist.committedWriteIds('t-a', fake.runId, 1).size).toBe(0)
      expect(storeBatchHist.committedWriteIds('t-b', fake.runId, 1).size).toBe(0)
      Object.assign(storeBatchHist, { worker: undefined })
      onUnanswered!(fake.pending().slice(0, 2).map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(outcomes[0]!.failed.size).toBe(0)
      expect(outcomes[0]!.error).toBeUndefined()
      expect([...outcomes[1]!.failed]).toEqual(['t-b'])
    } finally { storeBatchHist.close() }

    const { store: storeCacheMin } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-cache-min')
      Object.assign(storeCacheMin, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeCacheMin)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'forget', threadIds: ['t-1'] }, o => outcomes.push(o))
      writer.post({ kind: 'forget', threadIds: ['t-2'] }, o => outcomes.push(o))
      storeCacheMin.forgetMany(['t-1'], { runId: fake.runId, writeId: 1 })
      storeCacheMin.forgetMany(['t-2'], { runId: fake.runId, writeId: 2 })
      const forgetSpy = vi.spyOn(storeCacheMin, 'forgetMany')
      const origCommitted = storeCacheMin.committedWriteReceipts.bind(storeCacheMin)
      let failOnce = true
      const cacheMinSpy = vi.spyOn(storeCacheMin, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        if (tid === '' && min === 1 && failOnce) { failOnce = false; throw new Error('transient receipt error') }
        return origCommitted(tid, runId, min, anon)
      })
      Object.assign(storeCacheMin, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      // Receipt read error is cached once per (runId, threadId) per recovery pass and never replays committed forgets.
      expect(forgetSpy).not.toHaveBeenCalled()
      expect(cacheMinSpy).toHaveBeenCalledTimes(1)
      expect(outcomes[0]!.error).toBeInstanceOf(Error)
      expect(outcomes[1]!.error).toBeInstanceOf(Error)
    } finally { storeCacheMin.close() }

    // 8. Round 12 regressions:
    //    (a) lastCommittedWriteId / hasRedactionAfter throwing after history-off still probes salted receipts and confirms both threads.
    //    (b) unstarted forget(A) never queries forget receipts or invalidates A's earlier committed batch.
    //    (c) selective redactAll leaves zero cleartext thread IDs in event_write_receipts while keeping preserved thread data & recovery.
    //    (d) multi-event visible appends index visible slots linearly and duplicate visible deletion compacts in one pass.
    for (const failTarget of ['lastCommittedWriteId', 'lastRedactionWriteId'] as const) {
      const { store: storeProbe } = await openStore()
      try {
        let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
        const fake = makeFakeWorker(`run-probe-${failTarget}`)
        Object.assign(storeProbe, {
          worker: fake.worker,
          onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
        })
        const writer = new ThreadStoreWriterOnWorker(storeProbe)
        const outcomes: ThreadStoreWriteOutcome[] = []
        const batches = new Map<string, readonly ThreadEvent[]>([
          ['t-a', [added(makeMessage('ma', 'A'))]],
          ['t-b', [added(makeMessage('mb', 'B'))]],
        ])
        writer.post({ kind: 'event-batches', batches }, o => outcomes.push(o))
        writer.post({ kind: 'history-off', reopen: false, threads: [] }, o => outcomes.push(o))
        storeProbe.appendBatches(batches, { runId: fake.runId, writeId: 1 })
        storeProbe.redactAll({ runId: fake.runId, writeId: 2 })
        vi.spyOn(storeProbe, failTarget).mockImplementation(() => { throw new Error(`${failTarget} failed`) })
        Object.assign(storeProbe, { worker: undefined })
        onUnanswered!(fake.pending().slice(0, 1).map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
        expect(outcomes[0]!.failed.size).toBe(0)
        expect(outcomes[0]!.error).toBeUndefined()
      } finally { storeProbe.close() }
    }

    const { store: storeUnstarted } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-unstarted-forget')
      Object.assign(storeUnstarted, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeUnstarted)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const batches = new Map<string, readonly ThreadEvent[]>([
        ['t-a', [added(makeMessage('ma', 'A'))]],
        ['t-b', [added(makeMessage('mb', 'B'))]],
      ])
      writer.post({ kind: 'event-batches', batches }, o => outcomes.push(o))
      writer.post({ kind: 'forget', threadIds: ['t-a'] }, o => outcomes.push(o))
      storeUnstarted.appendBatches(batches, { runId: fake.runId, writeId: 1 })
      const origCommitted = storeUnstarted.committedWriteReceipts.bind(storeUnstarted)
      vi.spyOn(storeUnstarted, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        if (tid === '') throw new Error('forget receipt must not be queried for unstarted forget')
        return origCommitted(tid, runId, min, anon)
      })
      Object.assign(storeUnstarted, { worker: undefined })
      const pending = fake.pending()
      onUnanswered!([
        { write: pending[0]!.write, started: true, settle: pending[0]!.settle },
        { write: pending[1]!.write, started: false, settle: pending[1]!.settle },
      ])
      expect(outcomes[0]!.failed.size).toBe(0)
      expect(outcomes[0]!.error).toBeUndefined()
      expect(outcomes[1]!.failed.size).toBe(0)
    } finally { storeUnstarted.close() }

    const selRoot = await mkdtemp(join(tmpdir(), 'sotto-overlay-sel-'))
    roots.push(selRoot)
    const selPath = join(selRoot, 'threads.sqlite')
    const storeSel = new ThreadStore(selPath, id => id === 't-preserved', null)
    storeSel.open()
    try {
      storeSel.appendMany('t-preserved', [added(makeMessage('mp', 'Dormant'))], { runId: 'run-sel', writeId: 1 })
      storeSel.appendMany('t-ordinary', [added(makeMessage('mo', 'Ordinary'))], { runId: 'run-sel', writeId: 2 })
      storeSel.redactAll({ runId: 'run-sel', writeId: 3 })
      expect(storeSel.committedWriteIds('t-preserved', 'run-sel', 1).size).toBe(0)
      expect(storeSel.committedWriteIds('t-ordinary', 'run-sel', 1).size).toBe(0)
      expect(storeSel.readMessages('t-preserved').messages.map(m => m.id)).toEqual(['mp'])
      expect(storeSel.readMessages('t-ordinary').messages).toEqual([])
      const raw = new DatabaseSync(selPath)
      try {
        const cleartext = raw.prepare("SELECT COUNT(*) AS n FROM event_write_receipts WHERE thread_id != '' AND anonymized = 0").get()
        expect(Number(cleartext?.n ?? -1)).toBe(0)
      } finally { raw.close() }
    } finally { storeSel.close() }

    // Linear visible-slot lookup on alternating appends to the first two visible messages + one-pass duplicate compaction.
    let idReads = 0
    const visibleMessages: AgentMessage[] = Array.from({ length: 256 }, (_, idx) => {
      const msg = makeMessage(`v-${idx}`, `text-${idx}`)
      return new Proxy(msg, {
        get(target, prop, receiver) {
          if (prop === 'id') idReads++
          return Reflect.get(target, prop, receiver)
        },
      })
    })
    const altBatch: ThreadEvent[] = Array.from({ length: 256 }, (_, idx) => appended(idx % 2 === 0 ? 'v-0' : 'v-1', '.'))
    const altWin = applyEventsToWindow(
      { messages: visibleMessages, earlierAvailable: false, firstPosition: 0, lastPosition: 255 },
      altBatch,
      () => undefined,
    )
    expect(idReads).toBeLessThanOrEqual(768)
    expect(altWin.messages[0]!.text).toBe(`text-0${'.'.repeat(128)}`)
    expect(altWin.messages[1]!.text).toBe(`text-1${'.'.repeat(128)}`)

    let dupIdReads = 0
    const dupMessages: AgentMessage[] = []
    for (let i = 0; i < 128; i++) {
      for (const msg of [makeMessage('dup', 'same'), makeMessage(`keep-${i}`, 'same')]) {
        dupMessages.push(new Proxy(msg, {
          get(target, prop, receiver) {
            if (prop === 'id') dupIdReads++
            return Reflect.get(target, prop, receiver)
          },
        }))
      }
    }
    const spliceSpy = vi.spyOn(Array.prototype, 'splice')
    try {
      const compacted = applyEventsToWindow(
        { messages: dupMessages, earlierAvailable: false, firstPosition: 0, lastPosition: 255 },
        [aliased('dup', 'keep-0')],
        () => undefined,
      )
      expect(spliceSpy).not.toHaveBeenCalled()
      expect(dupIdReads).toBeLessThanOrEqual(768)
      expect(compacted.messages).toHaveLength(128)
      expect(compacted.messages.every((m, idx) => m.id === `keep-${idx}`)).toBe(true)
      expect(compacted.firstPosition).toBe(0)
      expect(compacted.lastPosition).toBe(255)
    } finally { spliceSpy.mockRestore() }

    // 9. Round 13 regressions:
    //    (a) Reused identical forget(A) object posted twice (first started, second unstarted) matches by distinct PostedWrite.
    const { store: storeReusedForget } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-reused-forget')
      Object.assign(storeReusedForget, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeReusedForget)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const sharedForget: ThreadStoreWrite = { kind: 'forget', threadIds: ['t-a'] }
      const batches = new Map<string, readonly ThreadEvent[]>([
        ['t-a', [added(makeMessage('ma', 'A'))]],
        ['t-b', [added(makeMessage('mb', 'B'))]],
      ])
      writer.post(sharedForget, o => outcomes.push(o))
      writer.post({ kind: 'event-batches', batches }, o => outcomes.push(o))
      writer.post(sharedForget, o => outcomes.push(o))
      storeReusedForget.appendBatches(batches, { runId: fake.runId, writeId: 2 })
      const origCommitted = storeReusedForget.committedWriteReceipts.bind(storeReusedForget)
      vi.spyOn(storeReusedForget, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        if (tid === '') throw new Error('forget receipt denied')
        return origCommitted(tid, runId, min, anon)
      })
      Object.assign(storeReusedForget, { worker: undefined })
      const pending = fake.pending()
      onUnanswered!([
        { write: pending[0]!.write, started: true, settle: pending[0]!.settle },
        { write: pending[1]!.write, started: true, settle: pending[1]!.settle },
        { write: pending[2]!.write, started: false, settle: pending[2]!.settle },
      ])
      expect(outcomes[1]!.failed.size).toBe(0)
      expect(outcomes[1]!.error).toBeUndefined()
    } finally { storeReusedForget.close() }

    //    (b) Later confirmed forget(A) supersedes an earlier forget(A) receipt read error (different runId so error cache stays per-run).
    const { store: storeTwoForgets } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake1 = makeFakeWorker('run-two-forgets-1')
      const fake2 = makeFakeWorker('run-two-forgets-2')
      Object.assign(storeTwoForgets, {
        worker: fake1.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeTwoForgets)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const batches = new Map<string, readonly ThreadEvent[]>([
        ['t-a', [added(makeMessage('ma', 'A'))]],
        ['t-b', [added(makeMessage('mb', 'B'))]],
      ])
      writer.post({ kind: 'event-batches', batches }, o => outcomes.push(o))
      writer.post({ kind: 'forget', threadIds: ['t-a'] }, o => outcomes.push(o))
      Object.assign(storeTwoForgets, { worker: fake2.worker })
      writer.post({ kind: 'forget', threadIds: ['t-a'] }, o => outcomes.push(o))
      // Ensure write 3's ID > write 1's ID so confirmed forget(3) supersedes batch(1) even while forget(2) fails.
      const fake2Pending = fake2.pending()
      for (const posted of (writer as unknown as { queue: Set<{ sent?: { id: number } }> }).queue) {
        if (posted.sent && posted.sent.id === 1 && posted !== [...(writer as unknown as { queue: Set<unknown> }).queue][0]) {
          posted.sent.id = 3
        }
      }
      storeTwoForgets.appendBatches(batches, { runId: fake1.runId, writeId: 1 })
      storeTwoForgets.forgetMany(['t-a'], { runId: fake2.runId, writeId: 3 })
      const origCommitted = storeTwoForgets.committedWriteReceipts.bind(storeTwoForgets)
      vi.spyOn(storeTwoForgets, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        if (tid === '' && runId === fake1.runId) throw new Error('forget 1 receipt error')
        return origCommitted(tid, runId, min, anon)
      })
      Object.assign(storeTwoForgets, { worker: undefined })
      onUnanswered!([
        ...fake1.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })),
        ...fake2Pending.map(entry => ({ write: entry.write, started: true, settle: entry.settle })),
      ])
      expect(outcomes[0]!.failed.size).toBe(0)
      expect(outcomes[0]!.error).toBeUndefined()
    } finally { storeTwoForgets.close() }

    //    (c) drain(0) with 128 started forgets issues 0 SQLite receipt reads before abandoning.
    const { store: storeZeroBudget } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-zero-budget')
      Object.assign(storeZeroBudget, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeZeroBudget)
      const outcomes: ThreadStoreWriteOutcome[] = []
      for (let i = 0; i < 128; i++) writer.post({ kind: 'forget', threadIds: [`t-${i}`] }, o => outcomes.push(o))
      const receiptSpy = vi.spyOn(storeZeroBudget, 'committedWriteReceipts')
      Object.assign(fake.worker, { live: false })
      vi.spyOn(storeZeroBudget, 'finishTakeOver').mockImplementation(() => {
        Object.assign(storeZeroBudget, { worker: undefined })
        onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
        return true
      })
      writer.drain(0)
      expect(receiptSpy).not.toHaveBeenCalled()
      expect(outcomes).toHaveLength(128)
      expect(writer.unconfirmed()).toBe(false)
    } finally { storeZeroBudget.close() }

    //    (d) 128 visible appends + 1 unrelated alias in a partial window issues only 2 hidden SQLite lookups (the alias pair),
    //        and 128 distinct alias deletions in one batch stay linear via deferred tombstone compaction.
    const { store: storeAliasBatch } = await openStore()
    try {
      const seed: ThreadEvent[] = [added(makeMessage('h-older', 'hidden'))]
      for (let i = 0; i < 128; i++) seed.push(added(makeMessage(`vis-${i}`, `body-${i}`)))
      seed.push(added(makeMessage('alias-dup', 'same')))
      seed.push(added(makeMessage('alias-canon', 'same')))
      storeAliasBatch.appendMany(THREAD, seed)
      let hiddenLookups = 0
      const baseWin = storeAliasBatch.readMessages(THREAD, { limit: 130 })
      const src = windowPositionSource(baseWin)!
      const origOldest = src.oldestBefore!
      Object.assign(src, { oldestBefore: (id: string, before: number) => { hiddenLookups++; return origOldest(id, before) } })
      const mixedBatch: ThreadEvent[] = [
        ...Array.from({ length: 128 }, (_, i) => appended(`vis-${i}`, '!')),
        aliased('alias-dup', 'alias-canon'),
      ]
      const mixedWin = applyEventsToWindow(baseWin, mixedBatch, id => { hiddenLookups++; return storeAliasBatch.message(THREAD, id) })
      expect(hiddenLookups).toBe(2)
      expect(mixedWin.messages.some(m => m.id === 'alias-dup')).toBe(false)
      expect(mixedWin.messages.find(m => m.id === 'vis-0')?.text).toBe('body-0!')

      let batchAliasIdReads = 0
      const pairMessages: AgentMessage[] = []
      const pairEvents: ThreadEvent[] = []
      for (let i = 0; i < 128; i++) {
        for (const msg of [makeMessage(`d-${i}`, `same-${i}`), makeMessage(`k-${i}`, `same-${i}`)]) {
          pairMessages.push(new Proxy(msg, {
            get(target, prop, receiver) {
              if (prop === 'id') batchAliasIdReads++
              return Reflect.get(target, prop, receiver)
            },
          }))
        }
        pairEvents.push(aliased(`d-${i}`, `k-${i}`))
      }
      const batchSpliceSpy = vi.spyOn(Array.prototype, 'splice')
      try {
        const batchAliasWin = applyEventsToWindow(
          { messages: pairMessages, earlierAvailable: false, firstPosition: 0, lastPosition: 255 },
          pairEvents,
          () => undefined,
        )
        expect(batchSpliceSpy).not.toHaveBeenCalled()
        expect(batchAliasWin.messages).toHaveLength(128)
        expect(batchAliasIdReads).toBeLessThanOrEqual(768)
      } finally { batchSpliceSpy.mockRestore() }
    } finally { storeAliasBatch.close() }

    // 10. Round 14 regressions:
    //     (a) Started two-thread batch with no commit yet: A's receipt read throws, B's returns empty -> replays B and fails only A.
    const { store: storeEligible } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-eligible-sibling')
      Object.assign(storeEligible, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeEligible)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const batches = new Map<string, readonly ThreadEvent[]>([
        ['t-a', [added(makeMessage('ma', 'A'))]],
        ['t-b', [added(makeMessage('mb', 'B'))]],
      ])
      writer.post({ kind: 'event-batches', batches }, o => outcomes.push(o))
      const origCommitted = storeEligible.committedWriteReceipts.bind(storeEligible)
      vi.spyOn(storeEligible, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        if (tid === 't-a') throw new Error('t-a receipt denied')
        return origCommitted(tid, runId, min, anon)
      })
      Object.assign(storeEligible, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect([...outcomes[0]!.failed]).toEqual(['t-a'])
      expect(outcomes[0]!.error).toBeUndefined()
      expect(storeEligible.readMessages('t-b').messages.map(m => m.id)).toEqual(['mb'])
      expect(storeEligible.readMessages('t-a').messages).toEqual([])
    } finally { storeEligible.close() }

    //     (b) Receipt read crossing drain(5) stops reading remaining 127 receipts and starts 0 replays.
    const { store: storeMidDrain } = await openStore()
    let drainNow = 5_000
    const drainNowSpy = vi.spyOn(performance, 'now').mockImplementation(() => drainNow)
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-mid-drain')
      Object.assign(storeMidDrain, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeMidDrain)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const batches = new Map<string, readonly ThreadEvent[]>()
      for (let i = 0; i < 128; i++) batches.set(`t-${i}`, [added(makeMessage(`m-${i}`, `M${i}`))])
      writer.post({ kind: 'event-batches', batches }, o => outcomes.push(o))
      let receiptReads = 0
      const origCommitted = storeMidDrain.committedWriteReceipts.bind(storeMidDrain)
      vi.spyOn(storeMidDrain, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        receiptReads++
        drainNow += 20
        return origCommitted(tid, runId, min, anon)
      })
      const appendBatchesSpy = vi.spyOn(storeMidDrain, 'appendBatches')
      Object.assign(fake.worker, { live: false })
      vi.spyOn(storeMidDrain, 'finishTakeOver').mockImplementation(() => {
        Object.assign(storeMidDrain, { worker: undefined })
        onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
        return true
      })
      writer.drain(5)
      expect(receiptReads).toBe(1)
      expect(appendBatchesSpy).not.toHaveBeenCalled()
      expect(outcomes[0]!.failed.size).toBe(128)
      expect(outcomes[0]!.error).toBeInstanceOf(Error)
    } finally { drainNowSpy.mockRestore(); storeMidDrain.close() }

    //     (c) 16 committed event writes + 16 committed forgets read `lastRedactionWriteId` at most once per recovery pass.
    const { store: storeRedOnce } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-red-once')
      Object.assign(storeRedOnce, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeRedOnce)
      const outcomes: ThreadStoreWriteOutcome[] = []
      for (let i = 0; i < 16; i++) {
        writer.post({ kind: 'events', threadId: `ev-${i}`, events: [added(makeMessage(`me-${i}`, `E${i}`))] }, o => outcomes.push(o))
        storeRedOnce.appendMany(`ev-${i}`, [added(makeMessage(`me-${i}`, `E${i}`))], { runId: fake.runId, writeId: i + 1 })
      }
      for (let i = 0; i < 16; i++) {
        writer.post({ kind: 'forget', threadIds: [`fg-${i}`] }, o => outcomes.push(o))
        storeRedOnce.forgetMany([`fg-${i}`], { runId: fake.runId, writeId: 17 + i })
      }
      const redSpy = vi.spyOn(storeRedOnce, 'lastRedactionWriteId')
      Object.assign(storeRedOnce, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(redSpy).toHaveBeenCalledTimes(1)
      expect(outcomes).toHaveLength(32)
      expect(outcomes.every(o => o.failed.size === 0)).toBe(true)
    } finally { storeRedOnce.close() }

    //     (d) Alternating add+alias emptying a partial window caches floor row (1 SQLite floor query across 128 pairs),
    //         and interleaved add+alias against a visible canonical pops trailing tombstones in O(1) without backward scans.
    const { store: storeFloorCache } = await openStore()
    try {
      storeFloorCache.appendMany(THREAD, [
        added(makeMessage('h-canon', 'same')),
        added(makeMessage('v-init', 'same')),
      ])
      const readStored = (id: string) => storeFloorCache.message(THREAD, id)
      let win = storeFloorCache.readMessages(THREAD, { limit: 1 })
      const floorSpy = vi.spyOn(storeFloorCache, 'lastPositionEntryBefore')
      win = applyEventsToWindow(win, [aliased('v-init', 'h-canon')], readStored)
      for (let i = 0; i < 128; i++) {
        win = applyEventsToWindow(win, [added(makeMessage(`dup-${i}`, 'same')), aliased(`dup-${i}`, 'h-canon')], readStored)
      }
      expect(floorSpy).toHaveBeenCalledTimes(1)
      expect(win.messages).toEqual([])
      expect(windowPositionSource(win)?.hiddenState?.log.entries.size).toBeLessThanOrEqual(130)

      // Interleaved add + alias against visible canonical stays O(N) via immediate trailing tombstone pop.
      const events: ThreadEvent[] = []
      for (let i = 0; i < 256; i++) {
        events.push(added(makeMessage(`tail-dup-${i}`, 'same')))
        events.push(aliased(`tail-dup-${i}`, 'vis-canon'))
      }
      const base = [makeMessage('vis-canon', 'same')]
      const out = applyEventsToWindow(
        { messages: base, earlierAvailable: false, firstPosition: 0, lastPosition: 0 },
        events,
        () => undefined,
      )
      expect(out.messages.map(m => m.id)).toEqual(['vis-canon'])
      expect(out.firstPosition).toBe(0)
      expect(out.lastPosition).toBe(0)
    } finally { storeFloorCache.close() }

    // 11. Round 15 regressions:
    //     (a) Persistent receipt read error on thread A across 64 activity batches queries A once (not 64) and B once.
    const { store: storeErrOnce } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-err-once')
      Object.assign(storeErrOnce, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeErrOnce)
      const outcomes: ThreadStoreWriteOutcome[] = []
      for (let i = 0; i < 64; i++) {
        const a = { id: `a-${i}`, turnId: 't1', sequence: i + 1, kind: 'command' as const, title: 'A', status: 'completed' as const, command: 'a' }
        const b = { id: `b-${i}`, turnId: 't1', sequence: i + 1, kind: 'command' as const, title: 'B', status: 'completed' as const, command: 'b' }
        writer.post({ kind: 'activities', entries: [{ threadId: 't-a', activities: [a] }, { threadId: 't-b', activities: [b] }] }, o => outcomes.push(o))
        storeErrOnce.syncActivities('t-b', [b], undefined, { runId: fake.runId, writeId: i + 1 })
      }
      let aCalls = 0
      let bCalls = 0
      const origCommitted = storeErrOnce.committedWriteReceipts.bind(storeErrOnce)
      vi.spyOn(storeErrOnce, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        if (tid === 't-a') { aCalls++; throw new Error('t-a unreadable') }
        if (tid === 't-b') bCalls++
        return origCommitted(tid, runId, min, anon)
      })
      Object.assign(storeErrOnce, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(aCalls).toBe(1)
      expect(bCalls).toBe(1)
      expect(outcomes).toHaveLength(64)
      expect(outcomes.every(o => [...o.failed].join(',') === 't-a')).toBe(true)
    } finally { storeErrOnce.close() }

    //     (b) Persistent `lastRedactionWriteId` error across 128 writes attempts only 1 query per run.
    const { store: storeRedErrOnce } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-red-err-once')
      Object.assign(storeRedErrOnce, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeRedErrOnce)
      const outcomes: ThreadStoreWriteOutcome[] = []
      for (let i = 0; i < 128; i++) {
        writer.post({ kind: 'events', threadId: `t-${i}`, events: [added(makeMessage(`m-${i}`, `M${i}`))] }, o => outcomes.push(o))
        storeRedErrOnce.appendMany(`t-${i}`, [added(makeMessage(`m-${i}`, `M${i}`))], { runId: fake.runId, writeId: i + 1 })
      }
      storeRedErrOnce.redactAll({ runId: fake.runId, writeId: 129 })
      const redErrSpy = vi.spyOn(storeRedErrOnce, 'lastRedactionWriteId').mockImplementation(() => { throw new Error('redaction read failed') })
      Object.assign(storeRedErrOnce, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(redErrSpy).toHaveBeenCalledTimes(1)
      expect(outcomes).toHaveLength(128)
      expect(outcomes.every(o => o.failed.size === 0)).toBe(true)
    } finally { storeRedErrOnce.close() }

    //     (c) Redacted visuals-removed under drain(5): if cleartext lookup crosses deadline, 0 anonymized and 0 detail lookups start.
    const { store: storeAnonDeadline } = await openStore()
    let anonNow = 9_000
    const anonNowSpy = vi.spyOn(performance, 'now').mockImplementation(() => anonNow)
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-anon-deadline')
      Object.assign(storeAnonDeadline, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const v1 = { visual: { id: 'v-ad', title: 'Anchored', kind: 'diagram' as const, source: 'graph TD; A-->B;' }, createdAt: AT, anchorMessageId: null, anchorUserMessageId: 'u1' }
      storeAnonDeadline.addVisual(THREAD, v1)
      const writer = new ThreadStoreWriterOnWorker(storeAnonDeadline)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'visuals-removed', threadId: THREAD, userMessageIds: ['u1'] }, o => outcomes.push(o))
      storeAnonDeadline.deleteVisualsForTurns(THREAD, ['u1'], { runId: fake.runId, writeId: 1 })
      storeAnonDeadline.redactAll({ runId: fake.runId, writeId: 2 })
      let anonReceiptCalls = 0
      const origCommitted = storeAnonDeadline.committedWriteReceipts.bind(storeAnonDeadline)
      vi.spyOn(storeAnonDeadline, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        if (anon) anonReceiptCalls++
        else anonNow += 15
        return origCommitted(tid, runId, min, anon)
      })
      const detailSpy = vi.spyOn(storeAnonDeadline, 'committedWriteDetail')
      Object.assign(fake.worker, { live: false })
      vi.spyOn(storeAnonDeadline, 'finishTakeOver').mockImplementation(() => {
        Object.assign(storeAnonDeadline, { worker: undefined })
        onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
        return true
      })
      writer.drain(5)
      expect(anonReceiptCalls).toBe(0)
      expect(detailSpy).not.toHaveBeenCalled()
      expect([...outcomes[0]!.failed]).toEqual([THREAD])
      expect(outcomes[0]!.error).toBeInstanceOf(Error)
    } finally { anonNowSpy.mockRestore(); storeAnonDeadline.close() }
  })

  it('bounds takeover, replay deadlines, receipt details, hidden predecessor deletions, duplicate replacements, attachment order, and compound wake-ups', async () => {
    // 1. Takeover error during close() must abandon pending writes before detaching listener and closing SQLite.
    const { store: storeTakeoverErr } = await openStore()
    try {
      const fake = makeFakeWorker('run-takeover-err')
      Object.assign(storeTakeoverErr, { worker: fake.worker })
      const writer = new ThreadStoreWriterOnWorker(storeTakeoverErr)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('m-to', 'Pending'))] }, o => outcomes.push(o))
      Object.assign(fake.worker, { live: false })
      Object.assign(storeTakeoverErr, { pendingTakeOver: { worker: fake.worker, unanswered: fake.pending().map(e => ({ write: e.write, started: true, settle: e.settle })) } })
      const origStatement = (storeTakeoverErr as unknown as { statement: (sql: string) => unknown }).statement.bind(storeTakeoverErr)
      vi.spyOn(storeTakeoverErr as unknown as { statement: (sql: string) => unknown }, 'statement').mockImplementation((sql: string) => {
        if (sql.includes('activity_redactions')) throw new Error('redaction reload failed')
        return origStatement(sql)
      })
      expect(() => writer.close(100)).not.toThrow()
      expect(outcomes).toHaveLength(1)
      expect(outcomes[0]!.error).toBeInstanceOf(Error)
      expect(writer.unconfirmed()).toBe(false)
    } finally { storeTakeoverErr.close() }

    // 2. finishTakeOver(0) and expired lock wait must not probe writeLockFree or enter writeOnMain.
    const { store: storeTakeoverZero } = await openStore()
    try {
      const fake = makeFakeWorker('run-takeover-zero')
      Object.assign(storeTakeoverZero, {
        worker: fake.worker,
        pendingTakeOver: { worker: fake.worker, unanswered: [] },
      })
      const lockSpy = vi.spyOn(storeTakeoverZero as unknown as { writeLockFree: () => boolean }, 'writeLockFree')
      const mainSpy = vi.spyOn(storeTakeoverZero as unknown as { writeOnMain: () => void }, 'writeOnMain')
      expect(storeTakeoverZero.finishTakeOver(0)).toBe(false)
      expect(lockSpy).not.toHaveBeenCalled()
      expect(mainSpy).not.toHaveBeenCalled()

      let clock = 1_000
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => clock)
      const waitSpy = vi.spyOn(Atomics, 'wait').mockImplementation(() => { clock += 50; return 'timed-out' })
      lockSpy.mockImplementationOnce(() => false).mockImplementationOnce(() => true)
      try {
        expect(storeTakeoverZero.finishTakeOver(10)).toBe(false)
        expect(lockSpy).toHaveBeenCalledTimes(1)
        expect(mainSpy).not.toHaveBeenCalled()
      } finally {
        waitSpy.mockRestore()
        nowSpy.mockRestore()
      }
    } finally { storeTakeoverZero.close() }

    // 3. Partial replay (event-batches & activities) rechecks drainDeadline immediately before applyWrite after filtering siblings.
    for (const kind of ['event-batches', 'activities'] as const) {
      const { store: storePartialDeadline } = await openStore()
      let clock = 2_000
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => clock)
      try {
        let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
        const fake = makeFakeWorker(`run-partial-deadline-${kind}`)
        Object.assign(storePartialDeadline, {
          worker: fake.worker,
          onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
        })
        const writer = new ThreadStoreWriterOnWorker(storePartialDeadline)
        const outcomes: ThreadStoreWriteOutcome[] = []
        if (kind === 'event-batches') {
          const batches = new Map<string, readonly ThreadEvent[]>([
            ['t-a', [added(makeMessage('ma', 'A'))]],
            ['t-b', [added(makeMessage('mb', 'B'))]],
          ])
          writer.post({ kind: 'event-batches', batches }, o => outcomes.push(o))
        } else {
          const a = { id: 'a1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'A', status: 'completed' as const, command: 'a' }
          const b = { id: 'b1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'B', status: 'completed' as const, command: 'b' }
          writer.post({ kind: 'activities', entries: [{ threadId: 't-a', activities: [a] }, { threadId: 't-b', activities: [b] }] }, o => outcomes.push(o))
        }
        let receiptsDone = false
        let filterHit = false
        const origReceipts = storePartialDeadline.committedWriteReceipts.bind(storePartialDeadline)
        vi.spyOn(storePartialDeadline, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
          if (tid === 't-a') throw new Error('t-a receipt denied')
          const out = origReceipts(tid, runId, min, anon)
          if (tid === 't-b') receiptsDone = true
          return out
        })
        // Advance clock past deadline specifically during the eligible-sibling filter right before applyWrite.
        const origFilter = Array.prototype.filter
        const filterSpy = vi.spyOn(Array.prototype, 'filter').mockImplementation(function (this: unknown[], ...args: Parameters<typeof origFilter>) {
          const res = origFilter.apply(this, args)
          if (receiptsDone && this.length === 2) { filterHit = true; clock = 2_010 }
          return res
        })
        const batchesSpy = vi.spyOn(storePartialDeadline, 'appendBatches')
        const activitiesSpy = vi.spyOn(storePartialDeadline, 'syncActivitiesMany')
        Object.assign(fake.worker, { live: false })
        vi.spyOn(storePartialDeadline, 'finishTakeOver').mockImplementation(() => {
          Object.assign(storePartialDeadline, { worker: undefined })
          onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
          return true
        })
        try {
          writer.drain(5)
        } finally {
          filterSpy.mockRestore()
        }
        expect(receiptsDone).toBe(true)
        expect(filterHit).toBe(true)
        expect(batchesSpy).not.toHaveBeenCalled()
        expect(activitiesSpy).not.toHaveBeenCalled()
        expect(outcomes).toHaveLength(1)
        expect(outcomes[0]!.failed.size).toBe(2)
        expect(outcomes[0]!.error).toBeInstanceOf(Error)
      } finally { nowSpy.mockRestore(); storePartialDeadline.close() }
    }

    // 4. Cleartext receipt read error after history-off still falls back to salted anonymized receipt and recovers visual removal count,
    //    and recovering 64 visuals-removed writes uses 1 cached receipt query and 0 committedWriteDetail calls.
    const { store: storeSaltedFallback } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-salted-fallback')
      Object.assign(storeSaltedFallback, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const v1 = { visual: { id: 'v-sf', title: 'Anchored', kind: 'diagram' as const, source: 'graph TD; A-->B;' }, createdAt: AT, anchorMessageId: null, anchorUserMessageId: 'u1' }
      storeSaltedFallback.addVisual(THREAD, v1)
      const writer = new ThreadStoreWriterOnWorker(storeSaltedFallback)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'visuals-removed', threadId: THREAD, userMessageIds: ['u1'] }, o => outcomes.push(o))
      storeSaltedFallback.deleteVisualsForTurns(THREAD, ['u1'], { runId: fake.runId, writeId: 1 })
      storeSaltedFallback.redactAll({ runId: fake.runId, writeId: 2 })
      const origReceipts = storeSaltedFallback.committedWriteReceipts.bind(storeSaltedFallback)
      vi.spyOn(storeSaltedFallback, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        if (!anon) throw new Error('cleartext key read denied')
        return origReceipts(tid, runId, min, anon)
      })
      const detailSpy = vi.spyOn(storeSaltedFallback, 'committedWriteDetail')
      Object.assign(storeSaltedFallback, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(outcomes[0]!.failed.size).toBe(0)
      expect(outcomes[0]!.error).toBeUndefined()
      expect(outcomes[0]!.removed).toBe(1)
      expect(detailSpy).not.toHaveBeenCalled()
    } finally { storeSaltedFallback.close() }

    const { store: storeVisCache } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-vis-cache')
      Object.assign(storeVisCache, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeVisCache)
      const outcomes: ThreadStoreWriteOutcome[] = []
      for (let i = 1; i <= 64; i++) {
        writer.post({ kind: 'visuals-removed', threadId: THREAD, userMessageIds: [`u-${i}`] }, o => outcomes.push(o))
        storeVisCache.deleteVisualsForTurns(THREAD, [`u-${i}`], { runId: fake.runId, writeId: i })
      }
      const receiptsSpy = vi.spyOn(storeVisCache, 'committedWriteReceipts')
      const detailSpy = vi.spyOn(storeVisCache, 'committedWriteDetail')
      Object.assign(storeVisCache, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(receiptsSpy).toHaveBeenCalledTimes(1)
      expect(detailSpy).not.toHaveBeenCalled()
      expect(outcomes).toHaveLength(64)
      expect(outcomes.every(o => o.failed.size === 0 && o.removed === 0)).toBe(true)
    } finally { storeVisCache.close() }

    // 5. Attachment field insertion order matches SQLite across all three overlay APIs.
    const { store: storeAtt } = await openStore()
    try {
      const attA = { id: 'att-1', name: 'pic.png', mimeType: 'image/png', sizeBytes: 128, pointed: true as const }
      const attB = { pointed: true as const, sizeBytes: 128, mimeType: 'image/png', name: 'pic.png', id: 'att-1' }
      const mCanon = makeMessage('canon', 'Look', { role: 'user', attachments: [attA] })
      const mDup = makeMessage('dup', 'Look', { role: 'user', attachments: [attB] })
      const evs: ThreadEvent[] = [added(mCanon), added(mDup), aliased('dup', 'canon')]
      const baseWin = storeAtt.readMessages(THREAD)
      const baseIds = storeAtt.messageIdentities(THREAD)
      const winOut = applyEventsToWindow(baseWin, evs, id => storeAtt.message(THREAD, id))
      const msgDupOut = applyEventsToMessage('dup', evs, id => storeAtt.message(THREAD, id))
      const idsOut = applyEventsToIdentities(baseIds, evs, id => storeAtt.message(THREAD, id))
      storeAtt.appendMany(THREAD, evs)
      expect(winOut.messages.map(m => m.id)).toEqual(storeAtt.readMessages(THREAD).messages.map(m => m.id))
      expect(winOut.messages.map(m => m.id)).toEqual(['canon'])
      expect(msgDupOut).toBeUndefined()
      expect(idsOut.map(m => m.id)).toEqual(storeAtt.messageIdentities(THREAD).map(m => m.id))
    } finally { storeAtt.close() }

    // 6. Deleting 64 successive hidden predecessors uses monotone floor cursor: 0 deleted IDs passed to SQLite and O(N) lookups.
    const { store: storePred } = await openStore()
    try {
      const seed: ThreadEvent[] = []
      for (let i = 0; i < 64; i++) seed.push(added(makeMessage(`h-${i}`, 'same')))
      seed.push(added(makeMessage('v-init', 'same')))
      storePred.appendMany(THREAD, seed)
      let win = storePred.readMessages(THREAD, { limit: 1 })
      let totalDeletedIdsPassed = 0
      const floorSpy = vi.spyOn(storePred, 'lastPositionEntryBefore').mockImplementation((tid, before, deleted) => {
        totalDeletedIdsPassed += deleted?.size ?? 0
        return ThreadStore.prototype.lastPositionEntryBefore.call(storePred, tid, before, deleted)
      })
      const readStored = (id: string) => storePred.message(THREAD, id)
      // Empty visible window first, then delete h-63 down to h-1 one by one and force a floor lookup each iteration.
      win = applyEventsToWindow(win, [aliased('v-init', 'h-0')], readStored)
      for (let i = 63; i >= 1; i--) {
        win = applyEventsToWindow(win, [aliased(`h-${i}`, 'h-0'), added(makeMessage(`tmp-${i}`, 'same')), aliased(`tmp-${i}`, 'h-0')], readStored)
      }
      expect(totalDeletedIdsPassed).toBe(0)
      expect(floorSpy.mock.calls.length).toBeLessThanOrEqual(66)
      expect(win.messages).toEqual([])
    } finally { storePred.close() }

    // 6b. 64 prior same-thread commits + 64 rolled-back forgets check maxWriteId in O(1) without scanning the receipt map.
    const { store: storeForgetScan } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-forget-scan')
      Object.assign(storeForgetScan, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeForgetScan)
      const outcomes: ThreadStoreWriteOutcome[] = []
      for (let i = 1; i <= 64; i++) {
        storeForgetScan.appendMany(THREAD, [added(makeMessage(`fc-${i}`, `M${i}`))], { runId: fake.runId, writeId: i })
      }
      for (let i = 0; i < 64; i++) {
        writer.post({ kind: 'forget', threadIds: [THREAD] }, o => outcomes.push(o))
      }
      // Advance watermark past the forgets so every rolled-back forget checks whether a later commit exists for THREAD.
      storeForgetScan.appendMany(THREAD, [added(makeMessage('fc-last', 'Latest'))], { runId: fake.runId, writeId: 200 })
      let receiptIterCalls = 0
      const origReceipts = storeForgetScan.committedWriteReceipts.bind(storeForgetScan)
      const receiptsSpy = vi.spyOn(storeForgetScan, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        const map = origReceipts(tid, runId, min, anon)
        return new Proxy(map, {
          get(target, prop, receiver) {
            if (prop === 'keys' || prop === 'entries' || prop === 'values' || prop === 'forEach' || prop === Symbol.iterator) {
              if (tid === THREAD) receiptIterCalls++
            }
            const value = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      })
      const forgetSpy = vi.spyOn(storeForgetScan, 'forgetMany')
      Object.assign(storeForgetScan, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(receiptsSpy).toHaveBeenCalledTimes(2)
      expect(receiptIterCalls).toBe(1)
      expect(forgetSpy).not.toHaveBeenCalled()
      expect(outcomes).toHaveLength(64)
      expect(outcomes.every(o => o.error instanceof Error)).toBe(true)
    } finally { storeForgetScan.close() }

    // 7. 128 replacements on 128 visible duplicate rows sharing one ID compose in O(N + M) and match SQLite.
    const { store: storeDupRep } = await openStore()
    try {
      const initial: ThreadEvent[] = Array.from({ length: 128 }, (_, i) => added(makeMessage('dup', `v0-${i}`)))
      storeDupRep.appendMany(THREAD, initial)
      const baseWin = storeDupRep.readMessages(THREAD)
      let idReads = 0
      const proxied = baseWin.messages.map(msg => new Proxy(msg, {
        get(target, prop, receiver) {
          if (prop === 'id') idReads++
          return Reflect.get(target, prop, receiver)
        },
      }))
      const replacements: ThreadEvent[] = Array.from({ length: 128 }, (_, i) => replaced(makeMessage('dup', `final-${i}`)))
      const out = applyEventsToWindow({ ...baseWin, messages: proxied }, replacements, id => storeDupRep.message(THREAD, id))
      storeDupRep.appendMany(THREAD, replacements)
      expect(out.messages).toEqual(storeDupRep.readMessages(THREAD).messages)
      expect(out.messages).toHaveLength(128)
      expect(out.messages.every(m => m.text === 'final-127')).toBe(true)
      expect(idReads).toBeLessThanOrEqual(1_024)
    } finally { storeDupRep.close() }

    // 8. Compound main-thread addWakeUp (hidden + asks) rolls back atomically on failure so SQLite and caches agree.
    const { store: storeWakeAtom } = await openStore()
    try {
      let uncommittedHidden: unknown
      const origStatement = (storeWakeAtom as unknown as { statement: (sql: string) => unknown }).statement.bind(storeWakeAtom)
      vi.spyOn(storeWakeAtom as unknown as { statement: (sql: string) => unknown }, 'statement').mockImplementation((sql: string) => {
        if (sql.includes('INSERT INTO wake_ups') && sql.includes('watcher_asks')) {
          uncommittedHidden = storeWakeAtom.connection().prepare('SELECT hidden FROM wake_ups WHERE thread_id = ? AND message_id = ?').get(THREAD, 'w-1')?.hidden
          throw new Error('asks insert failed')
        }
        return origStatement(sql)
      })
      expect(() => storeWakeAtom.addWakeUp(THREAD, 'w-1', [{ target: { hostId: 'local', threadId: THREAD }, requestCardId: 'r-1', kind: 'permission' }], true)).toThrow('asks insert failed')
      expect(uncommittedHidden).toBe(1)
      expect(storeWakeAtom.wakeUps(THREAD).has('w-1')).toBe(false)
      expect(storeWakeAtom.hiddenWakeUps(THREAD).has('w-1')).toBe(false)
      // Re-reading fresh (clearing caches) proves the hidden row was rolled back in SQLite too.
      storeWakeAtom.committedElsewhere([THREAD])
      expect(storeWakeAtom.wakeUps(THREAD).has('w-1')).toBe(false)
      expect(storeWakeAtom.hiddenWakeUps(THREAD).has('w-1')).toBe(false)
    } finally { storeWakeAtom.close() }
  })

  it('keeps takeover retryable after transient redaction errors, erases salted receipts on main forget, and preserves O(N+M) overlay & recovery invariants', async () => {
    // 1. Transient activity_redactions read failure during writeOnMain leaves query_only=ON, then succeeds on next write once cleared.
    const { store: storeRetry } = await openStore()
    try {
      const db = storeRetry.connection()
      db.exec('PRAGMA query_only=ON; PRAGMA wal_autocheckpoint=0')
      const fake = makeFakeWorker('run-retry-takeover')
      Object.assign(storeRetry, { worker: fake.worker })
      let failRedactions = true
      const origStatement = (storeRetry as unknown as { statement: (sql: string) => unknown }).statement.bind(storeRetry)
      vi.spyOn(storeRetry as unknown as { statement: (sql: string) => unknown }, 'statement').mockImplementation((sql: string) => {
        if (failRedactions && sql.includes('SELECT identity_hash FROM activity_redactions')) throw new Error('transient redaction error')
        return origStatement(sql)
      })
      expect(() => (storeRetry as unknown as { writeOnMain: () => void }).writeOnMain()).toThrow('transient redaction error')
      // While the error persists, writes stay refused and query_only stays ON.
      expect(() => storeRetry.appendMany(THREAD, [added(makeMessage('m-fail', 'Blocked'))])).toThrow('transient redaction error')
      // Once the transient error clears, the very next write completes takeover and succeeds.
      failRedactions = false
      expect(() => storeRetry.appendMany(THREAD, [added(makeMessage('m-ok-1', 'Saved 1'))])).not.toThrow()
      expect(() => storeRetry.appendMany(THREAD, [added(makeMessage('m-ok-2', 'Saved 2'))])).not.toThrow()
      expect(storeRetry.readMessages(THREAD).messages.map(m => m.id)).toEqual(['m-ok-1', 'm-ok-2'])
    } finally { storeRetry.close() }

    // 2. drain(0) with a stopped worker abandons immediately without starting worker takeover or lock probes.
    const { store: storeStoppedDrain } = await openStore()
    try {
      const fake = makeFakeWorker('run-stopped-drain')
      let drainCalled = false
      Object.assign(fake.worker, { drain: () => { drainCalled = true; return false } })
      Object.assign(storeStoppedDrain, { worker: fake.worker })
      const writer = new ThreadStoreWriterOnWorker(storeStoppedDrain)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('m-sd', 'Pending'))] }, o => outcomes.push(o))
      const lockSpy = vi.spyOn(storeStoppedDrain as unknown as { writeLockFree: () => boolean }, 'writeLockFree')
      const mainSpy = vi.spyOn(storeStoppedDrain as unknown as { writeOnMain: () => void }, 'writeOnMain')
      writer.drain(0)
      expect(drainCalled).toBe(false)
      expect(lockSpy).not.toHaveBeenCalled()
      expect(mainSpy).not.toHaveBeenCalled()
      expect(outcomes).toHaveLength(1)
      expect(outcomes[0]!.error).toBeInstanceOf(Error)
      expect(writer.unconfirmed()).toBe(false)
    } finally { storeStoppedDrain.close() }

    // 3. Main-thread forgetMany (without worker receipt) after redactAll deletes salted receipts in SQLite.
    const { store: storeMainForget, path: mainForgetPath } = await openStore()
    try {
      storeMainForget.appendMany(THREAD, [added(makeMessage('m-s', 'Secret'))], { runId: 'run-salted-del', writeId: 1 })
      storeMainForget.redactAll({ runId: 'run-salted-del', writeId: 2 })
      const anonKey = anonReceiptThread('run-salted-del', THREAD)
      expect(storeMainForget.committedWriteReceipts(anonKey, 'run-salted-del', 1, true).has(1)).toBe(true)
      storeMainForget.forgetMany([THREAD])
      expect(storeMainForget.committedWriteReceipts(anonKey, 'run-salted-del', 1, true).size).toBe(0)
      const raw = new DatabaseSync(mainForgetPath)
      try {
        const remaining = raw.prepare('SELECT COUNT(*) AS n FROM event_write_receipts WHERE thread_id = ? AND anonymized = 1').get(anonKey)
        expect(Number(remaining?.n ?? -1)).toBe(0)
      } finally { raw.close() }
    } finally { storeMainForget.close() }

    // 4. visuals-removed (ID 1) + forget (ID 2): single query covers both, and a widening read error never discards an already-cached forget.
    const { store: storeWiden } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-widen-safe')
      Object.assign(storeWiden, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const v1 = { visual: { id: 'v-ws', title: 'Anchored', kind: 'diagram' as const, source: 'graph TD; A-->B;' }, createdAt: AT, anchorMessageId: null, anchorUserMessageId: 'u1' }
      storeWiden.addVisual(THREAD, v1)
      const writer = new ThreadStoreWriterOnWorker(storeWiden)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'visuals-removed', threadId: THREAD, userMessageIds: ['u1'] }, o => outcomes.push(o))
      writer.post({ kind: 'forget', threadIds: [THREAD] }, o => outcomes.push(o))
      storeWiden.deleteVisualsForTurns(THREAD, ['u1'], { runId: fake.runId, writeId: 1 })
      storeWiden.forgetMany([THREAD], { runId: fake.runId, writeId: 2 })
      const receiptsSpy = vi.spyOn(storeWiden, 'committedWriteReceipts')
      const scrubSpy = vi.spyOn(storeWiden, 'scrubLog')
      Object.assign(storeWiden, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(receiptsSpy).toHaveBeenCalledTimes(1)
      expect(scrubSpy).toHaveBeenCalledTimes(1)
      expect(outcomes[0]!.removed).toBe(1)
      expect(outcomes[1]!.failed.size).toBe(0)
    } finally { storeWiden.close() }

    // 5. Partial activities recovery preserves 'Duplicate thread activity identity' for throwIfFailed,
    //    and partial event-batches with an empty sibling keeps error === undefined.
    const { store: storePartRec } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-part-rec')
      Object.assign(storePartRec, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storePartRec)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const good = { id: 'g-1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'G', status: 'completed' as const, command: 'g' }
      const dup = { id: 'd-1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'D', status: 'completed' as const, command: 'd' }
      writer.post({ kind: 'activities', entries: [{ threadId: 't-good', activities: [good] }, { threadId: 't-bad', activities: [dup, dup] }] }, o => outcomes.push(o))
      writer.post({ kind: 'event-batches', batches: new Map<string, readonly ThreadEvent[]>([['t-empty', []], ['t-bad-ev', [added(makeMessage('mb', 'Bad'))]]]) }, o => outcomes.push(o))
      storePartRec.syncActivities('t-good', [good], undefined, { runId: fake.runId, writeId: 1 })
      // Simulate worker advancing watermark on write 2 where t-bad-ev rolled back its savepoint and t-empty had no events.
      storePartRec.appendMany('t-unrelated', [added(makeMessage('u-w', 'Bump'))], { runId: fake.runId, writeId: 2 })
      Object.assign(storePartRec, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect([...outcomes[0]!.failed]).toEqual(['t-bad'])
      expect(() => throwIfFailed(outcomes[0]!)).toThrow('Duplicate thread activity identity')
      expect([...outcomes[1]!.failed]).toEqual(['t-bad-ev'])
      expect(outcomes[1]!.error).toBeUndefined()
    } finally { storePartRec.close() }

    // 6. Single-message applyEventsToMessage matches SQLite on stored messages with opposite attachment key order.
    const att1 = { id: 'att-1', name: 'pic.png', mimeType: 'image/png', sizeBytes: 128, pointed: true as const }
    const att2 = { pointed: true as const, sizeBytes: 128, mimeType: 'image/png', name: 'pic.png', id: 'att-1' }
    const storedMap = new Map<string, AgentMessage>([
      ['canon', makeMessage('canon', 'Look', { role: 'user', attachments: [att1] })],
      ['dup', makeMessage('dup', 'Look', { role: 'user', attachments: [att2] })],
    ])
    expect(applyEventsToMessage('dup', [aliased('dup', 'canon')], id => storedMap.get(id))).toBeUndefined()

    // 7. 1,024 hidden duplicate rows skip in O(1) floor queries (not 1,025), and chained hidden deletions share one versioned log with 0 copies + immutable branching.
    const { store: storeManyDup } = await openStore()
    try {
      const seed: ThreadEvent[] = [added(makeMessage('canon-a', 'same')), added(makeMessage('canon-b', 'same'))]
      for (let i = 0; i < 1_024; i++) seed.push(added(makeMessage('dup', 'same')))
      seed.push(added(makeMessage('tail', 'same')))
      storeManyDup.appendMany(THREAD, seed)
      const baseWin = storeManyDup.readMessages(THREAD, { limit: 1 })
      const floorSpy = vi.spyOn(storeManyDup, 'lastPositionEntryBefore')
      const after = applyEventsToWindow(
        baseWin,
        [aliased('dup', 'canon-a'), aliased('tail', 'canon-a'), added(makeMessage('next', 'same'))],
        id => storeManyDup.message(THREAD, id),
      )
      expect(floorSpy.mock.calls.length).toBeLessThanOrEqual(4)
      expect(after.firstPosition).toBe(2)
      expect(after.lastPosition).toBe(2)
      expect(after.messages.map(m => m.id)).toEqual(['next'])

      // Branch immutability on HiddenStateSnapshot: two mutating branches from `after` fork cleanly without mutating each other.
      const branchA = applyEventsToWindow(after, [aliased('canon-a', 'next')], id => storeManyDup.message(THREAD, id))
      const branchB = applyEventsToWindow(after, [aliased('canon-b', 'next')], id => storeManyDup.message(THREAD, id))
      expect(windowPositionSource(branchA)?.hiddenState?.log).not.toBe(windowPositionSource(branchB)?.hiddenState?.log)
      expect(windowPositionSource(branchA)?.hiddenState?.log.entries.has('canon-b')).toBe(false)
      expect(windowPositionSource(branchB)?.hiddenState?.log.entries.has('canon-a')).toBe(false)
    } finally { storeManyDup.close() }

    // 8. Interleaved add + append and add + replace for the same duplicate ID stay strictly linear (O(N) field reads) in both window and page readers.
    const { store: storeInterleave } = await openStore()
    try {
      let appendReads = 0
      let replaceReads = 0
      const appendEvents: ThreadEvent[] = []
      const replaceEvents: ThreadEvent[] = []
      for (let i = 0; i < 64; i++) {
        appendEvents.push(added(makeMessage('dup', `a${i}:`)))
        const rawApp = appended('dup', `${i},`)
        appendEvents.push(new Proxy(rawApp, {
          get(target, prop, receiver) {
            if (prop === 'appendText') appendReads++
            return Reflect.get(target, prop, receiver)
          },
        }))
        replaceEvents.push(added(makeMessage('dup', `r${i}`)))
        const rawRepMsg = makeMessage('dup', `rep-${i}`)
        const proxiedMsg = new Proxy(rawRepMsg, {
          get(target, prop, receiver) {
            if (prop === 'text') replaceReads++
            return Reflect.get(target, prop, receiver)
          },
        })
        replaceEvents.push(replaced(proxiedMsg))
      }
      const winApp = applyEventsToWindow(storeInterleave.readMessages(THREAD), appendEvents, id => storeInterleave.message(THREAD, id))
      const pageApp = pageWithEvents(opts => storeInterleave.readMessages(THREAD, opts), -1, appendEvents, {})
      storeInterleave.appendMany(THREAD, appendEvents)
      const sqlApp = storeInterleave.readMessages(THREAD).messages
      expect(winApp.messages).toEqual(sqlApp)
      expect(pageApp.messages).toEqual(sqlApp)
      expect(appendReads).toBeLessThanOrEqual(256)

      const { store: storeInterleaveRep } = await openStore()
      try {
        const winRep = applyEventsToWindow(storeInterleaveRep.readMessages(THREAD), replaceEvents, id => storeInterleaveRep.message(THREAD, id))
        const pageRep = pageWithEvents(opts => storeInterleaveRep.readMessages(THREAD, opts), -1, replaceEvents, {})
        storeInterleaveRep.appendMany(THREAD, replaceEvents)
        const sqlRep = storeInterleaveRep.readMessages(THREAD).messages
        expect(winRep.messages).toEqual(sqlRep)
        expect(pageRep.messages).toEqual(sqlRep)
        expect(replaceReads).toBeLessThanOrEqual(512)
      } finally { storeInterleaveRep.close() }
    } finally { storeInterleave.close() }

    // 9. Round 18 regressions:
    //    (a) Memory-mode forgetMany after history-off erases salted receipts on the durable file.
    const { store: storeMemForget, path: memForgetPath } = await openStore()
    try {
      storeMemForget.appendMany(THREAD, [added(makeMessage('m-mf', 'Secret'))], { runId: 'run-mem-forget', writeId: 1 })
      storeMemForget.redactAll({ runId: 'run-mem-forget', writeId: 2 })
      storeMemForget.enterMemory()
      storeMemForget.forgetMany([THREAD])
      const anonKey = anonReceiptThread('run-mem-forget', THREAD)
      const raw = new DatabaseSync(memForgetPath)
      try {
        const remaining = raw.prepare('SELECT COUNT(*) AS n FROM event_write_receipts WHERE thread_id = ? AND anonymized = 1').get(anonKey)
        expect(Number(remaining?.n ?? -1)).toBe(0)
      } finally { raw.close() }
    } finally { storeMemForget.close() }

    //    (b) Rolled-back forget(A, B) refuses to replay after an overlapping forget(A) commits, preserving B.
    const { store: storeOverlapForget } = await openStore()
    try {
      storeOverlapForget.appendMany('t-a', [added(makeMessage('ma', 'A'))])
      storeOverlapForget.appendMany('t-b', [added(makeMessage('mb', 'Keep B'))])
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-overlap-forget')
      Object.assign(storeOverlapForget, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeOverlapForget)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'forget', threadIds: ['t-a', 't-b'] }, o => outcomes.push(o))
      writer.post({ kind: 'forget', threadIds: ['t-a'] }, o => outcomes.push(o))
      // Write 1 rolled back; Write 2 committed forget(A) only.
      storeOverlapForget.forgetMany(['t-a'], { runId: fake.runId, writeId: 2 })
      Object.assign(storeOverlapForget, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect([...outcomes[0]!.failed].sort()).toEqual(['t-a', 't-b'])
      expect(outcomes[0]!.error).toBeInstanceOf(Error)
      expect(outcomes[1]!.failed.size).toBe(0)
      expect(storeOverlapForget.readMessages('t-b').messages.map(m => m.id)).toEqual(['mb'])
    } finally { storeOverlapForget.close() }

    //    (c) Partial event-batches receipt-read error with an empty sibling keeps error === undefined,
    //        and partial activities recovery preserves deterministic ZodError for invalid sequence (-1).
    const { store: storePartSchema } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-part-schema')
      Object.assign(storePartSchema, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storePartSchema)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const good = { id: 'g-1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'G', status: 'completed' as const, command: 'g' }
      const badSeq = { id: 'b-1', turnId: 't1', sequence: -1, kind: 'command' as const, title: 'Bad', status: 'completed' as const, command: 'b' }
      writer.post({ kind: 'activities', entries: [{ threadId: 't-good', activities: [good] }, { threadId: 't-bad-seq', activities: [badSeq] }] }, o => outcomes.push(o))
      writer.post({ kind: 'event-batches', batches: new Map<string, readonly ThreadEvent[]>([['t-err', [added(makeMessage('me', 'E'))]], ['t-empty', []]]) }, o => outcomes.push(o))
      storePartSchema.syncActivities('t-good', [good], undefined, { runId: fake.runId, writeId: 1 })
      storePartSchema.appendMany('t-bump', [added(makeMessage('mb', 'B'))], { runId: fake.runId, writeId: 2 })
      const origReceipts = storePartSchema.committedWriteReceipts.bind(storePartSchema)
      vi.spyOn(storePartSchema, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        if (tid === 't-err') throw new Error('t-err unreadable')
        return origReceipts(tid, runId, min, anon)
      })
      Object.assign(storePartSchema, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect([...outcomes[0]!.failed]).toEqual(['t-bad-seq'])
      let thrown: unknown
      try { throwIfFailed(outcomes[0]!) } catch (e) { thrown = e }
      expect((thrown as { name?: string })?.name).toBe('ZodError')
      expect([...outcomes[1]!.failed]).toEqual(['t-err'])
      expect(outcomes[1]!.error).toBeUndefined()
    } finally { storePartSchema.close() }

    //    (d) Deleting 64 distinct hidden predecessors in ONE batch before requesting the floor passes 0 excluded IDs to SQLite.
    const { store: storeBatchDistinct } = await openStore()
    try {
      const seed: ThreadEvent[] = [added(makeMessage('h-base', 'same'))]
      for (let i = 0; i < 64; i++) seed.push(added(makeMessage(`hd-${i}`, 'same')))
      seed.push(added(makeMessage('v-tail', 'same')))
      storeBatchDistinct.appendMany(THREAD, seed)
      const baseWin = storeBatchDistinct.readMessages(THREAD, { limit: 1 })
      let excludedTotal = 0
      const floorSpy = vi.spyOn(storeBatchDistinct, 'lastPositionEntryBefore').mockImplementation((tid, before, deleted) => {
        excludedTotal += deleted?.size ?? 0
        return ThreadStore.prototype.lastPositionEntryBefore.call(storeBatchDistinct, tid, before, deleted)
      })
      const batchEvents: ThreadEvent[] = [
        ...Array.from({ length: 64 }, (_, i) => aliased(`hd-${i}`, 'h-base')),
        aliased('v-tail', 'h-base'),
        added(makeMessage('after-all', 'Next')),
      ]
      const out = applyEventsToWindow(baseWin, batchEvents, id => storeBatchDistinct.message(THREAD, id))
      expect(excludedTotal).toBe(0)
      expect(floorSpy.mock.calls.length).toBeLessThanOrEqual(66)
      expect(out.firstPosition).toBe(1)
      expect(out.lastPosition).toBe(1)
    } finally { storeBatchDistinct.close() }

    // 10. Round 19 regressions:
    //     (a) Memory-mode forgetMany retries an interrupted durable WAL scrub after a busy checkpoint on the durable connection.
    const { store: storeScrubRetry } = await openStore()
    try {
      storeScrubRetry.appendMany(THREAD, [added(makeMessage('m-sr', 'Secret'))], { runId: 'run-scrub-retry', writeId: 1 })
      storeScrubRetry.redactAll({ runId: 'run-scrub-retry', writeId: 2 })
      storeScrubRetry.enterMemory()
      const memDb = storeScrubRetry.connection()
      let busyOnce = true
      let durableCheckpointAttempts = 0
      const origPrepare = DatabaseSync.prototype.prepare
      const prepSpy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
        const stmt = origPrepare.call(this, sql)
        if (this !== memDb && sql.includes('wal_checkpoint(TRUNCATE)')) {
          const origGet = stmt.get.bind(stmt)
          return Object.assign(stmt, {
            get: (...args: unknown[]) => {
              durableCheckpointAttempts++
              if (busyOnce) { busyOnce = false; return { busy: 1 } }
              return (origGet as (...a: unknown[]) => unknown)(...args)
            },
          })
        }
        return stmt
      })
      try {
        expect(() => storeScrubRetry.forgetMany([THREAD])).toThrow('The history log could not be cleared')
        expect(durableCheckpointAttempts).toBe(1)
        expect(() => storeScrubRetry.forgetMany([THREAD])).not.toThrow()
        expect(durableCheckpointAttempts).toBe(2)
      } finally { prepSpy.mockRestore() }
    } finally { storeScrubRetry.close() }

    //     (b) Mixed consecutive duplicate predecessors (64 distinct IDs x 2 copies) bound excluded IDs linearly (<= 2 per query).
    const { store: storeMixedDup } = await openStore()
    try {
      const seed: ThreadEvent[] = [added(makeMessage('h-base', 'same'))]
      for (let i = 0; i < 64; i++) {
        seed.push(added(makeMessage(`md-${i}`, 'same')))
        seed.push(added(makeMessage(`md-${i}`, 'same')))
      }
      seed.push(added(makeMessage('v-tail', 'same')))
      storeMixedDup.appendMany(THREAD, seed)
      const baseWin = storeMixedDup.readMessages(THREAD, { limit: 1 })
      let maxExcluded = 0
      let excludedTotal = 0
      vi.spyOn(storeMixedDup, 'lastPositionEntryBefore').mockImplementation((tid, before, deleted) => {
        const size = deleted?.size ?? 0
        if (size > maxExcluded) maxExcluded = size
        excludedTotal += size
        return ThreadStore.prototype.lastPositionEntryBefore.call(storeMixedDup, tid, before, deleted)
      })
      const evs: ThreadEvent[] = [
        ...Array.from({ length: 64 }, (_, i) => aliased(`md-${i}`, 'h-base')),
        aliased('v-tail', 'h-base'),
        added(makeMessage('after-md', 'Next')),
      ]
      const out = applyEventsToWindow(baseWin, evs, id => storeMixedDup.message(THREAD, id))
      expect(maxExcluded).toBeLessThanOrEqual(2)
      expect(excludedTotal).toBeLessThanOrEqual(256)
      expect(out.firstPosition).toBe(1)
    } finally { storeMixedDup.close() }

    //     (c) Confirmation callback error thrown inside abandon() after worker.drain() returns false propagates without double-abandon.
    const { store: storeAbandonProp } = await openStore()
    try {
      const fake = makeFakeWorker('run-abandon-prop')
      Object.assign(fake.worker, { drain: () => false })
      Object.assign(storeAbandonProp, { worker: fake.worker })
      const writer = new ThreadStoreWriterOnWorker(storeAbandonProp)
      writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('m-ap', 'A'))] }, () => { throw new Error('confirm boom') })
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        expect(() => writer.drain(10)).toThrow('confirm boom')
        expect(warnSpy.mock.calls.filter(([msg]) => msg === 'thread-store-worker-unanswered')).toHaveLength(1)
      } finally { warnSpy.mockRestore() }
    } finally { storeAbandonProp.close() }

    //     (d) history-off confirmation passes remaining drain budget to enterMemory (deterministic clock),
    //         delivers failure confirmation if enterMemory throws, AND keeps held writes off durable SQLite.
    const { store: storeHistConfirm } = await openStore()
    const histClock = 12_000
    const histNowSpy = vi.spyOn(performance, 'now').mockImplementation(() => histClock)
    try {
      const fake = makeFakeWorker('run-hist-confirm')
      Object.assign(storeHistConfirm, { worker: fake.worker })
      const writer = new ThreadStoreWriterOnWorker(storeHistConfirm)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'history-off', reopen: false, threads: [] }, o => outcomes.push(o))
      writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('priv-held', 'Must not touch disk'))] }, o => outcomes.push(o))
      let passedLimit: number | undefined
      vi.spyOn(storeHistConfirm, 'enterMemory').mockImplementation(limit => {
        passedLimit = limit
        throw new Error('enterMemory redactions failed')
      })
      Object.assign(fake.worker, {
        drain: () => {
          fake.pending()[0]!.settle({ outcome: { failed: new Set(), memory: true } })
          return true
        },
      })
      writer.drain(5)
      expect(passedLimit).toBe(5)
      expect(outcomes).toHaveLength(2)
      expect(outcomes[0]!.error).toBeInstanceOf(Error)
      expect(outcomes[1]!.error).toBeInstanceOf(Error)
      expect(storeHistConfirm.ephemeral).toBe(false)
      expect(storeHistConfirm.readMessages(THREAD).messages).toEqual([])
      expect(writer.unconfirmed()).toBe(false)
    } finally { histNowSpy.mockRestore(); storeHistConfirm.close() }

    //     (e) Unreadable later forget(empty) does not fail empty sibling; deadline expiry on partial event-batch keeps error === undefined;
    //         partial activities recovery skips redacted invalid activity and reports the retained activity's ZodError.
    const { store: storeMixedRec } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-mixed-rec')
      Object.assign(storeMixedRec, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      storeMixedRec.redactActivityIdentities('t-act-bad', ['redacted-bad-seq'])
      const writer = new ThreadStoreWriterOnWorker(storeMixedRec)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const batches = new Map<string, readonly ThreadEvent[]>([['t-empty', []], ['t-ok', [added(makeMessage('mok', 'Ok'))]]])
      writer.post({ kind: 'event-batches', batches }, o => outcomes.push(o))
      writer.post({ kind: 'forget', threadIds: ['t-empty'] }, o => outcomes.push(o))
      const goodAct = { id: 'ok-1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'Ok', status: 'completed' as const, command: 'ok' }
      const redactedBad = { id: 'redacted-bad-seq', turnId: 't1', sequence: -1, kind: 'command' as const, title: 'Red', status: 'completed' as const, command: 'r' }
      const retainedBadStatus = { id: 'ret-bad-status', turnId: 't1', sequence: 2, kind: 'command' as const, title: 'Bad', status: 'bogus' as 'completed', command: 'b' }
      writer.post({ kind: 'activities', entries: [{ threadId: 't-act-ok', activities: [goodAct] }, { threadId: 't-act-bad', activities: [redactedBad, retainedBadStatus] }] }, o => outcomes.push(o))
      storeMixedRec.appendBatches(batches, { runId: fake.runId, writeId: 1 })
      storeMixedRec.syncActivities('t-act-ok', [goodAct], undefined, { runId: fake.runId, writeId: 3 })
      const origReceipts = storeMixedRec.committedWriteReceipts.bind(storeMixedRec)
      vi.spyOn(storeMixedRec, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        if (tid === '') throw new Error('forget receipt denied')
        return origReceipts(tid, runId, min, anon)
      })
      Object.assign(storeMixedRec, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(outcomes[0]!.failed.size).toBe(0)
      expect(outcomes[0]!.error).toBeUndefined()
      expect([...outcomes[2]!.failed]).toEqual(['t-act-bad'])
      let zodErr: { issues?: { path?: unknown[] }[] } | undefined
      try { throwIfFailed(outcomes[2]!) } catch (e) { zodErr = e as { issues?: { path?: unknown[] }[] } }
      expect(zodErr?.issues?.[0]?.path).toEqual(['status'])
    } finally { storeMixedRec.close() }

    // 11. Round 20 regressions:
    //     (a) Takeover retry invalidates `redactionChecks` after reloading `activity_redactions`, so erased activity is never restored.
    const { store: storeRedCache, path: redCachePath } = await openStore()
    try {
      const erased = { id: 'act-erased', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'Secret', status: 'completed' as const, command: 'secret' }
      storeRedCache.syncActivities(THREAD, [erased])
      // Simulate worker redacting `act-erased` on disk while main's cache does not hold it yet.
      const workerConn = new ThreadStore(redCachePath, undefined, null)
      workerConn.open({ onMain: true })
      try { workerConn.redactActivityIdentities(THREAD, ['act-erased']) } finally { workerConn.close() }
      const db = storeRedCache.connection()
      db.exec('PRAGMA query_only=ON; PRAGMA wal_autocheckpoint=0')
      const fake = makeFakeWorker('run-red-cache')
      Object.assign(storeRedCache, { worker: fake.worker })
      let failOnce = true
      const origStatement = (storeRedCache as unknown as { statement: (sql: string) => unknown }).statement.bind(storeRedCache)
      vi.spyOn(storeRedCache as unknown as { statement: (sql: string) => unknown }, 'statement').mockImplementation((sql: string) => {
        if (failOnce && sql.includes('SELECT identity_hash FROM activity_redactions')) { failOnce = false; throw new Error('transient') }
        return origStatement(sql)
      })
      expect(() => (storeRedCache as unknown as { writeOnMain: () => void }).writeOnMain()).toThrow('transient')
      // Cache `false` in `redactionChecks` before takeover retry succeeds.
      expect(storeRedCache.isActivityRedacted(THREAD, 'act-erased')).toBe(false)
      // Retry succeeds, reloads redactions, invalidates `redactionChecks`, and skips restoring `act-erased`.
      storeRedCache.syncActivities(THREAD, [erased])
      expect(storeRedCache.readActivities(THREAD)).toEqual([])
    } finally { storeRedCache.close() }

    //     (b) Denied receipt SELECT in memory-mode forgetMany throws instead of caching `durableReceiptsClean`, and retry erases salted receipt.
    const { store: storeDenyRead, path: denyPath } = await openStore()
    try {
      storeDenyRead.appendMany(THREAD, [added(makeMessage('m-dr', 'Secret'))], { runId: 'run-deny', writeId: 1 })
      storeDenyRead.redactAll({ runId: 'run-deny', writeId: 2 })
      storeDenyRead.enterMemory()
      const memDb = storeDenyRead.connection()
      let denyOnce = true
      const origPrepare = DatabaseSync.prototype.prepare
      const prepSpy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
        if (denyOnce && this !== memDb && sql.includes('FROM event_write_receipts')) {
          denyOnce = false
          throw new Error('sqlite read denied')
        }
        return origPrepare.call(this, sql)
      })
      try {
        expect(() => storeDenyRead.forgetMany([THREAD])).toThrow('sqlite read denied')
        expect(() => storeDenyRead.forgetMany([THREAD])).not.toThrow()
      } finally { prepSpy.mockRestore() }
      const raw = new DatabaseSync(denyPath)
      try {
        const count = raw.prepare('SELECT COUNT(*) AS n FROM event_write_receipts WHERE thread_id = ? AND anonymized = 1').get(anonReceiptThread('run-deny', THREAD))
        expect(Number(count?.n ?? -1)).toBe(0)
      } finally { raw.close() }
    } finally { storeDenyRead.close() }

    //     (c) enterMemory(10) recomputes remaining budget after reading redactions before calling close(remaining).
    const { store: storeMemBudget } = await openStore()
    let memNow = 5_000
    const memNowSpy = vi.spyOn(performance, 'now').mockImplementation(() => memNow)
    try {
      const origStatement = (storeMemBudget as unknown as { statement: (sql: string) => unknown }).statement.bind(storeMemBudget)
      vi.spyOn(storeMemBudget as unknown as { statement: (sql: string) => unknown }, 'statement').mockImplementation((sql: string) => {
        if (sql.includes('SELECT identity_hash FROM activity_redactions')) memNow += 12
        return origStatement(sql)
      })
      let closeBudget: number | undefined
      const origClose = storeMemBudget.close.bind(storeMemBudget)
      vi.spyOn(storeMemBudget, 'close').mockImplementation(limit => {
        closeBudget = limit
        return origClose(limit)
      })
      storeMemBudget.enterMemory(10)
      expect(closeBudget).toBe(0)
    } finally { memNowSpy.mockRestore(); storeMemBudget.close() }

    //     (d) Throwing confirmation inside worker.drain() propagates without falsely abandoning a second committed write,
    //         and still abandons a second write that timed out (frozen clock).
    const { store: storeDrainThrow } = await openStore()
    const drainThrowNowSpy = vi.spyOn(performance, 'now').mockReturnValue(9_000)
    try {
      const fake = makeFakeWorker('run-drain-throw')
      Object.assign(storeDrainThrow, { worker: fake.worker })
      const writer = new ThreadStoreWriterOnWorker(storeDrainThrow)
      const secondOutcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'events', threadId: 't-1', events: [added(makeMessage('m1', '1'))] }, () => { throw new Error('cb1 boom') })
      writer.post({ kind: 'events', threadId: 't-2', events: [added(makeMessage('m2', '2'))] }, o => secondOutcomes.push(o))
      Object.assign(fake.worker, {
        drain: () => {
          let err: unknown
          try { fake.pending()[0]!.settle({ outcome: { failed: new Set() } }) } catch (e) { err = e }
          fake.pending()[1]!.settle({ outcome: { failed: new Set() } })
          if (err !== undefined) throw err
          return true
        },
      })
      expect(() => writer.drain(10)).toThrow('cb1 boom')
      expect(secondOutcomes).toHaveLength(1)
      expect(secondOutcomes[0]!.failed.size).toBe(0)
      expect(writer.unconfirmed('t-2')).toBe(false)

      // When write 2 times out after write 1's confirmation throws, drain() abandons write 2 and rethrows cb1 boom.
      const timedOutOutcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'events', threadId: 't-3', events: [added(makeMessage('m3', '3'))] }, () => { throw new Error('cb3 boom') })
      writer.post({ kind: 'events', threadId: 't-4', events: [added(makeMessage('m4', '4'))] }, o => timedOutOutcomes.push(o))
      Object.assign(fake.worker, {
        drain: () => {
          fake.pending()[2]!.settle({ outcome: { failed: new Set() } })
          return false
        },
      })
      expect(() => writer.drain(10)).toThrow('cb3 boom')
      expect(timedOutOutcomes).toHaveLength(1)
      expect([...timedOutOutcomes[0]!.failed]).toEqual(['t-4'])
      expect(writer.unconfirmed('t-4')).toBe(false)
    } finally { drainThrowNowSpy.mockRestore(); storeDrainThrow.close() }

    //     (e) Partial activities recovery prefers deterministic ZodError over a sibling's receipt read error.
    const { store: storeActPref } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-act-pref')
      Object.assign(storeActPref, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeActPref)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const okAct = { id: 'ok-1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'Ok', status: 'completed' as const, command: 'ok' }
      const badStatus = { id: 'bad-1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'Bad', status: 'bogus' as 'completed', command: 'b' }
      writer.post({
        kind: 'activities',
        entries: [
          { threadId: 't-good', activities: [okAct] },
          { threadId: 't-io', activities: [okAct] },
          { threadId: 't-bad', activities: [badStatus] },
        ],
      }, o => outcomes.push(o))
      storeActPref.syncActivities('t-good', [okAct], undefined, { runId: fake.runId, writeId: 1 })
      const origReceipts = storeActPref.committedWriteReceipts.bind(storeActPref)
      vi.spyOn(storeActPref, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        if (tid === 't-io') throw new Error('sibling io error')
        return origReceipts(tid, runId, min, anon)
      })
      Object.assign(storeActPref, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect([...outcomes[0]!.failed].sort()).toEqual(['t-bad', 't-io'])
      let thrown: { name?: string; issues?: { path?: unknown[] }[] } | undefined
      try { throwIfFailed(outcomes[0]!) } catch (e) { thrown = e as { name?: string; issues?: { path?: unknown[] }[] } }
      expect(thrown?.name).toBe('ZodError')
      expect(thrown?.issues?.[0]?.path).toEqual(['status'])
    } finally { storeActPref.close() }
  })

  it('guards failed history-off privacy barrier, retries maintenance without deadlock, survives throwing confirmations, and keeps O(1) queue and deferred hidden ops', async () => {
    // 1. Failed history-off (enterMemory failure + worker-loss takeover failure) holds private writes off durable SQLite,
    //    and a retry of history-off runs ahead of held private writes and flushes them into memory once ephemeral.
    const { store: storePrivEmpty } = await openStore()
    try {
      const fake = makeFakeWorker('run-priv-empty')
      Object.assign(storePrivEmpty, { worker: fake.worker })
      const writer = new ThreadStoreWriterOnWorker(storePrivEmpty)
      const histOutcomes: ThreadStoreWriteOutcome[] = []
      const privOutcomes: ThreadStoreWriteOutcome[] = []
      const retryOutcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'history-off', reopen: false, threads: [] }, o => histOutcomes.push(o))
      const enterSpy = vi.spyOn(storePrivEmpty, 'enterMemory').mockImplementationOnce(() => {
        throw new Error('enterMemory failed once')
      })
      fake.pending()[0]!.settle({ outcome: { failed: new Set(), memory: true } })
      expect(histOutcomes).toHaveLength(1)
      expect(String(histOutcomes[0]!.error)).toContain('enterMemory failed once')
      // Worker exited; queue is now empty, yet a new private write MUST NOT take the empty-queue durable fast path.
      Object.assign(storePrivEmpty, { worker: undefined })
      writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('secret-1', 'private'))] }, o => privOutcomes.push(o))
      expect(privOutcomes).toHaveLength(0)
      expect(storePrivEmpty.ephemeral).toBe(false)
      expect(storePrivEmpty.readMessages(THREAD, { limit: 10 }).messages).toEqual([])
      // Retrying history-off while `secret-1` is already held must not deadlock: it switches to memory then flushes `secret-1` there.
      enterSpy.mockRestore()
      writer.post({ kind: 'history-off', reopen: false, threads: [] }, o => retryOutcomes.push(o))
      expect(retryOutcomes).toHaveLength(1)
      expect(retryOutcomes[0]!.error).toBeUndefined()
      expect(storePrivEmpty.ephemeral).toBe(true)
      expect(privOutcomes).toHaveLength(1)
      expect(privOutcomes[0]!.error).toBeUndefined()
      expect(storePrivEmpty.readMessages(THREAD, { limit: 10 }).messages.map(m => m.text)).toEqual(['private'])
    } finally { storePrivEmpty.close() }

    // 2. Failed history-off during worker-loss takeover keeps switching=true so held private writes never reach durable SQLite.
    const { store: storePrivLost } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-priv-lost')
      Object.assign(storePrivLost, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storePrivLost)
      const histOutcomes: ThreadStoreWriteOutcome[] = []
      const privOutcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'history-off', reopen: false, threads: [] }, o => histOutcomes.push(o))
      writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('secret-2', 'held-private'))] }, o => privOutcomes.push(o))
      vi.spyOn(storePrivLost, 'becomeEphemeral').mockImplementationOnce(() => { throw new Error('redact failed') })
      Object.assign(storePrivLost, { worker: undefined })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect(histOutcomes).toHaveLength(1)
      expect(String(histOutcomes[0]!.error)).toContain('redact failed')
      expect(storePrivLost.ephemeral).toBe(false)
      expect(privOutcomes).toHaveLength(0)
      expect(storePrivLost.readMessages(THREAD, { limit: 10 }).messages).toEqual([])
    } finally { storePrivLost.close() }

    // 3. Throwing confirmation in recover() still settles later committed writes; throwing final confirmation still resolves confirmed(threadId).
    const { store: storeRecThrow } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-rec-throw')
      Object.assign(storeRecThrow, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeRecThrow)
      const secondOutcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'events', threadId: 't-a', events: [added(makeMessage('ma', 'A'))] }, () => { throw new Error('recover cb1 boom') })
      writer.post({ kind: 'events', threadId: 't-b', events: [added(makeMessage('mb', 'B'))] }, o => secondOutcomes.push(o))
      storeRecThrow.appendMany('t-a', [added(makeMessage('ma', 'A'))], { runId: fake.runId, writeId: 1 })
      storeRecThrow.appendMany('t-b', [added(makeMessage('mb', 'B'))], { runId: fake.runId, writeId: 2 })
      const waiter = writer.confirmed('t-a')
      Object.assign(storeRecThrow, { worker: undefined })
      expect(() => onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: true, settle: entry.settle })))).toThrow('recover cb1 boom')
      expect(secondOutcomes).toHaveLength(1)
      expect(secondOutcomes[0]!.failed.size).toBe(0)
      expect(writer.unconfirmed()).toBe(false)
      await expect(waiter).resolves.toBeUndefined()
    } finally { storeRecThrow.close() }

    // 4. Throwing final confirmation on normal worker answer resolves confirmed(threadId).
    const { store: storeWaitThrow } = await openStore()
    try {
      const fake = makeFakeWorker('run-wait-throw')
      Object.assign(storeWaitThrow, { worker: fake.worker })
      const writer = new ThreadStoreWriterOnWorker(storeWaitThrow)
      writer.post({ kind: 'events', threadId: 't-w', events: [added(makeMessage('mw', 'W'))] }, () => { throw new Error('final cb boom') })
      const waiter = writer.confirmed('t-w')
      expect(() => fake.pending()[0]!.settle({ outcome: { failed: new Set() } })).toThrow('final cb boom')
      expect(writer.unconfirmed('t-w')).toBe(false)
      await expect(waiter).resolves.toBeUndefined()
    } finally { storeWaitThrow.close() }

    // 5. Expired drain skips enterMemory(0) SQLite reads completely and keeps store non-ephemeral.
    const { store: storeExpMem } = await openStore()
    let expNow = 20_000
    const expNowSpy = vi.spyOn(performance, 'now').mockImplementation(() => expNow)
    try {
      const fake = makeFakeWorker('run-exp-mem')
      Object.assign(storeExpMem, { worker: fake.worker })
      const writer = new ThreadStoreWriterOnWorker(storeExpMem)
      const outcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'history-off', reopen: false, threads: [] }, o => outcomes.push(o))
      const enterSpy = vi.spyOn(storeExpMem, 'enterMemory')
      Object.assign(fake.worker, {
        drain: () => {
          expNow += 20
          fake.pending()[0]!.settle({ outcome: { failed: new Set(), memory: true } })
          return true
        },
      })
      writer.drain(10)
      expect(enterSpy).not.toHaveBeenCalled()
      expect(outcomes).toHaveLength(1)
      expect(outcomes[0]!.error).toBeInstanceOf(Error)
      expect(storeExpMem.ephemeral).toBe(false)
      // Direct enterMemory(0) also refuses before reading SQLite.
      const stmtSpy = vi.spyOn(storeExpMem as unknown as { statement: (sql: string) => unknown }, 'statement')
      expect(() => storeExpMem.enterMemory(0)).toThrow('Thread history could not be saved')
      expect(stmtSpy).not.toHaveBeenCalled()
    } finally { expNowSpy.mockRestore(); storeExpMem.close() }

    // 6. Partial activities recovery prefers deterministic ZodError in BOTH partial replay (lastCommitted < id)
    //    AND all-absent fallback (landed.size === 0 after a later forget removed the committed sibling).
    const { store: storeActReplay } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-act-replay')
      Object.assign(storeActReplay, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeActReplay)
      const outcomes: ThreadStoreWriteOutcome[] = []
      const okAct = { id: 'ok-1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'Ok', status: 'completed' as const, command: 'ok' }
      const badStatus = { id: 'bad-1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'Bad', status: 'bogus' as 'completed', command: 'b' }
      // (a) Partial replay: lastCommitted < id, valid sibling replays, invalid sibling's receipt read throws.
      writer.post({
        kind: 'activities',
        entries: [
          { threadId: 't-ok', activities: [okAct] },
          { threadId: 't-bad-io', activities: [badStatus] },
        ],
      }, o => outcomes.push(o))
      // (b) Fallback after later forget removed committed sibling: lastCommitted >= id, landed.size === 0, sibling receipt read throws.
      writer.post({
        kind: 'activities',
        entries: [
          { threadId: 't-forgotten', activities: [okAct] },
          { threadId: 't-io2', activities: [okAct] },
          { threadId: 't-bad2', activities: [badStatus] },
        ],
      }, o => outcomes.push(o))
      writer.post({ kind: 'forget', threadIds: ['t-forgotten'] })
      storeActReplay.forgetMany(['t-forgotten'], { runId: fake.runId, writeId: 3 })
      // Make write 1 see lastCommitted = 0 (partial replay) and write 2 see lastCommitted = 3 (fallback).
      const origLast = storeActReplay.lastCommittedWriteId.bind(storeActReplay)
      const origReceipts = storeActReplay.committedWriteReceipts.bind(storeActReplay)
      vi.spyOn(storeActReplay, 'committedWriteReceipts').mockImplementation((tid, runId, min, anon) => {
        if (tid === 't-bad-io' || tid === 't-io2') throw new Error('receipt denied')
        return origReceipts(tid, runId, min, anon)
      })
      Object.assign(storeActReplay, { worker: undefined })
      const pending = fake.pending()
      // Settle write 1 with lastCommitted = 0 first.
      vi.spyOn(storeActReplay, 'lastCommittedWriteId').mockReturnValueOnce(0)
      onUnanswered!([{ write: pending[0]!.write, started: true, settle: pending[0]!.settle }])
      expect([...outcomes[0]!.failed]).toEqual(['t-bad-io'])
      expect((outcomes[0]!.error as { name?: string })?.name).toBe('ZodError')
      // Settle writes 2 & 3 with real lastCommitted = 3.
      vi.spyOn(storeActReplay, 'lastCommittedWriteId').mockImplementation(origLast)
      onUnanswered!(pending.slice(1).map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
      expect([...outcomes[1]!.failed].sort()).toEqual(['t-bad2', 't-io2'])
      expect((outcomes[1]!.error as { name?: string })?.name).toBe('ZodError')
    } finally { storeActReplay.close() }

    // 7. Same-thread queue removal is O(1) (0 Array.prototype.splice shifts across 1,024 pending writes).
    const { store: storeQueueO1 } = await openStore()
    try {
      const fake = makeFakeWorker('run-queue-o1')
      Object.assign(storeQueueO1, { worker: fake.worker })
      const writer = new ThreadStoreWriterOnWorker(storeQueueO1)
      const count = 1_024
      for (let i = 0; i < count; i++) {
        writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage(`q-${i}`, `v-${i}`))] })
      }
      const spliceSpy = vi.spyOn(Array.prototype, 'splice')
      try {
        for (const entry of fake.pending()) entry.settle({ outcome: { failed: new Set() } })
        expect(spliceSpy).not.toHaveBeenCalled()
      } finally { spliceSpy.mockRestore() }
      expect(writer.unconfirmed(THREAD)).toBe(false)
    } finally { storeQueueO1.close() }

    // 8. Queued history-off failing during takeover flushHeld arms switching; history-on discards pre-history-on private
    //    writes while committing post-history-on writes; abandon() preserves switching across post-drain writes; failed
    //    preservedThreadIds() never leaves a switch stuck; replacement worker drains in close(); full replay & deadline
    //    expiry prefer ZodError; and ordinary posts behind a failed switch do zero queue scans.
    const { store: storeTakeoverFail } = await openStore()
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-takeover-hoff')
      Object.assign(storeTakeoverFail, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeTakeoverFail)
      const outcomes: Record<string, ThreadStoreWriteOutcome[]> = { w0: [], hoff: [], priv: [], hon: [], afterHon: [], postDrain: [] }
      writer.post({ kind: 'events', threadId: 't0', events: [added(makeMessage('m0', 'before'))] }, o => outcomes.w0!.push(o))
      // Worker goes away before history-off is sent: queue history-off and a private event behind w0.
      Object.assign(storeTakeoverFail, { worker: undefined })
      writer.post({ kind: 'history-off', reopen: false, threads: [] }, o => outcomes.hoff!.push(o))
      writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('p-takeover', 'must-not-save'))] }, o => outcomes.priv!.push(o))
      const beSpy = vi.spyOn(storeTakeoverFail, 'becomeEphemeral').mockImplementationOnce(() => { throw new Error('takeover redact failed') })
      onUnanswered!(fake.pending().map(entry => ({ write: entry.write, started: false, settle: entry.settle })))
      beSpy.mockRestore()
      expect(outcomes.hoff).toHaveLength(1)
      expect(String(outcomes.hoff![0]!.error)).toContain('takeover redact failed')
      expect(outcomes.priv).toHaveLength(0)
      expect(storeTakeoverFail.readMessages(THREAD, { limit: 10 }).messages).toEqual([])

      // Ordinary posts behind the failed switch must not trigger flushHeld() queue scans (O(1) per post).
      const flushSpy = vi.spyOn(writer as unknown as { flushHeld: () => void }, 'flushHeld')
      for (let i = 0; i < 64; i++) {
        writer.post({ kind: 'events', threadId: 't-bulk', events: [added(makeMessage(`b-${i}`, 'secret'))] })
      }
      expect(flushSpy).not.toHaveBeenCalled()
      flushSpy.mockRestore()

      // Expired drain(0) abandons held writes yet preserves the privacy barrier so a post-drain write never commits durably.
      writer.drain(0)
      expect(outcomes.priv).toHaveLength(1)
      expect(outcomes.priv![0]!.failed.has(THREAD)).toBe(true)
      writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('p-post-drain', 'still-private'))] }, o => outcomes.postDrain!.push(o))
      expect(outcomes.postDrain).toHaveLength(0)
      expect(storeTakeoverFail.readMessages(THREAD, { limit: 10 }).messages).toEqual([])

      // Posting history-on discards pre-history-on private write (`p-post-drain`) without saving it, while committing post-history-on writes.
      const honPost: ThreadStoreWrite = { kind: 'history-on' }
      const afterWrite: ThreadStoreWrite = { kind: 'events', threadId: THREAD, events: [added(makeMessage('d-after', 'durable-after-on'))] }
      writer.post(honPost, o => {
        outcomes.hon!.push(o)
        writer.post(afterWrite, o2 => outcomes.afterHon!.push(o2))
      })
      expect(outcomes.postDrain).toHaveLength(1)
      expect(outcomes.postDrain![0]!.failed.has(THREAD)).toBe(true)
      expect(outcomes.hon).toHaveLength(1)
      expect(outcomes.hon![0]!.error).toBeUndefined()
      expect(outcomes.afterHon).toHaveLength(1)
      expect(outcomes.afterHon![0]!.error).toBeUndefined()
      expect(storeTakeoverFail.readMessages(THREAD, { limit: 10 }).messages.map(m => m.text)).toEqual(['durable-after-on'])
    } finally { storeTakeoverFail.close() }

    // 9. Failed preservedThreadIds() in send() cleans up in-flight switch so a retry succeeds while worker stays live.
    const { store: storeWireThrow } = await openStore()
    try {
      const fake = makeFakeWorker('run-wire-throw')
      Object.assign(storeWireThrow, { worker: fake.worker })
      const origPost = fake.worker.post.bind(fake.worker)
      let failOnce = true
      Object.assign(fake.worker, {
        post: (w: ThreadStoreWrite, settle: (r: StoreWorkerResult) => void, preserved?: () => readonly string[]) => {
          if (failOnce && w.kind === 'history-off') {
            failOnce = false
            preserved?.()
          }
          return origPost(w, settle)
        },
      })
      const presSpy = vi.spyOn(storeWireThrow, 'preservedThreadIds').mockImplementationOnce(() => { throw new Error('preserved lookup boom') })
      const writer = new ThreadStoreWriterOnWorker(storeWireThrow)
      const firstHoff: ThreadStoreWriteOutcome[] = []
      const retryHoff: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'history-off', reopen: false, threads: [] }, o => firstHoff.push(o))
      presSpy.mockRestore()
      expect(firstHoff).toHaveLength(1)
      expect(String(firstHoff[0]!.error)).toContain('preserved lookup boom')
      // Retry must dispatch to the live worker immediately (not blocked by a stuck sent switch).
      writer.post({ kind: 'history-off', reopen: false, threads: [] }, o => retryHoff.push(o))
      expect(fake.pending()).toHaveLength(1)
      fake.pending()[0]!.settle({ outcome: { failed: new Set(), memory: true } })
      expect(retryHoff).toHaveLength(1)
      expect(retryHoff[0]!.error).toBeUndefined()
      expect(storeWireThrow.ephemeral).toBe(true)
    } finally { storeWireThrow.close() }

    // 10. close() drains a replacement worker started after a throwing history-off confirmation without falsely abandoning write B.
    const { store: storeReplace } = await openStore()
    const repNowSpy = vi.spyOn(performance, 'now').mockReturnValue(30_000)
    try {
      const worker1 = makeFakeWorker('run-w1')
      const worker2 = makeFakeWorker('run-w2')
      Object.assign(storeReplace, { worker: worker1.worker })
      const origBecomeDurable = storeReplace.becomeDurable.bind(storeReplace)
      vi.spyOn(storeReplace, 'becomeDurable').mockImplementation(() => {
        origBecomeDurable()
        Object.assign(storeReplace, { worker: worker2.worker })
      })
      const writer = new ThreadStoreWriterOnWorker(storeReplace)
      const bOutcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'history-off', reopen: false, threads: [] }, () => { throw new Error('hoff cb boom') })
      writer.post({ kind: 'history-on' })
      writer.post({ kind: 'events', threadId: 't-b', events: [added(makeMessage('mb-rep', 'on-w2'))] }, o => bOutcomes.push(o))
      let w2Drained = 0
      Object.assign(worker1.worker, {
        drain: () => {
          worker1.pending()[0]!.settle({ outcome: { failed: new Set(), memory: true } })
          return true
        },
      })
      Object.assign(worker2.worker, {
        drain: () => {
          w2Drained++
          for (const entry of worker2.pending()) entry.settle({ outcome: { failed: new Set() } })
          return true
        },
      })
      expect(() => writer.close(10_000)).toThrow('hoff cb boom')
      expect(w2Drained).toBe(1)
      expect(bOutcomes).toHaveLength(1)
      expect(bOutcomes[0]!.failed.size).toBe(0)
    } finally { repNowSpy.mockRestore(); storeReplace.close() }

    // 11. Both full activity-batch replay (when sibling 1 fails I/O and sibling 2 fails schema) and deadline-expired
    //     partial activity recovery prefer the deterministic ZodError.
    const { store: storeActFull } = await openStore()
    let actNow = 40_000
    const actNowSpy = vi.spyOn(performance, 'now').mockImplementation(() => actNow)
    try {
      let onUnanswered: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
      const fake = makeFakeWorker('run-act-full')
      Object.assign(storeActFull, {
        worker: fake.worker,
        onUnanswered: (cb: ((unanswered: readonly UnansweredWrite[]) => void) | undefined) => { onUnanswered = cb },
      })
      const writer = new ThreadStoreWriterOnWorker(storeActFull)
      const okAct = { id: 'ok-1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'Ok', status: 'completed' as const, command: 'ok' }
      const badStatus = { id: 'bad-1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'Bad', status: 'bogus' as 'completed', command: 'b' }

      // (a) Full replay: thread 1 hits I/O error during syncActivitiesMany, thread 2 has invalid status, thread 3 commits.
      const fullOutcomes: ThreadStoreWriteOutcome[] = []
      writer.post({
        kind: 'activities',
        entries: [
          { threadId: 't-io-first', activities: [okAct] },
          { threadId: 't-bad-second', activities: [badStatus] },
          { threadId: 't-ok-third', activities: [okAct] },
        ],
      }, o => fullOutcomes.push(o))
      const origPlan = (storeActFull as unknown as { planActivitySync: (tid: string, acts: unknown, epoch?: string) => unknown }).planActivitySync.bind(storeActFull)
      const planSpy = vi.spyOn(storeActFull as unknown as { planActivitySync: (tid: string, acts: unknown, epoch?: string) => unknown }, 'planActivitySync')
        .mockImplementation((tid, acts, epoch) => {
          if (tid === 't-io-first') throw new Error('first thread io error')
          return origPlan(tid, acts, epoch)
        })
      Object.assign(storeActFull, { worker: undefined })
      onUnanswered!([{ write: fake.pending()[0]!.write, started: false, settle: fake.pending()[0]!.settle }])
      planSpy.mockRestore()
      expect([...fullOutcomes[0]!.failed].sort()).toEqual(['t-bad-second', 't-io-first'])
      expect((fullOutcomes[0]!.error as { name?: string })?.name).toBe('ZodError')
      expect(storeActFull.readActivities('t-ok-third')).toHaveLength(1)

      // (b) Deadline-expired partial activity recovery after later forget removes committed sibling still returns ZodError.
      Object.assign(storeActFull, { worker: fake.worker })
      const expOutcomes: ThreadStoreWriteOutcome[] = []
      writer.post({
        kind: 'activities',
        entries: [
          { threadId: 't-f-ok', activities: [okAct] },
          { threadId: 't-f-bad', activities: [badStatus] },
        ],
      }, o => expOutcomes.push(o))
      writer.post({ kind: 'forget', threadIds: ['t-f-ok'] })
      storeActFull.forgetMany(['t-f-ok'], { runId: fake.runId, writeId: 3 })
      const origLast = storeActFull.lastCommittedWriteId.bind(storeActFull)
      vi.spyOn(storeActFull, 'lastCommittedWriteId').mockImplementation(runId => {
        actNow += 20
        return origLast(runId)
      })
      Object.assign(fake.worker, {
        drain: () => {
          Object.assign(storeActFull, { worker: undefined })
          onUnanswered!(fake.pending().slice(1).map(entry => ({ write: entry.write, started: true, settle: entry.settle })))
          return true
        },
      })
      writer.drain(10)
      expect([...expOutcomes[0]!.failed]).toEqual(['t-f-bad'])
      expect((expOutcomes[0]!.error as { name?: string })?.name).toBe('ZodError')
    } finally { actNowSpy.mockRestore(); storeActFull.close() }

    // 12. Older history-on acknowledgement must never clear a newer history-off barrier (live worker OR failed send),
    //     and releasing 128 held writes after history-on must dispatch in O(N) via heldQueue (0 rescans of `queue`).
    const { store: storeOrder } = await openStore()
    try {
      const fake = makeFakeWorker('run-hon-hoff')
      Object.assign(storeOrder, { worker: fake.worker })
      const writer = new ThreadStoreWriterOnWorker(storeOrder)
      const privOutcomes: ThreadStoreWriteOutcome[] = []
      writer.post({ kind: 'history-on' })
      writer.post({ kind: 'history-off', reopen: false, threads: [] })
      writer.post({ kind: 'events', threadId: THREAD, events: [added(makeMessage('priv-between', 'must-stay-held'))] }, o => privOutcomes.push(o))
      expect(fake.pending()).toHaveLength(2)
      // Older history-on answers first while newer history-off is still in flight: private write must stay held!
      fake.pending()[0]!.settle({ outcome: { failed: new Set() } })
      expect(fake.pending()).toHaveLength(2)
      expect(privOutcomes).toHaveLength(0)
      // If history-off fails redaction, private write stays held off durable SQLite.
      fake.pending()[1]!.settle({ outcome: { failed: new Set(), error: new Error('redact fail') } })
      expect(fake.pending()).toHaveLength(2)
      expect(privOutcomes).toHaveLength(0)
      // Queue a fresh history-on followed by 128 ordinary durable writes: releasing them via heldQueue must never rescan `queue`.
      writer.post({ kind: 'history-on' })
      for (let i = 0; i < 128; i++) {
        writer.post({ kind: 'events', threadId: 't-rel', events: [added(makeMessage(`rel-${i}`, `v-${i}`))] })
      }
      expect(privOutcomes).toHaveLength(1)
      expect(privOutcomes[0]!.failed.has(THREAD)).toBe(true)
      const queueSet = (writer as unknown as { queue: Set<unknown> }).queue
      let queueIterations = 0
      const origIter = queueSet[Symbol.iterator].bind(queueSet)
      queueSet[Symbol.iterator] = function () {
        queueIterations++
        return origIter()
      }
      try {
        fake.pending()[2]!.settle({ outcome: { failed: new Set() } })
        expect(fake.pending()).toHaveLength(131)
        expect(queueIterations).toBe(0)
      } finally {
        queueSet[Symbol.iterator] = origIter
      }
    } finally { storeOrder.close() }

    // 13. Failed StoreWorker.post() (e.g. DataCloneError on an activity write) invalidates the cached delta base so the next save sends whole.
    const { store: storeClone } = await openStore()
    try {
      const { MessageChannel } = await import('node:worker_threads')
      const { port1, port2 } = new MessageChannel()
      const control = new Int32Array(new SharedArrayBuffer(64))
      const postedMessages: unknown[] = []
      let failNext = true
      const fakePort = {
        ref() {},
        unref() {},
        close() { port1.close(); port2.close() },
        postMessage(msg: unknown) {
          if (failNext) { failNext = false; throw new Error('DataCloneError') }
          postedMessages.push(msg)
        },
      }
      const worker = Object.create(StoreWorker.prototype) as StoreWorker
      Object.assign(worker, {
        pending: new Map(),
        pendingOrder: [],
        pendingHead: 0,
        reads: new Map(),
        promptReads: new Map(),
        wordReads: new Map(),
        windowReads: new Map(),
        sent: new Map(),
        bases: new Map(),
        nextId: 1,
        nextVersion: 1,
        gone: false,
        stopping: false,
        port: fakePort,
        control,
        runId: 'run-clone',
      })
      const okAct = { id: 'a1', turnId: 't1', sequence: 1, kind: 'command' as const, title: 'Ok', status: 'completed' as const, command: 'ok' }
      expect(() => worker.post({ kind: 'activity-list', threadId: THREAD, activities: [okAct] }, () => {})).toThrow('DataCloneError')
      worker.post({ kind: 'activity-list', threadId: THREAD, activities: [okAct] }, () => {})
      expect(postedMessages).toHaveLength(1)
      const wireMsg = postedMessages[0] as { write: { kind: string; entry: { whole?: unknown[]; base?: number } } }
      expect(wireMsg.write.entry.whole).toHaveLength(1)
      expect(wireMsg.write.entry.base).toBeUndefined()
      fakePort.close()
    } finally { storeClone.close() }
  })

  it('omits trailing undefined receipt arguments when applyWrite runs on main', async () => {
    const { store } = await openStore()
    try {
      const forgetSpy = vi.spyOn(store, 'forgetMany')
      const appendManySpy = vi.spyOn(store, 'appendMany')
      const appendBatchesSpy = vi.spyOn(store, 'appendBatches')
      const addVisualSpy = vi.spyOn(store, 'addVisual')
      const delVisualsSpy = vi.spyOn(store, 'deleteVisualsForTurns')
      const addWakeUpSpy = vi.spyOn(store, 'addWakeUp')
      const addWakeUpsSpy = vi.spyOn(store, 'addWakeUps')
      const syncActSpy = vi.spyOn(store, 'syncActivities')

      const batch = new Map([[THREAD, [added(makeMessage('m-b', 'b'))]]])
      const visual = { visual: { id: 'v1', title: 'T', kind: 'diagram' as const, source: 'graph TD; A-->B;' }, createdAt: AT, anchorMessageId: null, anchorUserMessageId: 'u1' }
      applyWrite(store, { kind: 'event-batches', batches: batch })
      applyWrite(store, { kind: 'events', threadId: THREAD, events: [added(makeMessage('m-e', 'e'))] })
      applyWrite(store, { kind: 'activity-list', threadId: THREAD, activities: [], epoch: undefined })
      applyWrite(store, { kind: 'visual', threadId: THREAD, stored: visual })
      applyWrite(store, { kind: 'visuals-removed', threadId: THREAD, userMessageIds: ['u1'] })
      applyWrite(store, { kind: 'wake-up', threadId: THREAD, messageId: 'w1', asks: undefined, hidden: false })
      applyWrite(store, { kind: 'wake-ups', threadId: THREAD, messageIds: ['w2'], asks: undefined, hidden: [] })
      applyWrite(store, { kind: 'forget', threadIds: [THREAD] })

      expect(appendBatchesSpy).toHaveBeenCalledWith(batch)
      expect(appendManySpy).toHaveBeenCalledWith(THREAD, [added(makeMessage('m-e', 'e'))])
      expect(syncActSpy).toHaveBeenCalledWith(THREAD, [], undefined)
      expect(addVisualSpy).toHaveBeenCalledWith(THREAD, visual)
      expect(delVisualsSpy).toHaveBeenCalledWith(THREAD, ['u1'])
      expect(addWakeUpSpy).toHaveBeenCalledWith(THREAD, 'w1', undefined, false)
      expect(addWakeUpsSpy).toHaveBeenCalledWith(THREAD, ['w2'], undefined, [])
      expect(forgetSpy).toHaveBeenCalledWith([THREAD])
    } finally { store.close() }
  })
})
