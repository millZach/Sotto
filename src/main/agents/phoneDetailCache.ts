import { isVisualMessage, type AgentMessage, type AgentThread, type AgentThreadDetail } from '../../shared/agents'
import { isWatcherSilentReply } from '../../shared/watcherRoom'

const PHONE_VISIBLE_MESSAGES_MAX = 200
/** Upper bound on cached tail entries (visible + interleaved silent replies) so silent-reply floods never grow streaming work. */
const PHONE_TAIL_CACHE_MAX = 400

/** Result of a message-only phone detail read (`DetailSends.phoneDetail`). */
export interface PhoneDetailResult {
  readonly detail: AgentThreadDetail
  readonly retained: boolean
  readonly lastMessageOnlyUpdated: boolean
  readonly previousDetail: AgentThreadDetail | undefined
}

interface AttachmentSnapshot {
  readonly id: string
  readonly name: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly previewKey: string | undefined
  readonly pointed: true | undefined
}

interface PhoneTailEntry {
  readonly index: number
  readonly raw: AgentMessage
  readonly visible: boolean
  readonly rawSnapshot: AgentMessage | undefined
  readonly rawAttachments: AgentMessage['attachments']
  readonly rawAttachmentSnapshots: readonly AttachmentSnapshot[] | undefined
  readonly decorated: AgentMessage | undefined
}

interface CachedPhoneDetail {
  readonly threadId: string
  readonly revision: number
  readonly running: boolean
  readonly presented: readonly AgentMessage[]
  readonly presentedLength: number
  readonly earlierFlag: boolean
  readonly earlierWitnessIndex: number
  readonly previewStamp: string
  readonly allTailFrozen: boolean
  readonly tailEntries: readonly PhoneTailEntry[]
  readonly detail: AgentThreadDetail
}

function isVisiblePhoneMessageAt(message: AgentMessage, streaming: boolean): boolean {
  return !(message.role === 'assistant' && !message.attachments?.length
    && (message.text === '' || (!message.watcherOwnChange && isWatcherSilentReply(message.text, streaming ? { streaming: true } : undefined))))
}

export function isVisiblePhoneMessage(message: AgentMessage): boolean {
  return isVisiblePhoneMessageAt(message, false)
}

function copyForDecoration(message: AgentMessage): AgentMessage {
  return message.attachments?.length
    ? { ...message, attachments: message.attachments.map(attachment => ({ ...attachment })) }
    : { ...message }
}

function attachmentPreviewKey(preview: NonNullable<AgentMessage['attachments']>[number]['preview']): string | undefined {
  if (!preview) return undefined
  return 'available' in preview ? 'available' : `data:${preview.dataUrl}`
}

function snapshotAttachments(attachments: AgentMessage['attachments']): readonly AttachmentSnapshot[] | undefined {
  if (!attachments?.length) return undefined
  return attachments.map(attachment => ({
    id: attachment.id, name: attachment.name, mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes, previewKey: attachmentPreviewKey(attachment.preview), pointed: attachment.pointed,
  }))
}

function makeVisibleTailEntry(index: number, raw: AgentMessage, decorated: AgentMessage): PhoneTailEntry {
  return {
    index, raw, visible: true, rawSnapshot: { ...raw },
    rawAttachments: raw.attachments, rawAttachmentSnapshots: snapshotAttachments(raw.attachments), decorated,
  }
}

function isMessageDeepFrozen(message: AgentMessage): boolean {
  return Object.isFrozen(message)
    && (message.attachments === undefined || (Object.isFrozen(message.attachments) && message.attachments.every(Object.isFrozen)))
}

function sameRawAttachments(entry: PhoneTailEntry, raw: AgentMessage): boolean {
  const prevLen = entry.rawAttachmentSnapshots?.length ?? 0
  const nextLen = raw.attachments?.length ?? 0
  if (prevLen !== nextLen) return false
  if (prevLen === 0) return true
  const snaps = entry.rawAttachmentSnapshots!, next = raw.attachments!
  for (let i = 0; i < prevLen; i++) {
    const snap = snaps[i]!, att = next[i]!
    if (snap.id !== att.id || snap.name !== att.name || snap.mimeType !== att.mimeType
      || snap.sizeBytes !== att.sizeBytes || snap.previewKey !== attachmentPreviewKey(att.preview)
      || snap.pointed !== att.pointed) return false
  }
  return true
}

function samePlainMessage(cached: AgentMessage, raw: AgentMessage): boolean {
  return cached.id === raw.id && cached.role === raw.role && cached.text === raw.text
    && cached.createdAt === raw.createdAt && cached.commandId === raw.commandId
    && cached.turnMessageId === raw.turnMessageId && cached.wakeUp === raw.wakeUp
    && cached.providerError === raw.providerError && cached.hiddenWakeUp === raw.hiddenWakeUp
    && cached.watcherOwnChange === raw.watcherOwnChange
    && cached.watcherObservedChanges === raw.watcherObservedChanges
    && cached.visual === raw.visual && cached.watcherAsks === raw.watcherAsks
    && cached.handover === raw.handover
}

function sameTailEntry(entry: PhoneTailEntry, raw: AgentMessage, streaming = false): boolean {
  if (!entry.visible) return !isVisiblePhoneMessageAt(raw, streaming)
  return entry.raw === raw && isVisiblePhoneMessageAt(raw, streaming) && samePlainMessage(entry.rawSnapshot!, raw) && sameRawAttachments(entry, raw)
}

function tailEntriesMatch(entries: readonly PhoneTailEntry[], presented: readonly AgentMessage[], count: number, streamingIndex: number): boolean {
  for (let i = 0; i < count; i++) {
    const entry = entries[i]!
    if (entry.index >= presented.length || !sameTailEntry(entry, presented[entry.index]!, entry.index === streamingIndex)) return false
  }
  return true
}

/**
 * Index in `presented` of the actively streaming assistant message, or -1 when idle or when the thread's latest raw
 * message is not a non-visual assistant reply (so a hidden Watcher news wake-up starting turn 2 never makes turn 1's
 * completed reply look like the active streaming tail).
 */
function streamingIndexOf(thread: AgentThread, presented: readonly AgentMessage[], running: boolean): number {
  if (!running || presented.length === 0) return -1
  const tailIndex = presented.length - 1
  const presentedTail = presented[tailIndex]!
  if (presentedTail.role !== 'assistant' || isVisualMessage(presentedTail)) return -1
  if (thread.messages.length > 0) {
    const rawTail = thread.messages[thread.messages.length - 1]!
    if (rawTail.role !== 'assistant' || isVisualMessage(rawTail) || rawTail.id !== presentedTail.id) return -1
  }
  return tailIndex
}

/**
 * Bounded 200-visible-message phone detail cache owned by `DetailSends`.
 * Never walks messages before the phone's 200-message visible window, reuses decorated messages (including earlier
 * attachments) across Watcher token streaming, catches in-place mutations on unfrozen inputs, and releases cached
 * Watcher message text whenever observation ends or a read is offscreen (ADR-0073).
 */
export class PhoneDetailCache {
  private readonly releaseListeners = new Set<() => void>()
  private cached: CachedPhoneDetail | undefined
  /** Tracks which thread was last read while retained so disconnect still notifies listeners even after preview invalidation. */
  private retainedThreadId: string | undefined

  onReleased(listener: () => void): () => void {
    this.releaseListeners.add(listener)
    return () => { this.releaseListeners.delete(listener) }
  }

  release(): void {
    if (this.cached !== undefined) this.cached = undefined
    this.retainedThreadId = undefined
    for (const listener of this.releaseListeners) listener()
  }

  invalidateThread(threadId: string): void {
    if (this.cached?.threadId === threadId) this.cached = undefined
  }

  keepOnly(targets: readonly string[]): void {
    const activeThreadId = this.cached?.threadId ?? this.retainedThreadId
    if (activeThreadId !== undefined && !targets.includes(activeThreadId)) this.release()
  }

  read(input: {
    readonly thread: AgentThread
    readonly revision: number
    readonly presented: readonly AgentMessage[]
    readonly retained: boolean
    readonly canCache: boolean
    readonly previewStamp: string
    readonly forceDecorate: boolean
    readonly decorateMessages: (messages: AgentMessage[]) => void
  }): PhoneDetailResult {
    const { thread, revision, presented, retained, canCache, previewStamp, forceDecorate, decorateMessages } = input
    const threadId = thread.id
    if (!retained && (this.cached?.threadId === threadId || this.retainedThreadId === threadId)) this.release()
    if (retained) this.retainedThreadId = threadId

    const presentedLength = presented.length
    const running = thread.status === 'running'
    const earlierFlag = Boolean(thread.earlierAvailable)
    const cached = canCache ? this.cached : undefined

    // Path 1: exact cache hit when the presented array and revision are unchanged.
    if (cached && cached.threadId === threadId && cached.revision === revision
      && cached.presented === presented && cached.presentedLength === presentedLength
      && cached.earlierFlag === earlierFlag && cached.previewStamp === previewStamp) {
      if (Object.isFrozen(presented) && cached.allTailFrozen && cached.running === running) {
        return { detail: cached.detail, retained, lastMessageOnlyUpdated: false, previousDetail: cached.detail }
      }
      const streamingIndex = streamingIndexOf(thread, presented, running)
      const witnessOk = cached.earlierWitnessIndex < 0
        || (cached.earlierWitnessIndex < presentedLength && isVisiblePhoneMessageAt(presented[cached.earlierWitnessIndex]!, cached.earlierWitnessIndex === streamingIndex))
      if (witnessOk && tailEntriesMatch(cached.tailEntries, presented, cached.tailEntries.length, streamingIndex)) {
        return { detail: cached.detail, retained, lastMessageOnlyUpdated: false, previousDetail: cached.detail }
      }
    }

    const streamingIndex = streamingIndexOf(thread, presented, running)

    // Path 2: single-message streaming fast path — only the last visible message changed within the bounded phone window.
    if (cached && cached.threadId === threadId && cached.previewStamp === previewStamp
      && cached.earlierFlag === earlierFlag && presentedLength === cached.presentedLength
      && presentedLength > 0 && cached.tailEntries.length > 0) {
      const witnessOk = cached.earlierWitnessIndex < 0
        || (cached.earlierWitnessIndex < presentedLength && isVisiblePhoneMessageAt(presented[cached.earlierWitnessIndex]!, cached.earlierWitnessIndex === streamingIndex))
      const lastTailPos = cached.tailEntries.length - 1
      const lastEntry = cached.tailEntries[lastTailPos]!
      const lastRaw = presented[presentedLength - 1]!
      if (witnessOk && lastEntry.visible && lastEntry.index === presentedLength - 1
        && isVisiblePhoneMessageAt(lastRaw, presentedLength - 1 === streamingIndex) && lastEntry.decorated!.id === lastRaw.id
        && lastEntry.decorated!.role === lastRaw.role && lastEntry.decorated!.createdAt === lastRaw.createdAt
        && tailEntriesMatch(cached.tailEntries, presented, lastTailPos, streamingIndex)) {
        const decoratedLast = copyForDecoration(lastRaw)
        if (lastRaw.attachments?.length || (previewStamp.length > 0 && lastRaw.role === 'user') || forceDecorate) {
          decorateMessages([decoratedLast])
        }
        const nextMessages = cached.detail.messages.slice()
        nextMessages[nextMessages.length - 1] = decoratedLast
        const nextTailEntries = cached.tailEntries.slice()
        nextTailEntries[lastTailPos] = makeVisibleTailEntry(presentedLength - 1, lastRaw, decoratedLast)
        const earlierAvailable = earlierFlag || cached.earlierWitnessIndex >= 0
        const detail: AgentThreadDetail = { threadId, revision, messages: nextMessages, ...(earlierAvailable ? { earlierAvailable: true } : {}) }
        this.cached = {
          threadId, revision, running, presented, presentedLength, earlierFlag, earlierWitnessIndex: cached.earlierWitnessIndex,
          previewStamp, allTailFrozen: cached.allTailFrozen && isMessageDeepFrozen(lastRaw), tailEntries: nextTailEntries, detail,
        }
        return { detail, retained, lastMessageOnlyUpdated: true, previousDetail: cached.detail }
      }
    }

    // Path 3: bounded tail build — scan backwards for at most 200 visible messages + 1 earlier witness.
    let visibleCount = 0
    let tailStartIndex = presentedLength
    let earlierWitnessIndex = -1
    for (let i = presentedLength - 1; i >= 0; i--) {
      if (isVisiblePhoneMessageAt(presented[i]!, i === streamingIndex)) {
        if (visibleCount < PHONE_VISIBLE_MESSAGES_MAX) {
          visibleCount++
          tailStartIndex = i
        } else {
          earlierWitnessIndex = i
          break
        }
      }
    }
    if (earlierWitnessIndex < 0) tailStartIndex = 0

    let cachedByIndex: Map<number, PhoneTailEntry> | undefined
    if (cached && cached.threadId === threadId && cached.previewStamp === previewStamp) {
      cachedByIndex = new Map()
      for (const entry of cached.tailEntries) cachedByIndex.set(entry.index, entry)
    }

    const keepTailCache = canCache && presentedLength - tailStartIndex <= PHONE_TAIL_CACHE_MAX
    const tailEntries: PhoneTailEntry[] = []
    const messages: AgentMessage[] = []
    let toDecorate: AgentMessage[] | undefined
    let allTailFrozen = earlierWitnessIndex < 0 || Object.isFrozen(presented[earlierWitnessIndex]!)
    for (let i = tailStartIndex; i < presentedLength; i++) {
      const raw = presented[i]!
      if (keepTailCache && allTailFrozen && !isMessageDeepFrozen(raw)) allTailFrozen = false
      const isStreaming = i === streamingIndex
      if (!isVisiblePhoneMessageAt(raw, isStreaming)) {
        if (keepTailCache) {
          tailEntries.push({ index: i, raw, visible: false, rawSnapshot: undefined, rawAttachments: undefined, rawAttachmentSnapshots: undefined, decorated: undefined })
        }
        continue
      }
      const prev = cachedByIndex?.get(i)
      if (prev && sameTailEntry(prev, raw, isStreaming)) {
        if (keepTailCache) tailEntries.push(prev)
        messages.push(prev.decorated!)
        continue
      }
      const decorated = copyForDecoration(raw)
      if (raw.attachments?.length || (previewStamp.length > 0 && raw.role === 'user') || forceDecorate) {
        ;(toDecorate ??= []).push(decorated)
      }
      if (keepTailCache) tailEntries.push(makeVisibleTailEntry(i, raw, decorated))
      messages.push(decorated)
    }
    if (toDecorate?.length) decorateMessages(toDecorate)
    const earlierAvailable = earlierFlag || earlierWitnessIndex >= 0
    const detail: AgentThreadDetail = { threadId, revision, messages, ...(earlierAvailable ? { earlierAvailable: true } : {}) }
    if (keepTailCache) {
      this.cached = {
        threadId, revision, running, presented, presentedLength, earlierFlag, earlierWitnessIndex,
        previewStamp, allTailFrozen, tailEntries, detail,
      }
    } else if (this.cached?.threadId === threadId) {
      this.cached = undefined
    }
    return { detail, retained, lastMessageOnlyUpdated: false, previousDetail: undefined }
  }
}
