/**
 * Deterministic seeded property runner with bounded shrinking for shared unit
 * property suites.
 *
 * Every property pins its own seed and trial count, so CI runs the exact same
 * cases in milliseconds on every machine with zero external dependencies.
 */

export interface SeededRng {
  /** Uniform float in [0, 1). */
  next(): number
  /** Uniform integer in [min, max] inclusive. */
  int(min: number, max: number): number
  /** True with probability `probability` (default 0.5). */
  bool(probability?: number): boolean
  /** One element from a non-empty array. */
  pick<T>(items: readonly T[]): T
  /** New array with elements in a deterministic Fisher-Yates order. */
  shuffle<T>(items: readonly T[]): T[]
  /** String built by concatenating between `minTokens` and `maxTokens` draws from `tokens`. */
  stringFrom(tokens: readonly string[], minTokens: number, maxTokens: number): string
}

/** Deterministic 32-bit PRNG (Mulberry32). */
export function createRng(seed: number): SeededRng {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
  const int = (min: number, max: number): number => {
    if (max < min) throw new RangeError(`Expected max (${max}) >= min (${min})`)
    return min + Math.floor(next() * (max - min + 1))
  }
  const bool = (probability = 0.5): boolean => next() < probability
  const pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) throw new RangeError('Cannot pick from an empty array')
    return items[Math.floor(next() * items.length)]!
  }
  const shuffle = <T>(items: readonly T[]): T[] => {
    const copy = items.slice()
    for (let index = copy.length - 1; index > 0; index--) {
      const swap = Math.floor(next() * (index + 1))
      const held = copy[index]!
      copy[index] = copy[swap]!
      copy[swap] = held
    }
    return copy
  }
  const stringFrom = (tokens: readonly string[], minTokens: number, maxTokens: number): string => {
    const count = int(minTokens, maxTokens)
    let out = ''
    for (let index = 0; index < count; index++) out += pick(tokens)
    return out
  }
  return { next, int, bool, pick, shuffle, stringFrom }
}

const MAX_SHRINK_STEPS = 40

export interface PropertySpec<T> {
  readonly name: string
  readonly seed: number
  readonly trials: number
  readonly generate: (rng: SeededRng) => T
  readonly shrink?: (value: T) => readonly T[]
  readonly check: (value: T) => void
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function previewInput(value: unknown): string {
  try {
    const json = JSON.stringify(value)
    return json.length > 600 ? `${json.slice(0, 600)}…` : json
  } catch {
    return String(value)
  }
}

/**
 * Runs `spec.trials` deterministic cases from `spec.seed`. On failure, greedily
 * shrinks the counterexample up to `MAX_SHRINK_STEPS` so errors report the seed,
 * failing trial, and smallest reproducing input.
 */
export function assertProperty<T>(spec: PropertySpec<T>): void {
  const rng = createRng(spec.seed)
  for (let trial = 0; trial < spec.trials; trial++) {
    const sample = spec.generate(rng)
    let firstError: unknown
    try {
      spec.check(sample)
      continue
    } catch (error) {
      firstError = error
    }

    let smallest = sample
    let smallestError = firstError
    let shrinkSteps = 0
    if (spec.shrink) {
      while (shrinkSteps < MAX_SHRINK_STEPS) {
        let improved = false
        for (const candidate of spec.shrink(smallest)) {
          try {
            spec.check(candidate)
          } catch (candidateError) {
            smallest = candidate
            smallestError = candidateError
            shrinkSteps++
            improved = true
            break
          }
        }
        if (!improved) break
      }
    }

    const initialFailure = failureMessage(firstError)
    const shrunkFailure = failureMessage(smallestError)
    const initialNote = shrinkSteps > 0 && shrunkFailure !== initialFailure
      ? `\nInitial failure: ${initialFailure}`
      : ''
    throw new Error(
      `Property "${spec.name}" failed (seed=${spec.seed}, trial=${trial}, shrinks=${shrinkSteps}): ${shrunkFailure}${initialNote}\nCounterexample: ${previewInput(smallest)}`,
      { cause: smallestError },
    )
  }
}

/** Generic deterministic shrinkers for arrays and strings used by property suites. */
export function shrinkArray<T>(items: readonly T[]): T[][] {
  if (items.length === 0) return []
  const candidates: T[][] = [[]]
  if (items.length > 1) {
    const half = Math.floor(items.length / 2)
    candidates.push(items.slice(0, half), items.slice(half))
  }
  for (let index = 0; index < items.length; index++) {
    candidates.push([...items.slice(0, index), ...items.slice(index + 1)])
  }
  return candidates
}

export function shrinkString(value: string): string[] {
  if (value.length === 0) return []
  const candidates: string[] = ['']
  const half = Math.floor(value.length / 2)
  if (half > 0) {
    // Avoid splitting a surrogate pair when shrinking valid Unicode strings.
    const leftEnd = (value.charCodeAt(half) & 0xfc00) === 0xdc00 ? half - 1 : half
    if (leftEnd > 0) candidates.push(value.slice(0, leftEnd))
    const rightStart = (value.charCodeAt(half) & 0xfc00) === 0xdc00 ? half + 1 : half
    if (rightStart < value.length) candidates.push(value.slice(rightStart))
  }
  return candidates
}

/** Builds a deterministic RFC 4122 v4 UUID from a seeded RNG and numeric tag. */
export function seededUuid(rng: SeededRng, tag: number): string {
  const hex = (len: number): string => Array.from({ length: len }, () => rng.int(0, 15).toString(16)).join('')
  return `${(tag >>> 0).toString(16).padStart(8, '0')}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`
}

/** Visits every element in `items` at least once (recording into `seen`), then samples randomly. */
export function pickCoveringAll<T>(rng: SeededRng, items: readonly T[], seen: Set<T>): T {
  const chosen = seen.size < items.length ? items[seen.size]! : rng.pick(items)
  seen.add(chosen)
  return chosen
}
