// @vitest-environment jsdom
import { deferred } from '../../../fixtures/deferred'
import { i18n } from '@lingui/core'
import { generateMessageId } from '@lingui/message-utils/generateMessageId'
import { browserBridgeFixture, browserPage } from '../../../fixtures/renderer/browserBridge'
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserBridge, BrowserPage } from '../../../../src/shared/browser'
import type { ToolsResult } from '../../../../src/shared/tools'
import { MessageContent } from '../../../../src/renderer/src/agents/MessageContent'
import { ToolsPanel } from '../../../../src/renderer/src/tools/ToolsPanel'
import { BrowserPlayerStore } from '../../../../src/renderer/src/tools/browserPlayerStore'
import { BrowserStore, normalizeAddress } from '../../../../src/renderer/src/tools/browserStore'
import { ToolsPanelStore } from '../../../../src/renderer/src/tools/toolsPanelStore'
import { shownNotice } from '../../../../src/renderer/src/tools/toolsWords'
import { ThreadWebLinks } from '../../../../src/renderer/src/tools/webLinks'
import { threadsStateFixture } from '../../../fixtures/renderer/liveAgentState'
import { TOKEN_A, fakeFilesBridge, text } from '../../../fixtures/renderer/fakeFilesBridge'

const workspace = { threadId: 'visual-gate', projectId: 'workshop', workingDirectory: 'D:\\work\\workshop', workspaceId: TOKEN_A }
const PAGE_1 = '11111111-1111-4111-8111-111111111111'
const PAGE_2 = '22222222-2222-4222-8222-222222222222'
const page = (id: string, patch: Partial<BrowserPage> = {}): BrowserPage =>
  browserPage(workspace, { id, ...patch })
const ok = <T,>(value: T): ToolsResult<T> => ({ ok: true, value })

function fakeBrowser(initial: BrowserPage[] = []) {
  let pages = initial
  const published = browserBridgeFixture({ workspace, commands: {
    tasks: vi.fn(async () => ok([])),
    share: vi.fn(async ({ pageId, enabled }) => ok(page(pageId, { sharedOrigin: enabled ? 'http://localhost:5173' : null }))),
    viewport: vi.fn(async request => ok(page(request.pageId, { viewport: 'reset' in request ? null : { width: request.width, height: request.height } }))),
    capture: vi.fn(async () => ok({ image: 'data:image/png;base64,YWJj', url: 'http://localhost:5173/', width: 1280, height: 800, element: null })),
    controlTask: vi.fn(), answerAction: vi.fn(), stopGrant: vi.fn(async () => ok(undefined)),
    list: vi.fn(async () => ok({ workspace, pages })),
    create: vi.fn(async ({ url }) => { const created = page(pages.length ? PAGE_2 : PAGE_1, { url, title: '', status: 'loading' }); pages = [...pages, created]; return ok(created) }),
    navigate: vi.fn(async ({ pageId, url }) => ok(page(pageId, { url, canGoBack: true }))),
    back: vi.fn(async ({ pageId }) => ok(page(pageId))),
    forward: vi.fn(async ({ pageId }) => ok(page(pageId))),
    reload: vi.fn(async ({ pageId }) => ok(page(pageId))),
    close: vi.fn(async ({ pageId }) => { pages = pages.filter(item => item.id !== pageId); return ok(undefined) }),
    mount: vi.fn(async () => ok(undefined)),
    openLink: vi.fn(async ({ url, destination }) => destination === 'external'
      ? ok({ destination: 'external' as const }) : ok({ destination: 'embedded' as const, page: page(PAGE_2, { url, title: 'Docs' }) })),
  } })
  return { ...published, emit: published.publish }
}

beforeEach(() => {
  // jsdom lays nothing out; the viewport reports the rectangle a real panel would give it.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('browser-viewport') ? DOMRect.fromRect({ x: 1200.4, y: 180, width: 399.6, height: 520 }) : DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 })
  })
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

function setup(browser: ReturnType<typeof fakeBrowser>, store = new ToolsPanelStore()) {
  act(() => { store.setOpen(true); store.setSurface('browser') })
  const files = fakeFilesBridge({ 'visual-gate': { root: 'D:\\work\\workshop', token: TOKEN_A, tree: { 'a.txt': { kind: 'file', content: text('a') } } } })
  render(<ToolsPanel focusedThreadId="visual-gate" state={threadsStateFixture()} files={files} browser={browser.bridge} store={store} />)
  return { store }
}

const panel = () => screen.getByRole('complementary', { name: 'Tools' })
const target = { threadId: 'visual-gate', workspaceId: TOKEN_A }
const shownAt = { x: 1200, y: 180, width: 400, height: 520 }

describe('browser addresses', () => {
  it('opens local servers over HTTP, other hosts over HTTPS, and refuses other schemes', () => {
    expect(normalizeAddress('localhost:5173')).toEqual({ url: 'http://localhost:5173/' })
    expect(normalizeAddress(' 127.0.0.1:8080/app ')).toEqual({ url: 'http://127.0.0.1:8080/app' })
    expect(normalizeAddress('example.com/docs')).toEqual({ url: 'https://example.com/docs' })
    expect(normalizeAddress('example.com:8443')).toEqual({ url: 'https://example.com:8443/' })
    expect(normalizeAddress('http://example.com')).toEqual({ url: 'http://example.com/' })
    expect(normalizeAddress('javascript:alert(1)')).toEqual({ error: 'The browser opens HTTP and HTTPS pages only.' })
    expect(normalizeAddress('file:///C:/Windows')).toEqual({ error: 'The browser opens HTTP and HTTPS pages only.' })
    expect(normalizeAddress('https://user:pass@example.com')).toEqual({ error: 'That is not a web address the browser can open.' })
    expect(normalizeAddress('two words')).toHaveProperty('error')
  })
})

describe('Browser surface', () => {
  it('keeps the first unchecked viewport unmounted without claiming that a dialog is open', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    const firstPlacement: { bounds: unknown; notice: string | null }[] = []
    const mount = BrowserStore.prototype.mount
    vi.spyOn(BrowserStore.prototype, 'mount').mockImplementation(function (this: BrowserStore, ...args) {
      const viewport = document.querySelector('.browser-viewport')
      // The native placement hook runs during layout, before the overlay scan's passive effect.
      if (viewport && firstPlacement.length === 0) {
        firstPlacement.push({ bounds: args[3], notice: viewport.querySelector('.browser-viewport__covered')?.textContent ?? null })
      }
      return mount.apply(this, args)
    })
    setup(browser)
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenCalledWith({ ...target, pageId: PAGE_1, bounds: shownAt }))
    expect(firstPlacement).toEqual([{ bounds: null, notice: null }])
  })

  it('opens a typed address, draws the page into the viewport and steps aside for overlays and hiding', async () => {
    const browser = fakeBrowser()
    const { store } = setup(browser)
    const address = await within(panel()).findByRole('textbox', { name: 'Address for a new page' })
    await userEvent.type(address, 'ftp://files{Enter}')
    expect(within(panel()).getByRole('alert')).toHaveTextContent('The browser opens HTTP and HTTPS pages only.')
    expect(browser.bridge.create).not.toHaveBeenCalled()
    await userEvent.clear(address)
    await userEvent.type(address, 'localhost:5173{Enter}')
    expect(browser.bridge.create).toHaveBeenCalledWith({ ...target, url: 'http://localhost:5173/' })
    expect(await within(panel()).findByRole('tab', { name: 'localhost:5173, loading', selected: true })).toBeInTheDocument()
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenCalledWith({ ...target, pageId: PAGE_1, bounds: shownAt }))
    const mounts = vi.mocked(browser.bridge.mount).mock.calls.length
    await act(async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))) })
    // An unchanged rectangle is not sent again every frame.
    expect(vi.mocked(browser.bridge.mount).mock.calls.length).toBe(mounts)

    act(() => browser.emit({ type: 'page', page: page(PAGE_1, { title: 'Vite App', canGoBack: true }) }))
    expect(within(panel()).getByRole('tab', { name: 'Vite App', selected: true })).toBeInTheDocument()
    expect(within(panel()).getByRole('button', { name: 'Back' })).toBeEnabled()
    expect(within(panel()).getByRole('button', { name: 'Forward' })).toBeDisabled()

    const dialog = document.body.appendChild(Object.assign(document.createElement('div'), { role: 'dialog' }))
    dialog.setAttribute('role', 'dialog')
    vi.spyOn(dialog, 'getClientRects').mockReturnValue([DOMRect.fromRect({ width: 10, height: 10 })] as unknown as DOMRectList)
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: null }))
    expect(within(panel()).getByText('The page steps aside while a menu or dialog is open.')).toBeInTheDocument()
    act(() => dialog.remove())
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: shownAt }))

    act(() => store.setSurface('files'))
    expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: null })
    expect(browser.bridge.close).not.toHaveBeenCalled()
  })

  it('offers a way back to the floating player for the focused thread’s own task, and never pins', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    browser.bridge.tasks = vi.fn(async () => ok([{
      id: 'task-1', threadId: 'visual-gate', workspaceId: TOKEN_A, pageId: PAGE_1, status: 'working' as const,
      description: 'Checking the docs', steps: [], thumbnail: null, summary: null, unchecked: [], updatedAt: 1, pendingAction: null, output: null,
    }]))
    const store = new ToolsPanelStore(); const playerStore = new BrowserPlayerStore()
    act(() => { store.setOpen(true); store.setSurface('browser') })
    const files = fakeFilesBridge({ 'visual-gate': { root: 'D:\\work\\workshop', token: TOKEN_A, tree: {} } })
    render(<ToolsPanel focusedThreadId="visual-gate" state={threadsStateFixture()} files={files} browser={browser.bridge} store={store} playerStore={playerStore} />)
    const float = await within(panel()).findByRole('button', { name: 'Float the browser over the thread' })
    await userEvent.click(float)
    expect(screen.queryByRole('complementary', { name: 'Tools' })).not.toBeInTheDocument()
    expect(playerStore.visibilityFor('visual-gate')).toBe('open')
    expect(store.getSnapshot().pinnedThreadId).toBeNull()
  })

  it('never offers the way back while Tools shows a thread other than the one focused', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    browser.bridge.tasks = vi.fn(async () => ok([{
      id: 'task-1', threadId: 'visual-gate', workspaceId: TOKEN_A, pageId: PAGE_1, status: 'working' as const,
      description: 'Checking the docs', steps: [], thumbnail: null, summary: null, unchecked: [], updatedAt: 1, pendingAction: null, output: null,
    }]))
    const store = new ToolsPanelStore()
    act(() => { store.setOpen(true); store.setSurface('browser'); store.pin('visual-gate') })
    const files = fakeFilesBridge({ 'visual-gate': { root: 'D:\\work\\workshop', token: TOKEN_A, tree: {} } })
    render(<ToolsPanel focusedThreadId="grok-previews" state={threadsStateFixture()} files={files} browser={browser.bridge} store={store} />)
    await within(panel()).findByRole('button', { name: 'New page' })
    expect(within(panel()).queryByRole('button', { name: 'Float the browser over the thread' })).not.toBeInTheDocument()
  })

  it('shows an unavailable page as an explanation with Try again and the system browser, not an empty viewport', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    setup(browser)
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenCalledWith({ ...target, pageId: PAGE_1, bounds: shownAt }))
    act(() => browser.emit({ type: 'page', page: page(PAGE_1, { status: 'unavailable', error: 'Nothing is listening on localhost:5173.' }) }))
    expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: null })
    expect(within(panel()).getByText('This page could not load.')).toBeInTheDocument()
    expect(within(panel()).getByText('Nothing is listening on localhost:5173.')).toBeInTheDocument()
    await userEvent.click(within(panel()).getAllByRole('button', { name: 'Open in system browser' }).at(-1)!)
    expect(browser.bridge.openLink).toHaveBeenCalledWith({ url: 'http://localhost:5173/', destination: 'external' })
    await userEvent.click(within(panel()).getByRole('button', { name: 'Try again' }))
    expect(browser.bridge.reload).toHaveBeenCalledWith({ ...target, pageId: PAGE_1 })
  })

  it('navigates the open page from its address, keeps a second page in its own tab and closes pages', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    setup(browser)
    const address = await within(panel()).findByRole('textbox', { name: 'Address' })
    expect(address).toHaveValue('http://localhost:5173/')
    await userEvent.clear(address)
    await userEvent.type(address, 'localhost:5173/about{Enter}')
    expect(browser.bridge.navigate).toHaveBeenCalledWith({ ...target, pageId: PAGE_1, url: 'http://localhost:5173/about' })
    await waitFor(() => expect(within(panel()).getByRole('textbox', { name: 'Address' })).toHaveValue('http://localhost:5173/about'))

    await userEvent.click(within(panel()).getByRole('button', { name: 'New page' }))
    const fresh = within(panel()).getByRole('textbox', { name: 'Address for a new page' })
    await waitFor(() => expect(fresh).toHaveFocus())
    expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: null })
    await userEvent.keyboard('{Escape}')
    expect(within(panel()).getByRole('tab', { name: 'Vite App' })).toHaveFocus()

    await userEvent.click(within(panel()).getByRole('button', { name: 'Close page: Vite App' }))
    expect(browser.bridge.close).toHaveBeenCalledWith({ ...target, pageId: PAGE_1 })
    expect(await within(panel()).findByText('Open a page')).toBeInTheDocument()
  })
})

describe('browser grant', () => {
  it('says the thread uses the browser without asking, and Stop ends it and returns focus to the address', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    vi.mocked(browser.bridge.list).mockResolvedValue(ok({ workspace, pages: [page(PAGE_1)], grant: { grantedAt: 1, source: 'settings' } }))
    setup(browser)
    const stop = await within(panel()).findByRole('button', { name: 'Stop letting this thread use the browser without asking' })
    expect(within(panel()).getByText('This thread uses the browser without asking')).toBeInTheDocument()
    fireEvent.click(stop)
    await waitFor(() => expect(browser.bridge.stopGrant).toHaveBeenCalledWith(target))
    await waitFor(() => expect(within(panel()).queryByText('This thread uses the browser without asking')).not.toBeInTheDocument())
    await waitFor(() => expect(within(panel()).getByRole('textbox', { name: 'Address' })).toHaveFocus())
  })
  it('says the grant may still be live when Stop fails, and keeps the line', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    vi.mocked(browser.bridge.list).mockResolvedValue(ok({ workspace, pages: [page(PAGE_1)], grant: { grantedAt: 1, source: 'user' } }))
    vi.mocked(browser.bridge.stopGrant).mockResolvedValueOnce({ ok: false, error: { code: 'busy', message: 'The browser is busy.' } })
    setup(browser)
    fireEvent.click(await within(panel()).findByRole('button', { name: 'Stop letting this thread use the browser without asking' }))
    expect(await within(panel()).findByText('Could not stop this thread using the browser without asking; try Stop again. The browser is busy.')).toBeInTheDocument()
    expect(within(panel()).getByText('This thread uses the browser without asking')).toBeInTheDocument()
  })
  it('says when a page is private under the grant, and shares it again from that line (ADR-0029)', async () => {
    const browser = fakeBrowser([page(PAGE_1, { sharedOrigin: 'http://localhost:5173' })])
    vi.mocked(browser.bridge.list).mockResolvedValue(ok({ workspace, pages: [page(PAGE_1, { sharedOrigin: 'http://localhost:5173' })], grant: { grantedAt: 1, source: 'settings' } }))
    setup(browser)
    const share = await within(panel()).findByRole('button', { name: 'Stop sharing' })
    expect(share).toHaveAttribute('aria-pressed', 'true')
    expect(share).toHaveAttribute('title', 'The agent in this thread can see and use this page. Stop sharing keeps it private.')
    expect(within(panel()).queryByText('This page is private. The agent cannot see it')).not.toBeInTheDocument()
    fireEvent.click(share)
    await waitFor(() => expect(browser.bridge.share).toHaveBeenCalledWith({ ...target, pageId: PAGE_1, enabled: false }))
    expect(await within(panel()).findByText('This page is private. The agent cannot see it')).toBeInTheDocument()
    const [toolbarShare, lineShare] = within(panel()).getAllByRole('button', { name: 'Share with agent' })
    expect(toolbarShare).toHaveAttribute('title', 'This page is private. Share it with the agent in this thread.')
    fireEvent.click(lineShare!)
    await waitFor(() => expect(browser.bridge.share).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, enabled: true }))
    await waitFor(() => expect(within(panel()).queryByText('This page is private. The agent cannot see it')).not.toBeInTheDocument())
    // The line took its own button away, so focus lands on the Share button that now shows the page shared.
    await waitFor(() => expect(within(panel()).getByRole('button', { name: 'Stop sharing' })).toHaveFocus())
  })
  it('says nothing about privacy for a page an agent asked to open that nobody has opened yet', async () => {
    const waiting = page(PAGE_1, { sharedOrigin: null, error: 'Waiting for you to open and share this page.' })
    const browser = fakeBrowser([waiting])
    vi.mocked(browser.bridge.list).mockResolvedValue(ok({ workspace, pages: [waiting], grant: { grantedAt: 1, source: 'settings' } }))
    setup(browser)
    expect(await within(panel()).findByText('This thread uses the browser without asking')).toBeInTheDocument()
    expect(within(panel()).queryByText('This page is private. The agent cannot see it')).not.toBeInTheDocument()
  })
  it('follows main when the answer is given or ends elsewhere', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    setup(browser)
    await within(panel()).findByRole('tab', { name: 'Vite App' })
    expect(within(panel()).queryByText('This thread uses the browser without asking')).not.toBeInTheDocument()
    act(() => browser.emit({ type: 'browser-grant', threadId: 'visual-gate', grant: { grantedAt: 2, source: 'user' } }))
    expect(within(panel()).getByText('This thread uses the browser without asking')).toBeInTheDocument()
    act(() => browser.emit({ type: 'browser-grant', threadId: 'another-thread', grant: null }))
    expect(within(panel()).getByText('This thread uses the browser without asking')).toBeInTheDocument()
    act(() => browser.emit({ type: 'browser-grant', threadId: 'visual-gate', grant: null }))
    expect(within(panel()).queryByText('This thread uses the browser without asking')).not.toBeInTheDocument()
  })
})

describe('Browser page placement', () => {
  const frames = (count = 3) => act(async () => { for (let index = 0; index < count; index++) await new Promise(resolve => requestAnimationFrame(resolve)) })
  const viewport = () => panel().querySelector('.browser-page')!

  it('explains a page main refused to show, stops asking every frame and shows it again on Try again', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    vi.mocked(browser.bridge.mount).mockResolvedValueOnce({ ok: false, error: { code: 'workspace-unavailable', message: 'The thread working directory is unavailable. Restore the folder and refresh Files.' } })
    setup(browser)
    const problem = await within(panel()).findByRole('alert')
    expect(problem).toHaveTextContent('This page could not be shown. The working folder is not available.')
    expect(viewport()).toContainElement(problem)
    const sent = vi.mocked(browser.bridge.mount).mock.calls.filter(([request]) => request.bounds !== null).length
    await frames()
    // The same rectangle on a refused page is not sent again every frame.
    expect(vi.mocked(browser.bridge.mount).mock.calls.filter(([request]) => request.bounds !== null)).toHaveLength(sent)

    await userEvent.click(within(viewport() as HTMLElement).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(within(panel()).queryByText(/could not be shown/u)).not.toBeInTheDocument())
    // The notice goes at once; the placement follows on the next frame.
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: shownAt }))
    expect(vi.mocked(browser.bridge.mount).mock.calls.filter(([request]) => request.bounds !== null)).toHaveLength(sent + 1)
  })

  it('treats a mount that never answers like a refusal', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    vi.mocked(browser.bridge.mount).mockRejectedValueOnce(new Error('ipc gone'))
    setup(browser)
    expect(await within(panel()).findByRole('alert')).toHaveTextContent('This page could not be shown. Sotto did not answer.')
  })

  it('lists the workspace again after it changed, and Try again places the page in the new workspace', async () => {
    const TOKEN_B = TOKEN_A.replace(/^./u, 'b')
    const moved = { ...workspace, workspaceId: TOKEN_B }
    const browser = fakeBrowser([page(PAGE_1)])
    vi.mocked(browser.bridge.mount).mockResolvedValueOnce({ ok: false, error: { code: 'workspace-changed', message: 'The thread working directory changed. Refresh Files.' } })
    setup(browser)
    vi.mocked(browser.bridge.list).mockResolvedValue(ok({ workspace: moved, pages: [page(PAGE_1, { workspace: moved })] }))
    expect(await within(panel()).findByRole('alert')).toHaveTextContent('This page could not be shown. The working folder changed.')
    await waitFor(() => expect(browser.bridge.list).toHaveBeenCalledTimes(2))
    await frames()
    expect(browser.bridge.mount).not.toHaveBeenCalledWith(expect.objectContaining({ workspaceId: TOKEN_B, bounds: shownAt }))
    await userEvent.click(within(viewport() as HTMLElement).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith({ threadId: 'visual-gate', workspaceId: TOKEN_B, pageId: PAGE_1, bounds: shownAt }))
    expect(within(panel()).queryByText(/could not be shown/u)).not.toBeInTheDocument()
  })

  it('ignores a late answer for a page that is no longer the one shown', async () => {
    const browser = fakeBrowser([page(PAGE_1), page(PAGE_2, { title: 'Docs' })])
    let refuse!: (result: ToolsResult<void>) => void
    vi.mocked(browser.bridge.mount).mockImplementation(async ({ pageId, bounds }) => pageId === PAGE_2 && bounds !== null
      ? (() => { const pending = deferred<ToolsResult<void>>(); refuse = pending.resolve; return pending.promise })() : ok(undefined))
    setup(browser)
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenCalledWith({ ...target, pageId: PAGE_2, bounds: shownAt }))
    await userEvent.click(within(panel()).getByRole('tab', { name: 'Vite App' }))
    await act(async () => { refuse({ ok: false, error: { code: 'busy', message: 'Busy.' } }) })
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: shownAt }))
    const sent = vi.mocked(browser.bridge.mount).mock.calls.length
    await frames()
    expect(within(panel()).queryByRole('alert')).not.toBeInTheDocument()
    // Nothing about the shown page changes: no hide, no second placement.
    expect(vi.mocked(browser.bridge.mount).mock.calls).toHaveLength(sent)
    await userEvent.click(within(panel()).getByRole('tab', { name: 'Docs' }))
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_2, bounds: shownAt }))
    expect(within(panel()).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('ignores a late refusal for a rectangle the page has since moved from', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    let refuse!: (result: ToolsResult<void>) => void
    let calls = 0
    vi.mocked(browser.bridge.mount).mockImplementation(async ({ bounds }) => bounds !== null && ++calls === 1
      ? (() => { const pending = deferred<ToolsResult<void>>(); refuse = pending.resolve; return pending.promise })() : ok(undefined))
    setup(browser)
    await waitFor(() => expect(calls).toBe(1))
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('browser-viewport') ? DOMRect.fromRect({ x: 900, y: 180, width: 700, height: 520 }) : DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 })
    })
    await frames()
    expect(calls).toBe(1)
    await act(async () => { refuse({ ok: false, error: { code: 'busy', message: 'Busy.' } }) })
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: { x: 900, y: 180, width: 700, height: 520 } }))
    await frames()
    expect(within(panel()).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the page beside a minimized theme editor, and steps aside once the bar overlaps it or the editor expands', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    setup(browser)
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: shownAt }))
    const hides = () => vi.mocked(browser.bridge.mount).mock.calls.filter(([request]) => request.bounds === null).length
    const covered = () => within(panel()).queryByText('The page steps aside while a menu or dialog is open.')

    // The editor as ThemeEditor marks it, minimized to its bar left of the viewport (which spans x 1200.4–1600, y 180–700).
    const editor = document.body.appendChild(document.createElement('section'))
    for (const [name, value] of [['role', 'dialog'], ['data-theme-editor-panel', ''], ['data-covers-native-view', ''], ['data-minimized', 'true']] as const) editor.setAttribute(name, value)
    let bar = DOMRect.fromRect({ x: 840, y: 632, width: 360, height: 68 })
    const layout = vi.mocked(HTMLElement.prototype.getBoundingClientRect).getMockImplementation()!
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) { return this === editor ? bar : layout.call(this) })
    vi.spyOn(editor, 'getClientRects').mockImplementation(() => [bar] as unknown as DOMRectList)
    await frames()
    expect(hides()).toBe(0)
    expect(covered()).not.toBeInTheDocument()
    const sent = vi.mocked(browser.bridge.mount).mock.calls.length
    await frames(4)
    // A still bar costs nothing: no placement is sent again.
    expect(vi.mocked(browser.bridge.mount).mock.calls).toHaveLength(sent)

    // Dragged so its edge reaches a pixel into the page, with no DOM change: the page steps aside on a following frame.
    bar = DOMRect.fromRect({ x: 840.8, y: 632, width: 360, height: 68 })
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: null }))
    expect(covered()).toBeInTheDocument()
    bar = DOMRect.fromRect({ x: 600, y: 700, width: 360, height: 68 })
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: shownAt }))
    expect(covered()).not.toBeInTheDocument()

    // Expanded, the editor covers the page wherever it sits.
    act(() => editor.removeAttribute('data-minimized'))
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: null }))
    act(() => editor.setAttribute('data-minimized', 'true'))
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: shownAt }))

    // Any other dialog still sends the page aside while the bar is clear of it.
    const dialog = document.body.appendChild(document.createElement('div'))
    dialog.setAttribute('role', 'dialog')
    vi.spyOn(dialog, 'getClientRects').mockReturnValue([DOMRect.fromRect({ width: 10, height: 10 })] as unknown as DOMRectList)
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: null }))
    act(() => dialog.remove())
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: shownAt }))

    act(() => editor.remove())
    await frames()
    expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: shownAt })
    expect(browser.bridge.close).not.toHaveBeenCalled()
  })
})

describe('web links in a thread', () => {
  function transcript(browser: ReturnType<typeof fakeBrowser>, store: ToolsPanelStore, focused = true) {
    render(<ThreadWebLinks threadId="visual-gate" threadTitle="Visual gate flake" bridge={browser.bridge} store={store} focused={focused}>
      <MessageContent text="See [the docs](https://example.com/docs) or [mail us](mailto:team@example.com)." />
    </ThreadWebLinks>)
  }

  it('lets the setting decide a click, and opens an embedded page in the tools panel for the link’s thread', async () => {
    const browser = fakeBrowser()
    const store = new ToolsPanelStore()
    transcript(browser, store)
    await userEvent.click(screen.getByRole('link', { name: 'the docs' }))
    await waitFor(() => expect(browser.bridge.openLink).toHaveBeenCalledWith({ url: 'https://example.com/docs', target }))
    await waitFor(() => expect(store.getSnapshot()).toMatchObject({ open: true, surface: 'browser' }))
    expect(store.browser.thread('visual-gate')?.activePageId).toBe(PAGE_2)

    store.setOpen(false)
    store.pin('grok-previews')
    await userEvent.click(screen.getByRole('link', { name: 'the docs' }))
    expect(await screen.findByText('Opened in Visual gate flake’s browser, and Tools is pinned to another thread. Unpin it to see the page.')).toBeInTheDocument()
    expect(store.getSnapshot()).toMatchObject({ open: false, pinnedThreadId: 'grok-previews' })
  })

  describe('in a thread on a paired host', () => {
    afterEach(() => { vi.unstubAllGlobals() })

    /** This computer's real bridge: `browser` refuses another host's thread by throwing before it returns a promise. */
    function pairedHostBridge(openExternalLink: (url: string) => Promise<{ ok: boolean }>) {
      const browser = fakeBrowser()
      const refused = vi.fn((request: unknown) => { void request; throw new Error('This action belongs to another host. Select that host before trying again.') })
      const bridge: BrowserBridge = { ...browser.bridge, list: refused as unknown as BrowserBridge['list'], create: refused as unknown as BrowserBridge['create'] }
      vi.stubGlobal('sotto', { openExternalLink, browser: bridge })
      return { bridge, browser }
    }
    const transcript = (url: string): void => {
      render(<ThreadWebLinks threadId="host:62c79358-687d-4274-a876-1a0d79e1c195:thread" threadTitle="Lonely Robot" onPairedHost store={new ToolsPanelStore()}>
        <MessageContent text={`See [the page](${url}).`} />
      </ThreadWebLinks>)
    }

    it.each(['https://forge.tail5728ca.ts.net/lonely-robot/', 'https://example.com/docs'])('opens %s in the system browser, says nothing, and never asks this computer’s browser', async url => {
      const openExternalLink = vi.fn(async () => ({ ok: true }))
      const { bridge } = pairedHostBridge(openExternalLink)
      transcript(url)
      await userEvent.click(screen.getByRole('link', { name: 'the page' }))
      await waitFor(() => expect(openExternalLink).toHaveBeenCalledWith(url))
      expect(bridge.list).not.toHaveBeenCalled()
      expect(bridge.openLink).not.toHaveBeenCalled()
      expect(screen.queryByText(/Could not open/u)).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Copy link' })).not.toBeInTheDocument()
    })

    it('does not offer Sotto’s browser, which that thread does not have', async () => {
      pairedHostBridge(vi.fn(async () => ({ ok: true })))
      transcript('https://example.com/docs')
      fireEvent.contextMenu(screen.getByRole('link', { name: 'the page' }))
      expect(await screen.findByRole('menuitem', { name: 'Open in system browser' })).toBeInTheDocument()
      expect(screen.queryByRole('menuitem', { name: 'Open in Sotto browser' })).not.toBeInTheDocument()
    })

    it('still offers Copy link when the system browser really cannot open it', async () => {
      pairedHostBridge(vi.fn(async () => ({ ok: false })))
      transcript('https://forge.tail5728ca.ts.net/lonely-robot/')
      await userEvent.click(screen.getByRole('link', { name: 'the page' }))
      expect(await screen.findByText('Could not open forge.tail5728ca.ts.net.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument()
    })
  })

  it('adopts the page but never opens Tools when the click came from a pane that is not focused (#331)', async () => {
    const browser = fakeBrowser()
    const store = new ToolsPanelStore()
    transcript(browser, store, false)
    await userEvent.click(screen.getByRole('link', { name: 'the docs' }))
    await waitFor(() => expect(browser.bridge.openLink).toHaveBeenCalledWith({ url: 'https://example.com/docs', target }))
    expect(await screen.findByText('Opened in Visual gate flake’s browser. Open Tools > Browser in that thread to see it.')).toBeInTheDocument()
    expect(store.getSnapshot()).toMatchObject({ open: false })
    expect(store.browser.thread('visual-gate')?.activePageId).toBe(PAGE_2)
  })

  it('offers a per-link choice from the keyboard and returns focus to the link', async () => {
    const browser = fakeBrowser()
    const openExternalLink = vi.fn(async () => ({ ok: true }))
    Object.defineProperty(window, 'sotto', { configurable: true, value: { openExternalLink } })
    try {
      transcript(browser, new ToolsPanelStore())
      const link = screen.getByRole('link', { name: 'the docs' })
      link.focus()
      fireEvent.keyDown(link, { key: 'F10', shiftKey: true })
      const menu = screen.getByRole('menu', { name: 'Link: example.com' })
      expect(within(menu).getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Open in Sotto browser', 'Open in system browser', 'Copy link'])
      expect(within(menu).getByRole('menuitem', { name: 'Open in Sotto browser' })).toHaveFocus()
      await userEvent.keyboard('{Escape}')
      expect(screen.queryByRole('menu')).toBeNull()
      expect(link).toHaveFocus()

      fireEvent.contextMenu(link, { clientX: 40, clientY: 60 })
      await userEvent.keyboard('{ArrowDown}{Enter}')
      await waitFor(() => expect(browser.bridge.openLink).toHaveBeenCalledWith({ url: 'https://example.com/docs', destination: 'external', target }))
      expect(link).toHaveFocus()

      const mail = screen.getByRole('link', { name: 'mail us' })
      fireEvent.contextMenu(mail, { clientX: 40, clientY: 60 })
      expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Open in mail app', 'Copy address'])
      await userEvent.keyboard('{Enter}')
      await waitFor(() => expect(openExternalLink).toHaveBeenCalledWith('mailto:team@example.com'))
    } finally {
      Reflect.deleteProperty(window, 'sotto')
    }
  })
})

describe('browser placement admission', () => {
  it('keeps one placement pending and sends only the latest queued rectangle', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    const store = new BrowserStore()
    store.adopt(page(PAGE_1))
    let finish!: (result: ToolsResult<void>) => void
    vi.mocked(browser.bridge.mount).mockImplementationOnce(() => { const pending = deferred<ToolsResult<void>>(); finish = pending.resolve; return pending.promise })
    store.mount(browser.bridge, workspace.threadId, PAGE_1, shownAt)
    store.mount(browser.bridge, workspace.threadId, PAGE_1, { ...shownAt, x: 900 })
    store.mount(browser.bridge, workspace.threadId, PAGE_1, { ...shownAt, x: 800 })
    expect(browser.bridge.mount).toHaveBeenCalledTimes(1)
    await act(async () => { finish(ok(undefined)) })
    expect(browser.bridge.mount).toHaveBeenCalledTimes(2)
    expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: { ...shownAt, x: 800 } })
  })

  it('supersedes queued bounds when the newest rectangle returns to the pending rectangle', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    const store = new BrowserStore()
    store.adopt(page(PAGE_1))
    let finish!: (result: ToolsResult<void>) => void
    vi.mocked(browser.bridge.mount).mockImplementationOnce(() => { const pending = deferred<ToolsResult<void>>(); finish = pending.resolve; return pending.promise })
    store.mount(browser.bridge, workspace.threadId, PAGE_1, shownAt)
    store.mount(browser.bridge, workspace.threadId, PAGE_1, { ...shownAt, x: 900 })
    store.mount(browser.bridge, workspace.threadId, PAGE_1, shownAt)
    expect(browser.bridge.mount).toHaveBeenCalledTimes(1)
    await act(async () => { finish(ok(undefined)) })
    expect(browser.bridge.mount).not.toHaveBeenCalledWith({ ...target, pageId: PAGE_1, bounds: { ...shownAt, x: 900 } })
    expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: shownAt })
  })

  it('does not let an old hide cancel the newer page queued behind a pending placement', async () => {
    const browser = fakeBrowser([page(PAGE_1), page(PAGE_2)])
    const store = new BrowserStore()
    store.adopt(page(PAGE_1))
    store.adopt(page(PAGE_2))
    let finish!: (result: ToolsResult<void>) => void
    vi.mocked(browser.bridge.mount).mockImplementationOnce(() => { const pending = deferred<ToolsResult<void>>(); finish = pending.resolve; return pending.promise })
    store.mount(browser.bridge, workspace.threadId, PAGE_1, shownAt)
    store.mount(browser.bridge, workspace.threadId, PAGE_1, null)
    store.mount(browser.bridge, workspace.threadId, PAGE_2, shownAt)
    store.mount(browser.bridge, workspace.threadId, PAGE_1, null)
    expect(browser.bridge.mount).toHaveBeenCalledTimes(2)
    await act(async () => { finish(ok(undefined)) })
    expect(browser.bridge.mount).toHaveBeenCalledTimes(3)
    expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_2, bounds: shownAt })
    expect(store.thread(workspace.threadId)?.placementProblem).toBeNull()
  })
  it('invalidates the pending old page when the queued new page closes before validation finishes', async () => {
    const browser = fakeBrowser([page(PAGE_1), page(PAGE_2)])
    const store = new BrowserStore()
    store.adopt(page(PAGE_1))
    store.adopt(page(PAGE_2))
    let finish!: () => void
    let desired: string | null = null
    let mounted: string | null = null
    // Match main's admission rule: a hide invalidates that page before directory validation completes.
    vi.mocked(browser.bridge.mount).mockImplementation(async ({ pageId, bounds }) => {
      if (bounds === null) {
        if (desired === pageId) desired = null
        if (mounted === pageId) mounted = null
        return ok(undefined)
      }
      desired = pageId
      await (() => { const pending = deferred<void>(); finish = pending.resolve; return pending.promise })()
      if (desired === pageId) mounted = pageId
      return ok(undefined)
    })
    store.mount(browser.bridge, workspace.threadId, PAGE_1, shownAt)
    store.mount(browser.bridge, workspace.threadId, PAGE_2, shownAt)
    store.mount(browser.bridge, workspace.threadId, PAGE_2, null)
    await act(async () => { finish() })
    expect(mounted).toBeNull()
    expect(browser.bridge.mount).toHaveBeenCalledTimes(3)
    expect(browser.bridge.mount).toHaveBeenNthCalledWith(2, { ...target, pageId: PAGE_1, bounds: null })
    expect(browser.bridge.mount).toHaveBeenNthCalledWith(3, { ...target, pageId: PAGE_2, bounds: null })
  })
  it('hides immediately and does not replay a queued placement after the panel closes', async () => {
    const browser = fakeBrowser([page(PAGE_1)])
    const store = new BrowserStore()
    store.adopt(page(PAGE_1))
    let finish!: (result: ToolsResult<void>) => void
    vi.mocked(browser.bridge.mount).mockImplementationOnce(() => { const pending = deferred<ToolsResult<void>>(); finish = pending.resolve; return pending.promise })
    store.mount(browser.bridge, workspace.threadId, PAGE_1, shownAt)
    store.mount(browser.bridge, workspace.threadId, PAGE_1, { ...shownAt, x: 900 })
    store.mount(browser.bridge, workspace.threadId, PAGE_1, null)
    expect(browser.bridge.mount).toHaveBeenCalledTimes(2)
    expect(browser.bridge.mount).toHaveBeenLastCalledWith({ ...target, pageId: PAGE_1, bounds: null })
    await act(async () => { finish(ok(undefined)) })
    expect(browser.bridge.mount).toHaveBeenCalledTimes(2)
  })
})

describe('the test iPhone’s own mount slot (ADR-0045)', () => {
  it('keeps a pane page and a phone page mounted at once: hiding one never hides the other', async () => {
    const pane = page(PAGE_1)
    const phone = page(PAGE_2, { device: 'iphone' })
    const browser = fakeBrowser([pane, phone])
    const store = new BrowserStore()
    store.adopt(pane); store.adopt(phone)
    store.mount(browser.bridge, workspace.threadId, pane.id, shownAt)
    store.mount(browser.bridge, workspace.threadId, phone.id, { ...shownAt, x: 50 })
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenCalledWith({ ...target, pageId: phone.id, bounds: { ...shownAt, x: 50 } }))
    expect(browser.bridge.mount).toHaveBeenCalledWith({ ...target, pageId: pane.id, bounds: shownAt })
    vi.mocked(browser.bridge.mount).mockClear()
    store.mount(browser.bridge, workspace.threadId, pane.id, null)
    await waitFor(() => expect(browser.bridge.mount).toHaveBeenCalledWith({ ...target, pageId: pane.id, bounds: null }))
    expect(browser.bridge.mount).not.toHaveBeenCalledWith(expect.objectContaining({ pageId: phone.id }))
  })

  it('closing a page, by request or by main’s own event, forgets only that page’s slot', async () => {
    const pane = page(PAGE_1)
    const phone = page(PAGE_2, { device: 'iphone' })
    const browser = fakeBrowser([pane, phone])
    const store = new BrowserStore()
    store.adopt(pane); store.adopt(phone)
    store.mount(browser.bridge, workspace.threadId, pane.id, shownAt)
    store.mount(browser.bridge, workspace.threadId, phone.id, shownAt)
    await waitFor(() => expect(vi.mocked(browser.bridge.mount).mock.calls.filter(([request]) => request.bounds !== null)).toHaveLength(2))
    await store.close(browser.bridge, workspace.threadId, pane.id)
    expect(browser.bridge.close).toHaveBeenCalledWith({ ...target, pageId: pane.id })
    vi.mocked(browser.bridge.mount).mockClear()
    // The same rectangle for the phone's own slot is still a no-op: closing the pane page never touched it.
    store.mount(browser.bridge, workspace.threadId, phone.id, shownAt)
    expect(browser.bridge.mount).not.toHaveBeenCalled()

    // Main's own 'closed' event (the page closed itself, not through a request here) follows the same rule.
    const another = page(PAGE_1, { title: 'Second pane page' })
    store.adopt(another)
    store.mount(browser.bridge, workspace.threadId, another.id, shownAt)
    await waitFor(() => expect(vi.mocked(browser.bridge.mount).mock.calls.some(([request]) => request.pageId === another.id && request.bounds !== null)).toBe(true))
    vi.mocked(browser.bridge.mount).mockClear()
    act(() => browser.emit({ type: 'closed', threadId: workspace.threadId, workspaceId: workspace.workspaceId, pageId: another.id }))
    store.mount(browser.bridge, workspace.threadId, phone.id, shownAt)
    expect(browser.bridge.mount).not.toHaveBeenCalled()
  })

  it('never lists the test iPhone in Tools > Browser’s tabs, and never makes it the active page', async () => {
    const pane = page(PAGE_1)
    const phone = page(PAGE_2, { device: 'iphone' })
    const browser = fakeBrowser([pane, phone])
    const { store } = setup(browser)
    const pages = await within(panel()).findByRole('tablist', { name: 'Pages' })
    await within(pages).findByRole('tab', { name: 'Vite App' })
    expect(within(pages).getAllByRole('tab')).toHaveLength(1)
    expect(within(pages).queryByRole('tab', { name: phone.url })).not.toBeInTheDocument()
    expect(store.browser.thread('visual-gate')?.activePageId).toBe(pane.id)
  })
})

describe('browser notices in the interface language (ADR-0123)', () => {
  it('keeps a failed action as words, so a change of language reaches a notice already shown, and main’s own text stays as written', async () => {
    const browser = fakeBrowser()
    const store = new BrowserStore()
    await store.activate(browser.bridge, workspace.threadId)
    vi.mocked(browser.bridge.create).mockRejectedValueOnce(new Error('gone'))
    await store.create(browser.bridge, workspace.threadId, 'http://localhost:5173/')
    const notice = () => shownNotice(store.thread(workspace.threadId)?.notice)
    expect(notice()).toBe('Could not open the page. Sotto did not answer.')
    const german = { 'Could not open the page.': 'Die Seite konnte nicht geöffnet werden.', 'Sotto did not answer.': 'Sotto hat nicht geantwortet.' }
    i18n.loadAndActivate({ locale: 'de', messages: Object.fromEntries(Object.entries(german).map(([english, words]) => [generateMessageId(english), words])) })
    try {
      expect(notice()).toBe('Die Seite konnte nicht geöffnet werden. Sotto hat nicht geantwortet.')
      vi.mocked(browser.bridge.create).mockResolvedValueOnce({ ok: false, error: { code: 'unavailable', message: 'The page closed.' } })
      await store.create(browser.bridge, workspace.threadId, 'http://localhost:5173/')
      expect(notice()).toBe('Die Seite konnte nicht geöffnet werden. The page closed.')
    } finally {
      act(() => i18n.activate('en'))
    }
    expect(notice()).toBe('Could not open the page. The page closed.')
  })
})
