import type { AgentActivity } from './agentActivity'
import type { AgentThreadDetail, AgentThreadDetailDelta } from './agents'
import { agentActivitySignature } from './agentThreadDetail'

/**
 * Cut bodies (ADR-0025, October 18 amendment; `docs/host-protocol.md` under `activity-bodies`). A desktop that accepts
 * `activity-bodies` is sent each activity record with every body over this many UTF-8 bytes cut down to its first or last
 * part, and fetches the whole record with `activity-body` when its row opens. The bodies are a record's `output`, its
 * `text` and each of its changes' `diff`; every other field goes whole.
 */
export const ACTIVITY_BODY_LIMIT = 2_048

/** Which end of a body a cut keeps: command output its end, where the result is, and text and diffs their start. */
type Keep = 'start' | 'end'
type Cut = NonNullable<AgentActivity['cut']>

const nodeByteLength = (globalThis as { Buffer?: { byteLength?: (value: string, encoding: string) => number } }).Buffer?.byteLength

export const utf8Bytes = (value: string): number => {
  if (nodeByteLength !== undefined && value.length >= 64) return nodeByteLength(value, 'utf8')
  // Short strings and browser fallback: most bodies are ASCII, and counting them needs no encoding.
  let bytes = 0
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length && (value.charCodeAt(index + 1) & 0xfc00) === 0xdc00) { bytes += 4; index++ }
    else bytes += 3
  }
  return bytes
}

/**
 * Whether any cuttable body field (`output`, `text`, or `changes[].diff`) could possibly exceed `limit` UTF-8 bytes.
 * Every UTF-16 code unit encodes to at most 3 UTF-8 bytes (4 bytes across 2 units for surrogate pairs), so records that
 * fail this check can never be cut and need neither `utf8Bytes` scans nor signature lookups.
 */
export function mayExceedActivityBodyLimit(record: AgentActivity, limit = ACTIVITY_BODY_LIMIT): boolean {
  if (record.output !== undefined && record.output.length * 3 > limit) return true
  if (record.text !== undefined && record.text.length * 3 > limit) return true
  const changes = record.changes
  if (changes !== undefined) {
    for (let index = 0; index < changes.length; index++) {
      const diff = changes[index]!.diff
      if (diff !== undefined && diff.length * 3 > limit) return true
    }
  }
  return false
}

/**
 * The part of `value` a cut keeps: at most `limit` UTF-8 bytes from the kept end, ending (or, for the end, starting) at a
 * line break, so no line shows half. A window with no line break in it keeps nothing. Never splits a surrogate pair.
 */
export function cutText(value: string, keep: Keep, limit = ACTIVITY_BODY_LIMIT): string {
  if (value.length * 3 <= limit) return value
  if (keep === 'start') {
    let bytes = 0, end = 0
    while (end < value.length) {
      const code = value.charCodeAt(end)
      let stepBytes: number
      let units = 1
      if (code < 0x80) stepBytes = 1
      else if (code < 0x800) stepBytes = 2
      else if (code >= 0xd800 && code <= 0xdbff && end + 1 < value.length && (value.charCodeAt(end + 1) & 0xfc00) === 0xdc00) {
        stepBytes = 4
        units = 2
      } else stepBytes = 3
      if (bytes + stepBytes > limit) break
      bytes += stepBytes
      end += units
    }
    if (end >= value.length) return value
    // The window ends where a line does, or is shortened back to the last line break inside it.
    if (value[end] === '\n') return value.slice(0, end)
    const lastBreak = value.lastIndexOf('\n', end - 1)
    return lastBreak < 0 ? '' : value.slice(0, lastBreak)
  }
  let bytes = 0, start = value.length
  while (start > 0) {
    // A low surrogate preceded by a high one is one code point of four bytes.
    const code = value.charCodeAt(start - 1)
    let stepBytes: number
    let units = 1
    if (code < 0x80) stepBytes = 1
    else if (code < 0x800) stepBytes = 2
    else if ((code & 0xfc00) === 0xdc00 && start >= 2 && (value.charCodeAt(start - 2) & 0xfc00) === 0xd800) {
      stepBytes = 4
      units = 2
    } else stepBytes = 3
    if (bytes + stepBytes > limit) break
    bytes += stepBytes
    start -= units
  }
  if (start <= 0) return value
  if (value[start - 1] === '\n') return value.slice(start)
  const firstBreak = value.indexOf('\n', start)
  return firstBreak < 0 ? '' : value.slice(firstBreak + 1)
}

/** A JSON string literal's UTF-8 size, quotes and escapes included. */
const literalBytes = (value: string): number => utf8Bytes(JSON.stringify(value))

/** `value` shortened so its JSON literal takes at most `limit` bytes, at a line break when one is in reach. */
function shortenString(value: string, limit: number): string {
  // Each UTF-16 code unit produces at most 6 UTF-8 bytes in JSON (\uXXXX), plus 2 quotes.
  if (value.length * 6 + 2 <= limit || literalBytes(value) <= limit) return value
  let low = 0, high = value.length
  // The longest prefix whose literal fits, found by halving: escapes make the literal's size uneven along the string.
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    let end = middle
    if (end < value.length && (value.charCodeAt(end) & 0xfc00) === 0xdc00 && end > 0) end -= 1
    if (literalBytes(value.slice(0, end)) <= limit) low = middle
    else high = middle - 1
  }
  let end = low
  if (end < value.length && (value.charCodeAt(end) & 0xfc00) === 0xdc00 && end > 0) end -= 1
  const prefix = value.slice(0, end)
  const lastBreak = prefix.lastIndexOf('\n')
  return lastBreak > 0 ? prefix.slice(0, lastBreak) : prefix
}

/** Every string value in `value` (keys left alone) cut so its literal takes at most `cap` bytes. */
function shortenStrings(value: unknown, cap: number): unknown {
  if (typeof value === 'string') return shortenString(value, cap)
  if (Array.isArray(value)) return value.map(item => shortenStrings(item, cap))
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    // Null-prototype copy preserves own `"__proto__"` keys for `JSON.stringify` (matching `Object.fromEntries`).
    const out = Object.create(null) as Record<string, unknown>
    for (const key in record) {
      if (Object.hasOwn(record, key)) out[key] = shortenStrings(record[key], cap)
    }
    return out
  }
  return value
}
function stringLiterals(value: unknown, into: number[]): number[] {
  if (typeof value === 'string') into.push(literalBytes(value))
  else if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) stringLiterals(value[index], into)
  } else if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key in record) {
      if (Object.hasOwn(record, key)) stringLiterals(record[key], into)
    }
  }
  return into
}

/**
 * Text that is a JSON object or array, such as Claude's tool input, kept valid JSON within the limit: each long string
 * value in it is shortened, so the short ones (a file path, a pattern) stay whole for the row's preview. Null when the
 * text is not JSON, or when even shortened strings leave it over the limit.
 */
function cutJson(text: string, limit: number): { text: string; shortened: boolean } | null {
  const trimmed = text.trim()
  if (!(trimmed.startsWith('{') && trimmed.endsWith('}')) && !(trimmed.startsWith('[') && trimmed.endsWith(']'))) return null
  let value: unknown
  try { value = JSON.parse(trimmed) } catch { return null }
  if (value === null || typeof value !== 'object') return null
  const compact = JSON.stringify(value)
  const compactBytes = utf8Bytes(compact)
  // Only whitespace came out: nothing is missing, so nothing is cut.
  if (compactBytes <= limit) return { text: compact, shortened: false }
  const literals = stringLiterals(value, [])
  if (!literals.length) return null
  let literalSum = 0
  let high = 0
  for (let index = 0; index < literals.length; index++) {
    const bytes = literals[index]!
    literalSum += bytes
    if (bytes > high) high = bytes
  }
  const overhead = compactBytes - literalSum
  // The largest per-string cap whose strings, all cut to it, fit: a shortened string can come out a little under its cap.
  let low = 2
  const cappedSum = (cap: number): number => {
    let sum = overhead
    for (let index = 0; index < literals.length; index++) sum += Math.min(literals[index]!, cap)
    return sum
  }
  if (cappedSum(low) > limit) return null
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (cappedSum(middle) <= limit) low = middle
    else high = middle - 1
  }
  for (let cap = low; cap >= 2; cap = Math.min(cap - 1, Math.floor(cap * 0.9))) {
    const shortened = JSON.stringify(shortenStrings(value, cap))
    if (utf8Bytes(shortened) <= limit) return { text: shortened, shortened: true }
  }
  return null
}

/** Whether a record's text would be read as tool input, as the desktop's rows read it (`activityInput`). */
const readsAsInput = (record: AgentActivity): boolean => !['reasoning', 'plan', 'status', 'turn'].includes(record.kind)

/**
 * Strips `agents[].steps` from an activity record before it leaves main/host in a thread detail or delta.
 * Only main's `SubagentStore` consumes `agents[].steps`; windows, paired desktops and phones read live child steps
 * from the Agents roster store instead, so shipping up to 200 steps per agent in every thread detail would waste
 * megabytes of IPC/WebSocket traffic.
 */
export function stripAgentSteps(record: AgentActivity): AgentActivity {
  const agents = record.agents
  if (agents === undefined || agents.length === 0) return record
  let hasSteps = false
  for (let index = 0; index < agents.length; index++) {
    if (agents[index]!.steps !== undefined) { hasSteps = true; break }
  }
  if (!hasSteps) return record
  const nextAgents = new Array<NonNullable<AgentActivity['agents']>[number]>(agents.length)
  for (let index = 0; index < agents.length; index++) {
    const agent = agents[index]!
    if (agent.steps === undefined) { nextAgents[index] = agent; continue }
    const { steps: _steps, ...rest } = agent
    void _steps
    nextAgents[index] = rest
  }
  return { ...record, agents: nextAgents }
}

export function detailWithoutAgentSteps(detail: AgentThreadDetail): AgentThreadDetail {
  if (!detail.activities?.some(record => record.agents?.some(agent => agent.steps !== undefined))) return detail
  return { ...detail, activities: detail.activities.map(stripAgentSteps) }
}

export function deltaWithoutAgentSteps(delta: AgentThreadDetailDelta): AgentThreadDetailDelta {
  if (!delta.activityDeltas.some(item => 'record' in item && item.record.agents?.some(agent => agent.steps !== undefined))) return delta
  return { ...delta, activityDeltas: delta.activityDeltas.map(item => 'record' in item ? { record: stripAgentSteps(item.record) } : item) }
}

/**
 * A record as a desktop that accepts `activity-bodies` is sent it: each body over the limit cut, and `cut` naming each
 * one's whole size in UTF-8 bytes (diffs by their change's index). The record itself when nothing is over the limit.
 */
export function cutActivityBodies(record: AgentActivity, limit = ACTIVITY_BODY_LIMIT): AgentActivity {
  const base = stripAgentSteps(record)
  if (!mayExceedActivityBodyLimit(base, limit)) return base
  const cut: Cut = {}
  let next: AgentActivity | undefined = base === record ? undefined : base
  const edit = (): AgentActivity => next ??= { ...base }
  if (base.output !== undefined && base.output.length * 3 > limit) {
    const bytes = utf8Bytes(base.output)
    if (bytes > limit) { edit().output = cutText(base.output, 'end', limit); cut.output = bytes }
  }
  if (base.text !== undefined && base.text.length * 3 > limit) {
    const bytes = utf8Bytes(base.text)
    if (bytes > limit) {
      const json = readsAsInput(base) ? cutJson(base.text, limit) : null
      edit().text = json ? json.text : cutText(base.text, 'start', limit)
      if (!json || json.shortened) cut.text = bytes
    }
  }
  const sourceChanges = base.changes
  if (sourceChanges !== undefined) {
    let diffs: NonNullable<Cut['diffs']> | undefined
    let changes: NonNullable<AgentActivity['changes']> | undefined
    for (let index = 0; index < sourceChanges.length; index++) {
      const change = sourceChanges[index]!
      if (change.diff === undefined || change.diff.length * 3 <= limit) continue
      const bytes = utf8Bytes(change.diff)
      if (bytes <= limit) continue
      diffs ??= []
      changes ??= sourceChanges.slice()
      diffs.push({ index, bytes })
      changes[index] = { ...change, diff: cutText(change.diff, 'start', limit) }
    }
    if (diffs !== undefined && changes !== undefined) { edit().changes = changes; cut.diffs = diffs }
  }
  if (next === undefined) return record
  if (cut.output !== undefined || cut.text !== undefined || cut.diffs !== undefined) next.cut = cut
  return next
}

/** Whether a record a desktop holds has a body still on its host. */
export const hasCutBody = (record: Pick<AgentActivity, 'cut'>): boolean => record.cut !== undefined

/**
 * A body's size as a reader of lengths should take it: the whole size in UTF-8 bytes when it was cut, else its length.
 * Anything on the desktop that asks whether a body is there, or whether it grew, asks this rather than `.length`.
 */
export function activityBodySize(record: Pick<AgentActivity, 'output' | 'text' | 'cut'>, field: 'output' | 'text'): number | undefined {
  return record.cut?.[field] ?? record[field]?.length
}

/**
 * Cut records made once per record, however many peers and details carry it. A record is looked up by identity and
 * checked by its signature, since a provider's record can change in place.
 */
export class CutBodies {
  private readonly made = new WeakMap<AgentActivity, { signature: string; record: AgentActivity }>()
  private hasCachedEntries = false
  record(record: AgentActivity): AgentActivity {
    if (!mayExceedActivityBodyLimit(record)) {
      if (this.hasCachedEntries) this.made.delete(record)
      return stripAgentSteps(record)
    }
    const kept = this.hasCachedEntries ? this.made.get(record) : undefined
    const signature = kept !== undefined ? agentActivitySignature(record) : undefined
    if (kept !== undefined && kept.signature === signature) return kept.record
    const made = cutActivityBodies(record)
    if (made === record) {
      if (kept !== undefined) this.made.delete(record)
      return record
    }
    this.made.set(record, { signature: signature ?? agentActivitySignature(record), record: made })
    this.hasCachedEntries = true
    return made
  }
  detail(detail: AgentThreadDetail): AgentThreadDetail {
    const source = detail.activities
    if (source === undefined) return detail
    let activities: AgentActivity[] | undefined
    for (let index = 0; index < source.length; index++) {
      const record = source[index]!
      const sent = this.record(record)
      if (sent !== record) {
        activities ??= source.slice()
        activities[index] = sent
      }
    }
    return activities ? { ...detail, activities } : detail
  }
  delta(delta: AgentThreadDetailDelta): AgentThreadDetailDelta {
    const source = delta.activityDeltas
    if (source.length === 0) return delta
    let activityDeltas: AgentThreadDetailDelta['activityDeltas'] | undefined
    for (let index = 0; index < source.length; index++) {
      const item = source[index]!
      if (!('record' in item)) continue
      const sent = this.record(item.record)
      if (sent !== item.record) {
        activityDeltas ??= source.slice()
        activityDeltas[index] = { record: sent }
      }
    }
    return activityDeltas ? { ...delta, activityDeltas } : delta
  }
}
