import { useEffect, useSyncExternalStore } from 'react'

export interface ChangeBridge<Value> {
  onChanged(listener: (value: Value) => void): () => void
}

/**
 * A reference-counted external store over a main-process bridge with one initial read and change pushes: read once
 * when the first surface mounts, kept current by main's pushes, and released once nothing uses it. A push that
 * arrives before the first read answers wins over that read.
 */
export class SharedBridgeStore<Bridge extends ChangeBridge<Value>, Value> {
  private value: Value | null = null
  private readonly listeners = new Set<() => void>()
  private bridge: Bridge | null = null
  private users = 0
  private generation = 0
  private stop: (() => void) | null = null

  constructor(private readonly readInitial: (bridge: Bridge) => Promise<Value>) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  readonly get = (): Value | null => this.value

  /** Starts reading through `bridge` for one more user. Returns the release function, which stops reading after the last. */
  use(bridge: Bridge): () => void {
    if (this.bridge !== bridge) { this.generation++; this.stop?.(); this.stop = null; this.users = 0; this.bridge = bridge; this.set(null) }
    if (this.users++ === 0) {
      // A push that answers before the first read is newer than it, so that read is dropped.
      const started = ++this.generation
      let pushed = false
      this.stop = bridge.onChanged(value => { pushed = true; this.set(value) })
      void this.readInitial(bridge).then(value => { if (!pushed && this.generation === started) this.set(value) }, () => undefined)
    }
    const generation = this.generation
    let stopped = false
    return () => {
      if (stopped || this.generation !== generation) return
      stopped = true
      if (--this.users === 0) { this.generation++; this.stop?.(); this.stop = null; this.set(null) }
    }
  }

  private set(value: Value | null): void {
    if (this.value === value) return
    this.value = value
    for (const listener of [...this.listeners]) listener()
  }

  /** For tests: forget everything. */
  clear(): void { this.generation++; this.stop?.(); this.stop = null; this.users = 0; this.bridge = null; this.value = null }
}

/** Subscribes a React surface to `store` while `bridge` is active, returning its value or `null` when inactive. */
export function useSharedBridgeValue<Bridge extends ChangeBridge<Value>, Value>(store: SharedBridgeStore<Bridge, Value>, bridge: Bridge | undefined): Value | null {
  useEffect(() => bridge ? store.use(bridge) : undefined, [store, bridge])
  const value = useSyncExternalStore(store.subscribe, store.get)
  return bridge ? value : null
}
