import { agentThreadPromptsSchema } from './threadPrompts'
import { agentThreadWordsSchema, THREAD_WORDS_QUERY } from './threadWords'
import { nextPromptEntriesSchema, nextPromptEntrySchema, type NextPromptEntry } from './nextPrompt'
import { tellWatcherAnswerSchema, watcherTellPushSchema, type WatcherTellPush } from './tellWatcher'
import { delegationRelayAskSchema, delegationRelayNewsSchema, delegationRemoteAskSchema, DELEGATION_REMOTE_CALLER_MAX, relayedRepliesSchema, type DelegationRelayAsk } from './delegationRelay'
import { COORDINATION_CHANGED_MAX, coordinationExchangeViewSchema, coordinationNewsSchema, type CoordinationExchangeView, type CoordinationNews } from './threadCoordination'
import { coordinationRelayAskSchema, coordinationRelayedRepliesSchema, coordinationRemoteAskSchema, type CoordinationRelayAsk, type CoordinationRelayedReply } from './threadCoordinationRelay'
import { z } from 'zod'
import { detachedRunsElsewhereSchema, runMarkSchema, type DetachedRunElsewhere } from './agentMonitoring'
import { watcherPhoneStateSchema, watcherPhoneSendSchema, watcherPhonePreviewSchema, watcherPhoneRemoveFollowupSchema, watcherPhoneAnswerSchema, watcherPhoneStopOutcomeSchema, watcherPhoneManageOutcomeSchema, type WatcherPhoneManageOutcome, watcherPhoneSetPermissionSchema, watcherPhoneWatchSchema, watcherPhoneOpenSchema, watcherPhoneCurrentSchema, type WatcherPhoneStopOutcome, type WatcherPhoneState } from './watcherPhone'
import { watcherHostControlSchema, watcherHostReadSchema, watcherHostProjectionSchema, watcherHostProgressSchema } from './watcherHost'
import { AGENT_IMAGE_MIME_TYPES, AGENT_MAX_FILE_BYTES, AGENT_MAX_VIDEO_BYTES, agentMimeTypeSchema, isVideoAttachment, agentAttachmentDimensionsSchema, agentAttachmentPreviewRequestSchema, agentThreadMediaRequestSchema, agentThreadMediaPartRequestSchema, attachmentDigestSchema, agentConfigurationSchema, agentCommandSchema, agentHostSnapshotSchema, agentStateSchema, agentThreadDetailDeltaSchema, agentThreadDetailResultSchema, type AgentMessage, type AgentModel, type AgentState, type AgentThread, type AgentThreadDetail, type AgentThreadDetailDelta } from './agents'
import { threadEventSchema, type StoredThreadEvent } from './threadEvents'
import type { KeptPartsShell } from './keptParts'
import { gitRefsRequestSchema } from './gitRefs'
import { gitChangedFilesRequestSchema } from './gitChangedFiles'
import { gitPullRequestListRequestSchema, gitPullRequestRequestSchema, pullRequestConfirmationRequestSchema, type GitPullRequestReadFailure } from './gitPullRequests'
import { hostFoldersRequestSchema } from './hostFolders'
import { fileLinkRequestSchema, fileListRequestSchema, fileRequestSchema, linkedFileRequestSchema } from './files'
import { gitReviewRequestSchema } from './gitChanges'
import { toolListRequestSchema } from './tools'
import { subagentAssignmentsRequestSchema, subagentPageRequestSchema } from './subagents'
import { antigravitySwarmImageRequestSchema, antigravitySwarmReadRequestSchema } from './antigravitySwarm'
import { desktopDefaultsSchema } from './desktopDefaults'
import { pluginAccountCopySchema, spendingReportsSchema, type SpendingReport } from './pluginAccountCopies'
import { projectSetupRequestSchema } from './workerMachine'
import { model3dHostBytesRequestSchema, model3dHostNewsSchema, model3dListRequestSchema, model3dRequestSchema, type Model3dHostNews } from './models3d'
import { soundHostBytesRequestSchema, soundHostNewsSchema, soundRequestSchema, type SoundHostNews } from './sounds'
import { DELEGATIONS_CHANGED_MAX } from './delegation'
import { PASTED_CODE_MAX } from './hostProviders'
import { opencodeHostCallSchema } from './opencodeSignIn'
import type { HeldProviders } from './heldProviders'
import { agentActivitySchema, type AgentActivity } from './agentActivity'
import { agentChangedThreadRecordsSchema, providerIdSchema, type AgentChangedThreadRecords, type AgentProviderMode, type ProviderClientUpdate, type ProviderId } from './agents'
import { usageLocalClearRequestSchema, usageLocalQuerySchema, usageProviderIdSchema } from './usageDashboard'
import { HOST_UPDATE_STEPS, type HostUpdateStep } from './hostUpdates'
import { hostBranchMoveRequestSchema } from './branchMoves'
import { hostThreadMoveRequestSchema } from './threadMoves'
import { checkQueueSchema, type CheckQueueEntry } from './checkQueue'
import { browserEventSchema, type BrowserEvent } from './browser'
import { hostBrowserFrameSchema, hostBrowserRequestSchema, type HostBrowserFrame } from './hostBrowser'

/**
 * Protocol version 1 is frozen (ADR-0025; every message is listed in docs/host-protocol.md). A later host
 * may add optional fields, a feature it lists in `features`, and push forms a client asks for by name in
 * hello's `accepts`; it never changes or removes what v1 already carries.
 * One exception, the Owl-only `to-dos` forms (ADR-0025, November 4 amendment).
 */
export const HOST_PROTOCOL_VERSION = 1 as const
export const LEGACY_VOICE_CONFIGURATION = {
  orbColor: 'teal', followupLimit: 5, speak: false, speechProvider: 'grok', speechVoice: 'F1',
  grokSpeechVoice: 'altair', wakeModelDirectory: '', wakeRuntimeDirectory: '',
} as const
export const MANAGEMENT_REMOVED = 'Voice control and thread management are no longer available. Your threads and drafts are kept. Use the thread composer to continue.'
/** What a host still running legacy thread management keeps doing until it is updated: reading, drafting and stopping. */
export const LEGACY_MANAGEMENT_ALLOWED_COMMANDS: ReadonlySet<string> = new Set(['select-thread', 'select-project', 'observe-threads', 'compose', 'save-thread-draft', 'interrupt'])
export const LEGACY_MANAGEMENT_UPDATE = 'This host still has thread management running. Its history and drafts are kept. Update the host from the Threads page before continuing.'

export function withoutVoiceConfiguration(value: object): Record<string, unknown> {
  const configuration = { ...value } as Record<string, unknown>
  for (const key of Object.keys(LEGACY_VOICE_CONFIGURATION)) delete configuration[key]
  return configuration
}

export function withoutLegacyManagement(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const state = { ...value } as Record<string, unknown>
  if (state.configuration && typeof state.configuration === 'object' && !Array.isArray(state.configuration)) {
    state.configuration = withoutVoiceConfiguration(state.configuration)
  }
  delete state.speech
  delete state.voice
  if (state.credentials && typeof state.credentials === 'object') {
    const credentials = { ...state.credentials } as Record<string, unknown>
    delete credentials.grokSpeech
    state.credentials = credentials
  }
  for (const key of ['assignments', 'queue', 'pendingRequest', 'contextSavedAt', 'coordinatorConversation']) delete state[key]
  return { ...state, composing: false }
}

export function managementCommandRefusal(command: { type: string; managed?: unknown; patch?: object }): string | null {
  if (['utterance', 'voice', 'voice-state', 'preview-voice', 'assign', 'unassign', 'pause', 'resume',
    'select-attention', 'next', 'later', 'pause-draft', 'resume-draft', 'cancel-request'].includes(command.type)) return MANAGEMENT_REMOVED
  if (command.type === 'create-thread' && command.managed === true) return MANAGEMENT_REMOVED
  if (command.type === 'configure' && Object.keys(command.patch ?? {}).some(key => key in LEGACY_VOICE_CONFIGURATION)) return MANAGEMENT_REMOVED
  return null
}
const legacyId = z.string().min(1).max(512)
const legacyText = z.string().max(20_000)
const legacyCommandSchema = z.union([
  z.object({ type: z.literal('utterance'), text: legacyText }).strict(),
  z.object({ type: z.literal('assign'), threadId: legacyId, instruction: legacyText.optional(), expectedDraftId: z.uuid().nullable().optional() }).strict(),
  z.object({ type: z.enum(['unassign', 'pause', 'resume']), threadId: legacyId, expectedDraftId: z.uuid().nullable().optional() }).strict(),
  z.object({ type: z.literal('select-attention'), itemId: legacyId }).strict(),
  z.object({ type: z.enum(['next', 'later', 'pause-draft', 'cancel-request']) }).strict(),
  z.object({ type: z.literal('resume-draft'), threadId: legacyId }).strict(),
  z.object({ type: z.literal('create-thread'), managed: z.boolean() }).passthrough().superRefine((command, context) => {
    const { managed, ...manual } = command
    void managed
    if (!agentCommandSchema.safeParse(manual).success) context.addIssue({ code: 'custom', message: 'Invalid thread creation.' })
  }),
  z.object({ type: z.literal('configure'), patch: agentConfigurationSchema.extend({
    orbColor: z.string(), followupLimit: z.number().int().min(0).max(100), speak: z.boolean(), speechProvider: z.enum(['grok', 'kokoro', 'natural', 'system']),
    speechVoice: z.string(), grokSpeechVoice: z.string(), wakeModelDirectory: z.string(), wakeRuntimeDirectory: z.string(),
  }).partial().strict() }).strict(),
])
export const protocolAgentCommandSchema = z.union([agentCommandSchema, legacyCommandSchema])
/** False-only creation is the inert spelling an older phone sends. */
export function commandFromProtocolV1(command: z.infer<typeof protocolAgentCommandSchema>) {
  if (managementCommandRefusal(command)) throw new Error(MANAGEMENT_REMOVED)
  if (command.type === 'create-thread' && 'managed' in command) {
    const { managed, ...manual } = command
    void managed
    return agentCommandSchema.parse(manual)
  }
  return agentCommandSchema.parse(command)
}
/**
 * The parts of a shell no phone reads, which a host leaves out of every shell it sends one: hello, a read, a command's
 * answer and each push (ADR-0025, November 10, 2026 amendment, #2392). A phone is a client the listener does not know as
 * a desktop and whose hello accepted `activity-summaries`, as every iPhone and Android build does and no desktop does. Each is optional on the wire, and no iPhone or
 * Android build has named any of them. A thread's skill lists, the drafts every thread holds and their save evidence, the
 * drafts a send made obsolete, and the provider clients' updates are the desktop's own. They were 131 KB of a 209 KB shell
 * on a host with many threads (`docs/perf/2026-11-10-phone-shell-parts.md`). A part a phone starts to read comes off this
 * list in the same change; `tests/unit/shared/phoneShellParts.test.ts` holds every part of a shell to one list or the other.
 */
export const PHONE_UNREAD_SHELL_PARTS = ['skillCatalogs', 'obsoleteDrafts', 'clientUpdates', 'threadDrafts', 'threadDraftPersistence'] as const satisfies readonly (keyof AgentState)[]
/** Retired account fields stay on v1's wire for desktops that still require them. */
export function shellForProtocolV1<T extends AgentState>(state: T) {
  return { ...state, membership: { status: 'beta' as const, label: '', expiresAt: null },
    assignments: [], queue: [], pendingRequest: '', speech: { id: 0, text: '' },
    voice: { status: 'off' as const, error: null, action: 'none' as const, revision: 0 },
    credentials: { ...state.credentials, grokSpeech: false },
    configuration: { ...state.configuration, ...LEGACY_VOICE_CONFIGURATION, membershipEndpoint: '' } }
}
/**
 * A shell as a client reads it. `host.modelsRevision` is sent only to a client that accepts
 * `model-catalog-revision`. The desktop's own client accepts it, and puts a catalog the host left out back
 * before it reads the shell, so it reads `modelsRevision` as optional and `host.models` stays required, as v1 has it.
 * `terminals` is always empty: the retired feature's list, sent only to a client whose hello still accepts it (ADR-0111).
 */
const hostClientShellSchema = agentStateSchema.extend({ clientCapabilities: z.object({ mayAnswer: z.boolean() }).optional(),
  terminals: z.tuple([]).optional(),
  watcher: watcherPhoneStateSchema.optional(),
  host: agentHostSnapshotSchema.extend({ modelsRevision: z.number().int().positive().optional() }) })
/** Older hosts carry retired fields; strip them before the strict domain schemas read them. */
export const protocolAgentStateSchema = z.preprocess(value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const state = withoutLegacyManagement(value) as Record<string, unknown>
  const assignments = (value as Record<string, unknown>).assignments
  state.legacyManagement = (value as Record<string, unknown>).legacyManagement === true || Array.isArray(assignments) && assignments.length > 0
  state.composing = (value as Record<string, unknown>).composing
  delete state.membership
  const configuration = state.configuration
  if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)) return state
  const current = { ...configuration } as Record<string, unknown>
  delete current.membershipEndpoint
  return { ...state, configuration: current }
}, hostClientShellSchema)
/**
 * The host features this build offers: parts of v1 beyond its base, which a client uses only when a
 * host lists them. `detail-delta`: a client that accepts it is sent what changed in an observed thread
 * (a `detail-delta` push) in place of the whole thread on every change. `git-refs`: the host answers the
 * `git-refs` request with a page of a thread's branches for the branch picker. `git-changed-files`: the
 * host answers the `git-changed-files` request with a thread's changed files for the commit dialog.
 * `git-pull-request`: the host answers the `git-pull-request` request with one of a thread's pull requests,
 * read through gh, for the Pull request surface and its dialogs. `git-pull-request-list`: the host answers the
 * `git-pull-request-list` request with the open pull requests of a thread's repository, read through gh on a press, for the
 * Pull request surface. `attachment-staging`: the host keeps an image a client
 * sends once and answers with its handle (`stage-attachment`), and hands a staged image back by digest
 * (`attachment-content`); drafts and commands carry the handle (ADR-0031). `host-folders`: the host answers the
 * `host-folders` request with one folder's subfolders on the host machine, for the Add project dialog's folder browser.
 * `provider-sign-in`: the host runs one of its providers' own sign-in for the client that asks, and answers the
 * `sign-in-start`, `sign-in-read`, `sign-in-code` and `sign-in-cancel` requests (ADR-0037). Only a headless host offers
 * it: the desktop's phone listener does not. `message-aliases`: event pages may carry
 * message-aliased only after the client explicitly accepts it; other clients read the repaired detail.
 * `client-updates`: the host's shell carries its client updates for the client to show, and the host takes the
 * `queue-client-updates` command, which updates its clients one at a time (ADR-0042, #480). Only a headless host offers
 * it, and a client shows a host's client updates only when the host lists it. `activity-summaries`: a client that
 * accepts it is sent every activity record in a detail, a detail delta and a `detail` answer as its activity summary
 * (`activitySummary`), without the output, text and diffs it would not show (#701).
 * `model-catalog-revision`: to a client that accepts it, every shell's `host` names its model catalog's revision
 * (`modelsRevision`) and carries `models` only when this connection has not yet been sent that revision whole
 * (ADR-0028, October 3 amendment). Every other client is sent the whole catalog in every shell.
 * `thread-files`: the host answers `thread-files` with a folder's entries in a thread's working copy and
 * `thread-file-preview` with one file's preview, for Files. `thread-changes`: the host answers `thread-changes` with a thread's
 * changed files as Git's status lists them and `thread-changes-review` with its Working tree or Branch changes comparison, for
 * Changes. `subagents`: the host answers `subagent-page` and `subagent-assignments` with a thread's agents, for Agents.
 * All six are reads, bounded as the desktop's own are (ADR-0025, October 5 amendment).
 * `thread-file-links`: the host answers `thread-file-link` with a Markdown file a thread's message links to, for the side panel, under
 * its Owl answer (ADR-0120, November 3 amendment). It reads the file and writes nothing.
 * `thread-linked-files`: the host answers `thread-linked-file` for a file a thread's message links to, under its own Owl answer
 * (ADR-0120, November 12 amendment): where it is, so Files can show it, its preview within Files' limits, or one 4 MiB part of
 * its bytes, which the desktop saves to its Downloads folder. It reads the file and writes nothing. Desktops only.
 * `answer-check`: an authorized client's `check-answer` freshly reads an exact native question and may
 * release its restart re-offer for a new user choice. Receipt reads and background publications never do this.
 * `atomic-send`: `send` may carry its selected thread's text and staged attachment handles in `draft`.
 * The host admits and sends that draft together, without a separate Compose request. A Compose save may also
 * carry `threadId` to retain its exact selected owner after Send. Neither field grants authority.
 * `draft-revisions`: targeted Compose and atomic Send accept stable draft IDs; recovery saves can
 * require an exact previous host revision. Socket save outcomes remain private to their caller.
 * `background-refresh`: `refresh-thread-worktree` takes `background`, a refresh the window made on its own, which asks
 * GitHub only as the host's timer would (#820). A client strips the field for a host that does not list it.
 * `watcher-work-settled`: the host's threads report their background work, monitoring and sub-agent counts, so a desktop's
 * Watcher can say when a finished turn's work has ended (ADR-0073). A host that does not list it reads as unknown, not idle.
 * `watcher-outcomes`: the host's exact operation reads carry each Watcher start's or send's outcome, its text-free result
 * reference and, once answered, that turn's reply (ADR-0073). A desktop asks for them; one whose host does not list it reads unknown.
 * `host-facts`: the host answers `host-facts` with its machine's host facts and how many of its threads are running a turn
 * (#1031). Numbers and the system's own name only. Only a desktop is offered it; one whose host does not list it reads unknown.
 * `watcher-muse`: the host takes Watcher requests from a desktop whose Watcher runs on Muse, whose identity names `muse` as
 * its provider (ADR-0079, #1039). It adds no request, field or push. A desktop whose Watcher is on Muse reads and directs
 * no thread on a host that does not list it, and says to update that host.
 * `thread-starts`: the host takes `continue-agent`, which continues one of a thread's agents as a thread of its own, and
 * `fork-thread`, which forks a thread at one of its replies (Fork from here), and
 * answers `start-handover` with the handover a thread that began from another goes with on its first message (#1028). Only
 * a host whose Owl answer turns them on lists it; a desktop refuses both for a host that does not.
 * `bring-changes-back`: the host takes `bring-changes-back`, which brings a thread's commits back to the branch of the
 * thread it began from, running Git on the host that holds both folders (#1030). Only a host whose Owl answer turns it on
 * lists it; a desktop refuses the command for a host that does not, and says to update it.
 * `pull-request-confirmation`: the host gives a **confirmation receipt** for one merge, close or auto-merge
 * (`pull-request-confirmation`), and refuses a `git-pull-request-action` of those three from any paired client that does
 * not carry one in `confirmation` (#1691, ADR-0027, October 28 amendment). A receipt counts once, for two minutes, for the
 * client it was given to and the exact thread, pull request, action and method, and for the head commit of the reading that
 * client shows, which it names by the `readId` each `git-pull-request` answer carries, and which `gh pr merge
 * --match-head-commit` holds GitHub to. The desktop asks for one only after the user
 * confirms in its window. Listed by every host that reads pull requests; the iPhone and Android clients send none of the
 * three presses.
 * `step-window`: to a client whose hello accepts it, the host sends each thread's detail from the message just before its
 * newest `STEP_WINDOW_STEPS` steps, with `earlierAvailable` and `earlierSteps`, the steps above the window (ADR-0194).
 * The window keeps its first message while the client observes the thread, so a working thread's window grows at its
 * end and never loses rows at its top; a delta leaves out a record or a message above it. `earlier-steps` moves the
 * window back by as many steps again, widening the thread's own window first (`load-earlier-messages`) when it holds no
 * more, as often as it takes, and answers with the thread from there at the revision the client may already hold. A window
 * that held no step yet is cut afresh when its steps arrive. A client that does not accept it is sent the thread's whole window,
 * as before.
 * `thread-prompts`: the host answers `thread-prompts` with every message the user sent before one, oldest first, from the
 * thread's store, and takes `load-earlier-messages` with `throughMessageId`, which widens the thread's window back to that
 * message, for the message scrubber (ADR-0109). Only a desktop is offered it. A desktop whose host does not list it marks
 * the messages the window holds, and sends no `throughMessageId`.
 * `owlets`: the host makes and changes owlets (ADR-0213), taking `create-owlet` and `set-owlet`: its Owl answer for Owlets is
 * on. A desktop offers a host as an owlet's home computer only when it lists it. A phone whose hello accepts it is sent the
 * owlets' threads and projects for its Owlets tab; a phone that does not is sent none of them, in its shell, its thread
 * records or a search.
 * `thread-words`: the host answers `thread-words` with the threads whose messages hold a search's words, from its thread
 * store, for Search threads (Zach's picks of November 19, 2026): the user's messages and the agents' replies, wake-ups
 * left out, each with a quote of its newest match. For a phone whose hello accepts it, its `settled-threads` search
 * then also finds the settled threads it holds back whose words match. Offered to every client of a host that keeps a
 * store; a client whose host does not list it searches what the thread's row says, as before.
 * `host-update`: the host updates itself when a desktop asks (ADR-0088): `host-update` runs one step of a host update on
 * the host, the way the launch script runs it over SSH, and `host-update-step` pushes say which step it is on to a client
 * that accepts the feature. Offered only to a client the launch script recorded as a desktop whose `remote-answer` policy
 * lets it answer, and only by a host Sotto started from a release's own layout.
 * `provider-opencode`: the host sends OpenCode's provider row, models, projects and threads to a client whose hello accepts
 * it, and leaves every one of them out of what it sends any other client, whose provider list may not know `opencode` and
 * would refuse a whole shell that names it (#1107, ADR-0087). A client that does not accept it reads, observes and
 * commands no OpenCode thread there.
 * `opencode-sign-in`: the host signs its own Sotto OpenCode in to model sources, and out of them, for the desktop that asks
 * (`opencode-sign-in`, #1107, ADR-0037). Only a headless host whose OpenCode runs offers it, and only to a desktop.
 * `activity-bodies`: a desktop that accepts it is sent every activity record in a detail, a detail delta and a `detail`
 * answer with each body over 2,048 UTF-8 bytes cut, its whole size named in the record's `cut`, and answers
 * `activity-body` with one whole record (ADR-0025, October 18 amendment). A client that accepts `activity-summaries` too
 * is sent summaries. Only a desktop is offered it, and the desktop's own phone listener never offers it.
 * `failure-seen`: every thread in error carries the host's name for its failure (`failureId`) and its recorded reason
 * (`failureReason`), one that some client has shown or Dismiss all named carries `failureSeen`, and the host takes
 * `dismiss-failures`, which names each thread with the failure its row showed (ADR-0092). A desktop sends Dismiss all
 * only to a host that lists it, and says to update any other whose threads it named.
 * `usage-muse-opencode`: Usage reads and refreshes may name Muse and OpenCode, and their rows come back (October 21, 2026,
 * ADR-0083). A desktop names neither to a host that does not list it, and a host reads and sends a desktop whose hello does
 * not accept it only the providers Usage counted before, since that desktop's strict schemas refuse a read naming another.
 * `usage-antigravity`: Usage reads and refreshes may name Antigravity, its rows come back, and a client row may be
 * Antigravity's own app (November 20, 2026, ADR-0083). Its limits came back too until November 21, 2026, when Sotto stopped
 * reading them under Google's terms (ADR-0212). A desktop names it to no host that does not list it, and a host
 * reads and sends a desktop whose hello does not accept it only the providers Usage counted before.
 * `usage-antigravity-no-limits`: the host has no Antigravity account-limits reader (ADR-0212, November 21, 2026
 * amendment; #2770). A desktop connected to a host with `usage-antigravity` but without this feature excludes
 * Antigravity from `usage-read` provider queries so an older host never runs its limits reader unasked.
 * `usage-background-refresh`: `usage-refresh` takes `background`, a refresh the desktop's Usage made on its own when it
 * opened, which a provider whose read is costly may answer from a reading of the last few minutes (#1456). Read again
 * never sends it. A desktop strips the field for a host that does not list it, which then reads that refresh afresh.
 * `watcher-phone-steer`: offered with `watcher-phone` on the Owl desktop's phone listener. A phone that accepts it may send
 * `watcher-phone-send` with `delivery: 'steer'`, which steers into Watcher's running turn, or queues the message to go next
 * when Watcher's provider takes no steer or the turn ended first; its page carries `current.steers` and `followups`, the
 * user's follow-ups waiting for Watcher; and `watcher-phone-remove-followup` takes one out of the queue (#1229).
 * `watcher-phone-photos`: offered with `watcher-phone` on a Watcher desktop's phone listener, where the host stages images.
 * A phone may add `images`, handles `stage-attachment` answered, to `watcher-phone-send`, with words or without; they go with
 * the message however it goes, now, as a steer or next. The page's messages carry their photos' markers, and
 * `watcher-phone-preview` answers one of them, as `preview` does for a thread the phone is shown (October 23, 2026).
 * `watcher-phone-files`: offered with `watcher-phone-photos` where the host also lists `file-staging`. A phone's
 * `watcher-phone-send` may then carry, in `images`, handles the last `stage-file-part` answered for files that are not
 * images, which reach Watcher as a thread's reply's files do (ADR-0131, October 28 amendment). Without it a non-image
 * handle is refused.
 * `client-update-outcomes`: offered with `client-updates`. The host's `check-client-updates` keeps what an update already
 * run said about a client while it still describes the client (the same version installed, the same release), so a
 * desktop may ask it to check afresh whatever its readings hold (ADR-0077, October 21 amendment). A host that does not
 * list it may set those findings aside when it checks.
 * `client-update-not-listed`: offered with `client-updates`. A client update's `failure` may be `not-listed`, when mise's
 * version list did not have the published version and Sotto could not install it (October 23 and 27, 2026). A desktop whose hello does
 * not accept it reads that failure as `installer`, since its strict schema refuses a value it does not know.
 * `agents-view`: the host offers the iPhone's Agents view (ADR-0103) and answers `thread-delegations` with what delegation's
 * record knows of each thread delegated below one thread, both levels: the delegating thread, the kind of work, when it
 * started, its outcome and the start of its brief, never a reply. A thread's sub-agents come from `subagents`. Only a host
 * whose Owl answer turns it on lists it; where delegation does not run, every thread reads as having none.
 * `branch-moves`: the host takes `branch-move`, which moves a committed branch between it and the desktop as a Git bundle in
 * chunks over this socket (ADR-0082, ADR-0105 decision 8): it reads a project's branch tips, takes a bundle into an incoming
 * ref of its own, or stages a thread's branch for the desktop to read. Only a host whose Owl answer turns on
 * `cross-machine-work` lists it, and only to a client the launch script recorded as a desktop.
 * `watcher-phone-machines`: offered with `watcher-phone` on the Owl desktop's phone listener while Work across machines is
 * on (#1032). A phone that accepts it is sent `machines` on its page, each machine with its working threads, its work
 * placed but not started and its load as last read, and may send `watcher-phone-read` with `machines: true`, which reads
 * the machines afresh before answering: when the user opens a machine's numbers or Watcher has placed work, never on a
 * timer.
 * `watcher-phone-composer`: offered with `watcher-phone-manage` on the Owl desktop's phone listener (Zach, October 31,
 * 2026). A phone that accepts it, with management, may send `watcher-phone-open` (Watcher's model, effort or speed; another
 * provider's model starts a new Watcher, as the desktop's chip does), `watcher-phone-new` (New Watcher), `watcher-phone-stop-turn`
 * (stops Watcher's own turn) and `watcher-phone-dismiss-handover`, each naming the current Watcher and each keeping its
 * outcome under its request ID as a management change does, and `watcher-phone-send` with `handover: true` while a handover
 * is offered. Every phone's page carries `current.speed`, `newWatcher`, `handoverOffered` and `replaced`; older phones ignore them.
 * `file-staging`: the host keeps an attached file that is not an image (ADR-0131), sent in parts with `stage-file-part`,
 * since a file in base64 can be larger than a frame. It keeps one upload per client in memory, drops it after two
 * minutes without a part or when the client leaves, checks the size and digest once the last part arrives, then answers
 * with the handle. Images still go by `stage-attachment`. Only a host whose Owl answer for `attach-any-file` is on lists
 * it; a desktop asks no other host to keep a file, and says to update it.
 * `video-staging`: listed only with `file-staging` (ADR-0131, November 9 amendment). `stage-file-part` takes a video, any
 * `video/` type, of up to 500 MiB in up to 63 parts. The host writes a video's parts to a file in its own store's folder
 * rather than memory and keeps that upload ten minutes after its last part, even once every socket of its client has
 * closed, so the client can carry on where it stopped. `file-upload-progress` names an upload and answers how many of its
 * parts the host holds, or null when it holds none, when the client starts again from part 0 under a new upload ID.
 * `provider-cursor`: as `provider-opencode`, for Cursor (ADR-0128). A host sends Cursor's provider row, models, projects and
 * threads only to a client whose hello accepts it, since a client from before Cursor reads provider IDs against a list
 * without `cursor` and would refuse a whole shell that names it.
 * `provider-deepseek`: as `provider-opencode`, for DeepSeek (ADR-0138, November 8 amendment). The desktop's phone
 * listener sends DeepSeek's provider row, models, projects and threads only to a client whose hello accepts it. A
 * headless host lists it too but holds the provider (`heldOnHost`), so it sends nothing of it to anyone.
 * `watcher-antigravity`: as `watcher-cursor`, for a desktop whose Watcher runs on Antigravity (ADR-0212).
 * `watcher-cursor`: as `watcher-muse`, for a desktop whose Watcher runs on Cursor, whose identity names `cursor` as its
 * provider (ADR-0128). It adds no request, field or push. A desktop whose Watcher is on Cursor reads and directs no thread
 * on a host that does not list it, and says to update that host.
 * `attachment-files`: the host hands a sent attached file's bytes to a client that reads its thread, for the iPhone's
 * Quick Look (ADR-0131, October 25 amendment). `attachment-file` names a thread, a message and an attachment, as `preview`
 * does, and a part: the host answers only for a file, never an image, that the message carries and its store keeps, at most
 * 8 MiB a part, and null otherwise. It takes the socket's preview guard, and the paired client has one such read at a time
 * across all its sockets. Only a host that lists `file-staging` lists it.
 * `project-origins`: the host answers `project-origins` with the GitHub repository each of its projects' `origin` remote
 * names, host, owner and name only, so a desktop placing a worker can find the same project on this machine (#1032). Only
 * a host whose Owl answer turns on Work across machines lists it, and only to a desktop; one that does not cannot be
 * matched by repository, and a start must name one of its projects instead.
 * `project-setup`: the host takes `project-setup`, which names a GitHub repository and a project title, and gives itself a
 * copy of that repository for a worker a desktop places there (#1690): a clone already in its usual projects folder becomes
 * a project and is brought up to date when nothing stands in the way, else the host clones the repository there. It
 * answers the project, how it was set up and whether it is current, or a refusal in plain words; it never prompts for a
 * password and removes nothing of the user's. Offered exactly where `project-origins` is; a desktop refuses a start on a
 * host without it that has no copy, and says to update it.
 * `project-git-init`: the host takes `gitInit` on `create-project` without `useExisting`, running `git init` in the folder
 * it makes before it adds the project, and removing that folder again when Git or the provider refuses (Watcher's
 * add_project, ADR-0073, November 12, 2026). Every host of this version lists it; a desktop refuses `gitInit` for a host
 * that does not, and says to update it.
 * `host-delegation`: the host runs delegation for its own threads (#1310), so a thread there may delegate to threads on
 * the same machine, and it takes `desktop-defaults`, the desktop's new-thread default and worker roles, which it keeps and
 * holds those threads to. Only a host whose Owl answer turns on Work across machines lists it, and only to a desktop the
 * launch script recorded. A host never told holds every delegated start to Ask for approval.
 * `delegation-views`: the host answers `delegation-views` and `delegation-brief` for its own threads as the desktop's
 * window reads this computer's (#1310): what one thread delegated and was sent, with each delegation's outcome and timing,
 * and the newest brief a delegated thread was sent, never a reply. A desktop whose hello accepts it is pushed
 * `delegations-changed`, naming the threads whose delegations changed, and reads those it shows again. Only a host that
 * runs delegation for its own threads lists it, where its Owl answer turns on Work across machines, and only to a desktop
 * the launch script recorded.
 * `thread-delete`: the host takes `preview-delete-thread` and `delete-thread` for one of its settled threads (ADR-0140),
 * from a client whose `remote-answer` policy lets it answer, since a deletion cannot be taken back. Only a host whose Owl
 * answer turns clearing on lists it; a desktop shows Delete thread… off for a host that does not, and says to update it.
 * `bring-changes-back`: the host takes `bring-changes-back`, which brings a thread's commits back to the branch of the
 * thread it began from, running Git on the host that holds both folders (#1030). Only a host whose Owl answer turns on
 * `cross-machine-work` lists it; a desktop refuses the command for a host that does not, and says to update it.
 * `delegation-relay`: a thread on the host may delegate to a thread on another machine through the desktop (#1316,
 * ADR-0105 decisions 1 and 6). The host pushes `delegation-relay-ask` to a desktop whose hello accepted the feature, and
 * that desktop answers it with `delegation-relay-answer`, under its own rules, and tells the host each outcome change with
 * `delegation-relay-news`. Only a host that runs delegation for its own threads lists it, where its Owl answer turns on
 * Work across machines, and only to a desktop the launch script recorded; a desktop accepts it only where its own Owl
 * answer turns Work across machines on. While no such desktop is connected, a start elsewhere is refused by name and
 * nothing is queued.
 * `delegation-relay-send`: with `delegation-relay`, the host may push a `send` ask, another brief to a thread one of its
 * threads delegated to through the desktop (#1316 part 2). Listed and accepted under the same conditions.
 * `delegation-remote`: the desktop may ask this host, with `delegation-remote-ask`, to start a delegated thread here for a
 * thread on another machine, send it briefs, read it and cancel it, admitted by this host's own delegation (#1316 part 2,
 * ADR-0105 decision 1). The host pushes `delegation-remote-news` to that desktop when an outcome changes. Only a host that
 * runs delegation for its own threads lists it, where its Owl answer turns on Work across machines, and only to a desktop
 * the launch script recorded; a desktop accepts it only where its own Owl answer turns Work across machines on.
 * `delegation-branch-starts`: a delegated start on another machine may begin from the delegating thread's branch, or be a
 * check (#1316 part 2). Both ways go through the desktop, which moves the branch, or a check's snapshot, over its own
 * connections first. To this host, `delegation-remote-ask` may carry `branch`, a move the desktop already landed in the
 * host's project, and `test_run` in its input, which waits in this host's own check queue; to a desktop whose hello
 * accepted the feature, the host pushes a relayed start with `from_my_branch`, `test_run` and `takenAt`. Listed with
 * `delegation-remote` and `delegation-relay`, on the same terms; a desktop accepts it with them.
 * `watcher-tell`: a thread on the host sends Watcher a message with `tell_watcher` (ADR-0073, amendment of November 2, 2026).
 * Watcher runs on a desktop, so the host pushes `watcher-tell-ask` to a recorded desktop whose hello accepted the feature, and
 * that desktop answers with `watcher-tell-answer`. With none connected, the thread is told nothing got through.
 * `watcher-ready`: a thread on the host sends Watcher its READY TO MERGE with `ready_to_merge` (#2229), the pull request
 * and head and no words, as a `watcher-tell-ask` whose ask is `ready` rather than words, answered the same way. Pushed only
 * to a desktop whose hello accepted `watcher-ready` as well as `watcher-tell`.
 * `watcher-check-stop`: a `stop_thread` the desktop's Watcher sends in `watcher-control` for a check still waiting in the
 * host's own queue (`watcher-check-queue`) takes it out (#1637): the host fails the waiting start as stopped, starts
 * nothing, and accepts the stop. A check whose turn has come is stopped as any thread is. Only a host that lists
 * `watcher-check-queue` lists it; a desktop facing a host without it leaves such a check to the user's Stop.
 * `check-queue-views`: the host pushes `check-queue`, its own check queue as its machine's panel and Tools › Agents show it
 * (#1312, fourth part), to a desktop whose hello accepted the feature: once after the hello, and again whenever the queue
 * changes. Each check is its ticket in the queue, whether it is Watcher's or a thread's, its thread and the thread that
 * asked once known, and the title, kind of work and provider that name it before its thread is made; never a brief, a
 * reply or a log. A thread the desktop is not sent is not named. Only a host that keeps a check queue lists it, where its
 * Owl answer turns on Work across machines, and only to a desktop the launch script recorded; a desktop accepts it only
 * where its own Owl answer turns Work across machines on. A desktop that does not accept it is pushed nothing.
 * `thread-move`: the host takes `thread-move`, which makes a thread moved here from another machine (#1178, ADR-0105
 * decision 7) in a new worktree from the branch the desktop moved here first, and sends it its first prompt, once per
 * move: the same move again answers the same thread. Its permission is held to what the host lets that desktop give.
 * Only where the host's Owl answer turns on Work across machines, to a client the launch script recorded as a desktop.
 * `thread-move-source`: the host also lets one of its own threads be a move's source (#1178 part 3): `thread-move` takes
 * `hold`, `handover`, `settle` and `release` for it, on the same terms as `thread-move`. `thread-move-keep`: the host takes
 * `keep`, which calls off a move it was asked to start, fencing its ID and stopping and settling any thread it made for it
 * (#1178 part 4), on the same terms.
 * `changed-thread-records`: to a client that accepts it, each shell push carries `threads`, the thread records that changed
 * since the last shell push written to that connection, with the state's own `host.threads` empty (#996, ADR-0028's
 * October 30 amendment). Hello, a `shell` read and a command's answer still carry every record; a `shell` read makes the
 * next push list every record. Every listener lists it, to desktops and phones alike.
 * `command-changed-thread-records`: to a client that accepts it beside `changed-thread-records`, a command's answer carries
 * `threadRecords`, the same changed thread records measured from the last shell push or seeded answer written to that
 * connection, with the answer's own `host.threads` empty. It moves nothing, so the next push carries the same changes
 * (ADR-0028, November 2 amendment). Every listener lists it; the iPhone is the only client that accepts it.
 * `thread-media`: the host keeps the pictures its agents made or looked at and answers `thread-media` for a handle an
 * activity record carries (ADR-0170). Listed only while its `inline-media` Owl feature is on.
 * `thread-media-video`: the host finds the pictures and videos its threads' turns write and answers `thread-media-part`
 * for a video an activity record names (ADR-0170, part 4): one 8 MiB part of it, read from the file it names while that
 * is still the file, and null otherwise. It takes the socket's preview guard, as `thread-media` does. Listed with
 * `thread-media`.
 * `thread-media-edge`: a client whose hello accepts it may name `edge`, one of `HOST_PICTURE_EDGES`, in `thread-media` and
 * `preview`, and is answered a copy of the picture no larger than that on its longest side, made with the host's own image
 * tools and kept within its thumbnails' budget in bytes (ADR-0170, November 10 amendment). A picture already that small, a
 * GIF, and one the tools cannot read are answered whole. A request without `edge` is answered whole, as before; one with
 * it from a client that did not accept the feature is refused. Listed only by a host that can make the copy: the desktop's
 * phone listener with Electron's image tools, and a headless host with its picture worker (ADR-0203).
 * `next-prompts`: the host builds its threads' next prompts (ADR-0132, ADR-0173) and pushes them to a desktop whose hello
 * accepted it, once that desktop says with `next-prompts-wanted` that it wants them: every one held then as `next-prompts`,
 * and each change after as `next-prompt`. It asks its providers only while a desktop wants them. Listed only while its
 * `next-prompt` Owl feature is on, and only to desktops.
 * `browser`: Sotto's browser for the host's own threads, in the host's Chromium (ADR-0198). A desktop whose hello accepted
 * it lists, opens, drives, shares and watches the host's pages with `browser`, and hears `browser` and `browser-frame`
 * pushes. Answering a waiting request needs a desktop that may answer; the rest needs a desktop. Listed only while the
 * host's `paired-host-browser` and `quiet-browser` Owl features are on, and only to desktops.
 * `plugin-github-sign-in`: the host answers `plugin-github-sign-in` with who the `gh` command on the host's machine is
 * signed in to github.com as, which is the account its own threads' plugin tools act as (ADR-0205). A name and never a
 * token. Listed only while the host's `plugins` Owl feature is on, and only to a desktop the launch script recorded.
 * `plugin-mail-copies`: the host keeps a copy of a mail account, with its address, and its own threads read that
 * account, each asking the user once (ADR-0205, decision 8). A host that lists `plugin-account-copies` and not this
 * is from before it could, and is sent no mail account. Listed as `plugin-account-copies` is, to the same desktops.
 * `plugin-meshy-copies`: the host keeps a copy of a Meshy account, with its Ask before each switch and its monthly
 * limit, and lists both back (ADR-0141, ADR-0205). A host from before it could would refuse one, so it is sent none.
 * Listed as `plugin-account-copies` is, to the same desktops.
 * `plugin-elevenlabs-copies`: the same for an ElevenLabs account (ADR-0205, the plugins plan's slice 12), its limit in
 * whole US dollars. Listed as `plugin-account-copies` is, to the same desktops.
 * `plugin-meshy-spending`: one monthly limit for a Meshy account wherever it is (ADR-0205). A desktop whose hello accepts
 * it sends `plugin-meshy-spending` on connecting and whenever what it counts changes or its month turns: for each of its
 * Meshy accounts, the credits spent this month on itself and on every other host, by the desktop's month. The host keeps
 * what it is told of the copies that desktop sent, and nothing of any other, and answers with its own credits for each
 * of them; it pushes `plugin-meshy-spending` with those to the desktop when its own count changes or its month turns.
 * Each side counts its own and adds what it last heard. Offered only alongside `plugin-meshy-copies`, to the same
 * desktops; a host or desktop without it is sent and told nothing of spending.
 * `plugin-elevenlabs-spending`: the same for an ElevenLabs account (the plugins plan's slice 12, part 4a), with
 * `plugin-elevenlabs-spending` in place of `plugin-meshy-spending` both ways and the same reports, each count in whole US
 * cents rather than credits: each side's own sum of dollars is rounded up to the cent, so the limit is never
 * under-counted. Offered only alongside `plugin-elevenlabs-copies`, to the same desktops. The host's threads make sounds
 * with the copy, and each sound's `sound` visual reaches only a desktop that accepts `plugin-elevenlabs-sounds`.
 * `plugin-elevenlabs-sounds`: a recorded desktop shows the host's sounds in their threads (the plugins plan's slice 12,
 * part 4b). To a desktop whose hello accepts it, a thread's detail keeps each `sound` visual, a sound's line, beside any
 * `3d-model` visual `plugin-meshy-models` keeps, and loses every other visual as before; a phone or any other client is
 * sent its words. The desktop reads `plugin-elevenlabs-sound` (one sound's view) and `plugin-elevenlabs-sound-bytes` (its
 * MP3, in parts of `SOUND_HOST_PART_BYTES`, at most `SOUND_BYTES_MAX` in all, each with the SHA-256 of the whole, from a
 * file the host checked as the desktop checks its own: by its record's name, inside the thread's working folder, an MP3).
 * The host pushes `plugin-elevenlabs-sounds` with a sound's view, and its thread by the host's ID, as its record changes.
 * Everything names a sound by the host's ID and its file by its name, never a path. Offered only alongside
 * `plugin-elevenlabs-copies`, to the same desktops; a desktop is told an older host apart by its absence, and that
 * host's sound lines reach it as their words.
 * `plugin-meshy-models`: a recorded desktop shows the host's 3D models (the Meshy plan's ticket 6, part 2). To a desktop
 * whose hello accepts it, a thread's detail keeps each `3d-model` visual, a 3D model's line, and loses every other visual
 * as before; any other client is sent none but a phone that accepts `plugin-meshy-phone`. The desktop reads `plugin-meshy-models` (every 3D model being made
 * or done, newest first, or one thread's), `plugin-meshy-model` (one 3D model's view), `plugin-meshy-model-bytes` (its GLB,
 * its still picture or its shape, in parts of `MODEL_3D_HOST_PART_BYTES`, at most `MODEL_3D_HOST_BYTES_MAX` in all, from
 * a file the host checked as the desktop checks its own) and `plugin-meshy-model-remove` (the record of one whose files
 * the host finds gone; never a file). The host pushes `plugin-meshy-models` with a 3D model's view as it changes and the
 * IDs of records that went. Everything names a 3D model by the host's ID and a file by its name, never a path. Offered
 * only alongside `plugin-meshy-copies`, to the same desktops; a desktop is told an older host apart by its absence.
 * `watcher-progress`: to a desktop whose hello accepts it beside `watcher-reads`, a Watcher projection that differs from
 * the last one written to that connection, pushed or answered to a `watcher-read`, only in its progress goes as a
 * **progress push** (`watcher-progress`): the progress entries that changed and the targets that went, with the revision
 * they apply to and the new one, in place of `watcher-state` with every request and operation again (ADR-0073, November 10,
 * 2026 amendment). The desktop puts them into the projection it holds; one that holds another revision lets it go and its
 * Watcher reads the projection again. Offered wherever `watcher-reads` is, to recorded desktops only.
 * `kept-parts`: to a client that accepts it beside `changed-thread-records`, a shell push whose thread records are measured
 * from the last push written to that connection leaves out each part, at the state's top and in its `host` but the threads
 * and the catalog's fields, that holds what that push held, and names it in `kept` and `host.kept` (ADR-0028, November 10
 * amendment). The client puts each back from the push it applied last before anything reads the shell. Hello, a `shell`
 * read and a command's answer carry every part and move nothing. Every listener lists it, to desktops and phones alike.
 * `watcher-phone-parts`: to a phone that accepts it beside `watcher-phone` and `kept-parts`, a shell push whose `watcher`
 * page changed since the last push written to that connection leaves out each unchanged Watcher sub-part and names it in
 * `watcher.kept`, and sends a changed `conversation` as `watcher.conversationDelta` (`dropHead`, `keep`, optional
 * `appendLastText`, `tail`, `earlierAvailable`, `revision`) whenever it shares messages with the last push. Offered only
 * where `watcher-phone` is, on the desktop's phone listener; hello and every request answer still carry the whole page.
 * `watcher-phone-receipt-deltas`: to a phone that accepts it beside `watcher-phone-parts`, a shell push whose `watcher`
 * `receiptGroups` changed sends `watcher.receiptGroupsDelta` (`dropHead`, `keep`, optional sparse `replaced`, `tail`)
 * instead of resending the entire `receiptGroups` array. Older phones without it continue to receive `receiptGroups` whole.
 * `watcher-phone-machines-read`: to a phone that accepts it beside `watcher-phone-machines`, `watcher-phone-read` with
 * `machines: true` answers with `{ status: 'ok', machines }` instead of resending the full `WatcherPhoneState`. Older
 * phones without it continue to receive `{ status: 'ok', state }`.
 * `plugin-meshy-phone`: a phone shows its threads' 3D models (the Meshy plan's ticket 7). To a phone whose hello accepts
 * it, a thread's detail keeps each `3d-model` visual, as `plugin-meshy-models` keeps it for a desktop. The phone reads
 * `plugin-meshy-model` (one 3D model's view) and `plugin-meshy-model-bytes` (its still picture, or its USDZ when the user
 * opens it, in the same parts from a file checked the same way, whole as a USDZ), and is pushed `plugin-meshy-models`
 * with a 3D model's view as it changes, in a thread it is shown, and the IDs of records that went. It reads
 * `plugin-meshy-models` for one such thread's 3D models, with their words and when each was asked for, never every
 * thread's, and removes none. Listed by a listener that keeps 3D models, the desktop's phone listener and a headless host
 * with its Meshy copies, and served only to a client that listener counts as a phone (Bug Bot on #2622, N5); host
 * protocol version 1 is unchanged, so an older phone, which does not accept it, is sent the words alone.
 * `thread-coordination-views`: the host answers `coordination-views` and `coordination-reply` for its own parent threads
 * as the desktop's window reads this computer's (ADR-0216, Slice 3): sent and received peer coordination exchanges, with
 * reply text fetched only on demand. A desktop whose hello accepts it is pushed `coordination-changed`, naming the threads
 * whose coordination views changed. Listed only while the host's `parent-thread-coordination` Owl feature is on, and only
 * to a desktop the launch script recorded; a desktop accepts it only while its own `parent-thread-coordination` Owl feature is on.
 * `thread-coordination-relay`: parent threads on this host and on other machines coordinate through the desktop relay
 * (ADR-0216, Slice 3): the desktop asks this host with `coordination-remote-ask` and receives `coordination-remote-news`,
 * and this host pushes `coordination-relay-ask` to a recorded desktop whose hello accepted the feature, which answers with
 * `coordination-relay-answer` and sends outcomes with `coordination-relay-news`. Target hosts enforce ADR-0004 permission
 * ceilings, hop limits, and direct-user-work guards on every send. Listed and accepted under the same Owl-only conditions.
 */
export const HOST_FEATURES = ['client-liveness', 'message-aliases', 'detail-delta', 'git-refs', 'git-changed-files', 'git-pull-request', 'git-pull-request-list', 'attachment-staging', 'host-folders', 'provider-sign-in', 'client-updates', 'activity-summaries', 'model-catalog-revision', 'thread-files', 'thread-file-links', 'thread-linked-files', 'thread-changes', 'subagents', 'answer-receipts', 'answer-check', 'atomic-send', 'draft-revisions', 'background-refresh', 'pull-request-babysit', 'watcher-control', 'watcher-reads', 'usage-dashboard', 'watcher-phone', 'watcher-phone-stop-all', 'watcher-phone-manage', 'watcher-standing-watch', 'usage-history', 'watcher-work-settled', 'watcher-outcomes', 'host-facts', 'watcher-muse', 'thread-starts', 'host-update', 'provider-opencode', 'opencode-sign-in', 'activity-bodies', 'failure-seen', 'watcher-phone-steer', 'usage-muse-opencode', 'client-update-outcomes', 'pull-request-view', 'agents-view', 'provider-cursor', 'watcher-cursor', 'watcher-antigravity', 'usage-background-refresh', 'client-update-not-listed', 'thread-prompts', 'file-staging', 'watcher-phone-photos', 'attachment-files', 'project-origins', 'watcher-phone-machines', 'host-delegation', 'thread-delete', 'delegation-views', 'branch-moves', 'bring-changes-back', 'delegation-relay', 'watcher-check-queue', 'watcher-check-stop', 'check-queue-views', 'project-setup', 'delegation-relay-send', 'delegation-remote', 'delegation-branch-starts', 'watcher-phone-files', 'pull-request-confirmation', 'watcher-new-owner', 'thread-move', 'worker-swarms', 'every-agent-picture', 'thread-move-source', 'thread-move-keep', 'changed-thread-records', 'thread-media', 'thread-media-video', 'next-prompts', 'watcher-phone-composer', 'watcher-phone-settings-later', 'reply-thread-records', 'provider-mode-lists', 'settled-threads-on-request', 'usable-models', 'watcher-tell', 'command-changed-thread-records', 'step-window', 'thread-snooze', 'watcher-ready', 'browser', 'provider-deepseek', 'video-staging', 'thread-media-edge', 'provider-hermes', 'provider-antigravity', 'project-git-init', 'plugin-account-copies', 'plugin-github-sign-in', 'plugin-mail-copies', 'plugin-meshy-copies', 'watcher-progress', 'kept-parts', 'plugin-meshy-spending', 'plugin-meshy-models', 'plugin-meshy-phone', 'plugin-elevenlabs-copies', 'plugin-elevenlabs-spending', 'plugin-elevenlabs-sounds', 'thread-words', 'usage-antigravity', 'usage-antigravity-no-limits', 'detail-read-held', 'detached-runs-elsewhere', 'owlets', 'settle-worktree-cleanup', 'watcher-phone-parts', 'watcher-phone-receipt-deltas', 'watcher-phone-machines-read', 'thread-coordination-views', 'thread-coordination-relay', 'antigravity-swarm-board'] as const
export type HostFeature = typeof HOST_FEATURES[number]
/**
 * The features a headless host's tailnet listener offers only to a client the launch script recorded as a desktop
 * (ADR-0053). Its health lists them; a phone's hello does not, and their requests are refused for a phone.
 */
export const HOST_DESKTOP_FEATURES: readonly HostFeature[] = ['detached-runs-elsewhere', 'thread-file-links', 'thread-linked-files', 'provider-sign-in', 'client-updates', 'client-update-outcomes', 'client-update-not-listed', 'watcher-control', 'watcher-reads', 'watcher-standing-watch', 'watcher-work-settled', 'watcher-outcomes', 'host-facts', 'watcher-muse', 'watcher-cursor', 'watcher-antigravity', 'host-update', 'opencode-sign-in', 'activity-bodies', 'thread-prompts', 'project-origins', 'host-delegation', 'delegation-views', 'branch-moves', 'delegation-relay', 'check-queue-views', 'project-setup', 'delegation-relay-send', 'delegation-remote', 'delegation-branch-starts', 'watcher-new-owner', 'thread-move', 'worker-swarms', 'every-agent-picture', 'thread-move-source', 'thread-move-keep', 'next-prompts', 'watcher-tell', 'watcher-ready', 'browser', 'plugin-account-copies', 'plugin-github-sign-in', 'plugin-mail-copies', 'plugin-meshy-copies', 'watcher-progress', 'plugin-meshy-spending', 'plugin-meshy-models', 'plugin-elevenlabs-copies', 'plugin-elevenlabs-spending', 'plugin-elevenlabs-sounds', 'detail-read-held', 'thread-coordination-views', 'thread-coordination-relay', 'antigravity-swarm-board']
/**
 * The providers a host sends only to a client whose hello accepts their feature (#1107, ADR-0087). A desktop or phone from
 * before a provider joined Sotto reads provider IDs against a list without it, and refuses a whole shell that names one, so
 * the host leaves the provider's rows, models, projects and threads out of what it sends that client.
 */
export const PROVIDER_HOST_FEATURES = { opencode: 'provider-opencode', cursor: 'provider-cursor', deepseek: 'provider-deepseek', hermes: 'provider-hermes', antigravity: 'provider-antigravity' } as const satisfies Partial<Record<ProviderId, HostFeature>>
/** The providers a client's hello does not accept the feature of, which the host leaves out of everything it sends it. */
export function providersUnknownTo(accepts: readonly string[] | undefined): HeldProviders {
  return new Set((Object.entries(PROVIDER_HOST_FEATURES) as [ProviderId, HostFeature][]).filter(([, feature]) => !accepts?.includes(feature)).map(([provider]) => provider))
}
/**
 * What a desktop may ask of a host that updates itself (ADR-0088): download and check a release's archive, install it
 * beside the running version, restart into it, cancel its own download, or read how the last restart went. The client
 * names a version, and for `install` the archive's name and checksum `fetch` answered; never a URL, a path or any code.
 */
export const HOST_UPDATE_REQUEST_ACTIONS = ['fetch', 'install', 'restart', 'cancel', 'outcome'] as const
export type HostUpdateRequestAction = typeof HOST_UPDATE_REQUEST_ACTIONS[number]
/**
 * A client update as a client that does not accept `client-updates` can read it: the mise channel, which such a client
 * does not know, reads as one it will not drive, and a client waiting in the update line reads as not started. Every
 * other field it does not know is optional and ignored.
 */
export function clientUpdateForOlderClient(update: ProviderClientUpdate): ProviderClientUpdate {
  return clientUpdateWithoutNotListed({ ...update, ...(update.channel === 'mise' ? { channel: 'unknown' as const } : {}), ...(update.state === 'queued' ? { state: 'idle' as const } : {}) })
}
/** A client update as a client that does not accept `client-update-not-listed` reads it: that failure as the installer's. */
export function clientUpdateWithoutNotListed(update: ProviderClientUpdate): ProviderClientUpdate {
  return update.failure === 'not-listed' ? { ...update, failure: 'installer' } : update
}
/**
 * An activity record as a summary row reads it, for a client that accepts `activity-summaries` (#701): what it is, how
 * it went, how long it took, the command it ran and the files it changed. Its output, text, error, folder, diffs, plan,
 * agents and context stay on the host. It is still an activity record under the same schema, with the same ID and
 * sequence, so a delta of summaries applies to a detail of summaries exactly as a delta of whole records does.
 */
export function activitySummary(record: AgentActivity): AgentActivity {
  return {
    id: record.id, turnId: record.turnId, sequence: record.sequence, kind: record.kind, status: record.status, title: record.title,
    ...(record.command !== undefined ? { command: record.command } : {}),
    ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
    ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
    ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
    ...(record.changes !== undefined ? { changes: record.changes.map(change => ({ path: change.path, kind: change.kind })) } : {}),
    // A picture's handle is small and says nothing of its content; the bytes are read with `thread-media` (ADR-0170).
    ...(record.media !== undefined ? { media: record.media } : {}),
    ...(record.generates !== undefined ? { generates: record.generates } : {}),
  }
}
/** The kinds of visual a reader is sent whole; every other visual is stripped. */
type KeptVisuals = readonly string[]
/**
 * A message without the visual Sotto drew for it (ADR-0056): its text, the visual's words, stands in. A visual of a
 * kind `keep` names stays.
 */
function withoutVisual(message: AgentMessage, keep?: KeptVisuals): AgentMessage {
  if (!('visual' in message) || message.visual !== undefined && keep?.includes(message.visual.kind) === true) return message
  const { visual, ...rest } = message
  void visual
  return rest
}
/** Whether a message carries a visual a reader keeping only `keep`'s kinds is not sent. */
const strippedVisual = (message: AgentMessage, keep?: KeptVisuals): boolean => 'visual' in message && (message.visual === undefined || keep?.includes(message.visual.kind) !== true)
/**
 * A thread's detail as a socket client is sent it: every visual message keeps its text and loses its `visual`, so the
 * iPhone shows a visual's explanation and the line saying the drawing is on the computer (ADR-0056). The same detail
 * when it holds no visual. `keep` names the kinds a reader is sent whole: a 3D model's line, to a desktop whose hello
 * accepted `plugin-meshy-models` or a phone whose hello accepted `plugin-meshy-phone`, and a sound's line, to a desktop
 * whose hello accepted `plugin-elevenlabs-sounds`.
 */
export function detailWithoutVisuals(detail: AgentThreadDetail, keep?: KeptVisuals): AgentThreadDetail {
  return detail.messages.some(message => strippedVisual(message, keep)) ? { ...detail, messages: detail.messages.map(message => withoutVisual(message, keep)) } : detail
}
/** The same for a detail delta: a whole message it carries loses its `visual`. Its revisions are unchanged, so it still applies. */
export function deltaWithoutVisuals(delta: AgentThreadDetailDelta, keep?: KeptVisuals): AgentThreadDetailDelta {
  return delta.messageDeltas.some(item => 'message' in item && strippedVisual(item.message, keep))
    ? { ...delta, messageDeltas: delta.messageDeltas.map(item => 'message' in item ? { message: withoutVisual(item.message, keep) } : item) } : delta
}
/** A thread's detail with each activity record as its summary. Messages, revision and the rest are the detail's own. */
export function detailWithActivitySummaries(detail: AgentThreadDetail): AgentThreadDetail {
  return detail.activities === undefined ? detail : { ...detail, activities: detail.activities.map(activitySummary) }
}
/** A detail delta with each record it carries as its summary. Removals and the revisions are unchanged, so it still applies. */
export function deltaWithActivitySummaries(delta: AgentThreadDetailDelta): AgentThreadDetailDelta {
  return delta.activityDeltas.length === 0 ? delta
    : { ...delta, activityDeltas: delta.activityDeltas.map(item => 'record' in item ? { record: activitySummary(item.record) } : item) }
}
/**
 * Whether a host's Sotto version is later than this client's, by release number. A version that cannot
 * be read, such as a host from before v1 froze that advertises none, is never newer.
 */
export function hostIsNewer(hostVersion: string | undefined, clientVersion: string): boolean {
  return compareSottoVersions(hostVersion, clientVersion) === 1
}
/**
 * Whether a host's Sotto version is earlier than this client's, by release number: the host needs an update
 * (ADR-0040). A version that cannot be read is never older, so nothing is offered for a host that says nothing.
 */
export function hostIsOlder(hostVersion: string | undefined, clientVersion: string): boolean {
  return compareSottoVersions(hostVersion, clientVersion) === -1
}
/** -1, 0 or 1 by release number; null when either side is not a release number. */
function compareSottoVersions(hostVersion: string | undefined, clientVersion: string): -1 | 0 | 1 | null {
  const parts = (version: string): number[] | null => {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
  }
  const host = hostVersion === undefined ? null : parts(hostVersion), client = parts(clientVersion)
  if (!host || !client) return null
  for (let index = 0; index < 3; index += 1) if (host[index] !== client[index]) return host[index]! > client[index]! ? 1 : -1
  return 0
}
/**
 * What a client says when a host speaks a version of the protocol it cannot use: a host from before v1
 * froze, or one of another Sotto version sending what this client cannot read. The host keeps running,
 * so nothing on it is lost. The last sentence is the way out, and it depends on which side is behind:
 * Connect starts whatever is in the host installation folder, so an older host needs this computer's
 * version put there before it is stopped, and a newer one needs this computer updated instead.
 * `owned` says whether Sotto started the host, and so whether Stop host is there to press. `newer` is whether the host
 * is ahead, by release number unless the caller orders Owl builds too.
 */
export function hostVersionMismatch(clientVersion: string, hostVersion: string | undefined, owned: boolean, newer = hostIsNewer(hostVersion, clientVersion)): string {
  if (newer) return 'This host is running a newer version of Sotto than this computer. Nothing on the host was lost. Update Sotto on this computer, then connect again.'
  const stop = owned ? 'press Stop host' : 'stop the host on that machine'
  // A host that said which older Sotto it runs is offered an update on the Threads page (ADR-0040).
  const update = hostIsOlder(hostVersion, clientVersion) ? 'Update it from the Threads page, or put' : 'Put'
  return `This host is running a different version of Sotto. Nothing on the host was lost. ${update} the Sotto ${clientVersion} host in its installation folder, ${stop}, then connect again.`
}
export const HOST_MAX_FRAME_BYTES = 16 * 1024 * 1024
export const HOST_EVENT_PAGE_SIZE = 256
const id = z.string().min(1).max(512)
/** Evidence of acceptance of one exact answer attempt; never the question or answer text. */
export const hostAnswerTargetSchema = z.object({ threadId: id, providerId: providerIdSchema, requestId: id,
  questionsDigest: z.string().regex(/^[a-f0-9]{64}$/u) }).strict()
export type HostAnswerTarget = z.infer<typeof hostAnswerTargetSchema>
/**
 * Feature names are read leniently, so a name this build does not know is ignored rather than refused. The list holds
 * many more than any build lists: a host whose list went past an older cap of 64 was read as another version of Sotto
 * (October 30, 2026), and a later host lists names this build has never heard of.
 */
export const HOST_FEATURE_LIST_MAX = 512
const featureList = z.array(z.string().min(1).max(64)).max(HOST_FEATURE_LIST_MAX)
const sottoVersion = z.string().min(1).max(64)
const base = { v: z.literal(1), id, session: z.string().min(1).max(2048) }
/** An image as it crosses the socket: base64 inside one frame, at most 10 MiB of bytes. */
const imageData = z.string().max(Math.ceil(10 * 1024 * 1024 / 3) * 4).regex(/^[A-Za-z0-9+/]*={0,2}$/u)
export const hostAttachmentSchema = z.object({ name: z.string().trim().min(1).max(255), mimeType: z.enum(AGENT_IMAGE_MIME_TYPES), data: imageData,
  dimensions: agentAttachmentDimensionsSchema.optional() }).strict()
export const hostAttachmentContentSchema = z.object({ mimeType: z.enum(AGENT_IMAGE_MIME_TYPES), data: imageData }).strict().nullable()
/** The raw bytes one `stage-file-part` carries at most: about 11.2 MB of base64, inside one 16 MiB frame. */
export const HOST_FILE_PART_BYTES = 8 * 1024 * 1024
/** The most parts a file may take: a 25 MiB file in 8 MiB parts. */
export const HOST_FILE_PARTS_MAX = Math.ceil(AGENT_MAX_FILE_BYTES / HOST_FILE_PART_BYTES)
/** The most parts a video may take with `video-staging`: a 500 MiB video in 8 MiB parts. */
export const HOST_VIDEO_PARTS_MAX = Math.ceil(AGENT_MAX_VIDEO_BYTES / HOST_FILE_PART_BYTES)
/**
 * One part of an attached file on its way to a host (`file-staging`, ADR-0131). Every part names the whole file, so the
 * host can tell a part of this upload from one of another; parts go in order, from 0 to `count - 1`.
 */
export const hostFilePartSchema = z.object({
  uploadId: z.uuid(), index: z.number().int().min(0).max(HOST_VIDEO_PARTS_MAX - 1), count: z.number().int().min(1).max(HOST_VIDEO_PARTS_MAX),
  name: z.string().trim().min(1).max(255), mimeType: agentMimeTypeSchema, sizeBytes: z.number().int().min(1).max(AGENT_MAX_VIDEO_BYTES),
  digest: attachmentDigestSchema, data: z.string().min(1).max(Math.ceil(HOST_FILE_PART_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]*={0,2}$/u),
}).strict().refine(part => part.index < part.count, 'A part must be one of its upload’s parts.')
  // Only a video may take more than a file's 25 MiB and four parts, and only a host that lists `video-staging` takes it.
  .refine(part => isVideoAttachment(part.mimeType) || part.sizeBytes <= AGENT_MAX_FILE_BYTES && part.count <= HOST_FILE_PARTS_MAX,
    'Only a video may be larger than 25 MiB.')
/** Whether a part is of a video larger than a file may be: what only a host listing `video-staging` takes. */
export function isLargeVideoPart(part: Pick<HostFilePart, 'sizeBytes' | 'count'>): boolean {
  return part.sizeBytes > AGENT_MAX_FILE_BYTES || part.count > HOST_FILE_PARTS_MAX
}
/** How many parts of an upload the host holds (`video-staging`): the next part to send, or null when it holds none. */
export const hostFileUploadProgressSchema = z.object({ parts: z.number().int().min(1).max(HOST_VIDEO_PARTS_MAX - 1) }).strict().nullable()
export type HostFileUploadProgress = z.infer<typeof hostFileUploadProgressSchema>
export type HostFilePart = z.infer<typeof hostFilePartSchema>
/** One part of a sent attached file a client asks for by its message (`attachment-files`). */
export const hostAttachmentFileRequestSchema = z.object({
  threadId: z.string().min(1).max(512), messageId: z.string().min(1).max(512), attachmentId: z.string().min(1).max(512),
  part: z.number().int().min(0).max(HOST_FILE_PARTS_MAX - 1),
}).strict()
export type HostAttachmentFileRequest = z.infer<typeof hostAttachmentFileRequestSchema>
/** A part of the file's bytes in base64, with what the whole file is, so the client can check it once every part is in. */
export const hostAttachmentFileSchema = z.object({
  name: z.string().min(1).max(255), mimeType: agentMimeTypeSchema, sizeBytes: z.number().int().min(1).max(AGENT_MAX_FILE_BYTES), digest: attachmentDigestSchema,
  part: z.number().int().min(0).max(HOST_FILE_PARTS_MAX - 1), parts: z.number().int().min(1).max(HOST_FILE_PARTS_MAX),
  data: z.string().min(1).max(Math.ceil(HOST_FILE_PART_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]*={0,2}$/u),
}).strict().nullable()
export type HostAttachmentFile = z.infer<typeof hostAttachmentFileSchema>
/**
 * The longest edges, in pixels, a client that accepts `thread-media-edge` may ask a picture at: a closed few, so no client
 * makes a host decode a picture over and over at every size, or keep a copy for each. The iPhone's tile asks at 640.
 */
export const HOST_PICTURE_EDGES = [320, 640, 1280] as const
const pictureEdge = z.literal(HOST_PICTURE_EDGES).optional()
/** `thread-media` over the socket: with `edge`, from a client that accepts `thread-media-edge`, a copy no larger than that. */
export const hostThreadMediaRequestSchema = agentThreadMediaRequestSchema.extend({ edge: pictureEdge }).strict()
export type HostThreadMediaRequest = z.infer<typeof hostThreadMediaRequestSchema>
/** `preview` over the socket, with `edge` as `thread-media` takes it. */
export const hostPreviewRequestSchema = agentAttachmentPreviewRequestSchema.extend({ edge: pictureEdge }).strict()
export type HostPreviewRequest = z.infer<typeof hostPreviewRequestSchema>
/** Just enough of a request to answer it: a request the host cannot otherwise read is refused by its id. */
export const hostRequestEnvelopeSchema = z.object(base)
export const hostRequestSchema = z.discriminatedUnion('op', [
  // `machines`: only from a phone that negotiated `watcher-phone-machines`, which has the machines read afresh first.
  z.object({ ...base, op: z.literal('watcher-phone-read'), machines: z.literal(true).optional() }).strict(),
  z.object({ ...base, op: z.literal('watcher-phone-set-permission'), request: watcherPhoneSetPermissionSchema }).strict(),
  z.object({ ...base, op: z.literal('watcher-phone-watch'), request: watcherPhoneWatchSchema }).strict(),
  z.object({ ...base, op: z.literal('watcher-phone-unwatch'), request: watcherPhoneWatchSchema }).strict(),
  z.object({ ...base, op: z.literal('watcher-phone-open'), request: watcherPhoneOpenSchema }).strict(),
  z.object({ ...base, op: z.literal('watcher-phone-new'), request: watcherPhoneCurrentSchema }).strict(),
  z.object({ ...base, op: z.literal('watcher-phone-stop-turn'), request: watcherPhoneCurrentSchema }).strict(),
  z.object({ ...base, op: z.literal('watcher-phone-dismiss-handover'), request: watcherPhoneCurrentSchema }).strict(),
  z.object({ ...base, op: z.literal('watcher-phone-send'), request: watcherPhoneSendSchema }).strict(),
  z.object({ ...base, op: z.literal('watcher-phone-remove-followup'), request: watcherPhoneRemoveFollowupSchema }).strict(),
  z.object({ ...base, op: z.literal('watcher-phone-preview'), request: watcherPhonePreviewSchema }).strict(),
  z.object({ ...base, op: z.literal('watcher-phone-answer'), request: watcherPhoneAnswerSchema }).strict(),
  z.object({ ...base, op: z.literal('watcher-phone-prepare-stop-all') }).strict(),
  z.object({ ...base, op: z.literal('watcher-phone-stop-all'), confirmationId: z.uuid() }).strict(),
  z.object({ ...base, op: z.literal('watcher-control'), request: watcherHostControlSchema }).strict(),
  z.object({ ...base, op: z.literal('watcher-read'), request: watcherHostReadSchema }).strict(),
  z.object({ ...base, op: z.literal('hello'), afterSeq: z.number().int().nonnegative().optional(), accepts: featureList.optional() }).strict(),
  z.object({ ...base, op: z.literal('shell') }).strict(),
  /**
   * A page of the settled threads a phone that accepted `settled-threads-on-request` was not sent with its list, newest
   * settled first: after `after`, the `next` of the page before, and matching `query` when there is one.
   */
  z.object({ ...base, op: z.literal('settled-threads'), after: z.string().max(200).optional(), query: z.string().max(200).optional(), limit: z.number().int().min(1).max(50).optional() }).strict(),
  z.object({ ...base, op: z.literal('detail'), threadId: id }).strict(),
  /** Moves this client's step window on a thread back by another `STEP_WINDOW_STEPS` steps (`step-window`, ADR-0194). */
  z.object({ ...base, op: z.literal('earlier-steps'), threadId: id }).strict(),
  z.object({ ...base, op: z.literal('events'), afterSeq: z.number().int().nonnegative(), threadId: id.optional() }).strict(),
  /** `shown: false`: a desktop whose window is behind another app, minimised or in the tray. Its threads stay observed, so
   * they keep streaming, but none counts as shown, which reads a finish or sees a failure (ADR-0046, ADR-0092). Sent only
   * to a host that lists `failure-seen`; absent, the threads are shown, as from every older client and every phone. */
  z.object({ ...base, op: z.literal('observe'), threadIds: z.array(id).max(100), shown: z.literal(false).optional() }).strict(),
  z.object({ ...base, op: z.literal('command'), command: protocolAgentCommandSchema }).strict(),
  z.object({ ...base, op: z.literal('preview'), request: hostPreviewRequestSchema }).strict(),
  /** One picture an activity record names, for a client that accepts `thread-media` (ADR-0170): its bytes as a data URL. */
  z.object({ ...base, op: z.literal('thread-media'), request: hostThreadMediaRequestSchema }).strict(),
  /** One part of a video an agent wrote, for a client that accepts `thread-media-video` (ADR-0170, part 4). */
  z.object({ ...base, op: z.literal('thread-media-part'), request: agentThreadMediaPartRequestSchema }).strict(),
  z.object({ ...base, op: z.literal('receipt'), commandId: id, answer: hostAnswerTargetSchema.optional() }).strict(),
  z.object({ ...base, op: z.literal('check-answer'), answer: hostAnswerTargetSchema }).strict(),
  /** The branches a thread's folder offers, for the picker; read on request, never pushed (ADR-0027). */
  z.object({ ...base, op: z.literal('git-refs'), request: gitRefsRequestSchema }).strict(),
  /** The changed files of a thread's folder with their line counts, for the commit dialog; read on request (ADR-0027). */
  z.object({ ...base, op: z.literal('git-changed-files'), request: gitChangedFilesRequestSchema }).strict(),
  /** One of a thread's pull requests, read through gh for the Pull request surface; read on request (ADR-0027). */
  z.object({ ...base, op: z.literal('git-pull-request'), request: gitPullRequestRequestSchema }).strict(),
  /** The open pull requests of a thread's repository, read through gh on a press, for the Pull request surface. */
  z.object({ ...base, op: z.literal('git-pull-request-list'), request: gitPullRequestListRequestSchema }).strict(),
  /** A confirmation receipt for one merge, close or auto-merge the client is about to send (`pull-request-confirmation`, #1691). */
  z.object({ ...base, op: z.literal('pull-request-confirmation'), request: pullRequestConfirmationRequestSchema }).strict(),
  /** An image for a draft on this host, sent once; the answer is its handle (ADR-0031). */
  z.object({ ...base, op: z.literal('stage-attachment'), image: hostAttachmentSchema }).strict(),
  /** A staged image's bytes by digest, for a chip the client holds no copy of; null once the host no longer keeps it. */
  z.object({ ...base, op: z.literal('attachment-content'), digest: attachmentDigestSchema }).strict(),
  /** One part of a file for a draft on this host (`file-staging`); the last part's answer is its handle, the others' null. */
  z.object({ ...base, op: z.literal('stage-file-part'), part: hostFilePartSchema }).strict(),
  z.object({ ...base, op: z.literal('file-upload-progress'), uploadId: z.uuid() }).strict(),
  z.object({ ...base, op: z.literal('attachment-file'), request: hostAttachmentFileRequestSchema }).strict(),
  /** One folder's subfolders on the host, for the Add project dialog's folder browser; read on request. */
  z.object({ ...base, op: z.literal('host-folders'), request: hostFoldersRequestSchema }).strict(),
  /** One folder's entries in a thread's working copy, for Files; read on request (ADR-0025, October 5 amendment). */
  z.object({ ...base, op: z.literal('thread-files'), request: fileListRequestSchema }).strict(),
  /** Sotto's browser for the host's own threads (`browser`, ADR-0198); answers a `ToolsResult`. */
  z.object({ ...base, op: z.literal('browser'), request: hostBrowserRequestSchema }).strict(),
  /** One file's preview from a thread's working copy, for Files; one at a time per client, on the preview guard. */
  z.object({ ...base, op: z.literal('thread-file-preview'), request: fileRequestSchema }).strict(),
  /** A Markdown file a thread's message links to, for the side panel (ADR-0120, November 3 amendment); one at a time per client. */
  z.object({ ...base, op: z.literal('thread-file-link'), request: fileLinkRequestSchema }).strict(),
  z.object({ ...base, op: z.literal('thread-linked-file'), request: linkedFileRequestSchema }).strict(),
  /** A thread's changed files as Git's status lists them, for Changes; read on request. */
  z.object({ ...base, op: z.literal('thread-changes'), request: toolListRequestSchema }).strict(),
  /** A thread's Working tree or Branch changes comparison, for Changes; one at a time per client, on the preview guard. */
  z.object({ ...base, op: z.literal('thread-changes-review'), request: gitReviewRequestSchema }).strict(),
  /** A page of a thread's agents, and one agent's assignments, for Agents; read on request. */
  z.object({ ...base, op: z.literal('subagent-page'), request: subagentPageRequestSchema }).strict(),
  z.object({ ...base, op: z.literal('subagent-assignments'), request: subagentAssignmentsRequestSchema }).strict(),
  /** Antigravity native `/swarm` board and safe timeline screenshot reads (`antigravity-swarm-board`, ADR-0223). */
  z.object({ ...base, op: z.literal('antigravity-swarm-read'), request: antigravitySwarmReadRequestSchema }).strict(),
  z.object({ ...base, op: z.literal('antigravity-swarm-image'), request: antigravitySwarmImageRequestSchema }).strict(),
  /** The host's machine facts and running thread count, read on request and never pushed (#1031). */
  z.object({ ...base, op: z.literal('host-facts') }).strict(),
  /**
   * `detached-runs-elsewhere` (#2749): a recorded desktop asks the host to look for detached runs again, as a turn ending
   * there may have started one here, and stops one it reported, by the user's Stop, with the host's own look-again rule.
   */
  z.object({ ...base, op: z.literal('detached-runs-look') }).strict(),
  z.object({ ...base, op: z.literal('detached-run-elsewhere-stop'), runId: z.uuid(), mark: runMarkSchema }).strict(),
  /** The GitHub repository of each of the host's projects, read on request and never pushed (#1032). */
  z.object({ ...base, op: z.literal('project-origins') }).strict(),
  /** A copy of a GitHub repository set up on the host for a worker placed there (#1690). */
  z.object({ ...base, op: z.literal('project-setup'), request: projectSetupRequestSchema }).strict(),
  /** A desktop's new-thread default and worker roles, which a host that runs delegation for its own threads keeps (#1310). */
  z.object({ ...base, op: z.literal('desktop-defaults'), defaults: desktopDefaultsSchema }).strict(),
  /**
   * A plugin account's secret and settings, sent by the desktop the launch script recorded for a host that lists
   * `plugin-account-copies` (ADR-0205, amending ADR-0025). The only request that carries a credential. The host keeps
   * it in its own encrypted credential file and never sends it back.
   */
  z.object({ ...base, op: z.literal('plugin-account-copy'), copy: pluginAccountCopySchema }).strict(),
  /** Lets go of a copy: the account, and its secret, are deleted from the host. */
  z.object({ ...base, op: z.literal('plugin-account-copy-remove'), accountId: z.uuid() }).strict(),
  /** Which accounts the host holds a copy of, and the day each one's secret was saved. Never a secret. */
  z.object({ ...base, op: z.literal('plugin-account-copies') }).strict(),
  /** What this desktop counts its Meshy accounts spent this month, everywhere but the host it tells (`plugin-meshy-spending`). */
  z.object({ ...base, op: z.literal('plugin-meshy-spending'), reports: spendingReportsSchema }).strict(),
  /** The same for its ElevenLabs accounts, in whole US cents (`plugin-elevenlabs-spending`). */
  z.object({ ...base, op: z.literal('plugin-elevenlabs-spending'), reports: spendingReportsSchema }).strict(),
  /**
   * A recorded desktop's reads of the host's 3D models (`plugin-meshy-models`), by the host's IDs; and removing a record whose
   * files are gone. A phone whose hello accepted `plugin-meshy-phone` reads one's view and its still picture and USDZ alone.
   */
  z.object({ ...base, op: z.literal('plugin-meshy-models'), request: model3dListRequestSchema }).strict(),
  z.object({ ...base, op: z.literal('plugin-meshy-model'), request: model3dRequestSchema }).strict(),
  z.object({ ...base, op: z.literal('plugin-meshy-model-bytes'), request: model3dHostBytesRequestSchema }).strict(),
  z.object({ ...base, op: z.literal('plugin-meshy-model-remove'), request: model3dRequestSchema }).strict(),
  /** A recorded desktop's reads of the host's sounds (`plugin-elevenlabs-sounds`), by the host's IDs: one's view, and its MP3 a part at a time. */
  z.object({ ...base, op: z.literal('plugin-elevenlabs-sound'), request: soundRequestSchema }).strict(),
  z.object({ ...base, op: z.literal('plugin-elevenlabs-sound-bytes'), request: soundHostBytesRequestSchema }).strict(),
  /** Who gh on the host's machine is signed in to GitHub as, for a recorded desktop's Plugins page (`plugin-github-sign-in`). A name, never a token. */
  z.object({ ...base, op: z.literal('plugin-github-sign-in') }).strict(),
  /** One activity record whole, for a desktop that was sent it with a cut body; read when its row opens (`activity-bodies`). */
  z.object({ ...base, op: z.literal('activity-body'), threadId: id, activityId: id }).strict(),
  /** The words of a started thread's handover, read only when the user asks to read them (#1028). */
  z.object({ ...base, op: z.literal('start-handover'), threadId: id }).strict(),
  /** Every message the user sent before one, for the message scrubber, read when a pane opens or widens (`thread-prompts`). */
  z.object({ ...base, op: z.literal('thread-prompts'), threadId: id, beforeMessageId: id }).strict(),
  /** The threads whose messages hold a search's words, for Search threads, read once typing pauses (`thread-words`). */
  z.object({ ...base, op: z.literal('thread-words'), query: z.string().trim().min(1).max(THREAD_WORDS_QUERY) }).strict(),
  /** One step of a host update, run by the host on itself for a desktop that may answer (ADR-0088). */
  z.object({ ...base, op: z.literal('host-update'), action: z.enum(HOST_UPDATE_REQUEST_ACTIONS), version: z.string().min(1).max(64).optional(),
    file: z.string().min(1).max(128).optional(), sha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(), useRustHost: z.boolean().optional() }).strict(),
  z.object({ ...base, op: z.literal('usage-read'), query: usageLocalQuerySchema }).strict(),
  z.object({ ...base, op: z.literal('usage-refresh'), providerIds: z.array(usageProviderIdSchema).max(usageProviderIdSchema.options.length).optional(),
    background: z.literal(true).optional() }).strict(),
  z.object({ ...base, op: z.literal('usage-clear'), request: usageLocalClearRequestSchema }).strict(),
  /**
   * A provider's sign-in on the host, for the client that asks and for no other (ADR-0037): start one, read where it
   * stands, hand its client a code pasted from the sign-in page, or cancel it. Each answers with the sign-in, or null.
   */
  z.object({ ...base, op: z.literal('hermes-sign-out') }).strict(),
  z.object({ ...base, op: z.literal('sign-in-start'), provider: providerIdSchema }).strict(),
  z.object({ ...base, op: z.literal('sign-in-read'), signInId: z.uuid() }).strict(),
  z.object({ ...base, op: z.literal('sign-in-code'), signInId: z.uuid(), code: z.string().min(1).max(PASTED_CODE_MAX) }).strict(),
  z.object({ ...base, op: z.literal('sign-in-cancel'), signInId: z.uuid() }).strict(),
  /** The host's own OpenCode signed in to a model source, or out of one, for the desktop that asks (#1107). */
  z.object({ ...base, op: z.literal('opencode-sign-in'), call: opencodeHostCallSchema }).strict(),
  /** A thread's delegated threads as delegation's record knows them, for the iPhone's Agents view (`agents-view`, ADR-0103). */
  z.object({ ...base, op: z.literal('thread-delegations'), threadId: id }).strict(),
  /** What one of the host's threads delegated and was sent, as the desktop's window reads it (`delegation-views`, #1310). */
  z.object({ ...base, op: z.literal('delegation-views'), threadId: id }).strict(),
  /** The newest brief one of the host's delegated threads was sent, in full, never a reply (`delegation-views`). */
  z.object({ ...base, op: z.literal('delegation-brief'), threadId: id }).strict(),
  /** One step of a branch move, either way, for a recorded desktop (`branch-moves`, ADR-0105 decision 8). */
  z.object({ ...base, op: z.literal('branch-move'), request: hostBranchMoveRequestSchema }).strict(),
  /** A thread moved here from another machine, for a recorded desktop (`thread-move`, #1178). */
  z.object({ ...base, op: z.literal('thread-move'), request: hostThreadMoveRequestSchema }).strict(),
  /** The desktop's answer to an ask the host pushed (`delegation-relay`, #1316): a `delegate`, read or cancel result, or a machine list. */
  z.object({ ...base, op: z.literal('delegation-relay-answer'), askId: z.uuid(), result: z.unknown() }).strict(),
  /** The desktop's answer to a thread's message for Watcher (`watcher-tell`). */
  z.object({ ...base, op: z.literal('watcher-tell-answer'), askId: z.uuid(), answer: tellWatcherAnswerSchema }).strict(),
  /** A relayed delegation's outcome changed (`delegation-relay`): the host tells the thread that delegated, as a hidden wake-up. */
  /** The name the desktop saved for this host, which the host's refusal says while no desktop is connected (Zach, October 27, 2026). */
  z.object({ ...base, op: z.literal('delegation-relay-name'), name: z.string().trim().min(1).max(64) }).strict(),
  z.object({ ...base, op: z.literal('delegation-relay-news'), threadId: id, news: delegationRelayNewsSchema, replies: relayedRepliesSchema.optional() }).strict(),
  /** A delegation on this host for a thread on another machine (`delegation-remote`, #1316 part 2): a `delegate`, read or cancel, answered with its result. */
  z.object({ ...base, op: z.literal('delegation-remote-ask'), ask: delegationRemoteAskSchema }).strict(),
  /** Parent-to-parent coordination views for one of this host's threads (`thread-coordination-views`, ADR-0216 Slice 3). */
  z.object({ ...base, op: z.literal('coordination-views'), threadId: id }).strict(),
  /** On-demand reply text for one answered peer exchange on this host (`thread-coordination-views`, ADR-0216 Slice 3). */
  z.object({ ...base, op: z.literal('coordination-reply'), threadId: id, exchangeId: z.uuid() }).strict(),
  /** A cross-machine parent coordination call addressed to this host (`thread-coordination-relay`, ADR-0216 Slice 3). */
  z.object({ ...base, op: z.literal('coordination-remote-ask'), ask: coordinationRemoteAskSchema }).strict(),
  /** The desktop relay's answer to a `coordination-relay-ask` pushed by this host (`thread-coordination-relay`, ADR-0216 Slice 3). */
  z.object({ ...base, op: z.literal('coordination-relay-answer'), askId: z.uuid(), result: z.unknown() }).strict(),
  /** Outcome news for a cross-machine peer exchange sent from a thread on this host (`thread-coordination-relay`, ADR-0216 Slice 3). */
  z.object({ ...base, op: z.literal('coordination-relay-news'), threadId: id, news: coordinationNewsSchema, replies: coordinationRelayedRepliesSchema.optional(), exchange: coordinationExchangeViewSchema.optional() }).strict(),
  /** Whether this desktop wants the host's next prompts now (`next-prompts`): its own switch, told on connecting and on each change. */
  z.object({ ...base, op: z.literal('next-prompts-wanted'), wanted: z.boolean() }).strict(),
])
export type HostRequest = z.infer<typeof hostRequestSchema>
export type HostOperation = HostRequest extends infer R ? R extends HostRequest ? Omit<R, 'v' | 'id' | 'session'> : never : never
export type HostErrorCode = 'unauthenticated' | 'invalid_request' | 'stale_request' | 'forbidden' | 'unavailable' | 'busy' | 'too_large'
/**
 * `reason` says why a `git-pull-request` read was refused `unavailable`, in words of the protocol's own (#1290), for a
 * client to say what to do next; any other refusal, and a host before it, leaves it out. Older readers ignore it.
 */
export interface HostProtocolError { code: HostErrorCode; message: string; reason?: GitPullRequestReadFailure | undefined }
export type HostResponse = { v: 1; id: string; ok: true; result: unknown } | { v: 1; id: string; ok: false; error: HostProtocolError }
/** `error` stands in for a push that would not fit in one frame, instead of the host closing the socket. */
/**
 * `settledHeldBack` is on a shell to a phone that accepted `settled-threads-on-request`: how many settled threads its list
 * leaves out, which it reads with `settled-threads` (ADR-0028, November 1 amendment, part 2).
 */
export type HostClientShell = AgentState & { watcher?: WatcherPhoneState | undefined; clientCapabilities?: { mayAnswer: boolean } | undefined; terminals?: [] | undefined; settledHeldBack?: number | undefined }
/** The answer to `settled-threads`: a page of thread records as the phone's list carries them, and the cursor for the next. */
export interface HostSettledThreadsPage { threads: AgentThread[]; next: string | null }
/**
 * A shell as it crosses the socket. To a client that accepts `model-catalog-revision` its `host` names the
 * catalog's revision and leaves `models` out when this connection was already sent that revision; to every
 * other client it is a `HostClientShell` as v1 has it.
 */
export type HostWireShell = Omit<HostClientShell, 'host'> & {
  host: Omit<AgentState['host'], 'models'> & {
    models?: HostWireModel[] | undefined; modelsRevision?: number | undefined
    /**
     * To a client that accepts `provider-mode-lists`, each distinct list of provider modes in `models`, once; a model
     * names its list by its place here rather than carrying it (ADR-0028, November 1 amendment).
     */
    providerModeLists?: AgentProviderMode[][] | undefined
  }
  /**
   * On a hello's shell or a `shell` read's answer to a client that accepts `reply-thread-records`: the revision the records
   * it lists whole are held under, which the next shell push's changed records are measured from.
   */
  threadRecordsRevision?: number | undefined
  /**
   * On a command's answer to a client that accepts `command-changed-thread-records`: the thread records that changed since
   * the last shell push or seeded answer written to that connection, with `host.threads` empty. Read in socket order, and
   * nothing held moves.
   */
  threadRecords?: AgentChangedThreadRecords | undefined
}
/** A model as a catalog sends it: to a client that accepts `provider-mode-lists`, its modes named by their place in the list table. */
export type HostWireModel = AgentModel & { providerModeList?: number | undefined }
/**
 * `threads` is on a shell push only to a client whose hello accepted `changed-thread-records` (#996): the thread records
 * that changed since the last shell push to that connection, in the shape the window's broadcast has (ADR-0028), with the
 * state's own `host.threads` left empty. A null base names every record. To a client that also accepted `kept-parts`, its
 * `state` leaves out the parts that hold what the last push held, named in `kept` and `host.kept`.
 */
export type HostPush = { v: 1; event: 'shell'; state: HostWireShell | KeptPartsShell<HostWireShell>; eventPage?: HostEventPage | undefined; threads?: AgentChangedThreadRecords | undefined } | { v: 1; event: 'detail'; detail: AgentThreadDetail | null; threadId: string }
  | { v: 1; event: 'watcher-state'; projection: z.infer<typeof watcherHostProjectionSchema> }
  /** What moved in Watcher's projection when only its progress did; only to a desktop whose hello accepted `watcher-progress`. */
  | { v: 1; event: 'watcher-progress'; progress: z.infer<typeof watcherHostProgressSchema> }
  /** What the host's own threads spent this month of the Meshy copies a desktop sent it, only to that desktop (`plugin-meshy-spending`). */
  | { v: 1; event: 'plugin-meshy-spending'; reports: SpendingReport[] }
  /** The same for the ElevenLabs copies a desktop sent it, in whole US cents (`plugin-elevenlabs-spending`). */
  | { v: 1; event: 'plugin-elevenlabs-spending'; reports: SpendingReport[] }
  /** A 3D model's view as it changes, and records that went, to a desktop whose hello accepted `plugin-meshy-models` or a phone whose hello accepted `plugin-meshy-phone`. */
  | { v: 1; event: 'plugin-meshy-models'; news: Model3dHostNews }
  /** A sound's view as its record changes, only to a desktop whose hello accepted `plugin-elevenlabs-sounds`. */
  | { v: 1; event: 'plugin-elevenlabs-sounds'; news: SoundHostNews }
  | { v: 1; event: 'detail-delta'; threadId: string; delta: AgentThreadDetailDelta }
  | { v: 1; event: 'answer-receipt'; acceptedAnswer: HostAnswerTarget & { decisionId: string } }
  | { v: 1; event: 'error'; threadId?: string | undefined; error: HostProtocolError }
  /** Which step a host update this client asked for is on (ADR-0088); only to a client that accepts `host-update`. */
  | { v: 1; event: 'host-update-step'; step: HostUpdateStep }
  /** The host's threads whose delegations changed (#1310); only to a desktop that accepts `delegation-views`. */
  | { v: 1; event: 'delegations-changed'; threadIds: string[] }
  /** An ask for the desktop relay (#1316); only to a desktop whose hello accepted `delegation-relay`. */
  | { v: 1; event: 'delegation-relay-ask'; askId: string; ask: DelegationRelayAsk }
  /** A thread's message for Watcher; only to a desktop whose hello accepted `watcher-tell`. */
  | { v: 1; event: 'watcher-tell-ask'; askId: string; ask: WatcherTellPush }
  /** The host's own check queue, the running check first (#1312); only to a desktop whose hello accepted `check-queue-views`. */
  | { v: 1; event: 'check-queue'; checks: CheckQueueEntry[] }
  /** Every next prompt the host holds (ADR-0173); only to a desktop that accepted `next-prompts` and wants them, when it says so. */
  | { v: 1; event: 'next-prompts'; entries: NextPromptEntry[] }
  /** A page, task or grant of the host's browser changed (`browser`, ADR-0198); only to a desktop whose hello accepted it. */
  | { v: 1; event: 'browser'; change: BrowserEvent }
  /** A picture of a host's page, only to a desktop watching it, and dropped rather than queued while it is behind. */
  | { v: 1; event: 'browser-frame'; frame: HostBrowserFrame }
  /** One thread's next prompt changed, or was let go (`prompt` null); to the same desktops. */
  | { v: 1; event: 'next-prompt'; entry: NextPromptEntry }
  /** A delegation this host holds for a thread on another machine changed (#1316 part 2); only to the desktop that asked, whose hello accepted `delegation-remote`. */
  /** Detached runs found here with a mark no thread here owns (#2749), whole, to a recorded desktop whose hello accepted them. */
  | { v: 1; event: 'detached-runs-elsewhere'; runs: DetachedRunElsewhere[] }
  | { v: 1; event: 'delegation-remote-news'; caller: string; news: z.infer<typeof delegationRelayNewsSchema>; replies?: z.infer<typeof relayedRepliesSchema> | undefined }
  /** This host's threads whose parent-thread coordination views changed (`thread-coordination-views`, ADR-0216 Slice 3). */
  | { v: 1; event: 'coordination-changed'; threadIds: string[] }
  /** A cross-machine parent coordination ask pushed to the desktop relay (`thread-coordination-relay`, ADR-0216 Slice 3). */
  | { v: 1; event: 'coordination-relay-ask'; askId: string; ask: CoordinationRelayAsk }
  /** Outcome news for a cross-machine peer exchange targeting a thread on this host (`thread-coordination-relay`, ADR-0216 Slice 3). */
  | { v: 1; event: 'coordination-remote-news'; callerThreadId: string; callerHostId: string; news: CoordinationNews; replies?: CoordinationRelayedReply[] | undefined; exchange?: CoordinationExchangeView | undefined }
export interface HostEventPage { events: StoredThreadEvent[]; latestSeq: number; hasMore: boolean }
/**
 * What a headless host says about itself in health and hello (ADR-0053, ADR-0054). `tailnetAddress` is the address
 * Tailscale Serve carries its tailnet listener at, `https://<MagicDNS name>:<port>`, while Serve runs for it. `startedBy`
 * is who started it, as its listener descriptor records: `launch-script` or `boot` (its start at boot unit), and absent
 * for a host its owner started by hand. A value this build does not know reads as absent. Neither is evidence of identity: the host's ID, its certificate and the pairing are.
 */
export interface HostAbout { tailnetAddress?: string | undefined; startedBy?: string | undefined }
/** A host's phone access in the words its row uses, as hello reports it to a desktop (ADR-0053): off, starting, on with how many phones are paired, or needs the owner. */
export const HOST_PHONE_ACCESS_STATUSES = ['off', 'starting', 'on', 'needs-you'] as const
export interface HostPhoneAccessSummary { status: typeof HOST_PHONE_ACCESS_STATUSES[number]; phones: number }
/**
 * `capabilities` is what this client may do on this host; `features` is what the host's protocol offers this client,
 * which on a headless host's tailnet listener depends on whether it is a desktop (ADR-0053). `phoneAccess` goes only to
 * a desktop, as it stood when the session's hello was answered.
 */
export interface HostHello extends HostEventPage, HostAbout { hostId: string; clientId: string; shell: HostClientShell; capabilities: { mayAnswer: boolean }; sottoVersion: string; features: string[]; phoneAccess?: HostPhoneAccessSummary | undefined; hostProgram?: HostProgram | undefined }
export interface HostSession { v: 1; hostId: string; clientId: string; session: string; expiresAt: string }
export interface HostPairing { v: 1; hostId: string; clientId: string; token: string }
export interface HostReceipt {
  status: 'pending' | 'completed' | 'unknown'; error?: HostProtocolError | undefined
  /** This answer command's own successful outcome. Older hosts omit it; completion alone proves none. */
  answerDelivered?: boolean | undefined
  /** Acceptance of this authenticated client's exact answer attempt and original questions. */
  acceptedAnswer?: (HostAnswerTarget & { decisionId: string }) | undefined
  /** Exact Stop all outcome, including partial results, for this authenticated phone's request ID. */
  watcherStop?: WatcherPhoneStopOutcome | undefined
  watcherManage?: WatcherPhoneManageOutcome | undefined
}
/** Written to host-listener.json and served, with `status`, as /v1/health. */
export interface HostDescriptor extends HostAbout { v: 1; pid: number; hostId: string; port: number; sottoVersion: string; features: string[] }
export interface HostHealth extends HostDescriptor {
  status: 'ready'
  /** The computer's name as its owner set it for phones; only the desktop's phone access sends it (ADR-0033). */
  name?: string
}
export const HOST_SESSION_REJECTED = 'This connection is no longer authorized. Connect again or pair this device on the host.'
/** What an HTTP 429 from the host means to the user: nothing is wrong with this device, and waiting is the fix. */
export const HOST_BUSY = 'The host is busy. Nothing was lost. Try again in a moment.'

const eventPageShape = { events: z.array(z.object({ seq: z.number().int().nonnegative(), threadId: id, event: threadEventSchema })).max(HOST_EVENT_PAGE_SIZE), latestSeq: z.number().int().nonnegative(), hasMore: z.boolean() }
export const hostEventPageSchema = z.object(eventPageShape)
export const hostPairingSchema = z.object({ v: z.literal(1), hostId: z.uuid(), clientId: id, token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })
export const hostSessionSchema = z.object({ v: z.literal(1), hostId: z.uuid(), clientId: id, session: z.string().min(1).max(2048), expiresAt: z.iso.datetime() })
/**
 * Health's and hello's additions since v1 froze. Each is optional and read leniently: a value this build cannot read,
 * such as a later host's new `startedBy` or phone access status, reads as absent rather than refusing the whole answer.
 */
const aboutShape = {
  tailnetAddress: z.string().min(1).max(300).optional().catch(undefined),
  startedBy: z.string().min(1).max(64).optional().catch(undefined),
}
export const hostPhoneAccessSchema = z.object({ status: z.enum(HOST_PHONE_ACCESS_STATUSES), phones: z.number().int().nonnegative().max(1000) })
/**
 * The **host program** a host is (ADR-0214): the Node host or the Rust `sotto-host`. A hello from a host before it carries
 * none, which reads as not known.
 */
export const HOST_PROGRAMS = ['node', 'rust'] as const
export type HostProgram = typeof HOST_PROGRAMS[number]
export const hostHelloSchema = z.object({ ...eventPageShape, hostId: z.uuid(), clientId: id, shell: protocolAgentStateSchema, capabilities: z.object({ mayAnswer: z.boolean() }), sottoVersion, features: featureList,
  ...aboutShape, phoneAccess: hostPhoneAccessSchema.optional().catch(undefined), hostProgram: z.enum(HOST_PROGRAMS).optional().catch(undefined) })
/** One activity record whole as a host answers `activity-body`, or null when the thread no longer has it. */
export const hostActivityBodySchema = agentActivitySchema.nullable()
/** The prompts above a pane's window as a host answers `thread-prompts`, or null when its store cannot say (ADR-0109). */
export const hostThreadPromptsSchema = agentThreadPromptsSchema.nullable()
/** The threads a search found by what was said in them as a host answers `thread-words`, or null when its store cannot say. */
export const hostThreadWordsSchema = agentThreadWordsSchema.nullable()
/** A started thread's handover as a host answers `start-handover`: its words, or null when it has none (#1028). */
export const hostStartHandoverSchema = z.object({ handover: z.object({ text: z.string() }).strict().nullable() }).strict()
export const hostHealthSchema = z.object({ v: z.literal(1), status: z.literal('ready'), hostId: z.uuid(), pid: z.number().int().positive(), port: z.number().int().min(1).max(65535), sottoVersion, features: featureList, ...aboutShape })
/**
 * The host ID, Sotto version and features a host's health advertises, or null when the host does not speak the
 * frozen v1: another protocol version, or a host from before the freeze that advertises neither.
 */
export function hostHealthFeatures(value: unknown): { hostId: string; sottoVersion: string; features: string[] } | null {
  const health = hostHealthSchema.safeParse(value)
  return health.success ? { hostId: health.data.hostId, sottoVersion: health.data.sottoVersion, features: health.data.features } : null
}
export const hostProtocolErrorSchema = z.object({ code: z.enum(['unauthenticated', 'invalid_request', 'stale_request', 'forbidden', 'unavailable', 'busy', 'too_large']), message: z.string().min(1).max(1000) })
export const hostResponseSchema = z.discriminatedUnion('ok', [
  z.object({ v: z.literal(1), id, ok: z.literal(true), result: z.unknown() }),
  z.object({ v: z.literal(1), id, ok: z.literal(false), error: hostProtocolErrorSchema }),
])
export const hostPushSchema = z.discriminatedUnion('event', [
  z.object({ v: z.literal(1), event: z.literal('watcher-state'), projection: watcherHostProjectionSchema }),
  /** Watcher's progress alone (`watcher-progress`), only to a desktop whose hello accepted it. */
  z.object({ v: z.literal(1), event: z.literal('watcher-progress'), progress: watcherHostProgressSchema }),
  z.object({ v: z.literal(1), event: z.literal('shell'), state: protocolAgentStateSchema, eventPage: hostEventPageSchema.optional(), threads: agentChangedThreadRecordsSchema.optional() }),
  z.object({ v: z.literal(1), event: z.literal('detail'), threadId: id, detail: agentThreadDetailResultSchema }),
  z.object({ v: z.literal(1), event: z.literal('detail-delta'), threadId: id, delta: agentThreadDetailDeltaSchema }),
  z.object({ v: z.literal(1), event: z.literal('answer-receipt'), acceptedAnswer: hostAnswerTargetSchema.extend({ decisionId: id }) }),
  z.object({ v: z.literal(1), event: z.literal('error'), threadId: id.optional(), error: hostProtocolErrorSchema }),
  z.object({ v: z.literal(1), event: z.literal('host-update-step'), step: z.enum(HOST_UPDATE_STEPS) }),
  /** The host's threads whose delegations changed (`delegation-views`), only to a desktop whose hello accepts it. */
  z.object({ v: z.literal(1), event: z.literal('delegations-changed'), threadIds: z.array(id).max(DELEGATIONS_CHANGED_MAX) }),
  /** An ask for the desktop relay (`delegation-relay`), only to a desktop whose hello accepted it. */
  z.object({ v: z.literal(1), event: z.literal('delegation-relay-ask'), askId: z.uuid(), ask: delegationRelayAskSchema }),
  /** A thread's message for Watcher (`watcher-tell`), only to a desktop whose hello accepted it. */
  z.object({ v: z.literal(1), event: z.literal('watcher-tell-ask'), askId: z.uuid(), ask: watcherTellPushSchema }),
  /** The host's own check queue (`check-queue-views`), only to a desktop whose hello accepted it. */
  z.object({ v: z.literal(1), event: z.literal('check-queue'), checks: checkQueueSchema }),
  /** The host's next prompts (`next-prompts`), only to a desktop that accepted it and wants them. */
  z.object({ v: z.literal(1), event: z.literal('next-prompts'), entries: nextPromptEntriesSchema }),
  z.object({ v: z.literal(1), event: z.literal('next-prompt'), entry: nextPromptEntrySchema }),
  /** The host's browser (`browser`), only to a desktop whose hello accepted it; pictures only while it watches the page. */
  z.object({ v: z.literal(1), event: z.literal('browser'), change: browserEventSchema }),
  z.object({ v: z.literal(1), event: z.literal('browser-frame'), frame: hostBrowserFrameSchema }),
  z.object({ v: z.literal(1), event: z.literal('plugin-meshy-spending'), reports: spendingReportsSchema }),
  z.object({ v: z.literal(1), event: z.literal('plugin-elevenlabs-spending'), reports: spendingReportsSchema }),
  z.object({ v: z.literal(1), event: z.literal('plugin-meshy-models'), news: model3dHostNewsSchema }),
  z.object({ v: z.literal(1), event: z.literal('plugin-elevenlabs-sounds'), news: soundHostNewsSchema }),
  z.object({ v: z.literal(1), event: z.literal('detached-runs-elsewhere'), runs: detachedRunsElsewhereSchema }),
  /** News of a delegation this host holds for a thread on another machine (`delegation-remote`), only to the desktop that asked. */
  z.object({ v: z.literal(1), event: z.literal('delegation-remote-news'), caller: z.string().min(1).max(DELEGATION_REMOTE_CALLER_MAX), news: delegationRelayNewsSchema, replies: relayedRepliesSchema.optional() }),
  /** This host's threads whose parent-thread coordination views changed (`thread-coordination-views`), only to a recorded desktop. */
  z.object({ v: z.literal(1), event: z.literal('coordination-changed'), threadIds: z.array(id).max(COORDINATION_CHANGED_MAX) }),
  /** A cross-machine parent coordination ask pushed to the desktop relay (`thread-coordination-relay`), only to a recorded desktop. */
  z.object({ v: z.literal(1), event: z.literal('coordination-relay-ask'), askId: z.uuid(), ask: coordinationRelayAskSchema }),
  /** Outcome news for a cross-machine peer exchange on this host (`thread-coordination-relay`), only to the asking desktop. */
  z.object({ v: z.literal(1), event: z.literal('coordination-remote-news'), callerThreadId: id, callerHostId: id, news: coordinationNewsSchema, replies: coordinationRelayedRepliesSchema.optional(), exchange: coordinationExchangeViewSchema.optional() }),
])
export const hostReceiptSchema = z.object({ status: z.enum(['pending', 'completed', 'unknown']), error: hostProtocolErrorSchema.optional(),
  answerDelivered: z.boolean().optional(), acceptedAnswer: hostAnswerTargetSchema.extend({ decisionId: id }).optional(),
  watcherManage: watcherPhoneManageOutcomeSchema.optional().catch(undefined),
  watcherStop: watcherPhoneStopOutcomeSchema.optional().catch(undefined) })
