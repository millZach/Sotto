// @vitest-environment jsdom
import { browserBridgeFixture, browserPage, browserTask } from '../../../fixtures/renderer/browserBridge'
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserPage, BrowserPointState, BrowserTask } from '../../../../src/shared/browser'
import type { ToolsResult } from '../../../../src/shared/tools'
import { DEFAULT_SETTINGS } from '../../../../src/shared/settings'
import type { AppContextValue } from '../../../../src/renderer/src/state/AppContext'
import { useOptionalApp } from '../../../../src/renderer/src/state/AppContext'
import { useOptionalAgents } from '../../../../src/renderer/src/agents/AgentContext'
import { ThreadDraftStore } from '../../../../src/renderer/src/agents/threadDraftStore'
import { appendBrowserFeedback } from '../../../../src/renderer/src/tools/BrowserFeedback'
import { ToolsPanel } from '../../../../src/renderer/src/tools/ToolsPanel'
import { BrowserPlayerStore } from '../../../../src/renderer/src/tools/browserPlayerStore'
import { ToolsPanelStore } from '../../../../src/renderer/src/tools/toolsPanelStore'
import { BrowserStore } from '../../../../src/renderer/src/tools/browserStore'
import { threadsStateFixture } from '../../../fixtures/renderer/liveAgentState'
import { TOKEN_A, fakeFilesBridge, text } from '../../../fixtures/renderer/fakeFilesBridge'

vi.mock('../../../../src/renderer/src/state/AppContext', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../src/renderer/src/state/AppContext')>(),
  useOptionalApp: vi.fn(),
}))
vi.mock('../../../../src/renderer/src/agents/AgentContext', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../src/renderer/src/agents/AgentContext')>(),
  useOptionalAgents: vi.fn(),
}))
vi.mock('../../../../src/renderer/src/tools/BrowserFeedback', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../src/renderer/src/tools/BrowserFeedback')>(),
  appendBrowserFeedback: vi.fn(async () => null),
}))

/**
 * The quiet browser pane (ADR-0154): on Owl, Tools > Browser is one row above the page, an agent's work is one strip
 * at the page's foot, and the pane opens on its own while Tools is open. Stable keeps today's surface.
 */
const workspace = { threadId: 'visual-gate', projectId: 'workshop', workingDirectory: 'D:\\work\\workshop', workspaceId: TOKEN_A }
const PAGE_1 = '11111111-1111-4111-8111-111111111111'
const PAGE_2 = '22222222-2222-4222-8222-222222222222'
const TASK = '33333333-3333-4333-8333-333333333333'
const page = (id: string, patch: Partial<BrowserPage> = {}): BrowserPage => browserPage(workspace, { id, url: 'http://localhost:5173/sign-in', title: 'Sign in · Fieldnotes', sharedOrigin: 'http://localhost:5173', ...patch })
const task = (patch: Partial<BrowserTask> = {}): BrowserTask => browserTask({ id: TASK, threadId: 'visual-gate', workspaceId: TOKEN_A, pageId: PAGE_1, updatedAt: 10, ...patch })
const ok = <T,>(value: T): ToolsResult<T> => ({ ok: true, value })
const capture = { image: 'data:image/png;base64,YWJj', url: 'http://localhost:5173/sign-in', width: 1280, height: 800, element: null }

function fakeBrowser(initial: BrowserPage[] = [page(PAGE_1)], options: { grant?: boolean; tasks?: BrowserTask[] } = {}) {
  let pages = initial
  const published = browserBridgeFixture({ workspace, commands: {
    tasks: vi.fn(async () => ok(options.tasks ?? [])),
    share: vi.fn(async ({ pageId, enabled }) => ok(page(pageId, { sharedOrigin: enabled ? 'http://localhost:5173' : null }))),
    viewport: vi.fn(async request => ok(page(request.pageId, { viewport: 'reset' in request ? null : { width: request.width, height: request.height } }))),
    capture: vi.fn(async () => ok(capture)),
    controlTask: vi.fn(async request => ok(task({ ...options.tasks?.[0], status: request.control === 'pause' ? 'paused' : 'working', updatedAt: 20 }))),
    answerAction: vi.fn(async () => ok(task({ updatedAt: 20 }))), stopGrant: vi.fn(async () => ok(undefined)),
    list: vi.fn(async () => ok({ workspace, pages, grant: options.grant ? { grantedAt: 1, source: 'settings' as const } : null })),
    create: vi.fn(async ({ url }) => { const created = page(pages.some(item => item.id === PAGE_1) ? PAGE_2 : PAGE_1, { url, title: '' }); pages = [...pages, created]; return ok(created) }),
    navigate: vi.fn(async ({ pageId, url }) => ok(page(pageId, { url }))),
    back: vi.fn(async ({ pageId }) => ok(page(pageId))), forward: vi.fn(async ({ pageId }) => ok(page(pageId))), reload: vi.fn(async ({ pageId }) => ok(page(pageId))),
    close: vi.fn(async ({ pageId }) => { pages = pages.filter(item => item.id !== pageId); return ok(undefined) }),
    mount: vi.fn(async () => ok(undefined)),
    openLink: vi.fn(async () => ok({ destination: 'external' as const })),
  } })
  return { ...published, emit: published.publish }
}

let drafts: ThreadDraftStore
function owl(on: boolean, agents: { showBrowserPreviews?: boolean } = {}, parity = false): void {
  vi.mocked(useOptionalApp).mockReturnValue({ navigation: 'threads', platform: 'win32', windowMaximized: false, settings: DEFAULT_SETTINGS,
    update: { owlFeatures: { 'quiet-browser': on, 'browser-parity': parity } } } as unknown as AppContextValue)
  const state = threadsStateFixture()
  vi.mocked(useOptionalAgents).mockReturnValue({ state, threadDrafts: drafts, showBrowserPreviews: agents.showBrowserPreviews ?? true } as unknown as ReturnType<typeof useOptionalAgents>)
}

beforeEach(() => {
  drafts = new ThreadDraftStore(vi.fn(async () => null))
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('browser-viewport') ? DOMRect.fromRect({ x: 1200, y: 180, width: 400, height: 520 }) : DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 })
  })
  // jsdom lays nothing out; an open menu reports a box the way a drawn one does, so the overlay check sees it.
  const rects = HTMLElement.prototype.getClientRects
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (this: HTMLElement) {
    return this.getAttribute('role') === 'menu' ? [DOMRect.fromRect({ width: 220, height: 300 })] as unknown as DOMRectList : rects.call(this)
  })
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.mocked(useOptionalApp).mockReset(); vi.mocked(useOptionalAgents).mockReset() })

function mount(browser: ReturnType<typeof fakeBrowser>, options: { surface?: 'browser' | 'files'; open?: boolean; onRender?: React.ProfilerOnRenderCallback } = {}) {
  const store = new ToolsPanelStore(), playerStore = new BrowserPlayerStore()
  act(() => { store.setSurface(options.surface ?? 'browser'); store.setOpen(options.open ?? true) })
  const files = fakeFilesBridge({ 'visual-gate': { root: 'D:\\work\\workshop', token: TOKEN_A, tree: { 'a.txt': { kind: 'file', content: text('a') } } } })
  const tools = <ToolsPanel focusedThreadId="visual-gate" state={threadsStateFixture()} files={files} browser={browser.bridge} store={store} playerStore={playerStore} />
  const view = render(options.onRender ? <React.Profiler id="tools" onRender={options.onRender}>{tools}</React.Profiler> : tools)
  return { store, playerStore, view }
}
const panel = () => screen.getByRole('complementary', { name: 'Tools', hidden: false })

describe('the quiet browser pane on Owl', () => {
  it.each([true, false])('does not redraw Tools for another thread\'s browser task (quiet browser: %s)', async quiet => {
    owl(quiet)
    const browser = fakeBrowser()
    const commits = vi.fn<React.ProfilerOnRenderCallback>()
    mount(browser, { onRender: commits })
    await within(panel()).findByRole('button', { name: quiet ? 'Screenshot to message' : 'Comment on page' })
    commits.mockClear()

    act(() => browser.emit({ type: 'task', task: task({ id: 'other-task', threadId: 'other-thread' }) }))
    expect(commits).not.toHaveBeenCalled()

    act(() => browser.emit({ type: 'task', task: task() }))
    expect(commits).toHaveBeenCalled()
    expect(panel()).toHaveTextContent(quiet ? 'Agent is browsing' : 'Checking the form')
  })

  it('draws one row above the page, with no tab line for one page and no grant, task or steps lines', async () => {
    owl(true)
    const browser = fakeBrowser([page(PAGE_1)], { grant: true, tasks: [task({ steps: [{ id: 's1', action: 'click', status: 'completed', at: 1, detail: '' }] })] })
    mount(browser)
    const tools = panel()
    await within(tools).findByRole('textbox', { name: 'Address' })
    for (const name of ['Back', 'Forward', 'Reload', 'Screenshot to message', 'More browser actions']) expect(within(tools).getByRole('button', { name })).toBeInTheDocument()
    expect(within(tools).queryByRole('tablist', { name: 'Pages' })).not.toBeInTheDocument()
    expect(within(tools).queryByRole('button', { name: 'Comment on page' })).not.toBeInTheDocument()
    expect(within(tools).queryByText('This thread uses the browser without asking')).not.toBeInTheDocument()
    expect(within(tools).queryByText(/recorded steps/)).not.toBeInTheDocument()
    expect(within(tools).queryByRole('combobox', { name: 'Browser viewport size' })).not.toBeInTheDocument()
    // Not editing, the field shows the host and path with the title after it; its value stays the whole address.
    expect(within(tools).getByRole('textbox', { name: 'Address' })).toHaveValue('http://localhost:5173/sign-in')
    expect(tools.querySelector('.browser-pane__url')).toHaveTextContent('localhost:5173/sign-in')
    expect(tools.querySelector('.browser-pane__title')).toHaveTextContent('Sign in · Fieldnotes')
  })

  it('puts tabs on a line above the row only with two or more pages, with New page at its end', async () => {
    owl(true)
    mount(fakeBrowser([page(PAGE_1), page(PAGE_2, { title: 'Shared · Fieldnotes', url: 'http://localhost:5173/shared' })]))
    const tabs = await within(panel()).findByRole('tablist', { name: 'Pages' })
    expect(within(tabs).getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Sign in · Fieldnotes', 'Shared · Fieldnotes'])
    expect(within(panel()).getByRole('button', { name: 'New page' })).toBeInTheDocument()
    // The row sits under the tab line, its own line rather than the surface's chrome.
    expect(within(panel()).getByRole('button', { name: 'Screenshot to message' }).closest('.browser-pane__row')).not.toHaveClass('tools-chrome')
  })

  it('keeps stable exactly as it was', async () => {
    owl(false)
    mount(fakeBrowser([page(PAGE_1)], { grant: true }))
    const tools = panel()
    await within(tools).findByRole('button', { name: 'Comment on page' })
    expect(within(tools).getByText('This thread uses the browser without asking')).toBeInTheDocument()
    expect(within(tools).getByRole('combobox', { name: 'Browser viewport size' })).toBeInTheDocument()
    expect(within(tools).queryByRole('button', { name: 'Screenshot to message' })).not.toBeInTheDocument()
    expect(within(tools).queryByRole('button', { name: 'More browser actions' })).not.toBeInTheDocument()
  })

  it('lists the page actions, the sizes and Ask before this thread uses the browser in More, and the page steps aside while it is open', async () => {
    owl(true)
    const browser = fakeBrowser([page(PAGE_1)], { grant: true })
    mount(browser)
    const tools = panel()
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenCalledWith(expect.objectContaining({ pageId: PAGE_1, bounds: expect.objectContaining({ width: 400 }) })))
    const more = within(tools).getByRole('button', { name: 'More browser actions' })
    fireEvent.click(more)
    const menu = within(tools).getByRole('menu', { name: 'More browser actions' })
    expect(within(menu).getAllByRole('menuitem').map(item => item.textContent)).toEqual(['New page', 'Close page', 'Open in system browser', 'Stop sharing', 'Ask before this thread uses the browser'])
    expect(within(menu).getAllByRole('menuitemradio').map(item => [item.textContent, item.getAttribute('aria-checked')])).toEqual([
      ['Fit the pane', 'true'], ['Show at 1600 x 1000', 'false'], ['Show at 1280 x 800', 'false'], ['Show at 820 x 560', 'false'], ['Show at 390 x 844', 'false']])
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith(expect.objectContaining({ pageId: PAGE_1, bounds: null })))
    expect(within(tools).getByText('The page steps aside while a menu or dialog is open.')).toBeInTheDocument()
    // Escape closes the menu and gives focus back to its button; the page comes back.
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(within(tools).queryByRole('menu')).not.toBeInTheDocument()
    expect(more).toHaveFocus()
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith(expect.objectContaining({ pageId: PAGE_1, bounds: expect.objectContaining({ width: 400 }) })))
    // Ask before this thread uses the browser is the grant's Stop.
    fireEvent.click(more)
    fireEvent.click(within(tools).getByRole('menuitem', { name: 'Ask before this thread uses the browser' }))
    await waitFor(() => expect(browser.bridge.stopGrant).toHaveBeenCalledWith({ threadId: 'visual-gate', workspaceId: TOKEN_A }))
    expect(more).toHaveFocus()
    fireEvent.click(more)
    expect(within(tools).queryByRole('menuitem', { name: 'Ask before this thread uses the browser' })).not.toBeInTheDocument()
    fireEvent.click(within(tools).getByRole('menuitemradio', { name: 'Show at 820 x 560' }))
    await waitFor(() => expect(browser.bridge.viewport).toHaveBeenCalledWith(expect.objectContaining({ pageId: PAGE_1, width: 820, height: 560 })))
  })

  it('says what the agent is doing at the page\'s foot, with Pause and Resume', async () => {
    owl(true)
    const browser = fakeBrowser([page(PAGE_1)], { tasks: [task({ steps: [{ id: 's1', action: 'click', status: 'completed', at: 1, detail: '' }] })] })
    mount(browser)
    const tools = panel()
    const strip = await waitFor(() => { const found = tools.querySelector<HTMLElement>('.browser-pane__strip'); expect(found).not.toBeNull(); return found! })
    expect(strip).toHaveTextContent('Agent is browsing · clicked in the page')
    // The strip sits at the page's foot, after the page itself.
    expect(strip.previousElementSibling).toHaveClass('browser-viewport')
    fireEvent.click(within(strip).getByRole('button', { name: 'Pause' }))
    await waitFor(() => expect(browser.bridge.controlTask).toHaveBeenCalledWith(expect.objectContaining({ taskId: TASK, control: 'pause' })))
    await waitFor(() => expect(tools.querySelector('.browser-pane__strip')).toHaveTextContent('Browsing paused · clicked in the page'))
    expect(within(tools).getByRole('button', { name: 'Resume' })).toBeInTheDocument()
    // A finished task leaves nothing above or below the page.
    act(() => browser.emit({ type: 'task', task: task({ status: 'completed', updatedAt: 30 }) }))
    expect(tools.querySelector('.browser-pane__strip')).toBeNull()
  })

  it('puts a waiting request in the strip\'s place, with Allow once, Allow this thread and Deny', async () => {
    owl(true)
    const pendingAction = { id: '44444444-4444-4444-8444-444444444444', action: { type: 'click' as const, x: 10, y: 10 }, description: 'Click in the page at 10, 10', expiresAt: Date.now() + 60_000 }
    const browser = fakeBrowser([page(PAGE_1)], { tasks: [task({ pendingAction })] })
    mount(browser)
    const request = await within(panel()).findByRole('group', { name: 'Browser action permission' })
    expect(request).toHaveTextContent('Click in the page at 10, 10')
    expect(request).toHaveClass('browser-pane__strip')
    expect(within(request).getAllByRole('button').map(button => button.textContent)).toEqual(['Allow once', 'Allow this thread to use the browser', 'Deny'])
    expect(within(panel()).queryByText(/Agent is browsing/)).not.toBeInTheDocument()
    fireEvent.click(within(request).getByRole('button', { name: 'Allow this thread to use the browser' }))
    await waitFor(() => expect(browser.bridge.answerAction).toHaveBeenCalledWith(expect.objectContaining({ allow: true, forThread: true })))
  })

  it('adds a picture of the page to the draft with Screenshot to message, with no comment step', async () => {
    owl(true)
    const browser = fakeBrowser([page(PAGE_1)])
    mount(browser)
    const tools = panel()
    fireEvent.click(await within(tools).findByRole('button', { name: 'Screenshot to message' }))
    await waitFor(() => expect(appendBrowserFeedback).toHaveBeenCalledWith(drafts, 'visual-gate', capture, '', expect.any(Boolean)))
    expect(browser.bridge.capture).toHaveBeenCalledWith({ threadId: 'visual-gate', workspaceId: TOKEN_A, pageId: PAGE_1 })
    const title = threadsStateFixture().host.threads.find(item => item.id === 'visual-gate')!.title
    await waitFor(() => expect(tools.querySelector('.tools-panel__status')).toHaveTextContent(`Added to the draft for ${title}`))
    expect(within(tools).queryByRole('textbox', { name: /comment/i })).not.toBeInTheDocument()
  })

  it('offers the addresses this thread\'s browser opened this session once its pages are closed', async () => {
    owl(true)
    const browser = fakeBrowser([page(PAGE_1)])
    mount(browser)
    const tools = panel()
    await within(tools).findByRole('textbox', { name: 'Address' })
    fireEvent.click(within(tools).getByRole('button', { name: 'More browser actions' }))
    fireEvent.click(within(tools).getByRole('menuitem', { name: 'Close page' }))
    const list = await within(tools).findByRole('region', { name: 'Opened this session' })
    expect(within(tools).getByRole('textbox', { name: 'Address for a new page' })).toHaveValue('')
    fireEvent.click(within(list).getByRole('button', { name: 'Open localhost:5173/sign-in' }))
    await waitFor(() => expect(browser.bridge.create).toHaveBeenCalledWith(expect.objectContaining({ url: 'http://localhost:5173/sign-in' })))
  })
})

describe('the quiet pane after review', () => {
  it('keeps no addresses on stable, and keeps them newest first on Owl, a revisit moving to the front', async () => {
    owl(false)
    const { store } = mount(fakeBrowser([page(PAGE_1, { url: 'http://localhost:5173/a' })]))
    await within(panel()).findByRole('button', { name: 'Comment on page' })
    expect(store.browser.openedAddresses('visual-gate')).toEqual([])
    cleanup()

    const browser = new BrowserStore()
    expect(browser.openedAddresses('visual-gate')).toEqual([])
    browser.adopt(page(PAGE_1, { url: 'http://localhost:5173/a' }))
    expect(browser.openedAddresses('visual-gate')).toEqual([])
    browser.setRemembering(true)
    browser.adopt(page(PAGE_1, { url: 'http://localhost:5173/b' }))
    browser.adopt(page(PAGE_1, { url: 'http://localhost:5173/a' }))
    expect(browser.openedAddresses('visual-gate')).toEqual(['http://localhost:5173/a', 'http://localhost:5173/b'])
    // A second page somewhere else goes in front once; other pages' updates do not reorder the list.
    browser.adopt(page(PAGE_2, { url: 'http://localhost:5173/c' }))
    browser.adopt(page(PAGE_1, { url: 'http://localhost:5173/a', title: 'Again' }))
    expect(browser.openedAddresses('visual-gate')).toEqual(['http://localhost:5173/c', 'http://localhost:5173/a', 'http://localhost:5173/b'])
    for (let index = 0; index < 10; index++) browser.adopt(page(PAGE_2, { url: `http://localhost:5173/${index}` }))
    expect(browser.openedAddresses('visual-gate')).toHaveLength(8)
    browser.setRemembering(false)
    expect(browser.openedAddresses('visual-gate')).toEqual([])
  })

  it('counts a reload or the same address submitted again as a visit, and a title or sharing update as none', async () => {
    const A = 'http://localhost:5173/a', B = 'http://localhost:5173/b'
    const browser = fakeBrowser([page(PAGE_1, { url: A }), page(PAGE_2, { url: B })])
    const store = new BrowserStore()
    store.setRemembering(true)
    await store.activate(browser.bridge, 'visual-gate')
    expect(store.openedAddresses('visual-gate')).toEqual([B, A])
    // Main reports a reload of A as loading again: a visit.
    act(() => browser.emit({ type: 'page', page: page(PAGE_1, { url: A, status: 'loading' }) }))
    expect(store.openedAddresses('visual-gate')).toEqual([A, B])
    // Its title arriving, its finishing and the other page's sharing changing are not visits.
    act(() => browser.emit({ type: 'page', page: page(PAGE_1, { url: A, status: 'loading', title: 'A' }) }))
    act(() => browser.emit({ type: 'page', page: page(PAGE_1, { url: A, status: 'ready', title: 'A' }) }))
    act(() => browser.emit({ type: 'page', page: page(PAGE_2, { url: B, sharedOrigin: null }) }))
    expect(store.openedAddresses('visual-gate')).toEqual([A, B])
    // B's own address submitted again is a visit even when main answers with the page already loaded.
    await act(async () => { await store.navigate(browser.bridge, 'visual-gate', PAGE_2, B) })
    expect(store.openedAddresses('visual-gate')).toEqual([B, A])
  })

  it('keeps nothing about pages once they are closed', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    const store = new BrowserStore()
    store.setRemembering(true)
    await store.activate(browser.bridge, 'visual-gate')
    for (let index = 0; index < 20; index++) {
      const pageId = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
      act(() => browser.emit({ type: 'page', page: page(pageId, { url: `http://localhost:5173/${index}` }) }))
      act(() => browser.emit({ type: 'closed', threadId: 'visual-gate', workspaceId: TOKEN_A, pageId }))
    }
    const held = (store as unknown as { lastSeen: Map<string, ReadonlyMap<string, unknown>> }).lastSeen
    expect([...held.values()].reduce((sum, pages) => sum + pages.size, 0)).toBe(1)
    expect(store.openedAddresses('visual-gate')).toHaveLength(8)
  })

  it('leaves New page for the page an agent just opened when the user is not in the address field', async () => {
    owl(true)
    const browser = fakeBrowser([page(PAGE_1)])
    mount(browser)
    const tools = panel()
    await within(tools).findByRole('textbox', { name: 'Address' })
    fireEvent.click(within(tools).getByRole('button', { name: 'More browser actions' }))
    fireEvent.click(within(tools).getByRole('menuitem', { name: 'New page' }))
    const fresh = within(tools).getByRole('textbox', { name: 'Address for a new page' })
    fireEvent.change(fresh, { target: { value: 'example.com' } })
    act(() => fresh.blur())
    act(() => browser.emit({ type: 'page', page: page(PAGE_2, { url: 'http://localhost:5173/agent' }) }))
    act(() => browser.emit({ type: 'task', task: task({ pageId: PAGE_2 }) }))
    await waitFor(() => expect(within(tools).getByRole('textbox', { name: 'Address' })).toHaveValue('http://localhost:5173/agent'))
    expect(within(tools).queryByRole('textbox', { name: 'Address for a new page' })).not.toBeInTheDocument()
  })

  it('sends focus to the address when Ask before this thread uses the browser takes More away', async () => {
    owl(true)
    const browser = fakeBrowser([], { grant: true })
    mount(browser)
    const tools = panel()
    fireEvent.click(await within(tools).findByRole('button', { name: 'More browser actions' }))
    fireEvent.click(within(tools).getByRole('menuitem', { name: 'Ask before this thread uses the browser' }))
    await waitFor(() => expect(within(tools).queryByRole('button', { name: 'More browser actions' })).not.toBeInTheDocument())
    await waitFor(() => expect(within(tools).getByRole('textbox', { name: 'Address for a new page' })).toHaveFocus())
  })

  it('says a page the agent cannot see is private on Owl with or without a grant, and leaves stable as it was', async () => {
    for (const [on, grant] of [[true, true], [true, false], [false, false]] as const) {
      owl(on)
      const browser = fakeBrowser([page(PAGE_1, { sharedOrigin: null })], { grant })
      const { view } = mount(browser)
      await within(panel()).findByRole('textbox', { name: 'Address' })
      await act(async () => { await Promise.resolve() })
      const line = within(panel()).queryByText('This page is private. The agent cannot see it')
      if (!on) { expect(line).not.toBeInTheDocument(); view.unmount(); continue }
      expect(line).toBeInTheDocument()
      fireEvent.click(within(panel()).getByRole('button', { name: 'Share with agent' }))
      await waitFor(() => expect(browser.bridge.share).toHaveBeenCalledWith(expect.objectContaining({ pageId: PAGE_1, enabled: true })))
      view.unmount()
    }
  })
})

describe('the browser pane opening on its own', () => {
  it('switches open Tools to Browser and the page the focused thread\'s agent just opened', async () => {
    owl(true)
    // Main lists both pages; without the switch, the last listed page would be the one Browser shows.
    const browser = fakeBrowser([page(PAGE_1), page(PAGE_2, { url: 'http://localhost:5173/other' })])
    const { store } = mount(browser, { surface: 'files' })
    await act(async () => { await Promise.resolve() })
    act(() => browser.emit({ type: 'task', task: task({ pageId: PAGE_1 }) }))
    await waitFor(() => expect(store.getSnapshot().surface).toBe('browser'))
    await waitFor(() => expect(store.browser.thread('visual-gate')?.activePageId).toBe(PAGE_1))
    expect(screen.queryByRole('complementary', { name: /Browser for/ })).not.toBeInTheDocument()
  })

  it('offers the agent’s other page in the strip, and keeps the player away while Tools shows the thread’s browser', async () => {
    owl(true)
    const browser = fakeBrowser([page(PAGE_1), page(PAGE_2, { url: 'http://localhost:5173/other' })], { tasks: [task({ pageId: PAGE_1, status: 'working' })] })
    const { store } = mount(browser)
    // The pane turns to the agent's page on its own first; then the user picks their own tab.
    await waitFor(() => expect(store.browser.thread('visual-gate')?.activePageId).toBe(PAGE_1))
    act(() => store.browser.select('visual-gate', PAGE_2))
    await waitFor(() => expect(store.browser.thread('visual-gate')?.activePageId).toBe(PAGE_2))
    // Tools is on the user's page: the agent's page is one press away here, never shown nowhere.
    const show = await screen.findByRole('button', { name: /^Show page: / })
    expect(screen.getByText(/^Agent is browsing /)).toBeInTheDocument()
    expect(screen.queryByRole('complementary', { name: /Browser for/ })).not.toBeInTheDocument()
    fireEvent.click(show)
    await waitFor(() => expect(store.browser.thread('visual-gate')?.activePageId).toBe(PAGE_1))
    expect(screen.queryByRole('button', { name: /^Show page: / })).not.toBeInTheDocument()
  })

  it('puts focus on the agent’s page tab after Show page, so the keyboard keeps its place', async () => {
    owl(true)
    const browser = fakeBrowser([page(PAGE_1), page(PAGE_2, { url: 'http://localhost:5173/other' })], { tasks: [task({ pageId: PAGE_1, status: 'working' })] })
    const { store } = mount(browser)
    await waitFor(() => expect(store.browser.thread('visual-gate')?.activePageId).toBe(PAGE_1))
    act(() => store.browser.select('visual-gate', PAGE_2))
    const show = await screen.findByRole('button', { name: /^Show page: / })
    act(() => show.focus())
    fireEvent.click(show)
    await waitFor(() => expect(document.getElementById(`browser-tab-${PAGE_1}`)).toHaveFocus())
  })

  it('keeps the agent’s strip during New page without losing the typed address, and Show page leaves New page for it', async () => {
    owl(true)
    const browser = fakeBrowser([page(PAGE_1)], { tasks: [task({ pageId: PAGE_1, status: 'working' })] })
    mount(browser)
    const tools = panel()
    await within(tools).findByRole('button', { name: 'Pause' })
    fireEvent.click(within(tools).getByRole('button', { name: 'More browser actions' }))
    fireEvent.click(within(tools).getByRole('menuitem', { name: 'New page' }))
    const fresh = within(tools).getByRole('textbox', { name: 'Address for a new page' })
    act(() => fresh.focus())
    fireEvent.change(fresh, { target: { value: 'example.com' } })
    // New page shows no page, so the agent's own page is offered here, not shown nowhere.
    expect(await within(tools).findByRole('button', { name: /^Show page: / })).toBeInTheDocument()
    expect(within(tools).getByText(/^Agent is browsing /)).toBeInTheDocument()
    // A waiting request keeps its answers, and the typed address stays.
    const pendingAction = { id: '44444444-4444-4444-8444-444444444444', action: { type: 'click' as const, x: 10, y: 10 }, description: 'Click in the page at 10, 10', expiresAt: Date.now() + 60_000 }
    act(() => browser.emit({ type: 'task', task: task({ pageId: PAGE_1, pendingAction, updatedAt: 20 }) }))
    const request = await within(tools).findByRole('group', { name: 'Browser action permission' })
    expect(within(request).getByRole('button', { name: 'Allow once' })).toBeInTheDocument()
    expect(within(tools).getByRole('textbox', { name: 'Address for a new page' })).toHaveValue('example.com')
    act(() => browser.emit({ type: 'task', task: task({ pageId: PAGE_1, updatedAt: 30 }) }))
    fireEvent.click(await within(tools).findByRole('button', { name: /^Show page: / }))
    await waitFor(() => expect(within(tools).getByRole('textbox', { name: 'Address' })).toHaveValue(page(PAGE_1).url))
    await waitFor(() => expect(within(tools).getByRole('textbox', { name: 'Address' })).toHaveFocus())
  })

  it('offers Float only while the player has the thread’s page to take', async () => {
    owl(true)
    const closed = fakeBrowser([page(PAGE_2, { url: 'http://localhost:5173/other' })], { tasks: [task({ pageId: PAGE_1, status: 'completed' })] })
    const first = mount(closed)
    fireEvent.click(await within(panel()).findByRole('button', { name: 'More browser actions' }))
    expect(within(panel()).queryByRole('menuitem', { name: 'Float the browser over the thread' })).not.toBeInTheDocument()
    first.view.unmount()
    const open = fakeBrowser([page(PAGE_1)], { tasks: [task({ pageId: PAGE_1, status: 'completed' })] })
    mount(open)
    fireEvent.click(await within(panel()).findByRole('button', { name: 'More browser actions' }))
    expect(within(panel()).getByRole('menuitem', { name: 'Float the browser over the thread' })).toBeInTheDocument()
  })

  it('floats nothing for a task whose page has closed', async () => {
    owl(true)
    const browser = fakeBrowser([page(PAGE_2, { url: 'http://localhost:5173/other' })], { tasks: [task({ pageId: PAGE_1, status: 'completed' })] })
    const { store } = mount(browser, { surface: 'files', open: false })
    await waitFor(() => expect(store.browser.thread('visual-gate')?.status).toBe('ready'))
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByRole('complementary', { name: /Browser for/ })).not.toBeInTheDocument()
  })

  it('leaves Tools alone while it is closed, and the player floats instead', async () => {
    owl(true)
    const browser = fakeBrowser([page(PAGE_1)])
    const { store } = mount(browser, { surface: 'files', open: false })
    act(() => browser.emit({ type: 'task', task: task() }))
    expect(await screen.findByRole('complementary', { name: /Browser for/ })).toBeInTheDocument()
    expect(store.getSnapshot()).toMatchObject({ open: false, surface: 'files' })
  })

  it('does not take Tools while the user is working in it, or with Show the browser when an agent opens a page off, or on stable', async () => {
    for (const [on, previews, focusInside] of [[true, true, true], [true, false, false], [false, true, false]] as const) {
      owl(on, { showBrowserPreviews: previews })
      const browser = fakeBrowser([page(PAGE_1)])
      const { store, view } = mount(browser, { surface: 'files' })
      if (focusInside) act(() => within(panel()).getByRole('button', { name: 'Close tools panel' }).focus())
      act(() => browser.emit({ type: 'task', task: task() }))
      await act(async () => { await Promise.resolve() })
      expect(store.getSnapshot().surface).toBe('files')
      view.unmount()
    }
  })
})

describe('point at something on Owl (ADR-0154)', () => {
  // The overlay is tinted in the theme's accent, read from the theme role through a canvas, which jsdom does not draw.
  beforeEach(() => {
    document.documentElement.style.setProperty('--tt-accent', 'rgb(10, 120, 200)')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ({ fillStyle: '', fillRect() {}, getImageData: () => ({ data: [10, 120, 200, 255] }) })) as never)
  })
  afterEach(() => { document.documentElement.style.removeProperty('--tt-accent') })
  const CAPTURE_ID = '55555555-5555-4555-8555-555555555555'
  const box = { x: 1000, y: 20, width: 120, height: 40 }
  const pick = { image: 'data:image/png;base64,YWJj', url: 'http://localhost:5173/sign-in', width: 1280, height: 800, captureId: CAPTURE_ID,
    element: { tag: 'button', role: 'button', name: 'Sign in', text: 'Sign in', selector: '#sign-in' } }
  const point = (browser: ReturnType<typeof fakeBrowser>, state: BrowserPointState) =>
    act(() => browser.emit({ type: 'point', threadId: 'visual-gate', workspaceId: TOKEN_A, pageId: PAGE_1, point: state }))
  const target = { threadId: 'visual-gate', workspaceId: TOKEN_A, pageId: PAGE_1 }
  async function pointing() {
    owl(true)
    const browser = fakeBrowser([page(PAGE_1)])
    mount(browser)
    const tools = panel()
    const button = await within(tools).findByRole('button', { name: 'Point at something' })
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenCalledWith(expect.objectContaining({ pageId: PAGE_1, bounds: expect.objectContaining({ width: 400 }) })))
    fireEvent.click(button)
    await waitFor(() => expect(browser.bridge.point).toHaveBeenCalledWith({ ...target, on: true, color: { r: 10, g: 120, b: 200 } }))
    return { browser, tools, button }
  }

  it('sits in the row between the address and Screenshot to message, and says what to do while it is on', async () => {
    owl(true)
    mount(fakeBrowser([page(PAGE_1)]))
    const tools = panel()
    const button = await within(tools).findByRole('button', { name: 'Point at something' })
    const row = [...tools.querySelector('.browser-pane__row')!.querySelectorAll('button, input')].map(item => item.getAttribute('aria-label'))
    expect(row.slice(row.indexOf('Address'), row.indexOf('Address') + 3)).toEqual(['Address', 'Point at something', 'Screenshot to message'])
    expect(button).toHaveAttribute('aria-pressed', 'false')
    expect(within(tools).queryByText(/Click something, or Tab to it/)).not.toBeInTheDocument()
  })

  it('turns the overlay on, names what is under the pointer, and turns it off again from the button', async () => {
    const { browser, tools, button } = await pointing()
    expect(button).toHaveAttribute('aria-pressed', 'true')
    expect(tools.querySelector('.browser-point__line')).toHaveTextContent('Click something, or Tab to it and press Enter · Esc to stop')
    point(browser, { state: 'hover', tag: 'button', name: 'Sign in' })
    expect(tools.querySelector('.browser-point__hovered')).toHaveTextContent('button · Sign in')
    fireEvent.click(button)
    await waitFor(() => expect(browser.bridge.point).toHaveBeenLastCalledWith({ ...target, on: false }))
    expect(button).toHaveAttribute('aria-pressed', 'false')
    expect(tools.querySelector('.browser-point__line')).toBeNull()
  })

  it('shows the picture in the page\'s place with a comment, and Add to message puts the element, picture and comment in the draft', async () => {
    const { browser, tools, button } = await pointing()
    point(browser, { state: 'picked', capture: pick, box })
    const comment = within(tools).getByRole('dialog', { name: 'Point at button · Sign in' })
    const field = within(comment).getByRole('textbox', { name: 'What should the agent know about this?' })
    expect(field).toHaveFocus()
    expect(within(tools).getByRole('img', { name: 'The page when you pointed at button · Sign in' })).toHaveAttribute('src', pick.image)
    expect(tools.querySelector('.browser-point__chip')).toHaveTextContent('button · Sign in')
    // The native page steps aside for the picture; the line stays, so the picture sits where the page did.
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith(expect.objectContaining({ pageId: PAGE_1, bounds: null })))
    expect(tools.querySelector('.browser-point__line')).not.toBeNull()
    expect(within(comment).getAllByRole('button').map(item => item.textContent)).toEqual(['Cancel Esc', 'Add to message'])
    fireEvent.change(field, { target: { value: 'Make this match the header' } })
    fireEvent.click(within(comment).getByRole('button', { name: 'Add to message' }))
    await waitFor(() => expect(appendBrowserFeedback).toHaveBeenCalledWith(drafts, 'visual-gate', pick, 'Make this match the header', expect.any(Boolean), expect.objectContaining({ pointed: { label: 'button · Sign in', box } })))
    await waitFor(() => expect(within(tools).queryByRole('dialog')).not.toBeInTheDocument())
    expect(button).toHaveAttribute('aria-pressed', 'false')
    await waitFor(() => expect(button).toHaveFocus())
    const title = threadsStateFixture().host.threads.find(item => item.id === 'visual-gate')!.title
    expect(tools.querySelector('.tools-panel__status')).toHaveTextContent(`Added to the draft for ${title}`)
  })

  it('closes the comment on Escape and goes back to pointing, and a second Escape leaves Point', async () => {
    const { browser, tools, button } = await pointing()
    vi.mocked(appendBrowserFeedback).mockClear()
    point(browser, { state: 'picked', capture: pick, box })
    const field = within(tools).getByRole('textbox', { name: 'What should the agent know about this?' })
    vi.mocked(browser.bridge.point).mockClear()
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(within(tools).queryByRole('dialog')).not.toBeInTheDocument()
    expect(appendBrowserFeedback).not.toHaveBeenCalled()
    expect(button).toHaveAttribute('aria-pressed', 'true')
    expect(tools.querySelector('.browser-point__line')).not.toBeNull()
    await waitFor(() => expect(button).toHaveFocus())
    // The live page comes back, and the overlay with it.
    await waitFor(() => expect(browser.bridge.point).toHaveBeenCalledWith(expect.objectContaining({ ...target, on: true })))
    fireEvent.keyDown(button, { key: 'Escape' })
    expect(button).toHaveAttribute('aria-pressed', 'false')
    expect(tools.querySelector('.browser-point__line')).toBeNull()
    await waitFor(() => expect(browser.bridge.point).toHaveBeenLastCalledWith({ ...target, on: false }))
    expect(button).toHaveFocus()
  })

  it('does not point when the theme\'s accent cannot be read, and says so (item 7)', async () => {
    owl(true)
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation((() => null) as never)
    const browser = fakeBrowser([page(PAGE_1)])
    mount(browser)
    const tools = panel()
    const button = await within(tools).findByRole('button', { name: 'Point at something' })
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenCalledWith(expect.objectContaining({ pageId: PAGE_1, bounds: expect.objectContaining({ width: 400 }) })))
    fireEvent.click(button)
    await waitFor(() => expect(within(tools).getByRole('alert')).toHaveTextContent('Point at something could not read the theme\'s colours. Try again.'))
    expect(button).toHaveAttribute('aria-pressed', 'false')
    expect(browser.bridge.point).not.toHaveBeenCalledWith(expect.objectContaining({ on: true }))
  })

  it('places the comment again when the comment itself changes size, as a problem line makes it taller (item 6)', async () => {
    const observed: Element[] = []
    const callbacks: (() => void)[] = []
    vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { callbacks.push(callback) } observe(element: Element) { observed.push(element) } disconnect() {} })
    try {
      const { browser, tools } = await pointing()
      point(browser, { state: 'picked', capture: pick, box })
      const comment = within(tools).getByRole('dialog', { name: 'Point at button · Sign in' })
      expect(observed).toContain(comment)
      // jsdom lays nothing out; the page's place is 400 by 300 and the comment grows to 280 tall.
      const area = tools.querySelector<HTMLElement>('.browser-point')!
      Object.defineProperty(area, 'clientWidth', { configurable: true, value: 400 }); Object.defineProperty(area, 'clientHeight', { configurable: true, value: 300 })
      const frame = tools.querySelector<HTMLElement>('.browser-point__frame')!
      Object.defineProperty(frame, 'clientWidth', { configurable: true, value: 400 }); Object.defineProperty(frame, 'clientHeight', { configurable: true, value: 250 })
      Object.defineProperty(comment, 'offsetWidth', { configurable: true, value: 300 }); Object.defineProperty(comment, 'offsetHeight', { configurable: true, value: 280 })
      act(() => { for (const callback of callbacks) callback() })
      const top = parseFloat(comment.style.top), left = parseFloat(comment.style.left)
      expect(top + 280).toBeLessThanOrEqual(300 - 8)
      expect(left + 300).toBeLessThanOrEqual(400 - 8)
    } finally { vi.unstubAllGlobals() }
  })

  it('leaves Point when main ends it, as when the page navigates', async () => {
    const { browser, tools, button } = await pointing()
    point(browser, { state: 'ended', reason: 'navigated' })
    expect(button).toHaveAttribute('aria-pressed', 'false')
    expect(tools.querySelector('.browser-point__line')).toBeNull()
  })

  it('is not on stable, which keeps Comment on page', async () => {
    owl(false)
    mount(fakeBrowser([page(PAGE_1)]))
    const tools = panel()
    await within(tools).findByRole('button', { name: 'Comment on page' })
    expect(within(tools).queryByRole('button', { name: 'Point at something' })).not.toBeInTheDocument()
  })
})

describe('the full browser in the quiet pane (ADR-0220)', () => {
  it('puts the page’s dialog in the strip’s place, and shows none of it without the full browser', async () => {
    for (const parity of [true, false]) {
      owl(true, {}, parity)
      const browser = fakeBrowser([page(PAGE_1, { dialog: { type: 'confirm', message: 'Ship it?' } })], { tasks: [task()] })
      mount(browser)
      const tools = panel()
      await waitFor(() => expect(tools.querySelector('.browser-pane__strip')).not.toBeNull())
      if (parity) {
        expect(within(tools).getByRole('group', { name: /The page asks\s*Ship it\?/u })).toBeInTheDocument()
        expect(tools).not.toHaveTextContent('Agent is browsing')
      } else {
        expect(within(tools).queryByRole('group', { name: /The page asks/u })).not.toBeInTheDocument()
        expect(tools).toHaveTextContent('Agent is browsing')
      }
      cleanup()
    }
  })

  it('calls Pause Take over and Resume Hand back, and says when the user is using the page', async () => {
    owl(true, {}, true)
    const browser = fakeBrowser([page(PAGE_1, { userActive: true })], { tasks: [task()] })
    mount(browser)
    const tools = panel()
    await waitFor(() => expect(tools.querySelector('.browser-pane__strip')).toHaveTextContent('You are using the page. The agent waits until you stop'))
    fireEvent.click(within(tools).getByRole('button', { name: 'Take over' }))
    await waitFor(() => expect(browser.bridge.controlTask).toHaveBeenCalledWith(expect.objectContaining({ taskId: TASK, control: 'pause' })))
    await waitFor(() => expect(tools.querySelector('.browser-pane__strip')).toHaveTextContent('You have the page. The agent waits until you hand it back'))
    expect(within(tools).getByRole('button', { name: 'Hand back' })).toBeInTheDocument()
  })

  it('lists devices and the page’s colours in More only with the full browser', async () => {
    for (const parity of [true, false]) {
      owl(true, {}, parity)
      const browser = fakeBrowser([page(PAGE_1)])
      mount(browser)
      const tools = panel()
      fireEvent.click(await within(tools).findByRole('button', { name: 'More browser actions' }))
      const menu = within(tools).getByRole('menu', { name: 'More browser actions' })
      const radios = within(menu).getAllByRole('menuitemradio').map(item => item.textContent)
      expect(radios.includes('Show as iPhone 12 Pro')).toBe(parity)
      expect(radios.includes('Page in dark colours')).toBe(parity)
      cleanup()
    }
  })

  it('offers the servers Sotto started with no page open, only with the full browser', async () => {
    for (const parity of [true, false]) {
      owl(true, {}, parity)
      const browser = fakeBrowser([])
      browser.bridge.localServers = vi.fn(async () => ok([{ port: 5173, url: 'http://localhost:5173/', title: 'Fieldnotes', process: 'node' }]))
      mount(browser)
      const tools = panel()
      await within(tools).findByRole('textbox', { name: 'Address for a new page' })
      if (parity) expect(await within(tools).findByRole('button', { name: 'Open localhost:5173' })).toBeInTheDocument()
      else expect(within(tools).queryByRole('heading', { name: 'Servers started from Sotto' })).not.toBeInTheDocument()
      cleanup()
    }
  })

  it('opens the next new page in the profile the user chose, and names it beside the address (ADR-0221)', async () => {
    owl(true, {}, true)
    const work = { id: '6f1c1d0e-6a2b-4d39-9c43-1b0b9e1f4a11', name: 'Work' }
    const browser = fakeBrowser([])
    browser.bridge.profiles = vi.fn(async () => ok({ profiles: [work], sources: [] }))
    browser.bridge.addProfile = vi.fn(); browser.bridge.removeProfile = vi.fn()
    vi.mocked(browser.bridge.create).mockImplementation(async ({ url, profileId }) => ok(page(PAGE_1, { url, title: '', ...profileId ? { profile: work } : {} })))
    mount(browser)
    const tools = panel()
    fireEvent.click(await within(tools).findByRole('radio', { name: /Work/u }))
    const address = within(tools).getByRole('textbox', { name: 'Address for a new page' })
    fireEvent.change(address, { target: { value: 'mail.example.com' } })
    fireEvent.submit(address.closest('form')!)
    await waitFor(() => expect(browser.bridge.create).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://mail.example.com/', profileId: work.id })))
    expect(await within(tools).findByTitle(/Open in the profile Work/u)).toBeInTheDocument()
  })

  it('offers developer tools in More only with the full browser, and opens them for the page shown', async () => {
    for (const parity of [true, false]) {
      owl(true, {}, parity)
      const browser = fakeBrowser([page(PAGE_1)])
      browser.bridge.devtools = vi.fn(async () => ok(undefined))
      mount(browser)
      const tools = panel()
      fireEvent.click(await within(tools).findByRole('button', { name: 'More browser actions' }))
      const item = within(tools).queryByRole('menuitem', { name: 'Open developer tools' })
      if (parity) {
        fireEvent.click(item!)
        await waitFor(() => expect(browser.bridge.devtools).toHaveBeenCalledWith({ threadId: workspace.threadId, workspaceId: workspace.workspaceId, pageId: PAGE_1 }))
      } else expect(item).toBeNull()
      cleanup()
    }
  })

  it('offers no profiles without the full browser, and sends no profile', async () => {
    owl(true, {}, false)
    const browser = fakeBrowser([])
    browser.bridge.profiles = vi.fn(async () => ok({ profiles: [], sources: [] }))
    mount(browser)
    const tools = panel()
    const address = await within(tools).findByRole('textbox', { name: 'Address for a new page' })
    expect(within(tools).queryByRole('radiogroup', { name: 'Open new pages in' })).not.toBeInTheDocument()
    expect(browser.bridge.profiles).not.toHaveBeenCalled()
    fireEvent.change(address, { target: { value: 'localhost:5173' } })
    fireEvent.submit(address.closest('form')!)
    await waitFor(() => expect(browser.bridge.create).toHaveBeenCalled())
    expect(vi.mocked(browser.bridge.create).mock.calls[0]![0]).not.toHaveProperty('profileId')
  })
})
