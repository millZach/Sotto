import { t } from '@lingui/core/macro'

import type { AgentRequest } from '../../../../shared/agents'
import { EMPTY_SELECTION, isSkipped, requestMode, textOnly, type RequestAnswer, type RequestEntry } from './requestAnswers'

/** The words a receipt uses for an answer written in the user's own words, which Sotto never repeats. */
export const OWN_WORDS = 'in your own words'
/** The words a receipt uses for a question the user skipped. */
export const SKIPPED = 'skipped'
const plainLabel = (label: string): string => label.replace(/\s*\(recommended\)\s*$/iu, '')

/**
 * What the user chose on a request's card, in the card's own words: the permission choice, or the option labels, or
 * that they wrote their own answer. Never their text. Null when the card offered nothing it could name, such as a plain
 * question answered in the composer.
 */
export function chosenWords(request: AgentRequest, entry: Pick<RequestEntry, 'choice' | 'selections'>): string | null {
  const mode = requestMode(request)
  if (mode === 'permission') {
    if (entry.choice === null) return null
    const choices = request.permissionChoices
    if (choices) return choices.find(choice => choice.id === entry.choice)?.label ?? null
    return entry.choice === 'allow' ? t({ message: 'Allow', comment: 'Answers an agent’s permission request.' })
      : entry.choice === 'deny' ? t({ message: 'Deny', comment: 'Answers an agent’s permission request.' }) : null
  }
  if (mode === 'legacy-options') {
    const picked = entry.selections[request.id]?.optionIds[0] ?? entry.choice
    const option = request.options.find(item => item.id === picked)
    return option === undefined ? null : plainLabel(option.label)
  }
  if (mode !== 'structured') return null
  if (entry.choice === 'skip') return SKIPPED
  const labels: string[] = []
  let own = false, skipped = 0
  for (const question of request.questions ?? []) {
    const selection = entry.selections[question.id]
    if (selection === undefined) continue
    if (isSkipped(selection)) { skipped++; continue }
    for (const id of selection.optionIds) {
      const option = question.options.find(item => item.id === id)
      if (option !== undefined) labels.push(plainLabel(option.label))
    }
    if ((selection.other || textOnly(question)) && selection.text.trim() !== '') own = true
  }
  const chosen = labels.length === 0 ? own ? OWN_WORDS : null : own ? `${labels.join(', ')}, and ${OWN_WORDS}` : labels.join(', ')
  if (skipped === 0) return chosen
  // Questions skipped one at a time are counted after what was chosen (Zach's pick, November 6, 2026), and never named.
  if (chosen === null) return SKIPPED
  return t({ message: `${chosen}, and skipped ${skipped}`, comment: 'What the user answered on a card of several questions and how many they skipped, as in “Wait for the rewrite, and skipped 2”.' })
}

/**
 * How many choices the user made on a request's card: one for a permission's choice or a single option, each option
 * picked across its questions and one more for an answer of their own. Zero when the card offered nothing it could name.
 */
export function chosenCount(request: AgentRequest, entry: Pick<RequestEntry, 'choice' | 'selections'>): number {
  const mode = requestMode(request)
  if (mode !== 'structured') return chosenWords(request, entry) === null ? 0 : 1
  if (entry.choice === 'skip') return 0
  let count = 0
  for (const question of request.questions ?? []) {
    const selection = entry.selections[question.id]
    if (selection === undefined) continue
    count += selection.optionIds.filter(id => question.options.some(option => option.id === id)).length
    if ((selection.other || textOnly(question)) && selection.text.trim() !== '') count++
  }
  return count
}

/** The same words for an answer as it is sent: what the card's choice or selections were, read back from the answer itself. */
export function answerWords(request: AgentRequest, answer: RequestAnswer): string | null {
  const mode = requestMode(request)
  if (mode === 'permission') return chosenWords(request, { choice: answer.permissionChoice ?? (answer.approved === true ? 'allow' : answer.approved === false ? 'deny' : null), selections: {} })
  if (mode === 'legacy-options') return chosenWords(request, { choice: answer.answer, selections: {} })
  if (answer.skipped) return SKIPPED
  const selections = Object.fromEntries(Object.entries(answer.questionAnswers ?? {}).map(([id, given]) =>
    [id, { ...EMPTY_SELECTION, optionIds: given.optionIds, other: (given.text ?? '').trim() !== '', text: given.text ?? '', ...(given.skipped ? { skipped: true as const } : {}) }]))
  return chosenWords(request, { choice: null, selections })
}

/** How many choices an answer carries as it is sent, read back from the answer itself (`chosenCount`). */
export function answerCount(request: AgentRequest, answer: RequestAnswer): number {
  const mode = requestMode(request)
  if (mode !== 'structured') return answerWords(request, answer) === null ? 0 : 1
  if (answer.skipped) return 0
  const selections = Object.fromEntries(Object.entries(answer.questionAnswers ?? {}).map(([id, given]) =>
    [id, { ...EMPTY_SELECTION, optionIds: given.optionIds, other: (given.text ?? '').trim() !== '', text: given.text ?? '' }]))
  return chosenCount(request, { choice: null, selections })
}

const ANSWERED_KEPT = 200
interface Answered { readonly words: string | null; readonly sent: boolean; readonly gone: boolean; readonly count?: number | undefined }
/**
 * What this window sent for each request it answered, by thread and request, in the card's own words, and whether
 * main took the answer, from whichever place sent it: Watcher's conversation, the thread's own card, or its composer.
 * Only Sotto Owl with Watcher on notes anything, and it is held in memory for this window's life alone; nothing is
 * saved. A request answered anywhere else, or before a restart, is not here, and Watcher's line for it then says only
 * that it no longer waits. The window tells it each thread's requests as they arrive (`observe`), whether or not
 * Watcher is on screen: once an answered request has left its thread, one waiting again under the same ID, which a
 * provider may reuse, is a new request, and the earlier choice is forgotten rather than told of it.
 */
class AnsweredChoices {
  private readonly threads = new Map<string, Map<string, Answered>>()
  private size = 0
  private version = 0
  private readonly listeners = new Set<() => void>()
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  note(threadId: string, requestId: string, words: string | null, sent: boolean, count?: number): void {
    const thread = this.threads.get(threadId) ?? new Map<string, Answered>()
    const before = thread.get(requestId)
    const next: Answered = { words: words ?? before?.words ?? null, sent: sent || before?.sent === true, gone: false, count: count ?? before?.count }
    if (before !== undefined && before.words === next.words && before.sent === next.sent && before.count === next.count && !before.gone) return
    if (before === undefined) this.size++
    thread.set(requestId, next)
    this.threads.set(threadId, thread)
    while (this.size > ANSWERED_KEPT) this.dropOldest()
    this.changed()
  }
  /** Whether anything is kept for this thread, so the window tells only those threads' requests. */
  has(threadId: string): boolean { return this.threads.has(threadId) }
  mutationVersion(): number { return this.version }
  /** Observe the current live requests for every tracked thread present in `threads` or removed since `previousThreads`. */
  observeThreads(
    threads: readonly { readonly id: string; readonly requests: readonly { readonly id: string }[] }[],
    previousThreads: readonly { readonly id: string }[] = [],
  ): void {
    if (this.threads.size === 0) return
    const liveByThread = new Map<string, readonly { readonly id: string }[]>()
    for (const thread of threads) {
      if (this.threads.has(thread.id)) {
        liveByThread.set(thread.id, thread.requests)
        if (liveByThread.size === this.threads.size) break
      }
    }
    const hasUnmatched = liveByThread.size < this.threads.size
    for (const [threadId, live] of liveByThread) this.observe(threadId, live)
    if (hasUnmatched) {
      for (const thread of previousThreads) {
        if (this.threads.has(thread.id) && !liveByThread.has(thread.id)) this.observe(thread.id, [])
      }
    }
  }
  /**
   * A thread's requests as they now stand. One that has left is marked so; one that waits again after it left is a new
   * request under a reused ID, and what was sent for the earlier one is forgotten.
   */
  observe(threadId: string, live: readonly { readonly id: string }[]): void {
    const thread = this.threads.get(threadId)
    if (!thread) return
    let changed = false
    for (const [requestId, answered] of thread) {
      const waiting = live.some(request => request.id === requestId)
      if (!waiting && !answered.gone) thread.set(requestId, { ...answered, gone: true })
      else if (waiting && answered.gone) { thread.delete(requestId); this.size--; changed = true }
    }
    if (thread.size === 0) this.threads.delete(threadId)
    if (changed) this.changed()
  }
  /** The words of an answer main took from this window; null when this window did not send one. */
  sent(threadId: string, requestId: string): string | null | undefined {
    const answered = this.threads.get(threadId)?.get(requestId)
    return answered?.sent ? answered.words : undefined
  }
  /** How many choices that answer carried, where the place that sent it counted them. */
  choices(threadId: string, requestId: string): number | undefined {
    const answered = this.threads.get(threadId)?.get(requestId)
    return answered?.sent ? answered.count : undefined
  }
  clear(): void { this.threads.clear(); this.size = 0; this.version += 1 }
  private dropOldest(): void {
    const [threadId, thread] = this.threads.entries().next().value!
    thread.delete(thread.keys().next().value!)
    this.size--
    if (thread.size === 0) this.threads.delete(threadId)
  }
  private changed(): void { this.version += 1; for (const listener of [...this.listeners]) listener() }
}
export const answeredChoices = new AnsweredChoices()
