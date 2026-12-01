import { modPart } from '../../../shared/modParts'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { threadHost } from './HostPageView'
import { i18n, type MessageDescriptor } from '@lingui/core'
import { msg, plural } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { useShared } from '../agents/stateSharing'
import { useDetachedRunStop } from '../agents/DelegatedWork'
import { useMark } from '../components/marks'
import { Box, Copy, FileDiff, Folder, FolderGit2, FolderOutput, FolderTree, GitBranch, GitPullRequest, Globe, Maximize2, Minimize2, Network, Pin, PinOff, Server, Smartphone, SquareTerminal, Users, X, type LucideIcon } from 'lucide-react'
import { hostForThread, PROVIDER_LABELS, type AgentProject, type AgentState, type AgentThread } from '../../../shared/agents'
import { owletFolderLabel } from '../../../shared/owlets'
import type { AntigravitySwarmBridge } from '../../../shared/antigravitySwarm'
import type { BrowserBridge } from '../../../shared/browser'
import type { FilesBridge } from '../../../shared/files'
import type { GitChangesBridge } from '../../../shared/gitChanges'
import type { TerminalBridge } from '../../../shared/terminal'
import type { SubagentsBridge } from '../../../shared/subagents'
import { AgentsSurface } from './AgentsSurface'
import type { DelegatedRosterSource } from './DelegatedThreads'
import { delegatedBelow, openDelegatedThread } from './delegatedRoster'
import { useDelegationsEnabled } from '../agents/delegations'
import type { AgentContinueOptions } from './AgentContinue'
import { useThreadStarts } from '../agents/ThreadStart'
import { useOptionalAgents, type AgentConnection } from '../agents/AgentContext'
import { TOOLS_PANEL_ID } from './ToolsToggle'
import { offersBabysitting } from '../agents/babysitting'
import { useRestartStopped } from '../agents/RestartStopped'
import { resolveModel } from '../../../shared/modelCatalog'
import { chordMatches } from '../agents/branchToolbar.logic'
import { useOptionalApp } from '../state/AppContext'
import type { SottoPlatform } from '../../../shared/platform'
import { changesChord, chordBelongsElsewhere } from './changesShortcut'
import { shownCount } from '../state/interfaceNumbers'
import { chosenThreadChord } from '../agents/threadShortcuts'
import { describeWorkingCopy } from '../agents/ThreadWorkingCopy'
import { BrowserPlayer, playerHasPage, playerTask } from './BrowserPlayer'
import { browserPlayerStore, type BrowserPlayerStore } from './browserPlayerStore'
import { BrowserSurface } from './BrowserSurface'
import { useBrowserOpensItself } from './browserOpensItself'
import { useOwlFeature } from '../state/owlFeature'
import { IPhoneSurface } from './IPhoneSurface'
import { PhonePlayer } from './PhonePlayer'
import { ModelsSurface } from './ModelsSurface'
import { useModels3d } from '../features/models3d/models3dList'
import { phonePlayerStore, type PhonePlayerStore } from './phonePlayerStore'
import { useThreadBrowserTasks, useThreadBrowser } from './browserStore'
import { bridgeCloudIphone, cloudIphoneStore, useCloudSession, type CloudIphoneBridgeLike, type CloudIphoneStore } from './cloudIphoneStore'
import { ChangesSurface } from './ChangesSurface'
import { readPullRequestBase } from './ChangesBasePicker'
import { PullRequestSurface } from './PullRequestSurface'
import { useThreadChanges } from './changesStore'
import { revealLabel } from './FilePreview'
import { FilesSurface, useThreadFiles } from './FilesSurface'
import { focusLinkOpener } from './linkedFile'
import { hostThreadChanges, hostThreadFiles } from './hostThreadTools'
import { useProactiveChanges } from './proactivePanels'
import type { PathAction } from './filesBrowser'
import { TerminalSurface } from './TerminalSurface'
import { SwarmSurface } from './SwarmSurface'
import { effectiveSwarmWorkingCount, useSwarmBoard } from './swarmBoardStore'
import { ToolsChrome } from './ToolsChrome'
import { windowTerminalBridge, type TerminalViewFactory } from './terminalStore'
import { useTerminalViewFactory } from './terminalViewLoader'
import {
  TOOL_SURFACES, TOOLS_PANEL_MAX_WIDTH, TOOLS_PANEL_MIN_PANE_WIDTH, TOOLS_PANEL_MIN_WIDTH, toolsTarget,
  useToolsPanelChrome, useToolsPanelStore, type ToolSurfaceId, type ToolsPanelStore,
} from './toolsPanelStore'
import './tools.css'
import './toolsRail.css'

const FEEDBACK_MS = 1_600
const RESIZE_STEP = 24
const OVERLAY_GUTTER = 48
/**
 * Beside a pane narrower than this, a comparison or a pull request and the conversation are both too cramped to read, so
 * Changes and the Pull request surface fill the workspace over the thread, as in an 820px window, until they close. A
 * panel the user sized keeps its width and its place. The Pull request surface is Zach's pick B of November 5, 2026
 * (ADR-0110 and ADR-0182, their November 5 narrow-window amendments).
 */
const COVER_MIN_PANE_WIDTH = 400
const COVERING_SURFACES: ReadonlySet<ToolSurfaceId> = new Set(['changes', 'pull-request'])

export interface ToolsPanelProps {
  readonly focusedThreadId: string | null
  readonly state: AgentState
  /** Accepted for the shared tools slot; Files never sends agent commands or changes selection. */
  readonly command?: AgentConnection['command']
  readonly onOpenBeside?: ((threadId: string) => void) | undefined
  readonly files?: FilesBridge | undefined
  readonly gitChanges?: GitChangesBridge | undefined
  readonly terminal?: TerminalBridge | undefined
  readonly browser?: BrowserBridge | undefined
  readonly subagents?: SubagentsBridge | undefined
  readonly antigravitySwarm?: AntigravitySwarmBridge | undefined
  /** How a terminal session is drawn; tests pass a light stand-in for xterm. */
  readonly terminalView?: TerminalViewFactory
  readonly store?: ToolsPanelStore
  readonly playerStore?: BrowserPlayerStore
  readonly phoneStore?: PhonePlayerStore
  readonly cloudStore?: CloudIphoneStore
  readonly cloudBridge?: CloudIphoneBridgeLike
}

function bridgeFiles(): FilesBridge | undefined {
  return (window.sotto as { files?: FilesBridge } | undefined)?.files
}

function bridgeChanges(): GitChangesBridge | undefined {
  return (window.sotto as { gitChanges?: GitChangesBridge } | undefined)?.gitChanges
}

function bridgeBrowser(): BrowserBridge | undefined {
  return (window.sotto as { browser?: BrowserBridge } | undefined)?.browser
}

function bridgePlatform(): string | undefined {
  return (window.sotto as { platform?: string } | undefined)?.platform
}

/** The area the panel shares with the panes: its parent, or the parent of a wrapper that holds only the panel. */
function workspaceArea(panel: HTMLElement | null): HTMLElement | null {
  const parent = panel?.parentElement ?? null
  // The floating players render beside the panel in its column but take no room in it.
  return parent !== null && [...parent.children].filter(child => !child.classList.contains('browser-player') && !child.classList.contains('browser-player-pill') && !child.classList.contains('phone-player')).length === 1 && parent.parentElement !== null ? parent.parentElement : parent
}

/** Back to the Tools symbol in the focused pane's header, the pane whose thread the panel follows (ADR-0182). */
function focusToggle(): void {
  (document.querySelector<HTMLElement>(`.thread-pane[data-focused] [aria-controls="${TOOLS_PANEL_ID}"]`) ?? document.querySelector<HTMLElement>(`[aria-controls="${TOOLS_PANEL_ID}"]`))?.focus()
}

/**
 * Which working copy the panel reads: the project, then the branch in mono when it is known, then the kind of
 * folder in the pane chip's words, and for a thread on a paired host, the host it is on. The thread's recorded
 * branch comes first; a project folder with no record takes the branch Changes last read. The branch gives way
 * before the project, the folder's kind and the host.
 */
function WorkingCopyLine({ thread, project, knownBranch, host }: { readonly thread: AgentThread; readonly project: AgentProject | undefined; readonly knownBranch: string | undefined; readonly host: string | undefined }): ReactNode {
  const { t } = useLingui()
  const facts = describeWorkingCopy(thread, project)
  const Icon = facts.status === 'pending' || facts.status === 'error' ? FolderGit2 : facts.mode === 'independent' && facts.branch ? GitBranch : Folder
  const branch = facts.branch ?? knownBranch
  // A ready record's label is its branch, which now has its own place; the folder's kind stands in for it.
  const place = facts.status === 'ready' && facts.mode === 'independent' ? t({ message: 'Worktree', context: 'thread folder', comment: 'The kind of folder a thread works in: a worktree of its own.' }) : facts.status === 'ready' && facts.mode === 'shared' && facts.label === facts.branch ? t`Project folder` : facts.label
  const onHost = host === undefined ? undefined : t({ message: `on ${host}`, comment: '{host} is the name of a paired host, as in forge.' })
  const projectTitle = project ? (thread.owlet ? owletFolderLabel(project.title) : project.title) : undefined
  const words = [projectTitle, branch === undefined ? undefined : t({ message: `Branch ${branch}`, comment: '{branch} is a Git branch name.' }), place, onHost].filter(Boolean).join(' · ')
  return <div className="tools-panel__copy" title={words}>
    <Icon size={14} aria-hidden="true" />
    {projectTitle ? <><span className="tools-panel__project">{projectTitle}</span><span className="tools-panel__sep" aria-hidden="true">·</span></> : null}
    {branch !== undefined ? <><bdi className="tools-panel__branch">{branch}</bdi><span className="tools-panel__sep" aria-hidden="true">·</span></> : null}
    <span className="tools-panel__label">{place}</span>
    {host !== undefined ? <><span className="tools-panel__sep" aria-hidden="true">·</span>
      <span className="tools-panel__host"><Server size={12} aria-hidden="true" /><span className="tools-panel__host-name">{onHost}</span></span></> : null}
  </div>
}

const SURFACE_ICONS: Record<ToolSurfaceId, LucideIcon> = { files: FolderTree, changes: FileDiff, 'pull-request': GitPullRequest, terminal: SquareTerminal, browser: Globe, iphone: Smartphone, models: Box, agents: Users, swarm: Network }
/** A surface's name where its rail word is shortened. */
const SURFACE_NAMES: Partial<Record<ToolSurfaceId, MessageDescriptor>> = { 'pull-request': msg`Pull request`, models: msg({ message: '3D models', comment: 'The Tools surface that shows the 3D models a thread made.' }), swarm: msg({ message: 'Swarm board', comment: 'The Tools surface that shows an Antigravity thread\'s native /swarm board.' }) }
/** A surface's whole name: its rail word, or the longer name where the rail word is shortened. */
const surfaceName = (surface: ToolSurfaceId): string => {
  const name = SURFACE_NAMES[surface]
  return name ? i18n._(name) : TOOL_SURFACES.find(item => item.id === surface)!.label
}

/** What the panel says when there is no thread to show, in the words of the surface that is open. */
const NO_THREAD: Record<ToolSurfaceId, MessageDescriptor> = {
  files: msg`Open a thread to browse its files.`, changes: msg`Open a thread to review its changes.`, 'pull-request': msg`Open a thread to see its pull request.`, terminal: msg`Open a thread to use its terminal.`,
  browser: msg`Open a thread to browse its pages.`,
  iphone: msg`Open a thread to use its test iPhone.`,
  models: msg`Open a thread to see its 3D models.`,
  agents: msg`Open a thread to see its agents.`,
  swarm: msg`Open an Antigravity thread to see its swarm board.`,
}

/** Rail keys: the rail stands upright, so Up and Down move along it; Left and Right still work as they did on the tab row. */
const RAIL_STEP: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }

/**
 * The panel's surfaces as a rail on its outer edge: an icon over a short word, the open one raised. A dot marks a
 * surface with something live, and its words are the surface's description in the rail. The open surface draws no
 * dot, since its own line of chrome already says what is live there; a screen reader still hears the words. Only
 * implemented surfaces are listed.
 */
function ToolsRailTabs({ value, live, attention, onChange, surfaces }: { readonly value: ToolSurfaceId; readonly live: Partial<Record<ToolSurfaceId, string>>
  /** The surfaces the rail lists: every one, less those behind an Owl feature that is off. */
  readonly surfaces: typeof TOOL_SURFACES[number][]
  /** Surfaces whose live news needs the user: their dot takes the attention colour and stays on the open surface too. */
  readonly attention: Partial<Record<ToolSurfaceId, boolean>>; readonly onChange: (surface: ToolSurfaceId) => void }): ReactNode {
  const { t, i18n } = useLingui()
  return <div className="tools-rail__tabs" role="tablist" aria-label={t({ message: 'Tools', comment: 'The panel beside a thread that holds its browser, terminal, files, changes and agents.' })} aria-orientation="vertical">
    {surfaces.map((surface, index) => <button key={surface.id} id={`tools-tab-${surface.id}`} type="button" role="tab" className="tools-rail__tab tt-focusable" data-surface={surface.id}
      aria-selected={value === surface.id} aria-controls={`tools-surface-${surface.id}`} tabIndex={value === surface.id ? 0 : -1}
      aria-label={SURFACE_NAMES[surface.id] ? i18n._(SURFACE_NAMES[surface.id]!) : undefined}
      aria-description={live[surface.id]} title={live[surface.id] ? `${surfaceName(surface.id)}: ${live[surface.id]}` : surfaceName(surface.id)}
      onClick={() => onChange(surface.id)} onKeyDown={event => {
        const step = RAIL_STEP[event.key]
        const next = event.key === 'Home' ? surfaces[0] : event.key === 'End' ? surfaces[surfaces.length - 1]
          : step ? surfaces[(index + step + surfaces.length) % surfaces.length] : undefined
        if (!next) return
        event.preventDefault()
        onChange(next.id)
        document.getElementById(`tools-tab-${next.id}`)?.focus()
      }}>
      {React.createElement(SURFACE_ICONS[surface.id], { size: 18, 'aria-hidden': true, className: 'tools-rail__icon' })}
      <span className="tools-rail__word">{surface.label}</span>
      {live[surface.id] && (value !== surface.id || attention[surface.id]) ? <span className="tools-rail__live" data-needs={attention[surface.id] || undefined} aria-hidden="true" /> : null}
    </button>)}
  </div>
}

/** What is live on each surface of one thread, in the words a screen reader hears for its dot. */
function useLiveSurfaces(store: ToolsPanelStore, thread: AgentThread | undefined, agentsThread: AgentThread | undefined, changed: { readonly count: number; readonly truncated: boolean } | null, changesOpen: boolean, cloudStore: CloudIphoneStore,
  /** The delegated threads below the Agents thread (ADR-0081; Owl only). */
  delegated?: { readonly needs: number; readonly working: number },
  /** Whether one of the thread's 3D models is being made (the Meshy plan's ticket 5). */
  modelMaking = false,
  /** How many Antigravity swarm members are working (ADR-0223). */
  swarmWorking = 0): Partial<Record<ToolSurfaceId, string>> {
  const { t } = useLingui()
  const tasks = useThreadBrowserTasks(store.browser, thread?.id ?? null)
  const cloudSession = useCloudSession(thread?.id ?? null, cloudStore)
  const live: Partial<Record<ToolSurfaceId, string>> = {}
  if (thread) {
    const threadTasks = tasks.filter(task => task.threadId === thread.id && !task.device)
    if (threadTasks.some(task => task.pendingAction !== null)) live.browser = t`A browser request is waiting for your answer`
    else if (threadTasks.some(task => task.status === 'working')) live.browser = t`A browser task is working`
    const phoneTasks = tasks.filter(task => task.threadId === thread.id && task.device === 'iphone')
    if (phoneTasks.some(task => task.pendingAction !== null)) live.iphone = t`A test iPhone request is waiting for your answer`
    else if (phoneTasks.some(task => task.status === 'working')) live.iphone = t`An agent is working on the test iPhone`
    else if (cloudSession?.status === 'asking') live.iphone = t`A cloud iPhone request is waiting for your answer`
    else if (cloudSession?.status === 'active' || cloudSession?.status === 'starting') live.iphone = t`A cloud iPhone session is running`
    if (modelMaking) live.models = t`A 3D model is being made`
    // Changes reads Git only while it is open. Elsewhere the working copy's own dirty mark is fresher.
    const dirty = thread.worktree?.status === 'ready' ? thread.worktree.dirty : undefined
    if (!changesOpen && dirty !== undefined) { if (dirty) live.changes = t`Has uncommitted changes` }
    else if (changed !== null && changed.count > 0) {
      // The count in the interface language, and in English as it always read: a plural's own # would group its digits.
      const count = changed.count, files = shownCount(count)
      live.changes = changed.truncated ? plural(count, { other: `${files}+ changed files` }) : plural(count, { one: `${files} changed file`, other: `${files} changed files` })
    }
  }
  const working = agentsThread?.subagentSummary?.working ?? 0
  const needs = delegated?.needs ?? 0, allWorking = working + (delegated?.working ?? 0)
  if (needs) live.agents = plural(needs, { one: 'A delegated thread needs you', other: '# delegated threads need you' })
  else if (allWorking > 0) live.agents = delegated?.working ? plural(allWorking, { other: '# working' }) : plural(working, { one: '# agent is working', other: '# agents are working' })
  if (swarmWorking > 0) live.swarm = plural(swarmWorking, { one: '# swarm member is working', other: '# swarm members are working' })
  return live
}

function useTransientStatus(): [string, (message: string) => void] {
  const [message, setMessage] = useState('')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])
  return [message, next => {
    if (timer.current) clearTimeout(timer.current)
    setMessage(next)
    timer.current = setTimeout(() => { setMessage(''); timer.current = null }, FEEDBACK_MS)
  }]
}

/**
 * The shared tools panel beside the thread panes. Agents follows the focused thread; the working-copy surfaces
 * follow the pin when set. The panel docks only while the panes keep a readable width; otherwise it overlays them.
 */
export function ToolsPanel({ focusedThreadId, state, command, onOpenBeside, files: filesBridge, gitChanges, terminal, browser, subagents, antigravitySwarm, terminalView, store: storeOverride, playerStore = browserPlayerStore, phoneStore = phonePlayerStore, cloudStore = cloudIphoneStore, cloudBridge = bridgeCloudIphone() }: ToolsPanelProps): ReactNode {
  const { t } = useLingui()
  const store = useToolsPanelStore(storeOverride)
  const chrome = useToolsPanelChrome(store)
  const { factory: viewFactory, failed: viewFailed } = useTerminalViewFactory(terminalView, chrome.open && chrome.surface === 'terminal')
  const bridge = filesBridge ?? bridgeFiles()
  const changesBridge = gitChanges ?? bridgeChanges()
  const terminalBridge = terminal ?? windowTerminalBridge()
  const browserBridge = browser ?? bridgeBrowser()
  const subagentsBridge = subagents ?? (window.sotto as { subagents?: SubagentsBridge } | undefined)?.subagents
  // showBrowserPreviews keeps its settings key (ADR-0020); in the player it decides whether a new page opens the player on its own.
  const autoShowBrowser = useOptionalAgents()?.showBrowserPreviews !== false
  // The quiet browser pane (ADR-0154; Owl) also opens Tools > Browser on its own while Tools is open.
  const quietBrowser = useOwlFeature('quiet-browser')
  // While delegation is on (ADR-0081), Agents follows the pin like every other surface, so a delegated thread opened
  // from the roster leaves Tools on the thread that delegated it.
  const delegationOn = useDelegationsEnabled()
  // Restarting stopped threads (ADR-0144; Owl only) takes babysitting away: the Pull request surface offers none.
  const babysitShown = !useRestartStopped()
  const target = toolsTarget(chrome, focusedThreadId, delegationOn)
  const thread = target === null ? undefined : state.host.threads.find(item => item.id === target)
  // A thread on a paired host reads its Files and Changes on that host (ADR-0025, October 5 amendment), through bridges
  // that leave out what needs the thread on this computer: reveal, the turn checkpoints and the watch.
  const hostFiles = useMemo(() => bridge && hostThreadFiles(bridge), [bridge])
  const hostChanges = useMemo(() => changesBridge && hostThreadChanges(changesBridge), [changesBridge])
  // Continue as a thread on a finished agent (#1028; Owl only): the agents Codex, Claude Code and Antigravity threads
  // report. Antigravity's child starts from a handover of its task and answer, as Claude Code's does (parity slice 7).
  const startsOn = useThreadStarts()
  const continueModels = thread ? hostForThread(state.host, thread).models : undefined
  const linkedFile = useSyncExternalStore(store.subscribe, () => thread ? store.linkedFile(thread.id) : null)
  const sourceRepository = thread?.worktree?.git?.isRepository === true, sourceBranch = thread?.worktree?.git?.branch ?? null
  const continuation = useMemo<AgentContinueOptions | undefined>(() => {
    if (!startsOn || !thread || !continueModels || !command || (thread.providerId !== 'codex' && thread.providerId !== 'claude' && thread.providerId !== 'antigravity') || thread.kind === 'watcher' || thread.kind === 'watcher-history') return undefined
    return { threadId: thread.id, threadTitle: thread.title, provider: thread.providerId, projectId: thread.projectId, remote: thread.remoteHost === true,
      where: thread.remoteHost ? thread.hostLabel ?? t({ message: 'The host', comment: 'Where a new thread runs, when the paired host has no name.' }) : t`This computer`, models: continueModels, sourceModelId: thread.modelId, command,
      ...(sourceRepository ? { sourceBranch: { currentBranch: sourceBranch } } : {}),
      workingCopyOptions: thread.remoteHost ? undefined : window.sotto?.agents?.workingCopyOptions }
  // The thread is read by the fields the form shows, so a publish that changes none of them keeps the form as it is.
  }, [startsOn, thread?.id, thread?.title, thread?.providerId, thread?.projectId, thread?.remoteHost, thread?.hostLabel, thread?.modelId, thread?.kind, continueModels, command, sourceRepository, sourceBranch, t])
  const filesFor = thread?.remoteHost ? hostFiles : bridge
  const peerCoordination = useMemo(() => command && thread && thread.owlet === undefined ? { state, command, onOpenBeside } : undefined, [command, thread, state, onOpenBeside])
  const changesFor = thread?.remoteHost ? hostChanges : changesBridge
  const workingCopyTarget = chrome.pinnedThreadId ?? focusedThreadId
  const workingCopyThread = state.host.threads.find(item => item.id === workingCopyTarget)
  const selectedThread = state.host.threads.find(item => item.id === focusedThreadId)
  const threadFiles = useThreadFiles(store.files, thread ? target : null)
  const threadChanges = useThreadChanges(store.changes, thread ? target : null)
  const workingCopyChanges = useThreadChanges(store.changes, workingCopyThread ? workingCopyTarget : null)
  const aside = useRef<HTMLElement>(null)
  const [available, setAvailable] = useState<number | null>(null)
  const [status, showStatus] = useTransientStatus()
  const open = chrome.open
  const app = useOptionalApp()
  // One platform for the whole panel: the app's, or the preload's where there is no app context, so a Mac never reads mod as Ctrl.
  const platform: SottoPlatform = app?.platform ?? (bridgePlatform() as SottoPlatform | undefined) ?? 'win32'
  const chord = changesChord(chosenThreadChord(app?.settings, 'changes'), app?.settings?.hotkey, platform)

  // The Changes shortcut (T3's `mod+d` until changed on Settings › Keyboard), unless the dictation hotkey has it: it opens the panel on Changes, and closes
  // the panel when Changes is what it shows. A terminal keeps its own Ctrl+D, and an open dialog keeps its keys.
  useEffect(() => {
    if (chord === null) return
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented || event.repeat || !chordMatches(event, chord, platform) || chordBelongsElsewhere(event.target)) return
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return
      event.preventDefault()
      const current = store.getSnapshot()
      if (current.open && current.surface === 'changes') {
        if (aside.current?.contains(document.activeElement)) focusToggle()
        store.requestToggleFocus()
        store.setOpen(false)
        return
      }
      store.setSurface('changes')
      store.setOpen(true)
      requestAnimationFrame(() => document.getElementById('tools-tab-changes')?.focus())
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [chord, platform, store])

  useLayoutEffect(() => {
    const parent = workspaceArea(aside.current)
    if (!open || !parent) return
    setAvailable(parent.clientWidth)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setAvailable(parent.clientWidth))
    observer.observe(parent)
    return () => observer.disconnect()
  }, [open])

  const measured = available !== null && available > 0 ? available : null
  const preferred = chrome.resized || measured === null ? chrome.width : Math.min(TOOLS_PANEL_MAX_WIDTH, Math.max(TOOLS_PANEL_MIN_WIDTH, measured * .56))
  const coversThread = !chrome.expanded && !chrome.resized && COVERING_SURFACES.has(chrome.surface) && measured !== null && measured - preferred < COVER_MIN_PANE_WIDTH
  const fills = chrome.expanded || coversThread
  // Keep mounted conversations (and their state) out of keyboard navigation while the tool fills the workspace.
  const covered = useRef<HTMLElement[]>([])
  useLayoutEffect(() => {
    if (!open || !fills) return
    const area = workspaceArea(aside.current)
    covered.current = area ? [...area.children].filter((element): element is HTMLElement => element instanceof HTMLElement && !element.contains(aside.current)) : []
    const previous = covered.current.map(element => element.inert)
    covered.current.forEach(element => { element.inert = true })
    return () => { covered.current.forEach((element, index) => { element.inert = previous[index] ?? false }); covered.current = [] }
  }, [open, fills])

  // Files, Changes and Agents read a paired host's thread on that host. Its browser and test iPhone stay on that machine,
  // so nothing here starts them for it; its terminal runs over SSH where that is on (ADR-0183; Owl only).
  const hostedTerminal = useOwlFeature('paired-host-terminal')
  // Tools › 3D models is part of the plugins Owl feature; with it off the rail does not list it, and a panel left on it
  // shows Files.
  const modelsOn = useOwlFeature('plugins')
  // Tools › Swarm is shown for Antigravity threads while the antigravity-swarm-board Owl feature is on (ADR-0223).
  const swarmBoardOn = useOwlFeature('antigravity-swarm-board')
  const swarmShown = swarmBoardOn && thread?.providerId === 'antigravity'
  const railSurfaces = useMemo(() => TOOL_SURFACES.filter(surface => (surface.id !== 'models' || modelsOn) && (surface.id !== 'swarm' || swarmShown)), [modelsOn, swarmShown])
  useEffect(() => { if (!modelsOn && chrome.surface === 'models') store.setSurface('files') }, [modelsOn, chrome.surface, store])
  useEffect(() => { if (!swarmShown && chrome.surface === 'swarm') store.setSurface('agents') }, [swarmShown, chrome.surface, store])
  const threadId = thread?.id
  const localThreadId = thread?.remoteHost ? undefined : thread?.id
  // Sotto's browser for a paired host's thread runs in that host's Chromium where both machines offer it (ADR-0198).
  const hostedBrowser = useOwlFeature('paired-host-browser'), quietPane = useOwlFeature('quiet-browser')
  const pairedHostBrowser = hostedBrowser && quietPane
  const browserHost = thread?.remoteHost && pairedHostBrowser ? threadHost(state, thread.id) : undefined
  const browserThreadId = thread?.remoteHost ? browserHost?.browser ? thread.id : undefined : thread?.id
  // Files lists the working folder on every surface, since the footer's path and its actions read it,
  // and refreshes when its own surface comes back.
  const onFiles = chrome.surface === 'files'
  useEffect(() => {
    if (open && threadId !== undefined && (onFiles || !store.files.thread(threadId))) store.files.activate(filesFor, threadId)
  }, [open, threadId, onFiles, filesFor, store])
  // Changes watches the working copy only while it is the visible surface. In the app it waits for settings, so its
  // first read already follows Hide whitespace changes rather than reading once each way on a cold start. Outside
  // the app (a panel rendered on its own) there are no settings to wait for.
  const diffSettingsKnown = app === null || app.settings !== null
  useEffect(() => {
    if (!open || threadId === undefined || chrome.surface !== 'changes' || !diffSettingsKnown) return
    store.changes.activate(changesFor, threadId)
    return () => store.changes.deactivate(changesFor)
  }, [open, threadId, chrome.surface, changesFor, store, diffSettingsKnown])
  // Terminal sessions live in main; showing the surface only lists them again.
  useEffect(() => {
    const terminalThread = hostedTerminal ? threadId : localThreadId
    if (open && terminalThread !== undefined && chrome.surface === 'terminal') void store.terminals.activate(terminalBridge, terminalThread)
  }, [open, localThreadId, threadId, hostedTerminal, chrome.surface, terminalBridge, store])
  useEffect(() => {
    if (open && localThreadId !== undefined && chrome.surface === 'iphone') void store.browser.activate(browserBridge, localThreadId)
    if (open && browserThreadId !== undefined && chrome.surface === 'browser') void store.browser.activate(browserBridge, browserThreadId)
  }, [open, localThreadId, browserThreadId, chrome.surface, browserBridge, store])

  // Opening moves keyboard focus to the rail's open surface, so keyboard users land where the toggle pointed.
  // An open nobody pressed for (Proactive panels) leaves focus where the user is typing.
  const wasOpen = useRef(open)
  useEffect(() => {
    if (open && !wasOpen.current && !store.takeQuietOpen()) document.getElementById(`tools-tab-${chrome.surface}`)?.focus()
    wasOpen.current = open
  }, [open, chrome.surface, store])
  useProactiveChanges(state, focusedThreadId, store)
  useBrowserOpensItself(quietBrowser && autoShowBrowser, focusedThreadId, store, aside)
  // Only the quiet pane lists the addresses a thread's browser opened this session; stable keeps none.
  useEffect(() => { store.browser.setRemembering(quietBrowser) }, [quietBrowser, store])

  const changedFiles = workingCopyChanges?.list.status === 'ready' ? { count: workingCopyChanges.list.files.length, truncated: workingCopyChanges.list.truncated } : null
  const agentsThread = delegationOn ? workingCopyThread : selectedThread
  const threads = state.host.threads
  const delegated = useMemo(() => delegationOn && agentsThread ? delegatedBelow(threads, agentsThread.id) : undefined, [delegationOn, agentsThread, threads])
  // While 3D models is the open surface, the list also looks again at whether the files are there.
  // A paired host's thread lists its 3D models from that host while it is connected and shows them here (the Meshy
  // plan's ticket 6, part 2); its list is read again when the host comes back.
  const modelsHost = workingCopyThread?.remoteHost ? state.connections?.find(item => item.hostId === workingCopyThread.hostId) : undefined
  const swarmHost = thread?.remoteHost ? state.connections?.find(item => item.hostId === thread.hostId) : undefined
  const swarmState = useSwarmBoard(store.swarm, swarmShown && thread ? thread.id : null)
  const threadModels = useModels3d(modelsOn && open, workingCopyThread && (!workingCopyThread.remoteHost || modelsHost?.models3d === true && modelsHost.connected) ? workingCopyThread.id : null, { watchFiles: chrome.surface === 'models' })
  const live = useLiveSurfaces(store, workingCopyThread, agentsThread, changedFiles, open && chrome.surface === 'changes', cloudStore, delegated,
    threadModels.models?.some(model => model.state === 'making') ?? false,
    swarmShown && (!thread?.remoteHost || swarmHost?.connected === true) ? effectiveSwarmWorkingCount(swarmState) : 0)
  const attention = useMemo(() => ({ agents: (delegated?.needs ?? 0) > 0 }), [delegated])
  // The roster's delegated threads open in the pane and keep Tools here, pinned to this roster's thread. A thread
  // delegated by an owlet is an ordinary thread, so opening it takes the window to Threads without pinning the owlet there.
  const rosterThreadId = thread?.id
  const rosterOwlet = thread?.owlet !== undefined
  const openFromRoster = useCallback((threadId: string): void => {
    if (!command || rosterThreadId === undefined) return
    if (rosterOwlet) {
      void command({ type: 'select-thread', threadId })
      app?.actions.navigate('threads')
      return
    }
    openDelegatedThread(command, threadId, rosterThreadId, store)
  }, [command, rosterThreadId, rosterOwlet, app, store])
  // The Agents thread's detached runs (ADR-0204), listed above its agents, and Stop for each through the host that runs the
  // thread, as its row under the last reply stops it.
  const agentsRuns = useShared(useMemo(() => thread?.backgroundWork?.filter(work => work.type === 'detached-run'), [thread?.backgroundWork]))
  const stopRun = useDetachedRunStop(command, thread?.id)
  const delegation = useMemo<DelegatedRosterSource | undefined>(() => delegationOn && command ? { state, shownThreadId: focusedThreadId, open: openFromRoster } : undefined,
    [delegationOn, command, state, focusedThreadId, openFromRoster])
  // Whether Browser here shows the focused thread's own page and that thread has a task the player could show:
  // the "Float the browser over the thread" control's own condition, computed once for the surface below.
  const browserTasks = useThreadBrowserTasks(store.browser, thread?.id ?? null)
  const focusedBrowser = useThreadBrowser(store.browser, focusedThreadId)

  const player = <>
    <BrowserPlayer state={state} focusedThreadId={focusedThreadId} bridge={browserBridge} store={store} autoShow={autoShowBrowser} playerStore={playerStore} />
    <PhonePlayer state={state} focusedThreadId={focusedThreadId} bridge={browserBridge} store={store} autoShow={autoShowBrowser} phoneStore={phoneStore} cloudStore={cloudStore} cloudBridge={cloudBridge} />
  </>
  const overlay = chrome.expanded || coversThread || (measured !== null && measured - preferred < TOOLS_PANEL_MIN_PANE_WIDTH)
  // The page wears how the panel stands: docked beside the panes or over them, and nothing while it is shut.
  useMark('tools', open ? overlay ? 'overlay' : 'docked' : null)
  if (!open) return player
  const width = chrome.expanded && measured !== null ? measured : coversThread && measured !== null ? measured : overlay && measured !== null ? Math.max(Math.min(preferred, measured - OVERLAY_GUTTER), Math.min(TOOLS_PANEL_MIN_WIDTH, measured)) : preferred
  const pinned = (chrome.surface !== 'agents' || delegationOn) && chrome.pinnedThreadId !== null
  const workspace = threadFiles?.workspace ?? threadChanges?.workspace ?? null
  const surfaceLabel = surfaceName(chrome.surface)
  const threadTitle = thread?.title ?? ''
  const folder = threadFiles?.workspace?.workingDirectory ?? threadChanges?.workspace?.workingDirectory ?? ''
  const reveal = revealLabel(platform)
  // The name this computer saved a paired host under, for the footer's "on forge".
  const hostName = thread?.remoteHost ? state.connections?.find(item => item.hostId === thread.hostId)?.name ?? thread.hostLabel : undefined

  // Focus moves before the panel unmounts, so closing never leaves keyboard focus on the page.
  const close = (): void => {
    covered.current.forEach(element => { element.inert = false })
    if (aside.current?.contains(document.activeElement)) focusToggle()
    store.requestToggleFocus()
    store.setOpen(false)
  }
  // Never offered while Tools is pinned elsewhere: that thread has no player here to float back to (the pin,
  // not this thread, owns what Browser shows), and the control never pins on its own way back either.
  // Offered only while the player has a page to take: the same task and page the player itself would show.
  const floatTask = thread !== undefined ? playerTask(browserTasks, thread.id) : undefined
  const canFloat = chrome.surface === 'browser' && thread !== undefined && thread.id === focusedThreadId && floatTask !== undefined && playerHasPage(floatTask, focusedBrowser, quietBrowser)
  const floatBrowser = (): void => {
    if (!thread) return
    close()
    playerStore.restore(thread.id)
  }
  const pathAction = (action: PathAction, path: string): void => {
    if (!thread) return
    void store.files.pathAction(filesFor, thread.id, action, path).then(result => {
      if (action === 'copyPath') showStatus(result.ok ? t`Path copied` : t`Could not copy the path`)
      else if (!result.ok) showStatus(t`Could not open the folder`)
    })
  }
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape' && overlay && !event.defaultPrevented) { event.preventDefault(); if (chrome.expanded) store.setExpanded(false); else close() }
  }
  const startResize = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    const startX = event.clientX
    const startWidth = width
    handle.setPointerCapture?.(event.pointerId)
    const move = (next: globalThis.PointerEvent): void => store.setWidth(startWidth + startX - next.clientX)
    const end = (): void => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', end); handle.removeEventListener('pointercancel', end) }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
  }
  const resizeKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const next = event.key === 'ArrowLeft' ? width + RESIZE_STEP : event.key === 'ArrowRight' ? width - RESIZE_STEP
      : event.key === 'Home' ? TOOLS_PANEL_MIN_WIDTH : event.key === 'End' ? TOOLS_PANEL_MAX_WIDTH : null
    if (next === null) return
    event.preventDefault()
    store.setWidth(next)
  }

  let body: ReactNode
  if (target === null) body = <><ToolsChrome title={surfaceLabel} /><div className="files-problem files-problem--root" role="status"><strong>{i18n._(NO_THREAD[chrome.surface])}</strong></div></>
  else if (!thread) body = <><ToolsChrome title={surfaceLabel} /><div className="files-problem files-problem--root" role="status"><strong>{!pinned ? t`The selected thread is no longer listed.` : t`The pinned thread is no longer listed.`}</strong>
    {pinned ? <button type="button" className="files-link tt-focusable" onClick={() => { document.getElementById(`tools-tab-${chrome.surface}`)?.focus(); store.unpin() }}>{t`Unpin`}</button> : null}</div></>
  // The pull request is read and acted on by the thread's own host, so it works for a thread on a paired host too.
  // Babysit pull request is offered where the thread's host babysits (ADR-0061 decision 11), naming the agent as the transcript does.
  else if (chrome.surface === 'pull-request') body = <PullRequestSurface key={thread.id} thread={thread} command={command} onStatus={showStatus}
    // Changes compares against the pull request's own target branch, by the ref that stands for it in this working copy;
    // one it does not have is asked for by name, and Changes says it is not a branch here rather than compare another.
    onReviewChanges={baseBranch => { void readPullRequestBase(window.sotto?.agents?.gitRefs, thread.id, baseBranch).then(base => store.showBranchChanges(changesFor, thread.id, base ?? baseBranch)) }}
    babysit={babysitShown && offersBabysitting(state.host.clientHosts, thread) ? { agent: resolveModel(hostForThread(state.host, thread).models, thread.modelId)?.provider
      ?? (thread.providerId ? PROVIDER_LABELS[thread.providerId] : t({ message: 'the agent', comment: 'Stands in for the provider\'s name, as in "Started by the agent".' })) } : undefined} />
  // Files, Changes and Agents are read from a paired host; its browser and test iPhone are on that machine, and so is its terminal off Owl.
  // An older host, or one whose own Owl answers leave its browser out, keeps saying the browser is there and how to bring it here.
  else if (thread.remoteHost && chrome.surface === 'browser' && pairedHostBrowser && !browserHost?.browser) body = <><ToolsChrome title={surfaceLabel} /><div className="files-problem files-problem--root" role="status">
    <strong>{t`Browser is on the host machine.`}</strong><p className="tt-paragraph">{hostName !== undefined ? t({ message: `Update Sotto on ${hostName} in Settings > Hosts & phones to use it here.`, comment: '{hostName} is the name of a paired host, as in forge.' })
      : t`Update Sotto on the host in Settings > Hosts & phones to use it here.`}</p></div></>
  // A host thread's 3D models show here while its host is connected; an older host's, or one without plugins, are on that
  // machine (Bug Bot on #2617, N2: a current host with plugins off offers none either, so it is not told to update). A host that is
  // away is said to be first, since what it can show is known only from a connection.
  else if (thread.remoteHost && chrome.surface === 'models' && modelsOn && modelsHost?.connected !== true) body = <><ToolsChrome title={surfaceLabel} /><div className="files-problem files-problem--root" role="status">
    <strong>{hostName !== undefined ? t({ message: `${hostName} isn’t connected`, comment: '{hostName} is the name of a paired host, as in forge.' }) : t`The host isn’t connected`}</strong><p className="tt-paragraph">{t`Its 3D models show here again once it is.`}</p></div></>
  else if (thread.remoteHost && chrome.surface === 'models' && modelsOn && modelsHost?.models3d !== true) body = <><ToolsChrome title={surfaceLabel} /><div className="files-problem files-problem--root" role="status">
    <strong>{t`This host does not show its 3D models here.`}</strong><p className="tt-paragraph">{hostName !== undefined ? t({ message: `The Sotto on ${hostName} is an older one, or one without plugins. Its 3D models stay in its threads’ folders there.`, comment: '{hostName} is the name of a paired host, as in forge.' })
      : t`The Sotto on the host is an older one, or one without plugins. Its 3D models stay in its threads’ folders there.`}</p></div></>
  else if (thread.remoteHost && chrome.surface === 'swarm' && swarmBoardOn && swarmHost?.connected !== true) body = <><ToolsChrome title={surfaceLabel} /><div className="files-problem files-problem--root" role="status">
    <strong>{hostName !== undefined ? t({ message: `${hostName} isn’t connected`, comment: '{hostName} is the name of a paired host, as in forge.' }) : t`The host isn’t connected`}</strong><p className="tt-paragraph">{t`Its swarm board shows here again once it is.`}</p></div></>
  else if (thread.remoteHost && chrome.surface === 'swarm' && swarmBoardOn && swarmHost?.swarmBoard !== true) body = <><ToolsChrome title={surfaceLabel} /><div className="files-problem files-problem--root" role="status">
    <strong>{t`This host does not show its swarm board here.`}</strong><p className="tt-paragraph">{hostName !== undefined ? t({ message: `Update Sotto on ${hostName} in Settings > Hosts & phones to view its swarm boards here.`, comment: '{hostName} is the name of a paired host, as in forge.' })
      : t`Update Sotto on the host in Settings > Hosts & phones to view its swarm boards here.`}</p></div></>
  else if (chrome.surface === 'swarm' && swarmShown) body = <SwarmSurface key={thread.id} threadId={thread.id} store={store.swarm} bridge={antigravitySwarm}
    activitySignal={`${thread.status}:${thread.lastTurn?.id ?? ''}:${thread.activities?.length ?? 0}`} />
  else if (thread.remoteHost && (chrome.surface === 'terminal' && !hostedTerminal || chrome.surface === 'browser' && !browserHost?.browser || chrome.surface === 'iphone')) body = <><ToolsChrome title={surfaceLabel} /><div className="files-problem files-problem--root" role="status"><strong>{t({ message: `${surfaceLabel} is on the host machine.`, comment: '{surfaceLabel} is a Tools surface\'s name, as in Terminal.' })}</strong><p className="tt-paragraph">{t`Use this tool on the host. Replies and permission answers remain available here.`}</p></div></>
  // A paired host pushes no roster changes: its thread's agent counts moving in the shell read the roster again.
  else if (chrome.surface === 'agents') body = <AgentsSurface key={thread.id} threadId={thread.id} store={store.subagents} bridge={subagentsBridge}
    rosterSignal={thread.remoteHost ? JSON.stringify(thread.subagentSummary ?? null) : undefined} continuation={continuation} delegation={delegation}
    peerCoordination={peerCoordination}
    runs={agentsRuns} stopRun={command ? stopRun : undefined} />
  else if (chrome.surface === 'models' && modelsOn) body = <ModelsSurface key={thread.id} list={threadModels}
    onShowFile={path => { store.closeLinkedFile(thread.id); store.files.showFile(filesFor, thread.id, path); store.setSurface('files'); requestAnimationFrame(() => document.getElementById('tools-tab-files')?.focus()) }} />
  else if (chrome.surface === 'iphone') body = <IPhoneSurface key={thread.id} threadId={thread.id} store={store.browser} bridge={browserBridge} phoneStore={phoneStore} cloudStore={cloudStore} cloudBridge={cloudBridge} />
  else if (chrome.surface === 'browser') body = <BrowserSurface key={thread.id} threadId={thread.id} store={store.browser} bridge={browserBridge} onStatus={showStatus} onFloat={canFloat ? floatBrowser : undefined} host={browserHost} />
  else if (chrome.surface === 'terminal') body = <TerminalSurface key={thread.id} threadId={thread.id} store={store.terminals} bridge={terminalBridge} viewFactory={viewFactory} viewFailed={viewFailed} machine={hostName} />
  // A paired host pushes no change events: the Changes bridge for its thread asks it on a timer while Changes shows it.
  else if (chrome.surface === 'changes') body = <ChangesSurface key={thread.id} threadId={thread.id} store={store.changes} bridge={changesFor} platform={platform} onStatus={showStatus}
    onOpenFile={path => { store.closeLinkedFile(thread.id); store.files.showFile(filesFor, thread.id, path); store.setSurface('files'); requestAnimationFrame(() => document.getElementById('tools-tab-files')?.focus()) }} />
  else body = <FilesSurface key={thread.id} threadId={thread.id} store={store.files} bridge={filesFor} platform={platform} onPathAction={pathAction} linkedFile={linkedFile} host={hostName}
    onCloseLinkedFile={() => { store.closeLinkedFile(thread.id); focusLinkOpener(() => document.getElementById('tools-tab-files')?.focus()) }} />

  // The rail comes first in the reading order (surfaces, then the panel's own buttons), then the surface's line
  // of chrome, its work and the working-copy footer; CSS draws the rail on the panel's outer edge.
  // A region F6 visits after the panes while it is open (ADR-0164).
  return <>{player}<aside ref={aside} id={TOOLS_PANEL_ID} className="tools-panel" data-part={modPart('tools')} data-region="tools" aria-label={t({ message: 'Tools', comment: 'The panel beside a thread that holds its browser, terminal, files, changes and agents.' })} data-mode={overlay ? 'overlay' : 'docked'} data-expanded={chrome.expanded || undefined}
    style={{ '--tools-width': `${Math.round(width)}px` } as React.CSSProperties} onKeyDown={onKeyDown}>
    <div className="tools-panel__sheet">
      <div className="tools-panel__resize" role="separator" aria-orientation="vertical" aria-label={t`Resize tools panel`} tabIndex={chrome.expanded ? -1 : 0}
        aria-valuemin={TOOLS_PANEL_MIN_WIDTH} aria-valuemax={TOOLS_PANEL_MAX_WIDTH} aria-valuenow={Math.round(width)}
        onPointerDown={startResize} onKeyDown={resizeKey} />
      <div className="tools-rail">
        <ToolsRailTabs value={chrome.surface} live={live} attention={attention} surfaces={railSurfaces} onChange={surface => store.setSurface(surface)} />
        <div className="tools-rail__foot">
          {thread && (chrome.surface !== 'agents' || delegationOn) ? <button type="button" className="files-icon tt-focusable" aria-pressed={pinned} aria-label={pinned ? t({ message: `Unpin from ${threadTitle}`, comment: '{threadTitle} is a thread\'s title.' }) : t({ message: `Pin to ${threadTitle}`, comment: '{threadTitle} is a thread\'s title.' })} title={pinned ? t({ message: `Unpin from ${threadTitle}`, comment: '{threadTitle} is a thread\'s title.' }) : t`Pin to this thread`} onClick={() => pinned ? store.unpin() : store.pin(thread.id)}>{pinned ? <PinOff size={16} aria-hidden="true" /> : <Pin size={16} aria-hidden="true" />}</button> : null}
          {/* Changes and the Pull request surface already fill a workspace too narrow to share, so expanding would change nothing. */}
          {coversThread ? null : <button type="button" className="files-icon tt-focusable" aria-label={chrome.expanded ? t`Restore tools panel` : t`Expand tools panel`} title={chrome.expanded ? t({ message: 'Restore', comment: 'Returns the expanded tools panel to its width.' }) : t`Expand to fill the workspace`} aria-pressed={chrome.expanded} onClick={() => store.setExpanded(!chrome.expanded)}>{chrome.expanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}</button>}
          <button type="button" className="files-icon tt-focusable" aria-label={t`Close tools panel`} title={t({ message: 'Close', comment: 'Closes the tools panel.' })} onClick={close}><X size={16} aria-hidden="true" /></button>
        </div>
      </div>
      <div className="tools-panel__main">
        <div className="tools-panel__body" id={`tools-surface-${chrome.surface}`} role="tabpanel" aria-labelledby={`tools-tab-${chrome.surface}`}>{body}</div>
        {thread ? <footer className="tools-panel__foot" title={`${thread.title}${workspace ? ` · ${workspace.workingDirectory}` : ''}`}>
          <WorkingCopyLine thread={thread} project={state.host.projects.find(item => item.id === thread.projectId)} knownBranch={threadChanges?.list.status === 'ready' ? threadChanges.list.branch ?? undefined : undefined} host={hostName} />
          <span className={pinned ? 'tools-panel__pinned-owner' : 'tools-panel__accessible'}>{pinned ? <Pin size={12} aria-hidden="true" /> : null}<span className="tools-panel__thread-title">{thread.title}</span>{pinned ? <span className="tools-panel__tag">{t({ message: 'Pinned', comment: 'Tools stays on this thread.' })}</span> : null}</span>
          {workspace ? <span className="tools-panel__foot-actions">
            <span className="tools-panel__path-text tools-panel__accessible" title={workspace.workingDirectory}>{workspace.workingDirectory}</span>
            <button type="button" className="files-icon files-icon--small tt-focusable" aria-label={t`Copy working folder path`} title={t({ message: `Copy path: ${folder}`, comment: '{folder} is a folder path.' })} onClick={() => pathAction('copyPath', '')}><Copy size={14} aria-hidden="true" /></button>
            {/* A paired host's folder is on that machine, so there is nothing to show here. */}
            {filesFor?.reveal ? <button type="button" className="files-icon files-icon--small tt-focusable" aria-label={t({ message: `${reveal}: working folder`, comment: '{reveal} is "Show in File Explorer" or the like.' })} title={t({ message: `${reveal}: ${folder}`, comment: '{reveal} is "Show in File Explorer" or the like; {folder} is a folder path.' })} onClick={() => pathAction('reveal', '')}><FolderOutput size={14} aria-hidden="true" /></button> : null}
          </span> : null}
        </footer> : null}
        <p className="tools-panel__status" role="status" aria-live="polite">{status}</p>
      </div>
    </div>
  </aside></>
}
