import { createHash } from 'node:crypto'
import { z } from 'zod'
import { agentProjectSchema } from '../../shared/agents'
import type { AtomicJsonStore } from '../storage/atomicJsonStore'

/** SHA-256 hex digest of UTF-8 text, used to match sent prompts without storing message text. */
export function sha256Digest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** Narrows an unknown JSON value to a plain object record, excluding null and arrays. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Shared module-scope project list schema for ACP adapter `*-projects.json` stores. */
export const acpProjectListSchema = z.array(agentProjectSchema)

/** Saved attachment metadata on a prompt origin record. */
export const acpAttachmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number(),
})

/** One message Sotto sent: its identities, the digest of what the client was given, and its turn index. */
export const acpOriginSchema = z.object({
  messageId: z.string(),
  commandId: z.string(),
  digest: z.string(),
  createdAt: z.string(),
  turn: z.number().int().nonnegative(),
  attachments: z.array(acpAttachmentSchema).default([]),
})
export type AcpOrigin = z.infer<typeof acpOriginSchema>

/** Common persisted fields shared across modern ACP thread alias schemas. */
export const acpAliasBaseShape = {
  projectId: z.string(),
  cwd: z.string(),
  title: z.string(),
  createdAt: z.string(),
  modelId: z.string(),
  reasoningEffort: z.string().optional(),
  /** How many user turns the session holds, as Sotto last counted them: the place the next prompt takes. */
  turns: z.number().int().nonnegative().default(0),
  answeredRequestIds: z.array(z.string()).default([]),
}

/** Shared ACP `session/prompt` response schema. */
export const acpPromptAnswerSchema = z.object({ stopReason: z.string() }).passthrough()

/** Shared ACP `session/new` response schema when only `sessionId` is required. */
export const acpSessionIdSchema = z.object({ sessionId: z.string().min(1).max(512) }).passthrough()

/** Shared ACP `initialize` response schema for harness adapters (DeepSeek, Hermes). */
export const acpInitializeSchema = z.object({
  protocolVersion: z.number(),
  agentCapabilities: z.object({
    mcpCapabilities: z.object({ http: z.boolean().optional() }).passthrough().optional(),
    promptCapabilities: z.object({ image: z.boolean().optional() }).passthrough().optional(),
    sessionCapabilities: z.object({ resume: z.unknown().optional(), close: z.unknown().optional() }).passthrough().optional(),
  }).passthrough(),
}).passthrough()

/**
 * How many answered request IDs a thread keeps. A request's ID carries the nonce of the process that asked, so one from
 * a process that has ended can never come again; the window covers every request a running process can hold open
 * (`pending` takes at most 128), and the rest are let go so a thread's record does not grow with its history.
 */
export const ACP_ANSWERED_KEPT = 128

export interface AcpOriginLike {
  readonly commandId: string
  readonly messageId: string
  readonly digest: string
  readonly turn: number
}

export interface AcpAliasLike<Origin extends AcpOriginLike> {
  origins: Origin[]
  answeredRequestIds: string[]
}

/**
 * A thread's saved origins and answered requests, indexed once when the record is read so a send or answer looks one up
 * by key rather than scanning the thread's history (AGENTS.md: work per action must not grow with history).
 */
export class AcpThreadIndex<Origin extends AcpOriginLike, Alias extends AcpAliasLike<Origin>> {
  private readonly byCommand = new Map<string, Origin>()
  private readonly byMessage = new Map<string, Origin>()
  private readonly answered: Set<string>

  constructor(readonly alias: Alias, private readonly maxOrigins?: number, onIndex?: (origin: Origin) => void) {
    if (maxOrigins !== undefined && alias.origins.length > maxOrigins) {
      alias.origins = alias.origins.slice(-maxOrigins)
    }
    for (const origin of alias.origins) {
      this.byCommand.set(origin.commandId, origin)
      this.byMessage.set(origin.messageId, origin)
      onIndex?.(origin)
    }
    if (alias.answeredRequestIds.length > ACP_ANSWERED_KEPT) {
      alias.answeredRequestIds = alias.answeredRequestIds.slice(-ACP_ANSWERED_KEPT)
    }
    this.answered = new Set(alias.answeredRequestIds)
  }

  /** The origin a send names by its command or its message, if either was sent before. */
  sent(commandId: string, messageId: string): Origin | undefined {
    return this.byCommand.get(commandId) ?? this.byMessage.get(messageId)
  }

  add(origin: Origin): void {
    this.alias.origins.push(origin)
    this.byCommand.set(origin.commandId, origin)
    this.byMessage.set(origin.messageId, origin)
    if (this.maxOrigins !== undefined) {
      while (this.alias.origins.length > this.maxOrigins) {
        const gone = this.alias.origins.shift()!
        this.byCommand.delete(gone.commandId)
        this.byMessage.delete(gone.messageId)
      }
    }
  }

  remove(origin: Origin): void {
    const at = this.alias.origins.lastIndexOf(origin)
    if (at >= 0) this.alias.origins.splice(at, 1)
    if (this.byCommand.get(origin.commandId) === origin) this.byCommand.delete(origin.commandId)
    if (this.byMessage.get(origin.messageId) === origin) this.byMessage.delete(origin.messageId)
  }

  wasAnswered(requestId: string): boolean {
    return this.answered.has(requestId)
  }

  answer(requestId: string): void {
    if (this.answered.has(requestId)) return
    this.answered.add(requestId)
    this.alias.answeredRequestIds.push(requestId)
    while (this.alias.answeredRequestIds.length > ACP_ANSWERED_KEPT) {
      this.answered.delete(this.alias.answeredRequestIds.shift()!)
    }
  }

  unanswer(requestId: string): void {
    if (!this.answered.delete(requestId)) return
    const at = this.alias.answeredRequestIds.lastIndexOf(requestId)
    if (at >= 0) this.alias.answeredRequestIds.splice(at, 1)
  }
}

/** Thread index with O(1) prompt-digest membership checks (Hermes). */
export class DigestAcpThreadIndex<Origin extends AcpOriginLike, Alias extends AcpAliasLike<Origin>> extends AcpThreadIndex<Origin, Alias> {
  private readonly byDigest: Map<string, Origin>

  constructor(alias: Alias) {
    const byDigest = new Map<string, Origin>()
    super(alias, undefined, origin => { byDigest.set(origin.digest, origin) })
    this.byDigest = byDigest
  }

  containsDigest(value: string): boolean {
    return this.byDigest.has(value)
  }

  override add(origin: Origin): void {
    super.add(origin)
    this.byDigest.set(origin.digest, origin)
  }

  override remove(origin: Origin): void {
    super.remove(origin)
    if (this.byDigest.get(origin.digest) === origin) this.byDigest.delete(origin.digest)
  }
}

function indexReplayOrigin<Origin extends AcpOriginLike>(
  byTurn: Map<string, Origin>,
  byDigest: Map<string, Origin[]>,
  origin: Origin,
): void {
  const turnKey = `${origin.turn}:${origin.digest}`
  if (!byTurn.has(turnKey)) byTurn.set(turnKey, origin)
  const same = byDigest.get(origin.digest)
  if (same) same.push(origin)
  else byDigest.set(origin.digest, [origin])
}

/** Thread index with turn+digest and digest-list lookup for `session/load` replay matching (Cursor). */
export class ReplayableAcpThreadIndex<Origin extends AcpOriginLike, Alias extends AcpAliasLike<Origin>> extends AcpThreadIndex<Origin, Alias> {
  private readonly byTurn: Map<string, Origin>
  private readonly byDigest: Map<string, Origin[]>

  constructor(alias: Alias) {
    const byTurn = new Map<string, Origin>()
    const byDigest = new Map<string, Origin[]>()
    super(alias, undefined, origin => indexReplayOrigin(byTurn, byDigest, origin))
    this.byTurn = byTurn
    this.byDigest = byDigest
  }

  /**
   * The origin of a replayed user message: the one sent at that turn with that digest, else the first with that digest
   * not yet placed. `cursor` tracks per-replay progress for repeated digests so shifted duplicate prompts stay linear;
   * single-origin digests bypass the cursor map to avoid retaining entries for unique prompts.
   */
  replayed(turn: number, hash: string, placed: { has(messageId: string): boolean }, cursor: Map<string, number>): Origin | undefined {
    const exact = this.byTurn.get(`${turn}:${hash}`)
    if (exact) return exact
    const list = this.byDigest.get(hash)
    if (!list) return undefined
    if (list.length === 1) return placed.has(list[0]!.messageId) ? undefined : list[0]
    let index = cursor.get(hash) ?? 0
    while (index < list.length && placed.has(list[index]!.messageId)) index++
    cursor.set(hash, index)
    return list[index]
  }

  override add(origin: Origin): void {
    super.add(origin)
    indexReplayOrigin(this.byTurn, this.byDigest, origin)
  }

  override remove(origin: Origin): void {
    super.remove(origin)
    const turnKey = `${origin.turn}:${origin.digest}`
    if (this.byTurn.get(turnKey) === origin) this.byTurn.delete(turnKey)
    const same = this.byDigest.get(origin.digest)
    if (!same) return
    const at = same.lastIndexOf(origin)
    if (at >= 0) same.splice(at, 1)
    if (!same.length) this.byDigest.delete(origin.digest)
  }
}

/**
 * Where each update of one turn belongs. Replies are counted by segment, broken by a tool or a thought; tools and
 * thoughts are counted in order. A turn is keyed by its user message.
 */
export class AcpTurnPlaces {
  private replies = 0
  private thoughts = 0
  private tools = 0
  protected readonly toolKeys = new Map<string, string>()
  private current: 'reply' | 'thought' | undefined

  constructor(private readonly replyPrefix: string, readonly key: string) {}

  reply(): { id: string; opened: boolean } {
    const opened = this.current !== 'reply'
    if (opened) { this.current = 'reply'; this.replies++ }
    return { id: `${this.replyPrefix}-reply-${this.key}-${this.replies - 1}`, opened }
  }

  /** A user message breaks any open assistant reply so the next reply opens after the user's words. */
  user(): void {
    this.current = undefined
  }

  thought(): string {
    if (this.current !== 'thought') { this.current = 'thought'; this.thoughts++ }
    return `${this.key}-${this.thoughts - 1}`
  }

  /** The key a tool call already has in this turn, without assigning one. */
  knownTool(nativeId: string): string | undefined {
    return this.toolKeys.get(nativeId)
  }

  tool(nativeId: string, opens: boolean): string {
    let key = this.toolKeys.get(nativeId)
    if (!key) { key = `${this.key}-${this.tools++}`; this.toolKeys.set(nativeId, key) }
    if (opens) this.current = undefined
    return key
  }
}

/** The turn a thread is on, as its stream reports it. `taken` once the client showed it is working on a prompt Sotto sent. */
export interface AcpLiveTurn<Origin = AcpOrigin, Places extends AcpTurnPlaces = AcpTurnPlaces> {
  readonly places: Places
  readonly origin: Origin | undefined
  taken: boolean
  ended: boolean
  wake: (() => void) | undefined
}

/** A new turn started for a prompt Sotto just sent, awaiting provider acknowledgement. */
export function activeAcpTurn<Origin extends AcpOriginLike>(replyPrefix: string, origin: Origin): AcpLiveTurn<Origin> {
  return { places: new AcpTurnPlaces(replyPrefix, origin.messageId), origin, taken: false, ended: false, wake: undefined }
}

/** A turn already settled when first observed (external user input or live work without an active Sotto prompt). */
export function settledAcpTurn<Origin = AcpOrigin>(replyPrefix: string, key: string): AcpLiveTurn<Origin> {
  return { places: new AcpTurnPlaces(replyPrefix, key), origin: undefined, taken: true, ended: true, wake: undefined }
}

/** Removes a thread alias directly from disk when `forgetThread` runs before `connect()` has loaded the alias store (ADR-0140). */
export async function forgetUnloadedAcpAlias<Alias>(store: AtomicJsonStore<Record<string, Alias>>, id: string): Promise<void> {
  const current = await store.read()
  if (!(id in current)) return
  const next = { ...current }
  delete next[id]
  await store.write(next)
}
