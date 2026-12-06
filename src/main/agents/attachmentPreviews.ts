import { join } from 'node:path'
import { readFile, readdir, unlink } from 'node:fs/promises'
import { z } from 'zod'
import { AGENT_MAX_FILE_BYTES, agentAttachmentHandlesSchema, agentAttachmentsSchema, hasRasterImageSignature, isImageAttachment,
  type AgentAttachmentHandle, type AgentHostSnapshot } from '../../shared/agents'
import { AtomicJsonStore } from '../storage/atomicJsonStore'
import { HOST_FILE_PART_BYTES, type HostAttachmentFile, type HostAttachmentFileRequest } from '../../shared/hostProtocol'
import type { AttachmentStore, StageInline } from './attachmentStore'

export const ATTACHMENT_PREVIEW_RETENTION_MS = 7 * 86_400_000
export const MAX_ATTACHMENT_PREVIEW_BYTES = 100 * 1024 * 1024
const identity = {
  threadId: z.string().min(1).max(512), messageId: z.string().min(1).max(512), commandId: z.string().min(1).max(512),
  storedAt: z.number().finite(),
}
const entrySchema = z.object({ ...identity, attachments: agentAttachmentHandlesSchema })
/** Version 1 kept each image's bytes inline; they are staged into the attachment store when it is read (ADR-0031). */
const inlineEntrySchema = z.object({ ...identity, attachments: agentAttachmentsSchema.refine(items => items.every(hasRasterImageSignature)) })
type Entry = z.infer<typeof entrySchema>
const savedSchema = z.object({ version: z.union([z.literal(1), z.literal(2)]), entries: z.array(z.unknown()) })
const threadOwnerSchema = z.object({ threadId: z.string() })
const messageOwnerSchema = z.object({ threadId: z.string(), messageId: z.string() })
type Read = { version: 1 | 2; entries: unknown[] }
type Cached = Entry & { retain: boolean }

/**
 * Submitted content only. No native transcript ingestion, URL fetching, or path resolution. An entry names the
 * staged attachments its message carried; the bytes are the attachment store's, which keeps an image's while an entry
 * here (or anything else) owns them. Retention here is the entries': seven days and 100 MiB of the images' sizes. A
 * file that is not an image has no preview (ADR-0131): its entry keeps the handle for the tile's name, type and size,
 * and owns none of its bytes.
 */
export class AttachmentPreviews {
  private entries: Cached[] = []
  private dormant: unknown[] = []
  private savedVersion: Read['version'] = 2
  private readonly diskOrder = new Map<string, number>()
  private readonly recoveryDigests = new Set<string>()
  private unreadRecovery = false
  private serial: Promise<unknown> = Promise.resolve()
  private enabled: boolean
  private dirty = false
  private entryVersion = 0
  private entriesByThreadVersion = -1
  private readonly entriesByThread = new Map<string, Cached[]>()
  private readonly threadStampCache = new Map<string, { readonly version: number; readonly history: boolean; readonly prevBoundaryAt: number; readonly nextBoundaryAt: number; readonly stamp: string }>()
  private readonly store: AtomicJsonStore<Read>
  constructor(private readonly directory: string, private readonly content: Pick<AttachmentStore, 'read' | 'readPart'>,
    private readonly historyEnabled: () => boolean = () => true, private readonly now: () => number = Date.now,
    private readonly dormantThreadIds?: ReadonlySet<string>) {
    this.enabled = historyEnabled()
    this.store = new AtomicJsonStore<Read>(join(directory, 'attachment-previews.json'), value => {
      const saved = savedSchema.parse(value)
      return { version: saved.version, entries: saved.entries }
    }, () => ({ version: 2, entries: [] }))
  }
  private enqueue(work: () => Promise<void>): Promise<void> {
    const pending = this.serial.then(work)
    this.serial = pending.catch(() => undefined)
    return pending
  }
  private invalidateStampCache(onlyThreadId?: string): void {
    if (onlyThreadId !== undefined && this.entriesByThreadVersion === this.entryVersion) {
      this.threadStampCache.delete(onlyThreadId)
      return
    }
    this.entryVersion++
    if (this.threadStampCache.size) this.threadStampCache.clear()
  }
  private threadEntries(threadId: string): readonly Cached[] | undefined {
    if (this.entriesByThreadVersion !== this.entryVersion) {
      this.entriesByThread.clear()
      for (const entry of this.entries) {
        const list = this.entriesByThread.get(entry.threadId)
        if (list) list.push(entry)
        else this.entriesByThread.set(entry.threadId, [entry])
      }
      this.entriesByThreadVersion = this.entryVersion
    }
    return this.entriesByThread.get(threadId)
  }
  private preserveThread(threadId: string): boolean { return this.dormantThreadIds?.has(threadId) === true }
  private async maintainRecoveryCopies(): Promise<void> {
    this.recoveryDigests.clear()
    this.unreadRecovery = false
    const names = await readdir(this.directory).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error })
    for (const name of names) if (/^attachment-previews\.json\.tmp-\d+-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(name)) {
      const path = join(this.directory, name)
      if (!this.dormantThreadIds?.size) { await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error }); continue }
      const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') this.unreadRecovery = true; return undefined })
      if (text === undefined) continue
      let kept: string | undefined
      try {
        const saved = savedSchema.parse(JSON.parse(text))
        const entries = saved.entries.filter(item => { const owner = threadOwnerSchema.safeParse(item); return owner.success && this.preserveThread(owner.data.threadId) })
        if (entries.length) {
          kept = entries.length === saved.entries.length ? text : JSON.stringify({ ...saved, entries })
          if (entries.length !== saved.entries.length) await new AtomicJsonStore<unknown>(path, value => value, () => undefined).writeSerialized(kept)
        }
      } catch (error) {
        // A failed rewrite must not be mistaken for a malformed copy and deleted.
        if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error
        const mentionsDormant = [...text.matchAll(/"threadId"\s*:\s*("(?:[^"\\]|\\.)*")/g)].some(match => { try { return this.preserveThread(JSON.parse(match[1]!)) } catch { return false } })
        if (mentionsDormant) kept = text
      }
      if (kept === undefined) { await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error }); continue }
      for (const match of kept.matchAll(/"digest"\s*:\s*"([a-f0-9]{64})"/g)) this.recoveryDigests.add(match[1]!)
    }
  }
  /** An unread recovery copy may own any staged content; cleanup waits until it can be read. */
  contentCleanupBlocked(): boolean { return this.unreadRecovery }
  /** `stage` takes in the images a version 1 file kept inline; without it, such entries are dropped. */
  async load(stage?: StageInline): Promise<void> {
    await this.enqueue(async () => {
      // AtomicJsonStore removes failed writes; a process crash can leave its private temporary file.
      // Only this store's generated basenames qualify, and initialization precedes any writes.
      await this.maintainRecoveryCopies()
      // Cache corruption must not create an untracked copy of private image content.
      const saved = await this.store.peek()
      this.savedVersion = saved.version
      this.dormant = []
      this.diskOrder.clear()
      this.enabled = this.historyEnabled()
      const entries: Entry[] = []
      for (const [index, item] of saved.entries.entries()) {
        const owner = messageOwnerSchema.safeParse(item)
        if (owner.success) {
          this.diskOrder.set(JSON.stringify([owner.data.threadId, owner.data.messageId]), index)
          if (this.preserveThread?.(owner.data.threadId)) { this.dormant.push(item); continue }
        }
        // A stable save may carry dormant inline entries beside ordinary migrated handles.
        const parsed = entrySchema.safeParse(item)
        if (parsed.success) { if (this.enabled) entries.push(parsed.data); continue }
        const inline = inlineEntrySchema.safeParse(item)
        if (!inline.success || !stage || !this.enabled) continue
        const handles: AgentAttachmentHandle[] = []
        for (const attachment of inline.data.attachments) {
          const handle = await stage(attachment)
          if (handle) handles.push(handle)
        }
        if (handles.length) entries.push({ ...inline.data, attachments: handles })
      }
      const seen = new Set<string>()
      this.entries = entries.filter(entry => {
        const key = JSON.stringify([entry.threadId, entry.messageId])
        if (seen.has(key)) return false
        seen.add(key); return true
      }).map(entry => ({ ...entry, retain: true }))
      this.invalidateStampCache()
      this.dirty = saved.version !== 2
      this.prune()
      await this.write()
    })
  }
  private prune(): boolean {
    const before = this.entries.length
    const enabled = this.historyEnabled()
    if (enabled !== this.enabled) this.dirty = true
    if (!enabled && this.enabled) this.entries = this.entries.filter(entry => this.preserveThread?.(entry.threadId))
    this.enabled = enabled
    const now = this.now()
    this.entries = this.entries.filter(entry => this.preserveThread?.(entry.threadId) || entry.storedAt > now - ATTACHMENT_PREVIEW_RETENTION_MS && entry.storedAt <= now)
    this.entries.sort((a, b) => a.storedAt - b.storedAt)
    let bytes = this.entries.filter(entry => !this.preserveThread?.(entry.threadId)).reduce((sum, entry) => sum + this.size(entry), 0)
    while (bytes > MAX_ATTACHMENT_PREVIEW_BYTES) {
      const index = this.entries.findIndex(entry => !this.preserveThread?.(entry.threadId))
      if (index < 0) break
      bytes -= this.size(this.entries.splice(index, 1)[0]!)
    }
    if (before !== this.entries.length) this.invalidateStampCache()
    this.dirty ||= before !== this.entries.length
    return this.dirty
  }
  private size(entry: Entry): number {
    return entry.attachments.reduce((sum, attachment) => sum + (isImageAttachment(attachment.mimeType) ? attachment.sizeBytes : 0), 0)
  }
  private async write(): Promise<void> {
    const entries = [...this.dormant, ...this.entries.filter(entry => this.enabled && entry.retain)
      .map(entry => ({ threadId: entry.threadId, messageId: entry.messageId, commandId: entry.commandId, storedAt: entry.storedAt, attachments: entry.attachments }))]
    if (this.dormant.length) {
      const order = (entry: unknown): number => {
        const owner = messageOwnerSchema.safeParse(entry)
        return owner.success ? this.diskOrder.get(JSON.stringify([owner.data.threadId, owner.data.messageId])) ?? Infinity : Infinity
      }
      entries.sort((a, b) => order(a) - order(b))
    }
    await this.store.write({ version: this.dormant.length ? this.savedVersion : 2, entries })
    this.dirty = false
  }
  /** Cleared threads' previews go at once (ADR-0140); the attachment sweep after lets go of the images nothing else names. */
  forgetThreads(threadIds: ReadonlySet<string>): Promise<void> {
    return this.enqueue(async () => {
      const before = this.entries.length
      this.entries = this.entries.filter(entry => !threadIds.has(entry.threadId))
      if (this.entries.length === before) return
      this.invalidateStampCache()
      this.dirty = true
      await this.write()
    })
  }
  maintain(): Promise<void> {
    return this.enqueue(async () => { if (this.dormantThreadIds?.size) await this.maintainRecoveryCopies(); if (this.prune()) await this.write() })
  }
  /** Every content a live entry names, retained on disk or held for this run alone: what the attachment store keeps for previews. */
  digests(): Set<string> {
    const dormant = this.dormant.flatMap(item => { const parsed = entrySchema.safeParse(item); return parsed.success ? [parsed.data] : [] })
    return new Set([...this.recoveryDigests, ...[...this.live().values(), ...dormant].flatMap(entry => entry.attachments
      .filter(attachment => isImageAttachment(attachment.mimeType)).map(attachment => attachment.digest))])
  }
  /**
   * Every content any entry still names, live or not, with when its latest entry was stored: what a privacy change
   * may be about to release. Content staged again after that belongs to a draft instead.
   */
  named(): Map<string, number> {
    const named = new Map<string, number>()
    const dormant = this.dormant.flatMap(item => { const parsed = entrySchema.safeParse(item); return parsed.success ? [parsed.data] : [] })
    for (const entry of [...this.entries, ...dormant]) for (const { digest, mimeType } of entry.attachments) {
      if (isImageAttachment(mimeType)) named.set(digest, Math.max(named.get(digest) ?? entry.storedAt, entry.storedAt))
    }
    return named
  }
  /**
   * Records the images a prompt carried once the provider has it. The entry is live at once, so the next publish
   * carries its marker; the disk write follows in order and nothing waits on it to send. A failed write drops the
   * entry again, which the window shows as an unavailable preview: the message itself was already sent.
   */
  remember(threadId: string, messageId: string, commandId: string, attachments: readonly AgentAttachmentHandle[]): Promise<void> {
    let entry: Entry
    try { entry = entrySchema.parse({ threadId, messageId, commandId, storedAt: this.now(), attachments }) }
    catch (error) { return Promise.reject(error) }
    this.prune()
    const existing = this.entries.find(item => item.threadId === threadId && item.messageId === messageId)
    if (existing) {
      if (existing.commandId !== commandId || JSON.stringify(existing.attachments) !== JSON.stringify(entry.attachments)) {
        return Promise.reject(new Error('That message already owns different attachment previews.'))
      }
      // A retry never extends retention or changes identity.
      return this.enqueue(async () => { if (this.dirty) await this.write() })
    }
    if (!attachments.length) return Promise.resolve()
    const cached: Cached = { ...entry, retain: this.enabled }
    this.entries = [...this.entries, cached]
    if (this.entriesByThreadVersion === this.entryVersion) {
      const list = this.entriesByThread.get(threadId)
      if (list) list.push(cached)
      else this.entriesByThread.set(threadId, [cached])
      this.invalidateStampCache(threadId)
    } else {
      this.invalidateStampCache()
    }
    this.dirty = true
    this.prune()
    return this.enqueue(async () => {
      try { await this.write() }
      catch (cause) {
        // Only this preview goes. What it pushed out under the size limit stays out: restoring entries here
        // could bring back ones a privacy change has since cleared.
        this.entries = this.entries.filter(item => item !== cached)
        this.invalidateStampCache()
        throw new Error('Could not save the previews of the screenshots in this message. The message was sent; only its previews are unavailable. Check access to local storage.', { cause })
      }
    })
  }
  /**
   * Each message an entry names now, keyed as `live()` keys them: what a send that pushes older entries out under the size
   * limit let go, read before and after it, so their markers go out as a change (#2699). Bounded by the entries.
   */
  messages(): Map<string, { readonly threadId: string; readonly messageId: string }> {
    return new Map(this.entries.map(entry => [JSON.stringify([entry.threadId, entry.messageId]), { threadId: entry.threadId, messageId: entry.messageId }]))
  }
  /** Single visibility predicate shared by `live()` and `threadStamp()` so expiry and privacy rules never drift. */
  private isLiveEntry(entry: Cached, now: number, history: boolean): boolean {
    return !this.preserveThread?.(entry.threadId) && entry.storedAt > now - ATTACHMENT_PREVIEW_RETENTION_MS
      && entry.storedAt <= now && (history || !entry.retain)
  }
  /**
   * O(1)-cached stamp of live preview entries for `threadId` so cached phone conversation reads stay exact across
   * preview loads, saves, expiries, clock jumps, and history-privacy toggles without scanning entries or serializing
   * when nothing changed.
   */
  threadStamp(threadId: string): string {
    const now = this.now(), history = this.historyEnabled()
    const cached = this.threadStampCache.get(threadId)
    if (cached && cached.version === this.entryVersion && cached.history === history
      && now >= cached.prevBoundaryAt && now < cached.nextBoundaryAt) {
      return cached.stamp
    }
    let parts: string[] | undefined
    let prevBoundaryAt = Number.NEGATIVE_INFINITY
    let nextBoundaryAt = Number.POSITIVE_INFINITY
    const list = this.threadEntries(threadId)
    if (list) {
      for (const entry of list) {
        if (this.preserveThread?.(entry.threadId) || (!history && entry.retain)) continue
        const expiresAt = entry.storedAt + ATTACHMENT_PREVIEW_RETENTION_MS
        if (!this.isLiveEntry(entry, now, history)) {
          if (entry.storedAt > now) { if (entry.storedAt < nextBoundaryAt) nextBoundaryAt = entry.storedAt }
          else if (expiresAt > prevBoundaryAt) prevBoundaryAt = expiresAt
          continue
        }
        if (entry.storedAt > prevBoundaryAt) prevBoundaryAt = entry.storedAt
        if (expiresAt < nextBoundaryAt) nextBoundaryAt = expiresAt
        ;(parts ??= []).push(JSON.stringify([entry.messageId, entry.commandId, entry.storedAt,
          entry.attachments.map(attachment => [attachment.id, attachment.name, attachment.mimeType, attachment.sizeBytes])]))
      }
    }
    const stamp = parts ? parts.join('\n') : ''
    this.threadStampCache.set(threadId, { version: this.entryVersion, history, prevBoundaryAt, nextBoundaryAt, stamp })
    return stamp
  }
  /** Entries retention and the privacy setting still allow, keyed by thread and message. */
  private live(): Map<string, Entry> {
    const now = this.now(), history = this.historyEnabled()
    return new Map(this.entries.filter(entry => this.isLiveEntry(entry, now, history))
      .map(entry => [JSON.stringify([entry.threadId, entry.messageId]), entry]))
  }
  /** Only the exact user message that submitted these bytes may show them. */
  private permits(message: AgentHostSnapshot['threads'][number]['messages'][number], entry: Entry): boolean {
    return message.role === 'user' && (message.commandId === undefined || message.commandId === entry.commandId)
  }
  /**
   * Decorate only an outbound clone. Workspace/native history must never cache these bytes, and the
   * published state carries markers alone: the window asks for one image at a time through preview().
   */
  decorate(snapshot: AgentHostSnapshot): void {
    const entries = this.live()
    for (const thread of snapshot.threads) for (const message of thread.messages) {
      // Provider content cannot mint previews, including when no local record exists.
      for (const attachment of message.attachments ?? []) delete attachment.preview
      const entry = entries.get(JSON.stringify([thread.id, message.id]))
      if (!entry || !this.permits(message, entry)) continue
      // A file's tile shows its name, type and size; only an image has a preview to ask for.
      const local = entry.attachments.map(attachment => ({ id: attachment.id, name: attachment.name, mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes, ...(isImageAttachment(attachment.mimeType) ? { preview: { available: true as const } } : {}) }))
      message.attachments = [...local, ...(message.attachments ?? []).filter(attachment => !local.some(item => item.id === attachment.id))]
    }
  }
  /** The bytes behind one marker, as a data URL, under exactly the rules decorate() places it by. */
  async preview(snapshot: AgentHostSnapshot, threadId: string, messageId: string, attachmentId: string): Promise<string | null> {
    const entry = this.live().get(JSON.stringify([threadId, messageId]))
    if (!entry) return null
    const message = snapshot.threads.find(thread => thread.id === threadId)?.messages.find(item => item.id === messageId)
    if (!message || !this.permits(message, entry)) return null
    const attachment = entry.attachments.find(item => item.id === attachmentId && isImageAttachment(item.mimeType))
    const bytes = attachment ? await this.content.read(attachment.digest) : null
    return attachment && bytes ? `data:${attachment.mimeType};base64,${bytes.toString('base64')}` : null
  }
  /**
   * One part of a sent attached file the message carries, never an image, at most `HOST_FILE_PART_BYTES` of its bytes,
   * with what the whole file is so the client can check it once every part is in; null when the message, its preview
   * entry or the bytes are gone, or for a part past the last. For the iPhone's Quick Look (ADR-0131, October 25
   * amendment): a file is found by its message, as an image's preview is, so a client reads only what a thread it reads
   * carries. Only the part's own bytes are read, after the store has checked the whole file once.
   */
  async filePart(snapshot: AgentHostSnapshot, request: HostAttachmentFileRequest): Promise<HostAttachmentFile> {
    const entry = this.live().get(JSON.stringify([request.threadId, request.messageId]))
    if (!entry) return null
    const message = snapshot.threads.find(thread => thread.id === request.threadId)?.messages.find(item => item.id === request.messageId)
    if (!message || !this.permits(message, entry)) return null
    // A video larger than a file may be stays on its computer: the phone shows a sent video and never fetches it back
    // (ADR-0131, November 9 amendment), and its parts would be more than `attachment-file` can name.
    const handle = entry.attachments.find(item => item.id === request.attachmentId && !isImageAttachment(item.mimeType))
    if (!handle || handle.sizeBytes > AGENT_MAX_FILE_BYTES) return null
    const { name, mimeType, sizeBytes, digest } = handle, part = request.part
    const parts = Math.max(1, Math.ceil(sizeBytes / HOST_FILE_PART_BYTES))
    if (!Number.isInteger(part) || part < 0 || part >= parts) return null
    const bytes = await this.content.readPart(digest, part * HOST_FILE_PART_BYTES, HOST_FILE_PART_BYTES)
    return bytes ? { name, mimeType, sizeBytes, digest, part, parts, data: bytes.toString('base64') } : null
  }
}
