import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AgentHostSnapshot, AgentModel } from '../../../src/shared/agents'
import type { AgentActivity } from '../../../src/shared/agentActivity'
import type { OwnServer } from '../../../src/shared/ownModelServers'
import { AtomicJsonStore, parseEntries } from '../../../src/main/storage/atomicJsonStore'
import { acpAliasBaseShape, acpOriginSchema, acpProjectListSchema, AcpThreadIndex, type AcpOrigin } from '../../../src/main/agents/acpAdapterState'
import {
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
  availableServers: readonly OwnServer[] = []
  nextExecutable: string | undefined = '/bin/fake-acp'
  nextVersion = '1.0.0'
  rpcFactory: () => FakeOwnRpc = () => new FakeOwnRpc()

  constructor(dir: string, options: { acceptHttpToolsWithoutCapability?: boolean; mergePermissionToolCall?: boolean } = {}) {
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
      thinkingPrefix: 'test-thinking-',
      defaultRuntimeMode: 'auto-accept-edits',
      supportedRuntimeModes: ['approval-required', 'auto-accept-edits', 'full-access'],
      acceptHttpToolsWithoutCapability: options.acceptHttpToolsWithoutCapability,
      mergePermissionToolCall: options.mergePermissionToolCall,
      homeDirectory: dir,
      tooOldUpdateMessage: version => `TestOwn ${version} is too old.`,
      isUncertain: error => error instanceof FakeUncertain,
      isRejected: error => error instanceof FakeRejected,
      createUncertain: message => new FakeUncertain(message),
    })
  }

  async connect(): Promise<AgentHostSnapshot> {
    this.executable = this.nextExecutable
    this.servers = this.availableServers
    this.patchText = this.overlayFingerprint(this.servers)
    return this.finishConnect(this.generation, this.nextVersion, this.buildCatalog(this.servers, false))
  }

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
  protected readOwnServers(): Promise<readonly OwnServer[] | undefined> { return Promise.resolve(this.availableServers) }
  protected overlayFingerprint(servers: readonly OwnServer[]): string { return JSON.stringify(servers) }
  protected findExecutable(): Promise<string | undefined> { return Promise.resolve(this.nextExecutable) }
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
  protected buildActivities(_update: Record<string, unknown>, _ctx: OwnServerAcpActivityContext, _existing: readonly AgentActivity[] | undefined): AgentActivity[] {
    void _update; void _ctx; void _existing
    return []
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
  isOutdated(id: string): boolean { return this.outdated.has(id) }
}

describe('ownServerPending / ownServerAnswer / ownServerDecline', () => {
  it('distinguishes DeepSeek (no toolCall merge) from Hermes (toolCall merge + stricter title schema)', () => {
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

  it('handles handshake capabilities, Watcher refusal, ownServersChanged overlay outdating, and clientUpdated', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-own-acp-'))
    dirs.push(dir)
    const host = new TestOwnServerHost(dir, { acceptHttpToolsWithoutCapability: true })
    host.availableServers = [{ id: 's1', name: 'Local', address: 'http://127.0.0.1:8080/v1', keyed: false, models: [{ id: 'm1', name: 'M1', context: 8192, thinking: false, images: false }] }]
    await host.connect()

    const rpc = new FakeOwnRpc()
    rpc.nextHandler = () => ({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } })
    expect(await host.runHandshake(rpc)).toBe(true)
    expect(host.hasHttpTools()).toBe(true)

    rpc.nextHandler = () => ({ protocolVersion: 99, agentCapabilities: {} })
    await expect(host.runHandshake(rpc)).rejects.toThrow('Sotto speaks ACP 1, and this TestOwn client answered ACP 99.')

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

    // ownServersChanged outdates connections only when the overlay fingerprint changes.
    const conn: FakeConnection = { rpc, nonce: 'n1', clientRevision: 0, patchRevision: 0, mode: 'auto-accept-edits', closing: false, model: undefined, effort: undefined, tools: new Map() }
    host.seedConnectedThread('t1', 'sess-1', conn)
    host.ownServersChanged()
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(host.isOutdated('t1')).toBe(false)

    host.availableServers = [{ id: 's1', name: 'Local', address: 'http://127.0.0.1:8080/v1', keyed: false, models: [{ id: 'm1', name: 'M1', context: 8192, thinking: false, images: false }, { id: 'm2', name: 'M2', context: 8192, thinking: false, images: false }] }]
    host.ownServersChanged()
    await new Promise(resolve => setTimeout(resolve, 15))
    expect((await host.snapshot()).models.map(m => m.id)).toEqual(['own:s1:m1', 'own:s1:m2'])

    // clientUpdated refuses too-old version and outdates older processes on upgrade.
    host.nextVersion = '0.9.0'
    await expect(host.clientUpdated()).rejects.toThrow('TestOwn 0.9.0 is too old.')
    host.nextVersion = '1.2.0'
    await host.clientUpdated()
    expect((await host.snapshot()).version).toBe('1.2.0 / ACP 1')
    expect((await host.snapshot()).verifiedVersion).toBe('1.0.0')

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
})
