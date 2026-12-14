import { COUNCIL_CLIMB, climbRequestSchema, climbResultSchema } from '../shared/councilClimb'
import { DICTATION_TIMING, DICTATION_TIMING_ARGUMENT, type DictationTimingBridge } from '../shared/dictationTiming'
import { DYNAMIC_RECORD_CLEAR, DYNAMIC_RECORD_READ, dynamicRecordReadSchema, type DynamicRecordBridge } from '../shared/dynamicRecord'
import { DYNAMIC_THREADS_RENDERER_ARGUMENT } from '../shared/dynamicThreads'
import { HOSTS_GET, HOSTS_COMMAND, HOSTS_CHANGED, hostsCommandSchema, type HostsState } from '../shared/hosts'
import { HOSTS_DEVICES, HOSTS_TAILSCALE, HOSTS_TAILSCALE_CONNECT, HOSTS_TAILSCALE_DOWNLOAD, type HostDeviceList, type TailscaleConnectOutcome, type TailscaleSummary } from '../shared/hostDevices'
import { HOSTS_OPENCODE_SIGN_IN, HOSTS_PROVIDER_ACTION, HOSTS_SIGN_IN, HOSTS_UPDATE_CLIENTS, hostOpenCodeSignInRequestSchema, hostClientUpdateRequestSchema, hostProviderActionSchema, hostProviderActionResultSchema, hostSignInRequestSchema, providerSignInResultSchema, parseHostOpenCodeAnswer } from '../shared/hostProviders'
import { PHONES_GET, PHONES_COMMAND, PHONES_CHANGED, phonesCommandSchema, type PhonesState } from '../shared/phones'
import { CONNECT_LINK, CONNECT_RENDERER_ARGUMENT, type DesktopConnectLink } from '../shared/connect'
import { LOCAL_APPS_CHANGED, LOCAL_APPS_GET, type LocalAppsState } from '../shared/localApps'
import {
  mailGrantsOfSchema, mailGrantStopSchema, PLUGINS_MAIL_GRANT_STOP, PLUGINS_MAIL_GRANTS, PLUGINS_MAIL_GRANTS_CHANGED, threadMailGrantsSchema,
  gitHubSignInSchema, pluginHostSignInsSchema, PLUGINS_GITHUB_SIGN_IN_ELSEWHERE, pluginCopiesViewSchema, pluginCopyNewSetSchema, pluginCopySetSchema, PLUGINS_COPIES, PLUGINS_COPIES_CHANGED, PLUGINS_COPY_NEW_SET, PLUGINS_COPY_SET, pluginAccountAddSchema, pluginAccountRemoveSchema, pluginAccountReplaceSchema, pluginAccountResultSchema, pluginAccountsSchema, pluginAccountUpdateSchema, pluginProjectsSchema,
  PLUGINS_ACCOUNT_ADD, PLUGINS_ACCOUNT_REMOVE, PLUGINS_ACCOUNT_REPLACE, PLUGINS_ACCOUNT_TRUST, PLUGINS_ACCOUNT_UPDATE, PLUGINS_ACCOUNTS, PLUGINS_BRIDGE_STATUS, bridgeStatusSchema, PLUGINS_MESHY_CREDITS, PLUGINS_MESHY_CREDITS_CHANGED, meshyCreditsSchema, PLUGINS_ELEVENLABS_SPENT, PLUGINS_ELEVENLABS_SPENT_CHANGED, elevenLabsSpentSchema, PLUGINS_GITHUB_SIGN_IN, PLUGINS_PROJECTS, PLUGINS_RECENT_USE, shownPluginUsesSchema, type PluginsBridge,
} from '../shared/plugins'
import {
  model3dBytesRequestSchema, model3dBytesSchema, model3dDoneSchema, model3dRemovalSchema, model3dRemovedSchema, model3dListRequestSchema, model3dListSchema, model3dRequestSchema, model3dRevealRequestSchema, model3dViewOrNullSchema, model3dViewSchema,
  PLUGINS_MODEL_3D, PLUGINS_MODEL_3D_BYTES, PLUGINS_MODEL_3D_CHANGED, PLUGINS_MODEL_3D_REMOVE, PLUGINS_MODEL_3D_REVEAL, PLUGINS_MODELS_3D, PLUGINS_MODELS_3D_REMOVED,
} from '../shared/models3d'
import { PLUGINS_SOUND, PLUGINS_SOUND_BYTES, PLUGINS_SOUND_CHANGED, PLUGINS_SOUND_REVEAL, soundBytesSchema, soundDoneSchema, soundRequestSchema, soundViewOrNullSchema, soundViewSchema } from '../shared/sounds'
import { TEAMS_CHANGED, TEAMS_COMMAND, TEAMS_GET, TEAMS_OWN_DESK, teamsCommandSchema, type TeamDesk, type TeamsBridge, type TeamsCommandResult, type TeamsState } from '../shared/teams'
import { mapHostReferences, parseHostEntityKey } from '../shared/clientIdentity'
import { MODEL_ROUTER_RENDERER_ARGUMENT } from '../shared/modelRouter'

import { WATCHER_GET, WATCHER_OPEN, WATCHER_PREPARE_STOP_ALL, WATCHER_STOP_ALL, WATCHER_SET_PERMISSION, WATCHER_WATCH_THREAD, WATCHER_UNWATCH_THREAD,
  WATCHER_READ_HANDOVER, WATCHER_CONTINUE_HANDOVER, WATCHER_DISMISS_HANDOVER, WATCHER_START_NEW, WATCHER_TRY_NOW, watcherContinueHandoverRequestSchema, watcherHandoverReadSchema,
  WATCHER_READ_MACHINES, WATCHER_MACHINES_RENDERER_ARGUMENT, watcherMachinesReadSchema, WATCHER_RENDERER_ARGUMENT, watcherOpenRequestSchema, watcherRoomResultSchema,
  watcherPrepareStopAllResultSchema, watcherStopAllRequestSchema, watcherStopAllResultSchema,
  watcherSetPermissionRequestSchema, watcherWatchThreadRequestSchema, type WatcherBridge } from '../shared/watcherRoom'
import { watcherRoomForwarding } from './watcherRoomForwarding'
import { hostClientBridge } from './hostClientBridge'
import { REQUEST_DRAFT_GET, REQUEST_DRAFT_STATUS, REQUEST_DRAFT_SAVE, REQUEST_DRAFT_CHECK, REQUEST_DRAFT_CHANGED, REQUEST_DRAFT_LIST, REQUEST_DRAFT_DISCARD, requestDraftSchema, requestDraftCheckResultSchema, requestDraftStatusSchema, requestDraftTargetSchema, requestDraftOwnerSchema, requestDraftDiscardSchema, type RequestDraftBridge } from '../shared/requestDrafts'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { VISUAL_PAGE_OPEN, visualPageRequestSchema, visualPageResultSchema, type VisualPagesBridge } from '../shared/visualPages'
import { SUBAGENTS_PAGE, SUBAGENTS_ASSIGNMENTS, SUBAGENTS_CHANGED, subagentPageRequestSchema, subagentAssignmentsRequestSchema, subagentPageSchema, subagentAssignmentsPageSchema, subagentChangeSchema, type SubagentsBridge } from '../shared/subagents'
import { CHECK_QUEUES_CHANGED, CHECK_QUEUES_READ, checkQueuesViewSchema, type CheckQueuesBridge } from '../shared/checkQueue'
import { DELEGATION_BRIEF_READ, DELEGATION_CHECK_REPLY_READ, DELEGATION_GIVE, delegationGiveRequestSchema, delegationGiveResultSchema, DELEGATIONS_READ, DELEGATIONS_CHANGED, DELEGATION_RENDERER_ARGUMENT, delegationBriefRequestSchema, delegationBriefSchema, delegationCheckReplyRequestSchema, delegationCheckReplySchema,
  delegationsReadSchema, delegationsRequestSchema, delegationsChangedSchema, type DelegationsBridge } from '../shared/delegation'
import {
  MODS_ALL_OFF, MODS_CHANGED, MODS_LIST, MODS_MAKE, MODS_OPEN_FOLDER, MODS_RENDERER_ARGUMENT, MODS_REMOVE, MODS_REVEAL, modIdRequestSchema,
  modMakeRequestSchema, modMakeResultSchema, modRemoveResultSchema, modsAllOffSchema, modsListSchema, type ModsBridge,
} from '../shared/mods'
import { SECRET_REQUESTS_ANSWER, SECRET_REQUESTS_RENDERER_ARGUMENT, secretRequestAnswerResultSchema, secretRequestAnswerSchema, type SecretRequestsBridge } from '../shared/secretRequests'
import { COORDINATION_CHANGED, COORDINATION_READ, COORDINATION_RENDERER_ARGUMENT, COORDINATION_REPLY_READ, coordinationChangedSchema, coordinationReadRequestSchema,
  coordinationReadSchema, coordinationReplyRequestSchema, coordinationReplySchema, type CoordinationBridge } from '../shared/threadCoordination'
import {
  OPENCODE_HOSTS_RENDERER_ARGUMENT, OPENCODE_RENDERER_ARGUMENT, OPENCODE_SIGN_IN_BROWSER, OPENCODE_SIGN_IN_CANCEL, OPENCODE_SIGN_IN_EXTERNAL, OPENCODE_SIGN_IN_FINISH, OPENCODE_SIGN_IN_KEY,
  OPENCODE_SIGN_IN_REOPEN, OPENCODE_SIGN_IN_WAIT, OPENCODE_SIGN_OUT, OPENCODE_SOURCES_READ, modelSourcesSchema, signInAttemptRequestSchema, signInDoneSchema,
  signInFinishRequestSchema, signInKeyRequestSchema, signInMethodRequestSchema, signInResultSchema, signInStartSchema, signInWaitSchema, signOutRequestSchema,
  type OpenCodeSignInBridge,
} from '../shared/opencodeSignIn'
import { LOCAL_PROVIDER_SIGN_IN, localSignInRequestSchema, type LocalProviderSignInBridge } from '../shared/localProviderSignIn'
import { ANTIGRAVITY_CANCEL_INSTALL, ANTIGRAVITY_ENTERPRISE_SIGN_IN, ANTIGRAVITY_INSTALL, ANTIGRAVITY_INSTALL_PROGRESS, ANTIGRAVITY_REMOVE_DOWNLOADED, ANTIGRAVITY_SIGN_OUT,
  antigravityAccountDoneSchema, antigravityInstallProgressSchema, type AntigravityAccountBridge } from '../shared/antigravityAccount'
import { ANTIGRAVITY_SWARM_IMAGE, ANTIGRAVITY_SWARM_READ, ANTIGRAVITY_SWARM_RENDERER_ARGUMENT, antigravitySwarmBoardSchema, antigravitySwarmImageRequestSchema,
  antigravitySwarmImageSchema, antigravitySwarmReadRequestSchema, type AntigravitySwarmBridge } from '../shared/antigravitySwarm'
import { CURSOR_RENDERER_ARGUMENT, CURSOR_SIGN_IN_CANCEL, CURSOR_SIGN_IN_READ, CURSOR_SIGN_IN_REOPEN, CURSOR_SIGN_IN_START, CURSOR_SIGN_OUT, cursorSignInDoneSchema,
  cursorSignInRequestSchema, cursorSignInStartSchema, cursorSignInViewSchema, type CursorSignInBridge } from '../shared/cursorSignIn'
import {
  catalogueResultSchema, chooseModelsSchema, replaceKeySchema, OWN_SERVERS_CATALOGUE, OWN_SERVERS_CHOOSE, OWN_SERVERS_REPLACE_KEY, addRequestSchema, addResultSchema, checkRequestSchema, checkResultSchema, checkSavedRequestSchema, OWN_SERVERS_ADD, OWN_SERVERS_CHECK, OWN_SERVERS_CHECK_SAVED,
  OWN_SERVERS_LIST, OWN_SERVERS_REMOVE, OWN_SERVERS_RENDERER_ARGUMENT, ownServerListSchema, removeRequestSchema, removeResultSchema, type OwnServersBridge,
} from '../shared/ownModelServers'
import {
  OWN_SERVER_CLEANUP_MEASURE, OWN_SERVER_CLEANUP_MEASURED, OWN_SERVER_CLEANUP_RENDERER_ARGUMENT, ownCleanupChoiceSchema, ownCleanupMeasuredListSchema,
  ownCleanupMeasureResultSchema, type OwnServerCleanupBridge,
} from '../shared/ownServerCleanup'
import { NEXT_PROMPT_CHANGED, NEXT_PROMPT_READ, NEXT_PROMPT_RENDERER_ARGUMENT, NEXT_PROMPT_WATCHER_FIRST, NEXT_PROMPT_WATCHER_FIRST_CANCEL, nextPromptEntriesSchema, nextPromptEntrySchema, nextPromptSchema, type NextPromptBridge } from '../shared/nextPrompt'
import { THREAD_MOVE_ANSWER, THREAD_MOVE_PREPARE, THREAD_MOVE_START, THREAD_MOVES_CHANGED, THREAD_MOVES_READ, threadMoveAnswerRequestSchema, threadMoveAnswerSchema,
  threadMovePrepareRequestSchema, threadMovePrepareSchema, threadMovesViewSchema, threadMoveStartRequestSchema, threadMoveStartSchema,
  type ThreadMovesBridge } from '../shared/threadMoves'
import { CONTINUE_READ, CONTINUE_START, CONTINUE_RENDERER_ARGUMENT, continueReadRequestSchema, continueReadSchema, continueStartRequestSchema, continueStartSchema, type ContinueBridge } from '../shared/continueThread'
import {
  SCHEDULED_TASKS_CHANGED, SCHEDULED_TASKS_COMMAND, SCHEDULED_TASKS_READ, SCHEDULED_TASKS_RENDERER_ARGUMENT, scheduledTaskCommandSchema, scheduledTaskResultSchema,
  scheduledTasksStateSchema, type ScheduledTasksBridge,
} from '../shared/scheduledTasks'
import { COUNCIL_CHANGED, COUNCIL_COMMAND, COUNCIL_ESTIMATE, COUNCIL_READ, COUNCIL_RENDERER_ARGUMENT, councilChangedSchema, councilCommandResultSchema, councilCommandSchema, councilEstimateRequestSchema,
  councilEstimateSchema, councilViewsSchema, type CouncilBridge } from '../shared/council'
import { MAIN_CHECKOUT_CHANGED, MAIN_CHECKOUT_CHANGES, MAIN_CHECKOUT_COMMAND, MAIN_CHECKOUT_READ, MAIN_CHECKOUT_RENDERER_ARGUMENT, mainCheckoutChangesSchema, mainCheckoutCommandSchema,
  mainCheckoutStateSchema, type MainCheckoutBridge } from '../shared/mainCheckout'
import { GLASS_WINDOW_CHANGED, GLASS_WINDOW_SET, glassWindowRequestSchema, glassWindowResultSchema, parseGlassWindowArguments, type GlassWindowBridge, type GlassWindowState } from '../shared/glassWindow'
import { MAIN_ACTIVITY_CHANGED, MAIN_ACTIVITY_COMMAND, MAIN_ACTIVITY_READ, MAIN_ACTIVITY_RENDERER_ARGUMENT, MAIN_ACTIVITY_THREAD_SWITCH, mainActivityCommandSchema, mainActivityStateSchema, threadSwitchTimingSchema, type MainActivityBridge } from '../shared/mainActivity'
import { INTERFACE_LANGUAGE_CHANGED, INTERFACE_LANGUAGE_GET, interfaceLanguageStateSchema, parseInterfaceLanguageArgument, type InterfaceLanguageBridge } from '../shared/interfaceLanguageBridge'
import type { InterfaceLanguageState } from '../shared/interfaceLanguages'
import { DESKTOP_NOTIFICATIONS_RENDERER_ARGUMENT, NOTIFICATION_OPENED, NOTIFICATION_TEST, notificationOpeningSchema, notificationTestResultSchema, type NotificationsBridge } from '../shared/desktopNotifications'
import { USAGE_READ, USAGE_REFRESH, USAGE_CLEAR, USAGE_RENDERER_ARGUMENT, USAGE_HOSTS_MAX, usageQuerySchema, usageRefreshQuerySchema, usageClearQuerySchema, usageDashboardReadSchema, usageClearResultSchema, type UsageBridge } from '../shared/usageDashboard'
import { createToolsBridges } from './tools'
import { createCloudIphoneBridge } from './cloudIphone'
import { createThemesBridge } from './themes'
import { OMARCHY_SETUP_GET, OMARCHY_SETUP_COMMAND, OMARCHY_SETUP_CHANGED, OMARCHY_SETUP_FOCUS, omarchySetupCommandSchema, omarchySetupStateSchema, type OmarchySetupBridge } from '../shared/omarchySetup'
import { speechModelListSchema, speechModelStatusSchema } from '../shared/speechModel'
import { FILES_LIST, FILES_PREVIEW, FILES_COPY_PATH, FILES_REVEAL, FILES_REVEAL_LINK, FILES_PREVIEW_LINK, FILES_OPEN_LINK, FILES_LINKED_FILE, FILES_DOWNLOAD, FILES_DOWNLOAD_STOP, FILES_DOWNLOAD_SHOW, FILES_DOWNLOAD_OPEN, FILES_DOWNLOAD_PROGRESS, fileDownloadHandleSchema, fileDownloadProgressSchema, fileDownloadRequestSchema, fileDownloadSchema, fileDownloadStoppedSchema, fileLinkOpenedSchema, linkedFileViewRequestSchema, linkedFileViewSchema, fileLinkPreviewSchema, fileLinkRequestSchema, fileLinkSchema, fileListRequestSchema, fileRequestSchema, fileListingSchema, filePreviewSchema, filePathSchema, filesResultSchema, type FilesBridge } from '../shared/files'
import { AGENT_CHOOSE_PROJECT_DIRECTORY, AGENT_WORKING_COPY_OPTIONS, agentWorkingCopyOptionsSchema, agentWorkingCopyOptionsRequestSchema } from '../shared/agents'
import { AGENT_GIT_REFS, gitRefsPageSchema, gitRefsRequestSchema } from '../shared/gitRefs'
import { AGENT_GIT_CHANGED_FILES, gitChangedFilesRequestSchema, gitChangedFilesSchema } from '../shared/gitChangedFiles'
import { AGENT_GIT_PULL_REQUEST, AGENT_GIT_PULL_REQUEST_LIST, gitPullRequestListRequestSchema, gitPullRequestListResultSchema, gitPullRequestRequestSchema, gitPullRequestResultSchema } from '../shared/gitPullRequests'
import { AGENT_HOST_FOLDERS, hostFoldersClientRequestSchema, hostFoldersResultSchema } from '../shared/hostFolders'
import { z } from 'zod'
import { externalLinkSchema } from '../shared/externalLinks'
import { POPUP_COMMAND_TYPES, POPUP_FIT, POPUP_HIDE, POPUP_OPEN, POPUP_OPENED, POPUP_RENDERER_ARGUMENT, POPUP_SHORTCUT_REPLACE, POPUP_SHORTCUT_STATE_CHANGED, POPUP_SHORTCUT_STATE_GET,
  POPUP_SHOWN, POPUP_THREAD, popupFitSchema, popupOpenedSchema, popupOpenSchema, popupShortcutReplaceSchema, popupShortcutResultSchema, popupShortcutStateSchema,
  type PopupBridge, type PopupShortcutBridge } from '../shared/popup'
import { questionPageOpenResultSchema, questionPageOpenSchema } from '../shared/questionPageOpen'
import { systemSettingsPaneSchema } from '../shared/systemSettings'
import { MEMORY_GET, MEMORY_COMMAND, MEMORY_CHANGED, memorySnapshotSchema, memoryCommandSchema, type MemoryBridge } from '../shared/memory'
import { agentActivitySchema } from '../shared/agentActivity'
import { AGENT_THREAD_PROMPTS, agentThreadPromptsRequestSchema, agentThreadPromptsSchema } from '../shared/threadPrompts'
import { AGENT_THREAD_WORDS, agentThreadWordsRequestSchema, joinedThreadWordsSchema } from '../shared/threadWords'
import { AGENT_THREAD_MEDIA, agentThreadMediaResultSchema, agentThreadMediaWindowRequestSchema, AGENT_ATTACHMENT_CONTENT, AGENT_ATTACHMENT_PREVIEW, AGENT_ATTACHMENT_STAGE, AGENT_ATTACHMENT_STAGE_FILE, VIDEO_HAS_NO_PATH, agentAttachmentContentRequestSchema, agentAttachmentContentResultSchema, agentAttachmentHandleSchema, agentAttachmentStageRequestSchema, agentAttachmentStageFileRequestSchema, agentAttachmentPreviewRequestSchema, agentAttachmentPreviewResultSchema, AGENT_GET, AGENT_COMMAND, AGENT_STATE, AGENT_E2E, AGENT_THREAD_DETAIL, AGENT_THREAD_DETAIL_GET, AGENT_START_HANDOVER, AGENT_ACTIVITY_BODY, agentActivityBodyRequestSchema, agentStartHandoverSchema, agentThreadDetailRequestSchema, agentStateSchema, agentCommandSchema, agentModelCatalogRevisionSchema } from '../shared/agents'

import {
  APP_HIDE,
  APP_MINIMIZE,
  APP_RELOAD,
  APP_TOGGLE_MAXIMIZE,
  APP_MAXIMIZED,
  APP_WINDOW_HIDDEN,
  APP_WINDOW_VISIBLE,
  APP_QUIT,
  APP_SHOW,
  EXTERNAL_LINK_OPEN,
  QUESTION_PAGE_OPEN,
  SYSTEM_SETTINGS_OPEN,
  DICTATION_COMMAND,
  DICTATION_REQUEST,
  DICTATION_RECORD_GET,
  DICTATION_RECORDS_LIST,
  HISTORY_ADD,
  HISTORY_CLEAR,
  HISTORY_DELETE,
  HISTORY_LIST,
  HISTORY_SEARCH,
  HOTKEY_GET,
  HOTKEY_REPLACE,
  DICTATION_SHORTCUTS_REPLACE,
  DICTATION_SHORTCUTS_SUSPEND,
  DICTATION_KEYS_RECORD,
  DICTATION_KEYS_RECORD_CANCEL,
  DICTATION_KEYS_HELD,
  DICTATION_KEYS_TAKEN,
  KEY_LISTENER_PERMISSION_GET,
  KEY_LISTENER_PERMISSION_REQUEST,
  KEY_LISTENER_PERMISSION_CHANGED,
  OUTPUT_COPY_IMAGE,
  OUTPUT_DELIVER,
  RECOVERY_NOTICE,
  RECOVERY_NOTICE_LIST,
  PASTE_PERMISSION_NOTICE_DISMISS,
  TRANSCRIPTION_CANCEL,
  OPENROUTER_CHECK_KEY,
  OPENROUTER_LIST_MODELS,
  OPENROUTER_LIST_SPEECH_MODELS,
  SPEECH_MODEL_CHOOSE,
  SPEECH_MODEL_DOWNLOAD,
  SPEECH_MODEL_GET_STATUS,
  SPEECH_MODEL_LIST,
  SPEECH_MODEL_STATUS,
  TRANSCRIPTION_TRANSCRIBE,
  MICROPHONE_ENSURE_ACCESS,
  MICROPHONE_ACCESS_WAITING,
  SETTINGS_GET,
  SETTINGS_CHANGED,
  SETTINGS_RESET,
  SETTINGS_UPDATE,
  STARTUP_GET,
  TRANSCRIPT_POLISH,
  STARTUP_SET,
  UPDATE_CHECK,
  UPDATE_DOWNLOAD,
  UPDATE_GET_STATUS,
  UPDATE_CHECK_REQUESTED,
  SETTINGS_OPEN_REQUESTED,
  UPDATE_INSTALL,
  UPDATE_STATUS,
  WIDGET_DRAG,
  WIDGET_PRESENTATION,
  WIDGET_PUBLISH,
  WIDGET_STATE,
  WIDGET_VISIBILITY,
} from '../shared/channels'
import {
  dictationCommandSchema,
  microphoneAccessWaitingSchema,
  openRouterKeyCheckSchema,
  openRouterModelListSchema,
  cloudSpeechModelListSchema,
  transcriptionResultSchema,
  widgetDragSchema,
  widgetPresentationPayloadSchema,
  transcriptPolishResultSchema,
  updateStatusSchema,
  widgetSnapshotSchema,
  widgetVisibilitySchema,
  LIVING_OWL_RENDERER_ARGUMENT,
  type SottoBridge,
  type SottoWidgetBridge,
  type WidgetDragPayload,
  type WidgetPresentationPayload,
} from '../shared/contracts'
import { historyEntrySchema } from '../shared/history'
import { dictationRecordSchema, dictationRecordsSchema } from '../shared/dictationRecord'
import {
  PLATFORM_ARGUMENT_PREFIX,
  resolvePlatform,
  type SottoPlatform,
} from '../shared/platform'
import { settingsSchema } from '../shared/settings'
import { pastePermissionNoticeCodeSchema, recoveryNoticeEventSchema, recoveryNoticesSchema } from '../shared/recoveryNotice'
import {
  E2E_BROWSER_AGENT_CHANNEL, e2eBrowserAgentSchema, e2eBrowserAgentResultSchema, E2E_HOST_SETUP_TOOL_CHANNEL, e2eHostSetupToolSchema, E2E_VISUAL_TOOL_CHANNEL, e2eVisualToolSchema, E2E_MEDIA_TOOL_CHANNEL, E2E_DELEGATION_TOOL_CHANNEL, e2eDelegationToolSchema, E2E_PLUGIN_TOOL_CHANNEL, e2ePluginToolSchema, E2E_SECRET_TOOL_CHANNEL, e2eSecretToolSchema,
  E2E_SNAPSHOT_CHANNEL,
  E2E_TRIGGER_SHORTCUT_CHANNEL,
  e2eScenarioSchema,
  e2eSnapshotSchema,
  type SottoE2EBridge,
} from '../shared/e2e'

type RendererListener = (event: unknown, ...args: unknown[]) => void

export interface IpcRendererAdapter {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  on(channel: string, listener: RendererListener): unknown
  removeListener(channel: string, listener: RendererListener): unknown
}

export interface ContextBridgeAdapter {
  exposeInMainWorld(name: string, value: unknown): void
}

const historyEntriesSchema = z.array(historyEntrySchema)
const settingsChangedSchema = settingsSchema.strict()
const hotkeyResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['conflict', 'invalid', 'unavailable']),
      message: z.string().max(8000).optional(),
    })
    .strict(),
])
const unavailableSchema = z.object({ ok: z.literal(false), reason: z.literal('unavailable') }).strict()
/** Watcher's first-start suggestion (ADR-0173): the model it is asked on, and what main answers. */
const watcherFirstModelSchema = z.string().min(1).max(512)
const watcherFirstAnswerSchema = nextPromptSchema.nullable()
const dictationShortcutsChangeSchema = z.object({ press: z.array(z.string().min(1).max(64)).min(1).max(4), hold: z.array(z.string().min(1).max(64)).max(4), standby: z.boolean().optional() }).strict()
const dictationShortcutsResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }).strict(),
  z.object({ ok: z.literal(false), reason: z.enum(['conflict', 'invalid', 'unavailable']), chord: z.string().max(64).optional(), message: z.string().max(8000).optional() }).strict(),
])
const keyRecordResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('recorded'), chord: z.string().min(1).max(64) }).strict(),
  z.object({ kind: z.literal('cancelled') }).strict(),
  z.object({ kind: z.literal('unsupported-key') }).strict(),
  z.object({ kind: z.literal('unavailable') }).strict(),
])
const keyListenerPermissionSchema = z.enum(['granted', 'denied', 'not-needed', 'unsupported'])
const heldKeysSchema = z.array(z.string().min(1).max(16)).max(8)
const commandResultSchema = z.union([z.object({ ok: z.literal(true) }).strict(), unavailableSchema])
const updateResponseSchema = z.union([updateStatusSchema, unavailableSchema])
const outputResultSchema = z.union([z.enum(['pasted', 'copied', 'clipboard-unavailable', 'empty']), unavailableSchema])
const startupStateSchema = z.object({ enabled: z.boolean(), supported: z.boolean().optional(), approvalRequired: z.boolean().optional() }).strict()
const voidSchema = z.undefined()
/** Whether a thread's mail grant was ended. */
const mailGrantStoppedSchema = z.boolean()
const booleanSchema = z.boolean()
const nullSchema = z.null()
const projectDirectorySchema = z.string().min(1).max(4_096).nullable()
const mainCheckoutProjectIdSchema = z.string().min(1).max(256)
const hotkeyChordSchema = z.string().nullable()
const dictationKeyRoleSchema = z.enum(['press', 'hold'])
const startHandoverResultSchema = agentStartHandoverSchema.nullable()
const activityBodyResultSchema = agentActivitySchema.nullable()
const threadPromptsResultSchema = agentThreadPromptsSchema.nullable()
const threadWordsResultSchema = joinedThreadWordsSchema.nullable()
const usageClearResultsSchema = usageClearResultSchema.array().max(USAGE_HOSTS_MAX)
const cursorSignInReadSchema = cursorSignInViewSchema.nullable()
const fileListingResultSchema = filesResultSchema(fileListingSchema)
const filePreviewResultSchema = filesResultSchema(filePreviewSchema)
const filePathResultSchema = filesResultSchema(filePathSchema)
const fileLinkResultSchema = filesResultSchema(fileLinkSchema)
const fileLinkPreviewResultSchema = filesResultSchema(fileLinkPreviewSchema)
const fileLinkOpenedResultSchema = filesResultSchema(fileLinkOpenedSchema)
const linkedFileViewResultSchema = filesResultSchema(linkedFileViewSchema)
const fileDownloadResultSchema = filesResultSchema(fileDownloadSchema)
const fileDownloadStoppedResultSchema = filesResultSchema(fileDownloadStoppedSchema)
const requestDraftsSchema = requestDraftSchema.array()
const requestDraftResultSchema = requestDraftSchema.nullable()
const dictationRecordResultSchema = dictationRecordSchema.nullable()

async function invokeParsed<Output>(
  renderer: IpcRendererAdapter,
  channel: string,
  schema: z.ZodType<Output>,
  ...args: unknown[]
): Promise<Output> {
  return schema.parse(await renderer.invoke(channel, ...args))
}

/**
 * What a subscription checks a payload with. A schema satisfies it, and so does the structural
 * guard the state channels use.
 */
interface PayloadCheck<Output> {
  safeParse: (value: unknown) => { success: true; data: Output } | { success: false }
}

/**
 * The state channels carry Sotto's own state, sent by Sotto's own main process over a private
 * channel on this machine, and they are by far the largest and most frequent payloads on the
 * bridge: revalidating every thread's history costs more than the whole rest of the trip from main
 * to the window, many times a second while an agent works. A structural check is what this side
 * needs — it is the shape of the payload, not its trustworthiness, that could still surprise us.
 * A command's answer, a thread's history and a whole read are the same payloads, checked the same way (`invokeTrusted`,
 * ADR-0028's November 20, 2026 amendment). Every other channel keeps its schema.
 */
export function trustedState<Output>(key: string): PayloadCheck<Output> {
  return {
    safeParse: value => typeof value === 'object' && value !== null && key in value
      ? { success: true, data: value as Output }
      : { success: false },
  }
}

/**
 * An answer from main that is one of the state channels' own payloads, a command's answer (a state) or a thread's history,
 * checked for its shape as they are (`trustedState`), and refused when it is not that shape. The same states and histories
 * already reach the window this way as broadcasts and pushes. Parsing them whole cost the owner's window about 2 s a minute
 * on November 20, 2026, up to tens of milliseconds for one history of 2,000 activity records (#2733).
 */
async function invokeTrusted<Output>(renderer: IpcRendererAdapter, channel: string, check: PayloadCheck<Output>, ...args: unknown[]): Promise<Output> {
  const checked = check.safeParse(await renderer.invoke(channel, ...args))
  if (!checked.success) throw new Error('AGENT_REPLY_UNEXPECTED')
  return checked.data
}

/**
 * A command's answer checked as a state is (`trustedState`), and its model catalogs by their own schema: an answer names
 * each catalog by its revision and never carries one whole (ADR-0028), so one that does is refused here as it always was.
 */
export function trustedReceipt<Output extends { readonly host: unknown }>(): PayloadCheck<Output> {
  const state = trustedState<Output>('host')
  return {
    safeParse: value => {
      const checked = state.safeParse(value)
      if (!checked.success) return checked
      const host = checked.data.host as { models?: unknown; clientHosts?: readonly { models?: unknown }[] } | null
      const revisions = typeof host === 'object' && host !== null && agentModelCatalogRevisionSchema.safeParse(host.models).success
        && (host.clientHosts === undefined || (Array.isArray(host.clientHosts) && host.clientHosts.every(client => agentModelCatalogRevisionSchema.safeParse(client?.models).success)))
      return revisions ? checked : { success: false }
    },
  }
}

/** A thread's history as `trustedState` checks one, or none: main answers null for a thread it does not hold. */
export function trustedDetail(): PayloadCheck<import('../shared/agents').AgentThreadDetail | null> {
  const detail = trustedState<import('../shared/agents').AgentThreadDetail>('threadId')
  return { safeParse: value => value === null ? { success: true, data: null } : detail.safeParse(value) }
}

function subscribe<Output>(
  renderer: IpcRendererAdapter,
  channel: string,
  schema: PayloadCheck<Output>,
  listener: (payload: Output) => void,
): () => void {
  const wrapped: RendererListener = (_event, ...args) => {
    if (args.length !== 1) {
      return
    }
    const result = schema.safeParse(args[0])
    if (result.success) {
      listener(result.data)
    }
  }
  renderer.on(channel, wrapped)

  let subscribed = true
  return () => {
    if (!subscribed) {
      return
    }
    subscribed = false
    renderer.removeListener(channel, wrapped)
  }
}

function createBufferedSubscription<Output>(
  renderer: IpcRendererAdapter,
  channel: string,
  schema: z.ZodType<Output>,
  capacity: number,
): (listener: (payload: Output) => void) => () => void {
  const buffered: Output[] = []
  const listeners = new Set<(payload: Output) => void>()
  renderer.on(channel, (_event, ...args) => {
    if (args.length !== 1) return
    const result = schema.safeParse(args[0])
    if (!result.success) return
    if (listeners.size > 0) {
      for (const listener of [...listeners]) {
        if (listeners.has(listener)) listener(result.data)
      }
    } else {
      buffered.push(result.data)
      if (buffered.length > capacity) buffered.splice(0, buffered.length - capacity)
    }
  })
  return (nextListener) => {
    // Each registration owns its unsubscribe, even when callers use the same callback.
    const listener = (payload: Output): void => {
      try { nextListener(payload) }
      catch { /* A subscriber cannot stop delivery to others. Never log state or exception bodies. */ }
    }
    listeners.add(listener)
    const replay = buffered.splice(0)
    for (const payload of replay) {
      if (!listeners.has(listener)) break
      listener(payload)
    }
    let subscribed = true
    return () => {
      if (!subscribed) return
      subscribed = false
      listeners.delete(listener)
    }
  }
}

function validatedRoutedCommand(command: import('../shared/agents').AgentCommand): import('../shared/agents').AgentCommand {
  agentCommandSchema.parse(mapHostReferences(command, id => parseHostEntityKey(id)?.id ?? id))
  return command
}

function createAgentBridge(renderer: IpcRendererAdapter): import('../shared/agents').AgentWireBridge {
  return Object.freeze({
    get: async () => invokeTrusted(renderer, AGENT_GET, trustedState<import('../shared/agents').AgentState>('host')),
    attachmentPreview: async (request: import('../shared/agents').AgentAttachmentPreviewRequest) =>
      invokeParsed(renderer, AGENT_ATTACHMENT_PREVIEW, agentAttachmentPreviewResultSchema, agentAttachmentPreviewRequestSchema.parse(request)),
    // A tile or the viewer reads one picture a thread's record names (ADR-0170).
    threadMedia: async (request: import('../shared/agents').AgentThreadMediaWindowRequest) =>
      invokeParsed(renderer, AGENT_THREAD_MEDIA, agentThreadMediaResultSchema, agentThreadMediaWindowRequestSchema.parse(request)),
    // The composer stages a screenshot once and carries its handle; a chip reads its image back (ADR-0031).
    stageAttachment: async (request: import('../shared/agents').AgentAttachmentStageRequest) =>
      invokeParsed(renderer, AGENT_ATTACHMENT_STAGE, agentAttachmentHandleSchema, agentAttachmentStageRequestSchema.parse(request)),
    // A video too large to read into the window goes by the path of the file the user dropped or chose (ADR-0131,
    // November 9 amendment). The window never sees the path; a file with none, such as a pasted one, is refused.
    stageAttachmentFile: async ({ file, ...request }: Omit<import('../shared/agents').AgentAttachmentStageFileRequest, 'path'> & { readonly file: File }) => {
      // As Electron documents it: the File the window hands across the bridge, its path read here and never handed back.
      const path = ((): string => { try { return webUtils.getPathForFile(file) } catch { return '' } })()
      if (!path) return Promise.reject(new Error(VIDEO_HAS_NO_PATH))
      return invokeParsed(renderer, AGENT_ATTACHMENT_STAGE_FILE, agentAttachmentHandleSchema, agentAttachmentStageFileRequestSchema.parse({ ...request, path }))
    },
    attachmentContent: async (request: import('../shared/agents').AgentAttachmentContentRequest) =>
      invokeParsed(renderer, AGENT_ATTACHMENT_CONTENT, agentAttachmentContentResultSchema, agentAttachmentContentRequestSchema.parse(request)),
    chooseProjectDirectory: async () => invokeParsed(renderer, AGENT_CHOOSE_PROJECT_DIRECTORY, projectDirectorySchema),
    workingCopyOptions: async (projectId: string) => invokeParsed(renderer, AGENT_WORKING_COPY_OPTIONS, agentWorkingCopyOptionsSchema, agentWorkingCopyOptionsRequestSchema.parse(projectId)),
    gitRefs: async (request: import('../shared/gitRefs').GitRefsRequest) => invokeParsed(renderer, AGENT_GIT_REFS, gitRefsPageSchema, gitRefsRequestSchema.parse(request)),
    gitChangedFiles: async (request: import('../shared/gitChangedFiles').GitChangedFilesRequest) => invokeParsed(renderer, AGENT_GIT_CHANGED_FILES, gitChangedFilesSchema, gitChangedFilesRequestSchema.parse(request)),
    gitPullRequest: async (request: import('../shared/gitPullRequests').GitPullRequestRequest) => invokeParsed(renderer, AGENT_GIT_PULL_REQUEST, gitPullRequestResultSchema, gitPullRequestRequestSchema.parse(request)),
    gitPullRequestList: async (request: import('../shared/gitPullRequests').GitPullRequestListRequest) => invokeParsed(renderer, AGENT_GIT_PULL_REQUEST_LIST, gitPullRequestListResultSchema, gitPullRequestListRequestSchema.parse(request)),
    hostFolders: async (request: import('../shared/hostFolders').HostFoldersClientRequest) => invokeParsed(renderer, AGENT_HOST_FOLDERS, hostFoldersResultSchema, hostFoldersClientRequestSchema.parse(request)),
    threadDetail: async (threadId: string) => invokeTrusted(renderer, AGENT_THREAD_DETAIL_GET, trustedDetail(), agentThreadDetailRequestSchema.parse(threadId)),
    startHandover: async (threadId: string) => invokeParsed(renderer, AGENT_START_HANDOVER, startHandoverResultSchema, agentThreadDetailRequestSchema.parse(threadId)),
    // One record of a remote thread whole, for a row whose body its host sent cut (ADR-0025, October 18 amendment).
    activityBody: async (request: import('../shared/agents').AgentActivityBodyRequest) => invokeParsed(renderer, AGENT_ACTIVITY_BODY, activityBodyResultSchema, agentActivityBodyRequestSchema.parse(request)),
    // The prompts above a pane's window, for the message scrubber (ADR-0109).
    threadPrompts: async (request: import('../shared/threadPrompts').AgentThreadPromptsRequest) => invokeParsed(renderer, AGENT_THREAD_PROMPTS, threadPromptsResultSchema, agentThreadPromptsRequestSchema.parse(request)),
    threadWords: async (request: import('../shared/threadWords').AgentThreadWordsRequest) => invokeParsed(renderer, AGENT_THREAD_WORDS, threadWordsResultSchema, agentThreadWordsRequestSchema.parse(request)),
    // Whole details and the deltas between them share this channel, so the shape they share is the guard.
    onThreadDetail: (listener: (update: import('../shared/agents').AgentThreadDetailUpdate) => void) => subscribe(renderer, AGENT_THREAD_DETAIL,
      trustedState<import('../shared/agents').AgentThreadDetailUpdate>('threadId'), listener),
    // A command's answer is a receipt (issue #323): its catalogs are named by catalog revision, and the page
    // puts them back from what the broadcast sent it, the same way it does for an omitted broadcast catalog.
    // See src/renderer/src/agents/agentStateCatalogs.ts.
    command: async (command: import('../shared/agents').AgentCommand) => invokeTrusted(renderer, AGENT_COMMAND, trustedReceipt<import('../shared/agents').AgentCommandReceipt>(), validatedRoutedCommand(command)),
    commandWithChangedThreadRecords: async (command: import('../shared/agents').AgentCommand) => invokeTrusted(renderer, AGENT_COMMAND, trustedReceipt<import('../shared/agents').AgentCommandChangedThreadRecordsReceipt>(), validatedRoutedCommand(command), { changedThreadRecords: true }),
    // The broadcast may omit a model catalog this window already has (issue #286), and carries only the
    // thread records that changed since this window's last broadcast (issue #1330), coded as
    // AgentStateBroadcast rather than AgentState. This crosses to the page unreassembled on purpose:
    // contextBridge copies whatever a listener is called with back across the isolated-world boundary,
    // so putting the catalog back here would clone it again on the way out, defeating most of what
    // omitting it saved. The page puts both back; see src/renderer/src/agents/agentStateCatalogs.ts.
    onState: (listener: (state: import('../shared/agents').AgentStateBroadcast) => void) => subscribe(renderer, AGENT_STATE,
      trustedState<Record<string, unknown>>('host'), raw => listener(raw as import('../shared/agents').AgentStateBroadcast)),
  })
}

export function createSottoBridge(
  renderer: IpcRendererAdapter,
  platform: SottoPlatform,
  watcherEnabled = false,
  usageEnabled = false,
  delegationEnabled = false,
  continueEnabled = false,
  opencodeEnabled = false,
  /** A host's OpenCode signed in from Settings > Hosts & phones (#1107): on whenever OpenCode is not held, local host or not. */
  opencodeHostsEnabled = false,
  /** Main's watch on itself and Record a minute (ADR-0098): only while the `main-freeze` Owl feature is on. */
  mainActivityEnabled = false,
  /** Notifications when a thread has finished or needs the user (ADR-0117): only while the Owl feature is on, on a Mac that can show them. */
  desktopNotificationsEnabled = false,
  /** The machines line and Settings' Where new workers start (#1032): only while Watcher and Work across machines are on. */
  watcherMachinesEnabled = false,
  /** Cursor's sign-in from its tile (ADR-0128): only while Cursor's Owl feature is on. */
  cursorEnabled = false,
  /** The interface language as the window was made (ADR-0123): only while the `interface-language` Owl feature is on. */
  interfaceLanguage: InterfaceLanguageState | null = null,
  /** The user's own model servers (ADR-0124): only while the `own-model-servers` Owl feature is on and OpenCode runs here. */
  ownServersEnabled = false,
  /** Next prompts after a finished turn (ADR-0132): only while the `next-prompt` Owl feature is on and this computer runs threads. */
  nextPromptEnabled = false,
  /** AI cleanup on the user's own model servers (ADR-0136): only while its Owl feature runs, with the two it builds on. */
  ownServerCleanupEnabled = false,
  /** Keep main up to date (ADR-0142): only while the `keep-main-current` Owl feature is on and the local host runs. */
  mainCheckoutEnabled = false,
  /** The see-through window as main made it (ADR-0150): only while the `glass-theme` Owl feature is on. */
  glassWindow: GlassWindowState | null = null,
  /** The Council (ADR-0177): only while the `council` Owl feature is on and this computer runs threads. */
  councilEnabled = false,
  /** The popup's shortcut row and its Open in Sotto (ADR-0181): only while the `popup` Owl feature is on. */
  popupEnabled = false,
  dictationTiming = false,
  /** Dynamic threads' record in Settings and Give it to another model… (ADR-0191): only while the `dynamic-threads` Owl feature is on. */
  dynamicThreadsEnabled = false,
  /** Parent-to-parent thread coordination views (ADR-0216): only while the `parent-thread-coordination` Owl feature is on. */
  parentCoordinationEnabled = false,
  /** Mods (ADR-0217): only while the `mods` Owl feature is on. */
  modsEnabled = false,
  /** Scheduled tasks and playbooks (ADR-0218): only while the `scheduled-tasks` Owl feature is on. */
  scheduledTasksEnabled = false,
  /** Secret requests' card (ADR-0219): only while the `secret-requests` Owl feature is on and this computer runs threads. */
  secretRequestsEnabled = false,
  /** Antigravity native `/swarm` board (ADR-0223): only while the `antigravity-swarm-board` Owl feature is on. */
  antigravitySwarmBoardEnabled = false,
  connectEnabled = false,
): SottoBridge {
  const onDictationCommand = createBufferedSubscription(
    renderer,
    DICTATION_COMMAND,
    dictationCommandSchema,
    16,
  )
  const onSettingsChanged = createBufferedSubscription(
    renderer,
    SETTINGS_CHANGED,
    settingsChangedSchema,
    1,
  )
  const onRecoveryNotice = createBufferedSubscription(
    renderer,
    RECOVERY_NOTICE,
    recoveryNoticeEventSchema,
    2,
  )
  const onSpeechModelStatus = createBufferedSubscription(
    renderer,
    SPEECH_MODEL_STATUS,
    speechModelStatusSchema,
    1,
  )
  const onUpdateStatus = createBufferedSubscription(
    renderer,
    UPDATE_STATUS,
    updateStatusSchema,
    1,
  )
  // Main says so once the page has loaded, before the renderer may be listening, so the last answer is kept for it.
  const onWindowVisible = createBufferedSubscription(
    renderer,
    APP_WINDOW_VISIBLE,
    booleanSchema,
    1,
  )
  const bridge: SottoBridge = {
    ...(dictationTiming ? { dictationTiming: createDictationTimingBridge(renderer) } : {}),
    ...(dynamicThreadsEnabled ? { dynamicRecord: Object.freeze<DynamicRecordBridge>({
      read: async () => invokeParsed(renderer, DYNAMIC_RECORD_READ, dynamicRecordReadSchema),
      clear: async () => invokeParsed(renderer, DYNAMIC_RECORD_CLEAR, dynamicRecordReadSchema),
    }) } : {}),
    ...(usageEnabled ? { usage: Object.freeze<UsageBridge>({
      read: async query => invokeParsed(renderer, USAGE_READ, usageDashboardReadSchema, usageQuerySchema.parse(query)),
      refresh: async query => invokeParsed(renderer, USAGE_REFRESH, usageDashboardReadSchema, usageRefreshQuerySchema.parse(query)),
      clear: async query => invokeParsed(renderer, USAGE_CLEAR, usageClearResultsSchema, usageClearQuerySchema.parse(query)),
    }) } : {}),
    // Every machine's check queue (#1312): only where the machines line is, so stable's window has no such bridge.
    ...(watcherMachinesEnabled ? { checks: Object.freeze<CheckQueuesBridge>({
      read: async () => invokeParsed(renderer, CHECK_QUEUES_READ, checkQueuesViewSchema),
      onChanged: listener => subscribe(renderer, CHECK_QUEUES_CHANGED, checkQueuesViewSchema, listener),
    }) } : {}),
    // Moving threads to another machine (#1178): only where the machines line is, so stable's window has no such bridge.
    // Main registers it only where it built the service; a call without one is refused there.
    ...(watcherMachinesEnabled ? { threadMoves: Object.freeze<ThreadMovesBridge>({
      prepare: async request => invokeParsed(renderer, THREAD_MOVE_PREPARE, threadMovePrepareSchema, threadMovePrepareRequestSchema.parse(request)),
      start: async request => invokeParsed(renderer, THREAD_MOVE_START, threadMoveStartSchema, threadMoveStartRequestSchema.parse(request)),
      read: async () => invokeParsed(renderer, THREAD_MOVES_READ, threadMovesViewSchema),
      answer: async request => invokeParsed(renderer, THREAD_MOVE_ANSWER, threadMoveAnswerSchema, threadMoveAnswerRequestSchema.parse(request)),
      onChanged: listener => subscribe(renderer, THREAD_MOVES_CHANGED, threadMovesViewSchema, listener),
    }) } : {}),
    // Delegation between threads (ADR-0081): only while the Owl list turns it on, so stable's window has no such bridge.
    ...(delegationEnabled ? { delegations: Object.freeze<DelegationsBridge>({
      read: async request => invokeParsed(renderer, DELEGATIONS_READ, delegationsReadSchema, delegationsRequestSchema.parse(request)),
      brief: async request => invokeParsed(renderer, DELEGATION_BRIEF_READ, delegationBriefSchema, delegationBriefRequestSchema.parse(request)),
      // A check's reply on a press (#1312): only where checks are offered, with Watcher and Work across machines on.
      ...(watcherMachinesEnabled ? { checkReply: async request => invokeParsed(renderer, DELEGATION_CHECK_REPLY_READ, delegationCheckReplySchema, delegationCheckReplyRequestSchema.parse(request)) } : {}),
      // Give it to another model… on a Dynamic thread's worker row (ADR-0191): only while its Owl feature is on.
      ...(dynamicThreadsEnabled ? { give: async request => invokeParsed(renderer, DELEGATION_GIVE, delegationGiveResultSchema, delegationGiveRequestSchema.parse(request)) } : {}),
      onChanged: listener => subscribe(renderer, DELEGATIONS_CHANGED, delegationsChangedSchema, listener),
    }) } : {}),
    // Parent-to-parent thread coordination (ADR-0216): only while its Owl feature is on, so stable's window has no bridge.
    ...(parentCoordinationEnabled ? { coordination: Object.freeze<CoordinationBridge>({
      read: async request => invokeParsed(renderer, COORDINATION_READ, coordinationReadSchema, coordinationReadRequestSchema.parse(request)),
      reply: async request => invokeParsed(renderer, COORDINATION_REPLY_READ, coordinationReplySchema, coordinationReplyRequestSchema.parse(request)),
      onChanged: listener => subscribe(renderer, COORDINATION_CHANGED, coordinationChangedSchema, listener),
    }) } : {}),
    // Antigravity native `/swarm` board (ADR-0223): only while its Owl feature is on, so stable's window has no bridge.
    ...(antigravitySwarmBoardEnabled ? { antigravitySwarm: Object.freeze<AntigravitySwarmBridge>({
      read: async request => invokeParsed(renderer, ANTIGRAVITY_SWARM_READ, antigravitySwarmBoardSchema, antigravitySwarmReadRequestSchema.parse(request)),
      image: async request => invokeParsed(renderer, ANTIGRAVITY_SWARM_IMAGE, antigravitySwarmImageSchema, antigravitySwarmImageRequestSchema.parse(request)),
    }) } : {}),
    // A secret request's values go to main once, on their own channel, and nothing returned carries one (ADR-0219).
    ...(secretRequestsEnabled ? { secretRequests: Object.freeze<SecretRequestsBridge>({
      answer: async request => invokeParsed(renderer, SECRET_REQUESTS_ANSWER, secretRequestAnswerResultSchema, secretRequestAnswerSchema.parse(request)),
    }) } : {}),
    // Mods (ADR-0217): only while its Owl feature is on, so stable's window has no such bridge.
    ...(modsEnabled ? { mods: Object.freeze<ModsBridge>({
      list: async () => invokeParsed(renderer, MODS_LIST, modsListSchema),
      make: async request => invokeParsed(renderer, MODS_MAKE, modMakeResultSchema, modMakeRequestSchema.parse(request)),
      openFolder: async () => { await renderer.invoke(MODS_OPEN_FOLDER) },
      reveal: async id => { await renderer.invoke(MODS_REVEAL, modIdRequestSchema.parse({ id })) },
      remove: async id => invokeParsed(renderer, MODS_REMOVE, modRemoveResultSchema, modIdRequestSchema.parse({ id })),
      onChanged: listener => subscribe(renderer, MODS_CHANGED, modsListSchema, listener),
      onAllOff: listener => subscribe(renderer, MODS_ALL_OFF, modsAllOffSchema, () => listener()),
    }) } : {}),
    // Scheduled tasks (ADR-0218): only while the Owl list turns them on. No answer carries a webhook secret.
    ...(scheduledTasksEnabled ? { scheduledTasks: Object.freeze<ScheduledTasksBridge>({
      read: async () => invokeParsed(renderer, SCHEDULED_TASKS_READ, scheduledTasksStateSchema),
      command: async command => invokeParsed(renderer, SCHEDULED_TASKS_COMMAND, scheduledTaskResultSchema, scheduledTaskCommandSchema.parse(command)),
      onChanged: listener => subscribe(renderer, SCHEDULED_TASKS_CHANGED, scheduledTasksStateSchema, listener),
    }) } : {}),
    // Signing Sotto's OpenCode in to model sources (#1104): only while OpenCode's Owl feature is on. A key goes to main
    // once and nothing returned carries one.
    ...(opencodeEnabled ? { opencode: Object.freeze<OpenCodeSignInBridge>({
      sources: async () => invokeParsed(renderer, OPENCODE_SOURCES_READ, modelSourcesSchema),
      signInWithKey: async request => invokeParsed(renderer, OPENCODE_SIGN_IN_KEY, signInResultSchema, signInKeyRequestSchema.parse(request)),
      startBrowserSignIn: async request => invokeParsed(renderer, OPENCODE_SIGN_IN_BROWSER, signInStartSchema, signInMethodRequestSchema.parse(request)),
      useExternalSignIn: async request => invokeParsed(renderer, OPENCODE_SIGN_IN_EXTERNAL, signInResultSchema, signInMethodRequestSchema.parse(request)),
      wait: async request => invokeParsed(renderer, OPENCODE_SIGN_IN_WAIT, signInWaitSchema, signInAttemptRequestSchema.parse(request)),
      finish: async request => invokeParsed(renderer, OPENCODE_SIGN_IN_FINISH, signInWaitSchema, signInFinishRequestSchema.parse(request)),
      reopen: async request => invokeParsed(renderer, OPENCODE_SIGN_IN_REOPEN, signInDoneSchema, signInAttemptRequestSchema.parse(request)),
      cancel: async request => invokeParsed(renderer, OPENCODE_SIGN_IN_CANCEL, signInDoneSchema, signInAttemptRequestSchema.parse(request)),
      signOut: async request => invokeParsed(renderer, OPENCODE_SIGN_OUT, signInResultSchema, signOutRequestSchema.parse(request)),
    }) } : {}),
    // A provider's sign-in from its row in Settings › Providers (ADR-0200). The page's address stays in main.
    providerSignIn: Object.freeze<LocalProviderSignInBridge>({
      signIn: async request => invokeParsed(renderer, LOCAL_PROVIDER_SIGN_IN, providerSignInResultSchema, localSignInRequestSchema.parse(request)),
    }),
    // Antigravity's Gemini Enterprise sign-in and Sign out from its row (ADR-0212).
    antigravity: Object.freeze<AntigravityAccountBridge>({
      enterpriseSignIn: async () => invokeParsed(renderer, ANTIGRAVITY_ENTERPRISE_SIGN_IN, antigravityAccountDoneSchema),
      signOut: async () => invokeParsed(renderer, ANTIGRAVITY_SIGN_OUT, antigravityAccountDoneSchema),
      install: async () => invokeParsed(renderer, ANTIGRAVITY_INSTALL, antigravityAccountDoneSchema),
      installProgress: async () => invokeParsed(renderer, ANTIGRAVITY_INSTALL_PROGRESS, antigravityInstallProgressSchema),
      cancelInstall: async () => invokeParsed(renderer, ANTIGRAVITY_CANCEL_INSTALL, antigravityAccountDoneSchema),
      removeDownloaded: async () => invokeParsed(renderer, ANTIGRAVITY_REMOVE_DOWNLOADED, antigravityAccountDoneSchema),
    }),
    // Cursor's sign-in from its tile (ADR-0128): only while Cursor's Owl feature is on. The page's address stays in main.
    ...(cursorEnabled ? { cursor: Object.freeze<CursorSignInBridge>({
      start: async () => invokeParsed(renderer, CURSOR_SIGN_IN_START, cursorSignInStartSchema),
      read: async request => invokeParsed(renderer, CURSOR_SIGN_IN_READ, cursorSignInReadSchema, cursorSignInRequestSchema.parse(request)),
      reopen: async request => invokeParsed(renderer, CURSOR_SIGN_IN_REOPEN, cursorSignInDoneSchema, cursorSignInRequestSchema.parse(request)),
      cancel: async request => invokeParsed(renderer, CURSOR_SIGN_IN_CANCEL, cursorSignInDoneSchema, cursorSignInRequestSchema.parse(request)),
      signOut: async () => invokeParsed(renderer, CURSOR_SIGN_OUT, cursorSignInDoneSchema),
    }) } : {}),
    // The user's own model servers (ADR-0124): only while their Owl feature is on. A key goes to main once and nothing
    // returned carries one.
    ...(ownServersEnabled ? { ownServers: Object.freeze<OwnServersBridge>({
      catalogue: async () => invokeParsed(renderer, OWN_SERVERS_CATALOGUE, catalogueResultSchema),
      chooseModels: async request => invokeParsed(renderer, OWN_SERVERS_CHOOSE, addResultSchema, chooseModelsSchema.parse(request)),
      replaceKey: async request => invokeParsed(renderer, OWN_SERVERS_REPLACE_KEY, addResultSchema, replaceKeySchema.parse(request)),
      list: async () => invokeParsed(renderer, OWN_SERVERS_LIST, ownServerListSchema),
      check: async request => invokeParsed(renderer, OWN_SERVERS_CHECK, checkResultSchema, checkRequestSchema.parse(request)),
      add: async request => invokeParsed(renderer, OWN_SERVERS_ADD, addResultSchema, addRequestSchema.parse(request)),
      checkSaved: async request => invokeParsed(renderer, OWN_SERVERS_CHECK_SAVED, checkResultSchema, checkSavedRequestSchema.parse(request)),
      remove: async request => invokeParsed(renderer, OWN_SERVERS_REMOVE, removeResultSchema, removeRequestSchema.parse(request)),
    }) } : {}),
    ...(ownServerCleanupEnabled ? { ownServerCleanup: Object.freeze<OwnServerCleanupBridge>({
      measure: async choice => invokeParsed(renderer, OWN_SERVER_CLEANUP_MEASURE, ownCleanupMeasureResultSchema, ownCleanupChoiceSchema.parse(choice)),
      measured: async () => invokeParsed(renderer, OWN_SERVER_CLEANUP_MEASURED, ownCleanupMeasuredListSchema),
    }) } : {}),
    ...(mainActivityEnabled ? { mainActivity: Object.freeze<MainActivityBridge>({
      read: async () => invokeParsed(renderer, MAIN_ACTIVITY_READ, mainActivityStateSchema),
      command: async command => invokeParsed(renderer, MAIN_ACTIVITY_COMMAND, mainActivityStateSchema, mainActivityCommandSchema.parse(command)),
      onChanged: listener => subscribe(renderer, MAIN_ACTIVITY_CHANGED, mainActivityStateSchema, listener),
      // A timing that does not reach main is lost, and nothing the user did waits on it (#2733).
      reportThreadSwitch: timing => { void renderer.invoke(MAIN_ACTIVITY_THREAD_SWITCH, threadSwitchTimingSchema.parse(timing)).catch(() => undefined) },
    }) } : {}),
    ...(glassWindow !== null ? { glassWindow: Object.freeze<GlassWindowBridge>({
      material: glassWindow.material,
      seeThrough: glassWindow.seeThrough,
      setSeeThrough: async on => invokeParsed(renderer, GLASS_WINDOW_SET, glassWindowResultSchema, glassWindowRequestSchema.parse(on)),
      onChanged: listener => subscribe(renderer, GLASS_WINDOW_CHANGED, glassWindowResultSchema, listener),
    }) } : {}),
    ...(mainCheckoutEnabled ? { mainCheckout: Object.freeze<MainCheckoutBridge>({
      read: async () => invokeParsed(renderer, MAIN_CHECKOUT_READ, mainCheckoutStateSchema),
      changes: async projectId => invokeParsed(renderer, MAIN_CHECKOUT_CHANGES, mainCheckoutChangesSchema, mainCheckoutProjectIdSchema.parse(projectId)),
      command: async command => invokeParsed(renderer, MAIN_CHECKOUT_COMMAND, mainCheckoutStateSchema, mainCheckoutCommandSchema.parse(command)),
      onChanged: listener => subscribe(renderer, MAIN_CHECKOUT_CHANGED, mainCheckoutStateSchema, listener),
    }) } : {}),
    // Notifications (ADR-0117): only while the Owl list turns them on and this Mac can show them, so no other window has this bridge.
    ...(interfaceLanguage ? { interfaceLanguage: createInterfaceLanguageBridge(renderer, interfaceLanguage) } : {}),
    ...(desktopNotificationsEnabled ? { notifications: Object.freeze<NotificationsBridge>({
      test: async () => invokeParsed(renderer, NOTIFICATION_TEST, notificationTestResultSchema),
      onOpened: listener => subscribe(renderer, NOTIFICATION_OPENED, notificationOpeningSchema, listener),
    }) } : {}),
    ...(nextPromptEnabled ? { nextPrompt: Object.freeze<NextPromptBridge>({
      read: async () => invokeParsed(renderer, NEXT_PROMPT_READ, nextPromptEntriesSchema),
      onChanged: listener => subscribe(renderer, NEXT_PROMPT_CHANGED, nextPromptEntrySchema, listener),
      watcherFirst: async modelId => invokeParsed(renderer, NEXT_PROMPT_WATCHER_FIRST, watcherFirstAnswerSchema, watcherFirstModelSchema.parse(modelId)),
      // Nothing waits on a cancel; a lost one leaves the side request to its own timeout.
      cancelWatcherFirst: () => { void renderer.invoke(NEXT_PROMPT_WATCHER_FIRST_CANCEL).catch(() => undefined) },
    }) } : {}),
    // The popup (ADR-0181): only while the Owl list turns it on, so stable's Settings has no row and registers nothing.
    ...(popupEnabled ? { popup: Object.freeze<PopupShortcutBridge>({
      state: async () => invokeParsed(renderer, POPUP_SHORTCUT_STATE_GET, popupShortcutStateSchema),
      onState: listener => subscribe(renderer, POPUP_SHORTCUT_STATE_CHANGED, popupShortcutStateSchema, listener),
      replace: async chord => invokeParsed(renderer, POPUP_SHORTCUT_REPLACE, popupShortcutResultSchema, popupShortcutReplaceSchema.parse(chord)),
      onOpened: listener => subscribe(renderer, POPUP_OPENED, popupOpenedSchema, listener),
    }) } : {}),
    // The Council (ADR-0177): only while the Owl list turns it on, so stable's window has no such bridge.
    ...(councilEnabled ? { council: Object.freeze<CouncilBridge>({
      climb: async request => invokeParsed(renderer, COUNCIL_CLIMB, climbResultSchema, climbRequestSchema.parse(request)),
      read: async () => invokeParsed(renderer, COUNCIL_READ, councilViewsSchema),
      estimate: async request => invokeParsed(renderer, COUNCIL_ESTIMATE, councilEstimateSchema, councilEstimateRequestSchema.parse(request)),
      command: async command => invokeParsed(renderer, COUNCIL_COMMAND, councilCommandResultSchema, councilCommandSchema.parse(command)),
      onChanged: listener => subscribe(renderer, COUNCIL_CHANGED, councilChangedSchema, listener),
    }) } : {}),
    // Continue a thread on another provider (ADR-0089): only while the Owl list turns it on, so stable's window has no such bridge.
    ...(continueEnabled ? { continueThread: Object.freeze<ContinueBridge>({
      read: async request => invokeParsed(renderer, CONTINUE_READ, continueReadSchema, continueReadRequestSchema.parse(request)),
      start: async request => invokeParsed(renderer, CONTINUE_START, continueStartSchema, continueStartRequestSchema.parse(request)),
    }) } : {}),
    ...(watcherEnabled ? { watcher: Object.freeze<WatcherBridge>({
      onChanged: watcherRoomForwarding(renderer),
      get: async () => invokeParsed(renderer, WATCHER_GET, watcherRoomResultSchema),
      open: async request => invokeParsed(renderer, WATCHER_OPEN, watcherRoomResultSchema, watcherOpenRequestSchema.parse(request)),
      prepareStopAll: async () => invokeParsed(renderer, WATCHER_PREPARE_STOP_ALL, watcherPrepareStopAllResultSchema),
      stopAll: async request => invokeParsed(renderer, WATCHER_STOP_ALL, watcherStopAllResultSchema, watcherStopAllRequestSchema.parse(request)),
      setPermission: async request => invokeParsed(renderer, WATCHER_SET_PERMISSION, watcherRoomResultSchema, watcherSetPermissionRequestSchema.parse(request)),
      watchThread: async request => invokeParsed(renderer, WATCHER_WATCH_THREAD, watcherRoomResultSchema, watcherWatchThreadRequestSchema.parse(request)),
      unwatchThread: async request => invokeParsed(renderer, WATCHER_UNWATCH_THREAD, watcherRoomResultSchema, watcherWatchThreadRequestSchema.parse(request)),
      readHandover: async () => invokeParsed(renderer, WATCHER_READ_HANDOVER, watcherHandoverReadSchema),
      continueWithHandover: async request => invokeParsed(renderer, WATCHER_CONTINUE_HANDOVER, watcherRoomResultSchema, watcherContinueHandoverRequestSchema.parse(request)),
      dismissHandover: async () => invokeParsed(renderer, WATCHER_DISMISS_HANDOVER, watcherRoomResultSchema),
      startNew: async () => invokeParsed(renderer, WATCHER_START_NEW, watcherRoomResultSchema),
      tryNow: async () => invokeParsed(renderer, WATCHER_TRY_NOW, watcherRoomResultSchema),
      ...(watcherMachinesEnabled ? { readMachines: async () => invokeParsed(renderer, WATCHER_READ_MACHINES, watcherMachinesReadSchema) } : {}),
    }) } : {}),
    hosts: Object.freeze<import('../shared/hosts').HostsBridge>({ get: async () => renderer.invoke(HOSTS_GET) as Promise<HostsState>, command: async command => renderer.invoke(HOSTS_COMMAND, hostsCommandSchema.parse(command)) as Promise<HostsState>, onChanged: listener => subscribe(renderer, HOSTS_CHANGED, trustedState<HostsState>('hosts'), listener),
      ...(connectEnabled ? { connectLink: async (id, action) => renderer.invoke(CONNECT_LINK, action, id) as Promise<DesktopConnectLink | null> } : {}),
      devices: async () => renderer.invoke(HOSTS_DEVICES) as Promise<HostDeviceList>, tailscale: async () => renderer.invoke(HOSTS_TAILSCALE) as Promise<TailscaleSummary>,
      connectTailscale: async () => renderer.invoke(HOSTS_TAILSCALE_CONNECT) as Promise<TailscaleConnectOutcome>, openTailscaleDownload: async () => renderer.invoke(HOSTS_TAILSCALE_DOWNLOAD) as Promise<void>,
      providerAction: async action => invokeParsed(renderer, HOSTS_PROVIDER_ACTION, hostProviderActionResultSchema, hostProviderActionSchema.parse(action)),
      updateClients: async request => invokeParsed(renderer, HOSTS_UPDATE_CLIENTS, hostProviderActionResultSchema, hostClientUpdateRequestSchema.parse(request)),
      signIn: async request => invokeParsed(renderer, HOSTS_SIGN_IN, providerSignInResultSchema, hostSignInRequestSchema.parse(request)),
      // A host's OpenCode signed in to model sources from this computer (#1107): only while OpenCode's Owl feature is on.
      ...(opencodeHostsEnabled ? { opencodeSignIn: async request => {
        const parsed = hostOpenCodeSignInRequestSchema.parse(request)
        const action = request.call.action
        return renderer.invoke(HOSTS_OPENCODE_SIGN_IN, parsed).then(answer => parseHostOpenCodeAnswer(action, answer))
      } } : {}) }),
    phones: Object.freeze<import('../shared/phones').PhonesBridge>({
      get: async () => renderer.invoke(PHONES_GET) as Promise<PhonesState>,
      command: async command => renderer.invoke(PHONES_COMMAND, phonesCommandSchema.parse(command)) as Promise<PhonesState>,
      onChanged: listener => subscribe(renderer, PHONES_CHANGED, trustedState<PhonesState>('phones'), listener),
      ...(connectEnabled ? { connectLink: async action => renderer.invoke(CONNECT_LINK, action) as Promise<DesktopConnectLink | null> } : {}),
    }),
    teams: Object.freeze<TeamsBridge>({ get: async () => renderer.invoke(TEAMS_GET) as Promise<TeamsState>, command: async command => renderer.invoke(TEAMS_COMMAND, teamsCommandSchema.parse(command)) as Promise<TeamsCommandResult>, ownDesk: async () => renderer.invoke(TEAMS_OWN_DESK) as Promise<TeamDesk>, subscribe: listener => subscribe(renderer, TEAMS_CHANGED, trustedState<TeamsState>('links'), listener) }),
    localApps: Object.freeze<import('../shared/localApps').LocalAppsBridge>({ get: async () => renderer.invoke(LOCAL_APPS_GET) as Promise<LocalAppsState>, onChanged: listener => subscribe(renderer, LOCAL_APPS_CHANGED, trustedState<LocalAppsState>('phase'), listener) }),
    // Settings › Plugins (ADR-0205); main answers it only while the `plugins` Owl feature is on.
    plugins: Object.freeze<PluginsBridge>({
      gitHubSignIn: async () => invokeParsed(renderer, PLUGINS_GITHUB_SIGN_IN, gitHubSignInSchema),
      gitHubSignInElsewhere: async () => invokeParsed(renderer, PLUGINS_GITHUB_SIGN_IN_ELSEWHERE, pluginHostSignInsSchema),
      recentUse: async () => invokeParsed(renderer, PLUGINS_RECENT_USE, shownPluginUsesSchema),
      accounts: async () => invokeParsed(renderer, PLUGINS_ACCOUNTS, pluginAccountsSchema),
      // A secret goes to main once and nothing returned carries one.
      addAccount: async request => invokeParsed(renderer, PLUGINS_ACCOUNT_ADD, pluginAccountResultSchema, pluginAccountAddSchema.parse(request)),
      replaceSecret: async request => invokeParsed(renderer, PLUGINS_ACCOUNT_REPLACE, pluginAccountResultSchema, pluginAccountReplaceSchema.parse(request)),
      removeAccount: async request => invokeParsed(renderer, PLUGINS_ACCOUNT_REMOVE, pluginAccountResultSchema, pluginAccountRemoveSchema.parse(request)),
      updateAccount: async request => invokeParsed(renderer, PLUGINS_ACCOUNT_UPDATE, pluginAccountResultSchema, pluginAccountUpdateSchema.parse(request)),
      trustCertificate: async request => invokeParsed(renderer, PLUGINS_ACCOUNT_TRUST, pluginAccountResultSchema, pluginAccountRemoveSchema.parse(request)),
      bridgeStatus: async request => invokeParsed(renderer, PLUGINS_BRIDGE_STATUS, bridgeStatusSchema, pluginAccountRemoveSchema.parse(request)),
      meshyCredits: async () => invokeParsed(renderer, PLUGINS_MESHY_CREDITS, meshyCreditsSchema),
      onMeshyCreditsChanged: listener => { const heard = (): void => { listener() }; renderer.on(PLUGINS_MESHY_CREDITS_CHANGED, heard); return () => { renderer.removeListener(PLUGINS_MESHY_CREDITS_CHANGED, heard) } },
      elevenLabsSpent: async () => invokeParsed(renderer, PLUGINS_ELEVENLABS_SPENT, elevenLabsSpentSchema),
      onElevenLabsSpentChanged: listener => { const heard = (): void => { listener() }; renderer.on(PLUGINS_ELEVENLABS_SPENT_CHANGED, heard); return () => { renderer.removeListener(PLUGINS_ELEVENLABS_SPENT_CHANGED, heard) } },
      // A 3D model in a thread (ADR-0141), by its ID alone: its view, the bytes it is drawn from, and each change.
      model3d: async id => invokeParsed(renderer, PLUGINS_MODEL_3D, model3dViewOrNullSchema, model3dRequestSchema.parse({ id })),
      model3dBytes: async request => invokeParsed(renderer, PLUGINS_MODEL_3D_BYTES, model3dBytesSchema, model3dBytesRequestSchema.parse(request)),
      onModel3dChanged: listener => subscribe(renderer, PLUGINS_MODEL_3D_CHANGED, model3dViewSchema, listener),
      // The 3D models page and Tools › 3D models: the list, removing a record whose files are gone, and showing a file.
      models3d: async threadId => invokeParsed(renderer, PLUGINS_MODELS_3D, model3dListSchema, model3dListRequestSchema.parse(threadId === undefined ? {} : { threadId })),
      removeModel3d: async id => invokeParsed(renderer, PLUGINS_MODEL_3D_REMOVE, model3dRemovalSchema, model3dRequestSchema.parse({ id })),
      revealModel3d: async request => invokeParsed(renderer, PLUGINS_MODEL_3D_REVEAL, model3dDoneSchema, model3dRevealRequestSchema.parse(request)),
      onModels3dRemoved: listener => subscribe(renderer, PLUGINS_MODELS_3D_REMOVED, model3dRemovedSchema, listener),
      // A sound in a thread (the plugins plan's slice 12, part 3), by its ID alone: its view, its MP3, its file shown in
      // the folder app, and each change.
      sound: async id => invokeParsed(renderer, PLUGINS_SOUND, soundViewOrNullSchema, soundRequestSchema.parse({ id })),
      soundBytes: async id => invokeParsed(renderer, PLUGINS_SOUND_BYTES, soundBytesSchema, soundRequestSchema.parse({ id })),
      revealSound: async id => invokeParsed(renderer, PLUGINS_SOUND_REVEAL, soundDoneSchema, soundRequestSchema.parse({ id })),
      onSoundChanged: listener => subscribe(renderer, PLUGINS_SOUND_CHANGED, soundViewSchema, listener),
      projects: async () => invokeParsed(renderer, PLUGINS_PROJECTS, pluginProjectsSchema),
      copies: async () => invokeParsed(renderer, PLUGINS_COPIES, pluginCopiesViewSchema),
      setCopy: async request => invokeParsed(renderer, PLUGINS_COPY_SET, pluginCopiesViewSchema, pluginCopySetSchema.parse(request)),
      setCopyNew: async copyNew => invokeParsed(renderer, PLUGINS_COPY_NEW_SET, pluginCopiesViewSchema, pluginCopyNewSetSchema.parse({ copyNew })),
      // Main says only that something changed; the page reads the copies again through `copies`.
      onCopiesChanged: listener => { const heard = (): void => { listener() }; renderer.on(PLUGINS_COPIES_CHANGED, heard); return () => { renderer.removeListener(PLUGINS_COPIES_CHANGED, heard) } },
      // A thread's own mail grants, for its menu: names, never an address or a secret.
      mailGrants: async threadId => invokeParsed(renderer, PLUGINS_MAIL_GRANTS, threadMailGrantsSchema, mailGrantsOfSchema.parse({ threadId })),
      stopMailGrant: async request => invokeParsed(renderer, PLUGINS_MAIL_GRANT_STOP, mailGrantStoppedSchema, mailGrantStopSchema.parse(request)),
      onMailGrantsChanged: listener => { const heard = (): void => { listener() }; renderer.on(PLUGINS_MAIL_GRANTS_CHANGED, heard); return () => { renderer.removeListener(PLUGINS_MAIL_GRANTS_CHANGED, heard) } },
    }),
    ...createToolsBridges(renderer),
    cloudIphone: createCloudIphoneBridge(renderer),
    themes: createThemesBridge(renderer),
    ...(platform === 'linux' ? { omarchySetup: Object.freeze<OmarchySetupBridge>({
      get: async () => invokeParsed(renderer, OMARCHY_SETUP_GET, omarchySetupStateSchema),
      command: async command => invokeParsed(renderer, OMARCHY_SETUP_COMMAND, omarchySetupStateSchema, omarchySetupCommandSchema.parse(command)),
      onFocus: listener => subscribe(renderer, OMARCHY_SETUP_FOCUS, nullSchema, listener),
      onChanged: listener => subscribe(renderer, OMARCHY_SETUP_CHANGED, omarchySetupStateSchema, listener),
    }) } : {}),
    subagents: Object.freeze<SubagentsBridge>({
      page: async request => invokeParsed(renderer, SUBAGENTS_PAGE, subagentPageSchema, subagentPageRequestSchema.parse(request)),
      assignments: async request => invokeParsed(renderer, SUBAGENTS_ASSIGNMENTS, subagentAssignmentsPageSchema, subagentAssignmentsRequestSchema.parse(request)),
      onChanged: listener => subscribe(renderer, SUBAGENTS_CHANGED, subagentChangeSchema, listener),
    }),
    // An interactive visual's sealed page (ADR-0060): the window names the visual, main reads the page from its store.
    visuals: Object.freeze<VisualPagesBridge>({
      open: async request => invokeParsed(renderer, VISUAL_PAGE_OPEN, visualPageResultSchema, visualPageRequestSchema.parse(request)),
    }),
    files: Object.freeze<FilesBridge>({
      list: async request => invokeParsed(renderer, FILES_LIST, fileListingResultSchema, fileListRequestSchema.parse(request)),
      preview: async request => invokeParsed(renderer, FILES_PREVIEW, filePreviewResultSchema, fileRequestSchema.parse(request)),
      copyPath: async request => invokeParsed(renderer, FILES_COPY_PATH, filePathResultSchema, fileRequestSchema.parse(request)),
      reveal: async request => invokeParsed(renderer, FILES_REVEAL, filePathResultSchema, fileRequestSchema.parse(request)),
      revealLink: async request => invokeParsed(renderer, FILES_REVEAL_LINK, fileLinkResultSchema, fileLinkRequestSchema.parse(request)),
      previewLink: async request => invokeParsed(renderer, FILES_PREVIEW_LINK, fileLinkPreviewResultSchema, fileLinkRequestSchema.parse(request)),
      // A linked file opened here, or found, read and saved from the paired host its thread runs on (ADR-0120, November 12 amendment).
      openLink: async request => invokeParsed(renderer, FILES_OPEN_LINK, fileLinkOpenedResultSchema, fileLinkRequestSchema.parse(request)),
      linkedFile: async request => invokeParsed(renderer, FILES_LINKED_FILE, linkedFileViewResultSchema, linkedFileViewRequestSchema.parse(request)),
      download: async request => invokeParsed(renderer, FILES_DOWNLOAD, fileDownloadResultSchema, fileDownloadRequestSchema.parse(request)),
      stopDownload: async request => invokeParsed(renderer, FILES_DOWNLOAD_STOP, fileDownloadStoppedResultSchema, fileDownloadRequestSchema.parse(request)),
      showDownload: async request => invokeParsed(renderer, FILES_DOWNLOAD_SHOW, fileLinkResultSchema, fileDownloadHandleSchema.parse(request)),
      openDownload: async request => invokeParsed(renderer, FILES_DOWNLOAD_OPEN, fileLinkOpenedResultSchema, fileDownloadHandleSchema.parse(request)),
      onDownloadProgress: listener => subscribe(renderer, FILES_DOWNLOAD_PROGRESS, fileDownloadProgressSchema, listener),
    }),
    memory: Object.freeze<MemoryBridge>({
      get: async () => invokeParsed(renderer, MEMORY_GET, memorySnapshotSchema),
      command: async command => invokeParsed(renderer, MEMORY_COMMAND, memorySnapshotSchema, memoryCommandSchema.parse(command)),
      onChanged: listener => subscribe(renderer, MEMORY_CHANGED, memorySnapshotSchema, listener),
    }),
    agents: createAgentBridge(renderer),
    requestDrafts: Object.freeze<RequestDraftBridge>({
      onChanged: listener => subscribe(renderer, REQUEST_DRAFT_CHANGED, requestDraftOwnerSchema, listener),
      list: async owner => invokeParsed(renderer, REQUEST_DRAFT_LIST, requestDraftsSchema, requestDraftOwnerSchema.parse(owner)),
      discard: async input => invokeParsed(renderer, REQUEST_DRAFT_DISCARD, booleanSchema, requestDraftDiscardSchema.parse(input)),
      get: async target => invokeParsed(renderer, REQUEST_DRAFT_GET, requestDraftResultSchema, requestDraftTargetSchema.parse(target)),
      status: async target => invokeParsed(renderer, REQUEST_DRAFT_STATUS, requestDraftStatusSchema, requestDraftTargetSchema.parse(target)),
      save: async draft => invokeParsed(renderer, REQUEST_DRAFT_SAVE, requestDraftSchema, requestDraftSchema.parse(draft)),
      check: async target => invokeParsed(renderer, REQUEST_DRAFT_CHECK, requestDraftCheckResultSchema, requestDraftTargetSchema.parse(target)),
    }),
    platform,

    listRecoveryNotices: async () =>
      invokeParsed(renderer, RECOVERY_NOTICE_LIST, recoveryNoticesSchema),
    onRecoveryNotice,
    dismissPastePermissionNotice: async code => invokeParsed(renderer, PASTE_PERMISSION_NOTICE_DISMISS, commandResultSchema, pastePermissionNoticeCodeSchema.parse(code)),

    getSettings: async () => invokeParsed(renderer, SETTINGS_GET, settingsSchema),
    updateSettings: async (patch) => invokeParsed(renderer, SETTINGS_UPDATE, settingsSchema, patch),
    resetSettings: async () => invokeParsed(renderer, SETTINGS_RESET, settingsSchema),
    onSettingsChanged,

    listHistory: async () => invokeParsed(renderer, HISTORY_LIST, historyEntriesSchema),
    addHistory: async (entry) => invokeParsed(renderer, HISTORY_ADD, historyEntriesSchema, entry),
    searchHistory: async (query) => invokeParsed(renderer, HISTORY_SEARCH, historyEntriesSchema, query),
    deleteHistory: async (id) => invokeParsed(renderer, HISTORY_DELETE, booleanSchema, id),
    clearHistory: async () => invokeParsed(renderer, HISTORY_CLEAR, voidSchema),
    listDictationRecords: async () => invokeParsed(renderer, DICTATION_RECORDS_LIST, dictationRecordsSchema),
    getDictationRecord: async (id) => invokeParsed(renderer, DICTATION_RECORD_GET, dictationRecordResultSchema, id),

    getHotkey: async () => invokeParsed(renderer, HOTKEY_GET, hotkeyChordSchema),
    replaceHotkey: async (accelerator) =>
      invokeParsed(renderer, HOTKEY_REPLACE, hotkeyResultSchema, accelerator),
    replaceDictationShortcuts: async (change) =>
      invokeParsed(renderer, DICTATION_SHORTCUTS_REPLACE, dictationShortcutsResultSchema, dictationShortcutsChangeSchema.parse(change)),
    suspendDictationShortcuts: async (suspended) => invokeParsed(renderer, DICTATION_SHORTCUTS_SUSPEND, commandResultSchema, booleanSchema.parse(suspended)),
    recordDictationKeys: async () => invokeParsed(renderer, DICTATION_KEYS_RECORD, keyRecordResultSchema),
    cancelDictationKeyRecord: async () => invokeParsed(renderer, DICTATION_KEYS_RECORD_CANCEL, commandResultSchema),
    onDictationKeysHeld: listener => subscribe(renderer, DICTATION_KEYS_HELD, heldKeysSchema, listener),
    // Linux only: Sotto's Hyprland bindings stand down while Settings records keys.
    ...(platform === 'linux' ? { onDictationKeysTaken: (listener: (role: 'press' | 'hold') => void) => subscribe(renderer, DICTATION_KEYS_TAKEN, dictationKeyRoleSchema, listener) } : {}),
    getKeyListenerPermission: async () => invokeParsed(renderer, KEY_LISTENER_PERMISSION_GET, keyListenerPermissionSchema),
    requestKeyListenerPermission: async () => invokeParsed(renderer, KEY_LISTENER_PERMISSION_REQUEST, keyListenerPermissionSchema),
    onKeyListenerPermission: listener => subscribe(renderer, KEY_LISTENER_PERMISSION_CHANGED, keyListenerPermissionSchema, listener),

    requestDictation: async (command) =>
      invokeParsed(renderer, DICTATION_REQUEST, commandResultSchema, command),
    onDictationCommand,

    publishWidgetState: async (state) =>
      invokeParsed(renderer, WIDGET_PUBLISH, commandResultSchema, state),
    deliverOutput: async (request) =>
      invokeParsed(renderer, OUTPUT_DELIVER, outputResultSchema, request),
    copyImage: async (request) =>
      invokeParsed(renderer, OUTPUT_COPY_IMAGE, commandResultSchema, request),

    polishTranscript: async (request) =>
      invokeParsed(renderer, TRANSCRIPT_POLISH, transcriptPolishResultSchema, request),

    transcribe: async (request) =>
      invokeParsed(renderer, TRANSCRIPTION_TRANSCRIBE, transcriptionResultSchema, request),
    cancelTranscription: async (requestId) =>
      invokeParsed(renderer, TRANSCRIPTION_CANCEL, commandResultSchema, requestId),
    getSpeechModelStatus: async () => invokeParsed(renderer, SPEECH_MODEL_GET_STATUS, speechModelStatusSchema),
    downloadSpeechModel: async () => invokeParsed(renderer, SPEECH_MODEL_DOWNLOAD, commandResultSchema),
    listSpeechModels: async () => invokeParsed(renderer, SPEECH_MODEL_LIST, speechModelListSchema),
    chooseSpeechModel: async (id) => invokeParsed(renderer, SPEECH_MODEL_CHOOSE, commandResultSchema, id),
    onSpeechModelStatus,
    checkOpenRouterKey: async () => invokeParsed(renderer, OPENROUTER_CHECK_KEY, openRouterKeyCheckSchema),
    listOpenRouterModels: async () => invokeParsed(renderer, OPENROUTER_LIST_MODELS, openRouterModelListSchema),
    listCloudSpeechModels: async () => invokeParsed(renderer, OPENROUTER_LIST_SPEECH_MODELS, cloudSpeechModelListSchema),
    ensureMicrophoneAccess: async (onWaiting) => {
      if (onWaiting === undefined) return invokeParsed(renderer, MICROPHONE_ENSURE_ACCESS, booleanSchema)
      const requestId = crypto.randomUUID()
      const unsubscribe = subscribe(renderer, MICROPHONE_ACCESS_WAITING, microphoneAccessWaitingSchema, update => {
        if (update.requestId === requestId) onWaiting(update.waiting)
      })
      try {
        return await invokeParsed(renderer, MICROPHONE_ENSURE_ACCESS, booleanSchema, requestId)
      } finally {
        unsubscribe()
      }
    },

    getUpdateStatus: async () => invokeParsed(renderer, UPDATE_GET_STATUS, updateResponseSchema),
    checkForUpdates: async () => invokeParsed(renderer, UPDATE_CHECK, updateResponseSchema),
    downloadUpdate: async () => invokeParsed(renderer, UPDATE_DOWNLOAD, commandResultSchema),
    installUpdate: async () => invokeParsed(renderer, UPDATE_INSTALL, commandResultSchema),
    onUpdateStatus,
    onUpdateCheckRequested: listener => subscribe(renderer, UPDATE_CHECK_REQUESTED, nullSchema, () => listener()),
    onSettingsRequested: listener => subscribe(renderer, SETTINGS_OPEN_REQUESTED, nullSchema, () => listener()),

    getStartup: async () => invokeParsed(renderer, STARTUP_GET, startupStateSchema),
    setStartup: async (enabled) => invokeParsed(renderer, STARTUP_SET, startupStateSchema, enabled),

    showApp: async () => invokeParsed(renderer, APP_SHOW, voidSchema),
    openExternalLink: async url => invokeParsed(renderer, EXTERNAL_LINK_OPEN, commandResultSchema, externalLinkSchema.parse(url)),
    openQuestionPage: async input => invokeParsed(renderer, QUESTION_PAGE_OPEN, questionPageOpenResultSchema, questionPageOpenSchema.parse(input)),
    openSystemSettings: async pane => invokeParsed(renderer, SYSTEM_SETTINGS_OPEN, commandResultSchema, systemSettingsPaneSchema.parse(pane)),
    hideApp: async () => invokeParsed(renderer, APP_HIDE, voidSchema),
    reloadApp: async () => invokeParsed(renderer, APP_RELOAD, voidSchema),
    minimizeApp: async () => invokeParsed(renderer, APP_MINIMIZE, voidSchema),
    toggleMaximizeApp: async () => invokeParsed(renderer, APP_TOGGLE_MAXIMIZE, voidSchema),
    getWindowMaximized: async () => invokeParsed(renderer, APP_MAXIMIZED, booleanSchema),
    onWindowMaximized: listener => subscribe(renderer, APP_MAXIMIZED, booleanSchema, listener),
    onWindowHidden: listener => subscribe(renderer, APP_WINDOW_HIDDEN, nullSchema, () => listener()),
    onWindowVisible,
    quitApp: async () => invokeParsed(renderer, APP_QUIT, voidSchema),
  }
  return hostClientBridge(bridge)
}

function createInterfaceLanguageBridge(renderer: IpcRendererAdapter, startup: InterfaceLanguageState): InterfaceLanguageBridge {
  return Object.freeze<InterfaceLanguageBridge>({
    startup: Object.freeze({ ...startup }),
    current: async () => invokeParsed(renderer, INTERFACE_LANGUAGE_GET, interfaceLanguageStateSchema),
    onChanged: listener => subscribe(renderer, INTERFACE_LANGUAGE_CHANGED, interfaceLanguageStateSchema, listener),
  })
}

function createDictationTimingBridge(renderer: IpcRendererAdapter): DictationTimingBridge {
  return Object.freeze<DictationTimingBridge>({ mark: mark => { void renderer.invoke(DICTATION_TIMING, mark).catch(() => undefined) } })
}

export function createSottoWidgetBridge(
  renderer: IpcRendererAdapter,
  platform: SottoPlatform,
  /** The interface language as the window was made (ADR-0123): only while the `interface-language` Owl feature is on. */
  interfaceLanguage: InterfaceLanguageState | null = null,
  /** The living owl (ADR-0178): only while its Owl feature is on. */
  livingOwl = false,
  dictationTiming = false,
): SottoWidgetBridge {
  const onWidgetState = createBufferedSubscription(
    renderer,
    WIDGET_STATE,
    widgetSnapshotSchema,
    1,
  )
  const onWidgetVisibilityChange = createBufferedSubscription(
    renderer,
    WIDGET_VISIBILITY,
    widgetVisibilitySchema,
    1,
  )
  return Object.freeze({
    platform,
    ...(interfaceLanguage ? { interfaceLanguage: createInterfaceLanguageBridge(renderer, interfaceLanguage) } : {}),
    ...(livingOwl ? { livingOwl: true as const } : {}),
    ...(dictationTiming ? { dictationTiming: createDictationTimingBridge(renderer) } : {}),

    onWidgetState,
    onWidgetVisibilityChange,
    requestToggle: async () =>
      invokeParsed(renderer, DICTATION_REQUEST, commandResultSchema, { type: 'toggle' }),
    requestStop: async () =>
      invokeParsed(renderer, DICTATION_REQUEST, commandResultSchema, { type: 'stop' }),
    requestCancel: async () =>
      invokeParsed(renderer, DICTATION_REQUEST, commandResultSchema, { type: 'cancel' }),
    requestRetry: async () =>
      invokeParsed(renderer, DICTATION_REQUEST, commandResultSchema, { type: 'retry' }),
    requestDismiss: async () =>
      invokeParsed(renderer, DICTATION_REQUEST, commandResultSchema, { type: 'dismiss' }),
    setPresentation: async (payload: WidgetPresentationPayload) =>
      invokeParsed(
        renderer,
        WIDGET_PRESENTATION,
        commandResultSchema,
        widgetPresentationPayloadSchema.parse(payload),
      ),
    reportDrag: async (payload: WidgetDragPayload) =>
      invokeParsed(
        renderer,
        WIDGET_DRAG,
        commandResultSchema,
        widgetDragSchema.parse(payload),
      ),
  })
}

const popupThreadSchema = trustedState<import('../shared/agents').AgentThread>('id')
const popupShownSchema = z.null()

/**
 * The popup's window (ADR-0181): its own channels, and of the main window's only those it needs to read and prompt a
 * thread or Watcher, which main checks against the popup's role. It is sent no broadcast; main pushes it the records and
 * history of the threads it observes.
 */
export function createSottoPopupBridge(
  renderer: IpcRendererAdapter,
  platform: SottoPlatform,
  interfaceLanguage: InterfaceLanguageState | null = null,
  watcherEnabled = false,
  modelRouterEnabled = false,
): PopupBridge {
  // A show sent before the page's listener is attached waits for it, as the widget's state does.
  const onShown = createBufferedSubscription(renderer, POPUP_SHOWN, popupShownSchema, 1)
  return Object.freeze<PopupBridge>({
    platform,
    ...(interfaceLanguage ? { interfaceLanguage: createInterfaceLanguageBridge(renderer, interfaceLanguage) } : {}),
    ...(watcherEnabled ? { watcher: async () => invokeParsed(renderer, WATCHER_GET, watcherRoomResultSchema) } : {}),
    modelRouterEnabled,
    getSettings: async () => invokeParsed(renderer, SETTINGS_GET, settingsSchema),
    onSettingsChanged: listener => subscribe(renderer, SETTINGS_CHANGED, settingsChangedSchema, listener),
    shell: async () => invokeTrusted(renderer, AGENT_GET, trustedState<import('../shared/agents').AgentState>('host')),
    threadDetail: async threadId => invokeTrusted(renderer, AGENT_THREAD_DETAIL_GET, trustedDetail(), agentThreadDetailRequestSchema.parse(threadId)),
    onThreadDetail: listener => subscribe(renderer, AGENT_THREAD_DETAIL, trustedState<import('../shared/agents').AgentThreadDetailUpdate>('threadId'), listener),
    onThread: listener => subscribe(renderer, POPUP_THREAD, popupThreadSchema, listener),
    command: async command => {
      if (!POPUP_COMMAND_TYPES.has(command.type)) return Promise.reject(new Error('AGENT_POPUP_COMMAND_REFUSED'))
      return invokeTrusted(renderer, AGENT_COMMAND, trustedReceipt<import('../shared/agents').AgentCommandReceipt>(), validatedRoutedCommand(command))
    },
    openExternalLink: async url => invokeParsed(renderer, EXTERNAL_LINK_OPEN, commandResultSchema, externalLinkSchema.parse(url)),
    stageAttachment: async request => invokeParsed(renderer, AGENT_ATTACHMENT_STAGE, agentAttachmentHandleSchema, agentAttachmentStageRequestSchema.parse(request)),
    attachmentContent: async request => invokeParsed(renderer, AGENT_ATTACHMENT_CONTENT, agentAttachmentContentResultSchema, agentAttachmentContentRequestSchema.parse(request)),
    attachmentPreview: async request => invokeParsed(renderer, AGENT_ATTACHMENT_PREVIEW, agentAttachmentPreviewResultSchema, agentAttachmentPreviewRequestSchema.parse(request)),
    copyImage: async request => invokeParsed(renderer, OUTPUT_COPY_IMAGE, commandResultSchema, request),
    hide: async () => { await renderer.invoke(POPUP_HIDE) },
    fit: async height => { await renderer.invoke(POPUP_FIT, popupFitSchema.parse(height)) },
    open: async request => { await renderer.invoke(POPUP_OPEN, popupOpenSchema.parse(request)) },
    onShown: listener => onShown(() => listener()),
  })
}

const RENDERER_ROLE_PREFIX = '--sotto-renderer-role='

export function parseRendererRoleArgument(
  arguments_: readonly string[],
): 'main' | 'widget' | 'popup' | null {
  const matches = arguments_.filter((argument) => argument.startsWith(RENDERER_ROLE_PREFIX))
  if (matches.length !== 1) return null
  const role = matches[0]?.slice(RENDERER_ROLE_PREFIX.length)
  return role === 'main' || role === 'widget' || role === 'popup' ? role : null
}

export function parsePlatformArgument(
  arguments_: readonly string[],
): SottoPlatform {
  const matches = arguments_.filter((argument) =>
    argument.startsWith(PLATFORM_ARGUMENT_PREFIX),
  )
  if (matches.length !== 1) return 'win32'
  return resolvePlatform(matches[0]?.slice(PLATFORM_ARGUMENT_PREFIX.length) ?? '')
}

export function exposeRendererBridge(
  context: ContextBridgeAdapter,
  renderer: IpcRendererAdapter,
  arguments_: readonly string[],
): boolean {
  const rendererRole = parseRendererRoleArgument(arguments_)
  const platform = parsePlatformArgument(arguments_)
  if (rendererRole === 'main') {
    context.exposeInMainWorld('sotto', createSottoBridge(renderer, platform, arguments_.includes(WATCHER_RENDERER_ARGUMENT), arguments_.includes(USAGE_RENDERER_ARGUMENT),
      arguments_.includes(DELEGATION_RENDERER_ARGUMENT), arguments_.includes(CONTINUE_RENDERER_ARGUMENT), arguments_.includes(OPENCODE_RENDERER_ARGUMENT),
      arguments_.includes(OPENCODE_HOSTS_RENDERER_ARGUMENT), arguments_.includes(MAIN_ACTIVITY_RENDERER_ARGUMENT), arguments_.includes(DESKTOP_NOTIFICATIONS_RENDERER_ARGUMENT),
      arguments_.includes(WATCHER_MACHINES_RENDERER_ARGUMENT), arguments_.includes(CURSOR_RENDERER_ARGUMENT),
      parseInterfaceLanguageArgument(arguments_), arguments_.includes(OWN_SERVERS_RENDERER_ARGUMENT), arguments_.includes(NEXT_PROMPT_RENDERER_ARGUMENT),
      arguments_.includes(OWN_SERVER_CLEANUP_RENDERER_ARGUMENT), arguments_.includes(MAIN_CHECKOUT_RENDERER_ARGUMENT),
      parseGlassWindowArguments(arguments_), arguments_.includes(COUNCIL_RENDERER_ARGUMENT), arguments_.includes(POPUP_RENDERER_ARGUMENT), arguments_.includes(DICTATION_TIMING_ARGUMENT),
      arguments_.includes(DYNAMIC_THREADS_RENDERER_ARGUMENT), arguments_.includes(COORDINATION_RENDERER_ARGUMENT), arguments_.includes(MODS_RENDERER_ARGUMENT),
      arguments_.includes(SCHEDULED_TASKS_RENDERER_ARGUMENT),
      arguments_.includes(SECRET_REQUESTS_RENDERER_ARGUMENT),
      arguments_.includes(ANTIGRAVITY_SWARM_RENDERER_ARGUMENT),
      arguments_.includes(CONNECT_RENDERER_ARGUMENT)))
    return true
  }
  if (rendererRole === 'popup') {
    context.exposeInMainWorld('sottoPopup', createSottoPopupBridge(renderer, platform, parseInterfaceLanguageArgument(arguments_), arguments_.includes(WATCHER_RENDERER_ARGUMENT), arguments_.includes(MODEL_ROUTER_RENDERER_ARGUMENT)))
    return true
  }
  if (rendererRole === 'widget') {
    context.exposeInMainWorld(
      'sottoWidget',
      createSottoWidgetBridge(renderer, platform, parseInterfaceLanguageArgument(arguments_), arguments_.includes(LIVING_OWL_RENDERER_ARGUMENT), arguments_.includes(DICTATION_TIMING_ARGUMENT)),
    )
    return true
  }
  return false
}

export function exposeE2EBridge(
  context: ContextBridgeAdapter,
  renderer: IpcRendererAdapter,
  environment: NodeJS.ProcessEnv,
  arguments_: readonly string[],
): void {
  if (environment.SOTTO_E2E !== '1' || parseRendererRoleArgument(arguments_) !== 'main') return
  const scenario = e2eScenarioSchema.safeParse(environment.SOTTO_E2E_SCENARIO ?? 'success')
  if (!scenario.success) return
  const bridge: SottoE2EBridge = Object.freeze({
    browserAgent: async (request: Parameters<NonNullable<SottoE2EBridge['browserAgent']>>[0]) => invokeParsed(renderer, E2E_BROWSER_AGENT_CHANNEL, e2eBrowserAgentResultSchema, e2eBrowserAgentSchema.parse(request)),
    hostSetupTool: async (request: Parameters<NonNullable<SottoE2EBridge['hostSetupTool']>>[0]) => invokeParsed(renderer, E2E_HOST_SETUP_TOOL_CHANNEL, e2eBrowserAgentResultSchema, e2eHostSetupToolSchema.parse(request)),
    visualTool: async (request: Parameters<NonNullable<SottoE2EBridge['visualTool']>>[0]) => invokeParsed(renderer, E2E_VISUAL_TOOL_CHANNEL, e2eBrowserAgentResultSchema, e2eVisualToolSchema.parse(request)),
    mediaTool: async (request: Parameters<NonNullable<SottoE2EBridge['mediaTool']>>[0]) => invokeParsed(renderer, E2E_MEDIA_TOOL_CHANNEL, e2eBrowserAgentResultSchema, e2eVisualToolSchema.parse(request)),
    delegationTool: async (request: Parameters<NonNullable<SottoE2EBridge['delegationTool']>>[0]) => invokeParsed(renderer, E2E_DELEGATION_TOOL_CHANNEL, e2eBrowserAgentResultSchema, e2eDelegationToolSchema.parse(request)),
    pluginTool: async (request: Parameters<NonNullable<SottoE2EBridge['pluginTool']>>[0]) => invokeParsed(renderer, E2E_PLUGIN_TOOL_CHANNEL, e2eBrowserAgentResultSchema, e2ePluginToolSchema.parse(request)),
    secretTool: async (request: Parameters<NonNullable<SottoE2EBridge['secretTool']>>[0]) => invokeParsed(renderer, E2E_SECRET_TOOL_CHANNEL, e2eBrowserAgentResultSchema, e2eSecretToolSchema.parse(request)),
    agentEvent: async (event: Parameters<NonNullable<SottoE2EBridge['agentEvent']>>[0]) => {
      const key = parseHostEntityKey(event.threadId)
      if (key === null) return invokeParsed(renderer, AGENT_E2E, voidSchema, event)
      const state = await invokeParsed(renderer, AGENT_GET, agentStateSchema)
      if (key.hostId !== (state.hostId ?? state.host.hostId)) throw new Error('This test event belongs to another host.')
      return invokeParsed(renderer, AGENT_E2E, voidSchema, { ...event, threadId: key.id })
    },
    scenario: scenario.data,
    ...(environment.SOTTO_E2E_STARTING_SCREEN === '1' ? { startingScreen: true } : {}),
    snapshot: async () => invokeParsed(renderer, E2E_SNAPSHOT_CHANNEL, e2eSnapshotSchema),
    triggerShortcut: async () => invokeParsed(renderer, E2E_TRIGGER_SHORTCUT_CHANNEL, voidSchema),
  })
  context.exposeInMainWorld('sottoE2E', bridge)
}

exposeRendererBridge(contextBridge, ipcRenderer, process.argv)
exposeE2EBridge(contextBridge, ipcRenderer, process.env, process.argv)
