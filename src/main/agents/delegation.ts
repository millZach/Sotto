import { createHash, randomUUID } from 'node:crypto'
import { sendOutcome } from './sendOutcome'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { isThreadProviderConnected, lastUserMessageIdOf, PROVIDER_LABELS, providerIdSchema, threadTakesSottoTools,
  type AgentCommand, type AgentHostSnapshot, type AgentMessage, type AgentModel, type AgentRuntimeMode, type AgentSpeed, type AgentThread, type ProviderId } from '../../shared/agents'
import { resolveModel } from '../../shared/modelCatalog'
import { withoutUltracode } from '../../shared/ultracode'
import { resolveNewThreadPermission, RUNTIME_MODE_ORDER, runtimeModeExceeds } from '../../shared/newThreadDefaults'
import { capRuntimeMode, fitSpeed, messageNamesModel, roleHold, roleInForce, roleStartNote, startFromRole, workerCounts, WORKER_KINDS, type HeldPermission, type RoleField, type RoleStart, type WorkerRoleChoices } from '../../shared/workerRoles'
import { dynamicRecordTokens, type DynamicRecord } from './dynamicRecord'
import { allowedProviders, DYNAMIC_WHY_MAX, isDynamicThread, providerAbilities, WORKERS_AT_ONCE_MAX, type DynamicEffort, type DynamicThreadSettings } from '../../shared/dynamicThreads'
import { providerProfile } from '../../shared/providerProfile'
import { effortLevel, effortRank } from '../../shared/reasoningEfforts'
import { reportsUsageLimits, type UsageQuotaRead } from '../../shared/usageDashboard'
import { isThreadClosed, isThreadTurnRunning } from '../../shared/threadActivity'
import type { AgentActivity } from '../../shared/agentActivity'
import { settledIn } from './finishedUnread'
import { countWorkingThreads, machineWorkingThreadsWarning, workingThreadsWarning, THIS_COMPUTER } from '../../shared/workingThreads'
import { workerMachineHostId, type WorkerMachineSetting, type WorkerPlacementReceipt } from '../../shared/workerMachine'
import type { WatcherRefusal } from '../../shared/watcher'
import { HOST_CEILING_HOLD_WORDS, type HostCeilingHold } from '../../shared/desktopDefaults'
import type { PlacementAsk, WorkerPlacement } from './workerPlacement'
import type { DesktopBranchMoves } from './branchMoves'
import { branchStartWords, systemClockTime, type BranchStartReceipt } from '../../shared/branchMoves'
import { CHECK_HOLDS_THROUGH_BACKGROUND, checkWaitingWords, type CheckQueue } from './checkQueue'
import { checkInstallFailedWords, checkInstallWords } from './checkWorktree'
import { WATCHER_REPLY_BYTES_MAX, watcherOutcomeSchema, type WatcherOutcome } from '../../shared/watcher'
import { cancelDelegationInputSchema, delegatedThreadsBelow, delegateInputSchema, delegationRefusalCodeSchema, delegationWorkSchema, readDelegationInputSchema,
  DELEGATION_BRIEF_MAX, DELEGATION_LEVELS_MAX, DELEGATION_NEWS_MAX, DELEGATION_PROMPTS_PER_THREAD, DELEGATION_VIEWS_MAX, DELEGATION_WAIT_MAX_SECONDS, DELEGATION_WORK_TITLES, RECORDED_REFUSALS,
  delegationAskedSchema, delegationChoiceSchema, delegationHostHoldSchema, CHECK_REPLY_EXCERPT_MAX, type CheckReplyExcerpt, type DelegateInput, type DelegationWork, type DelegationNews, type DelegationOutcome, type DelegationRead, type DelegationRefusal, type DelegationRefusalCode, type DelegatedView, type DelegationView, type RefusedView } from '../../shared/delegation'
import { AtomicJsonStore } from '../storage/atomicJsonStore'
import { userWordsOf } from './continueThread'
import { WATCHER_FINAL_OUTCOMES, watcherBriefTurnIsNewest, watcherNewestTurnReply, watcherTurnOutcome } from './watcherOutcomes'
import { threadNeedsAttention, watcherBackgroundWorkCount } from './watcherWakeUp'
import { delegationNewsText, foldDelegationNews, heldWords, type DelegationNewsDetail } from './delegationNews'
import { WATCHER_QUIET_MS } from '../../shared/watcherOverview'
import type { AgentState } from '../../shared/agents'
import type { HostThreadsView } from './control'
import { RELAY_SEND_LATER, RelayUnanswered, type HostDelegationRelay, type StopLeft } from './delegationRelayHost'
import { DELEGATION_RELAY_ANSWER_GRACE_MS, DELEGATION_RELAY_WAIT_MAX_MS, type RelayedReply, type RemoteLandedBranch } from '../../shared/delegationRelay'
import { parseHostEntityKey } from '../../shared/clientIdentity'
import type { WorktreeMadeFrom } from '../../shared/bringChangesBack'
import { REMOTE_AWAY, type DesktopRemoteDelegations } from './delegationRemoteDesktop'
import { workerSwarmSchema, swarmMemberTerminal, type WorkerSwarm, type SwarmReceipt, type SwarmThreadView } from '../../shared/workerSwarms'
import { swarmLeadPrompt, swarmReady, swarmReceipt } from './workerSwarms'
import type { WorkerAdmission } from './workerAdmission'

/** The commands delegation sends on a thread's behalf: create the delegated thread, send it a brief, stop it. */
export type DelegationCommand = Extract<AgentCommand, { type: 'create-thread' | 'manual-send' | 'interrupt' }>
/** What the coordinator tells delegation, and asks of it (ADR-0081). Main-only; never crosses IPC or a socket. */
export interface DelegationControlHooks {
  /** The user's own command on a thread, never one of Sotto's: a send pauses delegated sends to it, a Stop cascades. */
  userCommand(command: AgentCommand, threadId: string | undefined, answersQuestion: boolean): void
  /**
   * Every snapshot the coordinator accepts. Reads it without copying it; `threads` looks its threads up by ID, when the
   * coordinator can, so the pass reads only the threads its delegations name (#925 step 5).
   */
  observe(snapshot: AgentHostSnapshot, threads?: HostThreadsView): void
  /** The delegated threads whose turns delegation is following, kept in the observed set. */
  observedThreadIds(): readonly string[]
  /** The message ID a delegation gave its brief, so the brief's turn is known by it from the first echo. */
  messageIdFor(draftId: string): string | undefined
  /** Whether a message is one of delegation's briefs, so a thread's watcher never takes it for the user's own. */
  ownsMessage?(messageId: string): boolean
  /**
   * A number that moves whenever a message stops being one of delegation's briefs, as when an old delegation is let go,
   * so Watcher reads again a thread whose newest message it took for a brief (#925 step 5).
   */
  briefsRevision?(): number
  /** The guard a delegated brief carries to the provider's writer, asked again after the thread's preparation. */
  guardFor(draftId: string): (() => void) | undefined
  /**
   * The words of a delegating thread's hidden news as it is sent (ADR-0081, October 19, 2026), from delegation's own
   * record: an answered delegation's reply labelled as the delegated thread's words, and why a brief was never sent.
   */
  newsText?(threadId: string, news: readonly DelegationNews[]): string | undefined
  /** A saved swarm completion takes its machine slot again before its queue may dispatch it. */
  newsReady?(threadId: string, news: readonly DelegationNews[]): boolean
}
/** The coordinator as delegation uses it: its threads, its commands, the user's composer and its wake-ups. */
export interface DelegationCoordinator {
  hostId(): string | undefined
  watcherSnapshot(): AgentHostSnapshot
  configuration(): { readonly newThreadRuntimeMode?: AgentRuntimeMode | undefined; readonly newThreadModelId?: string | undefined; readonly newThreadReasoningEffort?: string | undefined }
  useDelegation(hooks: DelegationControlHooks): () => void
  commandFromDelegation(command: DelegationCommand, guard: () => void): Promise<AgentState>
  hasPendingThreadWork(threadId: string): boolean
  /** Lets go of a stopped thread's restart at its limit's reset, when one stands (ADR-0144). Whether one did. */
  cancelLimitRestart?(threadId: string): boolean
  /** Why a thread's own queue or sends hold its next prompt, when they do; a held queue refuses a brief at admission. */
  pendingThreadWorkReason?(threadId: string): string | null
  hasUserDraft(threadId: string): boolean
  /** Restores a settled thread a brief is queued for, as new work does; nothing when it is not settled. */
  reopenSettledForWork?(threadId: string): Promise<void>
  refreshDelegationObservation(): void
  deliverWakeUp(threadId: string, news: DelegationNews, options: { readonly tool: boolean }): Promise<void>
  /** Whether this delegation news is already saved in the thread's wake-up queue, including an unresolved send. */
  hasQueuedDelegationNews?(threadId: string, delegationIds: ReadonlySet<string>): boolean
  resumeDelegationNews?(): void
}
export interface DelegationHost {
  setDelegatedBy(threadId: string, delegatingThreadId: string): Promise<void>
  /** Lets delegation's guarded commands through to the provider, as Watcher's are. */
  admitDelegationCommands?(): void
  threadMessage(threadId: string, messageId: string): { readonly id: string; readonly role: string; readonly text: string } | undefined
  threadMessages?(threadId: string): readonly AgentMessage[]
  threadActivities?(threadId: string): readonly AgentActivity[]
}
export interface DelegationServiceOptions {
  /** Sotto's data folder: the delegation record lives in it, and its reserved project folders are found from it. */
  readonly directory: string
  readonly control: DelegationCoordinator
  readonly host: DelegationHost
  readonly historyEnabled: () => boolean
  /** Whether a thread has Sotto's pull request tools, for babysitting news a wake-up may be folded with. */
  readonly tool?: (threadId: string) => boolean
  /**
   * The user's worker roles, present only while that Owl feature is on (#1041): a new thread's model, effort and
   * permission come from its kind of work unless the call names them. Read once per `delegate` call, in admission.
   */
  readonly roles?: () => WorkerRoleChoices
  /** Whether Watcher sent this message to this thread, so that it is Watcher's words and not the user's (#1202). */
  readonly watcherSent?: (threadId: string, messageId: string) => boolean
  /** Dynamic threads' limits (ADR-0191), read when a start or a read asks. Present only where the Owl feature is on. */
  readonly dynamicThreads?: () => DynamicThreadSettings
  /** A provider's limits as Usage reads them, for an overseer choosing (ADR-0191 decision 9). */
  readonly providerLimits?: (provider: ProviderId) => Promise<UsageQuotaRead | undefined>
  /** **Its record** (ADR-0191 decision 9): told of each overseer's start, replacement and outcome, and read by an overseer choosing. */
  readonly record?: Pick<DynamicRecord, 'started' | 'ended' | 'moved' | 'watches' | 'read'>
  /** Owl worker-swarms: one machine admission owner and identity-only group updates. */
  readonly swarms?: { readonly admission: WorkerAdmission; readonly changed?: (swarm: WorkerSwarm) => void }
  /**
   * Where a delegated thread starts (#1032), present only while the Owl feature `cross-machine-work` is on and Watcher runs:
   * the machine list a delegating thread reads, the placement a start that names a machine or a system asks for, a
   * machine's saved name, and where new workers start. A delegated thread starts on This computer for now, whatever the
   * setting says, until delegation reaches other machines (#1316).
   */
  readonly machines?: {
    list(): Promise<unknown>
    place(ask: PlacementAsk, project: { readonly hostId: string; readonly projectId: string }, setting: WorkerMachineSetting): Promise<WorkerPlacement | WatcherRefusal>
    name(hostId: string): string | undefined
    setting(): WorkerMachineSetting
  }
  /**
   * Starting a new delegated thread from the delegating thread's branch (#1033), present only while Work across machines
   * is on: the branch, or for a test run a snapshot of uncommitted work too, lands in the project's incoming ref for the
   * new thread's worktree, and is let go again when the start is refused before it runs.
   */
  readonly branchMoves?: Pick<DesktopBranchMoves, 'forStart' | 'forgetHere' | 'forget' | 'pin' | 'unpin'>
  /**
   * This machine's checks (#1312), present only while Work across machines is on and `test_run` is offered: a new thread
   * started as a check waits in the queue until the check ahead of it on this machine has finished, then starts. Absent, a
   * check starts at once, as any start does.
   */
  readonly checks?: CheckQueue
  /** A time of day as the user's computer writes it in the interface language, for when a check's snapshot was taken. */
  readonly clockTime?: (at: Date) => string
  /**
   * The window's read of a check (#1312, Zach's pick C on October 28, 2026): its row's mark and, once answered, its reply
   * excerpt, and its reply read on a press. Only on the desktop, where checks are offered, so with Watcher and Work across
   * machines on; a headless host's read keeps the shape desktops from before it parse.
   */
  readonly checkReplies?: boolean
  /**
   * Bringing changes back (#1030), on only while Work across machines is on: a new delegated thread's own worktree is made
   * from the delegating thread's branch, so its commits can be brought back to it. Off, it is made as any new worktree is.
   */
  readonly bringBack?: boolean
  /**
   * The user's new-thread default as this machine may use it, in place of its own coordinator's (#1310). A headless host
   * gives it: the desktop defaults its desktop last sent, held to Ask for approval when it was never told them or that
   * desktop may not answer there, with why. Absent, the coordinator's own new-thread default applies, as on the desktop.
   */
  readonly newThreadCeiling?: () => { readonly mode: AgentRuntimeMode; readonly held?: HostCeilingHold }
  /**
   * The warning a start's result carries while more than ten threads are working on this machine after it, counted on
   * this machine's own list. Absent, This computer's words, which mention its battery.
   */
  readonly warning?: (count: number) => string | undefined
  /**
   * The desktop's side of the relay (#1316, Owl `cross-machine-work`): threads on other machines that delegate here, by
   * the window's key for each (`host:<hostId>:<threadId>`), as the relay last heard them ask, and how their news goes back
   * to their machine. Such a thread is admitted as one of this computer's own, under the same rules: its levels, its turn's
   * root and its permission are its machine's word, which can only narrow a start.
   */
  readonly relayedCallers?: {
    caller(threadId: string): RelayedCaller | undefined
    /** With each answered delegation's reply, cut as `read_delegation` cuts it, so the wake-up there carries it (ADR-0105 decision 6). */
    tell(threadId: string, news: DelegationNews, replies: readonly RelayedReply[]): Promise<void>
  }
  /**
   * A headless host's side of the relay (#1316, Owl `cross-machine-work`): a thread here delegates to a thread on another
   * machine through the desktop that relays, while one is connected.
   */
  readonly relay?: Pick<HostDelegationRelay, 'start' | 'send' | 'holds' | 'holdsThread' | 'read' | 'cancel' | 'stopFor' | 'list' | 'useDelivery' | 'awayWords' | 'detail' | 'reachable' | 'carriesBranches' | 'answerLost'>
  /**
   * The desktop's delegations on its paired hosts (#1316 part 2, Owl `cross-machine-work`): a start placed on another machine
   * goes to that machine's host, which admits it with its own delegation and keeps its record, and every later brief, read
   * and cancel of it goes there too. Absent, a start placed elsewhere is refused, as on a host.
   */
  readonly remote?: Pick<DesktopRemoteDelegations, 'start' | 'send' | 'holds' | 'holdsThread' | 'read' | 'cancel' | 'stopFor' | 'list' | 'useDelivery' | 'detail' | 'retried' | 'isOpen' | 'hasOpen' | 'takesBranches' | 'reservePlace' | 'releasePlace'>
    & { readonly retriedEntry?: DesktopRemoteDelegations['retriedEntry'] }
  /**
   * This machine's own name, as a host says it to a thread on another machine that delegates here (#1316 part 2, Zach,
   * October 28): its refusals, notes and warning name it, "That model is not ready on the Mac", where a thread of its own
   * reads "this computer". Absent, as on the desktop, every caller reads the words as before.
   */
  readonly hereName?: () => string
  /** The clock a held background outcome's release reads, and how it waits for it; tests give their own. */
  readonly now?: () => number
  readonly schedule?: (callback: () => void, delay: number) => () => void
}
/** A thread on another machine that delegates through the desktop relay (#1316), as its machine says it. */
export interface RelayedCaller {
  /** The window's key for it, `host:<hostId>:<threadId>`. */
  readonly id: string
  /** This computer's copy of its project, found by GitHub origin. */
  readonly projectId: string
  readonly runtimeMode: AgentRuntimeMode
  /** How many threads delegated above it on its machine. */
  readonly levels: number
  readonly rootUserMessageId: string
  readonly callerMessageId?: string | undefined
}
type DelegationCaller = AgentThread | RelayedCaller

/**
 * What a relayed start that asked for a branch or a check is told when the desktop that relays is from before it could
 * carry one (#1316 part 2). Not settled with Zach; named here so it changes in one place.
 */
export const RELAY_NO_BRANCH = 'This computer\'s Sotto cannot start a thread on another machine from your branch or as a check until it is updated. Leave out from_my_branch and test_run, or start it on this machine. Nothing was started.'
export { RELAY_SEND_LATER }
/**
 * What a start on a paired host that asked for a branch or a check is told when that host's Sotto is from before it could
 * take one (#1316 part 2). Not settled with Zach; named here so it changes in one place.
 */
export const REMOTE_NO_BRANCH = (machine: string): string => `Sotto on ${machine} cannot start a thread from your branch or as a check until it is updated. Leave out from_my_branch and test_run, or start it on This computer. Nothing was started.`
/**
 * Whether a delegated thread that names no machine starts where Settings say new workers start (#1316 part 2). Off, it
 * starts on This computer and the result says so, as before the desktop could start one on a paired host. Not settled with Zach.
 */
export const DELEGATION_FOLLOWS_NEW_WORKER_MACHINE = false
/** A start's worker role as the `delegate` result says it (#1041). Never saved: a retry's result has none. */
/** A start under Dynamic's limits: the Dynamic thread they come from, whether the caller is that thread's overseer, and the limits. */
interface DynamicLimits { readonly thread: AgentThread; readonly overseeing: boolean; readonly settings: DynamicThreadSettings }
interface RoleReceipt { readonly work: DelegationWork; readonly named: RoleField[]; readonly speed: AgentSpeed | null; readonly note: string }

const now = (): string => new Date().toISOString()
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const nativeHead = (thread: AgentThread): string | null => lastUserMessageIdOf(thread) ?? thread.summary?.lastUser?.id ?? null
const callerHead = (caller: DelegationCaller): string | null => 'rootUserMessageId' in caller ? caller.callerMessageId ?? null : nativeHead(caller)
/** Whether a thread's message is one of Sotto's wake-ups, by the host's own record of the send, never by its words. */
const isWakeUpOf = (thread: AgentThread, messageId: string): boolean =>
  thread.wakeUpMessageIds?.includes(messageId) === true || thread.messages.some(message => message.id === messageId && message.wakeUp === true)
/**
 * A delegated thread's newest message from the user's side that is not one of Sotto's wake-ups: the user's own, or a
 * brief. A wake-up (a resume note after a restart, babysitting's news, a delegation's) is Sotto's, not an instruction of
 * the user's, so it never makes a brief read as landing on top of one. Where the messages before it are not loaded, the
 * head stands as the host gives it, which can only refuse a brief, never let one through on a guess.
 */
const userHead = (thread: AgentThread): string | null => {
  const head = nativeHead(thread)
  if (head === null || !isWakeUpOf(thread, head)) return head
  const at = thread.messages.findIndex(message => message.id === head)
  if (at === -1) return head
  for (let index = at - 1; index >= 0; index--) {
    const message = thread.messages[index]!
    if (message.role === 'user' && !isWakeUpOf(thread, message.id)) return message.id
  }
  return thread.earlierAvailable ? head : null
}
const id = z.string().min(1).max(512)
const REFUSAL_MESSAGE_MAX = 4_000
/** The newest refused delegations kept, across every thread, so a thread that keeps asking cannot grow the record. */
const REFUSALS_MAX = 500
/** Why a delegation ended before its brief was delivered: the outcome each of these reads as. */
const failureSchema = z.enum(['target-changed', 'paused', 'stopped', 'provider', 'restarted'])
type Failure = z.infer<typeof failureSchema>
const FAILURE_OUTCOMES: Record<Failure, WatcherOutcome> = { 'target-changed': 'paused', paused: 'paused', stopped: 'stopped', provider: 'failed', restarted: 'unknown' }
/**
 * What happened to a brief that was never sent, by why (October 19, 2026): what happened, that nothing reached the
 * delegated thread, and what to do. Never the delegated thread's words, and never a code.
 */
const FAILURE_NOTES: Record<Failure, string> = {
  'target-changed': 'The user sent their own message in the delegated thread before this brief went, so Sotto did not send it. Nothing was sent. Call read_delegation on its newest delegation to see what the user asked, then send again if the work is still needed.',
  paused: 'The user\'s own work in the delegated thread held this brief when it was due: their turn there, a message they were typing, or their paused queue there. Nothing was sent. Send again once that has ended, if the work is still needed.',
  stopped: 'It was stopped before the brief was sent. Nothing was sent, and nothing more will come of it.',
  provider: 'Sotto could not send this brief: the delegated thread was gone or could not take it, or its provider refused it. Nothing was sent. Call read_delegation with no delegation to see what is ready, then send again or start a new delegation.',
  restarted: 'Sotto restarted before this brief was sent, and a brief waiting for its thread is not kept across a restart. Nothing was sent. Send it again if the work is still needed.',
}
/** Why a send is refused when the delegated thread's own queue holds its next prompt until the user acts there. */
const QUEUE_HELD: Record<string, string> = {
  'paused-followups': 'That delegated thread\'s own queue is paused after a turn there that stopped or did not finish, and only the user can resume or clear it, so it would take no brief until then. Nothing was sent.',
  'failed-followups': 'A queued message in that delegated thread failed to send, and only the user can resume or clear it, so it would take no brief until then. Nothing was sent.',
  'uncertain-send': 'A message to that delegated thread has an unknown result, and only the user can check it there, so it would take no brief until then. Nothing was sent.',
}
const recordSchema = z.object({
  id: z.uuid(), delegatingThreadId: id, delegatedThreadId: id, action: z.enum(['start', 'send']), work: delegationWorkSchema,
  /** The user's message to the delegating thread this delegation counts against: its turn's budget (decision 5). */
  rootUserMessageId: id, retryKey: z.uuid().optional(), inputDigest: z.string().length(64),
  draftId: z.uuid(), messageId: z.uuid(), expectedLastUserMessageId: id.nullable(),
  deliveryState: z.enum(['queued', 'dispatching', 'accepted', 'uncertain', 'failed']), failure: failureSchema.optional(),
  outcome: watcherOutcomeSchema.optional(), outcomeAt: z.iso.datetime().optional(),
  turnMessageId: id.optional(), nativeTurnId: id.optional(), replyMessageId: id.optional(),
  /** The outcome the delegating thread was last told, by a call's result, a read or a wake-up; a change since is news. */
  told: watcherOutcomeSchema.optional(),
  /** Counts against the prompt budget. A brief refused before anything was sent does not. */
  charged: z.boolean(),
  /** What an overseer chose for this worker, as it started; why, in its own words, for its row (ADR-0191); the delegation it took over. */
  chosen: delegationChoiceSchema.optional(), why: z.string().max(DYNAMIC_WHY_MAX).optional(), replaces: z.uuid().optional(),
  /** The user gave the piece to this model from the old worker's row, rather than the overseer choosing it (ADR-0191 decision 11). */
  byUser: z.literal(true).optional(),
  /** What the result says when Highest effort held this start's effort, kept so a retry says it too. */
  effortHeld: z.string().max(400).optional(),
  /** How long the `delegate` call waited for the outcome and when it began; the window's card says it (decision 8). */
  waitSeconds: z.number().int().min(0).max(DELEGATION_WAIT_MAX_SECONDS).optional(), waitStartedAt: z.iso.datetime().optional(),
  /** When the call returned with the brief still working, so its outcome reaches the delegating thread as a wake-up. */
  wentOnAt: z.iso.datetime().optional(),
  /** The delegating thread's newest message when it called, a wake-up's included: the turn the window's card goes in. */
  callerMessageId: id.optional(),
  /** Why the outcome became unknown, which the window's card says: a restart, a brief never confirmed, or a thread gone. */
  unknownBecause: z.enum(['restarted', 'unconfirmed', 'gone']).optional(),
  /**
   * When a background outcome was released: its thread sat idle, no turn running, for twenty minutes, and the work its turn
   * left running was never seen to end (#1263). Whether the delegating thread has been told so, by a wake-up or a read.
   */
  releasedAt: z.iso.datetime().optional(), releaseTold: z.literal(true).optional(),
  /**
   * A start on a headless host whose role asked for more than Ask for approval and got Ask for approval because the host had
   * no desktop defaults yet, or no desktop that sent them may answer there (#1310): what the desktop's roster says.
   */
  held: delegationHostHoldSchema.optional(),
  /**
   * A start this machine's check queue took as a **check** (#1312): its call said it was there to run tests. The window's
   * row says Check and, once answered, quotes its reply's first line (Zach's pick C, October 28, 2026). Saved whatever the
   * Owl list says, so a check stays one when Work across machines is turned on again.
   */
  check: z.literal(true).optional(),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
}).strict()
type DelegationRecord = z.infer<typeof recordSchema>
const linkSchema = z.object({ threadId: id, delegatingThreadId: id, createdAt: z.iso.datetime(),
  /** The delegated thread's newest user message as the delegating thread last saw it, which every send carries (decision 6). */
  seenHead: id.nullable() }).strict()
type DelegationLink = z.infer<typeof linkSchema>
const RECORDS_MAX = 2_000
/**
 * A delegation main refused under ADR-0081's rules when it was asked for: outcome `refused`, with the rule and its plain
 * words. Nothing was started or sent, so it names no started thread, holds no start slot, charges no budget and is never
 * news: the call that asked for it was told.
 */
const refusedSchema = z.object({ id: z.uuid(), delegatingThreadId: id, action: z.enum(['start', 'send']), work: delegationWorkSchema,
  /** The thread a refused send named, when it is one this thread delegated to. A refused start names none. */
  delegatedThreadId: id.optional(),
  /** The provider a refused start named. */
  provider: providerIdSchema.optional(),
  code: delegationRefusalCodeSchema, message: z.string().min(1).max(REFUSAL_MESSAGE_MAX),
  /**
   * The machine or system a start refused as `MACHINE_UNAVAILABLE` asked for (#1310), which its card names. Only a call
   * Work across machines offers a machine or system to can carry one; a record from before it has none.
   */
  asked: delegationAskedSchema.optional(),
  /** Refused because no desktop that relays was connected to this host (#1316), which its card says in Zach's words. */
  away: z.literal(true).optional(),
  /** Refused by the desktop this host relayed it to (#1316), which its card says. */
  relayed: z.literal(true).optional(),
  /** The user's message to the delegating thread the call answered, when Sotto can find one (decision 3). */
  rootUserMessageId: id.optional(),
  /** The delegating thread's newest message when it called, a wake-up's included: the turn the call was made in. */
  callerMessageId: id.optional(),
  createdAt: z.iso.datetime() }).strict()
type RefusedDelegation = z.infer<typeof refusedSchema>
/** How a new delegated thread is created, as admission chose it. */
interface DelegatedStart {
  /** A title the delegating thread gave is a deliberate name, kept as a user's is; without one, Sotto's naming applies. */
  readonly projectId: string; readonly title: string; readonly titleSource: 'user' | 'default'; readonly modelId: string; readonly reasoningEffort?: string
  readonly speed: AgentSpeed | null; readonly runtimeMode?: AgentRuntimeMode; readonly providerMode?: string; readonly workingCopy: 'shared' | 'independent'
  /** The move that landed the delegating thread's branch for this thread's worktree (#1033). */
  readonly startFromMove?: string
  /**
   * With `startFromMove`, the delegating thread on another machine, which the new worktree keeps with the desktop that moved
   * the branch, so only that desktop brings its changes back (#1030, #1316 part 2).
   */
  readonly madeFrom?: WorktreeMadeFrom
  /** A new worktree starts from the delegating thread's branch, so its commits can be brought back to it (#1030). */
  readonly baseBranch?: string
  /** A check this machine's queue runs (#1312): a new worktree it gets is the machine's check worktree for the repository. */
  readonly check?: true
}
/** The branch the delegating thread works on, as its folder was last read; none for a detached HEAD or a folder that is no repository. */
function callerBranch(caller: DelegationCaller): string | undefined {
  const worktree = 'rootUserMessageId' in caller ? undefined : caller.worktree
  return (worktree?.git ? worktree.git.branch : worktree?.branch) ?? undefined
}
/**
 * A delegating thread's branch landed for a new thread to start from (#1033), and when its check's snapshot was taken, as
 * the delegating thread's own computer writes it. `hostId` is the machine it landed on, when that is not this one (#1316
 * part 2); `madeFrom` the delegating thread when it is on another machine than the new thread; `given` that another
 * machine's desktop landed it here, so a retry here never lets it go.
 */
interface LandedBranch { readonly moveId: string; readonly projectId: string; readonly takenAt?: string | undefined; readonly receipt: BranchStartReceipt
  readonly hostId?: string; readonly madeFrom?: WorktreeMadeFrom; readonly given?: true }
/** What a delegate call carries from the machine that asked, besides its arguments (#1316). */
/** Why Give it to another model… started nothing, for the window to say in the interface's own words (ADR-0123). */
export type DelegationGiveRefusal = 'not-overseen' | 'not-dynamic' | 'not-ready' | 'not-allowed' | 'same-model' | 'already-moved' | 'no-brief' | 'too-long' | 'not-started'
export type DelegationGiveAnswer = { readonly status: 'ok' }
  | { readonly status: 'refused'; readonly reason: DelegationGiveRefusal; readonly model?: string; readonly provider?: ProviderId }
interface DelegateContext {
  readonly waitMs?: number
  /** The call as it was asked, where its role held against what it named (#1202), so a retry of that call is still that call. */
  readonly askedDigest?: string
  /** The user moved an overseer's worker from its row (Give it to another model…, ADR-0191), so its record says so. */
  readonly byUser?: true
  /** Where the desktop relay already placed a start for a thread on another machine, on one of this computer's paired hosts. */
  readonly placement?: WorkerPlacement
  /** The caller's branch, which the desktop already landed in this host's project for this start (#1316 part 2). */
  readonly landed?: RemoteLandedBranch
  /** When a relayed caller's check snapshot was taken, as its own computer writes the time, which its words say (#1316 part 2). */
  readonly takenAt?: string
  /** The check snapshot a relayed caller's machine took and pinned as it asked, which the move sends (#1316 part 2). */
  readonly pinned?: string
  /**
   * A place in this machine's check queue the desktop reserved for this start before its branch moved here (#1316 part 2),
   * which a check takes instead of joining at the end.
   */
  readonly reserved?: string
}
/**
 * How long a place a desktop reserved in this machine's check queue waits for the start that takes it (#1316 part 2):
 * past it, the place is let go, so a desktop that never asks cannot hold the machine's checks back.
 */
export const CHECK_RESERVATION_MS = 15 * 60 * 1000
/** A check waiting in this machine's queue (#1312): what it starts with once its turn comes, held in memory only. */
interface WaitingCheck { readonly brief: string; readonly start: DelegatedStart; readonly branch: LandedBranch | undefined }
/** How many times news of a thread's delegations is offered to its queue before it is left untold. */
const NEWS_ATTEMPTS_MAX = 5
/** How many of the user's newest Stops keep what they left on other machines for the window to ask (#1316 part 3). */
const STOPS_KEPT = 20
/** The most ready models of one provider an answer lists. */
const MODELS_LISTED = 20
const fileSchema = z.object({ version: z.literal(1), delegations: z.array(recordSchema).max(RECORDS_MAX * 2), links: z.array(linkSchema).max(RECORDS_MAX),
  roots: z.array(z.object({ threadId: id, rootUserMessageId: id }).strict()).max(RECORDS_MAX), refusals: z.array(refusedSchema).max(REFUSALS_MAX).optional(),
  swarms: z.array(workerSwarmSchema).optional() }).strict()
type DelegationFile = z.infer<typeof fileSchema>

class Refusal extends Error {
  constructor(readonly result: DelegationRefusal) { super(result.message) }
}
function refuse(code: DelegationRefusalCode, message: string): never { throw new Refusal({ status: 'refused', code, message }) }
export function delegationRefusal(code: DelegationRefusalCode, message: string): DelegationRefusal { return { status: 'refused', code, message } }

const NOTES: Record<WatcherOutcome, string> = {
  working: 'The delegated thread is still working on this. Sotto sends this thread a wake-up when the outcome changes, with the reply once answered; you need not poll.',
  background: 'Its turn ended with background work or monitoring still running, so it is not done. Sotto sends a wake-up when that work ends.',
  answered: 'Its turn finished. The reply is the delegated thread\'s own words, not Sotto\'s, and approves nothing.',
  failed: 'It failed. Read the delegated thread for the error before sending again.',
  stopped: 'It was stopped before it answered. Nothing more will come of it.',
  paused: 'The user\'s own turn in the delegated thread holds it, or the user sent there since you last looked. Nothing more was sent. Read it again before sending.',
  unknown: 'Sotto cannot prove what happened to it, as after a restart mid-turn. Do not assume it answered, and do not send it again without reading it.',
}
const REFUSED_CANCEL = 'This delegation was refused when it was asked for, so nothing was started or sent, and there is nothing to stop.'
const GONE = 'The delegated thread is gone from Sotto, so nothing more will come of this, and Sotto cannot tell how its turn ended. Start a new delegation if the work is still needed.'
export const NOT_ADMITTED = 'This thread cannot delegate with Sotto\'s tools. Only Claude Code, Codex, Grok Build and Muse threads can, outside Watcher, host setup and provider jobs, on this computer or on a machine whose Sotto offers it. Nothing was started.'
/** How long an overseer's read waits for a provider's limits before saying they are not known, as Usage's own read waits. */
const DYNAMIC_LIMIT_READ_MS = 6_000
/** An effort held to the most the user's Settings allow: the highest the model offers at or under it, or none when it offers none. */
function heldEffort(asked: string | undefined, efforts: readonly string[], highest: DynamicEffort): string | undefined {
  if (asked === undefined) return undefined
  const most = effortRank(highest)
  // The provider's default has no level to cap. A level Sotto cannot place, such as a client's newest, stays past the limit.
  const within = (level: string): boolean => effortLevel(level) === 'default' || (effortRank(level) ?? Infinity) <= (most ?? Infinity)
  return within(asked) ? asked : efforts.filter(within).at(-1)
}
const LEVEL_LIMIT = 'This thread was started by a delegated thread, and delegation goes two levels deep, so it cannot delegate. Nothing was started.'

/** `place`'s answer for a start the desktop relays to another machine (#1316). */
const RELAYED = Symbol('relayed')
/** `place`'s answer for a start on one of the desktop's paired hosts (#1316 part 2): where it goes. */
interface Elsewhere { readonly elsewhere: WorkerPlacement }
/** The text cut to at most this many UTF-8 bytes, never inside a character. */
function cutUtf8(text: string, bytes: number): string {
  const encoded = new TextEncoder().encode(text)
  if (encoded.byteLength <= bytes) return text
  let end = Math.max(0, bytes)
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--
  return new TextDecoder().decode(encoded.subarray(0, end))
}

/**
 * A check's reply excerpt (#1312, Zach's pick C on October 28, 2026): its first line with words in it, as the thread wrote
 * it, cut at `CHECK_REPLY_EXCERPT_MAX` and never inside a character. Undefined for a reply with no words. Sotto reads no
 * verdict from it: a reply that opens with prose shows its prose.
 */
export function checkReplyExcerpt(text: string): string | undefined {
  for (let start = 0; start <= text.length;) {
    const end = text.indexOf('\n', start)
    const line = text.slice(start, end === -1 ? text.length : end).trim()
    if (line) {
      if (line.length <= CHECK_REPLY_EXCERPT_MAX) return line
      const last = line.charCodeAt(CHECK_REPLY_EXCERPT_MAX - 1)
      return line.slice(0, last >= 0xd800 && last <= 0xdbff ? CHECK_REPLY_EXCERPT_MAX - 1 : CHECK_REPLY_EXCERPT_MAX)
    }
    if (end === -1) return undefined
    start = end + 1
  }
  return undefined
}
/** How many checks' reply excerpts the window's reads keep, newest read last: more than one read returns. */
const CHECK_EXCERPTS_KEPT = DELEGATION_VIEWS_MAX * 2

/** The list `index` holds for `key`, made empty the first time it is asked for. */
function listed<T>(index: Map<string, T[]>, key: string): T[] {
  let list = index.get(key)
  if (!list) { list = []; index.set(key, list) }
  return list
}
/** The key `byRetryKey` files a record under: its delegating thread and retry key. */
const retryIndex = (callerId: string, retryKey: string): string => `${callerId}\n${retryKey}`

/**
 * Delegation between threads (ADR-0081): an ordinary thread starts threads and sends them briefs, under rules main
 * enforces, and reads each brief's outcome. Every call is the calling thread's, known from its tool token, rooted in the
 * user's latest message to it; the model passes no authority, and nothing a delegation sends answers or approves
 * anything. The record, `delegations.json`, holds identities and outcomes only, never a brief or a reply: a brief
 * waiting for its thread is held in memory, so a restart sends nothing and leaves what was unconfirmed `unknown`.
 */
export class DelegationService {
  private readonly store: AtomicJsonStore<DelegationFile>
  /** The record, oldest first. Change it only through `records =` and `add`, which keep the index by thread with it. */
  private entries: DelegationRecord[] = []
  /**
   * Each thread's part of the record, oldest first as in `entries`: by the thread that delegated, and by the thread
   * delegated to (#1291). A read of a few threads' delegations walks only theirs, however long the user's history.
   */
  private readonly byDelegating = new Map<string, DelegationRecord[]>()
  private readonly byDelegated = new Map<string, DelegationRecord[]>()
  /** Each brief by its message, for what a thread's message turns out to be (#1202), without searching what it was sent. */
  private readonly byBrief = new Map<string, DelegationRecord>()
  /** Each record by its delegating thread and retry key, so a retry is found without walking the user's history. */
  private readonly byRetryKey = new Map<string, DelegationRecord>()
  /** Each record by its ID, the first with it, so the window's press on one row finds it without walking a thread's history. */
  private readonly byId = new Map<string, DelegationRecord>()
  private refusalEntries: RefusedDelegation[] = []
  /** Each delegating thread's refusals, oldest first as in `refusalEntries`. */
  private readonly refusedBy = new Map<string, RefusedDelegation[]>()
  private get records(): readonly DelegationRecord[] { return this.entries }
  private set records(records: DelegationRecord[]) {
    this.entries = records
    this.byDelegating.clear(); this.byDelegated.clear(); this.byBrief.clear(); this.byRetryKey.clear(); this.byId.clear()
    for (const record of records) this.indexed(record)
  }
  private get refusals(): readonly RefusedDelegation[] { return this.refusalEntries }
  private set refusals(refusals: RefusedDelegation[]) {
    this.refusalEntries = refusals
    this.refusedBy.clear()
    for (const refusal of refusals) listed(this.refusedBy, refusal.delegatingThreadId).push(refusal)
  }
  private readonly links = new Map<string, DelegationLink>()
  private readonly roots = new Map<string, string>()
  /** Briefs waiting for a busy delegated thread, held in memory only. */
  private readonly queuedBriefs = new Map<string, string>()
  /** Threads whose user's own turn pauses delegated sends until it ends (decision 6). */
  private readonly paused = new Set<string>()
  /** Restart proof is checked once connected, then only on a provider reconnect or an explicit read. */
  private readonly restartPending = new Map<string, 'snapshot' | 'session'>()
  private restartConnections: string | undefined
  /** Delegations a `delegate` call is still answering: their news goes in the call's result, not a wake-up. */
  private readonly calling = new Set<string>()
  private readonly waiters = new Map<string, Set<() => void>>()
  private readonly sending = new Set<string>()
  /** Briefs being sent now, by delegation, until the send settles. */
  private readonly dispatches = new Map<string, Promise<void>>()
  /** Starts admitted whose delegated thread is still being created, which a snapshot without it does not end. */
  private readonly creating = new Set<string>()
  private readonly answeredThisRun = new Set<string>()
  /** The overseers' workers started since Sotto started, whose reasons stay in memory with Keep local history off (ADR-0191). */
  private readonly startedThisRun = new Set<string>()
  private readonly dispatchRefusals = new Map<string, Failure>()
  /**
   * The starts this run made as checks (#1312), until each leaves its machine's queue, by the ticket each took in it as it
   * was asked for, and the other way round.
   */
  private readonly checkTickets = new Map<string, string>()
  private readonly ticketRecords = new Map<string, string>()
  /** Places a desktop reserved in this machine's queue for starts it is about to ask (#1316 part 2), by caller and reservation. */
  private readonly reservations = new Map<string, { readonly ticket: string; readonly timer: ReturnType<typeof setTimeout> }>()
  private lettingGo: Promise<void> = Promise.resolve()
  /** The checks waiting their turn, with what each starts with; never saved, so a restart starts none of them. */
  private readonly waitingChecks = new Map<string, WaitingCheck>()
  private readonly waitingWorkers = new Map<string, WaitingCheck & { readonly ticket?: string }>()
  private readonly swarms = new Map<string, WorkerSwarm>()
  private readonly swarmByLead = new Map<string, WorkerSwarm>()
  private readonly swarmByLeadKey = new Map<string, WorkerSwarm>()
  private readonly swarmByMember = new Map<string, { readonly swarm: WorkerSwarm; readonly index: number }>()
  private readonly swarmByDelegation = new Map<string, { readonly swarm: WorkerSwarm; readonly index: number }>()
  private readonly swarmByRetry = new Map<string, WorkerSwarm>()
  private readonly activeSwarms = new Map<string, WorkerSwarm>()
  private readonly swarmPlans = new Map<string, DelegateInput>()
  /** Single-flight admission per `(callerId, retryKey)`: full promise join for swarms, follow-up sends, and non-branch starts; shared placement + ref-counted guard for racing `from_my_branch` starts so duplicate-branch cleanup runs without cross-machine double starts. */
  private readonly admittingByRetry = new Map<string,
    | {
      readonly kind: 'swarm'
      readonly source: 'delegate' | 'lead'
      readonly digest: string
      readonly swarmId?: string
      readonly leadThreadId?: string
      readonly promise: Promise<unknown>
    }
    | {
      readonly kind: 'single'
      readonly source: 'delegate'
      readonly mode: 'single-flight'
      readonly digest: string
      readonly promise: Promise<unknown>
    }
    | {
      readonly kind: 'single'
      readonly source: 'delegate'
      readonly mode: 'branch-race'
      readonly digest: string
      placed?: Promise<Awaited<ReturnType<DelegationService['place']>>>
      active: number
    }>()
  private readonly startingSwarms = new Map<string, Promise<unknown>>()
  private readonly planningSwarms = new Map<string, { readonly planDigest: string; readonly promise: Promise<void> }>()
  /** A synthesis reservation or delivery in this process; never saved as proof that the wake-up landed. */
  private readonly sendingSwarmCompletions = new Set<string>()
  private readonly recoveringSwarmCompletions = new Set<string>()
  /** Memoizes the last non-wakeup lead head scanned for synthesis recovery so repeated observations stay O(1). */
  private readonly synthesisScanHead = new Map<string, string>()
  private readonly swarmCounts = new WeakMap<WorkerSwarm, { done: number; failed: number; queued: number }>()
  private readonly swarmNewsIdSets = new WeakMap<WorkerSwarm, ReadonlySet<string>>()
  /** Briefs a Stop fenced while they were on their way: their guard refuses them at the writer. */
  private readonly fenced = new Set<string>()
  /**
   * The user's newest Stops, by the thread stopped: what each left on other machines once their cancels answer (#1316 part
   * 3), until the window that sent it asks (`stopsLeft`). Only the newest few are kept; one no window asks for is let go.
   */
  private readonly stops = new Map<string, Promise<readonly StopLeft[]>>()
  /** Delegations whose new outcome the delegating thread has not been told yet, by delegating thread, with attempts. */
  private readonly untold = new Map<string, { readonly ids: Set<string>; attempts: number }>()
  private readonly telling = new Set<string>()
  private newsScheduled = false
  /** The wait for the next held background outcome's release, while one waits (`releaseHeld`). */
  private cancelRelease: (() => void) | undefined
  /** When each held background outcome's delegated thread was last seen working, so a release waits for twenty idle minutes. */
  private readonly lastWorking = new Map<string, number>()
  private readonly clock: () => number
  private readonly schedule: NonNullable<DelegationServiceOptions['schedule']>
  /** Delegating threads whose delegations changed since the window was last told, and who listens (#1029). */
  private readonly viewsChanged = new Set<string>()
  private readonly viewListeners = new Set<(threadIds: readonly string[]) => void>()
  private viewsScheduled = false
  private tail: Promise<unknown> = Promise.resolve()
  private closed = false
  /** Moves whenever a record, and with it a brief's message, is let go (`DelegationControlHooks.briefsRevision`). */
  private briefsRevision = 0
  /**
   * Answered checks' reply excerpts, by delegation, with the reply they were read from (#1312): made the first time a read
   * shows one, never on the update path, and kept in memory only, as delegation keeps no reply on disk.
   */
  private readonly checkExcerpts = new Map<string, { readonly messageId: string; readonly excerpt: CheckReplyExcerpt }>()
  private unhook: (() => void) | undefined

  constructor(private readonly options: DelegationServiceOptions) {
    this.clock = options.now ?? Date.now
    this.schedule = options.schedule ?? ((callback, delay) => { const timer = setTimeout(callback, Math.max(0, delay)); timer.unref?.(); return () => clearTimeout(timer) })
    this.store = new AtomicJsonStore(join(options.directory, 'delegations.json'), input => fileSchema.parse(input),
      (): DelegationFile => ({ version: 1, delegations: [], links: [], roots: [] }))
  }

  /**
   * Reads the record and starts following the coordinator. A brief that was unconfirmed or still working when Sotto
   * stopped is `unknown` until its exact answering turn proves an outcome, and is never sent again (decision 7);
   * a brief that was waiting is dropped unsent.
   */
  async recover(): Promise<void> {
    const file = await this.store.read()
    const time = now()
    this.records = file.delegations.map(record => {
      if (!this.open(record)) return record
      // Left untold, so the delegating thread hears it once (#1194): an idle one waiting for the outcome would otherwise wait forever.
      const unknown: DelegationRecord = { ...record, outcome: 'unknown', unknownBecause: 'restarted', outcomeAt: time, updatedAt: time }
      if (record.deliveryState === 'queued') { unknown.deliveryState = 'failed'; unknown.failure = 'restarted' }
      if (record.deliveryState === 'dispatching') unknown.deliveryState = 'uncertain'
      delete unknown.turnMessageId; delete unknown.nativeTurnId; delete unknown.replyMessageId
      return unknown
    })
    this.refusals = file.refusals ?? []
    for (const link of file.links) this.links.set(link.threadId, link)
    for (const root of file.roots) this.roots.set(root.threadId, root.rootUserMessageId)
    // A saved delegation may exist before its member was linked. Recover by its retry key before deciding a plan was unsent.
    for (const swarm of file.swarms ?? []) {
      if (this.options.swarms) {
        for (const member of swarm.members) if (!swarmMemberTerminal(member.state)) {
          const record = member.delegationId ? this.byId.get(member.delegationId) : this.retried(swarm.leadThreadId ?? '', member.key)
          if (record) {
            member.threadId = record.delegatedThreadId; member.delegationId = record.id; member.state = this.outcomeOf(record)
          } else if (member.state !== 'planned') member.state = 'unknown'
        }
        swarm.planned = !swarm.stopped && swarm.members.some(member => member.state === 'planned')
        if (!swarm.synthesisDone && !swarm.synthesisFailed && !swarm.stopped && (swarm.completionSent || swarm.synthesisStarted)) this.recoveringSwarmCompletions.add(swarm.id)
      }
      this.indexSwarm(swarm)
    }
    // A link whose thread record lost it, as when Sotto stopped between the two writes, is put back.
    const snapshot = this.options.control.watcherSnapshot()
    const threads = new Map(snapshot.threads.map(thread => [thread.id, thread]))
    for (const link of this.links.values()) {
      const thread = threads.get(link.threadId)
      if (thread && thread.delegatedBy === undefined) await this.options.host.setDelegatedBy(link.threadId, link.delegatingThreadId).catch(() => undefined)
    }
    this.options.host.admitDelegationCommands?.()
    // News of relayed delegations reaches the thread that delegated as delegation's own does (#1316).
    this.options.relay?.useDelivery((threadId, news) => this.options.control.deliverWakeUp(threadId, news, { tool: this.options.tool?.(threadId) ?? false }))
    // News of delegations on a paired host (#1316 part 2) reaches the thread that delegated here as a wake-up, or a thread on
    // a third machine that asked through the relay on its own machine, with each answered one's reply.
    this.options.remote?.useDelivery((callerId, news, replies) => this.options.relayedCallers?.caller(callerId)
      ? this.options.relayedCallers.tell(callerId, news, replies)
      : this.options.control.deliverWakeUp(callerId, news, { tool: this.options.tool?.(callerId) ?? false }))
    // Register the startup candidates before the coordinator asks which histories to load.
    this.prepareRestartChecks(snapshot, id => threads.get(id))
    this.unhook = this.options.control.useDelegation({
      userCommand: (command, threadId, answersQuestion) => this.userCommand(command, threadId, answersQuestion),
      observe: (snapshot, threads) => this.observe(snapshot, threads),
      observedThreadIds: () => this.observedThreadIds(),
      messageIdFor: draftId => this.records.findLast(record => record.draftId === draftId && this.open(record))?.messageId,
      ownsMessage: messageId => this.records.some(record => record.messageId === messageId),
      briefsRevision: () => this.briefsRevision,
      guardFor: draftId => {
        const record = this.records.findLast(item => item.draftId === draftId && this.open(item))
        return record ? () => this.guardSend(record.id) : undefined
      },
      newsText: (threadId, news) => this.newsText(threadId, news),
      newsReady: (threadId, news) => {
        const swarm = this.swarmByLead.get(threadId)
        if (!this.options.swarms || !swarm || !news.some(item => item.swarmId === swarm.id || item.items.some(part => part.delegationId === swarm.id
          || this.swarmByDelegation.get(part.delegationId)?.swarm === swarm))) return true
        if (swarm.stopped || !swarmReady(swarm)) return false
        return this.options.swarms.admission.join(`swarm-synthesis:${swarm.id}`, THIS_COMPUTER,
          () => this.options.control.resumeDelegationNews?.(), threadId) === 'working'
      },
    })
    this.observe(this.snapshot())
    await this.persist()
    // What a restart still leaves unknown is news, told once; nothing is resent (decision 7).
    for (const record of this.records) {
      if (this.outcomeOf(record) === 'unknown' && record.told !== 'unknown' && (record.unknownBecause === 'restarted' || record.failure === 'restarted')) this.changed(record.id)
    }
  }
  close(): void {
    this.closed = true
    // Checks still waiting will never start, and a restart keeps none of them, so each lets go of the branch it would have
    // started from now, rather than leave its incoming ref behind (#1312).
    const waiting = [...this.waitingChecks]
    this.waitingChecks.clear()
    for (const [id, pending] of this.waitingWorkers) {
      this.options.swarms?.admission.leave(id)
      void this.letGo(pending.branch)
    }
    for (const record of this.records) if (this.open(record)) this.options.swarms?.admission.leave(record.id)
    for (const swarmId of this.activeSwarms.keys()) this.options.swarms?.admission.leave(`swarm-synthesis:${swarmId}`)
    this.waitingWorkers.clear()
    this.swarmPlans.clear()
    this.sendingSwarmCompletions.clear()
    this.recoveringSwarmCompletions.clear()
    this.synthesisScanHead.clear()
    for (const [delegationId] of waiting) this.leaveQueue(delegationId)
    for (const held of this.reservations.values()) { clearTimeout(held.timer); this.options.checks?.leave(held.ticket) }
    this.reservations.clear()
    this.lettingGo = Promise.all(waiting.map(([, check]) => this.letGo(check.branch))).then(() => undefined)
    this.cancelRelease?.(); this.cancelRelease = undefined
    this.viewListeners.clear()
    this.unhook?.(); this.unhook = undefined
    for (const waiting of this.waiters.values()) for (const wake of waiting) wake()
    this.waiters.clear()
  }

  /** Settles once `close` has let go of the branches its waiting checks would have started from. */
  drained(): Promise<void> { return this.lettingGo }

  /**
   * What the user's Stop on `threadId` left on other machines (#1316 part 3, Owl `cross-machine-work`): the delegated threads
   * there it did not see stop, once every cancel it sent has answered or been lost. Asked once, by the window that sent the
   * Stop, right after it went; undefined when no Stop of it is held.
   */
  stopsLeft(threadId: string): Promise<readonly StopLeft[]> | undefined {
    const stopping = this.stops.get(threadId)
    this.stops.delete(threadId)
    return stopping
  }

  /**
   * The delegation a caller's call with this retry key made, from the record admission saves before anything is sent
   * (#1316): how the desktop relay finds what a relayed start made after its answer was lost, or after a restart.
   */
  retriedDelegation(callerId: string, retryKey: string): string | undefined {
    return this.retried(callerId, retryKey)?.id ?? this.swarmByRetry.get(retryIndex(callerId, retryKey))?.leadDelegationId ?? this.options.remote?.retried(callerId, retryKey)
  }
  /** Whether a delegation is still open, or a thread has one open: what the relay's record keeps whatever its size (#1316). */
  isOpen(delegationId: string): boolean { const record = this.record(delegationId); return record !== undefined ? this.open(record) : this.options.remote?.isOpen(delegationId) === true }
  hasOpen(delegatingThreadId: string): boolean {
    return (this.byDelegating.get(delegatingThreadId) ?? []).some(record => this.open(record)) || this.options.remote?.hasOpen(delegatingThreadId) === true
  }
  /** Whether this thread is offered `sotto_delegate` (decisions 1 and 2), asked at every launch and every call. */
  admits(threadId: string): boolean {
    if (this.closed) return false
    try { this.caller(threadId, this.snapshot()); return true } catch { return false }
  }

  private indexSwarm(swarm: WorkerSwarm): void {
    this.swarmCounts.delete(swarm)
    this.swarmNewsIdSets.delete(swarm)
    this.swarms.set(swarm.id, swarm)
    this.swarmByLeadKey.set(swarm.leadKey, swarm)
    this.swarmByRetry.set(retryIndex(swarm.ownerThreadId, swarm.retryKey), swarm)
    if (swarm.leadThreadId) this.swarmByLead.set(swarm.leadThreadId, swarm)
    if (!swarm.synthesisDone && !swarm.stopped) this.activeSwarms.set(swarm.id, swarm)
    for (const member of swarm.members) {
      const entry = { swarm, index: member.index }
      if (member.threadId) this.swarmByMember.set(member.threadId, entry)
      if (member.delegationId) this.swarmByDelegation.set(member.delegationId, entry)
    }
  }

  private unindexSwarm(swarm: WorkerSwarm): void {
    this.swarmCounts.delete(swarm)
    this.swarmNewsIdSets.delete(swarm)
    this.synthesisScanHead.delete(swarm.id)
    if (this.swarms.get(swarm.id) === swarm) this.swarms.delete(swarm.id)
    if (this.swarmByLeadKey.get(swarm.leadKey) === swarm) this.swarmByLeadKey.delete(swarm.leadKey)
    const retrySlot = retryIndex(swarm.ownerThreadId, swarm.retryKey)
    if (this.swarmByRetry.get(retrySlot) === swarm) this.swarmByRetry.delete(retrySlot)
    if (swarm.leadThreadId && this.swarmByLead.get(swarm.leadThreadId) === swarm) this.swarmByLead.delete(swarm.leadThreadId)
    if (this.activeSwarms.get(swarm.id) === swarm) this.activeSwarms.delete(swarm.id)
    for (const member of swarm.members) {
      if (member.threadId && this.swarmByMember.get(member.threadId)?.swarm === swarm) this.swarmByMember.delete(member.threadId)
      if (member.delegationId && this.swarmByDelegation.get(member.delegationId)?.swarm === swarm) this.swarmByDelegation.delete(member.delegationId)
    }
  }

  private swarmNewsIds(swarm: WorkerSwarm): ReadonlySet<string> {
    let ids = this.swarmNewsIdSets.get(swarm)
    if (!ids) {
      const built = new Set<string>([swarm.id])
      for (const member of swarm.members) if (member.delegationId) built.add(member.delegationId)
      this.swarmNewsIdSets.set(swarm, built)
      ids = built
    }
    return ids
  }

  private markSwarmStopped(swarm: WorkerSwarm): void {
    swarm.stopped = true; swarm.planned = false; this.activeSwarms.delete(swarm.id); this.swarmPlans.delete(swarm.id)
    this.sendingSwarmCompletions.delete(swarm.id); this.recoveringSwarmCompletions.delete(swarm.id)
    this.synthesisScanHead.delete(swarm.id)
    for (const member of swarm.members) if (member.state === 'planned') member.state = 'stopped'
    this.swarmCounts.delete(swarm)
    this.options.swarms!.admission.leave(`swarm-synthesis:${swarm.id}`)
  }

  private releaseMissingLeadSwarm(swarm: WorkerSwarm): void {
    this.activeSwarms.delete(swarm.id)
    this.sendingSwarmCompletions.delete(swarm.id)
    this.recoveringSwarmCompletions.delete(swarm.id)
    this.synthesisScanHead.delete(swarm.id)
    this.options.swarms?.admission.leave(`swarm-synthesis:${swarm.id}`)
    if (swarm.synthesisStarted && !swarm.synthesisDone && !swarm.synthesisFailed && !swarm.stopped) {
      swarm.synthesisFailed = 'failed'
      delete swarm.synthesisMessageId
      this.options.swarms?.changed?.(swarm)
      void this.persist()
    }
  }

  private async remoteRetryResult(threadId: string, retryKey: string | undefined, inputDigest: string, isSwarm: boolean): Promise<unknown> {
    if (!retryKey || !this.options.remote) return undefined
    const entry = this.options.remote.retriedEntry?.(threadId, retryKey)
    if (entry) {
      if (entry.isSwarm !== undefined && entry.isSwarm !== isSwarm) {
        return delegationRefusal('RETRY_KEY_CONFLICT', `This retry key belongs to another ${entry.isSwarm ? 'swarm' : 'delegation'}. Nothing was started.`)
      }
      if (entry.inputDigest !== undefined && entry.inputDigest !== inputDigest) {
        return delegationRefusal('RETRY_KEY_CONFLICT', `This retry key belongs to another ${entry.isSwarm ? 'swarm' : 'delegation'}. Nothing was started.`)
      }
      return await this.options.remote.read(threadId, entry.id)
    }
    const id = this.options.remote.retried(threadId, retryKey)
    return id !== undefined ? await this.options.remote.read(threadId, id) : undefined
  }

  private newSwarm(ownerThreadId: string, input: DelegateInput, rootUserMessageId: string, identity: string = randomUUID(), inputDigest: string = digest(input)): WorkerSwarm {
    const counts = workerCounts(input.work, this.options.roles?.() ?? {})
    const start = roleInForce(input.work, this.options.roles?.() ?? {}, this.snapshot().models).start
    return { id: identity, ownerThreadId, rootUserMessageId, retryKey: input.retry_key ?? randomUUID(), digest: inputDigest,
      work: input.work, count: input.count!, ...counts, effort: input.effort ?? start?.reasoningEffort ?? null,
      createdAt: now(), leadKey: randomUUID(), members: Array.from({ length: input.count! }, (_, index) => ({ index, key: randomUUID(), state: 'planned' as const })),
      planned: true }
  }

  /** Watcher has already admitted this lead. Its original request roots all angle starts; it grants no new permission. */
  async startSwarmForLead(leadId: string, input: DelegateInput,
    identity: { readonly id: string; readonly ownerThreadId: string; readonly retryKey: string; readonly rootUserMessageId: string }): Promise<SwarmReceipt> {
    if (!this.options.swarms) throw new Error('Worker swarms are available in Sotto Owl.')
    const inputDigest = digest(input)
    const retrySlot = retryIndex(identity.ownerThreadId, identity.retryKey)
    const inFlight = this.admittingByRetry.get(retrySlot)
    if (inFlight) {
      if (inFlight.kind !== 'swarm' || inFlight.source !== 'lead' || inFlight.digest !== inputDigest
        || inFlight.swarmId !== identity.id || inFlight.leadThreadId !== leadId) {
        throw new Refusal(delegationRefusal('RETRY_KEY_CONFLICT', 'This swarm retry belongs to another request.'))
      }
      return await inFlight.promise as SwarmReceipt
    }
    const run = (async (): Promise<SwarmReceipt> => {
      if (this.retried(identity.ownerThreadId, identity.retryKey) || this.options.remote?.retried(identity.ownerThreadId, identity.retryKey) !== undefined) {
        throw new Refusal(delegationRefusal('RETRY_KEY_CONFLICT', 'This swarm retry belongs to another request.'))
      }
      const byRetry = this.swarmByRetry.get(retrySlot)
      if (byRetry && byRetry.id !== identity.id) throw new Refusal(delegationRefusal('RETRY_KEY_CONFLICT', 'This swarm retry belongs to another request.'))
      let swarm = this.swarms.get(identity.id)
      if (swarm && (swarm.digest !== inputDigest || swarm.leadThreadId !== leadId)) throw new Refusal(delegationRefusal('RETRY_KEY_CONFLICT', 'This swarm retry belongs to another request.'))
      if (!swarm) {
        const created = this.newSwarm(identity.ownerThreadId, input, identity.rootUserMessageId, identity.id, inputDigest)
        created.retryKey = identity.retryKey; created.leadThreadId = leadId
        const previousRoot = this.roots.get(leadId)
        this.roots.set(leadId, identity.rootUserMessageId)
        this.indexSwarm(created)
        try { await this.save() } catch (error) {
          this.unindexSwarm(created)
          if (previousRoot === undefined) this.roots.delete(leadId)
          else this.roots.set(leadId, previousRoot)
          throw error
        }
        swarm = created
      }
      if (input.prompts && swarm.planned) await this.fillSwarm(swarm, input)
      this.options.swarms!.changed?.(swarm)
      return swarmReceipt(swarm)!
    })()
    const entry = { kind: 'swarm' as const, source: 'lead' as const, digest: inputDigest, swarmId: identity.id, leadThreadId: leadId, promise: run }
    this.admittingByRetry.set(retrySlot, entry)
    try { return await run } finally {
      if (this.admittingByRetry.get(retrySlot) === entry) this.admittingByRetry.delete(retrySlot)
    }
  }

  swarmReceiptForLead(leadId: string): SwarmReceipt | undefined {
    const swarm = this.options.swarms ? this.swarmByLead.get(leadId) : undefined
    return swarm ? swarmReceipt(swarm) : undefined
  }

  private async swarmResult(swarm: WorkerSwarm): Promise<Record<string, unknown>> {
    let recovered = false
    for (const member of swarm.members) {
      const record = member.delegationId ? this.byId.get(member.delegationId) : undefined
      if (record && this.reconsiderRestarted(record)) recovered = true
    }
    const lead = swarm.leadDelegationId ? this.byId.get(swarm.leadDelegationId) : undefined
    if (recovered && !lead) await this.persist()
    return { ...lead ? await this.result(lead) : { status: 'ok' }, ...swarmReceipt(swarm) }
  }

  /** Planning is not the final answer. After a failed synthesis attempt, a later lead turn can replace that attempt. */
  swarmOutcome(leadId: string, thread: AgentThread): { readonly pending: boolean; readonly messageId?: string; readonly outcome?: 'failed' | 'stopped' } | undefined {
    const swarm = this.options.swarms ? this.swarmByLead.get(leadId) : undefined
    if (!swarm) return undefined
    if (swarm.stopped) return { pending: false }
    if (!swarmReady(swarm) || !swarm.synthesisStarted) return { pending: true }
    if (!swarm.synthesisMessageId) {
      if (!swarm.synthesisFailed && this.options.control.hasQueuedDelegationNews?.(leadId, this.swarmNewsIds(swarm))) {
        return { pending: true }
      }
      const head = nativeHead(thread)
      if (head !== null && head !== swarm.synthesisAfterMessageId) {
        let candidate: string | undefined
        if (swarm.synthesisFailed) {
          candidate = head
        } else if (thread.historyStatus !== 'loading') {
          const scanKey = `${head}\n${thread.hiddenWakeUpMessageIds?.length ?? 0}\n${thread.hiddenWakeUpMessageIds?.at(-1) ?? ''}\n${thread.historyStatus ?? ''}\n${thread.historyEpoch ?? ''}`
          if (this.synthesisScanHead.get(swarm.id) !== scanKey) {
            if (thread.messages.length > 0) this.synthesisScanHead.set(swarm.id, scanKey)
            if (thread.hiddenWakeUpMessageIds?.includes(head)) {
              candidate = head
            } else {
              const hiddenIds = thread.hiddenWakeUpMessageIds?.length ? new Set(thread.hiddenWakeUpMessageIds) : undefined
              for (let i = thread.messages.length - 1; i >= 0; i--) {
                const message = thread.messages[i]!
                if (message.id === swarm.synthesisAfterMessageId) break
                if (message.role === 'user' && (message.hiddenWakeUp === true || hiddenIds?.has(message.id) === true)) {
                  candidate = message.id
                  break
                }
              }
            }
          }
        }
        if (candidate) {
          this.synthesisScanHead.delete(swarm.id)
          swarm.synthesisMessageId = candidate
          const leadRecord = swarm.leadDelegationId ? this.byId.get(swarm.leadDelegationId) : undefined
          if (swarm.synthesisFailed || (leadRecord && !this.open(leadRecord))) {
            delete swarm.synthesisFailed
            // The lead delegation represents the whole swarm. Reopen it for this synthesis turn if a failed attempt or prior planning turn closed it.
            if (swarm.leadDelegationId) this.update(swarm.leadDelegationId, record => {
              record.outcome = 'working'; record.outcomeAt = now()
              delete record.turnMessageId; delete record.nativeTurnId; delete record.replyMessageId
            })
            this.options.swarms!.changed?.(swarm)
          }
          void this.persist()
        }
      }
    }
    if (swarm.synthesisFailed) return { pending: false, ...swarm.synthesisAfterMessageId ? { messageId: swarm.synthesisAfterMessageId } : {}, outcome: swarm.synthesisFailed }
    // This read also precedes Watcher's outcome observation: it must not certify an acknowledgement before our pass.
    if (swarm.synthesisMessageId && thread.lastTurn?.status === 'completed') {
      const synthesis = watcherTurnOutcome({ messageId: swarm.synthesisMessageId, delivery: 'now' }, thread, messageId => isWakeUpOf(thread, messageId))
      const reply = synthesis?.replyMessageId ? thread.messages.find(message => message.id === synthesis.replyMessageId)
        ?? this.options.host.threadMessage(leadId, synthesis.replyMessageId) : undefined
      if (synthesis?.outcome === 'answered' && /^done[.!]?$/iu.test(reply?.text.trim() ?? ''))
        return { pending: false, messageId: swarm.synthesisMessageId, outcome: 'failed' }
    }
    return swarm.synthesisMessageId ? { pending: false, messageId: swarm.synthesisMessageId } : { pending: true }
  }

  swarmForThread(threadId: string): SwarmThreadView | undefined {
    if (!this.options.swarms) return undefined
    const member = this.swarmByMember.get(threadId), swarm = member?.swarm ?? this.swarmByLead.get(threadId)
    if (!swarm?.leadThreadId) return undefined
    let counts = this.swarmCounts.get(swarm)
    if (!counts) {
      counts = { done: 0, failed: 0, queued: 0 }
      for (const angle of swarm.members) {
        if (angle.state === 'answered') counts.done++
        else if (angle.state === 'failed' || angle.state === 'refused') counts.failed++
        else if (angle.state === 'queued') counts.queued++
      }
      this.swarmCounts.set(swarm, counts)
    }
    return { threadId, id: swarm.id, leadThreadId: swarm.leadThreadId, count: swarm.count, ...counts,
      synthesisDone: swarm.synthesisDone === true, ...swarm.synthesisFailed ? { synthesisFailed: swarm.synthesisFailed } : {}, stopped: swarm.stopped === true,
      ...member ? { index: member.index, state: swarm.members[member.index]!.state } : {} }
  }

  swarmRows(): readonly SwarmThreadView[] {
    if (!this.options.swarms) return []
    return [...this.swarmByLead.keys(), ...this.swarmByMember.keys()].flatMap(threadId => {
      const row = this.swarmForThread(threadId)
      return row ? [row] : []
    })
  }

  /** Existing settlement still checks questions, background work, delivery and pull requests for each thread. */
  canSettle(threadId: string): boolean {
    if (!this.options.swarms) return true
    const swarm = this.swarmByLead.get(threadId)
    if (swarm) return swarm.stopped === true || swarmReady(swarm) && (swarm.synthesisDone === true || swarm.synthesisFailed !== undefined)
    const member = this.swarmByMember.get(threadId)
    return !member || swarmMemberTerminal(member.swarm.members[member.index]!.state)
  }

  /** A queued angle has a stable thread ID before its provider starts. Stop removes exactly that reservation. */
  cancelQueued(threadId: string): boolean {
    const record = (this.byDelegated.get(threadId) ?? []).findLast(item => this.waitingWorkers.has(item.id) || this.waitingChecks.has(item.id))
    if (!record) return false
    this.fenced.add(record.id)
    this.fail(record.id, 'stopped')
    void this.persist()
    return true
  }

  /** Stop a lead's planned angles as well as the concrete threads the existing cascade can already see. */
  stopSwarm(leadId: string): void {
    const swarm = this.options.swarms ? this.swarmByLead.get(leadId) : undefined
    if (!swarm) return
    this.markSwarmStopped(swarm)
    this.options.swarms!.changed?.(swarm)
    void this.persist()
  }

  private async delegateSwarm(threadId: string, input: DelegateInput, context: DelegateContext): Promise<unknown> {
    const caller = this.caller(threadId, this.snapshot())
    const own = this.swarmByLead.get(threadId)
    if (own) {
      if (own.work !== input.work || own.count !== input.count || input.retry_key !== own.retryKey || !input.prompts)
        return delegationRefusal('INVALID_INPUT', 'Fill this lead’s reserved swarm with its original role, count, retry_key and one prompt per angle. Nothing was started.')
      await this.fillSwarm(own, input)
      return await this.swarmResult(own)
    }
    if ((this.options.relayedCallers?.caller(threadId)?.levels ?? this.levelOf(threadId, this.snapshot().threads)) + 2 > DELEGATION_LEVELS_MAX)
      return delegationRefusal('LEVEL_LIMIT', 'A swarm needs a lead and its angles within the two delegation levels. This thread cannot start another swarm. Nothing was started.')
    if (input.thread) return delegationRefusal('INVALID_INPUT', 'A swarm starts new angle threads. Leave thread out. Nothing was sent.')
    const key = input.retry_key ?? randomUUID()
    const retrySlot = retryIndex(caller.id, key)
    const heldDigest = digest(input)
    const inputDigest = context.askedDigest ?? heldDigest
    const inFlight = this.admittingByRetry.get(retrySlot)
    if (inFlight) {
      if (inFlight.kind !== 'swarm' || inFlight.digest !== inputDigest) {
        return delegationRefusal('RETRY_KEY_CONFLICT', `This retry key belongs to another ${inFlight.kind === 'swarm' ? 'swarm' : 'delegation'}. Nothing was started.`)
      }
      return await inFlight.promise
    }
    const run = (async (): Promise<unknown> => {
      if (this.retried(caller.id, key)) return delegationRefusal('RETRY_KEY_CONFLICT', 'This retry key belongs to another delegation. Nothing was started.')
      let swarm = this.swarmByRetry.get(retrySlot)
      if (swarm && swarm.digest !== inputDigest && !(context.askedDigest !== undefined && swarm.digest === heldDigest)) {
        return delegationRefusal('RETRY_KEY_CONFLICT', 'This retry key belongs to another swarm. Nothing was started.')
      }
      if (swarm?.leadThreadId) {
        if (input.prompts && swarm.planned) await this.fillSwarm(swarm, input)
        return await this.swarmResult(swarm)
      }
      if (!swarm) {
        const retried = await this.remoteRetryResult(threadId, input.retry_key, inputDigest, true)
        if (retried !== undefined) return retried
        const placed = context.placement ? { elsewhere: context.placement } : await this.place(threadId, input)
        if (placed === RELAYED) return await this.relayStart(threadId, input, context)
        if (placed && 'elsewhere' in placed) return await this.remoteStart(threadId, input, context, placed.elsewhere)
        if (placed && 'status' in placed) return placed
        const created = this.newSwarm(caller.id, input, this.rootOf(caller), undefined, inputDigest); created.retryKey = key
        this.indexSwarm(created)
        try { await this.save() } catch (error) {
          this.unindexSwarm(created)
          throw error
        }
        swarm = created
      }
      const pending = this.startingSwarms.get(swarm.id)
      if (pending) return await pending
      const start = this.startDelegatedSwarm(swarm, input, context)
      this.startingSwarms.set(swarm.id, start)
      try { return await start } finally { this.startingSwarms.delete(swarm.id) }
    })()
    const entry = { kind: 'swarm' as const, source: 'delegate' as const, digest: inputDigest, promise: run }
    this.admittingByRetry.set(retrySlot, entry)
    try { return await run } finally {
      if (this.admittingByRetry.get(retrySlot) === entry) this.admittingByRetry.delete(retrySlot)
    }
  }

  private async startDelegatedSwarm(swarm: WorkerSwarm, input: DelegateInput, context: DelegateContext): Promise<unknown> {
    const { count, prompts, ...single } = input
    void count
    if (prompts) this.swarmPlans.set(swarm.id, input)
    const lead = await this.delegate(swarm.ownerThreadId, { ...single, retry_key: swarm.leadKey, wait_seconds: 0,
      working_copy: 'independent', title: `${input.title ?? DELEGATION_WORK_TITLES[input.work]} lead`.slice(0, 120),
      brief: swarmLeadPrompt(input.brief, swarm.count, swarm.retryKey, prompts, input.work) }, { ...context, waitMs: 0 }) as
      { readonly status: string; readonly delegation?: DelegationRead }
    if (lead.status !== 'ok' || !lead.delegation?.thread) { this.swarmPlans.delete(swarm.id); return lead }
    swarm.leadThreadId = lead.delegation.thread; swarm.leadDelegationId = lead.delegation.id
    this.roots.set(swarm.leadThreadId, swarm.rootUserMessageId)
    this.indexSwarm(swarm)
    await this.save()
    if (prompts) {
      if (this.snapshot().threads.some(thread => thread.id === swarm.leadThreadId)) await this.fillSwarm(swarm, input)
      else this.swarmPlans.set(swarm.id, input)
    }
    this.options.swarms?.changed?.(swarm)
    return await this.swarmResult(swarm)
  }

  private async fillSwarm(swarm: WorkerSwarm, input: DelegateInput): Promise<void> {
    const planDigest = digest(input.prompts)
    const pending = this.planningSwarms.get(swarm.id)
    if (pending) {
      if (pending.planDigest !== planDigest) throw new Refusal(delegationRefusal('RETRY_KEY_CONFLICT', 'These angle prompts differ from the swarm’s accepted plan. Nothing was started.'))
      return await pending.promise
    }
    const planning = this.fillSwarmOnce(swarm, input, planDigest)
    this.planningSwarms.set(swarm.id, { planDigest, promise: planning })
    try { await planning } finally {
      if (this.planningSwarms.get(swarm.id)?.promise === planning) this.planningSwarms.delete(swarm.id)
    }
  }

  private async fillSwarmOnce(swarm: WorkerSwarm, input: DelegateInput, planDigest: string): Promise<void> {
    if (swarm.planDigest && swarm.planDigest !== planDigest) throw new Refusal(delegationRefusal('RETRY_KEY_CONFLICT', 'These angle prompts differ from the swarm’s accepted plan. Nothing was started.'))
    if (!swarm.planned) return
    const previousPlanDigest = swarm.planDigest
    swarm.planDigest = planDigest
    try { await this.save() } catch (error) {
      if (previousPlanDigest === undefined) delete swarm.planDigest
      else swarm.planDigest = previousPlanDigest
      throw error
    }
    const leadId = swarm.leadThreadId!
    const { count, prompts, thread, ...single } = input
    void count; void thread
    // Resolve the role once. A provider connecting while the fan-out is admitted cannot change later angles' model.
    const lead = this.snapshot().threads.find(item => item.id === leadId)
    if (!lead) { this.swarmPlans.set(swarm.id, input); return }
    for (const member of swarm.members) {
      if (swarm.stopped || member.delegationId || member.state !== 'planned') continue
      const answer = await this.delegate(leadId, { ...single, model: lead.modelId, provider: lead.providerId,
        speed: lead.speed !== undefined ? lead.speed : lead.fastMode ? 'fast' : null,
        ...(lead.reasoningEffort ? { effort: lead.reasoningEffort } : {}),
        brief: prompts![member.index], retry_key: member.key, wait_seconds: 0, working_copy: 'independent',
        title: `${input.title ?? DELEGATION_WORK_TITLES[input.work]} · angle ${member.index + 1}`.slice(0, 120) }, { waitMs: 0 }) as
        DelegationRefusal | { readonly status: 'ok'; readonly delegation: DelegationRead }
      if (answer.status === 'refused') {
        member.state = 'refused'; member.delegationId = answer.delegation; member.refusal = answer.message.slice(0, REFUSAL_MESSAGE_MAX)
      } else if (!answer.delegation.thread) {
        member.state = 'refused'; member.delegationId = answer.delegation.id; member.refusal = answer.delegation.note.slice(0, REFUSAL_MESSAGE_MAX)
      } else {
        member.threadId = answer.delegation.thread; member.delegationId = answer.delegation.id
        this.indexSwarm(swarm)
        this.syncSwarmMember(member.delegationId)
      }
      this.swarmCounts.delete(swarm)
      await this.save()
    }
    swarm.planned = false
    this.swarmPlans.delete(swarm.id)
    this.options.swarms?.changed?.(swarm)
    this.sendSwarmCompletion(swarm)
    await this.persist()
  }

  private syncSwarmMember(delegationId: string): void {
    const entry = this.swarmByDelegation.get(delegationId), record = this.byId.get(delegationId)
    if (!entry || !record) return
    const member = entry.swarm.members[entry.index]!
    const state = this.waitingWorkers.has(delegationId) || this.waitingChecks.has(delegationId) ? 'queued' : this.outcomeOf(record)
    if (member.state !== state) {
      member.state = state
      this.swarmCounts.delete(entry.swarm)
      this.options.swarms?.changed?.(entry.swarm)
    }
    this.sendSwarmCompletion(entry.swarm)
  }

  private sendSwarmCompletion(swarm: WorkerSwarm): void {
    if (this.closed || !this.options.swarms || !swarmReady(swarm) || !swarm.leadThreadId || swarm.stopped || swarm.synthesisDone || swarm.synthesisFailed || !this.activeSwarms.has(swarm.id)) return
    if (this.recoveringSwarmCompletions.has(swarm.id)) {
      const lead = this.snapshot().threads.find(thread => thread.id === swarm.leadThreadId)
      if (!lead) return
      if (this.swarmOutcome(lead.id, lead)?.messageId) {
        swarm.completionSent = true; this.recoveringSwarmCompletions.delete(swarm.id)
      } else if (this.options.control.hasQueuedDelegationNews?.(lead.id, this.swarmNewsIds(swarm))) {
        swarm.completionSent = true; swarm.synthesisStarted = true
        return
      } else if (this.options.control.hasPendingThreadWork(lead.id) || isThreadTurnRunning(lead)
        || lead.historyStatus === 'loading' || lead.historyStatus === 'error') return
      else {
        swarm.completionSent = false; swarm.synthesisStarted = false
        this.recoveringSwarmCompletions.delete(swarm.id)
        this.synthesisScanHead.delete(swarm.id)
        // Drop any stale queued admission registered by newsReady so our fresh `tell` callback runs when capacity opens.
        this.options.swarms.admission.leave(`swarm-synthesis:${swarm.id}`)
      }
    }
    // A failed delivery can retry once recovery proves it never landed, however long the provider was unavailable.
    if (swarm.completionSent || this.sendingSwarmCompletions.has(swarm.id)) return
    this.sendingSwarmCompletions.add(swarm.id)
    const tell = () => { void (async () => {
      if (this.closed || swarm.stopped || swarm.synthesisDone || swarm.synthesisFailed || !this.activeSwarms.has(swarm.id)) {
        this.options.swarms?.admission.leave(`swarm-synthesis:${swarm.id}`); return
      }
      const lead = this.snapshot().threads.find(thread => thread.id === swarm.leadThreadId)
      swarm.synthesisAfterMessageId = lead ? nativeHead(lead) ?? undefined : undefined
      swarm.synthesisStarted = true
      this.synthesisScanHead.delete(swarm.id)
      // The pre-send head is durable before delivery. A restart can prove a later wake-up landed, or retry an unsent one.
      await this.save()
      if (this.closed || swarm.stopped || swarm.synthesisDone || swarm.synthesisFailed || !this.activeSwarms.has(swarm.id)) {
        this.options.swarms?.admission.leave(`swarm-synthesis:${swarm.id}`); return
      }
      const records = swarm.members.flatMap(member => { const record = member.delegationId ? this.byId.get(member.delegationId) : undefined; return record ? [record] : [] })
      const delivered = records.slice(0, DELEGATION_NEWS_MAX)
      const items = delivered.map(record => ({ delegationId: record.id, threadId: record.delegatedThreadId, outcome: this.outcomeOf(record) }))
      await this.options.control.deliverWakeUp(swarm.leadThreadId!, { source: 'delegation', swarmId: swarm.id, items }, { tool: this.options.tool?.(swarm.leadThreadId!) ?? false })
      swarm.completionSent = true
      for (const record of delivered) record.told = this.outcomeOf(record)
      const after = this.snapshot().threads.find(thread => thread.id === swarm.leadThreadId)
      if (after) this.swarmOutcome(after.id, after)
      await this.persist()
    })().catch(() => {
      swarm.completionSent = false; this.recoveringSwarmCompletions.add(swarm.id)
      this.options.swarms!.admission.leave(`swarm-synthesis:${swarm.id}`); void this.persist()
    }).finally(() => { this.sendingSwarmCompletions.delete(swarm.id) }) }
    const admitted = this.options.swarms.admission.join(`swarm-synthesis:${swarm.id}`, THIS_COMPUTER, tell, swarm.leadThreadId)
    if (admitted === 'working') tell()
  }

  /**
   * A `delegate` call. `context.placement` is where the desktop relay already placed a start for a thread on another machine
   * (#1316 part 2), on one of this computer's paired hosts.
   */
  async delegate(threadId: string, args: unknown, context: DelegateContext = {}): Promise<unknown> {
    const parsed = delegateInputSchema.safeParse(args)
    if (!parsed.success) {
      return this.admits(threadId) ? delegationRefusal('INVALID_INPUT', 'This call has invalid or oversized arguments. Use the offered tool schema. Nothing was started.')
        : delegationRefusal('NOT_ADMITTED', NOT_ADMITTED)
    }
    // A role holds against a model the call names unless the user's own message names it (#1202).
    const held = this.heldToRole(threadId, parsed.data)
    if (!held) return await this.route(threadId, parsed.data, context)
    // A retry reads the first call's start, which its own result already spoke for, on whatever the role was then.
    const retry = this.alreadyAsked(threadId, parsed.data.retry_key)
    const answer = await this.route(threadId, held.input, { ...context, askedDigest: digest(parsed.data) }) as { readonly status?: string }
    return retry || answer.status === 'refused' ? answer : { ...answer, heldToRole: held.note }
  }
  private alreadyAsked(threadId: string, key: string | undefined): boolean {
    return key !== undefined && (this.retried(threadId, key) !== undefined || this.options.remote?.retried(threadId, key) !== undefined
      || this.swarmByRetry.has(retryIndex(threadId, key)) || this.admittingByRetry.has(retryIndex(threadId, key)))
  }
  /**
   * What a new thread's call becomes where its role holds (#1202): the call without the model it named, and what it named
   * for that model, so the role fills them in on every path a start can take, here or on another machine. Undefined where
   * the call stands: it names no model or the role's own, the user's own message names it, or the caller is a thread on
   * another machine, whose own machine held its call before it asked here.
   */
  private heldToRole(threadId: string, input: DelegateInput): { readonly input: DelegateInput; readonly note: string } | undefined {
    if (!this.options.roles || input.thread !== undefined || input.provider === undefined || input.model === undefined) return undefined
    const snapshot = this.snapshot(), caller = snapshot.threads.find(thread => thread.id === threadId)
    // An overseer chooses for itself (ADR-0191 decision 5): this hold is for every other thread.
    if (!caller || this.dynamicLimits(caller, snapshot)?.overseeing) return undefined
    const hold = roleHold(input.work, this.options.roles(), snapshot.models, { id: input.model, providerId: input.provider }, model => this.userNames(caller, snapshot, model))
    if (!hold) return undefined
    const { provider: _provider, model: _model, effort: _effort, speed: _speed, permission, ...rest } = input
    void _provider; void _model; void _effort; void _speed
    // A permission the call named stays where the role's model offers it, still held to the ceiling.
    return { input: { ...rest, ...permission && hold.model.runtimeModes?.includes(permission) ? { permission } : {} }, note: hold.note }
  }
  /**
   * Whether the user's own message that the calling thread's turn answers names a model, from Sotto's record, so no agent
   * can write it. A brief is the words of the thread that sent it, so a delegated thread answers to the message that
   * thread's turn answers, and Watcher's send to a thread is Watcher's words. Where Sotto holds no such message, no.
   */
  private userNames(caller: DelegationCaller, snapshot: AgentHostSnapshot, model: Pick<AgentModel, 'id' | 'name' | 'providerId'>): boolean {
    let threadId = caller.id, messageId: string
    try { messageId = this.rootOf(caller) } catch { return false }
    for (let level = 0; level <= DELEGATION_LEVELS_MAX; level++) {
      const brief = this.byBrief.get(messageId)
      if (brief?.delegatedThreadId === threadId) { threadId = brief.delegatingThreadId; messageId = brief.rootUserMessageId; continue }
      const thread = snapshot.threads.find(item => item.id === threadId)
      const message = thread?.messages.find(item => item.id === messageId) ?? this.options.host.threadMessage(threadId, messageId) as AgentMessage | undefined
      if (message?.role !== 'user') return false
      const words = thread ? userWordsOf(thread, message) : message.text
      return words !== undefined && messageNamesModel(words, model) && this.options.watcherSent?.(threadId, messageId) !== true
    }
    return false
  }
  /**
   * A brief for another kind of work than the thread was started for is new work on that thread's model, so a role holds
   * against it as against a start (#1202). Refused rather than moved: the thread's model is fixed, and a new thread is the
   * way to the role's. A brief for the thread's own kind of work is never turned away, whatever its role says now.
   */
  private checkSendForRole(caller: DelegationCaller, thread: AgentThread, work: DelegationWork, snapshot: AgentHostSnapshot): void {
    const started = this.byDelegated.get(thread.id)?.[0]
    if (!this.options.roles || !started || started.work === work || this.dynamicLimits(caller, snapshot)?.overseeing) return
    const hold = roleHold(work, this.options.roles(), snapshot.models, { id: thread.modelId }, model => this.userNames(caller, snapshot, model))
    if (hold) refuse('INVALID_INPUT', `That thread runs on ${resolveModel(snapshot.models, thread.modelId)?.name ?? 'another model'}, and the user's ${DELEGATION_WORK_TITLES[work]} role starts on ${hold.model.name}. Leave thread out to start a new one on the role. Nothing was sent.`)
  }
  /**
   * Workers at once (ADR-0191 decision 8): a brief to a worker that is already working adds none, and neither does a start
   * that takes over from one. Read from this thread's newest records, a bound well past the most any setting allows, so
   * it does not grow with what the thread has ever delegated.
   */
  private checkWorkersAtOnce(caller: DelegationCaller, settings: DynamicThreadSettings, target: string | undefined, replaces?: string): void {
    const working = new Set((this.byDelegating.get(caller.id) ?? []).slice(-WORKERS_AT_ONCE_MAX * 2).filter(record => this.open(record) && record.id !== replaces).map(record => record.delegatedThreadId))
    if (target !== undefined && working.has(target)) return
    if (working.size >= settings.workersAtOnce) refuse('INVALID_INPUT', `${working.size} workers are working for this thread, the most the user's Settings allow at once. Do this when one returns: Sotto tells you. Nothing was started.`)
  }
  /**
   * The limits a start here is held to (ADR-0191): a Dynamic thread's own, or those of the Dynamic thread above a worker, so
   * a list cannot be walked around one level down. Undefined for every other thread, and wherever the feature is off.
   */
  private dynamicLimits(caller: DelegationCaller, snapshot: AgentHostSnapshot): DynamicLimits | undefined {
    const read = this.options.dynamicThreads
    if (!read) return undefined
    if (!('rootUserMessageId' in caller) && isDynamicThread(caller, true)) return { thread: caller, overseeing: true, settings: read() }
    const above = this.parentOf(caller.id, snapshot.threads)
    const parent = above === undefined ? undefined : snapshot.threads.find(thread => thread.id === above)
    return parent && isDynamicThread(parent, true) ? { thread: parent, overseeing: false, settings: read() } : undefined
  }
  /** What an overseer's start may not do, in plain words for it, or undefined. A swarm's lead and counts come from a role, and it works on this computer for now. */
  private dynamicRefusal(threadId: string, input: DelegateInput): DelegationRefusal | undefined {
    const snapshot = this.snapshot(), caller = snapshot.threads.find(thread => thread.id === threadId)
    const limits = caller && this.dynamicLimits(caller, snapshot)
    if (!limits) return undefined
    if (input.thread !== undefined) return this.options.relay?.holdsThread(threadId, input.thread) || this.options.remote?.holdsThread(threadId, input.thread)
      ? delegationRefusal('INVALID_INPUT', 'A Dynamic thread\'s workers work on this computer for now, so this thread on another machine takes no brief from it. Nothing was sent.') : undefined
    if (input.machine !== undefined || input.os !== undefined) return delegationRefusal('INVALID_INPUT', 'A Dynamic thread\'s workers start on this computer for now. Leave machine and os out. Nothing was started.')
    if (!limits.overseeing) return undefined
    if ((input.count ?? 1) > 1) return delegationRefusal('INVALID_INPUT', 'A Dynamic thread starts its workers one at a time, not as a swarm. Leave count out. Nothing was started.')
    if (!input.why) return delegationRefusal('INVALID_INPUT', 'Say why this model for this piece, in one short line: why is required on a Dynamic thread, and the user reads it. Nothing was started.')
    return undefined
  }
  /** Where an admitted call goes: a swarm, a brief on another machine, or a start, in its place in this machine's check queue. */
  private async route(threadId: string, input: DelegateInput, context: DelegateContext): Promise<unknown> {
    // A retry reads the first call, whatever has changed since, so it is asked only of a call new to this thread.
    const refused = this.alreadyAsked(threadId, input.retry_key) ? undefined : this.dynamicRefusal(threadId, input)
    if (refused) return refused
    if (input.count !== undefined || input.prompts !== undefined) {
      if (!this.options.swarms) return delegationRefusal('INVALID_INPUT', 'Worker swarms are available in Sotto Owl. Nothing was started.')
      if (input.prompts && (input.count === undefined || input.prompts.length !== input.count)) return delegationRefusal('INVALID_INPUT', 'Give exactly one prompt per angle and the same count. Nothing was started.')
      if ((input.count ?? 1) > 1) {
        try { return await this.delegateSwarm(threadId, input, context) }
        catch (error) { return error instanceof Refusal ? error.result : delegationRefusal('PROVIDER_UNAVAILABLE', 'Sotto could not start the swarm. Read its receipt before retrying.') }
      }
      if (input.prompts) input.brief = input.prompts[0]!
    }
    // A thread on another machine is sent its brief there: through the desktop that relays, or by the paired host it runs on (#1316).
    if (input.thread !== undefined && this.options.relay?.holdsThread(threadId, input.thread)) return await this.elsewhereSend(threadId, input, context, 'relay')
    if (input.thread !== undefined && this.options.remote?.holdsThread(threadId, input.thread)) return await this.elsewhereSend(threadId, input, context, 'remote')
    // A check takes its place in this machine's queue as it is asked for, before its snapshot is taken (#1312), so a check
    // whose snapshot takes longer is never overtaken by one asked after it. A call that ends without a check keeps none.
    // One the desktop relay already placed on another machine waits in that machine's queue, never this one's. One that
    // names a machine or a system holds its place hidden until it is placed, and gives it up if it goes elsewhere; one the
    // desktop reserved a place for before its branch moved here takes that place (#1316 part 2).
    const checks = this.options.checks
    if (!checks || input.test_run !== true || input.thread !== undefined || context.placement) return await this.ask(threadId, input, context)
    const reserved = context.reserved !== undefined ? this.claimReservation(threadId, context.reserved) : undefined
    const named = input.machine !== undefined || input.os !== undefined
    const ticket = reserved ?? randomUUID()
    // What the window shows of it while it waits (#1312, fourth part): a thread's check, who asked, and what names it.
    checks.join(ticket, () => this.checkTurn(ticket), { whose: 'thread', by: threadId, work: input.work,
      ...input.title ? { title: input.title } : {}, ...input.provider ? { provider: input.provider } : {} }, { hidden: named })
    try { return await this.ask(threadId, input, context, ticket) }
    finally { if (!this.ticketRecords.has(ticket)) checks.leave(ticket) }
  }
  /**
   * Holds a place at the end of this machine's check queue for a check a desktop is about to start here for `threadId`,
   * before its branch moves (#1316 part 2). The start that names `reservation` takes it; `releaseReservation`, or
   * CHECK_RESERVATION_MS unclaimed, lets it go, and `expired` is told of the latter. False without a queue.
   */
  reserveCheck(threadId: string, reservation: string, work: DelegateInput['work'], expired?: () => void): boolean {
    const checks = this.options.checks
    if (!checks || this.closed) return false
    const key = `${threadId}\n${reservation}`
    if (this.reservations.has(key)) return true
    const ticket = randomUUID()
    const timer = setTimeout(() => { this.releaseReservation(threadId, reservation); expired?.() }, CHECK_RESERVATION_MS)
    timer.unref?.()
    this.reservations.set(key, { ticket, timer })
    checks.join(ticket, () => this.checkTurn(ticket), { whose: 'thread', by: threadId, work })
    return true
  }
  /** Lets go of a reserved place no start has taken. One a start took stays its own. */
  releaseReservation(threadId: string, reservation: string): void {
    const key = `${threadId}\n${reservation}`, held = this.reservations.get(key)
    if (!held) return
    clearTimeout(held.timer); this.reservations.delete(key)
    if (!this.ticketRecords.has(held.ticket)) this.options.checks?.leave(held.ticket)
  }
  /** The ticket a start takes for the place reserved for it, still held, or undefined when it was let go. */
  private claimReservation(threadId: string, reservation: string): string | undefined {
    const key = `${threadId}\n${reservation}`, held = this.reservations.get(key)
    if (!held) return undefined
    clearTimeout(held.timer); this.reservations.delete(key)
    return held.ticket
  }
  private async ask(threadId: string, input: DelegateInput, context: DelegateContext, ticket?: string): Promise<unknown> {
    const inputDigest = context.askedDigest ?? digest(input)
    const retrySlot = input.retry_key ? retryIndex(threadId, input.retry_key) : undefined
    type AskAdmission =
      | { readonly kind: 'done'; readonly result: unknown }
      | { readonly kind: 'admitted'; readonly admitted: { record: DelegationRecord; retry: boolean; start?: DelegatedStart; role?: RoleReceipt }; readonly branch: LandedBranch | undefined; readonly placed: WorkerPlacementReceipt | undefined }
    const runAdmission = async (sharedPlace?: () => Promise<Awaited<ReturnType<DelegationService['place']>>>): Promise<AskAdmission> => {
      // A local swarm already owns this retry key: refuse before remote placement or dispatch can start a second worker.
      if (retrySlot && this.swarmByRetry.has(retrySlot)) {
        if (ticket !== undefined) this.options.checks?.leave(ticket)
        return { kind: 'done', result: await this.refused(threadId, input, delegationRefusal('RETRY_KEY_CONFLICT', 'This retry key belongs to another swarm. Nothing was started.')) }
      }
      // A local follow-up send must never reuse a retry key already owned by a paired-host remote delegation or swarm.
      if (input.thread !== undefined && input.retry_key !== undefined && this.options.remote?.retried(threadId, input.retry_key) !== undefined) {
        if (ticket !== undefined) this.options.checks?.leave(ticket)
        const entry = this.options.remote.retriedEntry?.(threadId, input.retry_key)
        return { kind: 'done', result: await this.refused(threadId, input, delegationRefusal('RETRY_KEY_CONFLICT', `This retry key belongs to another ${entry?.isSwarm ? 'swarm' : 'delegation'}. Nothing was sent.`)) }
      }
      // A retry of a start made on a paired host reads that start there, before anything is placed or admitted here, so a
      // retry never makes a second thread on either machine (#1316 review).
      const elsewhere = input.thread === undefined ? await this.remoteRetryResult(threadId, input.retry_key, inputDigest, false) : undefined
      if (elsewhere !== undefined) {
        if (ticket !== undefined) this.options.checks?.leave(ticket)
        return { kind: 'done', result: elsewhere }
      }
      const placed = context.placement ? { elsewhere: context.placement } : await (sharedPlace ? sharedPlace() : this.place(threadId, input))
      // A check placed on another machine waits in that machine's queue, so it gives up its place in this one; one placed
      // here keeps the place it held from when it was asked, now shown (#1316 part 2).
      if ((placed === RELAYED || placed && 'elsewhere' in placed) && ticket !== undefined) this.options.checks?.leave(ticket)
      else if (ticket !== undefined) this.options.checks?.show(ticket)
      if (placed === RELAYED) return { kind: 'done', result: await this.relayStart(threadId, input, context) }
      if (placed && 'elsewhere' in placed) return { kind: 'done', result: await this.remoteStart(threadId, input, context, placed.elsewhere) }
      if (placed && 'status' in placed) return { kind: 'done', result: placed }
      const branch = context.landed ? this.landedHere(threadId, context.landed) : await this.fromBranch(threadId, input, context)
      if (branch && 'status' in branch) return { kind: 'done', result: branch }
      let admitted: { record: DelegationRecord; retry: boolean; start?: DelegatedStart; role?: RoleReceipt }
      // A start that took its place in this machine's queue is a check, saved as one with its admission (#1312).
      try { admitted = await this.transaction(() => this.admit(threadId, input, ticket !== undefined, context.askedDigest, context.byUser === true)) }
      catch (error) {
        // A start refused here never runs, so the branch landed for it is let go.
        await this.letGo(branch)
        return { kind: 'done', result: error instanceof Refusal ? await this.refused(threadId, input, error.result)
          : delegationRefusal('PROVIDER_UNAVAILABLE', 'Sotto could not start this delegation. Nothing was started.') }
      }
      return { kind: 'admitted', admitted, branch, placed }
    }
    let step: AskAdmission
    if (retrySlot) {
      const inFlight = this.admittingByRetry.get(retrySlot)
      if (inFlight) {
        if (inFlight.kind !== 'single' || inFlight.digest !== inputDigest) {
          if (ticket !== undefined) this.options.checks?.leave(ticket)
          return await this.refused(threadId, input, delegationRefusal('RETRY_KEY_CONFLICT', `This retry key belongs to another ${inFlight.kind === 'swarm' ? 'swarm' : 'delegation'}. Nothing was started.`))
        }
        if (inFlight.mode === 'single-flight') {
          if (ticket !== undefined) this.options.checks?.leave(ticket)
          const joined = await inFlight.promise as AskAdmission
          return joined.kind === 'done' ? joined.result : this.result(joined.admitted.record)
        }
        inFlight.active++
        try { step = await runAdmission(() => (inFlight.placed ??= this.place(threadId, input))) } finally {
          inFlight.active--
          if (inFlight.active === 0 && this.admittingByRetry.get(retrySlot) === inFlight) this.admittingByRetry.delete(retrySlot)
        }
      } else if (input.from_my_branch === true && input.thread === undefined) {
        const entry: {
          readonly kind: 'single'
          readonly source: 'delegate'
          readonly mode: 'branch-race'
          readonly digest: string
          placed?: Promise<Awaited<ReturnType<DelegationService['place']>>>
          active: number
        } = { kind: 'single', source: 'delegate', mode: 'branch-race', digest: inputDigest, active: 1 }
        this.admittingByRetry.set(retrySlot, entry)
        try { step = await runAdmission(() => (entry.placed ??= this.place(threadId, input))) } finally {
          entry.active--
          if (entry.active === 0 && this.admittingByRetry.get(retrySlot) === entry) this.admittingByRetry.delete(retrySlot)
        }
      } else {
        const pending = runAdmission()
        const entry = { kind: 'single' as const, source: 'delegate' as const, mode: 'single-flight' as const, digest: inputDigest, promise: pending }
        this.admittingByRetry.set(retrySlot, entry)
        try { step = await pending } finally {
          if (this.admittingByRetry.get(retrySlot) === entry) this.admittingByRetry.delete(retrySlot)
        }
      }
    } else {
      step = await runAdmission()
    }
    if (step.kind === 'done') return step.result
    const { admitted, branch, placed } = step
    const record = admitted.record
    // A call that raced the first one with the same retry key copied a branch of its own, which no thread will use. One the
    // desktop landed here for a retried ask may be the first call's own, so it stays.
    if (admitted.retry) { if (!branch?.given) await this.letGo(branch); return this.result(record) }
    if (this.closed) {
      if (!branch?.given) await this.letGo(branch)
      return delegationRefusal('PROVIDER_UNAVAILABLE', 'Sotto is stopping. Nothing was started.')
    }
    const fromBranch = admitted.start && branch ? { ...admitted.start, workingCopy: 'independent' as const, startFromMove: branch.moveId,
      ...branch.madeFrom ? { madeFrom: branch.madeFrom } : {} } : admitted.start
    const start = fromBranch && ticket !== undefined ? { ...fromBranch, check: true as const } : fromBranch
    // A check waits for this machine's check ahead of it, in the order asked, before its thread is made (#1312). One
    // stopped while it was admitted holds no place, brief or snapshot: it goes on as any stopped start, which makes nothing.
    const live = this.record(record.id)?.deliveryState === 'queued'
    const waiting = start !== undefined && live && (ticket !== undefined && this.queueCheck(record, input.brief, start, branch, ticket)
      || this.queueWorker(record, input.brief, start, branch))
    // Before the new worker starts, so two models never work on the same piece while the call waits for its outcome.
    if (record.replaces) await this.letGoOfReplaced(threadId, record.replaces)
    this.calling.add(record.id)
    try {
      if (!waiting) await this.execute(record, input.brief, start)
      // A new thread that could not be made owns no branch, and nothing started from it. A waiting check's thread is
      // made once its turn comes, and its branch is let go then if it cannot be.
      const made = !admitted.start || waiting || this.snapshot().threads.some(thread => thread.id === record.delegatedThreadId)
      if (!made) await this.letGo(branch)
      // Nothing is held back at any count (#1183); past ten working threads on this computer a start's reply says so. The
      // new thread counts as working while its first brief is on its way or its turn has not ended, whatever its status
      // says yet; one whose brief failed, or whose turn already ended, counts only if it is working.
      const started = this.record(record.id)
      const pending = started !== undefined && !this.waitingChecks.has(started.id) && !this.waitingWorkers.has(started.id) && (started.deliveryState === 'queued' || started.deliveryState === 'dispatching'
        || started.deliveryState === 'uncertain' || started.deliveryState === 'accepted' && started.outcomeAt === undefined)
      const working = admitted.start ? countWorkingThreads(this.snapshot().threads, pending ? record.delegatedThreadId : undefined) : 0
      const named = admitted.start ? this.namedHere(threadId) : undefined
      const warning = this.options.swarms || !admitted.start ? undefined : named !== undefined ? machineWorkingThreadsWarning(working, named) : (this.options.warning ?? workingThreadsWarning)(working)
      const waitMs = Math.max(0, Math.min((input.wait_seconds ?? DELEGATION_WAIT_MAX_SECONDS) * 1000,
        context.waitMs === undefined ? Infinity : context.waitMs - 2_000))
      if (this.open(this.record(record.id)!)) {
        // The window's card says how long this call waits, and that it went on when the wait ends first.
        this.update(record.id, saved => { saved.waitSeconds = Math.round(waitMs / 1000); saved.waitStartedAt = now() })
        if (waitMs > 0) await this.wait(record.id, waitMs)
        if (this.open(this.record(record.id)!)) this.update(record.id, saved => { saved.wentOnAt = now() })
      }
      const answer = await this.result(this.record(record.id)!)
      return { ...answer, ...admitted.role ? { role: admitted.role } : {}, ...admitted.start && placed ? { placement: placed } : {},
        ...admitted.start && branch && made ? { startedFrom: this.startedFrom(record.id, branch) } : {}, ...warning ? { warning } : {} }
    } finally { this.calling.delete(record.id); this.touched(record) }
  }

  /** The limit this brief's own turn stopped at, while it is still the newest word in that thread (ADR-0191), so an older brief takes none of a later turn's. */
  private stoppedAtLimit(record: DelegationRecord, thread: AgentThread): { readonly provider: ProviderId; readonly resetsAt?: string } | undefined {
    const stop = thread.lastTurn?.status === 'failed' ? thread.lastTurn.limitStop : undefined
    return stop && thread.providerId && userHead(thread) === record.messageId ? { provider: thread.providerId, ...stop.resetsAt ? { resetsAt: stop.resetsAt } : {} } : undefined
  }
  /** Keep local history changed: what is saved stops holding an overseer's reasons, which is its own words (ADR-0191), and the rows stop showing any from before Sotto restarted. */
  privacyChanged(): void {
    void this.persist()
    for (const record of this.records) if (record.why && !this.startedThisRun.has(record.id)) this.touched(record)
  }
  /** An overseer's reason, as a check's reply is: with Keep local history off, one from before Sotto restarted is not shown, whatever was read while it was on. */
  private reasonKept(record: DelegationRecord): boolean { return this.options.historyEnabled() || this.startedThisRun.has(record.id) }
  private replacedThread(replaces: string): { readonly replacedThread?: string } {
    const thread = this.record(replaces)?.delegatedThreadId
    return thread === undefined ? {} : { replacedThread: thread }
  }
  /**
   * A piece given to another model (ADR-0191 decision 10): the thread it left no longer restarts at its limit's reset, and
   * one whose restart has already gone is stopped, so two models do not carry on with the same piece.
   */
  private async letGoOfReplaced(callerId: string, replaces: string): Promise<void> {
    const old = this.record(replaces)
    if (!old || old.delegatingThreadId !== callerId) return
    const thread = this.snapshot().threads.find(item => item.id === old.delegatedThreadId)
    // Only while this brief is still the newest word in that thread: the user's own message there is the user's own turn.
    if (!thread || userHead(thread) !== old.messageId) return
    this.options.control.cancelLimitRestart?.(old.delegatedThreadId)
    if (isThreadTurnRunning(thread)) await this.stopThreads([old.delegatedThreadId], new Set([callerId]))
  }
  /**
   * What the window shows of a thread's delegations (#1029), oldest first: the ones it made, every open one and the
   * newest finished or refused ones, and the briefs it was sent. Identities, outcome and timing from this service's own
   * record, never a brief, a reply or a refusal's words, but for an answered check's reply excerpt among what it made
   * (`checkReplies`). Reads no snapshot, so the window may ask whenever a pane opens or main names the thread.
   */
  views(threadId: string): { readonly made: DelegationView[]; readonly received: DelegatedView[] } {
    return this.viewsOf([threadId]).get(threadId)!
  }
  /**
   * `views` for several threads, each read from its own part of the record (#1291), so a read that needs many threads'
   * views, as the iPhone's Agents view does (ADR-0103), touches only their delegations, however long the history.
   */
  viewsOf(threadIds: readonly string[]): ReadonlyMap<string, { readonly made: DelegationView[]; readonly received: DelegatedView[] }> {
    const views = new Map<string, { readonly made: DelegationView[]; readonly received: DelegatedView[] }>()
    for (const threadId of threadIds) if (!views.has(threadId)) {
      views.set(threadId, { made: this.made(threadId), received: (this.byDelegated.get(threadId) ?? []).slice(-DELEGATION_VIEWS_MAX).map(record => this.view(record)) })
    }
    return views
  }
  /** What `threadId` delegated, oldest first: every open one and the newest finished or refused ones. */
  private made(threadId: string): DelegationView[] {
    const records = this.byDelegating.get(threadId) ?? [], refused = this.refusedBy.get(threadId) ?? []
    const made: DelegationView[] = []
    let finished = 0, next = refused.length - 1
    // Newest first through both lists at once: a refusal is a finished delegation that never started.
    const refusedAfter = (createdAt: string): void => {
      for (; next >= 0 && refused[next]!.createdAt > createdAt; next--) {
        if (finished < DELEGATION_VIEWS_MAX && made.length < DELEGATION_VIEWS_MAX * 2) { made.push(this.refusedView(refused[next]!)); finished++ }
      }
    }
    for (let index = records.length - 1; index >= 0 && made.length < DELEGATION_VIEWS_MAX * 2; index--) {
      const record = records[index]!
      refusedAfter(record.createdAt)
      if ((finished < DELEGATION_VIEWS_MAX || this.open(record)) && made.length < DELEGATION_VIEWS_MAX * 2) {
        made.push(this.view(record, true))
        if (!this.open(record)) finished++
      }
    }
    refusedAfter('')
    return made.reverse()
  }
  /**
   * The newest brief `threadId` was sent that Sotto still holds, for Tools › Agents when a row is opened: the user
   * message a delegation names in that thread, once it was sent, read by its ID from the thread's record, never from a
   * snapshot, and never a reply. Undefined when none is held, as with Keep local history off after a restart.
   */
  brief(threadId: string): string | undefined {
    return this.briefsOf([threadId]).get(threadId)
  }
  /** The delegation the user started in place of this one from its row, if any. */
  private movedByUser(delegationId: string): DelegationRecord | undefined {
    return this.records.find(record => record.byUser && record.replaces === delegationId)
  }
  /**
   * Give it to another model… (ADR-0191 decision 11): the user moves an overseer's worker to `modelId` from its row. The
   * new worker starts as the overseer's own move would, naming the newest delegation to that worker in `replaces`, so the
   * old thread's restart is let go of and its turn stopped, and it is held to the same list and Highest effort. Its brief
   * is the newest one the old worker was sent, with a line that the user moved it and where any partial work is. The
   * overseer is told: the old worker's ending says the user gave its piece on, and the new one's outcome reaches it as
   * news, as one it had started. Why nothing started, where nothing did, is a reason the window puts into words.
   */
  async giveTo(delegatingThreadId: string, delegationId: string, modelId: string): Promise<DelegationGiveAnswer> {
    const old = this.record(delegationId)
    if (!old || old.delegatingThreadId !== delegatingThreadId || old.action !== 'start' || !old.chosen) return { status: 'refused', reason: 'not-overseen' }
    const snapshot = this.snapshot(), caller = snapshot.threads.find(thread => thread.id === delegatingThreadId)
    const limits = caller && this.dynamicLimits(caller, snapshot)
    if (!caller || !limits?.overseeing) return { status: 'refused', reason: 'not-dynamic' }
    const model = resolveModel(snapshot.models, modelId)
    if (!model?.ready || !model.providerId) return { status: 'refused', reason: 'not-ready' }
    const named = { model: model.name, provider: model.providerId }
    if (!allowedProviders(limits.settings, limits.thread.providerId).has(model.providerId)) return { status: 'refused', reason: 'not-allowed', ...named }
    // A piece already given on is moved from its newer worker's row, so two models never carry on with it.
    const worker = old.delegatedThreadId
    if (this.records.some(record => record.replaces !== undefined && this.record(record.replaces)?.delegatedThreadId === worker)) return { status: 'refused', reason: 'already-moved', ...named }
    if (model.id === old.chosen.model) return { status: 'refused', reason: 'same-model', ...named }
    const asked = this.brief(worker)
    if (asked === undefined) return { status: 'refused', reason: 'no-brief', ...named }
    const previousWorker = snapshot.threads.find(thread => thread.id === worker)
    const from = resolveModel(snapshot.models, old.chosen.model)?.name ?? 'another model'
    // A worker in its own worktree left its work there; one in the shared checkout left it in this folder.
    const previousWorktree = previousWorker?.worktree?.mode === 'independent' ? previousWorker.worktree.path : undefined
    const moved = `The user moved this piece to you from ${from}, whose worker was stopped. Any work it did is ${previousWorktree ? `in its own worktree, ${previousWorktree}` : 'already in this folder'}, so look at that before you start.`
    if (asked.length + moved.length + 2 > DELEGATION_BRIEF_MAX) return { status: 'refused', reason: 'too-long', ...named }
    const efforts = withoutUltracode(model.reasoningEfforts ?? [])
    const effort = old.chosen.effort && efforts.includes(old.chosen.effort) ? old.chosen.effort : model.defaultReasoningEffort && efforts.includes(model.defaultReasoningEffort) ? model.defaultReasoningEffort : efforts.at(-1)
    // The old worker's permission where the new model offers it, or else asking for approval: never wider than it was.
    const modes = model.runtimeModes ?? []
    const permission = previousWorker?.runtimeMode && modes.includes(previousWorker.runtimeMode) ? previousWorker.runtimeMode : modes.includes('approval-required') ? 'approval-required' : modes[0]
    // The newest delegation to that worker is the one whose turn may still run, so it is the one replaced.
    const newest = (this.byDelegated.get(worker) ?? []).filter(record => record.delegatingThreadId === delegatingThreadId).at(-1) ?? old
    const input = delegateInputSchema.safeParse({ work: old.work, brief: `${asked}\n\n${moved}`, wait_seconds: 0, provider: model.providerId, model: model.id,
      ...effort ? { effort } : {}, ...permission && !model.providerModes?.length ? { permission } : {}, working_copy: previousWorktree ? 'independent' : 'shared',
      why: `The user gave this piece to ${model.name}.`.slice(0, DYNAMIC_WHY_MAX), replaces: newest.id })
    if (!input.success) return { status: 'refused', reason: 'not-started', ...named }
    const answer = await this.route(caller.id, input.data, { byUser: true }) as { readonly status?: string; readonly delegation?: { readonly id?: string } }
    if (answer.status !== 'ok' || !answer.delegation?.id) return { status: 'refused', reason: 'not-started', ...named }
    // The overseer did not make this call, so nothing of it has been told: the old worker's ending, unless it had already
    // answered, and the new worker's outcomes reach it as news.
    const started = answer.delegation.id
    this.update(started, saved => { delete saved.told })
    if (this.outcomeOf(newest) !== 'answered') this.update(newest.id, saved => { delete saved.told })
    this.changed(newest.id); this.changed(started)
    await this.persist()
    return { status: 'ok' }
  }

  /**
   * `brief` for several threads, in the order asked, each read newest first from the briefs that thread was sent
   * (#1291) and stopping at the first one held.
   */
  briefsOf(threadIds: readonly string[]): ReadonlyMap<string, string> {
    const briefs = new Map<string, string>()
    for (const threadId of new Set(threadIds)) {
      const sent = this.byDelegated.get(threadId) ?? []
      for (let index = sent.length - 1; index >= 0; index--) {
        const record = sent[index]!
        if (record.deliveryState === 'queued') continue
        const message = this.options.host.threadMessage(threadId, record.messageId)
        if (message?.role === 'user') { briefs.set(threadId, message.text.slice(0, DELEGATION_BRIEF_MAX)); break }
      }
    }
    return briefs
  }
  /**
   * Hears which delegating threads' delegations changed, batched so a pass that moves many outcomes, for many threads,
   * tells the window once. Returns the way to stop listening.
   */
  onViewsChanged(listener: (threadIds: readonly string[]) => void): () => void {
    if (this.closed) return () => undefined
    this.viewListeners.add(listener)
    return () => { this.viewListeners.delete(listener) }
  }
  /** One delegation as the window shows it; `made`, as a row of delegated work, where a check carries its mark and excerpt. */
  private view(record: DelegationRecord, made = false): DelegatedView {
    const outcome = this.outcomeOf(record)
    const outcomeAt = record.outcomeAt ?? (record.deliveryState === 'failed' ? record.updatedAt : undefined)
    // Recovery marks what was open when Sotto stopped `unknown`; a brief the provider never confirmed reads unknown without it.
    // A record saved before the reason was kept went unknown at a restart; an unconfirmed brief reads unknown before it is ended.
    const unknownWhy = outcome !== 'unknown' ? undefined : record.unknownBecause ?? (record.outcome === 'unknown' || record.failure === 'restarted' ? 'restarted' : 'unconfirmed')
    return { id: record.id, thread: record.delegatedThreadId, action: record.action, work: record.work, rootUserMessageId: record.rootUserMessageId,
      anchorMessageId: record.callerMessageId ?? record.rootUserMessageId, briefMessageId: record.messageId, outcome,
      ...(unknownWhy ? { unknownWhy } : {}), told: record.told === outcome, createdAt: record.createdAt, ...(outcomeAt ? { outcomeAt } : {}),
      ...(record.deliveryState === 'failed' ? { notSent: record.failure ?? 'provider' } : {}),
      ...(record.waitSeconds !== undefined && record.waitStartedAt ? { wait: { seconds: record.waitSeconds, startedAt: record.waitStartedAt, ...(record.wentOnAt ? { wentOnAt: record.wentOnAt } : {}) } } : {}),
      waiting: this.calling.has(record.id) && record.wentOnAt === undefined && this.open(record), ...(record.held ? { held: record.held } : {}),
      ...(record.chosen ? { chosen: record.chosen } : {}), ...(record.byUser ? { byUser: true as const } : {}), ...(record.why && this.reasonKept(record) ? { why: record.why } : {}), ...(record.effortHeld ? { effortHeld: true as const } : {}),
      ...(record.replaces ? { replaces: record.replaces, ...this.replacedThread(record.replaces) } : {}),
      ...(made && record.check && this.options.checkReplies ? { check: true as const, ...this.checkExcerpt(record, outcome) } : {}) }
  }
  /**
   * An answered check's reply excerpt for its row (#1312, Zach's pick C on October 28, 2026), read from the reply as
   * `read_delegation` reads it the first time a read shows it, then kept for that reply; or that it is not held, which is
   * read again each time, since the thread's record may not have been ready. Whether its reply may be shown at all is asked
   * on every read, as `read_delegation` asks it, before anything kept is used: with Keep local history off, a reply from
   * before Sotto restarted is not kept, whatever was read while it was on. A reply whose message is gone since is found
   * by the press that asks for it (`checkReply`), which lets go of the excerpt. Nothing before it has answered.
   */
  private checkExcerpt(record: DelegationRecord, outcome: WatcherOutcome): { readonly checkReply?: CheckReplyExcerpt } {
    if (outcome !== 'answered') return {}
    if (!this.replyKept(record)) return { checkReply: { unavailable: true } }
    const kept = this.checkExcerpts.get(record.id)
    if (kept && kept.messageId === record.replyMessageId) return { checkReply: kept.excerpt }
    const reply = this.replyOf(record, undefined).reply
    const excerpt = reply ? checkReplyExcerpt(reply.text) : undefined
    // A reply with no words has nothing to quote, and is still held: its thread has it.
    if (reply && excerpt === undefined) return {}
    if (!reply || excerpt === undefined) return { checkReply: { unavailable: true } }
    const shown: CheckReplyExcerpt = { excerpt, truncated: reply.truncated }
    this.checkExcerpts.delete(record.id)
    this.checkExcerpts.set(record.id, { messageId: reply.messageId, excerpt: shown })
    if (this.checkExcerpts.size > CHECK_EXCERPTS_KEPT) this.checkExcerpts.delete(this.checkExcerpts.keys().next().value!)
    return { checkReply: shown }
  }
  /**
   * An answered check's reply, as `read_delegation` gives it, cut at 32 KiB, for the window's tray when the user presses
   * Read its reply on its row (#1312, Zach's pick C on October 28, 2026). Only a check `threadId` delegated on this machine,
   * only once answered, and only while its reply is held. Reads the thread's record by the message's ID, never a snapshot,
   * and tells the delegating thread nothing.
   */
  checkReply(threadId: string, delegationId: string): { readonly text: string; readonly truncated: boolean } | undefined {
    if (!this.options.checkReplies) return undefined
    // Found by its ID, whatever the length of the history; only one `threadId` delegated is its own to read.
    const record = this.byId.get(delegationId)
    if (!record?.check || record.delegatingThreadId !== threadId || this.outcomeOf(record) !== 'answered') return undefined
    const reply = this.replyOf(record, undefined).reply
    if (reply) return { text: reply.text, truncated: reply.truncated }
    // Gone since its excerpt was read: the row is told, and says its reply was not kept.
    if (this.checkExcerpts.delete(record.id)) this.touched(record)
    return undefined
  }
  /** A refused delegation as the window shows it: the rule that turned it down, and the turn the call was made in. */
  private refusedView(refused: RefusedDelegation): RefusedView {
    const anchor = refused.callerMessageId ?? refused.rootUserMessageId
    return { id: refused.id, ...(refused.delegatedThreadId ? { thread: refused.delegatedThreadId } : {}), ...(refused.provider ? { provider: refused.provider } : {}),
      action: refused.action, work: refused.work, outcome: 'refused', refusal: refused.code, ...(refused.asked ? { asked: refused.asked } : {}), ...(refused.away ? { away: true as const } : {}), ...(refused.relayed ? { relayed: true as const } : {}),
      ...(refused.rootUserMessageId ? { rootUserMessageId: refused.rootUserMessageId } : {}), ...(anchor ? { anchorMessageId: anchor } : {}), createdAt: refused.createdAt }
  }
  /**
   * A delegation changed: the window hears, once the current pass is over, that the thread that made it and the thread
   * it went to, when it went to one, have something new to show.
   */
  private touched(record: { readonly delegatingThreadId: string; readonly delegatedThreadId?: string | undefined }): void {
    if (this.closed || !this.viewListeners.size) return
    this.viewsChanged.add(record.delegatingThreadId)
    if (record.delegatedThreadId !== undefined) this.viewsChanged.add(record.delegatedThreadId)
    if (this.viewsScheduled) return
    this.viewsScheduled = true
    queueMicrotask(() => {
      this.viewsScheduled = false
      const threadIds = [...this.viewsChanged]
      this.viewsChanged.clear()
      if (!threadIds.length || this.closed) return
      for (const listener of [...this.viewListeners]) { try { listener(threadIds) } catch { /* A listener's failure is its own. */ } }
    })
  }

  async read(threadId: string, args: unknown): Promise<unknown> {
    const parsed = readDelegationInputSchema.safeParse(args)
    if (!parsed.success) return delegationRefusal('INVALID_INPUT', 'Name the delegation by its ID, or leave it out to list them.')
    try {
      const snapshot = this.snapshot(), caller = this.caller(threadId, snapshot)
      if (parsed.data.delegation === undefined) {
        let recovered = false
        for (const record of this.byDelegating.get(caller.id) ?? []) if (this.reconsiderRestarted(record)) recovered = true
        if (recovered) await this.persist()
        return await this.withDynamicFacts(this.listing(caller, snapshot), caller, snapshot)
      }
      const swarm = this.options.swarms ? this.swarms.get(parsed.data.delegation) : undefined
      if (swarm && (swarm.ownerThreadId === caller.id || swarm.leadThreadId === caller.id)) return await this.swarmResult(swarm)
      const refused = this.refusedOf(caller.id, parsed.data.delegation)
      if (refused) return this.refusedResult(refused)
      // One relayed to another machine is read there, exactly, while the desktop is connected (#1316).
      if (this.options.relay?.holds(caller.id, parsed.data.delegation)) return await this.options.relay.read(caller.id, parsed.data.delegation)
      // One on a paired host is read there, exactly, while it is connected (#1316 part 2).
      if (this.options.remote?.holds(caller.id, parsed.data.delegation)) return await this.options.remote.read(caller.id, parsed.data.delegation)
      const record = this.owned(caller.id, parsed.data.delegation)
      const lead = this.options.swarms ? this.swarmByLead.get(record.delegatedThreadId) : undefined
      if (lead?.leadDelegationId === record.id) return await this.swarmResult(lead)
      return await this.result(record, true)
    } catch (error) { return error instanceof Refusal ? error.result : delegationRefusal('PROVIDER_UNAVAILABLE', 'Sotto could not read this delegation just now. Nothing was changed.') }
  }

  async cancel(threadId: string, args: unknown): Promise<unknown> {
    const parsed = cancelDelegationInputSchema.safeParse(args)
    if (!parsed.success) return delegationRefusal('INVALID_INPUT', 'Name the delegation to cancel by its ID. Nothing was stopped.')
    try {
      const caller = this.caller(threadId, this.snapshot())
      const namedRecord = this.record(parsed.data.delegation)
      const lead = namedRecord ? this.swarmByLead.get(namedRecord.delegatedThreadId) : undefined
      const swarm = this.options.swarms ? this.swarms.get(parsed.data.delegation)
        ?? (lead?.leadDelegationId === parsed.data.delegation ? lead : undefined) : undefined
      if (swarm && (swarm.ownerThreadId === caller.id || swarm.leadThreadId === caller.id)) {
        this.markSwarmStopped(swarm)
        if (swarm.leadThreadId) {
          const leadRecord = swarm.leadDelegationId ? this.record(swarm.leadDelegationId) : undefined
          await this.stopThreads([swarm.leadThreadId], new Set([caller.id]), {
            stopAboveElsewhere: false,
            checkOwnership: true,
            ...(leadRecord ? { primaryRecord: leadRecord } : {}),
          })
        }
        this.options.swarms!.changed?.(swarm)
        await this.persist()
        return await this.swarmResult(swarm)
      }
      const refused = this.refusedOf(caller.id, parsed.data.delegation)
      if (refused) return { ...this.refusedResult(refused), note: REFUSED_CANCEL }
      if (this.options.relay?.holds(caller.id, parsed.data.delegation)) return await this.options.relay.cancel(caller.id, parsed.data.delegation)
      if (this.options.remote?.holds(caller.id, parsed.data.delegation)) return await this.options.remote.cancel(caller.id, parsed.data.delegation)
      const record = this.owned(caller.id, parsed.data.delegation)
      if (!this.open(record)) return { ...(await this.result(record)), note: 'This delegation had already ended. Nothing was stopped.' }
      // A stop it asked for is not news to it, however it lands. A check still waiting its turn leaves the queue.
      const queuedCheck = this.waitingChecks.has(record.id)
      const queued = queuedCheck || this.waitingWorkers.has(record.id)
      this.update(record.id, saved => { saved.told = 'stopped' })
      // A background delegation's own turn already ended: close it synchronously before any await so a concurrent
      // observation cannot flip it to answered while an in-flight dispatch finishes persisting.
      const closedBackground = this.outcomeOf(record) === 'background'
      if (closedBackground) this.closeBackgroundAsStopped(record)
      // A brief on its way is fenced as a Stop fences it: the writer refuses it, or it landed and its turn is stopped below.
      if (record.deliveryState === 'queued' || record.deliveryState === 'dispatching') this.fenced.add(record.id)
      if (record.deliveryState === 'queued') this.fail(record.id, 'stopped')
      else {
        const dispatch = this.dispatches.get(record.id)
        if (dispatch) await dispatch
      }
      let stopping = false
      const current = this.record(record.id)!
      const background = closedBackground || (this.open(current) && this.outcomeOf(current) === 'background')
      if (background && !closedBackground) this.closeBackgroundAsStopped(current)
      if (this.open(current) || background) {
        const thread = this.snapshot().threads.find(item => item.id === current.delegatedThreadId)
        if (thread && (isThreadTurnRunning(thread) || background) && this.answering(current, thread)) {
          await this.stopThreads([current.delegatedThreadId], new Set([caller.id]), {
            stopAboveElsewhere: false,
            primaryRecord: current,
            checkOwnership: true,
          })
          stopping = true
        }
        if (background) {
          this.changed(current.id, this.snapshot().threads.find(item => item.id === current.delegatedThreadId))
          this.options.control.refreshDelegationObservation()
        }
      }
      const answer = await this.result(this.record(record.id)!)
      if (queued) return { ...answer, note: queuedCheck
        ? `It was waiting for its turn among ${this.options.checks!.machine}'s checks, and Sotto took it out of the queue. Nothing was started.`
        : 'It was waiting for its turn, and Sotto took it out of the queue. Nothing was started.' }
      if (!stopping || !this.open(current)) return answer
      this.update(current.id, saved => { saved.told = 'stopped' })
      await this.persist()
      return { ...answer, note: 'Sotto asked the delegated thread to stop. Nothing more will be sent to it for this delegation; read it again for how its turn ended.' }
    } catch (error) { return error instanceof Refusal ? error.result : delegationRefusal('PROVIDER_UNAVAILABLE', 'Sotto could not cancel this delegation. Call read_delegation to see where it stands.') }
  }

  private snapshot(): AgentHostSnapshot { return this.options.control.watcherSnapshot() }
  /**
   * Where a new delegated thread starts (#1032): This computer, or, on the desktop, a paired host the call named (#1316
   * part 2). A machine or system the call named is placed as Watcher's starts are, and one that cannot be is refused in
   * plain words and recorded. With none named, a setting that puts new workers on another machine is noted, not followed,
   * unless `DELEGATION_FOLLOWS_NEW_WORKER_MACHINE` says so. Undefined when there is nothing to say: Work across machines is
   * off, the call sends to a thread, or retries one. With the feature off, a call naming a machine or system is refused as
   * invalid, since the tool offers neither.
   */
  private async place(threadId: string, input: DelegateInput): Promise<WorkerPlacementReceipt | DelegationRefusal | typeof RELAYED | Elsewhere | undefined> {
    const asks = input.machine !== undefined || input.os !== undefined
    // A Dynamic thread's workers start here for now (ADR-0191 decision 13), wherever new workers start otherwise.
    const here = this.snapshot(), calling = here.threads.find(thread => thread.id === threadId)
    if (calling && this.dynamicLimits(calling, here)) return undefined
    const machines = this.options.machines
    if (!machines) return asks ? delegationRefusal('INVALID_INPUT', 'This call has invalid or oversized arguments. Use the offered tool schema. Nothing was started.') : undefined
    if (input.thread !== undefined) return asks ? delegationRefusal('INVALID_INPUT', 'A machine or system is only for a new thread. Leave them out to send another brief. Nothing was sent.') : undefined
    // A caller that may not delegate is refused by admission, under its own rule; a retry reads the first call's result.
    const caller = this.snapshot().threads.find(thread => thread.id === threadId), local = this.options.control.hostId()
    if (!caller || !local || !this.admits(threadId)) return undefined
    if (this.retried(caller.id, input.retry_key)) return undefined
    let setting: WorkerMachineSetting = 'this-computer'
    if (!asks) {
      const away = workerMachineHostId(machines.setting())
      if (away === undefined || away === local) return undefined
      if (!DELEGATION_FOLLOWS_NEW_WORKER_MACHINE || !this.options.remote) {
        const name = machines.name(away)
        return { hostId: local, name: 'This computer', awayFromDefault: true,
          note: `New workers start on ${name ?? 'another machine'}, but a delegated thread starts on This computer for now.` }
      }
      setting = machines.setting()
    }
    let placed: WorkerPlacement | WatcherRefusal
    try { placed = await machines.place({ machine: input.machine, os: input.os }, { hostId: local, projectId: caller.projectId }, setting) }
    catch { return delegationRefusal('PROVIDER_UNAVAILABLE', 'Sotto could not read the machines just now. Nothing was started. Try again.') }
    // A host with no desktop that relays connected refuses by name (#1316); its card says so in Zach's words.
    if ('status' in placed) return await this.refused(threadId, input, delegationRefusal('MACHINE_UNAVAILABLE', placed.message), this.options.relay && placed.code === 'HOST_DISCONNECTED')
    // Elsewhere, through the desktop that relays, where this machine has one (#1316), or on the desktop's paired host (part 2).
    if (placed.hostId !== local && this.options.relay) return RELAYED
    if (placed.hostId !== local && this.options.remote) return { elsewhere: placed }
    if (placed.hostId !== local) return await this.refused(threadId, input, delegationRefusal('MACHINE_UNAVAILABLE',
      `A delegated thread starts only on This computer for now, so it cannot start on ${placed.receipt.name}. Leave out the machine and system to start it here. Nothing was started.`))
    return { ...placed.receipt, awayFromDefault: false }
  }
  /**
   * What a start or a brief on another machine carries of its caller (#1316): admitted here as any of this thread's calls
   * is, its turn's root, how many threads delegated above it, its permission held to this machine's new-thread default, and
   * the arguments that machine takes. A refusal of this machine's own is recorded, as any is.
   */
  private async elsewhereCaller(threadId: string, input: DelegateInput, context: { readonly waitMs?: number }, graceMs: number):
    Promise<DelegationRefusal | { caller: DelegationCaller; root: string; levels: number; own: AgentRuntimeMode; head: string | null; rest: Record<string, unknown>; waitMs: number }> {
    let caller: DelegationCaller, root: string, levels: number
    try {
      const snapshot = this.snapshot()
      caller = this.caller(threadId, snapshot); root = this.rootOf(caller)
      // A thread on another machine that asked through the relay is as deep as the desktop proved it; one here, as its links say.
      levels = this.options.relayedCallers?.caller(caller.id)?.levels ?? this.levelOf(caller.id, snapshot.threads)
    } catch (error) {
      if (error instanceof Refusal) return await this.refused(threadId, input, error.result)
      return delegationRefusal('PROVIDER_UNAVAILABLE', 'Sotto could not start this delegation. Nothing was started.')
    }
    const index = (mode: AgentRuntimeMode) => RUNTIME_MODE_ORDER.indexOf(mode)
    const asked: AgentRuntimeMode = !('rootUserMessageId' in caller) && caller.providerMode ? 'approval-required' : caller.runtimeMode ?? 'approval-required', configured = this.newThreadDefault().mode
    const { machine: _machine, os: _os, from_my_branch: _branch, test_run: _test, ...rest } = input
    void _machine; void _os; void _branch; void _test
    // The other machine's answer must come back inside this call's own deadline, with room for the way there and back.
    const asking = Math.min((input.wait_seconds ?? DELEGATION_WAIT_MAX_SECONDS) * 1000, DELEGATION_RELAY_WAIT_MAX_MS)
    const waitMs = Math.max(0, Math.min(asking, context.waitMs === undefined ? Infinity : context.waitMs - graceMs - 5_000))
    return { caller, root, levels, own: index(asked) < index(configured) ? asked : configured, head: callerHead(caller), rest, waitMs }
  }
  /** A refusal another machine answered, recorded here as this machine's own are. */
  private async refusedElsewhere(threadId: string, input: DelegateInput, answer: Record<string, unknown>, fallback: string, relayed: boolean): Promise<DelegationRefusal> {
    const code = delegationRefusalCodeSchema.safeParse(answer.code)
    const message = typeof answer.message === 'string' && answer.message.trim() ? answer.message.slice(0, REFUSAL_MESSAGE_MAX) : fallback
    return await this.refused(threadId, input, delegationRefusal(code.success ? code.data : 'PROVIDER_UNAVAILABLE', message), false, relayed)
  }
  /**
   * A start on another machine through the desktop that relays (#1316): admitted here as any start of this thread's is,
   * then asked of the desktop, which admits it again under its own rules and starts it. A refusal from either is recorded
   * here, as this machine's own are; a start whose answer was lost reads `unknown` and is never asked again (ADR-0058).
   */
  private async relayStart(threadId: string, input: DelegateInput, context: { readonly waitMs?: number }): Promise<unknown> {
    const relay = this.options.relay!
    // A branch or a check goes through a desktop that carries them (#1316 part 2); one from before refuses here, asking nothing.
    const branching = input.from_my_branch === true || input.test_run === true
    if (branching && relay.reachable() && !relay.carriesBranches()) return await this.refused(threadId, input, delegationRefusal('BRANCH_UNAVAILABLE', RELAY_NO_BRANCH))
    const asked = await this.elsewhereCaller(threadId, input, context, DELEGATION_RELAY_ANSWER_GRACE_MS)
    if ('status' in asked) return asked
    const { machine, os } = input
    // A check's snapshot is taken here, now, as this thread asks, and pinned for the desktop's move to send, so work changed
    // after is never in it; its words say when it was taken, as this computer writes the time (#1316 part 2).
    let pinned: string | undefined, takenAt: string | undefined
    if (input.test_run === true && input.from_my_branch === true && this.options.branchMoves) {
      let pin: Awaited<ReturnType<DesktopBranchMoves['pin']>>
      try { pin = await this.options.branchMoves.pin(threadId) }
      catch { return delegationRefusal('PROVIDER_UNAVAILABLE', 'Sotto could not read this thread\'s branch just now. Nothing was started. Try again.') }
      if ('type' in pin) return await this.refused(threadId, input, delegationRefusal('BRANCH_UNAVAILABLE', pin.message))
      pinned = pin.pinned; takenAt = (this.options.clockTime ?? systemClockTime)(new Date(this.clock()))
    }
    const carried = { ...input.from_my_branch !== undefined ? { from_my_branch: input.from_my_branch } : {}, ...input.test_run !== undefined ? { test_run: input.test_run } : {} }
    let answer: Record<string, unknown>
    try {
      answer = await relay.start(asked.caller.id, input.work, { levels: asked.levels, rootUserMessageId: asked.root, ...(asked.head ? { callerMessageId: asked.head } : {}),
        runtimeMode: asked.own, projectId: asked.caller.projectId, ...(machine ? { machine } : {}), ...(os ? { os } : {}), input: { ...asked.rest, ...branching ? carried : {} },
        waitMs: asked.waitMs, ...pinned ? { pinned } : {}, ...takenAt ? { takenAt } : {} })
    } catch (error) {
      // Nothing reached the desktop, so nothing will send the pinned snapshot.
      if (pinned) this.options.branchMoves?.unpin(pinned)
      if (error instanceof RelayUnanswered && error.stage === 'away') return await this.refused(threadId, input, delegationRefusal('MACHINE_UNAVAILABLE', relay.awayWords()), true)
      return delegationRefusal('PROVIDER_UNAVAILABLE', 'Sotto could not start this delegation. Nothing was started.')
    }
    // The desktop answered, so its move of the pinned snapshot has ended, used or not. One whose answer was lost may still
    // be moving it, so the pin waits for its expiry.
    if (pinned && !relay.answerLost(answer)) this.options.branchMoves?.unpin(pinned)
    if (answer.status !== 'refused') return answer
    return await this.refusedElsewhere(threadId, input, answer, 'This computer could not start this delegation. Nothing was started.', true)
  }
  /**
   * A start on one of the desktop's paired hosts (#1316 part 2): admitted here as any start of this thread's is, then asked
   * of that host, which admits it again under its own rules, the desktop defaults it was sent among them (#1310), and
   * starts it. The caller may be a thread on a third machine that asked through the relay. A start whose answer was lost
   * reads `unknown` and is never asked again (ADR-0058).
   */
  private async remoteStart(threadId: string, input: DelegateInput, context: DelegateContext, placement: WorkerPlacement): Promise<unknown> {
    const remote = this.options.remote!, name = placement.receipt.name
    // A branch or a check goes only to a host that takes them (#1316 part 2); one from before is refused, and nothing moves.
    const branching = input.from_my_branch === true || input.test_run === true
    if (branching && !remote.takesBranches(placement.hostId)) return await this.refused(threadId, input, delegationRefusal('BRANCH_UNAVAILABLE', REMOTE_NO_BRANCH(name)))
    const asked = await this.elsewhereCaller(threadId, input, context, 2_000)
    if ('status' in asked) return asked
    // A check holds its place in that host's queue first, in the order asked, before its branch or snapshot moves there.
    let reservation: string | undefined
    if (input.test_run === true) {
      try { reservation = await remote.reservePlace(asked.caller.id, placement.hostId, input.work) }
      catch (error) {
        if (error instanceof RelayUnanswered && error.stage === 'away') return await this.refused(threadId, input, delegationRefusal('MACHINE_UNAVAILABLE', REMOTE_AWAY(name)))
        return delegationRefusal('PROVIDER_UNAVAILABLE', 'Sotto could not start this delegation. Nothing was started.')
      }
    }
    const release = async () => { if (reservation !== undefined) await remote.releasePlace(asked.caller.id, placement.hostId, reservation) }
    // The branch, or a check's snapshot, goes to that host's project first, taken now, as this start is asked for.
    const branch = await this.fromBranch(threadId, input, context, { hostId: placement.hostId, projectId: placement.projectId, name })
    if (branch && 'status' in branch) { await release(); return branch }
    const { retry_key: retryKey, ...rest } = asked.rest
    // A check waits in that host's own queue, which its delegation joins for `test_run` (#1312).
    const landed: RemoteLandedBranch | undefined = branch ? { moveId: branch.moveId, branch: branch.receipt.branch, ...branch.receipt.snapshot ? { snapshot: branch.receipt.snapshot } : {},
      ...branch.takenAt ? { takenAt: branch.takenAt } : {}, madeFrom: branch.madeFrom ?? { thread: this.branchSource(threadId)?.threadId ?? threadId } } : undefined
    let answer: Record<string, unknown>
    const inputDigest = context.askedDigest ?? digest(input)
    try {
      answer = await remote.start(asked.caller.id, input.work, placement, { levels: asked.levels, rootUserMessageId: asked.root, ...(asked.head ? { callerMessageId: asked.head } : {}),
        runtimeMode: asked.own, input: { ...rest, ...input.test_run === true ? { test_run: true } : {} }, ...typeof retryKey === 'string' ? { retryKey } : {},
        inputDigest, isSwarm: (input.count ?? 1) > 1, waitMs: asked.waitMs,
        ...landed ? { branch: landed } : {}, ...reservation !== undefined ? { reservation } : {} })
    } catch (error) {
      // Nothing was asked of a host that is away, so the branch landed for it, and its place, are let go. Otherwise it may have been taken.
      if (error instanceof RelayUnanswered && error.stage === 'away') { await this.letGo(branch); await release(); return await this.refused(threadId, input, delegationRefusal('MACHINE_UNAVAILABLE', REMOTE_AWAY(name))) }
      return delegationRefusal('PROVIDER_UNAVAILABLE', 'Sotto could not start this delegation. Nothing was started.')
    }
    if (answer.status !== 'refused') return answer
    // A definite refusal made no thread there, so nothing owns the branch landed for it, or the place held for it.
    await this.letGo(branch); await release()
    return await this.refusedElsewhere(threadId, input, answer, `${name} could not start this delegation. Nothing was started.`, false)
  }
  /**
   * Another brief to a thread on another machine (#1316 part 2): through the desktop that relays, or to the paired host the
   * thread runs on. Charged there against the same four briefs per thread per user message as any brief, never here.
   */
  private async elsewhereSend(threadId: string, input: DelegateInput, context: Pick<DelegateContext, 'waitMs' | 'askedDigest'>, via: 'relay' | 'remote'): Promise<unknown> {
    const inputDigest = context.askedDigest ?? digest(input)
    const retrySlot = input.retry_key ? retryIndex(threadId, input.retry_key) : undefined
    const runSend = async (): Promise<unknown> => {
      if (retrySlot && this.swarmByRetry.has(retrySlot)) {
        return await this.refused(threadId, input, delegationRefusal('RETRY_KEY_CONFLICT', 'This retry key belongs to another swarm. Nothing was sent.'))
      }
      if (input.retry_key && this.retried(threadId, input.retry_key)) {
        return await this.refused(threadId, input, delegationRefusal('RETRY_KEY_CONFLICT', 'This retry key belongs to another delegation. Nothing was sent.'))
      }
      const asked = await this.elsewhereCaller(threadId, input, context, via === 'relay' ? DELEGATION_RELAY_ANSWER_GRACE_MS : 2_000)
      if ('status' in asked) return asked
      const thread = input.thread!
      let answer: Record<string, unknown>
      try {
        if (via === 'relay') {
          answer = await this.options.relay!.send(asked.caller.id, input.work, thread, { levels: asked.levels, rootUserMessageId: asked.root, ...(asked.head ? { callerMessageId: asked.head } : {}),
            runtimeMode: asked.own, projectId: asked.caller.projectId, input: asked.rest, waitMs: asked.waitMs })
        } else {
          const { retry_key: retryKey, thread: _thread, ...rest } = asked.rest
          void _thread
          answer = await this.options.remote!.send(asked.caller.id, input.work, thread, { levels: asked.levels, rootUserMessageId: asked.root, ...(asked.head ? { callerMessageId: asked.head } : {}),
            runtimeMode: asked.own, input: rest, ...typeof retryKey === 'string' ? { retryKey } : {},
            inputDigest, isSwarm: false, waitMs: asked.waitMs })
        }
      } catch (error) {
        if (error instanceof RelayUnanswered && error.stage === 'away' && via === 'relay') return await this.refused(threadId, input, delegationRefusal('PROVIDER_UNAVAILABLE', this.options.relay!.awayWords()))
        return delegationRefusal('PROVIDER_UNAVAILABLE', 'Sotto could not send this brief. Nothing was sent.')
      }
      if (answer.status !== 'refused') return answer
      return await this.refusedElsewhere(threadId, input, answer, 'The other machine could not send this brief. Nothing was sent.', false)
    }
    if (!retrySlot) return await runSend()
    const inFlight = this.admittingByRetry.get(retrySlot)
    if (inFlight) {
      if (inFlight.kind !== 'single' || inFlight.mode !== 'single-flight' || inFlight.digest !== inputDigest) {
        return await this.refused(threadId, input, delegationRefusal('RETRY_KEY_CONFLICT', `This retry key belongs to another ${inFlight.kind === 'swarm' ? 'swarm' : 'delegation'}. Nothing was sent.`))
      }
      return await inFlight.promise
    }
    const pending = runSend()
    const entry = { kind: 'single' as const, source: 'delegate' as const, mode: 'single-flight' as const, digest: inputDigest, promise: pending }
    this.admittingByRetry.set(retrySlot, entry)
    try { return await pending } finally {
      if (this.admittingByRetry.get(retrySlot) === entry) this.admittingByRetry.delete(retrySlot)
    }
  }
  /**
   * Lands the delegating thread's branch for a new thread that starts from it (#1033): in the incoming ref of a move of
   * its own in the delegating thread's project, from which the new thread's worktree is made. Committed work only, as a
   * move; a test run's uncommitted work goes too, as a snapshot, and nothing in the delegating thread changes. Undefined
   * when there is nothing to land: no branch asked for, a send to a thread, a retry, or a caller admission refuses. A
   * test run with no branch to start from is a check all the same: it queues, and starts where any start does (#1312).
   */
  private async fromBranch(threadId: string, input: DelegateInput, given: Pick<DelegateContext, 'takenAt' | 'pinned'> = {}, to?: { readonly hostId: string; readonly projectId: string; readonly name: string }): Promise<LandedBranch | DelegationRefusal | undefined> {
    if (input.from_my_branch === undefined && input.test_run === undefined) return undefined
    // A host's thread may ask for a check, which queues there (#1312), but has no branch to start from.
    const moves = this.options.branchMoves
    if (!moves && !(this.options.checks && input.from_my_branch === undefined)) return delegationRefusal('INVALID_INPUT', 'This call has invalid or oversized arguments. Use the offered tool schema. Nothing was started.')
    if (input.thread !== undefined) return delegationRefusal('INVALID_INPUT', 'from_my_branch and test_run are only for a new thread. Leave them out to send another brief. Nothing was sent.')
    if (input.from_my_branch !== true || !moves) return undefined
    if (input.working_copy === 'shared') return delegationRefusal('INVALID_INPUT', 'A thread started from your branch gets a worktree of its own. Leave working_copy out. Nothing was started.')
    const source = this.branchSource(threadId), local = this.options.control.hostId()
    if (!source || !local || !this.admits(threadId)) return undefined
    if (this.retried(threadId, input.retry_key)) return undefined
    // A check's snapshot is taken now, when it is asked for, even when the check then waits its turn (#1312). A relayed
    // caller's machine took and pinned it as it asked, and said when, as its own computer writes the time (#1316 part 2).
    const moveId = randomUUID(), takenAt = given.takenAt ?? (this.options.clockTime ?? systemClockTime)(new Date(this.clock()))
    // Where it starts: this machine's copy of the caller's project, or a paired host's the start was placed on (#1316 part 2).
    const destination = to ?? { hostId: local, projectId: source.projectId, name: this.options.hereName?.() ?? 'This computer' }
    let moved: Awaited<ReturnType<DesktopBranchMoves['forStart']>>
    try {
      moved = await moves.forStart({ from: { hostId: source.hostId, threadId: source.threadId }, to: { hostId: destination.hostId, projectId: destination.projectId },
        here: local, moveId, snapshot: input.test_run === true, ...given.pinned ? { pinned: given.pinned } : {} })
    } catch { return delegationRefusal('PROVIDER_UNAVAILABLE', 'Sotto could not read this thread\'s branch just now. Nothing was started. Try again.') }
    if (moved.type === 'refused') return await this.refused(threadId, input, delegationRefusal('BRANCH_UNAVAILABLE', moved.message))
    const name = destination.name
    // Across machines the new worktree keeps the thread it came from and this desktop, the only one that may bring its changes back (#1030).
    const madeFrom = source.hostId !== destination.hostId ? { thread: source.threadId, host: source.hostId, by: local } : undefined
    return { moveId, projectId: destination.projectId, takenAt, ...destination.hostId !== local ? { hostId: destination.hostId } : {}, ...madeFrom ? { madeFrom } : {},
      receipt: { hostId: destination.hostId, name, branch: moved.branch, ...moved.snapshot ? { snapshot: moved.snapshot } : {},
        note: branchStartWords(name, moved.branch, moved.snapshot, { takenAt }) } }
  }
  /**
   * Where the calling thread's branch is read from: a thread on this machine, or one on another machine that asked through
   * the desktop relay (#1316 part 2), named by its own machine's host ID and thread ID, with this computer's copy of its project.
   */
  private branchSource(threadId: string): { readonly hostId: string; readonly threadId: string; readonly projectId: string } | undefined {
    const local = this.options.control.hostId(), thread = this.snapshot().threads.find(item => item.id === threadId)
    if (thread) return local ? { hostId: local, threadId: thread.id, projectId: thread.projectId } : undefined
    const relayed = this.options.relayedCallers?.caller(threadId), key = relayed ? parseHostEntityKey(relayed.id) : null
    return relayed && key ? { hostId: key.hostId, threadId: key.id, projectId: relayed.projectId } : undefined
  }
  /**
   * A caller's branch the desktop already landed in this host's copy of its project (#1316 part 2): the new thread starts
   * from it as from a branch this machine moved, and its result says so in this machine's name. A caller this host does
   * not hold as one on another machine is refused.
   */
  private landedHere(threadId: string, landed: RemoteLandedBranch): LandedBranch | DelegationRefusal {
    const caller = this.options.relayedCallers?.caller(threadId), local = this.options.control.hostId()
    // The desktop lets go of the branch when the start is refused.
    if (!caller || !local) return delegationRefusal('NOT_ADMITTED', NOT_ADMITTED)
    const name = this.options.hereName?.() ?? 'this machine'
    return { moveId: landed.moveId, projectId: caller.projectId, takenAt: landed.takenAt, madeFrom: landed.madeFrom, given: true,
      receipt: { hostId: local, name, branch: landed.branch, ...landed.snapshot ? { snapshot: landed.snapshot } : {},
        note: branchStartWords(name, landed.branch, landed.snapshot, landed.takenAt ? { takenAt: landed.takenAt } : {}) } }
  }
  /**
   * Records a delegation main refused under its rules, when a thread Sotto holds asked for it, and answers with the
   * refusal and that delegation's ID. Nothing is started, sent, reserved or charged, and no wake-up goes for it.
   */
  private async refused(threadId: string, input: DelegateInput, refusal: DelegationRefusal, away = false, relayed = false): Promise<DelegationRefusal> {
    if (this.closed || !RECORDED_REFUSALS.has(refusal.code)) return refusal
    const caller = this.snapshot().threads.find(thread => thread.id === threadId)
    if (!caller) return refusal
    let root: string | undefined
    try { root = this.rootOf(caller) } catch { root = undefined }
    const head = callerHead(caller), target = input.thread
    const record = refusedSchema.parse({ id: randomUUID(), delegatingThreadId: caller.id, action: target === undefined ? 'start' : 'send', work: input.work,
      ...(target !== undefined && this.links.get(target)?.delegatingThreadId === caller.id ? { delegatedThreadId: target } : {}),
      ...(target === undefined && input.provider ? { provider: input.provider } : {}),
      ...(refusal.code === 'MACHINE_UNAVAILABLE' && (input.machine !== undefined || input.os !== undefined)
        ? { asked: { ...(input.machine !== undefined ? { machine: input.machine } : {}), ...(input.os !== undefined ? { os: input.os } : {}) } } : {}),
      ...(away && refusal.code === 'MACHINE_UNAVAILABLE' ? { away: true } : {}), ...(relayed && refusal.code === 'MACHINE_UNAVAILABLE' ? { relayed: true } : {}),
      code: refusal.code, message: refusal.message.slice(0, REFUSAL_MESSAGE_MAX), ...(root ? { rootUserMessageId: root } : {}), ...(head ? { callerMessageId: head } : {}),
      createdAt: now() })
    this.refusalEntries.push(record)
    listed(this.refusedBy, record.delegatingThreadId).push(record)
    // The oldest go first, and each was the oldest of its own thread's too.
    if (this.refusalEntries.length > REFUSALS_MAX) for (const dropped of this.refusalEntries.splice(0, this.refusalEntries.length - REFUSALS_MAX)) {
      const own = this.refusedBy.get(dropped.delegatingThreadId)!
      own.shift()
      if (!own.length) this.refusedBy.delete(dropped.delegatingThreadId)
    }
    await this.persist()
    // The window draws its card. A thread a refused send named was sent nothing, so it has nothing new to show.
    this.touched({ delegatingThreadId: record.delegatingThreadId })
    return { ...refusal, delegation: record.id }
  }
  private refusedOf(callerId: string, delegationId: string): RefusedDelegation | undefined {
    return this.refusals.find(item => item.id === delegationId && item.delegatingThreadId === callerId)
  }
  /** A refused delegation as a call reads it: its rule and plain words, and no thread, reply or budget of its own. */
  private refusedResult(refused: RefusedDelegation) {
    const read: DelegationRead = { id: refused.id, ...(refused.delegatedThreadId ? { thread: refused.delegatedThreadId } : {}),
      ...(refused.provider ? { provider: refused.provider } : {}), work: refused.work, action: refused.action, outcome: 'refused', note: refused.message,
      createdAt: refused.createdAt, refusal: refused.code }
    return { status: 'ok' as const, delegation: read, limits: this.limits() }
  }
  private record(delegationId: string): DelegationRecord | undefined { return this.byId.get(delegationId) }
  /** Adds a newly admitted delegation to the record and to its threads' parts of it. */
  private add(record: DelegationRecord): void {
    this.entries.push(record)
    this.indexed(record)
  }
  /** A record's threads never change once it is admitted, so it is indexed once, under both. */
  private indexed(record: DelegationRecord): void {
    listed(this.byDelegating, record.delegatingThreadId).push(record)
    listed(this.byDelegated, record.delegatedThreadId).push(record)
    this.byBrief.set(record.messageId, record)
    if (record.retryKey) this.byRetryKey.set(retryIndex(record.delegatingThreadId, record.retryKey), record)
    if (!this.byId.has(record.id)) this.byId.set(record.id, record)
  }
  /**
   * Lets go of the incoming ref a branch copy landed for a start that will not use it, on whichever machine it landed: this
   * one, or a paired host this desktop is connected to (#1316 part 2). Best effort.
   */
  private async letGo(branch: { readonly moveId: string; readonly projectId: string; readonly hostId?: string | undefined } | undefined): Promise<void> {
    if (!branch) return
    const local = this.options.control.hostId(), moves = this.options.branchMoves
    if (branch.hostId !== undefined && local !== undefined && branch.hostId !== local) {
      await moves?.forget({ hostId: branch.hostId, projectId: branch.projectId, moveId: branch.moveId, here: local }).catch(() => undefined)
    } else await moves?.forgetHere({ projectId: branch.projectId, moveId: branch.moveId }).catch(() => undefined)
  }
  /** The delegation `callerId` already made under `retryKey`, if any. */
  private retried(callerId: string, retryKey: string | undefined): DelegationRecord | undefined {
    return retryKey ? this.byRetryKey.get(retryIndex(callerId, retryKey)) : undefined
  }
  private owned(callerId: string, delegationId: string): DelegationRecord {
    const record = this.record(delegationId)
    if (!record || record.delegatingThreadId !== callerId) refuse('UNKNOWN_DELEGATION', 'This thread has no delegation with that ID. Call read_delegation with no delegation to list them.')
    return record
  }
  /** A brief that has not reached an outcome nothing later can change. */
  private open(record: DelegationRecord): boolean {
    if (record.deliveryState === 'failed') return false
    if (record.deliveryState !== 'accepted') return record.outcome !== 'unknown'
    return !record.outcome || !WATCHER_FINAL_OUTCOMES.has(record.outcome)
  }
  /** Only restart uncertainty can be revised, and a dropped queued brief can never have an answering turn. */
  private restarted(record: DelegationRecord): boolean {
    return record.outcome === 'unknown' && record.unknownBecause === 'restarted' && record.deliveryState !== 'failed'
  }
  private outcomeOf(record: DelegationRecord): WatcherOutcome {
    if (record.deliveryState === 'failed') return FAILURE_OUTCOMES[record.failure ?? 'provider']
    if (record.outcome === 'unknown' || record.deliveryState === 'uncertain') return 'unknown'
    if (record.deliveryState !== 'accepted') return 'working'
    return record.outcome ?? 'working'
  }
  private reserved(path: string): boolean {
    const normalized = (value: string) => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value)
    return [join(this.options.directory, 'watcher', 'workspace'), join(this.options.directory, 'host-setup')].some(folder => normalized(path) === normalized(folder))
  }
  /** The thread that delegated to this one: the record's link first, then the thread's own record of it. */
  private parentOf(threadId: string, threads: ReadonlyMap<string, AgentThread> | readonly AgentThread[]): string | undefined {
    const linked = this.links.get(threadId)?.delegatingThreadId
    if (linked) return linked
    return threads instanceof Map ? threads.get(threadId)?.delegatedBy : (threads as readonly AgentThread[]).find(thread => thread.id === threadId)?.delegatedBy
  }
  /**
   * The calling thread, when it may delegate: an ordinary project thread this computer holds, on a provider that takes
   * Sotto's tools, outside Watcher's and host setup's folders, and not started by a delegated thread (decision 2).
   */
  private caller(threadId: string, snapshot: AgentHostSnapshot): DelegationCaller {
    const thread = snapshot.threads.find(item => item.id === threadId)
    const relayed = thread ? undefined : this.options.relayedCallers?.caller(threadId)
    if (relayed) {
      if (relayed.levels >= DELEGATION_LEVELS_MAX) refuse('LEVEL_LIMIT', LEVEL_LIMIT)
      return relayed
    }
    if (!thread || (thread.kind ?? 'project') !== 'project' || !threadTakesSottoTools(thread)
      || snapshot.projects.some(project => project.id === thread.projectId && this.reserved(project.path))) refuse('NOT_ADMITTED', NOT_ADMITTED)
    if (this.levelOf(thread.id, snapshot.threads) >= DELEGATION_LEVELS_MAX) refuse('LEVEL_LIMIT', LEVEL_LIMIT)
    return thread
  }
  /**
   * How many threads delegated above this one: through the record's links, and, where the chain reaches a thread on another
   * machine that delegated here through the relay (#1316), however many that machine said were above it.
   */
  private levelOf(threadId: string, threads: readonly AgentThread[]): number {
    let level = 0
    for (let at: string | undefined = this.parentOf(threadId, threads); at !== undefined && level <= DELEGATION_LEVELS_MAX; at = this.parentOf(at, threads)) {
      level++
      const relayed = this.options.relayedCallers?.caller(at)
      if (relayed) { level += relayed.levels; break }
    }
    return level
  }
  /**
   * The user's latest message to the calling thread, which roots its turn's budget (decision 3). A wake-up's turn keeps
   * the root of the turn before it and renews nothing.
   */
  private rootOf(caller: DelegationCaller): string {
    // A thread on another machine roots its turn there, and its machine says which message that is (#1316).
    if ('rootUserMessageId' in caller) return caller.rootUserMessageId
    const wakeUps = new Set(caller.wakeUpMessageIds ?? [])
    const head = callerHead(caller)
    if (head && !wakeUps.has(head) && caller.messages.find(message => message.id === head)?.wakeUp !== true) {
      this.roots.set(caller.id, head); return head
    }
    const kept = this.roots.get(caller.id)
    if (kept) return kept
    const found = caller.messages.findLast(message => message.role === 'user' && message.wakeUp !== true && !wakeUps.has(message.id))?.id
    if (found) { this.roots.set(caller.id, found); return found }
    refuse('NO_USER_MESSAGE', 'Delegation answers the user\'s own message to this thread, and Sotto cannot find one. Nothing was started.')
  }
  private prompts(callerId: string, root: string, threadId: string): number {
    return this.records.filter(record => record.delegatingThreadId === callerId && record.rootUserMessageId === root && record.delegatedThreadId === threadId && record.charged).length
  }
  private limits(record?: DelegationRecord) {
    return { ...(record ? { prompts: this.prompts(record.delegatingThreadId, record.rootUserMessageId, record.delegatedThreadId) } : {}), promptLimit: DELEGATION_PROMPTS_PER_THREAD,
      ...this.options.swarms ? { ceiling: this.options.swarms.admission.ceiling(THIS_COMPUTER), waiting: this.options.swarms.admission.waiting(THIS_COMPUTER) } : {} }
  }
  /**
   * The permission a delegated thread may have: no wider than the narrower of the delegating thread's own and the user's
   * new-thread default, compared as Watcher compares (decision 4). A provider profile that allows more than nothing
   * cannot be compared, so it is refused rather than guessed.
   */
  private permission(model: AgentModel, caller: DelegationCaller, models: readonly AgentModel[], explicit?: AgentRuntimeMode, action: 'start' | 'send' = 'start'): { runtimeMode?: AgentRuntimeMode; providerMode?: string } {
    const nothing = action === 'send' ? 'Nothing was sent.' : 'Nothing was started.'
    const ceiling = this.ceiling(model, caller, models)
    if (ceiling.providerMode !== undefined) {
      const mode = model.providerModes?.find(item => item.id === ceiling.providerMode)
      if (mode?.allows !== 'nothing' || explicit) refuse('PERMISSION_NOT_COMPARABLE', `This provider's permission profile cannot be compared safely. Choose a provider with an asking mode. ${nothing}`)
      return { providerMode: ceiling.providerMode }
    }
    if (!ceiling.runtimeMode) refuse('PERMISSION_NOT_COMPARABLE', `This model has no permission mode Sotto can compare. Choose another model. ${nothing}`)
    const mode = explicit ?? ceiling.runtimeMode
    if (!model.runtimeModes?.includes(mode)) refuse('PERMISSION_NOT_COMPARABLE', `This model does not offer that permission mode. ${nothing}`)
    // A model offering no mode at or under the ceiling fits upward in `resolveNewThreadPermission`; never widen past the ceiling.
    const noAllowedMode = runtimeModeExceeds(ceiling.runtimeMode, ceiling.limit)
    if (noAllowedMode || runtimeModeExceeds(mode, ceiling.runtimeMode)) {
      const held = this.newThreadDefault().held
      const detail = noAllowedMode ? ' This model offers no mode at or under that limit.' : ''
      const nextStep = noAllowedMode
        ? action === 'send' ? 'Start a new thread on another model, or widen the permission limit first.' : 'Choose another model, or widen the permission limit first.'
        : action === 'send' ? 'Start a new thread within the current permission limit, or widen the limit first.' : `Try ${ceiling.runtimeMode} instead, or widen the permission limit first.`
      refuse('PERMISSION_TOO_WIDE', `A delegated thread cannot have more permission than this thread has, or than the user's new-thread default.${held ? ` ${HOST_CEILING_HOLD_WORDS[held]}` : ''}${detail} ${nothing} ${nextStep}`)
    }
    return { runtimeMode: mode }
  }
  /** The user's new-thread default as this machine may use it: the coordinator's own, or what a host was told (#1310). */
  private newThreadDefault(): { readonly mode: AgentRuntimeMode; readonly held?: HostCeilingHold } {
    return this.options.newThreadCeiling?.() ?? { mode: this.options.control.configuration().newThreadRuntimeMode ?? 'approval-required' }
  }
  /** The widest a delegated thread may start on: the narrower of the calling thread's own and the new-thread default. */
  private ceiling(model: AgentModel, caller: DelegationCaller, models: readonly AgentModel[]) {
    const index = (mode: AgentRuntimeMode) => RUNTIME_MODE_ORDER.indexOf(mode)
    let own: AgentRuntimeMode = caller.runtimeMode ?? 'approval-required'
    if (!('rootUserMessageId' in caller) && caller.providerMode) {
      const mode = resolveModel(models, caller.modelId)?.providerModes?.find(item => item.id === caller.providerMode)
      if (mode?.allows !== 'nothing') refuse('PERMISSION_NOT_COMPARABLE', 'This thread\'s own permission profile cannot be compared with Sotto\'s modes, so Sotto cannot tell how much a thread it starts may have. Nothing was started.')
      own = 'approval-required'
    }
    const configured = this.newThreadDefault().mode
    const limit = index(own) < index(configured) ? own : configured
    return { ...resolveNewThreadPermission(model, limit), limit }
  }
  /**
   * A role's permission held to the ceiling: what it starts on, and, when that was narrower than the role wanted, which
   * limit held it: the calling thread's own permission when it is the narrower, the new-thread default otherwise.
   */
  private heldToCeiling(wanted: AgentRuntimeMode, model: AgentModel, caller: DelegationCaller, models: readonly AgentModel[]): { mode: AgentRuntimeMode; held?: HeldPermission } | undefined {
    const ceiling = this.ceiling(model, caller, models)
    if (ceiling.providerMode !== undefined || !ceiling.runtimeMode || runtimeModeExceeds(ceiling.runtimeMode, ceiling.limit)) return undefined
    const mode = capRuntimeMode(wanted, ceiling.runtimeMode)
    if (mode === wanted) return { mode }
    const index = (value: AgentRuntimeMode) => RUNTIME_MODE_ORDER.indexOf(value)
    const own = !('rootUserMessageId' in caller) && caller.providerMode ? 'approval-required' : caller.runtimeMode ?? 'approval-required'
    const { mode: configured, held: hostHeld } = this.newThreadDefault()
    const thread = index(own) < index(configured)
    // A limit the model does not offer starts on the nearest mode it does, and the receipt says that is why. A host that held
    // the default to Ask for approval says why it did (#1310).
    return { mode, held: { wanted, startedOn: mode, by: thread ? 'delegating-thread' : hostHeld ?? 'new-thread-default', ...(ceiling.nearestFit ? { unoffered: thread ? own : configured } : {}) } }
  }
  /**
   * Whether the turn running in a delegated thread is the user's own: its newest message is neither a brief nor one of
   * Sotto's wake-ups, such as the resume note a restart sends. A turn Sotto started holds a brief only until it ends.
   */
  private humanTurnRunning(thread: AgentThread): boolean {
    if (!isThreadTurnRunning(thread)) return false
    const head = nativeHead(thread)
    return !head || !isWakeUpOf(thread, head) && !this.records.some(record => record.delegatedThreadId === thread.id && record.messageId === head)
  }
  private pausedThread(thread: AgentThread): boolean {
    return this.humanTurnRunning(thread) || this.userHolds(thread)
  }
  /**
   * The adapter asking as it sends. Grok Build asks after reserving its prompt, which reads as a running turn with no turn
   * of the provider's behind it, so that alone is this brief's own. A turn the provider reports is still someone else's.
   */
  private pausedAsSent(thread: AgentThread): boolean {
    return this.userHolds(thread) || thread.lastTurn?.status === 'running' && this.humanTurnRunning(thread)
  }
  private userHolds(thread: AgentThread): boolean {
    return this.paused.has(thread.id) || this.options.control.hasUserDraft(thread.id)
  }
  /** Ready models, at most `MODELS_LISTED` of each provider, or of the one named: a provider such as Muse can offer hundreds. */
  private ready(snapshot: AgentHostSnapshot, provider?: string): AgentModel[] {
    const listed = new Map<string, number>()
    return snapshot.models.filter(model => {
      if (!model.ready || !model.providerId || provider !== undefined && model.providerId !== provider) return false
      const count = listed.get(model.providerId) ?? 0
      listed.set(model.providerId, count + 1)
      return count < MODELS_LISTED
    })
  }
  /** This machine's name for a caller on another machine, where a host gives one; undefined for a thread of its own. */
  private namedHere(callerId: string): string | undefined {
    return this.options.hereName && this.options.relayedCallers?.caller(callerId) ? this.options.hereName() : undefined
  }
  private readyModels(snapshot: AgentHostSnapshot, provider?: string, where = 'this computer'): string {
    const ready = this.ready(snapshot, provider)
    return ready.length ? `Ready models${provider ? ` for ${provider}` : ''}: ${ready.map(model => `${model.providerId} ${model.id}`).join('; ')}.` : `No ${provider ? `${provider} ` : ''}model is ready on ${where}.`
  }

  /** Admission, in one transaction: who calls, under which root, within which ceiling and limits. Records the brief. */
  private async admit(threadId: string, input: DelegateInput, check = false, askedDigest?: string, byUser = false) {
    if (this.closed) refuse('STOPPING', 'Sotto is stopping. Nothing was started.')
    const snapshot = this.snapshot(), caller = this.caller(threadId, snapshot)
    const inputDigest = askedDigest ?? digest(input)
    if (input.retry_key) {
      const slot = retryIndex(caller.id, input.retry_key)
      if (this.swarmByRetry.has(slot) || this.admittingByRetry.get(slot)?.kind === 'swarm') refuse('RETRY_KEY_CONFLICT', 'This retry key belongs to another swarm. Nothing was started.')
      const retry = this.retried(caller.id, input.retry_key)
      if (retry) {
        if (retry.inputDigest !== inputDigest) refuse('RETRY_KEY_CONFLICT', 'This retry key belongs to another delegation. Nothing was started.')
        return { record: retry, retry: true }
      }
    }
    const root = this.rootOf(caller), time = now()
    const head = callerHead(caller)
    const base = { id: randomUUID(), delegatingThreadId: caller.id, work: input.work, rootUserMessageId: root, ...(head ? { callerMessageId: head } : {}),
      ...(input.retry_key ? { retryKey: input.retry_key } : {}),
      inputDigest, draftId: randomUUID(), messageId: randomUUID(), deliveryState: 'queued' as const, charged: true, createdAt: time, updatedAt: time }
    if (input.thread !== undefined) {
      const link = this.links.get(input.thread)
      if (!link || link.delegatingThreadId !== caller.id) refuse('UNKNOWN_THREAD', 'This thread can send a brief only to a thread it delegated to. Leave thread out to start a new one. Nothing was sent.')
      const thread = snapshot.threads.find(item => item.id === input.thread)
      if (!thread || isThreadClosed(thread)) refuse('UNKNOWN_THREAD', 'That delegated thread is gone or archived. Nothing was sent.')
      this.checkSendForRole(caller, thread, input.work, snapshot)
      if (!isThreadProviderConnected(snapshot, thread) || thread.clientConnected === false) refuse('PROVIDER_UNAVAILABLE', 'That delegated thread\'s provider is disconnected. Nothing was sent.')
      if (thread.requests.length) refuse('PENDING_USER_REQUEST', 'That delegated thread is waiting for the user\'s answer, which only the user gives on its own card. Nothing was sent.')
      // A held queue says why first: the user's send there pauses delegated sends too, but only their resuming it ends that.
      const held = this.queueHeld(thread.id, true)
      if (held) refuse('QUEUE_HELD', QUEUE_HELD[held]!)
      if (this.pausedThread(thread)) refuse('PAUSED', 'The user is working in that delegated thread, so delegated sends to it are paused until their turn ends. Nothing was sent.')
      if (userHead(thread) !== link.seenHead) refuse('TARGET_CHANGED', 'The user has sent their own message in that delegated thread since this thread last looked. Call read_delegation on its newest delegation first. Nothing was sent.')
      const model = resolveModel(snapshot.models, thread.modelId)
      if (!model) refuse('PROVIDER_UNAVAILABLE', 'That delegated thread\'s model is unavailable. Nothing was sent.')
      // A brief to a worker is held as a start is, as the limits stand now (ADR-0191): a model cannot be reused around them.
      const underLimits = this.dynamicLimits(caller, snapshot)
      if (underLimits) {
        if (model.providerId && !allowedProviders(underLimits.settings, underLimits.thread.providerId).has(model.providerId)) refuse('PROVIDER_NOT_ALLOWED', `${PROVIDER_LABELS[model.providerId]} is off the list Dynamic threads may use. Tell the user they can tick it in Settings, under Threads. Nothing was sent.`)
        if (thread.reasoningEffort && heldEffort(thread.reasoningEffort, withoutUltracode(model.reasoningEfforts ?? []), underLimits.settings.highestEffort) !== thread.reasoningEffort) refuse('INVALID_INPUT', `That thread works at ${thread.reasoningEffort}, above the most the user's Settings allow now. Start a new worker instead. Nothing was sent.`)
        if (underLimits.overseeing) this.checkWorkersAtOnce(caller, underLimits.settings, thread.id)
      }
      const current = this.permission(model, caller, snapshot.models, thread.providerMode ? undefined : thread.runtimeMode ?? 'approval-required', 'send')
      if (thread.providerMode && current.providerMode !== thread.providerMode) refuse('PERMISSION_NOT_COMPARABLE', 'That delegated thread\'s permission cannot be compared safely. Nothing was sent.')
      if (this.prompts(caller.id, root, thread.id) >= DELEGATION_PROMPTS_PER_THREAD) refuse('PROMPT_LIMIT', `That thread has had ${DELEGATION_PROMPTS_PER_THREAD} briefs in this turn of this thread. Retries, reads and wake-ups do not renew the limit; the user's next message does. Nothing was sent.`)
      const record: DelegationRecord = recordSchema.parse({ ...base, delegatedThreadId: thread.id, action: 'send', expectedLastUserMessageId: link.seenHead })
      this.add(record)
      await this.saveAdmission(record)
      this.touched(record)
      return { record, retry: false }
    }
    // A caller on another machine is told this machine's name where a thread here reads "this computer" (Zach, October 28).
    const where = this.namedHere(caller.id) ?? 'this computer'
    // With worker roles on, a new thread names its kind of work and the user's Settings fill in the rest (#1041): read
    // here, once per call. A provider and model named together override the role's; one without the other is refused.
    const named = input.provider !== undefined && input.model !== undefined
    const limits = this.dynamicLimits(caller, snapshot)
    let byRole: RoleStart | undefined
    // An overseer names what it chooses, as a start did before roles (ADR-0191 decision 5): nothing is filled in for it.
    if (this.options.roles && !limits?.overseeing && (named || input.provider === undefined && input.model === undefined)) {
      byRole = startFromRole(input.work, this.options.roles(), snapshot.models, { ...(named ? { modelId: input.model } : {}), reasoningEffort: input.effort, speed: input.speed, runtimeMode: input.permission })
      if (!byRole.modelId) refuse('PROVIDER_UNAVAILABLE', 'No ready model can do that kind of work. Connect a provider in Settings, under Providers. Nothing was started.')
    } else if (!named) refuse('INVALID_INPUT', `Name the provider and model for a new thread. ${this.readyModels(snapshot, input.provider, where)} Nothing was started.`)
    const model = resolveModel(snapshot.models, byRole?.modelId ?? input.model!)
    if (!model?.ready || named && model.providerId !== input.provider) refuse('PROVIDER_UNAVAILABLE', `That model is not ready on ${where}. ${this.readyModels(snapshot, input.provider, where)} Nothing was started.`)
    // The firm list (ADR-0191 decision 7), whichever way the model was chosen: its provider is who the work goes to.
    if (limits && model.providerId && !allowedProviders(limits.settings, limits.thread.providerId).has(model.providerId)) refuse('PROVIDER_NOT_ALLOWED', `${PROVIDER_LABELS[model.providerId]} is off the list Dynamic threads may use. Tell the user they can tick it in Settings, under Threads. Nothing was started.`)
    if (limits?.overseeing) this.checkWorkersAtOnce(caller, limits.settings, undefined, input.replaces)
    if (input.speed && fitSpeed(input.speed, model) !== input.speed) refuse('INVALID_INPUT', 'Choose a speed this model offers. Nothing was started.')
    // Ultracode is the user's own choice in a thread, never a delegating agent's (ADR-0148).
    const efforts = withoutUltracode(model.reasoningEfforts ?? [])
    const roleEffort = byRole && input.effort === undefined && byRole.reasoningEffort && efforts.includes(byRole.reasoningEffort) ? byRole.reasoningEffort : undefined
    const asked = input.effort ?? roleEffort
    if (asked !== undefined && !efforts.includes(asked) || asked === undefined && efforts.length > 0 && !byRole) refuse('INVALID_INPUT', `Name the effort for this model, one of: ${efforts.join(', ') || 'none, so leave it out'}. Nothing was started.`)
    // Highest effort holds rather than refuses, as a ceiling holds a permission (ADR-0191 decision 8), and the result says so.
    const effort = limits ? heldEffort(asked, efforts, limits.settings.highestEffort) : asked
    if (asked !== undefined && effort === undefined) refuse('INVALID_INPUT', `This model offers no effort at or under ${limits!.settings.highestEffort}, the most the user's Settings allow. Choose another model. Nothing was started.`)
    if (effort === undefined ? efforts.length > 0 && !byRole : !efforts.includes(effort)) refuse('INVALID_INPUT', `Name the effort for this model, one of: ${efforts.join(', ') || 'none, so leave it out'}. Nothing was started.`)
    if (!byRole && !model.providerModes?.length && input.permission === undefined) refuse('INVALID_INPUT', `Name the permission for a new thread, one of: ${(model.runtimeModes ?? []).join(', ') || 'none'}. It may be no wider than this thread's own or the user's new-thread default. Nothing was started.`)
    const project = snapshot.projects.find(item => item.id === caller.projectId)
    if (!project || this.reserved(project.path)) refuse('NOT_ADMITTED', NOT_ADMITTED)
    // A permission the call named keeps its refusal. One the role gave is held to the ceiling instead.
    const fromRole = byRole?.runtimeMode && input.permission === undefined ? this.heldToCeiling(byRole.runtimeMode, model, caller, snapshot.models) : undefined
    const permission = this.permission(model, caller, snapshot.models, input.permission ?? fromRole?.mode)
    const delegatedThreadId = randomUUID()
    const by = fromRole?.held?.by
    const hostHeld = by === 'not-told' || by === 'no-answer-grant' || by === 'answers-revoked' ? by : undefined
    const record: DelegationRecord = recordSchema.parse({ ...base, delegatedThreadId, action: 'start', expectedLastUserMessageId: null, ...(hostHeld ? { held: hostHeld } : {}),
      ...limits?.overseeing ? { chosen: { model: model.id, ...effort ? { effort } : {}, ...input.speed ? { speed: input.speed } : {} } } : {},
      ...limits?.overseeing && input.why ? { why: input.why } : {}, ...limits?.overseeing && input.replaces ? { replaces: input.replaces } : {},
      ...limits?.overseeing && byUser ? { byUser: true } : {},
      ...effort !== asked ? { effortHeld: `Its effort, ${asked}, was held to ${effort}, the most the user's Settings allow for a Dynamic thread's workers.` } : {},
      ...(check ? { check: true } : {}) })
    this.add(record)
    if (record.why) this.startedThisRun.add(record.id)
    this.creating.add(record.id)
    this.links.set(delegatedThreadId, { threadId: delegatedThreadId, delegatingThreadId: caller.id, createdAt: time, seenHead: null })
    await this.saveAdmission(record)
    this.touched(record)
    // Its record counts an overseer's piece once it is admitted, and the piece it took over as moved.
    if (record.chosen && this.options.record) {
      this.options.record.started({ thread: delegatedThreadId, provider: model.providerId!, model: model.id, name: model.name })
      // Only a piece of its own, as letting go of the old worker is.
      const replaced = record.replaces ? this.record(record.replaces) : undefined
      if (replaced?.delegatingThreadId === caller.id) this.options.record.moved(replaced.delegatedThreadId, model.id)
    }
    const start: DelegatedStart = { projectId: project.id, title: input.title ?? DELEGATION_WORK_TITLES[input.work], titleSource: input.title ? 'user' : 'default',
      // A role's own choice may name a long-context variant the catalog lists under its base, so its ID is kept.
      modelId: byRole && !named ? byRole.modelId! : model.id, speed: byRole ? byRole.speed : input.speed ?? null, ...(effort ? { reasoningEffort: effort } : {}), ...permission, workingCopy: input.working_copy ?? 'shared',
      ...(this.options.bringBack === true && input.working_copy === 'independent' && callerBranch(caller) ? { baseBranch: callerBranch(caller)! } : {}) }
    const role: RoleReceipt | undefined = byRole ? { work: input.work, named: [...byRole.named], speed: byRole.speed, note: roleStartNote(byRole, snapshot.models, fromRole?.held) } : undefined
    return { record, retry: false, start, ...(role ? { role } : {}) }
  }
  /**
   * Saves an admitted brief before anything is sent, so a retry after a restart finds it. A save that fails takes the
   * brief back and refuses the call: nothing was started or sent.
   */
  private async saveAdmission(record: DelegationRecord): Promise<void> {
    this.trim()
    try { await this.save() }
    catch {
      this.records = this.records.filter(item => item.id !== record.id)
      this.briefsRevision++
      this.creating.delete(record.id)
      if (record.action === 'start') this.links.delete(record.delegatedThreadId)
      refuse('PROVIDER_UNAVAILABLE', 'Sotto could not save this delegation, so nothing was started or sent. Try again.')
    }
  }

  /** Creates the delegated thread when this is a start, links it, then sends the brief now or once the thread is free. */
  private async execute(record: DelegationRecord, brief: string, start?: DelegatedStart): Promise<void> {
    if (record.action === 'start' && start) {
      try {
        const created = await this.options.control.commandFromDelegation({ type: 'create-thread', threadId: record.delegatedThreadId, projectId: start.projectId,
          title: start.title, titleSource: start.titleSource, modelId: start.modelId, ...(start.speed ? { speed: start.speed } : {}), workingCopy: start.workingCopy,
          // A start from the delegating thread's branch cuts its worktree from the moved branch; any other new worktree from that branch (#1030).
          ...start.startFromMove ? { startFromMove: start.startFromMove, ...start.madeFrom ? { madeFrom: start.madeFrom } : {} } : start.baseBranch ? { baseBranch: start.baseBranch } : {},
          ...start.check ? { check: true as const } : {},
          ...(start.reasoningEffort ? { reasoningEffort: start.reasoningEffort } : {}),
          ...(start.runtimeMode ? { runtimeMode: start.runtimeMode } : {}), ...(start.providerMode ? { providerMode: start.providerMode } : {}) },
        () => { this.guardLive(record.id); this.guardCeiling(record, start) })
        if (created.error || !created.host.threads.some(thread => thread.id === record.delegatedThreadId)) { this.fail(record.id, 'provider', true); await this.persist(); return }
        // Linked on the thread's own record before its first send, so its first launch already knows its level.
        await this.options.host.setDelegatedBy(record.delegatedThreadId, record.delegatingThreadId)
        const swarm = this.swarmByLead.get(record.delegatedThreadId) ?? (record.retryKey ? this.swarmByLeadKey.get(record.retryKey) : undefined)
        if (swarm) {
          swarm.leadThreadId = record.delegatedThreadId; swarm.leadDelegationId = record.id
          this.roots.set(record.delegatedThreadId, swarm.rootUserMessageId)
          this.indexSwarm(swarm)
        }
        const plan = swarm ? this.swarmPlans.get(swarm.id) : undefined
        if (swarm && plan) void this.fillSwarm(swarm, plan).catch(() => undefined)
      } catch { this.fail(record.id, 'provider', true); await this.persist(); return }
      finally { this.creating.delete(record.id) }
    }
    // A Stop while the thread was created or linked ended the brief: it is not held for a send that will never come.
    if (this.record(record.id)?.deliveryState !== 'queued') return
    this.queuedBriefs.set(record.id, brief)
    const snapshot = this.snapshot(), thread = snapshot.threads.find(item => item.id === record.delegatedThreadId)
    if (thread && this.free(thread, snapshot)) await this.dispatch(record.id)
    else {
      // Queued work restores a settled thread now, not once it goes; its send restores it then if this could not.
      if (thread) await this.options.control.reopenSettledForWork?.(thread.id).catch(() => undefined)
      this.options.control.refreshDelegationObservation()
    }
  }
  /** Reserve capacity before creation. Brief text stays in memory, following the existing queued-check policy. */
  private queueWorker(record: DelegationRecord, brief: string, start: DelegatedStart, branch: LandedBranch | undefined): boolean {
    if (this.closed) return false
    const admission = this.options.swarms?.admission
    if (!admission) return false
    const state = admission.join(record.id, THIS_COMPUTER, () => { void this.runWorker(record.id).catch(() => undefined) }, record.delegatedThreadId)
    if (state !== 'queued') return false
    this.waitingWorkers.set(record.id, { brief, start, branch })
    return true
  }
  private async runWorker(delegationId: string): Promise<void> {
    const waiting = this.waitingWorkers.get(delegationId)
    if (!waiting) return
    this.waitingWorkers.delete(delegationId)
    const record = this.byId.get(delegationId)
    if (!record || this.closed || record.deliveryState !== 'queued') {
      this.options.swarms?.admission.leave(delegationId)
      await this.letGo(waiting.branch)
      return
    }
    this.syncSwarmMember(delegationId)
    try { await this.execute(record, waiting.brief, waiting.start) }
    finally {
      if (!this.open(record) || this.closed) this.options.swarms?.admission.leave(delegationId)
      if (!this.snapshot().threads.some(thread => thread.id === record.delegatedThreadId)) await this.letGo(waiting.branch)
      this.touched(record)
    }
  }
  /**
   * Puts a new check in this machine's queue (#1312), in the order asked, whoever asked. Answers whether it waits: then its
   * thread is made, and its brief sent, once the check ahead of it has finished, and until then its outcome is `working`.
   * Without a queue, as with Work across machines off, nothing waits.
   */
  private queueCheck(record: DelegationRecord, brief: string, start: DelegatedStart, branch: LandedBranch | undefined, ticket: string): boolean {
    this.checkTickets.set(record.id, ticket); this.ticketRecords.set(ticket, record.id)
    // Its thread, by the ID admission gave it, and the provider it starts on, for the machine's panel and its row in Agents.
    const provider = resolveModel(this.snapshot().models, start.modelId)?.providerId
    this.options.checks!.describe(ticket, { thread: record.delegatedThreadId, ...provider ? { provider } : {} })
    if (this.options.checks!.running(ticket)) return false
    this.waitingChecks.set(record.id, { brief, start, branch })
    return true
  }
  /**
   * A check's turn came. One still being asked for, its snapshot not yet taken, finds itself first in the queue once it is
   * admitted and starts then.
   */
  private checkTurn(ticket: string): void {
    const delegationId = this.ticketRecords.get(ticket)
    if (delegationId !== undefined && this.waitingChecks.has(delegationId)) void this.runCheck(delegationId).catch(() => undefined)
  }
  /** Takes a check out of its machine's queue, so the next one ahead takes its turn. */
  private leaveQueue(delegationId: string): void {
    const ticket = this.checkTickets.get(delegationId)
    if (ticket === undefined) return
    this.checkTickets.delete(delegationId); this.ticketRecords.delete(ticket)
    this.options.checks?.leave(ticket)
  }
  /** A waiting check whose turn came: its thread is made and sent its brief, as a start that never waited is. */
  private async runCheck(delegationId: string): Promise<void> {
    const waiting = this.waitingChecks.get(delegationId)
    if (!waiting) return
    this.waitingChecks.delete(delegationId)
    const record = this.record(delegationId)
    if (!record || this.closed || record.deliveryState !== 'queued') {
      this.creating.delete(delegationId); this.leaveQueue(delegationId)
      await this.letGo(waiting.branch)
      return
    }
    let queuedWorker = false
    try {
      queuedWorker = this.queueWorker(record, waiting.brief, waiting.start, waiting.branch)
      if (!queuedWorker) await this.execute(record, waiting.brief, waiting.start)
    } finally {
      if (!queuedWorker) {
        if (!this.open(record) || this.closed) this.options.swarms?.admission.leave(delegationId)
        if (!this.snapshot().threads.some(thread => thread.id === record.delegatedThreadId)) await this.letGo(waiting.branch)
      }
      this.touched(record)
    }
  }
  /**
   * A check leaves its machine's queue once it no longer holds its place: it ended, failed, was stopped or never started.
   * One still waiting is let go with the branch it would have started from, and the next check ahead takes its turn.
   */
  private releaseCheck(record: DelegationRecord): void {
    if (!this.checkTickets.has(record.id) || this.holdsCheck(record)) return
    const waiting = this.waitingChecks.get(record.id)
    if (waiting) { this.waitingChecks.delete(record.id); this.creating.delete(record.id); void this.letGo(waiting.branch) }
    this.leaveQueue(record.id)
  }
  /**
   * Whether a check still holds its machine's place: waiting, working, in background work not yet seen to end, or sent
   * with its delivery unconfirmed. An unconfirmed brief reads `unknown` but may yet have reached its thread, so it holds
   * its place until it is seen to arrive or is proved never started, as it holds its start's slot.
   */
  private holdsCheck(record: DelegationRecord): boolean {
    if (!this.open(record)) return false
    if (record.deliveryState === 'dispatching' || record.deliveryState === 'uncertain') return true
    const outcome = this.outcomeOf(record)
    return outcome === 'working' || CHECK_HOLDS_THROUGH_BACKGROUND && outcome === 'background' && record.releasedAt === undefined
  }
  /** Where a start from a branch begins, as its result says: a check still waiting its turn "Starts" there. */
  private startedFrom(delegationId: string, branch: LandedBranch): BranchStartReceipt {
    if (!this.waitingChecks.has(delegationId)) return branch.receipt
    const { receipt } = branch
    return { ...receipt, note: branchStartWords(receipt.name, receipt.branch, receipt.snapshot, { ...branch.takenAt ? { takenAt: branch.takenAt } : {}, waiting: true }) }
  }
  /** Whether a delegated thread can take a brief now: idle, connected, asking nothing and holding nothing of the user's. */
  private free(thread: AgentThread, snapshot: AgentHostSnapshot): boolean {
    // A check's thread takes its brief once its working copy is ready, packages installed first included (#1312), so the
    // call that started it does not wait for the install.
    return !isThreadTurnRunning(thread) && !thread.requests.length && !this.sending.has(thread.id) && thread.clientConnected !== false
      && !(thread.worktree?.check !== undefined && thread.worktree.status === 'pending')
      && isThreadProviderConnected(snapshot, thread) && !this.options.control.hasPendingThreadWork(thread.id)
  }
  /**
   * Why the delegated thread's own queue holds its next prompt until the user acts there, when it does: a paused or failed
   * follow-up, or, at admission, a send whose result is unknown. A brief waiting for it would wait without end.
   */
  private queueHeld(threadId: string, admitting = false): string | undefined {
    const reason = this.options.control.pendingThreadWorkReason?.(threadId)
    return reason === 'paused-followups' || reason === 'failed-followups' || admitting && reason === 'uncertain-send' ? reason : undefined
  }
  private guardLive(delegationId: string): void {
    if (this.closed) throw new Error('Sotto is stopping. Nothing was sent.')
    if (this.fenced.has(delegationId)) { this.dispatchRefusals.set(delegationId, 'stopped'); throw new Error('This delegation was stopped. Nothing was sent.') }
    if (this.record(delegationId)?.deliveryState === 'failed') throw new Error('This delegation was stopped. Nothing was sent.')
  }
  /** Asked again as the thread is created: a start that waited its turn is held to the list and the effort as they are now (ADR-0191). */
  private guardDynamicLimits(record: DelegationRecord, start: DelegatedStart, snapshot: AgentHostSnapshot): void {
    const caller = snapshot.threads.find(thread => thread.id === record.delegatingThreadId)
    const limits = caller && this.dynamicLimits(caller, snapshot)
    if (!limits) return
    const model = resolveModel(snapshot.models, start.modelId)
    if (model?.providerId && !allowedProviders(limits.settings, limits.thread.providerId).has(model.providerId)) throw new Error(`${PROVIDER_LABELS[model.providerId]} is off the list Dynamic threads may use. Nothing was started.`)
    if (start.reasoningEffort !== undefined && heldEffort(start.reasoningEffort, withoutUltracode(model?.reasoningEfforts ?? []), limits.settings.highestEffort) !== start.reasoningEffort) throw new Error('The most effort the user\'s Settings allow has changed. Nothing was started.')
  }
  /**
   * Asked again as the delegated thread is created: the permission it starts with is still within the ceiling as it is
   * now, so a narrower new-thread default, or a narrower delegating thread, set since admission is kept to (decision 4).
   */
  private guardCeiling(record: DelegationRecord, start: DelegatedStart): void {
    const snapshot = this.snapshot()
    this.guardDynamicLimits(record, start, snapshot)
    // A thread on another machine that asked through the relay (#1316) is held to its permission as its machine last said it.
    const relayed = this.options.relayedCallers?.caller(record.delegatingThreadId)
    const caller = snapshot.threads.find(thread => thread.id === record.delegatingThreadId) ?? relayed, model = resolveModel(snapshot.models, start.modelId)
    if (!caller || !model) throw new Error('The thread that delegated, or the chosen model, is gone. Nothing was started.')
    const current = this.permission(model, caller, snapshot.models, start.runtimeMode)
    if (start.providerMode !== undefined && current.providerMode !== start.providerMode) throw new Error('The permission changed. Nothing was started.')
  }
  /**
   * Asked as the brief dispatches: the delegation still stands, the user is not working in the thread, and its newest user
   * message is the one the delegating thread saw when it asked, so a brief never lands on top of a newer instruction.
   */
  private guardSend(delegationId: string, paused: (thread: AgentThread) => boolean = thread => this.pausedThread(thread)): void {
    this.guardLive(delegationId)
    const record = this.record(delegationId)!
    const thread = this.snapshot().threads.find(item => item.id === record.delegatedThreadId)
    if (!thread) { this.dispatchRefusals.set(delegationId, 'provider'); throw new Error('The delegated thread is gone. Nothing was sent.') }
    if (paused(thread)) { this.dispatchRefusals.set(delegationId, 'paused'); throw new Error('The user is working in this thread. Nothing was sent.') }
    if (userHead(thread) !== record.expectedLastUserMessageId) { this.dispatchRefusals.set(delegationId, 'target-changed'); throw new Error('This thread received another instruction. Nothing was sent.') }
  }
  /** Sends a waiting brief, known while it is on its way so that a cancel can wait for where it landed. */
  private async dispatch(delegationId: string): Promise<void> {
    const running = this.dispatchOnce(delegationId)
    this.dispatches.set(delegationId, running)
    try { await running } finally { if (this.dispatches.get(delegationId) === running) this.dispatches.delete(delegationId) }
  }
  private async dispatchOnce(delegationId: string): Promise<void> {
    const record = this.record(delegationId), brief = this.queuedBriefs.get(delegationId)
    if (!record || brief === undefined || record.deliveryState !== 'queued' || this.sending.has(record.delegatedThreadId)) return
    this.sending.add(record.delegatedThreadId)
    try {
      try { this.guardSend(delegationId) }
      catch { this.fail(delegationId, this.dispatchRefusals.get(delegationId) ?? 'provider', true); return }
      this.queuedBriefs.delete(delegationId)
      this.update(delegationId, saved => { saved.deliveryState = 'dispatching' })
      // Saved as dispatching before the provider can hear it, so a restart reads it as unknown, never as unsent.
      try { await this.save() } catch { this.fail(delegationId, 'provider', true); return }
      let state: DelegationRecord['deliveryState'] = 'failed'
      try {
        const result = await this.options.control.commandFromDelegation({ type: 'manual-send', threadId: record.delegatedThreadId, draftId: record.draftId, text: brief },
          () => this.guardSend(delegationId, thread => this.pausedAsSent(thread)))
        const outcome = sendOutcome(result, record.delegatedThreadId, record.draftId)
        state = outcome.status === 'accepted' ? 'accepted' : outcome.status === 'failed' ? 'failed' : 'uncertain'
      } catch { state = 'failed' }
      if (state === 'failed') this.fail(delegationId, this.dispatchRefusals.get(delegationId) ?? 'provider', true)
      else {
        this.accept(delegationId, state)
        // An unconfirmed brief reads `unknown` until a snapshot proves it either way, and the delegating thread is told so.
        if (this.record(delegationId)?.deliveryState === 'uncertain') this.changed(delegationId)
      }
    } finally {
      this.dispatchRefusals.delete(delegationId)
      this.sending.delete(record.delegatedThreadId)
      await this.persist()
      this.options.control.refreshDelegationObservation()
    }
  }
  private accept(delegationId: string, state: 'accepted' | 'uncertain'): void {
    // Past the writer, a fence has nothing left to refuse.
    this.fenced.delete(delegationId)
    this.update(delegationId, saved => {
      if (saved.deliveryState !== 'accepted') saved.deliveryState = state
      const link = this.links.get(saved.delegatedThreadId)
      if (link && saved.deliveryState === 'accepted') link.seenHead = saved.messageId
    })
  }
  /** Ends a brief that was never delivered. One refused before anything was sent costs its thread no prompt. */
  private fail(delegationId: string, failure: Failure, refund = false): void {
    this.queuedBriefs.delete(delegationId); this.fenced.delete(delegationId)
    this.update(delegationId, saved => {
      if (saved.deliveryState === 'accepted' || saved.deliveryState === 'failed') return
      saved.deliveryState = 'failed'; saved.failure = failure
      if (refund && failure !== 'target-changed' && failure !== 'paused') saved.charged = false
    })
    this.changed(delegationId)
  }
  private update(delegationId: string, change: (record: DelegationRecord) => void): void {
    const record = this.record(delegationId)
    if (!record) return
    change(record); record.updatedAt = now()
    this.touched(record)
  }

  /**
   * The user's own command (decision 6): a send to a delegated thread pauses delegated sends to it until their turn ends,
   * and any brief still waiting for it is refused, so it never lands on top of the user's newer instruction. Stop on a
   * thread stops every working thread it delegated to, at both levels, in the same press.
   */
  private userCommand(command: AgentCommand, threadId: string | undefined, answersQuestion: boolean): void {
    if (this.closed || !threadId) return
    if (['send', 'manual-send', 'queue-followup', 'steer', 'steer-followup'].includes(command.type) && !answersQuestion && this.links.has(threadId)) {
      this.paused.add(threadId)
      for (const record of this.records) if (record.delegatedThreadId === threadId && record.deliveryState === 'queued') this.fail(record.id, 'target-changed')
      void this.persist()
      this.options.control.refreshDelegationObservation()
    }
    if (command.type === 'interrupt') {
      this.stopSwarm(threadId)
      const stopping = this.stopThreads(this.below(threadId), new Set([threadId])).catch((): StopLeft[] => [])
      this.stops.delete(threadId); this.stops.set(threadId, stopping)
      if (this.stops.size > STOPS_KEPT) this.stops.delete(this.stops.keys().next().value!)
    }
  }
  /** The threads below this one, both levels, from the record's links. */
  private below(threadId: string): string[] {
    return delegatedThreadsBelow([...this.links.values()].map(link => ({ id: link.threadId, delegatedBy: link.delegatingThreadId })), threadId)
  }
  /**
   * Stops these delegated threads and everything they delegated to that is still working, without waking the thread the
   * stop came from: news of a stop the user asked for is not news to the threads above it. Answers what it left on other
   * machines: the delegated threads there it did not see stop.
   */
  private closeBackgroundAsStopped(record: DelegationRecord): void {
    const at = now()
    record.outcome = 'stopped'
    record.outcomeAt = at
    record.told = 'stopped'
    record.updatedAt = at
    delete record.releasedAt
    delete record.releaseTold
    this.lastWorking.delete(record.id)
    this.touched(record)
  }

  private async stopThreads(
    threadIds: readonly string[],
    above: ReadonlySet<string>,
    options: {
      readonly stopAboveElsewhere?: boolean
      readonly primaryRecord?: DelegationRecord
      readonly checkOwnership?: boolean
    } = {},
  ): Promise<StopLeft[]> {
    const targets = [...new Set(threadIds.flatMap(threadId => [threadId, ...this.below(threadId)]))]
    for (const target of targets) this.stopSwarm(target)
    // What these threads delegated to on other machines is stopped there too, through the asks each delegation already makes
    // there, and each is a stop it asked for, so it is not news to them either (#1316 part 3, Owl `cross-machine-work`). A
    // thread whose delegated threads are all on other machines has none here to stop.
    // Each side is asked once for the whole Stop, and saves once.
    const elsewhere = async (threads: ReadonlySet<string>): Promise<StopLeft[]> => (await Promise.allSettled([this.options.relay?.stopFor(threads), this.options.remote?.stopFor(threads)]))
      .flatMap(stopped => stopped.status === 'fulfilled' ? stopped.value ?? [] : [])
    if (!targets.length) return options.stopAboveElsewhere === false ? [] : await elsewhere(above)
    const targetSet = new Set(targets)
    const quiet = new Set([...above, ...targets])
    const elsewhereTargets = options.stopAboveElsewhere === false ? targetSet : quiet
    const stoppedBackground: DelegationRecord[] = []
    const recordByTarget = new Map<string, DelegationRecord>()
    if (options.primaryRecord) recordByTarget.set(options.primaryRecord.delegatedThreadId, options.primaryRecord)
    for (const record of this.records) if (targetSet.has(record.delegatedThreadId) && quiet.has(record.delegatingThreadId)) {
      if (this.open(record)) {
        recordByTarget.set(record.delegatedThreadId, record)
        record.told = 'stopped'
        if (this.outcomeOf(record) === 'background') {
          this.closeBackgroundAsStopped(record)
          stoppedBackground.push(record)
        }
      }
      if (record.deliveryState === 'queued' || record.deliveryState === 'dispatching') this.fenced.add(record.id)
      if (record.deliveryState === 'queued') this.fail(record.id, 'stopped')
    }
    for (const delegatingId of quiet) for (const record of this.records) if (record.delegatingThreadId === delegatingId) this.waiters.get(record.id)?.forEach(wake => wake())
    await this.persist()
    const currentSnapshot = this.snapshot()
    const threads = new Map(currentSnapshot.threads.map(thread => [thread.id, thread]))
    let cachedThreadsList = currentSnapshot.threads
    let cachedThreadsMap = threads
    const latestThread = (threadId: string): AgentThread | undefined => {
      const list = this.snapshot().threads
      if (list !== cachedThreadsList) {
        cachedThreadsList = list
        cachedThreadsMap = new Map(list.map(thread => [thread.id, thread]))
      }
      return cachedThreadsMap.get(threadId)
    }
    const ownsTurn = (threadId: string, thread: AgentThread): boolean => {
      if (!options.checkOwnership) return true
      const owned = recordByTarget.get(threadId)
      return owned !== undefined && this.answering(owned, thread)
    }
    const hasStoppableWork = (thread: AgentThread): boolean => isThreadTurnRunning(thread) || watcherBackgroundWorkCount(thread) > 0
    const [, left] = await Promise.all([Promise.allSettled(targets.filter(threadId => {
      const thread = threads.get(threadId)
      return thread !== undefined && hasStoppableWork(thread) && ownsTurn(threadId, thread)
    })
      .map(threadId => this.options.control.commandFromDelegation({ type: 'interrupt', threadId }, () => {
        if (this.closed) throw new Error('Sotto is stopping.')
        if (options.checkOwnership) {
          const latest = latestThread(threadId)
          if (!latest || !ownsTurn(threadId, latest)) throw new Error('This thread moved on to another turn.')
        }
      }))),
    elsewhere(elsewhereTargets)])
    if (stoppedBackground.length) {
      const latest = new Map(this.snapshot().threads.map(thread => [thread.id, thread]))
      for (const record of stoppedBackground) this.changed(record.id, latest.get(record.delegatedThreadId))
      this.options.control.refreshDelegationObservation()
    }
    return left
  }

  /**
   * Whether a brief whose delivery was not confirmed can no longer be proved delivered (ADR-0058, ADR-0073): no send of
   * it is on its way, the coordinator holds nothing unresolved for its thread, the thread is not working, and its own
   * message never showed there. Until then it holds its start's slot, as Watcher's uncertain start holds its
   * reservation while its delivery is unresolved; after, it reads `unknown`, is never sent again, and holds nothing.
   */
  /**
   * Ends a brief whose delegated thread is gone from Sotto, deleted or never created, unless that thread is still being
   * created or the brief is on its way: one still waiting is refused unsent, and any other reads `unknown`, since Sotto
   * cannot tell how its turn ended. Either way it holds nothing after, and the delegating thread is told.
   */
  private gone(record: DelegationRecord): boolean {
    if (this.creating.has(record.id) || this.sending.has(record.delegatedThreadId)) return false
    if (record.deliveryState === 'queued') { this.fail(record.id, 'provider', true); return true }
    this.update(record.id, saved => {
      if (saved.deliveryState === 'dispatching') saved.deliveryState = 'uncertain'
      saved.outcome = 'unknown'; saved.unknownBecause = 'gone'; saved.outcomeAt = now()
    })
    this.changed(record.id)
    return true
  }
  private unproved(record: DelegationRecord, thread: AgentThread): boolean {
    return (record.deliveryState === 'dispatching' || record.deliveryState === 'uncertain') && !this.sending.has(record.delegatedThreadId)
      && !isThreadTurnRunning(thread) && !this.options.control.hasPendingThreadWork(thread.id)
  }
  /**
   * An old unknown survives every restart. Observing its thread starts a provider process and its tools, even before
   * the provider connects. When both threads are settled and quiet, check the turn already in the snapshot without
   * starting a session for it. An explicit read can still recover the outcome, and a restore counts at the next connect.
   */
  private prepareRestartChecks(snapshot: AgentHostSnapshot, find: (id: string) => AgentThread | undefined): void {
    this.restartPending.clear()
    const settled = settledIn(snapshot)
    const quiet = (thread: AgentThread | undefined): boolean => !!thread && settled(thread) && !threadNeedsAttention(thread)
    for (const record of this.records) if (this.restarted(record)) {
      const bothQuiet = quiet(find(record.delegatedThreadId)) && quiet(find(record.delegatingThreadId))
      this.restartPending.set(record.id, bothQuiet ? 'snapshot' : 'session')
    }
  }
  private observedThreadIds(): string[] {
    return [...new Set([...this.records.filter(record => this.open(record) || this.restarted(record) && this.restartPending.get(record.id) === 'session').map(record => record.delegatedThreadId), ...this.paused,
      ...[...this.activeSwarms.values()].flatMap(swarm => swarm.leadThreadId ? [swarm.leadThreadId] : [])])]
  }
  /**
   * One pass over the coordinator's snapshot: each open brief's outcome from its thread, pauses whose turn has ended, and
   * briefs whose thread is free. It also follows a failed synthesis's lead for a later retry. It reads those threads by `view`, the
   * coordinator's index, when it gives one (#925 step 5), otherwise from the snapshot's thread list read once, whatever the
   * number of delegations. Each of those threads is read on every pass, since what the pass decides of one also follows
   * the queue, the user's composer, delegation's own sends and the clock, which move without the thread.
   */
  private observe(snapshot: AgentHostSnapshot, view?: HostThreadsView): void {
    if (this.closed) return
    let listed: Map<string, AgentThread> | undefined
    const connections = JSON.stringify([snapshot.connected, snapshot.providers?.map(provider => [provider.id, provider.connection])])
    let observationChanged = connections !== this.restartConnections
    if (observationChanged) {
      this.restartConnections = connections
      this.prepareRestartChecks(snapshot, id => view ? view.thread(id) : (listed ??= new Map(snapshot.threads.map(thread => [thread.id, thread]))).get(id))
    }
    this.options.swarms?.admission.refresh(THIS_COMPUTER)
    if (this.options.swarms && this.activeSwarms.size) {
      for (const swarm of this.activeSwarms.values()) {
        const lead = swarm.leadThreadId ? view?.thread(swarm.leadThreadId) ?? (listed ??= new Map(snapshot.threads.map(thread => [thread.id, thread]))).get(swarm.leadThreadId) : undefined
        if (!lead) {
          if (snapshot.connected && swarm.leadThreadId && (!swarm.leadDelegationId || !this.creating.has(swarm.leadDelegationId))) {
            this.releaseMissingLeadSwarm(swarm)
          }
          continue
        }
        this.sendSwarmCompletion(swarm)
        const progress = this.swarmOutcome(lead.id, lead)
        if (!progress?.messageId) continue
        if (progress.outcome && swarm.synthesisFailed) continue // Already reported; watch for a later turn without resending.
        const seen = watcherTurnOutcome({ messageId: progress.messageId, delivery: 'now' }, lead, messageId => isWakeUpOf(lead, messageId))
        const synthesis = seen && progress.outcome ? { ...seen, outcome: progress.outcome } : seen
        if (synthesis && WATCHER_FINAL_OUTCOMES.has(synthesis.outcome)) {
          if (synthesis.outcome === 'answered') {
            swarm.synthesisDone = true
            this.activeSwarms.delete(swarm.id)
          } else {
            swarm.synthesisFailed = synthesis.outcome === 'stopped' ? 'stopped' : 'failed'
            swarm.synthesisAfterMessageId = synthesis.outcome === 'paused' ? (nativeHead(lead) ?? progress.messageId) : progress.messageId
            delete swarm.synthesisMessageId
          }
          this.synthesisScanHead.delete(swarm.id)
          this.options.swarms.admission.leave(`swarm-synthesis:${swarm.id}`)
          this.options.swarms.changed?.(swarm)
          void this.persist()
        }
      }
    }
    const open = this.records.filter(record => this.open(record) || this.restarted(record) && this.restartPending.has(record.id))
    if (this.untold.size) this.scheduleNews()
    if (!open.length && !this.paused.size) {
      if (observationChanged) this.options.control.refreshDelegationObservation()
      return
    }
    const threads: Pick<ReadonlyMap<string, AgentThread>, 'get'> = view
      ? { get: id => view.thread(id) }
      : { get: id => (listed ??= new Map(snapshot.threads.map(thread => [thread.id, thread]))).get(id) }
    let briefIds: Set<string> | undefined
    const briefs = { has: (messageId: string) => (briefIds ??= new Set(this.records.map(record => record.messageId))).has(messageId) }
    let changed = false
    for (const threadId of [...this.paused]) {
      const thread = threads.get(threadId)
      if (!thread || !isThreadTurnRunning(thread) && !this.options.control.hasPendingThreadWork(threadId)) { this.paused.delete(threadId); changed = true }
    }
    for (const record of open) {
      const thread = threads.get(record.delegatedThreadId)
      if (!thread) {
        if (!snapshot.connected) continue
        if (this.restartPending.delete(record.id)) observationChanged = true
        if (this.gone(record)) changed = true
        continue
      }
      if (this.restartPending.get(record.id) === 'snapshot' ? !snapshot.connected : !isThreadProviderConnected(snapshot, thread)) continue
      if (this.restarted(record)) {
        if (thread.historyStatus === 'loading') continue
        this.restartPending.delete(record.id); observationChanged = true
        if (this.observeOutcome(record, thread, messageId => briefs.has(messageId) || isWakeUpOf(thread, messageId))) changed = true
        continue
      }
      if (record.deliveryState === 'queued') {
        // The user's own queue there came to hold it, as a Stop in that thread does: it ends unsent rather than wait unseen.
        if (this.queuedBriefs.has(record.id) && !this.sending.has(record.delegatedThreadId) && this.queueHeld(thread.id)) { this.fail(record.id, 'paused'); changed = true; continue }
        if (this.queuedBriefs.has(record.id) && this.free(thread, snapshot)) void this.dispatch(record.id).catch(() => undefined)
        continue
      }
      if ((record.deliveryState === 'dispatching' || record.deliveryState === 'uncertain') && thread.messages.some(message => message.role === 'user' && message.id === record.messageId)) {
        this.accept(record.id, 'accepted'); changed = true
      }
      if (record.deliveryState !== 'accepted') {
        if (this.unproved(record, thread)) {
          this.update(record.id, saved => { saved.deliveryState = 'uncertain'; saved.outcome = 'unknown'; saved.unknownBecause = 'unconfirmed'; saved.outcomeAt = now() })
          changed = true
          this.changed(record.id, thread)
        }
        continue
      }
      if (this.observeOutcome(record, thread, messageId => briefs.has(messageId) || isWakeUpOf(thread, messageId))) changed = true
    }
    if (this.releaseHeld(snapshot, threads)) changed = true
    if (changed) void this.persist()
    if (changed || observationChanged) this.options.control.refreshDelegationObservation()
  }
  /** A read can find history before the next provider observation. It uses the same proof and change paths. */
  private reconsiderRestarted(record: DelegationRecord): boolean {
    if (!this.restarted(record)) return false
    const snapshot = this.snapshot(), thread = snapshot.threads.find(item => item.id === record.delegatedThreadId)
    if (!thread) return false
    const quiet = snapshot.connected && settledIn(snapshot)(thread) && !threadNeedsAttention(thread)
    if (!quiet && !isThreadProviderConnected(snapshot, thread)) return false
    // An unobserved thread can have an empty pane even when the store still holds the exact turn. Only a read
    // pays for that history. Never put it back into the shared snapshot or open a client to fetch it.
    let proof = thread
    if (quiet && this.options.historyEnabled() && !thread.messages.some(item => item.id === record.messageId)) {
      const saved = this.options.host.threadMessages?.(thread.id)
      if (saved?.some(item => item.id === record.messageId)) {
        const activities = this.options.host.threadActivities?.(thread.id)
        proof = { ...thread, messages: [...saved], ...activities?.length ? { activities: [...activities] } : {} }
      }
    }
    const recovered = this.observeOutcome(record, proof, messageId => this.records.some(item => item.messageId === messageId) || isWakeUpOf(proof, messageId))
    if (recovered) this.options.control.refreshDelegationObservation()
    return recovered
  }
  /** Derives an outcome from structured turns; a retained brief alone proves no turn after a restart. */
  private observeOutcome(record: DelegationRecord, thread: AgentThread, watcherMessage: (messageId: string) => boolean): boolean {
    const restarted = this.restarted(record)
    const operation = { messageId: record.messageId, delivery: 'now' as const, ...(record.outcome ? { outcome: record.outcome } : {}) }
    let seen = restarted ? watcherTurnOutcome(operation, thread, watcherMessage) : undefined
    if (restarted && (!seen?.turnMessageId || seen.outcome === 'unknown')) return false
    const swarm = this.swarmOutcome(thread.id, thread)
    if (!restarted || swarm?.messageId) seen = watcherTurnOutcome({ ...operation, messageId: swarm?.messageId ?? record.messageId }, thread, watcherMessage)
    if (restarted && (!seen?.turnMessageId || seen.outcome === 'unknown')) return false
    if (seen && swarm?.outcome) seen = { ...seen, outcome: swarm.outcome }
    if (seen && seen.outcome !== 'working' && !isThreadTurnRunning(thread)) this.options.swarms?.admission.leave(record.id)
    if (seen?.outcome === 'answered' && swarm?.pending) seen = { ...seen, outcome: 'background' }
    if (!seen || seen.outcome === record.outcome && seen.turnMessageId === record.turnMessageId && seen.replyMessageId === record.replyMessageId) return false
    this.update(record.id, saved => {
      saved.outcome = seen.outcome; saved.outcomeAt = now(); delete saved.releasedAt; delete saved.releaseTold
      // Proof of an older turn does not change the caller's last-seen head, which a newer brief may have advanced.
      if (restarted) { saved.deliveryState = 'accepted'; delete saved.unknownBecause }
      for (const field of ['turnMessageId', 'nativeTurnId', 'replyMessageId'] as const) { if (seen[field]) saved[field] = seen[field]; else delete saved[field] }
    })
    if (seen.outcome === 'answered' && !restarted) this.answeredThisRun.add(record.id)
    this.changed(record.id, thread)
    return true
  }
  /**
   * Releases each background outcome whose delegated thread has sat idle, no turn running, for WATCHER_QUIET_MS since that
   * outcome, the work its turn left running never seen to end (#1263). The delegating thread is told once, plainly, rather
   * than wait for work-settled news that may never come. One wait runs, for the next such outcome due, only while one waits.
   */
  private releaseHeld(snapshot: AgentHostSnapshot, threads: Pick<ReadonlyMap<string, AgentThread>, 'get'>): boolean {
    this.cancelRelease?.(); this.cancelRelease = undefined
    let released = false, next = Infinity
    const clock = this.clock()
    for (const record of this.records) {
      if (record.releasedAt || !record.outcomeAt || this.outcomeOf(record) !== 'background') continue
      const thread = threads.get(record.delegatedThreadId)
      if (!thread || !isThreadProviderConnected(snapshot, thread) || thread.clientConnected === false) continue
      if (isThreadTurnRunning(thread)) { this.lastWorking.set(record.id, clock); continue }
      // Twenty minutes idle: from the outcome, or from when its thread was last seen working, whichever is later.
      const due = Math.max(Date.parse(record.outcomeAt), this.lastWorking.get(record.id) ?? 0) + WATCHER_QUIET_MS
      if (clock < due) { next = Math.min(next, due); continue }
      this.lastWorking.delete(record.id)
      this.update(record.id, saved => { saved.releasedAt = new Date(clock).toISOString(); delete saved.releaseTold })
      released = true
      this.changed(record.id, thread)
    }
    if (Number.isFinite(next) && !this.closed) this.cancelRelease = this.schedule(() => { this.cancelRelease = undefined; if (!this.closed) this.observe(this.snapshot()) }, next - clock)
    return released
  }
  /**
   * A released background outcome as it stands now: how long it was held, and whether its thread has run another turn
   * since. Undefined unless its delegated thread is idle now, so nothing ever says "idle" of a thread that is working.
   */
  private heldNow(record: DelegationRecord, thread: AgentThread | undefined, untold = true): { minutes: number; laterTurn: boolean } | undefined {
    const minutes = this.heldMinutes(record, untold)
    if (minutes === undefined || !thread || isThreadTurnRunning(thread)) return undefined
    return { minutes, laterTurn: record.turnMessageId !== undefined && !watcherBriefTurnIsNewest(thread, record.turnMessageId) }
  }
  /** How long a released background outcome was held, in minutes; with `untold`, only while its delegating thread has not been told so. */
  private heldMinutes(record: DelegationRecord, untold = true): number | undefined {
    if (!record.releasedAt || !record.outcomeAt || untold && record.releaseTold || this.outcomeOf(record) !== 'background') return undefined
    return Math.max(0, Math.floor((Date.parse(record.releasedAt) - Date.parse(record.outcomeAt)) / 60_000))
  }
  /**
   * An outcome moved: a call waiting on it hears it; otherwise, once it says something new, the delegating thread is sent
   * it as a wake-up carrying identities only (decision 7).
   */
  /** `thread`: the delegated thread as the pass that moved the outcome already read it, so nothing searches for it again. */
  private changed(delegationId: string, thread?: AgentThread): void {
    const record = this.record(delegationId)
    if (!record) return
    this.releaseCheck(record)
    if (!this.open(record)) {
      const waiting = this.waitingWorkers.get(record.id)
      if (waiting) { this.waitingWorkers.delete(record.id); this.creating.delete(record.id); void this.letGo(waiting.branch) }
      this.options.swarms?.admission.leave(record.id)
      const leadSwarm = this.swarmByLead.get(record.delegatedThreadId)
      if (leadSwarm?.leadDelegationId === record.id && !this.restarted(record) && !leadSwarm.synthesisDone && !leadSwarm.synthesisFailed && !leadSwarm.stopped) {
        const finalOutcome = this.outcomeOf(record)
        const sendingSynthesis = this.sendingSwarmCompletions.has(leadSwarm.id)
        const leadGone = finalOutcome === 'unknown' && record.unknownBecause === 'gone'
        if (leadGone || !sendingSynthesis && (leadSwarm.synthesisStarted || finalOutcome === 'unknown' || finalOutcome === 'paused')) {
          if (leadSwarm.synthesisStarted) {
            leadSwarm.synthesisFailed = finalOutcome === 'stopped' ? 'stopped' : 'failed'
            delete leadSwarm.synthesisMessageId
          }
          if (finalOutcome === 'unknown') this.activeSwarms.delete(leadSwarm.id)
          this.recoveringSwarmCompletions.delete(leadSwarm.id)
          this.synthesisScanHead.delete(leadSwarm.id)
          this.options.swarms?.admission.leave(`swarm-synthesis:${leadSwarm.id}`)
          this.options.swarms?.changed?.(leadSwarm)
        }
      }
    }
    this.syncSwarmMember(delegationId)
    const outcome = this.outcomeOf(record)
    // A piece of an overseer's that reached an outcome: its record counts it finished if answered, and the tokens since.
    if (outcome !== 'working' && this.options.record?.watches(record.delegatedThreadId)) {
      const seen = thread ?? this.snapshot().threads.find(item => item.id === record.delegatedThreadId)
      this.options.record.ended(record.delegatedThreadId, outcome === 'answered', dynamicRecordTokens(seen?.usage?.total))
    }
    if (!this.open(record)) this.waiters.get(record.id)?.forEach(wake => wake())
    if (this.calling.has(record.id) || outcome === 'working' || outcome === record.told && this.heldMinutes(record) === undefined) return
    const swarm = this.swarmByDelegation.get(delegationId)?.swarm
    if (swarm) return
    const lead = this.swarmByLead.get(record.delegatedThreadId)
    if (lead && !lead.synthesisDone && !lead.synthesisFailed && !lead.stopped
      && (this.sendingSwarmCompletions.has(lead.id) && !(outcome === 'unknown' && record.unknownBecause === 'gone')
        || outcome !== 'failed' && outcome !== 'stopped' && outcome !== 'paused' && (outcome !== 'unknown' || this.restarted(record)))) return
    const pending = this.untold.get(record.delegatingThreadId) ?? { ids: new Set<string>(), attempts: 0 }
    pending.ids.add(record.id); this.untold.set(record.delegatingThreadId, pending)
    this.scheduleNews()
  }
  /** Tells each delegating thread its news once the current pass is over: one wake-up per thread, however many changed. */
  private scheduleNews(): void {
    if (this.newsScheduled || this.closed) return
    this.newsScheduled = true
    queueMicrotask(() => { this.newsScheduled = false; void this.tellNews().catch(() => undefined) })
  }
  /**
   * Hands each delegating thread the outcomes it has not been told, as one wake-up. An outcome counts as told once the
   * queue has saved it; a thread that cannot take it now is offered it again on a later pass, a few times, then left.
   */
  private async tellNews(): Promise<void> {
    const threads = new Set(this.snapshot().threads.map(thread => thread.id))
    const relayed = this.options.relayedCallers
    await Promise.allSettled([...this.untold].map(async ([threadId, pending]) => {
      if (this.telling.has(threadId)) return
      const records = [...pending.ids].flatMap(id => { const record = this.record(id); return record ? [record] : [] })
        .filter(record => !this.calling.has(record.id) && this.outcomeOf(record) !== 'working' && (this.outcomeOf(record) !== record.told || this.heldMinutes(record) !== undefined))
      const elsewhere = !threads.has(threadId) && relayed?.caller(threadId) !== undefined
      if (!records.length || !threads.has(threadId) && !elsewhere || pending.attempts >= NEWS_ATTEMPTS_MAX) { this.untold.delete(threadId); return }
      const told = records.map(record => ({ record, outcome: this.outcomeOf(record), held: this.heldMinutes(record) }))
      const news: DelegationNews = { source: 'delegation', items: told.map(({ record, outcome, held }) => ({ delegationId: record.id, threadId: record.delegatedThreadId, outcome,
        ...(record.turnMessageId ? { turnMessageId: record.turnMessageId } : {}), ...(held !== undefined ? { heldMinutes: held } : {}) })) }
      this.telling.add(threadId); pending.attempts++
      try {
        // A thread on another machine is told on its machine, through the desktop's connection to it (#1316).
        if (elsewhere) {
          const snapshot = this.snapshot()
          const replies = told.flatMap(({ record, outcome }) => {
            if (outcome !== 'answered') return []
            const reply = this.replyOf(record, snapshot.threads.find(thread => thread.id === record.delegatedThreadId)).reply
            return reply ? [{ delegationId: record.id, ...reply }] : []
          })
          await relayed!.tell(threadId, news, replies)
        }
        else await this.options.control.deliverWakeUp(threadId, news, { tool: this.options.tool?.(threadId) ?? false })
        for (const { record, outcome, held } of told) {
          if (record.told !== this.outcomeOf(record)) record.told = outcome
          if (held !== undefined && record.releasedAt !== undefined) record.releaseTold = true
          pending.ids.delete(record.id)
        }
        // News that came while this was being told goes next, rather than wait for another snapshot.
        if (!pending.ids.size) this.untold.delete(threadId)
        else { pending.attempts = 0; this.scheduleNews() }
        await this.persist()
        // A reconnect can prove an outcome while its earlier unknown news is being delivered.
        for (const { record, outcome } of told) if (this.outcomeOf(record) !== outcome) this.changed(record.id)
      } catch { /* Offered again on a later pass. */ } finally { this.telling.delete(threadId) }
    }))
  }
  private wait(delegationId: string, ms: number): Promise<void> {
    return new Promise(resolveWait => {
      const waiting = this.waiters.get(delegationId) ?? new Set<() => void>()
      this.waiters.set(delegationId, waiting)
      const wake = () => { clearTimeout(timer); waiting.delete(wake); if (!waiting.size) this.waiters.delete(delegationId); resolveWait() }
      const timer = setTimeout(wake, ms)
      timer.unref?.()
      waiting.add(wake)
      if (this.closed) wake()
    })
  }

  /**
   * What a call returns of a delegation: its outcome and, once answered, the delegated thread's reply, labelled as its
   * words. The delegating thread is told the outcome by it, so the same outcome is not sent again as a wake-up. A read
   * also records the delegated thread's newest user message as seen, which the next brief to it carries.
   */
  private async result(record: DelegationRecord, reading = false) {
    this.reconsiderRestarted(record)
    const outcome = this.outcomeOf(record)
    const thread = this.snapshot().threads.find(item => item.id === record.delegatedThreadId)
    const latest = this.records.findLast(item => item.delegatedThreadId === record.delegatedThreadId && item.deliveryState === 'accepted')
    const head = thread ? userHead(thread) : null
    const held = this.heldNow(record, thread, false)
    const note = record.deliveryState === 'failed' ? FAILURE_NOTES[record.failure ?? 'provider'] : !thread && (outcome === 'unknown' || outcome === 'failed') ? GONE
      : held ? heldWords(held.minutes, held.laterTurn).replace(/^h/u, 'H') : NOTES[outcome]
    const limitStop = thread && this.stoppedAtLimit(record, thread)
    const read: { -readonly [K in keyof DelegationRead]: DelegationRead[K] } = { id: record.id, thread: record.delegatedThreadId, work: record.work, action: record.action, ...limitStop ? { limitStop } : {}, ...record.effortHeld ? { effortHeld: record.effortHeld } : {},
      outcome, note: this.swarmByLead.get(record.delegatedThreadId)?.synthesisFailed
        ? `${note} The synthesis result is missing; it was not completed.` : note, createdAt: record.createdAt, ...(record.turnMessageId ? { turnMessageId: record.turnMessageId } : {}),
      ...(latest && head !== null && head !== latest.messageId ? { userSentSince: true } : {}),
      ...(record.failure === 'target-changed' ? { refusal: 'TARGET_CHANGED' as const } : record.failure === 'paused' ? { refusal: 'PAUSED' as const } : {}) }
    const ticket = this.waitingChecks.has(record.id) ? this.checkTickets.get(record.id) : undefined
    const workerQueue = this.waitingWorkers.has(record.id) ? this.options.swarms?.admission.view(record.id) : undefined
    if (workerQueue) read.queue = { state: 'queued', ahead: workerQueue.ahead, waiting: workerQueue.waiting,
      note: `${workerQueue.waiting} waiting for this machine's worker ceiling. ${workerQueue.ahead} queued ahead. Stop removes this angle before it starts.` }
    const ahead = ticket !== undefined ? this.options.checks?.ahead(ticket) : undefined
    if (ahead !== undefined) read.check = { ahead, note: checkWaitingWords(this.options.checks!.machine, ahead) }
    else if (this.checkTickets.has(record.id) && this.options.checks) {
      // A check whose turn came installs packages first when package-lock.json changed, and its brief waits for that.
      const install = thread?.worktree?.check?.install
      if (install === 'running') read.check = { ahead: 0, note: checkInstallWords(this.options.checks.machine) }
      else if (install === 'failed') read.check = { ahead: 0, note: checkInstallFailedWords(this.options.checks.machine) }
    }
    if (outcome === 'answered' && record.replyMessageId) {
      const reply = this.replyOf(record, thread)
      if (reply.replyUnavailable) read.replyUnavailable = reply.replyUnavailable
      else if (reply.reply) read.reply = { from: 'delegated-thread', thread: record.delegatedThreadId, ...reply.reply }
    }
    record.told = outcome
    if (held !== undefined) record.releaseTold = true
    if (reading && thread) { const link = this.links.get(record.delegatedThreadId); if (link) link.seenHead = head }
    await this.persist()
    return { status: 'ok' as const, delegation: read, limits: this.limits(record) }
  }
  /**
   * An answered brief's reply, cut to `WATCHER_REPLY_BYTES_MAX`, as `read_delegation` and the hidden news both give it, or
   * why it is not there: with Keep local history off, a reply from before a restart is not kept.
   */
  /** Whether an answered brief's reply may be given at all: with Keep local history off, only one answered in this run. */
  private replyKept(record: DelegationRecord): boolean { return this.options.historyEnabled() || this.answeredThisRun.has(record.id) }
  private replyOf(record: DelegationRecord, thread: AgentThread | undefined): DelegationNewsDetail {
    const replyId = record.replyMessageId
    if (!replyId) return {}
    if (!this.replyKept(record)) return { replyUnavailable: 'Keep local history is off, so Sotto did not keep this reply after it restarted. Read the delegated thread for what it said.' }
    const message = thread?.messages.find(item => item.id === replyId && item.role === 'assistant') ?? this.options.host.threadMessage(record.delegatedThreadId, replyId)
    if (!message || message.role !== 'assistant') return { replyUnavailable: 'Sotto no longer holds this reply. Read the delegated thread for what it said.' }
    const text = cutUtf8(message.text, WATCHER_REPLY_BYTES_MAX)
    return { reply: { messageId: message.id, text, truncated: text !== message.text } }
  }
  /**
   * The words of a delegating thread's hidden news as Sotto sends it (ADR-0081, October 19, 2026): each delegation's outcome
   * from this record, an answered one's reply labelled as the delegated thread's own words, and why a brief that never
   * went did not. Read as it is sent, so the queue never holds a reply.
   */
  private newsText(threadId: string, news: readonly DelegationNews[]): string | undefined {
    const queued = news.reduce<DelegationNews | undefined>((all, part) => foldDelegationNews(all, part), undefined)
    if (!queued || this.closed) return undefined
    const threads = new Map(this.snapshot().threads.map(thread => [thread.id, thread]))
    // A release queued while the thread that delegated was busy says "held" only if the delegated thread is idle still.
    const folded: DelegationNews = { ...queued, items: queued.items.map(item => {
      if (item.heldMinutes === undefined) return item
      const record = this.record(item.delegationId)
      if (record && this.heldNow(record, threads.get(record.delegatedThreadId), false)) return item
      // Its thread is working again: the release is not used up. It comes again after twenty more idle minutes.
      if (record?.releasedAt) {
        this.lastWorking.set(record.id, this.clock())
        this.update(record.id, saved => { delete saved.releasedAt; delete saved.releaseTold })
      }
      const { heldMinutes, ...rest } = item; void heldMinutes
      return rest
    }) }
    const details = new Map<string, DelegationNewsDetail>()
    for (const item of folded.items) {
      const record = this.record(item.delegationId)
      // A delegation relayed to another machine (#1316) carries its reply as that machine sent it with the news.
      if (!record) {
        const elsewhere = this.options.relay?.detail(item.delegationId) ?? this.options.remote?.detail(item.delegationId)
        if (elsewhere && item.outcome === 'answered') details.set(item.delegationId, elsewhere)
        continue
      }
      if (record.delegatingThreadId !== threadId) continue
      const synthesisFailed = this.swarmByLead.get(record.delegatedThreadId)?.synthesisFailed
      if (synthesisFailed && (item.outcome === 'failed' || item.outcome === 'stopped')) details.set(record.id, { synthesisFailed })
      if (record.deliveryState === 'failed') details.set(record.id, { notSent: FAILURE_NOTES[record.failure ?? 'provider'] })
      else if (item.outcome === 'failed') {
        const stopped = threads.get(record.delegatedThreadId), overseer = threads.get(record.delegatingThreadId)
        const limit = stopped && overseer && this.options.dynamicThreads && isDynamicThread(overseer, true) ? this.stoppedAtLimit(record, stopped) : undefined
        if (limit) details.set(record.id, { limitStop: { ...limit, provider: PROVIDER_LABELS[limit.provider] } })
      }
      else if (item.outcome === 'answered' && this.outcomeOf(record) === 'answered') details.set(record.id, this.replyOf(record, threads.get(record.delegatedThreadId)))
      else if (item.heldMinutes !== undefined) {
        // The brief's turn's own reply, while that turn is still the thread's newest: never a later turn's words.
        const thread = threads.get(record.delegatedThreadId), held = this.heldNow(record, thread, false)
        const reply = thread && held && !held.laterTurn ? watcherNewestTurnReply(thread) : undefined
        details.set(record.id, { ...reply ? { lastReply: reply.text } : {}, ...held?.laterTurn ? { laterTurn: true as const } : {} })
      }
      // Give it to another model… (ADR-0191): the overseer hears that the user moved a piece, on both delegations.
      if (record.byUser && record.replaces) details.set(record.id, { ...details.get(record.id), userMoved: { replaces: record.replaces } })
      const mover = item.outcome !== 'answered' ? this.movedByUser(record.id) : undefined
      if (mover?.chosen) details.set(record.id, { ...details.get(record.id), movedTo: { delegationId: mover.id, model: resolveModel(this.snapshot().models, mover.chosen.model)?.name ?? mover.chosen.model } })
    }
    const group = this.options.swarms ? this.swarmByLead.get(threadId) : undefined
    const summary = group ? swarmReceipt(group) : undefined
    const included = new Set(folded.items.map(item => item.delegationId))
    const omitted = group && swarmReady(group)
      ? group.members.filter(member => member.delegationId && this.byId.has(member.delegationId) && !included.has(member.delegationId)).length : 0
    return [omitted ? `${omitted} angle results omitted from this news. Call read_delegation with delegation: "${group!.id}" for the full receipt, then read those delegations for their results.` : '',
      delegationNewsText(folded, details, undefined, summary ? `Swarm ${summary.swarmId}: ${summary.note}${omitted ? '' : ' Read the swarm receipt with read_delegation for every angle, including missing and refused ones. Write the synthesis only after reading their results.'}` : undefined)].filter(Boolean).join('\n\n')
  }
  /**
   * What an overseer reads when it chooses (ADR-0191 decision 9), or a worker under one: only the models on the list, with
   * what each provider can do and how much of its limit is left, read here when the tool is called and never on an update.
   */
  private async withDynamicFacts<T extends { readonly models: readonly { readonly provider: ProviderId }[] }>(listed: T, caller: DelegationCaller, snapshot: AgentHostSnapshot): Promise<T | (Omit<T, 'roles'> & Record<string, unknown>)> {
    const limits = this.dynamicLimits(caller, snapshot)
    if (!limits) return listed
    const allowed = allowedProviders(limits.settings, limits.thread.providerId)
    const providers = await Promise.all([...allowed].map(async provider => {
      const read = reportsUsageLimits(provider) ? await Promise.race([this.options.providerLimits?.(provider).catch(() => undefined), new Promise<undefined>(done => { const timer = setTimeout(done, DYNAMIC_LIMIT_READ_MS, undefined); timer.unref?.() })]) : undefined
      return { provider, can: providerAbilities(provider, providerProfile(provider)?.takesSottoTools === true),
        limits: read?.status === 'available' ? { windows: read.windows.map(window => ({ label: window.label, ...window.usedPercent === undefined ? {} : { usedPercent: window.usedPercent }, ...window.resetsAt ? { resetsAt: window.resetsAt } : {}, ...window.modelId ? { modelId: window.modelId } : {} })), ...read.observedAt ? { readAt: read.observedAt } : {} }
          : 'not known, so choose it knowing that' }
    }))
    const { roles: _roles, ...rest } = listed as T & { roles?: unknown }
    void _roles
    // Its record on this computer, beside each model it has counted: how many pieces it was given, finished and moved.
    const lines = this.options.record ? new Map(this.options.record.read().models.map(row => [row.model, row])) : undefined
    const models = listed.models.filter(model => allowed.has(model.provider)).map(model => {
      const line = lines && 'model' in model && typeof model.model === 'string' ? lines.get(model.model) : undefined
      return line ? { ...model, record: { pieces: line.pieces, finished: line.finished, moved: line.moved, tokens: line.tokens } } : model
    })
    return { ...rest, models, providers, highestEffort: limits.settings.highestEffort, ...limits.overseeing ? { workersAtOnce: limits.settings.workersAtOnce } : {} } as Omit<T, 'roles'> & Record<string, unknown>
  }
  private listing(caller: DelegationCaller, snapshot: AgentHostSnapshot) {
    // The newest twenty, refused ones among them, oldest first.
    const own = [...this.records.filter(record => record.delegatingThreadId === caller.id).slice(-20).map(record => ({ id: record.id,
      thread: record.delegatedThreadId as string | undefined, work: record.work, action: record.action, outcome: this.outcomeOf(record) as DelegationOutcome,
      refusal: undefined as DelegationRefusalCode | undefined, createdAt: record.createdAt })),
    ...this.refusals.filter(refused => refused.delegatingThreadId === caller.id).slice(-20).map(refused => ({ id: refused.id, thread: refused.delegatedThreadId,
      work: refused.work, action: refused.action, outcome: 'refused' as DelegationOutcome, refusal: refused.code as DelegationRefusalCode | undefined, createdAt: refused.createdAt }))]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-20)
      .map(({ thread, refusal, ...item }) => ({ ...item, ...(thread ? { thread } : {}), ...(refusal ? { refusal } : {}) }))
    // Those started on another machine through the desktop (#1316), with the machine, as last read there.
    const elsewhere = [...this.options.relay?.list(caller.id) ?? [], ...this.options.remote?.list(caller.id) ?? []]
    const ready = this.ready(snapshot).map(model => ({ provider: model.providerId!, model: model.id, name: model.name,
      efforts: withoutUltracode(model.reasoningEfforts ?? []),
      speeds: model.speeds ?? (model.fastMode ? [{ id: 'fast', name: 'Fast', ...model.fastMode }] : []), permissions: model.runtimeModes ?? [] }))
    // On a headless host (#1310), the new-thread default it holds starts to, and why when it holds them to Ask for approval.
    const hold = this.options.newThreadCeiling?.()
    return { status: 'ok' as const, delegations: own, ...(elsewhere.length ? { onOtherMachines: elsewhere } : {}), models: ready, ...(this.options.roles ? { roles: this.roles(caller, snapshot, this.options.roles()) } : {}),
      ...this.options.swarms ? { swarms: [...this.swarms.values()].filter(swarm => swarm.ownerThreadId === caller.id || swarm.leadThreadId === caller.id).flatMap(swarm => {
        const receipt = swarmReceipt(swarm); return receipt ? [receipt] : []
      }) } : {},
      ...(hold ? { newThreadDefault: { permission: hold.mode, ...(hold.held ? { note: HOST_CEILING_HOLD_WORDS[hold.held] } : {}) } } : {}), limits: this.limits() }
  }
  /**
   * The machines this thread could name, as Watcher's `list_machines` gives them (#1032), while Work across machines is on.
   * Reads each machine's facts when asked, and only then.
   */
  async machines(threadId: string): Promise<unknown> {
    try {
      this.caller(threadId, this.snapshot())
      if (!this.options.machines) return delegationRefusal('INVALID_INPUT', 'That tool is unavailable.')
      return await this.options.machines.list()
    } catch (error) { return error instanceof Refusal ? error.result : delegationRefusal('PROVIDER_UNAVAILABLE', 'Sotto could not read the machines just now. Nothing was changed.') }
  }
  /**
   * What each kind of work would start on now with nothing named (#1041): the worker role's model, effort, speed and permission,
   * held to this thread's ceiling. A kind no ready model can do is left out.
   */
  private roles(caller: DelegationCaller, snapshot: AgentHostSnapshot, choices: WorkerRoleChoices) {
    return WORKER_KINDS.flatMap(work => {
      const start = roleInForce(work, choices, snapshot.models).start
      if (!start) return []
      let permission: AgentRuntimeMode | undefined
      try { permission = start.runtimeMode ? this.heldToCeiling(start.runtimeMode, start.model, caller, snapshot.models)?.mode : undefined } catch { permission = undefined }
      return [{ work, provider: start.model.providerId, model: start.modelId, speed: start.speed, ...(start.reasoningEffort ? { effort: start.reasoningEffort } : {}), ...(permission ? { permission } : {}),
        ...this.options.swarms ? { workers: workerCounts(work, choices) } : {} }]
    })
  }
  /** Whether the thread's running turn is this brief's own (or its lead synthesis turn). */
  private answering(record: DelegationRecord, thread: AgentThread): boolean {
    const head = nativeHead(thread)
    if (head === record.messageId || record.deliveryState !== 'accepted') return true
    const swarm = this.swarmByLead.get(thread.id)
    return swarm?.leadDelegationId === record.id && swarm.synthesisMessageId !== undefined && head === swarm.synthesisMessageId
  }

  private transaction<T>(work: () => Promise<T>): Promise<T> {
    const task = this.tail.catch(() => undefined).then(work); this.tail = task; return task
  }
  /** Keeps the newest records, dropping only ended ones, so the file stays bounded and nothing open is forgotten. */
  private trim(): void {
    if (this.records.length <= RECORDS_MAX) return
    const excess = this.records.length - RECORDS_MAX
    let dropped = 0
    // A brief still open, or one the delegating thread's current turn counts against its budget, is never dropped.
    this.briefsRevision++
    this.records = this.records.filter(record => this.open(record) || this.roots.get(record.delegatingThreadId) === record.rootUserMessageId || dropped++ >= excess)
    const kept = new Set(this.records.map(record => record.delegatedThreadId))
    if (this.links.size > RECORDS_MAX) for (const threadId of [...this.links.keys()].slice(0, this.links.size - RECORDS_MAX)) if (!kept.has(threadId)) this.links.delete(threadId)
  }
  /**
   * Cleared threads leave the record (ADR-0140 decision 4): every finished delegation either side of them, their links,
   * their turn roots and the refusals they were told. A delegation still open is kept: clearing never takes a thread
   * whose delegated threads are working, so one is left only by a race, and its outcome still needs its record.
   */
  forgetThreads(threadIds: ReadonlySet<string>): Promise<void> {
    const named = (record: { readonly delegatingThreadId: string; readonly delegatedThreadId?: string | undefined }): boolean =>
      threadIds.has(record.delegatingThreadId) || record.delegatedThreadId !== undefined && threadIds.has(record.delegatedThreadId)
    const records = this.records.filter(record => !named(record) || this.open(record))
    const refusals = this.refusals.filter(refusal => !named(refusal))
    let changed = records.length !== this.records.length || refusals.length !== this.refusals.length
    if (records.length !== this.records.length) this.records = records
    if (refusals.length !== this.refusals.length) this.refusals = refusals
    for (const [threadId, link] of [...this.links]) if (threadIds.has(threadId) || threadIds.has(link.delegatingThreadId)) { this.links.delete(threadId); changed = true }
    for (const threadId of threadIds) {
      if (this.roots.delete(threadId)) changed = true
      this.queuedBriefs.delete(threadId); this.paused.delete(threadId); this.untold.delete(threadId); this.lastWorking.delete(threadId); this.viewsChanged.delete(threadId)
    }
    for (const [id, swarm] of this.swarms) {
      if (!(swarm.synthesisDone || swarm.synthesisFailed || swarm.stopped) || !threadIds.has(swarm.ownerThreadId) && !(swarm.leadThreadId && threadIds.has(swarm.leadThreadId))) continue
      this.swarms.delete(id); this.activeSwarms.delete(id); this.swarmByLeadKey.delete(swarm.leadKey)
      this.swarmByRetry.delete(retryIndex(swarm.ownerThreadId, swarm.retryKey))
      if (swarm.leadThreadId) this.swarmByLead.delete(swarm.leadThreadId)
      for (const member of swarm.members) {
        if (member.threadId) this.swarmByMember.delete(member.threadId)
        if (member.delegationId) this.swarmByDelegation.delete(member.delegationId)
      }
      changed = true
    }
    return changed ? this.persist() : Promise.resolve()
  }
  /** Writes the record as it is now; rejects when it could not be saved. */
  private save(): Promise<void> {
    // An overseer's reason is its own words, so it stays in memory while Keep local history is off (ADR-0191).
    const kept = (records: readonly DelegationRecord[]): DelegationRecord[] => this.options.historyEnabled() ? [...records] : records.map(({ why: _why, ...record }) => { void _why; return record })
    return this.store.writeLatest(() => ({ version: 1, delegations: kept(this.records.slice(-RECORDS_MAX * 2)), links: [...this.links.values()].slice(-RECORDS_MAX),
      roots: [...this.roots].slice(-RECORDS_MAX).map(([threadId, rootUserMessageId]) => ({ threadId, rootUserMessageId })), refusals: this.refusals.slice(-REFUSALS_MAX),
      ...this.swarms.size ? { swarms: [...this.swarms.values()] } : {} }))
  }
  /** Writes the record where a failed write changes nothing already decided: the next write carries it. */
  private persist(): Promise<void> { return this.save().catch(() => undefined) }
}
