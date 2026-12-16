// @vitest-environment jsdom
import React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PromptEditor } from '../../../src/renderer/src/agents/PromptEditor'
import { PaneEditorProvider, createPaneEditorSlot, releasePaneEditorSlots } from '../../../src/renderer/src/agents/paneEditor'
import type { PromptEditorElement } from '../../../src/renderer/src/agents/promptSelection'
import { flushJsdomTeardown } from '../../fixtures/jsdomCleanup'

const noop = () => undefined

function mountEditors() {
  const slot = createPaneEditorSlot()
  const slots = new Map([['thread-a', slot]])
  render(
    <>
      <PaneEditorProvider value={slot}>
        <PromptEditor fieldRef={{ current: null }} owner="thread-a" text="kept" skills={[]} sigils={[]} label="Kept prompt" onChange={noop} onKeyDown={noop} />
      </PaneEditorProvider>
      <PromptEditor fieldRef={{ current: null }} text="own" skills={[]} sigils={[]} label="Own prompt" onChange={noop} onKeyDown={noop} />
    </>,
  )
  const kept = (screen.getByRole('textbox', { name: 'Kept prompt' }) as PromptEditorElement).editor
  const own = (screen.getByRole('textbox', { name: 'Own prompt' }) as PromptEditorElement).editor
  return { kept, own, release: () => releasePaneEditorSlots(slots, new Map()) }
}

afterEach(() => {
  cleanup()
  if (vi.isFakeTimers()) vi.useRealTimers()
})

describe('jsdom teardown flush (#1565)', () => {
  it('drains deferred paneEditor and TipTap destroy timers before jsdom teardown', async () => {
    const { kept, own, release } = mountEditors()
    cleanup()
    release()
    // Without the flush, both editors still have pending Node timers when a file ends.
    expect(kept.isDestroyed).toBe(false)
    expect(own.isDestroyed).toBe(false)
    await flushJsdomTeardown()
    expect(kept.isDestroyed).toBe(true)
    expect(own.isDestroyed).toBe(true)
  })

  it('restores real timers, unmounts remaining trees and drops destroys queued on fake timers', async () => {
    vi.useFakeTimers()
    const { kept, own, release } = mountEditors()
    release()
    expect(kept.isDestroyed).toBe(false)
    expect(own.isDestroyed).toBe(false)
    await flushJsdomTeardown()
    expect(vi.isFakeTimers()).toBe(false)
    expect(own.isDestroyed).toBe(true)
    // `release()` scheduled onto the fake timer queue that `useRealTimers()` cancelled,
    // so it cannot fire after jsdom removes `document`; destroy it here to leave nothing open.
    expect(kept.isDestroyed).toBe(false)
    kept.destroy()
  })

  it('still drains 0–1 ms destroy timers when an older 2 ms timer is already pending', async () => {
    const { kept, own, release } = mountEditors()
    const olderTwoMs = setTimeout(() => undefined, 2)
    try {
      // Advance libuv's clock by one event-loop turn so `olderTwoMs` stays pending in
      // Node's 2 ms list with an expiry earlier than (or equal to) the 1 ms destroy list.
      await new Promise<void>(resolve => setTimeout(resolve, 1))
      cleanup()
      release()
      expect(kept.isDestroyed).toBe(false)
      expect(own.isDestroyed).toBe(false)
      // Start the flush and delay the next event-loop turn past 2 ms so a 2 ms drain timer
      // would be due alongside `olderTwoMs` and resolve ahead of the 1 ms destroy list.
      const flushing = flushJsdomTeardown()
      const afterFlushStart = performance.now()
      while (performance.now() - afterFlushStart < 5) { /* simulate a late event-loop wake */ }
      await flushing
      expect(kept.isDestroyed).toBe(true)
      expect(own.isDestroyed).toBe(true)
    } finally { clearTimeout(olderTwoMs) }
  })
})
