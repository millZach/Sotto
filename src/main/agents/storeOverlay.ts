import { AGENT_THREAD_EXCERPT_MAX, type AgentAttachmentReference, type AgentMessage } from '../../shared/agents'
import { sameMessageContent, type ThreadEvent } from '../../shared/threadEvents'
import { EMPTY_WINDOW, noteWindowPositionSource, windowPositionSource, type DeferredHiddenLog, type DeferredHiddenOp, type DeferredHiddenSnapshot, type HiddenMessageEntry, type HiddenStateLog, type HiddenStateSnapshot, type ThreadMessageWindow, type ThreadSummaryMessages, type WindowFloorEntry, type WindowPositionSource } from './threadStore'

/**
 * What main shows of a write it posted and the thread store has not confirmed (#1457): the events laid over what the
 * store returns, the way the store's projection would apply them once they commit. A window, a whole history and a
 * summary each read the store and then these, so a read straight after a post sees it without waiting for the commit.
 */

const defaultLastBefore = (beforePosition: number): number => (beforePosition > 0 ? beforePosition - 1 : -1)

/** Associatively composes two deferred hidden ops for the same ID into one op so each bucket holds at most one op per ID. */
function composeDeferredOp(older: DeferredHiddenOp, newer: DeferredHiddenOp): DeferredHiddenOp {
  if (newer.event.kind === 'message-text-appended') {
    if (older.event.kind === 'message-text-appended') {
      return { seq: newer.seq, event: { kind: 'message-text-appended', at: newer.event.at, messageId: newer.event.messageId, appendText: older.event.appendText + newer.event.appendText } }
    }
    if (older.event.kind === 'message-replaced') {
      return { seq: newer.seq, event: { kind: 'message-replaced', at: older.event.at, message: { ...older.event.message, text: older.event.message.text + newer.event.appendText } } }
    }
  }
  if (newer.event.kind === 'message-replaced') {
    if (older.event.kind === 'message-replaced') {
      return { seq: newer.seq, event: { kind: 'message-replaced', at: newer.event.at, message: replacedMessage(projectedMessage(older.event.message), newer.event.message) } }
    }
    return newer
  }
  return newer
}

function lookupHiddenEntry(
  snapshot: HiddenStateSnapshot | undefined,
  id: string,
): HiddenMessageEntry | undefined {
  if (!snapshot) return undefined
  const history = snapshot.log.entries.get(id)
  if (!history || history.length === 0) return undefined
  const last = history[history.length - 1]!
  if (last.version <= snapshot.version) return last.entry
  let lo = 0
  let hi = history.length - 1
  let found: HiddenMessageEntry | undefined
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const item = history[mid]!
    if (item.version <= snapshot.version) {
      found = item.entry
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found
}

/**
 * Appends `incoming` to an append-only versioned `HiddenStateLog` in O(|incoming|) with zero older-entry copies on
 * linear overlay chains, while forking cleanly if a caller branches from an earlier snapshot.
 */
function appendHiddenState(
  existing: HiddenStateSnapshot | undefined,
  incoming: ReadonlyMap<string, HiddenMessageEntry>,
): HiddenStateSnapshot {
  if (!existing) {
    const entries = new Map<string, { readonly version: number; readonly entry: HiddenMessageEntry }[]>()
    for (const [id, entry] of incoming) entries.set(id, [{ version: 1, entry }])
    return { log: { entries, version: 1 }, version: 1 }
  }
  if (existing.version === existing.log.version) {
    const nextVersion = existing.log.version + 1
    existing.log.version = nextVersion
    for (const [id, entry] of incoming) {
      const history = existing.log.entries.get(id)
      if (history) history.push({ version: nextVersion, entry })
      else existing.log.entries.set(id, [{ version: nextVersion, entry }])
    }
    return { log: existing.log, version: nextVersion }
  }
  // Branching from an earlier snapshot: copy only live entries at `existing.version` so neither branch mutates the other.
  const entries = new Map<string, { readonly version: number; readonly entry: HiddenMessageEntry }[]>()
  for (const id of existing.log.entries.keys()) {
    const entry = lookupHiddenEntry(existing, id)
    if (entry !== undefined) entries.set(id, [{ version: 1, entry }])
  }
  const forked: HiddenStateLog = { entries, version: 2 }
  for (const [id, entry] of incoming) {
    const history = forked.entries.get(id)
    if (history) history.push({ version: 2, entry })
    else forked.entries.set(id, [{ version: 2, entry }])
  }
  return { log: forked, version: 2 }
}

function collectDeletedIds(
  snapshot: HiddenStateSnapshot | undefined,
  extra?: ReadonlyMap<string, HiddenMessageEntry>,
): Set<string> | undefined {
  let deleted: Set<string> | undefined
  if (snapshot) {
    for (const id of snapshot.log.entries.keys()) {
      const entry = lookupHiddenEntry(snapshot, id)
      if (entry !== undefined && entry.message === undefined) (deleted ??= new Set()).add(id)
    }
  }
  if (extra) {
    for (const [id, entry] of extra) {
      if (entry.message === undefined) (deleted ??= new Set()).add(id)
      else deleted?.delete(id)
    }
  }
  return deleted && deleted.size > 0 ? deleted : undefined
}

function lookupDeferredEntry(
  snapshot: DeferredHiddenSnapshot | undefined,
  id: string,
): { readonly version: number; readonly barrier: number; readonly op: DeferredHiddenOp } | undefined {
  if (!snapshot) return undefined
  const history = snapshot.log.entries.get(id)
  if (!history || history.length === 0) return undefined
  const last = history[history.length - 1]!
  if (last.version <= snapshot.version) return last
  let lo = 0
  let hi = history.length - 1
  let found: { readonly version: number; readonly barrier: number; readonly op: DeferredHiddenOp } | undefined
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const item = history[mid]!
    if (item.version <= snapshot.version) {
      found = item
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found
}

/**
 * Appends `incoming` deferred alias-free hidden updates to an append-only versioned `DeferredHiddenLog` in O(|incoming|)
 * with zero older-entry copies on linear chains, while forking cleanly if a caller branches from an earlier snapshot.
 */
function appendDeferredState(
  existing: DeferredHiddenSnapshot | undefined,
  incoming: ReadonlyMap<string, DeferredHiddenOp>,
  hiddenState: HiddenStateSnapshot | undefined,
): DeferredHiddenSnapshot | undefined {
  if (!existing) {
    const entries = new Map<string, { readonly version: number; readonly barrier: number; readonly op: DeferredHiddenOp }[]>()
    for (const [id, op] of incoming) {
      const barrier = lookupHiddenEntry(hiddenState, id)?.seq ?? 0
      if (op.seq <= barrier) continue
      entries.set(id, [{ version: 1, barrier, op }])
    }
    return entries.size > 0 ? { log: { entries, version: 1 }, version: 1 } : undefined
  }
  if (existing.version === existing.log.version) {
    const nextVersion = existing.log.version + 1
    let appended = false
    for (const [id, op] of incoming) {
      const barrier = lookupHiddenEntry(hiddenState, id)?.seq ?? 0
      if (op.seq <= barrier) continue
      const history = existing.log.entries.get(id)
      if (history && history.length > 0) {
        const prev = history[history.length - 1]!
        const composed = prev.op.seq > barrier ? composeDeferredOp(prev.op, op) : op
        history.push({ version: nextVersion, barrier, op: composed })
      } else {
        existing.log.entries.set(id, [{ version: nextVersion, barrier, op }])
      }
      appended = true
    }
    if (!appended) return existing
    existing.log.version = nextVersion
    return { log: existing.log, version: nextVersion }
  }
  // Branching from an earlier snapshot: copy only live entries at `existing.version` so neither branch mutates the other.
  const entries = new Map<string, { readonly version: number; readonly barrier: number; readonly op: DeferredHiddenOp }[]>()
  for (const id of existing.log.entries.keys()) {
    const item = lookupDeferredEntry(existing, id)
    if (item === undefined) continue
    const barrier = lookupHiddenEntry(hiddenState, id)?.seq ?? 0
    if (item.op.seq <= barrier) continue
    entries.set(id, [{ version: 1, barrier: item.barrier, op: item.op }])
  }
  const forked: DeferredHiddenLog = { entries, version: 2 }
  for (const [id, op] of incoming) {
    const barrier = lookupHiddenEntry(hiddenState, id)?.seq ?? 0
    if (op.seq <= barrier) continue
    const history = forked.entries.get(id)
    if (history && history.length > 0) {
      const prev = history[history.length - 1]!
      const composed = prev.op.seq > barrier ? composeDeferredOp(prev.op, op) : op
      history.push({ version: 2, barrier, op: composed })
    } else {
      forked.entries.set(id, [{ version: 2, barrier, op }])
    }
  }
  return forked.entries.size > 0 ? { log: forked, version: 2 } : undefined
}

type ComposedVisibleOp =
  | { readonly kind: 'append'; readonly text: string }
  | { readonly kind: 'replace'; readonly message: AgentMessage }

/** Composes a chronological list of append/replace ops for one ID into per-index suffix ops in one backward O(M) pass. */
function composeSuffixOps(ops: readonly { readonly step: number; readonly event: ThreadEvent }[]): ComposedVisibleOp[] {
  const out = new Array<ComposedVisibleOp>(ops.length)
  let current: ComposedVisibleOp | undefined
  for (let i = ops.length - 1; i >= 0; i--) {
    const event = ops[i]!.event
    if (event.kind === 'message-text-appended') {
      if (current === undefined) current = { kind: 'append', text: event.appendText }
      else if (current.kind === 'append') current = { kind: 'append', text: event.appendText + current.text }
    } else if (event.kind === 'message-replaced') {
      if (current === undefined) {
        current = { kind: 'replace', message: projectedMessage(event.message) }
      } else if (current.kind === 'append') {
        const base = projectedMessage(event.message)
        current = { kind: 'replace', message: { ...base, text: base.text + current.text } }
      } else {
        const older = event.message
        const newer = current.message
        const turnMessageId = older.turnMessageId ?? newer.turnMessageId
        const watcherOwnChange = newer.watcherOwnChange ?? older.watcherOwnChange
        const watcherObservedChanges = newer.watcherObservedChanges ?? older.watcherObservedChanges
        const providerError = newer.providerError === true || older.providerError === true ? true : undefined
        if (turnMessageId !== newer.turnMessageId || watcherOwnChange !== newer.watcherOwnChange
          || watcherObservedChanges !== newer.watcherObservedChanges || providerError !== newer.providerError) {
          current = {
            kind: 'replace',
            message: {
              ...newer,
              ...(turnMessageId === undefined ? {} : { turnMessageId }),
              ...(watcherOwnChange === undefined ? {} : { watcherOwnChange }),
              ...(watcherObservedChanges === undefined ? {} : { watcherObservedChanges }),
              ...(providerError === true ? { providerError: true as const } : {}),
            },
          }
        }
      }
    }
    out[i] = current!
  }
  return out
}

function applyComposedOp(held: AgentMessage, op: ComposedVisibleOp): AgentMessage {
  if (op.kind === 'append') return { ...held, text: held.text + op.text }
  return replacedMessage(held, op.message)
}

/** Canonicalizes attachment fields to `agentAttachmentReferenceSchema`'s key order so alias comparisons match SQLite. */
function normalizeAttachments(attachments: readonly AgentAttachmentReference[]): AgentAttachmentReference[] {
  return attachments.map(item => ({
    id: item.id,
    name: item.name,
    mimeType: item.mimeType,
    sizeBytes: item.sizeBytes,
    ...(item.preview === undefined ? {} : {
      preview: 'available' in item.preview ? { available: true as const } : { dataUrl: item.preview.dataUrl },
    }),
    ...(item.pointed === true ? { pointed: true as const } : {}),
  }))
}

function sameProjectedContent(duplicate: AgentMessage, canonical: AgentMessage): boolean {
  if (duplicate.attachments === undefined) return sameMessageContent(duplicate, canonical)
  const normDup = { ...duplicate, attachments: normalizeAttachments(duplicate.attachments) }
  const normCan = canonical.attachments === undefined ? canonical : { ...canonical, attachments: normalizeAttachments(canonical.attachments) }
  return sameMessageContent(normDup, normCan)
}

/** A message as the store's projection reads it back: the columns it keeps, in the order it reads them. */
export function projectedMessage(message: AgentMessage): AgentMessage {
  return {
    id: message.id, role: message.role, text: message.text, createdAt: message.createdAt,
    ...(message.commandId === undefined ? {} : { commandId: message.commandId }),
    ...(message.turnMessageId === undefined ? {} : { turnMessageId: message.turnMessageId }),
    ...(message.attachments === undefined || message.attachments.length === 0 ? {} : { attachments: normalizeAttachments(message.attachments) }),
    ...(message.watcherOwnChange === undefined ? {} : { watcherOwnChange: message.watcherOwnChange }),
    ...(message.watcherObservedChanges === undefined ? {} : { watcherObservedChanges: message.watcherObservedChanges }),
    ...(message.providerError === true ? { providerError: true as const } : {}),
  }
}

/** A stored message replaced as the projection replaces it: a Sotto mark the replacement omits is kept, and so is its turn anchor. */
function replacedMessage(held: AgentMessage, message: AgentMessage): AgentMessage {
  return projectedMessage({ ...message,
    turnMessageId: held.turnMessageId ?? message.turnMessageId,
    watcherOwnChange: message.watcherOwnChange ?? held.watcherOwnChange,
    watcherObservedChanges: message.watcherObservedChanges ?? held.watcherObservedChanges,
    providerError: message.providerError === true || held.providerError === true ? true : undefined })
}

/**
 * A window of the newest messages with these events laid over it. A message outside the window that an event changes is
 * read from the store with `stored`, and changed there in turn, so an alias decides as the store would. A window asked
 * for in turns keeps every message the events add, so it may hold more turns than asked until it is read again.
 */
export function applyEventsToWindow(
  window: ThreadMessageWindow,
  events: readonly ThreadEvent[],
  stored: (id: string) => AgentMessage | undefined,
): ThreadMessageWindow {
  if (events.length === 0) return window
  const tracksPositions = events.some(event => event.kind === 'message-aliased')
  let source: WindowPositionSource | undefined = windowPositionSource(window)
  let messages: (AgentMessage | undefined)[] | undefined
  let positions: (number | undefined)[] | undefined
  let visibleIndicesById: Map<string, number[]> | undefined
  /** Per-ID append/replace history resolved once via O(N + M) suffix composition at batch end (even when interleaved with adds). */
  let visibleOpHistory: Map<string, { readonly step: number; readonly event: ThreadEvent }[]> | undefined
  let bornStep: Map<number, number> | undefined
  let oldestSlotProgress: Map<string, { readonly slot: number; applied: number; message: AgentMessage }> | undefined
  let currentStep = 0
  let liveCount = window.messages.length
  let firstLiveIndex = 0
  let hasTombstones = false
  let cachedFloor: WindowFloorEntry | undefined = source?.cachedFloor
  const own = (): (AgentMessage | undefined)[] => (messages ??= [...window.messages])
  const ownPositions = (): (number | undefined)[] => {
    if (positions) return positions
    const count = window.messages.length
    if (count === 0) return (positions = [])
    const dense = window.firstPosition >= 0 && window.lastPosition - window.firstPosition + 1 === count
    if (dense) return (positions = window.messages.map((_, index) => window.firstPosition + index))
    const storedPositions = source?.positions()
    if (storedPositions && storedPositions.length === count) return (positions = [...storedPositions])
    return (positions = window.messages.map((_, index) => (
      index === count - 1 ? window.lastPosition
        : index === 0 && window.earlierAvailable ? window.firstPosition : undefined
    )))
  }
  const list = (): readonly (AgentMessage | undefined)[] => messages ?? window.messages
  let { earlierAvailable, firstPosition, lastPosition } = window
  const boundaryPosition = window.firstPosition >= 0 ? window.firstPosition : (source?.boundaryPosition ?? -1)
  /** Persistent versioned hidden-state snapshot carried from the prior overlay; mutations accumulate in `batchHidden` in O(1). */
  let sourceHiddenState: HiddenStateSnapshot | undefined = source?.hiddenState
  let batchHidden: Map<string, HiddenMessageEntry> | undefined
  /** Call-local SQLite/deferred read cache so read-only alias probes never grow or clone hidden state. */
  let readCache: Map<string, AgentMessage | undefined> | undefined
  // Append-only versioned snapshot of deferred alias-free hidden updates: O(1) append and lookup on linear chains.
  let sourceDeferredState: DeferredHiddenSnapshot | undefined = source?.pendingHiddenState
  let deferredSeq = source?.pendingHiddenSeq ?? 0
  let batchDeferred: Map<string, DeferredHiddenOp> | undefined
  let mutatedOutside = false
  const lookupHidden = (id: string): HiddenMessageEntry | undefined => batchHidden?.get(id) ?? lookupHiddenEntry(sourceHiddenState, id)
  const isDeletedOutside = (id: string): boolean => {
    const entry = lookupHidden(id)
    return entry !== undefined && entry.message === undefined
  }
  const applyOp = (current: AgentMessage, op: ThreadEvent): AgentMessage => {
    if (op.kind === 'message-text-appended') return { ...current, text: current.text + op.appendText }
    if (op.kind === 'message-replaced') return replacedMessage(current, op.message)
    return current
  }
  const setHidden = (id: string, value: AgentMessage | undefined): void => {
    mutatedOutside = true
    ;(batchHidden ??= new Map()).set(id, { message: value, seq: deferredSeq })
    readCache?.set(id, value)
    batchDeferred?.delete(id)
  }
  const applyDeferredTo = (id: string, base: AgentMessage | undefined, afterSeq: number): AgentMessage | undefined => {
    if (base === undefined) return base
    let current = base
    const prior = lookupDeferredEntry(sourceDeferredState, id)
    if (prior && prior.op.seq > afterSeq) current = applyOp(current, prior.op.event)
    const batchEntry = batchDeferred?.get(id)
    if (batchEntry && batchEntry.seq > afterSeq) current = applyOp(current, batchEntry.event)
    return current
  }
  const deferHiddenOp = (id: string, event: ThreadEvent): void => {
    if (!earlierAvailable) return
    if (isDeletedOutside(id)) return
    mutatedOutside = true
    const normalized: ThreadEvent = event.kind === 'message-text-appended'
      ? { kind: 'message-text-appended', at: event.at, messageId: event.messageId, appendText: event.appendText }
      : event
    const op: DeferredHiddenOp = { seq: ++deferredSeq, event: normalized }
    const map = (batchDeferred ??= new Map())
    const prev = map.get(id)
    map.set(id, prev ? composeDeferredOp(prev, op) : op)
    if (readCache?.has(id)) {
      const cached = readCache.get(id)
      if (cached !== undefined) readCache.set(id, applyOp(cached, normalized))
    }
  }
  const floorPosition = (): number => {
    if (!earlierAvailable) return -1
    if (cachedFloor !== undefined && (cachedFloor.position < 0 || cachedFloor.messageId === null || !isDeletedOutside(cachedFloor.messageId))) {
      return cachedFloor.position
    }
    if (source && boundaryPosition >= 0) {
      if (source.lastBeforeEntry) {
        // Monotone downward cursor: distinct deleted predecessors step with 0 excluded IDs; only repeated deleted IDs
        // enter the call-local exclusion set so 1,024 duplicates skip in O(1) while 1,024 distinct IDs pass 0 exclusions.
        let cursor = cachedFloor !== undefined ? cachedFloor.position : boundaryPosition
        let seenDeleted: Set<string> | undefined
        let skippedInCall: Set<string> | undefined
        while (cursor > 0) {
          const entry = source.lastBeforeEntry(cursor, skippedInCall)
          if (entry.position < 0) {
            cachedFloor = { position: -1, messageId: null }
            return -1
          }
          if (entry.messageId !== null && isDeletedOutside(entry.messageId)) {
            if (entry.position >= cursor) break
            if (seenDeleted?.has(entry.messageId)) {
              // Bound call-local SQLite exclusions to <= 2 repeated IDs (LRU) so single-ID or 2-ID duplicate runs
              // skip in O(1) queries while mixed repeated IDs stay strictly linear (O(N), never O(N^2)).
              const set = (skippedInCall ??= new Set())
              if (set.has(entry.messageId)) set.delete(entry.messageId)
              else if (set.size >= 2) set.delete(set.values().next().value!)
              set.add(entry.messageId)
            } else {
              ;(seenDeleted ??= new Set()).add(entry.messageId)
            }
            cursor = entry.position
            continue
          }
          cachedFloor = entry
          return entry.position
        }
        cachedFloor = { position: -1, messageId: null }
        return -1
      }
      const deleted = collectDeletedIds(sourceHiddenState, batchHidden)
      const root = source.baseLastBefore ?? source.lastBefore
      return root(boundaryPosition, deleted)
    }
    return boundaryPosition > 0 ? boundaryPosition - 1 : -1
  }
  const readHidden = (id: string, hasInside: boolean): AgentMessage | undefined => {
    if (!earlierAvailable) return undefined
    if (readCache?.has(id)) return readCache.get(id)
    let base: AgentMessage | undefined
    let afterSeq = 0
    const entry = lookupHidden(id)
    if (entry !== undefined) {
      base = entry.message
      afterSeq = entry.seq
    } else if (source?.oldestBefore && boundaryPosition >= 0) base = source.oldestBefore(id, boundaryPosition)
    else if (!hasInside) base = stored(id)
    else return undefined
    const resolved = applyDeferredTo(id, base, afterSeq)
    ;(readCache ??= new Map()).set(id, resolved)
    return resolved
  }
  const visibleSlotsOf = (id: string): readonly number[] | undefined => {
    if (!visibleIndicesById) {
      visibleIndicesById = new Map()
      const current = list()
      for (let index = 0; index < current.length; index++) {
        const msg = current[index]
        if (msg === undefined) continue
        const msgId = msg.id
        const slots = visibleIndicesById.get(msgId)
        if (slots) slots.push(index)
        else visibleIndicesById.set(msgId, [index])
      }
    }
    return visibleIndicesById.get(id)
  }
  const flushVisibleHistory = (): void => {
    if (!visibleOpHistory || visibleOpHistory.size === 0) return
    const target = own()
    for (const [id, ops] of visibleOpHistory) {
      const slots = visibleIndicesById?.get(id)
      if (!slots || slots.length === 0 || ops.length === 0) continue
      const suffix = composeSuffixOps(ops)
      let opIdx = 0
      for (const index of slots) {
        const held = target[index]
        if (held === undefined) continue
        const born = bornStep?.get(index) ?? -1
        while (opIdx < ops.length && ops[opIdx]!.step <= born) opIdx++
        if (opIdx >= ops.length) break
        target[index] = applyComposedOp(held, suffix[opIdx]!)
      }
    }
    visibleOpHistory.clear()
    oldestSlotProgress?.clear()
  }
  const read = (id: string): AgentMessage | undefined => {
    let inside: AgentMessage | undefined
    if (events.length > 1) {
      const slots = visibleSlotsOf(id)
      if (slots && slots.length > 0) {
        const slot0 = slots[0]!
        const ops = visibleOpHistory?.get(id)
        if (ops && ops.length > 0) {
          let prog = oldestSlotProgress?.get(id)
          if (!prog || prog.slot !== slot0) {
            const raw = list()[slot0]!
            const born = bornStep?.get(slot0) ?? -1
            let applied = 0
            while (applied < ops.length && ops[applied]!.step <= born) applied++
            prog = { slot: slot0, applied, message: raw }
            ;(oldestSlotProgress ??= new Map()).set(id, prog)
          }
          while (prog.applied < ops.length) {
            prog.message = applyOp(prog.message, ops[prog.applied++]!.event)
          }
          inside = prog.message
        } else {
          inside = list()[slot0]
        }
      }
    } else {
      inside = list().find(message => message !== undefined && message.id === id)
    }
    // SQLite resolves aliases against the oldest row for `id`; when `earlierAvailable`, any hidden row precedes visible rows.
    const hidden = readHidden(id, inside !== undefined)
    return hidden ?? inside
  }
  const change = (id: string, next: (held: AgentMessage) => AgentMessage | undefined, rawEvent?: ThreadEvent): void => {
    const current = list()
    let matched = false
    let deleting = false
    if (events.length > 1) {
      const slots = visibleSlotsOf(id)
      if (slots && slots.length > 0) {
        matched = true
        if (rawEvent !== undefined && (slots.length > 1 || visibleOpHistory?.has(id))) {
          const map = (visibleOpHistory ??= new Map())
          const ops = map.get(id)
          if (ops) ops.push({ step: currentStep, event: rawEvent })
          else map.set(id, [{ step: currentStep, event: rawEvent }])
        } else {
          for (const index of slots) {
            const held = current[index]
            if (held === undefined) continue
            const changed = next(held)
            if (changed) own()[index] = changed
            else { deleting = true; break }
          }
        }
      }
    } else {
      for (let index = 0; index < current.length; index++) {
        const held = current[index]
        if (held === undefined || held.id !== id) continue
        matched = true
        const changed = next(held)
        if (changed) own()[index] = changed
        else { deleting = true; break }
      }
    }
    if (deleting) {
      const nextMessages = own()
      const nextPositions = ownPositions()
      const tailBefore = nextMessages.length - 1
      let removedFirst = false
      let removedLast = false
      // SQLite's DELETE WHERE message_id = ? removes every matching row; leave interior tombstones (compacted once at
      // batch end) and pop trailing tombstones immediately so interleaved add+alias pairs stay O(1) amortized.
      if (events.length > 1) {
        const slots = visibleSlotsOf(id)
        if (slots) {
          for (const index of slots) {
            if (nextMessages[index] === undefined) continue
            if (index === firstLiveIndex) removedFirst = true
            if (index === tailBefore) removedLast = true
            nextMessages[index] = undefined
            liveCount--
            hasTombstones = true
          }
          visibleIndicesById!.delete(id)
          visibleOpHistory?.delete(id)
          oldestSlotProgress?.delete(id)
        }
      } else {
        for (let index = 0; index < nextMessages.length; index++) {
          const msg = nextMessages[index]
          if (msg === undefined || msg.id !== id) continue
          if (index === firstLiveIndex) removedFirst = true
          if (index === tailBefore) removedLast = true
          nextMessages[index] = undefined
          liveCount--
          hasTombstones = true
        }
      }
      while (nextMessages.length > 0 && nextMessages[nextMessages.length - 1] === undefined) {
        nextMessages.pop()
        nextPositions.pop()
      }
      // Mark removed visible messages absent so a later alias never reloads them from SQLite via `stored`.
      setHidden(id, undefined)
      if (liveCount === 0) {
        firstPosition = -1
        lastPosition = -1
        firstLiveIndex = 0
        hasTombstones = false
      } else {
        if (removedFirst) {
          while (firstLiveIndex < nextMessages.length && nextMessages[firstLiveIndex] === undefined) firstLiveIndex++
          if (earlierAvailable) {
            firstPosition = nextPositions[firstLiveIndex] ?? Math.min(firstPosition + 1, lastPosition)
          }
        }
        if (removedLast) {
          const tail = nextPositions[nextPositions.length - 1]
          lastPosition = tail ?? Math.max(firstPosition >= 0 ? firstPosition : 0, lastPosition - 1)
        }
      }
      return
    }
    if (matched) {
      // Defer hidden-duplicate updates lazily with zero SQLite reads even when aliases appear in the same batch.
      if (rawEvent !== undefined) {
        deferHiddenOp(id, rawEvent)
        return
      }
      const hidden = readHidden(id, true)
      if (hidden) {
        const changed = next(hidden)
        setHidden(id, changed)
      }
      return
    }
    if (rawEvent !== undefined) {
      deferHiddenOp(id, rawEvent)
      return
    }
    const held = readHidden(id, false)
    if (held) {
      const changed = next(held)
      setHidden(id, changed)
    }
  }
  for (let eventIdx = 0; eventIdx < events.length; eventIdx++) {
    currentStep = eventIdx
    const event = events[eventIdx]!
    switch (event.kind) {
      case 'messages-reset':
        messages = []
        visibleIndicesById = undefined
        visibleOpHistory = undefined
        bornStep = undefined
        oldestSlotProgress = undefined
        liveCount = 0
        firstLiveIndex = 0
        hasTombstones = false
        cachedFloor = undefined
        source = undefined
        sourceHiddenState = undefined
        batchHidden = undefined
        readCache = undefined
        if (tracksPositions) positions = []
        sourceDeferredState = undefined
        deferredSeq = 0
        batchDeferred = undefined
        mutatedOutside = false
        earlierAvailable = false
        firstPosition = -1
        lastPosition = -1
        break
      case 'message-added': {
        const nextPosition = liveCount === 0 ? (earlierAvailable ? floorPosition() + 1 : 0) : lastPosition + 1
        const projected = projectedMessage(event.message)
        const target = own()
        const at = target.length
        target.push(projected)
        if (events.length > 1) (bornStep ??= new Map()).set(at, eventIdx)
        if (liveCount === 0) firstLiveIndex = at
        liveCount++
        if (visibleIndicesById) {
          const slots = visibleIndicesById.get(projected.id)
          if (slots) slots.push(at)
          else visibleIndicesById.set(projected.id, [at])
        }
        if (tracksPositions) ownPositions().push(nextPosition)
        if (firstPosition < 0) firstPosition = nextPosition
        lastPosition = nextPosition
        break
      }
      case 'message-text-appended':
        change(event.messageId, held => ({ ...held, text: held.text + event.appendText }), event)
        break
      case 'message-replaced':
        change(event.message.id, held => replacedMessage(held, event.message), event)
        break
      case 'message-aliased': {
        if (event.messageId === event.canonicalId) break
        const duplicate = read(event.messageId)
        if (!duplicate) break
        const canonical = read(event.canonicalId)
        if (canonical && sameProjectedContent(duplicate, canonical)) change(event.messageId, () => undefined)
        break
      }
      case 'answer-given':
        break
    }
  }
  flushVisibleHistory()
  if (!messages && !mutatedOutside) return window
  if (hasTombstones && messages) {
    let write = 0
    for (let index = 0; index < messages.length; index++) {
      const msg = messages[index]
      if (msg === undefined) continue
      if (write !== index) {
        messages[write] = msg
        if (positions) positions[write] = positions[index]
      }
      write++
    }
    messages.length = write
    if (positions) positions.length = write
  }
  const finalMessages = (messages as AgentMessage[] | undefined) ?? window.messages
  const result: ThreadMessageWindow = { ...window, messages: finalMessages, earlierAvailable, firstPosition, lastPosition }
  const carriedHiddenState = !earlierAvailable
    ? undefined
    : batchHidden && batchHidden.size > 0
      ? appendHiddenState(sourceHiddenState, batchHidden)
      : sourceHiddenState
  const carriedDeferred = !earlierAvailable
    ? undefined
    : batchDeferred && batchDeferred.size > 0
      ? appendDeferredState(sourceDeferredState, batchDeferred, carriedHiddenState)
      : sourceDeferredState
  const carriedSeq = earlierAvailable && deferredSeq > 0 ? deferredSeq : undefined
  const carriedFloor = earlierAvailable && cachedFloor !== undefined ? cachedFloor : undefined
  const nextBoundary = firstPosition >= 0 ? firstPosition : boundaryPosition
  const rootLastBefore = source?.baseLastBefore ?? source?.lastBefore ?? defaultLastBefore
  const nextLastBefore: (beforePosition: number, deleted?: ReadonlySet<string>) => number =
    !carriedHiddenState
      ? rootLastBefore
      : batchHidden === undefined && source?.lastBefore
        ? source.lastBefore
        : (beforePosition, deleted) => {
            const ownDeleted = collectDeletedIds(carriedHiddenState)
            const merged = ownDeleted
              ? (deleted ? new Set([...ownDeleted, ...deleted]) : ownDeleted)
              : deleted
            return rootLastBefore(beforePosition, merged)
          }
  if (positions && positions.every((pos): pos is number => pos !== undefined)) {
    if ((finalMessages.length > 0 && lastPosition - firstPosition + 1 !== finalMessages.length) || earlierAvailable) {
      const frozen = [...positions]
      noteWindowPositionSource(result, {
        positions: () => frozen,
        lastBefore: nextLastBefore,
        baseLastBefore: rootLastBefore,
        ...(source?.lastBeforeEntry ? { lastBeforeEntry: source.lastBeforeEntry } : {}),
        ...(carriedFloor ? { cachedFloor: carriedFloor } : {}),
        ...(source?.oldestBefore ? { oldestBefore: source.oldestBefore } : {}),
        ...(earlierAvailable && nextBoundary >= 0 ? { boundaryPosition: nextBoundary } : {}),
        ...(carriedHiddenState ? { hiddenState: carriedHiddenState } : {}),
        ...(carriedDeferred ? { pendingHiddenState: carriedDeferred } : {}),
        ...(carriedSeq !== undefined ? { pendingHiddenSeq: carriedSeq } : {}),
      })
    }
  } else if (source && (earlierAvailable || (finalMessages.length > 0 && lastPosition - firstPosition + 1 !== finalMessages.length))) {
    // Keep position and lastBefore loaders flat (depth <= 1) so thousands of chained overlays never nest closures or overflow the stack.
    const addedDelta = finalMessages.length - window.messages.length
    if (addedDelta === 0 && carriedHiddenState === source.hiddenState
      && carriedDeferred === source.pendingHiddenState && carriedSeq === source.pendingHiddenSeq
      && carriedFloor === source.cachedFloor && nextBoundary === source.boundaryPosition) {
      noteWindowPositionSource(result, source)
    } else if (addedDelta === 0) {
      noteWindowPositionSource(result, {
        positions: source.positions,
        lastBefore: nextLastBefore,
        baseLastBefore: rootLastBefore,
        ...(source.lastBeforeEntry ? { lastBeforeEntry: source.lastBeforeEntry } : {}),
        ...(carriedFloor ? { cachedFloor: carriedFloor } : {}),
        ...(source.oldestBefore ? { oldestBefore: source.oldestBefore } : {}),
        ...(earlierAvailable && nextBoundary >= 0 ? { boundaryPosition: nextBoundary } : {}),
        ...(carriedHiddenState ? { hiddenState: carriedHiddenState } : {}),
        ...(carriedDeferred ? { pendingHiddenState: carriedDeferred } : {}),
        ...(carriedSeq !== undefined ? { pendingHiddenSeq: carriedSeq } : {}),
        ...(source.basePositions ? { basePositions: source.basePositions, baseCount: source.baseCount, baseLastPosition: source.baseLastPosition, addedCount: source.addedCount, firstAddedPosition: source.firstAddedPosition } : {}),
      })
    } else {
      const basePositionsFn = source.basePositions ?? source.positions
      const baseCount = source.baseCount ?? window.messages.length
      const baseLast = source.baseLastPosition ?? window.lastPosition
      const totalAdded = (source.addedCount ?? 0) + addedDelta
      const firstAdded = source.firstAddedPosition ?? firstPosition
      noteWindowPositionSource(result, {
        positions: () => {
          if (baseCount === 0) return Array.from({ length: totalAdded }, (_, index) => firstAdded + index)
          const base = basePositionsFn()
          if (totalAdded <= 0) return base
          return [...base, ...Array.from({ length: totalAdded }, (_, index) => baseLast + 1 + index)]
        },
        lastBefore: nextLastBefore,
        baseLastBefore: rootLastBefore,
        ...(source.lastBeforeEntry ? { lastBeforeEntry: source.lastBeforeEntry } : {}),
        ...(carriedFloor ? { cachedFloor: carriedFloor } : {}),
        ...(source.oldestBefore ? { oldestBefore: source.oldestBefore } : {}),
        ...(earlierAvailable && nextBoundary >= 0 ? { boundaryPosition: nextBoundary } : {}),
        ...(carriedHiddenState ? { hiddenState: carriedHiddenState } : {}),
        ...(carriedDeferred ? { pendingHiddenState: carriedDeferred } : {}),
        ...(carriedSeq !== undefined ? { pendingHiddenSeq: carriedSeq } : {}),
        basePositions: basePositionsFn,
        baseCount,
        baseLastPosition: baseLast,
        addedCount: totalAdded,
        firstAddedPosition: firstAdded,
      })
    }
  } else if (earlierAvailable && (carriedHiddenState || carriedDeferred || carriedFloor || nextBoundary >= 0)) {
    noteWindowPositionSource(result, {
      positions: () => [],
      lastBefore: nextLastBefore,
      baseLastBefore: rootLastBefore,
      ...(source?.lastBeforeEntry ? { lastBeforeEntry: source.lastBeforeEntry } : {}),
      ...(carriedFloor ? { cachedFloor: carriedFloor } : {}),
      ...(nextBoundary >= 0 ? { boundaryPosition: nextBoundary } : {}),
      ...(carriedHiddenState ? { hiddenState: carriedHiddenState } : {}),
      ...(carriedDeferred ? { pendingHiddenState: carriedDeferred } : {}),
      ...(carriedSeq !== undefined ? { pendingHiddenSeq: carriedSeq } : {}),
    })
  }
  return result
}

/**
 * A summary's messages with these events laid over them, for `summaryOf` alone: words appended past what its excerpt
 * shows are left off. An alias, or a replacement that changes a message's role, leaves them as the store holds them
 * until the commit reads them again: an alias takes out a duplicate with the same words, so only its identity and the
 * count can differ meanwhile.
 */
export function applyEventsToSummary(summary: ThreadSummaryMessages, events: readonly ThreadEvent[]): ThreadSummaryMessages {
  if (events.length === 0) return summary
  let { count, user, assistant } = summary
  for (const event of events) {
    switch (event.kind) {
      case 'messages-reset':
        count = 0; user = undefined; assistant = undefined
        break
      case 'message-added': {
        count++
        const message = projectedMessage(event.message)
        if (message.role === 'user') user = message
        else assistant = message
        break
      }
      case 'message-text-appended':
        // Only a summary's excerpt reads the words, so an append past what it shows is not copied.
        if (user?.id === event.messageId && user.text.length < AGENT_THREAD_EXCERPT_MAX) user = { ...user, text: user.text + event.appendText }
        if (assistant?.id === event.messageId && assistant.text.length < AGENT_THREAD_EXCERPT_MAX) assistant = { ...assistant, text: assistant.text + event.appendText }
        break
      case 'message-replaced':
        if (user?.id === event.message.id && event.message.role === 'user') user = replacedMessage(user, event.message)
        if (assistant?.id === event.message.id && event.message.role === 'assistant') assistant = replacedMessage(assistant, event.message)
        break
      case 'message-aliased':
      case 'answer-given':
        break
    }
  }
  return { count, user, assistant }
}

/**
 * One message as the store will hold it once these events commit: read from the store by its ID, with the events that
 * name it laid over it, so a read of one message while a write is in flight reads one message rather than the history.
 * An alias reads its canonical message the same way.
 */
export function applyEventsToMessage(messageId: string, events: readonly ThreadEvent[], stored: (id: string) => AgentMessage | undefined): AgentMessage | undefined {
  if (events.length === 0) return stored(messageId)
  // Find the last reset first so events before it are never indexed or read.
  let startIndex = 0
  let cleared = false
  for (let index = events.length - 1; index >= 0; index--) {
    if (events[index]!.kind === 'messages-reset') {
      startIndex = index + 1
      cleared = true
      break
    }
  }
  // Index events per ID and record alias target checkpoints in one O(N) pass with zero SQLite reads.
  const eventsById = new Map<string, number[]>()
  const snapshotAt = new Map<string, number[]>()
  const noteEvent = (id: string, index: number): void => {
    const list = eventsById.get(id)
    if (list) list.push(index)
    else eventsById.set(id, [index])
  }
  for (let index = startIndex; index < events.length; index++) {
    const event = events[index]!
    switch (event.kind) {
      case 'message-added': noteEvent(event.message.id, index); break
      case 'message-text-appended': noteEvent(event.messageId, index); break
      case 'message-replaced': noteEvent(event.message.id, index); break
      case 'message-aliased':
        if (event.messageId !== event.canonicalId) {
          noteEvent(event.messageId, index)
          const snaps = snapshotAt.get(event.canonicalId)
          if (snaps) snaps.push(index)
          else snapshotAt.set(event.canonicalId, [index])
        }
        break
      case 'messages-reset':
      case 'answer-given':
        break
    }
  }
  interface Cursor {
    state: AgentMessage | undefined
    nextEvPos: number
    nextSnapPos: number
    readonly events: readonly number[] | undefined
    readonly snaps: readonly number[] | undefined
    snapshots: Map<number, AgentMessage | undefined> | undefined
  }
  const cursors = new Map<string, Cursor>()
  const cursorOf = (id: string): Cursor => {
    let cursor = cursors.get(id)
    if (!cursor) {
      cursor = {
        state: cleared ? undefined : stored(id),
        nextEvPos: 0,
        nextSnapPos: 0,
        events: eventsById.get(id),
        snaps: snapshotAt.get(id),
        snapshots: undefined,
      }
      cursors.set(id, cursor)
    }
    return cursor
  }
  const flushSnaps = (cursor: Cursor, upTo: number): void => {
    const snaps = cursor.snaps
    if (!snaps) return
    while (cursor.nextSnapPos < snaps.length && snaps[cursor.nextSnapPos]! <= upTo) {
      ;(cursor.snapshots ??= new Map()).set(snaps[cursor.nextSnapPos++]!, cursor.state)
    }
  }
  // Demand-driven iterative evaluator: each ID advances monotonically and snapshots at alias targets so every event
  // runs at most once, mutual aliases resolve without recursion, and absent/deleted IDs never read canonical targets.
  interface Frame {
    readonly limit: number
    readonly cursor: Cursor
    waitingAlias?: boolean | undefined
  }
  const stack: Frame[] = [{ limit: events.length, cursor: cursorOf(messageId) }]
  let lastResult: AgentMessage | undefined
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!
    const { cursor } = frame
    if (frame.waitingAlias) {
      frame.waitingAlias = false
      if (cursor.state !== undefined && lastResult !== undefined && sameProjectedContent(cursor.state, lastResult)) {
        cursor.state = undefined
      }
    }
    const list = cursor.events
    let paused = false
    while (list && cursor.nextEvPos < list.length && list[cursor.nextEvPos]! < frame.limit) {
      const evIndex = list[cursor.nextEvPos]!
      flushSnaps(cursor, evIndex)
      cursor.nextEvPos++
      const event = events[evIndex]!
      switch (event.kind) {
        case 'message-added':
          // A second row under the same identity is never the one read back.
          if (cursor.state === undefined) cursor.state = projectedMessage(event.message)
          break
        case 'message-text-appended':
          if (cursor.state !== undefined) cursor.state = { ...cursor.state, text: cursor.state.text + event.appendText }
          break
        case 'message-replaced':
          if (cursor.state !== undefined) cursor.state = replacedMessage(cursor.state, event.message)
          break
        case 'message-aliased': {
          if (cursor.state === undefined) break
          const canonicalCursor = cursorOf(event.canonicalId)
          if (canonicalCursor.snapshots?.has(evIndex)) {
            const canonical = canonicalCursor.snapshots.get(evIndex)
            if (canonical !== undefined && sameProjectedContent(cursor.state, canonical)) cursor.state = undefined
          } else {
            frame.waitingAlias = true
            stack.push({ limit: evIndex, cursor: canonicalCursor })
            paused = true
          }
          break
        }
        case 'messages-reset':
        case 'answer-given':
          break
      }
      if (paused) break
    }
    if (paused) continue
    flushSnaps(cursor, frame.limit)
    lastResult = cursor.state
    stack.pop()
  }
  return lastResult
}

/** A message's identity as the store lists it: what an adapter recognises a stored message by. */
export interface MessageIdentity { readonly id: string; readonly role: AgentMessage['role']; readonly turnMessageId?: string }

const identityOf = (message: AgentMessage): MessageIdentity =>
  ({ id: message.id, role: message.role, ...(message.turnMessageId === undefined ? {} : { turnMessageId: message.turnMessageId }) })

/**
 * Every message's identity, oldest first, as the store will list them once these events commit. It reads identities, not
 * words: only an alias reads the two messages it names, to decide as the projection does.
 */
export function applyEventsToIdentities(identities: readonly MessageIdentity[], events: readonly ThreadEvent[], stored: (id: string) => AgentMessage | undefined): readonly MessageIdentity[] {
  if (events.length === 0) return identities
  let startIndex = 0
  let cleared = false
  let neededUntil: Map<string, number> | undefined
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!
    if (event.kind === 'messages-reset') {
      startIndex = index + 1
      cleared = true
      break
    }
    if (event.kind === 'message-aliased' && event.messageId !== event.canonicalId) {
      neededUntil ??= new Map()
      const prevDup = neededUntil.get(event.messageId)
      if (prevDup === undefined || index + 1 > prevDup) neededUntil.set(event.messageId, index + 1)
      const prevCan = neededUntil.get(event.canonicalId)
      if (prevCan === undefined || index > prevCan) neededUntil.set(event.canonicalId, index)
    }
  }
  let entries: (MessageIdentity | undefined)[] = cleared ? [] : [...identities]
  let createdSteps: number[] | undefined
  let deletedCount = 0
  let indicesById: Map<string, number[]> | undefined
  /** Per-ID replacement history resolved once in O(N) at the end even when `message-replaced` and `message-added` interleave. */
  let replacesById: Map<string, { readonly step: number; readonly role: AgentMessage['role']; readonly turnMessageId?: string | undefined }[]> | undefined
  const indexMap = (): Map<string, number[]> => {
    if (indicesById) return indicesById
    indicesById = new Map()
    for (let index = 0; index < entries.length; index++) {
      const item = entries[index]
      if (!item) continue
      const slots = indicesById.get(item.id)
      if (slots) slots.push(index)
      else indicesById.set(item.id, [index])
    }
    return indicesById
  }
  const trackIndex = (id: string, index: number): void => {
    if (!indicesById) return
    const slots = indicesById.get(id)
    if (slots) slots.push(index)
    else indicesById.set(id, [index])
  }
  // Share message state across aliases in one O(N) forward pass so each aliased ID is read from `stored` at most once.
  const states = neededUntil ? new Map<string, AgentMessage | undefined>() : undefined
  const held = (id: string): AgentMessage | undefined => {
    if (!states!.has(id)) states!.set(id, cleared ? undefined : stored(id))
    return states!.get(id)
  }
  const neededAt = (id: string, index: number): boolean => {
    if (!neededUntil) return false
    const until = neededUntil.get(id)
    return until !== undefined && index < until
  }
  for (let index = startIndex; index < events.length; index++) {
    const event = events[index]!
    switch (event.kind) {
      case 'messages-reset':
        entries = []
        createdSteps = undefined
        deletedCount = 0
        indicesById?.clear()
        replacesById?.clear()
        states?.clear()
        cleared = true
        break
      case 'message-added': {
        const projected = projectedMessage(event.message)
        const at = entries.length
        entries.push(identityOf(projected))
        if (createdSteps) createdSteps.push(index)
        else if (replacesById?.has(projected.id)) {
          createdSteps = new Array<number>(at).fill(-1)
          createdSteps.push(index)
        }
        trackIndex(projected.id, at)
        if (neededAt(projected.id, index) && !held(projected.id)) states!.set(projected.id, projected)
        break
      }
      case 'message-text-appended': {
        const message = neededAt(event.messageId, index) ? held(event.messageId) : undefined
        if (message) states!.set(event.messageId, { ...message, text: message.text + event.appendText })
        break
      }
      case 'message-replaced': {
        const id = event.message.id
        if (indexMap().has(id)) {
          const item = { step: index, role: event.message.role, ...(event.message.turnMessageId === undefined ? {} : { turnMessageId: event.message.turnMessageId }) }
          const history = replacesById?.get(id)
          if (history) history.push(item)
          else (replacesById ??= new Map()).set(id, [item])
        }
        const message = neededAt(id, index) ? held(id) : undefined
        if (message) states!.set(id, replacedMessage(message, event.message))
        break
      }
      case 'message-aliased': {
        if (event.messageId === event.canonicalId) break
        const map = indexMap()
        const dupSlots = map.get(event.messageId)
        if (!dupSlots || !map.has(event.canonicalId)) break
        const duplicate = held(event.messageId)
        if (!duplicate) break
        const canonical = held(event.canonicalId)
        if (canonical && sameProjectedContent(duplicate, canonical)) {
          for (const at of dupSlots) {
            if (entries[at] !== undefined) { entries[at] = undefined; deletedCount++ }
          }
          map.delete(event.messageId)
          replacesById?.delete(event.messageId)
          states!.set(event.messageId, undefined)
        }
        break
      }
      case 'answer-given':
        break
    }
  }
  if (replacesById && replacesById.size > 0) {
    const map = indexMap()
    for (const [id, replaces] of replacesById) {
      const slots = map.get(id)
      if (!slots || replaces.length === 0) continue
      // Suffix scan gives the first turn anchor from each replacement onward; final role is always the last replacement's role.
      const firstTurnFrom: (string | undefined)[] = new Array<string | undefined>(replaces.length)
      let nextTurn: string | undefined
      for (let i = replaces.length - 1; i >= 0; i--) {
        if (replaces[i]!.turnMessageId !== undefined) nextTurn = replaces[i]!.turnMessageId
        firstTurnFrom[i] = nextTurn
      }
      const finalRole = replaces[replaces.length - 1]!.role
      let repIndex = 0
      for (const at of slots) {
        const current = entries[at]
        if (!current) continue
        const born = createdSteps ? (createdSteps[at] ?? -1) : -1
        while (repIndex < replaces.length && replaces[repIndex]!.step <= born) repIndex++
        if (repIndex >= replaces.length) break
        const turnMessageId = current.turnMessageId ?? firstTurnFrom[repIndex]
        entries[at] = { id: current.id, role: finalRole, ...(turnMessageId === undefined ? {} : { turnMessageId }) }
      }
    }
  }
  return deletedCount === 0 ? (entries as MessageIdentity[]) : entries.filter((item): item is MessageIdentity => item !== undefined)
}

/** Whether these events only add to messages and change them in place, so every stored message keeps its position. */
export function keepsPositions(events: readonly ThreadEvent[]): boolean {
  return events.every(event => event.kind !== 'messages-reset' && event.kind !== 'message-aliased')
}

/**
 * A page of a thread's history read by count (`readMessages` with `limit` and `beforePosition`) with events laid over it
 * that keep every stored message's position (`keepsPositions`): stored messages keep theirs, and each added message takes
 * the next after the store's last. `lastStored` is the store's last position, or -1. Only the page is read.
 */
export function pageWithEvents(read: (options: { limit?: number; beforePosition?: number }) => ThreadMessageWindow, lastStored: number,
  events: readonly ThreadEvent[], options: { limit?: number; beforePosition?: number }): ThreadMessageWindow {
  let addedTotal = 0
  for (const event of events) if (event.kind === 'message-added') addedTotal++
  const last = lastStored + addedTotal
  const end = Math.min(options.beforePosition ?? last + 1, last + 1)
  const first = options.limit === undefined ? 0 : Math.max(0, end - options.limit)
  if (end <= first) return EMPTY_WINDOW
  const storedEnd = Math.min(end, lastStored + 1)
  const storedWindow = storedEnd > first ? read({ limit: storedEnd - first, beforePosition: storedEnd }) : undefined
  const fromStore = storedWindow ? storedWindow.messages : []
  const messages: AgentMessage[] = [...fromStore]
  const at = new Map<string, number[]>()
  const noteIndex = (id: string, index: number): void => {
    const existing = at.get(id)
    if (existing) existing.push(index)
    else at.set(id, [index])
  }
  for (let index = 0; index < messages.length; index++) noteIndex(messages[index]!.id, index)
  // Apply events in chronological order, resolving multi-slot append/replace history via O(N + M) suffix composition.
  let pageOpHistory: Map<string, { readonly step: number; readonly event: ThreadEvent }[]> | undefined
  let pageBornStep: Map<number, number> | undefined
  let nextPos = lastStored + 1
  let firstAddedPos = -1
  let lastAddedPos = -1
  for (let step = 0; step < events.length; step++) {
    const event = events[step]!
    if (event.kind === 'message-added') {
      const pos = nextPos++
      if (pos >= first && pos < end) {
        const index = messages.length
        messages.push(projectedMessage(event.message))
        noteIndex(event.message.id, index)
        ;(pageBornStep ??= new Map()).set(index, step)
        if (firstAddedPos < 0) firstAddedPos = pos
        lastAddedPos = pos
      }
    } else if (event.kind === 'message-text-appended') {
      const indices = at.get(event.messageId)
      if (indices && (indices.length > 1 || pageOpHistory?.has(event.messageId))) {
        const map = (pageOpHistory ??= new Map())
        const ops = map.get(event.messageId)
        if (ops) ops.push({ step, event })
        else map.set(event.messageId, [{ step, event }])
      } else if (indices) {
        for (const index of indices) messages[index] = { ...messages[index]!, text: messages[index]!.text + event.appendText }
      }
    } else if (event.kind === 'message-replaced') {
      const indices = at.get(event.message.id)
      if (indices && (indices.length > 1 || pageOpHistory?.has(event.message.id))) {
        const map = (pageOpHistory ??= new Map())
        const ops = map.get(event.message.id)
        if (ops) ops.push({ step, event })
        else map.set(event.message.id, [{ step, event }])
      } else if (indices) {
        for (const index of indices) messages[index] = replacedMessage(messages[index]!, event.message)
      }
    }
  }
  if (pageOpHistory && pageOpHistory.size > 0) {
    for (const [id, ops] of pageOpHistory) {
      const indices = at.get(id)
      if (!indices || indices.length === 0 || ops.length === 0) continue
      const suffix = composeSuffixOps(ops)
      let opIdx = 0
      for (const index of indices) {
        const born = pageBornStep?.get(index) ?? -1
        while (opIdx < ops.length && ops[opIdx]!.step <= born) opIdx++
        if (opIdx >= ops.length) break
        messages[index] = applyComposedOp(messages[index]!, suffix[opIdx]!)
      }
    }
  }
  if (messages.length === 0) return EMPTY_WINDOW
  const pageFirst = storedWindow && storedWindow.messages.length > 0 ? storedWindow.firstPosition : (firstAddedPos >= 0 ? firstAddedPos : first)
  const pageLast = lastAddedPos >= 0 ? lastAddedPos : (storedWindow ? storedWindow.lastPosition : end - 1)
  const pageEarlier = storedWindow
    ? (storedWindow.messages.length > 0 ? storedWindow.earlierAvailable : false)
    : first > 0
  return { messages, earlierAvailable: pageEarlier, firstPosition: pageFirst, lastPosition: pageLast }
}
