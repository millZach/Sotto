import type { SshTerminalHost } from './sshTerminal'
import type { HostBrowserFrame, HostBrowserMethod, HostBrowserRequest } from '../../shared/hostBrowser'
import type { BrowserEvent } from '../../shared/browser'
import { msg, t } from '@lingui/core/macro'
import { join } from 'node:path'
import { parseHostEntityKey } from '../../shared/clientIdentity'
import { z } from 'zod'
import { HOST_RUNTIMES, remoteHostSchema, type HostRuntime, type HostAddTailnet, type HostForgotten, type HostForgottenCause, type HostPhonesView, type HostSetupChoice, type HostSetupState, type HostSetupStep, type HostsCommand, type HostsState, type HostStatus, type RemoteHost } from '../../shared/hosts'
import type { HostPhonesCommand } from '../../shared/phones'
import type { HostPhonesLink } from './hostPhones'
import { AtomicJsonStore } from '../storage/atomicJsonStore'
import { RetainedDraftStore } from '../agents/retainedDraftStore'
import type { AgentCredentials } from '../agents/credentials'
import { HostConnectionError, HostUpdateMissed, SocketHostService, type HostUpdateMiss } from '../agents/socketHostService'
import { socketDisconnects, type SocketDisconnectEvent } from '../../host/socketDisconnects'
import { afterSocketMiss, missOf, restartFromOutcome, restartSettled, socketStepResult, updateCarrier } from './hostSelfUpdateRoute'
import { HOST_UPDATE_RESTART_BUDGET_MS, type HostUpdateAnswer, type HostUpdateRequest, type HostUpdateRestartResult } from '../../shared/hostSelfUpdate'
import { afterTailnetFailure, classifyTailnetFailure, connectOrder, TAILNET_HEALTH_MS, TAILNET_RETURN_MS, tryTailnetAfterSsh, type HostConnectionPreference, type HostVia, type TailnetFailure } from './hostConnectionPlan'
import { TailnetStore } from './tailnetStore'
import { hostTailnetSetting, retryTailnetServe, settingAddress, settingNote, type HostTailnetSetting } from './hostTailnetSetting'
import { HostAdminRefused } from './hostAdminRequest'
import { hostHealthSchema, type HostHello } from '../../shared/hostProtocol'
import { isTailnetAddress, startedBySotto } from '../../shared/hostConnection'
import type { BootStatus } from '../../shared/bootStart'
import { validateSshHost } from './sshHostValidation'
import { CONNECT_FAILURES, english, failureWords, SaidError, shown, sshFixWords, WordedError, type Said } from './hostFailureWords'
import { SshFailure, SshHostLauncher, type SshBootResult, type SshCallbacks, type SshFailureCode, type SshHostConnection, type SshHostUpdateOperation, type SshHostUpdateOptions, type SshHostUpdateResult } from './sshLauncher'
import { failureStep } from './sshFailure'
import { SignInStopped, type PressConnection } from './adminConnection'
import { AdminConnections, type AdminSignInReport } from './adminConnections'
import { revokeByHandCommand } from './revokeCommand'
import { isTailscaleApprovalUrl } from './tailscaleApproval'
import type { DesktopHostConnection, DesktopHostRouter } from './desktopHostRouter'
import type { HostUpdateCandidate } from './hostUpdate'
import { bootRemovalCommand, type HostBootCandidate } from './hostBootStart'
import type { HostBootAction, HostBootState } from '../../shared/bootStart'
import type { HostUpdateAction, HostUpdateState } from '../../shared/hostUpdates'
import { nameHostInRefusal, type AgentProviderStatus, type ProviderId } from '../../shared/agents'
import { heldProvidersOption, type HeldProviders } from '../../shared/heldProviders'
import type { HostProviderJobSource, ProviderJobHost } from './hostProviderJob'
import { HOST_ANSWER_LOST_WORDS, opencodeHostNeedsUpdateWords, SIGN_IN_INTERFACE_WORDS } from '../../shared/interfaceWords'
import { isOpenCodeSignInPage, opencodeSignInComesBack, type SignInRefusalReason, type SignInWait } from '../../shared/opencodeSignIn'
import { isProviderSignInPage, type HostOpenCodeSignInRequest, type HostClientUpdateRequest, type HostProviderAction, type HostProviderActionResult, type HostSignIn, type HostSignInRequest, type ProviderSignInView } from '../../shared/hostProviders'

/** Files from before the switch have no `sshPort` or `enabled` and still read: both are optional, and no `enabled` means on. */
const PREVIOUS_CLIENT_IDS_MAX = 64
/** How long an update press waits out a transient host reconnect before refusing as disconnected. */
const TRANSIENT_RECONNECT_WAIT_MS = 2_500
const savedHostSchema = remoteHostSchema.extend({
  hostId: z.uuid().optional(),
  clientId: z.string().optional(),
  /** Client IDs this desktop previously held on this host before re-pairing, so cross-machine links still resolve (#2863). */
  previousClientIds: z.array(z.string().min(1).max(512)).max(PREVIOUS_CLIENT_IDS_MAX).optional(),
  /** The host program the owner chose on the row (ADR-0214). Absent means Node; kept whole when the Owl feature is off. */
  runtime: z.enum(HOST_RUNTIMES).optional(),
})
type SavedHost = z.infer<typeof savedHostSchema>
function rememberPreviousClientId(host: SavedHost, nextClientId: string): void {
  const oldClientId = host.clientId
  if (!oldClientId || oldClientId === nextClientId) return
  const kept = (host.previousClientIds ?? []).filter(id => id !== oldClientId && id !== nextClientId)
  kept.push(oldClientId)
  host.previousClientIds = kept.slice(-PREVIOUS_CLIENT_IDS_MAX)
}
/** What a row shows of a saved host, read for every row each time Hosts publishes. */
const hostFieldsSchema = remoteHostSchema.strip()
type Connection = Omit<RemoteHost, 'enabled'>
/** What Settings > Hosts & phones asks of the host setup (ADR-0035), which runs beside the saved hosts and reports into them. */
export interface HostSetupSource {
  state(): HostSetupState | undefined
  choice(): HostSetupChoice | undefined
  command(command: Extract<HostsCommand, { type: 'start-setup' | 'stop-setup' | 'dismiss-setup' }>): Promise<void>
  subscribe(listener: () => void): () => void
}
/** Each remote host's phone access (ADR-0050): Settings > Hosts & phones shows it, and its Phones dialog sends it presses. */
export interface HostPhonesSource {
  state(): HostPhonesView[]
  command(id: string, command: HostPhonesCommand): Promise<void>
  watch(id: string, watching: boolean): void
  subscribe(listener: () => void): () => void
}
/** What the Threads page's host update panel asks of the host updates (ADR-0040), which follow the saved hosts. */
export interface HostUpdateSource {
  state(): HostUpdateState[]
  /** Saved hosts whose host archive for the version Sotto is downloading is still being asked about (ADR-0077). */
  checking?(): string[]
  command(id: string, action: HostUpdateAction): Promise<void>
  /** Why another command on this saved host must wait for its update, or nothing when none is under way. */
  busy(id: string): string | undefined
  /** Drops any update state kept for a saved host that has been forgotten. */
  forget?(id: string): void
  subscribe(listener: () => void): () => void
}
/** What Settings > Hosts & phones asks of the start at boot changes (ADR-0054), which follow the saved hosts. */
export interface HostBootSource {
  state(): HostBootState[]
  command(id: string, action: HostBootAction): Promise<void>
  /** Why another command on this saved host must wait for its start at boot change, or nothing when none is running. */
  busy(id: string): string | undefined
  subscribe(listener: () => void): () => void
}
/** The launch script's answers to a restart that it gave before stopping anything, so the host runs as it did. */
const UNTOUCHED_RESTARTS: ReadonlySet<string> = new Set(['update-not-owned', 'update-stop-failed', 'update-busy', 'update-missing', 'update-invalid'])
/** The launch script's answers to a start at boot change that it gave before stopping anything, so the host runs as it did. */
const UNTOUCHED_BOOT_CHANGES: ReadonlySet<string> = new Set(['boot-unit-taken', 'boot-install-failed', 'boot-stop-failed', 'update-busy', 'archive-missing'])
/** The commands that act on one saved host's connection, which wait while that host is being updated or its start at boot changes. */
const CONNECTION_COMMANDS: ReadonlySet<HostsCommand['type']> = new Set<HostsCommand['type']>(['save', 'set-enabled', 'set-connection', 'set-runtime', 'connect', 'disconnect', 'stop-host', 'forget'])
/**
 * One connect to a saved host and what it opened. `via` is the connection its socket is on: the SSH connection's forward,
 * where `ssh` is that connection while it is open, or the host's tailnet address, with no `ssh` and no launcher at all
 * (ADR-0053). A press that needs the launch script goes over `ssh` when it is there, and over an admin connection
 * otherwise (see `press()`). `up` follows the socket.
 *
 * `closing` is set while Stop host or Forget runs. Both drop the socket on purpose before the SSH reply
 * arrives (the host closes its listener to stop, and a revoke closes the revoked peer), and a drop then
 * must not be read as a lost connection: reconnecting would restart the host being stopped, or pair again
 * with the host just told to forget this computer.
 */
interface LiveHost { via: HostVia; launcher?: SshHostLauncher; ssh?: SshHostConnection; sshClosed?: boolean; socket?: SocketHostService; up?: boolean; registeredHostId?: string; generation: number; closing?: boolean
  /** While the socket moves to the tailnet: the connect it is leaving, which keeps its threads and presses until the move ends. */
  from?: LiveHost
  /** The move itself, set with `from`: a restart pressed meanwhile waits for it, so it holds the threads of the connect that has them. */
  moving?: Promise<boolean>
  /** Presses running over this connect's SSH connection now. A move to the tailnet closes that connection only once none is. */
  presses?: number
  /** Set when a move to the tailnet left this connect while a press still ran on its SSH connection, which closes after it. */
  closeWhenIdle?: boolean
  /** Prior client ID superseded by re-pairing; revoked only after the new client ID is recorded in desktop-clients.json (#2863). */
  replacedClientId?: string }
/** Where a socket opens: the address, and the host that must answer there. A tailnet connection's health check is shorter. */
interface SocketTarget {
  readonly url: string; readonly expectedHostId: string; readonly healthTimeoutMs?: number
  /** The address a browser on this computer reaches the same listener at, when the socket's own is not one. */
  readonly browserUrl?: string
}
/** A pending reconnect. `timer` is absent while the first attempt of a launch or a switch-on runs. */
interface Retry { timer: ReturnType<typeof setTimeout> | undefined; attempt: number; active: LiveHost | undefined
  /** Set for the first attempt after a switch-on or an edit, which reads Connecting… rather than Reconnecting…. */
  first?: boolean
  /** Set for the first attempt after Edit connection's save, which goes over SSH so the saved route is what it tries. */
  edited?: boolean
  /**
   * Set while an attempt the user pressed for runs: Connect, a switch-on or an edit. It tries the tailnet and SSH both, and
   * an approval nobody gave stops it, since the user is there to approve. Sotto's own retries after it carry no mark.
   */
  pressed?: boolean
  /** When the drop that began these retries happened, for the tailnet-only first minute (ADR-0053). */
  since?: number
  /**
   * How long from `since` these retries try the tailnet alone, when not the first minute: after a host update's restart sent
   * over the tailnet, the whole restart budget (ADR-0088, October 16 amendment).
   */
  tailnetOnlyMs?: number }
/**
 * Failures only the user can resolve stop the reconnect backoff instead of retrying: SSH refused this
 * account, a host key changed or was not trusted, a prompt went unanswered, the host machine lacks what
 * the host needs. Everything else (an unreachable network, a host still starting) is retried. The code
 * decides, never the message.
 */
const FINAL_SSH_FAILURES: ReadonlySet<SshFailureCode> = new Set<SshFailureCode>(['ssh-missing', 'ssh-too-old', 'auth-failed', 'host-key-changed', 'host-key-rejected',
  'identity-file-unreadable', 'prompt-unanswered', 'tailscale-unapproved', 'node-missing', 'node-too-old', 'node-too-new', 'archive-missing', 'descriptor-invalid', 'permission-setup-failed',
  // A boot unit that would not start the host, or kept failing, needs its journal read on the host; retrying only starts it again (ADR-0054).
  'boot-start-refused', 'boot-unit-failed'])
/** A failure on this side of the connection that no retry can fix: the host is not the one saved, or pairing was lost for good. */
class FinalHostError extends WordedError {}
/** A move to the tailnet that gave way to an update before it took the threads' place: the host stays on SSH, as it was. */
class MoveWaits extends Error {}
/**
 * Why a connect went to SSH past the tailnet: what the row says, the address that just failed, which waits for the 5-minute
 * check, and whether the tailnet was tried first at all.
 */
interface TailnetMiss { readonly note?: HostStatus['tailnetNote']; readonly failed?: string | undefined; readonly tried?: boolean }
/** What Add host's tailnet step found: the host's setting once it is on, or why the host stays on its SSH connection. */
type StayedOnSsh = 'no-tailscale' | 'old-host' | 'not-reached' | 'refused'
/** Add host's tailnet step: the setting once it is on, or why the host stays on SSH, with the host's sentence when it gave one. */
type AddStepAnswer = { readonly setting: HostTailnetSetting } | { readonly why: StayedOnSsh; readonly error?: string | undefined }
/** T3 Code's reconnect backoff: 3, 4, 8 and then every 16 seconds, until the user stops it. */
const RECONNECT_DELAYS_MS = [3_000, 4_000, 8_000, 16_000] as const
export const reconnectDelayMs = (attempt: number): number => RECONNECT_DELAYS_MS[Math.min(Math.max(attempt, 0), RECONNECT_DELAYS_MS.length - 1)]!
/** A failure's fix as kept: the sentence's words and the command. */
interface FailureFix { readonly text: Said; readonly command: string }
/** A connect failure as its row shows it now, and the words it was said in. */
interface ShownFailure { readonly words: Said; readonly error: string; readonly fix?: FailureFix }
/** The host part of an SSH target, which names a new host until the user renames it. */
const targetHost = (target: string): string => target.split('@').at(-1) ?? target
/** Whether a saved host already has these SSH settings and name, so saving them would change nothing. */
function sameConnection(saved: SavedHost, input: Connection): boolean {
  return saved.name === input.name && saved.target === input.target && saved.installPath === input.installPath && saved.dataDirectory === input.dataDirectory
    && (saved.identityFile ?? '') === (input.identityFile ?? '') && saved.sshPort === input.sshPort
}
/** Checks a connection the way the launcher will, so a mistyped one is refused before anything starts. */
function validateConnection(host: Connection): void {
  validateSshHost({ target: host.target, installPath: host.installPath, dataDirectory: host.dataDirectory,
    ...(host.sshPort ? { sshPort: host.sshPort } : {}), ...(host.identityFile ? { identityFile: host.identityFile } : {}) })
}

/** Configuration contains no credentials; tokens use the desktop's existing OS-encrypted store. */
export class DesktopHosts {
  private readonly retainedDrafts: RetainedDraftStore
  private readonly store: AtomicJsonStore<SavedHost[]>
  private saved: SavedHost[] = []
  private readonly status = new Map<string, HostStatus>()
  /** The connect failure each row shows, kept as words (see `said`). */
  private readonly failures = new Map<string, ShownFailure>()
  private readonly live = new Map<string, LiveHost>()
  private readonly retries = new Map<string, Retry>()
  private readonly listeners = new Set<(state: HostsState) => void>()
  private emitting = false
  private emitAgain = false
  private emitGeneration = 0
  /**
   * The host Add host is connecting to. Its status, connection and prompt are keyed by its ID like a saved
   * host's, and it joins the saved hosts only once the host answers and this computer pairs.
   */
  private adding: SavedHost | undefined
  /**
   * The host setup's check or add (ADR-0035), kept apart from Add host's so neither cancels the other: the user can
   * add another machine in the dialog while an agent sets one up. It is keyed by its ID the same way.
   */
  private setupAttempt: SavedHost | undefined
  /** Add host's and the setup's connects, which close() waits for so a quit does not leave a credential behind. */
  private pendingAdd: Promise<void> = Promise.resolve()
  private pendingSetup: Promise<void> = Promise.resolve()
  private generation = 0
  /** The host setup, once main has one; Settings > Hosts & phones shows it and sends it its commands. */
  private setup: HostSetupSource | undefined
  private unsubscribeSetup: (() => void) | undefined
  /** The provider job, once main has one (ADR-0035): the tiles show it and send it their Start and Stop. */
  private providerJob: HostProviderJobSource | undefined
  private unsubscribeProviderJob: (() => void) | undefined
  /** The host updates, once main has them (ADR-0040): the Threads page shows them and sends them its presses. */
  private updates: HostUpdateSource | undefined
  private unsubscribeUpdates: (() => void) | undefined
  /** The start at boot changes, once main has them (ADR-0054): Settings > Hosts & phones shows them and sends them its presses. */
  private boot: HostBootSource | undefined
  private unsubscribeBoot: (() => void) | undefined
  /** Each host's phone access, once main has it (ADR-0050). */
  private phones: HostPhonesSource | undefined
  private unsubscribePhones: (() => void) | undefined
  /**
   * A host restarting for an update keeps its place on the Threads page, by saved host, under the host's own ID: its
   * threads read Reconnecting and their drafts stay, until this computer connects to it again and the new connection
   * takes its place, or a failure only the user can fix takes it away.
   */
  private readonly held = new Map<string, string>()
  /** Each saved host's admin connection, while one is open or opening (ADR-0053). */
  private readonly admins: AdminConnections
  /** The Node each host's launch script last ran under, for the command that revokes this computer there by hand. Memory only. */
  private readonly nodePaths = new Map<string, string>()
  /**
   * Each saved host's system as its launch script last named it, `linux-x64`, which names the archive a host update
   * downloads (ADR-0077). Memory, and the tailnet store for a host reached over its tailnet, where no launch runs.
   */
  private readonly systems = new Map<string, string>()
  /** Each Forget notice Forget left, oldest first, until dismissed. */
  private forgotten: HostForgotten[] = []
  /** How this computer reaches each saved host over its tailnet (ADR-0053). */
  private readonly tailnet: TailnetStore
  /** Each host on its SSH connection that prefers the tailnet, and its next try of the tailnet, every 5 minutes. */
  private readonly returns = new Map<string, ReturnType<typeof setTimeout>>()
  /** The connection each saved host was last on, in memory: a host dropped from its tailnet retries the tailnet alone at first. */
  private readonly lastVia = new Map<string, HostVia>()
  /** SSH connections a move to the tailnet left while a press still ran on them; each closes when its last press ends, or at quit. */
  private readonly leaving = new Set<LiveHost>()
  /**
   * Hosts whose tailnet connection said this computer may not answer yet. The grant is written only over SSH, so it waits
   * for the next SSH or admin connection; nothing opens SSH for it alone (ADR-0053, "Authority").
   */
  private readonly grantPending = new Set<string>()
  /** Each host's socket update steps, chained so one runs at a time (see `socketStep`). */
  private readonly socketSteps = new Map<string, Promise<void>>()
  /**
   * Hosts restarting after a restart sent over their socket, with when it was sent and its budget: every reconnect until
   * this computer has read how the restart went tries the tailnet alone, a connection that reached the stopping host and
   * dropped again included (ADR-0088, October 16 amendment).
   */
  private readonly restartWindows = new Map<string, Required<Pick<Retry, 'since' | 'tailnetOnlyMs'>>>()
  /**
   * Hosts whose update under way has run a step over SSH: the tailnet did not answer before it installed, so its later
   * steps, its restart included, may go over an admin connection while the tailnet reconnects (ADR-0088).
   */
  private readonly updatesOverSsh = new Set<string>()
  /** Set by close(): Sotto is quitting, so no retry may start an SSH session the quit drain would leave behind. */
  private closed = false
  private writing: Promise<void> = Promise.resolve()
  /** The providers held to Owl on this run, read once at start; every host connection asks it. */
  private readonly heldProviders: HeldProviders
  private readonly recordDisconnect: (event: SocketDisconnectEvent) => void
  constructor(private readonly options: {
    directory: string; credentials: AgentCredentials; router: DesktopHostRouter;
    /** The providers held to Owl on this run; absent holds every one. */
    watcherEnabled?: boolean; heldProviders?: HeldProviders; streamingPublishCost?: boolean; clientVersion?: string; retainedDrafts?: RetainedDraftStore;
    /** Work across machines (#1310): each host's socket reads its own threads' delegations only where this is on. */
    crossMachineEnabled?: boolean;
    /** Sotto's browser for a host's own threads (ADR-0198): its socket accepts `browser` only where this is on. */
    pairedHostBrowser?: boolean;
    /** A host thread's 3D models shown here (the Meshy plan's ticket 6, part 2): its socket accepts `plugin-meshy-models` only where the `plugins` Owl answer is on. */
    meshyModels?: boolean;
    /** A host thread's sounds shown here (the plugins plan's slice 12, part 4b): its socket accepts `plugin-elevenlabs-sounds` only where the `plugins` Owl answer is on. */
    elevenLabsSounds?: boolean;
    /** Told when the user sends a host away, by its own ID, so that shells over SSH to it end (ADR-0183). */
    onHostLeft?: (hostId: string) => void;
    /** Whether this desktop wants its hosts' next prompts now (ADR-0173), present only while its `next-prompt` Owl answer is on. */
    nextPromptsWanted?: () => boolean;
    /** This desktop relays hosts' delegations to This computer (#1316), only while Work across machines and Watcher run. */
    relaysDelegation?: boolean;
    /** Parent-to-parent thread coordination (ADR-0216 Slice 3; Owl only): accepts `thread-coordination-views` and `thread-coordination-relay`. */
    parentCoordinationEnabled?: boolean;
    /** Antigravity native `/swarm` board reads (ADR-0223; Owl only): accepts `antigravity-swarm-board`. */
    antigravitySwarmBoardEnabled?: boolean;
    /**
     * The host version the update this computer is downloading brings, with Update all on (ADR-0077 decision 6). A host
     * updated to it before Sotto restarts runs ahead of this computer until then, and is told apart from a newer host.
     */
    waitingClientVersion?: () => string | undefined;
    localHostRunning: boolean; localHostEnabled: () => boolean; restart: () => void;
    /** This desktop's own persistent host ID, sent to `desktop-answers` over SSH so re-pair migration can verify identity (#2863). */
    localHostId?: () => string | undefined;
    /**
     * The Owl feature `rust-remote-host` (ADR-0214): each saved host's row offers Node | Rust, and every launch, update and
     * boot change names the host program chosen for that host, Node unless the owner picked Rust. Off, as on stable, a
     * launch names none and the host keeps what it has.
     */
    rustHostChoice?: boolean;
    /** A stand-in launcher, told the host program to name as the app's own would be (`runsRust`). */
    launcher?: (useRustHost?: boolean) => SshHostLauncher;
    retryDelayMs?: (attempt: number) => number;
    /** Opens a Tailscale approval page in the default browser, on the user's press. */
    openExternal?: (url: string) => Promise<void>;
    /**
     * Where a tailnet address is opened. In the app it is the address itself; an end-to-end run maps one MagicDNS name to
     * a loopback stand-in for Tailscale Serve (SOTTO_E2E_TAILNET_MAP), which plain HTTP may reach.
     */
    resolveTailnet?: (address: string) => string;
    /** How long a host on its SSH connection waits before it tries the tailnet again; 5 minutes unless a test says. */
    tailnetReturnMs?: number;
    /** How long an update press waits out a transient host reconnect before refusing as disconnected. */
    transientReconnectWaitMs?: number;
    /** The clock that times the tailnet-only first minute of retries; the system clock unless a test moves it. */
    now?: () => number;
  }) {
    this.heldProviders = heldProvidersOption(options)
    this.recordDisconnect = socketDisconnects(options.directory)
    this.retainedDrafts = options.retainedDrafts ?? new RetainedDraftStore({ watcherEnabled: options.watcherEnabled === true, heldProviders: this.heldProviders })
    this.store = new AtomicJsonStore(join(options.directory, 'remote-hosts.json'), z.array(savedHostSchema).max(20).parse, () => [])
    this.tailnet = new TailnetStore(options.directory)
    this.admins = new AdminConnections({ launcher: host => this.createLauncher(this.saved.find(item => item.id === host.id)), report: (id, report) => this.adminSignIn(id, report),
      node: (id, node) => this.nodePaths.set(id, node), system: (id, system) => void this.rememberSystem(id, system), identityChanged: () => new FinalHostError(CONNECT_FAILURES.identityChanged()) })
  }
  /**
   * Reads the saved hosts and starts connecting every host that is switched on, in the background, the way a
   * dropped connection reconnects: Reconnecting… on the row, the same backoff, and a stop at a failure only
   * the user can fix. Nothing here waits for a host to answer.
   */
  async start(): Promise<void> {
    this.saved = await this.store.read()
    this.options.router.setUsageSavedHosts(this.saved.map(host => host.hostId ?? host.id))
    this.retainedDrafts.setSavedHosts(this.saved.flatMap(host => host.hostId ? [{ hostId: host.hostId, registrationId: host.id }] : []))
    await this.tailnet.load()
    for (const host of this.saved) this.status.set(host.id, { ...this.fields(host), ...(host.hostId ? { hostId: host.hostId } : {}), ...(host.clientId ? { clientId: host.clientId } : {}), phase: 'disconnected' })
    for (const host of this.saved) if (host.enabled !== false) this.keepConnected(host, true)
  }
  get(): HostsState {
    const state = this.options.router.view(); const local = state.connections?.find(item => item.kind === 'local')
    const adding = this.adding ? this.status.get(this.adding.id) : undefined
    const setup = this.setup?.state(), setupChoice = this.setup?.choice(), providerJob = this.providerJob?.state()
    const saved = (id: string): boolean => this.saved.some(host => host.id === id)
    const checks = (this.updates?.checking?.() ?? []).filter(saved)
    return { ...(state.hostId ? { activeHostId: state.hostId } : {}), ...(local ? { localHostId: local.hostId } : {}),
      hosts: this.saved.map(host => ({ ...this.status.get(host.id)!, ...this.fields(host), ...this.tailnetFields(host) })),
      ...(adding ? { adding: { ...adding, ...this.fields(this.adding!) } } : {}),
      ...(setup ? { setup } : {}), ...(setupChoice ? { setupChoice } : {}), ...(providerJob ? { providerJob } : {}),
      // A forgotten host's last answer is left out with its row.
      ...(this.updates ? { updates: this.updates.state().filter(update => saved(update.id)) } : {}),
      ...(checks.length ? { updateChecks: checks } : {}),
      ...(this.phones ? { phones: this.phones.state().filter(view => saved(view.id)) } : {}),
      ...(this.forgotten.length ? { forgotten: [...this.forgotten] } : {}),
      ...(this.boot ? { boot: this.boot.state().filter(view => saved(view.id)) } : {}),
      localHostRunning: this.options.localHostRunning, localHostEnabled: this.options.localHostEnabled() }
  }
  /** Gives Settings > Hosts & phones the host setup: its state joins every published state, and its commands go to it. */
  useSetup(setup: HostSetupSource): void {
    this.unsubscribeSetup?.()
    this.setup = setup
    this.unsubscribeSetup = setup.subscribe(() => this.emit())
    this.emit()
  }
  /** Gives the tiles the provider job: its state joins every published state, and its Start and Stop go to it. */
  useProviderJob(job: HostProviderJobSource): void {
    this.unsubscribeProviderJob?.()
    this.providerJob = job
    this.unsubscribeProviderJob = job.subscribe(() => this.emit())
    this.emit()
  }
  /** Gives the Threads page the host updates: their state joins every published state, and the panel's presses go to them. */
  useUpdates(updates: HostUpdateSource): void {
    this.unsubscribeUpdates?.()
    this.updates = updates
    this.unsubscribeUpdates = updates.subscribe(() => this.emit())
    this.emit()
  }
  /** Gives Settings > Hosts & phones the start at boot changes: their state joins every published state, and its presses go to them. */
  useBoot(boot: HostBootSource): void {
    this.unsubscribeBoot?.()
    this.boot = boot
    this.unsubscribeBoot = boot.subscribe(() => this.emit())
    this.emit()
  }
  /** Gives Settings > Hosts & phones each host's phone access: its state joins every published state, and the dialog's presses go to it. */
  usePhones(phones: HostPhonesSource): void {
    this.unsubscribePhones?.()
    this.phones = phones
    this.unsubscribePhones = phones.subscribe(() => this.emit())
    this.emit()
  }
  /** Saved hosts connected now, each with the connection it is on and the way its phone access is reached (ADR-0050, ADR-0053). */
  phonesLinks(): HostPhonesLink[] {
    return this.saved.flatMap(host => {
      const active = this.live.get(host.id), status = this.status.get(host.id)
      // A press queued behind another runs only while this link's connect is still the host's: after a Disconnect or a drop
      // it would otherwise open a sign-in nobody asked for.
      const current = (): boolean => this.live.get(host.id) === active
      return active && status?.phase === 'connected' && status.hostId ? [{ id: host.id, name: host.name, hostId: status.hostId, generation: active.generation,
        press: request => current() ? this.press(host, request) : Promise.reject(new Error(t`${{ host: host.name }} is not connected. Nothing was changed.`)),
        pressIfOpen: request => this.pressIfOpen(host, request) }] : []
    })
  }
  /** Whether a saved host ID is still saved. */
  hasSaved(id: string): boolean {
    return this.saved.some(host => host.id === id)
  }
  /** Whether a saved host's connection dropped and its threads are held on screen while Sotto reconnects. */
  holdingReconnect(id: string): boolean {
    return this.held.has(id)
  }
  /**
   * Waits briefly for a held reconnecting host to finish reconnecting before an update press acts on it,
   * returning at once when the host is already connected or genuinely disconnected.
   */
  async waitWhileReconnecting(id: string): Promise<void> {
    if (!this.held.has(id) || this.status.get(id)?.phase === 'connected') return
    const waitMs = this.options.transientReconnectWaitMs ?? TRANSIENT_RECONNECT_WAIT_MS
    if (waitMs <= 0) return
    await this.until(() => {
      if (this.closed || !this.saved.some(host => host.id === id)) return false
      if (this.status.get(id)?.phase === 'connected' && this.live.has(id)) return true
      return this.held.has(id) ? undefined : false
    }, waitMs)
  }
  /** Saved hosts an update can reach now, with the Sotto version each said it runs (ADR-0040). */
  updateCandidates(): HostUpdateCandidate[] {
    return this.saved.flatMap(host => {
      const status = this.status.get(host.id)
      if (!status?.version || !status.hostId || !this.live.has(host.id) || !this.reachable(host.id)) return []
      const system = this.systems.get(host.id) ?? this.tailnet.get(host.id).system
      return [{ id: host.id, name: host.name, hostId: status.hostId, version: status.version, owned: status.owned === true, installPath: host.installPath, dataDirectory: host.dataDirectory,
        ...(status.bootStart?.enabled ? { boot: true } : {}), ...(system ? { system } : {}) }]
    })
  }
  /**
   * One operation of a host update. On a host's tailnet connection whose hello lists `host-update`, the host runs it on
   * itself over the socket, which signs in nothing (ADR-0088); otherwise, and when the socket refused it or never sent it,
   * over the SSH connection the host is on or an admin connection, as `hostSelfUpdateRoute.ts` decides. Nothing falls back
   * after Cancel update.
   */
  async runUpdate(id: string, operation: SshHostUpdateOperation, options?: SshHostUpdateOptions): Promise<SshHostUpdateResult> {
    const host = this.saved.find(item => item.id === id)
    // A download starts a new update, so what an earlier one ran over SSH says nothing about it.
    if (operation.op === 'update-fetch') this.updatesOverSsh.delete(id)
    // A step after one of this update's that went over SSH can find the tailnet still reconnecting, between attempts too:
    // it goes over an admin connection. Any other step waits for the tailnet, since signing in now could ask Tailscale for
    // the approval this route exists to spare (ADR-0088).
    if (!host || !((this.live.has(id) && this.reachable(id)) || (this.updatesOverSsh.has(id) && this.reconnecting(id)))) throw new Error(host ? t`${{ host: host.name }} is not connected. Nothing was changed.` : t`This host is not connected. Nothing was changed.`)
    const socket = this.updateSocket(id, operation.op)
    if (socket && (operation.op === 'update-fetch' || operation.op === 'update-install')) {
      // The request carries a version, and for install the archive the host's own download named. Never a releases page.
      const action: 'fetch' | 'install' = operation.op === 'update-fetch' ? 'fetch' : 'install'
      const rustFlag = this.rustFlag(host)
      const request: HostUpdateRequest = operation.op === 'update-fetch'
        ? { action, version: operation.version }
        : { action, version: operation.version, file: operation.file, sha256: operation.sha256, ...rustFlag }
      let answer: HostUpdateAnswer | undefined, miss: HostUpdateMiss = 'closed'
      try { answer = await this.socketStep(id, () => socket.hostUpdate(request, { onStep: options?.onStep, signal: options?.signal })) }
      catch (error) { miss = missOf(error) }
      const aborted = options?.signal?.aborted === true
      if (answer) {
        const result = aborted ? undefined : socketStepResult(action, answer)
        if (!result) throw new SshFailure('cancelled')
        return result
      }
      const next = afterSocketMiss(action, miss, aborted)
      if (next === 'cancelled') throw new SshFailure('cancelled')
      // The install carries on on the host. `HostUpdates` words any such error as a lost connection, and Try again starts over.
      if (next !== 'ssh') throw new HostConnectionError(t`The connection to ${{ host: host.name }} closed during the update.`, 'disconnected')
    }
    this.updatesOverSsh.add(id)
    return this.press(host, connection => connection.updateHost(operation, options))
  }
  /** Whether a saved host's connection dropped and Sotto is connecting it again. */
  private reconnecting(id: string): boolean {
    const status = this.status.get(id)
    return status?.phase === 'connecting' && status.reconnecting === true
  }
  /** The socket a host update step goes over, when `updateCarrier` says the socket carries it. */
  private updateSocket(id: string, op: SshHostUpdateOperation['op']): SocketHostService | undefined {
    const active = this.live.get(id), socket = active?.socket
    const carrier = updateCarrier({ op, via: active?.via, connected: this.status.get(id)?.phase === 'connected' && active?.up === true,
      moving: active?.moving !== undefined || active?.from !== undefined, offers: socket?.offersHostUpdate() === true })
    return carrier === 'socket' ? socket : undefined
  }
  /**
   * Runs a host's socket update steps one after another, so a Try again after Cancel update waits for the cancelled
   * download's own answer, and the host is free when the next download is asked for.
   */
  private socketStep<T>(id: string, step: () => Promise<T>, deadline?: number): Promise<T> {
    if (deadline !== undefined && deadline <= this.now()) return Promise.reject(new HostUpdateMissed('timeout'))
    let timer: ReturnType<typeof setTimeout> | undefined, expired = false
    const next = (this.socketSteps.get(id) ?? Promise.resolve()).then(() => {
      clearTimeout(timer)
      if (deadline !== undefined && (expired || deadline <= this.now())) throw new HostUpdateMissed('timeout')
      return step()
    })
    const settled = next.then(() => undefined, () => undefined)
    this.socketSteps.set(id, settled)
    void settled.then(() => { if (this.socketSteps.get(id) === settled) this.socketSteps.delete(id) })
    if (deadline === undefined) return next
    // Only the queue wait is timed here. Once this step starts, its request owns the remaining answer deadline.
    // Expiring a queued read never ends the earlier update; its callback later skips sending anything.
    return new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => { expired = true; reject(new HostUpdateMissed('timeout')) }, Math.max(0, deadline - this.now()))
      next.then(resolve, reject)
    })
  }
  /**
   * An update's restart: the launch script starts `version` in place of the running host, or the old one again, and this
   * computer then connects again. The host stops on purpose, so its drop is not a lost connection, and its threads stay on
   * the Threads page, reading Reconnecting with their drafts kept, until the new connection takes their place. The promise
   * waits for the first connect. A restart sent over the host's socket (ADR-0088) answers with what the host's `outcome`
   * says once this computer is back, or undefined when that cannot say.
   */
  async restartForUpdate(id: string, version: string, options?: SshHostUpdateOptions): Promise<SshHostUpdateResult | HostUpdateRestartResult | undefined> {
    const host = this.saved.find(item => item.id === id)
    if (!host) throw new Error(t`This host is no longer saved. Nothing was changed.`)
    // An update whose earlier steps went over SSH restarts over an admin connection while the tailnet reconnects.
    this.requireOwnedConnection(host, this.updatesOverSsh.has(id) && this.reconnecting(id))
    // Over the host's socket when it carries the update (ADR-0088). A restart the socket refused, or never sent, stopped
    // nothing and goes as it always has; one that went is never sent again over SSH.
    const socket = this.updateSocket(id, 'update-restart')
    if (socket) {
      const sent = await this.restartOverSocket(host, socket, version)
      if (sent.went) return sent.result
    }
    let signedIn = false
    try { return await this.press(host, connection => { signedIn = true; return this.restartOver(host, connection, version, options) }) }
    catch (error) {
      // An admin connection that cannot open sends nothing, so the update says the restart never went.
      if (!signedIn) throw new SshFailure('not-connected', error instanceof Error ? error.message : undefined)
      throw error
    }
    finally { this.updatesOverSsh.delete(id) }
  }
  /**
   * A restart the host runs on itself, asked over its socket (ADR-0088, October 16 amendment). The host answers once the
   * restart has passed its checks, and stops a moment later, so this computer waits for the socket to drop before it
   * connects again; it then tries the tailnet alone for the restart's whole budget, since an SSH attempt would ask Tailscale
   * for the approval this route exists to spare, and asks the host how the restart went until it says how this one ended.
   * Any refusal stopped nothing: `went` is false, and the restart takes the path it always has. An error answer comes from
   * a host still running, so the same connection carries on.
   */
  private async restartOverSocket(host: SavedHost, socket: SocketHostService, version: string): Promise<{ readonly went: false } | { readonly went: true; readonly result: HostUpdateRestartResult | undefined }> {
    let sentAt = this.now(), went = false, acknowledged = false
    // What the host recorded of its last restart before this one, so a record left from an earlier Try again is not read as this one's.
    let before: HostUpdateAnswer | undefined
    type Sent = { readonly refused: true } | { readonly answer: HostUpdateRestartResult } | { readonly restarting: true }
    const sent = await this.restartOnPurpose<Sent>(host, async () => {
      before = await this.socketStep(host.id, () => socket.hostUpdate({ action: 'outcome' })).catch(() => undefined)
      sentAt = this.now()
      const deadline = sentAt + HOST_UPDATE_RESTART_BUDGET_MS
      const restarting = async (): Promise<Sent> => {
        went = true
        this.restartWindows.set(host.id, { since: sentAt, tailnetOnlyMs: HOST_UPDATE_RESTART_BUDGET_MS })
        await this.socketDown(socket, deadline)
        return { restarting: true }
      }
      let answer: HostUpdateAnswer
      const rustFlag = this.rustFlag(host)
      try { answer = await this.socketStep(host.id, () => socket.hostUpdate({ action: 'restart', version, ...rustFlag })) }
      catch (error) {
        const next = afterSocketMiss('restart', missOf(error), false)
        if (next === 'ssh') return { refused: true }
        if (next === 'ask' && socket.connected()) {
          // The host is still there to ask: a restart under way stops it in a moment, and anything else means none went.
          const now = await this.socketStep(host.id, () => socket.hostUpdate({ action: 'outcome' }, { timeoutMs: Math.max(0, deadline - this.now()) }), deadline).catch(() => undefined)
          if (now?.type === 'update-outcome' && now.restart.state !== 'restarting') return { answer: { type: 'error', reason: 'restart-not-sent' } }
        }
        // The restart may have gone ahead: the host says how it went once this computer is back.
        return restarting()
      }
      if (answer.type === 'error') return { answer }
      if (answer.type !== 'update-restarting') return { answer: { type: 'error', reason: 'restart-not-sent' } }
      acknowledged = true
      return restarting()
    // The restart's own deadline bounds its first reconnect, even once the socket took its whole budget to drop.
    }, result => !('restarting' in result), () => went ? { since: sentAt, tailnetOnlyMs: HOST_UPDATE_RESTART_BUDGET_MS } : { since: this.now() }, { restartingForUpdate: true })
    if ('refused' in sent) return { went: false }
    if ('answer' in sent) return { went: true, result: sent.answer }
    // An acknowledged restart went even on an older host with no attempt IDs; an identical rollback can be fresh.
    const earlier = acknowledged ? undefined : before
    try { return { went: true, result: restartFromOutcome(await this.outcomeAfterRestart(host, socket, sentAt + HOST_UPDATE_RESTART_BUDGET_MS, earlier), version, earlier) } }
    finally { this.restartWindows.delete(host.id) }
  }
  /** Resolves once `socket` has dropped, or at `deadline` when it has not. */
  private socketDown(socket: SocketHostService, deadline: number): Promise<void> {
    return this.untilTime(socket.whenDisconnected(), deadline)
  }
  /** Resolves once `waited` settles, or at `deadline` when it has not; `waited` carries on either way. */
  private async untilTime(waited: Promise<unknown>, deadline: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([waited.then(() => undefined, () => undefined), new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - this.now())); timer.unref?.() })])
    clearTimeout(timer)
  }
  /**
   * What the host says of the last restart over its socket, once this computer has connected to it again by `deadline`:
   * asked again until it says how this restart ended (`restartSettled`, with `earlier` the record from before it was sent).
   * Undefined when no connection came back in time, or the host did not answer.
   */
  private async outcomeAfterRestart(host: SavedHost, before: SocketHostService, deadline: number, earlier?: HostUpdateAnswer): Promise<HostUpdateAnswer | undefined> {
    const left = (): number => Math.max(0, deadline - this.now())
    // Asked at most as often as fits in the time left, whatever the clock says.
    let outcome: HostUpdateAnswer | undefined
    for (let tries = Math.ceil(left() / 500) + 1; tries > 0 && left() > 0; tries--) {
      const back = await this.until(() => {
        if (this.closed || !this.saved.includes(host) || host.enabled === false) return false
        const status = this.status.get(host.id), socket = this.live.get(host.id)?.socket
        if (status?.phase === 'error') return false
        return status?.phase === 'connected' && socket !== undefined && socket !== before ? true : undefined
      }, left())
      if (!back || left() === 0) return undefined
      const socket = this.live.get(host.id)?.socket
      if (this.closed) return undefined
      outcome = undefined
      try { if (socket && this.status.get(host.id)?.phase === 'connected') outcome = await this.socketStep(host.id,
        () => socket.hostUpdate({ action: 'outcome' }, { timeoutMs: left() }), deadline) }
      catch (error) {
        // A quick reconnect can reach the old host before it stops. Its outcome read drops too; wait for the next host.
        if (!['closed', 'timeout'].includes(missOf(error))) return undefined
        outcome = undefined
      }
      if (left() === 0 || (outcome !== undefined && restartSettled(outcome, earlier))) return outcome
      await new Promise(resolve => setTimeout(resolve, Math.min(500, left())).unref?.())
    }
    return outcome
  }
  /**
   * Resolves with what `check` says once it says anything other than undefined, looking again on every change to the hosts,
   * or false once `waitMs` has passed.
   */
  private until(check: () => boolean | undefined, waitMs: number): Promise<boolean> {
    return new Promise(resolve => {
      const done = (answer: boolean): void => { this.listeners.delete(look); clearTimeout(timer); resolve(answer) }
      const look = (): void => { const answer = check(); if (answer !== undefined) done(answer) }
      const timer = setTimeout(() => done(false), waitMs)
      timer.unref?.()
      this.listeners.add(look)
      look()
    })
  }
  private restartOver(host: SavedHost, connection: PressConnection, version: string, options?: SshHostUpdateOptions): Promise<SshHostUpdateResult> {
    return this.restartOnPurpose(host, () => connection.updateHost({ op: 'update-restart', version }, options),
      result => result.type === 'error' && UNTOUCHED_RESTARTS.has(result.reason), undefined, { restartingForUpdate: true })
  }
  /** Whether a saved host is still saved and switched on, so a start at boot change waiting for it carries on. */
  bootKeeps(id: string): boolean {
    return this.saved.some(host => host.id === id && host.enabled !== false)
  }
  /**
   * A saved host connected now whose launch said how start at boot stands on it, which is what a change to it needs. None
   * while Stop host, Forget or a restart is closing its connection on purpose, so a change waiting for its threads does
   * not start over a connection that is going away.
   */
  bootCandidate(id: string): HostBootCandidate | undefined {
    const host = this.saved.find(item => item.id === id), status = this.status.get(id), active = this.live.get(id)
    if (!host || !status?.hostId || !status.bootStart || status.phase !== 'connected' || !active || active.closing) return undefined
    return { id, name: host.name, hostId: status.hostId, owned: status.owned === true, bootStart: status.bootStart, installPath: host.installPath }
  }
  /**
   * Start at boot for a saved host (ADR-0054): installs its unit, or removes it, over the SSH connection the host is on or
   * an admin connection. Removing starts the host again only when the saved host is switched on, so a host that is
   * switched off stays stopped. Either may stop the host this computer is connected to on purpose, so its drop is not a
   * lost connection: its threads stay on the Threads page reading Reconnecting, and this computer connects again, as after
   * an update's restart. A failure the host reports comes back as its `error` result.
   */
  async setBootStart(id: string, action: 'install' | 'remove'): Promise<SshBootResult> {
    const host = this.saved.find(item => item.id === id)
    if (!host) throw new Error(t`This host is no longer saved. Nothing was changed.`)
    const busy = this.updates?.busy(id)
    if (busy) throw new Error(busy)
    if (!this.live.has(id) || this.status.get(id)?.phase !== 'connected') throw new Error(t`Connect to ${{ host: host.name }} before changing whether its host starts at boot. Nothing was changed.`)
    return this.press(host, connection => this.restartOnPurpose(host, async () => {
      const result = await connection.boot(action === 'install' ? { op: 'boot-install' } : { op: 'boot-remove', restart: host.enabled !== false })
      if (result.type !== 'error') { this.update(id, { bootStart: result.bootStart }); await this.rememberBootStart(host, result.bootStart) }
      return result
    }, result => result.type === 'error' ? UNTOUCHED_BOOT_CHANGES.has(result.reason) : result.type === 'boot-status' || !result.stopped))
  }
  /**
   * Runs an operation that may stop the host this computer is connected to on purpose: an update's restart, or a change to
   * start at boot. Its drop is not a lost connection, so the host's threads stay on the Threads page reading Reconnecting
   * until a new connection takes their place, and the promise waits for the first connect. When nothing was stopped,
   * because the operation was never sent or `untouched` says the host answered before stopping anything, the same
   * connection carries on and the threads read as they did.
   */
  private async restartOnPurpose<T>(host: SavedHost, operation: () => Promise<T>, untouched: (result: T) => boolean,
    reconnect: () => Pick<Retry, 'since' | 'tailnetOnlyMs' | 'edited'> = () => ({ since: this.now() }),
    options?: { readonly restartingForUpdate?: boolean }): Promise<T> {
    const id = host.id
    // A move to the tailnet under way ends first, here or back on SSH, so the restart holds the threads of the connect that
    // has them on the page and its drop is the one restart it expects. The press itself stays on the SSH connection it began on.
    let active = this.live.get(id)
    while (active?.moving) { await active.moving.catch(() => false); active = this.live.get(id) }
    // Between reconnect attempts there is no connection to hold: the retries already under way connect to what it leaves.
    if (!active && this.reconnecting(id)) {
      const held = this.held.get(id)
      const markedForUpdate = held !== undefined && options?.restartingForUpdate === true
      if (markedForUpdate) this.options.router.setReconnecting(held, true, { restartingForUpdate: true })
      let result: { readonly value: T } | undefined
      try { result = { value: await operation() }; return result.value }
      finally {
        const went = result !== undefined && !untouched(result.value)
        if (markedForUpdate && !went && this.held.get(id) === held) {
          this.options.router.setReconnecting(held, true)
        }
      }
    }
    if (!active) throw new SshFailure('not-connected', t`${{ host: host.name }} is not connected. Nothing was changed.`)
    active.closing = true
    this.clearRetry(id)
    const registered = active.registeredHostId ?? this.held.get(id)
    this.hold(id, active, options?.restartingForUpdate === true)
    let result: { readonly value: T } | undefined, unsent = false
    try { result = { value: await operation() }; return result.value }
    catch (error) { unsent = error instanceof SshFailure && (error.code === 'request-busy' || error.code === 'not-connected'); throw error }
    finally {
      const didNotRestart = unsent || (result !== undefined && untouched(result.value))
      if (didNotRestart && this.live.get(id) === active && this.status.get(id)?.phase === 'connected' && active.up !== false) {
        active.closing = false
        if (registered) { this.held.delete(id); active.registeredHostId = registered; this.options.router.setReconnecting(registered, false) }
      } else if (!this.closed && this.saved.includes(host) && host.enabled !== false) {
        // The socket dropped while an unsent or untouched restart ran, so clear the update-restart flag before retrying.
        if (didNotRestart && registered && this.held.get(id) === registered) {
          this.options.router.setReconnecting(registered, true)
        }
        // A reconnect, with the backoff behind it: the row reads Reconnecting…, as it does after a drop. Its first minute tries
        // the tailnet alone, as after a drop (ADR-0053, step 6); after a restart sent over the tailnet, its whole budget does.
        const window = reconnect()
        this.retries.set(id, { timer: undefined, attempt: 0, active: undefined, ...window })
        const opening = this.open(host).catch(() => undefined)
        // A restart with a budget waits for its first connect no longer than the budget; the connect itself carries on.
        await (window.tailnetOnlyMs === undefined || window.since === undefined ? opening : this.untilTime(opening, window.since + window.tailnetOnlyMs))
      } else this.releaseHeld(id)
    }
  }
  /**
   * Keeps a host's threads on the Threads page, reading Reconnecting with their drafts kept, while its connection is
   * replaced: after a drop, or through an update's restart. The next connection to the same host takes their place.
   */
  private hold(id: string, active: LiveHost, restartingForUpdate = false): void {
    const registered = active.registeredHostId ?? this.held.get(id)
    if (!registered) return
    delete active.registeredHostId
    this.held.set(id, registered)
    this.options.router.setReconnecting(registered, true, restartingForUpdate ? { restartingForUpdate: true } : undefined)
  }
  /** Takes a held host's threads off the Threads page, once no connection will take its place. */
  private releaseHeld(id: string): void {
    const held = this.held.get(id)
    if (!held) return
    this.held.delete(id)
    this.options.router.remove(held)
  }
  /** A saved host as a shell over SSH needs it, found by the host's own ID (ADR-0183). */
  /**
   * A paired host's address as this computer reaches it, for one of its pages opened in the system browser (ADR-0198,
   * decision 7): its tailnet name where this computer learned one, else the name SSH reaches it at.
   */
  browserAddress(hostId: string): string | undefined {
    const host = this.saved.find(item => item.hostId === hostId)
    if (!host) return undefined
    const learned = this.tailnet.get(host.id).address
    if (learned) { try { return new URL(learned).hostname } catch { /* Not an address; SSH's name below. */ } }
    // The name the user's SSH configuration resolves the target to (`ssh -G`), since an alias means nothing to a browser.
    const live = this.live.get(host.id)
    return live?.ssh?.route.hostname ?? live?.from?.ssh?.route.hostname ?? targetHost(host.target)
  }
  terminalHost(hostId: string): SshTerminalHost | undefined {
    const host = this.saved.find(item => item.hostId === hostId)
    return host && { target: host.target, identityFile: host.identityFile, sshPort: host.sshPort }
  }
  /** Every saved host with a known host ID as a shell over SSH needs it, read without building full `HostsState`. */
  terminalHosts(): readonly (readonly [string, SshTerminalHost])[] {
    const pairs: (readonly [string, SshTerminalHost])[] = []
    for (const host of this.saved) {
      if (!host.hostId) continue
      pairs.push([host.hostId, { target: host.target, identityFile: host.identityFile, sshPort: host.sshPort }])
    }
    return pairs
  }
  /** A saved host as a provider job needs it. */
  jobHost(id: string): ProviderJobHost | undefined {
    const host = this.saved.find(item => item.id === id)
    return host ? { name: host.name, target: host.target, ...(host.sshPort ? { sshPort: host.sshPort } : {}), connected: this.status.get(id)?.phase === 'connected' } : undefined
  }
  /** One of a connected saved host's providers, as that host last published it (ADR-0037). */
  providerStatus(id: string, provider: ProviderId): AgentProviderStatus | undefined {
    const hostId = this.status.get(id)?.phase === 'connected' ? this.status.get(id)?.hostId : undefined
    if (!hostId) return undefined
    return this.options.router.view().host.clientHosts?.find(item => item.hostId === hostId)?.providers?.find(item => item.id === provider)
  }
  /** Check again for a provider job: the host's refresh for one provider, and the status the host answered with. */
  async refreshProvider(id: string, provider: ProviderId): Promise<{ status?: AgentProviderStatus; error?: string }> {
    const { host, socket } = this.connectedSocket(id)
    const state = await socket.command({ type: 'refresh', provider })
    const status = state.host.providers?.find(item => item.id === provider)
    return { ...(status ? { status } : {}), ...(state.error ? { error: nameHostInRefusal(state.error, host.name) } : {}) }
  }
  /** Where a check or an add stands: Add host's attempt, or the saved host it became. */
  attempt(id: string): HostStatus | undefined {
    const status = this.status.get(id)
    if (!status) return undefined
    const host = this.attemptHost(id) ?? this.saved.find(item => item.id === id)
    return host ? { ...status, ...this.fields(host), ...this.tailnetFields(host) } : undefined
  }
  /** Add host's attempt or the setup's with this ID. */
  private attemptHost(id: string): SavedHost | undefined {
    return this.adding?.id === id ? this.adding : this.setupAttempt?.id === id ? this.setupAttempt : undefined
  }
  /** Whether this host is being added or checked, by Add host or the setup, and not saved yet. */
  private isAttempt(host: SavedHost): boolean { return this.adding === host || this.setupAttempt === host }
  /** The saved host a connection would duplicate, by target and port, as Add host refuses it. */
  savedAs(target: string, sshPort: number | undefined): string | undefined {
    return this.saved.find(item => item.target === target && (item.sshPort ?? 22) === (sshPort ?? 22))?.name
  }
  /** Drops Add host's or the setup's attempt when it is this one, as Cancel and Change do: nothing of it is kept. */
  cancelAttempt(id: string): Promise<void> { return this.cancelAdd(id) }
  /** The host setup's add (ADR-0035): Add host's add, in the setup's own slot. */
  async setupAdd(input: Connection): Promise<void> { await this.add(input, 'setup') }
  /**
   * Forgets a saved host the way its row's Forget does, for a setup stopped just as its add saved the host.
   * False when the host is not saved, so there was nothing to forget.
   */
  async forgetSaved(id: string): Promise<boolean> {
    if (!this.saved.some(item => item.id === id)) return false
    await this.command({ type: 'forget', id })
    return true
  }
  subscribe(listener: (state: HostsState) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  /** What a row shows of a saved host: its connection, with `enabled` read as on when an older file left it out. */
  private fields(host: SavedHost): Omit<HostStatus, 'phase'> {
    const { enabled, ...fields } = hostFieldsSchema.parse(host)
    return { ...fields, enabled: enabled !== false, ...(this.options.rustHostChoice === true ? { runtime: host.runtime ?? 'node' } : {}) }
  }
  /** What a row and Edit connection show of how a saved host is reached (ADR-0053): the owner's choice, and the tailnet address last learned. */
  private tailnetFields(host: SavedHost): Pick<HostStatus, 'prefer' | 'tailnetAddress' | 'tailnetSeen'> {
    if (!this.saved.includes(host)) return {}
    const entry = this.tailnet.get(host.id)
    return { prefer: entry.prefer, tailnetAddress: entry.address, tailnetSeen: entry.addressSeen }
  }
  private emit(): void {
    this.options.router.setUsageSavedHosts(this.saved.map(host => host.hostId ?? host.id))
    this.emitGeneration += 1
    if (this.emitting) {
      this.emitAgain = true
      return
    }
    this.emitting = true
    try {
      do {
        this.emitAgain = false
        const state = this.get()
        for (const listener of [...this.listeners]) {
          if (!this.listeners.has(listener)) continue
          listener(state)
          if (this.emitAgain) break
        }
      } while (this.emitAgain)
    } finally {
      this.emitting = false
      this.emitAgain = false
    }
  }
  private update(id: string, patch: Partial<HostStatus>): void { const current = this.status.get(id); if (current) { this.status.set(id, { ...current, ...patch }); this.emit() } }
  private save(): Promise<void> {
    const value = structuredClone(this.saved)
    const pending = this.writing.then(() => this.store.write(value))
    this.writing = pending.catch(() => undefined)
    return pending
  }
  async command(command: HostsCommand): Promise<HostsState> {
    if (command.type === 'select') { this.options.router.select(command.hostId); this.emit(); return this.get() }
    if (command.type === 'restart') { this.options.restart(); return this.get() }
    if (command.type === 'add') return this.add(command.host)
    if (command.type === 'cancel-add') { await this.cancelAdd(command.id); return this.get() }
    if (command.type === 'open-approval') { await this.openApproval(command.id); return this.get() }
    if (command.type === 'dismiss-forgotten') {
      const left = this.forgotten.filter(item => item.id !== command.id)
      if (left.length !== this.forgotten.length) { this.forgotten = left; this.emit() }
      return this.get()
    }
    if (command.type === 'stop-admin-sign-in') { await this.admins.stopSigningIn(command.id); return this.get() }
    if (command.type === 'start-setup' || command.type === 'stop-setup' || command.type === 'dismiss-setup') {
      if (!this.setup) throw new Error(t`An agent cannot set up a host from this window. Nothing was started.`)
      await this.setup.command(command)
      return this.get()
    }
    if (command.type === 'start-provider-job' || command.type === 'stop-provider-job') {
      if (!this.providerJob) throw new Error(t`An agent cannot work on a host's providers from this window. Nothing was started.`)
      await this.providerJob.command(command)
      return this.get()
    }
    if (command.type === 'host-phones' || command.type === 'watch-host-phones') {
      if (!this.phones) throw new Error(t`Phone access on hosts cannot be changed from this window. Nothing was changed.`)
      if (!this.saved.some(host => host.id === command.id)) throw new Error(t`This host is no longer saved. Add it again in Settings > Hosts & phones.`)
      if (command.type === 'watch-host-phones') this.phones.watch(command.id, command.watching)
      else await this.phones.command(command.id, command.command)
      return this.get()
    }
    if (command.type === 'host-boot') {
      if (!this.boot) throw new Error(t`Start at boot cannot be changed from this window. Nothing was changed.`)
      if (!this.saved.some(host => host.id === command.id)) throw new Error(t`This host is no longer saved. Add it again in Settings > Hosts & phones.`)
      if (command.action === 'install' || command.action === 'remove') { const busy = this.updates?.busy(command.id); if (busy) throw new Error(busy) }
      await this.boot.command(command.id, command.action)
      return this.get()
    }
    if (command.type === 'host-update') {
      if (!this.updates) throw new Error(t`Hosts cannot be updated from this window. Nothing was changed.`)
      if (!this.saved.some(host => host.id === command.id)) throw new Error(t`This host is no longer saved. Add it again in Settings > Hosts & phones.`)
      // An update waits for a start at boot change, as the launch script's update lock would make it.
      const busy = command.action === 'update' ? this.boot?.busy(command.id) : undefined
      if (busy) throw new Error(busy)
      await this.updates.command(command.id, command.action)
      return this.get()
    }
    if (this.attemptHost('id' in command ? command.id : command.host.id)) {
      // Add host's own questions, and the setup's, are answered where the attempt shows, and Cancel ends it.
      if (command.type === 'ssh-answer') { this.answerPrompt(command.id, command.promptId, command.answer); return this.get() }
      if (command.type === 'disconnect') { await this.cancelAdd(command.id); return this.get() }
    }
    if (CONNECTION_COMMANDS.has(command.type)) {
      const id = 'id' in command ? command.id : command.host.id
      const busy = this.updates?.busy(id) ?? this.boot?.busy(id)
      if (busy) throw new Error(busy)
    }
    if (command.type === 'save') return this.edit(command.host, command.prefer)
    const host = this.saved.find(item => item.id === command.id)
    if (!host) throw new Error(t`This host is no longer saved. Add it again in Settings > Hosts & phones.`)
    if (command.type === 'ssh-answer') {
      this.answerPrompt(host.id, command.promptId, command.answer)
      return this.get()
    }
    if (command.type === 'rename') {
      host.name = command.name
      const registered = this.live.get(host.id)?.registeredHostId
      if (registered) this.options.router.rename(registered, host.name)
      this.update(host.id, { name: host.name })
      await this.save(); return this.get()
    }
    // Switched off keeps the row, its pairing and a host Sotto started running; it only stops this computer
    // connecting, now and at launch. Switched on connects now and at every launch, retrying like a drop.
    if (command.type === 'set-enabled') {
      if (command.enabled) delete host.enabled; else host.enabled = false
      await this.save()
      if (!command.enabled) { this.clearRetry(host.id); await this.disconnect(host.id); this.update(host.id, { enabled: false }); return this.get() }
      this.update(host.id, { enabled: true })
      // Switching on again is also how a host that needs attention is tried again once its cause is fixed.
      if (!this.live.has(host.id) || this.status.get(host.id)?.phase === 'error') this.keepConnected(host)
      return this.get()
    }
    // Disconnect only closes this computer's connection. A host Sotto started keeps running, the same as
    // when Sotto quits, until Stop host or Forget stops it, because another paired client may still be using it.
    if (command.type === 'disconnect') { this.clearRetry(host.id); await this.disconnect(host.id); return this.get() }
    if (command.type === 'stop-host') {
      this.clearRetry(host.id)
      this.requireOwnedConnection(host)
      const active = this.live.get(host.id)
      if (active) active.closing = true
      const stopped = await this.press(host, connection => this.stopOwnedHost(connection)).catch(() => false)
      await this.disconnect(host.id)
      if (!stopped) throw new Error(this.notStopped(host))
      // A stopped host is switched off, so the next launch does not start it again; switching it on does.
      host.enabled = false
      this.update(host.id, { enabled: false })
      await this.save()
      return this.get()
    }
    if (command.type === 'forget') return this.forget(host)
    if (command.type === 'set-connection') { await this.setConnection(host, command.prefer); return this.get() }
    if (command.type === 'set-runtime') { await this.setRuntime(host, command.runtime); return this.get() }
    if (this.closed) return this.get()
    // Connect pressed while a retry waits is the user's attempt, not Sotto's.
    const pending = this.retries.get(host.id)
    if (pending) pending.pressed = true
    await this.open(host)
    return this.get()
  }
  /**
   * Forget (ADR-0053): revoke this computer's pairing on the host, stop a host Sotto started there, then remove the host
   * here. The revoke goes over the SSH connection the socket is on, or over an admin connection when it is on none, and
   * comes first, since it goes through the running host's administrative route and so cannot follow a stop. A host the
   * admin connection cannot reach or finds stopped, or one that refuses the revoke, is still removed here, and a
   * Forget notice names the command that revokes this computer on the host by hand. A host that refused is left
   * running, so that command can run there now. Only a stop that may have failed keeps the host saved, and so does a
   * sign-in the user stopped, which changes nothing.
   */
  private async forget(host: SavedHost): Promise<HostsState> {
    this.clearRetry(host.id)
    const active = this.live.get(host.id)
    // The revoke drops this computer's socket, and the stop closes the host under it: neither may reconnect or pair again.
    if (active) active.closing = true
    // A connect still under way, or one already lost, ends first: the revoke goes over a connection of its own. A connect
    // past its SSH sign-in but still pairing or opening its socket is under way too, and would close that SSH under the press.
    // Read before the disconnect below, which clears what the row knew of start at boot.
    const unit = this.status.get(host.id)?.bootStart?.installed === true
    if (!(this.reachable(host.id) && this.onSsh(host.id))) await this.disconnect(host.id)
    let cause: HostForgottenCause | undefined, stopFailed = false
    // Whether the host's boot unit stays behind, so its host still starts at boot there: Forget says so, with the command.
    let unitLeft = false
    try {
      // A host that is not running has its boot unit taken away by the admin connection's own launch, which then fails
      // with `host-not-running`: there is nothing to revoke on, but the forgotten host must not start at the next boot.
      await this.press(host, async connection => {
        // Any answer is a revoke: `revoked: false` says the host no longer knew this computer. Only the launch script's own
        // failure is the host refusing, which leaves it running; a request that never got an answer is the host not reached,
        // and a host Sotto started is still stopped, or kept here if that fails too.
        const failure = host.clientId ? await connection.revokeClient(host.clientId).then(() => undefined, (error: unknown) => error ?? new Error(t`The revoke failed.`)) : undefined
        const installed = unit || connection.bootStart?.installed === true
        // A host that refused is left running as it was, its unit with it.
        if (failure instanceof SshFailure && failure.code === 'revoke-failed') { cause = 'refused'; unitLeft = installed; return }
        if (failure) cause = 'unreachable'
        // Then its boot unit, so a forgotten host does not come back at the next boot (ADR-0054). Removing it starts nothing
        // and stops a host the unit runs. One that could not be removed stays on the host, and Forget says so.
        if (installed) unitLeft = (await connection.boot({ op: 'boot-remove', restart: false }).catch(() => undefined))?.type !== 'boot-removed'
        if (connection.owned) stopFailed = !(await this.stopOwnedHost(connection))
      }, { removeBoot: true })
    } catch (error) {
      // Forget's admin connection goes with its stopped sign-in: it signs in to take a stopped host's boot unit away, and
      // the next press, which wants no such thing, opens one of its own.
      if (error instanceof SignInStopped) { await this.admins.close(host.id); return this.keepAfterForget(host, active) }
      cause = error instanceof SshFailure && error.code === 'host-not-running' ? 'not-running' : 'unreachable'
      // A stopped host's unit goes with the admin connection's own launch, which says when it could not take it away; one
      // SSH could not reach keeps the unit this computer knew of. One it did not know of, it cannot speak for.
      if (cause === 'not-running' ? error instanceof SshFailure && error.bootLeft === true : unit) unitLeft = true
    }
    if (stopFailed) { await this.disconnect(host.id); throw new Error(this.notStopped(host)) }
    await this.disconnect(host.id)
    await this.options.credentials.set(`remote-host:${host.id}`, '')
    this.saved = this.saved.filter(item => item.id !== host.id)
    await this.save()
    if (host.hostId) await this.retainedDrafts.forgetHost(host.hostId)
    await this.forgetTailnet(host.id)
    this.status.delete(host.id); this.failures.delete(host.id)
    const revoke = cause && host.clientId ? { cause, command: revokeByHandCommand({ installPath: host.installPath, dataDirectory: host.dataDirectory, clientId: host.clientId, node: this.nodePaths.get(host.id) }) } : undefined
    if (revoke || unitLeft) {
      this.forgotten = [...this.forgotten.filter(item => item.id !== host.id), { id: host.id, name: host.name, ...(revoke ? { revoke } : {}), ...(unitLeft ? { bootCommand: bootRemovalCommand(host.installPath) } : {}) }]
    }
    this.nodePaths.delete(host.id); this.systems.delete(host.id)
    const beforeEmit = this.emitGeneration
    this.updates?.forget?.(host.id)
    if (this.emitGeneration === beforeEmit) this.emit()
    return this.get()
  }
  /** The user stopped Forget's sign-in: nothing was sent, so the host stays saved and connects again if it is on. */
  private keepAfterForget(host: SavedHost, active: LiveHost | undefined): HostsState {
    if (active && this.live.get(host.id) === active) active.closing = false
    else if (host.enabled !== false && !this.closed && this.saved.includes(host)) this.keepConnected(host)
    return this.get()
  }
  /**
   * Add host: connect first, from inside the dialog, and save the host only when it answers and this computer
   * pairs. On any failure nothing is saved, no credential is kept, and the dialog says what happened. One
   * exception: a host that answers but runs another Sotto version is saved, so its row can say which side to
   * update and offer Stop host for a host Sotto started.
   */
  private async add(input: Connection, slot: 'dialog' | 'setup' = 'dialog'): Promise<HostsState> {
    if (this.closed) return this.get()
    this.refuseBusySlot(input, slot)
    if (this.saved.some(item => item.id === input.id)) throw new SaidError(msg`This host is already saved.`)
    validateConnection(input)
    const duplicate = this.saved.find(item => item.target === input.target && (item.sshPort ?? 22) === (input.sshPort ?? 22))
    if (duplicate) throw new SaidError(msg`${{ target: input.target }} is already saved as ${{ name: duplicate.name }}. Nothing was saved. Switch it on in the list instead.`)
    const previous = slot === 'dialog' ? this.adding : this.setupAttempt
    if (previous) await this.cancelAdd(previous.id)
    const host: SavedHost = { ...input }
    if (slot === 'dialog') this.adding = host; else this.setupAttempt = host
    this.status.set(host.id, { ...this.fields(host), phase: 'connecting' })
    this.emit()
    const pending = this.open(host)
    if (slot === 'dialog') this.pendingAdd = pending.catch(() => undefined); else this.pendingSetup = pending.catch(() => undefined)
    await pending
    return this.get()
  }
  /**
   * Add host and the setup each connect to one machine at a time, and never both to the same one, so two adds
   * cannot save it twice. Anything else runs side by side: neither cancels the other's attempt.
   */
  private refuseBusySlot(input: Connection, slot: 'dialog' | 'setup'): void {
    const own = slot === 'dialog' ? this.adding : this.setupAttempt, other = slot === 'dialog' ? this.setupAttempt : this.adding
    const connecting = (host: SavedHost | undefined): host is SavedHost => host !== undefined && this.status.get(host.id)?.phase === 'connecting'
    if (connecting(own)) throw new SaidError(msg`Sotto is still connecting to ${{ host: targetHost(own.target) }}. Wait for it, or cancel it first.`)
    if (connecting(other) && other.target === input.target && (other.sshPort ?? 22) === (input.sshPort ?? 22)) {
      throw new SaidError(slot === 'dialog'
        ? msg`An agent is connecting to ${{ host: targetHost(input.target) }} for its host setup right now. Nothing was saved. Wait for it, or stop the setup first.`
        : msg`Add host is connecting to ${{ host: targetHost(input.target) }} right now. Nothing was saved. Wait for it to finish, then try again.`)
    }
  }
  private async cancelAdd(id: string): Promise<void> {
    const host = this.attemptHost(id)
    if (!host) return
    if (this.adding === host) this.adding = undefined; else this.setupAttempt = undefined
    // Pairing already finished, so the host holds a record of this computer that nothing will use. Revoke it
    // while the connection is still open; `closing` keeps the drop the revoke causes from being read as a failure.
    const active = this.live.get(id)
    if (host.clientId && active && this.onSsh(id)) { active.closing = true; await this.press(host, connection => connection.revokeClient(host.clientId!)).catch(() => false) }
    await this.disconnect(id)
    this.status.delete(id); this.failures.delete(id)
    this.nodePaths.delete(id); this.systems.delete(id)
    await this.forgetCredential(id)
    await this.forgetTailnet(id)
    this.emit()
  }
  /** What this computer kept about reaching a host over its tailnet goes with the host. */
  private async forgetTailnet(id: string): Promise<void> {
    this.lastVia.delete(id); this.grantPending.delete(id); this.clearReturn(id)
    await this.tailnet.delete(id).catch(() => undefined)
  }
  /**
   * Opens the approval page Tailscale SSH gave for a connect it is holding, in the default browser. Main holds
   * the URL and opens only Tailscale's own page, only while the connect still waits for it.
   */
  private async openApproval(id: string): Promise<void> {
    const url = this.status.get(id)?.tailscale?.url
    if (!this.status.get(id)?.tailscale?.waiting || !url || !isTailscaleApprovalUrl(url)) throw new Error(t`Tailscale is no longer waiting for this approval. Nothing was opened.`)
    if (!this.options.openExternal) throw new Error(t`The approval page could not be opened from this window. Approve the connection in Tailscale on this computer.`)
    try { await this.options.openExternal(url) }
    catch { throw new Error(t`The approval page could not open in your browser. Nothing was changed. Try Open approval page again.`) }
  }
  /**
   * The host's own connect, disconnect or refresh for one of its providers, from its tile in Settings > Hosts & phones (ADR-0037).
   * It goes to that host and nowhere else: nothing about this computer's providers changes. A refusal comes back to the
   * tile, named for the host, rather than to the Threads page.
   */
  async providerAction(action: HostProviderAction): Promise<HostProviderActionResult> {
    const { host, socket } = this.connectedSocket(action.id)
    // One object per action: TypeScript checks a union of actions and providers only up to 25 pairs.
    const { provider } = action
    const state = await socket.command(action.action === 'connect' ? { type: 'connect', provider } : action.action === 'disconnect' ? { type: 'disconnect', provider } : { type: 'refresh', provider })
    return state.error ? { error: nameHostInRefusal(state.error, host.name) } : {}
  }
  /**
   * Update from a provider tile, or Update all (#480): the clients join that host's own update line, which runs them one
   * at a time and answers at once. How each goes comes back in the host's shell. A host that does not list
   * `client-updates` shows no update on its tiles; if one is asked for anyway, nothing is sent to it.
   */
  async updateClients(request: HostClientUpdateRequest): Promise<HostProviderActionResult> {
    if (this.holdingReconnect(request.id)) await this.waitWhileReconnecting(request.id)
    const { host, socket } = this.connectedSocket(request.id)
    if (!socket.offersClientUpdates()) throw new Error(t`The host on ${{ host: host.name }} cannot update its clients from here. Nothing was changed. Put this computer's version of the host on ${{ host: host.name }}, stop the host and connect again.`)
    const state = await socket.command({ type: request.action === 'cancel' ? 'cancel-client-updates' : 'queue-client-updates', providers: request.providers })
    return state.error ? { error: nameHostInRefusal(state.error, host.name) } : {}
  }
  /**
   * A provider's sign-in on a connected host (ADR-0037), for Settings > Hosts & phones. The host runs the client and holds what it
   * printed; the window gets the code to show and never the page's address. Open sign-in page asks the host for the page
   * again, checks it is one of that provider's own, and opens it in the default browser, keeping nothing here.
   */
  async signIn(request: HostSignInRequest): Promise<ProviderSignInView | null> {
    const { host, socket } = this.connectedSocket(request.id)
    if (!socket.offersSignIn()) throw new Error(t`The host on ${{ host: host.name }} cannot sign in its providers from here. Nothing was changed. Put this computer's version of the host on ${{ host: host.name }}, stop the host and connect again.`)
    let view: HostSignIn | null
    if (request.type === 'hermes-sign-out') { await socket.signIn({ op: 'hermes-sign-out' }); return null }
    if (request.type === 'start') view = await socket.signIn({ op: 'sign-in-start', provider: request.provider })
    else if (request.type === 'read') view = await socket.signIn({ op: 'sign-in-read', signInId: request.signInId })
    else if (request.type === 'code') view = await socket.signIn({ op: 'sign-in-code', signInId: request.signInId, code: request.code })
    else if (request.type === 'cancel') { await socket.signIn({ op: 'sign-in-cancel', signInId: request.signInId }); return null }
    else {
      view = await socket.signIn({ op: 'sign-in-read', signInId: request.signInId })
      if (!view || view.stage !== 'waiting' || !view.url || !isProviderSignInPage(view.provider, view.url)) throw new Error(t`This sign-in is no longer waiting for you. Nothing was opened. Start it again.`)
      if (!this.options.openExternal) throw new Error(t`The sign-in page could not be opened from this window. Nothing was changed.`)
      try { await this.options.openExternal(view.url) }
      catch { throw new Error(t`The sign-in page could not open in your browser. Nothing was changed. Try Open sign-in page again.`) }
    }
    if (!view) return null
    const shown: HostSignIn = { ...view }
    delete shown.url
    return shown
  }
  /**
   * The host's own OpenCode signed in to a model source from its tile's Add a model source dialog (#1107, ADR-0037). Each
   * call goes to that host alone and is answered as the desktop's own dialog is answered, a refusal in words included, so
   * the dialog reads one shape for both. A key goes to the host once and comes back in nothing. Open the page asks the host
   * for the page's address, checks it is https, and opens it in this computer's browser; the window never holds it unless
   * the browser did not open, as on this computer. A browser sign-in that finishes by sending the browser back to OpenCode
   * on the host's own machine cannot finish from here, so it is cancelled on the host as soon as it starts and refused.
   */
  async opencodeSignIn(request: HostOpenCodeSignInRequest): Promise<unknown> {
    const refused = (message: string, reason?: SignInRefusalReason) => ({ status: 'refused' as const, ...(reason ? { reason } : {}), message })
    let target: { host: SavedHost; socket: SocketHostService }
    try { target = this.connectedSocket(request.id) } catch (error) { return refused(error instanceof Error ? error.message : t`This host is not connected. Nothing was changed.`) }
    const { host, socket } = target
    if (!socket.offersOpenCodeSignIn()) return refused(opencodeHostNeedsUpdateWords(host.name))
    const { call } = request
    try {
      if (call.action === 'reopen') {
        const page = await socket.opencodeSignIn({ action: 'page', request: call.request })
        if (page.status !== 'ok') return page
        if (!isOpenCodeSignInPage(page.address)) return refused(SIGN_IN_INTERFACE_WORDS.unsafePage())
        if (!this.options.openExternal) return { status: 'not-opened', message: SIGN_IN_INTERFACE_WORDS.pageNotOpened(), address: page.address }
        try { await this.options.openExternal(page.address); return { status: 'ok' } } catch {
          return { status: 'not-opened', message: SIGN_IN_INTERFACE_WORDS.pageNotOpened(), address: page.address }
        }
      }
      if (call.action === 'browser') {
        const started = await socket.opencodeSignIn(call)
        if (started.status !== 'waiting' || started.attempt.mode !== 'auto' || started.attempt.code !== undefined) return started
        await socket.opencodeSignIn({ action: 'cancel', request: { attemptId: started.attempt.id } }).catch(() => undefined)
        return refused(opencodeSignInComesBack(host.name), 'finishes-on-host')
      }
      if (call.action === 'wait') return this.afterLostWaits(host.id, call.request.attemptId, await socket.opencodeSignIn(call))
      return await socket.opencodeSignIn(call)
    } catch (error) {
      if (error instanceof HostConnectionError && error.code === 'version_mismatch') return refused(opencodeHostNeedsUpdateWords(host.name))
      return this.opencodeAnswerLost(socket, host, call)
    }
  }
  /**
   * The host sign-ins, as `<host>:<attempt>`, whose answer to a wait was lost (#1143). The next answer that says one waits
   * no longer cannot say how it ended, since that was in the answer that never came, so it is told as lost.
   */
  private readonly lostWaits = new Set<string>()
  private afterLostWaits(hostId: string, attemptId: string, answer: SignInWait): SignInWait | { status: 'refused'; reason: 'answer-lost'; message: string } {
    const key = `${hostId}:${attemptId}`
    if (answer.status === 'pending' || !this.lostWaits.delete(key) || answer.status !== 'refused') return answer
    const host = this.saved.find(item => item.id === hostId)?.name ?? t({ message: 'The host', comment: 'Stands in for a saved host’s name at the start of a sentence: “The host did not answer…”.' })
    return { status: 'refused', reason: 'answer-lost', message: HOST_ANSWER_LOST_WORDS.untold(host) }
  }
  /**
   * A host's answer to a sign-in call that never came back (#1107). The host may have acted on it all the same, so Sotto never
   * says nothing changed: for a key, an existing sign-in or a sign-out it reads the host's model sources again and answers
   * with what they show, as this computer's own sign-in does when OpenCode's answer is lost (#1104). A wait only reads a
   * browser sign-in, which still waits on the host, so the dialog waits on and asks again (#1143). A pasted code is followed
   * by a wait: a sign-in that still waits asks for the code again, and one that waits no longer cannot say how it ended. Any
   * other call names no source to check, so it is refused as `answer-lost` and the window reads the list again itself.
   * Reading the list, or a sign-in page's address, changes nothing, so those say only that the host did not answer.
   */
  private async opencodeAnswerLost(socket: SocketHostService, saved: SavedHost, call: HostOpenCodeSignInRequest['call']): Promise<unknown> {
    const host = saved.name
    const lost = (message: string) => ({ status: 'refused' as const, reason: 'answer-lost' as const, message })
    if (call.action === 'wait') {
      this.lostWaits.add(`${saved.id}:${call.request.attemptId}`)
      while (this.lostWaits.size > 32) this.lostWaits.delete(this.lostWaits.values().next().value!)
      return { status: 'pending' }
    }
    if (call.action === 'finish') {
      let now: SignInWait
      try { now = await socket.opencodeSignIn({ action: 'wait', request: { attemptId: call.request.attemptId } }) } catch { return lost(HOST_ANSWER_LOST_WORDS.untold(host)) }
      if (now.status === 'pending') return { status: 'refused', reason: 'code-refused', message: HOST_ANSWER_LOST_WORDS.code(host) }
      return now.status === 'refused' ? lost(HOST_ANSWER_LOST_WORDS.untold(host)) : now
    }
    if (call.action === 'sources') return { status: 'refused', message: HOST_ANSWER_LOST_WORDS.unread(host) }
    if (call.action === 'reopen') return { status: 'refused', message: HOST_ANSWER_LOST_WORDS.page(host) }
    if (call.action !== 'key' && call.action !== 'external' && call.action !== 'sign-out') return lost(HOST_ANSWER_LOST_WORDS.untold(host))
    let now: Awaited<ReturnType<typeof socket.opencodeSignIn<'sources'>>>
    try { now = await socket.opencodeSignIn({ action: 'sources' }) } catch { return lost(HOST_ANSWER_LOST_WORDS.unknown(host)) }
    if (now.status !== 'ok') return lost(HOST_ANSWER_LOST_WORDS.unknown(host))
    const source = now.sources.find(item => item.id === call.request.sourceId)
    const signingIn = call.action !== 'sign-out'
    const name = source?.name ?? call.request.sourceId
    if ((source?.signedIn !== undefined) === signingIn) return { status: 'ok', sources: now, warning: HOST_ANSWER_LOST_WORDS.took(host, name, signingIn) }
    return lost(HOST_ANSWER_LOST_WORDS.notTaken(host, name, signingIn))
  }
  /** The live connection to a saved host that is connected now, for what its tiles ask of it. */
  private connectedSocket(id: string): { host: SavedHost; socket: SocketHostService } {
    const host = this.saved.find(item => item.id === id)
    // While the socket moves to the tailnet, the one it is leaving still carries what the tiles ask until the move ends.
    const active = this.live.get(id)
    const socket = (active?.from ?? active)?.socket
    if (!host || !socket || this.status.get(id)?.phase !== 'connected') throw new Error(host ? t`${{ host: host.name }} is not connected. Nothing was changed. Switch it on, then try again.` : t`This host is not connected. Nothing was changed. Switch it on, then try again.`)
    return { host, socket }
  }
  /** Removes a credential a failed or cancelled add left behind; the desktop keeps nothing for a host it did not save. */
  private async forgetCredential(id: string): Promise<void> {
    if (this.options.credentials.has(`remote-host:${id}`)) await this.options.credentials.set(`remote-host:${id}`, '')
  }
  /** Moves the host Add host connected to into the saved list, switched on. */
  private async commitAdd(host: SavedHost): Promise<void> {
    if (!this.isAttempt(host)) return
    if (this.adding === host) this.adding = undefined; else this.setupAttempt = undefined
    delete host.enabled
    this.saved = [...this.saved, host]
    await this.save()
    if (host.hostId) this.retainedDrafts.allowHost(host.hostId, host.id)
    this.emit()
  }
  /**
   * Edit connection. The SSH settings are checked first, then a new choice of how Sotto connects is written (ADR-0053), so
   * a mistyped host changes nothing. A save that changes only the choice ends there. Otherwise the new connection takes
   * effect on a fresh connect, so a live one closes first, including a host of another version whose SSH session is kept
   * only for Stop host; a host that is on connects again.
   */
  private async edit(input: Connection, prefer?: HostConnectionPreference): Promise<HostsState> {
    const existing = this.saved.find(item => item.id === input.id)
    if (!existing) throw new Error(t`This host is no longer saved. Add it again in Settings > Hosts & phones.`)
    validateConnection(input)
    const choosing = prefer !== undefined && prefer !== this.tailnet.get(existing.id).prefer
    if (!choosing) return this.saveConnection(existing, input)
    if (sameConnection(existing, input)) { await this.setConnection(existing, prefer); return this.get() }
    // New SSH settings with a new choice: the settings are saved and connected with first, so the choice is pressed over the
    // route the owner just corrected, on the SSH connection that connect opens, and choosing SSH only signs in once. The
    // choice is written before that connect, so the connect follows it rather than the choice it replaces.
    const before = this.tailnet.get(existing.id).prefer
    const putBack = async (): Promise<void> => { await this.setTailnet(existing.id, { prefer: before }).catch(() => undefined); this.emit() }
    await this.setTailnet(existing.id, { prefer })
    try { await this.saveConnection(existing, input, true) }
    catch (error) { await putBack(); throw error }
    const saved = this.saved.find(item => item.id === existing.id)
    if (!saved) return this.get()
    try { await this.setConnection(saved, prefer) }
    catch (error) {
      await putBack()
      if (error instanceof SignInStopped) throw error
      throw new Error(t`The SSH settings for ${{ host: existing.name }} are saved, but how Sotto connects did not change. Check that ${{ host: existing.name }} is reachable with them, then choose again in Edit connection.`, { cause: error })
    }
    return this.get()
  }
  /**
   * Saves a checked connection and connects again with it if the host is on; `wait` waits for that connect to end, connected
   * or not, as Edit connection does before it presses a new choice over it.
   */
  private async saveConnection(existing: SavedHost, input: Connection, wait = false): Promise<HostsState> {
    await this.disconnect(existing.id)
    // Editing a route must not silently transfer a credential to a different host: the saved host identity stays
    // and is checked on the next connect. The switch is not part of the connection, so it stays as it was.
    const next: SavedHost = { ...existing, ...input }
    if (input.sshPort === undefined) delete next.sshPort
    this.saved = this.saved.map(item => item.id === next.id ? next : item)
    this.status.set(next.id, { ...this.status.get(next.id)!, ...this.fields(next), phase: 'disconnected' })
    await this.save(); this.emit()
    // Saving is a test connect of the saved route, so it goes over SSH even for a host that prefers the tailnet (ADR-0053).
    if (next.enabled !== false) {
      const connecting = this.keepConnected(next, false, true)
      if (wait) await connecting
    }
    return this.get()
  }
  /**
   * Connects now and keeps the host connected: a failure a retry can fix is retried on the reconnect backoff,
   * as a dropped connection is. At launch the row reads Reconnecting… from the first attempt; after a switch-on
   * or an edit, the first attempt reads Connecting… and only a retry reads Reconnecting….
   */
  private keepConnected(host: SavedHost, atLaunch = false, edited = false): Promise<void> {
    if (this.closed) return Promise.resolve()
    this.clearRetry(host.id)
    this.retries.set(host.id, { timer: undefined, attempt: 0, active: undefined, ...(atLaunch ? {} : { first: true, pressed: true }), ...(edited ? { edited: true } : {}) })
    return this.open(host).catch(() => undefined)
  }
  private async open(host: SavedHost): Promise<void> {
    const adding = this.isAttempt(host)
    const wasOn = host.enabled !== false
    if (this.live.has(host.id)) await this.disconnect(host.id, true)
    // Tearing down the previous session takes a moment. A switch-off, Forget, edit or cancelled add in that
    // moment already cleared the row, so this attempt has nothing left to connect for.
    const gone = (): boolean => this.closed || (adding ? !this.isAttempt(host) : !this.saved.includes(host)) || (wasOn && host.enabled === false)
    if (gone()) return
    // The order of a connect (ADR-0053): the tailnet first when the owner prefers it and this computer can use it.
    const retry = this.retries.get(host.id), entry = this.tailnet.get(host.id)
    const order = connectOrder({ prefer: entry.prefer, address: entry.address, adding, paired: this.paired(host), edited: retry?.edited,
      lastVia: this.lastVia.get(host.id), retryingForMs: retry?.since === undefined || retry.pressed ? undefined : this.now() - retry.since, tailnetOnlyMs: retry?.tailnetOnlyMs })
    let miss: TailnetMiss = {}
    if (order[0] === 'tailnet' && entry.address) {
      const outcome = await this.openTailnet(host, entry.address)
      if (outcome === 'connected' || outcome === 'superseded' || gone()) return
      const next = afterTailnetFailure(outcome, order)
      // A host dropped from its tailnet is most often back in a moment: its first minute of retries asks SSH nothing.
      if (next.next === 'retry-tailnet') { this.update(host.id, { phase: 'connecting', reconnecting: true, error: undefined }); this.scheduleReconnect(host, undefined); return }
      miss = { ...(next.note ? { note: next.note, failed: entry.address } : {}), tried: true }
    }
    await this.openSsh(host, adding, miss)
  }
  /**
   * A tailnet connection (ADR-0053): the host service at the host's tailnet address, health within 5 seconds, then a
   * session and the socket, authenticated by this computer's pairing. No ssh is spawned. A failure is classed, and the
   * connect goes on to SSH; only the class decides, never the message.
   */
  private async openTailnet(host: SavedHost, address: string): Promise<'connected' | 'superseded' | TailnetFailure> {
    const active: LiveHost = { via: 'tailnet', generation: ++this.generation }
    this.live.set(host.id, active)
    const retry = this.retries.get(host.id)
    this.status.set(host.id, { ...this.status.get(host.id), ...this.fields(host), phase: 'connecting', reconnecting: retry !== undefined && !retry.first, via: 'tailnet', error: undefined,
      step: undefined, tailscale: undefined, fix: undefined, reason: undefined, checked: undefined, version: undefined, addTailnet: undefined }); this.emit()
    try { await this.openSocket(host, active, { url: this.resolveTailnet(address), browserUrl: address, expectedHostId: host.hostId!, healthTimeoutMs: TAILNET_HEALTH_MS }) }
    catch (error) {
      await active.socket?.close().catch(() => undefined)
      if (this.live.get(host.id) !== active) return 'superseded'
      this.live.delete(host.id)
      return classifyTailnetFailure(error)
    }
    if (this.live.get(host.id) !== active) return 'superseded'
    await this.connectedOverTailnet(host, address)
    return 'connected'
  }
  /** The SSH connection: today's launch, pairing and desktop grant, with the socket on its forward. `miss` says why the tailnet was passed over. */
  private async openSsh(host: SavedHost, adding: boolean, miss: TailnetMiss): Promise<void> {
    // Add host's own add turns the host's tailnet connections on, once it is saved; the setup's add leaves the host on SSH.
    const fromDialog = this.adding === host
    const note = miss.note
    const launcher = this.createLauncher(host)
    const active: LiveHost = { via: 'ssh', launcher, generation: ++this.generation }
    this.live.set(host.id, active)
    this.status.set(host.id, { ...this.status.get(host.id), ...this.fields(host), phase: 'connecting', reconnecting: this.retries.has(host.id) && !this.retries.get(host.id)!.first, error: undefined,
      via: 'ssh', tailnetNote: note, step: 'reach', tailscale: undefined, fix: undefined, reason: undefined, checked: undefined, version: undefined, addTailnet: undefined }); this.emit()
    try {
      const ssh = active.ssh = await launcher.connect(this.route(host), {
        ...this.progress(host, active),
        onDisconnected: () => { active.sshClosed = true; if (this.live.get(host.id) === active && !active.closing) this.dropped(host, active) },
      })
      if (this.live.get(host.id) !== active) { await ssh.close(); return }
      if (ssh.node) this.nodePaths.set(host.id, ssh.node)
      if (ssh.system) void this.rememberSystem(host.id, ssh.system)
      this.update(host.id, { step: 'pair', ...(this.options.rustHostChoice === true ? { runningRuntime: ssh.runtime } : {}) })
      if (host.hostId && host.hostId !== ssh.hostId) throw new FinalHostError(CONNECT_FAILURES.identityChanged())
      const same = adding ? this.saved.find(item => item.hostId === ssh.hostId) : undefined
      if (same) throw new FinalHostError(CONNECT_FAILURES.sameHost(same.name))
      this.update(host.id, { hostId: ssh.hostId })
      if (!this.options.credentials.has(`remote-host:${host.id}`)) await this.pairOverSsh(host, active)
      await this.openSocket(host, active, { url: ssh.url, expectedHostId: ssh.hostId })
      if (adding) {
        // Add host's checklist shows its tailnet step under way from the moment the host is saved, so it never reads as done before it.
        if (fromDialog && this.isAttempt(host) && this.live.get(host.id) === active) this.update(host.id, { addTailnet: { state: 'active' } })
        if (this.isAttempt(host) && this.live.get(host.id) === active) await this.commitAdd(host)
        // Cancelled while the socket opened: the credential it paired with belongs to nothing.
        else await this.forgetCredential(host.id)
      }
      if (active.ssh.bootStart) await this.rememberBootStart(host, active.ssh.bootStart)
      // Add host waits for its tailnet step, which its checklist shows after Paired; any other connect is done already.
      const following = this.connectedOverSsh(host, active, miss, fromDialog ? () => this.tailnetAtAdd(host) : undefined)
      if (fromDialog) await following
    } catch (error) {
      let failure = error instanceof Error ? error : new WordedError(CONNECT_FAILURES.couldNotConnect())
      const otherVersion = error instanceof HostConnectionError && error.code === 'version_mismatch' && this.live.get(host.id) === active
      // A host that answers with another version is the right host, so Add host keeps it (see add()).
      if (otherVersion && this.isAttempt(host)) await this.commitAdd(host)
      if (otherVersion && active.ssh) {
        // A host already on the version this computer is downloading counts as newer: Sotto's restart is the way out. So
        // does one on a later Owl build of the same release when both sides run Owl (`hostIsNewer` orders those).
        const newer = (active.socket?.hostIsNewer() || active.socket?.aheadForRestart()) ?? false
        const version = active.socket?.sottoVersion()
        await active.socket?.close().catch(() => undefined)
        delete active.socket
        // An older host Sotto started keeps its SSH session, so Stop host can reach the host the sentence
        // names. Connect closes that session first. A host Sotto did not start, or one newer than this
        // computer, has nothing to keep it for: the sentence already says what to do instead.
        if (active.ssh.owned && !newer) {
          this.clearRetry(host.id)
          this.releaseHeld(host.id)
          // Its version, when it said one, is what lets the Threads page offer to update it (ADR-0040).
          this.update(host.id, { phase: 'error', reconnecting: false, owned: true, error: this.said(host.id, failureWords(failure).saved), version, bootStart: active.ssh.bootStart })
          return
        }
      }
      if (!adding && error instanceof HostConnectionError && error.pairingRequired && this.live.get(host.id) === active && !active.closing && active.ssh) {
        await active.socket?.close().catch(() => undefined)
        delete active.socket
        await this.options.credentials.set(`remote-host:${host.id}`, '')
        try {
          await this.pairOverSsh(host, active)
          await this.openSocket(host, active, { url: active.ssh.url, expectedHostId: active.ssh.hostId })
          this.clearRetry(host.id)
          void this.connectedOverSsh(host, active, miss)
          return
        } catch (repair) {
          // A busy host refused the pairing for a minute; that passes by itself, so it is not a final failure.
          failure = repair instanceof HostConnectionError && repair.code === 'busy' ? repair : new FinalHostError(CONNECT_FAILURES.noLongerPaired())
        }
      }
      const { step, fix, reason, waited } = this.failureFields(host, active, failure)
      const unsaved = adding && !this.saved.includes(host)
      if (unsaved && host.clientId && active.ssh && this.live.get(host.id) === active) {
        // Pairing finished before the failure, so the host holds a record of this computer that nothing will
        // use. Revoke it while the connection is open; failing that, it stays revocable on the host.
        await active.ssh.revokeClient(host.clientId).catch(() => false)
      }
      await active.socket?.close().catch(() => undefined)
      await launcher.disconnect().catch(() => undefined)
      // Superseded: switched off, disconnected, stopped or replaced by a newer attempt while this one ran. Whatever
      // did that has already set the row, and a cancelled connect is not something to report or retry.
      const current = this.live.get(host.id) === active
      if (current) this.live.delete(host.id)
      if (unsaved) {
        delete host.hostId; delete host.clientId
        this.nodePaths.delete(host.id); this.systems.delete(host.id)
        await this.forgetCredential(host.id)
        // A cancelled add has no dialog left to tell.
        if (this.isAttempt(host)) this.update(host.id, { phase: 'error', reconnecting: false, error: this.said(host.id, failureWords(failure).unsaved, fix), step, fix: this.shownFix(fix), reason, tailscale: waited })
        return
      }
      // A host forgotten or edited while it connected has no row left for this attempt to report to.
      if (!this.saved.includes(host) || !current) return
      if (this.retries.has(host.id) && !this.final(failure, host, miss) && !this.status.get(host.id)?.prompt) {
        this.update(host.id, { phase: 'connecting', reconnecting: true, error: undefined })
        this.scheduleReconnect(host, undefined)
      } else {
        this.clearRetry(host.id)
        this.releaseHeld(host.id)
        this.update(host.id, { phase: 'error', reconnecting: false, error: this.said(host.id, failureWords(failure).saved, fix), step, fix: this.shownFix(fix), reason, tailscale: waited })
      }
    }
  }
  /** The SSH connection the launcher is asked for: the saved route and folders. */
  private route(host: SavedHost): Parameters<SshHostLauncher['connect']>[0] {
    return { target: host.target, installPath: host.installPath, dataDirectory: host.dataDirectory,
      ...(host.sshPort ? { sshPort: host.sshPort } : {}), ...(host.identityFile ? { identityFile: host.identityFile } : {}) }
  }
  /** What a connect reports as it goes: SSH's questions, the checklist step, and Tailscale's approval. */
  private progress(host: SavedHost, active: LiveHost): Pick<SshCallbacks, 'onPrompt' | 'onStep' | 'onApproval'> {
    return {
      onPrompt: prompt => { if (this.live.get(host.id) !== active) return; const state = this.status.get(host.id); if (state) { if (prompt) state.prompt = prompt; else delete state.prompt; this.emit() } },
      onStep: step => { if (this.live.get(host.id) === active) this.update(host.id, { step }) },
      // The approval page reaches the window's state and the browser on a press, and nowhere else.
      onApproval: approval => { if (this.live.get(host.id) === active) this.update(host.id, { tailscale: approval ? { waiting: true, ...(approval.url ? { url: approval.url } : {}) } : this.status.get(host.id)?.tailscale ? { waiting: false } : undefined }) },
    }
  }
  /** The checklist step a failure belongs to, the command that fixes it where there is one, and its code. */
  /**
   * A connect failure's sentence for a host's row or Add host, in the interface language shown now. Its words are kept
   * with it, so the row says it again when the language changes and an agent setting the host up reads it in English.
   */
  private said(id: string, words: Said, fix?: FailureFix): string {
    const error = shown(words)
    this.failures.set(id, { words, error, ...(fix ? { fix } : {}) })
    return error
  }
  private shownFix(fix: FailureFix | undefined): HostStatus['fix'] {
    return fix ? { text: shown(fix.text), command: fix.command } : undefined
  }
  /** A connect failure still on its row, by whether the row still shows the sentence that was recorded for it. */
  private recordedFailure(id: string, status: HostStatus | undefined): ShownFailure | undefined {
    const recorded = this.failures.get(id)
    if (!recorded || status?.error !== recorded.error) { this.failures.delete(id); return undefined }
    return recorded
  }
  /** The interface language changed: each connect failure on a row or in Add host says it again in the new language. */
  languageChanged(): void {
    let changed = false
    for (const [id, status] of this.status) {
      const recorded = this.recordedFailure(id, status)
      if (!recorded) continue
      const error = shown(recorded.words)
      this.failures.set(id, { ...recorded, error })
      this.status.set(id, { ...status, error, ...(recorded.fix && status.fix ? { fix: this.shownFix(recorded.fix) } : {}) })
      changed = true
    }
    if (changed) this.emit()
  }
  /** An attempt as an agent setting the host up reads it: its failure and fix in English, whatever the interface language. */
  attemptInEnglish(id: string): HostStatus | undefined {
    const status = this.attempt(id)
    const recorded = this.recordedFailure(id, this.status.get(id))
    if (!status || !recorded) return status
    return { ...status, error: english(recorded.words), ...(recorded.fix && status.fix ? { fix: { text: english(recorded.fix.text), command: recorded.fix.command } } : {}) }
  }
  private failureFields(host: SavedHost, active: LiveHost, failure: Error): { step: HostSetupStep; fix: FailureFix | undefined; reason: string | undefined; waited: HostStatus['tailscale'] } {
    const reached = this.status.get(host.id)?.step
    const step: HostSetupStep = failure instanceof SshFailure ? failureStep(failure.code) ?? reached ?? 'reach' : active.ssh ? 'pair' : reached ?? 'reach'
    const fix = failure instanceof SshFailure && failure.fix ? { text: sshFixWords(failure.code, failure.fix), command: failure.fix.command } : undefined
    const reason = failure instanceof SshFailure ? failure.code : failure instanceof HostConnectionError ? failure.code : undefined
    return { step, fix, reason, waited: this.status.get(host.id)?.tailscale ? { waiting: false } : undefined }
  }
  /**
   * A host setup check (ADR-0035): Add host's own connect on a device, as far as the host answering through the
   * forward, and nothing more. It pairs nothing and saves nothing. It runs in the setup's own slot, beside any
   * attempt of Add host's, so neither cancels the other; the setup's checklist shows it, and SSH's questions and
   * Tailscale's approval are answered there.
   */
  async check(input: Connection): Promise<HostStatus | undefined> {
    if (this.closed) throw new SaidError(msg`Sotto is closing. Nothing was checked.`)
    this.refuseBusySlot(input, 'setup')
    validateConnection(input)
    if (this.setupAttempt) await this.cancelAdd(this.setupAttempt.id)
    const host: SavedHost = { ...input }
    this.setupAttempt = host
    this.status.set(host.id, { ...this.fields(host), phase: 'connecting', step: 'reach' })
    this.emit()
    const pending = this.runCheck(host)
    this.pendingSetup = pending.catch(() => undefined)
    await pending
    return this.attempt(host.id)
  }
  private createLauncher(host: SavedHost | undefined): SshHostLauncher {
    const useRustHost = this.runsRust(host)
    return this.options.launcher?.(useRustHost) ?? new SshHostLauncher(useRustHost === undefined ? undefined : { useRustHost })
  }
  /** Whether a saved host is set to run the Rust host (ADR-0214): undefined where this desktop offers no choice, as stable. */
  private runsRust(host: SavedHost | undefined): boolean | undefined {
    return this.options.rustHostChoice === true && host ? host.runtime === 'rust' : undefined
  }
  /** The host program a socket update names for a host, as a launch over SSH does. */
  private rustFlag(host: SavedHost | undefined): { readonly useRustHost?: boolean } {
    const useRustHost = this.runsRust(host)
    return useRustHost === undefined ? {} : { useRustHost }
  }
  private async runCheck(host: SavedHost): Promise<void> {
    const launcher = this.createLauncher(host)
    const active: LiveHost = { via: 'ssh', launcher, generation: ++this.generation }
    this.live.set(host.id, active)
    try {
      active.ssh = await launcher.connect(this.route(host), this.progress(host, active))
      // Reached, signed in, installed and started: everything a check asks. The forward closes unpaired.
      active.closing = true
      await launcher.disconnect().catch(() => undefined)
      if (this.live.get(host.id) !== active) return
      this.live.delete(host.id)
      if (this.setupAttempt === host) this.update(host.id, { phase: 'disconnected', step: 'pair', checked: true, owned: active.ssh.owned })
    } catch (error) {
      const failure = error instanceof Error ? error : new WordedError(CONNECT_FAILURES.couldNotConnect())
      await launcher.disconnect().catch(() => undefined)
      if (this.live.get(host.id) !== active) return
      this.live.delete(host.id)
      const { step, fix, reason, waited } = this.failureFields(host, active, failure)
      // A cancelled check has no dialog left to tell.
      if (this.setupAttempt === host) this.update(host.id, { phase: 'error', reconnecting: false, error: this.said(host.id, failureWords(failure).unsaved, fix), step, fix: this.shownFix(fix), reason, tailscale: waited })
    }
  }
  /** This desktop's own persistent host ID, for SSH desktop identity binding (#2863). */
  private desktopHostId(): string | undefined {
    return this.options.localHostId?.() ?? this.options.router.localHostId()
  }
  /** Pairs this computer over the SSH connection's forward, the only place a desktop pairs (ADR-0053). */
  private async pairOverSsh(host: SavedHost, active: LiveHost): Promise<void> {
    if (!this.options.credentials.available()) throw new FinalHostError(CONNECT_FAILURES.credentialsUnavailable())
    const ssh = active.ssh!
    const code = await ssh.showHostPairingCode()
    const pairing = await SocketHostService.pair(ssh.url, code.code, 'Sotto desktop')
    // Cancelled or quit while pairing: keep no credential. The record the host made stays revocable there.
    if (this.live.get(host.id) !== active) throw new WordedError(CONNECT_FAILURES.closedWhilePairing())
    if (pairing.hostId !== ssh.hostId || host.hostId && pairing.hostId !== host.hostId) throw new WordedError(CONNECT_FAILURES.differentHost())
    try { await this.options.credentials.set(`remote-host:${host.id}`, pairing.token) }
    catch (error) {
      await ssh.revokeClient(pairing.clientId).catch(() => false)
      throw error
    }
    const previousClientId = host.clientId
    rememberPreviousClientId(host, pairing.clientId)
    host.hostId = pairing.hostId; host.clientId = pairing.clientId
    if (this.saved.includes(host)) { await this.save(); this.retainedDrafts.allowHost(host.hostId, host.id) }
    // Defer revoking the superseded client until openSocket records the new clientId in desktop-clients.json;
    // revoking the last recorded desktop earlier turns off the host's tailnet Serve (#2863).
    if (previousClientId && previousClientId !== pairing.clientId) active.replacedClientId = previousClientId
  }
  /**
   * Final by its code: a failure on this side, an SSH failure only the user can fix, or a host of another Sotto version.
   * A Tailscale approval nobody gave is not final for Sotto's own retry of a host it tried on the tailnet first: the
   * tailnet asks for no approval, and the next retry tries it again (ADR-0053, October 13 amendment). After a press,
   * the user is there to approve, and it stays final.
   */
  private final(error: Error, host: SavedHost, miss: TailnetMiss): boolean {
    if (error instanceof SshFailure && error.code === 'tailscale-unapproved' && miss.tried && !this.retries.get(host.id)?.pressed) return false
    return error instanceof FinalHostError || (error instanceof SshFailure && FINAL_SSH_FAILURES.has(error.code)) || (error instanceof HostConnectionError && error.code === 'version_mismatch')
  }
  private clearRetry(id: string): void { const entry = this.retries.get(id); if (entry) { clearTimeout(entry.timer); this.retries.delete(id) } }
  /** The restart window a host is in now, if any (see `restartWindows`); one whose budget has passed is gone. */
  private restartWindow(id: string): Required<Pick<Retry, 'since' | 'tailnetOnlyMs'>> | undefined {
    const window = this.restartWindows.get(id)
    if (window && this.now() >= window.since + window.tailnetOnlyMs) { this.restartWindows.delete(id); return undefined }
    return window
  }
  private scheduleReconnect(host: SavedHost, active: LiveHost | undefined, droppedAt?: number): void {
    if (this.closed) return
    const previous = this.retries.get(host.id)
    if (previous) clearTimeout(previous.timer)
    const window = previous ? undefined : this.restartWindow(host.id)
    const since = previous?.since ?? window?.since ?? droppedAt
    const tailnetOnlyMs = previous ? previous.tailnetOnlyMs : window?.tailnetOnlyMs
    const entry: Retry = { attempt: previous?.attempt ?? 0, active, timer: undefined, ...(since === undefined ? {} : { since }),
      ...(tailnetOnlyMs === undefined ? {} : { tailnetOnlyMs }) }
    entry.timer = setTimeout(() => {
      if (this.retries.get(host.id) !== entry) return
      if (entry.active && (this.live.get(host.id) !== entry.active || entry.active.closing)) return
      // A host switched off is not reconnected, whatever scheduled this.
      if (host.enabled === false) { this.retries.delete(host.id); return }
      // Sotto's own retry, not the user's Connect, so an update under way on this host does not hold it back: a connection
      // dropped partway through an update is one the update needs back.
      if (this.closed || !this.saved.includes(host)) return
      void this.open(host).catch(() => undefined)
    }, (this.options.retryDelayMs ?? reconnectDelayMs)(entry.attempt))
    entry.attempt += 1
    this.retries.set(host.id, entry)
  }
  private dropped(host: SavedHost, active: LiveHost): void {
    const status = this.status.get(host.id)
    // The SSH session kept open for Stop host has ended, so Stop host can no longer reach the host.
    if (!active.closing && status?.phase === 'error' && status.owned) { this.update(host.id, { owned: undefined }); return }
    // A host still being added is not saved yet: its drop fails the add rather than scheduling a reconnect. A move to the
    // tailnet that fails is not a drop either: the SSH connection it was leaving carries on (see moveToTailnet).
    if (active.closing || active.from || status?.phase !== 'connected' || !this.saved.includes(host)) return
    // A host that is switched off is not kept connected: its drop only closes what is left of the session.
    if (host.enabled === false) { void this.disconnect(host.id).catch(() => undefined); return }
    // Its threads stay on the page, reading Reconnecting, until the next connection takes their place or a failure only
    // the user can fix takes them away (ADR-0053).
    this.hold(host.id, active)
    this.update(host.id, { phase: 'connecting', reconnecting: true, error: undefined })
    if (!this.status.get(host.id)!.prompt) this.scheduleReconnect(host, active, this.now())
  }
  /**
   * Opens the host's socket at `target` for `active`, and puts its threads on the Threads page. `from` is the connect a move
   * to the tailnet leaves: the new socket takes its place on the page, the way an update's restart does.
   */
  private async openSocket(host: SavedHost, active: LiveHost, target: SocketTarget, from?: LiveHost): Promise<void> {
    let connected = false, pushError: string | undefined
    // A push error stays on the row only until what it was about arrives, so a thread that was once too large
    // does not keep saying so after it fits again.
    const socket = new SocketHostService({ ...(this.options.clientVersion ? { clientVersion: this.options.clientVersion } : {}),
      ...(this.options.waitingClientVersion ? { waitingVersion: this.options.waitingClientVersion } : {}), watcherEnabled: this.options.watcherEnabled === true, crossMachineEnabled: this.options.crossMachineEnabled === true, parentCoordinationEnabled: this.options.parentCoordinationEnabled === true, antigravitySwarmBoardEnabled: this.options.antigravitySwarmBoardEnabled === true, pairedHostBrowser: this.options.pairedHostBrowser === true, meshyModels: this.options.meshyModels === true, elevenLabsSounds: this.options.elevenLabsSounds === true, ...(this.options.nextPromptsWanted ? { nextPromptsWanted: this.options.nextPromptsWanted } : {}), relaysDelegation: this.options.relaysDelegation === true, heldProviders: this.heldProviders, streamingPublishCost: this.options.streamingPublishCost === true, retainedDrafts: this.retainedDrafts, retainedRegistrationId: host.id, getSelectedThreadId: () => {
      const selected = this.options.router.view().activeThreadId
      const picked = selected ? parseHostEntityKey(selected) : null
      return picked?.hostId === target.expectedHostId ? picked.id : null
    }, onConnectionChange: value => { connected = value; active.up = value; if (!value && this.live.get(host.id) === active && !active.from) this.dropped(host, active) },
      onPushError: message => { if (this.live.get(host.id) === active) { pushError = message; this.update(host.id, { error: message }) } },
      onPushErrorCleared: () => { if (this.live.get(host.id) === active && pushError !== undefined && this.status.get(host.id)?.error === pushError) this.update(host.id, { error: undefined }); pushError = undefined }, url: target.url, token: this.options.credentials.get(`remote-host:${host.id}`), expectedHostId: target.expectedHostId, owned: active.ssh?.owned === true,
      ...(target.healthTimeoutMs ? { healthTimeoutMs: target.healthTimeoutMs } : {}),
      route: active.ssh ? 'ssh' : 'tailnet',
      onDisconnect: this.recordDisconnect,
      // Nothing on the desktop reads a host's event log, so a connect asks for none of it.
      catchUpEvents: false })
    active.socket = socket
    const hello = await socket.connect()
    if (this.live.get(host.id) !== active) { await socket.close(); return }
    // Use the host's authenticated client identity, never a saved or renderer-supplied ID. The SSH
    // account establishes the default only when this client has no policy history (ADR-0025), and
    // records it as a desktop on every connect, so the host's tailnet listener knows it, a desktop
    // paired before that record existed included (ADR-0053). Both happen only over the SSH connection
    // this connect signed in with: a socket on no SSH connection leaves them for the next one. For a
    // desktop that may already answer, only that record is at stake, and the next SSH connect writes
    // it again, so a failed step never ends a connection that used to skip it.
    const localHostId = this.desktopHostId()
    let recordedDesktop = false
    if (active.ssh) {
      if (hello.capabilities.mayAnswer) {
        recordedDesktop = await active.ssh.ensureDesktopAnswers(hello.clientId, localHostId).then(() => true, () => false)
      } else {
        await active.ssh.ensureDesktopAnswers(hello.clientId, localHostId)
        recordedDesktop = true
      }
    }
    if (this.live.get(host.id) !== active) { await socket.close(); return }
    const replacedClientId = active.replacedClientId
    if (recordedDesktop && active.ssh && replacedClientId && replacedClientId !== hello.clientId) {
      delete active.replacedClientId
      await active.ssh.revokeClient(replacedClientId).catch(() => false)
      if (this.live.get(host.id) !== active) { await socket.close(); return }
    }
    // On a tailnet connection the grant waits for the next SSH or admin connection; nothing opens SSH for it.
    if (!active.ssh) { if (hello.capabilities.mayAnswer) this.grantPending.delete(host.id); else this.grantPending.add(host.id) }
    this.update(host.id, { version: hello.sottoVersion })
    rememberPreviousClientId(host, hello.clientId)
    host.hostId = hello.hostId; host.clientId = hello.clientId
    if (this.saved.includes(host)) { await this.save(); this.retainedDrafts.allowHost(host.hostId, host.id) }
    await this.learnAddress(host, hello)
    if (this.live.get(host.id) !== active) { await socket.close(); return }
    if (!connected) throw new WordedError(CONNECT_FAILURES.disconnectedWhileConnecting())
    // A move to the tailnet gives way to an update that began while it ran, before it takes the threads' place on the page.
    if (from && this.updates?.busy(host.id)) throw new MoveWaits()
    const connection: DesktopHostConnection = { hostId: hello.hostId, name: host.name, kind: 'remote', service: socket,
      refreshRequestAnswer: (decisionId, target) => socket.refreshRequestAnswer(decisionId, target),
      detail: id => socket.windowDetail(id), preview: request => socket.attachmentPreview(request), media: request => socket.threadMedia(request),
      mediaPart: async request => { const part = await socket.threadMediaPart(request); return part && { mimeType: part.mimeType, sizeBytes: part.sizeBytes, bytes: Buffer.from(part.data, 'base64') } }, observe: (ids, shown) => socket.observe(ids, shown),
      activityBody: (threadId, activityId) => socket.activityBody(threadId, activityId),
      stage: image => socket.stageAttachment(image), stageFile: file => socket.stageAttachmentFile(file), content: digest => socket.attachmentContent(digest),
      gitRefs: request => socket.gitRefs(request), gitChangedFiles: request => socket.gitChangedFiles(request), gitPullRequest: request => socket.gitPullRequest(request), gitPullRequestList: request => socket.gitPullRequestList(request),
      confirmPullRequestAction: request => socket.pullRequestConfirmation(request),
      hostFolders: request => socket.hostFolders(request), offersClientUpdates: () => socket.offersClientUpdates(), keepsClientOutcomes: () => socket.keepsClientOutcomes(), offersBabysitting: () => socket.supportsBabysitting,
      // A question's pages are served by the host's own listener, which this computer reaches where its socket does (ADR-0085).
      pageAddress: token => new URL(`/page/${token}/`, target.browserUrl ?? target.url).href,
      // A thread's Files, Changes and Agents, read on the host (ADR-0025, October 5 amendment).
      threadFiles: request => socket.threadFiles(request), threadFilePreview: request => socket.threadFilePreview(request), threadFileLink: request => socket.threadFileLink(request), threadLinkedFile: request => socket.threadLinkedFile(request),
      gitChanges: request => socket.gitChanges(request), gitReview: request => socket.gitReview(request),
      subagentPage: request => socket.subagentPage(request), subagentAssignments: request => socket.subagentAssignments(request),
      ...socket.supportsAntigravitySwarmBoard ? { antigravitySwarmRead: request => socket.antigravitySwarmRead(request), antigravitySwarmImage: request => socket.antigravitySwarmImage(request) } : {},
      subscribeDetail: listener => socket.subscribeThreadDetail(listener), available: () => connected,
      // Sotto's browser for the host's own threads, where this computer and the host both offer it (ADR-0198).
      ...socket.supportsBrowser ? { browser: <M extends HostBrowserMethod>(request: Extract<HostBrowserRequest, { method: M }>) => socket.browser(request),
        subscribeBrowser: (listener: (change: BrowserEvent) => void) => socket.subscribeBrowser(listener),
        subscribeBrowserFrames: (listener: (frame: HostBrowserFrame) => void) => socket.subscribeBrowserFrames(listener) } : {},
      // How this host names this computer's threads that delegated there (#1316 part 3), plus prior client IDs after re-pair (#2863).
      clientId: hello.clientId,
      ...(host.previousClientIds?.length ? { previousClientIds: host.previousClientIds } : {}),
    }
    // Back from an update's restart: the new connection takes the place its threads kept on the page.
    // A move to the tailnet takes the place the connection it leaves has on the page.
    const held = this.held.get(host.id)
    if (from?.registeredHostId === hello.hostId) { delete from.registeredHostId; this.options.router.replace(connection) }
    else if (held === hello.hostId) this.options.router.replace(connection)
    else { if (held) this.options.router.remove(held); this.options.router.add(connection) }
    active.registeredHostId = hello.hostId
    this.clearRetry(host.id)
    // A host on its tailnet connection says itself whether the launch script started it, which Stop host needs.
    const owned = active.ssh ? active.ssh.owned === true : startedBySotto(hello.startedBy)
    // Start at boot comes with a launch; a tailnet connection has none, and shows what the last launch or boot change said.
    this.held.delete(host.id)
    this.update(host.id, { phase: 'connected', reconnecting: false, hostId: hello.hostId, clientId: hello.clientId, owned, via: active.via,
      phoneAccess: active.ssh ? undefined : hello.phoneAccess, ...(this.options.rustHostChoice === true && hello.hostProgram ? { runningRuntime: hello.hostProgram } : {}), bootStart: active.ssh ? active.ssh.bootStart : this.tailnet.get(host.id).bootStart })
  }
  /** Keeps the tailnet address a saved host reported in its hello, which follows Serve as it comes and goes. */
  private async learnAddress(host: SavedHost, about: Pick<HostHello, 'tailnetAddress'>): Promise<void> {
    if (!this.saved.includes(host) || !isTailnetAddress(about.tailnetAddress) || this.tailnet.get(host.id).address === about.tailnetAddress) return
    await this.setTailnet(host.id, { address: about.tailnetAddress }).catch(() => undefined)
  }
  /** Whether this computer holds the host's pairing and knows its ID: a tailnet connection never pairs (ADR-0053). */
  private paired(host: SavedHost): boolean { return host.hostId !== undefined && this.options.credentials.has(`remote-host:${host.id}`) }
  private now(): number { return this.options.now?.() ?? Date.now() }
  private resolveTailnet(address: string): string { return this.options.resolveTailnet?.(address) ?? address }
  /** The socket is on the tailnet connection: the row says so, and the SSH-only note and its 5-minute check go. */
  private async connectedOverTailnet(host: SavedHost, address: string): Promise<void> {
    this.lastVia.set(host.id, 'tailnet')
    this.clearReturn(host.id)
    this.update(host.id, { via: 'tailnet', tailnetNote: undefined })
    await this.setTailnet(host.id, { addressSeen: this.now(), address }).catch(() => undefined)
    // Edit connection says when the host was last reached there.
    this.emit()
  }
  /**
   * Keeps the system a launch reported, which a host update asks the releases page about before it offers the version
   * Sotto is downloading (ADR-0077). A host with a tailnet entry keeps it there too, since a tailnet connection has no launch.
   */
  private async rememberSystem(id: string, system: string): Promise<void> {
    this.systems.set(id, system)
    if (!this.saved.some(host => host.id === id) || !this.tailnet.has(id) || this.tailnet.get(id).system === system) return
    await this.tailnet.set(id, { system }).catch(() => undefined)
  }
  /**
   * Writes a host's tailnet entry, with the system a launch reported this session when the entry does not say it yet, so
   * an entry made after the launch, as Add host's tailnet step makes one, still has it for the next tailnet connection.
   */
  private setTailnet(id: string, patch: Parameters<TailnetStore['set']>[1]): Promise<void> {
    const system = this.systems.get(id)
    return this.tailnet.set(id, system && this.tailnet.get(id).system !== system ? { ...patch, system } : patch)
  }
  /** Keeps the start at boot state a launch or a boot change reported, for a tailnet connection to show (ADR-0053). */
  private async rememberBootStart(host: SavedHost, bootStart: BootStatus): Promise<void> {
    if (!this.saved.includes(host) || JSON.stringify(this.tailnet.get(host.id).bootStart) === JSON.stringify(bootStart)) return
    await this.setTailnet(host.id, { bootStart }).catch(() => undefined)
  }
  /**
   * The socket is on the SSH connection. When the owner prefers the tailnet, the desktop tries it now and moves across when
   * it answers (ADR-0053, step 3). `addStep` is Add host's own tailnet step, which runs first.
   */
  private async connectedOverSsh(host: SavedHost, active: LiveHost, miss: TailnetMiss, addStep?: () => Promise<AddStepAnswer>): Promise<void> {
    this.lastVia.set(host.id, 'ssh')
    // Superseded or forgotten: the status is the next connect's, or gone, and says nothing of this step.
    if (this.live.get(host.id) !== active || !this.saved.includes(host)) return
    let kept: Extract<AddStepAnswer, { why: StayedOnSsh }> | undefined
    try {
      const step = addStep ? await addStep() : undefined
      if (step && 'why' in step) kept = step
      await this.followTailnet(host, active, { setting: step && 'setting' in step ? step.setting : undefined, ...miss })
    } catch { /* The host stays where it is, on its SSH connection. */ }
    if (!addStep || !this.saved.includes(host)) return
    // Add host's tailnet step ends here, on whichever connection the socket is on now. A host whose connection dropped
    // while the step ran says so, whatever the step's press made of it, and its retry is Try the tailnet again.
    const now = this.live.get(host.id)
    const lost = now !== active && now?.via !== 'tailnet'
    this.update(host.id, { addTailnet: lost ? { state: 'ssh', why: 'not-reached' } : this.addTailnetOutcome(host, kept) })
  }
  /** How Add host's tailnet step came out: done when the socket is on the tailnet connection, and otherwise why it is not. */
  private addTailnetOutcome(host: SavedHost, kept: Extract<AddStepAnswer, { why: StayedOnSsh }> | undefined): HostAddTailnet {
    if (this.live.get(host.id)?.via === 'tailnet') return { state: 'done' }
    if (kept?.why === 'refused') return { state: 'ssh', why: 'refused', ...(kept.error ? { error: kept.error } : {}) }
    return { state: 'ssh', why: kept?.why ?? this.status.get(host.id)?.tailnetNote ?? 'unreachable' }
  }
  /**
   * Add host's tailnet step: turns on the host's tailnet connections, which the press on Add host is the owner's consent to,
   * and writes the tailnet as this host's choice. The setting is read first, so a host whose Tailscale is not running is
   * left as it was: its setting goes off again only when this step turned it on, since another desktop may use it. A host
   * that cannot be reached, refuses the setting or cannot save it stays on SSH, as a host with no Tailscale running does,
   * until the owner chooses the tailnet for it. The answer is the setting once it is on, and otherwise why the host stays on
   * its SSH connection.
   */
  private async tailnetAtAdd(host: SavedHost): Promise<AddStepAnswer> {
    const hostId = host.hostId!
    let before: HostTailnetSetting, setting: HostTailnetSetting
    try {
      before = await this.press(host, connection => hostTailnetSetting(connection, hostId))
      setting = before.enabled ? before : await this.press(host, connection => hostTailnetSetting(connection, hostId, true))
    } catch (error) {
      // A host too old for the route answers 400, and any other answer refuses it. A press that got no answer, such as a
      // timeout or a dropped SSH connection, did not reach the host. Each keeps it on SSH.
      if (error instanceof HostAdminRefused) return { why: error.status === 400 ? 'old-host' : 'refused' }
      return { why: 'not-reached' }
    }
    // The host's own sentence says why it could not save the setting; the step shows it.
    if (setting.error) return { why: 'refused', error: setting.error }
    if (settingNote(setting) === 'no-tailscale') {
      if (!before.enabled) await this.press(host, connection => hostTailnetSetting(connection, hostId, false)).catch(() => undefined)
      return { why: 'no-tailscale' }
    }
    await this.setTailnet(host.id, { prefer: 'tailnet' })
    this.emit()
    return { setting }
  }
  /**
   * A host on its SSH connection whose owner prefers the tailnet: learn its address, from a setting's answer, the launch or
   * the given health, try the tailnet, and move the socket there when it answers. Otherwise the row says why, and the
   * desktop tries again in 5 minutes. An address that just failed this connect (`found.failed`) waits for that check.
   */
  private async followTailnet(host: SavedHost, active: LiveHost, found: { setting?: HostTailnetSetting | undefined; learned?: string | undefined } & TailnetMiss = {}): Promise<void> {
    const current = (): boolean => this.live.get(host.id) === active && !active.closing && this.saved.includes(host) && this.status.get(host.id)?.phase === 'connected'
    if (!current()) return
    if (this.tailnet.get(host.id).prefer !== 'tailnet') { this.clearReturn(host.id); this.update(host.id, { tailnetNote: undefined }); return }
    // An update runs several presses over this SSH connection, and a move would close it between them: the move waits.
    if (this.updates?.busy(host.id)) { this.scheduleReturn(host); return }
    const learned = (found.setting ? settingAddress(found.setting) : undefined) ?? found.learned ?? active.ssh?.tailnetAddress
    if (learned && learned !== this.tailnet.get(host.id).address) await this.setTailnet(host.id, { address: learned }).catch(() => undefined)
    const address = this.tailnet.get(host.id).address
    if (!current()) return
    if (tryTailnetAfterSsh({ prefer: 'tailnet', address, paired: this.paired(host), failed: found.failed }) && await this.moveToTailnet(host, active, address!)) return
    if (!current()) return
    // What the host said about its Tailscale stays the reason until the host gives an address.
    const said = found.setting ? settingNote(found.setting) : this.status.get(host.id)?.tailnetNote
    this.update(host.id, { tailnetNote: address ? 'unreachable' : said === 'operator' || said === 'no-tailscale' ? said : 'no-address' })
    this.scheduleReturn(host)
  }
  /**
   * Moves a connected host's socket from its SSH connection to its tailnet connection: the tailnet socket opens beside the
   * SSH one, takes its place on the Threads page, and the SSH connection closes, taking the administrative token with it,
   * once no press is running on it. False when the tailnet did not answer, and the host stays where it was. A restart pressed
   * meanwhile waits for the move (`moving`), and an update that began meanwhile keeps the host on SSH until the 5-minute check.
   */
  private moveToTailnet(host: SavedHost, from: LiveHost, address: string): Promise<boolean> {
    if (this.live.get(host.id) !== from || from.closing || !host.hostId) return Promise.resolve(false)
    const next: LiveHost = { via: 'tailnet', generation: ++this.generation, from }
    this.live.set(host.id, next)
    next.moving = this.move(host, from, next, address, host.hostId)
    return next.moving
  }
  private async move(host: SavedHost, from: LiveHost, next: LiveHost, address: string, hostId: string): Promise<boolean> {
    try { await this.openSocket(host, next, { url: this.resolveTailnet(address), browserUrl: address, expectedHostId: hostId, healthTimeoutMs: TAILNET_HEALTH_MS }, from) }
    catch (error) {
      await next.socket?.close().catch(() => undefined)
      delete next.moving
      if (this.live.get(host.id) === next) {
        this.live.set(host.id, from)
        // The SSH connection or its socket went while the move ran: that is the drop it would have been.
        if (!from.up || from.sshClosed) this.dropped(host, from)
        // An update began while the tailnet answered: it needs the SSH connection between its steps, so the move waits for
        // the 5-minute check, and the row says nothing of the tailnet failing.
        else if (error instanceof MoveWaits) { this.scheduleReturn(host); return true }
      }
      return false
    }
    delete next.moving
    // Disconnected, switched off or replaced while the move ran: whatever did that closed both.
    if (this.live.get(host.id) !== next) return true
    delete next.from
    from.closing = true
    await from.socket?.close().catch(() => undefined)
    // A press still running on the SSH connection, such as an update's download or a Phones request, finishes there first.
    if (from.presses) { from.closeWhenIdle = true; this.leaving.add(from) }
    else await from.launcher?.disconnect().catch(() => undefined)
    if (this.live.get(host.id) !== next) return true
    // If the tailnet socket dropped before `next.from` cleared, `dropped()` skipped it; handle that drop now instead of reporting connected.
    if (next.up === false) { this.dropped(host, next); return true }
    await this.connectedOverTailnet(host, address)
    return true
  }
  /** Leaves the tailnet for the SSH connection, as SSH only asks: a reconnect, with the threads kept on the page meanwhile. */
  private async reconnectOverSsh(host: SavedHost, active: LiveHost): Promise<void> {
    active.closing = true
    this.clearRetry(host.id)
    this.hold(host.id, active)
    this.retries.set(host.id, { timer: undefined, attempt: 0, active: undefined })
    await this.open(host).catch(() => undefined)
  }
  private scheduleReturn(host: SavedHost): void {
    this.clearReturn(host.id)
    if (this.closed) return
    const timer = setTimeout(() => { this.returns.delete(host.id); void this.returnToTailnet(host).catch(() => undefined) }, this.options.tailnetReturnMs ?? TAILNET_RETURN_MS)
    timer.unref?.()
    this.returns.set(host.id, timer)
  }
  private clearReturn(id: string): void { const timer = this.returns.get(id); if (timer) { clearTimeout(timer); this.returns.delete(id) } }
  /**
   * The 5-minute check (ADR-0053, step 4), over the SSH connection the host is on, with no new sign-in. A host that gave no
   * address for a reason on the host has its Serve set up again; otherwise its health over the SSH forward says its address now.
   */
  private async returnToTailnet(host: SavedHost): Promise<void> {
    const active = this.live.get(host.id)
    if (this.closed || !active || active.via !== 'ssh' || !this.saved.includes(host)) return
    // A host that gave no address may have a Serve that waited for Tailscale, or for the SSH account to be its operator,
    // which the host does not try again by itself. The check reads the setting and tries that Serve again, over the SSH
    // connection the host is on, so it still signs in nothing.
    // Only a connection already open carries it: a dropped one, or one a restart is closing, is passed over, not signed in again.
    const note = this.status.get(host.id)?.tailnetNote, hostId = host.hostId
    if (note && note !== 'unreachable' && hostId && !active.closing && !active.sshClosed && !this.updates?.busy(host.id)) {
      const setting = await this.pressIfOpen(host, async connection => {
        const now = await hostTailnetSetting(connection, hostId)
        return now.enabled && !now.error && settingNote(now) ? retryTailnetServe(connection, hostId) : now
      }).catch(() => undefined)
      if (setting && !setting.error) { await this.followTailnet(host, active, { setting }); return }
    }
    const learned = active.ssh ? await this.forwardedAddress(active.ssh.url) : undefined
    await this.followTailnet(host, active, { learned })
  }
  private async forwardedAddress(url: string): Promise<string | undefined> {
    try {
      const response = await fetch(`${url}/v1/health`, { redirect: 'error', signal: AbortSignal.timeout(TAILNET_HEALTH_MS) })
      const health = hostHealthSchema.safeParse(await response.json())
      return health.success && isTailnetAddress(health.data.tailnetAddress) ? health.data.tailnetAddress : undefined
    } catch { return undefined }
  }
  /**
   * The row's Node | Rust control (ADR-0214; Owl only). Saves the host program for this host, and for a host Sotto started
   * that this computer is connected to, stops it and connects again over SSH: that launch starts the program chosen, and
   * sets or clears the host's `use-rust-host` marker. Any other host takes the program at its next launch from here; a host
   * this computer did not start keeps running what it runs until it next starts.
   */
  private async setRuntime(host: SavedHost, runtime: HostRuntime): Promise<void> {
    if (this.options.rustHostChoice !== true) throw new Error(t`Only Sotto Owl offers a choice of host program, and this Sotto leaves each host running what it runs. Nothing was changed.`)
    const before = this.status.get(host.id)
    // The same choice again restarts a host that still runs the other program, as one Owl turned to Rust before the choice.
    if ((host.runtime ?? 'node') === runtime && (before?.runningRuntime === undefined || before.runningRuntime === runtime)) return
    if ((host.runtime ?? 'node') !== runtime) {
      if (runtime === 'rust') host.runtime = 'rust'; else delete host.runtime
      await this.save()
      // An admin connection keeps the launcher it signed in with, which names the program chosen before.
      await this.admins.close(host.id)
      this.update(host.id, { runtime })
    }
    const status = this.status.get(host.id)
    if (status?.phase !== 'connected' || status.owned !== true || !this.live.has(host.id) || !this.reachable(host.id)) return
    this.update(host.id, { switchingRuntime: true })
    let stopped: boolean
    try {
      // Connect again over SSH first, as after Edit connection's save, since only a launch starts the program chosen.
      stopped = await this.press(host, connection => this.restartOnPurpose(host, () => this.stopOwnedHost(connection), done => !done, () => ({ edited: true })))
    } finally { this.update(host.id, { switchingRuntime: undefined }) }
    if (!stopped) throw new Error(runtime === 'rust'
      ? t`Rust is saved for ${{ host: host.name }}, but its host could not be restarted. It runs Rust from its next start.`
      : t`Node is saved for ${{ host: host.name }}, but its host could not be restarted. It runs Node from its next start.`)
  }
  /**
   * How Sotto connects (ADR-0053, Edit connection): the owner's choice, and the host's own tailnet connections setting,
   * set over the SSH connection or an admin connection so the press is the owner's consent to that Serve setting. The
   * choice is written first, so a drop the host's change causes reconnects the way the owner chose; a press that does not
   * reach the host puts it back, and nothing is changed.
   */
  private async setConnection(host: SavedHost, prefer: HostConnectionPreference): Promise<void> {
    if (!host.hostId) throw new Error(t`Connect to ${{ host: host.name }} over SSH once before choosing how Sotto connects. Nothing was changed.`)
    const before = this.tailnet.get(host.id).prefer
    const putBack = async (): Promise<void> => { await this.setTailnet(host.id, { prefer: before }).catch(() => undefined); this.emit() }
    let setting: HostTailnetSetting
    try {
      await this.setTailnet(host.id, { prefer })
      this.emit()
      setting = await this.press(host, async connection => {
        const answer = await hostTailnetSetting(connection, host.hostId!, prefer === 'tailnet')
        // Choosing the tailnet again is how the owner tries a Serve that failed for a reason since fixed on the host, such
        // as making the SSH account Tailscale's operator: the host does not try those again by itself.
        // The setting is set by then, so a retry that fails leaves the answer as it was rather than putting the choice back.
        return prefer === 'tailnet' && !answer.error && settingNote(answer) ? retryTailnetServe(connection, host.hostId!).catch(() => answer) : answer
      })
    } catch (error) {
      await putBack()
      if (error instanceof SignInStopped) throw error
      throw new Error(this.connectionNotChanged(host, error), { cause: error })
    }
    // The host's own sentence when it could not save its setting, which says nothing was changed.
    if (setting.error) { await putBack(); throw new Error(setting.error) }
    // A move to the tailnet under way ends first, there or back on SSH, so the choice acts on the connection the host is on
    // after it, as a restart does, rather than on a socket still opening beside the SSH one.
    let settled = this.live.get(host.id)
    while (settled?.moving) { await settled.moving.catch(() => false); settled = this.live.get(host.id) }
    const active = settled
    const connected = active !== undefined && this.status.get(host.id)?.phase === 'connected'
    if (prefer === 'ssh') {
      this.clearReturn(host.id)
      this.update(host.id, { tailnetNote: undefined })
      if (connected && active.via === 'tailnet' && host.enabled !== false) await this.reconnectOverSsh(host, active)
      return
    }
    const address = settingAddress(setting)
    if (address) await this.setTailnet(host.id, { address }).catch(() => undefined)
    this.emit()
    if (connected && active.via === 'ssh') await this.followTailnet(host, active, { setting })
  }
  /** Why How Sotto connects could not change, by what the host answered: busy, too old for the route, or refusing it. */
  private connectionNotChanged(host: SavedHost, error: unknown): string {
    if (error instanceof HostAdminRefused && error.status === 429) return t`The host on ${{ host: host.name }} is busy. Nothing was changed. Try again in a moment.`
    if (error instanceof HostAdminRefused && error.status === 400) {
      return t`The host on ${{ host: host.name }} can’t be reached over your tailnet until it is updated. Nothing was changed. Update the host on ${{ host: host.name }} from the Threads page, then try again.`
    }
    if (error instanceof HostAdminRefused) return t`The host on ${{ host: host.name }} refused the change. Nothing was changed. Check the host on ${{ host: host.name }}, then try again.`
    return t`How Sotto connects to ${{ host: host.name }} could not be changed. Nothing was changed. Check that ${{ host: host.name }} is reachable over SSH and its host is running, then try again.`
  }
  /** Stop host needs a live connection to a host this Sotto started; a discovered host is never stopped. */
  private requireOwnedConnection(host: SavedHost, reconnectingWill = false): void {
    // A host of another version leaves its SSH session open in the error phase for exactly this press.
    if (!reconnectingWill && (!this.live.has(host.id) || !this.reachable(host.id))) throw new Error(t`Connect to ${{ host: host.name }} before stopping its host.`)
    if (this.status.get(host.id)?.owned !== true) throw new Error(t`Sotto did not start the host on ${{ host: host.name }}, so it cannot stop it. Stop it on that machine.`)
  }
  /** The SSH connection a saved host's current connect signed in with, while it is open. */
  private onSsh(id: string): SshHostConnection | undefined {
    const active = this.live.get(id)
    // While the socket moves to the tailnet, the SSH connection it is leaving still carries presses.
    const owner = active?.ssh ? active : active?.from
    return owner?.ssh && !owner.sshClosed && !owner.closeWhenIdle ? owner.ssh : undefined
  }
  /**
   * Runs one press that needs the launch script or the host's administrative routes over what it goes over (ADR-0053):
   * the SSH connection when the host is on it, which opens nothing new, and otherwise the host's admin connection, opened
   * by the first press and shared until a minute after the last. An admin connection starts no host: one that is not
   * running fails the press.
   */
  private press<T>(host: SavedHost, press: (connection: PressConnection) => Promise<T>, admin: { readonly removeBoot?: boolean } = {}): Promise<T> {
    const ssh = this.onSsh(host.id)
    if (ssh) return this.overSsh(host.id, ssh, press)
    if (this.closed || !this.saved.includes(host)) return Promise.reject(new Error(t`${{ host: host.name }} is no longer saved. Nothing was changed.`))
    return this.admins.run({ id: host.id, route: this.route(host), hostId: host.hostId, ...admin }, async connection => { await this.writePendingGrant(host, connection); return press(connection) })
  }
  /**
   * The desktop grant a tailnet connection found missing, written over the next admin connection, the only place besides
   * the SSH connection it is written (ADR-0053, "Authority"). A failure leaves it for the next one.
   */
  private async writePendingGrant(host: SavedHost, connection: PressConnection): Promise<void> {
    if (!this.grantPending.has(host.id) || !host.clientId) return
    await connection.ensureDesktopAnswers(host.clientId, this.desktopHostId()).then(() => { this.grantPending.delete(host.id) }, () => undefined)
  }
  /** The same press, over a connection already open, opening none: undefined when the host has none. */
  private pressIfOpen<T>(host: SavedHost, press: (connection: PressConnection) => Promise<T>): Promise<T | undefined> {
    const ssh = this.onSsh(host.id)
    return ssh ? this.overSsh(host.id, ssh, press) : this.admins.runIfOpen(host.id, press)
  }
  /**
   * A press over the SSH connection a connect signed in with, counted on that connect so a move to the tailnet leaves the
   * connection open until the press ends, and closes it then.
   */
  private async overSsh<T>(id: string, ssh: SshHostConnection, press: (connection: PressConnection) => Promise<T>): Promise<T> {
    const active = this.live.get(id)
    const owner = active?.ssh === ssh ? active : active?.from?.ssh === ssh ? active.from : undefined
    if (owner) owner.presses = (owner.presses ?? 0) + 1
    try { return await press(ssh) }
    finally {
      if (owner) {
        owner.presses = (owner.presses ?? 1) - 1
        if (!owner.presses && owner.closeWhenIdle) { delete owner.closeWhenIdle; this.leaving.delete(owner); await owner.launcher?.disconnect().catch(() => undefined) }
      }
    }
  }
  /**
   * What an admin connection reports while it signs in: SSH's questions, which the window asks wherever the user is, and
   * Tailscale's approval, which the surface that asked for the press shows. The row's checklist step stays the socket's.
   */
  private adminSignIn(id: string, report: AdminSignInReport): void {
    const state = this.status.get(id)
    if (!state) return
    if (report.prompt !== undefined) { if (report.prompt) state.prompt = report.prompt; else delete state.prompt }
    if (report.approval !== undefined) { if (report.approval) state.tailscale = { waiting: true, ...(report.approval.url ? { url: report.approval.url } : {}) }; else delete state.tailscale }
    if (report.signingIn) state.adminSignIn = true; else if (report.signingIn === false) delete state.adminSignIn
    this.emit()
  }
  /** An answer to SSH's question goes to the connection that asked it: the admin connection's sign-in, or the connect's. */
  private answerPrompt(id: string, promptId: string, answer: string): void {
    if (!this.admins.answer(id, promptId, answer)) this.live.get(id)?.launcher?.answerPrompt(promptId, answer)
  }
  /** Whether the host's SSH session can reach it: connected, or kept open in the error phase for a host of another version. */
  private reachable(id: string): boolean {
    const status = this.status.get(id)
    return status?.phase === 'connected' || status?.phase === 'error' && status.owned === true
  }
  /** Asks the launch script to stop the host. False means it may still run. */
  private async stopOwnedHost(connection: PressConnection): Promise<boolean> {
    try { return await connection.stopHost() } catch { return false }
  }
  private notStopped(host: SavedHost): string { return t`The host on ${{ host: host.name }} could not be stopped and may still be running. Check it on that machine, then connect and try again.` }
  private async disconnect(id: string, keepRetry = false): Promise<void> {
    if (!keepRetry) { this.clearRetry(id); this.releaseHeld(id); await this.admins.close(id) }
    this.clearReturn(id)
    // A host the user sent away takes its threads with it, and shells nobody can reach must not stay open there (ADR-0183).
    const leaving = keepRetry ? undefined : this.saved.find(item => item.id === id)?.hostId
    if (leaving) this.options.onHostLeft?.(leaving)
    const active = this.live.get(id)
    this.live.delete(id)
    // A move to the tailnet under way still has the SSH connection it is leaving, which goes too.
    for (const item of [active, active?.from]) {
      if (!item) continue
      item.closing = true
      if (item.registeredHostId) { this.options.router.remove(item.registeredHostId); delete item.registeredHostId }
      await item.socket?.close()
      await item.launcher?.disconnect()
    }
    const status = this.status.get(id)
    if (status) { delete status.prompt; delete status.adminSignIn; delete status.error; delete status.owned; delete status.step; delete status.tailscale; delete status.fix; delete status.reason; delete status.checked; delete status.version
      delete status.bootStart; delete status.via; delete status.tailnetNote; delete status.phoneAccess; delete status.runningRuntime
      if (keepRetry && this.held.has(id)) { status.phase = 'connecting'; status.reconnecting = true }
      else { delete status.reconnecting; status.phase = 'disconnected' }
      this.emit() }
  }
  /**
   * Clears every pending retry first, including those for hosts whose connect failed and so are no longer
   * live: a retry that fired during the quit drain would spawn ssh and register with a disposed router.
   */
  async close(): Promise<void> {
    try {
      this.closed = true
      this.unsubscribeSetup?.(); this.unsubscribeProviderJob?.(); this.unsubscribeUpdates?.(); this.unsubscribePhones?.(); this.unsubscribeBoot?.()
      for (const id of [...this.retries.keys()]) this.clearRetry(id)
      for (const id of [...this.returns.keys()]) this.clearReturn(id)
      // A host still being added is cancelled as its dialog's Cancel would, and its connect is waited for, so
      // the quit drain does not end before its credential is cleared and its pairing revoked.
      if (this.adding) await this.cancelAdd(this.adding.id).catch(() => undefined)
      if (this.setupAttempt) await this.cancelAdd(this.setupAttempt.id).catch(() => undefined)
      await Promise.all([this.pendingAdd, this.pendingSetup])
      await Promise.allSettled([...this.live.keys()].map(id => this.disconnect(id)))
      await Promise.allSettled([...this.leaving].map(item => item.launcher?.disconnect())); this.leaving.clear()
      await this.admins.closeAll(); await this.writing; await this.tailnet.flush()
    } finally { await this.retainedDrafts.close() }
  }
}
