// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { BROKEN_SURROGATE_RE } from './activityGenerators'
import { assertProperty, createRng, shrinkArray, shrinkString } from './seededProperty'

describe('seededProperty', () => {
  it('reproduces identical sequences for the same seed', () => {
    const sample = (seed: number) => {
      const rng = createRng(seed)
      return [
        rng.int(0, 1000),
        rng.bool(0.3),
        rng.pick(['alpha', 'beta', 'gamma'] as const),
        rng.shuffle([1, 2, 3, 4, 5]),
        rng.stringFrom(['a', '😀', '\n'] as const, 4, 10),
      ]
    }
    expect(sample(0x50770)).toEqual(sample(0x50770))
    expect(sample(0x50770)).not.toEqual(sample(0x50771))
  })

  it('shrinks failing inputs deterministically and reports seed, trial, and counterexample', () => {
    let caught: Error | undefined
    try {
      assertProperty<number[]>({
        name: 'array contains no value over 5',
        seed: 42,
        trials: 50,
        generate: (rng) => Array.from({ length: rng.int(1, 10) }, () => rng.int(0, 10)),
        shrink: shrinkArray,
        check: (items) => {
          expect(items.every(value => value <= 5)).toBe(true)
        },
      })
    } catch (error) {
      caught = error as Error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught!.message).toContain('seed=42')
    expect(caught!.message).toContain('Counterexample: [')
    // Shrinking should reduce the failing array down to a single violating element.
    const match = /Counterexample: (\[.*?\])/u.exec(caught!.message)
    expect(match).not.toBeNull()
    const counterexample = JSON.parse(match![1]!) as number[]
    expect(counterexample).toHaveLength(1)
    expect(counterexample[0]!).toBeGreaterThan(5)
  })

  it('preserves the initial failure message when shrinking produces a different error', () => {
    let caught: Error | undefined
    try {
      assertProperty<number[]>({
        name: 'non-empty array with all items <= 5',
        seed: 7,
        trials: 10,
        generate: () => [1, 9],
        shrink: shrinkArray,
        check: (items) => {
          if (items.length === 0) throw new Error('shrunk to empty')
          if (items.some(value => value > 5)) throw new Error('value over limit')
        },
      })
    } catch (error) {
      caught = error as Error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught!.message).toContain('shrunk to empty')
    expect(caught!.message).toContain('Initial failure: value over limit')
  })

  it('never splits a UTF-16 surrogate pair when shrinking strings', () => {
    const emoji = '😀🚀🧪'
    for (const candidate of shrinkString(emoji)) {
      expect(candidate).not.toMatch(BROKEN_SURROGATE_RE)
    }
  })
})
