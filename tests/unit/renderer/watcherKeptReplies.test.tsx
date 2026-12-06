// @vitest-environment jsdom
import React, { memo } from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { useRepliesKeptInView, WatcherConversationContext, WatcherKeptRepliesContext, type WatcherConversation } from '../../../src/renderer/src/watcher/WatcherReceipts'

afterEach(cleanup)

const conversation = (): WatcherConversation => ({
  receipts: new Map(), takeovers: new Map(),
  describe: () => ({ threadId: null, title: null, providerId: undefined, provider: undefined, computer: undefined, remote: false, project: undefined, status: null, tone: 'idle', ring: 'idle' }),
  press: () => ({}),
})

describe("the replies Watcher's transcript keeps in view", () => {
  // Every turn of the transcript reads them. The conversation is made anew with each update of the agents' state, a
  // streamed chunk of Watcher's reply included; a turn that read it ran again for every chunk.
  it('leave a turn alone when only the conversation changes, and reach it when the kept replies do', () => {
    let runs = 0
    let seen: Pick<ReadonlySet<string>, 'has'> | null = null
    const Turn = memo(function Turn() { runs++; seen = useRepliesKeptInView(); return null })
    const kept = { has: (id: string) => id === 'reply-1' }
    const page = (value: WatcherConversation, replies: Pick<ReadonlySet<string>, 'has'>): React.ReactElement =>
      <WatcherConversationContext.Provider value={value}><WatcherKeptRepliesContext.Provider value={replies}><Turn /></WatcherKeptRepliesContext.Provider></WatcherConversationContext.Provider>
    const view = render(page(conversation(), kept))
    expect(runs).toBe(1)
    expect(seen!.has('reply-1')).toBe(true)
    for (let chunk = 0; chunk < 5; chunk++) view.rerender(page(conversation(), kept))
    expect(runs).toBe(1)
    const more = { has: (id: string) => id === 'reply-1' || id === 'reply-2' }
    view.rerender(page(conversation(), more))
    expect(runs).toBe(2)
    expect(seen!.has('reply-2')).toBe(true)
  })

  it('are none outside Watcher’s own pane', () => {
    let seen: Pick<ReadonlySet<string>, 'has'> | null | undefined
    function Turn(): null { seen = useRepliesKeptInView(); return null }
    render(<Turn />)
    expect(seen).toBeNull()
  })
})
