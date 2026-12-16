import { i18n, type MessageDescriptor } from '@lingui/core'
import { msg, plural, t } from '@lingui/core/macro'

import { changeFailed, isTerminalActivity, REASONING_SUMMARY_TITLE, THINKING_TITLE, type AgentActivity } from '../../../shared/agentActivity'
import { isVisualMessage, type AgentMessage, type AgentRequest, type AgentThread } from '../../../shared/agents'
import { formatTokenCount } from '../../../shared/threadUsage'
import { shownCount, shownLineCount } from '../state/interfaceNumbers'

/**
 * Where a thread's activity records sit in its transcript and how they read. Provider neutral:
 * any adapter that writes `AgentThread.activities` gets the same placement and wording.
 */

export interface ActivityGroup {
  /** Stable while records are upserted: turn, anchor and the group's first observed record. */
  readonly key: string
  readonly turnId: string
  /** The message the group follows; null when it trails the conversation. */
  readonly anchorMessageId: string | null
  /** Tool, command, file, reasoning, plan, subagent and status records in first-observed order. */
  readonly records: readonly AgentActivity[]
  /** The turn's lifecycle record, carried by the turn's first group only. */
  readonly turn?: AgentActivity
}

export interface ActivityPlacement {
  readonly after: ReadonlyMap<string, readonly ActivityGroup[]>
  /**
   * The work of an unshown turn, by the first reply it wrote: a turn whose own message the conversation leaves out, such as
   * Watcher's news wake-up (`watcherWakeUpsAsShown`). That reply opens a turn of its own in the transcript.
   */
  readonly unshown: ReadonlyMap<string, readonly ActivityGroup[]>
  /** The work of an unshown turn that wrote no reply, by the message that came next. */
  readonly before: ReadonlyMap<string, readonly ActivityGroup[]>
  /** Precedes the first message: work from before every turn the messages show, when nothing earlier can be loaded. */
  readonly leading: readonly ActivityGroup[]
  /** Follows the last message: records with no anchor Sotto can show. */
  readonly trailing: readonly ActivityGroup[]
  /**
   * The newest turn of the messages the window holds, drawn or not, ended, and another turn is running: its own lifecycle
   * completed, failed or stopped, and a lifecycle record of a turn that is not its own says it runs. Only then is the work
   * going on not the newest turn's, such as Watcher's news turn, whose wake-up the conversation leaves out. Absent otherwise.
   */
  readonly newestTurnEnded?: true
  /**
   * The newest turn's own lifecycle failed, stopped or ended in a way Sotto could not tell, and none of its own runs, so
   * nothing in it is being written now, whatever the thread's status still says. A turn that completed is left out: the
   * provider may have begun one of its own after it, such as Claude's report, with no record yet. Absent otherwise.
   */
  readonly newestTurnCutShort?: true
}

const EMPTY: ActivityPlacement = { after: new Map(), unshown: new Map(), before: new Map(), leading: [], trailing: [] }
const EMPTY_PLACES: ReadonlyMap<string, { readonly reply?: string; readonly next?: string }> = new Map()

function turnIdOfIndex(sorted: readonly AgentActivity[], turnIds: readonly string[] | null, index: number): string {
  return turnIds !== null ? turnIds[index]! : sorted[index]!.turnId
}

/** The provider's turn lifecycle, as opposed to a status notice such as a retry. */
export function isTurnRecord(record: AgentActivity): boolean {
  return record.kind === 'turn'
}

const bySequence = (a: AgentActivity, b: AgentActivity): number => a.sequence - b.sequence

function isSortedBySequence(records: readonly AgentActivity[]): boolean {
  for (let index = 1; index < records.length; index += 1) {
    if (records[index - 1]!.sequence > records[index]!.sequence) return false
  }
  return true
}

function appendToMapList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  let list = map.get(key)
  if (list === undefined) { list = []; map.set(key, list) }
  list.push(value)
}

/**
 * Puts each record after the message it followed when the provider produced it. A record without
 * a known anchor joins the nearest anchored record of its own turn (earlier first), else the turn's
 * own message when the messages hold it. Records anchored above the rendered page stay hidden until
 * the reader shows earlier messages. Messages are never moved, renamed or duplicated.
 *
 * Before placing unanchored turns, child work that lacks a message anchor follows its owning record
 * (`parentId`, or a subagent's `agents[].assignmentId`), and any remaining unanchored subagent-only
 * turn with no `afterMessageId` folds into the nearest earlier anchored turn in sequence order — or
 * coalesces with other unanchored subagent-only turns when no earlier anchored turn exists — so
 * child-thread subagent records stay with the turn that ran them instead of stacking under the newest
 * reply.
 *
 * A turn still with no place in the messages is placed by when it began. Begun after the earliest turn
 * the messages show, it is newer than they are and trails the conversation. Begun before it, the turn
 * sits above them: it waits with the earlier messages the store still holds (`earlierAvailable`), which
 * give it its places once loaded, and otherwise leads the conversation. Either way a turn's work never
 * lands under the answer of a turn that came after it. Main already keeps back the work it can place
 * above the loaded window, so this is the rule for work it could not place.
 *
 * Ahead of the leading/trailing fallback, a turn whose own message is left out of the conversation, an
 * unshown turn, sits where it happened when the messages say where: its reply is the message that names
 * the turn (`turnMessageId`), else, for a turn that began inside the window, the first one written after
 * it began, before the next turn began and before it ended. With a reply, the work goes with it
 * (`unshown`); without one, it goes before the next turn the transcript starts (`before`). This holds
 * even when it began before every placed turn, since the records keep only the newest turns' work.
 */
export function placeActivities(
  messages: readonly AgentMessage[],
  rendered: readonly AgentMessage[],
  activities: readonly AgentActivity[] | undefined,
  historyLoading = false,
  earlierAvailable = false,
): ActivityPlacement {
  const order = new Map<string, number>()
  for (let index = 0; index < messages.length; index += 1) order.set(messages[index]!.id, index)
  const named = namingUnshown(messages, order)
  if (!activities?.length && named.size === 0) return EMPTY
  const visible: ReadonlySet<string> | ReadonlyMap<string, number> = rendered === messages ? order : idSet(rendered)
  if (!activities?.length) {
    const unshown = new Map<string, ActivityGroup[]>()
    for (const id of named) if (visible.has(id)) unshown.set(id, [])
    return { ...EMPTY, unshown }
  }
  const sorted = isSortedBySequence(activities) ? activities : [...activities].sort(bySequence)
  const len = sorted.length

  // Indexed array avoids ~12x per-activity Map<AgentActivity, ...> hashes across the placement passes.
  const anchors = new Array<string | null>(len)
  const lastByTurn = new Map<string, string>()
  let unresolvedCount = 0
  for (let i = 0; i < len; i += 1) {
    const record = sorted[i]!
    const own = record.afterMessageId !== undefined && order.has(record.afterMessageId) ? record.afterMessageId : undefined
    const prev = lastByTurn.get(record.turnId)
    const anchor = own ?? prev
    if (anchor !== undefined) {
      if (anchor !== prev) lastByTurn.set(record.turnId, anchor)
      anchors[i] = anchor
      if (anchor === '') unresolvedCount += 1
    } else {
      anchors[i] = null
      unresolvedCount += 1
    }
  }
  let unanchoredCount = 0
  if (unresolvedCount > 0) {
    const nextByTurn = new Map<string, string>()
    for (let i = len - 1; i >= 0; i -= 1) {
      const record = sorted[i]!
      const anchor = anchors[i]
      if (anchor) {
        if (nextByTurn.get(record.turnId) !== anchor) nextByTurn.set(record.turnId, anchor)
      } else {
        const resolved = nextByTurn.get(record.turnId) ?? (order.has(record.turnId) ? record.turnId : null)
        anchors[i] = resolved
        if (resolved === null) unanchoredCount += 1
      }
    }
  }

  let turnIds: string[] | null = null
  if (unanchoredCount > 0) {
    const namedTurnIds = new Set<string>()
    for (let i = 0; i < messages.length; i += 1) {
      const message = messages[i]!
      if (message.role !== 'user' && message.turnMessageId !== undefined) namedTurnIds.add(message.turnMessageId)
    }
    turnIds = resolveChildTurns(sorted, anchors, namedTurnIds)
  }

  // A visual an agent drew sits right after the message it was drawn under, which is also the message the work after
  // it names (ADR-0056). Work that started once the visual was drawn follows the visual rather than sitting above it.
  let visualsAfter: Map<string, { readonly id: string; readonly time: number }[]> | undefined
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (!isVisualMessage(message)) continue
    let under = index - 1
    while (under >= 0 && isVisualMessage(messages[under]!)) under--
    if (under < 0) continue
    visualsAfter ??= new Map()
    appendToMapList(visualsAfter, messages[under]!.id, { id: message.id, time: Date.parse(message.createdAt) })
  }
  if (visualsAfter !== undefined) {
    for (let i = 0; i < len; i += 1) {
      const anchor = anchors[i]
      const chain = anchor ? visualsAfter.get(anchor) : undefined
      if (!chain) continue
      const record = sorted[i]!
      const started = record.startedAt ? Date.parse(record.startedAt) : Number.NaN
      if (!Number.isFinite(started)) continue
      for (let j = chain.length - 1; j >= 0; j -= 1) {
        if (chain[j]!.time <= started) { anchors[i] = chain[j]!.id; break }
      }
    }
  }

  // Single pass builds `began`, `shownFrom`, `drafts`, `lifecycles`, and checks whether `unshownPlaces` can produce anything.
  interface Draft { key: string; turnId: string; anchorMessageId: string | null; records: AgentActivity[]; turn?: AgentActivity; first: number; boundary?: boolean }
  const began = new Map<string, number>()
  const drafts = new Map<string, Draft>()
  const lifecycles = new Map<string, AgentActivity['status']>()
  let shownFrom: number | undefined
  let hasUnanchored = false
  let hasUnplacedFirstOwn = false
  for (let i = 0; i < len; i += 1) {
    const record = sorted[i]!
    const anchor = anchors[i] ?? null
    const turnId = turnIdOfIndex(sorted, turnIds, i)
    let turnStart = began.get(turnId)
    if (turnStart === undefined) {
      turnStart = record.sequence
      began.set(turnId, turnStart)
      if (record.afterMessageId !== undefined && !order.has(record.afterMessageId) && !order.has(turnId)) hasUnplacedFirstOwn = true
    }
    if (anchor !== null) {
      if (shownFrom === undefined || turnStart < shownFrom) shownFrom = turnStart
    } else {
      hasUnanchored = true
    }
    // A compaction is a boundary in the conversation, so it keeps a place of its own instead of joining the work of a turn.
    const id = record.kind === 'compaction' ? `compaction ${record.id}` : `${turnId} ${anchor ?? ''}`
    let draft = drafts.get(id)
    if (!draft) {
      draft = { key: `${turnId}:${anchor ?? 'end'}:${record.sequence}`, turnId, anchorMessageId: anchor, records: [], first: record.sequence,
        ...(record.kind === 'compaction' ? { boundary: true } : {}) }
      drafts.set(id, draft)
    }
    if (isTurnRecord(record)) {
      draft.turn ??= record
      lifecycles.set(turnId, record.status)
    } else {
      draft.records.push(record)
    }
  }

  // The lifecycle heads whichever of the turn's groups with work reads first in the transcript.
  const position = (draft: Draft): number => draft.anchorMessageId === null ? Number.POSITIVE_INFINITY : order.get(draft.anchorMessageId) ?? Number.POSITIVE_INFINITY
  const byTurn = new Map<string, Draft[]>()
  for (const draft of drafts.values()) appendToMapList(byTurn, draft.turnId, draft)
  for (const group of byTurn.values()) {
    const turn = group.find(draft => draft.turn)?.turn
    if (!turn) continue
    for (const draft of group) delete draft.turn
    const reading = group.length > 1 ? [...group].sort((a, b) => position(a) - position(b) || a.first - b.first) : group
    ;(reading.find(draft => draft.records.length && !draft.boundary) ?? reading.find(draft => !draft.boundary) ?? reading[0]!).turn = turn
  }

  const places = historyLoading || (!hasUnanchored && !hasUnplacedFirstOwn)
    ? EMPTY_PLACES
    : unshownPlaces(messages, order, sorted, anchors, turnIds)
  const after = new Map<string, ActivityGroup[]>()
  const unshown = new Map<string, ActivityGroup[]>()
  const before = new Map<string, ActivityGroup[]>()
  const leading: ActivityGroup[] = []
  const trailing: ActivityGroup[] = []
  const put = (map: Map<string, ActivityGroup[]>, id: string, group: ActivityGroup): void => { if (visible.has(id)) appendToMapList(map, id, group) }
  // Work that leads the conversation is only in view while nothing sits above the first message.
  const leads = !historyLoading && !earlierAvailable && rendered[0] !== undefined && rendered[0].id === messages[0]?.id
  // `drafts` is inserted in `sorted` sequence order, so `draft.first` is already monotonically non-decreasing.
  for (const draft of drafts.values()) {
    if (!shouldShow(draft)) continue
    const group: ActivityGroup = { key: draft.key, turnId: draft.turnId, anchorMessageId: draft.anchorMessageId, records: draft.records, ...(draft.turn ? { turn: draft.turn } : {}) }
    const place = places.get(draft.turnId)
    if (draft.anchorMessageId !== null) put(after, draft.anchorMessageId, group)
    else if (place?.reply !== undefined) put(unshown, place.reply, group)
    else if (place?.next !== undefined) put(before, place.next, group)
    else if (shownFrom !== undefined && began.get(draft.turnId)! < shownFrom) { if (leads) leading.push(group) }
    else if (!historyLoading) trailing.push(group)
  }
  // A reply opens its unshown turn even when none of the turn's work is shown, or the work is gone from the records.
  for (const id of named) if (visible.has(id) && !unshown.has(id)) unshown.set(id, [])
  if (places.size > 0) {
    for (const place of places.values()) {
      if (place.reply !== undefined && visible.has(place.reply) && !unshown.has(place.reply)) unshown.set(place.reply, [])
    }
  }
  const newestStatus = newestTurnStatus(messages, sorted, anchors, named, places, turnIds, lifecycles)
  return { after, unshown, before, leading, trailing, ...newestStatus.ended ? { newestTurnEnded: true as const } : {}, ...newestStatus.cutShort ? { newestTurnCutShort: true as const } : {} }
}

function idSet(messages: readonly AgentMessage[]): Set<string> {
  const set = new Set<string>()
  for (let i = 0; i < messages.length; i += 1) set.add(messages[i]!.id)
  return set
}

/**
 * Resolves effective turn ownership and message anchors for unanchored child work:
 * 1. An unanchored record with a `parentId`, or an undated subagent record whose `agents[].assignmentId` names another
 *    record in the list, joins that owning record's turn and anchor (even when the owner is above the loaded window),
 *    unless a reply explicitly names its turn via `turnMessageId`. Unanchored sibling subagent records sharing that
 *    same native child turn inherit the resolved owner so one child turn never splits across two parent folds.
 * 2. Any remaining unanchored, undated Codex child-turn subagent-only turn (`codex-activity-*` / `codex-child-state-*`)
 *    with no `afterMessageId`, no explicit `parentId`, and no reply naming it via `turnMessageId` joins the nearest
 *    earlier anchored turn in sequence order; when no earlier anchored turn exists, consecutive such turns coalesce
 *    under one turn ID so they never stack into separate rows. Non-Codex providers are left untouched.
 */
function resolveChildTurns(sorted: readonly AgentActivity[], anchors: (string | null)[], namedTurnIds: ReadonlySet<string>): string[] | null {
  const len = sorted.length
  let turnIds: string[] | null = null
  const turnIdAt = (i: number): string => turnIdOfIndex(sorted, turnIds, i)
  const setTurnId = (i: number, value: string): void => {
    if (turnIds === null) {
      turnIds = new Array<string>(len)
      for (let j = 0; j < len; j += 1) turnIds[j] = sorted[j]!.turnId
    }
    turnIds[i] = value
  }
  const hasReassignedTurn = new Uint8Array(len)

  const namedRawTurns = new Set<string>(namedTurnIds)
  const nativeAnchoredTurns = new Set<string>()
  const datedRawTurns = new Set<string>()
  for (let i = 0; i < len; i += 1) {
    const record = sorted[i]!
    if (record.afterMessageId !== undefined && namedTurnIds.has(record.afterMessageId)) namedRawTurns.add(record.turnId)
    if (anchors[i] !== null) nativeAnchoredTurns.add(record.turnId)
    if (record.startedAt !== undefined || record.completedAt !== undefined) datedRawTurns.add(record.turnId)
  }

  let needsOwnerLookup = false
  for (let i = 0; i < len; i += 1) {
    if (anchors[i] !== null) continue
    const record = sorted[i]!
    if (namedRawTurns.has(record.turnId)) continue
    if (record.parentId || (record.kind === 'subagent' && !datedRawTurns.has(record.turnId) && record.agents?.length)) {
      needsOwnerLookup = true
      break
    }
  }

  if (needsOwnerLookup) {
    const byId = new Map<string, number>()
    for (let i = 0; i < len; i += 1) byId.set(sorted[i]!.id, i)
    const ownerIndexOf = (i: number): number => {
      const record = sorted[i]!
      if (record.parentId) {
        const parent = byId.get(record.parentId)
        if (parent !== undefined && parent !== i && sorted[parent] !== record) return parent
      }
      if (record.kind === 'subagent' && !datedRawTurns.has(record.turnId) && record.agents?.length) {
        for (const agent of record.agents) {
          if (!agent.assignmentId || agent.assignmentId === record.id) continue
          const spawn = byId.get(agent.assignmentId)
          if (spawn !== undefined) return spawn
        }
      }
      return -1
    }
    const resolved = new Uint8Array(len)
    const resolveOwner = (i: number, trail?: Set<string>): void => {
      const record = sorted[i]!
      if (resolved[i] || anchors[i] !== null || namedRawTurns.has(record.turnId)) return
      const owner = ownerIndexOf(i)
      if (owner < 0 || trail?.has(sorted[owner]!.id)) return
      const nextTrail = trail ?? new Set<string>()
      nextTrail.add(record.id)
      resolveOwner(owner, nextTrail)
      resolved[i] = 1
      const inherited = anchors[owner] ?? null
      if (inherited !== null) anchors[i] = inherited
      setTurnId(i, turnIdAt(owner))
      hasReassignedTurn[i] = 1
    }
    for (let i = 0; i < len; i += 1) resolveOwner(i)

    // Propagate resolved owner across unanchored subagent siblings of the same native child turn.
    if (turnIds !== null) {
      const byRawTurn = new Map<string, number[]>()
      for (let i = 0; i < len; i += 1) {
        const rawTurn = sorted[i]!.turnId
        if (nativeAnchoredTurns.has(rawTurn) || namedRawTurns.has(rawTurn)) continue
        appendToMapList(byRawTurn, rawTurn, i)
      }
      const resolvedRawTurns = new Map<string, number>()
      for (const [rawTurn, indices] of byRawTurn) {
        let firstResolved = -1
        for (let j = 0; j < indices.length; j += 1) {
          if (hasReassignedTurn[indices[j]!]) { firstResolved = indices[j]!; break }
        }
        if (firstResolved < 0) continue
        resolvedRawTurns.set(rawTurn, firstResolved)
        let latestResolved = firstResolved
        for (let j = 0; j < indices.length; j += 1) {
          const idx = indices[j]!
          if (hasReassignedTurn[idx]) { latestResolved = idx; continue }
          const record = sorted[idx]!
          if (anchors[idx] !== null || record.kind !== 'subagent' || record.afterMessageId !== undefined || record.parentId !== undefined) continue
          const inherited = anchors[latestResolved] ?? null
          if (inherited !== null) anchors[idx] = inherited
          setTurnId(idx, turnIdAt(latestResolved))
          hasReassignedTurn[idx] = 1
        }
      }
      if (resolvedRawTurns.size > 0) {
        for (let i = 0; i < len; i += 1) {
          if (!hasReassignedTurn[i]) continue
          const target = turnIdAt(i)
          const mapped = target ? resolvedRawTurns.get(target) : undefined
          if (mapped === undefined) continue
          const inherited = anchors[mapped] ?? null
          if (inherited !== null && anchors[i] === null) anchors[i] = inherited
          setTurnId(i, turnIdAt(mapped))
        }
      }
    }
  }

  const anchoredTurns = new Set<string>()
  for (let i = 0; i < len; i += 1) if (anchors[i] !== null) anchoredTurns.add(turnIdAt(i))
  const unanchoredByTurn = new Map<string, number[]>()
  for (let i = 0; i < len; i += 1) {
    const turnId = turnIdAt(i)
    if (anchoredTurns.has(turnId)) continue
    appendToMapList(unanchoredByTurn, turnId, i)
  }
  if (unanchoredByTurn.size === 0) return turnIds

  let wasAnchored: Uint8Array | undefined
  let coalescedUnanchoredTurn: string | undefined
  for (const [turnId, indices] of unanchoredByTurn) {
    if (namedRawTurns.has(turnId)) continue
    let allCodexSubagent = true
    for (let j = 0; j < indices.length; j += 1) {
      const record = sorted[indices[j]!]!
      if (!(record.kind === 'subagent' && (record.id.startsWith('codex-activity-') || record.id.startsWith('codex-child-state-'))
        && record.afterMessageId === undefined && record.parentId === undefined
        && record.startedAt === undefined && record.completedAt === undefined)) {
        allCodexSubagent = false
        break
      }
    }
    if (!allCodexSubagent) continue
    if (wasAnchored === undefined) {
      wasAnchored = new Uint8Array(len)
      for (let i = 0; i < len; i += 1) if (anchors[i] !== null) wasAnchored[i] = 1
    }
    let owner = -1
    for (let j = indices[0]! - 1; j >= 0; j -= 1) {
      if (wasAnchored[j]) { owner = j; break }
    }
    if (owner >= 0) {
      const ownerAnchor = anchors[owner]!
      const ownerTurn = turnIdAt(owner)
      for (let j = 0; j < indices.length; j += 1) {
        const idx = indices[j]!
        anchors[idx] = ownerAnchor
        setTurnId(idx, ownerTurn)
      }
    } else {
      coalescedUnanchoredTurn ??= turnId
      if (coalescedUnanchoredTurn !== turnId) {
        for (let j = 0; j < indices.length; j += 1) setTurnId(indices[j]!, coalescedUnanchoredTurn)
      }
    }
  }
  return turnIds
}

/**
 * Whether the newest turn ended while another runs (`ActivityPlacement.newestTurnEnded`), and whether it was cut short
 * (`ActivityPlacement.newestTurnCutShort`), read over every message the
 * window holds, so a window that starts inside the turn still finds the records that follow its first message. The turn
 * runs from its opening, the last user message or reply that opens an unshown turn, to the end. Its own turns are the ones
 * whose records follow those messages, the unshown turn a reply of it opens, and the ones its messages' IDs, or the message
 * its replies name as the start of their turn, stand for. Only lifecycle records count: work a provider leaves running
 * after its turn ended, such as a background agent or a plan, says nothing about which turn is going.
 */
function newestTurnStatus(
  messages: readonly AgentMessage[],
  sorted: readonly AgentActivity[],
  anchors: readonly (string | null)[],
  named: ReadonlySet<string>,
  places: ReadonlyMap<string, { readonly reply?: string; readonly next?: string }>,
  turnIds: readonly string[] | null,
  lifecycles: ReadonlyMap<string, AgentActivity['status']>,
): { readonly ended: boolean; readonly cutShort: boolean } {
  if (lifecycles.size === 0) return { ended: false, cutShort: false }
  let opens: Set<string> | ReadonlySet<string> = named
  if (places.size > 0) {
    const merged = new Set<string>(named)
    for (const place of places.values()) if (place.reply !== undefined) merged.add(place.reply)
    opens = merged
  }
  let from = 0
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!
    if (message.role === 'user' || opens.has(message.id)) { from = i; break }
  }
  const ids = new Set<string>()
  for (let i = from; i < messages.length; i += 1) {
    const message = messages[i]!
    ids.add(message.id)
    if (message.turnMessageId !== undefined) ids.add(message.turnMessageId)
  }
  const own = new Set<string>(ids)
  for (let i = 0; i < sorted.length; i += 1) {
    const anchor = anchors[i]
    if (anchor && ids.has(anchor)) own.add(turnIdOfIndex(sorted, turnIds, i))
  }
  if (places.size > 0) {
    for (const [turnId, place] of places) if (place.reply !== undefined && ids.has(place.reply)) own.add(turnId)
  }
  let ended = false, cut = false, going = false, another = false
  for (const [turnId, status] of lifecycles) {
    if (own.has(turnId)) {
      if (status === 'running') going = true
      else { if (isTerminalActivity(status)) ended = true; if (status !== 'completed') cut = true }
    } else if (status === 'running') another = true
  }
  return { ended: ended && !going && another, cutShort: cut && !going }
}


/**
 * The first reply of each turn whose message the conversation leaves out, told by the turn the reply names (`turnMessageId`).
 * Replies before the first user message the window holds may name one above the window instead, so they are not read.
 */
function namingUnshown(messages: readonly AgentMessage[], known: ReadonlyMap<string, number>): ReadonlySet<string> {
  const replies = new Set<string>()
  const first = messages.findIndex(item => item.role === 'user')
  if (first < 0) return replies
  let seen: Set<string> | undefined
  for (let index = first + 1; index < messages.length; index += 1) {
    const message = messages[index]!
    const turn = message.role === 'user' ? undefined : message.turnMessageId
    if (turn === undefined || known.has(turn) || seen?.has(turn)) continue
    seen ??= new Set()
    seen.add(turn)
    replies.add(message.id)
  }
  return replies
}

/** When a record says it began, or NaN. */
const startedAt = (record: AgentActivity): number => record.startedAt ? Date.parse(record.startedAt) : Number.NaN

/** How long after a turn ended its reply may still be stamped, for clocks that disagree a little. */
const REPLY_SLACK_MS = 2_000

/**
 * Where each unshown turn sits: the reply it wrote, or the message that came after it. A turn is unshown when the
 * messages give it no place, or when its first record names a message they leave out and its later records follow a
 * reply it wrote, as Codex and Grok Build anchor them. A reply that names the turn, or that the turn's own records
 * follow, is its own; failing that, the first message written after the turn began is its reply when it is not a
 * user's, names no other turn, and came before another turn began and before this one ended. Turns are matched in the
 * order they began, so each reply has one turn. A turn Sotto cannot date, or one that began before the first message the
 * window holds, has no place here; nor does a reply before the first user message, which may belong above the window.
 */
function unshownPlaces(
  messages: readonly AgentMessage[],
  index: ReadonlyMap<string, number>,
  sorted: readonly AgentActivity[],
  anchors: readonly (string | null)[],
  turnIds: readonly string[] | null,
): ReadonlyMap<string, { readonly reply?: string; readonly next?: string }> {
  const places = new Map<string, { reply?: string; next?: string }>()
  const firstUser = messages.findIndex(message => message.role === 'user')
  interface Turn { ids?: Set<string>; start?: number; ended?: number; running: boolean; first: AgentActivity; followed?: string; placed: boolean }
  const turns = new Map<string, Turn>()
  for (let i = 0; i < sorted.length; i += 1) {
    const record = sorted[i]!
    const turnId = turnIdOfIndex(sorted, turnIds, i)
    let turn = turns.get(turnId)
    if (turn === undefined) {
      turn = { running: false, first: record, placed: false }
      turns.set(turnId, turn)
    }
    const anchor = anchors[i] ?? null
    if (anchor !== null) { turn.placed = true; turn.followed ??= anchor }
    if (record.afterMessageId !== undefined) {
      turn.ids ??= new Set([turnId])
      turn.ids.add(record.afterMessageId)
    }
    if (record.status === 'running') turn.running = true
  }
  const opensTurn = (message: AgentMessage | undefined): message is AgentMessage =>
    message !== undefined && message.role !== 'user' && firstUser >= 0 && index.get(message.id)! > firstUser
  const claimed = new Set<string>()
  const claim = (turnId: string, reply: AgentMessage): void => { claimed.add(reply.id); places.set(turnId, { reply: reply.id }) }
  let needDates = false
  for (const [turnId, turn] of turns) {
    const own = turn.first.afterMessageId
    // Placed, but begun from a message the conversation leaves out: the reply its records follow opens it.
    if (turn.placed) {
      const reply = own !== undefined && !index.has(own) && !index.has(turnId) && turn.followed !== undefined ? messages[index.get(turn.followed)!] : undefined
      if (opensTurn(reply) && !claimed.has(reply.id)) claim(turnId, reply)
      continue
    }
    // A reply that names the turn it answers is the turn's, whatever the clocks say.
    const named = messages.find(message => message.role !== 'user' && message.turnMessageId !== undefined
      && (message.turnMessageId === turnId || turn.ids?.has(message.turnMessageId) === true) && !claimed.has(message.id))
    if (named) claim(turnId, named)
    else needDates = true
  }
  if (!needDates) return places

  // Defer Date.parse until at least one unplaced turn actually needs timestamp matching.
  // `ended` is only read on unplaced non-running turns; `start` is needed across all turns to bound `next`.
  for (let i = 0; i < sorted.length; i += 1) {
    const record = sorted[i]!
    const turnId = turnIdOfIndex(sorted, turnIds, i)
    const turn = turns.get(turnId)!
    const start = startedAt(record)
    if (Number.isFinite(start) && (turn.start === undefined || start < turn.start)) turn.start = start
    if (!turn.placed && !turn.running && !places.has(turnId) && record.completedAt) {
      const done = Date.parse(record.completedAt)
      if (Number.isFinite(done) && (turn.ended === undefined || done > turn.ended)) turn.ended = done
    }
  }
  const opened = messages[0] ? Date.parse(messages[0].createdAt) : Number.NaN
  const dated: [string, Turn][] = []
  for (const entry of turns) {
    const [turnId, turn] = entry
    if (!turn.placed && !places.has(turnId) && turn.start !== undefined && turn.start >= opened) dated.push(entry)
  }
  dated.sort(([, a], [, b]) => a.start! - b.start!)
  if (dated.length > 0) {
    const messageTimes = new Array<number>(messages.length)
    for (let i = 0; i < messages.length; i += 1) messageTimes[i] = Date.parse(messages[i]!.createdAt)
    for (const [turnId, turn] of dated) {
      let next = Number.POSITIVE_INFINITY
      for (const [other, { start }] of turns) if (other !== turnId && start !== undefined && start > turn.start! && start < next) next = start
      const end = Math.min(next, !turn.running && turn.ended !== undefined ? turn.ended + REPLY_SLACK_MS : Number.POSITIVE_INFINITY)
      let firstIndex = -1
      for (let i = 0; i < messages.length; i += 1) {
        if (messageTimes[i]! >= turn.start!) { firstIndex = i; break }
      }
      const first = firstIndex >= 0 ? messages[firstIndex] : undefined
      if (first && first.role !== 'user' && first.turnMessageId === undefined && messageTimes[firstIndex]! < end && !claimed.has(first.id)) claim(turnId, first)
    }
    // A turn that wrote nothing goes before the next turn the transcript starts: a user's message or an unshown turn's reply.
    for (const [turnId, turn] of dated) {
      if (places.has(turnId)) continue
      for (let i = 0; i < messages.length; i += 1) {
        const message = messages[i]!
        if ((message.role === 'user' || claimed.has(message.id)) && messageTimes[i]! >= turn.start!) {
          places.set(turnId, { next: message.id })
          break
        }
      }
    }
  }
  return places
}

/** A lone lifecycle record is shown only when it says something the answer does not: the turn stopped or failed. The live row covers a running turn. */
function shouldShow(group: { records: readonly AgentActivity[]; turn?: AgentActivity }): boolean {
  if (group.records.length) return true
  const status = group.turn?.status
  return status === 'failed' || status === 'interrupted'
}

/**
 * The turn still in progress: its lifecycle record while the thread says it is running. A turn restored from a
 * provider's own history carries no record of Sotto's watching, so the turn's user message stands in for it and
 * the line reads without a clock rather than not at all.
 */
/** The newest running turn lifecycle record, or undefined when none runs. */
export function runningTurnRecord(activities: readonly AgentActivity[] | undefined): AgentActivity | undefined {
  let latest: AgentActivity | undefined
  for (const record of activities ?? []) {
    if (isTurnRecord(record) && record.status === 'running' && (latest === undefined || record.sequence >= latest.sequence)) {
      latest = record
    }
  }
  return latest
}

export function liveTurnId(thread: Pick<AgentThread, 'status' | 'activities' | 'messages'>): string | null {
  if (thread.status !== 'running') return null
  const latest = runningTurnRecord(thread.activities)
  if (latest !== undefined) return latest.turnId
  for (let index = thread.messages.length - 1; index >= 0; index -= 1) {
    const message = thread.messages[index]!
    if (message.role === 'user') return message.id
  }
  return null
}

/**
 * A turn's steps: every record its work draws as a row, in the order they were reported. Its lifecycle record says how
 * the turn went rather than what it did, and a compaction is a boundary drawn across the transcript, so neither counts.
 */
export function turnSteps(thread: Pick<AgentThread, 'activities'>, turnId: string): AgentActivity[] {
  const steps: AgentActivity[] = []
  let sorted = true
  let lastSequence = Number.NEGATIVE_INFINITY
  for (const record of thread.activities ?? []) {
    if (record.turnId !== turnId || !isStep(record)) continue
    if (record.sequence < lastSequence) sorted = false
    lastSequence = record.sequence
    steps.push(record)
  }
  return sorted ? steps : steps.sort(bySequence)
}
export const isStep = (record: AgentActivity): boolean => !isTurnRecord(record) && record.kind !== 'compaction'
export const stepsLabel = (count: number): string => plural(count, { one: `${{ stepCount: shownCount(count) }} step`, other: `${{ stepCount: shownCount(count) }} steps` })

/** The most recent record of the live turn that is still running: the current action. */
export function currentAction(thread: Pick<AgentThread, 'activities'>, turnId: string): AgentActivity | undefined {
  let latest: AgentActivity | undefined
  for (const record of thread.activities ?? []) {
    if (record.turnId === turnId && !isTurnRecord(record) && record.status === 'running' && (latest === undefined || record.sequence >= latest.sequence)) {
      latest = record
    }
  }
  return latest
}

/** A file's name or a command kept in its own direction inside a sentence of either direction (ADR-0123). */
const isolated = (text: string): string => `\u2068${text}\u2069`

const SHELL_FLAGS: Readonly<Record<string, readonly string[]>> = {
  powershell: ['-command', '-c'], pwsh: ['-command', '-c'], cmd: ['/c', '/k'], bash: ['-c', '-lc'], sh: ['-c', '-lc'], zsh: ['-c', '-lc'],
}

/**
 * The command a shell was asked to run, without the shell: `"C:\\…\\powershell.exe" -Command 'npm test'` reads as `npm test`,
 * and so do `cmd /c npm test` and `bash -lc 'npm test'`. Anything else comes back as it was.
 */
export function innerCommand(command: string): string {
  const text = oneLine(command)
  const parts = /^(?:"([^"]+)"|'([^']+)'|(\S+))\s*(.*)$/u.exec(text)
  if (parts === null) return text
  const name = (parts[1] ?? parts[2] ?? parts[3])!.split(/[\\/]/u).at(-1)!.toLowerCase().replace(/\.exe$/u, '')
  const flags = Object.hasOwn(SHELL_FLAGS, name) ? SHELL_FLAGS[name]! : undefined
  if (flags === undefined) return text
  const words = parts[4]!.split(' ')
  const at = words.findIndex(word => flags.includes(word.toLowerCase()))
  if (at < 0) return text
  const rest = words.slice(at + 1).join(' ').trim()
  // One pair of matching outer quotes comes off. Inside PowerShell's single quotes, two quotes stand for one.
  const quote = rest.charAt(0)
  if (rest.length < 2 || (quote !== "'" && quote !== '"') || !rest.endsWith(quote)) return rest || text
  const inner = rest.slice(1, -1)
  return (quote === "'" ? inner.replaceAll("''", "'") : inner) || text
}

const fileName = (path: string): string => isolated(path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path)

/** A tool that reads a file, by the name its provider gives it: Claude's Read, read_file, Grok's "Read file". */
const READ_TOOL = /^(?:read|view|open)(?:[ _-]?file)?$/iu
/** A provider that says what it reads in the title itself: "Read src/app.ts". */
const READ_TITLE = /^read(?:ing)?\s+(\S.*)$/iu

/** A running step in the working line's words: what the provider reported, and never a guess at what it means. */
function runningWords(record: AgentActivity): string {
  const label = activityLabel(record)
  switch (record.kind) {
    case 'command': {
      if (!record.command) return label.subject
      const command = isolated(innerCommand(record.command))
      return t({ message: `Running ${command}`, comment: 'The working line while a command runs; {command} is the command, such as npm test.' })
    }
    case 'file-change': {
      const changes = record.changes
      if (!changes?.length) return label.subject
      const name = fileName(changes[0]!.path)
      const more = changes.length - 1
      return more > 0
        ? t({ message: `Editing ${name} and ${{ more: shownCount(more) }} more`, comment: 'The working line while files change; {name} is the first file\'s name, such as control.ts.' })
        : t({ message: `Editing ${name}`, comment: 'The working line while a file changes; {name} is the file\'s name, such as control.ts.' })
    }
    case 'subagent': return label.subject
    default: {
      const titled = record.kind === 'tool' ? READ_TITLE.exec(record.title)?.[1] : undefined
      const read = titled ?? (record.kind === 'tool' && READ_TOOL.test(record.title) ? label.preview : '')
      if (read) {
        const name = fileName(read)
        return t({ message: `Reading ${name}`, comment: 'The working line while a tool reads a file; {name} is the file\'s name, such as threads.css.' })
      }
      const subject = label.subject.startsWith('mcp__') ? label.subject.split('__').at(-1)! : label.subject
      return [subject, label.preview].filter(Boolean).join(' ')
    }
  }
}

/** What the working line says while a step runs or a reply arrives (ADR-0134, November 4 amendment). */
export interface WorkingNow {
  /** The line's own words, which the light crosses: what the work is for when the provider said, else the step itself. */
  readonly words: string
  /** Smaller beside them, what is running for it: the step, or the command a step the provider described runs. Empty when the words say it all. */
  readonly detail: string
  /** The detail is a command, set in the code face. */
  readonly code: boolean
  /** What kind of step the detail names, so it carries the same mark as its row in the opened steps; a reply being written is `reply`. */
  readonly step?: AgentActivity['kind'] | 'reply'
  /** All of it as one sentence for assistive tech, with the command even when the line leaves it to the opened steps. */
  readonly spoken: string
  /**
   * The step the line names, when it names one rather than a reply or a wait. With the steps open that step has its own row,
   * so the line leaves it there and carries the turn's words.
   */
  readonly stepId?: string
}

/**
 * What a command is for, in the provider's words: Claude sends a `description` with every shell command it runs. The working
 * line leads with it, and so does the command's row among the opened steps, with the command beside it.
 */
export function stepDescription(record: AgentActivity): string {
  if (record.kind !== 'command') return ''
  const described = activityInput(record)?.description
  return typeof described === 'string' ? oneLine(described) : ''
}

/** A reasoning summary's own heading, the bold first line Codex starts each one with. Nothing else in it is read. */
const SUMMARY_HEADING = /^\s*\*\*([^*\n]{1,160})\*\*\s*(?:\n|$)/u

/**
 * A reasoning summary's text without its heading, which its row already says; the whole text when it has none. Empty when
 * the heading is all it holds.
 */
export function summaryBody(record: Pick<AgentActivity, 'title' | 'text'>): string {
  const text = record.text ?? ''
  if (record.title !== REASONING_SUMMARY_TITLE) return text
  const heading = SUMMARY_HEADING.exec(text)
  return heading ? text.slice(heading[0].length).trim() : text
}

/**
 * The heading of the reasoning summary that led to the work running now. Only a summary with nothing finished after it counts,
 * so a heading from earlier in the turn never speaks for later work.
 */
function reasoningNow(steps: readonly AgentActivity[]): string {
  for (let index = steps.length - 1; index >= 0; index--) {
    const record = steps[index]!
    if (record.kind === 'reasoning') {
      const heading = record.title === REASONING_SUMMARY_TITLE ? SUMMARY_HEADING.exec(record.text ?? '')?.[1] : undefined
      return heading ? oneLine(heading) : ''
    }
    if (record.kind !== 'plan' && record.status !== 'running') return ''
  }
  return ''
}

/**
 * What the working line says the turn is doing now, from its steps alone: the newest step running, else the reply being
 * written, with what it is for when the provider said so. Null when neither is known, which is what thinking and a gap
 * between steps are, since a provider reports its tool calls and not the thinking between them; the Spaceballs words carry
 * that wait (ADR-0134, November 4 amendment). A plan's record stays running for the whole turn, so it never counts as the
 * step, and the line never repeats the plan's item, since the plan's checklist stands above the line (ADR-0134, November 5
 * amendment, "the plan stays in view"). What the work is for comes from a command's own description, then from the
 * reasoning summary that led to it. While a request waits on the
 * user, a permission outranking a question as everywhere else, the line says that instead. Reads without copying.
 */
export function workingNow(steps: readonly AgentActivity[], replyId?: string, waitingOn?: AgentRequest['kind']): WorkingNow | null {
  // A turn held on the user's answer is neither running a step nor writing: the line says what it waits for.
  if (waitingOn !== undefined) {
    const waiting = waitingOn === 'permission'
      ? t({ message: 'Waiting for your permission', comment: 'The working line while a permission request waits on the user, above its card.' })
      : t({ message: 'Waiting for your answer', comment: 'The working line while a question waits on the user, above its card.' })
    return { words: waiting, detail: '', code: false, spoken: waiting }
  }
  const running = steps.findLast(record => record.status === 'running' && record.kind !== 'plan' && record.kind !== 'reasoning')
  const replying = running === undefined && replyId !== undefined && !steps.some(record => record.afterMessageId === replyId)
  if (running === undefined && !replying) return null
  const doing = running ? runningWords(running) : t({ message: 'Writing a reply', comment: 'The working line while the agent writes its reply.' })
  const described = running ? stepDescription(running) : ''
  const purpose = described || (running ? reasoningNow(steps) : '')
  const named = running ? { stepId: running.id } : {}
  if (!purpose) return { words: doing, detail: '', code: false, spoken: doing, ...named }
  const step = running?.kind ?? 'reply'
  // A command sits beside the words as itself, in the code face: its mark already says it runs.
  const command = running?.kind === 'command' && running.command ? isolated(innerCommand(running.command)) : ''
  return { words: purpose, detail: command || doing, code: command !== '', step, spoken: [purpose, doing].join(', '), ...named }
}

/**
 * One part of a command cut around the files it names. `verb` is the command itself, its program and a subcommand such as
 * `npm test` or `git diff`, and `args` what follows it before the first file: flags and a pattern. `folders` are a file's
 * folders and `name` its own name, `between` what stands between one file and the next, and `tail` what follows the last file,
 * such as `| head -n 80`.
 */
export interface CommandPart { readonly text: string; readonly role: 'verb' | 'args' | 'folders' | 'name' | 'between' | 'tail' }

/** The program and, when the next word is a plain word rather than a flag, a path or a quote, its subcommand. */
const COMMAND_VERB = /^\s*[^\s"'|<>&;()]+(?:\s+[a-z][\w:.-]*(?=\s|$))?/iu

/** An argument that names a file in a folder, `src/main/control.ts`: a separator, then a name with an extension. */
const COMMAND_FILE = /(?<=^|\s)([^\s"'|<>&;()-][^\s"'|<>&;()]*[\\/])([^\s\\/"'|<>&;()]+\.[\w-]+)(?=$|[\s|<>&;)])/gu

/**
 * Where a command among the opened steps gives way when its row has no room for it whole: first in the folders of every file
 * it names, then in what follows the last file, then in the files after the first, then in its flags and pattern, and the
 * first file's name last, never its verb, so the command and the file it acts on stay readable:
 * `npm test -- …threadStore.test.ts …workspace.test.ts`.
 * Null for a command that names no file in a folder, which is cut at its end. The working line's own command is always cut at
 * its end (ADR-0134, November 4 amendment); this is for the rows.
 */
export function commandCut(command: string): readonly CommandPart[] | null {
  const text = command.replace(/^\u2068|\u2069$/gu, '')
  const files = [...text.matchAll(COMMAND_FILE)]
  if (!files.length) return null
  const parts: CommandPart[] = []
  const first = files[0]!
  const head = text.slice(0, first.index)
  const verb = COMMAND_VERB.exec(head)?.[0] ?? ''
  // Flags and a pattern give way at their end; a bare space after the verb is part of it.
  const args = head.slice(verb.length)
  if (args.trim()) { if (verb) parts.push({ text: verb, role: 'verb' }); parts.push({ text: args, role: 'args' }) } else if (head) parts.push({ text: head, role: 'verb' })
  files.forEach((found, index) => {
    const end = found.index + found[0].length
    const next = files[index + 1]?.index
    parts.push({ text: found[1]!, role: 'folders' }, { text: found[2]!, role: 'name' })
    if (next !== undefined) parts.push({ text: text.slice(end, next), role: 'between' })
    else if (end < text.length) parts.push({ text: text.slice(end), role: 'tail' })
  })
  return parts
}

/** The plan as it stands: the newest plan record of a turn that has steps, which the working line's checklist shows. */
export const newestPlan = (steps: readonly AgentActivity[]): AgentActivity | undefined => steps.findLast(record => record.kind === 'plan' && record.steps?.length)

/** How far a plan has got, "3 of 7 done", when the turn has a plan to measure by; empty when it has none. */
export function planProgress(steps: readonly AgentActivity[]): string {
  const plan = newestPlan(steps)?.steps
  if (!plan) return ''
  const done = plan.filter(step => step.status === 'completed').length, total = plan.length
  return t({ message: `${{ done: shownCount(done) }} of ${{ total: shownCount(total) }} done`, comment: 'A plan\'s steps: 2 of 5 done.' })
}

/**
 * How long one action holds the turn before the thread says so. Below this, nothing is shown.
 *
 * "Held", not "waiting": `ThreadRow.waitingFor` already means waiting on *you* for an approval or an
 * answer, which is the one case this excludes. The reader still sees the plain word "Waiting".
 */
export const HELD_AFTER_MS = 20_000

/**
 * The one pose the composer has room for, taken by the strongest claim (ADR-0021, ADR-0023, ADR-0061): a watch the
 * provider confirmed, then background agents it confirmed, then one action held past the threshold, then a command
 * left waiting in the background once the turn is over, and last babysitting, which is Sotto's own claim and steps
 * aside while a turn runs.
 */
export type OrnamentPose = 'monitoring' | 'working' | 'held' | 'waiting' | 'babysitting'
export function ornamentPose(facts: {
  readonly monitoring: boolean; readonly agents: boolean; readonly held: boolean; readonly commands: boolean
  readonly babysitting: boolean; readonly running: boolean
}): OrnamentPose | undefined {
  if (facts.monitoring) return 'monitoring'
  if (facts.agents) return 'working'
  if (facts.held) return 'held'
  if (facts.running) return undefined
  if (facts.commands) return 'waiting'
  return facts.babysitting ? 'babysitting' : undefined
}

/** An action Sotto can time, so the readout never has to answer what it would say without a start. */
export type HeldAction = AgentActivity & { readonly startedAt: string }

/**
 * Kinds that can hold a turn on something outside the model. Reasoning and planning are the model
 * working rather than held, and a long one of either says nothing a reader can act on.
 */
const heldKinds = new Set<AgentActivity['kind']>(['command', 'tool', 'subagent'])

/**
 * The running action the live turn is currently held on, whatever its age. Provider neutral: it reads
 * the same `activities` every adapter writes, so it needs no `monitor` lifecycle event to exist.
 */
export function heldAction(thread: Pick<AgentThread, 'status' | 'activities' | 'messages'>): HeldAction | undefined {
  const turnId = liveTurnId(thread)
  if (turnId === null) return undefined
  const action = currentAction(thread, turnId)
  return action !== undefined && heldKinds.has(action.kind) && action.startedAt !== undefined
    ? action as HeldAction : undefined
}

/**
 * Whether an action has run long enough to be worth saying so. Elapsed time is the whole claim: unlike a
 * monitor this is not evidence that the provider is watching anything, and it grants no authority.
 */
export function heldLongEnough(action: Pick<AgentActivity, 'startedAt'>, now: number): boolean {
  const started = action.startedAt === undefined ? Number.NaN : Date.parse(action.startedAt)
  return Number.isFinite(started) && now - started >= HELD_AFTER_MS
}

/** What the readout calls the action: the command as it was run, else the provider's own title. */
export function heldLabel(action: Pick<AgentActivity, 'command' | 'title'>): string {
  return oneLine(action.command ?? '') || oneLine(action.title) || t({ message: 'Running', comment: 'An action that is running, when it has no name of its own.' })
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 10_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
}

/** Native duration when reported, otherwise the recorded start and completion; undefined when neither exists. */
function recordDuration(record: Pick<AgentActivity, 'durationMs' | 'startedAt' | 'completedAt'>): number | undefined {
  if (record.durationMs !== undefined) return record.durationMs
  const start = record.startedAt ? Date.parse(record.startedAt) : Number.NaN
  const end = record.completedAt ? Date.parse(record.completedAt) : Number.NaN
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : undefined
}

/** Under a second a step's time says nothing at a glance, so a folded row leaves it to the open one. */
const QUICK_STEP_MS = 1_000

/** A finished step that took under a second, by the time its provider or Sotto recorded. */
export function quickStep(record: AgentActivity): boolean {
  if (record.status !== 'completed') return false
  const duration = recordDuration(record)
  return duration !== undefined && duration < QUICK_STEP_MS
}

/**
 * Where the shown duration came from. `timingSource` describes the start time, so an observed start
 * with a native duration still reads as the provider's figure; Sotto's own figure is the span between
 * the times it recorded.
 */
export function timingNote(record: AgentActivity, provider: string): string {
  if (record.status === 'running') return ''
  const duration = recordDuration(record)
  if (duration === undefined) return t`Time not recorded`
  const reported = t({ message: `Reported by ${provider}`, comment: 'Where an action\'s time came from; {provider} is the provider\'s name.' })
  if (record.timingSource === 'provider') return reported
  const span = record.startedAt && record.completedAt ? recordDuration({ startedAt: record.startedAt, completedAt: record.completedAt }) : undefined
  return record.timingSource === 'observed' && span !== undefined && (record.durationMs === undefined || record.durationMs === span) ? t`Timed by Sotto` : reported
}

const firstLine = (value: string | undefined): string => (value ?? '').split(/\r?\n/u).map(line => line.trim()).find(Boolean) ?? ''
/** A one-line preview reads as words: heading marks, emphasis and code ticks belong to the Markdown, not the text. */
const plainLine = (value: string | undefined): string => firstLine(value).replace(/^#{1,6}\s+/u, '').replace(/(\*\*|__)(.+?)\1/gu, '$2').replace(/`([^`]+)`/gu, '$1')
const oneLine = (value: string): string => value.replace(/\s+/gu, ' ').trim()

/** "spawnAgent" and "wait_agents" read as words; anything else stays as the provider named it. */
function toolName(title: string): string {
  if (!/^[a-z][A-Za-z0-9]*(?:_[a-z0-9]+)*$/u.test(title) || !/[A-Z_]/u.test(title)) return title
  const words = title.replace(/_/gu, ' ').replace(/([a-z0-9])([A-Z])/gu, '$1 $2').toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export interface ActivityLabel {
  /** Plain words before the subject, such as "Edited". */
  readonly lead: string
  readonly subject: string
  /** Commands and paths are set in the code face. */
  readonly mono: boolean
  /** A short preview after the subject, such as a search query or the first line of a summary. */
  readonly preview: string
}

/** An open multi-file change lists every file below, so its row names the count instead of repeating the first path. */
export function openActivityLabel(record: AgentActivity): ActivityLabel {
  const changes = record.changes ?? []
  const count = changes.length
  return activityLeadKind(record, true) === 'changed'
    ? {
        lead: t({ message: 'Changed', comment: 'Before a count of files: Changed 3 files.' }),
        subject: plural(count, { one: `${{ files: shownCount(count) }} file`, other: `${{ files: shownCount(count) }} files` }), mono: false, preview: '',
      }
    : { ...activityLabel(record), preview: '' }
}

const parsedInputs = new WeakMap<Pick<AgentActivity, 'kind' | 'text'>, { readonly text: string | undefined; readonly value: Record<string, unknown> | null }>()

/**
 * Native tool input the provider reported as JSON (Claude tool_use input, Grok rawInput). Null when the text is
 * prose or not an object: previews and details then use the text as written.
 */
export function activityInput(record: Pick<AgentActivity, 'kind' | 'text'>): Record<string, unknown> | null {
  if (record.kind === 'reasoning' || record.kind === 'plan' || record.kind === 'status' || record.kind === 'turn') return null
  const cached = parsedInputs.get(record)
  if (cached !== undefined && cached.text === record.text) return cached.value
  const text = record.text?.trim()
  let parsed: Record<string, unknown> | null = null
  if (text?.startsWith('{') && text.endsWith('}')) {
    try {
      const value: unknown = JSON.parse(text)
      parsed = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
    } catch { parsed = null }
  }
  parsedInputs.set(record, { text: record.text, value: parsed })
  return parsed
}

/** The input fields that say what a tool acted on, most specific first. */
const PREVIEW_KEYS = ['file_path', 'notebook_path', 'pattern', 'query', 'url', 'path', 'skill', 'description', 'prompt', 'command', 'name'] as const
const PREVIEW_LIMIT = 140

function inputPreview(input: Record<string, unknown> | null): string {
  if (input === null) return ''
  for (const key of PREVIEW_KEYS) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) {
      const line = oneLine(value)
      return line.length > PREVIEW_LIMIT ? `${line.slice(0, PREVIEW_LIMIT - 1)}…` : line
    }
  }
  return ''
}

type ChangeVerb = 'created' | 'deleted' | 'edited' | 'moved' | 'wrote'
const CHANGE_VERBS: Record<string, ChangeVerb> = {
  add: 'created', create: 'created', delete: 'deleted', update: 'edited', edit: 'edited', move: 'moved',
  Write: 'wrote', Edit: 'edited', MultiEdit: 'edited', NotebookEdit: 'edited',
}
/** Before a file's path, such as "Edited src/app.ts". */
const CHANGE_VERB_WORDS: Record<ChangeVerb, MessageDescriptor> = {
  created: msg({ message: 'Created', comment: 'A file change, before the file\'s path.' }),
  deleted: msg({ message: 'Deleted', context: 'file change', comment: 'A file change, before the file\'s path.' }),
  edited: msg({ message: 'Edited', comment: 'A file change, before the file\'s path.' }),
  moved: msg({ message: 'Moved', comment: 'A file change, before the file\'s path.' }),
  wrote: msg({ message: 'Wrote', comment: 'A file change, before the file\'s path.' }),
}
const changeVerbOf = (kind: string): ChangeVerb | undefined => Object.hasOwn(CHANGE_VERBS, kind) ? CHANGE_VERBS[kind] : undefined

/** The verb that leads a row's subject: a file change's, or "Changed" over an open change of several files. */
export type ActivityLeadKind = ChangeVerb | 'changed'

/**
 * Which verb leads a row, if any, so the window draws the verb and its subject as one message: a language puts the
 * path where its grammar wants it (ADR-0123). `open` is the row of an open change, which names its count instead.
 */
export function activityLeadKind(record: AgentActivity, open = false): ActivityLeadKind | null {
  if (record.kind !== 'file-change') return null
  const changes = record.changes
  if (!changes || changes.length === 0) return null
  if (open && changes.length > 1) return 'changed'
  const first = changeVerbOf(changes[0]!.kind) ?? changes[0]!.kind
  for (let i = 1; i < changes.length; i++) {
    const verb = changeVerbOf(changes[i]!.kind) ?? changes[i]!.kind
    if (verb !== first) return 'edited'
  }
  return first === 'created' || first === 'deleted' || first === 'wrote' || first === 'moved' ? first : 'edited'
}

/** A row's verb and subject as one sentence to read aloud, such as "Edited src/app.ts". */
export function spokenActivity(kind: ActivityLeadKind | null, label: Pick<ActivityLabel, 'lead' | 'subject'>): string {
  const subject = label.subject
  switch (kind) {
    case 'created': return t({ message: `Created ${subject}`, comment: 'A file change; {subject} is the file\'s path.' })
    case 'deleted': return t({ message: `Deleted ${subject}`, comment: 'A file change; {subject} is the file\'s path.' })
    case 'edited': return t({ message: `Edited ${subject}`, comment: 'A file change; {subject} is the file\'s path.' })
    case 'moved': return t({ message: `Moved ${subject}`, comment: 'A file change; {subject} is the file\'s path.' })
    case 'wrote': return t({ message: `Wrote ${subject}`, comment: 'A file change; {subject} is the file\'s path.' })
    case 'changed': return t({ message: `Changed ${subject}`, comment: 'An open change of several files; {subject} is how many, such as 3 files.' })
    default: return label.lead ? `${label.lead} ${subject}` : subject
  }
}
/** Codex, Claude and Grok name the same changes differently; an unrecognized kind is shown as reported. */
export const changeVerb = (kind: string): string => {
  const verb = changeVerbOf(kind)
  return verb === undefined ? kind : i18n._(CHANGE_VERB_WORDS[verb])
}

const BEFORE = '--- before\n'
const AFTER = '\n+++ after\n'
const EMPTY_BEFORE_PREFIX = `${BEFORE}${AFTER.slice(1)}`

function beforeAfterRanges(diff: string): { readonly beforeStart: number; readonly beforeEnd: number; readonly afterStart: number; readonly afterEnd: number } | null {
  if (!diff.startsWith(BEFORE)) return null
  // An empty before text puts the after marker straight after the before marker.
  const split = diff.startsWith(EMPTY_BEFORE_PREFIX) ? BEFORE.length - 1 : diff.indexOf(AFTER, BEFORE.length)
  if (split < 0) return null
  return {
    beforeStart: BEFORE.length,
    beforeEnd: Math.max(BEFORE.length, split),
    afterStart: split + AFTER.length,
    afterEnd: diff.length,
  }
}

function appendPrefixed(text: string, start: number, end: number, sign: '-' | '+', out: string[]): void {
  if (end <= start) return
  const trimmedEnd = text.charCodeAt(end - 1) === 10 ? end - 1 : end
  let pos = start
  while (true) {
    const nl = text.indexOf('\n', pos)
    if (nl === -1 || nl >= trimmedEnd) {
      out.push(`${sign}${text.slice(pos, trimmedEnd)}`)
      return
    }
    out.push(`${sign}${text.slice(pos, nl)}`)
    pos = nl + 1
  }
}

/**
 * A readable diff for a reported change. Unified diffs pass through. Claude and Grok report an edit as its
 * whole before and after text, which reads as removed then added lines: what was replaced, not a line-matched diff.
 */
export function displayDiff(diff: string): string {
  const ranges = beforeAfterRanges(diff)
  if (ranges === null) return diff
  const out: string[] = []
  appendPrefixed(diff, ranges.beforeStart, ranges.beforeEnd, '-', out)
  appendPrefixed(diff, ranges.afterStart, ranges.afterEnd, '+', out)
  return out.join('\n')
}

export type ActivityChange = NonNullable<AgentActivity['changes']>[number]

const editPair = (edit: unknown): { old: string; next: string } | null => {
  if (edit === null || typeof edit !== 'object') return null
  const { old_string: old, new_string: next } = edit as Record<string, unknown>
  return typeof old === 'string' && typeof next === 'string' ? { old, next } : null
}

const resolvedChanges = new WeakMap<AgentActivity, { readonly changes: AgentActivity['changes']; readonly change: ActivityChange; readonly text: string | undefined; readonly value: readonly ActivityChange[] }>()

/** Reported changes, with the content Claude's Write and MultiEdit carried in their input when no diff came with them. */
export function activityChanges(record: AgentActivity): readonly ActivityChange[] {
  const changes = record.changes ?? []
  if (record.kind !== 'file-change' || changes.length !== 1 || changes[0]!.diff) return changes
  const change = changes[0]!
  const cached = resolvedChanges.get(record)
  if (cached !== undefined && cached.changes === record.changes && cached.change === change && cached.text === record.text) return cached.value
  const input = activityInput(record)
  let value: readonly ActivityChange[] = changes
  if (typeof input?.content === 'string') {
    const out: string[] = []
    appendPrefixed(input.content, 0, input.content.length, '+', out)
    value = [{ ...change, diff: out.join('\n') }]
  } else if (Array.isArray(input?.edits)) {
    const hunks: string[] = []
    for (let i = 0; i < input.edits.length; i++) {
      const pair = editPair(input.edits[i])
      if (!pair) continue
      const out: string[] = []
      appendPrefixed(pair.old, 0, pair.old.length, '-', out)
      appendPrefixed(pair.next, 0, pair.next.length, '+', out)
      hunks.push(out.join('\n'))
    }
    if (hunks.length) value = [{ ...change, diff: hunks.join('\n@@\n') }]
  }
  resolvedChanges.set(record, { changes: record.changes, change, text: record.text, value })
  return value
}

/** What a tool was given, when it says more than the command or diff the row already shows. */
export function inputDetail(record: AgentActivity): string {
  const input = activityInput(record)
  if (input === null) return ''
  if (record.kind === 'command') return typeof input.description === 'string' ? input.description : ''
  if (record.kind === 'file-change') return ''
  return JSON.stringify(input, null, 2)
}

/** What a compaction reclaimed, naming only the sides the provider actually reported. */
export function compactionSummary(record: AgentActivity): string {
  const before = record.context?.before, after = record.context?.after
  const from = before === undefined ? '' : formatTokenCount(before), to = after === undefined ? '' : formatTokenCount(after)
  if (before !== undefined && after !== undefined) return t({ message: `${from} → ${to} tokens`, comment: 'The context\'s size before and after a compaction, such as 120k → 30k tokens.' })
  if (after !== undefined) return t({ message: `now ${to} tokens`, comment: 'The context\'s size after a compaction.' })
  if (before !== undefined) return t({ message: `was ${from} tokens`, comment: 'The context\'s size before a compaction.' })
  return ''
}

/** A compaction standing on its own, which the transcript draws as a boundary rather than as a card of work. */
export function compactionOf(group: ActivityGroup): AgentActivity | undefined {
  const only = group.records.length === 1 ? group.records[0] : undefined
  return only?.kind === 'compaction' ? only : undefined
}

export function activityLabel(record: AgentActivity): ActivityLabel {
  switch (record.kind) {
    case 'command':
      return record.command ? { lead: '', subject: oneLine(record.command), mono: true, preview: '' } : { lead: '', subject: record.title, mono: false, preview: '' }
    case 'file-change': {
      const changes = record.changes ?? []
      if (!changes.length) return { lead: '', subject: record.title, mono: false, preview: '' }
      const kind = activityLeadKind(record)
      const lead = i18n._(CHANGE_VERB_WORDS[kind === null || kind === 'changed' ? 'edited' : kind])
      const more = changes.length - 1
      return { lead, subject: changes[0]!.path, mono: true, preview: more > 0 ? plural(more, { one: `and ${{ files: shownCount(more) }} more file`, other: `and ${{ files: shownCount(more) }} more files` }) : '' }
    }
    case 'subagent': {
      const input = activityInput(record)
      // A workflow's own entry stands for its run, so the count is of its agents.
      const agents = record.agents?.filter(agent => agent.kind !== 'workflow').length ?? 0
      const described = typeof input?.description === 'string' && input.description.trim() ? oneLine(input.description) : ''
      return { lead: '', subject: described || toolName(record.title), mono: false,
        preview: agents ? plural(agents, { one: '# agent', other: '# agents' }) : input ? '' : plainLine(record.text) }
    }
    case 'plan': {
      const steps = record.steps ?? []
      const done = steps.filter(step => step.status === 'completed').length, total = steps.length
      return { lead: '', subject: record.title, mono: false,
        preview: total ? t({ message: `${{ done: shownCount(done) }} of ${{ total: shownCount(total) }} done`, comment: 'A plan\'s steps: 2 of 5 done.' }) : plainLine(record.text) }
    }
    case 'compaction':
      return { lead: '', subject: record.title, mono: false, preview: compactionSummary(record) }
    case 'status':
      return { lead: '', subject: record.title, mono: false, preview: plainLine(record.error ?? record.text) }
    default: {
      // A reasoning summary reads as what it says, without its title in front: the row's mark already says it is the model's reasoning.
      const summary = record.kind === 'reasoning' && record.title === REASONING_SUMMARY_TITLE ? plainLine(record.text) : ''
      if (summary) return { lead: '', subject: summary, mono: false, preview: '' }
      const input = activityInput(record)
      return { lead: '', subject: record.kind === 'tool' ? toolName(record.title) : record.title, mono: false, preview: input ? inputPreview(input) : plainLine(record.text) }
    }
  }
}

export interface ActivityNode {
  readonly record: AgentActivity
  readonly children: readonly ActivityNode[]
}

const EMPTY_NODES: readonly ActivityNode[] = Object.freeze([])

/**
 * Work a subagent or tool did on behalf of another record sits under that record. A child whose parent is not in
 * the same list (another anchor, or trimmed) stays where it is, so nothing reported is hidden; so do records in a
 * parent cycle.
 */
export function nestActivities(records: readonly AgentActivity[]): readonly ActivityNode[] {
  const len = records.length
  if (len === 0) return EMPTY_NODES
  let anyParent = false
  for (let i = 0; i < len; i++) {
    if (records[i]!.parentId !== undefined) { anyParent = true; break }
  }
  if (!anyParent) {
    const roots = new Array<ActivityNode>(len)
    for (let i = 0; i < len; i++) roots[i] = { record: records[i]!, children: EMPTY_NODES }
    return roots
  }
  const ids = new Set<string>()
  for (let i = 0; i < len; i++) ids.add(records[i]!.id)
  const hasParent = (record: AgentActivity): boolean => record.parentId !== undefined && record.parentId !== record.id && ids.has(record.parentId)
  const children = new Map<string, AgentActivity[]>()
  for (let i = 0; i < len; i++) {
    const record = records[i]!
    if (hasParent(record)) appendToMapList(children, record.parentId!, record)
  }
  const placed = new Set<string>()
  const build = (record: AgentActivity): ActivityNode => {
    placed.add(record.id)
    const nested = children.get(record.id)
    if (nested === undefined) return { record, children: EMPTY_NODES }
    const childNodes: ActivityNode[] = []
    for (let i = 0; i < nested.length; i++) {
      const child = nested[i]!
      if (!placed.has(child.id)) childNodes.push(build(child))
    }
    return { record, children: childNodes.length > 0 ? childNodes : EMPTY_NODES }
  }
  const roots: ActivityNode[] = []
  for (let i = 0; i < len; i++) {
    const record = records[i]!
    if (!hasParent(record)) roots.push(build(record))
  }
  for (let i = 0; i < len; i++) {
    const record = records[i]!
    if (!placed.has(record.id)) roots.push(build(record))
  }
  return roots
}

/** The one fact beside a row. Running rows add their clock separately. */
export function statusText(record: AgentActivity, connected: boolean): string {
  switch (record.status) {
    case 'running': return connected ? t({ message: 'Running', comment: 'An action that is running, beside its row.' }) : t`Last seen running`
    case 'failed': {
      // The word matches the Deny the user pressed and the answer Sotto recorded (#2159).
      if (record.denied) return t({ message: 'Denied', comment: 'An action the user denied, beside its row.' })
      const code = record.exitCode
      return code !== undefined && code !== 0 ? t({ message: `Exit ${code}`, comment: 'A command that ended with this exit code.' }) : t({ message: 'Failed', comment: 'An action or turn that failed.' })
    }
    case 'interrupted': return t({ message: 'Stopped', comment: 'An action or turn that was stopped.' })
    case 'unknown': return t`Outcome unknown`
    default: {
      const duration = recordDuration(record)
      return duration === undefined ? '' : formatDuration(duration)
    }
  }
}

const AGENT_STATUS: Record<string, MessageDescriptor> = {
  pendingInit: msg({ message: 'Starting', comment: 'A background agent\'s status.' }),
  running: msg({ message: 'Running', comment: 'An action that is running, beside its row.' }),
  active: msg({ message: 'Running', comment: 'An action that is running, beside its row.' }),
  completed: msg({ message: 'Completed', comment: 'A background agent\'s status.' }),
  errored: msg({ message: 'Failed', comment: 'An action or turn that failed.' }),
  failed: msg({ message: 'Failed', comment: 'An action or turn that failed.' }),
  shutdown: msg({ message: 'Closed', comment: 'A background agent\'s status.' }),
  notFound: msg({ message: 'Not found', comment: 'A background agent\'s status.' }),
  interrupted: msg({ message: 'Stopped', comment: 'An action or turn that was stopped.' }),
  unknown: msg({ message: 'Unknown', comment: 'A background agent\'s status.' }),
}
export const agentStatusLabel = (status: string): string => Object.hasOwn(AGENT_STATUS, status) ? i18n._(AGENT_STATUS[status]!) : status

/**
 * "Ran 3 commands, changed 2 files": counts of what the provider reported, nothing estimated. A file change the user
 * denied or that failed is a step, not a changed file (#2159); one cut short or never seen to end may be on disk, so it counts.
 */
export function groupSummary(records: readonly AgentActivity[]): string {
  const files = new Set<string>()
  let commands = 0, tools = 0, actions = 0, plans = 0, summaries = 0, thoughts = 0, notices = 0, compactions = 0
  for (const record of records) {
    switch (record.kind) {
      case 'command': commands += 1; break
      case 'file-change':
        if (!changeFailed(record)) {
          if (record.changes?.length) { for (const change of record.changes) files.add(change.path) }
          else files.add(record.id)
        }
        break
      case 'tool': tools += 1; break
      case 'subagent': actions += 1; break
      case 'plan': plans += 1; break
      case 'reasoning':
        if (record.title === THINKING_TITLE) thoughts += 1
        else summaries += 1
        break
      case 'status': notices += 1; break
      case 'compaction': compactions += 1; break
      default: break
    }
  }
  const changed = files.size
  // Each part starts lowercase: they are joined with commas, and the first letter of the whole is made a capital.
  const parts = [
    commands ? plural(commands, { one: `ran ${{ commandCount: shownCount(commands) }} command`, other: `ran ${{ commandCount: shownCount(commands) }} commands` }) : '',
    changed ? plural(changed, { one: `changed ${{ fileCount: shownCount(changed) }} file`, other: `changed ${{ fileCount: shownCount(changed) }} files` }) : '',
    tools ? plural(tools, { one: `used ${{ toolCount: shownCount(tools) }} tool`, other: `used ${{ toolCount: shownCount(tools) }} tools` }) : '',
    actions ? plural(actions, { one: `${{ actionCount: shownCount(actions) }} agent action`, other: `${{ actionCount: shownCount(actions) }} agent actions` }) : '',
    plans ? t({ message: 'updated the plan', comment: 'One part of a list of what a turn did, starting lowercase.' }) : '',
    summaries ? plural(summaries, { one: `${{ summaryCount: shownCount(summaries) }} reasoning summary`, other: `${{ summaryCount: shownCount(summaries) }} reasoning summaries` }) : '',
    thoughts ? plural(thoughts, { one: 'thought once', other: `thought ${{ times: shownCount(thoughts) }} times` }) : '',
    notices ? plural(notices, { one: `${{ noticeCount: shownCount(notices) }} notice`, other: `${{ noticeCount: shownCount(notices) }} notices` }) : '',
    compactions ? t({ message: 'compacted the context', comment: 'One part of a list of what a turn did, starting lowercase.' }) : '',
  ].filter(Boolean)
  const text = parts.join(', ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** How many lines a change added and removed, as its diff shows them. */
export interface LineCounts { readonly added: number; readonly removed: number }

const addCounts = (a: LineCounts, b: LineCounts): LineCounts => ({ added: a.added + b.added, removed: a.removed + b.removed })

function countLinesInRange(text: string, start: number, end: number): { readonly count: number; readonly trimmedEnd: number } {
  if (end <= start) return { count: 0, trimmedEnd: start }
  const trimmedEnd = text.charCodeAt(end - 1) === 10 ? end - 1 : end
  let count = 1
  let at = text.indexOf('\n', start)
  while (at !== -1 && at < trimmedEnd) {
    count++
    at = text.indexOf('\n', at + 1)
  }
  return { count, trimmedEnd }
}

/**
 * The added and removed lines of a reported diff, counted as `displayDiff` draws them, so the count and the diff a press opens
 * agree. A unified diff's own file header is not a line of the file.
 */
export function diffLineCounts(diff: string): LineCounts {
  const ranges = beforeAfterRanges(diff)
  if (ranges !== null) {
    const before = countLinesInRange(diff, ranges.beforeStart, ranges.beforeEnd)
    const after = countLinesInRange(diff, ranges.afterStart, ranges.afterEnd)
    let removed = before.count
    let added = after.count
    // If the last prefixed before-line starts with `--- ` and the first prefixed after-line starts with `+++ `,
    // `displayDiff` places them adjacent and the header-skip rule omits both.
    if (removed > 0 && added > 0 && before.trimmedEnd > ranges.beforeStart) {
      const prevNl = diff.lastIndexOf('\n', before.trimmedEnd - 1)
      const lastBeforeStart = prevNl < ranges.beforeStart ? ranges.beforeStart : prevNl + 1
      if (lastBeforeStart + 3 <= before.trimmedEnd && diff.startsWith('-- ', lastBeforeStart)
        && ranges.afterStart + 3 <= after.trimmedEnd && diff.startsWith('++ ', ranges.afterStart)) {
        removed--
        added--
      }
    }
    return { added, removed }
  }
  let added = 0, removed = 0
  const len = diff.length
  let pos = 0
  while (pos <= len) {
    const nl = diff.indexOf('\n', pos)
    const end = nl === -1 ? len : nl
    const lineLen = end - pos
    if (lineLen >= 4
      && diff.charCodeAt(pos) === 45
      && diff.charCodeAt(pos + 1) === 45
      && diff.charCodeAt(pos + 2) === 45
      && diff.charCodeAt(pos + 3) === 32
      && nl !== -1
      && diff.startsWith('+++ ', nl + 1)) {
      const nextNl = diff.indexOf('\n', nl + 1)
      if (nextNl === -1) break
      pos = nextNl + 1
      continue
    }
    if (lineLen > 0) {
      const first = diff.charCodeAt(pos)
      if (first === 43 /* '+' */) added++
      else if (first === 45 /* '-' */) removed++
    }
    if (nl === -1) break
    pos = nl + 1
  }
  return { added, removed }
}

const recordCounts = new WeakMap<AgentActivity, LineCounts | null>()

/**
 * The lines a file-change record added and removed, or null when Sotto cannot say all of it: a file with no reported diff, a
 * diff its host sent cut (only its start), or a change that did not go through. A partial count would read as the whole one, so
 * there is none. Records are shared across updates, so each one's diffs are read once.
 */
export function activityLineCounts(record: AgentActivity): LineCounts | null {
  if (record.kind !== 'file-change' || record.status === 'failed') return null
  let counts = recordCounts.get(record)
  if (counts === undefined) {
    const changes = activityChanges(record)
    counts = changes.length && changes.every((change, index) => change.diff && !changeDiffIsCut(record, index))
      ? changes.map(change => diffLineCounts(change.diff!)).reduce(addCounts) : null
    recordCounts.set(record, counts)
  }
  return counts
}

/** The lines every file change in the records added and removed, or null when any of them cannot say. */
export function recordsLineCounts(records: readonly AgentActivity[]): LineCounts | null {
  let total: LineCounts | null = null
  for (const record of records) {
    if (record.kind !== 'file-change' || record.status === 'failed') continue
    const counts = activityLineCounts(record)
    if (counts === null) return null
    total = total === null ? counts : addCounts(total, counts)
  }
  return total
}

/** Assistive tech's words for a line count: the marks on screen are not words. */
export function spokenLineCounts({ added, removed }: LineCounts): string {
  return [
    added ? plural(added, { one: `${{ lineCount: shownLineCount(added) }} line added`, other: `${{ lineCount: shownLineCount(added) }} lines added` }) : '',
    removed ? plural(removed, { one: `${{ lineCount: shownLineCount(removed) }} line removed`, other: `${{ lineCount: shownLineCount(removed) }} lines removed` }) : '',
  ].filter(Boolean).join(', ')
}

/** A tool's name without the MCP server's prefix: "mcp__sotto_browser__browser_open" reads as "Browser open". */
const shortToolName = (title: string): string => toolName(title.replace(/^mcp__.+?__/u, ''))
/** A name longer than this would take the line over, so the line counts the tools instead. */
const TOOL_NAME_LIMIT = 24

/** Which tools a turn used, by name where the provider gives short ones: "used Read and Grep", "used Read, Grep and 3 more". */
function toolsPart(records: readonly AgentActivity[]): string {
  const tools = records.length
  if (!tools) return ''
  const names = [...new Set(records.map(record => shortToolName(record.title)))]
  if (names.slice(0, 2).some(name => name === 'Tool' || name.length > TOOL_NAME_LIMIT)) return plural(tools, { one: `used ${{ toolCount: shownCount(tools) }} tool`, other: `used ${{ toolCount: shownCount(tools) }} tools` })
  const first = names[0]!, second = names[1]
  if (second === undefined) return t({ message: `used ${first}`, comment: 'One part of a list of what a turn did, starting lowercase; {first} is a tool\'s name, such as Read.' })
  const more = names.length - 2
  if (more === 0) return t({ message: `used ${first} and ${second}`, comment: 'One part of a list of what a turn did, starting lowercase; {first} and {second} are tools\' names.' })
  return t({ message: `used ${first}, ${second} and ${{ more: shownCount(more) }} more`, comment: 'One part of a list of what a turn did, starting lowercase; {first} and {second} are tools\' names.' })
}

/**
 * What a finished turn did, after its line's count of steps: "Ran 5 commands, used Read and Grep, plan 3 of 7 done". Counts and
 * names the provider reported, nothing estimated. The files it changed have their own line beside it, and a thought did nothing
 * to anything, so neither is here; a turn that did nothing else has no words.
 */
export function workSummary(records: readonly AgentActivity[]): string {
  let commands = 0, actions = 0
  const toolRecords: AgentActivity[] = []
  let latestPlan: AgentActivity | undefined
  for (const record of records) {
    if (!isStep(record)) continue
    if (record.kind === 'command') commands += 1
    else if (record.kind === 'subagent') actions += 1
    else if (record.kind === 'tool') toolRecords.push(record)
    else if (record.kind === 'plan' && record.steps?.length) latestPlan = record
  }
  const progress = latestPlan ? planProgress([latestPlan]) : ''
  const did = [
    commands ? plural(commands, { one: `ran ${{ commandCount: shownCount(commands) }} command`, other: `ran ${{ commandCount: shownCount(commands) }} commands` }) : '',
    toolsPart(toolRecords),
    actions ? plural(actions, { one: `${{ actionCount: shownCount(actions) }} agent action`, other: `${{ actionCount: shownCount(actions) }} agent actions` }) : '',
    progress ? t({ message: `plan ${progress}`, comment: 'One part of a list of what a turn did, starting lowercase; {progress} is how far its plan got, such as 3 of 7 done.' }) : '',
  ].filter(Boolean).join(', ')
  return did.charAt(0).toUpperCase() + did.slice(1)
}

/** The record and change a turn's diff came from, when its host sent the diff cut (ADR-0025, October 18 amendment). */
export interface TurnDiffSource { readonly record: AgentActivity; readonly index: number }

export interface TurnChange {
  readonly path: string
  /** How the file was first touched: a file created then edited still reads as created. */
  readonly verb: string
  /** The same, as the provider named it, so a line can put the verb and the file in one sentence (`changeLeadKind`). */
  readonly kind: string
  /** The lines every diff of the file added and removed, absent when any part of the file cannot say (`activityLineCounts`). */
  readonly lines?: LineCounts
  /** Every diff reported for the path, in the order they happened. */
  readonly diffs: readonly string[]
  /** Beside `diffs`, where each cut diff came from; only a change with a cut diff has it. */
  readonly sources?: readonly (TurnDiffSource | undefined)[]
}

/**
 * Whether the diff a record's change shows is cut: the host sent the diff itself cut, or the change has none and the row
 * draws it from the record's tool input, which was cut.
 */
export function changeDiffIsCut(record: AgentActivity, index: number): boolean {
  if (record.cut === undefined) return false
  if (record.cut.diffs?.some(item => item.index === index)) return true
  return record.cut.text !== undefined && record.changes?.[index]?.diff === undefined
}

const EMPTY_TURN_CHANGES: readonly TurnChange[] = Object.freeze([])

/**
 * Every file a turn changed, first touched first, so a finished turn can say what it left behind. A change the user
 * denied or that failed stays among the turn's steps and is not one of them (#2159).
 */
export function turnChanges(groups: readonly ActivityGroup[]): readonly TurnChange[] {
  const records: AgentActivity[] = []
  for (let g = 0; g < groups.length; g++) {
    const groupRecords = groups[g]!.records
    for (let r = 0; r < groupRecords.length; r++) {
      const record = groupRecords[r]!
      if (record.kind === 'file-change' && !changeFailed(record)) records.push(record)
    }
  }
  if (records.length === 0) return EMPTY_TURN_CHANGES
  if (records.length > 1 && !isSortedBySequence(records)) records.sort(bySequence)
  const files = new Map<string, { path: string; verb: string; kind: string; diffs: string[]; lines?: LineCounts; sources?: (TurnDiffSource | undefined)[] }>()
  const unsure = new Set<string>()
  const seenByPath = new Map<string, Set<string>>()
  for (let r = 0; r < records.length; r++) {
    const record = records[r]!
    const changes = activityChanges(record)
    for (let index = 0; index < changes.length; index++) {
      const change = changes[index]!
      let file = files.get(change.path)
      if (file === undefined) {
        file = { path: change.path, verb: changeVerb(change.kind), kind: change.kind, diffs: [] }
        files.set(change.path, file)
      }
      const isCut = changeDiffIsCut(record, index)
      if (!change.diff || isCut) unsure.add(change.path)
      let seenDiffs = seenByPath.get(change.path)
      if (seenDiffs === undefined) {
        seenDiffs = new Set<string>()
        seenByPath.set(change.path, seenDiffs)
      }
      // A cut diff is only its start, so two edits that open alike are told apart by how long each was whole.
      const seen = change.diff && isCut ? `${change.diff}\u0000${cutDiffBytes(record, index)}` : change.diff
      if (change.diff && seen && !seenDiffs.has(seen)) {
        seenDiffs.add(seen)
        file.diffs.push(change.diff)
        const counts = diffLineCounts(change.diff)
        file.lines = file.lines === undefined ? counts : addCounts(file.lines, counts)
        if (isCut) {
          file.sources ??= file.diffs.slice(0, -1).map(() => undefined)
          file.sources.push({ record, index })
        } else file.sources?.push(undefined)
      }
    }
  }
  for (const path of unsure) delete files.get(path)?.lines
  return [...files.values()]
}

/** Every changed file's lines together, or undefined when any file cannot say. */
export function changesLineCounts(changes: readonly TurnChange[]): LineCounts | undefined {
  if (!changes.length || changes.some(change => change.lines === undefined)) return undefined
  return changes.map(change => change.lines!).reduce(addCounts)
}

/** The verb a file's own row would lead with, for a line that names that one file. */
export const changeLeadKind = (kind: string): ActivityLeadKind => {
  const verb = changeVerbOf(kind)
  return verb === 'created' || verb === 'deleted' || verb === 'wrote' || verb === 'moved' ? verb : 'edited'
}

/** How long a cut diff was whole: its own size when the host cut it, else the size of the tool input it is drawn from. */
function cutDiffBytes(record: AgentActivity, index: number): number | undefined {
  return record.cut?.diffs?.find(item => item.index === index)?.bytes ?? record.cut?.text
}

/** The header of a settled group: how the turn ended and, when recorded, how long it took. */
export function turnHeadline(turn: AgentActivity | undefined, threadRunning: boolean): string {
  if (!turn) return ''
  const duration = recordDuration(turn)
  const took = duration === undefined ? '' : formatDuration(duration)
  switch (turn.status) {
    case 'completed': return took ? t`Worked for ${took}` : t({ message: 'Worked', comment: 'A turn that finished, when its time was not recorded.' })
    case 'failed': return took ? t`Failed after ${took}` : t({ message: 'Failed', comment: 'An action or turn that failed.' })
    case 'interrupted':
      if (turn.steered === true) return took ? t`Steered after ${took}` : t({ message: 'Steered', comment: 'A turn the user redirected with a new message while it ran.' })
      return took ? t`Stopped after ${took}` : t({ message: 'Stopped', comment: 'An action or turn that was stopped.' })
    case 'running': return threadRunning ? t({ message: 'Working', comment: 'A turn that is running.' }) : t`Last seen working`
    default: return t`Outcome unknown`
  }
}

/** Longest run of backticks in the text plus one, so provider output cannot close its own fence. */
export function fenced(text: string, info: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/gu)].map(match => match[0].length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}${info}\n${text.replace(/\n$/u, '')}\n${fence}`
}

/** One turn of the transcript: the user's message, when the page shows it, and every message after it until the next. */
export interface TranscriptTurn {
  readonly key: string
  readonly user?: AgentMessage
  readonly replies: readonly AgentMessage[]
  /** The turn's own message is left out of the conversation; its first reply opens it (`ActivityPlacement.unshown`). */
  readonly unshown?: true
}

/**
 * Splits rendered messages at each user message, and at each reply that opens an unshown turn, so that reply never reads
 * as the answer to the message before it. Messages before the first one (a page that starts mid-turn) form their own turn.
 */
export function splitTurns(messages: readonly AgentMessage[], unshown: ReadonlyMap<string, unknown> = new Map()): TranscriptTurn[] {
  const turns: { key: string; user?: AgentMessage; replies: AgentMessage[]; unshown?: true }[] = []
  for (const message of messages) {
    if (message.role === 'user') turns.push({ key: message.id, user: message, replies: [] })
    else if (unshown.has(message.id)) turns.push({ key: `unshown:${message.id}`, replies: [message], unshown: true })
    else if (turns.length) turns.at(-1)!.replies.push(message)
    else turns.push({ key: `before:${message.id}`, replies: [message] })
  }
  return turns
}

/**
 * The label of a Watcher reply to news: the work its turn did, folded into the reply's header. A finished turn says
 * how long it took; one that failed or stopped says so.
 */
export function newsWorkLabel(turn: AgentActivity | undefined, threadRunning: boolean, startedAt: string | undefined, moments: readonly (string | undefined)[]): string {
  const durationMs = workDuration(turn, startedAt, moments)
  if ((turn?.status ?? 'completed') === 'completed') {
    if (durationMs === undefined) return t({ message: 'After news', comment: 'Watcher\'s work in reply to news Sotto told it.' })
    const took = formatDuration(durationMs)
    return t({ message: `After news · ${took}`, comment: 'Watcher\'s work in reply to news Sotto told it, and how long it took.' })
  }
  const full = workHeadline(turn, threadRunning, startedAt, moments)
  const headline = `${full.charAt(0).toLowerCase()}${full.slice(1)}`
  return t({ message: `After news · ${headline}`, comment: 'Watcher\'s work in reply to news, and how it ended, such as "failed after 4s", starting lowercase.' })
}

/**
 * The line a finished turn folds its work under. A lifecycle record's outcome and duration win; without one (Claude
 * and Grok report none), the turn ran from the user's message to the latest moment recorded for it.
 */
export function workHeadline(turn: AgentActivity | undefined, threadRunning: boolean, startedAt: string | undefined, moments: readonly (string | undefined)[]): string {
  const durationMs = workDuration(turn, startedAt, moments)
  return turnHeadline({ ...turn, status: turn?.status ?? 'completed', ...(durationMs === undefined ? {} : { durationMs }) } as AgentActivity, threadRunning)
}

/** Under this, a turn that only thought took a moment: a question answered from what the thread already knew. */
const MOMENT_MS = 15_000
/**
 * Whether a finished turn only thought, and briefly: it ended as it should, in under fifteen seconds, and every step it took
 * was the model's reasoning, so it ran, read, changed and started nothing. Its Worked for line then says nothing the reply
 * under it does not. Arguments as `workHeadline` takes them, and the turn's records.
 */
export function onlyAMoment(turn: AgentActivity | undefined, startedAt: string | undefined, moments: readonly (string | undefined)[], records: readonly AgentActivity[]): boolean {
  if ((turn?.status ?? 'completed') !== 'completed') return false
  const took = workDuration(turn, startedAt, moments)
  return took !== undefined && took < MOMENT_MS && records.every(record => !isStep(record) || record.kind === 'reasoning')
}

/**
 * Whether a finished turn was quick: it ended as it should, in under fifteen seconds, with one step or none. Its closed
 * Worked for line then keeps its room but shows nothing until the pointer is over the turn or the keyboard reaches it
 * (Zach's pick C, November 6 2026, ADR-0134). Arguments as `workHeadline` takes them, and how many steps the line counts.
 */
export function quietTurn(turn: AgentActivity | undefined, startedAt: string | undefined, moments: readonly (string | undefined)[], steps: number): boolean {
  if ((turn?.status ?? 'completed') !== 'completed' || steps > 1) return false
  const took = workDuration(turn, startedAt, moments)
  return took !== undefined && took < MOMENT_MS
}

function workDuration(turn: AgentActivity | undefined, startedAt: string | undefined, moments: readonly (string | undefined)[]): number | undefined {
  const reported = turn ? recordDuration(turn) : undefined
  if (reported !== undefined) return reported
  const start = startedAt ? Date.parse(startedAt) : Number.NaN
  if (!Number.isFinite(start)) return undefined
  let end = Number.NEGATIVE_INFINITY
  for (const moment of moments) {
    if (!moment) continue
    const at = Date.parse(moment)
    if (Number.isFinite(at) && at > end) end = at
  }
  return Number.isFinite(end) && end > start ? end - start : undefined
}
