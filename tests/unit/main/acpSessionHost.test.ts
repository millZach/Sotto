import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AgentHostSnapshot, AgentRequest } from '../../../src/shared/agents'
import { AtomicJsonStore, parseEntries } from '../../../src/main/storage/atomicJsonStore'
import {
  acpAliasBaseShape,
  acpOriginSchema,
  acpProjectListSchema,
  AcpThreadIndex,
  AcpTurnPlaces,
  type AcpLiveTurn,
  type AcpOrigin,
} from '../../../src/main/agents/acpAdapterState'
import { AcpSessionHost, type AcpPendingRequest, type AcpRpcHandle, type AcpSessionConnection } from '../../../src/main/agents/acpSessionHost'
import type { AgentHostCommand, AgentHostResult } from '../../../src/main/agents/host'
import { WatcherHistoryRefusal } from '../../../src/main/agents/watcherProfile'

const aliasSchema = z.object({
  sessionId: z.string().optional(),
  ...acpAliasBaseShape,
  runtimeMode: z.enum(['approval-required', 'full-access']).default('approval-required'),
  origins: z.array(acpOriginSchema).default([]),
})
type FakeAlias = z.infer<typeof aliasSchema>
type FakeIndex = AcpThreadIndex<AcpOrigin, FakeAlias>
type FakeTurn = AcpLiveTurn<AcpOrigin>

class FakeRpc implements AcpRpcHandle {
  readonly pid = 4242
  readonly written: unknown[] = []
  readonly replies: Array<{ id: string | number; result: unknown }> = []
  private resolveClosed!: () => void
  readonly closed: Promise<void>

  constructor() {
    this.closed = new Promise<void>(resolve => { this.resolveClosed = resolve })
  }
  close(): void { this.resolveClosed() }
  write(frame: unknown): void { this.written.push(frame) }
  async reply(id: string | number, result: unknown): Promise<void> { this.replies.push({ id, result }) }
}

type FakeConnection = AcpSessionConnection<FakeRpc>
type FakePending = AcpPendingRequest<FakeConnection>

class TestAcpHost extends AcpSessionHost<FakeAlias, FakeIndex, FakeRpc, FakeConnection, FakeTurn, FakePending> {
  loadCount = 0
  endedTurns: Array<{ id: string; status: string; error?: string | undefined }> = []
  guardCalls: string[] = []
  failLoadWith: Error | undefined

  timeoutMs: number

  constructor(dir: string, requestTimeoutMs = 200) {
    super({
      state: {
        connected: false,
        name: 'TestAcp',
        version: '1.0',
        projects: [],
        models: [],
        threads: [],
        capabilities: { projects: true, threads: true, submit: true, observe: true, questions: false, permissions: true, interrupt: true, messageOrigin: true, reconcile: true },
      },
      aliasStore: new AtomicJsonStore(join(dir, 'threads.json'), parseEntries(aliasSchema), () => ({})),
      projectStore: new AtomicJsonStore(join(dir, 'projects.json'), acpProjectListSchema.parse, () => []),
      requestTimeoutMs: () => this.timeoutMs,
      processLostMessage: 'TestAcp stopped unexpectedly.',
      openFailedMessage: 'A TestAcp thread could not be opened.',
    })
    this.timeoutMs = requestTimeoutMs
  }

  async connect(): Promise<AgentHostSnapshot> {
    this.aliases = await this.aliasStore.read()
    this.aliasesLoaded = true
    for (const id of this.forgottenAliasIds) delete this.aliases[id]
    this.state.projects = await this.projectStore.read()
    this.state.connected = true
    return this.current()
  }

  protected sessionIdOf(alias: FakeAlias): string | undefined { return alias.sessionId }
  protected createIndex(alias: FakeAlias): FakeIndex { return new AcpThreadIndex(alias) }
  protected assertGeneration(generation: number): void {
    if (generation !== this.generation) throw new Error('generation changed')
  }
  protected async guardSessionAccess(id: string): Promise<void> { this.guardCalls.push(id) }
  protected async load(id: string): Promise<FakeConnection> {
    this.loadCount++
    if (this.failLoadWith) throw this.failLoadWith
    const rpc = new FakeRpc()
    this.processes.add(rpc)
    const conn: FakeConnection = { rpc, clientRevision: this.clientRevision, closing: false }
    this.connections.set(id, conn)
    this.thread(id)
    return conn
  }
  protected endTurn(id: string, status: 'completed' | 'interrupted' | 'failed', error?: string): void {
    const turn = this.turns.get(id)
    if (!turn || turn.ended) return
    turn.ended = true
    turn.taken = true
    turn.wake?.()
    this.endedTurns.push({ id, status, error })
  }
  protected declinePending(): unknown { return { outcome: { outcome: 'cancelled' } } }
  protected async executeGuarded(command: AgentHostCommand, watcherGuard?: () => void): Promise<AgentHostResult> {
    if (command.type === 'create-project') return this.createProject(command)
    if (command.type === 'interrupt') {
      const alias = this.aliases[command.threadId]
      if (!alias) throw new Error('missing alias')
      return this.interrupt(command.threadId, alias, watcherGuard)
    }
    throw new Error('unsupported')
  }

  // Test helpers exposing protected base methods
  addAlias(id: string, sessionId?: string): void {
    this.aliases[id] = {
      ...(sessionId ? { sessionId } : {}),
      projectId: 'p1',
      cwd: '/repo',
      title: `Thread ${id}`,
      createdAt: '2026-12-06T00:00:00Z',
      modelId: 'm1',
      runtimeMode: 'approval-required',
      turns: 0,
      origins: [],
      answeredRequestIds: [],
    }
  }
  async openForTest(id: string): Promise<FakeConnection> { return this.open(id) }
  setTurn(id: string, turn: FakeTurn): void { this.turns.set(id, turn) }
  markTaken(id: string): void { this.taken(id) }
  waitTaken(commandId: string, turn: FakeTurn): Promise<AgentHostResult> { return this.awaitTaken(commandId, turn, this.generation) }
  addPending(id: string, requestId: string, conn: FakeConnection): void {
    const request: AgentRequest = { id: requestId, kind: 'permission', text: 'Run?', options: [] }
    this.pending.set(requestId, { threadId: id, wireId: 7, request, connection: conn, answering: false })
    this.thread(id).requests.push(request)
  }
  triggerProcessLost(id: string, conn: FakeConnection): void { this.processLost(id, conn) }
  bumpClientRevisionAndOutdate(id: string): void { this.clientRevision++; this.outdated.add(id); this.emit() }
  triggerOpenFailed(id: string, error: unknown): void { this.markOpenFailed(id, error) }
  hasConnection(id: string): boolean { return this.connections.has(id) }
}

describe('AcpSessionHost', () => {
  const dirs: string[] = []

  afterEach(async () => {
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
  })

  it('opens, tracks outdated client revisions, handles process loss, and forgets threads cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-host-'))
    dirs.push(dir)
    const host = new TestAcpHost(dir)
    await host.connect()
    host.addAlias('t1', 'sess-1')

    const conn1 = await host.openForTest('t1')
    expect(host.loadCount).toBe(1)
    expect(await host.openForTest('t1')).toBe(conn1)
    expect(host.loadCount).toBe(1)

    // Marking outdated while idle stops the session; an observed thread reopens on the new clientRevision.
    host.observeThreads(['t1'])
    host.bumpClientRevisionAndOutdate('t1')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(host.loadCount).toBe(2)
    expect(host.hasConnection('t1')).toBe(true)

    // Process loss clears pending requests and fails any running turn with processLostMessage.
    const conn2 = await host.openForTest('t1')
    host.setTurn('t1', { places: new AcpTurnPlaces('test', 'u1'), origin: undefined, taken: true, ended: false, wake: undefined })
    host.addPending('t1', 'req-1', conn2)
    host.triggerProcessLost('t1', conn2)
    expect(host.hasConnection('t1')).toBe(false)
    expect(host.endedTurns).toContainEqual({ id: 't1', status: 'failed', error: 'TestAcp stopped unexpectedly.' })
    expect((await host.snapshot()).threads.find(t => t.id === 't1')?.requests).toEqual([])

    // forgetThread removes alias and thread state.
    await host.forgetThread('t1')
    expect((await host.snapshot()).threads.find(t => t.id === 't1')).toBeUndefined()
    host.disconnect()
    await host.closed()
  })

  it('wakes awaitTaken when taken, returns uncertain on timeout or disconnect, and declines pending requests on interrupt/disconnect', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-host-'))
    dirs.push(dir)
    const host = new TestAcpHost(dir, 40)
    await host.connect()
    host.addAlias('t1', 'sess-1')
    const conn = await host.openForTest('t1')

    const turn1: FakeTurn = { places: new AcpTurnPlaces('test', 'u1'), origin: undefined, taken: false, ended: false, wake: undefined }
    host.setTurn('t1', turn1)
    const wait1 = host.waitTaken('cmd-1', turn1)
    host.markTaken('t1')
    expect(await wait1).toEqual({ accepted: true })

    // Dynamic timeout getter is read on each awaitTaken call, not frozen at construction.
    host.timeoutMs = 25
    const turn2: FakeTurn = { places: new AcpTurnPlaces('test', 'u2'), origin: undefined, taken: false, ended: false, wake: undefined }
    host.setTurn('t1', turn2)
    expect(await host.waitTaken('cmd-2', turn2)).toEqual({ accepted: false, uncertain: true })

    // Interrupt declines unanswered requests and sends session/cancel.
    host.addPending('t1', 'req-int', conn)
    await host.execute({ type: 'interrupt', commandId: 'cmd-int', threadId: 't1' })
    expect(conn.rpc.replies).toEqual([{ id: 7, result: { outcome: { outcome: 'cancelled' } } }])
    expect(conn.rpc.written).toContainEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'sess-1' } })

    // Disconnect declines waiting requests and settles active turns.
    host.addPending('t1', 'req-disc', conn)
    host.disconnect()
    expect(conn.rpc.written).toContainEqual({ jsonrpc: '2.0', id: 7, result: { outcome: { outcome: 'cancelled' } } })
    await host.closed()
  })

  it('validates createProject, refreshThread, and WatcherHistoryRefusal in markOpenFailed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-host-'))
    dirs.push(dir)
    const host = new TestAcpHost(dir)
    await host.connect()

    await expect(host.execute({ type: 'create-project', commandId: 'cmd-p0', projectId: 'p1', title: 'Rel', path: 'relative/path' }))
      .rejects.toThrow('TestAcp projects need an absolute folder.')
    expect(await host.execute({ type: 'create-project', commandId: 'cmd-p1', projectId: 'p1', title: 'Abs', path: dir }))
      .toEqual({ accepted: true })

    host.addAlias('no-sess')
    await expect(host.refreshThread('no-sess')).rejects.toThrow('This TestAcp thread has no confirmed session.')

    // WatcherHistoryRefusal marks the thread errored without setting host-level state.error.
    host.triggerOpenFailed('no-sess', new WatcherHistoryRefusal())
    expect((await host.snapshot()).error).toBeUndefined()

    // Generic error sets host-level state.error.
    host.triggerOpenFailed('no-sess', new Error(''))
    expect((await host.snapshot()).error).toBe('A TestAcp thread could not be opened.')

    host.disconnect()
    await host.closed()
  })
})
