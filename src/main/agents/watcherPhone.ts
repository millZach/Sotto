import { agentMessageSchema, type AgentAttachmentPreviewResult, type AgentCommand, type AgentHostSnapshot, type AgentMessage, type AgentThread, type AgentThreadDetail } from '../../shared/agents'
import { WATCHER_PHONE_FOLLOWUPS_MAX, WATCHER_PHONE_LEGACY_LIMIT, WATCHER_PHONE_TAKEOVERS_MAX, watcherPhoneStateSchema, type WatcherPhoneState, type WatcherPhoneSend, type WatcherPhoneResult,
  type WatcherPhoneSendResult, type WatcherPhonePrepareStopResult, type WatcherPhoneStopResult, type WatcherPhoneRemoveFollowup, type WatcherPhonePreview,
  type WatcherPhoneOpen, type WatcherPhoneCurrent } from '../../shared/watcherPhone'
import type { WatcherRefusal } from '../../shared/watcher'
import { WATCHER_PHONE_MACHINE_THREADS_MAX, watcherPhoneMachinesSchema, type WatcherPhoneMachines } from '../../shared/watcherPhone'
import { machineEntries, systemWords, unknownWhy } from '../../shared/machineLine'
import { THIS_COMPUTER, countMachineWorkingThreads } from '../../shared/workingThreads'
import { isThreadTurnRunning } from '../../shared/threadActivity'
import type { WatcherCommandOrigin } from './watcherCommands'
import { isWatcherImmutableRoomList, watcherRefusal, type WatcherService } from './watcher'
import type { AgentControl } from './control'
import { isVisiblePhoneMessage, type PhoneDetailResult } from './phoneDetailCache'
import type { ClientIdentity } from './hostService'
import { isWatchedRow, takesPartInActiveRequest, watcherTakeovers, type WatcherRoomState, type WatcherSetPermissionRequest, type WatcherTakeover, type WatcherWatchThreadRequest } from '../../shared/watcherRoom'
import type { WatcherOperation, WatcherRequest, WatcherThreadTarget } from '../../shared/watcher'
import { watcherQuestionRequest, type WatcherQuestion } from '../../shared/watcherQuestions'

/** Pre-compiled per-field schemas from `watcherPhoneStateSchema` (module scope — never built inside hot paths). */
const PHONE_SCHEMAS = watcherPhoneStateSchema.shape
const EMPTY_REQUEST_MAP: ReadonlyMap<string, WatcherRequest> = new Map()
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const EMPTY_NEEDS_YOU: WatcherPhoneState['needsYou'] = Object.freeze([]) as unknown as WatcherPhoneState['needsYou']
const EMPTY_TAKEOVERS: NonNullable<WatcherPhoneState['takeovers']> = Object.freeze([]) as unknown as NonNullable<WatcherPhoneState['takeovers']>
const EMPTY_DELIVERIES: NonNullable<WatcherPhoneState['draftDeliveries']> = Object.freeze([]) as unknown as NonNullable<WatcherPhoneState['draftDeliveries']>
const EMPTY_FOLLOWUPS: NonNullable<WatcherPhoneState['followups']> = Object.freeze([]) as unknown as NonNullable<WatcherPhoneState['followups']>
const EMPTY_STANDING_WATCHES: NonNullable<WatcherPhoneState['standingWatches']> = Object.freeze([]) as unknown as NonNullable<WatcherPhoneState['standingWatches']>
const EMPTY_OWN_CHANGES: NonNullable<WatcherPhoneState['ownChanges']> = Object.freeze([]) as unknown as NonNullable<WatcherPhoneState['ownChanges']>
const EMPTY_OPEN_QUESTIONS: readonly WatcherQuestion[] = Object.freeze([])
/** Memoizes verified deeply-frozen external lists (since `Object.freeze` is irreversible in JS) so row checks stay O(1). */
const verifiedFrozenLists = new WeakSet<readonly unknown[]>()

function isImmutableList(list: readonly unknown[]): boolean {
  if (list.length === 0) return true
  if (isWatcherImmutableRoomList(list) || verifiedFrozenLists.has(list)) return true
  if (!Object.isFrozen(list)) return false
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (typeof item === 'object' && item !== null && !Object.isFrozen(item)) return false
  }
  verifiedFrozenLists.add(list)
  return true
}

function freezeCached<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) freezeCached(value[i])
  } else {
    for (const key of Object.keys(value)) freezeCached((value as Record<string, unknown>)[key])
  }
  return value
}

type PhoneThreadLookup = (target: WatcherThreadTarget) => AgentThread | undefined
type PhoneMessage = WatcherPhoneState['conversation']['messages'][number]
type PhoneWatchedRow = WatcherPhoneState['watchedThreads'][number]

function projectPhoneMessage(message: AgentMessage): PhoneMessage {
  return {
    id: message.id, role: message.role, text: message.text, createdAt: message.createdAt,
    ...(message.attachments?.length ? { attachments: message.attachments } : {}),
  }
}
/** Finds the assistant reply message ID matching `operation.createdAt` after `rootIndex` with zero temporary array slices. */
function matchReceiptReplyMessageId(messages: readonly PhoneMessage[], rootIndex: number, operationCreatedAt: string): string | null {
  if (rootIndex < 0) return null
  let windowEnd = messages.length
  for (let i = rootIndex + 1; i < messages.length; i++) {
    const message = messages[i]!
    if (message.role === 'user' && message.createdAt > operationCreatedAt) { windowEnd = i; break }
  }
  let replyStart = rootIndex + 1
  for (let i = windowEnd - 1; i >= rootIndex + 1; i--) {
    if (messages[i]!.role === 'user') { replyStart = i + 1; break }
  }
  let afterMatch: string | null = null
  for (let i = windowEnd - 1; i >= replyStart; i--) {
    const message = messages[i]!
    if (message.role !== 'assistant') continue
    if (message.createdAt <= operationCreatedAt) return message.id
    afterMatch = message.id
  }
  return afterMatch
}
function samePhoneCurrent(a: WatcherPhoneState['current'], b: WatcherPhoneState['current']): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.target.hostId === b.target.hostId && a.target.threadId === b.target.threadId
    && a.provider === b.provider && a.modelId === b.modelId
    && a.reasoningEffort === b.reasoningEffort && a.runtimeMode === b.runtimeMode
    && a.status === b.status && a.connected === b.connected
    && a.speed === b.speed && a.steers === b.steers
}
function sameWatchedRows(a: readonly PhoneWatchedRow[], b: readonly PhoneWatchedRow[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!, right = b[i]!
    if (left.target.hostId !== right.target.hostId || left.target.threadId !== right.target.threadId
      || left.title !== right.title || left.provider !== right.provider || left.status !== right.status
      || left.connected !== right.connected || left.watched !== right.watched || left.paused !== right.paused
      || left.takenOver !== right.takenOver || left.backgroundWorkCount !== right.backgroundWorkCount) return false
  }
  return true
}
function sameDeliveries(a: readonly NonNullable<WatcherPhoneState['draftDeliveries']>[number][], b: readonly NonNullable<WatcherPhoneState['draftDeliveries']>[number][]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.draftId !== b[i]!.draftId || a[i]!.status !== b[i]!.status) return false
  }
  return true
}
function sameFollowups(a: readonly NonNullable<WatcherPhoneState['followups']>[number][], b: readonly NonNullable<WatcherPhoneState['followups']>[number][]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.itemId !== b[i]!.itemId || a[i]!.draftId !== b[i]!.draftId || a[i]!.text !== b[i]!.text || a[i]!.status !== b[i]!.status) return false
  }
  return true
}
function sameWatchRemoteOrigin(
  left: NonNullable<WatcherPhoneState['standingWatches']>[number]['remoteOrigin'],
  right: NonNullable<WatcherPhoneState['standingWatches']>[number]['remoteOrigin'],
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return left.clientId === right.clientId && left.masterHostId === right.masterHostId
    && left.masterCreationOperationId === right.masterCreationOperationId
    && left.masterCreatedAt === right.masterCreatedAt
}
function sameStandingWatches(a: readonly NonNullable<WatcherPhoneState['standingWatches']>[number][], b: readonly NonNullable<WatcherPhoneState['standingWatches']>[number][]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!, right = b[i]!
    if (left.id !== right.id || left.target.hostId !== right.target.hostId || left.target.threadId !== right.target.threadId
      || left.createdAt !== right.createdAt || left.generation !== right.generation
      || left.pausedByUserMessageId !== right.pausedByUserMessageId || left.lastUserMessageId !== right.lastUserMessageId
      || left.parked !== right.parked || !sameWatchRemoteOrigin(left.remoteOrigin, right.remoteOrigin)) return false
  }
  return true
}
/** Structural equality for small JSON-shaped values (`needsYou` cards), zero `JSON.stringify` and catches any in-place mutation. */
function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!sameJsonValue(a[i], b[i])) return false
    return true
  }
  if (Array.isArray(b)) return false
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>
  let leftCount = 0
  for (const key in left) {
    if (left[key] === undefined) continue
    leftCount++
    if (!sameJsonValue(left[key], right[key])) return false
  }
  let rightCount = 0
  for (const key in right) if (right[key] !== undefined) rightCount++
  return leftCount === rightCount
}

/** The phone page's receipt and takeover caps: the newest of each, as protocol version 1 carries them. */
const PHONE_RECEIPTS_MAX = 500
/** What a read back of Watcher's archive gives the phone (#1759), worked out once for each read back. */
interface PhoneRecalled { readonly from: NonNullable<WatcherRoomState['recalled']>; readonly requests: ReadonlyMap<string, WatcherRequest>
  /** Its receipts oldest first, as the room's own run: a read back gives its batches newest first. */
  readonly receipts: readonly WatcherOperation[]
  /** Its takeover lines, which are the current Watcher's, so they are worked out again for another Watcher alone. */
  takeovers?: { readonly watcher: string; readonly lines: readonly WatcherTakeover[] } }

/**
 * Whether a coordinator refusal is plain words a phone may show as they are: short, and with nothing technical in it, such
 * as an error code, a system call or a path (#1229). Anything else is said in the phone's own fixed words.
 */
function plainWords(text: string): boolean {
  return text.length <= 500 && !/\bE[A-Z]{3,}\b|\berrno\b|\bsyscall\b|^\w*Error\b|[A-Za-z]:[\\/]|(?:^|\s)\/[\w.-]+\/|\\[\w.-]+\\/u.test(text)
}
/** A phone reads the room, never the persisted control record or the desktop's aggregate shell. */
export class WatcherPhoneService {
  /** `machinesOn`: Work across machines is on, read once at start, so a phone may be shown the machines line (#1032). */
  constructor(private readonly control: AgentControl, private readonly watcher: WatcherService, private readonly machinesOn = false) {
    this.control.onWatcherPhoneReleased?.(() => { this.conversationCache = undefined })
  }
  private recalledFor: PhoneRecalled | undefined
  /** Cached request-ID index for frozen `room.requests`, avoiding O(R × Q) `.find()` scans. */
  private ownRequestsFor: { readonly requests: WatcherRoomState['requests']; readonly byId: ReadonlyMap<string, WatcherRequest> } | undefined
  /** Cached active-request IDs for `!standing` phones when `room.requests` is immutable, avoiding closed-request rescans. */
  private activeRequestsFor: {
    readonly requests: WatcherRoomState['requests']
    readonly hostId: string | undefined
    readonly threadId: string | undefined
    readonly ids: ReadonlySet<string>
  } | undefined
  /** Cached open Watcher questions when `room.questions` is immutable, avoiding answered-question scans at 20 Hz. */
  private openQuestionsFor: {
    readonly questions: NonNullable<WatcherRoomState['questions']>
    readonly open: readonly WatcherQuestion[]
  } | undefined
  /** Cached validated conversation window + receipt-attachment metadata so steady-state and last-message streaming stay O(1). */
  private conversationCache: {
    readonly detail: AgentThreadDetail | null
    readonly fromPhoneDetail: boolean
    readonly revision: number
    readonly earlierAvailable: boolean
    readonly conversation: WatcherPhoneState['conversation']
    readonly messageIndex: ReadonlyMap<string, number>
    readonly oldestMessageAt: number
    readonly structureVersion: number
  } | undefined
  private conversationStructureSeq = 0
  /** Cached validated `receiptGroups` + the unique worker targets whose `(title, provider)` it depends on. */
  private receiptGroupsCache: {
    readonly watcherThreadId: string | undefined
    readonly receipts: WatcherRoomState['receipts']
    readonly receiptsEmpty: boolean
    readonly requests: WatcherRoomState['requests']
    readonly requestsEmpty: boolean
    readonly recalled: WatcherRoomState['recalled']
    readonly structureVersion: number
    readonly targets: readonly { readonly target: WatcherThreadTarget; readonly title: string; readonly provider: string | null }[]
    readonly groups: WatcherPhoneState['receiptGroups']
  } | undefined
  /** Cached raw takeover lines (from `watcherTakeovers` + recalled merge) before titling. */
  private takeoverLinesCache: {
    readonly watcherKey: string
    readonly requests: WatcherRoomState['requests']
    readonly requestsEmpty: boolean
    readonly recalled: WatcherRoomState['recalled']
    readonly lines: readonly WatcherTakeover[]
  } | undefined
  /** Cached validated titled `takeovers` + the unique worker targets whose `title` it depends on. */
  private takeoversCache: {
    readonly lines: readonly WatcherTakeover[]
    readonly targets: readonly { readonly target: WatcherThreadTarget; readonly title: string }[]
    readonly takeovers: NonNullable<WatcherPhoneState['takeovers']>
  } | undefined
  /** Per-`standing` validated `watchedThreads` cache so worker summary churn skips Zod re-validation. */
  private readonly watchedThreadsCache = new Map<boolean, WatcherPhoneState['watchedThreads']>()
  /** Per-`steer` validated `current` cache. */
  private readonly currentCache = new Map<boolean, WatcherPhoneState['current']>()
  /** Small validated scalar/collection caches avoiding redundant Zod parses at 20 Hz. */
  private validatedHostId: string | undefined
  private validatedStandingWatches: { readonly source: WatcherRoomState['standingWatches']; readonly value: WatcherPhoneState['standingWatches'] } | undefined
  private validatedOwnChanges: { readonly source: WatcherRoomState['ownChanges']; readonly value: WatcherPhoneState['ownChanges'] } | undefined
  private validatedNextTurnOptions: { readonly source: WatcherRoomState['nextTurnOptions']; readonly value: WatcherPhoneState['nextTurnOptions'] } | undefined
  private validatedDeliveries: NonNullable<WatcherPhoneState['draftDeliveries']> = EMPTY_DELIVERIES
  private validatedFollowups: NonNullable<WatcherPhoneState['followups']> = EMPTY_FOLLOWUPS
  private validatedRuntimeMode: WatcherPhoneState['runtimeMode']
  private validatedNewWatcher: WatcherPhoneState['newWatcher']
  /** Cached `needsYou` cards keyed by `(mayAnswer, standing)` when projected card payloads are structurally equal. */
  private readonly needsYouCache = new Map<string, WatcherPhoneState['needsYou']>()
  /** O(1) indexed thread look-up over `snapshot`, building a single lazy fallback Map (last row wins, matching legacy map semantics) when unindexed or when duplicates exist. */
  private threadLookup(snapshot: AgentHostSnapshot): PhoneThreadLookup {
    const index = this.watcher.phoneSnapshotIndex?.(snapshot)
    if (index) return target => index.thread(target)
    let byTarget: Map<string, AgentThread> | undefined
    return target => {
      if (!byTarget) {
        byTarget = new Map()
        for (const row of snapshot.threads) byTarget.set(`${row.hostId ?? snapshot.hostId}\n${row.id}`, row)
      }
      return byTarget.get(`${target.hostId}\n${target.threadId}`)
    }
  }
  /** O(1) cached active-request ID set for `!standing` phones when `room.requests` is immutable. */
  private activeRequestIds(requests: WatcherRoomState['requests'], own: WatcherRoomState['current']): ReadonlySet<string> {
    if (!own || requests.length === 0) return EMPTY_STRING_SET
    const hostId = own.target.hostId, threadId = own.target.threadId
    const immutable = isImmutableList(requests)
    if (immutable && this.activeRequestsFor?.requests === requests
      && this.activeRequestsFor.hostId === hostId && this.activeRequestsFor.threadId === threadId) {
      return this.activeRequestsFor.ids
    }
    const ids = new Set<string>()
    for (const request of requests) {
      if (request.state === 'active' && request.watcher.hostId === hostId && request.watcher.threadId === threadId) {
        ids.add(request.id)
      }
    }
    if (immutable) this.activeRequestsFor = { requests, hostId, threadId, ids }
    return ids
  }
  /** O(1) cached open Watcher questions when `room.questions` is immutable, avoiding answered-question scans at 20 Hz. */
  private openWatcherQuestions(questions: WatcherRoomState['questions']): readonly WatcherQuestion[] {
    if (!questions?.length) return EMPTY_OPEN_QUESTIONS
    const immutable = isImmutableList(questions)
    if (immutable && this.openQuestionsFor?.questions === questions) return this.openQuestionsFor.open
    const open = questions.filter(question => question.state === 'open')
    const result = open.length === 0 ? EMPTY_OPEN_QUESTIONS : open
    if (immutable) this.openQuestionsFor = { questions, open: result }
    return result
  }
  /** O(1) lookup map for `room.requests`, cached when `room.requests` is immutable. */
  private ownRequests(requests: WatcherRoomState['requests']): ReadonlyMap<string, WatcherRequest> {
    if (requests.length === 0) return EMPTY_REQUEST_MAP
    const immutable = isImmutableList(requests)
    if (immutable && this.ownRequestsFor?.requests === requests) return this.ownRequestsFor.byId
    const byId = new Map<string, WatcherRequest>()
    for (const row of requests) if (!byId.has(row.id)) byId.set(row.id, row)
    if (immutable) this.ownRequestsFor = { requests, byId }
    return byId
  }
  /** The read back of Watcher's archive the room carries, indexed once for it, or undefined while there is none. */
  private recalled(room: WatcherRoomState): PhoneRecalled | undefined {
    const from = room.recalled
    if (!from) return undefined
    if (this.recalledFor?.from === from) return this.recalledFor
    const receipts = from.receipts.map((operation, at) => ({ operation, at, time: Date.parse(operation.createdAt) }))
      .sort((a, b) => a.time - b.time || a.at - b.at).map(item => item.operation)
    this.recalledFor = { from, receipts, requests: new Map(from.requests.map(request => [request.id, request] as const)) }
    return this.recalledFor
  }
  /** The read back's takeover lines for the current Watcher, worked out once for each read back and Watcher. */
  private recalledTakeovers(room: WatcherRoomState): readonly WatcherTakeover[] | undefined {
    const recalled = this.recalled(room)
    if (!recalled) return undefined
    const watcher = room.current ? `${room.current.target.hostId}\n${room.current.target.threadId}` : ''
    if (recalled.takeovers?.watcher !== watcher) recalled.takeovers = { watcher, lines: watcherTakeovers({ current: room.current, requests: recalled.from.requests }) }
    return recalled.takeovers.lines
  }
  /**
   * The phone's receipts, newest last and at most PHONE_RECEIPTS_MAX, with the request each answers to: the room's own,
   * and before them, while there is room under the cap, the newest of what Watcher's conversation shown back recalled
   * (#1759), the room's winning. What it reads of the read back is bounded by the cap, however much was read back.
   */
  private phoneReceipts(room: WatcherRoomState): { receipts: readonly WatcherOperation[]; request: (id: string) => WatcherRequest | undefined } {
    const live = room.receipts.slice(-PHONE_RECEIPTS_MAX)
    const recalled = this.recalled(room)
    const ownById = this.ownRequests(room.requests)
    const ownRequest = (id: string): WatcherRequest | undefined => ownById.get(id)
    if (!recalled || live.length >= PHONE_RECEIPTS_MAX) return { receipts: live, request: ownRequest }
    const own = new Set(live.map(operation => operation.id)), older: WatcherOperation[] = []
    const list = recalled.receipts
    for (let index = list.length - 1; index >= 0 && older.length + live.length < PHONE_RECEIPTS_MAX; index--) if (!own.has(list[index]!.id)) older.push(list[index]!)
    return { receipts: [...older.reverse(), ...live], request: id => ownRequest(id) ?? recalled.requests.get(id) }
  }
  /**
   * Builds or incrementally updates Watcher's validated 200-message phone conversation window.
   * When `phoneResult` comes from `DetailSends.phoneDetail()`:
   * - `retained === false` (offscreen read, ADR-0073) verifies transiently and releases any cached text.
   * - `detail === cached.detail` returns in O(1) with zero scans.
   * - `lastMessageOnlyUpdated === true` updates only the final visible message in O(1) (zero prefix scan, zero `Date.parse()`,
   *   and unchanged `structureVersion` so `receiptGroups` skips rebuilding).
   * Legacy `threadDetail()` fallbacks never reuse mutable arrays without re-reading.
   */
  private phoneConversation(phoneResult: PhoneDetailResult | null, fallbackDetail: AgentThreadDetail | null): NonNullable<WatcherPhoneService['conversationCache']> {
    const fromPhoneDetail = phoneResult !== null
    const retained = phoneResult ? phoneResult.retained : false
    const detail = phoneResult ? phoneResult.detail : fallbackDetail
    const rawMessages = detail?.messages
    const revision = detail?.revision ?? 0
    const earlierFlag = Boolean(detail?.earlierAvailable)
    const cached = retained ? this.conversationCache : undefined
    if (!retained) this.conversationCache = undefined

    if (fromPhoneDetail && cached && cached.fromPhoneDetail && cached.detail === detail
      && cached.revision === revision && cached.earlierAvailable === earlierFlag) {
      return cached
    }
    if (fromPhoneDetail && phoneResult.lastMessageOnlyUpdated && cached && cached.fromPhoneDetail
      && cached.detail === phoneResult.previousDetail && cached.earlierAvailable === earlierFlag
      && rawMessages && rawMessages.length > 0 && cached.conversation.messages.length === rawMessages.length
      && Number.isInteger(revision) && revision >= 0) {
      const lastRaw = rawMessages[rawMessages.length - 1]!
      const prevLast = cached.conversation.messages[cached.conversation.messages.length - 1]!
      if (prevLast.id === lastRaw.id && prevLast.role === lastRaw.role && prevLast.createdAt === lastRaw.createdAt) {
        const parsedLast = freezeCached(agentMessageSchema.parse(projectPhoneMessage(lastRaw)))
        const nextMessages = cached.conversation.messages.slice()
        nextMessages[nextMessages.length - 1] = parsedLast
        Object.freeze(nextMessages)
        const next = {
          ...cached,
          detail,
          revision,
          conversation: Object.freeze({ messages: nextMessages, revision, earlierAvailable: cached.conversation.earlierAvailable }),
        }
        this.conversationCache = next
        return next
      }
    }

    const visible = fromPhoneDetail ? (rawMessages ?? []) : (rawMessages ?? []).filter(isVisiblePhoneMessage)
    const messages = (visible.length > 200 ? visible.slice(-200) : visible).map(projectPhoneMessage)
    const earlierAvailable = Boolean(earlierFlag || visible.length > messages.length)
    const conversation = retained
      ? freezeCached(PHONE_SCHEMAS.conversation.parse({ messages, revision, earlierAvailable }))
      : PHONE_SCHEMAS.conversation.parse({ messages, revision, earlierAvailable })
    const messageIndex = new Map<string, number>()
    let oldestMessageAt = Number.POSITIVE_INFINITY
    for (let index = 0; index < conversation.messages.length; index++) {
      const message = conversation.messages[index]!
      messageIndex.set(message.id, index)
      const parsed = Date.parse(message.createdAt)
      if (Number.isFinite(parsed) && parsed < oldestMessageAt) oldestMessageAt = parsed
    }
    let sameStructure = false
    if (cached && cached.conversation.earlierAvailable === conversation.earlierAvailable
      && cached.conversation.messages.length === conversation.messages.length) {
      sameStructure = true
      for (let i = 0; i < conversation.messages.length; i++) {
        const prev = cached.conversation.messages[i]!, next = conversation.messages[i]!
        if (prev.id !== next.id || prev.role !== next.role || prev.createdAt !== next.createdAt) { sameStructure = false; break }
      }
    }
    const structureVersion = sameStructure && cached ? cached.structureVersion : ++this.conversationStructureSeq
    const built = {
      detail,
      fromPhoneDetail,
      revision,
      earlierAvailable: earlierFlag,
      conversation,
      messageIndex,
      oldestMessageAt,
      structureVersion,
    }
    if (retained) this.conversationCache = built
    return built
  }
  /** Builds or reuses validated `receiptGroups` in O(unique targets) when receipts, requests, and message structure match. */
  private phoneReceiptGroups(
    room: WatcherRoomState,
    conv: NonNullable<WatcherPhoneService['conversationCache']>,
    thread: PhoneThreadLookup,
  ): WatcherPhoneState['receiptGroups'] {
    const watcherThreadId = room.current?.target.threadId
    const receiptsEmpty = room.receipts.length === 0
    const requestsEmpty = room.requests.length === 0
    const canReuseReceipts = receiptsEmpty || isImmutableList(room.receipts)
    const canReuseRequests = requestsEmpty || isImmutableList(room.requests)
    const cached = this.receiptGroupsCache
    if (cached && canReuseReceipts && canReuseRequests
      && cached.watcherThreadId === watcherThreadId
      && (receiptsEmpty ? cached.receiptsEmpty : cached.receipts === room.receipts)
      && (requestsEmpty ? cached.requestsEmpty : cached.requests === room.requests)
      && cached.recalled === room.recalled
      && cached.structureVersion === conv.structureVersion) {
      let titlesMatch = true
      for (let i = 0; i < cached.targets.length; i++) {
        const entry = cached.targets[i]!
        const worker = thread(entry.target)
        if ((worker?.title ?? 'Unavailable thread') !== entry.title || (worker?.providerId ?? null) !== entry.provider) {
          titlesMatch = false
          break
        }
      }
      if (titlesMatch) return cached.groups
    }
    const messages = conv.conversation.messages
    const earlierAvailable = conv.conversation.earlierAvailable
    const { messageIndex, oldestMessageAt } = conv
    const receiptGroups: WatcherPhoneState['receiptGroups'] = []
    const receiptGroupIndex = new Map<string, WatcherPhoneState['receiptGroups'][number]>()
    const seenTargets = new Map<string, { readonly target: WatcherThreadTarget; readonly title: string; readonly provider: string | null }>()
    const shown = this.phoneReceipts(room)
    for (const operation of shown.receipts) {
      const request = shown.request(operation.requestId)
      if (!request || request.watcher.threadId !== room.current?.target.threadId) continue
      // Use the retained conversation's actual assistant message at this operation's time. Missing history
      // stays an unattached receipt; a root user-message reference is never presented as an assistant reply.
      const rootIndex = messageIndex.get(request.rootUserMessageId) ?? -1
      // Prune orphaned receipts from before the 200-message conversation window so the phone neither downloads
      // nor renders hundreds of stale unattached receipt cards above the oldest visible message.
      if (messages.length > 0 && rootIndex < 0) {
        const opTime = Date.parse(operation.createdAt)
        if (Number.isFinite(oldestMessageAt) && Number.isFinite(opTime) && opTime < oldestMessageAt) continue
        if (earlierAvailable && !request.rootUserMessageId.startsWith('standing:') && request.state !== 'active') continue
      }
      const replyMessageId = matchReceiptReplyMessageId(messages, rootIndex, operation.createdAt)
      const groupKey = `${request.id}\0${replyMessageId ?? ''}`
      let group = receiptGroupIndex.get(groupKey)
      if (!group) {
        group = { requestId: request.id, replyMessageId, rows: [] }
        receiptGroups.push(group)
        receiptGroupIndex.set(groupKey, group)
      }
      const worker = thread(operation.target)
      const title = worker?.title ?? 'Unavailable thread'
      const provider = worker?.providerId ?? null
      const targetKey = `${operation.target.hostId}\n${operation.target.threadId}`
      if (!seenTargets.has(targetKey)) seenTargets.set(targetKey, { target: operation.target, title, provider })
      const previousRow = group.rows.findIndex(row => row.target.hostId === operation.target.hostId && row.target.threadId === operation.target.threadId)
      if (previousRow >= 0) group.rows.splice(previousRow, 1)
      group.rows.push({ operationId: operation.id, target: operation.target, title,
        provider, action: operation.action, deliveryState: operation.deliveryState,
        createdAt: operation.createdAt, updatedAt: operation.updatedAt,
        ...(operation.delivery ? { delivery: operation.delivery } : {}), ...(operation.refusalCode ? { refusalCode: operation.refusalCode } : {}),
        ...(operation.outcome ? { outcome: operation.outcome } : {}) })
    }
    const validated = freezeCached(PHONE_SCHEMAS.receiptGroups.parse(receiptGroups))
    if (canReuseReceipts && canReuseRequests) {
      this.receiptGroupsCache = {
        watcherThreadId,
        receipts: room.receipts,
        receiptsEmpty,
        requests: room.requests,
        requestsEmpty,
        recalled: room.recalled,
        structureVersion: conv.structureVersion,
        targets: [...seenTargets.values()],
        groups: validated,
      }
    } else {
      this.receiptGroupsCache = undefined
    }
    return validated
  }
  /** Whether a phone may be offered the machines line: only with Work across machines on (#1032). */
  get offersMachines(): boolean { return this.machinesOn }
  /** Reads every machine afresh, for a phone whose user opened a machine's numbers or whose Watcher placed work. */
  async readMachines(): Promise<void> { if (this.machinesOn) await this.watcher.machines() }
  /**
   * The machines line for a phone (#1032): each machine as the desktop's line counts it, with its load as last read and,
   * for its panel, what the desktop's panel says. Threads are counted from each machine's own list, read in place.
   */
  machines(): WatcherPhoneMachines {
    const listed = this.watcher.lastMachines(), localId = this.control.hostId()
    const paired = this.watcher.pairedMachines()
    const working = new Map<string, number>([[THIS_COMPUTER, countMachineWorkingThreads(this.watcher.machineThreads(localId ?? ''))]])
    for (const host of paired) working.set(host.hostId, countMachineWorkingThreads(this.watcher.machineThreads(host.hostId)))
    const entries = machineEntries(listed?.machines ?? null, working, listed?.newWorkersStart, paired)
    const now = Date.now()
    const rows = entries.map(entry => {
      const hostId = entry.thisComputer ? localId ?? entry.hostId : entry.hostId
      const machine = entry.machine, load = machine?.load ?? null
      const threads: WatcherPhoneMachines['rows'][number]['threads'] = []
      if (entry.connected) {
        const list = this.watcher.machineThreads(hostId)
        for (const thread of list) {
          if (threads.length >= WATCHER_PHONE_MACHINE_THREADS_MAX) break
          if (thread.kind === 'watcher' || thread.kind === 'watcher-history' || !isThreadTurnRunning(thread)) continue
          // Who started each thread shown comes from an index of Watcher's record, not a walk of its history.
          const who = this.watcher.startedByWatcher(hostId, thread.id) ? 'Watcher'
            : thread.delegatedBy !== undefined ? `delegated by ${list.find(row => row.id === thread.delegatedBy)?.title ?? 'another thread'}` : 'your thread'
          threads.push({ title: thread.title, who })
        }
      }
      return { hostId, name: entry.name, thisComputer: entry.thisComputer, connected: entry.connected, working: entry.working, starting: entry.starting,
        isDefault: entry.isDefault, cpuState: machine === null ? null : machine.cpuState ?? 'unknown', memoryState: machine === null ? null : machine.memoryState ?? 'unknown',
        system: machine === null ? null : systemWords(machine), logicalCpuCount: machine?.facts?.logicalCpuCount ?? null, totalMemoryBytes: machine?.facts?.totalMemoryBytes ?? null,
        cpuBusyPercent: load?.cpuBusyPercent ?? null, windowMs: load?.windowMs ?? null, availableMemoryBytes: load?.availableMemoryBytes ?? null,
        loadObservedAt: load?.observedAt ?? null, unknownWhy: unknownWhy(entry, now), threads }
    })
    return watcherPhoneMachinesSchema.parse({ readAt: listed?.observedAt ?? null, rows })
  }
  /**
   * `standing`: whether this phone negotiated Watcher management, and with it knows standing watches. `steer`: whether it
   * negotiated steering, and with it is shown whether Watcher's provider steers and the follow-ups waiting for Watcher (#1229).
   */
  state(mayAnswer: boolean, standing = true, steer = false): WatcherPhoneState {
    const room = this.watcher.state(), snapshot = this.watcher.phoneSnapshot(), starts = this.watcher.startsInFlight()
    const thread = this.threadLookup(snapshot)
    const current = room.current ? thread(room.current.target) : undefined
    const phoneResult = current && this.control.watcherPhoneDetail ? this.control.watcherPhoneDetail(current.id) : null
    const fallbackDetail = current && !this.control.watcherPhoneDetail ? this.control.threadDetail(current.id) : null
    // The coordinator's detail already shows Watcher's messages as typed: an older one's routing footer is off it.
    // A message's photos go as the detail marks them, with no bytes: the phone asks for each through `preview` below.
    const conv = this.phoneConversation(phoneResult, fallbackDetail)
    const receiptGroups = this.phoneReceiptGroups(room, conv, thread)
    // Main's own mark, as the room and the Threads page read it: a standing watch, or taking part in an active request.
    // A phone from before standing watches says a send there takes the thread over, which holds only for a thread watched
    // for a request alone: it is shown those, watched as it always counted them, and nothing of standing watches. A thread
    // under a standing watch is left off its page rather than called watched or no longer watched.
    const own = room.current
    const activeRequests = standing ? undefined : this.activeRequestIds(room.requests, own)
    let standingSet: Set<string> | undefined
    if (!standing && room.standingWatches?.length) {
      standingSet = new Set()
      for (const watch of room.standingWatches) standingSet.add(`${watch.target.hostId}\n${watch.target.threadId}`)
    }
    const rows = standing ? room.watchedThreads : room.watchedThreads.filter(row => row.participation.length > 0
      && !standingSet?.has(`${row.target.hostId}\n${row.target.threadId}`))
    const watched = (row: typeof rows[number]): boolean => standing ? isWatchedRow(row, room.requests) : takesPartInActiveRequest(row.participation, activeRequests!)
    const rowOwners: (AgentThread | undefined)[] = new Array(rows.length)
    const builtWatched: WatcherPhoneState['watchedThreads'] = rows.map((row, index) => {
      const owner = thread(row.target)
      rowOwners[index] = owner
      return { target: row.target, title: row.title,
        provider: owner?.providerId ?? null, status: row.status, connected: row.connected,
        watched: watched(row), ...(standing ? { paused: row.paused } : {}),
        takenOver: row.participation.some(part => part.state === 'taken-over'), backgroundWorkCount: row.backgroundWorkCount }
    })
    const prevWatched = this.watchedThreadsCache.get(standing)
    const watchedThreads = prevWatched && sameWatchedRows(builtWatched, prevWatched)
      ? prevWatched
      : freezeCached(PHONE_SCHEMAS.watchedThreads.parse(builtWatched))
    if (watchedThreads !== prevWatched) this.watchedThreadsCache.set(standing, watchedThreads)

    const needsYouKey = `${mayAnswer ? 1 : 0}${standing ? 1 : 0}`
    const prevNeedsYou = this.needsYouCache.get(needsYouKey)
    const watcher = current
    const questions = room.questions
    let needsYou: WatcherPhoneState['needsYou']
    let anyCardSource = false
    const targetEntries: { readonly target: WatcherThreadTarget; readonly owner: AgentThread | undefined; readonly connected: boolean; readonly requests: AgentThread['requests'] | undefined }[] = []
    for (let i = 0; i < rows.length; i++) {
      if (!watchedThreads[i]!.watched) continue
      const owner = rowOwners[i], connected = Boolean(owner?.clientConnected), requests = owner?.requests
      if (requests?.length) anyCardSource = true
      targetEntries.push({ target: rows[i]!.target, owner, connected, requests })
    }
    if (own) {
      const connected = Boolean(watcher?.clientConnected), requests = watcher?.requests
      if (requests?.length) anyCardSource = true
      targetEntries.push({ target: own.target, owner: watcher, connected, requests })
    }
    const openQuestions = own ? this.openWatcherQuestions(questions) : EMPTY_OPEN_QUESTIONS
    if (openQuestions.length) anyCardSource = true
    if (!anyCardSource) {
      this.needsYouCache.delete(needsYouKey)
      needsYou = EMPTY_NEEDS_YOU
    } else {
      const cards = targetEntries.flatMap(({ target, owner, connected, requests }) => (requests ?? []).map(request => ({
        target, title: owner!.title, provider: owner?.providerId ?? null,
        // The provider's own display card, with no tool-call identity or undisplayed retry marker.
        request: { id: request.id, kind: request.kind, text: request.text, options: request.options,
          ...(request.questions ? { questions: request.questions.map(question => ({ ...question, options: question.options.map(({ preview: _preview, ...option }) => { void _preview; return option }) })) } : {}),
          ...(request.permissionChoices ? { permissionChoices: request.permissionChoices } : {}),
          ...(request.context ? { context: { toolName: request.context.toolName, command: request.context.command,
            cwd: request.context.cwd, summary: request.context.summary, summaryAsk: request.context.summaryAsk, action: request.context.action, target: request.context.target, details: request.context.details } } : {}), ...(request.delivery ? { delivery: request.delivery } : {}) },
        connected, mayAnswer: mayAnswer && connected && target.hostId === snapshot.hostId })))
      // Watcher's own questions (#2228), as the ordinary card the phone already answers: its answer reaches Watcher's service.
      const asked = own && openQuestions.length ? openQuestions.map(question => ({ target: own.target, title: watcher?.title ?? 'Watcher',
        provider: watcher?.providerId ?? null, request: watcherQuestionRequest(question), connected: true, mayAnswer: mayAnswer && own.target.hostId === snapshot.hostId })) : []
      const builtCards = [...cards, ...asked]
      if (prevNeedsYou && sameJsonValue(builtCards, prevNeedsYou)) {
        needsYou = prevNeedsYou
      } else {
        needsYou = freezeCached(PHONE_SCHEMAS.needsYou.parse(builtCards))
        this.needsYouCache.set(needsYouKey, needsYou)
      }
    }

    const rawHostId = this.control.hostId()!
    const hostId = this.validatedHostId !== undefined && this.validatedHostId === rawHostId
      ? rawHostId
      : (this.validatedHostId = PHONE_SCHEMAS.hostId.parse(rawHostId))
    const rawCurrent: WatcherPhoneState['current'] = room.current && room.currentOptions ? {
      target: room.current.target, provider: room.current.provider, modelId: room.currentOptions.modelId,
      reasoningEffort: room.currentOptions.reasoningEffort, runtimeMode: room.currentOptions.runtimeMode,
      status: room.currentOptions.status, connected: room.currentOptions.connected, speed: room.currentOptions.speed ?? null,
      ...(steer ? { steers: current ? this.control.watcherPhoneTurn(current.id).steers : false } : {}) } : null
    const prevCurrent = this.currentCache.get(steer)
    const validatedCurrent = prevCurrent !== undefined && samePhoneCurrent(rawCurrent, prevCurrent)
      ? prevCurrent
      : freezeCached(PHONE_SCHEMAS.current.parse(rawCurrent))
    if (validatedCurrent !== prevCurrent) this.currentCache.set(steer, validatedCurrent)

    // The deliveries alone, read without copying every thread: this runs for each phone on every update.
    const rawDeliveries = this.control.watcherSendRecords().deliveries
    const builtDeliveries = current
      ? rawDeliveries.filter(row => row.threadId === current.id).map(row => ({ draftId: row.draftId, status: row.status }))
      : EMPTY_DELIVERIES
    const draftDeliveries = builtDeliveries.length === 0
      ? EMPTY_DELIVERIES
      : sameDeliveries(builtDeliveries, this.validatedDeliveries)
        ? this.validatedDeliveries
        : (this.validatedDeliveries = freezeCached(PHONE_SCHEMAS.draftDeliveries.parse(builtDeliveries)!))

    let followups: WatcherPhoneState['followups']
    if (steer) {
      const builtFollowups = current
        ? this.control.watcherFollowups(current.id).slice(0, WATCHER_PHONE_FOLLOWUPS_MAX).map(item => ({ itemId: item.id, draftId: item.draftId, text: item.text, status: item.status }))
        : EMPTY_FOLLOWUPS
      followups = builtFollowups.length === 0
        ? EMPTY_FOLLOWUPS
        : sameFollowups(builtFollowups, this.validatedFollowups)
          ? this.validatedFollowups
          : (this.validatedFollowups = freezeCached(PHONE_SCHEMAS.followups.parse(builtFollowups)!))
    }

    let standingWatches: WatcherPhoneState['standingWatches']
    if (standing && room.standingWatches !== undefined) {
      if (room.standingWatches.length === 0) {
        standingWatches = EMPTY_STANDING_WATCHES
      } else if (this.validatedStandingWatches?.value !== undefined
        && sameStandingWatches(room.standingWatches, this.validatedStandingWatches.value)) {
        standingWatches = this.validatedStandingWatches.value
      } else {
        standingWatches = freezeCached(PHONE_SCHEMAS.standingWatches.parse(room.standingWatches))
        this.validatedStandingWatches = { source: room.standingWatches, value: standingWatches }
      }
    }

    let ownChanges: WatcherPhoneState['ownChanges']
    if (room.ownChanges !== undefined) {
      if (room.ownChanges.length === 0) ownChanges = EMPTY_OWN_CHANGES
      else if (this.validatedOwnChanges?.source === room.ownChanges && isImmutableList(room.ownChanges)) ownChanges = this.validatedOwnChanges.value
      else {
        ownChanges = freezeCached(PHONE_SCHEMAS.ownChanges.parse(room.ownChanges))
        this.validatedOwnChanges = { source: room.ownChanges, value: ownChanges }
      }
    }

    let nextTurnOptions: WatcherPhoneState['nextTurnOptions']
    if (room.nextTurnOptions !== undefined) {
      if (this.validatedNextTurnOptions?.value !== undefined && sameJsonValue(room.nextTurnOptions, this.validatedNextTurnOptions.value)) {
        nextTurnOptions = this.validatedNextTurnOptions.value
      } else {
        nextTurnOptions = freezeCached(PHONE_SCHEMAS.nextTurnOptions.parse(room.nextTurnOptions))
        this.validatedNextTurnOptions = { source: room.nextTurnOptions, value: nextTurnOptions }
      }
    }

    const runtimeMode = room.runtimeMode === undefined
      ? undefined
      : room.runtimeMode === this.validatedRuntimeMode
        ? this.validatedRuntimeMode
        : (this.validatedRuntimeMode = PHONE_SCHEMAS.runtimeMode.parse(room.runtimeMode))
    const newWatcher = room.newWatcher === undefined
      ? undefined
      : this.validatedNewWatcher !== undefined && sameJsonValue(room.newWatcher, this.validatedNewWatcher)
        ? this.validatedNewWatcher
        : (this.validatedNewWatcher = freezeCached(PHONE_SCHEMAS.newWatcher.parse(room.newWatcher)))
    const inFlight = Math.min(starts, WATCHER_PHONE_LEGACY_LIMIT - 1)
    if (!Number.isInteger(inFlight) || inFlight < 0) PHONE_SCHEMAS.inFlight.parse(inFlight)
    const recoveryNotice = room.recoveryNotice === null || typeof room.recoveryNotice === 'string'
      ? room.recoveryNotice : PHONE_SCHEMAS.recoveryNotice.parse(room.recoveryNotice)
    const observedAt = typeof room.observedAt === 'string' ? room.observedAt : PHONE_SCHEMAS.observedAt.parse(room.observedAt)

    return {
      hostId,
      current: validatedCurrent,
      conversation: conv.conversation,
      draftDeliveries,
      runtimeMode,
      ...(standing ? { standingWatches } : {}),
      ownChanges,
      // Host protocol version 1 requires a count and a limit of one to eight. The limit is gone (#1183): an iPhone that
      // negotiated Watcher management shows neither, and an older one draws them as "3 of 8 watched" and how many more
      // can start. It is sent the highest limit it accepts and the true count up to one below it, so its meter stays right
      // for seven or fewer and never says Watcher starts nothing new.
      receiptGroups,
      watchedThreads,
      needsYou,
      inFlight,
      inFlightLimit: WATCHER_PHONE_LEGACY_LIMIT,
      takeovers: this.takeovers(room, thread),
      // What goes next, after Watcher's turn: the user's own follow-ups, read from the queue without copying it (#1229).
      ...(steer ? { followups } : {}),
      // Watcher working is its own turn, a news turn included, as the desktop shows it. A thread it started says its own
      // status under Watched: counted here, a few long-running workers kept the phone saying Working while Watcher was idle.
      working: room.currentOptions?.status === 'running',
      recoveryNotice,
      observedAt,
      // Watcher's box (October 31, 2026): words and flags the room already holds, nothing read afresh.
      ...(newWatcher !== undefined ? { newWatcher } : {}),
      handoverOffered: Boolean(room.handover),
      replaced: room.history.length > 0,
      ...(nextTurnOptions !== undefined ? { nextTurnOptions } : {}),
    }
  }
  /** The newest takeover lines, as many as the page carries receipts, each titled via the O(1) snapshot index. */
  private takeovers(room: ReturnType<WatcherService['state']>, thread: PhoneThreadLookup): NonNullable<WatcherPhoneState['takeovers']> {
    const watcherKey = room.current ? `${room.current.target.hostId}\n${room.current.target.threadId}` : ''
    const requestsEmpty = room.requests.length === 0
    const canReuseRequests = requestsEmpty || isImmutableList(room.requests)
    let lines: readonly WatcherTakeover[]
    if (canReuseRequests && this.takeoverLinesCache
      && this.takeoverLinesCache.watcherKey === watcherKey
      && (requestsEmpty ? this.takeoverLinesCache.requestsEmpty : this.takeoverLinesCache.requests === room.requests)
      && this.takeoverLinesCache.recalled === room.recalled) {
      lines = this.takeoverLinesCache.lines
    } else {
      let merged = watcherTakeovers(room).slice(-WATCHER_PHONE_TAKEOVERS_MAX)
      // Takeover lines Watcher's conversation shown back recalled (#1759), oldest, while there is room under the cap; a line
      // the room carries too goes once. Bounded by the cap, however much was read back.
      const recalled = this.recalledTakeovers(room)
      if (recalled?.length && merged.length < WATCHER_PHONE_TAKEOVERS_MAX) {
        const lineKey = (line: WatcherTakeover): string => `${line.target.hostId}\n${line.target.threadId}\n${line.at}`
        const own = new Set(merged.map(lineKey)), older: WatcherTakeover[] = []
        for (let index = recalled.length - 1; index >= 0 && older.length + merged.length < WATCHER_PHONE_TAKEOVERS_MAX; index--) if (!own.has(lineKey(recalled[index]!))) older.push(recalled[index]!)
        merged = [...older.reverse(), ...merged].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      }
      lines = merged
      if (canReuseRequests) {
        this.takeoverLinesCache = { watcherKey, requests: room.requests, requestsEmpty, recalled: room.recalled, lines }
      } else {
        this.takeoverLinesCache = undefined
      }
    }
    if (lines.length === 0) return EMPTY_TAKEOVERS
    const cached = this.takeoversCache
    if (cached && cached.lines === lines) {
      let titlesMatch = true
      for (let i = 0; i < cached.targets.length; i++) {
        const entry = cached.targets[i]!
        if ((thread(entry.target)?.title ?? 'Unavailable thread') !== entry.title) { titlesMatch = false; break }
      }
      if (titlesMatch) return cached.takeovers
    }
    const seenTargets = new Map<string, { readonly target: WatcherThreadTarget; readonly title: string }>()
    const titled = lines.map(line => {
      const title = thread(line.target)?.title ?? 'Unavailable thread'
      const key = `${line.target.hostId}\n${line.target.threadId}`
      if (!seenTargets.has(key)) seenTargets.set(key, { target: line.target, title })
      return { target: line.target, title, at: line.at }
    })
    const validated = freezeCached(PHONE_SCHEMAS.takeovers.parse(titled)!)
    this.takeoversCache = { lines, targets: [...seenTargets.values()], takeovers: validated }
    return validated
  }
  async send(request: WatcherPhoneSend, client: ClientIdentity, guard: () => void, mayAnswer: () => boolean, standing = true, steer = false): Promise<WatcherPhoneSendResult> {
    if (request.origin.clientId !== client.clientId || request.origin.hostId !== this.control.hostId() || client.transport !== 'socket') {
      return watcherRefusal('INVALID_INPUT', 'This instruction does not belong to this phone and computer. Nothing was sent.')
    }
    const threadId = request.target.threadId
    const check = () => {
      guard()
      const current = this.watcher.state().current
      if (!current || current.target.hostId !== request.target.hostId || current.target.threadId !== threadId
        || !this.watcher.isCurrent(threadId)) throw new Error('Watcher changed. Nothing was sent. Refresh Watcher before sending again.')
      this.watcher.guardPhoneSend(threadId)
    }
    const origin: WatcherCommandOrigin = { phoneOrigin: request.origin, guard: check }
    const phone = { ...client, selectedThreadId: threadId }
    const sent = (): WatcherPhoneSendResult => ({ status: 'ok', draftId: request.draftId, state: this.state(mayAnswer(), standing, steer) })
    // A phone that negotiated steering steers into Watcher's running turn, or queues the message to go next (#1229).
    const steers = request.delivery === 'steer'
    const waitingOnCard = () => Boolean(this.control.watcherSnapshot().threads.find(row => row.id === threadId)?.requests.length)
    try {
      check()
      // The send the user made with the handover strip standing carries the handover; one it can no longer carry is
      // refused, with nothing sent, rather than going without it.
      if (request.handover) {
        const taken = this.watcher.continueWithHandover({ draftId: request.draftId })
        if (taken.status === 'refused') return taken
      }
      if (waitingOnCard() || (steers && this.control.watcherPhoneTurn(threadId).running)) return await this.whileWorking(request, origin, phone, sent)
      const result = await this.control.commandFromWatcherPhone({ type: 'send', draft: { threadId,
        draftId: request.draftId, text: request.text, attachments: request.images ?? [], binding: { requestId: null, questionsDigest: null } } }, origin, phone)
      if (!result.error) return sent()
      // Watcher began a turn or asked a question between the check and the send, which sent nothing: steer or queue.
      if ((waitingOnCard() || (steers && this.control.watcherPhoneTurn(threadId).running)) && this.control.watcherPhoneDraftUnsent(threadId, request.draftId)) {
        return await this.whileWorking(request, origin, phone, sent)
      }
      return this.refused(result.error, threadId, request.draftId)
    } catch { return watcherRefusal('TARGET_CHANGED', 'Watcher changed or is unavailable. Nothing new was sent. Refresh Watcher and review its request cards.', true) }
  }
  /**
   * The user's message from the phone while Watcher works (#1229, Zach's pick B). It steers into Watcher's running turn,
   * under the desktop's rules (#1188): Watcher's own dispatch joins it to the request that turn answers, or opens one of its
   * own. While a card waits it only queues: a message never answers the card. When Watcher's provider takes no steer,
   * or the steer surely did not go, as when the turn ended first, it goes
   * next as its own turn, from Watcher's queue, and takes a request of its own when it is delivered, as an idle Send
   * would. A steer that may have gone is never queued too: it is refused, unconfirmed, and the page says where it stands.
   */
  private async whileWorking(request: WatcherPhoneSend, origin: WatcherCommandOrigin, client: ClientIdentity,
    sent: () => WatcherPhoneSendResult): Promise<WatcherPhoneSendResult> {
    const { draftId, text } = request, threadId = request.target.threadId
    // The photos go with the words however they go.
    const photos = request.images ? { attachments: request.images } : {}
    const waitingOnCard = this.control.watcherSnapshot().threads.find(row => row.id === threadId)?.requests.length
    if (!waitingOnCard && this.control.watcherPhoneTurn(threadId).steers) {
      const steered = await this.control.commandFromWatcherPhone({ type: 'steer', threadId, draftId, text, ...photos }, origin, client)
      if (!steered.error) return sent()
      if (!this.control.watcherPhoneDraftUnsent(threadId, draftId)) return this.refused(steered.error, threadId, draftId)
    }
    const queued = await this.control.commandFromWatcherPhone({ type: 'queue-followup', threadId, draftId, text, ...photos }, origin, client)
    return queued.error ? this.refused(queued.error, threadId, draftId) : sent()
  }
  /**
   * One photo of a message in the current Watcher's conversation, as `preview` answers for a thread: null for any other
   * Watcher, or a photo Sotto keeps no copy of. Watcher's thread is hidden from the phone's own reads.
   */
  async preview(request: WatcherPhonePreview): Promise<AgentAttachmentPreviewResult> {
    const { hostId, threadId } = request.target
    if (hostId !== this.control.hostId() || !this.watcher.isCurrent(threadId)) return null
    return await this.control.attachmentPreview({ threadId, messageId: request.messageId, attachmentId: request.attachmentId })
  }
  /** Why a phone's message did not go, in words for the phone: never sent twice, and the words stay on the phone. */
  private refused(error: string, threadId: string, draftId: string): WatcherRefusal {
    if (!this.control.watcherPhoneDraftUnsent(threadId, draftId)) {
      return watcherRefusal('DELIVERY_UNCERTAIN', 'Watcher didn’t confirm your message. Check the conversation before you send it again.', true)
    }
    if (this.control.watcherPhoneTurn(threadId).running) {
      return watcherRefusal('THREAD_BUSY', 'Watcher is working, so your message wasn’t sent. Your words are kept on the phone. Send them again when it finishes.', true)
    }
    return watcherRefusal('PROVIDER_UNAVAILABLE', plainWords(error) ? error
      : 'Watcher could not take this instruction. Your text is kept on the phone. Refresh Watcher and check its delivery before trying again.', true)
  }
  /**
   * Takes one of the user's follow-ups out of Watcher's queue before it goes, through the coordinator's own Remove, from
   * the phone that negotiated steering (#1229). One already gone, delivered or removed elsewhere, leaves nothing to do.
   */
  async removeFollowup(request: WatcherPhoneRemoveFollowup, client: ClientIdentity, guard: () => void, mayAnswer: () => boolean, standing = true): Promise<WatcherPhoneResult> {
    const hostId = this.control.hostId()
    if (client.transport !== 'socket' || !hostId) return watcherRefusal('INVALID_INPUT', 'Watcher phone controls need a paired phone connection.')
    const threadId = request.target.threadId
    const check = () => {
      guard()
      const current = this.watcher.state().current
      if (!current || current.target.hostId !== request.target.hostId || current.target.threadId !== threadId
        || !this.watcher.isCurrent(threadId)) throw new Error('Watcher changed. Nothing was removed. Refresh Watcher.')
    }
    const waiting = () => this.control.watcherFollowups(threadId).find(item => item.id === request.itemId)
    try {
      check()
      const item = waiting()
      if (!item) return this.get(mayAnswer(), standing, true)
      if (item.status === 'dispatching' || item.status === 'uncertain') {
        return watcherRefusal('THREAD_BUSY', 'This message is already on its way to Watcher. Nothing was removed.', false)
      }
      const result = await this.control.commandFromWatcherPhone({ type: 'remove-followup', threadId, itemId: request.itemId },
        { phoneOrigin: { kind: 'phone', hostId, clientId: client.clientId }, guard: check }, { ...client, selectedThreadId: threadId })
      // The coordinator's words may be a file system's; the phone is told what became of its message instead.
      if (result.error && waiting()) return watcherRefusal('PROVIDER_UNAVAILABLE', 'Your message wasn’t removed. It’s still waiting for Watcher. Try again.', true)
      return this.get(mayAnswer(), standing, true)
    } catch { return watcherRefusal('TARGET_CHANGED', 'Watcher changed or is unavailable. Nothing was removed. Refresh Watcher.', true) }
  }
  answer(command: Extract<AgentCommand, { type: 'answer' }>, client: ClientIdentity, decisionId: string, guard: () => void) {
    return this.control.answerWatcherPhoneCard(command, client, decisionId, guard)
  }
  prepareStop(client: ClientIdentity): WatcherPhonePrepareStopResult {
    const preview = this.watcher.prepareStopAll(client.clientId)
    if (preview.status === 'refused') return preview
    const state = this.state(false)
    return { ...preview, targets: preview.targets.map(target => ({ ...target,
      title: state.watchedThreads.find(row => row.target.hostId === target.hostId && row.target.threadId === target.threadId)?.title ?? 'Unavailable thread',
      provider: state.watchedThreads.find(row => row.target.hostId === target.hostId && row.target.threadId === target.threadId)?.provider ?? null })) }
  }
  async stop(confirmationId: string, client: ClientIdentity, guard: () => void, mayAnswer: () => boolean, standing = true, steer = false): Promise<WatcherPhoneStopResult> {
    guard()
    const result = await this.watcher.stopAll(confirmationId, guard, client.clientId)
    return result.status === 'refused' ? result : { status: 'ok', state: this.state(mayAnswer(), standing, steer), results: result.results }
  }
  currentThreadId(): string | undefined { return this.watcher.state().current?.target.threadId }
  /**
   * Watcher's box from the phone (Zach, October 31, 2026), as the desktop's composer does each: its model, effort or speed
   * through the room's own open, another provider's model starting a new Watcher; New Watcher; Stop on Watcher's own turn;
   * and putting the handover offer away. Each names the current Watcher, and a change meant for one that has since been
   * replaced changes nothing. A new Watcher keeps the saved permission mode, but the same mode lets another provider do
   * more (Cursor edits without asking where Codex only reads), so moving Watcher to another provider needs this phone's
   * answers grant, as a mode that acts without asking does.
   */
  async compose(action: 'open' | 'new' | 'stop-turn' | 'dismiss-handover', request: WatcherPhoneOpen | WatcherPhoneCurrent,
    client: ClientIdentity, guard: () => void, mayAnswer: () => boolean, steer = false): Promise<WatcherPhoneResult> {
    const hostId = this.control.hostId()
    if (client.transport !== 'socket' || !hostId) return watcherRefusal('INVALID_INPUT', 'Watcher phone controls need a paired phone connection.')
    const threadId = request.target.threadId
    const moves = action === 'open' && (request as WatcherPhoneOpen).provider !== this.watcher.state().current?.provider
    if (moves && !mayAnswer()) {
      return watcherRefusal('PERMISSION_TOO_WIDE', 'This phone can’t answer on this computer, so it can’t move Watcher to another provider, whose permissions differ. Nothing changed. Change Watcher’s provider in Sotto on this computer.')
    }
    const check = () => {
      guard()
      const current = this.watcher.state().current
      if (!current || current.target.hostId !== request.target.hostId || current.target.threadId !== threadId
        || !this.watcher.isCurrent(threadId)) throw new Error('Watcher changed.')
      if (moves && !mayAnswer()) throw new Error('This phone no longer has permission to move Watcher to another provider.')
    }
    try { check() } catch { return watcherRefusal('TARGET_CHANGED', 'Watcher changed, so nothing was changed. Check Watcher’s page and try again.', true) }
    const refusal = await this.composeOne(action, request, client, hostId, check)
    guard()
    return refusal ?? this.get(mayAnswer(), true, steer)
  }
  /** The change itself, answered with main's refusal, or null once it took. */
  private async composeOne(action: 'open' | 'new' | 'stop-turn' | 'dismiss-handover', request: WatcherPhoneOpen | WatcherPhoneCurrent,
    client: ClientIdentity, hostId: string, check: () => void): Promise<WatcherRefusal | null> {
    const refused = (result: { status: string }): WatcherRefusal | null => result.status === 'refused' ? result as WatcherRefusal : null
    if (action === 'open') {
      const { target: _target, ...choice } = request as WatcherPhoneOpen; void _target
      return refused(await this.watcher.open(choice, check))
    }
    if (action === 'new') return refused(await this.watcher.startNew(check))
    if (action === 'dismiss-handover') return refused(this.watcher.dismissHandover())
    const threadId = request.target.threadId
    const stopped = await this.control.commandFromWatcherPhone({ type: 'interrupt', threadId },
      { phoneOrigin: { kind: 'phone', hostId, clientId: client.clientId }, guard: check }, { ...client, selectedThreadId: threadId })
    // A turn that ended on its own before the stop reached it is stopped all the same.
    return stopped.error && this.control.watcherPhoneTurn(threadId).running
      ? watcherRefusal('PROVIDER_UNAVAILABLE', 'Watcher’s turn didn’t stop. It’s still working. Try again.', true) : null
  }
  /** `steer`: whether this phone negotiated steering, so its page carries what only such a phone reads (#1229). */
  async manage(action: 'permission' | 'watch' | 'unwatch', request: WatcherSetPermissionRequest | WatcherWatchThreadRequest,
    client: ClientIdentity, guard: () => void, mayAnswer: () => boolean, steer = false): Promise<WatcherPhoneResult> {
    if (client.transport !== 'socket') return watcherRefusal('INVALID_INPUT', 'Watcher phone controls need a paired phone connection.')
    const permissionGrant = action === 'permission' && (request as WatcherSetPermissionRequest).runtimeMode !== 'approval-required'
    guard()
    if (permissionGrant && !mayAnswer()) return watcherRefusal('PERMISSION_TOO_WIDE', 'This phone can’t answer on this computer, so Watcher keeps asking first. Nothing changed. Change Watcher’s permissions in Sotto on this computer.')
    const check = () => {
      guard()
      if (permissionGrant && !mayAnswer()) throw new Error('This phone no longer has permission to change what Watcher may do without asking.')
    }
    const result = action === 'permission'
      ? await this.watcher.setPermission(request as WatcherSetPermissionRequest, check)
      : action === 'watch' ? await this.watcher.watchThread(request as WatcherWatchThreadRequest, check)
        : await this.watcher.unwatchThread(request as WatcherWatchThreadRequest, check)
    check()
    return result.status === 'refused' ? result : this.get(mayAnswer(), true, steer)
  }
  subscribe(listener: () => void): () => void { return this.watcher.subscribe(listener) }
  get(mayAnswer: boolean, standing = true, steer = false): WatcherPhoneResult { return { status: 'ok', state: this.state(mayAnswer, standing, steer) } }
  /**
   * A listener's answer to whether a paired phone is still paired and admitted, while it runs (#1229), or nothing for a
   * client it leaves to another listener. Returns the release.
   */
  useAdmission(admits: (clientId: string) => boolean | undefined): () => void { return this.control.useWatcherPhoneAdmission(admits) }
}
