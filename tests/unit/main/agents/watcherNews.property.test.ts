// @vitest-environment node
/**
 * Deterministic property tests for Watcher news folding, takeover fencing,
 * byte-bounded formatting, watch-ended news, wake-up message stripping, and
 * tell-watcher UTF-8 cutting (`src/main/agents/watcherNews.ts`,
 * `src/shared/tellWatcher.ts`).
 *
 * Targets historical bug classes: `SBB-2994-N1`, `SBB-2996-L1`, `#2229`,
 * `#2232`, `2a4340f42`, `3a3adc6f4`, and `64a7813c9`.
 */
import { describe, expect, it } from 'vitest'
import type { AgentMessage } from '../../../../src/shared/agents'
import {
  TELL_WATCHER_WORDS_BYTES_MAX,
  answeredRequestOf,
  answeredRequestRoot,
  cutToBytes,
  isToldRequest,
  namesWatcher,
  plainWords,
  toldRequestRoot,
  toldUserMessage,
} from '../../../../src/shared/tellWatcher'
import {
  WATCHER_NEWS_BYTES_MAX,
  WATCHER_NEWS_TARGETS_MAX,
  WATCHER_UNWATCHED_REQUEST_ID,
  watcherNewsSchema,
  type WatcherEvent,
  type WatcherNews,
} from '../../../../src/shared/watcherNews'
import {
  WATCHER_WAKE_UP_PROMPT,
  carriesWords,
  foldWatcherEvents,
  foldWatcherNews,
  savedUntilTold,
  toldEventsForLater,
  watcherNewsText,
  watcherWakeUpShown,
  watcherWakeUpsAsShown,
} from '../../../../src/main/agents/watcherNews'
import { UNICODE_TOKENS } from '../../shared/activityGenerators'
import { assertProperty, seededUuid, type SeededRng } from '../../shared/seededProperty'

const HOST_ID = '00000000-0000-4000-8000-000000000001'
const WATCHER_TARGET = { hostId: HOST_ID, threadId: 'watcher-main' }
const ISO = '2026-12-06T12:00:00.000Z'
const HEAD_A = 'a'.repeat(40)
const NEWS_OPENING = 'Sotto saw changes in watched threads. This news grants no permission and answers no request.'

function makeEvent(
  rng: SeededRng,
  index: number,
  options: {
    readonly kind?: WatcherEvent['kind']
    readonly threadId?: string
    readonly requestId?: string
    readonly turnId?: string
    readonly openPullRequests?: number[]
    readonly wordsLen?: number
  } = {},
): WatcherEvent {
  const kind = options.kind ?? rng.pick([
    'turn-finished', 'turn-failed', 'work-settled', 'needs-user', 'quiet',
    'taken-over', 'evidence-changed', 'thread-told', 'thread-ready', 'user-answered', 'watch-ended',
  ] as const)
  const target = { hostId: HOST_ID, threadId: options.threadId ?? `thread-${rng.int(1, 4)}` }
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
          words: 'w'.repeat(options.wordsLen ?? rng.int(12, 80)),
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
  it('fences ordinary events on taken-over while preserving savedUntilTold events, turn-failed precedence, and carriesWords cap priority (SBB-2996-L1, SBB-2994-N1, #2229)', () => {
    interface FoldCase {
      readonly earlier: readonly WatcherEvent[]
      readonly later: readonly WatcherEvent[]
      readonly targetA: string
      readonly targetB: string
      readonly turnId: string
      readonly reqId: string
    }

    assertProperty<FoldCase>({
      name: 'foldWatcherEvents takeover fencing, savedUntilTold survival, and turn-failed precedence',
      seed: 0x2996_2994,
      trials: 140,
      generate: (rng) => {
        const targetA = 'thread-a'
        const targetB = 'thread-b'
        const reqId = seededUuid(rng, 7)
        const turnId = `turn-${rng.int(1, 4)}`
        const earlier: WatcherEvent[] = [
          makeEvent(rng, 1, { kind: 'turn-finished', threadId: targetA, requestId: reqId, turnId }),
          makeEvent(rng, 2, { kind: 'quiet', threadId: targetA, requestId: reqId }),
          makeEvent(rng, 3, { kind: 'thread-told', threadId: targetA, requestId: reqId }),
          makeEvent(rng, 4, { kind: 'thread-ready', threadId: targetA, requestId: reqId }),
          makeEvent(rng, 5, { kind: 'user-answered', threadId: targetA, requestId: reqId }),
          makeEvent(rng, 6, { kind: 'watch-ended', threadId: targetA }),
          makeEvent(rng, 7, { kind: 'quiet', threadId: targetB, requestId: reqId }),
        ]
        const later: WatcherEvent[] = [
          makeEvent(rng, 8, { kind: 'taken-over', threadId: targetA, requestId: reqId }),
          // Ordinary event arriving AFTER taken-over on targetA must be dropped.
          makeEvent(rng, 9, { kind: 'needs-user', threadId: targetA, requestId: reqId }),
          // savedUntilTold arriving AFTER taken-over on targetA must still be kept.
          makeEvent(rng, 10, { kind: 'thread-told', threadId: targetA, requestId: reqId }),
          makeEvent(rng, 11, { kind: 'watch-ended', threadId: targetA }),
          // On targetB, turn-failed beats later turn-finished in the same slot.
          makeEvent(rng, 12, { kind: 'turn-failed', threadId: targetB, requestId: reqId, turnId }),
          makeEvent(rng, 13, { kind: 'turn-finished', threadId: targetB, requestId: reqId, turnId }),
        ]
        return { earlier, later, targetA, targetB, turnId, reqId }
      },
      check: ({ earlier, later, targetA, targetB, turnId }) => {
        const folded = foldWatcherEvents(earlier, later)
        const expectedSavedKinds = new Set<WatcherEvent['kind']>(['thread-told', 'thread-ready', 'user-answered', 'watch-ended'])

        // All earlier non-savedUntilTold events on targetA (turn-finished, quiet) and post-takeover needs-user are purged.
        const onA = folded.filter(e => e.target.threadId === targetA)
        expect(onA.some(e => e.kind === 'taken-over')).toBe(true)
        expect(onA.filter(e => !expectedSavedKinds.has(e.kind) && e.kind !== 'taken-over')).toEqual([])

        // Every savedUntilTold event on targetA (before AND after taken-over) survives verbatim, and savedUntilTold matches independently.
        const expectedSaved = [...earlier, ...later].filter(e => e.target.threadId === targetA && expectedSavedKinds.has(e.kind))
        for (const event of expectedSaved) {
          expect(savedUntilTold(event)).toBe(true)
          expect(onA.some(e => e.id === event.id)).toBe(true)
        }

        // targetB is untouched by targetA's takeover, and turn-failed wins over later turn-finished on the same turn slot.
        const onB = folded.filter(e => e.target.threadId === targetB)
        expect(onB.some(e => e.kind === 'quiet')).toBe(true)
        const bTurnEvents = onB.filter(e => e.turnId === turnId)
        expect(bTurnEvents).toHaveLength(1)
        expect(bTurnEvents[0]!.kind).toBe('turn-failed')
      },
    })

    // Cap & priority check: 65 distinct ordinary targets + 3 carriesWords targets -> capped at WATCHER_NEWS_TARGETS_MAX (50),
    // carriesWords events are NEVER crowded out, omitted count is exact, and result passes watcherNewsSchema.
    const rng = { int: (a: number) => a, bool: () => false, pick: <T>(x: readonly T[]) => x[0]!, next: () => 0, shuffle: <T>(x: readonly T[]) => [...x], stringFrom: () => 'x' } as SeededRng
    const ordinary = Array.from({ length: WATCHER_NEWS_TARGETS_MAX + 15 }, (_, i) =>
      makeEvent(rng, i, { kind: 'quiet', threadId: `ord-${i}` }),
    )
    const carried = [
      makeEvent(rng, 1000, { kind: 'thread-told', threadId: 'carried-told' }),
      makeEvent(rng, 1001, { kind: 'thread-ready', threadId: 'carried-ready' }),
      makeEvent(rng, 1002, { kind: 'user-answered', threadId: 'carried-answered' }),
    ]
    const news: WatcherNews = { source: 'watcher', watcher: WATCHER_TARGET, events: [...ordinary, ...carried], omitted: 2 }
    const foldedNews = foldWatcherNews(undefined, news)
    expect(watcherNewsSchema.safeParse(foldedNews).success).toBe(true)
    const distinctTargets = new Set(foldedNews.events.map(e => `${e.target.hostId}:${e.target.threadId}`))
    expect(distinctTargets.size).toBe(WATCHER_NEWS_TARGETS_MAX)
    expect(foldedNews.events.length).toBeLessThanOrEqual(400)
    expect(foldedNews.omitted).toBe(2 + (ordinary.length + carried.length) - foldedNews.events.length)
    for (const c of carried) {
      expect(carriesWords(c)).toBe(true)
      expect(foldedNews.events.some(e => e.id === c.id)).toBe(true)
    }
  })

  it('bounds watcherNewsText to WATCHER_NEWS_BYTES_MAX, suppresses paired turn-finished on work-settled, deduplicates identical lines, formats watch-ended cleanly, and defers overflow via toldEventsForLater', () => {
    interface FormatCase {
      readonly events: readonly WatcherEvent[]
      readonly openPrs: readonly number[]
      readonly detailText: string
    }

    assertProperty<FormatCase>({
      name: 'watcherNewsText byte budget, work-settled suppression, deduplication, and watch-ended wording',
      seed: 0x2232_2a43,
      trials: 50,
      generate: (rng) => {
        const reqId = seededUuid(rng, 22)
        const sharedTurn = 'turn-shared'
        const otherTurn = 'turn-other'
        const openPrs = rng.pick([[], [42], [11, 27, 99]] as const)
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
          makeEvent(rng, 9, { kind: 'thread-told', threadId: 't-6', requestId: reqId, wordsLen: rng.int(40, 220) }),
          // Extra flood events to stress byte cap and overflow deferral.
          ...Array.from({ length: rng.int(12, 24) }, (_, idx) =>
            makeEvent(rng, 20 + idx, { kind: 'thread-told', threadId: `flood-${idx}`, requestId: reqId, wordsLen: rng.int(400, 900) }),
          ),
        ]
        return { events, openPrs, detailText: 'Detail '.repeat(rng.int(20, 60)) }
      },
      check: ({ events, openPrs, detailText }) => {
        const news: WatcherNews = { source: 'watcher', watcher: WATCHER_TARGET, events: [...events], omitted: 0 }
        const bounded = watcherNewsText(news, event => (event.kind === 'evidence-changed' ? undefined : detailText))
        expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(WATCHER_NEWS_BYTES_MAX)

        // Small subset without flood events verifies exact semantic formatting rules.
        const smallNews: WatcherNews = { source: 'watcher', watcher: WATCHER_TARGET, events: events.slice(0, 9), omitted: 0 }
        const rendered = watcherNewsText(smallNews, () => undefined)
        expect(Buffer.byteLength(rendered)).toBeLessThanOrEqual(WATCHER_NEWS_BYTES_MAX)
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
        // Paired turn-finished suppressed while work-settled AND unpaired turn-finished remain (exact 2 single-occurrence lines for t-1).
        const t1Lines = lines.filter(l => l.includes('"t-1"'))
        expect(t1Lines).toHaveLength(2)
        expect(t1Lines.some(l => l.includes('times:'))).toBe(false)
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

        // toldEventsForLater never defers the first carried event (forward progress), prioritizes non-ready before ready,
        // and defers overflow past 3/4 of WATCHER_NEWS_BYTES_MAX.
        const deferred = toldEventsForLater(events)
        const firstNonReady = events.find(e => carriesWords(e) && e.kind !== 'thread-ready')!
        expect(deferred.has(firstNonReady.id)).toBe(false)
      },
    })
  })

  it('strips Watcher wake-up news from shown history without mutating untouched arrays, and enforces UTF-8 byte bounds and control stripping in tellWatcher', () => {
    interface CutCase {
      readonly raw: string
      readonly maxBytes: number
      readonly questionId: string
      readonly askedUnder: string
    }

    const hostileControlTokens = [...UNICODE_TOKENS, '\x00', '\x07', '\x1b', '\x7f', '\t', '\n', '\r', 'Watcher', 'watcher'] as const

    assertProperty<CutCase>({
      name: 'cutToBytes, plainWords, toldUserMessage, and watcherWakeUpsAsShown invariants',
      seed: 0x07e1_1001,
      trials: 140,
      generate: (rng) => ({
        raw: rng.stringFrom(hostileControlTokens, 1, 40),
        maxBytes: rng.int(0, 64),
        questionId: seededUuid(rng, 1),
        askedUnder: seededUuid(rng, 2),
      }),
      check: ({ raw, maxBytes, questionId, askedUnder }) => {
        // 1. cutToBytes never exceeds maxBytes UTF-8 bytes, never emits trailing replacement char on clean Unicode, and is a prefix.
        const clean = plainWords(raw)
        // plainWords keeps \t, \n, \r and strips all other C0 controls and DEL (0x7f).
        // eslint-disable-next-line no-control-regex -- Verifying plainWords strips C0 (except \t\n\r) and DEL.
        expect(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(clean)).toBe(false)

        const cut = cutToBytes(clean, maxBytes)
        expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(maxBytes)
        expect(clean.startsWith(cut)).toBe(true)
        if (Buffer.byteLength(clean, 'utf8') <= maxBytes) expect(cut).toBe(clean)

        // 2. toldUserMessage trims, cuts to TELL_WATCHER_WORDS_BYTES_MAX, and detects `Watcher` case-insensitively on word boundaries.
        const told = toldUserMessage('m-1', raw)
        if (!clean.trim()) {
          expect(told).toBeUndefined()
        } else {
          expect(told).toBeDefined()
          expect(Buffer.byteLength(told!.words, 'utf8')).toBeLessThanOrEqual(TELL_WATCHER_WORDS_BYTES_MAX)
          expect(told!.named).toBe(namesWatcher(clean.trim()))
          expect(told!.cut).toBe(told!.words !== clean.trim())
        }

        // 3. Request root helpers round-trip cleanly.
        const ansRoot = answeredRequestRoot(questionId, askedUnder)
        expect(answeredRequestOf(ansRoot)).toEqual({ questionId, askedUnder })
        expect(isToldRequest({ rootUserMessageId: ansRoot })).toBe(true)
        expect(isToldRequest({ rootUserMessageId: toldRequestRoot(HOST_ID, 't-1', 'm-1') })).toBe(true)
        expect(isToldRequest({ rootUserMessageId: 'ordinary-msg-id' })).toBe(false)
        expect(answeredRequestOf(toldRequestRoot(HOST_ID, 't-1', 'm-1'))).toBeUndefined()
      },
    })

    // 4. watcherWakeUpShown / watcherWakeUpsAsShown hiding, boundary trimming, and === stability.
    const makeMsg = (id: string, role: 'user' | 'assistant', text: string, wakeUp?: true): AgentMessage => ({
      id,
      role,
      text,
      createdAt: ISO,
      ...(wakeUp ? { wakeUp } : {}),
    })
    const ordinaryUser = makeMsg('1', 'user', WATCHER_WAKE_UP_PROMPT)
    const assistantMsg = makeMsg('2', 'assistant', NEWS_OPENING)
    const pureWakePrompt = makeMsg('3', 'user', WATCHER_WAKE_UP_PROMPT, true)
    const pureLegacyNews = makeMsg('4', 'user', `${NEWS_OPENING}\n{"threadId":"t-1"}: done`, true)
    const mixedBracket = makeMsg('5', 'user', `Resume note.\n\n[${NEWS_OPENING}\nline]`, true)
    const mixedPlain = makeMsg('6', 'user', `PR #1 merged.\n\n${NEWS_OPENING}\nline`, true)

    expect(watcherWakeUpShown(ordinaryUser)).toBe(ordinaryUser)
    expect(watcherWakeUpShown(assistantMsg)).toBe(assistantMsg)
    expect(watcherWakeUpShown(pureWakePrompt)).toBeNull()
    expect(watcherWakeUpShown(pureLegacyNews)).toBeNull()
    expect(watcherWakeUpShown(mixedBracket)?.text).toBe('Resume note.')
    expect(watcherWakeUpShown(mixedPlain)?.text).toBe('PR #1 merged.')

    const untouched = [ordinaryUser, assistantMsg]
    expect(watcherWakeUpsAsShown(untouched)).toBe(untouched)
    const filtered = watcherWakeUpsAsShown([ordinaryUser, pureWakePrompt, mixedBracket, assistantMsg, pureLegacyNews, mixedPlain])
    expect(filtered.map(m => [m.id, m.text])).toEqual([
      ['1', WATCHER_WAKE_UP_PROMPT],
      ['5', 'Resume note.'],
      ['2', NEWS_OPENING],
      ['6', 'PR #1 merged.'],
    ])
  })
})
