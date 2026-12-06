// @vitest-environment node
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { comparePrereleaseVersions, parsePrereleaseVersion } from '../../../src/main/agents/clientVersions'
import { GrokRpc, GrokUncertain } from '../../../src/main/agents/grokRpc'
import type { InteractiveProcess } from '../../../src/main/agents/git/gitLauncher'
import {
  AcpStdioJsonRpc,
  acpFrameSchema,
  acpRpcMessages,
  pickSafeEnvironment,
  safeEnvironmentSet,
  StdioJsonRpc,
  TEMP_ENVIRONMENT_KEYS,
  USER_ENVIRONMENT_KEYS,
  XDG_ENVIRONMENT_KEYS,
  type AcpFrame,
  type RpcWaiterApply,
} from '../../../src/main/agents/stdioJsonRpc'

class TestUncertain extends Error {}
class TestRejected extends Error {
  constructor(readonly code?: number, readonly operation?: string) {
    super('rejected')
  }
}

class ValueTestRpc extends StdioJsonRpc<AcpFrame> {
  request(method: string, params: unknown, timeoutMs = this.timeoutMs): Promise<unknown> {
    return this.requestValue(method, params, timeoutMs)
  }
}

class TimeoutPolicyTestRpc extends StdioJsonRpc<AcpFrame> {
  request(method: string, params: unknown, apply: RpcWaiterApply = () => undefined): Promise<void> {
    return this.requestApplied(method, params, apply)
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
  }) as unknown as EventEmitter & InteractiveProcess & {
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

  it('skips non-JSON banner lines when ignoreNonJsonLines is set and resolves direct value requests', async () => {
    const { child, written } = fakeChild()
    const received: AcpFrame[] = []
    const lost = vi.fn()
    const rpc = new ValueTestRpc({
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

    const pending = rpc.request('ping', { ok: true })
    expect(JSON.parse(written[0]!)).toEqual({ jsonrpc: '2.0', id: 1, method: 'ping', params: { ok: true } })

    child.stdout.write('starting up...\n')
    child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'ready' })}\n`)
    child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { pong: 1 } })}\n`)

    await expect(pending).resolves.toEqual({ pong: 1 })
    expect(received).toEqual([{ jsonrpc: '2.0', method: 'ready' }])

    rpc.close()
    child.emit('close', 0, null)
    await rpc.closed
    expect(lost).toHaveBeenCalledTimes(1)
  })

  it('exposes alive and refuse on AcpStdioJsonRpc and respects dropPendingOnTimeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const acpPipe = fakeChild()
      const acpRpc = new AcpStdioJsonRpc({
        name: 'Test',
        child: acpPipe.child,
        timeoutMs: 1_000,
        receive: () => undefined,
        lost: () => undefined,
        uncertain: message => new TestUncertain(message),
        rejected: (error, operation) => new TestRejected(error?.code, operation),
        applyError: () => new TestUncertain('bad'),
      })
      expect(acpRpc.alive).toBe(true)
      acpRpc.refuse(7)
      expect(JSON.parse(acpPipe.written[0]!)).toEqual({
        jsonrpc: '2.0',
        id: 7,
        error: { code: -32601, message: 'Sotto does not handle this request.' },
      })
      acpRpc.close()
      acpPipe.child.emit('close', 0, null)
      await acpRpc.closed
      expect(acpRpc.alive).toBe(false)

      const { child } = fakeChild()
      const rpc = new TimeoutPolicyTestRpc({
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

  it('honors live timeoutMs overrides, Grok destroyed-stdin reply wording, and non-Error serialization throws', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { child } = fakeChild()
      const rpc = new GrokRpc('grok', [], process.cwd(), process.env, 15_000, () => undefined, () => undefined, () => child)
      ;(rpc as unknown as { timeoutMs: number }).timeoutMs = 2_000

      const pending = rpc.request('session/new', {})
      const expectation = expect(pending).rejects.toThrow('Grok did not acknowledge the operation in time.')
      await vi.advanceTimersByTimeAsync(2_000)
      await expectation

      child.stdin.destroy()
      await expect(rpc.reply(9, { ok: true })).rejects.toThrow(new GrokUncertain('Grok answer delivery is uncertain.'))

      rpc.close()
      child.emit('close', 0, null)
      await rpc.closed

      const second = fakeChild()
      const rpc2 = new GrokRpc('grok', [], process.cwd(), process.env, 5_000, () => undefined, () => undefined, () => second.child)
      await expect(rpc2.request('bad', { toJSON() { throw 'serialization failed' } })).rejects.toBe('serialization failed')
      second.child.emit('close', 0, null)
      await rpc2.closed
    } finally {
      vi.useRealTimers()
    }
  })

  it('scans only each incoming chunk and joins fragments once per frame', async () => {
    const { child } = fakeChild()
    const received: AcpFrame[] = []
    let resolveReceived!: () => void
    const done = new Promise<void>(resolve => { resolveReceived = resolve })
    const rpc = new AcpStdioJsonRpc({
      name: 'Test',
      child,
      timeoutMs: 5_000,
      receive: frame => { received.push(frame); resolveReceived() },
      lost: () => undefined,
      uncertain: message => new TestUncertain(message),
      rejected: (error, operation) => new TestRejected(error?.code, operation),
      applyError: () => new TestUncertain('bad'),
    })

    const payload = JSON.stringify({ jsonrpc: '2.0', method: 'chunked', params: { text: 'a'.repeat(40_000) } }) + '\n'
    const searchedLengths: number[] = []
    const originalIndexOf = String.prototype.indexOf
    const spy = vi.spyOn(String.prototype, 'indexOf').mockImplementation(function (this: string, search: string, position?: number) {
      if (search === '\n') searchedLengths.push(this.length)
      return originalIndexOf.call(this, search, position)
    })
    try {
      for (let i = 0; i < payload.length; i += 4_000) child.stdout.write(payload.slice(i, i + 4_000))
      await done
    } finally {
      spy.mockRestore()
    }

    // Only individual arriving chunks (<= 4,000 chars) are searched; never a growing concatenated buffer.
    expect(searchedLengths.length).toBeGreaterThanOrEqual(10)
    expect(Math.max(...searchedLengths)).toBeLessThanOrEqual(4_000)
    expect(received).toHaveLength(1)
    expect((received[0]?.params as { text: string }).text).toHaveLength(40_000)

    rpc.close()
    child.emit('close', 0, null)
    await rpc.closed
  })
})
