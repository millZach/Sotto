import { describe, expect, it } from 'vitest'

import {
  defaultAgentConfiguration,
  threadSummaryOf,
  type AgentCapabilities,
  type AgentProject,
  type AgentProviderStatus,
  type AgentRequest,
  type AgentState,
  type AgentThread,
} from '../../../../src/shared/agents'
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
 * - Held settled rows inflating open folder `working`/`needs` counts, leaking whole-project settlements,
 *   or landing out of activity order inside their home folder.
 */

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0)
const MINUTE = 60_000

const FULL_CAPABILITIES: AgentCapabilities = {
  projects: true,
  threads: true,
  submit: true,
  observe: true,
  questions: true,
  permissions: true,
  interrupt: true,
  messageOrigin: true,
  reconcile: true,
}

const iso = (ms: number): string => new Date(ms).toISOString()

function makeProject(id: string, title: string, settledAt?: string): AgentProject {
  return {
    id,
    title,
    path: `/work/${id}`,
    ...(settledAt !== undefined ? { workspaceSettledAt: settledAt } : {}),
  }
}

function makeRequest(id: string, kind: 'permission' | 'question', sinceMs?: number): AgentRequest {
  return {
    id,
    kind,
    text: `${kind} ${id}`,
    options: [],
    ...(sinceMs !== undefined ? { since: iso(sinceMs) } : {}),
  }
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
  const providerId: 'claude' | 'codex' = extra.providerId === 'codex' || extra.providerId === 'claude'
    ? extra.providerId
    : rng.bool(0.55) ? 'claude' : 'codex'
  const requests: AgentRequest[] = flavor === 'approval'
    ? [makeRequest(`req-${id}`, 'permission', rng.bool(0.75) ? baseTime : undefined)]
    : flavor === 'question'
      ? [makeRequest(`req-${id}`, 'question', rng.bool(0.75) ? baseTime : undefined)]
      : []

  return {
    id,
    title: `Thread ${id} ${rng.pick(['alpha', 'beta', 'gamma', 'delta'])}`,
    projectId,
    providerId,
    modelId: providerId === 'claude' ? 'claude:opus' : 'codex:gpt-6.1-sol',
    status: flavor === 'working' ? 'running' : flavor === 'failed' ? 'error' : 'idle',
    requests,
    messages: [
      { id: `u-${id}`, role: 'user', text: `Prompt for ${id}`, createdAt: iso(baseTime - MINUTE) },
      { id: `a-${id}`, role: 'assistant', text: `Reply for ${id}`, createdAt: iso(baseTime) },
    ],
    updatedAt: iso(baseTime + rng.int(0, 10) * MINUTE),
    ...(flavor === 'working' ? { activities: [{ id: `act-${id}`, turnId: `turn-${id}`, sequence: 1, kind: 'turn', status: 'running', title: 'Turn', startedAt: iso(runningStarted) }] } : {}),
    ...(flavor === 'bg-command' ? { backgroundWork: [{ id: `bg-${id}`, type: 'command', label: 'Running check' }] } : {}),
    ...(flavor === 'failed' ? { failureId: `fail-${id}`, ...(rng.bool(0.75) ? { failureSince: iso(baseTime) } : {}) } : {}),
    ...(flavor === 'settled-thread' ? { workspaceSettledAt: iso(baseTime + MINUTE) } : {}),
    ...(flavor === 'archived' ? { archivedAt: iso(baseTime + MINUTE) } : {}),
    ...extra,
  }
}

function makeProviderStatus(id: 'claude' | 'codex', connected: boolean): AgentProviderStatus {
  return {
    id,
    connection: connected ? 'connected' : 'disconnected',
    name: id === 'claude' ? 'Claude Code' : 'Codex',
    version: '1.0.0',
    capabilities: FULL_CAPABILITIES,
  }
}

function makeState(
  projects: readonly AgentProject[],
  threads: readonly AgentThread[],
  connectedProviders: readonly ('claude' | 'codex')[] = ['claude', 'codex'],
): AgentState {
  const connectedSet = new Set(connectedProviders)
  const providers: AgentProviderStatus[] = [
    makeProviderStatus('claude', connectedSet.has('claude')),
    makeProviderStatus('codex', connectedSet.has('codex')),
  ]
  return {
    configuration: { ...defaultAgentConfiguration(), enabled: true, defaultModelId: 'claude:opus' },
    connection: connectedProviders.length > 0 ? 'connected' : 'disconnected',
    activeProjectId: projects[0]?.id ?? null,
    activeThreadId: null,
    draft: '',
    draftThreadId: null,
    draftRequestId: null,
    composing: false,
    threadDrafts: [],
    deliveries: [],
    deliveredDrafts: [],
    globalLaneBusy: false,
    notice: '',
    error: null,
    credentials: { reasoning: false, secure: true },
    reasoningAccounts: [],
    host: {
      name: 'This computer',
      version: 'test',
      connected: connectedProviders.length > 0,
      capabilities: FULL_CAPABILITIES,
      providers,
      projects: [...projects],
      models: [],
      threads: [...threads],
    },
  }
}

const needRankOf = (row: Pick<ThreadRow, 'state' | 'waitingFor'>): number =>
  row.waitingFor === 'approval' ? 3 : row.waitingFor === 'question' ? 2 : row.state === 'needs' ? 1 : 0

function movedAtOf(row: ThreadRow): number {
  const { lastMessageAt, runningTurnStartedAt } = threadSummaryOf(row.thread)
  const times = [lastMessageAt ? Date.parse(lastMessageAt) : Number.NaN, runningTurnStartedAt ? Date.parse(runningTurnStartedAt) : Number.NaN].filter(Number.isFinite)
  return times.length > 0 ? Math.max(...times) : Number.NEGATIVE_INFINITY
}

function finiteOrNegInf(value: number): number {
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY
}

/** Independent fixture-derived settlement timestamp (without calling production `settledAtOf`). */
function expectedSettledAt(row: ThreadRow): number {
  if (row.settledBy === null) return Number.NaN
  const candidates = [
    row.thread.workspaceSettledAt,
    row.project?.workspaceSettledAt,
    row.thread.archivedAt,
  ].map(stamp => (stamp ? Date.parse(stamp) : Number.NaN)).filter(Number.isFinite)
  return candidates.length > 0 ? Math.max(...candidates) : Number.NaN
}

/** Independent fixture-derived host wait timestamp for a Needs you row (distinct from production `waitingSince`). */
function expectedWaitSince(row: ThreadRow): number {
  if (row.waitingFor === null) {
    return row.thread.failureSince ? Date.parse(row.thread.failureSince) : Number.NaN
  }
  const req = row.thread.requests.find(item => item.kind === 'permission') ?? row.thread.requests[0]
  return req?.since ? Date.parse(req.since) : Number.NaN
}

function assertActivityOrder(items: readonly { readonly activityAt: number; readonly id: string }[]): void {
  for (let index = 1; index < items.length; index++) {
    const prev = items[index - 1]!
    const curr = items[index]!
    const diff = finiteOrNegInf(prev.activityAt) - finiteOrNegInf(curr.activityAt)
    expect(diff).toBeGreaterThanOrEqual(0)
    if (diff === 0) {
      expect(prev.id.localeCompare(curr.id)).toBeLessThanOrEqual(0)
    }
  }
}

describe('sidebarOrder and threadFacts properties', () => {
  it('folds delegated trees and cycles safely, preserves swarm leads, isolates orphans, and rolls up wait priority', () => {
    interface DelegationCase {
      readonly swarms: boolean
      readonly projects: readonly AgentProject[]
      readonly threads: readonly AgentThread[]
      readonly cycleIds: readonly string[]
      readonly orphanIds: readonly string[]
      readonly swarmLeadId: string
      readonly swarmAngleIds: readonly [string, string]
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

        // Swarm lead delegated by root-open with count: 2 (> 1 per CONTEXT.md) and two angle children under it.
        const swarmLeadId = 'swarm-lead'
        const swarmAngleIds: readonly [string, string] = ['swarm-angle-1', 'swarm-angle-2']
        const swarmLead = makeThread(rng, swarmLeadId, 'p2', rng.pick(['done', 'working', 'failed']), {
          delegatedBy: 'root-open',
          swarm: { id: 'swarm-1', leadThreadId: swarmLeadId, count: 2, done: 0, failed: 0, queued: 0 },
        })
        const swarmAngle1 = makeThread(rng, swarmAngleIds[0], 'p2', rng.pick(flavors), {
          delegatedBy: swarmLeadId,
          swarm: { id: 'swarm-1', leadThreadId: swarmLeadId, index: 0, count: 2, done: 0, failed: 0, queued: 0 },
        })
        const swarmAngle2 = makeThread(rng, swarmAngleIds[1], 'p2', rng.pick(flavors), {
          delegatedBy: swarmLeadId,
          swarm: { id: 'swarm-1', leadThreadId: swarmLeadId, index: 1, count: 2, done: 0, failed: 0, queued: 0 },
        })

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
          swarmLead, swarmAngle1, swarmAngle2, orphanWait, orphanIdle, cyc1, cyc2, cycTail, selfLoop,
        ])
        return {
          swarms,
          projects,
          threads,
          cycleIds: ['cyc-1', 'cyc-2', 'cyc-tail', 'self-loop'],
          orphanIds: ['orphan-wait', 'orphan-idle'],
          swarmLeadId,
          swarmAngleIds,
        }
      },
      check: ({ swarms, projects, threads, cycleIds, orphanIds, swarmLeadId, swarmAngleIds }) => {
        const tops = delegationTops(threads, swarms)
        const byId = new Map(threads.map(thread => [thread.id, thread]))

        // Cycles and orphans never appear as keys in `tops`; every mapped top exists and is not self.
        for (const id of [...cycleIds, ...orphanIds]) expect(tops.has(id)).toBe(false)
        for (const [childId, topId] of tops) {
          expect(childId).not.toBe(topId)
          expect(byId.has(topId)).toBe(true)
          expect(tops.has(topId)).toBe(false)
        }

        // Swarm lead behavior toggles cleanly with `swarms`, and both angle children fold together.
        if (swarms) {
          expect(tops.has(swarmLeadId)).toBe(false)
          for (const angleId of swarmAngleIds) expect(tops.get(angleId)).toBe(swarmLeadId)
        } else {
          expect(tops.get(swarmLeadId)).toBe('root-open')
          for (const angleId of swarmAngleIds) expect(tops.get(angleId)).toBe('root-open')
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
        // Give request `since` / `failureSince` timestamps that deliberately differ from `activityAt` so ignoring host wait stamps fails.
        const threads = Array.from({ length: count }, (_, index) => {
          const flavor = rng.pick(flavors)
          const id = `t-${String(index).padStart(2, '0')}`
          const waitStamp = NOW - rng.int(1, 900) * MINUTE
          const thread = makeThread(rng, id, 'p1', flavor)
          if (flavor === 'approval' || flavor === 'question') {
            return {
              ...thread,
              requests: thread.requests.map(req => rng.bool(0.75) ? { ...req, since: iso(waitStamp) } : { id: req.id, kind: req.kind, text: req.text, options: req.options }),
            }
          }
          if (flavor === 'failed') {
            const { failureSince: _ignored, ...rest } = thread
            void _ignored
            return rng.bool(0.75) ? { ...rest, failureSince: iso(waitStamp) } : rest
          }
          return thread
        })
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

        // Verify each entry's `waitingSince` directly against its fixture's request/failure stamp (never trusting returned `waitingSince`).
        for (const entry of queue.entries) {
          const expectedSince = expectedWaitSince(entry.row)
          if (Number.isFinite(expectedSince)) {
            expect(entry.waitingSince).toBe(expectedSince)
          } else {
            expect(Number.isNaN(entry.waitingSince)).toBe(true)
          }
        }

        // Strict ordering using fixture-derived wait stamps: needRank desc, then oldest wait (falling back to activityAt, NaN last), then id asc.
        const effectiveAt = (row: ThreadRow): number => {
          const wait = expectedWaitSince(row)
          return Number.isFinite(wait) ? wait : Number.isFinite(row.activityAt) ? row.activityAt : Number.POSITIVE_INFINITY
        }

        for (let index = 1; index < queue.entries.length; index++) {
          const prev = queue.entries[index - 1]!
          const curr = queue.entries[index]!
          const rankDiff = needRankOf(prev.row) - needRankOf(curr.row)
          expect(rankDiff).toBeGreaterThanOrEqual(0)
          if (rankDiff === 0) {
            const timeDiff = effectiveAt(prev.row) - effectiveAt(curr.row)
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

  it('partitions open/snoozed/settled uniquely, puts title matches before word-only matches everywhere, respects connectivity and recency in status groups, and preserves held-gap order and counts', () => {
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

        // Guarantee live connected + disconnected working threads so connectivity and recency ordering are always exercised.
        const connectedWorking = makeThread(rng, 'wrk-conn', 'p-open-1', 'working', {
          providerId: connectedProviders[0]!,
          title: `Active ${query === 'alpha' || query === 'beta' ? query : 'task'} connected`,
          messages: [
            { id: 'u-wrk-c', role: 'user', text: 'Run check', createdAt: iso(NOW - 30 * MINUTE) },
            { id: 'a-wrk-c', role: 'assistant', text: 'Checking', createdAt: iso(NOW - 20 * MINUTE) },
          ],
          activities: [{ id: 'act-wrk-c', turnId: 'turn-wrk-c', sequence: 1, kind: 'turn', status: 'running', title: 'Turn', startedAt: iso(NOW - 15 * MINUTE) }],
        })
        const otherProvider: 'claude' | 'codex' = connectedProviders[0] === 'claude' ? 'codex' : 'claude'
        const secondaryWorking = makeThread(rng, 'wrk-other', 'p-open-1', 'working', {
          providerId: otherProvider,
          title: `Active ${query === 'alpha' || query === 'beta' ? query : 'task'} other`,
          messages: [
            { id: 'u-wrk-o', role: 'user', text: 'Run check', createdAt: iso(NOW - 50 * MINUTE) },
            { id: 'a-wrk-o', role: 'assistant', text: 'Checking', createdAt: iso(NOW - 40 * MINUTE) },
          ],
          activities: [{ id: 'act-wrk-o', turnId: 'turn-wrk-o', sequence: 1, kind: 'turn', status: 'running', title: 'Turn', startedAt: iso(NOW - 35 * MINUTE) }],
        })
        // Guarantee a newer individually settled thread in `p-open-1` that is held, so holdSettledRows must re-insert it in activity order (not append).
        const heldNewer = makeThread(rng, 'held-newest', 'p-open-1', 'settled-thread', {
          providerId: connectedProviders[0]!,
          title: `Newest ${query === 'alpha' || query === 'beta' ? query : 'settled'} held`,
          updatedAt: iso(NOW - MINUTE),
          workspaceSettledAt: iso(NOW - MINUTE),
          messages: [{ id: 'u-held-n', role: 'user', text: 'Prompt', createdAt: iso(NOW - MINUTE) }],
        })
        // Guarantee cross-project snoozed rows (with distinct activity timestamps) so Snoozed shelf cross-folder activity sort is always exercised.
        const snzProjectA = makeThread(rng, 'snz-proj-a', 'p-open-1', 'done', {
          providerId: connectedProviders[0]!,
          title: `Snoozed ${query === 'alpha' || query === 'beta' ? query : 'item'} A`,
          updatedAt: iso(NOW - 120 * MINUTE),
          messages: [{ id: 'u-snz-pa', role: 'user', text: 'Prompt', createdAt: iso(NOW - 120 * MINUTE) }],
        })
        const snzProjectB = makeThread(rng, 'snz-proj-b', 'p-open-2', 'done', {
          providerId: connectedProviders[0]!,
          title: `Snoozed ${query === 'alpha' || query === 'beta' ? query : 'item'} B`,
          updatedAt: iso(NOW - 15 * MINUTE),
          messages: [{ id: 'u-snz-pb', role: 'user', text: 'Prompt', createdAt: iso(NOW - 15 * MINUTE) }],
        })
        threads.push(connectedWorking, secondaryWorking, heldNewer, snzProjectA, snzProjectB)
        held.add('held-newest')
        snoozes.set('snz-proj-a', NOW + 45 * MINUTE)
        snoozes.set('snz-proj-b', NOW + 45 * MINUTE)
        if (query === 'zzz-words-only') {
          words.set('wrk-conn', { quote: 'found zzz-words-only' })
          words.set('wrk-other', { quote: 'found zzz-words-only' })
          words.set('held-newest', { quote: 'found zzz-words-only' })
          words.set('snz-proj-a', { quote: 'found zzz-words-only' })
          words.set('snz-proj-b', { quote: 'found zzz-words-only' })
        }

        if (query === 'alpha' || query === 'beta') {
          // Ensure Snoozed and Settled shelves contain a newer wordOnly row beside an older title-matched row,
          // so `titleMatchesFirst` and direct shelf membership are strictly exercised against chronological order.
          const snoozedTitle = makeThread(rng, 'snz-title', 'p-open-1', 'done', {
            providerId: connectedProviders[0]!,
            title: `Older ${query} snoozed`,
            updatedAt: iso(NOW - 400 * MINUTE),
            messages: [{ id: 'u-snz-t', role: 'user', text: 'Prompt', createdAt: iso(NOW - 400 * MINUTE) }],
          })
          const snoozedWord = makeThread(rng, 'snz-word', 'p-open-1', 'done', {
            providerId: connectedProviders[0]!,
            title: 'Newer body-only snoozed',
            updatedAt: iso(NOW - 5 * MINUTE),
            messages: [{ id: 'u-snz-w', role: 'user', text: 'Prompt', createdAt: iso(NOW - 5 * MINUTE) }],
          })
          const settledTitle = makeThread(rng, 'stl-title', 'p-open-2', 'settled-thread', {
            providerId: connectedProviders[0]!,
            title: `Older ${query} settled`,
            workspaceSettledAt: iso(NOW - 400 * MINUTE),
            updatedAt: iso(NOW - 400 * MINUTE),
            messages: [{ id: 'u-stl-t', role: 'user', text: 'Prompt', createdAt: iso(NOW - 400 * MINUTE) }],
          })
          const settledWord = makeThread(rng, 'stl-word', 'p-open-2', 'settled-thread', {
            providerId: connectedProviders[0]!,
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

        // Verify provider connectivity fixture actually produces connected rows (and disconnected rows when mixed).
        expect(rows.some(r => r.connected)).toBe(true)
        if (connectedProviders.length === 1) {
          expect(rows.some(r => !r.connected)).toBe(true)
        }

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

        // 3. Direct membership checks for snoozing and word-only search matches (catches disabling snooze or body search).
        const snoozedSet = new Set(snoozedIds)
        const settledSet = new Set(settledIds)
        if (query === 'alpha' || query === 'beta') {
          expect(snoozedSet.has('snz-title')).toBe(true)
          expect(snoozedSet.has('snz-word')).toBe(true)
          expect(wordOnly.has('snz-title')).toBe(false)
          expect(wordOnly.has('snz-word')).toBe(true)
          expect(settledSet.has('stl-title')).toBe(true)
          expect(settledSet.has('stl-word')).toBe(true)
          expect(wordOnly.has('stl-title')).toBe(false)
          expect(wordOnly.has('stl-word')).toBe(true)
        } else if (query === 'zzz-words-only') {
          for (const row of rows) {
            if (words.has(row.thread.id)) {
              expect(listedSet.has(row.thread.id)).toBe(true)
              expect(wordOnly.has(row.thread.id)).toBe(true)
            } else if (!row.attention) {
              expect(listedSet.has(row.thread.id)).toBe(false)
            }
          }
        }

        // 4. Snooze wake rule: needs-you rows and expired snoozes never sit in `snoozed`; active open non-needs snoozes do.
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

        // 5. Title/row matches always precede word-only matches in every folder and shelf (5ef6336d5).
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

        // 6. Status grouping (ADR-0201): connected working rows land in Working now, disconnected working rows land in Recent,
        //    and each group orders by wordOnly -> connected -> newest movedAt -> id.
        const status = groupByStatus(org.open, pinned, wordOnly)
        assertWordOnlyAfter(status.working)
        assertWordOnlyAfter(status.recent)
        expect(status.working.length + status.recent.length).toBe(openIds.length)
        // Connected working sentinel must be in `working` unless explicitly pinned to `recent`.
        if (pinned.get('wrk-conn') !== 'recent') {
          expect(status.working.some(r => r.thread.id === 'wrk-conn')).toBe(true)
        }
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
        const assertStatusOrder = (group: readonly ThreadRow[]): void => {
          for (let index = 1; index < group.length; index++) {
            const prev = group[index - 1]!
            const curr = group[index]!
            if (wordOnly.has(prev.thread.id) !== wordOnly.has(curr.thread.id)) continue
            const connDiff = Number(prev.connected) - Number(curr.connected)
            expect(connDiff).toBeGreaterThanOrEqual(0)
            if (connDiff !== 0) continue
            const movedDiff = movedAtOf(prev) - movedAtOf(curr)
            expect(movedDiff).toBeGreaterThanOrEqual(0)
            if (movedDiff === 0) {
              expect(prev.thread.id.localeCompare(curr.thread.id)).toBeLessThanOrEqual(0)
            }
          }
        }
        assertStatusOrder(status.working)
        assertStatusOrder(status.recent)

        // 7. Snoozed shelf & Settled shelf ordering (5ef6336d5, ADR-0201) verified against independent fixture timestamps.
        const snoozedFlat = snoozedShelfRows(org.snoozed ?? [], wordOnly)
        assertWordOnlyAfter(snoozedFlat)
        expect(snoozedFlat).toHaveLength(snoozedIds.length)
        for (let index = 1; index < snoozedFlat.length; index++) {
          const prev = snoozedFlat[index - 1]!
          const curr = snoozedFlat[index]!
          if (wordOnly.has(prev.thread.id) === wordOnly.has(curr.thread.id)) {
            const diff = finiteOrNegInf(prev.activityAt) - finiteOrNegInf(curr.activityAt)
            expect(diff).toBeGreaterThanOrEqual(0)
            if (diff === 0) {
              expect(prev.thread.id.localeCompare(curr.thread.id)).toBeLessThanOrEqual(0)
            }
          }
        }
        const idxSnzB = snoozedFlat.findIndex(r => r.thread.id === 'snz-proj-b')
        const idxSnzA = snoozedFlat.findIndex(r => r.thread.id === 'snz-proj-a')
        expect(idxSnzB).toBeGreaterThanOrEqual(0)
        expect(idxSnzA).toBeGreaterThan(idxSnzB)
        if (query === 'alpha' || query === 'beta') {
          const idxTitle = snoozedFlat.findIndex(r => r.thread.id === 'snz-title')
          const idxWord = snoozedFlat.findIndex(r => r.thread.id === 'snz-word')
          expect(idxTitle).toBeGreaterThanOrEqual(0)
          expect(idxWord).toBeGreaterThan(idxTitle)
        }

        const settledFlat = settledShelfRows(org.settled, wordOnly)
        assertWordOnlyAfter(settledFlat.map(item => item.row))
        expect(settledFlat).toHaveLength(settledIds.length)
        if (query === 'alpha' || query === 'beta') {
          const idxTitle = settledFlat.findIndex(item => item.row.thread.id === 'stl-title')
          const idxWord = settledFlat.findIndex(item => item.row.thread.id === 'stl-word')
          expect(idxTitle).toBeGreaterThanOrEqual(0)
          expect(idxWord).toBeGreaterThan(idxTitle)
        }
        for (const item of settledFlat) {
          const expected = expectedSettledAt(item.row)
          if (Number.isFinite(expected)) {
            expect(item.settledAt).toBe(expected)
          } else {
            expect(Number.isNaN(item.settledAt)).toBe(true)
          }
        }
        for (let index = 1; index < settledFlat.length; index++) {
          const prev = settledFlat[index - 1]!
          const curr = settledFlat[index]!
          if (wordOnly.has(prev.row.thread.id) === wordOnly.has(curr.row.thread.id)) {
            const prevAt = finiteOrNegInf(expectedSettledAt(prev.row))
            const currAt = finiteOrNegInf(expectedSettledAt(curr.row))
            expect(prevAt).toBeGreaterThanOrEqual(currAt)
            if (prevAt === currAt) {
              const actDiff = finiteOrNegInf(prev.row.activityAt) - finiteOrNegInf(curr.row.activityAt)
              expect(actDiff).toBeGreaterThanOrEqual(0)
              if (actDiff === 0) {
                expect(prev.row.thread.id.localeCompare(curr.row.thread.id)).toBeLessThanOrEqual(0)
              }
            }
          }
        }

        // 8. Held settle gaps (ADR-0167): only individually settled threads from open projects are placed back,
        //    each open folder keeps its original open `working` and `needs` counts, placed folders sort rows by activity,
        //    untouched folders keep their reference, and the open folder list stays sorted by activity.
        const beforeFolders = new Map(org.open.map(f => [f.id, f]))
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
        const placedHomes = new Set(expectedPlaced.values())
        expect(heldResult.placed).toEqual(expectedPlaced)
        expect(expectedPlaced.get('held-newest')).toBe('p-open-1')
        assertActivityOrder(heldResult.open)
        for (const folder of heldResult.open) {
          const original = beforeFolders.get(folder.id)
          expect(folder.working).toBe(original?.working ?? 0)
          expect(folder.needs).toBe(original?.needs ?? 0)
          if (placedHomes.has(folder.id)) {
            assertActivityOrder(folder.rows.map(r => ({ activityAt: r.activityAt, id: r.thread.id })))
          } else {
            expect(folder).toBe(original)
          }
        }
        for (const [threadId, homeId] of expectedPlaced) {
          const folder = heldResult.open.find(f => f.id === homeId)
          expect(folder?.rows.some(r => r.thread.id === threadId)).toBe(true)
        }
      },
    })
  })
})
