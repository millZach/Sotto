import { focusedComposerField } from '../agents/promptSelection'
import { useShared } from '../agents/stateSharing'
import React, { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { Globe, Minimize2, PanelRight, Pause, Play, X } from 'lucide-react'
import { useLingui } from '@lingui/react/macro'
import type { AgentState } from '../../../shared/agents'
import { asksEveryTime, type BrowserBounds, type BrowserBridge, type BrowserPage, type BrowserTask } from '../../../shared/browser'
import { useOwlFeature } from '../state/owlFeature'
import { pageLabel, useThreadBrowser, useThreadBrowserTasks, type BrowserTaskRead, type ThreadBrowser } from './browserStore'
import { useBrowserPageMount } from './useBrowserPageMount'
import { useOverlayOpen } from './browserOverlay'
import { HostPageView, threadHost, type ThreadHost } from './HostPageView'
import { toolsTarget, useToolsPanelChrome, type ToolsPanelStore } from './toolsPanelStore'
import {
  browserPlayerStore, clampBrowserPlayerRect, BROWSER_PLAYER_MOVE_STEP, BROWSER_PLAYER_MOVE_STEP_LARGE,
  useBrowserPlayerRect, useBrowserPlayerVisibility, type BrowserPlayerStore, type WindowSize,
} from './browserPlayerStore'
import './browserPlayer.css'

function windowSize(): WindowSize { return { width: window.innerWidth, height: window.innerHeight } }

function pageHost(page: BrowserPage | undefined): string {
  if (!page) return ''
  try { return new URL(page.url).host || page.url } catch { return page.url }
}

/**
 * The live page, mounted at this element's rectangle while it is the one thing the player shows. `boundary` is
 * the whole player (the outer `<aside>`, which itself carries `data-covers-native-view` so a page docked
 * elsewhere steps aside for it): passing anything narrower here would make the player's own marker read as an
 * overlay over its own frame, since a ref only excludes elements *inside* it, never its own ancestors.
 */
function BrowserPlayerFrame({ page, mount, boundary, threadId, bridge, onHost }: {
  readonly page: BrowserPage | undefined
  readonly mount: (bounds: BrowserBounds | null) => void
  readonly boundary: React.RefObject<HTMLElement | null>
  readonly threadId: string
  readonly bridge: BrowserBridge | undefined
  /** A paired host's page floats from its pictures (ADR-0198, decision 5), so nothing native is mounted for it. */
  readonly onHost: ThreadHost | undefined
}): ReactNode {
  const { t } = useLingui()
  const host = useRef<HTMLDivElement>(null)
  const covered = useOverlayOpen(boundary, host)
  const show = !onHost && page !== undefined && page.status !== 'unavailable' && covered === false
  useBrowserPageMount(host, show, mount)
  return <div className="browser-player__frame">
    {!page ? null : page.status === 'unavailable' ? <p className="browser-player__frame-note tt-paragraph">{t`This page could not load.`}</p>
      : onHost ? <HostPageView key={page.id} page={page} threadId={threadId} bridge={bridge} shown connected={onHost.connected} link={onHost.link} />
      : <div ref={host} className="browser-player__viewport" data-covered={covered || undefined}>
        {covered ? <p className="browser-player__frame-note tt-paragraph">{t`The page steps aside while a menu or dialog is open.`}</p> : null}
      </div>}
  </div>
}

/** The task the player shows for a thread: its newest, never one on the test iPhone, which floats in the phone player (ADR-0045). */
export function playerTask(tasks: readonly BrowserTask[], threadId: string): BrowserTask | undefined {
  // A background page (ADR-0220) floats only when it waits for the user's answer.
  return tasks.find(item => item.threadId === threadId && !item.device && (!item.background || item.pendingAction !== null))
}

/**
 * Whether the player has a page to draw for `task`. On the quiet pane (ADR-0154; Owl), a task whose page has closed
 * has nothing left to float. Float the browser over the thread asks the same before it is offered.
 */
export function playerHasPage(task: BrowserTask, browser: ThreadBrowser | undefined, quiet: boolean): boolean {
  return !(quiet && browser?.status === 'ready' && !browser.pages.some(item => item.id === task.pageId))
}

export interface BrowserPlayerProps {
  readonly state: AgentState
  readonly focusedThreadId: string | null
  readonly paneThreadIds?: readonly string[] | undefined
  readonly bridge: BrowserBridge | undefined
  readonly store: ToolsPanelStore
  /** Whether a newly opened page opens the player on its own: **Show the browser when an agent opens a page**. */
  readonly autoShow?: boolean
  readonly playerStore?: BrowserPlayerStore
}

/**
 * The focused thread's browser task, floating above the window. Never another thread's, pinned or not: the
 * corner preview it replaces had a pinned-thread exception that let one thread's page float over another's
 * composer (#331); this shows only `focusedThreadId`'s own task. It steps aside, drawing and mounting nothing,
 * while Tools > Browser already shows the same thread's same page, the way the old preview did.
 */
export function BrowserPlayer({ state, focusedThreadId, paneThreadIds = [], bridge, store, autoShow = true, playerStore = browserPlayerStore }: BrowserPlayerProps): ReactNode {
  const { t } = useLingui()
  const chrome = useToolsPanelChrome(store)
  const quietBrowser = useOwlFeature('quiet-browser')
  const tasks = useThreadBrowserTasks(store.browser, focusedThreadId)
  // The host pushes task changes for every thread (ADR-0198). Only the panes and the pin need an initial read:
  // listing every remote thread, even one at a time, can spend the shared socket's 100 requests in a second.
  const hostedBrowser = useOwlFeature('paired-host-browser') && quietBrowser
  const visible = new Set([focusedThreadId, chrome.pinnedThreadId, ...paneThreadIds])
  const localIds: string[] = [], hostReads: BrowserTaskRead[] = []
  for (const thread of state.host.threads) {
    if (!thread.remoteHost) localIds.push(thread.id)
    else if (hostedBrowser && visible.has(thread.id)) {
      const host = threadHost(state, thread.id)
      if (host?.connected && host.browser) hostReads.push({ threadId: thread.id, link: host.link })
    }
  }
  const localThreads = useShared(localIds)
  const remoteThreads = useShared(hostReads)
  useEffect(() => { store.browser.watchTasks(bridge, localThreads) }, [bridge, store, localThreads])
  useEffect(() => {
    for (const { threadId, link } of remoteThreads) store.browser.watchTasks(bridge, [threadId], link)
  }, [bridge, store, remoteThreads])

  // The test iPhone's tasks float in the phone player instead (ADR-0045).
  const task = focusedThreadId === null || !state.host.threads.some(thread => thread.id === focusedThreadId) ? undefined : playerTask(tasks, focusedThreadId)
  const threadId = task?.threadId ?? null
  const taskId = task?.id
  useEffect(() => { if (threadId && taskId) playerStore.taskSeen(threadId, taskId, autoShow) }, [threadId, taskId, autoShow, playerStore])
  useEffect(() => { if (threadId && bridge) void store.browser.activate(bridge, threadId) }, [threadId, bridge, store])

  const visibility = useBrowserPlayerVisibility(playerStore, threadId)
  const threadBrowser = useThreadBrowser(store.browser, threadId)
  const rawRect = useBrowserPlayerRect(playerStore)
  const [size, setSize] = useState<WindowSize>(windowSize)
  useEffect(() => {
    const onResize = (): void => { const next = windowSize(); setSize(next); playerStore.reclamp(next) }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [playerStore])
  const [problem, setProblem] = useState<string | null>(null)
  const [stoppingGrant, setStoppingGrant] = useState(false)
  const [answering, setAnswering] = useState(false)
  useEffect(() => { setProblem(null) }, [taskId])
  const playerRoot = useRef<HTMLElement>(null)

  const pageId = task?.pageId
  const mount = useCallback((bounds: BrowserBounds | null) => { if (threadId && pageId) store.browser.mount(bridge, threadId, pageId, bounds) }, [store, bridge, threadId, pageId])

  if (!task || !threadId) return null
  const thread = state.host.threads.find(item => item.id === threadId)
  if (!thread) return null
  const browserInTools = chrome.open && chrome.surface === 'browser' && toolsTarget(chrome, focusedThreadId) === threadId
  // The quiet pane (ADR-0154; Owl) keeps the player away while Tools shows this thread's browser on any page: the two
  // share one place to draw a page, and the pane's strip offers the agent's page when it is not the one shown.
  const dockedSame = browserInTools && (quietBrowser || threadBrowser?.activePageId === task.pageId)
  if (visibility === 'hidden' || dockedSame || !playerHasPage(task, threadBrowser, quietBrowser)) return null
  // Measure the pane only when drawing the player. `rectFor` remains the one default for drawing, dragging and resizing.
  const rect = rawRect ? clampBrowserPlayerRect(rawRect, size) : playerStore.rectFor(size)

  const page = threadBrowser?.pages.find(item => item.id === task.pageId)
  const titleText = page ? pageLabel(page) : task.description
  const active = task.status === 'working' || task.status === 'paused'
  const actionText = task.pendingAction ? t`Waiting for your answer` : task.status === 'paused' ? t`Browser paused` : task.summary || task.description
  const title = thread.title
  const dotState = task.pendingAction ? 'waiting' : task.status === 'working' ? 'working' : 'idle'
  const grant = threadBrowser?.grant ?? null

  const escape = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    playerStore.shrink(threadId)
    focusedComposerField()?.focus()
  }

  if (visibility === 'shrunk') {
    return <button type="button" className="browser-player-pill tt-focusable" onKeyDown={escape}
      style={{ right: Math.max(8, size.width - rect.x - rect.width), bottom: Math.max(8, size.height - rect.y - rect.height) }}
      aria-label={t({ message: `Show the browser for ${title}: ${actionText}`, comment: '{title} is a thread\'s title; {actionText} says what the browser task is doing.' })} onClick={() => playerStore.restore(threadId)}>
      <Globe size={15} aria-hidden="true" /><span className="browser-player-pill__dot" data-state={dotState} aria-hidden="true" /><span className="browser-player-pill__text">{actionText}</span>
    </button>
  }

  const startDrag = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return
    event.preventDefault()
    const handle = event.currentTarget
    const startX = event.clientX, startY = event.clientY, start = rect
    handle.setPointerCapture?.(event.pointerId)
    const move = (next: globalThis.PointerEvent): void => playerStore.setRect({ ...start, x: start.x + next.clientX - startX, y: start.y + next.clientY - startY }, size)
    const end = (): void => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', end); handle.removeEventListener('pointercancel', end) }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
  }
  const barKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    escape(event)
    if (event.defaultPrevented || event.target !== event.currentTarget) return
    const step = event.shiftKey ? BROWSER_PLAYER_MOVE_STEP_LARGE : BROWSER_PLAYER_MOVE_STEP
    const delta: Partial<Record<string, [number, number]>> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }
    const move = delta[event.key]
    if (!move) return
    event.preventDefault()
    // From `rect`, the placement actually on screen (pane-anchored until the user has ever moved it), never the
    // store's own window-anchored default: a first arrow-key press must continue from there, not jump to it.
    playerStore.setRect({ ...rect, x: rect.x + move[0], y: rect.y + move[1] }, size)
  }
  const startResize = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    const startX = event.clientX, startY = event.clientY, start = rect
    handle.setPointerCapture?.(event.pointerId)
    // From `start` (the rectangle actually on screen), the same rule `startDrag` follows: never the store's own
    // notion of the current placement, which used to disagree with a pane-anchored default and jump on first use.
    const move = (next: globalThis.PointerEvent): void => playerStore.setRect({ ...start, width: start.width + next.clientX - startX, height: start.height + next.clientY - startY }, size)
    const end = (): void => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', end); handle.removeEventListener('pointercancel', end) }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
  }
  const gripKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    escape(event)
    if (event.defaultPrevented) return
    const step = event.shiftKey ? BROWSER_PLAYER_MOVE_STEP_LARGE : BROWSER_PLAYER_MOVE_STEP
    const delta: Partial<Record<string, [number, number]>> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }
    const move = delta[event.key]
    if (!move) return
    event.preventDefault()
    playerStore.setRect({ ...rect, width: rect.width + move[0], height: rect.height + move[1] }, size)
  }
  const moveIntoTools = (): void => {
    void store.showBrowserTask(task, bridge).then(opened => { if (opened) requestAnimationFrame(() => document.getElementById('tools-tab-browser')?.focus()) })
  }
  // Shrink hands focus to the pill that replaces it; Hide hands it to the composer, as Escape already does:
  // neither ever drops keyboard focus to the page body.
  const shrinkToPill = (): void => {
    playerStore.shrink(threadId)
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.browser-player-pill')?.focus())
  }
  const hideToComposer = (): void => {
    playerStore.hide(threadId)
    requestAnimationFrame(() => focusedComposerField()?.focus())
  }
  const answer = (allow: boolean, forThread = false): void => {
    setProblem(null); setAnswering(true)
    void store.browser.answerAction(bridge, task, allow, forThread).then(error => { if (error) setProblem(error) }).finally(() => setAnswering(false))
  }
  const stopGrant = (): void => {
    setStoppingGrant(true); setProblem(null)
    void store.browser.stopGrant(bridge, threadId).then(error => { if (error) setProblem(error) }).finally(() => setStoppingGrant(false))
  }

  return <aside ref={playerRoot} className="browser-player" aria-label={t({ message: `Browser for ${title}`, comment: '{title} is a thread\'s title.' })} data-covers-native-view style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }} onKeyDown={escape}>
    <div className="browser-player__bar" role="group" aria-roledescription={t({ message: 'drag handle', comment: 'What a screen reader calls the bar that moves a floating player, read after its name.' })} tabIndex={0}
      aria-label={t`Move the browser. Drag, or use the arrow keys; hold Shift to move further.`}
      title={t`Drag to move`} onPointerDown={startDrag} onKeyDown={barKeyDown}>
      <Globe size={15} aria-hidden="true" />
      <span className="browser-player__title" title={titleText}>{titleText}</span>
      {pageHost(page) !== titleText ? <span className="browser-player__host">{pageHost(page)}</span> : null}
      <button type="button" className="files-icon tt-focusable" aria-label={t`Move the browser into Tools`} title={t`Move into Tools`} onClick={moveIntoTools}><PanelRight size={15} aria-hidden="true" /></button>
      <button type="button" className="files-icon tt-focusable" aria-label={t`Shrink the browser to a pill`} title={t`Shrink`} onClick={shrinkToPill}><Minimize2 size={15} aria-hidden="true" /></button>
      <button type="button" className="files-icon tt-focusable" aria-label={t`Hide the browser; the agent keeps working`} title={t({ message: 'Hide', comment: 'Hides the browser player.' })} onClick={hideToComposer}><X size={15} aria-hidden="true" /></button>
    </div>
    <BrowserPlayerFrame page={page} mount={mount} boundary={playerRoot} threadId={threadId} bridge={bridge} onHost={thread.remoteHost ? threadHost(state, threadId) : undefined} />
    <div className="browser-player__foot">
      {task.pendingAction ? <div className="browser-player__request" role="group" aria-label={t`Browser action permission`}>
        <p>{task.pendingAction.description}</p>
        <div className="browser-player__request-row">
          <button type="button" className="tt-button tt-button--primary tt-focusable" disabled={answering || task.status === 'paused'} onClick={() => answer(true)}>{t`Allow once`}</button>
          {asksEveryTime(task.pendingAction) ? null : <button type="button" className="tt-button tt-focusable" aria-label={t`Allow this thread to use the browser without asking`} title={t`Allow this thread to use the browser without asking`} disabled={answering || task.status === 'paused'} onClick={() => answer(true, true)}>{t`Allow this thread`}</button>}
          <button type="button" className="tt-button tt-focusable" disabled={answering} onClick={() => answer(false)}>{t`Deny`}</button>
        </div>
      </div> : null}
      <div className="browser-player__status">
        <span className="browser-player__dot" data-state={dotState} aria-hidden="true" /><span className="browser-player__action">{actionText}</span>
        {active ? <button type="button" className="browser-review-link tt-focusable" onClick={() => void store.browser.controlTask(bridge, task, task.status === 'paused' ? 'resume' : 'pause').then(error => setProblem(error))}>
          {task.status === 'paused' ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}{task.status === 'paused' ? t({ message: 'Resume', comment: 'Lets a paused browser task carry on.' }) : t({ message: 'Pause', comment: 'Pauses a browser task.' })}</button> : null}
      </div>
      {!task.pendingAction && grant ? <div className="browser-player__grant">
        <span>{t`Uses the browser without asking`}</span>
        <button type="button" className="browser-review-link tt-focusable" aria-label={t`Stop letting this thread use the browser without asking`} title={t`This thread will ask before opening, clicking or typing again`} disabled={stoppingGrant} onClick={stopGrant}>{t({ message: 'Stop', comment: 'Stops letting this thread use the browser without asking.' })}</button>
      </div> : null}
      {problem ? <p className="browser-review-problem" role="alert">{problem}</p> : null}
    </div>
    <div className="browser-player__grip" role="separator" tabIndex={0} aria-label={t`Resize the browser. Use the arrow keys; hold Shift to resize further.`}
      title={t`Drag to resize`} onPointerDown={startResize} onKeyDown={gripKeyDown} />
  </aside>
}

