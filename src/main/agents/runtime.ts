import type { PluginAccountCopyStore, PluginSpendingShare } from '../../shared/pluginAccountCopies'
import type { HostModelViews } from '../../shared/models3d'
import type { HostSoundViews } from '../../shared/sounds'
import type { GitHubSignIn } from '../../shared/plugins'
import { agentCaptures, ThreadMediaStore } from './threadMedia'
import type { ReducedPictures } from './mediaThumbnail'
import type { BrowserAgentTools } from './browserAgentServer'
import type { FilesBinding } from '../files/service'
import { join } from 'node:path'
import type { ActiveProviderId, AgentState, AgentThread, ProviderId } from '../../shared/agents'
import type { ThreadClearKeptReason } from '../../shared/threadClear'
import type { AppSettings } from '../../shared/settings'
import type { ProjectSetupRequest } from '../../shared/workerMachine'
import { babysitEndedReasonSchema, type BabysitEndedReason } from '../../shared/babysitting'
import { ShortTextWriter } from '../llm/shortTextWriter'
import { firstMessageTitleWriter, threadTitleWriter } from '../llm/threadTitle'
import { commandSummaryWriter } from '../llm/commandSummary'
import { threadBranchWriter } from '../llm/threadBranch'
import { nextPromptOpeningWriter, nextPromptWriter } from '../llm/nextPrompt'
import { NextPrompts } from './nextPrompts'
import { nextPromptProject } from './nextPromptProject'
import type { NextPromptEntry } from '../../shared/nextPrompt'
import { CodexAppServerHost, type CodexAdapterEvent } from './providers/codex/codex'
import { ClaudeStreamJsonHost, type ClaudeAdapterEvent } from './providers/claude/claude'
import type { RouterEvent } from './routedSend'
import { WorkerRoles } from './subagentRoles'
import { subagentRoleTable } from '../../shared/workerRoles'
import { GrokAcpHost } from './grok'
import { DevinAcpHost } from './devin'
import { AntigravityAcpHost } from './antigravity'
import { readAntigravitySwarmBoard, readAntigravitySwarmImage } from './antigravitySwarm'
import { emptyAntigravitySwarmBoard } from '../../shared/antigravitySwarm'
import { describeAntigravityProgress, managedAntigravityExecutable, removeDownloadedAntigravity } from './antigravityInstall'
import { withAntigravityBinaryPath } from './antigravityLookup'
import { antigravityUserMcpConfig } from './antigravityUserServers'
import type { AntigravitySignIn } from './antigravityRpc'
import type { AntigravityLookup } from './antigravityLookup'
import { MuseMspHost } from './muse'
import { OpenCodeHost } from './opencode'
import { CursorAcpHost } from './cursor'
import { HermesAcpHost } from './hermes'
import { DeepSeekAcpHost } from './deepseek'
import { CursorSignIn } from './cursorSignIn'
import { LocalProviderSignIn } from './localProviderSignIn'
import type { SignInCommand } from '../../host/providerSignIn'
import type { LocalSignInProvider } from '../../shared/localProviderSignIn'
import type { OwnServer } from '../../shared/ownModelServers'
import { openCodeForOwnServers } from '../ownModelServers/openCode'
import { HeldProviderHost } from './heldProviderGate'
import { heldProvidersOption, type HeldProviders } from '../../shared/heldProviders'
import { ConfiguredProviderHost } from './providerSwitch'
import { SottoThreadHost, ThreadRegistry } from './threads'
import type { HostHeldSession } from './sessionReaper'
import { WorkspaceHost } from './workspace'
import { MainCheckoutKeeper, type MainCheckoutEvent } from './mainCheckout'
import type { PullRequestObservation } from './watcherEvidence'
import { WatcherService } from './watcher'
import { WatcherPhoneService } from './watcherPhone'
import { WatcherToolServer, type WatcherTeamTools } from './watcherTools'
import { DelegationService } from './delegation'
import { ThreadCoordinationService } from './threadCoordination'
import { DynamicRecord, threadTokensOf } from './dynamicRecord'
import { homedir, hostname } from 'node:os'
import { CheckQueue } from './checkQueue'
import { WorkerAdmission } from './workerAdmission'
import { workerMachineCeiling } from '../../shared/workerMachine'
import { THIS_COMPUTER } from '../../shared/workingThreads'
import { isThreadTurnRunning } from '../../shared/threadActivity'
import type { PackageInstaller } from './checkWorktree'
import { ContinueService } from './continueThread'
import { holdUnfinishedMoves, ThreadMoveService } from './threadMoves'
import { HostThreadMoves } from './threadMovesHost'
import { AgentControl } from './control'
import { TurnRecorder } from './turns'
import { ConfiguredAgentReasoner } from './reasoning'
import { ClaudeSubscriptionClient } from './subscriptionClaude'
import { CodexSubscriptionClient } from './subscriptionCodex'
import { GrokSubscriptionClient } from './subscriptionGrok'
import { desktopWindowClient, LocalHostService } from './hostService'
import { threadToolReads } from './threadToolReads'
import { GitStatusReader, runGitStatusCommand, runWithGhStandIn, type RunGitCommand } from './git/gitStatus'
import { GitHubHosts, GitHubRateLimit, type GitHubRateLimitEvent } from './git/github'
import { GitActions } from './git/gitActions'
import { Babysitter, type BabysitDeliver, type BabysitEndReason, type BabysitEvent } from './babysitting'
import { wakeUpPartDue, type BabysitNews } from './babysitNews'
import { WatchedPullRequestReader, type WatchedPullRequestEvent } from './watchedPullRequests'
import { GitPullRequests } from './git/gitPullRequests'
import { commitMessageWriter } from '../llm/commitMessage'
import { pullRequestTextWriter } from '../llm/pullRequestText'
import { WorktreeCleanup, type SharedGitHub, type WorktreeCleanupDependencies } from './worktreeCleanup'
import type { BaseBranchChecks } from './watcherComputedState'
import { IdleCompaction } from './idleCompaction'
import { RestartResume } from './restartResume'
import { LimitRestart } from './limitRestart'
import type { ProviderHost } from './host'
import { UsageService } from './usageService'
import { mayGrantLocally } from './authority'
import { HostFactsSource, hostMachineReport, type MachineWork } from './hostFacts'
import type { HostMachineReport } from '../../shared/hostFacts'
import { readProjectOrigins } from './projectOrigins'
import { ProjectCopies } from './projectSetup'
import { threadDelegations } from './agentsView'
import { BranchBundles } from './branchBundles'
import { DesktopBranchMoves, desktopBranchMoves, foldersOfSnapshot } from './branchMoves'
import { DesktopDefaultsStore, hostDelegationMachines } from './hostDelegation'
import type { HostDelegationRelay } from './delegationRelayHost'
import type { HostRemoteCallers } from './delegationRemoteHost'
import { DesktopDelegationRelay } from './delegationRelayDesktop'
import { DesktopRemoteDelegations } from './delegationRemoteDesktop'
import type { DelegationNews } from '../../shared/delegation'
import type { RelayedReply } from '../../shared/delegationRelay'
import { machineWorkingThreadsWarning } from '../../shared/workingThreads'
import { DetachedRunWatch } from './detachedRuns'
import { locateClient } from './providerClients'
import { scanProcesses, type RunMark } from './detachedRunScan'

type ControlDependencies = ConstructorParameters<typeof AgentControl>[0]
type NativeHost = ProviderHost & { closed?: () => Promise<void> }

export interface AgentRuntimeOptions {
  directory: string
  /**
   * Sotto's browser tools for this runtime's threads (a paired host's, ADR-0198), made once their working copies can be
   * resolved and given to every adapter before any thread starts, so a thread resumed at start has them too.
   */
  browserTools?(resolveBinding: (threadId: string) => FilesBinding | null): BrowserAgentTools
  /** Immutable release-track gate, read once by the process owner. Absent fails closed. */
  councilEnabled?: boolean
  watcherEnabled?: boolean
  /** SSH-recorded persistent desktop hostId for each paired desktop clientId, for safe re-pair migration (#2863). */
  desktopHostIdOf?: (clientId: string) => string | undefined
  /** Dynamic threads' Owl answer (ADR-0191), read once by the process owner. Absent fails closed. */
  dynamicThreadsEnabled?: boolean
  /** Model routing's Owl answer (ADR-0207), and where its event names are logged. */
  modelRouterEnabled?: boolean
  /** Owlets' Owl answer (ADR-0213). */
  owletsEnabled?: boolean
  modelRouterLog?: (event: RouterEvent) => void
  threadSnoozeEnabled?: boolean
  /** The providers held to Owl on this run (ADR-0072, ADR-0079), read once by the process owner. Absent holds every one. */
  heldProviders?: HeldProviders
  /** Immutable Owl feature answer; absent fails closed and leaves saved usage untouched. */
  usageEnabled?: boolean
  /** The Owl list's answer for resuming threads after a restart (ADR-0076), read once by the process owner. Absent fails closed. */
  resumeAfterRestart?: boolean
  /**
   * The Owl list's answer for restarting stopped threads (ADR-0144), read once by the process owner. Absent fails closed:
   * no adapter reports a limit stop, nothing is scheduled, and the resume note reads `resumeThreadsAfterRestart`.
   */
  restartStoppedThreads?: boolean
  /** The Owl list's answer for cheaper publish windows while streaming (#991), read once by the process owner. Absent fails closed. */
  streamingPublishCost?: boolean
  /** The Owl list's answer for delegation between threads (ADR-0081), read once by the process owner. Absent fails closed. */
  delegationEnabled?: boolean
  /** The Owl list's answer for parent-to-parent thread coordination (ADR-0216), read once by the process owner. Absent fails closed. */
  parentCoordinationEnabled?: boolean
  /** The Owl list's answer for Antigravity native `/swarm` board reads (ADR-0223), read once by the process owner. Absent fails closed. */
  antigravitySwarmBoardEnabled?: boolean
  /** The Owl list's answer for worker roles (#1041), read once by the process owner. Absent fails closed. */
  workerRolesEnabled?: boolean
  workerSwarmsEnabled?: boolean
  /** Teams, on the desktop while its Owl feature is on (ADR-0186): Watcher's two tools for it, and the moment a user message goes. */
  teams?: (WatcherTeamTools & { userMessageGoing(): boolean }) | undefined
  /** The Owl list's answer for continuing a thread on another provider (ADR-0089), read once by the process owner. Absent fails closed. */
  continueEnabled?: boolean
  /** The Owl list's answer for continuing an agent as its own thread and forking at a reply (#1028), read once. Absent fails closed. */
  threadStartsEnabled?: boolean
  /** Linked Markdown files in the side panel (ADR-0120, November 3 amendment): the Owl list's answer, read once at start. Absent, models are not told to link them and a host reads none. */
  markdownSidePanel?: boolean
  /** The `reveal-linked-files` Owl answer: this host finds, previews and sends the files its threads' messages link to (ADR-0120, November 12 amendment). */
  revealLinkedFiles?: boolean
  /** Clearing settled threads (ADR-0140): the Owl list's answer, read once at start. Absent, nothing is deleted. */
  clearThreadsEnabled?: boolean
  /** What clearing did, as stable event names with a count or a reason's code. */
  clearLog?: (event: 'threads-cleared' | 'thread-clear-kept' | 'unsent-threads-removed', detail: string) => void
  /**
   * Keep main up to date (ADR-0142): the Owl list's answer, read once by the process owner, and its log of stable event
   * names. Absent fails closed, and a headless host builds none whatever it says.
   */
  keepMainCurrent?: { readonly log?: (event: MainCheckoutEvent) => void }
  /** The Owl list's answer for the iPhone's pull request sheet (#1281), read once. Absent fails closed. */
  pullRequestViewEnabled?: boolean
  /** The Owl list's answer for the iPhone's Agents view (ADR-0103), read once by the process owner. Absent fails closed. */
  agentsViewEnabled?: boolean
  /**
   * The Owl list's answer for Work across machines (ADR-0082), read once by the process owner. Absent fails closed: a
   * start names no machine or system, nothing reads where new workers start, the host does not report its projects'
   * origins, this machine's report is its host facts and running threads alone, no live load is sampled, and
   * list_machines shows none of it.
   */
  crossMachineEnabled?: boolean
  /**
   * A time of day as the user's computer writes it in the interface language main shows, for the words that say when a
   * check's snapshot was taken (#1312). Absent, as on a headless host, this machine's own default.
   */
  clockTime?: (at: Date) => string
  /** How a check installs packages first in the check worktree (#1312): `npm ci` under the user's Node by default; a test gives its own. */
  checkInstaller?: PackageInstaller
  /**
   * Where a headless host keeps the account copies its desktop sends (ADR-0205, amending ADR-0025), present only
   * where its own Owl answer turns on plugins. A desktop's own runtime has none: it holds the accounts themselves.
   */
  pluginAccountCopies?: PluginAccountCopyStore
  /** Asks a headless host's own gh who is signed in, for a paired desktop's Plugins page (ADR-0205). With `pluginAccountCopies`. */
  pluginGitHubSignIn?: () => Promise<GitHubSignIn>
  /** A headless host's shared spending for its Meshy copies (`plugin-meshy-spending`, ADR-0205). With `pluginAccountCopies`. */
  pluginMeshySpending?: PluginSpendingShare
  /** The same for its ElevenLabs copies (`plugin-elevenlabs-spending`, ADR-0205), in whole cents. With `pluginAccountCopies`. */
  pluginElevenLabsSpending?: PluginSpendingShare
  /** A headless host's 3D models, for a recorded desktop's window (the Meshy plan's ticket 6, part 2). */
  pluginMeshyModels?: HostModelViews
  /** A headless host's sounds, for a recorded desktop's window (the plugins plan's slice 12, part 4b). */
  pluginElevenLabsSounds?: HostSoundViews
  /**
   * A headless host runs delegation for its own threads (#1310) only where its own Owl answer turns on Work across
   * machines. It holds them to the desktop defaults the last desktop that still counts sent it, and to Ask for approval
   * when none counts. `counts` says whether a desktop is still paired here with an answers grant, read from the host's
   * pairing and policy records at every start. `roles` is the host's own Owl answer for worker roles: with it, a
   * delegation's kind of work starts on the desktop's roles.
   */
  hostDelegation?: { counts(clientId: string): boolean; roles: boolean; revoked?(clientId: string): boolean
    /** A paired, recorded desktop may narrow capacity even when it cannot answer permission requests. */
    capacityEligible?(clientId: string): boolean
    /** The desktop relay (#1316): a thread here delegates to other machines through a desktop that relays, while one is connected. */
    relay?: HostDelegationRelay
    /** A desktop's delegations here for threads on other machines (#1316 part 2), admitted as this host's own threads' are. */
    remote?: HostRemoteCallers }
  /**
   * The Owl list's answer for attaching any file (ADR-0131), read once by the process owner. With it the store keeps files
   * that are not images and the host lists `file-staging`. Absent fails closed: only the four image types are kept.
   */
  attachAnyFile?: boolean
  /** Images dropped on a question card go with the answer (ADR-0176): the `answer-images` Owl answer, read once at start. */
  answerImages?: boolean
  /** A chip pressed while a thread works is kept for its next turn (ADR-0192): the `next-turn-choice` Owl answer, read once at start. */
  nextTurnChoice?: boolean
  /**
   * Look for the agent runs this runtime's threads detach (#2476, ADR-0204). The desktop and the headless host turn it on;
   * tests and tools that run fake providers leave it off, so no test reads this computer's processes by accident.
   */
  detachedRuns?: boolean
  /**
   * The Owl list's answer for pictures in threads (ADR-0170), read once by the process owner. With it Claude Code and Codex
   * keep their tool results' pictures in the thread media store and the host answers `thread-media` reads. Absent fails
   * closed: nothing is captured.
   */
  inlineMedia?: boolean
  /**
   * Whether **Show every picture and video an agent makes** is on (ADR-0170, part 7), read at each picture and each turn: this computer's
   * Settings on the desktop. A headless host reads what its desktop last told it instead. Absent counts as on, its default.
   */
  showEveryAgentPicture?: () => boolean
  /** The store itself, when the process owner built it for providers of its own as well (the desktop's native fixtures). */
  threadMedia?: ThreadMediaStore
  /**
   * The copies of pictures phones ask for at a longest edge (`thread-media-edge`, ADR-0170's November 10 amendment), made
   * by the process owner: the desktop with Electron's image tools, a headless host in its picture worker (ADR-0203). Absent,
   * pictures are answered whole and `thread-media-edge` is not listed.
   */
  reducedPictures?: ReducedPictures
  /**
   * The Owl list's answer for next prompts (ADR-0132), read once by the process owner. Absent fails closed.
   * `nextPromptChanged` hears each change: the desktop tells its window, and a headless host its desktops (ADR-0173).
   * `nextPromptsWanted`, where given, is asked before each side call: a headless host asks only while a desktop that
   * wants them, with its own switch on, is connected.
   */
  nextPromptEnabled?: boolean
  nextPromptChanged?: (entry: NextPromptEntry) => void
  nextPromptsWanted?: () => boolean
  /**
   * The user's own model servers (ADR-0124), given to this computer's OpenCode at each process start. Present only while
   * the `own-model-servers` Owl answer is on; a headless host has none in this phase.
   */
  ownServers?: () => Promise<readonly OwnServer[]>
  /** Antigravity's sign-in and where its program is, read from Settings and the credential store before each start. */
  antigravity?: { readonly signIn?: () => Promise<AntigravitySignIn>; readonly lookup?: () => Promise<AntigravityLookup>
    /** An end-to-end run's fake `agy`, started in place of finding the real one. */
    readonly program?: { readonly executable: string; readonly args: readonly string[] } }
  claudeHistoryModulePath?: string
  credentials: ControlDependencies['credentials']
  settings: () => AppSettings
  /** What the short-writing switches read (ADR-0026). No key is needed: each thread's own provider writes. */
  writingSettings: () => Promise<AppSettings>
  historyEnabled: () => boolean
  observeActiveThread?: boolean
  openExternal: (url: string) => Promise<unknown>
  /** How this computer's own provider sign-ins find their clients (ADR-0200); the adapters' own lookup by default. An end-to-end run finds none, so no test starts a real client's sign-in. */
  signInCommand?: (provider: LocalSignInProvider) => Promise<SignInCommand | undefined>
  openThreadFolder?: ControlDependencies['openThreadFolder']
  authority?: ControlDependencies['authority']
  bindRequestDraftDecision?: ControlDependencies['bindRequestDraftDecision']
  logFailure?: ControlDependencies['logFailure']
  /** How a Claude settings change reached its CLI, as stable event names; never a model, a level or a mode. */
  claudeSettingsLog?: (event: ClaudeAdapterEvent) => void
  /** What happened to Sotto's Codex role files (#1042), as stable event names; never a path, a model or Codex's words. */
  codexLog?: (event: CodexAdapterEvent) => void
  missingAttachment?: ControlDependencies['missingAttachment']
  /** The headless host says so: it connects every signed-in provider at start and names itself in refusals (ADR-0036). */
  runsAs?: ControlDependencies['runsAs']
  /**
   * A headless host's threads that a move holds or moved away (#1178 part 3), whose worktrees no automatic cleanup removes.
   * The desktop keeps its own (`ThreadMoveService`).
   */
  keepsWorktree?: (threadId: string) => boolean
  /** Desktop design fixtures replace the whole provider boundary. */
  host?: ProviderHost
  /** Native process overrides keep tests on the production coordinator path. */
  providers?: Partial<Record<ActiveProviderId, NativeHost>>
  reasoner?: ControlDependencies['reasoner']
  /** A journey's stand-ins for the client update check and installer, and for where each client is (#480). */
  clients?: ControlDependencies['clients']
  locateClient?: ControlDependencies['locateClient']
  installedProviders?: ControlDependencies['installedProviders']
  /**
   * Git status the way T3 reads it: how often a project's origin may be fetched in the background, and
   * whether a window is in front to read for. Absent, thread records carry no Git status.
   */
  gitStatus?: { fetchIntervalMs: () => number; foreground?: () => boolean; visible?: () => boolean
    /** A scripted `gh` for a journey in the running app; development only. */
    ghStandIn?: { executable: string; args: readonly string[] }
    /** When GitHub's rate limit holds Sotto's questions back (#820), and what babysitting did (ADR-0061), as stable
     * event names; never gh's words, a pull request or a login. */
    log?: (event: GitHubRateLimitEvent | BabysitEvent | WatchedPullRequestEvent) => void }
  /** What the worktree cleanup (ADR-0041) may reach beyond the workspace: GitHub for the merged rule and Auto-settle
   * merged threads, and a log of stable event names. Without `pullRequestMerged` neither fires; the other rules read only the repository. */
  worktreeCleanup?: Pick<WorktreeCleanupDependencies, 'pullRequestMerged' | 'pullRequestState' | 'log'> & {
    /** GitHub's open pull requests' branches, which Clear settled threads after asks before a thread goes (ADR-0140). */
    readonly openPullRequestBranches?: (repositoryRoot: string, github?: SharedGitHub) => Promise<ReadonlySet<string>>
    /** The checks on the newest commit of a pull request's base branch, which Watcher asks once per GO MERGE (#2229). */
    readonly baseBranchChecks?: (url: string, github?: SharedGitHub) => Promise<BaseBranchChecks>
  }
  /**
   * Babysitting (ADR-0061). `agentTool` is the desktop's switch, read live: while it is on, this computer's Claude Code,
   * Codex and Grok Build threads have Sotto's pull request tools, so a wake-up tells the agent to stop with them. A
   * headless host has none, and its wake-ups say the user stops babysitting from the Pull request surface (decision 11).
   * `run` stands a test's scripted gh in for babysitting's reads alone.
   *
   * `retired` is the Owl list's answer for Restart stopped threads (ADR-0144), read once by the process owner: with it no
   * thread is babysat or offered the pull request tools, the switch is not read, the host does not list
   * `pull-request-babysit`, a babysitting wake-up saved in the queue is dropped at start, and the same reader follows the
   * pull requests of the threads Watcher watches, for Watcher alone. `run` stands in for that reader's reads too.
   */
  babysitting?: { agentTool?: () => boolean; run?: RunGitCommand; retired?: boolean }
}

/** The provider stack both Electron main and a plain Node host own. No client transport lives here. */
/**
 * Whether this runtime clears its settled threads on its own (ADR-0140 decision 7): only on Owl, and never as a headless
 * host. A host has no Settings to choose Clear settled threads after in, so the 30-day default read from its own file
 * would delete threads no one asked it to, whatever the desktop chose. A desktop's Delete thread… still reaches it.
 */
/** After a sign-in's connect: nothing when the provider is connected, else its own error, the command's, or that it did not confirm. */
function whyNotConnected(state: AgentState, provider: ProviderId): string | undefined {
  const status = state.host.providers?.find(item => item.id === provider)
  return status?.connection === 'connected' ? undefined : status?.error ?? state.error ?? 'It did not confirm the connection.'
}

export function clearsOnItsOwn(options: Pick<AgentRuntimeOptions, 'clearThreadsEnabled' | 'runsAs'>): boolean {
  return options.clearThreadsEnabled === true && options.runsAs !== 'headless-host'
}
export async function createAgentRuntime(options: AgentRuntimeOptions) {
  const { directory, credentials } = options
  // This machine's host facts: its operating system is read now, once; memory only when facts are asked for (#1031).
  // With Work across machines on, the first live load sample is taken now too, so the first ask reads over a window
  // without waiting (#1311); with it off, nothing is sampled and the report carries no load.
  const crossMachine = options.crossMachineEnabled === true
  const facts = new HostFactsSource()
  void facts.read().then(() => crossMachine ? facts.primeLoad() : undefined).catch(() => undefined)
  // Its threads and sends are read in place, after the load, as the report is answered, with Watcher's starts still on
  // their way to a thread here.
  const machineFacts = async (): Promise<HostMachineReport> => ({ ...await hostMachineReport(facts, (): MachineWork => ({ threads: agentControl.watcherSnapshot().threads, ...agentControl.watcherSendRecords(),
    ...crossMachine && watcher ? { startsNotYetSent: watcher.startsNotYetSent() } : {} }), crossMachine),
    ...workerAdmission ? { workerCeiling: workerAdmission.ceiling(THIS_COMPUTER), workerQueued: workerAdmission.waiting(THIS_COMPUTER) } : {} })
  const threadRegistry = options.host ? null : new ThreadRegistry(directory)
  // Restarting stopped threads (ADR-0144): the adapters that can tell a usage limit report it on the failed turn, only with it on.
  const restartStopped = options.restartStoppedThreads === true
  const limitStops = restartStopped ? { limitStops: true } : {}
  const requestedHolds = heldProvidersOption(options)
  const held = requestedHolds.has('pi') ? requestedHolds : new Set<ProviderId>([...requestedHolds, 'pi'])
  // A held provider's adapter is never built: its stand-in starts nothing and refuses in the provider's name.
  const adapter = (id: ProviderId, build: () => NativeHost): NativeHost => held.has(id) ? new HeldProviderHost(id) : build()
  // Pictures in threads (ADR-0170): one store for this runtime, built only with the Owl feature on.
  const threadMedia = options.host ? undefined : options.threadMedia ?? (options.inlineMedia === true ? new ThreadMediaStore(directory, { historyEnabled: options.historyEnabled }) : undefined)
  // An image the user asked an agent to generate is always captured; anything else only while the switch is on. A headless
  // host answers from what its desktop told it, kept further down, so this reads it when a picture comes.
  let showEveryAgentPicture: () => boolean = options.showEveryAgentPicture ?? (() => true)
  const showEvery = (): boolean => showEveryAgentPicture()
  const captureMedia = threadMedia ? agentCaptures(threadMedia, showEvery) : {}
  const providers: Partial<Record<ActiveProviderId, NativeHost>> = options.host ? {} : {
    codex: adapter('codex', () => options.providers?.codex ?? new CodexAppServerHost({ userDataPath: directory, usageEnabled: options.usageEnabled === true, markdownLinks: options.markdownSidePanel === true, ...limitStops, ...captureMedia, ...(options.codexLog ? { logEvent: options.codexLog } : {}) })),
    claude: adapter('claude', () => options.providers?.claude ?? new ClaudeStreamJsonHost({ userDataPath: directory, usageEnabled: options.usageEnabled === true, markdownLinks: options.markdownSidePanel === true, ...limitStops, ...captureMedia, ...(options.claudeHistoryModulePath ? { historyModulePath: options.claudeHistoryModulePath } : {}),
      ...(options.claudeSettingsLog ? { logEvent: options.claudeSettingsLog } : {}), ultracodeEffort: () => agentControl.configuration().claudeUltracodeEffort })),
    grok: adapter('grok', () => options.providers?.grok ?? new GrokAcpHost(directory, { usageEnabled: options.usageEnabled === true, markdownLinks: options.markdownSidePanel === true, ...limitStops, ...captureMedia })),
    devin: adapter('devin', () => options.providers?.devin ?? new DevinAcpHost(directory, captureMedia)),
    muse: adapter('muse', () => options.providers?.muse ?? new MuseMspHost(directory, { disableSandbox: () => agentControl.configuration().museDisableSandbox, usageEnabled: options.usageEnabled === true, ...limitStops })),
    // A desktop's OpenCode opens a sign-in page in the user's browser (#1104). A headless host's has no browser: a desktop signs
    // it in over the host connection and opens its pages itself (#1107).
    opencode: adapter('opencode', () => options.providers?.opencode ?? new OpenCodeHost(directory, options.runsAs === 'headless-host' ? { heldProviders: held, usageEnabled: options.usageEnabled === true } : { heldProviders: held, openExternal: options.openExternal, usageEnabled: options.usageEnabled === true,
      ...(options.ownServers ? { ownServers: options.ownServers } : {}) })),
    // Cursor runs with Sotto's own Cursor folder under this runtime's directory: user data, or a headless host's data (ADR-0128).
    cursor: adapter('cursor', () => options.providers?.cursor ?? new CursorAcpHost(directory, captureMedia)),
    // Antigravity runs with Sotto's own Gemini folder under this runtime's directory, as T3 Code keeps a profile of its own.
    antigravity: adapter('antigravity', () => options.providers?.antigravity ?? new AntigravityAcpHost(directory, { ...captureMedia, usageEnabled: options.usageEnabled === true,
      // The MCP servers the user set up for their own `agy` on this computer, handed to each thread beside Sotto's.
      userMcpConfig: antigravityUserMcpConfig(),
      ...(options.antigravity?.program ? { executable: options.antigravity.program.executable, executableArgs: options.antigravity.program.args } : {}),
      // The sign-in Settings chose, with the key from the credential store only for the two methods that take one (ADR-0212).
      signIn: options.antigravity?.signIn ?? (async () => {
        const configuration = agentControl.configuration(), method = configuration.antigravitySignInMethod
        const key = method === 'gemini-api-key' || method === 'agent-platform' ? credentials.get('antigravity') : ''
        return { method, ...(key ? { apiKey: key } : {}), ...(configuration.antigravityProject ? { project: configuration.antigravityProject } : {}),
          ...(configuration.antigravityLocation ? { location: configuration.antigravityLocation } : {}) }
      }),
      // Settings' binary path, then the `agy` Sotto downloaded under this directory, then `agy` on PATH (T3's order).
      lookup: async () => ({ managed: () => managedAntigravityExecutable(directory),
        ...(agentControl.configuration().antigravityBinaryPath ? { binaryPath: agentControl.configuration().antigravityBinaryPath } : {}), ...await options.antigravity?.lookup?.() }) })),
    // Hermes uses the account on the machine running the thread. The desktop also supplies its own model servers.
    hermes: adapter('hermes', () => options.providers?.hermes ?? new HermesAcpHost(directory, { heldProviders: held,
      ...captureMedia, ...(options.ownServers ? { servers: options.ownServers } : {}) })),
    // DeepSeek Harness runs only the user's own model servers, whose record is this computer's in this phase, so a
    // headless host holds it back as OpenCode was held before its hosts slice (ADR-0138).
    deepseek: adapter('deepseek', () => options.providers?.deepseek ?? (options.runsAs === 'headless-host' ? new HeldProviderHost('deepseek')
      : new DeepSeekAcpHost(directory, { heldProviders: held, ...captureMedia, ...(options.ownServers ? { servers: options.ownServers } : {}) }))),
  }
  const threadHosts: Record<ActiveProviderId, SottoThreadHost> | undefined = options.host ? undefined : {
    codex: new SottoThreadHost('codex', providers.codex!, threadRegistry!),
    claude: new SottoThreadHost('claude', providers.claude!, threadRegistry!),
    grok: new SottoThreadHost('grok', providers.grok!, threadRegistry!),
    devin: new SottoThreadHost('devin', providers.devin!, threadRegistry!),
    muse: new SottoThreadHost('muse', providers.muse!, threadRegistry!),
    opencode: new SottoThreadHost('opencode', providers.opencode!, threadRegistry!),
    cursor: new SottoThreadHost('cursor', providers.cursor!, threadRegistry!),
    antigravity: new SottoThreadHost('antigravity', providers.antigravity!, threadRegistry!),
    hermes: new SottoThreadHost('hermes', providers.hermes!, threadRegistry!),
    deepseek: new SottoThreadHost('deepseek', providers.deepseek!, threadRegistry!),
  }
  /** Every provider session this runtime's adapters hold, and what keeps each (#2398): the headless host's administrative read. */
  const heldSessions = (): HostHeldSession[] => threadHosts
    ? (Object.entries(threadHosts) as [ProviderId, SottoThreadHost][]).flatMap(([provider, host]) => host.heldThreadSessions().map(held => ({ provider, ...held })))
    : []
  // Each adapter says which of its sessions a detached run's mark names, under its Sotto thread (#2476).
  const detachedRuns = options.detachedRuns === true && threadHosts ? new DetachedRunWatch({ scan: scanProcesses, rootPid: process.pid,
    owner: (mark: RunMark) => { for (const host of Object.values(threadHosts!)) { const id = host.threadForRunMark(mark); if (id) return id } return undefined } }) : undefined
  const agentHost = new WorkspaceHost(options.host ?? new ConfiguredProviderHost({
    directory,
    hosts: threadHosts!,
    provider: () => agentControl.configuration().provider,
    enabledProviders: () => { const configuration = agentControl.configuration(); return configuration.enabledProviders ?? [configuration.provider] },
    threadProvider: threadId => threadRegistry?.byThread(threadId)?.provider,
  }), directory, { historyEnabled: options.historyEnabled, watcherEnabled: options.watcherEnabled ?? false,
    heldProviders: held, streamingPublishCostEnabled: options.streamingPublishCost ?? false, councilEnabled: options.councilEnabled ?? false, owletsEnabled: options.owletsEnabled === true })
  if (detachedRuns) agentHost.watchDetachedRuns(detachedRuns)
  const usage = options.usageEnabled === true ? new UsageService({ directory, host: agentHost,
    acceptedPromptIdentities: identities => agentHost.recordedUserMessages(identities) }) : undefined
  usage?.start()
  if (options.threadStartsEnabled === true) agentHost.allowThreadStarts()
  // The pictures and videos an agent shows when the user asks (ADR-0170, request-only), only with `inline-media` on.
  if (threadMedia) agentHost.keepShownMedia(threadMedia)
  // And what each turn writes in its folder, found when it ends, only while the switch is on (ADR-0170, part 7).
  if (threadMedia) agentHost.keepWrittenMedia(threadMedia, showEvery)
  if (options.crossMachineEnabled === true) agentHost.allowBringBack()
  // A check takes the machine's one check worktree for its repository and installs packages first when they changed (#1312).
  if (options.crossMachineEnabled === true) agentHost.allowCheckWorktrees(options.checkInstaller)
  agentHost.setWorkingCopyDefaults(projectId => options.settings().projectThreadWorkingCopyDefaults[projectId] ?? options.settings().threadWorkingCopyDefault)
  let gitStatus: GitStatusReader | undefined
  let gitHubRateLimit: GitHubRateLimit | undefined
  let gitHubHosts: GitHubHosts | undefined
  /** How Git and gh are run; only a journey's stand-in changes it. */
  let gitRun: RunGitCommand | undefined
  if (options.gitStatus) {
    const { fetchIntervalMs, foreground, visible, ghStandIn, log } = options.gitStatus
    if (ghStandIn) gitRun = runWithGhStandIn(ghStandIn)
    // One rate limit for the process: the status reader and the Pull request surface spend the same gh sign-in's points.
    gitHubRateLimit = new GitHubRateLimit(log ? { log } : {})
    // One answer, too, to which hosts gh asks as GitHub, so `gh auth status` and `ssh -G` run once for everything that asks.
    gitHubHosts = new GitHubHosts({ run: gitRun ?? runGitStatusCommand })
    gitStatus = new GitStatusReader({ fetchIntervalMs, rateLimit: gitHubRateLimit, hosts: gitHubHosts, ...(gitRun ? { run: gitRun } : {}) })
    // Automatically pull is read at every remote read, so turning it on or off applies without a restart on the desktop.
    agentHost.setGitStatus(gitStatus, { pollIntervalMs: fetchIntervalMs, autoPull: () => options.settings().gitAutoPull, ...(foreground ? { foreground } : {}), ...(visible ? { visible } : {}) })
  }
  // Sotto's own short writing (ADR-0026): thread titles, branch names, commit and pull request drafts, each a
  // side call to the thread's own provider client. A design fixture host offers none, so its titles stay the stand-in.
  const shortTextWriter = new ShortTextWriter({
    write: (threadId, prompt, signal) => agentHost.writeShortText(threadId, prompt, signal),
    onFailure: failure => options.logFailure?.('short-writing-failed', `${failure.purpose} ${failure.reason}`),
  })
  agentHost.setBranchNameWriter(threadBranchWriter(shortTextWriter, options.writingSettings))
  // T3's Git actions (ADR-0027): the commit message and pull request text are the same side calls the forms use.
  const gitActions = gitStatus ? new GitActions({ status: gitStatus, ...(gitRun ? { run: gitRun } : {}), ...(gitHubHosts ? { hosts: gitHubHosts } : {}),
    writeCommitMessage: commitMessageWriter(shortTextWriter, options.writingSettings),
    writePullRequestText: pullRequestTextWriter(shortTextWriter, options.writingSettings),
    followPullRequestTemplates: async () => (await options.writingSettings()).followPullRequestTemplates }) : undefined
  if (gitActions) agentHost.setGitActions(gitActions)
  // Keep main up to date (ADR-0142): this computer's own projects, every 15 minutes and when a pull request merges. A
  // headless host's projects wait for a follow-up that carries the line to its clients.
  const mainCheckout = options.keepMainCurrent && options.runsAs !== 'headless-host' && gitStatus && gitActions
    ? new MainCheckoutKeeper({ host: agentHost, status: gitStatus, actions: gitActions, directory, ...(gitRun ? { run: gitRun } : {}),
      ...(options.keepMainCurrent.log ? { log: options.keepMainCurrent.log } : {}),
      enabled: projectId => {
        const settings = options.settings()
        const own = settings.projectKeepMainCurrent[projectId]
        return own === undefined ? settings.keepMainCurrent : own === 'on'
      } }) : undefined
  if (mainCheckout) agentHost.onPullRequestMerged(url => mainCheckout.pullRequestMerged(url))
  // The branch's pull request as a Tools surface (ADR-0027): read and acted on through the same gh.
  if (gitStatus) agentHost.setGitPullRequests(new GitPullRequests({ ...(gitRun ? { run: gitRun } : {}), ...(gitHubRateLimit ? { rateLimit: gitHubRateLimit } : {}), ...(gitHubHosts ? { hosts: gitHubHosts } : {}) }))
  const turns = new TurnRecorder({ directory, resolveSession: id => { const binding = threadRegistry?.byThread(id); return binding ? { provider: binding.provider, sessionId: binding.sessionId } : undefined },
  })
  const reasoner = options.reasoner ?? new ConfiguredAgentReasoner({
      claude: new ClaudeSubscriptionClient(join(directory, 'reasoning', 'claude')),
      codex: new CodexSubscriptionClient(join(directory, 'reasoning', 'codex')),
      grok: new GrokSubscriptionClient(join(directory, 'reasoning', 'grok')),
    })
  // Next prompts (ADR-0132, ADR-0173): when a turn ends, or a new thread is first shown, the thread's own provider is asked on
  // the side what the user will type next. Built for the threads this process runs, on a desktop and on a headless host,
  // while the Owl feature is on; the switch is read for every ask.
  const nextPromptListeners = new Set<(entry: NextPromptEntry) => void>()
  const nextPromptGate = <Input>(write: (threadId: string, input: Input, signal?: AbortSignal) => Promise<string | null>) =>
    (threadId: string, input: Input, signal: AbortSignal): Promise<string | null> => options.nextPromptsWanted?.() === false ? Promise.resolve(null) : write(threadId, input, signal)
  const nextPrompts = options.nextPromptEnabled === true && !options.host ? new NextPrompts({
    write: nextPromptGate(nextPromptWriter(shortTextWriter, options.writingSettings)),
    writeOpening: nextPromptGate(nextPromptOpeningWriter(shortTextWriter, options.writingSettings)),
    project: thread => nextPromptProject(thread, agentControl.liveHost(), gitRun ?? runGitStatusCommand),
    asking: () => options.nextPromptsWanted?.() !== false && options.settings().nextPromptSuggestions,
    thread: id => agentControl.liveThread(id),
    history: thread => agentControl.threadHistory(thread),
    historyEnabled: options.historyEnabled,
    publish: entry => { options.nextPromptChanged?.(entry); for (const listener of [...nextPromptListeners]) listener(entry) },
    log: event => options.logFailure?.('next-prompt-failed', event === 'next-prompt-failed error' ? 'failed' : 'unreadable'),
  }) : undefined
  // Restart stopped threads retires babysitting (ADR-0144): then no thread has Sotto's pull request tools, and the
  // switch that offers them is never read.
  const babysittingRetired = options.babysitting?.retired === true
  const babysitTool = (threadId: string): boolean => !babysittingRetired && options.babysitting?.agentTool?.() === true && agentHost.admitsBabysitting(threadId)
  const agentControl: AgentControl = new AgentControl({
    directory, host: agentHost, credentials, turns, threadSnoozeEnabled: options.threadSnoozeEnabled === true, dynamicThreadsEnabled: options.dynamicThreadsEnabled === true, modelRouterEnabled: options.modelRouterEnabled === true, owletsEnabled: options.owletsEnabled === true, modelRouter: () => options.settings().modelRouter, ...(options.modelRouterLog ? { modelRouterLog: options.modelRouterLog } : {}), watcherEnabled: options.watcherEnabled ?? false,
    heldProviders: held, streamingPublishCost: options.streamingPublishCost ?? false, ...(usage ? { usage } : {}),
    ...(restartStopped ? { restartStoppedThreads: true } : {}),
    ...(options.threadStartsEnabled === true ? { threadStartsEnabled: true } : {}),
    ...(options.clearThreadsEnabled === true ? { clearThreadsEnabled: true } : {}),
    ...(babysittingRetired ? { babysittingRetired: true } : {}),
    ...(options.clearLog ? { logClear: options.clearLog } : {}),
    historyEnabled: options.historyEnabled,
    ...(options.observeActiveThread === undefined ? {} : { observeActiveThread: options.observeActiveThread }),
    ...(options.authority ? { authority: options.authority } : {}),
    ...(options.openThreadFolder ? { openThreadFolder: options.openThreadFolder } : {}),
    reclaimAfterSettle: threadId => agentHost.reclaimThreadWorktree(threadId, {
      automatic: true, stillEligible: thread => worktreeCleanup.canReclaimOnSettle(thread),
    }),
    ...(options.bindRequestDraftDecision ? { bindRequestDraftDecision: options.bindRequestDraftDecision } : {}),
    ...(options.logFailure ? { logFailure: options.logFailure } : {}),
    ...(options.missingAttachment ? { missingAttachment: options.missingAttachment } : {}),
    ...(options.attachAnyFile === true ? { attachAnyFile: true } : {}),
    ...(options.answerImages === true ? { answerImages: true } : {}),
    ...(options.nextTurnChoice === true ? { nextTurnChoice: true } : {}),
    ...(threadMedia ? { threadMedia } : {}),
    ...(options.runsAs ? { runsAs: options.runsAs } : {}),
    ...(options.clients ? { clients: options.clients } : {}),
    // Antigravity's lookup also asks for the copy Sotto downloaded under this directory.
    locateClient: options.locateClient ?? (provider => locateClient(provider, { antigravityDirectory: directory, antigravityBinaryPath: agentControl.configuration().antigravityBinaryPath })),
    ...(options.installedProviders ? { installedProviders: async () => withAntigravityBinaryPath(await options.installedProviders!(), agentControl.configuration().antigravityBinaryPath) } : {}),
    writeThreadTitle: threadTitleWriter(shortTextWriter, options.writingSettings),
    writeCommandSummary: commandSummaryWriter(shortTextWriter, options.writingSettings),
    writeFirstMessageTitle: firstMessageTitleWriter(options.writingSettings),
    ...(nextPrompts ? { nextPrompts } : {}),
    reasoner,
  })
  let watcherTools: WatcherToolServer | undefined
  // Delegation between threads (ADR-0081): this computer's threads, and a headless host's own threads where its Owl answer
  // turns on Work across machines (#1310), each on its own machine, with its own tool tokens.
  let delegation: DelegationService | undefined
  /** Its record (ADR-0191 decision 9): Dynamic threads' pieces counted per model, on this computer only. */
  let dynamicRecord: DynamicRecord | undefined
  let delegationRelay: DesktopDelegationRelay | undefined
  let delegationRemote: DesktopRemoteDelegations | undefined
  const hostDelegation = options.runsAs === 'headless-host' && options.crossMachineEnabled === true ? options.hostDelegation : undefined
  // The desktop defaults a desktop sent this host: the only new-thread default and roles its delegations use.
  const desktopDefaults = hostDelegation ? new DesktopDefaultsStore(directory) : undefined
  // What a desktop said of **Show every picture and video an agent makes**: it reaches this host's captures as a setting, grants nothing.
  if (desktopDefaults && hostDelegation) {
    const eligible = hostDelegation.capacityEligible ?? hostDelegation.counts
    showEveryAgentPicture = () => desktopDefaults.showEveryAgentPicture(eligible)
  }
  // Worker roles (#1041): Settings are read only when a start or a delegation asks for its role.
  const roles = options.workerRolesEnabled === true ? { roles: () => options.settings().workerRoles } : {}
  // Each provider's own sub-agents follow them too (#1042): the table is read when a thread on this computer launches,
  // and offered again when Settings change. A headless host's threads start concretely, as their workers do.
  const workerRoles = options.workerRolesEnabled === true && options.runsAs !== 'headless-host'
    ? new WorkerRoles(() => subagentRoleTable(options.settings().workerRoles, agentControl.watcherSnapshot().models)) : undefined
  // Your note is read from Settings each time a Dynamic session starts or a send asks whether it changed (ADR-0191).
  if (options.dynamicThreadsEnabled === true) agentHost.allowDynamicThreads(() => options.settings().dynamicThreads.note)
  if (workerRoles) agentHost.useWorkerRoles(workerRoles)
  // Work across machines (#1032): only the desktop places starts, so only its Watcher reads where new workers start. Every
  // host that has it on, the desktop's own included, reports its projects' origins.
  // Starting a worker from a thread's branch (#1033) moves that branch first: only the desktop places starts, so only it
  // moves branches, asked once here with the Owl answer. Its own bundles wait in its data folder while they cross.
  // The mover reaches hosts through Watcher's view of them, which exists only once Watcher is made below.
  const moving: { watcher?: WatcherService | undefined } = {}
  // One set of bundles per data folder: a headless host's socket moves use these too, so its records have one writer.
  const branchBundles = crossMachine ? new BranchBundles({ stagingDirectory: join(directory, 'branch-moves'), recordsPath: join(directory, 'branch-moves.json') }) : undefined
  const branchMoves = branchBundles ? desktopBranchMoves(options.runsAs !== 'headless-host', {
    bundles: branchBundles, folders: foldersOfSnapshot(() => agentControl.watcherSnapshot()), host: hostId => moving.watcher?.branchMoveHost(hostId),
    hostName: hostId => moving.watcher?.machineName(hostId) ?? 'That machine' }) : undefined
  // A headless host's own threads start from their branch on this machine, and let go of a branch a desktop landed here
  // for a start that never ran (#1316 part 2). Only this machine's folders: it reaches no other machine.
  const hostBranchMoves = branchBundles && options.runsAs === 'headless-host'
    ? new DesktopBranchMoves({ bundles: branchBundles, folders: foldersOfSnapshot(() => agentControl.watcherSnapshot()), host: () => undefined, hostName: () => 'That machine' }) : undefined
  // One check queue per machine (#1312): this machine's delegations and Watcher's starts marked as checks wait in the same
  // one, in the order asked. On the desktop it is This computer's; on a headless host, the host's own, which the desktop's
  // Watcher starts there share with the host's own delegations. Only while Work across machines is on. A host names itself
  // as its relay's away words do (#1316): by the name the desktop saved for it, and its own machine name until one is sent.
  const relayed = options.runsAs === 'headless-host' ? options.hostDelegation?.relay : undefined
  const checks = crossMachine ? new CheckQueue(options.runsAs !== 'headless-host' ? 'This computer'
    : () => relayed?.hereName() ?? (hostname().trim().slice(0, 64) || 'this machine')) : undefined
  const workerCeiling = (machine: string): number => {
    const local = machine === THIS_COMPUTER || machine === agentControl.hostId()
    const own = workerMachineCeiling(options.settings(), local ? THIS_COMPUTER : machine)
    return local && desktopDefaults && hostDelegation ? Math.min(own, desktopDefaults.workerCeiling(hostDelegation.capacityEligible ?? hostDelegation.counts)) : own
  }
  const workerAdmission = options.workerSwarmsEnabled ? new WorkerAdmission({
    ceiling: workerCeiling,
    working: machine => {
      const threads = machine === THIS_COMPUTER || machine === agentControl.hostId()
        ? agentControl.watcherSnapshot().threads : moving.watcher?.machineThreads(machine) ?? []
      return new Set(threads.filter(thread => thread.kind !== 'watcher' && thread.kind !== 'watcher-history' && isThreadTurnRunning(thread)).map(thread => thread.id))
    },
  }) : undefined
  const admissionOff = workerAdmission ? agentControl.subscribe(() => workerAdmission.refresh()) : undefined
  // A machine with no copy of a start's project gets one (#1690): This computer's set up by the desktop, a host's by the
  // host, each through its own coordinator. Sotto's own data folder, where Watcher works, never says where projects go.
  const projectCopies = crossMachine ? new ProjectCopies({ projects: () => agentControl.watcherSnapshot().projects, projectsDirectory: () => agentControl.projectsDirectory(),
    home: homedir(), ownFolder: directory, addProject: (title, path) => agentControl.addProjectForPlacement(title, path) }) : undefined
  const placing = crossMachine && options.runsAs !== 'headless-host'
    ? { workerMachine: () => options.settings().newWorkerMachine, projectOrigins: () => readProjectOrigins(agentControl.watcherSnapshot().projects),
      ...projectCopies ? { setUpProject: (request: ProjectSetupRequest) => projectCopies.setUp(request) } : {},
      ...branchMoves ? { branchMoves } : {} } : {}
  const pullRequestState = options.worktreeCleanup?.pullRequestState, baseBranchChecks = options.worktreeCleanup?.baseBranchChecks
  const github = gitHubRateLimit && gitHubHosts ? { rateLimit: gitHubRateLimit, hosts: gitHubHosts } : undefined
  const watcher = moving.watcher = options.watcherEnabled === true
    ? new WatcherService({ directory, control: agentControl, host: agentHost, ...options.teams ? { teamMessageGoing: () => options.teams!.userMessageGoing() } : {}, historyEnabled: options.historyEnabled, streamingPublishCost: options.streamingPublishCost === true,
      workerHost: options.runsAs === 'headless-host', ...options.desktopHostIdOf ? { desktopHostIdOf: options.desktopHostIdOf } : {}, revoke: id => watcherTools?.revoke(id), machineFacts, crossMachine, ...options.clockTime ? { clockTime: options.clockTime } : {},
      settleWithoutAsking: () => options.settings().watcherSettlesFinishedThreads, ...restartStopped ? { holdNews: true } : {}, ...pullRequestState && github ? { pullRequestState: (url: string) => pullRequestState(url, github) } : {},
      ...baseBranchChecks && github ? { baseBranchChecks: (url: string) => baseBranchChecks(url, github) } : {}, ...babysittingRetired ? { babysittingRetired: true } : {}, compactAt: () => options.settings().watcherCompactAtTokens,
      ...roles, ...placing,
      ...workerAdmission ? { swarms: { admission: workerAdmission, service: () => delegation,
        ceiling: workerCeiling } } : {},
      // The desktop's Watcher queues checks where it moves branches; a host's, for the desktop's starts marked as checks.
      ...checks && ('branchMoves' in placing || options.runsAs === 'headless-host') ? { checks } : {} }) : undefined
  if (options.delegationEnabled === true && options.runsAs !== 'headless-host') {
    agentHost.enableDelegation()
    // A delegating thread lists and names machines through Watcher's own reads (#1032), so only while Watcher runs too.
    const placingWatcher = 'workerMachine' in placing ? watcher : undefined
    // The desktop relay (#1316): a host's threads delegate to This computer through this desktop, placed as its own are.
    if (placingWatcher) {
      // This computer's delegations start threads on its paired hosts too (#1316 part 2), each admitted there by that host.
      // A branch landed on a host for a start an exact read proves never made is let go of there (#1316 part 2).
      delegationRemote = new DesktopRemoteDelegations(directory, { machineName: hostId => placingWatcher.machineName(hostId),
        localHostId: () => agentControl.hostId(),
        ...branchMoves ? { letGo: async landed => { const here = agentControl.hostId(); if (here) await branchMoves.forget({ ...landed, here }) } } : {} })
      const remoteStarts = delegationRemote
      placingWatcher.useDelegationStarts(hostId => remoteStarts.pendingStarts(hostId))
      delegationRelay = new DesktopDelegationRelay(directory, { placement: placingWatcher, localHostId: () => agentControl.hostId(), elsewhere: true })
    }
    const relaying = delegationRelay, remote = delegationRemote
    if (options.dynamicThreadsEnabled === true) { dynamicRecord = new DynamicRecord(directory, () => threadTokensOf(agentControl.watcherSnapshot().threads)) }
    const record = dynamicRecord
    delegation = new DelegationService({ directory, control: agentControl, host: agentHost, historyEnabled: options.historyEnabled, ...watcher ? { watcherSent: (threadId: string, messageId: string) => watcher.sentToThread(threadId, messageId) } : {},
      ...options.dynamicThreadsEnabled === true ? { dynamicThreads: () => options.settings().dynamicThreads, providerLimits: async (provider: ProviderId) => agentHost.readProviderQuota?.(provider, true, true), ...record ? { record } : {} } : {},
      ...workerAdmission ? { swarms: { admission: workerAdmission, changed: swarm => {
        const ids = [swarm.leadThreadId, ...swarm.members.map(member => member.threadId)].filter((id): id is string => id !== undefined)
        agentControl.swarmsChanged(ids)
        if (swarm.leadThreadId) {
          const row = delegation?.swarmForThread(swarm.leadThreadId)
          const hostId = agentControl.hostId()
          if (row && hostId) watcher?.wakes.swarmProgress({ hostId, threadId: swarm.leadThreadId }, row)
        }
      } } } : {},
      tool: threadId => babysitTool(threadId), ...roles,
      ...placingWatcher ? { machines: { list: () => placingWatcher.machines(), place: (ask, project, setting) => placingWatcher.placement(ask, project, setting),
        name: hostId => placingWatcher.machineName(hostId), setting: () => options.settings().newWorkerMachine } } : {},
      // Offered with the machines, as the tool server offers from_my_branch and test_run only with them (#1033). This
      // computer's checks run one at a time, in the order asked (#1312), and the window's row of one quotes its reply's
      // first line and reads the rest on a press (Zach's pick C, October 28, 2026).
      ...placingWatcher && branchMoves && checks ? { branchMoves, checks, checkReplies: true, ...options.clockTime ? { clockTime: options.clockTime } : {} } : {},
      // A delegated thread's own worktree is made from the delegating thread's branch, so it can bring changes back (#1030).
      ...crossMachine ? { bringBack: true } : {},
      ...remote ? { remote } : {},
      ...relaying ? { relayedCallers: { caller: (threadId: string) => relaying.caller(threadId), tell: (threadId: string, news: DelegationNews, replies: readonly RelayedReply[]) => relaying.tell(threadId, news, replies) } } : {} })
    relaying?.useDelegation(delegation)
  } else if (hostDelegation && desktopDefaults) {
    agentHost.enableDelegation()
    // A thread here delegates on this machine alone until #1316. Its ceiling and roles are the desktop's, never this host's
    // own stored defaults; the four-prompt budget and the warning above ten are this machine's.
    const defaults = desktopDefaults
    delegation = new DelegationService({ directory, control: agentControl, host: agentHost, historyEnabled: options.historyEnabled, ...watcher ? { watcherSent: (threadId: string, messageId: string) => watcher.sentToThread(threadId, messageId) } : {},
      ...workerAdmission ? { swarms: { admission: workerAdmission, changed: swarm => {
        const ids = [swarm.leadThreadId, ...swarm.members.map(member => member.threadId)].filter((id): id is string => id !== undefined)
        agentControl.swarmsChanged(ids)
        if (swarm.leadThreadId) {
          const row = delegation?.swarmForThread(swarm.leadThreadId)
          const hostId = agentControl.hostId()
          if (row && hostId) watcher?.wakes.swarmProgress({ hostId, threadId: swarm.leadThreadId }, row)
        }
      } } } : {},
      newThreadCeiling: () => defaults.ceiling(clientId => hostDelegation.counts(clientId), clientId => hostDelegation.revoked?.(clientId) === true),
      ...hostDelegation.roles ? { roles: () => defaults.roles(clientId => hostDelegation.counts(clientId)) } : {},
      warning: count => machineWorkingThreadsWarning(count, 'this machine'),
      // A check here waits in this host's own queue, shared with the desktop's Watcher starts on it (#1312). A thread here
      // starts from its branch on this machine, and a branch the desktop landed here for a start is let go if it never runs.
      ...checks ? { checks } : {}, ...hostBranchMoves && checks ? { branchMoves: hostBranchMoves, ...options.clockTime ? { clockTime: options.clockTime } : {} } : {},
      ...hostDelegation.relay ? { relay: hostDelegation.relay } : {},
      // A thread on another machine that delegates here through the desktop (#1316 part 2) is admitted as one of this host's own.
      ...hostDelegation.remote ? { relayedCallers: hostDelegation.remote, hereName: () => relayed?.hereName() ?? (hostname().trim().slice(0, 64) || 'this machine') } : {},
      machines: hostDelegationMachines(() => agentControl.hostId(), facts, () => agentControl.watcherSnapshot().threads, hostDelegation.relay,
        workerAdmission ? () => ({ workerCeiling: workerAdmission.ceiling(THIS_COMPUTER), workerQueued: workerAdmission.waiting(THIS_COMPUTER) }) : undefined) })
  }
  if (workerAdmission && delegation) agentHost.useSwarmSettlements(id => delegation?.canSettle(id) ?? true)
  if (workerAdmission && delegation) agentControl.useSwarms(id => {
    const row = delegation?.swarmForThread(id)
    if (!row) return undefined
    const { threadId: _threadId, ...view } = row
    void _threadId
    return view
  })
  if (delegation && hostDelegation?.remote) hostDelegation.remote.useDelegation(delegation)
  // A cleared thread's finished delegations and links go with it (ADR-0140 decision 4), on the desktop and on a host alike.
  if (delegation) {
    const record = delegation
    agentControl.onThreadsDeleted(threadIds => { void record.forgetThreads(new Set(threadIds)) })
  }
  // Parent-to-parent thread coordination (ADR-0216): local top-level parent threads discover, read, and message each other
  // through `sotto_coordinate`, on both desktop and headless host when the Owl feature is on.
  const threadCoordination = options.parentCoordinationEnabled === true
    ? new ThreadCoordinationService({ directory, control: agentControl, host: agentHost, historyEnabled: options.historyEnabled })
    : undefined
  if (threadCoordination) {
    const coordination = threadCoordination
    agentControl.onThreadsDeleted(threadIds => { void coordination.forgetThreads(new Set(threadIds)) })
  }
  // Continuing a thread on another provider (ADR-0089): the desktop's own threads only, so a headless host builds none.
  const continuation = options.continueEnabled === true && options.runsAs !== 'headless-host'
    ? new ContinueService({ control: agentControl, host: agentHost }) : undefined
  // Moving threads between machines (#1178, ADR-0105 decision 7): only the desktop moves threads, where Work
  // across machines is on and its Watcher runs, since moves reach machines and carry watches through Watcher. Every move
  // under way fences its source as its record is read, before any window or send can reach it.
  // A host's thread moves too (part 3): to another host through this desktop, or here, where this desktop makes the thread
  // as a host does (`HostThreadMoves`), answering for itself, with its own record of those moves.
  const movesHere = crossMachine && options.runsAs !== 'headless-host' && watcher && branchMoves
    ? new HostThreadMoves(directory, { control: agentControl, workspace: agentHost, mayAnswer: () => true, file: 'thread-moves-here.json' }) : undefined
  const thisComputer = desktopWindowClient()
  const threadMoves = crossMachine && options.runsAs !== 'headless-host' && watcher && branchMoves
    ? new ThreadMoveService(directory, { control: agentControl, workspace: agentHost, branches: branchMoves, watch: watcher,
      news: move => watcher.wakes.threadMoved(move), ...delegation ? { delegations: delegation } : {},
      ...movesHere ? { here: { supportsThreadMove: true, supportsThreadMoveKeep: true, threadMove: request => movesHere.handle(request, thisComputer) } } : {} }) : undefined
  // A run that does not move threads, stable among them, still reads the record and keeps every move not finished fenced,
  // and its worktree kept: that thread may already work on another machine. Nothing steps, and nothing is shown.
  let heldMoves: Awaited<ReturnType<typeof holdUnfinishedMoves>> | undefined
  // A deleted thread keeps no worktree, so its move lets go of it (ADR-0140 decision 4).
  if (threadMoves) agentControl.onThreadsDeleted(threadIds => { threadMoves.forgetThreads(new Set(threadIds)) })
  if (watcher) {
    agentHost.setWatcherPrObserver(read => watcher.pullRequestObserved(read))
    if (options.runsAs !== 'headless-host') { watcherTools = new WatcherToolServer(watcher, { roles: options.workerRolesEnabled === true, machines: crossMachine, pullRequestNews: babysittingRetired, swarms: options.workerSwarmsEnabled === true, markdownLinks: options.markdownSidePanel === true, ...threadMoves ? { moves: threadMoves } : {}, ...options.teams ? { teams: options.teams } : {} }); agentHost.useWatcherTools(watcherTools) }
  }
  agentHost.setPendingThreadWork(threadId => agentControl.hasPendingThreadWork(threadId), threadId => agentControl.pendingThreadWorkReason(threadId))
  // Reclaims worktrees only under the rules the user turned on (ADR-0041); every rule starts off. The desktop's
  // local host and a headless host both own worktrees, so both get it. Its owner starts it once the owner's own
  // checks are wired (the desktop's open terminals), and close drains it before anything it asks is closed.
  // Auto-settle merged threads rides the same sweep: it asks GitHub the way the merged rule does, on the same hour.
  // The merged check spends the same sign-in's points as the status reader, and asks as its timer does (#820).
  const merged = options.worktreeCleanup?.pullRequestMerged
  const openPullRequests = options.worktreeCleanup?.openPullRequestBranches
  // Clear settled threads after (ADR-0140) rides the same hour, on the computer whose setting it is, and only on Owl:
  // never a headless host's, which has no Settings to choose it in (clearsOnItsOwn).
  const worktreeCleanup = new WorktreeCleanup({ host: agentHost, rules: () => options.settings().worktreeCleanup,
    autoSettleMerged: () => options.settings().autoSettleMergedThreads, ...options.worktreeCleanup,
    // A thread Watcher watches is Watcher's to settle (October 29, 2026).
    ...watcher ? { watched: (threadId: string) => { const hostId = agentControl.hostId(); return Boolean(hostId && watcher.watches({ hostId, threadId })) } } : {},
    removeUnsentThreads: () => agentControl.removeUnsentThreads(),
    // A move's source keeps its worktree, whatever the rules say (Zach, October 21, 2026).
    ...threadMoves || options.runsAs !== 'headless-host' ? { keeps: (threadId: string) => (threadMoves ?? heldMoves)?.keepsWorktree(threadId) ?? true } : options.keepsWorktree ? { keeps: options.keepsWorktree } : {},
    ...clearsOnItsOwn(options) ? { clearSettledThreads: { afterDays: () => options.settings().clearSettledThreadsAfterDays,
      clear: (days: number, keep?: (thread: AgentThread) => Promise<ThreadClearKeptReason | null>) => agentControl.clearSettledThreads(days, keep) } } : {},
    ...merged && github ? { pullRequestMerged: (repositoryRoot: string, branch: string) => merged(repositoryRoot, branch, github) } : {},
    ...pullRequestState && github ? { pullRequestState: (url: string) => pullRequestState(url, github) } : {},
    ...openPullRequests && github ? { openPullRequestBranches: (repositoryRoot: string) => openPullRequests(repositoryRoot, github) } : {} })
  // Antigravity native `/swarm` board reader (ADR-0223): read-only access to Sotto's own Antigravity app-data folder
  // plus live ACP fallback, gated by `antigravity-swarm-board` and never running on the update path.
  const antigravitySwarmSession = async (threadId: string) => {
    const binding = threadRegistry?.byThread(threadId)
    if (!binding || binding.provider !== 'antigravity') return undefined
    const provider = providers.antigravity as { swarmSessionInfo?(id: string): Promise<{ readonly appData: string; readonly conversationId?: string | undefined } | undefined> } | undefined
    return provider?.swarmSessionInfo ? provider.swarmSessionInfo(binding.sessionId) : undefined
  }
  const antigravitySwarm = options.antigravitySwarmBoardEnabled === true ? {
    read: async (request: { threadId: string }) => {
      const binding = threadRegistry?.byThread(request.threadId)
      if (!binding || binding.provider !== 'antigravity') return emptyAntigravitySwarmBoard(request.threadId)
      const session = await antigravitySwarmSession(request.threadId)
      const detail = agentControl.threadDetail(request.threadId)
      const threadStatus = agentControl.liveThread(request.threadId)?.status
      return readAntigravitySwarmBoard({
        threadId: request.threadId,
        appData: session?.appData,
        conversationId: session?.conversationId,
        activities: detail?.activities,
        threadStatus,
      })
    },
    image: async (request: { threadId: string; screenshotId: string }) => {
      const session = await antigravitySwarmSession(request.threadId)
      if (!session?.appData || !session.conversationId) return null
      return readAntigravitySwarmImage(session.appData, session.conversationId, request.screenshotId)
    },
  } : undefined
  // A paired client's Files, Changes and Agents for this host's threads (ADR-0025, October 5 amendment): reads only, over
  // the same working copies the desktop's own tools resolve. The headless host and the desktop's phone listener serve them.
  const toolReads = threadToolReads({ resolveBinding: threadId => agentControl.filesBinding(threadId), subagents: agentHost, ...(antigravitySwarm ? { antigravitySwarm } : {}) })
  if (options.browserTools) agentHost.useBrowserTools(options.browserTools(threadId => agentControl.filesBinding(threadId)))
  // Babysitting (ADR-0061): the thread's host reads each babysat pull request every two minutes, whether or not a
  // window is in front, and hands each thread its news as a wake-up through the thread's own send path (decision 8).
  // A quiet ending takes back what a waiting wake-up said of that pull request (decision 9). An ending on its own, or the
  // switch's, is kept on the thread's record with why, for the Pull request surface to say (#825).
  const deliverWakeUp: BabysitDeliver = (threadId, news) => agentControl.deliverWakeUp(threadId, news, { tool: babysitTool(threadId) })
  const QUIET_ENDINGS: ReadonlySet<BabysitEndReason> = new Set(['stopped-by-agent', 'stopped-by-user', 'switched-off', 'settled', 'archived', 'unlinked', 'forgotten'])
  const SAID_ENDINGS: ReadonlySet<BabysitEndReason> = new Set(babysitEndedReasonSchema.options)
  const babysitRun = options.babysitting?.run ?? gitRun
  const babysitter = gitHubRateLimit && options.gitStatus && !babysittingRetired ? new Babysitter({ store: agentHost, deliver: deliverWakeUp, rateLimit: gitHubRateLimit,
    // Each read also brings the threads' links to that pull request to the state GitHub gave (#1147).
    observed: (read: PullRequestObservation) => {
      watcher?.pullRequestObserved(read)
      agentHost.notePullRequestState(read)
      if (read.state === 'merged') mainCheckout?.pullRequestMerged(read.url)
    },
    ...(babysitRun ? { run: babysitRun } : {}), ...(options.gitStatus.log ? { log: options.gitStatus.log } : {}),
    ended: async (threadId, url, reason) => {
      if (reason === 'merged') mainCheckout?.pullRequestMerged(url)
      if (SAID_ENDINGS.has(reason)) await agentHost.recordBabysitEnded(threadId, url, reason as BabysitEndedReason).catch(() => undefined)
      if (QUIET_ENDINGS.has(reason)) await agentControl.withdrawWakeUp(threadId, url, { tool: babysitTool(threadId) }).catch(() => undefined)
    } }) : undefined
  // A part of a wake-up may go only while the babysitting it is news of still stands, and an agent's only while the
  // switch is on, a last one included; a user's last wake-up for an ending goes. Asked as the wake-up goes, whatever
  // withdrawal managed.
  const wakeUpDue = (threadId: string, news: BabysitNews): boolean =>
    babysitter ? wakeUpPartDue(news, babysitter.list(threadId), options.babysitting?.agentTool?.() !== false) : true
  // Restart stopped threads (ADR-0144): babysitting is gone, and Watcher keeps its pull request news from the same reads
  // of the pull requests of the threads it watches, told only to Watcher, the threads' links and Keep main up to date.
  const watchedPullRequests = babysittingRetired && watcher && gitHubRateLimit && options.gitStatus ? new WatchedPullRequestReader({
    pullRequests: () => watcher.watchedThreadIds().flatMap(id => agentHost.openPullRequestUrls(id)), rateLimit: gitHubRateLimit,
    observed: (read: PullRequestObservation) => {
      watcher.pullRequestObserved(read)
      agentHost.notePullRequestState(read)
      if (read.state === 'merged') mainCheckout?.pullRequestMerged(read.url)
    },
    ...(babysitRun ? { run: babysitRun } : {}), ...(options.gitStatus.log ? { log: options.gitStatus.log } : {}) }) : undefined
  // Given before start, so a wake-up restored from the queue is asked about too, even when taking it back failed.
  if (babysitter) agentControl.useBabysitting(babysitter, { due: wakeUpDue, tool: babysitTool, current: (threadId, news) => babysitter.current(threadId, news) })
  // Resuming after a restart (ADR-0076): what was working is read before the coordinator starts, and recorded from then
  // on, so the threads this process's close stops are sent the resume note when it next starts.
  // With restarting stopped threads on, its setting stands in for Resume threads after a restart (ADR-0144).
  const resumeSetting = (): boolean => restartStopped ? options.settings().restartStoppedThreads : options.settings().resumeThreadsAfterRestart
  const restartResume = options.resumeAfterRestart === true
    ? new RestartResume({ directory, control: agentControl, enabled: resumeSetting,
      tool: babysitTool, preservesDormantThread: id => agentHost.preservesDormantThread(id),
      // Watcher hears the threads it resumed with the rest of a restart's news, for its one summary (#2234).
      ...restartStopped && watcher ? { resumed: (threadId: string) => {
        const hostId = agentControl.hostId(), provider = agentControl.liveThread(threadId)?.providerId
        if (hostId && provider && threadId !== watcherThreadHere()) watcher.wakes.threadsRestarted(provider, [{ hostId, threadId }], 'resumed')
      } } : {} }) : undefined
  // A note already waiting in a queue goes only while both are still on; without the feature, none goes.
  if (restartResume) agentControl.useRestartResume({ due: resumeSetting,
    sending: threadId => restartResume.noteSending(threadId), unsent: threadId => restartResume.noteUnsent(threadId) })
  // Restarting threads a usage limit stopped (ADR-0144): given before start, so the first snapshot is read for stops and a
  // restart note restored from the queue is asked about. Watcher's own thread goes first, and Watcher hears of the others.
  const watcherThreadHere = (): string | undefined => {
    const target = agentControl.watcherRecords.view().current?.target
    return target && target.hostId === agentControl.hostId() ? target.threadId : undefined
  }
  const limitRestart = restartStopped ? new LimitRestart({ directory,
    control: { host: () => agentControl.watcherSnapshot(), thread: id => agentControl.liveThread(id), deliverWakeUp: (id, news, given) => agentControl.deliverWakeUp(id, news, given) },
    enabled: () => options.settings().restartStoppedThreads, watcherThreadId: watcherThreadHere, tool: babysitTool,
    preservesDormantThread: id => agentHost.preservesDormantThread(id),
    restarted: (provider, threadIds, cause) => {
      const hostId = agentControl.hostId(), own = watcherThreadHere()
      if (watcher && hostId) watcher.wakes.threadsRestarted(provider, threadIds.filter(id => id !== own).map(threadId => ({ hostId, threadId })), cause)
    },
    // Watched threads that stopped with work left are restarted once Sotto starts and when Watcher's limit resets (#2234),
    // unless their queue or a resume note already carries them on.
    ...watcher ? { watched: () => agentControl.hostId() ? watcher.watchedThreadIds() : undefined,
      waiting: (id: string) => agentControl.hasQueuedFollowups(id) || restartResume?.resuming(id) === true } : {} }) : undefined
  if (limitRestart) agentControl.useLimitRestart(limitRestart)
  // Idle compaction (ADR-0127): a large Claude thread quiet for 54 minutes is compacted while its prompt cache is warm.
  // The switch is read at every sweep, so turning it off stops the next one without a restart. Watcher's own conversation
  // is compacted too, while Watcher rests.
  const idleCompaction = new IdleCompaction({ control: agentControl, enabled: () => options.settings().compactIdleThreads,
    ...watcher ? { watcherAtRest: (threadId: string) => watcher.restsForIdleCompaction(threadId) } : {} })
  let closingWatcherTools: Promise<void> | undefined
  let watcherStopped = false
  const stopWatcher = (): void => {
    if (watcherStopped) return
    watcherStopped = true
    nextPrompts?.close()
    idleCompaction.stop()
    watcher?.close()
    delegation?.close()
    threadCoordination?.close()
    delegationRelay?.close()
    delegationRemote?.close()
    continuation?.close()
    threadMoves?.close()
    movesHere?.close()
    closingWatcherTools = watcherTools?.close()
  }
  let stoppingProviders: Promise<void> | undefined
  const stopProviders = (): Promise<void> => {
    if (stoppingProviders) return stoppingProviders
    stopWatcher()
    // Before anything is stopped: what closing does to a thread is not a turn ending.
    const resumeFrozen = restartResume?.freeze()
    const limitClosed = limitRestart?.close()
    agentControl.dispose()
    stoppingProviders = (async () => {
      // The record's last write runs beside the providers' closing; nothing they do changes it now. A thread title still
      // being written gets up to two seconds before the side calls are stopped, so `closed()` saves it (#980).
      const results = await Promise.allSettled([reasoner.close?.(), agentControl.titleWritesSettled().then(() => shortTextWriter.close()), ...Object.values(providers).map(provider => provider.closed?.()),
        ...(closingWatcherTools ? [closingWatcherTools] : []), ...(resumeFrozen ? [resumeFrozen] : []), ...(limitClosed ? [limitClosed] : [])])
      await agentControl.closed()
      // A connection already starting when stop was requested has now settled. Stop and drain
      // once more so it cannot leave a late child outside the first provider closure snapshot.
      agentHost.disconnect()
      const finalClosures = await Promise.allSettled(Object.values(providers).map(provider => provider.closed?.()))
      results.push(...finalClosures)
      await threadRegistry?.flush()
      usage?.flush()
      const failure = results.find(result => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
    })()
    return stoppingProviders
  }
  let preparingForShutdown: Promise<void> | undefined
  /** Linux's delay inhibitor is short: stop providers and save now, retaining stores for a sweep already running. */
  const prepareForShutdown = (): Promise<void> => {
    if (preparingForShutdown) return preparingForShutdown
    worktreeCleanup.dispose()
    projectCopies?.close()
    void mainCheckout?.close()
    void babysitter?.close().catch(() => undefined)
    void watchedPullRequests?.close().catch(() => undefined)
    preparingForShutdown = stopProviders().finally(() => agentHost.flush())
    return preparingForShutdown
  }
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    admissionOff?.(); workerAdmission?.close()
    closing ??= (async () => {
      detachedRuns?.close()
      // A sweep in progress finishes its current worktree, and takes no other, before the host it asks is closed.
      // A babysitting pass finishes the pull request it is on, and records what it told, the same way.
      stopWatcher()
      projectCopies?.close()
      await worktreeCleanup.close()
      if (mainCheckout) await mainCheckout.close()
      if (babysitter) await babysitter.close()
      if (watchedPullRequests) await watchedPullRequests.close()
      toolReads.dispose()
      // Checks that were waiting let go of the branches they would have started from (#1312), alongside the providers'
      // drain rather than ahead of it, and before the store closes.
      try { await stopProviders(); await preparingForShutdown } finally { await delegation?.drained(); await threadCoordination?.drained(); await watcher?.drained(); usage?.close(); await agentHost.close() }
    })()
    return closing
  }
  // The switch turned off while Sotto was closed ends what agents started, and takes back the wake-ups they left
  // waiting, before the queue can send anything and before the first pass reads anything (ADR-0061 decision 12); the
  // desktop ends it again whenever the switch is saved off.
  const switchedOff = babysitter && options.babysitting?.agentTool?.() === false ? babysitter : undefined
  try {
    // Read every startup record inside the cleanup boundary, before a provider can start.
    await desktopDefaults?.load()
    await delegationRemote?.load()
    await delegationRelay?.load()
    await dynamicRecord?.load()
    await threadMoves?.load()
    if (!threadMoves && options.runsAs !== 'headless-host') heldMoves = await holdUnfinishedMoves(directory, agentControl)
    if (restartResume) await agentHost.initialize()
    await restartResume?.start()
    await limitRestart?.start()
    await agentControl.start(switchedOff ? { beforeConnect: async () => { await switchedOff.stop({ startedBy: 'agent' }, 'switch').catch(() => 0) } } : {})
    // With the coordinator's own record read, a fence it kept for a move the move's record shows over is lifted (#1178).
    const moveKeeps = threadMoves ?? heldMoves
    moveKeeps?.settleFences()
    await watcher?.recover()
    await delegation?.recover()
    await threadCoordination?.recover()
  } catch (error) {
    // One failed closer must neither skip the other resources nor replace the startup error.
    await Promise.allSettled([
      async () => { admissionOff?.(); workerAdmission?.close() },
      async () => stopWatcher(),
      async () => restartResume?.freeze(),
      async () => limitRestart?.close(),
      async () => projectCopies?.close(),
      async () => worktreeCleanup.close(),
      async () => mainCheckout?.close(),
      async () => babysitter?.close(),
      async () => watchedPullRequests?.close(),
      async () => toolReads.dispose(),
      async () => agentControl.dispose(),
      async () => reasoner.close?.(),
      async () => shortTextWriter.close(),
      ...Object.values(providers).map(provider => async () => provider.closed?.()),
      async () => closingWatcherTools,
      async () => delegation?.drained(),
      async () => threadCoordination?.drained(),
      async () => watcher?.drained(),
    ].map(stop => stop()))
    await Promise.allSettled([async () => agentHost.dispose(), async () => usage?.close()].map(stop => stop()))
    throw error
  }
  const delegationRecord = delegation
  const hostService = new LocalHostService({ control: agentControl, owlets: options.owletsEnabled === true, owletThreadIds: () => agentHost.owletThreadIds(), events: agentHost, tools: toolReads, antigravitySwarmBoard: options.antigravitySwarmBoardEnabled === true, babysitting: babysitter !== undefined, facts: machineFacts,
    // A headless host reports the detached runs it finds that its desktops' threads may own (#2749).
    ...(detachedRuns && options.runsAs === 'headless-host' ? { detachedRuns } : {}),
    // A headless host pushes its threads' next prompts to the desktops that want them (ADR-0173).
    ...(nextPrompts && options.runsAs === 'headless-host' ? { nextPrompts: { list: () => nextPrompts.list(), subscribe: (listener: (entry: NextPromptEntry) => void) => {
      nextPromptListeners.add(listener)
      return () => { nextPromptListeners.delete(listener) }
    } } } : {}),
    ...workerAdmission ? { workerSwarms: true } : {},
    ...threadMedia && desktopDefaults ? { everyAgentPicture: true } : {},
    ...(crossMachine ? { projectOrigins: readProjectOrigins } : {}),
    ...(projectCopies ? { setUpProject: (request: ProjectSetupRequest) => projectCopies.setUp(request) } : {}),
    // A headless host that runs delegation for its own threads keeps the desktop defaults a desktop sends it (#1310).
    ...(desktopDefaults ? { desktopDefaults: { record: async (clientId, defaults) => {
      const receipt = await desktopDefaults.record(clientId, defaults)
      workerAdmission?.refresh()
      return receipt
    } } } : {}),
    // And answers the desktop window's read of those threads' delegations, for its Tools › Agents and rows of delegated work (#1310).
    ...(desktopDefaults && delegationRecord ? { delegationViews: delegationRecord } : {}),
    // Parent-to-parent coordination views for this host's threads (ADR-0216, Slice 3; Owl only).
    ...(threadCoordination && options.runsAs === 'headless-host' ? { coordinationViews: threadCoordination } : {}),
    // And sends its own check queue to those desktops' windows, for the machine's panel and Tools › Agents (#1312).
    ...(checks && options.runsAs === 'headless-host' ? { checks } : {}),
    ...(crossMachine && gitStatus ? { bringBack: true } : {}),
    ...(options.pluginAccountCopies && options.runsAs === 'headless-host' ? { pluginAccountCopies: options.pluginAccountCopies } : {}),
    ...(options.pluginGitHubSignIn && options.runsAs === 'headless-host' ? { pluginGitHubSignIn: options.pluginGitHubSignIn } : {}),
    ...(options.pluginMeshySpending && options.pluginAccountCopies && options.runsAs === 'headless-host' ? { pluginMeshySpending: options.pluginMeshySpending } : {}),
    ...(options.pluginElevenLabsSpending && options.pluginAccountCopies && options.runsAs === 'headless-host' ? { pluginElevenLabsSpending: options.pluginElevenLabsSpending } : {}),
    ...(options.pluginMeshyModels && options.pluginAccountCopies && options.runsAs === 'headless-host' ? { pluginMeshyModels: options.pluginMeshyModels } : {}),
    ...(options.pluginElevenLabsSounds && options.pluginAccountCopies && options.runsAs === 'headless-host' ? { pluginElevenLabsSounds: options.pluginElevenLabsSounds } : {}),
    prompts: { threadPrompts: (threadId, beforeMessageId) => agentHost.threadPrompts(threadId, beforeMessageId), threadWords: query => agentHost.threadWords(query) },
    ...(options.threadStartsEnabled === true ? { threadStarts: { startHandover: (threadId: string) => agentHost.startHandover(threadId) } } : {}),
    ...(options.pullRequestViewEnabled === true ? { pullRequestView: true } : {}),
    ...(options.clearThreadsEnabled === true ? { threadDelete: true } : {}),
    ...(options.markdownSidePanel === true ? { threadFileLinks: true } : {}),
    ...(options.revealLinkedFiles === true ? { threadLinkedFiles: true } : {}),
    ...(options.attachAnyFile === true ? { fileStaging: true } : {}),
    ...(threadMedia ? { threadMedia: true } : {}),
    ...(options.reducedPictures ? { reducedPictures: options.reducedPictures } : {}),
    // The iPhone's Agents view (ADR-0103): delegated threads only where delegation runs, which on a headless host is only
    // where Work across machines is on (#1310).
    ...(options.agentsViewEnabled === true ? { agentsView: delegationRecord ? { delegations: (threadId, threads) => threadDelegations(delegationRecord, threads, threadId) } : {} } : {}),
    ...(usage ? { usage, mayClearUsage: client => (options.authority?.mayGrant(client) ?? mayGrantLocally(client)).allowed } : {}),
    ...(options.runsAs === 'headless-host' && watcher ? { watcher } : {}),
    ...(options.runsAs !== 'headless-host' && watcher ? { watcherPhone: new WatcherPhoneService(agentControl, watcher, crossMachine) } : {}) })
  babysitter?.begin()
  watchedPullRequests?.begin()
  mainCheckout?.start()
  // Signing Sotto's OpenCode in to model sources (#1104): only where its adapter runs, so a held OpenCode has none.
  const opencodeSignIn = providers.opencode instanceof OpenCodeHost ? providers.opencode.signIn : undefined
  // The user's own model servers reach the same OpenCode (ADR-0124), only where it runs and they were asked for.
  const ownServersOpenCode = options.ownServers && providers.opencode instanceof OpenCodeHost ? openCodeForOwnServers(providers.opencode) : undefined
  // And the same record reaches DeepSeek Harness (ADR-0138), only where its adapter runs.
  const deepseekHost = providers.deepseek instanceof DeepSeekAcpHost ? providers.deepseek : undefined
  // Hermes keeps its own copy of a keyed server's key (ADR-0124), only where its adapter runs.
  const ownServersHermes = options.ownServers && providers.hermes instanceof HermesAcpHost ? providers.hermes : undefined
  const ownServersDeepSeek = options.ownServers && (deepseekHost || providers.hermes instanceof HermesAcpHost) ? { changed: () => { deepseekHost?.ownServersChanged(); if (providers.hermes instanceof HermesAcpHost) providers.hermes.ownServersChanged() } } : undefined
  // Signing Cursor in from its tile on this computer (ADR-0128): only where its adapter runs, and never on a headless host, whose
  // Cursor a desktop signs in through the provider sign-in request instead.
  const cursorHost = providers.cursor instanceof CursorAcpHost ? providers.cursor : undefined
  const cursorSignIn = cursorHost && options.runsAs !== 'headless-host' ? new CursorSignIn({
    configDirectory: cursorHost.folder, program: () => cursorHost.clientProgram(), openExternal: async url => { await options.openExternal(url) },
    connect: async () => whyNotConnected(await agentControl.command({ type: 'connect', provider: 'cursor' }), 'cursor'),
    signedOut: async () => { await agentControl.command({ type: 'disconnect', provider: 'cursor' }) },
  }) : undefined
  // Signing Codex, Claude Code or Grok Build in from its row on this computer (ADR-0200); a headless host's are signed
  // in by a desktop through the provider sign-in request instead (ADR-0037).
  const connectedHermes = (): HermesAcpHost | undefined =>
    providers.hermes instanceof HermesAcpHost && providers.hermes.isConnected() ? providers.hermes : undefined
  const hermesAccountChanged = async (): Promise<void> => { await connectedHermes()?.refreshChatGptModels() }
  const providerSignIn = options.runsAs !== 'headless-host' ? new LocalProviderSignIn({
    ...(providers.hermes instanceof HermesAcpHost ? { hermesHome: providers.hermes.folder, hermesSignedOut: hermesAccountChanged } : {}),
    openExternal: async url => { await options.openExternal(url) },
    antigravityDirectory: directory, antigravityBinaryPath: () => agentControl.configuration().antigravityBinaryPath,
    ...(options.signInCommand ? { command: options.signInCommand } : {}),
    // Settings connections leave Threads quiet (ADR-0068): the row and the dialog say how it went.
    connect: async provider => {
      const hermes = provider === 'hermes' ? connectedHermes() : undefined
      if (hermes) return await hermes.refreshChatGptModels() ? undefined : 'Hermes did not return any ChatGPT models.'
      const failure = whyNotConnected(await agentControl.command({ type: 'connect', provider, notice: false }), provider)
      if (failure) return failure
      return provider === 'hermes' && connectedHermes()?.hasChatGptModels() === false ? 'Hermes did not return any ChatGPT models.' : undefined
    },
  }) : undefined
  // Antigravity's own account actions from its row in Settings › Providers (ADR-0212): Gemini Enterprise's browser
  // sign-in, which connects through the coordinator once it has signed in, and Sign out.
  const antigravityHost = providers.antigravity instanceof AntigravityAcpHost ? providers.antigravity : undefined
  let antigravityProgress: string | undefined
  const antigravityAccount = antigravityHost && options.runsAs !== 'headless-host' ? {
    signInWithBrowser: async (): Promise<string | undefined> => { await antigravityHost.signInWithBrowser(); return whyNotConnected(await agentControl.command({ type: 'connect', provider: 'antigravity', notice: false }), 'antigravity') },
    signOut: async (): Promise<void> => { await antigravityHost.signOut(); await agentControl.command({ type: 'disconnect', provider: 'antigravity' }) },
    // Install downloads Google's agy, checks its SHA-512 and connects Antigravity; the row reads how far it has got.
    install: async (): Promise<string | undefined> => {
      const runtime = agentControl.antigravityRuntime()
      if (!runtime) return 'Sotto cannot download Antigravity here. Nothing was installed.'
      const result = await runtime.install({ onProgress: progress => { antigravityProgress = describeAntigravityProgress(progress) } }).finally(() => { antigravityProgress = undefined })
      if (!result.ok) return result.detail
      return whyNotConnected(await agentControl.command({ type: 'connect', provider: 'antigravity', notice: false }), 'antigravity')
    },
    installProgress: (): string | undefined => antigravityProgress,
    cancelInstall: (): boolean => agentControl.antigravityRuntime()?.cancel() ?? false,
    removeDownloaded: async (): Promise<string> => {
      const runtime = agentControl.antigravityRuntime()
      if (!runtime) return 'There is no downloaded Antigravity to remove.'
      return removeDownloadedAntigravity(runtime, antigravityHost, () => agentControl.command({ type: 'disconnect', provider: 'antigravity' }))
    },
  } : undefined
  idleCompaction.start()
  const useHostFactsAccelerator = (accelerator: Parameters<HostFactsSource['useAccelerator']>[0]): void => { facts.useAccelerator(accelerator) }
  const useToolReadsAccelerator = (accelerator: Parameters<typeof toolReads.useAccelerator>[0]): void => { toolReads.useAccelerator(accelerator) }
  const useUsageQueryAccelerator = (accelerator: Parameters<UsageService['useQueryAccelerator']>[0]): void => { usage?.useQueryAccelerator(accelerator) }
  return { antigravityAccount, antigravitySwarm, agentHost, agentControl, threadRegistry, turns, hostService, heldSessions, usage, shortTextWriter, nextPrompts, worktreeCleanup, babysitter, mainCheckout, watcher, watcherTools, delegation, threadCoordination, dynamicRecord, delegationRelay, delegationRemote, continuation, threadMoves, workerRoles, opencodeSignIn, ownServersOpenCode, ownServersDeepSeek, ownServersHermes, cursorSignIn, providerSignIn, hermesAccountChanged, connectedHermes, branchMoves, branchBundles, checks, workerAdmission, detachedRuns, useHostFactsAccelerator, useToolReadsAccelerator, useUsageQueryAccelerator, prepareForShutdown, close }
}
