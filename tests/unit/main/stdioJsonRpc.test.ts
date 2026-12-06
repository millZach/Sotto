// @vitest-environment node
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { comparePrereleaseVersions, parsePrereleaseVersion } from '../../../src/main/agents/clientVersions'
import type { InteractiveProcess } from '../../../src/main/agents/git/gitLauncher'
import {
  acpFrameSchema,
  acpRpcMessages,
  pickSafeEnvironment,
  safeEnvironmentSet,
  StdioJsonRpc,
  TEMP_ENVIRONMENT_KEYS,
  USER_ENVIRONMENT_KEYS,
  XDG_ENVIRONMENT_KEYS,
  type AcpFrame,
} from '../../../src/main/agents/stdioJsonRpc'

class TestUncertain extends Error {}
class TestRejected extends Error {
  constructor(readonly code?: number, readonly operation?: string) {
    super('rejected')
  }
}

function fakeChild() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const written: string[] = []
  stdin.on('data', (chunk: Buffer) => written.push(chunk.toString('utf8')))
  const kill = vi.fn()
  const child = Object.assign(new EventEmitter(), {
    pid: 4242,
    stdin,
    stdout,
    stderr,
    kill,
  }) as unknown as InteractiveProcess & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    kill: ReturnType<typeof vi.fn>
  }
  return { child, written }
}

describe('stdioJsonRpc shared primitives', () => {
  it('builds exact safe environment allow-lists without leaking provider keys', () => {
    const allow = safeEnvironmentSet(['comspec'], TEMP_ENVIRONMENT_KEYS, USER_ENVIRONMENT_KEYS, XDG_ENVIRONMENT_KEYS)
    expect(pickSafeEnvironment(allow, {
      PATH: '/bin',
      TEMP: '/tmp',
      USER: 'me',
      XDG_CONFIG_HOME: '/cfg',
      COMSPEC: 'cmd.exe',
      OPENAI_API_KEY: 'secret',
      GEMINI_API_KEY: 'secret',
    })).toEqual({
      PATH: '/bin',
      TEMP: '/tmp',
      USER: 'me',
      XDG_CONFIG_HOME: '/cfg',
      COMSPEC: 'cmd.exe',
    })
  })

  it('orders semver prereleases before releases and rejects unreadable strings', () => {
    expect(parsePrereleaseVersion('0.2.1-rc.2')).toEqual({ release: 2001, name: 'rc', pre: 2 })
    expect(parsePrereleaseVersion('not-a-version')).toBeUndefined()
    expect(comparePrereleaseVersions('0.2.1-rc.2', '0.2.1')).toBeLessThan(0)
    expect(comparePrereleaseVersions('0.2.1-alpha.1', '0.2.1-rc.1')).toBeLessThan(0)
    expect(comparePrereleaseVersions('0.2.1-rc.1', '0.2.1-rc.2')).toBeLessThan(0)
    expect(comparePrereleaseVersions('invalid', '0.0.1')).toBeLessThan(0)
    expect(comparePrereleaseVersions('invalid', 'also-invalid')).toBe(0)
  })

  it('skips non-JSON banner lines when ignoreNonJsonLines is set and resolves requestValue', async () => {
    const { child, written } = fakeChild()
    const received: AcpFrame[] = []
    const lost = vi.fn()
    const rpc = new StdioJsonRpc<AcpFrame>({
      child,
      timeoutMs: 5_000,
      parseFrame: value => acpFrameSchema.parse(value),
      receive: frame => { received.push(frame) },
      lost,
      messages: acpRpcMessages('Test'),
      uncertain: message => new TestUncertain(message),
      rejected: (error, operation) => new TestRejected(error?.code, operation),
      ignoreNonJsonLines: true,
    })

    expect(rpc.pid).toBe(4242)
    expect(rpc.alive).toBe(true)

    const pending = rpc.requestValue('ping', { ok: true })
    expect(JSON.parse(written[0]!)).toEqual({ jsonrpc: '2.0', id: 1, method: 'ping', params: { ok: true } })

    child.stdout.write('starting up...\n')
    child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'ready' })}\n`)
    child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { pong: 1 } })}\n`)

    await expect(pending).resolves.toEqual({ pong: 1 })
    expect(received).toEqual([{ jsonrpc: '2.0', method: 'ready' }])

    rpc.refuse(7)
    expect(JSON.parse(written[1]!)).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32601, message: 'Sotto does not handle this request.' },
    })

    rpc.close()
    child.emit('close', 0, null)
    await rpc.closed
    expect(rpc.alive).toBe(false)
    expect(lost).toHaveBeenCalledTimes(1)
  })

  it('drops timed-out waiters only when dropPendingOnTimeout allows it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { child } = fakeChild()
      const rpc = new StdioJsonRpc<AcpFrame>({
        child,
        timeoutMs: 1_000,
        parseFrame: value => acpFrameSchema.parse(value),
        receive: () => undefined,
        lost: () => undefined,
        messages: acpRpcMessages('Test'),
        uncertain: message => new TestUncertain(message),
        rejected: (error, operation) => new TestRejected(error?.code, operation),
        dropPendingOnTimeout: method => method !== 'keep',
      })

      let droppedApplied = false
      let resolveKept!: () => void
      const keptApplied = new Promise<void>(resolve => { resolveKept = resolve })
      const dropped = rpc.request('drop', {}, () => { droppedApplied = true })
      const kept = rpc.request('keep', {}, () => { resolveKept() })

      const assertions = Promise.all([
        expect(dropped).rejects.toBeInstanceOf(TestUncertain),
        expect(kept).rejects.toBeInstanceOf(TestUncertain),
      ])
      await vi.advanceTimersByTimeAsync(1_000)
      await assertions

      child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'late-drop' })}\n`)
      child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, result: 'late-keep' })}\n`)
      await keptApplied
      rpc.close()
      child.emit('close', 0, null)
      await rpc.closed

      expect(droppedApplied).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
