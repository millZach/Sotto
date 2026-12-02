// @vitest-environment node
import { PassThrough } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SocketFrames } from '../../../src/host/socketFrames'
import { SOCKET_DISCONNECTS_FILE, SOCKET_DISCONNECTS_PER_RUN, socketDisconnects, type SocketCloseInfo, type SocketDisconnectEvent } from '../../../src/host/socketDisconnects'
import { startSocketServer } from '../../../src/host/socketServer'
import { HostRequestUnanswered, SocketHostService } from '../../../src/main/agents/socketHostService'
import { PairedClients } from '../../../src/main/agents/pairing'
import type { HostService } from '../../../src/main/agents/hostService'
import { emptyDesktopState } from '../../../src/main/hosts/inactiveLocalHost'
import { HOST_MAX_FRAME_BYTES } from '../../../src/shared/hostProtocol'
import type { AgentState, AgentThreadDetailUpdate } from '../../../src/shared/agents'

function socketPair(): { client: PassThrough; server: PassThrough } {
  const client = new PassThrough()
  const server = new PassThrough()
  client.on('data', chunk => server.push(chunk))
  server.on('data', chunk => client.push(chunk))
  client.on('end', () => server.push(null))
  server.on('end', () => client.push(null))
  return { client, server }
}

const HOST_ID = '22222222-2222-4222-8222-222222222222'

function minimalHostService(): {
  service: HostService
  emitShell: () => void
  emitDetail: () => void
} {
  const listeners = new Set<(state: AgentState) => void>()
  const detailListeners = new Set<(detail: AgentThreadDetailUpdate) => void>()
  const state = emptyDesktopState(HOST_ID)
  state.host.connected = true
  state.connection = 'connected'
  state.host.projects = [{ id: 'project', title: 'Project', path: '/repo' }]
  state.host.threads = [{ id: 'thread', projectId: 'project', title: 'Task', modelId: '', status: 'idle', messages: [], requests: [] }]
  const detail = { threadId: 'thread', revision: 1, messages: [], activities: [] }
  const service = {
    hostId: () => HOST_ID,
    state: () => state,
    shell: () => state,
    view: () => state,
    threadDetail: () => detail,
    subscribe: (listener: (next: AgentState) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
    subscribeThreadDetail: (listener: (next: AgentThreadDetailUpdate) => void) => { detailListeners.add(listener); return () => detailListeners.delete(listener) },
    command: async () => state,
    events: () => [],
    latestSeq: () => 0,
    close: async () => undefined,
  } as unknown as HostService
  return {
    service,
    emitShell: () => {
      const next: AgentState = {
        ...state,
        host: {
          ...state.host,
          threads: state.host.threads.map(thread => ({ ...thread, title: `Task ${Date.now()}` })),
        },
      }
      for (const listener of listeners) listener(next)
    },
    emitDetail: () => {
      for (const listener of detailListeners) listener({ threadId: 'thread', revision: 2, messages: [], activities: [] })
    },
  }
}

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

describe('socketDisconnects diagnostics writer', () => {
  it('writes bounded privacy-safe JSONL records and stops at SOCKET_DISCONNECTS_PER_RUN', async () => {
    const writes: { path: string; line: string }[] = []
    const record = socketDisconnects('/tmp/sotto-test', async (path, line) => { writes.push({ path, line }) }, () => new Date('2026-12-01T20:00:00.000Z'))
    record({
      side: 'client',
      route: 'tailnet',
      reason: 'stream-error',
      ageMs: 1234.6,
      lastProgressMs: 55.2,
      queuedBytes: 0,
      writableLength: 0,
      pending: 2,
      listenerErrors: 1,
      streamErrorCode: 'ECONNRESET',
    })
    for (let i = 0; i < SOCKET_DISCONNECTS_PER_RUN + 10; i++) {
      record({ side: 'host', route: 'tailnet', peerKind: 'desktop', reason: 'stream-end', ageMs: 100, lastProgressMs: 10, queuedBytes: 0, writableLength: 0, inFlight: 1, count: 3 })
    }
    await vi.waitFor(() => expect(writes).toHaveLength(SOCKET_DISCONNECTS_PER_RUN))
    expect(writes[0]!.path.endsWith(SOCKET_DISCONNECTS_FILE)).toBe(true)
    expect(JSON.parse(writes[0]!.line)).toEqual({
      at: '2026-12-01T20:00:00.000Z',
      side: 'client',
      route: 'tailnet',
      reason: 'stream-error',
      ageMs: 1235,
      lastProgressMs: 55,
      queuedBytes: 0,
      writableLength: 0,
      pending: 2,
      listenerErrors: 1,
      streamErrorCode: 'ECONNRESET',
    })
  })
})

describe('SocketFrames close reasons', () => {
  it('reports send-over-cap, invalid-frame-header, and stream-error errno code', () => {
    const reasons: (SocketCloseInfo | undefined)[] = []
    const pair1 = socketPair()
    const frames1 = new SocketFrames(pair1.client, true, () => undefined)
    frames1.onClose(() => reasons.push(frames1.lastClose))
    expect(frames1.sendText('x'.repeat(HOST_MAX_FRAME_BYTES + 1))).toBe(false)
    expect(reasons[0]).toMatchObject({ reason: 'send-over-cap' })

    const pair2 = socketPair()
    const frames2 = new SocketFrames(pair2.client, true, () => undefined)
    frames2.onClose(() => reasons.push(frames2.lastClose))
    // RSV2 set -> invalid header
    frames2.feed(Buffer.from([0xa1, 0x00]))
    expect(reasons[1]).toMatchObject({ reason: 'invalid-frame-header' })

    const pair3 = socketPair()
    const frames3 = new SocketFrames(pair3.client, true, () => undefined)
    frames3.onClose(() => reasons.push(frames3.lastClose))
    const err = Object.assign(new Error('secret path /home/zach/file'), { code: 'ECONNRESET' })
    pair3.client.emit('error', err)
    expect(reasons[2]).toMatchObject({ reason: 'stream-error', streamErrorCode: 'ECONNRESET' })
    expect(JSON.stringify(reasons[2])).not.toContain('secret path')
  })
})

describe('SocketHostService listener isolation and disconnect diagnostics', () => {
  it('keeps the socket open when state or detail subscribers throw, tracks listenerErrors, and records host route on close', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-sock-diag-'))
    dirs.push(dir)
    const pairing = new PairedClients(dir)
    await pairing.load()
    const { service, emitShell, emitDetail } = minimalHostService()
    const hostEvents: SocketDisconnectEvent[] = []
    const clientEvents: SocketDisconnectEvent[] = []
    const server = await startSocketServer({
      service,
      pairing,
      sottoVersion: '0.1.44-owl.20261201.1',
      onDisconnect: event => hostEvents.push(event),
    })
    try {
      const code = pairing.issuePairingCode()
      const url = `http://127.0.0.1:${server.descriptor.port}`
      const paired = await SocketHostService.pair(url, code.code, 'Desktop')
      const client = new SocketHostService({
        url,
        token: paired.token,
        clientVersion: '0.1.44-owl.20261201.1',
        route: 'tailnet',
        onDisconnect: event => clientEvents.push(event),
      })
      await client.connect()
      await client.observe(['thread'], true)

      let observedState = 0
      let observedDetail = 0
      client.subscribe(() => { throw new Error('downstream state subscriber bug') })
      client.subscribe(() => { observedState += 1 })
      client.subscribeThreadDetail(() => { throw new Error('downstream detail subscriber bug') })
      client.subscribeThreadDetail(() => { observedDetail += 1 })

      emitShell()
      await vi.waitFor(() => expect(observedState).toBeGreaterThanOrEqual(1))
      emitDetail()
      await vi.waitFor(() => expect(observedDetail).toBeGreaterThanOrEqual(1))
      expect(client.connected()).toBe(true)
      expect(clientEvents).toHaveLength(0)

      await client.close()
      await vi.waitFor(() => expect(clientEvents).toHaveLength(1))
      await vi.waitFor(() => expect(hostEvents.length).toBeGreaterThanOrEqual(1))
      expect(clientEvents[0]).toMatchObject({ side: 'client', route: 'tailnet', reason: 'client-close', listenerErrors: 2 })
      expect(hostEvents[0]).toMatchObject({ side: 'host', route: 'loopback', peerKind: 'desktop' })
    } finally {
      await server.close()
    }
  })

  it('maps unrecognised push event names to unknown-event rather than logging raw peer strings', () => {
    const clientEvents: SocketDisconnectEvent[] = []
    const pair = socketPair()
    const client = new SocketHostService({
      url: 'http://127.0.0.1:1',
      token: 'tok',
      clientVersion: '0.1.44-owl.20261201.1',
      route: 'tailnet',
      onDisconnect: event => clientEvents.push(event),
    })
    const frames = new SocketFrames(pair.client, true, () => undefined)
    const internal = client as unknown as {
      frames: SocketFrames | undefined
      hostVersion: string | undefined
      receive: (text: string) => void
      disconnected: (f: SocketFrames) => void
    }
    internal.hostVersion = '0.1.44-owl.20261201.1'
    internal.frames = frames
    frames.onClose(() => internal.disconnected(frames))

    internal.receive(JSON.stringify({ v: 1, event: 'arbitrary-secret-event-name-from-peer' }))
    expect(clientEvents).toHaveLength(1)
    expect(clientEvents[0]).toMatchObject({ side: 'client', reason: 'unreadable-message', detail: 'unknown-event' })
    expect(JSON.stringify(clientEvents[0])).not.toContain('arbitrary-secret')
  })

  it('completes host and client disconnect cleanup and rejects pending requests even when onDisconnect throws', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-sock-diag-throw-'))
    dirs.push(dir)
    const pairing = new PairedClients(dir)
    await pairing.load()
    const { service } = minimalHostService()
    let releaseCommand: (() => void) | undefined
    const heldService = {
      ...service,
      command: (input: { type: string }) => input.type === 'rename-thread'
        ? new Promise<AgentState>(resolve => { releaseCommand = () => resolve(service.state()) })
        : Promise.resolve(service.state()),
    } as unknown as HostService
    const server = await startSocketServer({
      service: heldService,
      pairing,
      sottoVersion: '0.1.44-owl.20261201.1',
      onDisconnect: () => { throw new Error('host logger bug') },
    })
    try {
      const code = pairing.issuePairingCode()
      const url = `http://127.0.0.1:${server.descriptor.port}`
      const paired = await SocketHostService.pair(url, code.code, 'Desktop')
      const client = new SocketHostService({
        url,
        token: paired.token,
        clientVersion: '0.1.44-owl.20261201.1',
        route: 'tailnet',
        onDisconnect: () => { throw new Error('client logger bug') },
      })
      await client.connect()
      expect(server.peers()).toBe(1)

      const pending = client.command({ type: 'rename-thread', threadId: 'thread', title: 'Pending' })
      await vi.waitFor(() => expect(releaseCommand).toBeDefined())
      await client.close()
      await expect(pending).rejects.toSatisfy((error: unknown) => error instanceof HostRequestUnanswered && error.stage === 'closed')
      expect(client.connected()).toBe(false)
      await vi.waitFor(() => expect(server.peers()).toBe(0))
      releaseCommand?.()
    } finally {
      await server.close()
    }
  })

  it('sanitizes unexpected streamErrorCode and detail values at the writer boundary', async () => {
    const writes: string[] = []
    const record = socketDisconnects('/tmp/sotto-test', async (_path, line) => { writes.push(line) }, () => new Date('2026-12-01T20:00:00.000Z'))
    record({
      side: 'client',
      reason: 'receive-error',
      ageMs: 10,
      lastProgressMs: 5,
      queuedBytes: 0,
      writableLength: 0,
      streamErrorCode: 'bad code /home/zach/secret',
      detail: 'CustomError /secret/path',
    })
    await vi.waitFor(() => expect(writes).toHaveLength(1))
    expect(JSON.parse(writes[0]!)).toMatchObject({ streamErrorCode: 'UNKNOWN_CODE', detail: 'unknown' })
    expect(writes[0]).not.toContain('secret')
  })
})
