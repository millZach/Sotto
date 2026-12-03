// @vitest-environment node
/**
 * Owner-scale phone bridge work and byte guards for `startSocketServer` and `SocketFrames`.
 *
 * Always-on tests assert deterministic byte sizes and call counts (no stopwatch assertions):
 * - A phone's repeat shell omits desktop-only fields (`skillCatalogs`, `threadDrafts`, `obsoleteDrafts`,
 *   desktop-only thread/worktree metadata), staying well under half of a full desktop shell at owner scale.
 * - Desktop draft edits and thread usage/turn churn push zero shells to connected phones.
 * - Command-output-only activity deltas whose `activitySummary` is unchanged push zero `detail-delta` frames
 *   to phones, while a subsequent real delta remaps `baseRevision` contiguously.
 * - `hello`, 20 Hz no-op publishes, and `select-thread` keep `watcherPhoneExclusions`, `mayAnswer`, and
 *   `service.shell()` reads strictly O(1) per operation rather than O(threads).
 *
 * Timing numbers (host CPU per no-op publish, 5.5 MB masked receive unmasking, 2 MB preview framing) run only
 * under `SOTTO_PERF_BENCH=1`:
 *
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/phoneBridge.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { afterAll, describe, expect, it } from 'vitest'
import { SocketFrames } from '../../src/host/socketFrames'
import { startSocketServer } from '../../src/host/socketServer'
import type { HostService } from '../../src/main/agents/hostService'
import { PairedClients } from '../../src/main/agents/pairing'
import type { AgentActivity } from '../../src/shared/agentActivity'
import type { AgentState, AgentThread, AgentThreadDetail, AgentThreadDetailDelta, AgentThreadDetailUpdate } from '../../src/shared/agents'
import { applyAgentThreadDetailDelta } from '../../src/shared/agentThreadDetail'
import { syntheticModelCatalog } from '../fixtures/modelCatalog'
import { median, PERF_BENCH, round } from '../fixtures/perfBench'

const PHONE_ACCEPTS = [
  'detail-delta', 'client-liveness', 'activity-summaries', 'model-catalog-revision',
  'provider-opencode', 'provider-cursor',
  'watcher-phone', 'watcher-phone-stop-all', 'watcher-phone-manage', 'watcher-phone-steer', 'watcher-phone-machines',
]
const HOST_ID = '11111111-1111-4111-8111-111111111111'
const FIXED_TIME = '2026-10-28T12:00:00.000Z'

function seeded(seed: number): () => number {
  return () => {
    seed = seed + 0x6d2b79f5 | 0
    let value = Math.imul(seed ^ seed >>> 15, 1 | seed)
    value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value
    return ((value ^ value >>> 14) >>> 0) / 4294967296
  }
}

function ownerScaleFixtures() {
  const rand = seeded(4242)
  const between = (low: number, high: number) => low + Math.floor(rand() * (high - low + 1))
  const syllables = ['so', 'tto', 'host', 'th', 'read', 'de', 'tail', 'sock', 'et', 'ag', 'ent', 'pro', 'vi', 'der', 'sh', 'ell', 'mo', 'del', 'cat', 'log']
  const vocabulary = Array.from({ length: 300 }, () => Array.from({ length: between(1, 4) }, () => syllables[between(0, syllables.length - 1)]).join(''))
  const words = (length: number): string => {
    let out = ''
    while (out.length < length) out += vocabulary[between(0, vocabulary.length - 1)]! + ' '
    return out.slice(0, length)
  }
  const models = syntheticModelCatalog(753)
  const projects = Array.from({ length: 12 }, (_, index) => ({
    id: `codex:project-${index}`, hostId: HOST_ID,
    providerId: (['codex', 'claude', 'grok', 'devin'] as const)[index % 4],
    title: `project-${index}`, path: `/home/user/dev/workspace-${index}`, workspaceSettledAt: null,
  }))
  const threads: AgentThread[] = Array.from({ length: 300 }, (_, index) => ({
    id: `thread-${index}`, hostId: HOST_ID,
    providerId: (['codex', 'claude', 'grok', 'devin'] as const)[index % 4],
    projectId: projects[index % projects.length]!.id,
    title: words(between(28, 60)).trim(), titleSource: 'generated',
    modelId: models[index % models.length]!.id, status: index < 4 ? 'running' : 'idle',
    workingDirectory: `/home/user/dev/workspace-${index % 12}/.worktrees/sotto-wt-${index}`,
    worktree: {
      mode: index % 3 === 0 ? 'independent' : 'shared', status: 'ready',
      branch: `feat/module-${index}`, path: `/home/user/dev/workspace-${index % 12}/.worktrees/sotto-wt-${index}`,
      repositoryRoot: `/home/user/dev/workspace-${index % 12}`, baseCommit: 'abcdef0123456789abcdef0123456789abcdef01',
    },
    pullRequests: index % 4 === 0 ? [{ number: 1000 + index, url: `https://github.com/millZach/Sotto/pull/${1000 + index}`, title: words(30).trim(), state: 'open' as const, draft: false, source: 'linked' as const, linkedAt: FIXED_TIME }] : undefined,
    wakeUpMessageIds: index % 10 === 0 ? [`wake-${index}-1`, `wake-${index}-2`] : undefined,
    messages: [], requests: [],
    summary: {
      messageCount: 12 + (index % 40), lastMessageAt: FIXED_TIME,
      runningTurnStartedAt: index < 4 ? FIXED_TIME : undefined,
      lastUser: { id: `u-${index}`, text: words(300), createdAt: FIXED_TIME },
      lastAssistant: { id: `a-${index}`, text: words(600), createdAt: FIXED_TIME },
      activityCount: 40 + (index % 200),
    },
    updatedAt: FIXED_TIME,
    usage: { latest: { input: 1000 + index, output: 500 + index }, rateVersions: [], partial: false, updatedAt: FIXED_TIME },
    lastTurn: { id: `turn-${index}`, status: index < 4 ? 'running' : 'completed' },
  }))
  const skillCatalogs = Array.from({ length: 30 }, (_, index) => ({
    threadId: `thread-${index}`, providerId: 'codex' as const, loadedAt: FIXED_TIME,
    skills: Array.from({ length: 20 }, (_, item) => ({
      id: `skill-${index}-${item}`, name: `skill-${item}`, description: words(100), scope: 'repo' as const,
      path: `/home/user/dev/workspace-${index % 12}/.agents/skills/s-${item}/SKILL.md`,
    })),
  }))
  const threadDrafts = Array.from({ length: 15 }, (_, index) => ({
    threadId: `thread-${index}`, draftId: randomUUID(), text: words(200), attachments: [], requestId: null,
  }))
  const state = {
    hostId: HOST_ID, connection: 'connected',
    configuration: {
      provider: 'codex', enabledProviders: ['codex', 'claude', 'grok', 'devin'], enabled: true,
      defaultModelId: models[0]!.id, newThreadModelId: models[0]!.id, reasoning: false, reasoningModel: '', reasoningEffort: 'medium',
    },
    host: {
      hostId: HOST_ID, connected: true, name: 'forge', version: '0.1.40',
      providers: [
        { id: 'codex', connection: 'connected', name: 'Codex', version: '1.0.0', capabilities: { submit: true, interrupt: true, questions: true, permissions: true, projects: true, threads: true, observe: true, messageOrigin: true, reconcile: true, steer: true, compact: true } },
      ],
      capabilities: { submit: true, interrupt: true, questions: true, permissions: true, projects: true, threads: true, observe: true, messageOrigin: true, reconcile: true, steer: true, compact: true },
      projects, threads, models,
    },
    skillCatalogs, threadDrafts,
    obsoleteDrafts: Array.from({ length: 64 }, (_, index) => ({ threadId: `thread-${index}`, draftId: randomUUID() })),
    deliveredDrafts: Array.from({ length: 32 }, (_, index) => ({ threadId: `thread-${index}`, draftId: randomUUID() })),
    activeThreadId: 'thread-0', activeProjectId: projects[0]!.id,
    draft: '', draftThreadId: null, composing: false, draftRequestId: null,
    globalLaneBusy: false, notice: '', error: null,
    credentials: { reasoning: false, secure: true }, reasoningAccounts: [],
  } as unknown as AgentState

  const watcherMessages = Array.from({ length: 120 }, (_, index) => ({
    id: `wm-${index}`, role: index % 2 === 0 ? 'user' as const : 'assistant' as const, text: words(180), createdAt: FIXED_TIME,
  }))
  const watcherWatched = Array.from({ length: 30 }, (_, index) => ({
    target: { hostId: HOST_ID, threadId: `thread-${index}` }, title: `Work ${index}`, watched: true, status: index < 4 ? 'running' : 'idle',
  }))
  const watcherReceipts = Array.from({ length: 20 }, (_, index) => ({
    id: `r-${index}`, target: { hostId: HOST_ID, threadId: `thread-${index}` }, title: `Action ${index}`, summary: words(60), createdAt: FIXED_TIME,
  }))
  const makeWatcherPage = () => ({
    available: true, enabled: true, running: true, observedAt: new Date().toISOString(),
    mayAnswer: true, permission: { runtimeMode: 'approval-required' as const, changing: false },
    current: { status: 'running' as const, steers: [] },
    messages: watcherMessages, watchedThreads: watcherWatched, needsYou: [], receipts: watcherReceipts, followups: [],
  })

  const activities: AgentActivity[] = Array.from({ length: 400 }, (_, index) => ({
    id: `act-${index}`, turnId: `turn-${Math.floor(index / 20)}`, sequence: index,
    kind: index % 4 === 0 ? 'reasoning' : 'command', status: index === 399 ? 'running' : 'completed',
    title: index % 4 === 0 ? 'Thinking' : `Ran step ${index}`,
    command: index % 4 === 0 ? undefined : `npx vitest run test-${index}`,
    output: words(400), exitCode: index === 399 ? undefined : 0, startedAt: FIXED_TIME,
  }))
  const detail: AgentThreadDetail = {
    threadId: 'thread-0', revision: 1,
    messages: Array.from({ length: 30 }, (_, index) => ({ id: `msg-${index}`, role: index % 2 === 0 ? 'user' as const : 'assistant' as const, text: words(400), createdAt: FIXED_TIME })),
    activities,
  }
  return { state, detail, makeWatcherPage }
}

async function directPeer(port: number, session: string) {
  const key = randomBytes(16).toString('base64')
  const { socket, head } = await new Promise<{ socket: Duplex; head: Buffer }>((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1', port, path: '/v1/socket',
      headers: { Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key, Authorization: 'Bearer ' + session },
    })
    req.once('upgrade', (_res, sock, hd) => resolve({ socket: sock, head: hd }))
    req.once('error', reject)
    req.end()
  })
  const pending = new Map<string, (msg: Record<string, unknown>, bytes: number) => void>()
  const pushes: Array<{ msg: Record<string, unknown>; bytes: number }> = []
  const frames = new SocketFrames(socket, true, text => {
    const bytes = Buffer.byteLength(text)
    const msg = JSON.parse(text) as Record<string, unknown>
    if (typeof msg.id === 'string' && pending.has(msg.id)) {
      const done = pending.get(msg.id)!
      pending.delete(msg.id)
      done(msg, bytes)
    } else {
      pushes.push({ msg, bytes })
    }
  })
  frames.feed(head)
  const call = (id: string, body: Record<string, unknown>) => new Promise<{ msg: Record<string, unknown>; bytes: number }>(resolve => {
    pending.set(id, (msg, bytes) => resolve({ msg, bytes }))
    frames.send({ v: 1, id, session, ...body })
  })
  return { frames, pushes, call }
}

describe('phone bridge owner-scale byte and work guards', () => {
  let dir = ''
  const closers: Array<() => Promise<void>> = []
  afterAll(async () => { for (const close of closers) await close(); if (dir) await rm(dir, { recursive: true, force: true }) })

  it('keeps phone shells slim, O(1) in exclusions/policy/shell reads, and silent on desktop-only or command-output churn', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sotto-perf-phone-bridge-'))
    const pairing = new PairedClients(dir); await pairing.load()
    const { state: initialState, detail, makeWatcherPage } = ownerScaleFixtures()
    let currentState = initialState
    const shellListeners = new Set<(state: AgentState) => void>()
    const detailListeners = new Set<(update: AgentThreadDetailUpdate) => void>()
    let shellCalls = 0, mayAnswerCalls = 0, exclusionsCalls = 0

    const service: HostService = {
      shell: () => { shellCalls++; return currentState },
      state: () => currentState,
      threadDetail: id => id === 'thread-0' ? detail : null,
      threadKind: () => 'project',
      command: async () => ({ ok: true, error: null } as unknown as Awaited<ReturnType<HostService['command']>>),
      events: () => [],
      subscribe: listener => { shellListeners.add(listener); return () => { shellListeners.delete(listener) } },
      subscribeThreadDetail: listener => { detailListeners.add(listener); return () => { detailListeners.delete(listener) } },
      watcherPhoneExclusions: () => { exclusionsCalls++; return { threadIds: ['watcher-thread-1'], projectIds: ['watcher-proj-1'] } },
      watcherPhone: {
        offersMachines: true, currentThreadId: () => 'watcher-thread-1',
        state: () => makeWatcherPage() as unknown as ReturnType<NonNullable<HostService['watcherPhone']>['state']>,
        get: () => ({ status: 'ok', state: makeWatcherPage() }) as unknown as ReturnType<NonNullable<HostService['watcherPhone']>['get']>,
        machines: () => [{ id: HOST_ID, name: 'forge', working: 4, placed: 0, online: true }] as unknown as ReturnType<NonNullable<HostService['watcherPhone']>['machines']>,
        readMachines: async () => undefined, useAdmission: () => () => undefined,
      } as unknown as HostService['watcherPhone'],
    }
    const phoneServer = await startSocketServer({ service, pairing, admin: false, mayAnswer: () => { mayAnswerCalls++; return true } })
    const desktopServer = await startSocketServer({ service, pairing, mayAnswer: () => true })
    closers.push(() => phoneServer.close(), () => desktopServer.close())

    const paired = await pairing.redeem(pairing.issuePairingCode().code, 'iPhone 16 Pro')
    const session = pairing.signSession(paired.clientId)
    const phone = await directPeer(phoneServer.descriptor.port, session)
    const desktop = await directPeer(desktopServer.descriptor.port, session)
    try {
      // 1. Handshake: O(1) policy and exclusion lookups (was 301 exclusions + 3 mayAnswer).
      mayAnswerCalls = 0; shellCalls = 0; exclusionsCalls = 0
      await phone.call('h-phone', { op: 'hello', afterSeq: Number.MAX_SAFE_INTEGER, accepts: PHONE_ACCEPTS })
      expect(mayAnswerCalls).toBe(1)
      expect(exclusionsCalls).toBe(1)
      expect(shellCalls).toBe(1)
      await desktop.call('h-desktop', { op: 'hello', afterSeq: Number.MAX_SAFE_INTEGER, accepts: ['detail-delta', 'model-catalog-revision'] })

      // 2. Repeat shell byte comparison: phone shell omits desktop-only fields (<35% of desktop repeat shell and <200 KB absolute).
      for (const listener of shellListeners) listener(currentState)
      await expect.poll(() => phone.pushes.some(push => push.msg.event === 'shell')).toBe(true)
      await expect.poll(() => desktop.pushes.some(push => push.msg.event === 'shell')).toBe(true)
      const phoneRepeatBytes = phone.pushes.find(push => push.msg.event === 'shell')!.bytes
      const desktopRepeatBytes = desktop.pushes.find(push => push.msg.event === 'shell')!.bytes
      expect(phoneRepeatBytes).toBeLessThan(200_000)
      expect(phoneRepeatBytes).toBeLessThan(desktopRepeatBytes * 0.35)

      // 3. Streaming words/steps + desktop draft edit + usage churn: 0 extra phone shells, O(1) calls/publish.
      const phoneShellListener = [...shellListeners][0]!
      const phoneShellsBefore = phone.pushes.filter(push => push.msg.event === 'shell').length
      mayAnswerCalls = 0; exclusionsCalls = 0; shellCalls = 0
      for (let index = 0; index < 10; index++) {
        currentState = {
          ...currentState,
          threadDrafts: currentState.threadDrafts!.map((draft, i) => i === 0 ? { ...draft, text: draft.text + ' x' } : draft),
          host: {
            ...currentState.host,
            threads: currentState.host.threads.map((thread, i) => i === 0 ? {
              ...thread, lastTurn: { id: `turn-churn-${index}`, status: 'running' },
              usage: { latest: { input: 2000 + index, output: 800 + index }, rateVersions: [], partial: false, updatedAt: FIXED_TIME },
              summary: { ...thread.summary!, lastAssistant: { id: 'a-0', text: `streaming ${index}`, createdAt: FIXED_TIME }, activityCount: 100 + index },
            } : thread),
          },
        }
        const readsBefore = shellCalls
        phoneShellListener(currentState)
        await expect.poll(() => shellCalls).toBeGreaterThan(readsBefore)
      }
      // Ordered RPC barrier guarantees every frame written ahead of it has arrived before checking the negative count.
      await phone.call('barrier-shell', { op: 'events', afterSeq: Number.MAX_SAFE_INTEGER })
      expect(phone.pushes.filter(push => push.msg.event === 'shell').length).toBe(phoneShellsBefore)
      expect(exclusionsCalls).toBe(10)
      expect(mayAnswerCalls).toBe(10)

      // 4. Streaming command-output-only deltas: 0 no-op deltas pushed; next real delta remaps baseRevision.
      await phone.call('obs', { op: 'observe', threadIds: ['thread-0'] })
      const initialDetail = (phone.pushes.find(push => push.msg.event === 'detail')!.msg.detail) as AgentThreadDetail
      const deltasBefore = phone.pushes.filter(push => push.msg.event === 'detail-delta').length
      for (let rev = 2; rev <= 6; rev++) {
        const record: AgentActivity = { ...detail.activities![399]!, output: `output chunk ${rev}` }
        for (const listener of detailListeners) listener({ threadId: 'thread-0', baseRevision: rev - 1, revision: rev, messageDeltas: [], activityDeltas: [{ record }] })
      }
      const doneRecord: AgentActivity = { ...detail.activities![399]!, status: 'completed', exitCode: 0 }
      for (const listener of detailListeners) listener({ threadId: 'thread-0', baseRevision: 6, revision: 7, messageDeltas: [], activityDeltas: [{ record: doneRecord }] })
      await expect.poll(() => phone.pushes.filter(push => push.msg.event === 'detail-delta').some(push => (push.msg.delta as AgentThreadDetailDelta).revision === 7)).toBe(true)
      expect(phone.pushes.filter(push => push.msg.event === 'detail-delta').length).toBe(deltasBefore + 1)
      const realDelta = phone.pushes.filter(push => push.msg.event === 'detail-delta').at(-1)!.msg.delta as AgentThreadDetailDelta
      expect(realDelta.baseRevision).toBe(1)
      expect(realDelta.revision).toBe(7)
      expect(applyAgentThreadDetailDelta(initialDetail, realDelta)?.revision).toBe(7)

      // 5. select-thread reads service.shell() and mayAnswer once (was 3x each).
      shellCalls = 0; mayAnswerCalls = 0
      await phone.call('sel', { op: 'command', command: { type: 'select-thread', threadId: 'thread-1' } })
      expect(shellCalls).toBe(1)
      expect(mayAnswerCalls).toBe(1)

      if (PERF_BENCH) {
        // Measure synchronous leading-edge no-op publish CPU outside the 50 ms coalescing window.
        const leadSamples: number[] = []
        for (let index = 0; index < 7; index++) {
          await new Promise(resolve => setTimeout(resolve, 65))
          currentState = {
            ...currentState,
            host: {
              ...currentState.host,
              threads: currentState.host.threads.map((thread, i) => i === 0 ? {
                ...thread, summary: { ...thread.summary!, lastAssistant: { id: 'a-0', text: `bench ${index}`, createdAt: FIXED_TIME }, activityCount: 200 + index },
              } : thread),
            },
          }
          const readsBefore = shellCalls
          const started = performance.now()
          phoneShellListener(currentState)
          if (shellCalls > readsBefore) leadSamples.push(performance.now() - started)
        }
        console.info(`phone bridge bench: ${JSON.stringify({
          phoneRepeatBytes, desktopRepeatBytes, byteReductionPct: round((1 - phoneRepeatBytes / desktopRepeatBytes) * 100, 1),
          noopPublishMedianMs: leadSamples.length ? round(median(leadSamples), 3) : null,
        })}`)
      }
    } finally {
      phone.frames.close(); desktop.frames.close()
    }
  }, 60_000)

  it.skipIf(!PERF_BENCH)('reports SocketFrames 5.5 MB masked receive and 2 MB send medians (requires SOTTO_PERF_BENCH=1)', () => {
    const payload = Buffer.from('{"v":1,"data":"' + 'A'.repeat(5_500_000) + '"}')
    const mask = Buffer.from([0x12, 0x34, 0x56, 0x78])
    const masked = Buffer.allocUnsafe(payload.length)
    for (let index = 0; index < payload.length; index++) masked[index] = payload[index]! ^ mask[index % 4]!
    const header = Buffer.alloc(14)
    header[0] = 0x81; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2); mask.copy(header, 10)
    const wire = Buffer.concat([header, masked])
    const preview = '{"v":1,"data":"' + 'A'.repeat(2_000_000) + '"}'
    const previewBytes = Buffer.byteLength(preview)
    const dummy = new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback() } })
    const frames = new SocketFrames(dummy, false, () => undefined)
    try {
      for (let i = 0; i < 2; i++) { frames.feed(wire); frames.sendText(preview, previewBytes) }
      const recvSamples: number[] = [], sendSamples: number[] = []
      for (let i = 0; i < 7; i++) { const t0 = performance.now(); frames.feed(wire); recvSamples.push(performance.now() - t0) }
      for (let i = 0; i < 11; i++) { const t0 = performance.now(); frames.sendText(preview, previewBytes); sendSamples.push(performance.now() - t0) }
      console.info(`phone bridge framing: ${JSON.stringify({
        recv5_5MB_medianMs: round(median(recvSamples), 2), send2MB_medianMs: round(median(sendSamples), 2),
      })}`)
      expect(recvSamples.length).toBe(7)
    } finally { frames.close() }
  })
})
