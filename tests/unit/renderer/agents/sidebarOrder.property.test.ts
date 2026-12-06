import { describe, expect, it } from 'vitest'

import type { AgentProject, AgentRequest, AgentState, AgentThread } from '../../../../src/shared/agents'
import {
  delegationTops,
  describeNeedsYou,
  describeThreads,
  elapsedLabel,
  groupByStatus,
  holdSettledRows,
  isSnoozed,
  NEEDS_YOU_FAILED_SHOWN_MAX,
  NEEDS_YOU_SHOWN_MAX,
  organizeWorkspace,
  settledAtOf,
  settledShelfRows,
  snoozedShelfRows,
  type StatusGroupName,
  type ThreadRow,
} from '../../../../src/renderer/src/agents/threadFacts'
import { assertProperty, type SeededRng } from '../../shared/seededProperty'

/**
 * Property tests for sidebar delegation roll-up, Needs you queue ordering, workspace
 * folder/shelf partitioning, word-match priority, and held-gap stability
 * (src/renderer/src/agents/threadFacts.ts; ADR-0081, ADR-0135, ADR-0167, ADR-0175, ADR-0201,
 * #2866, 5ef6336d5, dbdebee89).
 *
 * Historical bug classes covered:
 * - Delegated children leaking into top-level Open/Recent/Settled when their parent is settled,
 *   missing (orphaned), or in a cycle, or orphaned waits being stranded out of Needs you.
 * - Swarm leads losing their own top-level row when swarms are enabled, or angle children failing
 *   to fold under their lead.
 * - Needs you queue misordering permissions / questions / failures or drifting when a search query is typed.
 * - Snoozed threads failing to wake when they need the user, or expired snoozes staying asleep.
 * - Word-only search matches sorting ahead of title/row matches in folders, status groups, Snoozed, or Settled.
 * - Disconnected working rows showing in "Working now" instead of "Recent", or status order thrashing on `updatedAt`.
 * - Held settled rows inflating open folder `working`/`needs` counts or leaking whole-project settlements.
 */

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0)
const MINUTE = 60_000

const iso = (ms: number): string => new Date(ms).toISOString()

function makeProject(id: string, title: string, settledAt?: string): AgentProject {
  return {
    id,
    title,
    path: `/work/${id}`,
    ...(settledAt !== undefined ? { workspaceSettledAt: settledAt } : {}),
  } as AgentProject
}

function makeRequest(id: string, kind: 'permission' | 'question', sinceMs?: number): AgentRequest {
  return {
    id,
    kind,
    text: `${kind} ${id}`,
    ...(sinceMs !== undefined ? { since: iso(sinceMs) } : {}),
  } as AgentRequest
}

type ThreadFlavor = 'approval' | 'question' | 'failed' | 'working' | 'bg-command' | 'done' | 'settled-thread' | 'archived'

function makeThread(
  rng: SeededRng,
  id: string,
  projectId: string,
  flavor: ThreadFlavor,
  extra: Partial<AgentThread> = {},
): AgentThread {
  const baseTime = NOW - rng.int(2, 500) * MINUTE
  const runningStarted = baseTime - rng.int(1, 20) * MINUTE
  const requests: AgentRequest[] = flavor === 'approval'
    ? [makeRequest(`req-${id}`, 'permission', rng.bool(0.75) ? baseTime : undefined)]
    : flavor === 'question'
      ? [makeRequest(`req-${id}`, 'question', rng.bool(0.75) ? baseTime : undefined)]
      : []

  return {
    id,
    title: `Thread ${id} ${rng.pick(['alpha', 'beta', 'gamma', 'delta'])}`,
    projectId,
    providerId: rng.bool(0.8) ? 'claude' : 'codex',
    status: flavor === 'working' ? 'running' : flavor === 'failed' ? 'error' : 'idle',
    requests,
    messages: [
      { id: `u-${id}`, role: 'user', text: `Prompt for ${id}`, createdAt: iso(baseTime - MINUTE) },
      { id: `a-${id}`, role: 'assistant', text: `Reply for ${id}`, createdAt: iso(baseTime) },
    ],
    updatedAt: iso(baseTime + rng.int(0, 10) * MINUTE),
    ...(flavor === 'working' ? { activities: [{ id: `act-${id}`, turnId: `turn-${id}`, sequence: 1, kind: 'turn', status: 'running', title: 'Turn', startedAt: iso(runningStarted) }] } : {}),
    ...(flavor === 'bg-command' ? { backgroundWork: [{ id: `bg-${id}`, type: 'command', label: 'Running check' }] } : {}),
    ...(flavor === 'failed' ? { failureId: `fail-${id}`, failureSince: rng.bool(0.75) ? iso(baseTime) : undefined } : {}),
    ...(flavor === 'settled-thread' ? { workspaceSettledAt: iso(baseTime + MINUTE) } : {}),
    ...(flavor === 'archived' ? { archivedAt: iso(baseTime + MINUTE) } : {}),
    ...extra,
  } as AgentThread
}

function makeState(projects: readonly AgentProject[], threads: readonly AgentThread[], connectedProviders: readonly ('claude' | 'codex')[] = ['claude', 'codex']): AgentState {
  return {
    activeProjectId: projects[0]?.id ?? null,
    activeThreadId: null,
    host: {
      name: 'This computer',
      connected: connectedProviders.length > 0,
      providers: connectedProviders.map(id => ({ id, connected: true })),
      projects: [...projects],
      models: [],
      threads: [...threads],
    },
  } as unknown as AgentState
}

const needRankOf = (row: Pick<ThreadRow, 'state' | 'waitingFor'>): number =>
  row.waitingFor === 'approval' ? 3 : row.waitingFor === 'question' ? 2 : row.state === 'needs' ? 1 : 0

describe('sidebarOrder and threadFacts properties', () => {
  it('folds delegated trees and cycles safely, preserves swarm leads, isolates orphans, and rolls up wait priority', () => {
    interface DelegationCase {
      readonly swarms: boolean
      readonly projects: readonly AgentProject[]
      readonly threads: readonly AgentThread[]
      readonly cycleIds: readonly string[]
      readonly orphanIds: readonly string[]
      readonly swarmLeadId: string
      readonly swarmAngleId: string
    }

    assertProperty<DelegationCase>({
      name: 'delegationTops cycle safety, orphan isolation, swarm lead retention, and wait roll-up',
      seed: 0x701d4401,
      trials: 90,
      generate: rng => {
        const swarms = rng.bool()
        const projects = [makeProject('p1', 'Alpha'), makeProject('p2', 'Beta')]
        const flavors: readonly ThreadFlavor[] = ['approval', 'question', 'failed', 'working', 'bg-command', 'done', 'settled-thread']
        const rootOpen = makeThread(rng, 'root-open', 'p1', rng.pick(['done', 'working', 'failed', 'question', 'approval']))
        const rootSettled = makeThread(rng, 'root-settled', 'p1', 'settled-thread')
        const childA = makeThread(rng, 'child-a', 'p1', rng.pick(flavors), { delegatedBy: 'root-open' })
        const grandChildA = makeThread(rng, 'grand-a', 'p1', rng.pick(flavors), { delegatedBy: 'child-a' })
        const childUnderSettled = makeThread(rng, 'child-settled', 'p1', rng.pick(['approval', 'question', 'working', 'done']), { delegatedBy: 'root-settled' })

        // Swarm lead delegated by root-open, plus an angle child under the swarm lead.
        const swarmLeadId = 'swarm-lead'
        const swarmAngleId = 'swarm-angle'
        const swarmLead = makeThread(rng, swarmLeadId, 'p2', rng.pick(['done', 'working', 'failed']), {
          delegatedBy: 'root-open',
          swarm: { leadThreadId: swarmLeadId },
        } as Partial<AgentThread>)
        const swarmAngle = makeThread(rng, swarmAngleId, 'p2', rng.pick(flavors), {
          delegatedBy: swarmLeadId,
          swarm: { leadThreadId: swarmLeadId },
        } as Partial<AgentThread>)

        // Orphaned delegated threads (missing parent) — one waiting, one non-waiting.
        const orphanWait = makeThread(rng, 'orphan-wait', 'p2', rng.bool() ? 'approval' : 'question', { delegatedBy: 'deleted-parent' })
        const orphanIdle = makeThread(rng, 'orphan-idle', 'p2', rng.pick(['done', 'working', 'failed']), { delegatedBy: 'deleted-parent' })

        // Explicit 2-cycle, a tail pointing into the cycle, and self-loop to verify termination and exclusion.
        const cyc1 = makeThread(rng, 'cyc-1', 'p2', rng.pick(['done', 'working', 'approval']), { delegatedBy: 'cyc-2' })
        const cyc2 = makeThread(rng, 'cyc-2', 'p2', rng.pick(['done', 'working']), { delegatedBy: 'cyc-1' })
        const cycTail = makeThread(rng, 'cyc-tail', 'p2', rng.pick(['done', 'working']), { delegatedBy: 'cyc-1' })
        const selfLoop = makeThread(rng, 'self-loop', 'p2', 'done', { delegatedBy: 'self-loop' })

        const threads = rng.shuffle([
          rootOpen, rootSettled, childA, grandChildA, childUnderSettled,
          swarmLead, swarmAngle, orphanWait, orphanIdle, cyc1, cyc2, cycTail, selfLoop,
        ])
        return {
          swarms,
          projects,
          threads,
          cycleIds: ['cyc-1', 'cyc-2', 'cyc-tail', 'self-loop'],
          orphanIds: ['orphan-wait', 'orphan-idle'],
          swarmLeadId,
          swarmAngleId,
        }
      },
      check: ({ swarms, projects, threads, cycleIds, orphanIds, swarmLeadId, swarmAngleId }) => {
        const tops = delegationTops(threads, swarms)
        const byId = new Map(threads.map(thread => [thread.id, thread]))

        // Cycles and orphans never appear as keys in `tops`; every mapped top exists and is not self.
        for (const id of [...cycleIds, ...orphanIds]) expect(tops.has(id)).toBe(false)
        for (const [childId, topId] of tops) {
          expect(childId).not.toBe(topId)
          expect(byId.has(topId)).toBe(true)
          expect(tops.has(topId)).toBe(false)
        }

        // Swarm lead behavior toggles cleanly with `swarms`.
        if (swarms) {
          expect(tops.has(swarmLeadId)).toBe(false)
          expect(tops.get(swarmAngleId)).toBe(swarmLeadId)
        } else {
          expect(tops.get(swarmLeadId)).toBe('root-open')
          expect(tops.get(swarmAngleId)).toBe('root-open')
        }
        expect(tops.get('child-settled')).toBe('root-settled')

        const state = makeState(projects, threads)
        const rows = describeThreads(state, NOW)
        const org = organizeWorkspace(state, rows, '', null, true, NOW, swarms)

        const allFolderIds = new Set([
          ...org.open.flatMap(f => f.rows.map(r => r.thread.id)),
          ...(org.snoozed ?? []).flatMap(f => f.rows.map(r => r.thread.id)),
          ...org.settled.flatMap(f => f.rows.map(r => r.thread.id)),
        ])

        // No delegated child (mapped, orphaned, or cyclic) ever leaks into Open/Snoozed/Settled folders.
        for (const thread of threads) {
          const isChild = typeof thread.delegatedBy === 'string' && thread.delegatedBy.trim() !== ''
            && !(swarms && thread.swarm?.leadThreadId === thread.id)
          expect(allFolderIds.has(thread.id)).toBe(!isChild)
        }

        // Orphaned approval/question surfaces in Needs you; orphaned idle/working/failed stays out.
        const needsIds = new Set(org.needsYou.entries.map(e => e.row.thread.id))
        expect(needsIds.has('orphan-wait')).toBe(true)
        expect(needsIds.has('orphan-idle')).toBe(false)

        // Verify roll-up priority on `root-open` against direct descendant rows.
        const rawById = new Map(rows.map(r => [r.thread.id, r]))
        const rolledRoot = [...org.open, ...org.settled].flatMap(f => f.rows).find(r => r.thread.id === 'root-open')!
        const rawRoot = rawById.get('root-open')!
        const descendants = rows.filter(r => tops.get(r.thread.id) === 'root-open')
        const topNeed = descendants.reduce<ThreadRow | undefined>((best, row) => {
          if (needRankOf(row) === 0) return best
          return best === undefined || needRankOf(row) > needRankOf(best) ? row : best
        }, undefined)
        const anyWorkingDesc = descendants.some(r => needRankOf(r) === 0 && r.state === 'working')

        if (rawRoot.waitingFor !== null) {
          expect(rolledRoot.waitingFor).toBe(rawRoot.waitingFor)
          expect(rolledRoot.waitingIn).toBeUndefined()
        } else if (topNeed !== undefined && (topNeed.waitingFor !== null || rawRoot.state !== 'needs')) {
          expect(rolledRoot.state).toBe('needs')
          expect(rolledRoot.waitingFor).toBe(topNeed.waitingFor)
          expect(rolledRoot.waitingIn).toBe(topNeed.thread.title)
        } else if (rawRoot.state === 'done' && anyWorkingDesc) {
          expect(rolledRoot.state).toBe('working')
        }
      },
    })
  })

  it('orders Needs you by rank then oldest wait, enforces shown caps and overflow counts, and stays invariant under search', () => {
    assertProperty<{ readonly threads: readonly AgentThread[]; readonly query: string }>({
      name: 'describeNeedsYou total order, caps, overflow partition, oldestBlockingWait, and search invariance',
      seed: 0x701d4402,
      trials: 100,
      generate: rng => {
        const count = rng.int(1, 18)
        const flavors: readonly ThreadFlavor[] = ['approval', 'question', 'failed', 'working', 'done', 'settled-thread']
        const threads = Array.from({ length: count }, (_, index) =>
          makeThread(rng, `t-${String(index).padStart(2, '0')}`, 'p1', rng.pick(flavors)),
        )
        return { threads, query: rng.pick(['', 'alpha', 'nonexistent-search-term', 't-00']) }
      },
      check: ({ threads, query }) => {
        const state = makeState([makeProject('p1', 'Main')], threads)
        const rows = describeThreads(state, NOW)
        const queue = describeNeedsYou(rows, NOW)

        // Exact membership: every `state === 'needs'` row, nothing else.
        const expectedNeedIds = new Set(rows.filter(r => r.state === 'needs').map(r => r.thread.id))
        expect(new Set(queue.entries.map(e => e.row.thread.id))).toEqual(expectedNeedIds)
        expect(queue.entries).toHaveLength(expectedNeedIds.size)

        // Strict ordering: needRank desc, then oldest waitingSince (falling back to activityAt, NaN last), then id asc.
        const effectiveAt = (entry: (typeof queue.entries)[number]): number =>
          Number.isFinite(entry.waitingSince) ? entry.waitingSince
            : Number.isFinite(entry.row.activityAt) ? entry.row.activityAt : Number.POSITIVE_INFINITY

        for (let index = 1; index < queue.entries.length; index++) {
          const prev = queue.entries[index - 1]!
          const curr = queue.entries[index]!
          const rankDiff = needRankOf(prev.row) - needRankOf(curr.row)
          expect(rankDiff).toBeGreaterThanOrEqual(0)
          if (rankDiff === 0) {
            const timeDiff = effectiveAt(prev) - effectiveAt(curr)
            expect(timeDiff).toBeLessThanOrEqual(0)
            if (timeDiff === 0) {
              expect(prev.row.thread.id.localeCompare(curr.row.thread.id)).toBeLessThanOrEqual(0)
            }
          }
        }

        // Shown slice caps & exact overflow partition.
        const blocking = queue.entries.filter(e => e.kind !== 'failed')
        const failures = queue.entries.filter(e => e.kind === 'failed')
        expect(queue.shown).toEqual([
          ...blocking.slice(0, NEEDS_YOU_SHOWN_MAX),
          ...failures.slice(0, NEEDS_YOU_FAILED_SHOWN_MAX),
        ])
        expect(queue.shown.length + queue.overflow.total).toBe(queue.entries.length)
        expect(queue.overflow.approval + queue.overflow.question + queue.overflow.failed).toBe(queue.overflow.total)
        const shownSet = new Set(queue.shown)
        const rest = queue.entries.filter(e => !shownSet.has(e))
        expect(queue.overflow.approval).toBe(rest.filter(e => e.kind === 'approval').length)
        expect(queue.overflow.question).toBe(rest.filter(e => e.kind === 'question').length)
        expect(queue.overflow.failed).toBe(rest.filter(e => e.kind === 'failed').length)

        // oldestBlockingWait reads only blocking entries with waited === true.
        const waitedBlocking = blocking.filter(e => e.waited)
        if (waitedBlocking.length === 0) {
          expect(queue.oldestBlockingWait).toBe('')
        } else {
          const minSince = Math.min(...waitedBlocking.map(e => e.waitingSince))
          expect(queue.oldestBlockingWait).toBe(elapsedLabel(minSince, NOW))
        }

        // Searching never alters the Needs you queue in organizeWorkspace (ADR-0135).
        const unfiltered = organizeWorkspace(state, rows, '', null, false, NOW)
        const filtered = organizeWorkspace(state, rows, query, null, false, NOW)
        expect(filtered.needsYou.entries.map(e => e.row.thread.id)).toEqual(unfiltered.needsYou.entries.map(e => e.row.thread.id))
        expect(filtered.needsYou.overflow).toEqual(unfiltered.needsYou.overflow)
      },
    })
  })

  it('partitions open/snoozed/settled uniquely, puts title matches before word-only matches everywhere, respects connectivity in status groups, and preserves held-gap counts', () => {
    interface SidebarCase {
      readonly projects: readonly AgentProject[]
      readonly threads: readonly AgentThread[]
      readonly snoozes: ReadonlyMap<string, number>
      readonly query: string
      readonly words: ReadonlyMap<string, { readonly quote: string }>
      readonly pinned: ReadonlyMap<string, StatusGroupName>
      readonly held: ReadonlySet<string>
      readonly connectedProviders: readonly ('claude' | 'codex')[]
    }

    assertProperty<SidebarCase>({
      name: 'organizeWorkspace, groupByStatus, snoozedShelfRows, settledShelfRows, and holdSettledRows invariants',
      seed: 0x701d4403,
      trials: 90,
      generate: rng => {
        const projects = [
          makeProject('p-open-1', 'Workshop'),
          makeProject('p-open-2', 'Harbor'),
          makeProject('p-settled', 'ArchiveBox', iso(NOW - 30 * MINUTE)),
        ]
        const flavors: readonly ThreadFlavor[] = ['approval', 'question', 'failed', 'working', 'done', 'settled-thread', 'archived']
        const count = rng.int(4, 16)
        const threads: AgentThread[] = []
        const snoozes = new Map<string, number>()
        const words = new Map<string, { readonly quote: string }>()
        const pinned = new Map<string, StatusGroupName>()
        const held = new Set<string>()

        for (let index = 0; index < count; index++) {
          const id = `row-${String(index).padStart(2, '0')}`
          const project = rng.pick(projects)
          const flavor = rng.pick(flavors)
          const thread = makeThread(rng, id, project.id, flavor)
          threads.push(thread)

          if (rng.bool(0.45)) {
            // Mix future snoozes (active), exact-boundary NOW (expired), and past snoozes (expired).
            const pick = rng.next()
            snoozes.set(id, pick < 0.65 ? NOW + rng.int(5, 120) * MINUTE : pick < 0.8 ? NOW : NOW - rng.int(1, 30) * MINUTE)
          }
          if (rng.bool(0.45)) {
            words.set(id, { quote: 'matched inside message body' })
          }
          if (rng.bool(0.2)) {
            pinned.set(id, rng.bool() ? 'working' : 'recent')
          }
          if (rng.bool(0.4)) {
            held.add(id)
          }
        }

        const connectedProviders: readonly ('claude' | 'codex')[] = rng.pick([['claude', 'codex'], ['claude'], ['codex']])
        const query = rng.pick(['', 'alpha', 'beta', 'zzz-words-only'])
        if (query === 'alpha' || query === 'beta') {
          // Ensure Snoozed and Settled shelves contain a newer wordOnly row beside an older title-matched row,
          // so `titleMatchesFirst` is strictly exercised against chronological order on both shelves.
          const snoozedTitle = makeThread(rng, 'snz-title', 'p-open-1', 'done', {
            title: `Older ${query} snoozed`,
            updatedAt: iso(NOW - 400 * MINUTE),
            messages: [{ id: 'u-snz-t', role: 'user', text: 'Prompt', createdAt: iso(NOW - 400 * MINUTE) }],
          })
          const snoozedWord = makeThread(rng, 'snz-word', 'p-open-1', 'done', {
            title: 'Newer body-only snoozed',
            updatedAt: iso(NOW - 5 * MINUTE),
            messages: [{ id: 'u-snz-w', role: 'user', text: 'Prompt', createdAt: iso(NOW - 5 * MINUTE) }],
          })
          const settledTitle = makeThread(rng, 'stl-title', 'p-open-2', 'settled-thread', {
            title: `Older ${query} settled`,
            workspaceSettledAt: iso(NOW - 400 * MINUTE),
            updatedAt: iso(NOW - 400 * MINUTE),
            messages: [{ id: 'u-stl-t', role: 'user', text: 'Prompt', createdAt: iso(NOW - 400 * MINUTE) }],
          })
          const settledWord = makeThread(rng, 'stl-word', 'p-open-2', 'settled-thread', {
            title: 'Newer body-only settled',
            workspaceSettledAt: iso(NOW - 5 * MINUTE),
            updatedAt: iso(NOW - 5 * MINUTE),
            messages: [{ id: 'u-stl-w', role: 'user', text: 'Prompt', createdAt: iso(NOW - 5 * MINUTE) }],
          })
          threads.push(snoozedTitle, snoozedWord, settledTitle, settledWord)
          snoozes.set('snz-title', NOW + 60 * MINUTE)
          snoozes.set('snz-word', NOW + 60 * MINUTE)
          words.set('snz-word', { quote: `found ${query}` })
          words.set('stl-word', { quote: `found ${query}` })
        }
        return {
          projects,
          threads,
          snoozes,
          query,
          words,
          pinned,
          held,
          connectedProviders,
        }
      },
      check: ({ projects, threads, snoozes, query, words, pinned, held, connectedProviders }) => {
        const state = makeState(projects, threads, connectedProviders)
        const rows = describeThreads(state, NOW)
        const org = organizeWorkspace(state, rows, query, 'p-open-1', false, NOW, false, snoozes, words)
        const wordOnly = org.wordOnly ?? new Set<string>()

        // 1. Disjoint partition across open, snoozed, settled (no thread listed twice).
        const openIds = org.open.flatMap(f => f.rows.map(r => r.thread.id))
        const snoozedIds = (org.snoozed ?? []).flatMap(f => f.rows.map(r => r.thread.id))
        const settledIds = org.settled.flatMap(f => f.rows.map(r => r.thread.id))
        const allIds = [...openIds, ...snoozedIds, ...settledIds]
        expect(new Set(allIds).size).toBe(allIds.length)

        // 2. Attention rows are never hidden by any search query.
        const listedSet = new Set(allIds)
        for (const row of rows) {
          if (row.attention) expect(listedSet.has(row.thread.id)).toBe(true)
        }

        // 3. Snooze wake rule: needs-you rows and expired snoozes never sit in `snoozed`.
        for (const folder of org.snoozed ?? []) {
          for (const row of folder.rows) {
            expect(row.state).not.toBe('needs')
            expect(isSnoozed(row, snoozes, NOW)).toBe(true)
            expect((snoozes.get(row.thread.id) ?? 0)).toBeGreaterThan(NOW)
          }
        }
        for (const folder of org.open) {
          for (const row of folder.rows) {
            expect(isSnoozed(row, snoozes, NOW)).toBe(false)
          }
        }

        // 4. Title/row matches always precede word-only matches in every folder and shelf (5ef6336d5).
        const assertWordOnlyAfter = (orderedRows: readonly ThreadRow[]): void => {
          let sawWordOnly = false
          for (const row of orderedRows) {
            const isWord = wordOnly.has(row.thread.id)
            if (sawWordOnly) expect(isWord).toBe(true)
            if (isWord) sawWordOnly = true
          }
        }
        for (const folder of [...org.open, ...(org.snoozed ?? []), ...org.settled]) {
          assertWordOnlyAfter(folder.rows)
        }

        // 5. Status grouping (ADR-0201): disconnected working rows belong in Recent; connected before disconnected inside each group.
        const status = groupByStatus(org.open, pinned, wordOnly)
        assertWordOnlyAfter(status.working)
        assertWordOnlyAfter(status.recent)
        expect(status.working.length + status.recent.length).toBe(openIds.length)
        for (const row of status.working) {
          const pin = pinned.get(row.thread.id)
          if (pin !== undefined) expect(pin).toBe('working')
          else {
            expect(row.state).toBe('working')
            expect(row.connected).toBe(true)
          }
        }
        for (const row of status.recent) {
          const pin = pinned.get(row.thread.id)
          if (pin !== undefined) expect(pin).toBe('recent')
          else expect(row.state === 'working' && row.connected).toBe(false)
        }
        const assertConnectedOrder = (group: readonly ThreadRow[]): void => {
          for (let index = 1; index < group.length; index++) {
            const prev = group[index - 1]!
            const curr = group[index]!
            if (wordOnly.has(prev.thread.id) === wordOnly.has(curr.thread.id)) {
              expect(Number(prev.connected)).toBeGreaterThanOrEqual(Number(curr.connected))
            }
          }
        }
        assertConnectedOrder(status.working)
        assertConnectedOrder(status.recent)

        // 6. Snoozed shelf & Settled shelf ordering (5ef6336d5, ADR-0201).
        const snoozedFlat = snoozedShelfRows(org.snoozed ?? [], wordOnly)
        assertWordOnlyAfter(snoozedFlat)
        expect(snoozedFlat).toHaveLength(snoozedIds.length)

        const settledFlat = settledShelfRows(org.settled, wordOnly)
        assertWordOnlyAfter(settledFlat.map(item => item.row))
        expect(settledFlat).toHaveLength(settledIds.length)
        for (let index = 1; index < settledFlat.length; index++) {
          const prev = settledFlat[index - 1]!
          const curr = settledFlat[index]!
          if (wordOnly.has(prev.row.thread.id) === wordOnly.has(curr.row.thread.id)) {
            const prevAt = Number.isFinite(prev.settledAt) ? prev.settledAt : Number.NEGATIVE_INFINITY
            const currAt = Number.isFinite(curr.settledAt) ? curr.settledAt : Number.NEGATIVE_INFINITY
            expect(prevAt).toBeGreaterThanOrEqual(currAt)
            expect(prev.settledAt).toBe(settledAtOf(prev.row))
          }
        }

        // 7. Held settle gaps (ADR-0167): only individually settled threads from open projects are placed back,
        //    and each open folder keeps its original open `working` and `needs` counts.
        const beforeCounts = new Map(org.open.map(f => [f.id, { working: f.working, needs: f.needs }]))
        const heldResult = holdSettledRows(org.open, org.settled, held)
        const expectedPlaced = new Map<string, string>()
        for (const folder of org.settled) {
          if (folder.settled) continue
          for (const row of folder.rows) {
            if (row.settledBy === 'thread' && held.has(row.thread.id)) {
              expectedPlaced.set(row.thread.id, folder.id)
            }
          }
        }
        expect(heldResult.placed).toEqual(expectedPlaced)
        if (expectedPlaced.size === 0) {
          expect(heldResult.open).toBe(org.open)
        } else {
          for (const folder of heldResult.open) {
            const original = beforeCounts.get(folder.id)
            expect(folder.working).toBe(original?.working ?? 0)
            expect(folder.needs).toBe(original?.needs ?? 0)
          }
          // Every placed thread appears in its home folder in `heldResult.open`.
          for (const [threadId, homeId] of expectedPlaced) {
            const folder = heldResult.open.find(f => f.id === homeId)
            expect(folder?.rows.some(r => r.thread.id === threadId)).toBe(true)
          }
        }
      },
    })
  })
})
