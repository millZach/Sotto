import { z } from 'zod'
import { readyToMergeSchema, TELL_WATCHER_WORDS_BYTES_MAX } from './tellWatcher'
import { WATCHER_QUESTION_LABEL_MAX, WATCHER_QUESTION_WORDS_MAX } from './watcherQuestions'
import { watcherThreadTargetSchema } from './watcher'

/** How long news that needs an answer at once waits for more: a question, a permission request or a failure. */
export const WATCHER_BATCH_MS = 2_000
export const WATCHER_BATCH_MAX_MS = 5_000
/**
 * How long ordinary news waits for more (#1190): a turn's end, work settled, a pull request's change and quiet. It goes
 * this long after the last of it, and never later than WATCHER_ORDINARY_BATCH_MAX_MS after the first, so news that comes
 * close together reaches Watcher as one wake-up.
 */
export const WATCHER_ORDINARY_BATCH_MS = 20_000
export const WATCHER_ORDINARY_BATCH_MAX_MS = 60_000
/** The kinds that keep the short batch: the user's answer, a failure, a send that may not have gone, a thread's own message or its READY TO MERGE. */
export const WATCHER_URGENT_KINDS: ReadonlySet<string> = new Set(['needs-user', 'turn-failed', 'taken-over', 'delivery-changed', 'thread-told', 'thread-ready', 'user-answered'])
/**
 * The kinds that never wake Watcher by themselves and ride with the next news that does (#2226, Zach's pick on November 5,
 * 2026): a card that no longer waits on the user, a swarm's progress, threads Sotto restarted and a move that ended. None
 * asks anything of Watcher; a watched thread's turn that ends after it wakes Watcher as usual.
 */
export const WATCHER_RIDING_KINDS: ReadonlySet<string> = new Set(['request-closed', 'swarm-progress', 'threads-restarted', 'thread-moved'])
/** How much of a finished turn's reply its news carries (#1190), so Watcher need not read the thread for it. */
export const WATCHER_NEWS_REPLY_CHARS = 500
export const WATCHER_NEWS_BYTES_MAX = 16 * 1_024
export const WATCHER_NEWS_TARGETS_MAX = 50

/**
 * Text-free observed identities. A request reference is the thread's own request: the user answers it on that thread's
 * card, which Watcher's pane shows under the wake-up's reply as well (ADR-0073), and never through Watcher.
 * `work-settled` comes once per turn that finished with background work or monitoring still running, when that reaches zero.
 * `delegatedThreadId` names the thread a watched thread delegated to whose request card this is: Watcher watches the
 * delegating thread, and hears of the card as that thread's news (#1190). A prototype has no news of its own (ADR-0108,
 * November 6, 2026): the question card that links it is `needs-user`. `request-closed` comes once when a card Watcher was
 * told of no longer waits on the user (October 24, 2026), with `answeredByUser` when Sotto saw the
 * user answer that card, or `endedWithoutAnswer` when it did not and the thread's turn had ended too (#2230). They carry
 * none of the answer, and approve nothing. `threads-restarted` comes once for each thread
 * Sotto restarted when the usage limit that stopped it reset (ADR-0144), `restartedBy` naming that provider, watched or not:
 * a thread no request watches carries `WATCHER_UNWATCHED_REQUEST_ID`, which no request has. It approves nothing either.
 * `thread-moved` comes once for each move the user made of a thread to another machine (#1178) as it ends, watched or not:
 * `moveOutcome` says whether it moved (`movedTo` continues it on `machine` and this one is settled), stayed here after the
 * new thread's first turn did not finish, was given back before any thread was made there, or was kept here when the user
 * called it off with Keep it here. Sotto runs moves, not Watcher.
 * `thread-told` comes once for each message a thread sent with `tell_watcher` (ADR-0073, amendment of November 2, 2026),
 * watched or not. `told` carries the worker's words, labelled as theirs, and the user's own last message in that thread
 * as Sotto's record has it. `opened` says that message names Watcher and Sotto opened the request `requestId` names for
 * this one turn, to start threads and send and nothing else; otherwise the news grants nothing. These words are the only
 * ones an event keeps, so a restart cannot lose a message the thread was told got through.
 * `thread-ready` comes once for each READY TO MERGE a thread sent with `ready_to_merge` (#2229), watched or not: `ready`
 * names the pull request and the head the worker says is ready, and nothing of the worker's words. It is saved the way
 * `thread-told` is, since nothing else holds it. It grants nothing: whose turn it is to merge stays Watcher's call.
 * `at-rest` is the idle clock's (#2307, #1152): a watched thread that has been at rest for twenty minutes since its last
 * progress, its turn ended with its work settled or waiting only on the user's card, and again every twenty minutes while
 * it stays at rest (Zach's pick on November 13, 2026). `revision` names the idle stretch, which progress ends. It approves
 * nothing.
 * `user-answered` comes once for each answer the user gave on a card of Watcher's own question (#2228, ADR-0073, amendment
 * of November 5, 2026): `answered` carries the question and the user's choice, which are theirs, under the thread a settle
 * question names, or Watcher's own thread; or `skipped` and no choice, when the user pressed Skip and gave no answer
 * (#2477). It is saved with the told words, since nothing else holds the choice for Watcher.
 * `watch-ended` comes once when the user settled a watched thread, or its project, and so ended Watcher's watch on it
 * (ADR-0073, amendment of December 5, 2026). `openPullRequests` names the thread's pull requests still open then, none of
 * them in the merge train without the watch. A settle Watcher made itself is not news. It wakes Watcher by itself only when a
 * pull request was open, and otherwise rides with the next news; it carries `WATCHER_UNWATCHED_REQUEST_ID`, since no
 * request watches the thread now. It approves nothing.
 */
export const watcherEventSchema = z.object({
  id: z.string().max(512), kind: z.enum(['turn-finished', 'needs-user', 'turn-failed', 'quiet', 'taken-over', 'delivery-changed', 'evidence-changed', 'work-settled',
    'request-closed', 'threads-restarted', 'thread-moved', 'swarm-progress', 'thread-told', 'thread-ready', 'user-answered', 'at-rest', 'watch-ended']),
  requestId: z.uuid(), target: watcherThreadTargetSchema, generation: z.number().int().nonnegative(),
  observedAt: z.iso.datetime(), turnId: z.string().max(512).optional(),
  requestCardId: z.string().max(512).optional(), requestCardKind: z.enum(['question', 'permission']).optional(),
  revision: z.string().max(512).optional(), operationId: z.uuid().optional(),
  backgroundWorkCount: z.number().int().nonnegative().optional(), evidenceIds: z.array(z.string().max(512)).max(100).optional(),
  delegatedThreadId: z.string().max(512).optional(), answeredByUser: z.literal(true).optional(), endedWithoutAnswer: z.literal(true).optional(),
  swarm: z.object({ id: z.uuid(), count: z.number().int().positive(), done: z.number().int().nonnegative(), failed: z.number().int().nonnegative(), queued: z.number().int().nonnegative() }).strict().optional(),
  restartedBy: z.string().min(1).max(64).optional(),
  /**
   * Why Sotto restarted a `threads-restarted` thread other than a limit's reset (#2234): its last turn stopped with work
   * left, or Sotto closed while it worked and its resume note went (ADR-0076).
   */
  restartCause: z.enum(['work-left', 'resumed']).optional(),
  moveId: z.uuid().optional(), movedTo: watcherThreadTargetSchema.optional(), moveOutcome: z.enum(['moved', 'stayed', 'given-back', 'kept']).optional(), machine: z.string().min(1).max(200).optional(),
  told: z.object({ words: z.string().min(1).max(TELL_WATCHER_WORDS_BYTES_MAX), userWords: z.string().min(1).max(TELL_WATCHER_WORDS_BYTES_MAX).optional(),
    userWordsCut: z.literal(true).optional(), opened: z.boolean() }).strict().optional(),
  ready: readyToMergeSchema.optional(),
  openPullRequests: z.array(z.number().int().positive()).max(20).optional(),
  answered: z.object({ questionId: z.uuid(), question: z.string().min(1).max(WATCHER_QUESTION_WORDS_MAX), choice: z.string().min(1).max(WATCHER_QUESTION_LABEL_MAX).optional(),
    skipped: z.literal(true).optional(), settle: z.literal(true).optional(), opened: z.literal(true).optional() }).strict()
    .refine(answered => (answered.choice === undefined) === (answered.skipped === true), 'An answer names a choice or says it was skipped.').optional(),
}).strict()
/** The request a `threads-restarted` event names for a thread no request watches: the nil UUID, which no request has. */
export const WATCHER_UNWATCHED_REQUEST_ID = '00000000-0000-0000-0000-000000000000'
export const watcherNewsSchema = z.object({ source: z.literal('watcher'), watcher: watcherThreadTargetSchema,
  events: z.array(watcherEventSchema).max(400), omitted: z.number().int().nonnegative().default(0) }).strict()
export type WatcherEvent = z.infer<typeof watcherEventSchema>
export type WatcherNews = z.infer<typeof watcherNewsSchema>
