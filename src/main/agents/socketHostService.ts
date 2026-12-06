import { i18n } from '@lingui/core'
import { msg, t } from '@lingui/core/macro'
import type { AgentThreadPrompts } from '../../shared/threadPrompts'
import type { AgentThreadWords } from '../../shared/threadWords'
import { startsThread } from '../../shared/threadStarts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { z } from 'zod'
import { watcherHostProjectionSchema, withWatcherProgress, type WatcherHostControl, type WatcherHostRead, type WatcherHostProjection, type WatcherRoomThreadInput } from '../../shared/watcherHost'
import { watcherRoomInputs } from './watcherRoomInput'
import { type WatcherIdentity, watcherResultFromHostV1, watcherToolSchemas } from '../../shared/watcher'
import { DEFLATE_OFFER, deflateAccepted, SocketFrames } from '../../host/socketFrames'
import type { SocketDisconnectEvent } from '../../host/socketDisconnects'
import { AGENT_MAX_VIDEO_BYTES, FILE_UPLOAD_MISMATCH, HOST_CANNOT_STAGE_FILES, HOST_CANNOT_STAGE_VIDEOS, isImageAttachment, VIDEO_TOO_LARGE, type AgentAttachmentFileUpload, PROVIDER_CONNECTION_NOTICES, PROVIDER_LABELS, providerConnectionNotice, agentAttachmentHandleSchema, agentThreadDetailResultSchema, agentAttachmentPreviewResultSchema, agentThreadMediaResultSchema, agentThreadMediaPartSchema, defaultAgentConfiguration, type AgentThreadMediaRequest, type AgentThreadMediaResult, type AgentThreadMediaPartRequest, type AgentThreadMediaPart, type AgentAttachmentContent, type AgentAttachmentHandle, type AgentAttachmentUpload, type AgentCommand, type AgentState, type AgentThreadDetail, type AgentThreadDetailDelta, type AgentThreadDetailUpdate, type AgentAttachmentPreviewRequest, type AgentAttachmentPreviewResult } from '../../shared/agents'
import { applyAgentThreadDetailDelta } from '../../shared/agentThreadDetail'
import type { StoredThreadEvent } from '../../shared/threadEvents'
import { gitRefsPageSchema, type GitRefsPage, type GitRefsRequest } from '../../shared/gitRefs'
import { gitChangedFilesSchema, type GitChangedFiles, type GitChangedFilesRequest } from '../../shared/gitChangedFiles'
import { gitPullRequestListResultSchema, gitPullRequestResultSchema, pullRequestConfirmationSchema, type GitPullRequestListRead, type GitPullRequestListRequest, type GitPullRequestRead, type GitPullRequestRequest, type PullRequestConfirmationRequest } from '../../shared/gitPullRequests'
import { hostFoldersResultSchema, type HostFoldersRequest, type HostFoldersResult } from '../../shared/hostFolders'
import { fileLinkPreviewSchema, fileListingSchema, filePreviewSchema, filesResultSchema, linkedFileSchema, type LinkedFile, type LinkedFileRequest, type FileLinkPreview, type FileLinkRequest, type FileListing, type FileListRequest, type FilePreview, type FileRequest, type FilesResult } from '../../shared/files'
import { gitListingSchema, gitReviewSchema, type GitChangeListing, type GitReview, type GitReviewRequest } from '../../shared/gitChanges'
import { subagentAssignmentsPageSchema, subagentPageSchema, type SubagentAssignmentsPage, type SubagentAssignmentsRequest, type SubagentPage, type SubagentPageRequest } from '../../shared/subagents'
import { antigravitySwarmBoardSchema, antigravitySwarmImageSchema, type AntigravitySwarmBoard, type AntigravitySwarmImage, type AntigravitySwarmImageRequest, type AntigravitySwarmReadRequest } from '../../shared/antigravitySwarm'
import { toolsResultSchema, type ToolListRequest, type ToolsResult } from '../../shared/tools'
import { hostSignInSchema, type HostSignIn } from '../../shared/hostProviders'
import { OPENCODE_HOST_ANSWERS, type OpenCodeHostAnswer, type OpenCodeHostCall } from '../../shared/opencodeSignIn'
import type { AgentModel, AgentThread, ProviderId } from '../../shared/agents'
import { immutableModels } from './activitySnapshots'
import { antigravityCatalogGeminiModel } from './antigravityModels'
import { CONNECT_FAILURES, WordedError, type FailureWords } from '../hosts/hostFailureWords'
import { createThreadReassembly, type ThreadReassembly } from '../../shared/threadReassembly'
import { noteThreadsReplaced } from '../../shared/threadListPatches'
import { commandFromProtocolV1, protocolAgentCommandSchema, protocolAgentStateSchema, managementCommandRefusal, LEGACY_MANAGEMENT_ALLOWED_COMMANDS, LEGACY_MANAGEMENT_UPDATE, hostAttachmentContentSchema, hostIsNewer, hostIsOlder, hostHealthFeatures, hostPairingSchema, hostSessionSchema, hostHelloSchema, hostEventPageSchema, hostResponseSchema, hostPushSchema, hostReceiptSchema, hostStartHandoverSchema, hostActivityBodySchema, hostThreadPromptsSchema, hostThreadWordsSchema, PROVIDER_HOST_FEATURES, HOST_FILE_PART_BYTES } from '../../shared/hostProtocol'
import { detachedRunElsewhereStopSchema, type DetachedRunElsewhere, type RunMark } from '../../shared/agentMonitoring'
import type { AgentActivity } from '../../shared/agentActivity'
import { hostBrowserResultSchemas, type HostBrowserFrame, type HostBrowserMethod, type HostBrowserRequest, type HostBrowserResult } from '../../shared/hostBrowser'
import type { BrowserEvent } from '../../shared/browser'
import type { HostFeature, HostAnswerTarget, HostHello, HostOperation, HostPairing, HostSession, HostResponse, HostPush, HostEventPage, HostReceipt, HostErrorCode } from '../../shared/hostProtocol'
import type { HostService, ClientIdentity, CoordinationRemoteNewsPayload, CoordinationViewsChange, DelegationViewsChange, RequestAnswerRecovery } from './hostService'
import { requestDraftProvider, requestDraftQuestions } from '../../shared/requestDrafts'
import { compareOwlHostTarget } from '../../shared/hostUpdates'
import { getReleaseTrack } from '../../shared/releaseTrack'
import { requestQuestionsDigest } from './requestDrafts'
import { version as sourceVersion } from '../../../package.json'
import { RetainedDraftStore, type RetainedDraft } from './retainedDraftStore'
import { heldProviderOfThread, heldProviderOfWatcherRequest, heldProviderRefusedBy, heldWatcherRefusal, rememberDormantProviderThreads, type DormantProviderThread } from './heldProviderGate'
import { heldProviderRefusal, heldProvidersOption, type HeldProviderNames, type HeldProviders } from '../../shared/heldProviders'
import { hostMachineReportSchema, type HostMachineReport } from '../../shared/hostFacts'
import { branchMoveStepTimeoutMs, type HostBranchMoveRequest } from '../../shared/branchMoves'
import type { HostThreadMoveRequest } from '../../shared/threadMoves'
import { HOST_UPDATE_ANSWER_DEADLINES_MS, hostUpdateAnswerSchema, type HostUpdateAnswer, type HostUpdateRequest } from '../../shared/hostSelfUpdate'
import type { HostUpdateStep } from '../../shared/hostUpdates'
import { projectOriginsSchema, projectSetupResultSchema, type ProjectOrigins, type ProjectSetupRequest, type ProjectSetupResult } from '../../shared/workerMachine'
import type { NextPromptEntry } from '../../shared/nextPrompt'
import { desktopDefaultsReceiptSchema, type DesktopDefaultsInput, type DesktopDefaultsReceipt } from '../../shared/desktopDefaults'
import { heldPluginAccountCopiesSchema, pluginAccountCopyReceiptSchema, pluginAccountCopyRemovedSchema, type HeldPluginAccountCopy, type PluginAccountCopy, type PluginAccountCopyReceipt, type PluginAccountCopyRemoved, spendingReportsSchema, type SpendingReport } from '../../shared/pluginAccountCopies'
import { gitHubSignInSchema, type GitHubSignIn } from '../../shared/plugins'
import { model3dHostBytesSchema, model3dListSchema, model3dRemovalSchema, model3dViewOrNullSchema, type HostModelViews, type Model3dHostNews, type Model3dListed } from '../../shared/models3d'
import { soundHostBytesSchema, soundViewOrNullSchema, type HostSoundViews, type SoundHostNews, type SoundView } from '../../shared/sounds'
import type { DelegationRelayAsk, DelegationRemoteAsk, RelayedReply } from '../../shared/delegationRelay'
import type { TellWatcherAnswer, WatcherTellPush } from '../../shared/tellWatcher'
import type { DelegationNews } from '../../shared/delegation'
import { delegationBriefSchema, delegationsReadSchema, type DelegationBrief, type DelegationsRead } from '../../shared/delegation'
import { coordinationReadSchema, coordinationReplySchema, type CoordinationExchangeView, type CoordinationNews, type CoordinationRead, type CoordinationReply } from '../../shared/threadCoordination'
import type { CoordinationRelayAsk, CoordinationRelayedReply, CoordinationRemoteAsk } from '../../shared/threadCoordinationRelay'
import type { CheckQueueEntry } from '../../shared/checkQueue'
import { reportsUsageLimits, USAGE_LIMIT_PROVIDERS, usageLocalClearRequestSchema, usageLocalClearResultSchema, usageLocalHostReadSchema, usageLocalQuerySchema, usageProviderIdSchema, usageProvidersBeforeAntigravity, usageProvidersBeforeMuse, type UsageLocalClearRequest, type UsageLocalClearResult, type UsageLocalHostRead, type UsageLocalQuery } from '../../shared/usageDashboard'

/** Answers read on every call, checked against schemas built once rather than on every call. */
const keepCatalogModel = (model: AgentModel): boolean => model.providerId !== 'antigravity' || antigravityCatalogGeminiModel(model.id)
const usageProviderIdsSchema = usageProviderIdSchema.array().max(usageProviderIdSchema.options.length)
const signInAnswerSchema = hostSignInSchema.nullable()
const fileListingResultSchema = filesResultSchema(fileListingSchema)
const filePreviewResultSchema = filesResultSchema(filePreviewSchema)
const fileLinkPreviewResultSchema = filesResultSchema(fileLinkPreviewSchema)
const linkedFileResultSchema = filesResultSchema(linkedFileSchema)
const gitListingResultSchema = toolsResultSchema(gitListingSchema)
const gitReviewResultSchema = toolsResultSchema(gitReviewSchema)

/**
 * Frozen placeholders for required `agentStateSchema` / `agentHostSnapshotSchema` fields that were named in `kept` or
 * `host.kept` on a shell push. Handing tiny placeholders (and omitting optional kept fields such as `skillCatalogs`,
 * `deliveries`, `projects`, `providers`) to `hostPushSchema.safeParse` mirrors `restoreCatalog`/`adoptCatalog`: Zod
 * validates only the ~2-3 KB delta that actually crossed the wire, and `restoreCertifiedParts` puts the already-validated
 * references back afterwards so object identity (`===`) stays intact downstream.
 */
const KEPT_PLACEHOLDER_CONFIGURATION = Object.freeze(defaultAgentConfiguration())
const KEPT_PLACEHOLDER_CREDENTIALS = Object.freeze({ reasoning: false, secure: false })
const KEPT_PLACEHOLDER_CAPABILITIES = Object.freeze({
  projects: false, threads: false, submit: false, observe: false, questions: false,
  permissions: false, interrupt: false, messageOrigin: false, reconcile: false,
})
const KEPT_EMPTY_ARRAY: readonly never[] = Object.freeze([])

/** Certified parsed parts from the last applied shell push, keyed by its thread-records revision. */
interface CertifiedPushedParts {
  readonly revision: number
  readonly rawTopKeys: ReadonlySet<string>
  readonly rawHostKeys: ReadonlySet<string>
  readonly rawLegacyManagement: boolean
  readonly hadLegacyAssignments: boolean
  readonly top: Readonly<Record<string, unknown>>
  readonly host: Readonly<Record<string, unknown>>
}

/** Plan produced before `hostPushSchema.safeParse` for a shell push, telling `restoreCertifiedParts` what to put back. */
interface PreparedShellPush {
  readonly rawTopKeys: ReadonlySet<string>
  readonly rawHostKeys: ReadonlySet<string>
  readonly rawLegacyManagement: boolean
  readonly hadLegacyAssignments: boolean
  readonly wireTop: Readonly<Record<string, unknown>>
  readonly wireHost: Readonly<Record<string, unknown>>
  readonly kept: readonly string[] | null
  readonly hostKept: readonly string[] | null
  readonly base: CertifiedPushedParts | null
  readonly projectsKept: boolean
}

/** Sets an own data property without invoking `Object.prototype.__proto__` setter semantics. */
function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
  else target[key] = value
}

/** Recursively freezes newly certified kept-part data once; skips already-frozen trees in O(1) on subsequent pushes. */
function freezePlainData(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) freezePlainData(value[index])
  } else {
    const record = value as Record<string, unknown>
    for (const key in record) if (Object.hasOwn(record, key)) freezePlainData(record[key])
  }
  Object.freeze(value)
}

/** Freezes all kept-eligible field values of a certified snapshot (excluding `host` on top and `threads`/`models` on host). */
function freezeCertifiedSnapshot(top: Record<string, unknown>, host: Record<string, unknown>): void {
  for (const key in top) if (key !== 'host' && Object.hasOwn(top, key)) freezePlainData(top[key])
  for (const key in host) if (key !== 'threads' && key !== 'models' && Object.hasOwn(host, key)) freezePlainData(host[key])
}

function mergeWireKeys(wire: Readonly<Record<string, unknown>>, kept: readonly string[], previous: ReadonlySet<string>): ReadonlySet<string> {
  const next = new Set<string>(kept)
  for (const key in wire) if (key !== 'kept' && Object.hasOwn(wire, key)) next.add(key)
  if (next.size === previous.size) {
    let same = true
    for (const key of next) if (!previous.has(key)) { same = false; break }
    if (same) return previous
  }
  return next
}

export const REMOTE_COMPOSE_UNSAVED = 'This host cannot save this draft yet. Your draft is kept on this computer and has not been saved on the host. Update the host.'
const REMOTE_SEND_UNCERTAIN = msg`This draft may already have been sent. Your copy is kept on this computer. Check the original thread before sending again.`

const COMPOSE_WIRE_LIMIT = 2
type TargetedCompose = Extract<AgentCommand, { type: 'compose' }> & { threadId: string }
type ComposeBatch = { command: TargetedCompose; draftId: string; commandId?: string; result: Promise<AgentState>;
  resolve(state: AgentState): void; reject(error: unknown): void }

/** `version_mismatch` is this client's own finding, never a code on the wire: the host speaks a protocol it cannot use. */
export class HostConnectionError extends Error {
  /** Sotto's words for it, when it is one of a connect's failures, so the row, Add host and an agent each say it their way. */
  readonly words?: FailureWords
  constructor(message: string | FailureWords, readonly code: HostErrorCode | 'disconnected' | 'version_mismatch', readonly commandId?: string, readonly pairingRequired = false) {
    super(typeof message === 'string' ? message : i18n._(message.saved))
    if (typeof message !== 'string') this.words = message
  }
}
/**
 * A request the host never answered, by where it stopped: never sent (no connection, or the socket would not take it),
 * the connection closed while it waited, or its deadline passed. Its code is `disconnected`, as before, so everything that
 * reads the code reads it as it did; only a caller that must know whether the host may have acted reads `stage`.
 */
export class HostRequestUnanswered extends HostConnectionError {
  constructor(message: string | FailureWords, readonly stage: 'unsent' | 'closed' | 'timeout', commandId?: string) { super(message, 'disconnected', commandId) }
}
/**
 * Why a host update step asked over the socket has no answer (ADR-0088): the host refused it, by its code; it never went;
 * the host answered with a failure of its own (`failed`: it could not run the step, or answered something this client
 * cannot read), so it may have acted on it; the connection closed before its answer; or its deadline passed.
 * `hostSelfUpdateRoute.ts` decides what each leads to.
 */
export type HostUpdateMiss = 'forbidden' | 'invalid_request' | 'version_mismatch' | 'busy' | 'unsent' | 'failed' | 'closed' | 'timeout'
export class HostUpdateMissed extends Error {
  constructor(readonly miss: HostUpdateMiss) { super('The host did not answer this update step.') }
}
/**
 * The host did not answer a request in time. Unlike a closed connection, which ends what the host was doing for it, the
 * host may still be carrying the request out, so a caller that counts work there keeps counting it (#1311).
 */
export class HostRequestTimeoutError extends HostRequestUnanswered {
  readonly timedOut = true
  constructor(message: string | FailureWords, commandId?: string) { super(message, 'timeout', commandId) }
}
/** The address answered as a host other than the one expected. Nothing of this computer's pairing was sent to its session. */
export class WrongHostError extends HostConnectionError {
  constructor(message: string | FailureWords = CONNECT_FAILURES.wrongHost()) { super(message, 'unauthenticated') }
}
export interface SocketHostServiceOptions {
  url: string; token: string; expectedHostId?: string
  watcherEnabled?: boolean
  /**
   * Work across machines (#1032, #1310), as this computer's Owl list answers it at start: only then does this desktop accept
   * `delegation-views` and read a host's own threads' delegations. Stable reads none and is pushed none.
   */
  crossMachineEnabled?: boolean
  /**
   * Sotto's browser for a host's own threads (ADR-0198), as this computer's `paired-host-browser` and `quiet-browser` Owl
   * answers say at start: only then does its hello accept `browser`, so the host sends it pages, tasks and pictures.
   */
  pairedHostBrowser?: boolean
  /**
   * A host thread's 3D models shown here (the Meshy plan's ticket 6, part 2), as this computer's `plugins` Owl answer says
   * at start: only then does its hello accept `plugin-meshy-models`, so the host sends 3D models' lines and their news.
   */
  meshyModels?: boolean
  /**
   * A host thread's sounds shown here (the plugins plan's slice 12, part 4b), as this computer's `plugins` Owl answer
   * says at start: only then does its hello accept `plugin-elevenlabs-sounds`, so the host sends sounds' lines and news.
   */
  elevenLabsSounds?: boolean
  /**
   * Whether this desktop wants a host's next prompts now (ADR-0173): present only while its `next-prompt` Owl answer is on,
   * which is what makes its hello accept `next-prompts`; read on each connection, and `setNextPromptsWanted` tells a change.
   */
  nextPromptsWanted?: () => boolean
  /**
   * This desktop relays a host's delegations to other machines (#1316): only then, and only with Work across machines on,
   * does its hello accept `delegation-relay`. Stable relays nothing and is asked nothing.
   */
  relaysDelegation?: boolean
  /** Parent-to-parent thread coordination (ADR-0216 Slice 3; Owl only): accepts `thread-coordination-views` and `thread-coordination-relay`. */
  parentCoordinationEnabled?: boolean
  /** Antigravity native `/swarm` board reads (ADR-0223; Owl only): accepts `antigravity-swarm-board`. */
  antigravitySwarmBoardEnabled?: boolean
  streamingPublishCost?: boolean
  /** The providers held to Owl on this run (ADR-0072); absent holds every one. */
  heldProviders?: HeldProviders
  /** The running packaged version, which may override the source manifest during stable packaging. */
  clientVersion?: string
  /**
   * The host version the update this computer is downloading brings (ADR-0077 decision 6). A host that already runs it
   * was updated ahead of this computer's restart, so the version sentence says to restart Sotto rather than to update it.
   */
  waitingVersion?: () => string | undefined
  retainedDrafts?: RetainedDraftStore
  retainedRegistrationId?: string
  /**
   * How long the health check may take. A tailnet connection allows 5 seconds before it counts the tailnet as not
   * answering (ADR-0053); everything else allows 15.
   */
  healthTimeoutMs?: number
  onConnectionChange?: (connected: boolean) => void
  getSelectedThreadId?: () => string | null
  /** A push the host could not send, such as a thread too large for one frame. The message is plain copy. */
  onPushError?: (message: string) => void
  /** What the last push error was about has since arrived: the thread it named, or the shell when it named none. */
  onPushErrorCleared?: () => void
  /** Whether Sotto started this host, so the version sentence offers Stop host only when it is there to press. */
  owned?: boolean
  /**
   * False for a client with nothing that reads the host's event log, such as the desktop router. It asks
   * for no events when it opens, reads none after a command and follows no catch-up a push offers, so a
   * connect never downloads a log nobody reads. The shell and the observed threads' details still arrive
   * in full on every open, which is what a reconnect needs (ADR-0025). Defaults to true.
   */
  catchUpEvents?: boolean
  /** Whether this socket runs over the host's tailnet or an SSH forward, for disconnect diagnostics. */
  route?: 'tailnet' | 'ssh'
  /** Notes why this WebSocket closed (`socket-disconnect-diagnostics.jsonl`), privacy-safe stable reason codes only. */
  onDisconnect?: (event: SocketDisconnectEvent) => void
}
/** The names of this computer, where a forward listens and plain HTTP may go. */
const LOOPBACK: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]', 'localhost'])
/** An `afterSeq` past any sequence a host can reach: the host has no event after it, so it sends none. */
const NO_EVENTS_AFTER = Number.MAX_SAFE_INTEGER
/** A scope read's projection, read and kept as its answer arrived (`keepProjection`), so its caller does not read it twice. */
class KeptProjection { constructor(readonly projection: WatcherHostProjection) {} }
/** One field of a frame not yet read, or undefined when it is not an object. */
const field = (value: unknown, key: string): unknown => value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined
/**
 * A 429 is the host's request budget, not this device's pairing, so it says to wait rather than to pair again. A 403 keeps
 * the pairing: the host knows this client but will not take it here, as a tailnet listener refuses a client it does not
 * know as a desktop while phone access is off (ADR-0053).
 */
const refusal = (status: number, otherwise: string | FailureWords, code: HostErrorCode, pairingRequired = false): HostConnectionError =>
  status === 429 ? new HostConnectionError(CONNECT_FAILURES.busy(), 'busy') : status === 403 ? new HostConnectionError(CONNECT_FAILURES.refusedDevice(), 'forbidden')
    : new HostConnectionError(otherwise, code, undefined, pairingRequired)
/** Known `HostPush['event']` names and error names, so disconnect diagnostics log only a bounded, stable vocabulary. */
const KNOWN_ERROR_NAMES: ReadonlySet<string> = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'HostConnectionError', 'ZodError'])
const KNOWN_HOST_PUSH_EVENTS: ReadonlySet<string> = new Set<HostPush['event']>([
  'watcher-state', 'watcher-progress', 'shell', 'detail', 'detail-delta', 'answer-receipt', 'error', 'host-update-step',
  'delegations-changed', 'delegation-relay-ask', 'watcher-tell-ask', 'check-queue', 'next-prompts', 'next-prompt',
  'browser', 'browser-frame', 'plugin-meshy-spending', 'plugin-elevenlabs-spending', 'plugin-meshy-models',
  'plugin-elevenlabs-sounds', 'detached-runs-elsewhere', 'delegation-remote-news', 'coordination-changed',
  'coordination-relay-ask', 'coordination-remote-news',
])
/** A transport cache, not a second coordinator. Losing a socket never replays a command. */
export class SocketHostService implements HostService {
  private frames: SocketFrames | undefined
  private listenerErrors = 0
  private session?: HostSession
  private cached?: AgentState
  /** Desktop-only feedback: old v1 hosts must receive their original strict connect packet. */
  private readonly quietConnectionNotices = new Map<string, string>()
  private explicitConnectionGeneration = 0
  private readonly details = new Map<string, AgentThreadDetail | null>()
  private readonly storedEvents = new Map<number, StoredThreadEvent>()
  private readonly answerTargets = new Map<string, HostAnswerTarget>()
  private readonly acceptedAnswers = new Map<string, NonNullable<HostReceipt['acceptedAnswer']>>()
  private latestSeq = 0
  private catchup: Promise<void> | undefined
  /** The thread the last push error named, null for the shell, undefined when none is outstanding. */
  private pushErrorThread: string | null | undefined
  /**
   * What the host advertised. A client uses a feature only when this connection's hello lists it: health lists what the
   * listener offers anyone, and a hello what this client may use (ADR-0053). Until a hello arrives, nothing is listed.
   */
  private hostVersion: string | undefined
  private features: readonly string[] = []
  /** What the host's health listed before it knew who was asking: what this listener offers some client, not yet this one. */
  private listed: readonly string[] = []
  /** Threads being read whole because a delta did not follow the revision held, so a run of them costs one read. */
  private readonly resyncing = new Set<string>()
  /** Threads whose held detail a delta could not follow. Only a whole detail stored afterwards makes one current again. */
  private readonly behind = new Set<string>()
  /** Threads the host said are too large to send. No delta asks for one again until it is observed again or arrives whole. */
  private readonly tooLarge = new Set<string>()
  /**
   * Thread reads that timed out, by request ID. The host holds this client at the revision it answered with once it
   * wrote the answer, so an answer arriving behind a backlog is kept; dropping it made every later delta miss and
   * asked for the whole thread again, behind the same backlog.
   */
  private readonly lateDetails = new Map<string, string>()
  /**
   * Each thread's whole read still on its way here, until its answer is held. A delta that arrives with the answer is
   * handled first, since the answer is held only once its promise settles, so it waits for the read rather than reading
   * the thread again (#1990).
   */
  private readonly reads = new Map<string, Promise<unknown>>()
  /**
   * The model catalog this connection was last sent whole, under the revision the host named (ADR-0028, October 3
   * amendment), and once a shell naming it has been read, that reading frozen and owned (`certified`). A later shell naming
   * the same revision is read without its catalog and handed the certified one, so no push or answer reads the catalog
   * again or makes a new array of it, and everything downstream that compares catalogs meets the same array (#996).
   */
  private catalog: { revision: number; models: unknown; certified?: AgentModel[] } | undefined
  /** Each raw shell `restoreCatalog` read with an empty catalog, by its `host`, and the catalog it is handed once read. */
  private readonly readCatalogs = new WeakMap<object, AgentModel[]>()
  /** The thread records this connection's shell pushes carried, which each push's changed records are put back on (#996). */
  private pushedThreads: ThreadReassembly = createThreadReassembly()
  /**
   * Certified parsed parts of the shell push this connection applied last, under its thread records' revision: what a
   * later push's `kept-parts` are restored from after Zod validates only the changed fields (ADR-0028, November 10 amendment).
   */
  private certifiedParts: CertifiedPushedParts | null = null
  /** O(1) index of `this.cached.host.threads` by ID, maintained incrementally on in-place thread replacements. */
  private readonly threadsById = new Map<string, AgentThread>()
  /** The exact `threads` array reference currently indexed in `threadsById`, so direct test pokes to `cached` stay in sync. */
  private indexedThreads: readonly AgentThread[] | undefined
  /** Exact `AgentState` last published from a `shell` push; cleared by any non-push `publish` (command/readShell/hello). */
  private cachedFromPush: AgentState | undefined
  /** Session hostId that `this.cached` threads and projects were already validated against. */
  private validatedSessionHostId: string | undefined
  /** The revision each raw shell `restoreCatalog` restored named, by its `host`, so its first reading can be kept. */
  private readonly namedCatalogs = new WeakMap<object, number>()
  private cachedWatcher: WatcherHostProjection | undefined
  /**
   * The scope reads whose answers are kept as they arrive, beside the pushes around them, for a host that lists
   * `watcher-progress`: it measures its next progress push from the projection such an answer carried.
   */
  private readonly projectionReads = new Set<string>()
  /** Native ownership is immutable; an omitted later shell must not reopen a held thread. */
  private readonly dormantProviderThreads = new Map<string, DormantProviderThread>()
  /** The providers held to Owl on this run, read once at start. */
  private readonly held: HeldProviders
  private readonly watcherListeners = new Set<(projection: WatcherHostProjection | undefined) => void>()
  private readonly delegationListeners = new Set<(change: DelegationViewsChange) => void>()
  private readonly coordinationViewListeners = new Set<(change: CoordinationViewsChange) => void>()
  private readonly coordinationRelayListeners = new Set<(askId: string, ask: CoordinationRelayAsk) => void>()
  private readonly heldCoordinationAsks: { readonly askId: string; readonly ask: CoordinationRelayAsk }[] = []
  private readonly coordinationRemoteNewsListeners = new Set<(payload: CoordinationRemoteNewsPayload) => void>()
  /** The host's check queue as it last pushed it (#1312), on this connection only; undefined before a push and once it closes. */
  private checks: readonly CheckQueueEntry[] | undefined
  /** The host's next prompts as it pushed them on this connection, by its own thread IDs (ADR-0173). */
  private readonly nextPromptEntries = new Map<string, NextPromptEntry>()
  private readonly nextPromptListeners = new Set<(entry: NextPromptEntry) => void>()
  private readonly checkListeners = new Set<() => void>()
  /** The detached runs the host last reported with marks none of its threads own (#2749), and who hears them change. */
  private runsElsewhere: readonly DetachedRunElsewhere[] = []
  private readonly runsElsewhereListeners = new Set<(runs: readonly DetachedRunElsewhere[]) => void>()
  private readonly spendingListeners = new Set<(reports?: readonly SpendingReport[]) => void>()
  private readonly elevenLabsSpendingListeners = new Set<(reports?: readonly SpendingReport[]) => void>()
  private readonly modelListeners = new Set<(news: Model3dHostNews) => void>()
  private readonly soundListeners = new Set<(news: SoundHostNews) => void>()
  private readonly relayListeners = new Set<(askId: string, ask: DelegationRelayAsk) => void>()
  /** Asks that came before anything listened, as when a host reads its relayed delegations again during this hello (#1316). */
  private readonly heldAsks: { readonly askId: string; readonly ask: DelegationRelayAsk }[] = []
  private readonly tellListeners = new Set<(askId: string, ask: WatcherTellPush) => void>()
  private readonly heldTells: { readonly askId: string; readonly ask: WatcherTellPush }[] = []
  /** Who hears the host say a delegation it holds for one of this desktop's callers moved (#1316 part 2). */
  private readonly remoteNewsListeners = new Set<(caller: string, news: DelegationNews, replies: readonly RelayedReply[]) => void>()
  private readonly browserListeners = new Set<(change: BrowserEvent) => void>()
  private readonly frameListeners = new Set<(frame: HostBrowserFrame) => void>()
  private readonly listeners = new Set<(state: AgentState) => void>()
  private readonly detailListeners = new Set<(detail: AgentThreadDetailUpdate) => void>()
  private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; command: boolean }>()
  /** Monotonic epoch incremented only by authoritative shell pushes and disconnect staleness, never by readShell() or draft acks. */
  private pushEpoch = 0
  /** Push epoch recorded synchronously when a command reply frame arrives, to detect newer pushes or disconnect processed before its microtask resumes. */
  private readonly commandReplyPushEpochs = new Map<string, number>()
  private takeCommandReplyPushEpoch(id: string): number | undefined {
    const epoch = this.commandReplyPushEpochs.get(id)
    this.commandReplyPushEpochs.delete(id)
    return epoch
  }
  private connecting: Promise<HostHello> | undefined
  /** Told each `host-update-step` push while the host update step this client asked for runs (ADR-0088). */
  private readonly updateSteps = new Set<(step: HostUpdateStep) => void>()
  /** Told once the connection that was open when they asked, the key, has closed. */
  private readonly dropWaiters = new Map<SocketFrames, Set<() => void>>()
  private observed: string[] = []
  /** Whether this desktop's window has the focus, so its observed threads are shown (ADR-0046, ADR-0092). */
  private shown = true
  /** The threads the host confirmed this connection observes: `observed` once its observe was answered, and nothing before. */
  private confirmedObserved: ReadonlySet<string> = new Set()
  /** The observe the host has not answered yet, and the threads it names: each owed thread comes whole before its answer. */
  private observing: { threadIds: ReadonlySet<string>; done: Promise<void> } | undefined
  private generation = 0
  private opening: AbortController | undefined
  private previewTail: Promise<unknown> = Promise.resolve()
  private composeBudget: { active: number; queued?: ComposeBatch } = { active: 0 }
  private readonly retainedDrafts: RetainedDraftStore
  private readonly retainedRegistrationId: string | undefined
  private readonly recovering = new Map<string, number>()
  private readonly recoveryAttempts = new Map<string, string>()
  private readonly activeComposeDrafts = new Set<string>()
  private readonly delivering = new Map<string, number>()
  private recoveryError: { threadId: string; draftId: string; message: string } | undefined
  private snapshotEpoch = 0
  private retainedRefresh: Promise<void> | undefined
  private retainedRefreshRequested = false
  private wireAdmission: Promise<void> | undefined
  constructor(private readonly options: SocketHostServiceOptions) {
    this.held = heldProvidersOption(options)
    if (options.watcherEnabled === true && options.streamingPublishCost === true) this.watcherRoomThreads = ids => {
      if (!this.cached) throw new Error(t`Connect to the host before reading its state.`)
      return watcherRoomInputs(this.cached.host, ids, this.held, this.dormantProviderThreads)
    }
    this.endpoint('/v1/health'); this.retainedDrafts = options.retainedDrafts ?? new RetainedDraftStore({ watcherEnabled: options.watcherEnabled === true, heldProviders: this.held })
    this.retainedRegistrationId = options.retainedRegistrationId
      ?? (options.expectedHostId ? this.retainedDrafts.registrationForHost(options.expectedHostId) : undefined)
  }
  private threadById(threadId: string): AgentThread | undefined {
    const threads = this.cached?.host.threads
    if (!threads) return undefined
    if (this.indexedThreads !== threads) {
      this.threadsById.clear()
      for (let index = 0; index < threads.length; index++) {
        const thread = threads[index]!
        // Preserve `.find()` first-match precedence when a complete list contains duplicate thread IDs.
        if (!this.threadsById.has(thread.id)) this.threadsById.set(thread.id, thread)
      }
      this.indexedThreads = threads
    }
    return this.threadsById.get(threadId)
  }
  private threadAvailable(threadId: string | null | undefined): boolean {
    if (!threadId) return true
    if (this.dormantProviderThreads.has(threadId)) return false
    const thread = this.threadById(threadId)
    if (thread && this.held.has(requestDraftProvider(this.cached!.host, thread, this.cached!.configuration.provider))) return false
    return this.options.watcherEnabled === true || thread?.kind !== 'watcher' && thread?.kind !== 'watcher-history'
  }
  private threadRefusal(threadId: string | null | undefined): string {
    const thread = threadId ? this.threadById(threadId) : undefined
    const provider = threadId ? this.dormantProviderThreads.get(threadId)?.provider : undefined
    const owner = provider ?? (thread ? requestDraftProvider(this.cached!.host, thread, this.cached!.configuration.provider) : undefined)
    const name = owner && this.held.has(owner) ? PROVIDER_LABELS[owner] : 'Watcher'
    return t`${name} is available in Sotto Owl. Nothing was sent.`
  }
  private requireCommandAvailable(command: AgentCommand): void {
    const held = heldProviderRefusedBy(command, this.held, this.cached?.host)
    if (held) throw new Error(heldProviderRefusal(held))
    const threadId = this.commandThreadId(command)
    if (!this.threadAvailable(threadId)) throw new Error(this.threadRefusal(threadId))
  }
  private commandThreadId(command: { type: string }): string | null | undefined {
    if ('threadId' in command && typeof command.threadId === 'string') return command.threadId
    if (command.type === 'send' && 'draft' in command && command.draft && typeof command.draft === 'object'
      && 'threadId' in command.draft && typeof command.draft.threadId === 'string') return command.draft.threadId
    return command.type === 'send' || command.type === 'compose' || command.type === 'cancel-draft'
      ? this.cached?.draftThreadId ?? this.cached?.activeThreadId : undefined
  }
  private get clientVersion(): string { return this.options.clientVersion ?? sourceVersion }
  private get catchesUp(): boolean { return this.options.catchUpEvents !== false }
  /**
   * Redeems a pairing code. A desktop pairs only through the SSH connection's forward, on this computer, so a code is never
   * sent to any other address, whatever asks (ADR-0053).
   */
  static async pair(url: string, code: string, name: string): Promise<HostPairing> {
    const endpoint = new SocketHostService({ url, token: '' }).endpoint('/v1/pair')
    if (endpoint.protocol !== 'http:' || !LOOPBACK.has(endpoint.hostname)) throw new WordedError(CONNECT_FAILURES.pairsOverSsh())
    const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ v: 1, code, name }), signal: AbortSignal.timeout(15000), redirect: 'error' })
    if (!response.ok) throw refusal(response.status, CONNECT_FAILURES.pairingCodeUnused(), 'unauthenticated')
    return hostPairingSchema.parse(await response.json())
  }
  private endpoint(path: string): URL {
    const url = new URL(path, this.options.url)
    if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) throw new WordedError(CONNECT_FAILURES.addressCredentials())
    if (url.protocol === 'http:' && !LOOPBACK.has(url.hostname)) throw new WordedError(CONNECT_FAILURES.addressHttps())
    return url
  }
  connect(): Promise<HostHello> {
    if (this.connecting) return this.connecting
    const task = this.open()
    this.connecting = task
    void task.finally(() => { if (this.connecting === task) this.connecting = undefined }).catch(() => undefined)
    return task
  }
  private async open(): Promise<HostHello> {
    await this.retainedDrafts.load()
    this.resetComposeQueue()
    const selectedThreadId = this.cached?.activeThreadId
    const generation = ++this.generation
    this.opening?.abort()
    const opening = new AbortController(); this.opening = opening
    this.frames?.close('generation-replaced')
    this.listenerErrors = 0
    // The host says what it speaks before anything is sent to it, so a host of another version is named
    // as one instead of answering a request it cannot read with a refusal or a closed socket.
    const healthResponse = await fetch(this.endpoint('/v1/health'), { signal: AbortSignal.any([opening.signal, AbortSignal.timeout(this.options.healthTimeoutMs ?? 15000)]), redirect: 'error' })
    if (generation !== this.generation) throw new HostConnectionError(CONNECT_FAILURES.connectionClosed(), 'disconnected')
    if (!healthResponse.ok) throw new HostConnectionError(CONNECT_FAILURES.healthCheck(), 'unavailable')
    const healthBody: unknown = await healthResponse.json().catch(() => null)
    const health = hostHealthFeatures(healthBody)
    if (!health) {
      // A host of another protocol version may still say which Sotto it runs, which decides the way out.
      const advertised = healthBody !== null && typeof healthBody === 'object' && 'sottoVersion' in healthBody ? healthBody.sottoVersion : undefined
      this.hostVersion = typeof advertised === 'string' ? advertised : undefined
      throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
    }
    this.hostVersion = health.sottoVersion; this.features = []; this.listed = health.features
    // A host that says it is another one is not sent this device's token at all.
    if (this.options.expectedHostId && health.hostId !== this.options.expectedHostId) throw new WrongHostError()
    const response = await fetch(this.endpoint('/v1/session'), { method: 'POST', headers: { Authorization: 'Bearer ' + this.options.token }, signal: AbortSignal.any([opening.signal, AbortSignal.timeout(15000)]), redirect: 'error' })
    if (generation !== this.generation) throw new HostConnectionError(CONNECT_FAILURES.connectionClosed(), 'disconnected')
    if (!response.ok) throw refusal(response.status, CONNECT_FAILURES.needsPairing(), 'unauthenticated', response.status === 401)
    const session = hostSessionSchema.parse(await response.json())
    if (session.v !== 1 || typeof session.session !== 'string') throw new HostConnectionError(CONNECT_FAILURES.answeredElse(), 'unauthenticated')
    if (this.options.expectedHostId && session.hostId !== this.options.expectedHostId) throw new WrongHostError()
    this.session = session
    this.details.clear(); this.tooLarge.clear(); this.lateDetails.clear(); this.behind.clear(); this.catalog = undefined; this.validatedSessionHostId = undefined; this.cachedFromPush = undefined
    const url = this.endpoint('/v1/socket'), key = randomBytes(16).toString('base64')
    const expected = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    const upgrade = (offer: boolean) => new Promise<SocketFrames | 'refused'>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { signal: opening.signal, headers: { Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key, ...offer ? { 'Sec-WebSocket-Extensions': DEFLATE_OFFER } : {}, Authorization: 'Bearer ' + session.session } })
      request.setTimeout(15000, () => request.destroy(new Error('Host connection timed out.')))
      request.on('error', () => reject(new HostConnectionError(CONNECT_FAILURES.notOpened(), 'disconnected')))
      request.on('response', response => { response.resume(); reject(refusal(response.statusCode ?? 503, CONNECT_FAILURES.refusedConnection(), 'unavailable')) })
      request.on('upgrade', (response, stream, head) => {
        // A host from before compression answers without the extension, and its messages are read as they come.
        const deflate = offer ? deflateAccepted(response.headers['sec-websocket-extensions']) : false
        if (response.headers['sec-websocket-accept'] !== expected) { stream.destroy(); reject(new HostConnectionError(CONNECT_FAILURES.protocol(), 'invalid_request')); return }
        // An answer to compression this desktop never offered fails that connection (RFC 7692 section 5); the next one
        // asks for none, so a host or a proxy that gets the extension wrong still connects, as one from before it does.
        if (deflate === 'invalid') { stream.destroy(); resolve('refused'); return }
        stream.setTimeout(0)
        const frames = new SocketFrames(stream, true, text => this.receive(text), { deflate })
        frames.onClose(() => this.disconnected(frames))
        frames.startHeartbeat()
        frames.feed(head)
        resolve(frames)
      })
      request.end()
    })
    const offered = await upgrade(true)
    const opened = offered === 'refused' ? await upgrade(false) : offered
    if (opened === 'refused') throw new HostConnectionError(CONNECT_FAILURES.protocol(), 'invalid_request')
    this.frames = opened
    if (generation !== this.generation) { this.frames.close('generation-replaced'); throw new HostConnectionError(CONNECT_FAILURES.connectionClosed(), 'disconnected') }
    try {
      // This desktop knows every provider Sotto has, OpenCode among them, so it accepts each one's feature (#1107); a provider
      // held on this run is hidden here as on this computer, by the held gate.
      // This connection holds no shell push's thread records yet, so the host's first push lists every one (#996).
      // Nor any push's parts, so its first push keeps none (ADR-0028, November 10 amendment).
      this.pushedThreads = createThreadReassembly(); this.certifiedParts = null; this.commandReplyPushEpochs.clear()
      const accepted = (['detached-runs-elsewhere', 'client-liveness', 'detail-delta', 'detail-read-held', 'message-aliases', 'client-updates', 'client-update-not-listed', 'answer-receipts', 'usage-history', 'usage-muse-opencode', 'usage-antigravity', 'usage-antigravity-no-limits', 'model-catalog-revision', 'host-update', 'activity-bodies', 'changed-thread-records', 'kept-parts', 'plugin-meshy-spending', 'plugin-elevenlabs-spending', ...Object.values(PROVIDER_HOST_FEATURES), ...this.options.watcherEnabled === true ? ['watcher-reads', 'watcher-tell', 'watcher-ready', 'watcher-progress'] : [], ...this.options.crossMachineEnabled === true ? ['delegation-views', 'check-queue-views'] : [], ...this.options.parentCoordinationEnabled === true ? ['thread-coordination-views', 'thread-coordination-relay'] : [], ...this.options.antigravitySwarmBoardEnabled === true ? ['antigravity-swarm-board'] : [], ...this.options.pairedHostBrowser === true ? ['browser'] : [], ...this.options.meshyModels === true ? ['plugin-meshy-models'] : [], ...this.options.elevenLabsSounds === true ? ['plugin-elevenlabs-sounds'] : [], ...this.options.nextPromptsWanted ? ['next-prompts'] : [], ...this.relays ? ['delegation-relay', 'delegation-relay-send', 'delegation-remote', 'delegation-branch-starts'] : []] as const).filter(feature => health.features.includes(feature))
      const accepts = { accepts: [...accepted] }
      const hello = this.read(hostHelloSchema, await this.call({ op: 'hello', afterSeq: this.catchesUp ? this.latestSeq : NO_EVENTS_AFTER, ...accepts }))
      if (hello.hostId !== session.hostId) throw new HostConnectionError(CONNECT_FAILURES.identityChangedConnect(), 'unauthenticated')
      this.hostVersion = hello.sottoVersion; this.features = hello.features
      this.publish(this.read(protocolAgentStateSchema, hello.shell), true)
      if (this.catchesUp) {
        this.cacheEvents(hello)
        let page: HostEventPage = hello
        while (page.hasMore) page = await this.readEvents(this.latestSeq)
      }
      // Told before the threads this window shows, which is when the host first looks at them for a next prompt (ADR-0173).
      if (this.supportsNextPrompts) await this.call({ op: 'next-prompts-wanted', wanted: this.options.nextPromptsWanted!() }).catch(() => undefined)
      await this.observe(this.observed, this.shown)
      const pickedThreadId = this.options.getSelectedThreadId ? this.options.getSelectedThreadId() : selectedThreadId
      if (this.threadAvailable(pickedThreadId) && pickedThreadId && hello.shell.host.threads.some(thread => thread.id === pickedThreadId)) {
        const selectId = randomUUID()
        const rawSelected = await this.call({ op: 'command', command: { type: 'select-thread', threadId: pickedThreadId } }, selectId)
        const selectPushEpoch = this.takeCommandReplyPushEpoch(selectId)
        const selected = this.read(protocolAgentStateSchema, rawSelected)
        this.sameGeneration(generation)
        if (this.frames !== opened) throw new HostConnectionError(CONNECT_FAILURES.connectionClosed(), 'disconnected')
        if (selectPushEpoch !== undefined && selectPushEpoch !== this.pushEpoch) this.validateState(selected)
        else this.publish(selected)
      }
      if (this.frames !== opened) throw new HostConnectionError(CONNECT_FAILURES.connectionClosed(), 'disconnected')
      this.options.onConnectionChange?.(true)
      this.recoverDrafts()
      return hello
    } catch (error) { this.frames?.close('connect-failed'); throw error }
  }
  private disconnected(frames: SocketFrames): void {
    // Only the waiters on this connection: a late close of an earlier one says nothing about the one open now.
    const waiters = this.dropWaiters.get(frames)
    this.dropWaiters.delete(frames)
    for (const resolve of waiters ?? []) resolve()
    if (this.frames !== frames) return
    this.cachedWatcher = undefined
    const info = frames.lastClose
    const pending = this.pending.size
    const listenerErrors = this.listenerErrors
    this.frames = undefined
    this.resetComposeQueue()
    for (const [id, item] of this.pending) {
      clearTimeout(item.timer)
      item.reject(new HostRequestUnanswered(item.command ? CONNECT_FAILURES.closedCommand() : CONNECT_FAILURES.closedRefresh(), 'closed', item.command ? id : undefined))
    }
    this.heldAsks.length = 0
    this.heldTells.length = 0
    this.heldCoordinationAsks.length = 0
    this.pending.clear()
    this.lateDetails.clear(); this.behind.clear(); this.confirmedObserved = new Set()
    if (info) {
      try {
        this.options.onDisconnect?.({
          side: 'client',
          ...(this.options.route ? { route: this.options.route } : {}),
          pending,
          ...(listenerErrors > 0 ? { listenerErrors } : {}),
          ...info,
        })
      } catch { /* A listener's failure is its own. */ }
    }
    if (this.cached) {
      this.pushEpoch++
      this.publish({ ...this.cached, stale: true })
    }
    this.options.onConnectionChange?.(false)
    if (this.options.crossMachineEnabled === true) this.delegationsChanged({ connected: false })
    if (this.options.parentCoordinationEnabled === true) this.coordinationViewsChanged({ connected: false })
    // A queue read on a closed connection is not current: the machine's panel says nothing of it until the host pushes again.
    if (this.checks !== undefined) { this.checks = undefined; this.checksChanged() }
    // The runs it reported stay as it last reported them: they run on there, and the thread is not called at rest while
    // its host is away. The host's next report replaces them, and the router lets them go when the host is removed.
  }
  private runsElsewhereChanged(runs: readonly DetachedRunElsewhere[]): void {
    this.runsElsewhere = runs
    for (const listener of [...this.runsElsewhereListeners]) { try { listener(runs) } catch { /* A listener's failure is its own. */ } }
  }
  private checksChanged(): void {
    for (const listener of [...this.checkListeners]) { try { listener() } catch { /* A listener's failure is its own. */ } }
  }
  private nextPromptChanged(entry: NextPromptEntry): void {
    if (entry.prompt === null) this.nextPromptEntries.delete(entry.threadId); else this.nextPromptEntries.set(entry.threadId, entry)
    for (const listener of [...this.nextPromptListeners]) { try { listener(entry) } catch { /* A listener's failure is its own. */ } }
  }
  private delegationsChanged(change: DelegationViewsChange): void {
    for (const listener of [...this.delegationListeners]) { try { listener(change) } catch { /* A listener's failure is its own. */ } }
  }
  private coordinationViewsChanged(change: CoordinationViewsChange): void {
    for (const listener of [...this.coordinationViewListeners]) { try { listener(change) } catch { /* A listener's failure is its own. */ } }
  }
  private receive(text: string): void {
    let raw: unknown
    try { raw = JSON.parse(text) } catch { this.frames?.close('json-parse-failed'); return }
    // A shell push's kept parts are checked against the last applied push and stubbed with tiny placeholders before
    // `hostPushSchema.safeParse`, so Zod validates only the changed fields and never re-parses or clones ~200 KB of
    // unchanged parts. One measured from another push, or naming a part that push did not have, triggers a full read
    // (ADR-0028, November 10 amendment).
    const pushed = field(raw, 'event') === 'shell' ? this.preparePushedParts(raw as Record<string, unknown>) : null
    if (pushed === undefined) {
      // Its catalog is remembered first, as every push's is: the host counts a catalog it carried as sent, so the shell read
      // in its place names that revision without it (#2597). `models` and `modelsRevision` are never kept.
      this.restoreCatalog(field(raw, 'state'))
      // So is its event page: the host counts it as sent too, and neither the shell read nor a later push carries it (#2609).
      // The push is not parsed on this path, so the page is read with its own schema.
      const page = this.catchesUp ? hostEventPageSchema.safeParse(field(raw, 'eventPage')) : undefined
      if (page?.success) this.pushedEvents(page.data)
      void this.readShell().catch(() => this.frames?.close('shell-resync-failed', 'kept-parts')); return
    }
    // Before any reading, so a catalog carried whole by an answer that arrives too late is still remembered.
    // A shell naming a catalog this connection does not hold cannot be shown, so the connection starts again, and its
    // hello carries the catalog whole (ADR-0028, October 16 amendment).
    const result = field(raw, 'result')
    const restored = field(raw, 'event') === 'shell' ? this.restoreCatalog(field(raw, 'state'))
      : this.restoreCatalog(result) && this.restoreCatalog(field(result, 'shell'))
    if (!restored) { this.frames?.close('catalog-missing'); return }
    const parsed = raw !== null && typeof raw === 'object' && 'event' in raw ? hostPushSchema.safeParse(raw) : hostResponseSchema.safeParse(raw)
    if (!parsed.success) { this.unreadable(raw); return }
    const message: HostResponse | HostPush = parsed.data
    try {
      if ('event' in message) {
        // hostPushSchema has already read the shell and the detail with their own schemas, catalog required; a shell or a
        // detail can be megabytes, so neither is read a second time.
        if (message.event === 'shell') {
          if (message.eventPage && this.catchesUp) this.pushedEvents(message.eventPage)
          const state = message.state as AgentState
          this.adoptCatalog(field(raw, 'state'), state)
          if (pushed) this.restoreCertifiedParts(pushed, state)
          // The thread records that changed since the last shell push, put back on the records it carried (#996): those
          // that did not change are the very records this client already read.
          let replaced: readonly number[] | undefined
          const matchesPushBase = this.cached !== undefined && this.cached === this.cachedFromPush
          let canPatchInPlace = false
          if (message.threads !== undefined) {
            const threads = this.pushedThreads(message.threads)
            // Measured from records this connection does not hold: the shell is read whole, and the host's next push lists
            // every record.
            if (threads === undefined) { void this.readShell().catch(() => this.frames?.close('shell-resync-failed', 'threads')); return }
            state.host.threads = threads
            replaced = this.pushedThreads.lastReplaced()
            canPatchInPlace = replaced !== undefined && matchesPushBase && state.host.threads.length === this.cached!.host.threads.length
            if (canPatchInPlace) noteThreadsReplaced(state.host, this.cached!.host, replaced!)
          }
          // Its certified parsed parts go with the thread records it applied: a later push's kept parts are restored from them.
          // Freeze newly certified part values once so readers of `view()` cannot mutate retained kept parts in place.
          if (message.threads !== undefined && pushed) {
            const top = { ...state } as Record<string, unknown>
            const host = { ...state.host } as Record<string, unknown>
            freezeCertifiedSnapshot(top, host)
            this.certifiedParts = {
              revision: message.threads.revision,
              rawTopKeys: pushed.rawTopKeys,
              rawHostKeys: pushed.rawHostKeys,
              rawLegacyManagement: pushed.rawLegacyManagement,
              hadLegacyAssignments: pushed.hadLegacyAssignments,
              top,
              host,
            }
          } else {
            this.certifiedParts = null
          }
          this.pushEpoch++
          this.publish(state, true, { fromPush: message.threads !== undefined, ...(canPatchInPlace ? { replaced: replaced!, projectsKept: pushed?.projectsKept === true } : {}) })
        }
        else if (message.event === 'answer-receipt') { if (this.cacheAcceptedAnswer(message.acceptedAnswer) && this.cached) this.notifyState() }
        else if (message.event === 'watcher-state') {
          if (this.options.watcherEnabled === true && this.supportsWatcherReads && this.cached) {
            this.cachedWatcher = message.projection
            for (const listener of [...this.watcherListeners]) { try { listener(message.projection) } catch { this.listenerErrors += 1 } }
            this.notifyState()
          }
        }
        // Pushed only to a desktop whose hello accepted `watcher-progress`: the projection held, with its progress moved on.
        // One measured from a projection this connection does not hold is let go, so Watcher reads the projection again.
        else if (message.event === 'watcher-progress') {
          if (this.options.watcherEnabled === true && this.supportsWatcherProgress && this.cached) {
            const held = this.cachedWatcher
            const projection = held?.revision === message.progress.baseRevision ? withWatcherProgress(held, message.progress) : undefined
            this.cachedWatcher = projection
            for (const listener of [...this.watcherListeners]) { try { listener(projection) } catch { this.listenerErrors += 1 } }
            this.notifyState()
          }
        }
        else if (message.event === 'detail') this.cacheDetail(message.threadId, message.detail)
        else if (message.event === 'detail-delta') this.applyDelta(message.threadId, message.delta)
        // Sent only to a client whose hello accepts `host-update` (ADR-0088), for the update step it asked for.
        else if (message.event === 'host-update-step') { for (const listener of [...this.updateSteps]) { try { listener(message.step) } catch { this.listenerErrors += 1 } } }
        else if (message.event === 'delegations-changed') { if (this.supportsDelegationViews) this.delegationsChanged({ threadIds: message.threadIds }) }
        // Pushed only to a desktop whose hello accepted `check-queue-views` (#1312), so only where Work across machines is on.
        // Pushed only to a desktop whose hello accepted `plugin-meshy-spending`: what the host's own threads spent of its copies.
        // Pushed only to a desktop whose hello accepted `plugin-meshy-models`: a host thread's 3D model, or records that went.
        else if (message.event === 'plugin-meshy-models') { if (this.supportsPluginMeshyModels) for (const listener of [...this.modelListeners]) { try { listener(message.news) } catch { /* A listener's failure is its own. */ } } }
        // Pushed only to a desktop whose hello accepted `plugin-elevenlabs-sounds`: a host thread's sound as its record changes.
        else if (message.event === 'plugin-elevenlabs-sounds') { if (this.supportsPluginElevenLabsSounds) for (const listener of [...this.soundListeners]) { try { listener(message.news) } catch { /* A listener's failure is its own. */ } } }
        else if (message.event === 'plugin-meshy-spending') { for (const listener of [...this.spendingListeners]) { try { listener(message.reports) } catch { /* A listener's failure is its own. */ } } }
        // And the same for its ElevenLabs copies, pushed only to a desktop whose hello accepted `plugin-elevenlabs-spending`.
        else if (message.event === 'plugin-elevenlabs-spending') { for (const listener of [...this.elevenLabsSpendingListeners]) { try { listener(message.reports) } catch { /* A listener's failure is its own. */ } } }
        else if (message.event === 'detached-runs-elsewhere') this.runsElsewhereChanged(message.runs)
        else if (message.event === 'check-queue') { if (this.options.crossMachineEnabled === true) { this.checks = message.checks; this.checksChanged() } }
        // Pushed only to a desktop whose hello accepted `next-prompts` and that said it wants them (ADR-0173).
        else if (message.event === 'next-prompts') {
          const pushed = new Map(message.entries.map(entry => [entry.threadId, entry] as const))
          // What the host no longer holds is let go here too, so a prompt it dropped while this desktop was away goes.
          for (const [threadId, entry] of this.nextPromptEntries) if (!pushed.has(threadId)) this.nextPromptChanged({ ...entry, prompt: null })
          for (const entry of pushed.values()) this.nextPromptChanged(entry)
        }
        else if (message.event === 'next-prompt') this.nextPromptChanged(message.entry)
        else if (message.event === 'delegation-relay-ask') {
          // A host pushes asks only to a desktop whose hello accepted the feature, so one may come before that hello's answer.
          if (this.relays) {
            if (!this.relayListeners.size) { if (this.heldAsks.length < 64) this.heldAsks.push({ askId: message.askId, ask: message.ask }) }
            else for (const listener of [...this.relayListeners]) { try { listener(message.askId, message.ask) } catch { /* A listener's failure is its own. */ } }
          }
        }
        else if (message.event === 'watcher-tell-ask') {
          // Pushed only to a desktop whose hello accepted `watcher-tell`, so one may come before that hello's answer.
          if (this.options.watcherEnabled === true) {
            if (!this.tellListeners.size) { if (this.heldTells.length < 64) this.heldTells.push({ askId: message.askId, ask: message.ask }) }
            else for (const listener of [...this.tellListeners]) { try { listener(message.askId, message.ask) } catch { /* A listener's failure is its own. */ } }
          }
        }
        // Pushed only to a desktop whose hello accepted `browser` (ADR-0198); a picture only while this desktop watches its page.
        else if (message.event === 'browser') { if (this.supportsBrowser) for (const listener of [...this.browserListeners]) { try { listener(message.change) } catch { /* A listener's failure is its own. */ } } }
        else if (message.event === 'browser-frame') { if (this.supportsBrowser) for (const listener of [...this.frameListeners]) { try { listener(message.frame) } catch { /* A listener's failure is its own. */ } } }
        else if (message.event === 'delegation-remote-news') {
          // Only to a desktop whose hello accepted `delegation-remote` (#1316 part 2).
          if (this.supportsDelegationRemote) for (const listener of [...this.remoteNewsListeners]) {
            try { listener(message.caller, message.news, message.replies ?? []) } catch { /* A listener's failure is its own. */ }
          }
        }
        else if (message.event === 'coordination-changed') {
          if (this.supportsCoordinationViews) this.coordinationViewsChanged({ threadIds: message.threadIds })
        }
        else if (message.event === 'coordination-relay-ask') {
          if (this.options.parentCoordinationEnabled === true) {
            if (!this.coordinationRelayListeners.size) {
              if (this.heldCoordinationAsks.length < 64) this.heldCoordinationAsks.push({ askId: message.askId, ask: message.ask })
            } else {
              for (const listener of [...this.coordinationRelayListeners]) {
                try { listener(message.askId, message.ask) } catch { /* A listener's failure is its own. */ }
              }
            }
          }
        }
        else if (message.event === 'coordination-remote-news') {
          if (this.supportsCoordinationRelay) {
            const payload: CoordinationRemoteNewsPayload = {
              callerThreadId: message.callerThreadId,
              callerHostId: message.callerHostId,
              news: message.news,
              ...(message.replies ? { replies: message.replies } : {}),
              ...(message.exchange ? { exchange: message.exchange } : {}),
            }
            for (const listener of [...this.coordinationRemoteNewsListeners]) {
              try { listener(payload) } catch { /* A listener's failure is its own. */ }
            }
          }
        }
        else { this.pushErrorThread = message.threadId ?? null; if (message.threadId) this.tooLarge.add(message.threadId); this.options.onPushError?.(message.error.message) }
      } else {
        const pending = this.pending.get(message.id)
        if (!pending) { this.lateDetail(message); return }
        this.pending.delete(message.id); clearTimeout(pending.timer)
        if (message.ok) {
          if (pending.command) this.commandReplyPushEpochs.set(message.id, this.pushEpoch)
          pending.resolve(this.projectionReads.delete(message.id) ? this.keepProjection(message.result) : message.result)
        }
        // A host of another version refusing a request as unreadable is version skew, not a bad request.
        else if (message.error.code === 'invalid_request' && this.skewed()) pending.reject(new HostConnectionError(this.mismatchWords(), 'version_mismatch', pending.command ? message.id : undefined))
        else pending.reject(new HostConnectionError(message.error.message, message.error.code, pending.command ? message.id : undefined))
      }
    } catch (error) {
      const detail = error instanceof Error ? (KNOWN_ERROR_NAMES.has(error.name) ? error.name : 'Error') : undefined
      this.frames?.close('receive-error', detail)
    }
  }
  /**
   * A message this client cannot read. From a host of the same version it is a broken stream, and the
   * socket closes. From a host of another version it is skew: the request it answered fails with the
   * version sentence, or the sentence is reported the way a push error is, and the connection stays up.
   */
  private unreadable(raw: unknown): void {
    const kind = field(raw, 'event')
    const detail = typeof kind === 'string' ? (KNOWN_HOST_PUSH_EVENTS.has(kind) ? kind : 'unknown-event')
      : field(raw, 'id') !== undefined ? 'response' : undefined
    if (!this.skewed()) { this.frames?.close('unreadable-message', detail); return }
    const id = raw !== null && typeof raw === 'object' && 'id' in raw && typeof raw.id === 'string' ? raw.id : undefined
    const pending = id === undefined ? undefined : this.pending.get(id)
    // The sentence names no thread and no shell, so no arrival clears it; only a new connection does.
    if (id === undefined || !pending) { this.pushErrorThread = undefined; this.options.onPushError?.(this.mismatch()); return }
    this.pending.delete(id); clearTimeout(pending.timer)
    pending.reject(new HostConnectionError(this.mismatchWords(), 'version_mismatch', pending.command ? id : undefined))
  }
  /**
   * Validates a shell push's `kept` / `host.kept` lists against `this.certifiedParts` and prepares a lightweight
   * wire object for `hostPushSchema.safeParse`: required kept fields receive tiny static placeholders/scalars, while
   * optional kept fields stay omitted so Zod never re-parses or clones unchanged data. Returns `null` when `state` or
   * `host` is not a plain object (so the schema refuses it), and `undefined` when kept parts cannot be resolved.
   */
  private preparePushedParts(raw: Record<string, unknown>): PreparedShellPush | null | undefined {
    const state = raw.state
    if (state === null || typeof state !== 'object' || Array.isArray(state)) return null
    const wireTop = state as Record<string, unknown>
    const host = wireTop.host
    if (host === null || typeof host !== 'object' || Array.isArray(host)) return null
    const wireHost = host as Record<string, unknown>
    const keptRaw = Array.isArray(wireTop.kept) ? wireTop.kept as unknown[] : []
    const hostKeptRaw = Array.isArray(wireHost.kept) ? wireHost.kept as unknown[] : []
    if (keptRaw.length === 0 && hostKeptRaw.length === 0) {
      const rawTopKeys = new Set<string>()
      for (const key in wireTop) if (key !== 'kept' && Object.hasOwn(wireTop, key)) rawTopKeys.add(key)
      const rawHostKeys = new Set<string>()
      for (const key in wireHost) if (key !== 'kept' && Object.hasOwn(wireHost, key)) rawHostKeys.add(key)
      const rawLegacyManagement = wireTop.legacyManagement === true
      const hadLegacyAssignments = Array.isArray(wireTop.assignments) && wireTop.assignments.length > 0
      return { rawTopKeys, rawHostKeys, rawLegacyManagement, hadLegacyAssignments, wireTop, wireHost, kept: null, hostKept: null, base: null, projectsKept: false }
    }
    const base = this.certifiedParts
    if (base === null || field(raw.threads, 'base') !== base.revision) return undefined
    for (let index = 0; index < keptRaw.length; index++) {
      const key = keptRaw[index]
      if (typeof key !== 'string' || !base.rawTopKeys.has(key)) return undefined
    }
    for (let index = 0; index < hostKeptRaw.length; index++) {
      const key = hostKeptRaw[index]
      if (typeof key !== 'string' || !base.rawHostKeys.has(key)) return undefined
    }
    const kept = keptRaw as string[]
    const hostKept = hostKeptRaw as string[]
    const nextTop: Record<string, unknown> = {}
    for (const key in wireTop) if (key !== 'kept' && key !== 'host' && Object.hasOwn(wireTop, key)) setOwnProperty(nextTop, key, wireTop[key])
    for (let index = 0; index < kept.length; index++) {
      const key = kept[index]!
      if (Object.hasOwn(nextTop, key)) continue
      switch (key) {
        case 'configuration': nextTop.configuration = KEPT_PLACEHOLDER_CONFIGURATION; break
        case 'credentials': nextTop.credentials = KEPT_PLACEHOLDER_CREDENTIALS; break
        case 'draft': nextTop.draft = ''; break
        case 'notice': nextTop.notice = ''; break
        case 'error': nextTop.error = null; break
        case 'connection':
        case 'activeThreadId':
        case 'activeProjectId':
        case 'draftThreadId':
        case 'composing':
        case 'draftRequestId':
        case 'globalLaneBusy':
          nextTop[key] = base.top[key]; break
        // All optional AgentState fields and retired v1 wire fields stay omitted during Zod parse.
      }
    }
    const nextHost: Record<string, unknown> = {}
    for (const key in wireHost) if (key !== 'kept' && Object.hasOwn(wireHost, key)) setOwnProperty(nextHost, key, wireHost[key])
    let projectsKept = false
    for (let index = 0; index < hostKept.length; index++) {
      const key = hostKept[index]!
      if (Object.hasOwn(nextHost, key)) continue
      switch (key) {
        case 'projects': nextHost.projects = KEPT_EMPTY_ARRAY; projectsKept = true; break
        case 'capabilities': nextHost.capabilities = KEPT_PLACEHOLDER_CAPABILITIES; break
        case 'name': nextHost.name = ''; break
        case 'version': nextHost.version = ''; break
        case 'connected': nextHost.connected = base.host.connected; break
        // All optional AgentHostSnapshot fields stay omitted during Zod parse.
      }
    }
    nextTop.host = nextHost
    raw.state = nextTop
    const rawLegacyManagement = Object.hasOwn(wireTop, 'legacyManagement')
      ? wireTop.legacyManagement === true
      : base.rawLegacyManagement && kept.includes('legacyManagement')
    const hadLegacyAssignments = Object.hasOwn(wireTop, 'assignments')
      ? Array.isArray(wireTop.assignments) && wireTop.assignments.length > 0
      : base.hadLegacyAssignments && kept.includes('assignments')
    return {
      rawTopKeys: mergeWireKeys(wireTop, kept, base.rawTopKeys),
      rawHostKeys: mergeWireKeys(wireHost, hostKept, base.rawHostKeys),
      rawLegacyManagement,
      hadLegacyAssignments,
      wireTop,
      wireHost,
      kept,
      hostKept,
      base,
      projectsKept,
    }
  }
  /** Restores certified parsed references for kept fields onto `state` after `hostPushSchema.safeParse` succeeds. */
  private restoreCertifiedParts(prepared: PreparedShellPush, state: AgentState): void {
    const { base, kept, hostKept, wireTop, wireHost } = prepared
    if (!base) return
    const targetTop = state as unknown as Record<string, unknown>
    if (kept) {
      for (let index = 0; index < kept.length; index++) {
        const key = kept[index]!
        // `legacyManagement` is derived below from the combined raw flag + `assignments` state (protocolAgentStateSchema).
        if (key === 'legacyManagement' || Object.hasOwn(wireTop, key)) continue
        if (Object.hasOwn(base.top, key)) setOwnProperty(targetTop, key, base.top[key])
      }
      state.legacyManagement = prepared.rawLegacyManagement || prepared.hadLegacyAssignments
    }
    if (hostKept) {
      const targetHost = state.host as unknown as Record<string, unknown>
      for (let index = 0; index < hostKept.length; index++) {
        const key = hostKept[index]!
        if (Object.hasOwn(wireHost, key)) continue
        if (Object.hasOwn(base.host, key)) setOwnProperty(targetHost, key, base.host[key])
      }
    }
  }
  /** Keeps the answer to a thread read that timed out, as the answer in time would have been kept. */
  private lateDetail(message: HostResponse): void {
    const threadId = this.lateDetails.get(message.id)
    if (threadId === undefined) return
    this.lateDetails.delete(message.id)
    if (!message.ok) return
    const detail = agentThreadDetailResultSchema.safeParse(message.result)
    if (detail.success) this.cacheDetail(threadId, detail.data)
  }
  /**
   * Puts a shell's model catalog back as the host wrote it. A shell naming the revision this connection was last sent
   * whole leaves `models` out; one carrying it is remembered. The revision itself is the wire's, and goes no further.
   * False for a shell naming a revision this connection was never sent.
   *
   * Once a catalog has been read, a shell naming its revision is read with an empty catalog instead and handed that
   * reading afterwards (`adoptCatalog`), so no shell reads the catalog again and every one carries the same frozen array:
   * a push, a command's answer and a `shell` read alike (#996). The raw `host` object is the key, for the schema reads it
   * when the push arrives or when the caller reads the answer.
   */
  private restoreCatalog(shell: unknown): boolean {
    const host = field(shell, 'host')
    const revision = field(host, 'modelsRevision')
    if (typeof revision !== 'number') return true
    const wire = host as { models?: unknown; modelsRevision?: unknown }
    // A revision names one content, so a catalog carried whole again under the revision already read keeps that reading.
    if (wire.models !== undefined) this.catalog = { revision, models: wire.models, ...this.catalog?.revision === revision && this.catalog.certified ? { certified: this.catalog.certified } : {} }
    else if (this.catalog?.revision === revision && this.catalog.certified) { wire.models = []; this.readCatalogs.set(wire, this.catalog.certified) }
    else if (this.catalog?.revision === revision) wire.models = this.catalog.models
    else return false
    this.namedCatalogs.set(wire, revision)
    delete wire.modelsRevision
    return true
  }
  /**
   * After a shell restored by `restoreCatalog` is read: the catalog already read for its revision in place of the empty
   * one it was read with, or, the first time its revision is read, that reading, frozen and kept as the revision's.
   */
  private adoptCatalog(raw: unknown, read: unknown): void {
    const wire = field(raw, 'host'), host = field(read, 'host') as AgentState['host'] | undefined
    if (wire === null || typeof wire !== 'object' || !host) return
    const held = this.readCatalogs.get(wire)
    if (held) { host.models = held; return }
    const revision = this.namedCatalogs.get(wire), catalog = this.catalog
    // A host from before November 21, 2026 still lists the Claude and GPT models its agy offers; Antigravity is Gemini only (ADR-0212).
    if (revision !== undefined && catalog?.revision === revision) {
      host.models = catalog.certified ??= immutableModels(host.models.filter(keepCatalogModel))
      return
    }
    // Legacy full shells without `modelsRevision` get the same Gemini-only filter without extra copying when already clean.
    if (Array.isArray(host.models) && !host.models.every(keepCatalogModel)) host.models = immutableModels(host.models.filter(keepCatalogModel))
  }
  /** Whether the host runs another Sotto version than this client, by what it advertised. */
  private skewed(): boolean { return this.hostVersion !== undefined && this.hostVersion !== this.clientVersion }
  /**
   * The version sentence for this host, which says which side to bring up to date. A host already on the version this
   * computer is downloading needs nothing: this computer's restart brings the two together.
   */
  /** The version sentence for this host, in the interface language shown now. */
  private mismatch(): string { return i18n._(this.mismatchWords().saved) }
  private mismatchWords(): FailureWords {
    const version = this.hostVersion
    if (this.aheadForRestart() && version !== undefined) return CONNECT_FAILURES.aheadForRestart(version)
    if (this.hostIsNewer()) return CONNECT_FAILURES.newerHost()
    // A host that said which older Sotto it runs is offered an update on the Threads page (ADR-0040).
    const client = this.clientVersion, owned = this.options.owned ?? false
    if (hostIsOlder(this.hostVersion, client)) return owned ? CONNECT_FAILURES.olderOwned(client) : CONNECT_FAILURES.olderNotOwned(client)
    return owned ? CONNECT_FAILURES.differentOwned(client) : CONNECT_FAILURES.differentNotOwned(client)
  }
  /** Whether the host runs the version this computer's waiting update brings, ahead of this computer (ADR-0077). */
  aheadForRestart(): boolean { return this.hostVersion !== undefined && this.hostVersion !== this.clientVersion && this.hostVersion === this.options.waitingVersion?.() }
  /**
   * Whether the host last advertised a later Sotto than this client: stopping it would not help. By release number, and
   * by Owl build order when both sides run Owl, so a later Owl build of the same release counts as newer (ADR-0077).
   */
  hostIsNewer(): boolean {
    if (hostIsNewer(this.hostVersion, this.clientVersion)) return true
    const host = this.hostVersion
    return host !== undefined && getReleaseTrack(host) === 'owl' && getReleaseTrack(this.clientVersion) === 'owl' && compareOwlHostTarget(host, this.clientVersion) === 1
  }
  /** The Sotto version the host last advertised on this connection, if it said one. */
  sottoVersion(): string | undefined { return this.hostVersion }
  /** Reads what the host answered; from a host of another version, an answer this client cannot read is named as skew. */
  private read<T>(schema: z.ZodType<T>, value: unknown): T {
    const parsed = schema.safeParse(value)
    if (parsed.success) { this.adoptCatalog(value, parsed.data); this.adoptCatalog(field(value, 'shell'), field(parsed.data, 'shell')); return parsed.data }
    if (this.skewed()) throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
    throw parsed.error
  }
  /**
   * What changed in an observed thread since a revision. It applies only to the revision this client
   * holds, the way the window applies one over IPC, and is then passed on as it came, so the window
   * applies it to that same revision. Anything else reads the whole thread, once however many deltas
   * miss; a delta that what is held already covers is dropped.
   */
  private applyDelta(threadId: string, delta: AgentThreadDetailDelta): void {
    if (delta.threadId !== threadId) throw new HostConnectionError(t`The host returned a different thread. Refresh before continuing.`, 'invalid_request')
    if (!this.threadAvailable(threadId)) return
    const held = this.details.get(threadId)
    if (held && delta.revision <= held.revision) return
    const applied = held ? applyAgentThreadDetailDelta(held, delta) : null
    const reading = applied === null ? this.reads.get(threadId) : undefined
    if (reading) { void reading.then(() => { this.applyDelta(threadId, delta) }, () => { this.behind.add(threadId); this.resync(threadId) }); return }
    if (applied === null) { this.behind.add(threadId); this.resync(threadId); return }
    this.details.set(threadId, applied)
    for (const listener of [...this.detailListeners]) { try { listener(structuredClone(delta)) } catch { this.listenerErrors += 1 } }
    if (this.pushErrorThread === threadId) this.clearPushError()
  }
  /**
   * Whether the host's pushes keep `threadId` current here: observed, and either being read whole or held with nothing
   * missed since. A read that failed after a missed delta leaves the thread behind, so the next command reads it again.
   */
  private follows(threadId: string): boolean {
    return this.confirmedObserved.has(threadId) && (this.resyncing.has(threadId) || Boolean(this.details.get(threadId)) && !this.behind.has(threadId))
  }
  /** Reads a thread whole after a delta could not follow it. A thread too large to send is reported, not asked for again. */
  private resync(threadId: string): void {
    if (!this.threadAvailable(threadId) || this.resyncing.has(threadId) || this.tooLarge.has(threadId)) return
    this.resyncing.add(threadId)
    void this.readThreadDetail(threadId).catch((error: unknown) => { this.reportedTooLarge(threadId, error) })
      .finally(() => { this.resyncing.delete(threadId) })
  }
  /** Reports a thread the host said is too large to send, so nothing asks for it again; false for any other failure. */
  private reportedTooLarge(threadId: string, error: unknown): boolean {
    if (!(error instanceof HostConnectionError) || error.code !== 'too_large') return false
    this.tooLarge.add(threadId); this.pushErrorThread = threadId; this.options.onPushError?.(error.message)
    return true
  }
  /** Keeps the event page a shell push carried, and reads on when the page says there is more. */
  private pushedEvents(page: HostEventPage): void { this.cacheEvents(page); if (page.hasMore) this.catchUp() }
  private catchUp(): void {
    if (this.catchup) return
    const task = (async () => {
      let page = await this.readEvents(this.latestSeq)
      while (page.hasMore) page = await this.readEvents(this.latestSeq)
    })()
    this.catchup = task
    void task.finally(() => { if (this.catchup === task) this.catchup = undefined }).catch(() => undefined)
  }
  private call(operation: HostOperation, id: string = randomUUID(), onPlacement?: () => void, timeoutMs = 120000): Promise<unknown> {
    if (operation.op === 'watcher-read' || operation.op === 'watcher-control') {
      const held = this.heldWatcherProvider(operation.request)
      if (held) return Promise.resolve(heldWatcherRefusal(held))
    }
    if (operation.op === 'command') {
      // An unknown wire command is the host's to refuse, with its version and unsupported-request wording.
      const parsed = protocolAgentCommandSchema.safeParse(operation.command)
      if (parsed.success) {
        try { this.requireCommandAvailable(commandFromProtocolV1(parsed.data)) }
        catch (error) { return Promise.reject(error) }
      }
    }
    const threadId = 'threadId' in operation ? operation.threadId : 'request' in operation && 'threadId' in operation.request ? operation.request.threadId
      : 'answer' in operation && operation.answer && 'threadId' in operation.answer ? operation.answer.threadId : operation.op === 'command' ? this.commandThreadId(operation.command) : undefined
    if (!this.threadAvailable(threadId)) return Promise.reject(new Error(this.threadRefusal(threadId)))
    const frames = this.frames, session = this.session
    if (!frames || !session) return Promise.reject(new HostRequestUnanswered(CONNECT_FAILURES.requestDisconnected(), 'unsent'))
    if (this.pending.has(id) || this.pending.size >= 32) return Promise.reject(new HostConnectionError(CONNECT_FAILURES.requestPending(), 'busy'))
    return new Promise((resolve, reject) => {
      const command = operation.op === 'command'
      const timer = setTimeout(() => {
        this.pending.delete(id)
        if (operation.op === 'detail') { this.lateDetails.set(id, operation.threadId); if (this.lateDetails.size > 32) this.lateDetails.delete(this.lateDetails.keys().next().value!) }
        reject(new HostRequestTimeoutError(command ? CONNECT_FAILURES.commandUnconfirmed() : CONNECT_FAILURES.requestTimeout(), command ? id : undefined))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, command })
      onPlacement?.()
      if (!frames.send({ v: 1, id, session: session.session, ...operation })) { clearTimeout(timer); this.pending.delete(id); reject(new HostRequestUnanswered(CONNECT_FAILURES.closedBeforeConfirmed(), 'unsent', command ? id : undefined)) }
    })
  }
  private validateState(state: AgentState, delta?: { readonly replaced: readonly number[]; readonly projectsKept: boolean }): void {
    const hostId = this.session?.hostId
    if (!hostId) return
    if (state.hostId !== hostId || state.host.hostId !== hostId) throw new HostConnectionError(CONNECT_FAILURES.anotherIdentity(), 'unauthenticated')
    if (delta && this.validatedSessionHostId === hostId && this.cached !== undefined) {
      for (let index = 0; index < delta.replaced.length; index++) {
        const thread = state.host.threads[delta.replaced[index]!]
        if (thread?.hostId && thread.hostId !== hostId) throw new HostConnectionError(CONNECT_FAILURES.anotherIdentity(), 'unauthenticated')
      }
      if (!delta.projectsKept && state.host.projects.some(project => project.hostId && project.hostId !== hostId)) {
        throw new HostConnectionError(CONNECT_FAILURES.anotherIdentity(), 'unauthenticated')
      }
      return
    }
    if (state.host.threads.some(thread => thread.hostId && thread.hostId !== hostId) || state.host.projects.some(project => project.hostId && project.hostId !== hostId)) {
      throw new HostConnectionError(CONNECT_FAILURES.anotherIdentity(), 'unauthenticated')
    }
    this.validatedSessionHostId = hostId
  }
  private preserveConnectionFeedback(previous: string): void {
    for (const text of this.quietConnectionNotices.keys()) this.quietConnectionNotices.set(text, previous)
  }
  private publish(state: AgentState, authoritative = false, options?: { readonly fromPush?: boolean; readonly replaced?: readonly number[]; readonly projectsKept?: boolean }): void {
    const delta = options?.replaced !== undefined && this.cached !== undefined && this.cached === this.cachedFromPush
      ? { replaced: options.replaced, projectsKept: options.projectsKept === true }
      : undefined
    this.validateState(state, delta)
    const dormantBefore = this.dormantProviderThreads.size
    if (this.held.size > 0) {
      if (delta && this.cached !== undefined && state.host.models === this.cached.host.models) {
        for (let index = 0; index < delta.replaced.length; index++) {
          const thread = state.host.threads[delta.replaced[index]!]
          if (!thread) continue
          const provider = heldProviderOfThread(thread, state.host, this.held)
          if (!provider) continue
          const known = this.dormantProviderThreads.get(thread.id)
          if (known?.provider !== provider || known.projectId !== thread.projectId) {
            this.dormantProviderThreads.set(thread.id, { projectId: thread.projectId, provider })
          }
        }
      } else {
        rememberDormantProviderThreads(this.dormantProviderThreads, state.host, this.held)
      }
    }
    if (!this.quietConnectionNotices.has(state.notice)) this.preserveConnectionFeedback(state.notice)
    delete state.clientScoped; delete state.connections
    if (authoritative) this.snapshotEpoch++
    const retainedHostId = this.retainedHostId()
    if (this.retainedDrafts.needsThreadIdentification(retainedHostId)) {
      this.retainedDrafts.identifyThreads(retainedHostId, state.host.threads.map(thread => ({ id: thread.id, kind: thread.kind,
        providerId: requestDraftProvider(state.host, thread, state.configuration.provider) })))
    }
    for (let edit of this.retainedDrafts.list(retainedHostId)) {
      const attempt = edit.sendAttempt
      if (attempt?.packetDigest && state.deliveries?.some(item => item.threadId === edit.draft.threadId
        && item.draftId === attempt.draftId && item.status === 'failed' && item.packetDigest === attempt.packetDigest)) {
        const kept = { ...edit }; delete kept.sendAttempt; edit = kept; this.retainedDrafts.put(edit)
      }
      const accepted = [...(state.deliveredDrafts ?? []), ...(state.followupReceipts ?? []),
        ...(state.deliveries ?? []).filter(item => item.status === 'accepted')]
      if (edit.sendAttempt && accepted.some(item => item.threadId === edit.draft.threadId && item.draftId === edit.sendAttempt!.draftId)
        && edit.sendAttempt.draftId !== edit.draft.draftId) {
        const { sendAttempt, ...kept } = edit
        edit = { ...kept, ...(edit.draft.requestId === sendAttempt.requestId ? {
          draft: { ...edit.draft, requestId: null }, questionsDigest: null, saved: false, recovery: true,
        } : {}) }
        this.retainedDrafts.put(edit)
      }
      if ([...accepted, ...(!edit.sendAttempt ? state.obsoleteDrafts ?? [] : [])]
        .some(delivery => delivery.threadId === edit.draft.threadId && (delivery.draftId === edit.draft.draftId
          || edit.saved && delivery.draftId === edit.hostDraftId))) {
        this.retainedDrafts.remove(edit.hostId, edit.draft.threadId, edit.draft.draftId)
      } else if (authoritative && edit.saved && !edit.sendAttempt) {
        const exists = state.host.threads.some(thread => thread.id === edit.draft.threadId)
        const revision = state.threadDrafts?.find(item => item.threadId === edit.draft.threadId)?.draftId
          ?? state.threadDraftPersistence?.find(item => item.threadId === edit.draft.threadId)?.draftId
        if (!exists || revision !== edit.hostDraftId) this.retainedDrafts.remove(edit.hostId, edit.draft.threadId, edit.draft.draftId)
      }
    }
    const previousCached = this.cached
    const incrementalIndex = delta !== undefined && previousCached !== undefined
      && this.indexedThreads === previousCached.host.threads
      && state.host.threads.length === this.threadsById.size
    if (incrementalIndex) {
      let aligned = true
      for (let index = 0; index < delta.replaced.length; index++) {
        const position = delta.replaced[index]!
        const nextThread = state.host.threads[position], prevThread = previousCached.host.threads[position]
        if (!nextThread || !prevThread || nextThread.id !== prevThread.id) { aligned = false; break }
        this.threadsById.set(nextThread.id, nextThread)
      }
      if (!aligned) {
        this.threadsById.clear()
        for (const thread of state.host.threads) if (!this.threadsById.has(thread.id)) this.threadsById.set(thread.id, thread)
      }
    } else {
      this.threadsById.clear()
      for (const thread of state.host.threads) if (!this.threadsById.has(thread.id)) this.threadsById.set(thread.id, thread)
    }
    this.indexedThreads = state.host.threads
    const incrementalPrune = delta !== undefined && previousCached !== undefined
      && this.dormantProviderThreads.size === dormantBefore
      && state.host.models === previousCached.host.models
      && state.configuration.provider === previousCached.configuration.provider
    this.cached = state
    this.cachedFromPush = options?.fromPush === true ? state : undefined
    if (incrementalPrune) {
      let anyBecameUnavailable = false
      for (let index = 0; index < delta.replaced.length; index++) {
        const thread = state.host.threads[delta.replaced[index]!]
        if (thread && !this.threadAvailable(thread.id)) {
          this.details.delete(thread.id)
          anyBecameUnavailable = true
        }
      }
      if (anyBecameUnavailable && this.storedEvents.size > 0) {
        for (const [seq, event] of this.storedEvents) if (!this.threadAvailable(event.threadId)) this.storedEvents.delete(seq)
      }
    } else {
      for (const id of this.details.keys()) if (!this.threadAvailable(id)) this.details.delete(id)
      for (const [seq, event] of this.storedEvents) if (!this.threadAvailable(event.threadId)) this.storedEvents.delete(seq)
    }
    this.notifyState()
    if (this.pushErrorThread === null) this.clearPushError()
  }
  /**
   * New acceptance evidence changes recovery, but does not mean an unreadable shell has arrived. Listeners are handed
   * `view()`, read in place as a local host's broadcast is: the router, the only one, reads a few fields of it and builds
   * what it publishes from its own read. A whole copy of the shell with every held detail laid over it was made on every
   * push, up to twenty a second while anything on the host streamed (#996).
   */
  private notifyState(): void {
    if (!this.listeners.size) return
    const view = this.view()
    for (const listener of [...this.listeners]) { try { listener(view) } catch { this.listenerErrors += 1 } }
  }
  private clearPushError(): void { this.pushErrorThread = undefined; this.options.onPushErrorCleared?.() }
  private cacheDetail(threadId: string, detail: AgentThreadDetail | null): void {
    if (detail && detail.threadId !== threadId) throw new HostConnectionError(t`The host returned a different thread. Refresh before continuing.`, 'invalid_request')
    if (!this.threadAvailable(threadId)) return
    const current = this.details.get(threadId)
    if (detail && current && detail.revision < current.revision) return
    this.details.set(threadId, detail); this.tooLarge.delete(threadId); this.behind.delete(threadId)
    if (detail) for (const listener of [...this.detailListeners]) { try { listener(detail) } catch { this.listenerErrors += 1 } }
    if (this.pushErrorThread === threadId) this.clearPushError()
  }
  private sameGeneration(generation: number): void { if (generation !== this.generation) throw new HostConnectionError(CONNECT_FAILURES.earlierConnection(), 'disconnected') }
  private cacheEvents(page: HostEventPage, advance = true): void {
    for (const event of page.events) if (this.threadAvailable(event.threadId)) this.storedEvents.set(event.seq, event)
    if (advance) this.latestSeq = Math.max(this.latestSeq, page.latestSeq)
    while (this.storedEvents.size > 10000) this.storedEvents.delete(this.storedEvents.keys().next().value!)
  }
  state(): AgentState {
    const shell = this.shell()
    return { ...shell, host: { ...shell.host, threads: shell.host.threads.map(thread => { const detail = this.details.get(thread.id); return detail ? { ...thread, messages: detail.messages, activities: detail.activities } : thread }) } }
  }
  /** Allocated only when both startup gates allow the owned room read. */
  readonly watcherRoomThreads?: (threadIds: readonly string[]) => WatcherRoomThreadInput[]
  /** A thread's kind from the cached shell, without copying it; before a shell arrives it refuses as `shell()` does (#917). */
  threadKind(threadId: string): AgentThread['kind'] {
    if (!this.cached) throw new Error(t`Connect to the host before reading its state.`)
    return this.threadById(threadId)?.kind
  }
  shell(): AgentState {
    if (!this.cached) throw new Error(t`Connect to the host before reading its state.`)
    return this.withRetained(structuredClone(this.cached), this.retainedDrafts.list(this.retainedHostId()))
  }
  /**
   * The shell without a copy of the host's push, for a reader that only reads: the router building what it publishes, a
   * Watcher read, the host-update check. Each push replaces the cached state and nothing writes into it, and what this
   * lays over it replaces fields rather than editing them. Each of those readers made a whole structured clone of every
   * remote host's state on every change of any host (October 19, 2026).
   */
  view(): AgentState {
    if (!this.cached) throw new Error(t`Connect to the host before reading its state.`)
    return this.withRetained({ ...this.cached }, this.retainedDrafts.read(this.retainedHostId()))
  }
  /**
   * The shell as this desktop shows it: the drafts it holds for the host laid over the host's own state. `drafts` are copies
   * for `shell`, whose caller may change what it is given, and the store's own for `view`, whose reader only reads.
   */
  private withRetained(state: AgentState, drafts: readonly Readonly<RetainedDraft>[]): AgentState {
    state.notice = this.quietConnectionNotices.get(state.notice) ?? state.notice
    for (const edit of drafts) {
      const draft = edit.saved && edit.hostDraftId ? { ...edit.draft, draftId: edit.hostDraftId } : edit.draft
      state.threadDrafts = [...(state.threadDrafts ?? []).filter(draft => draft.threadId !== edit.draft.threadId), draft]
      if (edit.saved && edit.hostDraftId) state.threadDraftPersistence = [...(state.threadDraftPersistence ?? []).filter(item => item.threadId !== draft.threadId),
        { threadId: draft.threadId, draftId: edit.hostDraftId, status: 'saved' }]
      if ((state.draftThreadId ?? state.activeThreadId) === edit.draft.threadId && edit.editing !== false) {
        state.composing = true; state.draftThreadId = edit.draft.threadId; state.draftRequestId = edit.draft.requestId
        state.draft = edit.draft.text; state.draftAttachments = edit.draft.attachments
      }
    }
    const refusal = this.recoveryError
    if (refusal && !state.error) {
      const edit = drafts.find(item => item.draft.threadId === refusal.threadId)
      if (edit && !edit.saved && edit.draft.draftId === refusal.draftId) state.error = refusal.message
    }
    if (!state.error && drafts.some(edit => edit.sendAttempt)) state.error = i18n._(REMOTE_SEND_UNCERTAIN)
    return state
  }
  threadDetail(threadId: string): AgentThreadDetail | null { if (!this.threadAvailable(threadId)) return null; return structuredClone(this.details.get(threadId) ?? null) }
  events(afterSeq: number, threadId?: string, limit?: number): StoredThreadEvent[] {
    const events = [...this.storedEvents.values()].filter(event => this.threadAvailable(event.threadId) && event.seq > afterSeq && (!threadId || event.threadId === threadId)).sort((a, b) => a.seq - b.seq)
    return structuredClone(limit !== undefined && limit >= 0 ? events.slice(0, limit) : events)
  }
  subscribe(listener: (state: AgentState) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  subscribeThreadDetail(listener: (detail: AgentThreadDetailUpdate) => void): () => void { this.detailListeners.add(listener); return () => this.detailListeners.delete(listener) }
  async readShell(): Promise<AgentState> { const generation = this.generation, epoch = this.snapshotEpoch; const state = this.read(protocolAgentStateSchema, await this.call({ op: 'shell' })); this.sameGeneration(generation); if (epoch === this.snapshotEpoch) this.publish(state, true); return this.shell() }
  /** An intervening push can precede a queued save or follow it. Only a read after its ACK settles that order. */
  private refreshRetainedShell(): void {
    this.retainedRefreshRequested = true
    if (this.retainedRefresh) return
    const generation = this.generation
    const task = (async () => {
      while (this.retainedRefreshRequested && generation === this.generation) {
        this.retainedRefreshRequested = false
        try { await this.readShell() } catch { break } // Keep the exact acknowledged copy until a later observation.
      }
    })()
    this.retainedRefresh = task
    void task.finally(() => { if (this.retainedRefresh === task) this.retainedRefresh = undefined }).catch(() => undefined)
  }
  async checkRequestAnswer(answer: HostAnswerTarget, _client?: ClientIdentity): Promise<void> {
    void _client // The socket's authenticated pairing supplies authority on the host.
    if (!this.threadAvailable(answer.threadId)) throw new Error(this.threadRefusal(answer.threadId))
    if (!this.features.includes('answer-check')) throw new Error(t`Update the host before checking this unconfirmed answer. Your saved answer is kept.`)
    this.flushCompose()
    const generation = this.generation
    const state = this.read(protocolAgentStateSchema, await this.call({ op: 'check-answer', answer }))
    this.sameGeneration(generation); this.publish(state)
  }
  async readThreadDetail(threadId: string): Promise<AgentThreadDetail | null> {
    if (!this.threadAvailable(threadId)) return null
    const generation = this.generation
    // The answer itself is what a waiting delta waits on, so the read takes no more turns to settle than it did: what
    // follows a failed read, such as a resync's end, happens when it did (#1990). Its own continuation holds the answer
    // before a waiting delta's, which was made after it.
    const answer = this.call({ op: 'detail', threadId })
    this.reads.set(threadId, answer)
    let result: unknown
    try { result = await answer } finally { if (this.reads.get(threadId) === answer) this.reads.delete(threadId) }
    const detail = this.read(agentThreadDetailResultSchema, result); this.sameGeneration(generation); this.cacheDetail(threadId, detail)
    return this.threadDetail(threadId)
  }
  async readEvents(afterSeq: number, threadId?: string): Promise<HostEventPage> { if (!this.threadAvailable(threadId)) return { events: [], latestSeq: this.latestSeq, hasMore: false }; const page = this.read(hostEventPageSchema, await this.call({ op: 'events', afterSeq, ...(threadId ? { threadId } : {}) })); this.cacheEvents(page, threadId === undefined); return page }
  /** Observing a thread again lets one the host found too large be tried again: the host sends whole each observed thread this client does not hold. */
  /** `shown`: false while this desktop's window is behind another app (ADR-0092); absent, its threads are shown. */
  async observe(threadIds: string[], shown = true): Promise<void> {
    threadIds = threadIds.filter(id => this.threadAvailable(id))
    const requested = [...threadIds]
    this.observed = requested; this.confirmedObserved = new Set(); this.shown = shown
    for (const id of threadIds) this.tooLarge.delete(id)
    // A host from before the seen record refuses a field it does not know, and counts every observed thread as shown.
    const call = this.call({ op: 'observe', threadIds, ...(!shown && this.features.includes('failure-seen') ? { shown: false as const } : {}) })
    const observing = this.observing = { threadIds: new Set(requested), done: call.then(() => { if (this.observed === requested) this.confirmedObserved = new Set(requested) }) }
    try { await observing.done } finally { if (this.observing === observing) this.observing = undefined }
  }
  /**
   * A thread's history as the window asks for it (#996). A thread this connection follows is answered from the copy the
   * host's pushes keep current, and one an unanswered observe names from the copy that observe brings: the host sends
   * each newly observed thread whole before it answers. Anything else is read from the host. Reading each of them again
   * cost a whole-thread download as a thread came on screen and as the window caught up on one it already held. The
   * copy is not made again: the router builds the window's own from it, and the window is sent a serialized one.
   */
  async windowDetail(threadId: string): Promise<AgentThreadDetail | null> {
    if (!this.threadAvailable(threadId)) return null
    const observing = this.observing
    if (observing?.threadIds.has(threadId)) await observing.done.catch(() => undefined)
    const held = this.details.get(threadId)
    // A thread the host could not send is answered by a read, which reports it, never by an older copy.
    if (held && this.follows(threadId) && !this.resyncing.has(threadId) && !this.tooLarge.has(threadId) && this.threadAvailable(threadId)) return held
    return this.readThreadDetail(threadId)
  }
  get supportsAtomicSend(): boolean { return this.features.includes('atomic-send') }
  get supportsWatcherControl(): boolean { return this.options.watcherEnabled === true && this.features.includes('watcher-control') }
  get supportsWatcherReads(): boolean { return this.options.watcherEnabled === true && this.features.includes('watcher-reads') }
  /** The host sends Watcher's progress apart from its projection (`watcher-progress`, ADR-0073's November 10, 2026 amendment). */
  get supportsWatcherProgress(): boolean { return this.supportsWatcherReads && this.features.includes('watcher-progress') }
  get supportsWatcherStandingWatch(): boolean { return this.supportsWatcherReads && this.features.includes('watcher-standing-watch') }
  get supportsWatcherWorkSettled(): boolean { return this.supportsWatcherReads && this.features.includes('watcher-work-settled') }
  get supportsWatcherOutcomes(): boolean { return this.supportsWatcherReads && this.features.includes('watcher-outcomes') }
  /** A stable desktop never marks a start as a check, so it uses no host's queue (#1312, ADR-0072). */
  get supportsWatcherCheckQueue(): boolean { return this.options.crossMachineEnabled === true && this.supportsWatcherControl && this.features.includes('watcher-check-queue') }
  /** Only a desktop that uses the host's queue stops a check waiting in it (#1637). */
  get supportsWatcherNewOwner(): boolean { return this.supportsWatcherReads && this.features.includes('watcher-new-owner') }
  get supportsWatcherCheckStop(): boolean { return this.supportsWatcherCheckQueue && this.features.includes('watcher-check-stop') }
  get supportsWatcherMuse(): boolean { return this.supportsWatcherReads && this.features.includes('watcher-muse') }
  get supportsWatcherCursor(): boolean { return this.supportsWatcherReads && this.features.includes('watcher-cursor') }
  /** The host lists `watcher-antigravity`: it takes Watcher requests whose identity names Antigravity (ADR-0212). */
  get supportsWatcherAntigravity(): boolean { return this.supportsWatcherReads && this.features.includes('watcher-antigravity') }
  private heldWatcherProvider(request: WatcherHostRead | WatcherHostControl): HeldProviderNames | undefined {
    return heldProviderOfWatcherRequest(request, this.held, this.cached?.host, this.dormantProviderThreads)
  }
  async watcherControl(request: WatcherHostControl, _client?: ClientIdentity, guard?: () => void): Promise<unknown> {
    void _client // The socket's authenticated pairing supplies authority on the host.
    if (!this.supportsWatcherControl || !this.supportsWatcherReads) throw new HostConnectionError(t`Update this host before Watcher directs its threads. Nothing was sent.`, 'invalid_request')
    const held = this.heldWatcherProvider(request)
    if (held) return heldWatcherRefusal(held)
    guard?.()
    return watcherToolSchemas[request.call.name].output.parse(watcherResultFromHostV1(await this.call({ op: 'watcher-control', request })))
  }
  subscribeWatcher(listener: (projection: WatcherHostProjection | undefined) => void): () => void { this.watcherListeners.add(listener); return () => this.watcherListeners.delete(listener) }
  cachedWatcherProjection(master: WatcherIdentity): WatcherHostProjection | undefined {
    const projection = this.cachedWatcher
    return this.options.watcherEnabled === true && projection && projection.hostId === this.cached?.host.hostId
      && JSON.stringify(projection.master) === JSON.stringify(master) ? projection : undefined
  }
  async watcherRead(request: WatcherHostRead): Promise<unknown> {
    if (!this.supportsWatcherReads) throw new HostConnectionError(t`Update this host before Watcher reads its threads.`, 'invalid_request')
    if (request.standingWatches !== undefined && !this.supportsWatcherStandingWatch) throw new HostConnectionError(t`Update this host before Watcher watches its threads. Nothing was changed.`, 'invalid_request')
    if (request.adopt !== undefined && !this.supportsWatcherNewOwner) throw new HostConnectionError(t`Update this host before a new Watcher takes over its threads. Nothing was changed.`, 'invalid_request')
    const held = this.heldWatcherProvider(request)
    if (held) return heldWatcherRefusal(held)
    if (request.call) return watcherToolSchemas[request.call.name].output.parse(watcherResultFromHostV1(await this.call({ op: 'watcher-read', request })))
    const id = randomUUID()
    if (this.supportsWatcherProgress) this.projectionReads.add(id)
    try {
      const result = await this.call({ op: 'watcher-read', request }, id)
      if (result instanceof KeptProjection) return result.projection
      this.cachedWatcher = watcherHostProjectionSchema.parse(result)
      return this.cachedWatcher
    } finally { this.projectionReads.delete(id) }
  }
  /**
   * Keeps the projection a scope read answered with as its answer arrives, before any push read after it, so what this
   * connection holds is what the host measures its next progress push from (`watcher-progress`), and tells Watcher of it
   * when it is not the projection held. An answer that is not a projection is handed on as it came, for the caller to
   * refuse.
   */
  private keepProjection(result: unknown): unknown {
    const read = watcherHostProjectionSchema.safeParse(result)
    if (!read.success) return result
    const moved = this.cachedWatcher?.revision !== read.data.revision
    this.cachedWatcher = read.data
    // The host counts this answer as written, so it pushes this projection to nobody. A read that brings a projection
    // this connection did not hold tells Watcher here, as that push would have: a receipt, an ownership change or new
    // evidence in it must not wait for the next push.
    if (moved && this.options.watcherEnabled === true && this.cached) {
      for (const listener of [...this.watcherListeners]) { try { listener(read.data) } catch { this.listenerErrors += 1 } }
      this.notifyState()
    }
    return new KeptProjection(read.data)
  }
  get supportsDraftRevisions(): boolean { return this.features.includes('draft-revisions') }
  /** The host lists `pull-request-babysit`: it babysits and takes the user's Babysit pull request (ADR-0061 decision 11). */
  get supportsBabysitting(): boolean { return this.features.includes('pull-request-babysit') }
  /** The host lists `thread-delete`: it deletes one of its settled threads when asked (ADR-0140). */
  get supportsThreadDelete(): boolean { return this.features.includes('thread-delete') }
  /** The host lists `project-git-init`: it runs `git init` in the folder a new project is made in when asked. */
  get supportsProjectGitInit(): boolean { return this.features.includes('project-git-init') }
  /** The host lists `owlets`: it makes and changes owlets (ADR-0213). */
  get supportsOwlets(): boolean { return this.features.includes('owlets') }
  async command(command: AgentCommand, _client?: ClientIdentity, commandId?: string): Promise<AgentState> {
    this.requireCommandAvailable(command)
    const refusal = managementCommandRefusal(command)
    if (refusal) throw new HostConnectionError(refusal, 'forbidden')
    if (this.view().legacyManagement && !LEGACY_MANAGEMENT_ALLOWED_COMMANDS.has(command.type)) {
      throw new HostConnectionError(LEGACY_MANAGEMENT_UPDATE, 'forbidden')
    }
    this.recoveryError = undefined
    const admitted = structuredClone(command)
    // A host from before babysitting would refuse the command with no word of why; this says which side to update.
    if ((admitted.type === 'babysit-pull-request' || admitted.type === 'stop-babysitting') && !this.supportsBabysitting) throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
    if ((admitted.type === 'delete-thread' || admitted.type === 'preview-delete-thread') && !this.supportsThreadDelete) throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
    if (admitted.type === 'create-project' && admitted.gitInit && !this.supportsProjectGitInit) throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
    if (admitted.type === 'reclaim-thread-worktree' && admitted.afterSettle) this.offers('settle-worktree-cleanup')
    // A host from before the window's own refresh (#820) would refuse the field; it reads the folder as any refresh instead.
    if (admitted.type === 'refresh-thread-worktree' && admitted.background !== undefined && !this.features.includes('background-refresh')) delete admitted.background
    if (admitted.type === 'compose' && admitted.threadId !== undefined) {
      const edit = this.retainCompose(admitted as TargetedCompose, commandId)
      if (this.supportsDraftRevisions) return this.queueCompose({ ...admitted, draftId: edit.draft.draftId, attachments: edit.draft.attachments } as TargetedCompose, edit.draft.draftId, commandId)
    }
    // Saves admitted before a command go onto the wire first. Send never waits for their replies.
    this.flushCompose()
    const shown = admitted.type === 'send' || admitted.type === 'cancel-draft' ? this.view() : undefined
    const owner = admitted.type === 'send' ? admitted.draft?.threadId ?? shown!.draftThreadId ?? shown!.activeThreadId
      : admitted.type === 'cancel-draft' ? shown!.draftThreadId ?? shown!.activeThreadId : undefined
    let edit = owner ? this.retainedDrafts.get(this.retainedHostId(), owner) : undefined
    const priorAdmission = this.wireAdmission
    const generation = this.generation
    let packetPlaced = false
    let releaseAdmission: (() => void) | undefined
    if (admitted.type === 'send' && edit) {
      if (edit.sendAttempt) return { ...this.state(), error: i18n._(REMOTE_SEND_UNCERTAIN) }
      if (!this.supportsDraftRevisions || !this.supportsAtomicSend) return { ...this.state(), error: t`Update the host before sending this draft. Your draft is kept on this computer.` }
      if (edit.draft.requestId && !edit.questionsDigest) return { ...this.state(), error: t`This question is no longer pending or has changed. Your answer is kept; review it before starting a new prompt.` }
      admitted.draft ??= { threadId: edit.draft.threadId, text: edit.draft.text, attachments: structuredClone(edit.draft.attachments) }
      if (admitted.draft.text !== edit.draft.text || JSON.stringify(admitted.draft.attachments ?? []) !== JSON.stringify(edit.draft.attachments)) {
        edit = { ...edit, draft: { ...edit.draft, draftId: randomUUID(), text: admitted.draft.text, attachments: admitted.draft.attachments ?? [] }, saved: false }
      }
      admitted.draft.draftId = edit.draft.draftId
      admitted.draft.binding = { requestId: edit.draft.requestId, questionsDigest: edit.questionsDigest }
      commandId ??= randomUUID()
      const packetDigest = createHash('sha256').update(JSON.stringify([admitted.draft.threadId, admitted.draft.text,
        admitted.draft.attachments === undefined ? null : admitted.draft.attachments.map(image => [image.id, image.name, image.mimeType, image.sizeBytes, image.digest]),
        admitted.draft.binding ? [admitted.draft.binding.requestId, admitted.draft.binding.questionsDigest] : null])).digest('hex')
      edit = { ...edit, saved: false, sendAttempt: { commandId, draftId: edit.draft.draftId, requestId: edit.draft.requestId, packetDigest } }
      this.retainedDrafts.put(edit)
      const hold = new Promise<void>(resolve => { releaseAdmission = resolve })
      const admission = priorAdmission ? priorAdmission.then(() => hold) : hold
      this.wireAdmission = admission
      void admission.then(() => { if (this.wireAdmission === admission) this.wireAdmission = undefined })
    }
    const barrierOwner = owner && (admitted.type === 'send' || admitted.type === 'cancel-draft') ? owner : undefined
    if (barrierOwner) this.delivering.set(barrierOwner, (this.delivering.get(barrierOwner) ?? 0) + 1)
    try {
      if (releaseAdmission) { if (priorAdmission) await priorAdmission; if (this.retainedDrafts.requiresDurableWrites) await this.retainedDrafts.flush(); this.sameGeneration(generation) }
      const executing = this.commandNow(admitted, _client, commandId, undefined, releaseAdmission ? null : this.wireAdmission,
        releaseAdmission ? () => { packetPlaced = true } : undefined)
      releaseAdmission?.()
      const result = await executing
      if (admitted.type === 'preview-reclaim-thread-worktree' || admitted.type === 'preview-delete-thread') return result
      // A deleted thread's draft, kept here for its host, goes with it (ADR-0140).
      if (admitted.type === 'delete-thread' && result.error === null) {
        this.retainedDrafts.remove(this.retainedHostId(), admitted.threadId)
      }
      if (result.error === null && edit && (admitted.type === 'send' || admitted.type === 'cancel-draft')) {
        const latest = this.retainedDrafts.get(this.retainedHostId(), edit.draft.threadId)
        this.retainedDrafts.remove(this.retainedHostId(), edit.draft.threadId, edit.draft.draftId)
        if (admitted.type === 'send' && latest && latest.draft.draftId !== edit.draft.draftId && latest.draft.requestId === edit.draft.requestId) {
          const kept = structuredClone(latest); delete kept.sendAttempt
          this.retainedDrafts.put({ ...kept, draft: { ...latest.draft, requestId: null }, questionsDigest: null, saved: false, recovery: true })
        }
        this.notifyState()
      }
      if (result.error && admitted.type === 'send' && edit) {
        const delivery = result.deliveries?.find(item => item.threadId === edit!.draft.threadId && item.draftId === edit!.draft.draftId
          && item.packetDigest === edit!.sendAttempt?.packetDigest)
        if (edit.sendAttempt?.packetDigest && delivery?.status === 'failed') {
          const latest = this.retainedDrafts.get(this.retainedHostId(), edit.draft.threadId)
          if (latest && latest.sendAttempt?.commandId === commandId) {
            const kept = structuredClone(latest); delete kept.sendAttempt
            this.retainedDrafts.put(kept)
          }
        }
      }
      return { ...this.state(), error: result.error, ...(result.checkoutHold !== undefined ? { checkoutHold: result.checkoutHold } : {}) }
    } catch (error) {
      if (releaseAdmission && !packetPlaced && edit) {
        const latest = this.retainedDrafts.get(this.retainedHostId(), edit.draft.threadId)
        if (latest && latest.sendAttempt?.commandId === commandId) {
          const kept = structuredClone(latest); delete kept.sendAttempt
          this.retainedDrafts.put(kept)
        }
      }
      throw error
    } finally {
      releaseAdmission?.()
      if (barrierOwner) {
        const remaining = this.delivering.get(barrierOwner)! - 1
        if (remaining) this.delivering.set(barrierOwner, remaining)
        else this.delivering.delete(barrierOwner)
      }
      this.recoverDrafts()
    }
  }
  private queueCompose(command: TargetedCompose, draftId: string, commandId?: string): Promise<AgentState> {
    const budget = this.composeBudget, queued = budget.queued
    if (queued && queued.command.threadId === command.threadId && queued.commandId === undefined && commandId === undefined) {
      // Omission inherits the latest explicit image list; [] deliberately removes images.
      const { attachments, ...latest } = command
      queued.command = { ...queued.command, ...latest, ...(attachments !== undefined ? { attachments } : {}) }
      queued.draftId = draftId
      return queued.result
    }
    // A new owner or an explicit receipt identity seals the older pending save.
    this.flushCompose()
    let resolve!: ComposeBatch['resolve'], reject!: ComposeBatch['reject']
    const result = new Promise<AgentState>((done, fail) => { resolve = done; reject = fail })
    const batch: ComposeBatch = { command, draftId, ...(commandId ? { commandId } : {}), result, resolve, reject }
    if (budget.active === 0) this.dispatchCompose(batch, budget)
    else budget.queued = batch
    return result
  }
  private dispatchCompose(batch: ComposeBatch, budget = this.composeBudget): void {
    const generation = this.generation
    budget.active++
    this.activeComposeDrafts.add(batch.draftId)
    void this.commandNow(batch.command, undefined, batch.commandId, batch.draftId).then(
      state => batch.resolve(state),
      error => batch.reject(error),
    ).finally(() => {
      budget.active--
      if (generation === this.generation) this.activeComposeDrafts.delete(batch.draftId)
      if (budget === this.composeBudget && budget.active < COMPOSE_WIRE_LIMIT) this.flushCompose()
      if (generation === this.generation) this.recoverDrafts()
    })
  }
  private flushCompose(): void {
    const budget = this.composeBudget, queued = budget.queued
    if (!queued) return
    delete budget.queued
    if (budget.active >= COMPOSE_WIRE_LIMIT) {
      this.retainedDrafts.recover(this.retainedHostId())
      const state = { ...this.state(), error: t`The host is still saving earlier edits. Your draft is kept on this computer until it can be saved on the host.` }
      queued.resolve(state)
    } else this.dispatchCompose(queued, budget)
  }
  private resetComposeQueue(): void {
    const queued = this.composeBudget.queued
    this.composeBudget = { active: 0 }
    this.recovering.clear(); this.recoveryAttempts.clear(); this.activeComposeDrafts.clear()
    this.retainedRefresh = undefined; this.retainedRefreshRequested = false
    this.recoveryError = undefined
    if (this.cached?.hostId) this.retainedDrafts.recover(this.cached.hostId)
    queued?.reject(new HostConnectionError(
      t`The connection closed before this draft was sent. Your draft is kept on this computer. Reconnect to save it on the host.`, 'disconnected'))
  }
  private retainedHostId(): string {
    const hostId = this.session?.hostId ?? this.cached?.hostId ?? this.options.expectedHostId
    if (!hostId) throw new HostConnectionError(t`Connect to the host before saving this draft.`, 'disconnected')
    return hostId
  }
  private retainCompose(command: TargetedCompose, commandId?: string): RetainedDraft {
    const state = this.view(), previous = this.retainedDrafts.get(this.retainedHostId(), command.threadId)
    // A projected empty local edit is not evidence that a freshly visible question is a prompt.
    const saved = this.cached?.threadDrafts?.find(draft => draft.threadId === command.threadId)
    const thread = state.host.threads.find(item => item.id === command.threadId)
    const question = thread?.requests.find(request => request.kind === 'question')
    const inheritsPrevious = previous && (previous.draft.text.length > 0 || previous.draft.attachments.length > 0 || previous.draft.requestId !== null || !question)
    const requestId = inheritsPrevious ? previous.draft.requestId : saved ? saved.requestId
      : state.composing && state.draftThreadId === command.threadId && (state.draft.length > 0 || state.draftAttachments?.length || !question)
        ? state.draftRequestId : question?.id ?? null
    const boundQuestion = thread?.requests.find(request => request.kind === 'question' && request.id === requestId)
    const baseDraftId = previous ? previous.saved ? previous.hostDraftId ?? previous.baseDraftId ?? null
      : this.activeComposeDrafts.has(previous.draft.draftId)
        || this.composeBudget.active < COMPOSE_WIRE_LIMIT && this.composeBudget.queued?.draftId === previous.draft.draftId
          && (this.composeBudget.queued.commandId !== undefined || commandId !== undefined)
        ? previous.draft.draftId : previous.baseDraftId ?? previous.hostDraftId ?? null
      : saved?.draftId ?? this.cached?.threadDraftPersistence?.find(item => item.threadId === command.threadId)?.draftId ?? null
    const registrationId = this.retainedRegistrationId
    const edit: RetainedDraft = { hostId: this.retainedHostId(), ...(registrationId ? { registrationId } : {}),
      ...(thread ? { providerId: requestDraftProvider(state.host, thread, state.configuration.provider) } : {}),
      ...(thread?.kind === 'watcher' || thread?.kind === 'watcher-history' ? { threadKind: thread.kind } : {}), draft: { threadId: command.threadId, draftId: command.draftId ?? randomUUID(),
      text: command.text, attachments: command.attachments ?? previous?.draft.attachments ?? saved?.attachments
        ?? (state.draftThreadId === command.threadId ? state.draftAttachments : undefined) ?? [],
      skills: previous?.draft.skills ?? saved?.skills, files: previous?.draft.files ?? saved?.files,
      requestId, updatedAt: new Date().toISOString() },
    questionsDigest: inheritsPrevious ? previous.questionsDigest : requestId && boundQuestion ? requestQuestionsDigest(requestDraftQuestions(boundQuestion)) : null,
    saved: false, recovery: previous?.recovery ?? false, editing: true, baseDraftId,
    ...(previous?.sendAttempt ? { sendAttempt: previous.sendAttempt } : {}) }
    this.retainedDrafts.put(edit)
    if (this.retainedDrafts.get(edit.hostId, command.threadId)?.draft.draftId !== edit.draft.draftId) throw new HostConnectionError(t`This host was forgotten. Nothing was saved.`, 'disconnected')
    this.notifyState()
    return edit
  }
  private acknowledgeDraft(threadId: string, draftId: string, state: AgentState, recovery: boolean): void {
    const edit = this.retainedDrafts.get(this.retainedHostId(), threadId)
    if (!edit || edit.draft.draftId !== draftId || state.error || edit.sendAttempt?.draftId === draftId) return
    let acknowledged = state.threadDrafts?.find(draft => draft.threadId === threadId)
    if (!acknowledged && edit.draft.text === '' && edit.draft.attachments.length === 0
      && state.threadDraftPersistence?.some(item => item.threadId === threadId && item.status === 'saved')) {
      this.retainedDrafts.remove(this.retainedHostId(), threadId, draftId)
      return
    }
    if (!acknowledged && state.draftThreadId === threadId && state.composing) {
      const revision = state.threadDraftPersistence?.find(item => item.threadId === threadId && item.status === 'saved')
      if (revision) acknowledged = { ...edit.draft, draftId: revision.draftId, text: state.draft,
        attachments: state.draftAttachments ?? [], requestId: state.draftRequestId }
    }
    if (!acknowledged || !state.threadDraftPersistence?.some(item => item.threadId === threadId && item.draftId === acknowledged.draftId && item.status === 'saved')
      || acknowledged.text !== edit.draft.text
      || JSON.stringify(acknowledged.attachments) !== JSON.stringify(edit.draft.attachments)
      || JSON.stringify(acknowledged.skills ?? []) !== JSON.stringify(edit.draft.skills ?? [])
      || JSON.stringify(acknowledged.files ?? []) !== JSON.stringify(edit.draft.files ?? [])) return
    if (recovery && acknowledged.requestId !== edit.draft.requestId) return
    if (!recovery) {
      const question = state.host.threads.find(thread => thread.id === threadId)?.requests.find(request => request.kind === 'question' && request.id === acknowledged.requestId)
      const questionsDigest = acknowledged.requestId === null ? null : question ? requestQuestionsDigest(requestDraftQuestions(question))
        : acknowledged.requestId === edit.draft.requestId ? edit.questionsDigest : null
      this.retainedDrafts.put({ ...edit, draft: { ...edit.draft, requestId: acknowledged.requestId }, questionsDigest })
    }
    this.retainedDrafts.saved(this.retainedHostId(), threadId, draftId, acknowledged)
  }
  /** Only saved drafts are retried. They carry the original owner/binding and never deliver a prompt or answer. */
  private recoverDrafts(): void {
    if (!this.frames || !this.cached || !this.supportsDraftRevisions || !this.retainedDrafts.storageAvailable || this.composeBudget.active >= COMPOSE_WIRE_LIMIT) return
    const edit = this.retainedDrafts.list(this.retainedHostId()).find(item => {
      if (!this.threadAvailable(item.draft.threadId) || !item.recovery || item.saved || item.sendAttempt || this.recovering.has(item.draft.threadId) || this.delivering.has(item.draft.threadId)
        || this.recoveryAttempts.get(item.draft.threadId) === item.draft.draftId || this.activeComposeDrafts.has(item.draft.draftId)
        || this.composeBudget.queued?.draftId === item.draft.draftId) return false
      const thread = this.cached!.host.threads.find(thread => thread.id === item.draft.threadId)
      if (!thread) return false
      if (!item.draft.requestId) return true
      const question = thread.requests.find(request => request.kind === 'question' && request.id === item.draft.requestId)
      return question !== undefined && requestQuestionsDigest(requestDraftQuestions(question)) === item.questionsDigest
    })
    if (!edit) return
    const budget = this.composeBudget, generation = this.generation
    budget.active++; this.recovering.set(edit.draft.threadId, generation); this.recoveryAttempts.set(edit.draft.threadId, edit.draft.draftId)
    const { threadId, draftId, text, attachments, skills, files, requestId } = edit.draft
    const refused = (message: string) => {
        if (generation === this.generation && this.cached
          && this.retainedDrafts.get(this.retainedHostId(), threadId)?.draft.draftId === draftId) {
          this.recoveryError = { threadId, draftId, message }; this.notifyState()
        }
    }
    void this.commandNow({ type: 'save-thread-draft', threadId, draftId, text, attachments, skills, files, requestId,
      expectedDraftId: edit.baseDraftId ?? edit.hostDraftId ?? null,
      ...(requestId && edit.questionsDigest ? { questionsDigest: edit.questionsDigest } : {}) }, undefined, undefined, draftId)
      .then(state => { if (state.error) refused(state.error) })
      .catch((error: unknown) => { refused(error instanceof Error ? error.message : t`This draft could not be saved on the host. Reconnect and try again.`) })
      .finally(() => {
        budget.active--
        if (this.recovering.get(threadId) === generation) this.recovering.delete(threadId)
        // A refused save remains retained for an explicit edit/reconnect; it is not an endless retry.
        if (generation === this.generation) { this.flushCompose(); this.recoverDrafts() }
      })
    this.recoverDrafts()
  }
  private async commandNow(command: AgentCommand, _client?: ClientIdentity, commandId?: string, retainedId?: string, admission: Promise<void> | null | undefined = this.wireAdmission, onPlacement?: () => void): Promise<AgentState> {
    this.requireCommandAvailable(command)
    const admittedGeneration = this.generation
    if (admission) await admission
    this.sameGeneration(admittedGeneration)
    if (command.type === 'compose' && command.threadId !== undefined && !this.supportsDraftRevisions) return { ...this.state(), error: REMOTE_COMPOSE_UNSAVED }
    if (!this.supportsDraftRevisions && (command.type === 'send' && command.draft?.draftId !== undefined
      || command.type === 'save-thread-draft' && command.expectedDraftId !== undefined)) return { ...this.state(), error: t`Update the host before saving or sending this draft. Your draft is kept on this computer.` }
    if (!this.supportsAtomicSend) {
      if (command.type === 'send' && command.draft) return { ...this.state(), error: t`Update the host before sending this draft. Your draft is kept on this computer.` }
      if (command.type === 'compose' && command.threadId !== undefined) return { ...this.state(), error: REMOTE_COMPOSE_UNSAVED }
    }
    if (command.type === 'observe-threads') { await this.observe(command.threadIds, this.shown); return this.state() }
    commandId ??= randomUUID()
    const before = this.view()
    const thread = command.type === 'answer' ? before.host.threads.find(item => item.id === command.threadId) : undefined
    const request = command.type === 'answer' ? thread?.requests.find(item => item.id === command.requestId) : undefined
    const questions = request ? requestDraftQuestions(request) : []
    const answer: HostAnswerTarget | undefined = thread && request && questions.length ? { threadId: thread.id,
      providerId: requestDraftProvider(before.host, thread, before.configuration.provider), requestId: request.id,
      questionsDigest: requestQuestionsDigest(questions) } : undefined
    const generation = this.generation, epoch = this.snapshotEpoch
    let wireCommand = command
    let quietConnectGeneration: number | undefined
    if (command.type === 'connect') {
      const { notice, ...connect } = command
      wireCommand = connect
      if (notice === false) {
        quietConnectGeneration = this.explicitConnectionGeneration
        this.preserveConnectionFeedback(before.notice)
        const texts = command.provider ? [providerConnectionNotice(before, command.provider)] : PROVIDER_CONNECTION_NOTICES
        for (const text of texts) this.quietConnectionNotices.set(text, before.notice)
      } else this.explicitConnectionGeneration++
    }
    const operation = { op: 'command' as const, command: wireCommand.type === 'create-thread' ? { ...wireCommand, managed: false } : wireCommand }
    const rawReply = await (onPlacement ? this.call(operation, commandId, onPlacement) : this.call(operation, commandId))
    const replyPushEpoch = this.takeCommandReplyPushEpoch(commandId)
    const state = this.read(protocolAgentStateSchema, rawReply); this.sameGeneration(generation)
    if (command.type === 'connect' && !state.error) {
      const text = providerConnectionNotice(state, command.provider)
      if (quietConnectGeneration === this.explicitConnectionGeneration) {
        const previous = this.view().notice
        this.preserveConnectionFeedback(previous)
        this.quietConnectionNotices.set(text, previous)
      } else if (command.notice !== false && state.notice === text) {
        // A Threads success stays visible even if an earlier quiet connection acknowledges later.
        this.preserveConnectionFeedback(text)
        this.quietConnectionNotices.delete(text)
      }
    }
    if (command.type === 'preview-reclaim-thread-worktree' || command.type === 'preview-delete-thread') { this.validateState(state); return state }
    if (retainedId && 'threadId' in command && command.threadId
      && this.retainedDrafts.get(this.retainedHostId(), command.threadId)?.draft.draftId !== retainedId) {
      return { ...this.state(), error: state.error }
    }
    if (retainedId && 'threadId' in command && command.threadId) this.acknowledgeDraft(command.threadId, retainedId, state, command.type === 'save-thread-draft')
    const supersededByPush = replyPushEpoch !== undefined && replyPushEpoch !== this.pushEpoch
    if (retainedId && epoch !== this.snapshotEpoch) {
      this.snapshotEpoch++ // A read already in flight cannot retire this newly acknowledged revision.
      this.notifyState()
      this.refreshRetainedShell()
    } else if (supersededByPush) {
      // A newer authoritative shell push (or disconnect) arrived after this command reply on the same FIFO socket before its microtask resumed.
      // Validate the reply without letting its older shell overwrite the newer cache.
      this.validateState(state)
    // Continuing an agent or forking at a reply answers where it was asked (#1028): its refusal is this command's alone.
    } else this.publish(startsThread(command) ? { ...state, error: before.error } : state, Boolean(retainedId && !state.error))
    const acknowledged = this.state()
    // Typing changes no history. Its own acknowledgement settles the save; observed pushes update the rest.
    if (command.type === 'compose' || command.type === 'save-thread-draft') {
      try { await this.retainedDrafts.flush() }
      catch { return { ...acknowledged, error: t`This computer could not save your draft. Keep your text and images and try saving again.` } }
      return { ...acknowledged, error: state.error }
    }
    // An early start changes nothing in the thread, and a session it opens shows in the host's next push. Reading the
    // thread here would cost a whole-thread read just before the send and could show an error the start never shows (#769).
    if (command.type === 'start-thread-session') return supersededByPush ? { ...acknowledged, error: state.error } : acknowledged
    // Receipt evidence is optional after acknowledgement. A failed read preserves the command-local
    // outcome and leaves its saved answer held until an exact positive receipt is recovered later.
    if (answer) await this.refreshRequestAnswer(commandId, answer).catch(() => undefined)
    const receipt = this.acceptedAnswers.get(commandId)
    const accepted = answer !== undefined && receipt !== undefined && receipt.threadId === answer.threadId
      && receipt.providerId === answer.providerId && receipt.requestId === answer.requestId
      && receipt.questionsDigest === answer.questionsDigest
    // The host already confirmed the command. Refresh failures must not invite sending it again.
    try {
      // A thread this client observes and holds follows in the host's own pushes, which come after this answer on the
      // same socket. Reading it whole as well cost a whole-thread download for every prompt, answer and selection, and
      // each one waited behind whatever the socket was still delivering.
      // Selecting changes nothing in a thread's history: the window asks for the history it shows, and the observe that
      // puts the thread on screen brings it (#996). A thread held behind is still read again on a selection, since a pane
      // already on screen sends no new observe and the window's copy stops asking (ADR-0025's recovery).
      const threadId = 'threadId' in command ? command.threadId : undefined
      const stale = threadId && (command.type === 'select-thread' ? this.behind.has(threadId) && !this.resyncing.has(threadId) : !this.follows(threadId))
      if (threadId && stale) await this.readThreadDetail(threadId)
      if (this.catchesUp) { let page = await this.readEvents(this.latestSeq); while (page.hasMore) page = await this.readEvents(this.latestSeq) }
    } catch (error) {
      if (generation === this.generation) {
        const threadId = 'threadId' in command ? command.threadId : undefined
        if (!threadId || !this.reportedTooLarge(threadId, error)) {
          this.pushErrorThread = threadId ?? null
          this.options.onPushError?.(t`The host confirmed the command, but its latest details could not be read. Nothing was lost. Refresh or reconnect to see them.`)
        }
      }
    }
    const refreshed = generation === this.generation ? this.state() : acknowledged
    const pushedAfterReply = supersededByPush || (replyPushEpoch !== undefined && replyPushEpoch !== this.pushEpoch)
    // State refreshes cannot replace this command's own answer, error, or checkoutHold outcome.
    return accepted ? { ...refreshed, error: null }
      : command.type === 'answer' || command.type === 'send' || startsThread(command) || pushedAfterReply
        ? { ...refreshed, error: state.error, ...(state.checkoutHold !== undefined ? { checkoutHold: state.checkoutHold } : {}) }
        : refreshed
  }
  async receipt(commandId: string, answer?: HostAnswerTarget): Promise<HostReceipt> {
    return this.read(hostReceiptSchema, await this.call({ op: 'receipt', commandId, ...(answer ? { answer } : {}) }))
  }
  /** Reads an existing attempt's receipt; this never sends the answer again. */
  async refreshRequestAnswer(commandId: string, answer: HostAnswerTarget): Promise<void> {
    if (!this.threadAvailable(answer.threadId) || !this.features.includes('answer-receipts')) return
    const previous = this.answerTargets.get(commandId)
    if (previous && (previous.threadId !== answer.threadId || previous.providerId !== answer.providerId
      || previous.requestId !== answer.requestId || previous.questionsDigest !== answer.questionsDigest)) return
    this.answerTargets.set(commandId, answer)
    while (this.answerTargets.size > 512) this.answerTargets.delete(this.answerTargets.keys().next().value!)
    const generation = this.generation
    const receipt = await this.receipt(commandId, answer)
    this.sameGeneration(generation)
    if (receipt.status === 'completed' && receipt.acceptedAnswer?.decisionId === commandId
      && this.cacheAcceptedAnswer(receipt.acceptedAnswer) && this.cached) this.notifyState()
  }
  /** Replies and opted-in pushes prove the same exact attempt. A negative reply can never undo proof. */
  private cacheAcceptedAnswer(accepted: NonNullable<HostReceipt['acceptedAnswer']>): boolean {
    const target = this.answerTargets.get(accepted.decisionId)
    if (!target || accepted.threadId !== target.threadId || accepted.providerId !== target.providerId
      || accepted.requestId !== target.requestId || accepted.questionsDigest !== target.questionsDigest) return false
    if (this.acceptedAnswers.has(accepted.decisionId)) return false
    this.acceptedAnswers.set(accepted.decisionId, accepted)
    while (this.acceptedAnswers.size > 512) this.acceptedAnswers.delete(this.acceptedAnswers.keys().next().value!)
    return true
  }
  requestAnswerRecovery(threadId: string, providerId: ProviderId): RequestAnswerRecovery {
    if (!this.threadAvailable(threadId)) return { uncertainRequestIds: [], completed: [] }
    return { uncertainRequestIds: this.threadById(threadId)?.requests
      .filter(request => request.delivery === 'uncertain').map(request => request.id) ?? [],
    completed: [...this.acceptedAnswers.values()].filter(item => item.threadId === threadId && item.providerId === providerId)
      .map(({ requestId, questionsDigest, decisionId }) => ({ requestId, questionsDigest, decisionId })) }
  }
  /** One picture an activity record names (ADR-0170), behind previews, since the host takes one large frame at a time. */
  threadMedia(request: AgentThreadMediaRequest): Promise<AgentThreadMediaResult> {
    if (!this.features.includes('thread-media')) return Promise.resolve(null)
    const result = this.previewTail.then(async () => this.read(agentThreadMediaResultSchema, await this.call({ op: 'thread-media', request })))
    this.previewTail = result.catch(() => undefined); return result
  }
  /** One part of a video an activity record names (ADR-0170, part 4), behind previews as a picture is. */
  threadMediaPart(request: AgentThreadMediaPartRequest): Promise<AgentThreadMediaPart> {
    if (!this.features.includes('thread-media-video')) return Promise.resolve(null)
    const result = this.previewTail.then(async () => this.read(agentThreadMediaPartSchema, await this.call({ op: 'thread-media-part', request })))
    this.previewTail = result.catch(() => undefined); return result
  }
  attachmentPreview(request: AgentAttachmentPreviewRequest): Promise<AgentAttachmentPreviewResult> {
    const result = this.previewTail.then(async () => this.read(agentAttachmentPreviewResultSchema, await this.call({ op: 'preview', request })))
    this.previewTail = result.catch(() => undefined); return result
  }
  /**
   * Stages an image on the host, which is where the provider reads it (ADR-0031); a file goes in parts (`stageFile`). A host that does not list
   * `attachment-staging` is from before staged images; the version sentence says which side to update, and nothing is
   * sent. Queued behind previews and content reads, since the host takes one of these large frames at a time.
   */
  async stageAttachment(image: AgentAttachmentUpload): Promise<AgentAttachmentHandle> {
    const { mimeType } = image
    if (!isImageAttachment(mimeType)) return this.stageFile(image)
    if (!this.features.includes('attachment-staging')) throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
    const result = this.previewTail.then(async () => {
      const data = Buffer.from(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength).toString('base64')
      return this.read(agentAttachmentHandleSchema, await this.call({ op: 'stage-attachment', image: { name: image.name, mimeType, data,
        ...(image.dimensions ? { dimensions: image.dimensions } : {}) } }))
    })
    this.previewTail = result.catch(() => undefined); return result
  }
  /**
   * Stages an attached file that is not an image on the host (ADR-0131), in parts of at most HOST_FILE_PART_BYTES, since
   * a file in base64 can be larger than a frame. A host that does not list `file-staging` keeps no files, and is sent
   * nothing. The whole upload is queued behind previews and content reads, so the host holds one of this client's at a
   * time; the last part's answer is the handle.
   */
  private stageFile(file: AgentAttachmentUpload): Promise<AgentAttachmentHandle> {
    if (!this.features.includes('file-staging')) return Promise.reject(new Error(HOST_CANNOT_STAGE_FILES))
    const result = this.previewTail.then(async () => {
      const bytes = Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength)
      const digest = createHash('sha256').update(bytes).digest('hex')
      const count = Math.max(1, Math.ceil(bytes.byteLength / HOST_FILE_PART_BYTES))
      const uploadId = randomUUID()
      let answer: unknown = null
      for (let index = 0; index < count; index += 1) {
        const data = bytes.subarray(index * HOST_FILE_PART_BYTES, (index + 1) * HOST_FILE_PART_BYTES).toString('base64')
        answer = await this.call({ op: 'stage-file-part', part: { uploadId, index, count, name: file.name, mimeType: file.mimeType, sizeBytes: bytes.byteLength, digest, data } })
      }
      return this.read(agentAttachmentHandleSchema, answer)
    })
    this.previewTail = result.catch(() => undefined); return result
  }
  /**
   * Sends a video from its path on this computer to a host that lists `video-staging`, in 8 MiB parts read one at a time,
   * so the video is never held whole (ADR-0131, November 9 amendment). It is hashed in a first pass, since every part
   * names the whole file. Queued behind previews like any large request; the last part's answer is the handle.
   */
  stageAttachmentFile(file: AgentAttachmentFileUpload): Promise<AgentAttachmentHandle> {
    if (!this.features.includes('video-staging')) return Promise.reject(new Error(HOST_CANNOT_STAGE_VIDEOS))
    const result = this.previewTail.then(async () => {
      const handle = await open(file.path, 'r')
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size < 1 || info.size > AGENT_MAX_VIDEO_BYTES) throw new Error(VIDEO_TOO_LARGE)
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(file.path)) hash.update(chunk as Buffer)
        const digest = hash.digest('hex'), sizeBytes = info.size
        const count = Math.max(1, Math.ceil(sizeBytes / HOST_FILE_PART_BYTES))
        const uploadId = randomUUID()
        let answer: unknown = null
        for (let index = 0; index < count; index += 1) {
          const part = Buffer.alloc(Math.min(HOST_FILE_PART_BYTES, sizeBytes - index * HOST_FILE_PART_BYTES))
          const { bytesRead } = await handle.read(part, 0, part.length, index * HOST_FILE_PART_BYTES)
          if (bytesRead !== part.length) throw new Error(FILE_UPLOAD_MISMATCH)
          answer = await this.call({ op: 'stage-file-part', part: { uploadId, index, count, name: file.name, mimeType: file.mimeType, sizeBytes, digest, data: part.toString('base64') } })
        }
        return this.read(agentAttachmentHandleSchema, answer)
      } finally { await handle.close() }
    })
    this.previewTail = result.catch(() => undefined); return result
  }
  /** A staged image's bytes, queued behind previews: the host answers one of these large frames at a time. */
  attachmentContent(digest: string): Promise<AgentAttachmentContent | null> {
    if (!this.features.includes('attachment-staging')) return Promise.resolve(null)
    const result = this.previewTail.then(async () => {
      const content = this.read(hostAttachmentContentSchema, await this.call({ op: 'attachment-content', digest }))
      // A copy of exactly these bytes, never a view on a buffer another value may share.
      return content ? { mimeType: content.mimeType, bytes: new Uint8Array(Buffer.from(content.data, 'base64')) } : null
    })
    this.previewTail = result.catch(() => undefined); return result
  }
  /** A host that does not list `git-refs` is from before the branch picker; the version sentence says which side to bring up to date, and nothing is sent. */
  async gitRefs(request: GitRefsRequest): Promise<GitRefsPage> {
    if (!this.features.includes('git-refs')) throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
    return this.read(gitRefsPageSchema, await this.call({ op: 'git-refs', request }))
  }
  async gitChangedFiles(request: GitChangedFilesRequest): Promise<GitChangedFiles> {
    if (!this.features.includes('git-changed-files')) throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
    return this.read(gitChangedFilesSchema, await this.call({ op: 'git-changed-files', request }))
  }
  async gitPullRequest(request: GitPullRequestRequest): Promise<GitPullRequestRead> {
    if (!this.features.includes('git-pull-request')) throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
    return this.read(gitPullRequestResultSchema, await this.call({ op: 'git-pull-request', request }))
  }
  async gitPullRequestList(request: GitPullRequestListRequest): Promise<GitPullRequestListRead> {
    if (!this.features.includes('git-pull-request-list')) throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
    return this.read(gitPullRequestListResultSchema, await this.call({ op: 'git-pull-request-list', request }))
  }
  /** The host lists `pull-request-confirmation`: it takes a merge, close or auto-merge only with its own confirmation receipt (#1691). */
  get supportsPullRequestConfirmation(): boolean { return this.features.includes('pull-request-confirmation') }
  /**
   * The host's confirmation receipt for one merge, close or auto-merge, by its ID for the command's `confirmation`, or null
   * from a host from before receipts, which takes the press without one. Asked only by the router, after the user's yes.
   */
  async pullRequestConfirmation(request: PullRequestConfirmationRequest): Promise<string | null> {
    if (!this.supportsPullRequestConfirmation) return null
    return this.read(pullRequestConfirmationSchema, await this.call({ op: 'pull-request-confirmation', request })).confirmation
  }
  /** A host that does not list `host-folders` is from before the folder browser; the version sentence says which side to bring up to date, and nothing is sent. */
  async hostFolders(request: HostFoldersRequest): Promise<HostFoldersResult> {
    if (!this.features.includes('host-folders')) throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
    return this.read(hostFoldersResultSchema, await this.call({ op: 'host-folders', request }))
  }
  /**
   * A thread's Files, Changes and Agents read on the host (ADR-0025, October 5 amendment). A host that does not list the
   * surface's feature is from before it; the version sentence says which side to bring up to date, and nothing is sent.
   * A file's preview and a comparison can be large, so they queue behind previews: the host takes one at a time.
   */
  async threadFiles(request: FileListRequest): Promise<FilesResult<FileListing>> {
    this.offers('thread-files')
    return this.read(fileListingResultSchema, await this.call({ op: 'thread-files', request }))
  }
  threadFilePreview(request: FileRequest): Promise<FilesResult<FilePreview>> {
    return this.large('thread-files', async () => this.read(filePreviewResultSchema, await this.call({ op: 'thread-file-preview', request })))
  }
  threadFileLink(request: FileLinkRequest): Promise<FilesResult<FileLinkPreview>> {
    return this.large('thread-file-links', async () => this.read(fileLinkPreviewResultSchema, await this.call({ op: 'thread-file-link', request })))
  }
  /** A linked file's place, preview or one part of it (ADR-0120, November 12 amendment), queued as a preview is: a part is a large frame. */
  threadLinkedFile(request: LinkedFileRequest): Promise<FilesResult<LinkedFile>> {
    return this.large('thread-linked-files', async () => this.read(linkedFileResultSchema, await this.call({ op: 'thread-linked-file', request })))
  }
  async gitChanges(request: ToolListRequest): Promise<ToolsResult<GitChangeListing>> {
    this.offers('thread-changes')
    return this.read(gitListingResultSchema, await this.call({ op: 'thread-changes', request }))
  }
  gitReview(request: GitReviewRequest): Promise<ToolsResult<GitReview>> {
    return this.large('thread-changes', async () => this.read(gitReviewResultSchema, await this.call({ op: 'thread-changes-review', request })))
  }
  async subagentPage(request: SubagentPageRequest): Promise<SubagentPage> {
    this.offers('subagents')
    return this.read(subagentPageSchema, await this.call({ op: 'subagent-page', request }))
  }
  /** The host lists `antigravity-swarm-board`: it reads Antigravity native `/swarm` boards (ADR-0223). */
  get supportsAntigravitySwarmBoard(): boolean { return this.options.antigravitySwarmBoardEnabled === true && this.features.includes('antigravity-swarm-board') }
  async antigravitySwarmRead(request: AntigravitySwarmReadRequest): Promise<AntigravitySwarmBoard> {
    if (this.options.antigravitySwarmBoardEnabled !== true) throw new HostConnectionError(this.mismatch(), 'version_mismatch')
    this.offers('antigravity-swarm-board')
    return this.read(antigravitySwarmBoardSchema, await this.call({ op: 'antigravity-swarm-read', request }))
  }
  antigravitySwarmImage(request: AntigravitySwarmImageRequest): Promise<AntigravitySwarmImage> {
    if (this.options.antigravitySwarmBoardEnabled !== true) return Promise.reject(new HostConnectionError(this.mismatch(), 'version_mismatch'))
    return this.large('antigravity-swarm-board', async () => this.read(antigravitySwarmImageSchema, await this.call({ op: 'antigravity-swarm-image', request })))
  }
  /** The host lists `host-facts`: it reports its machine's facts and running thread count (#1031). An older host's read unknown. */
  get supportsHostFacts(): boolean { return this.features.includes('host-facts') }
  async hostFacts(): Promise<HostMachineReport> {
    this.offers('host-facts')
    return this.read(hostMachineReportSchema, await this.call({ op: 'host-facts' }, undefined, undefined, 10000))
  }
  /** The host lists `branch-moves`: it moves branches with this desktop over this socket (ADR-0105 decision 8). */
  get supportsBranchMoves(): boolean { return this.features.includes('branch-moves') }
  /**
   * One step of a branch move, answered as the host gave it for the caller to read (`branchMoves.ts`). A host that does not
   * list `branch-moves` is refused before anything is sent.
   */
  async branchMove(request: HostBranchMoveRequest): Promise<unknown> {
    this.offers('branch-moves')
    return this.call({ op: 'branch-move', request }, undefined, undefined, branchMoveStepTimeoutMs(request.action))
  }
  /** The host lists `thread-move`: it makes a thread moved there from another machine, once per move (#1178). */
  get supportsThreadMove(): boolean { return this.features.includes('thread-move') }
  /** The host lists `thread-move-source`: its own threads can be a move's source (#1178 part 3). */
  get supportsThreadMoveSource(): boolean { return this.features.includes('thread-move-source') }
  /** The host lists `thread-move-keep`: it calls off a move it was asked to start (#1178 part 4). */
  get supportsThreadMoveKeep(): boolean { return this.features.includes('thread-move-keep') }
  /**
   * Asks the host to make a move's new thread and send its first prompt (`threadMoves.ts`), answered as the host gave it for the
   * caller to read. Making a thread and its first send are quick, so the wait is a branch move step's. A host that does not
   * list `thread-move` is refused before anything is sent.
   */
  async threadMove(request: HostThreadMoveRequest): Promise<unknown> {
    this.offers('thread-move')
    if (request.action === 'keep') this.offers('thread-move-keep')
    else if (request.action !== 'start') this.offers('thread-move-source')
    return this.call({ op: 'thread-move', request }, undefined, undefined, 120_000)
  }
  /** The host lists `project-origins`: it names each of its projects' GitHub repository (#1032). An older host's cannot be matched. */
  get supportsProjectOrigins(): boolean { return this.features.includes('project-origins') }
  async projectOrigins(): Promise<ProjectOrigins> {
    this.offers('project-origins')
    return this.read(projectOriginsSchema, await this.call({ op: 'project-origins' }, undefined, undefined, 10000))
  }
  /** The host lists `project-setup`: it gives itself a copy of a repository for a worker placed there (#1690). An older host's cannot. */
  get supportsProjectSetup(): boolean { return this.features.includes('project-setup') }
  /** A clone may take minutes: the host stops its own after ten, and this waits a minute longer for its answer. */
  async setUpProject(request: ProjectSetupRequest): Promise<ProjectSetupResult> {
    this.offers('project-setup')
    const result = this.read(projectSetupResultSchema, await this.call({ op: 'project-setup', request }, undefined, undefined, 11 * 60_000))
    // The host's shell push naming the new project may come later than this answer; the start is admitted against the shell
    // held here, so it is read now. A failed read leaves admission to say the project is unavailable, as it would have.
    if (result.ok) await this.readShell().catch(() => undefined)
    return result
  }
  /**
   * The host lists `host-delegation`: its own threads delegate on its machine and it keeps the desktop defaults this
   * desktop sends (#1310). An older or stable host takes none, and a desktop never sends it any.
   */
  get supportsHostDelegation(): boolean { return this.features.includes('host-delegation') }
  get supportsWorkerSwarms(): boolean { return this.features.includes('worker-swarms') }
  get supportsEveryAgentPicture(): boolean { return this.features.includes('every-agent-picture') }
  async desktopDefaults(defaults: DesktopDefaultsInput): Promise<DesktopDefaultsReceipt> {
    this.offers('host-delegation')
    return this.read(desktopDefaultsReceiptSchema, await this.call({ op: 'desktop-defaults', defaults }, undefined, undefined, 10000))
  }
  /**
   * The host lists `plugin-github-sign-in` (ADR-0205): it says who gh on its own machine is signed in to GitHub as.
   * A host being added lists it in its health and not yet in this desktop's hello, as with account copies, so the
   * read is asked where the health listed it: the host reads its record of desktops again before it answers.
   */
  get supportsPluginGitHubSignIn(): boolean { return this.features.includes('plugin-github-sign-in') || this.listed.includes('plugin-github-sign-in') }
  async pluginGitHubSignIn(): Promise<GitHubSignIn> {
    if (!this.supportsPluginGitHubSignIn) this.offers('plugin-github-sign-in')
    return this.read(gitHubSignInSchema, await this.call({ op: 'plugin-github-sign-in' }, undefined, undefined, 20000))
  }
  /**
   * The host lists `plugin-account-copies` (ADR-0205, amending ADR-0025): it keeps a plugin account's secret and
   * settings in its own encrypted credential file, for its own threads. An older or stable host lists none, and is
   * never sent a secret: each call below refuses before anything leaves this computer. Sending and removing wait for
   * the host to have said this desktop may, in its hello or by answering the list.
   */
  get supportsPluginAccountCopies(): boolean { return this.features.includes('plugin-account-copies') || this.listed.includes('plugin-account-copies') }
  /** The host lists `plugin-mail-copies`: it keeps a mail account's copy, and its threads ask before they read it. In its health for a host being added, as account copies are. */
  get supportsPluginMailCopies(): boolean { return this.features.includes('plugin-mail-copies') || this.listed.includes('plugin-mail-copies') }
  /** The host lists `plugin-meshy-copies`: it keeps a Meshy account's copy, and lists its switch and limit back. */
  get supportsPluginMeshyCopies(): boolean { return this.features.includes('plugin-meshy-copies') || this.listed.includes('plugin-meshy-copies') }
  /** The host lists `plugin-elevenlabs-copies`: it keeps an ElevenLabs account's copy, and lists its switch and limit back. */
  get supportsPluginElevenLabsCopies(): boolean { return this.features.includes('plugin-elevenlabs-copies') || this.listed.includes('plugin-elevenlabs-copies') }
  async keepPluginAccountCopy(copy: PluginAccountCopy): Promise<PluginAccountCopyReceipt> {
    this.offers('plugin-account-copies')
    return this.read(pluginAccountCopyReceiptSchema, await this.call({ op: 'plugin-account-copy', copy }, undefined, undefined, 10000))
  }
  async removePluginAccountCopy(accountId: string): Promise<PluginAccountCopyRemoved> {
    this.offers('plugin-account-copies')
    return this.read(pluginAccountCopyRemovedSchema, await this.call({ op: 'plugin-account-copy-remove', accountId }, undefined, undefined, 10000))
  }
  async pluginAccountCopies(): Promise<HeldPluginAccountCopy[]> {
    // A host being added records this desktop a moment after its hello, so that hello listed no copies. Its health did,
    // for it keeps them, so the list is asked anyway: it carries no secret, and a host reads its record of desktops again
    // before it answers. An answer is the host saying this desktop may send, as a hello now would.
    if (this.features.includes('plugin-account-copies') || !this.listed.includes('plugin-account-copies')) this.offers('plugin-account-copies')
    const frames = this.frames
    const held = this.read(heldPluginAccountCopiesSchema, await this.call({ op: 'plugin-account-copies' }, undefined, undefined, 10000))
    if (frames === this.frames && !this.features.includes('plugin-account-copies')) this.features = [...this.features, 'plugin-account-copies']
    return held
  }
  /**
   * The host lists `delegation-views` and this desktop accepted it (#1310): its window reads what the host's own threads
   * delegated and were sent, and is told which changed. An older or stable host offers none, and a stable desktop asks none.
   */
  get supportsDelegationViews(): boolean { return this.options.crossMachineEnabled === true && this.features.includes('delegation-views') }
  async delegationViews(threadId: string): Promise<DelegationsRead> {
    if (this.options.crossMachineEnabled !== true) throw new HostConnectionError(this.mismatch(), 'version_mismatch')
    this.offers('delegation-views')
    return this.read(delegationsReadSchema, await this.call({ op: 'delegation-views', threadId }, undefined, undefined, 10000))
  }
  async delegationBrief(threadId: string): Promise<DelegationBrief> {
    if (this.options.crossMachineEnabled !== true) throw new HostConnectionError(this.mismatch(), 'version_mismatch')
    this.offers('delegation-views')
    return this.read(delegationBriefSchema, await this.call({ op: 'delegation-brief', threadId }, undefined, undefined, 10000))
  }
  /** This desktop relays for hosts: Work across machines is on and it was built with the relay (#1316). */
  private get relays(): boolean { return this.options.crossMachineEnabled === true && this.options.relaysDelegation === true }
  /** The host lists `delegation-relay` and this desktop accepted it (#1316): its threads delegate to other machines through this desktop. */
  get supportsDelegationRelay(): boolean { return this.relays && this.features.includes('delegation-relay') }
  subscribeDelegationRelay(listener: (askId: string, ask: DelegationRelayAsk) => void): () => void {
    this.relayListeners.add(listener)
    for (const held of this.heldAsks.splice(0)) { try { listener(held.askId, held.ask) } catch { /* A listener's failure is its own. */ } }
    return () => { this.relayListeners.delete(listener) }
  }
  async answerDelegationRelay(askId: string, answer: unknown): Promise<void> {
    if (!this.relays) throw new HostConnectionError(this.mismatch(), 'version_mismatch')
    this.offers('delegation-relay')
    await this.call({ op: 'delegation-relay-answer', askId, result: answer }, undefined, undefined, 10000)
  }
  /** The host's threads reach this desktop's Watcher: each message they send it comes here (`watcher-tell`). */
  subscribeWatcherTell(listener: (askId: string, ask: WatcherTellPush) => void): () => void {
    this.tellListeners.add(listener)
    for (const held of this.heldTells.splice(0)) { try { listener(held.askId, held.ask) } catch { /* A listener's failure is its own. */ } }
    return () => { this.tellListeners.delete(listener) }
  }
  async answerWatcherTell(askId: string, answer: TellWatcherAnswer): Promise<void> {
    this.offers('watcher-tell')
    await this.call({ op: 'watcher-tell-answer', askId, answer }, undefined, undefined, 10000)
  }
  /** Tells the host the name this desktop saved for it, which its refusal says while no desktop is connected. */
  async delegationRelayName(name: string): Promise<void> {
    if (!this.relays) throw new HostConnectionError(this.mismatch(), 'version_mismatch')
    this.offers('delegation-relay')
    await this.call({ op: 'delegation-relay-name', name }, undefined, undefined, 10000)
  }
  async delegationRelayNews(threadId: string, news: DelegationNews, replies?: readonly RelayedReply[]): Promise<void> {
    if (!this.relays) throw new HostConnectionError(this.mismatch(), 'version_mismatch')
    this.offers('delegation-relay')
    await this.call({ op: 'delegation-relay-news', threadId, news, ...replies?.length ? { replies: [...replies] } : {} }, undefined, undefined, 30000)
  }
  /** The host lists `delegation-remote` and this desktop accepted it (#1316 part 2): this desktop may start delegated threads there. */
  get supportsDelegationRemote(): boolean { return this.relays && this.features.includes('delegation-remote') }
  /** The host lists `delegation-relay-send` and this desktop accepted it: its threads may send a second brief through this desktop. */
  get supportsDelegationRelaySend(): boolean { return this.supportsDelegationRelay && this.features.includes('delegation-relay-send') }
  /**
   * The host lists `delegation-branch-starts` and this desktop accepted it (#1316 part 2): a start there may begin from a
   * branch this desktop landed, or be a check, and its threads' relayed starts may ask for either.
   */
  get supportsDelegationBranchStarts(): boolean { return this.relays && this.features.includes('delegation-branch-starts') }
  async delegationRemoteAsk(ask: DelegationRemoteAsk, timeoutMs: number): Promise<unknown> {
    if (!this.relays) throw new HostConnectionError(this.mismatch(), 'version_mismatch')
    this.offers('delegation-remote')
    const answer = await this.call({ op: 'delegation-remote-ask', ask }, undefined, undefined, timeoutMs)
    return answer !== null && typeof answer === 'object' && 'result' in answer ? (answer as { result: unknown }).result : undefined
  }
  subscribeDelegationRemoteNews(listener: (caller: string, news: DelegationNews, replies: readonly RelayedReply[]) => void): () => void {
    this.remoteNewsListeners.add(listener)
    return () => { this.remoteNewsListeners.delete(listener) }
  }
  /** The host lists `thread-coordination-views` and this desktop accepted it (ADR-0216 Slice 3; Owl only). */
  get supportsCoordinationViews(): boolean { return this.options.parentCoordinationEnabled === true && this.features.includes('thread-coordination-views') }
  async coordinationViews(threadId: string): Promise<CoordinationRead> {
    if (this.options.parentCoordinationEnabled !== true) throw new HostConnectionError(this.mismatch(), 'version_mismatch')
    this.offers('thread-coordination-views')
    return this.read(coordinationReadSchema, await this.call({ op: 'coordination-views', threadId }, undefined, undefined, 10000))
  }
  async coordinationReply(threadId: string, exchangeId: string): Promise<CoordinationReply> {
    if (this.options.parentCoordinationEnabled !== true) throw new HostConnectionError(this.mismatch(), 'version_mismatch')
    this.offers('thread-coordination-views')
    return this.read(coordinationReplySchema, await this.call({ op: 'coordination-reply', threadId, exchangeId }, undefined, undefined, 10000))
  }
  subscribeCoordinationViews(listener: (change: CoordinationViewsChange) => void): () => void {
    this.coordinationViewListeners.add(listener)
    return () => { this.coordinationViewListeners.delete(listener) }
  }
  /** The host lists `thread-coordination-relay` and this desktop accepted it (ADR-0216 Slice 3; Owl only). */
  get supportsCoordinationRelay(): boolean { return this.options.parentCoordinationEnabled === true && this.features.includes('thread-coordination-relay') }
  async coordinationRemoteAsk(ask: CoordinationRemoteAsk, timeoutMs: number): Promise<unknown> {
    if (this.options.parentCoordinationEnabled !== true) throw new HostConnectionError(this.mismatch(), 'version_mismatch')
    this.offers('thread-coordination-relay')
    const answer = await this.call({ op: 'coordination-remote-ask', ask }, undefined, undefined, timeoutMs)
    return answer !== null && typeof answer === 'object' && 'result' in answer ? (answer as { result: unknown }).result : undefined
  }
  subscribeCoordinationRelay(listener: (askId: string, ask: CoordinationRelayAsk) => void): () => void {
    this.coordinationRelayListeners.add(listener)
    for (const held of this.heldCoordinationAsks.splice(0)) { try { listener(held.askId, held.ask) } catch { /* A listener's failure is its own. */ } }
    return () => { this.coordinationRelayListeners.delete(listener) }
  }
  async answerCoordinationRelay(askId: string, answer: unknown): Promise<void> {
    if (this.options.parentCoordinationEnabled !== true) throw new HostConnectionError(this.mismatch(), 'version_mismatch')
    this.offers('thread-coordination-relay')
    await this.call({ op: 'coordination-relay-answer', askId, result: answer }, undefined, undefined, 10000)
  }
  async coordinationRelayNews(threadId: string, news: CoordinationNews, replies?: readonly CoordinationRelayedReply[], exchange?: CoordinationExchangeView): Promise<void> {
    if (this.options.parentCoordinationEnabled !== true) throw new HostConnectionError(this.mismatch(), 'version_mismatch')
    this.offers('thread-coordination-relay')
    await this.call({
      op: 'coordination-relay-news',
      threadId,
      news,
      ...(replies?.length ? { replies: [...replies] } : {}),
      ...(exchange ? { exchange } : {}),
    }, undefined, undefined, 30000)
  }
  subscribeCoordinationRemoteNews(listener: (payload: CoordinationRemoteNewsPayload) => void): () => void {
    this.coordinationRemoteNewsListeners.add(listener)
    return () => { this.coordinationRemoteNewsListeners.delete(listener) }
  }
  /**
   * The host lists `plugin-meshy-spending` (ADR-0205): one monthly limit for a Meshy account wherever it is. In its
   * health for a host being added, as account copies are: the host reads its record of desktops again before it
   * answers, and an answer is the host saying this desktop may.
   */
  get supportsPluginMeshySpending(): boolean { return this.features.includes('plugin-meshy-spending') || this.listed.includes('plugin-meshy-spending') }
  /** Tells the host what its copies' accounts spent everywhere but there this month, and reads what they spent there. */
  async sharePluginMeshySpending(reports: readonly SpendingReport[]): Promise<SpendingReport[]> {
    if (!this.supportsPluginMeshySpending) this.offers('plugin-meshy-spending')
    return this.read(spendingReportsSchema, await this.call({ op: 'plugin-meshy-spending', reports: [...reports] }, undefined, undefined, 10000))
  }
  /** The host lists `plugin-elevenlabs-spending`: the same for an ElevenLabs account, each count in whole US cents. */
  get supportsPluginElevenLabsSpending(): boolean { return this.features.includes('plugin-elevenlabs-spending') || this.listed.includes('plugin-elevenlabs-spending') }
  async sharePluginElevenLabsSpending(reports: readonly SpendingReport[]): Promise<SpendingReport[]> {
    if (!this.supportsPluginElevenLabsSpending) this.offers('plugin-elevenlabs-spending')
    return this.read(spendingReportsSchema, await this.call({ op: 'plugin-elevenlabs-spending', reports: [...reports] }, undefined, undefined, 10000))
  }
  /** Hears the host push what its own threads spent of this desktop's ElevenLabs copies. Returns the way to stop. */
  subscribePluginElevenLabsSpending(listener: (reports?: readonly SpendingReport[]) => void): () => void {
    this.elevenLabsSpendingListeners.add(listener)
    return () => { this.elevenLabsSpendingListeners.delete(listener) }
  }
  /**
   * The host's 3D models (`plugin-meshy-models`; the Meshy plan's ticket 6, part 2), where this desktop's hello accepted
   * them, or its health listed them, as account copies and shared spending are read (Bug Bot on #2617, L1): a host being
   * added records this desktop a moment after its hello, so that hello listed none. The host reads its record of desktops
   * again before it answers a list, and from that answer on keeps this desktop's lines; the list is asked as soon as the
   * host's news is listened to, so that happens on the first connection, not the next one.
   */
  get supportsPluginMeshyModels(): boolean {
    return this.options.meshyModels === true && (this.features.includes('plugin-meshy-models') || this.listed.includes('plugin-meshy-models'))
  }
  /** Lists the host's 3D models, and takes an answer as the host saying this desktop may, as a hello now would. */
  private async listModels(threadId: string | undefined): Promise<Model3dListed[]> {
    const frames = this.frames
    const listed = this.read(model3dListSchema, await this.call({ op: 'plugin-meshy-models', request: threadId === undefined ? {} : { threadId } }, undefined, undefined, 30000))
    if (frames === this.frames && !this.features.includes('plugin-meshy-models')) this.features = [...this.features, 'plugin-meshy-models']
    return listed
  }
  get pluginMeshyModels(): HostModelViews | undefined {
    if (!this.supportsPluginMeshyModels) return undefined
    return this.modelViews ??= {
      list: threadId => this.listModels(threadId),
      view: async id => this.read(model3dViewOrNullSchema, await this.call({ op: 'plugin-meshy-model', request: { id } }, undefined, undefined, 30000)),
      // A part is one large frame, so it waits behind previews as a picture does.
      bytes: request => this.large('plugin-meshy-models', async () => this.read(model3dHostBytesSchema, await this.call({ op: 'plugin-meshy-model-bytes', request }))),
      remove: async id => this.read(model3dRemovalSchema, await this.call({ op: 'plugin-meshy-model-remove', request: { id } }, undefined, undefined, 30000)),
      subscribe: listener => {
        this.modelListeners.add(listener)
        // A desktop recorded after its hello asks once now, so the host keeps its lines and sends its news from here on.
        if (!this.features.includes('plugin-meshy-models')) void this.listModels(undefined).catch(() => undefined)
        return () => { this.modelListeners.delete(listener) }
      },
    }
  }
  private modelViews: HostModelViews | undefined
  /**
   * The host's sounds (`plugin-elevenlabs-sounds`; the plugins plan's slice 12, part 4b), where this desktop's hello
   * accepted them or its health listed them, as its 3D models are read: a host being added records this desktop a
   * moment after its hello. The host reads its record of desktops again before it answers this desktop's first view,
   * and from that answer on keeps this desktop's lines; that view is asked as soon as the host's news is listened to.
   */
  get supportsPluginElevenLabsSounds(): boolean {
    return this.options.elevenLabsSounds === true && (this.features.includes('plugin-elevenlabs-sounds') || this.listed.includes('plugin-elevenlabs-sounds'))
  }
  /** Reads a sound's view, and takes an answer as the host saying this desktop may, as a hello now would. */
  private async soundView(id: string): Promise<SoundView | null> {
    const frames = this.frames
    const view = this.read(soundViewOrNullSchema, await this.call({ op: 'plugin-elevenlabs-sound', request: { id } }, undefined, undefined, 30000))
    if (frames === this.frames && !this.features.includes('plugin-elevenlabs-sounds')) this.features = [...this.features, 'plugin-elevenlabs-sounds']
    return view
  }
  get pluginElevenLabsSounds(): HostSoundViews | undefined {
    if (!this.supportsPluginElevenLabsSounds) return undefined
    return this.soundViews ??= {
      view: id => this.soundView(id),
      // A part is one large frame, so it waits behind previews as a picture does.
      bytes: request => this.large('plugin-elevenlabs-sounds', async () => this.read(soundHostBytesSchema, await this.call({ op: 'plugin-elevenlabs-sound-bytes', request }))),
      subscribe: listener => {
        this.soundListeners.add(listener)
        // A desktop recorded after its hello asks once now, for a sound no host holds, so the host keeps its lines and
        // sends its news from here on. Sound IDs are never "-", so the answer is null.
        if (!this.features.includes('plugin-elevenlabs-sounds')) void this.soundView('-').catch(() => undefined)
        return () => { this.soundListeners.delete(listener) }
      },
    }
  }
  private soundViews: HostSoundViews | undefined
  /** Hears the host push what its own threads spent of this desktop's copies. Returns the way to stop. */
  subscribePluginMeshySpending(listener: (reports?: readonly SpendingReport[]) => void): () => void {
    this.spendingListeners.add(listener)
    return () => { this.spendingListeners.delete(listener) }
  }
  /** Hears the host name threads whose delegations changed, and this connection closing. Returns the way to stop. */
  subscribeDelegationViews(listener: (change: DelegationViewsChange) => void): () => void {
    this.delegationListeners.add(listener)
    return () => { this.delegationListeners.delete(listener) }
  }
  /**
   * The host lists `detached-runs-elsewhere` (#2749): it reports the detached runs it finds with a mark none of its own
   * threads owns, such as one a thread on this desktop started there over ssh, looks again when asked, and stops one of
   * them when this desktop's user presses its Stop.
   */
  get supportsDetachedRunsElsewhere(): boolean { return this.features.includes('detached-runs-elsewhere') }
  /** The runs the host last reported on this connection; none once it closes. */
  detachedRunsElsewhere(): readonly DetachedRunElsewhere[] { return this.runsElsewhere }
  /** Hears the host report them, and this connection closing. Returns the way to stop. */
  subscribeDetachedRunsElsewhere(listener: (runs: readonly DetachedRunElsewhere[]) => void): () => void {
    this.runsElsewhereListeners.add(listener)
    return () => { this.runsElsewhereListeners.delete(listener) }
  }
  /** Asks the host to look for detached runs again, a few seconds from now, as a turn ending on this desktop may have started one there. */
  async lookForDetachedRuns(): Promise<void> {
    this.offers('detached-runs-elsewhere')
    await this.call({ op: 'detached-runs-look' })
  }
  /** Stops a run the host reported, by its ID, after the host looks again and finds the same process: null once it ended, or why not. */
  async stopDetachedRunElsewhere(runId: string, mark: RunMark): Promise<string | null> {
    this.offers('detached-runs-elsewhere')
    return this.read(detachedRunElsewhereStopSchema, await this.call({ op: 'detached-run-elsewhere-stop', runId, mark })).error
  }
  /** The host lists `check-queue-views` and this desktop accepted it (#1312): it pushes its own check queue. */
  get supportsCheckQueueViews(): boolean { return this.options.crossMachineEnabled === true && this.features.includes('check-queue-views') }
  /** The host's check queue as it last pushed it on this connection, the running check first, by the host's own thread IDs. */
  checkQueue(): readonly CheckQueueEntry[] | undefined { return this.supportsCheckQueueViews ? this.checks : undefined }
  /** Hears the host push its check queue, and this connection closing. Returns the way to stop. */
  subscribeCheckQueue(listener: () => void): () => void {
    this.checkListeners.add(listener)
    return () => { this.checkListeners.delete(listener) }
  }
  /** Whether this desktop drives the host's browser: its own Owl answers say so, and the host offers it (ADR-0198). */
  get supportsBrowser(): boolean { return this.options.pairedHostBrowser === true && this.features.includes('browser') }
  /** One of the host's browser requests, by the host's own IDs, answered as this computer's browser answers it. */
  async browser<M extends HostBrowserMethod>(request: Extract<HostBrowserRequest, { method: M }>): Promise<HostBrowserResult<M>> {
    if (this.options.pairedHostBrowser !== true) throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
    this.offers('browser')
    return this.read(hostBrowserResultSchemas[request.method] as unknown as z.ZodType<HostBrowserResult<M>>, await this.call({ op: 'browser', request }))
  }
  /** Hears the host's browser pages, tasks and grants change. Returns the way to stop. */
  subscribeBrowser(listener: (change: BrowserEvent) => void): () => void {
    this.browserListeners.add(listener)
    return () => { this.browserListeners.delete(listener) }
  }
  /** Hears pictures of the host's pages this desktop watches. Never logged or kept. Returns the way to stop. */
  subscribeBrowserFrames(listener: (frame: HostBrowserFrame) => void): () => void {
    this.frameListeners.add(listener)
    return () => { this.frameListeners.delete(listener) }
  }
  /** The host lists `next-prompts` and this desktop accepted it (ADR-0173): it pushes its threads' next prompts. */
  get supportsNextPrompts(): boolean { return this.options.nextPromptsWanted !== undefined && this.features.includes('next-prompts') }
  /** The host's next prompts as it last pushed them, by its own thread IDs, read in place. */
  nextPrompts(): readonly NextPromptEntry[] { return [...this.nextPromptEntries.values()] }
  /** Hears each next prompt the host pushes, and each it lets go. Returns the way to stop. */
  subscribeNextPrompts(listener: (entry: NextPromptEntry) => void): () => void {
    this.nextPromptListeners.add(listener)
    return () => { this.nextPromptListeners.delete(listener) }
  }
  /** Tells the host whether this desktop wants its next prompts now: its own switch. A lost answer changes nothing here. */
  setNextPromptsWanted(wanted: boolean): void {
    if (!this.supportsNextPrompts || !this.frames) return
    void this.call({ op: 'next-prompts-wanted', wanted }).catch(() => undefined)
  }
  /** The host lists `thread-starts`: it continues agents as threads and reads a started thread's handover (#1028). */
  get supportsThreadStarts(): boolean { return this.features.includes('thread-starts') }
  /** The host lists `failure-seen`: it publishes `failureSeen` and takes `dismiss-failures` (ADR-0092). */
  get supportsFailureSeen(): boolean { return this.features.includes('failure-seen') }
  /** The host lists `bring-changes-back`: it brings a thread's commits back to its parent's branch (#1030). */
  get supportsBringBack(): boolean { return this.features.includes('bring-changes-back') }
  async startHandover(threadId: string): Promise<{ readonly text: string } | null> {
    this.offers('thread-starts')
    return this.read(hostStartHandoverSchema, await this.call({ op: 'start-handover', threadId })).handover
  }
  /**
   * One activity record whole, for a row whose body the host sent cut (`activity-bodies`, ADR-0025, October 18 amendment).
   * Null from a host that never cut one, and for a record the thread no longer has.
   */
  async activityBody(threadId: string, activityId: string): Promise<AgentActivity | null> {
    if (!this.threadAvailable(threadId) || !this.features.includes('activity-bodies')) return null
    const generation = this.generation
    const record = this.read(hostActivityBodySchema, await this.call({ op: 'activity-body', threadId, activityId }))
    this.sameGeneration(generation)
    return record
  }
  /**
   * Every message the user sent above a pane's window, for the message scrubber (`thread-prompts`, ADR-0109). Null from a
   * host that does not list it, whose threads' scrubbers mark what the window holds.
   */
  async threadPrompts(threadId: string, beforeMessageId: string): Promise<AgentThreadPrompts | null> {
    if (!this.threadAvailable(threadId) || !this.features.includes('thread-prompts')) return null
    const generation = this.generation
    const prompts = this.read(hostThreadPromptsSchema, await this.call({ op: 'thread-prompts', threadId, beforeMessageId }))
    this.sameGeneration(generation)
    return prompts
  }
  /**
   * The threads on this host whose messages hold a search's words, for Search threads (`thread-words`). Null from a host
   * that does not list it, whose threads a search finds by what their rows say, and while it is disconnected.
   */
  async threadWords(query: string): Promise<AgentThreadWords | null> {
    if (!this.features.includes('thread-words')) return null
    const generation = this.generation
    const words = this.read(hostThreadWordsSchema, await this.call({ op: 'thread-words', query }))
    this.sameGeneration(generation)
    return words
  }
  get supportsUsage(): boolean { return this.features.includes('usage-dashboard') }
  async usageRead(query: UsageLocalQuery): Promise<UsageLocalHostRead> {
    this.offers('usage-dashboard')
    // A host from before history import refuses the place and window filters its strict query does not know (ADR-0083).
    const { sources, since, ...older } = usageLocalQuerySchema.parse(query)
    // One from before Muse and OpenCode were counted refuses a query naming either, and has none of their work to read.
    if (!this.features.includes('usage-muse-opencode') && older.providerIds !== undefined) older.providerIds = usageProvidersBeforeMuse(older.providerIds)
    // One from before Antigravity was counted refuses a query naming it the same way.
    if (!this.features.includes('usage-antigravity') && older.providerIds !== undefined) older.providerIds = usageProvidersBeforeAntigravity(older.providerIds)
    // A November 21 Owl host that lists `usage-antigravity` without `usage-antigravity-no-limits` still runs its
    // Antigravity limits reader on an ordinary usage-read; scope it away from Antigravity (#2770).
    if (this.features.includes('usage-antigravity') && !this.features.includes('usage-antigravity-no-limits')) {
      const scoped = usageProvidersBeforeAntigravity(older.providerIds)
      older.providerIds = this.features.includes('usage-muse-opencode') ? scoped : usageProvidersBeforeMuse(scoped)
    }
    const sent = this.features.includes('usage-history') ? { ...older, ...(sources ? { sources } : {}), ...(since ? { since } : {}) } : older
    return this.read(usageLocalHostReadSchema, await this.call({ op: 'usage-read', query: sent }, undefined, undefined, 15000))
  }
  async usageRefresh(providerIds?: ProviderId[], background = false): Promise<UsageLocalHostRead> {
    this.offers('usage-dashboard')
    // Named even when the caller names none: a host from before November 21, 2026 would otherwise read Antigravity's limits with
    // agy's own token, which Google's terms forbid (ADR-0212). Every limit provider but Antigravity is named.
    const named = usageProviderIdsSchema.parse(providerIds ?? [...USAGE_LIMIT_PROVIDERS]).filter(reportsUsageLimits)
    const known = this.features.includes('usage-antigravity') ? named : usageProvidersBeforeAntigravity(named)
    const parsed = this.features.includes('usage-muse-opencode') ? known : usageProvidersBeforeMuse(known)
    // A host from before `usage-background-refresh` refuses the field, and reads every refresh afresh.
    const quiet = background && this.features.includes('usage-background-refresh')
    return this.read(usageLocalHostReadSchema, await this.call({ op: 'usage-refresh', providerIds: parsed, ...(quiet ? { background: true } : {}) }, undefined, undefined, 15000))
  }
  async usageClear(request: UsageLocalClearRequest, client: ClientIdentity): Promise<UsageLocalClearResult> {
    void client // This socket's authenticated pairing supplies its own host authority.
    this.offers('usage-dashboard')
    return this.read(usageLocalClearResultSchema, await this.call({ op: 'usage-clear', request: usageLocalClearRequestSchema.parse(request) }, undefined, undefined, 15000))
  }
  async subagentAssignments(request: SubagentAssignmentsRequest): Promise<SubagentAssignmentsPage> {
    this.offers('subagents')
    return this.read(subagentAssignmentsPageSchema, await this.call({ op: 'subagent-assignments', request }))
  }
  /** Whether this connection's hello lists `host-update`: the host updates itself when this desktop asks (ADR-0088). */
  offersHostUpdate(): boolean { return this.features.includes('host-update') }
  /**
   * One step of a host update, run by the host on itself (ADR-0088). The host's `host-update-step` pushes go to `onStep`
   * while it runs. Aborting `signal` asks the host to cancel this client's download and still waits for the download's own
   * answer, `update-cancelled`, so the host is free before anything asks it for the next step. Without an answer it throws
   * `HostUpdateMissed`, which says whether the host refused it, it never went, or its answer was lost; never by message.
   */
  async hostUpdate(request: HostUpdateRequest, options: { readonly onStep?: ((step: HostUpdateStep) => void) | undefined; readonly signal?: AbortSignal | undefined;
    /** A restart outcome read takes only the restart budget left, never longer than its usual answer deadline. */
    readonly timeoutMs?: number | undefined } = {}): Promise<HostUpdateAnswer> {
    if (!this.offersHostUpdate() || options.signal?.aborted) throw new HostUpdateMissed('unsent')
    const timeoutMs = Math.min(HOST_UPDATE_ANSWER_DEADLINES_MS[request.action], options.timeoutMs ?? Number.POSITIVE_INFINITY)
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new HostUpdateMissed('timeout')
    const { onStep, signal } = options
    if (onStep) this.updateSteps.add(onStep)
    const frames = this.frames
    // A cancel that cannot reach the host must still end its download: closing this request's connection aborts its owner.
    // So must one the host answers with nothing cancelled, since it may have overtaken the download it was for on the host.
    // Keep this connection, so a late cancel failure can never close a replacement connection.
    const cancel = (): void => { void this.call({ op: 'host-update', action: 'cancel' }, randomUUID(), undefined, HOST_UPDATE_ANSWER_DEADLINES_MS.cancel)
      .then(answer => { const parsed = hostUpdateAnswerSchema.safeParse(answer); if (!parsed.success || parsed.data.type !== 'update-cancelled' || !parsed.data.cancelled) frames?.close('update-cancel-failed') }, () => frames?.close('update-cancel-failed')) }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const operation = { op: 'host-update', action: request.action, ...(request.version ? { version: request.version } : {}),
        ...(request.file ? { file: request.file } : {}), ...(request.sha256 ? { sha256: request.sha256 } : {}) } as const
      let answer: unknown
      try { answer = await this.call(operation, randomUUID(), undefined, timeoutMs) }
      catch (error) {
        if (error instanceof HostRequestUnanswered) {
          // The SSH fallback must not leave a timed-out socket download holding the host's update lock.
          if (request.action === 'fetch' && error.stage === 'timeout') frames?.close('update-fetch-timeout')
          throw new HostUpdateMissed(error.stage)
        }
        const code = error instanceof HostConnectionError ? error.code : undefined
        if (code === 'forbidden' || code === 'invalid_request' || code === 'version_mismatch' || code === 'busy') throw new HostUpdateMissed(code)
        // A revoked client is sent `unauthenticated` and its socket closes with it.
        throw new HostUpdateMissed(code === 'unauthenticated' || code === 'disconnected' ? 'closed' : 'failed')
      }
      const parsed = hostUpdateAnswerSchema.safeParse(answer)
      if (!parsed.success) throw new HostUpdateMissed('failed')
      return parsed.data
    } finally {
      if (onStep) this.updateSteps.delete(onStep)
      signal?.removeEventListener('abort', cancel)
    }
  }
  /** Whether a connection is open now. */
  connected(): boolean { return this.frames !== undefined && !this.frames.isClosed }
  /** Resolves once the connection open now has closed; at once when none is open. */
  whenDisconnected(): Promise<void> {
    const frames = this.frames
    if (!frames || frames.isClosed) return Promise.resolve()
    return new Promise(resolve => {
      const waiters = this.dropWaiters.get(frames) ?? new Set<() => void>()
      waiters.add(resolve)
      this.dropWaiters.set(frames, waiters)
    })
  }
  /** Refuses with the version sentence, before anything is sent, a read whose feature this host does not list. */
  private offers(feature: HostFeature): void {
    if (!this.features.includes(feature)) throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
  }
  /** A large read, queued behind previews and staged images: the host answers one of these frames at a time per client. */
  private large<T>(feature: HostFeature, read: () => Promise<T>): Promise<T> {
    try { this.offers(feature) } catch (error) { return Promise.reject(error) }
    const result = this.previewTail.then(read)
    this.previewTail = result.catch(() => undefined); return result
  }
  /** Whether the host runs its providers' sign-ins for this client (ADR-0037). */
  offersSignIn(): boolean { return this.features.includes('provider-sign-in') }
  /** Whether the host shows its client updates to this client and runs them for it (#480). */
  offersClientUpdates(): boolean { return this.features.includes('client-updates') }
  /**
   * Whether the host's `check-client-updates` keeps what an update already run said: it lists `client-update-outcomes`
   * (ADR-0077, October 21 amendment). An older host does not, and may set it aside.
   */
  keepsClientOutcomes(): boolean { return this.features.includes('client-update-outcomes') }
  /**
   * A provider's own sign-in on the host (ADR-0037). The answer carries the page's address and the code while it waits;
   * the caller hands the window neither the address nor anything to keep. A host that does not list `provider-sign-in`
   * is from before it; the version sentence says which side to bring up to date, and nothing is sent.
   */
  async signIn(operation: { op: 'hermes-sign-out' } | { op: 'sign-in-start'; provider: ProviderId } | { op: 'sign-in-read' | 'sign-in-cancel'; signInId: string } | { op: 'sign-in-code'; signInId: string; code: string }): Promise<HostSignIn | null> {
    if (!this.offersSignIn()) throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
    return this.read(signInAnswerSchema, await this.call(operation))
  }
  /** Whether the host signs its own OpenCode in to model sources for this client (#1107). */
  offersOpenCodeSignIn(): boolean { return this.features.includes('opencode-sign-in') }
  /**
   * One call of the host's OpenCode sign-in (#1107), answered as the desktop's own dialog is. A key in `key` goes to the host
   * once and comes back in nothing; `page` answers with the page's address, for main to check and open, never the window.
   * The caller asks `offersOpenCodeSignIn` first, and says in words that an older host needs an update.
   */
  async opencodeSignIn<A extends OpenCodeHostCall['action']>(call: Extract<OpenCodeHostCall, { action: A }>): Promise<OpenCodeHostAnswer<A>> {
    if (!this.offersOpenCodeSignIn()) throw new HostConnectionError(this.mismatchWords(), 'version_mismatch')
    const schema: z.ZodType<OpenCodeHostAnswer<A>> = OPENCODE_HOST_ANSWERS[call.action as A] as never
    return this.read(schema, await this.call({ op: 'opencode-sign-in', call }))
  }
  async revokePairing(): Promise<void> {
    const response = await fetch(this.endpoint('/v1/revoke'), { method: 'POST', headers: { Authorization: 'Bearer ' + this.options.token }, signal: AbortSignal.timeout(15000), redirect: 'error' })
    if (!response.ok) throw refusal(response.status, t`The host could not forget this device. Connect again and retry.`, 'unavailable')
    await this.close()
  }
  async close(): Promise<void> { this.cachedWatcher = undefined; this.watcherListeners.clear(); this.commandReplyPushEpochs.clear(); this.resetComposeQueue(); this.generation++; this.opening?.abort(); this.frames?.close('client-close') }
}
