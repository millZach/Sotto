// @vitest-environment jsdom
import React, { useRef, type ReactNode } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useMenuDismiss } from '../../../src/renderer/src/agents/PaneMenu'

function Harness({ open, tick = 0, onDismiss, focusFirst }: {
  readonly open: boolean
  readonly tick?: number
  readonly onDismiss: () => void
  readonly focusFirst?: ((list: HTMLDivElement | null) => void) | undefined
}): ReactNode {
  const button = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  useMenuDismiss(open, list, button, onDismiss, focusFirst ? () => focusFirst(list.current) : undefined)
  return <div>
    <button type="button" data-testid="outside">Outside</button>
    <button ref={button} type="button" data-testid="trigger">Trigger {tick}</button>
    {open ? <div ref={list} role="menu" data-testid="menu">
      <button type="button" role="menuitem" disabled>Disabled</button>
      <button type="button" role="menuitemradio" aria-checked="false">First enabled</button>
      <button type="button" role="menuitemradio" aria-checked="true">Checked item</button>
    </div> : null}
  </div>
}

afterEach(() => { cleanup() })

describe('useMenuDismiss', () => {
  it('focuses the first enabled item on open, keeps focus across re-renders with new callbacks, and invokes the latest onDismiss', () => {
    const firstDismiss = vi.fn()
    const secondDismiss = vi.fn()
    const { rerender } = render(<Harness open={false} onDismiss={firstDismiss} />)
    expect(screen.queryByRole('menu')).toBeNull()

    rerender(<Harness open={true} tick={1} onDismiss={firstDismiss} />)
    expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'First enabled' }))

    const checked = screen.getByRole('menuitemradio', { name: 'Checked item' })
    checked.focus()
    expect(document.activeElement).toBe(checked)

    // Re-rendering while open with new focusFirst and onDismiss closures must not yank focus,
    // and dismissal must invoke the newest onDismiss callback.
    const lateFocus = vi.fn()
    rerender(<Harness open={true} tick={2} onDismiss={secondDismiss} focusFirst={lateFocus} />)
    expect(document.activeElement).toBe(checked)
    expect(lateFocus).not.toHaveBeenCalled()

    fireEvent.pointerDown(screen.getByTestId('outside'))
    expect(firstDismiss).not.toHaveBeenCalled()
    expect(secondDismiss).toHaveBeenCalledTimes(1)
  })

  it('uses focusFirst when provided and does not re-run it on re-renders while open', () => {
    const onDismiss = vi.fn()
    const initialFocus = vi.fn((menu: HTMLDivElement | null) => { menu?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus() })
    const { rerender } = render(<Harness open={true} tick={1} onDismiss={onDismiss} focusFirst={initialFocus} />)
    expect(initialFocus).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'Checked item' }))

    const first = screen.getByRole('menuitemradio', { name: 'First enabled' })
    first.focus()
    const nextFocus = vi.fn((menu: HTMLDivElement | null) => { menu?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus() })
    rerender(<Harness open={true} tick={2} onDismiss={onDismiss} focusFirst={nextFocus} />)
    expect(nextFocus).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(first)
  })

  it('dismisses on pointerdown outside list and trigger, ignores inside clicks, and dismisses on window blur', () => {
    const onDismiss = vi.fn()
    render(<Harness open={true} onDismiss={onDismiss} />)

    fireEvent.pointerDown(screen.getByRole('menuitemradio', { name: 'First enabled' }))
    fireEvent.pointerDown(screen.getByTestId('trigger'))
    expect(onDismiss).not.toHaveBeenCalled()

    fireEvent.pointerDown(screen.getByTestId('outside'))
    expect(onDismiss).toHaveBeenCalledTimes(1)

    fireEvent.blur(window)
    expect(onDismiss).toHaveBeenCalledTimes(2)
  })

  it('cleans up document and window listeners when closed or unmounted', () => {
    const onDismiss = vi.fn()
    const { rerender, unmount } = render(<Harness open={true} onDismiss={onDismiss} />)

    rerender(<Harness open={false} onDismiss={onDismiss} />)
    fireEvent.pointerDown(screen.getByTestId('outside'))
    fireEvent.blur(window)
    expect(onDismiss).not.toHaveBeenCalled()

    rerender(<Harness open={true} onDismiss={onDismiss} />)
    unmount()
    fireEvent.pointerDown(document.body)
    fireEvent.blur(window)
    expect(onDismiss).not.toHaveBeenCalled()
  })
})
