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
  /** Where the row whose Dismiss held the focus stood, so the row that takes its place takes the focus. */
  const handOff = useRef<number | null>(null)
  useEffect(() => { if (open) panel.current?.querySelector<HTMLButtonElement>('button')?.focus() }, [open])
  useLayoutEffect(() => {
    const at = handOff.current
    if (at === null || panel.current === null) return
    const active = document.activeElement
    if (active !== null && active !== document.body && panel.current.contains(active)) return
    handOff.current = null
    const items = [...panel.current.querySelectorAll<HTMLElement>('.watcher-glance__names > li')]
    const next = items[Math.min(at, items.length - 1)]
    ;(next?.querySelector<HTMLButtonElement>('.watcher-glance__dismiss') ?? next?.querySelector<HTMLButtonElement>('button') ?? trigger.current)?.focus()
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
  const dismiss = (named: readonly GlanceFailure[], from: HTMLElement): void => {
    const ids = named.map(item => item.threadId)
    if (onDismiss === undefined || ids.length === 0 || ids.some(id => dismissing.has(id))) return
    const item = from.closest('li')
    handOff.current = item?.parentElement ? [...item.parentElement.children].indexOf(item) : null
    const leavesNothing = questions.length === 0 && entries.every(entry => ids.includes(entry.overview.thread.id))
    setDismissing(current => new Set([...current, ...ids]))
    void onDismiss(named).then(accepted => {
      if (accepted && leavesNothing) requestAnimationFrame(() => { if (!section.current?.isConnected) onGone?.() })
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
      {asks.map(({ id, question: asked }) => <li key={id}>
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
        return <li key={thread.id}>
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
      {more > 0 ? <li><button type="button" className="watcher-glance__more tt-focusable" aria-label={t`${more} more need you. Show all threads`} onClick={event => onShowAll(event.currentTarget)}><Trans>{more} more</Trans></button></li> : null}
    </ul>
    {failures.length >= 2 ? <div className="watcher-glance__foot">
      <button type="button" className="watcher-glance__dismiss tt-focusable" aria-label={plural(failures.length, { one: `Dismiss the failed turn in ${{ threads: failedCount }} thread`, other: `Dismiss the failed turns in ${{ threads: failedCount }} threads` })}
        aria-disabled={failures.some(item => dismissing.has(item.threadId)) || undefined} onClick={event => dismiss(failures, event.currentTarget)}>
        {t({ message: `Dismiss ${failedCount} failed`, comment: '{failedCount} is how many threads whose last turn failed, in Watcher\'s needs-you list.' })}</button>
    </div> : null}
    </div> : null}
  </section>
}
