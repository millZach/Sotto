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
import { requestAnswerOwnerKey, requestAnswerStore, RequestAnswerStore } from '../../src/renderer/src/agents/requests/requestAnswers'
import { watcherQuestionRequestId } from '../../src/shared/watcherQuestions'
import {
  agentShell,
  defaultAgentConfiguration,
  EMPTY_AGENT_HOST,
  type AgentBridge,
  type AgentCommand,
  type AgentMessage,
  type AgentRequest,
  type AgentState,
  type AgentThread,
  type AgentThreadDetail,
  type AgentThreadDetailUpdate,
} from '../../src/shared/agents'
import type { RequestDraftBridge, RequestDraftTarget } from '../../src/shared/requestDrafts'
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

      // Changing responseStreaming or showBrowserPreviews updates the memoized context value.
      rerender(
        <AgentProvider settings={{ ...DEFAULT_SETTINGS, responseStreaming: 'complete', showBrowserPreviews: true }}>
          <Consumer />
        </AgentProvider>,
      )
      const ctxStreamingOff = seenContexts.at(-1)
      expect(ctxStreamingOff).not.toBe(ctxBefore)
      rerender(
        <AgentProvider settings={{ ...DEFAULT_SETTINGS, responseStreaming: 'complete', showBrowserPreviews: false }}>
          <Consumer />
        </AgentProvider>,
      )
      expect(seenContexts.at(-1)).not.toBe(ctxStreamingOff)

      // Hide the window after visible commits: non-structural streaming updates are held, while a request change,
      // a historyEnabled change, a stale shell, or an urgent command reply commits immediately.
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

      // Toggling historyEnabled while hidden commits immediately.
      const beforeHistoryCount = seenContexts.length
      const historyOffShell = { ...nextShell2, historyEnabled: false }
      act(() => { link.pushShell(historyOffShell) })
      await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
      expect(seenContexts.length).toBeGreaterThan(beforeHistoryCount)

      // Stale shell while hidden commits without being held.
      const beforeStaleCount = seenContexts.length
      act(() => { link.pushShell({ ...historyOffShell, stale: true, notice: 'stale-shell' }) })
      await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
      expect(seenContexts.length).toBeGreaterThan(beforeStaleCount)

      // Urgent command reply while hidden commits immediately.
      const beforeCommandCount = seenContexts.length
      const ctxForCmd = seenContexts.at(-1) as { command: (cmd: AgentCommand) => Promise<AgentState | null> }
      await act(async () => { await ctxForCmd.command({ type: 'select-thread', threadId: 'thread-0' }) })
      expect(seenContexts.length).toBeGreaterThan(beforeCommandCount)

      // Round-trip hidden -> visible -> hidden still holds non-structural updates after returning to hidden.
      hidden.mockReturnValue(false)
      act(() => {
        window.dispatchEvent(new Event('visibilitychange'))
        link.pushShell(agentShell(buildState([{ ...t0, requests: [], updatedAt: '2026-12-08T00:02:00.000Z' }], 'thread-0', 'visible-tick')))
      })
      await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
      hidden.mockReturnValue(true)
      const beforeSecondHidden = seenContexts.length
      act(() => { link.pushShell(agentShell(buildState([{ ...t0, requests: [], updatedAt: '2026-12-08T00:03:00.000Z' }], 'thread-0', 'hidden-again'))) })
      await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
      expect(seenContexts.length).toBe(beforeSecondHidden)
    } finally {
      Object.defineProperty(window, 'sotto', { configurable: true, writable: true, value: previousWindowSotto })
    }
  })

  it('caches loading splices, handles detail eviction past the 16-thread cache limit, and switches active/viewed threads cleanly', async () => {
    const THREADS = 24
    const baseThreads = Array.from({ length: THREADS }, (_, index) => makeThread(index))
    let state = buildState(baseThreads, 'thread-0')
    const stateListeners = new Set<(next: AgentState) => void>()
    const detailListeners = new Set<(update: AgentThreadDetailUpdate) => void>()
    let resolveDetail0: ((detail: AgentThreadDetail | null) => void) | null = null
    const bridge: AgentBridge = {
      get: async () => agentShell(state),
      command: async () => agentShell(state),
      onState: listener => {
        stateListeners.add(listener)
        return () => stateListeners.delete(listener)
      },
      threadDetail: threadId => {
        if (threadId === 'thread-0') {
          return new Promise<AgentThreadDetail | null>(resolve => { resolveDetail0 = resolve })
        }
        return Promise.resolve({
          threadId,
          revision: 1,
          messages: [makeMessage(`${threadId}-u`, 'user', 'Prompt'), makeMessage(`${threadId}-a`, 'assistant', `Reply ${threadId}`)],
        })
      },
      onThreadDetail: listener => {
        detailListeners.add(listener)
        return () => detailListeners.delete(listener)
      },
    }

    const { result } = renderHook(() => useAgentConnection(bridge))
    await waitFor(() => expect(result.current.state?.host.threads[0]?.historyStatus).toBe('loading'))

    // While thread-0 is still loading, an unrelated shell update keeps the exact cached loading splice reference.
    const loadingRef = result.current.state!.host.threads[0]!
    const nextList = state.host.threads.slice()
    nextList[1] = { ...nextList[1]!, title: 'Renamed 1' }
    state = { ...state, host: { ...state.host, threads: nextList } }
    act(() => { for (const listener of stateListeners) listener(agentShell(state)) })
    await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
    expect(result.current.state!.host.threads[0]).toBe(loadingRef)

    // Resolving thread-0's detail replaces the loading splice with actual history.
    act(() => {
      resolveDetail0?.({
        threadId: 'thread-0',
        revision: 1,
        messages: [makeMessage('t0-u', 'user', 'Prompt'), makeMessage('t0-a', 'assistant', 'Loaded 0')],
      })
    })
    await waitFor(() => expect(result.current.state?.host.threads[0]?.messages).toHaveLength(2))

    // Push 22 distinct thread details (exceeds DETAIL_CACHE_LIMIT=16 + SPLICED_CACHE_SLACK=4) to exercise eviction and splice-cache cleanup.
    for (let i = 1; i <= 22; i++) {
      act(() => {
        for (const listener of detailListeners) {
          listener({
            threadId: `thread-${i}`,
            revision: 1,
            messages: [makeMessage(`t${i}-u`, 'user', 'Q'), makeMessage(`t${i}-a`, 'assistant', `Reply ${i}`)],
          })
        }
      })
    }
    await act(async () => { await Promise.resolve() })
    // Oldest non-active detail (thread-1) was evicted back to empty shell messages, while active thread-0 and newest thread-22 keep history.
    expect(result.current.state!.host.threads[1]!.messages).toHaveLength(0)
    expect(result.current.state!.host.threads[0]!.messages).toHaveLength(2)
    expect(result.current.state!.host.threads[22]!.messages).toHaveLength(2)

    // Switching active thread to an evicted thread re-fetches and splices its history cleanly.
    state = { ...state, activeThreadId: 'thread-1' }
    act(() => { for (const listener of stateListeners) listener(agentShell(state)) })
    await waitFor(() => expect(result.current.state?.host.threads[1]?.messages).toHaveLength(2))
  })

  it('preserves Watcher questions, composite owner keys, unseen owners, and durable bindings while pruning removed threads and between-shell drafts', async () => {
    const req1 = makeRequest('req-1', 'Keep?')
    const req2 = makeRequest('req-2', 'Drop?')
    const sampleQuestions = [{ id: 'q1', header: 'Q', question: 'Pick', multiSelect: false, allowFreeText: false, options: [{ id: 'yes', label: 'Yes' }] }]
    const compositeOwner = requestAnswerOwnerKey('thread-1', {
      ...req1,
      questions: sampleQuestions,
    }, { kind: 'thread', providerId: 'claude', ownerId: 'thread-1' })
    const watcherReqId = watcherQuestionRequestId('wq-1')

    const statusCalls: string[] = []
    const draftBridge: RequestDraftBridge = {
      list: async () => [],
      discard: async () => true,
      get: async () => null,
      status: async target => {
        statusCalls.push(target.requestId)
        return { status: 'missing' }
      },
      save: async draft => draft,
      check: async () => ({ status: 'editable', draft: null }),
    }
    const store = new RequestAnswerStore(() => draftBridge)
    const target: RequestDraftTarget = {
      kind: 'thread',
      providerId: 'claude',
      ownerId: 'thread-1',
      requestId: 'req-bound',
      questions: sampleQuestions,
    }
    await store.connect('thread-1', 'req-bound', target)
    store.select('thread-1', 'req-1', 'q1', { optionIds: ['yes'], other: false, text: 'live' })
    store.select('thread-1', 'req-2', 'q1', { optionIds: ['no'], other: false, text: 'stale' })
    store.select('thread-1', watcherReqId, 'q1', { optionIds: ['yes'], other: false, text: 'watcher' })
    store.select(compositeOwner, 'req-1', 'q1', { optionIds: ['yes'], other: false, text: 'composite' })
    store.select('unseen-thread', 'req-unseen', 'q1', { optionIds: ['yes'], other: false, text: 'unseen' })

    // First broadcast has thread-1 with only req-1 live: req-2 is pruned, durable binding begins retirement check,
    // while Watcher question, composite owner key, and unseen-thread are all untouched.
    const t1 = makeThread(1, { requests: [req1] })
    const t2 = makeThread(2, { requests: [req2] })
    store.pruneThreads([t1, t2], [])
    await Promise.resolve()
    await Promise.resolve()

    expect(store.get('thread-1', 'req-1').selections.q1?.text).toBe('live')
    expect(store.get('thread-1', 'req-2').selections.q1).toBeUndefined()
    expect(store.get('thread-1', watcherReqId).selections.q1?.text).toBe('watcher')
    expect(store.get(compositeOwner, 'req-1').selections.q1?.text).toBe('composite')
    expect(store.get('unseen-thread', 'req-unseen').selections.q1?.text).toBe('unseen')
    expect(statusCalls.filter(id => id === 'req-bound').length).toBeGreaterThanOrEqual(2)

    // Removing thread-2 via previousThreads prunes its entry.
    store.select('thread-2', 'req-2', 'q1', { optionIds: ['no'], other: false, text: 't2' })
    store.pruneThreads([t1], [t1, t2])
    expect(store.get('thread-2', 'req-2').selections.q1).toBeUndefined()

    // An entry written between shell broadcasts for an already-gone request is pruned on the very next detail delta.
    const link = createFakeLink([makeThread(0, { status: 'running' }), makeThread(1, { requests: [] })], 'thread-0')
    const { result } = renderHook(() => useAgentConnection(link.bridge))
    await waitFor(() => expect(result.current.state?.host.threads[0]?.messages).toHaveLength(2))
    requestAnswerStore.select('thread-1', 'req-already-gone', 'q1', { optionIds: ['yes'], other: false, text: 'late' })
    expect(requestAnswerStore.get('thread-1', 'req-already-gone').selections.q1?.text).toBe('late')
    act(() => {
      link.pushDetail({
        threadId: 'thread-0',
        baseRevision: 1,
        revision: 2,
        messageDeltas: [{ id: 'thread-0-a', appendText: ' delta' }],
        activityDeltas: [],
      })
    })
    await act(async () => { await Promise.resolve() })
    expect(requestAnswerStore.get('thread-1', 'req-already-gone').selections.q1).toBeUndefined()

    // answeredChoices.observeThreads: unseen owners untouched, removed threads marked gone, reused request IDs forgotten.
    answeredChoices.note('thread-1', 'req-reused', 'Yes', true, 1)
    answeredChoices.note('unseen-owner', 'req-other', 'Allow', true, 1)
    const withReq = makeThread(1, { requests: [makeRequest('req-reused', 'First')] })
    const withoutReq = makeThread(1, { requests: [] })
    answeredChoices.observeThreads([withReq], [])
    expect(answeredChoices.sent('thread-1', 'req-reused')).toBe('Yes')
    expect(answeredChoices.sent('unseen-owner', 'req-other')).toBe('Allow')
    // Request disappears when thread-1 leaves; then thread-1 reappears with the same request ID -> forgotten.
    answeredChoices.observeThreads([], [withReq])
    expect(answeredChoices.sent('thread-1', 'req-reused')).toBe('Yes')
    answeredChoices.observeThreads([withReq], [])
    expect(answeredChoices.sent('thread-1', 'req-reused')).toBeUndefined()
    // Unseen owner was never marked gone, so still preserved.
    expect(answeredChoices.sent('unseen-owner', 'req-other')).toBe('Allow')
    // Also verify leaving via empty requests on live thread then reappearing forgets the reused ID.
    answeredChoices.note('thread-1', 'req-reused', 'No', true, 1)
    answeredChoices.observeThreads([withoutReq], [withReq])
    answeredChoices.observeThreads([withReq], [withoutReq])
    expect(answeredChoices.sent('thread-1', 'req-reused')).toBeUndefined()

    // Regression: when thread A's answered request is forgotten (deleting A from the store) in the SAME observeThreads
    // call where thread R leaves the list, thread R must still be marked gone so a later reused ID on R is forgotten.
    answeredChoices.clear()
    const threadAWithReq = makeThread(10, { requests: [makeRequest('req-a', 'A')] })
    const threadAEmpty = makeThread(10, { requests: [] })
    const threadRWithReq = makeThread(11, { requests: [makeRequest('req-r', 'R')] })
    answeredChoices.note('thread-10', 'req-a', 'Allow', true, 1)
    answeredChoices.note('thread-11', 'req-r', 'Yes', true, 1)
    // Mark thread-10's request gone while thread-11 still has req-r live.
    answeredChoices.observeThreads([threadAEmpty, threadRWithReq], [threadAWithReq, threadRWithReq])
    // In one shell: thread-10 reuses req-a (forgetting & deleting thread-10) AND thread-11 leaves the list.
    answeredChoices.observeThreads([threadAWithReq], [threadAEmpty, threadRWithReq])
    expect(answeredChoices.sent('thread-10', 'req-a')).toBeUndefined()
    // When thread-11 returns with the same request ID, its earlier answer must be forgotten.
    answeredChoices.observeThreads([threadAWithReq, threadRWithReq], [threadAWithReq])
    expect(answeredChoices.sent('thread-11', 'req-r')).toBeUndefined()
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
