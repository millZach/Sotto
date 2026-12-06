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
import type { HostService } from '../../src/main/agents/hostService'
import { PairedClients } from '../../src/main/agents/pairing'
import { RetainedDraftStore } from '../../src/main/agents/retainedDraftStore'
import { SocketHostService } from '../../src/main/agents/socketHostService'
import {
  agentStateSchema,
  defaultAgentConfiguration,
  type AgentState,
  type AgentThread,
  type AgentThreadDetail,
  type AgentThreadDetailDelta,
  type AgentThreadDetailUpdate,
} from '../../src/shared/agents'
import { noteThreadsReplaced } from '../../src/shared/threadListPatches'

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
    threadId: threads[catalogIndex]!.id,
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

async function createHarness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'sotto-socket-hotpath-'))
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
    close: async () => {
      await client.close()
      await server.close()
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    },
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

    try {
      const PUSHES = 10
      for (let i = 0; i < PUSHES; i++) {
        const expectedStates = receivedStates.length + 1
        const expectedDeltas = receivedDeltas.length + 1
        h.emitShellChunk(10 + i)
        h.emitDetailDelta(2 + i, `token-${i} `)
        await expect.poll(() => receivedStates.length >= expectedStates && receivedDeltas.length >= expectedDeltas, { timeout: 5_000 }).toBe(true)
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
          cloneCalls,
          identifyThreadsCalls: identifySpy.mock.calls.length,
          sameRefs,
        }))
      }

      // Deterministic work-count guards:
      expect(h.counters.shellCopies).toBe(0)
      expect(stringifyChars / PUSHES).toBeLessThan(8_000)
      expect(cloneCalls).toBe(0)
      expect(identifySpy).not.toHaveBeenCalled()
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
    } finally {
      stringifySpy.mockRestore()
      cloneSpy.mockRestore()
      identifySpy.mockRestore()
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

    // Benchmark 5 runs × 50 detail-delta receives directly on SocketHostService.receive.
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

    // Benchmark 5 runs × 50 server-side sendShell pushes synchronously (measuring server push CPU).
    // Each emit after the 50 ms coalescing window runs sendShell synchronously on the server loop.
    const serverPushMs: number[] = []
    for (let run = 0; run < RUNS; run++) {
      let runTotal = 0
      for (let i = 0; i < 10; i++) {
        await new Promise(resolve => setTimeout(resolve, 55))
        const start = performance.now()
        h.emitShellChunk(1000 + run * 100 + i)
        runTotal += performance.now() - start
      }
      serverPushMs.push(runTotal)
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
