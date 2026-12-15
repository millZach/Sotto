import { KeptThumbnails, MEDIA_TILE_DEFAULT_SCALE } from '../agents/mediaThumbnail'
import { withoutOwlets } from '../../shared/owletVisibility'
import type { HostBrowserFrame, HostBrowserMethod, HostBrowserRequest, HostBrowserResult, HostBrowserThreadRequest } from '../../shared/hostBrowser'
import type { BrowserEvent } from '../../shared/browser'
import { t } from '@lingui/core/macro'
import { buildDelegationChildren, CascadedSettles, childSettledWithParent, delegatedElsewhere, delegatedElsewhereFrom, effectiveSettledAt, isReconcileSettleCandidate, LeftTally, restoreLeftWords, settledWithParent, settleLeftWords, stampOrNull, stopLeftWords, type DelegatedElsewhere } from './crossMachineCascade'
import type { StopLeft } from '../agents/delegationRelayHost'
import type { AgentThreadPrompts, AgentThreadPromptsRequest } from '../../shared/threadPrompts'
import { THREAD_WORDS_HOST_WAIT_MS, THREAD_WORDS_HOSTS, THREAD_WORDS_MOST, type AgentThreadWords, type AgentThreadWordsRequest } from '../../shared/threadWords'
import type { AgentActivity } from '../../shared/agentActivity'
import { startsThread, THREAD_STARTS_UNSUPPORTED } from '../../shared/threadStarts'
import { incomingRefBranch } from '../../shared/bringChangesBack'
import type { BranchMoveReceipt } from '../../shared/branchMoves'
import type { DesktopBranchMoves } from '../agents/branchMoves'
import { catalogWithoutHeld, modelsWithoutHeld, heldProviderOfCommand, heldProviderOfWatcherRequest, heldProviderRefusedBy, heldWatcherRefusal, rememberDormantProviderThread, rememberDormantProviderThreads, type DormantProviderThread } from '../agents/heldProviderGate'
import { heldProviderRefusal, heldProvidersOption, type HeldProviders } from '../../shared/heldProviders'
import { watcherRoomInputs } from '../agents/watcherRoomInput'
import { BABYSITTING_RETIRED } from '../agents/babysitting'
import { HIDDEN_THREAD_COMPOSER_RESET, THREAD_FILTERED_KEYS, watcherThreadVisible, withoutThreads } from '../../shared/watcherVisibility'
import { HOST_CANNOT_STAGE_VIDEOS, PROVIDER_RESULT_UNCONFIRMED, mediaTileScale, type AgentAttachmentFileUpload, type AgentAttachmentStageFileRequest, parsePublicProviderEntityId, providerIdSchema } from '../../shared/agents'
import { modelInForce } from '../../shared/modelLineup'
import { ProjectAdditionUnconfirmed, type WatcherHostControl, type WatcherHostRead, type WatcherRemoteHosts, type WatcherRoomThreadInput } from '../../shared/watcherHost'
import { BRING_BACK_INTERFACE_WORDS, bringBackInInterfaceLanguage, hostCannotStageScreenshotsWords, inInterfaceLanguage, threadStartsUnsupportedWords, owletsHeldWords, watcherDisabledWords } from '../../shared/interfaceWords'
import { randomUUID } from 'node:crypto'
import { isAgentThreadDetailDelta } from '../../shared/agentThreadDetail'
import type { ThreadVideoPart } from '../agents/threadMediaScheme'
import { agentCommandSchema, isImageAttachment, defaultNewThreadModelId, defaultThreadModelId, enabledThreadProviders, MAX_DELIVERED_DRAFTS, HOST_DISCONNECTED_BEFORE_FILES, SCREENSHOT_WRONG_TYPE, agentShell, isThreadProviderConnected, nameHostInRefusal, type ProviderId, type AgentProject, type AgentThread, type AgentHostSnapshot, type AgentAttachmentContent, type AgentAttachmentContentRequest, type AgentAttachmentHandle, type AgentAttachmentStageRequest, type AgentAttachmentUpload, type AgentCommand, type AgentState, type AgentThreadDetail, type AgentThreadDetailUpdate, type AgentAttachmentPreviewRequest, type AgentThreadMediaRequest, type AgentThreadMediaResult, type AgentThreadMediaWindowRequest, type AgentThreadMediaPartRequest, type AgentAttachmentPreviewResult } from '../../shared/agents'
import { noteThreadsReplaced, threadsReplacedSince } from '../../shared/threadListPatches'
import { clientThreadId, hostEntityKey, mapHostReferences, parseHostEntityKey, projectClientAgentState, type ClientAgentStateProjection } from '../../shared/clientIdentity'
import type { DetachedRunElsewhere, RunMark } from '../../shared/agentMonitoring'
import type { QuestionPageTarget } from '../agents/questionPages'
import { DESKTOP_WINDOW_CLIENT_ID, desktopWindowClient, type ClientIdentity, type HostService, type RequestAnswerRecovery } from '../agents/hostService'
import { requestDraftProvider, requestDraftQuestions, type RequestDraftOwner, type RequestDraftTarget } from '../../shared/requestDrafts'
import { requestQuestionsDigest, type BindRequestDraftDecision, type RequestDraftOwnerState, type RequestDraftService } from '../agents/requestDrafts'
import { LEGACY_MANAGEMENT_ALLOWED_COMMANDS, LEGACY_MANAGEMENT_UPDATE, type HostAnswerTarget, type HostClientShell } from '../../shared/hostProtocol'
import { NEW_THREAD_DEFAULT_FIELDS } from '../../shared/newThreadDefaults'
import type { GitRefsPage, GitRefsRequest } from '../../shared/gitRefs'
import type { GitChangedFiles, GitChangedFilesRequest } from '../../shared/gitChangedFiles'
import { needsConfirmationReceipt, type GitPullRequestListRead, type GitPullRequestListRequest, type GitPullRequestRead, type GitPullRequestRequest, type PullRequestConfirmationRequest } from '../../shared/gitPullRequests'
import type { HostFoldersClientRequest, HostFoldersRequest, HostFoldersResult } from '../../shared/hostFolders'
import type { FileLinkPreview, FileLinkRequest, FileListing, FileListRequest, FilePath, FilePreview, FileRequest, FilesResult, LinkedFile, LinkedFileRequest } from '../../shared/files'
import type { GitChangeListing, GitPathRequest, GitReview, GitReviewRequest } from '../../shared/gitChanges'
import type { SubagentAssignmentsPage, SubagentAssignmentsRequest, SubagentPage, SubagentPageRequest } from '../../shared/subagents'
import type { AntigravitySwarmBoard, AntigravitySwarmImage, AntigravitySwarmImageRequest, AntigravitySwarmReadRequest } from '../../shared/antigravitySwarm'
import type { ToolListRequest, ToolsResult } from '../../shared/tools'
import type { HostThreadToolReads } from '../agents/threadToolReads'
import type { HostThreadFolders } from './hostedTerminals'
import { DELEGATION_LEVELS_MAX, type DelegationBrief, type DelegationsRead } from '../../shared/delegation'
import type { CoordinationRead, CoordinationReply } from '../../shared/threadCoordination'
import type { NextPromptEntry } from '../../shared/nextPrompt'
import type { CheckQueueEntry, MachineChecks } from '../../shared/checkQueue'
import { RemoteDelegationReads } from './remoteDelegations'
import { RemoteCoordinationReads } from './remoteCoordination'
import { isWatcherQuestionRequest } from '../../shared/watcherQuestions'
import { HostConnectionError, HostRequestUnanswered, REMOTE_COMPOSE_UNSAVED } from '../agents/socketHostService'
import { USAGE_HOSTS_MAX, usageClearQuerySchema, usageDashboardReadSchema, usageLocalClearResultSchema, usageLocalHostReadSchema, usageProviderIdSchema, usageQuerySchema, usageRefreshQuerySchema, type UsageClearQuery, type UsageClearResult, type UsageDashboardRead, type UsageHostRead, type UsageProviderId, type UsageQuery, type UsageRefreshQuery } from '../../shared/usageDashboard'

/** One thread in a settled/restored project whose own `workspaceSettledAt` is unset and that has cross-machine children. */
interface ProjectThreadAcross {
  readonly key: string
  readonly threadId: string
  readonly settledAt: string | null
}
interface SettleTransition {
  readonly beforeSettledAt: string | null
  readonly afterSettledAt: string | null
}
interface CascadeBatchSnapshot {
  readonly projectSettled: ReadonlyMap<string, string>
  readonly delegationChildren: ReadonlyMap<string, readonly AgentThread[]>
}

/** A thread's Files, Changes and Agents reads (ADR-0025, October 5 amendment), by the host's own IDs; absent on a connection that has none. */
export interface DesktopHostConnection extends Partial<HostThreadToolReads> {
  hostId: string
  /** Sotto's browser for the host's own threads, by the host's IDs (ADR-0198); absent where this computer or the host leaves it out. */
  browser?<M extends HostBrowserMethod>(request: Extract<HostBrowserRequest, { method: M }>): Promise<HostBrowserResult<M>>
  subscribeBrowser?(listener: (change: BrowserEvent) => void): () => void
  subscribeBrowserFrames?(listener: (frame: HostBrowserFrame) => void): () => void
  name: string
  kind: 'local' | 'remote'
  service: Pick<HostService, 'supportsDetachedRunsElsewhere' | 'detachedRunsElsewhere' | 'subscribeDetachedRunsElsewhere' | 'lookForDetachedRuns' | 'stopDetachedRunElsewhere' | 'subscribeWatcherTell' | 'answerWatcherTell' | 'shell' | 'view' | 'activeSelection' | 'replyView' | 'threadKind' | 'command' | 'subscribe' | 'requestAnswerRecovery' | 'checkRequestAnswer' | 'supportsAtomicSend' | 'supportsDraftRevisions' | 'supportsUsage' | 'usageRead' | 'usageRefresh' | 'usageClear' | 'supportsWatcherControl' | 'supportsWatcherReads' | 'supportsWatcherStandingWatch' | 'supportsWatcherWorkSettled' | 'supportsWatcherOutcomes' | 'supportsWatcherCheckQueue' | 'supportsWatcherMuse' | 'supportsWatcherCursor' | 'supportsWatcherAntigravity' | 'supportsHostFacts' | 'supportsWorkerSwarms' | 'hostFacts' | 'supportsProjectOrigins' | 'projectOrigins' | 'supportsHostDelegation' | 'desktopDefaults' | 'supportsPluginGitHubSignIn' | 'pluginGitHubSignIn' | 'supportsPluginAccountCopies' | 'supportsPluginMailCopies' | 'supportsPluginMeshySpending' | 'sharePluginMeshySpending' | 'subscribePluginMeshySpending' | 'supportsPluginElevenLabsSpending' | 'sharePluginElevenLabsSpending' | 'subscribePluginElevenLabsSpending' | 'supportsPluginMeshyModels' | 'pluginMeshyModels' | 'supportsPluginElevenLabsSounds' | 'pluginElevenLabsSounds' | 'keepPluginAccountCopy' | 'removePluginAccountCopy' | 'pluginAccountCopies' | 'supportsBranchMoves' | 'branchMove' | 'supportsThreadMove' | 'supportsThreadMoveSource' | 'supportsThreadMoveKeep' | 'threadMove' | 'supportsThreadStarts' | 'supportsFailureSeen' | 'startHandover' | 'supportsThreadDelete' | 'supportsProjectGitInit' | 'supportsOwlets' | 'supportsBringBack' | 'threadPrompts' | 'threadWords' | 'watcherControl' | 'subscribeWatcher' | 'cachedWatcherProjection' | 'watcherRead' | 'watcherRoomThreads' | 'supportsDelegationViews' | 'delegationViews' | 'delegationBrief' | 'subscribeDelegationViews' | 'supportsCoordinationViews' | 'coordinationViews' | 'coordinationReply' | 'subscribeCoordinationViews' | 'supportsCoordinationRelay' | 'coordinationRemoteAsk' | 'subscribeCoordinationRelay' | 'answerCoordinationRelay' | 'coordinationRelayNews' | 'subscribeCoordinationRemoteNews' | 'supportsCheckQueueViews' | 'checkQueue' | 'subscribeCheckQueue' | 'supportsNextPrompts' | 'nextPrompts' | 'subscribeNextPrompts' | 'setNextPromptsWanted' | 'supportsDelegationRelay' | 'subscribeDelegationRelay' | 'answerDelegationRelay' | 'delegationRelayNews' | 'delegationRelayName' | 'supportsWatcherCheckStop' | 'supportsWatcherNewOwner' | 'supportsProjectSetup' | 'setUpProject' | 'supportsDelegationRemote' | 'delegationRemoteAsk' | 'subscribeDelegationRemoteNews' | 'supportsDelegationBranchStarts' | 'supportsAntigravitySwarmBoard'>
  refreshRequestAnswer?(decisionId: string, target: HostAnswerTarget): Promise<void>
  detail(threadId: string): AgentThreadDetail | null | Promise<AgentThreadDetail | null>
  preview(request: AgentAttachmentPreviewRequest): AgentAttachmentPreviewResult | Promise<AgentAttachmentPreviewResult>
  /** One picture an activity record names, read whole from the host that keeps it (ADR-0170). */
  media?(request: AgentThreadMediaRequest): Promise<AgentThreadMediaResult>
  /** One part of a video an activity record names, from the host that runs the thread (ADR-0170, part 4). */
  mediaPart?(request: AgentThreadMediaPartRequest): Promise<ThreadVideoPart | null>
  /** Stages on this host, the one that runs the thread (ADR-0031). */
  stage?(image: AgentAttachmentUpload): Promise<AgentAttachmentHandle>
  /** Stages a video from its path on this computer, on the host that runs the thread (ADR-0131, November 9 amendment). */
  stageFile?(file: AgentAttachmentFileUpload): Promise<AgentAttachmentHandle>
  content?(digest: string): Promise<AgentAttachmentContent | null>
  gitRefs?(request: GitRefsRequest): Promise<GitRefsPage>
  gitChangedFiles?(request: GitChangedFilesRequest): Promise<GitChangedFiles>
  gitPullRequest?(request: GitPullRequestRequest): Promise<GitPullRequestRead>
  gitPullRequestList?(request: GitPullRequestListRequest): Promise<GitPullRequestListRead>
  /**
   * The host's confirmation receipt for one merge, close or auto-merge, by the host's own IDs, or null from a host that
   * takes the press without one (#1691). Absent on this computer, whose window's confirmation is the confirmation.
   */
  confirmPullRequestAction?(request: PullRequestConfirmationRequest): Promise<string | null>
  hostFolders?(request: HostFoldersRequest): Promise<HostFoldersResult>
  /** Whether this host lists `client-updates`: only then do its client updates reach the window (#480). */
  offersClientUpdates?(): boolean
  /** Whether this host's `check-client-updates` keeps what an update already run said (ADR-0077, October 21 amendment). */
  keepsClientOutcomes?(): boolean
  /** Whether this host babysits pull requests: only then does the window offer Babysit pull request on its threads (ADR-0061). */
  offersBabysitting?(): boolean
  /** `shown`: false while the desktop's window is behind another app, so the host does not count these threads as shown
   * (ADR-0092). Absent, they are shown. */
  observe?(threadIds: string[], shown?: boolean): Promise<unknown>
  /** One activity record whole, by the host's own thread ID, for a row whose body the host sent cut; absent on this computer. */
  activityBody?(threadId: string, activityId: string): Promise<AgentActivity | null>
  subscribeDetail?(listener: (detail: AgentThreadDetailUpdate) => void): () => void
  available?: () => boolean
  /** What a question page's token opens on this computer's own host (ADR-0085). */
  questionPage?(token: string): QuestionPageTarget | undefined
  /** This computer's host hears that one of its pages was opened, which clears the prototype-ready mark it belongs to (ADR-0108). */
  questionPageOpened?(token: string): void
  /** Where a remote host serves a question page, as this computer's browser reaches it (ADR-0085). */
  pageAddress?(token: string): string | undefined
  /**
   * The client ID a remote host knows this computer by, as its hello authenticated it: how that host names this computer's
   * threads that delegated to its threads (`relay:<client>:<caller>`, #1316 part 3).
   */
  clientId?: string
  /** Previous client IDs that host knew this computer by before re-pairing (#2863). */
  previousClientIds?: readonly string[] | undefined
}

/**
 * How this computer opens one of a question's pages: a file of its own, or an address in the browser (ADR-0085). A file
 * keeps its token and start, so Sotto's browser can open it through the phone access listener instead (ADR-0108).
 */
export type QuestionPageOpening = { readonly kind: 'file'; readonly file: string; readonly token: string; readonly start: string } | { readonly kind: 'url'; readonly url: string }

/** Creation opens its result unless the window selected something else while it ran. */
const SELECTING_COMMANDS: ReadonlySet<AgentCommand['type']> = new Set(['create-thread', 'create-project', 'continue-agent', 'fork-thread'])
/** The commands that may name the machine they act on, which the router reads and never sends on. */
const HOST_NAMED_COMMANDS: ReadonlySet<AgentCommand['type']> = new Set(['connect', 'disconnect', 'refresh', 'check-client-updates', 'update-client', 'queue-client-updates'])
/**
 * A read the window made on its own, when it regained focus or a pane opened, not anything the user pressed. A host that
 * cannot answer one is already shown as disconnected or reconnecting, so it answers with the shell rather than a failure.
 */
const windowRead = (command: AgentCommand): boolean => command.type === 'refresh-thread-worktree' && command.background === true
/** The connection to a host closed under a request; the host itself refused nothing. */
const droppedConnection = (error: unknown): boolean => error instanceof HostConnectionError && error.code === 'disconnected'

/** A state without its client updates, which belong to the machine that runs those clients. */
/**
 * What Dismiss all says when a host kept its failed threads as they were: one that predates the seen record, or one that
 * is out of reach or did not answer. Its threads still say Needs attention; nothing else was touched.
 */
function dismissLeft(left: readonly { readonly name: string; readonly older: boolean }[]): string {
  const [first] = left
  if (left.length === 1 && first) return first.older
    ? t`${{ host: first.name }} runs an older Sotto, so its threads still say Needs attention. Nothing was changed there. Update it in Settings > Hosts & phones, then press Dismiss all again.`
    : t`${{ host: first.name }} did not answer, so its threads still say Needs attention. Nothing was changed there. Connect to it again, then press Dismiss all again.`
  const hosts = left.map(item => item.name).join(', ')
  return t`${hosts} kept their threads as they were, so those still say Needs attention. Nothing was changed there. Update or connect to each host in Settings > Hosts & phones, then press Dismiss all again.`
}
function withoutClientUpdates(state: AgentState): AgentState {
  const { clientUpdates: _updates, clientUpdateRun: _run, clientUpdatesDismissedAt: _dismissed, ...rest } = state
  void _updates; void _run; void _dismissed
  return rest
}

/** Which surface each tool read is for, as its refusals name it. */
const TOOL_SURFACES: Record<keyof HostThreadToolReads, 'files' | 'changes' | 'agents' | 'swarm'> = {
  threadFiles: 'files', threadFilePreview: 'files', threadFileLink: 'files', threadLinkedFile: 'files', gitChanges: 'changes', gitReview: 'changes', subagentPage: 'agents', subagentAssignments: 'agents', antigravitySwarmRead: 'swarm', antigravitySwarmImage: 'swarm',
}
/** A tool read's refusals, one whole sentence per surface so each language can word it. */
const toolReadRefusal = {
  unavailable: (surface: typeof TOOL_SURFACES[keyof HostThreadToolReads]): string => surface === 'files'
    ? t`Files is unavailable on this host. Nothing was changed. Check the host in Settings > Hosts & phones.`
    : surface === 'changes' ? t`Changes is unavailable on this host. Nothing was changed. Check the host in Settings > Hosts & phones.`
      : surface === 'swarm' ? t`Swarm board is unavailable on this host. Update Sotto on the host in Settings > Hosts & phones.`
        : t`Agents is unavailable on this host. Nothing was changed. Check the host in Settings > Hosts & phones.`,
  disconnected: (surface: typeof TOOL_SURFACES[keyof HostThreadToolReads]): string => surface === 'files'
    ? t`This host is disconnected. Nothing was changed. Connect again to read its files.`
    : surface === 'changes' ? t`This host is disconnected. Nothing was changed. Connect again to read its changes.`
      : surface === 'swarm' ? t`This host is disconnected. Nothing was changed. Connect again to read its swarm board.`
        : t`This host is disconnected. Nothing was changed. Connect again to read its agents.`,
  failed: (surface: typeof TOOL_SURFACES[keyof HostThreadToolReads], host: string): string => surface === 'files'
    ? t`${host} could not read this thread's files. Nothing was changed. Try again.`
    : surface === 'changes' ? t`${host} could not read this thread's changes. Nothing was changed. Try again.`
      : surface === 'swarm' ? t`${host} could not read this thread's swarm board. Nothing was changed. Try again.`
        : t`${host} could not read this thread's agents. Nothing was changed. Try again.`,
}

/** A host's browser request that did not reach the host's browser, in words the pane shows where the answer would go. */
const hostBrowserRefusal = {
  unavailable: (host: string): string => t`Sotto's browser isn't available on ${host}. Nothing was changed. Update Sotto on ${host}, then try again.`,
  disconnected: (host: string): string => t`${host} is disconnected. Nothing was changed. Connect again to use its browser.`,
  failed: (host: string): string => t`${host} didn't answer the browser. Nothing was changed. Try again.`,
}

/** Files and Changes show a refusal where the answer would go, so a read the host could not make answers as one. */
async function answeredAsRefusal<T extends { ok: boolean }>(read: () => Promise<T>): Promise<T | { ok: false; error: { code: 'unavailable'; message: string } }> {
  try { return await read() }
  catch (error) { return { ok: false, error: { code: 'unavailable', message: (error instanceof Error ? error.message : '').slice(0, 2000) || t`The host could not be read. Nothing was changed. Try again.` } } }
}

/**
 * A path on a paired host, in that host's own format: its working folder joined with a slash-separated relative path.
 * A Windows folder (`C:\...`, `\\server\...`) joins with the separator it is written with; every other host's with `/`.
 * Nothing is translated to this computer's format, since the path is the host's.
 */
export function hostAbsolutePath(root: string, path: string): string {
  if (path === '') return root
  const separator = (/^[A-Za-z]:/u.test(root) || root.startsWith('\\\\')) && root.includes('\\') ? '\\' : '/'
  return `${root.endsWith(separator) ? root.slice(0, -1) : root}${separator}${path.split('/').join(separator)}`
}

/** One host's threads as a build gave them to the window, and what each was made from. */
interface BuiltThreads {
  readonly from: readonly AgentThread[]
  readonly made: readonly AgentThread[]
  readonly hostLabel: string | undefined
  readonly remoteHost: boolean
  readonly reconnecting: boolean
  readonly restartingForUpdate: boolean
  /** The projected host the threads were made from, and what the window's connected mark read of the host's own (#925). */
  readonly fromHost?: AgentState['host']
  readonly available?: boolean
  readonly hostConnected?: boolean
  readonly providers?: AgentState['host']['providers']
  /**
   * When `made` is the last publication's list for this host, or was made from it in place: the positions whose record
   * was made again. Absent when the host's threads were read whole (#925 step 6).
   */
  readonly remade?: readonly number[]
}
/** What the last publication made of one host's state, for the next build to reuse where nothing changed (#1335). */
interface BuiltHost { readonly projection: ClientAgentStateProjection; readonly threads: BuiltThreads }

type RouterNotice = { message: string; answer?: { hostId: string; decisionId: string; target: HostAnswerTarget }; unsupportedComposeRun?: number }
type RequestDraftRecovery = Pick<RequestDraftService, 'heldThreadAnswers' | 'reconcile'>

/** Numeric requests have no replay. A late clear may have succeeded; the next read supplies its current revision. */
async function usageDeadline<T>(read: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([read(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(t`Usage could not be read.`)), 20000) })])
  } finally { if (timer !== undefined) clearTimeout(timer) }
}

/** The shortest gap between two answer recovery passes that published states ask for. */
export const REQUEST_DRAFT_PASS_INTERVAL_MS = 500

/** Routing happens in main, before host-local IDs or privileged command schemas are decoded. */
/** The most router picks one shell carries, which is what its schema takes (`agentStateSchema.routerPicks`); the newest are kept. */
const ROUTER_PICKS_SHOWN_MAX = 1_000
/** Shared empty index set when a remote host's thread list kept its exact array identity across pushes. */
const EMPTY_THREAD_REPLACEMENTS: ReadonlySet<number> = new Set()
/** Shared empty hidden-index list when `visibleState` filtered zero threads. */
const EMPTY_HIDDEN_INDICES: readonly number[] = Object.freeze([])
/** Shared empty hidden-index set when `visibleState` filtered zero threads. */
const EMPTY_HIDDEN_INDEX_SET: ReadonlySet<number> = new Set()
/** Shared empty string set when no hidden or duplicate IDs are present. */
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()

/** Wraps one remote host thread for `watcherHosts().snapshot(id)` with host and connection metadata. */
function wrapWatcherThread(thread: AgentThread, hostId: string, connected: boolean): AgentThread {
  return { ...thread, hostId, ...!connected ? { clientConnected: false } : {} }
}

/** Returns `cached` by identity when `next` holds the exact same elements in the same order, preserving `===` downstream. */
function reuseSameElements<T>(next: readonly T[], cached: readonly T[] | undefined): T[] {
  if (cached && cached.length === next.length) {
    let same = true
    for (let index = 0; index < next.length; index++) {
      if (next[index] !== cached[index]) { same = false; break }
    }
    if (same) return cached as T[]
  }
  return next as T[]
}
/** Shared empty raw-to-filtered index lookup when `visibleState` filtered zero threads. */
const EMPTY_FILTERED_INDEX_MAP: readonly number[] = Object.freeze([])
/** Collects every thread ID that appears more than once in `threads`, returning the shared empty set when unique. */
function collectDuplicateThreadIds(threads: readonly AgentThread[]): ReadonlySet<string> {
  const seen = new Set<string>()
  let dupSet: Set<string> | undefined
  for (const thread of threads) {
    if (seen.has(thread.id)) (dupSet ??= new Set()).add(thread.id)
    else seen.add(thread.id)
  }
  return dupSet ?? EMPTY_STRING_SET
}

export class DesktopHostRouter {
  /** Saved host identities keep an offline computer visible when it has no live thread connection. */
  private usageSavedHostIds: readonly string[] = []
  /** Remote delegation ownership proof, so pre-re-pair `relay:<oldClientId>:<caller>` links still resolve (#2863). */
  private remoteDelegationOwnership: {
    readonly ownsRemoteThread: (hostId: string, threadId: string, callerId: string) => boolean
    readonly ownedThreadsRevision: () => number
  } | undefined
  /** Stable per-host callback cache for `DelegatingKeys.ownsThread`, keeping projection memoization O(1). */
  private readonly remoteThreadCheckers = new Map<string, (threadId: string, caller: string) => boolean>()
  private readonly watcherListeners = new Set<(hostId?: string, force?: boolean) => void>()
  /** Watcher, told when the user's answer to a host's card goes from here, so its news says the user answered it. */
  private readonly answerListeners = new Set<(hostId: string, threadId: string, requestId: string) => () => void>()
  useRemoteDelegationOwnership(source: {
    readonly ownsRemoteThread: (hostId: string, threadId: string, callerId: string) => boolean
    readonly ownedThreadsRevision: () => number
  }): void {
    this.remoteDelegationOwnership = source
    this.remoteThreadCheckers.clear()
  }
  private ownsThreadFor(hostId: string): ((threadId: string, caller: string) => boolean) | undefined {
    const source = this.remoteDelegationOwnership
    if (!source) return undefined
    let check = this.remoteThreadCheckers.get(hostId)
    if (!check) {
      check = (threadId, caller) => source.ownsRemoteThread(hostId, threadId, caller)
      this.remoteThreadCheckers.set(hostId, check)
    }
    return check
  }
  /** The local host's persistent host ID, read without copying shell state (#2863). */
  localHostId(): string | undefined {
    for (const entry of this.hosts.values()) if (entry.connection.kind === 'local') return entry.connection.hostId
    return undefined
  }
  watcherHosts(): WatcherRemoteHosts {
    const allowed = () => { if (this.options.watcherEnabled !== true) throw new Error(watcherDisabledWords()) }
    const connection = (id: string) => {
      allowed()
      const entry = this.hosts.get(id)?.connection
      if (!entry || entry.kind !== 'remote' || this.reconnecting.has(id) || entry.available?.() === false) throw new Error('Watcher host is disconnected.')
      return entry
    }
    const heldProvider = (host: DesktopHostConnection, request: WatcherHostRead | WatcherHostControl) => this.held.size
      ? heldProviderOfWatcherRequest(request, this.held, readView(host.service).host, this.dormantProviderIds.get(host.hostId)) : undefined
    return {
      ...this.options.watcherEnabled === true && this.options.streamingPublishCost === true ? { roomThreads: (id: string, ids: readonly string[]) => {
        const entry = this.hosts.get(id)?.connection
        if (!entry || entry.kind !== 'remote') return undefined
        const connected = !this.reconnecting.has(id) && entry.available?.() !== false
        if (!entry.service.watcherRoomThreads) {
          // Made again only when the host pushed, its connection moved or the room asks for other threads (#925 step 5).
          const view = readView(entry.service), asked = ids.join('\n'), kept = this.watcherRoomInputs.get(id)
          if (kept?.pushed === view.host && kept.connected === connected && kept.asked === asked && kept.connection === entry) return kept.inputs
          const snapshot = this.visibleState(view, id, true).host
          const inputs = watcherRoomInputs(snapshot, ids, this.held, this.dormantProviderIds.get(id))
            .map(thread => ({ ...thread, connected: connected && thread.connected }))
          this.watcherRoomInputs.set(id, { pushed: view.host, connected, asked, connection: entry, inputs })
          return inputs
        }
        return entry.service.watcherRoomThreads(ids)
          .filter(thread => !this.held.size || !this.dormantProviderIds.get(id)?.has(thread.id))
          .map(thread => ({ ...thread, connected: connected && thread.connected }))
      } } : {},
      hosts: () => this.options.watcherEnabled !== true ? [] : [...this.hosts.values()].filter(item => item.connection.kind === 'remote').map(({ connection: host }) => {
        const reconnectingSince = this.reconnecting.get(host.hostId), ownsThread = this.ownsThreadFor(host.hostId)
        return {
          hostId: host.hostId, name: host.name, ...host.clientId !== undefined ? { clientId: host.clientId } : {},
          ...host.previousClientIds?.length ? { previousClientIds: host.previousClientIds } : {},
          ...ownsThread ? { ownsThread } : {},
          facts: host.service.supportsHostFacts === true && host.service.hostFacts !== undefined,
          origins: host.service.supportsProjectOrigins === true && host.service.projectOrigins !== undefined,
          setUp: host.service.supportsProjectSetup === true && host.service.setUpProject !== undefined,
          gitInit: host.service.supportsProjectGitInit === true, control: host.service.supportsWatcherControl === true, reads: host.service.supportsWatcherReads === true, standingWatch: host.service.supportsWatcherStandingWatch === true,
          workSettled: host.service.supportsWatcherWorkSettled === true, outcomes: host.service.supportsWatcherOutcomes === true,
          // The host keeps its own check queue, which a Watcher start marked as a check waits in (#1312).
          checks: host.service.supportsWatcherCheckQueue === true,
          swarms: host.service.supportsWorkerSwarms === true,
          // Watcher's stop_thread takes a check out of that queue (#1637).
          checkStop: host.service.supportsWatcherCheckStop === true,
          // A new Watcher takes over the requests an older one made there (#1735).
          newOwner: host.service.supportsWatcherNewOwner === true,
          muse: host.service.supportsWatcherMuse === true, cursor: host.service.supportsWatcherCursor === true, antigravity: host.service.supportsWatcherAntigravity === true,
          connected: reconnectingSince === undefined && host.available?.() !== false,
          ...reconnectingSince !== undefined ? { reconnecting: true, reconnectingSince } : {},
          // Read only when asked, and without a copy: Watcher lists hosts on every pass (#1023). The host's own stored default
          // is not the user's: Settings keeps that on this computer (ADR-0074). What the host limits is whether this computer
          // may answer there, and so give a thread a mode that acts without asking.
          get permissionCeiling() { return (readView(host.service) as HostClientShell).clientCapabilities?.mayAnswer === true ? 'full-access' as const : 'approval-required' as const },
        }
      }),
      snapshot: id => {
        allowed(); const entry = this.hosts.get(id)?.connection
        if (!entry || entry.kind !== 'remote') return undefined
        // Watcher reads this on every update (#925 step 5). It is made again only when the host pushed or its connection
        // moved, and its thread list is frozen, so Watcher can index it once for each push rather than walk it every time.
        // When only a subset of threads was replaced in place (`threadsReplacedSince`), patch only those positions, keep
        // `===` identity on unchanged threads, and propagate `noteThreadsReplaced` so `WatcherHosts` stays O(K).
        const view = readView(entry.service), pushed = view.host, connected = !this.reconnecting.has(id) && entry.available?.() !== false
        const supportsOwlets = entry.service.supportsOwlets === true
        const kept = this.watcherSnapshots.get(id)
        if (kept?.pushed === pushed && kept.pushedThreads === pushed.threads && kept.connected === connected && kept.supportsOwlets === supportsOwlets && kept.connection === entry) return kept.snapshot
        const snapshot = this.visibleState(view, id, true).host
        const sameWrapper = kept !== undefined && kept.connected === connected && kept.supportsOwlets === supportsOwlets && kept.connection === entry
        // Only treat zero-diff when `host` itself is identical (with unchanged `threads` ref) or explicitly linked by `threadsReplacedSince`
        // (protecting against unpatched callers that mutate a non-frozen or shallow-frozen array/row in place).
        const replaced = sameWrapper
          ? (snapshot === kept.visibleHost
            ? (snapshot.threads === kept.visibleThreads ? EMPTY_THREAD_REPLACEMENTS : undefined)
            : threadsReplacedSince(snapshot, kept.visibleHost)
              ?? (snapshot.threads === pushed.threads && kept.visibleThreads === kept.pushedThreads
                ? (pushed === kept.pushed
                  ? (pushed.threads === kept.pushedThreads ? EMPTY_THREAD_REPLACEMENTS : undefined)
                  : threadsReplacedSince(pushed, kept.pushed))
                : undefined))
          : undefined
        let threads: AgentThread[]
        let patched: number[] | undefined
        if (sameWrapper && replaced !== undefined && snapshot.threads.length === kept.snapshot.threads.length) {
          let nextThreads: AgentThread[] | undefined
          let valid = true
          const changed: number[] = []
          for (const index of replaced) {
            if (index < 0 || index >= snapshot.threads.length) { valid = false; break }
            const rawThread = snapshot.threads[index]!
            if (rawThread === kept.visibleThreads[index]) continue
            ;(nextThreads ??= kept.snapshot.threads.slice())[index] = wrapWatcherThread(rawThread, id, connected)
            changed.push(index)
          }
          if (valid) {
            threads = (nextThreads ? Object.freeze(nextThreads) : kept.snapshot.threads) as AgentThread[]
            patched = changed
          } else {
            threads = Object.freeze(snapshot.threads.map(thread => wrapWatcherThread(thread, id, connected))) as AgentThread[]
          }
        } else if (sameWrapper && Object.isFrozen(kept.visibleThreads) && kept.visibleThreads.length === kept.snapshot.threads.length && kept.visibleThreads.length > 0) {
          // Unpatched push (addition, removal, reorder, or legacy caller): preserve `===` identity only when the previous
          // raw list and raw thread were both frozen so in-place array/row mutations can never return stale or misaligned wrappers.
          let priorByRaw: Map<AgentThread, AgentThread> | undefined
          threads = Object.freeze(snapshot.threads.map((thread, index) => {
            if (Object.isFrozen(thread)) {
              if (kept.visibleThreads[index] === thread) return kept.snapshot.threads[index]!
              if (!priorByRaw) {
                priorByRaw = new Map()
                for (let at = 0; at < kept.visibleThreads.length; at++) {
                  const prevRaw = kept.visibleThreads[at]!
                  if (Object.isFrozen(prevRaw) && !priorByRaw.has(prevRaw)) priorByRaw.set(prevRaw, kept.snapshot.threads[at]!)
                }
              }
              const prior = priorByRaw.get(thread)
              if (prior) return prior
            }
            return wrapWatcherThread(thread, id, connected)
          })) as AgentThread[]
        } else {
          threads = Object.freeze(snapshot.threads.map(thread => wrapWatcherThread(thread, id, connected))) as AgentThread[]
        }
        const made: AgentHostSnapshot = { ...snapshot, hostId: id, connected: snapshot.connected && connected, threads }
        if (patched !== undefined && kept) noteThreadsReplaced(made, kept.snapshot, patched)
        this.watcherSnapshots.set(id, { pushed, pushedThreads: pushed.threads, visibleHost: snapshot, visibleThreads: snapshot.threads, connected, supportsOwlets, connection: entry, snapshot: made })
        return made
      },
      projection: (id, master) => connection(id).service.cachedWatcherProjection?.(master),
      read: async (id, request) => {
        const host = connection(id)
        if (!host.service.supportsWatcherReads) throw new Error('Watcher reads are unavailable.')
        const held = heldProvider(host, request)
        if (held) return heldWatcherRefusal(held)
        return host.service.watcherRead!(request, desktopWindowClient())
      },
      control: async (id, request) => {
        const host = connection(id)
        if (!host.service.supportsWatcherControl || !host.service.supportsWatcherReads) throw new Error('Watcher control is unavailable.')
        const held = heldProvider(host, request)
        if (held) return heldWatcherRefusal(held)
        return host.service.watcherControl!(request, desktopWindowClient(), () => {
          const late = heldProvider(connection(id), request)
          if (late) throw new Error(heldWatcherRefusal(late).message)
        })
      },
      subscribe: listener => { this.watcherListeners.add(listener); return () => this.watcherListeners.delete(listener) },
      answering: listener => { this.answerListeners.add(listener); return () => this.answerListeners.delete(listener) },
      machineFacts: async id => {
        const host = connection(id)
        return host.service.supportsHostFacts === true && host.service.hostFacts ? host.service.hostFacts() : undefined
      },
      projectOrigins: async id => {
        const host = connection(id)
        return host.service.supportsProjectOrigins === true && host.service.projectOrigins ? host.service.projectOrigins() : undefined
      },
      setUpProject: async (id, request) => {
        const host = connection(id)
        return host.service.supportsProjectSetup === true && host.service.setUpProject ? host.service.setUpProject(request) : undefined
      },
      // The window's own create-project, sent without moving the window's selection: Watcher chose no project to show.
      addProject: async (id, command) => {
        const host = connection(id)
        if (command.gitInit && host.service.supportsProjectGitInit !== true) throw new Error(`Update ${host.name} before Watcher sets up Git in a new project there. Nothing was added.`)
        let result: AgentState
        try { result = await host.service.command({ type: 'create-project', ...command }, desktopWindowClient()) }
        catch (error) {
          // A request that went and was never answered may have made the project there; one never sent made nothing.
          if (error instanceof HostRequestUnanswered && error.stage !== 'unsent') throw new ProjectAdditionUnconfirmed(error.message)
          throw error
        }
        if (result.error) throw result.error === PROVIDER_RESULT_UNCONFIRMED ? new ProjectAdditionUnconfirmed(result.error) : new Error(result.error)
        return result.host.projects
      },
      branchMoves: id => {
        const entry = this.hosts.get(id)?.connection
        if (!entry || entry.kind !== 'remote' || this.reconnecting.has(id) || entry.available?.() === false) return undefined
        const service = entry.service
        return { supportsBranchMoves: service.supportsBranchMoves === true && service.branchMove !== undefined,
          branchMove: request => service.branchMove ? service.branchMove(request) : Promise.reject(new Error('This host does not move branches.')) }
      },
      threadMoves: id => {
        const entry = this.hosts.get(id)?.connection
        if (!entry || entry.kind !== 'remote' || this.reconnecting.has(id) || entry.available?.() === false) return undefined
        const service = entry.service
        return { supportsThreadMove: service.supportsThreadMove === true && service.threadMove !== undefined,
          supportsThreadMoveSource: service.supportsThreadMoveSource === true && service.threadMove !== undefined,
          supportsThreadMoveKeep: service.supportsThreadMoveKeep === true && service.threadMove !== undefined,
          threadMove: request => service.threadMove ? service.threadMove(request) : Promise.reject(new Error('This host does not take moves.')) }
      },
    }
  }
  private watcherChanged(hostId?: string, force = true): void { for (const listener of [...this.watcherListeners]) { try { listener(hostId, force) } catch { /* A listener's failure is its own. */ } } }
  /**
   * Each paired host's snapshot as Watcher was last handed it, with the host's push and the connection it was made from:
   * the same snapshot while neither moved, and let go of with the host.
   */
  /** Each paired host's room inputs as Watcher's room was last handed them, with what they were made from. */
  private readonly watcherRoomInputs = new Map<string, { readonly pushed: AgentHostSnapshot; readonly connected: boolean; readonly asked: string; readonly connection: DesktopHostConnection; readonly inputs: WatcherRoomThreadInput[] }>()
  private readonly watcherSnapshots = new Map<string, { readonly pushed: AgentHostSnapshot; readonly pushedThreads: readonly AgentThread[]; readonly visibleHost: AgentHostSnapshot; readonly visibleThreads: readonly AgentThread[]; readonly connected: boolean; readonly supportsOwlets: boolean; readonly connection: DesktopHostConnection; readonly snapshot: AgentHostSnapshot }>()
  /** Last live `visibleState` projection per host so repeated reads reuse filtered state and propagate `noteThreadsReplaced`. */
  private readonly visibleStateCache = new Map<string, {
    readonly input: AgentState
    readonly inputHost: AgentHostSnapshot
    readonly inputThreads: readonly AgentThread[]
    readonly dormantSize: number
    readonly supportsOwlets: boolean
    readonly duplicateIds: ReadonlySet<string>
    readonly hiddenIndices: readonly number[]
    readonly hiddenIndexSet: ReadonlySet<number>
    readonly rawToFilteredIndex: readonly number[]
    readonly hiddenRowIds: ReadonlySet<string>
    readonly hasHiddenDormant: boolean
    readonly filteredState: AgentState
    readonly inputProjectsSnapshot: readonly AgentProject[] | undefined
    readonly visibleModels: AgentHostSnapshot['models']
    readonly visibleProjects: AgentHostSnapshot['projects']
    readonly visibleProviders: AgentHostSnapshot['providers']
    readonly output: AgentState
  }>()
  /** Cached Watcher/dormant owner IDs per remote host for `requestDraftWatcherOwnerIds()`, updated incrementally via `threadsReplacedSince`. */
  private readonly watcherOwnerIdsCache = new Map<string, {
    host: AgentHostSnapshot
    threads: readonly AgentThread[]
    readonly own: string | undefined
    readonly duplicateIds: ReadonlySet<string>
    readonly byThreadId: ReadonlyMap<string, readonly string[]>
    readonly ids: readonly string[]
  }>()
  /** Host snapshots delivered through `service.subscribe`, distinguishing live pushes from static mutable mocks. */
  private readonly pushedHosts = new WeakSet<AgentHostSnapshot>()
  /** Monotonic per-host push counter incremented on every `service.subscribe` broadcast so `observe-threads` never rolls back a newer publication. */
  private readonly hostPushSeq = new Map<string, number>()
  /** Last host snapshot scanned by `rememberDormantProviderThreads` per host so patched pushes inspect only replaced threads. */
  private readonly dormantScannedHost = new Map<string, {
    readonly host: AgentHostSnapshot
    readonly threads: readonly AgentThread[]
    readonly models: AgentHostSnapshot['models']
    readonly duplicateIds: ReadonlySet<string>
  }>()
  /** `run` numbers each connection a host was added with, so a rename, which replaces the connection object, keeps it. */
  private readonly hosts = new Map<string, { connection: DesktopHostConnection; off: (() => void)[]; run: number }>()
  /** Hosts owed a check of their clients that a new version of Sotto asked for, waiting for their update line to empty. */
  private readonly owedClientChecks = new Set<string>()
  private runs = 0
  private readonly listeners = new Set<(state: AgentState) => void>()
  private readonly changeListeners = new Set<() => void>()
  /** Told once of each host connection the router takes, new or in place of one it had, as it takes it. */
  private readonly connectedListeners = new Set<(connection: DesktopHostConnection) => void>()
  private readonly removedListeners = new Set<(hostId: string) => void>()
  private readonly browserListeners = new Set<(change: BrowserEvent) => void>()
  private readonly frameListeners = new Set<(frame: HostBrowserFrame) => void>()
  private readonly detailListeners = new Set<(detail: AgentThreadDetailUpdate) => void>()
  private readonly checkListeners = new Set<() => void>()
  private readonly looksInFlight = new Set<number>()
  private readonly runsElsewhereListeners = new Set<(hostId: string, machine: string, runs: readonly DetachedRunElsewhere[]) => void>()
  private readonly nextPromptListeners = new Set<(entry: NextPromptEntry) => void>()
  /** What each remote host's suggestions were told to the window as, by window key, so a connection that goes lets them go. */
  private readonly toldNextPrompts = new Map<string, Map<string, string>>()
  /** The window's reads of each remote host's own threads' delegations, and what Sotto last read there (#1310). */
  private readonly delegations = new RemoteDelegationReads({
    connection: hostId => { const connection = this.hosts.get(hostId)?.connection; return connection?.kind === 'remote' ? connection : undefined },
    connected: hostId => { const connection = this.hosts.get(hostId)?.connection; return connection !== undefined && !this.reconnecting.has(hostId) && connection.available?.() !== false },
    run: hostId => this.hosts.get(hostId)?.run,
  })
  /** The window's reads of each remote host's parent-to-parent coordination views (ADR-0216, Slice 3). */
  private readonly coordination = new RemoteCoordinationReads({
    connection: hostId => { const connection = this.hosts.get(hostId)?.connection; return connection?.kind === 'remote' ? connection : undefined },
    connected: hostId => { const connection = this.hosts.get(hostId)?.connection; return connection !== undefined && !this.reconnecting.has(hostId) && connection.available?.() !== false },
    run: hostId => this.hosts.get(hostId)?.run,
  })
  /**
   * Each remote thread's revisions as the window is given them. A host counts a thread's revisions in memory, so after
   * it restarts they start again from one, and a window that held the thread at a higher revision threw every newer
   * history away until the count caught up (#1098). A connection's first whole detail of a thread moves that
   * connection's revisions past the last one the window was given; within a connection they all move by that amount.
   * Only numbers are kept, so a host's old connections and their histories are not held here.
   */
  private readonly windowRevisions = new Map<string, { run: number; offset: number; last: number }>()
  private selectedHostId: string | undefined
  /**
   * Whether this computer's window has the focus. Its panes show their threads only while it does (ADR-0046), on a
   * remote host as on this one: each remote host is told with the threads it observes for the window (ADR-0092).
   */
  private windowFocused = true
  /**
   * The threads each of this computer's clients last observed on each host, by the host's own IDs and by client: the
   * window's, and the popup's (ADR-0181). A remote host is sent them all at once, again when the focus moves.
   */
  private readonly observedOn = new Map<string, Map<string, string[]>>()
  private selectedThreadId: string | null | undefined
  private selectedProjectId: string | null = null
  private notice: RouterNotice | undefined
  /** The visible notice, updated only when a snapshot actually reaches subscribers. */
  private publishedNotice: RouterNotice | undefined
  /** The state last handed to subscribers, for a question asked on every change rather than at a command. */
  private published: AgentState | undefined
  /** Counts completed `emit()` calls so selection commands know when a host push already published the switch. */
  private emits = 0
  /** Inputs `published` was built from, so `select-thread` and `observe-threads` can reuse it when nothing moved. */
  private publishedMeta: {
    readonly selectedHostId: string | undefined
    readonly selectedThreadId: string | null | undefined
    readonly selectedProjectId: string | null
    readonly selections: number
    readonly hosts: readonly {
      readonly hostId: string
      readonly connection: DesktopHostConnection
      readonly name: string
      readonly run: number
      readonly available: boolean
      readonly reconnecting: boolean
      readonly restartingForUpdate: boolean
      readonly raw: AgentState
    }[]
  } | undefined
  /** What that publication made of each host's state. Nothing in it is written into, so a later build may hand it on. */
  private readonly built = new Map<string, BuiltHost>()
  /**
   * The host of the last state handed to subscribers, kept though `published` is let go, and each host's part of its
   * thread list, in order: the next publication notes its list as made from this one's in place when it was (#925 step 6).
   */
  private windowList: { readonly host: AgentState['host']; readonly hosts: readonly { readonly hostId: string; readonly made: readonly AgentThread[] }[] } | undefined
  /** Hosts whose threads read Reconnecting: kept on the page after a drop or restart (ADR-0040, ADR-0053), mapped to when reconnecting began. */
  private readonly reconnecting = new Map<string, number>()
  /** Subset of `reconnecting` where the desktop asked the host to restart for an update (ADR-0040). */
  private readonly restartingForUpdate = new Set<string>()
  /** Provider identity is immutable for a thread; classify its gated details when its shell arrives. */
  private readonly dormantProviderIds = new Map<string, Map<string, DormantProviderThread>>()
  /** The providers held to Owl on this run, read once at start (ADR-0072). */
  private readonly held: HeldProviders
  /** Where Owlets are off here (ADR-0213), the owlets a paired Owl host keeps, by host and thread, so nothing here reaches one. */
  private readonly heldOwlets = new Set<string>()
  /** What Settles did to delegated threads elsewhere (#1316 part 3, #1726, Owl `cross-machine-work`). */
  private readonly cascadedSettles: CascadedSettles
  /** Per-host last observed settlement state (string IDs/stamps only — never copies thread arrays), updated O(1) via `threadsReplacedSince` (#1726). */
  private readonly observedSettles = new Map<string, {
    host: AgentState['host']
    threadsRef: readonly AgentThread[]
    projectsRef: readonly AgentProject[]
    /** Settled thread IDs -> their own `workspaceSettledAt` stamp. */
    settledById: Map<string, string>
    /** Thread IDs present on the last snapshot, so newly loaded already-settled threads are left to reconnect reconciliation. */
    knownIds: Set<string>
    /** Settled project IDs -> their `workspaceSettledAt` stamp. */
    projects: Map<string, string>
  }>()
  /** Parent keys currently being settled/restored by a window command or as a cascade target, ref-counted to prevent duplicate cascades. */
  private readonly activeCascades = new Map<string, number>()
  /** External settlement transitions observed while `activeCascades` held that key, replayed once the cascade releases it. */
  private readonly deferredTransitions = new Map<string, SettleTransition>()
  /** Per-parent serialization lanes for cross-machine settle/restore cascades so concurrent triggers never race. */
  private readonly cascadeLanes = new Map<string, Promise<void>>()
  /** Coalesces reconnect reconciliation across back-to-back host adds/reconnects. */
  private reconcileScheduled = false
  private disposed = false
  /** Counts the window's own selections, so a command that ends after one does not undo it. */
  private selections = 0
  /** Receipt reads share a host session (`run`) and owner state; no answer is replayed or held draft released. */
  private readonly answerRecovery = new Map<number, {
    checks: Map<string, { promise: Promise<void>; pending: boolean }>
    lane: Promise<void>
    window: number
    reads: number
  }>()
  /** The recovery pass published states ask for: whether one is running, the gap after it, and a request waiting on both. */
  private readonly draftPass: { running: boolean; gap: ReturnType<typeof setTimeout> | undefined; wanted: RequestDraftRecovery | undefined; disposed: boolean } =
    { running: false, gap: undefined, wanted: undefined, disposed: false }

  constructor(private readonly empty: () => AgentState, private readonly options: { bindRequestDraftDecision?: BindRequestDraftDecision; watcherEnabled?: boolean; owletsEnabled?: boolean;
    /** The providers held to Owl on this run; absent holds every one. */
    heldProviders?: HeldProviders; streamingPublishCost?: boolean
    /** Told the window's keys of threads a paired host deleted, so what this computer kept of them goes too (ADR-0140). */
    threadsDeleted?: (threadIds: readonly string[]) => void
    /** This desktop's Owl answer for attaching any file (ADR-0131), read once at start: with it off, no host is asked to keep a file. */
    attachAnyFile?: boolean
    /**
     * This desktop's thumbnail maker for pictures in threads (ADR-0170): a data URL in, the picture at tile size out, or
     * null when it cannot read it. Present only while `inline-media` is on; without it no picture is read.
     */
    mediaThumbnail?: (dataUrl: string, scale: number) => string | null | Promise<string | null>
    /** Where those thumbnails are kept: shared with the copies made for phones, so all of them keep to one budget in bytes. */
    mediaTiles?: KeptThumbnails
    /**
     * This desktop's Owl answer for Restart stopped threads (ADR-0144), read once at start: with it, the window offers
     * Babysit pull request on no host's threads, and refuses a press that reaches it anyway.
     */
    babysittingRetired?: boolean
    /**
     * This desktop's Owl answer for Work across machines, read once at start: with it, Stop, Settle and Restore of a thread
     * reach the threads it delegated to on other machines and say which they could not move, and a delegated thread's link
     * is keyed on whichever machine the thread that delegated runs (#1316 part 3).
     */
    crossMachineWork?: boolean
    /**
     * This computer's delegation's account of the user's Stop on one of its own threads (#1316 part 3): the delegated threads
     * on other machines its cancels did not see stop, once they have all answered. Asked once, right after the Stop went.
     */
    stopsLeft?: (threadId: string) => Promise<readonly StopLeft[]> | undefined
    /**
     * Where the window's Settle of a thread keeps which of its delegated threads elsewhere it settled, and which it could
     * not, for its Restore and a later Settle (#1316 part 3). Absent, they are kept in memory.
     */
    cascadedSettles?: CascadedSettles
    /**
     * Told each state built to answer a command as it is built (#306): the main window's broadcaster numbers it against
     * its broadcasts then, before the microtasks that pass until it is encoded. Read and kept by reference, never copied.
     */
    replyBuilt?: (state: AgentState) => void; now?: () => number } = {}) {
    this.held = heldProvidersOption(options)
    this.cascadedSettles = options.cascadedSettles ?? new CascadedSettles()
  }

  setUsageSavedHosts(hostIds: readonly string[]): void { this.usageSavedHostIds = [...new Set(hostIds)].slice(0, USAGE_HOSTS_MAX) }
  private usageHostIds(requested?: string[]): string[] {
    return [...new Set(requested ?? [...this.hosts.keys(), ...this.usageSavedHostIds])].slice(0, USAGE_HOSTS_MAX)
  }
  private usageStatus(hostId: string): { connection?: DesktopHostConnection; status?: 'offline' | 'unsupported' } {
    const connection = this.hosts.get(hostId)?.connection
    if (!connection || connection.available?.() === false) return { status: 'offline' }
    if (connection.service.supportsUsage !== true || !connection.service.usageRead || !connection.service.usageRefresh || !connection.service.usageClear) return { status: 'unsupported' }
    return { connection }
  }
  /** Four host reads at a time. One lost or older connection leaves every other host's answer intact. */
  private async usageFanout<T>(hostIds: string[], read: (hostId: string) => Promise<T>): Promise<T[]> {
    const results: T[] = new Array(hostIds.length)
    let next = 0
    await Promise.all(Array.from({ length: Math.min(4, hostIds.length) }, async () => {
      while (next < hostIds.length) { const index = next++; results[index] = await read(hostIds[index]!) }
    }))
    return results
  }
  private liveHostConnection(hostId: string, run: number | undefined): DesktopHostConnection | undefined {
    if (run === undefined) return undefined
    const entry = this.hosts.get(hostId)
    return entry?.run === run ? entry.connection : undefined
  }
  private async usageHostRead(hostId: string, read: (connection: DesktopHostConnection) => Promise<unknown>): Promise<UsageHostRead> {
    const { connection, status } = this.usageStatus(hostId)
    if (!connection) return { hostId, status: status!, quotas: [] }
    const run = this.hosts.get(hostId)?.run
    try {
      const answer = usageLocalHostReadSchema.parse(await usageDeadline(() => read(connection)))
      // A connection replaced during a read no longer speaks for this host's current session (renaming keeps the same run).
      const live = this.liveHostConnection(hostId, run)
      if (!live || live.available?.() === false) return { hostId, status: 'offline', quotas: [] }
      return { hostId, ...answer }
    } catch {
      const live = this.liveHostConnection(hostId, run)
      return { hostId, status: !live || live.available?.() === false ? 'offline' : 'error', quotas: [] }
    }
  }
  /**
   * The providers a Usage read may name on this run. A provider held to Owl has no usage here (ADR-0072), on this computer
   * or any other, so its rows are not read from a host that counts it.
   */
  private usageProviders(providerIds: readonly UsageProviderId[] | undefined): UsageProviderId[] | undefined {
    if (!usageProviderIdSchema.options.some(id => this.held.has(id))) return providerIds === undefined ? undefined : [...providerIds]
    return (providerIds ?? usageProviderIdSchema.options).filter(id => !this.held.has(id))
  }
  async usageRead(input: UsageQuery): Promise<UsageDashboardRead> {
    const { hostIds, providerIds, ...rest } = usageQuerySchema.parse(input)
    const allowed = this.usageProviders(providerIds)
    const query = { ...rest, ...(allowed ? { providerIds: allowed } : {}) }
    const hosts = await this.usageFanout(this.usageHostIds(hostIds), id => this.usageHostRead(id, connection => connection.service.usageRead!(query)))
    return usageDashboardReadSchema.parse({ hosts })
  }
  async usageRefresh(input: UsageRefreshQuery): Promise<UsageDashboardRead> {
    const { hostIds, providerIds: named, background } = usageRefreshQuerySchema.parse(input)
    const providerIds = this.usageProviders(named)
    const refresh = (service: Pick<HostService, 'usageRefresh'>) => background ? service.usageRefresh!(providerIds, true) : service.usageRefresh!(providerIds)
    const hosts = await this.usageFanout(this.usageHostIds(hostIds), id => this.usageHostRead(id, connection => refresh(connection.service)))
    return usageDashboardReadSchema.parse({ hosts })
  }
  async usageClear(input: UsageClearQuery, client: ClientIdentity = desktopWindowClient()): Promise<UsageClearResult[]> {
    const { hosts } = usageClearQuerySchema.parse(input)
    if (new Set(hosts.map(host => host.hostId)).size !== hosts.length) throw new Error(t`Choose each computer once before clearing usage.`)
    const revisions = new Map(hosts.map(host => [host.hostId, host.expectedRevision]))
    return this.usageFanout<UsageClearResult>(hosts.map(host => host.hostId), async hostId => {
      const { connection, status } = this.usageStatus(hostId)
      if (!connection) return { hostId, status: status! }
      const run = this.hosts.get(hostId)?.run
      try {
        const answer = usageLocalClearResultSchema.parse(await usageDeadline(() => connection.service.usageClear!({ expectedRevision: revisions.get(hostId)! }, client)))
        return { hostId, ...answer }
      } catch {
        const live = this.liveHostConnection(hostId, run)
        return { hostId, status: !live || live.available?.() === false ? 'offline' : 'error' }
      }
    })
  }

  /** Asks the host for the thread's kind as it is now. Reading its shell for that copied the whole state, and this runs for
   * every detail a streaming thread sends (#917); a host that cannot answer more cheaply is still read that way. */
  private watcherAvailable(connection: DesktopHostConnection, id: string | undefined): boolean {
    if (!id || id === '_') return true
    if (this.held.size && this.dormantProviderIds.get(connection.hostId)?.has(id)) return false
    if (this.options.watcherEnabled === true) return true
    const kind = connection.service.threadKind ? connection.service.threadKind(id) : connection.service.shell().host.threads.find(thread => thread.id === id)?.kind
    return kind !== 'watcher' && kind !== 'watcher-history'
  }
  /**
   * How this computer opens a page of a question the window shows (ADR-0085). The page must be one the host put on that
   * request: a file or loopback page on this computer opens as itself, and a remote host's opens at the address it is
   * served on. Null when the question or page is gone or the host offers no way to reach it. Without a request, the page
   * must be one of the thread's waiting prototype's (ADR-0108).
   */
  questionPageOpening(input: { threadId: string; requestId?: string | undefined; token: string }): QuestionPageOpening | null {
    const key = parseHostEntityKey(input.threadId)
    const connection = this.hosts.get(key?.hostId ?? this.selectedHostId ?? '')?.connection
    if (!connection) return null
    const threadId = key?.id ?? input.threadId
    const thread = connection.service.shell().host.threads.find(item => item.id === threadId)
    const pages = input.requestId === undefined ? thread?.prototypeReady?.pages : thread?.requests.find(request => request.id === input.requestId)?.pages
    const page = pages?.find(item => item.token === input.token)
    if (!page) return null
    if (connection.kind === 'local') {
      const target = connection.questionPage?.(page.token)
      if (!target) return null
      return target.kind === 'file' ? { kind: 'file', file: target.file, token: page.token, start: page.start } : { kind: 'url', url: `${target.origin}/${page.start}` }
    }
    const base = connection.pageAddress?.(page.token)
    return base ? { kind: 'url', url: base + page.start } : null
  }
  /**
   * A page this computer opened (ADR-0108). This computer's host hears it here; a remote host's page opened at the address
   * its own page route serves, which tells that host itself.
   */
  questionPageOpened(input: { threadId: string; token: string }): void {
    const key = parseHostEntityKey(input.threadId)
    const connection = this.hosts.get(key?.hostId ?? this.selectedHostId ?? '')?.connection
    if (connection?.kind === 'local') connection.questionPageOpened?.(input.token)
  }
  /** Saved owner classification stays available even when the public shell omits Watcher. */
  preservesWatcherThread(threadId: string): boolean | undefined {
    if (this.options.watcherEnabled === true) return false
    const key = parseHostEntityKey(threadId)
    if (!key) return false
    const connection = this.hosts.get(key.hostId)?.connection
    const thread = connection?.service.shell().host.threads.find(thread => thread.id === key.id)
    return thread ? thread.kind === 'watcher' || thread.kind === 'watcher-history' : undefined
  }
  preservesDormantThread(threadId: string): boolean | undefined {
    const key = parseHostEntityKey(threadId)
    if (!key) return false
    // Read in place: the answer store asks this for owners it has not classified yet, and a copy of the host's shell
    // for each was a whole-state copy per answered question (#1230).
    const connection = this.hosts.get(key.hostId)?.connection
    const thread = connection ? readView(connection.service).host.threads.find(thread => thread.id === key.id) : undefined
    return thread ? thread.providerId !== undefined && this.held.has(thread.providerId) || this.options.watcherEnabled !== true && (thread.kind === 'watcher' || thread.kind === 'watcher-history') : undefined
  }
  private rememberDormantProviderThreads(state: AgentState, hostId: string, updateCache = false): Map<string, DormantProviderThread> {
    const existing = this.dormantProviderIds.get(hostId) ?? new Map<string, DormantProviderThread>()
    if (!this.held.size) { this.dormantProviderIds.set(hostId, existing); return existing }
    const scanned = this.dormantScannedHost.get(hostId)
    if (scanned && scanned.host === state.host && scanned.threads === state.host.threads) {
      this.dormantProviderIds.set(hostId, existing)
      return existing
    }
    const replaced = scanned && scanned.models === state.host.models && state.host !== scanned.host
      ? threadsReplacedSince(state.host, scanned.host)
      : undefined
    if (replaced !== undefined && scanned && state.host.threads.length === scanned.threads.length) {
      let valid = true
      for (const index of replaced) {
        const before = scanned.threads[index], after = state.host.threads[index]
        if (!before || !after || before.id !== after.id || scanned.duplicateIds.has(before.id)) { valid = false; break }
      }
      if (valid) {
        for (const index of replaced) rememberDormantProviderThread(existing, state.host.threads[index]!, state.host, this.held)
        this.dormantProviderIds.set(hostId, existing)
        if (updateCache) this.dormantScannedHost.set(hostId, { host: state.host, threads: state.host.threads, models: state.host.models, duplicateIds: scanned.duplicateIds })
        return existing
      }
    }
    const hidden = rememberDormantProviderThreads(existing, state.host, this.held)
    this.dormantProviderIds.set(hostId, hidden)
    if (updateCache) {
      this.dormantScannedHost.set(hostId, { host: state.host, threads: state.host.threads, models: state.host.models, duplicateIds: collectDuplicateThreadIds(state.host.threads) })
    }
    return hidden
  }
  /** A host's default provider as the window is given it: one held to Owl gives way to the first that is not. */
  private visibleProvider(provider: ProviderId): ProviderId {
    return this.held.has(provider) ? providerIdSchema.options.find(item => !this.held.has(item)) ?? 'codex' : provider
  }
  /** A host's owlets left out where Owlets are off here, as stable keeps a held feature out of view (ADR-0072, ADR-0213). */
  private withoutHeldOwlets(state: AgentState, hostId: string): AgentState {
    // Only a host that lists `owlets` can hold one, so no other host's update is read for them.
    if (this.options.owletsEnabled === true || this.hosts.get(hostId)?.connection.service.supportsOwlets !== true) return state
    if (!state.host.threads.some(thread => thread.owlet !== undefined)) return state
    for (const thread of state.host.threads) if (thread.owlet !== undefined) this.heldOwlets.add(`${hostId} ${thread.id}`)
    return withoutOwlets(state)
  }
  private visibleState(state: AgentState, hostId: string, updateCache = false): AgentState {
    const supportsOwlets = this.hosts.get(hostId)?.connection.service.supportsOwlets === true
    const watcherOff = this.options.watcherEnabled !== true
    const owletsOff = this.options.owletsEnabled !== true && supportsOwlets
    const held = this.held
    if (!watcherOff && !owletsOff && !held.size) return state
    const cached = this.visibleStateCache.get(hostId)
    if (cached && cached.input === state && cached.inputHost === state.host && cached.inputThreads === state.host.threads
      && cached.supportsOwlets === supportsOwlets
      && cached.dormantSize === (this.dormantProviderIds.get(hostId)?.size ?? 0)) {
      return cached.output
    }
    const inputReplaced = cached
      ? (state.host === cached.inputHost
        ? (state.host.threads === cached.inputThreads ? EMPTY_THREAD_REPLACEMENTS : undefined)
        : threadsReplacedSince(state.host, cached.inputHost))
      : undefined
    const hidden = held.size ? this.rememberDormantProviderThreads(state, hostId, updateCache) : undefined
    const hiddenSize = hidden?.size ?? 0
    const isHiddenRow = (thread: AgentThread): boolean =>
      (watcherOff && !watcherThreadVisible(thread, false))
      || (owletsOff && thread.owlet !== undefined)
      || (hiddenSize > 0 && hidden!.has(thread.id))

    // Unified O(K) incremental visibility filter when `state.host` is explicitly patched from `cached.inputHost`,
    // `supportsOwlets` and `dormantSize` did not change, and no replaced position touches a duplicate ID or flips
    // hidden/visible status. Works both with 0 hidden threads and with persistent hidden owlets/dormant threads.
    let visible: AgentState | undefined
    let hiddenIndices: readonly number[] | undefined
    let hiddenIndexSet: ReadonlySet<number> | undefined
    let rawToFilteredIndex: readonly number[] | undefined
    let hiddenRowIds: ReadonlySet<string> | undefined
    let hasHiddenDormant = false
    let duplicateIds: ReadonlySet<string> | undefined
    let filteredReplaced: number[] | undefined

    if (cached && inputReplaced !== undefined
      && cached.supportsOwlets === supportsOwlets && cached.dormantSize === hiddenSize
      && state.host.threads.length === cached.inputThreads.length) {
      let canPatch = true
      if (cached.hiddenIndices.length > 0) {
        const projectsChanged = owletsOff && (
          state.host.projects !== cached.inputHost.projects
          || (state.host !== cached.inputHost && !Object.isFrozen(state.host.projects)
            && (!cached.inputProjectsSnapshot
              || state.host.projects.length !== cached.inputProjectsSnapshot.length
              || state.host.projects.some((project, at) => project !== cached.inputProjectsSnapshot![at])))
        )
        if (state.activeThreadId !== cached.input.activeThreadId
          || state.activeProjectId !== cached.input.activeProjectId
          || state.draftThreadId !== cached.input.draftThreadId
          || projectsChanged) {
          canPatch = false
        }
      }
      if (canPatch) {
        for (const index of inputReplaced) {
          const prevThread = cached.inputThreads[index], nextThread = state.host.threads[index]
          if (!prevThread || !nextThread || prevThread.id !== nextThread.id || cached.duplicateIds.has(prevThread.id)) { canPatch = false; break }
          if (owletsOff && cached.hiddenIndices.length > 0 && (prevThread.projectId !== nextThread.projectId || (prevThread.owlet !== undefined) !== (nextThread.owlet !== undefined))) { canPatch = false; break }
          if (hiddenSize > 0 && cached.hiddenIndices.length > 0 && watcherOff && watcherThreadVisible(prevThread, false) !== watcherThreadVisible(nextThread, false)) { canPatch = false; break }
          if (cached.hiddenIndexSet.has(index) !== isHiddenRow(nextThread)) { canPatch = false; break }
        }
      }
      if (canPatch) {
        hiddenIndices = cached.hiddenIndices
        hiddenIndexSet = cached.hiddenIndexSet
        rawToFilteredIndex = cached.rawToFilteredIndex
        hiddenRowIds = cached.hiddenRowIds
        hasHiddenDormant = cached.hasHiddenDormant
        duplicateIds = cached.duplicateIds
        if (hiddenIndices.length === 0) {
          visible = state
          filteredReplaced = [...inputReplaced]
        } else {
          let nextThreads: AgentThread[] | undefined
          const patched: number[] = []
          for (const index of inputReplaced) {
            const filteredPos = rawToFilteredIndex[index]!
            if (filteredPos < 0) continue
            const nextThread = state.host.threads[index]!
            if (cached.filteredState.host.threads[filteredPos] !== nextThread) {
              ;(nextThreads ??= cached.filteredState.host.threads.slice())[filteredPos] = nextThread
              patched.push(filteredPos)
            }
          }
          const filtered = cached.filteredState
          const hiddenDraft = state.draftThreadId !== null && filtered.draftThreadId === null
          const sameInputHost = state.host === cached.inputHost && state.host.threads === cached.inputThreads
          const nextVisibleHost: AgentHostSnapshot = sameInputHost && nextThreads === undefined
            ? filtered.host
            : {
                ...state.host,
                projects: owletsOff ? filtered.host.projects : state.host.projects,
                threads: nextThreads ?? filtered.host.threads,
              }
          const nextVisible: AgentState = {
            ...state,
            activeThreadId: filtered.activeThreadId,
            activeProjectId: filtered.activeProjectId,
            ...(hiddenDraft ? { ...HIDDEN_THREAD_COMPOSER_RESET, draftAttachments: [] } : {}),
            host: nextVisibleHost,
          }
          // Filter small auxiliary collections live (zero reads on `threads`) and preserve prior array identity via
          // `reuseSameElements` so retained drafts and in-place mutations stay exact without forcing full thread walks.
          const isHiddenId = (id: string): boolean => hiddenRowIds!.has(id) || (hasHiddenDormant && hiddenSize > 0 && hidden!.has(id))
          for (const key of THREAD_FILTERED_KEYS) {
            const current = state[key]
            if (current === undefined) continue
            if (current.length === 0) {
              const prevFiltered = filtered[key]
              ;(nextVisible as Record<string, unknown>)[key] = prevFiltered && prevFiltered.length === 0 ? prevFiltered : []
            } else {
              const nextFiltered = current.filter(item => !isHiddenId(item.threadId))
              ;(nextVisible as Record<string, unknown>)[key] = reuseSameElements(nextFiltered, filtered[key])
            }
          }
          visible = nextVisible
          filteredReplaced = patched
        }
      }
    }

    if (visible === undefined) {
      let watcherFiltered = state
      if (watcherOff) {
        let watcherHidden: Set<string> | undefined
        for (const thread of state.host.threads) {
          if (!watcherThreadVisible(thread, false)) (watcherHidden ??= new Set()).add(thread.id)
        }
        if (watcherHidden) watcherFiltered = withoutThreads(state, watcherHidden)
      }
      const watched = owletsOff ? this.withoutHeldOwlets(watcherFiltered, hostId) : watcherFiltered
      visible = hiddenSize > 0 ? withoutThreads(watched, new Set(hidden!.keys())) : watched
      hasHiddenDormant = hiddenSize > 0 && visible !== watched
      if (updateCache) {
        if (!watcherOff && !owletsOff && hiddenSize === 0) {
          hiddenIndices = EMPTY_HIDDEN_INDICES
          hiddenIndexSet = EMPTY_HIDDEN_INDEX_SET
          rawToFilteredIndex = EMPTY_FILTERED_INDEX_MAP
          hiddenRowIds = EMPTY_STRING_SET
          duplicateIds = this.dormantScannedHost.get(hostId)?.duplicateIds ?? EMPTY_STRING_SET
        } else {
          duplicateIds = collectDuplicateThreadIds(state.host.threads)
          if (visible.host.threads.length === state.host.threads.length) {
            hiddenIndices = EMPTY_HIDDEN_INDICES
            hiddenIndexSet = EMPTY_HIDDEN_INDEX_SET
            rawToFilteredIndex = EMPTY_FILTERED_INDEX_MAP
            hiddenRowIds = EMPTY_STRING_SET
          } else {
            const indices: number[] = []
            const rawToFiltered = new Array<number>(state.host.threads.length)
            const rowIds = new Set<string>()
            let keptAt = 0
            const keptThreads = visible.host.threads
            for (let index = 0; index < state.host.threads.length; index++) {
              const thread = state.host.threads[index]!
              if (keptAt < keptThreads.length && keptThreads[keptAt] === thread) {
                rawToFiltered[index] = keptAt++
              } else {
                rawToFiltered[index] = -1
                indices.push(index)
                rowIds.add(thread.id)
              }
            }
            hiddenIndices = indices
            hiddenIndexSet = new Set(indices)
            rawToFilteredIndex = rawToFiltered
            hiddenRowIds = rowIds
          }
        }
      }
    }

    const cacheOutput = (output: AgentState, dormantSize: number): void => {
      if (!updateCache) return
      const nextHiddenIndices = hiddenIndices ?? EMPTY_HIDDEN_INDICES
      this.visibleStateCache.set(hostId, {
        input: state, inputHost: state.host, inputThreads: state.host.threads, dormantSize, supportsOwlets,
        duplicateIds: duplicateIds ?? EMPTY_STRING_SET,
        hiddenIndices: nextHiddenIndices, hiddenIndexSet: hiddenIndexSet ?? EMPTY_HIDDEN_INDEX_SET,
        rawToFilteredIndex: rawToFilteredIndex ?? EMPTY_FILTERED_INDEX_MAP,
        hiddenRowIds: hiddenRowIds ?? EMPTY_STRING_SET, hasHiddenDormant,
        filteredState: visible!,
        inputProjectsSnapshot: owletsOff && nextHiddenIndices.length > 0 && !Object.isFrozen(state.host.projects) ? state.host.projects.slice() : undefined,
        visibleModels: visible!.host.models, visibleProjects: visible!.host.projects,
        visibleProviders: visible!.host.providers, output,
      })
    }

    if (!held.size) {
      if (cached && filteredReplaced !== undefined) {
        // When `visible` reused `state` or `cached.output.host` directly, no new patch hop is needed;
        // when `visible` built a new filtered host, link it to `cached.output.host` so downstream stays O(K).
        if (visible.host !== state.host && visible.host !== cached.output.host) noteThreadsReplaced(visible.host, cached.output.host, filteredReplaced)
      }
      cacheOutput(visible, 0)
      return visible
    }

    const heldModel = (id: string): boolean => { const provider = parsePublicProviderEntityId(id)?.provider; return provider !== undefined && held.has(provider) }
    // On an unchanged host, reuse cached catalog arrays directly; on a new host push, filter catalog arrays live
    // (never touching `threads`) and preserve the prior filtered array reference via `reuseSameElements` when identical
    // so `windowThreads()` stays O(K) without ever masking in-place mutations on shallow-frozen catalog items.
    const sameHost = cached !== undefined && state.host === cached.inputHost && state.host.threads === cached.inputThreads
    const reuseModels = sameHost && visible.host.models === cached.visibleModels
    const reuseProjects = sameHost && visible.host.projects === cached.visibleProjects
    const reuseProviders = sameHost && visible.host.providers === cached.visibleProviders
    let filteredCatalog: Pick<AgentHostSnapshot, 'models' | 'projects' | 'providers'>
    if (reuseModels && reuseProjects && reuseProviders) {
      filteredCatalog = { models: cached.output.host.models, projects: cached.output.host.projects, ...(cached.output.host.providers ? { providers: cached.output.host.providers } : {}) }
    } else {
      const fresh = catalogWithoutHeld(visible.host, held)
      filteredCatalog = {
        models: reuseModels ? cached.output.host.models : reuseSameElements(fresh.models, cached?.output.host.models),
        projects: reuseProjects ? cached.output.host.projects : reuseSameElements(fresh.projects, cached?.output.host.projects),
        ...(fresh.providers !== undefined ? { providers: reuseProviders ? cached.output.host.providers! : reuseSameElements(fresh.providers, cached?.output.host.providers) } : {}),
      }
    }
    // Reuse `cached.output.host` directly on same-host wrapper re-broadcasts (e.g. `watcher-progress`) so repeated
    // progress ticks neither allocate a wrapper host nor consume `threadsReplacedSince`'s 8-hop patch chain.
    const reuseOutputHost = sameHost && filteredReplaced !== undefined && filteredReplaced.length === 0 && reuseModels && reuseProjects && reuseProviders
    const nextHost: AgentHostSnapshot = reuseOutputHost ? cached.output.host : { ...visible.host, ...filteredCatalog }
    // Preserve the `threadsReplacedSince` patch chain across `visibleState`'s host wrapper so `projectClientAgentState`,
    // `windowThreads`, and `watcherHosts().snapshot` stay O(K) even when `this.held` is non-empty (e.g. retired `pi`).
    if (!reuseOutputHost && cached !== undefined && filteredReplaced !== undefined) {
      noteThreadsReplaced(nextHost, cached.output.host, filteredReplaced)
    }
    const output: AgentState = { ...visible, configuration: { ...visible.configuration, provider: this.visibleProvider(visible.configuration.provider),
      ...(visible.configuration.enabledProviders ? { enabledProviders: visible.configuration.enabledProviders.filter(provider => !held.has(provider)) } : {}),
      defaultModelId: heldModel(visible.configuration.defaultModelId) ? '' : visible.configuration.defaultModelId,
      newThreadModelId: heldModel(visible.configuration.newThreadModelId) ? '' : visible.configuration.newThreadModelId },
      host: nextHost,
      ...(visible.installedProviders ? { installedProviders: visible.installedProviders.filter(provider => !held.has(provider)) } : {}),
      ...(visible.clientUpdates ? { clientUpdates: visible.clientUpdates.filter(update => !held.has(update.id)) } : {}),
      ...(visible.clientUpdateRun?.line ? { clientUpdateRun: { ...visible.clientUpdateRun, line: visible.clientUpdateRun.line.filter(provider => !held.has(provider)) } } : {}) }
    cacheOutput(output, hiddenSize)
    return output
  }

  requiresManagementUpdate(hostId: string): boolean {
    const connection = this.hosts.get(hostId)?.connection
    if (connection?.kind !== 'remote') return false
    return readView(connection.service).legacyManagement === true
  }

  /**
   * Follows a connection's states and details. A publication this computer's coordinator set off is built from the shell
   * it broadcast rather than from another copy of the same state (#917). A remote host's push carries the histories it
   * has cached, so it is read afresh.
   */
  private watch(connection: DesktopHostConnection, run: number): (() => void)[] {
    // Keyed by this `add()`'s monotonic `run` so `rename()` (which swaps the connection wrapper) never severs live subscriptions,
    // while `remove()` + re-`add()` cleanly invalidates any late callback from a prior session.
    const current = (): DesktopHostConnection | undefined => this.liveHostConnection(connection.hostId, run)
    const signature = (state: AgentState, updateCache: boolean) => {
      if (this.held.size) this.rememberDormantProviderThreads(state, connection.hostId, updateCache)
      return JSON.stringify([state.stale === true, state.host.connected, connection.service.supportsWatcherControl, connection.service.supportsWatcherReads, connection.service.supportsWatcherStandingWatch])
    }
    const initial = connection.service.shell()
    let last = signature(initial, false)
    if (this.options.crossMachineWork === true) this.seedObservedSettles(connection.hostId, initial.host)
    const off = [connection.service.subscribe(state => {
      const listed = current()
      if (!listed) return
      // A test or legacy host that mutates `state` in place and re-broadcasts the exact same `AgentState` object
      // (or replaces `state.host.threads` on the same `state.host`) must invalidate per-host caches. Do NOT evict when
      // a live host (e.g. `SocketHostService.notifyState()` for `watcher-progress`) broadcasts a fresh outer `state`
      // wrapper around the unchanged `state.host` and `state.host.threads`.
      const prevVisible = this.visibleStateCache.get(connection.hostId)
      const sameStateRebroadcast = prevVisible?.input === state
      if (prevVisible && (sameStateRebroadcast || (prevVisible.inputHost === state.host && prevVisible.inputThreads !== state.host.threads))) {
        this.visibleStateCache.delete(connection.hostId)
      }
      const prevDormant = this.dormantScannedHost.get(connection.hostId)
      if (prevDormant && prevDormant.host === state.host && (sameStateRebroadcast || prevDormant.threads !== state.host.threads)) {
        this.dormantScannedHost.delete(connection.hostId)
      }
      const prevWatcher = this.watcherSnapshots.get(connection.hostId)
      if (prevWatcher && prevWatcher.pushed === state.host && (sameStateRebroadcast || prevWatcher.pushedThreads !== state.host.threads)) {
        this.watcherSnapshots.delete(connection.hostId)
      }
      const prevOwners = this.watcherOwnerIdsCache.get(connection.hostId)
      if (prevOwners && prevOwners.host === state.host && (sameStateRebroadcast || prevOwners.threads !== state.host.threads)) {
        this.watcherOwnerIdsCache.delete(connection.hostId)
      }
      this.pushedHosts.add(state.host)
      this.hostPushSeq.set(connection.hostId, (this.hostPushSeq.get(connection.hostId) ?? 0) + 1)
      this.emit(connection.kind === 'local' ? { hostId: connection.hostId, state } : undefined)
      if (this.options.crossMachineWork === true) this.observeHostSettleChanges(connection.hostId, state)
      const next = signature(state, true)
      if (connection.kind === 'remote' && next !== last) { last = next; this.watcherChanged(connection.hostId) }
      // Decided from the state the host just pushed, never a read of its own: this runs on every push while a check is owed.
      if (this.owedClientChecks.size && this.owedClientChecks.has(connection.hostId)) void this.checkHostClients(listed, state)
    })]
    if (connection.kind === 'remote' && connection.service.subscribeWatcher) off.push(connection.service.subscribeWatcher(() => {
      if (current()) this.watcherChanged(connection.hostId, false)
    }))
    if (connection.kind === 'remote' && connection.service.subscribeDelegationViews) off.push(connection.service.subscribeDelegationViews(change => {
      if (current()) this.delegations.heard(connection.hostId, change)
    }))
    if (connection.kind === 'remote' && connection.service.subscribeCoordinationViews) off.push(connection.service.subscribeCoordinationViews(change => {
      if (current()) this.coordination.heard(connection.hostId, change)
    }))
    // The detached runs a host found with marks none of its threads owns (#2749), for this computer's own threads to claim:
    // what it reports now and each report after, and none once this connection is gone.
    const subscribeRuns = connection.service.subscribeDetachedRunsElsewhere?.bind(connection.service)
    const readRuns = connection.service.detachedRunsElsewhere?.bind(connection.service)
    if (connection.kind === 'remote' && subscribeRuns && readRuns) {
      const report = (): void => { const listed = current(); if (listed) this.runsElsewhereChanged(connection.hostId, listed.name, readRuns()) }
      off.push(subscribeRuns(report))
      // What it reports already, as it joins: the router follows a connection before it lists it.
      const already = readRuns()
      if (already.length) this.runsElsewhereChanged(connection.hostId, connection.name, already)
      // And a look now: a turn may have ended here while this host was away, when no look could be asked for.
      if (connection.service.supportsDetachedRunsElsewhere === true) this.scheduleDetachedRunLook(connection.hostId, run)
    }
    if (connection.kind === 'remote' && connection.service.subscribeCheckQueue) off.push(connection.service.subscribeCheckQueue(() => {
      if (current()) this.checksChanged()
    }))
    if (connection.kind === 'remote' && connection.service.subscribeNextPrompts) off.push(connection.service.subscribeNextPrompts(entry => {
      if (current()) this.nextPromptChanged(connection.hostId, { ...entry, threadId: hostEntityKey(connection.hostId, entry.threadId) })
    }))
    // A host's browser (ADR-0198): its pages, tasks and grants by this window's keys, and pictures of the pages it watches.
    if (connection.kind === 'remote' && connection.subscribeBrowser) off.push(connection.subscribeBrowser(change => {
      if (!current()) return
      const scoped = mapHostReferences(change, id => hostEntityKey(connection.hostId, id))
      for (const listener of [...this.browserListeners]) { try { listener(scoped) } catch { /* A listener's failure is its own. */ } }
    }))
    if (connection.kind === 'remote' && connection.subscribeBrowserFrames) off.push(connection.subscribeBrowserFrames(frame => {
      if (!current()) return
      for (const listener of [...this.frameListeners]) { try { listener(frame) } catch { /* A listener's failure is its own. */ } }
    }))
    if (connection.subscribeDetail) off.push(connection.subscribeDetail(detail => {
      const listed = current()
      if (!listed || !this.watcherAvailable(listed, detail.threadId)) return
      const scoped = this.toWindowRevisions(listed, run, mapHostReferences(detail, id => hostEntityKey(connection.hostId, id)))
      if (scoped) for (const listener of [...this.detailListeners]) { try { listener(scoped) } catch { /* A listener's failure is its own. */ } }
    }))
    return off
  }
  private installHost(connection: DesktopHostConnection): void {
    const run = ++this.runs
    const off = this.watch(connection, run)
    this.hosts.set(connection.hostId, { connection, off, run })
  }
  add(connection: DesktopHostConnection): void {
    if (this.hosts.has(connection.hostId)) throw new Error(t`This host is already connected.`)
    this.installHost(connection)
    this.reconnecting.delete(connection.hostId)
    this.restartingForUpdate.delete(connection.hostId)
    this.watcherSnapshots.delete(connection.hostId)
    this.watcherRoomInputs.delete(connection.hostId)
    this.visibleStateCache.delete(connection.hostId)
    this.dormantScannedHost.delete(connection.hostId)
    this.watcherOwnerIdsCache.delete(connection.hostId)
    this.watcherChanged(connection.hostId)
    this.selectedHostId ??= connection.hostId
    this.emit()
    this.connected(connection)
    this.maybeScheduleReconcile(connection.available?.() !== false)
    if (connection.kind === 'remote') { this.delegations.taken(connection.hostId); this.coordination.taken(connection.hostId) }
    // The host pushed its check queue after the hello, before this connection was taken, so the queue it holds is told now.
    if (connection.kind === 'remote' && connection.service.checkQueue?.() !== undefined) this.checksChanged()
    // So are the next prompts it pushed (ADR-0173).
    if (connection.kind === 'remote') this.retellNextPrompts(connection)
  }
  /**
   * Hears each host connection as the router takes it, new or in place of one it had (a reconnect), so what a host must
   * be told on connecting, such as the desktop defaults (#1310), is told on every connection. Returns the way to stop.
   */
  subscribeConnected(listener: (connection: DesktopHostConnection) => void): () => void {
    this.connectedListeners.add(listener)
    return () => { this.connectedListeners.delete(listener) }
  }
  /** The remote hosts connected now, read in place. */
  *remoteConnections(): Iterable<DesktopHostConnection> {
    for (const { connection } of this.hosts.values()) if (connection.kind === 'remote') yield connection
  }
  private connected(connection: DesktopHostConnection): void {
    for (const listener of [...this.connectedListeners]) { try { listener(connection) } catch { /* A listener's failure is its own. */ } }
  }
  /**
   * The same host on a new connection, in place of the one it had: its threads, the selection and the panes showing them
   * stay where they are, as they would not through a remove and an add. Only a host with the same ID can take its place.
   */
  replace(connection: DesktopHostConnection): void {
    const entry = this.hosts.get(connection.hostId)
    if (!entry) { this.add(connection); return }
    entry.off.forEach(off => off())
    this.answerRecovery.delete(entry.run)
    this.installHost(connection)
    this.reconnecting.delete(connection.hostId)
    this.restartingForUpdate.delete(connection.hostId)
    this.watcherSnapshots.delete(connection.hostId)
    this.watcherRoomInputs.delete(connection.hostId)
    this.visibleStateCache.delete(connection.hostId)
    this.dormantScannedHost.delete(connection.hostId)
    this.watcherOwnerIdsCache.delete(connection.hostId)
    this.watcherChanged(connection.hostId)
    this.emit()
    this.connected(connection)
    this.maybeScheduleReconcile(connection.available?.() !== false)
    if (connection.kind === 'remote') { this.delegations.taken(connection.hostId); this.coordination.taken(connection.hostId) }
    // In place of the old connection's queue, the one this connection's hello brought, or none.
    if (connection.kind === 'remote') this.checksChanged()
    // And in place of its next prompts, the ones this connection holds: what only the old one held is let go.
    if (connection.kind === 'remote') this.retellNextPrompts(connection)
  }
  /** Marks a connected host's threads as reconnecting, or no longer: while it is set they read Reconnecting, not Disconnected. */
  setReconnecting(hostId: string, value: boolean, options?: { readonly restartingForUpdate?: boolean }): void {
    if (!this.hosts.has(hostId)) return
    const wasReconnecting = this.reconnecting.has(hostId)
    const nextRestartingForUpdate = value && options?.restartingForUpdate === true
    if (value === wasReconnecting && nextRestartingForUpdate === this.restartingForUpdate.has(hostId)) return
    if (value) {
      if (!wasReconnecting) this.reconnecting.set(hostId, (this.options.now ?? Date.now)())
      if (nextRestartingForUpdate) this.restartingForUpdate.add(hostId); else this.restartingForUpdate.delete(hostId)
    } else {
      this.reconnecting.delete(hostId)
      this.restartingForUpdate.delete(hostId)
    }
    this.watcherChanged(hostId)
    this.emit()
    if (value !== wasReconnecting) {
      if (value) { this.delegations.lostHost(hostId); this.coordination.lostHost(hostId) }
      else {
        this.delegations.taken(hostId); this.coordination.taken(hostId)
        this.maybeScheduleReconcile(true)
      }
    }
  }
  remove(hostId: string): void {
    const entry = this.hosts.get(hostId)
    // Its runs from elsewhere leave this computer's threads with it; while it is only away they stay as last reported.
    if (entry?.connection.kind === 'remote') this.runsElsewhereChanged(hostId, entry.connection.name, [])
    entry?.off.forEach(off => off())
    if (entry) this.answerRecovery.delete(entry.run)
    this.hosts.delete(hostId); this.watcherSnapshots.delete(hostId); this.watcherRoomInputs.delete(hostId)
    this.visibleStateCache.delete(hostId); this.dormantScannedHost.delete(hostId); this.watcherOwnerIdsCache.delete(hostId); this.hostPushSeq.delete(hostId)
    this.built.delete(hostId)
    this.observedSettles.delete(hostId)
    this.dormantProviderIds.delete(hostId)
    this.observedOn.delete(hostId)
    this.owedClientChecks.delete(hostId)
    this.reconnecting.delete(hostId)
    this.restartingForUpdate.delete(hostId)
    this.watcherChanged(hostId)
    if (this.selectedHostId === hostId) this.selectedHostId = this.hosts.keys().next().value
    if (this.selectedThreadId && parseHostEntityKey(this.selectedThreadId)?.hostId === hostId) this.selectedThreadId = null
    if (this.selectedProjectId && parseHostEntityKey(this.selectedProjectId)?.hostId === hostId) this.selectedProjectId = null
    this.emit()
    this.delegations.removed(hostId)
    this.coordination.removed(hostId)
    this.checksChanged()
    this.letGoNextPrompts(hostId)
    for (const listener of [...this.removedListeners]) { try { listener(hostId) } catch { /* A listener's failure is its own. */ } }
  }
  /** Hears a host the router lets go, by its ID, as on Disconnect or Forget, so what was kept for it can go too. Returns the way to stop. */
  subscribeRemoved(listener: (hostId: string) => void): () => void {
    this.removedListeners.add(listener)
    return () => { this.removedListeners.delete(listener) }
  }
  /**
   * Every connected host's own check queue as it last pushed it (#1312, fourth part), each thread by the window's key for
   * it. Read only when a queue changed or the window asks, never on the update path. A host that sends none, or whose
   * connection is closed, is left out: the window says nothing of a queue it cannot read now.
   */
  hostCheckQueues(): MachineChecks[] {
    const machines: MachineChecks[] = []
    for (const [hostId, { connection }] of this.hosts) {
      if (connection.kind !== 'remote') continue
      const checks = connection.service.checkQueue?.()
      if (checks === undefined) continue
      machines.push({ hostId, thisComputer: false, checks: checks.map((check): CheckQueueEntry => ({ ...check,
        ...check.thread !== undefined ? { thread: hostEntityKey(hostId, check.thread) } : {},
        ...check.by !== undefined ? { by: hostEntityKey(hostId, check.by) } : {} })) })
    }
    return machines
  }
  /**
   * Hears what each connected host reports of the detached runs it found with marks none of its threads owns (#2749), with
   * the name this computer gives that host; an empty list once the host is gone. Returns the way to stop.
   */
  subscribeDetachedRunsElsewhere(listener: (hostId: string, machine: string, runs: readonly DetachedRunElsewhere[]) => void): () => void {
    this.runsElsewhereListeners.add(listener)
    return () => { this.runsElsewhereListeners.delete(listener) }
  }
  private runsElsewhereChanged(hostId: string, machine: string, runs: readonly DetachedRunElsewhere[]): void {
    for (const listener of [...this.runsElsewhereListeners]) { try { listener(hostId, machine, runs) } catch { /* A listener's failure is its own. */ } }
  }
  private scheduleDetachedRunLook(hostId: string, run: number): void {
    // One ask in flight per host session (`run`): initial join and turn-end scans share it, and a replacement session starts fresh.
    if (this.looksInFlight.has(run)) return
    this.looksInFlight.add(run)
    void Promise.resolve().then(() => this.liveHostConnection(hostId, run)?.service.lookForDetachedRuns?.()).catch(() => undefined).finally(() => this.looksInFlight.delete(run))
  }
  /** Asks every connected host that reports runs from elsewhere to look again: a turn on this computer just ended (#2749). */
  lookForDetachedRunsElsewhere(): void {
    for (const { connection, run } of this.hosts.values()) {
      if (connection.kind !== 'remote' || connection.available?.() === false || connection.service.supportsDetachedRunsElsewhere !== true) continue
      this.scheduleDetachedRunLook(connection.hostId, run)
    }
  }
  /**
   * Stops a run a host reported, on that host, because the user pressed its Stop (#2749). Throws the words to show when it
   * did not stop, or when the host is not connected.
   */
  async stopDetachedRunElsewhere(hostId: string, runId: string, mark: RunMark): Promise<void> {
    const connection = this.hosts.get(hostId)?.connection
    if (!connection || connection.available?.() === false || !connection.service.stopDetachedRunElsewhere) {
      throw new Error(t`Sotto could not reach the computer that runs this detached run. It may still be running. Try Stop again once that computer is connected.`)
    }
    const why = await connection.service.stopDetachedRunElsewhere(runId, mark)
    if (why !== null) throw new Error(why)
  }
  /** Hears a connected host's check queue change, or a host with one leave. Returns the way to stop. */
  subscribeCheckQueues(listener: () => void): () => void {
    this.checkListeners.add(listener)
    return () => { this.checkListeners.delete(listener) }
  }
  private checksChanged(): void {
    for (const listener of [...this.checkListeners]) { try { listener() } catch { /* A listener's failure is its own. */ } }
  }
  /** The next prompts the connected remote hosts pushed (ADR-0173), by the window's keys for their threads. Read when the window asks. */
  hostNextPrompts(): NextPromptEntry[] {
    const entries: NextPromptEntry[] = []
    for (const [hostId, { connection }] of this.hosts) {
      if (connection.kind === 'remote') for (const entry of connection.service.nextPrompts?.() ?? []) entries.push({ ...entry, threadId: hostEntityKey(hostId, entry.threadId) })
    }
    return entries
  }
  /** Hears each next prompt a connected remote host pushes or lets go, by the window's key. Returns the way to stop. */
  subscribeNextPrompts(listener: (entry: NextPromptEntry) => void): () => void {
    this.nextPromptListeners.add(listener)
    return () => { this.nextPromptListeners.delete(listener) }
  }
  /** Tells every connected remote host whether this desktop wants next prompts now: the user's switch, as it changes. */
  setNextPromptsWanted(wanted: boolean): void {
    for (const { connection } of this.hosts.values()) if (connection.kind === 'remote') connection.service.setNextPromptsWanted?.(wanted)
  }
  private nextPromptChanged(hostId: string, entry: NextPromptEntry): void {
    const told = this.toldNextPrompts.get(hostId) ?? new Map<string, string>()
    if (entry.prompt === null) told.delete(entry.threadId); else told.set(entry.threadId, entry.afterUserMessageId)
    if (told.size) this.toldNextPrompts.set(hostId, told); else this.toldNextPrompts.delete(hostId)
    for (const listener of [...this.nextPromptListeners]) { try { listener(entry) } catch { /* A listener's failure is its own. */ } }
  }
  /** Tells the window what a host's connection holds now, and lets go of what an earlier connection told that this one does not. */
  private retellNextPrompts(connection: DesktopHostConnection): void {
    const now = new Map((connection.service.nextPrompts?.() ?? []).map(entry => [hostEntityKey(connection.hostId, entry.threadId), entry] as const))
    for (const [threadId, afterUserMessageId] of this.toldNextPrompts.get(connection.hostId) ?? []) if (!now.has(threadId)) this.nextPromptChanged(connection.hostId, { threadId, afterUserMessageId, prompt: null })
    for (const [threadId, entry] of now) this.nextPromptChanged(connection.hostId, { ...entry, threadId })
  }
  /** A host's connection went: what it suggested is let go, and a new connection pushes what it holds now. */
  private letGoNextPrompts(hostId: string): void {
    for (const [threadId, afterUserMessageId] of this.toldNextPrompts.get(hostId) ?? []) this.nextPromptChanged(hostId, { threadId, afterUserMessageId, prompt: null })
  }
  /**
   * Main reports the window's focus as it moves. Each remote host that keeps what is shown hears it with the threads the
   * window observes there, so a thread in a pane behind another app neither reads its finish nor sees its failure; this
   * computer's own host hears it from main directly.
   */
  setWindowFocused(focused: boolean): void {
    if (focused === this.windowFocused) return
    this.windowFocused = focused
    for (const { connection } of this.hosts.values()) {
      if (connection.kind !== 'remote' || connection.available?.() === false || connection.service.supportsFailureSeen !== true || !connection.observe) continue
      const ids = this.observedIds(connection.hostId)
      void (focused ? connection.observe(ids) : connection.observe(ids, false)).catch(() => undefined)
    }
  }
  /**
   * Whether the window shows a thread now (ADR-0046): it has the focus and one of its panes, or the Tools panel's pinned
   * thread, is that thread. `threadId` is the window's ID for it, as published. Desktop notifications ask this so a
   * thread the user is looking at never notifies (ADR-0117).
   */
  windowShows(threadId: string): boolean {
    if (!this.windowFocused) return false
    const key = parseHostEntityKey(threadId)
    const hostId = key?.hostId ?? this.selectedHostId
    return hostId !== undefined && (this.observedOn.get(hostId)?.get(DESKTOP_WINDOW_CLIENT_ID)?.includes(key?.id ?? threadId) ?? false)
  }
  /** Every client's observed threads on one host, each once. */
  private observedIds(hostId: string): string[] {
    const clients = this.observedOn.get(hostId)
    return clients === undefined ? [] : [...new Set([...clients.values()].flat())]
  }
  select(hostId: string): void {
    if (!this.hosts.has(hostId)) throw new Error(t`Connect this host before selecting it.`)
    this.selectedHostId = hostId; this.selectedThreadId = null; this.selectedProjectId = null; this.selections++; this.emit()
  }
  /** A saved host was renamed: its threads and badges take the new name at once. */
  rename(hostId: string, name: string): void {
    const entry = this.hosts.get(hostId)
    if (!entry) return
    entry.connection = { ...entry.connection, name }
    // Its runs from elsewhere are named for it, so they take the new name (#2749).
    const runs = entry.connection.service.detachedRunsElsewhere?.()
    if (entry.connection.kind === 'remote' && runs?.length) this.runsElsewhereChanged(hostId, name, runs)
    this.emit()
  }
  subscribe(listener: (state: AgentState) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  /** Told of every change without a state built for it, for a listener that reads what it needs when it needs it (#917). */
  subscribeChanges(listener: () => void): () => void { this.changeListeners.add(listener); return () => this.changeListeners.delete(listener) }
  subscribeThreadDetail(listener: (detail: AgentThreadDetailUpdate) => void): () => void { this.detailListeners.add(listener); return () => this.detailListeners.delete(listener) }
  get(): AgentState { return this.shell() }
  /** An answer's delivery notice goes once the host has the exact acceptance it was waiting for. */
  private settleAnswerNotice(): void {
    const answer = this.notice?.answer
    if (!answer) return
    const proof = this.hosts.get(answer.hostId)?.connection.service.requestAnswerRecovery?.(answer.target.threadId, answer.target.providerId)
    if (proof?.completed.some(item => item.decisionId === answer.decisionId && item.requestId === answer.target.requestId
      && item.questionsDigest === answer.target.questionsDigest)) this.notice = undefined
  }
  /** Every host's shell read afresh and copied, for a caller that must see the state as it is now and may change it. */
  shell(): AgentState { return this.build(connection => connection.service.shell()) }
  /** Current state for a read-only caller, using the same live views as a command reply. */
  view(): AgentState { return this.reply() }
  /**
   * A command's answer: every host's state as it is now, the command's own effect included, read in place as a publication
   * is rather than copied (#1760). It may share records with the last publication, and is read, never written into below
   * its top level. A publication may still be waiting behind the coordinator's publish window when a command answers, so
   * the answer is built afresh rather than taken from `lastPublished()`, which could miss the command's effect (#306).
   */
  private reply(answers?: ReadonlyMap<string, AgentState>): AgentState { return this.numbered(this.commandShell(answers)) }
  /** Reuses `published` when every host's current view, selection and notice match what was published; otherwise builds afresh from those same host states. */
  private publishedOrReply(answers?: ReadonlyMap<string, AgentState>): AgentState {
    return this.canReusePublished(answers) ? this.numbered({ ...this.published! }) : this.reply(answers)
  }
  /** True when `this.published` already reflects every host's live view, the current selection and the current notice. */
  private canReusePublished(answers?: ReadonlyMap<string, AgentState>): boolean {
    const meta = this.publishedMeta
    if (!this.published || !meta || this.publishedNotice !== this.notice || this.notice?.answer !== undefined) return false
    if (meta.selectedHostId !== this.selectedHostId || meta.selectedThreadId !== this.selectedThreadId
      || meta.selectedProjectId !== this.selectedProjectId || meta.selections !== this.selections) return false
    if (meta.hosts.length !== this.hosts.size) return false
    let index = 0
    for (const [hostId, entry] of this.hosts) {
      const prev = meta.hosts[index++]!
      if (prev.hostId !== hostId || prev.connection !== entry.connection || prev.name !== entry.connection.name
        || prev.run !== entry.run || prev.available !== (entry.connection.available?.() !== false)
        || prev.reconnecting !== this.reconnecting.has(hostId)
        || prev.restartingForUpdate !== this.restartingForUpdate.has(hostId)) return false
      const current = answers?.get(hostId) ?? commandView(entry.connection.service)
      if (!sameHostState(current, prev.raw)) return false
    }
    return true
  }
  /** One thread's projected project ID on its own host, read without building every host's shell. */
  private selectedProjectOf(connection: DesktopHostConnection, selectedThreadId: string | null): string | null {
    if (selectedThreadId === null) return null
    const state = commandView(connection.service)
    const own = state.hostId ?? state.host.hostId
    const thread = state.host.threads.find(item => clientThreadId(own, item.id, item.hostId) === selectedThreadId)
    if (!thread || !watcherThreadVisible(thread, this.options.watcherEnabled === true)
      || (this.options.owletsEnabled !== true && connection.service.supportsOwlets === true && thread.owlet !== undefined)
      || (this.held.size > 0 && this.rememberDormantProviderThreads(state, connection.hostId).has(thread.id))) return null
    const scope = thread.hostId ?? own
    return scope ? hostEntityKey(scope, thread.projectId) : thread.projectId
  }
  /** The state a command's answer is made from, not yet numbered: an answer that remakes its `host` numbers what it sends. */
  private commandShell(answers?: ReadonlyMap<string, AgentState>): AgentState {
    return this.build(connection => answers?.get(connection.hostId) ?? commandView(connection.service))
  }
  /**
   * Publishes every host's state as it is now and answers a command with that publication. It is built from each host's
   * live state in this same turn, so it holds the command's own effect, and the answer costs no second build (#1760).
   * Its top level is the caller's, as `reply()`'s is. With no one listening nothing is published, and the answer is built
   * on its own.
   */
  private emitted(): AgentState {
    this.emit()
    return this.published ? this.numbered({ ...this.published }) : this.reply()
  }
  /** `state`, which answers a command, told to whoever numbers replies as it is built (#306). */
  private numbered(state: AgentState): AgentState { this.options.replyBuilt?.(state); return state }
  /**
   * One host's threads as the router last published them. The host-update and start-at-boot questions ask this on every
   * change; reading every host's shell afresh for it copied the whole state twice per waiting host per update. Before
   * anything is published it reads afresh.
   */
  publishedThreads(hostId: string): readonly AgentThread[] {
    // What the last publication made of the host's threads is that host's part of its list, in its order (#925).
    const built = this.published ? this.built.get(hostId) : undefined
    if (built) return built.threads.made
    return this.lastPublished().host.threads.filter(thread => thread.hostId === hostId)
  }
  /**
   * Whether a host's client update line is running, as the router last published it: a client waits in it or is
   * updating. A host update asks this on every change, and holds its restart until the line is empty (ADR-0077 decision 2).
   * A host that is not connected has no line running: what it last said is stale, and the window reads it so too.
   */
  clientLineRunning(hostId: string): boolean {
    const entry = this.lastPublished().host.clientHosts?.find(item => item.hostId === hostId)
    if (!entry?.connected) return false
    return entry?.clientUpdateRun !== undefined || entry?.clientUpdates?.some(update => update.state === 'queued' || update.state === 'updating') === true
  }
  /**
   * Asks each connected host that offers client updates to check its clients afresh, when Sotto finds a new version of
   * itself, so Update all lists their updates beside it rather than after the restart (ADR-0077). This computer's own
   * check is the coordinator's, not this. Nothing waits for the answers: what each host finds arrives with its next
   * shell, and a client found behind then joins a press already under way.
   */
  async checkHostClientsAfresh(): Promise<void> {
    await Promise.all([...this.hosts.values()].map(({ connection }) => {
      if (connection.kind !== 'remote') return undefined
      this.owedClientChecks.add(connection.hostId)
      // A host that has yet to send a shell has nothing to read; it is not asked.
      let view: AgentState | undefined
      try { view = connection.available?.() === false ? undefined : readView(connection.service) } catch { view = undefined }
      return this.checkHostClients(connection, view)
    }))
  }
  /**
   * Sends one host the check it is owed, or keeps owing it. A host whose update line is running is asked once the line
   * is empty, when its shell says so. A host that keeps what an update already run said is asked whatever its readings
   * hold; an older one, whose check would set those aside while a press may still be reading them, is left to its own
   * checks while it holds any. A host that is out of reach, cannot update its clients, would check a provider this build
   * holds, refuses, or does not answer is not asked again.
   */
  private async checkHostClients(connection: DesktopHostConnection, view?: AgentState): Promise<void> {
    const command = { type: 'check-client-updates' } as const
    const hostId = connection.hostId
    if (!view || connection.available?.() === false || connection.offersClientUpdates?.() !== true || view.legacyManagement === true) { this.owedClientChecks.delete(hostId); return }
    if (view.clientUpdateRun !== undefined || view.clientUpdates?.some(update => update.state === 'queued' || update.state === 'updating')) return
    this.owedClientChecks.delete(hostId)
    if (connection.keepsClientOutcomes?.() !== true && view.clientUpdates?.some(update => update.state !== 'idle')) return
    if (this.held.size && heldProviderRefusedBy(command, this.held, view.host)) return
    await connection.service.command(command, desktopWindowClient()).catch(() => undefined)
  }
  /** What the router last published, read in place; afresh before anything is published. */
  private lastPublished(): AgentState { return this.published ?? this.shell() }
  /**
   * Builds the window's state from each host's, reusing what the last publication made for a host wherever that host's
   * state holds the same values (#1335). Only a publication is kept for the next build to reuse: `shell()` reads copies,
   * which no later read shares objects with, so it reuses what the last publication made and keeps nothing of its own.
   */
  private build(read: (connection: DesktopHostConnection) => AgentState, publish = false): AgentState {
    this.settleAnswerNotice()
    const multiple = this.hosts.size > 1
    // With Work across machines on, a delegated thread's link to the thread that delegated to it is keyed on whichever
    // machine that thread runs (#1316 part 3): a host's thread that this computer's own thread delegated to names it by
    // this computer's own ID, under the client ID that host knows this computer by. Stable keys every link by its own host.
    const across = this.options.crossMachineWork === true
    let desktopHostId: string | undefined
    if (across) for (const { connection } of this.hosts.values()) if (connection.kind === 'local') desktopHostId = connection.hostId
    const entries = [...this.hosts.values()].map(({ connection, run }) => {
      const raw = read(connection)
      const original = this.visibleState(raw, connection.hostId, publish)
      const last = this.built.get(connection.hostId)
      const ownsThread = across ? this.ownsThreadFor(connection.hostId) : undefined
      const projection = projectClientAgentState(original, last?.projection, across ? {
        desktopHostId, clientId: connection.clientId,
        ...(connection.previousClientIds?.length ? { previousClientIds: connection.previousClientIds } : {}),
        ...(ownsThread ? { ownsThread, ownsThreadRevision: this.remoteDelegationOwnership?.ownedThreadsRevision() } : {}),
      } : undefined)
      const threads = this.windowThreads(connection, original, projection.output, multiple, last)
      if (publish) this.built.set(connection.hostId, { projection, threads })
      return { connection, run, raw, original, state: projection.output, threads: threads.made, remade: threads.remade, before: last?.threads.made }
    })
    const selected = entries.find(item => item.connection.hostId === this.selectedHostId)
    const local = entries.find(item => item.connection.kind === 'local')
    const named = selected ? this.withNewThreadDefaults(this.named(selected.connection, selected.state), selected === local ? undefined : local?.state) : this.empty()
    // The corner card and Settings > Providers are this computer's own clients. A remote host's client updates reach the
    // window only through its `clientHosts` entry, for its tiles in Settings > Hosts & phones (#480). This computer's are on its own
    // entry too, so Update all lists them whichever host is selected (ADR-0077).
    const base = selected?.connection.kind === 'remote' ? withoutClientUpdates(named) : named
    const threads = entries.flatMap(entry => entry.threads)
    const state: AgentState = {
      ...base, clientScoped: true,
      connections: entries.map(({ connection }) => ({ hostId: connection.hostId, name: connection.name, kind: connection.kind, connected: connection.available?.() !== false, ...connection.kind === 'remote' && connection.browser ? { browser: this.hosts.get(connection.hostId)?.run ?? 1 } : {}, ...connection.kind === 'remote' && connection.service.supportsPluginMeshyModels === true ? { models3d: true } : {}, ...connection.service.supportsOwlets === true ? { owlets: true } : {}, ...connection.kind === 'remote' && connection.service.supportsAntigravitySwarmBoard === true ? { swarmBoard: true } : {} })),
      host: { ...base.host, connected: threads.some(thread => thread.clientConnected) || entries.some(item => item.state.host.connected),
        projects: entries.flatMap(item => item.state.host.projects), threads,
        // The selected host's catalog is the same array as `host.models`, which structured clone sends once:
        // a copy here would put every model on the wire twice with each publish.
        clientHosts: entries.map(({ connection, original, state }) => {
          const available = connection.available?.() !== false
          return { hostId: connection.hostId,
            connected: available && original.host.connected,
            ...(!available && this.reconnecting.has(connection.hostId) ? { reconnecting: true as const } : {}),
            models: state.host.models, capabilities: original.host.capabilities,
            ...(original.host.providers ? { providers: this.namedProviders(connection, original.host.providers) } : {}),
            ...((connection.kind === 'local' || connection.offersClientUpdates?.()) && original.clientUpdates ? { clientUpdates: original.clientUpdates } : {}),
            ...((connection.kind === 'local' || connection.offersClientUpdates?.()) && original.clientUpdateRun ? { clientUpdateRun: original.clientUpdateRun } : {}),
            ...(this.options.babysittingRetired !== true && connection.offersBabysitting?.() ? { pullRequestBabysit: true as const } : {}),
            // Delete thread… is on only for a host that deletes its threads (ADR-0140 decision 7).
            ...(connection.service.supportsThreadDelete === true ? { threadDelete: true as const } : {}),
            projectsDirectory: original.configuration.projectsDirectory,
            // This computer may always answer its own host; a remote one says so in the shell it sends this client.
            mayAnswer: connection.kind === 'local' || (original as HostClientShell).clientCapabilities?.mayAnswer === true,
            // Settings > Providers is this computer's own page, whichever host is selected for new work.
            ...(connection.kind === 'local' ? { enabledProviders: enabledThreadProviders(original.configuration), checkClientUpdates: original.configuration.checkClientUpdates,
              museDisableSandbox: original.configuration.museDisableSandbox, claudeUltracodeEffort: original.configuration.claudeUltracodeEffort,
              agentModelId: modelInForce(original.host.models, defaultThreadModelId(original.configuration, original.host.models, original.reasoningAccounts)) } : {}),
          }
        }),
      },
      threadDrafts: entries.flatMap(item => item.state.threadDrafts ?? []),
      threadDraftPersistence: entries.flatMap(item => item.state.threadDraftPersistence ?? []),
      obsoleteDrafts: entries.flatMap(item => item.state.obsoleteDrafts ?? []).slice(-MAX_DELIVERED_DRAFTS),
      deliveredDrafts: entries.flatMap(item => item.state.deliveredDrafts ?? []).slice(-MAX_DELIVERED_DRAFTS),
      deliveries: entries.flatMap(item => item.state.deliveries ?? []), followups: entries.flatMap(item => item.state.followups ?? []),
      busyThreadIds: entries.flatMap(item => item.state.busyThreadIds ?? []),
      ...(entries.some(item => item.state.unconfirmedSettings?.length) ? { unconfirmedSettings: entries.flatMap(item => item.state.unconfirmedSettings ?? []) } : {}),
      ...(entries.some(item => item.state.nextTurnSettings?.length) ? { nextTurnSettings: entries.flatMap(item => item.state.nextTurnSettings ?? []) } : {}),
      // Every host's own, so this computer's routed threads keep their pick while another machine is the one selected (ADR-0207).
      ...(entries.some(item => item.state.routerPicks?.length) ? { routerPicks: entries.flatMap(item => item.state.routerPicks ?? []).slice(-ROUTER_PICKS_SHOWN_MAX) } : {}),
      activeThreadId: this.selectedThreadId === undefined ? base.activeThreadId : this.selectedThreadId,
      activeProjectId: this.selectedProjectId ?? base.activeProjectId,
      ...(this.notice ? { error: this.notice.message } : {}),
    }
    if (publish) {
      this.noteWindowThreads(state.host, entries)
      this.publishedMeta = {
        selectedHostId: this.selectedHostId,
        selectedThreadId: this.selectedThreadId,
        selectedProjectId: this.selectedProjectId,
        selections: this.selections,
        hosts: entries.map(({ connection, run, raw }) => ({
          hostId: connection.hostId,
          connection,
          name: connection.name,
          run,
          available: connection.available?.() !== false,
          reconnecting: this.reconnecting.has(connection.hostId),
          restartingForUpdate: this.restartingForUpdate.has(connection.hostId),
          raw,
        })),
      }
    }
    return state
  }
  /**
   * Notes a publication's thread list as made in place from the last publication's (#925 step 6), so the window's
   * broadcast reads only the records made again. That holds when the same hosts stand in the same order with as many
   * threads each, and each host's part is the last one's or was made from it in place: the positions are each host's
   * remade positions, moved on by the threads of the hosts before it. A host added, removed or moved, a list of another
   * length, or a host read whole notes nothing, and the broadcast reads the list whole.
   */
  private noteWindowThreads(host: AgentState['host'], entries: readonly { connection: DesktopHostConnection; threads: readonly AgentThread[]; remade: readonly number[] | undefined; before: readonly AgentThread[] | undefined }[]): void {
    const last = this.windowList
    this.windowList = { host, hosts: entries.map(entry => ({ hostId: entry.connection.hostId, made: entry.threads })) }
    if (!last || last.hosts.length !== entries.length) return
    const at: number[] = []
    let offset = 0
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!, prior = last.hosts[index]!
      if (entry.connection.hostId !== prior.hostId || entry.threads.length !== prior.made.length) return
      if (entry.threads !== prior.made) {
        if (entry.remade === undefined || entry.before !== prior.made) return
        for (const position of entry.remade) at.push(offset + position)
      }
      offset += entry.threads.length
    }
    noteThreadsReplaced(host, last.host, at)
  }
  /**
   * One host's threads as the window is given them: each with its host's ID, name and kind, and whether the window shows
   * it connected. A thread whose projected record and every one of those is as the last publication had them is that
   * publication's record; any other is made afresh.
   */
  private windowThreads(connection: DesktopHostConnection, original: AgentState, state: AgentState, multiple: boolean, last: BuiltHost | undefined): BuiltThreads {
    const hostLabel = multiple ? connection.name : undefined, remoteHost = connection.kind === 'remote'
    const reconnecting = connection.available?.() === false && this.reconnecting.has(connection.hostId)
    const restartingForUpdate = reconnecting && this.restartingForUpdate.has(connection.hostId)
    const before = last?.threads
    const reusable = before !== undefined && before.hostLabel === hostLabel && before.remoteHost === remoteHost && before.reconnecting === reconnecting && before.restartingForUpdate === restartingForUpdate
    const available = connection.available?.() !== false, hostConnected = original.host.connected, providers = original.host.providers
    const built = { hostLabel, remoteHost, reconnecting, restartingForUpdate, fromHost: state.host, available, hostConnected, providers }
    // A host whose window connected marks read the same, and whose projected list is the last one's or was made from it
    // in place, makes again only the threads replaced (#925).
    const replaced = reusable && before.fromHost && before.available === available && before.hostConnected === hostConnected && before.providers === providers
      ? state.host.threads === before.from ? new Set<number>() : threadsReplacedSince(state.host, before.fromHost) : undefined
    if (replaced && before) {
      let made: AgentThread[] | undefined
      const remade: number[] = []
      for (const index of replaced) {
        const thread = state.host.threads[index]!
        const clientConnected = windowConnected(connection, original.host, original.host.threads[index]!)
        const prior = before.made[index]!
        const record = before.from[index] === thread && prior.clientConnected === clientConnected ? prior
          : { ...thread, hostId: connection.hostId, hostLabel, remoteHost, clientConnected, ...(reconnecting ? { clientReconnecting: true } : {}), ...(restartingForUpdate ? { clientRestartingForUpdate: true } : {}) }
        if (record !== prior) { (made ??= before.made.slice())[index] = record; remade.push(index) }
      }
      return { from: state.host.threads, made: made ?? before.made, remade, ...built }
    }
    // Where each projected record was in that publication, asked only once a thread has moved.
    let positions: Map<AgentThread, number> | undefined
    const made = state.host.threads.map((thread, index): AgentThread => {
      const clientConnected = windowConnected(connection, original.host, original.host.threads[index]!)
      const at = !reusable ? -1 : before.from[index] === thread ? index : (positions ??= new Map(before.from.map((item, position) => [item, position]))).get(thread) ?? -1
      const prior = reusable && at >= 0 ? before.made[at] : undefined
      if (prior && prior.clientConnected === clientConnected) return prior
      return { ...thread, hostId: connection.hostId, hostLabel, remoteHost, clientConnected, ...(reconnecting ? { clientReconnecting: true } : {}), ...(restartingForUpdate ? { clientRestartingForUpdate: true } : {}) }
    })
    return { from: state.host.threads, made, ...built }
  }
  private target(id?: string): { connection: DesktopHostConnection; id: string | undefined } {
    const key = id ? parseHostEntityKey(id) : null
    const hostId = key?.hostId ?? this.selectedHostId
    const entry = hostId ? this.hosts.get(hostId) : undefined
    if (!entry) throw new Error(t`Connect a host in Settings > Hosts & phones to continue.`)
    const localId = key?.id ?? id
    if (!this.watcherAvailable(entry.connection, localId)) throw new Error(watcherDisabledWords())
    return { connection: entry.connection, id: localId }
  }
  async threadDetail(threadId: string): Promise<AgentThreadDetail | null> {
    const { connection, id } = this.target(threadId)
    const run = this.hosts.get(connection.hostId)?.run
    const detail = await connection.detail(id!)
    // An answer from a connection a reconnect has since replaced is that connection's history, not the new one's.
    if (run !== this.hosts.get(connection.hostId)?.run) return null
    return detail ? this.toWindowRevisions(connection, run, mapHostReferences(detail, value => hostEntityKey(connection.hostId, value))) : null
  }
  /**
   * A remote thread's detail or delta from connection `run` with its revisions as the window is given them, or null for a
   * delta no whole detail from that connection came before; this computer's go as they are.
   */
  private toWindowRevisions<T extends AgentThreadDetailUpdate>(connection: DesktopHostConnection, run: number | undefined, update: T): T | null {
    if (connection.kind !== 'remote' || run === undefined) return update
    let line = this.windowRevisions.get(update.threadId)
    if (isAgentThreadDetailDelta(update)) {
      // A delta follows a whole detail on its own connection. One that arrives first is measured from a revision the
      // window cannot tell from the old connection's, so it goes no further; the whole detail that follows carries it.
      if (!line || line.run !== run) return null
      line.last = Math.max(line.last, update.revision + line.offset)
      return line.offset === 0 ? update : { ...update, baseRevision: update.baseRevision + line.offset, revision: update.revision + line.offset }
    }
    if (!line) this.windowRevisions.set(update.threadId, line = { run, offset: 0, last: update.revision })
    else if (line.run !== run) {
      line.run = run
      if (update.revision + line.offset <= line.last) line.offset = line.last + 1 - update.revision
    }
    line.last = Math.max(line.last, update.revision + line.offset)
    return line.offset === 0 ? update : { ...update, revision: update.revision + line.offset }
  }
  requestAnswerRecovery(threadId: string, providerId: ProviderId): RequestAnswerRecovery {
    const { connection, id } = this.target(threadId)
    return connection.service.requestAnswerRecovery?.(id!, providerId) ?? { uncertainRequestIds: [], completed: [] }
  }
  /**
   * One thread the window is given, found on its own host's view in place: the thread as that host sent it, whether the
   * window shows it connected and whether the host counts it busy, each as `shell()` would give them. The answer store
   * looked up its threads in every host's state built afresh, once for every answered question on every save, and that
   * was half of main's time with a few hundred answered (#1230).
   */
  private windowThread(connection: DesktopHostConnection, ownerId: string): { thread: AgentThread | undefined; clientConnected: boolean | undefined; busy: boolean } {
    const state = readView(connection.service)
    const own = state.hostId ?? state.host.hostId
    const busy = state.busyThreadIds?.some(id => clientThreadId(own, id) === ownerId) === true
    const thread = state.host.threads.find(item => clientThreadId(own, item.id, item.hostId) === ownerId)
    // What `visibleState` leaves out of the window: Watcher while it is off, and a provider held to Owl.
    if (!thread || !watcherThreadVisible(thread, this.options.watcherEnabled === true)
      || this.held.size && this.rememberDormantProviderThreads(state, connection.hostId).has(thread.id)) return { thread: undefined, clientConnected: undefined, busy }
    return { thread, clientConnected: windowConnected(connection, state.host, thread), busy }
  }
  /**
   * The provider the window gives a thread that names none: from the selected host's catalog and default, as `shell()`
   * has them, read on that one host in place. A recovery pass asks this for every held answer of such a thread.
   */
  private windowProvider(thread: AgentThread): ProviderId {
    const connection = this.selectedHostId === undefined ? undefined : this.hosts.get(this.selectedHostId)?.connection
    if (!connection) { const empty = this.empty(); return requestDraftProvider(empty.host, thread, empty.configuration.provider) }
    const state = readView(connection.service)
    return requestDraftProvider({ models: modelsWithoutHeld(state.host.models, this.held) }, thread, this.visibleProvider(state.configuration.provider))
  }
  /**
   * Every remote thread the answer store could keep as Watcher or dormant, under each ID a saved owner of it may carry:
   * a Watcher thread, or one of a provider held to Owl. Read in place on each host.
   */
  requestDraftWatcherOwnerIds(): string[] {
    const ids: string[] = []
    const ownerIdsFor = (hostId: string, own: string | undefined, thread: AgentThread): readonly string[] | undefined => {
      if (thread.kind !== 'watcher' && thread.kind !== 'watcher-history' && !(thread.providerId !== undefined && this.held.has(thread.providerId))) return undefined
      const stored = hostEntityKey(hostId, thread.id), shown = clientThreadId(own, thread.id, thread.hostId)
      return shown !== stored ? [stored, shown] : [stored]
    }
    for (const { connection } of this.hosts.values()) {
      if (connection.kind === 'local') continue
      const state = readView(connection.service), own = state.hostId ?? state.host.hostId
      const isPushed = this.pushedHosts.has(state.host)
      const cached = isPushed ? this.watcherOwnerIdsCache.get(connection.hostId) : undefined
      if (cached && cached.own === own) {
        if (cached.host === state.host && cached.threads === state.host.threads) {
          for (const id of cached.ids) ids.push(id)
          continue
        }
        const replaced = state.host !== cached.host && state.host.threads.length === cached.threads.length
          ? threadsReplacedSince(state.host, cached.host)
          : undefined
        if (replaced !== undefined) {
          let unchanged = true
          for (const index of replaced) {
            const before = cached.threads[index], after = state.host.threads[index]
            if (!before || !after || before.id !== after.id || cached.duplicateIds.has(before.id)) { unchanged = false; break }
            const prevEntry = cached.byThreadId.get(after.id)
            const nextEntry = ownerIdsFor(connection.hostId, own, after)
            const same = prevEntry === nextEntry
              || (prevEntry !== undefined && nextEntry !== undefined && prevEntry.length === nextEntry.length && prevEntry.every((item, at) => item === nextEntry[at]))
            if (!same) { unchanged = false; break }
          }
          if (unchanged) {
            cached.host = state.host
            cached.threads = state.host.threads
            for (const id of cached.ids) ids.push(id)
            continue
          }
        }
      }
      const hostIds: string[] = []
      const byThreadId = new Map<string, readonly string[]>()
      const seen = new Set<string>()
      let dupSet: Set<string> | undefined
      for (const thread of state.host.threads) {
        if (seen.has(thread.id)) (dupSet ??= new Set()).add(thread.id)
        else seen.add(thread.id)
        const entry = ownerIdsFor(connection.hostId, own, thread)
        if (!entry) continue
        byThreadId.set(thread.id, entry)
        for (const id of entry) hostIds.push(id)
      }
      if (isPushed) this.watcherOwnerIdsCache.set(connection.hostId, { host: state.host, threads: state.host.threads, own, duplicateIds: dupSet ?? EMPTY_STRING_SET, byThreadId, ids: hostIds })
      for (const id of hostIds) ids.push(id)
    }
    return ids
  }
  /** The same owning-host projection is used for remote draft saves and recovery. */
  requestDraftState(owner: RequestDraftOwner): RequestDraftOwnerState | undefined {
    const key = parseHostEntityKey(owner.ownerId)
    const connection = key ? this.hosts.get(key.hostId)?.connection : undefined
    if (!key || !connection || !this.watcherAvailable(connection, key.id)) return undefined
    const recovery = this.requestAnswerRecovery(owner.ownerId, owner.providerId)
    const found = this.windowThread(connection, owner.ownerId)
    const thread = found.thread && (found.thread.providerId ?? this.windowProvider(found.thread)) === owner.providerId ? found.thread : undefined
    // Only the requests handed back are copied, as they are for this computer's own threads.
    return thread ? { connected: found.clientConnected === true,
      ready: thread.historyStatus !== 'loading' && thread.historyStatus !== 'error', requests: structuredClone(thread.requests),
      ...(thread.kind === 'watcher' || thread.kind === 'watcher-history' ? { watcher: true } : {}), ...recovery }
      : recovery.completed.length ? { connected: false, ready: false, requests: [], ...recovery } : undefined
  }
  /**
   * The recovery pass a published state asks for. A provider publishes dozens of times a second while it streams, and a pass
   * looks up every held answer's thread, so passes run one at a time and start at least REQUEST_DRAFT_PASS_INTERVAL_MS apart.
   * Asking while one runs, or before that interval since its start is up, gets one pass when both are over: a slow pass is
   * followed at once. A pass is over once its receipt reads are issued; each read retires its own acceptance when it
   * finishes, so a known acceptance never waits behind another pass's socket read.
   */
  scheduleRequestDraftReconcile(drafts: RequestDraftRecovery): void {
    const pass = this.draftPass
    if (pass.disposed) return
    if (pass.running || pass.gap) { pass.wanted = drafts; return }
    pass.running = true
    const started = Date.now()
    void this.issueRequestDraftChecks(drafts).catch(() => undefined).finally(() => {
      pass.running = false
      if (pass.disposed) return
      pass.gap = setTimeout(() => {
        pass.gap = undefined
        const wanted = pass.wanted
        pass.wanted = undefined
        if (wanted) this.scheduleRequestDraftReconcile(wanted)
      }, Math.max(0, REQUEST_DRAFT_PASS_INTERVAL_MS - (Date.now() - started)))
    })
  }
  async reconcileRequestDrafts(drafts: RequestDraftRecovery): Promise<void> {
    await Promise.all(await this.issueRequestDraftChecks(drafts))
    await drafts.reconcile()
  }
  /** Retires what is already known, then starts or joins a receipt read for each held remote answer, returned unawaited. */
  private async issueRequestDraftChecks(drafts: RequestDraftRecovery): Promise<Promise<void>[]> {
    // Already-known local, personal and remote acceptance must not wait for a socket read.
    await drafts.reconcile()
    const pending: Promise<void>[] = []
    for (const draft of await drafts.heldThreadAnswers()) {
      const owner = draft.target
      const identity = parseHostEntityKey(owner.ownerId)
      const hostEntry = identity ? this.hosts.get(identity.hostId) : undefined
      const connection = hostEntry?.connection
      const run = hostEntry?.run
      if (!identity || !connection || run === undefined || connection.kind !== 'remote' || connection.available?.() === false
        || !connection.refreshRequestAnswer || !draft.decisionId || !this.watcherAvailable(connection, identity.id)) continue
      let recovery = this.answerRecovery.get(run)
      if (!recovery) {
        recovery = { checks: new Map(), lane: Promise.resolve(), window: 0, reads: 0 }
        this.answerRecovery.set(run, recovery)
      }
      const { checks } = recovery
      const decisionId = draft.decisionId
      const questionsDigest = requestQuestionsDigest(owner.questions)
      const completed = connection.service.requestAnswerRecovery?.(identity.id, owner.providerId).completed
      if (completed?.some(item => item.decisionId === decisionId && item.requestId === owner.requestId
        && item.questionsDigest === questionsDigest)) continue
      // The held answer's own thread, read on its host in place, once it still needs its receipt and not before.
      const found = this.windowThread(connection, owner.ownerId)
      const request = found.thread?.requests.find(item => item.id === owner.requestId)
      // A negative receipt is checked again when its provider reconnects or the original request
      // changes delivery/liveness or its answer lane finishes. Unrelated streaming updates keep the same read.
      const key = JSON.stringify([owner.ownerId, owner.providerId, owner.requestId, questionsDigest, decisionId,
        found.clientConnected, found.thread?.historyStatus, request?.id ?? null, request?.delivery ?? null, found.busy])
      let check = checks.get(key)
      if (!check) {
        // Keep both negative memo entries and queued reads bounded. Never evict an in-flight
        // read: repeated shell publications must share it instead of queueing duplicates.
        if (checks.size >= 512) {
          const oldest = [...checks].find(([, entry]) => !entry.pending)
          if (oldest) checks.delete(oldest[0])
          else continue
        }
        const budget = recovery
        const liveConnection = (): DesktopHostConnection | undefined => {
          const live = this.liveHostConnection(connection.hostId, run)
          return live && live.available?.() !== false && this.watcherAvailable(live, identity.id) ? live : undefined
        }
        const entry = { promise: Promise.resolve(), pending: true }
        entry.promise = budget.lane.then(async () => {
          const liveBefore = liveConnection()
          if (!liveBefore) {
            checks.delete(key)
            return
          }
          // A push or another queued read may already have proved this exact acceptance.
          if (liveBefore.service.requestAnswerRecovery?.(identity.id, owner.providerId).completed.some(item =>
            item.decisionId === decisionId && item.requestId === owner.requestId && item.questionsDigest === questionsDigest)) {
            await drafts.reconcile()
            return
          }
          // Each socket leaves room in its own message budget for the user's commands.
          const elapsed = Date.now() - budget.window
          if (elapsed >= 1000) { budget.window = Date.now(); budget.reads = 0 }
          if (budget.reads >= 16) {
            await new Promise(resolve => setTimeout(resolve, Math.max(0, 1000 - elapsed)))
            budget.window = Date.now(); budget.reads = 0
          }
          const liveAfter = liveConnection()
          if (!liveAfter) { checks.delete(key); return }
          budget.reads++
          await liveAfter.refreshRequestAnswer!(decisionId, { threadId: identity.id,
            providerId: owner.providerId, requestId: owner.requestId, questionsDigest })
          // Each host retires its accepted holds as soon as its read finishes, independently
          // of another host whose receipt is still pending.
          await drafts.reconcile()
        }).catch(() => { checks.delete(key) }).finally(() => { entry.pending = false })
        budget.lane = entry.promise
        checks.set(key, entry)
        check = entry
      }
      pending.push(check.promise)
    }
    return pending
  }

  async refreshRequestDraft(target: RequestDraftTarget, decisionId?: string): Promise<void> {
    const { connection, id } = this.target(target.ownerId)
    const questionsDigest = requestQuestionsDigest(target.questions)
    const reoffered = () => {
      const state = connection.service.shell(), thread = state.host.threads.find(item => item.id === id)
      const request = thread?.requests.find(item => item.id === target.requestId)
      return !!(thread && request && requestDraftProvider(state.host, thread, state.configuration.provider) === target.providerId
        && requestQuestionsDigest(requestDraftQuestions(request)) === questionsDigest && (request.delivery === 'uncertain' || request.answerRetryReady))
    }
    const initialReoffered = reoffered()
    if (decisionId) {
      try { await connection.refreshRequestAnswer?.(decisionId, { threadId: id!, providerId: target.providerId,
        requestId: target.requestId, questionsDigest }) }
      catch (error) { if (!initialReoffered) throw error }
      if (!initialReoffered && !reoffered() && connection.service.requestAnswerRecovery?.(id!, target.providerId).completed.some(item =>
        item.decisionId === decisionId && item.requestId === target.requestId && item.questionsDigest === questionsDigest)) return
    }
    if (!connection.service.checkRequestAnswer) throw new Error(t`Update the host before checking this unconfirmed answer. Your saved answer is kept.`)
    await connection.service.checkRequestAnswer({ threadId: id!, providerId: target.providerId, requestId: target.requestId, questionsDigest }, desktopWindowClient())
  }
  async attachmentPreview(request: AgentAttachmentPreviewRequest): Promise<AgentAttachmentPreviewResult> {
    const { connection, id } = this.target(request.threadId)
    return connection.preview({ ...request, threadId: id! })
  }
  /** The thumbnails made for this window, so a tile scrolled back into view is neither read nor decoded again (ADR-0170). */
  private readonly ownMediaTiles = new KeptThumbnails()
  /** Where they are kept: beside the copies main makes for phones, when main shares that budget, else apart. */
  private get mediaTiles(): KeptThumbnails { return this.options.mediaTiles ?? this.ownMediaTiles }
  /**
   * One picture a thread's record names (ADR-0170), from the host that runs the thread: whole for the viewer, or at tile
   * size for a tile. The thumbnail is made here, so the window never decodes a whole picture to draw a tile, and a headless
   * host needs no image library. Thumbnails are kept up to `MEDIA_TILE_KEEP_BYTES`; a picture is only ever read when a tile or the viewer asks.
   */
  async threadMedia(request: AgentThreadMediaWindowRequest): Promise<AgentThreadMediaResult> {
    const thumbnail = this.options.mediaThumbnail
    if (!thumbnail) return null
    // Each scale is its own thumbnail, so a window moved to another screen is not handed one made for the last.
    const scale = request.scale === undefined ? MEDIA_TILE_DEFAULT_SCALE : mediaTileScale(request.scale)
    const key = JSON.stringify([request.threadId, request.activityId, request.mediaId, scale])
    if (request.size === 'tile') {
      const kept = this.mediaTiles.get(key)
      if (kept !== undefined) return { dataUrl: kept }
    }
    const { connection, id } = this.target(request.threadId)
    const whole = await connection.media?.({ threadId: id!, activityId: request.activityId, mediaId: request.mediaId }) ?? null
    if (!whole || request.size === 'full') return whole
    const tile = await thumbnail(whole.dataUrl, scale)
    if (tile === null) return null
    this.mediaTiles.set(key, tile)
    return { dataUrl: tile }
  }
  /**
   * One part of a video a thread's record names (ADR-0170, part 4), for the window's player: read from the file on this
   * computer, or asked of the host that runs the thread a part at a time. Null when the file is no longer that video.
   */
  async threadMediaPart(request: AgentThreadMediaPartRequest): Promise<ThreadVideoPart | null> {
    const { connection, id } = this.target(request.threadId)
    return await connection.mediaPart?.({ ...request, threadId: id! }) ?? null
  }
  /** An image goes to the host that runs the thread it is for, or the selected host for the coordinator's composer. */
  async stageAttachment(request: AgentAttachmentStageRequest): Promise<AgentAttachmentHandle> {
    // Refused here as this computer's own store refuses it, before any host hears of it, whatever that host's own answer.
    if (!isImageAttachment(request.mimeType) && this.options.attachAnyFile !== true) throw new Error(inInterfaceLanguage(SCREENSHOT_WRONG_TYPE))
    const { connection } = this.target(request.threadId ?? undefined)
    if (!connection.stage) throw new Error(hostCannotStageScreenshotsWords())
    if (connection.available?.() === false) {
      throw new Error(isImageAttachment(request.mimeType) ? t`This host is disconnected. Connect again before attaching images. Nothing was attached.` : HOST_DISCONNECTED_BEFORE_FILES)
    }
    return connection.stage({ name: request.name, mimeType: request.mimeType, bytes: request.bytes, ...(request.dimensions ? { dimensions: request.dimensions } : {}) })
  }
  /**
   * A video too large for the window goes from its path to the host that runs the thread: this computer's store reads it
   * in a stream, and a remote host is sent it in parts (ADR-0131, November 9 amendment).
   */
  async stageAttachmentFile(request: AgentAttachmentStageFileRequest): Promise<AgentAttachmentHandle> {
    if (this.options.attachAnyFile !== true) throw new Error(inInterfaceLanguage(SCREENSHOT_WRONG_TYPE))
    const { connection } = this.target(request.threadId ?? undefined)
    if (!connection.stageFile) throw new Error(inInterfaceLanguage(HOST_CANNOT_STAGE_VIDEOS))
    if (connection.available?.() === false) throw new Error(HOST_DISCONNECTED_BEFORE_FILES)
    return connection.stageFile({ name: request.name, mimeType: request.mimeType, path: request.path })
  }
  async attachmentContent(request: AgentAttachmentContentRequest): Promise<AgentAttachmentContent | null> {
    const { connection } = this.target(request.threadId ?? undefined)
    if (!connection.content || connection.available?.() === false) return null
    return connection.content(request.digest)
  }
  async gitRefs(request: GitRefsRequest): Promise<GitRefsPage> {
    const { connection, id } = this.target(request.threadId)
    if (!connection.gitRefs) throw new Error(t`Branches are unavailable on this host.`)
    if (connection.available?.() === false) throw new Error(t`This host is disconnected. Connect again to read its branches.`)
    return connection.gitRefs({ ...request, threadId: id! })
  }
  async gitChangedFiles(request: GitChangedFilesRequest): Promise<GitChangedFiles> {
    const { connection, id } = this.target(request.threadId)
    if (!connection.gitChangedFiles) throw new Error(t`Changed files are unavailable on this host.`)
    if (connection.available?.() === false) throw new Error(t`This host is disconnected. Connect again to read its changes.`)
    return connection.gitChangedFiles({ ...request, threadId: id! })
  }
  async gitPullRequest(request: GitPullRequestRequest): Promise<GitPullRequestRead> {
    const { connection, id } = this.target(request.threadId)
    if (!connection.gitPullRequest) throw new Error(t`Pull requests are unavailable on this host.`)
    if (connection.available?.() === false) throw new Error(t`This host is disconnected. Connect again to read its pull requests.`)
    return connection.gitPullRequest({ ...request, threadId: id! })
  }
  async gitPullRequestList(request: GitPullRequestListRequest): Promise<GitPullRequestListRead> {
    const { connection, id } = this.target(request.threadId)
    if (!connection.gitPullRequestList) throw new Error(t`Pull requests are unavailable on this host.`)
    if (connection.available?.() === false) throw new Error(t`This host is disconnected. Connect again to read its pull requests.`)
    return connection.gitPullRequestList({ ...request, threadId: id! })
  }
  /** The words of a started thread's handover, read on the thread's own host when the user asks to read them (#1028). */
  async startHandover(threadId: string): Promise<{ readonly text: string } | null> {
    const { connection, id } = this.target(threadId)
    if (connection.service.supportsThreadStarts !== true || !connection.service.startHandover) throw new Error(threadStartsUnsupportedWords())
    if (connection.available?.() === false) throw new Error(t`This host is disconnected. Connect again to read the handover. Nothing was sent.`)
    return connection.service.startHandover(id!)
  }
  /**
   * One record of a thread whole, read on its host when its row opens (ADR-0025, October 18 amendment). This computer's
   * threads reach the window cut too (#2737) and are read from its own history; a connection that cuts nothing answers null.
   */
  async activityBody(request: { readonly threadId: string; readonly activityId: string }): Promise<AgentActivity | null> {
    const { connection, id } = this.target(request.threadId)
    if (!connection.activityBody) return null
    if (connection.available?.() === false) throw new Error(t`This host is disconnected. Nothing is lost. The rest shows when it reconnects.`)
    return connection.activityBody(id!, request.activityId)
  }
  /**
   * Every message the user sent above the window a pane holds, read on the thread's own host for the message scrubber
   * (ADR-0109). Null from a host that cannot say, and while it is disconnected: the scrubber then marks what the window holds.
   */
  async threadPrompts(request: AgentThreadPromptsRequest): Promise<AgentThreadPrompts | null> {
    const { connection, id } = this.target(request.threadId)
    if (!connection.service.threadPrompts || connection.available?.() === false) return null
    return connection.service.threadPrompts(id!, request.beforeMessageId)
  }
  /**
   * The threads whose messages hold a search's words, for Search threads (Zach's pick of November 19, 2026): each host
   * searches its own store, this computer's and every connected paired host's at once, and the threads come back by the
   * keys the window knows them by. A host that cannot say, is disconnected, or has not answered within
   * `THREAD_WORDS_HOST_WAIT_MS`, adds none; null only when none could say.
   */
  async threadWords(request: AgentThreadWordsRequest): Promise<AgentThreadWords | null> {
    const asked = [...this.hosts.values()].map(({ connection, run }) => ({ connection, run }))
      .filter(({ connection }) => connection.service.threadWords !== undefined && connection.available?.() !== false).slice(0, THREAD_WORDS_HOSTS)
    const answers = await Promise.all(asked.map(async ({ connection, run }) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), THREAD_WORDS_HOST_WAIT_MS) })
      const answer = await Promise.race([connection.service.threadWords!(request.query).catch(() => null), late])
      clearTimeout(timer)
      // An answer from a connection a reconnect has since replaced names that connection's threads, not the new one's.
      if (answer === null || run !== this.hosts.get(connection.hostId)?.run) return null
      return answer.found.map(match => ({ ...match, threadId: hostEntityKey(connection.hostId, match.threadId) }))
    }))
    if (answers.every(answer => answer === null)) return null
    return { found: answers.flatMap(answer => (answer ?? []).slice(0, THREAD_WORDS_MOST)) }
  }
  /**
   * Where a thread on a paired host's terminal would start, from what its host last published (ADR-0183). It asks the host
   * nothing and copies nothing, so it answers while the socket is down. Only a remote host's thread has an answer.
   */
  hostedThreadFolders(threadId: string): HostThreadFolders | undefined {
    const key = parseHostEntityKey(threadId)
    const connection = key ? this.hosts.get(key.hostId)?.connection : undefined
    if (!key || connection?.kind !== 'remote') return undefined
    const { host } = readView(connection.service)
    const thread = host.threads.find(item => item.id === key.id)
    if (!thread) return undefined
    return { hostId: connection.hostId, projectId: hostEntityKey(connection.hostId, thread.projectId), workingDirectory: thread.workingDirectory,
      projectFolder: host.projects.find(project => project.id === thread.projectId)?.path }
  }
  /**
   * Every visible remote thread's folder metadata in one linear pass, without copying state or scanning quadratically.
   * Reads `view()` so held-provider, Watcher and owlet visibility filters match the threads the window sees.
   */
  allHostedThreadFolders(): Map<string, HostThreadFolders> {
    const folders = new Map<string, HostThreadFolders>()
    const remoteHostIds = new Set<string>()
    for (const { connection } of this.hosts.values()) {
      if (connection.kind === 'remote') remoteHostIds.add(connection.hostId)
    }
    if (remoteHostIds.size === 0) return folders
    const { host } = this.view()
    const projectFolders = new Map<string, string>()
    for (const project of host.projects) projectFolders.set(project.id, project.path)
    for (const thread of host.threads) {
      const parsed = parseHostEntityKey(thread.id)
      if (!parsed || !remoteHostIds.has(parsed.hostId)) continue
      folders.set(thread.id, {
        hostId: parsed.hostId,
        projectId: thread.projectId,
        workingDirectory: thread.workingDirectory,
        projectFolder: projectFolders.get(thread.projectId),
      })
    }
    return folders
  }
  /**
   * One of a host's browser requests for its thread (ADR-0198), by this window's key for the thread. The key's host-local ID
   * goes to that host, and every thread and project ID in its answer comes back as this window's key. A request the host
   * could not take answers as a refusal the pane shows, in words that say whether to update or reconnect.
   */
  async hostedBrowser(request: HostBrowserThreadRequest): Promise<ToolsResult<unknown>> {
    const refusal = (message: string): ToolsResult<unknown> => ({ ok: false, error: { code: 'unavailable', message } })
    let target: { connection: DesktopHostConnection; id: string | undefined }
    try { target = this.target(request.payload.threadId) } catch (error) { return refusal(error instanceof Error ? error.message : t`Connect a host in Settings > Hosts & phones to continue.`) }
    const { connection, id } = target
    if (connection.kind !== 'remote' || !connection.browser || !id) return refusal(hostBrowserRefusal.unavailable(connection.name))
    if (connection.available?.() === false) return refusal(hostBrowserRefusal.disconnected(connection.name))
    let answer: ToolsResult<unknown>
    try { answer = await connection.browser({ ...request, payload: { ...request.payload, threadId: id } } as HostBrowserThreadRequest) }
    catch (error) { return refusal(error instanceof HostConnectionError ? error.message : hostBrowserRefusal.failed(connection.name)) }
    return mapHostReferences(answer, value => hostEntityKey(connection.hostId, value))
  }
  /**
   * Tells one host this computer's **Let agents use the browser without asking**; a host without the browser is told nothing.
   * A host takes it only from a desktop that may answer there, so its refusal of one that may not is not a failure.
   */
  async tellBrowserSetting(connection: DesktopHostConnection, withoutAsking: boolean): Promise<void> {
    if (connection.kind !== 'remote' || !connection.browser || connection.available?.() === false) return
    let answer: ToolsResult<unknown>
    try { answer = await connection.browser({ method: 'setting', payload: { withoutAsking } }) }
    catch (error) { if (error instanceof HostConnectionError && error.code === 'forbidden') return; throw error }
    // The host holds it in memory but could not keep it on disk; said, so it is not taken as kept.
    if (!answer.ok) throw new Error(answer.error.message)
  }
  /** Hears every connected host's browser pages, tasks and grants change, by this window's keys. Returns the way to stop. */
  subscribeBrowser(listener: (change: BrowserEvent) => void): () => void {
    this.browserListeners.add(listener)
    return () => { this.browserListeners.delete(listener) }
  }
  /** Hears pictures of the host pages this computer watches. Never logged or kept. Returns the way to stop. */
  subscribeBrowserFrames(listener: (frame: HostBrowserFrame) => void): () => void {
    this.frameListeners.add(listener)
    return () => { this.frameListeners.delete(listener) }
  }
  /** The folder browser names its host directly: it has no thread yet to carry a client-scoped key. */
  async hostFolders(request: HostFoldersClientRequest): Promise<HostFoldersResult> {
    const entry = this.hosts.get(request.hostId)
    if (!entry) throw new Error(t`That computer is not connected. Nothing was changed. Connect it in Settings > Hosts & phones, then try again.`)
    const { connection } = entry
    if (connection.available?.() === false) throw new Error(t`This host is disconnected. Nothing was changed. Connect again to see its folders.`)
    if (!connection.hostFolders) throw new Error(t`This host cannot list its folders yet. Update Sotto on it, then try again.`)
    return connection.hostFolders(request.path === undefined ? {} : { path: request.path })
  }
  /**
   * One of a thread's Files, Changes or Agents reads, on the host that runs it (ADR-0025, October 5 amendment). The key's
   * host-local ID goes to that host, and every thread and project ID in its answer comes back as this window's key, so
   * the window's stores keep the key they asked with. A read the host could not make throws a sentence the surface shows:
   * the version sentence for a host from before the read, or what the connection said.
   */
  private async threadToolRead<K extends keyof HostThreadToolReads>(read: K, request: Parameters<NonNullable<HostThreadToolReads[K]>>[0]): Promise<Awaited<ReturnType<NonNullable<HostThreadToolReads[K]>>>> {
    const { connection, id } = this.target(request.threadId)
    const surface = TOOL_SURFACES[read]
    const method = connection[read] as ((request: Parameters<NonNullable<HostThreadToolReads[K]>>[0]) => ReturnType<NonNullable<HostThreadToolReads[K]>>) | undefined
    if (!method) throw new Error(toolReadRefusal.unavailable(surface))
    if (connection.available?.() === false) throw new Error(toolReadRefusal.disconnected(surface))
    let answer: Awaited<ReturnType<NonNullable<HostThreadToolReads[K]>>>
    try { answer = await method({ ...request, threadId: id! }) }
    catch (error) { throw new Error(error instanceof HostConnectionError ? error.message : toolReadRefusal.failed(surface, connection.name), { cause: error }) }
    return mapHostReferences(answer, value => hostEntityKey(connection.hostId, value))
  }
  async threadFiles(request: FileListRequest): Promise<FilesResult<FileListing>> { return answeredAsRefusal(() => this.threadToolRead('threadFiles', request)) }
  async threadFilePreview(request: FileRequest): Promise<FilesResult<FilePreview>> { return answeredAsRefusal(() => this.threadToolRead('threadFilePreview', request)) }
  async threadFileLink(request: FileLinkRequest): Promise<FilesResult<FileLinkPreview>> { return answeredAsRefusal(() => this.threadToolRead('threadFileLink', request)) }
  async threadLinkedFile(request: LinkedFileRequest): Promise<FilesResult<LinkedFile>> { return answeredAsRefusal(() => this.threadToolRead('threadLinkedFile', request)) }
  async gitChanges(request: ToolListRequest): Promise<ToolsResult<GitChangeListing>> { return answeredAsRefusal(() => this.threadToolRead('gitChanges', request)) }
  async gitReview(request: GitReviewRequest): Promise<ToolsResult<GitReview>> { return answeredAsRefusal(() => this.threadToolRead('gitReview', request)) }
  subagentPage(request: SubagentPageRequest): Promise<SubagentPage> { return this.threadToolRead('subagentPage', request) }
  /**
   * What a thread on a remote host delegated and was sent, by the window's key for it, read from that host's own record
   * (#1310), or as Sotto last read it there while the host is not connected. A host that does not offer it says so.
   */
  delegationViews(threadKey: string): Promise<DelegationsRead> { return this.delegations.views(threadKey) }
  /** The newest brief a delegated thread on a remote host was sent, read from that host; none while it is not connected. */
  delegationBrief(threadKey: string): Promise<DelegationBrief> { return this.delegations.brief(threadKey) }
  /** Hears the window keys of remote threads whose delegations changed, or whose host was lost or connected again. */
  subscribeDelegationViews(listener: (threadIds: readonly string[]) => void): () => void { return this.delegations.subscribe(listener) }
  /** Parent-to-parent coordination views for a thread on a remote host (ADR-0216, Slice 3). */
  coordinationViews(threadKey: string): Promise<CoordinationRead> { return this.coordination.views(threadKey) }
  /** On-demand reply read for an answered peer exchange on a remote host (ADR-0216, Slice 3). */
  coordinationReply(threadKey: string, exchangeId: string): Promise<CoordinationReply> { return this.coordination.reply(threadKey, exchangeId) }
  /** Hears window keys of remote threads whose coordination views changed, or whose host reconnected/disconnected. */
  subscribeCoordinationViews(listener: (threadIds: readonly string[]) => void): () => void { return this.coordination.subscribe(listener) }
  subagentAssignments(request: SubagentAssignmentsRequest): Promise<SubagentAssignmentsPage> { return this.threadToolRead('subagentAssignments', request) }
  antigravitySwarmRead(request: AntigravitySwarmReadRequest): Promise<AntigravitySwarmBoard> { return this.threadToolRead('antigravitySwarmRead', request) }
  antigravitySwarmImage(request: AntigravitySwarmImageRequest): Promise<AntigravitySwarmImage> { return this.threadToolRead('antigravitySwarmImage', request) }
  /**
   * Copy path in Files for a thread on a paired host: the host's own path to the file or folder, in the host's format,
   * once a listing of its folder shows the working folder is still the one the window read and the entry is still there.
   * Copying it is the caller's; nothing on the host is touched.
   */
  async threadFilePath(request: FileRequest): Promise<FilesResult<FilePath>> {
    const folder = request.path.includes('/') ? request.path.slice(0, request.path.lastIndexOf('/')) : ''
    const listing = await this.threadFiles({ threadId: request.threadId, path: folder, workspaceId: request.workspaceId })
    if (!listing.ok) return listing
    const listed = request.path === '' || listing.value.truncated || listing.value.entries.some(entry => entry.path === request.path && entry.kind !== 'unavailable')
    if (!listed) return { ok: false, error: { code: 'path-unavailable', message: t`This path is unavailable or changed. Refresh Files and try again.` } }
    return { ok: true, value: { workspace: listing.value.workspace, path: request.path, absolutePath: hostAbsolutePath(listing.value.workspace.workingDirectory, request.path) } }
  }
  /** Copy path in Changes for a thread on a paired host, the same way, once the change list shows the same working folder. */
  async gitChangesPath(request: GitPathRequest): Promise<ToolsResult<FilePath>> {
    const listing = await this.gitChanges({ threadId: request.threadId, workspaceId: request.workspaceId })
    if (!listing.ok) return listing
    return { ok: true, value: { workspace: listing.value.workspace, path: request.path, absolutePath: hostAbsolutePath(listing.value.workspace.workingDirectory, request.path) } }
  }
  async command(input: unknown, client: ClientIdentity): Promise<AgentState> {
    if (input && typeof input === 'object' && 'type' in input && input.type === 'start-thread-session') return this.startThreadSession(input, client)
    const priorNotice = this.notice
    // The popup's commands answer with their own refusal alone, and leave the window's notice as it was (ADR-0181).
    const own = client.keepsSelection === true
    let ownRefusal: string | undefined
    if (!own) this.notice = undefined
    const type = input && typeof input === 'object' && 'type' in input ? input.type : undefined
    // Showing threads and Dismiss all both name threads on every host: each host hears only its own (ADR-0046, ADR-0092).
    if (type === 'observe-threads' || type === 'dismiss-failures') {
      const parsed = agentCommandSchema.parse(mapHostReferences(input, id => parseHostEntityKey(id)?.id ?? id))
      if (parsed.type !== type) throw new Error(type === 'observe-threads' ? t`The viewed threads could not be read.` : t`The threads to dismiss could not be read.`)
      // Dismiss all names each thread with the failure its row showed; showing names threads alone.
      const raw = type === 'observe-threads' ? (input as { threadIds: string[] }).threadIds.map(threadId => ({ threadId, failure: '' }))
        : (input as { failures: { threadId: string; failure: string }[] }).failures
      const left: { name: string; older: boolean }[] = []
      const observeAnswers = type === 'observe-threads'
        ? new Map<string, { readonly state: AgentState; readonly run: number; readonly pushSeq: number }>()
        : undefined
      await Promise.all([...this.hosts.values()].map(async ({ connection, run }) => {
        const mine = raw.filter(item => (parseHostEntityKey(item.threadId)?.hostId ?? this.selectedHostId) === connection.hostId)
          .map(item => ({ ...item, threadId: parseHostEntityKey(item.threadId)?.id ?? item.threadId }))
          .filter(item => this.watcherAvailable(connection, item.threadId))
        const visibleIds = mine.map(item => item.threadId)
        if (type === 'dismiss-failures') {
          if (!mine.length) return
          if (connection.available?.() === false || connection.kind === 'remote' && connection.service.supportsFailureSeen !== true) {
            left.push({ name: connection.name, older: connection.available?.() !== false }); return
          }
          const answer = await connection.service.command({ type: 'dismiss-failures', failures: mine }, client).catch(() => null)
          if (answer === null || answer.error) left.push({ name: connection.name, older: false })
          return
        }
        if (connection.available?.() === false) return
        const clients = this.observedOn.get(connection.hostId) ?? new Map<string, string[]>()
        const before = clients.get(client.clientId) ?? []
        // Another client with no thread on this host before or now has nothing to tell it; the window always tells, as it did.
        if (client.clientId !== DESKTOP_WINDOW_CLIENT_ID && before.length === 0 && visibleIds.length === 0) return
        if (visibleIds.length) clients.set(client.clientId, visibleIds)
        else clients.delete(client.clientId)
        this.observedOn.set(connection.hostId, clients)
        try {
          // A remote host hears every client's threads as one list; this computer's own host keeps each client's apart.
          const ids = connection.observe ? this.observedIds(connection.hostId) : visibleIds
          if (connection.observe) await (connection.kind === 'remote' && !this.windowFocused ? connection.observe(ids, false) : connection.observe(ids))
          else {
            const answer = await connection.service.command({ type: 'observe-threads', threadIds: visibleIds }, client)
            observeAnswers?.set(connection.hostId, { state: answer, run, pushSeq: this.hostPushSeq.get(connection.hostId) ?? 0 })
          }
        } catch (error) {
          // A connection that drops while the open panes are read is no one's action to report: the host reads the
          // same panes again when it reconnects, and its threads read Reconnecting until then.
          if (!droppedConnection(error)) throw error
        }
      }))
      if (left.length) this.notice = { message: dismissLeft(left) }
      // Drop any saved observe answer for a host that published again or changed connection while another host was still answering.
      let freshAnswers: Map<string, AgentState> | undefined
      if (observeAnswers?.size) {
        for (const [hostId, recorded] of observeAnswers) {
          if (this.hosts.get(hostId)?.run === recorded.run && (this.hostPushSeq.get(hostId) ?? 0) === recorded.pushSeq) {
            (freshAnswers ??= new Map()).set(hostId, recorded.state)
          }
        }
      }
      const answer = type === 'observe-threads' && left.length === 0 ? this.publishedOrReply(freshAnswers) : this.reply()
      return own ? { ...answer, error: null } : answer
    }
    // Clear now acts on this computer's own threads, whichever host is selected (ADR-0140 decision 7).
    if (type === 'preview-clear-threads' || type === 'clear-threads') return this.clearLocalThreads(input, client)
    const routed = this.route(input)
    const { hostNamed } = routed
    let { connection, command } = routed
    let connectionRun = this.hosts.get(connection.hostId)?.run
    // Bringing changes back from a child on another machine (#1030): this desktop moves the child's branch to the machine
    // of the thread it began from, and that host brings it to its branch. The window never names a move itself.
    if (command.type === 'bring-changes-back') {
      const across = command.away !== undefined ? { error: BRING_BACK_INTERFACE_WORDS.noTarget() } : await this.bringBackAcross(connection, command)
      if (across && 'error' in across) return { ...this.reply(), error: across.error }
      if (across) { ({ connection, command } = across); connectionRun = across.run }
    }
    // Restart stopped threads retired babysitting on this desktop (ADR-0144), whatever the thread's host still offers.
    const refusedNow = this.requiresManagementUpdate(connection.hostId) && !LEGACY_MANAGEMENT_ALLOWED_COMMANDS.has(command.type) ? LEGACY_MANAGEMENT_UPDATE
      : this.options.babysittingRetired === true && (command.type === 'babysit-pull-request' || command.type === 'stop-babysitting') ? BABYSITTING_RETIRED : undefined
    if (refusedNow !== undefined) {
      return { ...this.reply(), error: refusedNow }
    }
    // Retained local edits publish before the refusal reply. Keep its visible banner stable while typing.
    if (command.type === 'compose' && command.threadId !== undefined && (connection.service.supportsAtomicSend === false || connection.service.supportsDraftRevisions === false)
      && priorNotice === this.publishedNotice && connectionRun !== undefined && priorNotice?.unsupportedComposeRun === connectionRun) this.notice = priorNotice
    if (command.type === 'select-thread' || command.type === 'select-project') {
      this.selectedHostId = connection.hostId; this.selections++
      if (command.type === 'select-thread') {
        this.selectedThreadId = command.threadId ? hostEntityKey(connection.hostId, command.threadId) : null
        this.selectedProjectId = this.selectedProjectOf(connection, this.selectedThreadId)
      } else {
        this.selectedProjectId = command.projectId ? hostEntityKey(connection.hostId, command.projectId) : null; this.selectedThreadId = null
      }
      // Forward selection so the remote peer can target its own picked thread.
      const emitsBefore = this.emits
      const noticeBefore = this.notice
      let answer: AgentState | undefined
      let staleRefusal: string | undefined
      if (connection.available?.() !== false) {
        const result = await connection.service.command(command, client)
        answer = result
        if (result.error) {
          const live = this.liveHostConnection(connection.hostId, connectionRun)
          const message = this.refusal(live ?? connection, result.error)
          if (live) this.notice = { message }
          else staleRefusal = message
        }
      }
      if (staleRefusal !== undefined) return { ...this.reply(), error: staleRefusal }
      if (this.emits > emitsBefore && this.notice === noticeBefore
        && this.canReusePublished(answer ? new Map([[connection.hostId, answer]]) : undefined)) {
        return this.numbered({ ...this.published! })
      }
      return this.emitted()
    }
    if (connection.kind === 'remote' && command.type === 'set-aside-send') return { ...this.reply(), error: t`Continue with a new message on the desktop that owns this thread. Nothing was changed.` }
    if (connection.available?.() === false) {
      if (windowRead(command)) return this.reply()
      throw new Error(t`${{ host: connection.name }} is disconnected. Nothing was sent. Try again once it reconnects.`)
    }
    if (connection.kind === 'remote' && ['open-thread-folder', 'open-folder'].includes(command.type)) throw new Error(t`This folder is on the host machine. Open it there.`)
    if ((command.type === 'preview-delete-thread' || command.type === 'delete-thread') && connection.kind === 'remote' && connection.service.supportsThreadDelete !== true) {
      return this.answer({ error: t`Update ${{ host: connection.name }} to delete its threads. Nothing was deleted.` })
    }
    if (command.type === 'preview-delete-thread') {
      try {
        const result = await connection.service.command(command, client)
        if (result.error || !result.threadDeletePreview) return this.answer({ error: result.error ? this.refusal(connection, result.error) : t`This host could not check the thread. Nothing was deleted. Try again.` })
        return this.answer({ error: null, threadDeletePreview: mapHostReferences(result.threadDeletePreview, id => hostEntityKey(connection.hostId, id)) })
      } catch (error) {
        return this.answer({ error: error instanceof HostConnectionError ? error.message : t`This host could not check the thread. Nothing was deleted. Check its connection and try again.` })
      }
    }
    if (command.type === 'preview-reclaim-thread-worktree') {
      try {
        const result = await connection.service.command(command, client)
        if (result.error || !result.worktreeReclaimPreview) return { ...this.reply(), error: t`This host could not check the worktree. Nothing was removed. Update the host and try again.` }
        return { ...this.reply(), error: null, worktreeReclaimPreview: result.worktreeReclaimPreview }
      } catch {
        return { ...this.reply(), error: t`This host could not check the worktree. Nothing was removed. Check its connection or update the host and try again.` }
      }
    }
    // Read as values: a host's shell can be its live state, which the command is about to change. Only these two are read,
    // without copying the shell for them (#1760).
    const { activeThreadId, activeProjectId } = selectionOf(connection.service)
    const selections = this.selections
    const windowShowed = { hostId: this.selectedHostId, threadId: this.selectedThreadId }
    // Stop and settle reach a thread's delegated threads on other machines too (#1316 part 3, #1726), as the window saw them before.
    const across = this.options.crossMachineWork === true && (command.type === 'interrupt' || command.type === 'settle-thread' || command.type === 'restore-thread')
      ? this.delegatedAcross(connection.hostId, command.threadId) : undefined
    const projectAcross = this.options.crossMachineWork === true && (command.type === 'settle-project' || command.type === 'restore-project')
      ? this.projectThreadsAcross(connection.hostId, command.projectId) : undefined
    const markedCascadeKeys: string[] = []
    if (across && (command.type === 'settle-thread' || command.type === 'restore-thread')) {
      const key = hostEntityKey(connection.hostId, command.threadId)
      this.markActiveCascade(key)
      markedCascadeKeys.push(key)
    } else if (projectAcross) {
      for (const item of projectAcross) { this.markActiveCascade(item.key); markedCascadeKeys.push(item.key) }
    }
    const releaseMarkedCascades = (): void => {
      for (const key of markedCascadeKeys.splice(0)) this.unmarkActiveCascade(key)
    }
    let refused = false
    let commandResultHost: AgentState['host'] | undefined
    // A refusal because the folder is held names the thread holding it as this window's key (#1823).
    let checkoutHold: AgentState['checkoutHold']
    let repeatedUnsupportedCompose = false
    // Continuing an agent or forking at a reply answers where it was asked (#1028): its refusal is this command's alone.
    let inPlace: string | undefined
    // Watcher hears that the user answered a host's card, never what they answered; an answer that did not go is undone.
    const unmark = connection.kind === 'remote' && command.type === 'answer' ? [...this.answerListeners].map(listener => listener(connection.hostId, command.threadId, command.requestId)) : []
    try {
      let decisionId: string | undefined
      let answerTarget: HostAnswerTarget | undefined
      if (connection.kind === 'remote' && command.type === 'answer') {
        const state = this.reply()
        const thread = state.host.threads.find(item => item.id === hostEntityKey(connection.hostId, command.threadId))
        const request = thread?.requests.find(item => item.id === command.requestId)
        const questions = request ? requestDraftQuestions(request) : []
        if (thread && request && questions.length) {
          decisionId = randomUUID()
          answerTarget = { threadId: command.threadId, providerId: requestDraftProvider(state.host, thread, state.configuration.provider),
            requestId: request.id, questionsDigest: requestQuestionsDigest(questions) }
          await this.options.bindRequestDraftDecision?.({ kind: 'thread', ownerId: thread.id,
            providerId: requestDraftProvider(state.host, thread, state.configuration.provider), requestId: request.id, questions }, decisionId,
          request.questions?.length ? command.questionAnswers : { [request.id]: { optionIds: [command.answer] } })
        }
      }
      // A merge, close or auto-merge on a paired host goes with that host's confirmation receipt (#1691). Only the window's
      // press reaches this router, after the user's yes in its confirmation dialog, so this is the one place a receipt is
      // asked for, and the command that follows spends it at once. The window names the reading it showed, which the host
      // binds the receipt's head to; it never names a receipt, nor the head one holds, and the reading goes no further.
      let sent: AgentCommand = command
      if (command.type === 'git-pull-request-action') {
        const { confirmation: _named, matchHeadCommit: _head, readId, ...press } = command
        void _named; void _head
        sent = press
        const { action } = press
        if (connection.kind === 'remote' && needsConfirmationReceipt(action) && connection.confirmPullRequestAction) {
          const confirmation = await connection.confirmPullRequestAction({ threadId: press.threadId, url: press.url, action, ...(press.method ? { method: press.method } : {}),
            ...(readId ? { readId } : {}) })
          if (confirmation) sent = { ...press, confirmation }
        }
      }
      // A host from before continuing agents (#1028) would refuse the command as unknown; it is told why here instead.
      const result = startsThread(command) && connection.kind === 'remote' && connection.service.supportsThreadStarts !== true ? { error: THREAD_STARTS_UNSUPPORTED }
        // A host from before bringing changes back (#1030), or one whose Owl answer leaves it off, is told apart here too.
        : command.type === 'bring-changes-back' && connection.kind === 'remote' && connection.service.supportsBringBack !== true ? { error: BRING_BACK_INTERFACE_WORDS.unsupported() }
        : await (decisionId ? connection.service.command(command as AgentCommand, client, decisionId)
          : connection.service.command(sent, client))
      // Bringing changes back's own refusals arrive in English from this computer's workspace or a host; they are said
      // in the interface language here, and Git's words stay as Git wrote them.
      if (result.error && command.type === 'bring-changes-back') result.error = bringBackInInterfaceLanguage(result.error)
      if (!result.error && 'host' in result) commandResultHost = result.host
      if (result.error && startsThread(command)) { refused = true; inPlace = this.refusal(this.liveHostConnection(connection.hostId, connectionRun) ?? connection, result.error) }
      else if (result.error) {
        refused = true
        const hold = 'checkoutHold' in result ? result.checkoutHold : undefined
        if (hold) checkoutHold = hold.threadId === undefined ? {} : { threadId: hostEntityKey(connection.hostId, hold.threadId) }
        const unsupportedCompose = command.type === 'compose' && command.threadId !== undefined
          && connection.kind === 'remote' && (connection.service.supportsAtomicSend === false || connection.service.supportsDraftRevisions === false) && result.error === REMOTE_COMPOSE_UNSAVED
        const liveConnection = this.liveHostConnection(connection.hostId, connectionRun)
        const message = this.refusal(liveConnection ?? connection, result.error)
        // Compare what is visible now, after the reply. An intervening error or connection change wins.
        repeatedUnsupportedCompose = unsupportedCompose && liveConnection !== undefined && this.publishedNotice?.unsupportedComposeRun === connectionRun
          && this.publishedNotice?.message === message
        if (own || liveConnection === undefined) ownRefusal = message
        else this.notice = repeatedUnsupportedCompose ? this.publishedNotice : { message, ...(unsupportedCompose && connectionRun !== undefined ? { unsupportedComposeRun: connectionRun } : {}), ...(decisionId && answerTarget
          ? { answer: { hostId: connection.hostId, decisionId, target: answerTarget } } : {}) }
      }
    } catch (error) {
      releaseMarkedCascades()
      for (const undo of unmark) undo()
      if (windowRead(command) && droppedConnection(error)) return this.reply()
      // The host refused this action before dispatch. Return its account through the same state error
      // as a coordinator refusal, so a permission chip does not mistake it for a lost provider answer.
      // A dropped connection is still uncertain and must keep the renderer's recovery path.
      if (connection.kind !== 'remote' || !(error instanceof HostConnectionError) || error.code !== 'forbidden') throw error
      refused = true
      const liveConnection = this.liveHostConnection(connection.hostId, connectionRun)
      const message = this.refusal(liveConnection ?? connection, error.message)
      if (startsThread(command)) inPlace = message
      else if (own || liveConnection === undefined) ownRefusal = message
      else this.notice = { message }
    } finally {
      const live = this.liveHostConnection(connection.hostId, connectionRun)
      if (live && SELECTING_COMMANDS.has(command.type) && selections === this.selections) {
        if (!own) this.follow(live, { activeThreadId, activeProjectId })
        // A remote host moves its own selection for the popup's command too, as for any of this computer's. A window that
        // follows that host's selection keeps what it showed (ADR-0181).
        else if (live.kind === 'remote' && live.hostId === this.selectedHostId && this.selectedThreadId === undefined) this.moveTo(live.hostId, activeThreadId, activeProjectId)
      }
    }
    if (refused) for (const undo of unmark) undo()
    try {
      if (!refused && this.options.crossMachineWork === true && (command.type === 'settle-thread' || command.type === 'restore-thread' || command.type === 'settle-project' || command.type === 'restore-project')) {
        const postHost = commandResultHost ?? readView(connection.service).host
        this.seedObservedSettles(connection.hostId, postHost)
        const expectedSettled = command.type === 'settle-thread' || command.type === 'settle-project'
        for (const key of markedCascadeKeys) {
          const parsed = parseHostEntityKey(key)
          if (!parsed) continue
          const nowSettled = this.currentEffectiveSettledAt(parsed.hostId, parsed.id, parsed.hostId === connection.hostId ? postHost : undefined) !== null
          if (nowSettled === expectedSettled) this.deferredTransitions.delete(key)
        }
      }
      if (across && !refused && (command.type === 'interrupt' || command.type === 'settle-thread' || command.type === 'restore-thread')) {
        await this.cascadeAcross(command.type, across, connection, command.threadId, client, commandResultHost)
      } else if (projectAcross && !refused && (command.type === 'settle-project' || command.type === 'restore-project')) {
        await this.cascadeProjectAcross(command.type, projectAcross, connection, client, commandResultHost)
      }
    } finally {
      releaseMarkedCascades()
    }
    // Only while the window still shows what it did when the creation began: any other move meanwhile wins.
    // A client that keeps its own threads, such as the popup, opens nothing in the window (ADR-0181).
    const unmoved = client.keepsSelection !== true && selections === this.selections && this.selectedHostId === windowShowed.hostId && this.selectedThreadId === windowShowed.threadId
    if (command.type === 'create-thread' && command.threadId !== undefined && connection.kind === 'remote' && !refused && unmoved) {
      await this.openCreated(connection, command.threadId, client, connectionRun)
    }
    if (startsThread(command) && connection.kind === 'remote' && !refused && unmoved) await this.openCreated(connection, command.newThreadId, client, connectionRun)
    // A delete the host did not refuse deleted the thread: it answers an error for every thread it keeps.
    if (command.type === 'delete-thread' && connection.kind === 'remote' && !refused) {
      try { this.options.threadsDeleted?.([hostEntityKey(connection.hostId, command.threadId)]) } catch { /* Each listener keeps its own record. */ }
      // So does what its Settle did to its delegated threads elsewhere (#1316 part 3). This computer's own threads' go as
      // its coordinator deletes them, whoever asked (`onThreadsDeleted`).
      await this.cascadedSettles.forget(hostEntityKey(connection.hostId, command.threadId))
    }
    const shell = repeatedUnsupportedCompose ? this.reply() : this.emitted()
    // A settings save, or a command that named its host, may go to a host other than the selected one, so it answers with
    // its own outcome, never with the selected host's last error, which belongs to some other command (ADR-0074). Continue
    // as a thread answers in the agent's row with its own refusal alone (#1028), and so does the popup.
    const answered = own ? { ...shell, error: ownRefusal ?? inPlace ?? null }
      : ownRefusal !== undefined ? { ...shell, error: ownRefusal }
      : command.type === 'configure' || hostNamed ? { ...shell, error: refused ? this.notice?.message ?? null : null }
      : startsThread(command) ? { ...shell, error: inPlace ?? null } : shell
    return checkoutHold === undefined ? answered : { ...answered, checkoutHold }
  }
  private reachableHostConnection(hostId: string): DesktopHostConnection | undefined {
    const connection = this.hosts.get(hostId)?.connection
    return connection && !this.reconnecting.has(hostId) && connection.available?.() !== false ? connection : undefined
  }
  private buildCascadeBatch(state: AgentState = this.commandShell()): CascadeBatchSnapshot {
    return {
      projectSettled: this.projectSettledMap(state.host.projects),
      delegationChildren: buildDelegationChildren(state.host.threads),
    }
  }
  private projectSettledMap(projects: readonly Pick<AgentProject, 'id' | 'workspaceSettledAt'>[]): Map<string, string> {
    const map = new Map<string, string>()
    for (const project of projects) if (project.workspaceSettledAt) map.set(project.id, project.workspaceSettledAt)
    return map
  }
  private maybeScheduleReconcile(available: boolean): void {
    if (this.options.crossMachineWork === true && this.hosts.size >= 2 && available) this.scheduleReconcileSettles()
  }
  private markActiveCascade(key: string): void { this.activeCascades.set(key, (this.activeCascades.get(key) ?? 0) + 1) }
  private dispatchSettleTransition(parentKey: string, transition: SettleTransition, client: ClientIdentity, batch?: CascadeBatchSnapshot): void {
    if (transition.beforeSettledAt === null && transition.afterSettledAt !== null) {
      void this.enqueueCascade(parentKey, waited => this.runSettleCascade(parentKey, 'settle', {
        beforeSettledAt: null, afterSettledAt: transition.afterSettledAt, client, ...(!waited && batch ? { batch } : {}),
      }))
    } else if (transition.beforeSettledAt !== null && transition.afterSettledAt === null) {
      void this.enqueueCascade(parentKey, waited => this.runSettleCascade(parentKey, 'restore', {
        beforeSettledAt: transition.beforeSettledAt, afterSettledAt: null, client, ...(!waited && batch ? { batch } : {}),
      }))
    } else if (transition.beforeSettledAt !== transition.afterSettledAt) {
      this.maybeScheduleReconcile(true)
    }
  }
  private unmarkActiveCascade(key: string): void {
    const count = (this.activeCascades.get(key) ?? 0) - 1
    if (count > 0) { this.activeCascades.set(key, count); return }
    this.activeCascades.delete(key)
    const deferred = this.deferredTransitions.get(key)
    if (!deferred) return
    this.deferredTransitions.delete(key)
    if (this.disposed || this.hosts.size < 2) return
    this.dispatchSettleTransition(key, deferred, desktopWindowClient())
  }
  private enqueueCascade(parentKey: string, task: (waited: boolean) => Promise<void>): Promise<void> {
    const existing = this.cascadeLanes.get(parentKey)
    const waited = existing !== undefined
    const previous = existing ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(() => this.disposed ? undefined : task(waited))
    const settled = run.catch(() => undefined).finally(() => {
      if (this.cascadeLanes.get(parentKey) === settled) this.cascadeLanes.delete(parentKey)
    })
    this.cascadeLanes.set(parentKey, settled)
    return run
  }
  /** Seeds per-host settlement tracking (IDs and stamps only, never copying thread arrays). */
  private seedObservedSettles(hostId: string, host: AgentState['host']): void {
    const settledById = new Map<string, string>()
    const knownIds = new Set<string>()
    for (const thread of host.threads) {
      knownIds.add(thread.id)
      const stamp = stampOrNull(thread.workspaceSettledAt)
      if (stamp !== null) settledById.set(thread.id, stamp)
    }
    this.observedSettles.set(hostId, {
      host,
      threadsRef: host.threads,
      projectsRef: host.projects,
      settledById,
      knownIds,
      projects: this.projectSettledMap(host.projects),
    })
  }
  /**
   * Watches a host's state updates for any thread or project settlement transition (Watcher, auto-settle, phone, new-work
   * reopen, Council, thread moves) and routes them through the one cross-machine cascade owner (#1726). On streaming
   * updates it reads only the positions `threadsReplacedSince` reports (reusing the plain array already projected by
   * `emit()` when available), doing O(1) work and zero array copies.
   */
  private observeHostSettleChanges(hostId: string, state: AgentState): void {
    if (this.disposed) return
    const prev = this.observedSettles.get(hostId)
    if (!prev) { this.seedObservedSettles(hostId, state.host); return }
    const projectsChanged = state.host.projects !== prev.projectsRef
    if (state.host.threads === prev.threadsRef && !projectsChanged) return
    const built = this.built.get(hostId)
    const sourceThreads = built && built.projection.input.host === state.host && built.projection.threads.length === state.host.threads.length
      ? built.projection.threads : state.host.threads
    const transitions: { readonly parentKey: string; readonly beforeSettledAt: string | null; readonly afterSettledAt: string | null }[] = []
    const replaced = !projectsChanged ? threadsReplacedSince(state.host, prev.host) : undefined
    if (replaced !== undefined) {
      for (const index of replaced) {
        const after = sourceThreads[index]
        if (!after) continue
        const prevOwn = prev.settledById.get(after.id) ?? null
        const nextOwn = stampOrNull(after.workspaceSettledAt)
        if (nextOwn !== null) prev.settledById.set(after.id, nextOwn); else prev.settledById.delete(after.id)
        const projectStamp = prev.projects.get(after.projectId) ?? null
        const beforeSettledAt = prevOwn ?? projectStamp
        const afterSettledAt = nextOwn ?? projectStamp
        if (prev.knownIds.has(after.id) && beforeSettledAt !== afterSettledAt) {
          transitions.push({ parentKey: hostEntityKey(hostId, after.id), beforeSettledAt, afterSettledAt })
        }
        prev.knownIds.add(after.id)
      }
      prev.host = state.host
      prev.threadsRef = state.host.threads
    } else {
      const nextProjects = projectsChanged ? this.projectSettledMap(state.host.projects) : prev.projects
      const nextSettledById = new Map<string, string>()
      const nextKnownIds = new Set<string>()
      for (const after of sourceThreads) {
        nextKnownIds.add(after.id)
        const nextOwn = stampOrNull(after.workspaceSettledAt)
        if (nextOwn !== null) nextSettledById.set(after.id, nextOwn)
        if (!prev.knownIds.has(after.id)) continue
        const prevOwn = prev.settledById.get(after.id) ?? null
        const beforeSettledAt = prevOwn ?? (prev.projects.get(after.projectId) ?? null)
        const afterSettledAt = nextOwn ?? (nextProjects.get(after.projectId) ?? null)
        if (beforeSettledAt !== afterSettledAt) {
          transitions.push({ parentKey: hostEntityKey(hostId, after.id), beforeSettledAt, afterSettledAt })
        }
      }
      prev.host = state.host
      prev.threadsRef = state.host.threads
      prev.projectsRef = state.host.projects
      prev.settledById = nextSettledById
      prev.knownIds = nextKnownIds
      prev.projects = nextProjects
    }
    if (!transitions.length || this.hosts.size < 2) return
    const client = desktopWindowClient()
    let batch: CascadeBatchSnapshot | undefined
    for (const transition of transitions) {
      if (this.activeCascades.has(transition.parentKey)) {
        const existing = this.deferredTransitions.get(transition.parentKey)
        this.deferredTransitions.set(transition.parentKey, {
          beforeSettledAt: existing ? existing.beforeSettledAt : transition.beforeSettledAt,
          afterSettledAt: transition.afterSettledAt,
        })
        continue
      }
      batch ??= this.buildCascadeBatch()
      if (delegatedElsewhereFrom(batch.delegationChildren, transition.parentKey, batch.projectSettled).length === 0
        && this.cascadedSettles.of(transition.parentKey) === undefined) continue
      this.dispatchSettleTransition(transition.parentKey, transition, client, batch)
    }
  }
  /** Coalesces reconnect reconciliation across simultaneous host adds/reconnects (ADR-0081, #1726). */
  private scheduleReconcileSettles(): void {
    if (this.disposed || this.reconcileScheduled || this.options.crossMachineWork !== true) return
    this.reconcileScheduled = true
    queueMicrotask(() => {
      this.reconcileScheduled = false
      if (!this.disposed && this.options.crossMachineWork === true && this.hosts.size >= 2) void this.reconcileCrossMachineSettles()
    })
  }
  /**
   * On connect or reconnect, reconciles cross-machine children of settled parents (settling unreached `left` entries and
   * settles that happened while disconnected when the child has no newer activity past clock skew) and restores children of
   * parents that were reopened while disconnected (#1726, ADR-0081).
   */
  private async reconcileCrossMachineSettles(): Promise<void> {
    if (this.disposed || this.options.crossMachineWork !== true || this.hosts.size < 2) return
    const state = this.commandShell()
    const threads = state.host.threads
    const batch = this.buildCascadeBatch(state)
    const { projectSettled, delegationChildren } = batch
    // Collect only parents that actually have a cross-machine child, so hosts with no cross-machine delegation do nothing.
    const crossParents = new Set<string>()
    const byId = new Map<string, AgentThread>()
    for (const thread of threads) byId.set(thread.id, thread)
    for (const thread of threads) {
      if (!thread.delegatedBy) continue
      const childHost = parseHostEntityKey(thread.id)?.hostId
      let cursor = thread.delegatedBy
      const seen = new Set<string>([thread.id])
      for (let hop = 0; hop < DELEGATION_LEVELS_MAX && cursor && !seen.has(cursor); hop++) {
        seen.add(cursor)
        const parentHost = parseHostEntityKey(cursor)?.hostId
        if (childHost && parentHost && childHost !== parentHost) crossParents.add(cursor)
        const parent = byId.get(cursor)
        if (!parent?.delegatedBy) break
        cursor = parent.delegatedBy
      }
    }
    if (!crossParents.size) return
    const client = desktopWindowClient()
    const tasks: Promise<void>[] = []
    for (const parentKey of crossParents) {
      if (this.activeCascades.has(parentKey)) continue
      const parent = byId.get(parentKey)
      if (!parent) continue
      const parentSettledAt = effectiveSettledAt(parent, projectSettled.get(parent.projectId))
      const record = this.cascadedSettles.of(parentKey)
      if (parentSettledAt !== null) {
        const elsewhere = delegatedElsewhereFrom(delegationChildren, parentKey, projectSettled)
        const hasCandidate = elsewhere.some(child => this.reachableHostConnection(child.hostId) !== undefined && isReconcileSettleCandidate(child, parentSettledAt, record))
        const hasReachableLeft = record !== undefined && record.left.size > 0
          && elsewhere.some(child => this.reachableHostConnection(child.hostId) !== undefined && record.left.has(child.key))
        const needsStampRecord = elsewhere.some(child => this.reachableHostConnection(child.hostId) !== undefined) && record?.parentSettledAt !== parentSettledAt
        if (!hasCandidate && !hasReachableLeft && !needsStampRecord) continue
        tasks.push(this.enqueueCascade(parentKey, waited => this.runSettleCascade(parentKey, 'settle', {
          beforeSettledAt: parentSettledAt, afterSettledAt: parentSettledAt, client, reconcile: true, ...(!waited ? { batch } : {}),
        })))
      } else if (record !== undefined) {
        tasks.push(this.enqueueCascade(parentKey, waited => this.runSettleCascade(parentKey, 'restore', {
          beforeSettledAt: record.parentSettledAt ?? null, afterSettledAt: null, client, reconcile: true, ...(!waited ? { batch } : {}),
        })))
      }
    }
    if (tasks.length) await Promise.all(tasks)
  }
  /**
   * The thread the window names on `hostId`, as the window last showed it, with its delegated threads, both levels, that its
   * own machine's cascade does not reach (`delegatedElsewhere`, #1316 part 3). Read in place without copying.
   */
  private delegatedAcross(hostId: string, threadId: string): { readonly settledAt: string | null; readonly elsewhere: readonly DelegatedElsewhere[] } {
    const key = hostEntityKey(hostId, threadId), state = this.commandShell()
    const threads = state.host.threads, projectSettled = this.projectSettledMap(state.host.projects)
    const parent = threads.find(thread => thread.id === key)
    return {
      settledAt: parent ? effectiveSettledAt(parent, projectSettled.get(parent.projectId)) : null,
      elsewhere: delegatedElsewhere(threads, key, projectSettled),
    }
  }
  /** Threads in `projectId` on `hostId` whose own `workspaceSettledAt` is unset and that have cross-machine children. */
  private projectThreadsAcross(hostId: string, projectId: string): ProjectThreadAcross[] {
    const projectKey = hostEntityKey(hostId, projectId)
    const state = this.commandShell()
    const threads = state.host.threads
    const { projectSettled, delegationChildren } = this.buildCascadeBatch(state)
    const projectStamp = projectSettled.get(projectKey) ?? null
    const result: ProjectThreadAcross[] = []
    for (const thread of threads) {
      if (thread.projectId !== projectKey || thread.workspaceSettledAt) continue
      const elsewhere = delegatedElsewhereFrom(delegationChildren, thread.id, projectSettled)
      if (!elsewhere.length) continue
      const parsed = parseHostEntityKey(thread.id)
      if (!parsed || parsed.hostId !== hostId) continue
      result.push({
        key: thread.id,
        threadId: parsed.id,
        settledAt: projectStamp,
      })
    }
    return result
  }
  private currentEffectiveSettledAt(hostId: string, threadId: string, hostOverride?: AgentState['host']): string | null {
    const host = hostOverride ?? (() => {
      const connection = this.hosts.get(hostId)?.connection
      return connection ? readView(connection.service).host : undefined
    })()
    if (!host) return null
    const thread = host.threads.find(item => item.id === threadId)
    if (!thread) return null
    const project = host.projects.find(item => item.id === thread.projectId)
    return effectiveSettledAt(thread, project)
  }
  private async cascadeProjectAcross(type: 'settle-project' | 'restore-project', items: readonly ProjectThreadAcross[],
    connection: DesktopHostConnection, client: ClientIdentity, commandResultHost?: AgentState['host']): Promise<void> {
    if (!items.length) return
    const settle = type === 'settle-project'
    const sharedLeft = new LeftTally()
    const batch = this.buildCascadeBatch()
    await Promise.all(items.map(item => this.enqueueCascade(item.key, waited => this.runSettleCascade(item.key, settle ? 'settle' : 'restore', {
      beforeSettledAt: item.settledAt,
      afterSettledAt: settle ? this.currentEffectiveSettledAt(connection.hostId, item.threadId, commandResultHost) : null,
      client,
      notice: sharedLeft,
      ...(!waited ? { batch } : {}),
    }))))
    const counts = sharedLeft.counts()
    if (counts.length) this.notice = { message: settle ? settleLeftWords(counts) : restoreLeftWords(counts) }
  }
  /**
   * After Stop, Settle or Restore of a thread went through (#1316 part 3, #1726, Owl `cross-machine-work`). Stop: the
   * thread's delegation stops those on other machines through its own asks there, so here the window is told which working
   * ones it could not reach, by machine, and, for a thread on this computer, which its cancels did not see stop once they
   * answer. Settle and Restore delegate to `runSettleCascade`, the single authoritative cross-machine cascade owner.
   */
  private async cascadeAcross(type: 'interrupt' | 'settle-thread' | 'restore-thread', across: { readonly settledAt: string | null; readonly elsewhere: readonly DelegatedElsewhere[] },
    connection: DesktopHostConnection, threadId: string, client: ClientIdentity, commandResultHost?: AgentState['host']): Promise<void> {
    if (type === 'interrupt') {
      const away = new LeftTally(), unconfirmed = new LeftTally()
      const name = (hostId: string, saved?: string): string => this.hosts.get(hostId)?.connection.name ?? saved ?? t`Remote host`
      for (const child of across.elsewhere) if (child.running && !this.reachableHostConnection(child.hostId)) away.add(child.hostId, name(child.hostId), child.key)
      const said = stopLeftWords(away, unconfirmed)
      const notice = said === undefined ? undefined : { message: said }
      if (notice) this.notice = notice
      // What the thread's own delegation did not see stop comes after, once each cancel it sent has answered or been lost.
      const later = connection.kind === 'local' ? this.options.stopsLeft?.(threadId) : undefined
      if (later) void later.then(left => {
        left.forEach((item, index) => {
          const machine = item.hostId ?? `\n${item.machine}`, key = item.hostId !== undefined && item.thread !== undefined ? hostEntityKey(item.hostId, item.thread) : `${machine}\n${index}`
          const named = item.hostId === undefined ? item.machine : name(item.hostId, item.machine)
          // A cancel that went stays unconfirmed, though its machine has gone since: it may have stopped the thread.
          if (item.reason === 'away') away.add(machine, named, key)
          else if (!away.holds(machine, key)) unconfirmed.add(machine, named, key)
        })
        const message = stopLeftWords(away, unconfirmed)
        // A notice another command set since, waiting on an answer or a compose, is not replaced.
        if (message === undefined || message === said || this.notice !== notice && (this.notice?.answer !== undefined || this.notice?.unsupportedComposeRun !== undefined)) return
        this.notice = { message }
        this.emit()
      }, () => undefined)
      return
    }
    const parent = hostEntityKey(connection.hostId, threadId)
    const settle = type === 'settle-thread'
    const afterSettledAt = settle ? this.currentEffectiveSettledAt(connection.hostId, threadId, commandResultHost) : null
    await this.enqueueCascade(parent, () => this.runSettleCascade(parent, settle ? 'settle' : 'restore', {
      beforeSettledAt: across.settledAt,
      afterSettledAt,
      client,
      notice: 'own',
    }))
  }
  /**
   * The single authoritative cross-machine Settle/Restore cascade (#1316 part 3, #1726), shared by window commands,
   * state-change observation (Watcher, auto-settle, phone, new-work reopen, Council, thread moves), and reconnect
   * reconciliation. Always serialized per `parent` via `enqueueCascade`, and reads delegated children fresh whenever a
   * prior cascade ran ahead of it on the lane (or when no batch snapshot is supplied).
   */
  private async runSettleCascade(parent: string, mode: 'settle' | 'restore', options: {
    readonly beforeSettledAt: string | null
    readonly afterSettledAt: string | null
    readonly client: ClientIdentity
    /** `'own'` sets `this.notice` on unreached children; a `LeftTally` accumulates into a shared project notice; absent is quiet. */
    readonly notice?: 'own' | LeftTally
    readonly reconcile?: boolean
    /** Prebuilt snapshot shared across a multi-parent batch when this parent's lane was idle. */
    readonly batch?: CascadeBatchSnapshot
  }): Promise<void> {
    if (this.disposed) return
    const parsedParent = parseHostEntityKey(parent)
    const elsewhere = options.batch
      ? delegatedElsewhereFrom(options.batch.delegationChildren, parent, options.batch.projectSettled)
      : (parsedParent ? this.delegatedAcross(parsedParent.hostId, parsedParent.id).elsewhere : [])
    const record = this.cascadedSettles.of(parent)
    // Each delegated thread elsewhere by its key, read once, so what follows does no more work than there are threads.
    const children = new Map(elsewhere.map(child => [child.key, child] as const))
    const shown = (keys: Iterable<string>, wanted: (child: DelegatedElsewhere) => boolean): DelegatedElsewhere[] => {
      const found: DelegatedElsewhere[] = []
      for (const key of keys) { const child = children.get(key); if (child && wanted(child)) found.push(child) }
      return found
    }
    const settle = mode === 'settle'
    const reconcile = options.reconcile === true
    let targets: DelegatedElsewhere[]
    if (settle) {
      if (reconcile) {
        targets = elsewhere.filter(child => isReconcileSettleCandidate(child, options.afterSettledAt, record))
      } else {
        // Settle: as the thread goes from open to settled, each open one elsewhere; once settled, those an earlier Settle of
        // it never got a settle to that are still open, so none is left open behind it.
        targets = options.beforeSettledAt === null
          ? elsewhere.filter(child => child.settledAt === null && !child.projectSettled)
          : shown(record?.left ?? [], child => child.settledAt === null && !child.projectSettled)
      }
    } else {
      // Restore: only those its Settle settled, and those whose settle's answer was lost, still settled with it (matching
      // either the exact stamp recorded at cascade time or the cross-machine skew window). For a pre-#1726 record on disk
      // that has no `parentSettledAt` or `settledStamps` and no `beforeSettledAt` (reopened while disconnected), keys in
      // `record.settled` are known to have been settled by Sotto's cascade and restore while still settled.
      const restoreAnchor = options.beforeSettledAt ?? record?.parentSettledAt ?? null
      targets = record === undefined ? [] : shown(new Set([...record.settled, ...record.uncertain]), child => {
        if (childSettledWithParent(restoreAnchor, child.settledAt, record.settledStamps?.get(child.key))) return true
        return reconcile && restoreAnchor === null && record.settled.has(child.key) && child.settledAt !== null
      })
    }
    if (!targets.length) {
      if (record === undefined) {
        if (!settle || !options.afterSettledAt || !elsewhere.length) return
      } else if (settle && reconcile) {
        const hasReachableLeft = [...record.left].some(key => {
          const child = children.get(key)
          return child !== undefined && this.reachableHostConnection(child.hostId) !== undefined
        })
        if (record.parentSettledAt === options.afterSettledAt && !hasReachableLeft) return
      }
    }
    const type = settle ? 'settle-thread' : 'restore-thread'
    const left = options.notice instanceof LeftTally ? options.notice : new LeftTally()
    const moved = new Set<string>(), lost = new Set<string>()
    const movedStamps = new Map<string, string>()
    await Promise.all(targets.map(async child => {
      const there = this.reachableHostConnection(child.hostId)
      let outcome: 'moved' | 'left' | 'lost' = 'left'
      let stamped: string | undefined
      if (there) {
        this.markActiveCascade(child.key)
        try {
          const result = await there.service.command({ type, threadId: child.id }, options.client)
          if (!result.error) {
            outcome = 'moved'
            if (this.options.crossMachineWork === true) {
              const postHost = result.host ?? readView(there.service).host
              this.seedObservedSettles(child.hostId, postHost)
              const nowSettled = this.currentEffectiveSettledAt(child.hostId, child.id, postHost) !== null
              if (nowSettled === settle) this.deferredTransitions.delete(child.key)
            }
            if (settle) {
              const rawStamp = result.host.threads.find(item => item.id === child.id)?.workspaceSettledAt
                ?? readView(there.service).host.threads.find(item => item.id === child.id)?.workspaceSettledAt
              if (typeof rawStamp === 'string' && rawStamp.length > 0) stamped = rawStamp
            }
          }
        }
        // A host's refusal moved nothing, and nor did a request that never left this computer; an answer lost on the way, once
        // the request went, may have moved it.
        catch (error) {
          const went = error instanceof HostRequestUnanswered ? error.stage !== 'unsent' : !(error instanceof HostConnectionError) || error.code === 'disconnected'
          outcome = there.kind === 'remote' && went ? 'lost' : 'left'
        } finally {
          this.unmarkActiveCascade(child.key)
        }
      }
      if (outcome === 'moved') {
        moved.add(child.key)
        if (stamped !== undefined) movedStamps.set(child.key, stamped)
        return
      }
      if (outcome === 'lost') lost.add(child.key)
      left.add(child.hostId, this.hosts.get(child.hostId)?.connection.name ?? t`Remote host`, child.key)
    }))
    if (options.notice === 'own') {
      const counts = left.counts()
      if (counts.length) this.notice = { message: settle ? settleLeftWords(counts) : restoreLeftWords(counts) }
    }
    if (!settle) {
      // Keep targets whose host was away or refused, AND any recorded child whose host has not yet connected (so it is not
      // in `children` yet), so reconnect reconciliation restores them once that host returns; drop the record once every
      // settled/uncertain child has been restored (or is no longer settled with the parent / deleted on a connected host).
      const remainingSettled = new Set<string>(), remainingUncertain = new Set<string>()
      for (const child of targets) {
        if (moved.has(child.key)) continue
        if (lost.has(child.key) || record?.uncertain.has(child.key)) remainingUncertain.add(child.key)
        else remainingSettled.add(child.key)
      }
      if (record) {
        const keepAbsentOnDisconnectedHost = (key: string): boolean => {
          if (children.has(key)) return false
          const parsed = parseHostEntityKey(key)
          return parsed !== null && this.reachableHostConnection(parsed.hostId) === undefined
        }
        for (const key of record.settled) if (keepAbsentOnDisconnectedHost(key)) remainingSettled.add(key)
        for (const key of record.uncertain) if (keepAbsentOnDisconnectedHost(key)) remainingUncertain.add(key)
      }
      if (remainingSettled.size || remainingUncertain.size) {
        const keptStamps = new Map<string, string>()
        if (record?.settledStamps) {
          for (const [key, stamp] of record.settledStamps) {
            if (remainingSettled.has(key) || remainingUncertain.has(key)) keptStamps.set(key, stamp)
          }
        }
        const anchor = options.beforeSettledAt ?? record?.parentSettledAt
        await this.cascadedSettles.keep(parent, {
          settled: remainingSettled,
          left: new Set(),
          uncertain: remainingUncertain,
          ...(anchor ? { parentSettledAt: anchor } : {}),
          ...(keptStamps.size ? { settledStamps: keptStamps } : {}),
        })
      } else {
        await this.cascadedSettles.forget(parent)
      }
      return
    }
    // What this Settle settled joins what an earlier one did. One whose answer was lost is kept apart: its Restore brings it
    // back only if it is seen settled with the thread, and no Settle sends it again. One that was never sent a settle stays
    // to be tried again, unless it has been settled since (or skipped on reconnect because it has newer/running work): that
    // settle is someone else's, so it keeps its own and leaves the record. On a fresh Settle, keys an earlier record still
    // owes a Restore (not re-targeted now and either absent or still settled with that earlier settle) survive so a later
    // Restore still brings them back once their host returns.
    const targetedKeys = new Set(targets.map(child => child.key))
    const freshSettle = options.beforeSettledAt === null && !reconcile
    const settled = new Set<string>(moved), uncertain = new Set<string>(lost), leftToRetry = new Set<string>()
    const settledStamps = new Map<string, string>()
    if (record) {
      const keepPrior = (key: string): boolean => {
        if (targetedKeys.has(key)) return false
        if (!freshSettle) return true
        const child = children.get(key)
        if (!child) return true
        return childSettledWithParent(record.parentSettledAt, child.settledAt, record.settledStamps?.get(key))
      }
      const priorStampOf = (key: string): string | undefined => {
        const stored = record.settledStamps?.get(key)
        if (stored !== undefined) return stored
        const childStamp = children.get(key)?.settledAt ?? null
        return childStamp !== null && settledWithParent(record.parentSettledAt, childStamp) ? childStamp : undefined
      }
      for (const key of record.settled) {
        if (!keepPrior(key)) continue
        settled.add(key)
        const stamp = priorStampOf(key)
        if (stamp !== undefined) settledStamps.set(key, stamp)
      }
      for (const key of record.uncertain) {
        if (!keepPrior(key) || settled.has(key)) continue
        uncertain.add(key)
        const stamp = priorStampOf(key)
        if (stamp !== undefined) settledStamps.set(key, stamp)
      }
      if (!freshSettle) {
        for (const key of record.left) {
          const child = children.get(key)
          if (!child || (reconcile && !this.reachableHostConnection(child.hostId))) leftToRetry.add(key)
        }
      }
    }
    for (const child of targets) if (!moved.has(child.key) && !lost.has(child.key)) leftToRetry.add(child.key)
    for (const [key, stamp] of movedStamps) if (settled.has(key)) settledStamps.set(key, stamp)
    const parentSettledAt = options.afterSettledAt ?? record?.parentSettledAt
    if (settled.size || uncertain.size || leftToRetry.size || (parentSettledAt !== undefined && elsewhere.length > 0)) {
      await this.cascadedSettles.keep(parent, {
        settled,
        left: leftToRetry,
        uncertain,
        ...(parentSettledAt ? { parentSettledAt } : {}),
        ...(settledStamps.size ? { settledStamps } : {}),
      })
    } else await this.cascadedSettles.forget(parent)
  }
  /** A clearing or deleting command's answer (ADR-0140): the shell as it is now, built only when one answers, with its outcome. */
  private answer(outcome: Partial<AgentState>, withoutHistory = false): AgentState {
    // Numbered as sent: without its history the answer has a `host` of its own, which is what its revision is kept by (#306).
    const shell = this.commandShell()
    return this.numbered({ ...withoutHistory ? agentShell(shell) : shell, ...outcome })
  }
  /**
   * Clear now (ADR-0140): this computer's own settled threads, listed or cleared by its own coordinator, with every thread ID
   * in the answer as this window's key. Threads the window names on another host are not this computer's and are left.
   */
  private async clearLocalThreads(input: unknown, client: ClientIdentity): Promise<AgentState> {
    const local = [...this.hosts.values()].find(entry => entry.connection.kind === 'local')?.connection
    if (!local) return this.answer({ error: t`This computer runs no threads of its own here, so there is nothing to clear. Nothing was deleted.` })
    const command = agentCommandSchema.parse(mapHostReferences(input, id => { const key = parseHostEntityKey(id); return key?.hostId === local.hostId ? key.id : id }))
    if (command.type !== 'preview-clear-threads' && command.type !== 'clear-threads') throw new Error(t`This clear could not be read. Nothing was deleted.`)
    const result = await local.service.command(command, client)
    this.emit()
    const keyed = (id: string): string => hostEntityKey(local.hostId, id)
    return this.answer({ error: result.error,
      ...(result.notice ? { notice: result.notice } : {}),
      ...(result.threadClearPreview ? { threadClearPreview: mapHostReferences(result.threadClearPreview, keyed) } : {}),
      ...(result.threadClearResult ? { threadClearResult: mapHostReferences(result.threadClearResult, keyed) } : {}) }, true)
  }
  /** Refuses, before it is sent, a command that chooses, owns or would enumerate a held provider on that host. */
  private refuseHeld(command: AgentCommand, connection: DesktopHostConnection): void {
    if (!this.held.size) return
    const held = heldProviderRefusedBy(command, this.held, commandView(connection.service).host)
    if (held) throw new Error(heldProviderRefusal(held))
  }
  /** The host a command's references name, or the selected host, and the command in that host's own IDs. */
  /** This desktop's branch moves (#1033), present only while Work across machines is on: main gives them once, at start. */
  private branchMoves: Pick<DesktopBranchMoves, 'forStart'> | undefined
  useBranchMoves(moves: Pick<DesktopBranchMoves, 'forStart'>): void { this.branchMoves = moves }
  /**
   * The first half of bringing changes back from a child whose worktree was made from the branch of a thread on another
   * machine (#1030): the child's committed branch moves into that machine's project as a branch move (ADR-0105), and the
   * command goes on to that machine's host for the thread it began from, naming the move. Undefined for any other child,
   * which its own host brings back; a refusal says what happened, and that nothing changed.
   */
  private async bringBackAcross(connection: DesktopHostConnection, command: Extract<AgentCommand, { type: 'bring-changes-back' }>):
    Promise<{ readonly connection: DesktopHostConnection; readonly run: number | undefined; readonly command: AgentCommand } | { readonly error: string } | undefined> {
    // Read as published, without copying: a press reads two threads' records and nothing else.
    const child = readView(connection.service).host.threads.find(thread => thread.id === command.threadId)
    const made = child?.worktree?.madeFrom
    if (!child || made?.host === undefined || made.host === connection.hostId) return undefined
    const moves = this.branchMoves
    if (!moves) return { error: BRING_BACK_INTERFACE_WORDS.off() }
    const here = [...this.hosts.values()].find(item => item.connection.kind === 'local')?.connection.hostId
    // Only the desktop that started the worker brings it back (Zach, October 23); a record that names none, none does.
    if (here === undefined || made.by !== here) return { error: BRING_BACK_INTERFACE_WORDS.otherDesktop() }
    const hostEntry = this.hosts.get(made.host)
    const entry = hostEntry?.connection
    const run = hostEntry?.run
    if (!entry || entry.available?.() === false || this.reconnecting.has(made.host)) return { error: BRING_BACK_INTERFACE_WORDS.notConnected(entry?.name ?? t`The machine it began on`) }
    if (entry.kind === 'remote' && entry.service.supportsBringBack !== true) return { error: BRING_BACK_INTERFACE_WORDS.unsupported() }
    const parent = readView(entry.service).host.threads.find(thread => thread.id === made.thread)
    const target = child.worktree?.baseBranch ?? incomingRefBranch(child.worktree?.incomingRef)
    if (!parent || !target) return { error: BRING_BACK_INTERFACE_WORDS.noTarget() }
    // The child's branch is read as it stands, so the child must be at rest, as a Git action on its own machine asks.
    if (child.status === 'running' || child.requests.length > 0) return { error: t`Wait for this thread to finish its turn, then bring its changes back. Nothing changed.` }
    const moveId = randomUUID()
    const moved = await moves.forStart({ from: { hostId: connection.hostId, threadId: child.id }, to: { hostId: made.host, projectId: parent.projectId }, here, moveId, snapshot: false })
    if (moved.type === 'refused') return { error: bringBackMoveRefused(moved, target, child.worktree?.git?.branch ?? child.worktree?.branch ?? t({ message: 'This branch', comment: 'Stands in for a branch name at the start of a sentence, when the branch is unknown.' })) }
    return { connection: entry, run, command: { type: 'bring-changes-back', threadId: parent.id, actionId: command.actionId,
      ...command.mergeCommit ? { mergeCommit: command.mergeCommit } : {}, away: { moveId, from: hostEntityKey(connection.hostId, child.id), target } } }
  }
  private route(input: unknown): { connection: DesktopHostConnection; command: AgentCommand; hostNamed?: true } {
    const references = new Set<string>()
    mapHostReferences(input, value => { const key = parseHostEntityKey(value); if (key) references.add(key.hostId); return value })
    if (references.size > 1) throw new Error(t`This action includes items from different hosts. Select items from one host.`)
    const command = agentCommandSchema.parse(mapHostReferences(input, id => parseHostEntityKey(id)?.id ?? id))
    const named = heldProviderOfCommand(command, this.held)
    if (named) throw new Error(heldProviderRefusal(named))
    // Antigravity's key is this computer's alone (ADR-0212): it goes to this computer's own host whichever host is selected,
    // and nowhere when this computer runs none, so it never crosses a host's socket.
    if (command.type === 'credential' && command.slot === 'antigravity') {
      const local = [...this.hosts.values()].find(entry => entry.connection.kind === 'local')?.connection
      if (!local) throw new Error(t`Antigravity’s key is kept on this computer, which is not running its own threads. Nothing was saved.`)
      return { connection: local, command }
    }
    // Watcher's own questions are this computer's (#2228): its Watcher keeps them and its coordinator takes their answers.
    // The card names Watcher's thread without a host, so the selected host would otherwise get the answer, and refuse it.
    // A card that names another host is that host's own, and goes there as before.
    if (command.type === 'answer' && isWatcherQuestionRequest(command.requestId)) {
      const local = [...this.hosts.values()].find(entry => entry.connection.kind === 'local')?.connection
      if (!local && references.size === 0) throw new Error(t`Watcher’s questions are kept on this computer, which is not running its own threads. Nothing was sent. Turn on Run the local host in Settings > Hosts & phones, restart Sotto and answer again.`)
      if (local && (references.size === 0 || references.has(local.hostId))) {
        this.refuseHeld(command, local)
        if (!this.watcherAvailable(local, command.threadId)) throw new Error(watcherDisabledWords())
        return { connection: local, command }
      }
    }
    if (command.type === 'configure') {
      const routed = this.configurationRoute(command)
      this.refuseHeld(routed.command, routed.connection)
      return routed
    }
    // Update all names the machine whose clients it updates, which need not be the selected one (ADR-0077), and
    // Settings > Providers names this computer for its own clients.
    if (HOST_NAMED_COMMANDS.has(command.type) && 'hostId' in command && command.hostId !== undefined) {
      const { hostId, ...forwarded } = command
      const named = this.hosts.get(hostId)?.connection
      if (!named) throw new Error(t`This host is not connected. Connect it in Settings > Hosts & phones, then try again. Nothing was changed.`)
      this.refuseHeld(forwarded, named)
      return { connection: named, command: forwarded, hostNamed: true }
    }
    const hostId = [...references][0] ?? this.selectedHostId
    const { connection } = this.target(hostId ? hostEntityKey(hostId, '_') : undefined)
    this.refuseHeld(command, connection)
    const threadId = 'threadId' in command ? command.threadId ?? undefined : command.type === 'send' ? command.draft?.threadId : undefined
    const view = command.type === 'send' || command.type === 'compose' ? commandView(connection.service) : undefined
    const defaultThread = view ? view.draftThreadId ?? view.activeThreadId ?? undefined : undefined
    if (!this.watcherAvailable(connection, threadId ?? defaultThread)) throw new Error(watcherDisabledWords())
    if (this.options.owletsEnabled !== true && (command.type === 'create-owlet' || command.type === 'set-owlet'
      || threadId !== undefined && this.heldOwlets.has(`${connection.hostId} ${threadId}`))) throw new Error(owletsHeldWords())
    return { connection, command }
  }
  /**
   * Where a settings patch goes (ADR-0074). New-thread defaults alone go to this computer's own host, since they are
   * this computer's and apply on every host; anything else goes to the host the patch names, or the selected one.
   * The host's ID is read here and never sent on.
   */
  private configurationRoute(command: Extract<AgentCommand, { type: 'configure' }>): { connection: DesktopHostConnection; command: AgentCommand } {
    const { hostId, ...forwarded } = command
    const keys = Object.keys(command.patch)
    const local = [...this.hosts.values()].find(entry => entry.connection.kind === 'local')?.connection
    if (local && keys.length > 0 && keys.every(key => (NEW_THREAD_DEFAULT_FIELDS as readonly string[]).includes(key))) return { connection: local, command: forwarded }
    if (hostId === undefined) return { connection: this.target().connection, command: forwarded }
    const named = this.hosts.get(hostId)?.connection
    if (!named) throw new Error(t`This host is not connected. Connect it in Settings > Hosts & phones, then try again. Nothing was changed.`)
    return { connection: named, command: forwarded }
  }
  /**
   * This computer's own new-thread defaults over another selected host's, so Settings shows and New thread uses the
   * same ones on every host. The model is resolved here from this computer's own settings and accounts, chosen or
   * inherited, and the window takes it as it is: empty means this computer has no model to offer, never a cue to infer
   * one from the selected host's reasoning provider. With this computer selected its settings are already the
   * window's, as saved. With no local host running, the selected host's own apply.
   */
  private withNewThreadDefaults(state: AgentState, local: AgentState | undefined): AgentState {
    if (!local) return state
    const { newThreadRuntimeMode: _mode, ...configuration } = state.configuration
    void _mode
    const own = local.configuration
    return { ...state, configuration: { ...configuration, newThreadModelId: modelInForce(local.host.models, defaultNewThreadModelId(own, local.host.models, local.reasoningAccounts)),
      newThreadReasoningEffort: own.newThreadReasoningEffort, newThreadSpeed: own.newThreadSpeed ?? null, ...(own.newThreadRuntimeMode !== undefined ? { newThreadRuntimeMode: own.newThreadRuntimeMode } : {}) } }
  }
  /**
   * Early start (#769) goes to the thread's own host and changes nothing here. It asks for nothing the user must know
   * about, so a host that is away, refuses it or predates it leaves no notice and no error: the send says what it finds.
   */
  private async startThreadSession(input: unknown, client: ClientIdentity): Promise<AgentState> {
    try {
      const { connection, command } = this.route(input)
      if (this.requiresManagementUpdate(connection.hostId)) return { ...this.reply(), error: LEGACY_MANAGEMENT_UPDATE }
      if (connection.available?.() !== false) await connection.service.command(command, client)
    } catch { /* The send that follows starts the session itself and reports what it finds. */ }
    return this.reply()
  }
  /**
   * A remote host keeps a selection for each client and leaves it where it was when that client creates a thread, so
   * the window opens the thread it just created itself and tells the host, which then composes and sends there.
   */
  private async openCreated(connection: DesktopHostConnection, threadId: string, client: ClientIdentity, run: number | undefined): Promise<void> {
    if (!this.liveHostConnection(connection.hostId, run)) return
    const created = connection.service.shell().host.threads.find(thread => thread.id === threadId)
    if (!created) return
    this.moveTo(connection.hostId, threadId, created.projectId)
    // The creation is confirmed either way, and its answer must not read as a refusal: a forward the host refuses or
    // loses leaves it composing for its earlier selection until the window selects again.
    await connection.service.command({ type: 'select-thread', threadId }, client).catch(() => undefined)
  }
  /**
   * The window goes where one of its selecting commands took the host, so the thread it shows is the one the host
   * composes and sends to. It does not follow a move it did not ask for: another thread's turn ending, another
   * client's selection. A selection the user made
   * while the command ran wins over the command.
   */
  private follow(connection: DesktopHostConnection, before: Pick<AgentState, 'activeThreadId' | 'activeProjectId'>): void {
    const after = selectionOf(connection.service)
    if (after.activeThreadId === before.activeThreadId && after.activeProjectId === before.activeProjectId) return
    this.moveTo(connection.hostId, after.activeThreadId, after.activeProjectId)
  }
  /** Shows a host's thread and project, given by that host's own IDs. */
  private moveTo(hostId: string, threadId: string | null, projectId: string | null): void {
    this.selectedHostId = hostId
    this.selectedThreadId = threadId === null ? null : hostEntityKey(hostId, threadId)
    this.selectedProjectId = projectId === null ? null : hostEntityKey(hostId, projectId)
  }
  /** A remote host cannot know the name this computer saved it under, so its refusals are given it here (#459). */
  private refusal(connection: DesktopHostConnection, message: string): string {
    return connection.kind === 'remote' ? nameHostInRefusal(message, connection.name) : message
  }
  private named(connection: DesktopHostConnection, state: AgentState): AgentState {
    const providers = this.namedProviders(connection, state.host.providers)
    const withProviders = providers === state.host.providers ? state : { ...state, host: { ...state.host, providers } }
    return withProviders.error ? { ...withProviders, error: this.refusal(connection, withProviders.error) } : withProviders
  }
  /** A remote host's provider errors with the host named, the way its refusals are (#459). */
  private namedProviders<T extends AgentState['host']['providers']>(connection: DesktopHostConnection, providers: T): T {
    if (connection.kind !== 'remote' || !providers?.some(provider => provider.error)) return providers
    return providers.map(provider => provider.error ? { ...provider, error: this.refusal(connection, provider.error) } : provider) as T
  }
  /**
   * Built when it changed, so what a listener holds is the state of that moment, even if the window takes it later. Only
   * the broadcast that set this publication off stands in for its host's shell: a command can change a coordinator's
   * state without broadcasting, so every other host, and every publication a broadcast did not set off, is read afresh.
   */
  private emit(broadcast?: { hostId: string; state: AgentState }): void {
    this.emits++
    if (this.listeners.size) {
      // Built from each host's state as it is, without a copy: what is published is read, never written into.
      const state = this.build(connection => connection.hostId === broadcast?.hostId ? broadcast.state : readView(connection.service), true)
      this.published = state
      for (const listener of [...this.listeners]) { try { listener(state) } catch { /* A listener's failure is its own. */ } }
    } else {
      // Nothing was built for this change, so what was last published no longer answers for it.
      this.published = undefined
      this.publishedMeta = undefined
      this.settleAnswerNotice()
    }
    this.publishedNotice = this.notice
    for (const listener of [...this.changeListeners]) { try { listener() } catch { /* A listener's failure is its own. */ } }
  }
  dispose(): void {
    this.disposed = true
    for (const hostId of [...this.hosts.keys()]) this.remove(hostId)
    this.answerRecovery.clear()
    this.observedSettles.clear(); this.activeCascades.clear(); this.deferredTransitions.clear(); this.cascadeLanes.clear()
    this.published = undefined; this.publishedMeta = undefined
    this.listeners.clear(); this.changeListeners.clear(); this.detailListeners.clear()
    this.draftPass.disposed = true; clearTimeout(this.draftPass.gap); this.draftPass.gap = undefined; this.draftPass.wanted = undefined
  }
}

function sameRefOrEmpty(next: readonly unknown[] | undefined, prev: readonly unknown[] | undefined): boolean {
  return next === prev || ((next?.length ?? 0) === 0 && (prev?.length ?? 0) === 0)
}
function sameStringList(next: readonly string[] | undefined, prev: readonly string[] | undefined): boolean {
  if (sameRefOrEmpty(next, prev)) return true
  if (!next || !prev || next.length !== prev.length) return false
  for (let i = 0; i < next.length; i++) if (next[i] !== prev[i]) return false
  return true
}
function sameThreadList(next: AgentState['host'], prev: AgentState['host']): boolean {
  if (next.threads === prev.threads) return true
  const replaced = threadsReplacedSince(next, prev)
  return replaced !== undefined && replaced.size === 0
}
function sameHostFields(next: AgentState['host'], prev: AgentState['host']): boolean {
  if (next === prev) return true
  const keys = Object.keys(next) as (keyof AgentState['host'])[]
  if (keys.length !== Object.keys(prev).length) return false
  for (const key of keys) {
    if (!Object.hasOwn(prev, key)) return false
    if (key === 'threads') {
      if (!sameThreadList(next, prev)) return false
      continue
    }
    if (next[key] !== prev[key]) return false
  }
  return true
}
/**
 * O(1) identity check across every top-level field of `AgentState` and `AgentState['host']` (using `sameThreadList`
 * instead of walking `threads`) so any changed host field — `skillCatalogs`, `globalLaneBusy`, `notice`, `credentials`,
 * or future additions — forces a fresh `build()` rather than returning a stale `published` snapshot.
 */
function sameHostState(next: AgentState, prev: AgentState): boolean {
  if (next === prev) return true
  const keys = Object.keys(next) as (keyof AgentState)[]
  if (keys.length !== Object.keys(prev).length) return false
  for (const key of keys) {
    if (!Object.hasOwn(prev, key)) return false
    if (key === 'host') {
      if (!sameHostFields(next.host, prev.host)) return false
      continue
    }
    if (key === 'busyThreadIds') {
      if (!sameStringList(next.busyThreadIds, prev.busyThreadIds)) return false
      continue
    }
    if (key === 'threadDrafts' || key === 'threadDraftPersistence' || key === 'obsoleteDrafts'
      || key === 'deliveredDrafts' || key === 'deliveries' || key === 'followups'
      || key === 'unconfirmedSettings') {
      if (!sameRefOrEmpty(next[key], prev[key])) return false
      continue
    }
    if (next[key] !== prev[key]) return false
  }
  return true
}

/** A host's state for a reader that only reads it: its view where it has one, a copy of its shell where it does not. */
function readView(service: Pick<HostService, 'shell' | 'view'>): AgentState { return service.view?.() ?? service.shell() }
/**
 * A host's state read in place for a command: its answer, or what a command is routed and checked by. Unlike `readView`,
 * it leaves what the host's next publication is worked out from as it was, where the host can (#1760).
 */
function commandView(service: Pick<HostService, 'shell' | 'view' | 'replyView'>): AgentState { return service.replyView?.() ?? readView(service) }
/** A host's active thread and project, read without a shell built or copied for them where the host can say (#1760). */
function selectionOf(service: Pick<HostService, 'shell' | 'view' | 'activeSelection'>): Pick<AgentState, 'activeThreadId' | 'activeProjectId'> {
  if (service.activeSelection) return service.activeSelection()
  const { activeThreadId, activeProjectId } = readView(service)
  return { activeThreadId, activeProjectId }
}
/** Whether the window shows a thread's provider connected: the host's connection is up and the host says its provider is. */
function windowConnected(connection: DesktopHostConnection, host: AgentState['host'], thread: AgentThread): boolean {
  return connection.available?.() !== false && isThreadProviderConnected(host, thread)
}

/** A branch move that refused while bringing changes back, in bring-back's words where it has its own (#1030). */
function bringBackMoveRefused(moved: Extract<BranchMoveReceipt, { type: 'refused' }>, target: string, branch: string): string {
  if (moved.reason === 'uncommitted') return t({ message: `Nothing was brought to ${target}. ${branch} has uncommitted changes, and Sotto won’t bring back uncommitted work. Commit them first, then try again.`, comment: '{target} and {branch} are Git branch names.' })
  if (moved.reason === 'not-on-branch') return t({ message: `This worktree isn’t on a branch, so nothing was brought to ${target}. Switch it back to its branch, then try again.`, comment: '{target} is a Git branch name.' })
  return moved.message.replace(/Nothing was moved\.$/u, 'Nothing was brought back.')
}
