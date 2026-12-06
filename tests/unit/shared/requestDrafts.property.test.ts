// @vitest-environment node
/**
 * Deterministic property tests for `src/shared/requestDrafts.ts`.
 *
 * Targets historical bug classes in answer draft validation (`c69b8455c`,
 * `430c17558`) and secret answer word stripping (`#2153`, `ec34ebd60`, `56884fe61`).
 */
import { describe, expect, it } from 'vitest'
import { providerIdSchema } from '../../../src/shared/agents'
import {
  requestDraftSchema,
  withoutSecretWords,
  type QuestionSelection,
  type RequestDraft,
  type RequestDraftTarget,
} from '../../../src/shared/requestDrafts'
import { UNICODE_TOKENS } from './activityGenerators'
import { assertProperty, type SeededRng } from './seededProperty'

const PROVIDERS = providerIdSchema.options

const INVALID_DRAFT_MUTATIONS = [
  'duplicate-question-id',
  'duplicate-option-id',
  'unknown-question-selection',
  'unavailable-question-selection',
  'duplicate-selected-option',
  'unknown-selected-option',
  'single-select-two-options',
  'single-select-option-and-other',
  'disallowed-free-text-other',
  'disallowed-free-text-words',
  'skipped-false',
  'skipped-non-skippable',
  'skipped-with-option',
  'skipped-with-other',
  'skipped-with-text',
] as const
type InvalidDraftMutation = (typeof INVALID_DRAFT_MUTATIONS)[number]

type Question = RequestDraftTarget['questions'][number]

function makeQuestion(
  rng: SeededRng,
  id: string,
  overrides: {
    readonly multiSelect?: boolean
    readonly allowFreeText?: boolean
    readonly skippable?: boolean
    readonly secret?: boolean
    readonly unavailableReason?: string
  } = {},
): Question {
  const optionCount = rng.int(2, 4)
  const options = Array.from({ length: optionCount }, (_, index) => ({
    id: `${id}-opt-${index}`,
    label: `Option ${index}`,
  }))
  const multiSelect = overrides.multiSelect ?? rng.bool()
  const allowFreeText = overrides.allowFreeText ?? rng.bool()
  const skippable = overrides.skippable ?? rng.bool(0.4)
  const secret = overrides.secret ?? rng.bool(0.35)
  return {
    id,
    question: `Question ${id}?`,
    multiSelect,
    allowFreeText,
    options,
    ...(skippable ? { skippable: true } : {}),
    ...(secret ? { secret: true } : {}),
    ...(overrides.unavailableReason !== undefined ? { unavailableReason: overrides.unavailableReason } : {}),
  }
}

function makeValidSelection(rng: SeededRng, question: Question): QuestionSelection {
  if (question.skippable === true && rng.bool(0.3)) {
    return { optionIds: [], other: false, text: '', skipped: true }
  }
  const availableIds = question.options.map(option => option.id)
  if (!question.multiSelect) {
    if (question.allowFreeText && rng.bool(0.45)) {
      return { optionIds: [], other: true, text: rng.stringFrom(UNICODE_TOKENS, 1, 16) }
    }
    const chosen = rng.bool(0.8) ? [rng.pick(availableIds)] : []
    return {
      optionIds: chosen,
      other: false,
      text: question.allowFreeText && rng.bool(0.3) ? rng.stringFrom(UNICODE_TOKENS, 0, 12) : '',
    }
  }
  const chosen = rng.shuffle(availableIds).slice(0, rng.int(0, availableIds.length))
  const other = question.allowFreeText && rng.bool(0.4)
  const text = question.allowFreeText && (other || rng.bool(0.4)) ? rng.stringFrom(UNICODE_TOKENS, 0, 16) : ''
  return { optionIds: chosen, other, text }
}

function makeValidDraft(rng: SeededRng, questions: RequestDraftTarget['questions']): RequestDraft {
  const selections: Record<string, QuestionSelection> = {}
  for (const question of questions) {
    if (question.unavailableReason !== undefined) continue
    if (rng.bool(0.85)) selections[question.id] = makeValidSelection(rng, question)
  }
  return {
    target: {
      kind: rng.pick(['thread', 'personal'] as const),
      ownerId: `owner-${rng.int(1, 9)}`,
      providerId: rng.pick(PROVIDERS),
      requestId: `req-${rng.int(1, 50)}`,
      questions,
    },
    revision: rng.int(1, 50),
    selections,
    held: rng.bool(),
    ...(rng.bool(0.3) ? { decisionId: `dec-${rng.int(1, 20)}` } : {}),
  }
}

describe('answer draft property tests', () => {
  it('accepts valid multi-question answer drafts and rejects every superRefine violation including Skip rules (c69b8455c, 430c17558)', () => {
    interface ValidationCase {
      readonly mutation: InvalidDraftMutation
      readonly validDraft: RequestDraft
      readonly invalidDraft: unknown
    }

    const seenMutations = new Set<InvalidDraftMutation>()

    assertProperty<ValidationCase>({
      name: 'requestDraftSchema superRefine acceptance and all 15 rejection branches',
      seed: 0x430c_1755,
      trials: 160,
      generate: (rng) => {
        const mutation = seenMutations.size < INVALID_DRAFT_MUTATIONS.length
          ? INVALID_DRAFT_MUTATIONS[seenMutations.size]!
          : rng.pick(INVALID_DRAFT_MUTATIONS)
        seenMutations.add(mutation)

        // Build a diverse valid card with guaranteed questions suitable for each mutation.
        const qSingleNoFree = makeQuestion(rng, 'q-single', { multiSelect: false, allowFreeText: false, skippable: false })
        const qSingleFree = makeQuestion(rng, 'q-free', { multiSelect: false, allowFreeText: true, skippable: true })
        const qMulti = makeQuestion(rng, 'q-multi', { multiSelect: true, allowFreeText: true, skippable: true })
        const qUnavailable = makeQuestion(rng, 'q-unavail', { unavailableReason: 'Unsupported on this host' })
        const questions: RequestDraftTarget['questions'] = [qSingleNoFree, qSingleFree, qMulti, qUnavailable]
        const validDraft = makeValidDraft(rng, questions)

        const clone = structuredClone(validDraft)
        switch (mutation) {
          case 'duplicate-question-id':
            clone.target.questions.push({ ...clone.target.questions[0]! })
            break
          case 'duplicate-option-id':
            clone.target.questions[0]!.options.push({ ...clone.target.questions[0]!.options[0]! })
            break
          case 'unknown-question-selection':
            clone.selections['q-does-not-exist'] = { optionIds: [], other: false, text: '' }
            break
          case 'unavailable-question-selection':
            clone.selections[qUnavailable.id] = { optionIds: [], other: false, text: '' }
            break
          case 'duplicate-selected-option':
            clone.selections[qMulti.id] = {
              optionIds: [qMulti.options[0]!.id, qMulti.options[0]!.id],
              other: false,
              text: '',
            }
            break
          case 'unknown-selected-option':
            // Use a real option ID from a sibling question so a global-option-ID validator fails.
            clone.selections[qMulti.id] = { optionIds: [qSingleFree.options[0]!.id], other: false, text: '' }
            break
          case 'single-select-two-options':
            clone.selections[qSingleNoFree.id] = {
              optionIds: [qSingleNoFree.options[0]!.id, qSingleNoFree.options[1]!.id],
              other: false,
              text: '',
            }
            break
          case 'single-select-option-and-other':
            clone.selections[qSingleFree.id] = {
              optionIds: [qSingleFree.options[0]!.id],
              other: true,
              text: 'extra',
            }
            break
          case 'disallowed-free-text-other':
            clone.selections[qSingleNoFree.id] = { optionIds: [], other: true, text: '' }
            break
          case 'disallowed-free-text-words':
            clone.selections[qSingleNoFree.id] = { optionIds: [], other: false, text: 'typed' }
            break
          case 'skipped-false':
            clone.selections[qSingleFree.id] = { optionIds: [], other: false, text: '', skipped: false as unknown as true }
            break
          case 'skipped-non-skippable':
            clone.selections[qSingleNoFree.id] = { optionIds: [], other: false, text: '', skipped: true }
            break
          case 'skipped-with-option':
            clone.selections[qSingleFree.id] = { optionIds: [qSingleFree.options[0]!.id], other: false, text: '', skipped: true }
            break
          case 'skipped-with-other':
            clone.selections[qSingleFree.id] = { optionIds: [], other: true, text: '', skipped: true }
            break
          case 'skipped-with-text':
            clone.selections[qSingleFree.id] = { optionIds: [], other: false, text: 'note', skipped: true }
            break
        }
        return { mutation, validDraft, invalidDraft: clone }
      },
      check: ({ mutation, validDraft, invalidDraft }) => {
        const parsedValid = requestDraftSchema.safeParse(validDraft)
        expect(parsedValid.success, `valid before ${mutation}`).toBe(true)
        if (parsedValid.success) {
          for (const [qId, sel] of Object.entries(validDraft.selections)) {
            expect(parsedValid.data.selections[qId]?.skipped).toBe(sel.skipped)
          }
        }
        expect(requestDraftSchema.safeParse(invalidDraft).success, `invalid ${mutation}`).toBe(false)
      },
    })
    expect(seenMutations.size).toBe(INVALID_DRAFT_MUTATIONS.length)
  })

  it('clears every secret answer’s words without mutating caller state, preserving choices, non-secrets, identity, and schema validity (#2153, ec34ebd60, 56884fe61)', () => {
    interface SecretStripCase {
      readonly draft: RequestDraft
      readonly expectChanged: boolean
    }

    let changedSeen = 0
    let unchangedSeen = 0

    assertProperty<SecretStripCase>({
      name: 'withoutSecretWords secret stripping, non-secret preservation, immutability, and idempotence',
      seed: 0x2153_5688,
      trials: 140,
      generate: (rng) => {
        const count = rng.int(1, 5)
        const forceNoSecretText = rng.bool(0.3)
        const questions = Array.from({ length: count }, (_, index) =>
          makeQuestion(rng, `q-${index}`, {
            allowFreeText: true,
            secret: rng.bool(0.5),
            skippable: rng.bool(0.3),
          }),
        )
        const selections: Record<string, QuestionSelection> = {}
        let expectChanged = false
        for (const question of questions) {
          if (rng.bool(0.15)) continue
          const base = makeValidSelection(rng, question)
          if (base.skipped) {
            selections[question.id] = base
            continue
          }
          const secretText = question.secret === true
            ? (forceNoSecretText ? '' : rng.stringFrom(UNICODE_TOKENS, 1, 20))
            : rng.stringFrom(UNICODE_TOKENS, 0, 20)
          selections[question.id] = { ...base, text: secretText }
          if (question.secret === true && secretText.length > 0) expectChanged = true
        }
        const draft: RequestDraft = {
          target: {
            kind: 'thread',
            ownerId: 'thread-1',
            providerId: rng.pick(PROVIDERS),
            requestId: 'req-1',
            questions,
          },
          revision: 1,
          selections,
          held: false,
        }
        return { draft, expectChanged }
      },
      check: ({ draft, expectChanged }) => {
        const beforeSnapshot = structuredClone(draft.selections)
        const stripped = withoutSecretWords(draft.target.questions, draft.selections)

        // Caller's original selections object and nested entries are never mutated in place.
        expect(draft.selections).toEqual(beforeSnapshot)

        if (!expectChanged) {
          unchangedSeen++
          expect(stripped).toBe(draft.selections)
        } else {
          changedSeen++
          expect(stripped).not.toBe(draft.selections)
        }

        // Every secret question's text is empty while optionIds/other/skipped remain intact;
        // every non-secret question's selection stays completely verbatim.
        for (const question of draft.target.questions) {
          const original = draft.selections[question.id]
          const kept = stripped[question.id]
          if (!original) {
            expect(kept).toBeUndefined()
            continue
          }
          if (question.secret === true) {
            expect(kept).toEqual({ ...original, text: '' })
          } else {
            expect(kept).toEqual(original)
          }
        }

        // Idempotent and referentially stable on second call.
        expect(withoutSecretWords(draft.target.questions, stripped)).toBe(stripped)
        // Stripped draft still passes full requestDraftSchema validation.
        expect(requestDraftSchema.safeParse({ ...draft, selections: stripped }).success).toBe(true)

        // Main merges `[...draft.target.questions, ...liveQuestions]` (`src/main/agents/requestDrafts.ts`),
        // so an unmarked copy and a `secret: true` copy of the same question ID must strip in either order.
        const unmarkedDraftQuestions = draft.target.questions.map(question => {
          const copy = { ...question }
          delete copy.secret
          return copy
        })
        expect(withoutSecretWords([...unmarkedDraftQuestions, ...draft.target.questions], draft.selections)).toEqual(stripped)
        expect(withoutSecretWords([...draft.target.questions, ...unmarkedDraftQuestions], draft.selections)).toEqual(stripped)
      },
    })
    expect(changedSeen).toBeGreaterThan(0)
    expect(unchangedSeen).toBeGreaterThan(0)
  })
})
