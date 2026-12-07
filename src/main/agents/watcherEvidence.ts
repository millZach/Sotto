import { createHash } from 'node:crypto'
import type { AgentThread } from '../../shared/agents'
import { GIT_PULL_REQUEST_LINKS_MAX, pullRequestKey } from '../../shared/gitPullRequests'
import { watcherEvidenceSchema, type WatcherBugBotReview, type WatcherEvidence, type WatcherThreadTarget } from '../../shared/watcher'

/**
 * Digests already made of short JSON, by that JSON. Every pass asks again for the same IDs and scopes of every watched
 * thread (#1331); a digest is a function of the JSON alone, so a known one is the same digest. Long JSON is hashed each time.
 */
const digests = new Map<string, string>()
const DIGESTS_MAX = 4_096
const DIGEST_JSON_MAX = 1_024
export function observationDigest(value: unknown): string {
  const json = JSON.stringify(value)
  if (typeof json !== 'string' || json.length > DIGEST_JSON_MAX) return createHash('sha256').update(json).digest('hex')
  const known = digests.get(json)
  if (known !== undefined) return known
  const digest = createHash('sha256').update(json).digest('hex')
  digests.set(json, digest)
  if (digests.size > DIGESTS_MAX) digests.delete(digests.keys().next().value!)
  return digest
}
const evidenceIdentity = (slot: string, input: Omit<WatcherEvidence, 'id'>): string =>
  observationDigest([slot, input.target, { ...input, url: input.source === 'github' && input.url ? pullRequestKey(input.url) : input.url, observedAt: undefined, fetchedAt: undefined }])
/**
 * Target keys already built, by host and thread ID. Watcher asks for the same few keys thousands of times a second while
 * threads stream (#1331), and each is JSON of two strings, so the key is the same string whenever it is asked.
 */
const targetKeys = new Map<string, Map<string, string>>()
let targetKeyCount = 0
const TARGET_KEYS_MAX = 10_000
export function targetKey(target: WatcherThreadTarget): string {
  const hostId: unknown = target.hostId, threadId: unknown = target.threadId
  if (typeof hostId !== 'string' || typeof threadId !== 'string') return JSON.stringify([hostId, threadId])
  let byThread = targetKeys.get(hostId)
  const known = byThread?.get(threadId)
  if (known !== undefined) return known
  if (targetKeyCount >= TARGET_KEYS_MAX) { targetKeys.clear(); targetKeyCount = 0; byThread = undefined }
  const key = JSON.stringify([hostId, threadId])
  if (!byThread) targetKeys.set(hostId, byThread = new Map())
  byThread.set(threadId, key); targetKeyCount++
  return key
}
export interface PullRequestObservation {
  url: string; observedAt: string; head: string | null; state?: 'open' | 'closed' | 'merged'
  availability: 'available' | 'unavailable'; reason?: 'read-failed' | 'rate-limited'
  checks?: 'passed' | 'failed' | 'pending' | 'unknown'; checksObservedAt?: string; checkCount?: number; reviewApproved?: boolean
  autoMerge?: boolean
  /** The latest marked Bug Bot review against this head. Coverage says nothing about approval or merge eligibility. */
  bugBotReview?: WatcherBugBotReview
  /** Whether GitHub says the branch conflicts with its base; absent when it has not worked that out. */
  conflicting?: boolean
  /** Whether the review decision asks for changes. */
  changesRequested?: boolean
  /** Babysitting's text-free fingerprint of the comment, review and review-thread counts and newest edits (ADR-0061). */
  remarks?: string
  /** Whether every check the base branch requires passed on `head`, as babysitting reads it (ADR-0061). */
  requiredPassed?: boolean
  /**
   * Where Sotto can read which checks a merge needs: how many of them are still to finish on `head`, one GitHub has not
   * made yet included, and how many other checks are still running (#2116), which the merge train waits for too (#2432).
   */
  pendingChecks?: { required: number; optional: number }
}
/**
 * What a pull request says that needs Watcher (#1190), beyond the evidence it keeps: a conflict, a review asking for
 * changes, its required checks passing on a head, and how many times its comments or reviews moved since Sotto first read
 * them. In memory only, like evidence; `observedAt` keeps a late read from undoing a newer one.
 */
interface PullRequestAttention { conflicting?: boolean; changesRequested?: boolean; remarks?: string; remarksMoved: number; requiredPassedHead?: string
  /** What `pendingChecks` said of `head`: words for the news, never a reason to wake Watcher. */
  pending?: { head: string; required: number; optional: number }
  observedAt: string }
/** Whether checks are still running on the commit whose required checks passed, as the last read that counted them said. */
function checksStillRunning(said: Pick<PullRequestAttention, 'requiredPassedHead' | 'pending'>): boolean {
  return said.requiredPassedHead !== undefined && said.pending?.head === said.requiredPassedHead && said.pending.required + said.pending.optional > 0
}
/** One thing a pull request says that needs Watcher, and the key that tells it from what Watcher was told before. */
export type WatcherAttentionKind = 'checks-failed' | 'checks-passed' | 'required-passed' | 'merged' | 'closed' | 'approved' | 'changes-requested' | 'conflicting' | 'remarks' | 'bug-bot-review'
/** `returns` counts how often the fact came back after it was gone, so checks that fail again on a commit are a new fact. */
export interface WatcherAttentionFact { readonly pr: string; readonly kind: WatcherAttentionKind; readonly key: string; readonly returns: number }
/**
 * Whether an attention fact's key says a pull request merged. A merge never counts a return (`recount`), so its key is always
 * the plain one `heldFacts` makes; a key with returns has a number where the kind would be.
 */
export const isMergeFact = (key: string): boolean => (JSON.parse(key) as unknown[])[1] === 'merged'
/**
 * An attention fact's parts, by its key: the pull request, the kind and the detail `heldFacts` gave it (the head, for
 * checks), whether or not the fact came back and carries a return count. Callers compare facts by these, not by the key's form.
 */
export function attentionFactParts(key: string): { readonly pr: unknown; readonly kind: unknown; readonly detail: unknown } {
  const parsed = JSON.parse(key) as unknown[]
  const [pr, kind, detail] = parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'number' ? JSON.parse(parsed[0]) as unknown[] : parsed
  return { pr, kind, detail }
}
/**
 * The pull request facts that wake Watcher by themselves (#2226, Zach's pick on November 5, 2026): checks failed, the
 * required checks passed (all checks passing says they did), and a merge. The rest, approved, a review asking for changes,
 * comments or reviews that moved, a Bug Bot review, a conflict and a close, ride with the next news that wakes it.
 * The required checks passing is a fact only once no check is still running on that commit (#2432): the merge train waits
 * for every check, so that or every check passing is what sends a thread to merge, beside its READY TO MERGE (#2229).
 */
export const WAKING_ATTENTION: ReadonlySet<WatcherAttentionKind> = new Set(['checks-failed', 'checks-passed', 'required-passed', 'merged'])
/** The kinds evidence does not hold, which an evidence event compares beside its facts. */
const BESIDE_EVIDENCE: ReadonlySet<WatcherAttentionKind> = new Set(['required-passed', 'changes-requested', 'conflicting', 'remarks'])
export interface CheckpointObservation {
  threadId: string; checkpointId: string; observedAt: string; turnId?: string; changedFiles?: number
  availability: 'available' | 'unavailable' | 'unsupported'; reason?: 'capture-unavailable' | 'shared-checkout' | 'unsupported'
}
const EVIDENCE_CACHE_MAX = 300 // Fifty linked PRs can each supply five independent facts, plus local facts.
const EVIDENCE_PROJECTION_MAX = 100
/** A closed pull request read as open again this soon after Sotto saw it close is an older answer, and is held (#1146). */
export const WATCHER_STATE_FLIP_MS = 10 * 60_000
/** Merged and closed: what a pull request says after either is no news, and either is told once (#1146). */
const ENDED_KINDS: ReadonlySet<WatcherAttentionKind> = new Set(['merged', 'closed'])
/**
 * What Sotto has seen of a pull request's state while it ran, whichever read said it, this host's or a paired one's:
 * whether it first met it as a thread's link already merged or closed, whose merge or close is then no news, whether any
 * read said it merged, the state the latest read left it in, and when it saw it close. In memory only, as attention is.
 */
interface PullRequestLife { linkedEnded?: true; merged?: true; state?: NonNullable<PullRequestObservation['state']>; closedAt?: number }

/** How long a pull request's or working copy's fact stays fresh after it was read, while its thread is connected. */
const FRESH_MS = 5 * 60_000
const ISO_UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u
const EMPTY_IDS_DIGEST = observationDigest([])
const isLandingFact = (fact: WatcherEvidence['fact']): boolean => fact === 'merge-observed' || fact === 'auto-merge-observed' || fact === 'landing-action'
/** One thread's facts by slot. It counts its changes, so a read made since the last one can be handed out again. */
class EvidenceSlots extends Map<string, WatcherEvidence> {
  revision = 0
  idsRevision = 0
  landingSlots = 0
  override set(slot: string, item: WatcherEvidence): this {
    const previous = this.get(slot)
    this.revision++
    if (!previous || previous.id !== item.id) this.idsRevision++
    if (previous && isLandingFact(previous.fact)) this.landingSlots--
    if (isLandingFact(item.fact)) this.landingSlots++
    return super.set(slot, item)
  }
  override delete(slot: string): boolean {
    const previous = this.get(slot)
    const had = super.delete(slot)
    if (had) {
      this.revision++; this.idsRevision++
      if (previous && isLandingFact(previous.fact)) this.landingSlots--
    }
    return had
  }
  override clear(): void { this.revision++; this.idsRevision++; this.landingSlots = 0; super.clear() }
}
/**
 * What `read` made of one thread's facts, connected or not: the list, the slots' revision it was made at, and the span of
 * clock times over which each fact stays as fresh or as stale as the list says.
 */
interface EvidenceRead { readonly revision: number; readonly from: number; readonly until: number; readonly items: WatcherEvidence[] }
/** The read of a thread with no facts, the same list each time. */
const NO_EVIDENCE = Object.freeze([]) as unknown as WatcherEvidence[]

/** Bounded in-memory facts only. Never keep raw errors, file paths, tool inputs, output or review bodies. */
export class WatcherEvidenceStore {
  private readonly entries = new Map<string, EvidenceSlots>()
  /**
   * Each thread's last read, connected and not, kept with its slots so it goes when they do. Watcher's room reads every
   * thread's facts on every publish, about 730 times a minute on the owner's laptop on November 13, 2026, and making each
   * list again was most of what a room build grew by since the Owl before.
   */
  private readonly reads = new WeakMap<EvidenceSlots, { connected?: EvidenceRead; disconnected?: EvidenceRead }>()
  private readonly idsDigests = new WeakMap<EvidenceSlots, { readonly idsRevision: number; readonly digest: string }>()
  private readonly attending = new Map<string, Map<string, PullRequestAttention>>()
  /**
   * Each attention fact of a thread, whether it holds now and how often it came back after it was gone (#1190). In memory
   * only: after a restart a fact is first seen again, so what Watcher was told before is not told again for it.
   */
  private readonly returning = new Map<string, Map<string, { returns: number; present: boolean }>>()
  /**
   * When Sotto first saw each pull request's checks pass on the commit they passed on, by its checks slot (#1274): a
   * read only refreshes the time a fact was seen, so the time it began is kept here, for Watcher's merge queue. In memory
   * only: after a restart a pass counts from Sotto's first read of it.
   */
  private readonly passing = new Map<string, Map<string, { head: string | undefined; since: string }>>()
  /**
   * Pull request keys per thread whose checks have passed at least once (#2229), so even before READY TO MERGE arrives
   * their re-running checks still hold other GO MERGE turns from landing in the middle of them.
   */
  private readonly everPassed = new Map<string, Set<string>>()
  /**
   * Each pull request in the merge train by thread and pull request key (#2229): since when its thread sent READY TO MERGE,
   * and that READY TO MERGE's head. Non-ready green PRs stay out of the train until their thread sends `ready_to_merge`.
   * Kept in memory from `WatcherService`'s saved `readyPullRequests` and restored on startup (#2826).
   */
  private readonly trains = new Map<string, Map<string, { since: string; ready?: { head: string; at: string } }>>()
  /** The thread keys written since `removeMissing` last ran, which the next run may have to let go of. */
  private readonly written = new Set<string>()
  /** Each pull request's life by thread and pull request key (#1146): whether its merge or close is news, and its flips. */
  private readonly lives = new Map<string, Map<string, PullRequestLife>>()
  /**
   * The pull requests a connected owning roster has let go of, by thread (ADR-0073, November 2, 2026). A paired host's own
   * store can keep a fact long after its thread left the branch, and reports it on every reconcile: taken in again, each
   * one was a new fact, and each pass took it out again. Those reports are ignored until the thread links it again.
   */
  private readonly unlinked = new Map<string, Set<string>>()
  /** Per-thread monotonic mutation version (bumped on every mutation) and separate attention version for `attentionIdentity`. */
  private readonly threadVersions = new Map<string, number>()
  private readonly attentionVersions = new Map<string, number>()
  private versionSeq = 0
  private readonly attentionIdentityCache = new Map<string, { readonly version: number; readonly ids: readonly string[] }>()
  constructor(private readonly now: () => number = Date.now) {}
  private bumpThread(key: string, attentionChanged = true): void {
    const next = ++this.versionSeq
    this.threadVersions.set(key, next)
    if (attentionChanged) {
      this.attentionVersions.set(key, next)
      this.attentionIdentityCache.delete(key)
    }
  }
  /** Monotonic per-thread version bumped whenever facts, attention, returns, or pull-request life change for `key`. */
  threadVersion(key: string): number { return this.threadVersions.get(key) ?? 0 }
  put(slot: string, input: Omit<WatcherEvidence, 'id'>): boolean {
    const id = evidenceIdentity(slot, input)
    const parsed = watcherEvidenceSchema.safeParse({ ...input, id })
    if (!parsed.success) return false
    const item = parsed.data
    const key = targetKey(item.target), entries = this.entries.get(key) ?? new EvidenceSlots()
    const previous = entries.get(slot)
    if (slot.endsWith(':checks')) this.notePassing(key, slot, item, previous)
    // Clock-only refreshes preserve ordering; only a real change becomes a recent fact.
    if (previous?.id !== id) entries.delete(slot)
    entries.set(slot, item)
    while (entries.size > EVIDENCE_CACHE_MAX) entries.delete(entries.keys().next().value!)
    this.entries.set(key, entries)
    this.written.add(key)
    this.bumpThread(key)
    return previous?.id !== id
  }
  /**
   * `key` is the target's key, when the caller has already built it: the room reads every target's evidence on every publish.
   * The list is shared and frozen: a read with the thread's facts unchanged, and none of them turned stale or fresh by the
   * clock since, hands out the very list the read before made.
   */
  read(target: WatcherThreadTarget, connected = true, now = Date.now(), key = targetKey(target)): WatcherEvidence[] {
    const entries = this.entries.get(key)
    if (!entries) return NO_EVIDENCE
    const reads = this.reads.get(entries), kept = connected ? reads?.connected : reads?.disconnected
    if (kept && kept.revision === entries.revision && kept.from < now && now <= kept.until) return kept.items
    // A fact read at `at` is fresh while the clock is at most `at` + FRESH_MS, and stale after: the list holds between the
    // moment the latest stale one turned, not counting it, and the moment the first fresh one turns.
    let from = -Infinity, until = Infinity
    const items = [...entries].slice(-EVIDENCE_PROJECTION_MAX).map(([slot, item]) => {
      const prefix = slot.startsWith('host:github:') ? 'host:github:' : 'pr:'
      const unread = item.source === 'github' && item.url ? entries.get(prefix + pullRequestKey(item.url)) : undefined
      // Checks carried forward on a head are as fresh as the newest read of that head, whose fingerprint said they had not moved.
      const base = slot.endsWith(':checks') ? entries.get(slot.slice(0, -':checks'.length)) : undefined
      const seen = base && base.availability === 'available' && base.headId !== undefined && base.headId === item.headId ? Math.max(Date.parse(item.observedAt), Date.parse(base.observedAt)) : Date.parse(item.observedAt)
      const turns = connected && (item.source === 'github' || item.source === 'working-copy') ? seen + FRESH_MS : NaN
      const stale = now > turns
      if (stale) from = Math.max(from, turns); else if (!Number.isNaN(turns)) until = Math.min(until, turns)
      return Object.freeze({ ...item,
        ...connected ? (stale ? { freshness: 'stale' as const } : {})
          : { freshness: 'stale' as const, availability: 'unavailable' as const, reason: 'disconnected' as const },
        ...connected && unread?.availability === 'unavailable' && (unread.reason === 'read-failed' || unread.reason === 'rate-limited') ? { freshness: 'stale' as const, availability: 'unavailable' as const, ...(unread.reason ? { reason: unread.reason } : {}) } : {},
        ...item.bugBotReview && (!connected || unread?.availability === 'unavailable')
          ? { bugBotReview: { ...item.bugBotReview, coverage: 'unknown' as const } } : {},
      })
    })
    Object.freeze(items)
    this.reads.set(entries, { ...reads, [connected ? 'connected' : 'disconnected']: { revision: entries.revision, from, until, items } })
    return items
  }
  /** Digest of the projected evidence IDs (sorted), cached across clock-only `observedAt` refreshes while slot IDs stay unchanged. */
  readIdsDigest(target: WatcherThreadTarget, key = targetKey(target)): string {
    const entries = this.entries.get(key)
    if (!entries || entries.size === 0) return EMPTY_IDS_DIGEST
    const cached = this.idsDigests.get(entries)
    if (cached && cached.idsRevision === entries.idsRevision) return cached.digest
    const digest = observationDigest([...entries.values()].slice(-EVIDENCE_PROJECTION_MAX).map(item => item.id).sort())
    this.idsDigests.set(entries, { idsRevision: entries.idsRevision, digest })
    return digest
  }
  /** Fresh landing fact for `withLanding`, skipping full `read()` array materialization when no landing slot exists. */
  landing(target: WatcherThreadTarget, connected: boolean, now: number, key = targetKey(target)): WatcherEvidence | undefined {
    const entries = this.entries.get(key)
    if (!entries || entries.landingSlots === 0) return undefined
    return this.read(target, connected, now, key).find(item => item.freshness === 'fresh' && isLandingFact(item.fact))
  }
  /** Advances a native-turn fact's `observedAt` in place without reordering, hashing, or re-parsing (ADR-0073 clock-only refresh). */
  refreshTurnObservedAt(key: string, observedAt: string): boolean {
    if (!ISO_UTC_TIMESTAMP.test(observedAt)) return false
    const entries = this.entries.get(key), priorTurn = entries?.get('turn')
    if (!priorTurn || priorTurn.source !== 'native-turn') return false
    if (priorTurn.observedAt !== observedAt) {
      entries!.set('turn', { ...priorTurn, observedAt })
      this.bumpThread(key, false)
    }
    return true
  }
  /** Whether the `working-copy` evidence slot is currently present for `key` (not evicted by the 300-slot cap). */
  hasWorkingCopySlot(key: string): boolean { return this.entries.get(key)?.has('working-copy') === true }
  private notePassing(key: string, slot: string, item: WatcherEvidence, previous: WatcherEvidence | undefined): void {
    const passing = this.passing.get(key) ?? new Map<string, { head: string | undefined; since: string }>()
    const kept = passing.get(slot)
    if (item.checksState !== 'passed') passing.delete(slot)
    else {
      if (!kept || kept.head !== item.headId || previous?.checksState !== 'passed') passing.set(slot, { head: item.headId, since: item.observedAt })
      const prKey = slot.replace(/^(?:host:github:|pr:)/u, '').replace(/:checks$/u, '')
      const seen = this.everPassed.get(key) ?? new Set<string>()
      seen.delete(prKey); seen.add(prKey)
      while (seen.size > EVIDENCE_CACHE_MAX) seen.delete(seen.values().next().value!)
      this.everPassed.set(key, seen)
      this.written.add(key)
    }
    while (passing.size > EVIDENCE_CACHE_MAX) passing.delete(passing.keys().next().value!)
    if (passing.size) { this.passing.set(key, passing); this.written.add(key) } else this.passing.delete(key)
  }
  /** Whether this pull request's checks have ever been observed passing on this thread (#2229). */
  hasChecksEverPassed(target: WatcherThreadTarget, url: string): boolean {
    return this.everPassed.get(targetKey(target))?.has(pullRequestKey(url) ?? url) === true
  }
  private joinTrain(key: string, pr: string, at: string): Map<string, { since: string; ready?: { head: string; at: string } }> {
    const train = this.trains.get(key) ?? new Map<string, { since: string; ready?: { head: string; at: string } }>()
    if (!train.has(pr)) train.set(pr, { since: at })
    while (train.size > EVIDENCE_CACHE_MAX) train.delete(train.keys().next().value!)
    this.trains.set(key, train); this.written.add(key)
    return train
  }
  /** A thread said its pull request is READY TO MERGE at `head` (#2229): it joins the train, if it had not, and keeps the newest such word. */
  noteReady(target: WatcherThreadTarget, url: string, head: string, at: string): void {
    const key = targetKey(target), pr = pullRequestKey(url) ?? url, train = this.trains.get(key), existed = train?.has(pr) === true
    const entry = this.joinTrain(key, pr, at).get(pr)!
    let moved = !existed
    if (!entry.ready || Date.parse(entry.ready.at) <= Date.parse(at)) {
      if (entry.ready?.head !== head || entry.ready?.at !== at) moved = true
      entry.ready = { head, at }
    }
    if (moved) this.bumpThread(key)
  }
  /**
   * Each pull request Sotto read merged or closed, keyed by its `pullRequestKey` (or its link where it has none) with
   * when it was read so, leaves the train of every thread whose READY TO MERGE for it is no newer than that read, so a
   * reopened one waits for a new word instead of keeping its old place. One pass over the trains, however many ended.
   */
  endReady(ended: ReadonlyMap<string, number>): void {
    for (const [key, train] of this.trains) {
      let moved = false
      for (const [pr, entry] of train) {
        const at = ended.get(pr)
        if (at === undefined || !entry.ready) continue
        // A READY TO MERGE sent after the close is kept, but the place it holds starts with it, not before the close.
        if (Date.parse(entry.ready.at) > at) { if (Date.parse(entry.since) <= at) { entry.since = entry.ready.at; moved = true } continue }
        train.delete(pr); moved = true
      }
      if (!train.size) this.trains.delete(key)
      if (moved) this.bumpThread(key)
    }
  }
  /** Since when a pull request has been in the merge train, and the newest READY TO MERGE its thread sent, or undefined while it is not in it. */
  trainOf(target: WatcherThreadTarget, url: string): { readonly since: string; readonly ready?: { readonly head: string; readonly at: string } } | undefined {
    return this.trains.get(targetKey(target))?.get(pullRequestKey(url) ?? url)
  }
  /** The commit a pull request is on, as Sotto last read it from GitHub; undefined when no read says. */
  headOf(target: WatcherThreadTarget, url: string): string | undefined {
    const link = pullRequestKey(url) ?? url, entries = this.entries.get(targetKey(target))
    for (const prefix of ['pr:', 'host:github:']) { const head = entries?.get(`${prefix}${link}:checks`)?.headId; if (head) return head }
    for (const prefix of ['pr:', 'host:github:']) { const head = entries?.get(`${prefix}${link}`)?.headId; if (head) return head }
    return undefined
  }
  /**
   * Since when a pull request's checks have passed on the commit it is on, as Sotto first saw them pass, or undefined
   * while they have not: what its evidence says now decides, so a pass a newer head or a failing read ended is gone.
   */
  checksPassedSince(target: WatcherThreadTarget, url: string): string | undefined {
    const key = targetKey(target), entries = this.entries.get(key), link = pullRequestKey(url) ?? url
    for (const prefix of ['pr:', 'host:github:']) {
      const slot = `${prefix}${link}:checks`, item = entries?.get(slot), kept = this.passing.get(key)?.get(slot)
      if (item?.checksState === 'passed' && kept && kept.head === item.headId) return kept.since
    }
    return undefined
  }
  knownIdentities(target: WatcherThreadTarget): string[] {
    return [...this.entries.get(targetKey(target))?.values() ?? []]
      .filter(item => !(item.availability === 'unavailable' && item.reason === 'checks-unavailable')).map(item => item.id)
  }
  identities(target: WatcherThreadTarget): ReadonlySet<string> {
    return new Set([...this.entries.get(targetKey(target))?.values() ?? []].map(item => item.id))
  }
  /**
   * A digest of one side of a thread's facts: its pull requests' (link, state, checks, review, auto-merge), which wake
   * Watcher when they change, or its own (working copy, Git, checkpoints), which only ride with a turn's end. The
   * turn's own end is in neither: its news is the turn event.
   */
  digest(target: WatcherThreadTarget, side: 'pull-request' | 'local'): string {
    const facts = [...this.entries.get(targetKey(target))?.values() ?? []]
    if (side === 'local') return observationDigest(facts.filter(item => item.source !== 'github' && item.source !== 'native-turn').map(item => item.id).sort())
    // What a pull request says, not when it was last seen: a Git read that only sees the same link again changes nothing.
    return observationDigest(facts.filter(item => item.source === 'github')
      .map(item => { const { id, observedAt, ...said } = item; void id; void observedAt; return JSON.stringify(said) }).sort())
  }
  /**
   * The pull request facts Watcher is told of (#1190): checks failed or passed on a head, its required checks passed on a
   * head, merged or closed, approved or asked for changes, a conflict, and each move of its comments or reviews. A fact here
   * that was not there before is news; only those of WAKING_ATTENTION wake Watcher (#2226), and the rest, like a pending
   * check, a new head, a check count or auto-merge, ride with what does.
   */
  attentionFacts(target: WatcherThreadTarget): WatcherAttentionFact[] {
    const returning = this.returning.get(targetKey(target))
    return this.heldFacts(target).map(fact => {
      const returns = returning?.get(fact.key)?.returns ?? 0
      return returns ? { ...fact, key: JSON.stringify([fact.key, returns]), returns } : fact
    })
  }
  /**
   * Notes which attention facts hold now: one that comes back after it was gone counts a return. A merge or a close never
   * does, so a pull request that flips back to one is not told it twice (#1146).
   */
  private recount(target: WatcherThreadTarget): void {
    const key = targetKey(target), held = new Map(this.heldFacts(target).map(fact => [fact.key, fact.kind]))
    const seen = this.returning.get(key) ?? new Map<string, { returns: number; present: boolean }>()
    for (const [fact, entry] of seen) if (!held.has(fact)) entry.present = false
    for (const [fact, kind] of held) {
      const entry = seen.get(fact)
      if (!entry) seen.set(fact, { returns: 0, present: true })
      else if (!entry.present) { if (!ENDED_KINDS.has(kind)) entry.returns++; entry.present = true }
    }
    while (seen.size > 300) seen.delete(seen.keys().next().value!)
    if (seen.size) { this.returning.set(key, seen); this.written.add(key) } else this.returning.delete(key)
    this.bumpThread(key)
  }
  /**
   * The attention facts that hold now. A merged or closed pull request holds only its merge or close, and not that when
   * Sotto first met it as a link already so: a link to one merged long ago, and whatever its checks or review say after,
   * are no news (#1146).
   */
  private heldFacts(target: WatcherThreadTarget): WatcherAttentionFact[] {
    const facts: WatcherAttentionFact[] = [], key = targetKey(target), entries = this.entries.get(key)
    const add = (pr: string, kind: WatcherAttentionKind, detail = '') => facts.push({ pr, kind, key: JSON.stringify([pr, kind, detail]), returns: 0 })
    // Each pull request's state is its newest reading across this host's slot and a paired host's, a merge in either
    // being final: a slot left closed by an older read never keeps a reopened pull request ended.
    const newest = new Map<string, { state: NonNullable<WatcherEvidence['pullRequestState']>; at: number }>()
    for (const item of entries?.values() ?? []) if (item.source === 'github' && item.url && item.availability === 'available' && item.pullRequestState !== undefined) {
      const pr = pullRequestKey(item.url) ?? item.url, at = Date.parse(item.observedAt), kept = newest.get(pr)
      if (!kept || kept.state !== 'merged' && (item.pullRequestState === 'merged' || at >= kept.at)) newest.set(pr, { state: item.pullRequestState, at })
    }
    const ended = new Map<string, 'merged' | 'closed'>()
    for (const [pr, { state }] of newest) if (state !== 'open') ended.set(pr, state)
    const passed = new Set<string>(), running = new Set<string>(), heads = new Map<string, Set<string>>()
    for (const item of entries?.values() ?? []) {
      if (item.source !== 'github' || !item.url || item.availability !== 'available') continue
      const pr = pullRequestKey(item.url) ?? item.url
      if (ended.has(pr)) continue
      if (item.headId) heads.set(pr, (heads.get(pr) ?? new Set()).add(item.headId))
      if (item.checksState === 'failed' || item.checksState === 'passed') add(pr, `checks-${item.checksState}`, item.headId ?? '')
      if (item.checksState === 'passed') passed.add(JSON.stringify([pr, item.headId ?? '']))
      if (item.checksState === 'pending') running.add(JSON.stringify([pr, item.headId ?? '']))
      if (item.githubReviewApproved === true) add(pr, 'approved')
      if (item.bugBotReview) add(pr, 'bug-bot-review', JSON.stringify([item.headId, item.bugBotReview]))
    }
    for (const [pr, state] of ended) if (!this.lives.get(key)?.get(pr)?.linkedEnded) add(pr, state)
    for (const [pr, said] of this.attending.get(key) ?? []) {
      if (ended.has(pr)) continue
      // Every check passing already says the required ones did.
      // Only on the commit the pull request is on now, as evidence last read it, and only once no check is still running
      // there (#2432): the merge train waits for every check, so a pass while others run is no news yet, and once they
      // finish it says an optional one did not pass, which holds no merge.
      const onHead = said.requiredPassedHead !== undefined && (!heads.get(pr)?.size || heads.get(pr)!.has(said.requiredPassedHead))
      const onThatHead = JSON.stringify([pr, said.requiredPassedHead])
      if (onHead && !checksStillRunning(said) && !running.has(onThatHead) && !passed.has(onThatHead)) add(pr, 'required-passed', said.requiredPassedHead!)
      if (said.conflicting) add(pr, 'conflicting')
      if (said.changesRequested) add(pr, 'changes-requested')
      if (said.remarksMoved) add(pr, 'remarks', String(said.remarksMoved))
    }
    return facts
  }
  /** Whether Sotto holds any read of this thread's pull requests: without one, what they say is unknown, not nothing. */
  readsPullRequests(target: WatcherThreadTarget): boolean {
    for (const item of this.entries.get(targetKey(target))?.values() ?? []) if (item.source === 'github') return true
    return false
  }
  attention(target: WatcherThreadTarget): Set<string> { return new Set(this.attentionFacts(target).map(fact => fact.key)) }
  /** Each linked pull request's attention facts, by pull request, for the words a wake-up carries. */
  attentionByPullRequest(target: WatcherThreadTarget): Map<string, Set<WatcherAttentionKind>> {
    const byPr = new Map<string, Set<WatcherAttentionKind>>()
    for (const fact of this.attentionFacts(target)) byPr.set(fact.pr, (byPr.get(fact.pr) ?? new Set()).add(fact.kind))
    return byPr
  }
  /**
   * How many checks each pull request's newest commit still waits on, by pull request, for the words a wake-up carries
   * (#2116): those its base branch's rules require and the others. Only on the commit evidence last read it on.
   */
  pendingChecks(target: WatcherThreadTarget): Map<string, { required: number; optional: number }> {
    const key = targetKey(target), heads = new Map<string, Set<string>>(), pending = new Map<string, { required: number; optional: number }>()
    for (const item of this.entries.get(key)?.values() ?? []) if (item.source === 'github' && item.url && item.headId) {
      const pr = pullRequestKey(item.url) ?? item.url
      heads.set(pr, (heads.get(pr) ?? new Set()).add(item.headId))
    }
    for (const [pr, said] of this.attending.get(key) ?? []) {
      if (said.pending && (!heads.get(pr)?.size || heads.get(pr)!.has(said.pending.head))) pending.set(pr, { required: said.pending.required, optional: said.pending.optional })
    }
    return pending
  }
  /** The facts evidence does not hold, so a change to them is a change too. Cached as a frozen list per attention version. */
  attentionIdentity(target: WatcherThreadTarget, key = targetKey(target)): readonly string[] {
    const version = this.attentionVersions.get(key) ?? 0
    const cached = this.attentionIdentityCache.get(key)
    if (cached && cached.version === version) return cached.ids
    const ids = Object.freeze(this.attentionFacts(target).filter(fact => BESIDE_EVIDENCE.has(fact.kind) || fact.returns > 0).map(fact => fact.key).sort())
    this.attentionIdentityCache.set(key, { version, ids })
    return ids
  }
  removeMissing(targets: ReadonlySet<string>): void {
    for (const key of this.entries.keys()) if (!targets.has(key)) this.entries.delete(key)
    for (const key of this.attending.keys()) if (!targets.has(key)) this.attending.delete(key)
    for (const key of this.returning.keys()) if (!targets.has(key)) this.returning.delete(key)
    for (const key of this.passing.keys()) if (!targets.has(key)) this.passing.delete(key)
    for (const key of this.everPassed.keys()) if (!targets.has(key)) this.everPassed.delete(key)
    for (const key of this.trains.keys()) if (!targets.has(key)) this.trains.delete(key)
    for (const key of this.lives.keys()) if (!targets.has(key)) this.lives.delete(key)
    for (const key of this.unlinked.keys()) if (!targets.has(key)) this.unlinked.delete(key)
    for (const key of this.threadVersions.keys()) if (!targets.has(key)) { this.threadVersions.delete(key); this.attentionVersions.delete(key); this.attentionIdentityCache.delete(key) }
    this.written.clear()
  }
  /**
   * What `removeMissing` would let go of, read only where it could find any (#925 step 5): the facts of each thread written
   * since it last ran, and of each of `moved`, the threads that have left the list since. Every other thread's facts were
   * kept by that last run, so its thread was listed then, and it still is.
   */
  removeMissingOf(moved: Iterable<string>, listed: (key: string) => boolean): void {
    for (const key of [...this.written, ...moved]) {
      if (listed(key)) continue
      this.entries.delete(key); this.attending.delete(key); this.returning.delete(key); this.passing.delete(key); this.everPassed.delete(key); this.trains.delete(key); this.lives.delete(key); this.unlinked.delete(key); this.threadVersions.delete(key); this.attentionVersions.delete(key); this.attentionIdentityCache.delete(key)
    }
    this.written.clear()
  }
  /** Every thread key the store holds anything for, for verifying mode. */
  heldKeys(): Set<string> { return new Set([...this.entries.keys(), ...this.attending.keys(), ...this.returning.keys(), ...this.passing.keys(), ...this.everPassed.keys(), ...this.trains.keys(), ...this.lives.keys(), ...this.unlinked.keys()]) }
  observeThread(thread: AgentThread, target: WatcherThreadTarget, observedAt: string): boolean {
    let changed = false
    const key = targetKey(target)
    let entries = this.entries.get(key)
    const turn = thread.lastTurn
    if (thread.status !== 'running' && turn && (turn.status === 'completed' || turn.status === 'failed')) {
      const fact = turn.status === 'failed' ? 'turn-failed' as const : 'turn-finished' as const
      const failureCategory = turn.status === 'failed' ? 'provider-turn-failed' as const : undefined
      const priorTurn = entries?.get('turn')
      if (!(priorTurn && priorTurn.source === 'native-turn' && priorTurn.turnId === turn.id && priorTurn.fact === fact
        && priorTurn.failureCategory === failureCategory && priorTurn.freshness === 'fresh' && priorTurn.availability === 'available'
        && this.refreshTurnObservedAt(key, observedAt))) {
        changed = this.put('turn', { target, source: 'native-turn', observedAt, freshness: 'fresh', availability: 'available',
          turnId: turn.id, fact, ...(failureCategory ? { failureCategory } : {}) }) || changed
        entries = this.entries.get(key)
      }
    }
    const git = thread.worktree?.git
    if (git) {
      const priorWc = entries?.get('working-copy')
      if (!priorWc || priorWc.source !== 'working-copy' || priorWc.observedAt !== git.readAt || priorWc.branch !== git.branch
        || priorWc.changedFiles !== git.changedFiles || priorWc.insertions !== git.insertions || priorWc.deletions !== git.deletions
        || priorWc.ahead !== git.ahead || priorWc.behind !== git.behind || priorWc.fetchedAt !== git.fetchedAt
        || priorWc.freshness !== 'fresh' || priorWc.availability !== 'available' || priorWc.fact !== 'files-changed') {
        changed = this.put('working-copy', { target, source: 'working-copy', observedAt: git.readAt,
          freshness: 'fresh', availability: 'available', fact: 'files-changed', branch: git.branch,
          changedFiles: git.changedFiles, insertions: git.insertions, deletions: git.deletions, ahead: git.ahead, behind: git.behind, fetchedAt: git.fetchedAt }) || changed
        entries = this.entries.get(key)
      }
    }
    // The branch's own pull request is the Git read's. A stored link's state is only what GitHub said when it was last
    // asked, so it never stands in for that read: read as one, a link left open flipped a merged branch's (#1146).
    const branch = git?.pullRequest ?? undefined, branchKey = branch ? pullRequestKey(branch.url) : undefined
    const prs = [...(thread.pullRequests ?? []).filter(pr => !branchKey || pullRequestKey(pr.url) !== branchKey), ...branch ? [branch] : []]
    const links = new Set(prs.map(pr => pullRequestKey(pr.url)))
    let mutatedMaps = false
    // Only a connected owning roster calls this. A bounded fact projection alone never removes a link.
    for (const [slot, item] of entries ?? []) {
      const prefix = slot.startsWith('host:github:') ? 'host:github:' : slot.startsWith('pr:') ? 'pr:' : undefined
      if (!prefix || [...links].some(link => slot === prefix + link || slot.startsWith(prefix + link + ':'))) continue
      entries!.delete(slot); changed = true; mutatedMaps = true
      if (prefix === 'host:github:' && item.url) this.letGo(target, pullRequestKey(item.url) ?? item.url)
    }
    const unlinked = this.unlinked.get(key)
    for (const pr of unlinked ?? []) if (links.has(pr)) unlinked!.delete(pr)
    const attending = this.attending.get(key)
    for (const pr of attending?.keys() ?? []) if (!links.has(pr)) { attending!.delete(pr); mutatedMaps = true }
    const lives = this.lives.get(key)
    for (const pr of lives?.keys() ?? []) if (!links.has(pr)) { lives!.delete(pr); mutatedMaps = true }
    if (mutatedMaps) this.bumpThread(key)
    for (const pr of prs) {
      const slot = `pr:${pullRequestKey(pr.url)}`
      const branchObserved = pr === branch
      // A link made to a pull request already merged or closed, as a coordinator links its earlier work, is no news.
      if (!branchObserved && pr.state !== 'open' && !lives?.has(pullRequestKey(pr.url) ?? pr.url)) this.life(target, pr.url).linkedEnded = true
      // A link or Git state read observes association/state, not checks, approval or auto-merge.
      const state = entries?.get(slot + ':state')
      // A newer Git read refreshes what it can see: a state that differs from GitHub's, or a link GitHub has not read. A
      // stored link only introduces itself, and never replaces GitHub's own read of it.
      const refreshes = branchObserved && (state ? state.pullRequestState !== pr.state : entries?.get(slot)?.availability !== 'available')
      if (!entries?.has(slot) || refreshes && Date.parse(git?.readAt ?? '') > (state ? Date.parse(state.observedAt) : -Infinity)) {
        changed = this.pullRequest(target, { url: pr.url, head: entries?.get(slot)?.headId ?? null,
          observedAt: git?.readAt ?? ('linkedAt' in pr && typeof pr.linkedAt === 'string' ? pr.linkedAt : observedAt),
          availability: branchObserved ? 'available' : 'unavailable', state: pr.state }) || changed
      }
    }
    if (changed) this.recount(target)
    return changed
  }
  pullRequest(target: WatcherThreadTarget, read: PullRequestObservation): boolean {
    const attended = read.availability === 'available' && this.attend(target, read)
    const changed = this.observePullRequest(target, read, 'pr:') || attended
    if (changed) this.recount(target)
    return changed
  }
  /**
   * Keeps what a read says of a conflict, a review asking for changes, its required checks and its remarks. Whether any of
   * that changed. A read older than the one kept says nothing new, as evidence ignores a late answer for an earlier head.
   */
  private attend(target: WatcherThreadTarget, read: PullRequestObservation): boolean {
    if (read.conflicting === undefined && read.changesRequested === undefined && read.remarks === undefined && read.requiredPassed === undefined && read.pendingChecks === undefined) return false
    const key = targetKey(target), pr = pullRequestKey(read.url) ?? read.url
    const byPr = this.attending.get(key) ?? new Map<string, PullRequestAttention>()
    const before = byPr.get(pr) ?? { remarksMoved: 0, observedAt: read.observedAt }, after = { ...before, observedAt: read.observedAt }
    if (Date.parse(read.observedAt) < Date.parse(before.observedAt)) return false
    if (read.conflicting !== undefined) after.conflicting = read.conflicting
    if (read.changesRequested !== undefined) after.changesRequested = read.changesRequested
    if (read.requiredPassed !== undefined) { if (read.requiredPassed && read.head) after.requiredPassedHead = read.head; else delete after.requiredPassedHead }
    // A read of another commit, whatever it says of its checks, ends the pass of the one before.
    else if (read.head && after.requiredPassedHead !== undefined && after.requiredPassedHead !== read.head) delete after.requiredPassedHead
    if (read.pendingChecks && read.head) after.pending = { head: read.head, ...read.pendingChecks }
    else if (read.head && after.pending && (read.requiredPassed !== undefined || after.pending.head !== read.head)) delete after.pending
    // The first read of its remarks is where they stand, not news; each move after it is.
    if (read.remarks !== undefined) { if (before.remarks !== undefined && before.remarks !== read.remarks) after.remarksMoved++; after.remarks = read.remarks }
    byPr.set(pr, after)
    while (byPr.size > 50) byPr.delete(byPr.keys().next().value!)
    this.attending.set(key, byPr)
    this.written.add(key)
    this.bumpThread(key)
    return after.conflicting !== before.conflicting || after.changesRequested !== before.changesRequested || after.remarksMoved !== before.remarksMoved
      || after.requiredPassedHead !== before.requiredPassedHead || checksStillRunning(after) !== checksStillRunning(before)
  }
  /** Paired observations share fact replacement rules, but shell link summaries cannot erase owning-host facts. */
  paired(fact: WatcherEvidence): boolean {
    const changed = this.pairedFact(fact)
    if (changed && fact.source === 'github') this.recount(fact.target)
    return changed
  }
  /** Notes that a connected owning roster let go of this pull request, so a paired host's reports of it are ignored. */
  private letGo(target: WatcherThreadTarget, pr: string): void {
    const key = targetKey(target), unlinked = this.unlinked.get(key) ?? new Set<string>()
    unlinked.delete(pr); unlinked.add(pr)
    while (unlinked.size > GIT_PULL_REQUEST_LINKS_MAX) unlinked.delete(unlinked.values().next().value!)
    this.unlinked.set(key, unlinked); this.written.add(key)
  }
  private pairedFact(fact: WatcherEvidence): boolean {
    if (fact.source === 'github' && fact.url && this.unlinked.get(targetKey(fact.target))?.has(pullRequestKey(fact.url) ?? fact.url)) return false
    if (fact.source === 'github' && fact.url) return this.observePullRequest(fact.target, {
      url: fact.url, head: fact.headId ?? null, observedAt: fact.observedAt,
      availability: fact.availability === 'available' ? 'available' : 'unavailable',
      ...(fact.reason === 'read-failed' || fact.reason === 'rate-limited' ? { reason: fact.reason } : {}),
      ...(fact.pullRequestState !== undefined ? { state: fact.pullRequestState } : {}),
      ...(fact.checksState !== undefined ? { checks: fact.checksState } : {}),
      ...(fact.checkCount !== undefined ? { checkCount: fact.checkCount } : {}),
      ...(fact.githubReviewApproved !== undefined ? { reviewApproved: fact.githubReviewApproved } : {}),
      ...(fact.githubAutoMergeEnabled !== undefined ? { autoMerge: fact.githubAutoMergeEnabled } : {}),
      ...(fact.bugBotReview !== undefined ? { bugBotReview: fact.bugBotReview } : {}),
    }, 'host:github:')
    const { id: _id, ...input } = fact; void _id
    return this.put(`host:${fact.source}:${fact.referenceId ?? fact.url ?? ''}`, input)
  }
  private observePullRequest(target: WatcherThreadTarget, read: PullRequestObservation, prefix: string): boolean {
    const slot = prefix + pullRequestKey(read.url), entries = this.entries.get(targetKey(target))
    const previous = entries?.get(slot), available = read.availability === 'available'
    const reviewBefore = entries?.get(slot + ':bug-bot-review')?.bugBotReview
    // Read before a new head clears the pull request's facts: a new commit never unmerges it.
    const stateBefore = entries?.get(slot + ':state')?.pullRequestState
    const head = available ? read.head ?? undefined : previous?.headId ?? read.head ?? undefined
    // A late answer for an earlier head cannot replace the head a newer read established.
    if (previous && previous.headId !== head && Date.parse(previous.observedAt) > Date.parse(read.observedAt)) return false
    let changed = false
    if (available && previous?.headId !== head) {
      let deleted = false
      for (const key of entries?.keys() ?? []) if (key.startsWith(slot + ':')) { entries!.delete(key); changed = true; deleted = true }
      if (deleted) this.bumpThread(targetKey(target))
    }
    const put = (key: string, input: Omit<WatcherEvidence, 'id'>) => {
      const prior = this.entries.get(targetKey(target))?.get(key)
      if (prior && prior.headId === input.headId && Date.parse(prior.observedAt) > Date.parse(input.observedAt)) return
      changed = this.put(key, input) || changed
    }
    const common = { target, source: 'github' as const, observedAt: read.observedAt, freshness: 'fresh' as const,
      availability: read.availability, url: read.url, ...(head ? { headId: head } : {}) }
    if (available) {
      if (read.checks !== undefined) put(slot + ':checks', { ...common, observedAt: read.checksObservedAt ?? read.observedAt,
        fact: read.checks === 'failed' ? 'checks-failed' : read.checks === 'passed' ? 'checks-passed' : 'pull-request-observed',
        checksState: read.checks, ...(read.checks === 'unknown' ? { reason: 'checks-unavailable' as const } : {}),
        ...(read.checkCount !== undefined ? { checkCount: read.checkCount } : {}) })
      const said = this.stateRead(target, read, stateBefore, !this.entries.get(targetKey(target))?.has(slot + ':state'))
      if (said !== undefined) put(slot + ':state', { ...common,
        fact: said === 'merged' ? 'merge-observed' : 'pull-request-observed', pullRequestState: said })
      if (head && read.reviewApproved !== undefined) put(slot + ':review', { ...common,
        fact: read.reviewApproved ? 'review-approved' : 'pull-request-observed', githubReviewApproved: read.reviewApproved })
      if (head && read.autoMerge !== undefined) put(slot + ':auto-merge', { ...common,
        fact: read.autoMerge ? 'auto-merge-observed' : 'pull-request-observed', githubAutoMergeEnabled: read.autoMerge })
      const bugBotReview = read.bugBotReview ?? (previous?.headId !== head && reviewBefore
        ? { coverage: 'unknown' as const, commit: null, url: null } : undefined)
      if (bugBotReview) put(slot + ':bug-bot-review', { ...common, fact: 'pull-request-observed', bugBotReview })
    }
    put(slot, { ...common, fact: 'pull-request-observed', freshness: available ? 'fresh' : read.reason ? 'stale' : 'unknown',
      ...(read.reason ? { reason: read.reason } : !available ? { reason: 'checks-unavailable' as const } : {}) })
    return changed
  }
  /**
   * The state a read leaves a pull request in (#1146). Merged is final, since GitHub never unmerges, so a read that says
   * otherwise is an older answer, from this host or a paired one, and a new commit's read that says nothing of its state
   * keeps it merged (`lost`: the new head cleared the state). A read that says open within WATCHER_STATE_FLIP_MS of Sotto
   * seeing it close, through either slot, is an older answer too.
   */
  private stateRead(target: WatcherThreadTarget, read: PullRequestObservation, before: WatcherEvidence['pullRequestState'], lost: boolean): PullRequestObservation['state'] {
    const life = this.life(target, read.url), now = this.now()
    if (read.state === undefined) return life.merged && lost ? 'merged' : undefined
    const state = before === 'merged' || life.merged ? 'merged'
      : (before === 'closed' || life.state === 'closed') && read.state === 'open' && life.closedAt !== undefined && now - life.closedAt < WATCHER_STATE_FLIP_MS ? 'closed' : read.state
    if (state === 'merged') life.merged = true
    if (state === 'closed' && before !== 'closed' && life.state !== 'closed') life.closedAt = now
    life.state = state
    return state
  }
  private life(target: WatcherThreadTarget, url: string): PullRequestLife {
    const key = targetKey(target), pr = pullRequestKey(url) ?? url, lives = this.lives.get(key) ?? new Map<string, PullRequestLife>()
    let life = lives.get(pr)
    // Every link a thread keeps, and its branch's own.
    if (!life) { lives.set(pr, life = {}); while (lives.size > GIT_PULL_REQUEST_LINKS_MAX + 1) lives.delete(lives.keys().next().value!) }
    // A new thread's lives are written as its facts are, so `removeMissingOf` lets go of them with the thread.
    if (!this.lives.has(key)) { this.lives.set(key, lives); this.written.add(key) }
    this.bumpThread(key)
    return life
  }
  checkpointIdentity(target: WatcherThreadTarget, read: CheckpointObservation): string {
    return evidenceIdentity('checkpoint', this.checkpointFact(target, read))
  }
  checkpoint(target: WatcherThreadTarget, read: CheckpointObservation): boolean {
    return this.put('checkpoint', this.checkpointFact(target, read))
  }
  private checkpointFact(target: WatcherThreadTarget, read: CheckpointObservation): Omit<WatcherEvidence, 'id'> {
    return { target, source: 'checkpoint', observedAt: read.observedAt, freshness: 'fresh',
      availability: read.availability, fact: 'files-changed', checkpointId: read.checkpointId,
      ...(read.turnId ? { turnId: read.turnId } : {}), ...(read.changedFiles !== undefined && read.availability === 'available' ? { changedFiles: read.changedFiles } : {}),
      ...(read.reason ? { reason: read.reason } : {}) }
  }
}
