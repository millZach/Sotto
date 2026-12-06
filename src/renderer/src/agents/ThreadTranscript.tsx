import { modPart } from '../../../shared/modParts'
import { ThreadMediaTiles } from './ThreadMediaTiles'
import { PictureScopeContext, StepPicturesThreadContext, usePictureScope, useStepPictures, type StepPicturesThread } from './StepPictures'
import { isCouncilPromptText } from '../../../shared/council'
import React, { createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useResponseStreaming } from './responseStreaming'
import { useMark } from '../components/marks'
import { createPortal, flushSync } from 'react-dom'
import { ArrowDown, ArrowRightLeft, Check, ChevronRight, Copy, GitFork, MessageSquare } from 'lucide-react'
import type { MessageDescriptor } from '@lingui/core'
import { msg, ph, plural } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { picturesStandInThread, type AgentActivity } from '../../../shared/agentActivity'
import { hostForThread, isThreadBusy, isVisualMessage, type AgentMessage, type AgentState, type ThreadContinuedIn, type ThreadModelMoved } from '../../../shared/agents'
import { Button } from '../components/Button'
import type { AgentConnection } from './AgentContext'
import { sendThreadRevision } from './threadSubmission'
import { useWatchActions } from '../watcher/watcherRoom'
import { watchAfterSend } from '../watcher/watchOnSend'
import { followupsFor } from './ThreadFollowups'
import { deliveryFor, deliveryPending, hasDraftContent, queuedRevision, submissionStatus, useSubmissions, useThreadComposer, type Submission, type SubmissionStatus, type ThreadDraftStore } from './threadDraftStore'
import { clockLabel, type ThreadRow } from './threadFacts'
import { share, useShared } from './stateSharing'
import { useTurnSteps } from './stepsOpen'
import { MessageContent, AttachmentPreviews } from './MessageContent'
import { SentSkillsContext, useSentSkills } from './sentSkills'
import { renderedPlainText, useTransientFlag, writeClipboard } from './richActions'
import { LinkMenu, type LinkMenuItem } from '../tools/webLinks'
import { ActivityGroupView, BrowserLinesContext, CompactionLine, foldOnEscape, LiveActivity, LiveBrowserLines, ThreadFolderContext, TurnChangedFiles, useLiveTurnId } from './ThreadActivity'
import { resolveThreadWorkingDirectory } from '../../../shared/threadWorkingDirectory'
import { Fold, FOLD_MS } from './Fold'
import { BrowserLinesStore } from './browserLine'
import { OwnServerTurnContext, TurnFailureReason, TurnFailureWordsContext, useOwnServerTurns } from './OwnServerTurn'
import { ActivityBodyContext, type ActivityBodyHost } from './activityBodies'
import { threadHostName } from './HostBadge'
import { isDrawableVisual, VisualCard } from './VisualCard'
import { MOST_LIFTED, questionsIn } from './liftedQuestions'
import { isWakeUpMessage, wakeUpMarkdown } from './babysitting'
import { SottoMark } from '../components/SottoMark'
import { isResumeNoteText } from '../../../shared/restartResume'
import { useRestartStopped } from './RestartStopped'
import { isRestartNoteText } from './restartWords'
import { useOwlFeature } from '../state/owlFeature'
import { useInterfaceLanguageState } from '../state/interfaceLanguage'
import { prefersReducedMotion } from '../state/reducedMotion'
import { WatcherOwl } from '../watcher/WatcherOwl'
import { OverseerOwnChangeFor, WatcherOwnChangeFor } from '../watcher/WatcherOwnChange'
import { isDynamicThread } from '../../../shared/dynamicThreads'
import { resolveModel } from '../../../shared/modelCatalog'
import { useRepliesKeptInView, WatcherAfterMessage } from '../watcher/WatcherReceipts'
import { HandoverFromContext, HandoverMessage } from '../watcher/WatcherHandover'
import { ContinuedFromNote, ContinuedInNotes } from './ContinueThread'
import { ContinueLinksContext, continuedInByTurn, useContinueEnabled, type ContinueLinks } from './continuations'
import { StartHandoverCard, ThreadStartContext, ThreadStartNote, threadStartView, useThreadStartView, useThreadStarts } from './ThreadStart'
import { ReplyQuoteButton } from './ReplyQuoteButton'
import { ForkCard, ForkContext, ForkPress, useForkOptions, type ForkOptions } from './ForkFromHere'
import { CouncilPress } from './CouncilPress'
import { CouncilAskContext, councilAskable, openCouncilDraft, quotedReply, useCouncilAsk } from '../features/council/councilDraft'
import { useCouncilEnabled } from '../features/council/useCouncils'
import { useOptionalApp } from '../state/AppContext'
import { isThreadClosed, threadOrnamentAllowed } from '../../../shared/threadActivity'
import type { AgentBackgroundWork } from '../../../shared/agentMonitoring'
import { ThreadGreeting } from './ThreadGreeting'
import type { DelegationView } from '../../../shared/delegation'
import { COORDINATION_NEWS_OPENING, parseIncomingPeerMessageBody, type CoordinationExchangeView } from '../../../shared/threadCoordination'
import { DelegatedWork, DelegatedWorkSummary, DelegationWorldProvider, delegationsByTurn, DetachedRunStopContext, StillWorking, useDetachedRunStop, stillWorkingAgents, UnfoldedWork, useDelegationWorld } from './DelegatedWork'
import { useDelegations, useDelegationsEnabled } from './delegations'
import { IncomingPeerFooter, IncomingPeerHeader, PeerCoordinationWork, PeerCoordinationWorldProvider, peerExchangesByTurn, usePeerCoordinationWorld } from './PeerCoordination'
import { useCoordinationEnabled, useThreadCoordination } from './coordination'
import { finishedDelegation } from './delegationWords'
import { MessageScrubber } from './MessageScrubber'
import { keepReadingPlace, MessageRows, MessageRowsContext, readingPlace, revealLift, scrolledSince, scrollsTranscript, type ReadingPlace } from './readingPlace'
import { readingWindow, type ReadingWindow } from './readingWindow'
import { readsBack, typesIntoComposer } from './slimComposer'
import { aboveWindow, joinedMarks, scrubberMarks, storedMarks, SCRUBBER_FEWEST, type ScrubberMark } from './messageScrubberMarks'
import { useSlidMarks, useStoredPrompts } from './useStoredPrompts'
import { shownWords, type LaterWords } from './interfaceWords'
import { shownCount } from '../state/interfaceNumbers'
import { compactionOf, isStep, isTurnRecord, newsWorkLabel, onlyAMoment, placeActivities, quietTurn, splitTurns, stepsLabel, turnChanges, workHeadline, workSummary, type ActivityGroup, type ActivityPlacement, type TranscriptTurn, type TurnChange } from './threadActivityView'

type Command = AgentConnection['command']
/** No message is left behind while no fork card is open. */
const NOTHING_AFTER: ReadonlySet<string> = new Set()
const EMPTY_AFTER: ReadonlyMap<string, readonly ActivityGroup[]> = new Map()
const EMPTY_GROUPS: readonly ActivityGroup[] = []
const EMPTY_DELEGATIONS: ReadonlyMap<string, readonly DelegationView[]> = new Map()
const EMPTY_PEER_EXCHANGES: ReadonlyMap<string, readonly CoordinationExchangeView[]> = new Map()
const EMPTY_IDS: readonly string[] = []

/** Activity groups scoped to a single turn so unaffected finished turns keep `React.memo` equality across live updates. */
interface TurnPlacement {
  readonly opening: readonly ActivityGroup[] | undefined
  readonly after: ReadonlyMap<string, readonly ActivityGroup[]>
  readonly groups: readonly ActivityGroup[]
}
const EMPTY_TURN_PLACEMENT: TurnPlacement = { opening: undefined, after: EMPTY_AFTER, groups: EMPTY_GROUPS }

function scopeTurnPlacement(
  turn: TranscriptTurn,
  placement: ActivityPlacement,
  previous: TurnPlacement | undefined,
): TurnPlacement {
  const opening = turn.unshown && turn.replies[0] !== undefined ? placement.unshown.get(turn.replies[0].id) : undefined
  let afterEntries: [string, readonly ActivityGroup[]][] | undefined
  if (turn.user !== undefined) {
    const groups = placement.after.get(turn.user.id)
    if (groups !== undefined) afterEntries = [[turn.user.id, groups]]
  }
  for (const reply of turn.replies) {
    const groups = placement.after.get(reply.id)
    if (groups !== undefined) {
      if (afterEntries === undefined) afterEntries = []
      afterEntries.push([reply.id, groups])
    }
  }
  if (opening === undefined && afterEntries === undefined) return EMPTY_TURN_PLACEMENT
  if (previous !== undefined && previous.opening === opening) {
    const count = afterEntries?.length ?? 0
    if (previous.after.size === count) {
      let same = true
      if (afterEntries !== undefined) {
        let index = 0
        for (const [prevId, prevGroups] of previous.after) {
          const [nextId, nextGroups] = afterEntries[index++]!
          if (prevId !== nextId || prevGroups !== nextGroups) { same = false; break }
        }
      }
      if (same) return previous
    }
  }
  const after = afterEntries === undefined ? EMPTY_AFTER : new Map(afterEntries)
  let groups: readonly ActivityGroup[]
  if (afterEntries === undefined) {
    groups = opening ?? EMPTY_GROUPS
  } else if (opening === undefined && afterEntries.length === 1) {
    groups = afterEntries[0]![1]
  } else {
    const combined: ActivityGroup[] = opening ? [...opening] : []
    for (const [, list] of afterEntries) for (const group of list) combined.push(group)
    groups = combined
  }
  return { opening, after, groups }
}

function scopeTurnPlacements(
  turns: readonly TranscriptTurn[],
  placement: ActivityPlacement,
  previousCache: ReadonlyMap<string, TurnPlacement> | undefined,
): { readonly turnPlacements: readonly TurnPlacement[]; readonly nextCache: Map<string, TurnPlacement> } {
  const nextCache = new Map<string, TurnPlacement>()
  const turnPlacements = turns.map(turn => {
    const value = scopeTurnPlacement(turn, placement, previousCache?.get(turn.key))
    nextCache.set(turn.key, value)
    return value
  })
  return { turnPlacements, nextCache }
}

/** Preserves unchanged `TranscriptTurn` references by message identity without deep-walking message text. */
function shareTurnsByIdentity(
  previous: readonly TranscriptTurn[] | undefined,
  next: readonly TranscriptTurn[],
): readonly TranscriptTurn[] {
  if (previous === undefined) return next
  const prevByKey = new Map<string, TranscriptTurn>()
  for (const turn of previous) prevByKey.set(turn.key, turn)
  let sameList = previous.length === next.length
  let borrowed = false
  const merged = next.map((turn, index) => {
    const prev = prevByKey.get(turn.key)
    if (
      prev !== undefined
      && prev.user === turn.user
      && prev.unshown === turn.unshown
      && prev.replies.length === turn.replies.length
      && prev.replies.every((reply, at) => reply === turn.replies[at])
    ) {
      if (previous[index] !== prev) sameList = false
      borrowed = true
      return prev
    }
    sameList = false
    return turn
  })
  return sameList ? previous : borrowed ? merged : next
}

function samePlacementMessage(left: AgentMessage, right: AgentMessage): boolean {
  return left === right || (
    left.id === right.id
    && left.role === right.role
    && left.turnMessageId === right.turnMessageId
    && left.createdAt === right.createdAt
    && isVisualMessage(left) === isVisualMessage(right)
  )
}

function samePlacementMessages(previous: readonly AgentMessage[], next: readonly AgentMessage[]): boolean {
  if (previous === next) return true
  if (previous.length !== next.length) return false
  for (let index = previous.length - 1; index >= 0; index -= 1) {
    if (!samePlacementMessage(previous[index]!, next[index]!)) return false
  }
  return true
}

function samePlacementActivity(left: AgentActivity, right: AgentActivity): boolean {
  return left === right || (
    left.id === right.id
    && left.turnId === right.turnId
    && left.afterMessageId === right.afterMessageId
    && left.parentId === right.parentId
    && left.kind === right.kind
    && left.status === right.status
    && left.sequence === right.sequence
    && left.startedAt === right.startedAt
    && left.completedAt === right.completedAt
    && left.agents === right.agents
  )
}

type PlacementBucket = 'after' | 'unshown' | 'before' | 'leading' | 'trailing'
interface ActivityLocation {
  readonly bucket: PlacementBucket
  readonly key: string | undefined
  readonly groupIndex: number
  readonly recordIndex: number | 'turn'
}

/** Indexes every placed activity record ID to its bucket/group slot so in-place payload patches touch only that group. */
function indexPlacementActivities(placement: ActivityPlacement): ReadonlyMap<string, readonly ActivityLocation[]> {
  const index = new Map<string, ActivityLocation[]>()
  const add = (id: string, location: ActivityLocation): void => {
    let list = index.get(id)
    if (list === undefined) { list = []; index.set(id, list) }
    list.push(location)
  }
  const indexList = (bucket: PlacementBucket, key: string | undefined, groups: readonly ActivityGroup[]): void => {
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
      const group = groups[groupIndex]!
      if (group.turn !== undefined) add(group.turn.id, { bucket, key, groupIndex, recordIndex: 'turn' })
      for (let recordIndex = 0; recordIndex < group.records.length; recordIndex += 1) {
        add(group.records[recordIndex]!.id, { bucket, key, groupIndex, recordIndex })
      }
    }
  }
  for (const [key, groups] of placement.after) indexList('after', key, groups)
  for (const [key, groups] of placement.unshown) indexList('unshown', key, groups)
  for (const [key, groups] of placement.before) indexList('before', key, groups)
  indexList('leading', undefined, placement.leading)
  indexList('trailing', undefined, placement.trailing)
  return index
}

function patchPlacementActivities(
  placement: ActivityPlacement,
  locationIndex: ReadonlyMap<string, readonly ActivityLocation[]>,
  replacements: ReadonlyMap<string, AgentActivity>,
): ActivityPlacement {
  let after: Map<string, ActivityGroup[]> | undefined
  let unshown: Map<string, ActivityGroup[]> | undefined
  let before: Map<string, ActivityGroup[]> | undefined
  let leading: ActivityGroup[] | undefined
  let trailing: ActivityGroup[] | undefined

  const mutableGroup = (loc: ActivityLocation): { readonly group: ActivityGroup; readonly write: (next: ActivityGroup) => void } | null => {
    if (loc.bucket === 'leading') {
      const list = leading ?? placement.leading
      const group = list[loc.groupIndex]
      if (group === undefined) return null
      return { group, write: next => { leading ??= [...placement.leading]; leading[loc.groupIndex] = next } }
    }
    if (loc.bucket === 'trailing') {
      const list = trailing ?? placement.trailing
      const group = list[loc.groupIndex]
      if (group === undefined) return null
      return { group, write: next => { trailing ??= [...placement.trailing]; trailing[loc.groupIndex] = next } }
    }
    const key = loc.key!
    if (loc.bucket === 'after') {
      const list = after?.get(key) ?? placement.after.get(key)
      const group = list?.[loc.groupIndex]
      if (group === undefined) return null
      return {
        group,
        write: next => {
          after ??= new Map([...placement.after].map(([k, v]) => [k, v as ActivityGroup[]]))
          const existing = after.get(key)!
          const copy = existing === placement.after.get(key) ? [...existing] : existing
          copy[loc.groupIndex] = next
          after.set(key, copy)
        },
      }
    }
    if (loc.bucket === 'unshown') {
      const list = unshown?.get(key) ?? placement.unshown.get(key)
      const group = list?.[loc.groupIndex]
      if (group === undefined) return null
      return {
        group,
        write: next => {
          unshown ??= new Map([...placement.unshown].map(([k, v]) => [k, v as ActivityGroup[]]))
          const existing = unshown.get(key)!
          const copy = existing === placement.unshown.get(key) ? [...existing] : existing
          copy[loc.groupIndex] = next
          unshown.set(key, copy)
        },
      }
    }
    const list = before?.get(key) ?? placement.before.get(key)
    const group = list?.[loc.groupIndex]
    if (group === undefined) return null
    return {
      group,
      write: next => {
        before ??= new Map([...placement.before].map(([k, v]) => [k, v as ActivityGroup[]]))
        const existing = before.get(key)!
        const copy = existing === placement.before.get(key) ? [...existing] : existing
        copy[loc.groupIndex] = next
        before.set(key, copy)
      },
    }
  }

  for (const [id, replacement] of replacements) {
    const locations = locationIndex.get(id)
    if (locations === undefined) continue
    for (const loc of locations) {
      const slot = mutableGroup(loc)
      if (slot === null) continue
      const { group, write } = slot
      if (loc.recordIndex === 'turn') {
        if (group.turn === replacement) continue
        write({ key: group.key, turnId: group.turnId, anchorMessageId: group.anchorMessageId, records: group.records, turn: replacement })
      } else {
        if (group.records[loc.recordIndex] === replacement) continue
        const nextRecords = [...group.records]
        nextRecords[loc.recordIndex] = replacement
        write({ key: group.key, turnId: group.turnId, anchorMessageId: group.anchorMessageId, records: nextRecords, ...(group.turn !== undefined ? { turn: group.turn } : {}) })
      }
    }
  }

  if (after === undefined && unshown === undefined && before === undefined && leading === undefined && trailing === undefined) {
    return placement
  }
  return {
    ...placement,
    after: after ?? placement.after,
    unshown: unshown ?? placement.unshown,
    before: before ?? placement.before,
    leading: leading ?? placement.leading,
    trailing: trailing ?? placement.trailing,
  }
}

/**
 * Reuses or patches the previous `ActivityPlacement` without calling `placeActivities` when only message text/attachments
 * or existing activity payload fields (such as streaming command output) changed and every placement input is unchanged.
 */
function useActivityPlacement(
  allMessages: readonly AgentMessage[],
  rendered: readonly AgentMessage[],
  activities: readonly AgentActivity[] | undefined,
  historyLoading: boolean,
  earlierAvailable: boolean,
): ActivityPlacement {
  const held = useRef<{
    allMessages: readonly AgentMessage[]
    rendered: readonly AgentMessage[]
    activities: readonly AgentActivity[] | undefined
    historyLoading: boolean
    earlierAvailable: boolean
    placement: ActivityPlacement
    locationIndex: ReadonlyMap<string, readonly ActivityLocation[]>
  } | undefined>(undefined)
  return useMemo(() => {
    const previous = held.current
    if (
      previous !== undefined
      && previous.historyLoading === historyLoading
      && previous.earlierAvailable === earlierAvailable
      && samePlacementMessages(previous.allMessages, allMessages)
      && samePlacementMessages(previous.rendered, rendered)
    ) {
      if (previous.activities === activities) {
        previous.allMessages = allMessages
        previous.rendered = rendered
        return previous.placement
      }
      if (previous.activities !== undefined && activities !== undefined && previous.activities.length === activities.length) {
        let sameStructure = true
        const replacements = new Map<string, AgentActivity>()
        for (let index = activities.length - 1; index >= 0; index -= 1) {
          const prevRecord = previous.activities[index]!
          const nextRecord = activities[index]!
          if (prevRecord === nextRecord) continue
          if (!samePlacementActivity(prevRecord, nextRecord)) { sameStructure = false; break }
          replacements.set(nextRecord.id, nextRecord)
        }
        if (sameStructure) {
          const placement = replacements.size === 0 ? previous.placement : patchPlacementActivities(previous.placement, previous.locationIndex, replacements)
          held.current = { allMessages, rendered, activities, historyLoading, earlierAvailable, placement, locationIndex: previous.locationIndex }
          return placement
        }
      }
    }
    const computed = placeActivities(allMessages, rendered, activities, historyLoading, earlierAvailable)
    const placement = previous === undefined ? computed : share(previous.placement, computed)
    const locationIndex = indexPlacementActivities(placement)
    held.current = { allMessages, rendered, activities, historyLoading, earlierAvailable, placement, locationIndex }
    return placement
  }, [allMessages, rendered, activities, historyLoading, earlierAvailable])
}

function sameMapKeys(left: ReadonlyMap<string, unknown>, right: ReadonlyMap<string, unknown>): boolean {
  if (left === right) return true
  if (left.size !== right.size) return false
  for (const key of left.keys()) if (!right.has(key)) return false
  return true
}

export const TRANSCRIPT_PAGE = 80
/** Within this many pixels of the end, the reader is following the conversation. */
const FOLLOW_SLACK_PX = 48
/**
 * How long a live assistant reply stays quiet before Sotto treats it as finished writing while the turn remains open
 * (#2840): short when a running step or background work is known to hold the turn (matching Antigravity's reactive
 * settle window), and a longer quiet backstop when an open prompt keeps `thread.status === 'running'` after a reply.
 */
export const HELD_WORK_REPLY_SETTLE_MS = 2_000
export const QUIET_REPLY_SETTLE_MS = 15_000

/**
 * Live replies that stopped receiving tokens while their turn stayed open (#2840), remembered across thread switches
 * (`ThreadTranscript` is keyed by `thread.id`) so an already-revealed reply never re-hides on remount. Stores the text
 * length and short tail at settle so later growth on the same message ID marks it writing again without hiding text.
 */
interface SettledReplyStamp { readonly length: number; readonly tail: string }
const SETTLED_REPLIES_MAX = 256
const settledReplies = new Map<string, SettledReplyStamp>()
const replyStamp = (text: string): SettledReplyStamp => ({ length: text.length, tail: text.slice(-32) })
const matchesReplyStamp = (stamp: SettledReplyStamp, text: string): boolean => stamp.length === text.length && text.endsWith(stamp.tail)
function rememberSettledReply(key: string, text: string): void {
  if (settledReplies.has(key)) settledReplies.delete(key)
  settledReplies.set(key, replyStamp(text))
  while (settledReplies.size > SETTLED_REPLIES_MAX) {
    const oldest = settledReplies.keys().next().value
    if (oldest === undefined) break
    settledReplies.delete(oldest)
  }
}
/** Clears remembered settled live replies; for tests that reuse fixture thread and message IDs across cases. */
export function clearSettledReplies(): void { settledReplies.clear() }

const STATUS_LABELS: Record<SubmissionStatus, MessageDescriptor> = {
  queued: msg({ message: 'Queued', comment: 'A sent message\'s delivery status.' }),
  submitting: msg({ message: 'Sending', comment: 'A sent message\'s delivery status.' }),
  accepted: msg({ message: 'Sent', comment: 'A sent message\'s delivery status.' }),
  failed: msg({ message: 'Not sent', comment: 'A sent message\'s delivery status.' }),
  uncertain: msg({ message: 'Unconfirmed', comment: 'A sent message\'s delivery status: Sotto does not know whether the provider took it.' }),
}

export interface ActivityContext {
  readonly liveTurn: string | null
  /** The thread drawn, so a press on one of its groups is kept for it. */
  readonly threadId?: string | undefined
  readonly running: boolean
  readonly connected: boolean
  readonly provider: string
  readonly onDisclosure: (element: HTMLElement) => void
  /** Brings an earlier message into view and focus for Show where it asked; the reader stops following the end. */
  readonly onSeek?: ((message: HTMLElement) => void) | undefined
}

function ActivityGroups({ groups, context, outcome, bare, opened }: {
  readonly groups: readonly ActivityGroup[] | undefined; readonly context: ActivityContext; readonly outcome?: AgentActivity['status'] | undefined
  readonly bare?: boolean | undefined
  /** Drawn inside a Watcher reply's header the user opened, so each group starts open. */
  readonly opened?: boolean | undefined
}): ReactNode {
  return groups?.map(group => {
    const compaction = compactionOf(group)
    // The running turn's steps fold under its working line at the end of the transcript; only its boundaries stay here,
    // and on Owl its calls to Sotto's browser, each run one line where it happened.
    return compaction
      ? <CompactionLine key={group.key} record={compaction} />
      : group.turnId === context.liveTurn ? <LiveBrowserLines key={group.key} group={group} connected={context.connected} onDisclosure={context.onDisclosure} />
      : <ActivityGroupView key={group.key} group={group} live={false} threadRunning={context.running}
        connected={context.connected} provider={context.provider} onDisclosure={context.onDisclosure} outcome={outcome} bare={bare} opened={opened} threadId={context.threadId} />
  }) ?? null
}

/** A folded reply that asked something, and the questions it asked. */
interface LiftedReply { readonly message: AgentMessage; readonly questions: readonly string[] }

/** How long a reply reached by Show where it asked stays marked. */
const SOUGHT_MS = 1_600

/** Each marked reply's own clearing, so a second press while it is marked keeps the mark for the full time again. */
const soughtTimers = new WeakMap<HTMLElement, number>()
const seekWithoutTranscript = (message: HTMLElement): void => {
  message.scrollIntoView?.({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  message.focus({ preventScroll: true })
}
/** Marks a message the reader was taken to, for a moment, so the eye finds where it landed. */
function markSought(message: HTMLElement): void {
  message.dataset.sought = ''
  window.clearTimeout(soughtTimers.get(message))
  soughtTimers.set(message, window.setTimeout(() => { delete message.dataset.sought; soughtTimers.delete(message) }, SOUGHT_MS))
}
/** The room left above a message the scrubber lands on, so its header is not against the transcript's top. */
const LANDING_GAP_PX = 16
/** Frames spent putting a landed message back at the top while the messages around it are laid out for real. */
const LANDING_FRAMES = 3

/** A lifted question's words, with the code it quoted between backticks drawn as code. */
function QuestionWords({ text }: { readonly text: string }): ReactNode {
  return text.split(/`([^`]+)`/u).map((part, index) => index % 2 ? <code key={index}>{part}</code> : part)
}

/**
 * A finished turn's work, folded to one line above its final reply: the replies written on the way and every
 * activity group, in the order they happened. The turn's own error stays in view, and so does every question a
 * folded reply asked, quoted under the line with a way back to the reply that asked it (#1019).
 */
function TurnWork({ headline, steps, did, delegated, moment, quiet, open, setOpen, turn, failed, changes, sayOnce, onDisclosure, onSeek, lifted, who, records, children }: {
  readonly headline: string; readonly turn?: AgentActivity | undefined; readonly changes: readonly TurnChange[]
  /** The turn's records: closed, its line shows the newest pictures they made (ADR-0170, pictures in steps). */
  readonly records: readonly AgentActivity[]
  /** The turn only thought, for a moment, and wrote nothing on the way: its closed line steps back further. */
  readonly moment: boolean
  /** The turn was quick, with one step or none: its closed line shows only under the pointer or the keyboard (ADR-0134). */
  readonly quiet: boolean
  /** How many steps the fold holds, after the headline ("Worked for 2m 04s · 12 steps"). */
  readonly steps: number
  /** What those steps did, after their count ("· Ran 5 commands, used Read"). */
  readonly did: string
  /** The turn's delegated work in a few words, after the headline, so a closed fold still says what it holds. */
  readonly delegated?: ReactNode
  /**
   * Whether the fold is open, held by the turn, which keeps what still works under its reply only while the fold is closed.
   * `setOpen` holds this fold only; a press also sets how every fold that shows later starts.
   */
  readonly open: boolean; readonly setOpen: (open: boolean) => void
  /** The turn failed: its line is where a press that opens the thread at its failed turn lands. */
  readonly failed: boolean
  /** Once the fold is open its own row names a single changed file, so the press beside this line leaves it to the row. */
  readonly sayOnce: boolean
  readonly onDisclosure: (element: HTMLElement) => void; readonly onSeek?: ((message: HTMLElement) => void) | undefined
  readonly lifted: readonly LiftedReply[]; readonly who: string; readonly children: ReactNode
}): ReactNode {
  const { t } = useLingui()
  const body = useRef<HTMLDivElement>(null)
  const bodyId = useId()
  const liftedId = useId()
  const pictures = useStepPictures(records, !open)
  // The fold opens before the reply is looked for, because a closed fold does not draw its replies.
  const seek = (messageId: string): void => {
    flushSync(() => setOpen(true))
    // The fold goes straight to its height, so the reply is found where it will stay.
    body.current?.parentElement?.getAnimations?.().forEach(animation => animation.finish())
    const message = [...body.current?.querySelectorAll<HTMLElement>('.thread-message[data-message-id]') ?? []].find(element => element.dataset.messageId === messageId)
    if (!message) return
    message.tabIndex = -1
    markSought(message)
    ;(onSeek ?? seekWithoutTranscript)(message)
  }
  return <>
    <section className="thread-work" data-expanded={open || undefined} data-moment={moment || undefined} data-quiet={quiet || undefined} data-turn-outcome={failed ? 'failed' : undefined} aria-labelledby={`${bodyId}-headline`}
      onKeyDown={foldOnEscape(open, summary => { onDisclosure(summary); setOpen(false) })}>
      <button type="button" className="thread-work__summary tt-focusable" aria-expanded={open} aria-controls={open ? bodyId : undefined}
        onClick={event => { onDisclosure(event.currentTarget); setOpen(!open) }}>
        <span id={`${bodyId}-headline`} className="thread-work__headline">{headline}{steps ? ` · ${stepsLabel(steps)}` : null}{did ? ` · ${did}` : null}{delegated}</span>
        <ChevronRight className="thread-activity__chevron" size={14} aria-hidden="true" />
      </button>
      {sayOnce && open && changes.length === 1 ? null : <TurnChangedFiles changes={changes} onDisclosure={onDisclosure} />}
      {pictures.strip}
      {pictures.player}
      <TurnFailureReason turn={turn} />
      <Fold open={open}><div id={bodyId} ref={body} className="thread-work__body">{children}</div></Fold>
    </section>
    {lifted.map(({ message, questions }) => {
      const time = clockLabel(Date.parse(message.createdAt))
      const more = questions.length - MOST_LIFTED
      return <section key={message.id} className="thread-lifted" aria-labelledby={`${liftedId}-${message.id}`}>
        <p className="thread-lifted__who" id={`${liftedId}-${message.id}`}><Trans comment="{who} is the provider or Watcher; the time follows.">{who} asked while working · <time dateTime={message.createdAt}>{time}</time></Trans></p>
        <blockquote className="thread-lifted__questions">{questions.slice(0, MOST_LIFTED).map(question => <p key={question}><QuestionWords text={question} /></p>)}</blockquote>
        {more > 0 ? <p className="thread-lifted__more tt-paragraph">{plural(more, { one: 'One more question in that reply.', other: '# more questions in that reply.' })}</p> : null}
        <button type="button" className="thread-lifted__where tt-focusable" aria-label={t`Show where it asked, at ${time}`} onClick={() => seek(message.id)}>{t`Show where it asked`}</button>
      </section>
    })}
  </>
}

/** Replies are shared across updates, so a reply's questions are found once. */
const liftedQuestions = new WeakMap<AgentMessage, readonly string[]>()
function asked(message: AgentMessage): readonly string[] {
  let questions = liftedQuestions.get(message)
  if (!questions) liftedQuestions.set(message, questions = questionsIn(message.text))
  return questions
}

/**
 * A group without its lifecycle record, kept for as long as the group is the same object, so the memoised group view under a
 * folded turn is not drawn again each time the turn is.
 */
const withoutTurn = new WeakMap<ActivityGroup, ActivityGroup>()
const foldedGroup = (group: ActivityGroup): ActivityGroup => {
  if (!group.turn) return group
  let shown = withoutTurn.get(group)
  if (shown === undefined) withoutTurn.set(group, shown = { key: group.key, turnId: group.turnId, anchorMessageId: group.anchorMessageId, records: group.records })
  return shown
}
/** Inside a folded turn the turn line already says how it ended, so its groups carry only their counts, and the boundaries it crossed are drawn outside the fold. */
const folded = (groups: readonly ActivityGroup[] | undefined): ActivityGroup[] =>
  (groups ?? []).filter(group => group.records.length > 0 && !compactionOf(group)).map(foldedGroup)

/**
 * Rendered history, turn by turn. A finished turn shows the user's message and its final reply, with everything in
 * between folded under one "Worked for" line above the reply, and the questions the folded replies asked quoted under
 * that line. The running turn shows its messages and activity as
 * they arrive. Memoized on the message array and placement so composer keystrokes and status ticks do not repaint it.
 *
 * An assistant message with no text yet (a provider call that so far holds only tool use) draws no header.
 * With `streamText` off, the reply being written is held back, and not drawn, until something follows it: activity after
 * it, a later message, or the end of the turn. Meanwhile the working line says a reply is being written. Activity itself
 * always appears as it runs.
 */
const drawn = (message: AgentMessage): boolean => message.role === 'user' || message.text.length > 0 || Boolean(message.attachments?.length)

/**
 * The per-message copy control (#128): one quiet mark pinned to the message's bottom-left corner,
 * revealed while the message is hovered or holds focus. A press copies the message's source
 * Markdown; right-click, Shift+F10 or the ContextMenu key offers plain text instead.
 */
function MessageCopy({ message, article }: { readonly message: AgentMessage; readonly article: React.RefObject<HTMLElement | null> }): ReactNode {
  // The flag holds what happened, and the words for it are read when shown, in the interface language.
  const [outcome, showOutcome] = useTransientFlag()
  const [menuAt, setMenuAt] = useState<{ readonly x: number; readonly y: number } | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const { t } = useLingui()
  const reply = message.role === 'assistant'
  const name = reply ? t`Copy reply as Markdown` : t`Copy message as Markdown`
  const copied = outcome !== null && outcome !== 'failed'
  const feedback = outcome === null ? null : outcome === 'failed' ? t`Copy failed` : outcome === 'plain' ? t`Copied as plain text`
    : reply ? t`Copied reply as Markdown` : t`Copied message as Markdown`
  const copy = (format: 'markdown' | 'plain'): void => {
    const rendered = article.current?.querySelector('.rich-message')
    const text = format === 'markdown' || !rendered ? message.text : renderedPlainText(rendered)
    void writeClipboard(text).then(
      () => showOutcome(format),
      () => showOutcome('failed'))
  }
  const openMenu = (point: { readonly x: number; readonly y: number } | null): void => {
    const rect = button.current?.getBoundingClientRect()
    setMenuAt(point ?? { x: rect?.left ?? 0, y: (rect?.bottom ?? 0) + 4 })
  }
  const menuItems: LinkMenuItem[] = [
    { id: 'markdown', label: t`Copy as Markdown`, run: () => copy('markdown') },
    { id: 'plain', label: t`Copy as plain text`, run: () => copy('plain') },
  ]
  return <>
    <button type="button" ref={button} className="thread-message__copy tt-focusable" aria-label={name} title={name}
      aria-haspopup="menu" aria-expanded={menuAt ? true : undefined} data-copied={copied || undefined}
      onClick={() => copy('markdown')}
      onContextMenu={event => {
        event.preventDefault()
        // A keyboard-invoked context menu reports no pointer position, so it opens beside the control.
        openMenu(event.clientX === 0 && event.clientY === 0 ? null : { x: event.clientX, y: event.clientY })
      }}
      onKeyDown={event => {
        if (!(event.key === 'F10' && event.shiftKey) && event.key !== 'ContextMenu') return
        event.preventDefault()
        openMenu(null)
      }}>
      {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
      {feedback ? <span className="thread-message__copy-label">{copied ? t`Copied` : feedback}</span> : null}
    </button>
    <span className="tt-visually-hidden" role="status" aria-live="polite">{feedback}</span>
    {menuAt ? <LinkMenu at={menuAt} label={t`Copy options`} items={menuItems} returnFocus={button.current} onClose={() => setMenuAt(null)} /> : null}
  </>
}

/**
 * Who sent a wake-up: Sotto, with its mark, and what it is. A wake-up that opens with the resume note is a resume
 * (ADR-0076), and with restarting stopped threads on (ADR-0144; Owl only), it and the note sent when a limit resets are
 * both restarts; the text is read only once the host's own record has made the message Sotto's.
 */
function WakeUpWho({ text }: { readonly text: string }): ReactNode {
  const { t } = useLingui()
  const restarted = useRestartStopped() && isRestartNoteText(text)
  const resumed = useOwlFeature('resume-after-restart') && isResumeNoteText(text)
  return <><span className="thread-message__who"><SottoMark className="thread-message__mark" />Sotto</span><span className="thread-message__tag">{isCouncilPromptText(text)
    ? t({ message: 'Council', comment: 'The tag on a prompt a Council of models sent to one of its threads (ADR-0177).' })
    : restarted
    ? t({ message: 'Restarted', comment: 'The tag on a message Sotto sent to restart a thread a usage limit or Sotto closing had stopped.' })
    : resumed
    ? t({ message: 'Resumed', comment: 'The tag on a message Sotto sent to resume a thread after a restart.' })
    : t({ message: 'Wake-up', comment: 'The tag on a message Sotto sent to wake a thread.' })}</span></>
}

/**
 * One message in the transcript. Memoised on the message itself: the state the window receives shares the
 * structure of the one before it, so a message the update did not touch is the same object and is not redrawn
 * while the agent streams into the message below it. `threadId` is how a submitted attachment finds its preview.
 */
/** The model overseeing the thread drawn, where it is a Dynamic thread (ADR-0191): its replies carry a mark if it changed files itself. */
const OverseenContext = createContext<string | undefined>(undefined)
const MessageArticle = memo(function MessageArticle({ message, provider, writing, threadId, speaker, delegatedBy, peerExchange, forkable, work, workGroups, activity, close = false }: {
  readonly message: AgentMessage; readonly provider: string; readonly writing: boolean
  /**
   * In Watcher's conversation, a reply written within five minutes of the Watcher reply before it. Where nothing stands
   * between the two, they share the first one's header (watcher.css), and this one's name and time wait beside Copy.
   */
  readonly close?: boolean | undefined
  readonly threadId: string | undefined
  /** Watcher's conversation names its replies Watcher, with the owl, whatever provider it runs on. */
  readonly speaker?: 'watcher' | undefined
  /** A brief the delegating thread sent: that thread's name, shown in the user's place (ADR-0081). */
  readonly delegatedBy?: string | undefined
  /** An incoming peer parent-thread coordination message verified by main's record (ADR-0216). */
  readonly peerExchange?: CoordinationExchangeView | undefined
  /** A finished turn's newest written reply, which offers Fork from here where the transcript does (#1028, E5b). */
  readonly forkable?: boolean | undefined
  /**
   * The work of the turn this reply opens, folded into its header: Watcher's reply to news. Its groups come shared from
   * the placement, and the rest is plain values, so the memo still holds while other turns change.
   */
  readonly work?: string | undefined
  readonly workGroups?: readonly ActivityGroup[] | undefined
  readonly activity?: ActivityContext | undefined
}): ReactNode {
  const { t } = useLingui()
  const overseen = useContext(OverseenContext)
  const article = useRef<HTMLElement>(null)
  // The transcript finds this message's row by its ID, without searching the page (#1452).
  const rows = useContext(MessageRowsContext)
  const placeRow = useCallback((element: HTMLElement | null): (() => void) | undefined => {
    article.current = element
    return element !== null && rows !== null ? rows.add(message.id, element) : undefined
  }, [rows, message.id])
  const workButton = useRef<HTMLButtonElement>(null)
  const lifecycle = workGroups?.find(group => group.turn)?.turn
  // A news turn's work folds into this reply's header once it ends, so the header starts as its working line was left, or
  // folded, and a press here is kept for the turn, as a Worked for line's is.
  const [workOpen, setWorkOpen] = useTurnSteps(threadId, lifecycle?.turnId ?? message.id)
  const workId = useId()
  const foldWork = (event: React.KeyboardEvent): void => {
    if (!workOpen || event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || !workButton.current) return
    event.preventDefault()
    workButton.current.focus()
    activity?.onDisclosure(workButton.current)
    setWorkOpen(false)
  }
  const workMark = speaker === 'watcher' && (lifecycle?.status ?? 'completed') === 'completed'
  // An incoming message from another parent thread, verified by main's coordination record (ADR-0216).
  // Verified peer messages are also marked wakeUp by recordSottoMessage (#2835), so the verified exchange wins (L1).
  const peer = peerExchange !== undefined && message.role === 'user'
  // A wake-up babysitting sent is Sotto's, told by the host's mark and never by its text, and shows every word the
  // provider received, as it received it (ADR-0061 decision 8).
  const wakeUp = isWakeUpMessage(message) && !peer
  const markdown = useMemo(() => wakeUp ? wakeUpMarkdown(message.text) : peer ? (parseIncomingPeerMessageBody(message.text, peerExchange.id) ?? message.text) : message.text, [wakeUp, peer, peerExchange?.id, message.text])
  // A brief the delegating thread sent here is that thread's, never the user's (ADR-0081).
  const brief = delegatedBy !== undefined && message.role === 'user' && !wakeUp && !peer
  // The handover Watcher's first message carried goes ahead of the user's words, as Sotto's (ADR-0073), and so does the one
  // a thread that began from another started with (#1028).
  const started = useThreadStartView()
  // Fork from here (#1028, E5b): offered on a finished turn's reply; what follows the open one is not carried.
  const fork = useForkOptions()
  const forkHere = forkable === true && fork !== null && !writing
  const askCouncil = useCouncilAsk()
  const councilHere = forkable === true && askCouncil !== null && !writing
  const forkedAt = started !== null && started !== 'off' && started.start.from === 'turn' && started.start.route === 'fork' && started.start.messageId === message.id
  return <>{message.handover && message.role === 'user' ? started === 'off' ? null : started ? <StartHandoverCard view={started} handover={message.handover} createdAt={message.createdAt} />
    : <HandoverMessage handover={message.handover} createdAt={message.createdAt} /> : null}
  <article className="thread-message" data-part={modPart('message')} data-author={message.role === 'user' ? 'user' : 'agent'} data-role={message.role} data-from={wakeUp ? 'sotto' : peer ? 'peer' : brief ? 'delegation' : undefined} data-message-id={message.id} ref={placeRow}
    data-not-carried={fork?.after.has(message.id) || undefined} data-close={close || undefined} data-turn-outcome={work && lifecycle?.status === 'failed' ? 'failed' : undefined} onKeyDown={work ? foldWork : undefined}>
    {peer ? <IncomingPeerHeader exchange={peerExchange} createdAt={message.createdAt} />
      : <header>{wakeUp ? <WakeUpWho text={message.text} />
      : brief ? <><span className="thread-message__who"><GitFork size={13} aria-hidden="true" />{delegatedBy}</span><span>{t({ message: 'delegated', comment: 'Follows the name of the thread that sent this brief: that thread delegated it.' })}</span></>
      : <span className="thread-message__who">{message.role === 'user' ? t({ message: 'You', comment: 'Who wrote a message: the user.' }) : message.role === 'assistant' ? speaker === 'watcher' ? <><WatcherOwl size={13} />Watcher</> : provider : t({ message: 'System', comment: 'Who wrote a message: the system.' })}</span>}
      <time dateTime={message.createdAt}>{clockLabel(Date.parse(message.createdAt))}</time>
      {/* A news turn that finished as it should is one quiet mark after the time, so who wrote it and when lead; its words
          are its name and its tooltip. One that failed, stopped or still runs says so in words, as a quiet turn's line does. */}
      {work ? <button type="button" ref={workButton} className="thread-message__work tt-focusable" aria-expanded={workOpen} aria-controls={workOpen ? workId : undefined}
        data-mark={workMark || undefined} title={workMark ? work : undefined}
        onClick={event => { activity?.onDisclosure(event.currentTarget); setWorkOpen(!workOpen) }}>
        <span className={workMark ? 'tt-visually-hidden' : undefined}>{work}</span><ChevronRight className="thread-activity__chevron" size={13} aria-hidden="true" />
      </button> : null}</header>}
    {work ? <TurnFailureReason turn={lifecycle} /> : null}
    {work && activity ? <Fold open={workOpen}><div id={workId} className="thread-message__work-body">
      <ActivityGroups groups={folded(workGroups)} context={activity} outcome={lifecycle?.status} opened /></div></Fold> : null}
    <MessageContent text={markdown} streaming={writing} commands={message.role === 'assistant'} skills={message.role === 'user' && !wakeUp && !peer} />
    <AttachmentPreviews attachments={message.attachments ?? []} origin={threadId === undefined ? undefined : { threadId, messageId: message.id }} />
    {peer ? <IncomingPeerFooter /> : null}
    {speaker === 'watcher' && message.role === 'assistant' && !writing ? <WatcherOwnChangeFor message={message} /> : null}
    {overseen !== undefined && message.role === 'assistant' && !writing ? <OverseerOwnChangeFor message={message} overseer={overseen} /> : null}
    {!writing && message.text.length > 0 && (message.role === 'user' || message.role === 'assistant') ? <MessageCopy message={message} article={article} /> : null}
    {forkHere || councilHere ? <div className="thread-message__actions">
      {councilHere ? <CouncilPress text={message.text} ask={askCouncil!} /> : null}
      {forkHere ? <ForkPress messageId={message.id} at={message.createdAt} /> : null}
    </div> : null}
  </article>
  {speaker === 'watcher' ? <WatcherAfterMessage message={message} /> : null}
  {forkHere ? <ForkCard messageId={message.id} at={message.createdAt} /> : null}
  {forkedAt ? <ThreadStartNote view={started} /> : null}</>
})

/**
 * One turn: the user's message, the work it caused and its reply. Memoised, so a chunk arriving in the turn
 * being written leaves every earlier turn in the transcript untouched. `last` is what the running turn needs
 * to know about its place; everything else it reads is shared across updates.
 */
const TurnView = memo(function TurnView({ turn, provider, running, last, writing, revealedId, writingBelow = null, placement, context, streamText, threadId, speaker, delegations, peerExchanges, receivedPeer, hideCoordinationWakeUps = false, backgroundWork, briefs, continuedIn, close }: {
  readonly turn: TranscriptTurn; readonly provider: string; readonly last: boolean
  /** Watcher's replies written within five minutes of the Watcher reply before them (`closeReplies`). */
  readonly close?: ReadonlySet<string> | undefined
  /** The thread is working on the newest turn drawn, so that turn, when `last`, keeps the live layout. */
  readonly running: boolean
  readonly writing: string | undefined
  /** A live reply already revealed after settling that is receiving more text now: stays drawn with its caret (#2840). */
  readonly revealedId?: string | undefined
  /** Where the reply being written stands instead, under the working line (`MessageList`'s `writingBelow`). */
  readonly writingBelow?: HTMLElement | null | undefined
  readonly speaker?: 'watcher' | undefined
  readonly placement: TurnPlacement; readonly context: ActivityContext; readonly streamText: boolean
  readonly threadId: string | undefined
  /** The delegations this turn's message rooted (ADR-0081), as rows in its Worked for fold, or under its reply when nothing folds. */
  readonly delegations?: readonly DelegationView[] | undefined
  /** Outgoing parent-to-parent coordination exchanges sent during this turn (ADR-0216, Slice 2). */
  readonly peerExchanges?: readonly CoordinationExchangeView[] | undefined
  /** Incoming peer coordination exchange for this turn's user message, if any (ADR-0216, Slice 2). */
  readonly receivedPeer?: CoordinationExchangeView | undefined
  /** Hides raw coordination-news wake-up bubbles while preserving their turn boundary, activities, and hop-2+ anchors (L2, L3). */
  readonly hideCoordinationWakeUps?: boolean | undefined
  /** The provider's agents still running after this turn's reply: given only to the newest turn, once it has finished. */
  readonly backgroundWork?: readonly AgentBackgroundWork[] | undefined
  readonly briefs?: DelegatedBriefs | undefined
  /** The threads that continue this one, made while this turn was the newest (ADR-0089), as notes under it. */
  readonly continuedIn?: readonly ThreadContinuedIn[] | undefined
}): ReactNode {
  // Its work lines are worded by helpers, so it draws again when the interface language changes.
  useInterfaceLanguageState()
  // The turn holds its fold's state: what still works after the reply stands under it only while the fold is closed. Until
  // pressed, the fold starts folded, and a press on another never moves it.
  // A fork carries finished turns, so only a finished turn's newest written reply offers one (#1028, E5b).
  // Watcher's room shows no reply its provider made of an API error while Restart stopped threads is on (#2234).
  const failureWords = useContext(TurnFailureWordsContext)
  const forkableId = running && last ? undefined : turn.replies.findLast(message => message.role === 'assistant' && !isVisualMessage(message) && !isWakeUpMessage(message) && drawn(message))?.id
  // A visual an agent drew is its card; one this window cannot draw is its text, which says what it showed (ADR-0056).
  // With replies shown when finished, the reply being written is not drawn at all: the working line already says
  // "Writing a reply", so nothing says it twice (Zach's pick A, November 9, 2026).
  const article = (message: AgentMessage, work?: { readonly label: string; readonly groups: readonly ActivityGroup[] }): ReactNode => isDrawableVisual(message)
    ? <VisualCard visual={message.visual} threadId={threadId} />
    : hideCoordinationWakeUps && isWakeUpMessage(message) && message.text.startsWith(COORDINATION_NEWS_OPENING)
      ? null
      : drawn(message) && (streamText || message.id !== writing || message.id === revealedId) && (failureWords || message.providerError !== true) && <MessageArticle message={message} provider={provider} writing={message.id === writing} threadId={threadId} speaker={speaker}
      delegatedBy={briefs?.ids.has(message.id) ? briefs.from : undefined} peerExchange={receivedPeer?.messageId === message.id ? receivedPeer : undefined} forkable={message.id === forkableId} close={close?.has(message.id)}
      {...work ? { work: work.label, workGroups: work.groups, activity: context } : {}} />
  const plain = (message: AgentMessage): ReactNode => <React.Fragment key={message.id}>
    {message.id === writing && writingBelow ? createPortal(article(message), writingBelow, message.id) : article(message)}
    <ActivityGroups groups={placement.after.get(message.id)} context={context} />
  </React.Fragment>
  const everything = turn.user ? [turn.user, ...turn.replies] : [...turn.replies]
  // A visual is Sotto's drawing, not a reply, so it is never the final reply and never folds: it stays in view where it
  // was drawn, before or after the final reply (ADR-0056). One pass sorts the replies into the two.
  const written: AgentMessage[] = []
  const visuals: { readonly message: AgentMessage; readonly at: number }[] = []
  for (const [at, message] of turn.replies.entries()) {
    if (isVisualMessage(message)) visuals.push({ message, at })
    else written.push(message)
  }
  // An unshown turn's work, which happened before the reply that opens the turn. In Watcher's pane a news turn's work
  // shows only folded into its reply, so a finished one with no written reply to carry it shows none (variant b).
  const shownOpening = placement.opening
  const opening = speaker === 'watcher' && !(running && last) ? withoutFinishedNews(shownOpening, context.liveTurn) : shownOpening
  // The running turn keeps its live layout, and a page that starts mid-turn has no start to fold from;
  // a finished turn folds under its last written reply.
  const final = !turn.user && !turn.unshown || running && last ? undefined : written.findLast(message => message.role === 'assistant' && drawn(message))
  // In Watcher's own pane, a reply that carries receipt cards stays in view where it was written, as a visual does: its
  // cards say what Watcher did in that turn, and a closed fold would hide them.
  const kept = useRepliesKeptInView()
  if (final !== undefined && kept !== null) for (const [at, message] of turn.replies.entries()) {
    if (message !== final && kept.has(message.id) && !isVisualMessage(message)) visuals.push({ message, at })
  }
  visuals.sort((a, b) => a.at - b.at)
  // Already scoped and shared by identity per turn in `MessageList`.
  const groups = placement.groups
  // A viewer opened from any line of the turn steps through the turn's pictures, as its tiles did (ADR-0170, pictures in steps).
  const turnRecords = useMemo(() => groups.flatMap(group => group.records), [groups])
  const pictureScope = usePictureScope(turnRecords)
  const lifecycle = groups.find(group => group.turn)?.turn
  // A turn whose working line the user opened or folded stays that way once it ends, and a press on the finished turn's own
  // line is kept for the turn, so the thread shown again draws the fold as the user left it.
  const [workOpen, setWorkOpen] = useTurnSteps(threadId, lifecycle?.turnId ?? turn.key)
  const picturesShown = useOwlFeature('inline-media')
  // A compaction is where the conversation lost its history, so it stays in view instead of folding with the work.
  const boundaries = groups.filter(group => compactionOf(group))
  const continued = continuedIn?.length ? <ContinuedInNotes links={continuedIn} /> : null
  // Watcher's reply to news (Zach's pick on October 19, 2026, variant b of docs/prototypes/watcher-news-turns-prototype.html):
  // Watcher's conversation leaves out only Sotto's news wake-ups (watcherWakeUpsAsShown), so its unshown turns are news
  // turns. Each has no line of its own: its work folds into the header of the first reply it wrote, and every reply stays.
  if (speaker === 'watcher' && turn.unshown && final) {
    const records = groups.flatMap(group => group.records)
    const head = written.find(message => message.role === 'assistant' && drawn(message))
    const replyWork = head && records.some(record => record.kind !== 'compaction') ? {
      label: newsWorkLabel(lifecycle, context.running, lifecycle?.startedAt ?? records.map(record => record.startedAt).filter(Boolean).sort()[0],
        [...turn.replies.map(message => message.createdAt), ...records.map(record => record.completedAt ?? record.startedAt)]),
      groups,
    } : undefined
    return <>
      <ActivityGroups groups={replyWork ? boundaries : groups} context={context} />
      {turn.replies.map(message => <React.Fragment key={message.id}>{article(message, message === head ? replyWork : undefined)}</React.Fragment>)}
      <ThreadMediaTiles groups={groups} threadId={threadId} who={speaker === 'watcher' ? 'Watcher' : provider} />
      {delegations?.length ? <DelegatedWork views={delegations} /> : null}
      {continued}
    </>
  }
  const work = final ? written.filter(message => message !== final && drawn(message) && !visuals.some(visual => visual.message === message)) : []
  // A turn whose only record is how it ended has nothing to fold; its group states the outcome itself.
  const unfoldedWork = final || running && last ? backgroundWork : undefined
  if (!final || (!work.length && !groups.some(group => group.records.length && !compactionOf(group)))) return <>
    <ActivityGroups groups={opening} context={context} />{everything.map(plain)}<ThreadMediaTiles groups={groups} threadId={threadId} who={speaker === 'watcher' ? 'Watcher' : provider} />{delegations?.length || unfoldedWork?.length ? <UnfoldedWork views={delegations} work={unfoldedWork} /> : null}{peerExchanges?.length ? <PeerCoordinationWork views={peerExchanges} /> : null}{continued}</>
  const finalAt = turn.replies.indexOf(final)
  const unfolded = new Set(visuals.map(visual => visual.message))
  const shown = (from: number, to: number): ReactNode => visuals.filter(visual => visual.at > from && visual.at < to)
    .map(({ message }) => <React.Fragment key={message.id}>{article(message)}</React.Fragment>)
  const moments = [...turn.replies.map(message => message.createdAt), ...groups.flatMap(group => group.records.map(record => record.completedAt ?? record.startedAt))]
  // A question a folded reply asked would fold away with it, so it is quoted under the fold (#1019).
  const lifted = work.flatMap(message => message.role === 'assistant' && !isWakeUpMessage(message) && asked(message).length ? [{ message, questions: asked(message) }] : [])
  const records = turnRecords
  const steps = records.filter(isStep)
  // A turn with pictures in its steps keeps its line in view, since the line is where they show while it is folded.
  const pictured = picturesShown && records.some(record => record.media?.length && !picturesStandInThread(record))
  // Watcher's conversation keeps its own line and rows.
  const sayOnce = speaker !== 'watcher'
  // A fold that holds one group and no replies has no need of that group's line: it would say what the Worked for line says.
  const bare = sayOnce && !work.length && folded(groups).length === 1
  const startedAt = turn.user?.createdAt
  const moment = sayOnce && !pictured && !work.length && !delegations?.length && !peerExchanges?.length && onlyAMoment(lifecycle, startedAt, moments, records)
  // A quick turn's line says nothing the reply under it does not, in threads and in Watcher's conversation alike. Delegated
  // work is another thread's, still going, so a turn that delegated keeps its line in view.
  const quiet = !pictured && !delegations?.length && !peerExchanges?.length && quietTurn(lifecycle, startedAt, moments, steps.length)
  return <PictureScopeContext.Provider value={pictureScope}>
    {turn.user ? article(turn.user) : null}
    <TurnWork records={records} headline={workHeadline(lifecycle, context.running, startedAt, moments)} steps={steps.length} did={workSummary(records)} sayOnce={sayOnce} delegated={delegations?.length ? <DelegatedWorkSummary views={delegations} /> : undefined} moment={moment} quiet={quiet} open={workOpen} setOpen={setWorkOpen} turn={lifecycle} failed={lifecycle?.status === 'failed'}
      changes={turnChanges(groups)} onDisclosure={context.onDisclosure} onSeek={context.onSeek} lifted={lifted} who={speaker === 'watcher' ? 'Watcher' : provider}>
      <ActivityGroups groups={folded(opening)} context={context} outcome={lifecycle?.status} bare={bare} />
      {everything.filter(message => message !== final).map(message => <React.Fragment key={message.id}>
        {message === turn.user || unfolded.has(message) ? null : article(message)}
        <ActivityGroups groups={folded(placement.after.get(message.id))} context={context} outcome={lifecycle?.status} bare={bare} />
      </React.Fragment>)}
      <ActivityGroups groups={folded(placement.after.get(final.id))} context={context} outcome={lifecycle?.status} bare={bare} />
      {delegations?.length ? <DelegatedWork views={delegations} /> : null}
    </TurnWork>
    <ThreadMediaTiles groups={groups} threadId={threadId} who={speaker === 'watcher' ? 'Watcher' : provider} />
    {shown(-1, finalAt)}
    <ActivityGroups groups={boundaries} context={context} />
    {article(final)}
    {workOpen || (!delegations?.length && !backgroundWork?.length) ? null : <StillWorking views={delegations} work={backgroundWork} />}
    {peerExchanges?.length ? <PeerCoordinationWork views={peerExchanges} /> : null}
    {shown(finalAt, Number.POSITIVE_INFINITY)}
    {continued}
  </PictureScopeContext.Provider>
})

/**
 * Watcher's news turns' work without the turns that finished, the same array when none did: what is left says a turn
 * failed, stopped or is still going. A turn with no lifecycle record has finished once nothing in it runs and it is not
 * the live turn. Compactions stay, as boundaries do everywhere.
 */
function withoutFinishedNews(groups: readonly ActivityGroup[] | undefined, liveTurn: string | null): readonly ActivityGroup[] | undefined {
  if (!groups?.length) return groups
  const going = new Set<string>()
  for (const group of groups) {
    const status = group.turn?.status
    if (group.turnId === liveTurn || status !== undefined && status !== 'completed' || group.records.some(record => record.status === 'running')) going.add(group.turnId)
  }
  const shown = groups.filter(group => going.has(group.turnId) || compactionOf(group))
  return shown.length === groups.length ? groups : shown
}

/** The briefs a delegating thread sent to this thread, by their message IDs, and that thread's name (ADR-0081). */
export interface DelegatedBriefs { readonly ids: ReadonlySet<string>; readonly from: string }

/**
 * Where Sotto moved a thread off a model its provider stopped offering (ADR-0171): a rule across the transcript, as a
 * compaction's is, after the last turn begun before the move. It says what the thread was on and what it runs on now.
 */
function ModelMovedLine({ moved, provider }: { readonly moved: ThreadModelMoved; readonly provider: string }): ReactNode {
  const { t } = useLingui()
  const { from, to } = moved
  const words = t({ message: `${provider} no longer offers ${from}, so this thread now uses ${to}.`, comment: '{provider} is a provider, such as Claude Code; {from} and {to} are model names, such as Opus 5.5.' })
  return <p className="thread-boundary" role="note" aria-label={words}>
    <span className="thread-boundary__rule" aria-hidden="true" />
    <span className="thread-boundary__label"><ArrowRightLeft className="thread-boundary__icon" size={13} strokeWidth={1.8} aria-hidden="true" /><span>{words}</span></span>
    <span className="thread-boundary__rule" aria-hidden="true" />
  </p>
}

/** How far apart two of Watcher's replies may be written and still share one header. */
const CLOSE_REPLIES_MS = 5 * 60_000

/**
 * Watcher's replies written within five minutes of the first of a run of its replies, with no message of anyone else's
 * between: each shares that first one's header where nothing else is drawn between them, which the transcript's own
 * order says (watcher.css). Sotto's wake-ups and drawings are not Watcher's replies, and end a run.
 */
export function closeReplies(messages: readonly AgentMessage[]): string[] {
  const close: string[] = []
  let head: number | undefined
  for (const message of messages) {
    if (!drawn(message)) continue
    const reply = message.role === 'assistant' && !isWakeUpMessage(message) && !isVisualMessage(message)
    const at = Date.parse(message.createdAt)
    if (reply && head !== undefined && Number.isFinite(at) && at >= head && at - head <= CLOSE_REPLIES_MS) { close.push(message.id); continue }
    head = reply && Number.isFinite(at) ? at : undefined
  }
  return close
}

/** The index of the last turn begun at or before `at`, or -1 when every turn began after it. */
function turnBefore(turns: readonly TranscriptTurn[], at: string): number {
  const moment = Date.parse(at)
  let found = -1
  turns.forEach((turn, index) => {
    const first = turn.user ?? turn.replies[0]
    if (first && Date.parse(first.createdAt) <= moment) found = index
  })
  return found
}

export const MessageList = memo(function MessageList({ messages, provider, running, sending = false, notWriting = false, revealedId, writingBelow = null, placement, context, streamText = true, threadId, speaker, delegations, peerExchanges, receivedPeers, hideCoordinationWakeUps = false, backgroundWork, briefs, continuedIn, modelMoved }: {
  readonly messages: readonly AgentMessage[]; readonly provider: string; readonly running: boolean
  /** A prompt the user sent is drawn below these messages until the history carries it, so the newest reply here is not the one being written. */
  readonly sending?: boolean
  /**
   * The provider is not writing the newest reply now, though the thread may read as running: a request waits on the user,
   * the provider is not connected (Last seen working), or the turn has ended, failed, stopped or with its outcome unknown.
   * The reply then carries no caret.
   */
  readonly notWriting?: boolean
  /** A live reply already revealed after settling that started growing again: stays visible while showing its caret (#2840). */
  readonly revealedId?: string | undefined
  /**
   * Where the reply being written stands when the turn took steps before it: under the working line, which the transcript
   * draws after these messages. Null keeps it in its place here.
   */
  readonly writingBelow?: HTMLElement | null | undefined
  readonly placement: ActivityPlacement; readonly context: ActivityContext; readonly streamText?: boolean
  /** The thread these messages belong to, which is how a submitted attachment finds its preview. */
  readonly threadId?: string
  /** Who the replies are from when it is not the provider: Watcher's own conversation. */
  readonly speaker?: 'watcher' | undefined
  /** Delegated work by the user's message each answers; under '' those whose message is not shown (ADR-0081). */
  readonly delegations?: ReadonlyMap<string, readonly DelegationView[]> | undefined
  /** Outgoing parent-to-parent coordination exchanges by anchor message ID (ADR-0216, Slice 2). */
  readonly peerExchanges?: ReadonlyMap<string, readonly CoordinationExchangeView[]> | undefined
  /** Incoming peer coordination exchanges keyed by target message ID (ADR-0216, Slice 2). */
  readonly receivedPeers?: ReadonlyMap<string, CoordinationExchangeView> | undefined
  /** Hide raw coordination-news wake-up bubbles while keeping their turn boundaries and activity placement (L2, L3). */
  readonly hideCoordinationWakeUps?: boolean | undefined
  /** The provider's own agents still running in the background, which the newest turn shows under its reply once it has finished. */
  readonly backgroundWork?: readonly AgentBackgroundWork[] | undefined
  /** In a delegated thread, the briefs that are the delegating thread's words rather than the user's. */
  readonly briefs?: DelegatedBriefs | undefined
  /** Links to the threads that continue this one, by the user message that began the turn each follows (ADR-0089). */
  readonly continuedIn?: ReadonlyMap<string, readonly ThreadContinuedIn[]> | undefined
  /** Sotto moved this thread off a retired model (ADR-0171); its note follows the turn begun last before the move. */
  readonly modelMoved?: ThreadModelMoved | undefined
}): ReactNode {
  // Turns are re-split on arrival; when only the newest non-user reply updated in place (streaming text, including
  // Watcher news turns), replace only that reply without calling `splitTurns` or rebuilding per-turn placements.
  const turnsState = useRef<{
    messages: readonly AgentMessage[]
    unshown: ReadonlyMap<string, readonly ActivityGroup[]>
    turns: readonly TranscriptTurn[]
    placement: ActivityPlacement
    turnPlacements: readonly TurnPlacement[]
    turnPlacementCache: Map<string, TurnPlacement>
  } | undefined>(undefined)
  const { turns, turnPlacements } = useMemo(() => {
    const previous = turnsState.current
    if (
      previous !== undefined
      && sameMapKeys(previous.unshown, placement.unshown)
      && previous.messages.length === messages.length
      && messages.length > 0
    ) {
      const lastIndex = messages.length - 1
      let prefixSame = true
      for (let index = 0; index < lastIndex; index += 1) {
        if (previous.messages[index] !== messages[index]) { prefixSame = false; break }
      }
      const prevLast = previous.messages[lastIndex]!
      const nextLast = messages[lastIndex]!
      if (prefixSame && prevLast === nextLast) {
        if (previous.placement === placement) return { turns: previous.turns, turnPlacements: previous.turnPlacements }
        const { turnPlacements: nextPlacements, nextCache } = scopeTurnPlacements(previous.turns, placement, previous.turnPlacementCache)
        turnsState.current = { ...previous, messages, unshown: placement.unshown, placement, turnPlacements: nextPlacements, turnPlacementCache: nextCache }
        return { turns: previous.turns, turnPlacements: nextPlacements }
      } else if (
        prefixSame
        && prevLast.id === nextLast.id
        && prevLast.role !== 'user'
        && nextLast.role !== 'user'
      ) {
        const prevLastTurn = previous.turns.at(-1)
        if (prevLastTurn !== undefined && prevLastTurn.replies.at(-1) === prevLast) {
          const nextLastTurn: TranscriptTurn = { ...prevLastTurn, replies: [...prevLastTurn.replies.slice(0, -1), nextLast] }
          const nextTurns = [...previous.turns.slice(0, -1), nextLastTurn]
          const { turnPlacements: nextPlacements, nextCache } = previous.placement === placement
            ? { turnPlacements: previous.turnPlacements, nextCache: previous.turnPlacementCache }
            : scopeTurnPlacements(nextTurns, placement, previous.turnPlacementCache)
          turnsState.current = { messages, unshown: placement.unshown, turns: nextTurns, placement, turnPlacements: nextPlacements, turnPlacementCache: nextCache }
          return { turns: nextTurns, turnPlacements: nextPlacements }
        }
      }
    }
    const nextTurns = shareTurnsByIdentity(previous?.turns, splitTurns(messages, placement.unshown))
    const { turnPlacements: nextPlacements, nextCache } = scopeTurnPlacements(nextTurns, placement, previous?.turnPlacementCache)
    turnsState.current = { messages, unshown: placement.unshown, turns: nextTurns, placement, turnPlacements: nextPlacements, turnPlacementCache: nextCache }
    return { turns: nextTurns, turnPlacements: nextPlacements }
  }, [messages, placement])
  const trailingDelegations = useMemo(() => delegations?.get('')?.filter(view => !finishedDelegation(view)), [delegations])
  const trailingPeerExchanges = peerExchanges?.get('')
  // The newest turn drawn is the one being worked on while the thread runs, except in Watcher's conversation when that turn
  // ended and another turn's lifecycle runs: Watcher is then working on news, whose wake-up the conversation leaves out
  // (`watcherWakeUpsAsShown`), so the news turn has nothing drawn until its first reply. Drawn as the running turn, the
  // finished one would open while the news turn runs and fold again when it ends (#1452). Without that evidence on both
  // sides, the newest turn is the running one, as in every other thread.
  const live = running && !(speaker === 'watcher' && placement.newestTurnEnded === true)
  // The provider's agents stand under the reply beside delegated work, so they keep to delegation's Owl switch. A detached
  // run's row went straight to stable (#2476, Zach's call on November 11, 2026), so it stands there on every track.
  const delegationOn = useOwlFeature('thread-delegation')
  const detachedOnly = useMemo(() => {
    const runs = backgroundWork?.filter(task => task.type === 'detached-run')
    return runs?.length ? runs : undefined
  }, [backgroundWork])
  const agents = live ? undefined : delegationOn ? backgroundWork : detachedOnly
  // While a new turn runs, a detached run's row, its only Stop, stays under the last finished reply rather than going.
  const agentsAt = live && detachedOnly ? Math.max(0, turns.length - 2) : turns.length - 1
  const shownAgents = live ? detachedOnly : agents
  // Only the newest turn's reply is being written: a turn that has drawn nothing yet, such as one opened by an empty reply,
  // leaves the reply above it finished. A visual after the reply means the reply is no longer being written, and so does a
  // turn that is not writing now (`notWriting`), so no caret says the provider is still typing.
  const newest = turns.at(-1)
  const last = newest === undefined ? undefined : [...newest.user ? [newest.user] : [], ...newest.replies].findLast(drawn)
  const writing = live && !sending && !notWriting && last?.role === 'assistant' && !isVisualMessage(last) && !placement.after.get(last.id)?.length ? last.id : undefined
  // With replies shown when finished, the reply being written has no row, so the transcript's place keeper is told which
  // it is, before its own effect runs, and holds a place read on it until it is whole.
  const rows = useContext(MessageRowsContext)
  const heldBack = streamText || writing === revealedId ? undefined : writing
  useLayoutEffect(() => {
    if (rows === null) return
    rows.heldBack = heldBack
    return () => { if (rows.heldBack === heldBack) rows.heldBack = undefined }
  }, [rows, heldBack])
  // A Watcher news turn that wrote no reply shows nothing once it has finished (variant b); one that failed or stopped still says so.
  const unshown = (groups: readonly ActivityGroup[] | undefined): readonly ActivityGroup[] | undefined => speaker === 'watcher' ? withoutFinishedNews(groups, context.liveTurn) : groups
  // Watcher's replies close to the one before, which share its header where nothing stands between them. Kept by their IDs, so
  // the memoised turns compare equal until one changes.
  const closeKey = useMemo(() => speaker === 'watcher' ? closeReplies(messages).join('\n') : '', [messages, speaker])
  const close = useMemo(() => closeKey === '' ? undefined : new Set(closeKey.split('\n')), [closeKey])
  const movedAfter = modelMoved ? turnBefore(turns, modelMoved.at) : undefined
  const movedLine = modelMoved ? <ModelMovedLine moved={modelMoved} provider={provider} /> : null
  const lastTurnIndex = turns.length - 1
  return <>{placement.leading.length > 0 ? <ActivityGroups groups={unshown(placement.leading)} context={context} /> : null}
  {movedAfter === -1 ? movedLine : null}
  {turns.map((turn, index) => {
    const isLast = index === lastTurnIndex
    const beforeGroups = placement.before.size > 0 ? placement.before.get((turn.user ?? turn.replies[0])!.id) : undefined
    return <React.Fragment key={turn.key}>
      {beforeGroups !== undefined ? <ActivityGroups groups={unshown(beforeGroups)} context={context} /> : null}
      <TurnView turn={turn} provider={provider} running={live && isLast}
        last={isLast} writing={isLast ? writing : undefined} revealedId={isLast ? revealedId : undefined} writingBelow={isLast ? writingBelow : null} placement={turnPlacements[index]!} context={context} streamText={streamText} threadId={threadId} speaker={speaker}
        delegations={turn.user ? delegations?.get(turn.user.id) : undefined} peerExchanges={turn.user ? peerExchanges?.get(turn.user.id) : undefined} receivedPeer={turn.user ? receivedPeers?.get(turn.user.id) : undefined} hideCoordinationWakeUps={hideCoordinationWakeUps} backgroundWork={index === agentsAt ? shownAgents : undefined} briefs={briefs} continuedIn={turn.user ? continuedIn?.get(turn.user.id) : undefined} close={close} />
      {movedAfter === index ? movedLine : null}
    </React.Fragment>
  })}
  {placement.trailing.length > 0 ? <ActivityGroups groups={unshown(placement.trailing)} context={context} /> : null}
  {trailingDelegations?.length ? <DelegatedWork views={trailingDelegations} /> : null}
  {trailingPeerExchanges?.length ? <PeerCoordinationWork views={trailingPeerExchanges} /> : null}
  </>
})

const UNCONFIRMED_SET_ASIDE = msg`Sotto could not confirm that the prompt was set aside. Your next message is kept. Check again before continuing.`

/**
 * A message the user sent from this window, drawn where it will sit in the conversation from the press
 * onwards. It says how the delivery went and offers the prompt back when it was refused. A prompt bound for
 * the queue is not drawn here: the queue above the composer holds it, with its controls, until it is sent.
 */

function PendingMessage({ draftId, submission, status, row, state, command, store }: {
  readonly draftId: string; readonly submission?: Submission; readonly status: SubmissionStatus; readonly row: ThreadRow
  readonly state: AgentState; readonly command: Command; readonly store: ThreadDraftStore
}): ReactNode {
  const { t } = useLingui()
  const { draft } = useThreadComposer(store, row.thread.id)
  const watchActions = useWatchActions()
  const [settingAside, setSettingAside] = useState(false)
  const [recoveryError, setRecoveryError] = useState<LaterWords | null>(null)
  const restored = submission?.restoredAs !== undefined && draft.draftId === submission.restoredAs
  const provider = state.host.providers && row.providerId ? { provider: row.providerId } : {}
  // The provider's history can show the exact message before Sotto has its confirmation.
  // Repeating the text would read as a second send, so only the delivery state stays here.
  const receipt = deliveryFor(state, row.thread.id, draftId)
  const setAside = receipt?.setAside === true && status !== 'accepted'
  const local = !row.thread.remoteHost
  const messageId = receipt?.messageId
  const inHistory = messageId !== undefined && row.thread.messages.some(message => message.id === messageId)
  if (submission !== undefined && inHistory && (status === 'queued' || status === 'submitting')) return null
  const label = <span className="thread-message__status" role="status" data-status={status}><i aria-hidden="true" />{setAside ? t`Set aside · Unconfirmed` : t(STATUS_LABELS[status])}</span>
  const unresolved = !setAside && (status === 'uncertain' || submission === undefined && deliveryPending(status))
  const continueWithNewMessage = async (button: HTMLButtonElement): Promise<void> => {
    if (settingAside) return
    const composer = button.closest('.thread-workspace')?.querySelector<HTMLElement>('[role="textbox"]')
    setSettingAside(true); setRecoveryError(null)
    try {
      const result = await command({ type: 'set-aside-send', threadId: row.thread.id, draftId })
      const delivery = result && deliveryFor(result, row.thread.id, draftId)
      if (!delivery?.setAside && delivery?.status !== 'accepted') {
        setRecoveryError(result?.error ?? UNCONFIRMED_SET_ASIDE)
      } else composer?.focus()
    } catch {
      setRecoveryError(UNCONFIRMED_SET_ASIDE)
    } finally { setSettingAside(false) }
  }
  // Only the header's Reconnect acts on a disconnected provider; Check again needs a connection.
  const refusal = submission?.error ?? t`The provider did not take this prompt.`
  const lastPrompt = submission === undefined && !inHistory
  const detail = setAside ? t`Its delivery is still unknown. Sotto has not sent it again.`
    : status === 'failed' ? submission === undefined ? refusal
      : restored ? t({ message: `${refusal} It is back in the composer.`, comment: '{refusal} is why the prompt was not sent.' })
        : hasDraftContent(draft) ? t({ message: `${refusal} Restoring it replaces the draft in the composer.`, comment: '{refusal} is why the prompt was not sent.' }) : refusal
      : unresolved ? row.connected
        ? lastPrompt ? t`Sotto will not send your last prompt twice.` : t`Sotto will not send it twice.`
        : lastPrompt ? t`Sotto will not send your last prompt twice. Reconnect to check it.` : t`Sotto will not send it twice. Reconnect to check it.`
        : null
  // Before the send receipt supplies its refusal, the pane announces the shell's error.
  const announcesFailure = status === 'failed' && (state.error === null || submission?.error != null)
  const delivery = detail === null ? null : <div className="thread-message__delivery">
    <span role={announcesFailure ? 'alert' : undefined}>{detail}</span>
    <div className="thread-message__delivery-actions">
      {status === 'failed' && submission !== undefined ? <Button variant="secondary" disabled={!row.connected || isThreadBusy(state, row.thread.id)}
        onClick={() => void sendThreadRevision(store, row, command, performance.now(), submission.mode, draftId)
          // A first send retried still carries the Watch pressed on its composer.
          .then(sent => watchAfterSend(row.thread.id, sent, submission.mode, row.thread.nativeSessionStarted === false, watchActions))}>{t`Retry`}</Button> : null}
      {status === 'failed' && submission !== undefined && !restored ? <Button variant="secondary" onClick={() => store.restore(row.thread.id, draftId)}>{t`Restore prompt`}</Button> : null}
      {/* Checking again refreshes the provider, which is global-lane work. */}
      {unresolved && row.connected ? <Button variant="secondary" disabled={state.globalLaneBusy || settingAside} onClick={() => void command({ type: 'refresh', ...provider })}>{t`Check again`}</Button> : null}
      {status === 'uncertain' && !setAside && local && row.connected ? <Button variant="secondary" disabled={settingAside || isThreadBusy(state, row.thread.id)}
        aria-busy={settingAside || undefined} onClick={event => void continueWithNewMessage(event.currentTarget)}>{t`Continue with a new message`}</Button> : null}
      {status === 'failed' ? <Button variant="ghost" onClick={() => store.dismiss(row.thread.id, draftId)}>{t`Dismiss`}</Button> : null}
    </div>
    {status === 'uncertain' && !setAside && local ? <span>{t`The provider may have received it. Continuing sets it aside without resending it.`}</span> : null}
    {recoveryError && !setAside && status !== 'accepted' ? <span role="alert">{shownWords(recoveryError)}</span> : null}
  </div>
  // With no prompt text to show (already in the history, or recovered after a restart),
  // the state is a compact line under the conversation rather than an empty second bubble.
  if (inHistory || submission === undefined) {
    return <div className="thread-delivery" role="group" aria-label={t`Pending message`} data-status={status} data-in-history={inHistory || undefined}>{label}{delivery}</div>
  }
  return <article className="thread-message thread-message--pending" data-role="user" data-status={status} aria-label={t`Pending message`}>
    <header><span className="thread-message__who">{t({ message: 'You', comment: 'Who wrote a message: the user.' })}</span>{label}</header>
    <MessageContent text={submission.text} skills /><AttachmentPreviews attachments={submission.attachments} />
    {delivery}
  </article>
}

/**
 * How many messages came after the one the reader last saw at the end, counting back from the newest, so the work is the
 * new messages' and not the history's. Zero when that message is no longer among these, and the button says only that
 * there are new messages.
 */
export function newSince(messages: readonly AgentMessage[], seenId: string | undefined): number {
  if (seenId === undefined) return 0
  let count = 0
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.id === seenId) return count
    if (drawn(message) && (message.role === 'user' || message.role === 'assistant')) count++
  }
  return 0
}

/** Whether the top of the newest message's row stands in the readable part of the transcript, above what floats over its foot. */
function newestInView(scroller: HTMLElement, rows: MessageRows, newestId: string | undefined): boolean {
  const row = newestId === undefined ? undefined : rows.element(newestId)
  if (row === undefined || !row.isConnected) return false
  const bottom = scroller.getBoundingClientRect().bottom - (Number.parseFloat(getComputedStyle(scroller).scrollPaddingBottom) || 0)
  return row.getBoundingClientRect().top < bottom - NEWEST_SHOWN_PX
}
/** How far one line of a wheel that scrolls by lines moves the conversation. */
const LINE_PX = 40
/** How much of the newest message must show above the composer before the reader has reached it: its header and a line. */
const NEWEST_SHOWN_PX = 48

/** The floating Jump to latest button's band at the bottom of the transcript: its offset, height and a little air. */
const JUMP_BAND_PX = 60

/** Whether a request card reaches the button's band, which rides above a floating composer by the composer's height. */
export function reachesJumpBand(scroller: HTMLElement): boolean {
  const view = scroller.getBoundingClientRect()
  // Scroll padding also includes the button while it shows. A question's 26px corner overlap is not clipped,
  // but still extends below the button's anchor, so include it when checking whether a request reaches the band.
  const pane = scroller.closest<HTMLElement>('.thread-pane')
  const shown = pane?.hasAttribute('data-slim') ? parseFloat(getComputedStyle(pane).getPropertyValue('--thread-compose-shown')) : Number.NaN
  const style = getComputedStyle(scroller)
  const inset = style.getPropertyValue(pane?.hasAttribute('data-questions') ? '--thread-compose-height' : '--thread-compose-cover')
  const bottom = view.bottom - (Number.isFinite(shown) ? shown : parseFloat(inset || style.scrollPaddingBottom) || 0)
  return [...scroller.querySelectorAll('.agent-request')].some(card => {
    const box = card.getBoundingClientRect()
    return box.bottom > bottom - JUMP_BAND_PX && box.top < bottom
  })
}

/**
 * How far the transcript rises so what a press opened can be read (`revealLift`), measured with the control where it was
 * pressed: nothing for a press that folds, or for a control that names nothing it opened.
 */
function openedLift(scroller: HTMLElement, control: HTMLElement, pressedAt: number): number {
  const id = control.getAttribute('aria-expanded') === 'true' ? control.getAttribute('aria-controls') : null
  const opened = id ? document.getElementById(id) : null
  if (opened === null || !scroller.contains(opened)) return 0
  const box = scroller.getBoundingClientRect()
  const style = getComputedStyle(scroller)
  const view = { top: box.top + (parseFloat(style.scrollPaddingTop) || 0), bottom: box.top + scroller.clientHeight - (parseFloat(style.scrollPaddingBottom) || 0) }
  const shift = pressedAt - control.getBoundingClientRect().top
  const rect = opened.getBoundingClientRect()
  // Only the disclosures in view can be left cut through by its top.
  const lines = [...scroller.querySelectorAll<HTMLElement>('button[aria-expanded]')].flatMap(line => {
    if (line === control) return []
    const box = line.getBoundingClientRect()
    return box.height > 0 && box.bottom + shift > view.top && box.top + shift < view.bottom ? [{ top: box.top + shift, bottom: box.bottom + shift }] : []
  })
  return revealLift(view, { top: pressedAt }, { top: rect.top + shift, bottom: rect.bottom + shift }, lines)
}

/**
 * The selected thread's history. It follows new content only while the reader is at the end;
 * reading older messages keeps its place and offers Jump to latest. Showing earlier messages keeps
 * the message under the reader where it was.
 */
export function ThreadTranscript({ row, state, command, store, followSignal, children, watcher = false, greetingSlot, emptyNote, onReadingBack, onTypeAhead, onQuoted }: {
  readonly row: ThreadRow
  /** Where a new thread's greeting goes, directly above the composer. Without one, the thread keeps the plain empty line. */
  readonly greetingSlot?: HTMLElement | null
  /** Watcher's own conversation: its replies are Watcher's. */
  readonly watcher?: boolean
  /** What an empty conversation at rest says in place of the plain empty line, as a new Watcher's does (New Watcher). */
  readonly emptyNote?: ReactNode
  readonly state: AgentState
  readonly command: Command
  readonly store: ThreadDraftStore
  /** Changes when the user sends from this window: the transcript returns to the newest message. */
  readonly followSignal: number
  /** The inline request, rendered after the newest message. */
  readonly children?: ReactNode
  /**
   * Told when the reader goes more than READING_BACK_PX above the end, or comes back, for the slim composer (ADR-0125),
   * and told again at each scroll the reader makes while reading back, so a composer that came back full slims again.
   * The transcript's own growth is never told.
   */
  readonly onReadingBack?: ((reading: boolean) => void) | undefined
  /** A printable key pressed in the transcript: the pane puts focus in the composer, which takes the key. */
  readonly onTypeAhead?: (() => void) | undefined
  /** Words from a reply went onto the composer as a quote (ADR-0129): the pane puts focus in the composer. */
  readonly onQuoted?: (() => void) | undefined
}): ReactNode {
  const { t } = useLingui()
  const following = useRef(true)
  // A reader above the end keeps the turns main's window lets go of, until they are back at the end (readingWindow.ts).
  const drawnWindow = useRef<ReadingWindow | null>(null)
  drawnWindow.current = readingWindow(drawnWindow.current, row.thread, !following.current)
  const thread = drawnWindow.current.thread
  const heldAbove = drawnWindow.current.held
  const overseen = isDynamicThread(thread, useOwlFeature('dynamic-threads')) ? resolveModel(state.host.models, thread.modelId)?.name ?? thread.modelId : undefined
  const quoting = useOwlFeature('reply-quote')
  const sentSkills = useSentSkills(row, state, command)
  const streamText = useResponseStreaming() !== 'complete'
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const jump = useRef<HTMLButtonElement>(null)
  /** Where the scroll stood when last heard or set to the end, so a reader moving up from the end is told apart from the end moving away. */
  const lastTop = useRef(0)
  const anchor = useRef<{ readonly height: number; readonly top: number } | null>(null)
  const followed = useRef(followSignal)
  const seen = useRef<string | undefined>(undefined)
  const firstRendered = useRef<{ readonly threadId: string; readonly messageId: string } | null>(null)
  /**
   * Show earlier messages asked the store for older history: the oldest message the thread held then, and how many presses
   * are still waiting for an answer. What arrives before it is shown above the reader (Zach, November 9, 2026; #214;
   * ADR-0016), and `keepAtLeast` is how many messages the window then shows, so going back to the end keeps them all.
   */
  const earlier = useRef<{ readonly threadId: string; readonly oldestId: string; readonly waiting: number } | null>(null)
  const keepAtLeast = useRef(0)
  const [limit, setLimit] = useState(TRANSCRIPT_PAGE)
  const [away, setAway] = useState(false)
  const [unseen, setUnseen] = useState(false)
  /** The newest message when the reader was last at the end, so Watcher's New messages can count what came since. */
  const seenUpTo = useRef<string | undefined>(undefined)
  const [requestUnderJump, setRequestUnderJump] = useState(false)
  const showJump = (away || unseen) && !requestUnderJump
  // Watcher's New messages says how many came since the reader left the end (the owner's ask on November 6, 2026).
  const newCount = watcher && unseen ? newSince(thread.messages, seenUpTo.current) : 0
  useLayoutEffect(() => {
    const button = jump.current, element = scroller.current?.parentElement
    if (button === null || !element || typeof ResizeObserver === 'undefined') return
    const measure = (): void => { element.style.setProperty('--thread-jump-height', `${button.getBoundingClientRect().height}px`) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(button)
    return () => { observer.disconnect(); element.style.removeProperty('--thread-jump-height') }
  }, [showJump])
  // Whether the reader is far enough above the end for the composer to slim, kept off React's state: the pane hears of a
  // crossing and nothing here draws again for it.
  const readingBack = useRef(false)
  const onReadingBackRef = useRef(onReadingBack)
  onReadingBackRef.current = onReadingBack
  const noteReading = useCallback((element: HTMLElement, scrolled = false): void => {
    const reading = readsBack(element)
    if (reading === readingBack.current && !(reading && scrolled)) return
    readingBack.current = reading
    onReadingBackRef.current?.(reading)
  }, [])
  useEffect(() => () => { if (readingBack.current) { readingBack.current = false; onReadingBackRef.current?.(false) } }, [])
  // A press on the scrubber that needs an earlier page drawn first: where it goes, and whether focus goes with it.
  const landing = useRef<{ readonly messageId: string; readonly focus: boolean } | null>(null)
  const [landingSeq, setLandingSeq] = useState(0)
  /** A press on a prompt only the thread's store holds, waiting for the window to widen back to it. */
  const far = useRef<{ readonly threadId: string; readonly messageId: string; readonly focus: boolean } | null>(null)
  const submissions = useSubmissions(store)
  const pending = submissions.filter(item => item.threadId === thread.id)
    .map(item => ({ item, ...submissionStatus(item, state) })).filter(item => item.visible)
  // Durable metadata survives a renderer restart; it carries no prompt content.
  // Recover it independently of the current draft and without inventing a message.
  const recovery = (state.deliveries ?? []).filter(item => item.threadId === thread.id && deliveryPending(item.status)
    // Queue-owned revisions have one status in the queue until native history contains the message.
    && !queuedRevision(state, thread.id, item.draftId) && !submissions.some(local => local.threadId === thread.id && local.draftId === item.draftId && local.mode === 'queue')
    && !pending.some(local => local.item.draftId === item.draftId)
    && !state.deliveredDrafts?.some(receipt => receipt.threadId === thread.id && receipt.draftId === item.draftId))
  // What the queue holds, and a send on its way into it, is told by the queue above the composer alone. It joins the
  // conversation when the provider's own history carries it, so a queued message is never drawn twice.
  const queueHolds = followupsFor(state, thread.id).length > 0 || pending.some(item => item.item.mode === 'queue')
  // Sending starts the working line on the press; the provider's own running turn takes it over when it arrives.
  const sendingSince = pending.find(item => item.item.mode !== 'queue' && (item.status === 'queued' || item.status === 'submitting'))?.item.startedAt
  // A direct send belongs to the turn starting now.
  const sending = pending.filter(item => item.item.mode !== 'queue')
  // The store's answer to Show earlier messages has arrived above the oldest message the thread held: the window takes it in.
  const askedEarlier = earlier.current
  if (askedEarlier?.threadId === thread.id) {
    const arrived = thread.messages.findIndex(message => message.id === askedEarlier.oldestId)
    if (arrived > 0) {
      // The reader's place, kept since the press, holds them on the message they were reading as these rows arrive above.
      firstRendered.current = { threadId: thread.id, messageId: thread.messages[0]!.id }
      keepAtLeast.current = thread.messages.length
      earlier.current = askedEarlier.waiting > 1 ? { threadId: thread.id, oldestId: thread.messages[0]!.id, waiting: askedEarlier.waiting - 1 } : null
    }
  }
  const sameThread = firstRendered.current?.threadId === thread.id
  const retainedStart = sameThread ? thread.messages.findIndex(message => message.id === firstRendered.current?.messageId) : -1
  // While reading earlier history, retain the first rendered message. A sliding
  // last-N slice would otherwise remove a row above the reader on every arrival.
  const start = !following.current && retainedStart >= 0 ? retainedStart : Math.max(0, thread.messages.length - (sameThread ? limit : TRANSCRIPT_PAGE))
  // Keep raw coordination-news wake-ups in `messages` so splitTurns, placeActivities, and hop-2+ exchange anchors stay
  // intact (L2, L3); TurnView hides only the wake-up bubble itself when parent-thread coordination is enabled.
  const coordinationOn = useCoordinationEnabled() && !watcher
  const messages = useMemo(() => thread.messages.slice(start), [thread.messages, start])
  const hidden = thread.messages.length - messages.length
  const lastMessageId = thread.messages.at(-1)?.id
  // Placement is skipped when only message text or attachments streamed in and all placement inputs are unchanged.
  const placement = useActivityPlacement(thread.messages, messages, thread.activities, thread.historyStatus === 'loading', thread.earlierAvailable === true)
  const liveTurn = useLiveTurnId(thread)
  const isSending = sending.some(item => item.status === 'queued' || item.status === 'submitting' || item.status === 'accepted')
  const live = thread.status === 'running' && !(watcher && placement.newestTurnEnded === true)
  const liveTurnFacts = useMemo(() => {
    if (liveTurn === null) return { hasRunningStep: false, stepped: false, startedAt: undefined as number | undefined, startedAtIso: undefined as string | undefined }
    let hasRunningStep = false
    let stepped = false
    let startedAt: number | undefined
    let startedAtIso: string | undefined
    for (const record of thread.activities ?? []) {
      if (record.turnId !== liveTurn) continue
      if (isTurnRecord(record)) {
        if (startedAtIso === undefined && record.startedAt) {
          startedAtIso = record.startedAt
          const parsed = Date.parse(record.startedAt)
          if (Number.isFinite(parsed)) startedAt = parsed
        }
      } else if (isStep(record)) {
        stepped = true
        if (record.status === 'running' && record.kind !== 'plan' && record.kind !== 'reasoning') {
          hasRunningStep = true
        }
      }
    }
    return { hasRunningStep, stepped, startedAt, startedAtIso }
  }, [thread.activities, liveTurn])
  // Detached runs outlive turns on every provider and never hold a prompt open; only non-detached background work
  // started in the live turn (or any non-detached background work on Antigravity, whose session/prompt stays open)
  // shortens the settle window (#2840).
  const hasHeldBackgroundWork = (thread.backgroundWork ?? []).some(item => {
    if (item.type === 'detached-run') return false
    if (thread.providerId === 'antigravity') return true
    if (liveTurnFacts.startedAt === undefined) return false
    const started = item.startedAt ? Date.parse(item.startedAt) : Number.NaN
    return Number.isFinite(started) && started >= liveTurnFacts.startedAt
  })
  const hasHeldWork = liveTurnFacts.hasRunningStep || hasHeldBackgroundWork
  // The newest reply is being written only while the provider writes it now: connected (the working line reads Working, not
  // Last seen working), with no request waiting on the user, in a turn not cut short. When a turn stays running after a reply
  // finishes — such as an Antigravity `session/prompt` held open by a background command (#2840) — genuine streaming chunks
  // still reset this timer, and once text stops arriving the reply settles instead of staying hidden under When finished.
  const baseNotWriting = thread.requests.length > 0 || !row.connected || placement.newestTurnCutShort === true
  const newestDrawn = thread.messages.findLast(drawn)
  const candidateReply = live && !isSending && !baseNotWriting && newestDrawn?.role === 'assistant' && !isVisualMessage(newestDrawn) && !placement.after.get(newestDrawn.id)?.length
  const replyKey = candidateReply ? `${thread.id}\n${newestDrawn.id}` : null
  const replyText = candidateReply ? newestDrawn.text : ''
  const [, setSettledRevision] = useState(0)
  const settledStamp = replyKey === null ? undefined : settledReplies.get(replyKey)
  const replyRevealed = settledStamp !== undefined
  const replySettled = settledStamp !== undefined && matchesReplyStamp(settledStamp, replyText)
  const replySettleMs = hasHeldWork ? HELD_WORK_REPLY_SETTLE_MS : QUIET_REPLY_SETTLE_MS
  useEffect(() => {
    if (replyKey === null || replySettled) return
    const timer = window.setTimeout(() => {
      rememberSettledReply(replyKey, replyText)
      setSettledRevision(value => value + 1)
    }, replySettleMs)
    return () => window.clearTimeout(timer)
  }, [replyKey, replySettled, replyText, replySettleMs])
  useEffect(() => {
    if (live || newestDrawn === undefined) return
    settledReplies.delete(`${thread.id}\n${newestDrawn.id}`)
  }, [live, thread.id, newestDrawn])
  const notWriting = baseNotWriting || replySettled
  const revealedId = replyRevealed && !replySettled && candidateReply ? newestDrawn.id : undefined
  // Delegation (ADR-0081; Owl only): this thread's own delegations, read once as its pane opens and again when main
  // names it. What it delegated are rows of delegated work in the turn each call was made in; the briefs it was sent are the words of
  // the thread that delegated to it, not the user's.
  const delegationsOn = useDelegationsEnabled()
  const delegations = useDelegations(delegationsOn && !watcher ? thread.id : undefined)
  const delegatedWork = useShared(useMemo(() => delegations.made.length === 0 ? EMPTY_DELEGATIONS : delegationsByTurn(delegations.made, messages), [delegations.made, messages]))
  const delegationWorld = useDelegationWorld(state, command, undefined, { thread, lastReadAt: delegations.lastReadAt })
  const coordination = useThreadCoordination(coordinationOn ? thread.id : undefined)
  const peerExchanges = useShared(useMemo(() => coordination.sent.length === 0 ? EMPTY_PEER_EXCHANGES : peerExchangesByTurn(coordination.sent, messages), [coordination.sent, messages]))
  const receivedPeers = useShared(useMemo(() => coordination.received.length ? new Map(coordination.received.map(view => [view.messageId, view])) : undefined, [coordination.received]))
  const peerWorld = usePeerCoordinationWorld(thread.id, state, command)
  // The provider's own agents still running in the background, which stand under the last reply when the composer's
  // ornament may show them too. A command waits rather than works, so it stays the ornament's alone.
  const ornamentAllowed = threadOrnamentAllowed(thread, row.connected)
  const backgroundAgents = useShared(useMemo(() => stillWorkingAgents(thread.backgroundWork, ornamentAllowed), [ornamentAllowed, thread.backgroundWork]))
  // Stop on a detached run's row (#2476): the host that runs the thread looks again and ends that process alone.
  const stopDetachedRun = useDetachedRunStop(command, thread.id)
  const delegatingTitle = thread.delegatedBy === undefined ? undefined : state.host.threads.find(item => item.id === thread.delegatedBy)?.title ?? t`The thread that delegated`
  const briefs = useMemo<DelegatedBriefs | undefined>(() => {
    const ids = new Set(delegations.received.map(view => view.briefMessageId))
    return ids.size && delegatingTitle !== undefined ? { ids, from: delegatingTitle } : undefined
  }, [delegations.received, delegatingTitle])
  // The message scrubber (ADR-0109; Owl only): a tick for each message the user sent, in the window or only in the
  // thread's store above it.
  const scrubberOn = useOwlFeature('message-scrubber')
  const windowMarks = useMemo(() => scrubberOn ? scrubberMarks(thread.messages, briefs?.ids) : [], [scrubberOn, thread.messages, briefs])
  const windowIdsRef = useRef<readonly string[]>(EMPTY_IDS)
  const windowIds = useMemo(() => {
    if (windowMarks.length === 0) { windowIdsRef.current = EMPTY_IDS; return EMPTY_IDS }
    const previous = windowIdsRef.current
    if (previous.length === windowMarks.length && windowMarks.every((mark, index) => mark.messageId === previous[index])) return previous
    const next = windowMarks.map(mark => mark.messageId)
    windowIdsRef.current = next
    return next
  }, [windowMarks])
  const stored = useStoredPrompts(thread.id, thread.messages[0]?.id, windowIds, thread.earlierAvailable === true, thread.historyEpoch, thread.summary?.messageCount, scrubberOn)
  const slidMarks = useSlidMarks(`${thread.id}\n${thread.historyEpoch ?? ''}`, windowMarks)
  const aboveMarks = useMemo(() => aboveWindow(storedMarks(stored.prompts, briefs?.ids), slidMarks), [stored.prompts, briefs, slidMarks])
  const joined = useMemo(() => joinedMarks(aboveMarks, windowMarks), [aboveMarks, windowMarks])
  // While the thread's messages load again, as they do when the pane comes back to it, and while the store is read again
  // for a window that moved, the ticks it had stand.
  const lastMarks = useRef<{ readonly threadId: string; readonly marks: readonly ScrubberMark[] } | null>(null)
  const marksHeld = (thread.historyStatus === 'loading' || stored.reading) && lastMarks.current?.threadId === thread.id && lastMarks.current.marks.length > joined.length
  const marks = marksHeld ? lastMarks.current!.marks : joined
  if (!marksHeld) lastMarks.current = { threadId: thread.id, marks: joined }
  // A thread that began from another (#1028; Owl only) says where it began, and shows the handover it starts from.
  // Its view changes only when where it began does, so the messages that read it are not redrawn on every update.
  const startsOn = useThreadStarts()
  const startedFrom = useShared(startsOn && !watcher ? thread.startedFrom : undefined)
  const startSource = startedFrom === undefined ? undefined : state.host.threads.find(item => item.id === startedFrom.threadId)
  const sourceTitle = startSource?.title, sourceProvider = startSource?.providerId
  const startView = useMemo(() => startedFrom === undefined ? null : threadStartView({ id: thread.id, startedFrom, providerId: thread.providerId },
    sourceTitle === undefined ? undefined : { title: sourceTitle, providerId: sourceProvider }, command, window.sotto?.agents?.startHandover),
  [startedFrom, thread.id, thread.providerId, sourceTitle, sourceProvider, command])
  const startHandoverWaiting = startView?.start.route === 'handover' && startView.start.handover !== undefined && startView.start.handover.sent === undefined
  // A fork's note goes under the last reply it copied, where its own conversation begins, or at the head while that
  // reply is not among the messages shown.
  const startNoteAtHead = startView !== null && (startView.start.from === 'agent' || !messages.some(message => message.id === startView.start.messageId))
  // Fork from here (#1028, E5b; Owl only): one reply's card open at a time, and what follows it marked as not carried.
  // While none is open the options keep their identity, so a streaming update redraws no reply for them.
  const [forkAt, setForkAt] = useState<string | null>(null)
  useEffect(() => { setForkAt(null) }, [thread.id])
  const forkMessages = forkAt === null ? null : messages
  const forkAfter = useMemo<ReadonlySet<string>>(() => {
    const index = forkAt === null || forkMessages === null ? -1 : forkMessages.findIndex(message => message.id === forkAt)
    return index < 0 ? NOTHING_AFTER : new Set(forkMessages!.slice(index + 1).map(message => message.id))
  }, [forkAt, forkMessages])
  const forkModels = startsOn && !watcher ? hostForThread(state.host, thread).models : undefined
  const forkRepository = thread.worktree?.git?.isRepository === true, forkBranch = thread.worktree?.git?.branch ?? null
  const forkBusy = thread.status === 'running'
  const forkOptions = useMemo<ForkOptions | null>(() => forkModels === undefined || thread.providerId === undefined || thread.kind === 'watcher' || thread.kind === 'watcher-history' ? null : {
    threadId: thread.id, threadTitle: thread.title, provider: thread.providerId, projectId: thread.projectId, remote: thread.remoteHost === true,
    where: thread.remoteHost ? thread.hostLabel ?? t`The host` : t`This computer`, models: forkModels, modelId: thread.modelId, command,
    ...(forkRepository ? { sourceBranch: { currentBranch: forkBranch } } : {}),
    workingCopyOptions: thread.remoteHost ? undefined : window.sotto?.agents?.workingCopyOptions,
    openAt: forkAt, open: setForkAt, after: forkAfter, busy: forkBusy },
  [forkModels, thread.id, thread.title, thread.providerId, thread.projectId, thread.remoteHost, thread.hostLabel, thread.modelId, thread.kind, command, forkRepository, forkBranch, forkAt, forkAfter, forkBusy, t])
  // Ask the Council on a reply (ADR-0177; Owl only): from a thread the Council can start from, kept the same while it can.
  const councilOn = useCouncilEnabled()
  const app = useOptionalApp()
  const navigate = app?.actions?.navigate
  const onThreadsPage = app?.navigation === 'threads'
  const councilHere = councilOn && councilAskable(thread, state.connections?.find(connection => connection.kind === 'local')?.hostId)
  const councilAsk = useMemo(() => !councilHere ? null : (text: string) => {
    openCouncilDraft({ originThread: thread.id, question: quotedReply(text) })
    // Beside Watcher a pane has no drawer: the thread opens in Threads, selected, as Open in Threads does.
    if (!onThreadsPage && navigate) void command({ type: 'select-thread', threadId: thread.id }).finally(() => navigate('threads'))
  }, [councilHere, thread.id, onThreadsPage, navigate, command])
  // Continuing on another provider (ADR-0089; Owl only): where this thread came from, where it went, and its handover's source.
  const continueOn = useContinueEnabled() && !watcher
  const continuedIn = useShared(useMemo(() => continueOn && thread.continuedIn?.length ? continuedInByTurn(thread.continuedIn, messages) : undefined, [continueOn, thread.continuedIn, messages]))
  const threads = state.host.threads
  const continueLinks = useMemo<ContinueLinks>(() => ({ threads, open: threadId => { void command({ type: 'select-thread', threadId }) } }), [threads, command])
  const handoverSource = continueOn && thread.continuedFrom ? threads.find(item => item.id === thread.continuedFrom!.threadId)?.title ?? t`a thread that is no longer listed` : undefined
  const handoverFrom = useMemo(() => handoverSource === undefined ? null : { title: handoverSource }, [handoverSource])
  const pendingKey = [...sending.map(item => `${item.item.draftId}:${item.status}`),
    ...recovery.map(item => `${item.draftId}:${item.status}`)].join(',')

  // A reader who is not following the end stays where they are reading, whatever an update folds, opens or resizes above
  // them (#1452). The window's own scroll anchoring holds an element only while it lives, and a turn that changes between
  // its running and finished layouts draws its messages again as new elements, so the transcript holds the place itself, by
  // message. The place is read when the reader scrolls and again after each update has put it back; an update that leaves
  // the transcript too short to put it back holds it for the next. Show earlier, Load earlier and the scrubber's landing put
  // the reader somewhere on purpose, and a scroll the transcript did not make is where the reader now is.
  const reading = useRef<ReadingPlace | null>(null)
  const [rows] = useState(() => new MessageRows())
  useLayoutEffect(() => {
    const element = scroller.current
    const place = reading.current
    if (element === null || place === null) return
    if (place.threadId !== thread.id || following.current) { reading.current = null; return }
    if (anchor.current !== null || landing.current !== null) return
    // Scrolled since the place was read or put back, by the reader before their scroll was heard or by the window's own
    // anchoring: that is where they read now, held or not.
    reading.current = scrolledSince(element, place) ? readingPlace(element, rows, thread.id) : keepReadingPlace(element, rows, place)
  })

  useLayoutEffect(() => {
    firstRendered.current = messages[0] ? { threadId: thread.id, messageId: messages[0].id } : null
  }, [messages, thread.id])
  // What arrived for Show earlier messages stays in the window if the reader later goes back to the end.
  useLayoutEffect(() => {
    if (keepAtLeast.current === 0) return
    const shown = keepAtLeast.current
    keepAtLeast.current = 0
    setLimit(current => Math.max(current, shown))
  })

  const toEnd = useCallback((): void => {
    const element = scroller.current
    if (element === null) return
    // Jump to latest, a send or another thread is somewhere else to be, so a pressed prompt still loading is not.
    far.current = null
    element.scrollTop = element.scrollHeight
    lastTop.current = element.scrollTop
    following.current = true
    setAway(false)
    setUnseen(false)
    noteReading(element)
  }, [noteReading])

  // A different thread opens at its newest message with a fresh page.
  useLayoutEffect(() => {
    anchor.current = null
    earlier.current = null
    seen.current = undefined
    landing.current = null
    setLimit(TRANSCRIPT_PAGE)
    toEnd()
  }, [thread.id, toEnd])

  useLayoutEffect(() => {
    const element = scroller.current
    if (element === null) return
    if (anchor.current !== null) {
      element.scrollTop = anchor.current.top + (element.scrollHeight - anchor.current.height)
      anchor.current = null
      return
    }
    // A send from the end follows it there; a send from above the end leaves the reader where they are, and what it adds
    // lights Jump to latest like any other arrival.
    if (followed.current !== followSignal) { followed.current = followSignal; if (following.current) { toEnd(); return } }
    const arrived = seen.current !== lastMessageId
    seen.current = lastMessageId
    if (following.current) { element.scrollTop = element.scrollHeight; lastTop.current = element.scrollTop; seenUpTo.current = lastMessageId }
    else if (arrived) setUnseen(true)
    // What was held above main's window goes when the reader is back at the end, which is followed as it shortens.
  }, [lastMessageId, pendingKey, hidden, heldAbove, followSignal, thread.historyStatus, toEnd])

  // Late content layout, composer padding and window resizing keep a following reader at the end. Observe the
  // scroll box's content size too: a taller floating composer changes its padding without resizing the messages.
  useEffect(() => {
    const element = content.current
    if (element === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (following.current && anchor.current === null && scroller.current) { scroller.current.scrollTop = scroller.current.scrollHeight; lastTop.current = scroller.current.scrollTop }
      if (scroller.current) { setRequestUnderJump(reachesJumpBand(scroller.current)); noteReading(scroller.current) }
    })
    observer.observe(element)
    if (scroller.current) observer.observe(scroller.current)
    return () => observer.disconnect()
  }, [noteReading])

  const onScroll = (): void => {
    const element = scroller.current
    if (element === null) return
    // The window's own scroll after an update cut the transcript short, at the end it was cut to: the place stays held for
    // the update that brings the room back, and a reader who did not scroll is not following the end they were pulled to.
    const held = reading.current
    if (held?.held === true && held.threadId === thread.id && Math.abs(element.scrollTop - held.top) < 1) return
    let distance = element.scrollHeight - element.scrollTop - element.clientHeight
    const scrolled = Math.abs(element.scrollTop - lastTop.current) >= 1
    // Any move up that is not the end being cut short lets go of the end, however near it: a reply being written grows the
    // end faster than a reader scrolls out of the slack, and following would pull them back down with every word.
    const movedUp = element.scrollTop < lastTop.current - 1 && distance > 1
    // The transcript's own move to the end, heard only after the end moved on (the composer's room grew with a restored
    // draft, or a waiting card was laid out), is not the reader leaving it: the end is followed there, so a thread opened
    // on a request shows its choices clear of the composer (#1820).
    if (following.current && distance > 1 && Math.abs(element.scrollTop - lastTop.current) < 1) {
      element.scrollTop = element.scrollHeight
      distance = element.scrollHeight - element.scrollTop - element.clientHeight
    }
    lastTop.current = element.scrollTop
    following.current = !movedUp && distance <= FOLLOW_SLACK_PX
    const isAway = distance > Math.max(FOLLOW_SLACK_PX, element.clientHeight / 2)
    if (isAway !== away) setAway(isAway)
    if (following.current) seenUpTo.current = thread.messages.at(-1)?.id
    if (following.current && unseen) setUnseen(false)
    // In Watcher's room New messages shows only while the reader is away from the newest message: once its top is in the
    // readable part of the transcript, above the composer and the button, the reader has reached it.
    else if (watcher && unseen && newestInView(element, rows, thread.messages.at(-1)?.id)) { seenUpTo.current = thread.messages.at(-1)?.id; setUnseen(false) }
    setRequestUnderJump(reachesJumpBand(element))
    // The reader's own scroll, or the window's anchoring, says where they read now; the transcript's own does not.
    const place = reading.current
    if (following.current) reading.current = null
    else if (place === null || place.threadId !== thread.id || Math.abs(element.scrollTop - place.top) >= 1) reading.current = readingPlace(element, rows, thread.id)
    noteReading(element, scrolled)
  }
  /** The reader's own wheel, touch, press or scrolling key takes the scroll back from a held place, even where it cannot move. */
  const onReaderInput = (event: React.SyntheticEvent): void => {
    // A reader who moves on while a pressed prompt loads is not taken there when it arrives.
    if (far.current !== null && (event.type !== 'keydown' || scrollsTranscript(event as React.KeyboardEvent))) far.current = null
    if (reading.current?.held !== true || event.type === 'keydown' && !scrollsTranscript(event as React.KeyboardEvent)) return
    reading.current = null
    onScroll()
  }
  // In Watcher's room the scroll box ends just past the column, so its scroll bar stands there (watcher.css); the wheel over
  // the margin beyond it still scrolls the conversation, as it did when the box ran to the window's edge.
  const onMarginWheel = (event: React.WheelEvent<HTMLDivElement>): void => {
    const element = scroller.current
    if (element === null || event.target !== event.currentTarget || event.ctrlKey) return
    const unit = event.deltaMode === 1 ? LINE_PX : event.deltaMode === 2 ? element.clientHeight : 1
    onReaderInput(event)
    element.scrollBy({ top: event.deltaY * unit })
  }
  // A key pressed in the transcript is the reader scrolling, a printable key the start of a message the composer takes
  // (ADR-0125), or neither. The two never share a key: Space scrolls and is never typing, and no printable key scrolls.
  const onTranscriptKey = (event: React.KeyboardEvent): void => {
    onReaderInput(event)
    if (onTypeAhead !== undefined && typesIntoComposer(event.nativeEvent)) onTypeAhead()
  }

  // Opening or closing activity keeps the control under the pointer: the end-follow would otherwise pull it away. Where
  // what it opens would end under the composer, the view rises with the fold instead, only far enough for its end to show
  // and never past the control reaching the top, so what was opened can be read to its end at any size.
  const onDisclosure = useCallback((control: HTMLElement): void => {
    const element = scroller.current
    if (element === null) return
    const before = control.getBoundingClientRect().top
    following.current = false
    // What it opens slides for a moment, so the control is held for all of it, and the end-follow answers only once it has its height.
    const started = performance.now()
    const until = started + FOLD_MS
    const still = prefersReducedMotion()
    let lift: number | null = null
    const hold = (): void => {
      const current = scroller.current
      if (current === null || !control.isConnected) return
      // What it opened is laid out whole from the first frame, inside a fold that is still sliding open.
      lift ??= openedLift(current, control, before)
      const now = performance.now()
      const progress = still ? 1 : Math.min(1, (now - started) / FOLD_MS)
      current.scrollTop += control.getBoundingClientRect().top - (before - lift * (1 - (1 - progress) ** 3))
      if (now < until) { requestAnimationFrame(hold); return }
      following.current = current.scrollHeight - current.scrollTop - current.clientHeight <= FOLLOW_SLACK_PX
    }
    requestAnimationFrame(hold)
  }, [])
  // Show where it asked takes the reader up to an earlier reply, so the end-follow lets go before the fold grows.
  const onSeek = useCallback((message: HTMLElement): void => {
    following.current = false
    seekWithoutTranscript(message)
  }, [])
  /** Puts a drawn message at the top of the transcript and marks it. Messages laid out late around it can move it, so it
   * is put back for a few frames. */
  const land = useCallback((messageId: string, focus: boolean): void => {
    const element = scroller.current
    const message = [...content.current?.querySelectorAll<HTMLElement>('.thread-message[data-message-id]') ?? []].find(item => item.dataset.messageId === messageId)
    if (element === null || message === undefined) return
    following.current = false
    const place = (): void => { element.scrollTop += message.getBoundingClientRect().top - element.getBoundingClientRect().top - LANDING_GAP_PX }
    place()
    let frames = LANDING_FRAMES
    const again = (): void => { if (!message.isConnected || frames-- <= 0) return; place(); requestAnimationFrame(again) }
    requestAnimationFrame(again)
    markSought(message)
    if (focus) { message.tabIndex = -1; message.focus({ preventScroll: true }) }
  }, [])
  /**
   * The scrubber's press: a message above the first one drawn widens the window to it first, then lands there. One only
   * the thread's store holds has the window loaded back to it first; until it arrives the reader stays where they are.
   */
  const jumpTo = useCallback((messageId: string, focus: boolean): void => {
    const index = thread.messages.findIndex(message => message.id === messageId)
    if (index < 0) {
      far.current = { threadId: thread.id, messageId, focus }
      void command({ type: 'load-earlier-messages', threadId: thread.id, throughMessageId: messageId })
      return
    }
    far.current = null
    following.current = false
    if (index >= start) { land(messageId, focus); return }
    anchor.current = null
    firstRendered.current = { threadId: thread.id, messageId }
    landing.current = { messageId, focus }
    setLimit(current => Math.max(current, thread.messages.length - index))
    setLandingSeq(current => current + 1)
  }, [thread.messages, thread.id, start, land, command])
  // Once the wider window is drawn, the press lands where it asked to go.
  useLayoutEffect(() => {
    const target = landing.current
    if (target === null) return
    landing.current = null
    land(target.messageId, target.focus)
  }, [landingSeq, messages, land])
  // The window has widened back to a prompt pressed while only the store held it: the press lands now. It comes
  // after the landing above, which would otherwise take the press before the wider window is drawn.
  useLayoutEffect(() => {
    const target = far.current
    if (target === null) return
    if (target.threadId !== thread.id) { far.current = null; return }
    if (thread.messages.some(message => message.id === target.messageId)) jumpTo(target.messageId, target.focus)
  }, [thread.messages, thread.id, jumpTo])
  const ownServerTurns = useOwnServerTurns(row, state, command, store)
  // Browser lines (ADR-0154; Owl only): one store a thread, which reads the records again only when they are a new array and
  // tells a group only when its own turn's lines change. It is brought up to date before the window paints.
  const quietBrowser = useOwlFeature('quiet-browser')
  const browserStore = useMemo(() => quietBrowser ? new BrowserLinesStore() : null, [quietBrowser, thread.id])
  // The thread a step's pictures are read from, and who wrote its turns, for the viewer's callouts.
  const pictureThread = useMemo<StepPicturesThread>(() => ({ threadId: thread.id, who: watcher ? 'Watcher' : row.provider }), [thread.id, watcher, row.provider])
  useLayoutEffect(() => { browserStore?.update(thread.activities, liveTurn, thread.messages) }, [browserStore, thread.activities, liveTurn, thread.messages])
  const activity = useMemo<ActivityContext>(() => ({ liveTurn, threadId: thread.id, running: thread.status === 'running', connected: row.connected, provider: row.provider, onDisclosure, onSeek }),
    [liveTurn, thread.id, thread.status, row.connected, row.provider, onDisclosure, onSeek])
  // A thread's rows read a body its host kept back from that host, by the name the window shows (ADR-0025, October 18
  // amendment). This computer keeps long bodies back from the window too (#2737), and is always there to ask.
  const bodyHostName = thread.remoteHost === true ? threadHostName(state, thread) : t`this computer`
  const bodyHostConnected = thread.remoteHost !== true || (state.connections?.find(item => item.hostId === thread.hostId)?.connected ?? thread.clientConnected !== false)
  const bodyHostRemote = thread.remoteHost === true
  const bodyHost = useMemo<ActivityBodyHost>(() => ({ threadId: thread.id, hostName: bodyHostName, connected: bodyHostConnected, remote: bodyHostRemote }),
    [thread.id, bodyHostName, bodyHostConnected, bodyHostRemote])
  const showsActivity = placement.trailing.length > 0 || liveTurn !== null
  // The folder the thread works in, so an opened command says where it ran only when that was somewhere else. A string,
  // so the steps redraw only when the folder itself changes.
  const project = state.host.projects.find(item => item.id === thread.projectId)
  let folder: string | undefined
  try { folder = resolveThreadWorkingDirectory(thread, project) } catch { folder = undefined }
  // While the running turn writes a reply after taking steps, the reply stands under the working line rather than above it:
  // the steps came first, and once the turn ends its Worked for line stands where the working line stood, above that reply.
  // So the screen reads in the order the work happened, and the line holds its place as the words arrive. The reply is
  // drawn into the place after the line through a portal, keeping the conversation's own providers. A request waiting on
  // the user keeps the line with its card at the end, and a reply from before the turn began is not being written now.
  const [writingPlace, setWritingPlace] = useState<HTMLDivElement | null>(null)
  const newest = thread.messages.at(-1)
  const writingBelow = !replySettled && !replyRevealed && liveTurnFacts.stepped && thread.requests.length === 0 && newest?.role === 'assistant'
    && !(liveTurnFacts.startedAt !== undefined && Date.parse(newest.createdAt) < liveTurnFacts.startedAt) ? writingPlace : null

  const showEarlier = (): void => {
    const element = scroller.current
    if (element !== null) anchor.current = { height: element.scrollHeight, top: element.scrollTop }
    following.current = false
    const first = thread.messages[Math.max(0, start - TRANSCRIPT_PAGE)]
    firstRendered.current = first ? { threadId: thread.id, messageId: first.id } : null
    setLimit(current => current + TRANSCRIPT_PAGE)
  }

  /**
   * Asks the store for older history. The rows on screen and the first one kept stay, and the reader's place (the message
   * they are on, and where) holds them while it loads and as what arrives is shown above them (#214).
   */
  const loadEarlier = (): void => {
    const element = scroller.current
    following.current = false
    if (element !== null) reading.current = readingPlace(element, rows, thread.id)
    const oldest = thread.messages[0]
    // A press while an earlier one is still being answered waits on the same oldest message, one answer more.
    const asked = earlier.current?.threadId === thread.id ? earlier.current : null
    earlier.current = asked ? { ...asked, waiting: asked.waiting + 1 } : oldest ? { threadId: thread.id, oldestId: oldest.id, waiting: 1 } : null
    // Main widens its own window, which has moved on from the turns held here. It is brought back to the oldest message
    // drawn first, so what the press adds is above that message and not among the turns already on screen.
    const widen = (): Promise<unknown> => command({ type: 'load-earlier-messages', threadId: thread.id })
    if (heldAbove > 0 && oldest) void command({ type: 'load-earlier-messages', threadId: thread.id, throughMessageId: oldest.id }).then(widen)
    else void widen()
  }

  const empty = !thread.messages.length && !sending.length && !recovery.length && !showsActivity
  // A thread nothing has been sent to greets above its composer instead. Watcher's own conversation, a working,
  // failed, compacting, settled or archived thread, one with a request or older history to show, and one whose summary
  // counts messages not drawn yet keep the line in the transcript.
  const greets = empty && !queueHolds && greetingSlot !== undefined && !watcher && startView === null && thread.historyStatus !== 'loading' && thread.historyStatus !== 'error'
    && thread.status === 'idle' && !isThreadClosed(thread) && (thread.summary?.messageCount ?? 0) === 0
    && thread.compaction?.status !== 'running' && thread.requests.length === 0 && !thread.earlierAvailable
  useMark('greeting', greets && greetingSlot != null)
  return <div className="thread-transcript" data-room-backdrop="">
    {marks.length >= SCRUBBER_FEWEST ? <MessageScrubber marks={marks} scroller={scroller} content={content} moreAbove={hidden > 0 || thread.earlierAvailable === true || marksHeld}
      who={watcher ? 'Watcher' : row.provider} running={thread.status === 'running'} requests={thread.requests} onJump={jumpTo} onReaderWheel={onReaderInput} /> : null}
    <div className="thread-transcript__viewport" data-room-backdrop="" onWheel={watcher ? onMarginWheel : undefined}><div className="thread-workspace__transcript" data-room-backdrop="" ref={scroller} onScroll={onScroll} onWheel={onReaderInput} onTouchStart={onReaderInput}
      onPointerDown={onReaderInput} onKeyDown={onTranscriptKey} tabIndex={0} role="log" aria-live="off"
      aria-label={t`Thread transcript`} aria-busy={thread.historyStatus === 'loading'}>
      <div className="thread-transcript__content" data-room-backdrop="" ref={content}><OwnServerTurnContext.Provider value={ownServerTurns}><BrowserLinesContext.Provider value={browserStore}><SentSkillsContext.Provider value={sentSkills}><ThreadFolderContext.Provider value={folder}><StepPicturesThreadContext.Provider value={pictureThread}>
        {thread.historyStatus === 'loading' && <div className="thread-history-status" role="status">{t`Loading messages…`}</div>}
        {thread.historyStatus === 'error' && <div className="thread-history-status" role="alert"><span>{thread.historyError || t`Could not load this thread’s messages.`}</span><Button variant="ghost" disabled={state.globalLaneBusy || !row.connected} onClick={() => void command({ type: 'refresh' })}>{t`Retry loading messages`}</Button></div>}
        {hidden > 0
          ? <div className="thread-transcript__earlier"><Button variant="ghost" onClick={showEarlier}><Trans>Show earlier messages ({ph({ hidden: shownCount(hidden) })})</Trans></Button></div>
          /* Everything the window holds is on screen, and the thread store still has older messages. */
          : thread.earlierAvailable
            ? <div className="thread-transcript__earlier"><Button variant="ghost" onClick={loadEarlier}>{t`Show earlier messages`}</Button></div>
            : null}
        {/* Where this thread continues from, above its first message (ADR-0089; Owl only). */}
        {hidden === 0 && !thread.earlierAvailable ? <ContinuedFromNote thread={thread} state={state} command={command} /> : null}
        {startView && startNoteAtHead ? <ThreadStartNote view={startView} /> : null}
        {startView && startHandoverWaiting ? <StartHandoverCard key={thread.id} view={startView} createdAt={startView.start.at} /> : null}
        {thread.messages.length || showsActivity ? <ActivityBodyContext.Provider value={bodyHost}><ThreadStartContext.Provider value={startView ?? (thread.startedFrom && !watcher ? 'off' : null)}><ForkContext.Provider value={forkOptions}><CouncilAskContext.Provider value={councilAsk}><DelegationWorldProvider world={delegationWorld}><PeerCoordinationWorldProvider world={peerWorld}><DetachedRunStopContext.Provider value={stopDetachedRun}><ContinueLinksContext.Provider value={continueLinks}><HandoverFromContext.Provider value={handoverFrom}>
          <OverseenContext.Provider value={overseen}><MessageRowsContext.Provider value={rows}><MessageList messages={messages} provider={row.provider} running={thread.status === 'running'} notWriting={notWriting} revealedId={revealedId} sending={isSending} writingBelow={writingBelow} placement={placement} context={activity} streamText={streamText} threadId={thread.id} speaker={watcher ? 'watcher' : undefined}
          delegations={delegatedWork.size ? delegatedWork : undefined} peerExchanges={peerExchanges.size ? peerExchanges : undefined} receivedPeers={receivedPeers} hideCoordinationWakeUps={coordinationOn} backgroundWork={backgroundAgents} briefs={briefs} continuedIn={continuedIn?.size ? continuedIn : undefined} modelMoved={thread.modelMoved} /></MessageRowsContext.Provider></OverseenContext.Provider>
        </HandoverFromContext.Provider></ContinueLinksContext.Provider></DetachedRunStopContext.Provider></PeerCoordinationWorldProvider></DelegationWorldProvider></CouncilAskContext.Provider></ForkContext.Provider></ThreadStartContext.Provider></ActivityBodyContext.Provider>
          : thread.historyStatus === 'loading' ? <div className="thread-history-skeleton" aria-hidden="true"><i /><i /><i /></div>
            : thread.historyStatus === 'error' || !empty || greets || startView ? null
              : emptyNote != null && thread.status !== 'running' && thread.compaction?.status !== 'running' ? emptyNote
              : <div className="thread-workspace__empty"><MessageSquare size={26} strokeWidth={1.3} aria-hidden="true" /><h3>{thread.compaction?.status === 'running' ? t`Compacting the context.` : thread.status === 'running' ? t`The agent is working.` : t`What is next for this thread?`}</h3><p className="tt-paragraph">{thread.status === 'running' ? t`New messages will appear here.` : t`Write a prompt below to continue.`}</p></div>}
        {/* A prompt on its way sits where it will be read, and the working line under it counts from the press. */}
        {sending.map(({ item, status }) => <PendingMessage key={item.draftId} draftId={item.draftId} submission={item} status={status} row={row} state={state} command={command} store={store} />)}
        {/* Its opened steps read cut bodies whole from their host, as the rows above do. */}
        <ActivityBodyContext.Provider value={bodyHost}>
          <LiveActivity thread={thread} connected={row.connected} provider={row.provider} onDisclosure={onDisclosure} sendingSince={sendingSince} replySettled={replySettled} />
        </ActivityBodyContext.Provider>
        <div ref={setWritingPlace} className="thread-transcript__writing" />
        {recovery.map(item => <PendingMessage key={item.draftId} draftId={item.draftId} status={item.status} row={row} state={state} command={command} store={store} />)}
        {children}
      </StepPicturesThreadContext.Provider></ThreadFolderContext.Provider></SentSkillsContext.Provider></BrowserLinesContext.Provider></OwnServerTurnContext.Provider></div>
    </div></div>
    {greets && greetingSlot ? createPortal(<ThreadGreeting row={row} state={state} store={store} />, greetingSlot) : null}
    {/* A request's choices and text are never covered: while a card reaches the button's band, the button steps aside. */}
    {/* Add to prompt over words selected in a reply (ADR-0129; Owl only). */}
    {quoting ? <ReplyQuoteButton threadId={thread.id} scroller={scroller} onAdded={onQuoted} /> : null}
    {showJump ? <button ref={jump} type="button" className="thread-transcript__jump tt-focusable" data-unseen={unseen || undefined} title={unseen ? undefined : t`Jump to latest`} onClick={toEnd}
      aria-label={newCount > 0 ? plural(newCount, { one: 'Jump to # new message', other: 'Jump to # new messages' }) : undefined}>
      <ArrowDown size={16} aria-hidden="true" /><span className="thread-transcript__jump-word">{!unseen ? t`Jump to latest`
        : newCount > 0 ? plural(newCount, { one: '# new', other: '# new' }) : t`New messages`}</span>
    </button> : null}
  </div>
}
