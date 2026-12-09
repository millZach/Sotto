import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { AgentHostSnapshot, AgentRequest, AgentRuntimeMode, AgentThread } from '../../../src/shared/agents'
import { AtomicJsonStore, parseEntries } from '../../../src/main/storage/atomicJsonStore'
import {
  acpAliasBaseShape,
  acpOriginSchema,
  acpProjectListSchema,
  AcpThreadIndex,
  AcpTurnPlaces,
  activeAcpTurn,
  sha256Digest,
  type AcpLiveTurn,
  type AcpOrigin,
} from '../../../src/main/agents/acpAdapterState'
import {
  AcpSessionHost,
  type AcpClientUpdateOptions,
  type AcpConnectReady,
  type AcpNewAliasBase,
  type AcpPendingRequest,
  type AcpPreparedSend,
  type AcpRpcHandle,
  type AcpSessionConnection,
} from '../../../src/main/agents/acpSessionHost'
import { AntigravityAcpHost } from '../../../src/main/agents/antigravity'
import { CursorAcpHost } from '../../../src/main/agents/cursor'
import { DeepSeekAcpHost } from '../../../src/main/agents/deepseek'
import { HermesAcpHost } from '../../../src/main/agents/hermes'
import { OwnServerAcpHost } from '../../../src/main/agents/ownServerAcpHost'
import { ProviderUnavailable } from '../../../src/main/agents/providerProblem'
import type { AgentHostCommand, AgentHostResult } from '../../../src/main/agents/host'
import { WatcherHistoryRefusal, WatcherProfileRefusal } from '../../../src/main/agents/watcherProfile'

class FakeUncertain extends Error {}
class FakeRejected extends Error {}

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
  failReply: Error | undefined
  private resolveClosed!: () => void
  readonly closed: Promise<void>

  constructor() {
    this.closed = new Promise<void>(resolve => { this.resolveClosed = resolve })
  }
  close(): void { this.resolveClosed() }
  write(frame: unknown): void { this.written.push(frame) }
  async reply(id: string | number, result: unknown): Promise<void> {
    if (this.failReply) throw this.failReply
    this.replies.push({ id, result })
  }
}

type FakeConnection = AcpSessionConnection<FakeRpc>
type FakePending = AcpPendingRequest<FakeConnection>

class TestAcpHost extends AcpSessionHost<FakeAlias, FakeIndex, FakeRpc, FakeConnection, FakeTurn, FakePending> {
  loadCount = 0
  endedTurns: Array<{ id: string; status: string; error?: string | undefined }> = []
  guardCalls: string[] = []
  failLoadWith: Error | undefined
  failAttachWith: Error | undefined
  failCreateSessionWith: Error | undefined
  failPersistOnce = false
  persistGate: (() => Promise<void>) | undefined
  autoAcknowledgeSend = true
  restartsOnModeChange = true
  onStartProcessHook: (() => void) | undefined
  onFinishLoadHook: ((id: string, conn: FakeConnection) => Promise<void> | void) | undefined
  onCreateSessionHook: ((id: string, conn: FakeConnection) => Promise<void> | void) | undefined
  onPrepareSendHook: (() => Promise<void> | void) | undefined
  onBeforeCommitHook: (() => Promise<unknown> | undefined) | undefined
  ownServerLabel = 'Primary Server'
  createdThreadCalls = 0
  loadedThreadCalls = 0
  runtimeModeResolverCalls = 0
  dispatchedPrompts: Array<{ id: string; text: string }> = []
  private readonly defaultDir: string

  timeoutMs: number
  timeoutReads = 0
  currentCalls = 0
  activitySnapshotCalls = 0
  activityThreadCalls = 0
  threadValuesScans = 0
  threadValuesVisits = 0

  constructor(dir: string, requestTimeoutMs = 200, suppressWatcherHistoryError = false, name = 'TestAcp') {
    super({
      providerId: 'test-acp',
      state: {
        connected: false,
        name,
        version: '1.0',
        projects: [],
        models: [{ id: 'm1', provider: name, name: 'Model 1', ready: true, defaultReasoningEffort: 'medium', reasoningEfforts: ['low', 'medium', 'high'], runtimeModes: ['approval-required', 'full-access'] }],
        threads: [],
        capabilities: { projects: true, threads: true, submit: true, observe: true, questions: false, permissions: true, interrupt: true, messageOrigin: true, reconcile: true, configureThread: true, configureThreadModel: true },
      },
      aliasStore: new AtomicJsonStore(join(dir, 'threads.json'), parseEntries(aliasSchema), () => ({})),
      projectStore: new AtomicJsonStore(join(dir, 'projects.json'), acpProjectListSchema.parse, () => []),
      requestTimeoutMs: () => { this.timeoutReads++; return this.timeoutMs },
      processLostMessage: `${name} stopped unexpectedly.`,
      openFailedMessage: `A ${name} thread could not be opened.`,
      suppressWatcherHistoryError,
    })
    this.defaultDir = dir
    this.timeoutMs = requestTimeoutMs
    const countVisit = (): void => { this.threadValuesVisits++ }
    const originalValues = this.threads.values.bind(this.threads)
    this.threads.values = (): MapIterator<AgentThread> => {
      this.threadValuesScans++
      const inner = originalValues()
      return (function* (): MapIterator<AgentThread> {
        for (const item of inner) {
          countVisit()
          yield item
        }
        return undefined
      })()
    }
  }

  protected override current(historyFromEvents = false): AgentHostSnapshot {
    this.currentCalls++
    return super.current(historyFromEvents)
  }

  protected override activitySnapshot(historyFromEvents: boolean): AgentHostSnapshot {
    this.activitySnapshotCalls++
    return super.activitySnapshot(historyFromEvents)
  }

  protected override activityThread(id: string, historyFromEvents: boolean) {
    this.activityThreadCalls++
    return super.activityThread(id, historyFromEvents)
  }

  runConnectHost(prepare: (generation: number) => Promise<AcpConnectReady>): Promise<AgentHostSnapshot> {
    return this.connectHost(prepare)
  }

  runClientUpdateHost<Client, Context = void>(options: AcpClientUpdateOptions<Client, Context>): Promise<void> {
    return this.runClientUpdate(options)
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
  protected isUncertainError(error: unknown): boolean { return error instanceof FakeUncertain }
  protected isRejectedError(error: unknown): boolean { return error instanceof FakeRejected }
  protected createUncertainError(message: string): Error { return new FakeUncertain(message) }
  protected async guardSessionAccess(id: string): Promise<void> { this.guardCalls.push(id) }
  protected override async persist(): Promise<void> {
    if (this.persistGate) {
      const gate = this.persistGate
      this.persistGate = undefined
      await gate()
    }
    if (this.failPersistOnce) {
      this.failPersistOnce = false
      throw new Error('disk full')
    }
    return super.persist()
  }
  protected async startProcess(): Promise<FakeConnection> {
    this.loadCount++
    this.onStartProcessHook?.()
    if (this.failLoadWith) throw this.failLoadWith
    const rpc = new FakeRpc()
    this.processes.add(rpc)
    return { rpc, clientRevision: this.clientRevision, closing: false }
  }
  protected async attachLoadedSession(): Promise<void> {
    if (this.failAttachWith) throw this.failAttachWith
  }
  protected finishLoadedSession(id: string, _alias: FakeAlias, connection: FakeConnection): Promise<void> | void {
    void _alias
    return this.onFinishLoadHook?.(id, connection)
  }
  protected override onThreadLoaded(): void { this.loadedThreadCalls++ }
  protected override onThreadCreated(): void { this.createdThreadCalls++ }
  protected override restartsProcessOnModeChange(): boolean { return this.restartsOnModeChange }
  protected runtimeModeOf(command: { runtimeMode?: AgentRuntimeMode | undefined }): 'approval-required' | 'full-access' {
    this.runtimeModeResolverCalls++
    const mode = command.runtimeMode ?? 'approval-required'
    if (mode !== 'approval-required' && mode !== 'full-access') throw new Error('That permission mode is not supported by this provider.')
    return mode
  }
  protected createAlias(base: AcpNewAliasBase<'approval-required' | 'full-access'>): FakeAlias {
    return { ...base, turns: 0, origins: [], answeredRequestIds: [] }
  }
  protected async createNewSession(id: string, alias: FakeAlias, connection: FakeConnection, generation: number, watcherGuard?: () => void): Promise<void> {
    this.assertGeneration(generation)
    watcherGuard?.()
    alias.sessionId = `sess-${alias.title}`
    await this.persist()
    if (this.onCreateSessionHook) await this.onCreateSessionHook(id, connection)
    if (this.failCreateSessionWith) throw this.failCreateSessionWith
  }
  protected async prepareSend(
    command: Extract<AgentHostCommand, { type: 'send' }>,
    alias: FakeAlias,
  ): Promise<AcpPreparedSend<AcpOrigin, FakeTurn>> {
    if (this.onPrepareSendHook) await this.onPrepareSendHook()
    const origin: AcpOrigin = {
      messageId: command.messageId,
      commandId: command.commandId,
      digest: sha256Digest(command.text),
      createdAt: '2026-12-06T00:00:00Z',
      turn: alias.turns,
      attachments: [],
    }
    return {
      origin,
      createTurn: () => activeAcpTurn(this.providerId, origin),
      ownServer: () => ({ name: this.ownServerLabel, model: alias.modelId, host: 'local' }),
      beforeCommit: () => this.onBeforeCommitHook?.(),
      dispatch: () => {
        this.dispatchedPrompts.push({ id: command.threadId, text: command.text })
        if (this.autoAcknowledgeSend) this.taken(command.threadId)
      },
    }
  }
  protected answerPending(_pending: FakePending, command: Extract<AgentHostCommand, { type: 'answer' }>): unknown {
    void _pending
    return { outcome: { outcome: command.approved ? 'selected' : 'cancelled' } }
  }
  protected endTurn(id: string, status: 'completed' | 'interrupted' | 'failed', error?: string, acknowledged = true): void {
    const turn = this.turns.get(id)
    if (!turn || turn.ended) return
    turn.ended = true
    if (acknowledged) turn.taken = true
    turn.wake?.()
    this.endedTurns.push({ id, status, error })
  }
  protected declinePending(): unknown { return { outcome: { outcome: 'cancelled' } } }

  // Test helpers exposing protected base methods
  addAlias(id: string, sessionId?: string): void {
    this.aliases[id] = {
      ...(sessionId ? { sessionId } : {}),
      projectId: 'p1',
      cwd: this.defaultDir,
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
  dropConnection(id: string): void { this.connections.delete(id) }
  installReplacementConnection(id: string): FakeConnection {
    const rpc = new FakeRpc()
    this.processes.add(rpc)
    const conn: FakeConnection = { rpc, clientRevision: this.clientRevision, closing: false }
    this.connections.set(id, conn)
    this.loaded.add(id)
    this.thread(id).status = 'idle'
    return conn
  }
  isLoaded(id: string): boolean { return this.loaded.has(id) }
  originCount(id: string): number { return this.aliases[id]?.origins.length ?? 0 }
  turnCount(id: string): number { return this.aliases[id]?.turns ?? 0 }
  emitSnapshot(): void { this.emit(false) }
  streamAppend(id: string, text: string): void {
    this.thread(id)
    this.log.appendText(id, 'reply', text)
    this.emit(true)
  }
  seedReply(id: string): void {
    this.thread(id)
    this.log.add(id, { id: 'reply', role: 'assistant', text: 'First', createdAt: '2026-12-06T00:00:00Z' })
    this.emit(false)
  }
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

  it('enforces dynamic requestTimeoutMs deadlines deterministically with fake timers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-host-'))
    dirs.push(dir)
    const host = new TestAcpHost(dir, 5_000)
    await host.connect()
    host.addAlias('t1', 'sess-1')

    vi.useFakeTimers()
    try {
      // Initial 5,000 ms timeout stays pending past 20 ms until provider evidence arrives.
      const turnLong: FakeTurn = { places: new AcpTurnPlaces('test', 'u1'), origin: undefined, taken: false, ended: false, wake: undefined }
      host.setTurn('t1', turnLong)
      let settledLong: AgentHostResult | undefined
      const waitLong = host.waitTaken('cmd-long', turnLong).then(result => { settledLong = result; return result })
      await vi.advanceTimersByTimeAsync(20)
      expect(settledLong).toBeUndefined()
      host.markTaken('t1')
      expect(await waitLong).toEqual({ accepted: true })
      expect(host.timeoutReads).toBe(1)

      // Updating the getter to 20 ms keeps awaitTaken pending at 19 ms and times out at exactly 20 ms.
      host.timeoutMs = 20
      const turnShort: FakeTurn = { places: new AcpTurnPlaces('test', 'u2'), origin: undefined, taken: false, ended: false, wake: undefined }
      host.setTurn('t1', turnShort)
      let settledShort: AgentHostResult | undefined
      const waitShort = host.waitTaken('cmd-short', turnShort).then(result => { settledShort = result; return result })
      await vi.advanceTimersByTimeAsync(19)
      expect(settledShort).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(await waitShort).toEqual({ accepted: false, uncertain: true })
      expect(host.timeoutReads).toBe(2)
    } finally {
      vi.useRealTimers()
      host.disconnect()
      await host.closed()
    }
  })

  it('distinguishes local teardown from provider acknowledgement in awaitTaken and declines pending requests', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-host-'))
    dirs.push(dir)
    const host = new TestAcpHost(dir, 5_000)
    await host.connect()
    host.addAlias('t1', 'sess-1')
    const conn1 = await host.openForTest('t1')

    // Process loss before any provider response wakes awaitTaken as uncertain (never falsely acknowledged).
    const turnLost: FakeTurn = { places: new AcpTurnPlaces('test', 'u1'), origin: undefined, taken: false, ended: false, wake: undefined }
    host.setTurn('t1', turnLost)
    const waitLost = host.waitTaken('cmd-lost', turnLost)
    host.triggerProcessLost('t1', conn1)
    expect(await waitLost).toEqual({ accepted: false, uncertain: true })

    // Reopen and verify interrupt declines unanswered requests and sends session/cancel.
    const conn2 = await host.openForTest('t1')
    host.addPending('t1', 'req-int', conn2)
    await host.execute({ type: 'interrupt', commandId: 'cmd-int', threadId: 't1' })
    expect(conn2.rpc.replies).toEqual([{ id: 7, result: { outcome: { outcome: 'cancelled' } } }])
    expect(conn2.rpc.written).toContainEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'sess-1' } })

    // Disconnecting BEFORE any provider response returns uncertain and declines waiting requests.
    const turnDiscBefore: FakeTurn = { places: new AcpTurnPlaces('test', 'u2'), origin: undefined, taken: false, ended: false, wake: undefined }
    host.setTurn('t1', turnDiscBefore)
    const waitDiscBefore = host.waitTaken('cmd-disc-before', turnDiscBefore)
    host.addPending('t1', 'req-disc', conn2)
    host.disconnect()
    expect(await waitDiscBefore).toEqual({ accepted: false, uncertain: true })
    expect(conn2.rpc.written).toContainEqual({ jsonrpc: '2.0', id: 7, result: { outcome: { outcome: 'cancelled' } } })
    await host.closed()

    // Disconnecting AFTER a confirmed provider reply before awaitTaken resumes preserves { accepted: true }.
    const host2 = new TestAcpHost(dir, 5_000)
    await host2.connect()
    host2.addAlias('t1', 'sess-1')
    await host2.openForTest('t1')
    const turnDiscAfter: FakeTurn = { places: new AcpTurnPlaces('test', 'u3'), origin: undefined, taken: false, ended: false, wake: undefined }
    host2.setTurn('t1', turnDiscAfter)
    const waitDiscAfter = host2.waitTaken('cmd-disc-after', turnDiscAfter)
    host2.markTaken('t1')
    host2.disconnect()
    expect(await waitDiscAfter).toEqual({ accepted: true })
    await host2.closed()
  })

  it('validates createProject, refreshThread, and WatcherHistoryRefusal in markOpenFailed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-host-'))
    dirs.push(dir)
    const host = new TestAcpHost(dir, 200, false)
    await host.connect()

    await expect(host.execute({ type: 'create-project', commandId: 'cmd-p0', projectId: 'p1', title: 'Rel', path: 'relative/path' }))
      .rejects.toThrow('TestAcp projects need an absolute folder.')
    expect(await host.execute({ type: 'create-project', commandId: 'cmd-p1', projectId: 'p1', title: 'Abs', path: dir }))
      .toEqual({ accepted: true })

    host.addAlias('no-sess')
    await expect(host.refreshThread('no-sess')).rejects.toThrow(
      'This TestAcp thread has no confirmed provider session. Your thread is kept. Start a new thread to carry on.',
    )

    // Without suppressWatcherHistoryError (DeepSeek/Hermes), WatcherHistoryRefusal sets host-level state.error.
    host.triggerOpenFailed('no-sess', new WatcherHistoryRefusal())
    expect((await host.snapshot()).error).toBeTruthy()

    // Generic error falls back to openFailedMessage when message is empty.
    host.triggerOpenFailed('no-sess', new Error(''))
    expect((await host.snapshot()).error).toBe('A TestAcp thread could not be opened.')

    host.disconnect()
    await host.closed()

    // With suppressWatcherHistoryError (Cursor/Antigravity), WatcherHistoryRefusal leaves host-level state.error unset.
    const suppressingDir = await mkdtemp(join(tmpdir(), 'sotto-acp-host-'))
    dirs.push(suppressingDir)
    const suppressingHost = new TestAcpHost(suppressingDir, 200, true)
    await suppressingHost.connect()
    suppressingHost.addAlias('no-sess')
    suppressingHost.triggerOpenFailed('no-sess', new WatcherHistoryRefusal())
    expect((await suppressingHost.snapshot()).error).toBeUndefined()
    suppressingHost.disconnect()
    await suppressingHost.closed()
  })

  it('publishes streamed updates with zero full-snapshot copies, one changed-thread view per batch, and one item-count scan per flush', async () => {
    const measureSingleFlush = async (threadCount: number) => {
      const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-stream-'))
      dirs.push(dir)
      const host = new TestAcpHost(dir)
      await host.connect()
      for (let i = 0; i < threadCount; i++) {
        host.addAlias(`t-${i}`, `sess-${i}`)
        host.seedReply(`t-${i}`)
      }
      let deliveredBatches = 0
      const subscription = host.subscribeActivityChanges(() => { deliveredBatches++ }, { historyFromEvents: true })
      // Flush the mandatory initial whole-snapshot baseline publication before measuring streamed deltas.
      host.emitSnapshot()
      deliveredBatches = 0
      host.currentCalls = 0
      host.activitySnapshotCalls = 0
      host.activityThreadCalls = 0
      host.threadValuesScans = 0
      host.threadValuesVisits = 0

      // One streamed append into an idle publish window flushes immediately with zero full-snapshot builds.
      host.streamAppend('t-0', ' chunk')
      const single = {
        deliveredBatches,
        currentCalls: host.currentCalls,
        activitySnapshotCalls: host.activitySnapshotCalls,
        activityThreadCalls: host.activityThreadCalls,
        threadValuesScans: host.threadValuesScans,
        threadValuesVisits: host.threadValuesVisits,
      }

      // Sustained 40-chunk burst also never triggers a full snapshot and reads only the 1 changed thread per delivered batch.
      deliveredBatches = 0
      host.currentCalls = 0
      host.activitySnapshotCalls = 0
      host.activityThreadCalls = 0
      for (let chunk = 0; chunk < 40; chunk++) {
        host.streamAppend('t-0', ` word${chunk}`)
        await new Promise(resolve => setTimeout(resolve, 2))
      }
      await new Promise(resolve => setTimeout(resolve, 120))
      const burst = {
        deliveredBatches,
        currentCalls: host.currentCalls,
        activitySnapshotCalls: host.activitySnapshotCalls,
        activityThreadCalls: host.activityThreadCalls,
      }

      subscription()
      host.disconnect()
      await host.closed()
      return { single, burst }
    }

    const small = await measureSingleFlush(20)
    const large = await measureSingleFlush(200)

    // Single streamed flush: 0 full snapshots, 1 changed-thread view (independent of thread count), and exactly 1
    // ProviderSnapshotPublisher adapterItemCount scan (N thread visits, matching baseline behavior with no extra scan).
    expect(small.single).toEqual({
      deliveredBatches: 1,
      currentCalls: 0,
      activitySnapshotCalls: 0,
      activityThreadCalls: 1,
      threadValuesScans: 1,
      threadValuesVisits: 20,
    })
    expect(large.single).toEqual({
      deliveredBatches: 1,
      currentCalls: 0,
      activitySnapshotCalls: 0,
      activityThreadCalls: 1,
      threadValuesScans: 1,
      threadValuesVisits: 200,
    })

    // Sustained burst: 0 full snapshots and 1 changed-thread view per delivered batch at both 20 and 200 threads.
    expect(small.burst.deliveredBatches).toBeGreaterThan(0)
    expect(large.burst.deliveredBatches).toBeGreaterThan(0)
    expect(small.burst.currentCalls).toBe(0)
    expect(large.burst.currentCalls).toBe(0)
    expect(small.burst.activitySnapshotCalls).toBe(0)
    expect(large.burst.activitySnapshotCalls).toBe(0)
    expect(small.burst.activityThreadCalls).toBe(small.burst.deliveredBatches)
    expect(large.burst.activityThreadCalls).toBe(large.burst.deliveredBatches)
  })

  it('unifies create, configure, send, answer, and error-rollback lifecycle in AcpSessionHost', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-cmd-'))
    dirs.push(dir)
    const host = new TestAcpHost(dir, 200, false, 'AntigravityTest')

    // Disconnected and unsupported-command checks run before session work.
    await expect(host.execute({ type: 'steer', commandId: 'cmd-st', threadId: 't1', messageId: 'm-st', text: 'hi' }))
      .rejects.toThrow('AntigravityTest takes no message while it works. Queue this follow-up instead.')
    await expect(host.execute({ type: 'compact-thread', commandId: 'cmd-cmp', threadId: 't1' }))
      .rejects.toThrow('AntigravityTest cannot compact a thread.')
    await expect(host.execute({ type: 'create-project', commandId: 'cmd-p', projectId: 'p1', title: 'P', path: dir }))
      .rejects.toThrow('Connect AntigravityTest before managing threads.')

    await host.connect()
    // Vowel-initial provider names keep natural English article ("an AntigravityTest project").
    await expect(host.execute({ type: 'create-thread', commandId: 'cmd-t0', threadId: 't1', projectId: 'missing', title: 'T1', modelId: 'm1', runtimeMode: 'approval-required' }))
      .rejects.toThrow('Choose an AntigravityTest project first.')

    await host.execute({ type: 'create-project', commandId: 'cmd-p', projectId: 'p1', title: 'P', path: dir })
    expect(await host.execute({ type: 'create-thread', commandId: 'cmd-t1', threadId: 't1', projectId: 'p1', title: 'T1', modelId: 'm1', runtimeMode: 'approval-required' }))
      .toEqual({ accepted: true })
    // Idempotent create-thread on an existing confirmed thread succeeds without creating another process.
    const loadsAfterCreate = host.loadCount
    expect(await host.execute({ type: 'create-thread', commandId: 'cmd-t1-dup', threadId: 't1', projectId: 'p1', title: 'T1', modelId: 'm1', runtimeMode: 'approval-required' }))
      .toEqual({ accepted: true })
    expect(host.loadCount).toBe(loadsAfterCreate)

    // Configure model effort and runtime mode; mode change stops the session and reopens when observed.
    host.observeThreads(['t1'])
    let reopened!: () => void
    const reopenPromise = new Promise<void>(resolve => { reopened = resolve })
    host.onStartProcessHook = () => reopened()
    const cfg = await host.execute({ type: 'configure-thread', commandId: 'cmd-cfg', threadId: 't1', reasoningEffort: 'high', runtimeMode: 'full-access' })
    expect(cfg.accepted).toBe(true)
    expect(cfg.snapshot?.threads.find(t => t.id === 't1')?.runtimeMode).toBe('full-access')
    expect(cfg.snapshot?.threads.find(t => t.id === 't1')?.reasoningEffort).toBe('high')
    await reopenPromise
    host.onStartProcessHook = undefined
    expect(host.loadCount).toBeGreaterThan(loadsAfterCreate)

    // Send rolls back origin when watcherGuard fails, then succeeds cleanly on retry with the same commandId/messageId.
    await expect(host.executeFromWatcher({ type: 'send', commandId: 'cmd-s1', threadId: 't1', messageId: 'u1', text: 'hello' }, () => { throw new Error('watcher released') }))
      .rejects.toThrow('watcher released')
    expect(await host.execute({ type: 'send', commandId: 'cmd-s1', threadId: 't1', messageId: 'u1', text: 'hello' }))
      .toEqual({ accepted: true })
    expect(host.dispatchedPrompts).toEqual([{ id: 't1', text: 'hello' }])
    // Idempotent resend with same commandId + messageId succeeds; mismatched identity throws.
    expect(await host.execute({ type: 'send', commandId: 'cmd-s1', threadId: 't1', messageId: 'u1', text: 'hello' }))
      .toEqual({ accepted: true })
    await expect(host.execute({ type: 'send', commandId: 'cmd-s1', threadId: 't1', messageId: 'u-other', text: 'hello' }))
      .rejects.toThrow('This AntigravityTest message identity is already in use.')

    // Answer rolls back on persist failure, then delivers cleanly and marks delivery uncertain if rpc.reply fails.
    const conn = await host.openForTest('t1')
    host.addPending('t1', 'req-a1', conn)
    host.failPersistOnce = true
    await expect(host.execute({ type: 'answer', commandId: 'cmd-a1', threadId: 't1', requestId: 'req-a1', answer: '', approved: true }))
      .rejects.toThrow('disk full')
    expect(await host.execute({ type: 'answer', commandId: 'cmd-a1', threadId: 't1', requestId: 'req-a1', answer: '', approved: true }))
      .toEqual({ accepted: true })
    expect(conn.rpc.replies).toEqual([{ id: 7, result: { outcome: { outcome: 'selected' } } }])

    host.addPending('t1', 'req-a2', conn)
    conn.rpc.failReply = new Error('broken pipe')
    expect(await host.execute({ type: 'answer', commandId: 'cmd-a2', threadId: 't1', requestId: 'req-a2', answer: '', approved: true }))
      .toEqual({ accepted: false, uncertain: true })
    expect((await host.snapshot()).threads.find(t => t.id === 't1')?.requests[0]?.delivery).toBe('uncertain')

    // Rejected error during session attach wraps cleanly with recovery guidance.
    host.addAlias('t-rej', 'sess-rej')
    host.failAttachWith = new FakeRejected('session gone')
    await expect(host.openForTest('t-rej')).rejects.toThrow(
      'AntigravityTest could not open this thread’s saved provider session. Your Sotto history is kept. Start a new thread to carry on; Sotto will not resend earlier work.',
    )
    host.failAttachWith = undefined

    host.disconnect()
    await host.closed()
  })

  it('guards post-await connection loss, lazy pre-commit/ownServer hooks, and configure guard parity', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-races-'))
    dirs.push(dir)
    const host = new TestAcpHost(dir, 200, false, 'TestAcp')
    await host.connect()
    await host.execute({ type: 'create-project', commandId: 'cmd-p', projectId: 'p1', title: 'P', path: dir })

    // 1. create resolves runtimeModeOf exactly once (not again after awaiting cwd lookup).
    host.runtimeModeResolverCalls = 0
    expect(await host.execute({ type: 'create-thread', commandId: 'cmd-t1', threadId: 't1', projectId: 'p1', title: 'T1', modelId: 'm1', runtimeMode: 'approval-required' }))
      .toEqual({ accepted: true })
    expect(host.runtimeModeResolverCalls).toBe(1)

    // 2. Revocation/connection removal during final createNewSession step never marks the thread idle or loaded,
    //    and a replacement connection that already owns the thread is never overwritten to error.
    host.createdThreadCalls = 0
    host.onCreateSessionHook = id => { host.dropConnection(id) }
    expect(await host.execute({ type: 'create-thread', commandId: 'cmd-t2', threadId: 't2', projectId: 'p1', title: 'T2', modelId: 'm1', runtimeMode: 'approval-required' }))
      .toEqual({ accepted: false, uncertain: true })
    expect(host.isLoaded('t2')).toBe(false)
    expect(host.createdThreadCalls).toBe(0)
    expect((await host.snapshot()).threads.find(t => t.id === 't2')?.status).toBe('error')

    host.onCreateSessionHook = id => { host.installReplacementConnection(id) }
    expect(await host.execute({ type: 'create-thread', commandId: 'cmd-t2-rep', threadId: 't2-rep', projectId: 'p1', title: 'T2Rep', modelId: 'm1', runtimeMode: 'approval-required' }))
      .toEqual({ accepted: false, uncertain: true })
    expect(host.isLoaded('t2-rep')).toBe(true)
    expect((await host.snapshot()).threads.find(t => t.id === 't2-rep')?.status).toBe('idle')
    host.onCreateSessionHook = undefined

    // 3. Revocation/connection removal during finishLoadedSession never marks the thread idle or calls onThreadLoaded.
    host.addAlias('t-load-revoked', 'sess-revoked')
    host.loadedThreadCalls = 0
    host.onFinishLoadHook = id => { host.dropConnection(id) }
    await expect(host.openForTest('t-load-revoked')).rejects.toThrow('TestAcp’s connection changed while the thread was opening.')
    expect(host.loadedThreadCalls).toBe(0)
    expect(host.isLoaded('t-load-revoked')).toBe(false)
    host.onFinishLoadHook = undefined

    // 4. Connection loss right after prepareSend never adds a stranded origin or increments alias.turns.
    host.onPrepareSendHook = () => { queueMicrotask(() => { host.dropConnection('t1') }) }
    expect(await host.execute({ type: 'send', commandId: 'cmd-drop', threadId: 't1', messageId: 'u-drop', text: 'drop' }))
      .toEqual({ accepted: false, uncertain: true })
    expect(host.originCount('t1')).toBe(0)
    expect(host.turnCount('t1')).toBe(0)
    host.onPrepareSendHook = undefined

    // 5. beforeCommit starts ONLY after persist() resolves (rolling back on both disk failure and sync throw),
    //    and ownServer label is read after persist().
    host.failPersistOnce = true
    await expect(host.execute({ type: 'send', commandId: 'cmd-disk-send', threadId: 't1', messageId: 'u-disk-send', text: 'disk fail' }))
      .rejects.toThrow('disk full')
    expect(host.originCount('t1')).toBe(0)
    expect(host.turnCount('t1')).toBe(0)

    host.onBeforeCommitHook = () => { throw new Error('sync precommit failed') }
    await expect(host.execute({ type: 'send', commandId: 'cmd-sync-pre', threadId: 't1', messageId: 'u-sync-pre', text: 'sync fail' }))
      .rejects.toThrow('sync precommit failed')
    expect(host.originCount('t1')).toBe(0)
    expect(host.turnCount('t1')).toBe(0)

    let releasePersist!: () => void
    let persistStarted!: () => void
    const persistStartedPromise = new Promise<void>(resolve => { persistStarted = resolve })
    host.persistGate = () => { persistStarted(); return new Promise<void>(resolve => { releasePersist = resolve }) }
    let beforeCommitStarted = false
    host.onBeforeCommitHook = () => { beforeCommitStarted = true; return Promise.resolve() }
    const sending = host.execute({ type: 'send', commandId: 'cmd-order', threadId: 't1', messageId: 'u-order', text: 'ordered' })
    await persistStartedPromise
    expect(beforeCommitStarted).toBe(false)
    host.ownServerLabel = 'Renamed During Write'
    releasePersist()
    expect(await sending).toEqual({ accepted: true })
    expect(beforeCommitStarted).toBe(true)
    const turnActivity = (await host.snapshot()).threads.find(t => t.id === 't1')?.activities?.find(a => a.kind === 'turn')
    expect(turnActivity?.ownServer?.name).toBe('Renamed During Write')
    host.onBeforeCommitHook = undefined

    // 6. configure invokes watcherGuard twice when restartsProcessOnModeChange() is true (even on effort-only change),
    //    and once when restartsProcessOnModeChange() is false; refusing on the 2nd call leaves alias unchanged.
    let guardCalls = 0
    await expect(host.executeFromWatcher(
      { type: 'configure-thread', commandId: 'cmd-cfg-guard', threadId: 't1', reasoningEffort: 'low' },
      () => { guardCalls++; if (guardCalls === 2) throw new Error('second guard refused') },
    )).rejects.toThrow('second guard refused')
    expect(guardCalls).toBe(2)
    expect((await host.snapshot()).threads.find(t => t.id === 't1')?.reasoningEffort).toBe('medium')

    host.restartsOnModeChange = false
    let agyGuardCalls = 0
    expect(await host.executeFromWatcher(
      { type: 'configure-thread', commandId: 'cmd-cfg-once', threadId: 't1', reasoningEffort: 'low' },
      () => { agyGuardCalls++ },
    )).toMatchObject({ accepted: true })
    expect(agyGuardCalls).toBe(1)

    // 6b. Stale configure never overwrites a replacement thread created with the same ID during persist().
    let releaseCfgPersist!: () => void
    let cfgPersistEntered!: () => void
    const cfgPersistPromise = new Promise<void>(resolve => { cfgPersistEntered = resolve })
    host.persistGate = () => { cfgPersistEntered(); return new Promise<void>(resolve => { releaseCfgPersist = resolve }) }
    const staleConfigure = host.execute({ type: 'configure-thread', commandId: 'cmd-cfg-stale', threadId: 't1', reasoningEffort: 'high' })
    await cfgPersistPromise
    await host.forgetThread('t1')
    host.addAlias('t1', 'sess-replacement')
    releaseCfgPersist()
    await expect(staleConfigure).rejects.toThrow('This TestAcp thread does not exist.')
    expect((await host.snapshot()).threads.find(t => t.id === 't1')?.reasoningEffort).toBeUndefined()

    // 7. Real AntigravityAcpHost checks connected before steer/compact and syncs manualCompactionSupported from early commands.
    const agyDir = await mkdtemp(join(tmpdir(), 'sotto-agy-order-'))
    dirs.push(agyDir)
    const agy = new AntigravityAcpHost(agyDir)
    await expect(agy.execute({ type: 'steer', commandId: 'cmd-agy-s', threadId: 'x', messageId: 'm-x', text: 'hi' }))
      .rejects.toThrow('Connect Antigravity before managing threads.')
    await expect(agy.execute({ type: 'compact-thread', commandId: 'cmd-agy-c', threadId: 'x' }))
      .rejects.toThrow('Connect Antigravity before managing threads.')
    const fakeThread: AgentThread = { id: 'x', projectId: 'p', title: 'T', workingDirectory: agyDir, modelId: 'm', runtimeMode: 'approval-required', status: 'idle', messages: [], requests: [] }
    ;(agy as unknown as { onThreadLoaded(t: AgentThread, c: { commands?: Array<{ name: string }> }): void })
      .onThreadLoaded(fakeThread, { commands: [{ name: 'help' }] })
    expect(fakeThread.manualCompactionSupported).toBe(false)
    ;(agy as unknown as { onThreadCreated(t: AgentThread, a: unknown, cmd: unknown, c: { commands?: Array<{ name: string }> }): void })
      .onThreadCreated(fakeThread, {}, {}, { commands: [{ name: 'compact' }] })
    expect(fakeThread.manualCompactionSupported).toBe(true)

    host.disconnect()
    await host.closed()
    agy.disconnect()
    await agy.closed()
  })

  it('gives every ACP host providerId as its own data field', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-provider-id-'))
    dirs.push(dir)

    // Regression for Main freeze nightly crash: Playwright's Babel transform emits `this.<field> = void 0` for
    // TypeScript `abstract` property declarations, throwing TypeError when a subclass defines a getter-only accessor.
    expect(Object.getOwnPropertyDescriptor(AcpSessionHost.prototype, 'providerId')).toBeUndefined()
    expect(Object.getOwnPropertyDescriptor(OwnServerAcpHost.prototype, 'providerId')).toBeUndefined()

    const hosts = [
      { host: new HermesAcpHost(join(dir, 'hermes')), expected: 'hermes' },
      { host: new DeepSeekAcpHost(join(dir, 'deepseek')), expected: 'deepseek' },
      { host: new AntigravityAcpHost(join(dir, 'antigravity')), expected: 'antigravity' },
      { host: new CursorAcpHost(join(dir, 'cursor')), expected: 'cursor' },
    ] as const

    try {
      for (const { host, expected } of hosts) {
        const descriptor = Object.getOwnPropertyDescriptor(host, 'providerId')
        expect(descriptor?.value).toBe(expected)
        expect(descriptor?.get).toBeUndefined()
      }
    } finally {
      for (const { host } of hosts) {
        host.disconnect()
        await host.closed()
      }
    }

    const baseFiles = [
      'src/main/agents/acpSessionHost.ts',
      'src/main/agents/ownServerAcpHost.ts',
      'src/main/agents/watcherLaunchGuard.ts',
    ]
    const root = resolve(__dirname, '..', '..', '..')
    for (const relativePath of baseFiles) {
      const sourceText = await readFile(join(root, relativePath), 'utf8')
      const sourceFile = ts.createSourceFile(relativePath, sourceText, ts.ScriptTarget.Latest, true)
      const abstractFields: string[] = []
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyDeclaration(node) && node.modifiers?.some(m => m.kind === ts.SyntaxKind.AbstractKeyword)) {
          abstractFields.push(`${relativePath}:${node.name.getText(sourceFile)}`)
        }
        ts.forEachChild(node, visit)
      }
      visit(sourceFile)
      expect(abstractFields).toEqual([])
    }
  })

  it('connectHost loads stores, strips forgotten aliases on disk, sets models, and isolates per-thread open failures', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-connect-host-'))
    dirs.push(dir)
    const host = new TestAcpHost(dir)
    try {
      await host.connect()
      host.addAlias('kept', 'sess-kept')
      host.addAlias('gone', 'sess-gone')
      await (host as unknown as { persist(): Promise<void> }).persist()
      const savedBeforeForget = await readFile(join(dir, 'threads.json'), 'utf8')
      await host.forgetThread('gone')
      // Simulate a concurrent/stale disk state still carrying the forgotten alias so connectHost's purge is exercised.
      await writeFile(join(dir, 'threads.json'), savedBeforeForget, 'utf8')
      await host.observeThreads(['kept'])

      const order: string[] = []
      host.failLoadWith = new Error('session broken')
      const models = [{ id: 'm2', provider: 'TestAcp', name: 'Model 2', ready: true, defaultReasoningEffort: 'medium', reasoningEfforts: ['medium'], runtimeModes: ['approval-required'] as AgentRuntimeMode[] }]
      const snap = await host.runConnectHost(async () => ({
        version: '2.0.0 / ACP 1',
        verifiedVersion: '1.5.0',
        models,
        beforeConnected: () => { order.push('beforeConnected') },
        afterOpened: () => { order.push('afterOpened') },
      }))
      expect(snap.connected).toBe(true)
      expect(snap.version).toBe('2.0.0 / ACP 1')
      expect(snap.verifiedVersion).toBe('1.5.0')
      expect(snap.models.map(m => m.id)).toEqual(['m2'])
      expect(snap.threads.map(t => t.id)).toEqual(['kept'])
      expect(snap.threads[0]?.status).toBe('error')
      expect(order).toEqual(['beforeConnected', 'afterOpened'])

      // Clear verifiedVersion when omitted on a subsequent connect.
      host.failLoadWith = undefined
      const second = await host.runConnectHost(async () => ({ version: '1.5.0 / ACP 1' }))
      expect(second.verifiedVersion).toBeUndefined()
    } finally {
      host.disconnect()
      await host.closed()
    }
  })

  it('connectHost formats provider errors and never disconnects a newer generation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-connect-err-'))
    dirs.push(dir)
    const host = new TestAcpHost(dir)
    try {
      await expect(host.runConnectHost(async () => { throw new WatcherProfileRefusal('watcher blocked') }))
        .rejects.toThrow('watcher blocked')

      const unavailable = await host.runConnectHost(async () => {
        throw new ProviderUnavailable('too-old', 'Need 2.0.', '1.0', '2.0')
      }).catch((e: unknown) => e)
      expect(unavailable).toBeInstanceOf(ProviderUnavailable)
      expect(unavailable).toMatchObject({ problem: 'too-old', version: '1.0', requiredVersion: '2.0', message: 'Could not connect TestAcp. Need 2.0.' })

      await expect(host.runConnectHost(async () => { throw new FakeUncertain('Wire dropped.') }))
        .rejects.toThrow('Could not connect TestAcp. Wire dropped. Connect again to retry.')
      await expect(host.runConnectHost(async () => { throw new Error('Sotto could not read the installed version.') }))
        .rejects.toThrow('Could not connect TestAcp. Sotto could not read the installed version. Connect again to retry.')
      await expect(host.runConnectHost(async () => { throw new Error('secret internal stack detail') }))
        .rejects.toThrow('Could not connect TestAcp. Connect again to retry.')
      expect((await host.snapshot()).connected).toBe(false)

      // A stale connectHost whose generation was superseded rejects without disconnecting the newer connect.
      let releaseStale!: () => void
      const stale = host.runConnectHost(() => new Promise<AcpConnectReady>(resolve => {
        releaseStale = () => resolve({ version: '1.0.0 / ACP 1' })
      }))
      await expect.poll(() => typeof releaseStale).toBe('function')
      const newer = await host.runConnectHost(async () => ({ version: '2.0.0 / ACP 1' }))
      expect(newer.connected).toBe(true)
      releaseStale()
      await expect(stale).rejects.toThrow('Could not connect TestAcp. TestAcp’s connection changed before this could finish. Connect again to retry.')
      expect((await host.snapshot()).connected).toBe(true)
      expect((await host.snapshot()).version).toBe('2.0.0 / ACP 1')
    } finally {
      host.disconnect()
      await host.closed()
    }
  })

  it('runClientUpdate rejects invalid updates without outdating, updates valid clients, and clears verifiedVersion', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-client-update-'))
    dirs.push(dir)
    const host = new TestAcpHost(dir)
    try {
      // Disconnected no-op.
      let foundCalls = 0
      await host.runClientUpdateHost({
        find: () => { foundCalls++; return '/bin/test' },
        notFoundMessage: 'missing',
        readVersion: async () => '2.0.0',
        checkVersion: () => undefined,
        apply: (_c, v) => ({ version: v }),
      })
      expect(foundCalls).toBe(0)

      await host.connect()
      host.addAlias('t1', 'sess-1')
      const liveRpc = (await host.openForTest('t1')).rpc
      let afterVersionCalls = 0

      // Missing binary, unreadable version, empty version, and version below floor all reject without outdating or changing version.
      await expect(host.runClientUpdateHost({
        find: async () => undefined,
        notFoundMessage: 'TestAcp missing.',
        readVersion: async () => '2.0.0',
        checkVersion: () => undefined,
        apply: (_c, v) => ({ version: v }),
      })).rejects.toThrow('TestAcp missing.')

      await expect(host.runClientUpdateHost({
        find: () => '/bin/test',
        notFoundMessage: 'missing',
        readVersion: async () => { throw new Error('ENOENT') },
        checkVersion: () => undefined,
        apply: (_c, v) => ({ version: v }),
      })).rejects.toThrow('TestAcp was updated, but the new version did not answer.')

      await expect(host.runClientUpdateHost({
        find: () => '/bin/test',
        notFoundMessage: 'missing',
        readVersion: async () => undefined,
        checkVersion: () => undefined,
        apply: (_c, v) => ({ version: v }),
      })).rejects.toThrow('TestAcp was updated, but the new version did not answer.')

      await expect(host.runClientUpdateHost({
        find: () => '/bin/test',
        notFoundMessage: 'missing',
        readVersion: async () => '0.5.0',
        checkVersion: () => { throw new Error('Too old.') },
        afterVersion: async () => { afterVersionCalls++ },
        apply: (_c, v) => ({ version: v }),
      })).rejects.toThrow('Too old.')
      expect(afterVersionCalls).toBe(0)
      expect((await host.snapshot()).version).toBe('1.0')
      expect(host.hasConnection('t1')).toBe(true)

      // Valid update runs afterVersion, updates version/verifiedVersion, and closes the idle older-revision session.
      await host.runClientUpdateHost({
        find: () => '/bin/test-new',
        notFoundMessage: 'missing',
        readVersion: async () => '2.1.0',
        checkVersion: () => undefined,
        afterVersion: async () => { afterVersionCalls++ },
        apply: (_c, v) => ({ version: `${v} / ACP 1`, verifiedVersion: '2.0.0' }),
      })
      expect(afterVersionCalls).toBe(1)
      const after = await host.snapshot()
      expect(after.version).toBe('2.1.0 / ACP 1')
      expect(after.verifiedVersion).toBe('2.0.0')
      await liveRpc.closed

      // Subsequent update omitting verifiedVersion clears it.
      await host.runClientUpdateHost({
        find: () => '/bin/test-floor',
        notFoundMessage: 'missing',
        readVersion: async () => '2.0.0',
        checkVersion: () => undefined,
        apply: (_c, v) => ({ version: `${v} / ACP 1` }),
      })
      expect((await host.snapshot()).verifiedVersion).toBeUndefined()
    } finally {
      host.disconnect()
      await host.closed()
    }
  })

  it('runClientUpdate aborts quietly when disconnected during find, readVersion, or afterVersion', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-client-race-'))
    dirs.push(dir)
    const host = new TestAcpHost(dir)
    try {
      // 1. Disconnect during find.
      await host.connect()
      let releaseFind!: () => void
      const raceFind = host.runClientUpdateHost({
        find: () => new Promise<string>(resolve => { releaseFind = () => resolve('/bin/test') }),
        notFoundMessage: 'missing',
        readVersion: async () => '9.0.0',
        checkVersion: () => undefined,
        apply: (_c, v) => ({ version: v }),
      })
      await expect.poll(() => typeof releaseFind).toBe('function')
      host.disconnect()
      releaseFind()
      await expect(raceFind).resolves.toBeUndefined()
      expect((await host.snapshot()).version).toBe('1.0')

      // 2. Disconnect during readVersion.
      await host.connect()
      let releaseRead!: () => void
      const raceRead = host.runClientUpdateHost({
        find: () => '/bin/test',
        notFoundMessage: 'missing',
        readVersion: () => new Promise<string>((_resolve, reject) => { releaseRead = () => reject(new Error('killed')) }),
        checkVersion: () => undefined,
        apply: (_c, v) => ({ version: v }),
      })
      await expect.poll(() => typeof releaseRead).toBe('function')
      host.disconnect()
      releaseRead()
      await expect(raceRead).resolves.toBeUndefined()
      expect((await host.snapshot()).version).toBe('1.0')

      // 3. Disconnect during afterVersion.
      await host.connect()
      let releaseAfter!: () => void
      const raceAfter = host.runClientUpdateHost({
        find: () => '/bin/test',
        notFoundMessage: 'missing',
        readVersion: async () => '9.0.0',
        checkVersion: () => undefined,
        afterVersion: () => new Promise<void>(resolve => { releaseAfter = resolve }),
        apply: (_c, v) => ({ version: v }),
      })
      await expect.poll(() => typeof releaseAfter).toBe('function')
      host.disconnect()
      releaseAfter()
      await expect(raceAfter).resolves.toBeUndefined()
      expect((await host.snapshot()).version).toBe('1.0')
    } finally {
      host.disconnect()
      await host.closed()
    }
  })

  it('AntigravityAcpHost.clientUpdated propagates signInNow credential-store errors unchanged', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-agy-update-signin-'))
    dirs.push(dir)
    const agy = new AntigravityAcpHost(dir, {
      executable: '/bin/fake-agy',
      signIn: async () => { throw new Error('Unlock your operating system credential store to continue.') },
    })
    try {
      ;(agy as unknown as { state: AgentHostSnapshot }).state.connected = true
      await expect(agy.clientUpdated()).rejects.toThrow('Unlock your operating system credential store to continue.')
    } finally {
      agy.disconnect()
      await agy.closed()
    }
  })
})
