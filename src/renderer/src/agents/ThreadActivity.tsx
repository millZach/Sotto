import React, { createContext, memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  ArrowDownUp, Bot, Brain, Camera, Check, ChevronRight, CircleAlert, CircleCheck, CornerDownLeft, Copy, Eye, FilePen, Globe, Info, Keyboard, Link, ListChecks, MessageSquareText, MousePointerClick,
  MoveHorizontal, Play, Pointer, Scaling, Shrink, Smartphone, Square, SquareTerminal, Wrench, type LucideIcon,
} from 'lucide-react'
import type { MessageDescriptor } from '@lingui/core'
import { msg, plural } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import type { AgentActivity, OwnServerTurn } from '../../../shared/agentActivity'
import { isVisualMessage, type AgentThread } from '../../../shared/agents'
import { CodeBlock, MessageContent } from './MessageContent'
import { isTerminalActivity } from '../../../shared/agentActivity'
import {
  activityChanges, activityInput, activityLabel, activityLineCounts, agentStatusLabel, changeDiffIsCut, changeLeadKind, changesLineCounts, changeVerb, compactionSummary, displayDiff, fenced, formatDuration, groupSummary, inputDetail,
  isTurnRecord, liveTurnId, nestActivities, newestPlan, openActivityLabel, recordsLineCounts, runningTurnRecord, spokenLineCounts, statusText, stepsLabel, timingNote, turnHeadline, turnSteps, workingNow, workSummary, type ActivityGroup, type ActivityNode, type LineCounts, type TurnChange,
  activityLeadKind, commandCut, quickStep, spokenActivity, stepDescription, summaryBody, type ActivityLabel, type ActivityLeadKind, type CommandPart, type WorkingNow,
} from './threadActivityView'
import { useActivityBodies, useActivityBody } from './activityBodies'
import { CutCode, CutProse } from './ActivityBody'
import { DiffBlock } from '../tools/DiffBlock'
import { useTransientFlag, writeClipboard } from './richActions'
import { useInterfaceLanguageState } from '../state/interfaceLanguage'
import { shownCount, shownLineCount } from '../state/interfaceNumbers'
import { focusComposerFrom, TurnFailureReason, useOwnServerTurnActions, type OwnServerTurnActions } from './OwnServerTurn'
import { retryingWords, stillWaitingNote, stillWaitingWords, stopName, stopWords } from './ownServerTurnWords'
import { heardFrom, LiveServerMark } from './ServerMark'
import { chooseSteps, stepsOpen, useGroupSteps } from './stepsOpen'
import {
  browserLineName, browserLinesByTurn, browserRunWords, browserStepWords, foldBrowserRuns, linesStartingIn, PLACE, plainWords, sentenceWords, stepUnfinished, turnBrowserLines,
  type ActivityItem, type BrowserLinesStore, type BrowserRun, type BrowserVerb, type BrowserWords, type TurnLinesView,
} from './browserLine'
import { useOwlFeature } from '../state/owlFeature'
import { MOST_STEP_PICTURES, PictureScopeContext, StepPicturesSlot, usePictureScope, useStepPictures, withNested } from './StepPictures'
import { Fold } from './Fold'
import { folderKey } from './projectFolders'
import './activity.css'

/** A running turn shows its newest rows; older ones stay one click away. */
const LIVE_ROWS = 6

const ICONS: Record<AgentActivity['kind'], LucideIcon> = {
  turn: Info, command: SquareTerminal, 'file-change': FilePen, tool: Wrench, reasoning: Brain, plan: ListChecks, subagent: Bot, status: Info, compaction: Shrink,
}

/**
 * A compaction is a boundary in the conversation rather than work inside a turn, so it reads as a rule across
 * the transcript naming what the context went from and to. Only the sides the provider reported are named.
 */
export function CompactionLine({ record }: { readonly record: AgentActivity }): ReactNode {
  useInterfaceLanguageState()
  const summary = compactionSummary(record)
  return <p className="thread-boundary" role="separator" aria-label={[record.title, summary].filter(Boolean).join(', ')}>
    <span className="thread-boundary__rule" aria-hidden="true" />
    <span className="thread-boundary__label">
      <Shrink className="thread-boundary__icon" size={13} strokeWidth={1.8} aria-hidden="true" />
      <span>{record.title}</span>
      {summary ? <span className="thread-boundary__count">{summary}</span> : null}
    </span>
    <span className="thread-boundary__rule" aria-hidden="true" />
  </p>
}

export interface ActivityGroupViewProps {
  readonly group: ActivityGroup
  /** The group belongs to the turn still running: rows stay open. */
  readonly live: boolean
  readonly threadRunning: boolean
  /** The thread's provider is connected; clocks tick only then. */
  readonly connected: boolean
  /** Display name of the provider, for "Reported by Codex". */
  readonly provider: string
  /** Called before a disclosure changes height so the transcript can keep the control in place. */
  readonly onDisclosure?: ((element: HTMLElement) => void) | undefined
  /** How the turn ended, when a folded turn line above the group already says it. */
  readonly outcome?: AgentActivity['status'] | undefined
  /**
   * The group is all a fold holds, so its line would only say again what the Worked for line above it says: the rows stand
   * straight under that line, with no heading and no fold of their own.
   */
  readonly bare?: boolean | undefined
  /**
   * The group is drawn inside a Watcher reply's header the user opened, so it starts open and the press shows the news
   * turn's steps. Inside a Worked for fold it starts folded (ADR-0134, November 19 amendment).
   */
  readonly opened?: boolean | undefined
  /** The thread the group is drawn in, so a press on it is kept for the window's life; without one it holds while drawn. */
  readonly threadId?: string | undefined
}

/** Whole seconds while the clock runs, so the number does not flicker through tenths. */
const elapsedText = (startedAt: string): string => {
  const ms = Date.now() - Date.parse(startedAt)
  if (!Number.isFinite(ms)) return ''
  return ms < 60_000 ? `${Math.max(0, Math.floor(ms / 1000))}s` : formatDuration(ms)
}

/** Updates its own text once a second instead of re-rendering the transcript. */
function Elapsed({ startedAt }: { readonly startedAt: string }): ReactNode {
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const tick = (): void => { if (ref.current) ref.current.textContent = elapsedText(startedAt) }
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [startedAt])
  return <span ref={ref} className="thread-activity__clock" data-elapsed>{elapsedText(startedAt)}</span>
}

/**
 * Escape inside an open disclosure, on its button or anywhere in what it shows, folds it and leaves focus on its
 * button. The innermost open one answers first; a folded one leaves Escape to whatever holds it, such as a pane beside
 * Watcher, which closes. Set on the element whose first child is the disclosure's button.
 */
export function foldOnEscape(open: boolean, fold: (summary: HTMLElement) => void): (event: React.KeyboardEvent<HTMLElement>) => void {
  return event => {
    if (!open || event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
    const summary = event.currentTarget.querySelector<HTMLElement>(':scope > button[aria-expanded]')
    if (summary === null) return
    event.preventDefault()
    summary.focus()
    fold(summary)
  }
}

/** A change's added and removed lines, "+24 −8". Green and red are the success and error roles, as Changes draws them. */
export function LineCountMarks({ counts, spoken = true }: {
  readonly counts: LineCounts | null | undefined
  /** False where the name around it already says them. */
  readonly spoken?: boolean
}): ReactNode {
  if (!counts || (!counts.added && !counts.removed)) return null
  return <span className="thread-lines">
    <span dir="ltr" aria-hidden="true">
      {counts.added ? <span className="thread-lines__added">+{shownLineCount(counts.added)}</span> : null}
      {counts.added && counts.removed ? ' ' : null}
      {counts.removed ? <span className="thread-lines__removed">−{shownLineCount(counts.removed)}</span> : null}
    </span>
    {spoken ? <span className="tt-visually-hidden">, {spokenLineCounts(counts)}</span> : null}
  </span>
}

/** A reported change to one file, drawn with that file type's colours. */
function ChangeDiff({ diff, path }: { readonly diff: string; readonly path: string }): ReactNode {
  return <DiffBlock diff={displayDiff(diff).replace(/\n$/u, '')} path={path} />
}

/**
 * What a finished turn left behind, beside its line: one file by its verb and name, several by their count, each with the lines
 * it added and removed. It stays in view while the work is folded, because the files a turn changed are what a reader comes back
 * for; the diffs are the ones the provider reported.
 */
export function TurnChangedFiles({ changes, onDisclosure }: {
  readonly changes: readonly TurnChange[]
  readonly onDisclosure?: ((element: HTMLElement) => void) | undefined
}): ReactNode {
  useInterfaceLanguageState()
  const [open, setOpen] = useState(false)
  const bodyId = useId()
  // A diff its host sent cut is read whole when the list opens, from the same answer its Edit row reads.
  const sources = [...new Set(changes.flatMap(change => change.sources ?? []).flatMap(source => source ? [source.record] : []))]
  const views = new Map(useActivityBodies(sources, open).map(view => [view.sent, view]))
  if (!changes.length) return null
  const count = changes.length
  const only = count === 1 ? changes[0]! : undefined
  const onlyName = only ? only.path.split(/[\\/]/u).filter(Boolean).at(-1) ?? only.path : ''
  const label = only ? spokenActivity(changeLeadKind(only.kind), { lead: '', subject: onlyName })
    : plural(count, { one: `Changed ${{ files: shownCount(count) }} file`, other: `Changed ${{ files: shownCount(count) }} files` })
  return <div className="thread-changes" data-expanded={open || undefined} onKeyDown={foldOnEscape(open, summary => { onDisclosure?.(summary); setOpen(false) })}>
    <button type="button" className="thread-changes__summary tt-focusable" aria-expanded={open} aria-controls={open ? bodyId : undefined}
      onClick={event => { onDisclosure?.(event.currentTarget); setOpen(value => !value) }}>
      <FilePen className="thread-activity__icon" size={14} strokeWidth={1.8} aria-hidden="true" />
      <span className="thread-changes__words">{only
        ? <ActivityWords kind={changeLeadKind(only.kind)} label={{ lead: '', subject: onlyName, mono: true }} subjectClass="thread-changes__file" plain />
        : label}</span>
      <LineCountMarks counts={changesLineCounts(changes)} />
      <ChevronRight className="thread-activity__chevron" size={14} aria-hidden="true" />
    </button>
    <Fold open={open}><ul id={bodyId} className="thread-changes__list" aria-label={label}>
      {changes.map(change => <li key={change.path}>
        <p className="thread-activity__fact">{change.verb} <code>{change.path}</code></p>
        {change.diffs.map((diff, index) => {
          const source = change.sources?.[index], view = source && views.get(source.record)
          if (!source || !view) return <ChangeDiff key={index} diff={diff} path={change.path} />
          const whole = view.state === 'loaded' ? activityChanges(view.record)[source.index]?.diff ?? diff : diff
          return <CutCode key={index} view={view} kind="diff" text={displayDiff(whole)} language="diff" path={change.path} cut />
        })}
      </li>)}
    </ul></Fold>
  </div>
}

/**
 * Words for a turn that has reported nothing yet. They say only that the agent is still going: Sotto
 * cannot see inside a provider's turn, so no word here claims to know what it is thinking about.
 */
// A short turn only ever shows the first word, so that one still reads as work; the rest are for the longer waits.
// Lines from the film Spaceballs, quoted as the film has them: they stay English in every interface language, as they
// do on the iPhone (tests/unit/shared/iosWorkingWords.test.ts keeps the two lists the same).
const WORKING_WORDS = [
  'Combing the desert', 'Winding up the Schwartz', 'Going to plaid', 'Ludicrous speed', 'Consulting Yogurt',
  'Checking Mr. Radar', 'Cracking 1-2-3-4-5', 'Getting to now, now', 'Raising the air shield', 'Canning the Perri-air',
  'Waking Barf', 'Scanning for Druidia', 'Merchandising', 'Prepping for light speed',
] as const
const WORD_MS = 3800
const FADE_MS = 220

/** How long what is on the line holds it, so a quick run of steps reads rather than flickers, and a short gap between two steps never shows. */
const HOLD_MS = 1500

/** Reduced motion, from Sotto's own setting or the system's. */
const stillMotion = (): boolean => document.documentElement.dataset.reducedMotion === 'on' || (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false)

function writeWorking(node: HTMLElement, words: string, detail: HTMLElement | null, now: WorkingNow | null): void {
  node.textContent = words
  // The light crossing the words draws a lit copy of them, which reads the words from here.
  node.dataset.word = words
  // What is running for those words sits beside them, still and smaller; the light crosses only the words.
  if (detail) {
    detail.textContent = now?.detail ?? ''
    detail.toggleAttribute('data-code', now?.code === true)
  }
  if (!stillMotion()) for (const part of [node, detail?.parentElement]) part?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS, easing: 'ease-out' })
}

/** The step beside the words carries its row's mark from the opened steps, so it reads as the step and not as more of the sentence. */
const stepMark = (step: WorkingNow['step']): LucideIcon => step === undefined || step === 'reply' ? MessageSquareText : ICONS[step]

const nextWord = (current: number): number => (current + 1 + Math.floor(Math.random() * (WORKING_WORDS.length - 1))) % WORKING_WORDS.length

/** One string for what the line says, so a step that reads the same as the one on the line changes nothing. */
const workingKey = (now: WorkingNow | null): string | null => now === null ? null : `${now.words}\n${now.detail}`

/**
 * The working line's words: what the turn is on when it is known (`workingNow`), with what is running for it beside them,
 * else the Spaceballs words. Writes its own text instead of re-rendering the transcript, and never repeats the word it is
 * replacing. A change that comes with the steps opening or folding (`open`) shows at once, since it answers the press.
 */
function WorkingWord({ now, open }: { readonly now: WorkingNow | null; readonly open: boolean }): ReactNode {
  const { t } = useLingui()
  const ref = useRef<HTMLSpanElement>(null)
  const detailRef = useRef<HTMLSpanElement>(null)
  // The first words only: from here the effects write them, so a redraw of the line never undoes it.
  const [first] = useState(() => ({ words: now?.words ?? WORKING_WORDS[0], detail: now?.detail ?? '', code: now?.code === true }))
  // The step's mark is the one part React draws, and only when the step on the line changes.
  const [step, setStep] = useState(now?.step)
  const key = workingKey(now)
  const line = useRef({ step: key, at: 0, word: 0 })
  const latest = useRef(now)
  latest.current = now
  const pressed = useRef(open)
  useEffect(() => {
    const state = line.current
    const timer = window.setInterval(() => {
      const node = ref.current
      if (!node || state.step !== null || Date.now() - state.at < WORD_MS) return
      state.word = nextWord(state.word)
      writeWorking(node, WORKING_WORDS[state.word]!, detailRef.current, null)
    }, WORD_MS)
    return () => window.clearInterval(timer)
  }, [])
  useEffect(() => {
    const state = line.current
    const answer = pressed.current !== open
    pressed.current = open
    if (state.step === key) return
    const show = (): void => {
      const node = ref.current
      if (!node) return
      const shown = latest.current
      state.step = workingKey(shown)
      state.at = Date.now()
      if (shown !== null) { setStep(shown.step); writeWorking(node, shown.words, detailRef.current, shown); return }
      state.word = nextWord(state.word)
      writeWorking(node, WORKING_WORDS[state.word]!, detailRef.current, null)
    }
    // The words come back only after a gap that lasts; a new step waits out the hold of the one on the line.
    const wait = answer ? 0 : key === null ? HOLD_MS : state.at + HOLD_MS - Date.now()
    if (wait <= 0) { show(); return }
    const timer = window.setTimeout(show, wait)
    return () => window.clearTimeout(timer)
  }, [key, open])
  const Mark = stepMark(step)
  // The words are decoration over one unchanging fact, so assistive tech hears that fact once instead of every change.
  return <span className="thread-activity-live__now">
    <span ref={ref} className="thread-activity-live__word" data-word={first.words} aria-hidden="true">{first.words}</span>
    <span className="thread-activity-live__step" aria-hidden="true">
      <Mark className="thread-activity-live__mark" size={13} strokeWidth={1.8} aria-hidden="true" />
      <span ref={detailRef} className="thread-activity-live__detail" data-code={first.code || undefined}>{first.detail}</span>
    </span>
    <span className="tt-visually-hidden">{t({ message: 'Working', comment: 'A turn that is running.' })}</span>
  </span>
}

/** A finished subagent whose provider sent no result says so, instead of opening to nothing. */
function missingAgentOutput(record: AgentActivity): boolean {
  // Output its host kept back is there, at its whole size, even when none of it came with the record.
  return record.kind === 'subagent' && isTerminalActivity(record.status) && !record.output && record.cut?.output === undefined && !record.error && !record.agents?.some(agent => agent.message)
}

function hasDetails(record: AgentActivity): boolean {
  const text = record.kind === 'reasoning' ? summaryBody(record) : record.text
  return Boolean(record.command || record.cwd || record.output || record.error || text || record.changes?.length || record.steps?.length || record.agents?.length || record.truncated || record.cut)
    || missingAgentOutput(record)
}

const STEP_LABELS: Record<string, MessageDescriptor> = {
  completed: msg({ message: 'Done', context: 'plan step', comment: 'A plan step\'s state.' }),
  running: msg({ message: 'In progress', comment: 'A plan step\'s state.' }),
  pending: msg({ message: 'To do', comment: 'A plan step\'s state.' }),
}

/**
 * The plan as the provider last reported it. Sotto shows its state; only the provider can change it. Above a running turn's
 * working line it stands as the same checklist a size smaller (`live`), and an item whose state moves on fades into its new
 * mark, as the line's own words do.
 */
const PlanSteps = memo(function PlanSteps({ record, live = false }: { readonly record: AgentActivity; readonly live?: boolean }): ReactNode {
  const { t } = useLingui()
  const steps = record.steps ?? []
  const done = steps.filter(step => step.status === 'completed').length, total = steps.length
  const list = useRef<HTMLOListElement>(null)
  const seen = useRef<readonly string[] | null>(null)
  const statuses = steps.map(step => step.status).join('\n')
  useLayoutEffect(() => {
    if (!live) return
    const before = seen.current, now = statuses.split('\n')
    seen.current = now
    if (before === null || stillMotion()) return
    list.current?.querySelectorAll(':scope > li').forEach((item, index) => {
      if (before[index] !== undefined && before[index] !== now[index]) item.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS, easing: 'ease-out' })
    })
  }, [live, statuses])
  return <ol ref={list} className={live ? 'thread-activity__steps thread-activity-live__plan' : 'thread-activity__steps'}
    aria-label={t`Plan, ${{ done: shownCount(done) }} of ${{ total: shownCount(total) }} done`}>
    {steps.map((step, index) => <li key={`${index}:${step.text}`} data-status={step.status}>
      {step.status === 'completed' ? <Check className="thread-activity__step-done" size={13} strokeWidth={2.2} aria-hidden="true" /> : <span className="thread-activity__step-mark" aria-hidden="true" />}
      <span className="thread-activity__step-text">{step.text}</span>
      <span className="tt-visually-hidden">{Object.hasOwn(STEP_LABELS, step.status) ? t(STEP_LABELS[step.status]!) : step.status}</span>
    </li>)}
  </ol>
})

/**
 * Copies an opened step's command from the end of the command's line: in the row for a command with no description, whose words
 * cannot be selected, and beside the command that heads the well (Zach kept it on November 7, 2026, ADR-0134).
 */
function CopyCommand({ command }: { readonly command: string }): ReactNode {
  const { t } = useLingui()
  const [outcome, show] = useTransientFlag<'copied' | 'failed'>()
  const copy = (): void => { void writeClipboard(command).then(() => show('copied'), () => show('failed')) }
  const name = t({ message: 'Copy the command', comment: 'The accessible name of the button that copies the command an opened step ran.' })
  const tip = t({ message: 'Copy command', comment: 'Copies the command an opened step ran.' })
  return <span className="thread-activity__copy-command">
    <button type="button" className="thread-activity__copy tt-focusable" data-copied={outcome === 'copied' || undefined} aria-label={name} title={tip} onClick={copy}>
      {outcome === 'copied' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
    </button>
    <span className="thread-activity__copy-status" role="status" aria-live="polite">{outcome === null ? null : outcome === 'copied' ? t`Copied` : t`Copy failed`}</span>
  </span>
}

/** How many lines of what a command printed show before the rest waits for a press. */
const OUTPUT_LINES = 12

/**
 * An opened command's well: the command heads what came back, in the same fill with no box inside it, and long lines wrap
 * under a hanging indent (Zach's pick B of the November 6 follow-ups, ADR-0134's November 7 amendment). The command keeps its
 * own Copy beside it, and what came back has Copy in the well's corner; with nothing printed, the corner's Copy copies the
 * command.
 */
function StepWell({ command, children }: { readonly command?: string | undefined; readonly children?: ReactNode }): ReactNode {
  return <div className="thread-activity__well">
    {command ? <div className="thread-activity__well-head" dir="ltr">
      <p className="thread-activity__well-command"><code>{command}</code></p>
      {children ? <CopyCommand command={command} /> : null}
    </div> : null}
    {children ?? (command ? <CopyCommand command={command} /> : null)}
  </div>
}

/**
 * What a command printed, in its well. A long one shows its first twelve lines and says how many more there are, on a press
 * that shows the rest in place; a press is the way to read it all, and Copy in the well's corner takes it whole either way.
 * The well does not scroll inside the transcript's own scroll. A count of one or two more lines is not worth the press, so
 * such an output shows whole.
 */
function CommandOutput({ output, command }: { readonly output: string; readonly command?: string | undefined }): ReactNode {
  useInterfaceLanguageState()
  const [whole, setWhole] = useState(false)
  const well = useRef<HTMLDivElement>(null)
  const code = output.replace(/\n$/u, '')
  const lines = code.split('\n').length
  const more = whole || lines <= OUTPUT_LINES + 2 ? 0 : lines - OUTPUT_LINES
  const show = (): void => {
    setWhole(true)
    // The press goes with the rest it showed, so focus moves into what came back rather than off the page.
    well.current?.querySelector<HTMLElement>('pre')?.focus({ preventScroll: true })
  }
  return <div ref={well} className="thread-activity__output" data-held={more > 0 || undefined}>
    <StepWell command={command}><div className="rich-message"><CodeBlock code={code} language="output" lines={more > 0 ? OUTPUT_LINES : undefined} /></div></StepWell>
    {more > 0 ? <button type="button" className="thread-activity__more thread-activity__output-more tt-focusable" onClick={show}>
      {plural(more, { one: `Show ${{ lines: shownCount(more) }} more line`, other: `Show ${{ lines: shownCount(more) }} more lines` })}
    </button> : null}
  </div>
}

function ActivityDetails({ record: sent, provider, connected }: { readonly record: AgentActivity; readonly provider: string; readonly connected: boolean }): ReactNode {
  // A remote row whose host kept its long bodies back reads the record whole now that it is open (ADR-0025, October 18
  // amendment), and draws the part it was sent until then. Every other row draws exactly as it always has.
  // Only a body the row draws is worth the link: cut input that a command or an edit leaves out is not asked for.
  const sentParsed = activityInput(sent) !== null
  const textShown = sent.cut?.text !== undefined && !(sentParsed && (sent.kind === 'command' || sent.kind === 'file-change'))
  const needed = sent.cut !== undefined && (sent.cut.output !== undefined || textShown || activityChanges(sent).some((_, index) => changeDiffIsCut(sent, index)))
  const { t } = useLingui()
  const body = useActivityBody(sent, needed)
  const record = body.record, cut = body.state === 'whole' ? undefined : sent.cut
  // Where the row's time came from stands beside that time in the open row; here only what else was lost.
  const notes = [record.truncated ? t`Some details were not kept.` : ''].filter(Boolean)
  // Where a command ran is said only when it was not the thread's own folder, which the pane's header already names.
  const folder = useContext(ThreadFolderContext)
  const cwd = record.cwd && (folder === undefined || folderKey(folder) !== folderKey(record.cwd)) ? record.cwd : undefined
  // Native tool input arrives as JSON: it reads formatted, and is left out where the command or diff already shows it.
  const parsed = activityInput(record) !== null
  // A reasoning summary's heading is its row's words, so what it opens is the rest.
  const text = parsed ? inputDetail(record) : record.kind === 'reasoning' ? summaryBody(record) : record.text
  const json = parsed && record.kind !== 'command'
  // Cut input matters only where the row shows it: a command shows its description and an edit its diff instead.
  const cutText = cut !== undefined && textShown
  // The open row reads a one-line command whole, so it is said there once; a script of several lines keeps its block.
  const script = record.command !== undefined && record.command.trim().includes('\n')
  const said = cutText ? record.kind === 'reasoning' || !json
    ? <CutProse view={body} kind={record.kind === 'reasoning' ? 'thinking' : 'text'} text={text ?? ''} cut />
    : <CutCode view={body} kind="input" text={text ?? ''} language="json" cut />
    : text ? record.kind === 'reasoning'
      ? <MessageContent text={text} />
      : json ? <MessageContent text={fenced(text, 'json')} /> : <p className="thread-activity__text">{text}</p> : null
  // What ran and what it was for are the open row's, with the way to copy the command at the end of its line; the body leads
  // with what came back, then where it ran when that was somewhere else: each said once. A command whose input is not the provider's
  // description keeps those words here, first.
  const described = record.command !== undefined && stepDescription(record) !== ''
  // A described one-line command heads the well of what came back, since its row says only what it was for.
  const head = described && !script ? record.command : undefined
  return <div className="thread-activity__details">
    {record.steps?.length ? <PlanSteps record={record} /> : null}
    {record.command && !described ? said : null}
    {script ? <MessageContent text={fenced(record.command!, 'command')} /> : null}
    {record.command ? null : said}
    {activityChanges(record).map((change, index, changes) => <div className="thread-activity__change" key={`${change.path}:${index}`}>
      {/* A single changed file is already named by its row; a tool's files are what it touched. */}
      {changes.length > 1 || record.kind !== 'file-change' ? <p className="thread-activity__fact">{changeVerb(change.kind)} <code>{change.path}</code></p> : null}
      {cut && changeDiffIsCut(sent, index)
        ? <CutCode view={body} kind="diff" text={displayDiff(change.diff ?? '')} language="diff" path={change.path} cut />
        : change.diff ? <ChangeDiff diff={change.diff} path={change.path} /> : null}
    </div>)}
    {/* A workflow's own entry stands for its run; the list is its agents. */}
    {record.agents?.some(agent => agent.kind !== 'workflow') ? <ol className="thread-activity__agents" aria-label={t`Agents`} data-connected={connected || undefined}>
      {record.agents.filter(agent => agent.kind !== 'workflow').map((agent, index) => {
        const number = index + 1
        return <li key={agent.id} data-status={agent.status}>
          <span className="thread-activity__agent">{t({ message: `Agent ${{ number: shownCount(number) }}`, comment: 'One of the background agents a step started, numbered from 1.' })}</span>
          <span className="thread-activity__agent-status">{agentStatusLabel(agent.status)}</span>
          {agent.message ? <span className="thread-activity__agent-message">{agent.message}</span> : null}
        </li>
      })}
    </ol> : null}
    {cut?.output !== undefined
      // Held output opens at its end, before and after the rest arrives.
      ? <StepWell command={head}><CutCode view={body} kind="output" text={record.output ?? ''} language="output" cut /></StepWell>
      : record.output ? <CommandOutput output={record.output} command={head} /> : head ? <StepWell command={head} /> : null}
    {record.error ? <p className="thread-activity__error">{record.error}</p> : null}
    {cwd ? <p className="thread-activity__fact tt-paragraph"><Trans comment="Before the folder a command ran in.">In <code dir="ltr">{cwd}</code></Trans></p> : null}
    {missingAgentOutput(record) ? <p className="thread-activity__fact tt-paragraph"><Trans comment="{provider} is the provider's name, such as Codex.">{provider} did not report this agent’s result.</Trans></p> : null}
    {notes.length ? <p className="thread-activity__fact">{notes.join(' · ')}</p> : null}
  </div>
}

/**
 * A folded row's command, which gives way where it says least on a row too narrow for it whole (`commandCut`), so its verb and
 * the file it acts on stay readable. The parts are spans in one left-to-right isolate, so a right-to-left interface keeps the
 * command's direction (ADR-0123); the folders are laid out right to left so they lose their start, and the left-to-right mark
 * keeps their last separator on their right. A file after the first is one span with its folders, which goes whole once its
 * name has given way, so no ellipsis stands beside another.
 */
function RowCommand({ command, className }: { readonly command: string; readonly className: string }): ReactNode {
  const parts = commandCut(command)
  if (parts === null) return <span className={className} dir="ltr">{command}</span>
  const piece = (part: CommandPart, key: number): ReactNode =>
    <span key={key} className={`thread-activity__command-${part.role}`}>{part.role === 'folders' ? `${part.text}\u200e` : part.text}</span>
  // What stands before a later file, its folders and its name are one span.
  const pieces: ReactNode[] = []
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!
    if (part.role !== 'between') { pieces.push(piece(part, index)); continue }
    pieces.push(<span key={index} className="thread-activity__command-more">{parts.slice(index, index + 3).map((more, at) => piece(more, index + at))}</span>)
    index += 2
  }
  return <span className={className} dir="ltr" data-cut="">{pieces}</span>
}

/**
 * The plan record whose checklist stands above the working line, which the opened steps under that line keep as one
 * step without opening it again, so opening the steps adds what they did and never says the plan twice.
 */
const PlanInViewContext = createContext<string | undefined>(undefined)

/**
 * The folder the thread works in, so an opened command names the folder it ran in only when that was somewhere else.
 * Undefined while the thread's folder is not known, and then every opened command names its folder.
 */
export const ThreadFolderContext = createContext<string | undefined>(undefined)

const ActivityRow = memo(function ActivityRow({ node, connected, provider, quietUnknown, onDisclosure }: {
  readonly node: ActivityNode; readonly connected: boolean; readonly provider: string
  /** The group heading already says the outcome is unknown; the row keeps it for assistive tech only. */
  readonly quietUnknown: boolean
  readonly onDisclosure?: ((element: HTMLElement) => void) | undefined
}): ReactNode {
  const { t } = useLingui()
  const [pressedOpen, setOpen] = useState(false)
  const detailId = useId()
  const { record, children } = node
  // The plan in view above the working line is already open there: its row stands among the steps and opens nothing.
  const planInView = useContext(PlanInViewContext) === record.id
  const expandable = !planInView && (hasDetails(record) || children.length > 0)
  const open = pressedOpen && expandable
  const count = children.length
  const steps = count ? plural(count, { one: `${{ stepCount: shownCount(count) }} step`, other: `${{ stepCount: shownCount(count) }} steps` }) : ''
  // The plan in view is a step that happened, not its contents again: its checklist and progress stand above the line.
  const base = planInView ? { lead: '', subject: t({ message: 'Updated the plan', comment: 'A running turn\'s plan among its opened steps; the plan itself stands above the working line.' }), mono: false, preview: '' } : activityLabel(record)
  const label = steps ? { ...base, preview: [base.preview, steps].filter(Boolean).join(' · ') } : base
  const shown = open ? { ...openActivityLabel(record), preview: steps } : label
  // A command its provider described reads as what it was for alone, as Claude's summaries do, so the rows scan as what
  // happened (Zach's pick, ADR-0134's November 6 amendment). Its command shows once the row is open, whole under what it was
  // for, but a script of several lines leaves itself to its block. Folded, the command is still in the row's name and on its
  // tooltip.
  const purpose = planInView ? '' : stepDescription(record)
  const script = record.command?.trim().includes('\n') === true
  const status = planInView ? '' : statusText(record, connected)
  const Icon = record.status === 'failed' ? CircleAlert : ICONS[record.kind]
  const running = record.status === 'running' && !planInView
  const lines = activityLineCounts(record)
  // Where the time came from qualifies the time, so an open row keeps it for its time's tooltip and for assistive tech: in
  // view it would only name the thread's own provider again, or say beside no time that none was recorded.
  const timing = open ? timingNote(record, provider) : ''
  const timingId = useId()
  const quiet = quietUnknown && record.status === 'unknown'
  // A row's time shows only when it says something, open or folded: a step under a second leaves it to the row's name.
  const brief = quickStep(record)
  const timed = record.status === 'completed' && !brief
  // A reasoning summary's row shows its heading alone; assistive tech, which does not see its mark, hears what it is first.
  const kind = record.kind === 'reasoning' && label.subject !== record.title ? record.title : ''
  const spoken = planInView ? label.subject : [kind, purpose, spokenActivity(activityLeadKind(record), label), label.preview, lines ? spokenLineCounts(lines) : '',
    record.status === 'completed' ? status ? t({ message: `completed in ${status}`, comment: 'Read aloud after an action\'s name: how long it took.' }) : t({ message: 'completed', comment: 'Read aloud after an action\'s name.' }) : status].filter(Boolean).join(', ')
  const subject = purpose || label.subject
  // Open, a one-line command with no description is said whole in the row, and the way to copy it sits at the end of the
  // command's own line rather than on a line of its own: the slot holds its place there, and the button, which cannot sit
  // inside the row's own button, is drawn over it. A described one heads the well under the row instead (`StepWell`).
  const copied = open && record.kind === 'command' && record.command && !script && !purpose ? record.command : ''
  const copySlot = copied ? <span className="thread-activity__copy-slot" aria-hidden="true" /> : null
  // The row's pictures sit at its end, before its time (ADR-0170, pictures in steps); folded, it shows the newest of all it holds.
  const pictureRecords = useMemo(() => open ? [record] : withNested(record, children), [open, record, children])
  const pictures = useStepPictures(pictureRecords)
  const body = <>
    <Icon className="thread-activity__icon" size={15} strokeWidth={1.8} aria-hidden="true" />
    <span className="thread-activity__label" data-purpose={purpose ? '' : undefined}>
      {purpose ? <span className="thread-activity__subject">{purpose}</span> : !open && record.kind === 'command' && shown.mono && !shown.preview
        ? <RowCommand command={shown.subject} className="thread-activity__subject thread-activity__subject--mono" />
        : <><ActivityWords kind={activityLeadKind(record, open)} label={shown} subjectClass={shown.mono ? 'thread-activity__subject thread-activity__subject--mono' : 'thread-activity__subject'} />{copySlot}</>}
      {shown.preview ? <span className="thread-activity__preview"> {shown.preview}</span> : null}
    </span>
    <span className="thread-activity__meta" data-status={record.status} data-connected={connected || undefined}>
      <StepPicturesSlot count={Math.min(pictures.count, MOST_STEP_PICTURES)} more={pictures.count > MOST_STEP_PICTURES} />
      {/* An open edit's diff says its count at the head of what it opens, right under this row. */}
      <LineCountMarks counts={open && record.kind === 'file-change' ? null : lines} spoken={false} />
      {quiet || brief ? null : timed && timing ? <span title={timing}>{status}</span> : status}
      {running && connected && record.startedAt ? <> <Elapsed startedAt={record.startedAt} /></> : null}
      {timing ? <span id={timingId} className="tt-visually-hidden">{timing}</span> : null}
    </span>
    {expandable ? <ChevronRight className="thread-activity__chevron" size={14} aria-hidden="true" /> : null}
  </>
  // The step running now stands out from the finished ones, as the plan's item in progress does: its mark in the accent.
  // The tooltip sits on the row rather than its button, so assistive tech, which hears the command in the button's name, does
  // not hear it again as its description.
  return <li className="thread-activity__row" data-kind={record.kind} data-status={record.status} data-open={open || undefined}
    data-now={running && connected ? '' : undefined} title={purpose && !open && record.command ? record.command : undefined}
    onKeyDown={foldOnEscape(open, summary => { onDisclosure?.(summary); setOpen(false) })}>
    {expandable
      ? <button type="button" className="thread-activity__toggle tt-focusable" aria-expanded={open} aria-controls={open ? detailId : undefined} aria-label={spoken}
        aria-describedby={timing ? timingId : undefined}
        onClick={event => { onDisclosure?.(event.currentTarget); setOpen(value => !value) }}>{body}</button>
      : <div className="thread-activity__toggle" role="group" aria-label={spoken}>{body}</div>}
    {copied ? <CopyCommand command={copied} /> : null}
    {pictures.strip}{pictures.player}
    <Fold open={open}><div id={detailId} className="thread-activity__open">
      {hasDetails(record) ? <ActivityDetails record={record} provider={provider} connected={connected} /> : null}
      {children.length ? <ul className="thread-activity__rows thread-activity__rows--nested" aria-label={t({ message: `Steps in ${subject}`, comment: '{subject} is the name of the action the steps belong to.' })}>
        {children.map(child => <ActivityRow key={child.record.id} node={child} connected={connected} provider={provider} quietUnknown={quietUnknown} onDisclosure={onDisclosure} />)}
      </ul> : null}
    </div></Fold>
  </li>
})

/**
 * The work a provider reported after one message. Live, it lists its rows, which is how the working line shows the
 * running turn's steps once opened; settled, it folds to a single line, failures and all, and opens on a press (Zach's
 * pick, docs/prototypes/turn-steps-glow-prototype.html). It starts folded, inside an opened Worked for fold too, so a press
 * on a turn's line opens no group under it, and a press on the group opens that group alone (Zach's pick b of
 * docs/prototypes/groups-in-an-opened-fold-prototype.html, November 19, 2026). Inside a Watcher reply's header the user
 * opened it starts open, as before. Nothing here can act on the provider or its agents.
 */
export const ActivityGroupView = memo(function ActivityGroupView({ group, live, threadRunning, connected, provider, onDisclosure, outcome, bare = false, opened = false, threadId }: ActivityGroupViewProps): ReactNode {
  const { t } = useLingui()
  // A press is kept for the thread's group, so the group is drawn again as the user left it (ADR-0134, November 19 amendment).
  const [choice, setChoice] = useGroupSteps(threadId, group.turnId, group.anchorMessageId)
  const listId = useId()
  const expanded = choice ?? (live || opened)
  const headline = turnHeadline(group.turn, threadRunning)
  const summary = groupSummary(group.records)
  const lineCounts = recordsLineCounts(group.records)
  const canFold = !live && !bare && group.records.length > 0
  const name = [headline, summary, lineCounts ? spokenLineCounts(lineCounts) : ''].filter(Boolean).join(', ') || t({ message: 'Activity', comment: 'A group of work an agent did, when it has no summary.' })
  // Folded, its line shows the newest of its pictures; open, each row shows its own.
  const pictures = useStepPictures(group.records, canFold && !expanded)
  // A failed turn's own group is where a press that opens the thread at its failed turn lands.
  return <section className="thread-activity" data-turn-id={group.turnId} data-live={live || undefined} data-expanded={expanded || undefined} data-bare={bare || undefined}
    data-turn-outcome={group.turn?.status === 'failed' ? 'failed' : undefined}
    aria-label={name} onKeyDown={foldOnEscape(canFold && expanded, summary => { onDisclosure?.(summary); setChoice(false) })}>
    {canFold ? <button type="button" className="thread-activity__summary tt-focusable" aria-expanded={expanded} aria-controls={expanded ? listId : undefined} aria-label={name}
      onClick={event => { onDisclosure?.(event.currentTarget); setChoice(!expanded) }}>
      <ChevronRight className="thread-activity__chevron" size={14} aria-hidden="true" />
      {headline ? <span className="thread-activity__headline">{headline}</span> : null}
      {summary ? <span className="thread-activity__counts">{summary}</span> : null}
      {/* Once open, each row says its own. */}
      <LineCountMarks counts={expanded ? null : lineCounts} spoken={false} />
    </button> : null}
    {canFold ? <>{pictures.strip}{pictures.player}</> : !live && headline ? <p className="thread-activity__summary thread-activity__summary--static" data-status={group.turn?.status}>
      <CircleAlert className="thread-activity__chevron" size={14} aria-hidden="true" /><span className="thread-activity__headline">{headline}</span>
    </p> : null}
    <TurnFailureReason turn={group.turn} />
    {bare
      ? <ActivityGroupRows id={listId} group={group} live={live} connected={connected} provider={provider} onDisclosure={onDisclosure} outcome={outcome} />
      : <Fold open={expanded}><ActivityGroupRows id={listId} group={group} live={live} connected={connected} provider={provider} onDisclosure={onDisclosure} outcome={outcome} /></Fold>}
  </section>
})

/**
 * A group's rows, drawn only while they show. A running turn shows its newest six, with Show N earlier for the rest. Its plan
 * is one of its steps (ADR-0134).
 */
function ActivityGroupRows({ id, group, live, connected, provider, onDisclosure, outcome }: {
  readonly id: string
} & Pick<ActivityGroupViewProps, 'group' | 'live' | 'connected' | 'provider' | 'onDisclosure' | 'outcome'>): ReactNode {
  const [showAll, setShowAll] = useState(false)
  const quiet = useOwlFeature('quiet-browser')
  const records = group.records
  // Work done for a subagent or tool sits under it, and on Owl a run of calls to Sotto's browser is one line (ADR-0154).
  const nodes = useMemo(() => nestActivities(records), [records])
  // Within a transcript a line stands for its whole turn, and the group hears only of its own turn's lines; a view outside
  // one reads its own records.
  const shared = useTurnBrowserLines(quiet ? group.turnId : null)
  const lines = useMemo(() => !quiet ? null : shared ? shared.lines : turnBrowserLines(browserLinesByTurn(records), group.turnId),
    [quiet, shared, records, group.turnId])
  const shown: readonly ActivityItem[] = lines ? foldBrowserRuns(nodes, lines) : nodes.map(node => ({ node }))
  const earlier = live && !showAll ? Math.max(0, shown.length - LIVE_ROWS) : 0
  // A row's viewer steps through the pictures of its turn when the turn says which, or else of this group.
  const outer = useContext(PictureScopeContext)
  const scope = usePictureScope(records)
  const row = (item: ActivityItem): ReactNode => item.run
    ? <BrowserLine key={item.run.key} as="li" run={item.run} going={item.run.key === shared?.goingKey} connected={connected} onDisclosure={onDisclosure} />
    : <ActivityRow key={item.node.record.id} node={item.node} connected={connected} provider={provider} quietUnknown={(group.turn?.status ?? outcome) === 'unknown'} onDisclosure={onDisclosure} />
  if (!shown.length) return null
  return <PictureScopeContext.Provider value={outer ?? scope}><ul id={id} className="thread-activity__rows">
    {earlier ? <li className="thread-activity__earlier"><button type="button" className="thread-activity__more tt-focusable"
      onClick={event => { onDisclosure?.(event.currentTarget); setShowAll(true) }}><Trans comment="Shows the rows of work above the newest ones.">Show {earlier} earlier</Trans></button></li> : null}
    {(earlier ? shown.slice(-LIVE_ROWS) : shown).map(row)}
  </ul></PictureScopeContext.Provider>
}

/** How long a turn on one of the user's own servers waits with nothing from it before its line says it is still waiting. */
export const STILL_WAITING_MS = 30_000

/** True once a running wait has gone on for 30 seconds; one timer brings the line round when it does. */
function useStillWaiting(startedAt: string | undefined, active: boolean): boolean {
  const [, setDue] = useState(0)
  const due = startedAt === undefined ? Number.NaN : Date.parse(startedAt) + STILL_WAITING_MS
  useEffect(() => {
    if (!active || !Number.isFinite(due)) return
    const left = due - Date.now()
    if (left <= 0) return
    const timer = window.setTimeout(() => setDue(value => value + 1), left)
    return () => window.clearTimeout(timer)
  }, [active, due])
  return active && Number.isFinite(due) && Date.now() >= due
}

/**
 * The live line of a turn waiting on one of the user's own model servers: what it is waiting for, with Stop, the
 * thread's own interrupt. Only its words are announced, and politely, so a new try does not move anything.
 */
function OwnServerLine({ actions, server, mark, startedAt, steps }: {
  readonly actions: OwnServerTurnActions; readonly server: OwnServerTurn
  /** The server mark: hollow while the server is tried again, one cell walking round while it is waited for. */
  readonly mark: ReactNode
  /** When the turn began: given, the line says it is still waiting and counts from then; absent, it says which try it is. */
  readonly startedAt?: string | undefined
  /** The steps the turn took before the server needed trying again, still one press away. */
  readonly steps?: StepsDisclosure | undefined
}): ReactNode {
  const { i18n } = useLingui()
  const name = stopName(i18n)
  const words = startedAt === undefined ? retryingWords(i18n, server, server.attempt ?? 1, server.attempts ?? server.attempt ?? 1) : stillWaitingWords(i18n, server)
  const note = startedAt === undefined ? undefined : stillWaitingNote(i18n)
  return <div className="thread-activity-live thread-activity-live--own-server" data-testid="thread-activity-live" data-connected data-expanded={steps?.open || undefined}
    onKeyDown={steps?.onKeyDown}>
    {mark}
    <span className="thread-activity-live__state"><span role="status">{words}</span>{startedAt ? <> <Elapsed startedAt={startedAt} /></> : null}</span>
    <button type="button" className="thread-activity-live__stop tt-focusable" aria-label={name} title={name} disabled={!actions.canStop}
      onClick={event => { const pressed = event.currentTarget; actions.stop(); focusComposerFrom(pressed) }}>
      <Square size={10} fill="currentColor" aria-hidden="true" />{stopWords(i18n)}
    </button>
    {steps ? <StepsButton steps={steps} /> : null}
    {note ? <p className="thread-activity-live__note tt-paragraph">{note}</p> : null}
    {steps?.opened}
  </div>
}

/**
 * The first line of a running turn's opened steps, the running form of its Worked for line: "Working for 2m 14s · 4 steps ·
 * Ran 3 commands" (Zach's pick B of the November 6 follow-ups, ADR-0134's November 7 amendment). The working line itself
 * stays the words alone (ADR-0134, October 26 amendment); the time is one press away. It counts up once a second while the
 * steps are open, and only while the provider is connected.
 */
const WorkingFor = memo(function WorkingFor({ startedAt, connected, steps }: {
  readonly startedAt: string | undefined; readonly connected: boolean; readonly steps: readonly AgentActivity[]
}): ReactNode {
  const { t } = useLingui()
  const [, tick] = useState(0)
  useEffect(() => {
    if (!connected || startedAt === undefined) return
    const timer = window.setInterval(() => tick(value => value + 1), 1000)
    return () => window.clearInterval(timer)
  }, [connected, startedAt])
  const did = useMemo(() => workSummary(steps), [steps])
  const took = startedAt === undefined ? '' : elapsedText(startedAt)
  const headline = !connected ? t`Last seen working`
    : took ? t({ message: `Working for ${took}`, comment: '{took} is how long the running turn has worked so far, such as 2m 14s.' })
      : t({ message: 'Working', comment: 'A turn that is running.' })
  return <p className="thread-activity-live__head">{headline} · {stepsLabel(steps.length)}{did ? ` · ${did}` : null}</p>
})

/** A running turn's folded steps, as the line that holds them offers them. */
interface StepsDisclosure {
  readonly id: string; readonly label: string; readonly open: boolean; readonly opened: ReactNode
  readonly onToggle: (event: React.MouseEvent<HTMLElement>) => void; readonly onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void
}

/** The button a line that says something else offers the turn's folded steps with: their count and a chevron. */
function StepsButton({ steps }: { readonly steps: StepsDisclosure }): ReactNode {
  return <button type="button" className="thread-activity-live__stop tt-focusable" aria-expanded={steps.open} aria-controls={steps.open ? steps.id : undefined}
    onClick={steps.onToggle}>{steps.label}<ChevronRight className="thread-activity__chevron" size={14} aria-hidden="true" /></button>
}

/**
 * The running turn's ID, memoising the scan over `thread.activities` so text streaming chunks never re-scan every
 * activity record while falling back to the newest user message when no lifecycle record runs.
 */
export function useLiveTurnId(thread: Pick<AgentThread, 'status' | 'activities' | 'messages'>): string | null {
  const running = thread.status === 'running'
  const activeTurn = useMemo(() => running ? runningTurnRecord(thread.activities) : undefined, [running, thread.activities])
  if (!running) return null
  if (activeTurn !== undefined) return activeTurn.turnId
  return liveTurnId({ status: thread.status, activities: undefined, messages: thread.messages })
}

/** How a running turn's working line starts: as the user left it, or else folded. */
function lineStart(threadId: string, turnId: string | null): { readonly threadId: string; readonly turnId: string | null; readonly open: boolean } {
  return { threadId, turnId, open: turnId !== null && stepsOpen(threadId, turnId) }
}

/**
 * One line at the end of a running turn: the working words, with a slow light crossing them while the agent works, and
 * the turn's steps folded under them. A press opens the steps, newest last, and Escape folds them again (Zach's pick,
 * variant A of docs/prototypes/turn-steps-glow-prototype.html). The words carry the wait; what the turn is doing is one
 * press away, and assistive tech hears how many steps it has taken instead of the words.
 */
export function LiveActivity({ thread, connected, provider, onDisclosure, sendingSince, replySettled = false }: {
  readonly thread: Pick<AgentThread, 'id' | 'status' | 'activities' | 'messages'> & Partial<Pick<AgentThread, 'compaction' | 'requests'>>; readonly connected: boolean
  /** Display name of the provider, for the opened steps' "Reported by Codex". */
  readonly provider: string
  /** Called before the steps open or fold so the transcript can keep the line in place. */
  readonly onDisclosure?: ((element: HTMLElement) => void) | undefined
  /**
   * When the user pressed Send, while that prompt is still on its way. The line shows from there rather than from the
   * provider's first word; its own running turn takes the line over as soon as it arrives.
   */
  readonly sendingSince?: string | undefined
  /** The newest reply stopped receiving tokens while the turn stays open on background or held work (#2840). */
  readonly replySettled?: boolean | undefined
}): ReactNode {
  const { t, i18n } = useLingui()
  const stepsId = useId()
  const activities = thread.activities
  const turnId = useLiveTurnId(thread)
  // The line stays mounted between turns and threads. Each turn holds what the user chose on its line, kept for the
  // window's life so it holds when the thread is shown again; until then it starts folded.
  const [held, setHeld] = useState(() => lineStart(thread.id, turnId))
  const start = held.threadId === thread.id && held.turnId === turnId ? held : lineStart(thread.id, turnId)
  if (start !== held) setHeld(start)
  // Keep first-matching lifecycle semantics when two lifecycle records share one turnId, memoised on activities.
  const turn = useMemo(
    () => turnId === null ? undefined : activities?.find(record => record.turnId === turnId && isTurnRecord(record)),
    [turnId, activities],
  )
  // On Owl the calls a browser line stands for are in the transcript already (ADR-0154), so they are not here too. A call
  // under a subagent keeps its row, under that subagent.
  const quiet = useOwlFeature('quiet-browser')
  const shared = useTurnBrowserLines(quiet ? turnId : null)
  const steps = useMemo(() => {
    const all = turnId === null ? [] : turnSteps({ activities }, turnId)
    if (!quiet || turnId === null) return all
    const folded = (shared ? shared.lines : turnBrowserLines(browserLinesByTurn(activities), turnId)).folded
    return folded.size ? all.filter(record => !folded.has(record.id)) : all
  }, [activities, turnId, quiet, shared])
  // A turn on one of the user's own model servers (ADR-0124, October 24 amendment) says so while OpenCode tries the
  // server again, and once the server has sent nothing for 30 seconds.
  const own = useOwnServerTurnActions()
  const server = own !== null && connected && turn?.status === 'running' ? turn.ownServer : undefined
  const heard = server !== undefined && turn !== undefined && heardFrom(thread, turn)
  const waiting = useStillWaiting(turn?.startedAt, server !== undefined && server.attempt === undefined && turnId !== null && !heard)
  // Its server mark stands where the pulse would (ADR-0124, November 1 amendment): hollow while OpenCode tries the server
  // again, one cell walking round while the server reads the prompt, and a step round for each piece of text it writes.
  const mark = server === undefined || turn === undefined ? null : <LiveServerMark thread={thread} turn={turn} heard={heard} attempt={server.attempt} />
  const open = start.open
  const last = thread.messages.at(-1)
  // A reply from before this turn began, such as the one above a Watcher news turn, or one that has already settled
  // while the turn waits on background work (#2840), is not being written now.
  const replyId = !replySettled && last?.role === 'assistant' && !isVisualMessage(last) && !(turn?.startedAt && Date.parse(last.createdAt) < Date.parse(turn.startedAt)) ? last.id : undefined
  // A request waiting on the user holds the turn, so the line says so rather than that a reply is being written.
  const requests = thread.requests
  const waitingOn = requests?.some(request => request.kind === 'permission') ? 'permission' : requests?.length ? 'question' : undefined
  // Read again only when the turn's steps, its newest reply or what it waits on change, not for each word of a reply
  // streaming in, or when the interface language does, since the words are in it.
  const now = useMemo(() => workingNow(steps, replyId, waitingOn), [steps, replyId, waitingOn, i18n.locale])
  // With the steps open, the step running now is their newest row, so the line leaves it there and carries the turn's own
  // words, the Spaceballs words, as it does between steps: each is said once. A reply being written or a request waiting on
  // the user has no row, so the line keeps saying it.
  const lineNow = open && now?.stepId !== undefined ? null : now
  // When the provider sent a plan, its checklist stands above the line while the turn runs (ADR-0134, November 5 amendment,
  // "the plan stays in view"). Its record is still one of the steps under the line, a row that does not open the list again;
  // once the steps are open the checklist reads each item whole, as the opened plan did.
  const plan = useMemo(() => newestPlan(steps), [steps])
  // Folded, the line shows the newest pictures of the turn's steps (ADR-0170, pictures in steps); open, each row shows its own.
  const pictureScope = usePictureScope(steps)
  const pictures = useStepPictures(steps, !open)
  const checklist = plan ? <PlanSteps record={plan} live /> : null
  // Stable group object for the memoised ActivityGroupView so text chunks that leave `steps` unchanged skip redrawing it.
  const liveGroup = useMemo<ActivityGroup | null>(
    () => turnId === null || !steps.length ? null : { key: `live:${turnId}`, turnId, anchorMessageId: null, records: steps },
    [turnId, steps],
  )
  // The line holds the user's choice, and the turn's Worked for line takes it over once the turn ends.
  const choose = (turnId: string, open: boolean): void => { setHeld({ threadId: thread.id, turnId, open }); chooseSteps(thread.id, turnId, open) }
  const disclosure: StepsDisclosure | undefined = liveGroup === null || turnId === null ? undefined : {
    id: stepsId, label: stepsLabel(steps.length), open,
    opened: <Fold open={open}><div id={stepsId} className="thread-activity-live__steps">
      <WorkingFor startedAt={turn?.startedAt ?? sendingSince} connected={connected} steps={steps} />
      <ActivityGroupView group={liveGroup} live threadRunning connected={connected} provider={provider} onDisclosure={onDisclosure} />
    </div></Fold>,
    onToggle: event => { onDisclosure?.(event.currentTarget); choose(turnId, !open) },
    onKeyDown: foldOnEscape(open, summary => { onDisclosure?.(summary); choose(turnId, false) }),
  }
  // Compaction holds the thread in the running state without a turn of its own, and a line saying the agent
  // is working would be the wrong thing to read while the only thing happening is the context being folded up.
  // A turn that compacts part-way keeps its steps one press away.
  if (thread.compaction?.status === 'running') {
    return <div className="thread-activity-live" data-testid="thread-activity-live" data-connected={connected || undefined} data-expanded={open || undefined}
      onKeyDown={disclosure?.onKeyDown}>
      <div className="thread-activity-live__line">
        <i className="thread-activity__pulse" data-connected={connected || undefined} aria-hidden="true" />
        <span className="thread-activity-live__state" role="status">{connected ? t`Compacting context` : t`Last seen compacting context`}</span>
      </div>
      {disclosure ? <StepsButton steps={disclosure} /> : null}
      {disclosure?.opened}
    </div>
  }
  if (turnId === null && sendingSince === undefined) return null
  if (server !== undefined && own !== null && server.attempt !== undefined) {
    return <OwnServerLine actions={own} server={server} mark={mark} steps={disclosure} />
  }
  if (server !== undefined && own !== null && waiting && turn?.startedAt) {
    return <OwnServerLine actions={own} server={server} mark={mark} startedAt={turn.startedAt} steps={disclosure} />
  }
  // No clock sits beside the words (ADR-0134, October 26 amendment), and no sign of a failed step.
  const words = <>
    {mark ?? <i className="thread-activity__pulse" data-connected={connected || undefined} aria-hidden="true" />}
    <span className="thread-activity-live__state">{connected ? <WorkingWord now={lineNow} open={open} /> : t`Last seen working`}</span>
  </>
  // Until the turn has a step there is nothing to open, so the line is only its words.
  if (!disclosure) return <div className="thread-activity-live" data-testid="thread-activity-live" data-connected={connected || undefined}>
    {checklist}
    <div className="thread-activity-live__line">{words}</div>
  </div>
  const taken = disclosure.label
  const name = connected ? t({ message: `Working, ${taken} so far`, comment: '{taken} is how many steps the running turn has taken, such as 3 steps.' })
    : t({ message: `Last seen working, ${taken} so far`, comment: '{taken} is how many steps the turn had taken, such as 3 steps.' })
  return <div className="thread-activity-live" data-testid="thread-activity-live" data-connected={connected || undefined} data-expanded={open || undefined}
    onKeyDown={disclosure.onKeyDown}>
    {checklist}
    <button type="button" className="thread-activity-live__line tt-focusable" aria-expanded={open} aria-controls={open ? stepsId : undefined} aria-label={name}
      aria-description={connected ? now?.spoken : undefined} onClick={disclosure.onToggle}>
      {words}
      <ChevronRight className="thread-activity__chevron" size={14} aria-hidden="true" />
    </button>
    <PictureScopeContext.Provider value={pictureScope}>
      {pictures.strip}{pictures.player}
      <PlanInViewContext.Provider value={plan?.id}>{disclosure.opened}</PlanInViewContext.Provider>
    </PictureScopeContext.Provider>
  </div>
}

const STEP_ICONS: Record<BrowserVerb, LucideIcon> = {
  open: Globe, 'phone-open': Smartphone, start: Play, navigate: Globe, click: MousePointerClick, type: Keyboard, key: CornerDownLeft,
  scroll: ArrowDownUp, tap: Pointer, swipe: MoveHorizontal, inspect: Eye, screenshot: Camera, viewport: Scaling, work: Globe,
  status: Info, pages: ListChecks, finish: CircleCheck, close: Square, servers: SquareTerminal,
  'cloud-open': Smartphone, 'cloud-tap': Pointer, 'cloud-swipe': MoveHorizontal, 'cloud-type': Keyboard, 'cloud-key': CornerDownLeft,
  'cloud-button': CornerDownLeft, 'cloud-url': Link, 'cloud-inspect': Eye, 'cloud-screenshot': Camera, 'cloud-work': Smartphone,
  'cloud-status': Info, 'cloud-finish': CircleCheck,
}

/**
 * A run of the agent's calls to Sotto's own browser as one quiet line that updates in place (ADR-0154; Owl only):
 * "Browsing localhost:5173 · clicked in the page" while the run goes on, "Browsed localhost:5173 · 9 steps" once the turn
 * has moved on. A press opens the steps in plain words, a failed one marked, and Escape folds them. The dot holds still:
 * the page itself is in Tools, so the line only says where the agent is.
 */
export function BrowserLine({ run, going, connected, onDisclosure, as: Tag = 'div' }: {
  readonly run: BrowserRun
  /** The run is the turn's newest work and the agent has not finished its task. */
  readonly going: boolean
  readonly connected: boolean
  readonly onDisclosure?: ((element: HTMLElement) => void) | undefined
  /** An item among a group's rows, or a line of its own in the transcript. */
  readonly as?: 'li' | 'div'
}): ReactNode {
  useInterfaceLanguageState()
  const [open, setOpen] = useState(false)
  const listId = useId()
  const { headline, detail } = browserRunWords(run, going)
  const Icon = run.kind === 'cloud' ? Smartphone : Globe
  const lastFailed = going ? run.steps.at(-1)!.failed : run.steps.some(step => stepUnfinished(step, true))
  const said = plainWords(headline)
  // Folded, the line shows the newest pictures of its run; open, each step shows its own.
  const records = useMemo(() => run.steps.map(step => step.record), [run.steps])
  const pictures = useStepPictures(records, !open)
  return <Tag className="thread-browser" data-kind={run.kind} data-going={going || undefined} data-open={open || undefined}
    onKeyDown={foldOnEscape(open, summary => { onDisclosure?.(summary); setOpen(false) })}>
    <button type="button" className="thread-browser__line tt-focusable" aria-expanded={open} aria-controls={open ? listId : undefined}
      aria-label={browserLineName(run, open, `${said} · ${plainWords(detail)}`)}
      onClick={event => { onDisclosure?.(event.currentTarget); setOpen(value => !value) }}>
      <Icon className="thread-browser__icon" size={14} strokeWidth={1.8} aria-hidden="true" />
      {going ? <i className="thread-browser__dot" data-connected={connected || undefined} aria-hidden="true" /> : null}
      <span className="thread-browser__words"><Words words={headline} /> <span className="thread-browser__detail" data-failed={lastFailed || undefined}>· <Words words={detail} /></span></span>
      {open ? null : <StepPicturesSlot count={Math.min(pictures.count, MOST_STEP_PICTURES)} more={pictures.count > MOST_STEP_PICTURES} />}
      <ChevronRight className="thread-activity__chevron" size={14} aria-hidden="true" />
    </button>
    {pictures.strip}{pictures.player}
    <Fold open={open}><ol id={listId} className="thread-browser__steps" aria-label={said}>
      {run.steps.map(step => {
        const unfinished = stepUnfinished(step, !going)
        const StepIcon = unfinished ? CircleAlert : STEP_ICONS[step.verb]
        return <li key={step.record.id} data-failed={unfinished || undefined}>
          <StepIcon className="thread-browser__step-icon" size={14} strokeWidth={1.8} aria-hidden="true" />
          <span className="thread-browser__step"><Words words={sentenceWords(browserStepWords(step, !going))} /></span>
          {open ? <BrowserStepPictures record={step.record} /> : null}
        </li>
      })}
    </ol></Fold>
  </Tag>
}

/** One browser step's pictures at the end of its line, once its run is open. */
function BrowserStepPictures({ record }: { readonly record: AgentActivity }): ReactNode {
  const records = useMemo(() => [record], [record])
  const { strip, player } = useStepPictures(records)
  return <>{strip}{player}</>
}

/**
 * Translated words with an address or key name kept left to right in its own element, in a sentence of either direction
 * (ADR-0123).
 */
function Words({ words }: { readonly words: BrowserWords }): ReactNode {
  if (words.place === undefined) return words.text
  const at = words.text.indexOf(PLACE)
  return <>{words.text.slice(0, at)}<span className="thread-browser__place" dir="ltr">{words.place}</span>{words.text.slice(at + PLACE.length)}</>
}

/**
 * The transcript's browser lines (ADR-0154; Owl only), one view a turn. The store itself never changes, so nothing is drawn
 * again for providing it; each part reads its own turn with `useTurnBrowserLines`. Null on stable, and outside a transcript.
 */
export const BrowserLinesContext = createContext<BrowserLinesStore | null>(null)

const NO_SUBSCRIPTION = (): (() => void) => () => undefined

/** One turn's browser lines, drawn again only when that turn's own view changes. Null outside a transcript or with no turn. */
function useTurnBrowserLines(turnId: string | null): TurnLinesView | null {
  const store = useContext(BrowserLinesContext)
  return useSyncExternalStore(store === null || turnId === null ? NO_SUBSCRIPTION : store.subscriberFor(turnId), () => store === null || turnId === null ? null : store.view(turnId))
}

/**
 * The running turn's browser line where its first call happened in the transcript (ADR-0154; Owl only), one for Sotto's
 * browser and one for the cloud iPhone at most. The rest of the turn's work stays folded under its working line.
 */
export function LiveBrowserLines({ group, connected, onDisclosure }: {
  readonly group: ActivityGroup; readonly connected: boolean
  readonly onDisclosure?: ((element: HTMLElement) => void) | undefined
}): ReactNode {
  const shared = useTurnBrowserLines(group.turnId)
  const records = group.records, lines = shared?.lines
  // Read again only when the group's records or its turn's lines change, not for each word of a reply streaming in.
  const runs = useMemo(() => lines === undefined ? [] : linesStartingIn(records, lines), [records, lines])
  if (shared === null || !runs.length) return null
  return <div className="thread-browser-lines">
    {runs.map(run => <BrowserLine key={run.key} run={run} going={run.key === shared.goingKey} connected={connected} onDisclosure={onDisclosure} />)}
  </div>
}

/**
 * A row's verb and subject as one message, so a language puts the path where its grammar wants it (ADR-0123). A path
 * or command keeps its own left-to-right box inside the sentence. `plain` leaves the verb in the line's own colour.
 */
function ActivityWords({ kind, label, subjectClass, plain = false }: {
  readonly kind: ActivityLeadKind | null
  readonly label: Pick<ActivityLabel, 'lead' | 'subject' | 'mono'>
  readonly subjectClass: string | undefined
  readonly plain?: boolean
}): ReactNode {
  const subject = <span className={subjectClass} {...(label.mono ? { dir: 'ltr' } : {})}>{label.subject}</span>
  const words = kind === 'created' ? <Trans comment="A file change; {subject} is the file's path.">Created {subject}</Trans>
    : kind === 'deleted' ? <Trans comment="A file change; {subject} is the file's path.">Deleted {subject}</Trans>
      : kind === 'edited' ? <Trans comment="A file change; {subject} is the file's path.">Edited {subject}</Trans>
        : kind === 'moved' ? <Trans comment="A file change; {subject} is the file's path.">Moved {subject}</Trans>
          : kind === 'wrote' ? <Trans comment="A file change; {subject} is the file's path.">Wrote {subject}</Trans>
            : kind === 'changed' ? <Trans comment="An open change of several files; {subject} is how many, such as 3 files.">Changed {subject}</Trans>
              : null
  if (words === null) return <>{label.lead ? plain ? `${label.lead} ` : <span className="thread-activity__lead">{label.lead} </span> : null}{subject}</>
  return plain ? words : <span className="thread-activity__lead">{words}</span>
}
