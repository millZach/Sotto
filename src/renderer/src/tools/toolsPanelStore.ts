import { createContext, useContext, useSyncExternalStore } from 'react'
import { t } from '@lingui/core/macro'
import type { BrowserPage, BrowserTask, BrowserBridge } from '../../../shared/browser'
import type { GitChangesBridge } from '../../../shared/gitChanges'
import { BrowserStore } from './browserStore'
import { ChangesStore } from './changesStore'
import { FilesBrowserStore } from './filesBrowser'
import type { LinkedFile } from './linkedFile'
import { TerminalStore } from './terminalStore'
import { SubagentsStore } from './subagentsStore'
import { SwarmBoardStore } from './swarmBoardStore'

/** Surfaces that actually work. Later tools append here; nothing is listed before it exists. */
/** Pull request's word on the rail is T3's short one, the one its Git action says (Create PR, View PR); the tile is too narrow for two words. */
export const TOOL_SURFACES = [
  { id: 'browser', get label(): string { return t({ message: 'Browser', comment: 'The Tools surface that shows a thread\'s browser pages.' }) } },
  { id: 'iphone', label: 'iPhone' },
  // Listed only while the plugins Owl feature is on (the Meshy plan's ticket 5). Its word on the rail is short, as PR's is;
  // its name is 3D models.
  { id: 'models', get label(): string { return t({ message: '3D', comment: 'Short for 3D models: the Tools surface\'s word on the narrow rail.' }) } },
  { id: 'terminal', get label(): string { return t({ message: 'Terminal', comment: 'A terminal\'s name, and the Tools surface that holds a thread\'s terminals.' }) } },
  { id: 'files', get label(): string { return t({ message: 'Files', comment: 'The Tools surface that shows a thread\'s working folder.' }) } },
  { id: 'changes', get label(): string { return t({ message: 'Changes', comment: 'The Tools surface that shows a thread\'s changed files.' }) } },
  { id: 'pull-request', get label(): string { return t({ message: 'PR', comment: 'Short for pull request: the Tools surface\'s word on the narrow rail.' }) } },
  { id: 'agents', get label(): string { return t({ message: 'Agents', comment: 'The subagents a provider reports for a thread.' }) } },
  // Listed only for Antigravity threads while the antigravity-swarm-board Owl feature is on (ADR-0223).
  { id: 'swarm', get label(): string { return t({ message: 'Swarm', comment: 'Short for Swarm board: the Tools surface showing an Antigravity thread\'s native /swarm.' }) } },
] as const
export type ToolSurfaceId = typeof TOOL_SURFACES[number]['id']

const TOOLS_PANEL_DEFAULT_WIDTH = 600
export const TOOLS_PANEL_MIN_WIDTH = 380
export const TOOLS_PANEL_MAX_WIDTH = 1200
/** The panel docks beside the panes only while they keep at least this much width; otherwise it overlays them. */
export const TOOLS_PANEL_MIN_PANE_WIDTH = 320

/**
 * Why `showBrowserPage` did or did not open Tools on the page: opened it, the click was on a pane that is not
 * focused, or the panel is pinned to a different thread than the page's own.
 */
export type ShowBrowserPageResult = 'opened' | 'unfocused' | 'pinned-elsewhere'

export interface ToolsPanelChrome {
  readonly open: boolean
  readonly surface: ToolSurfaceId
  /** Sotto thread ID held for working-copy surfaces; Agents follows the focused thread unless delegation is on. */
  readonly pinnedThreadId: string | null
  readonly width: number
  readonly resized: boolean
  readonly expanded: boolean
}

function clampPanelWidth(width: number): number {
  return Math.round(Math.min(TOOLS_PANEL_MAX_WIDTH, Math.max(TOOLS_PANEL_MIN_WIDTH, width)))
}

/** How long a closed panel keeps asking for its toggle to take focus, for a toggle re-mounted by the layout change. */
const TOGGLE_FOCUS_RETURN_MS = 1_500

/** The per-thread surface stores a room's tools panel can share so one subscription serves every room. */
export type ToolsSurfaceStores = Pick<ToolsPanelStore, 'files' | 'changes' | 'terminals' | 'browser' | 'subagents' | 'swarm'>

/** The shared tools panel for this session: its chrome plus each thread's retained browsing and review. */
export class ToolsPanelStore {
  readonly files: FilesBrowserStore
  readonly changes: ChangesStore
  readonly terminals: TerminalStore
  readonly browser: BrowserStore
  readonly subagents: SubagentsStore
  readonly swarm: SwarmBoardStore
  private chrome: ToolsPanelChrome = { open: false, surface: 'files', pinnedThreadId: null, width: TOOLS_PANEL_DEFAULT_WIDTH, resized: false, expanded: false }
  private readonly listeners = new Set<() => void>()
  private focusReturnUntil = 0
  private quietOpen = false
  private readonly linkedFiles = new Map<string, LinkedFile>()
  private linkedRevision = 0

  constructor(shared?: ToolsSurfaceStores) {
    this.files = shared?.files ?? new FilesBrowserStore()
    this.changes = shared?.changes ?? new ChangesStore()
    this.terminals = shared?.terminals ?? new TerminalStore()
    this.browser = shared?.browser ?? new BrowserStore()
    this.subagents = shared?.subagents ?? new SubagentsStore()
    this.swarm = shared?.swarm ?? new SwarmBoardStore()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  getSnapshot = (): ToolsPanelChrome => this.chrome

  setOpen(open: boolean): void { if (!open) this.quietOpen = false; this.update({ open, ...(!open ? { expanded: false } : {}) }) }
  toggle(): void { this.setOpen(!this.chrome.open) }
  setSurface(surface: ToolSurfaceId): void { this.update({ surface }) }
  setExpanded(expanded: boolean): void { this.update({ expanded, open: true }) }
  pin(threadId: string): void { this.update({ pinnedThreadId: threadId }) }
  unpin(): void { this.update({ pinnedThreadId: null }) }
  setWidth(width: number): void { this.update({ width: clampPanelWidth(width), resized: true }) }

  /**
   * Shows a page main just opened for a thread's own pane. The page is adopted either way, so Tools > Browser has
   * it once the user gets there; the panel itself only opens on Browser when the click came from the *focused*
   * pane (a link in an unfocused split pane must never pull the focused thread's Browser open, #331) and the panel
   * is not pinned to a different thread. When it does not open, the two reasons need their own words: an
   * unfocused pane's click never touched Tools at all, but a pin means the page opened right here and Tools is
   * merely looking elsewhere.
   */
  showBrowserPage(page: BrowserPage, focused: boolean): ShowBrowserPageResult {
    this.browser.adopt(page)
    if (!focused) return 'unfocused'
    const pinned = this.chrome.pinnedThreadId
    if (pinned !== null && pinned !== page.workspace.threadId) return 'pinned-elsewhere'
    this.update({ open: true, surface: 'browser' })
    return 'opened'
  }

  /**
   * Proactive panels: opens Changes after a large turn of `threadId`. Only a closed panel opens, and only when it
   * is not pinned to another thread; the open is quiet, so keyboard focus stays where the user left it. The answer
   * says whether it opened.
   */
  showChangesProactively(threadId: string): boolean {
    const pinned = this.chrome.pinnedThreadId
    if (this.chrome.open || (pinned !== null && pinned !== threadId)) return false
    this.quietOpen = true
    this.update({ open: true, surface: 'changes' })
    return true
  }
  /** Whether the open that just happened was a quiet one, which leaves focus alone; asking clears it. */
  takeQuietOpen(): boolean { const quiet = this.quietOpen; this.quietOpen = false; return quiet }

  /**
   * Moves a task's page into Tools > Browser: what the player's own "Move into Tools" button asks for. It never
   * pins (only the rail's own pin control pins, ADR-0020's September 25 player amendment); the player shows only
   * the focused thread's task, so Tools already follows it there once unpinned.
   */
  async showBrowserTask(task: BrowserTask, bridge: BrowserBridge | undefined): Promise<boolean> {
    await this.browser.activate(bridge, task.threadId)
    if (!this.browser.thread(task.threadId)?.pages.some(page => page.id === task.pageId && page.workspace.workspaceId === task.workspaceId)) return false
    this.browser.select(task.threadId, task.pageId)
    this.update({ open: true, surface: 'browser' })
    return true
  }

  /**
   * Opens Tools > Browser on a page main just opened for a thread, as a press that names that thread asks: a link in a
   * thread opened beside Watcher, whose room has no Tools of its own, so the window goes to Threads to show it. A
   * panel pinned to another thread is pinned to this one instead.
   */
  showBrowserPageOf(page: BrowserPage): void {
    this.browser.adopt(page)
    const pinned = this.chrome.pinnedThreadId
    const threadId = page.workspace.threadId
    this.update({ open: true, surface: 'browser', ...(pinned !== null && pinned !== threadId ? { pinnedThreadId: threadId } : {}) })
  }

  /**
   * Opens the Pull request surface for a thread, as the pull request badge under its composer asks. A panel
   * pinned to another thread is pinned to this one instead, since the press names this thread's pull request.
   */
  /**
   * Opens Changes on a thread's branch against `base`, as Review in Changes asks from the Pull request surface with the
   * ref that stands for the pull request's target branch; null is the base Sotto works out.
   */
  showBranchChanges(bridge: GitChangesBridge | undefined, threadId: string, base: string | null = null): void {
    this.changes.activate(bridge, threadId)
    this.changes.setScope(bridge, threadId, { kind: 'branch', base })
    this.update({ open: true, surface: 'changes' })
  }
  showPullRequest(threadId: string): void {
    const pinned = this.chrome.pinnedThreadId
    this.update({ open: true, surface: 'pull-request', ...(pinned !== null && pinned !== threadId ? { pinnedThreadId: threadId } : {}) })
  }

  /**
   * Opens Tools > iPhone for the thread whose phone the player shows, as its **Show in Tools** asks. A panel pinned
   * to another thread is pinned to this one instead, since the press names this thread's phone.
   */
  showPhone(threadId: string): void {
    const pinned = this.chrome.pinnedThreadId
    this.update({ open: true, surface: 'iphone', ...(pinned !== null && pinned !== threadId ? { pinnedThreadId: threadId } : {}) })
  }

  /** Opens Tools › Swarm for an Antigravity thread (ADR-0223). */
  showSwarm(threadId: string): void {
    const pinned = this.chrome.pinnedThreadId
    this.update({ open: true, surface: 'swarm', ...(pinned !== null && pinned !== threadId ? { pinnedThreadId: threadId } : {}) })
  }

  /**
   * Opens a Markdown file a thread's message linked in Tools > Files (ADR-0120, November 3 amendment). The press names this
   * thread, so a panel pinned to another one, or following another pane, is pinned to it instead.
   */
  showLinkedFile(threadId: string, path: string, focused = true): void {
    this.linkedFiles.set(threadId, { threadId, path, revision: ++this.linkedRevision })
    const pinned = this.chrome.pinnedThreadId
    const moves = pinned === null ? !focused : pinned !== threadId
    // The file takes focus itself, so that the keyboard reads it, rather than the rail's tile.
    if (!this.chrome.open) this.quietOpen = true
    this.update({ open: true, surface: 'files', ...(moves ? { pinnedThreadId: threadId } : {}) })
    this.notify()
  }
  /**
   * Opens Files on a thread's own tree, for a link to a file in its folder on a paired host (ADR-0120, November 12
   * amendment): a linked file shown alone gives way to it, and the panel moves to the thread as it does for one.
   */
  showThreadFiles(threadId: string, focused = true): void {
    this.linkedFiles.delete(threadId)
    const pinned = this.chrome.pinnedThreadId
    const moves = pinned === null ? !focused : pinned !== threadId
    this.update({ open: true, surface: 'files', ...(moves ? { pinnedThreadId: threadId } : {}) })
    this.notify()
  }
  linkedFile(threadId: string): LinkedFile | null { return this.linkedFiles.get(threadId) ?? null }
  closeLinkedFile(threadId: string): void { if (this.linkedFiles.delete(threadId)) this.notify() }

  /** Closing moved focus to the toggle; a toggle mounted shortly after (the panes re-laid out) takes it if nothing else has. */
  requestToggleFocus(now = Date.now()): void { this.focusReturnUntil = now + TOGGLE_FOCUS_RETURN_MS }
  togglePendingFocus(now = Date.now()): boolean { return !this.chrome.open && now < this.focusReturnUntil }
  clearToggleFocus(): void { this.focusReturnUntil = 0 }

  private update(patch: Partial<ToolsPanelChrome>): void {
    const next = { ...this.chrome, ...patch }
    if ((Object.keys(patch) as (keyof ToolsPanelChrome)[]).every(key => next[key] === this.chrome[key])) return
    this.chrome = next
    this.notify()
  }

  private notify(): void { for (const listener of [...this.listeners]) listener() }
}

/** In-session singleton for the Threads room: leaving the page or changing focus keeps the panel and its browsing. */
export const toolsPanelStore = new ToolsPanelStore()

/**
 * In-session singleton for the Owlets room (ADR-0213): shares the underlying per-thread resource stores with Threads so
 * subscriptions and terminal/browser state are never duplicated, while keeping its own open, surface and pin chrome so a
 * pin in one room never leaks into the other.
 */
export const owletsToolsPanelStore = new ToolsPanelStore(toolsPanelStore)

/** The tools panel store for the current room (Threads by default; Owlets provides `owletsToolsPanelStore`). */
export const ToolsPanelStoreContext = createContext<ToolsPanelStore>(toolsPanelStore)

export function useToolsPanelStore(store?: ToolsPanelStore): ToolsPanelStore {
  const current = useContext(ToolsPanelStoreContext)
  return store ?? current
}

export function useToolsPanelChrome(store?: ToolsPanelStore): ToolsPanelChrome {
  const active = useToolsPanelStore(store)
  return useSyncExternalStore(active.subscribe, active.getSnapshot)
}

/**
 * Agents belongs to the focused thread; the other surfaces share a pinned working copy. While delegation is on
 * (`agentsFollowPin`, ADR-0081), Agents follows the pin too, so a delegated thread opened from its roster leaves Tools on
 * the thread that delegated it.
 */
export function toolsTarget(chrome: ToolsPanelChrome, focusedThreadId: string | null, agentsFollowPin = false): string | null {
  return chrome.surface === 'agents' && !agentsFollowPin ? focusedThreadId : chrome.pinnedThreadId ?? focusedThreadId
}
