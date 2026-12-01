import { z } from 'zod'
import type { DictationTimingBridge } from './dictationTiming'

import { MAX_TRANSCRIPTION_SAMPLES } from './audio'
import { WIDGET_ERROR_CODES, type WidgetSnapshot } from './dictation'
import type { DictationRecord } from './dictationRecord'
import type { FinishedDictation, HistoryEntry } from './history'
import type { AppSettings, SettingsPatch } from './settings'
import type { SottoE2EBridge } from './e2e'
import type { PastePermissionNoticeCode, RecoveryNotice, RecoveryNoticeEvent } from './recoveryNotice'
import type { SpeechModelOption, SpeechModelStatus } from './speechModel'
import type { SottoPlatform } from './platform'
import { widgetPaletteSchema } from './themeBranding'

export type Unsubscribe = () => void

const boundedSessionId = z.string().min(1).max(128)
/** Preload owns the request id; it correlates observations, never grants access. */
export const microphoneAccessRequestSchema = z.string().uuid().optional()
export const microphoneAccessWaitingSchema = z.object({
  requestId: z.string().uuid(),
  waiting: z.boolean(),
}).strict()

const widgetErrorCodeSchema = z.enum(WIDGET_ERROR_CODES)

export const dictationCommandSchema = z
  .object({ type: z.enum(['toggle', 'start', 'stop', 'cancel', 'retry', 'dismiss']) })
  .strict()

const widgetMetadataSchema = {
  theme: z.enum(['system', 'light', 'dark']),
  palette: widgetPaletteSchema,
  reducedMotion: z.enum(['system', 'on']),
  shortcut: z.string().min(1).max(128),
  cancellable: z.boolean(),
  escapeClaimed: z.literal(true).optional(),
} as const

export const widgetSnapshotSchema: z.ZodType<WidgetSnapshot> = z.discriminatedUnion('status', [
  z.object({ status: z.literal('idle'), ...widgetMetadataSchema }).strict(),
  z
    .object({
      status: z.literal('requesting-permission'),
      sessionId: boundedSessionId,
      permissionPending: z.literal(true).optional(),
      ...widgetMetadataSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal('listening'),
      sessionId: boundedSessionId,
      startedAt: z.number().finite().nonnegative(),
      speaking: z.boolean(),
      ...widgetMetadataSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal('processing'),
      sessionId: boundedSessionId,
      startedAt: z.number().finite().nonnegative(),
      stage: z.enum([
        'preparing-audio',
        'loading-model',
        'transcribing',
        'delivering-output',
      ]),
      progress: z.number().finite().min(0).max(1),
      /** Set while an OpenRouter speech model transcribes (ADR-0160), so the widget does not say the audio stays here. */
      cloud: z.literal(true).optional(),
      ...widgetMetadataSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal('success'),
      sessionId: boundedSessionId,
      output: z.enum(['pasted', 'copied']),
      ...widgetMetadataSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal('cancelled'),
      sessionId: boundedSessionId,
      ...widgetMetadataSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal('error'),
      sessionId: boundedSessionId.optional(),
      code: widgetErrorCodeSchema,
      captureStarted: z.boolean().optional(),
      kept: z.boolean().optional(),
      retried: z.boolean().optional(),
      ...widgetMetadataSchema,
    })
    .strict(),
])

/** Main-owned epoch attached to every widget visibility-bound renderer report. */
const widgetVisibilityGenerationSchema = z.number().int().nonnegative().safe()

/** One main-to-renderer widget visibility transition. */
export const widgetVisibilitySchema = z
  .object({
    visible: z.boolean(),
    generation: widgetVisibilityGenerationSchema,
  })
  .strict()
export type WidgetVisibilityPayload = z.infer<typeof widgetVisibilitySchema>

/** Native widget visual states with distinct presentation footprints. */
export const widgetPresentationSchema = z.enum([
  'idle-resting',
  'idle-hovered',
  'active',
])
export type WidgetPresentation = z.infer<typeof widgetPresentationSchema>

/** One generation-bound renderer presentation report. */
export const widgetPresentationPayloadSchema = z
  .object({
    presentation: widgetPresentationSchema,
    generation: widgetVisibilityGenerationSchema,
  })
  .strict()
export type WidgetPresentationPayload = z.infer<typeof widgetPresentationPayloadSchema>

/** Renderer-generated identity for one drag gesture within a visibility generation. */
const widgetDragGestureIdSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
export type WidgetDragGestureId = z.infer<typeof widgetDragGestureIdSchema>

/** One renderer-local phase before it is bound to a visibility generation. */
export const widgetDragPhaseSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('start'), gestureId: widgetDragGestureIdSchema }).strict(),
  z.object({ phase: z.literal('move'), gestureId: widgetDragGestureIdSchema }).strict(),
  z.object({ phase: z.literal('end'), gestureId: widgetDragGestureIdSchema }).strict(),
])
export type WidgetDragPhase = z.infer<typeof widgetDragPhaseSchema>

/** One generation-bound renderer-reported phase of a widget drag gesture. */
export const widgetDragSchema = z.discriminatedUnion('phase', [
  z
    .object({
      phase: z.literal('start'),
      generation: widgetVisibilityGenerationSchema,
      gestureId: widgetDragGestureIdSchema,
    })
    .strict(),
  z
    .object({
      phase: z.literal('move'),
      generation: widgetVisibilityGenerationSchema,
      gestureId: widgetDragGestureIdSchema,
    })
    .strict(),
  z
    .object({
      phase: z.literal('end'),
      generation: widgetVisibilityGenerationSchema,
      gestureId: widgetDragGestureIdSchema,
    })
    .strict(),
])
export type WidgetDragPayload = z.infer<typeof widgetDragSchema>

export const outputDeliveryRequestSchema = z
  .object({
    text: z.string().max(200_000),
    autoPaste: z.boolean(),
    pasteDelayMs: z.number().int().min(50).max(1_000),
    /** Set for a dictation: main reads the delivered app and keeps it for the dictation's record (ADR-0100). */
    dictationId: z.string().min(1).max(256).optional(),
  })
  .strict()

/** The longest PNG data URL Copy image sends to main. */
export const MAX_OUTPUT_IMAGE_DATA_URL = 64_000_000
/** A PNG the window drew, for the clipboard. The window converts every image to PNG first, so main reads one format. */
export const outputImageRequestSchema = z
  .object({
    dataUrl: z.string().startsWith('data:image/png;base64,').max(MAX_OUTPUT_IMAGE_DATA_URL),
  })
  .strict()

export const transcriptPolishAsrContextSchema = z
  .object({
    /** Word count of each streaming ASR segment, in emit order. */
    segmentWords: z.array(z.number().int().min(0).max(100_000)).max(500),
    /**
     * Audio RMS of each segment, aligned with segmentWords. Discriminates a
     * silent microphone (low RMS, empty text is correct) from ASR losing real
     * speech (speech-level RMS, empty text is a transcription failure).
     */
    segmentRms: z.array(z.number().finite().min(0).max(10)).max(500).optional(),
    /** Full recording duration in milliseconds. */
    durationMs: z.number().finite().min(0),
  })
  .strict()

export const transcriptPolishRequestSchema = z
  .object({
    text: z.string().min(1).max(200_000),
    /** Optional word-count-only ASR metadata for loss diagnostics. */
    asr: transcriptPolishAsrContextSchema.optional(),
  })
  .strict()

export const transcriptPolishResultSchema = z
  .object({
    text: z.string().max(200_000),
    applied: z.boolean(),
  })
  .strict()

export type TranscriptPolishAsrContext = z.infer<typeof transcriptPolishAsrContextSchema>
export type TranscriptPolishRequest = z.infer<typeof transcriptPolishRequestSchema>
export type TranscriptPolishResult = z.infer<typeof transcriptPolishResultSchema>

export const TRANSCRIPTION_PRIVACY_NOTICE = 'Your audio never leaves this computer. Only AI cleanup, when on, sends the text to OpenRouter.' as const

/** What Settings says while an OpenRouter speech model transcribes dictation (ADR-0160). */
export const CLOUD_TRANSCRIPTION_PRIVACY_NOTICE = 'Your audio goes through OpenRouter to the model you pick, and the text comes back. Your dictionary words go with it as spelling hints when the model takes them. Audio is never saved on this computer, and the speech model here is unloaded while this is on.' as const

/** The recorder's own ceiling as PCM16 bytes, plus the WAV header. */
const MAX_TRANSCRIPTION_AUDIO_BYTES = MAX_TRANSCRIPTION_SAMPLES * 2 + 44

/**
 * How long the renderer waits for one segment before giving up on it. The speech model takes well
 * under a second for a 15-second segment on a laptop; the 15-second floor is for a slow machine or
 * a busy one, and a deadline that is never reached costs nothing.
 */
export function transcriptionTimeoutMs(audioSeconds: number): number {
  return Math.min(30_000, Math.max(15_000, 8_000 + 300 * audioSeconds))
}

export const transcriptionRequestSchema = z.object({
  requestId: z.string().min(1).max(128),
  wav: z.custom<ArrayBuffer>((value) => value instanceof ArrayBuffer && value.byteLength > 44 && value.byteLength <= MAX_TRANSCRIPTION_AUDIO_BYTES),
  timeoutMs: z.number().int().min(250).max(30_000),
  /**
   * `local` transcribes this segment on this computer even while an OpenRouter speech model transcribes dictation: the
   * Dictate room's Transcribe on this computer, for a kept recording the cloud turned away (ADR-0160).
   */
  route: z.literal('local').optional(),
}).strict()

/**
 * Why a segment was not transcribed: the speech model is not downloaded or running yet
 * (`model-not-ready`), it ran and failed (`failed`), it took longer than the deadline (`timeout`),
 * the dictation was cancelled, or the audio was not a WAV the recorder makes (`malformed`).
 * Transcribing with OpenRouter (ADR-0160) adds why OpenRouter turned it away: no key saved (`no-key`), the key refused
 * (`unauthorized`), no credit left (`billing`), too many requests (`rate-limited`), OpenRouter not reached (`network`),
 * or the chosen model no longer offered (`model-unavailable`).
 */
export const transcriptionFailureReasonSchema = z.enum([
  'model-not-ready', 'failed', 'timeout', 'cancelled', 'malformed',
  'no-key', 'unauthorized', 'billing', 'rate-limited', 'network', 'model-unavailable',
])

export const transcriptionResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), text: z.string().max(200_000) }).strict(),
  z.object({ ok: z.literal(false), reason: transcriptionFailureReasonSchema }).strict(),
])

/** Whether OpenRouter accepts the saved key, for AI cleanup (Verify key in Settings → Cleanup). */
export const openRouterKeyCheckSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }).strict(),
  z.object({ ok: z.literal(false), reason: z.enum(['unconfigured', 'unreadable', 'unauthorized', 'http', 'network', 'timeout']) }).strict(),
])

/** OpenRouter's text models and active presets, for the cleanup model picker in Settings → Cleanup (ADR-0122). */
export const openRouterModelListSchema = z.discriminatedUnion('ok', [
  /** `complete` is false when the read stopped before OpenRouter's last page. */
  z.object({ ok: z.literal(true), complete: z.boolean(), models: z.array(z.object({ id: z.string().min(1).max(128), name: z.string().max(200) }).strict()).max(5_000) }).strict(),
  z.object({ ok: z.literal(false), reason: z.enum(['http', 'network', 'timeout']) }).strict(),
])

/**
 * OpenRouter's speech models, best first, for the list in Settings → Dictation (ADR-0160). `wer` and `medianMs` are
 * Sotto's own measurements (`scoredBy: 'sotto'`), and null for a model Sotto has not tested yet. `zdr` says whether the model has a host that keeps no audio.
 */
export const cloudSpeechModelSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().max(200),
  maker: z.string().max(100),
  zdr: z.boolean(),
  wer: z.number().min(0).max(10).nullable(),
  medianMs: z.number().int().min(0).max(120_000).nullable(),
  usdPerHour: z.number().min(0).max(1_000).nullable(),
  scoredBy: z.enum(['sotto']).nullable(),
}).strict()

export const cloudSpeechModelListSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), models: z.array(cloudSpeechModelSchema).max(500) }).strict(),
  z.object({ ok: z.literal(false), reason: z.enum(['http', 'network', 'timeout']) }).strict(),
])

export type CloudSpeechModel = z.infer<typeof cloudSpeechModelSchema>
export type CloudSpeechModelList = z.infer<typeof cloudSpeechModelListSchema>
export type TranscriptionFailureReason = z.infer<typeof transcriptionFailureReasonSchema>
export type TranscriptionRequest = z.infer<typeof transcriptionRequestSchema>
export type TranscriptionResult = z.infer<typeof transcriptionResultSchema>
export type OpenRouterKeyCheck = z.infer<typeof openRouterKeyCheckSchema>
export type OpenRouterModelList = z.infer<typeof openRouterModelListSchema>

export const UPDATE_CHECK_PRIVACY_NOTICE = 'Asks GitHub whether a newer Sotto is out. GitHub sees your IP address and your version, but no ID for this install.' as const

const updateVersionSchema = z.string().min(1).max(64)
/** One sentence from the updater, already trimmed to something a tooltip can hold. */
const updateProblemSchema = z.string().min(1).max(240)

/**
 * One observable step of the update lifecycle. `unsupported` is the honest
 * answer for a development run, an E2E run, stable on a Mac and Linux, none of
 * which has an update feed it can take. `failed` is a check that could not be completed; a
 * download or install that fails keeps its phase and carries the failure as
 * `problem`, so the offer (or the installer already on disk) is never lost and
 * the same control simply offers to try again.
 */
export const updatePhaseSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('idle') }).strict(),
  z.object({ phase: z.literal('checking') }).strict(),
  z.object({ phase: z.literal('up-to-date') }).strict(),
  z
    .object({ phase: z.literal('available'), version: updateVersionSchema, problem: updateProblemSchema.nullable(), failedStep: z.enum(['check', 'download']).optional() })
    .strict(),
  z
    .object({
      phase: z.literal('downloading'),
      version: updateVersionSchema,
      percent: z.number().int().min(0).max(100),
    })
    .strict(),
  z
    .object({ phase: z.literal('downloaded'), version: updateVersionSchema, problem: updateProblemSchema.nullable() })
    .strict(),
  z.object({ phase: z.literal('failed'), problem: updateProblemSchema.nullable() }).strict(),
  z.object({ phase: z.literal('unsupported') }).strict(),
])

export const updateStatusSchema = z
  .object({
    currentVersion: updateVersionSchema,
    /** Main supplies this even when updating is unsupported. Older fixtures may omit it. */
    releaseTrack: z.enum(['stable', 'owl']).optional(),
    /** Main's immutable startup answers. Older fixtures may omit them. */
    owlFeatures: z.record(z.string(), z.boolean()).optional(),
    /** Compatibility alias for owlFeatures.watcher, wrapping the Owl feature list. */
    watcherEnabled: z.boolean().optional(),
    phase: updatePhaseSchema,
    /** When the last check started, as epoch milliseconds; null before the first. */
    checkedAt: z.number().int().nonnegative().nullable(),
  })
  .strict()

export type UpdatePhase = z.infer<typeof updatePhaseSchema>
export type UpdateStatus = z.infer<typeof updateStatusSchema>

export type UnavailableResult = Readonly<{ ok: false; reason: 'unavailable' }>
export type CommandResult = Readonly<{ ok: true }> | UnavailableResult

/** `message` is Linux's: Sotto's keys are Hyprland bindings, and the row shows why one could not change in Hyprland's own terms. */
export type HotkeyChangeResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; reason: 'conflict' | 'invalid' | 'unavailable'; message?: string | undefined }>

/** Every dictation shortcut at once; `press[0]` is `settings.hotkey`. */
/** `standby`: put the main shortcut on standby, or bring it back; left out, it stays as it is. */
export type DictationShortcutsChange = Readonly<{ press: readonly string[]; hold: readonly string[]; standby?: boolean | undefined }>

/** A refused change names the chord that failed when one did; the previous shortcuts stay in force. */
export type DictationShortcutsResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; reason: 'conflict' | 'invalid' | 'unavailable'; chord?: string | undefined; message?: string | undefined }>

/** `unsupported-key`: a key outside the shortcut table was pressed, so no chord was taken. */
export type KeyRecordResult =
  | Readonly<{ kind: 'recorded'; chord: string }>
  | Readonly<{ kind: 'cancelled' }>
  | Readonly<{ kind: 'unsupported-key' }>
  | Readonly<{ kind: 'unavailable' }>

/** The key listener's standing: macOS Input Monitoring granted or denied; `not-needed` while nothing needs it or where no grant exists (Windows); `unsupported` where the listener cannot run. */
export type KeyListenerPermission = 'granted' | 'denied' | 'not-needed' | 'unsupported'

export type DictationCommand = Readonly<{
  /** `cancel` stops work in progress; `dismiss` clears an error and a kept recording; `retry` sends it again. */
  type: 'toggle' | 'start' | 'stop' | 'cancel' | 'retry' | 'dismiss'
}>

export interface StartupState {
  readonly enabled: boolean
  /** Linux only: sign-in startup is available in packaged builds. */
  readonly supported?: boolean | undefined
  /** macOS only: the login item is on but waits for the user to allow it in System Settings > General > Login Items. */
  readonly approvalRequired?: boolean | undefined
}

export type OutputOutcome = 'pasted' | 'copied' | 'clipboard-unavailable' | 'empty'
export type OutputResult = OutputOutcome | UnavailableResult
export type OutputDeliveryRequest = z.infer<typeof outputDeliveryRequestSchema>
export type OutputImageRequest = z.infer<typeof outputImageRequestSchema>

export interface SottoBridge {
  readonly usage?: import('./usageDashboard').UsageBridge
  /** Delegation between threads (ADR-0081), present only while the Owl list turns it on. */
  readonly delegations?: import('./delegation').DelegationsBridge
  /** Parent-to-parent thread coordination (ADR-0216), present only while its Owl feature is on. */
  readonly coordination?: import('./threadCoordination').CoordinationBridge
  /** Mods (ADR-0217), present only while the `mods` Owl feature is on. */
  readonly mods?: import('./mods').ModsBridge
  /** Scheduled tasks and playbooks (ADR-0218), present only while the `scheduled-tasks` Owl feature is on. */
  readonly scheduledTasks?: import('./scheduledTasks').ScheduledTasksBridge
  /** A secret request's card (ADR-0219), present only while the `secret-requests` Owl feature is on. */
  readonly secretRequests?: import('./secretRequests').SecretRequestsBridge
  /** A Dynamic thread overseer's record (ADR-0191 decision 9), present only while the `dynamic-threads` Owl feature is on. */
  readonly dynamicRecord?: import('./dynamicRecord').DynamicRecordBridge
  /** Every machine's check queue (#1312), present only while Watcher and Work across machines are both on, as the machines line is. */
  readonly checks?: import('./checkQueue').CheckQueuesBridge
  /** Continuing a thread on another provider (ADR-0089), present only while the Owl list turns it on. */
  readonly continueThread?: import('./continueThread').ContinueBridge
  /** Moving threads to another machine (#1178), present only while Watcher and Work across machines are both on, as the machines line is. */
  readonly threadMoves?: import('./threadMoves').ThreadMovesBridge
  /** Next prompts after a finished turn (ADR-0132), present only while the `next-prompt` Owl feature is on and this computer runs threads. */
  readonly nextPrompt?: import('./nextPrompt').NextPromptBridge
  /** The Council (ADR-0177), present only while the `council` Owl feature is on and this computer runs threads. */
  readonly council?: import('./council').CouncilBridge
  /** The popup's shortcut for Settings, and what `/open` asks the window to show (ADR-0181): only while the `popup` Owl feature is on. */
  readonly popup?: import('./popup').PopupShortcutBridge
  /** Signing Sotto's OpenCode in to model sources (#1104), present only while OpenCode's Owl feature is on. */
  readonly opencode?: import('./opencodeSignIn').OpenCodeSignInBridge
  /** Signing Codex, Claude Code or Grok Build in on this computer from its row in Settings › Providers (ADR-0200). */
  readonly providerSignIn?: import('./localProviderSignIn').LocalProviderSignInBridge
  /** Signing Cursor in and out on this computer (ADR-0128), present only while Cursor's Owl feature is on. */
  readonly cursor?: import('./cursorSignIn').CursorSignInBridge
  /** Antigravity's Gemini Enterprise sign-in and Sign out on this computer (ADR-0212). */
  readonly antigravity?: import('./antigravityAccount').AntigravityAccountBridge
  /** Antigravity native `/swarm` board reads (ADR-0223), present only while `antigravity-swarm-board` is on. */
  readonly antigravitySwarm?: import('./antigravitySwarm').AntigravitySwarmBridge
  /** The user's own model servers (ADR-0124), present only while the `own-model-servers` Owl feature is on and OpenCode runs on this computer. */
  readonly ownServers?: import('./ownModelServers').OwnServersBridge
  /** Measuring the user's own server for AI cleanup (ADR-0136), present only while its Owl feature runs. */
  readonly ownServerCleanup?: import('./ownServerCleanup').OwnServerCleanupBridge
  /** Main's watch on itself and Record a minute (ADR-0098), present only while the `main-freeze` Owl feature is on. */
  readonly mainActivity?: import('./mainActivity').MainActivityBridge
  /** Keep main up to date (ADR-0142): only while the `keep-main-current` Owl feature is on and the local host runs. */
  readonly mainCheckout?: import('./mainCheckout').MainCheckoutBridge
  /** The see-through window (ADR-0150): only while the Owl feature `glass-theme` is on. */
  readonly glassWindow?: import('./glassWindow').GlassWindowBridge
  /** Notifications when a thread has finished or needs the user (ADR-0117), present only while the Owl feature is on, on a Mac that can show them. */
  readonly notifications?: import('./desktopNotifications').NotificationsBridge
  /** The interface language (ADR-0123), present only while the `interface-language` Owl feature is on. */
  readonly interfaceLanguage?: import('./interfaceLanguageBridge').InterfaceLanguageBridge

  readonly omarchySetup?: import('./omarchySetup').OmarchySetupBridge
  readonly watcher?: import('./watcherRoom').WatcherBridge
  readonly hosts?: import('./hosts').HostsBridge
  readonly phones?: import('./phones').PhonesBridge
  /** Teams (ADR-0186); main answers it only while the `teams` Owl feature is on. */
  readonly teams?: import('./teams').TeamsBridge
  /** Let apps on this computer connect (ADR-0180); main answers it only while the `local-apps` Owl feature is on. */
  readonly localApps?: import('./localApps').LocalAppsBridge
  /** Settings › Plugins (ADR-0205); main answers it only while the `plugins` Owl feature is on. */
  readonly plugins?: import('./plugins').PluginsBridge
  readonly requestDrafts?: import('./requestDrafts').RequestDraftBridge
  readonly terminal?: import('./terminal').TerminalBridge
  readonly browser?: import('./browser').BrowserBridge
  readonly cloudIphone?: import('./cloudIphone').CloudIphoneBridge
  readonly themes?: import('./themes/bridge').ThemesBridge
  readonly gitChanges?: import('./gitChanges').GitChangesBridge
  readonly subagents?: import('./subagents').SubagentsBridge
  readonly files?: import('./files').FilesBridge
  readonly visuals?: import('./visualPages').VisualPagesBridge
  readonly memory?: import('./memory').MemoryBridge
  readonly agents?: import('./agents').AgentWireBridge
  readonly platform: SottoPlatform

  listRecoveryNotices(): Promise<readonly RecoveryNotice[]>
  onRecoveryNotice(listener: (notice: RecoveryNoticeEvent) => void): Unsubscribe
  dismissPastePermissionNotice(code: PastePermissionNoticeCode): Promise<CommandResult>

  getSettings(): Promise<AppSettings>
  updateSettings(patch: SettingsPatch): Promise<AppSettings>
  resetSettings(): Promise<AppSettings>
  onSettingsChanged(listener: (settings: AppSettings) => void): Unsubscribe

  listHistory(): Promise<HistoryEntry[]>
  /** Reports a finished dictation. Main keeps its record, and its transcript while Keep local history is on. */
  addHistory(entry: FinishedDictation): Promise<HistoryEntry[]>
  searchHistory(query: string): Promise<HistoryEntry[]>
  deleteHistory(id: string): Promise<boolean>
  clearHistory(): Promise<void>
  /** Every dictation record, newest first (ADR-0100): numbers and the delivered app, never text. */
  listDictationRecords(): Promise<DictationRecord[]>
  /** One dictation's record, or null when it has none; read after a dictation instead of every record again. */
  getDictationRecord(id: string): Promise<DictationRecord | null>

  getHotkey(): Promise<string | null>
  replaceHotkey(accelerator: string): Promise<HotkeyChangeResult>
  /** Owl feature `dictation-hold-shortcuts`: replaces every dictation shortcut at once. */
  replaceDictationShortcuts?(change: DictationShortcutsChange): Promise<DictationShortcutsResult>
  /** While Settings records a shortcut, every dictation shortcut stands down so the keys reach the recorder; main resumes them after 60 s regardless. */
  suspendDictationShortcuts?(suspended: boolean): Promise<CommandResult>
  /** Windows and macOS with the Owl feature on: records one chord through the key listener, Fn and the Win key included. */
  recordDictationKeys?(): Promise<KeyRecordResult>
  cancelDictationKeyRecord?(): Promise<CommandResult>
  /** The keys held during a recording, as chord tokens. */
  onDictationKeysHeld?(listener: (tokens: readonly string[]) => void): Unsubscribe
  /** Linux: one of Sotto's own Hyprland bindings fired during a recording, so the keys never reached the page. */
  onDictationKeysTaken?(listener: (role: 'press' | 'hold') => void): Unsubscribe
  getKeyListenerPermission?(): Promise<KeyListenerPermission>
  /** Asks macOS for Input Monitoring and opens its pane in System Settings. */
  requestKeyListenerPermission?(): Promise<KeyListenerPermission>
  onKeyListenerPermission?(listener: (permission: KeyListenerPermission) => void): Unsubscribe

  /** Local numeric handoff marks, present only for an explicitly timed run. */
  readonly dictationTiming?: DictationTimingBridge

  requestDictation(command: DictationCommand): Promise<CommandResult>
  onDictationCommand(listener: (command: DictationCommand) => void): Unsubscribe

  publishWidgetState(state: WidgetSnapshot): Promise<CommandResult>

  deliverOutput(request: OutputDeliveryRequest): Promise<OutputResult>
  /** Puts an image on the clipboard; `unavailable` when it could not be read or written. */
  copyImage?(request: OutputImageRequest): Promise<CommandResult>

  polishTranscript(request: TranscriptPolishRequest): Promise<TranscriptPolishResult>

  transcribe(request: TranscriptionRequest): Promise<TranscriptionResult>
  cancelTranscription(requestId: string): Promise<CommandResult>
  getSpeechModelStatus(): Promise<SpeechModelStatus>
  /** Retries the chosen model (resumes its download or starts it again); progress arrives through onSpeechModelStatus. */
  downloadSpeechModel(): Promise<CommandResult>
  /** Every model the user can choose on this computer. */
  listSpeechModels(): Promise<SpeechModelOption[]>
  /** Makes a model the one dictation uses; refused for an id that is not on the list. */
  chooseSpeechModel(id: string): Promise<CommandResult>
  onSpeechModelStatus(listener: (status: SpeechModelStatus) => void): Unsubscribe
  checkOpenRouterKey(): Promise<OpenRouterKeyCheck>
  /** OpenRouter's text models, newest list on every call; saved presets use the configured key. */
  listOpenRouterModels(): Promise<OpenRouterModelList>
  /** OpenRouter's speech models, best first (Owl `cloud-dictation`, ADR-0160); refused while that feature is off. */
  listCloudSpeechModels(): Promise<CloudSpeechModelList>
  /** Asks the operating system for the microphone before Chromium captures. */
  ensureMicrophoneAccess(onWaiting?: (waiting: boolean) => void): Promise<boolean>

  getUpdateStatus(): Promise<UpdateStatus | UnavailableResult>
  checkForUpdates(): Promise<UpdateStatus | UnavailableResult>
  downloadUpdate(): Promise<CommandResult>
  installUpdate(): Promise<CommandResult>
  onUpdateStatus(listener: (status: UpdateStatus) => void): Unsubscribe
  /** The application menu's "Check for Updates…": the window runs the same check its own control would. */
  onUpdateCheckRequested(listener: () => void): Unsubscribe
  /** The application menu's Settings… (Cmd+, on a Mac, Ctrl+, elsewhere): the window opens Settings. */
  onSettingsRequested(listener: () => void): Unsubscribe

  getStartup(): Promise<StartupState>
  setStartup(enabled: boolean): Promise<StartupState>

  showApp(): Promise<void>
  /** Opens a validated web/mail link after explicit activation in the main renderer. */
  openExternalLink?(url: string): Promise<CommandResult>
  /** Opens one of a question's pages on this computer, named by its request and token (ADR-0085). */
  openQuestionPage?(input: import('./questionPageOpen').QuestionPageOpen): Promise<import('./questionPageOpen').QuestionPageOpenResult>
  /** Opens a macOS Privacy & Security pane after explicit activation; refused as unavailable elsewhere. */
  openSystemSettings?(pane: import('./systemSettings').SystemSettingsPane): Promise<CommandResult>
  hideApp(): Promise<void>
  minimizeApp(): Promise<void>
  reloadApp(): Promise<void>
  toggleMaximizeApp(): Promise<void>
  getWindowMaximized(): Promise<boolean>
  onWindowMaximized(listener: (maximized: boolean) => void): () => void
  onWindowHidden(listener: () => void): () => void
  /** Whether the main window can be seen, with the latest answer replayed to the first listener. */
  onWindowVisible(listener: (visible: boolean) => void): () => void
  quitApp(): Promise<void>
}

/** Main passes this to the widget's renderer while the `living-widget-owl` Owl feature is on (ADR-0178). */
export const LIVING_OWL_RENDERER_ARGUMENT = '--sotto-living-owl'

/** Least-privilege surface exposed only inside the non-focusing widget renderer. */
export interface SottoWidgetBridge {
  readonly dictationTiming?: DictationTimingBridge
  readonly platform: SottoPlatform
  /** The interface language (ADR-0123), present only while the `interface-language` Owl feature is on. */
  readonly interfaceLanguage?: import('./interfaceLanguageBridge').InterfaceLanguageBridge
  /** The living owl (ADR-0178), present only while its Owl feature is on. */
  readonly livingOwl?: true

  onWidgetState(listener: (state: WidgetSnapshot) => void): Unsubscribe
  onWidgetVisibilityChange(listener: (visibility: WidgetVisibilityPayload) => void): Unsubscribe
  requestToggle(): Promise<CommandResult>
  requestStop(): Promise<CommandResult>
  requestCancel(): Promise<CommandResult>
  requestRetry(): Promise<CommandResult>
  requestDismiss(): Promise<CommandResult>
  setPresentation(payload: WidgetPresentationPayload): Promise<CommandResult>
  reportDrag(payload: WidgetDragPayload): Promise<CommandResult>
}

declare global {
  interface Window {
    sotto?: SottoBridge
    sottoWidget?: SottoWidgetBridge
    /** The popup's window alone (ADR-0181). */
    sottoPopup?: import('./popup').PopupBridge
    /** Present only when the non-packaged main process admits SOTTO_E2E. */
    sottoE2E?: SottoE2EBridge
    /**
     * Immutable second gate for visual tests. It is recognized only in a renderer compiled
     * with the exact test-only environment value SOTTO_VISUAL_PREVIEW=1.
     */
    readonly __SOTTO_VISUAL_PREVIEW__?: true
  }
}
