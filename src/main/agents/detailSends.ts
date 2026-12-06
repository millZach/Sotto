import type { AgentActivity } from '../../shared/agentActivity'
import type { AgentHostSnapshot, AgentMessage, AgentState, AgentThread, AgentThreadDetail, AgentThreadDetailDelta, AgentThreadDetailUpdate } from '../../shared/agents'
import { applyAgentThreadDetailDelta, diffAgentThreadDetail, isAgentThreadDetailDelta, withAppendsWhole } from '../../shared/agentThreadDetail'
import { immutableActivities, isImmutableActivities } from './activitySnapshots'
import { clonePlainData } from './cloneHostSnapshot'

/** What detail sends need from the coordinator, which owns the threads and how their messages are presented. */
export interface DetailSendsContext {
  state(): Pick<AgentState, 'host'>
  threadById(threadId: string): AgentThread | undefined
  /** The activity a detail carries beside a thread's messages, as the host decides it. */
  paneActivities(thread: AgentThread): readonly AgentActivity[] | undefined
  /** A thread's messages as a window shows them. */
  presentedMessages(thread: AgentThread): readonly AgentMessage[]
  /** The revision a thread's detail stands at (`DetailRevisions`). */
  revision(thread: AgentThread, activities: readonly AgentActivity[] | undefined): number
  /** Read at each diff, so a signature swapped in later is the one used. */
  certifiedActivitySignature(): (record: AgentActivity) => string
  /** Puts the preview markers on a history's images. */
  decorate?(snapshot: AgentHostSnapshot): void
  /** Cheap stamp of live preview entries for one thread, so phone conversation reads skip cloning when unchanged. */
  previewStamp?(threadId: string): string
  /** Combined preview decorator and thread stamp source, preferred over separate callbacks when available. */
  previews?(): {
    decorate(snapshot: AgentHostSnapshot): void
    threadStamp(threadId: string): string
    messages(): Map<string, { readonly threadId: string; readonly messageId: string }>
  }
  /** Read at each use, as the coordinator reads it. */
  readonly dependencies: { readonly streamingPublishCost?: boolean }
}

/**
 * The thread details main sends its listeners, the window and each socket server, and what each was last sent: the
 * snapshot a delta is measured from and the revision it stands at. A listener is sent a delta from what it holds while a
 * thread changes, and the whole detail when no delta can say it. Which threads are shown, and how their messages read,
 * stay the coordinator's.
 */
export class DetailSends {
  /** Each detail listener, and whether it is sent appends (`AgentActivityAppend`) or every changed record whole. */
  private readonly detailListeners = new Map<(update: AgentThreadDetailUpdate) => void, { readonly appends: boolean }>()
  private readonly publishedDetail = new Map<string, number>()
  /**
   * The history each detail target was last sent, undecorated, to diff the next one against. Bounded by
   * the targets themselves: a thread that leaves the viewed set frees its snapshot on the next broadcast.
   */
  private readonly detailSnapshots = new Map<string, AgentThreadDetail>()
  /** Per thread, the messages whose preview markers moved since its listeners were sent them: each goes whole in the next delta. */
  private readonly redecorated = new Map<string, Set<string>>()
  /** Cached message-only detail for `WatcherPhoneService`, avoiding activity cloning and `detailSnapshots` side-effects at 20 Hz. */
  private phoneDetailCache: {
    readonly threadId: string
    readonly revision: number
    readonly presented: readonly AgentMessage[]
    readonly presentedLength: number
    readonly lastPresented: AgentMessage | undefined
    readonly earlierAvailable: boolean
    readonly previewStamp: string
    readonly detail: AgentThreadDetail
  } | undefined

  constructor(private readonly context: DetailSendsContext) {}

  private get state(): ReturnType<DetailSendsContext['state']> { return this.context.state() }
  private decorateHost(snapshot: AgentHostSnapshot): void {
    const previews = this.context.previews?.()
    if (previews) previews.decorate(snapshot)
    else this.context.decorate?.(snapshot)
  }
  private previewStampFor(threadId: string): string {
    const previews = this.context.previews?.()
    return previews ? previews.threadStamp(threadId) : (this.context.previewStamp?.(threadId) ?? '')
  }

  /** Whether anything listens for detail now. */
  get listening(): boolean { return this.detailListeners.size > 0 }
  /** Keeps what was sent only for the threads shown now. */
  keepOnly(targets: readonly string[]): void {
    for (const threadId of this.publishedDetail.keys()) if (!targets.includes(threadId)) this.publishedDetail.delete(threadId)
    for (const threadId of this.detailSnapshots.keys()) if (!targets.includes(threadId)) this.detailSnapshots.delete(threadId)
    for (const threadId of this.redecorated.keys()) if (!targets.includes(threadId)) this.redecorated.delete(threadId)
  }
  /**
   * The preview markers one message of a thread is shown with now, as text to compare, or undefined when the thread does
   * not hold it. Only that message's attachments are copied, and only for a send that carried some. The message is looked
   * for from the end, where a send's own is.
   */
  private markersOf(threadId: string, messageId: string): string | undefined {
    const thread = this.context.threadById(threadId), message = thread?.messages.findLast(item => item.id === messageId)
    if (!thread || !message) return undefined
    const shown = { ...message, ...(message.attachments ? { attachments: message.attachments.map(attachment => ({ ...attachment })) } : {}) }
    this.decorateHost({ ...this.state.host, threads: [{ ...thread, messages: [shown] }] })
    return JSON.stringify(shown.attachments ?? null)
  }
  /**
   * Runs `remember` against the preview store and marks every message whose preview markers changed — either this
   * message or an older one evicted under the size limit — for re-decoration on the next delta (#2699). Returns true
   * when any message moved so the coordinator publishes the change.
   */
  rememberPreviews(threadId: string, messageId: string, remember: () => void, onMoved: (threadId: string) => void): boolean {
    const previews = this.context.previews?.()
    const before = this.markersOf(threadId, messageId), kept = previews?.messages()
    remember()
    const moved: { readonly threadId: string; readonly messageId: string }[] = before !== undefined && this.markersOf(threadId, messageId) !== before ? [{ threadId, messageId }] : []
    if (kept && previews) {
      const still = previews.messages()
      for (const [key, gone] of kept) if (!still.has(key)) moved.push(gone)
    }
    for (const message of moved) { onMoved(message.threadId); this.redecorate(message.threadId, message.messageId) }
    return moved.length > 0
  }
  /**
   * A message's preview markers moved (#2699): the next delta carries it whole, decorated as it is then, at the new
   * revision the caller has made the thread stand at. A listener that holds it without its markers is sent them as any
   * other change, rather than the thread whole again at the revision it holds.
   */
  redecorate(threadId: string, messageId: string): void {
    if (this.phoneDetailCache?.threadId === threadId) this.phoneDetailCache = undefined
    if (!this.detailSnapshots.has(threadId)) return
    let messages = this.redecorated.get(threadId)
    if (!messages) this.redecorated.set(threadId, messages = new Set())
    messages.add(messageId)
  }
  /** History privacy changed: every listener is sent whole details next, without the markers. */
  privacyChanged(): void {
    this.publishedDetail.clear()
    this.detailSnapshots.clear()
    this.redecorated.clear()
    this.phoneDetailCache = undefined
  }
  /** Lets go of every listener and what was sent, on dispose. */
  close(): void {
    this.detailListeners.clear()
    this.detailSnapshots.clear()
    this.redecorated.clear()
    this.phoneDetailCache = undefined
  }
  /**
   * Message-only thread detail for `WatcherPhoneService.state()` at 20 Hz: reads `presentedMessages` and `revision`
   * without cloning `activities`, without calling `clonePlainData`, and without resetting window `detailSnapshots`.
   * Reuses the last decorated detail while `presented`, `revision`, `earlierAvailable`, and preview markers match.
   */
  phoneDetail(threadId: string): AgentThreadDetail | null {
    const thread = this.context.threadById(threadId)
    if (!thread) return null
    const pane = this.context.paneActivities(thread)
    const revision = this.context.revision(thread, pane)
    const presented = this.context.presentedMessages(thread)
    const presentedLength = presented.length
    const lastPresented = presentedLength > 0 ? presented[presentedLength - 1] : undefined
    const earlierAvailable = Boolean(thread.earlierAvailable)
    const previewStamp = this.previewStampFor(threadId)
    const cached = this.phoneDetailCache
    if (cached && cached.threadId === threadId && cached.revision === revision
      && cached.presented === presented && cached.presentedLength === presentedLength
      && cached.lastPresented === lastPresented && cached.earlierAvailable === earlierAvailable
      && cached.previewStamp === previewStamp) {
      return cached.detail
    }
    let hasAttachments = previewStamp.length > 0
    const canReusePrefix = cached !== undefined && cached.threadId === threadId
      && cached.previewStamp === previewStamp && cached.presented !== presented
    let decorateIndices: number[] | undefined
    const messages = presented.map((message, index) => {
      if (canReusePrefix && index < cached.presented.length && cached.presented[index] === message
        && !message.attachments?.length && samePlainMessage(cached.detail.messages[index]!, message)) {
        return cached.detail.messages[index]!
      }
      if (message.attachments?.length) {
        hasAttachments = true
        ;(decorateIndices ??= []).push(index)
        return { ...message, attachments: message.attachments.map(attachment => ({ ...attachment })) }
      }
      if (previewStamp.length > 0) (decorateIndices ??= []).push(index)
      return { ...message }
    })
    if (hasAttachments && decorateIndices?.length) {
      const toDecorate = decorateIndices.map(index => messages[index]!)
      this.decorateHost({ ...this.state.host, threads: [{ ...thread, messages: toDecorate }] })
    }
    const detail: AgentThreadDetail = { threadId, revision, messages, ...(earlierAvailable ? { earlierAvailable: true } : {}) }
    this.phoneDetailCache = { threadId, revision, presented, presentedLength, lastPresented, earlierAvailable, previewStamp, detail }
    return detail
  }
  /**
   * One thread's history — its messages and the activity beside them — for a window looking at it.
   * Handing out a whole detail also resets what the deltas that follow are measured from: a window that
   * asked for this one holds exactly this revision, so the next delta is the one that follows it.
   *
   * Every other listener still holds the revision last broadcast. When the thread has moved on since, a
   * change still waiting in the coalescing window is sent to them first, measured from what they hold,
   * so the reset never leaves them a delta they cannot apply and a read by one client never sets off a
   * whole read by another.
   */
  threadDetail(threadId: string): AgentThreadDetail | null {
    const thread = this.state.host.threads.find(item => item.id === threadId)
    if (!thread) return null
    const pane = this.context.paneActivities(thread)
    const revision = this.context.revision(thread, pane)
    if (this.detailListeners.size && this.detailSnapshots.has(threadId) && this.publishedDetail.get(threadId) !== revision) {
      const update = this.detailUpdate(thread, revision, pane)
      if (update) this.emitDetail(threadId, update)
    }
    return this.wholeDetail(thread, revision, pane)
  }
  /** The whole of a thread's history at a revision, which becomes the base the next delta is measured from. */
  private wholeDetail(thread: AgentThread, revision: number, pane = this.context.paneActivities(thread)): AgentThreadDetail {
    const threadId = thread.id
    const presented = this.context.presentedMessages(thread)
    // Copy containers once without re-serializing strings for the undecorated diff snapshot, then shallow-copy each
    // message and its attachment records for decoration (AttachmentPreviews only rewrites attachments and previews).
    const snapshotMessages = clonePlainData([...presented])
    const messages = snapshotMessages.map(message => message.attachments
      ? { ...message, attachments: message.attachments.map(attachment => ({ ...attachment })) }
      : { ...message })
    // Callers receive writable activity containers isolated from the certified baseline without re-serializing output strings.
    const activities = pane === undefined ? undefined : clonePlainData(pane) as AgentActivity[]
    // The snapshot is the undecorated history: decoration is a fact about the preview store rather than
    // about the thread, and diffing decorated against live would report every image message as changed.
    this.detailSnapshots.set(threadId, { threadId, revision, messages: snapshotMessages,
      ...(activities === undefined ? {} : { activities: this.context.dependencies.streamingPublishCost === true
        ? immutableActivities(pane!) : activities }) })
    this.publishedDetail.set(threadId, revision)
    this.redecorated.delete(threadId)
    this.decorateHost({ ...this.state.host, threads: [{ ...thread, messages }] })
    return { threadId, revision, messages, ...(activities === undefined ? {} : { activities }),
      ...(thread.earlierAvailable ? { earlierAvailable: true } : {}) }
  }
  /**
   * Hears every viewed thread's detail as it changes. `appends`: the listener applies `AgentActivityAppend`, so a record
   * whose output or text only grew is sent as the text it grew by. Only the main window's own stream asks for it; every
   * other listener, a socket server's among them, is sent every changed record whole.
   */
  subscribeThreadDetail(listener: (update: AgentThreadDetailUpdate) => void, options: { readonly appends?: boolean } = {}): () => void {
    this.detailListeners.set(listener, { appends: options.appends === true })
    return () => this.detailListeners.delete(listener)
  }
  /** Hands each detail listener `update`, every append in it as the record whole to one that is not sent appends. */
  private emitDetail(threadId: string, update: AgentThreadDetailUpdate): void {
    let whole: AgentThreadDetailUpdate | null | undefined
    for (const [listener, { appends }] of this.detailListeners) {
      if (appends || !isAgentThreadDetailDelta(update)) { listener(update); continue }
      if (whole === undefined) whole = withAppendsWhole(update, this.detailSnapshots.get(threadId)?.activities ?? [])
      // The snapshot the delta was applied to holds every record it appends to. Were one missing, the listener would miss
      // this update, its next delta would not follow, and it would read the thread whole, as after any update it missed.
      if (whole !== null) listener(whole)
    }
  }
  /**
   * Whether a thread whose detail a window holds has had an opening change: a newer message or activity
   * record at its end than the one the window was sent. Only the ends are compared, so a chunk added to a
   * message already sent is not one, and the check costs nothing like the diff the broadcast makes. The
   * workspace ahead of this sends at most two publishes a window, so this cuts a window short no more often.
   */
  watchedThreadOpened(): boolean {
    if (!this.detailListeners.size) return false
    for (const [threadId, held] of this.detailSnapshots) {
      const thread = this.context.threadById(threadId)
      if (!thread) continue
      if (thread.messages.at(-1)?.id !== held.messages.at(-1)?.id) return true
      const activities = this.context.paneActivities(thread)
      if (activities !== undefined && activities.at(-1)?.id !== held.activities?.at(-1)?.id) return true
    }
    return false
  }
  /** The delta from what this thread's window already holds, or the whole detail when no delta can say it. */
  detailUpdate(thread: AgentThread, revision: number, pane = this.context.paneActivities(thread)): AgentThreadDetailUpdate | null {
    const held = this.detailSnapshots.get(thread.id)
    if (held !== undefined) {
      const delta = diffAgentThreadDetail(held, { messages: this.context.presentedMessages(thread), activities: pane }, revision,
        this.context.dependencies.streamingPublishCost === true ? this.context.certifiedActivitySignature() : undefined)
      const advanced = delta === null ? null : applyAgentThreadDetailDelta(held, delta)
      if (delta !== null && advanced !== null) {
        // The pane's own records, when they are certified and in the order the delta reached: frozen, never edited, and the
        // records the next publish hands over, so its diff meets them by identity rather than by signature (#1248).
        if (this.context.dependencies.streamingPublishCost === true && advanced.activities && advanced.activities !== pane) advanced.activities = pane !== undefined
          && isImmutableActivities(pane) && pane.length === advanced.activities.length
          && pane.every((record, index) => record === advanced.activities![index] || record.id === advanced.activities![index]!.id)
          ? pane as AgentActivity[] : immutableActivities(advanced.activities)
        this.detailSnapshots.set(thread.id, advanced)
        this.publishedDetail.set(thread.id, revision)
        return this.decorateDetailDelta(thread, this.withRedecorated(thread, delta))
      }
    }
    return this.wholeDetail(thread, revision, pane)
  }
  /**
   * The delta with each message whose markers moved carried whole, in place of an append to it, as the thread shows it now.
   * Its text is what the listener holds plus the delta's, so the history the delta brings is the same.
   */
  private withRedecorated(thread: AgentThread, delta: AgentThreadDetailDelta): AgentThreadDetailDelta {
    const again = this.redecorated.get(thread.id)
    if (!again) return delta
    this.redecorated.delete(thread.id)
    const messageDeltas = [...delta.messageDeltas], presented = this.context.presentedMessages(thread)
    // Each is looked for from the end, where a send's own message is, rather than reading the whole history.
    for (const id of again) {
      const message = presented.findLast(item => item.id === id)
      if (!message) continue
      const position = messageDeltas.findIndex(item => ('appendText' in item ? item.id : item.message.id) === message.id)
      if (position === -1) messageDeltas.push({ message })
      else if ('appendText' in messageDeltas[position]!) messageDeltas[position] = { message }
    }
    return { ...delta, messageDeltas }
  }
  /** A delta's whole messages carry the same preview markers a full detail's would; its appends carry text alone. */
  private decorateDetailDelta(thread: AgentThread, delta: AgentThreadDetailDelta): AgentThreadDetailDelta {
    const messageDeltas = delta.messageDeltas.map(item => 'appendText' in item ? item : { message: structuredClone(item.message) })
    const messages = messageDeltas.flatMap(item => 'appendText' in item ? [] : [item.message])
    if (messages.length > 0) this.decorateHost({ ...this.state.host, threads: [{ ...thread, messages }] })
    return { ...delta, messageDeltas }
  }
  /** Sends each target thread whose revision moved what changed since the revision its listeners hold. */
  send(targets: readonly string[]): void {
    for (const threadId of targets) {
      const thread = this.context.threadById(threadId)!
      // The pane's activity is read once and handed on: the host decides it a turn at a time, against every thread.
      const pane = this.context.paneActivities(thread)
      const revision = this.context.revision(thread, pane)
      if (this.publishedDetail.get(threadId) === revision) continue
      const update = this.detailUpdate(thread, revision, pane)
      if (update) this.emitDetail(threadId, update)
    }
  }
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
