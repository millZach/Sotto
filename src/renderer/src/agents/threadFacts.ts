import { i18n } from '@lingui/core'
import { useSyncExternalStore } from 'react'
import { t } from '@lingui/core/macro'

import { hostForThread, PROVIDER_LABELS, isThreadProviderConnected, providerIdOfLabel, threadSummaryOf, type AgentModel, type AgentProject, type AgentRequest, type AgentState, type AgentThread, type ProviderId } from '../../../shared/agents'
import { resolveModel } from '../../../shared/modelCatalog'
import { continuedWordsOf } from '../../../shared/continueThread'
import { HANDOVER_LEAD } from '../../../shared/handover'
import { babysittingWord } from './babysitting'
import { restartRowWords } from './restartWords'
import { isThreadClosed, isThreadSettled, isWorkspaceThreadSettled } from '../../../shared/threadActivity'
import { failureUnseen } from '../../../shared/threadFailures'
import { localeFormatKey, localeFormatter } from './localeFormat'
import { share } from './stateSharing'

const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS

/** What the Threads page says a thread is doing; every value derives from Sotto's own state. */
export type ThreadRowState = 'needs' | 'working' | 'done'

/** The badge tint for a provider; `other` is the neutral badge for a provider Sotto has no colour for. */
export type ProviderKey = ProviderId | 'other'

export interface ThreadLastMessage {
  readonly who: string
  readonly at: number
  readonly text: string
}

export interface ThreadRequestView {
  readonly requestId: string
  readonly kind: 'question' | 'permission'
  readonly text: string
}

export interface ThreadRow {
  readonly thread: AgentThread
  readonly project: AgentProject | undefined
  readonly model: AgentModel | undefined
  /** "Claude, in workshop": the model's provider name, or the connected provider when the model is unknown. */
  readonly provider: string
  readonly providerKey: ProviderKey
  /** The thread's native provider when Sotto can tell; undefined for an unrecognized provider. */
  readonly providerId: ProviderId | undefined
  /** Whether the thread's own provider is connected; history stays readable either way. */
  readonly connected: boolean
  /** Set while the thread's host connection is reconnecting and its threads stay on the page (ADR-0040, ADR-0053). */
  readonly reconnecting: boolean
  /** True only when `reconnecting` is because the desktop asked the host to restart for an update (ADR-0040). */
  readonly restartingForUpdate: boolean
  /** Why the row sits in Settled: its project, its own choice, or the provider closed it. Null when open. */
  readonly settledBy: 'project' | 'thread' | 'provider' | null
  readonly state: ThreadRowState
  readonly stateLabel: string
  /** What a row that needs you is waiting for: a permission to allow or deny, or a question to answer. */
  readonly waitingFor: 'approval' | 'question' | null
  /** The first pending request, with permissions ahead of questions. */
  readonly request: ThreadRequestView | undefined
  /** A pending request. Search never hides these rows. */
  readonly attention: boolean
  /** One sentence of what is happening now. */
  readonly sentence: string
  /** Last known activity for ordering and the row clock; NaN when unknown. */
  readonly activityAt: number
  /** Beside the state: how long a working thread has been at it, otherwise the clock of its last activity. */
  readonly when: string
  /** When the run on screen started, for the sidebar's live clock; NaN when the thread is not working. */
  readonly workingSince: number
  /** Your side of the thread, shown under an open row; the sentence already carries the provider's. */
  readonly lastMessage: ThreadLastMessage | undefined
  /**
   * The delegated thread below this one whose request the row's needs-you stands for (ADR-0081, October 17, 2026): set
   * only on a sidebar row that says Needs your approval or Needs your answer for a thread it delegated, never its own.
   */
  readonly waitingIn?: string | undefined
}

export interface ThreadGroup {
  readonly id: string
  readonly label: string
  readonly tone: 'needs' | 'plain'
  readonly rows: readonly ThreadRow[]
}

const parse = (value: string | null | undefined): number => {
  if (value == null || value === '') return Number.NaN
  return Date.parse(value)
}

function maxFinite2(a: number, b: number): number {
  if (Number.isFinite(a)) return Number.isFinite(b) && b > a ? b : a
  return Number.isFinite(b) ? b : Number.NaN
}

function maxFinite4(a: number, b: number, c: number, d: number): number {
  return maxFinite2(maxFinite2(a, b), maxFinite2(c, d))
}

/** Other names a label may give a provider than its id or its name: its company's, or ChatGPT for Codex. */
const OTHER_NAMES: Readonly<Record<string, ProviderKey>> = {
  anthropic: 'claude', openai: 'codex', chatgpt: 'codex', xai: 'grok', cognition: 'devin', meta: 'muse',
}

/** The badge tint for a provider name as the provider reports it (a model's `provider` field), never a model's display name. */
export function providerKey(provider: string): ProviderKey {
  return providerIdOfLabel(provider) ?? OTHER_NAMES[provider.trim().toLocaleLowerCase()] ?? 'other'
}

/** Sotto's badge glyph for an agent provider; an unknown provider gets its initial. */
export function providerGlyph(provider: string): string {
  const glyphs: Readonly<Record<ProviderKey, string>> = { claude: 'C', codex: '›_', grok: 'X', devin: 'D', muse: 'M', opencode: 'O', cursor: 'Cu', deepseek: 'DS', hermes: 'H', pi: 'π', antigravity: 'AG', other: provider.trim().charAt(0).toLocaleUpperCase() }
  const glyph = glyphs[providerKey(provider)]
  return glyph === '' ? '?' : glyph
}

const clockTime = localeFormatter({ hour: 'numeric', minute: '2-digit' })
/** "2:02 pm" in the window's own locale; empty when the moment cannot be read. One formatter serves every call (#1328). */
export function clockLabel(at: number): string {
  const date = new Date(at)
  if (!Number.isFinite(date.valueOf())) return ''
  return clockTime(date).toLocaleLowerCase()
}

const weekday = localeFormatter({ weekday: 'short' })
const monthDay = localeFormatter({ month: 'short', day: 'numeric' })
const monthDayYear = localeFormatter({ month: 'short', day: 'numeric', year: 'numeric' })
/**
 * When a thread was settled, in a row's few words, for the Settled shelf by status, whose rows run back over months in
 * the order they were settled: its clock today ("2:02 pm"), the day within a week ("Mon"), the date before that
 * ("Nov 2"), and the year with it in another year. A snoozed row's wake time is worded the same way (`wakeWords`).
 */
export function settledWords(at: number, now: number = Date.now()): string {
  const date = new Date(at), today = new Date(now)
  if (!Number.isFinite(date.valueOf())) return ''
  if (date.toDateString() === today.toDateString()) return clockLabel(at)
  if (now - at >= 0 && now - at < 6 * DAY_MS) return weekday(date)
  return (date.getFullYear() === today.getFullYear() ? monthDay : monthDayYear)(date)
}

/** "4 min", "2 h", "3 d": how long a working thread has been at it. */
export function elapsedLabel(since: number, now: number): string {
  if (!Number.isFinite(since) || !Number.isFinite(now)) return ''
  const minutes = Math.max(0, Math.floor((now - since) / 60_000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} h`
  return `${Math.floor(hours / 24)} d`
}

/**
 * "3 min", "2 h": how long a working thread has been at it, in the words Needs you gives a wait, so the sidebar says a
 * time one way. Nothing under a minute: the row's Working says it has just begun, and a clock counting seconds beside
 * every running thread read as timers racing each other.
 */
export function workingLabel(since: number, now: number): string {
  if (!Number.isFinite(since) || !Number.isFinite(now) || now - since < 60_000) return ''
  return elapsedLabel(since, now)
}

/**
 * A continued thread's first message begins with the handover of the thread it continues (ADR-0089), which no row
 * shows: its excerpt is the user's words after it, or, where the excerpt was cut before they began, none at all.
 */
function continuedExcerpt<T extends { readonly id: string; readonly text: string }>(thread: AgentThread, excerpt: T | undefined): T | undefined {
  if (excerpt === undefined || thread.continuedFrom?.handover === undefined || !excerpt.text.startsWith(HANDOVER_LEAD)) return excerpt
  const proof = thread.continuedFrom.handover
  if (proof.messageId !== undefined && proof.messageId !== excerpt.id) return excerpt
  const words = continuedWordsOf(thread, excerpt)
  return words === undefined ? undefined : { ...excerpt, text: words }
}

/** When the run on screen began: the provider's running turn if it reported one, otherwise your last prompt. */
function runStartedAt(thread: AgentThread, lastUserAt: number, activityAt: number): number {
  // The shell stream carries the running turn's start in the summary; a full state still has the record.
  const started = parse(threadSummaryOf(thread).runningTurnStartedAt)
  return Number.isFinite(started) ? started : Number.isFinite(lastUserAt) ? lastUserAt : activityAt
}

/**
 * Everything a row reads from the state besides its own thread record. `describe` reads the state through this alone, so
 * a row described from the same thread record and the same inputs, with the same words and clock, is the same row.
 */
interface RowInputs {
  /** The thread's project, the first with its ID. */
  readonly project: AgentProject | undefined
  /** The model catalog of the host the thread runs on. */
  readonly models: readonly AgentModel[]
  /** The host's name, the provider a row names when neither its model nor its thread says one. */
  readonly hostName: string
  readonly connected: boolean
}

function describe(thread: AgentThread, inputs: RowInputs, now: number, continued: boolean): ThreadRow {
  const { project } = inputs
  const model = resolveModel(inputs.models, thread.modelId)
  const provider = model?.provider ?? (thread.providerId ? PROVIDER_LABELS[thread.providerId] : inputs.hostName)
  // A row's history facts come from the thread's summary: the shell stream carries it in place of the
  // messages, and a thread whose messages did arrive derives exactly the same thing.
  const { lastAssistant, lastUser: lastUserExcerpt, lastMessageAt } = threadSummaryOf(thread)
  const lastUser = continued ? continuedExcerpt(thread, lastUserExcerpt) : lastUserExcerpt
  const closed = isThreadClosed(thread)
  const pending = closed ? undefined : thread.requests.find(request => request.kind === 'permission') ?? thread.requests[0]
  const decision: ThreadRequestView | undefined = pending === undefined ? undefined : { requestId: pending.id, kind: pending.kind, text: pending.text }
  const attention = !closed && thread.requests.length > 0
  const activityAt = maxFinite4(parse(thread.updatedAt), parse(thread.settledAt), parse(thread.archivedAt), parse(lastMessageAt))

  let state_: ThreadRowState
  let stateLabel: string
  let sentence: string
  let sentenceFromUser = false
  let waitingFor: ThreadRow['waitingFor'] = null
  if (closed) {
    state_ = 'done'
    stateLabel = Number.isFinite(parse(thread.archivedAt)) ? t({ message: 'Archived', comment: 'A thread row\'s state.' }) : t({ message: 'Settled', comment: 'A thread row\'s state: the thread or its project was put away.' })
    sentence = lastAssistant?.text ?? t`This thread is closed. Its history is still available.`
  } else if (decision !== undefined || failureUnseen(thread)) {
    // A failed turn a client has shown, or the user dismissed, is no longer news: it reads Done below (ADR-0092).
    state_ = 'needs'
    // A permission holds the agent still until you allow or deny it, so it outranks a question here as it does in the composer.
    const kinds = [decision?.kind, ...thread.requests.map(request => request.kind)]
    waitingFor = kinds.includes('permission') ? 'approval' : kinds.includes('question') ? 'question' : null
    stateLabel = waitingFor === 'approval' ? t`Needs your approval` : waitingFor === 'question' ? t`Needs your answer`
      : thread.status === 'error' && decision === undefined ? t`Needs attention` : t`Waiting on you`
    sentence = decision !== undefined
      ? (lastAssistant?.text ?? decision.text)
      : (lastAssistant?.text ?? t`The agent reported an error. Open the transcript to see what happened.`)
  } else if (thread.compaction?.status === 'running') {
    // Compaction keeps the thread running without the agent working, so the row says which of the two it is.
    state_ = 'working'
    stateLabel = t`Compacting context`
    sentence = t`Compacting the context. Nothing can be sent until it finishes.`
  } else if (thread.status === 'running') {
    state_ = 'working'
    stateLabel = t({ message: 'Working', comment: 'A thread row\'s state: its agent is working.' })
    if (lastAssistant !== undefined && (lastUser === undefined || parse(lastAssistant.createdAt) >= parse(lastUser.createdAt))) sentence = lastAssistant.text
    else if (lastUser !== undefined) {
      const prompt = lastUser.text
      sentence = t({ message: `Working on “${prompt}”.`, comment: '{prompt} is your last message to the thread.' })
      sentenceFromUser = true
    } else sentence = t`Working on your prompt.`
  } else if (thread.backgroundWork?.length) {
    // The turn has ended but work it started is still running, so the thread has not reported back yet.
    // Agents work; a command on its own is waited on, the word the composer's creature uses for it.
    state_ = 'working'
    stateLabel = thread.backgroundWork.some(task => task.type !== 'command')
      ? t({ message: 'Working', comment: 'A thread row\'s state: its agent is working.' })
      : t({ message: 'Waiting', comment: 'A thread row\'s state: a command it started is still running.' })
    sentence = lastAssistant?.text ?? t`Working in the background.`
  } else {
    state_ = 'done'
    stateLabel = t({ message: 'Done', context: 'thread state', comment: 'A thread row\'s state: its turn has finished.' })
    if (lastAssistant !== undefined) sentence = lastAssistant.text
    else if (thread.status === 'error') sentence = t`The last turn failed. Open the thread to see why.`
    else if (lastUser !== undefined) {
      const prompt = lastUser.text
      sentence = t({ message: `Waiting to start on “${prompt}”.`, comment: '{prompt} is your last message to the thread.' })
      sentenceFromUser = true
    } else sentence = t`Ready for your next prompt.`
  }

  // The card never repeats the sentence: it shows your latest prompt, or nothing.
  const lastUserAt = parse(lastUser?.createdAt)
  const lastMessage: ThreadLastMessage | undefined = lastUser === undefined || sentenceFromUser ? undefined : {
    // Babysitting's wake-ups are Sotto's, by the record of who sent them, never by their text.
    who: thread.wakeUpMessageIds?.includes(lastUser.id) ? 'Sotto' : t({ message: 'You', comment: 'Who sent a thread\'s last message.' }),
    at: Number.isFinite(lastUserAt) ? lastUserAt : activityAt,
    text: lastUser.text,
  }

  const workingSince = state_ === 'working' ? runStartedAt(thread, lastUserAt, activityAt) : Number.NaN
  const key = providerKey(provider)
  const settledBy: ThreadRow['settledBy'] = isWorkspaceThreadSettled({ workspaceSettledAt: null }, project) ? 'project'
    : isWorkspaceThreadSettled(thread) ? 'thread' : closed ? 'provider' : null
  return {
    thread, project, model, provider, providerKey: key, state: state_, stateLabel, waitingFor, request: decision, attention,
    providerId: thread.providerId ?? model?.providerId ?? (key === 'other' ? undefined : key),
    connected: inputs.connected, reconnecting: thread.clientReconnecting === true, restartingForUpdate: thread.clientRestartingForUpdate === true, settledBy,
    sentence, activityAt,
    when: state_ === 'working' ? workingLabel(workingSince, now) : clockLabel(activityAt), workingSince,
    lastMessage,
  }
}

/**
 * What Dismiss all names: every thread whose row says Needs attention for a failed turn, wherever it is listed, with the
 * host's name for the failure it showed, so a failure that comes after the press is not marked seen with it (ADR-0092).
 */
export function unseenFailures(threads: readonly AgentThread[]): { readonly threadId: string; readonly failure: string }[] {
  return threads.filter(failureUnseen).map(thread => ({ threadId: thread.id, failure: thread.failureId ?? '' }))
}

/**
 * The state a sidebar row says. A thread whose prototype waits for the user says Prototype ready (ADR-0108); one the
 * host marked finished while no client showed it says Just finished (ADR-0046); one that babysits a pull request says so
 * (ADR-0061, variant C). Each stands where the row would say Done, in that order, so Working and anything waiting on you
 * outrank all three. Settling says Settled, which ends babysitting anyway and leaves a prototype to the thread's pane.
 * `background` is a Done thread something will still wake, babysitting or a monitoring task, which says Monitoring there:
 * the status ring shows an hourglass for it rather than the idle outline.
 */
export function rowStatus(row: Pick<ThreadRow, 'thread' | 'state' | 'stateLabel' | 'settledBy'>, options: {
  /**
   * Restarting stopped threads is on (ADR-0144, an Owl feature): a thread with a restart scheduled says when, in place of
   * its failure line, and nothing says Babysitting, which the feature takes away.
   */
  readonly restart?: boolean
  readonly now?: number
} = {}): {
  readonly text: string; readonly finished: boolean; readonly babysitting: boolean; readonly prototype: boolean; readonly background: boolean
  /** The text says when Sotto restarts the thread. */
  readonly restart: boolean
} {
  const restart = options.restart === true && row.state !== 'working' ? restartRowWords(row.thread, options.now) : undefined
  if (restart !== undefined) return { text: restart, finished: false, babysitting: false, prototype: false, background: false, restart: true }
  const label = row.settledBy === 'provider' ? row.stateLabel
    : row.state === 'done' && row.settledBy !== null ? t({ message: 'Settled', comment: 'A thread row\'s state: the thread or its project was put away.' }) : row.stateLabel
  // A row says Done exactly when it is done and neither settled nor closed: its state says so, whatever language its words are in.
  const done = row.state === 'done' && row.settledBy === null
  const prototype = row.thread.prototypeReady !== undefined && done
  const finished = !prototype && row.thread.finishedUnread === true && done
  const babysitting = !prototype && !finished && done && options.restart !== true ? babysittingWord(row.thread) : undefined
  // A monitoring task alone says Monitoring, the creature's readout word for it; babysitting names its pull request.
  const monitoring = !prototype && !finished && done && (row.thread.monitoring?.length ?? 0) > 0
  const background = babysitting !== undefined || monitoring
  return { text: prototype ? t`Prototype ready` : finished ? t`Just finished`
    : babysitting ?? (monitoring ? t({ message: 'Monitoring', comment: 'A thread row\'s state: a task its agent started is being watched.' }) : label),
  finished, babysitting: babysitting !== undefined, prototype, background, restart: false }
}

/**
 * Every thread Sotto knows, described from its own state. `continued` is the Owl answer for continuing on another provider
 * (ADR-0089): with it, a continued thread's excerpt is the user's words rather than the handover ahead of them.
 */
export function describeThreads(state: AgentState, now: number, options: { readonly continued?: boolean } = {}): readonly ThreadRow[] {
  return threadDescriber()(state, now, options)
}

/** Every thread described from one state, with the same options as `describeThreads`. */
export type ThreadDescriber = (state: AgentState, now: number, options?: { readonly continued?: boolean }) => readonly ThreadRow[]

/** A row and everything it was described from. */
interface DescribedRow extends RowInputs {
  readonly thread: AgentThread
  /** The clock a working row counts its time on; undefined for a row that does not read the clock. */
  readonly now: number | undefined
  readonly row: ThreadRow
}

/** Moves on whenever the interface language or its messages change: a row's words are then those of another catalog. */
let wordsRevision = 0
i18n.on('change', () => { wordsRevision++ })
const subscribeToWords = (listener: () => void): (() => void) => i18n.on('change', listener)
const currentWords = (): number => wordsRevision

/**
 * The words revision a page's described rows and folders are in, for their memo dependencies. Unlike the locale, it also
 * moves when messages load into the language already shown, and the page renders again when it does.
 */
export function useWordsRevision(): number {
  return useSyncExternalStore(subscribeToWords, currentWords)
}

/**
 * `describeThreads` for a page that describes every new state: it describes again only the threads whose row could have
 * changed, and gives every other thread the row it gave last time, the same object. Main publishes every update
 * with the records of unchanged threads kept (issue #1330, and the window's own state sharing), so while threads stream
 * the work per update follows the threads that changed rather than all of them, and the shared rows let `useShared` and
 * the memoised sidebar and panes skip the rest at once.
 *
 * A row is kept only while everything `describe` reads is unchanged: the thread record, its project, its host's model
 * catalog, the host's name, whether its provider is connected, and, for a working row, the clock its time counts.
 * Continuing on another provider being turned on or off, a change of language or of its messages, and a change of the
 * window's language or time zone, which its clocks are formatted in, describe every row again. A row described again is
 * shared against the one it replaces, so a row whose facts did not change keeps its reference either way. The result is
 * always equal to `describeThreads` for the same state.
 */
export function threadDescriber(): ThreadDescriber {
  let held = new Map<string, DescribedRow>()
  let heldFor = ''
  let last: readonly ThreadRow[] = []
  return (state, now, options = {}) => {
    const continued = options.continued === true
    const describedFor = `${continued ? 1 : 0}|${wordsRevision}|${localeFormatKey()}`
    if (describedFor !== heldFor) { held = new Map(); heldFor = describedFor }
    const { host } = state
    const projects = new Map<string, AgentProject>()
    for (let i = 0; i < host.projects.length; i++) {
      const project = host.projects[i]!
      if (!projects.has(project.id)) projects.set(project.id, project)
    }
    // Mirrors `isThreadProviderConnected` and `hostForThread` in `src/shared/agents.ts` once per update instead of per thread.
    let connectedProviders: Set<string> | undefined
    if (host.providers !== undefined) {
      connectedProviders = new Set<string>()
      for (let i = 0; i < host.providers.length; i++) {
        const provider = host.providers[i]!
        if (provider.connection === 'connected') connectedProviders.add(provider.id)
      }
    }
    const hasClientHosts = (host.clientHosts?.length ?? 0) > 0
    const catalogs = hasClientHosts ? new Map<string | undefined, readonly AgentModel[]>() : undefined
    const next = new Map<string, DescribedRow>()
    const threads = host.threads
    let rows: ThreadRow[] | undefined = threads.length === last.length ? undefined : new Array<ThreadRow>(threads.length)
    for (let index = 0; index < threads.length; index++) {
      const thread = threads[index]!
      let models: readonly AgentModel[]
      if (catalogs === undefined) {
        models = host.models
      } else {
        const cachedModels = catalogs.get(thread.hostId)
        if (cachedModels !== undefined) models = cachedModels
        else { models = hostForThread(host, thread).models; catalogs.set(thread.hostId, models) }
      }
      const project = projects.get(thread.projectId)
      const connected = thread.clientConnected !== undefined
        ? thread.clientConnected
        : (connectedProviders !== undefined && thread.providerId ? connectedProviders.has(thread.providerId) : host.connected)
      const previous = held.get(thread.id)
      const kept = previous !== undefined && previous.thread === thread && previous.project === project && previous.models === models
        && previous.hostName === host.name && previous.connected === connected && (previous.now === undefined || previous.now === now)
      let entry: DescribedRow
      if (kept) {
        entry = previous
      } else {
        const inputs: RowInputs = { project, models, hostName: host.name, connected }
        const fresh = describe(thread, inputs, now, continued)
        entry = { ...inputs, thread, now: fresh.state === 'working' ? now : undefined, row: previous === undefined ? fresh : share(previous.row, fresh) }
      }
      next.set(thread.id, entry)
      if (rows !== undefined) {
        rows[index] = entry.row
      } else if (entry.row !== last[index]) {
        rows = last.slice()
        rows[index] = entry.row
      }
    }
    held = next
    if (rows !== undefined) last = rows
    return last
  }
}

/**
 * One thread's row from the same inputs `describeThreads` reads, for a pane that answers another thread's request: a
 * delegated thread's card in the pane of the thread that delegated it, which must name the same provider as its own pane.
 */
export function describeThread(state: AgentState, thread: AgentThread, now: number): ThreadRow {
  const { host } = state
  return describe(thread, { project: host.projects.find(project => project.id === thread.projectId), models: hostForThread(host, thread).models,
    hostName: host.name, connected: isThreadProviderConnected(host, thread) }, now, false)
}

/** A row matches when the pre-lowercased non-empty needle appears in title, project, provider, model, sentence or last message. */
function matchesThreadNeedle(row: ThreadRow, needle: string): boolean {
  if (row.thread.title.toLocaleLowerCase().includes(needle)) return true
  const projectTitle = row.project?.title
  if (projectTitle && projectTitle.toLocaleLowerCase().includes(needle)) return true
  if (row.provider.toLocaleLowerCase().includes(needle)) return true
  const modelName = row.model?.name
  if (modelName && modelName.toLocaleLowerCase().includes(needle)) return true
  if (row.sentence.toLocaleLowerCase().includes(needle)) return true
  const lastText = row.lastMessage?.text
  return lastText ? lastText.toLocaleLowerCase().includes(needle) : false
}

/**
 * The rows a search leaves on the page. `matching` is what the query found, in the row or, with `words`, in what was said
 * in the thread (`wordOnly`, those found only there); `listed` adds pending requests, which stay visible whatever you type.
 */
export function listThreads(rows: readonly ThreadRow[], query: string, words?: ReadonlyMap<string, unknown>): { readonly matching: ThreadRow[]; readonly listed: ThreadRow[]; readonly wordOnly: ReadonlySet<string> } {
  const trimmed = query.trim()
  if (trimmed === '') return { matching: rows.slice(), listed: rows.slice(), wordOnly: NO_WORD_ONLY }
  const needle = trimmed.toLocaleLowerCase()
  const wordOnly = new Set<string>()
  const matching: ThreadRow[] = []
  const listed: ThreadRow[] = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (matchesThreadNeedle(row, needle)) {
      matching.push(row)
      listed.push(row)
    } else if (words?.has(row.thread.id)) {
      wordOnly.add(row.thread.id)
      matching.push(row)
      listed.push(row)
    } else if (row.attention) {
      listed.push(row)
    }
  }
  return { matching, listed, wordOnly }
}

const NO_WORD_ONLY: ReadonlySet<string> = new Set()

/** A search's own order: a row found in its title or its other words before one found only in what was said in it. */
function titleMatchesFirst(wordOnly: ReadonlySet<string>, first: ThreadRow, second: ThreadRow): number {
  return wordOnly.size ? Number(wordOnly.has(first.thread.id)) - Number(wordOnly.has(second.thread.id)) : 0
}

/** Open work and Settled history (workspace-settled, provider-settled or archived); unknown activity sorts last. */
export function groupThreads(rows: readonly ThreadRow[], _now?: number): ThreadGroup[] {
  // Retain the old clock argument for callers; lifecycle grouping does not use it.
  void _now
  const sorted = [...rows].sort((first, second) => {
    const firstAt = Number.isFinite(first.activityAt) ? first.activityAt : Number.NEGATIVE_INFINITY
    const secondAt = Number.isFinite(second.activityAt) ? second.activityAt : Number.NEGATIVE_INFINITY
    return (secondAt - firstAt) || first.thread.id.localeCompare(second.thread.id)
  })
  const unsettled = sorted.filter(row => row.settledBy === null)
  const settled = sorted.filter(row => row.settledBy !== null)
  const groups: ThreadGroup[] = []
  if (unsettled.length > 0) groups.push({ id: 'unsettled', label: t`Unsettled`, tone: 'plain', rows: unsettled })
  if (settled.length > 0) groups.push({ id: 'settled', label: t({ message: 'Settled', comment: 'A thread row\'s state: the thread or its project was put away.' }), tone: 'plain', rows: settled })
  return groups
}

/** "3 active, 11 this week": active is needs you plus running; this week is any activity in the last seven days. */
export function threadCounts(rows: readonly ThreadRow[], now: number): { readonly active: number; readonly week: number } {
  return {
    active: rows.filter(row => row.state === 'needs' || row.state === 'working').length,
    week: rows.filter(row => row.activityAt >= now - WEEK_MS).length,
  }
}

/** One project folder in the sidebar: a Sotto project ID and the threads listed beneath it. */
export interface ProjectFolder {
  /** The Sotto project ID; a thread whose project is unknown keeps its own project ID. */
  readonly id: string
  readonly project: AgentProject | undefined
  readonly title: string
  /** The whole project was settled; its folder sits in Settled with every thread. */
  readonly settled: boolean
  readonly rows: readonly ThreadRow[]
  readonly working: number
  readonly needs: number
  readonly activityAt: number
}

/** Asleep at `now` (ADR-0175): snoozed until later, and not waiting on the user, since a thread that needs you wakes. */
export const isSnoozed = (row: ThreadRow, snoozes: ReadonlyMap<string, number> | undefined, now: number): boolean =>
  row.state !== 'needs' && (snoozes?.get(row.thread.id) ?? 0) > now

export interface WorkspaceOrganization {
  readonly open: readonly ProjectFolder[]
  /** Open threads the user snoozed until a later time (ADR-0175; Owl only), under their projects. */
  readonly snoozed?: readonly ProjectFolder[]
  readonly settled: readonly ProjectFolder[]
  /** The Needs you queue over every row, search or none (ADR-0135). */
  readonly needsYou: NeedsYouQueue
  /** Rows the query found, before attention rows are added back. */
  readonly matching: number
  /**
   * Each delegated thread the sidebar leaves out, with the listed thread it is reached from: the top of its delegation
   * (ADR-0081, October 17, 2026). The sidebar marks that row current while the delegated thread is in the pane. Absent
   * while the Owl list keeps delegation off.
   */
  readonly listedAs?: ReadonlyMap<string, string>
  /**
   * The rows a search found only in what was said in the thread, never in the row itself (Zach's pick A of November 19,
   * 2026): each lists after the rows found by their own words and shows a quote of its match. Absent with no such row.
   */
  readonly wordOnly?: ReadonlySet<string>
}

function compareActivity(firstAt: number, firstId: string, secondAt: number, secondId: string): number {
  const a = Number.isFinite(firstAt) ? firstAt : Number.NEGATIVE_INFINITY
  const b = Number.isFinite(secondAt) ? secondAt : Number.NEGATIVE_INFINITY
  if (b !== a) return b - a
  return firstId === secondId ? 0 : firstId.localeCompare(secondId)
}

const byActivity = (first: { readonly activityAt: number; readonly id: string }, second: { readonly activityAt: number; readonly id: string }): number =>
  compareActivity(first.activityAt, first.id, second.activityAt, second.id)

/** Whether a thread is a delegated child rather than a top-level thread (a swarm lead keeps its own row while swarms are on). */
const isDelegatedChild = (thread: Pick<AgentThread, 'id' | 'delegatedBy' | 'swarm'>, swarms: boolean): boolean =>
  typeof thread.delegatedBy === 'string' && thread.delegatedBy.trim() !== '' && !(swarms && thread.swarm?.leadThreadId === thread.id)

const NO_TOPS: ReadonlyMap<string, string> = new Map()

/**
 * Where each delegated thread is reached from (ADR-0081, matching iPhone #2866): the top of its delegation, the thread at
 * the end of its `delegatedBy` links, which the sidebar lists. Settlement does not break the link, so an open delegated
 * thread whose delegating thread is settled stays folded under that parent (rolling Needs you up to it) rather than leaking
 * into Open or Recent. Threads with no listed parent, or in a loop of links, are not in the map; `withoutDelegated` still
 * keeps them out of top-level Open/Recent/Settled and surfaces them only in Needs you when they wait on the user.
 */
export function delegationTops(threads: readonly Pick<AgentThread, 'id' | 'delegatedBy' | 'swarm'>[], swarms = false): ReadonlyMap<string, string> {
  let delegatedIndices: number[] | undefined
  for (let i = 0; i < threads.length; i++) {
    if (isDelegatedChild(threads[i]!, swarms)) {
      (delegatedIndices ??= []).push(i)
    }
  }
  if (delegatedIndices === undefined) return NO_TOPS
  // A swarm lead has its own row, even when another thread delegated the swarm. Its angles remain under that lead.
  const parents = new Map<string, string | undefined>()
  for (let i = 0; i < threads.length; i++) {
    const thread = threads[i]!
    parents.set(thread.id, isDelegatedChild(thread, swarms) ? thread.delegatedBy : undefined)
  }
  const tops = new Map<string, string>()
  for (let i = 0; i < delegatedIndices.length; i++) {
    const thread = threads[delegatedIndices[i]!]!
    const parent = parents.get(thread.id)
    if (parent === undefined || !parents.has(parent)) continue
    let top = parent
    let up = parents.get(top)
    if (up === undefined || !parents.has(up)) {
      if (top !== thread.id) tops.set(thread.id, top)
      continue
    }
    const seen = new Set<string>([thread.id])
    let loop = false
    for (; up !== undefined && parents.has(up); up = parents.get(top)) {
      if (seen.has(top)) { loop = true; break }
      seen.add(top)
      top = up
    }
    if (!loop && !seen.has(top)) tops.set(thread.id, top)
  }
  return tops
}

/** How much a row below a thread needs the user, for the roll-up: a permission, then a question, then an error. */
const needRank = (row: Pick<ThreadRow, 'state' | 'waitingFor'>): number => row.waitingFor === 'approval' ? 3 : row.waitingFor === 'question' ? 2 : row.state === 'needs' ? 1 : 0

/**
 * The sidebar's rows while delegation is on (ADR-0081): no top-level row for a delegated thread, whether its parent is
 * open, settled, or absent. Each listed thread a delegated thread below it needs the user for says so in the words its own
 * row would: Needs your approval, then Needs your answer, then the error's own words (Needs attention), as one row orders
 * them. Its own waiting wins, and its own error outranks an error below. Working below keeps an otherwise done, open row
 * working too. An orphaned delegated thread (no listed parent) stays out of `listed` (Open/Working now/Recent/Settled) and
 * enters `needsRows` only while it waits on the user, so no request is ever stranded.
 */
function withoutDelegated(rows: readonly ThreadRow[], tops: ReadonlyMap<string, string>, now: number, swarms: boolean): { readonly listed: readonly ThreadRow[]; readonly needsRows: readonly ThreadRow[] } {
  if (tops.size === 0) {
    let hasOrphan = false
    for (let i = 0; i < rows.length; i++) {
      if (isDelegatedChild(rows[i]!.thread, swarms)) { hasOrphan = true; break }
    }
    if (!hasOrphan) return { listed: rows, needsRows: rows }
  }
  const waiting = new Map<string, ThreadRow>()
  const working = new Map<string, { stateLabel: string; workingSince: number }>()
  const waitingLabel = t({ message: 'Waiting', comment: 'A thread row\'s state: a command it started is still running.' })
  const workingStateLabel = t({ message: 'Working', comment: 'A thread row\'s state: its agent is working.' })
  for (const row of rows) {
    const top = tops.get(row.thread.id)
    if (top === undefined) continue
    if (needRank(row) > 0) {
      const held = waiting.get(top)
      if (held === undefined || needRank(row) > needRank(held)) waiting.set(top, row)
    } else if (row.state === 'working') {
      const held = working.get(top)
      working.set(top, {
        stateLabel: row.stateLabel !== waitingLabel || held?.stateLabel === workingStateLabel ? workingStateLabel : row.stateLabel,
        workingSince: held === undefined || !Number.isFinite(held.workingSince) ? row.workingSince
          : Number.isFinite(row.workingSince) ? Math.min(held.workingSince, row.workingSince) : held.workingSince,
      })
    }
  }
  const listed: ThreadRow[] = []
  const needsRows: ThreadRow[] = []
  for (const row of rows) {
    if (tops.has(row.thread.id)) continue
    let rolled = row
    const below = waiting.get(row.thread.id)
    if (below !== undefined && row.waitingFor === null && (below.waitingFor !== null || row.state !== 'needs')) {
      rolled = { ...row, state: 'needs', waitingFor: below.waitingFor, stateLabel: below.stateLabel, attention: true,
        when: clockLabel(row.activityAt), workingSince: Number.NaN, waitingIn: below.thread.title }
    } else {
      const work = working.get(row.thread.id)
      if (work !== undefined && row.state === 'done' && row.settledBy === null) {
        rolled = { ...row, state: 'working', ...work, when: workingLabel(work.workingSince, now) }
      }
    }
    if (isDelegatedChild(row.thread, swarms)) {
      // Match iPhone (#2866): an orphaned delegated thread never leaks into Open/Recent/Settled, and surfaces in Needs you
      // only while it (or a child rolled up onto it) has a live approval or question waiting on the user.
      if (rolled.waitingFor !== null) needsRows.push(rolled)
      continue
    }
    listed.push(rolled)
    needsRows.push(rolled)
  }
  return { listed, needsRows }
}

/** How many approvals and questions stand in Needs you before the rest are counted in one line (ADR-0135). */
export const NEEDS_YOU_SHOWN_MAX = 3
/** How many failed turns stand under them before the rest are counted too (Zach's pick C, November 5, 2026). */
export const NEEDS_YOU_FAILED_SHOWN_MAX = 2
export type NeedsYouKind = 'approval' | 'question' | 'failed'

/** One thread in the sidebar's Needs you queue: what it waits for, since when, and what a press there may do. */
export interface NeedsYouEntry {
  readonly row: ThreadRow
  readonly kind: NeedsYouKind
  /** The entry thread's own first pending request; undefined for a failure or a delegated wait reached from its top. */
  readonly request: AgentRequest | undefined
  /** When the wait began, from the host's stamp (ADR-0135); NaN when no stamp was published, which says no wait words. */
  readonly waitingSince: number
  /** "12 min", "2 h": how long it has waited, from its stamp alone; empty without one. */
  readonly wait: string
  /** It has waited a minute or more by its stamp, so its wait is worth saying in the card's line. */
  readonly waited: boolean
  /** Answer its own request in the card the entry pops open, dismiss its own failure, or open the thread where a
   * delegated thread below it waits (ADR-0135, October 29 amendment). */
  readonly action: 'answer' | 'dismiss' | 'open'
}

export interface NeedsYouQueue {
  readonly entries: readonly NeedsYouEntry[]
  readonly shown: readonly NeedsYouEntry[]
  readonly overflow: { readonly approval: number; readonly question: number; readonly failed: number; readonly total: number }
  /** The longest wait of an approval or question in words, for the heading; empty when none has waited a minute. */
  readonly oldestBlockingWait: string
}

/** The queue with nobody in it, returned before rows are described and by `describeNeedsYou` when nothing needs the user. */
export const EMPTY_NEEDS_YOU: NeedsYouQueue = { entries: [], shown: [], overflow: { approval: 0, question: 0, failed: 0, total: 0 }, oldestBlockingWait: '' }

/**
 * The Needs you queue over the sidebar's rows (ADR-0135): one entry per row that needs the user, blocking first —
 * permissions, then questions, then unseen failures, as `needRank` orders them — and oldest wait first inside each
 * kind. The wait reads the host's stamp where one stands and the row's last activity where none does, unknown last;
 * its words come from the stamp alone. Derived from the rows as given, settled rows included: what a row's state
 * already settled (seen failures, finishes, prototypes) never reaches this list.
 */
export function describeNeedsYou(rows: readonly ThreadRow[], now: number): NeedsYouQueue {
  let entries: NeedsYouEntry[] | undefined
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (row.state !== 'needs') continue
    const kind: NeedsYouKind = row.waitingFor ?? 'failed'
    const delegated = row.waitingIn !== undefined
    const request = delegated || row.request === undefined ? undefined
      : row.thread.requests.find(item => item.id === row.request!.requestId)
    const waitingSince = kind === 'failed' ? parse(row.thread.failureSince) : parse(request?.since)
    ;(entries ??= []).push({
      row, kind, request, waitingSince,
      wait: Number.isFinite(waitingSince) ? elapsedLabel(waitingSince, now) : '',
      waited: Number.isFinite(waitingSince) && now - waitingSince >= 60_000,
      action: delegated ? 'open' : kind === 'failed' ? 'dismiss' : request !== undefined ? 'answer' : 'open',
    })
  }
  if (entries === undefined) return EMPTY_NEEDS_YOU
  entries.sort((first, second) => {
    const rank = needRank(second.row) - needRank(first.row)
    if (rank !== 0) return rank
    const firstAt = Number.isFinite(first.waitingSince) ? first.waitingSince
      : Number.isFinite(first.row.activityAt) ? first.row.activityAt : Number.POSITIVE_INFINITY
    const secondAt = Number.isFinite(second.waitingSince) ? second.waitingSince
      : Number.isFinite(second.row.activityAt) ? second.row.activityAt : Number.POSITIVE_INFINITY
    if (firstAt !== secondAt) return firstAt - secondAt
    return first.row.thread.id === second.row.thread.id ? 0 : first.row.thread.id.localeCompare(second.row.thread.id)
  })
  // What holds an agent still stands first, three of it, and failed turns rest under it, two of them (Zach's pick C,
  // November 5, 2026); the rest are counted.
  const shownBlocking: NeedsYouEntry[] = []
  const shownFailures: NeedsYouEntry[] = []
  let overflowApproval = 0
  let overflowQuestion = 0
  let overflowFailed = 0
  let oldestBlocking: NeedsYouEntry | undefined
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    if (entry.kind !== 'failed') {
      if (entry.waited && (oldestBlocking === undefined || entry.waitingSince < oldestBlocking.waitingSince)) {
        oldestBlocking = entry
      }
      if (shownBlocking.length < NEEDS_YOU_SHOWN_MAX) shownBlocking.push(entry)
      else if (entry.kind === 'approval') overflowApproval++
      else overflowQuestion++
    } else if (shownFailures.length < NEEDS_YOU_FAILED_SHOWN_MAX) {
      shownFailures.push(entry)
    } else {
      overflowFailed++
    }
  }
  const shown = shownFailures.length ? [...shownBlocking, ...shownFailures] : shownBlocking
  return {
    entries,
    shown,
    overflow: {
      approval: overflowApproval,
      question: overflowQuestion,
      failed: overflowFailed,
      total: overflowApproval + overflowQuestion + overflowFailed,
    },
    oldestBlockingWait: oldestBlocking?.wait ?? '',
  }
}

function folder(id: string, project: AgentProject | undefined, rows: readonly ThreadRow[], settled: boolean, wordOnly: ReadonlySet<string> = NO_WORD_ONLY): ProjectFolder {
  const sorted = rows.slice().sort((first, second) => titleMatchesFirst(wordOnly, first, second)
    || compareActivity(first.activityAt, first.thread.id, second.activityAt, second.thread.id))
  let working = 0
  let needs = 0
  let activityAt = Number.NaN
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (row.state === 'working') working++
    else if (row.state === 'needs') needs++
    if (Number.isFinite(row.activityAt) && (!Number.isFinite(activityAt) || row.activityAt > activityAt)) {
      activityAt = row.activityAt
    }
  }
  return {
    id, project, title: project?.title ?? rows[0]?.provider ?? t`Project`, settled, rows: sorted,
    working,
    needs,
    activityAt,
  }
}

const NOTHING_HELD: ReadonlyMap<string, string> = new Map()

/**
 * The open folders with each held thread's row put back where it stood, for the held gap (ADR-0167): a Settle pressed with
 * the pointer over the list leaves its row's place empty until the pointer leaves, so nothing slides under it. Settling
 * changes no row's activity, so a row put back by activity lands in its own place, and a folder the settle emptied, or
 * moved down by taking its latest thread, stands where it stood. A folder's counts stay those of its open rows. Only a
 * thread settled by itself is held, never one whose project was settled; one still open (its settle on its way, or
 * already restored) is left where it is. `placed` names each row put back with its folder.
 */
export function holdSettledRows(open: readonly ProjectFolder[], settled: readonly ProjectFolder[], held: ReadonlySet<string>): { readonly open: readonly ProjectFolder[]; readonly placed: ReadonlyMap<string, string> } {
  if (held.size === 0) return { open, placed: NOTHING_HELD }
  const back = settled.filter(item => !item.settled).flatMap(item => item.rows.filter(row => row.settledBy === 'thread' && held.has(row.thread.id)).map(row => ({ row, home: item })))
  if (back.length === 0) return { open, placed: NOTHING_HELD }
  const folders = new Map(open.map(item => [item.id, item]))
  const placed = new Map<string, string>()
  for (const { row, home } of back) {
    const base = folders.get(home.id) ?? { ...home, rows: [], working: 0, needs: 0, activityAt: Number.NaN }
    const rows = [...base.rows, row].sort((first, second) => compareActivity(first.activityAt, first.thread.id, second.activityAt, second.thread.id))
    const activityAt = Number.isFinite(row.activityAt) && (!Number.isFinite(base.activityAt) || row.activityAt > base.activityAt) ? row.activityAt : base.activityAt
    folders.set(home.id, { ...base, rows, activityAt })
    placed.set(row.thread.id, home.id)
  }
  return { open: [...folders.values()].sort(byActivity), placed }
}

/** The open part of the sidebar grouped by status (ADR-0201): what is working, then everything else open. */
export interface StatusGroups {
  /** Working now: a turn, compaction or background work running, on a provider Sotto can reach. */
  readonly working: readonly ThreadRow[]
  /** Recent: every other open thread, the ones standing in Needs you included, which point up to its card. */
  readonly recent: readonly ThreadRow[]
}

/**
 * The open folders' rows in the iPhone's groups and order (ADR-0201, from `FocusThreads` in SottoCore): Working now holds
 * rows working on a reachable provider, and Recent the rest; a thread out of reach says Disconnected in Recent rather than
 * Working in the group above, as the iPhone's does. Inside each, rows on a reachable provider come first, then the one
 * that last moved: its last message or the start of its running turn, whichever is later (`ThreadGroups.latest`), so a
 * reply streaming in does not reorder the group on every update. Needs you stays the card above the groups (Zach's pick, November 10, 2026), so its
 * threads keep their rows here, in Recent. Snoozed and Settled are not here: they keep their shelves. `pinned` keeps a
 * row in the group it was in, whatever its thread does meanwhile: a held gap's (ADR-0167), whose place must not move.
 */
export type StatusGroupName = keyof StatusGroups
export function groupByStatus(open: readonly ProjectFolder[], pinned?: ReadonlyMap<string, StatusGroupName>, wordOnly: ReadonlySet<string> = NO_WORD_ONLY): StatusGroups {
  // Each row's time read once, not on every comparison.
  const moved = new Map<ThreadRow, number>()
  const working: ThreadRow[] = []
  const recent: ThreadRow[] = []
  for (let i = 0; i < open.length; i++) {
    const folderRows = open[i]!.rows
    for (let j = 0; j < folderRows.length; j++) {
      const row = folderRows[j]!
      const { lastMessageAt, runningTurnStartedAt } = threadSummaryOf(row.thread)
      moved.set(row, maxFinite2(parse(lastMessageAt), parse(runningTurnStartedAt)))
      const group = pinned?.get(row.thread.id) ?? (row.state === 'working' && row.connected ? 'working' : 'recent')
      if (group === 'working') working.push(row)
      else recent.push(row)
    }
  }
  const order = (first: ThreadRow, second: ThreadRow): number =>
    titleMatchesFirst(wordOnly, first, second)
    || Number(second.connected) - Number(first.connected)
    || compareActivity(moved.get(first)!, first.thread.id, moved.get(second)!, second.thread.id)
  working.sort(order)
  recent.sort(order)
  return { working, recent }
}

/**
 * The Snoozed shelf's rows as one flat list, newest activity first, for the sidebar by status (ADR-0201, Zach's call of
 * November 10, 2026).
 */
export function snoozedShelfRows(folders: readonly ProjectFolder[], wordOnly: ReadonlySet<string> = NO_WORD_ONLY): ThreadRow[] {
  const rows: ThreadRow[] = []
  for (let i = 0; i < folders.length; i++) {
    const folderRows = folders[i]!.rows
    for (let j = 0; j < folderRows.length; j++) rows.push(folderRows[j]!)
  }
  return rows.sort((first, second) => titleMatchesFirst(wordOnly, first, second)
    || compareActivity(first.activityAt, first.thread.id, second.activityAt, second.thread.id))
}

/**
 * When a settled row's thread was settled, in ms: the latest time any of its settlements names, its own Settle, its
 * project's, an archive or its provider's. NaN for an open thread, or where none names a time. The rule is the one the
 * host orders an iPhone's Settled shelf by (`settledSince` in `src/host/heldBackSettled.ts`), so both list alike.
 */
export function settledAtOf(row: Pick<ThreadRow, 'thread' | 'project' | 'settledBy'>): number {
  if (row.settledBy === null) return Number.NaN
  const { thread } = row
  return maxFinite4(
    parse(thread.workspaceSettledAt),
    parse(row.project?.workspaceSettledAt),
    parse(thread.archivedAt),
    isThreadSettled(thread) ? parse(thread.settledAt) : Number.NaN,
  )
}

/** One row of the Settled shelf by status, with when it was settled, which orders it and is the time it shows. */
export interface SettledShelfRow {
  readonly row: ThreadRow
  /** When the thread was settled, in ms; NaN when no settlement names a time. */
  readonly settledAt: number
}

/** How many rows the Settled shelf by status shows when it opens, and how many each Show more adds, as the iPhone's does. */
export const SETTLED_SHELF_PAGE = 30

/**
 * The Settled shelf's rows as one list, newest settled first, for the sidebar by status (ADR-0201, Zach's call of
 * November 13, 2026): no project folders, and the thread put away last leads, as on the iPhone. Threads settled at the same
 * time, a project's or a thread's and the ones it delegated, keep the order of their last activity; one whose
 * settlement names no time comes last. A settled project with no thread has no row here.
 */
export function settledShelfRows(folders: readonly ProjectFolder[], wordOnly: ReadonlySet<string> = NO_WORD_ONLY): SettledShelfRow[] {
  const entries: SettledShelfRow[] = []
  for (let i = 0; i < folders.length; i++) {
    const folderRows = folders[i]!.rows
    for (let j = 0; j < folderRows.length; j++) {
      const row = folderRows[j]!
      entries.push({ row, settledAt: settledAtOf(row) })
    }
  }
  return entries.sort((first, second) =>
    titleMatchesFirst(wordOnly, first.row, second.row)
    || compareActivity(first.settledAt, '', second.settledAt, '')
    || compareActivity(first.row.activityAt, first.row.thread.id, second.row.activityAt, second.row.thread.id))
}

/**
 * Project folders for the sidebar. Open folders hold each unsettled project's open threads;
 * Settled holds whole settled projects plus individually settled threads under their own project.
 * A search keeps attention rows and projects whose name matches; without a search an open project
 * with no threads yet (or the selected project) still shows so a thread can be started there. With `delegation` (the Owl
 * answer for ADR-0081), a delegated thread has no row and no search finds it: it lives in the Tools › Agents of the thread
 * that delegated to it, whose row says when it waits on you. The Needs you queue is described from the same rows
 * before the search narrows them, so searching never changes it (ADR-0135).
 */
export function organizeWorkspace(state: { readonly host: { readonly threads: readonly AgentThread[]; readonly projects: readonly AgentProject[] } }, allRows: readonly ThreadRow[], query: string, activeProjectId: string | null = null, delegation = false, now: number = Date.now(), swarms = false, snoozes?: ReadonlyMap<string, number>, words?: ReadonlyMap<string, unknown>): WorkspaceOrganization {
  const tops = delegation ? delegationTops(state.host.threads, swarms) : undefined
  const { listed: rows, needsRows } = delegation ? withoutDelegated(allRows, tops!, now, swarms) : { listed: allRows, needsRows: allRows }
  const trimmed = query.trim()
  const needle = trimmed === '' ? '' : trimmed.toLocaleLowerCase()
  let matchingCount = rows.length
  let isListed: Set<ThreadRow> | undefined
  let wordOnly: ReadonlySet<string> = NO_WORD_ONLY
  if (needle !== '') {
    const found = listThreads(rows, query, words)
    matchingCount = found.matching.length
    isListed = new Set(found.listed)
    wordOnly = found.wordOnly
  }
  const projectMatches = (project: AgentProject): boolean => needle !== '' && `${project.title} ${project.path}`.toLocaleLowerCase().includes(needle)
  const projects = new Map<string, AgentProject>()
  for (let i = 0; i < state.host.projects.length; i++) {
    const project = state.host.projects[i]!
    projects.set(project.id, project)
  }
  const threadsByProject = new Map<string, ThreadRow[]>()
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    const held = threadsByProject.get(row.thread.projectId)
    if (held === undefined) threadsByProject.set(row.thread.projectId, [row]); else held.push(row)
  }
  const open: ProjectFolder[] = []
  const snoozed: ProjectFolder[] = []
  const settled: ProjectFolder[] = []
  const hasSnoozes = (snoozes?.size ?? 0) > 0
  const visitProject = (id: string, project: AgentProject | undefined): void => {
    const all = threadsByProject.get(id) ?? []
    const nameMatch = project !== undefined && projectMatches(project)
    const shown = isListed === undefined || nameMatch ? all : all.filter(row => isListed.has(row))
    if (isWorkspaceThreadSettled({ workspaceSettledAt: null }, project)) {
      if (shown.length || nameMatch || (needle === '' && all.length === 0)) settled.push(folder(id, project, shown, true, wordOnly))
      return
    }
    const openRows: ThreadRow[] = []
    const asleep: ThreadRow[] = []
    const settledRows: ThreadRow[] = []
    for (let i = 0; i < shown.length; i++) {
      const row = shown[i]!
      if (row.settledBy !== null) settledRows.push(row)
      else if (hasSnoozes && isSnoozed(row, snoozes, now)) asleep.push(row)
      else openRows.push(row)
    }
    const emptyOpen = needle === '' && (all.length === 0 || id === activeProjectId) && openRows.length === 0
    if (openRows.length || emptyOpen || (nameMatch && !settledRows.length && !asleep.length)) open.push(folder(id, project, openRows, false, wordOnly))
    if (asleep.length) snoozed.push(folder(id, project, asleep, false, wordOnly))
    if (settledRows.length) settled.push(folder(id, project, settledRows, false, wordOnly))
  }
  for (const [id, project] of projects) visitProject(id, project)
  for (const id of threadsByProject.keys()) if (!projects.has(id)) visitProject(id, undefined)
  open.sort(byActivity)
  settled.sort(byActivity)
  if (hasSnoozes) snoozed.sort(byActivity)
  return { open, ...hasSnoozes ? { snoozed } : {}, settled, needsYou: describeNeedsYou(needsRows, now), matching: matchingCount, ...(tops ? { listedAs: tops } : {}), ...(wordOnly.size ? { wordOnly } : {}) }
}
