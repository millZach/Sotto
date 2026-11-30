import type { DetachedRunElsewhere, RunMark } from '../../shared/agentMonitoring'
import { DETACHED_RUN_NOT_STOPPED, type DetachedRunWatch } from './detachedRuns'
import type { AgentThreadPrompts } from '../../shared/threadPrompts'
import type { AgentThreadWords } from '../../shared/threadWords'
import { startHandoverPrefix } from '../../shared/threadStarts'
import type { AgentActivity } from '../../shared/agentActivity'
import { userInfo } from 'node:os'
import type { WatcherHostControl, WatcherHostRead, WatcherHostProjection, WatcherRoomThreadInput } from '../../shared/watcherHost'
import { watcherResultForHostV1, type WatcherIdentity } from '../../shared/watcher'
import type { WatcherService } from './watcher'
import type { WatcherPhoneService } from './watcherPhone'

import { HOST_CANNOT_STAGE_FILES, HOST_CANNOT_STAGE_SCREENSHOTS, type AgentAttachmentFileUpload, type ProviderId, type AgentAttachmentContent, type AgentAttachmentHandle, type AgentAttachmentUpload, type AgentCommand, type AgentState, type AgentThread, type AgentThreadDetail, type AgentThreadDetailUpdate, type AgentAttachmentPreviewRequest, type AgentThreadMediaRequest, type AgentThreadMediaResult, type AgentThreadMediaPartRequest, type AgentThreadMediaPart, type AgentAttachmentPreviewResult, type AgentProject } from '../../shared/agents'
import type { StoredThreadEvent } from '../../shared/threadEvents'
import type { GitRefsPage, GitRefsRequest } from '../../shared/gitRefs'
import type { GitChangedFiles, GitChangedFilesRequest } from '../../shared/gitChangedFiles'
import type { GitPullRequestListRead, GitPullRequestListRequest, GitPullRequestRead, GitPullRequestRequest } from '../../shared/gitPullRequests'
import type { HostFoldersRequest, HostFoldersResult } from '../../shared/hostFolders'
import type { FileLinkPreview, FileLinkRequest, FileListing, FileListRequest, FilePreview, FileRequest, FilesResult, LinkedFile, LinkedFileRequest } from '../../shared/files'
import type { GitChangeListing, GitReview, GitReviewRequest } from '../../shared/gitChanges'
import type { SubagentAssignmentsPage, SubagentAssignmentsRequest, SubagentPage, SubagentPageRequest } from '../../shared/subagents'
import { emptyAntigravitySwarmBoard, type AntigravitySwarmBoard, type AntigravitySwarmImage, type AntigravitySwarmImageRequest, type AntigravitySwarmReadRequest } from '../../shared/antigravitySwarm'
import type { HostThreadDelegations } from '../../shared/agentsView'
import type { ToolListRequest, ToolsResult } from '../../shared/tools'
import { listHostFolders } from './hostFolders'
import type { HostThreadToolReads } from './threadToolReads'
import type { HostAnswerTarget, HostAttachmentFile, HostAttachmentFileRequest, HostErrorCode, HostPreviewRequest, HostThreadMediaRequest } from '../../shared/hostProtocol'
import type { ReducedPictures } from './mediaThumbnail'
import { mayGrantLocally, REMOTE_PERMISSION_DENIED } from './authority'
import type { HostMachineReport } from '../../shared/hostFacts'
import type { NextPromptEntry } from '../../shared/nextPrompt'
import type { ProjectOrigins, ProjectSetupRequest, ProjectSetupResult } from '../../shared/workerMachine'
import type { HostBranchMoveRequest } from '../../shared/branchMoves'
import type { HostThreadMoveRequest } from '../../shared/threadMoves'
import type { DesktopDefaultsInput, DesktopDefaultsReceipt } from '../../shared/desktopDefaults'
import type { HeldPluginAccountCopy, PluginAccountCopy, PluginAccountCopyReceipt, PluginAccountCopyRemoved, PluginAccountCopyStore, PluginSpendingShare, SpendingReport } from '../../shared/pluginAccountCopies'
import type { GitHubSignIn } from '../../shared/plugins'
import type { HostModelViews } from '../../shared/models3d'
import type { HostSoundViews } from '../../shared/sounds'
import type { DelegationRelayAsk, DelegationRemoteAsk, RelayedReply } from '../../shared/delegationRelay'
import type { TellWatcherAnswer, WatcherTellPush } from '../../shared/tellWatcher'
import type { DelegationNews } from '../../shared/delegation'
import type { DelegationBrief, DelegationsRead } from '../../shared/delegation'
import type { DelegationViews } from './delegationIpc'
import type { CoordinationExchangeView, CoordinationNews, CoordinationRead, CoordinationReply } from '../../shared/threadCoordination'
import type { CoordinationRelayAsk, CoordinationRelayedReply, CoordinationRemoteAsk } from '../../shared/threadCoordinationRelay'
import type { ThreadCoordinationViews } from './threadCoordinationIpc'
import type { CheckQueue } from './checkQueue'
import type { CheckQueueEntry } from '../../shared/checkQueue'
import type { QuestionPageTarget } from './questionPages'
import { usageLocalClearRequestSchema, usageLocalQuerySchema, usageProviderIdSchema, type UsageLocalClearRequest, type UsageLocalClearResult, type UsageLocalHostRead, type UsageLocalQuery, type UsageProviderId } from '../../shared/usageDashboard'

const usageProviderIdsSchema = usageProviderIdSchema.array().max(usageProviderIdSchema.options.length)

type RequestAnswerCheckRefusalReason = 'stale-question' | 'provider-disconnected' | 'forbidden' | 'unsupported' | 'answer-in-progress' | 'answer-changed'
const requestAnswerCheckRefusals: Record<RequestAnswerCheckRefusalReason, { code: HostErrorCode; message: string }> = {
  'stale-question': { code: 'stale_request', message: 'The original question changed or is no longer pending. Your saved answer is kept.' },
  'provider-disconnected': { code: 'unavailable', message: 'Reconnect the original provider before checking this answer.' },
  forbidden: { code: 'forbidden', message: `${REMOTE_PERMISSION_DENIED} Your saved answer is kept.` },
  unsupported: { code: 'invalid_request', message: 'Update this host before checking an unconfirmed answer.' },
  'answer-in-progress': { code: 'busy', message: 'This answer is still being sent. Wait for it to finish before checking it again. Your saved answer is kept.' },
  'answer-changed': { code: 'stale_request', message: 'Another answer started during this check. Check again. Your saved answer is kept.' },
}

/** Only these host-owned refusals may cross the socket as answer Check guidance. Provider errors remain private. */
export class RequestAnswerCheckRefusal extends Error {
  readonly hostCode: HostErrorCode
  constructor(reason: RequestAnswerCheckRefusalReason) {
    const refusal = requestAnswerCheckRefusals[reason]
    super(refusal.message)
    this.hostCode = refusal.code
  }
}

/**
 * Who is speaking to the host. The desktop window on this machine is `ipc`; a paired remote client
 * would be `socket`. It is evidence about a command, never authority in itself (ADR-0004): policy
 * records decide whether a client may grant, and `Authority.mayGrant` is where that is asked.
 *
 * `user` is the local account name, recorded in a thread's own log so a record says who answered. It
 * is never logged and never sent anywhere.
 */
export interface ClientIdentity {
  readonly clientId: string
  readonly user: string
  readonly transport: 'ipc' | 'socket'
  readonly selectedThreadId?: string | null
  /** A client whose threads are its own business, such as the popup (ADR-0181): a thread it starts is not opened in the window. */
  readonly keepsSelection?: true
}

/**
 * Everything a client may use, and nothing else. The host owns the providers, the worktrees and the
 * event store (ADR-0016); a client reads the stream and sends commands, and holds no provider
 * identity of its own. Today the only client is the app's window over IPC, so the only implementation
 * is `LocalHostService`; the interface exists so a second transport is a new client rather than a
 * rewrite. Threads are addressed by Sotto thread ID either way (ADR-0002).
 */
export interface HostService {
  readonly watcherPhone?: WatcherPhoneService | undefined
  watcherPhoneExclusions?(): { threadIds: string[]; projectIds: string[] }
  /** Numeric usage belongs to this host and exists only when its own startup gate is on. */
  readonly supportsUsage?: boolean
  usageRead?(query: UsageLocalQuery): Promise<UsageLocalHostRead>
  /** `background` is a refresh Usage made on its own when it opened, which may be answered from a recent reading. */
  usageRefresh?(providerIds?: ProviderId[], background?: boolean): Promise<UsageLocalHostRead>
  usageClear?(request: UsageLocalClearRequest, client: ClientIdentity): Promise<UsageLocalClearResult>
  readonly supportsWatcherControl?: boolean
  readonly supportsWatcherReads?: boolean
  readonly supportsWatcherStandingWatch?: boolean
  /** The host's threads report the background work counts work-settled news needs; without it they are unknown. */
  readonly supportsWatcherWorkSettled?: boolean
  /** The host's exact operation reads carry a delegation's outcome and reply; without it a desktop reads them as unknown. */
  readonly supportsWatcherOutcomes?: boolean
  /**
   * The host keeps its own check queue (`watcher-check-queue`, #1312): a Watcher start marked `check` waits in it behind the
   * check running there, its own delegations' checks included. Only where its Owl answer turns on Work across machines.
   */
  readonly supportsWatcherCheckQueue?: boolean
  /** Watcher's stop_thread on a check waiting in the host's queue takes it out of that queue (`watcher-check-stop`, #1637). */
  readonly supportsWatcherCheckStop?: boolean
  /** The host moves the requests an older Watcher of the same desktop made there to the current one (`watcher-new-owner`, #1735). */
  readonly supportsWatcherNewOwner?: boolean
  /** The host takes requests from a Watcher on Muse; without it a desktop whose Watcher is on Muse leaves the host alone. */
  readonly supportsWatcherMuse?: boolean
  /** The host lists `watcher-cursor`: it takes Watcher requests whose identity names Cursor (ADR-0128). */
  readonly supportsWatcherAntigravity?: boolean
  readonly supportsWatcherCursor?: boolean
  /**
   * Tells `listener` each time the host's Watcher projection changes, with the projection now held: undefined when a
   * progress push did not follow the one held (`watcher-progress`), so Watcher's next reconcile reads it again.
   */
  subscribeWatcher?(listener: (projection: WatcherHostProjection | undefined) => void): () => void
  cachedWatcherProjection?(master: WatcherIdentity): WatcherHostProjection | undefined
  watcherRoomThreads?(threadIds: readonly string[]): WatcherRoomThreadInput[]
  watcherControl?(request: WatcherHostControl, client: ClientIdentity, guard: () => void, mayAnswer?: () => boolean): Promise<unknown>
  watcherRead?(request: WatcherHostRead, client: ClientIdentity, guard?: () => void, mayAnswer?: () => boolean): Promise<unknown>
  watcherProjection?(request: WatcherHostRead, client: ClientIdentity): WatcherHostProjection
  /** This service admits and sends an optional `send.draft` payload together, and saves a targeted Compose. */
  readonly supportsAtomicSend?: boolean
  /** Stable draft IDs, exact recovery revision guards and private socket save outcomes. */
  readonly supportsDraftRevisions?: boolean
  /** The host babysits pull requests and takes the user's Babysit pull request and Stop babysitting (ADR-0061). */
  readonly supportsBabysitting?: boolean
  /** The host reports its machine's host facts and how many of its threads are running (#1031); without it they read unknown. */
  readonly supportsHostFacts?: boolean
  /** This host enforces its own worker ceiling and supports queued swarm starts. */
  readonly supportsWorkerSwarms?: boolean
  /** This host keeps its agents' pictures and takes **Show every picture and video an agent makes** in the desktop defaults (ADR-0170, part 7). */
  readonly supportsEveryAgentPicture?: boolean
  hostFacts?(): Promise<HostMachineReport>
  /**
   * The host reports the GitHub repository of each of its projects (#1032), present only when its Owl answer turns on Work
   * across machines; without it a desktop cannot match this machine's projects by repository.
   */
  readonly supportsProjectOrigins?: boolean
  projectOrigins?(): Promise<ProjectOrigins>
  /**
   * The host sets up a copy of a GitHub repository for a worker placed on it (#1690), present exactly where it reports its
   * projects' origins. A setup that cannot finish answers in plain words; only a host out of reach rejects.
   */
  readonly supportsProjectSetup?: boolean
  setUpProject?(request: ProjectSetupRequest): Promise<ProjectSetupResult>
  /** The host moves branches with this desktop over its socket (`branch-moves`, ADR-0105 decision 8); a remote host's only. */
  readonly supportsBranchMoves?: boolean
  branchMove?(request: HostBranchMoveRequest): Promise<unknown>
  /** The host lists `thread-move`: it makes a thread moved there from another machine (#1178). */
  readonly supportsThreadMove?: boolean
  readonly supportsThreadMoveSource?: boolean
  readonly supportsThreadMoveKeep?: boolean
  threadMove?(request: HostThreadMoveRequest): Promise<unknown>
  /**
   * The host runs delegation for its own threads and keeps the desktop defaults a desktop sends it (#1310), present only
   * on a headless host whose Owl answer turns on Work across machines. On a desktop's connection to such a host,
   * `desktopDefaults` sends them; on the host, it keeps them for the client that sent them.
   */
  readonly supportsHostDelegation?: boolean
  desktopDefaults?(defaults: DesktopDefaultsInput, client?: ClientIdentity): Promise<DesktopDefaultsReceipt>
  /**
   * The host keeps account copies (ADR-0205, amending ADR-0025), present only on a headless host whose Owl answer
   * turns on plugins. On a desktop's connection to such a host these send a copy, let one go and read which the host
   * holds; on the host they keep, delete and list. A secret goes one way: nothing here hands one back.
   */
  readonly supportsPluginAccountCopies?: boolean
  /** The host keeps a mail account's copy too, and its own threads read it, each asking once (decision 8). */
  readonly supportsPluginMailCopies?: boolean
  keepPluginAccountCopy?(copy: PluginAccountCopy, client?: ClientIdentity): Promise<PluginAccountCopyReceipt>
  removePluginAccountCopy?(accountId: string, client?: ClientIdentity): Promise<PluginAccountCopyRemoved>
  pluginAccountCopies?(client?: ClientIdentity): Promise<HeldPluginAccountCopy[]>
  /**
   * Shared spending for Meshy copies (`plugin-meshy-spending`, ADR-0205): one monthly limit wherever the account is.
   * On a desktop's connection to a host that lists it, `sharePluginMeshySpending` tells the host what the account spent
   * everywhere but there and answers with what the host spent; `subscribePluginMeshySpending` hears the host's pushes.
   * On the host, the first keeps what a desktop said and answers with its own; the second hears its own count change,
   * and `pluginMeshySpending` reads it for one desktop's copies.
   */
  readonly supportsPluginMeshySpending?: boolean
  sharePluginMeshySpending?(reports: readonly SpendingReport[], client?: ClientIdentity): Promise<SpendingReport[]>
  pluginMeshySpending?(client: ClientIdentity): Promise<SpendingReport[]>
  /** On the host its listener is called with nothing; on a desktop's connection, with what the host pushed. */
  subscribePluginMeshySpending?(listener: (reports?: readonly SpendingReport[]) => void): () => void
  /** The same for ElevenLabs copies (`plugin-elevenlabs-spending`, ADR-0205), each count in whole US cents. */
  readonly supportsPluginElevenLabsSpending?: boolean
  sharePluginElevenLabsSpending?(reports: readonly SpendingReport[], client?: ClientIdentity): Promise<SpendingReport[]>
  pluginElevenLabsSpending?(client: ClientIdentity): Promise<SpendingReport[]>
  subscribePluginElevenLabsSpending?(listener: (reports?: readonly SpendingReport[]) => void): () => void
  /**
   * A host thread's 3D models, shown on a recorded desktop (`plugin-meshy-models`; the Meshy plan's ticket 6, part 2): on
   * the headless host its own records, and on a desktop's connection to a host that lists it, those read over the socket.
   */
  readonly supportsPluginMeshyModels?: boolean
  readonly pluginMeshyModels?: HostModelViews | undefined
  /**
   * A host thread's sounds, shown on a recorded desktop (`plugin-elevenlabs-sounds`; the plugins plan's slice 12, part
   * 4b): on the headless host its own records, and on a desktop's connection to a host that lists it, those read over
   * the socket.
   */
  readonly supportsPluginElevenLabsSounds?: boolean
  readonly pluginElevenLabsSounds?: HostSoundViews | undefined
  /**
   * Who gh on the host's own machine is signed in to GitHub as (ADR-0205): the account its threads' plugin tools act
   * as, which need not be the desktop's. Present only on a headless host whose Owl answer turns on plugins, and on a
   * desktop's connection to one. A name, never a token.
   */
  readonly supportsPluginGitHubSignIn?: boolean
  pluginGitHubSignIn?(): Promise<GitHubSignIn>
  /**
   * The host answers the desktop window's read of its own threads' delegations (#1310), present only where it runs
   * delegation for them: what a thread delegated and was sent, and a delegated thread's newest brief, never a reply. Thread
   * IDs are the host's own. `subscribeDelegationViews` hears the threads whose delegations changed; on a desktop's
   * connection to a host it also hears the connection lost and taken again, after which every read may have moved.
   */
  readonly supportsDelegationViews?: boolean
  delegationViews?(threadId: string): Promise<DelegationsRead>
  delegationBrief?(threadId: string): Promise<DelegationBrief>
  subscribeDelegationViews?(listener: (change: DelegationViewsChange) => void): () => void
  /**
   * Parent-to-parent thread coordination views (`thread-coordination-views`, ADR-0216 Slice 3; Owl only):
   * sent and received exchanges for a host's thread, on-demand reply text, and change pushes.
   */
  readonly supportsCoordinationViews?: boolean
  coordinationViews?(threadId: string): Promise<CoordinationRead>
  coordinationReply?(threadId: string, exchangeId: string): Promise<CoordinationReply>
  subscribeCoordinationViews?(listener: (change: CoordinationViewsChange) => void): () => void
  /**
   * Cross-machine parent-to-parent coordination relay (`thread-coordination-relay`, ADR-0216 Slice 3; Owl only).
   */
  readonly supportsCoordinationRelay?: boolean
  coordinationRemoteAsk?(ask: CoordinationRemoteAsk, timeoutMs: number): Promise<unknown>
  subscribeCoordinationRelay?(listener: (askId: string, ask: CoordinationRelayAsk) => void): () => void
  answerCoordinationRelay?(askId: string, answer: unknown): Promise<void>
  coordinationRelayNews?(threadId: string, news: CoordinationNews, replies?: readonly CoordinationRelayedReply[], exchange?: CoordinationExchangeView): Promise<void>
  subscribeCoordinationRemoteNews?(listener: (payload: CoordinationRemoteNewsPayload) => void): () => void
  /**
   * The host's own check queue as its machine's panel shows it (`check-queue-views`, #1312, fourth part), the running check
   * first, present only where it keeps one. Thread IDs are the host's own. `subscribeCheckQueue` hears it change; on a
   * desktop's connection to a host, `checkQueue` is what the host last pushed, and undefined before a push or while the
   * host does not send one.
   */
  readonly supportsCheckQueueViews?: boolean
  checkQueue?(): readonly CheckQueueEntry[] | undefined
  subscribeCheckQueue?(listener: () => void): () => void
  /**
   * The detached runs found on this machine with a mark none of its threads owns (`detached-runs-elsewhere`, #2749), for
   * its recorded desktops: one a desktop's thread started here, as over ssh. `lookForDetachedRuns` looks again a few
   * seconds from now; `stopDetachedRunElsewhere` ends one, by the user's Stop on a desktop, answering null once it ended
   * or why it did not. Present only where this machine looks for detached runs.
   */
  readonly supportsDetachedRunsElsewhere?: boolean
  detachedRunsElsewhere?(): readonly DetachedRunElsewhere[]
  subscribeDetachedRunsElsewhere?(listener: () => void): () => void
  lookForDetachedRuns?(): void
  stopDetachedRunElsewhere?(runId: string, mark: RunMark): Promise<string | null>
  /**
   * The next prompts the host holds for its threads (`next-prompts`, ADR-0132, ADR-0173), by its own thread IDs, and each
   * change, a let-go one with `prompt` null. On a desktop's connection to a host, what the host last pushed, and
   * `setNextPromptsWanted` tells the host whether this desktop wants them now.
   */
  readonly supportsNextPrompts?: boolean
  nextPrompts?(): readonly NextPromptEntry[]
  subscribeNextPrompts?(listener: (entry: NextPromptEntry) => void): () => void
  setNextPromptsWanted?(wanted: boolean): void
  /** The host's threads reach this desktop's Watcher (`watcher-tell`): each message they send it, and the answer that says it got through. */
  subscribeWatcherTell?(listener: (askId: string, ask: WatcherTellPush) => void): () => void
  answerWatcherTell?(askId: string, answer: TellWatcherAnswer): Promise<void>
  /**
   * The host's threads delegate to other machines through this desktop (`delegation-relay`, #1316), on a desktop's
   * connection to a host whose hello it accepted: `subscribeDelegationRelay` hears each ask the host pushes,
   * `answerDelegationRelay` answers it, and `delegationRelayNews` tells the host a relayed delegation's outcome moved.
   */
  readonly supportsDelegationRelay?: boolean
  subscribeDelegationRelay?(listener: (askId: string, ask: DelegationRelayAsk) => void): () => void
  answerDelegationRelay?(askId: string, answer: unknown): Promise<void>
  delegationRelayName?(name: string): Promise<void>
  delegationRelayNews?(threadId: string, news: DelegationNews, replies?: readonly RelayedReply[]): Promise<void>
  /**
   * This desktop asks the host for delegations there for threads on other machines (`delegation-remote`, #1316 part 2):
   * `delegationRemoteAsk` asks and returns the host's own delegation's result, and `subscribeDelegationRemoteNews` hears
   * the host say one moved, naming the caller as this desktop named it.
   */
  readonly supportsDelegationRemote?: boolean
  /** Whether the host takes second briefs relayed from its threads (`delegation-relay-send`). */
  readonly supportsDelegationRelaySend?: boolean
  /** Whether a delegated start there may begin from a landed branch or be a check, either way (`delegation-branch-starts`). */
  readonly supportsDelegationBranchStarts?: boolean
  delegationRemoteAsk?(ask: DelegationRemoteAsk, timeoutMs: number): Promise<unknown>
  subscribeDelegationRemoteNews?(listener: (caller: string, news: DelegationNews, replies: readonly RelayedReply[]) => void): () => void
  /** The host continues agents as threads and forks at a reply (#1028): it takes `continue-agent` and reads `startHandover`. */
  readonly supportsThreadStarts?: boolean
  /** The host keeps which failed threads have been seen and takes `dismiss-failures` (ADR-0092); without it its failed
   * threads say Needs attention until their next turn. */
  readonly supportsFailureSeen?: boolean
  /** The Owl host owns snoozes and accepts snooze-thread (ADR-0175). */
  readonly supportsThreadSnooze?: boolean
  /** The host makes and changes owlets (ADR-0213): its Owl answer is on. */
  readonly supportsOwlets?: boolean
  owletThreadIds?(): ReadonlySet<string>
  /** The host offers phones the pull request sheet (#1281, ADR-0102), present only when its Owl answer turns it on. */
  readonly supportsPullRequestView?: boolean
  /** The host deletes its settled threads when asked (ADR-0140), present only when its Owl answer turns clearing on. */
  readonly supportsThreadDelete?: boolean
  /** The host runs `git init` in a new project's folder when `create-project` asks (`gitInit`): it lists `project-git-init`. */
  readonly supportsProjectGitInit?: boolean
  /** The host brings a thread's commits back to the branch of the thread it began from (#1030): it takes `bring-changes-back`. */
  readonly supportsBringBack?: boolean
  /** The words of the handover a thread that began from another goes with on its first message, or null when it has none (#1028). */
  startHandover?(threadId: string): Promise<{ readonly text: string } | null>
  /**
   * Every message the user sent before `beforeMessageId`, from the thread's store, for the message scrubber (ADR-0109).
   * Null when the host cannot read its store, or keeps none.
   */
  threadPrompts?(threadId: string, beforeMessageId: string): Promise<AgentThreadPrompts | null>
  /**
   * The threads whose messages hold `query`, from this host's thread store, for Search threads: each with a quote of its
   * newest match. Null when the host cannot read its store, or keeps none.
   */
  threadWords?(query: string): Promise<AgentThreadWords | null>
  /** Everything in the log after this sequence number, for a client catching up after a reconnection. */
  events(afterSeq: number, threadId?: string, limit?: number): StoredThreadEvent[]
  subscribe(listener: (state: AgentState) => void): () => void
  /** One thread's kind as the host holds it now, read without copying any state (#917). Undefined for an unknown thread. */
  threadKind?(threadId: string): AgentThread['kind']
  /** One thread's provider as the host holds it now, read without copying any state (#1107). Undefined for an unknown thread. */
  threadProvider?(threadId: string): ProviderId | undefined
  /** One project's provider as the host holds it now, read without copying any state (#1107). Undefined for an unknown project. */
  projectProvider?(projectId: string): ProviderId | undefined
  /**
   * One activity record of a thread whole, read without copying the thread's history, for `activity-body`. Never edited by
   * the caller. Without it, the host reads the record from the thread's detail.
   */
  threadActivity?(threadId: string, activityId: string): AgentActivity | null
  /** The whole published state, history included. */
  state(): AgentState
  /** The published state without any thread's history: what every client needs on every frame. */
  shell(): AgentState
  /**
   * The shell as the host last published it or would publish it now, for a caller that only reads it: no copy of the
   * host's own state is made for it, so what it holds must never be written into. Absent, read `shell()`.
   */
  view?(): AgentState
  /**
   * The active thread and project as `shell()` would give them, read without building or copying a shell (#1760). Absent,
   * read them from `view()`.
   */
  activeSelection?(): Pick<AgentState, 'activeThreadId' | 'activeProjectId'>
  /**
   * The shell as `view()` reads it, for a command's answer or a read while a command runs: nothing is copied, and what the
   * host's next publication is worked out from is left as it was (#1760). Absent, read `view()`.
   */
  replyView?(): AgentState
  threadDetail(threadId: string): AgentThreadDetail | null
  /** Runs one client's command and answers with the shell, without history. A socket answer's returned
   * error is its own command outcome; it is independent of the published shell's shared error. The answer is
   * read: its top level is the caller's to set, and nothing under it is written into (#1760). */
  command(command: AgentCommand, client: ClientIdentity, answerDecisionId?: string): Promise<AgentState>
  requestAnswerRecovery?(threadId: string, providerId: ProviderId): RequestAnswerRecovery
  /** A user's explicit native read of this exact answer, never a send or a background receipt read. */
  checkRequestAnswer?(target: HostAnswerTarget, client: ClientIdentity): Promise<void>
  subscribeThreadDetail?(listener: (update: AgentThreadDetailUpdate) => void): () => void
  /** What a question page's token opens on this host, while its question waits and for an hour after (ADR-0085). */
  questionPage?(token: string): QuestionPageTarget | undefined
  /** A page was opened by its token, which clears the prototype-ready mark it belongs to (ADR-0108). */
  questionPageOpened?(token: string): void
  /** One sent image, whole, or with `edge` no larger than that on its longest side (`thread-media-edge`). */
  attachmentPreview?(request: HostPreviewRequest): AgentAttachmentPreviewResult | Promise<AgentAttachmentPreviewResult>
  /**
   * One picture an activity record names (ADR-0170); null when the host keeps no such picture for that record. With
   * `edge`, a copy no larger than that on its longest side (`thread-media-edge`).
   */
  threadMedia?(request: HostThreadMediaRequest): Promise<AgentThreadMediaResult>
  /** One part of a video an activity record names (ADR-0170, part 4); null when it is no longer the file its handle names. */
  threadMediaPart?(request: AgentThreadMediaPartRequest): Promise<AgentThreadMediaPart>
  /** One part of a sent attached file a message carries, for the iPhone's Quick Look (ADR-0131); null for anything else. */
  attachmentFile?(request: HostAttachmentFileRequest): Promise<HostAttachmentFile>
  /** Keeps an image's bytes on this host once and answers with the handle a draft carries instead (ADR-0031). */
  stageAttachment?(image: AgentAttachmentUpload): Promise<AgentAttachmentHandle>
  /**
   * Keeps a video whose parts reached this host on disk (`video-staging`, ADR-0131, November 9 amendment), moving the
   * checked file into the store whatever the history setting.
   */
  stageAttachmentFile?(file: AgentAttachmentFileUpload): Promise<AgentAttachmentHandle>
  /** Where a video's parts are written on their way to the store; set only where `stageAttachmentFile` is. */
  readonly videoUploadFolder?: string | undefined
  /** A staged image's bytes, for a composer restoring a chip it has no copy of; null once the host no longer keeps it. */
  attachmentContent?(digest: string): Promise<AgentAttachmentContent | null>
  /** The branches a thread's folder offers, read on request (ADR-0027). */
  gitRefs?(request: GitRefsRequest): Promise<GitRefsPage>
  /** The changed files of a thread's folder, for the commit dialog (ADR-0027). */
  gitChangedFiles?(request: GitChangedFilesRequest): Promise<GitChangedFiles>
  /** One pull request of a thread's, for the Pull request surface and its dialogs (ADR-0027). */
  gitPullRequest?(request: GitPullRequestRequest): Promise<GitPullRequestRead>
  /** The open pull requests of a thread's repository, read on a press, for the Pull request surface. */
  gitPullRequestList?(request: GitPullRequestListRequest): Promise<GitPullRequestListRead>
  /** One folder's subfolders on this host, for the Add project dialog's folder browser. */
  hostFolders?(request: HostFoldersRequest): Promise<HostFoldersResult>
  /** A folder's entries in a thread's working copy, for Files (ADR-0025, October 5 amendment). */
  threadFiles?(request: FileListRequest): Promise<FilesResult<FileListing>>
  /** One file's preview from a thread's working copy, for Files. */
  threadFilePreview?(request: FileRequest): Promise<FilesResult<FilePreview>>
  /** Whether this host reads Markdown files a thread's message links to: its Owl answer (ADR-0120, November 3 amendment). */
  readonly supportsThreadFileLinks?: boolean
  /** A Markdown file a thread's message links to, for the side panel. */
  threadFileLink?(request: FileLinkRequest): Promise<FilesResult<FileLinkPreview>>
  /** Whether this host finds, previews and sends the files a thread's message links to: its Owl answer (ADR-0120, November 12 amendment). */
  readonly supportsThreadLinkedFiles?: boolean
  /** Where a linked file is, its preview, or one part of it for a download. */
  threadLinkedFile?(request: LinkedFileRequest): Promise<FilesResult<LinkedFile>>
  /** A thread's changed files as Git's status lists them, for Changes. */
  gitChanges?(request: ToolListRequest): Promise<ToolsResult<GitChangeListing>>
  /** A thread's Working tree or Branch changes comparison, for Changes. */
  gitReview?(request: GitReviewRequest): Promise<ToolsResult<GitReview>>
  /** A page of a thread's agents, for Agents. */
  subagentPage?(request: SubagentPageRequest): Promise<SubagentPage>
  /** One agent's assignments, for Agents. */
  subagentAssignments?(request: SubagentAssignmentsRequest): Promise<SubagentAssignmentsPage>
  /** Antigravity native `/swarm` board reads (`antigravity-swarm-board`, ADR-0223): true only when the Owl answer is on. */
  readonly supportsAntigravitySwarmBoard?: boolean
  antigravitySwarmRead?(request: AntigravitySwarmReadRequest): Promise<AntigravitySwarmBoard>
  antigravitySwarmImage?(request: AntigravitySwarmImageRequest): Promise<AntigravitySwarmImage>
  /** The host offers the iPhone's Agents view (ADR-0103): its Owl answer turns it on. */
  readonly supportsAgentsView?: boolean
  /** The host keeps attached files that are not images (`file-staging`, ADR-0131): its Owl answer turns it on. */
  readonly supportsFileStaging?: boolean
  /** The host keeps its agents' pictures and answers `thread-media` (ADR-0170): its Owl answer turns it on. */
  readonly supportsThreadMedia?: boolean
  /** The host makes a copy of a picture at a longest edge a phone names (`thread-media-edge`): only where it has a maker. */
  readonly supportsPictureEdges?: boolean
  /** What delegation's record knows of each thread delegated below one thread, for the iPhone's Agents view (ADR-0103). */
  threadDelegations?(threadId: string): Promise<HostThreadDelegations>
}

/** What a host's delegation reads hear: the threads whose delegations changed, or its connection lost or taken again. */
export type DelegationViewsChange = { readonly threadIds: readonly string[] } | { readonly connected: boolean }
export type CoordinationViewsChange = { readonly threadIds: readonly string[] } | { readonly connected: boolean }
export interface CoordinationRemoteNewsPayload {
  readonly callerThreadId: string
  readonly callerHostId: string
  readonly news: CoordinationNews
  readonly replies?: readonly CoordinationRelayedReply[] | undefined
  readonly exchange?: CoordinationExchangeView | undefined
}

export interface RequestAnswerRecovery {
  uncertainRequestIds: string[]
  completed: { requestId: string; questionsDigest: string; decisionId?: string }[]
}

/** The part of the event store a client is allowed to read through the host. */
export interface ThreadEventSource {
  eventsAfter(seq: number, threadId?: string, limit?: number): StoredThreadEvent[]
}

/** A numeric archive and cached native allowance reads, without provider handles or message text. */
export interface HostUsageReads {
  read(query: UsageLocalQuery): Promise<UsageLocalHostRead>
  refresh(providerIds?: UsageProviderId[], background?: boolean): Promise<UsageLocalHostRead>
  clear(request: UsageLocalClearRequest): Promise<UsageLocalClearResult>
}

export const DESKTOP_WINDOW_CLIENT_ID = 'desktop-window'

/** The account Sotto is running as. Recorded locally; never logged, never sent. */
export function localUser(): string {
  try { return userInfo().username } catch { return '' }
}

export function desktopWindowClient(user: string = localUser()): ClientIdentity {
  return { clientId: DESKTOP_WINDOW_CLIENT_ID, user, transport: 'ipc' }
}

/** The popup's window (ADR-0181): this computer's user over IPC like the main window, with threads it observes of its own. */
export const DESKTOP_POPUP_CLIENT_ID = 'desktop-popup'

export function desktopPopupClient(user: string = localUser()): ClientIdentity {
  return { clientId: DESKTOP_POPUP_CLIENT_ID, user, transport: 'ipc', keepsSelection: true }
}

/** What `LocalHostService` needs of the coordinator: the client-facing half of `AgentControl`. */
export interface LocalHostControl {
  readonly supportsThreadSnooze?: boolean
  get(): AgentState
  watcherPhoneExclusions?(): { threadIds: string[]; projectIds: string[] }
  shell(): AgentState
  /** The shell a broadcast carries: its thread records hold the coordinator's own, so it is read and never written into. */
  broadcastShell?(): AgentState
  /** The active thread and project as the shell would give them, without building one. */
  activeSelection?(): Pick<AgentState, 'activeThreadId' | 'activeProjectId'>
  /** The shell a broadcast would carry now, for a command's answer, leaving the next broadcast's bookkeeping as it was. */
  replyShell?(): AgentState
  threadKind?(threadId: string): AgentThread['kind']
  threadProvider?(threadId: string): ProviderId | undefined
  projectProvider?(projectId: string): ProviderId | undefined
  threadActivity?(threadId: string, activityId: string): AgentActivity | null
  threadDetail(threadId: string): AgentThreadDetail | null
  subscribe(listener: (state: AgentState) => void): () => void
  /** Runs one client's command and answers with the shell, without copying any history or thread: read, never written into below its top level. */
  commandShell(command: AgentCommand, client?: ClientIdentity, answerDecisionId?: string): Promise<AgentState>
  requestAnswerRecovery?(threadId: string, providerId: ProviderId): RequestAnswerRecovery
  checkRequestAnswer?(target: HostAnswerTarget, client: ClientIdentity): Promise<void>
  subscribeThreadDetail?(listener: (update: AgentThreadDetailUpdate) => void): () => void
  questionPage?(token: string): QuestionPageTarget | undefined
  questionPageOpened?(token: string): void
  attachmentPreview?(request: AgentAttachmentPreviewRequest): Promise<AgentAttachmentPreviewResult>
  threadMedia?(request: AgentThreadMediaRequest): Promise<AgentThreadMediaResult>
  threadMediaPart?(request: AgentThreadMediaPartRequest): Promise<AgentThreadMediaPart>
  attachmentFile?(request: HostAttachmentFileRequest): Promise<HostAttachmentFile>
  stageAttachment?(image: AgentAttachmentUpload): Promise<AgentAttachmentHandle>
  stageAttachmentFile?(file: AgentAttachmentFileUpload): Promise<AgentAttachmentHandle>
  readonly attachmentUploadFolder?: string | undefined
  attachmentContent?(digest: string): Promise<AgentAttachmentContent | null>
  gitRefs?(request: GitRefsRequest): Promise<GitRefsPage>
  /** The changed files of a thread's folder, for the commit dialog (ADR-0027). */
  gitChangedFiles?(request: GitChangedFilesRequest): Promise<GitChangedFiles>
  /** One pull request of a thread's, for the Pull request surface and its dialogs (ADR-0027). */
  gitPullRequest?(request: GitPullRequestRequest): Promise<GitPullRequestRead>
  /** The open pull requests of a thread's repository, read on a press, for the Pull request surface. */
  gitPullRequestList?(request: GitPullRequestListRequest): Promise<GitPullRequestListRead>
  /** The threads some client shows now, for the finished-unread mark (ADR-0046); true when a mark was cleared. */
  showThreads?(threadIds: readonly string[]): boolean
}

/**
 * The host as it stands today: one process, one client, and the IPC the preload bridge already
 * carries between them. Every command arrives with the identity of the client that sent it, so the
 * boundary is the same one a socket would cross.
 */
const NO_OWLETS: ReadonlySet<string> = new Set()

export class LocalHostService implements HostService {
  watcherPhoneExclusions(): { threadIds: string[]; projectIds: string[] } { return this.control.watcherPhoneExclusions?.() ?? { threadIds: [], projectIds: [] } }
  get watcherPhone(): WatcherPhoneService | undefined { return this.options.watcherPhone }
  readonly supportsUsage: boolean
  get supportsWatcherControl(): boolean { return this.options.watcher !== undefined }
  get supportsWatcherReads(): boolean { return this.options.watcher !== undefined }
  get supportsWatcherStandingWatch(): boolean { return this.options.watcher !== undefined }
  get supportsWatcherCheckQueue(): boolean { return this.options.watcher?.takesChecks === true }
  // Answered as host protocol version 1 has them, so a desktop from before #1183 still reads them.
  async watcherControl(request: WatcherHostControl, client: ClientIdentity, guard: () => void, mayAnswer?: () => boolean): Promise<unknown> { return watcherResultForHostV1(await this.options.watcher!.admitRemote(request, client.clientId, guard, mayAnswer)) }
  async watcherRead(request: WatcherHostRead, client: ClientIdentity, guard?: () => void, mayAnswer?: () => boolean): Promise<unknown> { return watcherResultForHostV1(await this.options.watcher!.readRemote(request, client.clientId, guard, mayAnswer)) }
  watcherProjection(request: WatcherHostRead, client: ClientIdentity): WatcherHostProjection { return this.options.watcher!.remoteProjection(request.master, client.clientId) }
  readonly supportsAtomicSend = true
  readonly supportsDraftRevisions = true
  readonly supportsBabysitting: boolean
  private readonly observations = new Map<string, string[]>()
  /** Of each client's observed threads, the ones it shows, where it said that is fewer (`shownThreadIds`). */
  private readonly shownBy = new Map<string, string[]>()
  /**
   * Whether this computer's own window has the focus. Its panes show their threads only while it does (ADR-0046): a
   * thread that finishes behind another app, minimised or hidden to the tray is finished unread. A host with no window
   * to ask leaves it true, and a host without a screen has no window client at all.
   */
  private windowFocused = true
  private readonly control: LocalHostControl
  private readonly eventSource: ThreadEventSource | undefined
  private readonly tools: HostThreadToolReads | undefined
  private readonly usage: HostUsageReads | undefined
  private readonly mayClearUsage: (client: ClientIdentity) => boolean

  /** `tools` are the runtime's reads of its threads' Files, Changes and Agents, for a paired client (ADR-0025, October 5 amendment). */
  /** `facts` reads this machine's report, the same way on the desktop and on a headless host (#1031). */
  constructor(private readonly options: { control: LocalHostControl; owlets?: boolean; owletThreadIds?: () => ReadonlySet<string>; events?: ThreadEventSource; tools?: HostThreadToolReads; antigravitySwarmBoard?: boolean; babysitting?: boolean; usage?: HostUsageReads; mayClearUsage?: (client: ClientIdentity) => boolean; watcher?: WatcherService; watcherPhone?: WatcherPhoneService; facts?: () => Promise<HostMachineReport>
    /** Continuing agents and forking at a reply (#1028), present only when the host's Owl answer turns them on. */
    threadStarts?: { startHandover(threadId: string): { readonly text: string } | undefined }
    /** The prompts the thread store holds above a pane's window, for the message scrubber (ADR-0109). */
    prompts?: { threadPrompts(threadId: string, beforeMessageId: string): AgentThreadPrompts | null | Promise<AgentThreadPrompts | null>
      /** The threads whose messages hold a search's words, for Search threads. */
      threadWords?(query: string): AgentThreadWords | null | Promise<AgentThreadWords | null> }
    /** The iPhone's pull request sheet (#1281), true only when the host's Owl answer turns it on. */
    pullRequestView?: boolean
    /** Deleting settled threads (ADR-0140), true only when the host's Owl answer turns clearing on. */
    threadDelete?: boolean
    /** Reads Markdown files a thread's message links to: the Owl answer (ADR-0120, November 3 amendment). */
    threadFileLinks?: boolean
    /** Finds, previews and sends the files a thread's message links to: the Owl answer (ADR-0120, November 12 amendment). */
    threadLinkedFiles?: boolean
    /** Attached files that are not images (ADR-0131), true only when the host's Owl answer turns it on. */
    fileStaging?: boolean
    /** The `inline-media` Owl answer (ADR-0170): this host keeps its agents' pictures and answers for them. */
    threadMedia?: boolean
    /**
     * The copies of pictures phones ask for at a longest edge (`thread-media-edge`, ADR-0170's November 10 amendment): the
     * desktop's, made with Electron's image tools, or a headless host's, made in its picture worker (ADR-0203). Absent, it
     * answers every picture whole.
     */
    reducedPictures?: ReducedPictures
    /**
     * The iPhone's Agents view (ADR-0103), present only when the host's Owl answer turns it on. `delegations` is there only
     * where delegation runs (ADR-0081); without it a thread has no delegated threads to read.
     */
    agentsView?: { delegations?(threadId: string, threads: readonly AgentThread[]): HostThreadDelegations }
    /** Each project's GitHub origin (#1032), present only when the host's Owl answer turns on Work across machines. */
    projectOrigins?: (projects: readonly AgentProject[]) => Promise<ProjectOrigins>
    /** Setting up a copy of a repository for a worker placed here (#1690), present only where `projectOrigins` is. */
    setUpProject?: (request: ProjectSetupRequest) => Promise<ProjectSetupResult>
    /** Where a headless host keeps the desktop defaults (#1310), present only where it runs delegation for its own threads. */
    desktopDefaults?: { record(clientId: string, defaults: DesktopDefaultsInput): Promise<DesktopDefaultsReceipt> }
    /** Where a headless host keeps account copies (ADR-0205), present only where its Owl answer turns on plugins. */
    pluginAccountCopies?: PluginAccountCopyStore
    /** Asks this machine's gh who is signed in (ADR-0205), present only where a headless host's Owl answer turns on plugins. */
    pluginGitHubSignIn?: () => Promise<GitHubSignIn>
    /** Shared spending for the Meshy copies this host keeps (ADR-0205), present only with `pluginAccountCopies`. */
    pluginMeshySpending?: PluginSpendingShare
    /** Shared spending for the ElevenLabs copies this host keeps, in whole cents, present only with `pluginAccountCopies`. */
    pluginElevenLabsSpending?: PluginSpendingShare
    /** This host's 3D models, for a recorded desktop's window (the Meshy plan's ticket 6, part 2), only with `pluginAccountCopies`. */
    pluginMeshyModels?: HostModelViews
    /** This host's sounds, for a recorded desktop's window (the plugins plan's slice 12, part 4b), only with `pluginAccountCopies`. */
    pluginElevenLabsSounds?: HostSoundViews
    workerSwarms?: boolean
    /** This host keeps what a desktop says of **Show every picture and video an agent makes** (ADR-0170, part 7). */
    everyAgentPicture?: boolean
    /** Delegation's own record of the host's threads (#1310), present only where a headless host runs delegation for them. */
    delegationViews?: DelegationViews
    /** Parent-to-parent coordination views for this host's threads (ADR-0216 Slice 3; Owl only). */
    coordinationViews?: ThreadCoordinationViews
    /** The host's own check queue (#1312), present only where a headless host keeps one: what its desktops' windows show of it. */
    checks?: CheckQueue
    /** The watch for detached runs (ADR-0204), present only where this machine looks for them: its runs from elsewhere (#2749). */
    detachedRuns?: Pick<DetachedRunWatch, 'foreignRuns' | 'subscribeForeign' | 'turnEnded' | 'stopForeign'>
    /** The next prompts this host builds for its threads (ADR-0173), present only while its `next-prompt` Owl answer is on. */
    nextPrompts?: { list(): readonly NextPromptEntry[]; subscribe(listener: (entry: NextPromptEntry) => void): () => void }
    /** Bringing changes back (#1030), true only when the host's Owl answer turns it on and it runs Git. */
    bringBack?: boolean }) {
    this.control = options.control
    this.supportsBabysitting = options.babysitting === true
    this.eventSource = options.events
    this.tools = options.tools
    this.usage = options.usage
    this.supportsUsage = options.usage !== undefined
    this.mayClearUsage = options.mayClearUsage ?? (client => mayGrantLocally(client).allowed)
  }

  get supportsHostFacts(): boolean { return this.options.facts !== undefined }
  get supportsWorkerSwarms(): boolean { return this.options.workerSwarms === true }
  get supportsEveryAgentPicture(): boolean { return this.options.everyAgentPicture === true }
  get supportsThreadStarts(): boolean { return this.options.threadStarts !== undefined }
  get supportsProjectOrigins(): boolean { return this.options.projectOrigins !== undefined }
  get supportsProjectSetup(): boolean { return this.options.setUpProject !== undefined }
  setUpProject(request: ProjectSetupRequest): Promise<ProjectSetupResult> {
    if (!this.options.setUpProject) return Promise.reject(new Error('This host does not set up copies of projects.'))
    return this.options.setUpProject(request)
  }
  get supportsHostDelegation(): boolean { return this.options.desktopDefaults !== undefined }
  /** Keeps a desktop's defaults for the client that sent them; the socket listener admits only a recorded desktop. */
  desktopDefaults(defaults: DesktopDefaultsInput, client: ClientIdentity): Promise<DesktopDefaultsReceipt> {
    if (!this.options.desktopDefaults) return Promise.reject(new Error('This host does not keep desktop defaults.'))
    return this.options.desktopDefaults.record(client.clientId, defaults)
  }
  get supportsPluginAccountCopies(): boolean { return this.options.pluginAccountCopies !== undefined }
  get supportsPluginMailCopies(): boolean { return this.options.pluginAccountCopies?.mail === true }
  get supportsPluginGitHubSignIn(): boolean { return this.options.pluginGitHubSignIn !== undefined }
  /** Who this machine's gh is signed in as; the socket listener answers only the desktop the launch script recorded. */
  pluginGitHubSignIn(): Promise<GitHubSignIn> {
    if (!this.options.pluginGitHubSignIn) return Promise.reject(new Error('This host runs no plugin tools.'))
    return this.options.pluginGitHubSignIn()
  }
  /** Keeps a copy a desktop sent; the socket listener admits only the desktop the launch script recorded. */
  /** A copy belongs to the desktop that sent it, so each of these is for one client: that desktop's own copies and no other's. */
  keepPluginAccountCopy(copy: PluginAccountCopy, client: ClientIdentity): Promise<PluginAccountCopyReceipt> {
    if (!this.options.pluginAccountCopies) return Promise.reject(new Error('This host does not keep account copies.'))
    return this.options.pluginAccountCopies.keep(copy, client.clientId)
  }
  removePluginAccountCopy(accountId: string, client: ClientIdentity): Promise<PluginAccountCopyRemoved> {
    if (!this.options.pluginAccountCopies) return Promise.reject(new Error('This host does not keep account copies.'))
    return this.options.pluginAccountCopies.remove(accountId, client.clientId)
  }
  pluginAccountCopies(client: ClientIdentity): Promise<HeldPluginAccountCopy[]> {
    if (!this.options.pluginAccountCopies) return Promise.reject(new Error('This host does not keep account copies.'))
    return this.options.pluginAccountCopies.list(client.clientId)
  }
  get supportsPluginMeshySpending(): boolean { return this.options.pluginAccountCopies !== undefined && this.options.pluginMeshySpending !== undefined }
  /** Keeps what a desktop said its copies spent, and answers with this host's own; the socket listener admits only a recorded desktop. */
  sharePluginMeshySpending(reports: readonly SpendingReport[], client: ClientIdentity): Promise<SpendingReport[]> {
    if (!this.options.pluginMeshySpending) return Promise.reject(new Error('This host does not share spending.'))
    return this.options.pluginMeshySpending.share(reports, client.clientId)
  }
  pluginMeshySpending(client: ClientIdentity): Promise<SpendingReport[]> {
    if (!this.options.pluginMeshySpending) return Promise.reject(new Error('This host does not share spending.'))
    return this.options.pluginMeshySpending.own(client.clientId)
  }
  get supportsPluginMeshyModels(): boolean { return this.options.pluginAccountCopies !== undefined && this.options.pluginMeshyModels !== undefined }
  get pluginMeshyModels(): HostModelViews | undefined { return this.supportsPluginMeshyModels ? this.options.pluginMeshyModels : undefined }
  get supportsPluginElevenLabsSounds(): boolean { return this.options.pluginAccountCopies !== undefined && this.options.pluginElevenLabsSounds !== undefined }
  get pluginElevenLabsSounds(): HostSoundViews | undefined { return this.supportsPluginElevenLabsSounds ? this.options.pluginElevenLabsSounds : undefined }
  /** Hears this host's own count change; the listener reads it for each desktop with `pluginMeshySpending`. */
  subscribePluginMeshySpending(listener: () => void): () => void { return this.options.pluginMeshySpending?.subscribe(listener) ?? (() => undefined) }
  get supportsPluginElevenLabsSpending(): boolean { return this.options.pluginAccountCopies !== undefined && this.options.pluginElevenLabsSpending !== undefined }
  /** As `sharePluginMeshySpending`, for the ElevenLabs copies a desktop sent, in whole cents. */
  sharePluginElevenLabsSpending(reports: readonly SpendingReport[], client: ClientIdentity): Promise<SpendingReport[]> {
    if (!this.options.pluginElevenLabsSpending) return Promise.reject(new Error('This host does not share spending.'))
    return this.options.pluginElevenLabsSpending.share(reports, client.clientId)
  }
  pluginElevenLabsSpending(client: ClientIdentity): Promise<SpendingReport[]> {
    if (!this.options.pluginElevenLabsSpending) return Promise.reject(new Error('This host does not share spending.'))
    return this.options.pluginElevenLabsSpending.own(client.clientId)
  }
  subscribePluginElevenLabsSpending(listener: () => void): () => void { return this.options.pluginElevenLabsSpending?.subscribe(listener) ?? (() => undefined) }
  get supportsDelegationViews(): boolean { return this.options.delegationViews !== undefined }
  /** Read from delegation's own record, never a snapshot, as the desktop's own window reads this computer's (#1029). */
  async delegationViews(threadId: string): Promise<DelegationsRead> {
    if (!this.options.delegationViews) throw new Error('This host does not run delegation for its threads.')
    const { made, received } = this.options.delegationViews.views(threadId)
    return { threadId, delegations: [...made], received: [...received] }
  }
  async delegationBrief(threadId: string): Promise<DelegationBrief> {
    if (!this.options.delegationViews) throw new Error('This host does not run delegation for its threads.')
    const text = this.options.delegationViews.brief(threadId)
    return text === undefined ? null : { threadId, text }
  }
  subscribeDelegationViews(listener: (change: DelegationViewsChange) => void): () => void {
    return this.options.delegationViews?.onViewsChanged(threadIds => listener({ threadIds })) ?? (() => undefined)
  }
  get supportsCoordinationViews(): boolean { return this.options.coordinationViews !== undefined }
  async coordinationViews(threadId: string): Promise<CoordinationRead> {
    if (!this.options.coordinationViews) throw new Error('This host does not have parent-thread coordination enabled.')
    const { sent, received } = this.options.coordinationViews.views(threadId)
    return { threadId, sent: [...sent], received: [...received] }
  }
  async coordinationReply(threadId: string, exchangeId: string): Promise<CoordinationReply> {
    if (!this.options.coordinationViews) throw new Error('This host does not have parent-thread coordination enabled.')
    const found = this.options.coordinationViews.replyAsync
      ? await this.options.coordinationViews.replyAsync(threadId, exchangeId)
      : this.options.coordinationViews.reply(threadId, exchangeId)
    return found === undefined ? null : { exchangeId, text: found.text, truncated: found.truncated }
  }
  subscribeCoordinationViews(listener: (change: CoordinationViewsChange) => void): () => void {
    return this.options.coordinationViews?.onViewsChanged(threadIds => listener({ threadIds })) ?? (() => undefined)
  }
  get supportsDetachedRunsElsewhere(): boolean { return this.options.detachedRuns !== undefined }
  detachedRunsElsewhere(): readonly DetachedRunElsewhere[] { return this.options.detachedRuns?.foreignRuns() ?? [] }
  subscribeDetachedRunsElsewhere(listener: () => void): () => void { return this.options.detachedRuns?.subscribeForeign(listener) ?? (() => undefined) }
  lookForDetachedRuns(): void { this.options.detachedRuns?.turnEnded() }
  async stopDetachedRunElsewhere(runId: string, mark: RunMark): Promise<string | null> {
    if (!this.options.detachedRuns) return DETACHED_RUN_NOT_STOPPED
    // Only a run it reports now, and only the same process: the watch's own words say why not.
    try { await this.options.detachedRuns.stopForeign(runId, mark); return null } catch (error) { return error instanceof Error ? error.message : DETACHED_RUN_NOT_STOPPED }
  }
  get supportsCheckQueueViews(): boolean { return this.options.checks !== undefined }
  /** The queue's own view, taken only after it changed, so a read copies nothing. */
  checkQueue(): readonly CheckQueueEntry[] | undefined { return this.options.checks?.view() }
  subscribeCheckQueue(listener: () => void): () => void { return this.options.checks?.subscribe(listener) ?? (() => undefined) }
  get supportsNextPrompts(): boolean { return this.options.nextPrompts !== undefined }
  nextPrompts(): readonly NextPromptEntry[] { return this.options.nextPrompts?.list() ?? [] }
  subscribeNextPrompts(listener: (entry: NextPromptEntry) => void): () => void { return this.options.nextPrompts?.subscribe(listener) ?? (() => undefined) }
  /** Read from the projects as the host last published them, without copying them. */
  projectOrigins(): Promise<ProjectOrigins> {
    if (!this.options.projectOrigins) return Promise.reject(new Error('This host does not report the repositories of its projects.'))
    return this.options.projectOrigins(this.view().host.projects)
  }
  get supportsPullRequestView(): boolean { return this.options.pullRequestView === true }
  get supportsThreadDelete(): boolean { return this.options.threadDelete === true }
  get supportsThreadFileLinks(): boolean { return this.options.threadFileLinks === true }
  get supportsThreadLinkedFiles(): boolean { return this.options.threadLinkedFiles === true }
  get supportsAgentsView(): boolean { return this.options.agentsView !== undefined }
  get supportsFileStaging(): boolean { return this.options.fileStaging === true }
  /** Reads the threads as the host last published them, without copying them. */
  async threadDelegations(threadId: string): Promise<HostThreadDelegations> {
    if (!this.options.agentsView) throw new Error('The Agents view is unavailable on this host.')
    return this.options.agentsView.delegations?.(threadId, this.view().host.threads) ?? { threadId, threads: [] }
  }
  get supportsThreadSnooze(): boolean { return this.control.supportsThreadSnooze === true }
  /** Owlets' Owl answer on this host (ADR-0213), so it lists `owlets`. */
  get supportsOwlets(): boolean { return this.options.owlets === true }
  /** The threads that are owlets (ADR-0213), which a phone is not shown, kept by the workspace rather than read per update. */
  owletThreadIds(): ReadonlySet<string> { return this.options.owletThreadIds?.() ?? NO_OWLETS }
  /** Every coordinator keeps the failures its clients have seen (ADR-0092). */
  readonly supportsFailureSeen = true
  get supportsBringBack(): boolean { return this.options.bringBack === true }
  async startHandover(threadId: string): Promise<{ readonly text: string } | null> {
    if (!this.options.threadStarts) throw new Error('Continuing an agent as a thread is unavailable on this host.')
    const built = this.options.threadStarts.startHandover(threadId)
    return built ? { text: startHandoverPrefix(built.text).trimEnd() } : null
  }
  async threadPrompts(threadId: string, beforeMessageId: string): Promise<AgentThreadPrompts | null> {
    return (await this.options.prompts?.threadPrompts(threadId, beforeMessageId)) ?? null
  }
  async threadWords(query: string): Promise<AgentThreadWords | null> {
    return (await this.options.prompts?.threadWords?.(query)) ?? null
  }
  hostFacts(): Promise<HostMachineReport> {
    if (!this.options.facts) return Promise.reject(new Error('This host does not report its machine facts.'))
    return this.options.facts()
  }

  usageRead(query: UsageLocalQuery): Promise<UsageLocalHostRead> {
    if (!this.usage) return Promise.reject(new Error('Usage is unavailable on this host.'))
    return this.usage.read(usageLocalQuerySchema.parse(query))
  }
  usageRefresh(providerIds?: ProviderId[], background = false): Promise<UsageLocalHostRead> {
    if (!this.usage) return Promise.reject(new Error('Usage is unavailable on this host.'))
    const named = providerIds === undefined ? undefined : usageProviderIdsSchema.parse(providerIds)
    return background ? this.usage.refresh(named, true) : this.usage.refresh(named)
  }
  usageClear(request: UsageLocalClearRequest, client: ClientIdentity): Promise<UsageLocalClearResult> {
    if (!this.usage) return Promise.reject(new Error('Usage is unavailable on this host.'))
    if (!this.mayClearUsage(client)) return Promise.reject(new Error(REMOTE_PERMISSION_DENIED))
    return this.usage.clear(usageLocalClearRequestSchema.parse(request))
  }

  /** Empty when no event source is wired: the window reads history through the thread detail today. */
  events(afterSeq: number, threadId?: string, limit?: number): StoredThreadEvent[] {
    return this.eventSource?.eventsAfter(afterSeq, threadId, limit) ?? []
  }

  subscribe(listener: (state: AgentState) => void): () => void {
    // Watcher publishes on every coordinator broadcast, just before this service hears that same broadcast. Handing on a
    // fresh shell for it copied the whole state a second time per update, so a Watcher change is handed on a microtask
    // later, and only when no broadcast has come since the latest Watcher change. A Watcher change on its own, or one after
    // the broadcast, still reaches clients.
    let sequence = 0, broadcastAt = 0, changedAt = 0, waiting = false, closed = false
    const off = this.control.subscribe(state => { broadcastAt = ++sequence; listener(state) })
    const forward = (): void => {
      changedAt = ++sequence
      if (waiting) return
      waiting = true
      queueMicrotask(() => { waiting = false; if (!closed && changedAt > broadcastAt) listener(this.view()) })
    }
    const watcherOff = this.options.watcher?.subscribe(forward)
    const phoneOff = this.watcherPhone?.subscribe(forward)
    return () => { closed = true; off(); watcherOff?.(); phoneOff?.() }
  }
  state(): AgentState { return this.control.get() }
  shell(): AgentState { return this.control.shell() }
  /** What a broadcast would carry now. A Watcher change handed on with a whole copy of the shell cost what a broadcast did. */
  view(): AgentState { return this.control.broadcastShell?.() ?? this.control.shell() }
  replyView(): AgentState { return this.control.replyShell?.() ?? this.view() }
  activeSelection(): Pick<AgentState, 'activeThreadId' | 'activeProjectId'> {
    if (this.control.activeSelection) return this.control.activeSelection()
    const { activeThreadId, activeProjectId } = this.view()
    return { activeThreadId, activeProjectId }
  }
  threadKind(threadId: string): AgentThread['kind'] {
    return this.control.threadKind ? this.control.threadKind(threadId) : this.control.shell().host.threads.find(thread => thread.id === threadId)?.kind
  }
  threadProvider(threadId: string): ProviderId | undefined { return this.control.threadProvider?.(threadId) }
  projectProvider(projectId: string): ProviderId | undefined { return this.control.projectProvider?.(projectId) }
  threadDetail(threadId: string): AgentThreadDetail | null { return this.control.threadDetail(threadId) }
  threadActivity(threadId: string, activityId: string): AgentActivity | null {
    return this.control.threadActivity ? this.control.threadActivity(threadId, activityId) : this.control.threadDetail(threadId)?.activities?.find(record => record.id === activityId) ?? null
  }
  async checkRequestAnswer(target: HostAnswerTarget, client: ClientIdentity): Promise<void> {
    if (!this.control.checkRequestAnswer) throw new RequestAnswerCheckRefusal('unsupported')
    await this.control.checkRequestAnswer(target, client)
  }
  subscribeThreadDetail(listener: (update: AgentThreadDetailUpdate) => void): () => void { return this.control.subscribeThreadDetail?.(listener) ?? (() => undefined) }
  questionPage(token: string): QuestionPageTarget | undefined { return this.control.questionPage?.(token) }
  questionPageOpened(token: string): void { this.control.questionPageOpened?.(token) }
  async attachmentPreview({ edge, ...request }: HostPreviewRequest): Promise<AgentAttachmentPreviewResult> {
    const whole = async (): Promise<AgentAttachmentPreviewResult> => await this.control.attachmentPreview?.(request) ?? null
    const reduced = this.options.reducedPictures
    return edge !== undefined && reduced ? await reduced.read(['preview', request.threadId, request.messageId, request.attachmentId], edge, whole) : await whole()
  }
  async threadMedia({ edge, ...request }: HostThreadMediaRequest): Promise<AgentThreadMediaResult> {
    if (this.options.threadMedia !== true) return null
    const whole = async (): Promise<AgentThreadMediaResult> => await this.control.threadMedia?.(request) ?? null
    const reduced = this.options.reducedPictures
    return edge !== undefined && reduced ? await reduced.read(['thread-media', request.threadId, request.activityId, request.mediaId], edge, whole) : await whole()
  }
  async threadMediaPart(request: AgentThreadMediaPartRequest): Promise<AgentThreadMediaPart> { return this.options.threadMedia === true ? await this.control.threadMediaPart?.(request) ?? null : null }
  get supportsThreadMedia(): boolean { return this.options.threadMedia === true }
  get supportsPictureEdges(): boolean { return this.options.reducedPictures !== undefined }
  async attachmentFile(request: HostAttachmentFileRequest): Promise<HostAttachmentFile> { return await this.control.attachmentFile?.(request) ?? null }
  stageAttachment(image: AgentAttachmentUpload): Promise<AgentAttachmentHandle> {
    if (!this.control.stageAttachment) return Promise.reject(new Error(HOST_CANNOT_STAGE_SCREENSHOTS))
    return this.control.stageAttachment(image)
  }
  stageAttachmentFile(file: AgentAttachmentFileUpload): Promise<AgentAttachmentHandle> {
    if (!this.control.stageAttachmentFile || this.options.fileStaging !== true) return Promise.reject(new Error(HOST_CANNOT_STAGE_FILES))
    return this.control.stageAttachmentFile(file)
  }
  /** Where a video's parts go on their way to the store, only while this host keeps files at all. */
  get videoUploadFolder(): string | undefined { return this.options.fileStaging === true ? this.control.attachmentUploadFolder : undefined }
  async attachmentContent(digest: string): Promise<AgentAttachmentContent | null> { return await this.control.attachmentContent?.(digest) ?? null }
  gitRefs(request: GitRefsRequest): Promise<GitRefsPage> {
    if (!this.control.gitRefs) return Promise.reject(new Error('Branches are unavailable on this host.'))
    return this.control.gitRefs(request)
  }
  gitChangedFiles(request: GitChangedFilesRequest): Promise<GitChangedFiles> {
    if (!this.control.gitChangedFiles) return Promise.reject(new Error('Changed files are unavailable on this host.'))
    return this.control.gitChangedFiles(request)
  }
  gitPullRequest(request: GitPullRequestRequest): Promise<GitPullRequestRead> {
    if (!this.control.gitPullRequest) return Promise.reject(new Error('Pull requests are unavailable on this host.'))
    return this.control.gitPullRequest(request)
  }
  gitPullRequestList(request: GitPullRequestListRequest): Promise<GitPullRequestListRead> {
    if (!this.control.gitPullRequestList) return Promise.reject(new Error('Pull requests are unavailable on this host.'))
    return this.control.gitPullRequestList(request)
  }
  // The folder browser reads this machine, not the coordinator, so it goes straight to the filesystem
  // rather than through `LocalHostControl`.
  hostFolders(request: HostFoldersRequest): Promise<HostFoldersResult> { return listHostFolders(request) }
  requestAnswerRecovery(threadId: string, providerId: ProviderId): RequestAnswerRecovery {
    return this.control.requestAnswerRecovery?.(threadId, providerId) ?? { uncertainRequestIds: [], completed: [] }
  }
  // A thread's Files, Changes and Agents, read as the window's own IPC reads them, with the same bounds.
  async threadFiles(request: FileListRequest): Promise<FilesResult<FileListing>> { return this.reads().threadFiles(request) }
  async threadFilePreview(request: FileRequest): Promise<FilesResult<FilePreview>> { return this.reads().threadFilePreview(request) }
  async threadFileLink(request: FileLinkRequest): Promise<FilesResult<FileLinkPreview>> { return this.reads().threadFileLink(request) }
  async threadLinkedFile(request: LinkedFileRequest): Promise<FilesResult<LinkedFile>> { return this.reads().threadLinkedFile(request) }
  async gitChanges(request: ToolListRequest): Promise<ToolsResult<GitChangeListing>> { return this.reads().gitChanges(request) }
  async gitReview(request: GitReviewRequest): Promise<ToolsResult<GitReview>> { return this.reads().gitReview(request) }
  async subagentPage(request: SubagentPageRequest): Promise<SubagentPage> { return this.reads().subagentPage(request) }
  async subagentAssignments(request: SubagentAssignmentsRequest): Promise<SubagentAssignmentsPage> { return this.reads().subagentAssignments(request) }
  get supportsAntigravitySwarmBoard(): boolean { return this.options.antigravitySwarmBoard === true && this.tools?.antigravitySwarmRead !== undefined }
  async antigravitySwarmRead(request: AntigravitySwarmReadRequest): Promise<AntigravitySwarmBoard> {
    if (!this.supportsAntigravitySwarmBoard) return emptyAntigravitySwarmBoard(request.threadId)
    return this.reads().antigravitySwarmRead!(request)
  }
  async antigravitySwarmImage(request: AntigravitySwarmImageRequest): Promise<AntigravitySwarmImage> {
    if (!this.supportsAntigravitySwarmBoard || !this.tools?.antigravitySwarmImage) return null
    return this.reads().antigravitySwarmImage!(request)
  }
  private reads(): HostThreadToolReads {
    if (!this.tools) throw new Error('Files, Changes and Agents are unavailable on this host.')
    return this.tools
  }
  async command(command: AgentCommand, client: ClientIdentity, answerDecisionId?: string): Promise<AgentState> {
    if (command.type !== 'observe-threads') return answerDecisionId ? this.control.commandShell(command, client, answerDecisionId) : this.control.commandShell(command, client)
    if (command.threadIds.length) this.observations.set(client.clientId, command.threadIds)
    else this.observations.delete(client.clientId)
    if (command.threadIds.length && command.shownThreadIds !== undefined) this.shownBy.set(client.clientId, command.shownThreadIds)
    else this.shownBy.delete(client.clientId)
    // What every client observes is what the host loads and streams, focused or not; only showing waits on the focus.
    const state = await this.control.commandShell({ type: 'observe-threads', threadIds: [...new Set([...this.observations.values()].flat())] }, client)
    // Showing threads changes the shell; the answer is read again, as a broadcast would carry it, not copied (#1760).
    return this.control.showThreads?.(this.shownThreads()) ? this.replyView() : state
  }
  /** Main reports the window's focus as it moves; gaining it shows the window's panes again, which reads their finish. */
  setWindowFocused(focused: boolean): void {
    if (focused === this.windowFocused) return
    this.windowFocused = focused
    this.control.showThreads?.(this.shownThreads())
  }
  /**
   * The threads some client shows: every client's observed threads, the window's only while it has the focus, and a
   * client that said which of its threads it shows (the socket server, for paired desktops behind another app) only those.
   */
  private shownThreads(): string[] {
    return [...new Set([...this.observations].flatMap(([clientId, ids]) => clientId === DESKTOP_WINDOW_CLIENT_ID && !this.windowFocused ? []
      : this.shownBy.get(clientId) ?? ids))]
  }
}
