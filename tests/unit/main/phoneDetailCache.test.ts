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
  })
})
