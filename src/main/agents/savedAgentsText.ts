import { createHash } from 'node:crypto'
import type { AgentState } from '../../shared/agents'
import { freezePlainData, isFrozenPlainData } from './cloneHostSnapshot'
import { samePlainValue } from './hiddenWakeUpDisplay'

/**
 * The sections of `agents.json` that are only ever replaced, never edited in place: the receipt ledgers, deliveries,
 * saved drafts and owner-cached mark records. Each is serialized once per object and its text kept with it (#1332).
 * An object is frozen as its text is kept, so the text stays what that object serializes to: a write into it throws
 * rather than reaching the file late.
 */
export const REPLACED_SECTIONS: ReadonlySet<string> = new Set([
  'deliveredDrafts', 'obsoleteDrafts', 'deliveredPromptDigests', 'answeredRequests',
  'deliveries', 'threadDrafts', 'finishedUnread', 'failuresSeen', 'threadSnoozes',
  'prototypesCleared', 'prototypesMarked',
])

/**
 * How a replaced section reads while the state is serialized around it. One already kept is replaced by a stand-in
 * string, read as `token` (`"key":` and the stand-in's own JSON); one not kept yet is serialized in place between two
 * marker keys, read as `open` and `close`, so its text can be cut out of the same serialization. Each is looked for and
 * must be found exactly once: anything else is the user's own words matching it, and the state is serialized whole.
 */
const SECTION_MARKS = new Map([...REPLACED_SECTIONS].map(key => {
  const name = JSON.stringify(key), standIn = `\u0000sotto-saved-section\u0000${key}`, value = JSON.stringify(standIn)
  const before = `\u0000sotto-saved-section-before\u0000${key}`, after = `\u0000sotto-saved-section-after\u0000${key}`
  return [key, { name, standIn, value, token: `${name}:${value}`, before, after, open: `${JSON.stringify(before)}:0,${name}:`, close: `,${JSON.stringify(after)}:0` }]
}))
type SectionMark = NonNullable<ReturnType<typeof SECTION_MARKS.get>>

/**
 * `agents.json` as the text between its replaced sections and the sections' texts: the file is `parts[0]`, then
 * `sections[0]`, then `parts[1]`, and so on. The split follows the file's own keys, so two of these are the same file
 * exactly when their parts and sections are the same. A section kept since the last save is the very string that save
 * held, so comparing it costs nothing. A file serialized whole is one part and no sections.
 */
export type SavedText = { readonly parts: readonly string[]; readonly sections: readonly string[] }

export function joinSavedText({ parts, sections }: SavedText): string {
  let text = parts[0]!
  for (const [index, section] of sections.entries()) text += section + parts[index + 1]!
  return text
}

export function sameSavedText(one: SavedText, other: SavedText): boolean {
  if (one.sections.length !== other.sections.length) return joinSavedText(one) === joinSavedText(other)
  return one.sections.every((section, index) => section === other.sections[index])
    && one.parts.every((part, index) => part === other.parts[index])
}

/** Where `text` is in `whole`, when it is there exactly once. */
function onlyPlace(whole: string, text: string): number | undefined {
  const at = whole.indexOf(text)
  return at >= 0 && whole.indexOf(text, at + 1) < 0 ? at : undefined
}

/**
 * Serializes the coordinator's saved state (`agents.json`) to `SavedText`, caching each replaced section's JSON by
 * frozen object identity so repeated saves skip re-serializing unchanged sections.
 */
export class SavedTextCache {
  private readonly replacedSectionText = new WeakMap<object, string>()

  /**
   * The saved state's text, joining to exactly `JSON.stringify(saved)`, from one serialization of the state as before:
   * the same keys in the same order, each replaced section already kept stood in for, and each not kept yet serialized
   * in place and kept as it is cut out (`SECTION_MARKS`).
   */
  serialize(saved: Record<string, unknown>): SavedText {
    const rest: Record<string, unknown> = {}
    const replaced: { mark: SectionMark; section: object; kept: string | undefined }[] = []
    for (const key of Object.keys(saved)) {
      const value: unknown = saved[key]
      const mark = SECTION_MARKS.get(key)
      if (!mark || value === null || typeof value !== 'object') { rest[key] = value; continue }
      const kept = this.replacedSectionText.get(value)
      if (kept !== undefined) rest[key] = mark.standIn
      else { rest[mark.before] = 0; rest[key] = value; rest[mark.after] = 0 }
      replaced.push({ mark, section: value, kept })
    }
    const whole = JSON.stringify(rest)
    const spans: { start: number; cut: number; key: string; end: number; text: string; section: object; kept: boolean }[] = []
    for (const { mark, section, kept } of replaced) {
      if (kept !== undefined) {
        const at = onlyPlace(whole, mark.token)
        if (at === undefined) return this.whole(saved)
        spans.push({ start: at, cut: at + mark.name.length + 1, key: '', end: at + mark.token.length, text: kept, section, kept: true })
      } else {
        const open = onlyPlace(whole, mark.open), close = onlyPlace(whole, mark.close)
        if (open === undefined || close === undefined || close < open + mark.open.length) return this.whole(saved)
        spans.push({ start: open, cut: open, key: `${mark.name}:`, end: close + mark.close.length, text: whole.slice(open + mark.open.length, close), section, kept: false })
      }
    }
    spans.sort((one, other) => one.start - other.start)
    const parts: string[] = []
    let from = 0
    for (const { start, cut, key, end } of spans) {
      if (start < from) return this.whole(saved)
      parts.push(key ? whole.slice(from, cut) + key : whole.slice(from, cut))
      from = end
    }
    parts.push(whole.slice(from))
    for (const { section, text, kept } of spans) if (!kept) this.keep(section, text)
    return { parts, sections: spans.map(span => span.text) }
  }

  /** The state serialized whole, for a state whose own words match a section's stand-in or markers. */
  private whole(saved: Record<string, unknown>): SavedText {
    return { parts: [JSON.stringify(saved)], sections: [] }
  }

  /** Keeps a replaced section's text with it, and freezes it, so the text stays what it serializes to. */
  private keep(section: object, text: string): void {
    freezePlainData(section)
    this.replacedSectionText.set(section, text)
  }
}

type DraftPersistenceList = NonNullable<AgentState['threadDraftPersistence']>
type ReceiptList = NonNullable<AgentState['obsoleteDrafts']>

/** Exact structural comparison of draft persistence lists, avoiding `JSON.stringify` on every broadcast and persist. */
export function sameDraftPersistence(left: readonly DraftPersistenceList[number][], right: readonly DraftPersistenceList[number][]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!, b = right[index]!
    if (a !== b && (a.threadId !== b.threadId || a.draftId !== b.draftId || a.status !== b.status)) return false
  }
  return true
}

/** True when `held` contains the exact same project IDs as the cached snapshot `heldIds`. */
export function sameHeldProjectIds(held: ReadonlySet<string> | undefined, heldIds: readonly string[] | undefined): boolean {
  if (heldIds === undefined) return held === undefined || held.size === 0
  return held !== undefined && held.size === heldIds.length && heldIds.every(id => held.has(id))
}

/** True when `saved` differs from `queued` only by settings entries confirmed inside their own dispatch. */
export function onlySettledOutboxSettings<T extends { readonly id: string }>(
  settledSettings: ReadonlySet<string>,
  saved: Record<string, unknown>,
  outbox: readonly T[],
  queuedOutbox: readonly T[],
  queuedText: SavedText,
  serialize: (next: Record<string, unknown>) => SavedText,
): boolean {
  if (!settledSettings.size) return false
  const kept = queuedOutbox.filter(item => !settledSettings.has(item.id))
  if (kept.length === queuedOutbox.length || JSON.stringify(kept) !== JSON.stringify(outbox)) return false
  return sameSavedText(serialize({ ...saved, outbox: queuedOutbox }), queuedText)
}

/** Exact structural comparison of draft receipt lists (`obsoleteDrafts`), short-circuiting on frozen shared arrays. */
export function sameReceipts(left: readonly ReceiptList[number][], right: readonly ReceiptList[number][]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!, b = right[index]!
    if (a !== b && (a.threadId !== b.threadId || a.draftId !== b.draftId)) return false
  }
  return true
}

/** Map that tracks a monotonic version bumped on every structural mutation. */
export class VersionedMap<K, V> extends Map<K, V> {
  version = 0
  override set(key: K, value: V): this { super.set(key, value); this.version++; return this }
  override delete(key: K): boolean { const removed = super.delete(key); if (removed) this.version++; return removed }
  override clear(): void { if (this.size) { super.clear(); this.version++ } }
}

/** Set that tracks a monotonic version bumped on every structural mutation. */
export class VersionedSet<T> extends Set<T> {
  version = 0
  override add(value: T): this { const before = this.size; super.add(value); if (this.size !== before) this.version++; return this }
  override delete(value: T): boolean { const removed = super.delete(value); if (removed) this.version++; return removed }
  override clear(): void { if (this.size) { super.clear(); this.version++ } }
}

/**
 * Deterministic 64-bit (two 32-bit lanes) structural hash for small mutable plain-data containers
 * (`configuration`, `draftAttachments`), detecting in-place edits without cloning or `JSON.stringify`.
 */
export function plainValueDigest(value: unknown): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  const mix = (n: number): void => {
    h1 = Math.imul(h1 ^ n, 0x01000193)
    h2 = Math.imul(h2 ^ (n + 0x517cc1b7), 0x85ebca6b)
  }
  const mixStr = (text: string): void => {
    mix(text.length)
    for (let index = 0; index < text.length; index++) mix(text.charCodeAt(index))
  }
  const walk = (item: unknown): void => {
    if (item === null) { mix(1); return }
    if (item === undefined) { mix(2); return }
    if (typeof item === 'boolean') { mix(item ? 3 : 4); return }
    if (typeof item === 'number') { mix(5); mixStr(String(item)); return }
    if (typeof item === 'string') { mix(6); mixStr(item); return }
    if (Array.isArray(item)) {
      mix(7); mix(item.length)
      for (let index = 0; index < item.length; index++) walk(item[index])
      return
    }
    if (typeof item === 'object') {
      mix(8)
      const record = item as Record<string, unknown>
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue
        mix(9); mixStr(key); walk(record[key])
      }
      mix(10)
    }
  }
  walk(value)
  return `${h1 >>> 0}:${h2 >>> 0}`
}

/** Live-state references and value digests captured with a queued write so steady streaming snapshots skip no-op `persist()` calls safely. */
export interface PersistedRefs {
  readonly configurationDigest: string
  readonly providerUpgrade: unknown
  readonly savedDormant: unknown
  readonly activeThreadId: string | null
  readonly activeProjectId: string | null
  readonly draft: string
  readonly draftThreadId: string | null
  readonly draftRequestId: string | null
  readonly draftAttachmentsDigest: string
  readonly dormantLegacyDraft: unknown
  readonly dormantThreadDraftsSize: number
  readonly composing: boolean
  readonly outbox: readonly unknown[]
  readonly manualDraftId: string | null
  readonly deliveredDrafts: AgentState['deliveredDrafts']
  readonly obsoleteDrafts: AgentState['obsoleteDrafts']
  readonly finishedUnread: readonly string[]
  readonly threadSnoozes: Readonly<Record<string, string>>
  readonly prototypeRevision: number
  readonly failuresSeen: readonly unknown[]
  readonly moveFencesVersion: number
  readonly deliveredPromptDigests: readonly unknown[]
  readonly answeredRequests: readonly unknown[]
  readonly threadDrafts: AgentState['threadDrafts']
  readonly deliveries: AgentState['deliveries']
  readonly pendingSetAsideSize: number
  readonly historyOff: boolean
}

export function samePersistedRefs(live: PersistedRefs, queued: PersistedRefs): boolean {
  // Mutable arrays (`threadDrafts`, `deliveries`) may only be matched by reference once deeply frozen by `SavedTextCache`.
  if (live.threadDrafts && live.threadDrafts.length > 0 && !isFrozenPlainData(live.threadDrafts)) return false
  if (live.deliveries && live.deliveries.length > 0 && !isFrozenPlainData(live.deliveries)) return false
  if (live.configurationDigest !== queued.configurationDigest || live.draftAttachmentsDigest !== queued.draftAttachmentsDigest
    || live.providerUpgrade !== queued.providerUpgrade || live.savedDormant !== queued.savedDormant
    || live.activeThreadId !== queued.activeThreadId || live.activeProjectId !== queued.activeProjectId
    || live.draft !== queued.draft || live.draftThreadId !== queued.draftThreadId || live.draftRequestId !== queued.draftRequestId
    || live.dormantLegacyDraft !== queued.dormantLegacyDraft || live.dormantThreadDraftsSize !== queued.dormantThreadDraftsSize
    || live.composing !== queued.composing || live.manualDraftId !== queued.manualDraftId
    || live.deliveredDrafts !== queued.deliveredDrafts || live.obsoleteDrafts !== queued.obsoleteDrafts
    || live.finishedUnread !== queued.finishedUnread || live.threadSnoozes !== queued.threadSnoozes
    || live.prototypeRevision !== queued.prototypeRevision || live.failuresSeen !== queued.failuresSeen
    || live.moveFencesVersion !== queued.moveFencesVersion || live.deliveredPromptDigests !== queued.deliveredPromptDigests
    || live.answeredRequests !== queued.answeredRequests || live.threadDrafts !== queued.threadDrafts
    || live.deliveries !== queued.deliveries || live.pendingSetAsideSize !== 0 || queued.pendingSetAsideSize !== 0
    || live.historyOff !== queued.historyOff) return false
  return live.outbox.length === queued.outbox.length && (live.outbox.length === 0 || samePlainValue(live.outbox, queued.outbox))
}

export interface SignedDraftLike {
  readonly threadId: string
  readonly draftId: string
  readonly text: string
  readonly attachments: readonly unknown[]
  readonly skills?: readonly unknown[] | undefined
  readonly files?: readonly unknown[] | undefined
  readonly requestId: string | null
}

/**
 * Computes and caches `threadDraftPersistence` while `threadDrafts` is empty or frozen, avoiding per-broadcast and
 * per-persist Map and object allocations. Unfrozen non-empty draft arrays always recompute so in-place test edits stay visible.
 */
export class DraftPersistenceCache {
  private readonly signatureCache = new WeakMap<object, string>()
  private cached: {
    readonly drafts: AgentState['threadDrafts']
    readonly draftsLength: number
    readonly emptyVersion: number
    readonly persisted: Map<string, string>
    readonly pendingVersion: number
    readonly value: DraftPersistenceList
  } | undefined

  /** A draft's signature, cached only for deeply frozen draft objects so unfrozen in-place edits always re-hash. */
  signature(draft: SignedDraftLike): string {
    const frozen = isFrozenPlainData(draft)
    if (frozen) {
      const cached = this.signatureCache.get(draft)
      if (cached !== undefined) return cached
    }
    const { draftId, text, attachments, skills, files, requestId } = draft
    const sig = createHash('sha256').update(JSON.stringify({ draftId, text, attachments, skills, files, requestId })).digest('hex')
    if (frozen) this.signatureCache.set(draft, sig)
    return sig
  }

  signatures(drafts: readonly SignedDraftLike[]): Map<string, string> {
    return new Map(drafts.map(draft => [draft.threadId, this.signature(draft)]))
  }

  compute(
    drafts: AgentState['threadDrafts'],
    emptyRevisions: VersionedMap<string, { readonly draftId: string }>,
    persisted: Map<string, string>,
    pending: VersionedSet<Map<string, string>>,
    frozen: boolean,
  ): DraftPersistenceList {
    const list = drafts ?? []
    const cacheable = list.length === 0 || frozen
    const hit = this.cached
    if (cacheable && hit && hit.drafts === drafts && hit.draftsLength === list.length
      && hit.emptyVersion === emptyRevisions.version && hit.persisted === persisted && hit.pendingVersion === pending.version) {
      return hit.value
    }
    const current = this.signatures(list)
    const revisions = new Map<string, string>()
    for (const [threadId, revision] of emptyRevisions) revisions.set(threadId, revision.draftId)
    for (const draft of list) revisions.set(draft.threadId, draft.draftId)
    const result: DraftPersistenceList = []
    for (const [threadId, draftId] of revisions) {
      const signature = current.get(threadId)
      let status: 'saved' | 'saving' | 'unsaved' = 'unsaved'
      if (persisted.get(threadId) === signature) status = 'saved'
      else for (const write of pending) if (write.get(threadId) === signature) { status = 'saving'; break }
      result.push({ threadId, draftId, status })
    }
    if (cacheable) {
      freezePlainData(result)
      this.cached = { drafts, draftsLength: list.length, emptyVersion: emptyRevisions.version, persisted, pendingVersion: pending.version, value: result }
    }
    return result
  }
}
