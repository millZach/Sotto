import type { AgentHostSnapshot } from '../../shared/agents'

/**
 * Host snapshots contain plain schema data. Copy their mutable containers while
 * retaining immutable strings: structuredClone serializes large retained command
 * outputs again on every provider update, even when those outputs have not changed.
 */
export function cloneHostSnapshot(snapshot: AgentHostSnapshot): AgentHostSnapshot {
  return cloneValue(snapshot, new WeakMap()) as AgentHostSnapshot
}

/**
 * A copy of other plain schema data the same way, such as Watcher's record: several times faster than structuredClone,
 * which serializes every string again.
 */
export function clonePlainData<T>(value: T): T {
  return cloneValue(value, new WeakMap()) as T
}

/**
 * A copy of plain schema data that keeps, as they are, the objects `shared` says may be shared, and hands each object it
 * does copy to `seal` once its fields are copied. This is how an activity snapshot is copied around its certified trees.
 */
export function copyUnshared<T>(value: T, shared: (value: object) => boolean, seal?: (copy: object) => void): T {
  return copyValue(value, new WeakMap(), shared, seal) as T
}

/**
 * Each of `values` copied the way `copyUnshared` copies plain schema data, keeping every part of the item of `previous`
 * at the same place that it still equals. `previous` holds what this returned for the same records last time, undefined
 * where there was none; only its parts that `shared` says may be shared are kept, since anything else may have been
 * written into since. An item that equals its previous comes back as that previous itself, having been read rather than
 * copied. The list this returns is the caller's own and is not sealed. One call copies a whole publication's records,
 * which is how a publication shares what has not changed since the last one (#1326).
 */
export function copyOver<T>(values: readonly T[], previous: readonly (T | undefined)[], shared: (value: object) => boolean, seal: (copy: object) => void): T[] {
  return values.map((value, index) => updateValue(value, previous[index], shared, seal) as T)
}

/** Retain up to 64 scratch slots across calls; shrink back after rare wide objects so memory is not pinned. */
const MAX_SCRATCH_KEYS = 64
const scratchKeys: string[] = []
/** Non-reentrant own-key order check reusing a module scratch buffer so `copyOver` never allocates `Object.keys` arrays. */
function sameOwnKeyOrder(a: Record<string, unknown>, b: Readonly<Record<string, unknown>>): boolean {
  let count = 0
  try {
    for (const key in a) {
      if (Object.hasOwn(a, key)) scratchKeys[count++] = key
    }
    let index = 0
    for (const key in b) {
      if (!Object.hasOwn(b, key)) continue
      if (index >= count || scratchKeys[index] !== key) return false
      index++
    }
    return index === count
  } finally {
    for (let i = 0; i < count; i++) scratchKeys[i] = ''
    if (scratchKeys.length > MAX_SCRATCH_KEYS) scratchKeys.length = MAX_SCRATCH_KEYS
  }
}

function updateValue(value: unknown, previous: unknown, shared: (value: object) => boolean, seal: (copy: object) => void): unknown {
  if (value === null || typeof value !== 'object' || shared(value)) return value
  return updateObject(value, previous, shared, seal)
}

function updateObject(value: object, previous: unknown, shared: (value: object) => boolean, seal: (copy: object) => void): object {
  // Only a shared object is known not to have changed since it was made; anything else may have been written into.
  const prior = previous !== null && typeof previous === 'object' && shared(previous) ? previous : undefined
  if (Array.isArray(value)) {
    const hint = Array.isArray(prior) ? prior as readonly unknown[] : undefined
    const before = hint && hint.length === value.length ? hint : undefined
    let result: unknown[] | undefined = before ? undefined : value.slice()
    for (let index = 0; index < value.length; index++) {
      const raw = value[index]
      const item = raw === null || typeof raw !== 'object' || shared(raw)
        ? raw
        : updateObject(raw, hint?.[index], shared, seal)
      if (result) result[index] = item
      else if (!Object.is(item, before![index])) {
        result = value.slice()
        for (let kept = 0; kept < index; kept++) result[kept] = before![kept]
        result[index] = item
      }
    }
    if (!result) return before!
    seal(result)
    return result
  }
  const fields = value as Record<string, unknown>
  const hint = prior && !Array.isArray(prior) ? prior as Readonly<Record<string, unknown>> : undefined
  if (hint === undefined || !sameOwnKeyOrder(fields, hint)) {
    const result = { ...fields }
    for (const key in result) {
      if (!Object.hasOwn(result, key)) continue
      const raw = result[key]
      if (raw !== null && typeof raw === 'object' && !shared(raw)) {
        result[key] = updateObject(raw, hint !== undefined && Object.hasOwn(hint, key) ? hint[key] : undefined, shared, seal)
      }
    }
    seal(result)
    return result
  }
  let result: Record<string, unknown> | undefined
  for (const key in fields) {
    if (!Object.hasOwn(fields, key)) continue
    const raw = fields[key]
    const item = raw === null || typeof raw !== 'object' || shared(raw)
      ? raw
      : updateObject(raw, hint[key], shared, seal)
    if (result !== undefined) {
      result[key] = item
    } else if (!Object.is(item, hint[key])) {
      result = { ...fields }
      for (const prevKey in fields) {
        if (prevKey === key) break
        if (Object.hasOwn(fields, prevKey)) result[prevKey] = hint[prevKey]
      }
      result[key] = item
    }
  }
  if (result === undefined) return hint
  seal(result)
  return result
}

function copyValue(value: unknown, copies: WeakMap<object, object>, shared: (value: object) => boolean, seal: ((copy: object) => void) | undefined): unknown {
  if (value === null || typeof value !== 'object' || shared(value)) return value
  return copyObject(value, copies, shared, seal)
}

function copyObject(value: object, copies: WeakMap<object, object>, shared: (value: object) => boolean, seal: ((copy: object) => void) | undefined): object {
  const previous = copies.get(value)
  if (previous) return previous
  if (Array.isArray(value)) {
    const result = value.slice()
    copies.set(value, result)
    for (let index = 0; index < result.length; index++) {
      const item = result[index]
      if (item !== null && typeof item === 'object' && !shared(item)) {
        result[index] = copyObject(item, copies, shared, seal)
      }
    }
    seal?.(result)
    return result
  }
  const result = { ...(value as Record<string, unknown>) }
  copies.set(value, result)
  for (const key in result) {
    if (!Object.hasOwn(result, key)) continue
    const item = result[key]
    if (item !== null && typeof item === 'object' && !shared(item)) {
      result[key] = copyObject(item, copies, shared, seal)
    }
  }
  seal?.(result)
  return result
}

function cloneValue(value: unknown, copies: WeakMap<object, object>): unknown {
  if (value === null || typeof value !== 'object') return value
  return cloneObject(value, copies)
}

function cloneObject(value: object, copies: WeakMap<object, object>): object {
  const previous = copies.get(value)
  if (previous) return previous
  if (Array.isArray(value)) {
    // Slice preserves an array's length and empty slots.
    const copy = value.slice()
    copies.set(value, copy)
    for (let index = 0; index < copy.length; index++) {
      const item = copy[index]
      if (item !== null && typeof item === 'object') copy[index] = cloneObject(item, copies)
    }
    return copy
  }
  // Spread creates own data properties, including __proto__, without invoking
  // Object.prototype setters.
  const copy = { ...(value as Record<string, unknown>) }
  copies.set(value, copy)
  for (const key in copy) {
    if (!Object.hasOwn(copy, key)) continue
    const item = copy[key]
    if (item !== null && typeof item === 'object') copy[key] = cloneObject(item, copies)
  }
  return copy
}

const frozenSaved = new WeakSet<object>()
/** Whether `value` was deeply frozen by `freezePlainData` (never mutated in place). */
export function isFrozenPlainData(value: unknown): boolean {
  return value !== null && typeof value === 'object' && frozenSaved.has(value)
}
/** Freezes plain JSON-shaped schema data all the way down: every container is a plain object or an array with indexed elements only (no extra named properties on arrays). */
export function freezePlainData(value: unknown): void {
  if (value === null || typeof value !== 'object' || frozenSaved.has(value)) return
  freezeObject(value)
}

function freezeObject(value: object): void {
  frozenSaved.add(value)
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      const item = value[index]
      if (item !== null && typeof item === 'object' && !frozenSaved.has(item)) freezeObject(item)
    }
  } else {
    const fields = value as Record<string, unknown>
    for (const key in fields) {
      if (!Object.hasOwn(fields, key)) continue
      const item = fields[key]
      if (item !== null && typeof item === 'object' && !frozenSaved.has(item)) freezeObject(item)
    }
  }
  Object.freeze(value)
}
