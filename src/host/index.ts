import { mkdir, readFile, unlink } from 'node:fs/promises'
import { AtomicJsonStore } from '../main/storage/atomicJsonStore'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createAgentRuntime, type AgentRuntimeOptions } from '../main/agents/runtime'
import { removeRetiredVoiceCache } from '../main/agents/retiredVoiceCache'
import { removeLegacyTelemetryFiles } from '../main/storage/legacyTelemetryCleanup'
import { loadHostIdentity } from '../main/agents/hostIdentity'
import { MISSING_REMOTE_ATTACHMENT } from '../main/agents/attachmentStore'
import { SecureSettings } from '../main/agents/secureSettings'
import { createStorageRepositories } from '../main/storage/repositories'
import { RecoveryNoticeCenter } from '../main/storage/recoveryNoticeCenter'
import { openRuntimeMemory } from '../main/memory/runtime'
import { PolicyStore } from '../main/memory/policies'
import { join } from 'node:path'
import { openHostCredentials } from './credentials'
import { hostPlugins, type HostPluginStandIns } from './plugins'
import { PairedClients } from '../main/agents/pairing'
import { startSocketServer } from './socketServer'
import { PullRequestConfirmations } from './pullRequestConfirmations'
import { githubPullRequestMerged, githubPullRequestState } from '../main/agents/worktreeCleanup'
import { acquireHostLock, HOST_LOCK_HELD_EXIT_CODE, HostLockError, HostLockHeldError, readBootId, releaseHostLock, type HostLease } from './lock'
import { ProviderSignIns, type ProviderSignInOptions } from './providerSignIn'
import { CONNECT_NOT_OFFERED, startHostPhoneAccess, type HostPhoneAccess } from './phones'
import { hostConnectKeyStore } from '../main/connect/keyStore'
import { DesktopClients } from './desktopClients'
import { CommandReceipts } from './commandReceipts'
import { phonesCompressed, type PhoneAccessTailscale } from '../main/phones/phoneAccess'
import { version as packageVersion } from '../../package.json'
import { getReleaseTrack } from '../shared/releaseTrack'
import { owlFeaturesForTrack, type OwlFeatureStates } from '../shared/owlFeatures'
import { heldProvidersOf } from '../shared/heldProviders'
import { heldOnHost } from '../shared/hostProviders'
import { startedBySotto, type HostStartedBy } from '../shared/hostConnection'
import { createHostSelfUpdate } from './selfUpdate'
import { HostBranchMoves } from './branchMoves'
import { heldMoveWorktrees, HostThreadMoves, HostThreadMoveSources } from '../main/agents/threadMovesHost'
import { HostDelegationRelay } from '../main/agents/delegationRelayHost'
import { HostRemoteCallers } from '../main/agents/delegationRemoteHost'
import { BranchBundles } from '../main/agents/branchBundles'
import { foldersOf } from '../main/agents/branchMoves'
import { DelegationToolServer } from '../main/agents/delegationTools'
import { CoordinationToolServer } from '../main/agents/threadCoordinationTools'
import { HostCoordinationRelay } from '../main/agents/threadCoordinationRelay'
import { MediaToolServer } from '../main/agents/mediaTools'
import { hostBrowserTools, type HostBrowserTools } from './browser/hostBrowserTools'
import { BrowserFiles } from '../main/tools/browserFiles'
import type { ScopedThreadTools } from '../main/agents/threadToolServer'
import { tellWatcherTools } from '../main/agents/tellWatcherTools'
import { HostTellWatcherRelay } from '../main/agents/tellWatcherRelay'
import { KeptThumbnails, ReducedPictures } from '../main/agents/mediaThumbnail'
import { PictureMaker, formatPictureWorkerLog } from './pictureMaker'
import { FilesService } from '../main/files/service'
import { MODEL_VISUAL_KIND } from '../shared/models3d'
import { SOUND_VISUAL_KIND } from '../shared/sounds'
import { phoneSendsFor } from './phoneSends'
import { socketDisconnects } from './socketDisconnects'
import { terminalConnectLink } from './connectCli'

export interface HeadlessHostOptions {
  dataDirectory: string
  keyFile?: string
  port?: number
  origins?: readonly string[]
  providers?: AgentRuntimeOptions['providers']
  reasoner?: AgentRuntimeOptions['reasoner']
  log?: (event: string) => void
  /**
   * Set when the desktop's launch script started this host over SSH, or its start at boot unit did (SOTTO_HOST_STARTED_BY,
   * ADR-0054). The host writes it into its listener descriptor, which only the lock holder writes, so the desktop can
   * tell a host Sotto started, and may stop, from one the user started, however many launches raced.
   */
  startedBy?: HostStartedBy
  /** Tests stand fake clients in for the providers' own sign-ins; the host finds the real ones as its adapters do. */
  signInCommand?: ProviderSignInOptions['command']
  /** Tests stand in for a host of another Sotto version; the host advertises its own. */
  sottoVersion?: string
  /**
   * Tests stand in for a host whose version still holds a feature, as hosts before 0.1.40 do: these answers are laid over
   * its version's. A host reads its own version's answers; the command line never passes this.
   */
  owlFeatures?: Partial<OwlFeatureStates>
  /** Tests stand in for the registry, the installers and where each client is; the host finds and runs the real ones. */
  clients?: AgentRuntimeOptions['clients']
  locateClient?: AgentRuntimeOptions['locateClient']
  /** Tests and end-to-end runs stand in for this machine's Tailscale, which phone access runs (ADR-0050). */
  tailscale?: PhoneAccessTailscale
  /** Tests send the host's relay attachment to a loopback relay. */
  connectWebSocket?: (url: string) => WebSocket
  /**
   * The host's own entry, `host/index.js` in its installation folder, which the command line passes. With it, a host Sotto
   * started can update itself when a paired desktop asks over its socket (ADR-0088); without it, it offers no such thing.
   */
  entryPath?: string
  /** Tests stand a local releases page in for a host that updates itself; a host always uses the published one. */
  releasesUrl?: string
  /**
   * Whether its tailnet listener answers a phone's `permessage-deflate` offer and compresses what it sends that phone as it
   * does a desktop's (ADR-0025, November 10 amendment): yes unless false. `SOTTO_HOST_COMPRESS_PHONES=0` makes it false.
   */
  compressPhones?: boolean
  /** Tests stand in for this machine's `gh` and for Vercel; a host runs its own `gh` and reaches api.vercel.com. */
  plugins?: HostPluginStandIns
  /**
   * Tests stand in a maker over a picture worker they built, since none is built beside the source; a host starts the one
   * beside its own index.js (ADR-0203). The host closes it when it closes.
   */
  pictures?: PictureMaker
}

export { HostLockError, HostLockHeldError } from './lock'
/** Who started a host, as SOTTO_HOST_STARTED_BY says: the desktop's launch script, or the host's start at boot unit (ADR-0054). */
export type { HostStartedBy } from '../shared/hostConnection'
/** The command line itself was wrong. The message names the fix and is safe to print; the key-file hint would only mislead. */
export class HostArgumentError extends Error {}

/** Safe startup guidance; credential contents and storage errors must never be printed. */
export class HostKeyMigrationError extends Error {}

/** Starts the same coordinator and durable workspace as Electron, with no desktop capabilities. */
export async function startHeadlessHost(options: HeadlessHostOptions) {
  // A second listener must never open the same stores or replace the live descriptor.
  const directory = resolve(options.dataDirectory)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, 'host-listener.lock')
  let lease: HostLease | undefined
  if (options.port !== undefined) {
    const boot = await readBootId()
    lease = { pid: process.pid, nonce: randomUUID(), ...(boot ? { boot } : {}) }
    await acquireHostLock(path, lease, { boot, ...(options.log ? { log: options.log } : {}) })
  }
  const release = async (): Promise<void> => { if (lease) await releaseHostLock(path, lease) }
  try {
    const host = await startHostRuntime(options)
    let closing: Promise<void> | undefined
    return { ...host, close: (): Promise<void> => { closing ??= host.close().finally(release); return closing } }
  } catch (error) { await release(); throw error }
}

async function startHostRuntime(options: HeadlessHostOptions) {
  const directory = resolve(options.dataDirectory)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const credentials = await openHostCredentials(directory, options.keyFile)
  const recovery = new RecoveryNoticeCenter()
  // Headless hosts enforce admitted workers on either release track; they never create a master.
  const watcherEnabled = true
  // A host reads its features from its own packaged version; a paired desktop cannot turn any on.
  const owlFeatures: OwlFeatureStates = { ...owlFeaturesForTrack(getReleaseTrack(options.sottoVersion ?? packageVersion)), ...options.owlFeatures }
  const usageEnabled = owlFeatures.usage
  // Plugins (ADR-0205, amending ADR-0025): the account copies the recorded desktop sent this host, each secret in this
  // host's own encrypted credential file, and `sotto_plugins` for this host's own threads over them. Only while the
  // host's Owl answer turns on plugins. Its threads are read once the runtime that holds them has started.
  // Nobody is paired until the paired clients are read, below: until then no copy is anyone's to use.
  let pairedNow: (clientId: string) => boolean = () => false
  // Keep local history as this host's settings say once they are read; until then, off.
  let historyNow = false
  // A thread's working folder as the host's Files finds it (the Meshy plan's ticket 6), once the runtime holds threads.
  let threadFiles: FilesService | undefined
  const notHere = (): never => { throw new Error('This read does not copy or open anything on the host.') }
  const plugins = owlFeatures.plugins ? hostPlugins({ directory, credentials, ...(options.plugins ? { standIns: options.plugins } : {}),
    paired: clientId => pairedNow(clientId),
    historyEnabled: () => historyNow,
    folderOf: async threadId => {
      const runtime = startedRuntime
      if (!runtime) return null
      threadFiles ??= new FilesService({ resolveBinding: id => runtime.agentControl.filesBinding(id), copyPath: notHere, reveal: notHere })
      const found = await threadFiles.resolveWorkspace(threadId)
      // Files too busy to say is not no folder: a sound's line asks again rather than saying its file is gone (Bug Bot on #2659, L1).
      return found.ok ? found.value.workingDirectory : found.error.code === 'busy' ? 'busy' : null
    },
    // A 3D model's line in its thread, by its ID alone, as the desktop places one; a client reads its words.
    showInThread: async (threadId, model) => (await startedRuntime?.agentHost.addVisual(threadId, { kind: MODEL_VISUAL_KIND, title: model.name, source: model.id })
      .catch(() => ({ added: false as const })))?.added ?? false,
    // A sound's line the same way (the plugins plan's slice 12, part 4a), which the listener keeps for a recorded desktop
    // whose hello accepted `plugin-elevenlabs-sounds` (part 4b); every other client reads its words.
    showSoundInThread: async (threadId, sound) => (await startedRuntime?.agentHost.addVisual(threadId, { kind: SOUND_VISUAL_KIND, title: sound.name, source: sound.id })
      .catch(() => ({ added: false as const })))?.added ?? false,
    thread: threadId => startedRuntime?.agentControl.watcherSnapshot().threads.find(item => item.id === threadId),
    project: projectId => startedRuntime?.agentControl.watcherSnapshot().projects.find(item => item.id === projectId),
    admits: threadId => startedRuntime?.agentHost.admitsPluginTools(threadId) ?? false }) : undefined
  const pluginAccountCopies = plugins?.copies
  const pluginMeshySpending = plugins?.spending
  const pluginElevenLabsSpending = plugins?.elevenLabsSpending
  const pluginMeshyModels = plugins?.views
  const pluginElevenLabsSounds = plugins?.soundViews
  // Its Owl answers, and every provider hosts do not take yet: DeepSeek, whose models need own servers (ADR-0138).
  const heldProviders = heldOnHost(heldProvidersOf(owlFeatures))
  const resumeAfterRestart = owlFeatures['resume-after-restart']
  // Restarting its own threads a usage limit stopped (ADR-0144), on the host's own Owl answer.
  const restartStoppedThreads = owlFeatures['restart-stopped-threads']
  const streamingPublishCost = owlFeatures['streaming-publish-cost']
  const threadStartsEnabled = owlFeatures['continue-agent-thread']
  // Deleting settled threads (ADR-0140): a desktop deletes this host's threads only where this answer turns it on.
  const clearThreadsEnabled = owlFeatures['clear-threads']
  const pullRequestViewEnabled = owlFeatures['iphone-pull-request-view']
  // A thread's link to the thread that delegated to it reaches clients only where delegation is on. This host's own
  // threads delegate on this machine only where Work across machines is on (#1310), below.
  const delegation = owlFeatures['thread-delegation'] || owlFeatures['cross-machine-work']
  const parentCoordinationEnabled = owlFeatures['parent-thread-coordination']
  const agentsViewEnabled = owlFeatures['iphone-agents-view']
  // Work across machines (ADR-0082) only where the host's Owl answer turns it on: the host names its projects' GitHub
  // origins to a desktop placing work (#1032), and reads its live load and counts its work placed but not started
  // (#1311), and lists `branch-moves` and takes `branch-move` (ADR-0105 decision 8);
  // otherwise its facts are what they were and it moves no branch.
  const crossMachineEnabled = owlFeatures['cross-machine-work']
  const workerSwarmsEnabled = owlFeatures['worker-swarms']
  // Attached files (ADR-0131): the host keeps them and lists `file-staging` only on its own Owl answer.
  const attachAnyFile = owlFeatures['attach-any-file']
  const repositories = createStorageRepositories(directory, recovery, Date.now)
  const settings = new SecureSettings(repositories.settings, credentials)
  if ((await repositories.settings.get()).llmApiKey && !credentials.available()) {
    throw new HostKeyMigrationError('A key saved by an older version of Sotto needs secure storage. Pass --key-file <file> and start the host again. The saved key has not been changed.')
  }
  await settings.migrate(() => options.log?.('openrouter-key-migration-failed')).catch(() => {
    throw new HostKeyMigrationError('The OpenRouter key could not be stored securely and was removed from settings. Enter it again on the host machine after restoring storage access. Start the host with --key-file <file>.')
  })
  // The host's identity, read once from its own file; the self-update reads it here rather than copying the runtime's state.
  const hostId = await loadHostIdentity(directory)
  let memory: ReturnType<typeof openRuntimeMemory>
  let browser: HostBrowserTools | undefined
  let delegationRelay: HostDelegationRelay | undefined
  let coordinationRelay: HostCoordinationRelay | undefined
  let startedRuntime: Awaited<ReturnType<typeof createAgentRuntime>> | undefined
  // The copies a phone's tile asks for at its own size (`thread-media-edge`, ADR-0203), made in the picture worker with the
  // decoders compiled into this host, on either release track, as the desktop makes them with Electron's. Only where that
  // worker was built beside this file: without one the host lists no `thread-media-edge` and sends pictures whole.
  const pictures = options.pictures ?? (PictureMaker.available()
    ? new PictureMaker(undefined, options.log ? { log: (event, detail) => { options.log?.(formatPictureWorkerLog(event, detail)) } } : {})
    : undefined)
  try {
    const [startupPlain] = await Promise.all([
      repositories.settings.migrateStartup(hostId, () => console.warn('retired-voice-settings-save-failed')),
      removeRetiredVoiceCache(directory),
      removeLegacyTelemetryFiles(directory),
    ])
    const startup = settings.redact(startupPlain)
    historyNow = startup.historyEnabled
    memory = openRuntimeMemory(join(directory, 'memory.sqlite'), event => options.log?.(event))
    // The browser is made before any thread starts, and shares this startup cleanup boundary.
    const policy = memory ? new PolicyStore(memory) : undefined
    // A paired client with an open socket is the host's window in front: while none is connected, no remote is fetched.
    let peersConnected = (): boolean => false
    /** Whether a desktop on either listener wants next prompts (ADR-0173); none before the listeners start. */
    let nextPromptsWanted = (): boolean => false
    const pairing = new PairedClients(directory)
    const desktops = new DesktopClients(directory, options.log)
    // Saved capacity limits apply before recovery can resume any queued starts, even before a desktop reconnects.
    await pairing.load()
    await desktops.refresh()
    // A copy is used only while the desktop that sent it is paired. One left by a desktop revoked while its copies
    // could not be deleted, or while this host was going away, is deleted now, before any thread starts.
    pairedNow = clientId => pairing.isPaired(clientId)
    await plugins?.copies.forgetUnpaired(pairedNow).catch(() => options.log?.('plugin-account-copies-not-forgotten'))
    // And no thread may read a mail account by a grant given for a copy that is gone.
    await plugins?.forgetGrantsOfGone().catch(() => undefined)
    // 3D models still being made when this host last stopped are picked up now that whose copies are whose is known,
    // and the words kept with 3D models and sounds follow Keep local history.
    void plugins?.start().catch(() => undefined)
    const recordedDesktop = (clientId: string): boolean => desktops.has(clientId)
    // The desktop relay (#1316): a thread here delegates to other machines through a desktop that relays, only where the
    // Owl answer turns on Work across machines. Its record of relayed delegations is read before the threads start.
    // The start goes through the desktop connected last that is still paired here with an answers grant (Zach, October 27, 2026).
    const desktopCounts = (clientId: string): boolean => pairing.isPaired(clientId) && (policy?.mayGrant({ clientId, user: 'Paired desktop', transport: 'socket' }).allowed ?? false)
    delegationRelay = crossMachineEnabled ? new HostDelegationRelay(directory, { counts: desktopCounts, ...(options.log ? { log: event => options.log?.(event) } : {}) }) : undefined
    await delegationRelay?.load()
    // A desktop's delegations here for threads on other machines (#1316 part 2), on the same Owl answer. Its callers are
    // read before the threads start, so news of what they made can find them.
    // A desktop's callers are held to its own standing here: still recorded, and Ask for approval without an answers grant.
    const delegationRemote = crossMachineEnabled ? new HostRemoteCallers(directory, { recorded: clientId => recordedDesktop(clientId), mayAnswer: desktopCounts,
      ...options.log ? { log: (event: 'delegation-remote-news-failed') => options.log?.(event) } : {} }) : undefined
    await delegationRemote?.load()
    // This host's threads a move holds or moved away keep their worktrees (#1178 part 3). The record is made once the
    // runtime is, so until then, and until it reads, cleanup keeps every worktree; null where this host holds none.
    // With Work across machines off it still keeps them, reading that record without stepping any move.
    let heldMoves: HostThreadMoveSources | null | undefined
    const keptWhileOff = crossMachineEnabled ? undefined : await heldMoveWorktrees(directory)
    // Screenshots an agent saved here go after a week (ADR-0220, decision 7): a start removes the older ones, best effort.
    const browserFiles = owlFeatures['paired-host-browser'] && owlFeatures['quiet-browser'] && owlFeatures['browser-parity'] ? new BrowserFiles(join(directory, 'browser-files')) : undefined
    void browserFiles?.sweep().catch(() => undefined)
    const runtime = startedRuntime = await createAgentRuntime({
      ...(pluginAccountCopies ? { pluginAccountCopies } : {}),
      ...(pluginMeshySpending ? { pluginMeshySpending } : {}),
      ...(pluginElevenLabsSpending ? { pluginElevenLabsSpending } : {}),
      ...(pluginMeshyModels ? { pluginMeshyModels } : {}),
      ...(pluginElevenLabsSounds ? { pluginElevenLabsSounds } : {}),
      ...(plugins ? { pluginGitHubSignIn: plugins.gitHubSignIn } : {}),
      ...owlFeatures['paired-host-browser'] && owlFeatures['quiet-browser'] ? { browserTools: resolveBinding => (browser = hostBrowserTools({ resolveBinding, withoutAsking: startup.browserWithoutAsking,
        // The browser's temporary profile lives in the host's own folder, not `/tmp`, which can be full or over quota.
        profileRoot: join(directory, 'browser-profiles'),
        ...browserFiles ? { parity: true, browserFiles } : {},
        saveWithoutAsking: async value => { await repositories.settings.update({ browserWithoutAsking: value }) } })).tools } : {},
      keepsWorktree: keptWhileOff ?? ((threadId: string) => heldMoves === undefined || heldMoves !== null && heldMoves.keepsWorktree(threadId)),
      observeActiveThread: false, detachedRuns: true, directory, credentials, watcherEnabled, desktopHostIdOf: clientId => desktops.hostIdOf(clientId), parentCoordinationEnabled, antigravitySwarmBoardEnabled: owlFeatures['antigravity-swarm-board'], threadSnoozeEnabled: owlFeatures['thread-snooze'], owletsEnabled: owlFeatures.owlets, heldProviders, usageEnabled, resumeAfterRestart, restartStoppedThreads, streamingPublishCost, threadStartsEnabled, pullRequestViewEnabled, agentsViewEnabled, crossMachineEnabled, workerSwarmsEnabled, attachAnyFile, answerImages: owlFeatures['answer-images'], nextTurnChoice: owlFeatures['next-turn-choice'], markdownSidePanel: owlFeatures['markdown-side-panel'], revealLinkedFiles: owlFeatures['reveal-linked-files'], clearThreadsEnabled, inlineMedia: owlFeatures['inline-media'],
      // Next prompts for this host's threads (ADR-0173), asked for only while a connected desktop wants them.
      nextPromptEnabled: owlFeatures['next-prompt'], nextPromptsWanted: () => nextPromptsWanted(),
      clearLog: (event, detail) => options.log?.(`${event} ${detail}`), settings: () => startup, writingSettings: () => settings.get(),
      // This host's own threads delegate on this machine (#1310) where its Owl answer turns on Work across machines, held to
      // the desktop defaults the last desktop still paired here with an answers grant sent, read at every start, so a desktop
      // forgotten or revoked stops counting at once and after a restart (ADR-0074 decision 3).
      hostDelegation: { roles: owlFeatures['worker-roles'],
        counts: desktopCounts,
        capacityEligible: clientId => pairing.isPaired(clientId) && recordedDesktop(clientId),
        // A grant taken away, as `--deny-answers` does, is said as such, since setting the desktop up again does not restore it.
        // An expired grant or one held behind an always-confirm boundary is not revoked: it says the answers grant is missing.
        revoked: clientId => policy?.remoteAnswersRevoked(clientId) ?? false,
        ...delegationRelay ? { relay: delegationRelay } : {}, ...delegationRemote ? { remote: delegationRemote } : {} },
      historyEnabled: () => startup.historyEnabled,
      gitStatus: { fetchIntervalMs: () => startup.gitFetchIntervalSeconds * 1000, foreground: () => peersConnected(), log: event => options.log?.(event) },
      // Restart stopped threads retires babysitting here too (ADR-0144): the host lists no `pull-request-babysit`, so the
      // iPhone hides its Babysit control, and Watcher's reads follow the pull requests of the threads it watches.
      ...owlFeatures['restart-stopped-threads'] ? { babysitting: { retired: true } } : {},
      ...(policy ? { authority: policy } : {}),
      ...(options.providers ? { providers: options.providers } : {}),
      ...(options.reasoner ? { reasoner: options.reasoner } : {}),
      ...(options.clients ? { clients: options.clients } : {}),
      ...(options.locateClient ? { locateClient: options.locateClient } : {}),
      openExternal: async () => { throw new Error('Open account settings on the host machine to continue.') },
      openThreadFolder: async () => { throw new Error('This folder is on the host machine. Open it there to continue.') },
      logFailure: code => options.log?.(code),
      // A desktop shows this host's refusals, so an image this host lost is named as the host's, not "this computer".
      missingAttachment: MISSING_REMOTE_ATTACHMENT,
      // The host connects every provider that is installed and signed in here, except the ones turned off (ADR-0036).
      runsAs: 'headless-host',
      // The host owns its worktrees, so it reclaims them under the rules in its own settings (ADR-0041, ADR-0025).
      worktreeCleanup: { pullRequestMerged: githubPullRequestMerged, pullRequestState: githubPullRequestState, log: event => options.log?.(event) },
      claudeSettingsLog: event => options.log?.(event),
      // Kept within the thumbnails' own budget in bytes, as the desktop keeps its copies (ADR-0170, decision 34).
      ...pictures ? { reducedPictures: new ReducedPictures((dataUrl, edge) => pictures.reduce(dataUrl, edge), new KeptThumbnails()) } : {},
    })
    // Sotto's tool servers for this host's own threads (#1310), on this machine's loopback with this host's own tokens:
    // `sotto_delegate`, and `sotto_media` with inline media on (ADR-0170, request-only), since this host keeps its own
    // threads' pictures. `sotto_visual` and `sotto_pull_requests` join this list, each as its own change.
    const agentHost = runtime.agentHost
    // Watcher runs on a desktop, so a thread here reaches it over that desktop's connection (ADR-0073, November 2, 2026).
    const tellWatcherRelay = watcherEnabled && runtime.watcher ? new HostTellWatcherRelay() : undefined
    // Cross-machine parent-to-parent coordination relay (ADR-0216, Slice 3; Owl only).
    if (parentCoordinationEnabled && runtime.threadCoordination) {
      coordinationRelay = new HostCoordinationRelay({
        recorded: clientId => recordedDesktop(clientId),
        mayAnswer: desktopCounts,
      })
      coordinationRelay.useService(runtime.threadCoordination)
    }
    const threadTools: (ScopedThreadTools & { close(): Promise<void> })[] = [
      ...(runtime.delegation && crossMachineEnabled
        ? [new DelegationToolServer(runtime.delegation, { roles: owlFeatures['worker-roles'], machines: true, place: 'this-machine', relay: delegationRelay !== undefined, swarms: workerSwarmsEnabled })] : []),
      ...(runtime.threadCoordination ? [new CoordinationToolServer(runtime.threadCoordination)] : []),
      ...(owlFeatures['inline-media'] ? [new MediaToolServer({ admits: threadId => agentHost.admitsShownMedia(threadId), show: (threadId, input) => agentHost.showMedia(threadId, input) })] : []),
      // `sotto_plugins` (ADR-0205): this host's threads use the account copies it holds and this machine's own gh.
      ...(plugins ? [plugins.tools] : []),
      ...(tellWatcherRelay && runtime.watcher ? [tellWatcherTools(agentHost, runtime.watcher, (threadId, words, userMessage) => tellWatcherRelay.tell({ threadId, words, ...userMessage ? { userMessage } : {} }),
        (threadId, ready) => tellWatcherRelay.tell({ threadId, ready }))] : []),
    ]
    if (threadTools.length) runtime.agentHost.useThreadTools(threadTools)
    // A plugin change waits on a card in its thread: one of this host's own requests, answered as its others are.
    if (plugins) runtime.agentControl.useSottoRequests(plugins.changes)
    // A deleted thread takes its waiting cards and its mail grants with it.
    if (plugins) { const held = plugins; runtime.agentControl.onThreadsDeleted(threadIds => { held.forgetThreads(threadIds) }) }
    // A provider signed in from a paired client's browser is connected here for that client (ADR-0037).
    const signIns = new ProviderSignIns({ ...(options.signInCommand ? { command: options.signInCommand } : {}), cursorConfigDirectory: join(directory, 'cursor', 'config'), antigravityDirectory: directory,
      antigravityBinaryPath: () => runtime.agentControl.configuration().antigravityBinaryPath,
      ...(heldProviders.has('hermes') ? {} : { hermesHome: join(directory, 'hermes'), hermesSignedOut: runtime.hermesAccountChanged }),
      connect: async (provider, clientId) => {
        const hermes = provider === 'hermes' ? runtime.connectedHermes() : undefined
        if (hermes) return await hermes.refreshChatGptModels() ? undefined : 'Hermes did not return any ChatGPT models.'
        const client = { clientId, user: pairing.list().find(item => item.clientId === clientId)?.name ?? 'Paired client', transport: 'socket' as const }
        const state = await runtime.hostService.command({ type: 'connect', provider }, client)
        const status = state.host.providers?.find(item => item.id === provider)
        if (status?.connection !== 'connected') return status?.error ?? state.error ?? 'It did not confirm the connection.'
        return provider === 'hermes' && runtime.connectedHermes()?.hasChatGptModels() === false ? 'Hermes did not return any ChatGPT models.' : undefined
      } })
    let listener: Awaited<ReturnType<typeof startSocketServer>> | undefined
    let phones: HostPhoneAccess | undefined
    let threadMoves: HostThreadMoves | undefined
    const descriptorPath = join(directory, 'host-listener.json')
    // The launch script reads the descriptor on every connect, while the host may be writing it again for a new tailnet
    // address, so it is written whole to a private temporary file and renamed into place: a reader never sees half of it.
    const descriptorStore = new AtomicJsonStore<Record<string, unknown>>(descriptorPath, value => value as Record<string, unknown>, () => ({}))
    /** Whether the host writes its descriptor: from its listener's start until it closes. */
    let describing = false
    /** The tailnet address the descriptor last recorded, set only once a write succeeded, so a failed one is tried again. */
    let recordedAddress: string | undefined
    let descriptorWrites: Promise<void> = Promise.resolve()
    const writeDescriptor = (): Promise<void> => {
      // Each write starts after the last one settles either way, so one that failed never stops the ones after it.
      const write = descriptorWrites.catch(() => undefined).then(async () => {
        if (!listener || !describing) return
        const tailnetAddress = phones?.address()
        await descriptorStore.write({ ...listener.descriptor, adminToken: listener.adminToken,
          ...(options.startedBy ? { startedBy: options.startedBy } : {}), ...(tailnetAddress ? { tailnetAddress } : {}) })
        recordedAddress = tailnetAddress
      })
      descriptorWrites = write
      return write
    }
    const about = () => ({ tailnetAddress: phones?.address(), startedBy: options.startedBy })
    try {
      if (options.port === undefined) heldMoves = null
      if (options.port !== undefined) {
        // The host's two listeners keep one set of command receipts, so a desktop that moves between them never runs a
        // retried command twice (ADR-0053).
        const receipts = new CommandReceipts()
        // And one set of confirmation receipts, so a receipt given on one listener is spent once on either (#1691).
        const pullRequestConfirmations = new PullRequestConfirmations()
        // Phone access opens its own loopback listener, on a port it remembers, for Tailscale Serve to carry: the tailnet
        // listener, which carries desktops the launch script recorded as well as phones (ADR-0053). This one, with the
        // administrative routes, stays reachable only from this machine and through the desktop's SSH (ADR-0050).
        // One for both listeners, so an update one desktop runs over either is the only one running (ADR-0088).
        const selfUpdate = options.entryPath ? createHostSelfUpdate({ entry: options.entryPath, dataDirectory: directory, port: options.port,
          hostId, sottoVersion: options.sottoVersion ?? packageVersion, startedBy: options.startedBy,
          ...(options.releasesUrl ? { releasesUrl: options.releasesUrl } : {}), ...(options.log ? { log: options.log } : {}) }) : undefined
        if (selfUpdate && !selfUpdate.ok) options.log?.(selfUpdate.reason === 'update-not-owned' ? 'host-update-not-owned' : 'host-update-layout-unknown')
        const hostUpdate = selfUpdate?.ok ? { hostUpdate: selfUpdate.update } : {}
        // One for both listeners, so a move begun on one is the same move on the other. Bundles wait in the data folder.
        // The runtime's own bundles where it has them, so this host's delegations and its socket moves keep one record (#1316 part 2).
        const branchMoves = crossMachineEnabled ? new HostBranchMoves(runtime.branchBundles ?? new BranchBundles({ stagingDirectory: join(directory, 'branch-moves'),
          recordsPath: join(directory, 'branch-moves.json') }), foldersOf(() => runtime.hostService.view())) : undefined
        await branchMoves?.start().catch(() => options.log?.('branch-moves-staging-clear-failed'))
        // A thread moved here from another machine starts from the branch moved here for it (#1178), on the same Owl answer,
        // held to what this host lets the asking desktop give a thread here. This host's own threads move too (part 3): it
        // holds one for the desktop, by its own record, and fences it until the move ends.
        heldMoves = branchMoves ? new HostThreadMoveSources(directory, { control: runtime.agentControl, workspace: runtime.agentHost,
          ...runtime.delegation ? { delegations: runtime.delegation } : {} }) : null
        // The coordinator has read its own record, so the fences are made to agree with the held moves before any desktop asks.
        await heldMoves?.start().catch(() => options.log?.('thread-moves-held-start-failed'))
        if (heldMoves) { const held = heldMoves; runtime.agentControl.onThreadsDeleted(threadIds => { held.forgetThreads(threadIds) }) }
        threadMoves = branchMoves ? new HostThreadMoves(directory, { control: runtime.agentControl, workspace: runtime.agentHost,
          mayAnswer: client => policy?.mayGrant(client).allowed ?? false, ...heldMoves ? { sources: heldMoves } : {} }) : undefined
        // The browser goes to both listeners; each lists it only to desktops (ADR-0198).
        const hostedBrowser = browser as HostBrowserTools | undefined
        const listenerServices = { ...hostedBrowser ? { browser: hostedBrowser } : {}, ...tellWatcherRelay ? { tellWatcher: tellWatcherRelay } : {}, ...branchMoves ? { branchMoves } : {}, ...threadMoves ? { threadMoves } : {}, ...delegationRelay && runtime.delegation ? { delegationRelay } : {}, ...delegationRemote && runtime.delegation ? { delegationRemote } : {}, ...coordinationRelay && runtime.threadCoordination ? { coordinationRelay } : {}, ...pluginMeshyModels ? { phoneModels: pluginMeshyModels } : {} }
        // The host's own OpenCode signed in to model sources from a desktop (#1107), only where its OpenCode runs.
        const opencodeSignIn = runtime.opencodeSignIn ? { opencodeSignIn: runtime.opencodeSignIn } : {}
        const onDisconnect = socketDisconnects(directory)
        phones = startHostPhoneAccess({ directory, service: runtime.hostService, pairing, policy, settings, startup,
          ...(owlFeatures['sotto-connect'] ? { connect: {
            keys: await hostConnectKeyStore(directory, options.keyFile),
            ...(options.connectWebSocket ? { webSocket: options.connectWebSocket } : {}),
          } } : {}),
          // A revoked desktop's account copies, and their secrets, are deleted with it (ADR-0205, amending ADR-0025).
          ...(pluginAccountCopies ? { onClientRevoked: (clientId: string) => { void pluginAccountCopies.forgetDesktop(clientId).catch(() => options.log?.('plugin-account-copies-not-forgotten')) } } : {}),
          desktops, listener: { signIns, ...opencodeSignIn, watcherDesktops: desktops, clientUpdates: true, receipts, pullRequestConfirmations, about, delegation, ...hostUpdate, ...listenerServices, ...(options.sottoVersion ? { sottoVersion: options.sottoVersion } : {}),
            // The listener with the administrative routes counts every client a desktop.
            ...(options.compressPhones === false ? { compressPhones: false } : {}), phoneSends: phoneSendsFor(directory), onDisconnect },
          ...(options.tailscale ? { tailscale: options.tailscale } : {}), ...(options.log ? { log: options.log } : {}) })
        const tailnet = phones
        listener = await startSocketServer({ service: runtime.hostService, pairing, port: options.port, signIns, ...opencodeSignIn, clientUpdates: true, phones: tailnet.administration, onDisconnect,
          heldSessions: runtime.heldSessions,
          watcherDesktops: desktops, delegation, ...hostUpdate, ...listenerServices,
          ...(options.origins ? { origins: options.origins } : {}), ...(options.sottoVersion ? { sottoVersion: options.sottoVersion } : {}),
          receipts, pullRequestConfirmations, about, phoneAccess: () => tailnet.summary(), onRevoked: clientId => { tailnet.revoked(clientId) },
          mayAnswer: client => policy?.mayGrant(client).allowed ?? false,
          setAnswers: (clientId, allowed) => {
            if (!policy) throw new Error('Permission policies are unavailable on this host.')
            // A phone's pairing is its grant, and Remove the only revocation (ADR-0033); `--deny-answers` is for a desktop.
            if (!allowed && tailnet.isPhone(clientId)) throw new Error('Remove a phone to stop it answering.')
            policy.setRemoteAnswers(clientId, allowed, 'The user allowed this paired device to answer permission requests on the host.')
          },
        })
        const { peers } = listener
        // A desktop or phone on the tailnet listener is a window in front as much as one through SSH is.
        peersConnected = () => peers() > 0 || tailnet.peers() > 0
        const loopback = listener
        nextPromptsWanted = () => loopback.nextPromptsWanted() || tailnet.nextPromptsWanted()
        describing = true
        await writeDescriptor()
        // Serve comes up seconds after the host does, and may move: the descriptor follows its address.
        tailnet.subscribe(address => { if (describing && address !== recordedAddress) void writeDescriptor().catch(() => options.log?.('host-descriptor-write-failed')) })
      }
    } catch (error) {
      await Promise.allSettled([
        async () => signIns.close(), async () => phones?.close(), async () => listener?.close(),
        ...threadTools.map(tools => async () => tools.close()), async () => plugins?.close(),
      ].map(stop => stop()))
      throw error
    }
    // Started once the host is up; close drains a sweep in progress through the runtime, before its host closes.
    runtime.worktreeCleanup.start()
    let closing: Promise<void> | undefined
    return {
      service: runtime.hostService, credentials, pairing, descriptor: listener?.descriptor,
      close: (): Promise<void> => {
        closing ??= (async () => {
          // First, and before anything here is waited on: a plugin change still waiting on its card stops, and no
          // answer to it is taken. Phone access and the listener can take seconds to close, and a card allowed in
          // that time would change something outside Sotto for a host that is already going away.
          const pluginsClosed = plugins?.close()
          delegationRelay?.close()
          coordinationRelay?.close()
          signIns.close()
          // Phone access goes first: it takes Sotto's Serve setting away, so nothing on the tailnet points at a closed port.
          // The descriptor is no longer written from here on, so the one removed below stays removed.
          try { await phones?.close() } catch { options.log?.('phone-access-close-failed') }
          describing = false
          await descriptorWrites.catch(() => undefined)
          threadMoves?.close()
          try { await listener?.close() } finally {
            // No thread's tool call is taken once the host is closing; a call already running ends with its service. No
            // phone is left to ask for a copy, so the picture worker goes too.
            await Promise.allSettled([...threadTools.map(tools => tools.close()), pluginsClosed, browser?.close(), pictures?.close()])
            try { await runtime.close() } finally {
              memory?.close()
              if (listener) {
                try { const current = JSON.parse(await readFile(descriptorPath, 'utf8')) as { adminToken?: string }; if (current.adminToken === listener.adminToken) await unlink(descriptorPath) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') options.log?.('host-descriptor-cleanup-failed') }
              }
            }
          }
        })()
        return closing
      },
    }
  } catch (error) {
    await Promise.allSettled([
      async () => delegationRelay?.close(), async () => coordinationRelay?.close(), async () => browser?.close(), async () => plugins?.close(), async () => startedRuntime?.close(),
      async () => pictures?.close(),
    ].map(stop => stop()))
    try { memory?.close() } catch { /* Keep the startup failure. */ }
    throw error
  }
}

export function parseHostArguments(args: readonly string[], env: NodeJS.ProcessEnv = process.env): HeadlessHostOptions {
  let dataDirectory = env.SOTTO_HOST_DATA, keyFile = env.SOTTO_HOST_KEY_FILE
  let port = 0
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument !== '--data' && argument !== '--key-file' && argument !== '--port') throw new HostArgumentError('Use --data <folder> and optionally --key-file <file>.')
    const value = args[++index]
    if (!value || value.startsWith('--')) throw new HostArgumentError('Each host option needs a value.')
    if (argument === '--data') dataDirectory = value
    else if (argument === '--key-file') keyFile = value
    else { port = Number(value); if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 0 || port > 65535) throw new HostArgumentError('Choose a port from 0 through 65535.') }
  }
  if (!dataDirectory?.trim()) throw new HostArgumentError('Choose a host data folder with --data or SOTTO_HOST_DATA.')
  return { dataDirectory: resolve(dataDirectory), port, ...(keyFile ? { keyFile: resolve(keyFile) } : {}),
    ...(startedBySotto(env.SOTTO_HOST_STARTED_BY) ? { startedBy: env.SOTTO_HOST_STARTED_BY } : {}),
    // On unless set to exactly 0, the way to stop compressing for phones without a release (#2394).
    ...(phonesCompressed(env) ? {} : { compressPhones: false }) }
}

/**
 * The code a host that did not start exits with. Another live host holding the data folder gets its own, which a start
 * at boot unit does not retry (ADR-0054); every other refusal is 1, which it does.
 */
export function hostStartExitCode(error: unknown): number {
  return error instanceof HostLockHeldError ? HOST_LOCK_HELD_EXIT_CODE : 1
}

/** The process stays available without a provider connection; SIGTERM and SIGINT stop it cleanly. */
export async function runHeadlessCommandLine(args = process.argv.slice(2), write: (text: string) => void = text => process.stdout.write(text), color = process.stdout.isTTY === true): Promise<void> {
  const adminFlags = ['--pairing-code', '--allow-answers', '--deny-answers', '--revoke-client']
  const action = args[0] === 'connect' ? 'connect' : args.find(argument => adminFlags.includes(argument))
  if (action) {
    try {
      const index = args.indexOf(action)
      const connect = action === 'connect', off = connect && args.includes('--off')
      const needsClient = !connect && action !== '--pairing-code'
      const clientId = needsClient ? args[index + 1] : undefined
      if (needsClient && (!clientId || clientId.startsWith('--'))) throw new HostArgumentError('Choose a paired client by its client ID.')
      const options = parseHostArguments(args.filter((arg, position) => position !== index && (!needsClient || position !== index + 1) && !(off && arg === '--off')))
      const descriptor = JSON.parse(await readFile(join(options.dataDirectory, 'host-listener.json'), 'utf8')) as { port: number; hostId: string; adminToken: string }
      if (!Number.isInteger(descriptor.port) || descriptor.port < 1 || descriptor.port > 65535 || typeof descriptor.adminToken !== 'string') throw new Error('The host descriptor is invalid.')
      const route = connect ? 'phones-command' : action.slice(2)
      const body = connect ? { command: off ? { type: 'set-connect', enabled: false } : { type: 'connect-link', action: 'print' } }
        : clientId ? { clientId } : undefined
      const response = await fetch('http://127.0.0.1:' + descriptor.port + '/v1/admin/' + route, {
        method: 'POST', headers: { Authorization: 'Bearer ' + descriptor.adminToken, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000), redirect: 'error',
      })
      if (!response.ok) throw new Error('The host refused this administration request.')
      const result = await response.json() as { hostId?: string; error?: string; state?: { connectEnabled?: boolean }; connectLink?: { link: string } | null }
      if (result.hostId !== descriptor.hostId) throw new Error('The host identity changed.')
      if (connect) {
        if (result.error === CONNECT_NOT_OFFERED) throw new HostArgumentError(CONNECT_NOT_OFFERED)
        if (result.error || result.state?.connectEnabled !== !off) throw new HostArgumentError('Sotto Connect could not be changed. Check the running host and its Relay address, then try again.')
        if (off) write('Reach this computer from anywhere: off\n')
        else if (result.connectLink) write(terminalConnectLink(result.connectLink.link, color))
        else throw new HostArgumentError('Sotto Connect is on, but no Connect link was made. Check the host’s Relay address and run sotto-host connect again.')
      } else write(JSON.stringify(result) + '\n')
    } catch (error) {
      console.error(error instanceof HostArgumentError ? error.message : 'The running host could not complete this action. Check its data folder and try again.')
      process.exitCode = 1
    }
    return
  }
  let stopping = false
  let host: Awaited<ReturnType<typeof startHeadlessHost>> | undefined
  const keepAlive = setInterval(() => undefined, 60_000)
  const stop = (): void => {
    stopping = true
    if (!host) return
    clearInterval(keepAlive)
    process.removeListener('SIGTERM', stop)
    process.removeListener('SIGINT', stop)
    void host.close().catch(() => { console.error('[Sotto] host-shutdown-failed'); process.exitCode = 1 })
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  try {
    const options = parseHostArguments(args)
    // Read once: the provider processes this host starts must not inherit the mark, nor the phone compression switch.
    delete process.env.SOTTO_HOST_STARTED_BY
    delete process.env.SOTTO_HOST_COMPRESS_PHONES
    // Said at start, so whoever turned phone compression off can see it took.
    if (options.compressPhones === false) console.error('[Sotto] phone-compression-off')
    // The entry this process runs is where the host was installed, which a host that updates itself reads (ADR-0088).
    host = await startHeadlessHost({ ...options, ...(process.argv[1] ? { entryPath: process.argv[1] } : {}), log: event => console.error('[Sotto] ' + event) })
    if (stopping) stop()
    else { console.error('[Sotto] host-ready'); if (host.descriptor) write(JSON.stringify({ ...host.descriptor, event: 'ready' }) + '\n') }
  } catch (error) {
    clearInterval(keepAlive)
    process.removeListener('SIGTERM', stop)
    process.removeListener('SIGINT', stop)
    console.error('[Sotto] host-start-failed')
    if (error instanceof HostLockError || error instanceof HostArgumentError || error instanceof HostKeyMigrationError) console.error(error.message)
    else console.error('Check the data folder and its original key file, then retry with the same --data and --key-file: host/index.js from an extracted archive, out/host/index.js from a checkout.')
    process.exitCode = hostStartExitCode(error)
  }
}

if (require.main === module) void runHeadlessCommandLine()
