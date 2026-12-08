import React, { createContext, startTransition, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ResponseStreamingProvider } from './responseStreaming'
import { flushSync } from 'react-dom'
import { msg } from '@lingui/core/macro'

import type { AgentBridge, AgentCommand, AgentState, AgentThread, AgentThreadDetail, AgentThreadDetailUpdate } from '../../../shared/agents'
import { applyAgentThreadDetailDelta, isAgentThreadDetailDelta } from '../../../shared/agentThreadDetail'
import { LANELESS_THREAD_COMMAND_TYPES, THREAD_SCOPED_COMMAND_TYPES } from '../../../shared/threadLanes'
import { askedAtOf, onWholeRead, threadRevisionOf, wrapAgentBridge } from './agentStateCatalogs'
import { clearShellCache, readShellCache, writeShellCache } from './shellCache'
import type { AppSettings } from '../../../shared/settings'
import { createStateSharing } from './stateSharing'
import { ThreadSwitchClock } from './threadSwitchClock'
import { ThreadDraftStore } from './threadDraftStore'
import { approximateDetailBytes } from './detailCacheSize'
import { requestAnswerStore } from './requests/requestAnswers'
import { answeredChoices } from './requests/answeredChoices'
import { useWatcherEnabled } from '../state/watcherFeature'
import { useInterfaceLanguageState } from '../state/interfaceLanguage'
import { shownWords, type LaterWords } from './interfaceWords'
import { visibleWatcherState, watcherThreadVisible } from './watcherVisibility'

export interface AgentConnection {
  readonly state: AgentState | null
  readonly error: string | null
  readonly command: (command: AgentCommand) => Promise<AgentState | null>
  readonly threadDrafts: ThreadDraftStore
}

/** How many threads' histories the window keeps once it stops looking at them. */
const DETAIL_CACHE_LIMIT = 16
/** Small slack above held + viewed threads before pruning stale entries from the per-thread splice cache. */
const SPLICED_CACHE_SLACK = 4

interface SplicedThreadEntry {
  readonly original: AgentThread
  readonly held: AgentThreadDetail | undefined
  readonly loading: boolean
  readonly result: AgentThread
}

/** Either the already-computed hidden-window key or the last committed list to compute it from lazily if the window hides. */
type CommittedThreadsState =
  | { readonly kind: 'key'; readonly value: string }
  | { readonly kind: 'list'; readonly threads: readonly AgentThread[] }
/** At most one cache write per this long; the shell arrives as often as a provider streams. */
export const SHELL_CACHE_INTERVAL_MS = 2_000
/**
 * A shell found too large for the cache is serialized again only this long after, or at once when the window lists fewer
 * threads. The cache is empty meanwhile, so nothing in it can go stale. On November 20, 2026 the owner's 4 MB shell was
 * serialized every 2 s only to be thrown away, about 1 s of the window a minute (#2733).
 */
export const SHELL_CACHE_RETRY_MS = 60_000
/** Commands that only ask what an action would do; their answers stay with the dialog that asked. */
const PREVIEW_COMMANDS: ReadonlySet<AgentCommand['type']> = new Set(['preview-reclaim-thread-worktree', 'preview-delete-thread', 'preview-clear-threads'])
/** Said when main gave no reason in words: a code, a schema failure or nothing at all. */
const COMMAND_UNCONFIRMED = msg`The action could not be confirmed. Your draft is retained; check the connection before retrying.`

/**
 * Main's own sentence for a command that failed, such as which host is disconnected, or the unconfirmed sentence,
 * kept as a message until it is shown.
 */
function commandFailureWords(error: unknown): LaterWords {
  const said = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:[A-Za-z]*Error: )?/u, '').trim() : ''
  return /^\S.*\s.*[.!?]$/su.test(said) && !isJson(said) ? said : COMMAND_UNCONFIRMED
}
/** The words of a failed command as shown now. */
export function commandFailure(error: unknown): string { return shownWords(commandFailureWords(error)) }
/** A schema failure's message is its issues as JSON; a host's name may still open a sentence with a bracket. */
function isJson(text: string): boolean {
  try { JSON.parse(text); return true } catch { return false }
}

export function useAgentConnection(bridge: AgentBridge | undefined): AgentConnection {
  const watcherEnabled = useWatcherEnabled()
  const watcherEnabledRef = useRef(watcherEnabled)
  watcherEnabledRef.current = watcherEnabled
  // A connection owns its command lane and draft durability knowledge. Neither page
  // navigation nor outstanding writes create a new store; a different bridge does.
  // `observed` counts the broadcasts that arrived; `newest` is the thread revision of the last numbered broadcast or reply that
  // landed, and `read` where the newest whole read the subscription delivered since then was asked for (#306).
  const session = useMemo(() => ({ current: false, observed: 0, newest: undefined as number | undefined, read: undefined as number | undefined, tail: Promise.resolve() as Promise<unknown>, share: createStateSharing(), prunedThreads: null as readonly AgentThread[] | null, prunedRequestVersion: -1, prunedAnsweredVersion: -1 }), [bridge])
  /**
   * Main publishes every thread's state but only the history of the threads this window says it is
   * looking at, so the window holds those histories and splices them back into each arriving shell.
   * Consumers still read one whole `AgentState`; what changed is what crosses the bridge.
   */
  const detail = useMemo(() => ({
    held: new Map<string, AgentThreadDetail>(), used: new Map<string, number>(), asked: new Set<string>(),
    viewed: new Set<string>(), shell: null as AgentState | null, clock: 0, hits: 0, misses: 0,
    pendingShell: null as AgentState | null, frame: 0,
    channel: bridge?.threadDetail !== undefined || bridge?.onThreadDetail !== undefined,
    /**
     * The threads the last commit held, in order, each with where its turn stands and the requests it shows (`threadsKey`), and
     * whether a state arrived while hidden that is not committed yet. Computed lazily only when the window is actually hidden.
     */
    committedThreads: { kind: 'key', value: '' } as CommittedThreadsState, committedHistory: undefined as boolean | undefined, heldWhileHidden: false,
    /** Cached per-thread detail splices so unchanged held or loading threads keep their exact object identity across updates. */
    spliced: new Map<string, SplicedThreadEntry>(),
    /** Each state received, numbered in the order it arrived, the newest the draft store has been handed, and the newest drawn. */
    received: 0, draftsFed: 0, drawn: 0,
  }), [bridge])
  /** The draft store the window's commits feed, which a state held while the window is hidden feeds directly. */
  const draftsRef = useRef<ThreadDraftStore | null>(null)
  const [snapshot, setSnapshot] = useState<{ session: typeof session; state: AgentState; received: number } | null>(null)
  /** Times each switch to another thread and hands it to main to note (#2733); only the main window has the bridge for it. */
  const switches = useMemo(() => {
    const activity = window.sotto?.mainActivity
    if (activity?.reportThreadSwitch === undefined) return null
    return new ThreadSwitchClock({ now: () => performance.now(), frame: callback => { requestAnimationFrame(callback) },
      later: callback => { setTimeout(callback, 0) },
      shown: threadId => document.visibilityState === 'visible'
        && document.querySelector(`.threads-view .thread-pane[data-thread-id="${CSS.escape(threadId)}"]:not([data-hidden])`) !== null,
      report: timing => activity.reportThreadSwitch?.(timing) })
  }, [])
  // Read when shown, so a change of language rewords it; the provider subscribes to the language for that alone.
  useInterfaceLanguageState()
  const [failure, setFailure] = useState<{ session: typeof session; error: LaterWords } | null>(null)
  /** When the newest state arrived, and when the dev console was last told what one cost. */
  const arrived = useRef<number | null>(null)
  const reported = useRef(0)
  /** One shell plus the histories this window holds: the whole state every consumer already reads. */
  const assemble = useCallback((shell: AgentState): AgentState => {
    const wanted = (thread: AgentThread): boolean => detail.viewed.has(thread.id) || shell.activeThreadId === thread.id
    let changed = false
    const threads = shell.host.threads.map(original => {
      const thread = splice(original)
      if (thread !== original) changed = true
      return thread
    })
    if (detail.spliced.size > detail.held.size + detail.viewed.size + SPLICED_CACHE_SLACK) {
      for (const id of detail.spliced.keys()) {
        if (!detail.held.has(id) && !detail.viewed.has(id) && shell.activeThreadId !== id) detail.spliced.delete(id)
      }
    }
    // A state that already carries its own history — a fixture, a test bridge — is passed through as it is.
    return changed ? { ...shell, host: { ...shell.host, threads } } : shell

    function cachedSplice(thread: AgentThread, held: AgentThreadDetail | undefined, loading: boolean, build: () => AgentThread): AgentThread {
      const cached = detail.spliced.get(thread.id)
      if (cached !== undefined && cached.original === thread && cached.held === held && cached.loading === loading) return cached.result
      const result = build()
      detail.spliced.set(thread.id, { original: thread, held, loading, result })
      return result
    }

    function splice(thread: AgentThread): AgentThread {
      const held = detail.held.get(thread.id)
      if (held !== undefined) {
        return cachedSplice(thread, held, false, () => ({ ...thread, messages: held.messages, ...(held.activities === undefined ? {} : { activities: held.activities }) }))
      }
      // A thread whose history has not arrived is exactly what `historyStatus: 'loading'` already says;
      // a thread the provider itself could not load keeps its own error. A window with no detail channel
      // — the widget, which draws a thread from its summary alone — is never told to wait for one.
      const loading = detail.channel && thread.summary !== undefined && (thread.summary.messageCount > 0 || thread.summary.activityCount > 0) && wanted(thread) && thread.historyStatus !== 'error'
      return loading ? cachedSplice(thread, undefined, true, () => ({ ...thread, historyStatus: 'loading' as const })) : thread
    }
  }, [detail])
  /**
   * Every published state is a whole new object, so the window would repaint all of it for one streaming
   * chunk. Reconciling the arrival against the state on screen keeps the reference of every part that did
   * not change, and a state that changed nothing at all stops here instead of becoming a render.
   */
  const ask = useRef<(threadId: string) => void>(() => undefined)
  const resync = useRef<(threadId: string) => void>(() => undefined)
  // Arriving agent state is background news, about 1.4 times a second while a thread works, and the
  // render it causes must not sit in front of a keystroke. `startTransition`
  // gives the commit low priority so a sync update — the composer's draft store — interrupts it, while
  // React still guarantees the transition itself lands, just later. `urgent` opts a caller out of that:
  // the initial connect (nothing is on screen yet to stay interruptible for) and a command's own reply
  // (the user is watching that one land) both ask for it.
  const receiveState = useCallback((next: AgentState, options: { urgent?: boolean } = {}): void => {
    if (next.stale !== true) {
      const threadsChanged = next.host.threads !== session.prunedThreads
      const previousThreads = threadsChanged ? (session.prunedThreads ?? []) : []
      if (threadsChanged || requestAnswerStore.mutationVersion() !== session.prunedRequestVersion) {
        requestAnswerStore.pruneThreads(next.host.threads, previousThreads)
        session.prunedRequestVersion = requestAnswerStore.mutationVersion()
      }
      if (threadsChanged || answeredChoices.mutationVersion() !== session.prunedAnsweredVersion) {
        answeredChoices.observeThreads(next.host.threads, previousThreads)
        session.prunedAnsweredVersion = answeredChoices.mutationVersion()
      }
      if (threadsChanged) session.prunedThreads = next.host.threads
    }
    arrived.current = performance.now()
    detail.shell = next
    // The thread on screen needs its history whether or not this window asked for it: a restart opens
    // straight onto the selected thread, with no pane change to declare it viewed.
    if (next.stale !== true && next.activeThreadId !== null) ask.current(next.activeThreadId)
    const assembled = assemble(next)
    // While the window is hidden nobody sees a commit, and each one drew the window again: about 8 ms for every update of
    // every thread, all the time Sotto sat in the tray (#993). A broadcast's waits for the window to show, which commits
    // the newest at once. What must not wait does not: request answers were pruned above, the draft store hears of drafts
    // directly, a command's own reply (urgent) commits, and so does a state that adds or removes a thread, since the
    // browser tools watch each thread's tasks from the threads committed (ADR-0029).
    // Keep local history going off commits too, so the cached shell's excerpts are cleared at once (ADR-0016).
    // So does a state in which a thread's turn starts, waits or ends, or a request comes, changes or goes. The page is read by
    // more than eyes: a computer-use agent reading it while the system called the window hidden saw a question or an
    // approval, and the turn after the answer, only once a visit to another page sent a command (#2156).
    const received = ++detail.received
    if (options.urgent !== true && next.stale !== true && windowHidden()) {
      const threads = threadsKey(assembled.host.threads)
      const committed = detail.committedThreads.kind === 'key'
        ? detail.committedThreads.value
        : threadsKey(detail.committedThreads.threads)
      if (threads === committed && next.historyEnabled === detail.committedHistory) {
        detail.committedThreads = { kind: 'key', value: committed }
        detail.heldWhileHidden = true
        // In arrival order with what commits hand it: a transition begun before the window hid can still commit after this.
        if (received > detail.draftsFed) { detail.draftsFed = received; draftsRef.current?.receive(visibleWatcherState(assembled, watcherEnabledRef.current)) }
        return
      }
      detail.heldWhileHidden = false
      detail.committedThreads = { kind: 'key', value: threads }
      detail.committedHistory = next.historyEnabled
    } else {
      detail.heldWhileHidden = false
      detail.committedThreads = { kind: 'list', threads: assembled.host.threads }
      detail.committedHistory = next.historyEnabled
    }
    // React's own update queue, not extra bookkeeping here, keeps this in order: a `useState` setter
    // called from a transition and one called urgently both enqueue on the same fiber, and whichever
    // priority renders first, React replays the whole queue in the order the setters were called
    // once every lane has rendered — so a call made after another's can never be overwritten by it.
    const commit = (): void => setSnapshot(current => {
      // The cached shell is replaced outright, never reconciled: its identities belong to the last run.
      if (current?.session !== session || current.state.stale === true) return { session, state: assembled, received }
      // While a switch is timed, what the sharing cost and what it had to walk count towards it (#2733).
      const timed = switches?.timing() === true, started = timed ? performance.now() : 0
      const state = session.share(current.state, assembled)
      if (timed) switches?.shared(performance.now() - started, current.state, state)
      return state === current.state ? current : { session, state, received }
    })
    if (options.urgent === true) commit(); else startTransition(commit)
  }, [session, assemble, detail, switches])
  /** A shell held for its frame commits now: the detail that follows it lands in the same commit. */
  const commitPendingShell = useCallback((options: { urgent?: boolean } = {}): void => {
    if (detail.frame !== 0) { cancelAnimationFrame(detail.frame); detail.frame = 0 }
    const pending = detail.pendingShell
    detail.pendingShell = null
    if (pending !== null) receiveState(pending, options)
  }, [detail, receiveState])
  const receiveDetail = useRef<(update: AgentThreadDetailUpdate) => void>(() => undefined)
  receiveDetail.current = (update: AgentThreadDetailUpdate): void => {
    const held = detail.held.get(update.threadId)
    // While a thread streams, main sends what changed rather than the thread. A delta applies only to the
    // revision it was measured from; anything else — a dropped update, a window that has just opened —
    // sends this thread back to the whole detail, which is also what resets main's own base.
    let next: AgentThreadDetail
    if (isAgentThreadDetailDelta(update)) {
      const applied = held === undefined ? null : applyAgentThreadDetailDelta(held, update)
      if (applied === null) { resync.current(update.threadId); return }
      next = applied
    } else {
      // Detail coalesces per thread and a request can answer out of order; only newer history replaces held history.
      if (held !== undefined && held.revision > update.revision) return
      next = update
    }
    detail.held.set(next.threadId, next)
    switches?.historyHeld(next.threadId)
    // A history that arrives unasked, for work main wants this window to see land, starts as recent as its
    // arrival. After that only a look moves it: a streamed chunk is not the user coming back to a thread.
    if (!detail.used.has(next.threadId)) detail.used.set(next.threadId, ++detail.clock)
    if (detail.held.size > DETAIL_CACHE_LIMIT) {
      const evictable = [...detail.held.keys()].filter(id => !detail.viewed.has(id) && id !== detail.shell?.activeThreadId)
        .sort((first, second) => (detail.used.get(first) ?? 0) - (detail.used.get(second) ?? 0))
      for (const id of evictable.slice(0, detail.held.size - DETAIL_CACHE_LIMIT)) { detail.held.delete(id); detail.used.delete(id) }
    }
    // A shell being held for its frame commits now, inside the detail's own task: one chunk, one commit.
    if (detail.pendingShell !== null) commitPendingShell()
    else if (detail.shell !== null) receiveState(detail.shell)
  }
  /**
   * A thread's history the window does not hold, asked for once until it arrives. A resync asks for a
   * history the window does hold but can no longer follow, and is deduplicated the same way, so a run of
   * deltas the window cannot apply costs one request rather than one per delta.
   *
   * Asking is also what recency is made of. A history moves up when its thread is selected, declared viewed
   * or on screen, so the one evicted is the one the user looked at longest ago, never whichever a shell
   * happened to list first. A resync is the window catching up, not the user looking, and moves nothing.
   * A request from a selection or a view counts as a hit or a miss for the development console.
   */
  const requestDetail = useCallback((threadId: string, options: { stale?: boolean; onScreen?: boolean } = {}): void => {
    if (bridge?.threadDetail === undefined) return
    const thread = detail.shell?.host.threads.find(candidate => candidate.id === threadId)
    if (thread !== undefined && !watcherThreadVisible(thread, watcherEnabledRef.current)) return
    if (options.stale !== true) {
      detail.used.set(threadId, ++detail.clock)
      if (options.onScreen !== true) { if (detail.held.has(threadId)) detail.hits++; else detail.misses++ }
    }
    if (detail.asked.has(threadId)) return
    if (detail.held.has(threadId) && options.stale !== true) return
    detail.asked.add(threadId)
    // A history that never arrives leaves no recency behind.
    const forget = (): void => { if (!detail.held.has(threadId)) detail.used.delete(threadId) }
    void bridge.threadDetail(threadId).then(result => {
      detail.asked.delete(threadId)
      if (result !== null && session.current) receiveDetail.current(result)
      forget()
    }).catch(() => { detail.asked.delete(threadId); forget() })
  }, [bridge, detail, session])
  ask.current = threadId => requestDetail(threadId, { onScreen: true })
  resync.current = threadId => requestDetail(threadId, { stale: true })
  const command = useCallback((request: AgentCommand): Promise<AgentState | null> => {
    const visible = (threadId: string): boolean => {
      const thread = detail.shell?.host.threads.find(candidate => candidate.id === threadId)
      return thread === undefined || watcherThreadVisible(thread, watcherEnabledRef.current)
    }
    if ('threadId' in request && typeof request.threadId === 'string' && !visible(request.threadId)) return Promise.resolve(null)
    if (request.type === 'observe-threads') request = { ...request, threadIds: request.threadIds.filter(visible) }
    if (request.type === 'dismiss-failures') {
      const failures = request.failures.filter(item => visible(item.threadId))
      if (!failures.length) return Promise.resolve(null)
      request = { ...request, failures }
    }
    // Telling main which panes are open is also this window's own record of whose history it needs. The history is asked
    // for once the command is on its way, so main is already observing a remote thread when the ask reaches it and answers
    // from the copy the observation brings rather than reading the thread from its host again (#996).
    if (request.type === 'observe-threads') detail.viewed = new Set(request.threadIds)
    const asks = request.type === 'observe-threads' ? request.threadIds : request.type === 'select-thread' ? [request.threadId] : []
    // A switch to another thread is timed from the press that asked for it, before anything else happens (#2733).
    if (request.type === 'select-thread' && switches !== null) {
      if (request.threadId === detail.shell?.activeThreadId) switches.cancel()
      else switches.start(request.threadId, { held: detail.held.has(request.threadId), threads: detail.shell?.host.threads.length ?? 0 }, window.event)
    }
    const run = async (): Promise<AgentState | null> => {
      if (bridge === undefined || !session.current) return null
      const version = session.observed
      try {
        const next = await bridge.command(request)
        if (session.current) {
          setFailure(null)
          // A shell held for its frame is older than this response; it commits first so it can never land after.
          // Both commit urgently: the user is watching their own action land, and a transition here could let
          // the sync command reply paint before the older pending shell it must follow. A draft save is not an
          // action the user watches: the composer saves a pause in typing on its own, and its reply is background
          // news like a broadcast. Both commit as one transition there, still in order, so the whole-sidebar render
          // a reply causes yields to the next keystroke instead of holding it (October 20, 2026: with a few hundred
          // threads that render took 60-70 ms, once per saved pause).
          const urgent = request.type !== 'save-thread-draft'
          // A preview's answer belongs to the dialog that asked, never to the shared state (ADR-0041, ADR-0140).
          // Main numbers a reply and the broadcasts from one counter, so where both carry a number the reply counts when it
          // is newer than the last broadcast or reply that landed. Main sends a command's own broadcast just before its
          // reply, so a broadcast reaching the window while the command ran is the usual case, and dropping the reply then
          // left the caller acting on state the window had not drawn (#306). A reply a newer broadcast passed is dropped,
          // and that broadcast commits as the reply would have, so the window has drawn at least the command's effect when
          // the caller reads it. Without a number, any broadcast during the command drops the reply, as before.
          // A whole read the subscription recovered with carries no number. It holds what main had when it answered, so a reply
          // to a command asked after that read is newer than it; one asked before it may not be, and is dropped (askedAtOf).
          const revision = threadRevisionOf(next)
          const asked = askedAtOf(next)
          const afterRead = session.read === undefined || (asked !== undefined && asked > session.read)
          const current = revision !== undefined ? afterRead && (session.newest === undefined || revision > session.newest) : version === session.observed
          if (!PREVIEW_COMMANDS.has(request.type)) {
            const land = (): void => {
              const held = detail.pendingShell !== null
              commitPendingShell({ urgent })
              if (current) { receiveState(next, { urgent }); if (revision !== undefined) { session.newest = revision; session.read = undefined } }
              // A newer shell a thread's detail or its frame already handed to a transition is received but not drawn, and
              // the dropped reply schedules nothing of its own, so that shell commits urgently here in the reply's place.
              else if (urgent && !held && detail.shell !== null && detail.drawn < detail.received) receiveState(detail.shell, { urgent })
            }
            // A caller that reads the state or the page once the command answers finds what it committed drawn, not only
            // queued (#306): the reply, or the newer state that landed in its place, commits before the answer goes back.
            // A draft save's reply is background news and stays a transition.
            if (urgent) flushSync(land); else land()
            if (request.type === 'select-thread') switches?.replyDrawn(request.threadId)
          }
        }
        return visibleWatcherState(next, watcherEnabledRef.current)
      } catch (error) {
        if (session.current) setFailure({ session, error: commandFailureWords(error) })
        return null
      }
    }
    // Send admission and draft saves must reach main in user order, without
    // waiting for an earlier IPC reply. Main still serializes execution and
    // checks busy state, provider locks and authority before dispatch.
    const providerOperation = request.type === 'connect' || request.type === 'disconnect' || request.type === 'refresh'
    const composerOperation = request.type === 'compose' || request.type === 'send'
    // A command main runs in one thread's own lane goes straight to main: waiting here for another
    // thread's reply would undo that lane. Main orders a thread's commands in the order they arrive, so
    // sending at once keeps them in user order. A thread's commands that never enter a lane in main (Stop,
    // selection, its saved draft, its follow-up queue and its skills catalog) go at once too, and telling
    // main which panes are open grants nothing, so it does not wait either. What main keeps global
    // (a new thread, settling or restoring a project, the single composer draft) still
    // waits for the reply before it. Composer saves and Send reach main at once in invocation order;
    // their execution still shares main's global lane, so older saves cannot land after a Send.
    const threadCommand = THREAD_SCOPED_COMMAND_TYPES.has(request.type) || LANELESS_THREAD_COMMAND_TYPES.has(request.type)
    // Dismiss all is the window's record of what the user has seen, as telling main which panes are open is.
    let operation: Promise<AgentState | null>
    if (threadCommand || composerOperation || request.type === 'observe-threads' || request.type === 'dismiss-failures' || providerOperation) operation = run()
    else { operation = session.tail.then(run); session.tail = operation }
    for (const threadId of asks) requestDetail(threadId)
    return operation
  }, [bridge, session, receiveState, commitPendingShell, detail, requestDetail, switches])
  const threadDrafts = useMemo(() => new ThreadDraftStore(command), [command])
  draftsRef.current = threadDrafts
  const state = snapshot?.session === session ? snapshot.state : null
  const error = failure?.session === session ? shownWords(failure.error) : null
  const shownState = useMemo(() => visibleWatcherState(state, watcherEnabled), [state, watcherEnabled])
  useEffect(() => {
    const thread = state?.host.threads.find(candidate => candidate.id === state.activeThreadId)
    if (watcherEnabled && thread !== undefined && !watcherThreadVisible(thread, false)) requestDetail(thread.id, { onScreen: true })
  }, [watcherEnabled, state, requestDetail])
  useEffect(() => {
    session.current = true
    let active = true
    const receive = receiveState
    const version = session.observed
    // A streamed chunk arrives as two messages: the shell, then the open thread's detail delta. The shell
    // waits out the frame so the detail that follows commits with it; a shell nothing follows commits in
    // the frame it would have painted in anyway, and a second shell inside the frame commits the first —
    // nothing published is skipped. Hidden windows cannot wait for animation frames: thread state must
    // still reach its stores. They and windows without a detail channel commit at once — still as a
    // transition, which is fine: React's scheduler runs on its own timer, not a rAF, so it keeps
    // committing while the window is hidden.
    const flushPendingShell = (): void => { if (active) commitPendingShell() }
    const unsubscribe = bridge?.onState(next => {
      ++session.observed
      // A numbered broadcast was sent after any read main answered before it; a whole state with no number counts by when it
      // was asked for, and one that was not asked for at all counts as newer than every reply.
      const revision = threadRevisionOf(next)
      if (revision !== undefined) { session.newest = revision; session.read = undefined }
      else session.read = Math.max(session.read ?? 0, askedAtOf(next) ?? Infinity)
      if (!active) return
      if (detail.pendingShell !== null) commitPendingShell()
      if (!detail.channel || document.hidden) { receive(next); return }
      detail.pendingShell = next
      detail.frame = requestAnimationFrame(flushPendingShell)
    })
    // Hidden, a shell held for its frame goes to the hold at once rather than wait for a frame that will not come; shown,
    // the newest state held while hidden commits at once. Main's word that the window is visible again counts as well as
    // the page's own, since a window started hidden or kept visible for a capture can leave the page's out of step.
    const catchUp = (): void => { if (active && detail.heldWhileHidden && detail.shell !== null) receive(detail.shell, { urgent: true }) }
    const visibilityChanged = (): void => { if (document.hidden) flushPendingShell(); else catchUp() }
    document.addEventListener('visibilitychange', visibilityChanged)
    const unsubscribeVisible = window.sotto?.onWindowVisible?.(visible => { if (visible) catchUp() })
    const unsubscribeDetail = bridge?.onThreadDetail?.(next => { if (active) receiveDetail.current(next) })
    // The shell this window saw last time paints the page on the first frame, marked stale and
    // disconnected, and the first live shell replaces it. Both are urgent: there is nothing on
    // screen yet for a transition to stay interruptible for, only a blank window to fill in.
    if (detail.shell === null) {
      const cached = readShellCache()
      if (cached !== null) receive(cached, { urgent: true })
    }
    void bridge?.get().then(next => {
      if (active && version === session.observed) receive(next, { urgent: true })
    }).catch(() => { if (active) setFailure({ session, error: msg`Agent controls are unavailable. Reopen Sotto to reconnect.` }) })
    const flush = (): void => threadDrafts.flushAll()
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)
    return () => {
      flush()
      if (detail.frame !== 0) { cancelAnimationFrame(detail.frame); detail.frame = 0 }
      detail.pendingShell = null
      active = false; session.current = false; unsubscribe?.(); unsubscribeDetail?.()
      document.removeEventListener('visibilitychange', visibilityChanged); unsubscribeVisible?.()
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', flush)
    }
  }, [bridge, session, threadDrafts, receiveState, commitPendingShell, detail])
  // Keep the newest shell for the next start, at most once every couple of seconds. Nothing is kept
  // while Keep local history is off, and a stale shell is never written back over itself. A shell too large to keep is
  // not serialized again until it might fit (`SHELL_CACHE_RETRY_MS`).
  const cached = useRef<number | null>(null)
  const tooLarge = useRef<{ readonly threads: number; readonly at: number } | null>(null)
  useEffect(() => {
    if (state === null || state.stale === true) return
    if (state.historyEnabled === false) { tooLarge.current = null; clearShellCache(); return }
    const write = (): void => {
      const at = performance.now()
      cached.current = at
      tooLarge.current = writeShellCache(state) === 'too-large' ? { threads: state.host.threads.length, at } : null
    }
    const big = tooLarge.current
    const due = big !== null && state.host.threads.length >= big.threads ? big.at + SHELL_CACHE_RETRY_MS
      : cached.current === null ? Number.NEGATIVE_INFINITY : cached.current + SHELL_CACHE_INTERVAL_MS
    const remaining = due - performance.now()
    if (remaining <= 0) { write(); return }
    const timer = window.setTimeout(write, remaining)
    return () => window.clearTimeout(timer)
  }, [state])
  // Both published and command-returned snapshots reach the store before paint,
  // including while the Threads page is absent.
  // The cached shell carries no draft evidence and must not be read as any: what a previous run saw
  // says nothing about what is on disk now.
  // In arrival order with what a hidden window hands the store directly: an older state committing late is not handed over.
  const committedAt = snapshot?.session === session ? snapshot.received : 0
  useLayoutEffect(() => { detail.drawn = committedAt }, [committedAt, detail])
  // The whole reads the page asks main for count towards the switch being timed, by why (#2733).
  useEffect(() => switches === null ? undefined : onWholeRead(cause => switches.wholeRead(cause)), [switches])
  // A switch being timed ends at the frame painted after the commit that shows its thread with its history (#2733).
  useLayoutEffect(() => { if (state !== null) switches?.committed(state) }, [state, switches])
  useLayoutEffect(() => {
    if (shownState === null || shownState.stale === true || committedAt < detail.draftsFed) return
    detail.draftsFed = committedAt
    threadDrafts.receive(shownState)
  }, [shownState, threadDrafts, committedAt, detail])
  // What one state update costs this window, from the moment it arrived to the commit that shows it, in the
  // dev console at most once a second — the figure now includes whatever time a transition spent waiting
  // behind a higher-priority input. Development only: the production bundle drops the whole effect body.
  // Beside it, how many thread details the window holds, roughly how large they are, and how often a
  // selection or a view found its detail already held: the numbers a byte budget for them would be set from.
  useEffect(() => {
    if (!import.meta.env.DEV || import.meta.env.MODE === 'test') return
    const at = arrived.current
    arrived.current = null
    if (at === null) return
    const now = performance.now()
    if (now - reported.current < 1000) return
    reported.current = now
    console.info(`sotto: state update ${Math.round(now - at)} ms`)
    const kilobytes = Math.round(approximateDetailBytes(detail.held.values()) / 1024)
    console.info(`sotto: ${detail.held.size} thread details held, about ${kilobytes} KB, ${detail.hits} hits, ${detail.misses} misses`)
  }, [state, detail])
  return useMemo<AgentConnection>(() => ({ state: shownState, error, command, threadDrafts }), [shownState, error, command, threadDrafts])
}

interface AgentContextValue extends AgentConnection {
  readonly responseStreaming: AppSettings['responseStreaming']
  /** Whether the browser player opens on its own when an agent opens a page; off leaves the work and Tools > Browser unchanged. */
  readonly showBrowserPreviews: boolean
}

/**
 * Whether nobody can see the window: its page is hidden, or main says the window is (`data-window-hidden`, which
 * `startWindowVisibility` keeps), since a window started hidden or kept visible for a capture reports its page visible.
 */
const windowHidden = (): boolean => document.hidden || document.documentElement.hasAttribute('data-window-hidden')

/**
 * `threads` in order, each with what its row and its pane say of its turn (running, compacting, waiting on work it started,
 * how its last turn ended, a failure seen) and the requests it shows, in one string that a window holding broadcasts while
 * hidden compares (#2156). A request is written out whole, since a card shows more than its ID and some of it arrives later,
 * such as a command summary Sotto asked for. Requests are empty in nearly every thread, so this reads a few fields of each
 * thread and nothing of its history.
 */
function threadsKey(threads: readonly AgentThread[]): string {
  let key = ''
  for (const thread of threads) {
    key += `${thread.id}\u0000${thread.status}\u0000${thread.compaction?.status ?? ''}\u0000${thread.lastTurn?.status ?? ''}\u0000${thread.backgroundWork?.length ?? 0}\u0000${thread.failureSeen === true ? 1 : 0}`
    if (thread.requests.length > 0) key += `\u0000${JSON.stringify(thread.requests)}`
    key += '\n'
  }
  return key
}

const AgentContext = createContext<AgentContextValue | null>(null)

export function AgentProvider({ children, settings }: {
  readonly children: ReactNode
  readonly settings: AppSettings | null
}): ReactNode {
  const agentsBridge = window.sotto?.agents
  const connection = useAgentConnection(agentsBridge && wrapAgentBridge(agentsBridge))
  const responseStreaming = settings?.responseStreaming ?? 'live'
  const showBrowserPreviews = settings?.showBrowserPreviews ?? true
  const value = useMemo<AgentContextValue>(() => ({
    ...connection,
    responseStreaming,
    showBrowserPreviews,
  }), [connection, responseStreaming, showBrowserPreviews])
  return <AgentContext.Provider value={value}><ResponseStreamingProvider value={responseStreaming}>{children}</ResponseStreamingProvider></AgentContext.Provider>
}

export function useAgents(): AgentContextValue {
  const context = useContext(AgentContext)
  if (context === null) throw new Error('AgentProvider is required')
  return context
}

export function useOptionalAgents(): AgentContextValue | null {
  return useContext(AgentContext)
}
