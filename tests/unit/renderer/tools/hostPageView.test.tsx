// @vitest-environment jsdom
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserPage } from '../../../../src/shared/browser'
import type { HostBrowserFrame } from '../../../../src/shared/hostBrowser'
import { addressFromHost } from '../../../../src/shared/hostBrowser'
import { hostEntityKey } from '../../../../src/shared/clientIdentity'
import { HostPageView, MULTI_CLICK_MS, PageInputQueue, clickCounter, inputModifiers, keyInput, pagePoint, threadHost } from '../../../../src/renderer/src/tools/HostPageView'
import type { HostPageInputRequest } from '../../../../src/shared/hostBrowser'
import { ToolsPanel } from '../../../../src/renderer/src/tools/ToolsPanel'
import { ToolsPanelStore } from '../../../../src/renderer/src/tools/toolsPanelStore'
import { heldOperation } from '../../../fixtures/deferred'
import { browserBridgeFixture, browserPage, browserTask } from '../../../fixtures/renderer/browserBridge'
import { threadsStateFixture } from '../../../fixtures/renderer/liveAgentState'
import { TOKEN_A, fakeFilesBridge } from '../../../fixtures/renderer/fakeFilesBridge'

// The quiet pane and the paired host's browser are both Owl features; this window has both on.
vi.mock('../../../../src/renderer/src/state/owlFeature', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../src/renderer/src/state/owlFeature')>(),
  useOwlFeature: (id: string) => id === 'quiet-browser' || id === 'paired-host-browser',
}))

const FORGE = '6f1c2d3e-4b5a-4c6d-8e7f-901234567890'
const threadId = hostEntityKey(FORGE, 'thread-1')
const workspace = { threadId, projectId: hostEntityKey(FORGE, 'project'), workingDirectory: '/home/forge/repo', workspaceId: TOKEN_A }
const PAGE = '11111111-1111-4111-8111-111111111111'
const page: BrowserPage = browserPage(workspace, { id: PAGE, url: 'http://localhost:5173/', title: 'Sign in' })
const target = { threadId, workspaceId: TOKEN_A, pageId: PAGE }

beforeEach(() => {
  // jsdom lays nothing out; the picture reports the size a real pane would give it.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('host-page__picture') ? 800 : 0 })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('host-page__picture') ? 600 : 0 })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('host-page__picture') ? DOMRect.fromRect({ x: 100, y: 50, width: 800, height: 600 }) : DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 })
  })
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers() })

function hostBridge() {
  const frames = new Set<(frame: HostBrowserFrame) => void>()
  const fixture = browserBridgeFixture({ workspace, pages: [page], commands: {
    onFrame: vi.fn(listener => { frames.add(listener); return () => { frames.delete(listener) } }),
    openLink: vi.fn(async () => ({ ok: true as const, value: { destination: 'external' as const } })),
  } })
  return { ...fixture, draw: (frame: HostBrowserFrame) => act(() => { for (const listener of frames) listener(frame) }) }
}

describe('a paired host\'s page drawn from its pictures (ADR-0198)', () => {
  it('watches at the pane\'s size once it settles, draws the newest picture of its own page, and stops watching when it goes', async () => {
    vi.useFakeTimers()
    const browser = hostBridge()
    const view = render(<HostPageView page={page} threadId={threadId} bridge={browser.bridge} shown connected />)
    expect(browser.bridge.watch).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(150) })
    expect(browser.bridge.watch).toHaveBeenCalledExactlyOnceWith({ ...target, size: { width: 800, height: 600 } })
    browser.draw({ pageId: PAGE, data: 'QUJD', width: 800, height: 600 })
    browser.draw({ pageId: '22222222-2222-4222-8222-222222222222', data: 'T1RIRVI=', width: 800, height: 600 })
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe('data:image/jpeg;base64,QUJD')
    view.unmount()
    expect(browser.bridge.unwatch).toHaveBeenCalledExactlyOnceWith(target)
  })

  it('sends the user\'s clicks, keys, scrolls and pasted text to the page, in page pixels, and leaves Tab to the window', async () => {
    const browser = hostBridge()
    render(<HostPageView page={page} threadId={threadId} bridge={browser.bridge} shown connected />)
    const picture = screen.getByRole('application', { name: 'Page: Sign in' })
    fireEvent.pointerDown(picture, { button: 0, clientX: 160, clientY: 90, detail: 1 })
    fireEvent.pointerUp(picture, { button: 0, clientX: 160, clientY: 90, detail: 1 })
    fireEvent.keyDown(picture, { key: 'a', code: 'KeyA', keyCode: 65 })
    fireEvent.keyDown(picture, { key: 'Tab', code: 'Tab', keyCode: 9 })
    fireEvent.wheel(picture, { deltaY: 3, deltaMode: 1, clientX: 200, clientY: 150 })
    fireEvent.paste(picture, { clipboardData: { getData: () => 'hello forge' } })
    await waitFor(() => expect(browser.bridge.input).toHaveBeenCalledTimes(6))
    expect(vi.mocked(browser.bridge.input).mock.calls.map(([request]) => request.input)).toEqual([
      // The pointer arrives where it is pressed before the press, as a mouse's would.
      { type: 'mouse', action: 'move', x: 60, y: 40, button: 'none', clickCount: 0, modifiers: 0 },
      { type: 'mouse', action: 'down', x: 60, y: 40, button: 'left', clickCount: 1, modifiers: 0 },
      { type: 'mouse', action: 'up', x: 60, y: 40, button: 'left', clickCount: 1, modifiers: 0 },
      { type: 'key', action: 'down', key: 'a', code: 'KeyA', keyCode: 65, text: 'a', modifiers: 0 },
      { type: 'wheel', x: 100, y: 100, deltaX: 0, deltaY: 48, modifiers: 0 },
      { type: 'text', text: 'hello forge' },
    ])
    expect(document.activeElement).toBe(picture)
  })

  it('says over the picture when a watch is refused or a click does not reach the page, until the next picture', async () => {
    vi.useFakeTimers()
    const browser = hostBridge()
    vi.mocked(browser.bridge.watch).mockResolvedValueOnce({ ok: false, error: { code: 'unavailable', message: 'Forge is disconnected. Nothing was changed. Connect again to use its browser.' } })
    vi.mocked(browser.bridge.input).mockImplementation(async request => request.input.type === 'mouse' && request.input.action === 'down'
      ? { ok: false, error: { code: 'page-unavailable', message: 'This browser page has closed.' } } : { ok: true, value: undefined })
    render(<HostPageView page={page} threadId={threadId} bridge={browser.bridge} shown connected />)
    await act(async () => { await vi.advanceTimersByTimeAsync(150) })
    expect(screen.getByRole('alert').textContent).toBe('Forge is disconnected. Nothing was changed. Connect again to use its browser.')
    fireEvent.pointerDown(screen.getByRole('application'), { button: 0, clientX: 160, clientY: 90 })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    // The host's own words say what happened.
    expect(screen.getByRole('alert').textContent).toBe('This browser page has closed.')
    browser.draw({ pageId: PAGE, data: 'QUJD', width: 800, height: 600 })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says a lost click until the next input reaches the page, on a page that sends no new picture, and never says a lost hover', async () => {
    const browser = hostBridge()
    let failing = true
    vi.mocked(browser.bridge.input).mockImplementation(async () => { if (failing) throw new Error('socket closed'); return { ok: true, value: undefined } })
    render(<HostPageView page={page} threadId={threadId} bridge={browser.bridge} shown connected />)
    const picture = screen.getByRole('application')
    fireEvent.pointerMove(picture, { clientX: 300, clientY: 300, buttons: 0 })
    await waitFor(() => expect(browser.bridge.input).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.keyDown(picture, { key: 'a', code: 'KeyA', keyCode: 65 })
    expect((await screen.findByRole('alert')).textContent).toBe('Your click or key didn\'t reach the page. Nothing was changed there. Try again.')
    failing = false
    fireEvent.keyDown(picture, { key: 'b', code: 'KeyB', keyCode: 66 })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('never queues moves ahead of a click: moves made while one is on its way wait as the newest, and a press drops it for a move to its own point', async () => {
    const browser = hostBridge()
    const answers: (() => void)[] = []
    vi.mocked(browser.bridge.input).mockImplementation(() => new Promise(resolve => { answers.push(() => resolve({ ok: true, value: undefined })) }))
    const answer = async (): Promise<void> => { await waitFor(() => expect(answers.length).toBeGreaterThan(0)); await act(async () => { answers.shift()!() }) }
    render(<HostPageView page={page} threadId={threadId} bridge={browser.bridge} shown connected />)
    const picture = screen.getByRole('application')
    for (let step = 0; step < 40; step++) fireEvent.pointerMove(picture, { clientX: 110 + step * 10, clientY: 60, buttons: 0 })
    fireEvent.pointerDown(picture, { button: 0, clientX: 160, clientY: 90 })
    fireEvent.pointerUp(picture, { button: 0, clientX: 160, clientY: 90 })
    for (let sent = 0; sent < 4; sent++) await answer()
    const inputs = vi.mocked(browser.bridge.input).mock.calls.map(([request]) => request.input)
    expect(inputs).toEqual([
      { type: 'mouse', action: 'move', x: 10, y: 10, button: 'none', clickCount: 0, modifiers: 0 },
      { type: 'mouse', action: 'move', x: 60, y: 40, button: 'none', clickCount: 0, modifiers: 0 },
      { type: 'mouse', action: 'down', x: 60, y: 40, button: 'left', clickCount: 1, modifiers: 0 },
      { type: 'mouse', action: 'up', x: 60, y: 40, button: 'left', clickCount: 1, modifiers: 0 },
    ])
    expect(answers).toHaveLength(0)
  })

  it('counts a double click, though a pointer event\'s own detail is 0, and sends the count with both press and release', async () => {
    const browser = hostBridge()
    render(<HostPageView page={page} threadId={threadId} bridge={browser.bridge} shown connected />)
    const picture = screen.getByRole('application')
    for (let press = 0; press < 2; press++) {
      fireEvent.pointerDown(picture, { button: 0, clientX: 160, clientY: 90, detail: 0 })
      fireEvent.pointerUp(picture, { button: 0, clientX: 160, clientY: 90, detail: 0 })
    }
    await waitFor(() => expect(browser.bridge.input).toHaveBeenCalledTimes(5))
    const buttons = vi.mocked(browser.bridge.input).mock.calls.map(([request]) => request.input).filter(input => input.type === 'mouse' && input.action !== 'move')
    expect(buttons.map(input => input.type === 'mouse' ? `${input.action}${input.clickCount}` : '')).toEqual(['down1', 'up1', 'down2', 'up2'])
  })

  it('scales a click on a picture shrunk to fit back to the page, and watches again over a new connection', async () => {
    vi.useFakeTimers()
    const browser = hostBridge()
    const view = render(<HostPageView page={page} threadId={threadId} bridge={browser.bridge} shown connected link={1} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(150) })
    // Another desktop laid the page out at 1600 by 1200, so the 800 by 600 pane shows it at half size.
    browser.draw({ pageId: PAGE, data: 'QUJD', width: 1600, height: 1200 })
    fireEvent.pointerDown(screen.getByRole('application'), { button: 0, clientX: 500, clientY: 350, detail: 1 })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(vi.mocked(browser.bridge.input).mock.calls.at(-1)?.[0].input).toMatchObject({ type: 'mouse', action: 'down', x: 800, y: 600 })
    expect(browser.bridge.watch).toHaveBeenCalledTimes(1)
    view.rerender(<HostPageView page={page} threadId={threadId} bridge={browser.bridge} shown connected link={2} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(150) })
    expect(browser.bridge.watch).toHaveBeenCalledTimes(2)
  })

  it('keeps the last picture greyed and sends nothing while the host is away', async () => {
    vi.useFakeTimers()
    const browser = hostBridge()
    const view = render(<HostPageView page={page} threadId={threadId} bridge={browser.bridge} shown connected={false} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(150) })
    fireEvent.pointerDown(screen.getByRole('application'), { button: 0, clientX: 160, clientY: 90 })
    expect(browser.bridge.watch).not.toHaveBeenCalled()
    expect(browser.bridge.input).not.toHaveBeenCalled()
    expect(view.container.querySelector('.host-page')?.hasAttribute('data-off')).toBe(true)
  })

  it('maps a point through the picture as drawn to the page, at any device scale or shrink', () => {
    const box = { width: 800, height: 600 }
    // A page laid out at 1600 by 1200 by a larger pane, drawn here at half size.
    expect(pagePoint({ x: 400, y: 300 }, box, { width: 1600, height: 1200 }, { width: 1600, height: 1200 })).toEqual({ x: 800, y: 600 })
    // A page drawn at twice its CSS pixels, shrunk to fit: the point is the page's own.
    expect(pagePoint({ x: 400, y: 300 }, box, { width: 1600, height: 1200 }, { width: 800, height: 600 })).toEqual({ x: 400, y: 300 })
    // A picture the host drew smaller than the page, shown at its own size from the top left.
    expect(pagePoint({ x: 200, y: 150 }, box, { width: 400, height: 300 }, { width: 800, height: 600 })).toEqual({ x: 400, y: 300 })
    // A picture narrower than the pane keeps its own proportions.
    expect(pagePoint({ x: 300, y: 300 }, box, { width: 1200, height: 1200 }, { width: 1200, height: 1200 })).toEqual({ x: 600, y: 600 })
    // No picture loaded yet: the page's size, then the point as it is.
    expect(pagePoint({ x: 400, y: 300 }, box, null, { width: 1600, height: 1200 })).toEqual({ x: 800, y: 600 })
    expect(pagePoint({ x: 12.4, y: -3 }, box, null, null)).toEqual({ x: 12, y: 0 })
  })

  it('counts presses close in time and place, by button, up to three, and starts again after a drag', () => {
    let now = 0
    const counter = clickCounter(() => now)
    const count = counter.press
    expect(count({ button: 0, x: 10, y: 10 })).toBe(1)
    now += 200; expect(count({ button: 0, x: 12, y: 11 })).toBe(2)
    now += 200; expect(count({ button: 0, x: 12, y: 11 })).toBe(3)
    now += 200; expect(count({ button: 0, x: 12, y: 11 })).toBe(3)
    now += MULTI_CLICK_MS + 1; expect(count({ button: 0, x: 12, y: 11 })).toBe(1)
    now += 100; expect(count({ button: 2, x: 12, y: 11 })).toBe(1)
    now += 100; expect(count({ button: 2, x: 40, y: 11 })).toBe(1)
    // A quick drag, then a press back where it started, is a new click.
    now += 100; expect(count({ button: 0, x: 100, y: 100 })).toBe(1)
    counter.release({ button: 0, x: 160, y: 100 })
    now += 100; expect(count({ button: 0, x: 100, y: 100 })).toBe(1)
  })

  it('keeps a lost press\'s warning when its release or a move arrives, and takes it away at the next press that does', async () => {
    const outcomes: boolean[] = []
    const queue = new PageInputQueue(async input => ({ ok: !(input.type === 'mouse' && input.action === 'down' && input.x === 10) }), outcome => { outcomes.push(outcome.ok) })
    const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))
    queue.push({ type: 'mouse', action: 'down', x: 10, y: 10, button: 'left', clickCount: 1, modifiers: 0 })
    queue.push({ type: 'mouse', action: 'up', x: 10, y: 10, button: 'left', clickCount: 1, modifiers: 0 })
    queue.pointer({ type: 'mouse', action: 'move', x: 15, y: 10, button: 'none', clickCount: 0, modifiers: 0 })
    for (let step = 0; step < 6; step++) await settle()
    expect(outcomes).toEqual([false])
    queue.push({ type: 'mouse', action: 'down', x: 20, y: 10, button: 'left', clickCount: 1, modifiers: 0 })
    for (let step = 0; step < 6; step++) await settle()
    expect(outcomes).toEqual([false, true])
  })

  it('sends the newest of the moves made while one was on its way, and moves to a press\'s point again after a move there was lost', async () => {
    const sent: HostPageInputRequest[] = []
    const answers: ((ok: boolean) => void)[] = []
    const queue = new PageInputQueue(input => { sent.push(input); return new Promise(resolve => { answers.push(ok => resolve({ ok })) }) }, () => undefined)
    const answer = async (ok: boolean): Promise<void> => { answers.shift()!(ok); await new Promise(resolve => setTimeout(resolve, 0)) }
    const move = (x: number) => queue.pointer({ type: 'mouse', action: 'move', x, y: 10, button: 'none', clickCount: 0, modifiers: 0 })
    move(1); move(2); move(3); move(4)
    await answer(true)
    expect(sent.map(input => input.type === 'mouse' ? input.x : -1)).toEqual([1, 4])
    // The move to 4 is lost, so a press at 4 is sent with a move there first.
    await answer(false)
    queue.push({ type: 'mouse', action: 'down', x: 4, y: 10, button: 'left', clickCount: 1, modifiers: 0 })
    await answer(true); await answer(true)
    expect(sent.slice(2).map(input => input.type === 'mouse' ? `${input.action}@${input.x}` : '')).toEqual(['move@4', 'down@4'])
  })

  it('keeps a drag\'s button held on the way to its release, and sends only the newest drag move', async () => {
    const sent: HostPageInputRequest[] = []
    const answers: (() => void)[] = []
    const queue = new PageInputQueue(input => { sent.push(input); return new Promise(resolve => { answers.push(() => resolve({ ok: true })) }) }, () => undefined)
    const settle = async (): Promise<void> => { while (answers.length) { answers.shift()!(); await new Promise(resolve => setTimeout(resolve, 0)) } }
    queue.push({ type: 'mouse', action: 'down', x: 10, y: 10, button: 'left', clickCount: 1, modifiers: 0 })
    queue.pointer({ type: 'mouse', action: 'move', x: 20, y: 10, button: 'left', clickCount: 0, modifiers: 0 })
    queue.pointer({ type: 'mouse', action: 'move', x: 30, y: 10, button: 'left', clickCount: 0, modifiers: 0 })
    queue.push({ type: 'mouse', action: 'up', x: 40, y: 10, button: 'left', clickCount: 1, modifiers: 0 })
    await settle()
    expect(sent.map(input => input.type === 'mouse' ? `${input.action}@${input.x}:${input.button}` : input.type)).toEqual(['move@10:none', 'down@10:left', 'move@40:left', 'up@40:left'])
  })

  it('reads keys, modifiers, the thread\'s host and the address to open on this computer', () => {
    expect(inputModifiers({ altKey: true, ctrlKey: true, metaKey: false, shiftKey: true })).toBe(11)
    expect(keyInput({ key: 'Enter', code: 'Enter', keyCode: 13, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }, 'down')).toMatchObject({ text: '\r' })
    expect(keyInput({ key: 'c', code: 'KeyC', keyCode: 67, altKey: false, ctrlKey: true, metaKey: false, shiftKey: false }, 'down')).not.toHaveProperty('text')
    expect(keyInput({ key: 'Tab', code: 'Tab', keyCode: 9, altKey: false, ctrlKey: false, metaKey: false, shiftKey: true }, 'down')).toBeNull()
    expect(keyInput({ key: 'v', code: 'KeyV', keyCode: 86, altKey: false, ctrlKey: true, metaKey: false, shiftKey: false }, 'down')).toBeNull()
    expect(keyInput({ key: 'v', code: 'KeyV', keyCode: 86, altKey: false, ctrlKey: false, metaKey: true, shiftKey: false }, 'down')).toBeNull()
    expect(keyInput({ key: 'F6', code: 'F6', keyCode: 117, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }, 'down')).toBeNull()
    expect(keyInput({ key: 'Escape', code: 'Escape', keyCode: 27, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }, 'down')).toMatchObject({ key: 'Escape' })
    const state = threadsStateFixture()
    state.connections = [{ hostId: FORGE, name: 'forge', kind: 'remote', connected: true, browser: 3 }]
    expect(threadHost(state, threadId)).toEqual({ hostId: FORGE, name: 'forge', connected: true, browser: true, link: 3 })
    expect(threadHost(state, 'visual-gate')).toBeUndefined()
    expect(addressFromHost('http://localhost:5173/sign-in?x=1#top', 'forge.tail5728ca.ts.net')).toBe('http://forge.tail5728ca.ts.net:5173/sign-in?x=1#top')
    expect(addressFromHost('http://127.0.0.1:3000/', 'forge')).toBe('http://forge:3000/')
    expect(addressFromHost('http://[::1]:8080/', 'forge')).toBe('http://forge:8080/')
    expect(addressFromHost('https://example.com/', 'forge')).toBe('https://example.com/')
  })
})

describe('Tools > Browser for a paired host\'s thread (ADR-0198)', () => {
  it('does not spend the host socket budget listing browser tasks for every remote thread', async () => {
    const state = threadsStateFixture()
    const sample = state.host.threads[0]!
    const remote = (index: number) => ({ ...sample, id: hostEntityKey(FORGE, 'thread-' + index), remoteHost: true, hostId: FORGE })
    state.host.threads = Array.from({ length: 130 }, (_, index) => remote(index))
    state.connections = [{ hostId: FORGE, name: 'forge', kind: 'remote', connected: true, browser: 1 }]
    const store = new ToolsPanelStore()
    const browser = hostBridge()
    const tasks = vi.mocked(browser.bridge.tasks)
    // Missing worktrees refuse a read. Retrying every one on a list change closed the shared socket at request 101.
    tasks.mockResolvedValue({ ok: false, error: { code: 'workspace-unavailable', message: 'Folder unavailable.' } })
    const panel = (focused: string) => <ToolsPanel focusedThreadId={focused} state={state} browser={browser.bridge} store={store} />
    const view = render(panel(threadId))
    await act(async () => {})
    expect(tasks).toHaveBeenCalledTimes(1)
    expect(tasks).toHaveBeenCalledWith({ threadId })
    // Doubling the remote thread list must not add host lookups on a streaming update.
    const lookups = vi.spyOn(state.connections, 'find')
    state.host.threads = [remote(130), ...state.host.threads]
    await act(async () => { view.rerender(panel(threadId)) })
    const before = lookups.mock.calls.length
    lookups.mockClear()
    state.host.threads = Array.from({ length: 262 }, (_, index) => remote(index))
    await act(async () => { view.rerender(panel(threadId)) })
    expect(lookups).toHaveBeenCalledTimes(before)
    expect(tasks).toHaveBeenCalledTimes(1)
    await act(async () => { view.rerender(panel(remote(2).id)) })
    expect(tasks).toHaveBeenCalledTimes(2)
    expect(tasks).toHaveBeenLastCalledWith({ threadId: remote(2).id })
  })

  it('reads visible panes and the pin once per connection and still hears background tasks', async () => {
    const state = threadsStateFixture()
    const sample = state.host.threads[0]!
    const beside = hostEntityKey(FORGE, 'beside'), pinned = hostEntityKey(FORGE, 'pinned'), hidden = hostEntityKey(FORGE, 'hidden')
    state.host.threads = [threadId, beside, pinned, hidden].map(id => ({ ...sample, id, remoteHost: true, hostId: FORGE }))
    const store = new ToolsPanelStore()
    store.pin(pinned)
    const browser = hostBridge()
    const tasks = vi.mocked(browser.bridge.tasks)
    const panel = (connected: boolean, browserLink: number) => {
      state.connections = [{ hostId: FORGE, name: 'forge', kind: 'remote', connected, browser: browserLink }]
      return <ToolsPanel focusedThreadId={threadId} paneThreadIds={[threadId, beside]} state={state} browser={browser.bridge} store={store} />
    }
    const view = render(panel(false, 1))
    expect(tasks).not.toHaveBeenCalled()
    await act(async () => { view.rerender(panel(true, 1)) })
    const asked = () => tasks.mock.calls.map(([request]) => request.threadId)
    expect(asked()).toEqual([threadId, beside, pinned])
    act(() => browser.publish({ type: 'task', task: browserTask({ threadId: hidden }) }))
    expect(store.browser.taskSnapshot()[0]?.threadId).toBe(hidden)
    await act(async () => { view.rerender(panel(true, 2)) })
    expect(asked()).toEqual([threadId, beside, pinned, threadId, beside, pinned])
  })

  it('discards an old connection’s pending and queued task reads when the host reconnects', async () => {
    const store = new ToolsPanelStore()
    const browser = hostBridge()
    const tasks = vi.mocked(browser.bridge.tasks)
    const old = heldOperation()
    tasks.mockImplementationOnce(async () => {
      await old.wait()
      return { ok: true, value: [browserTask({ threadId })] }
    })
    const panes = [threadId, hostEntityKey(FORGE, 'beside')]
    store.browser.watchTasks(browser.bridge, panes, 1)
    await old.entered
    store.browser.watchTasks(browser.bridge, panes, 2)
    old.release()
    await waitFor(() => expect(tasks).toHaveBeenCalledTimes(3))
    expect(tasks.mock.calls.map(([request]) => request.threadId)).toEqual([threadId, ...panes])
    expect(store.browser.taskSnapshot()).toEqual([])
  })

  function setup(connection: { connected: boolean; browser?: number }) {
    const state = threadsStateFixture()
    const sample = state.host.threads.find(item => item.id === 'visual-gate')!
    state.host.threads = [{ ...sample, id: threadId, remoteHost: true, hostId: FORGE, hostLabel: 'forge', title: 'Check the sign-in page' }]
    state.connections = [{ hostId: FORGE, name: 'forge', kind: 'remote', ...connection }]
    const store = new ToolsPanelStore()
    act(() => { store.setOpen(true); store.setSurface('browser') })
    const browser = hostBridge()
    const files = fakeFilesBridge({})
    render(<ToolsPanel focusedThreadId={threadId} state={state} files={files} browser={browser.bridge} store={store} />)
    return browser
  }

  it('shows the host\'s page with the row saying where it runs, without Point at something, Screenshot to message or page sizes', async () => {
    const browser = setup({ connected: true, browser: 1 })
    expect(await screen.findByRole('application', { name: 'Page: Sign in' })).toBeTruthy()
    expect(screen.getByTitle('This page runs on forge').textContent).toBe('on forge')
    expect(screen.queryByRole('button', { name: 'Point at something' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Screenshot to message' })).toBeNull()
    expect(browser.bridge.mount).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'More browser actions' }))
    expect(screen.queryByRole('menuitemradio', { name: 'Fit the pane' }) ?? screen.queryByText('Fit the pane')).toBeNull()
    fireEvent.click(screen.getByText('Open in system browser'))
    await waitFor(() => expect(browser.bridge.openLink).toHaveBeenCalledWith({ url: 'http://localhost:5173/', destination: 'external', target: { threadId, workspaceId: TOKEN_A } }))
  })

  it('says it is reconnecting over the last picture while the host is away', async () => {
    setup({ connected: false, browser: 1 })
    expect(await screen.findByText('Reconnecting to forge. The page stays open there, and the agent keeps browsing.')).toBeTruthy()
  })

  it('says a host with no browser should get one, and checks again when asked', async () => {
    const state = threadsStateFixture()
    const sample = state.host.threads.find(item => item.id === 'visual-gate')!
    state.host.threads = [{ ...sample, id: threadId, remoteHost: true, hostId: FORGE, hostLabel: 'forge', title: 'Check the sign-in page' }]
    state.connections = [{ hostId: FORGE, name: 'forge', kind: 'remote', connected: true, browser: 3 }]
    const store = new ToolsPanelStore()
    act(() => { store.setOpen(true); store.setSurface('browser') })
    const available = vi.fn().mockResolvedValueOnce({ ok: true, value: { available: false } }).mockResolvedValue({ ok: true, value: { available: true } })
    const browser = browserBridgeFixture({ workspace, pages: [], commands: { available } })
    render(<ToolsPanel focusedThreadId={threadId} state={state} files={fakeFilesBridge({})} browser={browser.bridge} store={store} />)
    expect(await screen.findByText('forge has no browser for this thread.')).toBeTruthy()
    expect(screen.getByText('Install Chromium or Google Chrome on forge, then press Check again.')).toBeTruthy()
    expect(available).toHaveBeenCalledWith({ threadId })
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByRole('textbox', { name: 'Address for a new page' })).toBeTruthy()
    expect(screen.queryByText('forge has no browser for this thread.')).toBeNull()
  })

  it('tells an older host to update, as the browser stays on that machine', () => {
    const browser = setup({ connected: true })
    expect(screen.getByText('Browser is on the host machine.')).toBeTruthy()
    expect(screen.getByText('Update Sotto on forge in Settings > Hosts & phones to use it here.')).toBeTruthy()
    expect(browser.bridge.list).not.toHaveBeenCalled()
  })
})
