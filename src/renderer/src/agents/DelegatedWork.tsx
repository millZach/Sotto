import React, { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { Bot, FlaskConical, GitFork, Laptop, MoreHorizontal, Search, Server, ShieldCheck, Sparkle, SquareTerminal, type LucideIcon } from 'lucide-react'
import { Trans, useLingui } from '@lingui/react/macro'
import { useInterfaceLanguageState } from '../state/interfaceLanguage'
import { BACKGROUND_WORK_LABELS, type AgentBackgroundWork } from '../../../shared/agentMonitoring'
import { PROVIDER_LABELS, type AgentModel, type AgentState, type AgentThread, type ProviderId } from '../../../shared/agents'
import { allowedProviders } from '../../../shared/dynamicThreads'
import { useOptionalApp } from '../state/AppContext'
import { DELEGATION_WORK_TITLES, type DelegatedView, type DelegationCheckReply, type DelegationChoice, type DelegationView } from '../../../shared/delegation'
import { isThreadClosed, isThreadTurnRunning } from '../../../shared/threadActivity'
import type { AgentConnection } from './AgentContext'
import { threadHostName } from './HostBadge'
import { ProviderMark } from './ProviderMark'
import { askedFor, DELEGATION_OUTCOME_WORDS, delegatedKind, delegatedKindWord, delegatedLine, delegatedNote, delegatedState, delegatedSummary, delegationRefusalLine, finishedDelegation, heldLine, lastReadOutcome, lastReadWord, pendingRequestOf, settledDelegation, stopLine, userTurnRunning, workingDelegatedThreads, type DelegatedKind, type DelegatedState } from './delegationWords'
import { useDelegations, useDelegationsEnabled, useNewestBrief } from './delegations'
import { openDelegatedThread, rosterMachine } from '../tools/delegatedRoster'
import { useToolsPanelStore } from '../tools/toolsPanelStore'
import { useOwlFeature } from '../state/owlFeature'
import { resolveModel } from '../../../shared/modelCatalog'
import { effortLabel } from './EffortPicker'
import { speedName } from './ThreadOptions'
import { RowMenu, type RowMenuPlace } from './RowMenu'
import { CheckReplyLine, CheckTraysProvider, useCheckTrayOpen } from './CheckReply'
import { useWatchedThreadIds } from '../watcher/watcherRoom'
import { formatDuration } from './threadActivityView'
import './delegation.css'

/** What an overseer chose in words: "GPT-6.1 Sol, High", and any speed the user's message asked for (ADR-0191). */
export function chosenWords(chosen: DelegationChoice, models: readonly AgentModel[]): string {
  const model = resolveModel(models, chosen.model)
  return [model?.name ?? chosen.model, ...chosen.effort ? [effortLabel(chosen.effort)] : [], ...chosen.speed ? [speedName(chosen.speed, model?.speeds ?? [])] : []].join(', ')
}

/** What a row of delegated work needs of the window besides its delegation: the threads it names, where they run, and a way to open one. */
export interface DelegationWorld {
  readonly thread: (threadId: string) => AgentThread | undefined
  readonly hostName: (thread: AgentThread) => string
  /** What an overseer chose, in words: its model, effort and any speed, for a Dynamic thread's rows (ADR-0191). */
  readonly chosenWords?: (chosen: DelegationChoice) => string
  /** Stops a worker's turn, from its row's menu (ADR-0191). */
  readonly stop?: (threadId: string) => void
  /** What a Dynamic thread's worker on `current` may be given to from its row: ready models on the allowed list, but its own. */
  readonly giveChoices?: (current: string) => readonly { readonly id: string; readonly name: string; readonly provider: ProviderId }[]
  /** Give it to another model… (ADR-0191): moves a worker's piece to a model, answering why nothing was started, or null. */
  readonly give?: (delegationId: string, modelId: string) => Promise<string | null>
  readonly open: (threadId: string) => void
  /** False where the page holds its clock still (a capture run): a wait in progress keeps the time it was drawn with. */
  readonly liveClock: boolean
  readonly now?: number | undefined
  /**
   * The delegating thread's machine where it is another machine and Work across machines is on (#1310): its name, whether
   * Sotto is connected to it now, and when what the rows show stood, while it is not.
   */
  readonly away?: { readonly name: string; readonly connected: boolean; readonly lastReadAt: number } | undefined
  /** A machine by its host ID, as a refused start's row names what it asked for: "this computer", or a host's name. */
  readonly machineName?: ((hostId: string) => string | undefined) | undefined
  /**
   * An answered check's reply, read from main when the user presses Read its reply on its row (#1312, Zach's pick C on
   * October 28, 2026). Absent where checks are not offered, and for a thread no delegating thread is named for.
   */
  readonly checkReply?: ((delegationId: string) => Promise<DelegationCheckReply>) | undefined
}
const DelegationWorldContext = createContext<DelegationWorld | null>(null)

/**
 * The transcript's world for its rows of delegated work, built once per state the transcript is given. A row's link opens
 * its thread as a delegated thread's roster row does: in the pane, with an open Tools kept on the thread that delegated it.
 */
export function useDelegationWorld(state: AgentState, command: AgentConnection['command'], now?: number,
  from?: { readonly thread: AgentThread; readonly lastReadAt: number | undefined }): DelegationWorld {
  const { t } = useLingui()
  const threads = state.host.threads, models = state.host.models
  const connections = state.connections
  const crossMachine = useOwlFeature('cross-machine-work')
  const machine = crossMachine && from?.thread.remoteHost === true ? rosterMachine(connections, from.thread) : undefined
  const awayName = machine?.name, awayConnected = machine?.connected, lastReadAt = from?.lastReadAt
  // A check's reply is read from the thread that delegated it, on a press, only where main offers the read (#1312). The
  // same reader for every publish, so an open tray never reads its reply again because another thread moved.
  const delegating = crossMachine ? from?.thread.id : undefined
  const readReply = typeof window === 'undefined' ? undefined : window.sotto?.delegations?.checkReply
  const checkReply = useMemo(() => delegating !== undefined && readReply ? (delegation: string) => readReply({ threadId: delegating, delegation }) : undefined, [delegating, readReply])
  // Give it to another model… on an overseer's worker rows (ADR-0191), only for a Dynamic thread on this computer, from the
  // models its allowed list lets it use.
  const app = useOptionalApp()
  const toolsStore = useToolsPanelStore()
  const dynamicThreads = useOwlFeature('dynamic-threads')
  const dynamicSettings = app?.settings?.dynamicThreads
  const giveBridge = typeof window === 'undefined' ? undefined : window.sotto?.delegations?.give
  const overseerId = dynamicThreads && from?.thread.dynamic === true && from.thread.remoteHost !== true ? from.thread.id : undefined
  const overseerProvider = from?.thread.providerId
  const give = useMemo(() => overseerId !== undefined && giveBridge ? async (delegation: string, model: string): Promise<string | null> => {
    const answer = await giveBridge({ threadId: overseerId, delegation, model }).catch(() => null)
    return answer === null ? t`Sotto couldn't reach the new worker's start. Nothing was started. Try again, or ask the overseer in a message to give it the piece.` : answer.status === 'ok' ? null : answer.message
  } : undefined, [overseerId, giveBridge, t])
  const giveChoices = useMemo(() => {
    if (give === undefined || dynamicSettings === undefined) return undefined
    const allowed = allowedProviders(dynamicSettings, overseerProvider)
    const ready = models.filter(model => model.ready && model.providerId !== undefined && allowed.has(model.providerId))
    return (current: string) => ready.filter(model => model.id !== current).map(model => ({ id: model.id, name: model.name, provider: model.providerId! }))
  }, [give, dynamicSettings, overseerProvider, models])
  return useMemo(() => {
    const byId = new Map(threads.map(thread => [thread.id, thread]))
    return { thread: id => byId.get(id), hostName: thread => threadHostName({ connections }, thread),
      chosenWords: chosen => chosenWords(chosen, models), stop: id => { void command({ type: 'interrupt', threadId: id }) },
      open: id => {
        const from = byId.get(id)?.delegatedBy
        if (from === undefined) void command({ type: 'select-thread', threadId: id })
        else if (byId.get(from)?.owlet !== undefined) { void command({ type: 'select-thread', threadId: id }); app?.actions.navigate('threads') }
        else openDelegatedThread(command, id, from, toolsStore)
      }, liveClock: now === undefined, now,
      machineName: hostId => { const listed = connections?.find(item => item.hostId === hostId); return listed === undefined ? undefined : listed.kind === 'local' ? t`this computer` : listed.name },
      ...(awayName !== undefined ? { away: { name: awayName, connected: awayConnected !== false, lastReadAt: lastReadAt ?? Number.NaN } } : {}),
      ...(checkReply ? { checkReply } : {}), ...(give && giveChoices ? { give, giveChoices } : {}) }
  }, [threads, models, connections, command, now, awayName, awayConnected, lastReadAt, checkReply, give, giveChoices, app, toolsStore, t])
}
/** The transcript's world for its rows, and its check reply tray, one open at a time (#1312). */
export function DelegationWorldProvider({ world, children }: { readonly world: DelegationWorld; readonly children: ReactNode }): ReactNode {
  return <DelegationWorldContext.Provider value={world}><CheckTraysProvider>{children}</CheckTraysProvider></DelegationWorldContext.Provider>
}

/** The outcome's ring and word, coloured by the outcome: what "Delegated by" shows of the newest brief. */
function Outcome({ view }: { readonly view: DelegatedView }): ReactNode {
  useInterfaceLanguageState()
  return <span className="delegation-outcome" data-outcome={view.outcome}>
    <span className="delegation-ring" data-outcome={view.outcome} aria-hidden="true" />{DELEGATION_OUTCOME_WORDS[view.outcome]}
  </span>
}

/** Each kind of delegated work's mark: a review, a Muse review, a check (#1312), or any other kind of work handed to a delegated thread. */
const KIND_GLYPHS: Record<DelegatedKind, LucideIcon> = { review: Search, 'muse-review': Sparkle, check: FlaskConical, work: GitFork }

/**
 * As Sotto last read it (#1310): the delegating thread's machine is not connected, or main could not read it afresh there.
 * What a row then says stood when that read did.
 */
const lastReadAway = (world: DelegationWorld): DelegationWorld['away'] =>
  world.away && (!world.away.connected || Number.isFinite(world.away.lastReadAt)) ? world.away : undefined

/** The line under a row, counting the seconds while the delegating thread waits in the call. */
function RowLine({ view, state, id, world, request }: { readonly view: DelegationView; readonly state: DelegatedState; readonly id: string; readonly world: DelegationWorld
  readonly request: AgentThread['requests'][number] | undefined }): ReactNode {
  const away = view.outcome === 'refused' ? undefined : lastReadAway(world)
  const ticking = view.outcome !== 'refused' && view.waiting && world.liveClock && !away
  const [now, setNow] = useState(() => world.now ?? Date.now())
  useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [ticking])
  const listed = view.thread !== undefined && world.thread(view.thread) !== undefined
  useInterfaceLanguageState()
  // A thread on another machine starts threads only there for now, and a refused start names what it asked for (#1310).
  const line = view.outcome === 'refused' ? world.away ? delegationRefusalLine(view, world.away.name, view.asked ? askedFor(view.asked, hostId => world.machineName?.(hostId)) : undefined)
    : delegatedLine(view, state, world.now ?? now, request, listed)
    // Its machine is not connected: how it stood when Sotto last read it, never a wait still counting (#1310).
    : away ? lastReadOutcome(away.name, view.outcome, away.lastReadAt, away.connected)
      : delegatedLine(view, state, world.now ?? now, request, listed)
  return <p id={id} className="delegated-work__line tt-paragraph">{line}</p>
}

/**
 * One delegation as a row of delegated work (Drake's pick on October 23, 2026, variant 2 of
 * docs/prototypes/delegated-work-prototype.html): the kind of work as a mark and a word, the delegated thread as a link
 * that opens it, its provider and machine, its state as a ring and a word, and a line on how the wait went, what it waits
 * on you for, or why Sotto refused it. A refused one links nowhere: nothing was started, and nothing was sent.
 */
export function DelegatedWorkRow({ view }: { readonly view: DelegationView }): ReactNode {
  const { t } = useLingui()
  const world = useContext(DelegationWorldContext)
  const lineId = useId(), metaId = useId()
  const rowItem = useRef<HTMLLIElement>(null), more = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState<RowMenuPlace | null>(null)
  // Give it to another model… turns the menu into the models it may go to; what stopped a move is said on the row.
  const [picking, setPicking] = useState(false)
  const [notGiven, setNotGiven] = useState<string | null>(null)
  // A check says Check, and once answered quotes its reply (#1312), only where Work across machines is on.
  const checks = useOwlFeature('cross-machine-work')
  const dynamicThreads = useOwlFeature('dynamic-threads')
  const trayOpen = useCheckTrayOpen(view.id)
  // Its words are messages; reading the language draws the row again when it changes (ADR-0123).
  useInterfaceLanguageState()
  if (world === null) return null
  const thread = view.thread === undefined ? undefined : world.thread(view.thread)
  const provider = thread?.providerId ?? (view.outcome === 'refused' ? view.provider : undefined)
  const check = checks && view.outcome !== 'refused' && view.check === true ? view : undefined
  const kind = delegatedKind(view.work, provider, check !== undefined)
  const Glyph = KIND_GLYPHS[kind]
  const request = pendingRequestOf(view, thread)
  const refused = view.outcome === 'refused'
  // As Sotto last read it on a machine it cannot read afresh now (#1310): that outcome, greyed, said as such.
  const lastRead = !refused && lastReadAway(world) !== undefined
  const state = lastRead ? { id: view.outcome, word: lastReadWord(view.outcome) } : delegatedState(view, kind, request !== undefined)
  const name = thread?.title ?? DELEGATION_WORK_TITLES[view.work]
  const kindWord = delegatedKindWord(kind, view.work)
  const stateWord = state.word, threadTitle = thread?.title ?? ''
  const label = refused
    ? view.action === 'send' && thread ? t`${kindWord}, not sent to ${threadTitle}, ${stateWord}` : t`${kindWord}, not delegated, ${stateWord}`
    : t`${kindWord}: ${name}, ${stateWord}`
  const machine = thread ? world.hostName(thread) : t({ message: 'This computer', comment: 'The computer Sotto runs on, named among the hosts that run threads.' })
  const Machine = thread?.remoteHost ? Server : Laptop
  // A refused start of a thread on another machine names no machine it could have started on (#1310).
  const shownMachine = thread !== undefined || !refused || world.away === undefined
  // Its start was held to Ask for approval on its machine (#1310), said as the roster says it.
  const held = view.outcome !== 'refused' && view.held && world.away ? heldLine(view.held, thread ? world.hostName(thread) : world.away.name) : undefined
  // The check's names for its controls: "the check on this computer", or on a host by its name, as the prototype says them.
  const checkMachine = thread?.remoteHost ? machine : t`this computer`
  const reply = check?.outcome === 'answered' ? <CheckReplyLine reply={check.checkReply} delegation={check} names={{ title: name, machine: checkMachine }} read={world.checkReply}
    onOpenCheck={thread ? () => world.open(thread.id) : undefined} /> : null
  // A Dynamic thread's worker says which model the overseer chose, at what effort and why (ADR-0191), and has a menu to open or stop it. Its reason alone goes with Keep local history.
  const overseen = dynamicThreads && view.outcome !== 'refused' && view.chosen !== undefined ? view : undefined
  const chosen = overseen?.chosen ? world.chosenWords?.(overseen.chosen) : undefined
  const replacedTitle = overseen?.replacedThread === undefined ? undefined : world.thread(overseen.replacedThread)?.title
  const working = thread !== undefined && isThreadTurnRunning(thread)
  const giveChoices = overseen?.chosen && world.give ? world.giveChoices?.(overseen.chosen.model) : undefined
  return <li ref={rowItem} className="delegated-work__row" data-outcome={view.outcome} data-state={state.id} data-check={check ? '' : undefined} data-tray-open={trayOpen || undefined} aria-label={label}>
    <Glyph size={14} aria-hidden="true" className="delegated-work__glyph" />
    <span className="delegated-work__name">
      <span className="delegated-work__kind">{kindWord}</span>
      {refused ? <span className="delegated-work__refused">{view.action === 'send' && thread ? <Trans>Not sent to {threadTitle}</Trans> : t`Not delegated`}</span>
        : thread ? <button type="button" className="delegation-link tt-focusable" aria-label={t`Open ${threadTitle}`} aria-describedby={`${metaId} ${lineId}`} title={thread.title}
          onClick={() => world.open(thread.id)}>{thread.title}</button>
          : <span>{name}</span>}
    </span>
    <span className="delegated-work__state" data-state={state.id} data-last-read={lastRead || undefined}>
      <span className="delegation-ring" data-outcome={view.outcome} data-state={state.id} data-last-read={lastRead || undefined} aria-hidden="true" />{state.word}
      {overseen && thread ? <button ref={more} type="button" className="delegated-work__more tt-focusable" aria-haspopup="menu" aria-expanded={menu !== null} aria-label={t`Actions for ${threadTitle}`}
        onClick={() => setMenu(current => current === null ? 'beside' : null)}><MoreHorizontal size={14} aria-hidden="true" /></button> : null}
    </span>
    {menu !== null && thread ? <RowMenu key={picking ? 'give' : 'actions'} label={picking ? t`Give ${threadTitle} to` : t`Actions for ${threadTitle}`} anchor={() => rowItem.current} place={menu}
      onClose={restore => { setMenu(null); setPicking(false); if (restore) more.current?.focus() }}
      groups={picking && overseen && giveChoices ? [giveChoices.map(choice => ({ id: choice.id, label: choice.name, icon: <ProviderMark provider={choice.provider} name={PROVIDER_LABELS[choice.provider]} size={14} />,
        run: () => { setNotGiven(null); void world.give!(overseen.id, choice.id).then(setNotGiven) } }))]
        : [[{ id: 'open', label: t`Open this thread`, run: () => world.open(thread.id) },
          ...giveChoices ? [{ id: 'give', label: t`Give it to another model…`, disabled: giveChoices.length === 0,
            ...giveChoices.length ? {} : { hint: t`No other ready model is on the list in Settings.` }, run: () => { setPicking(true); setMenu('beside') } }] : [],
          { id: 'stop', label: t`Stop this worker`, disabled: !working, ...working ? {} : { hint: t`It isn't working now.` }, run: () => world.stop?.(thread.id) }]]} /> : null}
    {reply}
    <p id={metaId} className="delegated-work__meta">
      {provider ? <><ProviderMark provider={provider} name={PROVIDER_LABELS[provider]} size={12} /><span>{chosen ?? PROVIDER_LABELS[provider]}</span>{shownMachine ? <span aria-hidden="true">·</span> : null}</> : null}
      {shownMachine ? <span className="delegated-work__machine" data-kind={thread?.remoteHost ? 'remote' : 'local'}><Machine size={12} aria-hidden="true" />{machine}</span> : null}
      <span className="tt-visually-hidden">, {state.word}.</span>
    </p>
    <RowLine view={view} state={state.id} id={lineId} world={world} request={request} />
    {overseen?.byUser ? <p className="delegated-work__why tt-paragraph"><span className="delegated-work__why-word"><Trans comment="Before the line saying the user, not the overseer, gave this piece to this model.">You:</Trans></span> <Trans>You chose this.</Trans></p>
      : overseen?.why ? <p className="delegated-work__why tt-paragraph"><span className="delegated-work__why-word"><Trans comment="Before the reason a Dynamic thread's model chose this model for this piece, in its own words.">Why:</Trans></span> {overseen.why}</p> : null}
    {notGiven ? <p className="delegated-work__why tt-paragraph" role="alert">{notGiven}</p> : null}
    {overseen?.effortHeld ? <p className="delegated-work__why tt-paragraph"><Trans>Its effort was held to the most you allow in Settings.</Trans></p> : null}
    {overseen?.replaces ? <p className="delegated-work__why tt-paragraph">{replacedTitle ? <Trans>It took over from {replacedTitle}.</Trans> : <Trans>It took over from an earlier worker.</Trans>}</p> : null}
    {held ? <p className="delegated-work__held tt-paragraph"><ShieldCheck size={13} aria-hidden="true" /><span>{held}</span></p> : null}
  </li>
}

/** Rows for the given delegations, in order: callers choose all turn history or omit finished work outside a fold. */
export function DelegatedWork({ views, label }: { readonly views: readonly DelegationView[] | undefined; readonly label?: string | null }): ReactNode {
  const { t } = useLingui()
  if (!views?.length) return null
  return <ul className="delegated-work" aria-label={label === undefined ? t`Delegated work` : label ?? undefined}>{views.map(view => <DelegatedWorkRow key={view.id} view={view} />)}</ul>
}

/** The turn's delegated work in a few words after its Worked for line, so a closed fold still says what it holds. */
export function DelegatedWorkSummary({ views }: { readonly views: readonly DelegationView[] | undefined }): ReactNode {
  useInterfaceLanguageState()
  const world = useContext(DelegationWorldContext)
  const checks = useOwlFeature('cross-machine-work')
  const dynamicThreads = useOwlFeature('dynamic-threads')
  if (!views?.length || world === null) return null
  const words = delegatedSummary(views, view => view.thread === undefined ? undefined : world.thread(view.thread), checks, dynamicThreads)
  return words ? <span className="thread-work__delegated"> · {words}</span> : null
}

/**
 * The provider's agents that still run in the background, for the rows under the last reply: none where the composer's
 * ornament may not show them either, and never a command, which waits rather than works and stays the ornament's alone.
 * A detached run is the exception: it stands whatever else holds the thread.
 */
export function stillWorkingAgents(work: readonly AgentBackgroundWork[] | undefined, ornamentAllowed: boolean): readonly AgentBackgroundWork[] | undefined {
  // A detached run's row is its only Stop (#2476), so it stands whatever else holds the thread: an error, a card waiting on
  // the user, a settle. It goes only when the run ends.
  const agents = work?.filter(task => task.type === 'detached-run' || (ornamentAllowed && task.type !== 'command'))
  return agents?.length ? agents : undefined
}

/**
 * One piece of the provider's own background work, such as a Claude Code subagent, as a row beside delegated work: its kind
 * as the Bot mark the fold's agent actions wear and a word, the provider's label for it, and Working. It is not a Sotto
 * thread, so it opens nothing, and it goes when the provider says it ended.
 */
function BackgroundWorkRow({ work }: { readonly work: AgentBackgroundWork }): ReactNode {
  const { t } = useLingui()
  const kindWord = BACKGROUND_WORK_LABELS[work.type]
  // A task the provider gave no label is labelled with its kind; the word is not said twice.
  const label = work.label === kindWord ? undefined : work.label
  const name = label === undefined
    ? t({ message: `${kindWord}, Working`, comment: '{kindWord} is the kind of a provider\'s background agent, such as Subagent; Working is its state.' })
    : t({ message: `${kindWord}: ${label}, Working`, comment: '{kindWord} is the kind of a provider\'s background agent; {label} is the provider\'s label for it.' })
  return <li className="delegated-work__row" data-outcome="working" data-state="working" data-background={work.type} aria-label={name}>
    <Bot size={14} aria-hidden="true" className="delegated-work__glyph" />
    <span className="delegated-work__name">
      <span className="delegated-work__kind">{kindWord}</span>
      {label === undefined ? null : <span title={label}>{label}</span>}
    </span>
    <span className="delegated-work__state" data-state="working">
      <span className="delegation-ring" data-outcome="working" data-state="working" aria-hidden="true" />{t({ message: 'Working', comment: 'A provider\'s background agent\'s state: it is running.' })}
    </span>
  </li>
}

/**
 * Stops one of the shown thread's detached runs (#2476), by its ID; resolves to why it did not, or null once it did. Absent
 * where nothing may stop one, and then the row has no Stop.
 */
export const DetachedRunStopContext = createContext<((runId: string) => Promise<string | null>) | null>(null)

/**
 * Stop for one of a thread's detached runs, wherever its row stands (under the last reply, in Tools › Agents): the host
 * that runs the thread looks again and ends that process alone. Resolves to why it did not, or null once it did.
 */
export function useDetachedRunStop(command: AgentConnection['command'] | undefined, threadId: string | undefined): (runId: string) => Promise<string | null> {
  const { t } = useLingui()
  const unreached = t`Sotto could not reach the computer that runs this thread. The run may still be running. Try Stop again once that computer is connected.`
  return useCallback((runId: string): Promise<string | null> => !command || threadId === undefined ? Promise.resolve(unreached)
    : command({ type: 'stop-detached-run', threadId, runId }).then(result => result === null ? unreached : result.error, () => unreached), [command, threadId, unreached])
}

/** How long a run has been going, counted in its own element every second so the transcript is not redrawn for a clock. */
function RunningFor({ startedAt }: { readonly startedAt: string }): ReactNode {
  const { t } = useLingui()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [])
  const time = formatDuration(Math.max(0, now - Date.parse(startedAt)))
  return <span>{t({ message: `running ${time}`, comment: 'How long a detached run has been going, such as "running 20m".' })}</span>
}

/**
 * A detached run (#2476, Zach's pick on November 11, 2026, variant 1 of docs/prototypes/detached-runs-prototype.html): an
 * agent client the thread started and cut loose, which Sotto found running. Its kind and name, Working, and Stop; under
 * them the client, the model and effort its command names, the folder it works in and how long it has run; then why it
 * is here, and its command behind a disclosure. It is not a Sotto thread, so it opens nothing, and it goes when it ends.
 */
export function DetachedRunRow({ work }: { readonly work: AgentBackgroundWork }): ReactNode {
  const { t } = useLingui()
  const stop = useContext(DetachedRunStopContext)
  const [stopping, setStopping] = useState(false)
  const [why, setWhy] = useState<string | null>(null)
  const metaId = useId(), lineId = useId()
  const run = work.run
  if (!run) return null
  const kindWord = BACKGROUND_WORK_LABELS['detached-run']
  // A run a thread started on another machine, which that machine found and reported (#2749), says where it runs.
  const machine = run.machine
  const label = machine === undefined ? work.label : t({ message: `${work.label} on ${machine}`, comment: 'A detached run on another machine: {0} is its name, such as "Codex run"; {machine} is the machine, such as forge.' })
  const model = run.model ? run.effort ? `${run.model}, ${run.effort}` : run.model : run.effort
  // The open command answers Escape: it closes, and focus goes back to its summary.
  const closeOnEscape = (event: React.KeyboardEvent<HTMLDetailsElement>): void => {
    const details = event.currentTarget
    if (event.key !== 'Escape' || !details.open) return
    event.preventDefault(); event.stopPropagation()
    details.open = false
    details.querySelector('summary')?.focus()
  }
  const press = (): void => {
    if (!stop || stopping) return
    setStopping(true); setWhy(null)
    void stop(work.id).then(reason => { setWhy(reason); setStopping(false) }, () => { setWhy(t`Sotto could not stop that detached run. It may still be running.`); setStopping(false) })
  }
  return <li className="delegated-work__row" data-outcome="working" data-state="working" data-background="detached-run"
    aria-label={t({ message: `${kindWord}: ${label}, Working`, comment: '{kindWord} is "Detached run"; {label} is the run\'s name, or its client and "run".' })} aria-describedby={`${metaId} ${lineId}`}>
    <SquareTerminal size={14} aria-hidden="true" className="delegated-work__glyph" />
    <span className="delegated-work__name">
      <span className="delegated-work__kind">{kindWord}</span>
      <span title={label}>{label}</span>
    </span>
    <span className="delegated-work__state" data-state="working">
      <span className="delegation-ring" data-outcome="working" data-state="working" aria-hidden="true" />{t({ message: 'Working', comment: 'A detached run\'s state: it is running.' })}
      {stop ? <button type="button" className="delegated-work__stop tt-focusable" disabled={stopping} aria-label={t`Stop the detached run ${label}`} onClick={press}>
        {stopping ? t({ message: 'Stopping…', comment: 'On the Stop button of a detached run while Sotto stops it.' }) : t({ message: 'Stop', comment: 'Ends a detached run the thread started.' })}</button> : null}
    </span>
    <p id={metaId} className="delegated-work__meta">
      <span>{run.client}</span>
      {model ? <><span aria-hidden="true">·</span><span>{model}</span></> : null}
      {run.folder ? <><span aria-hidden="true">·</span><span className="delegated-work__folder" title={run.folder}>{run.folder}</span></> : null}
      {work.startedAt ? <><span aria-hidden="true">·</span><RunningFor startedAt={work.startedAt} /></> : null}
    </p>
    <p id={lineId} className="delegated-work__line">{machine === undefined
      ? <Trans>Started from this thread and left running after its turn. Sotto found it running; its provider does not report it.</Trans>
      : <Trans>Started from this thread on {machine} and left running there. Sotto on {machine} found it running; its provider does not report it.</Trans>}</p>
    <details className="delegated-work__command" onKeyDown={closeOnEscape}><summary className="tt-focusable">{t({ message: 'Command', comment: 'Shows the command a detached run was started with.' })}</summary><code>{run.command}</code></details>
    {why ? <p className="delegated-work__why tt-paragraph" role="alert">{why}</p> : null}
  </li>
}

/**
 * The work of a finished turn that outlives its reply, under the reply, so it is not folded away while the thread waits on
 * it: the turn's delegations that have not settled, such as a Muse review still running, and, under the last reply, the
 * provider's own agents still running in the background. A delegation goes once it settles, an agent once the provider says
 * it ended, and both while the fold is open, where the delegations' rows and the agents' actions already are.
 */
export function StillWorking({ views, work }: { readonly views: readonly DelegationView[] | undefined; readonly work?: readonly AgentBackgroundWork[] | undefined }): ReactNode {
  const open = useMemo(() => views?.filter(view => !settledDelegation(view)) ?? [], [views])
  const headingId = useId()
  if (!open.length && !work?.length) return null
  return <section className="delegated-work-still" aria-labelledby={headingId}>
    <p id={headingId} className="delegated-work-still__heading"><Trans>Still working after this reply</Trans></p>
    <ul className="delegated-work">
      {open.map(view => <DelegatedWorkRow key={view.id} view={view} />)}
      {work?.map(task => task.type === 'detached-run' ? <DetachedRunRow key={task.id} work={task} /> : <BackgroundWorkRow key={task.id} work={task} />)}
    </ul>
  </section>
}

/**
 * A turn's rows under a reply with nothing to fold, omitting answered, failed and stopped work. While the provider's
 * agents still run, refusals, unknown outcomes and pauses stay above "Still working after this reply".
 */
export function UnfoldedWork({ views, work }: { readonly views: readonly DelegationView[] | undefined; readonly work: readonly AgentBackgroundWork[] | undefined }): ReactNode {
  const remaining = useMemo(() => views?.filter(view => !finishedDelegation(view)), [views])
  const settled = useMemo(() => work?.length ? remaining?.filter(settledDelegation) : remaining, [remaining, work])
  return <><DelegatedWork views={settled} />{work?.length ? <StillWorking views={remaining} work={work} /> : null}</>
}

/**
 * Which turn each delegation belongs to: the one the call was made in, opened by the user's message or a wake-up. A delegation
 * whose message is not among the messages shown goes last, unless it was made before the first of them, when it belongs
 * to history the reader has not opened yet.
 */
export function delegationsByTurn(views: readonly DelegationView[], messages: readonly { readonly id: string; readonly createdAt: string }[]): ReadonlyMap<string, readonly DelegationView[]> {
  const byTurn = new Map<string, DelegationView[]>()
  if (!views.length) return byTurn
  const shown = new Set(messages.map(message => message.id))
  const first = messages.length ? Date.parse(messages[0]!.createdAt) : Number.NaN
  for (const view of views) {
    const key = view.anchorMessageId !== undefined && shown.has(view.anchorMessageId) ? view.anchorMessageId
      : Number.isFinite(first) && Date.parse(view.createdAt) < first ? undefined : ''
    if (key !== undefined) byTurn.set(key, [...byTurn.get(key) ?? [], view])
  }
  return byTurn
}

/**
 * "Delegated by" the thread that delegated to this one, as a link back, with the outcome of its newest brief here
 * (#1029, design A). Nothing for a thread no other thread started, and nothing while the Owl list keeps delegation off.
 * While Watcher watches that thread, or the one that delegated it, the line says Watcher watches this one through it: a
 * delegated thread has no Watch of its own, since Watcher talks only to the top of a delegation (#1217, Zach's pick B on
 * November 7, 2026).
 */
export function DelegatedBy({ thread, state, command }: { readonly thread: AgentThread; readonly state: AgentState; readonly command: AgentConnection['command'] }): ReactNode {
  const { t } = useLingui()
  const enabled = useDelegationsEnabled()
  const newest = useNewestBrief(thread)
  const watched = useWatchedThreadIds()
  const parentId = enabled ? thread.delegatedBy : undefined
  if (parentId === undefined) return null
  const parent = state.host.threads.find(item => item.id === parentId)
  const parentTitle = parent?.title ?? ''
  const openLabel = t`Open ${parentTitle}, the thread that delegated to this one`
  // Watcher watches the top of a delegation and reaches what is below through it: the thread that delegated this one, or,
  // two levels down, the thread that delegated that one.
  const top = parent?.delegatedBy === undefined ? undefined : state.host.threads.find(item => item.id === parent.delegatedBy)
  const watchedThrough = parent !== undefined && (watched.has(parent.id) || top !== undefined && watched.has(top.id))
  return <div className="delegated-by">
    <GitFork size={14} aria-hidden="true" />
    <span>{parent
      ? <Trans>Delegated by <button type="button" className="delegation-link tt-focusable" aria-label={openLabel} title={parentTitle}
        onClick={() => void command({ type: 'select-thread', threadId: parent.id })}>{parentTitle}</button></Trans>
      : <Trans>Delegated by <span className="delegated-by__gone">a thread that is no longer listed</span></Trans>}</span>
    {watchedThrough ? <><span aria-hidden="true">·</span><span><Trans>Watched by Watcher through it</Trans></span></> : null}
    {newest ? <><span aria-hidden="true">·</span><Outcome view={newest} /></> : null}
  </div>
}

/**
 * The line under the composer delegation owns (#1029, design A). In a thread that delegated, while it works: Stop also
 * stops the threads it delegated that are working. In a delegated thread, only while something holds a send back: the
 * user's own turn there, which the thread that delegated waits out, or that thread's brief still being worked on.
 */
export function DelegationComposerNote({ thread, state, hideStop = false }: { readonly thread: AgentThread; readonly state: AgentState; readonly hideStop?: boolean }): ReactNode {
  const { t } = useLingui()
  const enabled = useDelegationsEnabled()
  const received = useDelegations(thread.delegatedBy === undefined ? undefined : thread.id).received
  const parentId = enabled ? thread.delegatedBy : undefined
  // Stop shows while the thread works, as the composer decides it; what it also stops is main's rule, a turn still running.
  const working = !hideStop && enabled && thread.status === 'running' && !isThreadClosed(thread) ? workingDelegatedThreads(state.host.threads, thread.id) : 0
  if (!enabled) return null
  if (working) return <p className="delegation-note tt-paragraph"><GitFork size={13} aria-hidden="true" /><span>{stopLine(working)}</span></p>
  if (parentId === undefined) return null
  const parent = state.host.threads.find(item => item.id === parentId)
  const note = delegatedNote(parent?.title ?? t`The thread that delegated`, received.at(-1), userTurnRunning(thread, received), isThreadTurnRunning(thread))
  return note === undefined ? null : <p className="delegation-note tt-paragraph"><GitFork size={13} aria-hidden="true" /><span>{note}</span></p>
}
