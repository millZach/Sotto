import { focusedComposerField } from './promptSelection'
import { useThreadWords } from './useThreadWords'
import { Marked } from '../components/marks'
import React, { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { msg } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { useListedRows } from './unsentThreads'
import type { AgentProject, AgentState } from '../../../shared/agents'
import type { SottoPlatform } from '../../../shared/platform'
import { Button } from '../components/Button'
import { PageWindowControls } from '../components/WindowControls'
import { useOptionalApp } from '../state/AppContext'
import { useWatcherEnabled } from '../state/watcherFeature'
import { useOwlFeature } from '../state/owlFeature'
import { threadsPageState } from './watcherVisibility'
import { useRoomWatcherThreadId } from '../watcher/watcherRoom'
import { useAgents, type AgentConnection } from './AgentContext'
import { creationErrorWords, draftThreads, gateOnCreation, useDraftThreads } from './draftThreads'
import { shownWords, type LaterWords } from './interfaceWords'
import { EMPTY_NEEDS_YOU, organizeWorkspace, threadDescriber, useWordsRevision, type ThreadRow } from './threadFacts'
import { useContinueEnabled } from './continuations'
import { NewThreadDialog } from './NewThreadDialog'
import { beginNewThread, unusedNewThread, type ThreadCreationStart } from './newThread'
import { claimedThreadChord, threadChordLabel, threadChordPressed } from './threadShortcuts'
import { ProviderUpgradeNotice, isRecoveredDraft } from './ProviderUpgradeNotice'
import { EmptyWorkspace, type CarriedDraft } from './EmptyWorkspace'
import { HostUpdateControl } from './HostUpdates'
import { THREAD_PROMPT_ID, focusInPane, threadPromptId } from './paneDom'
import { hasDraftContent, type ThreadDraftStore } from './threadDraftStore'
import { ThreadPane } from './ThreadPane'
import { samePaneWorld } from './paneWorld'
import { ThreadPanes, type PaneChrome, type PaneLabel } from './ThreadPanes'
import { paneGridActions, useClock } from './paneGrid'
import { ThreadSidebar } from './ThreadSidebar'
import { SidebarChromeProvider } from './SidebarFrame'
import { useShared } from './stateSharing'
import { onNewThreadIntent, takeNewThreadIntent } from './threadIntent'
import { qualifyLegacyLayout, isSplit, prune, retarget, setFocused, splitLayoutStore, useSplitLayout, type SplitLayoutStore } from './splitLayout'
import { useThreadSnoozes, useWakeWhenNeeded } from './threadSnooze'

type Command = AgentConnection['command']

/** Put the cursor in the composer of the pane that just appeared, once it has been painted. */
function focusNewComposer(): void {
  window.setTimeout(() => focusedComposerField()?.focus(), 0)
}

/** What a shared tools surface beside the panes receives. It follows the focused thread unless it pins its own. */
export interface ThreadToolsProps {
  readonly focusedThreadId: string | null
  readonly state: AgentState
  readonly command: Command
  /** Opens a thread in a split pane beside the focused thread (used by Tools › Agents › Peer coordination). */
  readonly onOpenBeside?: ((threadId: string) => void) | undefined
}
export type ThreadToolsSlot = (props: ThreadToolsProps) => ReactNode

/** What a per-pane slot receives: that pane's thread, whether it holds focus, and a way to put the cursor in its composer. */
export interface ThreadPaneSlotProps {
  readonly row: ThreadRow
  readonly state: AgentState
  readonly command: Command
  readonly focused: boolean
  readonly focusPrompt: () => void
}
export type ThreadPaneSlot = (props: ThreadPaneSlotProps) => ReactNode

interface ShownPaneProps {
  readonly row: ThreadRow
  readonly state: AgentState
  readonly command: Command
  readonly store: ThreadDraftStore
  readonly focused: boolean
  readonly promptId: string
  readonly error: string | null
  readonly now: number | undefined
  /**
   * The page's clock. Parts of a pane work out what they say from the time as they draw (babysitting's "since"), and the
   * page's clock redrew every pane each time it moved; it still does, so those parts are as fresh as before.
   */
  readonly clock: number
  readonly chrome: PaneChrome
  readonly onOpenBeside: (threadId: string) => void
  readonly tools: boolean
  readonly paneTerminal: ThreadsViewProps['paneTerminal']
  readonly paneWorkingCopy: ThreadPaneSlot | undefined
  readonly paneNotice: ThreadPaneSlot | undefined
  readonly paneDrawer: ThreadPaneSlot | undefined
}

/** A pane is drawn again when its props change, its world as `samePaneWorld` reads it included; nothing else redraws it. */
function samePaneProps(previous: ShownPaneProps, next: ShownPaneProps): boolean {
  for (const key of Object.keys(next) as (keyof ShownPaneProps)[]) if (key !== 'state' && !Object.is(previous[key], next[key])) return false
  return samePaneWorld(previous.state, next.state, next.row.thread.id)
}

/**
 * One thread's pane in the workspace, behind a memo boundary (#993): an update that leaves its thread, the threads related
 * to it and everything else it reads as they were does not draw it again, where every pane was drawn again for every word
 * any thread streamed. Its slots are called here, inside the boundary, from the row and command they are given.
 */
const ShownPane = memo(function ShownPane({ row, state, command, store, focused, promptId, error, now, chrome, onOpenBeside, tools, paneTerminal, paneWorkingCopy, paneNotice, paneDrawer }: ShownPaneProps): ReactNode {
  const threadId = row.thread.id
  const slot: ThreadPaneSlotProps = { row, state, command, focused, focusPrompt: () => focusInPane(threadId) }
  // Every pane carries the same symbols, so nothing in the header comes or goes with focus (ADR-0182).
  return <ThreadPane row={row} state={state} command={command} store={store} focused={focused}
    promptId={promptId} error={error} onOpenBeside={() => onOpenBeside(threadId)} now={now}
    workingCopy={paneWorkingCopy?.(slot)} notice={paneNotice?.(slot)} drawer={paneDrawer?.(slot)}
    chrome={chrome} tools={tools} terminal={paneTerminal?.(slot) ?? false} />
}, samePaneProps)

export interface ThreadsViewProps {
  readonly now?: number | undefined
  /** The update control, seated at the end of the sidebar's foot where the app footer used to carry it. */
  readonly updateControl?: ReactNode
  /** One shared tools panel, rendered beside the thread panes. */
  readonly tools?: ThreadToolsSlot | undefined
  /** Each pane's header carries the Tools symbol, for the shared panel beside the panes (ADR-0182). */
  readonly paneTools?: boolean | undefined
  /** Whether a pane has its own Terminal drawer, and its header the symbol for it, focused or not. */
  readonly paneTerminal?: ((props: ThreadPaneSlotProps) => boolean) | undefined
  /** The working-copy control in each pane's header, after the project title. */
  readonly paneWorkingCopy?: ThreadPaneSlot | undefined
  /** In each pane, directly above its composer. */
  readonly paneNotice?: ThreadPaneSlot | undefined
  /** In every pane, directly after its composer: the pane's own terminal drawer. */
  readonly paneDrawer?: ThreadPaneSlot | undefined
  /**
   * The threads shown in panes, including one hidden by narrow focus, whenever that list changes; an empty list
   * when Threads closes. It is for keeping those threads current and never selects or grants anything.
   */
  readonly onPaneThreadsChange?: ((threadIds: readonly string[]) => void) | undefined
  readonly layoutStore?: SplitLayoutStore | undefined
  /** Test-only: the pane area's size where layout measurement is unavailable. */
  readonly paneAreaWidth?: number | undefined
  readonly paneAreaHeight?: number | undefined
}
export function ThreadsView({ now: fixedNow, updateControl, tools, paneTools = false, paneTerminal, paneWorkingCopy, paneNotice, paneDrawer, onPaneThreadsChange, layoutStore = splitLayoutStore, paneAreaWidth, paneAreaHeight }: ThreadsViewProps): ReactNode {
  const { t } = useLingui()
  const words = useWordsRevision()
  const agents = useAgents()
  const app = useOptionalApp()
  const watcherEnabled = useWatcherEnabled()
  // On Owl the Update all card speaks for older hosts (ADR-0077).
  const updateAll = useOwlFeature('update-all')
  const now = useClock(fixedNow)
  const [query, setQuery] = useState('')
  // The chooser for the top New thread button and the sidebar's own top button; the pen and the empty page's
  // button already know their project and skip it, opening the thread at once (issue #347). Opened by New thread
  // with this draft, it carries that draft into the thread it opens, and closing it lets the draft go with it.
  const [chooser, setChooser] = useState<{ readonly carried?: CarriedDraft } | null>(null)
  // Sotto's words kept as messages and read when shown, so a change of language rewords them; main's as written.
  const [newThreadError, setNewThreadError] = useState<LaterWords | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  // The pane the user just focused, shown at once while main confirms the selection. Once the command
  // settles, the next published state is the truth, so an older echo cannot pull focus back meanwhile.
  const [pending, setPending] = useState<{ readonly threadId: string; readonly settled?: AgentState | null } | null>(null)
  const stateRef = useRef<AgentState | null>(null)
  const lastFocused = useRef<string | null>(null)
  const store = agents.threadDrafts
  // A thread created in this window is shown from its local record until main's state carries it, and every
  // command about it waits for that creation instead of being refused for naming a thread main does not know.
  const drafts = useDraftThreads()
  const published = agents.state
  const publishedRef = useRef(published)
  // Watcher's room keeps the current Watcher; this page lists and selects only the other threads.
  const roomWatcher = useRoomWatcherThreadId()
  const state = useMemo(() => threadsPageState(published, drafts, watcherEnabled, roomWatcher),
    [published, drafts, watcherEnabled, roomWatcher])
  const command = useMemo(() => gateOnCreation(agents.command), [agents.command])
  useEffect(() => { publishedRef.current = published; draftThreads.reconcile(published) }, [published])
  // Derived facts are shared with the ones on screen: an update that did not touch a thread leaves its row,
  // its folder and its pane label at the same reference, so the memoised sidebar and panes below skip it.
  // Rows and folders carry words in the interface language, so a change of language or of its messages describes them
  // again. Otherwise the describer describes only the threads an update changed and hands back the rest as they were.
  const continued = useContinueEnabled()
  const [describeRows] = useState(threadDescriber)
  const rows = useShared(useMemo(() => state === null ? [] : describeRows(state, now, { continued }), [state, now, continued, words]))
  const rowsById = useMemo(() => new Map(rows.map(row => [row.thread.id, row] as const)), [rows])
  const labels = useShared(useMemo(() => new Map<string, PaneLabel>(rows.map(row => [row.thread.id, { title: row.thread.title, providerId: row.providerId, provider: row.provider }] as const)), [rows]))
  // Delegated threads have no row of their own: they live in their delegating thread's Tools › Agents (ADR-0081; Owl only).
  const delegation = useOwlFeature('thread-delegation')
  const swarms = useOwlFeature('worker-swarms')
  const dynamicThreads = useOwlFeature('dynamic-threads')
  const modelRouter = useOwlFeature('model-router')
  const sidebarRows = useListedRows(agents.threadDrafts, rows)
  // Snoozed threads (ADR-0175; Owl only) sit on their own shelf until they wake.
  const snoozes = useThreadSnoozes(state?.host.threads)
  useWakeWhenNeeded(rows, snoozes)
  // Search threads also looks through what was said in each thread, on every computer, once typing pauses.
  const threadWords = useThreadWords(query)
  const hostThreads = state?.host.threads
  const hostProjects = state?.host.projects
  const activeProjectId = state?.activeProjectId ?? null
  const organization = useShared(useMemo(() => hostThreads === undefined || hostProjects === undefined
    ? { open: [], settled: [], needsYou: EMPTY_NEEDS_YOU, matching: 0 }
    : organizeWorkspace({ host: { threads: hostThreads, projects: hostProjects } }, sidebarRows, query, activeProjectId, delegation, now, swarms, snoozes, threadWords?.matches),
    [hostThreads, hostProjects, activeProjectId, sidebarRows, query, delegation, now, swarms, snoozes, words, threadWords]))
  const originalStored = useSplitLayout(layoutStore)
  const stored = useMemo(() => qualifyLegacyLayout(originalStored, state?.hostId), [originalStored, state?.hostId])
  useEffect(() => { if (stored !== originalStored) layoutStore.set(stored) }, [stored, originalStored, layoutStore])
  const activeId = state?.activeThreadId != null && rowsById.has(state.activeThreadId) ? state.activeThreadId : null
  const pendingFocus = pending?.threadId ?? null
  const focusedId = pendingFocus !== null && rowsById.has(pendingFocus) ? pendingFocus : activeId
  // Panes whose thread is missing are left out without forgetting them, so a provider still connecting after a restart keeps
  // its panes. A selection made elsewhere (a new thread or another window) moves only the focused pane; after a restart that is
  // the pane focused when the arrangement was saved.
  const visible = state === null || rows.length === 0 ? stored : prune(stored, id => rowsById.has(id))
  const layout = retarget(visible, lastFocused.current ?? visible.focused, focusedId)
  const paneIds = useShared(isSplit(layout) ? layout.panes : focusedId !== null ? [focusedId] : [])
  // A delegated thread in a pane marks the row it is reached from, the top of its delegation, since it has none of its own.
  // Only the mark: the sidebar's pane actions still go by the threads really in the panes.
  const listedThreadId = focusedId === null ? null : organization.listedAs?.get(focusedId) ?? focusedId

  useEffect(() => { if (layout !== visible) layoutStore.set(layout) }, [layout, visible, layoutStore])
  useEffect(() => {
    if (focusedId === null || !isSplit(layout) || layout.panes.includes(focusedId)) lastFocused.current = focusedId
    if (focusedId !== null && stored.panes.includes(focusedId)) layoutStore.set(setFocused(stored, focusedId))
  }, [focusedId, layout, stored, layoutStore])
  useEffect(() => { stateRef.current = state })
  useEffect(() => {
    if (pending === null || state === null) return
    if (state.activeThreadId === pending.threadId || !rowsById.has(pending.threadId) || (pending.settled !== undefined && state !== pending.settled)) setPending(null)
  }, [pending, state, rowsById])
  // Leaving a thread (or the page) saves its latest revision now instead of after the debounce.
  useEffect(() => () => { if (focusedId !== null) store.flush(focusedId) }, [focusedId, store])
  useEffect(() => () => store.flushAll(), [store])
  // Report the threads on screen once per change, and clear them when Threads closes. A thread main has not
  // taken yet is reported when it lands, since naming an unknown thread would say nothing.
  const paneThreads = useRef({ sent: '[]', notify: onPaneThreadsChange })
  useEffect(() => { paneThreads.current.notify = onPaneThreadsChange })
  const paneKey = JSON.stringify(drafts.length === 0 ? paneIds : paneIds.filter(id => !drafts.some(draft => draft.id === id)))
  useEffect(() => {
    if (paneKey === paneThreads.current.sent) return
    paneThreads.current.sent = paneKey
    paneThreads.current.notify?.(JSON.parse(paneKey) as string[])
  }, [paneKey])
  useEffect(() => {
    const current = paneThreads.current
    return () => { if (current.sent !== '[]') current.notify?.([]) }
  }, [])

  const openThread = useCallback((threadId: string): void => {
    // Switch the pane optimistically (matching `focusPane`), settling back to published state if main rejects or changes it (#2733).
    if (threadId === stateRef.current?.activeThreadId) {
      setPending(null)
      void command({ type: 'select-thread', threadId })
      return
    }
    setPending({ threadId })
    void command({ type: 'select-thread', threadId }).then(
      result => setPending(current => {
        if (current?.threadId !== threadId) return current
        if (result === null || result.activeThreadId !== threadId) return null
        return current.settled === undefined ? { threadId, settled: stateRef.current } : current
      }),
      () => setPending(current => current?.threadId === threadId ? null : current),
    )
  }, [command])
  // A leftover draft taken into a new thread's composer. The coordinator lets its copy go only once main has saved
  // the composer with it, and only if that copy is still the one carried, images included; until then both are kept.
  const placeCarriedDraft = useCallback((threadId: string, carried: CarriedDraft): void => {
    void store.place(threadId, carried).then(placed => {
      if (placed === 'too-long') { setNewThreadError(msg`This draft is too long to add after what the new thread's composer already holds. Nothing was moved, and the draft is still saved.`); return }
      const latest = publishedRef.current
      const sameImages = (latest?.draftAttachments ?? []).map(image => image.id).join('\n') === carried.attachments.map(image => image.id).join('\n')
      if (placed === 'saved' && latest !== null && latest.draft === carried.text && latest.draftThreadId === carried.threadId && sameImages) void command({ type: 'cancel-draft' })
    })
  }, [store, command])
  // Callbacks that cross into the memoised sidebar are hoisted: a fresh function each render would undo the memo.
  // The pane and its composer are on screen before the command is answered; main catches up under the same ID.
  // Shared by every instant-creation entry point: the pen, the empty page's button and the chooser.
  const handleCreationStart = useCallback((start: ThreadCreationStart, carried?: CarriedDraft): void => {
    const projectTitle = publishedRef.current?.host.projects.find(project => project.id === start.thread.projectId)?.title
    draftThreads.open(start.thread, start.created)
    setPending({ threadId: start.thread.id })
    store.restoreRefusedCreation(start.thread.id, start.thread.projectId)
    if (carried) placeCarriedDraft(start.thread.id, carried)
    focusNewComposer()
    void start.created.then(refusal => {
      if (refusal === null) return
      const creationError = creationErrorWords(refusal)
      // A broadcast can confirm creation and release sends before the command's reply is lost.
      if (publishedRef.current?.host.threads.some(thread => thread.id === start.thread.id)) return
      // The pane is gone and gated sends never left the window; retain all its content, not just unsent text.
      const kept = store.carryRefusedCreation(start.thread.id, start.thread.projectId)
      setNewThreadError(!kept ? creationError : projectTitle === undefined
        ? msg({ message: `${{ creationError }} Your prompt and screenshots are kept. Open New thread in the same project to get them back.`, comment: '{creationError} is the sentence that says why the thread could not be made.' })
        : msg({ message: `${{ creationError }} Your prompt and screenshots are kept. Open New thread in ${projectTitle} to get them back.`, comment: '{creationError} is the sentence that says why the thread could not be made.' }))
    })
  }, [store, placeCarriedDraft])
  // The pen and the empty page's button already know their project: the thread opens at once, on the defaults
  // from Settings → Threads, selected and focused; a refusal shows in the sidebar's own error place.
  // Settles once the thread has opened or been refused.
  const createThreadIn = useCallback((project: AgentProject, carried?: CarriedDraft): Promise<void> => {
    const current = stateRef.current
    if (current === null) return Promise.resolve()
    setNewThreadError(null)
    const unused = unusedNewThread(current, project, dynamicThreads && app?.settings?.dynamicThreads?.newThreads === true, store.submissions(),
      modelRouter && app?.settings?.modelRouter?.newThreads === true)
    if (unused) {
      store.restoreRefusedCreation(unused.id, project.id)
      if (carried) placeCarriedDraft(unused.id, carried)
      openThread(unused.id); focusNewComposer(); return Promise.resolve()
    }
    return beginNewThread(current, command, project, undefined, modelRouter).then(start => {
      if ('error' in start) { setNewThreadError(start.error); return }
      handleCreationStart(start, carried)
    })
  }, [command, handleCreationStart, openThread, store, placeCarriedDraft, dynamicThreads, app?.settings?.dynamicThreads?.newThreads, modelRouter, app?.settings?.modelRouter?.newThreads])
  // A new thread in this project, or the chooser when there is none; with a draft, the thread opens with it.
  const startNewThread = useCallback((projectId?: string, carried?: CarriedDraft): Promise<void> => {
    setNewThreadError(null)
    const project = projectId !== undefined ? stateRef.current?.host.projects.find(item => item.id === projectId) : undefined
    if (project) return createThreadIn(project, carried)
    setChooser(carried ? { carried } : {})
    return Promise.resolve()
  }, [createThreadIn])
  const openNewThread = useCallback((projectId?: string): void => { void startNewThread(projectId) }, [startNewThread])
  // A New thread pressed in the sidebar beside another page lands here, once, after the navigation to Threads; one asked
  // for while this page is already open (an activity recording's Attach to a thread) lands at once. A carried draft opens
  // in the new thread's composer, unsent.
  const hasState = state !== null
  useEffect(() => {
    const take = (): void => { const intent = takeNewThreadIntent(); if (intent !== null) void startNewThread(intent.projectId, intent.carried) }
    take()
    return onNewThreadIntent(take)
  }, [hasState, startNewThread])
  // New thread (Ctrl+Shift+N, Cmd+Shift+N on a Mac, until changed on Settings › Keyboard, ADR-0133): a new thread
  // in the focused thread's project, or the chooser when none is focused. Checked against the dictation hotkey
  // like every other chord; an open dialog or a terminal keeps its keys.
  const platform: SottoPlatform = app?.platform ?? 'win32'
  const shortcutChord = claimedThreadChord(app?.settings, 'new-thread', platform)
  // Hoisted rather than a fresh object every render: passed down to the memoised sidebar rows, which compare it.
  const newThreadShortcutLabel = useMemo(() => shortcutChord ? threadChordLabel(shortcutChord, platform) : undefined, [shortcutChord, platform])
  const dismissNewThreadError = useCallback((): void => setNewThreadError(null), [])
  useEffect(() => {
    if (shortcutChord === null) return
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (!threadChordPressed(event, shortcutChord, platform)) return
      event.preventDefault()
      // The focused pane's project, or the chooser: unlike the empty page's own button, this never falls back
      // to the last-active project, since no thread being focused is exactly when the project is unclear.
      openNewThread(focusedId !== null ? rowsById.get(focusedId)?.thread.projectId : undefined)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [shortcutChord, platform, focusedId, rowsById, openNewThread])
  // Focus the prompt (Settings › Keyboard): the cursor lands in the focused pane's composer, the same landing
  // a pane's own actions use. No focused pane, no landing.
  const focusPromptChord = claimedThreadChord(app?.settings, 'focus-prompt', platform)
  useEffect(() => {
    if (focusPromptChord === null || focusedId === null) return
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (!threadChordPressed(event, focusPromptChord, platform)) return
      event.preventDefault()
      focusInPane(focusedId)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [focusPromptChord, platform, focusedId])
  // The pane actions are rebuilt every render from the current layout; the sidebar is handed a stable
  // entry point into the latest one instead.
  const gridRef = useRef<ReturnType<typeof paneGridActions> | null>(null)
  const openBeside = useCallback((threadId: string): void => gridRef.current?.openBesideFocused(threadId), [])
  /** The user put this pane in focus: it takes the selection. Nothing else ever sends select-thread from here. */
  const focusPane = useCallback((threadId: string): void => {
    if (threadId === focusedId) return
    setPending({ threadId })
    void command({ type: 'select-thread', threadId }).then(
      result => setPending(current => {
        if (current?.threadId !== threadId) return current
        if (result === null || result.activeThreadId !== threadId) return null
        return current.settled === undefined ? { threadId, settled: stateRef.current } : current
      }),
      () => setPending(current => current?.threadId === threadId ? null : current),
    )
  }, [command, focusedId])
  // macOS paints its own window controls, so the page keeps no room for ours at its right edge.
  const mac = app?.platform === 'darwin'
  const page = `management-view threads-view${mac ? ' threads-view--mac' : ''}`
  if (state === null) return <div className={mac ? 'threads-view threads-view--bare threads-view--mac' : 'threads-view threads-view--bare'}>
    <p className="tt-paragraph" role="status">{agents.error ?? t`Preparing agent controls…`}</p>
    {/* An error can stand for good, and this page has no sidebar to leave by. */}
    {agents.error && app ? <Button variant="ghost" onClick={() => app.actions.navigate('settings', 'settings-providers')}><Trans>Open Settings</Trans></Button> : null}
    <PageWindowControls />
  </div>
  const grid = paneGridActions({ layout, focusedId, layoutStore, exists: id => rowsById.has(id), open: openThread, focus: focusPane })
  gridRef.current = grid

  const localDraftPresent = focusedId !== null && hasDraftContent(store.draft(focusedId))
  const recoverCommand: Command = async request => {
    if (request.type === 'recover-draft' && hasDraftContent(store.draft(request.threadId))) return state
    return command(request)
  }
  const recoveredDraft = isRecoveredDraft(state)
  const error = state.error ?? agents.error
  const split = paneIds.length >= 2
  const renderPane = (threadId: string, chrome: PaneChrome): ReactNode => {
    const row: ThreadRow | undefined = rowsById.get(threadId)
    if (row === undefined) return null
    const focused = threadId === focusedId
    return <ShownPane row={row} state={state} command={command} store={store} focused={focused}
      promptId={split ? threadPromptId(threadId) : THREAD_PROMPT_ID} error={focused ? error : null} now={fixedNow} clock={now} chrome={chrome}
      onOpenBeside={openBeside} tools={paneTools} paneTerminal={paneTerminal}
      paneWorkingCopy={paneWorkingCopy} paneNotice={paneNotice} paneDrawer={paneDrawer} />
  }

  return <SidebarChromeProvider updateControl={updateControl}><Marked>{marks => <div className={page} data-room-backdrop="" {...marks}>
    {chooser !== null && <NewThreadDialog state={state} command={command}
      onClose={() => setChooser(null)}
      onCreating={start => { setChooser(null); handleCreationStart(start, chooser.carried) }}
      onCreated={() => { setChooser(null); focusNewComposer() }} />}
    <ThreadSidebar state={state} command={command} organization={organization} query={query} threadWords={threadWords} liveClock={fixedNow === undefined} onQuery={setQuery} onOpen={openThread} onNewThread={openNewThread}
      currentThreadId={focusedId} listedThreadId={listedThreadId} openThreadIds={paneIds} onOpenBeside={openBeside} onDragThread={setDragging}
      newThreadError={shownWords(newThreadError)} onDismissNewThreadError={dismissNewThreadError} newThreadShortcut={newThreadShortcutLabel} shortcutsLive
      restartThreads={published?.host.threads} />
    {/* A region for F6 only while it holds no pane: the empty page's New thread (ADR-0164). */}
    <section className="thread-workspace" data-room-backdrop="" data-region="room" aria-label={t`Thread workspace`}>
      {/* Before the panes, so it comes first in keyboard order; it sits in the top strip beside the window controls. */}
      {updateAll ? null : <HostUpdateControl />}
      {recoveredDraft ? <ProviderUpgradeNotice state={state} command={recoverCommand} threadId={focusedId ?? undefined} localDraftPresent={localDraftPresent} /> : null}
      <div className="thread-workspace__body" data-room-backdrop="" data-panes={paneIds.length > 0 || undefined}>
        {paneIds.length || dragging !== null
          ? <ThreadPanes layout={layout} paneIds={paneIds} rows={labels} focusedId={focusedId} dragging={dragging} renderPane={renderPane}
            onFocusPane={focusPane} onLayoutChange={next => layoutStore.set(next)} onDrop={(threadId, target) => { setDragging(null); grid.onDrop(threadId, target) }} onClosePane={grid.close} measuredWidth={paneAreaWidth} measuredHeight={paneAreaHeight} />
          : null}
        {!paneIds.length ? <EmptyWorkspace state={state} command={command} error={error}
          onNewThread={() => openNewThread(state.activeProjectId ?? undefined)} onNewThreadWithDraft={draft => startNewThread(state.activeProjectId ?? undefined, draft)}
          onOpenThread={threadId => { focusPane(threadId); focusNewComposer() }} /> : null}
        {tools ? <div className="thread-workspace__tools">{tools({ focusedThreadId: focusedId, state, command, onOpenBeside: openBeside })}</div> : null}
      </div>
    </section>
    <PageWindowControls />
  </div>}</Marked></SidebarChromeProvider>
}
