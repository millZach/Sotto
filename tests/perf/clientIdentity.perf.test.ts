// @vitest-environment node
/**
 * `clientIdentity` (`mapHostReferences`, `parseHostEntityKey`, `projectClientAgentState`) and
 * `hostClientBridge` hot-path work-count guards and paired benchmark.
 *
 * `mapHostReferences` runs on every streaming `detail-delta` (`desktopHostRouter.ts`), every
 * command route/validation (`ipcCore.ts`, `preload/index.ts`, `desktopHostRouter.ts`), and every
 * preload response in `hostClientBridge.ts` (`gitChanges.review`, `files.list`, `subagents`, etc.).
 * Structural identity and allocation guards always run in CI with no wall-clock budgets; the timed
 * benchmark runs only when `SOTTO_PERF_BENCH=1` is set (`docs/ci.md`).
 */
import { describe, expect, it, vi } from 'vitest'
import {
  hostEntityKey,
  mapHostReferences,
  parseHostEntityKey,
  projectClientAgentState,
} from '../../src/shared/clientIdentity'
import { hostClientBridge } from '../../src/preload/hostClientBridge'
import type { AgentState, AgentThread } from '../../src/shared/agents'
import { threadsStateFixture } from '../fixtures/agentState'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

const HOST_A = '33333333-3333-4333-8333-333333333333'
const HOST_B = '44444444-4444-4444-8444-444444444444'

function makeGitDiffResponse(fileCount: number, linesPerFile: number, threadId: string) {
  return {
    threadId,
    branch: 'perf/client-identity-copy-on-write',
    files: Array.from({ length: fileCount }, (_, f) => ({
      path: `src/main/module-${f}/handler.ts`,
      status: 'modified',
      additions: linesPerFile,
      deletions: 4,
      hunks: [{
        header: `@@ -1,4 +1,${linesPerFile} @@`,
        lines: Array.from({ length: linesPerFile }, (_, l) => ({
          kind: 'add',
          oldLine: null,
          newLine: l + 1,
          text: `  const value_${f}_${l} = computeMetric(${f}, ${l})`,
        })),
      }],
    })),
  }
}

function makeOwnerScaleState(threadCount: number): AgentState {
  const base = threadsStateFixture()
  base.hostId = HOST_A
  const template = base.host.threads[0]!
  base.host.threads = Array.from({ length: threadCount }, (_, index): AgentThread => ({
    ...template,
    id: `thread-${index}`,
    title: `Thread ${index}`,
    projectId: `project-${index % 12}`,
  }))
  base.host.projects = Array.from({ length: 12 }, (_, index) => ({
    id: `project-${index}`,
    title: `Project ${index}`,
    path: `/repo/project-${index}`,
    providerId: 'claude',
  }))
  base.threadDrafts = [
    { threadId: 'thread-0', text: 'Draft 0', attachments: [], revision: 1 },
    { threadId: 'thread-1', text: 'Draft 1', attachments: [], revision: 2 },
  ] as unknown as AgentState['threadDrafts']
  return base
}

describe('clientIdentity and hostClientBridge work-count guards', () => {
  it('preserves exact reference identity via copy-on-write in mapHostReferences and avoids Object.entries/fromEntries', () => {
    const diff = makeGitDiffResponse(12, 30, 'thread-1')
    const entriesSpy = vi.spyOn(Object, 'entries')
    const fromEntriesSpy = vi.spyOn(Object, 'fromEntries')
    try {
      // Identity collector (like desktopHostRouter.route scanning for host IDs) returns exact input with zero allocations.
      const seenHosts = new Set<string>()
      const collected = mapHostReferences(diff, id => {
        const parsed = parseHostEntityKey(id)
        if (parsed) seenHosts.add(parsed.hostId)
        return id
      })
      const keyed = mapHostReferences(diff, id => hostEntityKey(HOST_A, id))
      const busy = { busyThreadIds: [hostEntityKey(HOST_A, 't1'), hostEntityKey(HOST_A, 't2')], meta: { count: 2 } }
      const idempotentBusy = mapHostReferences(busy, id => parseHostEntityKey(id) ? id : hostEntityKey(HOST_A, id))
      const entriesCalls = entriesSpy.mock.calls.length
      const fromEntriesCalls = fromEntriesSpy.mock.calls.length

      expect(entriesCalls).toBe(0)
      expect(fromEntriesCalls).toBe(0)
      expect(collected).toBe(diff)
      expect(seenHosts.size).toBe(0)

      // Rewriting only top-level threadId clones only the outer wrapper; nested files/hunks/lines keep === identity.
      expect(keyed).not.toBe(diff)
      expect(keyed.threadId).toBe(hostEntityKey(HOST_A, 'thread-1'))
      expect(keyed.files).toBe(diff.files)
      expect(keyed.files[0]).toBe(diff.files[0])
      expect(keyed.files[0]!.hunks[0]!.lines[0]).toBe(diff.files[0]!.hunks[0]!.lines[0])

      // Rewriting an already-keyed referenceList with an idempotent mapper keeps === identity on the list and object.
      expect(idempotentBusy).toBe(busy)
    } finally {
      entriesSpy.mockRestore()
      fromEntriesSpy.mockRestore()
    }
  })

  it('preserves unchanged nested subtrees across hostClientBridge reads and avoids Object.keys in projectClientAgentState', async () => {
    const rawDiff = makeGitDiffResponse(8, 25, 'thread-1')
    const state = makeOwnerScaleState(120)
    const wrapped = hostClientBridge({
      agents: {
        get: async () => state,
      },
      gitChanges: {
        review: async (req: { threadId: string }) => {
          expect(req.threadId).toBe('thread-1')
          return rawDiff
        },
      },
    })

    // Seed local hostId through agents.get().
    await wrapped.agents.get()
    const review = await wrapped.gitChanges.review({ threadId: hostEntityKey(HOST_A, 'thread-1') })
    expect(review.threadId).toBe(hostEntityKey(HOST_A, 'thread-1'))
    expect(review.files).toBe(rawDiff.files)

    // projectClientAgentState compares top/host fields without allocating Object.keys arrays.
    const first = projectClientAgentState(state)
    const nextState: AgentState = {
      ...state,
      host: {
        ...state.host,
        projects: state.host.projects.map(p => ({ ...p })),
        threads: [
          { ...state.host.threads[0]!, id: 'thread-new', title: 'New' },
          ...state.host.threads,
        ],
      },
      threadDrafts: (state.threadDrafts ?? []).map(d => ({ ...d })),
    }
    const keysSpy = vi.spyOn(Object, 'keys')
    try {
      const second = projectClientAgentState(nextState, first)
      const keysCalls = keysSpy.mock.calls.length
      expect(keysCalls).toBe(0)
      expect(second.output.host.threads).toHaveLength(121)
      expect(second.output.host.threads[1]).toBe(first.output.host.threads[0])
      expect(second.output.host.projects).toBe(first.output.host.projects)
    } finally {
      keysSpy.mockRestore()
    }
  })

  it.skipIf(!PERF_BENCH)('benchmarks mapHostReferences, parseHostEntityKey, and projectClientAgentState at owner scale', () => {
    const RUNS = 7
    const gitDiff = makeGitDiffResponse(40, 120, 'thread-1')
    const delta = {
      threadId: 'thread-1',
      baseRevision: 42,
      revision: 43,
      messageDeltas: [{ id: 'm1', appendText: 'streaming token chunk ' }],
      activityDeltas: [],
    }
    const keysPool = Array.from({ length: 1_000 }, (_, i) =>
      i % 2 === 0 ? `thread-${i}` : hostEntityKey(i % 4 === 1 ? HOST_A : HOST_B, `thread-${i}`),
    )
    const baseState = makeOwnerScaleState(1_070)
    const firstProjection = projectClientAgentState(baseState)
    const shiftedState: AgentState = {
      ...baseState,
      host: {
        ...baseState.host,
        projects: baseState.host.projects.map(p => ({ ...p })),
        threads: [
          { ...baseState.host.threads[0]!, id: 'thread-prepended', title: 'Prepended' },
          ...baseState.host.threads,
        ],
      },
      threadDrafts: (baseState.threadDrafts ?? []).map(d => ({ ...d })),
    }

    const mapDiffMs: number[] = []
    const mapDeltaMs: number[] = []
    const parseKeyMs: number[] = []
    const projectShiftMs: number[] = []

    for (let run = 0; run <= RUNS; run++) {
      // 1. mapHostReferences over 40-file x 120-line git diff response x 20
      const tDiff0 = performance.now()
      let lastDiff: unknown
      for (let i = 0; i < 20; i++) {
        lastDiff = mapHostReferences(gitDiff, id => parseHostEntityKey(id) ? id : hostEntityKey(HOST_A, id))
      }
      const diffElapsed = performance.now() - tDiff0
      expect(lastDiff).toBeTruthy()

      // 2. mapHostReferences on streaming detail-delta x 5,000
      const tDelta0 = performance.now()
      let lastDelta: unknown
      for (let i = 0; i < 5_000; i++) {
        lastDelta = mapHostReferences(delta, id => hostEntityKey(HOST_A, id))
      }
      const deltaElapsed = performance.now() - tDelta0
      expect(lastDelta).toBeTruthy()

      // 3. parseHostEntityKey x 50,000 (50% bare IDs, 50% host-keyed IDs)
      const tParse0 = performance.now()
      let hits = 0
      for (let rep = 0; rep < 50; rep++) {
        for (let i = 0; i < keysPool.length; i++) {
          if (parseHostEntityKey(keysPool[i]!) !== null) hits++
        }
      }
      const parseElapsed = performance.now() - tParse0
      expect(hits).toBe(25_000)

      // 4. projectClientAgentState with 1,070 shifted threads + rebuilt projects/drafts x 20
      const tProj0 = performance.now()
      let lastProj = firstProjection
      for (let i = 0; i < 20; i++) {
        lastProj = projectClientAgentState(shiftedState, firstProjection)
      }
      const projElapsed = performance.now() - tProj0
      expect(lastProj.output.host.threads).toHaveLength(1_071)

      if (run > 0) {
        mapDiffMs.push(diffElapsed)
        mapDeltaMs.push(deltaElapsed)
        parseKeyMs.push(parseElapsed)
        projectShiftMs.push(projElapsed)
      }
    }

    console.info(`CLIENT-IDENTITY-BENCH ${JSON.stringify({
      runs: RUNS,
      mapGitDiffX20Ms: { median: round(median(mapDiffMs), 2), min: round(Math.min(...mapDiffMs), 2), max: round(Math.max(...mapDiffMs), 2) },
      mapDetailDeltaX5000Ms: { median: round(median(mapDeltaMs), 2), min: round(Math.min(...mapDeltaMs), 2), max: round(Math.max(...mapDeltaMs), 2) },
      parseHostKeyX50kMs: { median: round(median(parseKeyMs), 2), min: round(Math.min(...parseKeyMs), 2), max: round(Math.max(...parseKeyMs), 2) },
      projectShifted1070X20Ms: { median: round(median(projectShiftMs), 2), min: round(Math.min(...projectShiftMs), 2), max: round(Math.max(...projectShiftMs), 2) },
    })}`)
  }, 120_000)
})
