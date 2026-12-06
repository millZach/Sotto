// @vitest-environment node
/**
 * Deterministic property tests for Watcher news folding, takeover fencing,
 * watch-ended survival, cap/priority preservation, byte-bounded formatting,
 * and overflow deferral in `src/main/agents/watcherNews.ts`.
 *
 * Targets historical bug classes: `SBB-2994-N1`, `SBB-2996-L1`, `#2229`,
 * `#2232`, `2a4340f42`, `3a3adc6f4`, and `64a7813c9`.
 */
import { describe, expect, it } from 'vitest'
import {
  WATCHER_NEWS_BYTES_MAX,
  WATCHER_NEWS_TARGETS_MAX,
  WATCHER_UNWATCHED_REQUEST_ID,
  watcherNewsSchema,
  type WatcherEvent,
  type WatcherNews,
} from '../../../../src/shared/watcherNews'
import {
  carriesWords,
  foldWatcherEvents,
  foldWatcherNews,
  savedUntilTold,
  toldEventsForLater,
  watcherNewsText,
} from '../../../../src/main/agents/watcherNews'
import { assertProperty, createRng, seededUuid, type SeededRng } from '../../shared/seededProperty'

const HOST_ID = '00000000-0000-4000-8000-000000000001'
const WATCHER_TARGET = { hostId: HOST_ID, threadId: 'watcher-main' }
const ISO = '2026-12-06T12:00:00.000Z'
const HEAD_A = 'a'.repeat(40)

function makeEvent(
  rng: SeededRng,
  index: number,
  options: {
    readonly kind: WatcherEvent['kind']
    readonly threadId: string
    readonly requestId?: string
    readonly turnId?: string
    readonly openPullRequests?: number[]
    readonly words?: string
  },
): WatcherEvent {
  const { kind, threadId } = options
  const target = { hostId: HOST_ID, threadId }
  const requestId = options.requestId ?? (kind === 'watch-ended' ? WATCHER_UNWATCHED_REQUEST_ID : seededUuid(rng, 10))
  const id = `evt-${index}-${rng.int(1, 999_999)}`
  const base: WatcherEvent = {
    id,
    kind,
    requestId,
    target,
    generation: 1,
    observedAt: ISO,
  }
  switch (kind) {
    case 'turn-finished':
    case 'turn-failed':
    case 'work-settled':
      return { ...base, turnId: options.turnId ?? `turn-${rng.int(1, 3)}` }
    case 'needs-user':
      return { ...base, requestCardId: `card-${rng.int(1, 3)}`, requestCardKind: rng.pick(['question', 'permission'] as const) }
    case 'thread-told':
      return {
        ...base,
        told: {
          words: options.words ?? 'w'.repeat(rng.int(12, 80)),
          userWords: 'Please tell Watcher to proceed',
          opened: rng.bool(),
        },
      }
    case 'thread-ready':
      return {
        ...base,
        ready: { pullRequest: `https://github.com/millZach/Sotto/pull/${rng.int(1, 99)}`, head: HEAD_A },
      }
    case 'user-answered':
      return {
        ...base,
        answered: {
          questionId: seededUuid(rng, 50 + index),
          question: 'Ship this slice?',
          choice: 'Ship it',
        },
      }
    case 'watch-ended':
      return {
        ...base,
        ...(options.openPullRequests ? { openPullRequests: options.openPullRequests } : {}),
      }
    default:
      return base
  }
}

describe('watcherNews property tests', () => {
  it('fences ordinary events on taken-over while preserving savedUntilTold events, turn-failed precedence, earlier-news folding, and 400-event/target caps (SBB-2996-L1, SBB-2994-N1, #2229)', () => {
    interface FoldCase {
      readonly earlier: readonly WatcherEvent[]
      readonly later: readonly WatcherEvent[]
      readonly takenOverThreadId: string
      readonly unaffectedThreadId: string
      readonly turnId: string
    }

    assertProperty<FoldCase>({
      name: 'foldWatcherEvents takeover fencing, savedUntilTold survival, and turn-failed precedence',
      seed: 0x2996_2994,
      trials: 140,
      generate: (rng) => {
        const takenOverThreadId = 'thread-taken-over'
        const unaffectedThreadId = 'thread-unaffected'
        const reqId = seededUuid(rng, 7)
        const turnId = `turn-${rng.int(1, 4)}`
        const earlier: WatcherEvent[] = [
          makeEvent(rng, 1, { kind: 'turn-finished', threadId: takenOverThreadId, requestId: reqId, turnId }),
          makeEvent(rng, 2, { kind: 'quiet', threadId: takenOverThreadId, requestId: reqId }),
          makeEvent(rng, 3, { kind: 'thread-told', threadId: takenOverThreadId, requestId: reqId }),
          makeEvent(rng, 4, { kind: 'thread-ready', threadId: takenOverThreadId, requestId: reqId }),
          makeEvent(rng, 5, { kind: 'user-answered', threadId: takenOverThreadId, requestId: reqId }),
          makeEvent(rng, 6, { kind: 'watch-ended', threadId: takenOverThreadId }),
          makeEvent(rng, 7, { kind: 'quiet', threadId: unaffectedThreadId, requestId: reqId }),
        ]
        const later: WatcherEvent[] = [
          makeEvent(rng, 8, { kind: 'taken-over', threadId: takenOverThreadId, requestId: reqId }),
          // Ordinary event arriving AFTER taken-over on takenOverThreadId must be dropped.
          makeEvent(rng, 9, { kind: 'needs-user', threadId: takenOverThreadId, requestId: reqId }),
          // savedUntilTold arriving AFTER taken-over on takenOverThreadId must still be kept.
          makeEvent(rng, 10, { kind: 'thread-told', threadId: takenOverThreadId, requestId: reqId }),
          makeEvent(rng, 11, { kind: 'watch-ended', threadId: takenOverThreadId }),
          // On unaffectedThreadId, turn-failed beats later turn-finished in the same slot.
          makeEvent(rng, 12, { kind: 'turn-failed', threadId: unaffectedThreadId, requestId: reqId, turnId }),
          makeEvent(rng, 13, { kind: 'turn-finished', threadId: unaffectedThreadId, requestId: reqId, turnId }),
        ]
        return { earlier, later, takenOverThreadId, unaffectedThreadId, turnId }
      },
      check: ({ earlier, later, takenOverThreadId, unaffectedThreadId, turnId }) => {
        const folded = foldWatcherEvents(earlier, later)
        const expectedSavedKinds = new Set<WatcherEvent['kind']>(['thread-told', 'thread-ready', 'user-answered', 'watch-ended'])

        // All earlier non-savedUntilTold events on takenOverThreadId and post-takeover needs-user are purged.
        const onTakenOver = folded.filter(e => e.target.threadId === takenOverThreadId)
        expect(onTakenOver.some(e => e.kind === 'taken-over')).toBe(true)
        expect(onTakenOver.filter(e => !expectedSavedKinds.has(e.kind) && e.kind !== 'taken-over')).toEqual([])

        // Every savedUntilTold event on takenOverThreadId (before AND after taken-over) survives with its full payload intact.
        const expectedSaved = [...earlier, ...later].filter(e => e.target.threadId === takenOverThreadId && expectedSavedKinds.has(e.kind))
        for (const event of expectedSaved) {
          expect(savedUntilTold(event)).toBe(true)
          expect(onTakenOver.find(e => e.id === event.id)).toEqual(event)
        }

        // unaffectedThreadId is untouched by takeover, and turn-failed wins over later turn-finished on the same turn slot.
        const onUnaffected = folded.filter(e => e.target.threadId === unaffectedThreadId)
        expect(onUnaffected.some(e => e.kind === 'quiet')).toBe(true)
        const unaffectedTurnEvents = onUnaffected.filter(e => e.turnId === turnId)
        expect(unaffectedTurnEvents).toHaveLength(1)
        expect(unaffectedTurnEvents[0]!.kind).toBe('turn-failed')
      },
    })

    // Fold with non-empty `earlier` news + target cap (`WATCHER_NEWS_TARGETS_MAX = 50`) + `carriesWords` priority:
    const capRng = createRng(0x0ca9_0050)
    const earlierKept = makeEvent(capRng, 1, { kind: 'thread-told', threadId: 'earlier-kept' })
    const earlierNews: WatcherNews = { source: 'watcher', watcher: WATCHER_TARGET, events: [earlierKept], omitted: 3 }
    const ordinaryTargets = Array.from({ length: WATCHER_NEWS_TARGETS_MAX + 15 }, (_, i) =>
      makeEvent(capRng, 10 + i, { kind: 'quiet', threadId: `ord-${i}` }),
    )
    const laterCarried = [
      makeEvent(capRng, 1000, { kind: 'thread-ready', threadId: 'carried-ready' }),
      makeEvent(capRng, 1001, { kind: 'user-answered', threadId: 'carried-answered' }),
    ]
    const foldedTargets = foldWatcherNews(earlierNews, {
      source: 'watcher',
      watcher: WATCHER_TARGET,
      events: [...ordinaryTargets, ...laterCarried],
      omitted: 2,
    })
    expect(watcherNewsSchema.safeParse(foldedTargets).success).toBe(true)
    const distinctTargets = new Set(foldedTargets.events.map(e => `${e.target.hostId}:${e.target.threadId}`))
    expect(distinctTargets.size).toBe(WATCHER_NEWS_TARGETS_MAX)
    expect(foldedTargets.omitted).toBe(3 + 2 + (1 + ordinaryTargets.length + laterCarried.length) - foldedTargets.events.length)
    for (const kept of [earlierKept, ...laterCarried]) {
      expect(carriesWords(kept)).toBe(true)
      expect(foldedTargets.events.some(e => e.id === kept.id)).toBe(true)
    }

    // 400-event cap check across a small target set (<= WATCHER_NEWS_TARGETS_MAX) folding earlier + later news:
    const earlierBatch = Array.from({ length: 220 }, (_, i) =>
      makeEvent(capRng, 2000 + i, { kind: 'turn-finished', threadId: `busy-${i % 5}`, turnId: `turn-a-${i}` }),
    )
    const laterBatch = Array.from({ length: 210 }, (_, i) =>
      makeEvent(capRng, 3000 + i, { kind: 'turn-finished', threadId: `busy-${i % 5}`, turnId: `turn-b-${i}` }),
    )
    const folded400 = foldWatcherNews(
      { source: 'watcher', watcher: WATCHER_TARGET, events: earlierBatch, omitted: 1 },
      { source: 'watcher', watcher: WATCHER_TARGET, events: laterBatch, omitted: 4 },
    )
    expect(watcherNewsSchema.safeParse(folded400).success).toBe(true)
    expect(folded400.events).toHaveLength(400)
    expect(folded400.omitted).toBe(1 + 4 + 430 - 400)
    expect(folded400.events.some(e => e.id === earlierBatch[0]!.id)).toBe(true)
  })

  it('bounds watcherNewsText to UTF-8 WATCHER_NEWS_BYTES_MAX, suppresses paired turn-finished on work-settled, deduplicates lines, formats watch-ended cleanly, and defers overflow via toldEventsForLater', () => {
    interface FormatCase {
      readonly events: readonly WatcherEvent[]
      readonly openPrs: readonly number[]
      readonly detailText: string
    }

    assertProperty<FormatCase>({
      name: 'watcherNewsText UTF-8 byte budget, work-settled suppression, deduplication, watch-ended wording, and overflow deferral',
      seed: 0x2232_2a43,
      trials: 50,
      generate: (rng) => {
        const reqId = seededUuid(rng, 22)
        const sharedTurn = 'turn-shared'
        const otherTurn = 'turn-other'
        const openPrs = rng.pick([[], [42], [11, 27, 99]] as const)
        // Use 4-byte UTF-8 emojis + 3-byte CJK so UTF-8 byte length crosses WATCHER_NEWS_BYTES_MAX well before UTF-16 `.length` does,
        // and each flood `thread-told` is ~650–780 bytes (smaller than `thread-ready`'s ~870-byte cost) so `thread-told` fills
        // the 3/4 budget first and always pushes the earlier-listed `thread-ready` into `toldEventsForLater`.
        const multiByteWords = '🚀漢'.repeat(rng.int(35, 48))
        const events: WatcherEvent[] = [
          // Paired turn-finished + work-settled on same (target, turnId) -> turn-finished suppressed.
          makeEvent(rng, 1, { kind: 'turn-finished', threadId: 't-1', requestId: reqId, turnId: sharedTurn }),
          makeEvent(rng, 2, { kind: 'work-settled', threadId: 't-1', requestId: reqId, turnId: sharedTurn }),
          // Unpaired turn-finished on a different turnId -> kept.
          makeEvent(rng, 3, { kind: 'turn-finished', threadId: 't-1', requestId: reqId, turnId: otherTurn }),
          // Two identical quiet events on same thread/request -> deduplicated to `, 2 times`.
          makeEvent(rng, 4, { kind: 'quiet', threadId: 't-2', requestId: reqId }),
          makeEvent(rng, 5, { kind: 'quiet', threadId: 't-2', requestId: reqId }),
          // evidence-changed with no detail -> emits no line.
          makeEvent(rng, 6, { kind: 'evidence-changed', threadId: 't-3', requestId: reqId }),
          // watch-ended with 0 / 1 / 3 open PRs.
          makeEvent(rng, 7, { kind: 'watch-ended', threadId: 't-4', openPullRequests: [...openPrs] }),
          // Priority order: thread-told before thread-ready before ordinary events.
          makeEvent(rng, 8, { kind: 'thread-ready', threadId: 't-5', requestId: reqId }),
          makeEvent(rng, 9, { kind: 'thread-told', threadId: 't-6', requestId: reqId, words: 'short worker note' }),
          // Flood of multi-byte carried events guaranteed to exceed both 3/4 budget (toldEventsForLater) and WATCHER_NEWS_BYTES_MAX.
          ...Array.from({ length: rng.int(22, 28) }, (_, idx) =>
            makeEvent(rng, 20 + idx, { kind: 'thread-told', threadId: `flood-${idx}`, requestId: reqId, words: multiByteWords }),
          ),
        ]
        return { events, openPrs, detailText: '🚀Detail '.repeat(rng.int(20, 50)) }
      },
      check: ({ events, openPrs, detailText }) => {
        const news: WatcherNews = { source: 'watcher', watcher: WATCHER_TARGET, events: [...events], omitted: 0 }
        const bounded = watcherNewsText(news, event => (event.kind === 'evidence-changed' ? undefined : detailText))
        expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(WATCHER_NEWS_BYTES_MAX)
        // Overflow fitting must still retain event lines (never collapse to opening-only while events fit).
        const boundedLines = bounded.split('\n')
        expect(boundedLines.some(l => l.includes('tell_watcher'))).toBe(true)
        expect(boundedLines.at(-1)).toMatch(/more events omitted\./u)

        // Small subset without flood events verifies exact semantic formatting rules, with distinct detail per turnId
        // so suppressing the unpaired finish instead of the paired one fails immediately.
        const smallNews: WatcherNews = { source: 'watcher', watcher: WATCHER_TARGET, events: events.slice(0, 9), omitted: 0 }
        const rendered = watcherNewsText(smallNews, event => (
          event.kind === 'turn-finished'
            ? (event.turnId === 'turn-shared' ? 'SUPPRESSED-SHARED-DETAIL' : 'KEPT-OTHER-DETAIL')
            : undefined
        ))
        expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThanOrEqual(WATCHER_NEWS_BYTES_MAX)
        const lines = rendered.split('\n')

        // Priority ordering: thread-told line appears before thread-ready line, which appears before ordinary lines.
        const toldLine = lines.findIndex(l => l.includes('tell_watcher'))
        const readyLine = lines.findIndex(l => l.includes('READY TO MERGE'))
        const quietLine = lines.findIndex(l => l.includes('No progress was observed'))
        expect(toldLine).toBeGreaterThan(0)
        expect(readyLine).toBeGreaterThan(toldLine)
        expect(quietLine).toBeGreaterThan(readyLine)

        // Identical quiet events collapsed into `, 2 times`.
        expect(lines[quietLine]).toContain(', 2 times:')
        // evidence-changed with undefined detail produced no line for t-3.
        expect(lines.some(l => l.includes('"t-3"'))).toBe(false)
        // Paired turn-finished suppressed (SUPPRESSED-SHARED-DETAIL absent) while work-settled AND unpaired turn-finished remain.
        const t1Lines = lines.filter(l => l.includes('"t-1"'))
        expect(t1Lines).toHaveLength(2)
        expect(t1Lines.some(l => l.includes('times:'))).toBe(false)
        expect(rendered).not.toContain('SUPPRESSED-SHARED-DETAIL')
        expect(rendered).toContain('KEPT-OTHER-DETAIL')
        expect(t1Lines.some(l => l.includes('background work and monitoring this turn left running have ended'))).toBe(true)
        expect(t1Lines.some(l => l.includes('The foreground turn finished.'))).toBe(true)

        // watch-ended line never emits `Use requestId`, always says `This approves nothing.`, and formats PR counts accurately.
        const watchEndedLine = lines.find(l => l.includes('"t-4"'))!
        expect(watchEndedLine).toBeDefined()
        expect(watchEndedLine).toContain('The user settled this thread, so Sotto ended your watch on it')
        expect(watchEndedLine).toContain('This approves nothing.')
        expect(watchEndedLine).not.toContain('Use requestId')
        if (openPrs.length === 1) {
          expect(watchEndedLine).toContain(`Its pull request #${openPrs[0]} is still open`)
        } else if (openPrs.length > 1) {
          expect(watchEndedLine).toContain(`Its pull requests ${openPrs.map(n => `#${n}`).join(', ')} are still open`)
        } else {
          expect(watchEndedLine).not.toContain('pull request')
        }

        // toldEventsForLater: never defers the first carried event, keeps fitting flood messages, defers overflowing
        // flood `thread-told` events (not just `thread-ready`), and defers `thread-ready` behind non-ready carried events.
        const deferred = toldEventsForLater(events)
        const floodTold = events.filter(e => e.kind === 'thread-told' && e.target.threadId.startsWith('flood-'))
        const firstNonReady = events.find(e => carriesWords(e) && e.kind !== 'thread-ready')!
        const readyEvt = events.find(e => e.kind === 'thread-ready')!
        expect(deferred.has(firstNonReady.id)).toBe(false)
        expect(floodTold.some(e => !deferred.has(e.id))).toBe(true)
        expect(floodTold.some(e => deferred.has(e.id))).toBe(true)
        expect(deferred.has(readyEvt.id)).toBe(true)
      },
    })
  })
})
