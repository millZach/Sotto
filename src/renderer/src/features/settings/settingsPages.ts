import { i18n, type MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'

import { platformCopy } from '../../platformCopy'
import { inEnglish } from '../../state/interfaceLanguage'
import type { SottoPlatform } from '../../../../shared/platform'
import type { ProviderId } from '../../../../shared/agents'

/** A page in the rail. Its name is read in the interface language each time it is shown (ADR-0123). */
function settingsPage<Id extends string>(id: Id, label: MessageDescriptor | string, run: number): { readonly id: Id; readonly label: string; readonly run: number } {
  return { id, run, get label() { return typeof label === 'string' ? label : i18n._(label) } }
}

/**
 * Settings' pages, in the rail's order, and the run each sits in: a divider falls between runs. Zach's pick B from
 * docs/prototypes/settings-structure-prototype.html (October 22, 2026): fewer, longer pages, each a run of titled groups.
 */
export const SETTINGS_PAGES = [
  settingsPage('settings-capture', msg({ message: 'Dictation', comment: 'A Settings page, named in its rail and its heading. Other messages name it as "Settings > Dictation".' }), 0),
  settingsPage('settings-formatting', msg({ message: 'Cleanup', comment: 'A Settings page, named in its rail and its heading: AI cleanup of dictated text. Other messages name it as "Settings > Cleanup".' }), 0),
  settingsPage('settings-agents', msg({ message: 'Threads', comment: 'A Settings page, named in its rail and its heading: settings for threads. Other messages name it as "Settings > Threads".' }), 1),
  settingsPage('settings-keyboard', msg({ message: 'Keyboard', comment: 'A Settings page, named in its rail and its heading: the keyboard shortcuts for working in threads. Other messages name it as "Settings > Keyboard".' }), 1),
  settingsPage('settings-git', msg({ message: 'Git & worktrees', comment: 'A Settings page, named in its rail and its heading. Other messages name it as "Settings > Git & worktrees".' }), 1),
  settingsPage('settings-watcher', 'Watcher', 1),
  // The Council (ADR-0177), an Owl feature: directly below Watcher, shown only while the Owl list turns `council` on.
  settingsPage('settings-council', msg({ message: 'Council', comment: 'A Settings page, named in its rail and its heading: who sits on a Council of models. Other messages name it as "Settings > Council".' }), 1),
  // Scheduled tasks (ADR-0218), an Owl feature: below the Council, shown only while the Owl list turns `scheduled-tasks` on.
  settingsPage('settings-scheduled-tasks', msg({ message: 'Scheduled tasks', comment: 'A Settings page, named in its rail and its heading: prompts and playbooks Sotto starts on a schedule. Other messages name it as "Settings > Scheduled tasks".' }), 1),
  settingsPage('settings-providers', msg({ message: 'Providers', comment: 'A Settings page, named in its rail and its heading. Other messages name it as "Settings > Providers".' }), 2),
  // Plugins (ADR-0205), an Owl feature: directly below Providers, shown only while the Owl list turns `plugins` on.
  settingsPage('settings-plugins', msg({ message: 'Plugins', comment: 'A Settings page, named in its rail and its heading: outside services such as GitHub that threads can use. Other messages name it as "Settings > Plugins".' }), 2),
  // 3D models (ADR-0141), part of the `plugins` Owl feature: directly below Plugins, where the sidebar's cube led until
  // November 16, 2026 (Zach's pick A).
  settingsPage('settings-models', msg({ message: '3D models', comment: 'A Settings page, named in its rail and its heading: every 3D model Meshy made for a thread. Other messages name it as "Settings > 3D models".' }), 2),
  settingsPage('settings-hosts', msg({ message: 'Hosts & phones', comment: 'A Settings page, named in its rail and its heading. Other messages name it as "Settings > Hosts & phones".' }), 2),
  settingsPage('settings-cloud-iphone', msg({ message: 'Cloud iPhone', comment: 'A Settings page, named in its rail and its heading: a simulated iPhone on run.cloud. Other messages name it as "Settings > Cloud iPhone".' }), 2),
  settingsPage('settings-appearance', msg({ message: 'Appearance', comment: 'A Settings page, named in its rail and its heading. Other messages name it as "Settings > Appearance".' }), 3),
  // Mods (ADR-0217), an Owl feature: directly below Appearance, shown only while the Owl list turns `mods` on.
  settingsPage('settings-mods', msg({ message: 'Mods', comment: 'A Settings page, named in its rail and its heading: mods that change how Sotto looks. Other messages name it as "Settings > Mods".' }), 3),
  settingsPage('settings-privacy', msg({ message: 'Application', comment: 'A Settings page, named in its rail and its heading: startup, history, updates and reset. Other messages name it as "Settings > Application".' }), 3),
  settingsPage('settings-performance', msg({ message: 'Performance', comment: 'A Settings page, named in its rail and its heading. Other messages name it as "Settings > Performance".' }), 3),
] as const

export type SettingsPageId = (typeof SETTINGS_PAGES)[number]['id']

/**
 * Groups worth a link of their own, by the id each had while it was a page or the id it has now. Each opens its page
 * and scrolls to the group; the group carries the id, so the old ids still name somewhere real.
 */
export const SETTINGS_GROUPS = {
  'settings-transcription': 'settings-capture',
  'settings-output': 'settings-capture',
  'settings-browser': 'settings-agents',
  'settings-worktrees': 'settings-git',
  'settings-phones': 'settings-hosts',
  'settings-new-workers': 'settings-watcher',
  'settings-history': 'settings-privacy',
  'settings-updates': 'settings-privacy',
} as const satisfies Record<string, SettingsPageId>

export type SettingsGroupId = keyof typeof SETTINGS_GROUPS
/** Anything that can be opened in Settings: a page, or a group on one. */
export type SettingsSectionId = SettingsPageId | SettingsGroupId

export function isSettingsSection(id: string): id is SettingsSectionId {
  return SETTINGS_PAGES.some(page => page.id === id) || Object.hasOwn(SETTINGS_GROUPS, id)
}

/** The page a section is on, and the group to scroll to when it is one. */
export function settingsSectionHome(id: SettingsSectionId): { readonly page: SettingsPageId; readonly group: SettingsGroupId | null } {
  return Object.hasOwn(SETTINGS_GROUPS, id)
    ? { page: SETTINGS_GROUPS[id as SettingsGroupId], group: id as SettingsGroupId }
    : { page: id as SettingsPageId, group: null }
}

/** What has to be on for a setting to show: dictation itself, or an Owl feature that holds it back. `babysitting` is on while restarting stopped threads (ADR-0144), which takes babysitting away, is off. */
export type SettingGate = 'dynamic-threads' | 'model-router' | 'inline-media' | 'popup-shortcut' | 'dictation' | 'dictation-off' | 'watcher' | 'worker-roles' | 'worker-swarms' | 'cross-machine-work' | 'main-freeze' | 'resume-after-restart' | 'next-prompt' | 'muse' | 'menu-bar-owl' | 'night-falls' | 'notifications' | 'creature-toggle' | 'cleanup-model' | 'own-model-servers' | 'plugins' | 'keep-main-current' | 'clear-threads' | 'restart-stopped-threads' | 'babysitting' | 'click-effect' | 'usage' | 'cloud-dictation' | 'council' | 'popup' | 'local-apps' | 'sotto-connect' | 'mods' | 'scheduled-tasks'

/**
 * The attribute that marks a setting's control on its page with the setting's id: Find a setting lands on a control by
 * it, never by the words on the page, so it finds the control whichever language that part of the page is shown in.
 */
export const SETTING_ATTRIBUTE = 'data-setting'

export interface SettingEntry {
  /** The id its control carries in `data-setting`. */
  readonly id: string
  /** The name Find a setting shows and matches, in the interface language. */
  readonly label: string
  /** Its name in English, which Find a setting matches in every language (ADR-0123). */
  readonly english: string
  /** Where it opens. */
  readonly section: SettingsSectionId
  /**
   * More words that should find it, in English in every language. Its description on the page counts too
   * (`describeSetting`), in the language the page shows.
   */
  readonly words?: string
  /**
   * The id of the setting to land on while this one is not on the page, for a control that shows only in some states:
   * Custom instructions shows only while that style is chosen, Shell sandbox only while Muse is selected.
   */
  readonly fallback?: string
  /** On Providers, the provider whose page holds it, which Find shows before bringing it into view. */
  readonly provider?: ProviderId
  readonly gate?: SettingGate
}

/** A name as the index is written: a message, or a name that is the same in every language. */
type SettingName = MessageDescriptor | string

interface SettingSpec {
  readonly id: string
  readonly label: SettingName
  readonly section: SettingsSectionId
  readonly words?: string
  readonly fallback?: string
  readonly provider?: ProviderId
  readonly gate?: SettingGate
}

const shown = (name: SettingName): string => typeof name === 'string' ? name : i18n._(name)

/**
 * Every setting Find a setting can reach, and where each lives, named in the interface language and in English.
 * settingsReachable.test.tsx holds this list to the page: each entry's id marks a control on its page, and each control
 * on a page is reached by an entry.
 */
export function settingsIndex(platform: SottoPlatform): readonly SettingEntry[] {
  const copy = platformCopy(platform)
  const specs: readonly SettingSpec[] = [
    { id: 'dictation-enabled', label: msg`Dictate with Sotto`, section: 'settings-capture', words: 'turn dictation off', gate: 'dictation-off' },
    { id: 'microphone', label: msg`Microphone`, section: 'settings-capture', words: 'input device', gate: 'dictation' },
    { id: 'microphone-test', label: msg`Microphone test`, section: 'settings-capture', words: 'level hear', gate: 'dictation' },
    ...platform === 'linux'
      ? [{ id: 'omarchy-setup', label: msg`Omarchy setup`, section: 'settings-capture', words: 'shortcut keys bar theme', gate: 'dictation' } as const]
      : [{ id: 'dictation-shortcuts', label: msg`Dictation shortcuts`, section: 'settings-capture', words: 'hotkey keyboard hold', gate: 'dictation' } as const],
    { id: 'recording-limit', label: msg`Recording limit`, section: 'settings-capture', words: 'length seconds minutes unlimited no limit', gate: 'dictation' },
    { id: 'sound-cues', label: msg`Sound cues`, section: 'settings-capture', words: 'audio beep', gate: 'dictation' },
    { id: 'typing-speed', label: msg`Typing speed`, section: 'settings-capture', words: 'words per minute time saved', gate: 'dictation' },
    { id: 'widget-when-idle', label: msg`Show floating widget when idle`, section: 'settings-capture', words: 'sliver', gate: 'dictation' },
    { id: 'cloud-transcription', label: msg`Transcribe with OpenRouter`, section: 'settings-transcription', words: 'cloud online openrouter speech model transcription', gate: 'cloud-dictation' },
    { id: 'cloud-speech-model', label: msg`OpenRouter speech model`, section: 'settings-transcription', words: 'cloud transcription accuracy speed word error rate', gate: 'cloud-dictation', fallback: 'cloud-transcription' },
    { id: 'cloud-openrouter-key', label: msg`OpenRouter key for transcription`, section: 'settings-transcription', words: 'api key cloud transcription', gate: 'cloud-dictation', fallback: 'cloud-transcription' },
    { id: 'speech-model', label: msg`Speech model`, section: 'settings-transcription', words: 'transcription parakeet language', gate: 'dictation', fallback: 'cloud-transcription' },
    { id: 'whitespace-formatting', label: msg`Whitespace formatting`, section: 'settings-transcription', words: 'spaces trim', gate: 'dictation' },
    { id: 'clipboard-copy', label: msg`Automatic clipboard copy`, section: 'settings-output', words: 'output', gate: 'dictation' },
    { id: 'auto-paste', label: msg`Automatic paste`, section: 'settings-output', words: 'output', gate: 'dictation' },
    { id: 'paste-delay', label: msg`Paste delay`, section: 'settings-output', words: 'milliseconds', gate: 'dictation' },
    { id: 'success-duration', label: msg`Success message duration`, section: 'settings-output', words: 'milliseconds', gate: 'dictation' },
    { id: 'ai-formatting', label: msg`AI formatting`, section: 'settings-formatting', words: 'cleanup openrouter', gate: 'dictation' },
    { id: 'openrouter-key', label: msg`OpenRouter key`, section: 'settings-formatting', words: 'api key cleanup', gate: 'dictation' },
    { id: 'cleanup-model', label: msg`Cleanup model`, section: 'settings-formatting', words: 'openrouter ai formatting llm', gate: 'cleanup-model' },
    { id: 'cleanup-mode', label: msg`Cleanup mode`, section: 'settings-formatting', words: 'openrouter nitro floor fastest cheapest host', gate: 'cleanup-model' },
    { id: 'personal-dictionary', label: msg`Personal dictionary`, section: 'settings-formatting', words: 'vocabulary words names spelling', gate: 'dictation' },

    { id: 'thread-grouping', label: msg`Group threads in the sidebar`, section: 'settings-agents', words: 'sidebar list status projects folders working now recent' },
    { id: 'thread-defaults', label: msg`New threads start with`, section: 'settings-agents', words: 'model reasoning effort permissions defaults' },
    { id: 'projects-directory', label: msg`Default projects directory`, section: 'settings-agents', words: 'folder' },
    { id: 'thread-working-copy', label: msg`New threads work in`, section: 'settings-agents', words: 'working copy worktree project folder' },
    { id: 'project-defaults', label: msg`Project defaults`, section: 'settings-agents', words: 'working copy worktree' },
    { id: 'reply-streaming', label: msg`Replies in threads`, section: 'settings-agents', words: 'streaming as written' },
    { id: 'thread-titles', label: msg`Generated thread titles`, section: 'settings-agents', words: 'names branch' },
    { id: 'command-summaries', label: msg`Generated command summaries`, section: 'settings-agents', words: 'permission approve explain' },
    { id: 'next-prompt', label: msg`Suggest a next prompt`, section: 'settings-agents', words: 'suggestions ghost tab next', gate: 'next-prompt' },
    { id: 'dynamic-threads', label: msg`Dynamic threads`, section: 'settings-agents', words: 'overseer overseeing choose model limit providers allowed list effort workers your note advice', gate: 'dynamic-threads' },
    { id: 'model-router-stay', label: msg`Stay on the first model`, section: 'settings-agents', words: 'model routing router auto classifier choose model effort switch cache haiku sonnet opus fable', gate: 'model-router' },
    { id: 'resume-after-restart', label: msg`Resume threads after a restart`, section: 'settings-agents', gate: 'resume-after-restart' },
    { id: 'restart-stopped-threads', label: msg`Restart stopped threads`, section: 'settings-agents', words: 'usage limit resets resume continue carry on after a restart', gate: 'restart-stopped-threads' },
    { id: 'web-links', label: msg`Web links in threads`, section: 'settings-browser', words: 'open links browser' },
    { id: 'browser-previews', label: msg`Show the browser when an agent opens a page`, section: 'settings-browser', words: 'test iphone' },
    { id: 'browser-without-asking', label: msg`Let agents use the browser without asking`, section: 'settings-browser', words: 'permission' },
    { id: 'visuals-in-threads', label: msg`Let agents draw visuals in threads`, section: 'settings-browser', words: 'diagrams' },
    { id: 'every-agent-picture', label: msg`Show every picture and video an agent makes`, section: 'settings-browser', words: 'images screenshots tiles embed media inline', gate: 'inline-media' },
    { id: 'clear-settled-threads-after', label: msg`Clear settled threads after`, section: 'settings-agents', words: 'delete old threads history automatically', gate: 'clear-threads' },
    { id: 'clear-threads-now', label: msg`Clear now`, section: 'settings-agents', words: 'delete old settled threads history', gate: 'clear-threads' },

    { id: 'popup-enabled', label: msg`Use the popup`, section: 'settings-keyboard', words: 'popup prompt floating turn off disable', gate: 'popup' },
    { id: 'popup-shortcut', label: msg`Popup shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey popup prompt floating global', gate: 'popup-shortcut' },
    { id: 'shortcut-page-dictate', label: msg`Dictate page shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey switch pages room dictate', gate: 'dictation' },
    { id: 'shortcut-page-watcher', label: msg`Watcher page shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey switch pages room watcher', gate: 'watcher' },
    { id: 'shortcut-page-threads', label: msg`Threads page shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey switch pages room threads' },
    { id: 'shortcut-page-usage', label: msg`Usage page shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey switch pages usage', gate: 'usage' },
    { id: 'shortcut-page-settings', label: msg`Settings page shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey switch pages settings' },
    { id: 'shortcut-new-thread', label: msg`New thread shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey new thread' },
    { id: 'shortcut-settle', label: msg`Settle thread shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey settle archive' },
    { id: 'shortcut-restore', label: msg`Restore settled thread shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey restore settled' },
    { id: 'shortcut-open-beside', label: msg`Open beside shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey pane beside' },
    { id: 'shortcut-next-thread', label: msg`Next thread shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey next thread' },
    { id: 'shortcut-previous-thread', label: msg`Previous thread shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey previous thread' },
    { id: 'shortcut-next-waiting', label: msg`Next thread waiting on you shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey waiting needs you question permission' },
    { id: 'shortcut-zoom-pane', label: msg`Zoom pane shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey zoom pane' },
    { id: 'shortcut-close-pane', label: msg`Close pane shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey close pane' },
    { id: 'shortcut-focus-prompt', label: msg`Focus the prompt shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey focus prompt composer' },
    { id: 'shortcut-stop-turn', label: msg`Stop the running turn shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey stop interrupt turn' },
    { id: 'shortcut-add-selection', label: msg`Add selection to prompt shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey quote selection prompt' },
    { id: 'shortcut-changes', label: msg`Changes shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey changes diff tools' },
    { id: 'shortcut-terminal-drawer', label: msg`Terminal drawer shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey terminal drawer' },
    { id: 'shortcut-branch', label: msg`Branch shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey branch bar' },
    { id: 'shortcut-working-copy', label: msg`Working copy shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey working copy worktree' },
    { id: 'shortcut-previous-working-copy', label: msg`Previous working copy shortcut`, section: 'settings-keyboard', words: 'keyboard keys hotkey previous working copy' },
    { id: 'shortcut-restore-defaults', label: msg`Restore shortcut defaults`, section: 'settings-keyboard', words: 'keyboard keys hotkey reset defaults' },

    { id: 'worktree-idle-cleanup', label: msg`Remove idle worktrees after`, section: 'settings-worktrees', words: 'cleanup days' },
    { id: 'worktree-cleanup-settled', label: msg`Remove a worktree when its thread is settled`, section: 'settings-worktrees', words: 'cleanup' },
    { id: 'worktree-cleanup-landed', label: msg`Remove a worktree once its commits are in the default branch`, section: 'settings-worktrees', words: 'cleanup' },
    { id: 'worktree-cleanup-merged', label: msg`Remove a worktree when its pull request is merged`, section: 'settings-worktrees', words: 'cleanup' },
    { id: 'git-writing-style', label: msg`Commit and pull request style`, section: 'settings-git', words: 'writing conventional' },
    { id: 'git-writing-instructions', label: msg`Custom instructions`, section: 'settings-git', words: 'commit pull request writing style', fallback: 'git-writing-style' },
    { id: 'generated-commit-messages', label: msg`Generated commit messages`, section: 'settings-git' },
    { id: 'generated-pull-request-text', label: msg`Generated pull request text`, section: 'settings-git', words: 'title body' },
    { id: 'pull-request-templates', label: msg`Follow pull request templates`, section: 'settings-git' },
    { id: 'merge-method', label: msg`Default merge method`, section: 'settings-git', words: 'squash rebase' },
    { id: 'auto-settle-merged', label: msg`Auto-settle merged threads`, section: 'settings-git' },
    { id: 'babysit-pull-requests', label: msg`Let agents babysit pull requests`, section: 'settings-git', words: 'checks wake', gate: 'babysitting' },
    { id: 'diff-layout', label: msg`Diff layout`, section: 'settings-git', words: 'changes stacked split' },
    { id: 'diff-hide-whitespace', label: msg`Hide whitespace changes`, section: 'settings-git', words: 'diff' },
    { id: 'diff-file-state', label: msg`Default diff file state`, section: 'settings-git', words: 'expanded collapsed' },
    { id: 'proactive-panels', label: msg`Proactive panels`, section: 'settings-git', words: 'changes' },
    { id: 'git-fetch-interval', label: msg`Git fetch interval`, section: 'settings-git', words: 'background' },
    { id: 'git-auto-pull', label: msg`Automatically pull`, section: 'settings-git', words: 'fetch' },
    { id: 'keep-main-current', label: msg`Keep main up to date`, section: 'settings-git', words: 'pull fetch fast-forward behind default branch', gate: 'keep-main-current' },

    { id: 'watcher-settles', label: msg`Settle without asking`, section: 'settings-watcher', gate: 'watcher' },
    { id: 'watcher-compact-at', label: msg`Compact Watcher at`, section: 'settings-watcher', words: 'compaction context tokens conversation size cost', gate: 'watcher' },
    { id: 'new-workers', label: msg`Where new workers start`, section: 'settings-new-workers', words: 'machine computer host forge default worker placement', gate: 'cross-machine-work' },
    { id: 'worker-roles', label: msg`Worker roles`, section: 'settings-watcher', words: 'model building research review', gate: 'worker-roles' },
    { id: 'worker-counts', label: msg`Workers`, section: 'settings-watcher', words: 'swarm angles usual up to how many count research parallel', fallback: 'worker-roles', gate: 'worker-swarms' },
    { id: 'worker-ceiling', label: msg`Most working at once`, section: 'settings-watcher', words: 'worker capacity ceiling limit queue wait concurrent machine', gate: 'worker-swarms' },

    { id: 'council-panel', label: msg`Council panel`, section: 'settings-council', words: 'panelists chair models seats council', gate: 'council' },
    { id: 'council-layout', label: msg`Council layout`, section: 'settings-council', words: 'chamber long table half circle round table', gate: 'council' },
    { id: 'council-deadline', label: msg`Stage deadline`, section: 'settings-council', words: 'council minutes wait retry', gate: 'council' },

    { id: 'own-model-servers', label: msg`APIs and your own model servers`, section: 'settings-providers', words: 'api key kept models local self-hosted ollama lm studio vllm sglang llama.cpp tailnet opencode add server', gate: 'own-model-servers' },
    { id: 'thread-providers', label: msg`Thread providers`, section: 'settings-providers', words: 'claude codex grok devin connect sign in accounts' },
    { id: 'client-updates', label: msg`Check for client updates`, section: 'settings-providers', words: 'agent clients' },
    { id: 'shell-sandbox', label: msg`Shell sandbox`, section: 'settings-providers', words: 'muse', fallback: 'thread-providers', gate: 'muse' },
    { id: 'compact-idle-threads', label: msg`Compact idle threads`, section: 'settings-providers', words: 'claude code cache compaction context cost idle', fallback: 'thread-providers', provider: 'claude' },
    { id: 'ultracode-effort', label: msg({ message: 'Ultracode effort', comment: 'A setting on Settings > Providers > Claude Code. Ultracode is Claude Code’s own name for its multi-agent workflow mode; keep it as it is.' }), section: 'settings-providers', words: 'claude code reasoning workflow agents tokens cost', fallback: 'thread-providers', provider: 'claude' },
    { id: 'local-host', label: msg`Run the local host`, section: 'settings-hosts', words: 'this computer' },
    { id: 'remote-hosts', label: msg`Remote hosts`, section: 'settings-hosts', words: 'ssh tailscale add host computers' },
    { id: 'phone-access', label: msg`Let phones connect`, section: 'settings-phones', words: 'iphone' },
    { id: 'sotto-connect', label: msg`Reach this computer from anywhere`, section: 'settings-phones', words: 'sotto connect relay address iphone', gate: 'sotto-connect' },
    { id: 'phone-name', label: msg`Name on phones`, section: 'settings-phones', words: 'iphone' },
    { id: 'phone-pairing', label: msg`Pairing code`, section: 'settings-phones', words: 'pair iphone' },
    { id: 'plugin-github', label: 'GitHub', section: 'settings-plugins', words: 'plugin gh sign in account issues pull requests repositories', gate: 'plugins' },
    { id: 'plugin-vercel', label: 'Vercel', section: 'settings-plugins', words: 'plugin token account deployments build logs projects domains', gate: 'plugins' },
    { id: 'plugin-gmail', label: 'Gmail', section: 'settings-plugins', words: 'plugin mail email google app password account inbox messages', gate: 'plugins' },
    { id: 'plugin-proton-mail', label: 'Proton Mail', section: 'settings-plugins', words: 'plugin mail email proton bridge password account inbox messages', gate: 'plugins' },
    { id: 'plugin-meshy', label: 'Meshy', section: 'settings-plugins', words: 'plugin 3d models meshy api key credits limit ask before each', gate: 'plugins' },
    { id: 'models-3d', label: msg`3D models`, section: 'settings-models', words: 'meshy 3d models gallery viewer turn glb usdz files credits', gate: 'plugins' },
    { id: 'scheduled-tasks', label: msg`Run scheduled tasks`, section: 'settings-scheduled-tasks', words: 'schedule cron timer recurring automation webhook github issues playbook workflow', gate: 'scheduled-tasks' },
    { id: 'scheduled-tasks-new', label: msg`New scheduled task`, section: 'settings-scheduled-tasks', words: 'schedule cron prompt every day week automation', gate: 'scheduled-tasks' },
    { id: 'scheduled-tasks-example', label: msg`Add the example playbook`, section: 'settings-scheduled-tasks', words: 'playbook workflow triage fix issue steps approval', gate: 'scheduled-tasks' },
    { id: 'scheduled-tasks-folder', label: msg`Open playbooks folder`, section: 'settings-scheduled-tasks', words: 'playbook workflow json files steps', gate: 'scheduled-tasks' },
    { id: 'mods-make', label: msg`Make a mod`, section: 'settings-mods', words: 'mods customize restyle css look theme sidebar composer', gate: 'mods' },
    { id: 'mods-turn-off', label: msg`Turn off every mod`, section: 'settings-mods', words: 'mods disable safe reset look', gate: 'mods' },
    { id: 'mods-folder', label: msg`Open mods folder`, section: 'settings-mods', words: 'mods files css by hand share import', gate: 'mods' },
    { id: 'plugin-elevenlabs', label: 'ElevenLabs', section: 'settings-plugins', words: 'plugin elevenlabs eleven labs sound speech voice music sound effects api key dollars limit ask before each', gate: 'plugins' },
    { id: 'local-apps', label: msg`Let apps on this computer connect`, section: 'settings-hosts', words: 'agent popup menu bar token loopback', gate: 'local-apps' },
    { id: 'cloud-iphone-key', label: msg`run.cloud key`, section: 'settings-cloud-iphone', words: 'cloud iphone' },
    { id: 'cloud-iphone-cap', label: msg`Monthly cap`, section: 'settings-cloud-iphone', words: 'minutes spending cloud iphone' },
    { id: 'cloud-iphone-idle', label: msg`Idle sessions end after`, section: 'settings-cloud-iphone', words: 'cloud iphone' },

    { id: 'themes', label: msg`Themes`, section: 'settings-appearance', words: 'color colour look' },
    { id: 'color-scheme', label: msg`Color scheme`, section: 'settings-appearance', words: 'dark light' },
    { id: 'effort-color', label: msg`Effort color`, section: 'settings-appearance' },
    { id: 'show-creature', label: msg`Show the creature`, section: 'settings-appearance', words: 'hide off composer', gate: 'creature-toggle' },
    { id: 'creature', label: msg`Creature`, section: 'settings-appearance', words: 'claude bot sotto composer' },
    { id: 'watcher-scene', label: msg`Watcher scene`, section: 'settings-appearance', words: 'night scene owls place harbour harbor snowfield snow desert wood theme', gate: 'watcher' },
    // The menu bar owl is a Mac's alone (ADR-0114).
    ...platform === 'darwin' ? [{ id: 'menu-bar-owl', label: msg`Menu bar owl`, section: 'settings-appearance', words: 'tray icon body eyes colour color show hide', gate: 'menu-bar-owl' } as const] : [],
    { id: 'contrast', label: msg`Contrast`, section: 'settings-appearance' },
    { id: 'reduced-motion', label: msg`Reduced motion`, section: 'settings-appearance', words: 'animation' },
    { id: 'click-effect', label: msg`Click effect`, section: 'settings-appearance', words: 'press ripple waves binary animation accent', gate: 'click-effect' },
    { id: 'night-falls', label: msg`Night falls between Dictate or Threads and Watcher`, section: 'settings-appearance', words: 'transition animation watcher room dictate', gate: 'night-falls' },
    { id: 'night-falls-look', label: msg`Night falls look`, section: 'settings-appearance', words: 'transition animation stars band look', gate: 'night-falls' },
    { id: 'night-falls-speed', label: msg`Night falls speed`, section: 'settings-appearance', words: 'transition animation slower faster', gate: 'night-falls' },
    { id: 'launch-at-startup', label: copy.settingsLaunchAtStartupLabel, section: 'settings-privacy', words: 'startup login' },
    { id: 'start-minimized', label: msg`Start minimized`, section: 'settings-privacy', words: 'startup tray' },
    { id: 'history-enabled', label: msg`Keep local history`, section: 'settings-history', words: 'transcripts privacy' },
    { id: 'history-retention', label: msg`History retention`, section: 'settings-history', words: 'transcripts' },
    { id: 'clear-history', label: msg`Clear transcript history`, section: 'settings-history', words: 'delete' },
    // Only where the window can show notifications: on a Mac (ADR-0117).
    { id: 'notify-needs-you', label: msg`When a thread needs you`, section: 'settings-privacy', words: 'notifications notify question permission', gate: 'notifications' },
    { id: 'notify-finished', label: msg`When a thread has finished everything`, section: 'settings-privacy', words: 'notifications notify done', gate: 'notifications' },
    { id: 'test-notification', label: msg`Send a test notification`, section: 'settings-privacy', words: 'notifications', gate: 'notifications' },
    { id: 'updates', label: msg`Updates`, section: 'settings-updates', words: 'version check now download' },
    // Where Sotto never updates itself (Linux), the Updates group says how to update by hand and has no switch.
    ...copy.settingsUpdatesByHand === null ? [{ id: 'auto-update-check', label: msg`Check for updates automatically`, section: 'settings-updates' } as const] : [],
    { id: 'reset-settings', label: msg`Reset settings`, section: 'settings-privacy', words: 'defaults setup' },

    { id: 'main-freeze-notice', label: msg`Tell me when main freezes`, section: 'settings-performance', gate: 'main-freeze' },
  ]
  return specs.map(({ label, ...spec }) => ({ ...spec, label: shown(label), english: typeof label === 'string' ? label : inEnglish(label) }))
}

/**
 * The entries whose name or extra words hold every word typed, best first: names that start with the text lead. A
 * setting is found by its name as shown and by its English name, so English still finds it in any language.
 */
export function findSettings(index: readonly SettingEntry[], query: string): readonly SettingEntry[] {
  const words = query.toLocaleLowerCase().split(/\s+/u).filter(Boolean)
  if (words.length === 0) return []
  const text = query.trim().toLocaleLowerCase()
  const namesOf = (entry: SettingEntry): string[] => [entry.label.toLocaleLowerCase(), entry.english.toLocaleLowerCase()]
  return index
    .filter(entry => { const haystack = `${entry.label} ${entry.english} ${entry.words ?? ''}`.toLocaleLowerCase(); return words.every(word => haystack.includes(word)) })
    .map((entry, order) => ({ entry, order, rank: namesOf(entry).some(name => name.startsWith(text)) ? 0 : namesOf(entry).some(name => name.includes(text)) ? 1 : 2 }))
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .map(({ entry }) => entry)
}

/**
 * The control a setting's id marks inside `root` (`data-setting`): the control itself, or the group or row that holds
 * it. Where several carry it, such as Default projects directory on each computer, the first. Null when the page does
 * not show it.
 */
export function findSettingControl(root: HTMLElement, id: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[${SETTING_ATTRIBUTE}="${CSS.escape(id)}"]`)
}

/**
 * What the page says about a setting, so Find a setting matches its description as well as its name: the text the
 * control is described by, or else its whole row, as for Clear transcript history and Reset settings.
 */
export function describeSetting(control: HTMLElement): string {
  const ids = control.getAttribute('aria-describedby')?.split(/\s+/u) ?? []
  if (ids.length > 0) return ids.map(id => control.ownerDocument.getElementById(id)?.textContent ?? '').join(' ')
  let row: HTMLElement | null = control
  while (row && !row.parentElement?.classList.contains('settings-rows')) row = row.parentElement
  return row?.textContent ?? ''
}

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Brings a setting's control into view and puts focus on it, or on the first control in its group. */
export function revealSetting(control: HTMLElement): void {
  const focusable = control.matches(FOCUSABLE) ? control
    : control.getAttribute('role') === 'radiogroup' ? control.querySelector<HTMLElement>('[aria-checked="true"]') ?? control.querySelector<HTMLElement>(FOCUSABLE)
    : control.querySelector<HTMLElement>(FOCUSABLE)
  const target = focusable ?? control
  if (target === control && !control.matches(FOCUSABLE)) control.tabIndex = -1
  target.scrollIntoView?.({ block: 'center' })
  target.focus({ preventScroll: true })
}
