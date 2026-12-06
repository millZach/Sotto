// @vitest-environment node
/**
 * Work-count regression guards and opt-in wall-clock benchmark for the 20 Hz socket push hot path
 * (`src/host/socketServer.ts` + `src/main/agents/socketHostService.ts`).
 *
 * At forge's scale (~200 threads, ~205 KB of unchanged `kept-parts` shell data), streaming one thread at 20 Hz
 * previously serialized and SHA-1 hashed all ~205 KB on every push before throwing it away and serializing the ~3 KB
 * kept-parts frame a second time, cloned the whole shell on `service.shell()`, and on the desktop client re-hydrated
 * all ~205 KB BEFORE `hostPushSchema.safeParse` — re-validating and re-allocating every unchanged part, breaking
 * downstream `===` reference identity, scanning all threads for drafts/validation, and `structuredClone`ing every
 * `detail-delta`.
 *
 * To run the opt-in wall-clock benchmark:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/socketPushHotPath.perf.test.ts --maxWorkers=1
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startSocketServer } from '../../src/host/socketServer'
import { ThreadRecordsBroadcast } from '../../src/main/agents/agentStateBroadcast'
import { LocalHostService, type HostService } from '../../src/main/agents/hostService'
import { PairedClients } from '../../src/main/agents/pairing'
import { RetainedDraftStore } from '../../src/main/agents/retainedDraftStore'
import { SocketHostService } from '../../src/main/agents/socketHostService'
import { E2EAgentHost } from '../../src/main/e2e/agentEffects'
import {
  agentStateSchema,
  defaultAgentConfiguration,
  type AgentState,
  type AgentThread,
  type AgentThreadDetail,
  type AgentThreadDetailDelta,
  type AgentThreadDetailUpdate,
} from '../../src/shared/agents'
import { hostPushSchema } from '../../src/shared/hostProtocol'
import { noteThreadsReplaced } from '../../src/shared/threadListPatches'
import { startFixtureHeadlessHost } from '../fixtures/desktopHostStack'
import { SAME_VERSION_HELD } from '../fixtures/socketHostFixture'

const HOST_ID = '5f92f641-6b8b-4d4a-8c3e-2d1a0b9c8e7f'
const BASE_TIME = '2026-12-06T12:00:00.000Z'

function makeUuid(index: number): string {
  const hex = index.toString(16).padStart(12, '0')
  return `10000000-0000-4000-8000-${hex}`
}

/** Builds a schema-valid forge-scale shell (~200 threads, ~205 KB of unchanged kept-parts). */
function buildForgeScaleShell(threadCount = 200): AgentState {
  const projects = Array.from({ length: 12 }, (_, index) => ({
    hostId: HOST_ID,
    id: `codex:project-${index}`,
    providerId: 'codex' as const,
    title: `Project ${index}`,
    path: `/srv/sotto/workspaces/project-${index}`,
  }))
  const models = Array.from({ length: 24 }, (_, index) => ({
    id: `codex:model-${index}`,
    name: `Model ${index}`,
    provider: 'Codex',
    providerId: 'codex' as const,
    ready: true,
  }))
  const threads: AgentThread[] = Array.from({ length: threadCount }, (_, index) => ({
    hostId: HOST_ID,
    id: `codex:thread-${index}`,
    projectId: projects[index % projects.length]!.id,
    providerId: 'codex' as const,
    title: `Synthetic thread ${index}`,
    status: index === 0 ? ('running' as const) : ('idle' as const),
    modelId: models[0]!.id,
    updatedAt: BASE_TIME,
    summary: {
      messageCount: 12,
      activityCount: 8,
      lastUser: { id: `u-${index}`, text: 'Run the socket benchmark', createdAt: BASE_TIME },
      lastAssistant: { id: `a-${index}`, text: `Reply text for thread ${index}`, createdAt: BASE_TIME },
    },
    messages: [],
    requests: [],
  }))
  // ~115 KB of unchanged skillCatalogs across threads (mirrors forge's host).
  const skillCatalogs = Array.from({ length: 40 }, (_, catalogIndex) => ({
    threadId: threads[catalogIndex % threads.length]!.id,
    providerId: 'codex' as const,
    cwd: `/srv/sotto/workspaces/project-${catalogIndex % projects.length}`,
    status: 'ready' as const,
    skills: Array.from({ length: 12 }, (_, skillIndex) => ({
      name: `skill-${catalogIndex}-${skillIndex}`,
      path: `/srv/sotto/workspaces/project-${catalogIndex % projects.length}/.agents/skills/skill-${skillIndex}/SKILL.md`,
      description: `Detailed skill description number ${skillIndex} for workspace ${catalogIndex} covering review, verification, and architecture guidance.`,
      scope: 'repo' as const,
      enabled: true,
    })),
    errors: [],
  }))
  // ~46 KB of unchanged deliveries.
  const deliveries = Array.from({ length: 180 }, (_, index) => ({
    threadId: threads[index % threadCount]!.id,
    draftId: makeUuid(1000 + index),
    status: 'accepted' as const,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    commandId: `cmd-${index}`,
    messageId: `msg-${index}`,
    packetDigest: 'a'.repeat(64),
  }))
  const deliveredDrafts = Array.from({ length: 128 }, (_, index) => ({
    threadId: threads[index % threadCount]!.id,
    draftId: makeUuid(2000 + index),
  }))
  const obsoleteDrafts = Array.from({ length: 128 }, (_, index) => ({
    threadId: threads[index % threadCount]!.id,
    draftId: makeUuid(3000 + index),
  }))
  const followupReceipts = Array.from({ length: 80 }, (_, index) => ({
    threadId: threads[index % threadCount]!.id,
    draftId: makeUuid(4000 + index),
  }))
  const capabilities = {
    projects: true,
    threads: true,
    submit: true,
    observe: true,
    questions: true,
    permissions: true,
    interrupt: true,
    messageOrigin: true,
    reconcile: true,
  }
  const providers = [{
    id: 'codex' as const,
    connection: 'connected' as const,
    name: 'Codex',
    version: '1.0.0',
    capabilities,
  }]
  const raw: AgentState = {
    hostId: HOST_ID,
    configuration: { ...defaultAgentConfiguration(), enabled: true, defaultModelId: models[0]!.id, newThreadModelId: models[0]!.id },
    skillCatalogs,
    connection: 'connected',
    host: {
      hostId: HOST_ID,
      providers,
      connected: true,
      name: 'Forge host',
      version: '1.0.0',
      capabilities,
      models,
      projects,
      threads,
    },
    activeThreadId: threads[0]!.id,
    activeProjectId: projects[0]!.id,
    draft: '',
    draftThreadId: null,
    composing: false,
    deliveredDrafts,
    obsoleteDrafts,
    deliveries,
    followupReceipts,
    draftRequestId: null,
    globalLaneBusy: false,
    notice: '',
    error: null,
    credentials: { reasoning: false, secure: true },
    reasoningAccounts: [],
    historyEnabled: true,
  }
  return agentStateSchema.parse(raw)
}

interface Harness {
  root: string
  server: Awaited<ReturnType<typeof startSocketServer>>
  client: SocketHostService
  emitShellChunk(chunkIndex: number): AgentState
  emitDetailDelta(revision: number, chunkText: string): AgentThreadDetailDelta
  counters: { shellCopies: number; replyViews: number }
  close(): Promise<void>
}

async function createHarness(options: { retainedDrafts?: RetainedDraftStore } = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'sotto-socket-hotpath-'))
  let server: Awaited<ReturnType<typeof startSocketServer>> | undefined
  let client: SocketHostService | undefined
  const close = async (): Promise<void> => {
    await client?.close().catch(() => undefined)
    await server?.close().catch(() => undefined)
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined)
  }
  try {
    const pairing = new PairedClients(root)
    await pairing.load()
    const paired = await pairing.redeem(pairing.issuePairingCode().code, 'Desktop')
    let current = buildForgeScaleShell(200)
    const streamThreadId = current.host.threads[0]!.id
    let detail: AgentThreadDetail = {
      threadId: streamThreadId,
      revision: 1,
      messages: [
        { id: 'msg-user-1', role: 'user', text: 'Benchmark prompt', createdAt: BASE_TIME },
        { id: 'msg-asst-1', role: 'assistant', text: 'Initial ', createdAt: BASE_TIME },
      ],
      activities: [
        { id: 'act-1', turnId: 'turn-1', sequence: 1, kind: 'command', status: 'running', title: 'Run tests', command: 'npm test', output: 'line 0\n' },
      ],
    }
    const stateListeners = new Set<(state: AgentState) => void>()
    const detailListeners = new Set<(update: AgentThreadDetailUpdate) => void>()
    const counters = { shellCopies: 0, replyViews: 0 }

    const service: HostService = {
      shell: () => { counters.shellCopies++; return structuredClone(current) },
      view: () => current,
      replyView: () => { counters.replyViews++; return current },
      state: () => structuredClone(current),
      threadDetail: id => id === streamThreadId ? structuredClone(detail) : null,
      command: async command => {
        if (command.type === 'select-thread') {
          current = { ...current, activeThreadId: command.threadId }
        }
        return current
      },
      events: () => [],
      subscribe: listener => { stateListeners.add(listener); return () => stateListeners.delete(listener) },
      subscribeThreadDetail: listener => { detailListeners.add(listener); return () => detailListeners.delete(listener) },
    }

    server = await startSocketServer({
      service,
      pairing,
      port: 0,
      watcherDesktops: { refresh: async () => undefined, has: id => id === paired.clientId },
    })
    client = new SocketHostService({
      url: `http://127.0.0.1:${server.descriptor.port}`,
      token: paired.token,
      expectedHostId: HOST_ID,
      catchUpEvents: false,
      ...(options.retainedDrafts ? { retainedDrafts: options.retainedDrafts } : {}),
    })
    await client.connect()
    await client.observe([streamThreadId])

    const emitShellChunk = (chunkIndex: number): AgentState => {
      const previous = current
      const threads = previous.host.threads.slice()
      const target = threads[0]!
      threads[0] = {
        ...target,
        summary: {
          ...target.summary!,
          lastAssistant: { id: 'a-0', text: `Streaming chunk ${chunkIndex} `.repeat(3), createdAt: BASE_TIME },
        },
      }
      const nextHost = { ...previous.host, threads }
      noteThreadsReplaced(nextHost, previous.host, [0])
      current = { ...previous, host: nextHost }
      for (const listener of stateListeners) listener(current)
      return current
    }

    const emitDetailDelta = (revision: number, chunkText: string): AgentThreadDetailDelta => {
      const baseRevision = detail.revision
      const msg = detail.messages[1]!
      detail = {
        ...detail,
        revision,
        messages: [detail.messages[0]!, { ...msg, text: msg.text + chunkText }],
      }
      const delta: AgentThreadDetailDelta = {
        threadId: streamThreadId,
        baseRevision,
        revision,
        messageDeltas: [{ id: 'msg-asst-1', appendText: chunkText }],
        activityDeltas: [],
      }
      for (const listener of detailListeners) listener(delta)
      return delta
    }

    // Prime first shell push so kept-parts & changed-thread-records base is established.
    let primed = false
    const offPrime = client.subscribe(() => { primed = true })
    emitShellChunk(0)
    await expect.poll(() => primed).toBe(true)
    offPrime()
    // Wait out the 50 ms coalescing window so the measured burst starts cleanly.
    await new Promise(resolve => setTimeout(resolve, 65))

    return {
      root,
      server,
      client,
      emitShellChunk,
      emitDetailDelta,
      counters,
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

const harnesses: Harness[] = []
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close()
})

describe('20 Hz socket push hot path', () => {
  it('avoids full-state serialization, cloning, and re-validation on kept-parts streaming pushes', async () => {
    const h = await createHarness()
    harnesses.push(h)

    const receivedStates: AgentState[] = []
    const receivedDeltas: AgentThreadDetailUpdate[] = []
    const offState = h.client.subscribe(state => { receivedStates.push(state) })
    const offDetail = h.client.subscribeThreadDetail(update => { receivedDeltas.push(update) })

    // Prime baseline state reference after kept-parts is active.
    h.emitShellChunk(1)
    await expect.poll(() => receivedStates.length).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 65))
    const baseline = receivedStates[0]!

    h.counters.shellCopies = 0
    let stringifyChars = 0
    let stringifyCalls = 0
    const origStringify = JSON.stringify
    const stringifySpy = vi.spyOn(JSON, 'stringify').mockImplementation(((value: unknown, replacer?: unknown, space?: unknown) => {
      const out = origStringify(value, replacer as never, space as never)
      if (typeof out === 'string') { stringifyCalls++; stringifyChars += out.length }
      return out
    }) as typeof JSON.stringify)
    const origStructuredClone = globalThis.structuredClone
    let cloneCalls = 0
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone').mockImplementation((value: unknown, options?: StructuredSerializeOptions) => {
      cloneCalls++
      return origStructuredClone(value, options)
    })
    const identifySpy = vi.spyOn(RetainedDraftStore.prototype, 'identifyThreads')
    const origSafeParse = hostPushSchema.safeParse.bind(hostPushSchema)
    const safeParseSpy = vi.spyOn(hostPushSchema, 'safeParse')

    try {
      const PUSHES = 10
      let maxPushChars = 0
      const parsedShellInputs: Array<{ state: Record<string, unknown> & { host: Record<string, unknown> } }> = []
      safeParseSpy.mockImplementation(((input: unknown) => {
        if (input && typeof input === 'object' && (input as { event?: unknown }).event === 'shell') {
          const state = (input as { state?: unknown }).state
          if (state && typeof state === 'object' && 'host' in state) {
            const host = (state as { host?: unknown }).host
            if (host && typeof host === 'object') {
              parsedShellInputs.push({
                state: {
                  ...(state as Record<string, unknown>),
                  host: { ...(host as Record<string, unknown>) },
                },
              })
            }
          }
        }
        return origSafeParse(input)
      }) as typeof hostPushSchema.safeParse)
      for (let i = 0; i < PUSHES; i++) {
        const charsBefore = stringifyChars
        const expectedStates = receivedStates.length + 1
        const expectedDeltas = receivedDeltas.length + 1
        h.emitShellChunk(10 + i)
        h.emitDetailDelta(2 + i, `token-${i} `)
        await expect.poll(() => receivedStates.length >= expectedStates && receivedDeltas.length >= expectedDeltas, { timeout: 5_000 }).toBe(true)
        const pushChars = stringifyChars - charsBefore
        if (pushChars > maxPushChars) maxPushChars = pushChars
        await new Promise(resolve => setTimeout(resolve, 55))
      }

      const after = receivedStates.at(-1)!
      const sameRefs = {
        skillCatalogs: after.skillCatalogs === baseline.skillCatalogs,
        deliveries: after.deliveries === baseline.deliveries,
        deliveredDrafts: after.deliveredDrafts === baseline.deliveredDrafts,
        obsoleteDrafts: after.obsoleteDrafts === baseline.obsoleteDrafts,
        followupReceipts: after.followupReceipts === baseline.followupReceipts,
        projects: after.host.projects === baseline.host.projects,
        providers: after.host.providers === baseline.host.providers,
        configuration: after.configuration === baseline.configuration,
        credentials: after.credentials === baseline.credentials,
        capabilities: after.host.capabilities === baseline.host.capabilities,
        models: after.host.models === baseline.host.models,
      }
      if (process.env.SOTTO_PERF_BENCH === '1') {
        console.log('SOCKET-PUSH-COUNTS', JSON.stringify({
          pushes: PUSHES,
          shellCopies: h.counters.shellCopies,
          stringifyCalls,
          stringifyChars,
          stringifyCharsPerPush: Math.round(stringifyChars / PUSHES),
          maxPushChars,
          cloneCalls,
          identifyThreadsCalls: identifySpy.mock.calls.length,
          parsedShellCount: parsedShellInputs.length,
          sameRefs,
        }))
      }

      // Deterministic work-count guards:
      expect(h.counters.shellCopies).toBe(0)
      expect(maxPushChars).toBeLessThan(8_000)
      expect(stringifyChars / PUSHES).toBeLessThan(8_000)
      // 1 structuredClone per detail-delta listener for mutation isolation; 0 from shell copies or retainedDrafts.list().
      expect(cloneCalls).toBe(PUSHES)
      expect(identifySpy).not.toHaveBeenCalled()
      // Prove Zod never re-validated the ~205 KB of unchanged kept-parts on any kept push.
      expect(parsedShellInputs).toHaveLength(PUSHES)
      for (const parsedInput of parsedShellInputs) {
        expect(parsedInput.state.skillCatalogs).toBeUndefined()
        expect(parsedInput.state.deliveries).toBeUndefined()
        expect(parsedInput.state.deliveredDrafts).toBeUndefined()
        expect(parsedInput.state.obsoleteDrafts).toBeUndefined()
        expect(parsedInput.state.followupReceipts).toBeUndefined()
        expect(parsedInput.state.host.providers).toBeUndefined()
        expect(parsedInput.state.host.projects).toEqual([])
      }
      expect(sameRefs).toEqual({
        skillCatalogs: true,
        deliveries: true,
        deliveredDrafts: true,
        obsoleteDrafts: true,
        followupReceipts: true,
        projects: true,
        providers: true,
        configuration: true,
        credentials: true,
        capabilities: true,
        models: true,
      })
      // Certified kept parts on view() are recursively frozen so readers cannot corrupt retained state; shell() stays mutable.
      const view = h.client.view()
      expect(Object.isFrozen(view.skillCatalogs)).toBe(true)
      expect(Object.isFrozen(view.skillCatalogs![0]!.skills[0])).toBe(true)
      expect(Object.isFrozen(view.host.projects)).toBe(true)
      expect(Object.isFrozen(view.host.projects[0])).toBe(true)
      expect(() => { (view.skillCatalogs![0]!.skills[0] as { name: string }).name = 'corrupted' }).toThrow(TypeError)
      const mutableShell = h.client.shell()
      expect(Object.isFrozen(mutableShell.host.projects)).toBe(false)
      expect(Object.isFrozen(mutableShell.skillCatalogs![0]!.skills[0])).toBe(false)
      mutableShell.skillCatalogs![0]!.skills[0]!.name = 'edited-copy'
      expect(h.client.view().skillCatalogs![0]!.skills[0]!.name).toBe('skill-0-0')
    } finally {
      stringifySpy.mockRestore()
      cloneSpy.mockRestore()
      identifySpy.mockRestore()
      safeParseSpy.mockRestore()
      offState()
      offDetail()
    }
  }, 30_000)

  it('preserves schema validation, legacy management, newer-host unknown keys, and hostId checks on certified kept-parts pushes', async () => {
    const h = await createHarness()
    harnesses.push(h)

    const transport = h.client as unknown as { receive(text: string): void }
    const realReceive = transport.receive.bind(h.client)
    let firstKeptFrame = ''
    transport.receive = text => {
      if (!firstKeptFrame && text.includes('"event":"shell"') && text.includes('"kept":')) firstKeptFrame = text
      realReceive(text)
    }

    const heard: AgentState[] = []
    const off = h.client.subscribe(state => { heard.push(state) })
    h.emitShellChunk(1)
    await expect.poll(() => firstKeptFrame.length).toBeGreaterThan(0)
    transport.receive = realReceive
    const baseState = heard.at(-1)!

    const parsed = JSON.parse(firstKeptFrame) as {
      v: 1
      event: 'shell'
      state: Record<string, unknown> & { kept?: string[]; host: Record<string, unknown> & { kept?: string[] } }
      threads: { revision: number; base: number | null; changed: AgentThread[] }
      eventPage?: unknown
    }

    // 1. A kept-parts push where `notice` changes applies the new notice while keeping `===` identity on unchanged parts.
    const nextRev1 = parsed.threads.revision + 1
    const changedNoticePush = {
      ...parsed,
      state: {
        ...parsed.state,
        kept: (parsed.state.kept ?? []).filter(key => key !== 'notice'),
        notice: 'Updated notice via kept-parts',
      },
      threads: { ...parsed.threads, base: parsed.threads.revision, revision: nextRev1, changed: [] },
    }
    realReceive(JSON.stringify(changedNoticePush))
    const afterNotice = heard.at(-1)!
    expect(afterNotice.notice).toBe('Updated notice via kept-parts')
    expect(afterNotice.skillCatalogs).toBe(baseState.skillCatalogs)
    expect(afterNotice.deliveries).toBe(baseState.deliveries)
    expect(afterNotice.host.projects).toBe(baseState.host.projects)
    expect(afterNotice.configuration).toBe(baseState.configuration)

    // 2. A full push carrying legacy `assignments` and an unknown newer-host key followed by a kept-parts push naming both
    //    preserves `legacyManagement: true` and does not trigger a spurious `readShell()` resync.
    const readShellSpy = vi.spyOn(h.client, 'readShell')
    const fullRev = nextRev1 + 1
    const fullState = h.client.shell()
    const legacyFullPush = {
      v: 1,
      event: 'shell',
      state: {
        ...fullState,
        assignments: [{ id: 'legacy-1' }],
        futureHostField: { version: 2 },
        host: { ...fullState.host, threads: [] },
      },
      threads: { revision: fullRev, base: null, changed: fullState.host.threads },
      eventPage: { events: [], latestSeq: 0, hasMore: false },
    }
    realReceive(JSON.stringify(legacyFullPush))
    expect(heard.at(-1)!.legacyManagement).toBe(true)

    const keptAfterLegacy = {
      v: 1,
      event: 'shell',
      state: {
        kept: [
          'hostId', 'configuration', 'skillCatalogs', 'connection', 'activeThreadId', 'activeProjectId',
          'draft', 'draftThreadId', 'composing', 'deliveredDrafts', 'obsoleteDrafts', 'deliveries',
          'followupReceipts', 'draftRequestId', 'globalLaneBusy', 'notice', 'error', 'credentials',
          'reasoningAccounts', 'historyEnabled', 'assignments', 'futureHostField',
        ],
        host: {
          kept: ['hostId', 'providers', 'connected', 'name', 'version', 'capabilities', 'projects'],
          threads: [],
          models: fullState.host.models,
        },
      },
      threads: { revision: fullRev + 1, base: fullRev, changed: [] },
      eventPage: { events: [], latestSeq: 0, hasMore: false },
    }
    realReceive(JSON.stringify(keptAfterLegacy))
    expect(readShellSpy).not.toHaveBeenCalled()
    expect(heard.at(-1)!.legacyManagement).toBe(true)
    readShellSpy.mockRestore()

    // 3. Incremental `validateState` still rejects a replaced thread carrying a mismatched `hostId`.
    const wrongHostRev = fullRev + 2
    const badHostPush = {
      ...keptAfterLegacy,
      threads: {
        revision: wrongHostRev,
        base: fullRev + 1,
        changed: [{ ...fullState.host.threads[0]!, hostId: '99999999-9999-4999-8999-999999999999' }],
      },
    }
    realReceive(JSON.stringify(badHostPush))
    expect(h.client.connected()).toBe(false)
    off()
  }, 15_000)

  it('rejects an invalid changed field inside a certified kept-parts push', async () => {
    const h = await createHarness()
    harnesses.push(h)

    const transport = h.client as unknown as { receive(text: string): void }
    const realReceive = transport.receive.bind(h.client)
    let firstKeptFrame = ''
    transport.receive = text => {
      if (!firstKeptFrame && text.includes('"event":"shell"') && text.includes('"kept":')) firstKeptFrame = text
      realReceive(text)
    }
    h.emitShellChunk(1)
    await expect.poll(() => firstKeptFrame.length).toBeGreaterThan(0)
    transport.receive = realReceive

    const parsed = JSON.parse(firstKeptFrame) as {
      v: 1
      event: 'shell'
      state: Record<string, unknown> & { kept?: string[]; host: Record<string, unknown> }
      threads: { revision: number; base: number | null; changed: AgentThread[] }
    }
    const badPush = {
      ...parsed,
      state: {
        ...parsed.state,
        kept: (parsed.state.kept ?? []).filter(key => key !== 'connection'),
        connection: 'invalid-state-value',
      },
      threads: { ...parsed.threads, base: parsed.threads.revision, revision: parsed.threads.revision + 1, changed: [] },
    }
    realReceive(JSON.stringify(badPush))
    expect(h.client.connected()).toBe(false)
  }, 15_000)

  it('keeps legacyManagement, duplicate kept keys, __proto__ safety, intervening replies, duplicate thread IDs, and detail listener isolation exact', async () => {
    const h = await createHarness()
    harnesses.push(h)

    const transport = h.client as unknown as {
      receive(text: string): void
      publish(state: AgentState, authoritative?: boolean): void
    }
    const realReceive = transport.receive.bind(h.client)
    const heard: AgentState[] = []
    const offState = h.client.subscribe(state => { heard.push(state) })
    const fullState = h.client.shell()

    // 1. Legacy management matrix: kept `legacyManagement: false` + newly nonempty `assignments` => true;
    //    then kept `legacyManagement` + cleared `assignments: []` => false.
    const rev0 = 500
    realReceive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: { ...fullState, legacyManagement: false, assignments: [], host: { ...fullState.host, threads: [] } },
      threads: { revision: rev0, base: null, changed: fullState.host.threads },
      eventPage: { events: [], latestSeq: 0, hasMore: false },
    }))
    expect(heard.at(-1)!.legacyManagement).toBe(false)

    const baseKeptTop = [
      'hostId', 'configuration', 'skillCatalogs', 'connection', 'activeThreadId', 'activeProjectId',
      'draft', 'draftThreadId', 'composing', 'deliveredDrafts', 'obsoleteDrafts', 'deliveries',
      'followupReceipts', 'draftRequestId', 'globalLaneBusy', 'notice', 'error', 'credentials',
      'reasoningAccounts', 'historyEnabled', 'legacyManagement',
    ]
    const baseKeptHost = ['hostId', 'providers', 'connected', 'name', 'version', 'capabilities', 'projects']
    realReceive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: {
        kept: baseKeptTop,
        assignments: [{ id: 'a1' }],
        host: { kept: baseKeptHost, threads: [], models: fullState.host.models },
      },
      threads: { revision: rev0 + 1, base: rev0, changed: [] },
      eventPage: { events: [], latestSeq: 0, hasMore: false },
    }))
    expect(heard.at(-1)!.legacyManagement).toBe(true)

    realReceive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: {
        kept: baseKeptTop,
        assignments: [],
        host: { kept: baseKeptHost, threads: [], models: fullState.host.models },
      },
      threads: { revision: rev0 + 2, base: rev0 + 1, changed: [] },
      eventPage: { events: [], latestSeq: 0, hasMore: false },
    }))
    expect(heard.at(-1)!.legacyManagement).toBe(false)

    // 2. Duplicate kept names cannot mask a dropped key: omitting `historyEnabled` while repeating `notice`
    //    must drop `historyEnabled` from `rawTopKeys` so a subsequent push keeping `historyEnabled` triggers `readShell`.
    const readShellSpy = vi.spyOn(h.client, 'readShell').mockResolvedValue(fullState)
    realReceive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: {
        kept: [...baseKeptTop.filter(k => k !== 'historyEnabled'), 'notice'],
        assignments: [],
        host: { kept: baseKeptHost, threads: [], models: fullState.host.models },
      },
      threads: { revision: rev0 + 3, base: rev0 + 2, changed: [] },
      eventPage: { events: [], latestSeq: 0, hasMore: false },
    }))
    expect(readShellSpy).not.toHaveBeenCalled()
    realReceive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: {
        kept: [...baseKeptTop],
        assignments: [],
        host: { kept: baseKeptHost, threads: [], models: fullState.host.models },
      },
      threads: { revision: rev0 + 4, base: rev0 + 3, changed: [] },
      eventPage: { events: [], latestSeq: 0, hasMore: false },
    }))
    expect(readShellSpy).toHaveBeenCalledTimes(1)
    readShellSpy.mockRestore()

    // 3. Intervening command reply between two pushes: an empty delta on the next push restores the push's thread
    //    list, so `threadKind()` must agree with the applied shell rather than retaining the reply's kind.
    const revReplyBase = 600
    const targetId = fullState.host.threads[0]!.id
    realReceive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: { ...fullState, host: { ...fullState.host, threads: [] } },
      threads: { revision: revReplyBase, base: null, changed: fullState.host.threads },
      eventPage: { events: [], latestSeq: 0, hasMore: false },
    }))
    expect(h.client.threadKind(targetId)).toBeUndefined()
    const replyState = h.client.shell()
    replyState.host.threads[0] = { ...replyState.host.threads[0]!, kind: 'watcher' }
    transport.publish(replyState, false)
    expect(h.client.threadKind(targetId)).toBe('watcher')
    realReceive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: {
        kept: baseKeptTop.filter(k => k !== 'legacyManagement'),
        host: { kept: baseKeptHost, threads: [], models: fullState.host.models },
      },
      threads: { revision: revReplyBase + 1, base: revReplyBase, changed: [] },
      eventPage: { events: [], latestSeq: 0, hasMore: false },
    }))
    expect(h.client.view().host.threads[0]!.kind).toBeUndefined()
    expect(h.client.threadKind(targetId)).toBeUndefined()

    // 4. Duplicate thread IDs in a complete list preserve first-match `.find()` precedence.
    const dupState = h.client.shell()
    dupState.host.threads = [
      { ...dupState.host.threads[0]!, id: 'dup-thread', kind: 'watcher' },
      { ...dupState.host.threads[0]!, id: 'dup-thread', kind: 'watcher-history' },
    ]
    transport.publish(dupState, false)
    expect(h.client.threadKind('dup-thread')).toBe('watcher')

    // 5. Detail listener mutation isolation: mutating a message in listener 1 does not affect listener 2 or threadDetail().
    //    Re-publish `fullState` and read `targetId`'s detail so `targetId` is cached after step 3's Watcher-kind test.
    transport.publish(fullState, false)
    await h.client.readThreadDetail(targetId)
    const seenByListener2: string[] = []
    const off1 = h.client.subscribeThreadDetail(update => {
      if ('messageDeltas' in update && update.messageDeltas[0] && 'message' in update.messageDeltas[0]) {
        update.messageDeltas[0].message.text = 'MUTATED'
      }
    })
    const off2 = h.client.subscribeThreadDetail(update => {
      if ('messageDeltas' in update && update.messageDeltas[0] && 'message' in update.messageDeltas[0]) {
        seenByListener2.push(update.messageDeltas[0].message.text)
      }
    })
    const revBefore = h.client.threadDetail(targetId)!.revision
    realReceive(JSON.stringify({
      v: 1,
      event: 'detail-delta',
      threadId: targetId,
      delta: {
        threadId: targetId,
        baseRevision: revBefore,
        revision: revBefore + 1,
        messageDeltas: [{ message: { id: 'msg-iso', role: 'assistant', text: 'Original', createdAt: BASE_TIME } }],
        activityDeltas: [],
      },
    }))
    expect(seenByListener2).toEqual(['Original'])
    expect(h.client.threadDetail(targetId)!.messages.find(m => m.id === 'msg-iso')?.text).toBe('Original')
    off1()
    off2()

    // 6. Whole-shell push without `message.threads` resets `cachedFromPush` so a subsequent empty delta
    //    rebuilds `threadsById` cleanly instead of leaving the whole-shell push's thread kind in the index.
    const revWholeBase = 650
    realReceive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: { ...fullState, host: { ...fullState.host, threads: [] } },
      threads: { revision: revWholeBase, base: null, changed: fullState.host.threads },
      eventPage: { events: [], latestSeq: 0, hasMore: false },
    }))
    expect(h.client.threadKind(targetId)).toBeUndefined()
    const wholeNoThreads = h.client.shell()
    wholeNoThreads.host.threads[0] = { ...wholeNoThreads.host.threads[0]!, kind: 'watcher' }
    realReceive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: wholeNoThreads,
      eventPage: { events: [], latestSeq: 0, hasMore: false },
    }))
    expect(h.client.view().host.threads[0]!.kind).toBe('watcher')
    expect(h.client.threadKind(targetId)).toBe('watcher')
    realReceive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: { ...fullState, host: { ...fullState.host, threads: [] } },
      threads: { revision: revWholeBase + 1, base: revWholeBase, changed: [] },
      eventPage: { events: [], latestSeq: 0, hasMore: false },
    }))
    expect(h.client.view().host.threads[0]!.kind).toBeUndefined()
    expect(h.client.threadKind(targetId)).toBeUndefined()

    // 7. `__proto__` own property on `state.host` cannot satisfy missing required host fields via prototype inheritance.
    const revProto = 700
    realReceive(JSON.stringify({
      v: 1,
      event: 'shell',
      state: { ...fullState, host: { ...fullState.host, threads: [] } },
      threads: { revision: revProto, base: null, changed: fullState.host.threads },
      eventPage: { events: [], latestSeq: 0, hasMore: false },
    }))
    const protoPayload = `{"v":1,"event":"shell","state":{"kept":${JSON.stringify(baseKeptTop.filter(k => k !== 'legacyManagement'))},"host":{"kept":["hostId","providers","name","version","capabilities","projects"],"__proto__":{"connected":true},"threads":[],"models":${JSON.stringify(fullState.host.models)}}},"threads":{"revision":${revProto + 1},"base":${revProto},"changed":[]},"eventPage":{"events":[],"latestSeq":0,"hasMore":false}}`
    realReceive(protoPayload)
    expect(h.client.connected()).toBe(false)
    offState()
  }, 15_000)

  it('uses O(1) ThreadRecordsBroadcast patchedEncodes on real LocalHostService streaming pushes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sotto-socket-local-patched-'))
    const native = new E2EAgentHost()
    let host: Awaited<ReturnType<typeof startFixtureHeadlessHost>> | undefined
    let client: SocketHostService | undefined
    const encoders = new Set<ThreadRecordsBroadcast>()
    const origEncode = ThreadRecordsBroadcast.prototype.encode
    const encodeSpy = vi.spyOn(ThreadRecordsBroadcast.prototype, 'encode').mockImplementation(function (this: ThreadRecordsBroadcast, ...args) {
      encoders.add(this)
      return origEncode.apply(this, args)
    })
    const shellSpy = vi.spyOn(LocalHostService.prototype, 'shell')
    try {
      host = await startFixtureHeadlessHost({ dataDirectory: root, port: 0, providers: { codex: native } })
      const url = `http://127.0.0.1:${host.descriptor!.port}`
      const paired = await SocketHostService.pair(url, host.pairing.issuePairingCode().code, 'Desktop')
      client = new SocketHostService({ url, token: paired.token, expectedHostId: paired.hostId, heldProviders: SAME_VERSION_HELD, catchUpEvents: false })
      await client.connect()
      await expect.poll(() => client!.view().host.threads.length).toBeGreaterThan(0)

      let pushes = 0
      const off = client.subscribe(() => { pushes++ })
      // Prime the first streaming push after hello so the encoder commits the coordinator's broadcast host.
      native.event({
        type: 'background-work',
        threadId: 'workshop',
        text: '',
        status: 'running',
        backgroundWork: [{ id: makeUuid(7000), label: 'Prime streaming update', type: 'command' }],
      })
      await expect.poll(() => pushes).toBeGreaterThanOrEqual(1)
      await new Promise(resolve => setTimeout(resolve, 65))

      const patchedBefore = [...encoders].reduce((sum, encoder) => sum + encoder.patchedEncodes, 0)
      shellSpy.mockClear()
      for (let i = 0; i < 4; i++) {
        const target = pushes + 1
        native.event({
          type: 'background-work',
          threadId: 'workshop',
          text: '',
          status: 'running',
          backgroundWork: [{ id: makeUuid(7001 + i), label: `Streaming chunk ${i}`, type: 'command' }],
        })
        await expect.poll(() => pushes >= target, { timeout: 5_000 }).toBe(true)
        await new Promise(resolve => setTimeout(resolve, 60))
      }
      off()

      const patchedAfter = [...encoders].reduce((sum, encoder) => sum + encoder.patchedEncodes, 0)
      expect(patchedAfter - patchedBefore).toBeGreaterThanOrEqual(3)
      expect(shellSpy).not.toHaveBeenCalled()
    } finally {
      encodeSpy.mockRestore()
      shellSpy.mockRestore()
      await client?.close().catch(() => undefined)
      await host?.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined)
    }
  }, 20_000)

  it('isolates RetainedDraftStore per-host lookups when an unrelated host has many edited drafts', async () => {
    const otherHostId = '6a12f641-6b8b-4d4a-8c3e-2d1a0b9c8e7f'
    const store = new RetainedDraftStore()
    for (let i = 0; i < 80; i++) {
      store.put({
        hostId: otherHostId,
        providerId: 'codex',
        draft: {
          threadId: `codex:other-thread-${i}`,
          draftId: makeUuid(5000 + i),
          text: `Unrelated draft ${i}`,
          attachments: [],
          requestId: null,
          updatedAt: BASE_TIME,
        },
        questionsDigest: null,
        saved: false,
        recovery: false,
      })
    }
    const h = await createHarness({ retainedDrafts: store })
    harnesses.push(h)

    // Mutate a draft on the unrelated host right before streaming pushes on HOST_ID.
    store.put({
      hostId: otherHostId,
      providerId: 'codex',
      draft: {
        threadId: 'codex:other-thread-0',
        draftId: makeUuid(6000),
        text: 'Updated unrelated draft 0',
        attachments: [],
        requestId: null,
        updatedAt: BASE_TIME,
      },
      questionsDigest: null,
      saved: false,
      recovery: false,
    })

    expect(store.needsThreadIdentification(HOST_ID)).toBe(false)
    expect(store.needsThreadIdentification(otherHostId)).toBe(true)
    expect(store.read(HOST_ID)).toEqual([])
    expect(store.read(otherHostId)).toHaveLength(80)

    const identifySpy = vi.spyOn(store, 'identifyThreads')
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone')
    let states = 0
    const off = h.client.subscribe(() => { states++ })
    try {
      h.emitShellChunk(90)
      await expect.poll(() => states).toBe(1)
      expect(identifySpy).not.toHaveBeenCalled()
      expect(cloneSpy).not.toHaveBeenCalled()
    } finally {
      identifySpy.mockRestore()
      cloneSpy.mockRestore()
      off()
    }
  }, 15_000)

  it('delivers the host service state current at send time on a trailing coalesced push', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sotto-socket-coalesce-'))
    const pairing = new PairedClients(root)
    await pairing.load()
    const paired = await pairing.redeem(pairing.issuePairingCode().code, 'Desktop')
    let current = buildForgeScaleShell(10)
    const stateListeners = new Set<(state: AgentState) => void>()
    const service: HostService = {
      shell: () => structuredClone(current),
      replyView: () => current,
      state: () => structuredClone(current),
      threadDetail: () => null,
      command: async () => current,
      events: () => [],
      subscribe: listener => { stateListeners.add(listener); return () => stateListeners.delete(listener) },
    }
    const server = await startSocketServer({
      service,
      pairing,
      port: 0,
      watcherDesktops: { refresh: async () => undefined, has: id => id === paired.clientId },
    })
    const client = new SocketHostService({
      url: `http://127.0.0.1:${server.descriptor.port}`,
      token: paired.token,
      expectedHostId: HOST_ID,
      catchUpEvents: false,
    })
    try {
      await client.connect()
      const heard: string[] = []
      const off = client.subscribe(state => { heard.push(state.notice) })
      // First publish fires synchronously and opens the 50 ms coalescing window.
      current = { ...current, notice: 'first' }
      for (const listener of stateListeners) listener(current)
      // Second publish queues immediately inside the open 50 ms window; then state moves to 'latest' before the timer fires.
      current = { ...current, notice: 'queued' }
      for (const listener of stateListeners) listener(current)
      current = { ...current, notice: 'latest' }
      await expect.poll(() => heard.includes('latest')).toBe(true)
      expect(heard).toContain('first')
      expect(heard).not.toContain('queued')
      expect(heard.at(-1)).toBe('latest')
      off()
    } finally {
      await client.close()
      await server.close()
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  }, 15_000)

  it.skipIf(process.env.SOTTO_PERF_BENCH !== '1')('benchmarks direct receive + end-to-end 20 Hz push throughput', async () => {
    const h = await createHarness()
    harnesses.push(h)

    // Capture a realistic kept-parts shell wire frame and a detail-delta wire frame.
    const transport = h.client as unknown as { receive(text: string): void }
    const realReceive = transport.receive.bind(h.client)
    let keptShellFrame = ''
    let detailDeltaFrame = ''
    transport.receive = text => {
      if (!keptShellFrame && text.includes('"event":"shell"') && text.includes('"kept":')) keptShellFrame = text
      if (!detailDeltaFrame && text.includes('"event":"detail-delta"')) detailDeltaFrame = text
      realReceive(text)
    }

    let gotState = 0
    let gotDelta = 0
    const offState = h.client.subscribe(() => { gotState++ })
    const offDetail = h.client.subscribeThreadDetail(() => { gotDelta++ })
    h.emitShellChunk(100)
    h.emitDetailDelta(2, 'hello ')
    await expect.poll(() => gotState >= 1 && gotDelta >= 1).toBe(true)
    transport.receive = realReceive
    offState()
    offDetail()

    expect(keptShellFrame.length).toBeGreaterThan(0)
    expect(detailDeltaFrame.length).toBeGreaterThan(0)

    const parsedShell = JSON.parse(keptShellFrame) as { threads: { revision: number; base: number; changed: AgentThread[] } }
    const parsedDelta = JSON.parse(detailDeltaFrame) as { delta: { baseRevision: number; revision: number } }

    const median = (values: number[]): number => {
      const sorted = [...values].sort((a, b) => a - b)
      return sorted[Math.floor(sorted.length / 2)]!
    }

    // Benchmark 5 runs × 50 kept-parts shell receives directly on SocketHostService.receive.
    const CHUNKS = 50
    const RUNS = 5
    const shellReceiveMs: number[] = []
    let rev = parsedShell.threads.revision
    for (let run = 0; run < RUNS; run++) {
      const frames: string[] = []
      for (let i = 0; i < CHUNKS; i++) {
        const nextRev = rev + 1
        const frame = {
          ...parsedShell,
          threads: {
            ...parsedShell.threads,
            base: rev,
            revision: nextRev,
            changed: [{
              ...parsedShell.threads.changed[0]!,
              summary: { ...parsedShell.threads.changed[0]!.summary!, lastAssistant: { id: 'a-0', text: `Bench run ${run} chunk ${i}`, createdAt: BASE_TIME } },
            }],
          },
        }
        frames.push(JSON.stringify(frame))
        rev = nextRev
      }
      const start = performance.now()
      for (let i = 0; i < frames.length; i++) realReceive(frames[i]!)
      shellReceiveMs.push(performance.now() - start)
    }

    // Benchmark 5 runs × 50 detail-delta receives directly on SocketHostService.receive with an active listener.
    const offBenchDetail = h.client.subscribeThreadDetail(() => undefined)
    const deltaReceiveMs: number[] = []
    let dRev = parsedDelta.delta.revision
    for (let run = 0; run < RUNS; run++) {
      const frames: string[] = []
      for (let i = 0; i < CHUNKS; i++) {
        const nextRev = dRev + 1
        const frame = {
          ...parsedDelta,
          delta: {
            ...parsedDelta.delta,
            baseRevision: dRev,
            revision: nextRev,
          },
        }
        frames.push(JSON.stringify(frame))
        dRev = nextRev
      }
      const start = performance.now()
      for (let i = 0; i < frames.length; i++) realReceive(frames[i]!)
      deltaReceiveMs.push(performance.now() - start)
    }
    offBenchDetail()

    // Benchmark 5 runs × 10 server-side sendShell pushes synchronously on a fresh, cleanly aligned harness
    // (isolated from the direct-receive loop above so every timed server push is a real kept-parts push with zero resyncs).
    const serverHarness = await createHarness()
    harnesses.push(serverHarness)
    const serverReadShellSpy = vi.spyOn(serverHarness.client, 'readShell')
    const serverTransport = serverHarness.client as unknown as { receive(text: string): void }
    const origServerReceive = serverTransport.receive.bind(serverHarness.client)
    let timedServerShellFrames = 0
    let timedServerKeptFrames = 0
    serverTransport.receive = text => {
      if (text.includes('"event":"shell"')) {
        timedServerShellFrames++
        if (text.includes('"kept":')) timedServerKeptFrames++
      }
      origServerReceive(text)
    }
    const serverPushMs: number[] = []
    try {
      for (let run = 0; run < RUNS; run++) {
        let runTotal = 0
        for (let i = 0; i < 10; i++) {
          await new Promise(resolve => setTimeout(resolve, 55))
          const start = performance.now()
          serverHarness.emitShellChunk(1000 + run * 100 + i)
          runTotal += performance.now() - start
        }
        serverPushMs.push(runTotal)
      }
      await expect.poll(() => timedServerShellFrames).toBe(RUNS * 10)
      expect(serverReadShellSpy).not.toHaveBeenCalled()
      expect(timedServerKeptFrames).toBe(RUNS * 10)
    } finally {
      serverTransport.receive = origServerReceive
      serverReadShellSpy.mockRestore()
    }

    console.log('SOCKET-PUSH-BENCH', JSON.stringify({
      chunksPerRun: CHUNKS,
      runs: RUNS,
      keptShellWireBytes: keptShellFrame.length,
      serverPush10MedianMs: Number(median(serverPushMs).toFixed(2)),
      serverPushPerChunkMs: Number((median(serverPushMs) / 10).toFixed(3)),
      shellReceive50MedianMs: Number(median(shellReceiveMs).toFixed(2)),
      shellReceivePerChunkMs: Number((median(shellReceiveMs) / CHUNKS).toFixed(3)),
      deltaReceive50MedianMs: Number(median(deltaReceiveMs).toFixed(2)),
      deltaReceivePerChunkMs: Number((median(deltaReceiveMs) / CHUNKS).toFixed(3)),
    }))
  }, 30_000)
})
