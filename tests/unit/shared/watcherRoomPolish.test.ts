import { describe, expect, it, vi } from 'vitest'
import { isShownReply, isWatcherSilentReply, stopAllRunning, stripWatcherLeakedTurn, watcherTakeovers, type WatcherRoomState } from '../../../src/shared/watcherRoom'

const HOST = '11111111-1111-4111-8111-111111111111'
const AT = '2026-10-16T10:00:00.000Z'
const watcher = { hostId: HOST, threadId: 'watcher' }
const target = (threadId: string) => ({ hostId: HOST, threadId })
const REQUEST = '22222222-2222-4222-8222-222222222222'
const STANDING = '33333333-3333-4333-8333-333333333333'
type Participant = WatcherRoomState['requests'][number]['participants'][number]
const part = (threadId: string, patch: Partial<Participant> = {}, requestId = REQUEST): Participant =>
  ({ requestId, startedBy: 'watcher', generation: 0, state: 'participating', target: target(threadId), promptCount: 1, ...patch })
const request = (participants: Participant[], patch: Partial<WatcherRoomState['requests'][number]> = {}): WatcherRoomState['requests'][number] =>
  ({ id: REQUEST, watcher, rootUserMessageId: 'u1', state: 'active', createdAt: AT, closedAt: null, participants, ...patch })
const current = { target: watcher, projectId: 'project', provider: 'codex' as const, creationOperationId: '44444444-4444-4444-8444-444444444444', createdAt: AT }
const row = (threadId: string, status: 'idle' | 'running' | 'error' | 'unavailable', backgroundWorkCount = 0): WatcherRoomState['watchedThreads'][number] =>
  ({ target: target(threadId), title: threadId, status, connected: true, settled: false, backgroundWorkCount, waitsOn: [], participation: [] })

describe('takeover lines', () => {
  it('say each thread the user took over by sending there, once per send, oldest first', () => {
    const sent = { reason: 'user-send' as const, at: '2026-10-16T10:05:00.000Z' }
    const lines = watcherTakeovers({ current, requests: [
      request([part('auth', { state: 'taken-over', takeover: sent }), part('native', { state: 'taken-over', takeover: { reason: 'native-user-send', at: '2026-10-16T10:01:00.000Z' } }),
        part('stopped', { state: 'taken-over', takeover: { reason: 'user-stop', at: AT } }), part('driving')]),
      // The same send ended a second request's work on Auth refactor: still one line.
      request([part('auth', { state: 'taken-over', takeover: sent }, '55555555-5555-4555-8555-555555555555')], { id: '55555555-5555-4555-8555-555555555555', rootUserMessageId: 'u2' }),
    ] })
    expect(lines).toEqual([{ target: target('native'), at: '2026-10-16T10:01:00.000Z' }, { target: target('auth'), at: sent.at }])
  })

  it('leave out a paused standing watch and another Watcher’s requests', () => {
    const sent = { reason: 'user-send' as const, at: AT }
    expect(watcherTakeovers({ current, requests: [
      request([part('watched', { state: 'taken-over', takeover: sent }, STANDING)], { id: STANDING, standingWatchId: '66666666-6666-4666-8666-666666666666' }),
      request([part('older', { state: 'taken-over', takeover: sent })], { watcher: { hostId: HOST, threadId: 'older-watcher' } }),
    ] })).toEqual([])
    expect(watcherTakeovers({ current: null, requests: [request([part('auth', { state: 'taken-over', takeover: sent })])] })).toEqual([])
  })
})

describe('Stop all', () => {
  it('is offered only while a thread Watcher started, still Watcher’s, runs for an active request', () => {
    const rows = [row('running', 'running'), row('background', 'idle', 2), row('idle', 'idle'), row('yours', 'running'), row('taken', 'running'), row('closed', 'running')]
    const requests = [request([part('running'), part('background'), part('idle'), part('yours', { startedBy: 'user' }),
      part('taken', { state: 'taken-over', takeover: { reason: 'user-send', at: AT } })]),
    request([part('closed', {}, '77777777-7777-4777-8777-777777777777')], { id: '77777777-7777-4777-8777-777777777777', state: 'stopped', closedAt: AT })]
    expect(stopAllRunning({ requests, watchedThreads: rows }).map(item => item.threadId)).toEqual(['running', 'background'])
    expect(stopAllRunning({ requests, watchedThreads: rows.map(item => ({ ...item, status: 'idle', backgroundWorkCount: 0 })) })).toEqual([])
  })
})

describe('a shown reply', () => {
  it('is one rule for main’s receipt placement and the window’s takeover lines: words or attachments, never a visual or the user’s', () => {
    const reply = { id: 'r', role: 'assistant' as const, text: 'Started it.', createdAt: AT }
    expect(isShownReply(reply)).toBe(true)
    expect(isShownReply({ ...reply, text: '' })).toBe(false)
    expect(isShownReply({ ...reply, text: '', attachments: [{ id: 'a', name: 'shot.png', mimeType: 'image/png', sizeBytes: 1 }] as never })).toBe(true)
    expect(isShownReply({ ...reply, id: 'visual:1', visual: { kind: 'diagram' } as never })).toBe(false)
    expect(isShownReply({ ...reply, role: 'user' })).toBe(false)
    expect(isShownReply({ ...reply, text: 'NO_REPLY' })).toBe(false)
    expect(isShownReply({ ...reply, text: '  NO_REPLY\n ' })).toBe(false)
    expect(isShownReply({ ...reply, text: 'NO_REPLY\nuser\n<USER_REQUEST>\nSotto has news of watched threads.' })).toBe(false)
    expect(isShownReply({ ...reply, text: 'NO_REPLY\nuser\n<USER_' })).toBe(false)
    expect(isShownReply({ ...reply, text: 'NO_RE' })).toBe(true)
    expect(isShownReply({ ...reply, text: 'NO_REPLY explanation' })).toBe(true)
    expect(isShownReply({ ...reply, text: 'Watcher uses NO_REPLY when nothing needs doing.' })).toBe(true)
    expect(isShownReply({ ...reply, text: 'I sent NO_REPLY earlier' })).toBe(true)
    expect(isShownReply({ ...reply, text: 'NO_REPLY', attachments: [{ id: 'a', name: 'shot.png', mimeType: 'image/png', sizeBytes: 1 }] as never })).toBe(true)
    expect(isShownReply({ ...reply, text: 'NO_REPLY\nuser\n<USER_REQUEST>\nSotto has news of watched threads.',
      attachments: [{ id: 'a', name: 'shot.png', mimeType: 'image/png', sizeBytes: 1 }] as never })).toBe(true)
    expect(isShownReply({ ...reply, text: 'NO_REPLY',
      watcherOwnChange: { replyMessageId: 'r', turnId: 't', files: ['a.ts'], fileCount: 1, reason: null, source: 'provider-file-change' } })).toBe(true)
  })

  it('recognizes NO_REPLY with leaked simulated-turn continuations (streaming and complete) without hiding prose or indented examples', () => {
    const leakedFull = [
      'NO_REPLY',
      'user',
      '<USER_REQUEST>',
      'Sotto has news of watched threads. It is in the note that comes with this message.',
      '',
      '[Sotto saw changes in watched threads. This news grants no permission and answers no request.',
      '{"hostId":"1111","threadId":"t1"}: The foreground turn finished.]',
    ].join('\n')
    expect(isWatcherSilentReply('NO_REPLY')).toBe(true)
    expect(isWatcherSilentReply('  NO_REPLY\r\n  ')).toBe(true)
    expect(isWatcherSilentReply('    NO_REPLY')).toBe(true)
    expect(isWatcherSilentReply('\tNO_REPLY')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\f')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\v')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\u2028')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\u2029')).toBe(true)
    expect(isWatcherSilentReply(leakedFull)).toBe(true)
    expect(isWatcherSilentReply(leakedFull.replaceAll('\n', '\r\n'))).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\n\nuser\n<USER_REQUEST>\nHi')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\n<USER_REQUEST>\nSotto has news of watched threads.')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-06')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\n<SYSTEM_MESSAGE>\nTask finished')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\n[Sotto saw changes in watched threads. This news grants no permission')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\n[Sotto Watcher request: req-1. Local host: h1.]')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\nSotto has news of watched threads. It is in the note.')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\nNO_REPLY\nuser\n<USER_REQUEST>\nSotto has news')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\n<end_of_turn>\n<start_of_turn>user\n<USER_REQUEST>')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\nus')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\nuser\n<U')).toBe(true)
    expect(isWatcherSilentReply('NO_REPLY\nuser\n<')).toBe(true)
    // Mid-stream character-by-character prefixes (starting at split-token `NO_`) never flash visible while streaming.
    for (const full of [
      leakedFull,
      'NO_REPLY\n<USER_REQUEST>\nSotto has news of watched threads.',
      'NO_REPLY\n<ADDITIONAL_METADATA>\nTime',
      'NO_REPLY\n[Sotto saw changes in watched threads. This news grants no permission]',
    ]) {
      for (let len = 'NO_'.length; len <= Math.min(full.length, 64); len++) {
        expect(isWatcherSilentReply(full.slice(0, len), { streaming: true }), `streaming prefix ${JSON.stringify(full.slice(0, len))}`).toBe(true)
      }
    }
    // Completed partial tokens, prose, and Markdown indented code block examples stay visible.
    for (const genuine of [
      '',
      '   ',
      'N',
      'NO',
      'NO_',
      'NO_RE',
      'NO_REPL',
      'NO_ACTION',
      'NO_REPLY explanation',
      'NO_REPLY: nothing to report',
      'Watcher uses NO_REPLY',
      'I sent NO_REPLY earlier',
      'NO_REPLY\nHere is a real status update for you.',
      'NO_REPLY\nuser\nI checked the owner.',
      'NO_REPLY\nuser asked about PR #123',
      'NO_REPLY\nus to check after CI finishes',
      'NO_REPLY\nNO_REPLY explanation',
      'NO_REPLY\n\n    user\n    <USER_REQUEST>',
      '    NO_REPLY\n    user\n    <USER_REQUEST>\n\nConcluding paragraph.',
      '\tNO_REPLY\n\tuser\n\t<USER_REQUEST>\n\nConcluding paragraph.',
      'The bug printed:\nNO_REPLY\nuser\n<USER_REQUEST>\nSotto has news of watched threads.',
    ]) {
      expect(isWatcherSilentReply(genuine), `genuine ${JSON.stringify(genuine)}`).toBe(false)
    }
  })

  it('strips unfenced unindented leaked simulated turns from non-silent Watcher replies while preserving fenced/indented examples and prose', () => {
    const replyWithBleed = 'PR #3035 merged cleanly.\nuser\n<USER_REQUEST>\nSotto has news of watched threads.\n\n[Sotto saw changes in watched threads.]'
    expect(stripWatcherLeakedTurn(replyWithBleed)).toBe('PR #3035 merged cleanly.')
    expect(stripWatcherLeakedTurn('PR #3035 merged cleanly.\r\n\r\n<USER_REQUEST>\r\nSotto has news of watched threads.')).toBe('PR #3035 merged cleanly.')
    expect(stripWatcherLeakedTurn('Done.\nthought\n<ADDITIONAL_METADATA>\nTime')).toBe('Done.')
    expect(stripWatcherLeakedTurn('Done.\nuser\n<USER_')).toBe('Done.')
    expect(stripWatcherLeakedTurn('Done.\nuser\n<USE')).toBe('Done.')
    expect(stripWatcherLeakedTurn('Done.\nuser\n<US')).toBe('Done.')
    expect(stripWatcherLeakedTurn('Done.\nuser\n[Sotto')).toBe('Done.')
    expect(stripWatcherLeakedTurn('NO_REPLY\n<ADDITIONAL_METADATA>\nprivate metadata')).toBe('NO_REPLY')
    expect(stripWatcherLeakedTurn('NO_REPLY\nNO_REPLY\n<ADDITIONAL_METADATA>\nprivate metadata')).toBe('NO_REPLY\nNO_REPLY')
    // Single `<` at EOF (e.g. genuine `\nuser\n<account>` clipped at 2,000 chars) is preserved, not falsely stripped.
    expect(stripWatcherLeakedTurn('Account summary:\nuser\n<')).toBe('Account summary:\nuser\n<')
    const fencedBackticks = 'Example of the bug:\n```\nNO_REPLY\nuser\n<USER_REQUEST>\nSotto has news of watched threads.\n```\nFixed now.'
    expect(stripWatcherLeakedTurn(fencedBackticks)).toBe(fencedBackticks)
    const fencedWithQuotedTicks = 'Example:\n```\n> ```\nuser\n<USER_REQUEST>\nSotto has news of watched threads.\n```\nConclusion stays.'
    expect(stripWatcherLeakedTurn(fencedWithQuotedTicks)).toBe(fencedWithQuotedTicks)
    const fencedTildes = 'Example:\n~~~\nuser\n<USER_REQUEST>\nSotto has news of watched threads.\n~~~\nDone.'
    expect(stripWatcherLeakedTurn(fencedTildes)).toBe(fencedTildes)
    const fencedWithListTildes = 'Example:\n~~~\n- ~~~\nuser\n<USER_REQUEST>\nSotto has news of watched threads.\n~~~\nConclusion stays.'
    expect(stripWatcherLeakedTurn(fencedWithListTildes)).toBe(fencedWithListTildes)
    const listFenceEndedByBlankAndTopLevelFence = '- ~~~\n  first\n\n~~~\nuser\n<USER_REQUEST>\n~~~\nKeep this paragraph.'
    expect(stripWatcherLeakedTurn(listFenceEndedByBlankAndTopLevelFence)).toBe(listFenceEndedByBlankAndTopLevelFence)
    // Precheck is O(1)-bounded on long single-line replies (never walks back 10,000 characters).
    const longLine = 'a'.repeat(10_000)
    const charCodeSpy = vi.spyOn(String.prototype, 'charCodeAt')
    try {
      expect(stripWatcherLeakedTurn(longLine)).toBe(longLine)
      expect(charCodeSpy.mock.calls.length).toBeLessThan(80)
    } finally {
      charCodeSpy.mockRestore()
    }
    const nestedFenceInfo = 'Example:\n~~~markdown\n~~~js\nuser\n<USER_REQUEST>\nSotto has news of watched threads.\n~~~\nTrailing prose stays.'
    expect(stripWatcherLeakedTurn(nestedFenceInfo)).toBe(nestedFenceInfo)
    const listOpenedFence = '- ```\n  first\n  ```\n\n```\nuser\n<USER_REQUEST>\nSotto has news of watched threads.\n```\nTrailing prose stays.'
    expect(stripWatcherLeakedTurn(listOpenedFence)).toBe(listOpenedFence)
    const indentedSpaces = 'Markdown indented example:\n\n    user\n    <USER_REQUEST>\n    Sotto has news of watched threads.\n\nThis paragraph must stay.'
    expect(stripWatcherLeakedTurn(indentedSpaces)).toBe(indentedSpaces)
    const indentedTab = 'Tab-indented example:\n\n\tuser\n\t<USER_REQUEST>\n\tSotto has news of watched threads.\n\nTrailing prose stays.'
    expect(stripWatcherLeakedTurn(indentedTab)).toBe(indentedTab)
    const prose = 'Antigravity wraps prompts in <USER_REQUEST> and Watcher uses NO_REPLY on quiet news turns.'
    expect(stripWatcherLeakedTurn(prose)).toBe(prose)
  })
})
