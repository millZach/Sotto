import type { AgentActivity } from './agentActivity'
import type { AgentMessageDelta, AgentThreadDetail, AgentThreadDetailDelta } from './agents'

/**
 * How many of a thread's newest steps a phone that accepts `step-window` opens it on, and how many more each Show earlier
 * messages adds (ADR-0194; Zach's pick B on November 5, 2026).
 */
export const STEP_WINDOW_STEPS = 200

/** Where a step window starts: at a message, with the steps placed after it from one sequence on, and every step placed later. */
export interface StepWindowStart {
  /** The message the window starts at: the one just before its oldest step. */
  readonly from: string
  /** The oldest step's sequence. A step placed after `from` below it is above the window, even one of the same run. */
  readonly minSequence: number
}

/** Where one phone's step window starts and what lies above it, made from the last whole detail it was sent. */
export interface StepWindowCut {
  /** Null while the phone holds the whole detail. */
  readonly start: StepWindowStart | null
  /** The messages above the window, which a delta must not hand the phone as new. */
  readonly above: ReadonlySet<string>
  /** The steps the detail held that the window left out, by ID, which a delta must not hand the phone either. */
  readonly outside: ReadonlySet<string>
  /** The steps inside the window, counting those its deltas brought since it was cut. */
  readonly steps: number
  /** The newest step's sequence the phone was sent, so a delta's new steps can be counted. */
  readonly newest: number
}

const EMPTY_STEPS: readonly AgentActivity[] = []

/**
 * The steps of a detail, oldest first by sequence, the order the iPhone's timeline reads them in. Turn records are not
 * steps. Skips sorting when non-turn records are already in sequence order, and returns `null` without sorting when
 * `skipIfAtMost` is given and no more than that many steps exist.
 */
function stepsOf(activities: readonly AgentActivity[] | undefined, skipIfAtMost?: number): readonly AgentActivity[] | null {
  if (activities === undefined || activities.length === 0) return skipIfAtMost !== undefined && 0 <= skipIfAtMost ? null : EMPTY_STEPS
  let steps: AgentActivity[] | undefined
  let ordered = true
  let last = Number.NEGATIVE_INFINITY
  for (let i = 0; i < activities.length; i++) {
    const record = activities[i]!
    if (record.kind === 'turn') {
      if (steps === undefined) steps = activities.slice(0, i)
      continue
    }
    if (steps !== undefined) steps.push(record)
    const seq = record.sequence
    if (Number.isNaN(seq) || seq < last) ordered = false
    else last = seq
  }
  const result = steps ?? activities
  if (skipIfAtMost !== undefined && result.length <= skipIfAtMost) return null
  if (ordered) return result
  const sortable = steps ?? activities.slice()
  return sortable.sort((a, b) => a.sequence - b.sequence)
}

function parseTime(stamp: string | undefined): number | undefined {
  if (stamp === undefined) return undefined
  const parsed = Date.parse(stamp)
  return Number.isNaN(parsed) ? undefined : parsed
}

/**
 * Each step's slot, the number of messages before it, as the iPhone places it (`ThreadTimeline.merge`, which this follows
 * rule for rule): after the message it names when the detail holds it, wherever its sequence puts it, as a desktop places
 * it; otherwise after every message written no later than it started, a step with no time taking the time of the step
 * before it, or of the first timed step; with no times to compare, after the last message from the user. A step placed by
 * time never goes above the step before it. A step the iPhone leaves out of a window it hasn't loaded keeps the slot of
 * the step before it, so the count stays the detail's.
 *
 * Timestamps (`Date.parse`) and the message-ID map are computed lazily so anchored threads pay zero `Date.parse` calls.
 */
function slotsOf(
  messages: AgentThreadDetail['messages'],
  steps: readonly AgentActivity[],
  earlierAvailable: boolean,
): { readonly slots: number[]; readonly monotonic: boolean } {
  const msgLen = messages.length
  const stepLen = steps.length
  const slots = new Array<number>(stepLen)
  let positions: Map<string, number> | undefined
  let timesReady = false
  let messageTimes: (number | undefined)[] | undefined
  let firstMessageTime: number | undefined
  let stepTimes: (number | undefined)[] | undefined
  let firstStepTime: number | undefined
  let afterLastUser = 0

  let previous = 0
  let cursor = 0
  let monotonic = true
  for (let index = 0; index < stepLen; index++) {
    const step = steps[index]!
    const afterId = step.afterMessageId
    let after: number | undefined
    if (afterId !== undefined && msgLen > 0) {
      if (positions === undefined) {
        positions = new Map<string, number>()
        for (let i = 0; i < msgLen; i++) {
          const id = messages[i]!.id
          if (!positions.has(id)) positions.set(id, i)
        }
      }
      after = positions.get(afterId)
    }
    let slot: number
    // A step's own message wins over its sequence: a thread at the step cap can give old steps sequences past newer ones (#2330).
    if (after !== undefined) {
      slot = after + 1
    } else if (afterId !== undefined && earlierAvailable) {
      slot = previous
    } else {
      if (!timesReady) {
        timesReady = true
        messageTimes = new Array<number | undefined>(msgLen)
        let latest: number | undefined
        let lastUser = -1
        for (let i = 0; i < msgLen; i++) {
          const message = messages[i]!
          if (message.role === 'user') lastUser = i
          const own = parseTime(message.createdAt)
          if (own !== undefined) {
            latest = latest === undefined ? own : Math.max(latest, own)
            if (firstMessageTime === undefined) firstMessageTime = latest
          }
          messageTimes[i] = latest
        }
        afterLastUser = lastUser >= 0 ? lastUser + 1 : msgLen
        if (firstMessageTime !== undefined) {
          stepTimes = new Array<number | undefined>(stepLen)
          let carried: number | undefined
          for (let i = 0; i < stepLen; i++) {
            const own = parseTime(steps[i]!.startedAt)
            if (own !== undefined) {
              carried = carried === undefined ? own : Math.max(carried, own)
              if (firstStepTime === undefined) firstStepTime = carried
            }
            stepTimes[i] = carried
          }
        }
      }
      const at = stepTimes !== undefined ? (stepTimes[index] ?? firstStepTime) : undefined
      if (firstMessageTime !== undefined && at !== undefined) {
        if (earlierAvailable && at < firstMessageTime) {
          slot = previous
        } else {
          while (cursor < msgLen && (messageTimes![cursor] === undefined || messageTimes![cursor]! <= at)) cursor++
          slot = cursor > previous ? cursor : previous
        }
      } else {
        slot = afterLastUser > previous ? afterLastUser : previous
      }
    }
    if (index > 0 && slot < previous) monotonic = false
    previous = slot
    slots[index] = slot
  }
  return { slots, monotonic }
}

/** The steps' indexes in the order the iPhone shows them: by slot, and by sequence within one. */
function shownOrder(slots: readonly number[]): number[] {
  const order = new Array<number>(slots.length)
  for (let i = 0; i < slots.length; i++) order[i] = i
  return order.sort((a, b) => slots[a]! - slots[b]! || a - b)
}

/** Whether a step is inside a window that starts after the message at `startSlot - 1`, from `minSequence` in that slot. */
function insideWindow(slot: number, sequence: number, startSlot: number, minSequence: number): boolean {
  return slot > startSlot || slot === startSlot && sequence >= minSequence
}

/**
 * Where a window of a detail's newest `count` steps starts, newest as the iPhone shows them: at the message just before
 * the oldest of them, which the iPhone places after that message. A run longer than the window is cut inside, so the
 * window holds `count` steps however long the run. Null when the detail holds no more steps than that, or when the oldest
 * of them comes before every message.
 */
export function stepWindowStart(detail: AgentThreadDetail, count: number): StepWindowStart | null {
  const activities = detail.activities
  if ((activities?.length ?? 0) <= count) return null
  const steps = stepsOf(activities, count)
  if (steps === null || steps.length <= count) return null
  const { slots, monotonic } = slotsOf(detail.messages, steps, detail.earlierAvailable === true)
  const target = steps.length - count
  const oldest = monotonic ? target : shownOrder(slots)[target]!
  const slot = slots[oldest]!
  return slot > 0 ? { from: detail.messages[slot - 1]!.id, minSequence: steps[oldest]!.sequence } : null
}

/**
 * A detail from `start` on: the messages from its message, the steps placed after it from its sequence on, every step
 * placed after a later message, and every turn record, with `earlierAvailable` and `earlierSteps`, the steps above it. A
 * start whose message the detail no longer holds gives the whole detail.
 */
export function detailInStepWindow(detail: AgentThreadDetail, start: StepWindowStart | null): { detail: AgentThreadDetail; cut: StepWindowCut } {
  let index = -1
  if (start !== null) {
    const messages = detail.messages
    for (let i = 0; i < messages.length; i++) {
      if (messages[i]!.id === start.from) { index = i; break }
    }
  }
  if (start === null || index < 0) {
    const activities = detail.activities
    let stepCount = 0
    let newest = Number.NEGATIVE_INFINITY
    let hasNaN = false
    if (activities !== undefined) {
      for (let i = 0; i < activities.length; i++) {
        const record = activities[i]!
        if (record.kind === 'turn') continue
        stepCount++
        const seq = record.sequence
        if (Number.isNaN(seq)) { hasNaN = true; break }
        if (seq > newest) newest = seq
      }
    }
    if (hasNaN) {
      const steps = stepsOf(activities)!
      return { detail, cut: { start: null, above: new Set(), outside: new Set(), steps: steps.length, newest: steps.length > 0 ? steps[steps.length - 1]!.sequence : Number.NEGATIVE_INFINITY } }
    }
    return { detail, cut: { start: null, above: new Set(), outside: new Set(), steps: stepCount, newest } }
  }
  const steps = stepsOf(detail.activities)!
  const newest = steps.length > 0 ? steps[steps.length - 1]!.sequence : Number.NEGATIVE_INFINITY
  const { slots } = slotsOf(detail.messages, steps, detail.earlierAvailable === true)
  const outside = new Set<string>()
  const startSlot = index + 1
  const minSequence = start.minSequence
  for (let position = 0; position < steps.length; position++) {
    const step = steps[position]!
    if (!insideWindow(slots[position]!, step.sequence, startSlot, minSequence)) outside.add(step.id)
  }
  const kept = steps.length - outside.size
  let activities: AgentActivity[] | undefined
  if (detail.activities !== undefined) {
    if (outside.size === 0) {
      activities = detail.activities.slice()
    } else {
      activities = []
      for (let i = 0; i < detail.activities.length; i++) {
        const record = detail.activities[i]!
        if (record.kind === 'turn' || !outside.has(record.id)) activities.push(record)
      }
    }
  }
  const above = new Set<string>()
  for (let i = 0; i < index; i++) above.add(detail.messages[i]!.id)
  return {
    detail: { ...detail, messages: detail.messages.slice(index), ...(activities ? { activities } : {}), earlierAvailable: true, earlierSteps: steps.length - kept },
    cut: { start, above, outside, steps: kept, newest },
  }
}

function isAboveRecord(item: AgentThreadDetailDelta['activityDeltas'][number], cut: StepWindowCut): boolean {
  if (!('record' in item) || item.record.kind === 'turn') return false
  const named = item.record.afterMessageId
  return cut.outside.has(item.record.id) || (named !== undefined && cut.above.has(named))
}

function isAboveMessage(item: AgentMessageDelta, cut: StepWindowCut): boolean {
  return cut.above.has('message' in item ? item.message.id : item.id)
}

/**
 * A delta as a phone holding a step window reads it: a record above the window and a change to a message above it are
 * left out, since the phone holds neither and would take them for new. A record is above when the window left it out,
 * or when it names a message above the window. A removal stays: it removes nothing the phone does not hold. The same
 * delta when nothing is left out.
 */
export function deltaInStepWindow(delta: AgentThreadDetailDelta, cut: StepWindowCut): AgentThreadDetailDelta {
  if (cut.start === null) return delta
  const activityDeltas = delta.activityDeltas
  const messageDeltas = delta.messageDeltas
  let firstAboveActivity = -1
  for (let i = 0; i < activityDeltas.length; i++) {
    if (isAboveRecord(activityDeltas[i]!, cut)) { firstAboveActivity = i; break }
  }
  let firstAboveMessage = -1
  for (let i = 0; i < messageDeltas.length; i++) {
    if (isAboveMessage(messageDeltas[i]!, cut)) { firstAboveMessage = i; break }
  }
  if (firstAboveActivity < 0 && firstAboveMessage < 0) return delta
  let nextMessages: AgentMessageDelta[]
  if (firstAboveMessage < 0) {
    nextMessages = messageDeltas.slice()
  } else {
    nextMessages = messageDeltas.slice(0, firstAboveMessage)
    for (let i = firstAboveMessage + 1; i < messageDeltas.length; i++) {
      const item = messageDeltas[i]!
      if (!isAboveMessage(item, cut)) nextMessages.push(item)
    }
  }
  let nextActivities: AgentThreadDetailDelta['activityDeltas']
  if (firstAboveActivity < 0) {
    nextActivities = activityDeltas.slice()
  } else {
    nextActivities = activityDeltas.slice(0, firstAboveActivity)
    for (let i = firstAboveActivity + 1; i < activityDeltas.length; i++) {
      const item = activityDeltas[i]!
      if (!isAboveRecord(item, cut)) nextActivities.push(item)
    }
  }
  return { ...delta, messageDeltas: nextMessages, activityDeltas: nextActivities }
}

/**
 * The cut once the phone holds what a delta sent it: each step newer than any it was sent counts. The same cut when the
 * delta brings no new step.
 */
export function stepWindowAfterDelta(cut: StepWindowCut, delta: AgentThreadDetailDelta): StepWindowCut {
  let steps = cut.steps, newest = cut.newest
  const activityDeltas = delta.activityDeltas
  for (let i = 0; i < activityDeltas.length; i++) {
    const item = activityDeltas[i]!
    if (!('record' in item) || item.record.kind === 'turn' || item.record.sequence <= cut.newest) continue
    steps++
    newest = Math.max(newest, item.record.sequence)
  }
  return steps === cut.steps ? cut : { ...cut, steps, newest }
}
