// @vitest-environment jsdom
import React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { defaultSidebarWidth, useSidebarSize } from '../../../src/renderer/src/agents/sidebarSize'

function Probe() {
  const size = useSidebarSize()
  return <><output>{size.width} {size.collapsed ? 'collapsed' : 'expanded'}</output><button onClick={() => size.resize(400)}>Resize</button><button onClick={() => size.resize(size.width + 10)}>Wider</button><button onClick={() => size.collapse(true)}>Collapse</button><button onClick={size.reset}>Reset</button></>
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 }) })

it('keeps resizing and collapse usable when storage reads succeed but writes fail', () => {
  localStorage.clear()
  render(<Probe />)
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage is full') })
  fireEvent.click(screen.getByRole('button', { name: 'Resize' }))
  expect(screen.getByRole('status')).toHaveTextContent('400 expanded')
  fireEvent.click(screen.getByRole('button', { name: 'Collapse' }))
  expect(screen.getByRole('status')).toHaveTextContent('400 collapsed')
  write.mockRestore()
  fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
  expect(screen.getByRole('status')).toHaveTextContent('280 expanded')
  // Reset forgets the dragged width, so the sidebar follows the default again.
  expect(JSON.parse(localStorage.getItem('sotto.threadWorkspace.sidebar')!)).toEqual({ collapsed: false })
})

function atWindowWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  fireEvent(window, new Event('resize'))
}

it('starts at 30% of the window, from 260 up to 280 pixels, and follows the window until the user drags it', () => {
  localStorage.clear()
  expect([819, 820, 900, 933, 1280, 1600].map(defaultSidebarWidth)).toEqual([260, 260, 270, 280, 280, 280])
  atWindowWidth(1600)
  render(<Probe />)
  expect(screen.getByRole('status')).toHaveTextContent('280 expanded')
  act(() => atWindowWidth(1000))
  expect(screen.getByRole('status')).toHaveTextContent('280 expanded')
  // Below 1000 the rail stands, and the default still follows the window for when it widens again.
  act(() => atWindowWidth(820))
  expect(screen.getByRole('status')).toHaveTextContent('260 collapsed')
  act(() => atWindowWidth(933))
  // Collapsing and expanding again writes no width down, so the default still follows the window.
  fireEvent.click(screen.getByRole('button', { name: 'Collapse' }))
  expect(localStorage.getItem('sotto.threadWorkspace.sidebar')).toBeNull()
  act(() => atWindowWidth(1280))
  fireEvent.click(screen.getByRole('button', { name: 'Collapse' }))
  expect(JSON.parse(localStorage.getItem('sotto.threadWorkspace.sidebar')!)).toEqual({ collapsed: true })
})

function OverProbe() {
  const size = useSidebarSize()
  return <><output>{size.collapsed ? 'rail' : 'sidebar'}{size.over ? ' over' : ''}</output><button onClick={() => size.collapse(false)}>Expand</button><button onClick={() => size.collapse(true)}>Collapse</button><button onClick={size.toggle}>Toggle</button></>
}

it('opens the sidebar over the thread below a 1000 pixel window, saving nothing, and beside it from 1000 up (ADR-0110, November 5, 2026)', () => {
  localStorage.clear()
  atWindowWidth(999)
  render(<OverProbe />)
  expect(screen.getByRole('status')).toHaveTextContent('rail')
  fireEvent.click(screen.getByRole('button', { name: 'Expand' }))
  expect(screen.getByRole('status')).toHaveTextContent('rail over')
  fireEvent.click(screen.getByRole('button', { name: 'Toggle' }))
  expect(screen.getByRole('status')).toHaveTextContent(/^rail$/)
  fireEvent.click(screen.getByRole('button', { name: 'Toggle' }))
  expect(screen.getByRole('status')).toHaveTextContent('rail over')
  fireEvent.click(screen.getByRole('button', { name: 'Collapse' }))
  expect(screen.getByRole('status')).toHaveTextContent(/^rail$/)
  expect(localStorage.getItem('sotto.threadWorkspace.sidebar')).toBeNull()
  // At 1000 the sidebar stands beside the thread, and the keys collapse it there as its button does.
  act(() => atWindowWidth(1000))
  expect(screen.getByRole('status')).toHaveTextContent(/^sidebar$/)
  fireEvent.click(screen.getByRole('button', { name: 'Toggle' }))
  expect(screen.getByRole('status')).toHaveTextContent(/^rail$/)
  expect(JSON.parse(localStorage.getItem('sotto.threadWorkspace.sidebar')!)).toEqual({ collapsed: true })
})

it('keeps a width the user dragged, and reads the old 320 default as no choice at all', () => {
  atWindowWidth(1600)
  localStorage.setItem('sotto.threadWorkspace.sidebar', JSON.stringify({ width: 300, collapsed: false }))
  render(<Probe />)
  expect(screen.getByRole('status')).toHaveTextContent('300 expanded')
  fireEvent.click(screen.getByRole('button', { name: 'Collapse' }))
  expect(JSON.parse(localStorage.getItem('sotto.threadWorkspace.sidebar')!)).toEqual({ width: 300, chosen: true, collapsed: true })
  cleanup()
  localStorage.setItem('sotto.threadWorkspace.sidebar', JSON.stringify({ width: 320, collapsed: false }))
  render(<Probe />)
  expect(screen.getByRole('status')).toHaveTextContent('280 expanded')
})

it('keeps a width the user chooses now, 320 included, so the arrow keys walk past it', () => {
  atWindowWidth(1280)
  localStorage.clear()
  render(<Probe />)
  expect(screen.getByRole('status')).toHaveTextContent('280 expanded')
  for (const width of [290, 300, 310, 320, 330]) {
    fireEvent.click(screen.getByRole('button', { name: 'Wider' }))
    expect(screen.getByRole('status')).toHaveTextContent(`${width} expanded`)
  }
  cleanup()
  localStorage.setItem('sotto.threadWorkspace.sidebar', JSON.stringify({ width: 320, chosen: true, collapsed: false }))
  render(<Probe />)
  expect(screen.getByRole('status')).toHaveTextContent('320 expanded')
})
