import React, { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { i18n } from '@lingui/core'
import { msg, plural } from '@lingui/core/macro'
import { Plural, Trans, useLingui } from '@lingui/react/macro'
import { openAtRequestLabel, threadPress, waitKind, type OpenThread, type OverviewEntry, type WaitKind } from './WatcherOverview'
import type { AgentCommand } from '../../../shared/agents'
import type { WatcherQuestion } from '../../../shared/watcherQuestions'
import { shownCount } from '../state/interfaceNumbers'

/** A failed turn as `dismiss-failures` names it: the thread and the failure its row showed (ADR-0092). */
export type GlanceFailure = Extract<AgentCommand, { type: 'dismiss-failures' }>['failures'][number]

/**
 * The failed turns among the entries that a press can dismiss, by thread: those whose host named the failure. A host from
 * before `failure-seen` names none, so its failed threads have no Dismiss.
 */
export function dismissableFailures(entries: readonly OverviewEntry[]): ReadonlyMap<string, GlanceFailure> {
  const failures = new Map<string, GlanceFailure>()
  for (const entry of entries) {
    const { id, failureId } = entry.overview.thread
    if (failureId !== undefined && waitKind(entry) === 'failed') failures.set(id, { threadId: id, failure: failureId })
  }
  return failures
}

/** How many requests the open list names before the rest are counted. */
const NAMES = 5
const WHY = {
  question: msg({ message: 'question', comment: 'Why a thread needs the user, after its name' }),
  permission: msg({ message: 'permission', comment: 'Why a thread needs the user, after its name' }),
  failed: msg`last turn failed`,
} as const satisfies Record<WaitKind, unknown>

/** What a press on a name does when the thread's request has its card in Watcher's conversation. */
export const goToAskLabel = (title: string, kind: 'question' | 'permission'): string => kind === 'question'
  ? i18n._(msg`Go to the question from ${title} in this conversation`)
  : i18n._(msg`Go to the permission from ${title} in this conversation`)

/**
 * The needs-you count opens a list of requests (Drake's pick B, November 5, 2026). Each row keeps its reason visible,
 * including in narrow rooms. Each name opens that thread beside Watcher at what it waits on, or with
 * Shift in the Threads room. A name whose request has its card in Watcher's conversation goes to that card instead and
 * focuses it (Zach's pick on October 19, 2026), and opens the thread as before when the card is no longer there. Past
 * five names the rest are counted, and the count opens All threads. Watcher's own questions that wait come first, as
 * "Watcher asks", each with its row since All threads does not list them, and go to their cards (#2228). A failed turn's
 * row ends with Dismiss, which marks it seen as the Threads sidebar's does, and two or more add Dismiss N failed at the
 * foot (Zach's pick A, December 1, 2026); a question or a permission is answered, never dismissed (ADR-0004). Gone when
 * nothing waits.
 */
export function WatcherGlance({ entries, questions = [], onQuestion, onOpen, onShowAll, inline, onJump, allThreadsOpen, onDismiss, onGone }: {
  readonly entries: readonly OverviewEntry[]
  /** Watcher's own questions that wait on the user, oldest first. */
  readonly questions?: readonly Pick<WatcherQuestion, 'id' | 'question'>[]
  /** Brings a question's card into view and focuses it; false when it is not drawn. */
  readonly onQuestion?: (questionId: string) => boolean
  readonly onOpen: OpenThread
  /** Opens All threads; `from` is the count that was pressed, for focus to come back to. */
  readonly onShowAll: (from: HTMLElement) => void
  /** Keep the remaining count available for return focus while All threads is over its list. */
  readonly allThreadsOpen: boolean
  /** The threads whose waiting request has its card in Watcher's conversation now. */
  readonly inline?: ReadonlySet<string> | undefined
  /** Brings a thread's card in the conversation into view and focuses it; false when it is not there. */
  readonly onJump?: ((threadId: string, requestId: string | undefined) => boolean) | undefined
  /** Marks failed turns seen on their hosts; true once the hosts took the command. Without it, no row offers Dismiss. */
  readonly onDismiss?: ((failures: readonly GlanceFailure[]) => Promise<boolean>) | undefined
  /** Takes the focus when a Dismiss leaves nothing waiting, so the list and its focus go together. */
  readonly onGone?: (() => void) | undefined
}): ReactNode {
  const heading = useId()
  const list = useId()
  const { t } = useLingui()
  const [open, setOpen] = useState(false)
  const section = useRef<HTMLElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [dismissing, setDismissing] = useState<ReadonlySet<string>>(new Set())
  /**
   * A Dismiss press waiting for its threads to leave: which threads, and the row the focus goes to when the pressed control
   * leaves with them, named by its key so rows moving up meanwhile change nothing. It ends when they have all left, when
   * the host refuses, or when the list closes.
   */
  const handOff = useRef<{ readonly ids: readonly string[]; readonly target: string | undefined } | null>(null)
  useEffect(() => {
    if (open) panel.current?.querySelector<HTMLButtonElement>('button')?.focus()
    else handOff.current = null
  }, [open])
  useLayoutEffect(() => {
    const press = handOff.current
    if (press === null) return
    if (panel.current === null) { handOff.current = null; return }
    const active = document.activeElement
    if (active === null || active === document.body) {
      // The pressed control left, with its row or as the foot did when its count fell, and took the focus with it: the
      // target row's name takes it, never its Dismiss, so a second press opens a thread rather than dismissing another.
      handOff.current = null
      const rows = [...panel.current.querySelectorAll<HTMLElement>('.watcher-glance__names > li')]
      const row = rows.find(item => item.dataset.glanceKey === press.target) ?? rows.at(-1)
      ;(row?.querySelector<HTMLButtonElement>('button') ?? trigger.current)?.focus()
    } else if (!entries.some(entry => press.ids.includes(entry.overview.thread.id))) handOff.current = null
  }, [entries])
  useEffect(() => { if (open && document.activeElement === document.body) trigger.current?.focus() }, [open, entries])
  useEffect(() => {
    if (!open || allThreadsOpen) return
    const outside = (event: Event): void => {
      if (event.target instanceof Node && !section.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    return () => { document.removeEventListener('pointerdown', outside, true); document.removeEventListener('focusin', outside) }
  }, [open, allThreadsOpen])
  const waiting = entries.length + questions.length
  if (open && waiting === 0) setOpen(false)
  if (waiting === 0) return null
  // Watcher's own questions are never in All threads, so each has its row and only threads give way to the count.
  const asks = questions
  const named = entries.slice(0, Math.max(0, NAMES - asks.length))
  const more = entries.length - named.length
  const failureOf = onDismiss ? dismissableFailures(entries) : new Map<string, GlanceFailure>()
  const failures = [...failureOf.values()]
  const failedCount = shownCount(failures.length)
  // Each named failure has its row's Dismiss; one counted past the names has only the foot's, which then stands even alone.
  const unnamedFailure = failures.some(item => !named.some(entry => entry.overview.thread.id === item.threadId))
  /** The rows in the order they stand, by key: Watcher's own questions, the named threads, then the count of the rest. */
  const rowKeys = [...asks.map(({ id }) => `question:${id}`), ...named.map(entry => entry.overview.thread.id), ...more > 0 ? ['more'] : []]
  const dismiss = (toDismiss: readonly GlanceFailure[], from: HTMLElement): void => {
    const ids = toDismiss.map(item => item.threadId)
    if (onDismiss === undefined || ids.length === 0 || ids.some(id => dismissing.has(id))) return
    // A row hands the focus to the row after it that stays, or else the one before; the foot, below every row, to the
    // last row that stays. A row whose own Dismiss is still on its way is not one that stays.
    const staying = (key: string): boolean => !ids.includes(key) && !dismissing.has(key)
    const at = rowKeys.indexOf(from.closest<HTMLElement>('.watcher-glance__names > li')?.dataset.glanceKey ?? '')
    const target = at < 0 ? rowKeys.findLast(staying) : rowKeys.slice(at + 1).find(staying) ?? rowKeys.slice(0, at).findLast(staying)
    const press = { ids, target }
    handOff.current = press
    const leavesNothing = questions.length === 0 && entries.every(entry => ids.includes(entry.overview.thread.id))
    setDismissing(current => new Set([...current, ...ids]))
    void onDismiss(toDismiss).catch(() => false).then(accepted => {
      if (!accepted) { if (handOff.current === press) handOff.current = null; return }
      if (leavesNothing) requestAnimationFrame(() => { if (!section.current?.isConnected) onGone?.() })
    }).finally(() => setDismissing(current => new Set([...current].filter(id => !ids.includes(id)))))
  }
  return <section ref={section} className="watcher-glance" aria-labelledby={heading} onKeyDown={event => {
    if (event.key === 'Escape' && !event.nativeEvent.isComposing && open) {
      event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus()
    }
  }}>
    <button ref={trigger} type="button" className="watcher-glance__lead tt-focusable" id={heading} aria-expanded={open} aria-controls={open ? list : undefined} aria-haspopup="dialog"
      aria-label={questions.length > 0 ? open ? t`Hide what needs you` : plural(waiting, { one: 'Show what needs you', other: 'Show the # things that need you' })
        : open ? t`Hide threads that need you` : plural(waiting, { one: 'Show # thread that needs you', other: 'Show # threads that need you' })}
      onClick={() => setOpen(value => !value)}><Plural value={waiting} one="# needs you" other="# need you" /><span className="watcher-glance__chevron" aria-hidden="true" /></button>
    {open ? <div ref={panel} className="watcher-glance__panel" id={list} role="dialog" aria-label={questions.length > 0 ? t`What needs you` : t`Threads that need you`}>
    <ul className="watcher-glance__names">
      {asks.map(({ id, question: asked }) => <li key={id} data-glance-key={`question:${id}`}>
        <button type="button" className="watcher-glance__name tt-focusable" aria-label={t`Go to Watcher’s question in this conversation: ${asked}`} title={asked}
          onClick={() => { onQuestion?.(id); setOpen(false) }}>
          <span className="watcher-row__ring" data-tone="needs" aria-hidden="true" />
          <span className="watcher-glance__title">{asked}</span>
          <span className="watcher-glance__why" data-own="" aria-hidden="true"><Trans>Watcher asks</Trans></span>
        </button>
      </li>)}
      {named.map(entry => {
        const thread = entry.overview.thread
        const kind = waitKind(entry)
        const press = threadPress((id, how) => {
          onOpen(id, { ...how, from: trigger.current })
          setOpen(false)
        }, thread.id, true)
        const here = (kind === 'question' || kind === 'permission') && onJump !== undefined && inline?.has(thread.id) === true
        const requestId = entry.facts.request?.requestId ?? thread.requests[0]?.id
        const failure = failureOf.get(thread.id)
        return <li key={thread.id} data-glance-key={thread.id}>
          <button type="button" className="watcher-glance__name tt-focusable" aria-label={here ? goToAskLabel(thread.title, kind) : openAtRequestLabel(thread.title, kind)} title={thread.title}
            onClick={event => { if (!(here && !event.shiftKey && onJump?.(thread.id, requestId) === true)) press.onClick(event); setOpen(false) }} onKeyDown={press.onKeyDown}>
            <span className="watcher-row__ring" data-tone={kind === 'failed' ? 'failed' : 'needs'} aria-hidden="true" />
            <span className="watcher-glance__title">{thread.title}</span>
            <span className="watcher-glance__why" aria-hidden="true">{i18n._(WHY[kind])}</span>
          </button>
          {failure ? <button type="button" className="watcher-glance__dismiss tt-focusable" aria-label={t`Dismiss the failed turn in ${thread.title}`}
            aria-disabled={dismissing.has(thread.id) || undefined} onClick={event => dismiss([failure], event.currentTarget)}>
            {t`Dismiss`}</button> : null}
        </li>
      })}
      {more > 0 ? <li data-glance-key="more"><button type="button" className="watcher-glance__more tt-focusable" aria-label={t`${more} more need you. Show all threads`} onClick={event => onShowAll(event.currentTarget)}><Trans>{more} more</Trans></button></li> : null}
    </ul>
    {failures.length >= 2 || unnamedFailure ? <div className="watcher-glance__foot">
      <button type="button" className="watcher-glance__dismiss tt-focusable" aria-label={plural(failures.length, { one: `Dismiss the failed turn in ${{ threads: failedCount }} thread`, other: `Dismiss the failed turns in ${{ threads: failedCount }} threads` })}
        aria-disabled={failures.some(item => dismissing.has(item.threadId)) || undefined} onClick={event => dismiss(failures, event.currentTarget)}>
        {t({ message: `Dismiss ${failedCount} failed`, comment: '{failedCount} is how many threads whose last turn failed, in Watcher\'s needs-you list.' })}</button>
    </div> : null}
    </div> : null}
  </section>
}
