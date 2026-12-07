// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { AgentMessage, AgentThread } from '../../../src/shared/agents'
import { isVisiblePhoneMessage, PhoneDetailCache } from '../../../src/main/agents/phoneDetailCache'

const AT = '2026-12-06T20:00:00.000Z'

function threadWith(messages: AgentMessage[]): AgentThread {
  return {
    id: 'watcher-1',
    kind: 'watcher',
    title: 'Watcher',
    projectId: 'project-1',
    modelId: 'antigravity:gemini-4-neon-high',
    status: 'running',
    requests: [],
    messages,
  }
}

describe('PhoneDetailCache silent NO_REPLY bleed suppression', () => {
  it('hides exact NO_REPLY and leaked simulated-turn continuations across every streaming chunk without flashing', () => {
    const cache = new PhoneDetailCache()
    const userMsg: AgentMessage = { id: 'u1', role: 'user', text: 'Watch my PRs', createdAt: AT }
    const leakedChunks = [
      'NO_',
      'NO_RE',
      'NO_REPL',
      'NO_REPLY',
      'NO_REPLY\n',
      'NO_REPLY\nu',
      'NO_REPLY\nus',
      'NO_REPLY\nuse',
      'NO_REPLY\nuser',
      'NO_REPLY\nuser\n',
      'NO_REPLY\nuser\n<',
      'NO_REPLY\nuser\n<USER_',
      'NO_REPLY\nuser\n<USER_REQUEST>\nSotto has news of watched threads. It is in the note that comes with this message.\n\n[Sotto saw changes in watched threads.]',
    ]

    for (const [rev, text] of leakedChunks.entries()) {
      const presented: AgentMessage[] = [userMsg, { id: 'a-silent', role: 'assistant', text, createdAt: AT }]
      const result = cache.read({
        thread: threadWith(presented),
        revision: rev + 1,
        presented,
        retained: true,
        canCache: true,
        previewStamp: '',
        forceDecorate: false,
        decorateMessages: () => undefined,
      })
      expect(result.detail.messages.map(m => m.id), `chunk ${JSON.stringify(text)}`).toEqual(['u1'])
      expect(result.detail.earlierAvailable).toBeUndefined()
    }
  })

  it('preserves genuine prose mentioning NO_REPLY, attachments, and watcherOwnChange guards', () => {
    const prose: AgentMessage = { id: 'a1', role: 'assistant', text: 'Watcher uses NO_REPLY on quiet turns.', createdAt: AT }
    const earlier: AgentMessage = { id: 'a2', role: 'assistant', text: 'I sent NO_REPLY earlier', createdAt: AT }
    const attached: AgentMessage = { id: 'a3', role: 'assistant', text: 'NO_REPLY', createdAt: AT,
      attachments: [{ id: 'att1', name: 'shot.png', mimeType: 'image/png', sizeBytes: 42 }] }
    const ownChange: AgentMessage = { id: 'a4', role: 'assistant', text: 'NO_REPLY', createdAt: AT,
      watcherOwnChange: { replyMessageId: 'a4', turnId: 't1', files: ['README.md'], fileCount: 1, reason: null, source: 'provider-file-change' } }
    const leaked: AgentMessage = { id: 'a5', role: 'assistant', text: 'NO_REPLY\nuser\n<USER_REQUEST>\nSotto has news of watched threads.', createdAt: AT }
    expect(isVisiblePhoneMessage(prose)).toBe(true)
    expect(isVisiblePhoneMessage(earlier)).toBe(true)
    expect(isVisiblePhoneMessage(attached)).toBe(true)
    expect(isVisiblePhoneMessage(ownChange)).toBe(true)
    expect(isVisiblePhoneMessage(leaked)).toBe(false)

    const cache = new PhoneDetailCache()
    const presented = [prose, earlier, attached, ownChange, leaked]
    const result = cache.read({
      thread: threadWith(presented),
      revision: 1,
      presented,
      retained: true,
      canCache: true,
      previewStamp: '',
      forceDecorate: false,
      decorateMessages: () => undefined,
    })
    expect(result.detail.messages.map(m => m.id)).toEqual(['a1', 'a2', 'a3', 'a4'])
  })

  it('immediately reveals an in-place mutated silent bleed message if it turns into a genuine reply', () => {
    const cache = new PhoneDetailCache()
    const mutable: AgentMessage = { id: 'a-mut', role: 'assistant', text: 'NO_REPLY\nuser\n<USER_REQUEST>\nSotto has news', createdAt: AT }
    const presented = [mutable]
    const first = cache.read({
      thread: threadWith(presented),
      revision: 1,
      presented,
      retained: true,
      canCache: true,
      previewStamp: '',
      forceDecorate: false,
      decorateMessages: () => undefined,
    })
    expect(first.detail.messages).toEqual([])

    ;(mutable as { text: string }).text = 'PR #3035 is ready to merge.'
    const second = cache.read({
      thread: threadWith(presented),
      revision: 1,
      presented,
      retained: true,
      canCache: true,
      previewStamp: '',
      forceDecorate: false,
      decorateMessages: () => undefined,
    })
    expect(second.detail.messages.map(m => m.text)).toEqual(['PR #3035 is ready to merge.'])
  })

  it('reveals a completed partial token like NO_RE once the thread transitions from running to idle', () => {
    const cache = new PhoneDetailCache()
    const presented: AgentMessage[] = [{ id: 'a-part', role: 'assistant', text: 'NO_RE', createdAt: AT }]
    const running = cache.read({
      thread: { ...threadWith(presented), status: 'running' },
      revision: 1,
      presented,
      retained: true,
      canCache: true,
      previewStamp: '',
      forceDecorate: false,
      decorateMessages: () => undefined,
    })
    expect(running.detail.messages).toEqual([])

    const completed = cache.read({
      thread: { ...threadWith(presented), status: 'idle' },
      revision: 1,
      presented,
      retained: true,
      canCache: true,
      previewStamp: '',
      forceDecorate: false,
      decorateMessages: () => undefined,
    })
    expect(completed.detail.messages.map(m => m.text)).toEqual(['NO_RE'])

    // Starting a new turn (new user message after NO_RE while running) must not re-hide turn 1's completed NO_RE.
    const nextTurn: AgentMessage[] = [...presented, { id: 'u2', role: 'user', text: 'Next question', createdAt: AT }]
    const turnTwo = cache.read({
      thread: { ...threadWith(nextTurn), status: 'running' },
      revision: 2,
      presented: nextTurn,
      retained: true,
      canCache: true,
      previewStamp: '',
      forceDecorate: false,
      decorateMessages: () => undefined,
    })
    expect(turnTwo.detail.messages.map(m => m.text)).toEqual(['NO_RE', 'Next question'])

    // Even when a hidden Watcher news wake-up is filtered out of `presented`, `thread.messages` still holds it at the tail
    // so turn 1's completed `NO_RE` is not mistakenly treated as the active streaming reply.
    const rawWithHiddenWakeUp: AgentMessage[] = [...presented, { id: 'w-news', role: 'user', text: 'Sotto has news of watched threads.', wakeUp: true, createdAt: AT }]
    const wakeUpTurn = cache.read({
      thread: { ...threadWith(rawWithHiddenWakeUp), status: 'running' },
      revision: 3,
      presented,
      retained: true,
      canCache: true,
      previewStamp: '',
      forceDecorate: false,
      decorateMessages: () => undefined,
    })
    expect(wakeUpTurn.detail.messages.map(m => m.text)).toEqual(['NO_RE'])
  })

  it('does zero element reads on a frozen cache hit even with 2,000 user messages while running', () => {
    const cache = new PhoneDetailCache()
    const frozenUsers = Object.freeze(Array.from({ length: 2_000 }, (_, i) =>
      Object.freeze({ id: `u-${i}`, role: 'user' as const, text: `msg ${i}`, createdAt: AT })))
    let reads = 0
    const proxied = new Proxy(frozenUsers, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/u.test(prop)) reads++
        return Reflect.get(target, prop, receiver)
      },
    })
    const thread = { ...threadWith(frozenUsers as unknown as AgentMessage[]), status: 'running' as const }
    cache.read({ thread, revision: 1, presented: proxied, retained: true, canCache: true, previewStamp: '', forceDecorate: false, decorateMessages: () => undefined })
    reads = 0
    cache.read({ thread, revision: 1, presented: proxied, retained: true, canCache: true, previewStamp: '', forceDecorate: false, decorateMessages: () => undefined })
    expect(reads).toBe(0)
  })
})
