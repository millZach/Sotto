/**
 * What the transcript and activity pipeline does on a streaming text chunk, an activity update, and a writing
 * transition, counted rather than timed in default CI, and timed with `SOTTO_PERF_BENCH=1`.
 *
 * With 40 finished turns (each holding tool, command, file-change with diff, reasoning, and lifecycle records)
 * plus 1 live running turn with open steps:
 * - A text streaming chunk on the live reply must not re-run `placeActivities`, must not re-render finished turns
 *   (`turnChanges`, `workHeadline`, `workSummary`), must not re-render `LiveActivity`'s `ActivityGroupView`
 *   (`groupSummary`, `nestActivities`), and must re-render only the streaming `MessageContent`.
 * - An activity streaming update on the live turn must not re-render the 40 finished turns (`turnChanges`,
 *   `diffLineCounts`, `workHeadline`, `workSummary` stay 0 for finished turns).
 * - A `writing` transition (tool step → streaming reply) must not re-render the 40 finished turns.
 *
 *   PowerShell:  $env:SOTTO_PERF_BENCH = '1'; npx vitest run tests/perf/transcriptStreamingWork.perf.test.tsx --maxWorkers=1 --disable-console-intercept
 *   sh:          SOTTO_PERF_BENCH=1 npx vitest run tests/perf/transcriptStreamingWork.perf.test.tsx --maxWorkers=1 --disable-console-intercept
 */
import React, { Profiler, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentActivity } from '../../src/shared/agentActivity'
import { defaultAgentConfiguration, EMPTY_AGENT_HOST, type AgentMessage, type AgentState, type AgentThread } from '../../src/shared/agents'
import { DEFAULT_SETTINGS } from '../../src/shared/settings'
import { share } from '../../src/renderer/src/agents/stateSharing'
import { clearSettledReplies, ThreadTranscript } from '../../src/renderer/src/agents/ThreadTranscript'
import { describeThreads } from '../../src/renderer/src/agents/threadFacts'
import { ThreadDraftStore } from '../../src/renderer/src/agents/threadDraftStore'
import { useOptionalApp, type AppContextValue } from '../../src/renderer/src/state/AppContext'
import { median, PERF_BENCH, round } from '../fixtures/perfBench'

vi.mock('../../src/renderer/src/state/AppContext', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/renderer/src/state/AppContext')>(),
  useOptionalApp: vi.fn(),
}))

const counts = vi.hoisted(() => ({
  measuring: false,
  placeActivities: 0,
  splitTurns: 0,
  turnChanges: 0,
  diffLineCounts: 0,
  workHeadline: 0,
  workSummary: 0,
  groupSummary: 0,
  nestActivities: 0,
  activityInput: 0,
  messageContents: 0,
}))

vi.mock('../../src/renderer/src/agents/threadActivityView', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/renderer/src/agents/threadActivityView')>()
  return {
    ...actual,
    placeActivities: (...args: Parameters<typeof actual.placeActivities>) => {
      if (counts.measuring) counts.placeActivities += 1
      return actual.placeActivities(...args)
    },
    splitTurns: (...args: Parameters<typeof actual.splitTurns>) => {
      if (counts.measuring) counts.splitTurns += 1
      return actual.splitTurns(...args)
    },
    turnChanges: (...args: Parameters<typeof actual.turnChanges>) => {
      if (counts.measuring) counts.turnChanges += 1
      return actual.turnChanges(...args)
    },
    diffLineCounts: (...args: Parameters<typeof actual.diffLineCounts>) => {
      if (counts.measuring) counts.diffLineCounts += 1
      return actual.diffLineCounts(...args)
    },
    workHeadline: (...args: Parameters<typeof actual.workHeadline>) => {
      if (counts.measuring) counts.workHeadline += 1
      return actual.workHeadline(...args)
    },
    workSummary: (...args: Parameters<typeof actual.workSummary>) => {
      if (counts.measuring) counts.workSummary += 1
      return actual.workSummary(...args)
    },
    groupSummary: (...args: Parameters<typeof actual.groupSummary>) => {
      if (counts.measuring) counts.groupSummary += 1
      return actual.groupSummary(...args)
    },
    nestActivities: (...args: Parameters<typeof actual.nestActivities>) => {
      if (counts.measuring) counts.nestActivities += 1
      return actual.nestActivities(...args)
    },
    activityInput: (...args: Parameters<typeof actual.activityInput>) => {
      if (counts.measuring) counts.activityInput += 1
      return actual.activityInput(...args)
    },
  }
})

vi.mock('../../src/renderer/src/agents/MessageContent', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/renderer/src/agents/MessageContent')>()
  const Inner = actual.MessageContent
  const Tracked = React.memo(function TrackedMessageContent(props: React.ComponentProps<typeof Inner>) {
    if (counts.measuring) counts.messageContents += 1
    return <Inner {...props} />
  })
  return { ...actual, MessageContent: Tracked }
})

const NOW = Date.parse('2026-12-06T08:00:00Z')

function mockApp(): void {
  vi.mocked(useOptionalApp).mockReturnValue({
    navigation: 'threads',
    platform: 'win32',
    settings: { ...DEFAULT_SETTINGS },
    actions: { navigate: vi.fn() },
    update: {
      currentVersion: '0.1.44',
      phase: { phase: 'up-to-date' },
      checkedAt: null,
      owlFeatures: {
        watcher: true,
        'message-scrubber': true,
        'quiet-browser': true,
        'inline-media': true,
        'thread-delegation': true,
      },
    },
  } as unknown as AppContextValue)
}

function buildLongStreamingState(finishedTurns: number, liveHasReply = true): AgentState {
  const messages: AgentMessage[] = []
  const activities: AgentActivity[] = []
  let seq = 1
  const baseMs = NOW - (finishedTurns + 5) * 60_000

  for (let turn = 0; turn < finishedTurns; turn += 1) {
    const t0 = baseMs + turn * 60_000
    const userId = `u-${turn}`
    const replyId = `a-${turn}`
    const turnId = `turn-${turn}`
    messages.push(
      { id: userId, role: 'user', text: `Check module ${turn} and update its tests.`, createdAt: new Date(t0).toISOString() },
      { id: replyId, role: 'assistant', text: `Updated module ${turn} and verified the unit tests.`, createdAt: new Date(t0 + 25_000).toISOString() },
    )
    activities.push(
      {
        id: `act-${turn}-turn`,
        turnId,
        afterMessageId: userId,
        sequence: seq++,
        kind: 'turn',
        status: 'completed',
        title: 'Turn',
        startedAt: new Date(t0 + 1_000).toISOString(),
        completedAt: new Date(t0 + 25_000).toISOString(),
        durationMs: 24_000,
      },
      {
        id: `act-${turn}-reason`,
        turnId,
        afterMessageId: userId,
        sequence: seq++,
        kind: 'reasoning',
        status: 'completed',
        title: 'Reasoning summary',
        text: `**Inspecting module ${turn}**\nChecking call sites and tests.`,
        startedAt: new Date(t0 + 2_000).toISOString(),
        completedAt: new Date(t0 + 5_000).toISOString(),
        durationMs: 3_000,
      },
      {
        id: `act-${turn}-read`,
        turnId,
        afterMessageId: userId,
        sequence: seq++,
        kind: 'tool',
        status: 'completed',
        title: 'Read',
        text: JSON.stringify({ file_path: `src/module-${turn}.ts` }),
        startedAt: new Date(t0 + 5_000).toISOString(),
        completedAt: new Date(t0 + 7_000).toISOString(),
        durationMs: 2_000,
      },
      {
        id: `act-${turn}-edit`,
        turnId,
        afterMessageId: userId,
        sequence: seq++,
        kind: 'file-change',
        status: 'completed',
        title: 'Edit',
        changes: [
          {
            path: `src/module-${turn}.ts`,
            kind: 'update',
            diff: `--- a/src/module-${turn}.ts\n+++ b/src/module-${turn}.ts\n@@ -1,3 +1,4 @@\n-export const v = ${turn}\n+export const v = ${turn + 1}\n+export const ok = true\n`,
          },
        ],
        startedAt: new Date(t0 + 8_000).toISOString(),
        completedAt: new Date(t0 + 12_000).toISOString(),
        durationMs: 4_000,
      },
      {
        id: `act-${turn}-cmd`,
        turnId,
        afterMessageId: userId,
        sequence: seq++,
        kind: 'command',
        status: 'completed',
        title: 'Run command',
        command: `npx vitest run tests/module-${turn}.test.ts`,
        text: JSON.stringify({ description: `Run module ${turn} tests`, command: `npx vitest run tests/module-${turn}.test.ts` }),
        output: `PASS tests/module-${turn}.test.ts\n`,
        exitCode: 0,
        startedAt: new Date(t0 + 13_000).toISOString(),
        completedAt: new Date(t0 + 24_000).toISOString(),
        durationMs: 11_000,
      },
    )
  }

  // Live running turn with several completed steps + 1 running command (or streaming reply).
  const liveAt = NOW - 10_000
  const liveUserId = 'u-live'
  const liveTurnId = 'turn-live'
  messages.push({ id: liveUserId, role: 'user', text: 'Optimize the streaming transcript hot path.', createdAt: new Date(liveAt).toISOString() })
  if (liveHasReply) {
    messages.push({ id: 'a-live', role: 'assistant', text: 'Starting analysis of the transcript pipeline.', createdAt: new Date(liveAt + 4_000).toISOString() })
  }
  activities.push(
    {
      id: 'act-live-turn',
      turnId: liveTurnId,
      afterMessageId: liveUserId,
      sequence: seq++,
      kind: 'turn',
      status: 'running',
      title: 'Turn',
      startedAt: new Date(liveAt + 500).toISOString(),
    },
    {
      id: 'act-live-read-1',
      turnId: liveTurnId,
      afterMessageId: liveUserId,
      sequence: seq++,
      kind: 'tool',
      status: 'completed',
      title: 'Read',
      text: JSON.stringify({ file_path: 'src/renderer/src/agents/ThreadTranscript.tsx' }),
      startedAt: new Date(liveAt + 1_000).toISOString(),
      completedAt: new Date(liveAt + 2_000).toISOString(),
      durationMs: 1_000,
    },
    {
      id: 'act-live-cmd-1',
      turnId: liveTurnId,
      afterMessageId: liveUserId,
      sequence: seq,
      kind: 'command',
      status: liveHasReply ? 'completed' : 'running',
      title: 'Run command',
      command: 'npx vitest run tests/perf/transcriptStreamingWork.perf.test.tsx',
      text: JSON.stringify({ description: 'Run transcript benchmark', command: 'npx vitest run tests/perf/transcriptStreamingWork.perf.test.tsx' }),
      output: 'Running benchmark...\n',
      startedAt: new Date(liveAt + 2_000).toISOString(),
      ...(liveHasReply ? { completedAt: new Date(liveAt + 3_500).toISOString(), durationMs: 1_500, exitCode: 0 } : {}),
    },
  )

  const thread: AgentThread = {
    id: 'thread-live',
    title: 'Transcript streaming thread',
    projectId: 'project-0',
    providerId: 'claude',
    modelId: 'claude:sonnet',
    status: 'running',
    updatedAt: new Date(NOW).toISOString(),
    messages,
    activities,
    requests: [],
    summary: { messageCount: messages.length, activityCount: activities.length, lastMessageAt: new Date(NOW).toISOString() },
  }

  return {
    configuration: { ...defaultAgentConfiguration(), enabled: true },
    connection: 'connected',
    host: {
      ...EMPTY_AGENT_HOST,
      hostId: 'laptop',
      connected: true,
      capabilities: { ...EMPTY_AGENT_HOST.capabilities, threads: true, submit: true, steer: true, interrupt: true, configureThread: true, skills: true },
      projects: [{ id: 'project-0', title: 'Sotto', path: 'C:/workspace/sotto', providerId: 'claude' }],
      models: [{ id: 'claude:sonnet', name: 'Claude Sonnet', provider: 'Claude Code', providerId: 'claude', ready: true, defaultReasoningEffort: 'medium', reasoningEfforts: ['low', 'medium', 'high'] }],
      threads: [thread],
    },
    activeThreadId: thread.id,
    activeProjectId: 'project-0',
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

function appendTextChunk(state: AgentState, chunk: string): AgentState {
  const thread = state.host.threads[0]!
  const nextMessages = thread.messages.map((message, index) => index === thread.messages.length - 1
    ? { ...message, text: `${message.text}${chunk}` }
    : message)
  const nextThread: AgentThread = { ...thread, messages: nextMessages }
  return share(state, { ...state, host: { ...state.host, threads: [nextThread] } })
}

function appendActivityOutputChunk(state: AgentState, line: string): AgentState {
  const thread = state.host.threads[0]!
  const nextActivities = (thread.activities ?? []).map((record, index, list) => index === list.length - 1
    ? { ...record, status: 'running' as const, output: `${record.output ?? ''}${line}\n` }
    : record)
  const nextThread: AgentThread = { ...thread, activities: nextActivities }
  return share(state, { ...state, host: { ...state.host, threads: [nextThread] } })
}

function startWritingReply(state: AgentState): AgentState {
  const thread = state.host.threads[0]!
  const nextActivities = (thread.activities ?? []).map((record, index, list) => index === list.length - 1
    ? { ...record, status: 'completed' as const, completedAt: new Date(NOW + 1_000).toISOString(), durationMs: 2_000, exitCode: 0 }
    : record)
  const nextMessages: AgentMessage[] = [
    ...thread.messages,
    { id: 'a-live', role: 'assistant', text: 'Here are the benchmark results.', createdAt: new Date(NOW + 1_500).toISOString() },
  ]
  const nextThread: AgentThread = { ...thread, messages: nextMessages, activities: nextActivities }
  return share(state, { ...state, host: { ...state.host, threads: [nextThread] } })
}

interface MeasuredCounts {
  readonly placeActivities: number
  readonly splitTurns: number
  readonly turnChanges: number
  readonly diffLineCounts: number
  readonly workHeadline: number
  readonly workSummary: number
  readonly groupSummary: number
  readonly nestActivities: number
  readonly activityInput: number
  readonly messageContents: number
}

function measure(work: () => void): MeasuredCounts {
  counts.placeActivities = 0
  counts.splitTurns = 0
  counts.turnChanges = 0
  counts.diffLineCounts = 0
  counts.workHeadline = 0
  counts.workSummary = 0
  counts.groupSummary = 0
  counts.nestActivities = 0
  counts.activityInput = 0
  counts.messageContents = 0
  counts.measuring = true
  try {
    work()
    return {
      placeActivities: counts.placeActivities,
      splitTurns: counts.splitTurns,
      turnChanges: counts.turnChanges,
      diffLineCounts: counts.diffLineCounts,
      workHeadline: counts.workHeadline,
      workSummary: counts.workSummary,
      groupSummary: counts.groupSummary,
      nestActivities: counts.nestActivities,
      activityInput: counts.activityInput,
      messageContents: counts.messageContents,
    }
  } finally {
    counts.measuring = false
  }
}

beforeEach(() => {
  clearSettledReplies()
  vi.mocked(useOptionalApp).mockReset()
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
})

afterEach(() => {
  counts.measuring = false
  cleanup()
  clearSettledReplies()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('transcript and activity streaming work budget', () => {
  it('measures work on text chunk, activity chunk, and writing transition with 40 finished turns', () => {
    mockApp()
    // 38 finished turns (76 messages) + 1 live turn (2 messages) = 78 messages (all within default TRANSCRIPT_PAGE = 80).
    let state = buildLongStreamingState(38, false)
    const command = vi.fn(async () => state)
    const store = new ThreadDraftStore(command)
    store.receive(state)
    const rowOf = (s: AgentState) => describeThreads(s, NOW)[0]!
    const view = (s: AgentState): ReactNode => <ThreadTranscript row={rowOf(s)} state={s} command={command} store={store} followSignal={0} />
    const rendered = render(view(state))

    // Open the live turn's steps so LiveActivity renders ActivityGroupView + ActivityGroupRows.
    const liveToggle = screen.getByRole('button', { name: /Working, 2 steps so far/ })
    act(() => { fireEvent.click(liveToggle) })

    // 1) Activity streaming chunk on the live turn's running command.
    const activityChunk = measure(() => {
      state = appendActivityOutputChunk(state, 'test case 1 passed')
      act(() => { rendered.rerender(view(state)) })
    })

    // 2) Transition from running command to streaming assistant reply (`writing` flips undefined -> 'a-live').
    const writingStart = measure(() => {
      state = startWritingReply(state)
      act(() => { rendered.rerender(view(state)) })
    })

    // 3) Streaming text chunk appended to the live assistant reply while live steps stay open.
    const textChunk = measure(() => {
      state = appendTextChunk(state, ' More details about placement caching.')
      act(() => { rendered.rerender(view(state)) })
    })

    if (PERF_BENCH) {
      console.info(`transcript streaming counts: ${JSON.stringify({ activityChunk, writingStart, textChunk })}`)
    }

    // Activity output chunk on live turn: 0 placeActivities, 0 splitTurns, 0 finished-turn work, 1 live WorkingFor + 1 live ActivityGroupView.
    expect(activityChunk.placeActivities).toBe(0)
    expect(activityChunk.splitTurns).toBe(0)
    expect(activityChunk.turnChanges).toBe(0)
    expect(activityChunk.workHeadline).toBe(0)
    expect(activityChunk.workSummary).toBeLessThanOrEqual(1)
    expect(activityChunk.groupSummary).toBeLessThanOrEqual(1)
    expect(activityChunk.nestActivities).toBeLessThanOrEqual(1)
    expect(activityChunk.messageContents).toBe(0)

    // Writing transition (running command -> streaming reply): 0 finished-turn work, 1 streaming MessageContent.
    expect(writingStart.turnChanges).toBe(0)
    expect(writingStart.workHeadline).toBe(0)
    expect(writingStart.workSummary).toBeLessThanOrEqual(1)
    expect(writingStart.groupSummary).toBeLessThanOrEqual(1)
    expect(writingStart.nestActivities).toBeLessThanOrEqual(1)
    expect(writingStart.messageContents).toBeLessThanOrEqual(1)

    // Streaming text chunk on live reply: 0 placeActivities, 0 splitTurns, 0 finished-turn work, 0 live ActivityGroupView redraws, 1 MessageContent.
    expect(textChunk.placeActivities).toBe(0)
    expect(textChunk.splitTurns).toBe(0)
    expect(textChunk.turnChanges).toBe(0)
    expect(textChunk.workHeadline).toBe(0)
    expect(textChunk.workSummary).toBe(0)
    expect(textChunk.groupSummary).toBe(0)
    expect(textChunk.nestActivities).toBe(0)
    expect(textChunk.messageContents).toBe(1)
  })

  it('isolates finished turns when a brand-new activity record is appended to the live turn', () => {
    mockApp()
    let state = buildLongStreamingState(38, false)
    const command = vi.fn(async () => state)
    const store = new ThreadDraftStore(command)
    store.receive(state)
    const rowOf = (s: AgentState) => describeThreads(s, NOW)[0]!
    const view = (s: AgentState): ReactNode => <ThreadTranscript row={rowOf(s)} state={s} command={command} store={store} followSignal={0} />
    const rendered = render(view(state))

    const appendedStep = measure(() => {
      const thread = state.host.threads[0]!
      const nextActivities: AgentActivity[] = [
        ...(thread.activities ?? []),
        {
          id: 'act-live-read-2',
          turnId: 'turn-live',
          afterMessageId: 'u-live',
          sequence: (thread.activities?.at(-1)?.sequence ?? 0) + 1,
          kind: 'tool',
          status: 'running',
          title: 'Read',
          text: JSON.stringify({ file_path: 'src/renderer/src/agents/threadActivityView.ts' }),
          startedAt: new Date(NOW + 2_000).toISOString(),
        },
      ]
      state = share(state, { ...state, host: { ...state.host, threads: [{ ...thread, activities: nextActivities }] } })
      act(() => { rendered.rerender(view(state)) })
    })

    // Adding a new step runs placeActivities once, keeps splitTurns at 0, and touches 0 of the 38 finished turns.
    expect(appendedStep.placeActivities).toBe(1)
    expect(appendedStep.splitTurns).toBe(0)
    expect(appendedStep.turnChanges).toBe(0)
    expect(appendedStep.workHeadline).toBe(0)
    expect(appendedStep.workSummary).toBe(0)
    expect(appendedStep.messageContents).toBe(0)
  })

  it('keeps helper and render counts flat across 10 and 38 finished turns, including Watcher news replies', () => {
    const runAtSize = (finishedTurns: number) => {
      cleanup()
      clearSettledReplies()
      mockApp()
      let state = buildLongStreamingState(finishedTurns, true)
      // Give the newest assistant reply a turnMessageId pointing at an unshown news wake-up so it opens an unshown turn.
      const thread = state.host.threads[0]!
      const newsReplyId = 'a-news-live'
      const withNews: AgentThread = {
        ...thread,
        messages: [
          ...thread.messages.slice(0, -1),
          { id: newsReplyId, role: 'assistant', turnMessageId: 'unshown-wake-1', text: 'Checking news.', createdAt: new Date(NOW - 1_000).toISOString() },
        ],
        activities: (thread.activities ?? []).map((record, index, list) => index === list.length - 1
          ? { ...record, status: 'running' as const }
          : record),
      }
      state = { ...state, host: { ...state.host, threads: [withNews] } }
      const command = vi.fn(async () => state)
      const store = new ThreadDraftStore(command)
      store.receive(state)
      const rowOf = (s: AgentState) => describeThreads(s, NOW)[0]!
      const view = (s: AgentState): ReactNode => <ThreadTranscript row={rowOf(s)} state={s} command={command} store={store} followSignal={0} watcher />
      const rendered = render(view(state))
      const newsTextChunk = measure(() => {
        state = appendTextChunk(state, ' More news details.')
        act(() => { rendered.rerender(view(state)) })
      })
      const newsActivityChunk = measure(() => {
        state = appendActivityOutputChunk(state, 'extra command line')
        act(() => { rendered.rerender(view(state)) })
      })
      return { newsTextChunk, newsActivityChunk }
    }

    const small = runAtSize(10)
    const large = runAtSize(38)

    expect(large.newsTextChunk).toEqual(small.newsTextChunk)
    expect(large.newsActivityChunk).toEqual(small.newsActivityChunk)
    expect(large.newsTextChunk.placeActivities).toBe(0)
    expect(large.newsTextChunk.splitTurns).toBe(0)
    expect(large.newsTextChunk.turnChanges).toBe(0)
    expect(large.newsTextChunk.messageContents).toBe(1)
    expect(large.newsActivityChunk.placeActivities).toBe(0)
    expect(large.newsActivityChunk.splitTurns).toBe(0)
    expect(large.newsActivityChunk.turnChanges).toBe(0)
  })
})

describe.skipIf(!PERF_BENCH)('transcript streaming wall-clock benchmark (requires SOTTO_PERF_BENCH=1)', () => {
  it('times 30 text chunks and 30 activity chunks with 38 finished turns (all rendered)', () => {
    mockApp()
    let state = buildLongStreamingState(38, true)
    const command = vi.fn(async () => state)
    const store = new ThreadDraftStore(command)
    store.receive(state)
    const rowOf = (s: AgentState) => describeThreads(s, NOW)[0]!

    let reactMs = 0
    const view = (s: AgentState): ReactNode => (
      <Profiler id="transcript" onRender={(_id, _phase, actualDuration) => { reactMs += actualDuration }}>
        <ThreadTranscript row={rowOf(s)} state={s} command={command} store={store} followSignal={0} />
      </Profiler>
    )
    const rendered = render(view(state))
    // Open the live turn's steps to cover the full live activity rendering path too.
    act(() => { fireEvent.click(screen.getByRole('button', { name: /Working, 2 steps so far/ })) })

    const WARMUP = 5
    const ITERATIONS = 30

    const textSamples: number[] = []
    for (let index = 0; index < WARMUP + ITERATIONS; index += 1) {
      if (index === WARMUP) reactMs = 0
      const started = performance.now()
      state = appendTextChunk(state, ` token${index}`)
      act(() => { flushSync(() => { rendered.rerender(view(state)) }) })
      const elapsed = performance.now() - started
      if (index >= WARMUP) textSamples.push(elapsed)
    }
    const textReactMs = reactMs / ITERATIONS

    const activitySamples: number[] = []
    for (let index = 0; index < WARMUP + ITERATIONS; index += 1) {
      if (index === WARMUP) reactMs = 0
      const started = performance.now()
      state = appendActivityOutputChunk(state, `line ${index}`)
      act(() => { flushSync(() => { rendered.rerender(view(state)) }) })
      const elapsed = performance.now() - started
      if (index >= WARMUP) activitySamples.push(elapsed)
    }
    const activityReactMs = reactMs / ITERATIONS

    console.info(`transcript 38-turn text chunk: median ${round(median(textSamples), 2)} ms (min ${round(Math.min(...textSamples), 2)}, max ${round(Math.max(...textSamples), 2)}) | react ${round(textReactMs, 2)} ms/chunk`)
    console.info(`transcript 38-turn activity chunk: median ${round(median(activitySamples), 2)} ms (min ${round(Math.min(...activitySamples), 2)}, max ${round(Math.max(...activitySamples), 2)}) | react ${round(activityReactMs, 2)} ms/chunk`)
    expect(textSamples).toHaveLength(ITERATIONS)
    expect(activitySamples).toHaveLength(ITERATIONS)
  })
})
