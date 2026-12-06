// @vitest-environment jsdom
import { setPromptText, promptText } from './helpers/promptEditor'
import { deferred } from '../../fixtures/deferred'
import React from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentCommand, AgentState } from '../../../src/shared/agents'
import { E2E_THREADS_NOW } from '../../../src/shared/e2e'
import { useAgents } from '../../../src/renderer/src/agents/AgentContext'
import { ThreadsView, type ThreadToolsProps, type ThreadsViewProps } from '../../../src/renderer/src/agents/ThreadsView'
import { LAYOUT_STORAGE_KEY, MIN_PANE_HEIGHT, MIN_PANE_WIDTH, SINGLE_VIEW, SplitLayoutStore, THREAD_DRAG_TYPE } from '../../../src/renderer/src/agents/splitLayout'
import { threadPromptId } from '../../../src/renderer/src/agents/paneDom'
import { liveAgentState, threadsStateFixture } from '../../fixtures/renderer/liveAgentState'
import { openPaneMenu, paneMenuItems } from '../../fixtures/renderer/paneMenu'
import { useRegionCycle } from '../../../src/renderer/src/components/regionCycle'

vi.mock('../../../src/renderer/src/agents/AgentContext', () => ({ useAgents: vi.fn() }))

const NOW = E2E_THREADS_NOW
const WIDE = 1200

/** The window's F6, which the app mounts beside the page. */
function RegionKeys(): null {
  useRegionCycle({ settings: undefined, platform: 'win32' })
  return null
}

/** Manual threads only, with a controller that moves the selection when asked. */
function mount(options: { readonly width?: number; readonly height?: number; readonly store?: SplitLayoutStore; readonly tools?: (props: ThreadToolsProps) => React.ReactNode; readonly activeThreadId?: string; readonly slots?: Partial<ThreadsViewProps> } = {}) {
  const initial = threadsStateFixture()

  initial.activeThreadId = options.activeThreadId ?? 'grok-previews'
  const live = liveAgentState(initial)
  const held: { threadId: string; release: () => void }[] = []
  let holdSelection = false
  const command = vi.fn(async (request: AgentCommand): Promise<AgentState | null> => {
    if (request.type !== 'select-thread') return live.command(request)
    const apply = (): AgentState => {
      const thread = live.state.host.threads.find(item => item.id === request.threadId)!
      return live.publish({ activeThreadId: thread.id, activeProjectId: thread.projectId })
    }
    if (!holdSelection) return apply()
    const pending = deferred<AgentState | null>(); held.push({ threadId: request.threadId, release: () => pending.resolve(apply()) }); return pending.promise
  })
  vi.mocked(useAgents).mockImplementation(() => ({ ...live.useLive(), command }))
  const store = options.store ?? new SplitLayoutStore()
  const view = (width: number, height?: number) => <ThreadsView now={NOW} layoutStore={store} paneAreaWidth={width} paneAreaHeight={height} tools={options.tools} {...options.slots} />
  const rendered = render(view(options.width ?? WIDE, options.height))
  const pane = (title: string) => screen.getByRole('region', { name: title })
  const prompt = (title: string) => within(pane(title)).getByRole('textbox', { name: 'Prompt' })
  const selections = () => command.mock.calls.filter(([request]) => request.type === 'select-thread').map(([request]) => (request as { threadId: string }).threadId)
  return {
    live, command, store, pane, prompt, selections, held, rendered,
    hold: (value: boolean) => { holdSelection = value },
    resize: (width: number, height?: number) => rendered.rerender(view(width, height ?? options.height)),
  }
}

beforeEach(() => { vi.mocked(useAgents).mockReset() })
afterEach(() => { cleanup(); vi.useRealTimers() })

const sidebar = () => screen.getByRole('complementary', { name: 'Thread sidebar' })
/**
 * Presses a row of a pane's ··· menu (ADR-0163) as a person does: the press on the button focuses its pane, the menu
 * opens, and the row is pressed.
 */
async function pressRow(pane: HTMLElement, name: string): Promise<void> {
  const more = within(pane).getByRole('button', { name: 'More actions' })
  await act(async () => { fireEvent.pointerDown(more) })
  await act(async () => { more.focus(); fireEvent.click(more) })
  await act(async () => { fireEvent.click(within(pane).getByRole('menuitem', { name })) })
}
/** What a pane's ··· menu lists, read with the menu open and put away again. */
function menuRows(pane: HTMLElement): string[] {
  const menu = openPaneMenu(pane)
  const rows = paneMenuItems(menu)
  fireEvent.keyDown(menu, { key: 'Escape' })
  return rows
}
const openBesideButton = (title: string) => within(sidebar()).getByRole('button', { name: `Open ${title} beside` })

describe('split thread workspace', () => {
  it('opens a second thread beside the first, evenly, and gives the new pane the selection once', async () => {
    const view = mount()
    expect(screen.queryByRole('separator', { name: /^Resize (?!sidebar$)/ })).toBeNull()
    await act(async () => { fireEvent.click(openBesideButton('Streaming WAV stall')) })
    const panes = within(screen.getByRole('group', { name: 'Thread panes' })).getAllByRole('region')
    expect(panes.map(item => item.getAttribute('aria-label'))).toEqual(['Grok voice previews', 'Streaming WAV stall'])
    expect(screen.getByRole('separator', { name: 'Resize panes' })).toHaveAttribute('aria-valuenow', '50')
    expect(view.pane('Streaming WAV stall')).toHaveAttribute('data-focused')
    expect(view.pane('Grok voice previews')).not.toHaveAttribute('data-focused')
    expect(view.selections()).toEqual(['wav-stall'])
    expect(view.prompt('Grok voice previews').id).toBe(threadPromptId('grok-previews'))
    expect(view.prompt('Streaming WAV stall').id).toBe(threadPromptId('wav-stall'))
    // Only the focused thread is current in the sidebar; the other open pane is marked as on screen.
    expect(within(sidebar()).getByRole('button', { name: 'Streaming WAV stall' })).toHaveAttribute('aria-current', 'page')
    expect(within(sidebar()).getByRole('button', { name: 'Grok voice previews' }).closest('li')).toHaveAttribute('data-open')
    // It says so where its time was, with the two-pane mark, and describes itself that way (Zach's pick B, November 7).
    expect(within(sidebar()).getByRole('button', { name: 'Grok voice previews' })).toHaveAccessibleDescription(/Open in another pane/u)
    expect(within(sidebar()).getByRole('button', { name: 'Streaming WAV stall' })).not.toHaveAccessibleDescription(/Open in another pane/u)
  })

  it('keeps each pane\'s draft, send and pending message with its own thread, across projects', async () => {
    const view = mount()
    fireEvent.click(within(sidebar()).getByRole('button', { name: /^Settled/ }))
    await act(async () => { fireEvent.click(openBesideButton('Notes cleanup')) })
    expect(within(view.pane('Notes cleanup')).getByText('notes')).toBeInTheDocument()
    expect(within(view.pane('Grok voice previews')).getByText('workshop')).toBeInTheDocument()
    setPromptText(view.prompt('Grok voice previews'), 'Draft for the previews thread')
    setPromptText(view.prompt('Notes cleanup'), 'Send this to notes')
    const drafts = vi.mocked(useAgents).mock.results.at(-1)!.value.threadDrafts
    expect(drafts.draft('grok-previews').text).toBe('Draft for the previews thread')
    expect(drafts.draft('notes-cleanup').text).toBe('Send this to notes')
    await act(async () => { fireEvent.keyDown(view.prompt('Notes cleanup'), { key: 'Enter', code: 'Enter', keyCode: 13 }) })
    const sends = view.command.mock.calls.map(([request]) => request).filter(request => request.type === 'manual-send')
    expect(sends).toEqual([expect.objectContaining({ type: 'manual-send', threadId: 'notes-cleanup', text: 'Send this to notes' })])
    expect(within(view.pane('Notes cleanup')).getByLabelText('Pending message')).toHaveTextContent('Send this to notes')
    expect(within(view.pane('Grok voice previews')).queryByLabelText('Pending message')).toBeNull()
    expect(promptText(view.prompt('Grok voice previews'))).toBe('Draft for the previews thread')
    // Typing in the other pane never moved its text anywhere else.
    expect(drafts.draft('grok-previews').text).toBe('Draft for the previews thread')
  })

  it('closes only the view: no thread command, the thread stays in the sidebar and focus moves to the other pane', async () => {
    const view = mount()
    await act(async () => { fireEvent.click(openBesideButton('Streaming WAV stall')) })
    const before = view.command.mock.calls.length
    await act(async () => { fireEvent.click(within(view.pane('Streaming WAV stall')).getByRole('button', { name: 'Close Streaming WAV stall pane' })) })
    const after = view.command.mock.calls.slice(before).map(([request]) => request.type)
    expect(after).toEqual(['select-thread'])
    expect(view.selections().at(-1)).toBe('grok-previews')
    expect(screen.queryByRole('separator', { name: /^Resize (?!sidebar$)/ })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Streaming WAV stall' })).toBeNull()
    expect(within(sidebar()).getByRole('button', { name: 'Streaming WAV stall' })).toBeInTheDocument()
    expect(view.store.get()).toBe(SINGLE_VIEW)
    // Closing the unfocused pane sends nothing at all.
    await act(async () => { fireEvent.click(openBesideButton('Streaming WAV stall')) })
    await act(async () => { fireEvent.pointerDown(view.pane('Grok voice previews')); fireEvent.focus(view.prompt('Grok voice previews')) })
    const beforeUnfocused = view.command.mock.calls.length
    await act(async () => { fireEvent.click(within(view.pane('Streaming WAV stall')).getByRole('button', { name: 'Close Streaming WAV stall pane' })) })
    expect(view.command.mock.calls.slice(beforeUnfocused)).toEqual([])
  })

  it('moves only the focused pane when the selection changes elsewhere and never selects on a state echo', async () => {
    const view = mount()
    await act(async () => { fireEvent.click(openBesideButton('Streaming WAV stall')) })
    const selections = view.selections().length
    // Voice or attention selects another thread: the focused pane shows it, the other pane stays.
    await act(async () => { view.live.publish({ activeThreadId: 'benchmark', activeProjectId: 'workshop' }) })
    const titles = within(screen.getByRole('group', { name: 'Thread panes' })).getAllByRole('region').map(item => item.getAttribute('aria-label'))
    expect(titles).toEqual(['Grok voice previews', 'Benchmark rerun'])
    // Selecting the thread already in the other pane moves focus there instead of duplicating it.
    await act(async () => { view.live.publish({ activeThreadId: 'grok-previews' }) })
    expect(view.pane('Grok voice previews')).toHaveAttribute('data-focused')
    expect(view.pane('Benchmark rerun')).not.toHaveAttribute('data-focused')
    expect(view.selections()).toHaveLength(selections)
  })

  it('shows a focused pane at once and an older published state cannot pull focus back', async () => {
    const view = mount()
    await act(async () => { fireEvent.click(openBesideButton('Streaming WAV stall')) })
    view.hold(true)
    await act(async () => { fireEvent.pointerDown(within(view.pane('Grok voice previews')).getByRole('log')) })
    expect(view.pane('Grok voice previews')).toHaveAttribute('data-focused')
    await act(async () => { view.live.publish({ notice: 'unrelated echo' }) })
    expect(view.live.state.activeThreadId).toBe('wav-stall')
    expect(view.pane('Grok voice previews')).toHaveAttribute('data-focused')
    expect(view.pane('Streaming WAV stall')).not.toHaveAttribute('data-focused')
    await act(async () => { view.held[0]!.release() })
    expect(view.pane('Grok voice previews')).toHaveAttribute('data-focused')
    expect(view.selections()).toEqual(['wav-stall', 'grok-previews'])
  })

  it('resizes from the keyboard within usable widths and evens the split with Enter', async () => {
    const view = mount()
    await act(async () => { fireEvent.click(openBesideButton('Streaming WAV stall')) })
    const divider = screen.getByRole('separator', { name: 'Resize panes' })
    fireEvent.keyDown(divider, { key: 'ArrowRight' })
    expect(divider).toHaveAttribute('aria-valuenow', '55')
    fireEvent.keyDown(divider, { key: 'Home' })
    expect(divider).toHaveAttribute('aria-valuenow', divider.getAttribute('aria-valuemin'))
    expect(Number(divider.getAttribute('aria-valuemin'))).toBe(Math.round(MIN_PANE_WIDTH / (WIDE - 9) * 100))
    fireEvent.keyDown(divider, { key: 'Enter' })
    expect(divider).toHaveAttribute('aria-valuenow', '50')
    expect(view.selections()).toEqual(['wav-stall'])
  })

  it('shows one pane with tabs when narrow, keeps the hidden pane and its draft, and restores the same split when wide again', async () => {
    const view = mount()
    await act(async () => { fireEvent.click(openBesideButton('Streaming WAV stall')) })
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize panes' }), { key: 'ArrowRight' })
    setPromptText(view.prompt('Grok voice previews'), 'Kept while hidden')
    view.resize(700)
    expect(screen.queryByRole('separator', { name: /^Resize (?!sidebar$)/ })).toBeNull()
    const tabs = screen.getByRole('tablist', { name: 'Open panes' })
    expect(within(tabs).getAllByRole('tab').map(tab => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([['Grok voice previews', 'false'], ['Streaming WAV stall', 'true']])
    const hidden = document.getElementById('thread-pane-grok-previews')!
    expect(hidden).toHaveAttribute('inert')
    expect(promptText(within(hidden).getByRole('textbox', { name: 'Prompt', hidden: true }))).toBe('Kept while hidden')
    await act(async () => { fireEvent.keyDown(within(tabs).getByRole('tab', { name: 'Streaming WAV stall' }), { key: 'ArrowLeft' }) })
    expect(view.selections().at(-1)).toBe('grok-previews')
    expect(document.getElementById('thread-pane-wav-stall')).toHaveAttribute('inert')
    expect(document.getElementById('thread-pane-grok-previews')).not.toHaveAttribute('inert')
    view.resize(WIDE)
    expect(screen.queryByRole('tablist', { name: 'Open panes' })).toBeNull()
    expect(screen.getByRole('separator', { name: 'Resize panes' })).toHaveAttribute('aria-valuenow', '55')
    expect(promptText(view.prompt('Grok voice previews'))).toBe('Kept while hidden')
  })

  it('opens a dragged sidebar thread on the side it is dropped, and replaces a pane when dropped on it', async () => {
    const view = mount()
    const data = new Map<string, string>()
    const dataTransfer = { setData: (type: string, value: string) => data.set(type, value), getData: (type: string) => data.get(type) ?? '', get types() { return [...data.keys()] }, effectAllowed: 'all', dropEffect: 'none' }
    const row = within(sidebar()).getByRole('button', { name: 'Streaming WAV stall' })
    expect(row).toHaveAttribute('draggable', 'true')
    fireEvent.dragStart(row, { dataTransfer })
    expect(data.get(THREAD_DRAG_TYPE)).toBe('wav-stall')
    const left = screen.getByText('Open on the left').parentElement!
    fireEvent.dragOver(left, { dataTransfer })
    expect(left).toHaveAttribute('data-over')
    await act(async () => { fireEvent.drop(left, { dataTransfer }) })
    fireEvent.dragEnd(row, { dataTransfer })
    const titles = () => within(screen.getByRole('group', { name: 'Thread panes' })).getAllByRole('region').map(item => item.getAttribute('aria-label'))
    expect(titles()).toEqual(['Streaming WAV stall', 'Grok voice previews'])
    expect(screen.queryByText('Open on the left')).toBeNull()

    data.clear()
    fireEvent.dragStart(within(sidebar()).getByRole('button', { name: 'Footer links' }), { dataTransfer })
    const targets = screen.getAllByText('Show here')
    expect(targets).toHaveLength(2)
    await act(async () => { fireEvent.drop(targets[1]!.parentElement!, { dataTransfer }) })
    expect(titles()).toEqual(['Streaming WAV stall', 'Footer links'])
    expect(view.pane('Footer links')).toHaveAttribute('data-focused')
    expect(view.selections()).toEqual(['wav-stall', 'footer-links'])
  })

  it('opens beside with Ctrl+Enter from the sidebar, and F6 goes round the panes from the focused one and back', async () => {
    const view = mount()
    render(<RegionKeys />)
    const row = within(sidebar()).getByRole('button', { name: 'Streaming WAV stall' })
    row.focus()
    await act(async () => { fireEvent.keyDown(row, { key: 'Enter', ctrlKey: true }) })
    expect(view.selections()).toEqual(['wav-stall'])
    expect(view.pane('Streaming WAV stall')).toHaveAttribute('data-focused')
    // Like opening a row, the keyboard stays in the sidebar; F6 enters the focused pane at its transcript, then its
    // composer, then the other pane and its composer, and comes back to the row the list holds (ADR-0164).
    expect(row).toHaveFocus()
    const transcript = (title: string) => within(view.pane(title)).getByRole('log', { name: 'Thread transcript' })
    const press = async (shiftKey = false): Promise<void> => { await act(async () => { fireEvent.keyDown(document.activeElement ?? document.body, { key: 'F6', shiftKey }) }) }
    await press()
    expect(transcript('Streaming WAV stall')).toHaveFocus()
    await press()
    expect(view.prompt('Streaming WAV stall')).toHaveFocus()
    await press()
    expect(transcript('Grok voice previews')).toHaveFocus()
    expect(view.pane('Grok voice previews')).toHaveAttribute('data-focused')
    await press()
    expect(view.prompt('Grok voice previews')).toHaveFocus()
    await press()
    expect(row).toHaveFocus()
    // Shift+F6 from the sidebar reaches the focused pane's composer first.
    await press(true)
    expect(view.prompt('Grok voice previews')).toHaveFocus()
    expect(view.selections()).toEqual(['wav-stall', 'grok-previews'])
  })

  it('gives one shared tools slot the focused thread and keeps the arrangement when the page is left and reopened', async () => {
    const seen: (string | null)[] = []
    const store = new SplitLayoutStore()
    const view = mount({ store, tools: props => { seen.push(props.focusedThreadId); return <aside aria-label="Tools">{props.focusedThreadId}</aside> } })
    expect(screen.getAllByRole('complementary', { name: 'Tools' })).toHaveLength(1)
    expect(screen.getByRole('complementary', { name: 'Tools' })).toHaveTextContent('grok-previews')
    await act(async () => { fireEvent.click(openBesideButton('Streaming WAV stall')) })
    expect(screen.getByRole('complementary', { name: 'Tools' })).toHaveTextContent('wav-stall')
    view.rendered.unmount()
    render(<ThreadsView now={NOW} layoutStore={store} paneAreaWidth={WIDE} />)
    expect(within(screen.getByRole('group', { name: 'Thread panes' })).getAllByRole('region')).toHaveLength(2)
    expect(seen).toContain('wav-stall')
  })

  it('mounts per-pane slots on their own thread and reports the threads on screen without selecting', async () => {
    const reported: (readonly string[])[] = []
    const view = mount({ slots: {
      onPaneThreadsChange: ids => reported.push(ids),
      paneWorkingCopy: pane => <span data-testid="crumb">{pane.row.thread.id}</span>,
      paneNotice: pane => <button type="button" onClick={pane.focusPrompt}>Notice for {pane.row.thread.id}</button>,
      paneTools: true,
      paneTerminal: pane => pane.row.thread.id === 'wav-stall',
    } })
    expect(reported).toEqual([['grok-previews']])
    await act(async () => { fireEvent.click(openBesideButton('Streaming WAV stall')) })
    expect(reported.at(-1)).toEqual(['grok-previews', 'wav-stall'])
    for (const [title, id] of [['Grok voice previews', 'grok-previews'], ['Streaming WAV stall', 'wav-stall']] as const) {
      expect(within(view.pane(title)).getByTestId('crumb')).toHaveTextContent(id)
    }
    // Every pane carries the Tools symbol, so nothing in a header comes or goes with focus (ADR-0182).
    expect(within(view.pane('Streaming WAV stall')).getByRole('button', { name: 'Tools' })).toBeVisible()
    expect(within(view.pane('Grok voice previews')).getByRole('button', { name: 'Tools' })).toBeVisible()
    // A pane with a Terminal drawer says so in its header, where the drawer's keys look for it.
    expect(view.pane('Streaming WAV stall').querySelector('header')).toHaveAttribute('data-terminal-drawer')
    expect(view.pane('Grok voice previews').querySelector('header')).not.toHaveAttribute('data-terminal-drawer')
    fireEvent.click(within(view.pane('Grok voice previews')).getByRole('button', { name: 'Notice for grok-previews' }))
    expect(view.prompt('Grok voice previews')).toHaveFocus()
    // Narrow focus hides a pane but it is still on screen for this purpose; the list is unchanged and nothing is selected.
    const [count, selections] = [reported.length, view.selections()]
    view.resize(700)
    view.resize(WIDE)
    expect(reported).toHaveLength(count)
    expect(view.selections()).toEqual(selections)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close Grok voice previews pane' })) })
    expect(reported.at(-1)).toEqual(['wav-stall'])
    view.rendered.unmount()
    expect(reported.at(-1)).toEqual([])
    expect(view.command.mock.calls.filter(([request]) => request.type !== 'select-thread')).toEqual([])
  })
})

class MemoryStorage {
  readonly items = new Map<string, string>()
  getItem(key: string): string | null { return this.items.get(key) ?? null }
  setItem(key: string, value: string): void { this.items.set(key, value) }
}

const TALL = 900
const regions = () => within(screen.getByRole('group', { name: 'Thread panes' })).queryAllByRole('region')
  .filter(item => item.matches('section.thread-pane')).map(item => item.getAttribute('aria-label'))

/** Opens beside from the sidebar, in order. */
async function openAll(...titles: string[]): Promise<void> {
  for (const title of titles) await act(async () => { fireEvent.click(openBesideButton(title)) })
}

describe('multi-pane workspace', () => {
  it('snaps a third pane across the row below, a fourth into a 2-by-2 grid and keeps adding past four', async () => {
    // Wide enough for three usable columns once a fifth pane arrives.
    const view = mount({ width: 1400, height: TALL })
    await openAll('Streaming WAV stall')
    expect(screen.getAllByRole('separator', { name: /^Resize (?!sidebar$)/ })).toHaveLength(1)
    await openAll('Footer links')
    expect(regions()).toEqual(['Grok voice previews', 'Streaming WAV stall', 'Footer links'])
    expect(screen.getByRole('group', { name: 'Thread panes' })).toHaveAttribute('data-rows')
    // One divider between the top two, one between the rows; the third pane spans its row.
    expect(screen.getAllByRole('separator', { name: /^Resize (?!sidebar$)/ }).map(item => [item.getAttribute('aria-label'), item.getAttribute('aria-orientation')])).toEqual([
      ['Resize Grok voice previews and Streaming WAV stall', 'vertical'], ['Resize rows 1 and 2', 'horizontal'],
    ])
    const area = view.pane('Footer links').parentElement!
    expect(view.pane('Footer links').style.width).toBe('var(--pane-2-w)')
    expect(area.style.getPropertyValue('--pane-2-w')).toBe('calc((100% - 0px) * 1)')
    expect(area.style.getPropertyValue('--pane-2-y')).toBe('calc((100% - 9px) * 0.5 + 9px)')
    await openAll('Weekly note')
    expect(screen.getAllByRole('separator', { name: /^Resize (?!sidebar$)/ })).toHaveLength(3)
    expect(area.style.getPropertyValue('--pane-3-x')).toBe('calc((100% - 9px) * 0.5 + 9px)')
    await openAll('Visual gate flake')
    expect(regions()).toHaveLength(5)
    // Five panes: three over two.
    expect(area.style.getPropertyValue('--pane-2-w')).toBe(`calc((100% - 18px) * ${1 / 3})`)
    expect(area.style.getPropertyValue('--pane-4-y')).toBe('calc((100% - 9px) * 0.5 + 9px)')
    expect(view.pane('Visual gate flake')).toHaveAttribute('data-focused')
    // Every pane still has its own composer, and only selections were sent.
    expect(new Set(regions().map(title => view.prompt(title!).id)).size).toBe(5)
    expect(view.command.mock.calls.map(([request]) => request.type)).toEqual(['select-thread', 'select-thread', 'select-thread', 'select-thread'])
  })

  it('switches to a single row with its own dividers and back to the grid with the grid sizes kept', async () => {
    const view = mount({ width: 1400, height: TALL })
    await openAll('Streaming WAV stall', 'Footer links')
    const top = screen.getByRole('separator', { name: 'Resize Grok voice previews and Streaming WAV stall' })
    fireEvent.keyDown(top, { key: 'ArrowRight' })
    expect(top).toHaveAttribute('aria-valuenow', '55')
    // The arrangement is a row of every placed pane's ··· menu (ADR-0163), named for the arrangement a press makes.
    expect(menuRows(view.pane('Grok voice previews'))).toContain('Arrange in a single row')
    await pressRow(view.pane('Footer links'), 'Arrange in a single row')
    expect(menuRows(view.pane('Footer links'))).toContain('Arrange in a grid')
    expect(screen.getByRole('group', { name: 'Thread panes' })).not.toHaveAttribute('data-rows')
    const dividers = screen.getAllByRole('separator', { name: /^Resize (?!sidebar$)/ })
    expect(dividers.map(item => item.getAttribute('aria-orientation'))).toEqual(['vertical', 'vertical'])
    expect(dividers.map(item => item.getAttribute('aria-valuenow'))).toEqual(['33', '67'])
    fireEvent.keyDown(dividers[1]!, { key: 'ArrowLeft' })
    expect(screen.getAllByRole('separator', { name: /^Resize (?!sidebar$)/ })[1]).toHaveAttribute('aria-valuenow', '62')
    await pressRow(view.pane('Footer links'), 'Arrange in a grid')
    expect(screen.getByRole('separator', { name: 'Resize Grok voice previews and Streaming WAV stall' })).toHaveAttribute('aria-valuenow', '55')
    await pressRow(view.pane('Footer links'), 'Arrange in a single row')
    expect(screen.getAllByRole('separator', { name: /^Resize (?!sidebar$)/ })[1]).toHaveAttribute('aria-valuenow', '62')
    expect(view.store.get().arrangement).toBe('row')
  })

  it('resizes rows from the keyboard and never lets a row fall below a usable height', async () => {
    mount({ height: TALL })
    await openAll('Streaming WAV stall', 'Footer links', 'Weekly note')
    const rows = screen.getByRole('separator', { name: 'Resize rows 1 and 2' })
    fireEvent.keyDown(rows, { key: 'ArrowDown' })
    expect(rows).toHaveAttribute('aria-valuenow', '55')
    fireEvent.keyDown(rows, { key: 'End' })
    expect(rows).toHaveAttribute('aria-valuenow', String(Math.round((1 - MIN_PANE_HEIGHT / (TALL - 9)) * 100)))
    fireEvent.doubleClick(rows)
    expect(rows).toHaveAttribute('aria-valuenow', '50')
  })

  it('zooms one pane and returns to the same arrangement, from the ··· menu or Ctrl+Shift+M, without touching threads', async () => {
    const view = mount({ height: TALL })
    await openAll('Streaming WAV stall', 'Footer links', 'Weekly note')
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize rows 1 and 2' }), { key: 'ArrowUp' })
    setPromptText(view.prompt('Footer links'), 'Footer draft while zoomed')
    const before = view.command.mock.calls.length
    await pressRow(view.pane('Grok voice previews'), 'Zoom pane')
    const tabs = screen.getByRole('tablist', { name: 'Open panes' })
    expect(within(tabs).getAllByRole('tab')).toHaveLength(4)
    expect(within(tabs).getByRole('tab', { name: 'Grok voice previews' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryAllByRole('separator', { name: /^Resize (?!sidebar$)/ })).toHaveLength(0)
    expect(document.getElementById('thread-pane-footer-links')).toHaveAttribute('inert')
    expect(screen.getByText('Grok voice previews zoomed')).toHaveAttribute('role', 'status')
    // Zoom focused the pane it was asked for, once; nothing else was sent.
    expect(view.command.mock.calls.slice(before).map(([request]) => request)).toEqual([{ type: 'select-thread', threadId: 'grok-previews' }])
    await act(async () => { fireEvent.keyDown(document.getElementById(threadPromptId('grok-previews'))!, { key: 'M', ctrlKey: true, shiftKey: true }) })
    expect(screen.queryByRole('tablist', { name: 'Open panes' })).toBeNull()
    expect(screen.getByRole('separator', { name: 'Resize rows 1 and 2' })).toHaveAttribute('aria-valuenow', '45')
    await act(async () => { fireEvent.pointerDown(view.pane('Footer links')); fireEvent.keyDown(view.prompt('Footer links'), { key: 'm', ctrlKey: true, shiftKey: true }) })
    expect(within(screen.getByRole('tablist', { name: 'Open panes' })).getByRole('tab', { name: 'Footer links' })).toHaveAttribute('aria-selected', 'true')
    await pressRow(document.getElementById('thread-pane-footer-links')!, 'Show all panes')
    expect(regions()).toEqual(['Grok voice previews', 'Streaming WAV stall', 'Footer links', 'Weekly note'])
    expect(promptText(view.prompt('Footer links'))).toBe('Footer draft while zoomed')
    // Drafting in this legacy thread inspects its existing checkout; layout changes send no work.
    expect(view.command.mock.calls.filter(([request]) => request.type !== 'select-thread')).toEqual([[{ type: 'refresh-thread-worktree', threadId: 'footer-links', background: true }]])
  })

  it('shows one pane with tabs when the area is too short for the grid and returns to the grid when it is tall again', async () => {
    const view = mount({ height: TALL })
    await openAll('Streaming WAV stall', 'Footer links', 'Weekly note')
    view.resize(WIDE, 2 * MIN_PANE_HEIGHT + 8)
    expect(screen.getByRole('tablist', { name: 'Open panes' })).toBeInTheDocument()
    // No Zoom pane while the window alone decides; closing still works.
    const weekly = document.getElementById('thread-pane-weekly-note')!
    expect(menuRows(weekly)).not.toContain('Zoom pane')
    expect(within(weekly).getByRole('button', { name: 'Close Weekly note pane' })).toBeInTheDocument()
    view.resize(WIDE, TALL)
    expect(screen.queryByRole('tablist', { name: 'Open panes' })).toBeNull()
    expect(screen.getAllByRole('separator', { name: /^Resize (?!sidebar$)/ })).toHaveLength(3)
  })

  it('keeps the arrangement row when a single row goes compact, and returns to the same grid from it', async () => {
    // Four panes fit a 2-by-2 grid here; a single row of four needs 4 × 400px plus dividers.
    const view = mount({ width: 1200, height: 700 })
    await openAll('Streaming WAV stall', 'Footer links', 'Weekly note')
    const rows = screen.getByRole('separator', { name: 'Resize rows 1 and 2' })
    fireEvent.keyDown(rows, { key: 'ArrowUp' })
    setPromptText(view.prompt('Footer links'), 'Footer draft through compact')
    await pressRow(view.pane('Weekly note'), 'Arrange in a single row')
    const tabs = screen.getByRole('tablist', { name: 'Open panes' })
    expect(within(tabs).getByRole('tab', { name: 'Weekly note' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryAllByRole('separator', { name: /^Resize (?!sidebar$)/ })).toHaveLength(0)
    // The shown pane keeps the row, named for the grid it returns to; hidden panes stay out of reach.
    const weekly = document.getElementById('thread-pane-weekly-note')!
    expect(document.querySelector('.thread-panes > [role="status"]')).toHaveTextContent('Panes will be arranged in a single row when there is room')
    expect(menuRows(weekly).filter(row => row.startsWith('Arrange'))).toEqual(['Arrange in a grid'])
    expect(document.getElementById('thread-pane-footer-links')).toHaveAttribute('inert')
    await pressRow(weekly, 'Arrange in a grid')
    expect(screen.queryByRole('tablist', { name: 'Open panes' })).toBeNull()
    expect(view.store.get().arrangement).toBe('grid')
    expect(screen.getByRole('separator', { name: 'Resize rows 1 and 2' })).toHaveAttribute('aria-valuenow', '45')
    expect(regions()).toEqual(['Grok voice previews', 'Streaming WAV stall', 'Footer links', 'Weekly note'])
    expect(menuRows(view.pane('Weekly note'))).toContain('Arrange in a single row')
    expect(document.activeElement).toBe(within(view.pane('Weekly note')).getByRole('button', { name: 'More actions' }))
    expect(document.querySelector('.thread-panes > [role="status"]')).toHaveTextContent('Panes arranged in a grid')
    expect(promptText(view.prompt('Footer links'))).toBe('Footer draft through compact')
    expect(view.command.mock.calls.filter(([request]) => request.type !== 'select-thread')).toEqual([[{ type: 'refresh-thread-worktree', threadId: 'footer-links', background: true }]])
  })

  it('moves a pane from its ··· menu toward each neighbour it has, keeping focus on the button and drafts where they were', async () => {
    const view = mount({ height: TALL })
    await openAll('Streaming WAV stall', 'Footer links', 'Weekly note')
    setPromptText(view.prompt('Grok voice previews'), 'Previews draft')
    const before = view.command.mock.calls.length
    const grok = () => view.pane('Grok voice previews')
    // The first pane of a 2-by-2 grid has a neighbour to its right and one below; Move pane offers those two.
    expect(menuRows(grok()).filter(row => row.startsWith('Move pane'))).toEqual(['Move pane right', 'Move pane down'])
    await pressRow(grok(), 'Move pane right')
    expect(regions()).toEqual(['Streaming WAV stall', 'Grok voice previews', 'Footer links', 'Weekly note'])
    expect(menuRows(grok()).filter(row => row.startsWith('Move pane'))).toEqual(['Move pane left', 'Move pane down'])
    await pressRow(grok(), 'Move pane down')
    expect(regions()).toEqual(['Streaming WAV stall', 'Weekly note', 'Footer links', 'Grok voice previews'])
    expect(within(grok()).getByRole('button', { name: 'More actions' })).toHaveFocus()
    expect(screen.getByText('Grok voice previews moved to pane 4 of 4')).toHaveAttribute('role', 'status')
    expect(promptText(view.prompt('Grok voice previews'))).toBe('Previews draft')
    // Its ··· button took focus, so the moved pane holds the selection; nothing but that selection was sent.
    expect(view.command.mock.calls.slice(before).map(([request]) => request)).toEqual([{ type: 'select-thread', threadId: 'grok-previews' }])
    expect(grok()).toHaveAttribute('data-focused')
  })

  it('previews the snapped slot while a thread is dragged, adds it there or replaces the pane it is dropped on', async () => {
    const view = mount({ height: TALL })
    await openAll('Streaming WAV stall')
    const data = new Map<string, string>()
    const dataTransfer = { setData: (type: string, value: string) => data.set(type, value), getData: (type: string) => data.get(type) ?? '', get types() { return [...data.keys()] }, effectAllowed: 'all', dropEffect: 'none' }
    fireEvent.dragStart(within(sidebar()).getByRole('button', { name: 'Footer links' }), { dataTransfer })
    const add = screen.getByText('Add here').parentElement!
    // The new pane will span the row below the first two.
    const expected = document.createElement('div')
    expected.style.top = 'calc((100% - 9px) * 0.5 + 9px)'
    expected.style.width = 'calc((100% - 0px) * 1)'
    expect([add.style.top, add.style.width]).toEqual([expected.style.top, expected.style.width])
    expect(screen.getAllByText('Show here')).toHaveLength(2)
    await act(async () => { fireEvent.drop(add, { dataTransfer }) })
    expect(regions()).toEqual(['Grok voice previews', 'Streaming WAV stall', 'Footer links'])
    expect(view.pane('Footer links')).toHaveAttribute('data-focused')
    data.clear()
    fireEvent.dragStart(within(sidebar()).getByRole('button', { name: 'Weekly note' }), { dataTransfer })
    const targets = screen.getAllByText('Show here')
    expect(targets).toHaveLength(3)
    await act(async () => { fireEvent.drop(targets[1]!.parentElement!, { dataTransfer }) })
    expect(regions()).toEqual(['Grok voice previews', 'Weekly note', 'Footer links'])
  })

  it('keeps the page order pane, divider, pane, row by row, with each pane\'s header controls before its content', async () => {
    mount({ height: TALL })
    await openAll('Streaming WAV stall', 'Footer links', 'Weekly note')
    const group = screen.getByRole('group', { name: 'Thread panes' })
    expect([...group.querySelectorAll('section.thread-pane, [role="separator"]')].map(item => item.getAttribute('aria-label'))).toEqual([
      'Grok voice previews', 'Resize Grok voice previews and Streaming WAV stall', 'Streaming WAV stall', 'Resize rows 1 and 2',
      'Footer links', 'Resize Footer links and Weekly note', 'Weekly note',
    ])
    const tabbable = [...within(group).getByRole('region', { name: 'Footer links' }).querySelectorAll<HTMLElement>('button, textarea, [role="textbox"]')].filter(item => !item.hasAttribute('disabled'))
    // The header's own controls, ··· and close last (ADR-0163), then the pane's content; nothing floats over the header.
    expect(tabbable.slice(0, 2).map(item => item.getAttribute('aria-label'))).toEqual(['More actions', 'Close Footer links pane'])
    expect(tabbable.at(-1)!.closest('header')).toBeNull()
    expect(group.querySelector('.thread-pane__controls')).toBeNull()
  })

  it('shows move targets only after a pane drag has started, so they never cover the handle as it starts, and moves the pane where it is dropped', async () => {
    const view = mount({ height: TALL })
    await openAll('Streaming WAV stall', 'Footer links')
    const data = new Map<string, string>()
    const dataTransfer = { setData: (type: string, value: string) => data.set(type, value), getData: (type: string) => data.get(type) ?? '', get types() { return [...data.keys()] }, effectAllowed: 'all', dropEffect: 'none' }
    // The title is the handle that moves the pane (ADR-0163).
    const handle = view.pane('Grok voice previews').querySelector<HTMLElement>('.thread-workspace__title')!
    expect(handle).toHaveAttribute('draggable', 'true')
    fireEvent.dragStart(handle, { dataTransfer })
    expect(screen.queryByText('Move here')).toBeNull()
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    const targets = screen.getAllByText('Move here')
    expect(targets).toHaveLength(3)
    await act(async () => { fireEvent.drop(targets[2]!.parentElement!, { dataTransfer }) })
    expect(regions()).toEqual(['Footer links', 'Streaming WAV stall', 'Grok voice previews'])
    expect(screen.queryByText('Move here')).toBeNull()
  })

  it('leaves a drag that starts on a control inside the title to that control, and has no handle without a split', async () => {
    const view = mount({ height: TALL, slots: { paneWorkingCopy: pane => <button type="button">Working copy of {pane.row.thread.id}</button> } })
    expect(view.pane('Grok voice previews').querySelector('.thread-workspace__title')).not.toHaveAttribute('draggable')
    await openAll('Streaming WAV stall')
    const data = new Map<string, string>()
    const dataTransfer = { setData: (type: string, value: string) => data.set(type, value), getData: (type: string) => data.get(type) ?? '', get types() { return [...data.keys()] }, effectAllowed: 'all', dropEffect: 'none' }
    const handle = view.pane('Grok voice previews').querySelector<HTMLElement>('.thread-workspace__title')!
    fireEvent.pointerDown(within(handle).getByRole('button', { name: 'Working copy of grok-previews' }))
    expect(fireEvent.dragStart(handle, { dataTransfer })).toBe(false)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(screen.queryByText('Move here')).toBeNull()
    expect(data.size).toBe(0)
  })

  it('ends a divider drag when pointer capture is taken away and keeps the size the drag reached', async () => {
    const captured = new Set<number>()
    const element = HTMLElement.prototype as unknown as Record<string, unknown>
    const saved = ['setPointerCapture', 'hasPointerCapture', 'releasePointerCapture'].map(name => [name, element[name]] as const)
    element['setPointerCapture'] = (id: number) => { captured.add(id) }
    element['hasPointerCapture'] = (id: number) => captured.has(id)
    element['releasePointerCapture'] = (id: number) => { captured.delete(id) }
    try {
      mount()
      await openAll('Footer links')
      const divider = screen.getByRole('separator', { name: 'Resize panes' })
      fireEvent.pointerDown(divider, { pointerId: 1, button: 0, clientX: 500 })
      expect(divider).toHaveAttribute('data-dragging')
      fireEvent.pointerMove(divider, { pointerId: 1, clientX: 500 + (WIDE - 9) * 0.1 })
      await act(async () => { captured.clear(); fireEvent.lostPointerCapture(divider, { pointerId: 1 }) })
      expect(divider).not.toHaveAttribute('data-dragging')
      expect(divider).toHaveAttribute('aria-valuenow', '60')
    } finally {
      for (const [name, value] of saved) element[name] = value
    }
  })

  it('closes a pane from a grid without losing the other drafts, and re-snaps the rest', async () => {
    const view = mount({ height: TALL })
    await openAll('Streaming WAV stall', 'Footer links', 'Weekly note')
    setPromptText(view.prompt('Weekly note'), 'Weekly draft')
    await act(async () => { fireEvent.click(within(view.pane('Streaming WAV stall')).getByRole('button', { name: 'Close Streaming WAV stall pane' })) })
    expect(regions()).toEqual(['Grok voice previews', 'Footer links', 'Weekly note'])
    expect(promptText(view.prompt('Weekly note'))).toBe('Weekly draft')
    expect(view.pane('Weekly note').parentElement!.style.getPropertyValue('--pane-2-w')).toBe('calc((100% - 0px) * 1)')
    expect(within(sidebar()).getByRole('button', { name: 'Streaming WAV stall' })).toBeInTheDocument()
  })

  it('restores the saved arrangement, threads, sizes and focus after a restart without sending any thread command', async () => {
    const storage = new MemoryStorage()
    const first = mount({ height: TALL, store: new SplitLayoutStore(storage) })
    await openAll('Streaming WAV stall', 'Footer links', 'Weekly note')
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize rows 1 and 2' }), { key: 'ArrowDown' })
    await act(async () => { fireEvent.pointerDown(first.pane('Footer links')) })
    const saved = JSON.parse(storage.getItem(LAYOUT_STORAGE_KEY)!)
    expect(saved).toMatchObject({ version: 1, panes: ['grok-previews', 'wav-stall', 'footer-links', 'weekly-note'], arrangement: 'grid', focused: 'footer-links' })
    // The saved view names threads and sizes only.
    expect(Object.keys(saved).sort()).toEqual(['arrangement', 'focused', 'grid', 'panes', 'sizes', 'version', 'zoomed'])
    first.rendered.unmount()
    cleanup()

    const restarted = mount({ height: TALL, store: new SplitLayoutStore(storage), activeThreadId: 'footer-links' })
    expect(regions()).toEqual(['Grok voice previews', 'Streaming WAV stall', 'Footer links', 'Weekly note'])
    expect(screen.getByRole('separator', { name: 'Resize rows 1 and 2' })).toHaveAttribute('aria-valuenow', '55')
    expect(restarted.pane('Footer links')).toHaveAttribute('data-focused')
    expect(restarted.command).not.toHaveBeenCalled()
  })

  it('keeps a saved pane whose thread is not available yet, and brings it back when the thread appears', async () => {
    const storage = new MemoryStorage()
    storage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({ version: 1, panes: ['grok-previews', 'later-thread', 'wav-stall'], arrangement: 'grid', sizes: [0.3, 0.3, 0.4], grid: { rows: [0.5, 0.5], columns: [[0.5, 0.5], [1]] }, zoomed: false, focused: 'grok-previews' }))
    const view = mount({ height: TALL, store: new SplitLayoutStore(storage) })
    expect(regions()).toEqual(['Grok voice previews', 'Streaming WAV stall'])
    expect(JSON.parse(storage.getItem(LAYOUT_STORAGE_KEY)!).panes).toEqual(['grok-previews', 'later-thread', 'wav-stall'])
    const benchmark = view.live.state.host.threads.find(thread => thread.id === 'benchmark')!
    await act(async () => { view.live.publish({ host: { ...view.live.state.host, threads: [...view.live.state.host.threads, { ...benchmark, id: 'later-thread', title: 'Later thread' }] } }) })
    expect(regions()).toEqual(['Grok voice previews', 'Later thread', 'Streaming WAV stall'])
    expect(view.command).not.toHaveBeenCalled()
  })
})
