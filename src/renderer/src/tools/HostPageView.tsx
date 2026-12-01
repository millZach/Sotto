import React, { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Server } from 'lucide-react'
import { useLingui } from '@lingui/react/macro'
import type { AgentState } from '../../../shared/agents'
import type { BrowserBridge, BrowserPage } from '../../../shared/browser'
import { parseHostEntityKey } from '../../../shared/clientIdentity'
import type { HostBrowserFrame, HostPageInputRequest } from '../../../shared/hostBrowser'
import { pageLabel } from './browserStore'

/** The host a paired host's thread runs on, as this window last heard: its name, whether it is connected, and whether it offers the browser. */
/** `link` numbers the connection, so a page watched over one that was replaced is watched again over the new one. */
export interface ThreadHost { readonly hostId: string; readonly name: string; readonly connected: boolean; readonly browser: boolean; readonly link: number }

/** The paired host `threadId` runs on, or undefined for a thread on this computer (ADR-0198). */
export function threadHost(state: AgentState | null | undefined, threadId: string): ThreadHost | undefined {
  const hostId = parseHostEntityKey(threadId)?.hostId
  const connection = hostId ? state?.connections?.find(item => item.hostId === hostId && item.kind === 'remote') : undefined
  return connection ? { hostId: connection.hostId, name: connection.name, connected: connection.connected, browser: connection.browser !== undefined, link: connection.browser ?? 0 } : undefined
}

/** Says on the pane's row which machine a page runs on (ADR-0198, decision 6), as a paired host's terminal does. */
export function BrowserMachine({ machine }: { readonly machine: string }): ReactNode {
  const { t } = useLingui()
  return <span className="terminal-machine" title={t({ message: `This page runs on ${machine}`, comment: '{machine} is the name of a paired host, as in forge.' })}>
    <Server size={13} aria-hidden="true" /><bdi>{t({ message: `on ${machine}`, comment: '{machine} is the name of a paired host, as in forge. Says which machine a browser page runs on.' })}</bdi>
  </span>
}

/**
 * The newest picture of each page shown lately, in memory only, so a pane or player that opens again, or a host that is
 * away, still shows where the page was. It holds a few pages' last pictures and nothing else.
 */
const LAST_FRAMES = new Map<string, HostBrowserFrame>()
const LAST_FRAMES_KEPT = 8
function keepFrame(frame: HostBrowserFrame): void {
  LAST_FRAMES.delete(frame.pageId)
  LAST_FRAMES.set(frame.pageId, frame)
  for (const pageId of LAST_FRAMES.keys()) { if (LAST_FRAMES.size <= LAST_FRAMES_KEPT) break; LAST_FRAMES.delete(pageId) }
}

/** Chromium's modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. */
export function inputModifiers(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)
}
const BUTTONS = ['left', 'middle', 'right'] as const
/**
 * A key press as Chromium takes it. Tab and Shift+Tab, and F6 for the window's regions, are left to the window, so the
 * keyboard can always leave the page (Zach, November 9). Escape goes to the page, as it does on this computer's pages.
 */
export function keyInput(event: { key: string; code: string; keyCode: number; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }, action: 'down' | 'up'): HostPageInputRequest | null {
  // Paste is the window's: its paste event sends this computer's clipboard as text, which a key press would not carry.
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') return null
  if (event.key === 'Tab' || event.key === 'F6' || event.key === 'Unidentified' || event.key === 'Process' || event.key.length > 32 || event.code.length > 32) return null
  const typed = event.key === 'Enter' ? '\r' : event.key.length === 1 && !event.ctrlKey && !event.metaKey ? event.key : undefined
  return { type: 'key', action, key: event.key, code: event.code, keyCode: Math.min(255, Math.max(0, event.keyCode)), ...typed ? { text: typed } : {}, modifiers: inputModifiers(event) }
}
/** How close in time and place a press must follow the last to count as a double or triple click, as most systems take it. */
export const MULTI_CLICK_MS = 500
const MULTI_CLICK_DISTANCE = 4
type PointerAt = { readonly button: number; readonly x: number; readonly y: number }
const near = (a: PointerAt, b: PointerAt): boolean => Math.abs(a.x - b.x) <= MULTI_CLICK_DISTANCE && Math.abs(a.y - b.y) <= MULTI_CLICK_DISTANCE
/**
 * Counts presses into single, double and triple clicks. A pointer event's own `detail` is 0 in Chromium, so it can't say.
 * A release away from its press was a drag, which starts the count again.
 */
export function clickCounter(now: () => number = () => performance.now()): { press(at: PointerAt): number; release(at: PointerAt): void } {
  let last: (PointerAt & { readonly at: number; readonly count: number }) | null = null
  return {
    press: press => {
      const at = now()
      const again = last && last.button === press.button && at - last.at <= MULTI_CLICK_MS && near(press, last)
      const count = again ? Math.min(3, last!.count + 1) : 1
      last = { ...press, at, count }
      return count
    },
    release: release => { if (last && last.button === release.button && !near(release, last)) last = null },
  }
}

/**
 * Where a point in the pane is on the page. The picture is drawn from the top left at its own size, or shrunk to fit and
 * never enlarged (`object-fit: scale-down`), and it may hold more pixels than the page has CSS pixels (a page drawn at a
 * higher device scale, or shrunk by the host to fit a smaller pane). So the point is mapped through the size the picture
 * is drawn at to the page's own size, which the host reads from Chromium for each picture.
 */
export function pagePoint(point: { x: number; y: number }, box: { width: number; height: number }, picture: { width: number; height: number } | null, page: { width: number; height: number } | null): { x: number; y: number } {
  const source = picture && picture.width > 0 && picture.height > 0 ? picture : page && page.width > 0 && page.height > 0 ? page : null
  if (!source || box.width <= 0 || box.height <= 0) return { x: Math.max(0, Math.round(point.x)), y: Math.max(0, Math.round(point.y)) }
  const shrink = Math.min(1, box.width / source.width, box.height / source.height)
  const drawn = { width: source.width * shrink, height: source.height * shrink }
  const target = page && page.width > 0 && page.height > 0 ? page : source
  const x = point.x * target.width / drawn.width, y = point.y * target.height / drawn.height
  return { x: Math.max(0, Math.min(8192, Math.round(x))), y: Math.max(0, Math.min(8192, Math.round(y))) }
}

/**
 * The user's input for one page, sent one request at a time in the order it was made. A pointer that only moves keeps
 * one move waiting, the newest, so moving across the pane never queues requests ahead of a click or a key: those go
 * first, and a press is sent with a move to its own point before it, so the page sees the pointer arrive where it is
 * pressed. A move that is lost is not said; a lost click or key is.
 */
export class PageInputQueue {
  private readonly queue: HostPageInputRequest[] = []
  private move: Extract<HostPageInputRequest, { type: 'mouse' }> | null = null
  private sent: { x: number; y: number } | null = null
  private busy = false

  constructor(private readonly deliver: (input: HostPageInputRequest) => Promise<{ ok: boolean; message?: string }>, private readonly report: (outcome: { ok: true } | { ok: false; message?: string }) => void) {}

  /** The pointer moved: this takes the place of any move still waiting. */
  pointer(move: Extract<HostPageInputRequest, { type: 'mouse' }>): void {
    this.move = move
    this.pump()
  }

  /** A press or release, a key, typed text or a scroll, sent ahead of any move still waiting. */
  push(input: HostPageInputRequest): void {
    if (input.type === 'mouse' && input.action !== 'move') {
      const waiting = this.move
      this.move = null
      const last = this.queue.findLast(item => item.type === 'mouse')
      const at = last?.type === 'mouse' ? { x: last.x, y: last.y } : this.sent
      if (!at || at.x !== input.x || at.y !== input.y) {
        // Held buttons stay held on the way to a release; nothing is held on the way to a press from a hover.
        const holding = input.action === 'up' ? input.button : waiting && waiting.button !== 'none' ? waiting.button : 'none'
        this.queue.push({ type: 'mouse', action: 'move', x: input.x, y: input.y, button: holding, clickCount: 0, modifiers: input.modifiers })
      }
    }
    this.queue.push(input)
    this.pump()
  }

  /** Forgets what has not been sent, as when the page or its host goes. */
  clear(): void { this.queue.length = 0; this.move = null; this.sent = null }

  private pump(): void {
    if (this.busy) return
    const next = this.queue.shift() ?? this.move
    if (!next) return
    if (next === this.move) this.move = null
    this.busy = true
    const moved = next.type === 'mouse' && next.action === 'move'
    // Only a new action that arrives says the page is reachable again: a move, a release or a key let go may follow a
    // press that was lost, and must not take its warning away.
    const fresh = next.type === 'mouse' ? next.action === 'down' : next.type === 'key' ? next.action === 'down' : true
    void this.deliver(next).then(result => result.ok ? { ok: true as const } : { ok: false as const, ...result.message ? { message: result.message } : {} }, () => ({ ok: false as const }))
      .then(outcome => {
        this.busy = false
        // Where the pointer is on the page is known only from a mouse event that arrived.
        if (next.type === 'mouse') this.sent = outcome.ok ? { x: next.x, y: next.y } : null
        // A lost hover is not worth a warning; the next input says whether the page is reachable.
        if (outcome.ok ? fresh : !moved) this.report(outcome)
        this.pump()
      })
  }
}

/** The pane's size, as the page lays out at, within what a host takes. */
function pageSize(element: HTMLElement): { width: number; height: number } | null {
  const width = Math.round(element.clientWidth), height = Math.round(element.clientHeight)
  return width >= 100 && height >= 100 ? { width: Math.min(width, 4096), height: Math.min(height, 4096) } : null
}

/**
 * A page in a paired host's browser, drawn from the pictures the host sends while it is shown here, newest first, and
 * driven by the user's own clicks, keys, typed text and scrolls, which go to the page on the host (ADR-0198, decision 5).
 * The page lays out at this element's size. While the host is away the last picture stays, greyed, and nothing is sent.
 * Pictures are kept only as the one on screen.
 */
export function HostPageView({ page, threadId, bridge, shown, connected, link = 0 }: {
  readonly page: BrowserPage; readonly threadId: string; readonly bridge: BrowserBridge | undefined
  readonly shown: boolean; readonly connected: boolean
  /** The host connection's number: a new one means the last one's watch ended with it, so the page is watched again. */
  readonly link?: number
}): ReactNode {
  const { t } = useLingui()
  const element = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<{ width: number; height: number } | null>(null)
  const [frame, setFrame] = useState<HostBrowserFrame | null>(() => LAST_FRAMES.get(page.id) ?? null)
  // What did not reach the host, said over the picture until the next picture comes. One about input also goes when the
  // next input reaches the page, since a still page sends no picture.
  const [problem, setProblem] = useState<{ readonly message: string; readonly from: 'input' | 'watch' } | null>(null)
  const target = { threadId, workspaceId: page.workspace.workspaceId, pageId: page.id }
  const targetKey = `${target.workspaceId}:${target.pageId}`
  // A hidden or minimised window shows no page, so it is sent no pictures (ADR-0198, decision 5).
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden')
  useEffect(() => {
    const changed = (): void => setVisible(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', changed)
    return () => document.removeEventListener('visibilitychange', changed)
  }, [])
  const live = shown && connected && visible && bridge !== undefined

  useEffect(() => {
    const host = element.current
    if (!host) return
    const measure = (): void => setSize(current => { const next = pageSize(host); return next?.width === current?.width && next?.height === current?.height ? current : next })
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (!bridge) return
    return bridge.onFrame(next => { if (next.pageId !== page.id) return; keepFrame(next); setFrame(next); setProblem(null) })
  }, [bridge, page.id])
  // Watching follows the pane's size: a pause after a resize sends one watch, which takes the place of the last.
  useEffect(() => {
    if (!live || !size) return
    const timer = setTimeout(() => {
      void bridge.watch({ ...target, size }).then(result => { if (!result.ok) setProblem({ message: result.error.message, from: 'watch' }) },
        () => setProblem({ message: t`The host didn't answer, so this picture may be old. Nothing was changed. Try again.`, from: 'watch' }))
    }, 120)
    return () => clearTimeout(timer)
    // The target is read through its key, so a new object for the same page does not watch again.
  }, [live, bridge, targetKey, size?.width, size?.height, link])
  useEffect(() => {
    if (!live) return
    return () => { void bridge.unwatch(target).catch(() => undefined) }
  }, [live, bridge, targetKey, link])

  // The page's input goes through one queue, kept across renders, which reads the bridge and page through a ref.
  const lost = t`Your click or key didn't reach the page. Nothing was changed there. Try again.`
  const latest = useRef({ bridge, target, lost })
  latest.current = { bridge, target, lost }
  const [inputs] = useState(() => new PageInputQueue(
    async input => {
      const { bridge: current, target: to } = latest.current
      if (!current) return { ok: false }
      const result = await current.input({ ...to, input })
      return result.ok ? { ok: true } : { ok: false, message: result.error.message }
    },
    outcome => {
      if (outcome.ok) { setProblem(current => current?.from === 'input' ? null : current); return }
      setProblem({ message: outcome.message ?? latest.current.lost, from: 'input' })
    },
  ))
  // A page or host that goes takes what was still waiting with it.
  useEffect(() => { if (!live) inputs.clear() }, [live, targetKey, link, inputs])
  const send = useCallback((input: HostPageInputRequest): void => { if (live) inputs.push(input) }, [live, inputs])
  const shownFrame = useRef(frame)
  shownFrame.current = frame
  // The picture's own pixels, once the picture that holds them has loaded; until then the page's size stands in for them.
  const loaded = useRef<{ readonly frame: HostBrowserFrame; readonly width: number; readonly height: number } | null>(null)
  /** Where a point in the pane is on the page, through the picture drawn there now (`pagePoint`). */
  const at = (event: { clientX: number; clientY: number }): { x: number; y: number } => {
    const rect = element.current!.getBoundingClientRect()
    const drawn = shownFrame.current
    const natural = loaded.current && loaded.current.frame === drawn ? { width: loaded.current.width, height: loaded.current.height } : null
    return pagePoint({ x: event.clientX - rect.left, y: event.clientY - rect.top }, rect, natural, drawn ? { width: drawn.width, height: drawn.height } : null)
  }
  const [counter] = useState(() => clickCounter())
  const clicks = useRef<Partial<Record<number, number>>>({})
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!live) return
    inputs.pointer({ type: 'mouse', action: 'move', ...at(event), button: event.buttons & 1 ? 'left' : event.buttons & 4 ? 'middle' : event.buttons & 2 ? 'right' : 'none', clickCount: 0, modifiers: inputModifiers(event) })
  }
  const onPointerButton = (event: React.PointerEvent<HTMLDivElement>, action: 'down' | 'up'): void => {
    const button = BUTTONS[event.button]
    if (!button) return
    if (action === 'down') { element.current?.focus(); event.currentTarget.setPointerCapture?.(event.pointerId) }
    event.preventDefault()
    // A release carries the count its press had, so a double click's second press and release both say two.
    const where = { button: event.button, x: event.clientX, y: event.clientY }
    const clickCount = action === 'down' ? counter.press(where) : clicks.current[event.button] ?? 1
    if (action === 'down') clicks.current[event.button] = clickCount
    else counter.release(where)
    send({ type: 'mouse', action, ...at(event), button, clickCount, modifiers: inputModifiers(event) })
  }
  // Wheel events are taken here rather than scrolling the window behind the page, so the listener is not passive.
  useEffect(() => {
    const host = element.current
    if (!host) return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? host.clientHeight : 1
      const clamp = (value: number): number => Math.max(-4096, Math.min(4096, Math.round(value * scale)))
      send({ type: 'wheel', ...at(event), deltaX: clamp(event.deltaX), deltaY: clamp(event.deltaY), modifiers: inputModifiers(event) })
    }
    host.addEventListener('wheel', onWheel, { passive: false })
    return () => host.removeEventListener('wheel', onWheel)
  }, [send])
  const onKey = (event: React.KeyboardEvent<HTMLDivElement>, action: 'down' | 'up'): void => {
    if (event.target !== event.currentTarget || event.nativeEvent.isComposing) return
    const input = keyInput(event, action)
    if (!input) return
    event.preventDefault(); event.stopPropagation()
    send(input)
  }

  const label = pageLabel(page)
  return <div className="browser-viewport host-page" data-off={!connected || undefined}>
    <div ref={element} className="host-page__picture tt-focusable" tabIndex={0} role="application"
      aria-label={t({ message: `Page: ${label}`, comment: '{label} is a browser page\'s title or host. The page runs on a paired host and is drawn here from its pictures.' })}
      onPointerDown={event => onPointerButton(event, 'down')} onPointerUp={event => onPointerButton(event, 'up')} onPointerMove={onPointerMove}
      onContextMenu={event => event.preventDefault()} onKeyDown={event => onKey(event, 'down')} onKeyUp={event => onKey(event, 'up')}
      onPaste={event => { const text = event.clipboardData.getData('text/plain').slice(0, 4000); if (text) { event.preventDefault(); send({ type: 'text', text }) } }}
      onCompositionEnd={event => { if (event.data) send({ type: 'text', text: event.data.slice(0, 4000) }) }}>
      {frame ? <img onLoad={event => { const image = event.currentTarget; if (frame && image.naturalWidth > 0 && image.naturalHeight > 0) loaded.current = { frame, width: image.naturalWidth, height: image.naturalHeight } }} className="host-page__frame" src={`data:image/jpeg;base64,${frame.data}`} alt="" draggable={false} data-size={`${frame.width}x${frame.height}`} /> : null}
    </div>
    {problem ? <p className="browser-problem host-page__problem" role="alert">{problem.message}</p> : null}
  </div>
}
