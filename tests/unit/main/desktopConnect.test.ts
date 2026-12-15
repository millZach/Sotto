// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { DesktopConnectStatus } from '../../../src/shared/connect'
import type { startConnectListener } from '../../../src/main/connect/connectListener'
import { makeConnectKey, type ConnectKey } from '../../../src/main/connect/keys'
import type { ConnectRelayStatus } from '../../../src/main/connect/relayClient'
import { DesktopConnect } from '../../../src/main/phones/desktopConnect'
import { deferred } from '../../fixtures/deferred'

type StartListener = typeof startConnectListener
type StartedListener = Awaited<ReturnType<StartListener>>
type ListenerArgs = Parameters<StartListener>[0]

interface FakeListener {
  readonly id: number
  readonly relayAddress: string
  readonly phonesAdmitted: () => boolean
  readonly onStatus: (status: ConnectRelayStatus) => void
  readonly handle: StartedListener
  started: boolean
  cancelled: number
  closed: number
}

function createHarness(options: {
  initial?: { connectEnabled: boolean; connectRelayAddress: string }
  hasPushes?: () => boolean
  forgetPushes?: () => Promise<void>
  ensureKey?: () => Promise<ConnectKey>
  onStart?: (args: ListenerArgs, listener: FakeListener) => Promise<void> | void
  onListenerClose?: (listener: FakeListener) => Promise<void> | void
} = {}) {
  const key = makeConnectKey()
  const settings = { connectEnabled: false, connectRelayAddress: 'https://relay-a.example', ...options.initial }
  const events: string[] = []
  const statuses: DesktopConnectStatus[] = []
  const listeners: FakeListener[] = []
  let openCount = 0
  let forgetCalls = 0

  const startListener: StartListener = async args => {
    const id = listeners.length + 1
    let isClosed = false
    const fake: FakeListener = {
      id,
      relayAddress: args.relayAddress,
      phonesAdmitted: args.phonesAdmitted,
      onStatus: args.onStatus,
      started: false,
      cancelled: 0,
      closed: 0,
      handle: {
        mintLink: () => ({ link: 'sotto://connect#stub', expiresAt: '2099-01-01T00:00:00.000Z' }),
        cancelLink: () => { fake.cancelled++ },
        peers: () => 0,
        connectedClients: () => [],
        dropRevoked: () => undefined,
        close: async () => {
          fake.closed++
          if (!isClosed) { isClosed = true; openCount-- }
          await options.onListenerClose?.(fake)
        },
      },
    }
    listeners.push(fake)
    openCount++
    try {
      await options.onStart?.(args, fake)
    } catch (error) {
      if (!isClosed) { isClosed = true; openCount-- }
      throw error
    }
    fake.started = true
    return fake.handle
  }

  const hooks = {
    service: {} as ListenerArgs['service'],
    pairing: {} as ListenerArgs['pairing'],
    mayAnswer: () => false,
    onTailnet: () => false,
    hasPushes: options.hasPushes ?? (() => false),
    forgetPushes: async () => {
      forgetCalls++
      await options.forgetPushes?.()
    },
  }
  const connect = new DesktopConnect(
    {
      keys: { read: async () => key, ensure: options.ensureKey ?? (async () => key) },
      settings: () => ({ ...settings }),
      startListener,
    },
    hooks,
    () => { statuses.push(connect.status) },
    event => { events.push(event) },
  )

  return {
    connect, settings, events, statuses, listeners,
    get openCount() { return openCount },
    get forgetCalls() { return forgetCalls },
  }
}

describe('DesktopConnect lifecycle generations', () => {
  it('never starts a listener when settingsChanged runs after close or while close is in flight', async () => {
    const startGate = deferred<void>()
    const entered = deferred<void>()
    const h = createHarness({
      onStart: async (_args, listener) => {
        if (listener.id === 1) {
          entered.resolve()
          await startGate.promise
        }
      },
    })

    h.settings.connectEnabled = true
    h.connect.settingsChanged()
    await entered.promise

    const closing = h.connect.close()
    // Calling settingsChanged while close is queued must be ignored.
    h.settings.connectRelayAddress = 'https://relay-b.example'
    h.connect.settingsChanged()
    startGate.resolve()
    await closing

    expect(h.listeners).toHaveLength(1)
    expect(h.listeners[0]!.cancelled).toBe(1)
    expect(h.listeners[0]!.closed).toBe(1)
    expect(h.listeners[0]!.phonesAdmitted()).toBe(false)
    expect(h.openCount).toBe(0)
    expect(h.connect.listener).toBeUndefined()
    expect(h.connect.status).toEqual({ state: 'off' })

    // Calling settingsChanged after close has settled must never resurrect Connect.
    h.settings.connectEnabled = true
    h.settings.connectRelayAddress = 'https://relay-c.example'
    h.connect.settingsChanged()
    await h.connect.settled()
    expect(h.listeners).toHaveLength(1)
    expect(h.openCount).toBe(0)
    expect(h.connect.listener).toBeUndefined()
    expect(h.connect.status).toEqual({ state: 'off' })
  })

  it('prevents toggling off and back on to the same relay during key setup from starting a stale listener before forgetPushes', async () => {
    const order: string[] = []
    const firstKeyEntered = deferred<void>()
    const firstKey = deferred<ConnectKey>()
    let keyCalls = 0
    const key = makeConnectKey()
    let hasPushes = true
    const h = createHarness({
      hasPushes: () => hasPushes,
      forgetPushes: async () => { hasPushes = false; order.push('forgetPushes') },
      ensureKey: () => {
        keyCalls++
        order.push(`ensureKey:${keyCalls}`)
        if (keyCalls === 1) {
          firstKeyEntered.resolve()
          return firstKey.promise
        }
        return Promise.resolve(key)
      },
      onStart: (_args, listener) => {
        order.push(`start:${listener.id}`)
        listener.onStatus({ state: 'attached' })
      },
    })

    h.settings.connectEnabled = true
    h.connect.settingsChanged()
    await firstKeyEntered.promise

    // Toggle off and immediately back on to the exact same relay address before ensureKey settles.
    h.settings.connectEnabled = false
    h.connect.settingsChanged()
    h.settings.connectEnabled = true
    h.connect.settingsChanged()

    firstKey.resolve(key)
    await h.connect.settled()

    expect(order).toEqual(['ensureKey:1', 'forgetPushes', 'ensureKey:2', 'start:1'])
    expect(h.listeners).toHaveLength(1)
    expect(h.openCount).toBe(1)
    expect(h.connect.listener).toBe(h.listeners[0]!.handle)
    expect(h.listeners[0]!.phonesAdmitted()).toBe(true)
    expect(h.connect.status).toEqual({ state: 'attached' })
    await h.connect.close()
  })

  it('closes a superseded listener immediately when toggling off and back on during startListener and denies admission on it', async () => {
    const firstStartEntered = deferred<void>()
    const firstStartGate = deferred<void>()
    const order: string[] = []
    let hasPushes = true
    const h = createHarness({
      hasPushes: () => hasPushes,
      forgetPushes: async () => { hasPushes = false; order.push('forgetPushes') },
      onStart: async (_args, listener) => {
        order.push(`start:${listener.id}`)
        if (listener.id === 1) {
          firstStartEntered.resolve()
          await firstStartGate.promise
          // Stale status emitted right as the superseded start resolves must be ignored.
          listener.onStatus({ state: 'attached' })
          return
        }
        listener.onStatus({ state: 'connecting' })
        listener.onStatus({ state: 'attached' })
      },
      onListenerClose: listener => { order.push(`close:${listener.id}`) },
    })

    h.settings.connectEnabled = true
    h.connect.settingsChanged()
    await firstStartEntered.promise

    // Rapid toggle off and back on to the same relay while listener 1 is still starting.
    h.settings.connectEnabled = false
    h.connect.settingsChanged()
    h.settings.connectEnabled = true
    h.connect.settingsChanged()

    // Listener 1 is superseded immediately, even though desired address returned to relay-a.
    expect(h.listeners[0]!.phonesAdmitted()).toBe(false)

    firstStartGate.resolve()
    await h.connect.settled()

    expect(order).toEqual(['start:1', 'close:1', 'forgetPushes', 'start:2'])
    expect(h.listeners[0]!.cancelled).toBe(1)
    expect(h.listeners[0]!.closed).toBe(1)
    expect(h.listeners[0]!.phonesAdmitted()).toBe(false)
    expect(h.listeners[1]!.phonesAdmitted()).toBe(true)
    expect(h.openCount).toBe(1)
    expect(h.connect.listener).toBe(h.listeners[1]!.handle)
    expect(h.connect.status).toEqual({ state: 'attached' })
    await h.connect.close()
  })

  it('suppresses failure status and log for a superseded start, denies admission on a failed active start, and reports active failures', async () => {
    const firstKeyEntered = deferred<void>()
    const firstKey = deferred<ConnectKey>()
    const key = makeConnectKey()
    let calls = 0
    let failStart = false
    const h = createHarness({
      ensureKey: () => {
        calls++
        if (calls === 1) {
          firstKeyEntered.resolve()
          return firstKey.promise
        }
        if (calls === 2) return Promise.reject(new Error('keychain locked'))
        return Promise.resolve(key)
      },
      onStart: () => {
        if (failStart) throw new Error('relay listener start failed')
      },
    })

    // Start 1 is superseded by switching off before its key lookup fails: no start-failed status or log.
    h.settings.connectEnabled = true
    h.connect.settingsChanged()
    await firstKeyEntered.promise
    h.settings.connectEnabled = false
    h.connect.settingsChanged()
    firstKey.reject(new Error('superseded failure'))
    await h.connect.settled()

    expect(h.events).toEqual([])
    expect(h.statuses.some(status => status.state === 'failed')).toBe(false)
    expect(h.connect.status).toEqual({ state: 'off' })

    // Start 2 is active when key setup fails: must report start-failed and log.
    h.settings.connectEnabled = true
    h.connect.settingsChanged()
    await h.connect.settled()
    expect(h.events).toEqual(['connect-listener-start-failed'])
    expect(h.connect.status).toEqual({ state: 'failed', reason: 'start-failed' })

    // Start 3 fails inside startListener on the active generation: must immediately deny phonesAdmitted and ignore late status.
    failStart = true
    h.settings.connectRelayAddress = 'https://relay-b.example'
    h.connect.settingsChanged()
    await h.connect.settled()
    expect(h.listeners).toHaveLength(1)
    expect(h.listeners[0]!.phonesAdmitted()).toBe(false)
    h.listeners[0]!.onStatus({ state: 'attached' })
    expect(h.connect.status).toEqual({ state: 'failed', reason: 'start-failed' })
    expect(h.events).toEqual(['connect-listener-start-failed', 'connect-listener-start-failed'])

    await h.connect.close()
    expect(h.connect.status).toEqual({ state: 'off' })
  })

  it('ignores stale listener status callbacks and clears a previous relay refusal when switching relays', async () => {
    const h = createHarness({
      onStart: (_args, listener) => {
        if (listener.id === 1) {
          listener.onStatus({ state: 'connecting' })
          listener.onStatus({ state: 'refused', reason: 'replaced' })
          // Same-generation retrying must keep the refusal visible.
          listener.onStatus({ state: 'retrying', delayMs: 2_000 })
        }
      },
    })

    h.settings.connectEnabled = true
    h.connect.settingsChanged()
    await h.connect.settled()
    expect(h.connect.status).toEqual({ state: 'refused', reason: 'replaced' })

    // Switch to a second relay: the old refusal is cleared immediately, old callbacks are ignored, and the new relay can report retrying.
    h.settings.connectRelayAddress = 'https://relay-b.example'
    h.connect.settingsChanged()
    await h.connect.settled()
    expect(h.listeners).toHaveLength(2)
    expect(h.connect.status).toEqual({ state: 'connecting' })

    h.listeners[0]!.onStatus({ state: 'attached' })
    h.listeners[0]!.onStatus({ state: 'refused', reason: 'malformed' })
    expect(h.connect.status).toEqual({ state: 'connecting' })

    h.listeners[1]!.onStatus({ state: 'retrying', delayMs: 3_000 })
    expect(h.connect.status).toEqual({ state: 'retrying', delayMs: 3_000 })
    await h.connect.close()
  })

  it('completes relay switch and explicit switch-off cleanly even if closing the previous listener rejects, and keeps pushes on close or relay change', async () => {
    let failClose = false
    const h = createHarness({
      hasPushes: () => true,
      onStart: (_args, listener) => { listener.onStatus({ state: 'attached' }) },
      onListenerClose: () => { if (failClose) throw new Error('socket close failed') },
    })

    h.settings.connectEnabled = true
    h.connect.settingsChanged()
    await h.connect.settled()

    // Changing relay when previous.close() throws still attaches the new relay and does not forget pushes.
    failClose = true
    h.settings.connectRelayAddress = 'https://relay-b.example'
    h.connect.settingsChanged()
    await h.connect.settled()
    expect(h.forgetCalls).toBe(0)
    expect(h.events).toEqual([])
    expect(h.connect.status).toEqual({ state: 'attached' })
    expect(h.connect.listener).toBe(h.listeners[1]!.handle)

    // Explicit switch-off forgets pushes and reports off (never start-failed) even when previous.close() throws.
    h.settings.connectEnabled = false
    h.connect.settingsChanged()
    await h.connect.settled()
    expect(h.forgetCalls).toBe(1)
    expect(h.events).toEqual([])
    expect(h.connect.status).toEqual({ state: 'off' })
    expect(h.connect.listener).toBeUndefined()

    // Quitting via close() does not forget pushes and ends off even if previous.close() throws.
    h.settings.connectEnabled = true
    h.connect.settingsChanged()
    await h.connect.settled()
    await h.connect.close()
    expect(h.forgetCalls).toBe(1)
    expect(h.events).toEqual([])
    expect(h.connect.status).toEqual({ state: 'off' })
    expect(h.connect.listener).toBeUndefined()
  })

  it('preserves single-attachment and generation invariants across 100 seeded concurrent transitions', async () => {
    let seed = 0xc0ffee42
    const nextRand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 0x1_0000_0000
    }
    const key = makeConnectKey()
    const addresses = ['https://relay-a.example', 'https://relay-b.example', 'http://invalid.example']
    const pendingGates: Array<() => void> = []
    let draining = false
    let hasPushes = false

    const h = createHarness({
      hasPushes: () => hasPushes,
      forgetPushes: async () => { hasPushes = false },
      ensureKey: () => new Promise<ConnectKey>((resolve, reject) => {
        const fail = nextRand() < 0.12
        const finish = () => (fail ? reject(new Error('transient key error')) : resolve(key))
        if (!draining && nextRand() < 0.4) pendingGates.push(finish); else queueMicrotask(finish)
      }),
      onStart: (_args, listener) => new Promise<void>((resolve, reject) => {
        const fail = nextRand() < 0.12
        const finish = () => {
          if (fail) { reject(new Error('transient start error')); return }
          listener.onStatus({ state: 'connecting' })
          if (nextRand() < 0.7) listener.onStatus({ state: 'attached' })
          resolve()
        }
        if (!draining && nextRand() < 0.4) pendingGates.push(finish); else queueMicrotask(finish)
      }),
    })

    const drain = async (): Promise<void> => {
      draining = true
      try {
        while (pendingGates.length) pendingGates.shift()!()
        await h.connect.settled()
      } finally {
        draining = false
      }
    }

    try {
      for (let step = 0; step < 100; step++) {
        const r = nextRand()
        if (r < 0.45) {
          h.settings.connectEnabled = true
          h.settings.connectRelayAddress = addresses[Math.floor(nextRand() * addresses.length)]!
          if (nextRand() < 0.3) hasPushes = true
          h.connect.settingsChanged()
        } else if (r < 0.75) {
          h.settings.connectEnabled = false
          h.connect.settingsChanged()
        } else if (r < 0.88 && h.listeners.length) {
          // Deliver a random status update from an arbitrary historical listener.
          const old = h.listeners[Math.floor(nextRand() * h.listeners.length)]!
          old.onStatus(nextRand() < 0.5 ? { state: 'attached' } : { state: 'refused', reason: 'replaced' })
        } else {
          await drain()
          // At quiescence: at most one open listener, and only the active listener admits phones.
          expect(h.openCount).toBe(h.connect.listener ? 1 : 0)
          for (const listener of h.listeners) {
            const isCurrent = h.connect.listener === listener.handle
            expect(listener.phonesAdmitted()).toBe(isCurrent)
            if (!isCurrent && listener.started) {
              expect(listener.closed).toBeGreaterThanOrEqual(1)
            }
          }
          if (!h.settings.connectEnabled) {
            expect(h.connect.listener).toBeUndefined()
            expect(h.connect.status).toEqual({ state: 'off' })
          } else if (h.settings.connectRelayAddress === 'http://invalid.example') {
            expect(h.connect.listener).toBeUndefined()
            if (h.connect.status.state !== 'failed') throw new Error(`Expected failed status for invalid address, got ${h.connect.status.state}`)
          } else if (h.connect.listener) {
            const active = h.listeners.find(listener => listener.handle === h.connect.listener)!
            expect(active.relayAddress).toBe(h.settings.connectRelayAddress)
          }
        }
      }
      await drain()
    } finally {
      draining = true
      const closing = h.connect.close()
      while (pendingGates.length) pendingGates.shift()!()
      await closing
    }

    expect(h.openCount).toBe(0)
    expect(h.connect.listener).toBeUndefined()
    expect(h.connect.status).toEqual({ state: 'off' })
    for (const listener of h.listeners) expect(listener.phonesAdmitted()).toBe(false)
    // Post-close settingsChanged stays a no-op.
    const countBefore = h.listeners.length
    h.settings.connectEnabled = true
    h.settings.connectRelayAddress = 'https://relay-a.example'
    h.connect.settingsChanged()
    await h.connect.settled()
    expect(h.listeners).toHaveLength(countBefore)
    expect(h.openCount).toBe(0)
    expect(h.connect.status).toEqual({ state: 'off' })
  })
})
