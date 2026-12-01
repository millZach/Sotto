import type { ReleaseTrack } from './releaseTrack'

export interface OwlFeature {
  readonly id: string
  readonly name: string
  readonly owlSince: string
  readonly owner: string
  readonly sentToStable: boolean
}

/** Zach marks a feature here; sending it to stable changes only sentToStable (ADR-0072). */
export const OWL_FEATURES = [
  { id: 'watcher', name: 'Watcher', owlSince: '2026-10-10', owner: 'docs/adr/0073-watcher-coordinates-threads-with-its-providers-own-tools.md', sentToStable: true },
  { id: 'muse', name: 'Muse provider', owlSince: '2026-10-12', owner: 'docs/adr/0079-muse-is-a-thread-provider.md', sentToStable: true },
  { id: 'usage', name: 'Usage', owlSince: '2026-10-12', owner: 'docs/adr/0078-usage-keeps-numeric-history-on-its-own-host.md', sentToStable: true },
  { id: 'restart-stopped-threads', name: 'Restart stopped threads', owlSince: '2026-10-26', owner: 'docs/adr/0144-stopped-threads-restart-when-their-limit-resets.md', sentToStable: true },
  { id: 'resume-after-restart', name: 'Resume threads after a restart', owlSince: '2026-10-12', owner: 'docs/adr/0076-threads-resume-after-sotto-restarts.md', sentToStable: true },
  { id: 'update-all', name: 'Update all', owlSince: '2026-10-12', owner: 'docs/adr/0077-update-all-updates-sotto-its-clients-and-hosts-together.md', sentToStable: true },
  { id: 'streaming-publish-cost', name: 'Cheaper publish windows while streaming', owlSince: '2026-10-13', owner: 'docs/adr/0016-sotto-owned-history-on-an-event-store.md', sentToStable: true },
  { id: 'thread-delegation', name: 'Delegation between threads', owlSince: '2026-10-15', owner: 'docs/adr/0081-a-thread-may-delegate-work-to-threads-it-starts.md', sentToStable: true },
  { id: 'worker-roles', name: 'Worker roles', owlSince: '2026-10-16', owner: 'docs/adr/0091-worker-roles-say-what-each-kind-of-work-starts-on.md', sentToStable: true },
  { id: 'worker-swarms', name: 'Worker swarms', owlSince: '2026-10-29', owner: 'docs/adr/0162-worker-swarms-give-each-angle-a-worktree-and-one-lead.md', sentToStable: true },
  { id: 'continue-on-provider', name: 'Continue a thread on another provider', owlSince: '2026-10-16', owner: 'docs/adr/0089-a-thread-continues-on-another-provider-as-a-new-linked-thread.md', sentToStable: true },
  { id: 'continue-agent-thread', name: 'Continue an agent as its own thread, and Fork from here', owlSince: '2026-10-16', owner: 'docs/adr/0090-an-agent-or-a-reply-can-start-a-thread-of-its-own.md', sentToStable: true },
  { id: 'opencode', name: 'OpenCode provider', owlSince: '2026-10-16', owner: 'docs/adr/0087-opencode-is-a-thread-provider.md', sentToStable: true },
  { id: 'dictation-hold-shortcuts', name: 'Hold shortcuts, Fn and extra dictation shortcuts', owlSince: '2026-10-19', owner: 'docs/adr/0097-dictation-shortcuts-listen-for-held-keys.md', sentToStable: true },
  { id: 'main-freeze', name: 'Notice when main freezes, and Record a minute', owlSince: '2026-10-20', owner: 'docs/adr/0098-main-records-a-minute-of-itself-on-this-computer.md', sentToStable: true },
  { id: 'iphone-pull-request-view', name: 'Pull requests on the iPhone', owlSince: '2026-10-21', owner: 'docs/adr/0102-the-iphone-reads-a-threads-pull-request-in-a-sheet.md', sentToStable: true },
  { id: 'iphone-agents-view', name: 'Agents on the iPhone', owlSince: '2026-10-21', owner: 'docs/adr/0103-the-iphone-lists-a-threads-agents.md', sentToStable: true },
  { id: 'dictation-off', name: 'Turn dictation off', owlSince: '2026-10-22', owner: 'docs/adr/0107-dictation-can-be-turned-off.md', sentToStable: true },
  { id: 'message-scrubber', name: 'Message scrubber', owlSince: '2026-10-22', owner: 'docs/adr/0109-a-column-of-ticks-reaches-every-message-the-user-sent.md', sentToStable: true },
  { id: 'menu-bar-owl', name: 'The menu bar owl', owlSince: '2026-10-22', owner: 'docs/adr/0114-the-menu-bar-owl-is-alive.md', sentToStable: true },
  { id: 'desktop-notifications', name: 'Notifications when a thread has finished or needs you', owlSince: '2026-10-22', owner: 'docs/adr/0117-the-desktop-notifies-when-a-thread-has-finished-everything-or-needs-you.md', sentToStable: true },
  { id: 'recent-projects', name: 'Recent projects on a new thread', owlSince: '2026-10-23', owner: 'docs/adr/0121-a-new-thread-can-move-to-a-recent-project.md', sentToStable: true },
  { id: 'creature-toggle', name: 'Show the creature', owlSince: '2026-10-23', owner: 'docs/adr/0116-the-creature-above-the-composer-is-a-choice.md', sentToStable: true },
  { id: 'lardo-creature', name: 'Lardo, the bodybuilder creature', owlSince: '2026-10-28', owner: 'docs/adr/0116-the-creature-above-the-composer-is-a-choice.md', sentToStable: true },
  { id: 'night-falls', name: 'Night falls between Dictate or Threads and Watcher', owlSince: '2026-10-23', owner: 'docs/adr/0119-night-falls-moves-the-window-between-threads-and-watchers-room.md', sentToStable: true },
  { id: 'reveal-linked-files', name: 'Show linked files in Finder or File Explorer', owlSince: '2026-10-23', owner: 'docs/adr/0120-a-file-link-in-a-reply-shows-the-file-in-its-folder.md', sentToStable: true },
  { id: 'markdown-side-panel', name: 'Open linked Markdown files in the side panel', owlSince: '2026-11-03', owner: 'docs/adr/0120-a-file-link-in-a-reply-shows-the-file-in-its-folder.md', sentToStable: true },
  { id: 'cursor', name: 'Cursor provider', owlSince: '2026-10-23', owner: 'docs/adr/0128-cursor-is-a-thread-provider.md', sentToStable: true },
  { id: 'cleanup-model', name: 'Choose the AI cleanup model and mode', owlSince: '2026-10-23', owner: 'docs/adr/0122-the-cleanup-model-can-be-chosen-on-owl.md', sentToStable: true },
  { id: 'interface-language', name: 'Interface language', owlSince: '2026-10-23', owner: 'docs/adr/0123-sottos-interface-speaks-the-computers-language.md', sentToStable: true },
  { id: 'own-model-servers', name: 'Your own model servers', owlSince: '2026-10-23', owner: 'docs/adr/0124-your-own-model-server-is-a-model-source.md', sentToStable: true },
  { id: 'clear-threads', name: 'Clear settled threads', owlSince: '2026-10-23', owner: 'docs/adr/0140-settled-threads-can-be-cleared.md', sentToStable: true },
  { id: 'composer-shrink', name: 'Slim composer while reading back', owlSince: '2026-10-23', owner: 'docs/adr/0125-the-composer-slims-while-the-user-reads-back.md', sentToStable: true },
  { id: 'attach-any-file', name: 'Attach any file', owlSince: '2026-10-24', owner: 'docs/adr/0131-any-file-can-be-attached.md', sentToStable: true },
  { id: 'reply-quote', name: 'Quote a reply in the prompt', owlSince: '2026-10-24', owner: 'docs/adr/0129-words-from-a-reply-can-be-quoted-in-the-next-prompt.md', sentToStable: true },
  { id: 'next-prompt', name: 'Next prompt suggestions', owlSince: '2026-10-24', owner: 'docs/adr/0132-a-finished-turn-suggests-the-next-prompt.md', sentToStable: true },
  { id: 'hermes', name: 'Hermes provider', owlSince: '2026-11-06', owner: 'src/main/agents/hermes.ts', sentToStable: true },
  { id: 'deepseek', name: 'DeepSeek provider', owlSince: '2026-10-24', owner: 'docs/adr/0138-deepseek-harness-is-a-thread-provider.md', sentToStable: true },
  { id: 'cross-machine-work', name: 'Work across machines', owlSince: '2026-10-22', owner: 'docs/adr/0082-work-moves-between-a-desktops-machines-over-its-own-ssh-link.md', sentToStable: true },
  { id: 'own-server-cleanup', name: 'AI cleanup on your own model server', owlSince: '2026-10-25', owner: 'docs/adr/0136-ai-cleanup-can-run-on-your-own-model-server.md', sentToStable: true },
  { id: 'needs-you-queue', name: 'Needs you in the Threads sidebar', owlSince: '2026-10-24', owner: 'docs/adr/0135-the-threads-sidebar-opens-on-needs-you.md', sentToStable: true },
  { id: 'folder-peek', name: 'Peek inside a closed folder', owlSince: '2026-10-24', owner: 'docs/plans/collapsed-folder-peek.md', sentToStable: true },
  { id: 'paired-host-terminal', name: 'A terminal for a thread on a paired host', owlSince: '2026-11-02', owner: 'docs/adr/0183-a-paired-hosts-thread-opens-its-terminal-over-ssh.md', sentToStable: true },
  { id: 'run-command', name: 'Run a command from a reply', owlSince: '2026-10-25', owner: 'docs/adr/0139-a-command-in-a-reply-runs-in-the-terminal-drawer.md', sentToStable: true },
  { id: 'model-favorites', name: 'Favorite models in the model menu', owlSince: '2026-10-26', owner: 'docs/adr/0147-favorite-models-lead-the-model-menu.md', sentToStable: true },
  { id: 'keep-main-current', name: 'Keep main up to date', owlSince: '2026-10-23', owner: 'docs/adr/0142-sotto-keeps-each-projects-main-up-to-date.md', sentToStable: true },
  { id: 'glass-theme', name: 'Glass theme', owlSince: '2026-10-26', owner: 'docs/adr/0150-glass-is-a-see-through-theme-held-in-owl.md', sentToStable: true },
  { id: 'click-effect', name: 'Click effect', owlSince: '2026-10-27', owner: 'docs/adr/0156-a-press-sends-waves-of-0s-and-1s-through-the-room.md', sentToStable: true },
  { id: 'sidebar-rail', name: 'Watcher and Needs you on the collapsed sidebar', owlSince: '2026-10-26', owner: 'docs/adr/0146-the-collapsed-rail-keeps-watcher-and-a-needs-you-tray.md', sentToStable: true },
  { id: 'inline-media', name: 'Pictures and videos in threads', owlSince: '2026-10-31', owner: 'docs/adr/0170-a-thread-shows-the-pictures-its-agent-made-as-tiles.md', sentToStable: true },
  { id: 'thread-snooze', name: 'Snooze a thread', owlSince: '2026-11-01', owner: 'docs/adr/0175-a-thread-can-be-snoozed-until-a-time.md', sentToStable: true },
  { id: 'cloud-dictation', name: 'Transcribe with OpenRouter', owlSince: '2026-10-29', owner: 'docs/adr/0160-dictation-can-be-transcribed-by-an-openrouter-speech-model.md', sentToStable: true },
  { id: 'quiet-browser', name: 'The quiet browser pane', owlSince: '2026-10-27', owner: 'docs/adr/0154-the-browser-is-a-quiet-pane-in-tools.md', sentToStable: true },
  { id: 'answer-images', name: 'Images on question answers', owlSince: '2026-11-02', owner: 'docs/adr/0176-images-dropped-on-a-question-card-go-with-the-answer.md', sentToStable: true },
  { id: 'quiet-composer', name: 'The quiet composer', owlSince: '2026-10-29', owner: 'docs/adr/0161-the-quiet-composer-is-one-pill.md', sentToStable: true },
  { id: 'council', name: 'Council', owlSince: '2026-11-02', owner: 'docs/adr/0177-the-council-puts-one-question-to-threads-on-several-providers.md', sentToStable: true },
  { id: 'living-widget-owl', name: 'The widget\'s living owl', owlSince: '2026-11-02', owner: 'docs/adr/0178-the-widgets-owl-is-alive.md', sentToStable: true },
  { id: 'local-apps', name: 'Let apps on this computer connect', owlSince: '2026-11-02', owner: 'docs/adr/0180-apps-on-this-computer-connect-without-a-pairing-code.md', sentToStable: true },
  { id: 'teams', name: 'Teams', owlSince: '2026-11-03', owner: 'docs/adr/0186-a-team-link-joins-two-owners-computers-over-a-closed-list.md', sentToStable: true },
  { id: 'popup', name: 'The popup', owlSince: '2026-11-02', owner: 'docs/adr/0181-a-shortcut-shows-a-popup-that-prompts-a-thread-or-watcher.md', sentToStable: true },
  { id: 'next-turn-choice', name: 'A choice for the next turn while a thread works', owlSince: '2026-11-04', owner: 'docs/adr/0192-a-thread-keeps-a-choice-for-its-next-turn.md', sentToStable: true },
  { id: 'hide-menu-bar-icon', name: 'Hide the menu bar icon', owlSince: '2026-11-03', owner: 'docs/adr/0114-the-menu-bar-owl-is-alive.md', sentToStable: true },
  { id: 'dynamic-threads', name: 'Dynamic threads', owlSince: '2026-11-04', owner: 'docs/adr/0191-a-dynamic-threads-model-oversees-and-chooses-a-model-for-each-piece.md', sentToStable: true },
  { id: 'paired-host-browser', name: 'Sotto\'s browser for a thread on a paired host', owlSince: '2026-11-08', owner: 'docs/adr/0198-a-paired-hosts-thread-browses-in-the-hosts-own-chromium.md', sentToStable: true },
  { id: 'living-night-scene', name: 'Watcher\'s living night scene', owlSince: '2026-11-10', owner: 'docs/adr/0199-watchers-night-scene-comes-to-life.md', sentToStable: true },
  { id: 'model-router', name: 'Model routing', owlSince: '2026-11-13', owner: 'docs/adr/0207-a-routed-threads-model-and-effort-are-chosen-for-each-message.md', sentToStable: true },
  { id: 'plugins', name: 'Plugins', owlSince: '2026-11-11', owner: 'docs/adr/0205-plugins-connect-outside-services-once-and-threads-use-them-through-sottos-tools.md', sentToStable: true },
  { id: 'owlets', name: 'Owlets', owlSince: '2026-11-20', owner: 'docs/adr/0213-owlets-are-named-helpers-each-one-thread-in-a-folder-of-its-own.md', sentToStable: false },
  { id: 'out-of-process-engine', name: 'Out-of-process engine', owlSince: '2026-11-20', owner: 'docs/adr/0210-the-desktop-engine-runs-in-its-own-process.md', sentToStable: false },
  { id: 'rust-remote-host', name: 'Rust host for remote machines', owlSince: '2026-11-20', owner: 'docs/adr/0214-rust-sotto-host-for-remote-machines.md', sentToStable: false },
  { id: 'rust-local-engine', name: 'Rust local desktop engine', owlSince: '2026-11-21', owner: 'docs/adr/0215-rust-local-desktop-engine.md', sentToStable: false },
  { id: 'mods', name: 'Mods', owlSince: '2026-11-25', owner: 'docs/adr/0217-mods-change-how-sotto-looks-and-add-parts-of-their-own.md', sentToStable: false },
  { id: 'parent-thread-coordination', name: 'Parent-to-parent thread coordination', owlSince: '2026-11-22', owner: 'docs/adr/0216-parent-threads-can-coordinate-with-each-other.md', sentToStable: false },
  { id: 'scheduled-tasks', name: 'Scheduled tasks and playbooks', owlSince: '2026-11-26', owner: 'docs/adr/0218-scheduled-tasks-and-playbooks-run-on-the-computer-that-keeps-them.md', sentToStable: false },
  { id: 'secret-requests', name: 'Secret requests', owlSince: '2026-11-27', owner: 'docs/adr/0219-an-agent-asks-for-a-secret-on-a-private-card.md', sentToStable: false },
  { id: 'browser-parity', name: 'Full browser tools', owlSince: '2026-11-27', owner: 'docs/adr/0220-sottos-browser-does-what-t3-codes-does.md', sentToStable: false },
  { id: 'antigravity-swarm-board', name: 'Antigravity swarm board', owlSince: '2026-11-30', owner: 'docs/adr/0223-antigravity-swarm-board-in-tools.md', sentToStable: false },
] as const satisfies readonly OwlFeature[]

export type OwlFeatureId = typeof OWL_FEATURES[number]['id']
export type OwlFeatureStates = Readonly<Record<OwlFeatureId, boolean>>

/** Unknown features stay off. The optional list lets tests exercise graduation without changing Watcher. */
export function isOwlFeatureEnabled(id: string, track: ReleaseTrack, features: readonly OwlFeature[] = OWL_FEATURES): boolean {
  const feature = features.find(entry => entry.id === id)
  return feature !== undefined && (track === 'owl' || feature.sentToStable)
}

export function owlFeaturesForTrack(track: ReleaseTrack): OwlFeatureStates {
  return Object.freeze(Object.fromEntries(OWL_FEATURES.map(feature => [feature.id, isOwlFeatureEnabled(feature.id, track)])) as Record<OwlFeatureId, boolean>)
}
