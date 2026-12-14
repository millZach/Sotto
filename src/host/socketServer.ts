import { startsThread } from '../shared/threadStarts'
import { withoutOwlets } from '../shared/owletVisibility'
import type { HostDelegationRelay, RelayDesktop } from '../main/agents/delegationRelayHost'
import type { HostTellWatcherRelay, TellWatcherDesktop } from '../main/agents/tellWatcherRelay'
import type { HostRemoteCallers, RemoteDesktop } from '../main/agents/delegationRemoteHost'
import type { CoordinationRelayDesktop, HostCoordinationRelay } from '../main/agents/threadCoordinationRelay'
import { COORDINATION_CHANGED_MAX, coordinationReadSchema, coordinationReplySchema } from '../shared/threadCoordination'
import type { HostHeldSession } from '../main/agents/sessionReaper'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { isIP } from 'node:net'
import { unlink } from 'node:fs/promises'
import { z } from 'zod'
import { RequestAnswerCheckRefusal, type HostService, type ClientIdentity } from '../main/agents/hostService'
import { PairedClients, originAllowed, SESSION_LIFETIME_MS } from '../main/agents/pairing'
import { coalesceAgentStatePublishes, coalesceAgentThreadDetailPublishes } from '../main/agents/statePublishers'
import { ModelCatalogRevisions, samePlainData, ThreadRecordsBroadcast, withKeptParts, withWatcherPhoneParts, type ThreadRecordsSeed } from '../main/agents/agentStateBroadcast'
import { threadsReplacedSince } from '../shared/threadListPatches'
import type { HeldParts, KeptPartsShell } from '../shared/keptParts'
import { shareProviderModes } from './providerModeLists'
import { usableModels, usableVariant } from './usableModels'
import { heldBackSettled, settledPage } from './heldBackSettled'
import { RefusedImage } from '../main/agents/attachmentStore'
import { FileUploadRefusal, FileUploads } from './fileUploads'
import { pullRequestReadFailureOf } from '../main/agents/git/gitPullRequests'
import { isPullRequestLimited, needsConfirmationReceipt, type GitPullRequestReadFailure } from '../shared/gitPullRequests'
import { PullRequestConfirmations } from './pullRequestConfirmations'
import { threadWordsQuery, type AgentThreadWords } from '../shared/threadWords'
import { shellForProtocolV1, clientUpdateForOlderClient, clientUpdateWithoutNotListed, deltaWithActivitySummaries, deltaWithoutVisuals, detailWithActivitySummaries, detailWithoutVisuals, HOST_BUSY, HOST_DESKTOP_FEATURES, HOST_EVENT_PAGE_SIZE, HOST_FEATURES, HOST_MAX_FRAME_BYTES, HOST_SESSION_REJECTED, hostRequestEnvelopeSchema, hostRequestSchema, isLargeVideoPart, providersUnknownTo, type HostAnswerTarget, type HostAbout, type HostDescriptor, type HostErrorCode, type HostPhoneAccessSummary, type HostPush, type HostReceipt, type HostRequest, type HostResponse, type HostClientShell, type HostSettledThreadsPage, type HostWireShell } from '../shared/hostProtocol'
import { HOST_CANNOT_STAGE_VIDEOS, hostCatalogKey, isImageAttachment, type AgentCommand, type AgentHostSnapshot, type AgentModel, type AgentProviderStatus, type AgentState, type AgentThread, type AgentThreadDetail, type AgentThreadDetailDelta, type AgentThreadDetailUpdate, type AgentThreadSummary, type AgentWorktree } from '../shared/agents'
import type { AgentActivity } from '../shared/agentActivity'
import { foldAgentThreadDetailUpdates, isAgentThreadDetailDelta } from '../shared/agentThreadDetail'
import { resolveModel } from '../shared/modelCatalog'
import { version as packageVersion } from '../../package.json'
import { REMOTE_PERMISSION_DENIED } from '../main/agents/authority'
import { commandFromProtocolV1, managementCommandRefusal, PHONE_UNREAD_SHELL_PARTS } from '../shared/hostProtocol'
import { REMOTE_OPENCODE_SIGN_IN_OPERATIONS, REMOTE_SIGN_IN_OPERATIONS, remoteCommandRefusal, remoteHostUpdateRefusal, remoteUsageRefusal } from './remoteCommands'
import type { HostSelfUpdate } from './selfUpdate'
import { usageLocalClearResultSchema, usageLocalHostReadSchema, usageProvidersBeforeAntigravity, usageProvidersBeforeMuse, usageReadBeforeAntigravity, usageReadBeforeHistory, usageReadBeforeMuse, type UsageLocalHostRead, type UsageProviderId } from '../shared/usageDashboard'
import { hostMachineReportSchema } from '../shared/hostFacts'
import { projectOriginsSchema, projectSetupResultSchema, type ProjectOrigins } from '../shared/workerMachine'
import { desktopDefaultsReceiptSchema } from '../shared/desktopDefaults'
import { heldPluginAccountCopiesSchema, pluginAccountCopyReceiptSchema, pluginAccountCopyRemovedSchema, spendingReportsSchema } from '../shared/pluginAccountCopies'
import { gitHubSignInSchema, isBridgePlugin, isMailPlugin } from '../shared/plugins'
import { MODEL_VISUAL_KIND, type HostModelViews, model3dHostBytesSchema, model3dHostNewsSchema, model3dListSchema, model3dRemovalSchema, model3dViewOrNullSchema } from '../shared/models3d'
import { SOUND_VISUAL_KIND, soundHostBytesSchema, soundHostNewsSchema, soundViewOrNullSchema } from '../shared/sounds'
import { ProviderSignInRefusal, type ProviderSignIns } from './providerSignIn'
import { DEFLATE_RESPONSE, deflateOffered, SocketFrames } from './socketFrames'
import { CutBodies, deltaWithoutAgentSteps, detailWithoutAgentSteps, stripAgentSteps } from '../shared/activityBodies'
import { hostAdminPhonesCommandSchema, type HostAdminPhonesCommand, type PhonesState } from '../shared/phones'
import type { DesktopConnectLink } from '../shared/connect'
import { CommandReceipts, type CommandReceipt } from './commandReceipts'
import { HttpBudgets } from './httpBudgets'
import { PAGE_REQUESTS_PER_MINUTE, QUESTION_PAGE_PATH, serveQuestionPage } from './questionPageRoute'
import { watcherProgressChange, type WatcherHostProjection, type WatcherHostRead } from '../shared/watcherHost'
import type { WatcherThreadTarget } from '../shared/watcher'
import { isWatcherQuestionRequest } from '../shared/watcherQuestions'
import { visibleWatcherState } from '../shared/watcherVisibility'
import type { WatcherPhoneCurrent, WatcherPhoneOpen, WatcherPhoneState } from '../shared/watcherPhone'
import type { WatcherSetPermissionRequest, WatcherWatchThreadRequest } from '../shared/watcherRoom'
import { deltaWithoutProviders, detailWithoutProviders, eventsWithoutProviders, namesHidden, readWithoutProviders, stateWithoutProviders, stopPreviewWithoutProviders, stopResultWithoutProviders, type ProviderScope } from './providerPeers'
import type { HeldProviders } from '../shared/heldProviders'
import { delegationBriefSchema, delegationsReadSchema, stateWithoutDelegation, DELEGATIONS_CHANGED_MAX } from '../shared/delegation'
import { MAX_AGENT_ACTIVITIES } from '../shared/agentActivity'
import { deltaInStepWindow, detailInStepWindow, STEP_WINDOW_STEPS, stepWindowAfterDelta, stepWindowStart, type StepWindowCut, type StepWindowStart } from '../shared/stepWindow'
/** The most times one press of Show earlier messages on a phone widens a thread's own window, twenty turns each (ADR-0194). */
const EARLIER_STEP_WIDENINGS = 25
import type { OpenCodeHostCall } from '../shared/opencodeSignIn'
import type { OpenCodeSignIn } from '../main/agents/opencodeSignIn'
import type { HostBranchMoves } from './branchMoves'
import type { HostThreadMoves } from '../main/agents/threadMovesHost'
import type { HostBrowserTools } from './browser/hostBrowserTools'
import { HOST_BROWSER_FRAME_MAX, type HostBrowserFrame } from '../shared/hostBrowser'
import type { BrowserEvent } from '../shared/browser'
import type { PhoneSends } from './phoneSends'
import type { SocketDisconnectEvent } from './socketDisconnects'

/** Watcher's box on a phone (October 31, 2026): each of its operations and the change it asks of the phone service. */
const COMPOSER_OPS = { 'watcher-phone-open': 'open', 'watcher-phone-new': 'new', 'watcher-phone-stop-turn': 'stop-turn',
  'watcher-phone-dismiss-handover': 'dismiss-handover' } as const
/** The HTTP listener's request bodies, checked against schemas built once rather than on every request. */
const adminPhonesRequest = z.object({}).strict()
const adminPhonesCommandRequest = z.object({ command: hostAdminPhonesCommandSchema }).strict()
const adminTailnetRequest = z.object({ enabled: z.boolean().optional() }).strict()
const adminHeldSessionsRequest = z.object({}).strict()
const adminClientRequest = z.object({ clientId: z.string().min(1).max(512) }).strict()
const pairRequest = z.object({ v: z.literal(1), code: z.string().min(1).max(32), name: z.string().min(1).max(256) }).strict()
/**
 * The `host` fields a shell push always carries as it was made, never as kept parts (`kept-parts`, ADR-0028, November 10
 * amendment): the threads, which go as changed thread records, and the catalog, which goes by its revision.
 */
const SOCKET_HOST_SENT: ReadonlySet<string> = new Set(['threads', 'models', 'modelsRevision', 'providerModeLists'])

const errors: Record<HostErrorCode, string> = {
  unauthenticated: HOST_SESSION_REJECTED,
  invalid_request: 'This request is not supported. Update this client and try again.',
  stale_request: 'This request has already changed or been answered. Refresh the thread before answering.',
  forbidden: REMOTE_PERMISSION_DENIED,
  unavailable: 'The host could not complete this request. Refresh the thread before trying again.',
  busy: 'The host has too many pending requests. Wait for them to finish and try again.',
  too_large: 'A thread on this host is too large to send to this device. Nothing on the host was lost, and the thread keeps working there. Your other threads still load here.',
}
/**
 * A phone's pairing, session or hello on a host's tailnet listener while the host's phone access is off (ADR-0053),
 * naming the host as phones show it. The pairing is kept: this is 403 `forbidden`, not 401's "pair again".
 */
export const phonesOff = (name: string | undefined): string => {
  const host = name?.trim() || 'this computer'
  return `Phone access is off on ${host}. Your pairing is kept. In Sotto on your main computer, open Settings > Hosts & phones, press Phones… on ${host}'s row and turn on Let phones reach ${host}, then try again.`
}
/**
 * An oversize message is named by what it carried: one thread's detail, an attachment preview, one of a thread's
 * tool reads (Files, Changes or Agents), or the thread list (a shell push, the hello, an event page, or the shell a
 * command answers with). The headless host has no window, so none of these sends the user to the host machine; each
 * says what was kept instead.
 */
type Oversize = 'thread' | 'preview' | 'tool' | 'list' | 'body'
const TOO_LARGE: Record<Oversize, string> = {
  thread: errors.too_large,
  body: 'This activity is too large to send to this device. Nothing on the host was lost, and the row keeps the part it was sent.',
  preview: 'This attachment is too large to preview on this device. Nothing on the host was lost, and the attachment is unchanged there.',
  tool: 'This file or comparison is too large to send to this device. Nothing on the host was lost or changed. Open it on the host machine.',
  list: 'The thread list on this host is too large to send to this device. Nothing on the host was lost, and this device keeps the last list it received.',
}
/** A thread's tool reads (ADR-0025, October 5 amendment), whose answer too large to send gets the tool sentence. A file preview and a comparison also take the one-at-a-time guard below. */
const TOOL_READS = new Set<HostRequest['op']>(['thread-files', 'thread-file-preview', 'thread-file-link', 'thread-linked-file', 'thread-changes', 'thread-changes-review', 'subagent-page', 'subagent-assignments', 'antigravity-swarm-read', 'antigravity-swarm-image'])
/** A refusal the client reads: its code, and a sentence, which is the code's own unless the refusal says more. */
/** `reason` rides along on a pull request read's refusal only (#1290), so the client can say what to do next. */
class Refusal extends Error { constructor(readonly code: HostErrorCode, message = errors[code], readonly reason?: GitPullRequestReadFailure) { super(message) } }
/**
 * `deltas` is set by the client's hello: only a client that accepts `detail-delta` is sent one. `clientUpdates` likewise:
 * only a client that accepts `client-updates` is sent the mise channel and the waiting state in its shell's client updates.
 * `catalogRevisions` too: only a client that accepts `model-catalog-revision` is sent a shell without its model catalog,
 * and `catalogSent` is the catalog revision a frame written to this connection last carried whole, or null.
 * `lastPushedShell` is the wire shell the last shell push to this connection carried, or null once an answer that
 * carried a shell gave the client another picture: a push with the same state and no events is not written again.
 * `activitySummaries` too: only a client that accepts `activity-summaries` is sent activity records as their summaries.
 * `activityBodies` likewise: only a desktop that accepts `activity-bodies`, and not summaries, is sent records with cut
 * bodies (ADR-0025, October 18 amendment).
 *
 * `held` is the revision of each observed thread's detail the client holds, as far as what it was sent says: set by a
 * whole detail that went, moved on by a delta that followed it, and dropped by a push that could not go or a delta that
 * did not follow it. `opening` is each observed thread still owed its first whole detail. `readAhead` is, for a desktop
 * whose hello accepted `detail-read-held`, each thread it read whole while not following it, at the revision it was
 * answered and with a digest of what it was sent, so the observe that follows sends it again only when it changed (#1990). `sentAhead` holds each whole
 * detail this client was sent while that copy was still waiting out the coalescing window, so it is not sent again (#700).
 *
 * `desktop` is whether the launch script recorded this client as a desktop (ADR-0053), read when its socket opened and
 * again at its hello. On a listener that tells desktops apart, only a desktop is offered the desktop-only features.
 *
 * `hostUpdate` is whether its hello accepted `host-update`, so it is sent the steps of an update it asked for (ADR-0088);
 * `gone` is aborted once its socket has closed, which ends a download it asked for.
 *
 * `unknownProviders` are the providers whose host feature its hello did not accept (`PROVIDER_HOST_FEATURES`, #1107): it is
 * sent nothing of theirs, and their threads are hidden from it. Until its hello, that is every such provider.
 */
/**
 * `browserWatches`: present while a desktop's hello accepts `browser`; per page, the newest watch or unwatch it asked for
 * (`ticket`) and the stop of the stream it holds, so a watch still starting when a later one or an unwatch came is let go.
 */
/** A thread a desktop read whole while not following it: the revision it was answered and a digest of what it was sent. */
interface ReadAhead { readonly revision: number; readonly digest: string }
/** How many such reads a desktop's socket remembers, the newest kept: a click reads one thread at a time. */
const READ_AHEAD_LIMIT = 16
/** What a client was sent of a thread's history, but for its revision, as a digest that tells two copies apart byte for byte. */
function sentDigest(detail: AgentThreadDetail): string {
  return createHash('sha256').update(JSON.stringify({ ...detail, revision: 0 })).digest('base64')
}
/** Per-thread detail revision state held for a peer, kept together so disconnects/failures clear all three atomically. */
interface HeldThreadDetail { revision: number; clientRevision: number; summaries?: Map<string, string> }
/** One host protocol stream, carried by a WebSocket or by Connect records. */
export type PeerTransport = Pick<SocketFrames, 'send' | 'sendText' | 'close' | 'isClosed' | 'onClose' | 'backlogged' | 'drained' | 'lastClose' | 'setClientLiveness'>
interface Peer { owlets?: boolean | undefined; browserWatches?: Map<string, { ticket: number; stop?: () => void }> | undefined; unknownProviders: HeldProviders; unknownKey: string; hostUpdate: boolean; delegationViews: boolean; coordinationViews: boolean; checkQueueViews?: boolean; runsElsewhere?: boolean; meshySpending?: boolean; meshySpendingAsked?: boolean; elevenLabsSpending?: boolean; elevenLabsSpendingAsked?: boolean; meshyModels?: boolean; meshyModelsAsked?: boolean; meshyPhone?: boolean; elevenLabsSounds?: boolean; elevenLabsSoundsAsked?: boolean; nextPrompts?: { wanted: boolean } | undefined; delegationRelay?: RelayDesktop | undefined; tellWatcher?: TellWatcherDesktop | undefined; delegationRemote?: RemoteDesktop | undefined; coordinationRelay?: CoordinationRelayDesktop | undefined; retiredTerminals: boolean; gone: AbortController; usageHistory: boolean; usageMuseOpenCode: boolean; usageAntigravity: boolean; watcherPhone: boolean; watcherPhoneStop: boolean; watcherPhoneManage: boolean; watcherPhoneSteer: boolean; watcherPhoneMachines: boolean; watcherPhoneMachinesRead: boolean; watcherPhoneComposer: boolean; watcherPhoneParts: boolean; watcherPhoneReceiptDeltas: boolean; watcherReads: boolean; desktop: boolean; frames: PeerTransport; client: ClientIdentity; session: string; observed: Set<string>; shown: boolean; held: Map<string, HeldThreadDetail>; readHeld: boolean; readAhead: Map<string, ReadAhead>; opening: Set<string>; sentAhead: WeakSet<AgentThreadDetail>; inFlight: number; window: number; count: number; pageWindow: number; pages: number; preview: boolean; ready: boolean; afterSeq: number; selectedThreadId: string | null; selectedProjectId: string | null; editingThreadId: string | null; deltas: boolean; messageAliases: boolean; clientUpdates: boolean; clientUpdateNotListed: boolean; activitySummaries: boolean; activityBodies: boolean; catalogRevisions: boolean; catalogSent: number | null; lastPushedShell: HostWireShell | null; answerReceipts: boolean; answerWatches: Map<string, HostAnswerTarget>
  /** The thread records this connection's shell pushes last carried, for a client that accepted `changed-thread-records` (#996). */
  threadRecords?: ThreadRecordsBroadcast | undefined
  /**
   * Whether its hello accepted `reply-thread-records` beside `changed-thread-records`: the records a hello or a `shell` read
   * lists whole are, once that answer is written, what the next shell push is measured from, and the answer names their
   * revision, so the push after it does not list every record again.
   */
  replyThreadRecords?: boolean
  /**
   * Whether its hello accepted `command-changed-thread-records` beside `changed-thread-records`: a command's answer carries
   * only the thread records that changed since what `threadRecords` last made its base, and moves nothing.
   */
  commandThreadRecords?: boolean
  /**
   * Whether its hello accepted `kept-parts` beside `changed-thread-records`: a shell push leaves out each part that holds
   * what the last push written to it held, and names it (ADR-0028, November 10 amendment). `keptBase` is that push's
   * parts, by reference, under its thread records' revision; a push is measured from it only when its thread records are.
   */
  keptParts?: boolean; keptBase?: HeldParts | null
  /**
   * Watcher's page as the last shell push written to this phone carried it: a digest of the page without its time, and
   * the time it carried. A page with the same digest goes with that time, so it is the page the phone holds (#2755).
   */
  pageStamp?: PageStamp | undefined
  /**
   * The newest time on any Watcher page this phone was sent, by a push or an answer. A stamp older than it is never used
   * again: the phone shows the newer page and would leave a page under the older time unshown (#2755).
   */
  pageNewest?: string | undefined
  /** Whether its hello accepted `provider-mode-lists`: a catalog it is sent lists each provider's modes once, not on every model. */
  providerModeLists?: boolean
  /**
   * Whether its hello accepted `settled-threads-on-request`: its list leaves out settled threads (`heldBackSettled`),
   * which it reads with `settled-threads`. `listed` is every thread its list has carried since hello, which stays in it
   * until it connects again, so a thread settled while it watches stays where Undo can reach it.
   */
  settledOnRequest?: boolean; listed?: Set<string>
  /**
   * Whether its hello accepted `thread-words`: its `settled-threads` search also finds threads by what was said in them,
   * which it can quote. An older phone, which cannot, is sent the threads its search's words name, as before.
   */
  threadWords?: boolean
  /** Whether its hello accepted `usable-models`: its catalog leaves out models that are not ready and nothing names. */
  usableModels?: boolean
  /**
   * With `step-window` (ADR-0194), where each observed thread's window starts for this client, as cut for the last whole it
   * was sent: kept while it observes the thread, so the window only grows at its end, and moved back by `earlier-steps`.
   */
  stepWindows?: Map<string, StepWindowCut> | undefined
  /** Whether its hello accepted `thread-media-edge`: it may name the longest edge of a picture it asks for (ADR-0170). */
  pictureEdges?: boolean
  /**
   * Whether its hello accepted `watcher-progress` beside `watcher-reads`: a Watcher projection that differs from the last one
   * written to it only in its progress goes as a progress push (ADR-0073, November 10, 2026 amendment).
   */
  watcherProgress?: boolean }
/** The Watcher projection last written to a desktop that accepted `watcher-progress`, as far as a progress push needs it. */
interface WatcherWritten { revision: string; record: string; progress: NonNullable<WatcherHostProjection['progress']> }
/**
 * A desktop from before history import, or from before Muse and OpenCode were counted, is sent only the Usage read its
 * strict schemas know (ADR-0083).
 */
const usageForPeer = (peer: Peer, read: UsageLocalHostRead): UsageLocalHostRead => {
  const known = peer.usageAntigravity ? read : usageReadBeforeAntigravity(read)
  const providers = peer.usageMuseOpenCode ? known : usageReadBeforeMuse(known)
  return peer.usageHistory ? providers : usageReadBeforeHistory(providers)
}
/** The providers a peer's read or refresh may name: every one it names, or for an earlier desktop only those it knows. */
const usageProvidersForPeer = (peer: Peer, providerIds: UsageProviderId[] | undefined): UsageProviderId[] | undefined => {
  const known = peer.usageAntigravity ? providerIds : usageProvidersBeforeAntigravity(providerIds)
  return peer.usageMuseOpenCode ? known : usageProvidersBeforeMuse(known)
}
/** Watcher's page as a phone was pushed it: the page itself for structural equality ignoring `observedAt`, and the time it went with. */
interface PageStamp { readonly page: WatcherPhoneState; readonly observedAt: string }
/** The later of two ISO times, either of which may be missing. */
const laterTime = (a: string | undefined, b: string | undefined): string | undefined =>
  a === undefined ? b : b === undefined ? a : Date.parse(b) > Date.parse(a) ? b : a
/** The time on the Watcher page a `watcher-phone-` answer carries, if it carries one. */
const pageTimeOf = (result: unknown): string | undefined => {
  const state = typeof result === 'object' && result !== null ? (result as { state?: unknown }).state : undefined
  const at = typeof state === 'object' && state !== null ? (state as { observedAt?: unknown }).observedAt : undefined
  return typeof at === 'string' ? at : undefined
}
const DESKTOP_ONLY_FEATURES = new Set<string>(HOST_DESKTOP_FEATURES)
/** Features offered only to a desktop the launch script recorded (`watcherDesktops`). */
const WATCHER_DESKTOP_ONLY_FEATURES = new Set<string>([
  'branch-moves', 'thread-move', 'thread-move-source', 'thread-move-keep',
  'plugin-account-copies', 'plugin-mail-copies', 'plugin-meshy-copies', 'plugin-elevenlabs-copies',
  'plugin-meshy-spending', 'plugin-elevenlabs-spending', 'plugin-meshy-models', 'plugin-elevenlabs-sounds', 'plugin-github-sign-in',
  'host-delegation', 'every-agent-picture', 'delegation-views', 'delegation-relay', 'delegation-relay-send',
  'delegation-remote', 'delegation-branch-starts', 'check-queue-views', 'detached-runs-elsewhere',
  'thread-coordination-views', 'thread-coordination-relay', 'antigravity-swarm-board',
])
/**
 * Desktop-only optional fields on `host`, `providers`, `threads`, and `worktree` that neither iOS (`Wire.swift`) nor
 * Android (`Wire.kt`) decodes. Top-level state parts stay governed by `PHONE_UNREAD_SHELL_PARTS` in `hostProtocol.ts`.
 * Applied only to peers that identified as a phone by accepting `activity-summaries`.
 */
const PHONE_OMITTED_HOST_KEYS = ['clientHosts', 'verifiedVersion', 'sandboxDisabled', 'problem', 'requiredVersion', 'account'] as const
const PHONE_OMITTED_PROVIDER_KEYS = ['verifiedVersion', 'sandboxDisabled', 'problem', 'requiredVersion', 'account', 'error'] as const
const PHONE_OMITTED_THREAD_KEYS = ['workingDirectory', 'pullRequests', 'wakeUpMessageIds', 'hiddenWakeUpMessageIds', 'continuedFrom', 'continuedIn', 'startedFrom', 'gitAction', 'bringBack', 'broughtBack', 'scheduledRestart', 'providerSessionOpen', 'sottoToolsWithheld', 'sottoToolsGiven', 'titledFromFirstMessage', 'prototypeReady', 'failureId', 'failureReason', 'failureSince', 'lastUserMessageId', 'usage', 'resumeCompactionDismissed', 'lastTurn', 'historyStatus', 'historyError', 'historySaveNotice', 'requestNotice', 'historyEpoch', 'hostLabel', 'remoteHost', 'clientConnected', 'clientReconnecting'] as const
const PHONE_OMITTED_WORKTREE_KEYS = ['path', 'repositoryRoot', 'baseCommit', 'error', 'dirty', 'projectRelativePath', 'baseBranch', 'startFromOrigin', 'originBase', 'existingWorktreePath', 'reused', 'temporaryBranch', 'sentBranch', 'reclaimedAt', 'detachedCommit', 'checkoutBranch', 'incomingRef', 'madeFrom', 'check'] as const

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false
  return true
}
function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left === right) return true
  if (left.size !== right.size) return false
  for (const item of left) if (!right.has(item)) return false
  return true
}
function hasAnyKey(value: object, keys: readonly string[]): boolean {
  for (let index = 0; index < keys.length; index++) if (keys[index]! in value) return true
  return false
}
function omitKeys<T extends object>(value: T, keys: readonly string[]): T {
  const copy = { ...value } as Record<string, unknown>
  for (let index = 0; index < keys.length; index++) delete copy[keys[index]!]
  return copy as T
}
function activitySummaryMap(activities: readonly AgentActivity[] | undefined): Map<string, string> {
  const map = new Map<string, string>()
  if (!activities) return map
  for (let index = 0; index < activities.length; index++) {
    const record = activities[index]!
    map.set(record.id, JSON.stringify(record))
  }
  return map
}
/**
 * Whether two plain values serialize to identical JSON (ignoring `undefined`-valued object properties, and treating
 * `undefined` array slots as `null`, matching `JSON.stringify`). Identity answers first at every level.
 */
function sameJsonData(previous: unknown, next: unknown, depth = 0): boolean {
  if (previous === next) return true
  if (typeof previous !== 'object' || typeof next !== 'object' || previous === null || next === null) return false
  if (depth > 64) return samePlainData(previous, next)
  if (Array.isArray(previous)) {
    if (!Array.isArray(next) || previous.length !== next.length) return false
    for (let index = 0; index < previous.length; index++) {
      const left: unknown = previous[index] === undefined ? null : previous[index]
      const right: unknown = next[index] === undefined ? null : next[index]
      if (left !== right && !sameJsonData(left, right, depth + 1)) return false
    }
    return true
  }
  if (Array.isArray(next)) return false
  const left = previous as Record<string, unknown>, right = next as Record<string, unknown>
  let keys = 0
  for (const key in right) {
    const after = right[key]
    if (after === undefined) continue
    keys++
    const before = left[key]
    if (before === undefined || (before !== after && !sameJsonData(before, after, depth + 1))) return false
  }
  for (const key in left) if (left[key] !== undefined) keys--
  return keys === 0
}
/** Compares two Watcher phone pages structurally for push deduplication, ignoring `observedAt` and optionally `conversation`. */
function sameWatcherPage(previous: WatcherPhoneState, next: WatcherPhoneState, ignoreConversation = false): boolean {
  if (previous === next) return true
  const left = previous as unknown as Record<string, unknown>, right = next as unknown as Record<string, unknown>
  let keys = 0
  for (const key in right) {
    if (key === 'observedAt' || (ignoreConversation && key === 'conversation')) continue
    const after = right[key]
    if (after === undefined) continue
    keys++
    const before = left[key]
    if (before === undefined || (before !== after && !sameJsonData(before, after))) return false
  }
  for (const key in left) {
    if (key === 'observedAt' || (ignoreConversation && key === 'conversation')) continue
    if (left[key] !== undefined) keys--
  }
  return keys === 0
}
/** Compares two wire shells for push deduplication without JSON.stringify or SHA-1, ignoring Watcher's `observedAt` and optionally `conversation`. */
function sameShellForPush(previous: HostWireShell, next: HostWireShell, ignoreConversation = false): boolean {
  if (previous === next) return true
  const left = previous as unknown as Record<string, unknown>, right = next as unknown as Record<string, unknown>
  let keys = 0
  for (const key in right) {
    const after = right[key]
    if (after === undefined) continue
    keys++
    const before = left[key]
    if (before === undefined) return false
    if (key === 'watcher') {
      if (before !== after && !sameWatcherPage(before as WatcherPhoneState, after as WatcherPhoneState, ignoreConversation)) return false
      continue
    }
    if (before !== after && !sameJsonData(before, after)) return false
  }
  for (const key in left) if (left[key] !== undefined) keys--
  return keys === 0
}
/** A shell ready to write to one peer, and the catalog revision it carries whole, if any, to record once it is written. */
interface WireShell { state: HostWireShell; carries: number | null }
export interface SocketServerOptions {
  /** SSH-recorded desktops, required even on the administrative listener for machine origin. */
  watcherDesktops?: TailnetAdmission['desktops']
  /**
   * This computer's 3D models as a phone reads them (`plugin-meshy-phone`; the Meshy plan's ticket 7): the desktop's own
   * on its phone listener, and a headless host's on its. Without them the listener offers phones no 3D models.
   */
  phoneModels?: HostModelViews
  service: HostService; pairing: PairedClients; port?: number; origins?: readonly string[]
  mayAnswer?: (client: ClientIdentity) => boolean
  setAnswers?: (clientId: string, allowed: boolean) => void
  /**
   * The command receipts this listener answers retries from. A headless host's two listeners share one, so a command
   * retried after a move between them is not run twice (ADR-0053). Without one the listener keeps its own.
   */
  receipts?: CommandReceipts
  /**
   * The confirmation receipts this listener gives and takes for merges, closes and auto-merges (#1691). A headless host's
   * two listeners share one, as they share command receipts. Without one the listener keeps its own.
   */
  pullRequestConfirmations?: PullRequestConfirmations
  /**
   * The key this listener's observed threads are kept under in the host service. Two listeners over one service each
   * need their own, or one's observations would replace the other's.
   */
  observationKey?: string
  /** Notes what each phone is sent (`phone-send-diagnostics.jsonl`, #2755); set only while its diagnostics switch is on. */
  phoneSends?: PhoneSends | undefined
  /** Notes why each WebSocket closed (`socket-disconnect-diagnostics.jsonl`), privacy-safe stable reason codes only. */
  onDisconnect?: ((event: SocketDisconnectEvent) => void) | undefined
  /**
   * Set on a listener whose pairing store sits beside the phones' over one service, as the local apps' does (ADR-0180).
   * Whether a client it never paired may still give Watcher instructions is then left to the listener that paired it.
   */
  ownClientsOnly?: true
  /**
   * Who a headless host's tailnet listener admits (ADR-0053). Absent, every client counts as a desktop and is always
   * admitted: the listener with the administrative routes is reached only on the host machine and through SSH, and the
   * desktop's own phone listener offers no desktop-only feature and stops whenever phone access is off.
   */
  tailnet?: TailnetAdmission
  /** A phone-only listener reached through the relay's port, with no local HTTP listener. */
  connect?: { port: number; phonesAdmitted(): boolean }
  /**
   * A phone that offers `permessage-deflate` is answered and sent compressed messages as a desktop is (ADR-0025, November
   * 10 amendment). Every phone listener turns it on (`PhoneAccess`), the desktop's and a headless host's tailnet listener,
   * unless its host was started with `SOTTO_HOST_COMPRESS_PHONES=0`. Off when left out, as on the local apps listener,
   * where loopback gains nothing from it.
   */
  compressPhones?: boolean
  /** The host's tailnet address and who started it, read for each health and hello answer. */
  about?: () => HostAbout
  /** The host's phone access in its row's words, read for each hello to a desktop. */
  phoneAccess?: () => HostPhoneAccessSummary | undefined
  /** Told once a client was revoked here, by the administrative route or by itself, after its sockets close. */
  onRevoked?: (clientId: string) => void
  /** Tests stand in for a host of another Sotto version; the host advertises its own. */
  sottoVersion?: string
  /** Tests set the monotonic clock a phone's Watcher window is timed on (`WATCHER_WRITING_WINDOW_MS`), to tell held from sent. */
  watcherWritingClock?: () => number
  /**
   * False turns the administrative routes off. The desktop administers its phone listener in-process, so
   * it has no admin token to keep; only the headless host, whose own command line uses them, needs them.
   */
  admin?: boolean
  /** The computer's name as paired phones show it, read on each health request (ADR-0033). Health omits it when absent. */
  name?: () => string | undefined
  /** Told once a pairing code is redeemed, so a desktop showing the code can close it and list the new client. */
  onPaired?: (clientId: string) => void
  /** Told when a paired client's socket opens or closes, or a client unpairs itself. */
  onPeersChanged?: () => void
  /**
   * A headless host's providers' own sign-ins, run here for the paired client that asks (ADR-0037). Absent on the
   * desktop's phone listener, which then neither lists `provider-sign-in` nor answers its requests.
   */
  signIns?: Pick<ProviderSignIns, 'start' | 'read' | 'code' | 'cancel'> & Partial<Pick<ProviderSignIns, 'signOutHermes'>>
  /**
   * A headless host's own OpenCode sign-ins to model sources (#1107), run here for the desktop that asks. Present only where
   * the host's OpenCode runs; without it the listener neither lists `opencode-sign-in` nor answers its request.
   */
  /**
   * Sotto's browser for the host's own threads (ADR-0198), present only while the host's Owl answers turn it on: listed as
   * `browser` to desktops, which list, open, drive, share and watch its pages.
   */
  browser?: Pick<HostBrowserTools, 'service' | 'subscribe'>
  opencodeSignIn?: Pick<OpenCodeSignIn, 'sources' | 'signInWithKey' | 'startBrowserSignIn' | 'useExternalSignIn' | 'wait' | 'finish' | 'pageAddress' | 'cancel' | 'signOut' | 'mayUse'>
  /**
   * The headless host updates its clients for a paired client that asks (`queue-client-updates`, #480). Absent on the
   * desktop's phone listener, which then neither lists `client-updates` nor takes the command.
   */
  clientUpdates?: boolean
  /**
   * The headless host's own phone access (ADR-0050), read and changed on the administrative routes by the desktop that
   * reaches this host over SSH. Absent on the desktop's phone listener, whose administrative routes are off anyway.
   */
  phones?: HostPhonesAdministration
  /**
   * The provider sessions the headless host's adapters hold and the rules keeping each (#2398), read on the administrative
   * route `held-sessions` by the host machine's own measuring script. Absent on the desktop's phone listener.
   */
  heldSessions?: () => readonly HostHeldSession[]
  /**
   * The headless host updating itself for a desktop that asks (ADR-0088). Offered on either listener, to a client in
   * `watcherDesktops` whose `remote-answer` policy lets it answer, and only when the host can update itself at all.
   */
  hostUpdate?: Pick<HostSelfUpdate, 'run' | 'delivered'>
  /**
   * The Owl feature `thread-delegation` is on where this listener runs (ADR-0072, ADR-0081). Off or absent, no client is
   * sent a thread's `delegatedBy`: a thread delegated while the feature was on keeps the link in its record, and a stable
   * phone would otherwise hide it under the thread that delegated to it.
   */
  delegation?: boolean
  /**
   * Branch moves with a desktop (`branch-moves`, ADR-0105 decision 8), present only where the host's Owl answer turns on
   * `cross-machine-work`. Offered on either listener, to a client the launch script recorded as a desktop, and to no other.
   */
  branchMoves?: Pick<HostBranchMoves, 'handle'>
  /**
   * Threads moved here from another machine (`thread-move`, #1178), present only where the host's Owl answer turns on
   * `cross-machine-work`. Offered on either listener, to a client the launch script recorded as a desktop, and to no other.
   */
  threadMoves?: Pick<HostThreadMoves, 'handle' | 'holdsSources'>
  /**
   * The desktop relay (`delegation-relay`, #1316), present only where the host runs delegation for its own threads and its
   * Owl answer turns on Work across machines. Offered on either listener, to a client the launch script recorded as a
   * desktop, and to no other: such a desktop relays a thread here's delegations to other machines once its hello accepts it.
   */
  delegationRelay?: Pick<HostDelegationRelay, 'desktopConnected' | 'desktopGone' | 'answered' | 'news' | 'named'>
  /** A thread here reaches the desktop's Watcher (`watcher-tell`), present where the host runs threads for a Watcher elsewhere. */
  tellWatcher?: Pick<HostTellWatcherRelay, 'desktopConnected' | 'desktopGone' | 'answered'>
  /**
   * Delegations a desktop asks this host for, for a thread on another machine (`delegation-remote`, #1316 part 2), present
   * only where the host runs delegation for its own threads and its Owl answer turns on Work across machines. Offered on
   * either listener, to a client the launch script recorded as a desktop, and to no other.
   */
  delegationRemote?: Pick<HostRemoteCallers, 'desktopConnected' | 'desktopGone' | 'answer' | 'hold'>
  /** Cross-machine parent-to-parent coordination relay (`thread-coordination-relay`, ADR-0216 Slice 3; Owl only, recorded desktops only). */
  coordinationRelay?: Pick<HostCoordinationRelay, 'desktopConnected' | 'desktopGone' | 'answered' | 'handleRemoteAsk' | 'receiveRelayNews'>
}
/**
 * Which paired clients a tailnet listener admits, and as what. `desktops` is read again before a session and a hello,
 * and answered from the last read in between; a client not in it is a phone, offered no desktop-only feature. While
 * `phonesAdmitted` says no, the listener redeems no pairing code, opens no session, hello or socket for a phone, and
 * closes a phone's socket within a second.
 */
export interface TailnetAdmission {
  readonly desktops: { refresh(): Promise<unknown>; has(clientId: string): boolean }
  readonly phonesAdmitted: () => boolean
}
/** What the administrative phone routes answer: the state after the command, and Tailscale's page or a refusal when it gave one. */
export interface HostPhonesAnswer {
  readonly state: PhonesState
  readonly connectLink?: DesktopConnectLink | null
  readonly url?: string | undefined
  readonly error?: string | undefined
}
/**
 * What the administrative tailnet route answers (ADR-0053): the host's `tailnetConnections` setting after the request,
 * its phone access state, whose checks and address say how Serve came out, and the sentence it refused a change with.
 */
export interface HostTailnetAnswer { readonly enabled: boolean; readonly state: PhonesState; readonly error?: string | undefined }
export interface HostPhonesAdministration {
  get(): PhonesState
  command(command: HostAdminPhonesCommand): Promise<HostPhonesAnswer>
  /** Reads `tailnetConnections`, or sets it and waits for Serve to follow. */
  tailnet(request: { readonly enabled?: boolean | undefined }): Promise<HostTailnetAnswer>
}
/** An internal native attempt ID, isolated from other paired clients and local provider attempts. */
const answerDecisionId = (clientId: string, commandId: string): string =>
  'socket-answer:' + createHash('sha256').update(JSON.stringify([clientId, commandId])).digest('hex')
/**
 * A peer sending more than this many messages in a second is closed, except for event pages, which are
 * paced instead: a page past its own budget waits for the next second. A client reading a long log one
 * page after another is doing what the protocol asks, and closing it would only have it start again.
 */
const MESSAGES_PER_SECOND = 100
const EVENT_PAGES_PER_SECOND = 100
/** Characters an event page's request may take and still be paced rather than counted: far above any valid one. */
const EVENT_PAGE_REQUEST_MAX = 32 * 1024
/**
 * How long a phone's shell whose only news is Watcher's conversation waits after the last shell to that phone. Watcher
 * writing its reply changes its page with every word, and its page rides on every shell a phone with Watcher is pushed,
 * so without this a phone was pushed its whole shell with every publish while Watcher wrote, about twenty a second
 * (October 28, 2026). A phone shows Watcher's words four times a second instead; anything else still goes at once.
 */
/** How long one read of what was said answers the same search again: a phone's `thread-words` and `settled-threads` together. */
const THREAD_WORDS_REUSE_MS = 3_000
const WATCHER_WRITING_WINDOW_MS = 250
/**
 * HTTP requests a minute, per endpoint class, so no caller can spend another's budget. Health is not
 * counted: refusing it costs as much as answering it, and the launch script polls it while a host starts.
 * Failed pairing redemptions have a small bucket per caller, checked before redemption. The administrative path, and sessions and revocations per paired
 * client, are counted only after their token is checked, so a loop on a bad token spends nobody's budget. A question's
 * pages share one bucket: a page loads many files, and a token nobody holds opens nothing.
 */
const HTTP_BUDGETS = { pair: 10, admin: 120, client: 120, page: PAGE_REQUESTS_PER_MINUTE } as const
/** Selecting and observing only move this client's own view; repeating one is harmless, so they keep no receipt. */
const UNRECEIPTED = new Set<string>(['select-thread', 'select-project', 'observe-threads'])
/** Only this listener owns sockets; clients never get a provider handle or a claimed identity. */
export async function startSocketServer(options: SocketServerOptions) {
  const { service, pairing } = options
  const sottoVersion = options.sottoVersion ?? packageVersion
  const hostId = service.shell().hostId
  if (!hostId) throw new Error('The host must have an identity before listening.')
  // Listener capabilities are fixed at startup; per-client grants are checked below and again at dispatch.
  const desktopListener = options.admin !== false || options.tailnet !== undefined
  const desktopRecords = options.watcherDesktops !== undefined && desktopListener
  const watcherReads = service.supportsWatcherReads === true && options.watcherDesktops !== undefined
  const watcherChecks = service.supportsWatcherCheckQueue === true && service.supportsWatcherControl === true && options.watcherDesktops !== undefined
  const threadMoves = options.threadMoves !== undefined && options.branchMoves !== undefined && options.watcherDesktops !== undefined
  const delegation = service.supportsHostDelegation === true && desktopRecords
  const usageReads = service.supportsUsage === true && service.usageRead !== undefined
  const features = HOST_FEATURES.filter(feature => (feature !== 'thread-snooze' || service.supportsThreadSnooze === true)
    && (feature !== 'owlets' || service.supportsOwlets === true)
    && (feature !== 'provider-sign-in' || options.signIns !== undefined)
    && (feature !== 'opencode-sign-in' || options.opencodeSignIn !== undefined)
    && (!feature.startsWith('watcher-phone') || service.watcherPhone !== undefined && options.admin === false && options.watcherDesktops === undefined)
    && (feature !== 'watcher-phone-machines' && feature !== 'watcher-phone-machines-read' || service.watcherPhone?.offersMachines === true)
    // Photos for Watcher need the host to stage them and to answer for them (October 23, 2026).
    && (feature !== 'watcher-phone-photos' || service.stageAttachment !== undefined && service.attachmentPreview !== undefined)
    // Files for Watcher ride on its photos, where the host keeps files at all (ADR-0131, October 28 amendment).
    && (feature !== 'watcher-phone-files' || service.stageAttachment !== undefined && service.attachmentPreview !== undefined && service.supportsFileStaging === true)
    && (feature !== 'every-agent-picture' || service.supportsEveryAgentPicture === true && service.desktopDefaults !== undefined && desktopRecords)
    && (feature !== 'thread-media' || service.supportsThreadMedia === true && service.threadMedia !== undefined)
    && (feature !== 'browser' || options.browser !== undefined)
    && (feature !== 'thread-media-video' || service.supportsThreadMedia === true && service.threadMediaPart !== undefined)
    // A copy at a longest edge needs a maker: the desktop's image tools, or a headless host's picture worker (ADR-0203).
    && (feature !== 'thread-media-edge' || service.supportsPictureEdges === true)
    && (feature !== 'watcher-control' || service.supportsWatcherControl === true && options.watcherDesktops !== undefined)
    && (feature !== 'watcher-reads' || watcherReads)
    // A projection's progress alone goes where the projection does (ADR-0073, November 10, 2026 amendment).
    && (feature !== 'watcher-progress' || watcherReads)
    && (feature !== 'watcher-standing-watch' || service.supportsWatcherStandingWatch === true && options.watcherDesktops !== undefined)
    && (feature !== 'watcher-work-settled' || watcherReads)
    && (feature !== 'watcher-outcomes' || watcherReads)
    // A new Watcher takes over the requests an older one of the same desktop made here (#1735).
    && (feature !== 'watcher-new-owner' || watcherReads)
    && (feature !== 'watcher-muse' || watcherReads)
    && (feature !== 'watcher-cursor' || watcherReads)
    && (feature !== 'watcher-antigravity' || watcherReads)
    // A host keeps its own check queue (#1312) only where its Owl answer turns on Work across machines.
    && (feature !== 'watcher-check-queue' || watcherChecks)
    // Watcher's stop_thread takes a check out of that queue (#1637), so it goes with the queue.
    && (feature !== 'watcher-check-stop' || watcherChecks)
    && (feature !== 'answer-check' || service.checkRequestAnswer !== undefined)
    && (feature !== 'next-prompts' || service.supportsNextPrompts === true)
    && (feature !== 'atomic-send' || service.supportsAtomicSend === true)
    && (feature !== 'draft-revisions' || service.supportsDraftRevisions === true)
    && (feature !== 'client-updates' || options.clientUpdates === true)
    // Offered with client updates: the coordinator's check keeps what an update already run said (ADR-0077).
    && (feature !== 'client-update-outcomes' || options.clientUpdates === true)
    && (feature !== 'client-update-not-listed' || options.clientUpdates === true)
    && (feature !== 'usage-dashboard' || (usageReads && service.usageRefresh !== undefined && service.usageClear !== undefined))
    // Usage's place and window filters (ADR-0083) arrived with history import: an older host's strict query refuses them.
    && (feature !== 'usage-history' || (usageReads))
    && (feature !== 'usage-muse-opencode' || (usageReads))
    && (feature !== 'usage-antigravity' || (usageReads))
    && (feature !== 'usage-antigravity-no-limits' || (usageReads))
    && (feature !== 'usage-background-refresh' || (service.supportsUsage === true && service.usageRefresh !== undefined))
    && (feature !== 'pull-request-babysit' || service.supportsBabysitting === true)
    // A confirmation receipt is bound to the pull request as the host read it for the client, so only a host that reads them gives one (#1691).
    && (feature !== 'pull-request-confirmation' || service.gitPullRequest !== undefined)
    // Host facts are for a desktop placing work (#1031): a headless host offers them on both listeners, to desktops only,
    // and the desktop's own phone listener, which serves no desktop, never does.
    && (feature !== 'host-facts' || service.supportsHostFacts === true && service.hostFacts !== undefined && desktopListener)
    && (feature !== 'worker-swarms' || service.supportsWorkerSwarms === true && service.supportsHostFacts === true && desktopRecords)
    // Project origins are for a desktop placing work (#1032), as host facts are, and only where the host's Owl answer
    // turns on Work across machines.
    && (feature !== 'project-origins' || service.supportsProjectOrigins === true && service.projectOrigins !== undefined && desktopListener)
    // Setting up a copy for a worker placed here (#1690) is offered exactly where project origins are.
    && (feature !== 'project-setup' || service.supportsProjectSetup === true && service.setUpProject !== undefined && desktopListener)
    // A host that runs delegation for its own threads (#1310) takes desktop defaults from recorded desktops on both
    // listeners, only where its Owl answer turns on Work across machines. The desktop's own phone listener never lists it.
    && (feature !== 'host-delegation' || service.supportsHostDelegation === true && service.desktopDefaults !== undefined && desktopRecords)
    // A host that keeps a check queue sends it to a recorded desktop's window (#1312), only where its Owl answer turns on
    // Work across machines; the desktop's own phone listener never lists it.
    && (feature !== 'check-queue-views' || service.supportsCheckQueueViews === true && service.checkQueue !== undefined && desktopRecords)
    // A host that looks for detached runs reports the ones its desktops' threads may own (#2749), to a recorded desktop only.
    && (feature !== 'detached-runs-elsewhere' || service.supportsDetachedRunsElsewhere === true && service.detachedRunsElsewhere !== undefined && desktopRecords)
    // Account copies (ADR-0205) only where the host keeps them, and only on a listener that tells its desktops apart.
    && (feature !== 'plugin-account-copies' || service.supportsPluginAccountCopies === true && desktopRecords)
    // A mail account's copy (ADR-0205, decision 8) only where the host's threads can read one, on the same listeners.
    && (feature !== 'plugin-mail-copies' || service.supportsPluginMailCopies === true && desktopRecords)
    // A Meshy account's copy, with its switch and limit, wherever account copies are kept: this build knows Meshy.
    && (feature !== 'plugin-meshy-copies' || service.supportsPluginAccountCopies === true && desktopRecords)
    // An ElevenLabs account's copy, with its switch and limit, the same way: this build knows ElevenLabs.
    && (feature !== 'plugin-elevenlabs-copies' || service.supportsPluginAccountCopies === true && desktopRecords)
    // Shared spending for those copies (ADR-0205), only alongside them and only where this host counts its own.
    && (feature !== 'plugin-meshy-spending' || service.supportsPluginAccountCopies === true && service.supportsPluginMeshySpending === true && desktopRecords)
    && (feature !== 'plugin-elevenlabs-spending' || service.supportsPluginAccountCopies === true && service.supportsPluginElevenLabsSpending === true && desktopRecords)
    // Its 3D models, shown on a recorded desktop (the Meshy plan's ticket 6, part 2), alongside those copies.
    && (feature !== 'plugin-meshy-models' || service.supportsPluginAccountCopies === true && service.supportsPluginMeshyModels === true && desktopRecords)
    // Its threads' sounds, shown on a recorded desktop (the plugins plan's slice 12, part 4b), alongside its ElevenLabs copies.
    && (feature !== 'plugin-elevenlabs-sounds' || service.supportsPluginAccountCopies === true && service.supportsPluginElevenLabsSounds === true && desktopRecords)
    // Its threads' 3D models, shown on a phone (the Meshy plan's ticket 7), where the listener keeps them.
    && (feature !== 'plugin-meshy-phone' || options.phoneModels !== undefined)
    // Who the host's own gh is signed in as (ADR-0205), where the host runs plugin tools, on the same listeners.
    && (feature !== 'plugin-github-sign-in' || service.supportsPluginGitHubSignIn === true && service.pluginGitHubSignIn !== undefined && desktopRecords)
    // The same host answers a recorded desktop's read of those threads' delegations, for its window (#1310).
    && (feature !== 'delegation-views' || service.supportsDelegationViews === true && service.delegationViews !== undefined && desktopRecords)
    // Parent-to-parent coordination views & cross-machine relay (ADR-0216 Slice 3; Owl only, recorded desktops only).
    && (feature !== 'thread-coordination-views' || service.supportsCoordinationViews === true && service.coordinationViews !== undefined && desktopRecords)
    && (feature !== 'thread-coordination-relay' || options.coordinationRelay !== undefined && service.supportsCoordinationViews === true && desktopRecords)
    // Antigravity native `/swarm` board reads (ADR-0223; Owl only, recorded desktops only).
    && (feature !== 'antigravity-swarm-board' || service.supportsAntigravitySwarmBoard === true && service.antigravitySwarmRead !== undefined && desktopRecords)
    // Continuing agents and forking (#1028) only where the host's Owl answer turns them on.
    && (feature !== 'thread-starts' || service.supportsThreadStarts === true && service.startHandover !== undefined)
    // The message scrubber's prompts above a pane's window (ADR-0109) are for a desktop; the desktop's own phone listener serves none.
    && (feature !== 'thread-prompts' || service.threadPrompts !== undefined && desktopListener)
    // Search threads' read of what was said, for a phone and a desktop alike, where the host keeps a thread store.
    && (feature !== 'thread-words' || service.threadWords !== undefined)
    // A host that keeps which failed threads were seen publishes it and takes Dismiss all (ADR-0092).
    && (feature !== 'failure-seen' || service.supportsFailureSeen === true)
    // The iPhone's pull request sheet (#1281) only where the host's Owl answer turns it on.
    && (feature !== 'pull-request-view' || service.supportsPullRequestView === true)
    // Bringing changes back (#1030) only where the host's Owl answer turns it on.
    && (feature !== 'bring-changes-back' || service.supportsBringBack === true)
    // A host that can update itself offers it on both listeners, to SSH-recorded desktops only (ADR-0088).
    && (feature !== 'host-update' || options.hostUpdate !== undefined && options.watcherDesktops !== undefined)
    // Cut bodies are for a desktop on a slow link (ADR-0025, October 18 amendment); the desktop's own phone listener serves none.
    && (feature !== 'activity-bodies' || options.admin !== false || options.tailnet !== undefined)
    // So is a read held for the observe after it (#1990).
    && (feature !== 'detail-read-held' || options.admin !== false || options.tailnet !== undefined)
    // The iPhone's Agents view (ADR-0103) only where the host's Owl answer turns it on.
    && (feature !== 'agents-view' || service.supportsAgentsView === true)
    // Branch moves (ADR-0105 decision 8) only where the host's Owl answer turns on cross-machine work, for recorded desktops.
    && (feature !== 'branch-moves' || options.branchMoves !== undefined && options.watcherDesktops !== undefined)
    // Moves (#1178) on the same terms as branch moves, whose incoming ref each one starts from.
    && (feature !== 'thread-move' || threadMoves)
    // Calling a move off (#1178 part 4, Keep it here) on the same terms as thread-move.
    && (feature !== 'thread-move-keep' || threadMoves)
    // Its own threads as a move's source (#1178 part 3) on the same terms, where it holds them.
    && (feature !== 'thread-move-source' || options.threadMoves?.holdsSources === true && options.branchMoves !== undefined && options.watcherDesktops !== undefined)
    && (feature !== 'watcher-tell' && feature !== 'watcher-ready' || options.tellWatcher !== undefined)
    // The desktop relay (#1316) only where delegation runs here and the Owl answer turns on cross-machine work, for recorded desktops.
    && (feature !== 'delegation-relay' && feature !== 'delegation-relay-send' || options.delegationRelay !== undefined && delegation)
    // A desktop's delegations here for threads on other machines (#1316 part 2), on the same terms.
    && (feature !== 'delegation-remote' || options.delegationRemote !== undefined && delegation)
    // Starts from a delegating thread's branch, and checks, either way between machines (#1316 part 2), with remote delegation.
    && (feature !== 'delegation-branch-starts' || options.delegationRemote !== undefined && delegation)
    // Deleting settled threads (ADR-0140) only where the host's Owl answer turns clearing on, and only for a desktop: the
    // desktop's own phone listener, which serves no desktop, never offers it, and neither phone app deletes.
    && (feature !== 'thread-file-links' || service.supportsThreadFileLinks === true && service.threadFileLink !== undefined)
    && (feature !== 'thread-linked-files' || service.supportsThreadLinkedFiles === true && service.threadLinkedFile !== undefined)
    && (feature !== 'thread-delete' || service.supportsThreadDelete === true && desktopListener)
    // Attached files (ADR-0131) only where the host's Owl answer turns them on and it keeps attachments at all.
    && (feature !== 'file-staging' || service.supportsFileStaging === true && service.stageAttachment !== undefined)
    // Videos up to 500 MiB, their parts on disk and kept for the client to carry on, go with file staging (ADR-0131, November 9 amendment).
    && (feature !== 'video-staging' || service.supportsFileStaging === true && service.stageAttachmentFile !== undefined && service.videoUploadFolder !== undefined)
    // A sent file's bytes for the iPhone's Quick Look go with file staging (ADR-0131, October 25 amendment).
    && (feature !== 'attachment-files' || service.supportsFileStaging === true && service.attachmentFile !== undefined))
  /**
   * Each paired client's file on its way here, by its client ID, so a client holds one upload at a time however many
   * sockets it opens (ADR-0131). A part may come on any of its sockets; the upload goes when the last of them closes.
   */
  // Each listener keeps its own clients' uploads in the store's one folder; what a stopped host left there goes when the store loads.
  const uploads = new FileUploads<string>({ videoFolder: service.supportsFileStaging === true && service.stageAttachmentFile ? service.videoUploadFolder : undefined })
  /** The paired clients with a sent file's part being read for them, so a client has one such read at a time however many sockets it opens. */
  const fileReads = new Set<string>()
  const connected = (clientId: string): boolean => {
    for (const peer of peers) if (peer.client.clientId === clientId) return true
    return false
  }
  const featureSet = new Set<string>(features)
  /**
   * Whether a client may have its host update itself: one the launch script recorded as a desktop, on either listener, whose
   * `remote-answer` policy lets it answer (ADR-0088). Read afresh each time, so `--deny-answers` takes it away at once.
   */
  const mayUpdate = (peer: Peer, canAnswer?: boolean): boolean => {
    const desktop = options.watcherDesktops?.has(peer.client.clientId) ?? false
    if (!desktop) return false
    return remoteHostUpdateRefusal({ desktop, mayAnswer: canAnswer ?? (options.mayAnswer?.(peer.client) ?? false) }) === null
  }
  /** Single feature-eligibility predicate shared by `offers` and `featuresFor`. */
  const allowsFeature = (peer: Peer, feature: (typeof HOST_FEATURES)[number], watcherDesktop: boolean, mayUpdateAllowed: () => boolean): boolean => {
    if (!peer.desktop && DESKTOP_ONLY_FEATURES.has(feature)) return false
    if (feature.startsWith('watcher-') && !feature.startsWith('watcher-phone') && !watcherDesktop) return false
    if (feature === 'host-update' && !mayUpdateAllowed()) return false
    if (WATCHER_DESKTOP_ONLY_FEATURES.has(feature) && !watcherDesktop) return false
    return true
  }
  const offers = (peer: Peer, feature: (typeof HOST_FEATURES)[number], canAnswer?: boolean): boolean => {
    if (!featureSet.has(feature)) return false
    const watcherDesktop = options.watcherDesktops?.has(peer.client.clientId) === true
    return allowsFeature(peer, feature, watcherDesktop, () => mayUpdate(peer, canAnswer))
  }
  /** What this listener offers a client: every feature to a desktop, and to a phone all but the desktop-only ones (ADR-0053). */
  const featuresFor = (peer: Peer, canAnswer?: boolean): string[] => {
    const watcherDesktop = options.watcherDesktops?.has(peer.client.clientId) === true
    let updateAllowed: boolean | undefined
    const mayUpdateOnce = (): boolean => updateAllowed ??= mayUpdate(peer, canAnswer)
    const out: string[] = []
    for (let index = 0; index < features.length; index++) {
      const feature = features[index]!
      if (allowsFeature(peer, feature, watcherDesktop, mayUpdateOnce)) out.push(feature)
    }
    return out
  }
  const watcherScopes = new WeakMap<Peer, WatcherHostRead>()
  const watcherRevisions = new WeakMap<Peer, string>()
  const watcherWritten = new WeakMap<Peer, WatcherWritten>()
  /**
   * The digest of each list a Watcher projection carries, by the list. `WatcherService` makes a projection's requests,
   * operations and standing watches afresh whenever its record changes and never edits them, so a list it hands out
   * again is the same list, digested once however many pushes and answers carry it. A desktop that does not know every
   * provider is sent a projection scoped for it (`watcherFor`), whose lists are made afresh each time, so a digest is kept
   * by the service's own list and by what that peer may not be sent: scoping the same list the same way gives the same
   * rows. Without that, every progress push to such a desktop serialized and hashed the whole record again.
   */
  const watcherListDigests = new WeakMap<object, Map<string, string>>()
  const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
  /**
   * Everything a Watcher projection holds but its progress, revision and time, as one digest: two projections with the
   * same one differ only in how far their watched threads have got, so the later can go as a progress push.
   */
  const watcherRecordOf = (projection: WatcherHostProjection, source: WatcherHostProjection = projection, scoped = ''): string => sha256(JSON.stringify(Object.entries(projection)
    .filter(([name]) => name !== 'progress' && name !== 'revision' && name !== 'observedAt').sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([name, value]) => {
      if (!Array.isArray(value)) return [name, value]
      const own = (source as unknown as Record<string, unknown>)[name]
      const list: object = Array.isArray(own) ? own : value
      let digests = watcherListDigests.get(list)
      if (!digests) watcherListDigests.set(list, digests = new Map())
      let digest = digests.get(scoped)
      if (digest === undefined) digests.set(scoped, digest = sha256(JSON.stringify(value)))
      return [name, digest]
    })))
  /** What a peer may not be sent, as the key its scoped lists' digests are kept under. */
  const watcherScoped = (peer: Peer): string => peer.unknownKey
  /** Remembers the projection a desktop that accepted `watcher-progress` was just written, pushed or in an answer. */
  const wroteWatcher = (peer: Peer, projection: WatcherHostProjection, record: string): void => {
    watcherRevisions.set(peer, projection.revision)
    watcherWritten.set(peer, { revision: projection.revision, record, progress: projection.progress ?? [] })
  }
  const { tailnet, connect } = options
  const isDesktop = (clientId: string): boolean => !connect && (!tailnet || tailnet.desktops.has(clientId))
  /** A client the listener serves now: any desktop, and a phone only while phones are admitted. */
  const admits = (clientId: string): boolean => isDesktop(clientId) || ((connect ?? tailnet)?.phonesAdmitted() ?? true)
  /**
   * Whether a client that offers `permessage-deflate` is sent compressed messages: a desktop, on a listener that tells
   * desktops apart or is reached only through SSH (ADR-0025, October 18 amendment); and any client, a phone among them, on
   * a listener with `compressPhones` on (the November 10 amendment). Without it a phone is not, and a listener that serves
   * no desktop (no administrative routes and no `tailnet`) compresses nothing.
   */
  const compresses = (clientId: string): boolean => options.compressPhones === true || (options.admin !== false || tailnet !== undefined) && isDesktop(clientId)
  const phonesOffMessage = (): string => phonesOff(options.name?.())
  const { signIns } = options
  /** A sign-in's own refusal keeps its sentence; anything else is the host's failure to run it. */
  const signingIn = async <T>(peer: Peer, op: HostRequest['op'], run: () => T | Promise<T>): Promise<T> => {
    if (!signIns || !offers(peer, 'provider-sign-in') || !(REMOTE_SIGN_IN_OPERATIONS as readonly string[]).includes(op)) throw new Refusal('invalid_request')
    try { return await run() } catch (error) { throw error instanceof ProviderSignInRefusal ? new Refusal('unavailable', error.message) : new Refusal('unavailable') }
  }
  /**
   * The host's own OpenCode signed in to a model source for the desktop that asks (#1107). Only the client that started a
   * browser sign-in reads it, finishes it, asks for its page or cancels it. The sign-in itself keeps who that is, for as long
   * as it waits, so the host's other listener knows it too (#1143). Whatever OpenCode's sign-in refuses is its own answer;
   * anything else is the host's failure to run it. A key is passed on and never kept, logged or sent back.
   */
  const opencodeCall = async (peer: Peer, op: HostRequest['op'], call: OpenCodeHostCall): Promise<unknown> => {
    const signIn = options.opencodeSignIn
    if (!signIn || !offers(peer, 'opencode-sign-in') || !(REMOTE_OPENCODE_SIGN_IN_OPERATIONS as readonly string[]).includes(op)) throw new Refusal('invalid_request')
    if ((call.action === 'wait' || call.action === 'finish' || call.action === 'page' || call.action === 'cancel')
      && !signIn.mayUse(call.request.attemptId, peer.client.clientId)) throw new Refusal('forbidden')
    try {
      switch (call.action) {
        case 'sources': return await signIn.sources()
        case 'key': return await signIn.signInWithKey(call.request)
        case 'external': return await signIn.useExternalSignIn(call.request)
        case 'sign-out': return await signIn.signOut(call.request)
        case 'browser': return await signIn.startBrowserSignIn(call.request, peer.client.clientId)
        case 'wait': return await signIn.wait(call.request)
        case 'finish': return await signIn.finish(call.request)
        case 'page': return await signIn.pageAddress(call.request)
        case 'cancel': return await signIn.cancel(call.request)
      }
    } catch { throw new Refusal('unavailable') }
  }
  const adminToken = randomBytes(32).toString('base64url')
  const peers = new Set<Peer>(), operations = new Set<Promise<unknown>>()
  const receipts = options.receipts ?? new CommandReceipts()
  const confirmations = options.pullRequestConfirmations ?? new PullRequestConfirmations()
  const observationKey = options.observationKey ?? 'socket-observations'
  let closing = false
  const httpBudgets = new HttpBudgets()
  /** Counts one request against a bucket, dropping buckets whose minute has passed, and refuses past its limit. */
  const spend = (bucket: string, limit: number): (() => void) => {
    const refund = httpBudgets.spend(bucket, limit)
    if (!refund) throw new Refusal('busy')
    return refund
  }
  const identity = (clientId: string): ClientIdentity => ({ clientId, user: pairing.list().find(client => client.clientId === clientId)?.name ?? 'Paired client', transport: 'socket' })
  const isPhonePeer = (peer: Peer): boolean => !peer.desktop || options.admin === false && options.watcherDesktops === undefined
  /** A thread of a provider this peer does not know (#1107), as the host holds it now, read without copying any state. */
  const unknownProviderThread = (peer: Peer, threadId: string): boolean => {
    if (!peer.unknownProviders.size) return false
    const provider = service.threadProvider?.(threadId)
    return provider !== undefined && peer.unknownProviders.has(provider)
  }
  /** A thread a phone is not shown: Watcher's own, and the ones Watcher's phone exclusions name. */
  // A phone whose hello did not accept `owlets` is shown no owlet (ADR-0213): it has no Owlets tab to show them on, and its
  // Threads list would show them as ordinary threads. The host keeps which threads are owlets, so no update reads every
  // thread for them, and a host with none leaves the shell as it is.
  const NO_OWLETS: ReadonlySet<string> = new Set()
  const owletIds = (): ReadonlySet<string> => service.owletThreadIds?.() ?? NO_OWLETS
  const phoneShellsWithoutOwlets = new WeakMap<AgentState, AgentState>()
  const withoutOwletsForPhone = (state: AgentState): AgentState => {
    if (owletIds().size === 0) return state
    let shown = phoneShellsWithoutOwlets.get(state)
    if (!shown) phoneShellsWithoutOwlets.set(state, shown = withoutOwlets(state))
    return shown
  }
  const hiddenFromPhone = (peer: Peer, threadId: string): boolean => isPhonePeer(peer) && (service.watcherPhoneExclusions?.().threadIds.includes(threadId) || ['watcher', 'watcher-history'].includes(service.threadKind?.(threadId) ?? service.shell().host.threads.find(row => row.id === threadId)?.kind ?? '') || peer.owlets !== true && owletIds().has(threadId))
  const hiddenThread = (peer: Peer, threadId: string): boolean => unknownProviderThread(peer, threadId) || hiddenFromPhone(peer, threadId)
  /**
   * `hiddenThread` for many threads at once, as a search names them: Watcher's phone exclusions read once, and each
   * thread's kind asked of the host without a walk of its list, so a page of matches costs the same however long the list.
   */
  const visibleTo = (peer: Peer): ((match: { readonly threadId: string }) => boolean) => {
    const phone = isPhonePeer(peer)
    const excluded = phone ? new Set(service.watcherPhoneExclusions?.().threadIds ?? []) : undefined
    return ({ threadId }) => {
      if (unknownProviderThread(peer, threadId)) return false
      if (!phone) return true
      if (excluded!.has(threadId)) return false
      if (peer.owlets !== true && owletIds().has(threadId)) return false
      const kind = service.threadKind?.(threadId)
      // A thread whose kind the host cannot say alone is read as `hiddenThread` reads it.
      return kind === undefined ? !hiddenFromPhone(peer, threadId) : kind !== 'watcher' && kind !== 'watcher-history'
    }
  }
  /** A project of a provider this peer does not know, by its provider as the host holds it (its scoped ID is read as well). */
  const unknownProviderProject = (peer: Peer, projectId: string): boolean => {
    const provider = service.projectProvider?.(projectId)
    return provider !== undefined && peer.unknownProviders.has(provider)
  }
  /** What this peer may not be sent (#1107): the providers it does not know, and their threads and projects as the host holds them. */
  const scopeOf = (peer: Peer): ProviderScope => ({ providers: peer.unknownProviders, thread: id => unknownProviderThread(peer, id), project: id => unknownProviderProject(peer, id) })
  /** A Watcher answer, projection, or phone state as this peer may be sent it: without a row of a provider it does not know. */
  const watcherFor = <T>(peer: Peer, value: T): T => {
    const scoped = peer.unknownProviders.size ? readWithoutProviders(value, scopeOf(peer)) : value
    if (offers(peer, 'worker-swarms') || scoped === null || typeof scoped !== 'object'
      || !('swarm' in scoped || 'queue' in scoped || 'action' in scoped && 'effectiveChoices' in scoped)) return scoped
    const result = { ...scoped } as Record<string, unknown>
    delete result.swarm; delete result.queue
    if ('action' in result) delete result.effectiveChoices
    return result as T
  }
  /** Watcher's phone page with the machines line, for a phone that accepted `watcher-phone-machines` (#1032). */
  const withMachines = <T extends object>(peer: Peer, page: T): T => peer.watcherPhoneMachines && service.watcherPhone ? { ...page, machines: service.watcherPhone.machines() } : page
  /** A phone answer carrying a page, with the machines line on its page for a phone that accepted it. */
  const answerWithMachines = <T>(peer: Peer, answer: T): T => answer !== null && typeof answer === 'object' && 'state' in answer && answer.state !== null && typeof answer.state === 'object'
    ? { ...answer, state: withMachines(peer, answer.state) } : answer
  /**
   * A Watcher request that names a thread, project or model of a provider this peer does not know is refused before the host
   * reads or acts on it, as one for a thread it was never sent is (#1107).
   */
  const refuseHiddenWatcherInput = (peer: Peer, input: unknown): void => {
    if (peer.unknownProviders.size && input !== null && typeof input === 'object' && namesHidden(input as Record<string, unknown>, scopeOf(peer))) throw new Refusal('forbidden')
  }
  /**
   * A shell without the providers a peer does not know (#1107): made once per read and set of providers, however many
   * such peers are sent it, and the read itself for a peer that knows them all or a shell that names none of them.
   */
  const scrubbed = new WeakMap<AgentState, Map<string, AgentState>>()
  const withoutUnknown = (state: AgentState, unknown: HeldProviders): AgentState => {
    if (!unknown.size) return state
    const key = [...unknown].sort().join(',')
    let byKey = scrubbed.get(state)
    if (!byKey) scrubbed.set(state, byKey = new Map())
    let made = byKey.get(key)
    if (!made) byKey.set(key, made = stateWithoutProviders(state, unknown))
    return made
  }
  /**
   * A shell without delegation links while `thread-delegation` is off: made once per read however many peers are sent it,
   * and the read itself when the feature is on or no thread names one.
   */
  const undelegated = new WeakMap<AgentState, AgentState>()
  const withoutDelegation = (state: AgentState): AgentState => {
    if (options.delegation === true) return state
    let made = undelegated.get(state)
    if (!made) undelegated.set(state, made = stateWithoutDelegation(state))
    return made
  }
  /**
   * A shell's thread rows, providers and host as a phone reads them (October 26 and November 20, 2026). Every phone
   * leaves out streaming summary words and activity count; a phone that said so itself (`saidPhone`, by accepting
   * `activity-summaries`) also leaves out desktop-only optional fields on threads (including `usage`), worktrees,
   * providers and host that neither iOS nor Android decodes. A desktop whose record the listener lost keeps them.
   * Per-thread and per-shell WeakMaps preserve object identity for unchanged threads across 20 Hz streaming publishes
   * and keep `host.models` by reference so `ModelCatalogRevisions` stays O(1).
   */
  const phoneThreads = { saidPhone: new WeakMap<AgentThread, AgentThread>(), unsaid: new WeakMap<AgentThread, AgentThread>() }
  const forPhoneThread = (thread: AgentThread, saidPhone: boolean): AgentThread => {
    const cache = saidPhone ? phoneThreads.saidPhone : phoneThreads.unsaid
    const cached = cache.get(thread)
    if (cached) return cached
    let summary = thread.summary
    let changed = false
    if (summary && ('lastUser' in summary || 'lastAssistant' in summary || 'activityCount' in summary)) {
      const kept: Partial<AgentThreadSummary> = { ...summary }
      delete kept.lastUser; delete kept.lastAssistant; delete kept.activityCount
      summary = kept as AgentThreadSummary
      changed = true
    }
    let worktree: AgentWorktree | undefined = thread.worktree
    if (saidPhone && worktree && hasAnyKey(worktree, PHONE_OMITTED_WORKTREE_KEYS)) {
      worktree = omitKeys(worktree, PHONE_OMITTED_WORKTREE_KEYS)
      changed = true
    }
    const stripThread = saidPhone && hasAnyKey(thread, PHONE_OMITTED_THREAD_KEYS)
    let made: AgentThread
    if (stripThread || changed) {
      made = stripThread ? omitKeys(thread, PHONE_OMITTED_THREAD_KEYS) : { ...thread }
      if (summary !== thread.summary) made = { ...made, summary }
      if (worktree !== thread.worktree) made = { ...made, worktree }
    } else {
      made = thread
    }
    cache.set(thread, made)
    return made
  }
  const watchedThreadMarks = new WeakMap<AgentThread, { watched: AgentThread; unwatched: AgentThread }>()
  const markWatched = (thread: AgentThread, watched: boolean): AgentThread => {
    let pair = watchedThreadMarks.get(thread)
    if (!pair) {
      pair = { watched: { ...thread, watchedByWatcher: true }, unwatched: { ...thread, watchedByWatcher: false } }
      watchedThreadMarks.set(thread, pair)
    }
    return watched ? pair.watched : pair.unwatched
  }
  const phoneShells = { saidPhone: new WeakMap<AgentState, AgentState>(), unsaid: new WeakMap<AgentState, AgentState>() }
  const forPhone = (state: AgentState, saidPhone: boolean): AgentState => {
    const shells = saidPhone ? phoneShells.saidPhone : phoneShells.unsaid
    let made = shells.get(state)
    if (made) return made
    let threadsChanged = false
    const threads = state.host.threads.map(thread => {
      const stripped = forPhoneThread(thread, saidPhone)
      if (stripped !== thread) threadsChanged = true
      return stripped
    })
    let providersChanged = false
    const providers: AgentProviderStatus[] | undefined = saidPhone ? state.host.providers?.map(provider => {
      if (!hasAnyKey(provider, PHONE_OMITTED_PROVIDER_KEYS)) return provider
      providersChanged = true
      return omitKeys(provider, PHONE_OMITTED_PROVIDER_KEYS)
    }) : state.host.providers
    const stripHost = saidPhone && hasAnyKey(state.host, PHONE_OMITTED_HOST_KEYS)
    const hostChanged = threadsChanged || providersChanged || stripHost
    let host: AgentHostSnapshot = state.host
    if (hostChanged) {
      host = stripHost ? omitKeys(state.host, PHONE_OMITTED_HOST_KEYS) : { ...state.host }
      if (threadsChanged) host = { ...host, threads }
      if (providersChanged && providers) host = { ...host, providers }
    }
    shells.set(state, made = hostChanged ? { ...state, host } : state)
    return made
  }
  let exclusionVersion = 0
  let lastExcludedThreads: readonly string[] = []
  let lastExcludedProjects: readonly string[] = []
  let lastExcludedThreadSet: ReadonlySet<string> | undefined
  const currentExclusions = (): { version: number; threadSet: ReadonlySet<string> | undefined; projectIds: readonly string[] } => {
    const exclusions = service.watcherPhoneExclusions?.()
    const threadIds = exclusions?.threadIds ?? []
    const projectIds = exclusions?.projectIds ?? []
    if (!sameStringList(threadIds, lastExcludedThreads) || !sameStringList(projectIds, lastExcludedProjects)) {
      exclusionVersion++
      lastExcludedThreads = threadIds.length ? [...threadIds] : []
      lastExcludedProjects = projectIds.length ? [...projectIds] : []
      lastExcludedThreadSet = threadIds.length ? new Set(threadIds) : undefined
    }
    return { version: exclusionVersion, threadSet: lastExcludedThreadSet, projectIds: lastExcludedProjects }
  }
  let owletVersion = 0
  let lastOwlets: ReadonlySet<string> = NO_OWLETS
  const currentOwlets = (allowOwlets: boolean): { version: number; set: ReadonlySet<string> } => {
    if (allowOwlets) return { version: 0, set: NO_OWLETS }
    const ids = owletIds()
    if (!sameStringSet(ids, lastOwlets)) {
      owletVersion++
      lastOwlets = ids.size ? new Set(ids) : NO_OWLETS
    }
    return { version: owletVersion, set: lastOwlets }
  }
  const phoneVisibleCache = new WeakMap<AgentState, Array<{ exVersion: number; owVersion: number; state: AgentState } | undefined>>()
  const phoneVisible = (original: AgentState, saidPhone: boolean, allowOwlets: boolean): AgentState => {
    const ex = currentExclusions()
    const ow = currentOwlets(allowOwlets)
    const slot = (saidPhone ? 2 : 0) | (allowOwlets ? 1 : 0)
    let slots = phoneVisibleCache.get(original)
    const cached = slots?.[slot]
    if (cached && cached.exVersion === ex.version && cached.owVersion === ow.version) return cached.state
    const phoneFiltered = visibleWatcherState(forPhone(original, saidPhone), false)
    const visible = allowOwlets ? phoneFiltered : withoutOwletsForPhone(phoneFiltered)
    const excludedThreads = ex.threadSet
    const owlets = ow.set
    const hiddenProjects = new Set<string>(ex.projectIds)
    for (let index = 0; index < original.host.threads.length; index++) {
      const thread = original.host.threads[index]!
      const kind = thread.kind ?? service.threadKind?.(thread.id)
      if (kind === 'watcher' || kind === 'watcher-history' || excludedThreads?.has(thread.id) || owlets.has(thread.id)) {
        hiddenProjects.add(thread.projectId)
      }
    }
    let result = visible
    if (hiddenProjects.size > 0) {
      const visibleProjects = new Set<string>()
      for (let index = 0; index < visible.host.threads.length; index++) visibleProjects.add(visible.host.threads[index]!.projectId)
      const filteredProjects = visible.host.projects.filter(project => !hiddenProjects.has(project.id) || visibleProjects.has(project.id))
      if (filteredProjects.length !== visible.host.projects.length) {
        result = { ...visible, host: { ...visible.host, projects: filteredProjects } }
      }
    }
    if (!slots) phoneVisibleCache.set(original, slots = [undefined, undefined, undefined, undefined])
    slots[slot] = { exVersion: ex.version, owVersion: ow.version, state: result }
    return result
  }
  /**
   * A phone's shell without the parts no phone reads (`PHONE_UNREAD_SHELL_PARTS`, November 10, 2026, #2392). They went
   * whole in every hello, read, answer and push: 131 KB of a 209 KB push on a host with many threads' skills read. Taken
   * out last, since the composer's draft for this peer is worked out from `threadDrafts` on the way, and only for a
   * peer whose hello accepted `activity-summaries`.
   */
  const withoutUnreadParts = <State extends AgentState>(state: State): State => {
    if (!PHONE_UNREAD_SHELL_PARTS.some(part => state[part] !== undefined)) return state
    const sent = { ...state }
    for (const part of PHONE_UNREAD_SHELL_PARTS) delete sent[part]
    return sent
  }
  /** One phone's view of `original`, which is never edited here, so one read can serve every phone in a publish. */
  /** `whole` is set only by a `settled-threads` read, which pages through the threads a phone's list leaves out. */
  const shell = (peer: Peer, read: AgentState = service.shell(), whole = false, mayAnswerOverride?: boolean) => {
    const original = withoutUnknown(withoutDelegation(read), peer.unknownProviders)
    const phonePeer = isPhonePeer(peer)
    // A phone says so by accepting activity summaries, which every phone build does and no desktop does (as below).
    const state = phonePeer ? phoneVisible(original, peer.activitySummaries, peer.owlets === true) : original
    const draft = peer.editingThreadId !== null && peer.editingThreadId === peer.selectedThreadId
      ? state.threadDrafts?.find(item => item.threadId === peer.selectedThreadId) : undefined
    const composer = draft ? { composing: true, draft: draft.text, draftAttachments: draft.attachments,
      draftThreadId: draft.threadId, draftRequestId: draft.requestId }
      : state.draftThreadId === peer.selectedThreadId ? {}
        : { composing: false, draft: '', draftAttachments: [], draftThreadId: null, draftRequestId: null }
    const canAnswer = mayAnswerOverride ?? (options.mayAnswer?.(peer.client) ?? false)
    const own = shellForProtocolV1({ ...state, activeThreadId: peer.selectedThreadId, activeProjectId: peer.selectedProjectId,
      ...composer,
      clientCapabilities: { mayAnswer: canAnswer } })
    // A client from before #480 reads the client updates' channel and state against the values it knows, and one it
    // does not know would make it refuse the whole shell: it is sent them as it knew them.
    // Watcher's phone state is the host's own, so it is filtered for this peer as the shell was (#1107).
    const phoneState = peer.watcherPhone && service.watcherPhone ? watcherFor(peer, withMachines(peer, service.watcherPhone.state(canAnswer, peer.watcherPhoneManage === true, peer.watcherPhoneSteer === true))) : undefined
    let projected: HostClientShell = own
    if (phoneState) {
      const watchedIds = new Set<string>()
      for (let index = 0; index < phoneState.watchedThreads.length; index++) {
        const row = phoneState.watchedThreads[index]!
        if (row.target.hostId === hostId && row.watched) watchedIds.add(row.target.threadId)
      }
      projected = { ...own, watcher: phoneState, host: { ...own.host, threads: own.host.threads.map(thread => markWatched(thread, watchedIds.has(thread.id))) } }
    }
    // One from before mise's `not-listed` failure reads it as the installer's, for the same reason.
    const result = !state.clientUpdates || (peer.clientUpdates && peer.clientUpdateNotListed) ? projected
      : { ...projected, clientUpdates: state.clientUpdates.map(peer.clientUpdates ? clientUpdateWithoutNotListed : clientUpdateForOlderClient) }
    // An iPhone from before ADR-0111 settles a terminal answer it was waiting on only once a complete list leaves its
    // terminal out, so a client that still accepts `terminals` reads an empty one. Nothing offers the feature.
    const listed = peer.retiredTerminals ? { ...result, terminals: [] as [] } : result
    const kept = peer.settledOnRequest && !whole ? withoutHeldBack(peer, listed) : listed
    const usable = peer.usableModels ? withUsableModels(kept, read, phoneState) : kept
    // Only for a phone that said so itself, by accepting activity summaries, which every phone build does and no desktop
    // does: a desktop the listener does not know as one, its record lost, still reads its drafts' save evidence here.
    return phonePeer && peer.activitySummaries ? withoutUnreadParts(usable) : usable
  }
  /**
   * `state` with its catalog cut to the models a phone can use (`usable-models`): the ready ones, and any that is not but
   * is still named by a thread, held back or not, by the new-thread default, or by Watcher now or for its next turn.
   */
  const withUsableModels = <State extends AgentState>(state: State, read: AgentState, page: WatcherPhoneState | undefined): State => {
    const models = usableModels(state.host.models, namedModels(read, page))
    return models === state.host.models ? state : { ...state, host: { ...state.host, models } }
  }
  function* namedModels(read: AgentState, page: WatcherPhoneState | undefined): Generator<string | undefined> {
    for (const thread of read.host.threads) yield thread.modelId
    yield read.configuration.newThreadModelId
    yield page?.current?.modelId
    yield page?.nextTurnOptions?.modelId
  }
  /**
   * The threads a phone that accepted `settled-threads-on-request` is not sent with its list, by ID. It asks the phone's
   * own sets about each thread rather than copying them, since what it has listed only grows while it stays connected.
   */
  const heldBack = (peer: Peer, state: AgentState): Set<string> => heldBackSettled(state.host.threads, state.host.projects,
    id => peer.observed.has(id) || id === peer.selectedThreadId || (peer.listed?.has(id) ?? false), hostId)
  /** `state` with its settled threads left out of its list, and how many were left out. What it lists stays listed. */
  const withoutHeldBack = <State extends AgentState>(peer: Peer, state: State): State & { settledHeldBack: number } => {
    const held = heldBack(peer, state), listed = peer.listed ??= new Set()
    const threads = held.size ? state.host.threads.filter(thread => !held.has(thread.id)) : state.host.threads
    for (const thread of threads) listed.add(thread.id)
    // Delegated threads live under their delegating thread, not on the Settled shelf (ADR-0081), so the shelf's
    // count and pages leave them out while the live list still holds them back.
    let settledHeldBack = 0
    if (held.size) for (const thread of state.host.threads) if (held.has(thread.id) && !thread.delegatedBy) settledHeldBack++
    return { ...state, host: { ...state.host, threads }, settledHeldBack }
  }
  /**
   * The catalog revisions this listener names to peers that accept `model-catalog-revision`. A peer that does not know a
   * provider is sent the catalog without its models (#1107), so each set of unknown providers has its own counter: a
   * revision names one catalog of that variant for as long as the listener runs, and moves only when that variant's list
   * changes. What each peer was sent is its own.
   */
  const catalogRevisions = new Map<string, ModelCatalogRevisions>()
  const revisionsFor = (peer: Peer, models: readonly AgentModel[]): ModelCatalogRevisions => {
    // A catalog cut to usable models is a variant of its own, and so is each cut by the models it keeps, so no two
    // catalogs move one counter back and forth.
    const key = (peer.usableModels ? `usable:${usableVariant(models) ?? ''}:` : '') + peer.unknownKey
    let revisions = catalogRevisions.get(key)
    if (!revisions) catalogRevisions.set(key, revisions = new ModelCatalogRevisions())
    return revisions
  }
  /**
   * A shell as it goes to `peer`, at the moment it is written. A peer that does not accept `model-catalog-revision`
   * gets it whole, as v1 has it. One that does is told the catalog's revision, and sent the catalog itself only when
   * no frame written to this connection has carried that revision whole yet. The caller records `carries` as sent
   * only once its frame was written, never when a too_large error went in its place.
   */
  const wireShell = (peer: Peer, state: HostClientShell): WireShell => {
    if (!peer.catalogRevisions) return { state: withModeLists(peer, state), carries: null }
    const modelsRevision = revisionsFor(peer, state.host.models).revisionFor(hostCatalogKey(state.host.hostId), state.host.models)
    const host: HostWireShell['host'] = { ...state.host, modelsRevision }
    if (peer.catalogSent !== modelsRevision) return { state: withModeLists(peer, { ...state, host }), carries: modelsRevision }
    delete host.models
    return { state: { ...state, host }, carries: null }
  }
  /** A shell whose catalog goes to a client that accepted `provider-mode-lists`, with each provider's modes listed once. */
  const withModeLists = (peer: Peer, state: HostWireShell): HostWireShell => {
    if (!peer.providerModeLists || !state.host.models) return state
    const { models, providerModeLists } = shareProviderModes(state.host.models)
    return providerModeLists.length ? { ...state, host: { ...state.host, models, providerModeLists } } : state
  }
  const recordCatalog = (peer: Peer, shell: WireShell): void => { if (shell.carries !== null) peer.catalogSent = shell.carries }
  /** The records `shell` lists whole, to become the base of the next push once the answer carrying them is written. */
  const seedRecords = (peer: Peer, shell: HostClientShell): ThreadRecordsSeed | undefined =>
    peer.replyThreadRecords ? peer.threadRecords?.seed(shell.host.threads) : undefined
  /** `wire` naming the revision its records are held under, when they were seeded. */
  const withSeededRecords = (wire: WireShell, seed: ThreadRecordsSeed | undefined): WireShell =>
    seed ? { ...wire, state: { ...wire.state, threadRecordsRevision: seed.revision } } : wire
  /**
   * A command's answer as it goes to `peer`: to a client that accepted `command-changed-thread-records`, its list empty and
   * beside it the records that changed since the last push or seeded answer written to this connection. Made just before
   * the answer is written, so it is measured from what the client holds at that place in the socket, and nothing moves:
   * the next push carries the same changes, as a reply to the window's does (#1897).
   */
  const withChangedRecords = (peer: Peer, state: HostWireShell): HostWireShell => {
    if (!peer.commandThreadRecords || !peer.threadRecords) return state
    return { ...state, host: { ...state.host, threads: [] }, threadRecords: peer.threadRecords.peek(state.host.threads) }
  }
  /** Most recent broadcast `state.host` seen from `service.subscribe`, so zero-diff `replyView()` reads stay on the broadcast patch chain. */
  let lastPublishedHost: object | undefined
  /**
   * Reads the service's shell for a push without cloning the whole coordinator state when `replyView` is available
   * (`LocalHostService`): `replyView()` hands back frozen shared parts and unchanged thread records by identity without
   * advancing the coordinator's broadcast cursor (#1760). Test/legacy services without `replyView` fall back to `shell()`.
   */
  const readShellForPush = (): AgentState => service.replyView ? service.replyView() : service.shell()
  /**
   * One read of the service's shell for every peer sent together: read lazily at send time when the first peer sends,
   * so every push carries the service's current state (docs/host-protocol.md) and backed-up peers read nothing.
   */
  const sharedRead = (): (() => AgentState) => {
    let original: AgentState | undefined
    return () => original ??= readShellForPush()
  }
  /**
   * When the last shell was pushed to each peer. A shell that differs from `peer.lastPushedShell` only in Watcher's
   * conversation waits until `WATCHER_WRITING_WINDOW_MS` after it, and the newest then goes. It counts only
   * while `lastPushedShell` stands: once an answer gave the client another picture, the next push goes at once. Its time is the
   * monotonic clock's, so the computer's clock being set back holds no shell longer. Every phone whose window has closed
   * is sent from one read of the service's shell, as a publish sends them.
   */
  const writingClock = options.watcherWritingClock ?? (() => performance.now())
  const lastShell = new WeakMap<Peer, { at: number }>()
  /** Each phone holding a shell, and when its window closes; one timer, for the first of them. */
  const writingHeld = new Map<Peer, number>()
  let writingTimer: { due: number; timer: ReturnType<typeof setTimeout> } | undefined
  const holdWriting = (peer: Peer, due: number): void => {
    if (!writingHeld.has(peer)) writingHeld.set(peer, due)
    const first = Math.min(...writingHeld.values())
    if (writingTimer && writingTimer.due <= first) return
    if (writingTimer) clearTimeout(writingTimer.timer)
    writingTimer = { due: first, timer: setTimeout(sendWriting, Math.max(0, first - writingClock())) }
  }
  const sendWriting = (): void => {
    writingTimer = undefined
    if (closing) return
    const read = sharedRead(), now = writingClock()
    for (const [peer, due] of [...writingHeld]) {
      if (due > now) continue
      writingHeld.delete(peer)
      if (!peer.frames.isClosed && peer.ready) sendShell(peer, read)
    }
    const [next] = writingHeld
    if (next && !writingTimer) holdWriting(...next)
  }
  const authenticated = (peer: Peer): boolean => pairing.verifySession(peer.session) === peer.client.clientId
  /**
   * Sends one message, or an explicit too_large error in its place when it would not fit in a frame, and
   * says whether the message itself went. Closing the socket instead would only have the client reconnect
   * and be sent the same message again.
   */
  const deliver = (peer: Peer, value: HostPush | HostResponse, carried: Oversize, answerOp?: HostRequest['op']): boolean => {
    const text = JSON.stringify(value)
    const byteLength = Buffer.byteLength(text)
    if (byteLength <= HOST_MAX_FRAME_BYTES) {
      peer.frames.sendText(text, byteLength)
      if (options.phoneSends && isPhonePeer(peer)) {
        const isPush = 'event' in value
        options.phoneSends.sent(peer, isPush ? value.event : 'answer', byteLength, 'threadId' in value && typeof value.threadId === 'string' ? value.threadId : undefined, isPush ? undefined : answerOp)
      }
      return true
    }
    const error = { code: 'too_large' as const, message: TOO_LARGE[carried] }
    const thread = 'event' in value && (value.event === 'detail' || value.event === 'detail-delta')
    peer.frames.send('event' in value ? { v: 1, event: 'error', ...(thread ? { threadId: value.threadId } : {}), error } : { v: 1, id: value.id, ok: false, error })
    return false
  }
  const push = (peer: Peer, value: HostPush): boolean => { if (!authenticated(peer)) { peer.frames.close('unauthenticated'); return false } return deliver(peer, value, value.event === 'detail' || value.event === 'detail-delta' ? 'thread' : 'list') }
  const events = (peer: Peer, afterSeq: number, threadId?: string) => {
    const all = service.events(afterSeq, threadId, HOST_EVENT_PAGE_SIZE + 1), page = all.slice(0, HOST_EVENT_PAGE_SIZE)
    const shown = page.filter(row => !hiddenThread(peer, row.threadId) && (peer.messageAliases || row.event.kind !== 'message-aliased'))
    // A message an event carries loses a handover from a thread of a provider this peer does not know (#1107).
    return { events: eventsWithoutProviders(shown, peer.unknownProviders), latestSeq: page.at(-1)?.seq ?? afterSeq, hasMore: all.length > page.length }
  }
  const observe = async (): Promise<void> => {
    const of = (peer: Peer): string[] => [...peer.observed, ...peer.watcherPhone && service.watcherPhone?.currentThreadId() ? [service.watcherPhone.currentThreadId()!] : []]
    const ids = [...new Set([...peers].flatMap(of))]
    // A desktop whose window is behind another app still observes its panes, but shows none of them (ADR-0092).
    const hidden = [...peers].some(peer => !peer.shown && peer.observed.size > 0)
    const shown = hidden ? [...new Set([...peers].filter(peer => peer.shown).flatMap(of))] : undefined
    await service.command({ type: 'observe-threads', threadIds: ids, ...(shown ? { shownThreadIds: shown } : {}) }, { clientId: observationKey, user: '', transport: 'socket' })
  }
  const track = <T>(task: Promise<T>): Promise<T> => { operations.add(task); void task.finally(() => operations.delete(task)).catch(() => undefined); return task }
  /** A thread let go is no longer kept current for this client, so it starts over when it is observed again. */
  const setObserved = (peer: Peer, threadIds: readonly string[]): void => {
    peer.observed = new Set(threadIds.filter(id => !hiddenThread(peer, id)))
    for (const id of peer.held.keys()) if (!peer.observed.has(id)) peer.held.delete(id)
    for (const id of peer.opening) if (!peer.observed.has(id)) peer.opening.delete(id)
    for (const id of peer.stepWindows?.keys() ?? []) if (!peer.observed.has(id)) peer.stepWindows!.delete(id)
    for (const id of backlogs.get(peer)?.keys() ?? []) if (!peer.observed.has(id)) backlogs.get(peer)!.delete(id)
  }
  /**
   * Each whole detail as a socket client reads it: no client is sent a visual, only its words (ADR-0056), a client
   * that accepts activity summaries is sent them (#701), and a desktop that accepts activity bodies is sent records with
   * cut bodies. Each is made once however many peers are sent it, and each cut record once however many details carry it.
   */
  // A desktop that accepted `plugin-meshy-models`, and a phone that accepted `plugin-meshy-phone`, keep each 3D model's
  // line; a desktop that accepted `plugin-elevenlabs-sounds` keeps each sound's. Each mix of what is kept is made its own
  // copies, kept apart, by `keptLines`: nothing, 3D models', sounds', or both.
  const KEPT_LINES: readonly (readonly string[] | undefined)[] = [undefined, [MODEL_VISUAL_KIND], [SOUND_VISUAL_KIND], [MODEL_VISUAL_KIND, SOUND_VISUAL_KIND]]
  const eachKept = (): WeakMap<AgentThreadDetail, AgentThreadDetail>[] => KEPT_LINES.map(() => new WeakMap<AgentThreadDetail, AgentThreadDetail>())
  const withoutVisualsOf = eachKept(), summarised = eachKept(), cutOf = eachKept()
  const cutBodies = new CutBodies()
  /**
   * Whether a peer is sent 3D models' lines now: its hello accepted `plugin-meshy-models`, and it is still on the record
   * of desktops, which is all of what `offers` says of the feature that can change after hello. Read at each send, so
   * a client taken off the record while still paired is sent no line from then on (Sol's review). The listener's own
   * part of `offers` was read at hello and does not change. A phone whose hello accepted `plugin-meshy-phone` is sent
   * them too (the Meshy plan's ticket 7): nothing of that feature changes after hello.
   */
  const keepsModelLines = (peer: Peer): boolean => peer.meshyPhone === true || peer.meshyModels === true && options.watcherDesktops?.has(peer.client.clientId) === true
  /** The same for sounds' lines (`plugin-elevenlabs-sounds`), which only a recorded desktop is sent. */
  const keepsSoundLines = (peer: Peer): boolean => peer.elevenLabsSounds === true && options.watcherDesktops?.has(peer.client.clientId) === true
  /** Which of `KEPT_LINES` a peer is sent now. */
  const keptLines = (peer: Peer): number => (keepsModelLines(peer) ? 1 : 0) + (keepsSoundLines(peer) ? 2 : 0)
  const forPeer = (peer: Peer, detail: AgentThreadDetail | null): AgentThreadDetail | null => {
    if (detail === null) return detail
    const kept = keptLines(peer)
    const visualsOf = withoutVisualsOf[kept]!
    let withoutVisuals = visualsOf.get(detail)
    if (!withoutVisuals) visualsOf.set(detail, withoutVisuals = detailWithoutVisuals(detail, KEPT_LINES[kept]))
    if (peer.activityBodies) {
      const cuts = cutOf[kept]!
      let cut = cuts.get(detail)
      if (!cut) cuts.set(detail, cut = cutBodies.detail(withoutVisuals))
      return peer.unknownProviders.size ? detailWithoutProviders(cut, peer.unknownProviders) : cut
    }
    // A handover from a thread of a provider this peer does not know loses its record of where it came from (#1107).
    if (!peer.activitySummaries) {
      const stripped = detailWithoutAgentSteps(withoutVisuals)
      return peer.unknownProviders.size ? detailWithoutProviders(stripped, peer.unknownProviders) : stripped
    }
    const summaries = summarised[kept]!
    let summary = summaries.get(detail)
    if (!summary) summaries.set(detail, summary = detailWithActivitySummaries(withoutVisuals))
    return peer.unknownProviders.size ? detailWithoutProviders(summary, peer.unknownProviders) : summary
  }
  /**
   * A whole detail for this client, from where its step window on the thread starts (ADR-0194): where the last whole it was
   * sent started while that message is still there, or, the first time, `STEP_WINDOW_STEPS` steps back; `from` moves it.
   */
  const windowedFor = (peer: Peer, threadId: string, detail: AgentThreadDetail | null, moved?: StepWindowStart | null): AgentThreadDetail | null => {
    const sent = forPeer(peer, detail)
    if (!peer.stepWindows || sent === null) return sent
    const held = peer.stepWindows.get(threadId)
    // A window that held no step yet is cut afresh: a stored thread's steps can come in a whole after its messages, and
    // the phone has drawn none of them. One whose steps came in deltas is never cut from above.
    const keeps = held && (held.start === null ? held.steps > 0 : sent.messages.some(message => message.id === held.start!.from))
    const start = moved !== undefined ? moved : keeps ? held.start : stepWindowStart(sent, STEP_WINDOW_STEPS)
    const { detail: windowed, cut } = detailInStepWindow(sent, start)
    peer.stepWindows.set(threadId, cut)
    return windowed
  }
  const setHeld = (peer: Peer, threadId: string, revision: number, activities?: readonly AgentActivity[]): void => {
    peer.held.set(threadId, { revision, clientRevision: revision, ...(peer.activitySummaries ? { summaries: activitySummaryMap(activities) } : {}) })
  }
  const sendWhole = (peer: Peer, threadId: string, detail: AgentThreadDetail | null): void => {
    peer.opening.delete(threadId)
    const sent = windowedFor(peer, threadId, detail)
    if (push(peer, { v: 1, event: 'detail', threadId, detail: sent }) && detail) setHeld(peer, threadId, detail.revision, sent?.activities)
    else peer.held.delete(threadId)
  }
  const detail = (peer: Peer, threadId: string): void => { sendWhole(peer, threadId, service.threadDetail(threadId)) }
  /** Remembers a thread a desktop read whole while not following it (`detail-read-held`, #1990), the newest last. */
  const readAheadOf = (peer: Peer, threadId: string, read: AgentThreadDetail): void => {
    peer.readAhead.delete(threadId)
    peer.readAhead.set(threadId, { revision: read.revision, digest: sentDigest(read) })
    for (const oldest of peer.readAhead.keys()) { if (peer.readAhead.size <= READ_AHEAD_LIMIT) break; peer.readAhead.delete(oldest) }
  }
  /**
   * Holds an observed thread the client read whole just before as it stands, and says whether it did, so its whole is not
   * sent again (#1990): what it would be sent now is what it was answered, byte for byte but for the revision. At the same revision it
   * holds it already; at a later one, which the host's own revisions can reach with nothing changed, it is told so by a
   * delta that changes nothing, from the revision it read to this one. Either way the pushes after it follow it.
   */
  const holdAsRead = (peer: Peer, threadId: string, whole: AgentThreadDetail | null): boolean => {
    const read = peer.readAhead.get(threadId)
    // A whole older than the read is never compared: the read stays remembered, and the caller sends the thread as it is.
    if (!read || !whole || whole.revision < read.revision) return false
    peer.readAhead.delete(threadId)
    const sent = forPeer(peer, whole)
    if (!sent || sentDigest(sent) !== read.digest) return false
    if (whole.revision !== read.revision && !push(peer, { v: 1, event: 'detail-delta', threadId,
      delta: { threadId, baseRevision: read.revision, revision: whole.revision, messageDeltas: [], activityDeltas: [] } })) return false
    peer.opening.delete(threadId)
    setHeld(peer, threadId, whole.revision, sent.activities)
    return true
  }
  /**
   * Pushes a desktop Watcher's projection, whose revision differs from the last one it was written. To a desktop that
   * accepted `watcher-progress`, a projection whose record part and evidence are those of the last one written to it goes
   * as a progress push: what moved in its progress, measured from what that projection carried (ADR-0073, November 10,
   * 2026 amendment). Anything else goes whole, as to every other desktop.
   */
  const pushWatcher = (peer: Peer, projection: WatcherHostProjection, source: WatcherHostProjection): void => {
    const record = peer.watcherProgress ? watcherRecordOf(projection, source, watcherScoped(peer)) : undefined
    const written = record !== undefined ? watcherWritten.get(peer) : undefined
    if (record !== undefined && written?.record === record && written.revision === watcherRevisions.get(peer)) {
      const progress = { baseRevision: written.revision, revision: projection.revision, observedAt: projection.observedAt, ...watcherProgressChange(written.progress, projection.progress ?? []) }
      if (push(peer, { v: 1, event: 'watcher-progress', progress })) wroteWatcher(peer, projection, record)
      return
    }
    if (!push(peer, { v: 1, event: 'watcher-state', projection })) return
    if (record !== undefined) wroteWatcher(peer, projection, record)
    else watcherRevisions.set(peer, projection.revision)
  }
  // A streaming thread changes the shell many times a second. Pushes go out at most once a window, the
  // same way the desktop's own IPC coalesces them, and each carries the state as it is when it is sent.
  // Details come through their own subscription when the service has one, so a shell change resends no history.
  const detailsFollowShell = service.subscribeThreadDetail === undefined
  // The peer's event cursor moves only once the events have gone or the client has been told to fetch them:
  // a page too large to ride along is left behind and the shell says there is more, so the client reads
  // the events itself from its own cursor instead of never being sent them.
  // A shell goes to a peer only once its socket has drained what it was last sent (#698). A phone on a slow
  // link still reading one shell is owed the next instead, and sent the newest, built then, once it drains:
  // one shell can be a megabyte, and twenty a second would fill the socket until it closed. Its cursor has
  // not moved, so that shell's event page holds every event the skipped ones would have carried. Whole
  // details that follow the shell wait with it, the newest standing for any skipped. A thread's own pushes
  // wait on their own (`holdFor` below); responses are never held.
  const owedShell = new WeakSet<Peer>()
  const sendShell = (peer: Peer, read?: () => AgentState): void => {
    if (!authenticated(peer)) { peer.frames.close('unauthenticated'); return }
    if (peer.frames.backlogged) {
      if (owedShell.has(peer)) return
      owedShell.add(peer)
      void track(peer.frames.drained().then(() => { owedShell.delete(peer); if (!closing && !peer.frames.isClosed) sendShell(peer) }))
      return
    }
    // Watcher's projection waits with the shell (#1089): the one sent once the socket drains is the newest, built then.
    const scope = watcherScopes.get(peer)
    if (scope && offers(peer, 'watcher-reads') && service.watcherProjection) {
      const source = service.watcherProjection(scope, peer.client), projection = watcherFor(peer, source)
      if (watcherRevisions.get(peer) !== projection.revision) pushWatcher(peer, projection, source)
    }
    const source = read ? read() : readShellForPush()
    const wire = wireShell(peer, shell(peer, source)), eventPage = events(peer, peer.afterSeq)
    // To a client that accepted `changed-thread-records`, the thread records that changed since its last shell push go
    // beside a state whose own list is empty (#996); they become what it holds once the frame is written.
    // Pass `sourceHost` when the peer's thread list is the unmodified source list so `ThreadRecordsBroadcast` uses
    // its O(1) `threadsReplacedSince` path instead of walking every thread on every 20 Hz push. When `replyView()`
    // reports zero replacements relative to the last broadcast host, anchor on that broadcast host so subsequent
    // broadcasts' patch chains connect directly back to the committed base.
    const sourceHost = wire.state.host.threads === source.host.threads
      ? (lastPublishedHost !== undefined && threadsReplacedSince(source.host, lastPublishedHost)?.size === 0 ? lastPublishedHost : source.host)
      : undefined
    const records = peer.threadRecords?.encode(wire.state.host.threads, sourceHost)
    const listed = records ? { ...wire.state, host: { ...wire.state.host, threads: [] } } : wire.state
    const threadNews = records !== undefined && (records.payload.base === null || records.payload.changed.length > 0 || records.payload.removed !== undefined || records.payload.order !== undefined)
    const noEvents = eventPage.events.length === 0 && !eventPage.hasMore
    // Fast structural skip before serialization when nothing in the peer's wire shell changed (20 Hz streaming).
    if (peer.lastPushedShell !== null && noEvents && !threadNews && sameShellForPush(peer.lastPushedShell, listed)) {
      peer.afterSeq = eventPage.latestSeq; recordCatalog(peer, wire)
    } else {
      const now = writingClock()
      const last = lastShell.get(peer)
      // One whose only news is Watcher's conversation waits out its window, and is read again when the window closes.
      if (noEvents && !threadNews && peer.lastPushedShell !== null && listed.watcher !== undefined && peer.lastPushedShell.watcher !== undefined
        && last !== undefined && now < last.at + WATCHER_WRITING_WINDOW_MS && sameShellForPush(peer.lastPushedShell, listed, true)) {
        holdWriting(peer, last.at + WATCHER_WRITING_WINDOW_MS)
      } else {
        // Watcher's page goes with the time it last changed rather than when it was read (#2755): reuse the held
        // `observedAt` when the page content (ignoring `observedAt`) is unchanged and not older than `pageNewest`,
        // so `withKeptParts` keeps `watcher` instead of resending it on every unrelated thread push.
        const page = listed.watcher
        let stamp: PageStamp | undefined
        if (page) {
          const heldStamp = peer.pageStamp
          const reuse = heldStamp !== undefined
            && sameWatcherPage(heldStamp.page, page)
            && laterTime(heldStamp.observedAt, peer.pageNewest) === heldStamp.observedAt
          const observedAt = reuse ? heldStamp.observedAt : laterTime(page.observedAt, peer.pageNewest)!
          stamp = reuse ? heldStamp : { page, observedAt }
        }
        const stamped: HostWireShell = stamp && page && page.observedAt !== stamp.observedAt
          ? { ...listed, watcher: { ...page, observedAt: stamp.observedAt } } : listed
        // To a client that accepted `kept-parts`, a push whose thread records are measured from the last push written to it
        // leaves out each part that holds what that push held, and names it (ADR-0028, November 10 amendment). Build the
        // compacted wire object first so `JSON.stringify` runs ONCE on the ~2-3 KB delta rather than the ~210 KB whole state.
        const keptBase = peer.keptBase, keeps = keptBase != null && records !== undefined && records.payload.base === keptBase.revision
        let wrote: HostWireShell | KeptPartsShell<HostWireShell> = stamped
        if (keeps && keptBase) {
          const compact = withKeptParts(stamped, keptBase, SOCKET_HOST_SENT)
          wrote = peer.watcherPhoneParts && compact.watcher && keptBase.top.watcher
            ? {
              ...compact,
              watcher: withWatcherPhoneParts(compact.watcher as WatcherPhoneState, keptBase.top.watcher as WatcherPhoneState, {
                receiptDeltas: peer.watcherPhoneReceiptDeltas,
              }),
            } as KeptPartsShell<HostWireShell>
            : compact
        }
        const threadsText = records ? ',"threads":' + JSON.stringify(records.payload) : ''
        const eventsText = ',"eventPage":' + JSON.stringify(eventPage) + '}'
        const text = '{"v":1,"event":"shell","state":' + JSON.stringify(wrote) + threadsText + eventsText
        const textBytes = Buffer.byteLength(text)
        // A written push moves the client past its events, and what it carried is what the client now holds: its parts, whole,
        // become what the next push's are measured from, with its thread records.
        const written = (): void => {
          peer.afterSeq = eventPage.latestSeq; recordCatalog(peer, wire); records?.commit(); peer.pageStamp = stamp; peer.pageNewest = laterTime(peer.pageNewest, stamp?.observedAt)
          if (peer.keptParts) peer.keptBase = records && peer.threadRecords?.baseRevision === records.payload.revision ? { revision: records.payload.revision, top: stamped, host: stamped.host } : null
        }
        if (textBytes <= HOST_MAX_FRAME_BYTES) {
          peer.frames.sendText(text, textBytes)
          if (options.phoneSends && isPhonePeer(peer)) {
            options.phoneSends.sent(peer, 'shell', textBytes)
            options.phoneSends.shell(peer, wrote as unknown as Readonly<Record<string, unknown>>, records?.payload.changed ?? [])
          }
          peer.lastPushedShell = listed; lastShell.set(peer, { at: now }); writingHeld.delete(peer); written()
        } else {
          peer.lastPushedShell = null
          if (push(peer, { v: 1, event: 'shell', state: wrote, eventPage: { events: [], latestSeq: peer.afterSeq, hasMore: true }, ...records ? { threads: records.payload } : {} })) written()
        }
      }
    }
    if (detailsFollowShell) for (const threadId of peer.observed) detail(peer, threadId)
  }
  // One read of the service's shell per publish at send time, for every peer (`sharedRead`). When the service provides
  // `replyView`, it returns the current zero-copy broadcast view without cloning the coordinator state.
  const shellPublisher = coalesceAgentStatePublishes(() => {
    const read = sharedRead()
    for (const peer of peers) {
      if (!authenticated(peer)) { peer.frames.close('unauthenticated'); continue }
      if (peer.ready) sendShell(peer, read)
    }
  })
  // Each observed thread's update goes out as the service published it: a whole detail as one, and a delta
  // (what changed since the revision the client holds) as a detail-delta to every client that accepts
  // one. A client applies a delta only to the revision it was measured from and asks for the whole detail
  // otherwise. A client that never accepted deltas, from before protocol v1 froze, is sent the whole thread.
  // A delta of activity summaries is made once for every peer that accepts both, and a delta of cut bodies likewise; a
  // record whose signature changed is carried cut again, so a growing command's delta carries its new cut.
  // A client still owed its first copy of a thread is sent no delta: the copy it is about to be sent is current.
  // A delta no newer than what the client holds is already covered, and a whole it was sent ahead goes no second time.
  // One that does not start from what the client holds goes as the thread whole, so every delta it is sent follows.
  /** The latest whole detail the service published for each thread that has not gone out yet. */
  const waiting = new Map<string, AgentThreadDetail>()
  /** What one update becomes for each kind of peer, made once however many peers are sent it. */
  interface UpdateFor { whole: () => AgentThreadDetail | null; delta: (peer: Peer) => AgentThreadDetailDelta }
  const updateFor = (update: AgentThreadDetailUpdate): UpdateFor => {
    let whole: AgentThreadDetail | null | undefined = isAgentThreadDetailDelta(update) ? undefined : update
    // Made once each for each mix of lines peers keep, as `KEPT_LINES` lists them.
    const made: { stripped?: AgentThreadDetailDelta; summaries?: AgentThreadDetailDelta; cut?: AgentThreadDetailDelta }[] = KEPT_LINES.map(() => ({}))
    return {
      whole: () => whole === undefined ? (whole = service.threadDetail(update.threadId)) : whole,
      delta: peer => {
        const kept = keptLines(peer)
        const these = made[kept]!
        const stripped = these.stripped ??= deltaWithoutVisuals(update as AgentThreadDetailDelta, KEPT_LINES[kept])
        return peer.activityBodies ? (these.cut ??= cutBodies.delta(stripped)) : peer.activitySummaries ? (these.summaries ??= deltaWithActivitySummaries(stripped)) : deltaWithoutAgentSteps(stripped)
      },
    }
  }
  const sendUpdate = (peer: Peer, update: AgentThreadDetailUpdate, made: UpdateFor): void => {
    const threadId = update.threadId
    const heldEntry = peer.held.get(threadId), held = heldEntry?.revision
    // A whole no newer than what the client holds is what it holds already, since a revision names what the thread holds,
    // and goes no second time (#2699): one the service published again, as a read made while recovering from a delta can.
    if (!isAgentThreadDetailDelta(update)) {
      if (peer.sentAhead.has(update) || held !== undefined && update.revision <= held) return
      // The whole an observe publishes goes no second time either to a client that read it just before (#1990). One older
      // than that read is left to the observe, which compares the thread as it is then, as a waiting one older than the
      // read is: sent, it would have the client held at a revision older than the one it holds.
      if (peer.opening.has(threadId)) {
        const read = peer.readAhead.get(threadId)
        if (read && update.revision < read.revision) return
        if (holdAsRead(peer, threadId, update)) return
      }
      sendWhole(peer, threadId, update); return
    }
    if (peer.opening.has(threadId) || held !== undefined && update.revision <= held) return
    if (!peer.deltas) { sendWhole(peer, threadId, made.whole()); return }
    // A delta that starts before the revision the client holds, and ends past it, goes as the thread whole instead (#2700):
    // the client could not apply it. The coalescing window makes one when an observe's whole is read while a change waits
    // out its window, and a later change joins that one, so its base is older than the whole.
    if (held !== undefined && held !== update.baseRevision) { sendWhole(peer, threadId, made.whole()); return }
    const cut = peer.stepWindows?.get(threadId)
    let delta = cut ? deltaInStepWindow(made.delta(peer), cut) : made.delta(peer)
    if (cut) { const grown = stepWindowAfterDelta(cut, delta); if (grown !== cut) peer.stepWindows!.set(threadId, grown) }
    if (peer.unknownProviders.size) delta = deltaWithoutProviders(delta, peer.unknownProviders)
    // For peers reading activity summaries (phones), command output growth changes no field of `activitySummary`.
    // Elide no-op summary deltas and keep `clientRevision` so the next meaningful delta remaps `baseRevision` contiguously.
    if (peer.activitySummaries && heldEntry?.summaries && held === update.baseRevision) {
      const summaries = heldEntry.summaries
      // Apply activityDeltas sequentially into an overlay so folded remove+re-add pairs (ADR-0025:300) resolve to
      // their net final state, then compare only final entries against `summaries` (docs/host-protocol.md).
      const overlay = new Map<string, string | null>()
      for (let index = 0; index < delta.activityDeltas.length; index++) {
        const item = delta.activityDeltas[index]!
        if ('removed' in item) overlay.set(item.id, null)
        else if ('record' in item) overlay.set(item.record.id, JSON.stringify(item.record))
      }
      let activityChanged = false
      for (const [id, finalSig] of overlay) {
        const before = summaries.get(id)
        if (finalSig === null ? before !== undefined : before !== finalSig) { activityChanged = true; break }
      }
      if (delta.messageDeltas.length === 0 && !activityChanged) {
        heldEntry.revision = update.revision
        return
      }
      const clientBase = heldEntry.clientRevision
      const outgoing = clientBase !== delta.baseRevision ? { ...delta, baseRevision: clientBase } : delta
      if (push(peer, { v: 1, event: 'detail-delta', threadId, delta: outgoing })) {
        for (const [id, sig] of overlay) {
          if (sig === null) summaries.delete(id)
          else summaries.set(id, sig)
        }
        heldEntry.revision = update.revision
        heldEntry.clientRevision = update.revision
      } else {
        peer.held.delete(threadId)
      }
      return
    }
    if (push(peer, { v: 1, event: 'detail-delta', threadId, delta }) && heldEntry && held === update.baseRevision) {
      heldEntry.revision = update.revision
      heldEntry.clientRevision = update.revision
    } else {
      peer.held.delete(threadId)
    }
  }
  // A thread's pushes wait for a client whose socket is still backed up, as its shell does (#1089). Each thread holds one
  // update for it, every later one folded in, removals too, so a client that reads slowly is sent one delta for what
  // changed while it was behind rather than every delta in turn. Updates that do not follow each other, or a fold that has
  // grown to name more entries than a thread holds records, give way to the thread as it is when it goes (`CURRENT`), so
  // what is held never outgrows one thread. Once the socket drains each goes, a thread at a time, waiting again whenever
  // the socket backs up. A delta still follows the revision it applies to; answers never wait.
  const CURRENT = null
  const backlogs = new WeakMap<Peer, Map<string, AgentThreadDetailUpdate | typeof CURRENT>>()
  const holdFor = (peer: Peer, update: AgentThreadDetailUpdate): boolean => {
    let threads = backlogs.get(peer)
    const threadId = update.threadId
    if (!threads?.has(threadId)) {
      if (!peer.frames.backlogged) return false
      // An update this client would not be sent now is not held for later either. A thread still owed its first whole
      // copy is sent it as it is then, so its deltas are dropped; once something is held for it, they fold into that.
      if (!isAgentThreadDetailDelta(update) ? peer.sentAhead.has(update) : peer.opening.has(threadId)) return true
      if (!threads) { backlogs.set(peer, threads = new Map()); void track(peer.frames.drained().then(() => release(peer))) }
      threads.set(threadId, update)
      return true
    }
    const queued = threads.get(threadId)!
    if (queued === CURRENT) return true
    const folded = foldAgentThreadDetailUpdates(queued, update)
    threads.set(threadId, folded === null || isAgentThreadDetailDelta(folded) && folded.activityDeltas.length + folded.messageDeltas.length > MAX_AGENT_ACTIVITIES ? CURRENT : folded)
    return true
  }
  const release = (peer: Peer): void => {
    const threads = backlogs.get(peer)
    if (!threads) return
    if (closing || peer.frames.isClosed) { backlogs.delete(peer); return }
    for (const [threadId, queued] of threads) {
      if (peer.frames.backlogged) { void track(peer.frames.drained().then(() => release(peer))); return }
      threads.delete(threadId)
      if (!peer.observed.has(threadId)) continue
      const held = peer.held.get(threadId)?.revision
      // A whole sent since, such as the one a new observe sends, already carries what this update would.
      if (queued !== CURRENT && held !== undefined && queued.revision <= held) continue
      // A whole read answered since, which no held push waits behind, can land partway through a held delta: the client
      // then holds a revision the delta does not start from, so it is sent the thread as it is rather than a delta it
      // would only answer by reading the thread again.
      if (queued === CURRENT || isAgentThreadDetailDelta(queued) && held !== undefined && held !== queued.baseRevision) { detail(peer, threadId); continue }
      sendUpdate(peer, queued, updateFor(queued))
    }
    backlogs.delete(peer)
  }
  const detailPublisher = coalesceAgentThreadDetailPublishes(update => {
    const threadId = update.threadId
    waiting.delete(threadId)
    const made = updateFor(update)
    for (const peer of peers) {
      if (!peer.observed.has(threadId) || holdFor(peer, update)) continue
      sendUpdate(peer, update, made)
    }
  })
  // Only exact attempts a peer already read without acceptance are watched. This is an in-memory
  // lookup on a host publication, never a provider read or another socket request.
  const acceptedAnswer = (peer: Peer, decisionId: string, target: HostAnswerTarget): boolean =>
    service.requestAnswerRecovery?.(target.threadId, target.providerId).completed.some(item =>
      item.requestId === target.requestId && item.questionsDigest === target.questionsDigest
      && item.decisionId === answerDecisionId(peer.client.clientId, decisionId)) ?? false
  const unsubscribe = service.subscribe(state => {
    lastPublishedHost = state.host
    for (const peer of peers) {
      if (!peer.ready || !peer.answerReceipts) continue
      for (const [decisionId, target] of peer.answerWatches) {
        if (!acceptedAnswer(peer, decisionId, target)) continue
        if (push(peer, { v: 1, event: 'answer-receipt', acceptedAnswer: { ...target, decisionId } })) peer.answerWatches.delete(decisionId)
      }
    }
    shellPublisher.publish(state)
  })
  // A whole the service published may still be waiting out the coalescing window when a client starts observing
  // its thread. The client is sent that copy before its observe is acknowledged, and it does not follow a second time.
  // An entry lasts only until the thread's next update goes out, which carries or follows it.
  const unsubscribeDetails = service.subscribeThreadDetail?.(update => {
    if (!isAgentThreadDetailDelta(update)) waiting.set(update.threadId, update)
    detailPublisher.publish(update)
  })
  // Which threads' delegations changed (#1310), named to each desktop whose hello accepts `delegation-views`; it reads again
  // only the ones it shows. A thread this peer is not sent is not named to it.
  const unsubscribeDelegations = service.subscribeDelegationViews?.(change => {
    if (!('threadIds' in change) || closing) return
    for (const peer of peers) {
      if (!peer.ready || !peer.delegationViews || peer.frames.isClosed) continue
      const threadIds = change.threadIds.filter(threadId => !hiddenThread(peer, threadId)).slice(0, DELEGATIONS_CHANGED_MAX)
      if (threadIds.length) push(peer, { v: 1, event: 'delegations-changed', threadIds })
    }
  })
  // Which threads' parent coordination views changed (ADR-0216 Slice 3), pushed only to recorded desktops accepting `thread-coordination-views`.
  const unsubscribeCoordination = service.subscribeCoordinationViews?.(change => {
    if (!('threadIds' in change) || closing) return
    for (const peer of peers) {
      if (!peer.ready || !peer.coordinationViews || peer.frames.isClosed) continue
      const threadIds = change.threadIds.filter(threadId => !hiddenThread(peer, threadId)).slice(0, COORDINATION_CHANGED_MAX)
      if (threadIds.length) push(peer, { v: 1, event: 'coordination-changed', threadIds })
    }
  })
  /**
   * The host's check queue (#1312), pushed whole to a desktop whose hello accepted `check-queue-views`: after its hello and
   * whenever the queue changes. A thread this peer is not sent is not named to it, and nor is a check on a provider it does
   * not know: a waiting check's thread is not made yet, so only the check says its provider (Sol's review of #1678).
   */
  const pushChecks = (peer: Peer): void => {
    const checks = service.checkQueue?.()
    if (checks === undefined || !peer.checkQueueViews || peer.frames.isClosed) return
    const shown = checks.map(entry => (entry.provider !== undefined && peer.unknownProviders.has(entry.provider))
      || (entry.thread !== undefined && hiddenThread(peer, entry.thread)) || (entry.by !== undefined && hiddenThread(peer, entry.by))
      ? { id: entry.id, ...entry.whose ? { whose: entry.whose } : {} } : entry)
    push(peer, { v: 1, event: 'check-queue', checks: shown })
  }
  /**
   * The next prompts this host holds (ADR-0173), pushed whole to a desktop that accepted `next-prompts` once it says it
   * wants them, and each change after that. A thread this peer is not sent is not named to it.
   */
  const pushNextPrompts = (peer: Peer): void => {
    if (!peer.nextPrompts?.wanted || peer.frames.isClosed) return
    push(peer, { v: 1, event: 'next-prompts', entries: (service.nextPrompts?.() ?? []).filter(entry => !hiddenThread(peer, entry.threadId)) })
  }
  const unsubscribeNextPrompts = service.subscribeNextPrompts?.(entry => {
    if (closing) return
    for (const peer of peers) if (peer.ready && peer.nextPrompts?.wanted && !peer.frames.isClosed && !hiddenThread(peer, entry.threadId)) push(peer, { v: 1, event: 'next-prompt', entry })
  })
  /** The thread a browser change is about, so a desktop that is not sent the thread is not told of its browser either. */
  const browserThread = (change: BrowserEvent): string | undefined => change.type === 'page' ? change.page.workspace.threadId : change.type === 'task' ? change.task.threadId
    : 'threadId' in change ? change.threadId : undefined
  const unsubscribeBrowser = options.browser?.subscribe(change => {
    if (closing) return
    const threadId = browserThread(change)
    // A page that closed takes every desktop's watch of it with it, so nothing keeps the closed page.
    if (change.type === 'closed') for (const peer of peers) { peer.browserWatches?.get(change.pageId)?.stop?.(); peer.browserWatches?.delete(change.pageId) }
    for (const peer of peers) if (peer.ready && peer.browserWatches && !peer.frames.isClosed && (threadId === undefined || !hiddenThread(peer, threadId))) push(peer, { v: 1, event: 'browser', change })
  })
  /**
   * A picture of a page this desktop watches. Pictures are dropped rather than queued while its socket is behind, so the
   * pane shows the newest once it catches up, and one too large for a frame is dropped too. None is logged or kept.
   */
  const pushFrame = (peer: Peer, frame: HostBrowserFrame): void => {
    if (peer.frames.isClosed || peer.frames.backlogged || !peer.browserWatches || frame.data.length > HOST_BROWSER_FRAME_MAX || !authenticated(peer)) return
    push(peer, { v: 1, event: 'browser-frame', frame })
  }
  /** Stops the stream a desktop holds for a page and marks a newer request for it. Returns that request's ticket. */
  const endWatch = (watches: NonNullable<Peer['browserWatches']>, pageId: string): number => {
    const current = watches.get(pageId)
    current?.stop?.()
    const ticket = (current?.ticket ?? 0) + 1
    watches.set(pageId, { ticket })
    return ticket
  }
  /** Ends every picture stream a desktop holds: its socket closed, or its hello no longer accepts `browser`. */
  const endWatches = (peer: Peer): void => {
    for (const watch of peer.browserWatches?.values() ?? []) watch.stop?.()
    peer.browserWatches = undefined
  }
  /** Whether a desktop may answer a host's waiting browser request: one the launch script recorded, allowed to answer (ADR-0198). */
  const mayAnswerBrowser = (peer: Peer): boolean => (options.watcherDesktops?.has(peer.client.clientId) ?? false) && (options.mayAnswer?.(peer.client) ?? false)
  const browserRequest = async (peer: Peer, request: Extract<HostRequest, { op: 'browser' }>['request']): Promise<unknown> => {
    const browser = options.browser?.service
    const watches = peer.browserWatches
    if (!browser || !watches || !offers(peer, 'browser')) throw new Refusal('invalid_request')
    if ('threadId' in request.payload && hiddenThread(peer, request.payload.threadId)) throw new Refusal('forbidden')
    switch (request.method) {
      case 'answerAction':
        if (!mayAnswerBrowser(peer)) throw new Refusal('forbidden')
        return browser.answerAction(request.payload)
      case 'watch': {
        const { pageId } = request.payload
        const ticket = endWatch(watches, pageId)
        const watching = await browser.watch(request.payload, frame => pushFrame(peer, frame))
        if (!watching.ok) return watching
        // A later watch or unwatch, a hello without `browser` or a closed socket while this one started leaves it nothing to do.
        if (peer.frames.isClosed || peer.browserWatches !== watches || watches.get(pageId)?.ticket !== ticket) { watching.value(); return { ok: true, value: undefined } }
        watches.set(pageId, { ticket, stop: watching.value })
        return { ok: true, value: undefined }
      }
      case 'unwatch':
        endWatch(watches, request.payload.pageId)
        return { ok: true, value: undefined }
      case 'setting':
        // Turning asking off stands in for the user's answers, so only a desktop that may answer changes it (Zach, November 9).
        if (!mayAnswerBrowser(peer)) throw new Refusal('forbidden')
        try { await browser.setWithoutAsking(request.payload.withoutAsking) }
        catch { return { ok: false, error: { code: 'unavailable', message: 'The host could not keep this setting. It holds it until the host restarts. Try again.' } } }
        return { ok: true, value: undefined }
      case 'list': return browser.list(request.payload)
      case 'create': return browser.create(request.payload)
      case 'navigate': return browser.navigate(request.payload)
      case 'back': return browser.back(request.payload)
      case 'forward': return browser.forward(request.payload)
      case 'reload': return browser.reload(request.payload)
      case 'close': return browser.close(request.payload)
      case 'tasks': return browser.tasks(request.payload)
      case 'share': return browser.share(request.payload)
      case 'controlTask': return browser.controlTask(request.payload)
      case 'stopGrant': return browser.stopGrant(request.payload)
      case 'input': return browser.input(request.payload)
      case 'available': return browser.available(request.payload)
      case 'answerDialog': return browser.answerDialog(request.payload)
      case 'emulate': return browser.emulate(request.payload)
    }
  }
  /**
   * The detached runs this host found with a mark none of its threads owns (#2749), pushed whole to a recorded desktop whose
   * hello accepted `detached-runs-elsewhere`: after its hello and whenever they change. Each desktop shows only the ones a
   * mark of its own threads names.
   */
  /** A desktop the launch script still records, whose hello accepted the runs: asked afresh, since a record can go after hello. */
  const takesRunsElsewhere = (peer: Peer): boolean => peer.runsElsewhere === true && options.watcherDesktops?.has(peer.client.clientId) === true
  const pushRunsElsewhere = (peer: Peer): void => {
    if (!takesRunsElsewhere(peer) || peer.frames.isClosed || !service.detachedRunsElsewhere) return
    push(peer, { v: 1, event: 'detached-runs-elsewhere', runs: [...service.detachedRunsElsewhere()] })
  }
  // Followed only while a desktop that takes them is connected, so a host with none looks no more than it did before (#2749).
  let unsubscribeRunsElsewhere: (() => void) | undefined
  const followRunsElsewhere = (): void => {
    const wanted = !closing && [...peers].some(peer => peer.runsElsewhere === true && !peer.frames.isClosed)
    if (wanted && !unsubscribeRunsElsewhere) unsubscribeRunsElsewhere = service.subscribeDetachedRunsElsewhere?.(() => {
      if (closing) return
      for (const peer of peers) if (peer.ready && peer.runsElsewhere) pushRunsElsewhere(peer)
    })
    else if (!wanted && unsubscribeRunsElsewhere) { unsubscribeRunsElsewhere(); unsubscribeRunsElsewhere = undefined }
  }
  const unsubscribeChecks = service.subscribeCheckQueue?.(() => {
    if (closing) return
    for (const peer of peers) if (peer.ready && peer.checkQueueViews) pushChecks(peer)
  })
  /**
   * What this host's own threads spent this month of the Meshy copies a desktop sent (`plugin-meshy-spending`, ADR-0205),
   * pushed to that desktop when this host's count changes or its month turns, if its hello accepted it. Each desktop
   * is told only of its own copies. One taken off the record of desktops since its hello is told nothing.
   */
  const unsubscribeSpending = service.subscribePluginMeshySpending?.(() => {
    if (closing) return
    for (const peer of peers) {
      if (!peer.ready || !peer.meshySpending || peer.frames.isClosed || !offers(peer, 'plugin-meshy-spending') || !service.pluginMeshySpending) continue
      void service.pluginMeshySpending(peer.client).then(reports => {
        // A hello again while the count was read may have taken shared spending back, or the desktop come off the record.
        if (!closing && !peer.frames.isClosed && peer.meshySpending && offers(peer, 'plugin-meshy-spending')) push(peer, { v: 1, event: 'plugin-meshy-spending', reports: spendingReportsSchema.parse(reports) })
      }, () => undefined)
    }
  })
  /** The same for the ElevenLabs copies a desktop sent (`plugin-elevenlabs-spending`), in whole US cents. */
  const unsubscribeElevenLabsSpending = service.subscribePluginElevenLabsSpending?.(() => {
    if (closing) return
    for (const peer of peers) {
      if (!peer.ready || !peer.elevenLabsSpending || peer.frames.isClosed || !offers(peer, 'plugin-elevenlabs-spending') || !service.pluginElevenLabsSpending) continue
      void service.pluginElevenLabsSpending(peer.client).then(reports => {
        if (!closing && !peer.frames.isClosed && peer.elevenLabsSpending && offers(peer, 'plugin-elevenlabs-spending')) push(peer, { v: 1, event: 'plugin-elevenlabs-spending', reports: spendingReportsSchema.parse(reports) })
      }, () => undefined)
    }
  })
  /**
   * A host thread's 3D model as it changes, and records that went (`plugin-meshy-models`), pushed to each desktop whose
   * hello accepted it. One taken off the record of desktops since its hello is told nothing.
   */
  const unsubscribeModels = service.pluginMeshyModels?.subscribe(news => {
    if (closing) return
    const parsed = model3dHostNewsSchema.safeParse(news)
    if (!parsed.success) return
    for (const peer of peers) if (peer.ready && peer.meshyModels && !peer.frames.isClosed && offers(peer, 'plugin-meshy-models')) push(peer, { v: 1, event: 'plugin-meshy-models', news: parsed.data })
  })
  /**
   * A host thread's sound as its record changes (`plugin-elevenlabs-sounds`), pushed to each desktop whose hello accepted
   * it. One taken off the record of desktops since its hello is told nothing.
   */
  const unsubscribeSounds = service.pluginElevenLabsSounds?.subscribe(news => {
    if (closing) return
    const parsed = soundHostNewsSchema.safeParse(news)
    if (!parsed.success) return
    for (const peer of peers) if (peer.ready && peer.elevenLabsSounds && !peer.frames.isClosed && offers(peer, 'plugin-elevenlabs-sounds')) push(peer, { v: 1, event: 'plugin-elevenlabs-sounds', news: parsed.data })
  })
  /**
   * The same news of this computer's 3D models, to each phone whose hello accepted `plugin-meshy-phone` (the Meshy plan's
   * ticket 7). A change in a thread the phone is not shown is not told it (Bug Bot on #2622, N1).
   */
  const unsubscribePhoneModels = options.phoneModels?.subscribe(news => {
    if (closing) return
    const parsed = model3dHostNewsSchema.safeParse(news)
    if (!parsed.success) return
    for (const peer of peers) {
      if (!peer.ready || !peer.meshyPhone || peer.frames.isClosed) continue
      const changed = parsed.data.changed && !hiddenThread(peer, parsed.data.changed.threadId) ? parsed.data.changed : undefined
      if (!changed && !parsed.data.removed) continue
      push(peer, { v: 1, event: 'plugin-meshy-models', news: { ...changed ? { changed } : {}, ...parsed.data.removed ? { removed: parsed.data.removed } : {} } })
    }
  })
  /** The permission settings of a new or changed thread's model that let the provider do nothing unasked. */
  const askingProviderModes = (input: AgentCommand, host: AgentState['host']): string[] => {
    if (input.type !== 'create-thread' && input.type !== 'configure-thread') return []
    const modelId = input.modelId ?? (input.type === 'configure-thread' ? host.threads.find(thread => thread.id === input.threadId)?.modelId : undefined)
    return resolveModel(host.models, modelId)?.providerModes?.filter(mode => mode.allows === 'nothing').map(mode => mode.id) ?? []
  }
  const command = async (peer: Peer, request: Extract<HostRequest, { op: 'command' }>, ownCard?: WatcherThreadTarget): Promise<HostClientShell> => {
    const digest = createHash('sha256').update(JSON.stringify(ownCard ? ['watcher-phone-answer', ownCard, request.command] : request.command)).digest('hex')
    const previous = receipts.get(peer.client.clientId, request.id)
    if (previous) {
      if (previous.digest !== digest) throw new Refusal('invalid_request')
      await previous.task
      if (previous.receipt.error) throw new Refusal(previous.receipt.error.code)
      const state = shell(peer)
      return ownCard ? { ...state, error: null } : state
    }
    if (managementCommandRefusal(request.command)) throw new Refusal('forbidden')
    const input = commandFromProtocolV1(request.command)
    const canAnswer = options.mayAnswer?.(peer.client) ?? false
    if (ownCard) {
      if (ownCard.hostId !== hostId || input.type !== 'answer' || input.threadId !== ownCard.threadId) throw new Refusal('forbidden')
      const state = service.watcherPhone!.state(canAnswer)
      if (!state.needsYou.some(card => card.target.hostId === ownCard.hostId && card.target.threadId === ownCard.threadId && card.request.id === input.requestId)) throw new Refusal('stale_request')
      if (!canAnswer) throw new Refusal('forbidden')
    }
    const explicitOwner = 'threadId' in input ? input.threadId : input.type === 'send' ? input.draft?.threadId : peer.selectedThreadId
    if (!ownCard && explicitOwner && hiddenThread(peer, explicitOwner)) throw new Refusal('forbidden')
    if ((input.type === 'send' && input.draft || input.type === 'compose' && input.threadId !== undefined)
      && !offers(peer, 'atomic-send', canAnswer)) throw new Refusal('invalid_request')
    if ((input.type === 'compose' && input.draftId !== undefined || input.type === 'send' && input.draft?.draftId !== undefined
      || input.type === 'save-thread-draft' && input.expectedDraftId !== undefined) && !offers(peer, 'draft-revisions', canAnswer)) throw new Refusal('invalid_request')
    const state = service.shell()
    const targetThreadId = peer.selectedThreadId
    const savedDraft = state.draftThreadId !== targetThreadId || !state.composing && !state.draft.trim() && !state.draftAttachments?.length
      ? state.threadDrafts?.find(draft => draft.threadId === targetThreadId) : undefined
    // A native question needs current answer authority even before any client has saved its draft.
    const nativeQuestion = state.host.threads.find(thread => thread.id === targetThreadId)?.requests
      .find(item => item.kind === 'question')
    const draftRequestId = nativeQuestion?.id ?? (state.composing && state.draftThreadId === targetThreadId ? state.draftRequestId
      : savedDraft ? savedDraft.requestId
        : null)
    // Targeted Compose resolves its binding after earlier admitted saves in the coordinator's lane.
    // The coordinator checks current answer authority before staging that actual binding. Pairing,
    // shape and this peer's exact selected owner are still checked here; Send stays conservative.
    const refusal = remoteCommandRefusal(input, { mayAnswer: canAnswer, askingProviderModes: askingProviderModes(input, state.host),
      draftRequestId: input.type === 'send' || input.type === 'compose' && input.threadId === undefined ? draftRequestId : undefined,
      selectedThreadId: targetThreadId, clientUpdates: options.clientUpdates === true && offers(peer, 'client-updates', canAnswer), threadStarts: offers(peer, 'thread-starts', canAnswer),
      threadDelete: offers(peer, 'thread-delete', canAnswer), bringBack: offers(peer, 'bring-changes-back', canAnswer), desktop: options.watcherDesktops?.has(peer.client.clientId) ?? false })
    if (refusal) throw new Refusal(refusal)
    if (input.type === 'preview-reclaim-thread-worktree') {
      const result = await service.command(input, peer.client)
      return { ...shell(peer), error: result.error, ...(result.worktreeReclaimPreview ? { worktreeReclaimPreview: result.worktreeReclaimPreview } : {}) }
    }
    if (input.type === 'preview-delete-thread') {
      const result = await service.command(input, peer.client)
      return { ...shell(peer), error: result.error, ...(result.threadDeletePreview ? { threadDeletePreview: result.threadDeletePreview } : {}) }
    }
    const recorded = !UNRECEIPTED.has(input.type)
    if (recorded && !receipts.makeRoom()) throw new Refusal('busy')
    // A card of Watcher's own question (#2228) is no request of its thread's: the page's needs-you list above holds it.
    if (input.type === 'answer' && !(ownCard && isWatcherQuestionRequest(input.requestId))) {
      const thread = state.host.threads.find(thread => thread.id === input.threadId)
      if (!thread?.requests.some(item => item.id === input.requestId && !item.delivery)) throw new Refusal('stale_request')
    }
    // A merge, close or auto-merge runs only on this client's own confirmation receipt for exactly this press, spent here
    // (#1691). The coordinator is told the head commit the receipt was given on, never the receipt.
    let dispatched: AgentCommand = input
    if (input.type === 'git-pull-request-action') {
      const { confirmation, ...press } = input
      const { action } = press
      dispatched = press
      if (needsConfirmationReceipt(action)) {
        const redeemed = confirmations.redeem(peer.client.clientId, confirmation, { threadId: press.threadId, url: press.url, action, method: press.method })
        if (!redeemed.ok) throw new Refusal('forbidden', redeemed.message)
        if (redeemed.matchHeadCommit) dispatched = { ...press, matchHeadCommit: redeemed.matchHeadCommit }
      }
    }
    const receipt: HostReceipt = { status: 'pending' }
    let privateError: string | null | undefined
    const peerLocalOnly = input.type === 'select-thread' || input.type === 'select-project'
    // A Git command refused because the folder is held says what holds it (#1823), on this reply alone.
    let checkoutHold: AgentState['checkoutHold']
    const task = (async () => {
      try {
        if (input.type === 'select-thread') {
          const thread = state.host.threads.find(thread => thread.id === input.threadId)
          if (!thread) throw new Refusal('invalid_request')
          peer.selectedThreadId = thread.id; peer.selectedProjectId = thread.projectId
        } else if (input.type === 'select-project') {
          peer.selectedProjectId = input.projectId; peer.selectedThreadId = null
        } else if (input.type === 'observe-threads') {
          setObserved(peer, input.threadIds); await observe()
        } else {
          const previousEditor = peer.editingThreadId
          if (input.type === 'compose') peer.editingThreadId = peer.selectedThreadId
          const client = { ...peer.client, selectedThreadId: peer.selectedThreadId }
          const result = input.type === 'answer'
            ? ownCard ? await service.watcherPhone!.answer(input, client, answerDecisionId(peer.client.clientId, request.id), () => {
              if (!authenticated(peer) || peer.frames.isClosed || closing || !admits(peer.client.clientId)) throw new Refusal('unauthenticated')
              if (!options.mayAnswer?.(peer.client)) throw new Refusal('forbidden')
            }) : await service.command(input, client, answerDecisionId(peer.client.clientId, request.id))
            : await service.command(dispatched, client)
          if (input.type === 'compose' && result.error) peer.editingThreadId = previousEditor
          if (result.checkoutHold) checkoutHold = result.checkoutHold
          if (['cancel-draft', 'send'].includes(input.type) && !result.error) peer.editingThreadId = null
          // Continuing an agent answers in the agent's row (#1028): its refusal is this command's alone, as a send's is, and so is
          // an owlet's, which its setup shows (ADR-0213).
          if (input.type === 'answer' || input.type === 'send' || input.type === 'save-thread-draft' || startsThread(input) || input.type === 'create-owlet' || input.type === 'set-owlet' || input.type === 'compose' && input.threadId !== undefined) privateError = result.error
          if (input.type === 'answer' || input.type === 'send' && draftRequestId) {
            receipt.answerDelivered = result.error == null
            if (!receipt.answerDelivered) receipt.error = { code: 'unavailable', message: errors.unavailable }
          }
        }
        receipt.status = 'completed'
      } catch { receipt.status = 'completed'; receipt.error = { code: 'unavailable', message: errors.unavailable }; throw new Refusal('unavailable') }
    })()
    if (recorded) receipts.record(peer.client.clientId, request.id, { digest, receipt, task } satisfies CommandReceipt)
    await task
    const next = peerLocalOnly ? shell(peer, state, false, canAnswer) : shell(peer)
    const answer = privateError === undefined ? next : { ...next, error: privateError }
    return checkoutHold === undefined ? answer : { ...answer, checkoutHold }
  }
  /** A tool read that failed outright is the host's failure to read; what it answered, a refusal included, goes as it is. */
  const toolRead = async <T>(read: () => Promise<T>): Promise<T> => {
    try { return await read() } catch { throw new Refusal('unavailable') }
  }
  /**
   * The threads whose messages hold a search's words, read once for a few seconds: a phone's search asks `thread-words`
   * for the quotes and `settled-threads` for the settled threads it was not sent, and both answer from one read of the
   * store. Never kept past a moment, so a thread that says the words later is found by the next search.
   */
  let lastWords: { query: string; at: number | undefined; read: Promise<AgentThreadWords | null> } | undefined
  const threadWordsFor = (query: string): Promise<AgentThreadWords | null> => {
    const needle = threadWordsQuery(query), now = Date.now()
    if (needle === '' || !service.threadWords) return Promise.resolve(null)
    // A read still on its way answers too; a finished one answers for a few seconds after it finished, and a failed one not at all.
    if (lastWords && lastWords.query === needle && (lastWords.at === undefined || now - lastWords.at < THREAD_WORDS_REUSE_MS)) return lastWords.read
    const entry: { query: string; at: number | undefined; read: Promise<AgentThreadWords | null> } = { query: needle, at: undefined, read: Promise.resolve(null) }
    entry.read = service.threadWords(needle).then(found => {
      if (lastWords === entry) entry.at = Date.now()
      if (found === null && lastWords === entry) lastWords = undefined
      return found
    }, () => {
      if (lastWords === entry) lastWords = undefined
      return null
    })
    lastWords = entry
    return entry.read
  }
  /** A large read, one at a time per peer, on the guard a preview takes. */
  const oneAtATime = async <T>(peer: Peer, read: () => Promise<T>): Promise<T> => {
    if (peer.preview) throw new Refusal('busy')
    peer.preview = true
    try { return await read() } finally { peer.preview = false }
  }
  const dispatch = async (peer: Peer, request: HostRequest): Promise<unknown> => {
    if (closing) throw new Refusal('unavailable')
    if (request.session !== peer.session || !authenticated(peer)) throw new Refusal('unauthenticated')
    if (request.op === 'watcher-control' || request.op === 'watcher-read') {
      await options.watcherDesktops?.refresh()
      if (!options.watcherDesktops?.has(peer.client.clientId)) throw new Refusal('forbidden')
      const feature = request.op === 'watcher-control' ? 'watcher-control' : 'watcher-reads'
      if (!peer.ready || !offers(peer, feature)) throw new Refusal('invalid_request')
      const guard = () => {
        if (closing || peer.frames.isClosed || !authenticated(peer) || !options.watcherDesktops?.has(peer.client.clientId)) throw new Error('Watcher master connection is unavailable.')
      }
      guard()
      // A read or a direction of a thread, project or model this desktop does not know is refused before it runs (#1107).
      refuseHiddenWatcherInput(peer, request.op === 'watcher-control' ? request.request.call.input : request.request.call?.input)
      if (request.op === 'watcher-control' && request.request.call.name === 'start_thread'
        && (request.request.call.input.count !== undefined || request.request.call.input.prompts !== undefined)
        && !offers(peer, 'worker-swarms')) throw new Refusal('invalid_request')
      if (request.op === 'watcher-control') return watcherFor(peer, await service.watcherControl!(request.request, peer.client, guard, () => options.mayAnswer?.(peer.client) ?? false))
      if (request.request.standingWatches !== undefined && !offers(peer, 'watcher-standing-watch')) throw new Refusal('invalid_request')
      if (request.request.adopt !== undefined && !offers(peer, 'watcher-new-owner')) throw new Refusal('invalid_request')
      if (!request.request.call && peer.watcherReads) watcherScopes.set(peer, request.request)
      const read = await service.watcherRead!(request.request, peer.client, guard, () => options.mayAnswer?.(peer.client) ?? false)
      // A desktop that does not know a provider is sent no Watcher row of it (#1107).
      return watcherFor(peer, read)
    }
    if (request.op.startsWith('watcher-phone-')) {
      const phone = service.watcherPhone
      if (!peer.ready || !peer.watcherPhone || !offers(peer, 'watcher-phone') || !phone) throw new Refusal('invalid_request')
      const guard = () => {
        if (closing || peer.frames.isClosed || !authenticated(peer) || !admits(peer.client.clientId)) throw new Refusal('unauthenticated')
      }
      const mayAnswer = () => options.mayAnswer?.(peer.client) ?? false
      // A phone that never negotiated management knows nothing of standing watches, and is shown none (ADR-0073).
      const standing = peer.watcherPhoneManage === true
      // A phone that negotiated steering is shown the user's follow-ups waiting for Watcher and may steer it (#1229).
      const steer = peer.watcherPhoneSteer === true
      guard()
      // Watching, sending to or answering in a thread of a provider this phone does not know is refused before Watcher hears
      // of it, and every answer is Watcher's phone state filtered for this phone as its shell is (#1107).
      refuseHiddenWatcherInput(peer, 'request' in request ? request.request : undefined)
      // Stop all stops every thread Watcher drives, so its confirmation lists every one, a thread of a provider this phone
      // does not know by its title alone; the general filter would leave such a thread out of the list but not out of the stop.
      if (request.op === 'watcher-phone-prepare-stop-all') {
        if (!peer.watcherPhoneStop || !offers(peer, 'watcher-phone-stop-all')) throw new Refusal('invalid_request')
        return stopPreviewWithoutProviders(phone.prepareStop(peer.client), peer.unknownProviders)
      }
      // One photo of a message in Watcher's conversation. Watcher's thread is hidden from a phone's `preview`, so this reads the
      // current Watcher's alone, one image at a time on the same guard.
      if (request.op === 'watcher-phone-preview') {
        if (!offers(peer, 'watcher-phone-photos')) throw new Refusal('invalid_request')
        if (peer.preview) throw new Refusal('busy')
        peer.preview = true
        try { return await phone.preview(request.request) } finally { peer.preview = false }
      }
      const answer = await (async () => { switch (request.op) {
        case 'watcher-phone-set-permission':
        case 'watcher-phone-watch':
        case 'watcher-phone-unwatch':
        case 'watcher-phone-open':
        case 'watcher-phone-new':
        case 'watcher-phone-stop-turn':
        case 'watcher-phone-dismiss-handover': {
          if (!peer.watcherPhoneManage || !offers(peer, 'watcher-phone-manage')) throw new Refusal('invalid_request')
          // Watcher's box (October 31, 2026), only from a phone that negotiated it.
          const composing = request.op in COMPOSER_OPS ? COMPOSER_OPS[request.op as keyof typeof COMPOSER_OPS] : undefined
          if (composing && (!peer.watcherPhoneComposer || !offers(peer, 'watcher-phone-composer'))) throw new Refusal('invalid_request')
          const digest = createHash('sha256').update(JSON.stringify([request.op, request.request])).digest('hex')
          const previous = receipts.get(peer.client.clientId, request.id)
          if (previous) {
            if (previous.digest !== digest) throw new Refusal('invalid_request')
            await previous.task
            guard()
            if (previous.receipt.error) throw new Refusal(previous.receipt.error.code)
            const outcome = previous.receipt.watcherManage
            if (!outcome) throw new Refusal('unavailable')
            return outcome.status === 'refused' ? outcome : phone.get(mayAnswer(), standing, steer)
          }
          if (!receipts.makeRoom()) throw new Refusal('busy')
          const receipt: HostReceipt = { status: 'pending' }
          const task = (composing ? phone.compose(composing, request.request as WatcherPhoneOpen | WatcherPhoneCurrent, peer.client, guard, mayAnswer, steer)
            : phone.manage(request.op === 'watcher-phone-set-permission' ? 'permission' : request.op === 'watcher-phone-watch' ? 'watch' : 'unwatch',
              request.request as WatcherSetPermissionRequest | WatcherWatchThreadRequest, peer.client, guard, mayAnswer, steer)).then(result => {
            receipt.watcherManage = result.status === 'refused' ? result : { status: 'ok' }
            receipt.status = 'completed'
            return result
          }).catch(() => {
            receipt.status = 'completed'; receipt.error = { code: 'unavailable', message: errors.unavailable }
            throw new Refusal('unavailable')
          })
          receipts.record(peer.client.clientId, request.id, { digest, receipt, task })
          return task
        }
        case 'watcher-phone-read': {
          // Read afresh only for a phone that negotiated the machines line (#1032): when its user opens a machine's numbers
          // or Watcher placed work. Nothing reads on a timer.
          if (request.machines === true) {
            if (!peer.watcherPhoneMachines || !offers(peer, 'watcher-phone-machines')) throw new Refusal('invalid_request')
            await phone.readMachines()
            // A phone that negotiated `watcher-phone-machines-read` receives only the refreshed machines snapshot
            // instead of resending the full uncompacted Watcher conversation and receipt history.
            if (peer.watcherPhoneMachinesRead) return { status: 'ok' as const, machines: phone.machines() }
          }
          await observe(); return phone.get(mayAnswer(), standing, steer)
        }
        case 'watcher-phone-remove-followup': {
          if (!steer || !offers(peer, 'watcher-phone-steer')) throw new Refusal('invalid_request')
          // As a management change: its outcome is kept under the request's ID, so a lost acknowledgement reads it and a
          // retry removes nothing more.
          const digest = createHash('sha256').update(JSON.stringify([request.op, request.request])).digest('hex')
          const previous = receipts.get(peer.client.clientId, request.id)
          if (previous) {
            if (previous.digest !== digest) throw new Refusal('invalid_request')
            await previous.task
            guard()
            if (previous.receipt.error) throw new Refusal(previous.receipt.error.code)
            const outcome = previous.receipt.watcherManage
            if (!outcome) throw new Refusal('unavailable')
            return outcome.status === 'refused' ? outcome : phone.get(mayAnswer(), standing, steer)
          }
          if (!receipts.makeRoom()) throw new Refusal('busy')
          const receipt: HostReceipt = { status: 'pending' }
          const task = phone.removeFollowup(request.request, peer.client, guard, mayAnswer, standing).then(result => {
            receipt.watcherManage = result.status === 'refused' ? result : { status: 'ok' }
            receipt.status = 'completed'
            return result
          }).catch(() => {
            receipt.status = 'completed'; receipt.error = { code: 'unavailable', message: errors.unavailable }
            throw new Refusal('unavailable')
          })
          receipts.record(peer.client.clientId, request.id, { digest, receipt, task })
          return task
        }
        case 'watcher-phone-send': {
          // Only a phone that negotiated steering may ask for a steer; an older phone's send is unchanged (#1229).
          if (request.request.delivery !== undefined && (!steer || !offers(peer, 'watcher-phone-steer'))) throw new Refusal('invalid_request')
          if (request.request.images !== undefined && !offers(peer, 'watcher-phone-photos')) throw new Refusal('invalid_request')
          if (request.request.handover !== undefined && (!peer.watcherPhoneComposer || !offers(peer, 'watcher-phone-composer'))) throw new Refusal('invalid_request')
          if (request.request.images?.some(handle => !isImageAttachment(handle.mimeType)) && !offers(peer, 'watcher-phone-files')) throw new Refusal('invalid_request')
          const digest = createHash('sha256').update(JSON.stringify([request.op, request.request])).digest('hex')
          const previous = receipts.get(peer.client.clientId, request.id)
          if (previous) {
            if (previous.digest !== digest) throw new Refusal('invalid_request')
            await previous.task
            if (previous.receipt.error) throw new Refusal(previous.receipt.error.code)
            return { status: 'ok', draftId: request.request.draftId, state: phone.state(mayAnswer(), standing, steer) }
          }
          if (!receipts.makeRoom()) throw new Refusal('busy')
          const receipt: HostReceipt = { status: 'pending' }
          const task = phone.send(request.request, peer.client, guard, mayAnswer, standing, steer).then(result => {
            receipt.status = 'completed'
            if (result.status === 'refused') receipt.error = { code: 'unavailable', message: result.message }
            return result
          }).catch(() => { receipt.status = 'completed'; receipt.error = { code: 'unavailable', message: errors.unavailable }; throw new Refusal('unavailable') })
          receipts.record(peer.client.clientId, request.id, { digest, receipt, task })
          return task
        }
        case 'watcher-phone-stop-all': {
          if (!peer.watcherPhoneStop || !offers(peer, 'watcher-phone-stop-all')) throw new Refusal('invalid_request')
          const digest = createHash('sha256').update(JSON.stringify([request.op, request.confirmationId])).digest('hex')
          const previous = receipts.get(peer.client.clientId, request.id)
          if (previous) {
            if (previous.digest !== digest) throw new Refusal('invalid_request')
            await previous.task
            guard()
            if (previous.receipt.error) throw new Refusal(previous.receipt.error.code)
            const outcome = previous.receipt.watcherStop!
            return outcome.status === 'refused' ? outcome : { ...outcome, state: phone.state(mayAnswer(), standing, steer) }
          }
          if (!receipts.makeRoom()) throw new Refusal('busy')
          const receipt: HostReceipt = { status: 'pending' }
          const task = phone.stop(request.confirmationId, peer.client, guard, mayAnswer, standing, steer).then(result => {
            receipt.watcherStop = result.status === 'refused' ? result : { status: 'ok', results: result.results }
            receipt.status = 'completed'
            return result
          }).catch(() => {
            receipt.status = 'completed'; receipt.error = { code: 'unavailable', message: errors.unavailable }
            throw new Refusal('unavailable')
          })
          receipts.record(peer.client.clientId, request.id, { digest, receipt, task })
          return task
        }
        case 'watcher-phone-answer': {
          const { target, command: input } = request.request
          // Receipt replay comes before fresh-card admission, retaining the authenticated user and exact target.
          const result = await command(peer, { ...request, op: 'command', command: input }, target)
          guard()
          if (result.error) throw new Refusal('unavailable')
          return phone.get(mayAnswer(), standing, steer)
        }
      } })()
      // The machines line goes on every page an answer carries, Stop all's included: the iPhone takes that page whole.
      const paged = answerWithMachines(peer, answer)
      // Stop all's result keeps a row for every thread its confirmation listed, so a phone hears which it could not stop.
      return request.op === 'watcher-phone-stop-all' ? stopResultWithoutProviders(paged, scopeOf(peer)) : watcherFor(peer, paged)
    }
    if ('threadId' in request && request.threadId && hiddenThread(peer, request.threadId)) throw new Refusal('forbidden')
    if ('request' in request && request.request && 'threadId' in request.request && hiddenThread(peer, request.request.threadId as string)) throw new Refusal('forbidden')
    switch (request.op) {
      case 'hello': {
        await options.watcherDesktops?.refresh()
        // Whether this client is a desktop is read afresh: the launch script may have recorded it since the socket opened.
        if (tailnet || connect) {
          await tailnet?.desktops.refresh().catch(() => undefined)
          peer.desktop = isDesktop(peer.client.clientId)
          if (!admits(peer.client.clientId)) throw new Refusal('forbidden', phonesOffMessage())
        }
        const accepted = new Set(request.accepts ?? [])
        peer.frames.setClientLiveness(accepted.has('client-liveness'))
        peer.messageAliases = accepted.has('message-aliases')
        peer.afterSeq = request.afterSeq ?? Number.MAX_SAFE_INTEGER; peer.deltas = accepted.has('detail-delta')
        peer.catalogRevisions = accepted.has('model-catalog-revision')
        peer.activitySummaries = accepted.has('activity-summaries')
        peer.retiredTerminals = accepted.has('terminals')
        // A phone with an Owlets tab of its own is shown the owlets (ADR-0213); any other is shown none.
        peer.owlets = accepted.has('owlets') && offers(peer, 'owlets')
        peer.watcherPhone = accepted.has('watcher-phone') && offers(peer, 'watcher-phone')
        // A provider is sent to this client only once its hello says it knows the provider (#1107).
        peer.unknownProviders = providersUnknownTo(request.accepts)
        peer.unknownKey = [...peer.unknownProviders].sort().join(',')
        for (const id of [...peer.observed]) if (hiddenThread(peer, id)) { peer.observed.delete(id); peer.held.delete(id); peer.opening.delete(id); peer.stepWindows?.delete(id) }
        if (peer.selectedThreadId && hiddenThread(peer, peer.selectedThreadId)) { peer.selectedThreadId = null; peer.editingThreadId = null }
        if (peer.watcherPhone) await observe()
        // Read answer policy after any async `observe()` so a policy change during handshake is reflected immediately (ADR-0025:158).
        const canAnswer = options.mayAnswer?.(peer.client) ?? false
        const peerFeatures = featuresFor(peer, canAnswer)
        const offered = new Set(peerFeatures)
        peer.clientUpdates = accepted.has('client-updates') && offered.has('client-updates')
        peer.clientUpdateNotListed = peer.clientUpdates && accepted.has('client-update-not-listed') && offered.has('client-update-not-listed')
        // Shell pushes carry only the thread records that changed since the last one, measured from a fresh start (#996).
        peer.threadRecords = accepted.has('changed-thread-records') && offered.has('changed-thread-records') ? new ThreadRecordsBroadcast() : undefined
        // The records this answer lists whole become the base the first push is measured from (ADR-0028, November 1 amendment).
        peer.replyThreadRecords = peer.threadRecords !== undefined && accepted.has('reply-thread-records') && offered.has('reply-thread-records')
        // A command's answer carries only the records that changed, measured from what those pushes and answers left held.
        peer.commandThreadRecords = peer.threadRecords !== undefined && accepted.has('command-changed-thread-records') && offered.has('command-changed-thread-records')
        // Shell pushes leave out the parts the last push written held, measured with the thread records from a fresh start.
        peer.keptParts = peer.threadRecords !== undefined && accepted.has('kept-parts') && offered.has('kept-parts'); peer.keptBase = null
        peer.providerModeLists = accepted.has('provider-mode-lists') && offered.has('provider-mode-lists')
        peer.settledOnRequest = accepted.has('settled-threads-on-request') && offered.has('settled-threads-on-request')
        peer.threadWords = accepted.has('thread-words') && offered.has('thread-words')
        peer.usableModels = accepted.has('usable-models') && offered.has('usable-models')
        // A hello again keeps where each window stands; one that no longer accepts the feature is sent whole threads.
        peer.stepWindows = accepted.has('step-window') && offered.has('step-window') ? peer.stepWindows ?? new Map() : undefined
        peer.pictureEdges = accepted.has('thread-media-edge') && offered.has('thread-media-edge')
        // A read counts toward the observe after it only with deltas, which carry the revision it moved to (#1990).
        peer.readHeld = peer.deltas && accepted.has('detail-read-held') && offered.has('detail-read-held')
        peer.readAhead.clear()
        // Summaries win over cut bodies: a client that asks for both reads summaries, as it did before cut bodies.
        peer.activityBodies = !peer.activitySummaries && accepted.has('activity-bodies') && offered.has('activity-bodies')
        peer.watcherPhoneStop = peer.watcherPhone && accepted.has('watcher-phone-stop-all') && offered.has('watcher-phone-stop-all')
        peer.watcherPhoneManage = peer.watcherPhone && accepted.has('watcher-phone-manage') && offered.has('watcher-phone-manage')
        peer.watcherPhoneSteer = peer.watcherPhone && accepted.has('watcher-phone-steer') && offered.has('watcher-phone-steer')
        peer.watcherPhoneMachines = peer.watcherPhone && accepted.has('watcher-phone-machines') && offered.has('watcher-phone-machines')
        peer.watcherPhoneMachinesRead = peer.watcherPhoneMachines && accepted.has('watcher-phone-machines-read') && offered.has('watcher-phone-machines-read')
        // Watcher's box keeps its changes' outcomes under management's receipts, so it rides with management.
        peer.watcherPhoneComposer = peer.watcherPhoneManage && accepted.has('watcher-phone-composer') && offered.has('watcher-phone-composer')
        // Watcher kept sub-parts and conversation deltas ride on kept-parts's thread-record revision chain.
        peer.watcherPhoneParts = peer.watcherPhone && peer.keptParts && accepted.has('watcher-phone-parts') && offered.has('watcher-phone-parts')
        peer.watcherPhoneReceiptDeltas = peer.watcherPhoneParts && accepted.has('watcher-phone-receipt-deltas') && offered.has('watcher-phone-receipt-deltas')
        peer.watcherReads = accepted.has('watcher-reads') && offered.has('watcher-reads'); peer.answerReceipts = accepted.has('answer-receipts') && offered.has('answer-receipts')
        // A hello starts what progress pushes are measured from afresh: the next projection goes whole.
        peer.watcherProgress = peer.watcherReads && accepted.has('watcher-progress') && offered.has('watcher-progress'); watcherWritten.delete(peer)
        peer.usageHistory = accepted.has('usage-history') && offered.has('usage-history')
        peer.usageMuseOpenCode = accepted.has('usage-muse-opencode') && offered.has('usage-muse-opencode')
        peer.usageAntigravity = accepted.has('usage-antigravity') && offered.has('usage-antigravity')
        peer.hostUpdate = accepted.has('host-update') && offered.has('host-update')
        peer.delegationViews = accepted.has('delegation-views') && offered.has('delegation-views')
        peer.coordinationViews = accepted.has('thread-coordination-views') && offered.has('thread-coordination-views')
        peer.checkQueueViews = accepted.has('check-queue-views') && offered.has('check-queue-views')
        peer.runsElsewhere = accepted.has('detached-runs-elsewhere') && offered.has('detached-runs-elsewhere')
        followRunsElsewhere()
        peer.meshySpendingAsked = accepted.has('plugin-meshy-spending')
        peer.meshySpending = peer.meshySpendingAsked && offered.has('plugin-meshy-spending')
        peer.elevenLabsSpendingAsked = accepted.has('plugin-elevenlabs-spending')
        peer.elevenLabsSpending = peer.elevenLabsSpendingAsked && offered.has('plugin-elevenlabs-spending')
        peer.meshyModelsAsked = accepted.has('plugin-meshy-models')
        peer.meshyModels = peer.meshyModelsAsked && offered.has('plugin-meshy-models')
        peer.elevenLabsSoundsAsked = accepted.has('plugin-elevenlabs-sounds')
        peer.elevenLabsSounds = peer.elevenLabsSoundsAsked && offered.has('plugin-elevenlabs-sounds')
        // Only a phone reads a USDZ: a desktop that accepts this as well is not a phone for it (Sol on ticket 7).
        peer.meshyPhone = accepted.has('plugin-meshy-phone') && offered.has('plugin-meshy-phone') && isPhonePeer(peer)
        // Accepted here; pushed only once the desktop says it wants them, so a desktop with its switch off costs no side call.
        peer.nextPrompts = accepted.has('next-prompts') && offered.has('next-prompts') ? { wanted: peer.nextPrompts?.wanted ?? false } : undefined
        // A desktop that shows this host's browser pages (ADR-0198). A hello again that still accepts it keeps the pages it
        // watches; one that no longer does ends them and is sent no more.
        if (accepted.has('browser') && offered.has('browser')) peer.browserWatches ??= new Map()
        else endWatches(peer)
        // A desktop that takes this host's threads' messages for its Watcher.
        if (accepted.has('watcher-tell') && offered.has('watcher-tell') && options.tellWatcher) {
          const tellPeer = peer
          peer.tellWatcher ??= { clientId: peer.client.clientId,
            push: (askId, ask) => !tellPeer.frames.isClosed && authenticated(tellPeer) && push(tellPeer, { v: 1, event: 'watcher-tell-ask', askId, ask }) }
          // A READY TO MERGE (#2229) goes only to a desktop that said it reads one.
          peer.tellWatcher.ready = accepted.has('watcher-ready') && offered.has('watcher-ready')
          options.tellWatcher.desktopConnected(peer.tellWatcher)
        }
        // A desktop that relays this host's delegations to other machines (#1316): asks go to it from now on.
        if (accepted.has('delegation-relay') && offered.has('delegation-relay') && options.delegationRelay) {
          const relayPeer = peer
          // A desktop that also accepted `delegation-relay-send` is pushed second briefs too (#1316 part 2).
          const sends = accepted.has('delegation-relay-send') && offered.has('delegation-relay-send')
          // And one that accepted `delegation-branch-starts` is pushed starts from a thread's branch, and checks (#1316 part 2).
          const branches = accepted.has('delegation-branch-starts') && offered.has('delegation-branch-starts')
          peer.delegationRelay ??= { clientId: peer.client.clientId, sends, branches,
            push: (askId, ask) => !relayPeer.frames.isClosed && authenticated(relayPeer) && push(relayPeer, { v: 1, event: 'delegation-relay-ask', askId, ask }) }
          // Told once this hello's answer has gone, so the asks a reconnect reads again reach a desktop that knows the feature.
          const relay = options.delegationRelay, handle = peer.delegationRelay
          setImmediate(() => { if (!relayPeer.frames.isClosed) relay.desktopConnected(handle) })
        }
        // A desktop that asks this host for delegations for threads on other machines (#1316 part 2): their news goes to it.
        if (accepted.has('delegation-remote') && offered.has('delegation-remote') && options.delegationRemote) {
          const remotePeer = peer
          peer.delegationRemote ??= { clientId: peer.client.clientId,
            push: (caller, news, replies) => !remotePeer.frames.isClosed && authenticated(remotePeer)
              && push(remotePeer, { v: 1, event: 'delegation-remote-news', caller, news, ...replies.length ? { replies: [...replies] } : {} }) }
          options.delegationRemote.desktopConnected(peer.delegationRemote)
        }
        // A recorded desktop that relays cross-machine parent coordination (`thread-coordination-relay`, ADR-0216 Slice 3).
        if (accepted.has('thread-coordination-relay') && offered.has('thread-coordination-relay') && options.coordinationRelay) {
          const coordPeer = peer
          peer.coordinationRelay ??= {
            clientId: peer.client.clientId,
            pushAsk: (askId, ask) => !coordPeer.frames.isClosed && authenticated(coordPeer)
              && push(coordPeer, { v: 1, event: 'coordination-relay-ask', askId, ask }),
            pushRemoteNews: payload => !coordPeer.frames.isClosed && authenticated(coordPeer)
              && push(coordPeer, {
                v: 1,
                event: 'coordination-remote-news',
                callerThreadId: payload.callerThreadId,
                callerHostId: payload.callerHostId,
                news: payload.news,
                ...(payload.replies?.length ? { replies: [...payload.replies] } : {}),
                ...(payload.exchange ? { exchange: payload.exchange } : {}),
              }),
          }
          options.coordinationRelay.desktopConnected(peer.coordinationRelay)
        } else if (peer.coordinationRelay) {
          options.coordinationRelay?.desktopGone(peer.coordinationRelay)
          peer.coordinationRelay = undefined
        }
        const phoneAccess = peer.desktop ? options.phoneAccess?.() : undefined
        return { hostId, clientId: peer.client.clientId, shell: shell(peer, undefined, false, canAnswer), capabilities: { mayAnswer: canAnswer }, sottoVersion, features: peerFeatures,
          ...about(), ...(phoneAccess ? { phoneAccess } : {}), ...events(peer, peer.afterSeq) }
      }
      // A client reading the shell whole holds its threads afresh, so the next push lists every record (#996).
      // One that accepted `reply-thread-records` holds this answer's records instead, once it is written (`onMessage`).
      case 'shell': if (!peer.replyThreadRecords) peer.threadRecords?.reset(); return shell(peer)
      case 'settled-threads': {
        if (!peer.settledOnRequest) throw new Refusal('invalid_request')
        // The phone's own form of every thread, of which those its list leaves out are read a page at a time.
        const whole = shell(peer, service.shell(), true), held = heldBack(peer, whole)
        // A search also finds the settled threads whose words hold it, for a phone that accepted thread-words and can quote them.
        const said = request.query?.trim() && peer.threadWords ? await threadWordsFor(request.query) : null
        const found = said ? new Set(said.found.map(match => match.threadId)) : undefined
        return settledPage(whole.host.threads.filter(thread => held.has(thread.id) && !thread.delegatedBy), whole.host.projects, { ...request, found }) satisfies HostSettledThreadsPage
      }
      case 'detail': return windowedFor(peer, request.threadId, service.threadDetail(request.threadId))
      // Another `STEP_WINDOW_STEPS` steps above this client's window (ADR-0194). The thread's own window is widened first when
      // it holds no more, as Show earlier messages does on a desktop; the client reads the thread after this answer.
      case 'earlier-steps': {
        if (!peer.stepWindows) throw new Refusal('invalid_request')
        if (hiddenThread(peer, request.threadId)) throw new Refusal('forbidden')
        let detail = service.threadDetail(request.threadId)
        if (!detail) return null
        // Counted on what the phone is sent, as it places it, from where its window starts now, deltas included.
        const wanted = detailInStepWindow(forPeer(peer, detail)!, peer.stepWindows.get(request.threadId)?.start ?? null).cut.steps + STEP_WINDOW_STEPS
        let start = stepWindowStart(forPeer(peer, detail)!, wanted)
        // A thread of short turns may need its own window widened more than once to hold that many more steps.
        const holds = (read: AgentThreadDetail): number => detailInStepWindow(forPeer(peer, read)!, null).cut.steps
        for (let widened = 0; start === null && detail.earlierAvailable && holds(detail) < wanted && widened < EARLIER_STEP_WIDENINGS; widened++) {
          const before = detail.messages.length
          try { await service.command({ type: 'load-earlier-messages', threadId: request.threadId }, { clientId: peer.client.clientId, user: '', transport: 'socket' }) }
          catch { throw new Refusal('unavailable') }
          detail = service.threadDetail(request.threadId) ?? detail
          if (detail.messages.length <= before) break
          start = stepWindowStart(forPeer(peer, detail)!, wanted)
        }
        return windowedFor(peer, request.threadId, detail, start)
      }
      case 'activity-body': {
        // One record whole, for the row a desktop opened (ADR-0025, October 18 amendment); a hidden thread was refused above.
        // Its visuals are already gone: a record carries none. It is read without copying, and only serialized here.
        if (!peer.activityBodies || !offers(peer, 'activity-bodies')) throw new Refusal('invalid_request')
        const record = service.threadActivity ? service.threadActivity(request.threadId, request.activityId)
          : service.threadDetail(request.threadId)?.activities?.find(item => item.id === request.activityId) ?? null
        return record ? stripAgentSteps(record) : null
      }
      case 'check-answer': {
        if (!offers(peer, 'answer-check') || !service.checkRequestAnswer) throw new Refusal('invalid_request')
        if (!options.mayAnswer?.(peer.client)) throw new Refusal('forbidden')
        try { await service.checkRequestAnswer(request.answer, peer.client) }
        catch (error) {
          throw error instanceof RequestAnswerCheckRefusal ? new Refusal(error.hostCode, error.message) : new Refusal('unavailable')
        }
        if (!authenticated(peer)) throw new Refusal('unauthenticated')
        if (!options.mayAnswer?.(peer.client)) throw new Refusal('forbidden')
        return shell(peer)
      }
      case 'events': return events(peer, request.afterSeq, request.threadId)
      case 'receipt': {
        const receipt = receipts.get(peer.client.clientId, request.commandId)?.receipt ?? { status: 'unknown' as const }
        // The coordinator's receipt survives a host restart. Only acceptance of this authenticated
        // client's exact native attempt and original questions can complete its retained answer.
        if (request.answer) {
          const target = request.answer
          if (acceptedAnswer(peer, request.commandId, target)) {
            peer.answerWatches.delete(request.commandId)
            return { status: 'completed', answerDelivered: true, acceptedAnswer: { ...target, decisionId: request.commandId } }
          }
          // Registration and the acceptance check are synchronous, so a late publish cannot fall
          // between a negative response and its watch. Old clients never ask for this push.
          if (peer.answerReceipts) {
            peer.answerWatches.set(request.commandId, target)
            while (peer.answerWatches.size > 512) peer.answerWatches.delete(peer.answerWatches.keys().next().value!)
          }
        }
        return receipt
      }
      case 'observe': {
        // Only a thread this client does not hold is sent whole: one it holds is kept current by the pushes that follow
        // it. The service publishes a newly observed thread whole as it is observed, and that copy is the one sent.
        peer.shown = request.shown !== false
        setObserved(peer, request.threadIds)
        const owed = [...peer.observed].filter(id => !peer.held.has(id))
        for (const id of owed) peer.opening.add(id)
        try { await observe() } catch (error) { for (const id of owed) peer.opening.delete(id); throw error }
        for (const id of owed) {
          if (!peer.opening.has(id)) continue
          await peer.frames.drained(); if (peer.frames.isClosed) break
          if (!peer.opening.has(id)) continue
          // A copy still waiting is sent now in its place, so the thread is neither read again nor sent twice.
          // One older than a read the client made since is not offered: the thread as it is now is compared instead.
          const read = peer.readAhead.get(id)
          const offered = read && waiting.get(id) && waiting.get(id)!.revision < read.revision ? undefined : waiting.get(id)
          const whole = offered ?? service.threadDetail(id)
          if (offered) peer.sentAhead.add(offered)
          if (!holdAsRead(peer, id, whole)) sendWhole(peer, id, whole)
        }
        await peer.frames.drained()
        return null
      }
      case 'command': return command(peer, request)
      case 'git-refs':
        if (!service.gitRefs) throw new Refusal('invalid_request')
        try { return await service.gitRefs(request.request) } catch { throw new Refusal('unavailable') }
      case 'git-changed-files':
        if (!service.gitChangedFiles) throw new Refusal('invalid_request')
        try { return await service.gitChangedFiles(request.request) } catch { throw new Refusal('unavailable') }
      case 'git-pull-request': {
        if (!service.gitPullRequest) throw new Refusal('invalid_request')
        let read: Awaited<ReturnType<NonNullable<HostService['gitPullRequest']>>>
        try { read = await service.gitPullRequest(request.request) } catch (error) { throw new Refusal('unavailable', undefined, pullRequestReadFailureOf(error)) }
        // Each reading goes with an ID of its own, which a confirmation receipt this client asks for names, so the receipt
        // stands for the reading the client shows, whatever other reads finished after it (#1691).
        const readId = read && !isPullRequestLimited(read) ? confirmations.read(peer.client.clientId, request.request.threadId, read.url, read.headId) : undefined
        return read && readId ? { ...read, readId } : read
      }
      case 'git-pull-request-list':
        if (!service.gitPullRequestList) throw new Refusal('invalid_request')
        try { return await service.gitPullRequestList(request.request) } catch (error) { throw new Refusal('unavailable', undefined, pullRequestReadFailureOf(error)) }
      // A receipt for the merge, close or auto-merge this client is about to send (#1691). Pairing is enough to ask: it is
      // evidence of a second step, not a grant, and answers no permission.
      case 'pull-request-confirmation': {
        if (!offers(peer, 'pull-request-confirmation')) throw new Refusal('invalid_request')
        const issued = confirmations.issue(peer.client.clientId, request.request)
        if (!issued.ok) throw new Refusal('forbidden', issued.message)
        return issued.receipt
      }
      case 'host-folders':
        if (!service.hostFolders) throw new Refusal('invalid_request')
        try { return await service.hostFolders(request.request) } catch { throw new Refusal('unavailable') }
      // A thread's Files, Changes and Agents (ADR-0025, October 5 amendment). Each answers as the desktop's own IPC does:
      // a Files or Changes refusal (a changed working folder, a path outside it) is an answer, not an error.
      case 'thread-files':
        if (!service.threadFiles) throw new Refusal('invalid_request')
        return toolRead(() => service.threadFiles!(request.request))
      case 'thread-file-preview':
        if (!service.threadFilePreview) throw new Refusal('invalid_request')
        // Up to 8 MiB of image as about 11 MB of base64: one at a time per peer, on the preview's guard.
        return oneAtATime(peer, () => toolRead(() => service.threadFilePreview!(request.request)))
      // A Markdown file a thread's message links to (ADR-0120, November 3 amendment): at most 512 KiB of text, one at a time per peer.
      case 'thread-file-link':
        if (!offers(peer, 'thread-file-links') || !service.threadFileLink) throw new Refusal('invalid_request')
        return oneAtATime(peer, () => toolRead(() => service.threadFileLink!(request.request)))
      // Where a linked file is, its preview, or one 4 MiB part of it for a download (ADR-0120, November 12 amendment): one at a time per peer.
      case 'thread-linked-file':
        if (!offers(peer, 'thread-linked-files') || !service.threadLinkedFile) throw new Refusal('invalid_request')
        return oneAtATime(peer, () => toolRead(() => service.threadLinkedFile!(request.request)))
      case 'thread-changes':
        if (!service.gitChanges) throw new Refusal('invalid_request')
        return toolRead(() => service.gitChanges!(request.request))
      case 'thread-changes-review':
        if (!service.gitReview) throw new Refusal('invalid_request')
        // Up to 2 MiB of patches, read by several Git runs: one at a time per peer, on the preview's guard.
        return oneAtATime(peer, () => toolRead(() => service.gitReview!(request.request)))
      case 'subagent-page':
        if (!service.subagentPage) throw new Refusal('invalid_request')
        return toolRead(() => service.subagentPage!(request.request))
      case 'subagent-assignments':
        if (!service.subagentAssignments) throw new Refusal('invalid_request')
        return toolRead(() => service.subagentAssignments!(request.request))
      case 'antigravity-swarm-read':
        if (!offers(peer, 'antigravity-swarm-board') || !service.antigravitySwarmRead) throw new Refusal('invalid_request')
        if (hiddenThread(peer, request.request.threadId)) throw new Refusal('forbidden')
        return toolRead(() => service.antigravitySwarmRead!(request.request))
      case 'antigravity-swarm-image':
        if (!offers(peer, 'antigravity-swarm-board') || !service.antigravitySwarmImage) throw new Refusal('invalid_request')
        if (hiddenThread(peer, request.request.threadId)) throw new Refusal('forbidden')
        return oneAtATime(peer, () => toolRead(() => service.antigravitySwarmImage!(request.request)))
      case 'start-handover':
        if (!offers(peer, 'thread-starts') || !service.startHandover) throw new Refusal('invalid_request')
        if (hiddenThread(peer, request.threadId)) throw new Refusal('forbidden')
        return toolRead(async () => ({ handover: await service.startHandover!(request.threadId) }))
      case 'thread-words': {
        if (!offers(peer, 'thread-words') || !service.threadWords) throw new Refusal('invalid_request')
        const read = await threadWordsFor(request.query)
        return read === null ? null : { found: read.found.filter(visibleTo(peer)) }
      }
      case 'thread-prompts':
        if (!offers(peer, 'thread-prompts') || !service.threadPrompts) throw new Refusal('invalid_request')
        if (hiddenThread(peer, request.threadId)) throw new Refusal('forbidden')
        return toolRead(() => service.threadPrompts!(request.threadId, request.beforeMessageId))
      case 'thread-delegations': {
        if (!offers(peer, 'agents-view') || !service.threadDelegations) throw new Refusal('invalid_request')
        if (hiddenThread(peer, request.threadId)) throw new Refusal('forbidden')
        // A delegated thread this peer is not sent is not named to it either.
        const read = await toolRead(() => service.threadDelegations!(request.threadId))
        return { ...read, threads: read.threads.filter(row => !hiddenThread(peer, row.thread) && !hiddenThread(peer, row.by)) }
      }
      // A recorded desktop's turn ended, which may have started a run here (#2749): this host looks again a few seconds later.
      case 'detached-runs-look':
        if (!offers(peer, 'detached-runs-elsewhere') || !takesRunsElsewhere(peer) || !service.lookForDetachedRuns) throw new Refusal('invalid_request')
        service.lookForDetachedRuns()
        return {}
      // Its user pressed Stop on a run this host reported: the host looks again and ends only the same process.
      case 'detached-run-elsewhere-stop': {
        if (!offers(peer, 'detached-runs-elsewhere') || !takesRunsElsewhere(peer) || !service.stopDetachedRunElsewhere) throw new Refusal('invalid_request')
        // The host ends only a run it reports now, as this desktop was sent it, after it looks again (`stopForeign`).
        return { error: await service.stopDetachedRunElsewhere(request.runId, request.mark) }
      }
      case 'host-facts': {
        if (!offers(peer, 'host-facts') || !service.hostFacts) throw new Refusal('invalid_request')
        try {
          const report = hostMachineReportSchema.parse(await service.hostFacts())
          if (!offers(peer, 'worker-swarms')) { delete report.workerCeiling; delete report.workerQueued }
          return report
        } catch { throw new Refusal('unavailable') }
      }
      case 'project-origins': {
        if (!offers(peer, 'project-origins') || !service.projectOrigins) throw new Refusal('invalid_request')
        let read: ProjectOrigins
        try { read = projectOriginsSchema.parse(await service.projectOrigins()) } catch { throw new Refusal('unavailable') }
        // A project of a provider this peer does not know is not named to it (#1107).
        return { projects: read.projects.filter(project => !unknownProviderProject(peer, project.projectId)) }
      }
      case 'project-setup': {
        if (!offers(peer, 'project-setup') || !service.setUpProject) throw new Refusal('invalid_request')
        // A setup that cannot finish answers its own plain words; only a failure to answer at all is a refusal.
        try { return projectSetupResultSchema.parse(await service.setUpProject(request.request)) } catch { throw new Refusal('unavailable') }
      }
      case 'delegation-views': {
        // Delegation's own record of one of this host's threads (#1310), read for a recorded desktop's window, never a reply.
        if (!offers(peer, 'delegation-views') || !service.delegationViews) throw new Refusal('invalid_request')
        const read = await toolRead(() => service.delegationViews!(request.threadId))
        let parsed: ReturnType<typeof delegationsReadSchema.parse>
        try { parsed = delegationsReadSchema.parse(read) } catch { throw new Refusal('unavailable') }
        // A thread this peer is not sent is not named to it here either, as its `delegations-changed` push and Watcher's
        // reads leave it out (#1107). A refused start names no thread and stays.
        const shown = (thread: string | undefined) => thread === undefined || !hiddenThread(peer, thread)
        return { ...parsed, delegations: parsed.delegations.filter(row => shown(row.thread)), received: parsed.received.filter(row => shown(row.thread)) }
      }
      case 'delegation-brief': {
        if (!offers(peer, 'delegation-views') || !service.delegationBrief) throw new Refusal('invalid_request')
        const brief = await toolRead(() => service.delegationBrief!(request.threadId))
        try { return delegationBriefSchema.parse(brief) } catch { throw new Refusal('unavailable') }
      }
      case 'next-prompts-wanted': {
        // The desktop's own switch (ADR-0173): while no connected desktop wants them, this host asks its providers nothing.
        if (!peer.nextPrompts) throw new Refusal('invalid_request')
        peer.nextPrompts.wanted = request.wanted
        return { wanted: request.wanted }
      }
      case 'desktop-defaults': {
        // A recorded desktop's new-thread default and worker roles (#1310): settings, never a grant. Whether they may be used
        // as sent is this host's `remote-answer` policy for that desktop, read at every delegated start.
        if (!offers(peer, 'host-delegation') || !service.desktopDefaults) throw new Refusal('invalid_request')
        if (request.defaults.workerCeiling !== undefined && !offers(peer, 'worker-swarms')) throw new Refusal('invalid_request')
        if (request.defaults.showEveryAgentPicture !== undefined && !offers(peer, 'every-agent-picture')) throw new Refusal('invalid_request')
        try { return desktopDefaultsReceiptSchema.parse(await service.desktopDefaults(request.defaults, peer.client)) } catch { throw new Refusal('unavailable') }
      }
      case 'plugin-account-copy': {
        // The one credential a client may send (ADR-0205, amending ADR-0025), and only a recorded desktop may: the list
        // of desktops is read again first, so one taken off it since its hello sends nothing more. The copy
        // is kept as that desktop's own. The answer says whether it was kept and never repeats what was sent; a failure
        // says nothing of it either.
        await options.watcherDesktops?.refresh().catch(() => undefined)
        if (!offers(peer, 'plugin-account-copies') || !service.keepPluginAccountCopy) throw new Refusal('invalid_request')
        // A mail account is kept only where this host's threads can read one, and ask before they do.
        if (isMailPlugin(request.copy.account.plugin) && !offers(peer, 'plugin-mail-copies')) throw new Refusal('invalid_request')
        // A Proton Mail account is never copied: its Bridge password is the desktop's Bridge's own.
        if (isBridgePlugin(request.copy.account.plugin)) throw new Refusal('invalid_request')
        // A Meshy or ElevenLabs account only to a desktop it said it keeps one for.
        if (request.copy.account.plugin === 'meshy' && !offers(peer, 'plugin-meshy-copies')) throw new Refusal('invalid_request')
        if (request.copy.account.plugin === 'elevenlabs' && !offers(peer, 'plugin-elevenlabs-copies')) throw new Refusal('invalid_request')
        try { return pluginAccountCopyReceiptSchema.parse(await service.keepPluginAccountCopy(request.copy, peer.client)) } catch { throw new Refusal('unavailable') }
      }
      case 'plugin-account-copy-remove': {
        await options.watcherDesktops?.refresh().catch(() => undefined)
        if (!offers(peer, 'plugin-account-copies') || !service.removePluginAccountCopy) throw new Refusal('invalid_request')
        try { return pluginAccountCopyRemovedSchema.parse(await service.removePluginAccountCopy(request.accountId, peer.client)) } catch { throw new Refusal('unavailable') }
      }
      case 'plugin-account-copies': {
        // Which accounts this desktop sent and when each was saved. The schema names no secret, so none can be listed.
        await options.watcherDesktops?.refresh().catch(() => undefined)
        if (!offers(peer, 'plugin-account-copies') || !service.pluginAccountCopies) throw new Refusal('invalid_request')
        try { return heldPluginAccountCopiesSchema.parse(await service.pluginAccountCopies(peer.client)) } catch { throw new Refusal('unavailable') }
      }
      case 'plugin-meshy-spending': {
        // What a recorded desktop counts its Meshy accounts spent, kept for the copies it sent and no other's, and
        // this host's own count for those copies in answer. Counts and account IDs, never a secret.
        await options.watcherDesktops?.refresh().catch(() => undefined)
        if (!offers(peer, 'plugin-meshy-spending') || !service.sharePluginMeshySpending) throw new Refusal('invalid_request')
        // A desktop recorded after its hello, as one being added is, is pushed spending from now on if it asked.
        if (peer.meshySpendingAsked) peer.meshySpending = true
        try { return spendingReportsSchema.parse(await service.sharePluginMeshySpending(request.reports, peer.client)) } catch { throw new Refusal('unavailable') }
      }
      case 'plugin-elevenlabs-spending': {
        // The same for its ElevenLabs accounts, each count in whole US cents.
        await options.watcherDesktops?.refresh().catch(() => undefined)
        if (!offers(peer, 'plugin-elevenlabs-spending') || !service.sharePluginElevenLabsSpending) throw new Refusal('invalid_request')
        if (peer.elevenLabsSpendingAsked) peer.elevenLabsSpending = true
        try { return spendingReportsSchema.parse(await service.sharePluginElevenLabsSpending(request.reports, peer.client)) } catch { throw new Refusal('unavailable') }
      }
      // A host thread's 3D models (the Meshy plan's ticket 6, part 2), for a recorded desktop's window: views by the host's
      // IDs, and removing the record of one whose files are gone, which the host looks at again first. Never a path.
      case 'plugin-meshy-models':
      case 'plugin-meshy-model':
      case 'plugin-meshy-model-remove': {
        // The list of desktops is read again first, as for a copy: a desktop recorded after its hello, as one being added
        // is, is pushed its news, and sent 3D models' lines, from now on if it asked.
        if (request.op === 'plugin-meshy-models') await options.watcherDesktops?.refresh().catch(() => undefined)
        // A phone reads one 3D model's view, and one thread's 3D models for the words and time its sheet shows
        // (`plugin-meshy-phone`; the Meshy plan's ticket 7): a thread it is shown, never every thread's. It removes none.
        if (request.op === 'plugin-meshy-model' && peer.meshyPhone && options.phoneModels) {
          try { return model3dViewOrNullSchema.parse(await options.phoneModels.view(request.request.id)) } catch { throw new Refusal('unavailable') }
        }
        if (request.op === 'plugin-meshy-models' && peer.meshyPhone && options.phoneModels) {
          const threadId = request.request.threadId
          if (threadId === undefined) throw new Refusal('invalid_request')
          if (hiddenThread(peer, threadId)) throw new Refusal('forbidden')
          try { return model3dListSchema.parse(await options.phoneModels.list(threadId)) } catch { throw new Refusal('unavailable') }
        }
        if (!offers(peer, 'plugin-meshy-models') || !service.pluginMeshyModels) throw new Refusal('invalid_request')
        if (peer.meshyModelsAsked && !peer.meshyModels) {
          peer.meshyModels = true
          // The threads it holds were sent without their 3D models' lines: each goes again whole, with them (Bug Bot on
          // #2617, L1).
          for (const id of [...peer.observed]) if (peer.held.has(id)) detail(peer, id)
        }
        const models = service.pluginMeshyModels
        try {
          if (request.op === 'plugin-meshy-models') return model3dListSchema.parse(await models.list(request.request.threadId))
          if (request.op === 'plugin-meshy-model') return model3dViewOrNullSchema.parse(await models.view(request.request.id))
          return model3dRemovalSchema.parse(await models.remove(request.request.id))
        } catch { throw new Refusal('unavailable') }
      }
      // A part of a 3D model's GLB, still picture or shape for a desktop, or of its still picture or USDZ for a phone (the
      // Meshy plan's ticket 7), on the same one-at-a-time guard as a picture: one large frame a socket.
      case 'plugin-meshy-model-bytes': {
        const phone = peer.meshyPhone === true && options.phoneModels !== undefined
        const models = phone ? options.phoneModels : offers(peer, 'plugin-meshy-models') ? service.pluginMeshyModels : undefined
        const part = request.request.part
        if (!models || (phone ? part !== 'still' && part !== 'usdz' : part === 'usdz')) throw new Refusal('invalid_request')
        if (peer.preview) throw new Refusal('busy')
        peer.preview = true
        try { return model3dHostBytesSchema.parse(await models.bytes(request.request, peer.client.clientId)) }
        catch { throw new Refusal('unavailable') } finally { peer.preview = false }
      }
      // A host thread's sounds (the plugins plan's slice 12, part 4b), for a recorded desktop's window: one sound's view by
      // the host's ID. Never a path.
      case 'plugin-elevenlabs-sound': {
        // Only for a desktop whose hello asked for sounds: one that did not is told nothing of them, words or bytes
        // (Sol's review). A desktop that asked at its hello but was recorded after it, as one being added is, has the list
        // of desktops read again first, and from this answer on is sent sounds' lines and pushed their news.
        if (peer.elevenLabsSoundsAsked !== true) throw new Refusal('invalid_request')
        const late = peer.elevenLabsSounds !== true
        if (late) await options.watcherDesktops?.refresh().catch(() => undefined)
        if (!offers(peer, 'plugin-elevenlabs-sounds') || !service.pluginElevenLabsSounds) throw new Refusal('invalid_request')
        if (late) {
          peer.elevenLabsSounds = true
          // The threads it holds were sent without their sounds' lines: each goes again whole, with them.
          for (const id of [...peer.observed]) if (peer.held.has(id)) detail(peer, id)
        }
        try { return soundViewOrNullSchema.parse(await service.pluginElevenLabsSounds.view(request.request.id)) } catch { throw new Refusal('unavailable') }
      }
      // A part of a sound's MP3, on the same one-at-a-time guard as a picture: one large frame a socket.
      case 'plugin-elevenlabs-sound-bytes': {
        if (peer.elevenLabsSounds !== true || !offers(peer, 'plugin-elevenlabs-sounds') || !service.pluginElevenLabsSounds) throw new Refusal('invalid_request')
        if (peer.preview) throw new Refusal('busy')
        peer.preview = true
        try { return soundHostBytesSchema.parse(await service.pluginElevenLabsSounds.bytes(request.request, peer.client.clientId)) }
        catch { throw new Refusal('unavailable') } finally { peer.preview = false }
      }
      case 'plugin-github-sign-in': {
        // Who this machine's gh is signed in as, for a recorded desktop's Plugins page. The list of desktops is read
        // again first, as for a copy. The schema names a state and a login, so nothing else of gh's can be answered.
        await options.watcherDesktops?.refresh().catch(() => undefined)
        if (!offers(peer, 'plugin-github-sign-in') || !service.pluginGitHubSignIn) throw new Refusal('invalid_request')
        try { return gitHubSignInSchema.parse(await service.pluginGitHubSignIn()) } catch { throw new Refusal('unavailable') }
      }
      case 'watcher-tell-answer': {
        // The desktop's answer to a thread's message for Watcher. An answer nobody waits for is dropped.
        if (!options.tellWatcher || !peer.tellWatcher) throw new Refusal('invalid_request')
        return { taken: options.tellWatcher.answered(peer.tellWatcher, request.askId, request.answer) }
      }
      case 'delegation-relay-answer': {
        // The relaying desktop's answer to an ask this host pushed it (#1316). An answer nobody waits for is dropped.
        if (!options.delegationRelay || !peer.delegationRelay) throw new Refusal('invalid_request')
        return { taken: options.delegationRelay.answered(peer.delegationRelay, request.askId, request.result) }
      }
      case 'delegation-relay-name': {
        // The name the relaying desktop saved for this host (#1316): words only, kept for the away refusal.
        if (!options.delegationRelay || !peer.delegationRelay) throw new Refusal('invalid_request')
        await options.delegationRelay.named(peer.delegationRelay, request.name)
        return { named: true }
      }
      case 'delegation-relay-news': {
        // A relayed delegation's outcome changed (#1316): the thread here that made it is told, as its hidden wake-up.
        if (!options.delegationRelay || !peer.delegationRelay) throw new Refusal('invalid_request')
        try { await options.delegationRelay.news(request.threadId, request.news, request.replies) } catch { throw new Refusal('unavailable') }
        return { told: true }
      }
      case 'delegation-remote-ask': {
        // A desktop's delegation here for a thread on another machine (#1316 part 2), admitted by this host's own delegation.
        if (!options.delegationRemote || !peer.delegationRemote) throw new Refusal('invalid_request')
        // Held as being admitted from the moment it is taken, before anything here waits, so a read by its retry key on
        // another socket meanwhile says it may still be made (#1316 review).
        const release = options.delegationRemote.hold(peer.client.clientId, request.ask)
        try {
          // Read again at every ask, not only at hello: a desktop the launch script no longer records is refused (#1316 review).
          await options.watcherDesktops?.refresh().catch(() => undefined)
          if (options.watcherDesktops?.has(peer.client.clientId) !== true) throw new Refusal('forbidden')
          // A check's place reserved once this connection closed is never held: its cleanup has already run (#1316 part 2).
          try { return { result: await options.delegationRemote.answer(peer.client.clientId, request.ask, () => !peer.gone.signal.aborted) } } catch { throw new Refusal('unavailable') }
        } finally { release() }
      }
      case 'coordination-views': {
        if (!offers(peer, 'thread-coordination-views') || !service.coordinationViews) throw new Refusal('invalid_request')
        if (hiddenThread(peer, request.threadId)) throw new Refusal('forbidden')
        const read = await toolRead(() => service.coordinationViews!(request.threadId))
        let parsed: ReturnType<typeof coordinationReadSchema.parse>
        try { parsed = coordinationReadSchema.parse(read) } catch { throw new Refusal('unavailable') }
        const shown = (row: (typeof parsed.sent)[number]) =>
          (row.peerProvider === null || !peer.unknownProviders.has(row.peerProvider))
          && (row.peerHostId !== undefined || !hiddenThread(peer, row.peerThreadId))
        return { ...parsed, sent: parsed.sent.filter(shown), received: parsed.received.filter(shown) }
      }
      case 'coordination-reply': {
        if (!offers(peer, 'thread-coordination-views') || !service.coordinationReply) throw new Refusal('invalid_request')
        if (hiddenThread(peer, request.threadId)) throw new Refusal('forbidden')
        const reply = await toolRead(() => service.coordinationReply!(request.threadId, request.exchangeId))
        try { return coordinationReplySchema.parse(reply) } catch { throw new Refusal('unavailable') }
      }
      case 'coordination-relay-answer': {
        if (!options.coordinationRelay || !peer.coordinationRelay) throw new Refusal('invalid_request')
        return { taken: options.coordinationRelay.answered(peer.coordinationRelay, request.askId, request.result) }
      }
      case 'coordination-relay-news': {
        if (!options.coordinationRelay || !peer.coordinationRelay) throw new Refusal('invalid_request')
        await options.watcherDesktops?.refresh().catch(() => undefined)
        if (options.watcherDesktops?.has(peer.client.clientId) !== true) throw new Refusal('forbidden')
        try { await options.coordinationRelay.receiveRelayNews(request.threadId, request.news, request.replies, request.exchange) } catch { throw new Refusal('unavailable') }
        return { told: true }
      }
      case 'coordination-remote-ask': {
        if (!options.coordinationRelay || !peer.coordinationRelay) throw new Refusal('invalid_request')
        await options.watcherDesktops?.refresh().catch(() => undefined)
        if (options.watcherDesktops?.has(peer.client.clientId) !== true) throw new Refusal('forbidden')
        try { return { result: await options.coordinationRelay.handleRemoteAsk(peer.client.clientId, request.ask, peer.gone.signal) } } catch { throw new Refusal('unavailable') }
      }
      case 'host-update': {
        // A host update the host runs on itself (ADR-0088): a recorded desktop that may answer, after its hello, and only
        // on a host that can. Failures are answers in the launch script's own words, never a refusal.
        await options.watcherDesktops?.refresh().catch(() => undefined)
        const { hostUpdate } = options
        if (!hostUpdate || !features.includes('host-update') || !peer.ready) throw new Refusal('invalid_request')
        if (!mayUpdate(peer)) throw new Refusal('forbidden')
        try {
          return await hostUpdate.run({ action: request.action, version: request.version, file: request.file, sha256: request.sha256 }, { owner: peer, gone: peer.gone.signal,
            onStep: next => { if (peer.hostUpdate && !peer.frames.isClosed && authenticated(peer)) push(peer, { v: 1, event: 'host-update-step', step: next }) } })
        } catch { throw new Refusal('unavailable') }
      }
      case 'branch-move': {
        // A branch move with a recorded desktop (ADR-0105 decision 8). Refusals are answers in plain words; only a failure to
        // run the step at all is the host's, and Git's own words never cross.
        await options.watcherDesktops?.refresh().catch(() => undefined)
        const { branchMoves } = options
        if (!branchMoves || !offers(peer, 'branch-moves') || !peer.ready) throw new Refusal('invalid_request')
        try { return await branchMoves.handle(request.request, peer, peer.gone.signal) } catch { throw new Refusal('unavailable') }
      }
      case 'thread-move': {
        // A thread moved here from another machine (#1178), for a recorded desktop, read again at every ask. Refusals are
        // answers in plain words; a step that cannot run at all is the host's, and the desktop asks again.
        await options.watcherDesktops?.refresh().catch(() => undefined)
        const { threadMoves } = options
        if (!threadMoves || !offers(peer, 'thread-move') || !peer.ready) throw new Refusal('invalid_request')
        if (request.request.action === 'keep' ? !offers(peer, 'thread-move-keep') : request.request.action !== 'start' && !offers(peer, 'thread-move-source')) throw new Refusal('invalid_request')
        try { return await threadMoves.handle(request.request, peer.client) } catch { throw new Refusal('unavailable') }
      }
      case 'usage-read':
        if (!offers(peer, 'usage-dashboard') || !service.usageRead) throw new Refusal('invalid_request')
        {
          // An earlier desktop's totals hold only the providers it can name, so it is read for those alone.
          const query = { ...request.query, providerIds: usageProvidersForPeer(peer, request.query.providerIds) }
          try { return usageForPeer(peer, usageLocalHostReadSchema.parse(await service.usageRead(query))) } catch { throw new Refusal('unavailable') }
        }
      case 'usage-refresh':
        if (!offers(peer, 'usage-dashboard') || !service.usageRefresh) throw new Refusal('invalid_request')
        {
          const providerIds = usageProvidersForPeer(peer, request.providerIds)
          const background = request.background === true && offers(peer, 'usage-background-refresh')
          try { return usageForPeer(peer, usageLocalHostReadSchema.parse(await (background ? service.usageRefresh(providerIds, true) : service.usageRefresh(providerIds)))) } catch { throw new Refusal('unavailable') }
        }
      case 'usage-clear':
        if (!offers(peer, 'usage-dashboard') || !service.usageClear) throw new Refusal('invalid_request')
        if (remoteUsageRefusal(request.op, options.mayAnswer?.(peer.client) ?? false)) throw new Refusal('forbidden')
        try { return usageLocalClearResultSchema.parse(await service.usageClear(request.request, peer.client)) } catch { throw new Refusal('unavailable') }
      case 'stage-attachment': {
        if (!service.stageAttachment) throw new Refusal('invalid_request')
        // Up to about 14 MB of base64 in, and 10 MiB held until it is kept: one at a time per peer, on the preview's guard.
        if (peer.preview) throw new Refusal('busy')
        peer.preview = true
        const bytes = Buffer.from(request.image.data, 'base64')
        try {
          return await service.stageAttachment({ name: request.image.name, mimeType: request.image.mimeType, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
            ...(request.image.dimensions ? { dimensions: request.image.dimensions } : {}) })
        }
        catch (error) {
          // An image refused for what it is says so; anything else is the host's failure to keep it.
          if (error instanceof RefusedImage) throw new Refusal('invalid_request', error.message)
          throw new Refusal('unavailable')
        } finally { peer.preview = false }
      }
      case 'stage-file-part': {
        if (!offers(peer, 'file-staging') || !service.stageAttachment) throw new Refusal('invalid_request')
        // A video larger than a file may be only to a client that accepted `video-staging`.
        if (isLargeVideoPart(request.part) && !offers(peer, 'video-staging')) throw new Refusal('invalid_request', HOST_CANNOT_STAGE_VIDEOS)
        // Up to about 11 MB of base64 in, one part at a time per socket on the preview's guard, and at most one upload
        // held per paired client across all its sockets.
        if (peer.preview) throw new Refusal('busy')
        peer.preview = true
        try {
          let file
          try { file = await uploads.receivePart(peer.client.clientId, request.part) }
          catch (error) { if (error instanceof FileUploadRefusal) throw new Refusal('invalid_request', error.message); throw new Refusal('unavailable') }
          if (!file) return null
          try {
            if ('bytes' in file) return await service.stageAttachment({ name: file.name, mimeType: file.mimeType, bytes: file.bytes })
            if (!service.stageAttachmentFile) throw new Refusal('unavailable')
            return await service.stageAttachmentFile({ name: file.name, mimeType: file.mimeType, path: file.path, checkedDigest: file.digest })
          }
          catch (error) {
            // A file refused for what it is says so; anything else is the host's failure to keep it.
            if (error instanceof RefusedImage) throw new Refusal('invalid_request', error.message)
            if (error instanceof Refusal) throw error
            throw new Refusal('unavailable')
          } finally { if ('path' in file) await unlink(file.path).catch(() => undefined) }
        } finally { peer.preview = false }
      }
      case 'file-upload-progress': {
        if (!offers(peer, 'video-staging')) throw new Refusal('invalid_request')
        const parts = uploads.progress(peer.client.clientId, request.uploadId)
        return parts === null ? null : { parts }
      }
      case 'attachment-content': {
        // Up to about 14 MB of base64: one at a time per peer, on the same guard as a preview.
        if (peer.preview) throw new Refusal('busy')
        peer.preview = true
        try {
          const content = await service.attachmentContent?.(request.digest) ?? null
          return content && { mimeType: content.mimeType, data: Buffer.from(content.bytes).toString('base64') }
        } finally { peer.preview = false }
      }
      // Only the client that started a sign-in reads it, sends its code or cancels it (ADR-0037).
      case 'hermes-sign-out': {
        if (peer.unknownProviders.has('hermes') || !signIns?.signOutHermes) throw new Refusal('forbidden')
        return signingIn(peer, request.op, async () => { await signIns.signOutHermes!(); return null })
      }
      case 'sign-in-start': {
        if (peer.unknownProviders.has(request.provider)) throw new Refusal('forbidden')
        return signingIn(peer, request.op, () => signIns!.start(request.provider, peer.client.clientId))
      }
      case 'sign-in-read': return signingIn(peer, request.op, () => signIns!.read(request.signInId, peer.client.clientId))
      case 'sign-in-code': return signingIn(peer, request.op, () => signIns!.code(request.signInId, peer.client.clientId, request.code))
      case 'sign-in-cancel': return signingIn(peer, request.op, () => { signIns!.cancel(request.signInId, peer.client.clientId); return null })
      case 'opencode-sign-in': return opencodeCall(peer, request.op, request.call)
      case 'preview':
        // Only a client that accepted `thread-media-edge` names an edge (ADR-0170, November 10 amendment).
        if (request.request.edge !== undefined && !peer.pictureEdges) throw new Refusal('invalid_request')
        if (peer.preview) throw new Refusal('busy')
        peer.preview = true
        try { return await service.attachmentPreview?.(request.request) ?? null } finally { peer.preview = false }
      // A picture an activity record names (ADR-0170), on the same one-at-a-time guard as a preview: one large frame a socket.
      case 'thread-media':
        if (!offers(peer, 'thread-media') || !service.threadMedia || request.request.edge !== undefined && !peer.pictureEdges) throw new Refusal('invalid_request')
        if (peer.preview) throw new Refusal('busy')
        peer.preview = true
        try { return await service.threadMedia(request.request) } finally { peer.preview = false }
      // A part of a video an activity record names (ADR-0170, part 4), on the same guard: one large frame a socket.
      case 'thread-media-part':
        if (!offers(peer, 'thread-media-video') || !service.threadMediaPart) throw new Refusal('invalid_request')
        if (peer.preview) throw new Refusal('busy')
        peer.preview = true
        try { return await service.threadMediaPart(request.request) } finally { peer.preview = false }
      case 'browser': return browserRequest(peer, request.request)
      // A part of a sent file, on the socket's one-at-a-time guard as a preview is, and one at a time for the paired client
      // across all its sockets (ADR-0131, October 25 amendment).
      case 'attachment-file': {
        if (!offers(peer, 'attachment-files') || !service.attachmentFile) throw new Refusal('invalid_request')
        const clientId = peer.client.clientId
        if (peer.preview || fileReads.has(clientId)) throw new Refusal('busy')
        peer.preview = true; fileReads.add(clientId)
        try { return await service.attachmentFile(request.request) } finally { peer.preview = false; fileReads.delete(clientId) }
      }
    }
  }
  const onMessage = (peer: Peer, text: string): void => {
    let raw: unknown
    try { raw = JSON.parse(text) } catch { peer.frames.close('json-parse-failed'); return }
    const now = Date.now()
    // The message budget is spent before the request is checked against the protocol, so a client sending more than its
    // budget is closed without the host checking what it sent (#2273). An unreadable request still spends it, so a client
    // cannot loop on one for free. Only an event page is paced instead, and only a request small enough to be one is
    // checked before it spends anything.
    const spendMessage = (): boolean => {
      if (now - peer.window > 1000) { peer.window = now; peer.count = 0 }
      if (++peer.count > MESSAGES_PER_SECOND) { peer.frames.close('rate-limit'); return false }
      return true
    }
    const eventPage = text.length <= EVENT_PAGE_REQUEST_MAX && typeof raw === 'object' && raw !== null && (raw as { op?: unknown }).op === 'events'
    if (!eventPage && !spendMessage()) return
    if (peer.inFlight >= 32) { peer.frames.close('in-flight-limit'); return }
    const parsed = hostRequestSchema.safeParse(raw)
    const envelope = parsed.success ? parsed.data : hostRequestEnvelopeSchema.safeParse(raw).data
    if (!envelope) { peer.frames.close('invalid-envelope'); return }
    let wait = 0
    if (eventPage && parsed.success) {
      if (now >= peer.pageWindow + 1000) { peer.pageWindow = now; peer.pages = 0 }
      if (peer.pages >= EVENT_PAGES_PER_SECOND) { peer.pageWindow += 1000; peer.pages = 0 }
      peer.pages++; wait = peer.pageWindow - now
    } else if (eventPage && !spendMessage()) return
    // A request from this session that the host cannot read, such as a client of a newer Sotto version
    // sending an operation or field this one does not know, is refused by its id rather than by closing
    // the socket: the client can then say what happened instead of reconnecting into the same refusal.
    if (!parsed.success) {
      if (envelope.session !== peer.session || !authenticated(peer)) { peer.frames.close(envelope.session !== peer.session ? 'session-mismatch' : 'unauthenticated'); return }
      peer.frames.send({ v: 1, id: envelope.id, ok: false, error: { code: 'invalid_request', message: errors.invalid_request } }); return
    }
    const request = parsed.data
    peer.inFlight++
    track((async () => {
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
      let response: HostResponse
      // The shell a hello, a shell read or a command answers with is encoded for this peer only here, just before it
      // is written, so what this connection was sent of the model catalog follows the order its frames go out in.
      let carried: WireShell | null = null
      // The records a hello or a shell read lists whole, which the next push is measured from once the answer is written.
      let seeded: ThreadRecordsSeed | undefined
      try {
        let result = await dispatch(peer, request)
        if (request.op === 'hello') {
          // Hello starts the client's picture afresh, so it carries the catalog whole whatever this connection was sent before.
          const hello = result as { shell: HostClientShell }
          peer.catalogSent = null; carried = withSeededRecords(wireShell(peer, hello.shell), seeded = seedRecords(peer, hello.shell)); result = { ...hello, shell: carried.state }
        } else if (request.op === 'shell') {
          carried = withSeededRecords(wireShell(peer, result as HostClientShell), seeded = seedRecords(peer, result as HostClientShell)); result = carried.state
        } else if (request.op === 'command') { carried = wireShell(peer, result as HostClientShell); result = withChangedRecords(peer, carried.state) }
        response = { v: 1, id: request.id, ok: true, result }
      }
      catch (error) {
        // Keep stack frames for diagnosis; error messages can contain provider bodies or received values.
        if (!(error instanceof Refusal)) console.error('socket-dispatch-failed', request.op, error instanceof Error ? error.stack?.split('\n').filter(line => /^\s+at /.test(line)).join('\n') : 'Non-Error exception')
        const code = error instanceof Refusal ? error.code : 'unavailable'; response = { v: 1, id: request.id, ok: false, error: { code, message: error instanceof Refusal ? error.message : errors[code], ...error instanceof Refusal && error.reason ? { reason: error.reason } : {} } }
      }
      // An answer that carries a shell gives the client a picture of its own, so the next shell push goes whatever it repeats.
      // So does one that carries Watcher's page: a phone shows the page it was answered with until a shell replaces it.
      if (carried || request.op.startsWith('watcher-phone-')) { peer.lastPushedShell = null }
      // Its page was stamped when it was read, so no later push reuses an older stamp: one would read as older than the page
      // the phone shows, and go unshown though it changed since (#2755). An answer without a page changes nothing here.
      const answeredPage = carried?.state.watcher?.observedAt ?? (request.op.startsWith('watcher-phone-') && 'result' in response ? pageTimeOf(response.result) : undefined)
      if (answeredPage !== undefined) peer.pageNewest = laterTime(peer.pageNewest, answeredPage)
      // A revocation while an operation was pending also denies its response.
      if (!authenticated(peer)) { peer.frames.send({ v: 1, id: request.id, ok: false, error: { code: 'unauthenticated', message: errors.unauthenticated } }); peer.frames.close('unauthenticated') }
      else if (deliver(peer, response, request.op === 'detail' ? 'thread' : request.op === 'activity-body' ? 'body' : request.op === 'preview' || request.op === 'thread-media' || request.op === 'thread-media-part' || request.op === 'plugin-meshy-model-bytes' || request.op === 'plugin-elevenlabs-sound-bytes' || request.op === 'attachment-content' || request.op === 'attachment-file' ? 'preview' : TOOL_READS.has(request.op) ? 'tool' : 'list', request.op)) {
        if (carried) recordCatalog(peer, carried)
        seeded?.commit()
        if (!response.ok) return
        if (request.op === 'detail' || request.op === 'earlier-steps') {
          // A thread read whole is held at that revision, and the deltas that follow it apply.
          const read = response.result as AgentThreadDetail | null
          if (read && peer.observed.has(request.threadId) && !peer.opening.has(request.threadId)) setHeld(peer, request.threadId, read.revision, read.activities)
          else if (read && request.op === 'detail' && peer.readHeld && !peer.stepWindows) readAheadOf(peer, request.threadId, read)
        } else if (request.op === 'hello' || (request.op === 'events' && !request.threadId)) {
          if (request.op === 'hello') peer.ready = true
          // The queue as it stands follows the hello's answer; each change follows it.
          if (request.op === 'hello' && peer.checkQueueViews) pushChecks(peer)
          if (request.op === 'hello' && peer.runsElsewhere) pushRunsElsewhere(peer)
          const latestSeq = (response.result as { latestSeq: number }).latestSeq
          peer.afterSeq = peer.afterSeq === Number.MAX_SAFE_INTEGER ? latestSeq : Math.max(peer.afterSeq, latestSeq)
        } else if (request.op === 'next-prompts-wanted') {
          // Every next prompt held now follows the answer that turned them on; each change follows it.
          pushNextPrompts(peer)
        } else if (request.op === 'watcher-read' && !request.request.call && peer.watcherProgress) {
          // A desktop that accepted `watcher-progress` holds the projection a scope read answers with, in the order of its
          // frames, so the next push is measured from it. A refusal carries no projection and leaves what it holds.
          const read = response.result as Partial<WatcherHostProjection> | null
          if (read !== null && typeof read === 'object' && typeof read.revision === 'string' && Array.isArray(read.requests)) wroteWatcher(peer, read as WatcherHostProjection, watcherRecordOf(read as WatcherHostProjection))
        }
      }
      // A restart that went ahead waits for its own answer to be on the way before it stops this host (ADR-0088), whether or
      // not the answer could go. Only one restart runs at a time, so its answer is the only update-restarting there is.
      if (request.op === 'host-update' && request.action === 'restart' && response.ok && (response.result as { type?: unknown }).type === 'update-restarting') {
        await peer.frames.drained().finally(() => options.hostUpdate?.delivered())
      }
    })().finally(() => { peer.inFlight-- }))
  }
  const bearer = (request: IncomingMessage): string => /^Bearer ([A-Za-z0-9_.-]{1,2048})$/.exec(request.headers.authorization ?? '')?.[1] ?? ''
  const body = async (request: IncomingMessage): Promise<unknown> => {
    let size = 0; const chunks: Buffer[] = []
    for await (const chunk of request) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > 8192) throw new Refusal('invalid_request'); chunks.push(bytes) }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new Refusal('invalid_request') }
  }
  const respond = (response: ServerResponse, status: number, result: unknown): void => { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(result)) }
  /** What health and hello say about the host, each only when there is something to say. */
  const about = (): HostAbout => {
    const value = options.about?.() ?? {}
    return { ...(value.tailnetAddress ? { tailnetAddress: value.tailnetAddress } : {}), ...(value.startedBy ? { startedBy: value.startedBy } : {}) }
  }
  /** Revoking a client here closes its sockets at once, then tells the host. */
  const revoked = (clientId: string): void => {
    for (const peer of peers) if (!authenticated(peer)) peer.frames.close('unauthenticated')
    options.onRevoked?.(clientId)
  }
  const server = createServer((request, response) => {
    track((async () => {
      try {
        if (closing) throw new Refusal('unavailable')
        // A question's page (ADR-0085) is opened by its token alone, in a browser that holds no session, and its own
        // requests carry the page's origin; the token is the only thing that admits them, and only to that page.
        if (QUESTION_PAGE_PATH.test((request.url ?? '').split('?')[0]!)) {
          spend('page', HTTP_BUDGETS.page)
          await serveQuestionPage(request, response, { target: token => service.questionPage?.(token), ownPort: () => { const own = server.address(); return own && typeof own !== 'string' ? own.port : undefined },
            opened: token => service.questionPageOpened?.(token) })
          return
        }
        if (request.headers.origin && !originAllowed(request.headers.origin, options.origins)) throw new Refusal('unauthenticated')
        if (request.method === 'GET' && request.url === '/v1/health') { const name = options.name?.()?.trim(); respond(response, 200, { ...descriptor, ...about(), status: 'ready', ...(name ? { name } : {}) }); return }
        if (request.method !== 'POST') throw new Refusal('invalid_request')
        if (request.url?.startsWith('/v1/admin/')) {
          if (options.admin === false) throw new Refusal('invalid_request')
          const token = Buffer.from(bearer(request)), expected = Buffer.from(adminToken)
          if (token.length !== expected.length || !timingSafeEqual(token, expected)) throw new Refusal('unauthenticated')
          spend('admin', HTTP_BUDGETS.admin)
          if (request.url === '/v1/admin/pairing-code') { respond(response, 200, { v: 1, hostId, ...pairing.issuePairingCode() }); return }
          if (request.url === '/v1/admin/phones' || request.url === '/v1/admin/phones-command') {
            if (!options.phones) throw new Refusal('invalid_request')
            if (request.url === '/v1/admin/phones') { adminPhonesRequest.parse(await body(request)); respond(response, 200, { v: 1, hostId, state: options.phones.get() }); return }
            const { command } = adminPhonesCommandRequest.parse(await body(request))
            respond(response, 200, { v: 1, hostId, ...await options.phones.command(command) }); return
          }
          // Names, ages, process IDs and Sotto thread IDs only: what holds each provider session, never what a thread said.
          if (request.url === '/v1/admin/held-sessions') {
            if (!options.heldSessions) throw new Refusal('invalid_request')
            adminHeldSessionsRequest.parse(await body(request))
            respond(response, 200, { v: 1, hostId, sessions: options.heldSessions() }); return
          }
          // Only here, on the listener the tailnet never reaches: a desktop turns its tailnet connections on or off over SSH.
          if (request.url === '/v1/admin/tailnet') {
            if (!options.phones) throw new Refusal('invalid_request')
            const input = adminTailnetRequest.parse(await body(request))
            respond(response, 200, { v: 1, hostId, ...await options.phones.tailnet(input) }); return
          }
          const input = adminClientRequest.parse(await body(request))
          if (request.url === '/v1/admin/revoke-client') { const wasPaired = await pairing.revoke(input.clientId); revoked(input.clientId); respond(response, 200, { v: 1, hostId, revoked: wasPaired }); return }
          else if (request.url === '/v1/admin/allow-answers' || request.url === '/v1/admin/deny-answers') {
            if (!pairing.list().some(client => client.clientId === input.clientId) || !options.setAnswers) throw new Refusal('invalid_request')
            options.setAnswers(input.clientId, request.url.endsWith('/allow-answers'))
            shellPublisher.publish(service.shell())
          } else throw new Refusal('invalid_request')
          respond(response, 200, { v: 1, hostId, ok: true }); return
        }
        if (request.url === '/v1/pair') {
          // A desktop never pairs here (ADR-0053), so with phones off nobody may.
          if (tailnet && !tailnet.phonesAdmitted()) throw new Refusal('forbidden', phonesOffMessage())
          const input = pairRequest.parse(await body(request))
          // This listener binds only loopback. Serve replaces this header with the device address;
          // direct connections use loopback's budget. Neither address grants client authority.
          const forwarded = request.headers['x-forwarded-for']
          const address = typeof forwarded === 'string' && isIP(forwarded) ? forwarded : request.socket.remoteAddress ?? 'loopback'
          const refund = spend('pair:' + address, HTTP_BUDGETS.pair)
          let paired: Awaited<ReturnType<PairedClients['redeem']>>
          try { paired = await pairing.redeem(input.code, input.name) } catch { throw new Refusal('unauthenticated') }
          refund()
          respond(response, 200, { v: 1, hostId, ...paired }); options.onPaired?.(paired.clientId); return
        }
        if (request.url === '/v1/revoke') {
          const clientId = pairing.verifyToken(bearer(request))
          if (!clientId) throw new Refusal('unauthenticated')
          spend('client:' + clientId, HTTP_BUDGETS.client)
          const wasPaired = await pairing.revoke(clientId)
          revoked(clientId)
          respond(response, 200, { v: 1, hostId, revoked: wasPaired }); options.onPeersChanged?.(); return
        }
        if (request.url === '/v1/session') {
          const clientId = pairing.verifyToken(bearer(request))
          if (!clientId) throw new Refusal('unauthenticated')
          spend('client:' + clientId, HTTP_BUDGETS.client)
          if (tailnet && !tailnet.phonesAdmitted()) {
            await tailnet.desktops.refresh().catch(() => undefined)
            if (!admits(clientId)) throw new Refusal('forbidden', phonesOffMessage())
          }
          const at = Date.now()
          respond(response, 200, { v: 1, hostId, clientId, session: pairing.signSession(clientId, at), expiresAt: new Date(at + SESSION_LIFETIME_MS).toISOString() }); return
        }
        throw new Refusal('invalid_request')
      } catch (error) {
        const code = error instanceof Refusal ? error.code : 'invalid_request'
        const message = code === 'busy' ? HOST_BUSY : error instanceof Refusal ? error.message : errors[code]
        respond(response, code === 'unauthenticated' ? 401 : code === 'forbidden' ? 403 : code === 'busy' ? 429 : 400, { v: 1, error: { code, message } })
      }
    })())
  })
  server.headersTimeout = 5000; server.requestTimeout = 10000; server.keepAliveTimeout = 1000
  const refuse = (stream: Duplex, status: string): void => { stream.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\n\r\n') }
  const full = (): boolean => closing || peers.size >= 32
  /** Opens a socket the upgrade was checked for: the session is valid and the listener admits its client. */
  const open = (stream: Duplex, head: Buffer, session: string, clientId: string, key: string, offered: boolean): void => {
    if (full()) { refuse(stream, '503 Service Unavailable'); return }
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    const deflate = offered && compresses(clientId)
    stream.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n' + (deflate ? 'Sec-WebSocket-Extensions: ' + DEFLATE_RESPONSE + '\r\n' : '') + '\r\n')
    const frames = new SocketFrames(stream, false, text => receive(text), { deflate })
    const receive = registerPeer(frames, session, clientId)
    frames.startHeartbeat()
    frames.feed(head)
  }
  const registerPeer = (frames: PeerTransport, session: string, clientId: string) => {
    const initialUnknown = providersUnknownTo(undefined)
    const peer: Peer = { unknownProviders: initialUnknown, unknownKey: [...initialUnknown].sort().join(','), hostUpdate: false, delegationViews: false, coordinationViews: false, retiredTerminals: false, gone: new AbortController(), usageHistory: false, usageMuseOpenCode: false, usageAntigravity: false, watcherPhone: false, watcherPhoneStop: false, watcherPhoneManage: false, watcherPhoneSteer: false, watcherPhoneMachines: false, watcherPhoneMachinesRead: false, watcherPhoneComposer: false, watcherPhoneParts: false, watcherPhoneReceiptDeltas: false, watcherReads: false, desktop: isDesktop(clientId), frames, client: identity(clientId), session, observed: new Set(), shown: true, held: new Map(), readHeld: false, readAhead: new Map(), opening: new Set(), sentAhead: new WeakSet<AgentThreadDetail>(), inFlight: 0, window: Date.now(), count: 0, pageWindow: 0, pages: 0, preview: false, ready: false, afterSeq: Number.MAX_SAFE_INTEGER, selectedThreadId: null, selectedProjectId: null, editingThreadId: null, messageAliases: false, deltas: false, clientUpdates: false, clientUpdateNotListed: false, activitySummaries: false, activityBodies: false, catalogRevisions: false, catalogSent: null, lastPushedShell: null, answerReceipts: false, answerWatches: new Map(), threadRecords: undefined }
    peers.add(peer)
    frames.onClose(() => {
      const info = frames.lastClose
      const inFlight = peer.inFlight, count = peer.count
      options.phoneSends?.ended(peer); peer.gone.abort(); peer.answerWatches.clear(); endWatches(peer); peers.delete(peer); followRunsElsewhere(); writingHeld.delete(peer); if (peer.delegationRelay) options.delegationRelay?.desktopGone(peer.delegationRelay); if (peer.tellWatcher) options.tellWatcher?.desktopGone(peer.tellWatcher); if (peer.delegationRemote) options.delegationRemote?.desktopGone(peer.delegationRemote); if (peer.coordinationRelay) options.coordinationRelay?.desktopGone(peer.coordinationRelay); if (!connected(peer.client.clientId)) uploads.leave(peer.client.clientId)
      if (info) { try { options.onDisconnect?.({ side: 'host', route: connect ? 'connect' : tailnet ? 'tailnet' : 'loopback', peerKind: isPhonePeer(peer) ? 'phone' : 'desktop', inFlight, count, ...info }) } catch { /* A listener's failure is its own. */ } }
      if (!closing) { track(observe().catch(() => undefined)); options.onPeersChanged?.() }
    })
    options.onPeersChanged?.()
    return (text: string) => onMessage(peer, text)
  }
  server.on('upgrade', (request, stream: Duplex, head: Buffer) => {
    stream.on('error', () => stream.destroy())
    const session = bearer(request), clientId = pairing.verifySession(session)
    const key = request.headers['sec-websocket-key']
    if (request.url !== '/v1/socket' || !clientId || request.headers['sec-websocket-version'] !== '13' || typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key) || (request.headers.origin && !originAllowed(request.headers.origin, options.origins))) { refuse(stream, '401 Unauthorized'); return }
    const offered = deflateOffered(request.headers['sec-websocket-extensions'])
    // Compression is settled at the upgrade or not at all, so a client offering it that this listener would not compress
    // for has the record read again first: the launch script may have recorded it as a desktop since the last read.
    if (admits(clientId) && !(offered && tailnet && !compresses(clientId))) { open(stream, head, session, clientId, key, offered); return }
    if (!tailnet) { refuse(stream, '403 Forbidden'); return }
    // A desktop the launch script recorded since this listener last read the record is let in; anyone else is not.
    void tailnet.desktops.refresh().catch(() => undefined).then(() => { if (admits(clientId)) open(stream, head, session, clientId, key, offered); else refuse(stream, '403 Forbidden') })
  })
  if (!connect) await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 0, '127.0.0.1', () => { server.removeListener('error', reject); resolve() }) })
  server.on('error', () => { console.error('host_listener_error') })
  const address = connect ?? server.address()
  if (!address || typeof address === 'string') throw new Error('The host listener did not receive a port.')
  // The descriptor is also the body of /v1/health: a client reads the host's Sotto version and features
  // there before it opens a session, so it never has to find out what the host supports by trying it.
  const descriptor: HostDescriptor = { v: 1, hostId, pid: process.pid, port: address.port, sottoVersion, features: [...features] }
  // While this listener serves Watcher's phone page, it says whether a phone that queued a follow-up for Watcher is still
  // paired and admitted, so the follow-up goes under that phone's guard as its own send would (#1229).
  const releasePhoneAdmission = features.includes('watcher-phone')
    ? service.watcherPhone?.useAdmission(clientId => options.ownClientsOnly && !pairing.isPaired(clientId) ? undefined : pairing.isPaired(clientId) && admits(clientId))
    : undefined
  /** Closes every socket whose session ended, and every phone's while phones are not admitted. */
  const dropRefused = (): void => { for (const peer of peers) if (!authenticated(peer)) peer.frames.close('unauthenticated'); else if (!admits(peer.client.clientId)) peer.frames.close('refused') }
  const expiry = setInterval(dropRefused, 1000)
  expiry.unref()
  const stopServing = (): void => {
    if (closing) return
    closing = true; clearInterval(expiry); unsubscribe(); unsubscribeDetails?.(); unsubscribeDelegations?.(); unsubscribeCoordination?.(); unsubscribeChecks?.(); unsubscribeRunsElsewhere?.(); unsubscribeSpending?.(); unsubscribeElevenLabsSpending?.(); unsubscribeModels?.(); unsubscribeSounds?.(); unsubscribePhoneModels?.(); unsubscribeBrowser?.(); unsubscribeNextPrompts?.(); releasePhoneAdmission?.(); shellPublisher.dispose(); detailPublisher.dispose(); waiting.clear()
    if (writingTimer) clearTimeout(writingTimer.timer)
    writingHeld.clear()
    server.removeAllListeners('request')
    server.removeAllListeners('upgrade')
    server.removeAllListeners('connection')
    server.on('connection', socket => socket.destroy())
    server.unref()
    // A closing peer no longer clears its threads from this listener's observations, so they are cleared here, or the
    // host would keep them loaded and shown with nobody watching (ADR-0046).
    const observing = [...peers].some(peer => peer.observed.size > 0)
    for (const peer of peers) peer.frames.close('server-stop')
    server.closeAllConnections()
    if (observing) track(service.command({ type: 'observe-threads', threadIds: [] }, { clientId: observationKey, user: '', transport: 'socket' }).catch(() => undefined))
  }
  return {
    descriptor, adminToken,
    openConnectStream(frames: PeerTransport, session: string) {
      const clientId = pairing.verifySession(session)
      if (!connect || !clientId || !admits(clientId) || full()) return null
      return registerPeer(frames, session, clientId)
    },
    /** Ends the host protocol while reserving its loopback port for pending cleanup. */
    stopServing,
    /** How many paired clients hold an open socket: the host's measure of a window being in front. */
    peers: (): number => peers.size,
    /** Whether a connected desktop wants this host's next prompts now (ADR-0173): until one does, no provider is asked for them. */
    nextPromptsWanted: (): boolean => [...peers].some(peer => peer.ready && peer.nextPrompts?.wanted === true && !peer.frames.isClosed),
    /** The paired clients holding an open socket now, each once. */
    connectedClients: (): string[] => [...new Set([...peers].map(peer => peer.client.clientId))],
    /**
     * Closes at once every socket whose client is no longer paired, after a revocation made outside this listener, and
     * every phone's while phones are not admitted, after phone access turned off with the listener staying up.
     */
    dropRevoked: dropRefused,
    close: async (): Promise<void> => {
      stopServing(); options.phoneSends?.flush()
      if (!connect) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      await Promise.allSettled([...operations]); await pairing.settled()
    },
  }
}
