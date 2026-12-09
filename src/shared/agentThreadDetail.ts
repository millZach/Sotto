import type { AgentActivity } from './agentActivity'
import type { AgentActivityAppend, AgentActivityDelta, AgentMessage, AgentMessageDelta, AgentThreadDetail,
  AgentThreadDetailDelta, AgentThreadDetailUpdate } from './agents'

/**
 * The detail stream's arithmetic: what changed in one thread's history since the revision the window
 * already holds, how a window turns that back into the history, and how two of them become one.
 * Main diffs, the window applies, and the IPC boundary merges; all three read these rules from here.
 */

export function isAgentThreadDetailDelta(update: AgentThreadDetailUpdate): update is AgentThreadDetailDelta {
  return 'messageDeltas' in update
}

/**
 * What "this activity record changed" means on the detail stream: its identity, its state, and the size
 * of every field that can grow. A same-length replacement of a field's text is not distinguished — the
 * same trade the revision itself makes, and the reason this is cheap enough to run on every frame. A record with a cut
 * body adds the whole sizes its `cut` names; a record without one has the signature it always had.
 */
export function agentActivitySignature(record: AgentActivity): string {
  let changes = ''
  if (record.changes && record.changes.length > 0) {
    for (let i = 0; i < record.changes.length; i++) {
      const change = record.changes[i]!
      if (i > 0) changes += '~'
      changes += `${change.path.length}:${change.kind.length}:${size(change.diff)}:${change.diff ? change.diff.slice(0, 3) : ''}`
    }
  }
  let steps = ''
  if (record.steps && record.steps.length > 0) {
    for (let i = 0; i < record.steps.length; i++) {
      const step = record.steps[i]!
      if (i > 0) steps += '~'
      steps += `${step.text.length}:${step.status}:${size(step.active)}`
    }
  }
  let agents = ''
  if (record.agents && record.agents.length > 0) {
    for (let i = 0; i < record.agents.length; i++) {
      const agent = record.agents[i]!
      if (i > 0) agents += '~'
      agents += `${agent.id}:${agent.status}:${size(agent.message)}`
    }
  }
  // A failed change reread as one the user denied (#2159) keeps its status, so the mark itself is what changed.
  // A diff's first characters catch form changes that keep its length (e.g. placed hunks).
  let out = `${record.turnId}|${record.sequence}|${record.afterMessageId ?? ''}|${record.parentId ?? ''}|${record.kind}|${record.status}|${record.title.length}|${size(record.text)}|${size(record.command)}|${size(record.cwd)}|${size(record.output)}|${size(record.error)}|${record.exitCode ?? ''}|${record.startedAt ?? ''}|${record.completedAt ?? ''}|${record.timingSource ?? ''}|${record.durationMs ?? ''}|${record.context?.before ?? ''}|${record.context?.after ?? ''}|${record.truncated === true ? '1' : ''}|${record.taskUpdatesExcluded === true ? '1' : ''}|${record.denied === true ? '1' : ''}|${changes}|${steps}|${agents}`
  // A picture the step captured (ADR-0170) is named by its digest; a record that gained one is sent again.
  if (record.media) {
    let media = ''
    for (let i = 0; i < record.media.length; i++) {
      const item = record.media[i]!
      if (i > 0) media += '~'
      media += item.callouts ? `${item.digest}:${item.callouts.length}` : item.digest
    }
    out += `|${media}`
  }
  if (record.generates) out += `|${record.generates}`
  // A cut body's kept part can stay the same length as its whole grows, so its whole size is part of what changed.
  if (record.cut) {
    let diffs = ''
    if (record.cut.diffs && record.cut.diffs.length > 0) {
      for (let i = 0; i < record.cut.diffs.length; i++) {
        const item = record.cut.diffs[i]!
        if (i > 0) diffs += ','
        diffs += `${item.index}=${item.bytes}`
      }
    }
    out += `|${record.cut.output ?? ''}:${record.cut.text ?? ''}:${diffs}`
  }
  // A turn on one of the user's own servers (ADR-0124) changes its try and its failure while its status stays the same.
  if (record.ownServer) {
    out += `|${record.ownServer.name.length}:${record.ownServer.model.length}:${record.ownServer.host.length}:${record.ownServer.attempt ?? ''}:${record.ownServer.attempts ?? ''}:${record.ownServer.failure ?? ''}`
  }
  return out
}
function size(value: string | undefined): number { return value === undefined ? -1 : value.length }

/** What a field grew by at its end, `''` when it is as it was, or undefined when it changed any other way. */
function grownBy(before: string | undefined, after: string | undefined): string | undefined {
  if (before === after) return ''
  return before !== undefined && after !== undefined && after.length > before.length && after.startsWith(before) ? after.slice(before.length) : undefined
}

/**
 * The append that takes `held` to `record`, when the record's output, text or both only grew at their end and every other
 * field holds what it held: a command streaming its output into a running record. Undefined for any other change, which
 * goes as the record whole. The other fields are compared by value, not by the signature, which tells some of them apart
 * only by length: a plan whose explanation grew while a step changed to another of the same length goes whole.
 */
function appendOf(held: AgentActivity, record: AgentActivity): AgentActivityAppend | undefined {
  const output = grownBy(held.output, record.output), text = grownBy(held.text, record.text)
  if (output === undefined || text === undefined || !output && !text || !sameBesideBodies(held, record)) return undefined
  return { id: record.id, ...output ? { appendOutput: output } : {}, ...text ? { appendText: text } : {} }
}
/**
 * Whether two records hold the same value in every field but `output` and `text`: identity first, then the JSON of a field
 * that is an object. A field absent and one present as undefined are the same. Fields written in another key order read as
 * changed, which only sends the record whole.
 */
function sameBesideBodies(held: AgentActivity, record: AgentActivity): boolean {
  const before = held as unknown as Record<string, unknown>, after = record as unknown as Record<string, unknown>
  const same = (key: string): boolean => {
    const left = before[key], right = after[key]
    return left === right || typeof left === 'object' && typeof right === 'object' && left !== null && right !== null
      && JSON.stringify(left) === JSON.stringify(right)
  }
  for (const key in after) if (key !== 'output' && key !== 'text' && !same(key)) return false
  for (const key in before) if (key !== 'output' && key !== 'text' && !(key in after) && before[key] !== undefined) return false
  return true
}
/** `record` as an append leaves it: its output and text with the append's joined at their end, every other field as it was. */
function grown(record: AgentActivity, output: string | undefined, text: string | undefined): AgentActivity {
  return { ...record, ...output ? { output: (record.output ?? '') + output } : {}, ...text ? { text: (record.text ?? '') + text } : {} }
}
function isAppend(item: AgentActivityDelta): item is AgentActivityAppend { return !('record' in item) && !('removed' in item) }

export interface DiffedAgentThreadDetail {
  readonly delta: AgentThreadDetailDelta
  readonly applied: AgentThreadDetail
}

/**
 * The delta from the detail a window holds to the history a thread now has, together with the verified applied snapshot
 * so callers (such as `DetailSends`) do not run `applyAgentThreadDetailDelta` a second time. Null when no delta can say it.
 */
export function diffAgentThreadDetailWithApplied(base: AgentThreadDetail,
  next: { readonly messages: readonly AgentMessage[]; readonly activities?: readonly AgentActivity[] | undefined },
  revision: number, activitySignature: (record: AgentActivity) => string = agentActivitySignature): DiffedAgentThreadDetail | null {
  if ((base.activities === undefined) !== (next.activities === undefined)) return null
  if (next.messages.length < base.messages.length) return null
  const messageDeltas: AgentMessageDelta[] = []
  if (base.messages !== next.messages) {
    for (let index = 0; index < base.messages.length; index++) {
      const held = base.messages[index]!
      const message = next.messages[index]!
      if (held === message) continue
      if (message.id !== held.id) return null
      if (held.text === message.text && sameMessageExceptText(held, message)) continue
      const appended = message.text.length > held.text.length && message.text.startsWith(held.text)
        && sameMessageExceptText(held, message)
      messageDeltas.push(appended ? { id: held.id, appendText: message.text.slice(held.text.length) }
        : { message: structuredClone(message) })
    }
    for (let index = base.messages.length; index < next.messages.length; index++) {
      messageDeltas.push({ message: structuredClone(next.messages[index]!) })
    }
  }
  const activityDeltas: AgentActivityDelta[] = []
  // The very list the detail holds has nothing to say: a streamed word leaves a thread's activity as it was, and reading
  // every record of a long thread on every word was the delta's whole cost (#1248).
  const sameActivities = base.activities === next.activities
  // Records the two lists hold at the same place as the very same object did not change. IDs are unique in each list, so
  // what the lists share as their opening run neither names a record after it nor moves, and only the rest is read: a
  // tool's output growing at the end of a long thread reads the records after the last one that is the same.
  let shared = 0
  if (!sameActivities && base.activities && next.activities) {
    const baseActs = base.activities, nextActs = next.activities
    const baseLen = baseActs.length, nextLen = nextActs.length
    const end = Math.min(baseLen, nextLen)
    while (shared < end && baseActs[shared] === nextActs[shared]) shared++
    const baseTail = baseLen - shared
    const nextTail = nextLen - shared
    if (baseTail <= 1 && nextTail <= 1) {
      if (baseTail === 0 && nextTail === 1) {
        activityDeltas.push({ record: structuredClone(nextActs[shared]!) })
      } else if (baseTail === 1 && nextTail === 0) {
        activityDeltas.push({ id: baseActs[shared]!.id, removed: true })
      } else if (baseTail === 1 && nextTail === 1) {
        const held = baseActs[shared]!, record = nextActs[shared]!
        if (held.id !== record.id) {
          activityDeltas.push({ id: held.id, removed: true }, { record: structuredClone(record) })
        } else if (activitySignature(held) !== activitySignature(record)) {
          const append = appendOf(held, record)
          activityDeltas.push(append ?? { record: structuredClone(record) })
        }
      }
    } else {
      const heldRecords = new Map<string, AgentActivity>()
      for (let i = shared; i < baseLen; i++) {
        const record = baseActs[i]!
        heldRecords.set(record.id, record)
      }
      const present = new Set<string>()
      for (let i = shared; i < nextLen; i++) present.add(nextActs[i]!.id)
      for (let i = shared; i < baseLen; i++) {
        const record = baseActs[i]!
        if (!present.has(record.id)) activityDeltas.push({ id: record.id, removed: true })
      }
      for (let i = shared; i < nextLen; i++) {
        const record = nextActs[i]!
        const held = heldRecords.get(record.id)
        if (held === record || (held !== undefined && activitySignature(held) === activitySignature(record))) continue
        // Only grown at its end, as a command's output does while it runs: the new text alone (window only, `AgentActivityAppend`).
        const append = held === undefined ? undefined : appendOf(held, record)
        activityDeltas.push(append ?? { record: structuredClone(record) })
      }
    }
  }
  const delta: AgentThreadDetailDelta = { threadId: base.threadId, baseRevision: base.revision, revision, messageDeltas, activityDeltas }
  // A delta must reproduce exactly the history it describes. Applying it here costs references, not
  // copies, and anything the rules above cannot express is caught before it reaches a window.
  const applied = applyAgentThreadDetailDelta(base, delta)
  if (applied === null) return null
  // The shared opening run is left where it was by the delta, so only what follows it is compared.
  if (!sameOrderFrom(applied.messages, next.messages, 0) || (!sameActivities && !sameOrderFrom(applied.activities, next.activities, shared))) return null
  return { delta, applied }
}

/**
 * The delta from the detail a window holds to the history a thread now has, or null when no delta can
 * say it — a message removed, renumbered or reordered, an activity record that would land in the wrong
 * place. The caller sends the whole detail instead. Everything the delta carries is copied, so the
 * snapshot built from it never references the live thread.
 */
export function diffAgentThreadDetail(base: AgentThreadDetail,
  next: { readonly messages: readonly AgentMessage[]; readonly activities?: readonly AgentActivity[] | undefined },
  revision: number, activitySignature: (record: AgentActivity) => string = agentActivitySignature): AgentThreadDetailDelta | null {
  return diffAgentThreadDetailWithApplied(base, next, revision, activitySignature)?.delta ?? null
}

/**
 * The detail a window holds plus one delta. Every message and record the delta did not touch keeps its
 * identity, so the window's structural sharing still sees an untouched message as the same object.
 * Null when the delta does not follow this detail, which is the window's cue to ask for the whole thing.
 */
/** How many records a delta may carry and still be applied by looking for each from the end. */
const FEW_RECORDS = 8
export function applyAgentThreadDetailDelta(base: AgentThreadDetail, delta: AgentThreadDetailDelta): AgentThreadDetail | null {
  if (delta.threadId !== base.threadId || delta.baseRevision !== base.revision) return null
  // Whether older messages wait in the store is not something a delta says, so it stands as the detail held it (#1990).
  const kept = base.earlierAvailable === undefined ? {} : { earlierAvailable: base.earlierAvailable }
  let messages: AgentMessage[]
  // A delta with no message changes keeps the messages the detail holds, the same list, when that list is frozen:
  // one a caller could still write into is copied as before, so no detail ever shares a list it does not own.
  if (delta.messageDeltas.length === 0 && Object.isFrozen(base.messages)) {
    messages = base.messages as AgentMessage[]
  } else if (delta.messageDeltas.length <= FEW_RECORDS) {
    messages = [...base.messages]
    for (let i = 0; i < delta.messageDeltas.length; i++) {
      const item = delta.messageDeltas[i]!
      const id = messageDeltaId(item)
      let position = messages.length - 1
      while (position >= 0 && messages[position]!.id !== id) position--
      if ('appendText' in item) {
        if (position < 0) return null
        const message = messages[position]!
        messages[position] = { ...message, text: message.text + item.appendText }
      } else if (position < 0) {
        messages.push(item.message)
      } else {
        messages[position] = item.message
      }
    }
  } else {
    messages = [...base.messages]
    const positions = new Map<string, number>()
    for (let i = 0; i < messages.length; i++) positions.set(messages[i]!.id, i)
    for (let i = 0; i < delta.messageDeltas.length; i++) {
      const item = delta.messageDeltas[i]!
      if ('appendText' in item) {
        const position = positions.get(item.id)
        if (position === undefined) return null
        const message = messages[position]!
        messages[position] = { ...message, text: message.text + item.appendText }
        continue
      }
      const position = positions.get(item.message.id)
      if (position === undefined) { positions.set(item.message.id, messages.length); messages.push(item.message) }
      else messages[position] = item.message
    }
  }
  if (base.activities === undefined) {
    return delta.activityDeltas.length > 0 ? null : { threadId: base.threadId, revision: delta.revision, ...kept, messages }
  }
  // A delta with no record in it keeps the records the detail holds, the same list, when that list is frozen: one a caller
  // could still write into is copied as before, so no detail ever shares a list it does not own.
  if (delta.activityDeltas.length === 0 && Object.isFrozen(base.activities)) return { threadId: base.threadId, revision: delta.revision, ...kept, messages, activities: base.activities }
  // A few records, as a streaming tool's output gives them, are found from the end, where a thread's activity changes:
  // the same places the map below gives them, without reading every record of a long thread into it (#1248).
  if (delta.activityDeltas.length <= FEW_RECORDS) {
    const activities = [...base.activities]
    for (let i = 0; i < delta.activityDeltas.length; i++) {
      const item = delta.activityDeltas[i]!
      const id = activityDeltaId(item)
      let position = activities.length - 1
      while (position >= 0 && activities[position]!.id !== id) position--
      if ('removed' in item) { if (position >= 0) activities.splice(position, 1) }
      // An append grows the record held; one this detail does not hold cannot be applied.
      else if (isAppend(item)) { if (position < 0) return null; activities[position] = grown(activities[position]!, item.appendOutput, item.appendText) }
      else if (position >= 0) activities[position] = item.record
      else activities.push(item.record)
    }
    return { threadId: base.threadId, revision: delta.revision, ...kept, messages, activities }
  }
  // Insertion order is the record order, and re-setting a key keeps its place: an updated record stays
  // where it was and a new one lands at the end, which is how the coordinator keeps activity itself.
  const records = new Map<string, AgentActivity>()
  for (let i = 0; i < base.activities.length; i++) {
    const record = base.activities[i]!
    records.set(record.id, record)
  }
  for (let i = 0; i < delta.activityDeltas.length; i++) {
    const item = delta.activityDeltas[i]!
    if ('removed' in item) records.delete(item.id)
    else if (isAppend(item)) {
      const held = records.get(item.id)
      if (held === undefined) return null
      records.set(item.id, grown(held, item.appendOutput, item.appendText))
    } else records.set(item.record.id, item.record)
  }
  return { threadId: base.threadId, revision: delta.revision, ...kept, messages, activities: [...records.values()] }
}

/**
 * Two updates for one thread as a single update, or null when they must both be sent. A whole detail
 * supersedes anything before it; consecutive deltas concatenate, and a message appended twice is
 * appended once. Removals are left alone: their order against an upsert of the same record matters.
 */
export function mergeAgentThreadDetailUpdates(pending: AgentThreadDetailUpdate, next: AgentThreadDetailUpdate): AgentThreadDetailUpdate | null {
  if (pending.threadId !== next.threadId) return null
  if (!isAgentThreadDetailDelta(next)) return next
  if (!isAgentThreadDetailDelta(pending)) return applyAgentThreadDetailDelta(pending, next)
  if (pending.revision !== next.baseRevision) return null
  if (removes(pending) || removes(next)) return null
  const activityDeltas = [...pending.activityDeltas]
  for (const item of next.activityDeltas) {
    const position = activityDeltas.findIndex(held => activityDeltaId(held) === activityDeltaId(item))
    if (position === -1) activityDeltas.push(item)
    else activityDeltas[position] = joinActivity(activityDeltas[position]!, item)
  }
  return { threadId: pending.threadId, baseRevision: pending.baseRevision, revision: next.revision, messageDeltas: foldMessageDeltas(pending, next), activityDeltas }
}

/**
 * Two updates for one thread as one, removals included: applying the result is applying both in turn. A record's
 * entries keep only what still matters, an upsert replacing the one before it in place and a removal dropping an upsert
 * it follows, so a record has at most a removal and then an upsert, and a fold of any number of deltas is bounded by the
 * records they name. A host folds what it holds for a socket client that reads slowly this way (ADR-0025, October 21
 * amendment), where a long thread's deltas remove a record as often as they add one. Null when the two do not follow
 * each other, or a whole cannot take the delta.
 */
export function foldAgentThreadDetailUpdates(pending: AgentThreadDetailUpdate, next: AgentThreadDetailUpdate): AgentThreadDetailUpdate | null {
  if (pending.threadId !== next.threadId) return null
  if (!isAgentThreadDetailDelta(next)) return next
  if (!isAgentThreadDetailDelta(pending)) return applyAgentThreadDetailDelta(pending, next)
  if (pending.revision !== next.baseRevision) return null
  const activityDeltas = [...pending.activityDeltas]
  for (const item of next.activityDeltas) {
    const id = activityDeltaId(item)
    const last = activityDeltas.findLastIndex(held => activityDeltaId(held) === id)
    const held = last === -1 ? undefined : activityDeltas[last]!
    if (held === undefined) { activityDeltas.push(item); continue }
    if (!('removed' in item)) {
      if ('removed' in held) activityDeltas.push(item)
      else activityDeltas[last] = joinActivity(held, item)
      continue
    }
    if ('removed' in held) continue
    activityDeltas.splice(last, 1)
    // With no removal before it, the record may be one the client holds, so the removal still goes.
    if (!activityDeltas.some(entry => activityDeltaId(entry) === id)) activityDeltas.push(item)
  }
  return { threadId: pending.threadId, baseRevision: pending.baseRevision, revision: next.revision, messageDeltas: foldMessageDeltas(pending, next), activityDeltas }
}

/** Both deltas' message changes as one list: a whole message replaces the one before it, and appended text joins it. */
function foldMessageDeltas(pending: AgentThreadDetailDelta, next: AgentThreadDetailDelta): AgentMessageDelta[] {
  const messageDeltas = [...pending.messageDeltas]
  for (const item of next.messageDeltas) {
    const position = messageDeltas.findIndex(held => messageDeltaId(held) === messageDeltaId(item))
    const held = position === -1 ? undefined : messageDeltas[position]!
    if (held === undefined) { messageDeltas.push(item); continue }
    if (!('appendText' in item)) { messageDeltas[position] = item; continue }
    messageDeltas[position] = 'appendText' in held ? { id: held.id, appendText: held.appendText + item.appendText }
      : { message: { ...held.message, text: held.message.text + item.appendText } }
  }
  return messageDeltas
}

function removes(delta: AgentThreadDetailDelta): boolean { return delta.activityDeltas.some(item => 'removed' in item) }
function messageDeltaId(item: AgentMessageDelta): string { return 'appendText' in item ? item.id : item.message.id }
function activityDeltaId(item: AgentActivityDelta): string { return 'record' in item ? item.record.id : item.id }
/**
 * One record's change after another as one: a whole record replaces what came before it, and an append joins the text
 * before it, an earlier append's or a whole record's.
 */
function joinActivity(held: AgentActivityDelta, item: AgentActivityDelta): AgentActivityDelta {
  if (!isAppend(item) || 'removed' in held) return item
  if ('record' in held) return { record: grown(held.record, item.appendOutput, item.appendText) }
  const output = (held.appendOutput ?? '') + (item.appendOutput ?? ''), text = (held.appendText ?? '') + (item.appendText ?? '')
  return { id: held.id, ...output ? { appendOutput: output } : {}, ...text ? { appendText: text } : {} }
}
/**
 * `delta` with each append as the record it leaves, read from `records`, the history the delta takes its thread to: what a
 * reader that is sent whole records is sent, a socket client among them. Each is looked for from the end, where a running
 * command's record is, so a long thread's history is not read for every chunk of output. Null when `records` does not
 * hold one, which a delta made from that history never names.
 */
export function withAppendsWhole(delta: AgentThreadDetailDelta, records: readonly AgentActivity[]): AgentThreadDetailDelta | null {
  if (!delta.activityDeltas.some(isAppend)) return delta
  const activityDeltas: AgentActivityDelta[] = []
  for (const item of delta.activityDeltas) {
    const record = isAppend(item) ? records.findLast(held => held.id === item.id) : undefined
    if (isAppend(item) && record === undefined) return null
    activityDeltas.push(record === undefined ? item : { record: structuredClone(record) })
  }
  return { ...delta, activityDeltas }
}
function sameOrderFrom(applied: readonly { id: string }[] | undefined, next: readonly { id: string }[] | undefined, start: number): boolean {
  if (applied === next) return true
  if (applied === undefined || next === undefined || applied.length !== next.length) return false
  for (let i = start; i < next.length; i++) {
    if (applied[i] !== next[i] && applied[i]!.id !== next[i]!.id) return false
  }
  return true
}
function sameMessageExceptText(base: AgentMessage, next: AgentMessage): boolean {
  return base.role === next.role
    && base.createdAt === next.createdAt && base.commandId === next.commandId
    && sameAttachments(base.attachments, next.attachments)
    // A handover is told apart from the user's words by its provenance, which can arrive after them (ADR-0073).
    && base.handover?.text === next.handover?.text
}
function sameAttachments(base: AgentMessage['attachments'], next: AgentMessage['attachments']): boolean {
  if (base === next) return true
  if (base === undefined || next === undefined) return false
  return base.length === next.length && base.every((item, index) => JSON.stringify(item) === JSON.stringify(next[index]))
}
