// @vitest-environment jsdom
import { terminalBridgeFixture, terminalSession, fakeTerminalViews } from '../../../fixtures/renderer/terminalBridge'
import React from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalSession } from '../../../../src/shared/terminal'
import type { ToolsResult } from '../../../../src/shared/tools'
import { PaneTerminalDrawer } from '../../../../src/renderer/src/tools/PaneTerminalDrawer'
import { PaneTerminalToggle } from '../../../../src/renderer/src/tools/PaneTerminalToggle'
import { PaneTerminalChromeStore } from '../../../../src/renderer/src/tools/paneTerminalStore'
import { setDrawerShortcut } from '../../../../src/renderer/src/tools/paneTerminalShortcut'
import { TerminalStore } from '../../../../src/renderer/src/tools/terminalStore'

const workspace = { threadId: 'thread-a', projectId: 'workshop', workingDirectory: 'D:\\work\\workshop', workspaceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }
const ID_1 = '11111111-1111-4111-8111-111111111111'
const ID_2 = '22222222-2222-4222-8222-222222222222'
const session = (id: string, patch: Partial<TerminalSession> = {}): TerminalSession =>
  terminalSession(id, workspace, { place: 'drawer', ...patch })
const ok = <T,>(value: T): ToolsResult<T> => ({ ok: true, value })

function fakeTerminal(initial: TerminalSession[] = []) {
  const published: ReturnType<typeof terminalBridgeFixture> = terminalBridgeFixture({ workspace, sessions: initial, commands: {
    list: vi.fn(async ({ threadId }) => ok({ workspace, sessions: published.sessions().filter(item => item.workspace.threadId === threadId), capacity: { count: published.sessions().length, version: 0 } })),
    create: vi.fn(async ({ threadId }) => {
      const created = session(threadId === workspace.threadId ? ID_1 : ID_2, { workspace: { ...workspace, threadId } })
      published.setSessions([...published.sessions(), created])
      return ok({ session: created, output: 'PS D:\\work\\workshop> ', sequence: 1 })
    }),
    reopen: vi.fn(async ({ sessionId }) => ok({ session: published.sessions().find(item => item.id === sessionId)!, output: '', sequence: 0 })),
  } })
  return { ...published, emit: published.publish }
}

function fakeViews() {
  return fakeTerminalViews({ fit: { cols: 80, rows: 24 }, className: '' })
}

const thread = { id: 'thread-a', nativeSessionStarted: true as const, workingDirectory: 'D:\\work\\workshop', worktree: { status: 'ready' as const, mode: 'shared' as const, branch: 'feature/drawer', path: 'D:\\work\\workshop', repositoryRoot: 'D:\\work', dirty: false } }

type DrawerThread = Omit<typeof thread, 'worktree'> & { worktree: Omit<typeof thread.worktree, 'mode'> & { mode: 'shared' | 'independent' } }

function setup(terminal: ReturnType<typeof fakeTerminal>, drawerThread: DrawerThread = thread, projectPath = 'D:\\work\\workshop', machine?: string) {
  const chromeStore = new PaneTerminalChromeStore(null)
  const store = new TerminalStore('drawer')
  const { views, factory } = fakeViews()
  render(<div className="thread-pane" id="thread-pane-thread-a" data-thread-id="thread-a">
    <PaneTerminalToggle threadId="thread-a" store={chromeStore} />
    <div className="thread-workspace__compose"><textarea aria-label="Prompt" /></div>
    <PaneTerminalDrawer threadId="thread-a" thread={drawerThread} project={{ path: projectPath }} machine={machine} bridge={terminal.bridge} viewFactory={factory} store={store} chromeStore={chromeStore} />
  </div>)
  return { chromeStore, store, views }
}

afterEach(() => { cleanup() })
beforeEach(() => { vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} }) })
afterEach(() => { vi.unstubAllGlobals() })

describe('the pane terminal drawer', () => {
  it('temporarily raises a short drawer minimum for search and restores its saved height on close', async () => {
    const terminal = fakeTerminal([session(ID_1)])
    const { chromeStore, views } = setup(terminal)
    act(() => { chromeStore.setHeight('thread-a', 120); chromeStore.setOpen('thread-a', true) })
    await waitFor(() => expect(views).toHaveLength(1))
    const divider = screen.getByRole('separator', { name: 'Resize terminal' })
    expect(divider).toHaveAttribute('aria-valuenow', '120')
    act(() => views[0]!.handlers.onSearchVisibilityChange!(true))
    expect(divider).toHaveAttribute('aria-valuemin', '184')
    expect(divider).toHaveAttribute('aria-valuenow', '184')
    act(() => views[0]!.handlers.onSearchVisibilityChange!(false))
    expect(divider).toHaveAttribute('aria-valuenow', '120')
  })
  it('says on its bar which machine a paired host\'s shell is on, and nothing for a shell here (ADR-0183)', async () => {
    const terminal = fakeTerminal()
    const { chromeStore } = setup(terminal, thread, 'D:\\work\\workshop', 'forge')
    act(() => chromeStore.setOpen('thread-a', true))
    const machine = await screen.findByText('on forge')
    expect(machine.closest('.terminal-machine')).toHaveAttribute('title', 'This shell runs on forge')
    cleanup()
    const here = setup(fakeTerminal())
    act(() => here.chromeStore.setOpen('thread-a', true))
    await screen.findByRole('button', { name: 'Hide terminal drawer' })
    expect(screen.queryByText(/^on /u)).toBeNull()
  })
  it('says a connection ended when ssh exits 255, and treats a shell\'s own exit as any other (ADR-0183)', async () => {
    const lost = session(ID_1, { workspace, status: 'exited', exitCode: 255 })
    const { chromeStore } = setup(fakeTerminal([lost]), thread, 'D:\\work\\workshop', 'forge')
    act(() => chromeStore.setOpen('thread-a', true))
    expect(await screen.findByText('The connection to forge ended.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeVisible()
    cleanup()
    const own = setup(fakeTerminal([session(ID_1, { workspace, status: 'exited', exitCode: 7 })]), thread, 'D:\\work\\workshop', 'forge')
    act(() => own.chromeStore.setOpen('thread-a', true))
    expect(await screen.findByText('Exited with code 7.')).toBeVisible()
    cleanup()
    // On this computer 255 is just a shell's exit code.
    const local = setup(fakeTerminal([lost]))
    act(() => local.chromeStore.setOpen('thread-a', true))
    expect(await screen.findByText('Exited with code 255.')).toBeVisible()
  })
  it('toggles open and starts a shell on its own, with no empty "Start terminal" step', async () => {
    const terminal = fakeTerminal()
    setup(terminal)
    const toggle = screen.getByRole('button', { name: 'Terminal drawer' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    await userEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    // A pressed button keeps its name; its title says what a press does now, with its keys.
    expect(toggle).toHaveAccessibleName('Terminal drawer')
    expect(toggle).toHaveAttribute('title', 'Hide terminal drawer (Ctrl+J)')
    expect(toggle).toHaveAttribute('aria-keyshortcuts', 'Control+J')
    await waitFor(() => expect(terminal.bridge.create).toHaveBeenCalledWith({ threadId: 'thread-a', workspaceId: workspace.workspaceId, place: 'drawer' }))
    expect(await screen.findByRole('tab', { name: 'PowerShell', selected: true })).toBeInTheDocument()
    expect(screen.queryByText('No terminal is open for this thread.')).toBeNull()
  })

  it('starts a shell as wide as the drawer can show, so its first prompt is not cut off in a narrow pane', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400)
    try {
      const terminal = fakeTerminal()
      setup(terminal)
      await userEvent.click(screen.getByRole('button', { name: 'Terminal drawer' }))
      await waitFor(() => expect(terminal.bridge.create).toHaveBeenCalledWith(expect.objectContaining({ place: 'drawer', cols: 45, rows: 5 })))
    } finally {
      width.mockRestore()
    }
  })

  it('shows a shared-folder thread’s branch and keeps the shell running when Hide is pressed', async () => {
    const terminal = fakeTerminal([session(ID_1)])
    setup(terminal)
    await userEvent.click(screen.getByRole('button', { name: 'Terminal drawer' }))
    await screen.findByRole('tab', { name: 'PowerShell', selected: true })
    expect(screen.getByText('feature/drawer')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Hide terminal drawer' }))
    expect(screen.queryByRole('tab', { name: 'PowerShell' })).toBeNull()
    expect(terminal.bridge.close).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Terminal drawer' })).toHaveAttribute('aria-pressed', 'false')
    // The pressed button left the page with the drawer; focus goes back to the composer.
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Prompt' })).toHaveFocus())
  })

  it('leaves out a worktree thread’s branch, because its shells start in the project folder', async () => {
    const terminal = fakeTerminal([session(ID_1)])
    setup(terminal, { ...thread, worktree: { ...thread.worktree, mode: 'independent' } })
    await userEvent.click(screen.getByRole('button', { name: 'Terminal drawer' }))
    await screen.findByRole('tab', { name: 'PowerShell', selected: true })
    expect(screen.queryByText('feature/drawer')).toBeNull()
  })

  it('leaves out the branch of a shared thread in another checkout than the project folder', async () => {
    const terminal = fakeTerminal([session(ID_1)])
    setup(terminal, { ...thread, workingDirectory: 'D:\\elsewhere\\workshop', worktree: { ...thread.worktree, path: 'D:\\elsewhere\\workshop', repositoryRoot: 'D:\\elsewhere' } })
    await userEvent.click(screen.getByRole('button', { name: 'Terminal drawer' }))
    await screen.findByRole('tab', { name: 'PowerShell', selected: true })
    expect(screen.queryByText('feature/drawer')).toBeNull()
  })

  it('gives a drawer’s terminal the chord to pass to the page', async () => {
    const terminal = fakeTerminal([session(ID_1)])
    const { views } = setup(terminal)
    await userEvent.click(screen.getByRole('button', { name: 'Terminal drawer' }))
    await screen.findByRole('tab', { name: 'PowerShell', selected: true })
    await waitFor(() => expect(views).toHaveLength(1))
    const handlers = views[0]!.handlers
    const key = (patch: Partial<KeyboardEvent>) => ({ key: 'j', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, ...patch }) as KeyboardEvent
    expect(handlers.isPageShortcut?.(key({}))).toBe(true)
    expect(handlers.isPageShortcut?.(key({ key: 'k' }))).toBe(false)
  })

  it('lets a terminal kept from an earlier drawer follow the shortcut in force now, not the one it was made under', async () => {
    const terminal = fakeTerminal([session(ID_1)])
    const chromeStore = new PaneTerminalChromeStore(null)
    const store = new TerminalStore('drawer')
    const { views, factory } = fakeViews()
    const drawer = () => <div className="thread-pane" id="thread-pane-thread-a" data-thread-id="thread-a">
      <PaneTerminalDrawer threadId="thread-a" thread={thread} project={undefined} bridge={terminal.bridge} viewFactory={factory} store={store} chromeStore={chromeStore} />
    </div>
    const first = render(drawer())
    act(() => chromeStore.setOpen('thread-a', true))
    await screen.findByRole('tab', { name: 'PowerShell', selected: true })
    await waitFor(() => expect(views).toHaveLength(1))
    const keepsItsView = views[0]!.handlers
    const ctrlJ = { key: 'j', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false } as KeyboardEvent
    // Dictation owned Ctrl+J while that drawer was on screen, so it went to the shell.
    act(() => setDrawerShortcut(null))
    expect(keepsItsView.isPageShortcut?.(ctrlJ)).toBe(false)
    // Leaving for Settings unmounts the drawer; the store keeps the terminal's view for when it comes back.
    first.unmount()
    render(drawer())
    await screen.findByRole('tab', { name: 'PowerShell', selected: true })
    expect(views).toHaveLength(1)
    // Back with dictation moved off Ctrl+J: the kept terminal hands the chord to the page again.
    expect(keepsItsView.isPageShortcut?.(ctrlJ)).toBe(true)
  })

  it('keeps each pane of a split to its own drawer and its own shells', async () => {
    const terminal = fakeTerminal()
    const chromeStore = new PaneTerminalChromeStore(null)
    const store = new TerminalStore('drawer')
    const { factory } = fakeViews()
    const other = { ...thread, id: 'thread-b' }
    render(<>
      {[thread, other].map(item => <section key={item.id} className="thread-pane" id={`thread-pane-${item.id}`} data-thread-id={item.id} aria-label={item.id}>
        <PaneTerminalToggle threadId={item.id} store={chromeStore} />
        <PaneTerminalDrawer threadId={item.id} thread={item} project={undefined} bridge={terminal.bridge} viewFactory={factory} store={store} chromeStore={chromeStore} />
      </section>)}
    </>)
    const [first, second] = screen.getAllByRole('button', { name: 'Terminal drawer' }) as [HTMLElement, HTMLElement]
    await userEvent.click(second)
    await waitFor(() => expect(terminal.bridge.create).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'thread-b', place: 'drawer' })))
    expect(first).toHaveAttribute('aria-pressed', 'false')
    expect(within(screen.getByRole('region', { name: 'thread-a' })).queryByRole('tablist')).toBeNull()
    await userEvent.click(first)
    await waitFor(() => expect(terminal.bridge.create).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'thread-a', place: 'drawer' })))
    expect(second).toHaveAttribute('aria-pressed', 'true')
    expect(document.querySelectorAll('.pane-terminal')).toHaveLength(2)
  })

  it('hides the drawer once its last shell is closed', async () => {
    const terminal = fakeTerminal([session(ID_1)])
    setup(terminal)
    await userEvent.click(screen.getByRole('button', { name: 'Terminal drawer' }))
    const tab = await screen.findByRole('tab', { name: 'PowerShell', selected: true })
    await userEvent.click(within(tab.parentElement!).getByRole('button', { name: 'Close PowerShell' }))
    await userEvent.click(screen.getByRole('button', { name: 'End terminal' }))
    await waitFor(() => expect(terminal.bridge.close).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Terminal drawer' })).toHaveAttribute('aria-pressed', 'false'))
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Prompt' })).toHaveFocus())
  })

  it('resizes with the keyboard: arrows step, Home and End reach the bounds, double-click resets to a third', async () => {
    const terminal = fakeTerminal([session(ID_1)])
    setup(terminal)
    const pane = document.querySelector('.thread-pane') as HTMLElement
    Object.defineProperty(pane, 'clientHeight', { value: 600, configurable: true })
    await userEvent.click(screen.getByRole('button', { name: 'Terminal drawer' }))
    await screen.findByRole('tab', { name: 'PowerShell', selected: true })
    const divider = screen.getByRole('separator', { name: 'Resize terminal' })
    await waitFor(() => expect(divider).toHaveAttribute('aria-valuenow', '200'))
    divider.focus()
    await userEvent.keyboard('{ArrowUp}')
    expect(divider).toHaveAttribute('aria-valuenow', '224')
    await userEvent.keyboard('{ArrowDown}{ArrowDown}')
    expect(divider).toHaveAttribute('aria-valuenow', '176')
    await userEvent.keyboard('{Home}')
    expect(divider).toHaveAttribute('aria-valuenow', '120')
    await userEvent.keyboard('{End}')
    expect(divider).toHaveAttribute('aria-valuenow', '280')
    act(() => { divider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(divider).toHaveAttribute('aria-valuenow', '200')
  })

  it('focuses the terminal once it opens and a request was made for it, as the keyboard shortcut asks', async () => {
    const terminal = fakeTerminal([session(ID_1)])
    const chromeStore = new PaneTerminalChromeStore(null)
    const store = new TerminalStore('drawer')
    const { views, factory } = fakeViews()
    chromeStore.requestFocus('thread-a')
    render(<div className="thread-pane">
      <PaneTerminalDrawer threadId="thread-a" thread={thread} project={undefined} bridge={terminal.bridge} viewFactory={factory} store={store} chromeStore={chromeStore} />
    </div>)
    act(() => chromeStore.setOpen('thread-a', true))
    await screen.findByRole('tab', { name: 'PowerShell', selected: true })
    await waitFor(() => expect(views[0]?.focused).toBe(1))
  })
})
