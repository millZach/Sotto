// @vitest-environment node
/**
 * Work-count guards and opt-in paired benchmark for `src/renderer/src/agents/threadFacts.ts`.
 *
 * Default CI runs only the deterministic work-count and reference-identity checks (never wall-clock timing).
 * Run the paired benchmark explicitly with:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/threadFactsHotPath.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { describe, expect, it, vi } from 'vitest'
import {
  describeNeedsYou,
  describeThread,
  describeThreads,
  EMPTY_NEEDS_YOU,
  groupByStatus,
  listThreads,
  organizeWorkspace,
  settledShelfRows,
  threadDescriber,
} from '../../src/renderer/src/agents/threadFacts'
import type { AgentProject, AgentState, AgentThread } from '../../src/shared/agents'
import { E2E_THREADS_NOW as NOW } from '../../src/shared/e2e'
import { threadsStateFixture } from '../fixtures/agentState'
import { syntheticModelCatalog } from '../fixtures/modelCatalog'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

function makeOwnerSidebarState(threadCount: number, options: {
  readonly includeDelegated?: boolean
  readonly includeSettled?: boolean
  readonly includeNeeds?: boolean
} = {}): { state: AgentState; snoozes: Map<string, number> } {
  const base = threadsStateFixture()
  const projects: AgentProject[] = Array.from({ length: 20 }, (_, i) => ({
    ...base.host.projects[0]!,
    id: `proj-${i}`,
    title: `Project ${i}`,
    path: `/workspace/project-${i}`,
    workspaceSettledAt: options.includeSettled && i >= 16 ? new Date(NOW - (i + 1) * 3_600_000).toISOString() : null,
  }))
  const openTemplates = base.host.threads.filter(t => !t.settledAt && !t.archivedAt && !t.workspaceSettledAt)
  const templates = openTemplates.length ? openTemplates : base.host.threads
  const threads: AgentThread[] = []
  const snoozes = new Map<string, number>()
  for (let i = 0; i < threadCount; i++) {
    const template = templates[i % templates.length]!
    const project = projects[i % projects.length]!
    const id = `thread-${i}`
    const updatedAt = new Date(NOW - i * 60_000).toISOString()
    const isSettled = options.includeSettled === true && i % 3 === 0
    const isDelegated = options.includeDelegated === true && i > 0 && i % 10 === 0
    const thread: AgentThread = {
      ...structuredClone(template),
      id,
      projectId: project.id,
      providerId: i % 2 === 0 ? 'claude' : 'codex',
      clientConnected: undefined,
      title: i % 25 === 0 ? `Schema migration task ${i}` : `Work thread ${i}`,
      updatedAt,
      status: i % 7 === 0 ? 'running' : 'idle',
      requests: options.includeNeeds === true && i % 50 === 0 ? template.requests : [],
      workspaceSettledAt: isSettled ? new Date(NOW - (i + 5) * 60_000).toISOString() : null,
      settledAt: null,
      archivedAt: null,
      failureSeen: undefined,
      failureId: undefined,
      ...(isDelegated ? { delegatedBy: `thread-${i - 1}` } : { delegatedBy: undefined }),
    }
    threads.push(thread)
    if (!isSettled && i % 15 === 0) snoozes.set(id, NOW + 3_600_000)
  }
  const providers = base.host.providers?.length
    ? base.host.providers
    : [
      { id: 'claude' as const, name: 'Claude Code', version: '1.0.0', connection: 'connected' as const, capabilities: base.host.capabilities },
      { id: 'codex' as const, name: 'Codex', version: '1.0.0', connection: 'connected' as const, capabilities: base.host.capabilities },
    ]
  const state: AgentState = {
    ...base,
    host: {
      ...base.host,
      providers,
      projects,
      models: [...base.host.models, ...syntheticModelCatalog()],
      threads,
    },
  }
  return { state, snoozes }
}

describe('threadFacts sidebar hot-path work-count guards', () => {
  it('skips per-thread toLocaleLowerCase on empty queries and returns EMPTY_NEEDS_YOU when nothing needs the user', () => {
    const { state, snoozes } = makeOwnerSidebarState(500, { includeDelegated: false, includeSettled: true, includeNeeds: false })
    const rows = describeThreads(state, NOW)
    const lowerSpy = vi.spyOn(String.prototype, 'toLocaleLowerCase')
    try {
      const listed = listThreads(rows, '')
      const org = organizeWorkspace(state, rows, '', null, true, NOW, false, snoozes)
      const needs = describeNeedsYou(rows, NOW)
      const lowerCalls = lowerSpy.mock.calls.length

      expect(lowerCalls).toBe(0)
      expect(listed.matching).toHaveLength(500)
      expect(listed.listed).toHaveLength(500)
      expect(org.matching).toBe(500)
      expect(needs).toBe(EMPTY_NEEDS_YOU)

      // Positive control: a non-empty search query exercises the lower-casing spy and returns matching threads.
      const searched = organizeWorkspace(state, rows, 'migration', null, true, NOW, false, snoozes)
      expect(lowerSpy.mock.calls.length).toBeGreaterThan(0)
      expect(searched.matching).toBeGreaterThan(0)
      expect(searched.matching).toBeLessThan(500)
    } finally {
      lowerSpy.mockRestore()
    }
  })

  it('avoids per-thread host.providers.some scans in threadDescriber and preserves === rows when unchanged', () => {
    const { state } = makeOwnerSidebarState(500, { includeDelegated: true, includeSettled: true, includeNeeds: false })
    const describeRows = threadDescriber()
    const first = describeRows(state, NOW)

    const providers = state.host.providers ?? []
    const someSpy = vi.spyOn(providers, 'some')
    try {
      const second = describeRows({ ...state, notice: 'Unchanged' }, NOW)
      const someCalls = someSpy.mock.calls.length

      expect(someCalls).toBe(0)
      expect(second).toBe(first)

      // Positive control: `describeThread` still delegates to `isThreadProviderConnected` -> `host.providers.some`.
      const single = describeThread(state, state.host.threads[0]!, NOW)
      expect(someSpy.mock.calls.length).toBeGreaterThan(0)
      expect(single.connected).toBe(true)

      // Provider disconnection still updates every affected row cleanly without scanning via providers.some.
      const disconnectedProviders = providers.map(p => (p.id === 'claude' ? { ...p, connection: 'disconnected' as const } : p))
      const afterDisconnect = describeRows({ ...state, host: { ...state.host, providers: disconnectedProviders } }, NOW)
      expect(afterDisconnect).not.toBe(first)
      expect(afterDisconnect[0]!.connected).toBe(false)
      expect(afterDisconnect[1]!.connected).toBe(true)
    } finally {
      someSpy.mockRestore()
    }
  })

  it.skipIf(!PERF_BENCH)('benchmarks organizeWorkspace, groupByStatus, settledShelfRows, and threadDescriber at 1,000 threads', () => {
    const RUNS = 7
    const { state: mixedState, snoozes } = makeOwnerSidebarState(1_000, { includeDelegated: true, includeSettled: true, includeNeeds: true })
    const mixedRows = describeThreads(mixedState, NOW)
    const mixedOrg = organizeWorkspace(mixedState, mixedRows, '', null, true, NOW, false, snoozes)

    const { state: openState } = makeOwnerSidebarState(1_000, { includeDelegated: false, includeSettled: false, includeNeeds: false })
    const openRows = describeThreads(openState, NOW)
    const openOrg = organizeWorkspace(openState, openRows, '', null, false, NOW)

    const settledOnlyState: AgentState = {
      ...openState,
      host: {
        ...openState.host,
        threads: openState.host.threads.map((th, i) => ({ ...th, workspaceSettledAt: new Date(NOW - i * 60_000).toISOString() })),
      },
    }
    const settledOnlyRows = describeThreads(settledOnlyState, NOW)
    const settledOrg = organizeWorkspace(settledOnlyState, settledOnlyRows, '', null, false, NOW)

    const measure = (fn: () => void): { median: number; min: number; max: number } => {
      fn()
      const samples: number[] = []
      for (let run = 0; run < RUNS; run++) {
        const start = performance.now()
        fn()
        samples.push(performance.now() - start)
      }
      return {
        median: round(median(samples), 2),
        min: round(Math.min(...samples), 2),
        max: round(Math.max(...samples), 2),
      }
    }

    const organizeEmpty1000x10Ms = measure(() => {
      for (let i = 0; i < 10; i++) {
        const out = organizeWorkspace(mixedState, mixedRows, '', null, true, NOW, false, snoozes)
        if (out.matching === 0) throw new Error('expected matches')
      }
    })

    const organizeSearch1000x10Ms = measure(() => {
      for (let i = 0; i < 10; i++) {
        const out = organizeWorkspace(mixedState, mixedRows, 'migration', null, true, NOW, false, snoozes)
        if (out.matching === 0) throw new Error('expected search matches')
      }
    })

    const groupByStatus1000x10Ms = measure(() => {
      for (let i = 0; i < 10; i++) {
        const out = groupByStatus(openOrg.open)
        if (out.working.length + out.recent.length !== 1_000) throw new Error('expected all open rows')
      }
    })

    const settledShelf1000x10Ms = measure(() => {
      for (let i = 0; i < 10; i++) {
        const out = settledShelfRows(settledOrg.settled)
        if (out.length !== 1_000) throw new Error('expected all settled rows')
      }
    })

    const describerOneChanged1000x20Ms = measure(() => {
      const describeRows = threadDescriber()
      let current = openState
      describeRows(current, NOW)
      for (let i = 0; i < 20; i++) {
        const threads = current.host.threads.slice()
        const idx = (i * 17) % threads.length
        threads[idx] = { ...threads[idx]!, title: `Updated ${i}` }
        current = { ...current, host: { ...current.host, threads } }
        const rows = describeRows(current, NOW)
        if (rows.length !== 1_000) throw new Error('expected 1000 rows')
      }
    })

    console.info(`THREAD-FACTS-BENCH ${JSON.stringify({
      runs: RUNS,
      mixedOpenFolders: mixedOrg.open.length,
      organizeEmpty1000x10Ms,
      organizeSearch1000x10Ms,
      groupByStatus1000x10Ms,
      settledShelf1000x10Ms,
      describerOneChanged1000x20Ms,
    })}`)
  })
})
