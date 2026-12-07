import { posix, win32 } from 'node:path'
import { isVisualMessage, type AgentHostSnapshot, type AgentMessage, type AgentThread, type AgentThreadSummary } from '../../shared/agents'
import type { AgentActivity } from '../../shared/agentActivity'
import type { WatcherOwnChange } from '../../shared/watcherChanges'
import { OVERSEER_REASON_PREFIX } from '../../shared/dynamicThreads'
import { advanceCodeFence, isWatcherSilentReply, mayContainWatcherLeakedTurn, stripWatcherLeakedTurn, type CodeFenceState } from '../../shared/watcherRoom'
import { watcherWakeUpShown } from './watcherNews'

const REASON_PREFIX = 'Watcher change reason:'
/** Whether a Watcher message is a text-only silent no-op reply (`NO_REPLY`) that should be hidden from display. */
const isSilentWatcherReply = (message: AgentMessage): boolean =>
  message.role === 'assistant' && !isVisualMessage(message) && !message.attachments?.length && !message.watcherOwnChange && isWatcherSilentReply(message.text)
/** The line a reply gives its reason on: Watcher's, or a Dynamic thread's overseer's (ADR-0191). */
const reasonPrefixOf = (thread: Pick<AgentThread, 'dynamic'>): string => thread.dynamic === true ? OVERSEER_REASON_PREFIX : REASON_PREFIX
const REASON_MAX = 2_000

/**
 * The one reason line Sotto reads from a reply, and where it sits among the reply's lines. A line that starts with the
 * exact words is that line even when it misses the space after the colon or runs long: its reason is trimmed, and cut
 * to 2,000 characters with an ellipsis, rather than dropped. An empty one gives no reason. Two such lines give none.
 */
function reasonLine(lines: readonly string[], prefix: string): { index: number; reason: string | null } | null {
  const found: number[] = []
  let fence: CodeFenceState | undefined
  for (const [index, line] of lines.entries()) {
    const nextFence = advanceCodeFence(line, fence)
    fence = nextFence.fence
    if (nextFence.toggled) continue
    if (!fence && line.startsWith(prefix)) found.push(index)
  }
  if (found.length !== 1) return null
  const reason = lines[found[0]!]!.slice(prefix.length).trim()
  return { index: found[0]!, reason: !reason ? null : reason.length <= REASON_MAX ? reason : `${reason.slice(0, REASON_MAX - 1).trimEnd()}…` }
}

/** A defined reply line, never an interpretation of narration or tool output. */
function changeReason(text: string, prefix: string): string | null {
  return reasonLine(text.split(/\r\n|\n|\r/u), prefix)?.reason ?? null
}

/**
 * Result of cleaning a Watcher assistant reply for display or handover: its shown text and whether it is a suppressed
 * silent/leaked-only turn that handovers should omit.
 */
export function watcherReplyDisplay(
  message: AgentMessage,
  prefix: string = REASON_PREFIX,
  stripWatcherArtifacts = true,
): { readonly text: string; readonly hidden: boolean } {
  if (stripWatcherArtifacts && isSilentWatcherReply(message)) return { text: '', hidden: true }
  const stripped = stripWatcherArtifacts && message.role === 'assistant' && !isVisualMessage(message)
    ? stripWatcherLeakedTurn(message.text) : message.text
  const leakedOnly = stripWatcherArtifacts && message.role === 'assistant' && !isVisualMessage(message)
    && message.text !== '' && stripped === ''
  // Preserve marked own-change rows (CONTEXT.md): an own-change line must never vanish because cleanup emptied text.
  const baseText = leakedOnly && message.watcherOwnChange ? message.text : stripped
  const hidden = leakedOnly && !message.attachments?.length && !message.watcherOwnChange
  const mark = message.role === 'assistant' && message.watcherOwnChange?.replyMessageId === message.id ? message.watcherOwnChange : undefined
  if (!mark || !baseText.includes(prefix)) return { text: baseText, hidden }
  // Even entries are lines, odd entries the break after each, so the reply's own line endings survive.
  const parts = baseText.split(/(\r\n|\n|\r)/u)
  const lines = parts.filter((_, index) => index % 2 === 0), breaks = parts.filter((_, index) => index % 2 === 1)
  const found = reasonLine(lines, prefix)
  if (!found || found.reason !== mark.reason) return { text: baseText, hidden }
  const blank = (index: number): boolean => lines[index]!.trim() === ''
  let start = found.index, end = found.index + 1
  if (start > 0 && blank(start - 1) && (end === lines.length || blank(end))) start--
  // Leading the reply, the line takes the blank line after it too, so the reply does not open on an empty line.
  else if (start === 0 && end < lines.length && blank(end)) end++
  const before = lines.slice(0, start).flatMap((line, index) => index < start - 1 ? [line, breaks[index]!] : [line])
  const after = lines.slice(end).flatMap((line, index) => end + index < lines.length - 1 ? [line, breaks[end + index]!] : [line])
  const shown = [...before, ...(start > 0 && end < lines.length ? [breaks[start - 1]!] : []), ...after].join('')
  return { text: shown.trim() ? shown : baseText, hidden }
}

/**
 * A Watcher reply as Sotto shows it: without silent `NO_REPLY` turns (or leaked simulated turns), and without the
 * reason line its own-change line already shows. Only that exact line comes off, with one blank line beside it when it
 * stood in a paragraph of its own; every other character, line break and fenced example stays. A reply with no
 * own-change reason, or nothing else in it, is shown as it was written.
 */
export function watcherReplyAsShown(message: AgentMessage, prefix: string = REASON_PREFIX, stripWatcherArtifacts = true): string {
  return watcherReplyDisplay(message, prefix, stripWatcherArtifacts).text
}

interface ShownReplyCacheEntry {
  readonly text: string
  readonly reason: string | null | undefined
  readonly hasAttachments: boolean
  readonly hasOwnChange: boolean
  readonly prefix: string
  readonly stripWatcherArtifacts: boolean
  readonly shown: AgentMessage
}
const shownReplies = new WeakMap<AgentMessage, ShownReplyCacheEntry>()
const isWatcherConversation = (thread: AgentThread): boolean => thread.kind === 'watcher' || thread.kind === 'watcher-history'
/** Cached per-window reply cleanup check, tracking tail mutation so in-place streaming updates never read stale `false`. */
interface WindowCleanupCacheEntry {
  readonly prefix: string
  readonly isWatcher: boolean
  readonly length: number
  readonly last: AgentMessage | undefined
  readonly lastText: string | undefined
  readonly lastReason: string | null | undefined
  readonly frozen: boolean
  readonly needsCleanup: boolean
}
const windowCleanupCache = new WeakMap<readonly AgentMessage[], WindowCleanupCacheEntry>()
const carriesReason = (message: AgentMessage, prefix: string): boolean => Boolean(message.role === 'assistant' && message.watcherOwnChange
  && message.text.includes(prefix))

function shownReply(message: AgentMessage, prefix: string, stripWatcherArtifacts: boolean): AgentMessage {
  if (message.role !== 'assistant' || isVisualMessage(message)) return message
  const reason = message.watcherOwnChange?.reason
  const hasAttachments = Boolean(message.attachments?.length)
  const hasOwnChange = Boolean(message.watcherOwnChange)
  const cached = shownReplies.get(message)
  if (cached && cached.text === message.text && cached.reason === reason
    && cached.hasAttachments === hasAttachments && cached.hasOwnChange === hasOwnChange
    && cached.prefix === prefix && cached.stripWatcherArtifacts === stripWatcherArtifacts) {
    return cached.shown
  }
  let shown = message
  if (carriesReason(message, prefix) || (stripWatcherArtifacts && (isSilentWatcherReply(message) || mayContainWatcherLeakedTurn(message.text)))) {
    const text = watcherReplyAsShown(message, prefix, stripWatcherArtifacts)
    if (text !== message.text) shown = { ...message, text }
  }
  shownReplies.set(message, { text: message.text, reason, hasAttachments, hasOwnChange, prefix, stripWatcherArtifacts, shown })
  return shown
}

function windowNeedsReplyCleanup(messages: readonly AgentMessage[], prefix: string, isWatcher: boolean): boolean {
  const length = messages.length
  const last = length > 0 ? messages[length - 1] : undefined
  const lastText = last?.text
  const lastReason = last?.watcherOwnChange?.reason
  const kept = windowCleanupCache.get(messages)
  if (kept && kept.prefix === prefix && kept.isWatcher === isWatcher && kept.length === length
    && (kept.frozen || (kept.last === last && kept.lastText === lastText && kept.lastReason === lastReason))) {
    return kept.needsCleanup
  }
  let needsCleanup = false
  for (let i = 0; i < length; i++) {
    const message = messages[i]!
    if (shownReply(message, prefix, isWatcher) !== message) { needsCleanup = true; break }
  }
  const frozen = Object.isFrozen(messages) && (length === 0 || Object.isFrozen(last))
  windowCleanupCache.set(messages, { prefix, isWatcher, length, last, lastText, lastReason, frozen, needsCleanup })
  return needsCleanup
}

/**
 * A Watcher thread row's summary as shown: removes Sotto's wake-up news from `lastUser`, drops silent `NO_REPLY`
 * (including leaked continuation bleed) from `lastAssistant`, and strips leaked simulated-turn tails while preserving
 * `attachments` and `watcherOwnChange` guards when the corresponding message is held.
 */
export function watcherSummaryAsShown(
  summary: AgentThreadSummary,
  wakeUpMessageIds?: readonly string[],
  messages?: readonly AgentMessage[],
): AgentThreadSummary {
  const last = summary.lastUser
  const lastAssistant = summary.lastAssistant
  const isWakeUp = last !== undefined && Boolean(wakeUpMessageIds?.includes(last.id))
  const userShown = isWakeUp ? watcherWakeUpShown({ ...last, role: 'user', wakeUp: true }) : undefined
  const userChanged = isWakeUp && userShown?.text !== last.text
  let assistantSilent = false
  let assistantCleaned: string | undefined
  if (lastAssistant !== undefined) {
    let held: AgentMessage | undefined
    if (messages) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]!.id === lastAssistant.id) { held = messages[i]; break }
      }
    }
    const guarded = Boolean(held?.attachments?.length || held?.watcherOwnChange)
    if (!guarded && isWatcherSilentReply(lastAssistant.text)) {
      assistantSilent = true
    } else {
      const stripped = stripWatcherLeakedTurn(lastAssistant.text)
      if (stripped === '' && lastAssistant.text !== '' && !guarded) assistantSilent = true
      else if (stripped !== '' && stripped !== lastAssistant.text) assistantCleaned = stripped
    }
  }
  const assistantChanged = assistantSilent || (lastAssistant !== undefined && assistantCleaned !== undefined && assistantCleaned !== lastAssistant.text)
  if (!userChanged && !assistantChanged) return summary
  const rest = { ...summary }
  if (userChanged) {
    delete rest.lastUser
    if (userShown) rest.lastUser = { ...last, text: userShown.text }
  }
  if (assistantChanged) {
    delete rest.lastAssistant
    if (!assistantSilent && assistantCleaned && lastAssistant !== undefined) rest.lastAssistant = { ...lastAssistant, text: assistantCleaned }
  }
  return rest
}

/**
 * Every user-facing copy of a Watcher conversation (its pane, Copy, the thread detail, the phone) comes from the
 * coordinator's snapshot, so the reason line its own-change line shows, silent `NO_REPLY` acks, and leaked simulated
 * turns come off there, from Watcher's own replies only. Taking it off again is a no-op, and the mark keeps the reason,
 * so the own-change line is unchanged.
 */
export function watcherRepliesAsShown(snapshot: AgentHostSnapshot, dynamicThreads = false): AgentHostSnapshot {
  // A Dynamic thread's reason line too where that feature is on (ADR-0191); silent `NO_REPLY` suppression and leaked-turn stripping are Watcher-only.
  const carrying = (thread: AgentThread): boolean => (isWatcherConversation(thread) || dynamicThreads && thread.dynamic === true)
    && windowNeedsReplyCleanup(thread.messages, reasonPrefixOf(thread), isWatcherConversation(thread))
  if (!snapshot.threads.some(carrying)) return snapshot
  return { ...snapshot, threads: snapshot.threads.map(thread => {
    if (!carrying(thread)) return thread
    const prefix = reasonPrefixOf(thread), isWatcher = isWatcherConversation(thread)
    return { ...thread, messages: thread.messages.map(message => shownReply(message, prefix, isWatcher)) }
  }) }
}

/** Compare equivalent provider paths without changing the spelling the provider reported. */
function filePath(path: string, cwd: string | undefined): { identity: string; path: string } | undefined {
  if (!path.trim() || path.length > 4_096 || path.endsWith('/') || path.endsWith('\\')
    || [...path].some(character => character.charCodeAt(0) < 32)) return undefined
  const windows = win32.isAbsolute(path) && !posix.isAbsolute(path) || cwd !== undefined && win32.isAbsolute(cwd) && !posix.isAbsolute(cwd)
  const paths = windows ? win32 : posix
  const normalized = paths.normalize(path.replaceAll('\\', '/'))
  if (normalized === '.' || normalized === '..') return undefined
  const absolute = cwd && paths.isAbsolute(cwd) ? paths.resolve(cwd, normalized) : normalized
  if (absolute.length > 4_096) return undefined
  return { identity: windows ? absolute.toLowerCase() : absolute, path: absolute }
}

/** Retain only successful provider edits, bound to an exact recorded user-message turn anchor. */
function observedChanges(thread: AgentThread) {
  const messages = thread.messages.filter(message => !isVisualMessage(message))
  const indexes = new Map(messages.map((message, index) => [message.id, index]))
  const userAt = new Map<string, number>()
  let user: number | undefined
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user') user = index
    if (user !== undefined) userAt.set(message.id, user)
  }
  const activities = thread.activities ?? []
  const turns = new Map<string, number>()
  const ambiguous = new Set<string>()
  const anchorTurn = (turnId: string, index: number): void => {
    if (turns.has(turnId) && turns.get(turnId) !== index) ambiguous.add(turnId)
    else turns.set(turnId, index)
  }
  const files = new Map<string, Map<string, string>>()
  const addFile = (turnId: string, path: string, cwd?: string): void => {
    const file = filePath(path, cwd)
    if (!file) return
    const changed = files.get(turnId) ?? new Map<string, string>()
    if (!changed.has(file.identity)) changed.set(file.identity, file.path)
    files.set(turnId, changed)
  }
  for (const [index, message] of messages.entries()) if (message.role === 'user') {
    for (const observed of message.watcherObservedChanges ?? []) {
      anchorTurn(observed.turnId, index)
      for (const path of observed.files) addFile(observed.turnId, path)
    }
  }
  // Claude and Grok use the recorded user-message ID. Codex's turn record names its user anchor.
  for (const activity of activities) {
    const direct = indexes.get(activity.turnId)
    if (direct !== undefined && messages[direct]?.role === 'user') anchorTurn(activity.turnId, direct)
    else if (activity.kind === 'turn' && activity.afterMessageId) {
      const anchor = indexes.get(activity.afterMessageId)
      if (anchor !== undefined && messages[anchor]?.role === 'user') anchorTurn(activity.turnId, anchor)
    }
  }
  for (const activity of activities) {
    if (!successfulChange(activity) || ambiguous.has(activity.turnId)) continue
    let anchor = turns.get(activity.turnId)
    if (anchor === undefined && activity.afterMessageId) anchor = userAt.get(activity.afterMessageId)
    if (anchor === undefined) continue
    // Without the explicit turn record, contradictory anchors cannot prove whose reply this belongs to.
    if (!turns.has(activity.turnId)) {
      const anchors = new Set(activities.filter(item => item.turnId === activity.turnId && item.afterMessageId)
        .flatMap(item => { const index = userAt.get(item.afterMessageId!); return index === undefined ? [] : [index] }))
      if (anchors.size !== 1) continue
      turns.set(activity.turnId, anchor)
    }
    for (const change of activity.changes ?? []) {
      addFile(activity.turnId, change.path, activity.cwd ?? thread.workingDirectory)
    }
  }
  for (const turnId of ambiguous) { turns.delete(turnId); files.delete(turnId) }
  return { messages, activities, turns, files }
}

/**
 * Provider file-change records are attributed by their explicit turn and message anchors. Shared-checkout
 * Git totals and prose never establish a change. History-owned observations survive activity eviction.
 */
export function watcherOwnChanges(thread: AgentThread | undefined): WatcherOwnChange[] {
  if (!thread) return []
  const { messages, activities, turns, files } = observedChanges(thread)
  const marks = new Map<string, WatcherOwnChange>()
  // History-owned user anchors remain boundaries after their lifecycle activity has been evicted.
  const boundaryTurnIds = new Set(activities.filter(activity => activity.kind === 'turn').map(activity => activity.turnId))
  for (const message of messages) if (message.role === 'user') {
    for (const observed of message.watcherObservedChanges ?? []) boundaryTurnIds.add(observed.turnId)
  }
  for (const message of messages) if (message.role === 'assistant' && message.watcherOwnChange?.replyMessageId === message.id) {
    marks.set(message.id, message.watcherOwnChange)
  }
  for (const [turnId, changed] of files) {
    const current = thread.lastTurn
    if (activities.some(activity => activity.kind === 'turn' && activity.turnId === turnId && activity.status === 'running')
      || current?.status === 'running' && (current.id === turnId || current.messageId === turnId)) continue
    const anchor = turns.get(turnId)!
    const currentTerminal = current !== undefined && current.status !== 'running'
      && (current.id === turnId || current.messageId === turnId)
    const laterTurnAnchors = new Set([...boundaryTurnIds].filter(boundaryTurnId => boundaryTurnId !== turnId)
      .flatMap(boundaryTurnId => { const index = turns.get(boundaryTurnId); return index !== undefined && index > anchor ? [index] : [] }))
    let reply: typeof messages[number] | undefined
    for (let index = anchor + 1; index < messages.length; index++) {
      // A steer adds a user message inside the provider's current turn. Only the provider's explicit
      // terminal identity permits crossing it; a different recorded turn is still a hard boundary.
      if (messages[index]!.role === 'user' && (!currentTerminal || laterTurnAnchors.has(index))) break
      if (messages[index]!.role === 'assistant') reply = messages[index]
    }
    if (!reply) continue
    // A retained mark can know files whose activity has since left the bounded window.
    const previous = marks.get(reply.id)
    if (previous?.turnId === turnId) for (const path of previous.files) {
      const file = filePath(path, thread.workingDirectory)
      if (file !== undefined && !changed.has(file.identity)) changed.set(file.identity, file.path)
    }
    const paths = [...changed.values()]
    // A reply shown without its reason line still has the reason its mark read from the line.
    marks.set(reply.id, { replyMessageId: reply.id, turnId, files: paths, fileCount: paths.length,
      reason: changeReason(isWatcherConversation(thread) ? stripWatcherLeakedTurn(reply.text) : reply.text, reasonPrefixOf(thread))
        ?? (previous?.turnId === turnId ? previous.reason : null), source: 'provider-file-change' })
  }
  return messages.flatMap(message => { const mark = marks.get(message.id); return mark ? [mark] : [] })
}

/** Attach marks to history-owned assistant messages; the caller records changed messages through its history path. */
export function annotateWatcherOwnChanges(thread: AgentThread): AgentMessage[] {
  const { messages, turns, files } = observedChanges(thread)
  const pending = new Map<string, NonNullable<AgentMessage['watcherObservedChanges']>>()
  for (const [turnId, paths] of files) {
    const anchor = messages[turns.get(turnId)!]
    if (!anchor || anchor.role !== 'user') continue
    const observations = pending.get(anchor.id) ?? []
    observations.push({ turnId, files: [...paths.values()] })
    pending.set(anchor.id, observations)
  }
  const staged = thread.messages.map(message => {
    const observations = pending.get(message.id)
    return observations && JSON.stringify(observations) !== JSON.stringify(message.watcherObservedChanges)
      ? { ...message, watcherObservedChanges: observations } : message
  })
  const marks = new Map(watcherOwnChanges({ ...thread, messages: staged }).map(mark => [mark.replyMessageId, mark]))
  return staged.map(message => {
    const mark = marks.get(message.id)
    return mark && JSON.stringify(mark) !== JSON.stringify(message.watcherOwnChange) ? { ...message, watcherOwnChange: mark } : message
  })
}

function successfulChange(activity: AgentActivity): boolean {
  return activity.kind === 'file-change' && activity.status === 'completed' && !activity.error
    && (activity.exitCode === undefined || activity.exitCode === 0)
}
