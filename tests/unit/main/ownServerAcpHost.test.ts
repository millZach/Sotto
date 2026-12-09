import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { AgentHostSnapshot, AgentModel, AgentThread } from '../../../src/shared/agents'
import type { AgentActivity } from '../../../src/shared/agentActivity'
import type { OwnServer } from '../../../src/shared/ownModelServers'
import { AtomicJsonStore, parseEntries } from '../../../src/main/storage/atomicJsonStore'
import { acpAliasBaseShape, acpOriginSchema, acpProjectListSchema, AcpThreadIndex, activeAcpTurn, type AcpOrigin } from '../../../src/main/agents/acpAdapterState'
import {
  ownServerActivities,
  ownServerAnswer,
  ownServerDecline,
  ownServerPending,
  OwnServerAcpHost,
  OWN_SERVER_PERMISSION,
  type OwnServerAcpActivityContext,
  type OwnServerAcpConnection,
  type OwnServerAcpFrame,
  type OwnServerAcpRpc,
} from '../../../src/main/agents/ownServerAcpHost'
import { WatcherProfileRefusal } from '../../../src/main/agents/watcherProfile'

class FakeUncertain extends Error {}
class FakeRejected extends Error {}

const aliasSchema = z.object({
  fakeSessionId: z.string().optional(),
  ...acpAliasBaseShape,
  runtimeMode: z.enum(['approval-required', 'auto-accept-edits', 'full-access']).default('auto-accept-edits'),
  origins: z.array(acpOriginSchema).default([]),
})
type FakeAlias = z.infer<typeof aliasSchema>
type FakeIndex = AcpThreadIndex<AcpOrigin, FakeAlias>

class FakeOwnRpc implements OwnServerAcpRpc {
  readonly pid = 5151
  alive = true
  readonly written: unknown[] = []
  readonly replies: Array<{ id: string | number; result: unknown }> = []
  readonly refused: Array<string | number> = []
  readonly requests: Array<{ method: string; params: unknown }> = []
  private resolveClosed!: () => void
  readonly closed: Promise<void>
  nextHandler?: (method: string, params: unknown) => Promise<unknown> | unknown

  constructor() {
    this.closed = new Promise<void>(resolve => { this.resolveClosed = resolve })
  }
  close(): void { this.alive = false; this.resolveClosed() }
  write(frame: unknown): void { this.written.push(frame) }
  async reply(id: string | number, result: unknown): Promise<void> { this.replies.push({ id, result }) }
  refuse(id: string | number): void { this.refused.push(id) }
  async request(method: string, params: unknown, onResult?: (value: unknown) => Promise<void> | void): Promise<void> {
    this.requests.push({ method, params })
    const value = await this.nextHandler?.(method, params)
    if (onResult) await onResult(value)
  }
}

type FakeConnection = OwnServerAcpConnection<FakeOwnRpc>

class TestOwnServerHost extends OwnServerAcpHost<FakeAlias, FakeIndex, FakeOwnRpc, FakeConnection> {
  private readonly serversBox: { current: readonly OwnServer[] }
  get availableServers(): readonly OwnServer[] { return this.serversBox.current }
  set availableServers(value: readonly OwnServer[]) { this.serversBox.current = value }
  nextExecutable: string | undefined = '/bin/fake-acp'
  nextVersion = '1.0.0'
  rpcFactory: () => FakeOwnRpc = () => new FakeOwnRpc()
  currentCalls = 0
  activitySnapshotCalls = 0
  activityThreadCalls = 0
  threadValuesScans = 0
  threadValuesVisits = 0
  preCommitHook: (() => Promise<unknown> | undefined) | undefined
  persistGate: (() => Promise<void>) | undefined
  sendReady = true

  private readonly useDefaultActivities: boolean

  constructor(dir: string, options: { acceptHttpToolsWithoutCapability?: boolean; mergePermissionToolCall?: boolean; rollbackOriginOnSendConnectionChange?: boolean; useDefaultActivities?: boolean } = {}) {
    const serversBox: { current: readonly OwnServer[] } = { current: [] }
    super({
      state: {
        connected: false, name: 'TestOwn', version: '', projects: [], models: [], threads: [],
        capabilities: { projects: true, threads: true, submit: true, observe: true, questions: false, permissions: true, interrupt: true, messageOrigin: true, reconcile: true, configureThread: true, configureThreadModel: true },
      },
      aliasStore: new AtomicJsonStore(join(dir, 'threads.json'), parseEntries(aliasSchema), () => ({})),
      projectStore: new AtomicJsonStore(join(dir, 'projects.json'), acpProjectListSchema.parse, () => []),
      processLostMessage: 'TestOwn stopped unexpectedly.',
      openFailedMessage: 'A TestOwn thread could not be opened.',
      providerId: 'deepseek',
      acpVersion: 1,
      cliVersion: '1.0.0',
      defaultRuntimeMode: 'auto-accept-edits',
      supportedRuntimeModes: ['approval-required', 'auto-accept-edits', 'full-access'],
      acceptHttpToolsWithoutCapability: options.acceptHttpToolsWithoutCapability,
      mergePermissionToolCall: options.mergePermissionToolCall,
      rollbackOriginOnSendConnectionChange: options.rollbackOriginOnSendConnectionChange,
      servers: async () => serversBox.current,
      homeDirectory: dir,
      tooOldUpdateMessage: version => `TestOwn ${version} is too old.`,
      isUncertain: error => error instanceof FakeUncertain,
      isRejected: error => error instanceof FakeRejected,
      createUncertain: message => new FakeUncertain(message),
    })
    this.serversBox = serversBox
    this.useDefaultActivities = options.useDefaultActivities ?? false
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
  protected override activityThread(id: string, historyFromEvents: boolean): AgentThread | undefined {
    this.activityThreadCalls++
    return super.activityThread(id, historyFromEvents)
  }

  connect(): Promise<AgentHostSnapshot> {
    return this.runConnect(async () => {
      this.executable = this.nextExecutable
      this.servers = this.availableServers
      this.patchText = this.overlayFingerprint(this.servers)
      return { version: this.nextVersion, models: this.buildCatalog(this.servers, false) }
    })
  }
  protected override async persist(): Promise<void> {
    if (this.persistGate) {
      const gate = this.persistGate
      this.persistGate = undefined
      await gate()
    }
    return super.persist()
  }
  protected override beforeSendCommit(): Promise<unknown> | undefined { return this.preCommitHook?.() }
  protected override assertSendReady(): void { if (!this.sendReady) throw new Error('Send sign-in missing') }

  protected sessionIdOf(alias: FakeAlias): string | undefined { return alias.fakeSessionId }
  protected setSessionId(alias: FakeAlias, sessionId: string): void { alias.fakeSessionId = sessionId }
  protected createIndex(alias: FakeAlias): FakeIndex { return new AcpThreadIndex(alias) }
  protected buildCatalog(servers: readonly OwnServer[], images: boolean): AgentModel[] {
    return servers.flatMap(server => server.models.map(model => ({
      id: `own:${server.id}:${model.id}`,
      name: model.name,
      provider: 'deepseek',
      ready: true,
      ...(images ? { supportsImages: true } : {}),
    })))
  }
  protected overlayFingerprint(servers: readonly OwnServer[]): string { return JSON.stringify(servers) }
  protected findExecutable(): string | Promise<string | undefined> { return this.nextExecutable ?? Promise.resolve(undefined) }
  protected readVersion(): Promise<string> { return Promise.resolve(this.nextVersion) }
  protected compareVersions(a: string, b: string): number { return a.localeCompare(b) }
  protected async startProcess(_id: string, alias: FakeAlias): Promise<FakeConnection> {
    const rpc = this.rpcFactory()
    this.processes.add(rpc)
    return {
      rpc, nonce: 'n1', clientRevision: this.clientRevision, patchRevision: this.patchRevision,
      mode: alias.runtimeMode, closing: false, model: undefined, effort: undefined, tools: new Map(),
    }
  }
  protected readSettings(connection: FakeConnection, value: unknown): void {
    const rec = value as { model?: string; effort?: string } | undefined
    if (rec?.model !== undefined) connection.model = rec.model
    if (rec?.effort !== undefined) connection.effort = rec.effort
  }
  protected async applySettings(): Promise<void> { /* no-op in fake */ }
  protected override buildActivities(update: Record<string, unknown>, ctx: OwnServerAcpActivityContext, existing: readonly AgentActivity[] | undefined): AgentActivity[] {
    return this.useDefaultActivities ? super.buildActivities(update, ctx, existing) : []
  }
  protected modelRoute(modelId: string): { readonly serverId: string; readonly model: string } | undefined {
    const parts = modelId.split(':')
    return parts.length === 3 ? { serverId: parts[1]!, model: parts[2]! } : undefined
  }

  // Test helpers
  runHandshake(rpc: FakeOwnRpc): Promise<boolean> { return this.handshake(rpc) }
  hasHttpTools(): boolean { return this.httpToolServers }
  deliverFrame(id: string, conn: FakeConnection, frame: OwnServerAcpFrame): void { this.frame(id, conn, frame) }
  seedConnectedThread(id: string, sessionId: string, conn: FakeConnection): void {
    this.aliases[id] = {
      fakeSessionId: sessionId, projectId: 'p1', cwd: this.homeDirectory, title: 'T',
      createdAt: '2026-12-06T00:00:00Z', modelId: 'own:s1:m1', runtimeMode: 'auto-accept-edits',
      turns: 0, origins: [], answeredRequestIds: [],
    }
    this.connections.set(id, conn)
    this.thread(id)
  }
  hasConnection(id: string): boolean { return this.connections.has(id) }
  emitBaseline(): void { this.emit(false) }
  originCount(id: string): number { return this.aliases[id]?.origins.length ?? 0 }
  startLiveTurn(id: string, messageId: string): void {
    this.turns.set(id, activeAcpTurn('deepseek', { messageId, commandId: `cmd-${messageId}`, digest: 'd', createdAt: '2026-12-06T00:00:00Z', turn: 0, attachments: [] }))
  }
  finishTurn(id: string, status: 'completed' | 'interrupted' | 'failed'): void { this.endTurn(id, status) }
}

function nextSnapshot(host: TestOwnServerHost): Promise<AgentHostSnapshot> {
  return new Promise(resolve => {
    const unsub = host.subscribe(snapshot => { unsub(); resolve(snapshot) })
  })
}

describe('ownServerPending / ownServerAnswer / ownServerDecline', () => {
  it('distinguishes DeepSeek (no toolCall merge + sandbox boundary) from Hermes (toolCall merge + stricter title schema)', () => {
    const paramsWithInlineTitle = {
      sessionId: 's1',
      toolCall: { toolCallId: 'tc-1', title: 'bash', rawInput: { command: 'ls -la', justification: 'List project files' } },
      options: [
        { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'deny-1', name: 'Reject', kind: 'reject_once' },
      ],
    }

    const hermesCard = ownServerPending({ id: 'hermes', name: 'Hermes', mergeToolCall: true }, 9, OWN_SERVER_PERMISSION, paramsWithInlineTitle, 't1')
    expect(hermesCard?.request.text).toBe('Run: ls -la')
    expect(hermesCard?.request.context?.toolName).toBe('bash')
    expect(hermesCard?.request.context?.summary).toBe('List project files')

    // DeepSeek does not merge permission.toolCall into buffered tool detail, and formats sandbox boundary lines.
    const deepseekCard = ownServerPending({ id: 'deepseek', name: 'DeepSeek', mergeToolCall: false, sandboxBoundary: true }, 9, OWN_SERVER_PERMISSION, paramsWithInlineTitle, 't1')
    expect(deepseekCard?.request.text).toBe('DeepSeek asks to use a tool outside the sandbox.')
    const deepseekBuffered = ownServerPending(
      { id: 'deepseek', name: 'DeepSeek', mergeToolCall: false, sandboxBoundary: true }, 9, OWN_SERVER_PERMISSION, paramsWithInlineTitle, 't1',
      { title: 'bash', rawInput: { command: 'ls -la', sandbox_permissions: 'workspace-write', justification: 'List project files' } },
    )
    expect(deepseekBuffered?.request.text).toBe('Run in workspace-write: ls -la')
    expect(deepseekBuffered?.request.context?.details).toContain('Sandbox it asks for: workspace-write')

    // Hermes schema rejects non-string toolCall.title; DeepSeek passthrough accepts it.
    const badTitleParams = { ...paramsWithInlineTitle, toolCall: { toolCallId: 'tc-2', title: 123 } }
    expect(ownServerPending({ id: 'hermes', name: 'Hermes', mergeToolCall: true }, 10, OWN_SERVER_PERMISSION, badTitleParams, 't1')).toBeUndefined()
    expect(ownServerPending({ id: 'deepseek', name: 'DeepSeek', mergeToolCall: false }, 10, OWN_SERVER_PERMISSION, badTitleParams, 't1')).toBeDefined()

    // Answer and decline semantics
    expect(ownServerAnswer('Hermes', hermesCard!, true)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-1' } })
    expect(ownServerAnswer('Hermes', hermesCard!, false)).toEqual({ outcome: { outcome: 'selected', optionId: 'deny-1' } })
    expect(ownServerDecline(hermesCard!)).toEqual({ outcome: { outcome: 'cancelled' } })

    const rejectOnly = ownServerPending({ id: 'deepseek', name: 'DeepSeek', mergeToolCall: false }, 11, OWN_SERVER_PERMISSION, {
      sessionId: 's1', toolCall: { toolCallId: 'tc-3' }, options: [{ optionId: 'deny-1', name: 'Reject', kind: 'reject_once' }],
    }, 't1')!
    expect(() => ownServerAnswer('DeepSeek', rejectOnly, true)).toThrow('DeepSeek did not offer to allow this once. Nothing was approved.')
  })
})

describe('OwnServerAcpHost', () => {
  const dirs: string[] = []

  afterEach(async () => {
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
  })

  it('handles handshake capabilities, Watcher refusal, ownServersChanged process liveness, and clientUpdated outdating', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-own-acp-'))
    dirs.push(dir)
    const host = new TestOwnServerHost(dir, { acceptHttpToolsWithoutCapability: true })
    host.availableServers = [{ id: 's1', name: 'Local', address: 'http://127.0.0.1:8080/v1', keyed: false, models: [{ id: 'm1', name: 'M1', context: 8192, thinking: false, images: false }] }]
    await host.connect()

    const rpc1 = new FakeOwnRpc()
    rpc1.nextHandler = () => ({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } })
    expect(await host.runHandshake(rpc1)).toBe(true)
    expect(host.hasHttpTools()).toBe(true)

    rpc1.nextHandler = () => ({ protocolVersion: 99, agentCapabilities: {} })
    await expect(host.runHandshake(rpc1)).rejects.toThrow('Sotto speaks ACP 1, and this TestOwn client answered ACP 99.')

    // Watcher profile refusal revokes profile and blocks commands.
    let revokedReason: string | undefined
    host.useLaunchProfiles({
      profileFor: async () => ({
        kind: 'watcher',
        server: { name: 'sotto_watcher', type: 'http', url: 'http://127.0.0.1:1/mcp', headers: [] },
        toolNames: [],
        instructions: '',
        revoke: reason => { revokedReason = reason },
      }),
    })
    await expect(host.execute({ type: 'send', commandId: 'c1', threadId: 't1', messageId: 'm1', text: 'hi' })).rejects.toThrow(WatcherProfileRefusal)
    expect(revokedReason).toContain('TestOwn cannot host Watcher.')
    host.useLaunchProfiles({ profileFor: async () => undefined })

    // ownServersChanged keeps the original RPC alive when the overlay fingerprint is unchanged.
    const conn1: FakeConnection = { rpc: rpc1, nonce: 'n1', clientRevision: 0, patchRevision: 0, mode: 'auto-accept-edits', closing: false, model: undefined, effort: undefined, tools: new Map() }
    host.seedConnectedThread('t1', 'sess-1', conn1)
    const unchangedEmit = nextSnapshot(host)
    host.ownServersChanged()
    await unchangedEmit
    expect(rpc1.alive).toBe(true)
    expect(host.hasConnection('t1')).toBe(true)

    // When the overlay fingerprint changes, ownServersChanged rebuilds the catalog and stops the outdated idle RPC.
    host.availableServers = [{ id: 's1', name: 'Local', address: 'http://127.0.0.1:8080/v1', keyed: false, models: [{ id: 'm1', name: 'M1', context: 8192, thinking: false, images: false }, { id: 'm2', name: 'M2', context: 8192, thinking: false, images: false }] }]
    const changedEmit = nextSnapshot(host)
    host.ownServersChanged()
    const changedSnap = await changedEmit
    await rpc1.closed
    expect(changedSnap.models.map(m => m.id)).toEqual(['own:s1:m1', 'own:s1:m2'])
    expect(rpc1.alive).toBe(false)
    expect(host.hasConnection('t1')).toBe(false)

    // clientUpdated refuses too-old versions and stops a live older-revision RPC on upgrade.
    const rpc2 = new FakeOwnRpc()
    const conn2: FakeConnection = { rpc: rpc2, nonce: 'n2', clientRevision: 0, patchRevision: 1, mode: 'auto-accept-edits', closing: false, model: undefined, effort: undefined, tools: new Map() }
    host.seedConnectedThread('t1', 'sess-1', conn2)
    host.nextVersion = '0.9.0'
    await expect(host.clientUpdated()).rejects.toThrow('TestOwn 0.9.0 is too old.')
    expect(rpc2.alive).toBe(true)

    host.nextVersion = '1.2.0'
    await host.clientUpdated()
    await rpc2.closed
    expect(rpc2.alive).toBe(false)
    expect(host.hasConnection('t1')).toBe(false)
    expect((await host.snapshot()).version).toBe('1.2.0 / ACP 1')
    expect((await host.snapshot()).verifiedVersion).toBe('1.0.0')

    host.disconnect()
    await host.closed()
  })

  it('enforces assertSendReady and watcherGuard synchronously on the dispatch continuation and rolls back persisted origins', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-own-guard-'))
    dirs.push(dir)
    const host = new TestOwnServerHost(dir, { rollbackOriginOnSendConnectionChange: true })
    host.availableServers = [{ id: 's1', name: 'Local', address: 'http://127.0.0.1:8080/v1', keyed: false, models: [{ id: 'm1', name: 'M1', context: 8192, thinking: false, images: false }] }]
    await host.connect()
    const rpc = new FakeOwnRpc()
    const conn: FakeConnection = { rpc, nonce: 'n1', clientRevision: 0, patchRevision: 0, mode: 'auto-accept-edits', closing: false, model: undefined, effort: undefined, tools: new Map() }
    host.seedConnectedThread('t1', 'sess-1', conn)

    // 1. Immediate watcherGuard refusal blocks session/prompt and rolls back persisted threads.json on disk.
    await expect(host.executeFromWatcher(
      { type: 'send', commandId: 'cmd-w1', threadId: 't1', messageId: 'msg-w1', text: 'do not send' },
      () => { throw new Error('Watcher authority withdrawn') },
    )).rejects.toThrow('Watcher authority withdrawn')
    expect(rpc.requests).toEqual([])
    expect(host.originCount('t1')).toBe(0)
    const persistedAfterGuard = JSON.parse(await readFile(join(dir, 'threads.json'), 'utf8')) as Record<string, { origins: unknown[] }>
    expect(persistedAfterGuard.t1?.origins).toEqual([])
    expect((await host.snapshot()).threads.find(t => t.id === 't1')?.status).toBe('idle')

    // 2. Concurrent sign-out during persist() is caught when beforeSendCommit starts ONLY after persist() resolves.
    let releasePersist!: () => void
    let persistEntered!: () => void
    const persistEnteredPromise = new Promise<void>(resolve => { persistEntered = resolve })
    host.persistGate = () => { persistEntered(); return new Promise<void>(resolve => { releasePersist = resolve }) }
    let preCommitCalled = false
    host.preCommitHook = () => {
      preCommitCalled = true
      return Promise.resolve()
    }
    const pendingSend = host.execute(
      { type: 'send', commandId: 'cmd-w2', threadId: 't1', messageId: 'msg-w2', text: 'signed out mid-flight' },
    )
    await persistEnteredPromise
    expect(preCommitCalled).toBe(false)
    // Simulate ChatGPT sign-out occurring while the origin write is in flight (ADR-0208).
    host.sendReady = false
    releasePersist()
    await expect(pendingSend).rejects.toThrow('Send sign-in missing')
    expect(preCommitCalled).toBe(true)
    expect(rpc.requests).toEqual([])
    const persistedAfterSignOut = JSON.parse(await readFile(join(dir, 'threads.json'), 'utf8')) as Record<string, { origins: unknown[] }>
    expect(persistedAfterSignOut.t1?.origins).toEqual([])

    // 3. Queued withdrawal after watcherGuard runs cannot slip ahead of session/prompt (zero microtask gap).
    host.preCommitHook = undefined
    host.sendReady = true
    let withdrawn = false
    let withdrawnAtPromptWrite: boolean | undefined
    rpc.nextHandler = method => {
      if (method === 'session/prompt') {
        withdrawnAtPromptWrite = withdrawn
        return { stopReason: 'end_turn' }
      }
      return undefined
    }
    const result = await host.executeFromWatcher(
      { type: 'send', commandId: 'cmd-w3', threadId: 't1', messageId: 'msg-w3', text: 'dispatch synchronously' },
      () => { queueMicrotask(() => { withdrawn = true }) },
    )
    expect(result).toEqual({ accepted: true })
    expect(withdrawnAtPromptWrite).toBe(false)

    host.disconnect()
    await host.closed()
  })

  it('filters replayed content frames, records live usage/replies, and handles unreadable or valid permission requests', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-own-acp-'))
    dirs.push(dir)
    const host = new TestOwnServerHost(dir, { mergePermissionToolCall: true })
    await host.connect()
    const rpc = new FakeOwnRpc()
    const conn: FakeConnection = { rpc, nonce: 'n1', clientRevision: 0, patchRevision: 0, mode: 'auto-accept-edits', closing: false, replaying: true, model: undefined, effort: undefined, tools: new Map() }
    host.seedConnectedThread('t1', 'sess-1', conn)

    // While replaying, content chunks are ignored.
    host.deliverFrame('t1', conn, {
      method: 'session/update',
      params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed' } } },
    })
    expect((await host.snapshot()).threads.find(t => t.id === 't1')?.messages).toEqual([])

    // Live updates record usage fullness and stream assistant text.
    conn.replaying = false
    host.deliverFrame('t1', conn, {
      method: 'session/update',
      params: { sessionId: 'sess-1', update: { sessionUpdate: 'usage_update', used: 1200, size: 8000 } },
    })
    host.deliverFrame('t1', conn, {
      method: 'session/update',
      params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } } },
    })
    host.deliverFrame('t1', conn, {
      method: 'session/update',
      params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' world' } } },
    })
    const threadAfter = (await host.snapshot()).threads.find(t => t.id === 't1')!
    expect(threadAfter.usage?.contextUsed).toBe(1200)
    expect(threadAfter.usage?.contextWindow).toBe(8000)
    expect(threadAfter.messages.map(m => m.text)).toEqual(['Hello world'])

    // Unreadable request frame is refused and sets a request notice.
    host.deliverFrame('t1', conn, { id: 42, method: 'unknown/method', params: {} })
    expect(rpc.refused).toEqual([42])
    expect((await host.snapshot()).threads.find(t => t.id === 't1')?.requestNotice).toBeTruthy()

    // Valid permission request surfaces a card and answers on the owning RPC.
    host.deliverFrame('t1', conn, {
      id: 43,
      method: OWN_SERVER_PERMISSION,
      params: {
        sessionId: 'sess-1',
        toolCall: { toolCallId: 'tc-9', title: 'bash', rawInput: { command: 'echo ok' } },
        options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
      },
    })
    const req = (await host.snapshot()).threads.find(t => t.id === 't1')!.requests[0]!
    expect(req.text).toBe('Run: echo ok')
    expect(await host.execute({ type: 'answer', commandId: 'ans-1', threadId: 't1', requestId: req.id, answer: 'Allow once', approved: true })).toEqual({ accepted: true })
    expect(rpc.replies).toEqual([{ id: 43, result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } }])

    host.disconnect()
    await host.closed()
  })

  it('streams liveUpdate chunks with zero full-snapshot copies and one changed-thread view per delivered batch', async () => {
    const measure = async (threadCount: number) => {
      const dir = await mkdtemp(join(tmpdir(), 'sotto-own-stream-'))
      dirs.push(dir)
      const host = new TestOwnServerHost(dir)
      await host.connect()
      const rpc0 = new FakeOwnRpc()
      const conn0: FakeConnection = { rpc: rpc0, nonce: 'n0', clientRevision: 0, patchRevision: 0, mode: 'auto-accept-edits', closing: false, model: undefined, effort: undefined, tools: new Map() }
      for (let i = 0; i < threadCount; i++) {
        host.seedConnectedThread(`t-${i}`, `sess-${i}`, i === 0 ? conn0 : { rpc: new FakeOwnRpc(), nonce: `n-${i}`, clientRevision: 0, patchRevision: 0, mode: 'auto-accept-edits', closing: false, model: undefined, effort: undefined, tools: new Map() })
      }
      vi.useFakeTimers()
      try {
        // Open the assistant reply once before measuring subsequent streamed appends.
        host.deliverFrame('t-0', conn0, {
          method: 'session/update',
          params: { sessionId: 'sess-0', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'start' } } },
        })
        let deliveredBatches = 0
        const unsub = host.subscribeActivityChanges(() => { deliveredBatches++ }, { historyFromEvents: true })
        host.emitBaseline()
        deliveredBatches = 0
        host.currentCalls = 0
        host.activitySnapshotCalls = 0
        host.activityThreadCalls = 0
        host.threadValuesScans = 0
        host.threadValuesVisits = 0

        // Single streamed chunk into an idle publish window flushes immediately with zero full-snapshot copies
        // and one baseline adapterItemCount scan (N thread visits).
        host.deliverFrame('t-0', conn0, {
          method: 'session/update',
          params: { sessionId: 'sess-0', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' first' } } },
        })
        const single = {
          deliveredBatches,
          currentCalls: host.currentCalls,
          activitySnapshotCalls: host.activitySnapshotCalls,
          activityThreadCalls: host.activityThreadCalls,
          threadValuesScans: host.threadValuesScans,
          threadValuesVisits: host.threadValuesVisits,
        }

        // Controlled-clock 40-chunk burst: 0 full snapshots, 1 changed-thread view per delivered batch,
        // and identical batch/scan counts at 20 and 200 threads.
        await vi.advanceTimersByTimeAsync(20)
        deliveredBatches = 0
        host.currentCalls = 0
        host.activitySnapshotCalls = 0
        host.activityThreadCalls = 0
        host.threadValuesScans = 0
        for (let i = 0; i < 40; i++) {
          host.deliverFrame('t-0', conn0, {
            method: 'session/update',
            params: { sessionId: 'sess-0', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ` w${i}` } } },
          })
          await vi.advanceTimersByTimeAsync(2)
        }
        await vi.advanceTimersByTimeAsync(120)
        const burst = {
          deliveredBatches,
          currentCalls: host.currentCalls,
          activitySnapshotCalls: host.activitySnapshotCalls,
          activityThreadCalls: host.activityThreadCalls,
          threadValuesScans: host.threadValuesScans,
        }
        const messages = (await host.snapshot()).threads.find(t => t.id === 't-0')!.messages
        unsub()
        return { single, burst, messageCount: messages.length, text: messages[0]!.text }
      } finally {
        vi.useRealTimers()
        host.disconnect()
        await host.closed()
      }
    }

    const small = await measure(20)
    const large = await measure(200)
    expect(small.messageCount).toBe(1)
    expect(large.messageCount).toBe(1)
    expect(small.text).toContain('start first w0')
    expect(small.text).toContain('w39')
    expect(large.text).toBe(small.text)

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
    expect(small.burst.deliveredBatches).toBeGreaterThan(0)
    expect(small.burst.currentCalls).toBe(0)
    expect(small.burst.activitySnapshotCalls).toBe(0)
    expect(small.burst.activityThreadCalls).toBe(small.burst.deliveredBatches)
    expect(large.burst).toEqual(small.burst)
  })

  it('projects DeepSeek and Hermes tool and thinking updates according to each harness profile', () => {
    const context = { turnId: 'turn-1', cwd: '/repo' }

    // DeepSeek derives kind, command, and path from tool name and rawInput only.
    const deepseekCommand = ownServerActivities('deepseek', {
      sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'bash', kind: 'other', status: 'in_progress',
      rawInput: { command: 'ls -la', workdir: '/repo/sub' },
    }, context, [], true)
    expect(deepseekCommand[0]).toMatchObject({ id: 'deepseek-tool-c1', kind: 'command', status: 'running', command: 'ls -la', cwd: '/repo/sub', timingSource: 'observed' })

    const deepseekNonRawInput = ownServerActivities('deepseek', {
      sessionUpdate: 'tool_call', toolCallId: 'c2', title: 'write_file: a.ts', kind: 'execute',
      locations: [{ path: '/repo/a.ts' }], content: [{ type: 'content', content: { type: 'text', text: '$ echo hi' } }],
    }, context)
    expect(deepseekNonRawInput[0]).toMatchObject({ id: 'deepseek-tool-c2', kind: 'tool', status: 'unknown' })
    expect(deepseekNonRawInput[0]?.command).toBeUndefined()
    expect(deepseekNonRawInput[0]?.changes).toBeUndefined()

    // DeepSeek ignores locations[0].path even on a file-change tool, and ignores ACP kind 'edit' on a non-file title.
    const deepseekLocationIgnored = ownServerActivities('deepseek', {
      sessionUpdate: 'tool_call', toolCallId: 'e0', title: 'edit', status: 'completed',
      locations: [{ path: '/repo/ignored.ts' }],
    }, context)
    expect(deepseekLocationIgnored[0]).toMatchObject({ id: 'deepseek-tool-e0', kind: 'file-change', status: 'completed' })
    expect(deepseekLocationIgnored[0]?.changes).toBeUndefined()

    const deepseekKindIgnored = ownServerActivities('deepseek', {
      sessionUpdate: 'tool_call', toolCallId: 'k0', title: 'custom', kind: 'edit', status: 'completed',
    }, context)
    expect(deepseekKindIgnored[0]).toMatchObject({ id: 'deepseek-tool-k0', kind: 'tool', status: 'completed' })

    const deepseekEdit = ownServerActivities('deepseek', {
      sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'edit', status: 'completed',
      rawInput: { file_path: '/repo/src/a.ts' },
    }, context)
    expect(deepseekEdit[0]).toMatchObject({ id: 'deepseek-tool-e1', kind: 'file-change', status: 'completed', changes: [{ path: '/repo/src/a.ts', kind: 'edit' }] })

    // Hermes accepts ACP kind independently of title, locations[0].path, '$ command', write_file/patch prefixes, and implicit running on tool_call.
    const hermesPatchLocation = ownServerActivities('hermes', {
      sessionUpdate: 'tool_call', toolCallId: 'h1', title: 'patch: b.ts',
      locations: [{ path: '/repo/b.ts' }],
    }, context, [], true)
    expect(hermesPatchLocation[0]).toMatchObject({ id: 'hermes-tool-h1', kind: 'file-change', status: 'running', changes: [{ path: '/repo/b.ts', kind: 'patch: b.ts' }] })

    const hermesDeleteKind = ownServerActivities('hermes', {
      sessionUpdate: 'tool_call', toolCallId: 'h2', title: 'custom', kind: 'delete',
      locations: [{ path: '/repo/gone.ts' }],
    }, context)
    expect(hermesDeleteKind[0]).toMatchObject({ id: 'hermes-tool-h2', kind: 'file-change', status: 'running', changes: [{ path: '/repo/gone.ts', kind: 'custom' }] })

    // Both settle thinking rows under their provider-scoped thinking prefix when the model moves on.
    const deepseekThought = ownServerActivities('deepseek', { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Plan' } }, context, [], true)
    expect(deepseekThought[0]?.id).toMatch(/^deepseek-thinking-/u)
    expect(ownServerActivities('deepseek', { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'tool', status: 'in_progress' }, context, deepseekThought, true)[0])
      .toMatchObject({ id: deepseekThought[0]?.id, status: 'completed' })
  })

  it('settles running thoughts in liveUpdate on reply open and in endTurn using the provider thinking prefix', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-own-thoughts-'))
    dirs.push(dir)
    const host = new TestOwnServerHost(dir, { useDefaultActivities: true })
    try {
      await host.connect()
      const conn: FakeConnection = { rpc: new FakeOwnRpc(), nonce: 'n1', clientRevision: 0, patchRevision: 0, mode: 'auto-accept-edits', closing: false, model: undefined, effort: undefined, tools: new Map() }
      host.seedConnectedThread('t1', 'sess-1', conn)
      host.startLiveTurn('t1', 'msg-1')
      host.deliverFrame('t1', conn, { method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'First thought' } } } })
      const runningThought = (await host.snapshot()).threads.find(t => t.id === 't1')?.activities?.find(a => a.kind === 'reasoning')
      expect(runningThought?.id).toMatch(/^deepseek-thinking-/u)
      expect(runningThought?.status).toBe('running')

      // Opening an assistant reply settles the running thought via liveUpdate.
      host.deliverFrame('t1', conn, { method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer' } } } })
      const settledByReply = (await host.snapshot()).threads.find(t => t.id === 't1')?.activities?.find(a => a.id === runningThought?.id)
      expect(settledByReply?.status).toBe('completed')
      expect(settledByReply?.completedAt).toBeDefined()

      // A second thought still running when the live turn ends is settled by settledThinking (sets completedAt) in endTurn.
      host.deliverFrame('t1', conn, { method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Second thought' } } } })
      const secondThought = (await host.snapshot()).threads.find(t => t.id === 't1')?.activities?.filter(a => a.kind === 'reasoning').at(-1)
      expect(secondThought?.status).toBe('running')
      expect(secondThought?.completedAt).toBeUndefined()
      host.finishTurn('t1', 'interrupted')
      const settledByEnd = (await host.snapshot()).threads.find(t => t.id === 't1')?.activities?.find(a => a.id === secondThought?.id)
      expect(settledByEnd?.status).toBe('interrupted')
      expect(settledByEnd?.completedAt).toBeDefined()
    } finally {
      host.disconnect()
      await host.closed()
    }
  })
})
