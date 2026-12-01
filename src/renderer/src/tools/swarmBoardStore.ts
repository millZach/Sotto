import { useEffect, useSyncExternalStore } from 'react'
import { SWARM_BOARD_MAX_SCREENSHOTS, type AntigravitySwarmBoard, type AntigravitySwarmBridge, type AntigravitySwarmImage } from '../../../shared/antigravitySwarm'

export interface SwarmThreadState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly board: AntigravitySwarmBoard | null
  readonly error: string | null
}

export interface SwarmImageState {
  readonly status: 'idle' | 'loading' | 'ready' | 'missing' | 'error'
  readonly image: AntigravitySwarmImage
}

const IDLE_THREAD: SwarmThreadState = Object.freeze({ status: 'idle', board: null, error: null })
const IDLE_IMAGE: SwarmImageState = Object.freeze({ status: 'idle', image: null })
const MAX_CACHED_THREADS = 32
// Must hold at least one full Timeline (SWARM_BOARD_MAX_SCREENSHOTS = 128) so mounted tiles never evict each other (`SBB-2955-L1`).
export const MAX_CACHED_SWARM_IMAGES = SWARM_BOARD_MAX_SCREENSHOTS * 2

/** Working count for badges and rail indicators: degrades to 0 when the last refresh failed (`SBB-2955-N3`). */
export function effectiveSwarmWorkingCount(state: SwarmThreadState): number {
  if (state.error !== null) return 0
  return state.board?.counts.working ?? 0
}

export function windowAntigravitySwarmBridge(): AntigravitySwarmBridge | undefined {
  return (window.sotto as { antigravitySwarm?: AntigravitySwarmBridge } | undefined)?.antigravitySwarm
}

/**
 * In-session cache of Antigravity swarm boards and lazy-loaded timeline screenshots (ADR-0223).
 * Deduplicates concurrent reads per thread and keeps bounded LRU caches so switching threads or tabs never flickers.
 */
export class SwarmBoardStore {
  private readonly threads = new Map<string, SwarmThreadState>()
  private readonly inflight = new Map<string, Promise<AntigravitySwarmBoard | null>>()
  private readonly images = new Map<string, SwarmImageState>()
  private readonly imageInflight = new Map<string, Promise<AntigravitySwarmImage>>()
  private readonly listeners = new Set<() => void>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  thread(threadId: string | null): SwarmThreadState {
    if (threadId === null) return IDLE_THREAD
    return this.threads.get(threadId) ?? IDLE_THREAD
  }

  imageState(threadId: string | null, screenshotId: string): SwarmImageState {
    if (threadId === null) return IDLE_IMAGE
    return this.images.get(`${threadId}\0${screenshotId}`) ?? IDLE_IMAGE
  }

  async refresh(threadId: string, bridge: AntigravitySwarmBridge | undefined = windowAntigravitySwarmBridge(), options?: { readonly silent?: boolean }): Promise<AntigravitySwarmBoard | null> {
    if (!bridge) return null
    const existing = this.inflight.get(threadId)
    if (existing) return existing
    const previous = this.threads.get(threadId)
    if (!options?.silent && (!previous || previous.status === 'idle' || previous.status === 'error')) {
      this.setThread(threadId, { status: 'loading', board: previous?.board ?? null, error: null })
    }
    const work = bridge.read({ threadId }).then(
      board => {
        this.setThread(threadId, { status: 'ready', board, error: null })
        return board
      },
      (error: unknown) => {
        const message = error instanceof Error && error.message ? error.message : 'Could not load the swarm board.'
        // Keep the last board on transient silent polls so the surface never flashes blank.
        const kept = this.threads.get(threadId)?.board ?? null
        this.setThread(threadId, { status: kept && options?.silent ? 'ready' : 'error', board: kept, error: message })
        return null
      },
    ).finally(() => {
      if (this.inflight.get(threadId) === work) this.inflight.delete(threadId)
    })
    this.inflight.set(threadId, work)
    return work
  }

  async loadImage(threadId: string, screenshotId: string, bridge: AntigravitySwarmBridge | undefined = windowAntigravitySwarmBridge()): Promise<AntigravitySwarmImage> {
    if (!bridge) return null
    const key = `${threadId}\0${screenshotId}`
    const cached = this.images.get(key)
    if (cached && (cached.status === 'ready' || cached.status === 'missing')) return cached.image
    const running = this.imageInflight.get(key)
    if (running) return running
    this.setImage(key, { status: 'loading', image: null })
    const work = bridge.image({ threadId, screenshotId }).then(
      image => {
        this.setImage(key, image ? { status: 'ready', image } : { status: 'missing', image: null })
        return image
      },
      () => {
        this.setImage(key, { status: 'error', image: null })
        return null
      },
    ).finally(() => {
      if (this.imageInflight.get(key) === work) this.imageInflight.delete(key)
    })
    this.imageInflight.set(key, work)
    return work
  }

  clear(): void {
    this.threads.clear()
    this.inflight.clear()
    this.images.clear()
    this.imageInflight.clear()
    this.notify()
  }

  private setThread(threadId: string, state: SwarmThreadState): void {
    this.threads.delete(threadId)
    this.threads.set(threadId, state)
    while (this.threads.size > MAX_CACHED_THREADS) {
      const oldest = this.threads.keys().next().value
      if (oldest !== undefined) this.threads.delete(oldest)
    }
    this.notify()
  }

  private setImage(key: string, state: SwarmImageState): void {
    this.images.delete(key)
    this.images.set(key, state)
    while (this.images.size > MAX_CACHED_SWARM_IMAGES) {
      const oldest = this.images.keys().next().value
      if (oldest !== undefined) this.images.delete(oldest)
    }
    this.notify()
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

export const swarmBoardStore = new SwarmBoardStore()

export function useSwarmBoard(store: SwarmBoardStore, threadId: string | null): SwarmThreadState {
  return useSyncExternalStore(store.subscribe, () => store.thread(threadId))
}

export function useSwarmImage(
  store: SwarmBoardStore,
  threadId: string | null,
  screenshotId: string,
  bridge: AntigravitySwarmBridge | undefined,
  enabled: boolean,
): SwarmImageState {
  const state = useSyncExternalStore(store.subscribe, () => store.imageState(threadId, screenshotId))
  useEffect(() => {
    if (!enabled || threadId === null || !bridge) return
    if (state.status === 'idle') void store.loadImage(threadId, screenshotId, bridge)
  }, [enabled, threadId, screenshotId, bridge, state.status, store])
  return state
}
