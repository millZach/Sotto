// @vitest-environment jsdom
import React from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useOptionalAgents } from '../../../../../src/renderer/src/agents/AgentContext'
import { CouncilChamber } from '../../../../../src/renderer/src/features/council/CouncilChamber'
import { ChamberPainter } from '../../../../../src/renderer/src/features/council/chamberPainter'
import { chamberCouncil, CouncilView } from '../../../../../src/renderer/src/features/council/CouncilView'
import { clearCouncilDraft, heldCouncilForm, holdCouncilForm, holdCouncilMode, offerCouncilDraft, readCouncilDraft } from '../../../../../src/renderer/src/features/council/councilDraft'
import { useOptionalApp, type AppContextValue } from '../../../../../src/renderer/src/state/AppContext'
import * as canvasColor from '../../../../../src/renderer/src/watcher/canvasColor'
import * as watcherScene from '../../../../../src/renderer/src/watcher/WatcherNightScene'
import type { AgentCommand, AgentState, AgentThread } from '../../../../../src/shared/agents'
import { DEFAULT_SETTINGS } from '../../../../../src/shared/settings'
import { agentContextFixture } from '../../../../fixtures/agentContext'
import { threadsStateFixture, withThread } from '../../../../fixtures/agentState'
import { councilFixture, row } from './chamberFixtures'
import { deferred } from '../../../../fixtures/deferred'
import type { CouncilBridge, CouncilView as CouncilRecord } from '../../../../../src/shared/council'
import type { ClimbRecord } from '../../../../../src/shared/councilClimb'

vi.mock('../../../../../src/renderer/src/state/AppContext', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../../src/renderer/src/state/AppContext')>(),
  useOptionalApp: vi.fn(),
}))
vi.mock('../../../../../src/renderer/src/agents/AgentContext', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../../src/renderer/src/agents/AgentContext')>(),
  useOptionalAgents: vi.fn(),
}))

const running = { status: 'running' as const, lastTurn: { id: 'turn', status: 'running' as const } }
function provide(threads: readonly Partial<AgentThread>[] = [], models?: AgentState['host']['models']) {
  const state = threadsStateFixture({ threads, ...(models ? { host: { models } } : {}) })
  const command = vi.fn<(request: AgentCommand) => Promise<AgentState | null>>(async () => state)
  vi.mocked(useOptionalAgents).mockReturnValue(agentContextFixture(state, command))
  const navigate = vi.fn(), updateSettings = vi.fn(async () => true)
  vi.mocked(useOptionalApp).mockReturnValue({ navigation: 'threads', platform: 'win32', settings: DEFAULT_SETTINGS, actions: { navigate, updateSettings } } as unknown as AppContextValue)
  /** The next state as main publishes it: one thread changed, every other the same object. */
  const publish = (id: string, change: (thread: AgentThread) => AgentThread): void => {
    const current = vi.mocked(useOptionalAgents).mock.results.at(-1)!.value as ReturnType<typeof agentContextFixture>
    vi.mocked(useOptionalAgents).mockReturnValue(agentContextFixture(withThread(current.state!, id, change), command))
  }
  return { command, navigate, publish }
}
const noSeats = { panelists: [], chair: undefined }

/**
 * A chamber `width` by `height` pixels, with the canvas, observer and frames jsdom lacks, so it lays itself out as in the
 * window. Frames are held until `flush`; `asked` counts the frames the chamber asked for, one per wake while none waits.
 */
function withLayout(width = 1020, height = 380): { readonly asked: () => number; readonly flush: () => void; readonly resize: () => void } {
  const frames = new Map<number, FrameRequestCallback>()
  let asked = 0
  let resize = (): void => undefined
  const context = new Proxy({}, { get: (_, key) => key === 'getImageData' ? () => ({ data: new Uint8ClampedArray(4) }) : () => undefined, set: () => true })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never)
  vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { resize = callback } observe(): void {} disconnect(): void {} })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { asked++; frames.set(asked, callback); return asked })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
  const size = (pixels: number) => function (this: HTMLElement): number { return this.classList.contains('council-chamber') ? pixels : 0 }
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(size(width))
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(size(height))
  return { asked: () => asked, resize: () => resize(), flush: () => { const pending = [...frames.values()]; frames.clear(); for (const frame of pending) frame(performance.now()) } }
}

afterEach(() => { cleanup(); clearCouncilDraft(); for (const thread of ['thread-a', 'thread-b', '']) { holdCouncilForm(thread, { question: '', panel: null, origin: null }); holdCouncilMode(thread, 'ask') } vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete document.documentElement.dataset.reducedMotion; vi.mocked(useOptionalAgents).mockReset(); vi.mocked(useOptionalApp).mockReset() })

describe('the Council tab’s reads', () => {
  it('shows the pending list read, then a safe failure instead of keeping it pending', async () => {
    withLayout()
    provide()
    const pending = deferred<CouncilRecord[]>()
    const bridge: CouncilBridge = {
      read: () => pending.promise, onChanged: () => () => undefined,
      estimate: async () => ({ messages: 0, words: 0, tools: 0, characters: 0, parts: 1 }),
      command: vi.fn(),
    }
    render(<CouncilView bridge={bridge} />)
    expect(screen.getByText('Reading the Councils…')).toHaveAttribute('role', 'status')
    await act(async () => { pending.reject(new Error('ENOENT /private/councils.json')) })
    expect(screen.getByText('Sotto could not read the Councils. Nothing was changed. Open the Council again.')).toBeInTheDocument()
    expect(screen.queryByText('Reading the Councils…')).toBeNull()
    expect(document.body).not.toHaveTextContent('/private/')
  })

  it('takes a reply put to the Council from its own thread, open already or opening, and leaves another thread’s', async () => {
    withLayout()
    provide([{ id: 'thread-a', title: 'Thread A' }, { id: 'thread-b', title: 'Thread B' }])
    const bridge: CouncilBridge = { read: async () => [], estimate: async () => ({ messages: 0, words: 0, tools: 0, characters: 0, parts: 1 }), command: vi.fn(), onChanged: () => () => undefined }
    offerCouncilDraft({ originThread: 'thread-a', question: '> First' })
    render(<CouncilView thread="thread-a" bridge={bridge} />)
    expect(await screen.findByRole('textbox', { name: 'Question' })).toHaveValue('> First')
    expect(readCouncilDraft()).toBeNull()
    act(() => offerCouncilDraft({ originThread: 'thread-b', question: '> Elsewhere' }))
    expect(screen.getByRole('textbox', { name: 'Question' })).toHaveValue('> First')
    act(() => offerCouncilDraft({ originThread: 'thread-a', question: '> Second' }))
    expect(screen.getByRole('textbox', { name: 'Question' })).toHaveValue('> Second')
    clearCouncilDraft()
  })

  it('comes back as it was left when the drawer showed a shell or hid in between', async () => {
    withLayout()
    provide([{ id: 'thread-a', title: 'Thread A' }])
    const bridge: CouncilBridge = { read: async () => [], estimate: async () => ({ messages: 0, words: 0, tools: 0, characters: 0, parts: 1 }), command: vi.fn(), onChanged: () => () => undefined }
    const first = render(<CouncilView thread="thread-a" bridge={bridge} />)
    await userEvent.type(await screen.findByRole('textbox', { name: 'Question' }), 'Which store?')
    first.unmount()
    render(<CouncilView thread="thread-a" bridge={bridge} />)
    expect(await screen.findByRole('textbox', { name: 'Question' })).toHaveValue('Which store?')
  })

  it('replaces Council preparation with the agent read failure', async () => {
    withLayout()
    provide()
    vi.mocked(useOptionalAgents).mockReturnValue({ ...agentContextFixture(null, vi.fn(async () => null)), error: 'Agent controls are unavailable. Reopen Sotto to reconnect.' })
    render(<CouncilView bridge={{ read: async () => [], estimate: vi.fn(), command: vi.fn(), onChanged: () => () => undefined }} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Agent controls are unavailable. Reopen Sotto to reconnect.')
    expect(screen.queryByText('Preparing the Council…')).toBeNull()
  })
})

describe('the quiet Council record', () => {
  it('keeps full model names and opens the selected grid cell’s thread', async () => {
    withLayout()
    const { command } = provide()
    const record = councilFixture({ rows: [row('A', 'answer', 'working'), row('B', 'answer', 'done', { summary: 'Keep the export format.' })] })
    record.seats = record.seats.map((seat, index) => ({ ...seat, modelName: index === 0 ? 'GLM 5.3 Refuseless' : 'DeepSeek V4.1 Flash 1017 Abliterated' }))
    render(<CouncilView bridge={{ read: async () => [record], estimate: vi.fn(), command: vi.fn(), onChanged: () => () => undefined }} />)
    await screen.findByRole('heading', { name: 'Move history into node:sqlite now?' })
    const grid = screen.getByRole('table')
    expect(within(grid).getByRole('button', { name: /from A, GLM 5.3 Refuseless/ })).toBeInTheDocument()
    await userEvent.click(within(grid).getByRole('button', { name: /from B, DeepSeek V4.1 Flash 1017 Abliterated/ }))
    const reader = screen.getByRole('region', { name: 'Selected turn' })
    expect(reader).toHaveTextContent('DeepSeek V4.1 Flash 1017 Abliterated')
    expect(reader).toHaveTextContent('Keep the export format.')
    await userEvent.click(within(reader).getByRole('button', { name: 'Open thread' }))
    expect(command).toHaveBeenCalledWith({ type: 'select-thread', threadId: 'thread-b' })
  })

  it('tabs through the composer in reading order and keeps an Ask error beneath it', async () => {
    withLayout()
    provide([{ id: 'thread-a', title: 'Thread A' }, { id: 'thread-b', title: 'Thread B' }], [{ id: 'claude:opus', name: 'Opus', provider: 'Claude', providerId: 'claude', ready: true }])
    const error = 'The Council could not start.'
    const { container } = render(<CouncilView thread="thread-a" bridge={{ read: async () => [], estimate: async () => ({ messages: 0, words: 0, tools: 0, characters: 0, parts: 1 }), command: vi.fn(async () => ({ ok: false as const, message: error })), onChanged: () => () => undefined }} />)
    const question = await screen.findByRole('textbox', { name: 'Question' })
    await userEvent.type(question, 'Which store?')
    await userEvent.tab()
    expect(screen.getByRole('button', { name: 'Ask from another thread. Now Thread A' })).toHaveFocus()
    await userEvent.tab()
    const ask = screen.getByRole('button', { name: 'Ask the Council' })
    expect(ask).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    expect(await screen.findByText(error)).toBeInTheDocument()
    expect(container.querySelector('.council-composer')).not.toContainElement(screen.getByText(error))
  })

  it.each([
    { status: 'working', layout: 'long-table', verdict: false, showSeats: false },
    { status: 'waiting', layout: 'long-table', verdict: false, showSeats: false },
    { status: 'done', layout: 'long-table', verdict: true, showSeats: true },
    { status: 'done', layout: 'half-circle', verdict: true, showSeats: false },
    { status: 'stopped', layout: 'long-table', verdict: false, showSeats: true },
    { status: 'settled', layout: 'long-table', verdict: false, showSeats: true },
  ] as const)('keeps seat names only when plates are absent: $status, $layout', async ({ status, layout, verdict, showSeats }) => {
    withLayout()
    provide()
    vi.mocked(useOptionalApp).mockReturnValue({ settings: { ...DEFAULT_SETTINGS, councilLayout: layout } } as unknown as AppContextValue)
    const record = councilFixture({
      stage: status === 'done' ? 'done' : 'framing', rows: [row('chair', 'framing', 'working')],
      ...(verdict ? { verdict: { text: 'Keep the files.', counts: { answered: 3, rankings: [], findings: [], supports: [], favourites: [], changed: [], partial: false }, objections: [], fairnessDone: true } } : {}),
    }, { status })
    const { container } = render(<CouncilView bridge={{ read: async () => [record], estimate: vi.fn(), command: vi.fn(), onChanged: () => () => undefined }} />)
    await screen.findByRole('heading', { name: 'Move history into node:sqlite now?' })
    expect(container.querySelector('.council-entry__seats') !== null).toBe(showSeats)
    expect(container.querySelector('.council-entry__head')).not.toHaveTextContent('From ')
    expect(container.querySelector('.council-entry__head')).not.toHaveTextContent(/Working|Waiting on you|Done/u)
    expect(container).not.toHaveTextContent('Working in a snapshot')
    expect(screen.getByRole('textbox', { name: 'Question' })).not.toHaveAttribute('placeholder')
    expect(screen.getByRole('textbox', { name: 'Question' })).not.toHaveAttribute('aria-describedby')
  })
})

describe('the Council belongs to its origin thread', () => {
  const models: AgentState['host']['models'] = [{ id: 'claude:opus', name: 'Opus', provider: 'Claude', providerId: 'claude', ready: true }]
  it.each(['working', 'waiting', 'done', 'stopped', 'settled'] as const)('keeps another thread’s %s Council out of the list and chamber, including after an update', async status => {
    withLayout()
    provide([{ id: 'thread-a' }, { id: 'thread-b' }], models)
    const own = councilFixture({ question: 'A’s saved question' }, { origin: { thread: 'thread-a', title: 'Thread A' }, status: 'done' })
    const other = councilFixture({ question: 'B’s saved question' }, { id: '22222222-2222-4222-8222-222222222222', origin: { thread: 'thread-b', title: 'Thread B' }, status,
      createdAt: '2026-11-03T10:00:00.000Z', seats: own.seats.map(seat => ({ ...seat, modelName: `Elsewhere ${seat.modelName}` })) })
    let records = [own]
    let changed = (): void => undefined
    const bridge: CouncilBridge = { read: async () => records, estimate: async () => ({ messages: 0, words: 0, tools: 0, characters: 0, parts: 1 }), command: vi.fn(), onChanged: listener => { changed = () => listener({ councils: [other.id] }); return () => undefined } }
    const { rerender } = render(<CouncilView thread="thread-a" bridge={bridge} />)
    expect(await screen.findByRole('heading', { name: 'A’s saved question' })).toBeInTheDocument()
    await act(async () => { records = [other, own]; changed() })
    expect(screen.queryByRole('heading', { name: 'B’s saved question' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Elsewhere/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Chair, Wonder Full/ })).toBeInTheDocument()
    rerender(<CouncilView bridge={bridge} />)
    expect(await screen.findByRole('heading', { name: 'B’s saved question' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'A’s saved question' })).toBeInTheDocument()
  })

  it('restores each thread’s unsent question, seats and From choice without copying them on a thread change', async () => {
    withLayout()
    provide([{ id: 'thread-a', title: 'Thread A' }, { id: 'thread-b', title: 'Thread B' }])
    const bridge: CouncilBridge = { read: async () => [], estimate: async () => ({ messages: 0, words: 0, tools: 0, characters: 0, parts: 1 }), command: vi.fn(), onChanged: () => () => undefined }
    const { rerender } = render(<CouncilView thread="thread-a" bridge={bridge} />)
    await userEvent.type(screen.getByRole('textbox', { name: 'Question' }), 'A’s unsent question')
    await userEvent.click(screen.getByRole('radio', { name: '5' }))
    const origin = screen.getByRole('button', { name: 'Ask from another thread. Now Thread A' })
    await userEvent.click(origin)
    await userEvent.keyboard('{Escape}')
    expect(origin).toHaveFocus()
    await userEvent.click(origin)
    await userEvent.click(screen.getByRole('button', { name: 'Thread B' }))
    const saved = heldCouncilForm('thread-a')
    rerender(<CouncilView thread="thread-b" bridge={bridge} />)
    expect(screen.getByRole('textbox', { name: 'Question' })).toHaveValue('')
    expect(screen.getByRole('radio', { name: '3' })).toBeChecked()
    expect(heldCouncilForm('thread-b')).toBeUndefined()
    await userEvent.type(screen.getByRole('textbox', { name: 'Question' }), 'B’s unsent question')
    rerender(<CouncilView thread="thread-a" bridge={bridge} />)
    expect(screen.getByRole('textbox', { name: 'Question' })).toHaveValue('A’s unsent question')
    expect(screen.getByRole('radio', { name: '5' })).toBeChecked()
    expect(heldCouncilForm('thread-a')).toEqual(saved)
    expect(document.querySelector('.council-origin__title')).toHaveTextContent('Thread B')
    expect(heldCouncilForm('thread-b')?.question).toBe('B’s unsent question')
  })

  it('can submit from a fresh thread while another thread’s Council is running or its submit is pending', async () => {
    withLayout()
    provide([{ id: 'thread-a' }, { id: 'thread-b' }], models)
    const pending = deferred<Awaited<ReturnType<CouncilBridge['command']>>>()
    const command = vi.fn<CouncilBridge['command']>().mockImplementationOnce(() => pending.promise).mockResolvedValue({ ok: true, council: 'new-b' })
    const bridge: CouncilBridge = { read: async () => [councilFixture({}, { origin: { thread: 'thread-a', title: 'Thread A' } })], estimate: async () => ({ messages: 0, words: 0, tools: 0, characters: 0, parts: 1 }), command, onChanged: () => () => undefined }
    const { rerender } = render(<CouncilView thread="thread-a" bridge={bridge} />)
    await userEvent.type(screen.getByRole('textbox', { name: 'Question' }), 'Ask A')
    await userEvent.click(screen.getByRole('button', { name: 'Ask the Council' }))
    expect(command).toHaveBeenCalledTimes(1)
    rerender(<CouncilView thread="thread-b" bridge={bridge} />)
    await userEvent.type(screen.getByRole('textbox', { name: 'Question' }), 'Ask B')
    expect(screen.getByRole('button', { name: 'Ask the Council' })).toBeEnabled()
    await userEvent.click(screen.getByRole('button', { name: 'Ask the Council' }))
    expect(command).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'start', originThread: 'thread-b', question: 'Ask B' }))
    await act(async () => { pending.resolve({ ok: true, council: 'new-a' }) })
  })

  it('keeps Climb history and the chamber on the pane’s thread, saves its draft and origin, and leaves a fresh thread in Ask', async () => {
    withLayout()
    const { command } = provide([{ id: 'thread-a', title: 'Thread A' }, { id: 'thread-b', title: 'Thread B' }], models)
    const other: ClimbRecord = { mode: 'climb', id: '22222222-2222-4222-8222-222222222222', createdAt: '2026-11-03T10:00:00.000Z', originThread: 'thread-b', originTitle: 'Thread B', projectId: 'project',
      phase: 'setup', reason: 'B’s Climb is running', evidence: [], rounds: [], turns: [{ id: 'turn-b', draftId: 'draft-b', messageId: 'message-b', thread: 'b-setup', stage: 'setup', round: 0, delivery: 'accepted', repair: false }], noImprovement: 0, completedTurns: 0, originLastUser: null, retained: true }
    const own: ClimbRecord = { ...other, id: '11111111-1111-4111-8111-111111111111', originThread: 'thread-a', originTitle: 'Thread A', phase: 'stopped', reason: 'A’s saved Climb', turns: [] }
    const bridge: CouncilBridge = { read: async () => [], estimate: async () => ({ messages: 0, words: 0, tools: 0, characters: 0, parts: 1 }), command: vi.fn(), onChanged: () => () => undefined, climb: vi.fn(async () => ({ ok: true, climbs: [other, own] })) }
    const { rerender } = render(<CouncilView thread="thread-a" bridge={bridge} />)
    await userEvent.click(screen.getByRole('radio', { name: 'Climb' }))
    expect(await screen.findByText('A’s saved Climb')).toBeInTheDocument()
    await userEvent.type(screen.getByRole('textbox', { name: 'Goal' }), 'A’s unsent goal')
    await userEvent.click(screen.getByRole('button', { name: /^Ask from another thread\. Now /u }))
    await userEvent.click(screen.getByRole('button', { name: 'Thread B' }))
    expect(screen.queryByText('B’s Climb is running')).toBeNull()
    expect(screen.getByRole('textbox', { name: 'Goal' })).toHaveValue('A’s unsent goal')
    expect(command).not.toHaveBeenCalledWith({ type: 'observe-threads', threadIds: ['b-setup'] })
    rerender(<CouncilView thread="thread-b" bridge={bridge} />)
    expect(screen.getByRole('textbox', { name: 'Question' })).toHaveValue('')
    await userEvent.click(screen.getByRole('radio', { name: 'Climb' }))
    expect(await screen.findByText('B’s Climb is running')).toBeInTheDocument()
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'observe-threads', threadIds: ['b-setup'] }))
    expect(screen.queryByRole('textbox', { name: 'Goal' })).toBeNull()
    expect(screen.queryByText('A’s saved Climb')).toBeNull()
    rerender(<CouncilView thread="thread-a" bridge={bridge} />)
    expect(screen.getByRole('radio', { name: 'Climb' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('textbox', { name: 'Goal' })).toHaveValue('A’s unsent goal')
    expect(document.querySelector('.council-origin__title')).toHaveTextContent('Thread B')
    expect(screen.queryByText('B’s Climb is running')).toBeNull()
    rerender(<CouncilView bridge={bridge} />)
    await userEvent.click(screen.getByRole('radio', { name: 'Climb' }))
    expect(await screen.findByText('B’s Climb is running')).toBeInTheDocument()
    expect(screen.getByText('A’s saved Climb')).toBeInTheDocument()
  })
})

describe('the chamber’s motion', () => {
  it('keeps fairness nods at 8 frames per second when poses lag and thread words keep arriving', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const layout = withLayout()
    vi.spyOn(ChamberPainter.prototype, 'ready', 'get').mockReturnValue(true)
    const draw = vi.spyOn(ChamberPainter.prototype, 'draw').mockReturnValue(true)
    const { publish } = provide([{ id: 'thread-a', ...running }])
    const council = councilFixture({ stage: 'fairness', rows: [row('A', 'fairness', 'working')] })
    const { rerender } = render(<CouncilChamber council={council} askSeats={noSeats} layout="long-table" />)
    layout.flush()
    for (let elapsed = 5; elapsed < 1000; elapsed += 5) {
      vi.advanceTimersByTime(5)
      if (elapsed % 20 === 0) {
        publish('thread-a', thread => ({ ...thread, messages: [{ id: 'm', role: 'assistant', text: `Fair. ${elapsed}`, createdAt: '2026-11-02T10:00:01.000Z' }] }))
        rerender(<CouncilChamber council={council} askSeats={noSeats} layout="long-table" />)
      }
      layout.flush()
    }
    expect(draw).toHaveBeenCalledTimes(8)
  })

  it.each(['resize', 'layout', 'theme', 'visibility'].flatMap(source => [false, true].map(reduced => ({ source, reduced }))))('redraws fairness promptly after $source with reduced motion $reduced', async ({ source, reduced }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    if (reduced) document.documentElement.dataset.reducedMotion = 'on'
    const layout = withLayout()
    const ink = vi.spyOn(canvasColor, 'toRgb').mockReturnValue({ r: 220, g: 220, b: 220 })
    vi.spyOn(watcherScene, 'surfaceOf').mockReturnValue({ r: 0, g: 0, b: 0 })
    vi.spyOn(ChamberPainter.prototype, 'ready', 'get').mockReturnValue(true)
    const draw = vi.spyOn(ChamberPainter.prototype, 'draw').mockReturnValue(true)
    const { publish } = provide([{ id: 'thread-a', ...running }])
    const council = councilFixture({ stage: 'fairness', rows: [row('A', 'fairness', 'working')] })
    const { rerender } = render(<CouncilChamber council={council} askSeats={noSeats} layout="long-table" />)
    layout.flush()
    expect(draw).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(20)
    if (source === 'resize') act(() => layout.resize())
    else if (source === 'layout') rerender(<CouncilChamber council={council} askSeats={noSeats} layout="half-circle" />)
    else if (source === 'theme') await act(async () => {
      ink.mockReturnValue({ r: 20, g: 20, b: 20 })
      // Notify the theme observer without leaving a changed style behind.
      document.documentElement.setAttribute('style', document.documentElement.getAttribute('style') ?? '')
    })
    else document.dispatchEvent(new Event('visibilitychange'))
    // A streaming update before the queued frame must not postpone the forced redraw either.
    publish('thread-a', thread => ({ ...thread, messages: [{ id: 'm', role: 'assistant', text: 'Fair.', createdAt: '2026-11-02T10:00:01.000Z' }] }))
    const chosen = source === 'layout' ? 'half-circle' : 'long-table'
    rerender(<CouncilChamber council={council} askSeats={noSeats} layout={chosen} />)
    layout.flush()
    expect(draw).toHaveBeenCalledTimes(2)
    expect(draw.mock.calls.at(-1)![0].still).toBe(reduced)
    vi.advanceTimersByTime(100)
    layout.flush()
    expect(draw).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(25)
    layout.flush()
    expect(draw).toHaveBeenCalledTimes(reduced ? 2 : 3)
  })

  it.each(['system', 'setting'])('stops animation when reduced motion is turned on by the %s, and redraws state changes still', async source => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const media = Object.assign(new EventTarget(), { matches: false })
    vi.stubGlobal('matchMedia', () => media)
    const layout = withLayout()
    vi.spyOn(ChamberPainter.prototype, 'ready', 'get').mockReturnValue(true)
    const draw = vi.spyOn(ChamberPainter.prototype, 'draw').mockReturnValue(true)
    provide()
    const { rerender } = render(<CouncilChamber council={councilFixture({ stage: 'reviews' })} askSeats={noSeats} layout="half-circle" />)
    layout.flush()
    await act(async () => {
      if (source === 'system') { media.matches = true; media.dispatchEvent(new Event('change')) }
      else document.documentElement.dataset.reducedMotion = 'on'
    })
    layout.flush()
    expect(draw.mock.calls.at(-1)![0].still).toBe(true)
    const stopped = draw.mock.calls.length
    vi.advanceTimersByTime(1000)
    layout.flush()
    expect(draw).toHaveBeenCalledTimes(stopped)
    rerender(<CouncilChamber council={councilFixture({ stage: 'fairness', rows: [row('A', 'fairness', 'working')] })} askSeats={noSeats} layout="half-circle" />)
    layout.flush()
    expect(draw).toHaveBeenCalledTimes(stopped + 1)
    expect(draw.mock.calls.at(-1)![0]).toMatchObject({ still: true, flights: [] })
    vi.advanceTimersByTime(1000)
    layout.flush()
    expect(draw).toHaveBeenCalledTimes(stopped + 1)
    await act(async () => {
      if (source === 'system') { media.matches = false; media.dispatchEvent(new Event('change')) }
      else delete document.documentElement.dataset.reducedMotion
    })
    layout.flush()
    expect(draw.mock.calls.at(-1)![0].still).toBe(false)
    const resumed = draw.mock.calls.length
    vi.advanceTimersByTime(125)
    layout.flush()
    expect(draw).toHaveBeenCalledTimes(resumed + 1)
  })
})

describe('the chamber’s figures', () => {
  it('puts a button over each figure, left to right, that names its model, what it does and what a press does, and keeps the canvas from assistive technology', () => {
    withLayout()
    provide([
      { id: 'thread-a', ...running, activities: [{ id: 'x', turnId: 'turn', sequence: 1, kind: 'command', status: 'running', title: 'Run', command: 'git log -5' }] },
      { id: 'thread-b', ...running, messages: [{ id: 'm', role: 'assistant', text: 'Now.', createdAt: '2026-11-02T10:00:01.000Z' }] },
      { id: 'thread-c', requests: [{ id: 'r', kind: 'question', title: 'Keep them?' } as never] },
      { id: 'thread-chair' },
    ])
    const council = councilFixture({ stage: 'answers', rows: [row('A', 'answer', 'working'), row('B', 'answer', 'working'), row('C', 'answer', 'working')] })
    const { container } = render(<CouncilChamber council={council} askSeats={noSeats} layout="long-table" />)
    expect(container.querySelector('canvas')).toHaveAttribute('aria-hidden', 'true')
    // At the long table C sits furthest left, then A, the chair at the centre, and B.
    expect(screen.getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual([
      'C, Grok 4.7, needs your answer. Open its thread',
      'A, Opus 5.5, working: git log -5. Open its thread',
      'Chair, Wonder Full, listening. Open its thread',
      'B, GPT-6.1 Sol, writing its answer. Open its thread',
    ])
    const left = screen.getAllByRole('button').map(button => parseFloat(button.style.left))
    expect(left).toEqual([...left].sort((one, other) => one - other))
  })

  it('has no tab stop for a figure with no place on screen: none before it is laid out, and none in a chamber too small to draw', () => {
    provide()
    const council = councilFixture({ stage: 'answers', rows: [row('A', 'answer', 'working')] })
    render(<CouncilChamber council={council} askSeats={noSeats} layout="long-table" />)
    expect(screen.queryAllByRole('button')).toEqual([])
    cleanup()
    withLayout(1020, 6)
    render(<CouncilChamber council={council} askSeats={noSeats} layout="long-table" />)
    expect(screen.queryAllByRole('button')).toEqual([])
  })

  it('draws again for its own threads, and not for a thread elsewhere that changes', () => {
    const layout = withLayout()
    const { publish } = provide([{ id: 'thread-a', ...running, messages: [{ id: 'm', role: 'assistant', text: 'Wait.', createdAt: '2026-11-02T10:00:01.000Z' }] }, { id: 'elsewhere', ...running }])
    const council = councilFixture({ stage: 'answers', rows: [row('A', 'answer', 'working')] })
    const { rerender } = render(<CouncilChamber council={council} askSeats={noSeats} layout="long-table" />)
    layout.flush()
    const asked = layout.asked()
    publish('elsewhere', thread => ({ ...thread, messages: [{ id: 'x', role: 'assistant', text: 'Streaming elsewhere.', createdAt: '2026-11-02T10:00:02.000Z' }] }))
    rerender(<CouncilChamber council={council} askSeats={noSeats} layout="long-table" />)
    expect(layout.asked()).toBe(asked)
    publish('thread-a', thread => ({ ...thread, messages: [...thread.messages.slice(0, -1), { id: 'm', role: 'assistant', text: 'Wait until 0.2.', createdAt: '2026-11-02T10:00:01.000Z' }] }))
    rerender(<CouncilChamber council={council} askSeats={noSeats} layout="long-table" />)
    expect(layout.asked()).toBe(asked + 1)
  })

  it('keeps a finished Council’s scene and the Ask view still whatever the threads do', () => {
    const layout = withLayout()
    const { publish } = provide([{ id: 'thread-a', ...running }])
    const finished = councilFixture({ stage: 'done', rows: [row('A', 'answer', 'done')] }, { status: 'done' })
    const seats = { panelists: [undefined, undefined], chair: undefined }
    for (const council of [finished, null]) {
      const { rerender } = render(<CouncilChamber council={council} askSeats={seats} layout="half-circle" />)
      layout.flush()
      const asked = layout.asked()
      publish('thread-a', thread => ({ ...thread, messages: [{ id: 'y', role: 'assistant', text: 'More.', createdAt: '2026-11-02T10:00:03.000Z' }] }))
      rerender(<CouncilChamber council={council} askSeats={seats} layout="half-circle" />)
      expect(layout.asked()).toBe(asked)
      cleanup()
    }
  })

  it('opens a figure’s thread on a press', async () => {
    withLayout()
    const { command, navigate } = provide()
    render(<CouncilChamber council={councilFixture({ stage: 'answers', rows: [row('A', 'answer', 'done')] })} askSeats={noSeats} layout="half-circle" />)
    await userEvent.click(screen.getByRole('button', { name: 'A, Opus 5.5, done. Open its thread' }))
    expect(command).toHaveBeenCalledWith({ type: 'select-thread', threadId: 'thread-a' })
    expect(navigate).toHaveBeenCalledWith('threads')
  })

  it('reaches the figures from the keyboard and opens the focused thread with Enter', async () => {
    withLayout()
    const { command, navigate } = provide()
    render(<CouncilChamber council={councilFixture({})} askSeats={noSeats} layout="long-table" />)
    const user = userEvent.setup()
    await user.keyboard('{Tab}')
    const first = screen.getAllByRole('button')[0]!
    expect(first).toHaveFocus()
    expect(first).toHaveClass('council-chamber__figure', 'tt-focusable')
    await user.keyboard('{Enter}')
    expect(command).toHaveBeenCalledWith({ type: 'select-thread', threadId: 'thread-c' })
    expect(navigate).toHaveBeenCalledWith('threads')
  })

  it('asks for the Council’s threads’ histories while it shows them, and lets them go when it goes', () => {
    const { command } = provide()
    const { unmount } = render(<CouncilChamber council={councilFixture({})} askSeats={noSeats} layout="round-table" />)
    expect(command).toHaveBeenCalledWith({ type: 'observe-threads', threadIds: ['thread-a', 'thread-b', 'thread-c', 'thread-chair'] })
    unmount()
    expect(command).toHaveBeenLastCalledWith({ type: 'observe-threads', threadIds: [] })
  })

  it('has no buttons in the Ask view, where no thread has started, and asks for no history', () => {
    const { command } = provide()
    render(<CouncilChamber council={null} askSeats={{ panelists: [undefined, undefined], chair: undefined }} layout="long-table" />)
    expect(screen.queryAllByRole('button')).toEqual([])
    expect(command).not.toHaveBeenCalled()
  })

  it('shows the Council being worked, the newest of them, else the newest finished one until a new question is started', () => {
    const older = councilFixture({}, { id: '22222222-2222-4222-8222-222222222222', createdAt: '2026-11-01T10:00:00.000Z', status: 'waiting' })
    const newer = councilFixture({}, { createdAt: '2026-11-02T10:00:00.000Z' })
    expect(chamberCouncil([older, newer], false)).toBe(newer)
    // Another Council at work takes the chamber from a finished one, whatever the Ask form holds.
    expect(chamberCouncil([older, { ...newer, status: 'done' }], true)).toBe(older)
    const done = { ...newer, status: 'done' as const }
    expect(chamberCouncil([done, { ...older, status: 'settled' }], false)).toBe(done)
    expect(chamberCouncil([done, { ...older, status: 'settled' }], true)).toBeNull()
    // A stopped or settled newest Council gives the Ask view, never an older finished one.
    expect(chamberCouncil([{ ...newer, status: 'stopped' }, { ...older, status: 'done' }], false)).toBeNull()
    expect(chamberCouncil([{ ...newer, status: 'settled' }, { ...older, status: 'done' }], false)).toBeNull()
    expect(chamberCouncil(null, false)).toBeNull()
  })

  it('keeps a finished Council’s figures to open, and asks for none of their histories', () => {
    withLayout()
    const { command } = provide()
    render(<CouncilChamber council={councilFixture({ stage: 'done', rows: [row('A', 'answer', 'done')] }, { status: 'done' })} askSeats={noSeats} layout="long-table" />)
    expect(screen.getByRole('button', { name: 'Chair, Wonder Full, holding up the verdict. Open its thread' })).toBeInTheDocument()
    expect(command).not.toHaveBeenCalled()
  })
})
