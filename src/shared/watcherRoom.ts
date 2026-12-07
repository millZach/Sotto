import { z } from 'zod'
import { watcherHoldSchema } from './watcherHold'
import { watcherIdentitySchema, watcherOperationSchema, watcherParticipantSchema, watcherRefusalSchema,
  watcherRequestSchema, watcherProviderSchema, watcherThreadTargetSchema, watcherEvidenceSchema, watcherToolSchemas } from './watcher'
import { workerPlacementReceiptSchema } from './workerMachine'
import { watcherEventSchema } from './watcherNews'
import { watcherAskSchema } from './watcherAsks'
import { WATCHER_QUESTIONS_KEPT, watcherQuestionSchema } from './watcherQuestions'
import { agentRuntimeModeSchema, agentSpeedSchema, handoverCountsSchema, isVisualMessage, type AgentMessage } from './agents'
import { watcherKeptStateSchema, watcherOwnChangeSchema, watcherStandingWatchSchema, watcherStateThreadSchema, watcherWaitingOnUserSchema, WATCHER_OVERRIDE_REASON_MAX, type WatcherThreadTarget } from './watcher'

/** Private desktop channels. A host may project the same state later without acquiring command authority. */
export const WATCHER_GET = 'sotto:watcher:get'
export const WATCHER_OPEN = 'sotto:watcher:open'
export const WATCHER_CHANGED = 'sotto:watcher:changed'
export const WATCHER_PREPARE_STOP_ALL = 'sotto:watcher:prepare-stop-all'
export const WATCHER_STOP_ALL = 'sotto:watcher:stop-all'
export const WATCHER_SET_PERMISSION = 'sotto:watcher:set-permission'
export const WATCHER_WATCH_THREAD = 'sotto:watcher:watch-thread'
export const WATCHER_UNWATCH_THREAD = 'sotto:watcher:unwatch-thread'
export const WATCHER_READ_HANDOVER = 'sotto:watcher:read-handover'
export const WATCHER_CONTINUE_HANDOVER = 'sotto:watcher:continue-handover'
export const WATCHER_DISMISS_HANDOVER = 'sotto:watcher:dismiss-handover'
/** New Watcher: a new conversation on the current Watcher's own provider, model, effort and permissions (ADR-0073). */
export const WATCHER_START_NEW = 'sotto:watcher:start-new'
/** Try now on the band while Watcher's provider is failing (#2234): what Sotto holds for Watcher goes at once. */
export const WATCHER_TRY_NOW = 'sotto:watcher:try-now'
export const WATCHER_RENDERER_ARGUMENT = '--sotto-watcher-enabled'
/**
 * The machines for the room's machines line and Settings, under Watcher (#1032, Owl `cross-machine-work`): Watcher's own
 * list_machines, read when asked, never pushed with the room's state. Registered, and offered by the preload, only while
 * Work across machines is on, which `WATCHER_MACHINES_RENDERER_ARGUMENT` tells the window.
 */
export const WATCHER_READ_MACHINES = 'sotto:watcher:read-machines'
export const WATCHER_MACHINES_RENDERER_ARGUMENT = '--sotto-watcher-machines-enabled'
/** Retained previews per desktop room or authenticated paired phone, never a shared capacity. */
export const WATCHER_STOP_ALL_PREVIEW_LIMIT = 16

const timestamp = z.iso.datetime({ offset: true })
const pending = z.object({ id: z.string(), kind: z.enum(['question', 'permission']),
  openTarget: watcherThreadTargetSchema }).strict()
/** Watcher's choice kept for its next turn (`nextTurnOptions`), on Watcher's own provider. */
export const watcherNextTurnOptionsSchema = z.object({ modelId: z.string().min(1).max(512), reasoningEffort: z.string().min(1).max(64).nullable(),
  speed: agentSpeedSchema.nullable().optional() }).strict()
export type WatcherNextTurnOptions = z.infer<typeof watcherNextTurnOptionsSchema>
/**
 * What held a GO MERGE that went anyway (#2229): the train pull requests whose checks were running, by number
 * where it has one and the title of their thread, the base branch when its newest finished checks had failed, and Watcher's reason.
 */
export const watcherMergeTurnOverrideSchema = z.object({ operationId: z.uuid(),
  running: z.array(z.object({ number: z.number().int().positive().optional(), url: z.string().max(2_048).optional(), title: z.string().max(200) }).strict()).max(100),
  baseFailed: z.object({ branch: z.string().min(1).max(255), head: z.string().min(1).max(64) }).strict().optional(),
  reason: z.string().min(1).max(WATCHER_OVERRIDE_REASON_MAX) }).strict()
export type WatcherMergeTurnOverride = z.infer<typeof watcherMergeTurnOverrideSchema>
export const watcherRoomStateSchema = z.object({
  current: watcherIdentitySchema.nullable(),
  currentOptions: z.object({ modelId: z.string(), reasoningEffort: z.string().nullable(), speed: agentSpeedSchema.nullable().optional(),
    runtimeMode: agentRuntimeModeSchema.optional(),
    status: z.enum(['idle', 'running', 'error']), connected: z.boolean() }).strict().nullable(),
  history: z.array(watcherIdentitySchema),
  runtimeMode: agentRuntimeModeSchema.optional(),
  standingWatches: z.array(watcherStandingWatchSchema).optional(), ownChanges: z.array(watcherOwnChangeSchema).optional(),
  requests: z.array(watcherRequestSchema),
  watchedThreads: z.array(z.object({ target: watcherThreadTargetSchema, title: z.string(),
    watched: z.boolean().optional(), paused: z.boolean().optional(), parked: z.boolean().optional(),
    status: z.enum(['idle', 'running', 'error', 'unavailable']), connected: z.boolean(),
    settled: z.boolean(), backgroundWorkCount: z.number().int().nonnegative(),
    waitsOn: z.array(pending), participation: z.array(watcherParticipantSchema),
    evidence: z.array(watcherEvidenceSchema).max(100).optional(),
    observation: z.object({ observedAt: timestamp, fresh: z.boolean(), connectedAt: timestamp.optional(), lastProgressAt: timestamp.optional() }).strict().optional() }).strict()),
  receipts: z.array(watcherOperationSchema), news: z.array(watcherEventSchema).max(400).optional(),
  recoveryNotice: z.string().nullable(), observedAt: timestamp,
  /**
   * Which build of the room this is: main numbers every room it builds, counting up, so of two rooms the higher is the
   * newer even when both were read in the same millisecond (#1450). The window orders rooms by it and keeps `observedAt`
   * for what it shows. Absent from rooms main did not build, such as the e2e stand-in's; they are ordered by time.
   */
  sequence: z.number().int().nonnegative().optional(),
  /**
   * The handover of the last Watcher offered to the current one after a provider change or New Watcher, until its first message goes
   * or the user puts the offer away (ADR-0073): where it comes from and what it carries, in counts. Never its words.
   */
  handover: z.object({ source: watcherThreadTargetSchema, provider: watcherProviderSchema, counts: handoverCountsSchema }).strict().nullable().optional(),
  /**
   * Whether the current Watcher's creation stopped part-way and nothing is finishing it now: its thread may not exist, so
   * the room says so and offers to try again, which finishes it with the choice it was saved with. Absent from older hosts.
   */
  creationStopped: z.boolean().optional(),
  /**
   * What New Watcher would answer now, by main's own conditions: unavailable while Watcher's own turn runs, unless that turn
   * waits on a card of Watcher's (#1735), or while its conversation has said nothing.
   * Absent with no Watcher thread, and from older hosts; a press still asks main. A word rather than an object, so a
   * publish makes nothing new for it (ownerScaleWorkBudget).
   */
  newWatcher: z.enum(['available', 'busy', 'empty']).optional(),
  /**
   * Watcher's model, effort or speed the user chose while it worked, which its next turn starts on: main takes it the
   * moment Watcher rests, before anything else goes to it. A null effort is the model's default; an absent speed leaves
   * Watcher's own. Absent when nothing waits, and from older hosts.
   */
  nextTurnOptions: watcherNextTurnOptionsSchema.optional(),
  /**
   * While Watcher's own provider is limited or failing (#2234), what holds it and how much news waits for it: the room's
   * band. Absent while nothing holds Watcher, while Restart stopped threads is off, and from older hosts.
   */
  hold: watcherHoldSchema.optional(),
  /**
   * What the replacement that made the current Watcher carried over (#1735), for the new Watcher's note while it has said
   * nothing: whether the last one's card was closed, how many of the user's messages moved to its queue paused, whether the
   * user's last message to the last one went unconfirmed, whether what the user left in its message box moved to the new
   * one's, and the threads it cannot direct on a computer whose Sotto is older, by computer, named. Absent when there is nothing to say; made once per replacement, never per publish.
   */
  carried: z.object({ questionClosed: z.boolean(), questionOpen: z.literal(true).optional(), moved: z.number().int().min(0).max(100), unconfirmed: z.boolean(), draftMoved: z.boolean().optional(),
    cannotStop: z.array(z.object({ host: z.string().min(1).max(200), count: z.number().int().min(1).max(1_000),
      titles: z.array(z.string().min(1).max(200)).max(20).optional() }).strict()).max(100) }).strict().optional(),
  /**
   * Where each of the current Watcher's receipts goes in its conversation (ADR-0073, receipt cards): the message it is
   * shown under, the last reply of the Watcher turn that took the action, or that turn's own message while no reply has
   * come. Found from the record's turn for the operation, never from anyone's words. A receipt with no entry is not shown
   * there: its turn is not in the conversation the window holds.
   */
  receiptReplies: z.array(z.object({ operationId: z.uuid(), messageId: z.string() }).strict()).optional(),
  /**
   * Where each start Watcher made this run was placed (#1032, Owl `cross-machine-work`): the machine, whether it is away from
   * where new workers start, and Sotto's sentence saying why when it chose itself. Kept in memory as the receipt's
   * `placement` is, so a restart has none. Absent while Work across machines is off and from older hosts.
   */
  receiptPlacements: z.array(z.object({ operationId: z.uuid(), placement: workerPlacementReceiptSchema }).strict()).max(1_000).optional(),
  /**
   * Each GO MERGE Watcher sent this run while the merge train held its turn (#2229): what held it, as facts the window
   * words in the interface language, and Watcher's reason, which its receipt card shows. Kept in memory as the send's own
   * `goMerge` is, so a restart has none.
   */
  receiptOverrides: z.array(watcherMergeTurnOverrideSchema).max(1_000).optional(),
  /**
   * Watcher's conversation against the point where Sotto compacts it (#1189): its context in tokens as its provider last
   * reported it, null when unreported, whether its provider can compact it, and whether a compaction is under way.
   */
  context: z.object({ tokens: z.number().int().nonnegative().nullable(), compactAt: z.number().int().positive(),
    canCompact: z.boolean(), compacting: z.boolean() }).strict().nullable().optional(),
  /**
   * Watcher's state (#1189): what each watched thread waits on, what waits on the user among them, worked out live
   * (October 24, 2026), and what Watcher kept.
   */
  // `unread` while a saved state could not be read: the lists are not what is kept, and the panel says so.
  state: z.object({ watching: z.array(watcherStateThreadSchema), waitingOnUser: z.array(watcherWaitingOnUserSchema), kept: watcherKeptStateSchema,
    unread: z.literal(true).optional() }).strict().optional(),
  /**
   * The requests the current Watcher's wake-ups said waited on the user, oldest first, each with the message of its
   * conversation the request's card goes under (ADR-0073, answering in Watcher's conversation): the reply of the turn
   * the wake-up began, or the message before it while that turn has none. Identities alone, from the host's record of
   * each wake-up. The card itself is drawn from the thread's live request, never from here, and answers only as the
   * user's own answer from that card. A wake-up outside the window main holds places nothing.
   */
  asks: z.array(watcherAskSchema.extend({ messageId: z.string(), wakeUpMessageId: z.string() }).strict()).optional(),
  /**
   * The current Watcher's own questions (#2228), open and answered, oldest first: each is a card in its conversation after
   * the turn that asked, which never holds Watcher's turn, and once answered one line with the user's choice. Absent while
   * Watcher has asked nothing, and from older hosts.
   */
  questions: z.array(watcherQuestionSchema).max(WATCHER_QUESTIONS_KEPT).optional(),
  /**
   * The archived work Watcher's conversation, shown back past what the record keeps, read back from Watcher's archive
   * (#1759): its receipts, where each goes, its requests and where this run placed its starts. Kept apart from the
   * record's own lists and the same object until another read back, so an update carries none of it again and a room
   * build copies none of it. Each reader joins the two by its own index, the record's winning: the window in
   * `watcherConversationWork.ts`, phones in `WatcherPhoneService`. Absent while nothing was read back, and from older
   * hosts.
   */
  recalled: z.object({ receipts: z.array(watcherOperationSchema), receiptReplies: z.array(z.object({ operationId: z.uuid(), messageId: z.string() }).strict()),
    requests: z.array(watcherRequestSchema), receiptPlacements: z.array(z.object({ operationId: z.uuid(), placement: workerPlacementReceiptSchema }).strict()).optional() }).strict().optional(),
}).strict()
export const watcherOpenRequestSchema = z.object({ provider: watcherProviderSchema,
  modelId: z.string().min(1).max(512), reasoningEffort: z.string().min(1).max(64).optional(), speed: agentSpeedSchema.nullable().optional(),
  // First entry may keep a speed chosen before switching models. Main checks that the source model offered it.
  speedSourceModelId: z.string().min(1).max(512).optional() }).strict()
export const watcherRoomResultSchema = z.union([
  z.object({ status: z.literal('ok'), state: watcherRoomStateSchema }).strict(), watcherRefusalSchema,
])
export const watcherStopAllPreviewSchema = z.object({ status: z.literal('ok'), confirmationId: z.uuid(),
  targets: z.array(watcherThreadTargetSchema), expiresAt: timestamp }).strict()
export const watcherPrepareStopAllResultSchema = z.union([watcherStopAllPreviewSchema, watcherRefusalSchema])
export const watcherStopAllRequestSchema = z.object({ confirmationId: z.uuid() }).strict()
export const watcherStopAllResultSchema = z.union([
  z.object({ status: z.literal('ok'), state: watcherRoomStateSchema,
    results: z.array(z.object({ target: watcherThreadTargetSchema, status: z.enum(['stopped', 'requested', 'refused', 'uncertain']),
      message: z.string() }).strict()) }).strict(), watcherRefusalSchema,
])
export const watcherSetPermissionRequestSchema = z.object({ runtimeMode: agentRuntimeModeSchema }).strict()
export const watcherWatchThreadRequestSchema = z.object({ target: watcherThreadTargetSchema }).strict()
export type WatcherSetPermissionRequest = z.infer<typeof watcherSetPermissionRequestSchema>
/** Continue with the handover: the draft whose send carries it ahead of the user's words. */
export const watcherContinueHandoverRequestSchema = z.object({ draftId: z.uuid() }).strict()
export type WatcherContinueHandoverRequest = z.infer<typeof watcherContinueHandoverRequestSchema>
/** The offered handover's words, as the new Watcher would receive them, read only when the user asks to read it. */
export const watcherHandoverReadSchema = z.union([
  z.object({ status: z.literal('ok'), text: z.string(), counts: handoverCountsSchema }).strict(), watcherRefusalSchema,
])
export type WatcherHandoverRead = z.infer<typeof watcherHandoverReadSchema>
/** What the machines line and Settings read (#1032): list_machines as Watcher gets it, `newWorkersStart` included. */
export const watcherMachinesReadSchema = watcherToolSchemas.list_machines.output
export type WatcherMachinesRead = z.infer<typeof watcherMachinesReadSchema>
export type WatcherMachine = Extract<WatcherMachinesRead, { status: 'ok' }>['machines'][number]
export type WatcherWatchThreadRequest = z.infer<typeof watcherWatchThreadRequestSchema>

export type WatcherRoomState = z.infer<typeof watcherRoomStateSchema>
type WatcherRoomRow = WatcherRoomState['watchedThreads'][number]

/**
 * A list of the room's that changed, as a room update carries it (#1450): its length now, each entry that differs from
 * the entry at the same place in the room the update is measured from, whole in `at` or, when both are records, as what
 * changed in it in `patch`. Entries past the old length are always whole. A request, receipt or participation that did
 * not change does not ride, nor does the rest of a watched thread's row when only its status changed.
 */
export interface WatcherRoomListChange {
  readonly length: number
  readonly at: readonly (readonly [number, unknown])[]
  readonly patch?: readonly (readonly [number, WatcherRoomPatch])[]
}
/** What changed in one record of a list: the fields set, the fields that went and the lists that changed, the same way. */
export interface WatcherRoomPatch {
  readonly set?: Readonly<Record<string, unknown>>
  readonly removed?: readonly string[]
  readonly lists?: Readonly<Record<string, WatcherRoomListChange>>
}
/**
 * What crosses `WATCHER_CHANGED` to the window while the streaming-publish-cost answer is on (#1450): the room whole, or
 * only what changed since the room the window was last sent. Without that answer main sends the room itself, as before.
 * `base` names the update the changes are measured from, or is null when `room` is the whole room. Otherwise `room`
 * holds each field that changed other than a list, `lists` each list that changed, and `removed` the fields the room
 * no longer has. Like the room itself, nothing parses this shape: the preload checks its outline and hands it to the
 * page as it came, the page puts the whole room back (`watcherRoomChanges`, #1759), and a window that holds another
 * base reads `WATCHER_GET`, which also tells main to send the next update whole.
 */
export interface WatcherRoomUpdate {
  /** Names this update, for the next one to be measured from. Main's counter only advances. */
  readonly revision: number
  readonly base: number | null
  readonly room: Partial<WatcherRoomState>
  readonly lists?: Readonly<Partial<Record<keyof WatcherRoomState, WatcherRoomListChange>>>
  readonly removed?: readonly (keyof WatcherRoomState)[]
}
/**
 * The newer of two rooms, for a window that receives rooms from updates, reads and command replies in any order: the
 * higher build number when both carry one, and otherwise the later read, with a tie going to `next` (#1450).
 */
export function newerWatcherRoom(current: WatcherRoomState | null, next: WatcherRoomState): WatcherRoomState {
  if (current === null) return next
  if (current.sequence !== undefined && next.sequence !== undefined) return current.sequence > next.sequence ? current : next
  return Date.parse(current.observedAt) > Date.parse(next.observedAt) ? current : next
}
/** What `WATCHER_CHANGED` carries: the room itself, or an update to the room the window was last sent. */
export type WatcherRoomChange = WatcherRoomState | WatcherRoomUpdate
/** The room a window holds, with the update it came from. */
export interface WatcherRoomHeld { readonly revision: number; readonly room: WatcherRoomState }

const isPlace = (value: unknown, length: number): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) < length
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
/** The list `change` makes of `before`, or null when it would leave a gap or patch what is not a record. */
function applyListChange(before: unknown, change: WatcherRoomListChange): unknown[] | null {
  if (!isRecord(change) || !Number.isInteger(change.length) || change.length < 0 || !Array.isArray(change.at)) return null
  const list: unknown[] = Array.isArray(before) ? before.slice(0, change.length) : []
  const known = list.length
  let filled = 0
  for (const entry of change.at) {
    if (!Array.isArray(entry) || !isPlace(entry[0], change.length)) return null
    if (entry[0] >= known && !(entry[0] in list)) filled++
    list[entry[0]] = entry[1]
  }
  if (known + filled !== change.length) return null
  if (change.patch !== undefined && !Array.isArray(change.patch)) return null
  for (const entry of change.patch ?? []) {
    if (!Array.isArray(entry) || !isPlace(entry[0], list.length)) return null
    const patched = applyPatch(list[entry[0]], entry[1])
    if (patched === null) return null
    list[entry[0]] = patched
  }
  return list
}
/** The record `patch` makes of `before`, a new record sharing every field it did not name, or null when it cannot. */
function applyPatch(before: unknown, patch: WatcherRoomPatch): Record<string, unknown> | null {
  if (!isRecord(before) || typeof patch !== 'object' || patch === null || patch.removed !== undefined && !Array.isArray(patch.removed)) return null
  const after: Record<string, unknown> = { ...before, ...patch.set }
  for (const key of patch.removed ?? []) delete after[key]
  for (const [key, change] of Object.entries(patch.lists ?? {})) {
    const list = applyListChange(before[key], change)
    if (list === null) return null
    after[key] = list
  }
  return after
}
/**
 * The room `update` makes of `held`, or null when it cannot be applied: it is measured from another update, or a list
 * would be left with a gap. A list, record or field the update does not name is the very one `held` had, so a reader
 * that compares by identity sees only what changed.
 */
export function applyWatcherRoomUpdate(held: WatcherRoomHeld | null, update: WatcherRoomUpdate): WatcherRoomHeld | null {
  if (update.base === null) return { revision: update.revision, room: update.room as WatcherRoomState }
  if (held === null || held.revision !== update.base) return null
  const room = applyPatch(held.room, { set: update.room as Record<string, unknown>, ...update.removed ? { removed: update.removed } : {},
    ...update.lists ? { lists: update.lists as Record<string, WatcherRoomListChange> } : {} })
  return room === null ? null : { revision: update.revision, room: room as WatcherRoomState }
}

/**
 * Whether Watcher takes part in a thread through one of `activeRequestIds`, and neither the user has taken the thread
 * over nor Watcher stopped. With a standing watch, this is what makes a thread watched.
 */
export function takesPartInActiveRequest(participation: WatcherRoomRow['participation'], activeRequestIds: ReadonlySet<string>): boolean {
  return participation.some(part => activeRequestIds.has(part.requestId) && part.state === 'participating' && !part.automationStopped)
}

/**
 * Whether Watcher watches a row's thread. Main marks every row `watched`: under a standing watch, or taking part in an
 * active Watcher request. A projection from before standing watches has no mark, and there participation decides.
 * The room, the Threads page and the iPhone's projection all ask this, so there is one answer.
 */
export function isWatchedRow(row: WatcherRoomRow, requests: WatcherRoomState['requests']): boolean {
  return row.watched ?? takesPartInActiveRequest(row.participation, new Set(requests.filter(request => request.state === 'active').map(request => request.id)))
}
/** Exact single-token reply a Watcher provider that rejects empty turns emits for a no-op news turn. */
export const WATCHER_SILENT_REPLY = 'NO_REPLY'
/** Shortest unambiguous split-token prefix of `NO_REPLY` (`NO_`, `NO_R`, `NO_RE`, ...) suppressed while streaming. */
const WATCHER_SILENT_MIN_PREFIX = 'NO_'
/** Role headers a model may emit on their own line when it fails to stop at EOS and simulates the next turn. */
const WATCHER_LEAKED_ROLE_LINES = ['user', 'model', 'assistant', 'thought', 'system'] as const
const WATCHER_LEAKED_ROLE_SET: ReadonlySet<string> = new Set(WATCHER_LEAKED_ROLE_LINES)
/** Payload openings of a simulated Watcher turn (Antigravity / Gemini ACP prompt tags or Sotto wake-up/request notes). */
const WATCHER_LEAKED_PAYLOAD_PREFIXES = [
  '<USER_REQUEST>',
  '<ADDITIONAL_METADATA>',
  '<SYSTEM_MESSAGE>',
  '<USER_SETTINGS_CHANGE>',
  '[Sotto saw changes in watched threads',
  '[Sotto Watcher request:',
  'Sotto has news of watched threads.',
  'Sotto saw changes in watched threads.',
] as const
/** Additional turn-control markers a provider may emit directly after `NO_REPLY` when failing to stop at EOS. */
const WATCHER_LEAKED_SILENT_PREFIXES = [
  ...WATCHER_LEAKED_PAYLOAD_PREFIXES,
  '<start_of_turn>',
  '<end_of_turn>',
  '<|turn|>',
] as const
const WATCHER_LEAKED_SOTTO_NOTES = [
  'Sotto has news of watched threads.',
  '[Sotto saw changes in watched threads',
  '[Sotto Watcher request:',
] as const
/** Minimum unambiguous length for a truncated/mid-stream leaked payload prefix at EOF: 2 for `<`/`[` tags (e.g. `<U`, `[S`), 3 for plain Sotto notes (`Sot`). */
const WATCHER_LEAKED_TRUNCATED_TAG_MIN = 2
const WATCHER_LEAKED_TRUNCATED_NOTE_MIN = 3
/** Maximum length of any entry in `WATCHER_LEAKED_PAYLOAD_PREFIXES`, bounding the O(1) backward EOF scan. */
const WATCHER_LEAKED_MAX_PREFIX_LEN = 40

interface CodeFenceState {
  readonly character: string
  readonly length: number
  readonly blockquoteDepth: number
  readonly listContentIndent: number
  readonly maxCloseIndent: number
}

/**
 * Advances CommonMark fenced-code-block state for `stripWatcherLeakedTurn`, including fences opened inside
 * list-item or blockquote container lines (e.g. `- \`\`\`` or `> \`\`\``) while ensuring literal lines like
 * `- ~~~` or `> \`\`\`` inside an open top-level fence never prematurely close it, and a non-blank line indented
 * less than a list item's content column ends that list item's fence before being evaluated outside it.
 */
function advanceLeakedTurnFence(
  line: string,
  fence: CodeFenceState | undefined,
): { readonly fence: CodeFenceState | undefined; readonly toggled: boolean } {
  if (fence) {
    let pos = 0
    for (let depth = 0; depth < fence.blockquoteDepth; depth++) {
      const bq = /^ {0,3}>[ \t]?/u.exec(line.slice(pos))
      if (!bq) return advanceLeakedTurnFence(line, undefined)
      pos += bq[0].length
    }
    const rest = line.slice(pos)
    if (fence.listContentIndent > 0 && rest.trim().length > 0) {
      let indent = 0
      while (indent < rest.length && (rest.charCodeAt(indent) === 32 || rest.charCodeAt(indent) === 9)) {
        indent += rest.charCodeAt(indent) === 9 ? 4 : 1
      }
      if (indent < fence.listContentIndent) return advanceLeakedTurnFence(line, undefined)
    }
    const close = /^( *)(`{3,}|~{3,})[ \t]*$/u.exec(rest)
    if (close && close[1]!.length <= fence.maxCloseIndent && close[2]![0] === fence.character && close[2]!.length >= fence.length) {
      return { fence: undefined, toggled: true }
    }
    return { fence, toggled: false }
  }
  let pos = 0
  let blockquoteDepth = 0
  let listContentIndent = 0
  while (pos < line.length) {
    const bq = /^ {0,3}>[ \t]?/u.exec(line.slice(pos))
    if (bq) {
      blockquoteDepth++
      pos += bq[0].length
      listContentIndent = 0
      continue
    }
    const list = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+/u.exec(line.slice(pos))
    if (list) {
      listContentIndent += list[0].length
      pos += list[0].length
      continue
    }
    break
  }
  const open = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/u.exec(line.slice(pos))
  if (!open) return { fence: undefined, toggled: false }
  const marker = open[1]!, info = open[2]!
  if (marker[0] === '`' && info.includes('`')) return { fence: undefined, toggled: false }
  return {
    fence: { character: marker[0]!, length: marker.length, blockquoteDepth, listContentIndent, maxCloseIndent: listContentIndent + 3 },
    toggled: true,
  }
}

const isAsciiOrUnicodeSpace = (text: string, index: number): boolean => {
  const code = text.charCodeAt(index)
  return code === 32 || (code >= 9 && code <= 13) || (code >= 0x80 && /^\s/u.test(text[index]!))
}
const isLineBreakCode = (code: number): boolean =>
  code === 10 || code === 13 || code === 11 || code === 12 || code === 0x2028 || code === 0x2029

/** Whether the line containing `tokenStart` begins with a Markdown indented code block prefix (a tab or 4+ spaces). */
function isIndentedCodeLine(text: string, tokenStart: number): boolean {
  let lineStart = tokenStart
  while (lineStart > 0 && !isLineBreakCode(text.charCodeAt(lineStart - 1))) lineStart--
  let spaces = 0
  for (let i = lineStart; i < tokenStart; i++) {
    const code = text.charCodeAt(i)
    if (code === 9) return true
    if (code === 32) {
      spaces++
      if (spaces >= 4) return true
    } else {
      return false
    }
  }
  return false
}

function matchesSilentPayload(rest: string): boolean {
  if (rest.length === 0) return false
  for (const prefix of WATCHER_LEAKED_SILENT_PREFIXES) {
    if (rest.startsWith(prefix) || prefix.startsWith(rest)) return true
  }
  return false
}

function isLeakedTurnContinuation(rest: string): boolean {
  if (matchesSilentPayload(rest)) return true
  let lineEnd = 0
  while (lineEnd < rest.length && !isLineBreakCode(rest.charCodeAt(lineEnd))) lineEnd++
  const hasNewline = lineEnd < rest.length
  const firstLine = rest.slice(0, lineEnd).trimEnd()
  let matchedRole = WATCHER_LEAKED_ROLE_SET.has(firstLine)
  if (!matchedRole && !hasNewline && rest.length > 0) {
    for (const role of WATCHER_LEAKED_ROLE_LINES) {
      if (role.startsWith(rest)) { matchedRole = true; break }
    }
  }
  if (!matchedRole) return false
  if (!hasNewline) return true
  let next = lineEnd
  while (next < rest.length && isAsciiOrUnicodeSpace(rest, next)) next++
  if (next === rest.length) return true
  if (isIndentedCodeLine(rest, next)) return false
  const afterRole = rest.slice(next)
  return matchesSilentPayload(afterRole)
}

/**
 * Whether a Watcher assistant reply is the silent no-op sentinel (`NO_REPLY`) and carries nothing for the user:
 * exact `NO_REPLY` (ignoring surrounding whitespace), or unindented `NO_REPLY` alone on its first non-empty line
 * followed by an unindented leaked turn/prompt continuation (including interrupted/steered prefixes like
 * `NO_REPLY\nuser\n<USER_`). When `streaming: true` (active running turn only), unambiguous split-token
 * (`NO_`..`NO_REPL`) and single-char continuation prefixes are also suppressed so streaming never flashes leaked turns;
 * once completed (`streaming: false`), standalone partial tokens like `NO_RE` are not hidden.
 */
export function isWatcherSilentReply(text: string, options?: { readonly streaming?: boolean }): boolean {
  const streaming = options?.streaming === true
  let cursor = 0
  const len = text.length
  while (cursor < len) {
    while (cursor < len && isAsciiOrUnicodeSpace(text, cursor)) cursor++
    if (cursor === len) return false
    const tokenStart = cursor
    if (!text.startsWith(WATCHER_SILENT_REPLY, cursor)) {
      if (!streaming || isIndentedCodeLine(text, tokenStart)) return false
      const remaining = text.slice(cursor)
      return remaining.length >= WATCHER_SILENT_MIN_PREFIX.length
        && remaining.length < WATCHER_SILENT_REPLY.length
        && WATCHER_SILENT_REPLY.startsWith(remaining)
    }
    cursor += WATCHER_SILENT_REPLY.length
    let sawBreak = false
    while (cursor < len && isAsciiOrUnicodeSpace(text, cursor)) {
      if (isLineBreakCode(text.charCodeAt(cursor))) sawBreak = true
      cursor++
    }
    if (cursor === len) return true
    if (!sawBreak) return false
    // A multi-line indented `NO_REPLY` or indented continuation belongs to a Markdown indented code example, not a leaked turn.
    if (isIndentedCodeLine(text, tokenStart) || isIndentedCodeLine(text, cursor)) return false
    const rest = text.slice(cursor)
    if (rest.startsWith(WATCHER_SILENT_REPLY)) {
      if (rest.length === WATCHER_SILENT_REPLY.length || isAsciiOrUnicodeSpace(rest, WATCHER_SILENT_REPLY.length)) continue
    }
    if (streaming && WATCHER_SILENT_REPLY.startsWith(rest)) return true
    return isLeakedTurnContinuation(rest)
  }
  return false
}

/** Whether `line` at EOF is an unambiguous truncated prefix of `prefix` (2+ chars for `<`/`[` tags, 3+ chars for plain Sotto notes). */
function matchesTruncatedEofPrefix(line: string, prefix: string): boolean {
  if (line.length === 0 || !prefix.startsWith(line)) return false
  const first = prefix.charCodeAt(0)
  return first === 60 || first === 91
    ? line.length >= WATCHER_LEAKED_TRUNCATED_TAG_MIN
    : line.length >= WATCHER_LEAKED_TRUNCATED_NOTE_MIN
}

/** Fast O(1)-bounded zero-allocation precheck for whether a Watcher reply could contain a leaked simulated turn boundary. */
export function mayContainWatcherLeakedTurn(text: string): boolean {
  for (const marker of WATCHER_LEAKED_SILENT_PREFIXES) {
    if (text.includes(marker)) return true
  }
  // Catch mid-stream or excerpt-truncated leaked tails at EOF (e.g. `\nuser\n<U`, `\nuser\n<USE`, `\nuser\n[Sotto`) in O(1).
  let end = text.length
  const trimFloor = Math.max(0, end - WATCHER_LEAKED_MAX_PREFIX_LEN)
  while (end > trimFloor && isAsciiOrUnicodeSpace(text, end - 1)) end--
  if (end > 0) {
    const scanFloor = Math.max(0, end - WATCHER_LEAKED_MAX_PREFIX_LEN)
    let lineStart = end
    while (lineStart > scanFloor && !isLineBreakCode(text.charCodeAt(lineStart - 1))) lineStart--
    if (lineStart > 0 && isLineBreakCode(text.charCodeAt(lineStart - 1)) && !isAsciiOrUnicodeSpace(text, lineStart)) {
      const len = end - lineStart
      const first = text.charCodeAt(lineStart)
      if (((first === 60 || first === 91) && len >= WATCHER_LEAKED_TRUNCATED_TAG_MIN)
        || (first === 83 && len >= WATCHER_LEAKED_TRUNCATED_NOTE_MIN)) {
        const lastLine = text.slice(lineStart, end)
        for (const prefix of WATCHER_LEAKED_SILENT_PREFIXES) {
          if (matchesTruncatedEofPrefix(lastLine, prefix)) return true
        }
      }
    }
  }
  return false
}

/**
 * Strips an unambiguous unindented simulated next-turn bleed (e.g. `\nuser\n<USER_REQUEST>\nSotto has news...`,
 * `NO_REPLY\n<ADDITIONAL_METADATA>\n...` on guarded replies, or an interrupted/excerpt-truncated `\nuser\n<US` /
 * `\nuser\n[Sotto` at EOF) outside fenced code blocks from a Watcher assistant reply, leaving legitimate prose,
 * fenced examples (including list/blockquote fences), and Markdown indented code blocks intact.
 */
export function stripWatcherLeakedTurn(text: string): string {
  if (!mayContainWatcherLeakedTurn(text)) return text
  const lines: { readonly start: number; readonly text: string }[] = []
  let start = 0
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code === 10 || code === 13) {
      lines.push({ start, text: text.slice(start, index) })
      if (code === 13 && index + 1 < text.length && text.charCodeAt(index + 1) === 10) index++
      start = index + 1
    }
  }
  lines.push({ start, text: text.slice(start) })

  let fence: CodeFenceState | undefined
  let leadingSilentOnly = true
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.text
    const nextFence = advanceLeakedTurnFence(line, fence)
    fence = nextFence.fence
    if (nextFence.toggled || fence) { leadingSilentOnly = false; continue }
    if (line.trim().length === 0) continue
    // Require unindented column-0 boundaries so Markdown indented code blocks (4 spaces or tab) are never truncated.
    if (isAsciiOrUnicodeSpace(line, 0)) { leadingSilentOnly = false; continue }
    const trimmedEnd = line.trimEnd()
    const isLeadingSilent = leadingSilentOnly && trimmedEnd === WATCHER_SILENT_REPLY
    if (!isLeadingSilent) leadingSilentOnly = false
    const isRoleLine = WATCHER_LEAKED_ROLE_SET.has(trimmedEnd)
    const isTagLine = trimmedEnd === '<USER_REQUEST>'
    if (!isLeadingSilent && !isRoleLine && !isTagLine) continue
    let nextIndex = -1
    let nextLine = ''
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j]!.text
      if (candidate.trim().length > 0) { nextIndex = j; nextLine = candidate; break }
    }
    if (!nextLine || isAsciiOrUnicodeSpace(nextLine, 0)) continue
    let atEof = true
    for (let k = nextIndex + 1; k < lines.length; k++) {
      if (lines[k]!.text.trim().length > 0) { atEof = false; break }
    }
    const nextTrimmedEnd = atEof ? nextLine.trimEnd() : nextLine
    if (isLeadingSilent && WATCHER_LEAKED_SILENT_PREFIXES.some(prefix =>
      nextLine.startsWith(prefix) || (atEof && matchesTruncatedEofPrefix(nextTrimmedEnd, prefix)))) {
      return text.slice(0, lines[nextIndex]!.start).trimEnd()
    }
    if (isRoleLine && WATCHER_LEAKED_PAYLOAD_PREFIXES.some(prefix =>
      nextLine.startsWith(prefix) || (atEof && matchesTruncatedEofPrefix(nextTrimmedEnd, prefix)))) {
      return text.slice(0, lines[i]!.start).trimEnd()
    }
    if (isTagLine && WATCHER_LEAKED_SOTTO_NOTES.some(prefix =>
      nextLine.startsWith(prefix) || (atEof && matchesTruncatedEofPrefix(nextTrimmedEnd, prefix)))) {
      return text.slice(0, lines[i]!.start).trimEnd()
    }
  }
  return text
}

/**
 * A Watcher reply the transcript draws: an assistant message with words or attachments, never a visual (the
 * transcript's own rule for what it draws) and never the silent no-op sentinel (`NO_REPLY`). Main places receipt cards by it
 * and the window places takeover lines by it, so both mean the same reply.
 */
export function isShownReply(message: Pick<AgentMessage, 'id' | 'role' | 'text' | 'attachments' | 'visual'> & { readonly watcherOwnChange?: AgentMessage['watcherOwnChange'] }): boolean {
  return message.role === 'assistant' && !isVisualMessage(message)
    && ((message.text.length > 0 && (Boolean(message.watcherOwnChange) || !isWatcherSilentReply(message.text))) || Boolean(message.attachments?.length))
}

/** One takeover line (CONTEXT.md): the user sent in a thread the current Watcher was driving, and when. */
export interface WatcherTakeover { readonly target: WatcherThreadTarget; readonly at: string }

/**
 * The takeover lines for Watcher's conversation, oldest first: each thread the user took over by sending there while
 * the current Watcher drove it for one of its requests. A standing watch is paused by such a send, not taken over, so
 * it has no line; nor has a stop, a settle or a change of options, which take a thread over without a send. One send
 * that ended several requests' work on a thread is one line.
 */
export function watcherTakeovers(room: Pick<WatcherRoomState, 'current' | 'requests'>): WatcherTakeover[] {
  const watcher = room.current?.target
  if (!watcher) return []
  const lines = new Map<string, WatcherTakeover>()
  for (const request of room.requests) {
    if (request.standingWatchId !== undefined || request.watcher.hostId !== watcher.hostId || request.watcher.threadId !== watcher.threadId) continue
    for (const participant of request.participants) {
      const takeover = participant.takeover
      if (participant.state !== 'taken-over' || !takeover || (takeover.reason !== 'user-send' && takeover.reason !== 'native-user-send')) continue
      lines.set(JSON.stringify([participant.target.hostId, participant.target.threadId, takeover.at]), { target: participant.target, at: takeover.at })
    }
  }
  return [...lines.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
}

/**
 * The threads Stop all is offered for: started by Watcher for a request that is still active, still Watcher's (not
 * taken over or let go), and running now, a turn or work it left in the background. Main's own preview decides what a
 * press stops; this decides only whether the room offers it.
 */
export function stopAllRunning(room: Pick<WatcherRoomState, 'requests' | 'watchedThreads'>): WatcherThreadTarget[] {
  const running = new Map(room.watchedThreads.filter(row => row.status === 'running' || row.backgroundWorkCount > 0)
    .map(row => [JSON.stringify([row.target.hostId, row.target.threadId]), row.target] as const))
  const found = new Map<string, WatcherThreadTarget>()
  for (const request of room.requests) {
    if (request.state !== 'active') continue
    for (const participant of request.participants) {
      const key = JSON.stringify([participant.target.hostId, participant.target.threadId])
      if (participant.startedBy === 'watcher' && participant.state === 'participating' && running.has(key)) found.set(key, running.get(key)!)
    }
  }
  return [...found.values()]
}
export type WatcherOpenRequest = z.infer<typeof watcherOpenRequestSchema>
export type WatcherRoomResult = z.infer<typeof watcherRoomResultSchema>
export type WatcherPrepareStopAllResult = z.infer<typeof watcherPrepareStopAllResultSchema>
export type WatcherStopAllRequest = z.infer<typeof watcherStopAllRequestSchema>
export type WatcherStopAllResult = z.infer<typeof watcherStopAllResultSchema>

/** Absent in stable builds. Opening/creating Watcher never selects a project or thread. */
export interface WatcherBridge {
  get(): Promise<WatcherRoomResult>
  open(request: WatcherOpenRequest): Promise<WatcherRoomResult>
  prepareStopAll(): Promise<WatcherPrepareStopAllResult>
  stopAll(request: WatcherStopAllRequest): Promise<WatcherStopAllResult>
  /** Older room stand-ins omit management. The real Owl preload supplies all three methods. */
  setPermission?(request: WatcherSetPermissionRequest): Promise<WatcherRoomResult>
  watchThread?(request: WatcherWatchThreadRequest): Promise<WatcherRoomResult>
  unwatchThread?(request: WatcherWatchThreadRequest): Promise<WatcherRoomResult>
  /** The handover after a provider change or New Watcher (ADR-0073). Older stand-ins omit them; the real Owl preload supplies all three. */
  readHandover?(): Promise<WatcherHandoverRead>
  continueWithHandover?(request: WatcherContinueHandoverRequest): Promise<WatcherRoomResult>
  dismissHandover?(): Promise<WatcherRoomResult>
  /**
   * New Watcher: starts a new Watcher on the current one's provider, model, effort and permissions, which main reads from
   * the current Watcher itself, and offers the last one's handover. Older stand-ins omit it; the real Owl preload supplies it.
   */
  startNew?(): Promise<WatcherRoomResult>
  /** Try now while Watcher's provider is failing (#2234): what Sotto holds goes at once. Older stand-ins omit it. */
  tryNow?(): Promise<WatcherRoomResult>
  /** Each machine's facts, load and work placed but not started (#1032). Only while Work across machines is on. */
  readMachines?(): Promise<WatcherMachinesRead>
  /**
   * Each change main sends, as it sent it: a whole room, or only what changed (#1759). Crossing the context bridge copies
   * all it carries, so the page puts the room together on its own side (`watcherRoomChanges`) and only the change crosses.
   */
  onChanged(listener: (change: WatcherRoomChange) => void): () => void
}
