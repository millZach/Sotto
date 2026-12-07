import { posix, win32 } from 'node:path'
import { isVisualMessage, type AgentHostSnapshot, type AgentMessage, type AgentThread, type AgentThreadSummary } from '../../shared/agents'
import type { AgentActivity } from '../../shared/agentActivity'
import type { WatcherOwnChange } from '../../shared/watcherChanges'
import { OVERSEER_REASON_PREFIX } from '../../shared/dynamicThreads'
import { isWatcherSilentReply, mayContainWatcherLeakedTurn, stripWatcherLeakedTurn, WATCHER_SILENT_REPLY } from '../../shared/watcherRoom'
import { watcherWakeUpShown } from './watcherNews'

const REASON_PREFIX = 'Watcher change reason:'
/** Whether a Watcher message is a text-only silent no-op reply (`NO_REPLY`) that should be hidden from display. */
const isSilentWatcherReply = (message: AgentMessage, streaming = false): boolean =>
  message.role === 'assistant' && !isVisualMessage(message) && !message.attachments?.length && !message.watcherOwnChange
  && isWatcherSilentReply(message.text, streaming ? { streaming: true } : undefined)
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
  let fence: { character: string; length: number } | undefined
  for (const [index, line] of lines.entries()) {
    const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1]
    if (marker) {
      if (!fence) fence = { character: marker[0]!, length: marker.length }
      else if (marker[0] === fence.character && marker.length >= fence.length) fence = undefined
      continue
    }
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
  streaming = false,
): { readonly text: string; readonly hidden: boolean } {
  if (stripWatcherArtifacts && isSilentWatcherReply(message, streaming)) return { text: '', hidden: true }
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
export function watcherReplyAsShown(message: AgentMessage, prefix: string = REASON_PREFIX, stripWatcherArtifacts = true, streaming = false): string {
  return watcherReplyDisplay(message, prefix, stripWatcherArtifacts, streaming).text
}

interface ShownReplyCacheEntry {
  readonly text: string
  readonly ownChange: AgentMessage['watcherOwnChange']
  readonly reason: string | null | undefined
  readonly attachments: AgentMessage['attachments']
  readonly attachmentItems: readonly unknown[] | undefined
  readonly prefix: string
  readonly stripWatcherArtifacts: boolean
  readonly streaming: boolean
  readonly shown: AgentMessage
}
const shownReplies = new WeakMap<AgentMessage, ShownReplyCacheEntry>()
/**
 * Per-Watcher-thread latest assistant guard knowledge (IDs and boolean only, never text, ADR-0073): remembers whether
 * a thread's newest non-visual assistant message carried `attachments` or `watcherOwnChange` so `unloadWindow` clearing
 * `messages` and cold restarts reading summaries from `ThreadStore` keep the exact guard.
 */
const summaryGuardByThread = new Map<string, { readonly id: string; readonly guarded: boolean; readonly preCleaned: boolean }>()

/** Records a Watcher thread's summary guard (and whether full-text leak cleanup already ran before excerpt truncation). */
export function rememberWatcherSummaryGuard(threadId: string, assistant: AgentMessage | undefined, preCleaned = false): void {
  if (assistant === undefined) { summaryGuardByThread.delete(threadId); return }
  const prev = summaryGuardByThread.get(threadId)
  summaryGuardByThread.set(threadId, {
    id: assistant.id,
    guarded: Boolean(assistant.attachments?.length || assistant.watcherOwnChange),
    preCleaned: preCleaned || (prev?.id === assistant.id && prev.preCleaned),
  })
}

const isWatcherConversation = (thread: AgentThread): boolean => thread.kind === 'watcher' || thread.kind === 'watcher-history'
const isAssistantTextMessage = (message: AgentMessage | undefined): message is AgentMessage =>
  message !== undefined && message.role === 'assistant' && !isVisualMessage(message)

/** Cached window projection: 0 reads for frozen unchanged arrays, O(1) incremental updates for mutable tail/steer edits. */
interface TailFingerprint {
  readonly ref: AgentMessage | undefined
  readonly text: string | undefined
  readonly ownChange: AgentMessage['watcherOwnChange']
  readonly reason: string | null | undefined
  readonly providerError: AgentMessage['providerError']
  readonly attachments: AgentMessage['attachments']
  readonly attachmentItems: readonly unknown[] | undefined
}
/** Maximum recent earlier dirty slots tracked per mutable window so late attachment edits stay O(1). */
const MAX_TRACKED_DIRTY_SLOTS = 4

interface TrackedDirtySlot {
  readonly index: number
  readonly fp: TailFingerprint
}

interface WindowProjectionCacheEntry {
  readonly prefix: string
  readonly isWatcher: boolean
  readonly running: boolean
  readonly frozen: boolean
  readonly length: number
  readonly lastAssistantIndex: number
  readonly tail1: TailFingerprint
  readonly tail2: TailFingerprint
  readonly lastAssistant: TailFingerprint
  readonly dirtySlots: readonly TrackedDirtySlot[]
  readonly dirtyCount: number
  readonly projected: readonly AgentMessage[]
}
const windowProjectionCache = new WeakMap<readonly AgentMessage[], WindowProjectionCacheEntry>()
const carriesReason = (message: AgentMessage, prefix: string): boolean => Boolean(message.role === 'assistant' && message.watcherOwnChange
  && message.text.includes(prefix))

function fingerprintOf(message: AgentMessage | undefined): TailFingerprint {
  return {
    ref: message,
    text: message?.text,
    ownChange: message?.watcherOwnChange,
    reason: message?.watcherOwnChange?.reason,
    providerError: message?.providerError,
    attachments: message?.attachments,
    attachmentItems: message?.attachments === undefined ? undefined : message.attachments.slice(),
  }
}

function sameFingerprint(cached: TailFingerprint, message: AgentMessage | undefined): boolean {
  if (cached.ref !== message) return false
  if (message === undefined) return true
  return cached.text === message.text && cached.ownChange === message.watcherOwnChange
    && cached.reason === message.watcherOwnChange?.reason
    && cached.providerError === message.providerError
    && sameAttachmentRefs(cached, message.attachments)
}

function sameAttachmentRefs(cached: { readonly attachments: AgentMessage['attachments']; readonly attachmentItems: readonly unknown[] | undefined }, attachments: AgentMessage['attachments']): boolean {
  if (cached.attachments !== attachments) return false
  if (attachments === undefined) return true
  const items = cached.attachmentItems
  if (items === undefined || items.length !== attachments.length) return false
  for (let i = 0; i < items.length; i++) if (items[i] !== attachments[i]) return false
  return true
}

function sameMessageMetadata(left: AgentMessage, right: AgentMessage): boolean {
  return left.id === right.id && left.role === right.role && left.createdAt === right.createdAt
    && left.commandId === right.commandId && left.turnMessageId === right.turnMessageId
    && left.watcherOwnChange === right.watcherOwnChange && left.watcherObservedChanges === right.watcherObservedChanges
    && left.visual === right.visual && left.wakeUp === right.wakeUp && left.providerError === right.providerError
    && left.hiddenWakeUp === right.hiddenWakeUp && left.watcherAsks === right.watcherAsks
    && left.handover === right.handover && left.attachments === right.attachments
}

function shownReply(message: AgentMessage, prefix: string, stripWatcherArtifacts: boolean, streaming: boolean): AgentMessage {
  if (message.role !== 'assistant' || isVisualMessage(message)) return message
  const ownChange = message.watcherOwnChange
  const reason = ownChange?.reason
  const attachments = message.attachments
  const cached = shownReplies.get(message)
  if (cached && cached.text === message.text && cached.ownChange === ownChange && cached.reason === reason
    && sameAttachmentRefs(cached, attachments) && sameMessageMetadata(cached.shown, message)
    && cached.prefix === prefix && cached.stripWatcherArtifacts === stripWatcherArtifacts && cached.streaming === streaming) {
    return cached.shown
  }
  let shown = message
  if (carriesReason(message, prefix) || (stripWatcherArtifacts && (isSilentWatcherReply(message, streaming) || mayContainWatcherLeakedTurn(message.text)))) {
    const text = watcherReplyAsShown(message, prefix, stripWatcherArtifacts, streaming)
    if (text !== message.text) {
      if (cached && cached.shown !== message && cached.shown.text === text
        && cached.ownChange === ownChange && cached.reason === reason
        && sameAttachmentRefs(cached, attachments) && sameMessageMetadata(cached.shown, message)) {
        shown = cached.shown
      } else {
        shown = { ...message, text }
      }
    }
  }
  const attachmentItems = attachments === undefined ? undefined : attachments.slice()
  shownReplies.set(message, { text: message.text, ownChange, reason, attachments, attachmentItems, prefix, stripWatcherArtifacts, streaming, shown })
  return shown
}

function sameShownClone(left: AgentMessage, right: AgentMessage): boolean {
  return left.text === right.text && sameMessageMetadata(left, right)
}

/**
 * Single-pass projection for one thread's messages: 0 element reads for frozen unchanged arrays, O(1) incremental
 * updates for unchanged or mutated tail/active-assistant/recent-dirty windows (including behind user steers, late
 * attachment additions to suppressed replies, and single appends), and 1 read per element on a brand-new window.
 */
function projectThreadMessages(threadId: string, messages: readonly AgentMessage[], prefix: string, isWatcher: boolean, running: boolean): readonly AgentMessage[] {
  const len = messages.length
  if (len === 0) return messages
  const isFrozen = Object.isFrozen(messages)
  const kept = windowProjectionCache.get(messages)
  if (kept && kept.prefix === prefix && kept.isWatcher === isWatcher) {
    if (kept.frozen && isFrozen && kept.running === running) return kept.projected
    if (kept.length === len) {
      const tailIndex = len - 1
      const tail = messages[tailIndex]!
      const prev = len > 1 ? messages[len - 2] : undefined
      const lastAsstIndex = kept.lastAssistantIndex
      const trackLastAsst = lastAsstIndex >= 0 && lastAsstIndex < len - 2
      const lastAsst = trackLastAsst ? messages[lastAsstIndex] : undefined
      const tailSame = sameFingerprint(kept.tail1, tail)
      const prevSame = sameFingerprint(kept.tail2, prev)
      const lastAsstSame = !trackLastAsst || sameFingerprint(kept.lastAssistant, lastAsst)
      let dirtyAllSame = true
      const dirtyChanged: { readonly index: number; readonly message: AgentMessage; readonly prevRef: AgentMessage | undefined }[] = []
      for (const slot of kept.dirtySlots) {
        if (slot.index >= len - 2 || slot.index === lastAsstIndex) continue
        const msg = messages[slot.index]
        if (!sameFingerprint(slot.fp, msg)) {
          dirtyAllSame = false
          if (msg !== undefined) dirtyChanged.push({ index: slot.index, message: msg, prevRef: slot.fp.ref })
        }
      }
      if (tailSame && prevSame && lastAsstSame && dirtyAllSame && kept.running === running) return kept.projected
      const roleChanged = isAssistantTextMessage(kept.tail1.ref) !== isAssistantTextMessage(tail)
        || isAssistantTextMessage(kept.tail2.ref) !== isAssistantTextMessage(prev)
        || (trackLastAsst && isAssistantTextMessage(kept.lastAssistant.ref) !== isAssistantTextMessage(lastAsst))
      if (!roleChanged) {
        const tailStreaming = running && isWatcher && isAssistantTextMessage(tail)
        let dirtyCount = kept.dirtyCount
        const dirtyMap = new Map<number, TailFingerprint>(kept.dirtySlots.map(s => [s.index, s.fp]))
        const updates: { readonly index: number; readonly next: AgentMessage }[] = []
        const planSlot = (index: number, message: AgentMessage, prevRef: AgentMessage | undefined, streaming: boolean): void => {
          let next = shownReply(message, prefix, isWatcher, streaming)
          const prevSlot = kept.projected === messages ? message : kept.projected[index]!
          const wasDirty = kept.projected !== messages && prevSlot !== prevRef
          const isDirty = next !== message
          if (isDirty && wasDirty && sameShownClone(prevSlot, next)) next = prevSlot
          if (wasDirty !== isDirty) dirtyCount += isDirty ? 1 : -1
          if (isDirty) dirtyMap.set(index, fingerprintOf(message))
          else dirtyMap.delete(index)
          updates.push({ index, next })
        }
        if (!tailSame || kept.running !== running) planSlot(tailIndex, tail, kept.tail1.ref, tailStreaming)
        if (prev !== undefined && !prevSame) planSlot(len - 2, prev, kept.tail2.ref, false)
        if (lastAsst !== undefined && !lastAsstSame) planSlot(lastAsstIndex, lastAsst, kept.lastAssistant.ref, false)
        for (const item of dirtyChanged) planSlot(item.index, item.message, item.prevRef, false)
        let result: readonly AgentMessage[]
        if (dirtyCount === 0) {
          result = messages
        } else {
          let out: AgentMessage[] | undefined
          for (const { index, next } of updates) {
            if (kept.projected === messages || next !== kept.projected[index]) {
              out ??= kept.projected === messages ? messages.slice() : kept.projected.slice()
              out[index] = next
            }
          }
          result = out ?? kept.projected
        }
        const effectiveLastAsst = lastAsstIndex === tailIndex ? tail : lastAsstIndex === len - 2 ? prev : lastAsst
        if (isWatcher && effectiveLastAsst !== undefined) rememberWatcherSummaryGuard(threadId, effectiveLastAsst)
        const nextDirtySlots = [...dirtyMap.entries()]
          .sort((a, b) => b[0] - a[0])
          .slice(0, MAX_TRACKED_DIRTY_SLOTS)
          .map(([index, fp]) => ({ index, fp }))
        windowProjectionCache.set(messages, {
          prefix, isWatcher, running, frozen: false, length: len, lastAssistantIndex: lastAsstIndex,
          tail1: fingerprintOf(tail), tail2: fingerprintOf(prev), lastAssistant: fingerprintOf(effectiveLastAsst),
          dirtySlots: nextDirtySlots, dirtyCount, projected: result,
        })
        return result
      }
    } else if (kept.length === len - 1 && len >= 2) {
      const tailIndex = len - 1
      const tail = messages[tailIndex]!
      const prev = messages[len - 2]!
      const prevSame = sameFingerprint(kept.tail1, prev)
      const lastAsstIndex = kept.lastAssistantIndex
      const trackLastAsst = lastAsstIndex >= 0 && lastAsstIndex < len - 2
      const lastAsst = trackLastAsst ? messages[lastAsstIndex] : undefined
      const lastAsstSame = !trackLastAsst || sameFingerprint(kept.lastAssistant, lastAsst)
      const dirtyChanged: { readonly index: number; readonly message: AgentMessage; readonly prevRef: AgentMessage | undefined }[] = []
      for (const slot of kept.dirtySlots) {
        if (slot.index >= len - 2 || slot.index === lastAsstIndex) continue
        const msg = messages[slot.index]
        if (!sameFingerprint(slot.fp, msg) && msg !== undefined) {
          dirtyChanged.push({ index: slot.index, message: msg, prevRef: slot.fp.ref })
        }
      }
      const roleChanged = isAssistantTextMessage(kept.tail1.ref) !== isAssistantTextMessage(prev)
        || (trackLastAsst && isAssistantTextMessage(kept.lastAssistant.ref) !== isAssistantTextMessage(lastAsst))
      if (!roleChanged) {
        const tailStreaming = running && isWatcher && isAssistantTextMessage(tail)
        let dirtyCount = kept.dirtyCount
        const dirtyMap = new Map<number, TailFingerprint>(kept.dirtySlots.map(s => [s.index, s.fp]))
        const prevUpdates: { readonly index: number; readonly next: AgentMessage }[] = []
        const planExisting = (index: number, message: AgentMessage, prevRef: AgentMessage | undefined): void => {
          let next = shownReply(message, prefix, isWatcher, false)
          const prevSlot = kept.projected === messages ? message : kept.projected[index]!
          const wasDirty = kept.projected !== messages && prevSlot !== prevRef
          const isDirty = next !== message
          if (isDirty && wasDirty && sameShownClone(prevSlot, next)) next = prevSlot
          if (wasDirty !== isDirty) dirtyCount += isDirty ? 1 : -1
          if (isDirty) dirtyMap.set(index, fingerprintOf(message))
          else dirtyMap.delete(index)
          prevUpdates.push({ index, next })
        }
        if (!prevSame || kept.running) planExisting(len - 2, prev, kept.tail1.ref)
        if (lastAsst !== undefined && !lastAsstSame) planExisting(lastAsstIndex, lastAsst, kept.lastAssistant.ref)
        for (const item of dirtyChanged) planExisting(item.index, item.message, item.prevRef)
        const tailNext = shownReply(tail, prefix, isWatcher, tailStreaming)
        if (tailNext !== tail) { dirtyCount++; dirtyMap.set(tailIndex, fingerprintOf(tail)) }
        let result: readonly AgentMessage[]
        if (dirtyCount === 0) {
          result = messages
        } else {
          const out = kept.projected === messages ? messages.slice() : [...kept.projected, tailNext]
          for (const { index, next } of prevUpdates) out[index] = next
          out[tailIndex] = tailNext
          result = out
        }
        const nextLastAsstIndex = isAssistantTextMessage(tail) ? tailIndex : lastAsstIndex
        const nextLastAsst = nextLastAsstIndex === tailIndex ? tail : nextLastAsstIndex === len - 2 ? prev : lastAsst
        if (isWatcher && nextLastAsst !== undefined) rememberWatcherSummaryGuard(threadId, nextLastAsst)
        const nextDirtySlots = [...dirtyMap.entries()]
          .sort((a, b) => b[0] - a[0])
          .slice(0, MAX_TRACKED_DIRTY_SLOTS)
          .map(([index, fp]) => ({ index, fp }))
        windowProjectionCache.set(messages, {
          prefix, isWatcher, running, frozen: false, length: len, lastAssistantIndex: nextLastAsstIndex,
          tail1: fingerprintOf(tail), tail2: fingerprintOf(prev), lastAssistant: fingerprintOf(nextLastAsst),
          dirtySlots: nextDirtySlots, dirtyCount, projected: result,
        })
        return result
      }
    }
  }
  const tailIndex = len - 1
  const tail = messages[tailIndex]!
  let prev: AgentMessage | undefined
  // Only a non-visual assistant message at the very end of a running turn is actively streaming.
  const tailStreaming = running && isWatcher && isAssistantTextMessage(tail)
  const tailNext = shownReply(tail, prefix, isWatcher, tailStreaming)
  let lastAssistantIndex = isAssistantTextMessage(tail) ? tailIndex : -1
  let lastAssistant: AgentMessage | undefined = lastAssistantIndex === tailIndex ? tail : undefined
  const trackLastAssistant = lastAssistant === undefined
  let allFrozen = isFrozen && Object.isFrozen(tail) && (tail.attachments === undefined || Object.isFrozen(tail.attachments))
  let dirtyCount = tailNext !== tail ? 1 : 0
  const recentDirty: TrackedDirtySlot[] = []
  let out: AgentMessage[] | undefined = dirtyCount > 0 ? new Array<AgentMessage>(len) : undefined
  for (let i = 0; i < tailIndex; i++) {
    const message = messages[i]!
    if (i === len - 2) prev = message
    if (trackLastAssistant && isAssistantTextMessage(message)) { lastAssistantIndex = i; lastAssistant = message }
    if (allFrozen && (!Object.isFrozen(message) || (message.attachments !== undefined && !Object.isFrozen(message.attachments)))) allFrozen = false
    const next = shownReply(message, prefix, isWatcher, false)
    if (next !== message) {
      dirtyCount++
      recentDirty.push({ index: i, fp: fingerprintOf(message) })
      if (recentDirty.length > MAX_TRACKED_DIRTY_SLOTS) recentDirty.shift()
    }
    if (out !== undefined) {
      out[i] = next
    } else if (next !== message) {
      out = messages.slice(0, i)
      out.push(next)
    }
  }
  if (tailNext !== tail) {
    recentDirty.push({ index: tailIndex, fp: fingerprintOf(tail) })
    if (recentDirty.length > MAX_TRACKED_DIRTY_SLOTS) recentDirty.shift()
  }
  if (out !== undefined) out[tailIndex] = tailNext
  if (isWatcher && lastAssistant !== undefined) rememberWatcherSummaryGuard(threadId, lastAssistant)
  const result = out ?? messages
  windowProjectionCache.set(messages, {
    prefix, isWatcher, running, frozen: allFrozen, length: len, lastAssistantIndex,
    tail1: fingerprintOf(tail), tail2: fingerprintOf(prev), lastAssistant: fingerprintOf(lastAssistant),
    dirtySlots: recentDirty.reverse(), dirtyCount, projected: result,
  })
  return result
}

/**
 * Cleans leaked simulated-turn continuations from a full Watcher assistant message BEFORE `summarizeThread` slices
 * its excerpt to 2,000 characters, so summary cleanup never depends on where character 2,000 lands while keeping
 * `lastMessageAt` and guarded replies intact.
 */
export function cleanWatcherAssistantForSummary(assistant: AgentMessage | undefined): AgentMessage | undefined {
  if (!assistant || assistant.role !== 'assistant' || isVisualMessage(assistant)) return assistant
  if (!mayContainWatcherLeakedTurn(assistant.text)) return assistant
  const stripped = stripWatcherLeakedTurn(assistant.text)
  if (stripped === assistant.text) return assistant
  const guarded = Boolean(assistant.attachments?.length || assistant.watcherOwnChange)
  if (stripped === '' && Boolean(assistant.watcherOwnChange)) return assistant
  return { ...assistant, text: stripped === '' && !guarded ? WATCHER_SILENT_REPLY : stripped }
}

/** Records the Watcher summary guard and cleans the newest assistant message before `summarizeThread` truncates it. */
export function cleanWatcherMessagesForSummary(threadId: string, messages: readonly AgentMessage[]): readonly AgentMessage[] {
  let lastIndex = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isAssistantTextMessage(messages[i])) { lastIndex = i; break }
  }
  if (lastIndex < 0) return messages
  const assistant = messages[lastIndex]!
  rememberWatcherSummaryGuard(threadId, assistant, true)
  const cleaned = cleanWatcherAssistantForSummary(assistant)
  if (cleaned === assistant || cleaned === undefined) return messages
  const next = messages.slice()
  next[lastIndex] = cleaned
  return next
}

/**
 * A Watcher thread row's summary as shown: removes Sotto's wake-up news from `lastUser`, drops silent `NO_REPLY`
 * (including leaked continuation bleed and active streaming split-tokens) from `lastAssistant`, and strips leaked
 * simulated-turn tails while preserving `attachments` and `watcherOwnChange` guards (including across `unloadWindow`
 * and cold restarts) and keeping O(1) zero-walk cost for ordinary replies and prose.
 */
export function watcherSummaryAsShown(
  summary: AgentThreadSummary,
  wakeUpMessageIds?: readonly string[],
  messages?: readonly AgentMessage[],
  threadId?: string,
  running = false,
): AgentThreadSummary {
  const last = summary.lastUser
  const lastAssistant = summary.lastAssistant
  const isWakeUp = last !== undefined && Boolean(wakeUpMessageIds?.includes(last.id))
  const userShown = isWakeUp ? watcherWakeUpShown({ ...last, role: 'user', wakeUp: true }) : undefined
  const userChanged = isWakeUp && userShown?.text !== last.text
  let assistantSilent = false
  let assistantCleaned: string | undefined
  if (lastAssistant !== undefined) {
    let silentCandidate = isWatcherSilentReply(lastAssistant.text)
    if (!silentCandidate && running && isWatcherSilentReply(lastAssistant.text, { streaming: true })) {
      const activeStreaming = messages && messages.length > 0
        ? (messages[messages.length - 1]!.role === 'assistant' && !isVisualMessage(messages[messages.length - 1]!) && messages[messages.length - 1]!.id === lastAssistant.id)
        : (summary.lastUser === undefined || Date.parse(lastAssistant.createdAt) > Date.parse(summary.lastUser.createdAt))
      if (activeStreaming) silentCandidate = true
    }
    const remembered = threadId !== undefined ? summaryGuardByThread.get(threadId) : undefined
    const alreadyPreCleaned = remembered?.id === lastAssistant.id && remembered.preCleaned
    const stripped = !silentCandidate && !alreadyPreCleaned ? stripWatcherLeakedTurn(lastAssistant.text) : lastAssistant.text
    const leakStripped = !silentCandidate && stripped !== lastAssistant.text
    // Ordinary summaries and prose mentioning `<USER_REQUEST>` take neither branch and never walk `messages`.
    if (silentCandidate || leakStripped) {
      let guarded: boolean | undefined
      if (messages && messages.length > 0) {
        for (let i = messages.length - 1; i >= 0; i--) {
          const item = messages[i]!
          if (item.id === lastAssistant.id) {
            guarded = Boolean(item.attachments?.length || item.watcherOwnChange)
            if (threadId !== undefined) rememberWatcherSummaryGuard(threadId, item)
            break
          }
        }
      }
      if (guarded === undefined && threadId !== undefined) {
        const remembered = summaryGuardByThread.get(threadId)
        if (remembered?.id === lastAssistant.id) guarded = remembered.guarded
      }
      // Unknown guards default to false so cold unloaded silent replies (including `NO_REPLY\n<ADDITIONAL_METADATA>`)
      // never leak into the sidebar; `workspace.ts` records the true guard from `ThreadStore` whenever it builds a summary.
      const effectiveGuarded = guarded ?? false
      if (silentCandidate && !effectiveGuarded) {
        assistantSilent = true
      } else if (leakStripped || effectiveGuarded) {
        const cleaned = silentCandidate ? stripWatcherLeakedTurn(lastAssistant.text) : stripped
        if (cleaned === '' && lastAssistant.text !== '' && !effectiveGuarded) assistantSilent = true
        else if (cleaned !== '' && cleaned !== lastAssistant.text) assistantCleaned = cleaned
      }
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
  let threads: AgentThread[] | undefined
  for (let i = 0; i < snapshot.threads.length; i++) {
    const thread = snapshot.threads[i]!
    const isWatcher = isWatcherConversation(thread)
    if (!isWatcher && !(dynamicThreads && thread.dynamic === true)) {
      threads?.push(thread)
      continue
    }
    const nextMessages = projectThreadMessages(thread.id, thread.messages, reasonPrefixOf(thread), isWatcher, thread.status === 'running')
    if (nextMessages !== thread.messages) {
      threads ??= snapshot.threads.slice(0, i)
      threads.push({ ...thread, messages: nextMessages as AgentMessage[] })
    } else if (threads !== undefined) {
      threads.push(thread)
    }
  }
  return threads === undefined ? snapshot : { ...snapshot, threads }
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
