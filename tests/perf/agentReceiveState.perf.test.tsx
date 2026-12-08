// @vitest-environment jsdom
/**
 * Renderer `AgentContext.receiveState` and `stateSharing` hot-path work budget & benchmark.
 *
 * At the owner's thread count (~1,070 threads, up to 16 held thread details), every streaming detail delta and shell
 * broadcast runs through `useAgentConnection` (`receiveState`, `assemble`, request pruning, hidden-window key check,
 * and `createStateSharing`). The structural assertions always run in CI with no wall-clock budgets; the timed
 * benchmark half runs only when `SOTTO_PERF_BENCH=1` is set (`docs/ci.md`).
 */
import React from 'react'
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentProvider, useAgentConnection, useAgents } from '../../src/renderer/src/agents/AgentContext'
import { createStateSharing, share } from '../../src/renderer/src/agents/stateSharing'
import { answeredChoices } from '../../src/renderer/src/agents/requests/answeredChoices'
import { requestAnswerStore } from '../../src/renderer/src/agents/requests/requestAnswers'
import {
  agentShell,
  defaultAgentConfiguration,
  EMPTY_AGENT_HOST,
  type AgentBridge,
  type AgentMessage,
  type AgentRequest,
  type AgentState,
  type AgentThread,
  type AgentThreadDetail,
  type AgentThreadDetailUpdate,
} from '../../src/shared/agents'
import { DEFAULT_SETTINGS } from '../../src/shared/settings'
import { threadsStateFixture } from '../fixtures/agentState'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

afterEach(() => {
  cleanup()
  localStorage.clear()
  requestAnswerStore.prune('thread-1', [])
  requestAnswerStore.prune('thread-2', [])
  answeredChoices.clear()
  vi.restoreAllMocks()
})

function makeRequest(id: string, text: string): AgentRequest {
  return {
    id,
    kind: 'question',
    text,
    options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
  }
}

function makeMessage(id: string, role: AgentMessage['role'], text: string): AgentMessage {
  return { id, role, text, createdAt: '2026-12-08T00:00:00.000Z' }
}

function makeThread(index: number, options: {
  status?: AgentThread['status']
  messages?: AgentMessage[]
  requests?: AgentRequest[]
  updatedAt?: string
} = {}): AgentThread {
  const id = `thread-${index}`
  return {
    id,
    title: `Thread ${index}`,
    projectId: `project-${index % 10}`,
    modelId: 'claude:test',
    status: options.status ?? 'idle',
    updatedAt: options.updatedAt ?? '2026-12-08T00:00:00.000Z',
    messages: options.messages ?? [],
    requests: options.requests ?? [],
    summary: { messageCount: 2, activityCount: 0, lastAssistant: { id: `m-${index}`, text: `Last reply ${index}`, createdAt: '2026-12-08T00:00:00.000Z' } },
  }
}

function buildState(threads: AgentThread[], activeThreadId: string | null, notice = ''): AgentState {
  return threadsStateFixture({
    cloneOverrides: false,
    configuration: { ...defaultAgentConfiguration(), enabled: true },
    host: { ...EMPTY_AGENT_HOST, connected: true, threads },
    topLevel: {
      connection: 'connected',
      activeThreadId,
      activeProjectId: activeThreadId ? 'project-0' : null,
      draft: '',
      draftThreadId: null,
      composing: false,
      draftRequestId: null,
      draftAttachments: [],
      deliveredDrafts: [],
      threadDrafts: [],
      deliveries: [],
      globalLaneBusy: false,
      notice,
      error: null,
      credentials: { reasoning: false, secure: false },
      reasoningAccounts: [],
      historyEnabled: true,
    },
  })
}

function createFakeLink(initialThreads: AgentThread[], activeThreadId: string | null) {
  let state = buildState(initialThreads, activeThreadId)
  const details = new Map<string, AgentThreadDetail>()
  for (const item of initialThreads) {
    details.set(item.id, {
      threadId: item.id,
      revision: 1,
      messages: [makeMessage(`${item.id}-u`, 'user', 'Prompt'), makeMessage(`${item.id}-a`, 'assistant', 'Initial')],
    })
  }
  const stateListeners = new Set<(next: AgentState) => void>()
  const detailListeners = new Set<(update: AgentThreadDetailUpdate) => void>()
  const bridge: AgentBridge = {
    get: async () => agentShell(state),
    command: async () => agentShell(state),
    onState: listener => {
      stateListeners.add(listener)
      return () => stateListeners.delete(listener)
    },
    threadDetail: async threadId => details.get(threadId) ?? null,
    onThreadDetail: listener => {
      detailListeners.add(listener)
      return () => detailListeners.delete(listener)
    },
  }
  return {
    bridge,
    pushShell(next: AgentState) {
      state = next
      for (const listener of stateListeners) listener(next)
    },
    pushDetail(update: AgentThreadDetailUpdate) {
      for (const listener of detailListeners) listener(update)
    },
  }
}

describe('renderer AgentContext.receiveState and stateSharing work budget', () => {
  it('preserves identity of unchanged held threads, skips request pruning on detail deltas, and skips threadsKey JSON.stringify while visible', async () => {
    const THREADS = 400
    const HELD = 16
    const baseThreads = Array.from({ length: THREADS }, (_, index) =>
      makeThread(index, {
        status: index === 0 ? 'running' : 'idle',
        requests: index < 10 ? [makeRequest(`req-${index}`, `Question ${index}`)] : [],
      }),
    )
    const link = createFakeLink(baseThreads, 'thread-0')
    const { result } = renderHook(() => useAgentConnection(link.bridge))
    await waitFor(() => expect(result.current.state?.host.threads[0]?.messages).toHaveLength(2))

    // Populate all 16 held thread details in the cache.
    for (let i = 1; i < HELD; i++) {
      act(() => {
        link.pushDetail({
          threadId: `thread-${i}`,
          revision: 1,
          messages: [makeMessage(`t${i}-u`, 'user', 'Q'), makeMessage(`t${i}-a`, 'assistant', `Reply ${i}`)],
        })
      })
    }
    await act(async () => { await Promise.resolve() })

    const beforeThreads = result.current.state!.host.threads
    const pruneSpy = vi.spyOn(requestAnswerStore, 'prune')
    const stringifySpy = vi.spyOn(JSON, 'stringify')

    // Stream 25 detail deltas on thread-0 while the window is visible and no request drafts exist.
    for (let chunk = 0; chunk < 25; chunk++) {
      act(() => {
        link.pushDetail({
          threadId: 'thread-0',
          baseRevision: chunk + 1,
          revision: chunk + 2,
          messageDeltas: [{ id: 'thread-0-a', appendText: ` w${chunk}` }],
          activityDeltas: [],
        })
      })
    }
    await act(async () => { await Promise.resolve() })

    const afterDetailThreads = result.current.state!.host.threads
    // All 15 unchanged held threads and all 384 non-held threads keep exact === reference identity.
    for (let i = 1; i < THREADS; i++) {
      expect(afterDetailThreads[i]).toBe(beforeThreads[i])
    }
    expect(afterDetailThreads[0]!.messages[1]!.text).toContain('w24')
    expect(pruneSpy).toHaveBeenCalledTimes(0)
    expect(stringifySpy).toHaveBeenCalledTimes(0)

    // Now push 10 shell broadcasts where only thread-0 changes (reusing unchanged thread refs as agentStateThreads does),
    // with 2 active request drafts across 400 threads.
    requestAnswerStore.select('thread-1', 'req-1', 'q1', { optionIds: ['yes'], other: false, text: 'draft answer 1' })
    requestAnswerStore.select('thread-2', 'req-2', 'q1', { optionIds: ['no'], other: false, text: 'draft answer 2' })
    pruneSpy.mockClear()
    stringifySpy.mockClear()

    let currentShell = agentShell(buildState(baseThreads, 'thread-0'))
    for (let tick = 1; tick <= 10; tick++) {
      const nextList = currentShell.host.threads.slice()
      nextList[0] = { ...nextList[0]!, updatedAt: `2026-12-08T00:00:${String(tick).padStart(2, '0')}.000Z` }
      currentShell = { ...currentShell, host: { ...currentShell.host, threads: nextList } }
      act(() => { link.pushShell(currentShell) })
      await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
    }

    // Only the 2 owners that actually hold drafts are pruned per broadcast (<= 2 * 10 = 20, vs 400 * 10 = 4,000 before).
    expect(pruneSpy.mock.calls.length).toBeLessThanOrEqual(20)
    expect(stringifySpy).toHaveBeenCalledTimes(0)
    // Unchanged held threads still keep exact === identity across shell broadcasts.
    const afterShellThreads = result.current.state!.host.threads
    for (let i = 1; i < HELD; i++) {
      expect(afterShellThreads[i]).toBe(afterDetailThreads[i])
    }

    // Removing a thread with an open draft still prunes its draft immediately.
    const withoutThread2 = currentShell.host.threads.filter(t => t.id !== 'thread-2')
    act(() => { link.pushShell({ ...currentShell, host: { ...currentShell.host, threads: withoutThread2 } }) })
    await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
    expect(requestAnswerStore.get('thread-2', 'req-2').selections.q1).toBeUndefined()
    expect(requestAnswerStore.get('thread-1', 'req-1').selections.q1?.text).toBe('draft answer 1')
  })

  it('reads zero properties on unchanged elements in shareArray at owner scale and keeps full sharing parity', () => {
    const N = 1_070
    let unchangedReads = 0
    const rawThreads = Array.from({ length: N }, (_, index) => makeThread(index))
    const proxiedThreads = rawThreads.map((item, index) => index === 500 ? item : new Proxy(item, {
      get(target, prop, receiver) {
        unchangedReads += 1
        return Reflect.get(target, prop, receiver)
      },
    }))
    const previous = buildState(proxiedThreads, 'thread-500')
    const sharing = createStateSharing()
    const base = sharing(undefined, previous)

    // Update 1 thread in-place; all other 1,069 thread references are identical.
    unchangedReads = 0
    const updatedThreads = base.host.threads.slice()
    updatedThreads[500] = { ...rawThreads[500]!, title: 'Updated 500' }
    const next = { ...base, host: { ...base.host, threads: updatedThreads } }
    const reconciled = sharing(base, next)

    expect(unchangedReads).toBe(0)
    expect(reconciled.host.threads[500]!.title).toBe('Updated 500')
    expect(reconciled.host.threads[500]!.summary).toBe(rawThreads[500]!.summary)
    for (let i = 0; i < N; i++) {
      if (i !== 500) expect(reconciled.host.threads[i]).toBe(base.host.threads[i])
    }

    // Exact unchanged array returns previous reference with zero property reads.
    unchangedReads = 0
    expect(sharing(reconciled, { ...reconciled, host: { ...reconciled.host, threads: reconciled.host.threads.slice() } })).toBe(reconciled)
    expect(unchangedReads).toBe(0)

    // Reordered, inserted, and removed keyed items still match by key and preserve identity.
    const a = { id: 'a', label: 'A', meta: { count: 1 } }
    const b = { id: 'b', label: 'B', meta: { count: 2 } }
    const c = { id: 'c', label: 'C', meta: { count: 3 } }
    const reordered = share([a, b, c], [{ id: 'c', label: 'C2', meta: { count: 3 } }, { id: 'a', label: 'A', meta: { count: 1 } }])
    expect(reordered[0]!.meta).toBe(c.meta)
    expect(reordered[1]).toBe(a)
  })

  it('keeps hidden-window hold exact when transitioning from visible to hidden and memoizes AgentProvider context value', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    const t0 = makeThread(0, { status: 'running', requests: [makeRequest('r1', 'Proceed?')] })
    const link = createFakeLink([t0], 'thread-0')
    const seenContexts: unknown[] = []
    function Consumer(): React.ReactNode {
      seenContexts.push(useAgents())
      return null
    }
    const previousWindowSotto = window.sotto
    Object.defineProperty(window, 'sotto', {
      configurable: true,
      writable: true,
      value: { ...(previousWindowSotto ?? {}), agents: link.bridge },
    })
    try {
      const { rerender } = render(
        <AgentProvider settings={{ ...DEFAULT_SETTINGS, responseStreaming: 'live', showBrowserPreviews: true }}>
          <Consumer />
        </AgentProvider>,
      )
      await waitFor(() => expect(seenContexts.length).toBeGreaterThan(0))
      await act(async () => { await Promise.resolve() })
      const ctxBefore = seenContexts.at(-1)
      // Re-render AgentProvider with an unrelated settings field changed: context value keeps === identity.
      rerender(
        <AgentProvider settings={{ ...DEFAULT_SETTINGS, responseStreaming: 'live', showBrowserPreviews: true, soundCues: !DEFAULT_SETTINGS.soundCues }}>
          <Consumer />
        </AgentProvider>,
      )
      expect(seenContexts.at(-1)).toBe(ctxBefore)

      // Hide the window after visible commits: non-structural streaming updates are held, while a request change commits immediately.
      hidden.mockReturnValue(true)
      const beforeHiddenCount = seenContexts.length
      const nextShell1 = agentShell(buildState([{ ...t0, updatedAt: '2026-12-08T00:01:00.000Z' }], 'thread-0', 'chunk-1'))
      act(() => { link.pushShell(nextShell1) })
      await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
      expect(seenContexts.length).toBe(beforeHiddenCount)

      const nextShell2 = agentShell(buildState([{ ...t0, requests: [] }], 'thread-0', 'request-cleared'))
      act(() => { link.pushShell(nextShell2) })
      await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
      expect(seenContexts.length).toBeGreaterThan(beforeHiddenCount)
    } finally {
      Object.defineProperty(window, 'sotto', { configurable: true, writable: true, value: previousWindowSotto })
    }
  })

  it.skipIf(!PERF_BENCH)('benchmarks owner-scale stateSharing and AgentContext streaming throughput', async () => {
    const N = 1_070
    const SHARE_ITERS = 120
    const STREAM_THREADS = 1_070
    const HELD = 16
    const DETAIL_CHUNKS = 50
    const SHELL_UPDATES = 20
    const RUNS = 7

    const shareMs: number[] = []
    const receiveDetailMs: number[] = []
    const receiveShellMs: number[] = []

    for (let run = 0; run <= RUNS; run++) {
      // Part 1: createStateSharing over 1,070 threads (3 streaming threads updated in-place each tick)
      const baseThreads = Array.from({ length: N }, (_, index) => makeThread(index, { status: index < 3 ? 'running' : 'idle' }))
      const sharing = createStateSharing()
      let prev = sharing(undefined, buildState(baseThreads, 'thread-0'))
      const tShare0 = performance.now()
      for (let iter = 0; iter < SHARE_ITERS; iter++) {
        const nextThreads = prev.host.threads.slice()
        for (let k = 0; k < 3; k++) {
          nextThreads[k] = {
            ...nextThreads[k]!,
            updatedAt: `2026-12-08T00:00:${String(iter % 60).padStart(2, '0')}.${iter}Z`,
            summary: { messageCount: 2, activityCount: 0, lastAssistant: { id: `m-${k}`, text: `chunk ${iter}`, createdAt: '2026-12-08T00:00:00.000Z' } },
          }
        }
        prev = sharing(prev, { ...prev, host: { ...prev.host, threads: nextThreads } })
      }
      const shareElapsed = performance.now() - tShare0

      // Part 2: useAgentConnection visible streaming (1,070 threads, 16 held details, 10 threads with open requests)
      const streamThreads = Array.from({ length: STREAM_THREADS }, (_, index) =>
        makeThread(index, {
          status: index === 0 ? 'running' : 'idle',
          requests: index < 10 ? [makeRequest(`req-${index}`, `Question ${index}`)] : [],
        }),
      )
      const link = createFakeLink(streamThreads, 'thread-0')
      const { result, unmount } = renderHook(() => useAgentConnection(link.bridge))
      await waitFor(() => expect(result.current.state?.host.threads[0]?.messages).toHaveLength(2))
      for (let i = 1; i < HELD; i++) {
        act(() => {
          link.pushDetail({
            threadId: `thread-${i}`,
            revision: 1,
            messages: [makeMessage(`t${i}-u`, 'user', 'Q'), makeMessage(`t${i}-a`, 'assistant', `Reply ${i}`)],
          })
        })
      }
      await act(async () => { await Promise.resolve() })
      requestAnswerStore.select('thread-1', 'req-1', 'q1', { optionIds: ['yes'], other: false, text: 'draft 1' })
      requestAnswerStore.select('thread-2', 'req-2', 'q1', { optionIds: ['no'], other: false, text: 'draft 2' })

      // 50 streaming detail deltas on thread-0
      const tDetail0 = performance.now()
      for (let chunk = 0; chunk < DETAIL_CHUNKS; chunk++) {
        act(() => {
          link.pushDetail({
            threadId: 'thread-0',
            baseRevision: chunk + 1,
            revision: chunk + 2,
            messageDeltas: [{ id: 'thread-0-a', appendText: ` w${chunk}` }],
            activityDeltas: [],
          })
        })
      }
      await act(async () => { await Promise.resolve() })
      const detailElapsed = performance.now() - tDetail0

      // 20 shell broadcasts arriving paired with detail updates (each triggers receiveState immediately)
      let currentShell = agentShell(buildState(streamThreads, 'thread-0'))
      const tShell0 = performance.now()
      for (let tick = 1; tick <= SHELL_UPDATES; tick++) {
        const nextList = currentShell.host.threads.slice()
        nextList[0] = { ...nextList[0]!, updatedAt: `2026-12-08T00:01:${String(tick).padStart(2, '0')}.000Z` }
        currentShell = { ...currentShell, host: { ...currentShell.host, threads: nextList } }
        act(() => {
          link.pushShell(currentShell)
          link.pushDetail({
            threadId: 'thread-0',
            baseRevision: DETAIL_CHUNKS + tick,
            revision: DETAIL_CHUNKS + tick + 1,
            messageDeltas: [{ id: 'thread-0-a', appendText: ` s${tick}` }],
            activityDeltas: [],
          })
        })
      }
      await act(async () => { await Promise.resolve() })
      const shellElapsed = performance.now() - tShell0
      unmount()
      requestAnswerStore.prune('thread-1', [])
      requestAnswerStore.prune('thread-2', [])
      answeredChoices.clear()

      if (run > 0) {
        shareMs.push(shareElapsed)
        receiveDetailMs.push(detailElapsed)
        receiveShellMs.push(shellElapsed)
      }
    }

    console.info(`AGENT-RECEIVE-BENCH ${JSON.stringify({
      runs: RUNS,
      share1070x120Ms: { median: round(median(shareMs), 2), min: round(Math.min(...shareMs), 2), max: round(Math.max(...shareMs), 2) },
      receiveDetail1070x50Ms: { median: round(median(receiveDetailMs), 2), min: round(Math.min(...receiveDetailMs), 2), max: round(Math.max(...receiveDetailMs), 2) },
      receiveShell1070x20Ms: { median: round(median(receiveShellMs), 2), min: round(Math.min(...receiveShellMs), 2), max: round(Math.max(...receiveShellMs), 2) },
    })}`)
  }, 120_000)
})
