// @vitest-environment jsdom
import React, { type ReactNode } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SharedBridgeStore, useSharedBridgeValue } from '../../../src/renderer/src/watcher/sharedBridgeStore'

interface TestBridge {
  read(): Promise<string>
  onChanged(listener: (value: string) => void): () => void
}

function fakeBridge(initial: Promise<string>) {
  const listeners = new Set<(value: string) => void>()
  const read = vi.fn(() => initial)
  const stop = vi.fn()
  const onChanged = vi.fn((listener: (value: string) => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener); stop() }
  })
  return {
    bridge: { read, onChanged } satisfies TestBridge,
    read,
    onChanged,
    stop,
    listeners,
    push(value: string) { for (const listener of [...listeners]) listener(value) },
  }
}

afterEach(() => { cleanup() })

describe('SharedBridgeStore', () => {
  it('reads once across multiple consumers, deduplicates identical values, and releases after the last user stops', async () => {
    const first = fakeBridge(Promise.resolve('one'))
    const store = new SharedBridgeStore<TestBridge, string>(bridge => bridge.read())
    const seen: (string | null)[] = []
    const off = store.subscribe(() => seen.push(store.get()))

    const stopA = store.use(first.bridge)
    const stopB = store.use(first.bridge)
    expect(first.read).toHaveBeenCalledTimes(1)
    expect(first.onChanged).toHaveBeenCalledTimes(1)

    await Promise.resolve()
    expect(store.get()).toBe('one')
    expect(seen).toEqual(['one'])

    // Identical value triggers no extra listener notification.
    first.push('one')
    expect(seen).toEqual(['one'])

    first.push('two')
    expect(store.get()).toBe('two')
    expect(seen).toEqual(['one', 'two'])

    // Calling stopA twice only releases one consumer; stopB still holds the subscription.
    stopA()
    stopA()
    expect(first.stop).not.toHaveBeenCalled()
    expect(store.get()).toBe('two')

    stopB()
    expect(first.stop).toHaveBeenCalledTimes(1)
    expect(store.get()).toBeNull()
    expect(seen).toEqual(['one', 'two', null])
    off()
  })

  it('drops an initial read that resolves after a newer push or after all consumers stopped', async () => {
    let resolveFirst!: (value: string) => void
    const first = fakeBridge(new Promise<string>(resolve => { resolveFirst = resolve }))
    const store = new SharedBridgeStore<TestBridge, string>(bridge => bridge.read())

    const stopFirst = store.use(first.bridge)
    first.push('pushed')
    resolveFirst('stale')
    await Promise.resolve()
    expect(store.get()).toBe('pushed')
    stopFirst()

    let resolveSecond!: (value: string) => void
    const second = fakeBridge(new Promise<string>(resolve => { resolveSecond = resolve }))
    const afterRelease = new SharedBridgeStore<TestBridge, string>(bridge => bridge.read())
    const stopSecond = afterRelease.use(second.bridge)
    stopSecond()
    resolveSecond('after-stop')
    await Promise.resolve()
    expect(afterRelease.get()).toBeNull()
  })

  it('drops an initial read from an earlier lifecycle after remounting the same bridge', async () => {
    const resolves: ((value: string) => void)[] = []
    const listeners = new Set<(value: string) => void>()
    const bridge: TestBridge = {
      read: () => new Promise<string>(resolve => { resolves.push(resolve) }),
      onChanged: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    }
    const store = new SharedBridgeStore<TestBridge, string>(current => current.read())

    const stopFirst = store.use(bridge)
    stopFirst()
    const stopSecond = store.use(bridge)
    for (const listener of [...listeners]) listener('second-live')
    resolves[0]!('first-stale')
    await Promise.resolve()
    expect(store.get()).toBe('second-live')
    stopSecond()
  })

  it('ignores a rejected initial read and still accepts later change updates', async () => {
    const broken = fakeBridge(Promise.reject(new Error('offline')))
    const store = new SharedBridgeStore<TestBridge, string>(bridge => bridge.read())

    const stop = store.use(broken.bridge)
    await Promise.resolve()
    await Promise.resolve()
    expect(store.get()).toBeNull()

    broken.push('recovered')
    expect(store.get()).toBe('recovered')
    stop()
  })

  it('switches bridges cleanly, resetting state and ignoring the old bridge release and late read', async () => {
    let resolveOld!: (value: string) => void
    const oldBridge = fakeBridge(new Promise<string>(resolve => { resolveOld = resolve }))
    const nextBridge = fakeBridge(Promise.resolve('fresh'))
    const store = new SharedBridgeStore<TestBridge, string>(bridge => bridge.read())
    const seen: (string | null)[] = []
    store.subscribe(() => seen.push(store.get()))

    const stopOld = store.use(oldBridge.bridge)
    oldBridge.push('old-value')
    expect(store.get()).toBe('old-value')

    const stopNext = store.use(nextBridge.bridge)
    expect(oldBridge.stop).toHaveBeenCalledTimes(1)
    expect(store.get()).toBeNull()

    // Old release and old read resolution cannot disrupt the new bridge.
    stopOld()
    expect(nextBridge.stop).not.toHaveBeenCalled()
    resolveOld('old-late')
    await Promise.resolve()
    expect(store.get()).toBe('fresh')
    expect(seen).toEqual(['old-value', null, 'fresh'])

    stopNext()
    expect(nextBridge.stop).toHaveBeenCalledTimes(1)
  })

  it('drops a pending initial read after clear() without any prior push', async () => {
    let resolvePending!: (value: string) => void
    const pending = fakeBridge(new Promise<string>(resolve => { resolvePending = resolve }))
    const store = new SharedBridgeStore<TestBridge, string>(bridge => bridge.read())

    store.use(pending.bridge)
    store.clear()
    resolvePending('late-after-clear')
    await Promise.resolve()
    expect(store.get()).toBeNull()
  })

  it('resets state and unsubscribes on clear() without notifying listeners and ignores stale releases after remount', () => {
    const first = fakeBridge(Promise.resolve('initial'))
    const store = new SharedBridgeStore<TestBridge, string>(bridge => bridge.read())
    const notified = vi.fn()

    const stopFirst = store.use(first.bridge)
    first.push('live')
    store.subscribe(notified)

    store.clear()
    expect(first.stop).toHaveBeenCalledTimes(1)
    expect(store.get()).toBeNull()
    expect(notified).not.toHaveBeenCalled()

    // Remounting the same bridge starts a fresh lifecycle that the cleared release cannot tear down.
    const stopSecond = store.use(first.bridge)
    first.push('after-clear')
    stopFirst()
    expect(first.stop).toHaveBeenCalledTimes(1)
    expect(store.get()).toBe('after-clear')

    stopSecond()
    expect(first.stop).toHaveBeenCalledTimes(2)
    expect(store.get()).toBeNull()
  })
})

describe('useSharedBridgeValue', () => {
  function Viewer({ store, bridge }: { readonly store: SharedBridgeStore<TestBridge, string>; readonly bridge: TestBridge | undefined }): ReactNode {
    const value = useSharedBridgeValue(store, bridge)
    return <span data-testid="value">{value ?? 'empty'}</span>
  }

  it('stays inactive when bridge is undefined, subscribes when active, and masks shared state when deactivated', async () => {
    const fake = fakeBridge(Promise.resolve('ready'))
    const store = new SharedBridgeStore<TestBridge, string>(bridge => bridge.read())

    const { rerender } = render(<Viewer store={store} bridge={undefined} />)
    expect(screen.getByTestId('value')).toHaveTextContent('empty')
    expect(fake.read).not.toHaveBeenCalled()

    rerender(<Viewer store={store} bridge={fake.bridge} />)
    await act(async () => { await Promise.resolve() })
    expect(fake.read).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('value')).toHaveTextContent('ready')

    // Keep another consumer active while this component turns off.
    const hold = store.use(fake.bridge)
    rerender(<Viewer store={store} bridge={undefined} />)
    expect(store.get()).toBe('ready')
    expect(screen.getByTestId('value')).toHaveTextContent('empty')

    hold()
    expect(fake.stop).toHaveBeenCalledTimes(1)
    expect(store.get()).toBeNull()
  })
})
