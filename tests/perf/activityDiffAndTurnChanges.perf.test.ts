// @vitest-environment node
/**
 * Work-count guards and opt-in paired benchmark for `diffLineCounts`, `displayDiff`, `activityChanges`,
 * `turnChanges`, `nestActivities`, and `activityLeadKind` in `src/renderer/src/agents/threadActivityView.ts`.
 *
 * Default CI runs only the deterministic work-count and output sanity checks (never wall-clock timing).
 * Run the paired benchmark explicitly with:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/activityDiffAndTurnChanges.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { describe, expect, it, vi } from 'vitest'
import type { AgentActivity } from '../../src/shared/agentActivity'
import {
  activityChanges,
  activityLeadKind,
  diffLineCounts,
  displayDiff,
  nestActivities,
  turnChanges,
  type ActivityGroup,
} from '../../src/renderer/src/agents/threadActivityView'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

const AT = '2026-12-15T16:30:00.000Z'

function makeBeforeAfterDiff(lines: number): string {
  const before = Array.from({ length: lines }, (_, i) => `  const legacy_${i} = computeOldStep(${i})`).join('\n')
  const after = Array.from({ length: lines + 8 }, (_, i) => `  const fast_${i} = computeNewStep(${i})`).join('\n')
  return `--- before\n${before}\n+++ after\n${after}\n`
}

function makeUnifiedDiff(lines: number): string {
  const body: string[] = ['--- a/src/example.ts', '+++ b/src/example.ts', `@@ -1,${lines} +1,${lines + 4} @@ export function run`]
  for (let i = 0; i < lines; i++) {
    if (i % 4 === 0) body.push(`-  const oldVal${i} = step(${i})`)
    else if (i % 4 === 1) body.push(`+  const newVal${i} = fastStep(${i})`)
    else body.push(`   return value${i}`)
  }
  for (let i = 0; i < 4; i++) body.push(`+  // extra line ${i}`)
  return `${body.join('\n')}\n`
}

function makeActivity(sequence: number, patch: Partial<AgentActivity> = {}): AgentActivity {
  return {
    id: `act-${sequence}`,
    turnId: 'turn-1',
    kind: 'command',
    status: 'completed',
    title: `Command ${sequence}`,
    sequence,
    startedAt: AT,
    ...patch,
  }
}

function makeCommandOnlyGroups(count: number): ActivityGroup[] {
  const records = Array.from({ length: count }, (_, i) => makeActivity(i + 1))
  return [{ key: 'turn-1:m1:act-1', turnId: 'turn-1', anchorMessageId: 'm1', records }]
}

function makeMixedTurnGroups(totalRecords: number, fileChangeCount: number): ActivityGroup[] {
  const beforeAfter = makeBeforeAfterDiff(60)
  const unified = makeUnifiedDiff(80)
  const records: AgentActivity[] = []
  for (let i = 0; i < totalRecords; i++) {
    if (i < fileChangeCount) {
      records.push(makeActivity(i + 1, {
        kind: 'file-change',
        title: `Edit file ${i}`,
        changes: [{ path: `src/file_${i}.ts`, kind: 'edit', diff: i % 2 === 0 ? beforeAfter : unified }],
      }))
    } else {
      records.push(makeActivity(i + 1))
    }
  }
  return [{ key: 'turn-1:m1:act-1', turnId: 'turn-1', anchorMessageId: 'm1', records }]
}

function makeWriteRecord(lines: number): AgentActivity {
  const content = Array.from({ length: lines }, (_, i) => `export const row_${i} = ${i}`).join('\n')
  return makeActivity(999, {
    kind: 'file-change',
    title: 'Write',
    changes: [{ path: 'src/generated.ts', kind: 'Write' }],
    text: JSON.stringify({ file_path: 'src/generated.ts', content }),
  })
}

describe('threadActivityView diff and turnChanges work-count guards', () => {
  // Run before prototype spies so V8's String/Array/Set fast-path protector cells stay intact during timing.
  it.skipIf(!PERF_BENCH)('benchmarks diffLineCounts, displayDiff, activityChanges, turnChanges, nestActivities, and activityLeadKind', () => {
    const RUNS = 7
    const beforeAfterDiffs = Array.from({ length: 40 }, (_, i) => makeBeforeAfterDiff(80 + (i % 20)))
    const unifiedDiffs = Array.from({ length: 40 }, (_, i) => makeUnifiedDiff(120 + (i % 20)))
    const commandOnlyGroups = makeCommandOnlyGroups(120)
    const mixedGroups = makeMixedTurnGroups(120, 6)
    const flatRecords = makeCommandOnlyGroups(80)[0]!.records
    const fileRecords = mixedGroups[0]!.records.slice(0, 6)
    const writeRecord = makeWriteRecord(200)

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

    const diffLineCountsBeforeAfter40x40Ms = measure(() => {
      let sum = 0
      for (let r = 0; r < 40; r++) {
        for (let i = 0; i < beforeAfterDiffs.length; i++) {
          const c = diffLineCounts(beforeAfterDiffs[i]!)
          sum += c.added + c.removed
        }
      }
      if (sum === 0) throw new Error('expected line counts')
    })

    const diffLineCountsUnified40x40Ms = measure(() => {
      let sum = 0
      for (let r = 0; r < 40; r++) {
        for (let i = 0; i < unifiedDiffs.length; i++) {
          const c = diffLineCounts(unifiedDiffs[i]!)
          sum += c.added + c.removed
        }
      }
      if (sum === 0) throw new Error('expected unified counts')
    })

    const turnChangesNoEdits120x200Ms = measure(() => {
      let count = 0
      for (let r = 0; r < 200; r++) count += turnChanges(commandOnlyGroups).length
      if (count !== 0) throw new Error('expected 0 changes')
    })

    const turnChangesMixed120x40Ms = measure(() => {
      let count = 0
      for (let r = 0; r < 40; r++) count += turnChanges(mixedGroups).length
      if (count !== 40 * 6) throw new Error('expected 6 changes')
    })

    const nestActivitiesFlat80x500Ms = measure(() => {
      let count = 0
      for (let r = 0; r < 500; r++) count += nestActivities(flatRecords).length
      if (count !== 500 * 80) throw new Error('expected 80 roots')
    })

    const activityChangesCachedWrite200x100Ms = measure(() => {
      let len = 0
      for (let r = 0; r < 100; r++) len += activityChanges(writeRecord)[0]!.diff!.length
      if (len === 0) throw new Error('expected write diff')
    })

    const activityLeadKind6x2000Ms = measure(() => {
      let matched = 0
      for (let r = 0; r < 2000; r++) {
        for (let i = 0; i < fileRecords.length; i++) {
          if (activityLeadKind(fileRecords[i]!) === 'edited') matched++
        }
      }
      if (matched !== 2000 * 6) throw new Error('expected edited lead')
    })

    console.info(`ACTIVITY-DIFF-BENCH ${JSON.stringify({
      runs: RUNS,
      diffLineCountsBeforeAfter40x40Ms,
      diffLineCountsUnified40x40Ms,
      turnChangesNoEdits120x200Ms,
      turnChangesMixed120x40Ms,
      nestActivitiesFlat80x500Ms,
      activityChangesCachedWrite200x100Ms,
      activityLeadKind6x2000Ms,
    })}`)
  })

  it('avoids String.split in diffLineCounts, Set allocations in flat nestActivities and activityLeadKind, and sort work in empty turnChanges', () => {
    const beforeAfter = makeBeforeAfterDiff(100)
    const unified = makeUnifiedDiff(100)
    let baCounts: ReturnType<typeof diffLineCounts>
    let uCounts: ReturnType<typeof diffLineCounts>
    const splitSpy = vi.spyOn(String.prototype, 'split')
    const joinSpy = vi.spyOn(Array.prototype, 'join')
    try {
      baCounts = diffLineCounts(beforeAfter)
      uCounts = diffLineCounts(unified)
      const splitCalls = splitSpy.mock.calls.length
      const joinCalls = joinSpy.mock.calls.length

      const probeSplit = 'a\nb'.split('\n')
      const probeJoin = ['a', 'b'].join('\n')
      const splitAfterProbe = splitSpy.mock.calls.length
      const joinAfterProbe = joinSpy.mock.calls.length

      expect(splitCalls).toBe(0)
      expect(joinCalls).toBe(0)
      expect(splitAfterProbe - splitCalls).toBe(1)
      expect(joinAfterProbe - joinCalls).toBe(1)
      expect(probeSplit).toEqual(['a', 'b'])
      expect(probeJoin).toBe('a\nb')
    } finally {
      splitSpy.mockRestore()
      joinSpy.mockRestore()
    }
    expect(baCounts).toEqual({ added: 108, removed: 100 })
    expect(uCounts).toEqual({ added: 29, removed: 25 })
    expect(displayDiff(beforeAfter).startsWith('-  const legacy_0')).toBe(true)

    const flatRecords = makeCommandOnlyGroups(60)[0]!.records
    const commandOnlyGroups = makeCommandOnlyGroups(60)
    const fileRecord = makeActivity(1, {
      kind: 'file-change',
      title: 'Edit files',
      changes: [
        { path: 'src/a.ts', kind: 'create' },
        { path: 'src/b.ts', kind: 'add' },
        { path: 'src/c.ts', kind: 'create' },
        { path: 'src/d.ts', kind: 'add' },
      ],
    })
    let nested: ReturnType<typeof nestActivities>
    let emptyChanges: ReturnType<typeof turnChanges>
    let lead: ReturnType<typeof activityLeadKind>
    const sortSpy = vi.spyOn(Array.prototype, 'sort')
    // Attach Set.prototype.add last so Vitest's own vi.spyOn registration never lands in setAddCalls.
    const setAddSpy = vi.spyOn(Set.prototype, 'add')
    try {
      nested = nestActivities(flatRecords)
      emptyChanges = turnChanges(commandOnlyGroups)
      lead = activityLeadKind(fileRecord)
      const setAddCalls = setAddSpy.mock.calls.length
      const sortCalls = sortSpy.mock.calls.length

      const probeSet = new Set(['a'])
      const probeSort = [2, 1].sort((a, b) => a - b)
      const setAfterProbe = setAddSpy.mock.calls.length
      const sortAfterProbe = sortSpy.mock.calls.length

      expect(setAddCalls).toBe(0)
      expect(sortCalls).toBe(0)
      expect(setAfterProbe - setAddCalls).toBe(1)
      expect(sortAfterProbe - sortCalls).toBe(1)
      expect(probeSet.has('a')).toBe(true)
      expect(probeSort).toEqual([1, 2])
    } finally {
      setAddSpy.mockRestore()
      sortSpy.mockRestore()
    }
    expect(nested).toHaveLength(60)
    expect(emptyChanges).toEqual([])
    expect(lead).toBe('created')

    // Repeated activityChanges calls on a Write record reuse the cached diff without re-joining.
    const writeRecord = makeWriteRecord(100)
    const first = activityChanges(writeRecord)
    let second: readonly unknown[]
    const cacheJoinSpy = vi.spyOn(Array.prototype, 'join')
    try {
      second = activityChanges(writeRecord)
      const cacheJoinCalls = cacheJoinSpy.mock.calls.length
      const probe = ['x', 'y'].join('\n')
      const cacheJoinAfterProbe = cacheJoinSpy.mock.calls.length

      expect(cacheJoinCalls).toBe(0)
      expect(cacheJoinAfterProbe - cacheJoinCalls).toBe(1)
      expect(probe).toBe('x\ny')
    } finally {
      cacheJoinSpy.mockRestore()
    }
    expect(second).toBe(first)
  })
})
