// @vitest-environment jsdom
/**
 * What the sidebar renders on a thread switch and on a streaming chunk, counted rather than timed in default CI,
 * and timed with `SOTTO_PERF_BENCH=1`.
 *
 * With 200 open threads across 10 projects (plus a hidden room Watcher thread and a swarm lead with two angles,
 * with Owl's `sidebar-rail`, `needs-you-queue`, `thread-delegation`, `worker-swarms` and `thread-snooze` enabled):
 * - Switching the focused thread between two threads re-renders only the 2 rows whose selection changed, not all 200,
 *   does not build the collapsed rail while the sidebar is expanded, and does not re-run `organizeWorkspace` for a
 *   same-project switch even when Watcher filtering and thread-snooze are both on.
 * - Streaming a chunk on one thread re-renders only that thread's row (even with worker swarms on), never walks swarm
 *   angle `messages` when an angle updates, and runs `groupByStatus` at most once (not twice for `statusGroups` and `openOrder`).
 * - While the sidebar stands collapsed on Owl's rail, switching threads redraws only the 2 tiles whose selection
 *   changed (0 rail `rowStatus` calls) and streaming a chunk redraws only that thread's tile (1 rail `rowStatus` call).
 *
 *   PowerShell:  $env:SOTTO_PERF_BENCH = '1'; npx vitest run tests/perf/sidebarSwitchWork.perf.test.tsx --maxWorkers=1 --disable-console-intercept
 *   sh:          SOTTO_PERF_BENCH=1 npx vitest run tests/perf/sidebarSwitchWork.perf.test.tsx --maxWorkers=1 --disable-console-intercept
 */
import React, { Profiler, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultAgentConfiguration, EMPTY_AGENT_HOST, type AgentHostSnapshot, type AgentProject, type AgentState, type AgentThread } from '../../src/shared/agents'
import { DEFAULT_SETTINGS, type AppSettings } from '../../src/shared/settings'
import { share } from '../../src/renderer/src/agents/stateSharing'
import { useAgents } from '../../src/renderer/src/agents/AgentContext'
import { FOLDER_TOGGLES_KEY, folderKey } from '../../src/renderer/src/agents/ThreadSidebar'
import { ThreadsView } from '../../src/renderer/src/agents/ThreadsView'
import { ThreadDraftStore } from '../../src/renderer/src/agents/threadDraftStore'
import { SplitLayoutStore } from '../../src/renderer/src/agents/splitLayout'
import { useOptionalApp, type AppContextValue } from '../../src/renderer/src/state/AppContext'
import { agentContextFixture } from '../fixtures/agentContext'
import { median, PERF_BENCH, round } from '../fixtures/perfBench'

vi.mock('../../src/renderer/src/agents/AgentContext', () => ({ useAgents: vi.fn(), useOptionalAgents: vi.fn(() => null) }))
vi.mock('../../src/renderer/src/state/AppContext', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/renderer/src/state/AppContext')>(),
  useOptionalApp: vi.fn(),
}))

const counts = vi.hoisted(() => ({
  measuring: false,
  rowRenders: 0,
  railTileRenders: 0,
  rowStatusCalls: 0,
  rowStatusIds: [] as string[],
  organizeCalls: 0,
  groupByStatusCalls: 0,
}))

vi.mock('../../src/renderer/src/agents/RailTile', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/renderer/src/agents/RailTile')>()
  return {
    ...actual,
    RailTile: (props: Parameters<typeof actual.RailTile>[0]) => {
      if (counts.measuring) counts.railTileRenders += 1
      return actual.RailTile(props)
    },
  }
})

vi.mock('../../src/renderer/src/agents/ThreadWorkingCopy', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/renderer/src/agents/ThreadWorkingCopy')>()
  return {
    ...actual,
    describeWorkingCopy: (...args: Parameters<typeof actual.describeWorkingCopy>) => {
      if (counts.measuring) counts.rowRenders += 1
      return actual.describeWorkingCopy(...args)
    },
  }
})

vi.mock('../../src/renderer/src/agents/threadFacts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/renderer/src/agents/threadFacts')>()
  return {
    ...actual,
    rowStatus: (...args: Parameters<typeof actual.rowStatus>) => {
      if (counts.measuring) {
        counts.rowStatusCalls += 1
        counts.rowStatusIds.push(args[0].thread.id)
      }
      return actual.rowStatus(...args)
    },
    organizeWorkspace: (...args: Parameters<typeof actual.organizeWorkspace>) => {
      if (counts.measuring) counts.organizeCalls += 1
      return actual.organizeWorkspace(...args)
    },
    groupByStatus: (...args: Parameters<typeof actual.groupByStatus>) => {
      if (counts.measuring) counts.groupByStatusCalls += 1
      return actual.groupByStatus(...args)
    },
  }
})

const NOW = Date.parse('2026-12-05T18:30:00Z')
const PROJECT_COUNT = 10

function mockApp(grouping: AppSettings['threadListGrouping']): void {
  vi.mocked(useOptionalApp).mockReturnValue({
    navigation: 'threads',
    platform: 'win32',
    settings: { ...DEFAULT_SETTINGS, threadListGrouping: grouping },
    actions: { navigate: vi.fn() },
    update: {
      currentVersion: '0.1.44',
      phase: { phase: 'up-to-date' },
      checkedAt: null,
      owlFeatures: {
        watcher: true,
        'needs-you-queue': true,
        'sidebar-rail': true,
        'thread-delegation': true,
        'worker-swarms': true,
        'thread-snooze': true,
      },
    },
  } as unknown as AppContextValue)
}

function buildState(threadCount: number): AgentState {
  const projects: AgentProject[] = Array.from({ length: PROJECT_COUNT }, (_, index) => ({
    id: `project-${index}`,
    title: `Project ${index}`,
    path: `C:/workspace/project-${index}`,
    providerId: 'claude',
  }))
  const models: AgentHostSnapshot['models'] = [
    { id: 'claude:sonnet', name: 'Claude Sonnet', provider: 'Claude Code', providerId: 'claude', ready: true, defaultReasoningEffort: 'medium', reasoningEfforts: ['low', 'medium', 'high'] },
  ]
  const threads: AgentThread[] = Array.from({ length: threadCount }, (_, index) => {
    const projectIndex = index % PROJECT_COUNT
    const updatedAt = new Date(NOW - index * 60_000).toISOString()
    const messages = index < 4
      ? [
          { id: `u-${index}-1`, role: 'user' as const, text: `Inspect thread ${index}`, createdAt: updatedAt },
          { id: `a-${index}-1`, role: 'assistant' as const, text: `Reply for thread ${index}.`, createdAt: updatedAt },
        ]
      : []
    return {
      id: `thread-${index}`,
      title: `Thread ${index}`,
      projectId: projects[projectIndex]!.id,
      providerId: 'claude',
      modelId: 'claude:sonnet',
      status: index === 0 ? 'running' : 'idle',
      updatedAt,
      messages,
      requests: [],
      summary: { messageCount: 2, activityCount: 0, lastMessageAt: updatedAt },
      ...(index === 5 ? { swarm: { id: 'swarm-1', leadThreadId: 'thread-5', count: 2, done: 1, failed: 0, queued: 0 } } : {}),
    }
  })
  // Include a room Watcher thread (filtered by threadsPageState) and two swarm angles under thread-5.
  const watcherTime = new Date(NOW).toISOString()
  threads.push(
    {
      id: 'watcher-room',
      kind: 'watcher',
      title: 'Watcher',
      projectId: projects[0]!.id,
      providerId: 'claude',
      modelId: 'claude:sonnet',
      status: 'idle',
      updatedAt: watcherTime,
      messages: [],
      requests: [],
      summary: { messageCount: 0, activityCount: 0, lastMessageAt: watcherTime },
    },
    {
      id: 'swarm-angle-1',
      title: 'Angle 1',
      projectId: projects[5]!.id,
      providerId: 'claude',
      modelId: 'claude:sonnet',
      status: 'idle',
      updatedAt: watcherTime,
      messages: [],
      requests: [],
      delegatedBy: 'thread-5',
      swarm: { id: 'swarm-1', leadThreadId: 'thread-5', index: 0, count: 2, done: 1, failed: 0, queued: 0, state: 'answered' },
      summary: { messageCount: 0, activityCount: 0, lastMessageAt: watcherTime },
    },
    {
      id: 'swarm-angle-2',
      title: 'Angle 2',
      projectId: projects[5]!.id,
      providerId: 'claude',
      modelId: 'claude:sonnet',
      status: 'idle',
      updatedAt: watcherTime,
      messages: [],
      requests: [],
      delegatedBy: 'thread-5',
      swarm: { id: 'swarm-1', leadThreadId: 'thread-5', index: 1, count: 2, done: 1, failed: 0, queued: 0, state: 'answered' },
      summary: { messageCount: 0, activityCount: 0, lastMessageAt: watcherTime },
    },
  )
  return {
    configuration: { ...defaultAgentConfiguration(), enabled: true },
    connection: 'connected',
    host: {
      ...EMPTY_AGENT_HOST,
      hostId: 'laptop',
      connected: true,
      capabilities: { ...EMPTY_AGENT_HOST.capabilities, threads: true, submit: true, steer: true, interrupt: true, configureThread: true, skills: true },
      projects,
      models,
      threads,
    },
    activeThreadId: threads[1]!.id,
    activeProjectId: threads[1]!.projectId,
    draft: '',
    draftThreadId: null,
    draftAttachments: [],
    draftRequestId: null,
    threadDrafts: [],
    composing: false,
    globalLaneBusy: false,
    busyThreadIds: [],
    credentials: { reasoning: false, secure: false },
    reasoningAccounts: [],
    historyEnabled: true,
    notice: '',
    error: null,
  }
}

function streamChunkOnFirst(state: AgentState): AgentState {
  const nextThreads = state.host.threads.map((thread, index) => index === 0
    ? {
        ...thread,
        updatedAt: new Date(NOW + 1_000).toISOString(),
        messages: thread.messages.map((message, at) => at === thread.messages.length - 1 ? { ...message, text: `${message.text} word` } : message),
      }
    : thread)
  return share(state, { ...state, host: { ...state.host, threads: nextThreads } })
}

function openAllProjectFolders(): void {
  const keys = Array.from({ length: PROJECT_COUNT }, (_, index) => folderKey('open', `project-${index}`))
  sessionStorage.setItem(FOLDER_TOGGLES_KEY, JSON.stringify(keys))
}

interface MeasuredCounts {
  readonly rowRenders: number
  readonly railTileRenders: number
  readonly rowStatusCalls: number
  readonly rowStatusIds: readonly string[]
  readonly organizeCalls: number
  readonly groupByStatusCalls: number
}

function measure(work: () => void): MeasuredCounts {
  counts.rowRenders = 0
  counts.railTileRenders = 0
  counts.rowStatusCalls = 0
  counts.rowStatusIds = []
  counts.organizeCalls = 0
  counts.groupByStatusCalls = 0
  counts.measuring = true
  try {
    work()
    return {
      rowRenders: counts.rowRenders,
      railTileRenders: counts.railTileRenders,
      rowStatusCalls: counts.rowStatusCalls,
      rowStatusIds: [...counts.rowStatusIds],
      organizeCalls: counts.organizeCalls,
      groupByStatusCalls: counts.groupByStatusCalls,
    }
  } finally {
    counts.measuring = false
  }
}

function stubDom(): void {
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
  const canvas = HTMLCanvasElement.prototype.getContext
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, ...args: Parameters<typeof canvas>) {
    return (canvas.apply(this, args) ?? { font: '', measureText: (text: string) => ({ width: text.length * 7 }) }) as never
  } as typeof canvas)
}

beforeEach(() => {
  vi.mocked(useOptionalApp).mockReset()
  sessionStorage.removeItem(FOLDER_TOGGLES_KEY)
  localStorage.removeItem('sotto.threadWorkspace.sidebar')
  stubDom()
})

afterEach(() => {
  counts.measuring = false
  cleanup()
  sessionStorage.removeItem(FOLDER_TOGGLES_KEY)
  localStorage.removeItem('sotto.threadWorkspace.sidebar')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('sidebar work budget on thread switches and streaming updates', () => {

  it('re-renders only the two changed rows on a status-group switch and avoids expanded rail and double sort work', () => {
    mockApp('status')
    let state = buildState(200)
    const command = vi.fn(async () => state)
    const store = new ThreadDraftStore(command)
    store.receive(state)
    vi.mocked(useAgents).mockImplementation(() => agentContextFixture(state, command, { threadDrafts: store }))

    const layoutStore = new SplitLayoutStore()
    const view = (): ReactNode => <ThreadsView now={NOW} layoutStore={layoutStore} paneAreaWidth={1200} paneAreaHeight={800} />
    const rendered = render(view())

    // Same-project switch between thread-1 and thread-11 (both in project-1, both in Recent, with Watcher present).
    const sameProjectTarget = state.host.threads[11]!
    const sameProjectSwitch = measure(() => {
      state = share(state, { ...state, activeThreadId: sameProjectTarget.id, activeProjectId: sameProjectTarget.projectId })
      act(() => { rendered.rerender(view()) })
    })

    // Cross-project switch to thread-2 (project-2, also in Recent).
    const crossProjectTarget = state.host.threads[2]!
    const crossProjectSwitch = measure(() => {
      state = share(state, { ...state, activeThreadId: crossProjectTarget.id, activeProjectId: crossProjectTarget.projectId })
      act(() => { rendered.rerender(view()) })
    })

    // Streaming chunk on thread-0 (in Working now): touches only thread-0 even with worker swarms on.
    const streamChunk = measure(() => {
      state = streamChunkOnFirst(state)
      act(() => { rendered.rerender(view()) })
    })

    if (PERF_BENCH) {
      console.info(`sidebar status counts: ${JSON.stringify({ sameProjectSwitch, crossProjectSwitch, streamChunk })}`)
    }

    expect(sameProjectSwitch.rowRenders).toBeLessThanOrEqual(2)
    expect(sameProjectSwitch.rowStatusCalls).toBeLessThanOrEqual(2)
    expect(sameProjectSwitch.rowStatusIds).toEqual(['thread-1', 'thread-11'])
    expect(sameProjectSwitch.organizeCalls).toBe(0)
    expect(sameProjectSwitch.groupByStatusCalls).toBe(0)

    expect(crossProjectSwitch.rowRenders).toBeLessThanOrEqual(2)
    expect(crossProjectSwitch.rowStatusCalls).toBeLessThanOrEqual(2)
    expect(crossProjectSwitch.rowStatusIds).toEqual(['thread-2', 'thread-11'])

    expect(streamChunk.rowRenders).toBeLessThanOrEqual(1)
    expect(streamChunk.rowStatusCalls).toBeLessThanOrEqual(1)
    expect(streamChunk.rowStatusIds).toEqual(['thread-0'])
    expect(streamChunk.groupByStatusCalls).toBeLessThanOrEqual(1)
  })

  it('re-renders only the two changed rows on a project-folder switch and only the streaming thread on a chunk', () => {
    mockApp('project')
    openAllProjectFolders()
    let state = buildState(200)
    const command = vi.fn(async () => state)
    const store = new ThreadDraftStore(command)
    store.receive(state)
    vi.mocked(useAgents).mockImplementation(() => agentContextFixture(state, command, { threadDrafts: store }))

    const layoutStore = new SplitLayoutStore()
    const view = (): ReactNode => <ThreadsView now={NOW} layoutStore={layoutStore} paneAreaWidth={1200} paneAreaHeight={800} />
    const rendered = render(view())

    // Cross-project switch from thread-1 (project-1) to thread-2 (project-2).
    const target = state.host.threads[2]!
    const folderSwitch = measure(() => {
      state = share(state, { ...state, activeThreadId: target.id, activeProjectId: target.projectId })
      act(() => { rendered.rerender(view()) })
    })

    // Streaming chunk on thread-0 (project-0): other 9 open folders and 199 rows stay untouched even with swarms on.
    const streamChunk = measure(() => {
      state = streamChunkOnFirst(state)
      act(() => { rendered.rerender(view()) })
    })

    if (PERF_BENCH) {
      console.info(`sidebar project counts: ${JSON.stringify({ folderSwitch, streamChunk })}`)
    }

    expect(folderSwitch.rowRenders).toBeLessThanOrEqual(2)
    expect(folderSwitch.rowStatusCalls).toBeLessThanOrEqual(2)
    expect(folderSwitch.rowStatusIds).toEqual(['thread-1', 'thread-2'])

    expect(streamChunk.rowRenders).toBeLessThanOrEqual(1)
    expect(streamChunk.rowStatusCalls).toBeLessThanOrEqual(1)
    expect(streamChunk.rowStatusIds).toEqual(['thread-0'])
  })

  it('redraws only changed tiles on the collapsed Owl rail for switches and streaming chunks', () => {
    mockApp('status')
    let state = buildState(200)
    const command = vi.fn(async () => state)
    const store = new ThreadDraftStore(command)
    store.receive(state)
    vi.mocked(useAgents).mockImplementation(() => agentContextFixture(state, command, { threadDrafts: store }))

    const layoutStore = new SplitLayoutStore()
    const view = (): ReactNode => <ThreadsView now={NOW} layoutStore={layoutStore} paneAreaWidth={1200} paneAreaHeight={800} />
    const rendered = render(view())
    act(() => { screen.getByRole('button', { name: 'Collapse sidebar' }).click() })

    // Same-project switch on the collapsed rail touches only the 2 tiles whose selection changed and calls rowStatus 0 times.
    const sameProjectTarget = state.host.threads[11]!
    const railSwitch = measure(() => {
      state = share(state, { ...state, activeThreadId: sameProjectTarget.id, activeProjectId: sameProjectTarget.projectId })
      act(() => { rendered.rerender(view()) })
    })

    // Streaming chunk on thread-0 updates only thread-0's rail tile and calls rowStatus once.
    const railStream = measure(() => {
      state = streamChunkOnFirst(state)
      act(() => { rendered.rerender(view()) })
    })

    if (PERF_BENCH) {
      console.info(`sidebar collapsed rail counts: ${JSON.stringify({ railSwitch, railStream })}`)
    }

    // SidebarFrame keeps the expanded list mounted with `hidden` while collapsed so expanding preserves state:
    // switching updates only the 2 changed rail tiles (0 rail rowStatus calls) and the 2 hidden rows.
    expect(railSwitch.railTileRenders).toBeLessThanOrEqual(2)
    expect(railSwitch.rowRenders).toBeLessThanOrEqual(2)
    expect(railSwitch.rowStatusCalls).toBeLessThanOrEqual(2)
    expect(railSwitch.rowStatusIds).toEqual(['thread-1', 'thread-11'])
    expect(railSwitch.organizeCalls).toBe(0)

    // Streaming updates only thread-0's rail tile (1 rail rowStatus call) and thread-0's hidden row (1 rowStatus call).
    expect(railStream.railTileRenders).toBeLessThanOrEqual(1)
    expect(railStream.rowRenders).toBeLessThanOrEqual(1)
    expect(railStream.rowStatusCalls).toBeLessThanOrEqual(2)
    expect(railStream.rowStatusIds).toEqual(['thread-0', 'thread-0'])
  })

  it('updates only the swarm lead row without walking swarm angle messages when an angle streams', () => {
    mockApp('status')
    let state = buildState(200)
    const command = vi.fn(async () => state)
    const store = new ThreadDraftStore(command)
    store.receive(state)
    vi.mocked(useAgents).mockImplementation(() => agentContextFixture(state, command, { threadDrafts: store }))

    const layoutStore = new SplitLayoutStore()
    const view = (): ReactNode => <ThreadsView now={NOW} layoutStore={layoutStore} paneAreaWidth={1200} paneAreaHeight={800} />
    const rendered = render(view())

    // Build an updated swarm-angle-1 thread with older messages whose `text` getter detects any O(messages) structural walk.
    let olderMessageReads = 0
    const angleUpdatedAt = new Date(NOW + 2_000).toISOString()
    const olderMessages: AgentThread['messages'] = Array.from({ length: 20 }, (_, index) => {
      const message = { id: `angle-old-${index}`, role: 'assistant' as const, text: `Older step ${index}`, createdAt: angleUpdatedAt }
      Object.defineProperty(message, 'text', {
        enumerable: true,
        configurable: true,
        get() {
          olderMessageReads += 1
          return `Older step ${index}`
        },
      })
      return message
    })
    const updatedAngle: AgentThread = {
      ...state.host.threads.find(thread => thread.id === 'swarm-angle-1')!,
      status: 'running',
      updatedAt: angleUpdatedAt,
      messages: [
        ...olderMessages,
        { id: 'angle-u', role: 'user', text: 'Run slice', createdAt: angleUpdatedAt },
        { id: 'angle-a', role: 'assistant', text: 'Working on slice', createdAt: angleUpdatedAt },
      ],
    }
    const nextThreads = state.host.threads.map(thread => thread.id === 'swarm-angle-1' ? updatedAngle : thread)
    state = { ...state, host: { ...state.host, threads: nextThreads } }

    const angleStream = measure(() => {
      act(() => { rendered.rerender(view()) })
    })

    // Swarm angle updates must preserve identity without deep-walking the angle's message history.
    expect(olderMessageReads).toBe(0)
    expect(angleStream.rowRenders).toBeLessThanOrEqual(1)
    expect(angleStream.rowStatusCalls).toBeLessThanOrEqual(1)
    expect(angleStream.rowStatusIds).toEqual(['thread-5'])
  })
})

describe.skipIf(!PERF_BENCH)('sidebar switch wall-clock benchmark (requires SOTTO_PERF_BENCH=1)', () => {

  it('times 15 switches with 500 open rows in status-group mode', () => {
    mockApp('status')
    let state = buildState(500)
    const first = state.host.threads[1]!
    const second = state.host.threads[11]!
    const command = vi.fn(async () => state)
    const store = new ThreadDraftStore(command)
    store.receive(state)
    vi.mocked(useAgents).mockImplementation(() => agentContextFixture(state, command, { threadDrafts: store }))

    const layoutStore = new SplitLayoutStore()
    let reactMs = 0
    const view = (): ReactNode => (
      <Profiler id="threads" onRender={(_id, _phase, actualDuration) => { reactMs += actualDuration }}>
        <ThreadsView now={NOW} layoutStore={layoutStore} paneAreaWidth={1200} paneAreaHeight={800} />
      </Profiler>
    )
    const rendered = render(view())

    const samples: number[] = []
    const WARMUP = 5
    const ITERATIONS = 15
    for (let index = 0; index < WARMUP + ITERATIONS; index += 1) {
      if (index === WARMUP) reactMs = 0
      const target = index % 2 === 0 ? second : first
      const next = { ...state, activeThreadId: target.id, activeProjectId: target.projectId }
      const started = performance.now()
      state = share(state, next)
      act(() => { flushSync(() => { rendered.rerender(view()) }) })
      const elapsed = performance.now() - started
      if (index >= WARMUP) samples.push(elapsed)
    }

    console.info(`sidebar 500-row status switch: median ${round(median(samples), 2)} ms (min ${round(Math.min(...samples), 2)}, max ${round(Math.max(...samples), 2)}) | react ${round(reactMs / ITERATIONS, 2)} ms/switch`)
    expect(samples).toHaveLength(ITERATIONS)
  })
})
