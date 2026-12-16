import type { WatcherPhoneOrigin } from '../../shared/watcherPhone'
import type { AgentCommand, AgentHostSnapshot, AgentSpeed, AgentThread } from '../../shared/agents'
import { isThreadTurnRunning } from '../../shared/threadActivity'
import type { WatcherNextTurnOptions } from '../../shared/watcherRoom'
import type { AgentHostCommand } from './host'
import type { WatcherEvent } from '../../shared/watcherNews'
import type { CheckpointObservation, PullRequestObservation } from './watcherEvidence'
import type { HiddenWakeUpOutcome } from './hiddenWakeUp'
import type { HostThreadsChange } from './control'

/**
 * Claude can follow a watched thread's log without launching a CLI and its tools. Keep Watcher itself, live sessions
 * and unfinished work. A send or queue can still start a session independently of the watch (ADR-0038).
 */
export function watchNeedsSession(thread: AgentThread | undefined, watcherId: string | undefined): boolean {
  return thread?.providerId !== 'claude' || thread.id === watcherId || thread.providerSessionOpen === true
    || isThreadTurnRunning(thread) || thread.requests.length > 0 || !!thread.backgroundWork || !!thread.monitoring?.length
}

/** Main-owned capability. This object never crosses IPC or a socket. */
export interface WatcherCommandOrigin {
  readonly phoneOrigin?: WatcherPhoneOrigin
  readonly operationId?: string
  /** The user's explicit phone card answer; its private writer guard is not automation. */
  readonly userAnswer?: true
  /** Setup the user asked for in Watcher's room, such as its model or permissions; it is not automation either. */
  readonly userSetup?: true
  /** Watcher creation keeps a speed already validated or saved by its room. */
  readonly keptSpeed?: true
  readonly guard: () => void
}
export type WatcherCommand = Extract<AgentCommand, { type: 'create-thread' | 'manual-send' | 'queue-followup' | 'steer' | 'interrupt' | 'settle-thread' }>
export interface WatcherControlHooks {
  userCommand(command: AgentCommand, threadId: string | undefined, answersQuestion: boolean): void
  /**
   * An answer to a card on this computer's thread is going, from the user or from Sotto sending a prototype's question
   * back, so the card's closing says who answered (October 24, 2026). Never the answer's words. The undo is called when the
   * answer did not go.
   */
  requestAnswering?(threadId: string, requestId: string, by: 'user' | 'sotto'): () => void
  /** Whether an answer names a card of Watcher's own question (#2228), which no provider holds. */
  ownQuestion?(threadId: string, requestId: string): boolean
  /** The user's answer on such a card, from this window or a phone: null when it went, else what to tell the user. */
  answerOwnQuestion?(threadId: string, answer: Extract<AgentCommand, { type: 'answer' }>): Promise<string | null>
  beforeDispatch(command: AgentHostCommand, draftId: string | undefined, origin?: WatcherCommandOrigin): AgentHostCommand
  /** A provider accepted the persisted action, or could have written it. Never called for an unsaved intent. */
  dispatched?(command: AgentHostCommand): void
  /** Clear unproven native-write candidates when an intent or dispatch definitively fails. */
  dispatchAborted?(command: AgentHostCommand): void
  /** Whether the last message sent to Watcher's thread was one of Sotto's wake-ups; undefined when this run sent it none. */
  lastSendWasWakeUp?(threadId: string): boolean | undefined
  /**
   * `knownUserMessages` holds the messages Sotto itself queued or delivered: only asked of a head that may be a takeover.
   * `changed` says what an accept of thread changes changed in the host snapshot, so the pass reads only that and what
   * Watcher's own record names (#925 step 5); without it, the pass reads every thread.
   */
  observe(snapshot: AgentHostSnapshot, knownUserMessages: Pick<ReadonlySet<string>, 'has'>, changed?: HostThreadsChange): void
  /** These operations' queued items failed to send. Their items may already be gone, so this is the only word of it. */
  queueFailed?(operationIds: ReadonlySet<string>): void
  guardOperation(operationId: string): void
  preserveUserQueue(threadId: string): boolean
  /** The turn Watcher's own stop interrupted in this thread on this computer, while it may still be ending. */
  stoppedTurn?(threadId: string): string | undefined
  watchedThreadIds?(): string[]
  /** Watcher and its watched threads here. The coordinator keeps observing each, even when Claude can follow its log alone. */
  liveThreadIds?(): string[]
  /** Whether Watcher started this thread. */
  startedByWatcher?(hostId: string, threadId: string): boolean
  /** Whether each queued event may still go, answered in one pass that reads the snapshot and the record once. */
  wakeDueAll?(events: readonly WatcherEvent[]): boolean[]
  wakeReady?(): boolean
  /**
   * A desktop chip's change to Watcher's model, effort or speed, kept for Watcher's next turn while it works (watcher.ts).
   * True when kept; `validate` throws the refusal of a choice that cannot be kept.
   */
  keepForNextTurnFromChip?(command: { readonly threadId: string; readonly modelId?: string | undefined; readonly reasoningEffort?: string | undefined
    readonly speed?: AgentSpeed | null | undefined; readonly fastMode?: boolean | undefined }, validate: (wanted: WatcherNextTurnOptions) => void): boolean
  /** Whether this thread's queue waits for Watcher's kept choice to go first. */
  holdsQueue?(threadId: string): boolean
  /**
   * Whether Watcher's provider is limited or failing, so what is queued for Watcher's own thread waits (#2234): the user's
   * message waits for the reset and goes first. A restart note never waits for it.
   */
  holdsWatcherQueue?(threadId: string): boolean
  /** Watcher's hidden wake-up left its queue with this outcome, holding these events (hiddenWakeUp.ts). */
  wakeUpSettled?(events: readonly WatcherEvent[], outcome: HiddenWakeUpOutcome): void
  pullRequestObserved?(read: PullRequestObservation): void
  /**
   * What Sotto adds to a wake-up's news as it goes (#1190): the start of a finished turn's reply and what a pull request
   * now says, read once for the whole note from the threads as they stand. Never saved with the news.
   */
  newsDetail?(): (event: WatcherEvent) => string | undefined
  /** How long a finish held for its work was held before it went by itself, while its thread sits idle (#1263). */
  newsHeld?(): (event: WatcherEvent) => number | undefined
  /** What a wake-up's note adds after Watcher's conversation was compacted, until Watcher reads its state back (#1189). */
  stateNote?(): string | undefined
  /** Keep local history changed: Watcher's kept words follow it at once (#1189). */
  privacyChanged?(): Promise<void>
  restoreCheckpoint?(read: CheckpointObservation): void
  checkpointObserved?(read: CheckpointObservation): void
}
