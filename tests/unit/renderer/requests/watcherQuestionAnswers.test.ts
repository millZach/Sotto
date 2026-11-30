import { describe, expect, it } from 'vitest'
import { RequestAnswerStore, type SubmitOutcome } from '../../../../src/renderer/src/agents/requests/requestAnswers'
import { watcherQuestionRequestId, WATCHER_QUESTION_FIELD, type WatcherQuestion } from '../../../../src/shared/watcherQuestions'
import { deferred } from '../../../fixtures/deferred'

/**
 * Watcher's own questions live in its room, never in its thread's requests, so every agent state, which prunes each
 * thread's answers against that thread's requests, must leave them be. The room's list is what forgets them.
 */
describe('answers to Watcher’s own questions', () => {
  const WATCHER = 'watcher-thread'
  const asked = (id: string, state: WatcherQuestion['state'] = 'open'): Pick<WatcherQuestion, 'id' | 'watcherThreadId' | 'state'> => ({ id, watcherThreadId: WATCHER, state })
  const first = asked('3f1a6c2e-5b7d-4e8f-9a0b-1c2d3e4f5a6b'), second = asked('4e2b7d3f-6c8e-4f9a-8b1c-2d3e4f5a6b7c')
  const choice = { optionIds: ['choice-1'], other: false, text: '' }

  it('keeps the user’s choice through every agent state, which holds no request of Watcher’s', () => {
    const store = new RequestAnswerStore(() => undefined)
    const requestId = watcherQuestionRequestId(first.id)
    store.select(WATCHER, requestId, WATCHER_QUESTION_FIELD, choice)
    // A worked request of the Watcher thread's own is still forgotten as before.
    store.select(WATCHER, 'provider-question', 'q', choice)
    for (let broadcast = 0; broadcast < 3; broadcast++) store.prune(WATCHER, [])
    expect(store.get(WATCHER, requestId).selections[WATCHER_QUESTION_FIELD]).toEqual(choice)
    expect(store.get(WATCHER, 'provider-question').selections).toEqual({})
  })

  it('keeps an answer that is sending through an agent state, so it lands as sent', async () => {
    const store = new RequestAnswerStore(() => undefined)
    const requestId = watcherQuestionRequestId(first.id)
    store.select(WATCHER, requestId, WATCHER_QUESTION_FIELD, choice)
    const reply = deferred<SubmitOutcome>()
    const submitted = store.submit(WATCHER, requestId, null, () => reply.promise)
    expect(store.get(WATCHER, requestId).phase).toBe('sending')
    store.prune(WATCHER, [])
    expect(store.get(WATCHER, requestId)).toMatchObject({ phase: 'sending', selections: { [WATCHER_QUESTION_FIELD]: choice } })
    reply.resolve({ error: null })
    await submitted
    expect(store.get(WATCHER, requestId).phase).toBe('sent')
  })

  it('forgets answers to questions the room no longer holds open, and keeps the open ones', () => {
    const store = new RequestAnswerStore(() => undefined)
    store.select(WATCHER, watcherQuestionRequestId(first.id), WATCHER_QUESTION_FIELD, choice)
    store.select(WATCHER, watcherQuestionRequestId(second.id), WATCHER_QUESTION_FIELD, choice)
    store.select('earlier-watcher', watcherQuestionRequestId('5c3d8e4a-7d9f-4a0b-9c2d-3e4f5a6b7c8d'), WATCHER_QUESTION_FIELD, choice)
    store.select(WATCHER, 'provider-question', 'q', choice)
    store.pruneWatcherQuestions([asked(first.id, 'answered'), second])
    expect(store.get(WATCHER, watcherQuestionRequestId(first.id)).selections).toEqual({})
    expect(store.get(WATCHER, watcherQuestionRequestId(second.id)).selections[WATCHER_QUESTION_FIELD]).toEqual(choice)
    expect(store.get('earlier-watcher', watcherQuestionRequestId('5c3d8e4a-7d9f-4a0b-9c2d-3e4f5a6b7c8d')).selections).toEqual({})
    // The room says nothing of a thread's own requests.
    expect(store.get(WATCHER, 'provider-question').selections.q).toEqual(choice)
    store.pruneWatcherQuestions([asked(second.id, 'skipped')])
    expect(store.get(WATCHER, watcherQuestionRequestId(second.id)).selections).toEqual({})
  })
})
