import { t } from '@lingui/core/macro'
import { join } from 'node:path'
import { readFile, readdir, unlink } from 'node:fs/promises'
import { z } from 'zod'
import { agentThreadDraftSchema, agentThreadKindSchema, providerIdSchema, type AgentThread, type AgentThreadDraft, type ProviderId } from '../../shared/agents'
import { heldProvidersOption, type HeldProviders } from '../../shared/heldProviders'
import { AtomicJsonStore } from '../storage/atomicJsonStore'

const retainedDraftSchema = z.object({ hostId: z.uuid(), registrationId: z.uuid().optional(), providerId: providerIdSchema.optional(), threadKind: agentThreadKindSchema.optional(), draft: agentThreadDraftSchema,
  questionsDigest: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
  saved: z.boolean(), recovery: z.boolean(), editing: z.boolean().optional(), hostDraftId: z.uuid().optional(),
  baseDraftId: z.uuid().nullable().optional(),
  sendAttempt: z.object({ commandId: z.string().min(1).max(512), draftId: z.uuid(), requestId: z.string().nullable(),
    packetDigest: z.string().regex(/^[a-f0-9]{64}$/u).optional() }).strict().optional() }).strict()
export type RetainedDraft = z.infer<typeof retainedDraftSchema>
/** Freezes plain data and everything in it: a draft's words, its attachments and the feedback and sizes they carry. */
function freezeWhole(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return
  for (const item of Object.values(value)) freezeWhole(item)
  Object.freeze(value)
}
const retainedDraftsSchema = z.array(retainedDraftSchema).max(1024)
const EMPTY_RETAINED_DRAFTS: readonly Readonly<RetainedDraft>[] = Object.freeze([])
const owner = (hostId: string, threadId: string): string => JSON.stringify([hostId, threadId])

/** Latest full remote edits survive a connection replacement. No delivery command is stored or replayed. */
export class RetainedDraftStore {
  private readonly edits = new Map<string, RetainedDraft>()
  private readonly dormant = new Map<string, RetainedDraft>()
  /** Older disk copies stay private until a host names the provider that owns their thread. */
  private readonly unclassified = new Map<string, RetainedDraft>()
  /** Per-host indexes maintained directly on insert/delete so lookups never scan unrelated hosts' drafts. */
  private readonly editsByHost = new Map<string, Map<string, RetainedDraft>>()
  private readonly unclassifiedByHost = new Map<string, Map<string, RetainedDraft>>()
  private readonly diskOrder = new Map<string, number>()
  private readonly disk?: AtomicJsonStore<RetainedDraft[]>
  private loading: Promise<void> | undefined
  private dirty = false
  private writing: Promise<void> | undefined
  private readonly forgottenHosts = new Set<string>()
  private readonly retiredDiskHosts = new Set<string>()
  private savedHosts: Map<string, string> | undefined
  private loadFailure: unknown
  private protectedUnread = false
  /** The providers held to Owl on this run, whose drafts are parked as read; absent holds every one. */
  private readonly held: HeldProviders
  /** A saved record names a held provider, matched in the file's text before it is parsed. */
  private readonly holdsRemoteProvider: boolean
  private readonly heldProviderWords: RegExp | undefined
  constructor(private readonly options: { directory?: string; historyEnabled?: () => boolean; watcherEnabled?: boolean; heldProviders?: HeldProviders; onRecovery?: () => void; onWriteFailure?: () => void } = {}) {
    this.held = heldProvidersOption(options)
    // Paired hosts never ran Pi. Its retirement cannot own an unlabelled draft from an older host.
    this.holdsRemoteProvider = [...this.held].some(id => id !== 'pi')
    this.heldProviderWords = this.held.size ? new RegExp(`"providerId"\\s*:\\s*"(?:${[...this.held].join('|')})"`, 'u') : undefined
    if (options.directory) this.disk = new AtomicJsonStore(join(options.directory, 'remote-drafts.json'), retainedDraftsSchema.parse, () => [], undefined, undefined, options.onRecovery)
  }
  private setEdit(key: string, edit: RetainedDraft): void {
    this.edits.set(key, edit)
    let bucket = this.editsByHost.get(edit.hostId)
    if (!bucket) this.editsByHost.set(edit.hostId, bucket = new Map())
    bucket.set(key, edit)
  }
  private deleteEdit(key: string, hostId: string): void {
    this.edits.delete(key)
    const bucket = this.editsByHost.get(hostId)
    if (bucket) { bucket.delete(key); if (bucket.size === 0) this.editsByHost.delete(hostId) }
  }
  private setUnclassified(key: string, edit: RetainedDraft): void {
    this.unclassified.set(key, edit)
    let bucket = this.unclassifiedByHost.get(edit.hostId)
    if (!bucket) this.unclassifiedByHost.set(edit.hostId, bucket = new Map())
    bucket.set(key, edit)
  }
  private deleteUnclassified(key: string, hostId: string): void {
    this.unclassified.delete(key)
    const bucket = this.unclassifiedByHost.get(hostId)
    if (bucket) { bucket.delete(key); if (bucket.size === 0) this.unclassifiedByHost.delete(hostId) }
  }
  private parksFeature(edit: Pick<RetainedDraft, 'threadKind' | 'providerId'>): boolean {
    return this.options.watcherEnabled !== true && (edit.threadKind === 'watcher' || edit.threadKind === 'watcher-history')
      || edit.providerId !== undefined && this.held.has(edit.providerId)
  }
  private parksLegacy(edit: Pick<RetainedDraft, 'providerId'>): boolean { return this.holdsRemoteProvider && !providerIdSchema.safeParse(edit.providerId).success }
  private needsPreservation(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false
    const record = value as Pick<RetainedDraft, 'threadKind' | 'providerId'>
    return this.parksFeature(record) || this.parksLegacy(record)
  }
  private mayHoldDormantWords(text: string): boolean {
    return this.options.watcherEnabled !== true && /"threadKind"\s*:\s*"watcher(?:-history)?"/u.test(text)
      || this.heldProviderWords !== undefined && (this.heldProviderWords.test(text) || this.holdsRemoteProvider && /"(?:hostId|draft)"\s*:/u.test(text))
  }
  private get keepsHistory(): boolean { return this.options.historyEnabled?.() !== false }
  /** History-on unread files stay untouched; history off uses only this window's memory edits. */
  get storageAvailable(): boolean { return !this.protectedUnread && (!this.keepsHistory || this.loadFailure === undefined) }
  get requiresDurableWrites(): boolean { return this.keepsHistory && this.disk !== undefined }
  load(): Promise<void> {
    if (this.loading) return this.loading
    const task = (async () => {
      if (!this.disk) return
      if (!this.keepsHistory) {
        if (this.options.watcherEnabled !== true || this.held.size > 0) {
          let text = ''
          try {
            text = await readFile(join(this.options.directory!, 'remote-drafts.json'), 'utf8')
            const saved: unknown = JSON.parse(text)
            // One damaged ordinary entry cannot make valid parked records disappear.
            if (Array.isArray(saved)) for (const value of saved) {
              const parsed = retainedDraftSchema.safeParse(value)
              if (parsed.success && this.parksFeature(parsed.data)) this.dormant.set(owner(parsed.data.hostId, parsed.data.draft.threadId), parsed.data)
              else if (parsed.success && this.parksLegacy(parsed.data)) this.setUnclassified(owner(parsed.data.hostId, parsed.data.draft.threadId), parsed.data)
              else if (!parsed.success && this.needsPreservation(value)) throw new Error('A saved remote draft could not be read.')
            }
            else if (this.needsPreservation(saved)) throw new Error('Saved remote drafts could not be read.')
            this.protectedUnread = false
          } catch (error) {
            const missing = error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
            if (!missing && (!text || this.mayHoldDormantWords(text))) {
              this.protectedUnread = true; this.loadFailure = error
              try { this.options.onRecovery?.() } catch { /* A notice cannot alter the unread original. */ }
              return
            }
          }
        }
        try { await this.clearHistory(); this.loadFailure = undefined }
        catch (error) { this.loadFailure = error }
        return
      }
      let saved: RetainedDraft[]
      try { saved = retainedDraftsSchema.parse(JSON.parse(await readFile(join(this.options.directory!, 'remote-drafts.json'), 'utf8'))) }
      catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') saved = []
        else {
          try { this.options.onRecovery?.() } catch { /* A notice cannot alter the unread original. */ }
          this.loadFailure = error
          return
        }
      }
      let removed = false
      if (this.keepsHistory) for (const [index, edit] of saved.entries()) {
        const key = owner(edit.hostId, edit.draft.threadId)
        this.diskOrder.set(key, index)
        if (this.parksFeature(edit)) { this.dormant.set(key, edit); continue }
        if (this.parksLegacy(edit)) {
          if (this.acceptsEdit(edit) && (this.savedHosts || !this.retiredDiskHosts.has(edit.hostId))) this.setUnclassified(key, edit)
          else removed = true
          continue
        }
        if (!this.acceptsEdit(edit) || !this.savedHosts && this.retiredDiskHosts.has(edit.hostId)) { removed = true; continue }
        if (!this.edits.has(key)) this.setEdit(key, { ...edit, recovery: !edit.saved || edit.recovery })
      }
      else {
        try { await this.clearHistory() }
        catch (error) { this.loadFailure = error; return }
      }
      this.loadFailure = undefined
      if (removed) this.changed()
    })()
    this.loading = task
    void task.finally(() => { if (this.loadFailure !== undefined && this.loading === task) this.loading = undefined }).catch(() => undefined)
    return task
  }
  /** Saved host identities decide which disk copies remain eligible after a failed optional cleanup. */
  setSavedHosts(hosts: Array<{ hostId: string; registrationId: string }>): void {
    this.savedHosts = new Map(hosts.map(host => [host.hostId, host.registrationId]))
    let removed = false
    for (const [key, edit] of this.edits) if (!this.acceptsEdit(edit)) { this.deleteEdit(key, edit.hostId); removed = true }
    for (const [key, edit] of this.unclassified) if (!this.acceptsEdit(edit)) { this.deleteUnclassified(key, edit.hostId); removed = true }
    if (removed) this.changed()
  }
  /** Only a completed Add admits a new host; canceled Forget never changes its admission. */
  allowHost(hostId: string, registrationId?: string): void {
    if (this.savedHosts && registrationId === undefined) return
    if (this.forgottenHosts.has(hostId) || this.savedHosts && !this.savedHosts.has(hostId)) this.retiredDiskHosts.add(hostId)
    if (registrationId !== undefined) this.savedHosts?.set(hostId, registrationId)
    this.forgottenHosts.delete(hostId)
    let removed = false
    for (const [key, edit] of [...(this.editsByHost.get(hostId) ?? [])]) if (!this.acceptsEdit(edit)) { this.deleteEdit(key, hostId); removed = true }
    if (removed) this.changed()
  }
  registrationForHost(hostId: string): string | undefined { return this.savedHosts?.get(hostId) }
  /** Whether this host has any unclassified or live retained drafts that could be affected by `identifyThreads` (O(1)). */
  needsThreadIdentification(hostId: string): boolean {
    return (this.editsByHost.get(hostId)?.size ?? 0) > 0 || (this.unclassifiedByHost.get(hostId)?.size ?? 0) > 0
  }
  /** A real host snapshot resolves old provider-less disk copies; a missing thread proves nothing. */
  identifyThreads(hostId: string, threads: readonly (Pick<AgentThread, 'id' | 'kind'> & { providerId: ProviderId })[]): void {
    let changed = false
    const identities = new Map(threads.map(thread => [thread.id, thread]))
    for (const [key, edit] of [...(this.unclassifiedByHost.get(hostId) ?? [])]) {
      const thread = identities.get(edit.draft.threadId)
      if (!thread) continue
      this.deleteUnclassified(key, hostId); changed = true
      if (this.parksFeature({ providerId: thread.providerId, threadKind: thread.kind })) this.dormant.set(key, edit)
      else if (this.keepsHistory && this.acceptsEdit(edit) && !this.edits.has(key)) this.setEdit(key, { ...edit, providerId: thread.providerId,
        ...(thread.kind === 'watcher' || thread.kind === 'watcher-history' ? { threadKind: thread.kind } : {}), recovery: !edit.saved || edit.recovery })
    }
    // A live socket may have retained an edit before its provider metadata arrived.
    for (const [key, edit] of [...(this.editsByHost.get(hostId) ?? [])]) {
      const thread = identities.get(edit.draft.threadId)
      if (thread && this.parksFeature({ providerId: thread.providerId, threadKind: thread.kind })) { this.deleteEdit(key, hostId); this.dormant.set(key, edit); changed = true }
    }
    if (changed) this.changed()
  }
  private acceptsHost(hostId: string): boolean { return !this.forgottenHosts.has(hostId) && (!this.savedHosts || this.savedHosts.has(hostId)) }
  private acceptsEdit(edit: RetainedDraft): boolean { return this.acceptsHost(edit.hostId) && (!this.savedHosts || edit.registrationId === this.savedHosts.get(edit.hostId)) }
  get(hostId: string, threadId: string): RetainedDraft | undefined {
    const edit = this.edits.get(owner(hostId, threadId))
    return edit && this.acceptsEdit(edit) ? structuredClone(edit) : undefined
  }
  /** A copy of the host's drafts, for a caller that may change what it is given. */
  list(hostId: string): RetainedDraft[] {
    const drafts = this.read(hostId)
    return drafts.length ? structuredClone([...drafts]) : []
  }
  /**
   * The host's drafts as the store holds them, without a copy, for a reader that only reads: the socket service's view, which
   * every Watcher pass and router build reads. Never change what this returns. A draft is never edited in place: a save
   * replaces it, so a reader holding one holds what it read. Copying them on every read cost main 0.8 s a minute on the
   * owner's laptop on November 13, 2026, about 1.6 ms a read, twice a read of the view. Each draft handed out is frozen, with
   * all it holds, so a reader that writes into one fails rather than changes the user's unsent words.
   */
  read(hostId: string): readonly Readonly<RetainedDraft>[] {
    const bucket = this.editsByHost.get(hostId)
    if (!bucket || bucket.size === 0) return EMPTY_RETAINED_DRAFTS
    const drafts: RetainedDraft[] = []
    for (const edit of bucket.values()) {
      if (!this.acceptsEdit(edit)) continue
      if (!Object.isFrozen(edit.draft)) freezeWhole(edit.draft)
      drafts.push(edit)
    }
    return drafts
  }
  put(edit: RetainedDraft): void {
    if (this.parksFeature(edit) || !this.acceptsEdit(edit)) return
    const key = owner(edit.hostId, edit.draft.threadId)
    if (!this.edits.has(key) && this.edits.size >= 512) throw new Error(t`This computer has too many unsent remote drafts. Save or clear a draft before starting another.`)
    this.setEdit(key, retainedDraftSchema.parse(structuredClone(edit)))
    this.changed()
  }
  saved(hostId: string, threadId: string, draftId: string, acknowledged: AgentThreadDraft): void {
    const edit = this.edits.get(owner(hostId, threadId))
    if (edit?.draft.draftId !== draftId) return
    edit.draft = { ...acknowledged, draftId: edit.draft.draftId }
    edit.saved = true; edit.recovery = false; edit.hostDraftId = acknowledged.draftId; edit.baseDraftId = acknowledged.draftId
    this.changed()
  }
  recover(hostId: string): void {
    const bucket = this.editsByHost.get(hostId)
    if (bucket) for (const edit of bucket.values()) if (!edit.saved) edit.recovery = true
    this.changed()
  }
  remove(hostId: string, threadId: string, draftId?: string): void {
    const key = owner(hostId, threadId), edit = this.edits.get(key)
    if (!edit || draftId !== undefined && edit.draft.draftId !== draftId) return
    this.deleteEdit(key, hostId); this.changed()
  }
  async forgetHost(hostId: string): Promise<void> {
    this.forgottenHosts.add(hostId)
    this.retiredDiskHosts.add(hostId)
    this.savedHosts?.delete(hostId)
    const hostEdits = this.editsByHost.get(hostId)
    if (hostEdits) {
      for (const key of hostEdits.keys()) this.edits.delete(key)
      this.editsByHost.delete(hostId)
    }
    const hostUnclassified = this.unclassifiedByHost.get(hostId)
    if (hostUnclassified) {
      for (const key of hostUnclassified.keys()) this.unclassified.delete(key)
      this.unclassifiedByHost.delete(hostId)
    }
    this.changed(); await this.close().catch(() => undefined)
  }
  /** Turning history off removes disk copies; current window edits remain in memory. */
  async privacyChanged(): Promise<void> { this.changed(); await this.close() }
  private changed(): void {
    this.dirty = true
    // Starting writes immediately makes quit's drain own every admitted edit, including an off-wire batch.
    void this.flush().catch(() => undefined)
  }
  flush(): Promise<void> {
    if (this.writing) return this.writing
    const task = (async () => {
      await this.load()
      if (this.protectedUnread || this.loadFailure !== undefined && this.keepsHistory) {
        throw new Error(t`Saved remote drafts could not be read. The original file was preserved. Repair local storage before saving draft text.`, { cause: this.loadFailure })
      }
      while (this.dirty) {
        this.dirty = false
        if (this.disk) {
          const snapshot = structuredClone([...this.dormant.values(), ...this.unclassified.values(), ...(this.keepsHistory ? this.edits.values() : [])])
          if ((this.dormant.size || this.unclassified.size) && this.keepsHistory) snapshot.sort((a, b) => (this.diskOrder.get(owner(a.hostId, a.draft.threadId)) ?? Infinity) - (this.diskOrder.get(owner(b.hostId, b.draft.threadId)) ?? Infinity))
          try {
            await this.disk.write(snapshot)
            if (!this.keepsHistory) await this.removeLeftovers()
          }
          catch (error) {
            this.dirty = true; this.reportWriteFailure()
            if (this.keepsHistory) throw error
            return
          }
        }
      }
    })()
    this.writing = task
    void task.finally(() => { if (this.writing === task) this.writing = undefined }).catch(() => undefined)
    return task
  }
  close(): Promise<void> { return this.flush() }
  private reportWriteFailure(): void {
    try { this.options.onWriteFailure?.() } catch { /* A notice cannot discard a retryable edit. */ }
  }
  private async clearHistory(): Promise<void> {
    try { await this.disk!.write(structuredClone([...this.dormant.values(), ...this.unclassified.values()])); await this.removeLeftovers() }
    catch (error) { this.reportWriteFailure(); throw error }
  }
  private async removeLeftovers(): Promise<void> {
    if (!this.options.directory) return
    for (const name of await readdir(this.options.directory)) {
      if (name.startsWith('remote-drafts.json.tmp-') || name.startsWith('remote-drafts.json.corrupt-')) {
        if (this.options.watcherEnabled !== true || this.held.size > 0) {
          let text: string
          try { text = await readFile(join(this.options.directory, name), 'utf8') }
          catch (error) { if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error; continue }
          try {
            const saved: unknown = JSON.parse(text)
            const parked = Array.isArray(saved) ? saved.filter(value => this.needsPreservation(value)) : []
            if (parked.length) {
              await new AtomicJsonStore(join(this.options.directory, name), retainedDraftsSchema.parse, () => []).write(parked)
              continue
            }
          } catch { if (this.mayHoldDormantWords(text)) continue }
        }
        await unlink(join(this.options.directory, name)).catch(error => {
          if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error
        })
      }
    }
  }
}
