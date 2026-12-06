import { modPart } from '../../../shared/modParts'
import React, { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ThreadWordQuotesContext, useThreadWordQuote, type ThreadWords } from './useThreadWords'
import { threadWordHit, type ThreadWordMatch } from '../../../shared/threadWords'
import { createPortal } from 'react-dom'
import { plural } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { AlarmClock, AlarmClockOff, AppWindow, Archive, ArchiveRestore, ArrowUp, ChevronRight, Columns2, Folder, FolderGit2, Gauge, GitBranch, Hourglass, SquarePen } from 'lucide-react'
import { AGENT_DISMISS_FAILURES_MAX, isThreadBusy, type AgentState, type AgentThread } from '../../../shared/agents'
import type { SottoPlatform } from '../../../shared/platform'
import { useOptionalApp } from '../state/AppContext'
import { claimedThreadChord, fixedKeyFree, threadChordLabel, threadChordPressed, type ThreadChordLabel } from './threadShortcuts'
import { countWorkingThreads, WORKING_THREADS_CAUTION, WORKING_THREADS_QUIET_MAX, workingThreadsLead } from '../../../shared/workingThreads'
import { ProviderMark } from './ProviderMark'
import { ThreadNameField } from './ThreadName'
import { describeWorkingCopy, useSettleThread } from './ThreadWorkingCopy'
import { useSidebarSize } from './sidebarSize'
import type { AgentConnection } from './AgentContext'
import { ProjectSettleAction, SidebarFrame } from './SidebarFrame'
import { groupByStatus, holdSettledRows, SETTLED_SHELF_PAGE, settledShelfRows, settledWords, snoozedShelfRows, type NeedsYouEntry, type SettledShelfRow, type StatusGroupName, rowStatus, unseenFailures, workingLabel, type ProjectFolder, type ThreadRow, type WorkspaceOrganization } from './threadFacts'
import { restartRowWords } from './restartWords'
import { THREAD_DRAG_TYPE } from './splitLayout'
import { HostBadge, hostIdOf, listedHosts, type ListedHost } from './HostBadge'
import { MainCheckoutLine } from './MainCheckoutLine'
import { useMainCheckoutLines } from './mainCheckoutLine.logic'
import { projectWorkingCopyDefaultKey } from '../../../shared/clientIdentity'
import type { ProjectMainCheckout } from '../../../shared/mainCheckout'
import { useInterfaceLanguageState } from '../state/interfaceLanguage'
import { useWatchActions, useWatchedThread, useWatchedThreadIds } from '../watcher/watcherRoom'
import { WATCHED_BY_WATCHER, WatchedBadge, WatcherOwl } from '../watcher/WatcherOwl'
import { WatchRowToggle } from '../watcher/WatchControls'
import { shownCount } from '../state/interfaceNumbers'
import { entryFailure, NeedsYouCard, NeedsYouQueue, popWords } from './NeedsYouQueue'
import { useOwlFeature } from '../state/owlFeature'
import { RestartBands, useRestartStopped } from './RestartStopped'
import { SwarmAngles, swarmAnglesByLead } from './SwarmAngles'
import type { PaneMenuItem } from './PaneMenu'
import { RowMenu, rowMenuPlace, rowMenuPressed, type RowMenuPlace } from './RowMenu'
import { menuKeys, rowOffers, threadKeyDown, useThreadMenu } from './threadMenu'
import { useRailFocusName } from './RailFocusName'
import { RailTile } from './RailTile'
import { listControls, ROVING_GROUP, ROVING_KEY, ROVING_TOGGLE, ROW_ACTIONS, useRovingList } from './rovingList'
import { useSettleGaps, type HeldGap } from './settleGap'
import { SettleToast } from './SettleToast'
import { useWordCut } from './wordCut'
import './workingThreadsLine.css'
import { snoozeThread, SnoozeUntil, useSnoozeMenu, useThreadSnoozes, wakeWords } from './threadSnooze'

export { useAddProject } from './addProject'

type Command = AgentConnection['command']
type Section = 'open' | 'snoozed' | 'settled'
type SettleThread = ReturnType<typeof useSettleThread>['settle']
/** Settle from the list: a pointer's press over the list holds the row's place while the pointer stays (ADR-0167). */
type ListSettle = (thread: Parameters<SettleThread>[0], project: Parameters<SettleThread>[1], row?: HTMLElement | null) => Promise<boolean>

/**
 * The working threads line (#1183, Zach's pick A from the prototype): while more than ten threads are working on this
 * computer, a quiet line under the search field says it may slow down or use its battery faster. Nothing is held back.
 * It is never dismissed and never announced, and it goes at ten or fewer. The collapsed rail does not show it.
 */
export function WorkingThreadsLine({ threads }: { readonly threads: AgentState['host']['threads'] }): ReactNode {
  const count = useMemo(() => countWorkingThreads(threads), [threads])
  if (count <= WORKING_THREADS_QUIET_MAX) return null
  return <p className="thread-nav__working tt-paragraph"><Gauge size={15} aria-hidden="true" /><span><strong>{workingThreadsLead(count)}</strong> {WORKING_THREADS_CAUTION}</span></p>
}

/** "3 waiting on you": threads that need the user. */
const waitingOnYou = (needs: number): string => plural(needs, { other: `${{ needing: shownCount(needs) }} waiting on you` })
/** "2 working": threads whose agent is working. */
const workingCount = (working: number): string => plural(working, { other: `${{ workingThreads: shownCount(working) }} working` })

function Indicators({ working, needs, id, hidden = false }: { readonly working: number; readonly needs: number; readonly id?: string; readonly hidden?: boolean }): ReactNode {
  // Subscribes, so the counts' words follow a change of language.
  useInterfaceLanguageState()
  if (!working && !needs) return null
  // While Needs you stands (ADR-0135) the dots are not drawn, but the toggle keeps naming what waits behind it.
  if (hidden) return <span id={id} className="tt-visually-hidden">{[needs ? waitingOnYou(needs) : '', working ? workingCount(working) : ''].filter(Boolean).join(', ')}</span>
  return <span id={id} className="thread-nav__indicators">
    {needs ? <span data-state="needs" title={waitingOnYou(needs)}><i aria-hidden="true" /><span className="tt-visually-hidden">{waitingOnYou(needs)}</span></span> : null}
    {working ? <span data-state="working" title={workingCount(working)}><i aria-hidden="true" /><span className="tt-visually-hidden">{workingCount(working)}</span></span> : null}
  </span>
}

/**
 * A row's clock. A working row counts its minutes and writes its own text as each one passes, so one running thread
 * never re-renders the sidebar.
 */
export function RowTime({ row, live, id }: { readonly row: ThreadRow; readonly live: boolean; readonly id?: string }): ReactNode {
  const { t } = useLingui()
  const ref = useRef<HTMLTimeElement>(null)
  const since = live && row.state === 'working' ? row.workingSince : Number.NaN
  useEffect(() => {
    if (!Number.isFinite(since)) return
    const tick = (): void => { if (ref.current) ref.current.textContent = workingLabel(since, Date.now()) }
    tick()
    // It says whole minutes, so a look every ten seconds keeps it within ten seconds of the minute it names.
    const timer = window.setInterval(tick, 10_000)
    return () => window.clearInterval(timer)
  }, [since])
  const at = Number.isFinite(row.activityAt) ? new Date(row.activityAt) : null
  return <time ref={ref} id={id} className="thread-nav__time" title={at === null ? t`Last activity unavailable` : at.toLocaleString()} dateTime={at?.toISOString()}>{row.when}</time>
}

/** What the workspace offers a sidebar row beyond opening it: a place beside the focused thread. */
export interface PaneActions {
  /** The focused pane's thread; a row can open beside it. */
  readonly currentThreadId: string | null
  /**
   * The row marked current: the focused thread's own, or for a delegated thread, which has no row, the top of its
   * delegation (ADR-0081). Pane actions still go by `currentThreadId`. Absent, the focused thread's own row.
   */
  readonly listedThreadId?: string | null | undefined
  /** Threads open in the workspace, the focused one included. */
  readonly openThreadIds: readonly string[]
  readonly onOpenBeside: (threadId: string) => void
  /** A row started (thread ID) or finished (null) being dragged toward the workspace. */
  readonly onDragThread: (threadId: string | null) => void
  /** Open beside's chord (Settings › Keyboard, ADR-0133) and its label; absent where the user removed it or dictation owns it. */
  readonly openBesideChord?: { readonly chord: string; readonly platform: SottoPlatform; readonly label: ThreadChordLabel } | undefined
  /** Settle's and Restore's labels, for their row buttons' titles; the chords act on the focused thread, so a row claims keys only while it is that thread. */
  readonly settleShortcut?: ThreadChordLabel | undefined
  readonly restoreShortcut?: ThreadChordLabel | undefined
  /**
   * The thread list's own keys (ADR-0164) that dictation leaves free: F2 renames the focused row and Shift+F10 opens its
   * menu. The menu key and a right-click open it whatever dictation holds. Absent, both answer.
   */
  readonly rowKeys?: { readonly rename: boolean; readonly menu: boolean } | undefined
  /** Snooze is on (ADR-0175; Owl only): open rows offer it and snoozed rows offer Wake now. */
  readonly snoozing?: boolean | undefined
}

/** The keyboard and shortcut labels a row's menu and key handler read. */
export type RowMenuPanes = Pick<PaneActions, 'openBesideChord' | 'settleShortcut' | 'restoreShortcut' | 'rowKeys'>

/**
 * The pane actions passed down to memoised folders, status groups and rows: stable across thread switches
 * because the focused, listed and open thread IDs travel separately as scoped primitives.
 */
export interface RowPaneActions extends Omit<PaneActions, 'currentThreadId' | 'listedThreadId' | 'openThreadIds'> {
  /** Whether any pane is currently focused, so another row can offer Open beside. */
  readonly hasFocused: boolean
}

/** Encoded open-pane membership for one group: empty when none, the single ID when one, or NUL-joined when several. */
type OpenMembership = string

/** Selection state scoped to one sidebar group or folder as primitives so unaffected groups keep memo equality. */
interface SelectionScope {
  readonly listedId: string | null
  readonly focusedId: string | null
  readonly openKey: OpenMembership
  readonly swarmLeadId: string | null
  readonly swarmCurrentId: string | null
}

/** Selection state scoped to a flat shelf (Snoozed or Settled), which has no swarm angles. */
type ShelfSelectionScope = Pick<SelectionScope, 'listedId' | 'focusedId' | 'openKey'>

const EMPTY_SELECTION: SelectionScope = { listedId: null, focusedId: null, openKey: '', swarmLeadId: null, swarmCurrentId: null }

/** Pre-indexed open-pane lookup shared across every folder and group on a sidebar render. */
interface OpenLookup {
  readonly single: string | undefined
  readonly set: ReadonlySet<string> | undefined
  readonly count: number
}

function createOpenLookup(openThreadIds: readonly string[]): OpenLookup {
  if (openThreadIds.length === 0) return { single: undefined, set: undefined, count: 0 }
  if (openThreadIds.length === 1) return { single: openThreadIds[0], set: undefined, count: 1 }
  return { single: undefined, set: new Set(openThreadIds), count: openThreadIds.length }
}

function openMatcher(openKey: OpenMembership): (threadId: string) => boolean {
  if (openKey === '') return () => false
  if (!openKey.includes('\0')) return threadId => threadId === openKey
  const ids = new Set(openKey.split('\0'))
  return threadId => ids.has(threadId)
}

function countOpenMembership(openKey: OpenMembership): number {
  if (openKey === '') return 0
  let count = 1
  let index = -1
  while ((index = openKey.indexOf('\0', index + 1)) !== -1) count += 1
  return count
}

function scopeSelection<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  listed: string | null,
  focused: string | null,
  openLookup: OpenLookup,
  swarmLead: string | null = null,
  skipIds?: ReadonlyMap<string, unknown>,
): SelectionScope {
  if (listed === null && focused === null && openLookup.count === 0 && swarmLead === null) return EMPTY_SELECTION
  let listedId: string | null = null
  let focusedId: string | null = null
  let swarmLeadId: string | null = null
  let openKey: OpenMembership = ''
  const { single, set } = openLookup
  for (const item of items) {
    const id = idOf(item)
    if (skipIds?.has(id)) continue
    if (id === listed) listedId = listed
    if (id === focused) focusedId = focused
    if (id === swarmLead) swarmLeadId = swarmLead
    if (single !== undefined) {
      if (id === single) openKey = single
    } else if (set !== undefined && set.has(id)) {
      openKey = openKey === '' ? id : `${openKey}\0${id}`
    }
  }
  return { listedId, focusedId, openKey, swarmLeadId, swarmCurrentId: swarmLeadId !== null ? focused : null }
}

/** Preserves the previous swarm-angle map and each lead's array by thread reference identity without walking messages. */
function shareSwarmAnglesByIdentity(
  previous: ReadonlyMap<string, readonly AgentThread[]> | undefined,
  next: ReadonlyMap<string, readonly AgentThread[]> | undefined,
): ReadonlyMap<string, readonly AgentThread[]> | undefined {
  if (next === undefined || previous === undefined) return next
  let sameMap = previous.size === next.size
  let borrowed = false
  const merged = new Map<string, readonly AgentThread[]>()
  for (const [leadId, angles] of next) {
    const prevAngles = previous.get(leadId)
    if (prevAngles !== undefined && prevAngles.length === angles.length && prevAngles.every((angle, index) => angle === angles[index])) {
      merged.set(leadId, prevAngles)
      borrowed = true
    } else {
      sameMap = false
      merged.set(leadId, angles)
    }
  }
  return sameMap ? previous : borrowed ? merged : next
}

const rowIdOf = (row: ThreadRow): string => row.thread.id
const settledRowIdOf = (item: SettledShelfRow): string => item.row.thread.id

type RailStatus = ReturnType<typeof rowStatus>

function sameRowStatus(left: RailStatus, right: RailStatus): boolean {
  return left.text === right.text && left.finished === right.finished && left.babysitting === right.babysitting
    && left.prototype === right.prototype && left.background === right.background && left.restart === right.restart
}

/** One tile on Owl's rail: what waits on you and what rests are told apart by position and by look. */
type RailItem = { readonly row: ThreadRow; readonly status: RailStatus; readonly waiting: boolean; readonly resting: boolean }

/** Per-row rail status cache so streaming one thread reuses every unchanged tile's `status` and `RailItem` reference. */
interface CachedRailEntry {
  readonly row: ThreadRow
  readonly restartOn: boolean
  readonly locale: string
  readonly status: RailStatus
  readonly owlItem: RailItem | undefined
}

/** Memoised Owl rail tile so switching threads redraws only the tiles whose selection changed. */
const OwlRailTile = memo(function OwlRailTile({ item, panes, current, focused, open, busy, watched, pops, cardOpen, railCardId, onOpen, onToggleCard, onCloseCard, command, settle }: {
  readonly item: RailItem; readonly panes: RowPaneActions; readonly current: boolean; readonly focused: boolean; readonly open: boolean; readonly busy: boolean
  readonly watched: boolean; readonly pops: NeedsYouEntry | undefined; readonly cardOpen: boolean; readonly railCardId: string
  readonly onOpen: (threadId: string) => void; readonly onToggleCard: (threadId: string) => void; readonly onCloseCard: () => void
  readonly command: Command; readonly settle: SettleThread
}): ReactNode {
  const { t } = useLingui()
  const { row, status, waiting, resting } = item
  const id = row.thread.id
  return <RailTile row={row} panes={panes} focused={focused} open={open} busy={busy} command={command} settle={settle} onOpen={onOpen}
    watched={watched} pressOpens={pops === undefined} data-rail-thread={id} {...{ [ROVING_KEY]: `rail:${id}` }}
    className="thread-nav__rail-thread tt-focusable" data-resting={resting || undefined} data-waiting={waiting || undefined} aria-label={pops ? popWords(pops).name : row.thread.title}
    title={[row.thread.title, row.project?.title ?? '', status.text, watched ? t`Watched by Watcher` : ''].filter(Boolean).join(' · ')}
    aria-haspopup={pops ? 'dialog' : undefined} aria-expanded={pops ? cardOpen : undefined} aria-controls={pops && cardOpen ? railCardId : undefined}
    aria-current={current ? 'page' : undefined} onClick={() => { if (pops) onToggleCard(id); else onOpen(id) }}
    onKeyDown={event => { if (pops && cardOpen && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCloseCard() } }}>
    {watched ? <span className="thread-nav__rail-watched-mark" aria-hidden="true"><WatcherOwl size={10} /></span> : null}
    <span className="thread-nav__mark thread-nav__rail-provider" data-provider={row.providerId} aria-hidden="true"><ProviderMark provider={row.providerId} name={row.provider} size={resting ? 13 : 16} /></span>
    <StatusRing row={row} {...status} />
  </RailTile>
})

/** Memoised plain rail tile (when Owl's rail feature is off). */
const PlainRailTile = memo(function PlainRailTile({ row, status, panes, current, focused, open, busy, watched, onOpen, command, settle }: {
  readonly row: ThreadRow; readonly status: ReturnType<typeof rowStatus>; readonly panes: RowPaneActions
  readonly current: boolean; readonly focused: boolean; readonly open: boolean; readonly busy: boolean; readonly watched: boolean
  readonly onOpen: (threadId: string) => void; readonly command: Command; readonly settle: SettleThread
}): ReactNode {
  const id = row.thread.id
  return <RailTile row={row} panes={panes} focused={focused} open={open} busy={busy} command={command} settle={settle} onOpen={onOpen}
    watched={watched} pressOpens className="thread-nav__rail-thread tt-focusable" {...{ [ROVING_KEY]: `rail:${id}` }}
    aria-label={row.thread.title} title={`${row.thread.title} · ${status.text}`} aria-current={current ? 'page' : undefined} onClick={() => onOpen(id)}>
    <span aria-hidden="true">{row.thread.title.slice(0, 1)}</span><StatusRing row={row} {...status} />
  </RailTile>
})

/**
 * The status ring a row and its rail tile share; a Done thread something will still wake shows an hourglass (variant d).
 * A row whose thread stands in Needs you rests its ring: the card says the need (ADR-0135, November 5, 2026).
 */
function StatusRing({ row, finished, background, queued = false }: { readonly row: ThreadRow; readonly finished: boolean; readonly background: boolean; readonly queued?: boolean }): ReactNode {
  if (queued) return <span className="thread-nav__ring" data-queued aria-hidden="true" />
  return <span className="thread-nav__ring" data-state={row.state} data-waiting={row.waitingFor ?? undefined} data-unseen={finished || undefined}
    data-background={background || undefined} data-disconnected={row.connected ? undefined : true} aria-hidden="true">
    {background ? <Hourglass size={10} strokeWidth={2.5} /> : null}
  </span>
}

/**
 * One thread in the sidebar. Memoised: with the state and the rows derived from it structurally shared, a
 * row whose thread the update did not touch keeps every prop it had and does not re-render. Its props stay
 * cheap to compare — no object or array is built for it here.
 */
const ThreadNavRow = memo(function ThreadNavRow({ row, current, focused, open, busy, liveClock, onOpen, command, panes, settle, angles, swarmCurrentId, snoozedUntil, queued, place, host, onRenaming, settledAt, projectRestore, projectBusy }: {
  /**
   * When this thread was settled, on the Settled shelf by status (ADR-0201, November 13, 2026): the shelf lists newest
   * settled first, so the row's time says that rather than its last activity. NaN where no settlement names a time.
   */
  readonly settledAt?: number | undefined
  /**
   * On the Settled shelf by status, where no folder stands over the row: a thread settled with its project offers
   * Restore project where another offers Restore. `projectBusy` holds it while a project is being settled or restored.
   */
  readonly projectRestore?: boolean | undefined
  readonly projectBusy?: boolean | undefined
  readonly row: ThreadRow; readonly current: boolean; readonly focused: boolean; readonly open: boolean; readonly onOpen: (threadId: string) => void; readonly command: Command
  /**
   * The row's project, said on its second line where no folder says it: in a status group (ADR-0201). Absent under a folder.
   */
  readonly place?: string | undefined
  /** The remote computer the thread runs on, as a badge after its project, in a status group (ADR-0201). */
  readonly host?: ListedHost | undefined
  /** Told when a rename starts and ends, so a status group keeps the row where it is meanwhile (ADR-0201). */
  readonly onRenaming?: ((threadId: string, renaming: boolean) => void) | undefined
  /**
   * The thread stands in Needs you (ADR-0135, Zach's pick B, November 5, 2026): the card says what it needs, so the row
   * drops the amber, reads In Needs you, and lights its entry when pointed at or focused.
   */
  readonly queued: boolean
  /** This thread's own lane is running a command. Another thread's work leaves this row's actions live. */
  readonly busy: boolean
  readonly liveClock: boolean
  readonly panes: RowPaneActions
  readonly settle: ListSettle
  /** This thread leads a swarm (Owl `worker-swarms`): its angles, listed under its row. */
  readonly angles?: readonly AgentThread[] | undefined
  /** The focused swarm angle ID under this lead, or null when focus is elsewhere. */
  readonly swarmCurrentId?: string | null | undefined
  /** When this thread wakes, on the Snoozed shelf (ADR-0175). */
  readonly snoozedUntil?: number | undefined
}): ReactNode {
  const { t } = useLingui()
  const title = row.thread.title
  // Prototype ready (ADR-0108), Just finished (ADR-0046) and Babysitting #74 (ADR-0061) stand where the row would say Done;
  // Restarts at 3:00 pm (ADR-0144; Owl only) stands where a stopped thread's failure line would be.
  const restartOn = useRestartStopped()
  const { text: status, finished, babysitting, prototype, background, restart } = rowStatus(row, { restart: restartOn })
  // What the row offers beyond opening it, the same as its rail tile's (ADR-0164).
  const offers = rowOffers(row, panes, focused)
  const { beside: besideAvailable, rename: canRename, watch: canWatch, shelfKeys } = offers
  const [renaming, setRenaming] = useState(false)
  // A finished rename hands the focus back to the row itself, the list's stop, wherever the rename was asked from.
  const rowButton = useRef<HTMLButtonElement>(null)
  const restoreRenameFocus = useRef(false)
  useLayoutEffect(() => {
    if (!renaming && restoreRenameFocus.current) { restoreRenameFocus.current = false; rowButton.current?.focus() }
  }, [renaming])
  // A row moving between status groups is drawn anew, which would drop a half-typed name, so the group holds it meanwhile.
  const threadId = row.thread.id
  useEffect(() => {
    if (!renaming || onRenaming === undefined) return undefined
    onRenaming(threadId, true)
    return () => onRenaming(threadId, false)
  }, [renaming, onRenaming, threadId])
  // The row's menu (ADR-0164): closed, beside the row (Shift+F10, the menu key) or at a right-click's point.
  const [menu, setMenu] = useState<RowMenuPlace | null>(null)
  // The snooze menu, and its Pick a date and time field (ADR-0175), each beside the row.
  const [snoozeMenu, setSnoozeMenu] = useState<RowMenuPlace | null>(null)
  const [picking, setPicking] = useState(false)
  const snoozeGroups = useSnoozeMenu()
  const canSnooze = panes.snoozing === true && row.settledBy === null
  const rowItem = useRef<HTMLLIElement>(null)
  const watchActions = useWatchActions()
  // The button's name is the title alone; the state sentence is its description, or the label would swallow it.
  const statusId = useId()
  const timeId = useId()
  const detailsId = useId()
  const quoteId = useId()
  // A search that found this thread only by what was said in it quotes the match under its name (Zach's pick A).
  const wordQuote = useThreadWordQuote(row.thread.id)
  const copy = describeWorkingCopy(row.thread, row.project)
  const WorkingCopyIcon = copy.status === 'pending' || copy.status === 'error' ? FolderGit2 : copy.branch || copy.repositoryRoot ? GitBranch : Folder
  const branch = copy.status === 'ready' ? copy.branch : undefined
  const copyLabel = copy.status === 'error' ? t`Worktree not ready` : copy.status === 'pending' ? (copy.mode === 'independent' ? t`New worktree pending` : t`Project folder pending`) : copy.mode === 'independent' ? t`Worktree` : copy.mode === 'shared' ? t`Project folder` : copy.label
  const branchName = branch ?? (copy.status === 'ready' && copy.repositoryRoot ? t({ message: 'Detached HEAD', comment: 'Git\'s name for a checkout on no branch.' }) : copyLabel)
  // What follows a row's status while its provider is out of reach: Reconnecting while its host restarts for an update.
  const disconnected = row.connected ? '' : row.reconnecting ? ` · ${t`Reconnecting`}` : ` · ${t`Disconnected`}`
  const watched = useWatchedThread(row.thread.id)
  // A row that says it needs you for a thread it delegated names that thread (ADR-0081, October 17, 2026).
  const waitingIn = row.waitingIn
  const copyDetails = [...new Set([waitingIn ? t({ message: `Waiting in ${waitingIn}`, comment: '{waitingIn} is the title of a thread this one delegated to.' }) : undefined, place, row.thread.hostLabel, row.model?.name, branchName, copyLabel, watched ? WATCHED_BY_WATCHER : undefined].filter(Boolean))].join(', ')
  const swarm = angles === undefined ? null : <SwarmAngles lead={row.thread} angles={angles} currentThreadId={swarmCurrentId ?? null} onOpen={onOpen} command={command} />
  const id = row.thread.id
  const threadMenu = useThreadMenu()
  // Each action once, for the menu and the hover icon alike, so the two cannot drift apart.
  const openBeside = (): void => panes.onOpenBeside(id)
  const settleRow = (): void => void settle(row.thread, row.project, rowItem.current)
  const restoreRow = (): void => void command({ type: 'restore-thread', threadId: id })
  const wakes = snoozedUntil === undefined ? '' : wakeWords(snoozedUntil)
  const settledWhen = settledAt !== undefined && Number.isFinite(settledAt) ? new Date(settledAt).toLocaleString() : undefined
  const snooze = canSnooze ? (): void => setSnoozeMenu('beside') : undefined
  const setSnooze = (until: number | null): void => snoozeThread(row.thread, until, command)
  const wake = canSnooze && snoozedUntil !== undefined ? (): void => setSnooze(null) : undefined
  const restoreProject = projectRestore === true && row.settledBy === 'project' && row.project !== undefined
    ? (): void => void command({ type: 'restore-project', projectId: row.thread.projectId }) : undefined
  // The row's actions in words, with the keys that do the same from the row: the hover icons' twin for the keyboard
  // and the right-click. Built only while the menu is open.
  const menuGroups = (): PaneMenuItem[][] => threadMenu(row, panes, { offers, open, busy, watched, enterOpens: true, projectBusy }, {
    open: () => onOpen(id), openBeside, rename: () => setRenaming(true), settle: settleRow, restore: restoreRow,
    ...restoreProject ? { restoreProject } : {},
    ...wake ? { wake } : snooze ? { snooze } : {},
    watch: watchActions === null ? undefined : () => void watchActions.setThread(id, !watched),
  })
  // A plain Done or Settled at rest steps back, so what is moving or waiting stands out down a long list.
  const resting = row.state === 'done' && !finished && !prototype && !background && !restart
  // A resting row with nothing more to say takes one line, its name and a muted time, with no ring, mark or word (Zach's
  // pick C, ADR-0135, November 5, 2026); its word stays in its description. A row out of reach, watched or snoozed still
  // has something to say on its second line, so it keeps two.
  const stepsBack = resting && row.connected && !watched && snoozedUntil === undefined && wordQuote === undefined
  const inQueue = queued && row.state === 'needs'
  // Every row's name is one line (Zach, November 7, 2026): one that does not fit is cut at a word's end, and the whole name
  // stays its tooltip and its spoken name. The look names what sets the name's weight, so a change of weight measures again.
  const titleBox = useRef<HTMLSpanElement>(null)
  const shownTitle = useWordCut(titleBox, title, renaming ? null : [resting ? 'resting' : 'live', current && 'current', inQueue && 'queued'].filter(Boolean).join(' '))
  if (renaming) return <><li className="thread-nav__row" data-part={modPart('sidebar-row')} data-current={current || undefined} data-open={open && !current ? true : undefined}>
    <span className="thread-nav__item thread-nav__item--renaming">
      <ThreadNameField title={title} label={t`Rename ${title}`} className="thread-nav__rename tt-focusable"
        onRename={next => void command({ type: 'rename-thread', threadId: row.thread.id, title: next })} onDone={restore => { restoreRenameFocus.current = restore; setRenaming(false) }} />
    </span>
  </li>{swarm}</>
  return <><li ref={rowItem} className="thread-nav__row thread-nav__row--details" data-part={modPart('sidebar-row')} data-current={current || undefined} data-open={open && !current ? true : undefined} data-resting={resting || undefined}
    data-steps-back={stepsBack || undefined} data-in-queue={inQueue ? id : undefined} data-quoted={wordQuote ? true : undefined}
    onContextMenu={event => { event.preventDefault(); rowButton.current?.focus(); setMenu(rowMenuPlace(event)) }}>
    <button ref={rowButton} type="button" className="thread-nav__item tt-focusable" aria-label={title} title={title} aria-describedby={[...wordQuote ? [quoteId] : [], statusId, timeId, detailsId].join(' ')} aria-current={current ? 'page' : undefined} draggable
      aria-keyshortcuts={besideAvailable ? panes.openBesideChord?.label.keys : undefined} {...{ [ROVING_KEY]: `thread:${id}` }}
      onClick={event => { if (besideAvailable && (event.ctrlKey || event.metaKey)) panes.onOpenBeside(row.thread.id); else onOpen(row.thread.id) }}
      onKeyDown={event => threadKeyDown(event, offers, panes, { openBeside, openMenu: () => setMenu('beside'), rename: () => setRenaming(true) })}
      onDragStart={event => { event.dataTransfer.setData(THREAD_DRAG_TYPE, row.thread.id); event.dataTransfer.effectAllowed = 'move'; panes.onDragThread(row.thread.id) }}
      onDragEnd={() => panes.onDragThread(null)}>
      <StatusRing row={row} finished={finished} background={background} queued={inQueue} />
      {/* A double-click on the name renames, as F2 and the menu's Rename do. */}
      <span ref={titleBox} className="thread-nav__title" onDoubleClick={canRename ? () => setRenaming(true) : undefined}>{shownTitle}</span>
      {/* A thread on screen in another pane says so where its time was, with the two-pane mark; the focused one keeps the
          filled row (Zach's pick B of `layout` item 1, ADR-0182, November 7, 2026). */}
      {open && !current
        ? <span id={timeId} className="thread-nav__time thread-nav__beside" title={t`Open in another pane`}><Columns2 size={13} aria-hidden="true" />
          <span className="tt-visually-hidden">{t`Open in another pane`}</span></span>
        : snoozedUntil !== undefined
        ? <time id={timeId} className="thread-nav__time" dateTime={new Date(snoozedUntil).toISOString()} title={new Date(snoozedUntil).toLocaleString()}>
          {t({ message: `Until ${wakes}`, comment: '{wakes} is when a snoozed thread wakes, such as "Mon 9:00 am".' })}</time>
        : settledWhen !== undefined
        ? <time id={timeId} className="thread-nav__time" dateTime={new Date(settledAt!).toISOString()}
          title={t({ message: `Settled ${settledWhen}`, comment: 'The tooltip of a settled thread\'s time in the sidebar. {settledWhen} is the date and time it was settled.' })}>{settledWords(settledAt!)}</time>
        // On that shelf a settlement that names no time shows none: its last activity's would read as when it was settled.
        : settledAt !== undefined ? <span id={timeId} className="thread-nav__time" />
        : <RowTime row={row} live={liveClock} id={timeId} />}
      <span id={detailsId} className="tt-visually-hidden">{copyDetails}</span>
      {wordQuote ? <WordQuote id={quoteId} match={wordQuote.match} query={wordQuote.query} provider={row.provider} /> : null}
      <span className="thread-nav__metadata">
        {/* The mark stands for the provider's name; the status below says the name for a screen reader, and hovering says it here. */}
        <span className="thread-nav__provider" title={[row.provider, row.model?.name].filter(Boolean).join(' · ')}>
          <span className="thread-nav__mark" data-provider={row.providerId}><ProviderMark provider={row.providerId} name={row.provider} size={12} /></span>
        </span>
        {/* What the thread is doing starts where its name starts, so a list of rows reads down one edge. */}
        <span className="thread-nav__standing" data-placed={place !== undefined || undefined}>
          {/* In a status group the project leads the words, and a remote computer's badge follows it (ADR-0201). */}
          {place !== undefined ? <span className="thread-nav__place" aria-hidden="true">{place}</span> : null}
          {host ? <HostBadge host={host} /> : null}
          {inQueue
            // What it needs stays in the tooltip and for a screen reader; the words point up to the card that says it.
            ? <span id={statusId} className="thread-nav__status" data-in-queue data-disconnected={row.connected ? undefined : true} title={status + disconnected}><span className="tt-visually-hidden">{row.provider}, {status}{disconnected}, </span><ArrowUp size={12} aria-hidden="true" />{t({ message: 'In Needs you', comment: 'A sidebar row\'s state: the thread waits on the user and stands in the Needs you card above, which says what for.' })}</span>
            : <span id={statusId} className="thread-nav__status" data-state={row.state} data-waiting={row.waitingFor ?? undefined} data-unseen={finished || undefined} data-babysitting={babysitting || undefined} data-prototype={prototype || undefined} data-restart={restart || undefined} data-disconnected={row.connected ? undefined : true} title={status + disconnected}><span className="tt-visually-hidden">{row.provider}, </span>{prototype ? <AppWindow size={12} aria-hidden="true" /> : null}{status}{disconnected}</span>}
          {watched ? <WatchedBadge size={12} /> : null}
          <span className="thread-nav__model">{row.model?.name ?? ''}</span>
        </span>
      </span>
      <span className="thread-nav__branch" data-working-copy-state={copy.status} title={branchName !== copyLabel ? `${branchName} · ${copyLabel}` : copyLabel}>
        <WorkingCopyIcon size={12} aria-hidden="true" />{row.thread.hostLabel ? <span>{row.thread.hostLabel} · </span> : null}
        <span className="thread-nav__branch-name">{branchName}</span>{branchName !== copyLabel ? <span className="thread-nav__copy-kind"> · {copyLabel}</span> : null}
      </span>
    </button>
    {/* The pointer's shortcuts to the row's menu. They leave the Tab order to the menu, which says the same in words. */}
    <span className="thread-nav__row-actions" {...{ [ROW_ACTIONS]: '' }}>
      {besideAvailable && !open ? <button type="button" className="thread-nav__action tt-focusable" tabIndex={-1} aria-label={t`Open ${title} beside`} title={panes.openBesideChord ? `${t`Open beside`} ${panes.openBesideChord.label.suffix}` : t`Open beside`} onClick={openBeside}><Columns2 size={16} aria-hidden="true" /></button> : null}
      {/* The owl: Watch, pressed while Watcher watches this thread (Owl only; nothing without Watcher's bridge). */}
      {canWatch ? <WatchRowToggle threadId={row.thread.id} title={title} /> : null}
      {wake ? <button type="button" className="thread-nav__action tt-focusable" tabIndex={-1} aria-label={t`Wake ${title} now`} title={t`Wake now`} onClick={wake}><AlarmClockOff size={16} aria-hidden="true" /></button>
        : snooze ? <button type="button" className="thread-nav__action tt-focusable" tabIndex={-1} aria-label={t`Snooze ${title}`} title={t`Snooze`} aria-haspopup="menu" aria-expanded={snoozeMenu !== null}
          onClick={() => { rowButton.current?.focus(); setSnoozeMenu('beside') }}><AlarmClock size={16} aria-hidden="true" /></button> : null}
      {row.settledBy === null
        ? <button type="button" className="thread-nav__action tt-focusable" tabIndex={-1} aria-label={t`Settle ${title}`} title={panes.settleShortcut ? `${t`Settle thread`} ${panes.settleShortcut.suffix}` : t`Settle thread`} aria-keyshortcuts={shelfKeys ? panes.settleShortcut?.keys : undefined} disabled={busy} onClick={settleRow}><Archive size={16} aria-hidden="true" /></button>
        : row.settledBy === 'thread'
          ? <button type="button" className="thread-nav__action tt-focusable" tabIndex={-1} aria-label={t`Restore ${title}`} title={panes.restoreShortcut ? `${t`Restore thread`} ${panes.restoreShortcut.suffix}` : t`Restore thread`} aria-keyshortcuts={shelfKeys ? panes.restoreShortcut?.keys : undefined} disabled={busy} onClick={restoreRow}><ArchiveRestore size={16} aria-hidden="true" /></button>
          // Settled with its project, with no folder over it to restore the project from: the folder's own button, here.
          : restoreProject ? <ProjectSettleAction projectId={row.thread.projectId} title={row.project?.title ?? ''} settled disabled={projectBusy === true} command={command} />
          : null}
    </span>
    {menu !== null ? <RowMenu label={t`Actions for ${title}`} groups={menuGroups()} anchor={() => rowItem.current} place={menu}
      onClose={restore => { setMenu(null); if (restore) rowButton.current?.focus() }} /> : null}
    {snoozeMenu !== null ? <RowMenu label={t`Snooze ${title}`} groups={snoozeGroups(setSnooze, () => setPicking(true))} anchor={() => rowItem.current} place={snoozeMenu}
      onClose={restore => { setSnoozeMenu(null); if (restore) rowButton.current?.focus() }} /> : null}
    {picking ? <SnoozeUntil title={title} anchor={() => rowItem.current} onSnooze={setSnooze}
      onDone={restore => { setPicking(false); if (restore) rowButton.current?.focus() }} /> : null}
  </li>{swarm}</>
})

/**
 * The quote under a row a search found only by what was said in its thread: whose words, the match marked, and how many
 * other messages match, as Zach picked (A, November 19, 2026). The quote is the row's description's first part.
 */
function WordQuote({ id, match, query, provider }: { readonly id: string; readonly match: ThreadWordMatch; readonly query: string; readonly provider: string }): ReactNode {
  const { t } = useLingui()
  const who = match.role === 'user' ? t({ message: 'You', comment: 'Before a quote of the user\'s own message, under a thread a search found by it: "You: …".' }) : provider
  const hit = threadWordHit(match.quote, query)
  const words = hit
    ? <>{match.quote.slice(0, hit.start)}<mark className="thread-nav__hit">{match.quote.slice(hit.start, hit.start + hit.length)}</mark>{match.quote.slice(hit.start + hit.length)}</>
    : match.quote
  const more = match.more
  return <span id={id} className="thread-nav__quote">
    <span className="thread-nav__quote-words tt-paragraph"><span className="thread-nav__quote-who">{t({ message: `${who}:`, comment: '{who} is "You" or the provider\'s name, before a quote of their message.' })}</span> {words}</span>
    {more > 0 ? <span className="thread-nav__quote-more">{plural(more, { other: `${{ others: shownCount(more) }} more in this thread` })}</span> : null}
  </span>
}

/**
 * One place in a folder or a status group: the row, or the held gap of a settled one (ADR-0167), the settled row's height
 * of nothing, with no control and no name, so a click on it does nothing. Rendered as a plain helper rather than a
 * component so switches only reconcile memoised `ThreadNavRow` fibers without intermediate wrappers.
 */
function renderListPlace({ row, gap, listedId, focusedId, open, panes, onOpen, busyThreadIds, ...rest }: Omit<React.ComponentProps<typeof ThreadNavRow>, 'current' | 'focused' | 'busy'> & {
  readonly gap: HeldGap | undefined; readonly listedId: string | null; readonly focusedId: string | null; readonly busyThreadIds: readonly string[] | undefined
}): ReactNode {
  if (gap !== undefined) return <li key={row.thread.id} className="thread-nav__gap" aria-hidden="true" data-closing={gap.closing || undefined} style={{ height: gap.height }} />
  return <ThreadNavRow key={row.thread.id} row={row} current={listedId === row.thread.id} focused={focusedId === row.thread.id} open={open} busy={isThreadBusy({ busyThreadIds }, row.thread.id)}
    panes={panes} onOpen={onOpen} {...rest} />
}

/** A folder's key in the sidebar's toggled set; a project can appear in both sections. */
export const folderKey = (section: Section, folderId: string): string => `${section}:${folderId}`

/**
 * The folders the user toggled. Every folder starts closed when Sotto starts; what the user opens stays open while
 * the window lives, across pages that remount the sidebar, which is why it is kept in session storage. The e2e
 * harness starts them open, as it holds the clock still, so its journeys and design captures reach the rows.
 */
export const FOLDER_TOGGLES_KEY = 'sotto.threadWorkspace.folderToggles'
const toggleListeners = new Set<() => void>()
/** The last value this window saved, and whether storage refused it; once refused, the window reads its own copy. */
let togglesFallback = '[]'
let togglesUnsaved = false
function readToggles(): string {
  if (togglesUnsaved) return togglesFallback
  try { return sessionStorage.getItem(FOLDER_TOGGLES_KEY) ?? '[]' } catch { return togglesFallback }
}
function parseToggles(stored: string): Set<string> {
  try {
    const value: unknown = JSON.parse(stored)
    return new Set(Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string') : [])
  } catch { return new Set() }
}
function useFolderToggles(): readonly [(key: string) => boolean, (key: string) => void, (key: string) => boolean] {
  const subscribe = useCallback((listener: () => void) => { toggleListeners.add(listener); return () => { toggleListeners.delete(listener) } }, [])
  const stored = useSyncExternalStore(subscribe, readToggles, () => '[]')
  const isOpen = useMemo(() => {
    const toggled = parseToggles(stored)
    const startOpen = window.sottoE2E !== undefined
    return (key: string): boolean => startOpen !== toggled.has(key)
  }, [stored])
  // A status group starts open, in the app and its harness alike, so it asks only whether the user toggled it (ADR-0201).
  const wasToggled = useMemo(() => {
    const toggled = parseToggles(stored)
    return (key: string): boolean => toggled.has(key)
  }, [stored])
  const toggle = useCallback((key: string): void => {
    const next = parseToggles(readToggles())
    if (next.has(key)) next.delete(key); else next.add(key)
    togglesFallback = JSON.stringify([...next])
    try { sessionStorage.setItem(FOLDER_TOGGLES_KEY, togglesFallback); togglesUnsaved = false } catch { togglesUnsaved = true }
    for (const listener of [...toggleListeners]) listener()
  }, [])
  return [isOpen, toggle, wasToggled]
}

/** How long the pointer or focus rests on a closed folder before its preview opens, and how long it lingers after leaving. */
const PEEK_DELAY_MS = 350
const PEEK_GRACE_MS = 300

/** One project folder and its rows. Memoised for the same reason a row is: its folder is shared across updates. */
const FolderView = memo(function FolderView({ folder, section, panes, active, listedId, focusedId, openKey, swarmLeadId, swarmCurrentId, expanded, liveClock, onToggle, onOpen, onNewThread, command, settle, globalLaneBusy, busyThreadIds, host, newThreadShortcut, peekEnabled, indicatorsHidden, mainCheckout, swarmAngles, gaps, snoozes, queuedIds }: SelectionScope & {
  readonly folder: ProjectFolder; readonly section: Section; readonly panes: RowPaneActions; readonly active: boolean
  /** Each swarm lead's angles (Owl `worker-swarms`); absent while the feature is off. */
  readonly swarmAngles?: ReadonlyMap<string, readonly AgentThread[]> | undefined
  /** Keep main up to date's line for this project, when it has one (ADR-0142). */
  readonly mainCheckout?: ProjectMainCheckout | undefined
  /** The host the project is on, once a remote host is connected; its badge tells same-named projects apart. */
  readonly host?: ListedHost | undefined
  readonly expanded: boolean; readonly onToggle: (key: string) => void; readonly onOpen: (threadId: string) => void
  readonly liveClock: boolean
  readonly onNewThread: (projectId: string) => void; readonly command: Command
  readonly settle: ListSettle
  /** The held gaps among this folder's rows (ADR-0167): settled rows whose places stay empty while the pointer stays. */
  readonly gaps?: ReadonlyMap<string, HeldGap> | undefined
  /** On the Snoozed shelf, when each thread wakes (ADR-0175). */
  readonly snoozes?: ReadonlyMap<string, number> | undefined
  /** Settling or restoring a whole project moves every thread of it at once, so it waits on the global lane. */
  readonly globalLaneBusy: boolean
  /** The threads whose own lane is running; each row reads only its own entry. */
  readonly busyThreadIds: readonly string[] | undefined
  readonly newThreadShortcut?: ThreadChordLabel | undefined
  /** The folder peek (Owl, docs/plans/collapsed-folder-peek.md): a closed folder previews its rows in place while rested on. */
  readonly peekEnabled: boolean
  /** Needs you stands at the sidebar's head (ADR-0135): the folder dots give their telling to it. */
  readonly indicatorsHidden: boolean
  /** The threads standing in Needs you, whose rows point up to it; absent while the card is off. */
  readonly queuedIds?: ReadonlySet<string> | undefined
}): ReactNode {
  const { t } = useLingui()
  const listId = `thread-folder-${section}-${folder.id}`
  const indicatorsId = `${listId}-indicators`
  const project = folder.project
  // The chord opens a thread in the focused pane's project, so only this project's pen answers to it while one of its threads is focused.
  const chordAppliesHere = listedId !== null
  // A held gap is a settled thread's place, not one of the folder's threads.
  const projectTitle = folder.title, hostName = host?.name, count = folder.rows.length - (gaps?.size ?? 0)
  const toggleLabel = hostName === undefined
    ? plural(count, { one: `${projectTitle} ${{ threads: shownCount(count) }} thread`, other: `${projectTitle} ${{ threads: shownCount(count) }} threads` })
    : plural(count, { one: `${projectTitle} on ${hostName} ${{ threads: shownCount(count) }} thread`, other: `${projectTitle} on ${hostName} ${{ threads: shownCount(count) }} threads` })
  const suffix = newThreadShortcut?.suffix
  const key = folderKey(section, folder.id)
  // The preview: a closed folder rested on by pointer or focus opens in place until you leave (Zach's pick, variant B).
  // It never touches the toggled folders; Keep open and the toggle itself do the real opening.
  const [preview, setPreview] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const previewRef = useRef<HTMLUListElement>(null)
  const enterTimer = useRef(0)
  const leaveTimer = useRef(0)
  const hoverRef = useRef(false)
  const draggingRef = useRef(false)
  /** Escape latches the preview shut until focus leaves the folder; returned focus alone must not reopen it. */
  const suppressRef = useRef(false)
  const canPreview = peekEnabled && !expanded && count > 0
  const peeking = preview && canPreview
  useEffect(() => () => { window.clearTimeout(enterTimer.current); window.clearTimeout(leaveTimer.current) }, [])
  // The folder's menu (ADR-0164): its head's actions in words, for the keyboard and a right-click.
  const [menu, setMenu] = useState<RowMenuPlace | null>(null)
  const headRef = useRef<HTMLDivElement>(null)
  const settleOffered = project !== undefined && (folder.settled || section === 'open')
  const menuGroups = (): PaneMenuItem[][] => project === undefined ? [] : [[
    ...section === 'open' ? [{ id: 'new', label: t`New thread here`, icon: <SquarePen size={15} aria-hidden="true" />, shortcut: chordAppliesHere ? menuKeys(newThreadShortcut) : undefined, run: () => onNewThread(folder.id) }] : [],
    ...settleOffered ? [folder.settled
      ? { id: 'restore', label: t`Restore project`, icon: <ArchiveRestore size={15} aria-hidden="true" />, disabled: globalLaneBusy, run: () => void command({ type: 'restore-project', projectId: folder.id }) }
      : { id: 'settle', label: t`Settle project`, icon: <Archive size={15} aria-hidden="true" />, disabled: globalLaneBusy, run: () => void command({ type: 'settle-project', projectId: folder.id }) }] : [],
  ]]
  const menuOffered = project !== undefined && (section === 'open' || settleOffered)
  const clearTimers = (): void => { window.clearTimeout(enterTimer.current); window.clearTimeout(leaveTimer.current) }
  const focusInside = (): boolean => { const active = document.activeElement; return active !== null && active !== document.body && rootRef.current?.contains(active) === true }
  const schedulePreview = (trigger: 'hover' | 'focus'): void => {
    if (!canPreview) return
    if (trigger === 'focus' && suppressRef.current) return
    if (trigger === 'hover') suppressRef.current = false
    window.clearTimeout(leaveTimer.current)
    if (peeking) return
    window.clearTimeout(enterTimer.current)
    enterTimer.current = window.setTimeout(() => setPreview(true), PEEK_DELAY_MS)
  }
  const scheduleHide = (from: 'hover' | 'focus'): void => {
    window.clearTimeout(enterTimer.current)
    if (draggingRef.current) return
    if (from === 'hover' && focusInside()) return
    if (from === 'focus' && hoverRef.current) return
    window.clearTimeout(leaveTimer.current)
    leaveTimer.current = window.setTimeout(() => setPreview(false), PEEK_GRACE_MS)
  }
  const hidePreview = (latch = false): void => { if (latch) suppressRef.current = true; clearTimers(); setPreview(false) }
  const keepOpen = (): void => { hidePreview(); onToggle(key); toggleRef.current?.focus() }
  const fineHover = (pointerType: string): boolean => {
    if (pointerType !== '' && pointerType !== 'mouse' && pointerType !== 'pen') return false
    return typeof window.matchMedia !== 'function' || window.matchMedia('(hover: hover) and (pointer: fine)').matches
  }
  const isOpen = openMatcher(openKey)
  const renderRows = (open: (threadId: string) => void, rowPanes: RowPaneActions): ReactNode => folder.rows.map(row =>
    renderListPlace({ row, gap: gaps?.get(row.thread.id), listedId, focusedId, open: isOpen(row.thread.id), panes: rowPanes, onOpen: open, busyThreadIds,
      liveClock, command, settle, angles: swarmAngles?.get(row.thread.id), swarmCurrentId: row.thread.id === swarmLeadId ? swarmCurrentId : null, snoozedUntil: snoozes?.get(row.thread.id),
      queued: queuedIds?.has(row.thread.id) === true }))
  return <div ref={rootRef} className="thread-folder" data-section={section} data-active={active || undefined} {...{ [ROVING_GROUP]: '' }}
    onPointerEnter={event => { if (fineHover(event.pointerType)) { hoverRef.current = true; schedulePreview('hover') } }}
    onPointerLeave={() => { hoverRef.current = false; scheduleHide('hover') }}
    onFocus={event => { if (!rootRef.current?.contains(event.relatedTarget as Node | null)) schedulePreview('focus'); else window.clearTimeout(leaveTimer.current) }}
    onBlur={event => { if (rootRef.current?.contains(event.relatedTarget as Node | null)) return; suppressRef.current = false; scheduleHide('focus') }}
    onDragStart={() => { draggingRef.current = true; clearTimers() }}
    onDragEnd={() => { draggingRef.current = false; scheduleHide('hover') }}
    onKeyDown={event => {
      // Keys typed in a row's rename field belong to the field: caret arrows must never navigate the preview.
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || (event.target instanceof HTMLElement && event.target.isContentEditable)) return
      if (event.key === 'Escape' && peeking) { event.preventDefault(); event.stopPropagation(); hidePreview(true); toggleRef.current?.focus(); return }
      // Up, Down, Home and End walk the preview's rows as the thread list's own (ADR-0164); Left puts it away.
      const inPreview = previewRef.current?.contains(event.target as Node) === true
      if (inPreview && event.key === 'ArrowLeft') { event.preventDefault(); hidePreview(true); toggleRef.current?.focus() }
    }}>
    <div ref={headRef} className="thread-folder__head" data-peeking={peeking || undefined}
      onContextMenu={event => { if (!menuOffered) return; event.preventDefault(); toggleRef.current?.focus(); setMenu(rowMenuPlace(event)) }}>
      {/* The toggle includes the visible count in its accessible name, with the project title first. */}
      <button ref={toggleRef} type="button" className="thread-folder__toggle tt-focusable" aria-expanded={expanded} aria-controls={listId} onClick={() => { hidePreview(); onToggle(key) }}
        {...{ [ROVING_TOGGLE]: '', [ROVING_KEY]: `folder:${key}` }}
        onKeyDown={event => { if (menuOffered && rowMenuPressed(event, panes.rowKeys?.menu ?? true)) { event.preventDefault(); setMenu('beside') } }}
        aria-label={toggleLabel} aria-describedby={!expanded && (folder.working || folder.needs) ? indicatorsId : undefined} title={peeking ? undefined : project?.path}>
        <ChevronRight size={12} aria-hidden="true" className="thread-folder__chevron" />
        <Folder size={14} aria-hidden="true" /><span className="thread-folder__title">{folder.title}</span>{host ? <HostBadge host={host} /> : null}
        {!expanded ? <Indicators id={indicatorsId} working={folder.working} needs={folder.needs} hidden={indicatorsHidden} /> : null}
        {/* An empty folder shows its name alone; the room says once that there are no threads (#1834). */}
        {count ? <span className="thread-folder__count" aria-hidden="true">{count}</span> : null}
      </button>
      {project !== undefined ? <span className="thread-folder__actions" {...{ [ROW_ACTIONS]: '' }}>
        {section === 'open' ? <button type="button" className="thread-nav__action tt-focusable" tabIndex={-1} aria-label={t`New thread in ${projectTitle}`}
          title={suffix !== undefined ? t({ message: `New thread here ${suffix}`, comment: '{suffix} names the keyboard shortcut.' }) : t`New thread here`}
          aria-keyshortcuts={chordAppliesHere ? newThreadShortcut?.keys : undefined}
          onClick={() => onNewThread(folder.id)}><SquarePen size={16} aria-hidden="true" /></button> : null}
        {folder.settled || section === 'open' ? <ProjectSettleAction projectId={folder.id} title={folder.title} settled={folder.settled} disabled={globalLaneBusy} command={command} /> : null}
      </span> : null}
      {menu !== null ? <RowMenu label={t`Actions for ${projectTitle}`} groups={menuGroups()} anchor={() => headRef.current} place={menu}
        onClose={restore => { setMenu(null); if (restore) toggleRef.current?.focus() }} /> : null}
    </div>
    {mainCheckout ? <MainCheckoutLine line={mainCheckout} title={folder.title} /> : null}
    {peeking ? <ul ref={previewRef} className="thread-folder__rows thread-folder__preview" id={`${listId}-preview`} role="group" aria-label={t`Preview of threads in ${projectTitle}`}>
      {renderRows(threadId => { hidePreview(); onOpen(threadId) }, { ...panes, onOpenBeside: threadId => { hidePreview(); panes.onOpenBeside(threadId) } })}
      <li className="thread-folder__preview-foot"><span>Preview</span>
        <button type="button" className="thread-folder__preview-action tt-focusable" onClick={keepOpen}>{t`Keep open`}</button>
        {section === 'open' && project !== undefined ? <button type="button" className="thread-folder__preview-action tt-focusable" aria-label={t`New thread in ${projectTitle}`} onClick={() => { hidePreview(); onNewThread(folder.id) }}>{t`New thread`}</button> : null}
      </li>
    </ul> : null}
    {expanded ? <ul className="thread-folder__rows" id={listId}>
      {renderRows(onOpen, panes)}
    </ul> : null}
  </div>
})

/** The remote computer a row's thread runs on, for its badge; none for this computer's, or while no remote is listed. */
const remoteHostOf = (hosts: readonly ListedHost[], row: ThreadRow): ListedHost | undefined =>
  hosts.length ? hosts.find(item => item.kind === 'remote' && item.hostId === (row.thread.hostId ?? hostIdOf(row.thread))) : undefined

/**
 * The Snoozed shelf by status (ADR-0201): its threads as one flat list, each naming its project, with no project folder
 * (Zach's call, November 10, 2026). Memoised as a group is.
 */
const SnoozedShelfRows = memo(function SnoozedShelfRows({ rows, panes, listedId, focusedId, openKey, liveClock, onOpen, command, settle, busyThreadIds, queuedIds, hosts, snoozes }: ShelfSelectionScope & {
  readonly rows: readonly ThreadRow[]; readonly panes: RowPaneActions; readonly liveClock: boolean; readonly onOpen: (threadId: string) => void
  readonly command: Command; readonly settle: ListSettle; readonly busyThreadIds: readonly string[] | undefined
  readonly queuedIds?: ReadonlySet<string> | undefined; readonly hosts: readonly ListedHost[]
  /** On the Snoozed shelf, when each thread wakes (ADR-0175). */
  readonly snoozes?: ReadonlyMap<string, number> | undefined
}): ReactNode {
  const isOpen = openMatcher(openKey)
  return <ul className="thread-folder__rows thread-nav__shelf-rows">
    {rows.map(row => renderListPlace({ row, gap: undefined, listedId, focusedId, open: isOpen(row.thread.id), panes, onOpen, busyThreadIds,
      liveClock, command, settle, queued: queuedIds?.has(row.thread.id) === true, snoozedUntil: snoozes?.get(row.thread.id),
      place: row.project?.title ?? row.provider, host: remoteHostOf(hosts, row) }))}
  </ul>
})

/**
 * The Settled shelf by status (ADR-0201, Zach's call of November 13, 2026): its threads as one list, newest settled first,
 * with no project folder. Each row's time says when it was settled, and a thread settled with its project offers Restore
 * project where another offers Restore. It shows thirty, and Show more adds thirty, as the iPhone's shelf does, so
 * opening it costs the same however many threads are settled; a search (`all`) lists every match. Memoised as a group is.
 */
const SettledShelfRows = memo(function SettledShelfRows({ rows, all, panes, listedId, focusedId, openKey, liveClock, onOpen, command, settle, busyThreadIds, queuedIds, hosts, projectBusy }: ShelfSelectionScope & {
  readonly rows: readonly SettledShelfRow[]; readonly all: boolean; readonly panes: RowPaneActions; readonly liveClock: boolean; readonly onOpen: (threadId: string) => void
  readonly command: Command; readonly settle: ListSettle; readonly busyThreadIds: readonly string[] | undefined
  readonly queuedIds?: ReadonlySet<string> | undefined; readonly hosts: readonly ListedHost[]
  /** A project is being settled or restored, so each row's Restore project waits, as a folder's does. */
  readonly projectBusy: boolean
}): ReactNode {
  const [shown, setShown] = useState(SETTLED_SHELF_PAGE)
  const isOpen = openMatcher(openKey)
  const limit = all ? rows.length : Math.min(shown, rows.length)
  const more = Math.min(SETTLED_SHELF_PAGE, rows.length - limit)
  return <ul className="thread-folder__rows thread-nav__shelf-rows">
    {rows.slice(0, limit).map(({ row, settledAt }) => renderListPlace({ row, gap: undefined, listedId, focusedId, open: isOpen(row.thread.id), panes, onOpen, busyThreadIds,
      liveClock, command, settle, queued: queuedIds?.has(row.thread.id) === true, settledAt, projectRestore: true, projectBusy: projectBusy && row.settledBy === 'project',
      place: row.project?.title ?? row.provider, host: remoteHostOf(hosts, row) }))}
    {/* A row's place in the list, so the keys reach it after the last row and a scroll rests on it as on a row. */}
    {more > 0 ? <li className="thread-nav__row thread-nav__more">
      <button type="button" className="thread-nav__show-more tt-focusable" {...{ [ROVING_KEY]: 'settled-more' }} onClick={() => setShown(limit + SETTLED_SHELF_PAGE)}
        aria-label={plural(more, { one: `Show ${{ threads: shownCount(more) }} more settled thread`, other: `Show ${{ threads: shownCount(more) }} more settled threads` })}>
        {plural(more, { one: `Show ${{ threads: shownCount(more) }} more`, other: `Show ${{ threads: shownCount(more) }} more` })}
      </button>
    </li> : null}
  </ul>
})

/** A status group's key in the sidebar's toggled set, beside the folders' (ADR-0201). */
export const statusGroupKey = (group: 'working' | 'recent'): string => `group:${group}`

/**
 * One status group (ADR-0201): Working now or Recent, its name and count at its head, which folds it as a folder's head
 * does, and its rows, each naming its project. Memoised as a folder is: its rows are shared across updates.
 */
const StatusGroupView = memo(function StatusGroupView({ group, label, rows, panes, listedId, focusedId, openKey, swarmLeadId, swarmCurrentId, expanded, liveClock, onToggle, onOpen, command, settle, busyThreadIds, gaps, queuedIds, swarmAngles, hosts, onRenaming }: SelectionScope & {
  readonly group: 'working' | 'recent'; readonly label: string; readonly rows: readonly ThreadRow[]; readonly panes: RowPaneActions
  readonly expanded: boolean; readonly liveClock: boolean; readonly onToggle: (key: string) => void; readonly onOpen: (threadId: string) => void
  readonly command: Command; readonly settle: ListSettle; readonly busyThreadIds: readonly string[] | undefined
  /** The held gaps among the group's rows (ADR-0167). */
  readonly gaps: ReadonlyMap<string, HeldGap>
  readonly queuedIds?: ReadonlySet<string> | undefined
  readonly swarmAngles?: ReadonlyMap<string, readonly AgentThread[]> | undefined
  /** The hosts listed once a remote host is connected; a row on a remote one wears its badge. */
  readonly hosts: readonly ListedHost[]
  readonly onRenaming: (threadId: string, renaming: boolean) => void
}): ReactNode {
  const key = statusGroupKey(group)
  const listId = `thread-group-${group}`
  // A held gap is a settled thread's place, not one of the group's threads.
  const count = rows.length - rows.filter(row => gaps.has(row.thread.id)).length
  const isOpen = openMatcher(openKey)
  if (rows.length === 0) return null
  return <div className="thread-folder thread-group" data-group={group} {...{ [ROVING_GROUP]: '' }}>
    <div className="thread-folder__head">
      <button type="button" className="thread-folder__toggle thread-group__toggle tt-focusable" aria-expanded={expanded} aria-controls={listId} onClick={() => onToggle(key)}
        aria-label={plural(count, { one: `${label} ${{ threads: shownCount(count) }} thread`, other: `${label} ${{ threads: shownCount(count) }} threads` })}
        {...{ [ROVING_TOGGLE]: '', [ROVING_KEY]: key }}>
        <ChevronRight size={12} aria-hidden="true" className="thread-folder__chevron" />
        <span className="thread-folder__title">{label}</span>
        <span className="thread-folder__count" aria-hidden="true">{shownCount(count)}</span>
      </button>
    </div>
    {expanded ? <ul className="thread-folder__rows" id={listId}>
      {rows.map(row => renderListPlace({ row, gap: gaps.get(row.thread.id), listedId, focusedId, open: isOpen(row.thread.id), panes, onOpen, busyThreadIds,
        liveClock, command, settle, angles: swarmAngles?.get(row.thread.id), swarmCurrentId: row.thread.id === swarmLeadId ? swarmCurrentId : null, queued: queuedIds?.has(row.thread.id) === true,
        place: row.project?.title ?? row.provider, onRenaming,
        host: remoteHostOf(hosts, row) }))}
    </ul> : null}
  </div>
})

/**
 * "3 need attention" with Dismiss all beside it, under the search, while any thread's failed turn has not been seen
 * (ADR-0092, prototype variant A). It counts failed turns alone: a thread waiting on a permission or a question is the
 * user's to answer and is never counted or dismissed. One press marks every counted thread seen, on every host that holds
 * one. Once the hosts accept it and the line goes, the search field just above takes the focus; when a host keeps its
 * threads as they were, the line stays and so does the focus, on Dismiss all, beside the refusal that says why. While a
 * press is on its way the button keeps the focus and ignores another press, rather than going disabled and dropping it.
 */
function NeedsAttentionLine({ failures, command }: { readonly failures: ReturnType<typeof unseenFailures>; readonly command: Command }): ReactNode {
  const line = useRef<HTMLDivElement>(null)
  /** The search field that takes the focus once an accepted Dismiss all has taken the line away. */
  const handOff = useRef<HTMLInputElement | null>(null)
  const [dismissing, setDismissing] = useState(false)
  const { t } = useLingui()
  const count = failures.length
  useLayoutEffect(() => {
    // The line went: the field takes the focus. It changed instead, as when another failure came: the press is over.
    if (count === 0) handOff.current?.focus()
    handOff.current = null
  }, [count])
  if (!count) return null
  const dismiss = (): void => {
    if (dismissing) return
    const search = line.current?.closest('.thread-nav')?.querySelector<HTMLInputElement>('.threads-search input') ?? null
    setDismissing(true)
    void command({ type: 'dismiss-failures', failures: failures.slice(0, AGENT_DISMISS_FAILURES_MAX) }).then(result => {
      if (result === null || result.error) return
      if (line.current === null) search?.focus()
      else handOff.current = search
    }).finally(() => setDismissing(false))
  }
  return <div ref={line} className="thread-nav__attention">
    <i aria-hidden="true" />
    <span className="thread-nav__attention-count">{plural(count, { one: `${{ threads: shownCount(count) }} needs attention`, other: `${{ threads: shownCount(count) }} need attention` })}</span>
    <button type="button" className="thread-nav__attention-dismiss tt-focusable" aria-label={plural(count, { one: `Dismiss Needs attention on ${{ threads: shownCount(count) }} thread`, other: `Dismiss Needs attention on ${{ threads: shownCount(count) }} threads` })}
      aria-disabled={dismissing || undefined} onClick={dismiss}>{t`Dismiss all`}</button>
  </div>
}

/** The Threads sidebar: project folders of open work, then the Settled shelf. */
export function ThreadSidebar({ state, command, organization, query, threadWords, liveClock = true, onQuery, onOpen: openThread, onNewThread: newThread,
  currentThreadId, listedThreadId, openThreadIds, onOpenBeside: openBeside, onDragThread, title, newThreadError, onDismissNewThreadError, newThreadShortcut, shortcutsLive = false, restartThreads }: PaneActions & {
  readonly state: AgentState
  /**
   * Every thread the host publishes, Watcher's own included, which the page's own list leaves out: the restart band
   * (ADR-0144; Owl only) names Watcher's thread among the ones a limit stopped. The listed threads where absent.
   */
  readonly restartThreads?: readonly AgentThread[] | undefined
  readonly command: Command
  readonly organization: WorkspaceOrganization
  readonly query: string
  /** The threads the search found by what was said in them, whose rows show a quote of it. */
  readonly threadWords?: ThreadWords | undefined
  /** The hidden page heading the frame carries; `null` beside a page that has its own. */
  readonly title?: string | null
  /** False where the page holds its clock still (a capture run); working rows then keep the time they were given. */
  readonly liveClock?: boolean | undefined
  readonly onQuery: (query: string) => void
  readonly onOpen: (threadId: string) => void
  readonly onNewThread: (projectId?: string) => void
  /** A pen, the empty page's button or the chooser refused a creation; shown where Add project shows its own. */
  readonly newThreadError?: string | null | undefined
  readonly onDismissNewThreadError?: (() => void) | undefined
  readonly newThreadShortcut?: ThreadChordLabel | undefined
  /**
   * True on the Threads page, where the window's thread chords (Settings › Keyboard, ADR-0133) land: Settle,
   * Restore and moving between threads. The same list beside another page (PageSidebar) leaves the keys alone.
   */
  readonly shortcutsLive?: boolean | undefined
}): ReactNode {
  const { t, i18n: { locale } } = useLingui()
  const queueOn = useOwlFeature('needs-you-queue')
  const railOn = useOwlFeature('sidebar-rail')
  /** The waiting thread whose card stands popped open beside its rail tile, and that tile (ADR-0135, October 29 amendment). */
  const [railCard, setRailCard] = useState<string | null>(null)
  const railNav = useRef<HTMLElement>(null)
  const [railDismissing, setRailDismissing] = useState(false)
  const railCardId = useId()
  const watchedIds = useWatchedThreadIds()
  const [settledOpen, setSettledOpen] = useState(false)
  const [snoozedOpen, setSnoozedOpen] = useState(false)
  const settledButton = useRef<HTMLButtonElement>(null)
  const { settle, dialog: settleDialog } = useSettleThread(command, settledButton)
  const [isFolderOpen, toggle, wasToggled] = useFolderToggles()
  const folderPeek = useOwlFeature('folder-peek')
  // Worker swarms (Owl, ADR-0162): each lead's angles under its row. Off, nothing is read and no row changes.
  const swarmsOn = useOwlFeature('worker-swarms')
  const hostThreads = state.host.threads
  const listedAs = organization.listedAs
  const swarmAnglesRef = useRef<ReadonlyMap<string, readonly AgentThread[]> | undefined>(undefined)
  const swarmAngles = useMemo(() => {
    const next = swarmsOn ? swarmAnglesByLead(hostThreads, listedAs) : undefined
    const nonEmpty = next !== undefined && next.size > 0 ? next : undefined
    const shared = shareSwarmAnglesByIdentity(swarmAnglesRef.current, nonEmpty)
    swarmAnglesRef.current = shared
    return shared
  }, [swarmsOn, hostThreads, listedAs])
  const { collapsed: railStands, over, closeOver } = useSidebarSize()
  // The rail alone: the sidebar is collapsed and not standing open over the thread.
  const collapsed = railStands && !over
  // A thread chosen from the sidebar over the thread puts it away (ADR-0110, November 5, 2026), and the thread under it
  // never moved. Opening one beside and starting a new one do the same.
  const onOpen = useCallback((threadId: string): void => { closeOver(); openThread(threadId) }, [closeOver, openThread])
  const onOpenBeside = useCallback((threadId: string): void => { closeOver(); openBeside(threadId) }, [closeOver, openBeside])
  const onNewThread = useCallback((projectId?: string): void => { closeOver(); newThread(projectId) }, [closeOver, newThread])
  const app = useOptionalApp()
  const platform: SottoPlatform = app?.platform ?? 'win32'
  const settings = app?.settings
  // Status groups (ADR-0201) are the default. The app reads settings before any page shows; a list drawn without them
  // (outside the app) keeps the folders, as it did before the choice existed.
  const byStatus = (settings?.threadListGrouping ?? 'project') === 'status'
  // Rows carry these labels so their buttons can say their keys; memoised like the New thread label above them.
  const openBesideChord = useMemo(() => {
    const chord = claimedThreadChord(settings, 'open-beside', platform)
    return chord === null ? undefined : { chord, platform, label: threadChordLabel(chord, platform) }
  }, [settings, platform])
  const settleChord = claimedThreadChord(settings, 'settle', platform)
  const restoreChord = claimedThreadChord(settings, 'restore', platform)
  const nextChord = claimedThreadChord(settings, 'next-thread', platform)
  const previousChord = claimedThreadChord(settings, 'previous-thread', platform)
  const waitingChord = claimedThreadChord(settings, 'next-waiting', platform)
  const settleShortcut = useMemo(() => settleChord ? threadChordLabel(settleChord, platform) : undefined, [settleChord, platform])
  const restoreShortcut = useMemo(() => restoreChord ? threadChordLabel(restoreChord, platform) : undefined, [restoreChord, platform])
  // F2 and Shift+F10 on a row (ADR-0164), each standing down where one of dictation's shortcuts means the same keys.
  const renameKey = fixedKeyFree(settings, 'f2', platform), menuKey = fixedKeyFree(settings, 'shift+f10', platform)
  const rowKeys = useMemo(() => ({ rename: renameKey, menu: menuKey }), [renameKey, menuKey])
  // One object for the whole list, rebuilt only when a pane action actually changes: every row compares it.
  const snoozing = useOwlFeature('thread-snooze')
  const snoozes = useThreadSnoozes(state.host.threads)
  const hasFocused = currentThreadId !== null
  const panes = useMemo<PaneActions>(() => ({ currentThreadId, listedThreadId, openThreadIds, onOpenBeside, onDragThread, openBesideChord, settleShortcut, restoreShortcut, rowKeys, snoozing }),
    [currentThreadId, listedThreadId, openThreadIds, onOpenBeside, onDragThread, openBesideChord, settleShortcut, restoreShortcut, rowKeys, snoozing])
  const rowPanes = useMemo<RowPaneActions>(() => ({ hasFocused, onOpenBeside, onDragThread, openBesideChord, settleShortcut, restoreShortcut, rowKeys, snoozing }),
    [hasFocused, onOpenBeside, onDragThread, openBesideChord, settleShortcut, restoreShortcut, rowKeys, snoozing])
  // The thread list and the collapsed rail are each one Tab stop with arrow keys inside (ADR-0164).
  const threadList = useRef<HTMLDivElement>(null)
  const listKeys = useRovingList(threadList, { tree: true })
  const railKeys = useRovingList(railNav, { tree: false })
  // A rail tile reached from the keys says its name beside the rail, as the pointer's tooltip does.
  const railName = useRailFocusName()
  // The held gap (ADR-0167): a row settled by a pointer over the list keeps its place empty until the pointer leaves.
  const { gaps, hold, drop } = useSettleGaps(threadList)
  const settleFromList = useCallback<ListSettle>(async (thread, project, row) => {
    const holding = row !== undefined && hold(thread.id, row)
    const settled = await settle(thread, project)
    if (!settled && holding) drop(thread.id)
    return settled
  }, [settle, hold, drop])
  // The threads standing in Needs you (ADR-0135): their rows in the folders point up to the card rather than saying the need twice.
  const queueEntries = organization.needsYou.entries
  const queuedIds = useMemo(() => queueOn ? new Set(queueEntries.map(entry => entry.row.thread.id)) : undefined, [queueOn, queueEntries])
  // Pointing at a waiting thread's entry in Needs you or its row in a folder lights the other, and the keyboard's focus
  // does the same (Zach's pick B, November 5, 2026). Only the two elements' look changes, so no row draws again for it.
  useEffect(() => {
    if (!queueOn) return undefined
    const root = threadList.current?.closest<HTMLElement>('.thread-nav')
    if (!root) return undefined
    const light = (attribute: string, target: Element | null): void => {
      for (const lit of root.querySelectorAll(`[${attribute}]`)) lit.removeAttribute(attribute)
      const id = target?.closest<HTMLElement>('.needs-you__entry')?.dataset.entryId ?? target?.closest<HTMLElement>('.thread-nav__row[data-in-queue]')?.dataset.inQueue
      if (!id || target === null) return
      const entry = [...root.querySelectorAll<HTMLElement>('.needs-you__entry')].find(item => item.dataset.entryId === id)
      const row = [...root.querySelectorAll<HTMLElement>('.thread-nav__row[data-in-queue]')].find(item => item.dataset.inQueue === id)
      for (const peer of [entry, row]) if (peer !== undefined && !peer.contains(target)) peer.setAttribute(attribute, '')
    }
    const keyboard = (target: EventTarget | null): Element | null => {
      if (!(target instanceof Element)) return null
      try { return target.matches(':focus-visible') ? target : null } catch { return null }
    }
    const pointed = (event: PointerEvent): void => light('data-peer', event.target instanceof Element ? event.target : null)
    const left = (): void => light('data-peer', null)
    const focused = (event: FocusEvent): void => light('data-peer-focus', keyboard(event.target))
    const blurred = (event: FocusEvent): void => { if (!(event.relatedTarget instanceof Node && root.contains(event.relatedTarget))) light('data-peer-focus', null) }
    root.addEventListener('pointerover', pointed)
    root.addEventListener('pointerleave', left)
    root.addEventListener('focusin', focused)
    root.addEventListener('focusout', blurred)
    return () => {
      root.removeEventListener('pointerover', pointed)
      root.removeEventListener('pointerleave', left)
      root.removeEventListener('focusin', focused)
      root.removeEventListener('focusout', blurred)
      light('data-peer', null)
      light('data-peer-focus', null)
    }
  }, [queueOn])
  const heldIds = useMemo(() => new Set(gaps.keys()), [gaps])
  const held = useMemo(() => holdSettledRows(organization.open, organization.settled, heldIds), [organization.open, organization.settled, heldIds])
  const gapsByFolder = useMemo(() => {
    const folders = new Map<string, Map<string, HeldGap>>()
    for (const [threadId, folderId] of held.placed) {
      const gap = gaps.get(threadId)
      if (gap === undefined) continue
      const folder = folders.get(folderId) ?? new Map<string, HeldGap>()
      folder.set(threadId, gap)
      folders.set(folderId, folder)
    }
    return folders
  }, [held.placed, gaps])
  // Status groups (ADR-0201): the open folders' rows, held ones included, as Working now and Recent; the held gaps among them.
  // A row stays in the group it was in while its gap stands (ADR-0167) or while it is being renamed, whatever its thread
  // does meanwhile: moving it would slide rows under a still pointer, or draw the half-typed name's field anew.
  const [renamingIds, setRenamingIds] = useState<ReadonlySet<string>>(() => new Set())
  const onRenaming = useCallback((threadId: string, renaming: boolean): void => setRenamingIds(current => {
    if (current.has(threadId) === renaming) return current
    const next = new Set(current)
    if (renaming) next.add(threadId); else next.delete(threadId)
    return next
  }), [])
  const pinnedGroups = useRef(new Map<string, StatusGroupName>())
  const statusGroups = useMemo(() => {
    if (!byStatus) return undefined
    const pinned = pinnedGroups.current
    const holding = (id: string): boolean => held.placed.has(id) || renamingIds.has(id)
    for (const id of [...pinned.keys()]) if (!holding(id)) pinned.delete(id)
    const groups = groupByStatus(held.open, pinned, organization.wordOnly)
    for (const id of [...held.placed.keys(), ...renamingIds]) if (!pinned.has(id)) pinned.set(id, groups.working.some(row => row.thread.id === id) ? 'working' : 'recent')
    return groups
  }, [byStatus, held.open, held.placed, renamingIds, organization.wordOnly])
  const statusGaps = useMemo(() => new Map([...gaps].filter(([threadId]) => held.placed.has(threadId))), [gaps, held.placed])
  const snoozedFlat = useMemo(() => byStatus ? snoozedShelfRows(organization.snoozed ?? [], organization.wordOnly) : undefined, [byStatus, organization.snoozed, organization.wordOnly])
  // The open threads in the sidebar's order, which moving between threads follows.
  const openOrder = useMemo(() => {
    if (!byStatus) return organization.open.flatMap(folder => folder.rows)
    const groups = statusGroups !== undefined && held.placed.size === 0 && renamingIds.size === 0
      ? statusGroups
      : groupByStatus(organization.open, undefined, organization.wordOnly)
    return [...groups.working, ...groups.recent]
  }, [byStatus, organization.open, organization.wordOnly, statusGroups, held.placed.size, renamingIds.size])
  // A gap whose thread came back (Undo, the shelf's Restore) goes at once, rather than waiting for the pointer to leave.
  const heldSettled = useRef(new Set<string>())
  useEffect(() => {
    const seen = heldSettled.current
    for (const id of gaps.keys()) {
      if (held.placed.has(id)) seen.add(id)
      else if (seen.has(id)) { seen.delete(id); drop(id) }
    }
    for (const id of [...seen]) if (!gaps.has(id)) seen.delete(id)
  }, [gaps, held.placed, drop])
  // The chords that act from anywhere in the window (Settings › Keyboard): Settle and Restore for the focused
  // thread — the same press their row buttons make, worktree question included — and moving between threads in
  // the sidebar's order, the waiting ones included from the Settled shelf too.
  useEffect(() => {
    if (!shortcutsLive) return
    const onKey = (event: globalThis.KeyboardEvent): void => {
      const press = (chord: string | null): boolean => chord !== null && threadChordPressed(event, chord, platform)
      const openRows = openOrder
      if (press(settleChord)) {
        const row = openRows.find(item => item.thread.id === currentThreadId)
        if (!row || row.settledBy !== null || isThreadBusy({ busyThreadIds: state.busyThreadIds }, row.thread.id)) return
        event.preventDefault()
        // The collapsed rail keeps showing the focused thread even once settled, so move on to the top open one.
        const next = collapsed ? openRows.find(item => item.thread.id !== row.thread.id) : undefined
        void settle(row.thread, row.project).then(settled => { if (settled && next) onOpen(next.thread.id) })
        return
      }
      if (press(restoreChord)) {
        const row = organization.settled.flatMap(folder => folder.rows).find(item => item.thread.id === currentThreadId)
        if (!row || row.settledBy !== 'thread' || isThreadBusy({ busyThreadIds: state.busyThreadIds }, row.thread.id)) return
        event.preventDefault()
        void command({ type: 'restore-thread', threadId: row.thread.id })
        return
      }
      const step = press(nextChord) ? 1 : press(previousChord) ? -1 : 0
      if (step !== 0) {
        // The rail groups its tiles independently of the expanded list (ADR-0146). Read the controls it actually
        // draws, including settled waiting/watched tiles, just as its plain arrows do; menus and cards are excluded.
        const order = collapsed && railNav.current
          ? listControls(railNav.current).flatMap(tile => {
            const key = tile.getAttribute(ROVING_KEY)
            return key?.startsWith('rail:') ? [key.slice('rail:'.length)] : []
          })
          : openRows.map(row => row.thread.id)
        if (order.length === 0) return
        const at = order.indexOf(currentThreadId ?? '')
        const target = order[(at === -1 ? (step === 1 ? -1 : 0) : at) + step]
          ?? (step === 1 ? order[0] : order.at(-1))
        if (!target || target === currentThreadId) return
        event.preventDefault()
        onOpen(target)
        return
      }
      if (press(waitingChord)) {
        const waiting = [...openRows, ...organization.settled.flatMap(folder => folder.rows)].filter(item => item.state === 'needs')
        const at = waiting.findIndex(item => item.thread.id === currentThreadId)
        const target = waiting[(at + 1) % Math.max(waiting.length, 1)]
        if (!target || target.thread.id === currentThreadId) return
        event.preventDefault()
        onOpen(target.thread.id)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [shortcutsLive, collapsed, platform, settleChord, restoreChord, nextChord, previousChord, waitingChord, organization, openOrder, currentThreadId, state.busyThreadIds, settle, command, onOpen])
  const listed = listedThreadId ?? currentThreadId
  const searching = query.trim() !== ''
  const connections = state.connections
  // "This computer" is in the interface language, so a change of language names the hosts again.
  const hosts = useMemo(() => listedHosts({ connections }), [connections, locale])
  // Keep main up to date (ADR-0142): this computer's projects only, by their local ID, and only among open work.
  const mainCheckout = useMainCheckoutLines(useOwlFeature('keep-main-current') ? window.sotto?.mainCheckout : undefined)
  const openLookup = useMemo(() => createOpenLookup(openThreadIds), [openThreadIds])
  const toggleRailCard = useCallback((id: string): void => setRailCard(current => current === id ? null : id), [])
  const closeRailCard = useCallback((): void => setRailCard(null), [])
  let swarmFocusLead: string | null = null
  if (swarmAngles !== undefined && currentThreadId !== null) {
    for (const [leadId, angles] of swarmAngles) {
      if (angles.some(angle => angle.id === currentThreadId)) { swarmFocusLead = leadId; break }
    }
  }
  // Open-section selections are resolved first; once every tracked ID is matched in open work, snoozed and settled
  // shelves skip scanning their rows completely.
  const openMatched = { listed: listed === null, focused: currentThreadId === null, openCount: 0, swarm: swarmFocusLead === null }
  const recordMatch = (scope: SelectionScope): SelectionScope => {
    if (scope.listedId !== null) openMatched.listed = true
    if (scope.focusedId !== null) openMatched.focused = true
    if (scope.swarmLeadId !== null) openMatched.swarm = true
    openMatched.openCount += countOpenMembership(scope.openKey)
    return scope
  }
  const allTrackedInOpen = (): boolean => openMatched.listed && openMatched.focused && openMatched.openCount >= openLookup.count && openMatched.swarm
  // Held settle gaps render empty placeholders in open work; skip them so the real settled row keeps its selection.
  const heldGapIds = held.placed.size > 0 ? held.placed : undefined
  const workingSelection = statusGroups ? recordMatch(scopeSelection(statusGroups.working, rowIdOf, listed, currentThreadId, openLookup, swarmFocusLead, heldGapIds)) : undefined
  const recentSelection = statusGroups ? recordMatch(scopeSelection(statusGroups.recent, rowIdOf, listed, currentThreadId, openLookup, swarmFocusLead, heldGapIds)) : undefined
  const openFolderSelections = !statusGroups
    ? held.open.map(folder => recordMatch(scopeSelection(folder.rows, rowIdOf, listed, currentThreadId, openLookup, swarmFocusLead, heldGapIds)))
    : undefined
  const folderView = (section: Section) => (folder: ProjectFolder, index: number): ReactNode => {
    const key = folderKey(section, folder.id)
    const hostId = hosts.length ? hostIdOf(folder.project) ?? hostIdOf({ id: folder.id }) ?? folder.rows[0]?.thread.hostId : undefined
    const selection = section === 'open' && openFolderSelections !== undefined
      ? openFolderSelections[index]!
      : allTrackedInOpen() ? EMPTY_SELECTION : scopeSelection(folder.rows, rowIdOf, listed, currentThreadId, openLookup, swarmFocusLead)
    return <FolderView key={key} folder={folder} section={section} panes={rowPanes} active={state.activeProjectId === folder.id} {...selection} liveClock={liveClock}
      host={hosts.find(item => item.hostId === hostId)} newThreadShortcut={newThreadShortcut} peekEnabled={folderPeek}
      mainCheckout={section === 'open' && mainCheckout.size ? mainCheckout.get(projectWorkingCopyDefaultKey(state, folder.id)) : undefined}
      expanded={searching || isFolderOpen(key)} onToggle={toggle} onOpen={onOpen} onNewThread={onNewThread} command={command} settle={settleFromList} globalLaneBusy={state.globalLaneBusy} busyThreadIds={state.busyThreadIds} indicatorsHidden={queueOn}
      swarmAngles={swarmAngles} gaps={section === 'open' ? gapsByFolder.get(folder.id) : undefined} snoozes={section === 'snoozed' ? snoozes : undefined} queuedIds={queuedIds} />
  }
  const statusGroupFacts = { panes: rowPanes, liveClock, onToggle: toggle, onOpen, command, settle: settleFromList, busyThreadIds: state.busyThreadIds, gaps: statusGaps, queuedIds, swarmAngles, hosts, onRenaming }
  const { open, settled } = organization
  // A tile is found by its thread each time: dismissing or answering can move it to another group, drawn anew.
  const railTileOf = (threadId: string | null): HTMLElement | null => threadId === null ? null
    : [...railNav.current?.querySelectorAll<HTMLElement>('[data-rail-thread]') ?? []].find(tile => tile.dataset.railThread === threadId) ?? null
  // The collapsed rail is mounted by SidebarFrame only while `railStands` is true; skip building it while expanded.
  const railPops = useMemo(() => railStands && railOn && queueOn
    ? new Map(organization.needsYou.entries.filter(entry => entry.action !== 'open').map(entry => [entry.row.thread.id, entry]))
    : undefined, [railStands, railOn, queueOn, organization.needsYou.entries])
  const railEntry = railCard !== null && collapsed ? railPops?.get(railCard) : undefined
  // The card closes when its thread stops waiting, is answered elsewhere, or the rail goes; a focus it held goes back to its tile.
  useLayoutEffect(() => {
    if (railCard === null || railEntry !== undefined) return
    setRailCard(null)
    const active = document.activeElement
    if (active === null || active === document.body) railTileOf(railCard)?.focus()
  }, [railCard, railEntry])
  const threads = state.host.threads
  const restartOn = useRestartStopped()
  const failures = useMemo(() => unseenFailures(threads), [threads])
  const settledThreads = settled.reduce((count, folder) => count + folder.rows.length, 0)
  const settledWorking = settled.reduce((count, folder) => count + folder.working, 0)
  const settledNeeds = settled.reduce((count, folder) => count + folder.needs, 0)
  const settledShown = settledOpen || searching
  const snoozed = organization.snoozed ?? []
  const snoozedThreads = snoozed.reduce((count, folder) => count + folder.rows.length, 0)
  const snoozedShown = snoozedOpen || searching
  // By status each shelf is one list with no project folder (ADR-0201): Snoozed newest activity first, Settled newest
  // settled first. Settled's is put in order only while the shelf is open, so a folded shelf costs an update nothing.
  // The rows a search found only by what was said in them show a quote of it (Zach's pick A, November 19, 2026).
  const wordQuotes = useMemo(() => threadWords && organization.wordOnly ? { query: threadWords.query, matches: threadWords.matches, wordOnly: organization.wordOnly } : null,
    [threadWords, organization.wordOnly])
  const settledFlat = useMemo(() => byStatus && settledShown ? settledShelfRows(settled, organization.wordOnly) : undefined, [byStatus, settledShown, settled, organization.wordOnly])
  const shelfFacts = { panes: rowPanes, liveClock, onOpen, command, settle: settleFromList, busyThreadIds: state.busyThreadIds, queuedIds, hosts }
  // Focused settled thread for the collapsed rail: undefined whenever the focused thread is already open (99% of switches).
  const railSettledListed = useMemo(() => {
    if (!railStands || listed === null) return undefined
    for (const folder of open) if (folder.rows.some(row => row.thread.id === listed)) return undefined
    for (const folder of settled) {
      const found = folder.rows.find(row => row.thread.id === listed)
      if (found !== undefined) return found
    }
    return undefined
  }, [railStands, listed, open, settled])
  const railPool = useMemo(() => {
    if (!railStands) return null
    const railRows = railSettledListed !== undefined ? [...open.flatMap(folder => folder.rows), railSettledListed] : open.flatMap(folder => folder.rows)
    if (!railOn) {
      const restarting = restartOn ? railRows.filter(row => row.state !== 'working' && row.thread.scheduledRestart?.at !== undefined) : []
      return { kind: 'plain' as const, rows: railRows, waitingIds: undefined, restarting }
    }
    // Owl's rail (ADR-0146, Zach's pick C of November 5, 2026): the threads that wait on you or are moving, in a tray for
    // each project with its name at the head, then the resting ones together in one tray at the foot, smaller. The
    // projects come in the order of their first tile, and inside each what waits on you comes first, in the Needs you
    // queue's order with settled threads included and edged in the attention colour, then what is moving. A thread Watcher
    // watches wears the owl at its corner, and shows here even once settled.
    const queued = organization.needsYou.entries.map(entry => entry.row)
    const waitingIds = new Set(queued.map(row => row.thread.id))
    const pool = [...new Map([...queued, ...railRows, ...settled.flatMap(folder => folder.rows).filter(row => watchedIds.has(row.thread.id))].map(row => [row.thread.id, row])).values()]
    const restarting = restartOn ? pool.filter(row => row.state !== 'working' && row.thread.scheduledRestart?.at !== undefined) : []
    return { kind: 'owl' as const, rows: pool, waitingIds, restarting }
  }, [railStands, railOn, open, settled, railSettledListed, organization.needsYou.entries, watchedIds, restartOn])
  // Re-evaluate time-dependent restart labels only for the threads that actually carry a scheduled restart time.
  const railRestartKey = railPool !== null && railPool.restarting.length > 0
    ? railPool.restarting.map(row => `${row.thread.id}:${restartRowWords(row.thread) ?? ''}`).join('\0')
    : ''
  const railCacheRef = useRef(new Map<string, CachedRailEntry>())
  const railModel = useMemo(() => {
    if (railPool === null) {
      railCacheRef.current.clear()
      return null
    }
    const previous = railCacheRef.current
    const nextCache = new Map<string, CachedRailEntry>()
    const statusFor = (row: ThreadRow): { readonly cached: CachedRailEntry | undefined; readonly status: RailStatus } => {
      const cached = previous.get(row.thread.id)
      const timeDependent = restartOn && row.state !== 'working' && row.thread.scheduledRestart?.at !== undefined
      if (cached !== undefined && cached.row === row && cached.restartOn === restartOn && cached.locale === locale && !timeDependent) {
        return { cached, status: cached.status }
      }
      const computed = rowStatus(row, { restart: restartOn })
      const status = cached !== undefined && sameRowStatus(cached.status, computed) ? cached.status : computed
      return { cached, status }
    }
    if (railPool.kind === 'plain') {
      const entries = railPool.rows.map(row => {
        const { status } = statusFor(row)
        nextCache.set(row.thread.id, { row, restartOn, locale, status, owlItem: undefined })
        return { row, status }
      })
      railCacheRef.current = nextCache
      return { kind: 'plain' as const, entries }
    }
    const waitingIds = railPool.waitingIds
    const items: RailItem[] = railPool.rows.map(row => {
      const { cached, status } = statusFor(row)
      const waiting = waitingIds.has(row.thread.id)
      const moving = row.state === 'working' || status.finished || status.prototype || status.background || status.restart
      const resting = !waiting && !moving
      const prevItem = cached?.owlItem
      const item = prevItem !== undefined && prevItem.row === row && prevItem.status === status && prevItem.waiting === waiting && prevItem.resting === resting
        ? prevItem
        : { row, status, waiting, resting }
      nextCache.set(row.thread.id, { row, restartOn, locale, status, owlItem: item })
      return item
    })
    railCacheRef.current = nextCache
    const awake = [...items.filter(item => item.waiting), ...items.filter(item => !item.waiting && !item.resting)]
    const projects = new Map<string, RailItem[]>()
    for (const item of awake) {
      const key = item.row.thread.projectId ?? ''
      let part = projects.get(key)
      if (part === undefined) { part = []; projects.set(key, part) }
      part.push(item)
    }
    const resting = items.filter(item => item.resting)
    return { kind: 'owl' as const, projects: [...projects], resting }
  }, [railPool, restartOn, locale, railRestartKey])
  let collapsedContent: ReactNode = undefined
  if (railModel !== null) {
    const isRailOpen = (id: string): boolean => openLookup.single !== undefined ? id === openLookup.single : openLookup.set !== undefined && openLookup.set.has(id)
    const owlTile = (item: RailItem): ReactNode => {
      const id = item.row.thread.id
      return <OwlRailTile key={id} item={item} panes={rowPanes} current={listed === id} focused={currentThreadId === id} open={isRailOpen(id)}
        busy={isThreadBusy({ busyThreadIds: state.busyThreadIds }, id)} watched={watchedIds.has(id)} pops={railPops?.get(id)}
        cardOpen={railCard === id} railCardId={railCardId} onOpen={onOpen} onToggleCard={toggleRailCard} onCloseCard={closeRailCard}
        command={command} settle={settle} />
    }
    collapsedContent = <nav ref={railNav} aria-label={t`Threads`} data-region-entry="1" onKeyDown={event => { railName.onKeyDown(event); railKeys.onKeyDown(event) }} onFocus={event => { railKeys.onFocus(event); railName.onFocus(event) }} onBlur={railName.onBlur}>
      {railModel.kind === 'owl' ? <>
        {railModel.projects.map(([key, part]) => {
          const project = part[0]!.row.project?.title ?? t`Project`
          return <div key={`project:${key}`} className="thread-nav__rail-group thread-nav__rail-tray thread-nav__rail-project" role="group" aria-label={project}>
            <span className="thread-nav__rail-label" aria-hidden="true">{project}</span>{part.map(owlTile)}
          </div>
        })}
        {railModel.resting.length ? <div className="thread-nav__rail-group thread-nav__rail-tray thread-nav__rail-resting">{railModel.resting.map(owlTile)}</div> : null}
        {railEntry ? <NeedsYouCard id={railCardId} entry={railEntry} state={state} command={command} anchor={() => railTileOf(railCard)} trigger={() => railTileOf(railCard)} placement="beside"
          dismissing={railDismissing} onClose={focusTile => { setRailCard(null); if (focusTile) railTileOf(railCard)?.focus() }}
          onOpen={() => { setRailCard(null); onOpen(railEntry.row.thread.id) }}
          onDismiss={() => {
            setRailDismissing(true)
            void command({ type: 'dismiss-failures', failures: [entryFailure(railEntry)] }).finally(() => setRailDismissing(false))
          }} /> : null}
      </> : railModel.entries.map(({ row, status }) => {
        const id = row.thread.id
        return <PlainRailTile key={id} row={row} status={status} panes={rowPanes} current={listed === id} focused={currentThreadId === id}
          open={isRailOpen(id)} busy={isThreadBusy({ busyThreadIds: state.busyThreadIds }, id)} watched={watchedIds.has(id)}
          onOpen={onOpen} command={command} settle={settle} />
      })}
      {railName.name}
    </nav>
  }
  const snoozedSelection = snoozedShown && snoozedFlat
    ? (allTrackedInOpen() ? EMPTY_SELECTION : scopeSelection(snoozedFlat, rowIdOf, listed, currentThreadId, openLookup))
    : undefined
  const settledSelection = settledShown && settledFlat
    ? (allTrackedInOpen() ? EMPTY_SELECTION : scopeSelection(settledFlat, settledRowIdOf, listed, currentThreadId, openLookup))
    : undefined
  // The chord opens the chooser (what the top button does) only while no thread is focused; a focused thread
  // answers it from its own project's pen instead, so the top button's aria-keyshortcuts stands down then.
  const suffix = newThreadShortcut?.suffix
  const topShortcut = newThreadShortcut ? { title: t({ message: `New thread ${suffix}`, comment: '{suffix} names the keyboard shortcut.' }), keys: currentThreadId === null ? newThreadShortcut.keys : undefined } : undefined
  return <ThreadWordQuotesContext.Provider value={wordQuotes}><SidebarFrame state={state} command={command} label={t`Thread sidebar`} query={query} searchPlaceholder={t`Search threads`} onQuery={onQuery}
    onNew={() => onNewThread()} newLabel={t`New thread`} NewIcon={SquarePen} newShortcut={topShortcut} title={title}
    extraError={newThreadError} onDismissExtraError={onDismissNewThreadError} onProjectAdded={onNewThread} notice={<WorkingThreadsLine threads={state.host.threads} />}
    toast={<SettleToast command={command} threads={state.host.threads} list={threadList} platform={platform} />}
    afterSearch={<>
      {/* When Sotto restarts what a limit stopped, under the search and before what waits on you (ADR-0144; Owl only). */}
      <RestartBands threads={restartThreads ?? threads} command={command} onOpen={onOpen} />
      {queueOn ? <NeedsYouQueue queue={organization.needsYou} state={state} command={command} failures={failures} panes={panes} onOpen={onOpen} /> : <NeedsAttentionLine failures={failures} command={command} />}
    </>}
    collapsedContent={collapsedContent}>
      {/* The thread list: its folders, rows and the Settled shelf are one Tab stop, walked with the arrow keys, and the
          first place F6 lands in the sidebar (ADR-0164). */}
      <div ref={threadList} className="thread-nav__list" data-region-entry="1" onKeyDown={listKeys.onKeyDown} onFocus={listKeys.onFocus}>
      {statusGroups ? <section aria-label={t({ message: 'Open threads', comment: 'The sidebar\'s open threads grouped by status, as a screen reader names the part.' })}>
        {/* The iPhone's groups and order (ADR-0201): Working now, then Recent; Needs you is the card above. */}
        <StatusGroupView group="working" label={t({ message: 'Working now', comment: 'A sidebar group: the open threads whose agent is working.' })} rows={statusGroups.working}
          expanded={searching || !wasToggled(statusGroupKey('working'))} {...workingSelection!} {...statusGroupFacts} />
        <StatusGroupView group="recent" label={t({ message: 'Recent', comment: 'A sidebar group: every other open thread, newest first.' })} rows={statusGroups.recent}
          expanded={searching || !wasToggled(statusGroupKey('recent'))} {...recentSelection!} {...statusGroupFacts} />
        {/* With no thread at all the room says so, once (#1834); with only settled or snoozed ones, the list is caught up. */}
        {!statusGroups.working.length && !statusGroups.recent.length && (searching || !state.host.projects.length || state.host.threads.length)
          ? <p className="thread-nav__empty tt-paragraph">{searching ? t`No matching open threads.` : state.host.projects.length ? t`All caught up.` : t`Add a project folder to start.`}</p> : null}
      </section> : <section aria-label={t`Projects`}>
        {held.open.map(folderView('open'))}
        {!held.open.length ? <p className="thread-nav__empty tt-paragraph">{searching ? t`No matching open threads.` : state.host.projects.length ? t`All caught up.` : t`Add a project folder to start.`}</p> : null}
      </section>}
      {/* Snoozed (ADR-0175; Owl only): threads put away until a time, above Settled, shown while any sleep. */}
      {snoozedThreads ? <section aria-label={t`Snoozed`} className="thread-nav__shelf" {...{ [ROVING_GROUP]: '' }}>
        <button className="thread-nav__settled tt-focusable" type="button" aria-expanded={snoozedShown} onClick={() => setSnoozedOpen(!snoozedOpen)}
          {...{ [ROVING_TOGGLE]: '', [ROVING_KEY]: 'snoozed' }}
          aria-label={plural(snoozedThreads, { one: `Snoozed ${{ threads: shownCount(snoozedThreads) }} thread`, other: `Snoozed ${{ threads: shownCount(snoozedThreads) }} threads` })}>
          <ChevronRight size={13} aria-hidden="true" className="thread-folder__chevron" />
          <span><Trans>Snoozed</Trans></span>
        </button>
        {snoozedShown ? <div>{snoozedFlat ? <SnoozedShelfRows rows={snoozedFlat} snoozes={snoozes} listedId={snoozedSelection!.listedId} focusedId={snoozedSelection!.focusedId} openKey={snoozedSelection!.openKey} {...shelfFacts} /> : snoozed.map(folderView('snoozed'))}</div> : null}
      </section> : null}
      <section aria-label={t`Settled`} className="thread-nav__shelf" {...{ [ROVING_GROUP]: '' }}>
        <button ref={settledButton} className="thread-nav__settled tt-focusable" type="button" aria-expanded={settledShown} onClick={() => setSettledOpen(!settledOpen)}
          {...{ [ROVING_TOGGLE]: '', [ROVING_KEY]: 'settled' }}
          aria-label={[plural(settledThreads, { one: `Settled ${{ threads: shownCount(settledThreads) }} thread`, other: `Settled ${{ threads: shownCount(settledThreads) }} threads` }), settledNeeds ? waitingOnYou(settledNeeds) : '', settledWorking ? workingCount(settledWorking) : ''].filter(Boolean).join(', ')}>
          <ChevronRight size={13} aria-hidden="true" className="thread-folder__chevron" />
          <span><Trans>Settled</Trans></span>
          {!settledShown && !queueOn ? <Indicators working={settledWorking} needs={settledNeeds} /> : null}
        </button>
        {settledShown ? <div>{settledFlat ? <SettledShelfRows rows={settledFlat} all={searching} projectBusy={state.globalLaneBusy} listedId={settledSelection!.listedId} focusedId={settledSelection!.focusedId} openKey={settledSelection!.openKey} {...shelfFacts} /> : settled.map(folderView('settled'))}
          {!(settledFlat ?? settled).length ? <p className="thread-nav__empty tt-paragraph"><Trans>No settled threads.</Trans></p> : null}</div> : null}
      </section>
      {searching && !organization.matching ? <p className="thread-nav__empty tt-paragraph"><Trans>Nothing matches "{query}".</Trans></p> : null}
      </div>
      {/* The worktree question after a Settle. The rail is too narrow to hold it and the list it would sit in is hidden, so
          while the sidebar is collapsed it stands over the window. */}
      {collapsed && settleDialog ? createPortal(settleDialog, document.body) : settleDialog}
  </SidebarFrame></ThreadWordQuotesContext.Provider>
}
