import { modsOffKeysTaken } from '../shared/threadShortcuts'
import { createDictationTiming } from './performance/dictationTiming'
import { DICTATION_TIMING_ARGUMENT, dictationTimingNow, markDictationTiming } from '../shared/dictationTiming'
import { t } from '@lingui/core/macro'
import { registerHostQuitDrain, type HostQuitHandles } from './app/hostQuitDrain'
import { startShortcut } from '../shared/dictationShortcuts'
import { parseHostEntityKey } from '../shared/clientIdentity'
import { addressFromHost } from '../shared/hostBrowser'
import { BROWSER_EVENT } from '../shared/browser'
import { questionPageDestination } from './hosts/questionPageDestination'
import { NEXT_PROMPT_RENDERER_ARGUMENT } from '../shared/nextPrompt'
import { DELEGATION_RENDERER_ARGUMENT } from '../shared/delegation'
import { COORDINATION_RENDERER_ARGUMENT } from '../shared/threadCoordination'
import { ANTIGRAVITY_SWARM_RENDERER_ARGUMENT } from '../shared/antigravitySwarm'
import { MODS_ALL_OFF, MODS_RENDERER_ARGUMENT } from '../shared/mods'
import { SECRET_REQUESTS_RENDERER_ARGUMENT } from '../shared/secretRequests'
import { DYNAMIC_THREADS_RENDERER_ARGUMENT } from '../shared/dynamicThreads'
import { CONTINUE_RENDERER_ARGUMENT } from '../shared/continueThread'
import { COUNCIL_RENDERER_ARGUMENT } from '../shared/council'
import { SCHEDULED_TASKS_RENDERER_ARGUMENT } from '../shared/scheduledTasks'
import { CONNECT_RENDERER_ARGUMENT } from '../shared/connect'
import type { QuestionPageOpenResult } from '../shared/questionPageOpen'
import { installVisualSandbox, type VisualContentsLike } from './agents/visualSandbox'
import { startDeadProxy, VISUAL_SCHEME_PRIVILEGES } from './agents/visualSeal'
import { THREAD_MEDIA_SCHEME_PRIVILEGES, threadVideoResponse } from './agents/threadMediaScheme'
import { THREAD_MEDIA_SCHEME } from '../shared/threadVideoUrl'
import { FIGTREE_FONT_FACES } from '../shared/figtreeFonts'
import { VISUAL_PARTITION } from '../shared/visualPages'
import { requireLocalHistoryCleanup } from './hosts/inactiveLocalHost'
import { phonesCompressed } from './phones/phoneCompression'
import { hostedTerminals } from './hosts/hostedTerminals'
import { sshExecutable } from './hosts/sshProcess'
import { startOutOfProcessEngine } from './engine/remoteEngine'
import { FilesBindingsMirror } from './engine/filesBindingsMirror'
import type { DesktopEngine, DesktopEngineOptions, EngineShellBridge, GitChangesMethod } from './engine/types'
import { chooseProjectDirectoryInElectron } from './agents/projectDirectoryDialog'
import { mediaThumbnailMaker } from './agents/mediaThumbnail'
import { version as appVersion } from '../../package.json'
import {
  app,
  autoUpdater as nativeAutoUpdater,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  protocol,
  screen,
  session,
  safeStorage,
  shell,
  systemPreferences,
  Tray,
  utilityProcess,
  type Event as ElectronEvent,
  type MenuItemConstructorOptions,
  type WebContents,
  type WebContentsWillFrameNavigateEventParams,
  type WebContentsWillNavigateEventParams,
  type WebContentsWillRedirectEventParams,
} from 'electron'
import { execFile, spawn } from 'node:child_process'
import { appendFile, readFile, realpath, rename, stat } from 'node:fs/promises'
import { homedir, release as osRelease } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'

import {
  bootstrapSotto,
  installSessionPermissionPolicy,
  NativeRuntimeController,
  type BootstrapDiagnostic,
  type NativeRuntimeDiagnostic,
  type PermissionCheckHandler,
  type PermissionRequestHandler,
  type SessionPermissionAdapter,
} from './app/bootstrap'
import { buildApplicationMenuTemplate } from './app/applicationMenu'
import { editContextMenuTemplate } from './app/editContextMenu'
import { installGuiPath } from './app/guiPath'
import { NativeMessageDelivery } from './app/nativeMessageDelivery'
import { NativeDictationLifecycle } from './app/nativeDictationLifecycle'
import { HotkeyManager, syncEscapeForWidgetSnapshot } from './hotkeys/hotkeyManager'
import { createDictationShortcutRouter, type DictationShortcutEvent } from './hotkeys/dictationShortcutRouter'
import { holdCanStart } from './hotkeys/chordMatcher'
import { createKeyListener, type KeyListener } from './hotkeys/keyListener'
import { createKeyListenerPasteAdapter } from './hotkeys/keyListenerPaste'
import { createDictationShortcutLifecycle, interruptOnLockAndSleep } from './hotkeys/dictationShortcutLifecycle'
import { spawnKeyListenerHelper } from './hotkeys/keyListenerHelpers'
import { parseDictationEdge } from './hotkeys/dictationCommand'
import { LinuxDictationShell } from './hotkeys/linuxDictationShell'
import { ShellWidgetMonitor } from './windows/shellWidgetMonitor'
import { findAuthorizedIpcSenderRole, isAuthorizedIpcSender, registerIpc } from './ipc/registerIpc'
import { createMicrophoneAccessGate } from './media/microphoneAccess'
import {
  createSpawnProcessAdapter,
  OutputService,
  type PasteProcessAdapter,
} from './output/outputService'
import {
  ALWAYS_TRUSTED_ACCESSIBILITY,
  createAccessibilityGate,
  createAccessibilityGatedPasteAdapter,
  type AccessibilityTrustAdapter,
} from './output/pasteAccessibility'
import { createPasteCommands } from './output/pasteCommand'
import { createHyprlandPasteAdapter, sanitizeLinuxPasteText } from './output/pasteCommand.linux'
import { createWaylandClipboard } from './output/waylandClipboard'
import { createWarmPasteAdapter } from './output/pasteHelper'
import { createHyprlandFocusedApp, createLsappinfoFocusedApp } from './output/focusedApp'
import { createOsascriptPasteAdapter, type OsascriptPasteEvent } from './output/pasteOsascript'
import { createPastePermissionRecovery } from './output/pastePermissionRecovery'
import { createSystemSettingsOpener } from './app/systemSettings'
import { TranscriptPolishService } from './llm/transcriptPolishService'
import { LocalTranscriptionService } from './asr/localTranscriptionService'
import { CloudTranscriptionService } from './asr/cloudTranscriptionService'
import { OpenRouterSpeechModels, type OpenRouterSpeechModelsEvent } from './llm/openRouterSpeechModels'
import { defaultCloudSpeechModel } from '../shared/cloudSpeechModels'
import { createParakeetEngineLoader } from './asr/parakeetEngine'
import { SpeechModelStore } from './asr/speechModelStore'
import { SpeechModelManager } from './asr/speechModelManager'
import { createDictationGate } from './hotkeys/dictationGate'
import { coreMlHelperAvailable, createCoreMlEngineLoader } from './asr/coreMlEngine'
import { findFluidAudioModels, fluidAudioModelsRoot } from './asr/fluidAudioModels'
import { checkOpenRouterKey } from './llm/openRouterKeyCheck'
import { listOpenRouterModels, type OpenRouterModelsEvent } from './llm/openRouterModels'
import { PARAKEET_V3, SOTTO_SPEECH_MODELS, sottoSpeechModel, sottoSpeechModelOption, speechModelHere, type SpeechModelOption, type SpeechModelStatus } from '../shared/speechModel'
import { createElectronUpdaterAdapter } from './updates/electronUpdaterAdapter'
import { newVersionListener, UpdateService, waitingVersion } from './updates/updateService'
import { e2eUpdater } from './updates/e2eUpdater'
import { glassMaterialFor, platformProfile, updatesInApp, type WidgetAlwaysOnTopLevel } from './platformProfile'
import { registerGlassWindowIpc } from './windows/glassWindowIpc'
import { readTransparencyEffects } from './windows/transparencyEffects'
import { GLASS_WINDOW_CHANGED } from '../shared/glassWindow'
import { GLASS_THEME_ID } from '../shared/themes/glass'
import { RecoveryNoticeCenter, type RecoveryNoticeLogEvent } from './storage/recoveryNoticeCenter'
import { createStorageRepositories } from './storage/repositories'
import type { HistoryLogEvent } from './storage/historyRepository'
import { migrateLegacyUserData } from './storage/migrateLegacyUserData'
import {
  WidgetPlacementRepository,
  type StoredWidgetPlacement,
} from './storage/widgetPlacementRepository'
import { NativeSettingsCoordinator } from './settings/nativeSettingsCoordinator'
import { StartupService } from './startup/startupService'
import { linuxAutostart, type LinuxAutostartEvent } from './startup/linuxAutostart'
import {
  TrayController,
  type TrayAdapter,
  type TrayMenuItem,
  type TrayState,
} from './tray/trayController'
import {
  createTrayResource,
  NativeTrayCreationError,
} from './tray/trayIcon'
import { menuBarIconShown, menuBarOwlWanted, startMenuBarOwl, type MenuBarOwl } from './tray/menuBarOwl'
import { electronOwlEnvironment } from './tray/menuBarOwlElectron'
import {
  parseDevelopmentRendererSources,
  WindowManager,
  type BrowserWindowLike,
  type NavigationEventName,
  type Rectangle,
  type RendererDiagnostic,
  type WebContentsLike,
  type WindowEventName,
  type WindowRendererIdentity,
} from './windows/windowManager'
import {
  DICTATION_COMMAND,
  DICTATION_KEYS_HELD,
  DICTATION_KEYS_TAKEN,
  KEY_LISTENER_PERMISSION_CHANGED,
  RECOVERY_NOTICE,
  SETTINGS_CHANGED,
  UPDATE_CHECK_REQUESTED,
  SETTINGS_OPEN_REQUESTED,
  UPDATE_STATUS,
  SPEECH_MODEL_STATUS,
} from '../shared/channels'
import { APP_ID, APP_NAME } from '../shared/constants'
import { getReleaseTrack, releaseTrackName } from '../shared/releaseTrack'
import { updateHostReleaseVersion } from './hosts/hostReleaseVersion'
import { WATCHER_MACHINES_RENDERER_ARGUMENT, WATCHER_RENDERER_ARGUMENT } from '../shared/watcherRoom'
import { runningVersion, owlFeaturesForRun } from './runningVersion'
import { MODEL_ROUTER_RENDERER_ARGUMENT } from '../shared/modelRouter'
import { heldProvidersOf, releasesHeldProvider } from '../shared/heldProviders'
import { LIVING_OWL_RENDERER_ARGUMENT, type DictationCommand, type TranscriptionRequest, type TranscriptionResult } from '../shared/contracts'
import type { WidgetSnapshot } from '../shared/dictation'
import { widgetPresentationFor } from '../shared/themeBranding'
import { dockPainter, readDockCoverage } from './dock/dockIcon'
import { resolvePlatform } from '../shared/platform'
import { configurePasswordStore } from './app/passwordStore'
import linuxTrayIconPath from '../../build/icon.png?asset'
import { cloudTranscriptionOn, defaultSettings, dictationOn, type AppSettings } from '../shared/settings'
import { blockSpellcheckDictionaryDownloads, disableChromiumFeatures, disableDnsPrefetching, enableWasmThreadSupport } from './security'
import {
  createE2EClipboard,
  createE2EGlobalShortcuts,
  createE2ENativeState,
  createE2EPasteProcess,
  failE2EOnUncaughtException,
  resolveE2EConfiguration,
  isTrustedMainE2ESender,
  snapshotE2EState,
} from './e2e/e2eBoundary'
import { E2E_SNAPSHOT_CHANNEL, E2E_TRIGGER_SHORTCUT_CHANNEL, E2E_BROWSER_AGENT_CHANNEL, e2eBrowserAgentSchema } from '../shared/e2e'
import { AGENT_CHOOSE_PROJECT_DIRECTORY } from '../shared/agents'
import { AgentCredentials } from './agents/credentials'
import { migrateDesktopKey } from './settings/migrateDesktopKey'
import { SecureSettings } from './agents/secureSettings'
import { MainActivityService, type MainActivityLogEvent } from './performance/mainActivityService'
import { HangWatchdog, WindowHangWatch, type HangWatchdogLogEvent } from './performance/hangWatchdog'
import { saveHangRecording, updateHangRecording } from './performance/hangRecording'
import { registerMainActivityIpc } from './performance/mainActivityIpc'
import { threadSwitchTimings } from './performance/threadSwitchTimings'
import { MAIN_CHECKOUT_RENDERER_ARGUMENT } from '../shared/mainCheckout'
import { fakeNotification } from './e2e/fakeNotification'
import { createDesktopNotifier, type DesktopNotifier } from './notifications/desktopNotifier'
import { registerNotificationIpc } from './notifications/notificationIpc'
import { mainProcessProfiler, windowProfiler } from './performance/profilers'
import { MAIN_ACTIVITY_CHANGED, MAIN_ACTIVITY_RENDERER_ARGUMENT } from '../shared/mainActivity'
import { DESKTOP_NOTIFICATIONS_RENDERER_ARGUMENT, NOTIFICATION_OPENED } from '../shared/desktopNotifications'
import { POPUP_RENDERER_ARGUMENT } from '../shared/popup'
import { createPopup, type Popup } from './popup/popup'
import { registerPopupIpc } from './popup/popupIpc'
import { INTERFACE_LANGUAGE_CHANGED, interfaceLanguageArgument } from '../shared/interfaceLanguageBridge'
import { MainInterfaceLanguage, preferredSystemLanguages } from './interfaceLanguage'
import { INTERFACE_LANGUAGE_SHOWN } from '../shared/interfaceLanguages'
import { USAGE_RENDERER_ARGUMENT } from '../shared/usageDashboard'
import { OPENCODE_HOSTS_RENDERER_ARGUMENT, OPENCODE_RENDERER_ARGUMENT } from '../shared/opencodeSignIn'
import { CURSOR_RENDERER_ARGUMENT } from '../shared/cursorSignIn'
import { OWN_SERVERS_RENDERER_ARGUMENT } from '../shared/ownModelServers'
import { OWN_SERVER_CLEANUP_RENDERER_ARGUMENT, type OwnCleanupChoice } from '../shared/ownServerCleanup'
import { loadHostIdentity } from './agents/hostIdentity'
import { FilesService } from './files/service'
import { registerToolsIpc } from './tools/ipc'
import { registerThemesIpc } from './themes/ipc'
import { OmarchyThemeMonitor, initializeOmarchySelection } from './themes/omarchy'
import { OmarchySetup, findOmarchyResources } from './omarchy/setup'
import { registerOmarchySetupIpc } from './omarchy/ipc'
import { OMARCHY_SETUP_CHANGED, OMARCHY_SETUP_FOCUS } from '../shared/omarchySetup'
import { OpenVsxClient } from './themes/openVsx'
import { createOpenVsxFixtureFetch } from './themes/openVsxFixture'
import { TerminalService } from './tools/terminal'
import { terminalTakesMenuShortcut } from './terminals/menuShortcuts'
import { BrowserService } from './tools/browser'
import { createBrowserAgentServer } from './tools/browserAgentTools'
import { BrowserFiles } from './tools/browserFiles'
import { BrowserProfiles } from './tools/browserProfiles'
import { findImportSources, importCookies, sweepImportScratch, type CookieTarget } from './tools/browserImport'
import { CloudIphoneService } from './tools/cloudIphone/service'
import { CloudUsageLedger } from './tools/cloudIphone/usageLedger'
import { RunCloudClient } from './tools/cloudIphone/runCloudClient'
import { registerCloudIphoneIpc } from './tools/cloudIphoneIpc'
import { CLOUD_IPHONE_EVENT } from '../shared/cloudIphone'
import { TERMINAL_EVENT } from '../shared/terminal'
import { removeRetiredVoiceCache } from './agents/retiredVoiceCache'
import { removeLegacyTelemetryFiles } from './storage/legacyTelemetryCleanup'
import { exposeStartupMarksForE2E } from './e2e/startupMarks'
import { markStartup } from './performance/startupMarks'
import { probeMemoryStore } from './memory/probe'

export { probeMemoryStore }

// The first line of main that runs, once every import above has loaded.
markStartup('main-bundle-evaluated')

const e2eConfiguration = resolveE2EConfiguration(app.isPackaged, process.env)
exposeStartupMarksForE2E(e2eConfiguration)
if (e2eConfiguration === null) {
  delete process.env.SOTTO_E2E
  delete process.env.SOTTO_E2E_SCENARIO
  delete process.env.SOTTO_E2E_USER_DATA
} else if (e2eConfiguration !== null) {
  app.setPath('userData', e2eConfiguration.userDataPath)
  failE2EOnUncaughtException(process, text => process.stderr.write(text), code => app.exit(code))
}
// Whether the phone listener compresses for phones (ADR-0025, November 10 amendment): read once, before any provider
// starts, so no process Sotto starts inherits `SOTTO_HOST_COMPRESS_PHONES=0`, as a headless host reads it (#2394).
const phoneCompression = phonesCompressed(process.env)
delete process.env.SOTTO_HOST_COMPRESS_PHONES

// The only read of process.platform in the application; every platform-varying
// decision resolves through this profile.
const platform = resolvePlatform(process.platform)
const profile = platformProfile(platform)
const platformDefaults = defaultSettings(profile.defaultHotkey, profile.defaultHoldShortcuts)

type NativeDiagnostic =
  | OpenRouterModelsEvent
  | OpenRouterSpeechModelsEvent
  | RecoveryNoticeLogEvent
  | 'omarchy-theme-missing'
  | 'popup-load-failed'
  | 'popup-renderer-gone'
  | 'omarchy-theme-invalid'
  | 'omarchy-theme-watch-failed'
  | 'omarchy-theme-refresh-failed'
  | 'shell-pill-refresh-failed'
  | MainActivityLogEvent
  | HangWatchdogLogEvent
  | LinuxAutostartEvent
  | BootstrapDiagnostic
  | NativeRuntimeDiagnostic
  | RendererDiagnostic
  | 'bootstrap-terminal-failed'
  | 'host-terminals-end-failed'
  | 'native-main-send-failed'
  | 'native-widget-state-delivery-failed'
  | 'native-widget-show-failed'
  | 'native-dictation-state-write-failed'
  | 'native-dictation-pid-start-unavailable'
  | 'settings-update-failed'
  | 'secure-key-migration-unavailable'
  | HistoryLogEvent
  | 'delivered-app-unreadable'
  | OsascriptPasteEvent
  | DictationShortcutEvent
  | 'dock-icon-unavailable'
  | 'dock-icon-failed'
  | 'owl-frames-unavailable'
  | 'owl-failed'
  | 'menu-bar-icon-show-failed'
  | 'desktop-notification-failed'
  | 'interface-language-load-failed'
  | 'phone-access-close-failed'
  | (string & {})

function logOperational(code: NativeDiagnostic): void {
  console.error(`[Sotto] ${code}`)
}

function toMenuTemplate(item: TrayMenuItem): MenuItemConstructorOptions {
  if (item.type === 'separator') {
    return { type: 'separator' }
  }
  if (item.type === 'checkbox') {
    return {
      type: 'checkbox',
      label: item.label ?? '',
      checked: item.checked ?? false,
      click: () => item.click?.(),
    }
  }
  return {
    type: 'normal',
    label: item.label ?? '',
    click: () => item.click?.(),
  }
}

function createPermissionAdapter(): SessionPermissionAdapter {
  return {
    setPermissionRequestHandler(handler: PermissionRequestHandler | null): void {
      session.defaultSession.setPermissionRequestHandler(
        handler === null
          ? null
          : (webContents, permission, callback, details) => {
              handler(webContents, permission, callback, details)
            },
      )
    },
    setPermissionCheckHandler(handler: PermissionCheckHandler | null): void {
      session.defaultSession.setPermissionCheckHandler(
        handler === null
          ? null
          : (webContents, permission, requestingOrigin, details) =>
              handler(webContents, permission, requestingOrigin, details),
      )
    },
  }
}

class ElectronBrowserWindowAdapter implements BrowserWindowLike {
  readonly webContents: WebContentsLike
  private readonly windowListenerCleanups = new Map<
    (event: { preventDefault(): void }) => void,
    () => void
  >()
  private readonly navigationCleanups = new Map<
    (event: { preventDefault(): void }, details: { readonly url: string }) => void,
    Map<NavigationEventName, () => void>
  >()
  private readonly rendererProcessGoneCleanups = new Map<() => void, () => void>()
  /** Held apart from `window`: once a window closes, its `webContents` getter throws, and the listeners still have to come off. */
  private readonly contents: WebContents

  constructor(private readonly window: BrowserWindow) {
    this.contents = window.webContents
    this.webContents = this.contents
  }

  on(
    event: WindowEventName,
    listener: (event: { preventDefault(): void }) => void,
  ): void {
    if (event === 'close') {
      const wrapped = (nativeEvent: { preventDefault(): void }): void => listener(nativeEvent)
      this.window.on('close', wrapped)
      this.windowListenerCleanups.set(listener, () => this.window.removeListener('close', wrapped))
      return
    }
    if (event === 'page-title-updated') {
      const wrapped = (nativeEvent: { preventDefault(): void }): void => listener(nativeEvent)
      this.window.on('page-title-updated', wrapped)
      this.windowListenerCleanups.set(listener, () => this.window.removeListener('page-title-updated', wrapped))
      return
    }
    if (event === 'hide' || event === 'minimize') {
      const wrapped = (): void => listener({ preventDefault: () => undefined })
      if (event === 'hide') {
        this.window.on('hide', wrapped)
        this.windowListenerCleanups.set(listener, () => this.window.removeListener('hide', wrapped))
      } else {
        this.window.on('minimize', wrapped)
        this.windowListenerCleanups.set(listener, () => this.window.removeListener('minimize', wrapped))
      }
      return
    }
    if (event === 'show' || event === 'restore') {
      const wrapped = (): void => listener({ preventDefault: () => undefined })
      if (event === 'show') {
        this.window.on('show', wrapped)
        this.windowListenerCleanups.set(listener, () => this.window.removeListener('show', wrapped))
      } else {
        this.window.on('restore', wrapped)
        this.windowListenerCleanups.set(listener, () => this.window.removeListener('restore', wrapped))
      }
      return
    }
    if (event === 'moved' || event === 'maximize' || event === 'unmaximize') {
      const wrapped = (): void => listener({ preventDefault: () => undefined })
      if (event === 'maximize') {
        this.window.on('maximize', wrapped)
        this.windowListenerCleanups.set(listener, () => this.window.removeListener('maximize', wrapped))
      } else if (event === 'unmaximize') {
        this.window.on('unmaximize', wrapped)
        this.windowListenerCleanups.set(listener, () => this.window.removeListener('unmaximize', wrapped))
      } else {
        this.window.on('moved', wrapped)
        this.windowListenerCleanups.set(listener, () => this.window.removeListener('moved', wrapped))
      }
      return
    }

    const wrapped = (): void => listener({ preventDefault: () => undefined })
    this.window.on('closed', wrapped)
    this.windowListenerCleanups.set(listener, () => this.window.removeListener('closed', wrapped))
  }

  removeListener(
    _event: WindowEventName,
    listener: (event: { preventDefault(): void }) => void,
  ): void {
    this.windowListenerCleanups.get(listener)?.()
    this.windowListenerCleanups.delete(listener)
  }

  getPosition(): readonly [number, number] {
    const { x, y } = this.window.getContentBounds()
    return [x, y]
  }

  setIgnoreMouseEvents(ignore: boolean, options?: { readonly forward: boolean }): void {
    this.window.setIgnoreMouseEvents(ignore, options)
  }

  setBackgroundColor(color: string): void {
    this.window.setBackgroundColor(color)
  }

  setBackgroundMaterial(material: 'acrylic' | 'none'): void {
    this.window.setBackgroundMaterial(material)
  }

  setVibrancy(type: 'under-window' | null): void {
    this.window.setVibrancy(type)
  }

  onNavigation(
    event: NavigationEventName,
    listener: (event: { preventDefault(): void }, details: { readonly url: string }) => void,
  ): void {
    let cleanup: () => void
    if (event === 'will-navigate') {
      const wrapped = (details: ElectronEvent<WebContentsWillNavigateEventParams>): void =>
        listener(details, { url: details.url })
      this.contents.on('will-navigate', wrapped)
      cleanup = () => this.contents.removeListener('will-navigate', wrapped)
    } else if (event === 'will-frame-navigate') {
      const wrapped = (details: ElectronEvent<WebContentsWillFrameNavigateEventParams>): void =>
        listener(details, { url: details.url })
      this.contents.on('will-frame-navigate', wrapped)
      cleanup = () => this.contents.removeListener('will-frame-navigate', wrapped)
    } else {
      const wrapped = (details: ElectronEvent<WebContentsWillRedirectEventParams>): void =>
        listener(details, { url: details.url })
      this.contents.on('will-redirect', wrapped)
      cleanup = () => this.contents.removeListener('will-redirect', wrapped)
    }

    const cleanups = this.navigationCleanups.get(listener) ?? new Map()
    cleanups.set(event, cleanup)
    this.navigationCleanups.set(listener, cleanups)
  }

  removeNavigationListener(
    event: NavigationEventName,
    listener: (event: { preventDefault(): void }, details: { readonly url: string }) => void,
  ): void {
    const cleanups = this.navigationCleanups.get(listener)
    cleanups?.get(event)?.()
    cleanups?.delete(event)
    if (cleanups?.size === 0) {
      this.navigationCleanups.delete(listener)
    }
  }

  onRenderProcessGone(listener: () => void): void {
    const wrapped = (): void => listener()
    this.contents.on('render-process-gone', wrapped)
    this.rendererProcessGoneCleanups.set(listener, () => {
      this.contents.removeListener('render-process-gone', wrapped)
    })
  }

  removeRenderProcessGoneListener(listener: () => void): void {
    this.rendererProcessGoneCleanups.get(listener)?.()
    this.rendererProcessGoneCleanups.delete(listener)
  }

  hide(): void {
    this.window.hide()
  }

  show(): void {
    this.window.show()
  }

  focus(): void {
    this.window.focus()
  }
  setFocusable(focusable: boolean): void { this.window.setFocusable(focusable) }

  maximize(): void { this.window.maximize() }
  unmaximize(): void { this.window.unmaximize() }
  isMaximized(): boolean { return this.window.isMaximized() }

  minimize(): void {
    this.window.minimize()
  }

  isMinimized(): boolean {
    return this.window.isMinimized()
  }

  isFullScreen(): boolean {
    return this.window.isFullScreen()
  }

  isVisible(): boolean {
    return this.window.isVisible()
  }

  restore(): void {
    this.window.restore()
  }

  showInactive(): void {
    this.window.showInactive()
  }

  setAlwaysOnTop(flag: boolean, level?: WidgetAlwaysOnTopLevel): void {
    this.window.setAlwaysOnTop(flag, level)
  }

  setVisibleOnAllWorkspaces(
    visible: boolean,
    options?: {
      readonly visibleOnFullScreen?: boolean
      readonly skipTransformProcessType?: boolean
    },
  ): void {
    this.window.setVisibleOnAllWorkspaces(visible, options)
  }

  getBounds(): Rectangle {
    return this.window.getContentBounds()
  }

  setBounds(bounds: Rectangle, animate?: boolean): void {
    this.window.setContentBounds(bounds, animate)
  }

  setPosition(x: number, y: number, animate?: boolean): void {
    const bounds = this.window.getContentBounds()
    this.window.setContentBounds({ ...bounds, x, y }, animate)
  }

  setSize(width: number, height: number, animate?: boolean): void {
    this.window.setContentSize(width, height, animate)
  }

  destroy(): void {
    this.window.destroy()
  }

  isDestroyed(): boolean {
    return this.window.isDestroyed()
  }

  loadURL(url: string): Promise<void> {
    return this.window.loadURL(url)
  }

  loadFile(path: string): Promise<void> {
    return this.window.loadFile(path)
  }
}

/**
 * Main's watch on itself (#1233). Development runs of the e2e suite may shorten the window and the recording; a packaged
 * build reads neither override.
 */
function createMainActivity(
  userDataPath: string,
  version: string,
  getEngine: () => DesktopEngine | undefined,
): MainActivityService {
  const windowSeconds = e2eOverride('SOTTO_E2E_MAIN_LOOP_WINDOW_SECONDS', 600)
  const durationMs = e2eOverride('SOTTO_E2E_ACTIVITY_RECORDING_MS', 600_000)
  const { directory, appRoots, devOrigins } = recordingPlaces(userDataPath)
  return new MainActivityService({
    directory,
    clock: { now: () => performance.now(), setInterval: (callback, ms) => setInterval(callback, ms), clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>) },
    ...(windowSeconds ? { windowSeconds } : {}), ...(durationMs ? { durationMs } : {}),
    mainProfiler: mainProcessProfiler,
    engineProfiler: () => getEngine()?.engineProfiler?.() ?? null,
    engineLoopReading: () => getEngine()?.engineLoopReading?.() ?? Promise.resolve(null),
    appRoots,
    ...(devOrigins.length ? { devOrigins } : {}),
    sottoVersion: version, platform: process.platform,
    revealFile: path => shell.showItemInFolder(path),
    log: logOperational,
  })
}

/** A development e2e run's override of a wait; a packaged build reads none. */
function e2eOverride(name: string, max: number): number | undefined {
  const value = e2eConfiguration !== null && !app.isPackaged ? Number(process.env[name]) : Number.NaN
  return Number.isInteger(value) && value > 0 && value <= max ? value : undefined
}

/** Where recordings go, and the app's folders and development server whose scripts a recording keeps by place. */
function recordingPlaces(userDataPath: string): { directory: string; appRoots: string[]; devOrigins: string[] } {
  const devOrigin = app.isPackaged ? undefined : parseOrigin(process.env.ELECTRON_RENDERER_URL)
  return { directory: join(userDataPath, 'performance-recordings'), appRoots: [app.getAppPath(), ...(app.isPackaged ? [] : [process.cwd()])],
    devOrigins: devOrigin ? [devOrigin] : [] }
}

/** Hang watch settings shared by main and the out-of-process desktop engine (#1581, #2733). */
function hangWatchdogPlaces(userDataPath: string): { directory: string; appRoots: string[]; devOrigins: string[]; hangMs?: number; quitForceMs?: number } {
  const hangMs = e2eOverride('SOTTO_E2E_MAIN_HANG_MS', 60_000), quitForceMs = e2eOverride('SOTTO_E2E_QUIT_FORCE_MS', 120_000)
  return { ...recordingPlaces(userDataPath), ...(hangMs ? { hangMs } : {}), ...(quitForceMs ? { quitForceMs } : {}) }
}

/**
 * The watch on main from its own thread, and Quit's backstop (#1581): part of main-freeze, as the minute it extends is.
 * Development e2e runs may shorten its waits.
 */
function startHangWatchdog(userDataPath: string, version: string): HangWatchdog | undefined {
  return HangWatchdog.start({ ...hangWatchdogPlaces(userDataPath), kind: 'main', sottoVersion: version, platform: process.platform }, logOperational)
}

function parseOrigin(url: string | undefined): string | undefined {
  try { return url ? new URL(url).origin : undefined } catch { return undefined }
}

async function createRuntime(): Promise<NativeRuntimeController> {
  blockSpellcheckDictionaryDownloads(session.defaultSession)
  const resourceRoot = app.isPackaged ? process.resourcesPath : join(__dirname, '../../resources')
  const userDataPath = app.getPath('userData')
  const dictationTiming = process.env.SOTTO_DICTATION_TIMING === '1' || process.argv.includes('--dictation-timing')
    ? createDictationTiming(userDataPath) : undefined
  // Packaged builds get the brand icon stamped onto the executable by
  // electron-builder; an unpackaged run has to name the repository icon itself.
  const unpackagedIconPath = app.isPackaged
    ? null
    : join(__dirname, platform === 'linux' ? '../../build/icon.png' : '../../build/icon.ico')
  // Packaging can override the version without editing the source manifest, so it is read from the app (ADR-0072).
  const appRunningVersion = runningVersion(app.getVersion(), process.versions.electron, appVersion)
  const owlFeatures = owlFeaturesForRun({ version: appRunningVersion, isPackaged: app.isPackaged,
    overrides: process.env.SOTTO_OWL_FEATURES, watcherOverride: process.env.SOTTO_WATCHER_ENABLED })
  // Existing Watcher options wrap the Owl feature list for branches in flight.
  const watcherEnabled = owlFeatures.watcher
  // Glass (ADR-0150) is an Owl feature: read once here, it decides whether the window may be see-through, whether the
  // window is told of Glass at all, and whether a half saved on Glass dresses the Dock and the widget in Glass or Sotto.
  const glassThemeEnabled = owlFeatures['glass-theme']
  // The widget's living owl (ADR-0178): stable gives the widget no argument, so it shows the still owl.
  const livingOwlEnabled = owlFeatures['living-widget-owl']
  // The popup (ADR-0181): read once here. Made below once settings and shortcuts are; stable makes none.
  const popupEnabled = owlFeatures.popup
  let popup: Popup | null = null
  // The providers an Owl feature holds off this run (ADR-0072): every boundary asks this set, not a provider's own answer.
  const heldProviders = heldProvidersOf(owlFeatures)
  const usageEnabled = owlFeatures.usage
const cleanupModelEnabled = owlFeatures['cleanup-model']
const cloudDictationEnabled = owlFeatures['cloud-dictation']
  const delegationEnabled = owlFeatures['thread-delegation']
  const parentCoordinationEnabled = owlFeatures['parent-thread-coordination']
  // The Council (ADR-0177): stable builds no service, registers no bridge and shows no page. It runs on this computer's threads.
  const councilEnabled = owlFeatures.council
  const workerRolesEnabled = owlFeatures['worker-roles']
  // The interface language (ADR-0123) also waits on its catalogs (#1684): until they are drafted Owl is English, as stable is.
  const interfaceLanguageEnabled = owlFeatures['interface-language'] && INTERFACE_LANGUAGE_SHOWN
  const continueEnabled = owlFeatures['continue-on-provider']
  // Work across machines (ADR-0082): where new workers start, a start's machine or system, and the machines a delegating
  // thread may list (#1032); this computer's live load and work placed but not started, and list_machines showing them
  // (#1311). Stable reads no setting for it, offers none of it, samples nothing and asks no host for its projects' origins.
  const crossMachineEnabled = owlFeatures['cross-machine-work']
  // Sotto's browser for a paired host's own threads (ADR-0198), on this computer's answers for it and the pane it builds on.
  const pairedHostBrowser = owlFeatures['paired-host-browser'] && owlFeatures['quiet-browser']
  // Next prompts (ADR-0132): stable builds none, asks no provider and gives the window no bridge.
  const nextPromptEnabled = owlFeatures['next-prompt']
  // Main watches its own event loop and can record a minute of itself (#1233, ADR-0098): an Owl feature, so stable
  // builds no service, starts no monitor and registers no bridge.
  let desktopEngine: DesktopEngine | undefined
  const mainActivity = owlFeatures['main-freeze'] ? createMainActivity(userDataPath, appRunningVersion, () => desktopEngine) : null
  mainActivity?.start()
  app.on('will-quit', () => mainActivity?.dispose())
  const hangWatchdog = mainActivity ? startHangWatchdog(userDataPath, appRunningVersion) : undefined
  // First of every before-quit listener: from the moment Quit is received, a stuck quit is ended rather than waited on.
  app.prependListener('before-quit', () => hangWatchdog?.quitReceived())
  app.on('will-quit', () => hangWatchdog?.dispose())
  // Notifications when a thread has finished everything or needs the user (ADR-0117): an Owl feature, on a Mac that can
  // show them. Anywhere else main builds nothing, passes no renderer argument and registers no channel.
  const desktopNotificationsEnabled = owlFeatures['desktop-notifications'] && profile.desktopNotifications && Notification.isSupported()
  // With Update all on, the host version the update this computer is downloading brings, which a host may run before
  // Sotto restarts (ADR-0077 decision 6). It stays undefined while Update all is held, when hosts follow the running version alone.
  let waitingAppVersion: string | undefined
  let waitingHostVersion: string | undefined
  let waitingPhase: string | undefined
  let repaintOmarchy: () => void = () => undefined
  const omarchyTheme = new OmarchyThemeMonitor(platform, homedir(),
    () => repaintOmarchy(), logOperational)
  omarchyTheme.load()
  app.on('will-quit', () => omarchyTheme.dispose())
  // Whether Omarchy's shell pill has taken the floating widget's place; Settings reads it to explain the idle widget row.
  let shellPillInUse = false
  const recoveryNotices = new RecoveryNoticeCenter(logOperational)
  const { settings: plainSettings, history } = createStorageRepositories(
    userDataPath,
    recoveryNotices,
    Date.now,
    platformDefaults,
    logOperational,
    { workerRolesEnabled, dynamicThreadsEnabled: owlFeatures['dynamic-threads'], modelRouterEnabled: owlFeatures['model-router'], workerSwarmsEnabled: owlFeatures['worker-swarms'], dictationHoldShortcutsEnabled: owlFeatures['dictation-hold-shortcuts'], interfaceLanguageEnabled, ...(platform === 'linux' ? { omarchyTheme: () => omarchyTheme.get(), shellPillInUse: () => shellPillInUse } : {}) },
  )
  const credentials = new AgentCredentials(userDataPath, safeStorage, notice => recoveryNotices.publish(notice))
  const cloudIphoneLedger = new CloudUsageLedger(userDataPath)
  const settings = new SecureSettings(plainSettings, credentials, () => recoveryNotices.publish({ code: 'OPENROUTER_KEY_UNREADABLE' }))
  // Run independent engine-prerequisite startup I/O in parallel before starting the engine:
  // Dock and Finder launch with the system PATH while provider CLIs live in the user's login PATH.
  const [, , , , localHostId] = await Promise.all([
    installGuiPath(),
    removeRetiredVoiceCache(userDataPath),
    removeLegacyTelemetryFiles(userDataPath),
    credentials.load(),
    loadHostIdentity(userDataPath),
    initializeOmarchySelection(platform, omarchyTheme.get(), plainSettings),
  ])
  let initialPlain = await plainSettings.migrateStartup(localHostId, () => console.warn('retired-voice-settings-save-failed'))
  if (initialPlain.llmApiKey) {
    await migrateDesktopKey(settings, recoveryNotices, logOperational)
    initialPlain = await plainSettings.migrateStartup(localHostId, () => console.warn('retired-voice-settings-save-failed'))
  }
  const startupSettings = settings.redact(initialPlain)
  // Keep main up to date (ADR-0142): this computer's projects only, so only where the local host runs, and never in a
  // design capture, whose fixture folders must look the same on every run.
  const keepMainCurrentEnabled = owlFeatures['keep-main-current'] && startupSettings.localHostEnabled && process.env['SOTTO_DESIGN_CAPTURE'] !== '1'
  // The interface language (ADR-0123), read before the tray, the menu or a window shows a word. An end-to-end run reads
  // English as the computer's language, so every test and design capture reads English on any machine; the setting still
  // applies there, and SOTTO_E2E_SYSTEM_LANGUAGES stands in for the computer's list.
  const systemLanguages = e2eConfiguration === null ? preferredSystemLanguages(app) : (process.env.SOTTO_E2E_SYSTEM_LANGUAGES ?? 'en-US').split(',')
  const languageOverride = app.isPackaged ? undefined : process.env.SOTTO_INTERFACE_LANGUAGE
  const interfaceLanguage = new MainInterfaceLanguage({
    enabled: interfaceLanguageEnabled,
    systemLanguages,
    override: languageOverride,
  })
  // A catalog that cannot be read leaves Sotto in English, which every window can show.
  const applyInterfaceLanguage = (current: AppSettings): Promise<boolean> =>
    interfaceLanguage.apply(current).catch(() => { logOperational('interface-language-load-failed'); return false })
  let agentHistoryEnabled = startupSettings.historyEnabled
  let workingCopySettings = startupSettings
  let e2eOpenAtLogin = false
  const startup = new StartupService(platform === 'linux' ? linuxAutostart({
    isPackaged: app.isPackaged, executable: process.execPath, configHome: process.env.XDG_CONFIG_HOME, log: logOperational,
  }) : e2eConfiguration !== null ? {
    getLoginItemSettings: () => ({ openAtLogin: e2eOpenAtLogin }),
    setLoginItemSettings: ({ openAtLogin }) => { e2eOpenAtLogin = openAtLogin },
  } : app)
  const widgetPlacementStore = new WidgetPlacementRepository(
    join(userDataPath, 'widget-placement.json'),
  )
  let widgetPlacement: StoredWidgetPlacement | null = null
  let linuxDictationShell: LinuxDictationShell | null = null
  let showWidgetWhenIdle = startupSettings.showWidgetWhenIdle
  // Main owns the widget's presentation: every snapshot is stamped with the
  // current theme halves, so a theme change repaints the widget mid-session.
  let widgetPresentation = widgetPresentationFor(startupSettings, glassThemeEnabled)
  let dockSettings = startupSettings
  let paintDock: () => void = () => undefined
  let handleRendererProcessGone: (kind: 'main' | 'widget') => void = () => undefined
  const releaseTrack = getReleaseTrack(appRunningVersion)
  // What this build calls itself in words: the main window's title and the tray's tooltip, "Sotto Owl" on that track.
  const buildName = releaseTrackName(releaseTrack)
  // Windows updates itself on both tracks and a Mac on Owl only, the one signed with Sotto's Developer ID (ADR-0093).
  const inAppUpdates = updatesInApp(profile, releaseTrack)
  const terminalFocus = new WeakSet<Electron.WebContents>()
  const glassMaterial = glassMaterialFor(profile.platform, osRelease())
  // Windows' Transparency effects switch, which Electron does not expose: read before the window is made when Glass
  // paints at start so a window made while it is off starts solid with Glass's own backdrop (ADR-0150), and deferred
  // until after the window shows otherwise so non-Glass startups never block on spawning `reg.exe`.
  const readWindowsTransparency = glassThemeEnabled && glassMaterial === 'acrylic' ? readTransparencyEffects : null
  const seeThroughAtStart = (): boolean => {
    const dark = dockSettings.appearance === 'dark' || (dockSettings.appearance === 'system' && nativeTheme.shouldUseDarkColors)
    return (dark ? dockSettings.darkTheme : dockSettings.lightTheme) === GLASS_THEME_ID && !nativeTheme.prefersReducedTransparency
  }
  let windowsTransparencyReadStarted = false
  const windows = new WindowManager({
    title: buildName,
    ...(glassThemeEnabled ? { glassWindow: {
      material: glassMaterial,
      // The half the saved look paints now, as the renderer resolves it; a system asking for less transparency keeps
      // the window solid, and the renderer paints Glass's own backdrop instead.
      seeThroughAtStart,
      onSeeThroughChanged: seeThrough => windows.sendToMain(GLASS_WINDOW_CHANGED, seeThrough),
    } } : {}),
    createWindow: options => {
      const mainRenderer = options.webPreferences?.additionalArguments?.includes('--sotto-renderer-role=main')
      const widgetRenderer = options.webPreferences?.additionalArguments?.includes('--sotto-renderer-role=widget')
      const featureArguments = [...(dictationTiming && (mainRenderer || widgetRenderer) ? [DICTATION_TIMING_ARGUMENT] : []), ...(interfaceLanguageEnabled ? [interfaceLanguageArgument(interfaceLanguage.current())] : []),
        ...(widgetRenderer && livingOwlEnabled ? [LIVING_OWL_RENDERER_ARGUMENT] : []), ...(mainRenderer ? [...(watcherEnabled ? [WATCHER_RENDERER_ARGUMENT] : []), ...(usageEnabled ? [USAGE_RENDERER_ARGUMENT] : []),
        ...(delegationEnabled ? [DELEGATION_RENDERER_ARGUMENT] : []), ...(parentCoordinationEnabled ? [COORDINATION_RENDERER_ARGUMENT] : []), ...(owlFeatures['antigravity-swarm-board'] ? [ANTIGRAVITY_SWARM_RENDERER_ARGUMENT] : []), ...(owlFeatures.mods ? [MODS_RENDERER_ARGUMENT] : []), ...(owlFeatures['secret-requests'] && startupSettings.localHostEnabled ? [SECRET_REQUESTS_RENDERER_ARGUMENT] : []), ...(continueEnabled ? [CONTINUE_RENDERER_ARGUMENT] : []), ...(councilEnabled && startupSettings.localHostEnabled ? [COUNCIL_RENDERER_ARGUMENT] : []), ...(owlFeatures['scheduled-tasks'] ? [SCHEDULED_TASKS_RENDERER_ARGUMENT] : []),
        // The window hears next prompts from its hosts as well as this computer's own (ADR-0173), so the local host's switch does not hide them.
        ...(nextPromptEnabled ? [NEXT_PROMPT_RENDERER_ARGUMENT] : []),
        // A Dynamic thread overseer's record and Give it to another model… (ADR-0191), only while its Owl feature is on.
        ...(owlFeatures['dynamic-threads'] ? [DYNAMIC_THREADS_RENDERER_ARGUMENT] : []),
        ...(owlFeatures['sotto-connect'] && startupSettings.localHostEnabled ? [CONNECT_RENDERER_ARGUMENT] : []),
        ...(mainActivity ? [MAIN_ACTIVITY_RENDERER_ARGUMENT] : []),
        ...(keepMainCurrentEnabled ? [MAIN_CHECKOUT_RENDERER_ARGUMENT] : []),
        ...(desktopNotificationsEnabled ? [DESKTOP_NOTIFICATIONS_RENDERER_ARGUMENT] : []),
        ...(popupEnabled ? [POPUP_RENDERER_ARGUMENT] : []),
        ...(watcherEnabled && crossMachineEnabled ? [WATCHER_MACHINES_RENDERER_ARGUMENT] : []),
        ...(!heldProviders.has('opencode') && startupSettings.localHostEnabled ? [OPENCODE_RENDERER_ARGUMENT] : []),
        ...(!heldProviders.has('opencode') ? [OPENCODE_HOSTS_RENDERER_ARGUMENT] : []),
        ...(!heldProviders.has('cursor') && startupSettings.localHostEnabled ? [CURSOR_RENDERER_ARGUMENT] : []),
        ...(desktopEngine?.metadata.hasOwnServers ? [OWN_SERVERS_RENDERER_ARGUMENT] : []),
        ...(desktopEngine?.metadata.hasOwnServerCleanup ? [OWN_SERVER_CLEANUP_RENDERER_ARGUMENT] : [])] : [])]
      const window = new BrowserWindow(featureArguments.length
        ? { ...options, webPreferences: { ...options.webPreferences, additionalArguments: [...(options.webPreferences?.additionalArguments ?? []), ...featureArguments] } } : options)
      window.webContents.on('before-input-event', (_event, input) => {
        window.webContents.setIgnoreMenuShortcuts(terminalTakesMenuShortcut(input, terminalFocus.has(window.webContents), platform))
      })
      window.webContents.on('did-start-loading', () => terminalFocus.delete(window.webContents))
      // Right-click in a text field or on selected words opens the edit menu a desktop app has (#1821). The window's own
      // menus cancel the page's event, and Electron then reports nothing here, so they stay as they are.
      window.webContents.on('context-menu', (_event, params) => {
        const template = editContextMenuTemplate(params)
        if (template !== null) Menu.buildFromTemplate(template).popup({ window })
      })
      return new ElectronBrowserWindowAdapter(window)
    },
    display: screen,
    platform: profile.platform,
    chrome: profile,
    preloadPath: join(__dirname, '../preload/index.js'),
    mainHtmlPath: join(__dirname, '../renderer/index.html'),
    widgetHtmlPath: join(__dirname, '../renderer/widget.html'),
    developmentSources: app.isPackaged
      ? undefined
      : parseDevelopmentRendererSources(process.env.ELECTRON_RENDERER_URL),
    brandIconPath: unpackagedIconPath,
    isPackaged: app.isPackaged,
    log: logOperational,
    onRendererProcessGone: (kind) => handleRendererProcessGone(kind),
    getWidgetPlacement: () => widgetPlacement,
    onWidgetMoved: (placement) => {
      widgetPlacement = { kind: 'edge', ...placement }
      void widgetPlacementStore.save(placement)
      linuxDictationShell?.place(placement.edge)
    },
  })
  // The windows main trusts: its own, and the popup's while it has one (ADR-0181), which only its channels admit.
  const trustedRenderers = (): readonly WindowRendererIdentity[] => {
    const own = windows.getTrustedRenderers()
    const shown = popup?.window.trustedRenderers() ?? []
    return shown.length === 0 ? own : [...own, ...shown]
  }
  let windowsTransparencyReadId = 0
  const refreshWindowsTransparency = (): void => {
    if (readWindowsTransparency === null) return
    windowsTransparencyReadStarted = true
    const readId = ++windowsTransparencyReadId
    void readWindowsTransparency().then(on => {
      if (readId === windowsTransparencyReadId) windows.setGlassMaterialAvailable(on)
    })
  }
  let openedThreadFolder: string | null = null
  let openedExternalLink: string | null = null
  // What a journey's presses would have opened or shown in a folder: recorded, since a test opens nothing on its machine.
  const e2eFiles = { opened: [] as string[], shown: [] as string[] }
  // Late-bound shell services referenced by engine reverse-RPC callbacks.
  let copyOutput: (text: string) => Promise<void> = async () => undefined
  let browserService: BrowserService | undefined
  let cloudIphoneService: CloudIphoneService | undefined
  let desktopNotifier: DesktopNotifier | null = null
  const terminalServiceRef: { current?: TerminalService } = {}
  // The full browser catalog (ADR-0220), read once at start like every Owl answer; Antigravity keeps the stable one.
  const browserParity = owlFeatures['browser-parity']
  const browserFiles = browserParity ? new BrowserFiles(join(userDataPath, 'browser-files')) : undefined
  void browserFiles?.sweep()
  // The user's browser profiles (ADR-0221); a removed one's data goes here, before any session can open it.
  const browserProfiles = browserParity ? new BrowserProfiles(join(userDataPath, 'browser-profiles.json')) : undefined
  void browserProfiles?.sweepPartitions(userDataPath)
  // Under test, other browsers are looked for only in the test's own folder, never the tester's (ADR-0221).
  const importRoot = e2eConfiguration !== null && !app.isPackaged ? process.env.SOTTO_E2E_IMPORT_ROOT : undefined
  // Another browser's cookie file is copied into Sotto's own folder to be read; a copy an earlier run left goes now (ADR-0221).
  const importScratch = join(userDataPath, 'browser-import')
  if (browserParity) void sweepImportScratch(importScratch).catch(() => undefined)
  const browserImport = e2eConfiguration !== null ? { sources: () => importRoot ? findImportSources([{ browser: 'Firefox' as const, folder: importRoot }]) : Promise.resolve([]), copy: (folder: string, target: CookieTarget) => importCookies(folder, target, importScratch) } : undefined
  const browserAgentServer = createBrowserAgentServer(() => browserService, () => cloudIphoneService, browserParity)
  const filesBindingsMirror = new FilesBindingsMirror()

  const engineOptions: DesktopEngineOptions = {
    userDataPath,
    appRunningVersion,
    appVersion,
    isPackaged: app.isPackaged,
    platform,
    owlFeatures,
    startupSettings,
    phoneCompression,
    desktopNotificationsEnabled,
    e2eConfiguration,
    ...(app.isPackaged ? { claudeHistoryModulePath: join(process.resourcesPath, 'claude-sdk', 'sdk.mjs') } : {}),
    ...(mainActivity ? { hangWatchdog: hangWatchdogPlaces(userDataPath) } : {}),
    env: process.env,
    interfaceLanguage: { enabled: interfaceLanguageEnabled, systemLanguages, override: languageOverride },
  }
  const engineShellBridge: EngineShellBridge = {
    openExternal: url => shell.openExternal(url),
    openPath: path => shell.openPath(path),
    revealInFolder: path => shell.showItemInFolder(path),
    trashItem: path => shell.trashItem(path),
    clipboardWrite: text => copyOutput(text),
    credentials,
    browserTools: browserAgentServer,
    endHostTerminals: async hostId => { await terminalServiceRef.current?.endHost(hostId) },
    sendToMain: (channel, payload) => windows.sendToMain(channel, payload),
    sendToPopup: (channel, payload) => { popup?.window.send(channel, payload) },
    notify: alert => { void desktopNotifier?.notify(alert) },
    publishRecoveryNotice: notice => recoveryNotices.publish(notice),
    // A thread that closed or went takes the downloads still asking in it with it (ADR-0222).
    onFilesBindingsDelta: delta => { const ended = filesBindingsMirror.apply(delta); if (ended.length) browserService?.threadsEnded(ended) },
    relaunchApp: () => { app.relaunch(); app.quit() },
    downloadsFolder: () => e2eConfiguration !== null ? join(userDataPath, 'downloads') : app.getPath('downloads'),
    log: code => logOperational(code),
    readWritingSettings: () => settings.get(),
    onE2EFileAction: (kind, path) => { if (kind === 'open') e2eFiles.opened.push(path); else e2eFiles.shown.push(path) },
    onE2EExternalLink: url => { openedExternalLink = url },
    onE2EThreadFolder: path => { openedThreadFolder = path },
    onPopupObserved: threadIds => { popup?.feed.observe(threadIds) },
    // Keep Electron's nativeImage thumbnailer and photo redraw across both modes so GIF tiles, EXIF JPEGs,
    // and interlaced Meshy PNGs behave identically whether the engine runs in-process or out-of-process.
    mediaThumbnail: mediaThumbnailMaker(url => nativeImage.createFromDataURL(url)),
    redrawPhoto: async (bytes, kind) => {
      const image = nativeImage.createFromBuffer(bytes)
      if (image.isEmpty()) return null
      const png = kind === 'image/png' ? image.toPNG() : undefined
      return png && png.byteLength <= 20 * 1024 * 1024 ? { bytes: png, kind: 'image/png' } : { bytes: image.toJPEG(92), kind: 'image/jpeg' }
    },
  }
  const quitHandles: HostQuitHandles = {}
  registerHostQuitDrain(app, quitHandles, () => console.error('[Sotto] host-shutdown-failed'), () => logOperational('phone-access-close-failed'), platform, powerMonitor)
  // Behind `out-of-process-engine` (ADR-0210), run the desktop engine in its own child process so coordinator,
  // Watcher, router and store bursts never stall Electron's main UI/input thread. Lazy-load the in-process engine
  // module so Owl launches do not parse and evaluate the engine bundle twice in Electron main. Overlap shell-only
  // startup I/O (dictation history, cloud usage ledger, widget placement, Dock coverage, Omarchy resources,
  // interface language catalog, and Glass transparency when active at start) with engine startup.
  const checkWindowsTransparencyAtStart = readWindowsTransparency !== null && seeThroughAtStart()
  let initialTransparencyReadId = 0
  if (readWindowsTransparency !== null) {
    if (checkWindowsTransparencyAtStart) {
      windowsTransparencyReadStarted = true
      initialTransparencyReadId = ++windowsTransparencyReadId
    } else {
      // Keep the window solid until the deferred Transparency effects check resolves, so selecting Glass early
      // while Transparency effects are disabled never briefly drops Glass's in-app backdrop (ADR-0150).
      windows.setGlassMaterialAvailable(false)
    }
    // Register before starting the initial read so a theme change during engine startup is never missed.
    nativeTheme.on('updated', refreshWindowsTransparency)
  }
  const startEngine = async (): Promise<DesktopEngine> => {
    const started = owlFeatures['out-of-process-engine']
      ? await startOutOfProcessEngine(engineOptions, engineShellBridge)
      : await (await import('./engine/createDesktopEngine')).createDesktopEngine(engineOptions, engineShellBridge)
    desktopEngine = started
    return started
  }
  const enginePromise = startEngine()
  // Register the quit-drain handle synchronously before awaiting Wave 2 so a sibling startup rejection still
  // waits for any in-flight engine startup to settle and close cleanly (ADR-0210).
  quitHandles.localRuntime = {
    close: () => enginePromise.then(started => started.close(), () => undefined),
    prepareForShutdown: () => { desktopEngine?.prepareForShutdown(); return Promise.resolve() },
  }
  const [engine, , , initialWidgetPlacement, dockCoverage, omarchyResources, , transparencyAtStart] = await Promise.all([
    enginePromise,
    history.initialize(),
    cloudIphoneLedger.load(),
    widgetPlacementStore.get(),
    // The Dock icon wears the saved theme's mark, as the main window's mark does, repainted when the theme or the
    // system's scheme changes. Without its coverage file the Dock keeps the bundle's icon, and a failed paint gives
    // the bundle's icon back rather than leaving an earlier theme's.
    platform === 'darwin' && app.dock !== undefined
      ? readFile(join(resourceRoot, 'dock', 'mark-coverage.bin')).then(readDockCoverage, () => null)
      : Promise.resolve(null),
    platform === 'linux'
      ? findOmarchyResources(e2eConfiguration ? userDataPath : process.resourcesPath, join(__dirname, '../..'))
      : Promise.resolve(null),
    applyInterfaceLanguage(startupSettings),
    checkWindowsTransparencyAtStart ? readWindowsTransparency!() : Promise.resolve(true),
  ])
  widgetPlacement = initialWidgetPlacement
  if (platform === 'darwin' && dockCoverage === null) logOperational('dock-icon-unavailable')
  const paintDockFor = dockCoverage === null ? undefined : dockPainter(dockCoverage, {
    setIcon: png => {
      const image = nativeImage.createFromBuffer(png)
      if (image.isEmpty()) throw new Error('Unreadable Dock icon')
      app.dock?.setIcon(image)
    },
    // Electron hands macOS an empty image for null, which restores the bundle's icon; its types leave null out.
    restoreBundleIcon: () => app.dock?.setIcon(null as unknown as Electron.NativeImage),
    log: logOperational,
  })
  paintDock = () => paintDockFor?.({ ...dockSettings, glass: glassThemeEnabled }, nativeTheme.shouldUseDarkColors)
  paintDock()
  if (dockCoverage !== null) nativeTheme.on('updated', paintDock)
  if (checkWindowsTransparencyAtStart && initialTransparencyReadId === windowsTransparencyReadId) {
    windows.setGlassMaterialAvailable(transparencyAtStart)
  }

  // The window's panes show their threads only while it has the focus (ADR-0046), and T3's background Git reads
  // check whether the window is showing and focused (or was within the last 45 seconds).
  let windowBlurredAt = 0
  const showing = (window: BrowserWindow): boolean => window.getTitle() === buildName && window.isVisible() && !window.isMinimized()
  const syncWindowFocus = (): void => {
    const focusedWindow = BrowserWindow.getFocusedWindow()
    const focused = focusedWindow !== null && focusedWindow.webContents === windows.getMainWebContents()
    engine.setWindowFocus({ focused, showing: BrowserWindow.getAllWindows().some(showing), blurredAt: windowBlurredAt })
  }
  app.on('browser-window-focus', () => { windowBlurredAt = 0; syncWindowFocus() })
  app.on('browser-window-blur', () => { windowBlurredAt = Date.now(); syncWindowFocus() })
  app.on('browser-window-created', (_event, window) => {
    window.on('show', syncWindowFocus)
    window.on('hide', syncWindowFocus)
    window.on('minimize', syncWindowFocus)
    window.on('restore', syncWindowFocus)
  })
  syncWindowFocus()

  // An interactive visual runs in a sealed page (ADR-0060): main serves it from the engine, once per address.
  const disposeVisualSandbox = installVisualSandbox({
    ipc: ipcMain,
    contentsCreated: listener => {
      const created = (event: ElectronEvent, contents: WebContents): void => listener(event, contents as unknown as VisualContentsLike)
      app.on('web-contents-created', created)
      return () => { app.removeListener('web-contents-created', created) }
    },
    session: () => session.fromPartition(VISUAL_PARTITION),
    startProxy: startDeadProxy,
  }, {
    read: (threadId, visualId) => engine.readVisual(threadId, visualId),
    localHostId: () => engine.metadata.localHostId,
    mainWebContents: () => windows.getMainWebContents(), senders: () => windows.getTrustedRenderers(),
    preloadDirectory: join(__dirname, '../preload'), fontCss: FIGTREE_FONT_FACES,
  })
  app.on('will-quit', disposeVisualSandbox)

  const sshStandInScript = e2eConfiguration !== null && !app.isPackaged ? process.env['SOTTO_E2E_SSH_SCRIPT'] : undefined
  const sshStandInExecutable = process.env['SOTTO_E2E_SSH_EXECUTABLE']
  if (sshStandInScript && (!isAbsolute(sshStandInScript) || !sshStandInExecutable || !isAbsolute(sshStandInExecutable))) throw new Error('The ssh test stand-in requires absolute paths.')
  // Shell-local FilesService backed by the engine's cached FilesBindingsMirror (ADR-0210), so BrowserService,
  // CloudIphoneService and TerminalService resolve thread folders locally without blocking round-trips.
  const shellFiles = new FilesService({
    resolveBinding: threadId => filesBindingsMirror.resolveBinding(threadId),
    copyPath: path => copyOutput(path),
    reveal: path => { if (e2eConfiguration !== null) e2eFiles.shown.push(path); else shell.showItemInFolder(path) },
    open: async path => {
      if (e2eConfiguration !== null) { e2eFiles.opened.push(path); return }
      const error = await shell.openPath(path); if (error) throw new Error('No app opened this file.')
    },
  })
  const runningTerminals = new Map<string, string>()
  // A pane drawer starts in the project folder, even for a thread with its own worktree.
  const terminalService = terminalServiceRef.current = new TerminalService({
    files: shellFiles,
    directory: userDataPath,
    // A thread on a paired host opens its terminal over the user's own SSH (ADR-0183; Owl only).
    hosted: owlFeatures['paired-host-terminal'] ? hostedTerminals({
      folders: threadId => filesBindingsMirror.hostedThreadFolders(threadId),
      host: hostId => filesBindingsMirror.terminalHost(hostId),
      ssh: sshStandInScript && sshStandInExecutable ? { file: sshStandInExecutable, args: [sshStandInScript] } : { file: sshExecutable(process.platform, process.env) },
    }) : undefined,
    projectFolder: projectId => filesBindingsMirror.projectFolder(projectId),
    acquireStart: async workspace => {
      const leaseId = await engine.acquireTerminalStart(workspace.workingDirectory)
      return () => { engine.releaseTerminalStart(leaseId) }
    },
    runCommandEnabled: owlFeatures['run-command'],
    emit: event => {
      windows.sendToMain(TERMINAL_EVENT, event)
      if (event.type === 'session') {
        if (event.session.status === 'running') runningTerminals.set(event.session.id, event.session.workspace.threadId)
        else runningTerminals.delete(event.session.id)
        engine.setRunningTerminals([...new Set(runningTerminals.values())])
      }
    },
  })
  mainActivity?.subscribe(state => { windows.sendToMain(MAIN_ACTIVITY_CHANGED, state) })
  // The watch on the main window (#1581): whether it stopped answering while main kept going.
  const windowHangMs = e2eOverride('SOTTO_E2E_WINDOW_HANG_MS', 60_000)
  const hangDirectory = recordingPlaces(userDataPath).directory
  const windowHangs = mainActivity ? new WindowHangWatch({
    target: () => {
      const contents = windows.getMainWebContents()
      const window = contents ? BrowserWindow.fromWebContents(contents as WebContents) : null
      return window && !window.isDestroyed() && window.isVisible() && !window.isMinimized() ? window.webContents : null
    },
    now: () => performance.now(),
    setInterval: (callback, ms) => setInterval(callback, ms), clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
    processes: () => app.getAppMetrics().map(metric => ({ type: metric.type, cpuPercent: Math.round(metric.cpu.percentCPUUsage * 10) / 10,
      workingSetKb: metric.memory.workingSetSize, privateKb: metric.memory.privateBytes ?? null })),
    mainLoop: () => { const { blockedShare, longestFreezeMs, freezesOver100ms, bars } = mainActivity.state().reading; return { blockedShare, longestFreezeMs, freezesOver100ms, bars } },
    save: record => saveHangRecording(hangDirectory, record),
    update: (name, record) => updateHangRecording(hangDirectory, name, record),
    log: logOperational, sottoVersion: appRunningVersion, platform: process.platform,
    ...(windowHangMs ? { hangMs: windowHangMs } : {}),
  }) : null
  windowHangs?.start()
  app.on('will-quit', () => windowHangs?.stop())
  const showTurnRecords = (): void => {
    void (async () => {
      const info = await engine.turnRecordsInfo()
      shell.showItemInFolder(info.path)
      console.log(`[Sotto] ${info.recentCount} recent turn records`)
    })().catch(() => console.error('[Sotto] turn-records-unavailable'))
  }
  // The window runs the check itself, so the macOS app menu and the tray share
  // the footer control's spinner, toasts, and offer rather than growing a
  // second path.
  const requestUpdateCheck = (): void => {
    void windows.showMain()
      .then(() => { windows.sendToMain(UPDATE_CHECK_REQUESTED, null) })
      .catch(() => logOperational('native-main-show-failed'))
  }
  // Built again whenever the interface language changes, so the menu's own words follow it.
  const installApplicationMenu = (): void => {
    const applicationMenuTemplate = buildApplicationMenuTemplate({
      platform,
      appName: APP_NAME,
      includeDeveloperTools: !app.isPackaged,
      // Settings… (Cmd+, on a Mac, Ctrl+, elsewhere) brings the main window forward on Settings.
      onShowSettings: () => {
        void windows.showMain()
          .then(() => { windows.sendToMain(SETTINGS_OPEN_REQUESTED, null) })
          .catch(() => logOperational('native-main-show-failed'))
      },
      // Stable on a Mac cannot update itself, so its app menu leaves the command out; Owl's carries it.
      ...(inAppUpdates ? { onCheckForUpdates: requestUpdateCheck } : {}),
      onShowTurnRecords: showTurnRecords,
      // Turn off every mod answers from the menu's key even when a mod's look hides the window's own controls.
      ...(owlFeatures.mods ? { onTurnOffMods: () => { windows.sendToMain(MODS_ALL_OFF, null) },
        // A dictation shortcut on the same keys keeps them: its global shortcut takes them first anyway.
        modsOffKeysTaken: modsOffKeysTaken([startupSettings.hotkey, ...startupSettings.pressShortcuts, ...startupSettings.holdShortcuts], platform) } : {}),
    })
    // Every platform installs Sotto's own menu, so Electron's default one, with its reload and developer-tool keys,
    // never reaches a shipped build (#1825). The window on Windows and Linux never shows it; it is there for its keys.
    Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenuTemplate))
  }
  installApplicationMenu()
  const e2eState = e2eConfiguration === null ? null : createE2ENativeState()
  const linuxClipboard = e2eState === null && platform === 'linux'
    ? createWaylandClipboard(clipboard, () => recoveryNotices.publish({ code: 'DESKTOP_CLIPBOARD_UNAVAILABLE' }))
    : null
  const pasteCommands = createPasteCommands(platform)
  // Assigned only by the existing shortcut lifecycle; paste never starts a listener.
  let pasteKeyListener: KeyListener | null = null
  const warmPaste = e2eConfiguration === null && pasteCommands.helper !== null
    ? createWarmPasteAdapter({
        spawnHelper: (invocation) =>
          spawn(invocation.executable, [...invocation.args], {
            shell: false,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'ignore'],
          }),
        fallback: createSpawnProcessAdapter((executable, args, options) =>
          spawn(executable, args, options),
        ),
      })
    : null
  // Pay the helper's one-time Add-Type compile at startup instead of on the
  // first dictation.
  warmPaste?.start()
  app.on('will-quit', () => warmPaste?.dispose())
  const basePaste: PasteProcessAdapter = e2eConfiguration === null
    ? warmPaste
      ?? (platform === 'darwin'
        // osascript's stderr says which permission refused the paste; it is read, never logged.
        ? createKeyListenerPasteAdapter(() => pasteKeyListener, createOsascriptPasteAdapter({
            spawn: (executable, args, options) => spawn(executable, [...args], { ...options, stdio: [...options.stdio] }),
            onDenied: denial => recoveryNotices.publish({
              code: denial === 'automation' ? 'AUTOMATION_PERMISSION_REQUIRED' : 'ACCESSIBILITY_PERMISSION_REQUIRED',
            }),
            log: logOperational,
          }))
        : platform === 'linux'
          ? createHyprlandPasteAdapter(undefined, undefined, undefined, () => linuxClipboard!.copyToPrimary())
          : createSpawnProcessAdapter((executable, args, options) => spawn(executable, args, options)))
    : createE2EPasteProcess(e2eState!, e2eConfiguration.scenario, (text) => {
        const mainWindow = BrowserWindow.getAllWindows().find(
          (candidate) => candidate.getTitle() === buildName,
        )
        mainWindow?.webContents.insertText(text)
      })
  const accessibilityTrust: AccessibilityTrustAdapter =
    e2eConfiguration === null && profile.pasteRequiresAccessibilityTrust
      ? { isTrusted: (prompt) => systemPreferences.isTrustedAccessibilityClient(prompt) }
      : ALWAYS_TRUSTED_ACCESSIBILITY
  const accessibilityGate = createAccessibilityGate(accessibilityTrust)
  const pastePermissionRecovery = createPastePermissionRecovery(recoveryNotices, accessibilityGate, () => new Promise(resolve => {
    // Read System Events' setting, without pasting, prompting for Accessibility or logging its output.
    execFile('/usr/bin/osascript', ['-e', 'tell application "System Events" to get UI elements enabled'], { timeout: 5_000 }, error => resolve(error === null))
  }))
  app.on('browser-window-focus', () => { void pastePermissionRecovery.check() })
  const output = new OutputService({
    clipboard: e2eState === null
      ? linuxClipboard ?? clipboard
      : createE2EClipboard(e2eState, e2eConfiguration?.scenario),
    // After a paste, the widget comes back only while dictation is on (ADR-0107).
    widget: { hideWidget: () => windows.hideWidget(), showWidget: () => dictationActive ? windows.showWidget() : undefined },
    delay: (milliseconds) =>
      new Promise((resolve) => {
        setTimeout(resolve, milliseconds)
      }),
    process: createAccessibilityGatedPasteAdapter({
      gate: accessibilityGate,
      inner: basePaste,
      onUntrusted: () => recoveryNotices.publish({ code: 'ACCESSIBILITY_PERMISSION_REQUIRED' }),
    }),
    buildPasteInvocation: pasteCommands.oneShot,
    keepWidgetVisibleDuringPaste: platform === 'linux',
    onPasted: () => pastePermissionRecovery.pasted(),
    ...(platform === 'linux' ? { preparePasteText: sanitizeLinuxPasteText } : {}),
    // The delivered app (ADR-0100). A test run delivers into Sotto's own window.
    readFocusedApp: e2eConfiguration !== null
      ? async () => 'Sotto'
      : platform === 'win32'
        ? async () => warmPaste?.readForegroundApp() ?? null
        : platform === 'darwin' ? createLsappinfoFocusedApp() : createHyprlandFocusedApp(),
    log: logOperational,
  })
  // Copy image waits for any dictation still being pasted, and only an image Electron can read reaches the clipboard.
  // A test run never touches the real clipboard. Linux goes through wl-copy like text does. Under Wayland a wl-copy
  // that fails is reported, because Electron's own write may not reach other apps there and would claim a copy that
  // never happened; without Wayland, Electron's write is the clipboard.
  const imageClipboard = {
    writePng: (png: Buffer): Promise<void> => output.afterDeliveries(async () => {
      const image = nativeImage.createFromBuffer(png)
      if (image.isEmpty()) throw new Error('Unreadable image')
      if (e2eState !== null) return
      if (linuxClipboard !== null) {
        const written = await linuxClipboard.writePng(png).then(() => true, (error: unknown) => {
          if (process.env.WAYLAND_DISPLAY) throw error
          return false
        })
        if (written) return
      }
      clipboard.writeImage(image)
    }),
  }

  copyOutput = async (text: string): Promise<void> => {
    await output.deliver(text, { autoPaste: false, pasteDelayMs: 0 })
  }

  // Local, text-free diagnostics: one JSON line per event, rotated past 256 KB,
  // never sent anywhere. They carry counts and reasons, never words, audio or keys.
  const diagnosticsAppender = (fileName: string) => {
    const path = join(app.getPath('userData'), fileName)
    return (diagnostic: object): void => {
      void (async () => {
        const info = await stat(path).catch(() => null)
        if (info !== null && info.size > 256 * 1024) {
          await rename(path, `${path}.1`).catch(() => undefined)
        }
        await appendFile(path, `${JSON.stringify(diagnostic)}\n`)
      })().catch(() => undefined)
    }
  }

  // Formatting-pass HTTP calls stay deterministic and offline in E2E runs.
  // Word-count-only diagnostics (no transcript content) distinguish "raw text
  // was already short" from "polish truncated it" when users report loss.
  const transcriptPolish = new TranscriptPolishService({
    getSettings: () => settings.forFormatting(),
    chosenModel: cleanupModelEnabled,
    ...(engine.metadata.hasOwnServerCleanup ? { ownServer: (choice: OwnCleanupChoice) => engine.resolveOwnCleanupServer(choice) } : {}),
    onDiagnostic: diagnosticsAppender('polish-diagnostics.jsonl'),
    ...(e2eConfiguration === null
      ? {}
      : { fetchFn: () => Promise.reject(new Error('E2E_NETWORK_DISABLED')) }),
  })

  // Dictation transcribes on this computer (ADR-0071) with the model the user chose (ADR-0094). Nothing
  // downloads until they choose Sotto's own; on an Apple silicon Mac the Core ML models FluidAudio keeps
  // are on offer too, run through Sotto's helper. E2E runs never download or look: they report the model
  // ready, and the renderer uses its fake transcriber. Each failed segment records why and how long it
  // was in the transcription diagnostics, never what was said.
  const transcriptionDiagnostics = diagnosticsAppender('transcription-diagnostics.jsonl')
  // Sotto's own Parakeet models run in a utility process of their own, built beside main's bundle, so turning dictation
  // off or switching models ends it and gives its memory back (#1787).
  const loadParakeetEngine = createParakeetEngineLoader(join(__dirname, 'parakeetHelper.js'), (modulePath, args, options) => utilityProcess.fork(modulePath, args, options))
  const coreMlHelperPath = app.isPackaged
    ? join(process.resourcesPath, 'coreml-asr', 'sotto-coreml-asr')
    : join(__dirname, '../../native/coreml-asr/.build/sotto-coreml-asr')
  // The settings coordinator is made further down; the choice is saved through it once it exists.
  let saveSpeechModelChoice: (id: string | null) => Promise<void> = () => Promise.reject(new Error('Settings are not ready yet'))
  // Turned off (ADR-0107, Owl), main spends nothing on dictation: no shortcuts, key listener, speech model or widget,
  // and every dictation command is refused. It follows the setting live, both ways.
  let dictationActive = dictationOn(startupSettings, owlFeatures['dictation-off'])
  const speechModelManager = e2eConfiguration === null
    ? new SpeechModelManager({
      // One folder per model under speech-models; Parakeet v3's is where ADR-0071 put it.
      stores: SOTTO_SPEECH_MODELS.map((model) => new SpeechModelStore({
        directory: join(userDataPath, 'speech-models'),
        model,
        loadEngine: loadParakeetEngine,
        onStatus: () => undefined,
      })),
      findFluidAudio: () => coreMlHelperAvailable(coreMlHelperPath)
        ? findFluidAudioModels(fluidAudioModelsRoot(app.getPath('appData')))
        : Promise.resolve([]),
      coreMlLoader: (version) => createCoreMlEngineLoader(coreMlHelperPath, version),
      modelBeforeChoosing: PARAKEET_V3.id,
      readChoice: () => workingCopySettings.speechModel,
      saveChoice: (id) => saveSpeechModelChoice(id),
      onStatus: (status) => { windows.sendToMain(SPEECH_MODEL_STATUS, status) },
    })
    : null
  const speechModel = {
    status: (): SpeechModelStatus => speechModelManager?.status() ?? { state: 'ready' },
    download: (): void => { if (dictationActive) speechModelManager?.download() },
    // E2E runs offer Parakeet v3 as already here and Sotto's other models as downloads, so setup and
    // Settings show real rows; choosing one only saves the choice, since an E2E model is always ready.
    list: (): Promise<SpeechModelOption[]> => speechModelManager?.list() ?? Promise.resolve(
      SOTTO_SPEECH_MODELS.map((model) => sottoSpeechModelOption(model, model.id === PARAKEET_V3.id)),
    ),
    choose: async (id: string): Promise<boolean> => {
      // Off, or while OpenRouter transcribes, choosing would load the model; Settings hides the picker then (ADR-0107, ADR-0160).
      if (!dictationActive || cloudChosen) return false
      if (speechModelManager !== null) return speechModelManager.choose(id)
      if (sottoSpeechModel(id) === undefined) return false
      await saveSpeechModelChoice(id)
      return true
    },
  }
  const localTranscription = new LocalTranscriptionService({
    engine: () => speechModelManager?.currentEngine() ?? null,
    onFailure: transcriptionDiagnostics,
  })
  // Transcribe with OpenRouter (ADR-0160, Owl): an OpenRouter speech model transcribes every segment, with the key AI
  // cleanup uses, and the speech model here is unloaded. The list of models is public and read without the key. E2E runs
  // reach no network: the renderer draws a fixed list and transcribes with its fake. Failures record the model and why in
  // the same diagnostics, never the audio.
  let cloudChosen = cloudTranscriptionOn(startupSettings, cloudDictationEnabled)
  const speechModelsReader = cloudDictationEnabled
    ? new OpenRouterSpeechModels({ log: logOperational, ...(e2eConfiguration === null ? {} : { fetchFn: () => Promise.reject(new Error('E2E_NETWORK_DISABLED')) }) })
    : null
  const cloudTranscription = speechModelsReader === null ? null : new CloudTranscriptionService({
    getSettings: () => settings.forFormatting(),
    models: {
      defaultModel: async () => {
        const list = await speechModelsReader.list()
        return list.ok ? defaultCloudSpeechModel(list.models) : null
      },
      zeroRetention: async (id) => {
        await speechModelsReader.list()
        return speechModelsReader.zeroRetention(id)
      },
    },
    onFailure: transcriptionDiagnostics,
    onRecovered: transcriptionDiagnostics,
    ...(e2eConfiguration === null ? {} : { fetchFn: () => Promise.reject(new Error('E2E_NETWORK_DISABLED')) }),
  })
  // Every segment the speech model here is transcribing is counted, so OpenRouter taking over lets the model go only once
  // none is left, even mid-dictation. Transcribe on this computer, for a kept recording OpenRouter turned away, loads the
  // chosen model only if it is already here (a press must never start a 670 MB download), once for all its segments,
  // since a second load would cancel the first; the model goes again when they are done.
  let localInFlight = 0
  let localLoading: Promise<void> | null = null
  const releaseLocalIfIdle = (): void => {
    if (cloudChosen && dictationActive && localInFlight === 0) void speechModelManager?.unload()
  }
  // The one way the model here is loaded while OpenRouter has, or had, it put away: a load already under way is shared
  // and a ready model is kept, since a second start cancels the first and a restart would orphan the running helper.
  const loadLocal = (): Promise<void> => {
    if (speechModelManager === null || speechModelManager.currentEngine() !== null) return Promise.resolve()
    localLoading ??= speechModelManager.start().finally(() => { localLoading = null })
    return localLoading
  }
  const transcribeHere = async (request: TranscriptionRequest, load: boolean): Promise<TranscriptionResult> => {
    localInFlight += 1
    try {
      if (load) await loadLocal()
      return await localTranscription.transcribe(request)
    } finally {
      localInFlight -= 1
      releaseLocalIfIdle()
    }
  }
  const transcription = {
    transcribe: async (request: TranscriptionRequest): Promise<TranscriptionResult> => {
      if (!cloudChosen || cloudTranscription === null) return transcribeHere(request, false)
      if (request.route !== 'local') return cloudTranscription.transcribe(request)
      if (!speechModelHere(await speechModel.list(), workingCopySettings.speechModel)) return { ok: false, reason: 'model-not-ready' }
      return transcribeHere(request, true)
    },
    cancel: (requestId: string): void => {
      localTranscription.cancel(requestId)
      cloudTranscription?.cancel(requestId)
    },
    dispose: (): void => {
      localTranscription.dispose()
      cloudTranscription?.dispose()
    },
  }

  // GitHub Releases is a real feed only for the packaged Windows app and the
  // packaged Mac Owl: stable's macOS disk image ships no update metadata, and a
  // development or E2E run must never reach the network. Everywhere else the
  // service resolves to the 'unsupported' phase without constructing
  // electron-updater at all.
  const updatesSupported = app.isPackaged && e2eConfiguration === null && inAppUpdates
  // A development end-to-end run can be offered an update of its own, which downloads nothing and never installs.
  const updateStandIn = e2eConfiguration !== null && !app.isPackaged ? process.env['SOTTO_E2E_APP_UPDATE'] : undefined
  // What a Mac's installer does before it quits, for that stand-in: announce the restart, ask every window to close, and
  // announce it again once the last one has.
  const closeWindowsLikeInstaller = (): Promise<void> => new Promise(resolve => {
    const announce = (): boolean => nativeAutoUpdater.emit('before-quit-for-update')
    announce()
    const open = BrowserWindow.getAllWindows()
    let remaining = open.length
    const closed = (): void => {
      remaining -= 1
      if (remaining <= 0) { announce(); resolve() }
    }
    if (remaining === 0) closed()
    for (const window of open) {
      window.once('closed', closed)
      window.close()
    }
  })
  // A new version of Sotto has every machine check its clients afresh, so the card lists their updates beside it rather
  // than after the restart (ADR-0077). Nothing waits for the answers, and on stable the client update card and each
  // host's tiles read the same readings sooner.
  const newSottoVersion = newVersionListener(() => {
    engine.checkClientsAfresh()
  })
  const updates = new UpdateService({
    currentVersion: appRunningVersion, owlFeatures, watcherEnabled,
    getSettings: () => settings.get(),
    // With Update all on, the restart waits for a host update under way, which it would otherwise cut off (ADR-0077).
    ...(owlFeatures['update-all'] ? { restartHold: () => engine.restartHold() } : {}),
    // A refused install ends the restart Electron announced (`before-quit-for-update`, below): the window comes back with
    // the reason on its update card.
    restartRefused: () => {
      windows.cancelQuit()
      // Sotto goes on: the Quit stamp the restart left is taken back, so a later stop of main is not taken for a stuck quit.
      hangWatchdog?.quitCancelled()
      void windows.showMain().catch(() => logOperational('native-main-show-failed'))
    },
    ...(updatesSupported ? { createUpdater: createElectronUpdaterAdapter } : updateStandIn ? { createUpdater: () => e2eUpdater(updateStandIn, undefined, closeWindowsLikeInstaller) } : {}),
    onStatusChanged: (status) => {
      windows.sendToMain(UPDATE_STATUS, status)
      // Update all aims each host at the version this computer is downloading, once its archive is published (ADR-0077).
      // Only a change of phase passes on, never a download's progress, so a page that did not answer is not asked again
      // on every tick.
      if (owlFeatures['update-all'] && status.phase.phase !== waitingPhase) {
        waitingPhase = status.phase.phase
        waitingAppVersion = waitingVersion(status.phase, waitingAppVersion)
        waitingHostVersion = waitingAppVersion === undefined ? undefined : updateHostReleaseVersion(waitingAppVersion, usageEnabled || releasesHeldProvider(heldProviders))
        engine.onAppUpdatePhaseChanged(waitingHostVersion)
      }
      newSottoVersion(status.phase)
    },
  })
  // Electron announces a restart for an update before it closes a window. On a Mac it then closes every window itself and
  // installs once they are all gone, so the main window, which hides to the tray when closed, has to let go or the update
  // never comes. electron-updater announces it on this same autoUpdater on Windows too (BaseUpdater.quitAndInstall), just
  // before it calls app.quit(). A Mac announces it a second time once the last window has closed, and again whenever the
  // last window next closes after a refusal; only a restart that is under way begins a quit, or a refused one would leave
  // Sotto unable to show a window.
  nativeAutoUpdater.on('before-quit-for-update', () => { if (updates.restarting()) windows.beginQuit() })

  const messageDelivery = new NativeMessageDelivery(windows, () => dictationActive)
  let currentTrayState: TrayState = { dictating: false, autoPaste: true }
  let dictationTimingStartPending = false
  const dispatchDictation = (command: DictationCommand, receivedAt?: number): void => {
    if (!dictationActive) return
    if (dictationTiming) {
      // A second press can arrive before the renderer publishes REQUESTED.
      const status = dictationTimingStartPending ? 'requesting-permission' : widgetState.status
      if ((command.type === 'start' || command.type === 'toggle') && !['listening', 'requesting-permission', 'processing'].includes(status)) {
        dictationTimingStartPending = true
        dictationTiming.begin(receivedAt)
      } else if (command.type === 'stop' || (command.type === 'toggle' && ['listening', 'requesting-permission'].includes(status))) {
        dictationTiming.mark({ event: 'stop-pressed', atMs: receivedAt ?? dictationTimingNow() })
      }
    }
    markDictationTiming('dictation-command-sent')
    void messageDelivery.sendToMain(DICTATION_COMMAND, command).then((delivered) => {
      if (!delivered) {
        logOperational('native-main-send-failed')
      }
    })
  }
  const showWidget = (): void => {
    if (!dictationActive) return
    void windows.showWidget().catch(() => logOperational('native-widget-show-failed'))
  }
  const toggleDictation = (receivedAt?: number): void => {
    dispatchDictation({ type: 'toggle' }, receivedAt)
    showWidget()
  }

  const e2eShortcuts = e2eConfiguration === null
    ? null
    : createE2EGlobalShortcuts(e2eConfiguration.scenario)
  // Off, the gate holds every dictation shortcut back from the OS and stops the key listener's helper.
  const dictationGate = createDictationGate(e2eShortcuts ?? globalShortcut, dictationActive)
  const hotkeys = new HotkeyManager(
    dictationGate.shortcuts,
    () => {
      const receivedAt = dictationTiming ? dictationTimingNow() : undefined
      // A hold in progress no longer owns the session the primary shortcut toggled.
      dictationShortcuts?.pressToggled()
      toggleDictation(receivedAt)
    },
    () => {
    hotkeys.cancelListening()
    dispatchDictation({ type: 'cancel' })
    },
    platform,
    logOperational,
  )
  // The widget's latest status: a hold shortcut starts dictation only when no session is under way.
  let widgetState: { status: WidgetSnapshot['status']; kept: boolean } = { status: 'idle', kept: false }
  // Sotto's own page must hold the keyboard: a site in the in-app browser or the cloud iPhone sits in the same
  // window, and record mode must never hear what is typed there.
  const mainWindowInFront = (): boolean => {
    const focused = BrowserWindow.getFocusedWindow()
    return focused !== null && focused.webContents === windows.getMainWebContents() && focused.isVisible()
  }
  const mainWindowFocused = (): boolean => mainWindowInFront() && BrowserWindow.getFocusedWindow()?.webContents.isFocused() === true
  // Extra and hold shortcuts are an Owl feature, and Linux binds shortcuts in the compositor.
  const dictationShortcuts = platform !== 'linux' && owlFeatures['dictation-hold-shortcuts']
    ? createDictationShortcutRouter({
        shortcuts: dictationGate.shortcuts,
        createListener: handlers => {
          const listener = dictationGate.listener(createKeyListener({
            platform,
            // The Windows helper can take long to start cold.
            readyTimeoutMs: platform === 'win32' ? 30_000 : 5_000,
            // An E2E run never spawns the helper, so it never asks for Input Monitoring.
            spawnHelper: e2eConfiguration === null
              ? () => spawnKeyListenerHelper(platform, { resourcesPath: process.resourcesPath, appPath: app.getAppPath(), packaged: app.isPackaged, log: event => logOperational(event as DictationShortcutEvent) })
              : () => null,
            log: event => logOperational(event as DictationShortcutEvent),
            ...handlers,
          }))
          pasteKeyListener = listener
          return listener
        },
        canStart: () => holdCanStart(widgetState),
        isFocused: mainWindowFocused,
        dispatch: dispatchDictation,
        showWidget,
        pushHeld: tokens => { windows.sendToMain(DICTATION_KEYS_HELD, tokens) },
        pushPermission: permission => {
          windows.sendToMain(KEY_LISTENER_PERMISSION_CHANGED, permission)
          syncHotkeyStandby()
        },
        openInputMonitoring: () => e2eConfiguration === null
          ? createSystemSettingsOpener(platform, url => shell.openExternal(url))?.('input-monitoring')
          : undefined,
        log: logOperational,
        platform,
      })
    : null
  // A main shortcut on standby registers again whenever the listener stops, as when Input Monitoring is turned off.
  function syncHotkeyStandby(): void {
    hotkeys.standby(workingCopySettings.hotkeyStandby && dictationShortcuts?.listening() === true)
  }
  if (dictationShortcuts !== null) interruptOnLockAndSleep(powerMonitor, () => dictationShortcuts.interrupt())
  // Linux: while Settings records keys, Sotto's own Hyprland bindings start nothing. Hyprland keeps a bound key from the
  // page, so the recording is told whose it was instead.
  let compositorKeysSuspended = false
  // The latest recording's span, in the epoch nanoseconds bindings stamp their key events with. A binding's command can
  // arrive after the recording ends, since the launcher boots first, so a key pressed during it is still Sotto's.
  let recordingSpan: { from: bigint; to: bigint | null } | null = null
  const epochNanoseconds = (): bigint => BigInt(Date.now()) * 1_000_000n
  // Settings recording stands every dictation shortcut down; stable has only the hotkey to suspend.
  const shortcutLifecycle = createDictationShortcutLifecycle({
    suspend: suspended => {
      hotkeys.suspend(suspended)
      dictationShortcuts?.suspend(suspended)
      if (platform === 'linux' && suspended !== compositorKeysSuspended) {
        recordingSpan = suspended ? { from: epochNanoseconds(), to: null } : recordingSpan && { ...recordingSpan, to: epochNanoseconds() }
      }
      compositorKeysSuspended = platform === 'linux' && suspended
    },
    router: dictationShortcuts,
    isFocused: mainWindowFocused,
    windowFocused: mainWindowInFront,
  })
  // A lock or a sleep also ends a page recording's stand-down, not only the router's own recording.
  interruptOnLockAndSleep(powerMonitor, () => shortcutLifecycle.windowLostFocus())
  // Record mode sees keys typed in other apps, so it ends the moment the main window loses the focus.
  const watchMainWindowFocus = (window: BrowserWindow): void => {
    const lost = (): void => { if (window.webContents === windows.getMainWebContents()) shortcutLifecycle.windowLostFocus() }
    window.on('blur', lost)
    window.on('hide', lost)
    window.on('minimize', lost)
  }
  BrowserWindow.getAllWindows().forEach(watchMainWindowFocus)
  app.on('browser-window-created', (_event, window) => watchMainWindowFocus(window))

  const makeNativeTray = async () => e2eConfiguration === null
    ? await createTrayResource({
        source: profile.trayIcon,
        executablePath: process.execPath,
        unpackagedIconPath,
        getFileIcon: (path, options) => app.getFileIcon(path, options),
        // The build emits this PNG under out/, which existing packaging includes on every platform.
        // macOS keeps its existing resource path and automatic @2x template lookup.
        resolveResourcePath: (relativePath) => platform === 'linux' ? linuxTrayIconPath : join(resourceRoot, relativePath),
        loadImageIcon: (path) => {
          const icon = nativeImage.createFromPath(path)
          // Keep the colour app icon small enough for the tray, with pixels for a 2x bar.
          return platform === 'linux' ? icon.resize({ width: 44, height: 44 }) : icon
        },
        markTemplate: (icon) => { if (platform === 'darwin') icon.setTemplateImage(true) },
        guid: profile.trayGuid,
        createTray: (icon, guid) => guid === null ? new Tray(icon) : new Tray(icon, guid),
        tooltip: buildName,
      })
    : { setContextMenu: () => undefined, destroy: () => undefined }
  // The menu bar owl (ADR-0114): on a Mac in an Owl build the tray's picture is swapped on a schedule. When its frames cannot
  // be read the one-tint template stays and the user loses only the animation.
  const startOwl = (tray: Awaited<ReturnType<typeof makeNativeTray>>, settings: AppSettings): MenuBarOwl | null =>
    menuBarOwlWanted(platform, owlFeatures, e2eConfiguration !== null) && 'setImage' in tray
      ? startMenuBarOwl(tray, settings, electronOwlEnvironment({ nativeImage, systemPreferences, powerMonitor }, resourceRoot, event => { if (event === 'owl-frames-unavailable' || event === 'owl-failed') logOperational(event) }))
      : null
  // A Mac's user may take the icon out of the menu bar (ADR-0114); the Dock icon still opens the window.
  let nativeTray = menuBarIconShown(platform, owlFeatures, startupSettings) ? await makeNativeTray() : null
  let menuBarOwl = nativeTray === null ? null : startOwl(nativeTray, startupSettings)
  try {
  const showMenuBarIcon = async (settings: AppSettings): Promise<void> => {
    if (!menuBarIconShown(platform, owlFeatures, settings)) {
      menuBarOwl?.dispose()
      nativeTray?.destroy()
      menuBarOwl = null
      nativeTray = null
      return
    }
    if (nativeTray !== null) return
    const made = await makeNativeTray().catch(() => { logOperational('menu-bar-icon-show-failed'); return null })
    // A second press while the tray was being made has the last word.
    if (made === null || nativeTray !== null || !menuBarIconShown(platform, owlFeatures, workingCopySettings)) { made?.destroy(); return }
    nativeTray = made
    menuBarOwl = startOwl(made, workingCopySettings)
    trayController.update(currentTrayState)
  }
  const trayAdapter: TrayAdapter = {
    setMenu(items): void {
      nativeTray?.setContextMenu(Menu.buildFromTemplate(items.map(toMenuTemplate)))
    },
    destroy(): void {
      nativeTray?.destroy()
    },
  }
  // Linux's keys are Hyprland bindings the Omarchy setup writes; it is built with the IPC, after this coordinator.
  let omarchySetup: OmarchySetup | null = null
  const settingsCoordinator = new NativeSettingsCoordinator({
    repository: settings,
    hotkeys,
    platform,
    ...(dictationShortcuts === null ? {} : { dictationShortcuts }),
    ...(platform === 'linux' ? { compositorKeys: {
      replace: async set => omarchySetup === null ? { ok: false as const, reason: 'unavailable' as const } : omarchySetup.replaceShortcuts(set),
    } } : {}),
    startup,
    defaults: platformDefaults,
    onAutoPasteChanged(enabled): void {
      currentTrayState = { ...currentTrayState, autoPaste: enabled }
      trayController.update(currentTrayState)
    },
    async onSettingsChanged(settings): Promise<void> {
      const grantDefaultChanged = settings.browserWithoutAsking !== workingCopySettings.browserWithoutAsking
      const previous = workingCopySettings
      workingCopySettings = settings
      syncHotkeyStandby()
      if (menuBarIconShown(platform, owlFeatures, settings) === (nativeTray !== null)) menuBarOwl?.applySettings(settings)
      else await showMenuBarIcon(settings)
      popup?.settingsChanged(settings)
      if (settings.popupEnabled !== previous.popupEnabled) trayController.update(currentTrayState)
      // A new interface language reaches the tray, the menu and both windows at once, with no restart (ADR-0123).
      if (await applyInterfaceLanguage(settings)) {
        trayController.update(currentTrayState)
        installApplicationMenu()
        windows.sendToMain(INTERFACE_LANGUAGE_CHANGED, interfaceLanguage.current())
        windows.sendToWidget(INTERFACE_LANGUAGE_CHANGED, interfaceLanguage.current())
        popup?.window.send(INTERFACE_LANGUAGE_CHANGED, interfaceLanguage.current())
        await engine.onInterfaceLanguageChanged(settings)
      }
      await engine.onSettingsChanged(settings, previous)
      if (grantDefaultChanged) browserService?.settingChanged()
      agentHistoryEnabled = settings.historyEnabled
      const dictationNow = dictationOn(settings, owlFeatures['dictation-off'])
      if (dictationNow !== dictationActive) applyDictation(dictationNow)
      const cloudNow = cloudTranscriptionOn(settings, cloudDictationEnabled)
      if (cloudNow !== cloudChosen) applyCloudTranscription(cloudNow)
      await engine.cleanSettingsHistory(async () => {
        showWidgetWhenIdle = settings.showWidgetWhenIdle
        widgetPresentation = widgetPresentationFor(settings, glassThemeEnabled)
        dockSettings = settings
        paintDock()
        if (!dictationActive) {
          windows.hideWidget()
        } else if (!dictationLifecycle.isIdle()) {
          await dictationLifecycle.repaint()
        } else if (settings.onboardingComplete) {
          // Re-seed the resting sliver so theme/shortcut changes repaint it and
          // the idle-visibility reveal/conceal decision is re-evaluated.
          await publishIdleWidgetState(settings)
        } else if (!settings.showWidgetWhenIdle) {
          windows.hideWidget()
        }
        const delivered = await messageDelivery.sendToMain(SETTINGS_CHANGED, settings)
        if (!delivered) logOperational('native-main-send-failed')
      })
    },
  })
  // Loads the chosen model now that a choice can be saved; an install whose own model is already here keeps it.
  saveSpeechModelChoice = async (id) => { await settingsCoordinator.updateSettings({ speechModel: id }) }
  // Notifications (ADR-0117): the tracker runs in the engine and hands alerts to this notifier. A press brings the window
  // forward and opens the thread's room. An end-to-end run shows a stand-in, never the system's.
  desktopNotifier = desktopNotificationsEnabled ? createDesktopNotifier({
    create: options => e2eConfiguration === null ? new Notification(options) : fakeNotification(options),
    isSupported: () => Notification.isSupported(),
    switches: async () => { const current = await settingsCoordinator.getSettings(); return { needsYou: current.notifyNeedsYou, finished: current.notifyFinished } },
    open: threadId => {
      void windows.showMain()
        .then(() => engine.openNotificationThread(threadId))
        .then(opening => { windows.sendToMain(NOTIFICATION_OPENED, opening) })
        .catch(() => logOperational('native-main-show-failed'))
    },
    log: logOperational,
  }) : null
  if (desktopNotifier !== null) {
    const notifier = desktopNotifier
    app.on('will-quit', () => { notifier.dispose() })
  }
  if (dictationActive && !cloudChosen) void speechModelManager?.start()
  // The popup (ADR-0181): its window, its global shortcut and what it is sent, only while the Owl feature is on.
  if (popupEnabled) {
    popup = createPopup({
      window: {
        create: options => new BrowserWindow(options),
        workArea: () => screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea,
        workAreas: () => screen.getAllDisplays().map(display => display.workArea),
        platform, chrome: profile,
        preloadPath: join(__dirname, '../preload/index.js'),
        htmlPath: join(__dirname, '../renderer/popup.html'),
        developmentUrl: app.isPackaged || process.env.ELECTRON_RENDERER_URL === undefined ? undefined : new URL('/popup.html', process.env.ELECTRON_RENDERER_URL),
        isPackaged: app.isPackaged,
        extraArguments: () => [...(interfaceLanguageEnabled ? [interfaceLanguageArgument(interfaceLanguage.current())] : []), ...(watcherEnabled ? [WATCHER_RENDERER_ARGUMENT] : []), ...(owlFeatures['model-router'] ? [MODEL_ROUTER_RENDERER_ARGUMENT] : [])],
        log: logOperational,
      },
      shortcuts: e2eShortcuts ?? globalShortcut,
      platform,
      settings: settingsCoordinator,
      command: (command, client) => engine.popupCommand(command, client),
      showMain: () => windows.showMain(),
      sendToMain: (channel, payload) => { windows.sendToMain(channel, payload) },
      onVisible: visible => { engine.setPopupShown(visible) },
    }, startupSettings)
    app.on('will-quit', () => popup?.dispose())
  }
  const trayController = new TrayController(trayAdapter, {
    ...(!app.isPackaged ? { showTurnRecords } : {}),
    ...(popup !== null ? { showPopup: () => popup?.show(), popupOn: () => popup?.enabled() ?? false } : {}),
    toggleDictation,
    dictationOn: () => dictationActive,
    setAutoPaste(enabled): void {
      void settingsCoordinator
        .updateSettings({ autoPaste: enabled })
        .catch(() => logOperational('settings-update-failed'))
    },
    show(): void {
      void windows.showMain().catch(() => logOperational('native-main-show-failed'))
    },
    // Only where a check can answer, and only where the tray is the one menu: a Mac's app menu carries it instead.
    ...(updatesSupported && profile.applicationMenu === 'hidden' ? { checkForUpdates: requestUpdateCheck } : {}),
    quit(): void {
      app.quit()
    },
  })
  const tray = {
    update(state: TrayState): void {
      currentTrayState = state
      trayController.update(state)
    },
    dispose(): void {
      menuBarOwl?.dispose()
      trayController.dispose()
    },
  }

  // Hold idle widget delivery until main has loaded and shown so a returning user's
  // initial idle announcement cannot construct the widget ahead of `showMain()` (#995).
  let mainWindowReady = false
  const dictationLifecycle = new NativeDictationLifecycle({
    // Off, nothing reaches the widget, so nothing shows or makes it; turning on re-seeds the resting sliver.
    delivery: { sendToWidget: (channel, payload, reveal) => dictationActive ? messageDelivery.sendToWidget(channel, payload, reveal) : Promise.resolve(true) },
    publishShellState: (state) => linuxDictationShell?.publish(state),
    getTrayState: () => currentTrayState,
    updateTray(state): void {
      currentTrayState = state
      trayController.update(state)
    },
    syncEscape: (state) => {
      widgetState = { status: state.status, kept: 'kept' in state && state.kept === true }
      // Starting from a terminal state publishes RESET/idle before REQUESTED.
      if (state.status !== 'idle') dictationTimingStartPending = false
      return syncEscapeForWidgetSnapshot(hotkeys, state)
    },
    showWidgetWhenIdle: () => showWidgetWhenIdle,
    deferIdleDelivery: () => !mainWindowReady,
    presentation: () => widgetPresentation,
    log: logOperational,
  })
  handleRendererProcessGone = (kind) => {
    dictationLifecycle.rendererProcessGone(kind)
    // A crashed Settings can no longer end its recording, so the shortcuts come back now.
    if (kind === 'main') { shortcutLifecycle.rendererGone(); popup?.suspendShortcut(false) }
  }
  // Set when dictation goes off mid-transcription: the model is let go once that dictation ends.
  let unloadWhenDone = false
  const publishWidgetState = async (state: WidgetSnapshot): Promise<void> => {
    await dictationLifecycle.publish(state)
    // A dictation being transcribed when dictation went off has finished; the model can go now.
    if (unloadWhenDone && state.status !== 'processing') {
      unloadWhenDone = false
      void speechModelManager?.unload()
    }
  }
  const publishIdleWidgetState = async (current: AppSettings): Promise<void> => {
    if (!dictationActive) return
    await dictationLifecycle.publishIdle({
      status: 'idle',
      ...widgetPresentationFor(current, glassThemeEnabled),
      shortcut: startShortcut(current),
      cancellable: false,
    })
  }

  const applyDictation = (on: boolean): void => {
    if (!on) {
      // A recording under way, or one still waiting for the microphone, ends unsaved, since no shortcut could stop
      // it now. A dictation already being transcribed finishes, and a kept one stays kept for when dictation is back on.
      if (widgetState.status === 'listening' || widgetState.status === 'requesting-permission') void messageDelivery.sendToMain(DICTATION_COMMAND, { type: 'cancel' })
      dictationShortcuts?.interrupt()
      hotkeys.cancelListening()
    }
    // The router lets go of its shortcuts and takes them back after the gate opens, so one another app took
    // meanwhile goes through its usual retries instead of counting as registered.
    if (on) dictationShortcuts?.suspend(true)
    dictationActive = on
    if (dictationGate.set(on).length > 0) logOperational('native-hotkey-registration-failed')
    if (on) dictationShortcuts?.suspend(false)
    // A hotkey another app took meanwhile is tried again, as at a start.
    if (on) hotkeys.replace(workingCopySettings.hotkey)
    trayController.update(currentTrayState)
    unloadWhenDone = false
    if (on) {
      if (!cloudChosen) void speechModelManager?.start()
    } else {
      windows.hideWidget()
      if (widgetState.status === 'processing') unloadWhenDone = true
      else void speechModelManager?.unload()
    }
  }

  // OpenRouter takes over transcribing, or gives it back (ADR-0160). On, the speech model here is let go once no segment
  // is being transcribed with it; off, it loads again. With dictation off nothing loads either way. OpenRouter's list is
  // read only when Settings opens it or a dictation needs it, never here.
  const applyCloudTranscription = (on: boolean): void => {
    cloudChosen = on
    if (!dictationActive) return
    if (on) releaseLocalIfIdle()
    else void loadLocal()
  }

  const permissionAdapter = createPermissionAdapter()
  const microphoneAccess =
    e2eConfiguration === null && profile.requiresMediaAccessGate
      ? createMicrophoneAccessGate({
          status: () => systemPreferences.getMediaAccessStatus('microphone'),
          request: () => systemPreferences.askForMediaAccess('microphone'),
        })
      : null
  // Off, nothing in Sotto may open the microphone: every ask answers no without asking the user (ADR-0107).
  const microphoneAccessWhileOn = microphoneAccess === null ? null : {
    ...microphoneAccess,
    ensure: (onWaiting?: (waiting: boolean) => void) => dictationActive ? microphoneAccess.ensure(onWaiting) : Promise.resolve(false),
    isGranted: () => dictationActive && microphoneAccess.isGranted(),
  }
  if (platform === 'linux') {
    linuxDictationShell = new LinuxDictationShell(
      e2eConfiguration?.userDataPath ?? process.env.XDG_RUNTIME_DIR,
      new ShellWidgetMonitor(
        platform, homedir(),
        present => {
          void windows.setWidgetSuppressed(present).catch(() => logOperational('native-widget-show-failed'))
          if (present === shellPillInUse) return
          shellPillInUse = present
          void settingsCoordinator.republish().catch(() => logOperational('shell-pill-refresh-failed'))
        },
      ),
      async (command, at) => {
        if (command.startsWith('place ')) {
          const edge = parseDictationEdge(command.slice(6))
          if (edge === null) return false
          widgetPlacement = { kind: 'edge', edge }
          await widgetPlacementStore.save({ edge })
          linuxDictationShell?.place(edge)
          await windows.setWidgetPlacement({ edge })
          return true
        }
        // Turned off, the user's own compositor keys start nothing.
        if (!dictationActive) return false
        const pressedWhileRecording = at !== undefined && recordingSpan !== null && at >= recordingSpan.from && (recordingSpan.to === null || at <= recordingSpan.to)
        if ((compositorKeysSuspended || pressedWhileRecording) && (command === 'start' || command === 'toggle')) {
          if (compositorKeysSuspended) windows.sendToMain(DICTATION_KEYS_TAKEN, command === 'toggle' ? 'press' : 'hold')
          return true
        }
        return messageDelivery.sendToMain(DICTATION_COMMAND, { type: command === 'discard' ? 'dismiss' : command })
      },
      () => windows.getWidgetPlacement().edge,
      logOperational,
    )
  }
  return new NativeRuntimeController({
    ...(linuxDictationShell === null ? {} : { dictationCommands: linuxDictationShell }),
    windows,
    hotkeys,
    ...(dictationShortcuts === null ? {} : { dictationShortcuts }),
    tray,
    startup,
    settings,
    initialSettings: startupSettings,
    publishIdleWidgetState,
    onMainWindowReady: () => {
      mainWindowReady = true
      if (!windowsTransparencyReadStarted) refreshWindowsTransparency()
    },
    dictationOn: () => dictationActive,
    installPermissions: () =>
      installSessionPermissionPolicy(
        permissionAdapter,
        () =>
          windows
            .getTrustedRenderers()
            .filter((renderer) => renderer.role === 'main'),
        // Omitted where no OS microphone gate exists, which keeps the grant
        // synchronous exactly as it is today.
        microphoneAccessWhileOn === null ? undefined : () => microphoneAccessWhileOn.ensure(),
        microphoneAccessWhileOn === null ? undefined : () => microphoneAccessWhileOn.isGranted(),
      ),
    registerIpc: () => {
      // Relay every engine-owned IPC channel after authenticating the renderer role once at Electron's ipcMain (ADR-0210).
      const engineChannels = engine.channels()
      for (const channel of engineChannels) {
        ipcMain.handle(channel, (event, ...args) => {
          const role = findAuthorizedIpcSenderRole(event, trustedRenderers(), ['main', 'popup'])
          if (role !== 'main' && role !== 'popup') throw new Error('ENGINE_SENDER_REJECTED')
          return engine.invokeIpc(channel, role, args)
        })
      }
      // Native folder picker for Add project stays in the Electron shell because it opens an OS dialog.
      ipcMain.handle(AGENT_CHOOSE_PROJECT_DIRECTORY, async (event, ...args) => {
        if (!isAuthorizedIpcSender(event, windows.getTrustedRenderers(), ['main'])) throw new Error('AGENT_MAIN_WINDOW_REQUIRED')
        if (args.length > 1 || (args.length === 1 && args[0] !== undefined)) throw new Error('AGENT_INVALID_ARGUMENTS')
        return chooseProjectDirectoryInElectron(event)
      })
      const cleanupNotifications = registerNotificationIpc(ipcMain, desktopNotifier, () => windows.getTrustedRenderers())
      const cleanupPopup = popup === null ? () => undefined : registerPopupIpc(ipcMain, popup.ipc, () => trustedRenderers())
      // A recording profiles the main window that asked, through its own debugger (ADR-0098). The window's thread switches
      // are noted beside the recordings (#2733).
      const cleanupMainActivity = registerMainActivityIpc(ipcMain, mainActivity, () => windows.getTrustedRenderers(),
        event => { const sender = BrowserWindow.getAllWindows().find(window => window.webContents === event.sender)?.webContents; return sender ? windowProfiler(sender.debugger) : null },
        threadSwitchTimings(userDataPath))
      // The see-through window (ADR-0150): only while Glass's Owl feature is on, so stable registers nothing.
      const cleanupGlassWindow = registerGlassWindowIpc(ipcMain, glassThemeEnabled ? on => {
        if (on && !windowsTransparencyReadStarted) refreshWindowsTransparency()
        return windows.setMainWindowSeeThrough(on)
      } : null, () => windows.getTrustedRenderers())
      browserService = new BrowserService({ files: shellFiles,
        getWindow: () => BrowserWindow.getAllWindows().find(window => window.webContents === windows.getMainWebContents()) ?? null,
        emit: event => { windows.sendToMain(BROWSER_EVENT, event) },
        destination: async () => (await settingsCoordinator.getSettings()).webLinkDestination,
        openExternal: url => shell.openExternal(url),
        byDefault: () => workingCopySettings.browserWithoutAsking,
        pointAtSomething: owlFeatures['quiet-browser'],
        // A secret request's reference is typed from the engine that holds its value (ADR-0219).
        ...(owlFeatures['secret-requests'] && engine.takeSecret ? { secret: (threadId: string, ref: string) => engine.takeSecret!(threadId, ref) } : {}),
        ...(owlFeatures['secret-requests'] && engine.secretSite ? { secretSite: (threadId: string, ref: string) => engine.secretSite!(threadId, ref) } : {}),
        ...(browserParity ? { parity: true, importScratch } : {}), ...(browserFiles ? { browserFiles } : {}), ...(browserProfiles ? { profiles: browserProfiles } : {}), ...(browserImport ? { browserImport } : {}),
        // A page's download waits in Sotto's own folder until the user says where it goes (ADR-0222). Under test, nothing
        // reaches the tester's Downloads, the Save dialog answers with the test's folder, and Open and Show are recorded.
        ...(browserParity ? { downloads: {
          pendingFolder: join(userDataPath, 'browser-downloads'),
          downloadsFolder: () => e2eConfiguration !== null ? join(userDataPath, 'e2e-downloads') : app.getPath('downloads'),
          chooseSavePath: async (suggested: string) => {
            if (e2eConfiguration !== null) return join(!app.isPackaged && process.env.SOTTO_E2E_SAVE_AS_DIR ? process.env.SOTTO_E2E_SAVE_AS_DIR : join(userDataPath, 'e2e-saved'), basename(suggested))
            const parent = BrowserWindow.getAllWindows().find(window => window.webContents === windows.getMainWebContents())
            const result = parent ? await dialog.showSaveDialog(parent, { defaultPath: suggested }) : await dialog.showSaveDialog({ defaultPath: suggested })
            return result.canceled || !result.filePath ? null : result.filePath
          },
          openPath: async (path: string) => { if (e2eConfiguration !== null) { e2eFiles.opened.push(path); return '' } return shell.openPath(path) },
          showItemInFolder: (path: string) => { if (e2eConfiguration !== null) e2eFiles.shown.push(path); else shell.showItemInFolder(path) },
        } } : {}),
      })
      cloudIphoneService = new CloudIphoneService({
        files: shellFiles, credentials,
        settings: () => ({ monthlyMinutes: workingCopySettings.cloudIphoneMonthlyMinutes, idleMinutes: workingCopySettings.cloudIphoneIdleMinutes }),
        ledger: cloudIphoneLedger,
        threadTitle: threadId => filesBindingsMirror.threadTitle(threadId),
        getWindow: () => BrowserWindow.getAllWindows().find(window => window.webContents === windows.getMainWebContents()) ?? null,
        emit: event => { windows.sendToMain(CLOUD_IPHONE_EVENT, event) },
        provider: key => new RunCloudClient(key),
      })
      const cleanupCloudIphone = registerCloudIphoneIpc(ipcMain, cloudIphoneService, () => windows.getTrustedRenderers())
      // Quit waits for this (ADR-0047: run.cloud is never left billing), the same way it waits for other async shutdown.
      quitHandles.cloudIphone = { close: () => cloudIphoneService?.dispose() ?? Promise.resolve() }
      // Resumes any release or deletion a previous run could not finish, using the key already in the credential store.
      void cloudIphoneService.resumeCleanup()
      const gitChangesCall = (method: GitChangesMethod) => (payload: unknown) => engine.gitChangesCall(method, payload)
      const cleanupTools = registerToolsIpc(ipcMain, {
        terminal: terminalService,
        onTerminalFocus: focused => {
          const main = BrowserWindow.getAllWindows().find(window => window.webContents === windows.getMainWebContents())?.webContents
          if (main) { if (focused) terminalFocus.add(main); else terminalFocus.delete(main) }
        },
        browser: browserService,
        gitChanges: {
          list: gitChangesCall('list'), review: gitChangesCall('review'), copyPath: gitChangesCall('copyPath'),
          reveal: gitChangesCall('reveal'), watch: gitChangesCall('watch'), checkpoints: gitChangesCall('checkpoints'),
          inspectCheckpoint: gitChangesCall('inspectCheckpoint'), revertCheckpoint: gitChangesCall('revertCheckpoint'),
          recoverCheckpoint: gitChangesCall('recoverCheckpoint'), dispose: () => undefined,
        },
        hostedGitChanges: {
          list: request => engine.hostedGitChangesCall('list', request) as never,
          review: request => engine.hostedGitChangesCall('review', request) as never,
          copyPath: request => engine.hostedGitChangesCall('copyPath', request) as never,
        },
        ...pairedHostBrowser ? { hostedBrowser: { request: request => engine.hostedBrowserCall(request),
          openExternally: async ({ url, threadId }) => {
            const hostId = parseHostEntityKey(threadId)?.hostId
            const address = hostId ? await engine.hostedBrowserAddress(hostId) : undefined
            try { await shell.openExternal(address ? addressFromHost(url, address) : url) }
            catch { return { ok: false as const, error: { code: 'unavailable' as const, message: t`The system browser didn't open. Nothing was changed. Try again.` } } }
            return { ok: true as const, value: { destination: 'external' as const } }
          } } } : {},
      }, () => windows.getTrustedRenderers())
      repaintOmarchy = () => { void settingsCoordinator.republish().catch(() => logOperational('omarchy-theme-refresh-failed')) }
      omarchyTheme.start()
      omarchySetup = platform === 'linux' ? new OmarchySetup({
        home: homedir(), data: userDataPath,
        resources: omarchyResources!,
        version: appRunningVersion,
        settings: { get: () => settingsCoordinator.getSettings(), update: patch => settingsCoordinator.updateSettings(patch) },
        // Read from the store, not the coordinator's queue: a shortcut change holds that queue's turn only to save.
        shortcuts: async () => {
          const saved = await settings.get()
          return { press: [saved.hotkey, ...saved.pressShortcuts], hold: saved.holdShortcuts }
        },
        commitShortcuts: set => settingsCoordinator.commitCompositorShortcuts(set),
        holdShortcutsEnabled: owlFeatures['dictation-hold-shortcuts'],
        onChanged: state => windows.sendToMain(OMARCHY_SETUP_CHANGED, state),
      }) : null
      const cleanupOmarchySetup = registerOmarchySetupIpc(ipcMain, platform, omarchySetup, () => windows.getTrustedRenderers(), { follow: listener => {
        const focus = (_event: unknown, window: BrowserWindow): void => { if (window.webContents === windows.getMainWebContents()) listener() }
        app.on('browser-window-focus', focus)
        return () => { app.removeListener('browser-window-focus', focus) }
      }, notify: () => windows.sendToMain(OMARCHY_SETUP_FOCUS, null) })
      // No shell restart at startup. Files changed by hand are never refreshed.
      void omarchySetup?.refreshAtStart().catch(() => undefined)
      // Theme export and Open VSX (ADR-0011). End-to-end runs use an offline Open VSX and a fixed export folder.
      const cleanupThemes = registerThemesIpc(ipcMain, {
        openVsx: new OpenVsxClient(e2eConfiguration === null ? undefined : createOpenVsxFixtureFetch()),
        chooseExportPath: async defaultName => {
          if (e2eConfiguration !== null) return join(userDataPath, defaultName)
          const parent = BrowserWindow.getAllWindows().find(window => window.webContents === windows.getMainWebContents())
          const options = { defaultPath: defaultName, filters: [{ name: t({ message: 'Theme', comment: 'The file type a theme is exported as, in the save dialog' }), extensions: ['json'] }] }
          const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options)
          return result.canceled || !result.filePath ? null : result.filePath
        },
      }, () => windows.getTrustedRenderers())
      // The window plays a video an agent wrote from its thread's computer, a part at a time (ADR-0170, part 4).
      if (owlFeatures['inline-media']) session.defaultSession.protocol.handle(THREAD_MEDIA_SCHEME, request => threadVideoResponse(request, part => engine.threadMediaPart(part)))
      // An E2E run never leaves the app for System Settings.
      const systemSettingsOpener = e2eConfiguration === null ? createSystemSettingsOpener(platform, url => shell.openExternal(url)) : null
      const cleanup = registerIpc(ipcMain, {
        ...(engine.watcherBridge ? { watcher: engine.watcherBridge } : {}),
        ...(interfaceLanguageEnabled ? { interfaceLanguage } : {}),
        settings: {
          get: () => settingsCoordinator.getSettings(),
          update: (patch) => { requireLocalHistoryCleanup(startupSettings.localHostEnabled, agentHistoryEnabled, patch.historyEnabled); return settingsCoordinator.updateSettings(patch) },
          reset: () => settingsCoordinator.resetSettings(),
        },
        history,
        startup: {
          get: () => settingsCoordinator.getStartup(),
          set: (enabled) => settingsCoordinator.setStartup(enabled),
        },
        hotkeys: {
          current: () => settingsCoordinator.getHotkey(),
          // The popup lets go of keys dictation is taking (ADR-0181), so dictation is not told another app holds them.
          replace: (accelerator) => popup ? popup.besideDictation([accelerator], () => settingsCoordinator.replaceHotkey(accelerator)) : settingsCoordinator.replaceHotkey(accelerator),
        },
        dictationShortcuts: {
          replace: change => popup ? popup.besideDictation([...change.press, ...change.hold], () => settingsCoordinator.replaceDictationShortcuts(change))
            : settingsCoordinator.replaceDictationShortcuts(change),
          // Recording keys in Settings stands the popup's shortcut aside too, so its keys are recorded rather than show it.
          suspend: suspended => { popup?.suspendShortcut(suspended); shortcutLifecycle.suspend(suspended) },
          record: async () => {
            popup?.suspendShortcut(true)
            try { return await shortcutLifecycle.record() } finally { popup?.suspendShortcut(false) }
          },
          cancelRecord: () => dictationShortcuts?.cancelRecord(),
          permission: () => dictationShortcuts?.permission() ?? (platform === 'darwin' ? 'not-needed' : 'unsupported'),
          requestPermission: async () => dictationShortcuts === null
            ? (platform === 'darwin' ? 'not-needed' : 'unsupported')
            : dictationShortcuts.requestPermission(),
        },
        app: {
          show: () => windows.showMain(),
          hide: () => windows.hideMain(),
          minimize: () => windows.minimizeMain(),
          // A reload ends the main renderer's dictation session as a crash does,
          // so the widget returns to idle instead of offering an error, or a
          // kept recording, that no controller holds any more.
          reload: () => {
            dictationLifecycle.rendererProcessGone('main')
            // A reloaded Settings can no longer end its recording, so the shortcuts come back now.
            shortcutLifecycle.rendererGone()
            popup?.suspendShortcut(false)
            return windows.reloadMain()
          },
          toggleMaximize: () => windows.toggleMaximizeMain(),
          isMaximized: () => windows.isMainMaximized(),
          quit: () => app.quit(),
        },
        trustedSenders: () => trustedRenderers(),
        openExternalLink: url => shell.openExternal(url),
        openQuestionPage: async input => {
          const opening = await engine.questionPageOpening(input)
          if (!opening) return { ok: false, reason: 'gone' }
          // Opening a page reviews the prototype it belongs to (ADR-0108); this computer's host hears it here, and a remote
          // host from its own page route.
          const opened = (result: QuestionPageOpenResult): QuestionPageOpenResult => { if (result.ok) void engine.questionPageOpened(input); return result }
          // Web links in threads chooses the browser (ADR-0108). Sotto's browser opens a file through the phone access
          // listener; a thread with no folder for that browser opens its page in the system browser, as its links do.
          const destination = questionPageDestination(opening, (await settingsCoordinator.getSettings()).webLinkDestination, (await engine.phoneAccessPagePort()) ?? undefined)
          if (destination.browser === 'sotto' && browserService) {
            const listing = await browserService.list({ threadId: input.threadId })
            if (listing.ok) {
              const shown = await browserService.openLink({ url: destination.url, destination: 'embedded', target: { threadId: input.threadId, workspaceId: listing.value.workspace.workspaceId } })
              if (shown.ok && shown.value.page) return opened({ ok: true, page: shown.value.page })
            }
          }
          // In the system browser a file opens as a file; a loopback page and a remote host's page open at their address.
          if (opening.kind === 'url') { await shell.openExternal(opening.url); return opened({ ok: true }) }
          // The file must still be the HTML file found when the question was asked, after links are followed: openPath runs
          // whatever it is handed, so a page since replaced by a link to a program is not opened.
          const real = await realpath(opening.file).catch(() => undefined)
          if (real === undefined || real !== opening.file || !/\.html?$/iu.test(real) || !await stat(real).then(info => info.isFile(), () => false)) return { ok: false, reason: 'gone' }
          return await shell.openPath(real) === '' ? opened({ ok: true }) : { ok: false, reason: 'unavailable' }
        },
        ...(systemSettingsOpener === null ? {} : { openSystemSettings: systemSettingsOpener }),
        ...(dictationTiming ? { dictationTiming } : {}),
        dictation: {
          request(command): void {
            dispatchDictation(command)
            if (command.type === 'start' || command.type === 'toggle') {
              showWidget()
            }
          },
          publishWidgetState,
        },
        output,
        imageClipboard,
        transcriptPolish: {
          polish: (text, asr) => transcriptPolish.polish(text, asr),
        },
        transcription: {
          transcribe: (request) => transcription.transcribe(request),
          cancel: (requestId) => transcription.cancel(requestId),
        },
        speechModel,
        openRouterKey: {
          // Verify key stays offline in E2E runs, like the cleanup pass.
          check: () => checkOpenRouterKey({
            getSettings: () => settings.forFormatting(),
            ...(e2eConfiguration === null ? {} : { fetchFn: () => Promise.reject(new Error('E2E_NETWORK_DISABLED')) }),
          }),
          ...(cleanupModelEnabled ? {
            models: () => listOpenRouterModels({
              getApiKey: async () => settings.formattingKey(),
              log: logOperational,
              ...(e2eConfiguration === null ? {} : { fetchFn: () => Promise.reject(new Error('E2E_NETWORK_DISABLED')) }),
            }),
          } : {}),
          ...(speechModelsReader === null ? {} : { speechModels: () => speechModelsReader.list(true) }),
        },
        updates: {
          status: () => updates.status(),
          check: () => updates.check('manual'),
          download: () => updates.download(),
          install: () => updates.install(),
        },
        widget: {
          setPresentation: (presentation) => windows.setWidgetPresentation(presentation),
          reportDrag: (payload) => windows.reportWidgetDrag(payload),
        },
        recoveryNotices: {
          list: () => recoveryNotices.list(),
          dismissPastePermission: code => recoveryNotices.clear(code),
        },
        ...(microphoneAccessWhileOn === null ? {} : { microphoneAccess: microphoneAccessWhileOn }),
      })
      const unsubscribeRecoveryNotices = recoveryNotices.subscribe((notice) => {
        void messageDelivery.sendToMain(RECOVERY_NOTICE, notice).then((delivered) => {
          if (!delivered) logOperational('native-main-send-failed')
        })
      })
      // Started here rather than at construction so the first status can reach
      // a renderer that is already able to receive it.
      updates.start()
      const cleanupNativeIpc = (): void => {
        for (const channel of engineChannels) ipcMain.removeHandler(channel)
        ipcMain.removeHandler(AGENT_CHOOSE_PROJECT_DIRECTORY)
        engine.disposeIpc()
        cleanupMainActivity()
        cleanupGlassWindow()
        cleanupNotifications()
        cleanupPopup()
        cleanupTools()
        browserService = undefined
        // The quit drain already awaited this service's own dispose (ADR-0047); this just drops its IPC handlers.
        void cleanupCloudIphone()
        cloudIphoneService = undefined
        void browserAgentServer.close()
        cleanupThemes()
        cleanupOmarchySetup()
        unsubscribeRecoveryNotices()
        // No renderer is left to receive them, so drop what is still being transcribed.
        transcription.dispose()
        speechModelManager?.dispose()
        updates.dispose()
        cleanup()
      }
      if (e2eState === null) return cleanupNativeIpc
      ipcMain.handle(E2E_BROWSER_AGENT_CHANNEL, (event, payload: unknown) => {
        if (!isAuthorizedIpcSender(event, windows.getTrustedRenderers(), ['main'])) throw new Error('E2E_SENDER_REJECTED')
        const request = e2eBrowserAgentSchema.parse(payload)
        return browserAgentServer.call(request.threadId, request.name, request.arguments)
      })
      ipcMain.handle(E2E_SNAPSHOT_CHANNEL, async (event) => {
        if (!isTrustedMainE2ESender(event.sender, windows.getTrustedRenderers())) {
          throw new Error('E2E_SENDER_REJECTED')
        }
        const certifiedDetail = await engine.e2eCertifiedDetailObservation()
        return { ...snapshotE2EState(
          e2eState,
          BrowserWindow.getAllWindows().some((candidate) => candidate.getTitle() === buildName && candidate.isVisible()),
        ), openedThreadFolder, openedExternalLink, openedFiles: [...e2eFiles.opened], shownFiles: [...e2eFiles.shown], ...(certifiedDetail ? { certifiedDetail } : {}) }
      })
      ipcMain.handle(E2E_TRIGGER_SHORTCUT_CHANNEL, (event) => {
        if (!isTrustedMainE2ESender(event.sender, windows.getTrustedRenderers())) {
          throw new Error('E2E_SENDER_REJECTED')
        }
        const accelerator = hotkeys.current()
        if (accelerator === null || e2eShortcuts?.trigger(accelerator) !== true) {
          throw new Error('E2E_SHORTCUT_UNAVAILABLE')
        }
      })
      return () => {
        ipcMain.removeHandler(E2E_BROWSER_AGENT_CHANNEL)
        ipcMain.removeHandler(E2E_SNAPSHOT_CHANNEL)
        ipcMain.removeHandler(E2E_TRIGGER_SHORTCUT_CHANNEL)
        cleanupNativeIpc()
      }
    },
    log: logOperational,
  })
  } catch {
    try {
      menuBarOwl?.dispose()
      nativeTray?.destroy()
    } catch {
      // Startup will report one finite failure even if native tray cleanup also fails.
    }
    throw new NativeTrayCreationError()
  }
}

protocol.registerSchemesAsPrivileged([VISUAL_SCHEME_PRIVILEGES, THREAD_MEDIA_SCHEME_PRIVILEGES])
enableWasmThreadSupport(app.commandLine)
disableDnsPrefetching(app.commandLine)
configurePasswordStore(platform, app.commandLine, process.env.XDG_CURRENT_DESKTOP)
// Background throttling remains per-view.
disableChromiumFeatures(app.commandLine, process.platform)

app.setAppUserModelId(APP_ID)
// Sotto lives in the tray/menu bar, so losing every window must not quit it —
// Electron's unhandled default does exactly that.
app.on('window-all-closed', () => undefined)

void bootstrapSotto({ app, initialize: createRuntime, log: logOperational,
  ...(e2eConfiguration === null ? { prepareUserData: () => migrateLegacyUserData(app.getPath('userData')) } : {}),
}).catch(() => {
  logOperational('bootstrap-terminal-failed')
  app.quit()
})
