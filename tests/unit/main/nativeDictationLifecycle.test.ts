// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

import { NativeDictationLifecycle } from '../../../src/main/app/nativeDictationLifecycle'
import { WIDGET_STATE } from '../../../src/shared/channels'
import type { WidgetSnapshot } from '../../../src/shared/dictation'
import { DEFAULT_WIDGET_PALETTE, widgetPaletteFor } from '../../../src/shared/themeBranding'

function snapshot(overrides: Partial<WidgetSnapshot> = {}): WidgetSnapshot {
  return {
    status: 'idle',
    theme: 'system',
    palette: DEFAULT_WIDGET_PALETTE,
    reducedMotion: 'system',
    shortcut: 'Ctrl+Shift+Space',
    cancellable: false,
    ...overrides,
  } as WidgetSnapshot
}

function listening(): WidgetSnapshot {
  return snapshot({
    status: 'listening',
    sessionId: 's',
    startedAt: 1,
    speaking: true,
    cancellable: true,
  })
}

function createHarness(showWidgetWhenIdle = true) {
  const sendToWidget = vi.fn(async () => true)
  const publishShellState = vi.fn()
  const lifecycle = new NativeDictationLifecycle({
    publishShellState,
    delivery: { sendToWidget },
    getTrayState: () => ({ dictating: false, autoPaste: true }),
    updateTray: vi.fn(),
    syncEscape: vi.fn(),
    showWidgetWhenIdle: () => showWidgetWhenIdle,
    log: vi.fn(),
  })
  return { lifecycle, sendToWidget, publishShellState }
}

describe('NativeDictationLifecycle widget presence', () => {
  it('hands a kept error to the native side, so a hold shortcut leaves the kept recording alone', async () => {
    const syncEscape = vi.fn()
    const lifecycle = new NativeDictationLifecycle({
      delivery: { sendToWidget: vi.fn(async () => true) },
      getTrayState: () => ({ dictating: false, autoPaste: true }),
      updateTray: vi.fn(),
      syncEscape,
      showWidgetWhenIdle: () => true,
      log: vi.fn(),
    })

    await lifecycle.publish(snapshot({ status: 'error', code: 'TRANSCRIPTION_FAILED', kept: true } as Partial<WidgetSnapshot>))

    expect(syncEscape).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error', kept: true }))
  })

  it('tells the widget whether main holds Escape, and never passes on a renderer\'s claim', async () => {
    let claimed = true
    const sendToWidget = vi.fn(async () => true)
    const lifecycle = new NativeDictationLifecycle({
      delivery: { sendToWidget },
      getTrayState: () => ({ dictating: false, autoPaste: true }),
      updateTray: vi.fn(),
      syncEscape: vi.fn(() => claimed),
      showWidgetWhenIdle: () => true,
      log: vi.fn(),
    })
    const listening = snapshot({ status: 'listening', sessionId: 's', startedAt: 0, speaking: false, cancellable: true } as Partial<WidgetSnapshot>)

    await lifecycle.publish(listening)
    expect(sendToWidget).toHaveBeenLastCalledWith(WIDGET_STATE, expect.objectContaining({ escapeClaimed: true }), true)

    // Another app holds Escape: the widget hears it is not claimed and keeps its cancel ×,
    // even when the renderer's publication says otherwise.
    claimed = false
    await lifecycle.publish({ ...listening, escapeClaimed: true })
    expect(sendToWidget).toHaveBeenLastCalledWith(WIDGET_STATE, expect.objectContaining({ escapeClaimed: undefined }), true)
  })

  it('keeps the widget revealed for idle snapshots so the resting sliver stays visible', async () => {
    const { lifecycle, sendToWidget } = createHarness()

    await lifecycle.publish(snapshot({ status: 'idle' }))

    expect(sendToWidget).toHaveBeenCalledWith(WIDGET_STATE, expect.anything(), true)
  })

  it('conceals idle snapshots when the idle-visibility setting is off', async () => {
    const { lifecycle, sendToWidget } = createHarness(false)

    await lifecycle.publish(snapshot({ status: 'idle' }))

    expect(sendToWidget).toHaveBeenCalledWith(WIDGET_STATE, expect.anything(), false)
  })

  it('reveals active dictation snapshots even when idle visibility is off', async () => {
    const { lifecycle, sendToWidget } = createHarness(false)

    await lifecycle.publish(listening())

    expect(sendToWidget).toHaveBeenCalledWith(WIDGET_STATE, expect.anything(), true)
  })

  it('keeps the idle sliver revealed after the main renderer disappears', async () => {
    const { lifecycle, sendToWidget } = createHarness()
    await lifecycle.publish(listening())

    lifecycle.rendererProcessGone('main')
    await Promise.resolve()

    expect(sendToWidget).toHaveBeenLastCalledWith(
      WIDGET_STATE,
      expect.objectContaining({ status: 'idle' }),
      true,
    )
  })

  it('conceals the fail-closed idle snapshot when idle visibility is off', async () => {
    const { lifecycle, sendToWidget } = createHarness(false)
    await lifecycle.publish(listening())

    lifecycle.rendererProcessGone('main')
    await Promise.resolve()

    expect(sendToWidget).toHaveBeenLastCalledWith(
      WIDGET_STATE,
      expect.objectContaining({ status: 'idle' }),
      false,
    )
  })
})

describe('NativeDictationLifecycle idle reporting', () => {
  it('reports idle before any snapshot, after idle snapshots, and after renderer loss', async () => {
    const { lifecycle } = createHarness()

    expect(lifecycle.isIdle()).toBe(true)

    await lifecycle.publish(listening())
    expect(lifecycle.isIdle()).toBe(false)

    await lifecycle.publish(snapshot({ status: 'idle' }))
    expect(lifecycle.isIdle()).toBe(true)

    await lifecycle.publish(listening())
    lifecycle.rendererProcessGone('main')
    expect(lifecycle.isIdle()).toBe(true)
  })

  it('skips idle seeding when dictation already became active while the widget was loading (#995)', async () => {
    const { lifecycle, sendToWidget } = createHarness()
    const idleSeed = snapshot({ status: 'idle' }) as Extract<WidgetSnapshot, { status: 'idle' }>

    await expect(lifecycle.publishIdle(idleSeed)).resolves.toBe(true)
    expect(sendToWidget).toHaveBeenCalledTimes(1)

    await lifecycle.publish(listening())
    expect(sendToWidget).toHaveBeenCalledTimes(2)

    await expect(lifecycle.publishIdle(idleSeed)).resolves.toBe(false)
    expect(sendToWidget).toHaveBeenCalledTimes(2)
    expect(lifecycle.isIdle()).toBe(false)
  })

  it('defers idle widget delivery until main is shown while still delivering active startup dictation (#995)', async () => {
    let mainReady = false
    const sendToWidget = vi.fn(async () => true)
    const publishShellState = vi.fn()
    const lifecycle = new NativeDictationLifecycle({
      delivery: { sendToWidget },
      publishShellState,
      getTrayState: () => ({ dictating: false, autoPaste: true }),
      updateTray: vi.fn(),
      syncEscape: vi.fn(),
      showWidgetWhenIdle: () => true,
      deferIdleDelivery: () => !mainReady,
      log: vi.fn(),
    })
    const idleSeed = snapshot({ status: 'idle' }) as Extract<WidgetSnapshot, { status: 'idle' }>

    // Returning user's renderer announces idle before showMain() finishes: do not create/deliver to widget yet.
    await expect(lifecycle.publish(idleSeed)).resolves.toBe(true)
    expect(sendToWidget).not.toHaveBeenCalled()
    expect(publishShellState).toHaveBeenCalledTimes(1)

    // An actual hotkey press during startup still delivers immediately to the widget.
    await expect(lifecycle.publish(listening())).resolves.toBe(true)
    expect(sendToWidget).toHaveBeenCalledTimes(1)

    // Once main has shown and dictation returns to idle, idle seeding delivers normally.
    mainReady = true
    await expect(lifecycle.publish(idleSeed)).resolves.toBe(true)
    expect(sendToWidget).toHaveBeenCalledTimes(2)
  })
})

describe('NativeDictationLifecycle theme presentation', () => {
  const fern = widgetPaletteFor({ lightTheme: 'fern', darkTheme: 'fern', customThemes: [] })
  const citrine = widgetPaletteFor({ lightTheme: 'citrine', darkTheme: 'citrine', customThemes: [] })

  function presentedHarness() {
    let presentation = { theme: 'system' as const, palette: fern, reducedMotion: 'system' as const }
    const sendToWidget = vi.fn(async () => true)
    const lifecycle = new NativeDictationLifecycle({
      delivery: { sendToWidget },
      getTrayState: () => ({ dictating: false, autoPaste: true }),
      updateTray: vi.fn(),
      syncEscape: vi.fn(),
      showWidgetWhenIdle: () => true,
      presentation: () => presentation,
      log: vi.fn(),
    })
    return {
      lifecycle,
      sendToWidget,
      choose(palette: typeof fern) { presentation = { ...presentation, palette } },
      delivered: () => sendToWidget.mock.calls.map(call => (call as unknown[])[1] as WidgetSnapshot),
    }
  }

  it('stamps main’s current palette over a renderer publication built from older settings', async () => {
    const harness = presentedHarness()
    await harness.lifecycle.publish(listening())
    expect(harness.delivered().at(-1)?.palette).toEqual(fern)
    expect(harness.delivered().at(-1)).toMatchObject({ status: 'listening', speaking: true })
  })

  it('repaints an active session live when the theme changes, without a new renderer publication', async () => {
    const harness = presentedHarness()
    await harness.lifecycle.publish(listening())
    harness.choose(citrine)

    await expect(harness.lifecycle.repaint()).resolves.toBe(true)

    expect(harness.sendToWidget).toHaveBeenCalledTimes(2)
    expect(harness.delivered().at(-1)).toMatchObject({ status: 'listening', sessionId: 's', palette: citrine })
  })

  it('leaves idle repainting to the idle publication', async () => {
    const harness = presentedHarness()
    await expect(harness.lifecycle.repaint()).resolves.toBe(false)
    await harness.lifecycle.publish(snapshot({ status: 'idle' }))
    await expect(harness.lifecycle.repaint()).resolves.toBe(false)
    expect(harness.sendToWidget).toHaveBeenCalledTimes(1)
  })

  it('keeps the current palette on the idle snapshot after the main renderer disappears', async () => {
    const harness = presentedHarness()
    await harness.lifecycle.publish(listening())
    harness.choose(citrine)
    harness.lifecycle.rendererProcessGone('main')
    await vi.waitFor(() => expect(harness.delivered().at(-1)).toMatchObject({ status: 'idle', palette: citrine }))
  })
})

it('publishes shell state even if widget delivery fails and clears it on renderer loss', async () => {
  const { lifecycle, sendToWidget, publishShellState } = createHarness()
  sendToWidget.mockResolvedValue(false)
  await lifecycle.publish(listening())
  expect(publishShellState).toHaveBeenLastCalledWith(listening())
  lifecycle.rendererProcessGone('widget')
  expect(publishShellState).toHaveBeenCalledTimes(1)
  lifecycle.rendererProcessGone('main')
  expect(publishShellState).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'idle' }))
})
