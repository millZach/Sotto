// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import React from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SWARM_BOARD_MAX_SCREENSHOTS, emptyAntigravitySwarmBoard, type AntigravitySwarmBoard, type AntigravitySwarmBridge } from '../../../../src/shared/antigravitySwarm'
import { useOptionalApp, type AppContextValue } from '../../../../src/renderer/src/state/AppContext'
import { SwarmSurface } from '../../../../src/renderer/src/tools/SwarmSurface'
import { SwarmHeaderBadge } from '../../../../src/renderer/src/tools/SwarmHeaderBadge'
import { MAX_CACHED_SWARM_IMAGES, SwarmBoardStore, effectiveSwarmWorkingCount } from '../../../../src/renderer/src/tools/swarmBoardStore'
import { ToolsPanel } from '../../../../src/renderer/src/tools/ToolsPanel'
import { ToolsPanelStore } from '../../../../src/renderer/src/tools/toolsPanelStore'
import { threadsStateFixture } from '../../../fixtures/renderer/liveAgentState'
import { owlFeaturesForTrack } from '../../../../src/shared/owlFeatures'

vi.mock('../../../../src/renderer/src/state/AppContext', () => ({ useOptionalApp: vi.fn() }))

afterEach(() => { cleanup(); vi.mocked(useOptionalApp).mockReset() })

const SAMPLE_BOARD: AntigravitySwarmBoard = {
  threadId: 'agy-thread-1',
  source: 'disk',
  swarmId: '13b161ed-39d5-4476-b680-e107b759ef26',
  title: 'City Physics Milestone',
  createdAt: '2026-11-30T10:00:00Z',
  goal: {
    title: 'Build 10-building WebGPU city physics',
    line: 'Solver, renderer, and RTX verification at 60 fps.',
  },
  groups: [
    { id: 't-core', title: 'Solver & Renderer', goal: 'Zero-copy WebGPU physics.', tasks: ['solver', 'renderer'], status: 'working' },
    { id: 't-proof', title: 'GPU Verification', goal: 'Confirm zero floating chunks.', tasks: ['verifier'], status: 'done' },
  ],
  members: [
    { name: 'coordinator', role: 'coordinator', state: 'waiting', model: 'gemini-4-neon-high', lastReadSeq: 3 },
    { name: 'solver', role: 'worker', state: 'working', model: 'gemini-4-neon-xhigh', workspaceMode: 'share', task: 'Implement WGSL broadphase', latestActivity: 'Broadphase compiles cleanly', latestActivitySeq: 2 },
    { name: 'renderer', role: 'worker', state: 'waiting', model: 'gemini-4-neon-high', task: 'Hook up instanced meshes' },
    { name: 'verifier', role: 'worker', state: 'waiting', model: 'gemini-4-neon-high', task: 'Run RTX verification', latestActivity: '60 fps confirmed', latestActivitySeq: 3 },
    { name: 'old-worker', role: 'worker', state: 'killed', model: 'gemini-4-neon-high', task: 'Deprecated spike' },
  ],
  channels: [
    { name: 'main', topic: 'Cross-area' },
    { name: 'gpu', topic: 'Shaders' },
  ],
  messages: [
    { seq: 1, agent: 'coordinator', text: '@solver Build WGSL broadphase and narrowphase.', time: '10:00:05', kind: 'brief', channel: 'gpu', mentions: ['solver'] },
    { seq: 2, agent: 'solver', text: '@verifier Ready for first test run.', time: '10:02:10', channel: 'gpu', mentions: ['verifier'] },
    { seq: 3, agent: 'verifier', text: '@coordinator [done] Verified 60 fps with zero floating chunks.', time: '10:05:00', channel: 'main', mentions: ['coordinator'], isDone: true },
  ],
  totalMessages: 3,
  screenshots: [
    { id: 'aabbccdd1122334455667788', seq: 3, agent: 'verifier', caption: 'Settled 10k pile at 60 fps', fileName: 'm1-04.png', time: '10:05:00', available: true },
  ],
  counts: { total: 5, workers: 4, working: 1, waiting: 3, stopped: 0, killed: 1 },
  updatedAt: '2026-11-30T10:05:01Z',
}

function makeBridge(board: AntigravitySwarmBoard = SAMPLE_BOARD): AntigravitySwarmBridge {
  return {
    read: vi.fn(async () => board),
    image: vi.fn(async ({ screenshotId }) => ({
      screenshotId,
      mimeType: 'image/png' as const,
      dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      width: 1,
      height: 1,
    })),
  }
}

function setOwl(enabled: boolean): void {
  vi.mocked(useOptionalApp).mockReturnValue({
    update: {
      currentVersion: enabled ? '0.1.44-owl.1' : '0.1.44',
      phase: { phase: 'up-to-date' },
      checkedAt: null,
      owlFeatures: { ...owlFeaturesForTrack(enabled ? 'owl' : 'stable'), 'antigravity-swarm-board': enabled },
    },
  } as unknown as AppContextValue)
}

describe('SwarmSurface', () => {
  it('renders goal, work groups, roster states, expandable details, board filters, and screenshot lightbox', async () => {
    const user = userEvent.setup()
    const store = new SwarmBoardStore()
    const bridge = makeBridge()

    render(<SwarmSurface threadId="agy-thread-1" store={store} bridge={bridge} />)

    expect(await screen.findByText('Build 10-building WebGPU city physics')).toBeInTheDocument()
    expect(screen.getByText('Solver & Renderer')).toBeInTheDocument()
    expect(screen.getByText('GPU Verification')).toBeInTheDocument()

    // Active members appear in the main roster; killed members sit inside collapsible disclosure.
    const solverButton = screen.getByRole('button', { name: /solver/i })
    expect(solverButton).toHaveAttribute('aria-expanded', 'false')
    await user.click(solverButton)
    expect(solverButton).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Broadphase compiles cleanly')).toBeInTheDocument()
    // Escape collapses the member details and returns focus.
    await user.keyboard('{Escape}')
    expect(solverButton).toHaveAttribute('aria-expanded', 'false')
    expect(solverButton).toHaveFocus()

    // Killed member disclosure.
    expect(screen.getByText('Killed (1)')).toBeInTheDocument()

    // Switch to Board tab and filter by Briefs & done.
    await user.click(screen.getByRole('tab', { name: /Board/i }))
    expect(screen.getByText(/Build WGSL broadphase/)).toBeInTheDocument()
    expect(screen.getByText(/Ready for first test run/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Briefs & done' }))
    expect(screen.queryByText(/Ready for first test run/)).not.toBeInTheDocument()
    expect(screen.getByText(/Verified 60 fps/)).toBeInTheDocument()

    // Switch to Timeline tab and open accessible lightbox.
    await user.click(screen.getByRole('tab', { name: /Timeline/i }))
    const thumbButton = await screen.findByRole('button', { name: /Preview screenshot: Settled 10k pile at 60 fps/i })
    await user.click(thumbButton)
    const dialog = screen.getByRole('dialog', { name: /Screenshot preview/i })
    expect(within(dialog).getByRole('img', { name: 'Settled 10k pile at 60 fps' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shows a clear empty state when no swarm has run in the thread yet', async () => {
    const store = new SwarmBoardStore()
    const bridge = makeBridge(emptyAntigravitySwarmBoard('agy-empty'))
    render(<SwarmSurface threadId="agy-empty" store={store} bridge={bridge} />)
    expect(await screen.findByText('No swarm running in this thread yet.')).toBeInTheDocument()
  })

  it('shows an error notice with retry when reading the board fails', async () => {
    const user = userEvent.setup()
    const store = new SwarmBoardStore()
    const read = vi.fn<AntigravitySwarmBridge['read']>()
      .mockRejectedValueOnce(new Error('Host unreachable'))
      .mockResolvedValueOnce(SAMPLE_BOARD)
    const bridge: AntigravitySwarmBridge = { read, image: vi.fn(async () => null) }

    render(<SwarmSurface threadId="agy-thread-1" store={store} bridge={bridge} />)
    expect(await screen.findByText('Could not load the swarm board.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Build 10-building WebGPU city physics')).toBeInTheDocument()
  })
})

describe('SwarmHeaderBadge and ToolsPanel integration', () => {
  it('shows the header badge for an Antigravity thread with an active swarm and opens Tools › Swarm', async () => {
    const user = userEvent.setup()
    const panelStore = new ToolsPanelStore()
    const bridge = makeBridge()
    setOwl(true)

    render(
      <SwarmHeaderBadge
        thread={{ id: 'agy-thread-1', providerId: 'antigravity', status: 'running', activityCount: 2 }}
        panelStore={panelStore}
        bridge={bridge}
      />,
    )

    const chip = await screen.findByRole('button', { name: /Open Swarm board: Swarm · 1 working/i })
    await user.click(chip)
    expect(panelStore.getSnapshot()).toMatchObject({ open: true, surface: 'swarm' })
  })

  it('hides the Swarm rail tab when the Owl feature is off or on non-Antigravity threads, and shows it on Antigravity threads', async () => {
    const state = threadsStateFixture()
    const thread = state.host.threads[0]!
    const agyState = {
      ...state,
      host: {
        ...state.host,
        threads: [{ ...thread, id: 'agy-thread-1', providerId: 'antigravity' as const }],
      },
    }
    const panelStore = new ToolsPanelStore()
    panelStore.setOpen(true)
    panelStore.setSurface('swarm')
    const bridge = makeBridge()

    setOwl(true)
    const { rerender } = render(
      <ToolsPanel focusedThreadId="agy-thread-1" state={agyState} store={panelStore} antigravitySwarm={bridge} />,
    )

    expect(screen.getByRole('tab', { name: 'Swarm board' })).toBeInTheDocument()
    expect(await screen.findByText('Build 10-building WebGPU city physics')).toBeInTheDocument()

    // With Owl feature off (stable), the Swarm rail tab disappears.
    setOwl(false)
    rerender(
      <ToolsPanel focusedThreadId="agy-thread-1" state={agyState} store={panelStore} antigravitySwarm={bridge} />,
    )
    expect(screen.queryByRole('tab', { name: 'Swarm board' })).not.toBeInTheDocument()
  })

  it('shows a graceful upgrade notice for a paired-host Antigravity thread whose host lacks antigravity-swarm-board', () => {
    const state = threadsStateFixture()
    const thread = state.host.threads[0]!
    const hostId = '11111111-2222-3333-4444-555555555555'
    const remoteState = {
      ...state,
      connections: [{ hostId, name: 'forge', kind: 'remote' as const, connected: true }],
      host: {
        ...state.host,
        threads: [{ ...thread, id: `${hostId}:agy-remote`, providerId: 'antigravity' as const, remoteHost: true, hostId, hostLabel: 'forge' }],
      },
    }
    const panelStore = new ToolsPanelStore()
    panelStore.setOpen(true)
    panelStore.setSurface('swarm')
    setOwl(true)

    render(
      <ToolsPanel focusedThreadId={`${hostId}:agy-remote`} state={remoteState} store={panelStore} antigravitySwarm={makeBridge()} />,
    )

    expect(screen.getByText('This host does not show its swarm board here.')).toBeInTheDocument()
    expect(screen.getByText(/Update Sotto on forge/)).toBeInTheDocument()
  })

  it('keeps at least SWARM_BOARD_MAX_SCREENSHOTS cached images without evicting mounted Timeline tiles (SBB-2955-L1)', async () => {
    expect(MAX_CACHED_SWARM_IMAGES).toBeGreaterThanOrEqual(SWARM_BOARD_MAX_SCREENSHOTS)
    const store = new SwarmBoardStore()
    const imageSpy = vi.fn(async ({ screenshotId }: { threadId: string; screenshotId: string }) => ({
      screenshotId,
      mimeType: 'image/png' as const,
      dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      width: 1,
      height: 1,
    }))
    const bridge: AntigravitySwarmBridge = { read: vi.fn(async () => SAMPLE_BOARD), image: imageSpy }
    for (let i = 0; i < SWARM_BOARD_MAX_SCREENSHOTS; i++) {
      await store.loadImage('t-many', `a${String(i).padStart(15, '0')}`, bridge)
    }
    expect(imageSpy).toHaveBeenCalledTimes(SWARM_BOARD_MAX_SCREENSHOTS)
    // First tile is still cached — re-loading it makes zero extra bridge calls.
    expect(store.imageState('t-many', 'a000000000000000').status).toBe('ready')
    await store.loadImage('t-many', 'a000000000000000', bridge)
    expect(imageSpy).toHaveBeenCalledTimes(SWARM_BOARD_MAX_SCREENSHOTS)
  })

  it('degrades stale working state and stops aggressive 4s badge polling on failed silent refresh or idle ACP fallback (SBB-2955-L3, SBB-2955-N3)', async () => {
    vi.useFakeTimers()
    try {
      setOwl(true)
      const store = new SwarmBoardStore()
      const panelStore = new ToolsPanelStore()
      let shouldFail = false
      const readSpy = vi.fn(async () => {
        if (shouldFail) throw new Error('Host disconnected')
        return SAMPLE_BOARD
      })
      const bridge: AntigravitySwarmBridge = { read: readSpy, image: vi.fn(async () => null) }

      render(
        <SwarmHeaderBadge
          thread={{ id: 'agy-offline', providerId: 'antigravity', status: 'running' }}
          store={store}
          panelStore={panelStore}
          bridge={bridge}
        />,
      )
      await vi.advanceTimersByTimeAsync(0)
      expect(screen.getByRole('button', { name: /Swarm · 1 working/i })).toBeInTheDocument()
      expect(effectiveSwarmWorkingCount(store.thread('agy-offline'))).toBe(1)

      // Next 4s poll fails (e.g. paired host goes offline): badge clears stale "1 working" and stops polling every 4s.
      shouldFail = true
      await vi.advanceTimersByTimeAsync(4_000)
      expect(effectiveSwarmWorkingCount(store.thread('agy-offline'))).toBe(0)
      expect(screen.getByRole('button', { name: /Swarm · 5 members/i })).toBeInTheDocument()
      const callsAfterError = readSpy.mock.calls.length
      await vi.advanceTimersByTimeAsync(12_000)
      expect(readSpy.mock.calls.length).toBe(callsAfterError)

      // ACP-only fallback board while thread is idle does not poll every 4s.
      const acpStore = new SwarmBoardStore()
      const acpRead = vi.fn(async () => ({ ...SAMPLE_BOARD, source: 'acp' as const }))
      render(
        <SwarmHeaderBadge
          thread={{ id: 'agy-acp-idle', providerId: 'antigravity', status: 'idle' }}
          store={acpStore}
          panelStore={panelStore}
          bridge={{ read: acpRead, image: vi.fn(async () => null) }}
        />,
      )
      await vi.advanceTimersByTimeAsync(0)
      expect(acpRead).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(12_000)
      expect(acpRead).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
