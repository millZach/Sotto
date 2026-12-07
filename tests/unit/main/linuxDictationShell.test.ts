// @vitest-environment node
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerQuitDrain } from '../../../src/main/app/quitDrain'
import { NativeRuntimeController } from '../../../src/main/app/bootstrap'
import { LinuxDictationShell } from '../../../src/main/hotkeys/linuxDictationShell'
import { DictationSocket } from '../../../src/main/hotkeys/dictationSocket'
import { ShellWidgetMonitor } from '../../../src/main/windows/shellWidgetMonitor'
import { DEFAULT_WIDGET_PALETTE } from '../../../src/shared/themeBranding'
import { DEFAULT_SETTINGS } from '../../../src/shared/settings'

const { readStat, writes } = vi.hoisted(() => ({ readStat: vi.fn(), writes: { fail: false } }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, readFileSync: (...args: Parameters<typeof fs.readFileSync>) =>
    args[0] === '/proc/self/stat' ? readStat() : fs.readFileSync(...args),
  renameSync: (...args: Parameters<typeof fs.renameSync>) => {
    if (writes.fail) throw new Error('Scripted state-write failure')
    return fs.renameSync(...args)
  } }
})

describe.skipIf(process.platform !== 'linux')('Linux shell resource lifecycle', () => {
  let runtime: string
  let shell: LinuxDictationShell
  let exitSource: EventEmitter
  let statePath: string
  let monitor: ShellWidgetMonitor
  let suppressed: ReturnType<typeof vi.fn<(value: boolean) => void>>
  beforeEach(() => {
    readStat.mockReset().mockReturnValue(`123 (sotto) S ${Array(18).fill('0').join(' ')} 12345678 999`)
    runtime = mkdtempSync(join(tmpdir(), 'sotto-shell-'))
    statePath = join(runtime, 'sotto/dictation-state.json')
    exitSource = new EventEmitter()
    writes.fail = false
    suppressed = vi.fn()
    monitor = new ShellWidgetMonitor('linux', runtime, suppressed)
    mkdirSync(monitor.path, { recursive: true })
    shell = new LinuxDictationShell(runtime, monitor,
      async () => true, () => 'top', vi.fn(), exitSource)
  })
  afterEach(() => { shell.dispose(); vi.restoreAllMocks(); vi.useRealTimers(); rmSync(runtime, { recursive: true, force: true }) })

  it('keeps the widget until startup publishes a live file, then restores it on disposal', async () => {
    expect(suppressed.mock.calls).toEqual([[false]])
    expect(existsSync(statePath)).toBe(false)
    await shell.start()
    expect(existsSync(statePath)).toBe(true)
    expect(suppressed.mock.calls).toEqual([[false], [true]])
    shell.dispose()
    expect(suppressed.mock.calls).toEqual([[false], [true], [false]])
    await shell.start()
    expect(existsSync(statePath)).toBe(false)
    expect(suppressed.mock.calls).toEqual([[false], [true], [false]])
  })

  it('keeps the widget when another listener holds the socket', async () => {
    const holder = new DictationSocket(runtime, async () => true)
    await holder.start()
    try {
      await expect(shell.start()).rejects.toThrow('already listening')
      expect(existsSync(statePath)).toBe(false)
      expect(suppressed.mock.calls).toEqual([[false]])
      expect(existsSync(holder.path)).toBe(true)
    } finally { holder.dispose() }
  })

  it('keeps the widget after an initial write failure and steps aside when publication recovers', async () => {
    vi.useFakeTimers()
    writes.fail = true
    await shell.start()
    expect(existsSync(statePath)).toBe(false)
    expect(suppressed.mock.calls).toEqual([[false]])
    writes.fail = false
    shell.place('left')
    await vi.advanceTimersByTimeAsync(50)
    expect(JSON.parse(readFileSync(statePath, 'utf8')).edge).toBe('left')
    expect(suppressed.mock.calls).toEqual([[false], [true]])
  })

  it('keeps suppression if a failed write leaves the live file, restores the widget if it is lost, and suppresses again on recovery', async () => {
    vi.useFakeTimers()
    await shell.start()
    await vi.advanceTimersByTimeAsync(50)
    writes.fail = true
    shell.place('left')
    expect(existsSync(statePath)).toBe(true)
    expect(suppressed.mock.calls).toEqual([[false], [true]])
    await vi.advanceTimersByTimeAsync(50)
    rmSync(statePath)
    shell.place('right')
    expect(existsSync(statePath)).toBe(false)
    expect(suppressed.mock.calls).toEqual([[false], [true], [false]])
    writes.fail = false
    shell.place('bottom')
    await vi.advanceTimersByTimeAsync(50)
    expect(JSON.parse(readFileSync(statePath, 'utf8')).edge).toBe('bottom')
    expect(suppressed.mock.calls).toEqual([[false], [true], [false], [true]])
  })

  it('requires the plugin folder too, even with a live file', async () => {
    vi.useFakeTimers()
    rmSync(monitor.path, { recursive: true })
    await shell.start()
    expect(existsSync(statePath)).toBe(true)
    expect(suppressed.mock.calls).toEqual([[false]])
    mkdirSync(monitor.path)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(suppressed).toHaveBeenLastCalledWith(true)
    rmSync(monitor.path, { recursive: true })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(suppressed).toHaveBeenLastCalledWith(false)
    mkdirSync(monitor.path)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(suppressed.mock.calls).toEqual([[false], [true], [false], [true]])
  })

  it('reads the main start time once at construction and keeps it across publication', async () => {
    expect(readStat).toHaveBeenCalledOnce()
    await shell.start()
    shell.publish({ status: 'listening', sessionId: 's', startedAt: 1, speaking: false,
      theme: 'system', palette: DEFAULT_WIDGET_PALETTE, reducedMotion: 'system', shortcut: 'F9', cancellable: true })
    shell.place('left')
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({ pid: process.pid, pidStart: 12345678 })
    expect(readStat).toHaveBeenCalledOnce()
  })

  it('starts and publishes without pidStart when proc cannot be read', async () => {
    shell.dispose()
    readStat.mockReset().mockImplementation(() => { throw new Error('PRIVATE BODY') })
    const log = vi.fn()
    shell = new LinuxDictationShell(runtime, new ShellWidgetMonitor('linux', runtime, vi.fn()),
      async () => true, () => 'top', log, exitSource)
    await expect(shell.start()).resolves.toBeUndefined()
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).not.toHaveProperty('pidStart')
    expect(log.mock.calls).toEqual([['native-dictation-pid-start-unavailable']])
    expect(readStat).toHaveBeenCalledOnce()
  })

  it.each([undefined, 'relative-runtime'])('opens Sotto without commands or shell state when the runtime path is %s', async runtimeDirectory => {
    shell.dispose()
    const dispatch = vi.fn(async () => true)
    const stateFailure = vi.fn()
    shell = new LinuxDictationShell(runtimeDirectory,
      new ShellWidgetMonitor('linux', runtime, suppressed),
      dispatch, () => 'top', stateFailure, exitSource)
    const windows = { createMainWindow: vi.fn(async () => undefined), createWidgetWindow: vi.fn(async () => undefined), showMain: vi.fn(async () => undefined),
      showWidget: vi.fn(async () => undefined), beginQuit: vi.fn(), dispose: vi.fn() }
    const log = vi.fn()
    const controller = new NativeRuntimeController({
      windows, dictationCommands: shell, log,
      settings: { get: async () => ({ ...DEFAULT_SETTINGS, startMinimized: false }) },
      hotkeys: { replace: vi.fn(() => ({ ok: true as const })), dispose: vi.fn() },
      startup: { set: vi.fn() }, tray: { update: vi.fn(), dispose: vi.fn() },
      installPermissions: () => vi.fn(), registerIpc: () => vi.fn(),
    })
    const startSocket = vi.spyOn(DictationSocket.prototype, 'start')
    suppressed.mockClear()
    await expect(controller.start()).resolves.toBeUndefined()
    expect(windows.createMainWindow).toHaveBeenCalledOnce()
    expect(windows.showMain).toHaveBeenCalledOnce()
    expect(windows.createWidgetWindow).toHaveBeenCalledOnce()
    expect(log.mock.calls).toEqual([['native-dictation-command-start-failed']])
    expect(startSocket).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
    shell.publish({ status: 'idle', theme: 'system', palette: DEFAULT_WIDGET_PALETTE,
      reducedMotion: 'system', shortcut: 'F9', cancellable: false })
    expect(existsSync(statePath)).toBe(false)
    expect(stateFailure).not.toHaveBeenCalled()
    expect(suppressed).not.toHaveBeenCalledWith(true)
    controller.dispose()
    await shell.start()
    expect(startSocket).not.toHaveBeenCalled()
    expect(exitSource.listenerCount('exit')).toBe(0)
  })

  it('unlinks listening state on the forced quit timeout without runtime disposal', async () => {
    const disposeMonitor = vi.spyOn(ShellWidgetMonitor.prototype, 'dispose')
    const disposeSocket = vi.spyOn(DictationSocket.prototype, 'dispose')
    vi.useFakeTimers()
    await shell.start()
    await vi.advanceTimersByTimeAsync(50)
    shell.publish({ status: 'listening', sessionId: 's', startedAt: 1, speaking: false,
      theme: 'system', palette: DEFAULT_WIDGET_PALETTE, reducedMotion: 'system', shortcut: 'F9', cancellable: true })
    expect(JSON.parse(readFileSync(statePath, 'utf8')).state).toBe('listening')
    const app = Object.assign(new EventEmitter(), { quit: vi.fn(), exit: vi.fn(() => exitSource.emit('exit')) })
    registerQuitDrain(app, () => new Promise<void>(() => undefined), vi.fn())
    app.emit('before-quit', { preventDefault: vi.fn() })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(existsSync(statePath)).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(app.exit).toHaveBeenCalledTimes(1)
    expect(app.quit).not.toHaveBeenCalled()
    expect(existsSync(statePath)).toBe(false)
    expect(exitSource.listenerCount('exit')).toBe(0)
    expect(suppressed).toHaveBeenLastCalledWith(false)
    expect(disposeMonitor).not.toHaveBeenCalled()
    expect(disposeSocket).not.toHaveBeenCalled()
    shell.dispose()
    expect(disposeMonitor).toHaveBeenCalledOnce()
    expect(disposeSocket).toHaveBeenCalledOnce()
    exitSource.emit('exit')
    await vi.advanceTimersByTimeAsync(100)
    expect(existsSync(statePath)).toBe(false)
  })

  it('removes the exit hook and state during ordinary disposal', async () => {
    await shell.start()
    expect(existsSync(statePath)).toBe(true)
    shell.dispose()
    shell.dispose()
    expect(existsSync(statePath)).toBe(false)
    expect(exitSource.listenerCount('exit')).toBe(0)
    expect(suppressed).toHaveBeenLastCalledWith(false)
  })

  it('does not construct a publisher when socket startup finishes after disposal', async () => {
    let release!: () => void
    let ready!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const listening = new Promise<void>(resolve => { ready = resolve })
    const startSocket = DictationSocket.prototype.start
    const start = vi.spyOn(DictationSocket.prototype, 'start').mockImplementation(async function (this: DictationSocket) {
      await startSocket.call(this)
      ready()
      await held
    })
    const pending = shell.start()
    await listening
    expect(start).toHaveBeenCalledTimes(1)
    shell.dispose()
    release()
    await pending
    expect(existsSync(statePath)).toBe(false)
    expect(existsSync(join(runtime, 'sotto/dictation.sock'))).toBe(false)
    await shell.start()
    expect(start).toHaveBeenCalledTimes(1)
    expect(existsSync(statePath)).toBe(false)
    expect(exitSource.listenerCount('exit')).toBe(0)
    expect(suppressed).not.toHaveBeenCalledWith(true)
  })
})
