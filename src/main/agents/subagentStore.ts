import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { flushedCommits, SAVE_SYNCHRONOUS } from '../storage/sqliteDurability'
import { mergeSubagentSteps, settleSubagentSteps, type AgentActivity, type ObservedAgent, type SubagentStep } from '../../shared/agentActivity'
import { observedSubagentStatus, EMPTY_SUBAGENT_SUMMARY, SUBAGENT_ASSIGNMENT_PAGE_SIZE, SUBAGENT_PAGE_SIZE, type SubagentAssignment, type SubagentAssignmentsPage, type SubagentAssignmentsRequest, type SubagentChange, type SubagentPage, type SubagentPageRequest, type SubagentRow, type SubagentSummary } from '../../shared/subagents'

type Status = SubagentRow['status']
type ThreadState = { epoch?: string; revision: number; sequence: number; summary: SubagentSummary }
export interface SubagentStoreWork { indexedReads: number; rowWrites: number; assignmentWrites: number; classificationWrites: number; pageRowsRead: number }
const blankWork = (): SubagentStoreWork => ({ indexedReads: 0, rowWrites: 0, assignmentWrites: 0, classificationWrites: 0, pageRowsRead: 0 })
const blankThread = (): ThreadState => ({ revision: 0, sequence: 0, summary: { ...EMPTY_SUBAGENT_SUMMARY } })
const terminal = (status: Status): boolean => status !== 'running' && status !== 'unknown'
const counter = (status: Status): keyof SubagentSummary => status === 'running' ? 'working' : status
/** A workflow's row stands for its run, not an agent: its agents are counted on their own rows. */
const counted = (row: Pick<SubagentRow, 'kind'>): boolean => row.kind !== 'workflow'
function privacyIdentity(threadId: string, agentId: string, assignmentId?: string): string {
  return createHash('sha256').update(JSON.stringify([threadId, agentId, assignmentId ?? null])).digest('hex')
}
function fingerprint(agent: ObservedAgent): string {
  return createHash('sha256').update(JSON.stringify(Object.keys(agent).sort().map(key => [key, agent[key as keyof ObservedAgent]]))).digest('hex')
}
/** Classification alone survives activity eviction; no provider-authored words belong here. */
export function subagentActivityClassification(activity: AgentActivity): AgentActivity {
  return {
    id: activity.id, turnId: activity.turnId, sequence: activity.sequence, kind: activity.kind,
    status: activity.status, title: 'Subagent',
    ...(activity.afterMessageId !== undefined ? { afterMessageId: activity.afterMessageId } : {}),
    ...(activity.parentId !== undefined ? { parentId: activity.parentId } : {}),
    ...(activity.startedAt !== undefined ? { startedAt: activity.startedAt } : {}),
    ...(activity.completedAt !== undefined ? { completedAt: activity.completedAt } : {}),
    ...(activity.timingSource !== undefined ? { timingSource: activity.timingSource } : {}),
    ...(activity.durationMs !== undefined ? { durationMs: activity.durationMs } : {}),
    ...(activity.taskUpdatesExcluded !== undefined ? { taskUpdatesExcluded: activity.taskUpdatesExcluded } : {}),
    ...(activity.agents ? { agents: activity.agents.map(agent => ({
      id: agent.id, status: agent.status,
      ...(agent.kind !== undefined ? { kind: agent.kind } : {}),
      ...(agent.assignmentId !== undefined ? { assignmentId: agent.assignmentId } : {}),
      ...(agent.parentId !== undefined ? { parentId: agent.parentId } : {}),
      ...(agent.aliasIds ? { aliasIds: agent.aliasIds.filter(id => /^claude-agent-alias-[a-f0-9]{64}$/u.test(id)).slice(0, 8) } : {}),
    })) } : {}),
  }
}
/** Indexed roster metadata and separately paged tasks/results, outside workspace snapshots. */
export class SubagentStore {
  private db: DatabaseSync | undefined
  private memory = false
  private counts = blankWork()
  constructor(private readonly path: string, private readonly preserveThread?: (threadId: string) => boolean) {}
  get ephemeral(): boolean { return this.memory }
  /** Structural work counters for archive-size regression measurements. */
  get work(): Readonly<SubagentStoreWork> { return { ...this.counts } }
  resetWorkCounters(): void { this.counts = blankWork() }
  open(options: { ephemeral?: boolean } = {}): void {
    if (this.db) return
    const ephemeral = options.ephemeral === true
    if (ephemeral && existsSync(this.path)) { this.open(); this.erase(); this.close() }
    mkdirSync(dirname(this.path), { recursive: true })
    const db = new DatabaseSync(ephemeral ? ':memory:' : this.path, { timeout: 5_000 })
    try {
      // A save does not wait for the disk (`SAVE_SYNCHRONOUS`); erasing does (`flushedCommits`). The attached
      // `privacy` file of an ephemeral store keeps SQLite's default, FULL: it holds only erased identities.
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=${SAVE_SYNCHRONOUS}; PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS subagent_redactions (identity TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS subagent_flushes (key TEXT PRIMARY KEY, count INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS subagent_classifications (thread_id TEXT NOT NULL, activity_id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(thread_id, activity_id));
        CREATE TABLE IF NOT EXISTS subagent_threads (thread_id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS subagent_rows (thread_id TEXT NOT NULL, agent_id TEXT NOT NULL, sequence INTEGER NOT NULL, status TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(thread_id, agent_id));
        CREATE INDEX IF NOT EXISTS subagent_rows_sequence ON subagent_rows(thread_id, sequence);
        CREATE INDEX IF NOT EXISTS subagent_rows_status ON subagent_rows(thread_id, status);
        CREATE INDEX IF NOT EXISTS subagent_live_rows ON subagent_rows(status, thread_id);
        CREATE TABLE IF NOT EXISTS subagent_assignments (thread_id TEXT NOT NULL, agent_id TEXT NOT NULL, assignment_id TEXT NOT NULL, sequence INTEGER NOT NULL, value TEXT NOT NULL, fingerprint TEXT NOT NULL, observed_at TEXT NOT NULL, PRIMARY KEY(thread_id, agent_id, assignment_id));
        CREATE INDEX IF NOT EXISTS subagent_assignments_sequence ON subagent_assignments(thread_id, agent_id, sequence);`)
      if (ephemeral) {
        // Only hashes of erased observational identities reach this attached file.
        // Provider history survives Sotto restarts, so the privacy boundary must too.
        db.prepare('ATTACH DATABASE ? AS privacy').run(this.path)
        db.exec('CREATE TABLE IF NOT EXISTS privacy.subagent_redactions (identity TEXT PRIMARY KEY)')
      }
      this.db = db; this.memory = ephemeral
      // Startup touches live metadata only, never the task/result archive.
      for (const thread of db.prepare("SELECT DISTINCT thread_id FROM subagent_rows WHERE status = 'running'").all()) if (!this.preserveThread?.(String(thread.thread_id))) this.markUnknown(String(thread.thread_id))
    } catch (error) { db.close(); this.db = undefined; throw error }
  }
  close(): void { this.db?.close(); this.db = undefined; this.memory = false }
  privacyChanged(enabled: boolean): void {
    if (!enabled) {
      if (this.memory) return
      if (!this.db) this.open()
      this.erase(); this.close(); this.open({ ephemeral: true })
    } else if (this.memory) { this.close(); this.open() }
  }
  private get redactionsTable(): string { return this.memory ? 'privacy.subagent_redactions' : 'subagent_redactions' }
  private rememberErased(threadId: string, agentId: string, assignmentId: string): void {
    const statement = this.requireOpen().prepare(`INSERT OR IGNORE INTO ${this.redactionsTable} (identity) VALUES (?)`)
    statement.run(privacyIdentity(threadId, agentId, assignmentId))
    statement.run(privacyIdentity(threadId, agentId))
  }
  private erase(): void {
    flushedCommits(this.requireOpen(), () => this.eraseFlushed())
  }
  private eraseFlushed(): void {
    const db = this.requireOpen()
    const threadIds = this.preserveThread ? db.prepare('SELECT thread_id FROM subagent_threads UNION SELECT thread_id FROM subagent_rows UNION SELECT thread_id FROM subagent_assignments UNION SELECT thread_id FROM subagent_classifications').all().map(row => String(row.thread_id)) : undefined
    const selected = threadIds?.some(id => this.preserveThread!(id)) ? threadIds.filter(id => !this.preserveThread!(id)) : undefined
    db.exec('BEGIN IMMEDIATE')
    try {
      // The explicit privacy action scans identities once; progress and startup never do.
      for (const row of db.prepare('SELECT thread_id, agent_id, assignment_id FROM subagent_assignments').iterate()) {
        if (!this.preserveThread?.(String(row.thread_id))) this.rememberErased(String(row.thread_id), String(row.agent_id), String(row.assignment_id))
      }
      if (selected) {
        for (const id of selected) for (const table of ['subagent_assignments', 'subagent_classifications', 'subagent_rows', 'subagent_threads']) db.prepare('DELETE FROM ' + table + ' WHERE thread_id = ?').run(id)
      } else db.exec('DELETE FROM subagent_assignments; DELETE FROM subagent_classifications; DELETE FROM subagent_rows; DELETE FROM subagent_threads;')
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);')
  }
  /**
   * Cleared threads' rosters go whole (ADR-0140): their rows, tasks, results and classifications, in one transaction whose
   * commit waits for the disk, then one scrub. Their identities are remembered as erased, as turning history off does.
   */
  forgetMany(threadIds: readonly string[]): void {
    const ids = [...new Set(threadIds)]
    if (!ids.length || !this.db) return
    const db = this.db
    flushedCommits(db, () => {
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const id of ids) {
          for (const row of db.prepare('SELECT agent_id, assignment_id FROM subagent_assignments WHERE thread_id = ?').all(id)) this.rememberErased(id, String(row.agent_id), String(row.assignment_id))
          for (const table of ['subagent_assignments', 'subagent_classifications', 'subagent_rows', 'subagent_threads']) db.prepare('DELETE FROM ' + table + ' WHERE thread_id = ?').run(id)
        }
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
    })
    if (!this.memory) db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);')
  }
  private requireOpen(): DatabaseSync {
    if (!this.db) throw new Error('Subagent history is not open')
    return this.db
  }
  private thread(threadId: string): ThreadState {
    this.counts.indexedReads++
    const record = this.requireOpen().prepare('SELECT value FROM subagent_threads WHERE thread_id = ?').get(threadId)
    return record ? JSON.parse(String(record.value)) as ThreadState : blankThread()
  }
  state(threadId: string): Pick<SubagentPage, 'revision' | 'summary'> { const { revision, summary } = this.thread(threadId); return { revision, summary } }
  summary(threadId: string): SubagentSummary { return this.thread(threadId).summary }
  private saveThread(threadId: string, state: ThreadState): void {
    this.requireOpen().prepare('INSERT INTO subagent_threads VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET value=excluded.value').run(threadId, JSON.stringify(state))
  }
  private saveRow(threadId: string, row: SubagentRow): void {
    this.counts.rowWrites++
    this.requireOpen().prepare('INSERT INTO subagent_rows VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_id, agent_id) DO UPDATE SET status=excluded.status, value=excluded.value').run(threadId, row.id, row.sequence, row.status, JSON.stringify(row))
  }
  private saveAssignment(threadId: string, agentId: string, value: SubagentAssignment, hash: string, observedAt: string): void {
    this.counts.assignmentWrites++
    this.requireOpen().prepare('INSERT INTO subagent_assignments VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(thread_id, agent_id, assignment_id) DO UPDATE SET value=excluded.value, fingerprint=excluded.fingerprint, observed_at=excluded.observed_at').run(threadId, agentId, value.id, value.sequence, JSON.stringify(value), hash, observedAt)
  }
  /**
   * A new epoch takes the thread's earlier tasks out, as a rewind does, so that commit waits for the disk: a power cut
   * that undid it would bring back tasks the rewind removed.
   */
  ingest(threadId: string, observations: NonNullable<AgentActivity['agents']>, epoch?: string, activities: readonly AgentActivity[] = []): SubagentChange | undefined {
    const known = epoch === undefined ? undefined
      : this.requireOpen().prepare("SELECT json_extract(value, '$.epoch') AS epoch FROM subagent_threads WHERE thread_id = ?").get(threadId)?.epoch
    const resets = epoch !== undefined && known !== undefined && known !== null && epoch !== known
    return resets ? flushedCommits(this.requireOpen(), () => this.ingestNow(threadId, observations, epoch, activities)) : this.ingestNow(threadId, observations, epoch, activities)
  }
  /**
   * Puts every commit so far on the disk, or throws. One small commit waits for the disk (`flushedCommits`), and that
   * flushes the log with every commit ahead of it. It counts up, so it always changes the row: SQLite writes nothing,
   * and flushes nothing, for a write that leaves a row as it was. A checkpoint would not do either: one a reader holds
   * back reports itself busy without failing, and need not flush anything.
   */
  flushToDisk(): void {
    const db = this.requireOpen()
    flushedCommits(db, () => {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare("INSERT INTO subagent_flushes VALUES ('roster', 1) ON CONFLICT(key) DO UPDATE SET count=count+1").run()
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
    })
  }
  private ingestNow(threadId: string, observations: NonNullable<AgentActivity['agents']>, epoch?: string, activities: readonly AgentActivity[] = []): SubagentChange | undefined {
    const db = this.requireOpen()
    db.exec('BEGIN IMMEDIATE')
    try {
      let state = this.thread(threadId)
      const reset = epoch !== undefined && state.epoch !== undefined && epoch !== state.epoch
      if (reset) {
        db.prepare('DELETE FROM subagent_assignments WHERE thread_id = ?').run(threadId)
        db.prepare('DELETE FROM subagent_classifications WHERE thread_id = ?').run(threadId)
        db.prepare('DELETE FROM subagent_rows WHERE thread_id = ?').run(threadId)
        state = { ...blankThread(), revision: state.revision }
      }
      const epochChanged = epoch !== undefined && epoch !== state.epoch
      if (epoch !== undefined) state.epoch = epoch
      for (const activity of activities) {
        const classification = subagentActivityClassification(activity)
        const value = JSON.stringify(classification)
        const result = db.prepare('INSERT INTO subagent_classifications VALUES (?, ?, ?) ON CONFLICT(thread_id, activity_id) DO UPDATE SET value=excluded.value WHERE value <> excluded.value').run(threadId, activity.id, value)
        this.counts.classificationWrites += Number(result.changes)
        const aliases = new Set(classification.agents?.flatMap(agent => agent.aliasIds ?? []))
        for (const alias of aliases) {
          // A late update for an earlier task cannot redirect a reused native agent's alias.
          const indexed = db.prepare("INSERT INTO subagent_classifications VALUES (?, ?, ?) ON CONFLICT(thread_id, activity_id) DO UPDATE SET value=excluded.value WHERE value <> excluded.value AND json_extract(value, '$.sequence') <= json_extract(excluded.value, '$.sequence')").run(threadId, alias, value)
          this.counts.classificationWrites += Number(indexed.changes)
        }
      }
      const changed = new Map<string, SubagentRow>()
      for (const source of observations) {
        let observation = source
        this.counts.indexedReads += 2
        const previous = db.prepare('SELECT value FROM subagent_rows WHERE thread_id = ? AND agent_id = ?').get(threadId, observation.id)
        const old = previous ? JSON.parse(String(previous.value)) as SubagentRow : undefined
        const assignmentId = observation.assignmentId || old?.assignmentId || `${observation.id}:initial`
        if (this.memory) this.rememberErased(threadId, observation.id, assignmentId)
        else {
          this.counts.indexedReads++
          const identity = privacyIdentity(threadId, observation.id, observation.assignmentId ? assignmentId : undefined)
          if (db.prepare('SELECT 1 FROM subagent_redactions WHERE identity = ?').get(identity)) {
            // Completing or replaying an erased assignment cannot restore its old words.
            // Fresh assignment identities may retain text again after history is enabled.
            observation = { ...observation, title: 'Agent task', description: undefined, prompt: undefined, message: undefined, steps: undefined, stepsTotal: undefined }
          }
        }
        const record = db.prepare('SELECT value, fingerprint, observed_at FROM subagent_assignments WHERE thread_id = ? AND agent_id = ? AND assignment_id = ?').get(threadId, observation.id, assignmentId)
        const prior = record ? JSON.parse(String(record.value)) as SubagentAssignment : undefined
        const hash = fingerprint(observation)
        if (record?.fingerprint === hash) continue
        const status = observedSubagentStatus(observation.status)
        if (prior && terminal(prior.status) && !terminal(status)) continue
        // An assignment ends once, and its ending can carry the provider's clock while its start carried Sotto's, a few
        // milliseconds later (#2323), so an ending of one not yet ended is never too old to take.
        const ends = terminal(status) && (!prior || !terminal(prior.status))
        if (!ends && record && observation.observedAt && observation.observedAt < String(record.observed_at)) continue
        // Replayed cached history is not evidence a disconnected assignment is alive.
        if (prior?.status === 'unknown' && status === 'running' && (!observation.observedAt || observation.observedAt <= String(record!.observed_at))) continue
        const observedAt = observation.observedAt ?? new Date().toISOString()
        const title = (observation.title?.trim() || observation.description?.trim() || observation.prompt?.trim())?.split(/\r?\n/, 1)[0]?.slice(0, 240) || prior?.title || 'Agent task'
        const hasSteps = Boolean(prior?.steps?.length || observation.steps?.length)
        const mergedSteps = hasSteps
          ? mergeSubagentSteps(prior?.steps, observation.steps, prior?.stepCount, observation.stepsTotal)
          : undefined
        const finalSteps = mergedSteps
          ? status === 'running' ? mergedSteps.steps : settleSubagentSteps(mergedSteps.steps, status, observation.completedAt ?? observedAt)
          : undefined
        const stepCount = mergedSteps ? mergedSteps.total : prior?.stepCount
        const currentStep: SubagentStep | undefined = status === 'running' && finalSteps?.length
          ? (finalSteps.findLast(step => step.status === 'running') ?? finalSteps.at(-1))
          : undefined
        const assignment: SubagentAssignment = {
          ...prior, id: assignmentId, sequence: prior?.sequence ?? (old?.assignmentCount ?? 0) + 1, title, status,
          ...(observation.prompt !== undefined ? { prompt: observation.prompt } : observation.description !== undefined && prior?.prompt === undefined ? { prompt: observation.description } : {}),
          ...(observation.message !== undefined ? { result: observation.message } : {}),
          ...(observation.model ? { model: observation.model } : {}),
          ...(observation.startedAt ? { startedAt: observation.startedAt } : {}),
          ...(observation.completedAt ? { completedAt: observation.completedAt } : {}),
          ...(observation.durationMs !== undefined ? { durationMs: observation.durationMs } : {}),
          ...(finalSteps?.length ? { steps: finalSteps } : {}),
          ...(stepCount !== undefined && stepCount > 0 ? { stepCount } : {}),
        }
        this.saveAssignment(threadId, observation.id, assignment, hash, observedAt)
        // Late results stay on the older assignment instead of replacing the current task.
        const row: SubagentRow = !old || assignment.sequence >= old.assignmentCount ? {
          id: observation.id, sequence: old?.sequence ?? ++state.sequence, revision: (old?.revision ?? 0) + 1,
          assignmentId, assignmentCount: Math.max(old?.assignmentCount ?? 0, assignment.sequence), title,
          description: (observation.description ?? observation.prompt ?? (old?.assignmentId === assignmentId ? old.description : '')).slice(0, 400),
          ...(observation.parentId || old?.parentId ? { parentId: observation.parentId ?? old?.parentId } : {}),
          ...(assignment.model ? { model: assignment.model.slice(0, 512) } : {}), status, lastObservedAt: observedAt,
          ...(assignment.startedAt ? { startedAt: assignment.startedAt } : {}),
          ...(assignment.completedAt ? { completedAt: assignment.completedAt } : {}),
          ...(assignment.durationMs !== undefined ? { durationMs: assignment.durationMs } : {}),
          ...(observation.kind ?? old?.kind ? { kind: observation.kind ?? old?.kind } : {}),
          ...(observation.progress ?? old?.progress ? { progress: observation.progress ?? old?.progress } : {}),
          ...(stepCount !== undefined && stepCount > 0 ? { stepCount } : {}),
          ...(currentStep ? { currentStep } : {}),
        } : { ...old, revision: old.revision + 1 }
        if (old && counted(old)) { state.summary[counter(old.status)]--; state.summary.total-- }
        if (counted(row)) { state.summary[counter(row.status)]++; state.summary.total++ }
        this.saveRow(threadId, row); changed.set(row.id, row)
      }
      if (changed.size || reset) state.revision++
      if (changed.size || reset || epochChanged) this.saveThread(threadId, state)
      db.exec('COMMIT')
      return changed.size || reset ? { threadId, revision: state.revision, rows: [...changed.values()], summary: state.summary, ...(reset ? { reset: true } : {}) } : undefined
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }
  markUnknown(threadId: string): SubagentChange | undefined {
    const db = this.requireOpen()
    const records = db.prepare("SELECT value FROM subagent_rows WHERE thread_id = ? AND status = 'running'").all(threadId)
    if (!records.length) return undefined
    db.exec('BEGIN IMMEDIATE')
    try {
      const state = this.thread(threadId)
      const rows = records.map(record => {
        const row = JSON.parse(String(record.value)) as SubagentRow
        const { currentStep: _dropped, ...restRow } = row
        void _dropped
        const unknown: SubagentRow = { ...restRow, status: 'unknown', revision: row.revision + 1 }
        this.saveRow(threadId, unknown); this.counts.indexedReads++
        const assignmentRecord = db.prepare('SELECT value, fingerprint, observed_at FROM subagent_assignments WHERE thread_id = ? AND agent_id = ? AND assignment_id = ?').get(threadId, row.id, row.assignmentId)!
        const value = JSON.parse(String(assignmentRecord.value)) as SubagentAssignment
        const settledSteps = settleSubagentSteps(value.steps, 'unknown')
        this.saveAssignment(threadId, row.id, { ...value, status: 'unknown', ...(settledSteps ? { steps: settledSteps } : {}) }, String(assignmentRecord.fingerprint), String(assignmentRecord.observed_at))
        return unknown
      })
      const agents = rows.filter(counted).length
      state.summary.working -= agents; state.summary.unknown += agents; state.revision++
      this.saveThread(threadId, state); db.exec('COMMIT')
      return { threadId, revision: state.revision, rows, summary: state.summary }
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }
  /** Metadata for unfinished observations only, used when an explicit privacy switch clears text. */
  unsettled(threadId: string): ObservedAgent[] {
    this.counts.indexedReads++
    const records = this.requireOpen().prepare("SELECT value FROM subagent_rows WHERE thread_id = ? AND status IN ('running', 'unknown') ORDER BY sequence").all(threadId)
    this.counts.pageRowsRead += records.length
    return records.map(record => {
      const row = JSON.parse(String(record.value)) as SubagentRow
      return {
        id: row.id, assignmentId: row.assignmentId, status: row.status, title: 'Agent task', observedAt: row.lastObservedAt,
        ...(row.parentId !== undefined ? { parentId: row.parentId } : {}),
        ...(row.kind !== undefined ? { kind: row.kind } : {}),
        ...(row.progress !== undefined ? { progress: row.progress } : {}),
        ...(row.model !== undefined ? { model: row.model } : {}),
        ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}),
        ...(row.durationMs !== undefined ? { durationMs: row.durationMs } : {}),
      }
    })
  }
  /** Explicit retention changes preserve only the text-free identity evidence needed by unfinished tasks. */
  unsettledActivities(threadId: string, observations: readonly ObservedAgent[]): AgentActivity[] {
    if (!observations.length) return []
    const identities = new Set(observations.map(agent => JSON.stringify([agent.id, agent.assignmentId ?? `${agent.id}:initial`])))
    const retained = new Map<string, AgentActivity>()
    this.counts.indexedReads++
    // This scan happens only when changing retention, never on startup or a provider progress update.
    for (const record of this.requireOpen().prepare('SELECT value FROM subagent_classifications WHERE thread_id = ?').iterate(threadId)) {
      this.counts.pageRowsRead++
      const activity = JSON.parse(String(record.value)) as AgentActivity
      const agents = activity.agents?.filter(agent => identities.has(JSON.stringify([agent.id, agent.assignmentId ?? `${agent.id}:initial`])))
      if (agents?.length) retained.set(activity.id, subagentActivityClassification({ ...activity, agents }))
    }
    return [...retained.values()]
  }
  /** One indexed classification lookup, including activities outside the renderer's bounded history. */
  activity(threadId: string, activityId: string, historyEpoch?: string): AgentActivity | undefined {
    if (this.thread(threadId).epoch !== historyEpoch) return undefined
    this.counts.indexedReads++
    const record = this.requireOpen().prepare('SELECT value FROM subagent_classifications WHERE thread_id = ? AND activity_id = ?').get(threadId, activityId)
    return record ? JSON.parse(String(record.value)) as AgentActivity : undefined
  }
  page(request: SubagentPageRequest): SubagentPage {
    const state = this.thread(request.threadId)
    const records = this.requireOpen().prepare('SELECT value FROM subagent_rows WHERE thread_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT ?').all(request.threadId, request.before ?? Number.MAX_SAFE_INTEGER, SUBAGENT_PAGE_SIZE + 1)
    this.counts.pageRowsRead += records.length
    const rows = records.slice(0, SUBAGENT_PAGE_SIZE).map(record => JSON.parse(String(record.value)) as SubagentRow).reverse()
    // A page that splits a parent from its agents brings the parent along, so a workflow's agents are never
    // shown loose in the roster for want of the workflow's own row.
    const ids = new Set(rows.map(row => row.id))
    const missing = [...new Set(rows.flatMap(row => row.parentId && !ids.has(row.parentId) ? [row.parentId] : []))].slice(0, SUBAGENT_PAGE_SIZE)
    const parents = missing.flatMap(id => {
      this.counts.indexedReads++
      const record = this.requireOpen().prepare('SELECT value FROM subagent_rows WHERE thread_id = ? AND agent_id = ?').get(request.threadId, id)
      return record ? [JSON.parse(String(record.value)) as SubagentRow] : []
    })
    this.counts.pageRowsRead += parents.length
    return { threadId: request.threadId, revision: state.revision, rows: [...parents, ...rows].sort((a, b) => a.sequence - b.sequence), summary: state.summary, ...(records.length > SUBAGENT_PAGE_SIZE ? { before: rows[0]!.sequence } : {}) }
  }
  /** One agent's row, by an indexed read: what continuing it as a thread starts from (#1028). */
  row(threadId: string, agentId: string): SubagentRow | undefined {
    this.counts.indexedReads++
    const record = this.requireOpen().prepare('SELECT value FROM subagent_rows WHERE thread_id = ? AND agent_id = ?').get(threadId, agentId)
    return record ? JSON.parse(String(record.value)) as SubagentRow : undefined
  }
  /** One assignment of an agent's, by its identity: the task and result a thin handover carries (#1028). */
  assignment(threadId: string, agentId: string, assignmentId: string): SubagentAssignment | undefined {
    this.counts.indexedReads++
    const record = this.requireOpen().prepare('SELECT value FROM subagent_assignments WHERE thread_id = ? AND agent_id = ? AND assignment_id = ?').get(threadId, agentId, assignmentId)
    return record ? JSON.parse(String(record.value)) as SubagentAssignment : undefined
  }
  assignments(request: SubagentAssignmentsRequest): SubagentAssignmentsPage {
    const records = this.requireOpen().prepare('SELECT value FROM subagent_assignments WHERE thread_id = ? AND agent_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT ?').all(request.threadId, request.agentId, request.before ?? Number.MAX_SAFE_INTEGER, SUBAGENT_ASSIGNMENT_PAGE_SIZE + 1)
    this.counts.pageRowsRead += records.length
    const assignments = records.slice(0, SUBAGENT_ASSIGNMENT_PAGE_SIZE).map(record => JSON.parse(String(record.value)) as SubagentAssignment)
    return { threadId: request.threadId, agentId: request.agentId, assignments, ...(records.length > SUBAGENT_ASSIGNMENT_PAGE_SIZE ? { before: assignments.at(-1)!.sequence } : {}) }
  }
}