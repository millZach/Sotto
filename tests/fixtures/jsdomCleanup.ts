import { cleanup } from '@testing-library/react'
import { vi } from 'vitest'

// Captured while setup runs, before any test can fake or spy on global timers.
const realSetTimeout = globalThis.setTimeout

/**
 * Unmounts any remaining React trees and drains deferred DOM teardown timers
 * (`paneEditor.ts` 0 ms and `@tiptap/react` 1 ms `editor.destroy()`) before Vitest
 * removes jsdom globals (`document`), preventing post-teardown `ReferenceError` (#1565).
 */
export async function flushJsdomTeardown(): Promise<void> {
  if (vi.isFakeTimers()) vi.useRealTimers()
  cleanup()
  // Node clamps 0 ms timers to 1 ms, so both `paneEditor.ts` (0 ms) and `@tiptap/react`
  // (1 ms) share the 1 ms FIFO timer list. Joining that same 1 ms list guarantees every
  // earlier 0–1 ms destroy timer runs before this resolves, even if an older 2 ms timer
  // is already pending.
  await new Promise<void>(resolve => realSetTimeout(resolve, 1))
}
